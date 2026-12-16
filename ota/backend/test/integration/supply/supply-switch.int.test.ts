// The levels of a supply source against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-146, its step 6; multi-
// supplier plan §4.4, plan key SP-07; PADR-0020 items 9 and 10): the global switch of a supplier in an environment,
// the per-tenant switch of a tenant's row and the stop of a source each stop new sales (no new search, pricing or
// order: `424 SUPPLIER_NOT_CONFIGURED`, today's answer) while an existing booking is still served (its order read and
// its queue); `disabled` serves nothing; switched on again, the source sells after the platform's event. The supply
// registry's sources carry the source's current supply id, also after a rotation of the id. The API reads the platform
// as velexis_ota_app: nothing of another tenant serves, and the reads hold none of the columns the OTA role may not
// read (a supplier account's floor, warning level or balance).
//
// The platform rows are written as velexis_migrator, the platform's owner: the Velexis test Amadeus account with
// X-075's builder (`insertAmadeusAccountRow` of test/builders/platform-rows.ts), the tenants' connections with
// `setAmadeusConnection` of test/helpers, which writes through the same builders, and a PKFare source with
// `insertSupplySource` of @velexis/testing (the lead's ruling S18). A supplier's global state, a stop, a row's switch
// and status, a retired supply id (no builder yet) and a supplier account are written inline, as X-075's grep allows,
// each followed by the platform's invalidation event on `vx:invalidate`.
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
} from "@velexis/db";
import {
  createTestDatabase,
  insertSupplySource,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { AppError } from "@velexis/errors";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { readCreatedOrder } from "../../../src/supply/adapters/amadeus/order-reader";
import { buildCreateOrderRequest } from "../../../src/supply/adapters/amadeus/create-order-request";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { jobTenant } from "../../../src/jobs/fan-out";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { ConnectionResolver } from "../../../src/supply/adapters/amadeus/connection-resolver";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import { SupplyRegistry } from "../../../src/supply/registry/supply-registry";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { buildOrderRequestInput, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** A one-way SIMPLE search Madrid → Paris Orly for one adult. */
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});

/** Buckets large enough for the many calls of the file (each check makes several). */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

/** A global module that provides LIMITS to the API's Amadeus client and rate limiter. */
function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class SupplySwitchLimitsModule {}
  return {
    module: SupplySwitchLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
/** Alpha: a connection on the Velexis test account, its source and current supply id, and its office. */
let alpha: { id: string; key: string; sk: string; office: string; connectionId: string; sourceId: string };
/** Beta: no connection. */
let beta: { id: string; sk: string };

/** Issues a secret test key of a tenant as the platform does. */
async function issueKey(tenantId: string): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
    })
    .execute();
  return key;
}

/** Every platform row the file starts from, in one place (the lead's ruling S18). */
async function writePlatformRows(clientId: string, secret: string): Promise<void> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  const [alphaId, betaId] = [newId("ten"), newId("ten")];
  for (const [id, key] of [
    [alphaId, "alpha"],
    [betaId, "beta"],
  ] as const) {
    await migrator
      .insertInto("platform.tenants")
      .values({ id, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
      .execute();
  }
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  const connectionId = await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId: alphaId, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
  const row = await migrator
    .selectFrom("platform.supplier_connections")
    .select("supply_source_id")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  if (row.supply_source_id === null) {
    throw new Error("the builder wrote no supply source");
  }
  alpha = {
    id: alphaId,
    key: "alpha",
    sk: await issueKey(alphaId),
    office,
    connectionId,
    sourceId: row.supply_source_id,
  };
  beta = { id: betaId, sk: await issueKey(betaId) };
}

/** The current supply id of `sourceId`, read as the platform's owner. */
async function currentSupplyId(sourceId: string): Promise<string> {
  const { supply_id } = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", sourceId)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return supply_id;
}

const publish = (event: InvalidationEvent): Promise<unknown> =>
  redis.client.publish(INVALIDATION_CHANNEL, JSON.stringify(event));

/** The global switch of Amadeus in `test` (PBE-081 writes it so), then its `supplier` event. */
async function setGlobal(salesEnabled: boolean): Promise<void> {
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: salesEnabled })
    .where("supplier_id", "=", "amadeus")
    .where("environment", "=", "test")
    .execute();
  await publish({ v: 1, type: "supplier", supplierId: "amadeus", environment: "test" });
}

