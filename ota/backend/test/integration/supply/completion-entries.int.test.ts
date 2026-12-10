// The other completion entries by the booking's source (OBE-129, its steps 3 to 5; multi-supplier plan §4.2 and §4.9,
// plan key E3-06; OADR-0003 point 6) against PostgreSQL 16 and Redis 7, in the worker's module graph (`WorkerModule`,
// as request-ticketing.int.test.ts): the replay hook of both completions (`CompleteCheckoutIdempotencyHooks` of
// checkout.complete and `AirlineCardCompletionIdempotencyHooks` of checkout.completeWithAirlineCard, each handing a
// stored `504 SUPPLIER_TIMEOUT` linked to its booking to `BookingOrchestrator.replay`) runs on the worker's `TenantTx`,
// the bookings and payments repositories, for bookings of tenant_alpha:
//   - a booking of the fake source (test/supply/fake-adapter.ts) in each state: `pending` answers the stored `504`
//     (`replayed: true`); `failed` the final `502 SUPPLIER_ERROR` in the wording of its completion; `confirmed`,
//     `ticketed`, `partially_ticketed` and `cancelled` the final `201` built from the stored rows, with the stored
//     answer's cookies. The engine's adapter of the fake source is asked for nothing but its declaration: no call, no
//     stored supplier payload read (the booking has none).
//   - a booking whose supplier no adapter serves, in each state: the stored `504` (`replayed: true`), never read as
//     Amadeus, and the booking's id logged at error level.
// The completions' flows stay pinned by test/integration/bookings/complete-stripe.int.test.ts,
// test/integration/payments/airline-card-completion.int.test.ts and golden-booking.int.test.ts, unchanged.
//
// The platform row of the file is the tenant `alpha` alone (no supplier connection or account: nothing is sent), written
// in one setup function, `seedPlatformRows`. The tenant's rows (a search, its offer, a priced offer, a checkout per
// booking and the booking) are written as the shopping, checkout and claim steps leave them, with only the columns the
// replay reads. Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner
// may change it: this file's name, its two parts and the unknown supplier's name (`gone`).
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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BookingOrchestrator,
  CompleteCheckoutIdempotencyHooks,
} from "../../../src/bookings/booking-orchestrator.service";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import type { IdempotencyRecord, IdempotencyResponse } from "../../../src/common/http/idempotency.service";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AirlineCardCompletionIdempotencyHooks } from "../../../src/payments/airline-card/airline-card-completion.service";
import { PaymentsRepository } from "../../../src/payments/payments.repository";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../../../src/supply/engine";
import { UnknownSupplierError, type RegisteredAdapter } from "../../../src/supply/registry/supply-registry";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { TenantTx } from "../../../src/tenancy/tenant-tx";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { FAKE_SUPPLIER, FakeAdapter } from "../../supply/fake-adapter";

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** The tenant schema of the test database's template (@velexis/testing), whose key is `alpha`. */
const SCHEMA = "tenant_alpha";
/** A supplier no adapter serves. */
const UNKNOWN_SUPPLIER = "gone";
/** The states of a booking (`bookings.status`). */
const STATES = ["pending", "confirmed", "ticketed", "partially_ticketed", "cancelled", "failed"] as const;
type BookingState = (typeof STATES)[number];
/** The ticketing status a booking of each state has (the CHECK `bookings_ticketing_ck`). */
const TICKETING_STATUS: Readonly<Record<BookingState, string>> = {
  pending: "pending",
  confirmed: "pending",
  ticketed: "issued",
  partially_ticketed: "partially_issued",
  cancelled: "pending",
  failed: "not_applicable",
};
/** The operations whose stored `504` the replay hook answers from the booking. */
const OPERATIONS = ["completeCheckout", "completeCheckoutWithAirlineCard"] as const;
type CompletionOperation = (typeof OPERATIONS)[number];
/** The guest cookie a stored answer of the edge carries, which a final `201` hands out again. */
const STORED_COOKIE = "__Host-vx_bt=token; Path=/; Secure; HttpOnly; SameSite=Lax";

let db: TestDatabase;
let redis: TestRedis;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let tenantId: string;
let pricedOfferId: string;

/** The platform row of the file, in one place: the tenant `alpha`, with no supplier connection (nothing is sent). */
async function seedPlatformRows(): Promise<void> {
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
}

