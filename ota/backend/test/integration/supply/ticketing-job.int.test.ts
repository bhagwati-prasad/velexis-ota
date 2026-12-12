// The ticketing job through the ingestion engine (OBE-133, its steps 1 to 6; multi-supplier plan §4.1 and §4.9, plan
// key E3-10; OADR-0008 points 4 and 5; OADR-0020 items 5 and 8 in the part OBE-133 builds) against PostgreSQL 16,
// Redis 7 and the Amadeus stub only, in the worker's module graph (`WorkerModule`, as request-ticketing.int.test.ts).
//
// Part 1, the job of the worker on the Amadeus stub: `TicketingService`, as Nest builds it, reads a booking's order
// through `SupplyEngine.readOrder` and requests its tickets through `SupplyEngine.requestTicketing`, by the claimed
// row's supplier; the Amadeus adapter sends the Flight Order Management GET and the Flight Order Issue of before the
// engine (`buildIssueRequest` of the order's offers, byte for byte), with the job's operation `ticketing.issue`, its
// request id, the booking and its order office, and each call writes its `supplier_requests` row. A read that shows
// tickets an earlier request issued records them and sends no Flight Order Issue (OADR-0008 point 4). The job's
// Amadeus behaviour, its retries and alerts stay pinned by test/integration/bookings/ticketing.int.test.ts and
// golden-booking.int.test.ts, unchanged.
//
// Part 2, the job on PostgreSQL through the worker's `TenantTx`, the ticketing and bookings repositories, the order
// recorder, the outbox and the staff recipients, with the engine over the fake source (test/supply/fake-adapter.ts)
// registered as `amadeus`, for a confirmed booking of tenant_alpha whose retry is due:
//   - `accepted`: the booking event `booking.ticketing_accepted`, no ticket row, the booking `confirmed` and `pending`
//     with no next attempt; five scans (`dueBookingIds`, then an attempt for each id) send no second request; an
//     abandoned claim after it only reads the order and records the tickets the read shows;
//   - a failure of a source paid from a supplier balance: `failed` with no next attempt, `booking.ticketing_failed`
//     with `retried: false` and the staff alert `staff.manual_review` of kind TICKETING_NOT_RESENT (the dedupe key of
//     checkout.complete's issue step), and no scan takes the booking again.
//
// The platform rows (the tenant and its connection, the OTA's own credentials on the stub) are written in one setup
// function, `seedPlatformRows`, with `setAmadeusConnection` of test/helpers, which writes through X-075's builders
// (test/builders/platform-rows.ts; the lead's ruling S18). Proposed (lead), made after the owner's go for wave 83 and
// named in the wave's report, where the owner may change it: this file's two parts, and the fake registered as
// `amadeus` to stand for a source the job serves.
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes } from "node:crypto";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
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
import { TICKETING_NOT_RESENT } from "../../../src/bookings/booking-orchestrator.service";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { OrderRecorder } from "../../../src/bookings/order-recorder";
import { buildIssueRequest } from "../../../src/supply/adapters/amadeus/issue-request";
import {
  TICKETING_ACCEPTED_EVENT,
  TICKETING_OPERATION,
  TicketingRepository,
  TicketingService,
  type TicketingOutcome,
} from "../../../src/bookings/ticketing.service";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { OutboxService } from "../../../src/notifications/outbox.service";
import { StaffRecipients } from "../../../src/notifications/staff-recipients";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../../../src/supply/engine";
import type { CreateOrderCallResult, SupplierCapabilities } from "../../../src/supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../../../src/supply/registry/supply-registry";
import type { PlatformTenant } from "../../../src/tenancy/platform-read.types";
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
import { FakeAdapter, fakeOffer, fakeOrder, fakeTicket } from "../../supply/fake-adapter";

const SETUP_TIMEOUT_MS = 30_000;
const MINUTE = 60_000;
const quietPoolLogger = { error: (): void => undefined };
/** The tenant schema of the test database's template (@velexis/testing), whose key is `alpha`. */
const SCHEMA = "tenant_alpha";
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