/** Alpha's per-tenant switch or status (PBE-082 and the verification write them so), then its `connection` event. */
async function setRow(values: { sales_enabled?: boolean; status?: string }): Promise<void> {
  await migrator
    .updateTable("platform.supplier_connections")
    .set(values)
    .where("id", "=", alpha.connectionId)
    .execute();
  await publish({ v: 1, type: "connection", tenantId: alpha.id });
}

/** The stop of alpha's source (the wallet watch's, PBE-081's one stop function writes it so), then its event. */
async function setStop(stopped: boolean): Promise<void> {
  await migrator
    .updateTable("platform.supply_sources")
    .set(
      stopped
        ? {
            sales_stop: "wallet_watch",
            sales_stop_at: new Date(),
            sales_stop_reason: "Balance under the floor",
          }
        : { sales_stop: null, sales_stop_at: null, sales_stop_reason: null },
    )
    .where("id", "=", alpha.sourceId)
    .execute();
  await publish({ v: 1, type: "supply_source", id: alpha.sourceId });
}

let searches = 0;
/**
 * A new SIMPLE search of `key`'s tenant: each on another day, so no search joins an earlier identical one through
 * OBE-115's single-flight key, which keeps a finished search's id for the key's lifetime.
 */
const search = (key: string) => {
  searches += 1;
  const day = new Date(Date.UTC(2027, 0, 1) + searches * 86_400_000).toISOString().slice(0, 10);
  return request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": key, "Idempotency-Key": randomBytes(16).toString("hex") })
    .send({ ...SIMPLE, departureDate: day });
};

/** Runs `call` in a job context of alpha, as a worker job does. */
async function asAlpha<T>(call: (requestId: string) => Promise<T>): Promise<T> {
  const tenant = await api.app.get(PlatformCache, { strict: false }).tenantById(alpha.id);
  if (tenant === null) {
    throw new Error("alpha is not readable");
  }
  const requestId = `supply-switch-${randomBytes(4).toString("hex")}`;
  return await api.app
    .get(TenantContext, { strict: false })
    .run(jobTenant(tenant, { id: requestId, name: "test" }), () => call(requestId));
}

const client = (): AmadeusClient => api.app.get(AmadeusClient, { strict: false });
const callContext = (requestId: string, orderOffice?: string) => ({
  tenantId: alpha.id,
  environment: "test" as const,
  operation: "test.supplySwitch",
  requestId,
  ...(orderOffice === undefined ? {} : { orderOffice }),
});

/** An order at the stub, created while alpha's source sells: the existing booking the levels must keep serving. */
async function createOrder(): Promise<string> {
  const built = buildCreateOrderRequest(
    buildOrderRequestInput({
      flightOffers: [pricedFlightOffer()],
      reference: newBookingReference(),
      queue: null,
      offices: { queuing: alpha.office, owner: alpha.office },
      issue: false,
    }),
  );
  const reply = await asAlpha((requestId) =>
    client().createFlightOrders(callContext(requestId), {
      body: built.body as unknown as Parameters<AmadeusClient["createFlightOrders"]>[1]["body"],
      query: built.query,
    }),
  );
  const order = readCreatedOrder(reply.body);
  if (order === undefined) {
    throw new Error("the stub did not create a readable order");
  }
  return order.id;
}

/** The status and code a promise rejects with, or `["served"]`. */
async function outcome(promise: Promise<unknown>): Promise<readonly [string] | readonly [number, string]> {
  try {
    await promise;
    return ["served"];
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return [(error as AppError).status, (error as AppError).code];
  }
}

const REFUSED = [424, "SUPPLIER_NOT_CONFIGURED"] as const;

/** Each test of this file makes several calls through the stub per check, and waits for the platform's events. */
const TEST_TIMEOUT_MS = 30_000;

