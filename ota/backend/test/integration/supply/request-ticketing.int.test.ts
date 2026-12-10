// Request ticketing through the ingestion engine (OBE-132, its steps 1 to 6; multi-supplier plan §4.1, the row
// "Request ticketing", and §4.9, steps 7 and 8, plan key E3-09) against PostgreSQL 16, Redis 7 and the Amadeus stub only,
// in the worker's module graph (`WorkerModule`, as create-order-engine.int.test.ts): the engine that
// `SupplyEngineWorkerModule` builds on the worker's Amadeus client asks a booking's source to ticket its order through
// the Amadeus adapter, by the row's supplier.
//   - `requestTicketing` sends the Flight Order Issue of before the engine (`buildIssueRequest` of the order's offers,
//     byte for byte, with the call's ids, the booking's and its order office) and answers `issued` with the neutral
//     order, its tickets and its `supplier_requests` row; `rejected` for the airline's refusal (`ticketing-failed`) and
//     `unknown` for a server error (`server-error`), each with the client's error and no call record, by
//     `createFailureKind` unchanged.
//   - A row of a supplier without an adapter is refused before any call.
// The issuance of checkout.complete stays pinned by test/integration/bookings/complete-stripe.int.test.ts,
// test/integration/bookings/ticketing.int.test.ts and golden-booking.int.test.ts, unchanged.
//
// The orchestrator's issue step (step 5 of checkout.complete) runs on PostgreSQL through the worker's `TenantTx`, the
// bookings repository, the order recorder and the staff recipients, with the engine over the fake source
// (test/supply/fake-adapter.ts), for a confirmed booking of that source in tenant_alpha:
//   - `accepted`: the booking event `booking.ticketing_accepted`, no ticket row, the booking `confirmed` and its
//     ticketing `pending` with no next attempt; a second issue sends nothing;
//   - a failure of a source paid from a supplier balance (and, the step's note of 2026-11-30, of the fake source paid
//     by the agency, which is not Amadeus): `failed` with no `ticketing_next_attempt_at`, so the CHECK
//     `bookings_supplier_fence_ck` (tenant migration 0010) is never hit, and a staff alert in the outbox; the same
//     write of a next attempt on that booking fails on the CHECK.
// The record step's own next attempt (order-recorder.ts, an order created with `issue` whose tickets are missing) is
// OBE-217's file and not this one's.
//
// The platform rows (the tenant and its connection, the OTA's own credentials on the stub) are written in one setup
// function, `seedPlatformRows`, with `setAmadeusConnection` of test/helpers, which writes through X-075's builders
// (test/builders/platform-rows.ts; the lead's ruling S18). Proposed (lead), made after the owner's go for wave 82 and
// named in the wave's report, where the owner may change it: this file's name and its two parts.
// 2026-12-09: accepted with the owner's go for wave 83.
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
import {
  BookingOrchestrator,
  TICKETING_NOT_RESENT,
} from "../../../src/bookings/booking-orchestrator.service";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { OrderRecorder } from "../../../src/bookings/order-recorder";
import { buildIssueRequest } from "../../../src/bookings/order-request.builder";
import { TICKETING_ACCEPTED_EVENT } from "../../../src/bookings/ticketing.service";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { StaffRecipients } from "../../../src/notifications/staff-recipients";
import { PaymentsRepository } from "../../../src/payments/payments.repository";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { NO_HOOK_BINDINGS, SupplyEngine, UnknownSourceError } from "../../../src/supply/engine";
import type {
  CreateOrderCallResult,
  RequestTicketingCallResult,
  RequestTicketingQuery,
  SupplierCapabilities,
} from "../../../src/supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../../../src/supply/registry/supply-registry";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext, type RequestTenant } from "../../../src/tenancy/tenant-context";
import { TenantTx } from "../../../src/tenancy/tenant-tx";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderContact, buildOrderTraveler, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import {
  FAKE_SUPPLIER,
  FakeAdapter,
  fakeOffer,
  fakeOrder,
  type FakeRequestTicketingStep,
} from "../../supply/fake-adapter";

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** The tenant schema of the test database's template (@velexis/testing), whose key is `alpha`. */
const SCHEMA = "tenant_alpha";
const CONSTRAINT = "bookings_supplier_fence_ck";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
/** The ticketing declaration of a source that tickets later and is paid from a supplier balance. */
const BALANCE_PAID: SupplierCapabilities["ticketing"] = {
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: true,
};

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let tenant: { id: string; office: string };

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
  await setAmadeusConnection(
    { migrator, publisher: redis.client, keys: await testKeyProvider() },
    { tenantId: id, source: "tenant", officeIds: [office], own: { baseUrl: stub.url, ...credentials } },
  );
  tenant = { id, office };
}

