// Find order through the ingestion engine (OBE-135, its step 7; multi-supplier plan §4.1, the row "Find order", and
// §4.2, the capability "Find order", plan key E3-12) against PostgreSQL 16, Redis 7 and the Amadeus stub, in the
// worker's module graph (`WorkerModule`), where the reconciliation runs: the engine that `BookingsWorkerModule` gets
// from `SupplyEngineWorkerModule` looks for an order of the stub through the Amadeus adapter and the worker's Amadeus
// client, by the row's supplier, and answers each outcome of Find order:
//   - the search after a lost answer (the booking queue and the remark `VELEXIS <reference>`): `found` with the neutral
//     order the adapter read and redacted, and the queue's entries; `absent` after a complete search of the queue that
//     finds no order with the booking's remark (the lead's name alone is never enough); `incomplete`, transient, when
//     Queue List fails;
//   - the read of the record locator staff give (the review closure's): `found`, `absent` with `no_remark` for an
//     order of another booking, and with `no_order` and the supplier's mark for a record locator the stub does not
//     know;
// and a row of a supplier without an adapter is refused before any call. The platform rows (the tenant and its
// connection, the OTA's own credentials on the stub) are written in one setup function, `seedPlatformRows`: the tenant
// inline (not a supplier row) and its connection with `setAmadeusConnection` of test/helpers, which writes through
// X-075's builders (test/builders/platform-rows.ts; the lead's ruling S18).
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule, type INestApplicationContext } from "@nestjs/common";
import { createPlatformDb, createPool, type Kysely, type PlatformDatabase } from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { readCreatedOrder } from "../../../src/supply/adapters/amadeus/order-reader";
import { buildCreateOrderRequest } from "../../../src/supply/adapters/amadeus/create-order-request";
import { RECONCILE_OPERATION } from "../../../src/bookings/reconcile.service";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import { SupplyEngine, UnknownSourceError } from "../../../src/supply/engine";
import type { FindOrderCallResult, FindOrderWhere } from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderRequestInput, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** The booking queue of the file's orders (the default of buildOrderRequestInput). */
const QUEUE = Object.freeze({ number: 50, category: 0 });

/**
 * The Amadeus limits of the file: the defaults with buckets that never run dry, so the retries of a failing Queue List
 * leave the next test's calls their tokens.
 */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 1000, burst: 1000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 1000, burst: 1000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class TestAmadeusLimitsModule {}
  return {
    module: TestAmadeusLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let tenant: { id: string; office: string };

/**
 * The platform rows of the file, in one place (ruling S18): the tenant and its Amadeus connection of `test`, on the
 * OTA's own credentials at the stub (test/helpers/amadeus-connection.ts), written as the platform writes them.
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
  const requestId = `find-order-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/**
 * An order of the stub's priced offer 2 for one traveller (last name SAMPLE) with the booking's remark of
 * `reference`, placed on the booking queue of the tenant's office at its creation, created through the worker's
 * client as checkout.complete creates it.
 */
async function createOrder(
  reference: string,
): Promise<{ readonly id: string; readonly recordLocator: string }> {
  const request = buildCreateOrderRequest(
    buildOrderRequestInput({
      flightOffers: [pricedFlightOffer()],
      reference,
      queue: QUEUE,
      offices: { queuing: tenant.office, owner: tenant.office },
      issue: false,
    }),
  );
  const reply = await asTenant((requestId) =>
    app.get(AmadeusClient, { strict: false }).createFlightOrders(
      { tenantId: tenant.id, environment: "test", operation: "test.setup", requestId },
      {
        body: request.body as unknown as Parameters<AmadeusClient["createFlightOrders"]>[1]["body"],
        query: request.query,
      },
    ),
  );
  const order = readCreatedOrder(reply.body);
  const recordLocator = order?.records[0]?.reference;
  if (order === undefined || recordLocator === undefined) {
    throw new Error("the stub did not create a readable order");
  }
  return { id: order.id, recordLocator };
}

/** Find order through the worker's engine for the booking of `reference`, for the row's `supplier`. */
async function findOrder(
  reference: string,
  where: FindOrderWhere,
  supplier: string | null = "amadeus",
): Promise<FindOrderCallResult> {
  return await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).findOrder(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: RECONCILE_OPERATION,
        requestId,
        bookingId: newId("bkg"),
        signal: new AbortController().signal,
      },
      { supplier },
      { reference, queuingOfficeId: tenant.office, where },
    ),
  );
}

