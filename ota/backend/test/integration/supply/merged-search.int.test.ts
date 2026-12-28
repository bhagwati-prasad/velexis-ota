// flights.search for one OTA with two sources, the Amadeus stub and the PKFare fake of X-058, against PostgreSQL 16 and
// Redis 7 (OBE-166 steps 5 and 6; multi-supplier plan §4.1, §4.4 and §6, plan key BM6-09, the exit of P6; ADR-0030
// items 2 and 13; OADR-0019 items 1 and 3; PADR-0020 item 1). The engine searches every source of the OTA that sells,
// each within its deadline, and a search fails only when no called source answers (supply-engine.ts `searchFailureOf`:
// then the error of the first source in the registry's order that failed or timed out). This file pins, for the OTA
// alpha that sells both:
//   - step 5: both answer (each source's offers, both `flight_search_sources` rows `ok`); PKFare fails (the Amadeus
//     offers are answered, PKFare's row `failed`); PKFare is held past its deadline (the Amadeus offers are answered,
//     PKFare's row `timed_out`); both fail (the search fails, both rows `failed`). So a PKFare failure or time-out never
//     fails the merged search (acceptance 2);
//   - step 6: a PKFare source that is off at any level of OBE-146 (the OTA's switch of its PKFare connection, PKFare's
//     global switch in `test`, a stop of the source) is not called: the fake counts no request, the search answers the
//     Amadeus offers, and switched on again PKFare answers once more (acceptance 3).
// No case asserts that a flight both sources offer is removed, nor that it is kept: the owner's answer of 2026-12-22,
// "Accept for first release", leaves such duplicates as they are (C10 stays open, "revisit after the launch").
//
// The platform rows are X-075's and OBE-159's builders, written as velexis_migrator in one set-up function
// (`writePlatformRows`, the lead's ruling S18): Velexis's Amadeus account with the stub's credentials
// (`insertAmadeusAccountRow` of test/builders/platform-rows.ts) and alpha's Amadeus connection on it
// (`setAmadeusConnection` of test/helpers, which writes through the same builders); Velexis's PKFare account with the
// fake's synthetic partner id, its partner key sealed as the platform seals it and the wallet's currency USD
// (`insertVelexisSupplierAccount` of @velexis/testing), and alpha's PKFare connection on the account's source
// (`insertSupplierConnectionRow`). PKFare's global switch starts off in `test` (platform migration 0005), so the file
// switches it on as staff would (PBE-081). The levels of step 6 (a supplier's global state, a stop, a connection's
// switch) are written inline as supply-switch.int.test.ts writes them, as X-075's grep allows, each followed by the
// platform's invalidation event on `vx:invalidate`, and the test waits until the API dropped the cached entry.
//
// The PKFare fake is reached through @velexis/testing/pkfare only, never by its own package's name (`[X-058 AC4]`):
// `PKFARE_BASE_URL_TEST` is its loopback URL (the integration tests run with `APP_ENV` `test`, so the host guard lets
// the loopback override through), and the account's own host is a loopback port where nothing listens. It answers from
// the recorded set, on the system clock. The client's time-out of Shopping is short here (`PKFARE_LIMITS`), and with it
// PKFare's search deadline (search-call.ts). Every search is in USD, the one currency PKFare's declaration names (the
// sandbox's; PKF-017 assumed). The Amadeus stub answers every search in EUR whatever its `currencyCode`, and the merge
// keeps the search's currency only, so the API reaches the stub through a loopback relay of this file that names the
// stub's Flight Offers Search offers in the currency the request asked for: a copy of pkfare-search.int.test.ts's relay
// (that file is not moved or imported). The stub and its fixtures are unchanged, and every other request and answer
// passes through as it is.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the copy of the relay, the two-second deadline, PKFare's failure as its recorded refusal B009 and its hold as a
// scripted time-out, each level switched on again inside its case, and the names of this file.
// 2026-12-23: accepted with the owner's go for wave 93.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  insertVelexisSupplierAccount,
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { FAKE_PARTNER_ID, FAKE_PARTNER_KEY, startPkfareFake, type PkfareFake } from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The client's time-out of Shopping in this file, and so the PKFare source's deadline (search-call.ts). */
const PKFARE_DEADLINE_MS = 2_000;