/** A search with one offer and a priced offer of it in tenant_alpha, as flights.search and flights.price leave them. */
async function seedPricedOffer(): Promise<string> {
  const searchId = newId("srch");
  const offerId = newId("off");
  const id = newId("prc");
  const expires = new Date(Date.now() + 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    await trx
      .insertInto("flight_searches")
      .values({
        id: searchId,
        environment: "test",
        criteria: JSON.stringify({
          mode: "simple",
          originLocationCode: "MAD",
          destinationLocationCode: "ORY",
        }),
        amadeus_request: JSON.stringify({}),
        status: "completed",
        result_count: 1,
        expires_at: expires,
      })
      .execute();
    await trx
      .insertInto("flight_offers")
      .values({
        id: offerId,
        environment: "test",
        search_id: searchId,
        amadeus_offer_id: "1",
        payload: JSON.stringify({ supplier: FAKE_SUPPLIER, offer: { supplierOfferRef: "1" } }),
        currency: "EUR",
        net_total: "400.00",
        markup_amount: "40.00",
        selling_total: "440.00",
        first_departure_local: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString().slice(0, 19),
        expires_at: expires,
      })
      .execute();
    await trx
      .insertInto("priced_offers")
      .values({
        id,
        environment: "test",
        offer_id: offerId,
        parent_priced_offer_id: null,
        offer_ids: [offerId],
        amadeus_request: JSON.stringify({}),
        response: JSON.stringify({ supplier: FAKE_SUPPLIER, data: {} }),
        currency: "EUR",
        net_total: "400.00",
        markup_amount: "40.00",
        fee_amount: "0.00",
        selling_total: "440.00",
        expires_at: expires,
      })
      .execute();
  });
  return id;
}

/**
 * A booking of `supplier` in tenant_alpha with `status`, from a guest checkout of its own (none for `failed`, whose
 * checkout a failure frees), as the claim and the record step leave it; answers its id.
 */
async function booking(supplier: string, status: BookingState): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    let checkoutId: string | null = null;
    if (status !== "failed") {
      checkoutId = newId("chk");
      await trx
        .insertInto("checkouts")
        .values({
          id: checkoutId,
          environment: "test",
          is_guest: true,
          base_priced_offer_id: pricedOfferId,
          priced_offer_id: pricedOfferId,
          currency: "EUR",
          offer_amount: "440.00",
          total_amount: "440.00",
          status: status === "pending" ? "payment_pending" : "completed",
          expires_at: new Date(Date.now() + 30 * 60_000),
        })
        .execute();
    }
    await trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        status,
        ticketing_status: TICKETING_STATUS[status],
        ...(status === "cancelled" ? { cancelled_at: new Date() } : {}),
        supplier,
        checkout_id: checkoutId,
        priced_offer_id: pricedOfferId,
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
      .execute();
  });
  return id;
}

/** The stored answer of a completion whose order may exist: the `504` linked to the booking, as the first answer gave it. */
function storedTimeout(bookingId: string): IdempotencyResponse {
  return {
    status: 504,
    headers: { "cache-control": "no-store" },
    setCookie: [STORED_COOKIE],
    body: {
      error: {
        code: "SUPPLIER_TIMEOUT",
        message: "The airline did not answer in time. Check the booking before trying again.",
        details: { bookingId },
        requestId: "req_first",
      },
    },
  };
}

/** The idempotency record of `operation` that stored that `504`, as the idempotency service hands it to the hook. */
function recordOf(operation: CompletionOperation, bookingId: string): IdempotencyRecord {
  const now = new Date();
  return {
    id: newId("idk"),
    operationId: operation,
    scope: "edge",
    status: "completed",
    response: storedTimeout(bookingId),
    resource: { type: "booking", id: bookingId },
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
  } as IdempotencyRecord;
}

/**
 * The replay hooks of both completions over the orchestrator on PostgreSQL: the worker's `TenantTx` and tenant context,
 * the bookings and payments repositories for real, the engine over the fake source (its adapter's calls spied), the
 * logger as a double; never a supplier's client.
 */
