// Create order through the ingestion engine (OBE-128, its steps 2 to 7; multi-supplier plan §4.1, the row "Create
// order", plan key E3-05; OADR-0003 point 9, OADR-0004) against PostgreSQL 16, Redis 7 and the Amadeus stub only (the
// gate of step 1: the real environment's proof is the lead's), in the worker's module graph (`WorkerModule`, as
// cancel-order.int.test.ts): the engine that `SupplyEngineWorkerModule` builds on the worker's Amadeus client places
// and sends an order through the Amadeus adapter, by the row's supplier.
//   - `orderPlacement` answers the tenant's connection and its offices, as the claim stores them.
//   - `createOrder` sends the request of before the engine (the builder's body, byte for byte, the call's ids and the
//     booking's) and answers `created` with the neutral order and its `supplier_requests` row; `rejected` for the
//     airline's refusal (`sold-out`), `not_sent` for a request refused before processing (`rate-limited`) and
//     `unknown` for a server error (`server-error`), each with the client's error, by `createFailureKind` unchanged.
//   - The airline card goes to the adapter's extension: the body sent carries the card, the `supplier_requests` row
//     the brand and the last 4 digits only.
//   - A row of a supplier without an adapter is refused before any call.
// The booking flows stay pinned by test/integration/bookings/complete-stripe.int.test.ts,
// test/integration/payments/airline-card-completion.int.test.ts and golden-booking.int.test.ts, unchanged.
//
// The unknown outcome of a source the reconciliation does not look for (the step's note of 2026-11-30): the
// orchestrator's unknown outcome runs on PostgreSQL through `TenantTx` and the bookings repository, for a pending
// booking of the fake source (test/supply/fake-adapter.ts) and one of Amadeus in tenant_alpha. The fake source's booking
// stays pending without `reconcile_until`, so the CHECK `bookings_supplier_fence_ck` (tenant migration 0010) is never
// hit and no reconciliation is queued, while the same write of a window on it fails on the CHECK; the Amadeus booking
// gets its window and its job, as before.
// 2026-12-08 (OBE-218; the owner's pick 2B): the fake source's booking goes to the staff's review at once: both
// `manual_review` columns, the event `booking.reconcile_manual_review` after `booking.supplier_timeout`, and one neutral
// staff alert (`notSearchableReason`). By the owner's decision (rulings T and G8) that case changes its expected values,
// and the harness gains the staff recipients (a spy), the storefront's default locale and the booking's reference; the
// Amadeus case stays equal.
//
// The platform rows (the tenant and its connection, the OTA's own credentials on the stub) are written in one setup
// function, `seedPlatformRows`, with `setAmadeusConnection` of test/helpers, which writes through X-075's builders
// (test/builders/platform-rows.ts; the lead's ruling S18). Proposed (lead), made after the owner's go for wave 81 and
// named in the wave's report, where the owner may change it: this file's name and its two parts.
// 2026-12-08: accepted with the owner's go for wave 82.
import { randomBytes } from "node:crypto";
import { Module, type INestApplicationContext } from "@nestjs/common";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingOrchestrator } from "../../../src/bookings/booking-orchestrator.service";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { buildCreateOrderRequest } from "../../../src/bookings/order-request.builder";
import {
  notSearchableReason,
  RECONCILE_MANUAL_REVIEW_EVENT,
  RECONCILE_WINDOW_MS,
} from "../../../src/bookings/reconcile.service";
import { CheckoutRepository } from "../../../src/checkout/checkout.repository";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { SensitiveCard } from "../../../src/payments/airline-card/sensitive-card";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { SupplyEngine, UnknownSourceError } from "../../../src/supply/engine";
import type { CreateOrderCallResult, CreateOrderQuery } from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { TenantTx } from "../../../src/tenancy/tenant-tx";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderContact, buildOrderTraveler, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { FAKE_SUPPLIER } from "../../supply/fake-adapter";

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** The tenant schema of the test database's template (@velexis/testing), whose key is `alpha`. */
const SCHEMA = "tenant_alpha";
const CONSTRAINT = "bookings_supplier_fence_ck";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
// Test data only: Visa's documented test PAN and a made-up security code, holder and expiry.
const TEST_PAN = "4111111111111111";

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let tenant: { id: string; office: string; connectionId: string };

/**
 * The platform rows of the file, in one place (ruling S18): the tenant `alpha` and its Amadeus connection of `test`, on
 * the OTA's own credentials at the stub (test/helpers/amadeus-connection.ts), written as the platform writes them.
 */
async function seedPlatformRows(credentials: { clientId: string; clientSecret: string }): Promise<void> {
  const id = newId("ten");
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  const connectionId = await setAmadeusConnection(
    { migrator, publisher: redis.client, keys: await testKeyProvider() },
    { tenantId: id, source: "tenant", officeIds: [office], own: { baseUrl: stub.url, ...credentials } },
  );
  tenant = { id, office, connectionId };
}