/** Runs `call` in a job context of the tenant, as a worker job does. */
async function asTenant<T>(call: (requestId: string) => Promise<T>): Promise<T> {
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenant.id);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `request-ticketing-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/** The call context of the booking `bookingId` in a job of the tenant. */
const callContext = (requestId: string, bookingId: string) => ({
  tenantId: tenant.id,
  environment: "test" as const,
  operation: "checkout.complete",
  requestId,
  bookingId,
  signal: new AbortController().signal,
});

/** An order of the stub's priced offer 2 for one traveller, created through the worker's engine. */
async function createdOrder(bookingId: string): Promise<CreateOrderCallResult> {
  const offer = pricedFlightOffer();
  return await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).createOrder(
      callContext(requestId, bookingId),
      { supplier: "amadeus" },
      {
        offers: [{ supplierOfferRef: String(offer["id"]), payload: offer }],
        travelers: [buildOrderTraveler({ travelerId: "1" })],
        contacts: [buildOrderContact()],
        remarks: [],
        reference: newBookingReference(),
        queue: null,
        queuingOfficeId: tenant.office,
        ownerOfficeId: tenant.office,
        issue: false,
      },
    ),
  );
}

/** Request ticketing through the worker's engine, for the row's `supplier`. */
async function requestTicketing(
  query: RequestTicketingQuery,
  bookingId: string,
  supplier = "amadeus",
): Promise<RequestTicketingCallResult> {
  return await asTenant((requestId) =>
    app
      .get(SupplyEngine, { strict: false })
      .requestTicketing(callContext(requestId, bookingId), { supplier }, query),
  );
}

/** The statuses the stub answered to Flight Order Issue since the last clear. */
const issues = (): unknown[] =>
  stub
    .requests()
    .filter((entry) => entry.operation === "issueFlightOrder")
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

/** A booking of `supplier` in tenant_alpha with `status`, its ticketing pending; answers its id. */
async function booking(supplier: string, status: "pending" | "confirmed"): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        status,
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
        create_order_started_at: new Date(Date.now() - 60_000),
      })
      .execute(),
  );
  return id;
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

describe("Request ticketing through the worker's engine, on the Amadeus stub [OBE-132]", () => {
  it("sends the Flight Order Issue of before the engine and answers issued with the neutral order, its tickets and its call log row", async () => {
    const bookingId = await booking("amadeus", "pending");
    const created = await createdOrder(bookingId);
    expect(created.outcome).toBe("created");
    const supplierOrderRef = created.outcome === "created" ? created.order.supplierOrderRef : "";
    const client = app.get(AmadeusClient, { strict: false });
    const sent = vi.spyOn(client, "issueFlightOrder");
    stub.clearRequests();

    const answer = await requestTicketing(
      { supplierOrderRef, supplierOfferRefs: ["2"], ownerOfficeId: tenant.office, queuingOfficeId: null },
      bookingId,
    );

    expect(answer.outcome).toBe("issued");
    if (answer.outcome !== "issued") {
      return;
    }
    expect(answer.order.supplierOrderRef).toBe(supplierOrderRef);
    expect(answer.order.tickets).toEqual([
      expect.objectContaining({ documentType: "ETICKET", documentStatus: "ISSUED", travelerId: "1" }),
    ]);
    expect(issues()).toHaveLength(1);
    // `buildIssueRequest` of the order's offers, byte for byte, with the call's ids and the booking's office.
    expect(sent).toHaveBeenCalledOnce();
    const [context, input, ...rest] = sent.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      tenantId: tenant.id,
      operation: "checkout.complete",
      bookingId,
      orderOffice: tenant.office,
    });
    expect(context).not.toHaveProperty("signal");
    expect(JSON.stringify(input)).toBe(
      JSON.stringify({ flightOrderId: supplierOrderRef, body: buildIssueRequest(["2"]) }),
    );
    expect(rest).toEqual([]);
    const supplierRequestId = answer.call.supplierRequestId;
    expect(supplierRequestId).toEqual(expect.any(String));
    expect(await supplierRequest(supplierRequestId ?? "")).toMatchObject({
      booking_id: bookingId,
      operation: "checkout.complete",
      http_status: issues()[0],
    });
  });

  it("answers the airline's refusal rejected and a server error unknown, with the client's error and no call record", async () => {
    for (const [scenario, outcome, code] of [
      ["ticketing-failed", "rejected", "TICKETING_FAILED"],
      ["server-error", "unknown", undefined],
    ] as const) {
      const bookingId = await booking("amadeus", "pending");
      const created = await createdOrder(bookingId);
      const supplierOrderRef = created.outcome === "created" ? created.order.supplierOrderRef : "";
      stub.setDefaultScenario(scenario);
      stub.clearRequests();

      const answer = await requestTicketing(
        { supplierOrderRef, supplierOfferRefs: ["2"], ownerOfficeId: tenant.office, queuingOfficeId: null },
        bookingId,
      );

      stub.setDefaultScenario("success");
      expect(answer.outcome, scenario).toBe(outcome);
      expect(answer, scenario).toMatchObject({ call: null });
      expect(answer.outcome !== "issued" && answer.outcome !== "accepted" && answer.error.code).toBeTypeOf(
        "string",
      );
      if (code !== undefined) {
        expect(answer.outcome !== "issued" && answer.outcome !== "accepted" && answer.error.code).toBe(code);
      }
      // Sent once, never again: Flight Order Issue is a write the client never repeats.
      expect(issues().length, scenario).toBeLessThanOrEqual(1);
    }
  });

  it("refuses a row of a supplier without an adapter before any call", async () => {
    await expect(
      requestTicketing(
        {
          supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
          supplierOfferRefs: ["2"],
          ownerOfficeId: null,
          queuingOfficeId: null,
        },
        newId("bkg"),
        "fake-gone",
      ),
    ).rejects.toBeInstanceOf(UnknownSourceError);
    expect(stub.requests()).toEqual([]);
  });
});

// ---- The orchestrator's issue step with the fake source ------------------------------------------------------------

/** The booking's ticketing columns, its tickets and its events. */
async function ticketingState(id: string) {
  return await tenantTx(tenantDb, SCHEMA, async (trx) => ({
    booking: await trx
      .selectFrom("bookings")
      .select([
        "status",
        "ticketing_status",
        "ticketing_attempts",
        "ticketing_next_attempt_at",
        "ticketing_error_code",
        "issued_at",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
    tickets: await trx.selectFrom("booking_tickets").select("id").where("booking_id", "=", id).execute(),
    events: await trx
      .selectFrom("booking_events")
      .select(["type", "data", "visible_to_customer"])
      .where("booking_id", "=", id)
      .orderBy("created_at")
      .execute(),
    notifications: await trx
      .selectFrom("notifications")
      .select(["template_key", "dedupe_key", "payload"])
      .where("booking_id", "=", id)
      .execute(),
  }));
}

/**
 * The orchestrator's issue step (step 5) on PostgreSQL: the worker's `TenantTx`, the bookings repository, the order
 * recorder and the staff recipients for real, the engine over the fake source with `capabilities` and `steps`, the
 * logger as a double; never the Amadeus client.
 */
function issueHarness(
  capabilities: Partial<SupplierCapabilities>,
  steps: readonly FakeRequestTicketingStep[],
) {
  const fake = new FakeAdapter({ capabilities }).scriptRequestTicketing(...steps);
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the issue step reads no sources")),
      adapter: (supplier: string) => {
        if (supplier !== FAKE_SUPPLIER) {
          throw new UnknownSupplierError(supplier);
        }
        return fake as RegisteredAdapter;
      },
    },
    NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn() } as never,
  );
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  const tenants = app.get(TenantContext, { strict: false });
  const orchestrator = new BookingOrchestrator(
    app.get(TenantTx, { strict: false }),
    tenants,
    unreached, // callers
    unreached, // requestContext
    unreached, // customers
    new BookingsRepository(),
    unreached, // checkouts
    new PaymentsRepository(),
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    app.get(OrderRecorder, { strict: false }),
    unreached, // pricedOffers
    unreached, // amadeus: the issue goes through the engine
    engine,
    unreached, // gateway
    app.get(StaffRecipients, { strict: false }),
    unreached, // paymentsQueue
    unreached, // bookingsQueue
    unreached, // reconcile
    unreached, // guestAccess
    { now: () => new Date() } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  const order = fakeOrder({ offers: [fakeOffer({ supplierOfferRef: "1" })] });
  const run = (bookingId: string): Promise<unknown> =>
    asTenant((requestId) => {
      const current: RequestTenant = { ...tenants.require(), actor: { type: "guest", id: null }, requestId };
      return (orchestrator as unknown as { issue(...args: unknown[]): Promise<unknown> }).issue(
        current,
        { id: bookingId },
        order,
        [],
        false,
        "en",
      );
    });
  return { fake, run, logger };
}

describe("the issue step of checkout.complete through the engine, with the fake source [OBE-132]", () => {
  it("stores accepted as a booking event: no ticket row, the booking not ticketed, and no second request leaves", async () => {
    const id = await booking(FAKE_SUPPLIER, "confirmed");
    const h = issueHarness({ ticketing: BALANCE_PAID }, [{ outcome: "accepted" }]);

    await h.run(id);

    expect(h.logger.error).not.toHaveBeenCalled();
    const state = await ticketingState(id);
    expect(state.booking).toEqual({
      status: "confirmed",
      ticketing_status: "pending",
      ticketing_attempts: 1,
      ticketing_next_attempt_at: null,
      ticketing_error_code: null,
      issued_at: null,
    });
    expect(state.tickets).toEqual([]);
    expect(state.events).toEqual([
      { type: TICKETING_ACCEPTED_EVENT, data: { attempt: 1 }, visible_to_customer: false },
    ]);
    expect(state.notifications).toEqual([]);

    // The booking is `pending` again; the acceptance, read in the claim, keeps a second request from leaving.
    await h.run(id);
    expect(h.fake.callsOf("requestTicketing.request")).toHaveLength(1);
    expect((await ticketingState(id)).booking).toMatchObject({
      ticketing_attempts: 1,
      ticketing_status: "pending",
    });
  });

  it("schedules no next attempt for a failure of a source paid from a supplier balance and alerts the staff; the CHECK is never hit [OBE-132 AC]", async () => {
    for (const step of [
      { outcome: "rejected" },
      { outcome: "balance_refused" },
      { outcome: "unknown" },
    ] as const) {
      const id = await booking(FAKE_SUPPLIER, "confirmed");
      const h = issueHarness({ ticketing: BALANCE_PAID }, [step]);

      await h.run(id);

      // The result transaction committed: nothing was thrown (a CHECK violation would be).
      const state = await ticketingState(id);
      expect(state.booking, step.outcome).toMatchObject({
        status: "confirmed",
        ticketing_status: "failed",
        ticketing_attempts: 1,
        ticketing_next_attempt_at: null,
      });
      expect(state.tickets).toEqual([]);
      expect(state.events).toEqual([
        {
          type: "booking.ticketing_failed",
          data: { attempt: 1, code: state.booking.ticketing_error_code, retried: false },
          visible_to_customer: false,
        },
      ]);
      expect(state.notifications.map((row) => [row.template_key, row.dedupe_key])).toEqual([
        ["staff.manual_review", `staff.manual_review:${id}:${TICKETING_NOT_RESENT}`],
      ]);
      // No re-send: the booking is `failed`, so a second issue step leaves it.
      await h.run(id);
      expect(h.fake.callsOf("requestTicketing.request")).toHaveLength(1);
    }
  });

  it("writes no next attempt for a failed issuance of the fake source paid by the agency, which the CHECK would refuse [the note of 2026-11-30]", async () => {
    const id = await booking(FAKE_SUPPLIER, "confirmed");
    const h = issueHarness({}, [{ outcome: "rejected" }]);

    await h.run(id);

    expect((await ticketingState(id)).booking).toMatchObject({
      ticketing_status: "failed",
      ticketing_next_attempt_at: null,
      ticketing_error_code: "TICKETING_FAILED",
    });
    // The next attempt the Amadeus path writes is what the CHECK refuses on this booking.
    await expect(
      tenantTx(tenantDb, SCHEMA, (trx) =>
        trx
          .updateTable("bookings")
          .set({ ticketing_next_attempt_at: new Date(Date.now() + 5 * 60_000) })
          .where("id", "=", id)
          .execute(),
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
  });
});
