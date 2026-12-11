// Read order through the ingestion engine (OBE-134, its step 5; multi-supplier plan §4.1, the row "Read order", plan
// key E3-11) against PostgreSQL 16, Redis 7 and the Amadeus stub, in the worker's module graph (`WorkerModule`): the
// engine that `BookingsWorkerModule` gets from `SupplyEngineWorkerModule` reads an order of the stub through the
// Amadeus adapter and the worker's Amadeus client, by the row's supplier, and answers each outcome of Read order:
//   - `order`: the neutral order, with the snapshot and the forms of identification the adapter redacted (a
//     traveller's document number only by its last 4), the order's reference and record locator, not cancelled;
//   - `order` with `cancelled` once the airline cancelled every segment (`stub.orders.cancelByAirline`);
//   - `not_found` once the order is gone at the stub (Flight Order Management DELETE);
//   - `unavailable` with the client's error when the stub fails, and with the buckets' wait when they refuse a
//     background read (`retryAfterMs`);
// and a row of a supplier without an adapter is refused before any call. The platform rows (the tenant and its
// connection, the OTA's own credentials on the stub) are written in one setup function, `seedPlatformRows`: the
// tenant inline (not a supplier row) and its connection with `setAmadeusConnection` of test/helpers, which writes
// through X-075's builders (test/builders/platform-rows.ts; the lead's ruling S18, applied at the merge).
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule, type INestApplicationContext } from "@nestjs/common";
import { createPlatformDb, createPool, type Kysely, type PlatformDatabase } from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { readCreatedOrder } from "../../../src/supply/adapters/amadeus/order-reader";
import { buildCreateOrderRequest } from "../../../src/supply/adapters/amadeus/create-order-request";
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
import type { ReadOrderCallResult, ReadOrderQuery } from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderRequestInput, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";

type JsonObject = Record<string, unknown>;

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** A traveller's passport number: the snapshot and the forms of identification keep its last 4 only. */
const PASSPORT = `P${randomBytes(5).toString("hex").toUpperCase()}`;

/**
 * The Amadeus limits of the file: the defaults, with a tenant bucket that refills slowly and whose reserve is all but
 * its burst, so a background read is refused as soon as any call took a token (the buckets' wait is answered).
 */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  tenantBucket: Object.freeze({ ratePerSecond: 0.01, burst: 200 }),
  backgroundReserve: Object.freeze({ ...DEFAULT_AMADEUS_LIMITS.backgroundReserve, tenant: 199 }),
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
  const requestId = `read-order-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/** An order of the stub's priced offer 2 for one traveller with a passport, created through the worker's client. */
async function createOrder(): Promise<{ readonly id: string; readonly recordLocator: string }> {
  const request = buildCreateOrderRequest(
    buildOrderRequestInput({
      flightOffers: [pricedFlightOffer()],
      reference: newBookingReference(),
      queue: null,
      offices: { queuing: tenant.office, owner: tenant.office },
      issue: false,
    }),
  );
  const body = {
    ...request.body,
    data: {
      ...(request.body as { data: JsonObject }).data,
      formOfIdentifications: [{ identificationType: "PASSPORT", number: PASSPORT, travelerIds: ["1"] }],
    },
  };
  const reply = await asTenant((requestId) =>
    app.get(AmadeusClient, { strict: false }).createFlightOrders(
      { tenantId: tenant.id, environment: "test", operation: "test.setup", requestId },
      {
        body: body as unknown as Parameters<AmadeusClient["createFlightOrders"]>[1]["body"],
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

/** Read order through the worker's engine, for the row's `supplier`. */
async function readOrder(
  orderId: string,
  options: {
    readonly supplier?: string;
    readonly priority?: "background";
    readonly query?: Partial<ReadOrderQuery>;
  } = {},
): Promise<ReadOrderCallResult> {
  return await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).readOrder(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: "booking.sync",
        requestId,
        bookingId: newId("bkg"),
        ...(options.priority === undefined ? {} : { priority: options.priority }),
        signal: new AbortController().signal,
      },
      { supplier: options.supplier ?? "amadeus" },
      {
        supplierOrderRef: orderId,
        ownerOfficeId: tenant.office,
        queuingOfficeId: tenant.office,
        include: [],
        fareRules: [],
        ...options.query,
      },
    ),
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

describe("Read order through the worker's engine [OBE-134]", () => {
  it("answers `order` with the neutral order the adapter read and redacted", async () => {
    const order = await createOrder();

    const answer = await readOrder(order.id, { query: { include: ["bags"] } });

    expect(answer.outcome).toBe("order");
    if (answer.outcome !== "order") {
      return;
    }
    expect(answer.cancelled).toBe(false);
    expect(answer.order.supplierOrderRef).toBe(order.id);
    expect(answer.order.recordLocator?.reference).toBe(order.recordLocator);
    expect((answer.order.snapshot as { id?: unknown }).id).toBe(order.id);
    expect(answer.order.offers.length).toBeGreaterThan(0);
    expect(answer.bags).toBeDefined();
    // The adapter redacted what the booking stores: the passport by its last 4 only.
    const stored = JSON.stringify({
      snapshot: answer.order.snapshot,
      ids: answer.order.formsOfIdentification,
    });
    expect(stored).not.toContain(PASSPORT);
    expect(answer.order.formsOfIdentification).toEqual([
      expect.objectContaining({ number: PASSPORT.slice(-4) }),
    ]);
  });

  it("says the supplier cancelled the order once the airline cancelled every segment", async () => {
    const order = await createOrder();
    stub.orders.cancelByAirline(order.id);

    expect(await readOrder(order.id)).toMatchObject({ outcome: "order", cancelled: true });
  });

  it("answers `not_found` once the order is gone at the supplier", async () => {
    const order = await createOrder();
    await asTenant((requestId) =>
      app
        .get(AmadeusClient, { strict: false })
        .cancelFlightOrder(
          { tenantId: tenant.id, environment: "test", operation: "test.setup", requestId },
          { flightOrderId: order.id },
        ),
    );

    expect(await readOrder(order.id)).toMatchObject({ outcome: "not_found", call: null });
  });

  it("answers `unavailable` with the client's error when the supplier fails", async () => {
    const order = await createOrder();
    stub.setDefaultScenario("server-error");

    const answer = await readOrder(order.id);

    expect(answer.outcome).toBe("unavailable");
    expect(answer.outcome === "unavailable" && answer.error.status).toBeGreaterThanOrEqual(500);
    expect(answer).not.toHaveProperty("retryAfterMs");
  });

  it("answers `unavailable` with the buckets' wait when they refuse a background read", async () => {
    const order = await createOrder();

    const answer = await readOrder(order.id, { priority: "background" });

    expect(answer).toMatchObject({ outcome: "unavailable", call: null });
    expect(answer.outcome === "unavailable" && answer.error.code).toBe("RATE_LIMITED");
    expect(answer.outcome === "unavailable" && answer.retryAfterMs).toBeGreaterThan(0);
  });

  it("refuses a row of a supplier without an adapter before any call", async () => {
    const order = await createOrder();
    stub.clearRequests();

    await expect(readOrder(order.id, { supplier: "fake-gone" })).rejects.toBeInstanceOf(UnknownSourceError);
    expect(stub.requests()).toEqual([]);
  });
});