function replayHarness() {
  const fake = new FakeAdapter();
  const asked: string[] = [];
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the replay reads no sources")),
      adapter: (supplier: string) => {
        asked.push(supplier);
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
  const orchestrator = new BookingOrchestrator(
    app.get(TenantTx, { strict: false }),
    app.get(TenantContext, { strict: false }),
    unreached, // callers
    { isConsoleScope: () => false } as never, // requestContext: the customer's answer
    unreached, // customers
    new BookingsRepository(),
    unreached, // checkouts
    new PaymentsRepository(),
    unreached, // checkoutDocuments
    unreached, // bookingDocuments: the bookings have no traveller row
    unreached, // recorder
    unreached, // pricedOffers
    unreached, // amadeus: the replay calls no supplier
    engine,
    unreached, // gateway
    unreached, // staffRecipients
    unreached, // paymentsQueue
    unreached, // bookingsQueue
    unreached, // reconcile
    unreached, // guestAccess
    { now: () => new Date() } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  // The registry reads of OBE-148's helper, a property of the orchestrator (its file header).
  Object.assign(orchestrator, { platform: app.get(PlatformCache, { strict: false }) });
  const hooks: Record<CompletionOperation, { resolveReplay(record: IdempotencyRecord): Promise<unknown> }> = {
    completeCheckout: new CompleteCheckoutIdempotencyHooks(orchestrator),
    completeCheckoutWithAirlineCard: new AirlineCardCompletionIdempotencyHooks(orchestrator),
  };
  const replay = (operation: CompletionOperation, bookingId: string): Promise<unknown> =>
    asTenant(() => hooks[operation].resolveReplay(recordOf(operation, bookingId)));
  return { fake, asked, logger, replay };
}

/** Runs `call` in a job context of the tenant, as a worker job does. */
async function asTenant<T>(call: () => Promise<T>): Promise<T> {
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenantId);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `completion-entries-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), call);
}

/** The stored `504` as its replays send it while the booking is undecided. */
function replayedTimeout(bookingId: string): IdempotencyResponse {
  const stored = storedTimeout(bookingId);
  const error = (stored.body as { error: Record<string, unknown> }).error;
  return { ...stored, body: { error: { ...error, details: { bookingId, replayed: true } } } };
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
  await seedPlatformRows();
  pricedOfferId = await seedPricedOffer();

  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  @Module({
    imports: [WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) })],
  })
  class WorkerRootModule {}
  useNextApplicationLoggerOutsideRequests();
  app = await createWorkerApp(WorkerRootModule);
  await app.init();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await app?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("the replay of a completion's stored 504 by the booking's source [OBE-129]", () => {
  it("answers a booking of the fake source in each state from its stored rows, asking the source for nothing but its declaration", async () => {
    for (const operation of OPERATIONS) {
      for (const status of STATES) {
        const where = `${operation} ${status}`;
        const id = await booking(FAKE_SUPPLIER, status);
        const h = replayHarness();

        const answer = (await h.replay(operation, id)) as IdempotencyResponse | undefined;

        expect(h.asked, where).toEqual([FAKE_SUPPLIER]);
        expect(h.fake.calls, where).toEqual([]);
        expect(h.logger.error, where).not.toHaveBeenCalled();
        if (status === "pending") {
          expect(answer, where).toEqual(replayedTimeout(id));
          continue;
        }
        if (status === "failed") {
          expect(answer?.status, where).toBe(502);
          const error = (answer?.body as { error: { code: string; message: string; details: unknown } })
            .error;
          expect(error.code, where).toBe("SUPPLIER_ERROR");
          expect(error.details, where).toEqual({ bookingId: id, bookingStatus: "failed" });
          expect(error.message, where).toContain(
            operation === "completeCheckoutWithAirlineCard"
              ? "reversed by the airline"
              : "payment was released",
          );
          continue;
        }
        expect(answer?.status, where).toBe(201);
        expect(answer?.headers, where).toEqual({
          location: `/v1/bookings/${id}`,
          "cache-control": "no-store",
        });
        expect(answer?.setCookie, where).toEqual([STORED_COOKIE]);
        const body = answer?.body as { booking: { id: string; status: string }; warnings: unknown[] };
        expect(body.booking.id, where).toBe(id);
        expect(body.booking.status, where).toBe(status);
        expect(body.warnings, where).toEqual([]);
        // Built from the stored rows: no supplier's name and no payload in the answer.
        expect(JSON.stringify(body), where).not.toMatch(/amadeus|"fake"/i);
      }
    }
  });

  it("answers the stored 504 for a booking whose supplier no adapter serves, in each state, and logs its id at error level", async () => {
    for (const operation of OPERATIONS) {
      for (const status of STATES) {
        const where = `${operation} ${status}`;
        const id = await booking(UNKNOWN_SUPPLIER, status);
        const h = replayHarness();

        const answer = await h.replay(operation, id);

        // Never read as Amadeus (or any source): the stored answer, replayed, whatever the booking's state.
        expect(answer, where).toEqual(replayedTimeout(id));
        expect(h.asked, where).toEqual([UNKNOWN_SUPPLIER]);
        expect(h.fake.calls, where).toEqual([]);
        expect(h.logger.error, where).toHaveBeenCalledExactlyOnceWith(
          { bookingId: id },
          "bookings.replay_source_unknown",
        );
      }
    }
  });
});