/** Runs `call` in a job context of the tenant, as a worker job does, with the tenant's platform row. */
async function asTenant<T>(call: (row: PlatformTenant, requestId: string) => Promise<T>): Promise<T> {
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenant.id);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `ticketing-job-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(row, requestId));
}

/** An order of the stub's priced offer 2 for one traveller, created through the worker's engine. */
async function createdOrder(bookingId: string): Promise<string> {
  const offer = pricedFlightOffer();
  const created: CreateOrderCallResult = await asTenant((_row, requestId) =>
    app.get(SupplyEngine, { strict: false }).createOrder(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: "checkout.complete",
        requestId,
        bookingId,
        signal: new AbortController().signal,
      },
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
  if (created.outcome !== "created") {
    throw new Error(`the stub created no order: ${created.outcome}`);
  }
  return created.order.supplierOrderRef;
}

/**
 * A confirmed Amadeus booking of tenant_alpha whose order is `orderRef`, as checkout.complete leaves one whose first
 * issuance failed: `failed`, one attempt, its retry due a minute ago. Answers its id.
 */
async function dueBooking(orderRef: string, id = newId("bkg")): Promise<string> {
  const departure = new Date(Date.now() + 30 * 24 * 60 * MINUTE);
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        status: "confirmed",
        ticketing_status: "failed",
        ticketing_attempts: 1,
        ticketing_last_attempt_at: new Date(Date.now() - 10 * MINUTE),
        ticketing_next_attempt_at: new Date(Date.now() - MINUTE),
        ticketing_error_code: "TICKETING_FAILED",
        supplier: "amadeus",
        supplier_order_ref: orderRef,
        amadeus_order_id: orderRef,
        owner_office_id: tenant.office,
        queuing_office_id: tenant.office,
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 3 * 60 * MINUTE),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        amount_paid: "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        customer_id: null,
        create_order_started_at: new Date(Date.now() - 60 * MINUTE),
      })
      .execute(),
  );
  return id;
}

/** The booking's ticketing columns, its tickets, its events and its notifications. */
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
        "order_snapshot",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
    tickets: await trx
      .selectFrom("booking_tickets")
      .select(["document_number", "details"])
      .where("booking_id", "=", id)
      .execute(),
    events: await trx
      .selectFrom("booking_events")
      .select(["type", "data", "visible_to_customer"])
      .where("booking_id", "=", id)
      .orderBy("created_at")
      .execute(),
    notifications: await trx
      .selectFrom("notifications")
      .select(["template_key", "dedupe_key"])
      .where("booking_id", "=", id)
      .execute(),
    requests: await trx
      .selectFrom("supplier_requests")
      .select(["operation", "amadeus_operation_id", "request_body", "http_status"])
      .where("booking_id", "=", id)
      .orderBy("created_at")
      .execute(),
  }));
}

/** The stub's requests about the order `orderRef`, by Amadeus operation. */
const stubCalls = (orderRef: string, operation: "getFlightOrder" | "issueFlightOrder") =>
  stub
    .requests()
    .filter((entry) => entry.operation === operation && entry.path.includes(encodeURIComponent(orderRef)));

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

// ---- Part 1: the worker's job on the Amadeus stub -----------------------------------------------------------------

describe("the ticketing job of the worker through the engine, on the Amadeus stub [OBE-133]", () => {
  it("reads the order, then sends the Flight Order Issue of before the engine once and records its tickets [OBE-133 AC1]", async () => {
    const bookingId = newId("bkg");
    const orderRef = await createdOrder(bookingId);
    await dueBooking(orderRef, bookingId);
    const client = app.get(AmadeusClient, { strict: false });
    const read = vi.spyOn(client, "getFlightOrder");
    const issue = vi.spyOn(client, "issueFlightOrder");
    stub.clearRequests();

    const outcome: TicketingOutcome = await asTenant((row, requestId) =>
      app.get(TicketingService, { strict: false }).attempt(row, bookingId, requestId),
    );

    expect(outcome).toEqual({ outcome: "ticketed", via: "issue", coverage: "full", attempts: 2 });
    // Read first, then one request: the GET of the order, then its Flight Order Issue.
    expect(stubCalls(orderRef, "getFlightOrder")).toHaveLength(1);
    expect(stubCalls(orderRef, "issueFlightOrder").map((call) => call.status)).toEqual([200]);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0]).toMatchObject({
      tenantId: tenant.id,
      operation: TICKETING_OPERATION,
      bookingId,
      orderOffice: tenant.office,
    });
    expect(issue).toHaveBeenCalledOnce();
    const [context, input] = issue.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      tenantId: tenant.id,
      operation: TICKETING_OPERATION,
      bookingId,
      orderOffice: tenant.office,
    });
    expect(context).not.toHaveProperty("signal");
    // `buildIssueRequest` of the offers the read showed, byte for byte.
    expect(JSON.stringify(input)).toBe(
      JSON.stringify({ flightOrderId: orderRef, body: buildIssueRequest(["2"]) }),
    );

    const state = await ticketingState(bookingId);
    expect(state.booking).toMatchObject({
      status: "ticketed",
      ticketing_status: "issued",
      ticketing_attempts: 2,
      ticketing_next_attempt_at: null,
      ticketing_error_code: null,
    });
    expect(state.tickets).toHaveLength(1);
    expect(state.events.map((event) => event.type)).toEqual(["booking.ticketed"]);
    expect(state.requests.map((row) => [row.operation, row.amadeus_operation_id])).toEqual([
      [TICKETING_OPERATION, "getFlightOrder"],
      [TICKETING_OPERATION, "issueFlightOrder"],
    ]);
  });

  it("records the tickets a read shows and sends no Flight Order Issue [OBE-133 AC1]", async () => {
    const bookingId = newId("bkg");
    const orderRef = await createdOrder(bookingId);
    await dueBooking(orderRef, bookingId);
    // An earlier request issued the tickets (as a timed-out issue may have): the stub's order holds them.
    const issued = await asTenant((_row, requestId) =>
      app.get(SupplyEngine, { strict: false }).requestTicketing(
        {
          tenantId: tenant.id,
          environment: "test",
          operation: "test.setup",
          requestId,
          bookingId,
          signal: new AbortController().signal,
        },
        { supplier: "amadeus" },
        {
          supplierOrderRef: orderRef,
          supplierOfferRefs: ["2"],
          ownerOfficeId: tenant.office,
          queuingOfficeId: null,
        },
      ),
    );
    expect(issued.outcome).toBe("issued");
    stub.clearRequests();

    const outcome = await asTenant((row, requestId) =>
      app.get(TicketingService, { strict: false }).attempt(row, bookingId, requestId),
    );

    expect(outcome).toEqual({ outcome: "ticketed", via: "resync", coverage: "full", attempts: 2 });
    expect(stubCalls(orderRef, "getFlightOrder")).toHaveLength(1);
    expect(stubCalls(orderRef, "issueFlightOrder")).toEqual([]);
    expect((await ticketingState(bookingId)).booking).toMatchObject({
      status: "ticketed",
      ticketing_status: "issued",
    });
  });
});

// ---- Part 2: the job on PostgreSQL with the fake source -----------------------------------------------------------

/**
 * The job on PostgreSQL: the worker's `TenantTx`, the ticketing and bookings repositories, the order recorder, the
 * outbox and the staff recipients for real, the engine over the fake source registered as `amadeus` with
 * `capabilities`, the logger as a double. `scan` runs one scan as the scan job does: `dueBookingIds`, then an attempt
 * for each id of the booking.
 */
function jobHarness(capabilities: Partial<SupplierCapabilities>) {
  const fake = new FakeAdapter({ supplier: "amadeus", capabilities });
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the job reads no sources")),
      adapter: (supplier: string) => {
        if (supplier !== "amadeus") {
          throw new UnknownSupplierError(supplier);
        }
        return fake as RegisteredAdapter;
      },
    },
    NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
  );
  const logger = { setContext: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const repository = app.get(TicketingRepository, { strict: false });
  const service = new TicketingService(
    app.get(TenantTx, { strict: false }),
    repository,
    new BookingsRepository(),
    app.get(OrderRecorder, { strict: false }),
    engine,
    app.get(OutboxService, { strict: false }),
    app.get(StaffRecipients, { strict: false }),
    { now: () => new Date() } as never,
    app.get(ConfigService, { strict: false }),
    logger as never,
  );
  Object.assign(service, { platform: app.get(PlatformCache, { strict: false }) });
  const attempt = (bookingId: string): Promise<TicketingOutcome> =>
    asTenant((row, requestId) => service.attempt(row, bookingId, requestId));
  const scan = (bookingId: string): Promise<TicketingOutcome[]> =>
    asTenant(async (row, requestId) => {
      const due = await app
        .get(TenantTx, { strict: false })
        .run((trx) => repository.dueBookingIds(trx, { now: new Date(), paidOnly: false, limit: 100 }));
      const outcomes: TicketingOutcome[] = [];
      for (const id of due.filter((dueId) => dueId === bookingId)) {
        outcomes.push(await service.attempt(row, id, requestId));
      }
      return outcomes;
    });
  return { fake, logger, attempt, scan, requests: () => fake.callsOf("requestTicketing.request") };
}

/** Marks the booking's ticketing as claimed `ago` milliseconds ago and never finished (an abandoned claim). */
async function abandonClaim(id: string, ago: number): Promise<void> {
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .updateTable("bookings")
      .set({ ticketing_status: "in_progress", ticketing_last_attempt_at: new Date(Date.now() - ago) })
      .where("id", "=", id)
      .execute(),
  );
}

describe("the ticketing job on PostgreSQL through the engine, with the fake source [OBE-133]", () => {
  it("records accepted, sends no second request over five scans, and only reads the order on an abandoned claim after it [OBE-133 AC2]", async () => {
    const id = await dueBooking(`fake-order-${randomBytes(4).toString("hex")}`);
    const h = jobHarness({ ticketing: BALANCE_PAID });
    h.fake.scriptRequestTicketing({ outcome: "accepted" });

    expect(await h.scan(id)).toEqual([{ outcome: "accepted", attempts: 2 }]);
    let state = await ticketingState(id);
    expect(state.booking).toMatchObject({
      status: "confirmed",
      ticketing_status: "pending",
      ticketing_attempts: 2,
      ticketing_next_attempt_at: null,
      ticketing_error_code: null,
    });
    expect(state.tickets).toEqual([]);
    expect(state.events).toEqual([
      { type: TICKETING_ACCEPTED_EVENT, data: { attempt: 2 }, visible_to_customer: false },
    ]);

    for (let scan = 1; scan <= 5; scan += 1) {
      expect(await h.scan(id), `scan ${scan}`).toEqual([]);
    }
    expect(h.requests()).toHaveLength(1);

    // An abandoned claim is due again: its attempt reads the order (no ticket yet) and sends nothing.
    await abandonClaim(id, 6 * MINUTE);
    expect(await h.scan(id)).toEqual([{ outcome: "awaiting_tickets", attempts: 2 }]);
    expect((await ticketingState(id)).booking).toMatchObject({
      ticketing_status: "pending",
      ticketing_attempts: 2,
      ticketing_next_attempt_at: null,
    });

    // Then the read shows the tickets: recorded with the snapshot as the adapter redacted it, still no request.
    await abandonClaim(id, 6 * MINUTE);
    const order = fakeOrder({ offers: [fakeOffer({ supplierOfferRef: "1" })] });
    const ticketed = {
      ...order,
      tickets: [fakeTicket("1", { details: { supplier: "fake", redactedBy: "the adapter" } })],
      snapshot: { supplier: "fake", order: order.supplierOrderRef, redactedBy: "the adapter" },
    };
    h.fake.scriptReadOrder({ outcome: "order", order: ticketed });
    expect(await h.scan(id)).toEqual([{ outcome: "ticketed", via: "resync", coverage: "full", attempts: 2 }]);
    expect(h.requests()).toHaveLength(1);
    state = await ticketingState(id);
    expect(state.booking).toMatchObject({ status: "ticketed", ticketing_status: "issued" });
    expect(state.booking.order_snapshot).toEqual(ticketed.snapshot);
    expect(state.tickets).toEqual([
      {
        document_number: ticketed.tickets[0]?.documentNumber,
        details: { supplier: "fake", redactedBy: "the adapter" },
      },
    ]);
    expect(state.events.map((event) => event.type)).toEqual([TICKETING_ACCEPTED_EVENT, "booking.ticketed"]);
  });

  it("schedules no retry for a failure of a source paid from a supplier balance, alerts the staff, and no scan takes it again [OBE-133]", async () => {
    for (const step of [
      { outcome: "rejected" },
      { outcome: "balance_refused" },
      { outcome: "unknown" },
    ] as const) {
      const id = await dueBooking(`fake-order-${randomBytes(4).toString("hex")}`);
      const h = jobHarness({ ticketing: BALANCE_PAID });
      h.fake.scriptRequestTicketing(step);

      const [outcome] = await h.scan(id);

      const state = await ticketingState(id);
      const code = state.booking.ticketing_error_code;
      expect(outcome, step.outcome).toEqual({ outcome: "not_resent", attempts: 2, code });
      expect(state.booking).toMatchObject({
        status: "confirmed",
        ticketing_status: "failed",
        ticketing_next_attempt_at: null,
      });
      expect(state.tickets).toEqual([]);
      expect(state.events).toEqual([
        {
          type: "booking.ticketing_failed",
          data: { attempt: 2, code, retried: false },
          visible_to_customer: false,
        },
      ]);
      expect(state.notifications.map((row) => [row.template_key, row.dedupe_key])).toEqual([
        ["staff.manual_review", `staff.manual_review:${id}:${TICKETING_NOT_RESENT}`],
      ]);
      expect(await h.scan(id)).toEqual([]);
      expect(h.requests()).toHaveLength(1);
    }
  });

  it("sends no request after a read that answers not_found or unavailable [OBE-133]", async () => {
    for (const step of [{ outcome: "not_found" }, { outcome: "unavailable" }] as const) {
      const id = await dueBooking(`fake-order-${randomBytes(4).toString("hex")}`);
      const h = jobHarness({});
      h.fake.scriptReadOrder(step);

      const outcome = await h.attempt(id);

      expect(outcome, step.outcome).toMatchObject({ outcome: "retry_scheduled", attempts: 2 });
      expect(h.requests()).toEqual([]);
      expect((await ticketingState(id)).booking).toMatchObject({ ticketing_status: "failed" });
    }
  });
});