/** The search after a lost answer of an order sent at `sentAt`, the first attempt. */
const search = (sentAt: Date): FindOrderWhere => ({
  kind: "search",
  queue: QUEUE,
  leadLastName: "SAMPLE",
  sentAt,
  attempt: 1,
});

beforeAll(async () => {
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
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
      amadeusLimitsModule(),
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
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.setDefaultScenario("success");
});

describe("Find order through the worker's engine, after a lost answer [OBE-135]", () => {
  it("answers `found` with the order on the booking queue that carries the booking's remark, never by the name alone", async () => {
    const sentAt = new Date();
    const reference = newBookingReference();
    // Another booking's order of the same lead name and minute, on the same queue: read, and passed over.
    await createOrder(newBookingReference());
    const order = await createOrder(reference);

    const answer = await findOrder(reference, search(sentAt));

    expect(answer).toMatchObject({ outcome: "found" });
    if (answer.outcome !== "found") {
      throw new Error("not found");
    }
    expect(answer.order.supplierOrderRef).toBe(order.id);
    expect(answer.order.recordLocator?.reference).toBe(order.recordLocator);
    expect(answer.call.supplierRequestId === null || answer.call.supplierRequestId.startsWith("sreq_")).toBe(
      true,
    );
    expect(answer.queueEntries).toBeGreaterThanOrEqual(2);
  });

  it("answers `absent` only after a complete search of the queue finds no order with the booking's remark", async () => {
    const sentAt = new Date();
    await createOrder(newBookingReference());

    const answer = await findOrder(newBookingReference(), search(sentAt));

    expect(answer).toMatchObject({ outcome: "absent", reason: "no_remark" });
    expect(answer.outcome === "absent" && answer.candidates).toBeGreaterThanOrEqual(1);
  });

  it("answers `incomplete`, transient, when Queue List fails: it proves nothing", async () => {
    stub.setDefaultScenario("server-error");

    const answer = await findOrder(newBookingReference(), search(new Date()));

    expect(answer).toMatchObject({ outcome: "incomplete", gap: "queue_failed", transient: true });
    expect(answer.queueEntries).toBeUndefined();
  });
});

describe("Find order through the worker's engine, by the record locator staff give [OBE-135]", () => {
  it("answers `found` for the booking's order, `absent` no_remark for another booking's, and no_order for an unknown one", async () => {
    const reference = newBookingReference();
    const order = await createOrder(reference);

    const found = await findOrder(reference, { kind: "record_locator", recordLocator: order.recordLocator });
    expect(found).toMatchObject({ outcome: "found", order: { supplierOrderRef: order.id } });

    expect(
      await findOrder(newBookingReference(), { kind: "record_locator", recordLocator: order.recordLocator }),
    ).toEqual({ outcome: "absent", reason: "no_remark", candidates: 1 });

    const unknown = await findOrder(reference, { kind: "record_locator", recordLocator: "ZZZ999" });
    expect(unknown).toMatchObject({ outcome: "absent", reason: "no_order" });
    expect(unknown.outcome === "absent" && unknown.error?.supplier?.provider).toBe("amadeus");
  });

  it("refuses a row of a supplier without an adapter before any call (unknown-source-refused)", async () => {
    const before = stub.requests().length;
    for (const supplier of [null, "", "fake"]) {
      await expect(
        findOrder(newBookingReference(), { kind: "record_locator", recordLocator: "ABC123" }, supplier),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect(stub.requests()).toHaveLength(before);
  });
});