/** What alpha's source does now: whether it sells (registry, search, price, order) and whether it serves `orderId`. */
async function behaviour(orderId: string) {
  const registry = api.app.get(SupplyRegistry, { strict: false });
  const { sources, notOn } = await registry.sources(alpha.id, "test");
  const searchStatus = (await search(alpha.sk)).status;
  const price = await outcome(
    asAlpha((requestId) =>
      client().quoteAirOffers(callContext(requestId), {
        body: { data: { type: "flight-offers-pricing", flightOffers: [pricedFlightOffer()] } },
      } as unknown as Parameters<AmadeusClient["quoteAirOffers"]>[1]),
    ),
  );
  const create = await outcome(
    asAlpha((requestId) =>
      client().createFlightOrders(callContext(requestId), {
        body: { data: { type: "flight-order", flightOffers: [], travelers: [] } },
      } as unknown as Parameters<AmadeusClient["createFlightOrders"]>[1]),
    ),
  );
  const read = await outcome(
    asAlpha((requestId) =>
      client().getFlightOrder(callContext(requestId, alpha.office), { flightOrderId: orderId }),
    ),
  );
  const queue = await outcome(
    asAlpha((requestId) => client().listQueue(callContext(requestId, alpha.office), { queueId: 8 })),
  );
  return {
    sources: sources.map((source) => source.supplyId),
    // OBE-160: PKFare is registered too; alpha has no PKFare connection, so its entry follows Amadeus's (the
    // registry's order) as `no_connection` in every state of this file (changed by design).
    notOn: notOn.map((entry) => entry.reason),
    searchStatus,
    price,
    create: create[0] === "served" ? "not refused" : create,
    read,
    queue,
  };
}

/** What a source that sells does: everything is served (the minimal order body is the stub's to refuse). */
async function expectSells(orderId: string): Promise<void> {
  const now = await behaviour(orderId);
  expect(now).toMatchObject({
    sources: [await currentSupplyId(alpha.sourceId)],
    notOn: ["no_connection"],
    searchStatus: 201,
    price: ["served"],
    read: ["served"],
    queue: ["served"],
  });
  expect(now.create).not.toEqual(REFUSED);
}