const AMADEUS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  timeoutMs: Object.freeze({
    ...DEFAULT_AMADEUS_LIMITS.timeoutMs,
    getFlightOffers: 5_000,
    searchFlightOffers: 5_000,
  }),
  retryDelayMs: Object.freeze({ min: 1, max: 2 }),
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 500 }),
});

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({ ...DEFAULT_PKFARE_LIMITS.timeoutMs, Shopping: PKFARE_DEADLINE_MS }),
});

/** A global module that provides the limits of both clients to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class MergedSearchLimitsModule {}
  return {
    module: MergedSearchLimitsModule,
    providers: [
      { provide: AMADEUS_LIMITS, useValue: AMADEUS },
      { provide: PKFARE_LIMITS, useValue: PKFARE },
    ],
    exports: [AMADEUS_LIMITS, PKFARE_LIMITS],
    global: true,
  };
}

// ---- The relay to the Amadeus stub (see the file header; a copy of pkfare-search.int.test.ts's) -------------------

/** Every `currency` of `value` that the stub wrote (`EUR`) named `currency` instead. */
function inCurrency(value: unknown, currency: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => inCurrency(item, currency));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "currency" && item === "EUR" ? currency : inCurrency(item, currency),
      ]),
    );
  }
  return value;
}

/** The currency a Flight Offers Search request asks for: its query's or its body's `currencyCode`. */
function askedCurrency(url: URL, body: Buffer): string | undefined {
  const fromQuery = url.searchParams.get("currencyCode");
  if (fromQuery !== null) {
    return fromQuery;
  }
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { currencyCode?: unknown };
    return typeof parsed.currencyCode === "string" ? parsed.currencyCode : undefined;
  } catch {
    return undefined;
  }
}

/** A server on 127.0.0.1 that relays every request to `target` and names the search's offers in the asked currency. */
async function currencyRelay(target: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? "/", target);
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value !== undefined && !["host", "content-length", "connection"].includes(name)) {
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
        }
        const answer = await fetch(url, {
          method: req.method ?? "GET",
          headers,
          redirect: "manual",
          ...(body.length === 0 ? {} : { body }),
        });
        let text = Buffer.from(await answer.arrayBuffer());
        const currency = askedCurrency(url, body);
        if (
          url.pathname === "/v2/shopping/flight-offers" &&
          answer.status === 200 &&
          currency !== undefined
        ) {
          const parsed = JSON.parse(text.toString("utf8")) as { data?: unknown };
          text = Buffer.from(JSON.stringify({ ...parsed, data: inCurrency(parsed.data, currency) }));
        }
        const out: Record<string, string> = {};
        answer.headers.forEach((value, name) => {
          if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(name)) {
            out[name] = value;
          }
        });
        res.writeHead(answer.status, out).end(text);
      })().catch(() => res.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${String(port)}` };
}

// ---- The platform rows, the app and the requests -------------------------------------------------------------------

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let relay: Awaited<ReturnType<typeof currencyRelay>>;
let fake: PkfareFake;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** Alpha, its secret key, and the ids of its two sources. */
const alpha = {
  id: "",
  key: "",
  amadeusSupplyId: "",
  pkfareConnectionId: "",
  pkfareSourceId: "",
  pkfareSupplyId: "",
};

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

/**
 * Every platform row of the file, in one place (the lead's ruling S18): the Velexis accounts of Amadeus and PKFare,
 * PKFare's global switch on in `test`, the tenant alpha of the template's schema, its two connections and its key.
 */
async function writePlatformRows(clientId: string, secret: string): Promise<void> {
  const amadeusAccountId = newId("ama");
  const sealedSecret = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${amadeusAccountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: amadeusAccountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: clientId,
    client_secret_ciphertext: sealedSecret.ciphertext,
    encryption_key_id: sealedSecret.kekId,
    status: "active",
  });
  const pkfareAccountId = newId("sac");
  const sealedKey = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${pkfareAccountId}`,
    keys,
  });
  const pkfare = await insertVelexisSupplierAccount(migratorPool, {
    id: pkfareAccountId,
    supplier_id: "pkfare",
    environment: "test",
    // Nothing listens there: the environment's override (the fake) wins, and nothing leaves the machine.
    host: "http://127.0.0.1:9",
    partner_id: FAKE_PARTNER_ID,
    partner_key_ciphertext: sealedKey.ciphertext,
    encryption_key_id: sealedKey.kekId,
    status: "active",
    wallet_currency: "USD",
  });
  alpha.pkfareSourceId = pkfare.sourceId;
  alpha.pkfareSupplyId = pkfare.supplyId;
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  alpha.id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: alpha.id, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await setAmadeusConnection(
    { migrator, publisher: redis.client },
    {
      tenantId: alpha.id,
      source: "velexis",
      amadeusAccountId,
      officeIds: [`NCE1A${randomBytes(2).toString("hex").toUpperCase()}`],
    },
  );
  const connection = await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: alpha.id,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: pkfare.sourceId,
    status: "active",
  });
  alpha.pkfareConnectionId = connection.id;
  alpha.key = await issueKey(alpha.id);
  const { supply_id } = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select("i.supply_id")
    .where("c.tenant_id", "=", alpha.id)
    .where("c.provider", "=", "amadeus")
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
  alpha.amadeusSupplyId = supply_id;
}

