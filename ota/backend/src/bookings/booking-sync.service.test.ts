// BookingSyncService without PostgreSQL:
//   - the wording of the staff alert of an airline cancellation of a paid booking (FIX-W28-NOTIFY, lead decision (6) of
//     2026-10-23; FIX-W27-SYNC, lead decision (3)): a Stripe payment is released or refunded from the console, an
//     airline-card payment is refunded through the airline;
//   - the sync's read as a background call (OBE-102; OADR-0001 point 6, revision of 2026-11-12), with fakes of its
//     collaborators: the background sync marks its Amadeus call `background` and waits for the buckets when they refuse
//     it, within BOOKING_SYNC_RATE_LIMIT_BUDGET_MS per job (every read of it together), before it records
//     `RATE_LIMITED`; a refresh stays interactive and never waits.
//   - since OBE-134 the read goes through the ingestion engine's Read order (src/supply/engine/): the tests above run
//     the real engine over the Amadeus adapter with a fake client, and those below over the fake adapter
//     (test/supply/fake-adapter.ts) for each outcome, `order` (the adapter's redacted snapshot stored as given, the
//     supplier's cancellation), `not_found` and `unavailable`, and a row of a supplier without an adapter.
// The sync runs against PostgreSQL, Redis and the Amadeus stub in test/integration/bookings/sync.int.test.ts.
import type { ConfigService } from "@nestjs/config";
import { AppError } from "@velexis/errors";
import { FakeClock } from "@velexis/testing";
import type { PinoLogger } from "nestjs-pino";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import { FakeAdapter, fakeOrder } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import type { AmadeusCallContext } from "../supply/adapters/amadeus/call-context";
import { AmadeusRateLimitedError } from "../supply/adapters/amadeus/rate-limiter";
import { rateLimitWaitMs } from "../supply/adapters/amadeus/read-order-call";
import { SupplyEngine, type HookBinding } from "../supply/engine";
import type { RegisteredAdapter } from "../supply/registry/supply-registry";
import { SupplyRegistry } from "../supply/registry/supply-registry";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformReadRepository } from "../tenancy/platform-read.repository";
import type { Clock } from "../common/clock";
import { newId, type IdGenerator } from "../common/ids";
import type { SharedConfig } from "../config";
import type { OutboxService } from "../notifications/outbox.service";
import { AIRLINE_PROVIDER } from "../payments/airline-card/airline-card.gateway";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import type { TenantTx } from "../tenancy/tenant-tx";
import {
  airlineCancellationReason,
  BOOKING_SYNC_MIN_RATE_LIMIT_WAIT_MS,
  BOOKING_SYNC_OPERATION,
  BOOKING_SYNC_RATE_LIMIT_BUDGET_MS,
  BookingSyncService,
  bucketWaitMs,
  type BookingSyncRepository,
  type HeldPaymentRow,
  type SyncClaimRow,
} from "./booking-sync.service";
import type { BookingsRepository } from "./bookings.repository";
import type { OrderRecorder } from "./order-recorder";
import type { StaffAlerts } from "./staff-alerts";

const payment = (values: Partial<HeldPaymentRow>): HeldPaymentRow => ({
  id: "pay_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  provider: "stripe",
  status: "captured",
  currency: "EUR",
  amountAuthorized: "115.00",
  amountCaptured: "115.00",
  amountRefunded: "0",
  ...values,
});

