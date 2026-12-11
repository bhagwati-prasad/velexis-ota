// Cancel or release through the ingestion engine (OBE-136, its step 6; multi-supplier plan §4.1, the row "Cancel or
// release", plan key E3-13) against PostgreSQL 16, Redis 7 and the Amadeus stub, in the worker's module graph
// (`WorkerModule`, as read-order.int.test.ts): the engine that `BookingsWorkerModule` gets from
// `SupplyEngineWorkerModule` cancels an order of the stub through the Amadeus adapter and the worker's Amadeus client,
// by the row's supplier, and answers each of the six outcomes of the row with the adapter's classification (moved
// unchanged from the cancellation, `deleteFailureOf`):
//   - `cancelled` with the DELETE's call record, and the order is gone at the stub (Read order answers `not_found`);
//   - `order_not_found` for an order the stub no longer has;
//   - `refused` for the airline's refusal (`cancel-refused`), with the client's error;
//   - `version_conflict` for Amadeus's 2552 (`version-conflict`);
//   - `not_sent` for a request Amadeus refused before processing it (`rate-limited`, its `429`);
//   - `unknown` for a server error (`server-error`): the order may be cancelled;
// and a row of a supplier without an adapter is refused before any call. bookings.cancel and console.bookings.cancel
// keep their flows through it, pinned by test/integration/bookings/cancel.int.test.ts and
// test/integration/console/issue-cancel.int.test.ts, unchanged. The platform rows (the tenant and its connection, the
// OTA's own credentials on the stub) are written in one setup function, `seedPlatformRows`: the tenant inline (not a
// supplier row) and its connection with `setAmadeusConnection` of test/helpers, which writes through X-075's builders
// (test/builders/platform-rows.ts; the lead's ruling S18).
import { randomBytes } from "node:crypto";
import { Module, type INestApplicationContext } from "@nestjs/common";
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
import { SupplyEngine, UnknownSourceError } from "../../../src/supply/engine";
import type { CancelOrReleaseCallResult } from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderRequestInput, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };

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
  const requestId = `cancel-order-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/** An order of the stub's priced offer 2 for one traveller, created through the worker's client. */
async function createOrder(): Promise<string> {
  const request = buildCreateOrderRequest(
    buildOrderRequestInput({
      flightOffers: [pricedFlightOffer()],
      reference: newBookingReference(),
      queue: null,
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
  if (order === undefined) {
    throw new Error("the stub did not create a readable order");
  }
  return order.id;
}

/** Cancel or release through the worker's engine, for the row's `supplier`. */
async function cancelOrder(orderId: string, supplier = "amadeus"): Promise<CancelOrReleaseCallResult> {
  return await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).cancelOrRelease(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: "bookings.cancel",
        requestId,
        bookingId: newId("bkg"),
        signal: new AbortController().signal,
      },
      { supplier },
      { supplierOrderRef: orderId, ownerOfficeId: tenant.office, queuingOfficeId: tenant.office },
    ),
  );
}

/** Read order of the stub's order through the worker's engine: whether the stub still has it. */
async function readOrder(orderId: string): Promise<string> {
  const answer = await asTenant((requestId) =>
    app.get(SupplyEngine, { strict: false }).readOrder(
      {
        tenantId: tenant.id,
        environment: "test",
        operation: "booking.sync",
        requestId,
        bookingId: newId("bkg"),
        signal: new AbortController().signal,
      },
      { supplier: "amadeus" },
      {
        supplierOrderRef: orderId,
        ownerOfficeId: tenant.office,
        queuingOfficeId: tenant.office,
        include: [],
        fareRules: [],
      },
    ),
  );
  return answer.outcome;
}

/** The statuses the stub answered to Flight Order Management DELETE since the last clear. */
const deletes = (): unknown[] =>
  stub
    .requests()
    .filter((entry) => entry.operation === "cancelFlightOrder")
    .map((entry) => entry.status);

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
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.setDefaultScenario("success");
  stub.clearRequests();
});

describe("Cancel or release through the worker's engine [OBE-136]", () => {
  it("answers `cancelled` with the DELETE's call record, and the order is gone", async () => {
    const orderId = await createOrder();
    stub.clearRequests();

    const answer = await cancelOrder(orderId);

    expect(answer.outcome).toBe("cancelled");
    expect(answer.outcome === "cancelled" && typeof answer.call.supplierRequestId).toBe("string");
    expect(deletes()).toEqual([204]);
    expect(await readOrder(orderId)).toBe("not_found");
  });

  it("answers `order_not_found` for an order the supplier no longer has", async () => {
    const orderId = await createOrder();
    expect((await cancelOrder(orderId)).outcome).toBe("cancelled");
    stub.clearRequests();

    const answer = await cancelOrder(orderId);

    expect(answer).toMatchObject({ outcome: "order_not_found", call: null });
    expect(deletes()).toEqual([404]);
  });

  it("answers the airline's refusal, Amadeus's 2552, a request refused before processing and a server error", async () => {
    for (const [scenario, outcome, status] of [
      ["cancel-refused", "refused", 400],
      ["version-conflict", "version_conflict", 409],
      ["rate-limited", "not_sent", 429],
      ["server-error", "unknown", 500],
    ] as const) {
      const orderId = await createOrder();
      stub.setDefaultScenario(scenario);
      stub.clearRequests();

      const answer = await cancelOrder(orderId);

      stub.setDefaultScenario("success");
      expect(answer.outcome, scenario).toBe(outcome);
      expect(answer.outcome !== "cancelled" && answer.error.code, scenario).toBeTypeOf("string");
      expect(deletes()[0], scenario).toBe(status);
      // Nothing was cancelled but where the outcome may have been: the order is still there.
      if (outcome !== "unknown") {
        expect(await readOrder(orderId), scenario).toBe("order");
      }
    }
  });

  it("refuses a row of a supplier without an adapter before any call", async () => {
    const orderId = await createOrder();
    stub.clearRequests();

    await expect(cancelOrder(orderId, "fake-gone")).rejects.toBeInstanceOf(UnknownSourceError);
    expect(stub.requests()).toEqual([]);
    expect(await readOrder(orderId)).toBe("order");
  });
});