/** What a source that does not sell does: no new search, pricing or order, and the existing booking still served. */
async function expectNoSaleButService(orderId: string, reason: string): Promise<void> {
  expect(await behaviour(orderId)).toEqual({
    sources: [],
    notOn: [reason, "no_connection"],
    searchStatus: 424,
    price: REFUSED,
    create: REFUSED,
    read: ["served"],
    queue: ["served"],
  });
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  await writePlatformRows(clientId, secret);
  const otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  try {
    const tenantDb = createTenantDb(otaPool, { appEnv: "test" });
    for (const [schema, name] of [
      ["tenant_alpha", "Alpha Travel"],
      ["tenant_beta", "Beta Trips"],
    ] as const) {
      await tenantTx(tenantDb, schema, async (trx) => {
        await seedStorefrontSettings(trx, { name, defaultCurrency: "EUR", defaultLocale: "en" });
        await seedDefaultMarkupRule(trx);
      });
    }
  } finally {
    await otaPool.end();
  }
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
  api = await createTestApp({
    database: db,
    redis,
    env: { AMADEUS_BASE_URL_TEST: stub.url },
    imports: [amadeusLimitsModule()],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.setDefaultScenario("success");
});

/** Waits for the API's `vx:invalidate` subscriber to apply an event the test published. */
const eventually = (assertion: () => Promise<void>) =>
  vi.waitFor(assertion, { timeout: 4_000, interval: 50 });

describe("the levels of a source [OBE-146 AC1]", () => {
  it(
    "[OBE-146 AC1] with the global switch off, the source no longer sells and still serves an existing booking; on again, it sells",
    async () => {
      const orderId = await createOrder();
      await expectSells(orderId);

      await setGlobal(false);
      try {
        await eventually(() => expectNoSaleButService(orderId, "supplier_off"));
      } finally {
        await setGlobal(true);
      }
      await eventually(() => expectSells(orderId));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "[OBE-146 AC1] with the per-tenant switch off, the source no longer sells and still serves an existing booking; on again, it sells",
    async () => {
      const orderId = await createOrder();

      await setRow({ sales_enabled: false });
      try {
        await eventually(() => expectNoSaleButService(orderId, "connection_off"));
      } finally {
        await setRow({ sales_enabled: true });
      }
      await eventually(() => expectSells(orderId));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "[OBE-146 AC1] with a stop set, the source no longer sells and still serves an existing booking; lifted, it sells",
    async () => {
      const orderId = await createOrder();

      await setStop(true);
      try {
        await eventually(() => expectNoSaleButService(orderId, "source_stopped"));
      } finally {
        await setStop(false);
      }
      await eventually(() => expectSells(orderId));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "[OBE-146 AC1] disabled serves nothing: no sale and no existing booking",
    async () => {
      const orderId = await createOrder();

      await setRow({ status: "disabled" });
      try {
        await eventually(async () => {
          expect(await behaviour(orderId)).toEqual({
            sources: [],
            notOn: ["connection_not_active", "no_connection"],
            searchStatus: 424,
            price: REFUSED,
            create: REFUSED,
            read: REFUSED,
            queue: REFUSED,
          });
        });
      } finally {
        await setRow({ status: "active" });
      }
      await eventually(() => expectSells(orderId));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "[OBE-146 AC1] without the event, the cache keeps the old answer until its entry ends",
    async () => {
      const orderId = await createOrder();
      // Read once, so the entries are cached; then switch the row off without publishing the event.
      await expectSells(orderId);
      await migrator
        .updateTable("platform.supplier_connections")
        .set({ sales_enabled: false })
        .where("id", "=", alpha.connectionId)
        .execute();
      try {
        expect((await behaviour(orderId)).searchStatus).toBe(201);
        // The entry's lifetime is 60 s; ending it here stands for that minute.
        await redis.client.del(`conn:supply:${alpha.id}:test`);
        expect((await behaviour(orderId)).notOn).toEqual(["connection_off", "no_connection"]);
      } finally {
        await setRow({ sales_enabled: true });
      }
      await eventually(() => expectSells(orderId));
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the supply id of a source [OBE-146]", () => {
  it(
    "[OBE-146] each source carries its current supply id, also after a rotation; the old id still names the source",
    async () => {
      const before = await currentSupplyId(alpha.sourceId);
      // OBE-150: the earlier tests' customer answers asked OBE-148's helper about this id, which cached it for 60 s
      // (`supply:id:<supplyId>`) as current; a `supply_source` event does not drop that entry, so the test starts, as it
      // did before, with none cached (only the set-up changes; ruling T, class 2).
      await redis.client.del(redisKeys.supplyId(before).key);
      const registry = api.app.get(SupplyRegistry, { strict: false });
      expect((await registry.sources(alpha.id, "test")).sources.map((source) => source.supplyId)).toEqual([
        before,
      ]);

      // A rotation as the platform admin's does it (PBE-080): the current id is retired, a new one issued. No builder
      // writes a retired id yet, so the rows are written inline.
      const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
      const rotated = `sup_${Array.from(randomBytes(16), (byte) => crockford[byte % 32]).join("")}`;
      await migrator.transaction().execute(async (trx) => {
        await trx
          .updateTable("platform.supply_source_ids")
          .set({ retired_at: sql<Date>`now()` })
          .where("supply_source_id", "=", alpha.sourceId)
          .where("retired_at", "is", null)
          .execute();
        await trx
          .insertInto("platform.supply_source_ids")
          .values({ supply_id: rotated, supply_source_id: alpha.sourceId })
          .execute();
      });
      await publish({ v: 1, type: "supply_source", id: alpha.sourceId });

      await eventually(async () => {
        expect((await registry.sources(alpha.id, "test")).sources.map((source) => source.supplyId)).toEqual([
          rotated,
        ]);
      });
      const cache = api.app.get(PlatformCache, { strict: false });
      // Since OBE-153 a search reads the source of each answering source's supply id (the offers' content type), so the
      // searches of the tests above cached `before` as current; `supply:id:` is never invalidated and lives 60 s (the
      // cache's design), and ending its lifetime here stands for that minute, as for `conn:supply:` above.
      await redis.client.del(`supply:id:${before}`);
      expect(await cache.supplySourceOfId(before)).toEqual({
        supplyId: before,
        supplySourceId: alpha.sourceId,
        current: false,
      });
      expect(await cache.supplySourceOfId(rotated)).toEqual({
        supplyId: rotated,
        supplySourceId: alpha.sourceId,
        current: true,
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe("tenants, environments and the OTA role [OBE-146 AC3]", () => {
  it("[OBE-146 AC3] nothing of another tenant or environment sells or serves", async () => {
    const registry = api.app.get(SupplyRegistry, { strict: false });
    const resolver = api.app.get(ConnectionResolver, { strict: false });
    expect(await registry.sources(beta.id, "test")).toEqual({
      sources: [],
      notOn: [
        { supplier: "amadeus", reason: "no_connection" },
        { supplier: "pkfare", reason: "no_connection" },
      ],
    });
    expect((await search(beta.sk)).status).toBe(424);
    for (const need of ["sell", "serve"] as const) {
      expect(await outcome(resolver.resolve(beta.id, "test", undefined, need))).toEqual(REFUSED);
      // Alpha has no live connection.
      expect(await outcome(resolver.resolve(alpha.id, "live", undefined, need))).toEqual(REFUSED);
    }
    expect((await registry.sources(alpha.id, "live")).sources).toEqual([]);
  });

  it("[OBE-146 AC3] reads a Velexis supplier account's granted columns as velexis_ota_app, never its floor or warning level", async () => {
    // A PKFare source through X-075's module and its account inline (the made-up key is never decrypted here).
    const { sourceId } = await insertSupplySource(migratorPool, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "velexis",
    });
    const accountId = newId("sac");
    await migrator
      .insertInto("platform.supplier_accounts")
      .values({
        id: accountId,
        supplier_id: "pkfare",
        environment: "test",
        host: "http://127.0.0.1:4950",
        partner_id: "partner-made-up",
        partner_key_ciphertext: Buffer.from("not a real envelope"),
        encryption_key_id: "kek-made-up",
        status: "active",
        wallet_currency: "USD",
        wallet_floor: "100.00",
        wallet_warning_level: "500.00",
        supply_source_id: sourceId,
      })
      .execute();

    const cache = api.app.get(PlatformCache, { strict: false });
    const source = await cache.supplySource(sourceId);
    expect(source).toMatchObject({
      id: sourceId,
      supplier: "pkfare",
      supplierAccountId: accountId,
      salesStop: null,
    });
    const account = await cache.supplierAccount(accountId);
    expect(account).toEqual({
      id: accountId,
      supplier: "pkfare",
      environment: "test",
      host: "http://127.0.0.1:4950",
      partnerId: "partner-made-up",
      partnerKeyCiphertext: Buffer.from("not a real envelope").toString("base64"),
      signatureKeyId: null,
      signatureSecretCiphertext: null,
      encryptionKeyId: "kek-made-up",
      status: "active",
      walletCurrency: "USD",
      supplySourceId: sourceId,
    });
    expect(JSON.stringify(account)).not.toMatch(/100\.00|500\.00|floor|warning/i);
    // The OTA role cannot read the floor or the warning level at all.
    const repository = api.app.get(PlatformReadRepository, { strict: false });
    expect(repository).toBeInstanceOf(PlatformReadRepository);
    const otaPool = createPool(db.urlFor("ota"), {
      applicationName: "ota-test-reader",
      logger: { error: () => undefined },
      max: 1,
    });
    try {
      await expect(
        otaPool.query("SELECT wallet_floor FROM platform.supplier_accounts WHERE id = $1", [accountId]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        otaPool.query("SELECT sales_stop_reason FROM platform.supply_sources WHERE id = $1", [sourceId]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await otaPool.end();
    }
  });

  it("[OBE-146 AC3] the OTA backend writes no platform table: velexis_ota_app may not", async () => {
    const otaPool = createPool(db.urlFor("ota"), {
      applicationName: "ota-test-writer-probe",
      logger: { error: () => undefined },
      max: 1,
    });
    try {
      for (const statement of [
        "UPDATE platform.supplier_environments SET sales_enabled = false",
        "UPDATE platform.supply_sources SET sales_stop = NULL",
        "UPDATE platform.supplier_connections SET sales_enabled = false",
        "DELETE FROM platform.supply_source_ids",
      ]) {
        await expect(otaPool.query(statement)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await otaPool.end();
    }
  });
});