describe("airlineCancellationReason", () => {
  it("[FIX-W28-NOTIFY AC4] keeps the console wording for a Stripe payment, captured or only authorised", () => {
    expect(airlineCancellationReason("VXK7M2Q9", [payment({})])).toBe(
      "The airline cancelled every flight of booking VXK7M2Q9, and its payment still holds the traveller's money " +
        "(pay_01JA4CG3S8W1Z4C7F0H3L6P9T2 captured 115.00 EUR). Release the authorisation or refund the payment " +
        "from the console.",
    );
    expect(
      airlineCancellationReason("VXK7M2Q9", [
        payment({ status: "authorized", amountCaptured: "0" }),
        payment({ id: "pay_2", status: "partially_refunded", amountRefunded: "15.00" }),
      ]),
    ).toContain(
      "(pay_01JA4CG3S8W1Z4C7F0H3L6P9T2 authorised 115.00 EUR; pay_2 captured 100.00 EUR). Release the " +
        "authorisation or refund the payment from the console.",
    );
  });

  it("[FIX-W28-NOTIFY AC4] says that an airline-card payment is refunded through the airline, not from the console", () => {
    const reason = airlineCancellationReason("VXK7M2Q9", [payment({ provider: AIRLINE_PROVIDER })]);

    expect(reason).toBe(
      "The airline cancelled every flight of booking VXK7M2Q9, and the traveller paid with a card the airline " +
        "charged (pay_01JA4CG3S8W1Z4C7F0H3L6P9T2 charged by the airline 115.00 EUR). The refund goes through the " +
        "airline (its refund rules, in Amadeus or with the airline), not the console, which can neither release nor " +
        "refund an airline-card payment.",
    );
    expect(reason).not.toContain("Release the authorisation or refund the payment from the console");
  });

  it("[FIX-W28-NOTIFY AC4] names both ways when a booking holds a Stripe and an airline-card payment", () => {
    const reason = airlineCancellationReason("VXK7M2Q9", [
      payment({}),
      payment({ id: "pay_airline", provider: AIRLINE_PROVIDER, amountCaptured: "20.00" }),
    ]);

    expect(reason).toContain("Release the authorisation or refund the payment from the console.");
    expect(reason).toContain(
      "The traveller also paid with a card the airline charged (pay_airline charged by the airline 20.00 EUR): " +
        "that refund goes through the airline, not the console",
    );
  });
});

// ---- The sync's read as a background call (OBE-102) ----------------------------------------------------------------

const NOW = new Date("2026-11-12T10:00:00.000Z");
const ORDER_ID = "eJzTd9f3NjIJdgMADeQCtg";
const OFFICE = "NCE1A0955";
const REQUEST_ID = "req-0000-0001";

let tenant: PlatformTenant;
let bookingId: string;
let clock: FakeClock;
let claimRow: SyncClaimRow;
let getFlightOrder: Mock<(context: AmadeusCallContext, request: unknown) => Promise<unknown>>;
let updateSynced: Mock<(trx: unknown, id: string, values: unknown, bump: boolean) => Promise<void>>;
let lockForRefresh: Mock<() => Promise<unknown>>;
/** The record step's lock of the booking (BookingSyncRepository.lock): the booking a read is recorded against. */
let lockForRecord: Mock<() => Promise<unknown>>;

/**
 * The ingestion engine over `adapters` (the supply registry's look-up, no platform read) with the bound handlers
 * `bindings`: the Amadeus adapter on the fake client `getFlightOrder` by default (OBE-134).
 */
function engineOver(
  adapters: readonly RegisteredAdapter[] = [
    new AmadeusAdapter({ getFlightOrder } as unknown as AmadeusClient),
  ],
  bindings: readonly HookBinding[] = [],
): SupplyEngine {
  const registry = new SupplyRegistry({} as PlatformCache, {} as PlatformReadRepository, adapters);
  return new SupplyEngine(registry, bindings, {
    setContext: vi.fn(),
    error: vi.fn(),
  } as unknown as PinoLogger);
}

/**
 * The service with fakes: a claim that succeeds, the read through `engine` (the Amadeus adapter on the fake client
 * `getFlightOrder` by default), the failure write `updateSynced`; `extra` adds the repositories' and collaborators'
 * fakes a record step needs.
 */