/** Runs `call` in a job context of the tenant, as a worker job does. */
async function asTenant<T>(call: (requestId: string) => Promise<T>): Promise<T> {
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenant.id);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `create-order-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/** The query of an order of the stub's priced offer 2 for one traveller, with the tenant's office. */
function orderQuery(overrides: Partial<CreateOrderQuery> = {}): CreateOrderQuery {
  const offer = pricedFlightOffer();
  return {
    offers: [{ supplierOfferRef: String(offer["id"]), payload: offer }],
    travelers: [buildOrderTraveler({ travelerId: "1" })],
    contacts: [buildOrderContact()],
    remarks: [],
    reference: newBookingReference(),
    queue: null,
    queuingOfficeId: tenant.office,
    ownerOfficeId: tenant.office,
    issue: false,
    ...overrides,
  };
}

/** Create order through the worker's engine, for the row's `supplier`, with the airline card when given. */
async function createOrder(
  query: CreateOrderQuery,
  options: { readonly supplier?: string; readonly card?: SensitiveCard; readonly bookingId?: string } = {},
): Promise<{ readonly answer: CreateOrderCallResult; readonly bookingId: string }> {
  const bookingId = options.bookingId ?? newId("bkg");
  const answer = await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).createOrder(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: "checkout.complete",
        requestId,
        bookingId,
        signal: new AbortController().signal,
      },
      { supplier: options.supplier ?? "amadeus" },
      query,
      options.card,
    ),
  );
  return { answer, bookingId };
}

/** The statuses the stub answered to Flight Create Orders since the last clear. */
const creates = (): unknown[] =>
  stub
    .requests()
    .filter((entry) => entry.operation === "createFlightOrders")
    .map((entry) => entry.status);

/** The `supplier_requests` row `id` of tenant_alpha. */
async function supplierRequest(id: string) {
  return await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["booking_id", "operation", "amadeus_operation_id", "request_body", "http_status"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

beforeAll(async () => {
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const credentials = {
    clientId: `ota-own-${randomBytes(4).toString("hex")}`,
    clientSecret: randomBytes(24).toString("base64url"),
  };
  stub = await startAmadeusStub({ credentials });
  await seedPlatformRows(credentials);

  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  @Module({
    imports: [
      // The file's calls, one after the other, would empty the default tenant bucket (test/helpers).
      journeyAmadeusLimitsModule(),
      WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) }),
    ],
  })
  class WorkerRootModule {}
  useNextApplicationLoggerOutsideRequests();
  app = await createWorkerApp(WorkerRootModule);
  await app.init();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await app?.close();
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.setDefaultScenario("success");
  stub.clearRequests();
  vi.restoreAllMocks();
});

describe("Create order through the worker's engine, on the Amadeus stub [OBE-128]", () => {
  it("places the order with the tenant's connection and its offices, and sends nothing", async () => {
    const placement = await asTenant((requestId) =>
      app.get(SupplyEngine, { strict: false }).orderPlacement(
        {
          tenantId: tenant.id,
          environment: "test",
          operation: "checkout.complete",
          requestId,
          signal: new AbortController().signal,
        },
        { supplier: "amadeus" },
      ),
    );

    expect(placement).toEqual({
      connectionId: tenant.connectionId,
      queuingOfficeId: tenant.office,
      ownerOfficeId: tenant.office,
    });
    expect(creates()).toEqual([]);
  });

  it("sends the request of before the engine and answers created with the neutral order and its call log row", async () => {
    const client = app.get(AmadeusClient, { strict: false });
    const sent = vi.spyOn(client, "createFlightOrders");
    const query = orderQuery();
    const before = stub.orders.list().length;
    // A claimed booking, which the call log row names (its foreign key).
    const { id: bookingId } = await pendingBooking("amadeus");

    const { answer } = await createOrder(query, { bookingId });

    expect(answer.outcome).toBe("created");
    if (answer.outcome !== "created") {
      return;
    }
    expect(answer.order.recordLocator?.reference).toMatch(/^[A-Z0-9]{5,8}$/);
    expect(answer.order.offers.map((offer) => offer.supplierOfferRef)).toEqual(["2"]);
    expect(stub.orders.list()).toHaveLength(before + 1);
    expect(creates()).toEqual([201]);
    // The builder's body, byte for byte, with the call's ids and the booking's: the request of before.
    const request = buildCreateOrderRequest({
      flightOffers: query.offers.map((offer) => offer.payload),
      travelers: query.travelers,
      contacts: query.contacts,
      remarks: query.remarks,
      reference: query.reference,
      queue: query.queue,
      offices: { queuing: tenant.office, owner: tenant.office },
      issue: false,
    });
    expect(sent).toHaveBeenCalledOnce();
    const [context, input, options] = sent.mock.calls[0] ?? [];
    expect(context).toMatchObject({ tenantId: tenant.id, operation: "checkout.complete", bookingId });
    expect(context).not.toHaveProperty("orderOffice");
    expect(JSON.stringify(input)).toBe(JSON.stringify({ body: request.body, query: request.query }));
    expect(options).toBeUndefined();
    const supplierRequestId = answer.call.supplierRequestId;
    expect(supplierRequestId).toEqual(expect.any(String));
    expect(await supplierRequest(supplierRequestId ?? "")).toMatchObject({
      booking_id: bookingId,
      operation: "checkout.complete",
      // The specification's own spelling of the operation id.
      amadeus_operation_id: "createFligtOrders",
      http_status: 201,
    });
  });

  it("answers the airline's refusal rejected, a request refused before processing not_sent and a server error unknown", async () => {
    for (const [scenario, outcome, code] of [
      ["sold-out", "rejected", "SOLD_OUT"],
      ["rate-limited", "not_sent", undefined],
      ["server-error", "unknown", undefined],
    ] as const) {
      const before = stub.orders.list().length;
      stub.setDefaultScenario(scenario);
      stub.clearRequests();

      const { answer } = await createOrder(orderQuery());

      stub.setDefaultScenario("success");
      expect(answer.outcome, scenario).toBe(outcome);
      expect(answer).toMatchObject({ call: null });
      expect(answer.outcome !== "created" && answer.error.code, scenario).toBeTypeOf("string");
      if (code !== undefined) {
        expect(answer.outcome !== "created" && answer.error.code, scenario).toBe(code);
      }
      // Sent once, never again: Flight Create Orders is a write the client never repeats.
      expect(creates().length, scenario).toBeLessThanOrEqual(1);
      expect(stub.orders.list(), scenario).toHaveLength(before);
    }
  });

  it("sends the airline card through the adapter's extension and keeps the brand and the last 4 digits only in the call log", async () => {
    const client = app.get(AmadeusClient, { strict: false });
    const sent = vi.spyOn(client, "createFlightOrders");
    const card = SensitiveCard.from({
      brand: "VISA",
      holderName: "Anna Berg",
      number: TEST_PAN,
      expiryMonth: 3,
      expiryYear: 2098,
      securityCode: "123",
    });

    const { answer } = await createOrder(orderQuery({ issue: true }), { card });

    expect(answer.outcome).toBe("created");
    const [, input, options] = sent.mock.calls[0] ?? [];
    const body = (input as { body: { data: Record<string, unknown> } }).body;
    expect(body.data["formOfPayments"]).toEqual([
      {
        creditCard: expect.objectContaining({
          brand: "VISA",
          number: TEST_PAN,
          flightOfferIds: ["2"],
          paymentOperationContext: { interactionCondition: "ECOMMERCE" },
        }),
      },
    ]);
    expect(JSON.stringify(options)).not.toContain(TEST_PAN);
    const supplierRequestId = answer.outcome === "created" ? answer.call.supplierRequestId : null;
    const row = await supplierRequest(supplierRequestId ?? "");
    const stored = JSON.stringify(row.request_body);
    expect(stored).toContain('"1111"');
    for (const value of [TEST_PAN, TEST_PAN.slice(-12), '"123"', "2098", "ANNA BERG"]) {
      expect(stored).not.toContain(value);
    }
  });

  it("refuses a row of a supplier without an adapter before any call", async () => {
    await expect(createOrder(orderQuery(), { supplier: "fake-gone" })).rejects.toBeInstanceOf(
      UnknownSourceError,
    );
    expect(stub.requests()).toEqual([]);
  });
});

// ---- The unknown outcome of a source without reconciliation --------------------------------------------------------

/** A pending booking of `supplier` in tenant_alpha whose order was sent a minute ago; answers its id. */
async function pendingBooking(
  supplier: string,
): Promise<{ readonly id: string; readonly reference: string; readonly startedAt: Date }> {
  const id = newId("bkg");
  const reference = newBookingReference();
  const startedAt = new Date(Date.now() - 60_000);
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference,
        status: "pending",
        ticketing_status: "pending",
        supplier,
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 3 * 60 * 60_000),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        customer_id: null,
        create_order_started_at: startedAt,
      })
      .execute(),
  );
  return { id, reference, startedAt };
}

/** The booking's state after the unknown outcome. */
async function bookingState(id: string) {
  return await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .selectFrom("bookings")
      .select(["status", "reconcile_until", "issue_requested", "reconcile_outcome", "ticketing_status"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

/**
 * The orchestrator's unknown outcome (step 2) on PostgreSQL: `TenantTx` on tenant_alpha and the bookings repository
 * for real, the events, the queue, the guest token and the logger as doubles.
 */
function unknownOutcomeHarness() {
  const tenants = { require: () => ({ schemaName: SCHEMA }), requestId: () => "req-obe128" };
  const tx = new TenantTx(tenantDb, tenants as unknown as TenantContext);
  const event = vi.fn((_trx: unknown, _bookingId: string, _event: Record<string, unknown>) =>
    Promise.resolve(),
  );
  const add = vi.fn(() => Promise.resolve());
  const enqueue = vi.fn((_trx: unknown, _alert: Record<string, unknown>) => Promise.resolve());
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const guestAccess = {
    issue: vi.fn(() => Promise.resolve({})),
    deliver: vi.fn(() => ({ bookingToken: null, bookingTokenExpiresAt: null })),
  };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  const orchestrator = new BookingOrchestrator(
    tx,
    tenants as never,
    unreached, // callers
    unreached, // requestContext
    unreached, // customers
    new BookingsRepository(),
    new CheckoutRepository(),
    unreached, // payments
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    { event } as never,
    unreached, // pricedOffers
    unreached, // amadeus
    unreached, // engine
    unreached, // gateway
    { enqueue } as never, // staffRecipients: the review of a source the reconciliation does not look for (OBE-218)
    unreached, // paymentsQueue
    { add } as never,
    unreached, // reconcile
    guestAccess as never,
    { now: () => new Date() } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  const run = (bookingId: string): Promise<unknown> =>
    (
      orchestrator as unknown as {
        unknownOutcome(...args: unknown[]): Promise<unknown>;
      }
    ).unknownOutcome(
      {
        tenantId: tenant.id,
        key: "alpha",
        schemaName: SCHEMA,
        environment: "test",
        actor: { type: "guest", id: null },
        requestId: "req-obe128",
      },
      { checkout: { id: newId("chk") }, settings: { defaultLocale: "en" } },
      { booking: { id: bookingId } },
      "SUPPLIER_TIMEOUT",
      { repriced: undefined, issue: true },
      undefined,
    );
  return { run, event, add, enqueue, logger };
}

describe("the unknown outcome of a source the reconciliation does not look for [OBE-128, the note of 2026-11-30]", () => {
  it("keeps the fake source's booking pending without reconcile_until: the CHECK is never hit and nothing is queued", async () => {
    const booking = await pendingBooking(FAKE_SUPPLIER);
    const h = unknownOutcomeHarness();

    const answer = await h.run(booking.id);

    expect(answer).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: booking.id },
    });
    // The transaction committed: no error was caught and logged (a CHECK violation would be `reconcile_not_scheduled`).
    expect(h.logger.error).not.toHaveBeenCalled();
    expect(await bookingState(booking.id)).toEqual({
      status: "pending",
      reconcile_until: null,
      issue_requested: true,
      reconcile_outcome: "manual_review",
      ticketing_status: "manual_review",
    });
    expect(h.event).toHaveBeenCalledTimes(2);
    expect(h.event.mock.calls[0]?.[2]).toMatchObject({
      type: "booking.supplier_timeout",
      data: { reason: "SUPPLIER_TIMEOUT", reconcileUntil: null },
    });
    expect(h.event.mock.calls[1]?.[2]).toMatchObject({
      type: RECONCILE_MANUAL_REVIEW_EVENT,
      statusFrom: "pending",
      statusTo: "pending",
      data: { reconcileOutcome: "manual_review", reason: "SUPPLIER_TIMEOUT" },
    });
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({
      templateKey: "staff.manual_review",
      bookingId: booking.id,
      data: { review: { reason: notSearchableReason(booking.reference) } },
    });
    expect(h.add).not.toHaveBeenCalled();

    // The window the unknown outcome writes for Amadeus is what the CHECK refuses on this booking.
    await expect(
      tenantTx(tenantDb, SCHEMA, (trx) =>
        trx
          .updateTable("bookings")
          .set({ reconcile_until: new Date(booking.startedAt.getTime() + RECONCILE_WINDOW_MS) })
          .where("id", "=", booking.id)
          .execute(),
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
  });

  it("gives an Amadeus booking its window and its first reconciliation, as before", async () => {
    const booking = await pendingBooking("amadeus");
    const h = unknownOutcomeHarness();

    expect(await h.run(booking.id)).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });

    expect(h.logger.error).not.toHaveBeenCalled();
    const state = await bookingState(booking.id);
    expect(state.status).toBe("pending");
    expect(state.reconcile_until?.getTime()).toBe(booking.startedAt.getTime() + RECONCILE_WINDOW_MS);
    expect(h.add).toHaveBeenCalledOnce();
    expect(h.event.mock.calls[0]?.[2]).toMatchObject({
      data: { reconcileUntil: new Date(booking.startedAt.getTime() + RECONCILE_WINDOW_MS).toISOString() },
    });
  });
});