const publish = (event: InvalidationEvent): Promise<unknown> =>
  redis.client.publish(INVALIDATION_CHANNEL, JSON.stringify(event));

/** Waits until `key` is gone from Redis (the API's subscriber applies an event shortly after it is published). */
async function untilGone(key: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await redis.client.exists(key)) === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${key} is still cached`);
}

/** A level of OBE-146 of alpha's PKFare source, written as velexis_migrator as the platform writes it, then its event. */
interface Level {
  readonly name: string;
  set(off: boolean): Promise<void>;
}

const LEVELS: readonly Level[] = [
  {
    name: "the OTA's switch of its PKFare connection (PBE-082)",
    async set(off) {
      await migrator
        .updateTable("platform.supplier_connections")
        .set({ sales_enabled: !off })
        .where("id", "=", alpha.pkfareConnectionId)
        .execute();
      await publish({ v: 1, type: "connection", tenantId: alpha.id });
      await untilGone(redisKeys.connSupply(alpha.id, "test").key);
    },
  },
  {
    name: "PKFare's global switch in test (PBE-081)",
    async set(off) {
      await migrator
        .updateTable("platform.supplier_environments")
        .set({ sales_enabled: !off })
        .where("supplier_id", "=", "pkfare")
        .where("environment", "=", "test")
        .execute();
      await publish({ v: 1, type: "supplier", supplierId: "pkfare", environment: "test" });
      await untilGone(redisKeys.supplier("pkfare", "test").key);
    },
  },
  {
    name: "a stop of the PKFare source (the wallet watch's, PBE-081)",
    async set(off) {
      await migrator
        .updateTable("platform.supply_sources")
        .set(
          off
            ? {
                sales_stop: "wallet_watch",
                sales_stop_at: new Date(),
                sales_stop_reason: "Balance under the floor",
              }
            : { sales_stop: null, sales_stop_at: null, sales_stop_reason: null },
        )
        .where("id", "=", alpha.pkfareSourceId)
        .execute();
      await publish({ v: 1, type: "supply_source", id: alpha.pkfareSourceId });
      await untilGone(redisKeys.supplySource(alpha.pkfareSourceId).key);
    },
  },
];

/** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in alpha's currency (USD), on a day of its own. */
let day = 0;
function simple(): Record<string, unknown> {
  day += 1;
  const date = new Date(Date.UTC(2027, 3, 1) + day * 86_400_000).toISOString().slice(0, 10);
  return {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: date,
    adults: 1,
  };
}

const search = (body: unknown) =>
  request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": alpha.key, "Idempotency-Key": randomBytes(16).toString("hex") })
    .send(body as object);

/** The rows the search `id` wrote: its row, its sources' rows and its offers. */
async function stored(id: string) {
  return await tenantTx(tenantDb, "tenant_alpha", async (trx) => ({
    search: await trx
      .selectFrom("flight_searches")
      .select(["status", "error_code", "result_count"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
    sources: await trx
      .selectFrom("flight_search_sources")
      .select([
        "supplier",
        "supply_id",
        "outcome",
        "skip_reason",
        "offers_received",
        "offers_kept",
        "offers_dropped",
        "duration_ms",
      ])
      .where("search_id", "=", id)
      .orderBy("supplier")
      .execute(),
    offers: await trx
      .selectFrom("flight_offers")
      .select(["id", "supplier", "supply_id"])
      .where("search_id", "=", id)
      .execute(),
  }));
}

/** The latest search of alpha. */
async function latestSearchId(): Promise<string> {
  const row = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx
      .selectFrom("flight_searches")
      .select("id")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirstOrThrow(),
  );
  return row.id;
}

type Rows = Awaited<ReturnType<typeof stored>>;

/** The source row of `supplier`, without its duration. */
function sourceRow(rows: Rows, supplier: string) {
  const row = rows.sources.find((entry) => entry.supplier === supplier);
  if (row === undefined) {
    return undefined;
  }
  const { duration_ms: _duration, ...rest } = row;
  return rest;
}

/** The suppliers of the offers an answer holds, by their stored rows. */
function answeredSuppliers(rows: Rows, body: unknown): string[] {
  const offers = (body as { offers?: Array<{ id: string }> }).offers ?? [];
  return offers.map((offer) => rows.offers.find((row) => row.id === offer.id)?.supplier ?? "unknown");
}

/** The Amadeus source's row of a search it answered, and its offers as the only ones answered. */
function expectAmadeusAnswered(rows: Rows, body: unknown): void {
  const amadeus = sourceRow(rows, "amadeus");
  expect(amadeus).toMatchObject({ supply_id: alpha.amadeusSupplyId, outcome: "ok", skip_reason: null });
  expect(amadeus?.offers_kept ?? 0).toBeGreaterThan(0);
  expect(rows.search).toMatchObject({ status: "completed", result_count: amadeus?.offers_kept });
  const answered = answeredSuppliers(rows, body);
  expect(answered.length).toBe(amadeus?.offers_kept);
  expect(new Set(answered)).toEqual(new Set(["amadeus"]));
}

const shoppingCalls = () => fake.requests().filter((entry) => entry.operation === "Shopping");

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const status of [201, 502]) {
    checker.check("createFlightSearch", { status, body: {} });
  }
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  await writePlatformRows(clientId, secret);
  await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "USD", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
  relay = await currencyRelay(stub.url);
  fake = await startPkfareFake();
  api = await createTestApp({
    database: db,
    redis,
    env: { AMADEUS_BASE_URL_TEST: relay.url, PKFARE_BASE_URL_TEST: fake.url },
    imports: [limitsModule()],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  relay?.server.closeAllConnections();
  await new Promise((resolve) => relay?.server.close(resolve));
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key and no cached platform row from the test before; both doubles answer their defaults again.
  await redis.client.flushdb();
  fake.clearScripts();
  fake.clearRequests();
  stub.clearRequests();
  stub.setDefaultScenario("success");
});

// ---- The tests -----------------------------------------------------------------------------------------------------

describe("flights.search of one OTA with two sources, the Amadeus stub and the PKFare fake [OBE-166]", () => {
  it("both answer: the search answers each source's offers, and both source rows are ok [OBE-166]", async () => {
    const res = await search(simple());
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    const rows = await stored((res.body as { id: string }).id);
    const amadeus = sourceRow(rows, "amadeus");
    const pkfare = sourceRow(rows, "pkfare");
    expect(amadeus).toMatchObject({ supply_id: alpha.amadeusSupplyId, outcome: "ok", skip_reason: null });
    expect(pkfare).toMatchObject({ supply_id: alpha.pkfareSupplyId, outcome: "ok", skip_reason: null });
    expect(amadeus?.offers_kept ?? 0).toBeGreaterThan(0);
    expect(pkfare?.offers_kept ?? 0).toBeGreaterThan(0);
    const kept = (amadeus?.offers_kept ?? 0) + (pkfare?.offers_kept ?? 0);
    expect(rows.search).toMatchObject({ status: "completed", result_count: kept });
    // Each source's offers are stored under it and answered: the first page holds every offer (20 at most).
    for (const supplier of ["amadeus", "pkfare"] as const) {
      expect(rows.offers.filter((offer) => offer.supplier === supplier)).toHaveLength(
        sourceRow(rows, supplier)?.offers_kept ?? -1,
      );
    }
    const answered = answeredSuppliers(rows, res.body);
    expect(answered).toHaveLength(kept);
    expect(answered.filter((supplier) => supplier === "amadeus")).toHaveLength(amadeus?.offers_kept ?? -1);
    expect(answered.filter((supplier) => supplier === "pkfare")).toHaveLength(pkfare?.offers_kept ?? -1);
    expect(shoppingCalls()).toHaveLength(1);
  });

  it("PKFare fails: the Amadeus offers are answered, and PKFare's source row says failed [OBE-166 AC2]", async () => {
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
    const res = await search(simple());
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    const rows = await stored((res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toEqual({
      supplier: "pkfare",
      supply_id: alpha.pkfareSupplyId,
      outcome: "failed",
      skip_reason: null,
      offers_received: 0,
      offers_kept: 0,
      offers_dropped: 0,
    });
    expectAmadeusAnswered(rows, res.body);
    expect(shoppingCalls()).toEqual([expect.objectContaining({ outcome: "refusal", errorCode: "B009" })]);
  });

  it("PKFare is held past its deadline: the Amadeus offers are answered at the deadline, and PKFare's source row says timed_out [OBE-166 AC2]", async () => {
    fake.script("Shopping", { kind: "timeout" }, { times: 1 });
    const started = performance.now();
    const res = await search(simple());
    const elapsed = performance.now() - started;
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    // PKFare's deadline, not the fake's hold of 90 s.
    expect(elapsed).toBeGreaterThanOrEqual(PKFARE_DEADLINE_MS - 50);
    const rows = await stored((res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toEqual({
      supplier: "pkfare",
      supply_id: alpha.pkfareSupplyId,
      outcome: "timed_out",
      skip_reason: null,
      offers_received: 0,
      offers_kept: 0,
      offers_dropped: 0,
    });
    expect(
      rows.sources.find((entry) => entry.supplier === "pkfare")?.duration_ms ?? 0,
    ).toBeGreaterThanOrEqual(PKFARE_DEADLINE_MS - 50);
    expectAmadeusAnswered(rows, res.body);
    // One Shopping request, never sent again.
    expect(shoppingCalls()).toHaveLength(1);
  });

  it("both fail: the search fails with the first failing source's error, and both source rows say failed [OBE-166]", async () => {
    // A search while both answer first: the API holds an Amadeus token then, so the stub's 5xx below answers Flight
    // Offers Search itself, as in search.int.test.ts, and not the token endpoint.
    expect((await search(simple())).status).toBe(201);
    fake.clearRequests();
    stub.setDefaultScenario("server-error");
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
    const res = await search(simple());
    expectResponseToMatch("createFlightSearch", res);
    // The Amadeus source's error (a 5xx of Flight Offers Search: `502 SUPPLIER_ERROR`), the first in the registry's
    // order, and not PKFare's (B009: `503 SUPPLIER_UNAVAILABLE`).
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_ERROR" } });
    const rows = await stored(await latestSearchId());
    expect(rows.search).toMatchObject({ status: "failed", error_code: "SUPPLIER_ERROR", result_count: 0 });
    expect(rows.sources.map((row) => [row.supplier, row.outcome])).toEqual([
      ["amadeus", "failed"],
      ["pkfare", "failed"],
    ]);
    expect(rows.offers).toEqual([]);
    expect(shoppingCalls()).toEqual([expect.objectContaining({ outcome: "refusal", errorCode: "B009" })]);
  });
});

describe("a PKFare source that is off at any level receives zero requests [OBE-166 AC3]", () => {
  for (const level of LEVELS) {
    it(`with ${level.name} off, the fake counts no request and the search answers the Amadeus offers; on again, PKFare answers [OBE-166 AC3]`, async () => {
      await level.set(true);
      try {
        const res = await search(simple());
        expect(res.status).toBe(201);
        expectResponseToMatch("createFlightSearch", res);
        const rows = await stored((res.body as { id: string }).id);
        // PKFare is no source of the search: no row, no call.
        expect(rows.sources.map((row) => [row.supplier, row.outcome])).toEqual([["amadeus", "ok"]]);
        expectAmadeusAnswered(rows, res.body);
        expect(fake.requests()).toEqual([]);
      } finally {
        await level.set(false);
      }
      const again = await search(simple());
      expect(again.status).toBe(201);
      const rows = await stored((again.body as { id: string }).id);
      expect(sourceRow(rows, "pkfare")).toMatchObject({ outcome: "ok", supply_id: alpha.pkfareSupplyId });
      expect(shoppingCalls()).toHaveLength(1);
    });
  }
});