function service(
  engine: SupplyEngine = engineOver(),
  extra: {
    readonly bookings?: Record<string, unknown>;
    readonly repository?: Record<string, unknown>;
    readonly recorder?: Record<string, unknown>;
    readonly outbox?: Record<string, unknown>;
    readonly ids?: Record<string, unknown>;
  } = {},
): BookingSyncService {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return new BookingSyncService(
    { run: (fn: (trx: unknown) => Promise<unknown>) => fn({}) } as unknown as TenantTx,
    {
      claim: vi.fn(() => Promise.resolve(claimRow)),
      lock: lockForRecord,
      ...extra.repository,
    } as unknown as BookingSyncRepository,
    {
      markSyncClaimed: vi.fn(() => Promise.resolve()),
      updateSynced,
      lockForRefresh,
      ...extra.bookings,
    } as unknown as BookingsRepository,
    { ...extra.recorder } as unknown as OrderRecorder,
    engine,
    { ...extra.outbox } as unknown as OutboxService,
    {} as StaffAlerts,
    { ...extra.ids } as unknown as IdGenerator,
    clock as unknown as Clock,
    { get: () => "ota.example.com" } as unknown as ConfigService<SharedConfig, true>,
    logger as unknown as PinoLogger,
  );
}

/** The rate limiter's refusal of a call of `priority`, `waitMs` before both buckets have what it needs. */
const refusal = (waitMs: number, priority: "background" | "interactive" = "background"): AppError =>
  new AppError("RATE_LIMITED", {
    details: { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) },
    cause: new AmadeusRateLimitedError("tenant", waitMs, priority),
  });

/** An answer the sync cannot read as an order: it records `SUPPLIER_ERROR` without the record step. */
const unreadable = () =>
  Promise.resolve({
    body: {},
    call: {
      supplierRequestId: null,
      officeId: OFFICE,
      status: 200,
      durationMs: 300,
      correlationId: null,
      attempts: 1,
    },
  });

/** The contexts of the Amadeus reads, in order. */
const contexts = (): AmadeusCallContext[] =>
  getFlightOrder.mock.calls.map(([context]) => context as AmadeusCallContext);

/** The `sync_error` values written, in order. */
const syncErrors = (): unknown[] =>
  updateSynced.mock.calls.map(([, , values]) => (values as { sync_error: unknown }).sync_error);

beforeEach(() => {
  bookingId = newId("bkg");
  tenant = {
    id: newId("ten"),
    key: "alpha",
    name: "Alpha Travel",
    status: "active",
    schemaName: "tenant_alpha" as PlatformTenant["schemaName"],
    storefrontEnvironment: "test",
    defaultCurrency: "EUR",
    defaultLocale: "en",
    billingNotice: null,
  };
  clock = new FakeClock(NOW);
  claimRow = {
    id: bookingId,
    environment: "test",
    status: "confirmed",
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: ORDER_ID,
    ownerOfficeId: OFFICE,
    queuingOfficeId: null,
    lastArrivalAt: new Date(NOW.getTime() + 30 * 86_400_000),
    ticketingDeadlineAt: null,
    amountPaid: "100.00",
    version: 4,
    lastSyncedAt: null,
    syncClaimedAt: null,
  };
  getFlightOrder = vi.fn(unreadable);
  updateSynced = vi.fn(() => Promise.resolve());
  // Another writer moved the booking's version since the claim: a recorded read is superseded and the sync reads again.
  lockForRecord = vi.fn(() =>
    Promise.resolve({
      status: "confirmed",
      supplier: "amadeus",
      supplierOrderRef: null,
      amadeusOrderId: ORDER_ID,
      version: claimRow.version + 1,
    }),
  );
  lockForRefresh = vi.fn(() =>
    Promise.resolve({
      status: "confirmed",
      supplier: "amadeus",
      supplierOrderRef: null,
      amadeusOrderId: ORDER_ID,
      ownerOfficeId: OFFICE,
      queuingOfficeId: null,
      version: 4,
      lastRefreshAt: null,
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the background sync's read [OBE-102 AC1]", () => {
  it("is a background call of the booking's order, with the sync's operation and office", async () => {
    const outcome = await service().attempt(tenant, bookingId, REQUEST_ID);

    expect(outcome).toEqual({ outcome: "failed", rounds: 1, code: "SUPPLIER_ERROR" });
    expect(getFlightOrder.mock.calls).toEqual([
      [
        {
          tenantId: tenant.id,
          environment: "test",
          operation: BOOKING_SYNC_OPERATION,
          requestId: REQUEST_ID,
          bookingId,
          orderOffice: OFFICE,
          priority: "background",
        },
        { flightOrderId: ORDER_ID, query: { include: ["bags"] } },
      ],
    ]);
  });

  it("waits the buckets' own wait when they refuse it and reads again, counting the waits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    getFlightOrder
      .mockRejectedValueOnce(refusal(200))
      .mockRejectedValueOnce(refusal(3))
      .mockImplementationOnce(unreadable);
    const started = Date.now();

    const pending = service().attempt(tenant, bookingId, REQUEST_ID);
    await vi.runAllTimersAsync();
    const outcome = await pending;

    // 200 ms, then the shortest wait for a refusal of 3 ms; the third read answered.
    expect(Date.now() - started).toBe(200 + BOOKING_SYNC_MIN_RATE_LIMIT_WAIT_MS);
    expect(outcome).toEqual({
      outcome: "failed",
      rounds: 1,
      code: "SUPPLIER_ERROR",
      rateLimitWaits: 2,
      rateLimitWaitMs: 200 + BOOKING_SYNC_MIN_RATE_LIMIT_WAIT_MS,
    });
    expect(contexts().map((context) => context.priority)).toEqual(["background", "background", "background"]);
    expect(syncErrors()).toEqual(["SUPPLIER_ERROR"]);
  });

  it("records RATE_LIMITED as before, without another change, once the next wait would pass the budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    getFlightOrder.mockRejectedValue(refusal(200));

    const pending = service().attempt(tenant, bookingId, REQUEST_ID);
    await vi.runAllTimersAsync();
    const outcome = await pending;

    const waits = BOOKING_SYNC_RATE_LIMIT_BUDGET_MS / 200;
    expect(outcome).toEqual({
      outcome: "failed",
      rounds: 1,
      code: "RATE_LIMITED",
      rateLimitWaits: waits,
      rateLimitWaitMs: BOOKING_SYNC_RATE_LIMIT_BUDGET_MS,
    });
    expect(getFlightOrder).toHaveBeenCalledTimes(waits + 1);
    expect(syncErrors()).toEqual(["RATE_LIMITED"]);
  });

  it("spends one budget of waits per job, all its reads together", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    // The first read is refused 20 times (4 s of waits), then read and superseded; the second is always refused.
    for (let refused = 0; refused < 20; refused += 1) {
      getFlightOrder.mockRejectedValueOnce(refusal(200));
    }
    getFlightOrder.mockResolvedValueOnce({
      body: buildCreatedOrderBody(),
      call: { supplierRequestId: null },
    });
    getFlightOrder.mockRejectedValue(refusal(200));
    const started = Date.now();

    const pending = service().attempt(tenant, bookingId, REQUEST_ID);
    await vi.runAllTimersAsync();
    const outcome = await pending;

    // The second read had the 6 s the first left (30 more waits), not a budget of its own.
    const waits = BOOKING_SYNC_RATE_LIMIT_BUDGET_MS / 200;
    expect(outcome).toEqual({
      outcome: "failed",
      rounds: 2,
      code: "RATE_LIMITED",
      rateLimitWaits: waits,
      rateLimitWaitMs: BOOKING_SYNC_RATE_LIMIT_BUDGET_MS,
    });
    expect(Date.now() - started).toBe(BOOKING_SYNC_RATE_LIMIT_BUDGET_MS);
    expect(getFlightOrder).toHaveBeenCalledTimes(waits + 2);
    expect(lockForRecord).toHaveBeenCalledTimes(1);
    expect(syncErrors()).toEqual(["RATE_LIMITED"]);
  });

  it("does not wait after an error that is not the buckets' refusal", async () => {
    for (const error of [
      new AppError("SUPPLIER_UNAVAILABLE"),
      new AppError("RATE_LIMITED", { details: { retryAfterSeconds: 1 } }),
      new AppError("SUPPLIER_TIMEOUT", { cause: new AmadeusRateLimitedError("tenant", 200, "background") }),
    ]) {
      getFlightOrder.mockReset().mockRejectedValue(error);
      updateSynced.mockClear();

      const outcome = await service().attempt(tenant, bookingId, REQUEST_ID);

      expect(outcome).toEqual({ outcome: "failed", rounds: 1, code: error.code });
      expect(getFlightOrder).toHaveBeenCalledTimes(1);
      expect(syncErrors()).toEqual([error.code]);
    }
  });

  it("knows the buckets' refusal by its cause, and waits at least the shortest wait", () => {
    // Since OBE-134 the Amadeus adapter reads the refusal (read-order-call.ts `rateLimitWaitMs`, Read order's
    // `retryAfterMs`) and the sync keeps its shortest wait (`bucketWaitMs`): ruling T, the function is split in two by
    // design, and every case is checked through both, as before.
    const waitOf = (error: unknown): number | undefined => bucketWaitMs(rateLimitWaitMs(error));
    expect(waitOf(refusal(200))).toBe(200);
    expect(waitOf(refusal(1))).toBe(BOOKING_SYNC_MIN_RATE_LIMIT_WAIT_MS);
    expect(waitOf(refusal(4_000, "interactive"))).toBe(4_000);
    expect(waitOf(new AppError("RATE_LIMITED"))).toBeUndefined();
    expect(waitOf(new AppError("SUPPLIER_UNAVAILABLE", { cause: refusal(200).cause }))).toBeUndefined();
    expect(waitOf(refusal(200).cause)).toBeUndefined();
    expect(waitOf(undefined)).toBeUndefined();
  });
});

describe("a refresh's read [OBE-102 AC1]", () => {
  it("stays interactive and never waits: a refusal is answered at once", async () => {
    getFlightOrder.mockRejectedValue(refusal(200, "interactive"));

    const error: unknown = await service()
      .refresh({ id: tenant.id, key: tenant.key }, bookingId, {
        operation: "bookings.get",
        requestId: REQUEST_ID,
        environment: "test",
        query: {},
        throttleMs: 60_000,
      })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("RATE_LIMITED");
    expect(getFlightOrder).toHaveBeenCalledTimes(1);
    expect(contexts()[0]).toMatchObject({ operation: "bookings.get", bookingId });
    expect(contexts()[0]?.priority).toBeUndefined();
    expect(syncErrors()).toEqual(["RATE_LIMITED"]);
  });
});

// ---- Read order through the engine (OBE-134) -------------------------------------------------------------------------

describe("the sync through Read order [OBE-134]", () => {
  const FAKE_ORDER_REF = "fake-order-sync";
  let fake: FakeAdapter;
  let lockedForRecord: Mock<() => Promise<unknown>>;
  let events: Mock<(trx: unknown, id: string, event: { type: string }) => Promise<void>>;

  /** The fakes of the record step of a booking with no segment, ticket or record of its own. */
  function recordFakes() {
    return {
      bookings: {
        booking: vi.fn(() =>
          Promise.resolve({
            id: bookingId,
            reference: "VXK7M2Q9",
            status: "confirmed",
            ticketingStatus: "pending",
            validatingCarrier: null,
            recordLocator: null,
            amountPaid: "0",
            totalAmount: "400.00",
            currency: "EUR",
            contactEmail: "traveller@example.com",
            customerId: null,
            issuedAt: null,
          }),
        ),
        bookingDetails: vi.fn(() => Promise.resolve({ orderIncluded: null })),
        children: vi.fn(() =>
          Promise.resolve({
            segments: [],
            tickets: [],
            travelers: [],
            associatedRecords: [],
            contacts: [],
          }),
        ),
        insertAssociatedRecords: vi.fn(() => Promise.resolve()),
        settings: vi.fn(() => Promise.resolve(undefined)),
      },
      repository: {
        lock: lockedForRecord,
        insertSegments: vi.fn(() => Promise.resolve()),
        heldPayments: vi.fn(() => Promise.resolve([])),
      },
      recorder: { event: events },
      outbox: { enqueue: vi.fn(() => Promise.resolve()) },
    };
  }

  const fakeService = (bindings: readonly HookBinding[] = []): BookingSyncService =>
    service(engineOver([fake], bindings), recordFakes());

  /** The values of the record step's write of the booking (the last `updateSynced`). */
  const written = (): Record<string, unknown> =>
    (updateSynced.mock.calls.at(-1)?.[2] ?? {}) as Record<string, unknown>;

  beforeEach(() => {
    fake = new FakeAdapter();
    claimRow = {
      ...claimRow,
      supplier: fake.supplier,
      supplierOrderRef: FAKE_ORDER_REF,
      amadeusOrderId: null,
    };
    lockedForRecord = vi.fn(() =>
      Promise.resolve({
        status: "confirmed",
        supplier: fake.supplier,
        supplierOrderRef: FAKE_ORDER_REF,
        amadeusOrderId: null,
        version: claimRow.version,
      }),
    );
    events = vi.fn(() => Promise.resolve());
    lockForRefresh = vi.fn(() =>
      Promise.resolve({
        status: "confirmed",
        supplier: fake.supplier,
        supplierOrderRef: FAKE_ORDER_REF,
        amadeusOrderId: null,
        ownerOfficeId: null,
        queuingOfficeId: "OFFICE2",
        version: 4,
        lastRefreshAt: null,
      }),
    );
  });

  it("reads the order of the claimed row's supplier, and stores the snapshot the adapter redacted as given", async () => {
    const snapshot = { supplier: fake.supplier, order: FAKE_ORDER_REF, note: "as the adapter redacted it" };
    const identifications = [{ identificationType: "PASSPORT", number: "6789" }];
    fake.scriptReadOrder({
      outcome: "order",
      order: fakeOrder({
        supplierOrderRef: FAKE_ORDER_REF,
        offers: [],
        snapshot,
        formsOfIdentification: identifications,
        dictionaries: { carriers: { ZZ: "ZED AIR" } },
      }),
      bags: { "1": { quantity: 1 } },
    });

    const outcome = await fakeService().attempt(tenant, bookingId, REQUEST_ID);

    expect(outcome).toMatchObject({ outcome: "synced", rounds: 1, changes: { cancelledByAirline: false } });
    expect(fake.callsOf("readOrder.read")).toEqual([
      {
        action: "readOrder.read",
        context: expect.objectContaining({
          tenantId: tenant.id,
          operation: BOOKING_SYNC_OPERATION,
          requestId: REQUEST_ID,
          bookingId,
          priority: "background",
        }),
        query: {
          supplierOrderRef: FAKE_ORDER_REF,
          ownerOfficeId: OFFICE,
          queuingOfficeId: null,
          include: ["bags"],
          fareRules: [],
        },
        outcome: "order",
        aborted: false,
      },
    ]);
    expect(getFlightOrder).not.toHaveBeenCalled();
    expect(written()).toMatchObject({
      order_snapshot: JSON.stringify(snapshot),
      order_dictionaries: JSON.stringify({ carriers: { ZZ: "ZED AIR" } }),
      form_of_identifications: JSON.stringify(identifications),
      sync_error: null,
    });
    expect(JSON.parse(written()["order_included"] as string)).toMatchObject({
      bags: { "1": { quantity: 1 } },
    });
    expect(written()).not.toHaveProperty("status");
    expect(events).not.toHaveBeenCalled();
  });

  it("cancels the booking when the adapter says the supplier cancelled the order, and only then", async () => {
    fake.scriptReadOrder({ outcome: "order", order: fakeOrder({ offers: [] }), cancelled: true });

    const outcome = await fakeService().attempt(tenant, bookingId, REQUEST_ID);

    expect(outcome).toMatchObject({
      outcome: "synced",
      changes: { cancelledByAirline: true, versionMoved: true },
    });
    expect(written()).toMatchObject({ status: "cancelled", cancelled_by: "airline" });
    expect(events.mock.calls.map(([, , event]) => event.type)).toEqual(["booking.cancelled"]);
  });

  it("records ORDER_NOT_FOUND when the supplier no longer has the order; a refresh answers not_found", async () => {
    fake.scriptReadOrder({ outcome: "not_found" }, { outcome: "not_found" });

    expect(await fakeService().attempt(tenant, bookingId, REQUEST_ID)).toEqual({
      outcome: "failed",
      rounds: 1,
      code: "ORDER_NOT_FOUND",
    });
    const refreshed = await fakeService().refresh({ id: tenant.id, key: tenant.key }, bookingId, {
      operation: "bookings.get",
      requestId: REQUEST_ID,
      environment: "test",
      query: {},
      throttleMs: 60_000,
    });
    expect(refreshed).toEqual({ kind: "not_found" });
    expect(syncErrors()).toEqual(["ORDER_NOT_FOUND", "ORDER_NOT_FOUND"]);
    // The refresh is interactive and names the booking's offices for the adapter.
    expect(fake.callsOf("readOrder.read")[1]?.context.priority).toBeUndefined();
    expect(fake.callsOf("readOrder.read")[1]?.query).toMatchObject({
      ownerOfficeId: null,
      queuingOfficeId: "OFFICE2",
    });
  });

  it("records an unavailable read's code, waits the wait the adapter answers, and a refresh throws its error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const error = new AppError("SUPPLIER_UNAVAILABLE");
    fake.scriptReadOrder(
      { outcome: "unavailable", error: new AppError("RATE_LIMITED"), retryAfterMs: 300 },
      { outcome: "unavailable", error },
      { outcome: "unavailable", error },
    );
    const started = Date.now();

    const pending = fakeService().attempt(tenant, bookingId, REQUEST_ID);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({
      outcome: "failed",
      rounds: 1,
      code: "SUPPLIER_UNAVAILABLE",
      rateLimitWaits: 1,
      rateLimitWaitMs: 300,
    });
    expect(Date.now() - started).toBe(300);

    const thrown: unknown = await fakeService()
      .refresh({ id: tenant.id, key: tenant.key }, bookingId, {
        operation: "bookings.get",
        requestId: REQUEST_ID,
        environment: "test",
        query: {},
        throttleMs: 60_000,
      })
      .catch((reason: unknown) => reason);
    expect(thrown).toBe(error);
    expect(syncErrors()).toEqual(["SUPPLIER_UNAVAILABLE", "SUPPLIER_UNAVAILABLE"]);
  });

  it("records the adapter's tickets, fare rules and snapshot records as given; a refresh answers its warnings", async () => {
    // Review of 2026-11-29: what the record step takes from Read order's `order` besides the snapshot. A new ticket's
    // details are the adapter's (`booking_tickets.details`), the fare rules are stored under the offer's reference,
    // the associated records the booking lacks are read from the stored snapshot (`orderRecordsOf`, as from the
    // order's data before the engine), and a refresh answers the order's warnings.
    const details = { documentType: "ETICKET", note: "as the adapter redacted it" };
    const fareRules = { rules: [{ category: "REFUNDS", maxPenaltyAmount: "40.00" }] };
    const warnings = [{ title: "A WARNING OF THE SOURCE" }];
    fake.scriptReadOrder({
      outcome: "order",
      order: fakeOrder({
        supplierOrderRef: FAKE_ORDER_REF,
        offers: [],
        snapshot: {
          ...fake.snapshotOf(FAKE_ORDER_REF),
          associatedRecords: [{ reference: "ZZ12AB", originSystemCode: "ZZ" }],
        },
        tickets: [
          {
            documentType: "ETICKET",
            documentNumber: "fake-ticket-1",
            documentStatus: "ISSUED",
            travelerId: "1",
            segmentIds: ["1"],
            details,
          },
        ],
        warnings,
      }),
      fareRules: [{ supplierOfferRef: "fake-offer-1", fareRules }],
    });
    const fakes = recordFakes();
    const ticketRows = vi.fn(() => []);
    const insertTickets = vi.fn(() => Promise.resolve());
    const insertAssociatedRecords = vi.fn(() => Promise.resolve());

    const outcome = await service(engineOver([fake]), {
      ...fakes,
      bookings: { ...fakes.bookings, insertTickets, insertAssociatedRecords },
      recorder: { ...fakes.recorder, ticketRows },
      ids: { newId: (prefix: string) => `${prefix}_01JA4CG3S8W1Z4C7F0H3L6P9T2` },
    }).refresh({ id: tenant.id, key: tenant.key }, bookingId, {
      operation: "bookings.getFareRules",
      requestId: REQUEST_ID,
      environment: "test",
      query: { fareRules: ["refunds"] },
      throttleMs: 60_000,
    });

    expect(outcome).toEqual({ kind: "refreshed", warnings });
    expect(fake.callsOf("readOrder.read")[0]?.query).toMatchObject({ include: [], fareRules: ["refunds"] });
    expect(ticketRows).toHaveBeenCalledWith(
      bookingId,
      { tickets: [expect.objectContaining({ documentNumber: "fake-ticket-1", raw: details })], offers: [] },
      expect.any(Map),
      NOW,
    );
    expect(JSON.parse(written()["order_included"] as string)).toEqual({
      fareRules: {
        loadedAt: NOW.toISOString(),
        types: ["refunds"],
        offers: [{ flightOfferId: "fake-offer-1", fareRules }],
      },
    });
    expect(insertAssociatedRecords).toHaveBeenCalledWith({}, [
      expect.objectContaining({ booking_id: bookingId, reference: "ZZ12AB", origin_system_code: "ZZ" }),
    ]);
  });

  it("records INTERNAL_ERROR for a booking of a supplier without an adapter, which no adapter reads", async () => {
    claimRow = { ...claimRow, supplier: "fake-gone" };

    const outcome = await fakeService().attempt(tenant, bookingId, REQUEST_ID);

    expect(outcome).toEqual({ outcome: "failed", rounds: 1, code: "INTERNAL_ERROR" });
    expect(fake.calls).toEqual([]);
    expect(syncErrors()).toEqual(["INTERNAL_ERROR"]);
  });

  it("lets the engine's hooks observe the read only: a failing or answering hook changes nothing", async () => {
    const seen = vi.fn(() => ({ outcome: "not_found" }));
    const bindings = [
      { name: "seen", hook: "pre-action", action: "readOrder", run: seen },
      {
        name: "failing",
        hook: "post-action",
        action: "readOrder",
        run: () => {
          throw new Error("hook");
        },
      },
    ] as unknown as HookBinding[];
    fake.scriptReadOrder({ outcome: "order", order: fakeOrder({ offers: [] }) });

    const outcome = await fakeService(bindings).attempt(tenant, bookingId, REQUEST_ID);

    expect(outcome).toMatchObject({ outcome: "synced" });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(syncErrors()).toEqual([null]);
  });
});
