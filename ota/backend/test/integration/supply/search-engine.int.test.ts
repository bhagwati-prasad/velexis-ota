// flights.search through the ingestion engine against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-115, its step 6;
// multi-supplier plan §4.1, plan key E2-08; ota/docs/flows/search-and-price.md §2). The search fans out to the sources
// of the supply registry (today the tenant's Amadeus connection), each within its deadline, and the transaction that
// completes or fails the search writes one `flight_search_sources` row per source. This file pins that row for each
// outcome the stub can give (`ok`, `empty`, `failed`, `timed_out`), what a tenant without a connection gets, and that,
// with no hook handler bound (`NO_HOOK_BINDINGS`), the stored offer's price is the price the supplier answered. A
// problem of the adapter's `prepare` answers today's error, path, code and message, before any search row or call.
// 2026-12-02 (OBE-190; ruling T): the API's engine binds one handler, the supplier selection at Search's pre-action,
// which applies Velexis's rules; this file writes none, so the selection changes nothing and every assertion of the
// file holds as before. Only the first test's expected bindings change by design.
// 2026-12-02 (OBE-191; ruling T): the API's engine also binds the carrier rules after the selection, at the post-action
// points of Search and of Price; this file writes no rule, so every carrier is on and every assertion holds as before.
// Only the first test's expected bindings change by design again.
// 2026-12-19 (OBE-192; ruling T; the owner's yes of 2026-12-19 puts this file in its Files, gap A): the API's engine
// also binds the price rules after the carrier rules, at the same two points; this file writes no rule, so no price is
// adjusted and every assertion holds as before. Only the first test's title and expected bindings change by design.
// 2026-12-10 (OBE-152; ruling T, class 1): console scope answers no verbatim offer for a source Velexis supplies, so
// the test of the stored price, which reads the console answer's `amadeus` member to tie each offer to the supplier's
// answer, runs on alpha's own connection (`withOwnConnection`), every assertion kept.
//
// The platform rows (the Velexis test Amadeus account, two tenants, alpha's connection, the API keys) are written in
// one setup function, `writePlatformRows`: the account with X-075's builder (`insertAmadeusAccountRow` of
// test/builders/platform-rows.ts) and alpha's connection with `setAmadeusConnection` of test/helpers, which writes
// through the same builders (the lead's ruling S18, applied at the merge). The Amadeus client's timeout of Flight
// Offers Search is short here (SEARCH_TIMEOUT_MS), so the stub's `timeout` scenario, which holds its answer for 30 s,
// gives `timed_out` within a second: the Amadeus source's deadline is the client's timeout.
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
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
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, stubScenario, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS, type HookBinding } from "../../../src/supply/engine";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The client's timeout of Flight Offers Search in this file, and so the Amadeus source's deadline. */
const SEARCH_TIMEOUT_MS = 1_000;

const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  timeoutMs: Object.freeze({
    ...DEFAULT_AMADEUS_LIMITS.timeoutMs,
    getFlightOffers: SEARCH_TIMEOUT_MS,
    searchFlightOffers: SEARCH_TIMEOUT_MS,
  }),
  credentialBucket: Object.freeze({ ratePerSecond: 20, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 5, burst: 500 }),
});

/** A global module that provides LIMITS to the API's Amadeus client and rate limiter. */
function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class SearchEngineLimitsModule {}
  return {
    module: SearchEngineLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

/** A one-way SIMPLE search Madrid → Paris Orly for one adult. */
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** Alpha's secret key (a connection on the Velexis account) and its console:automation key. */
let alphaSk: string;
let alphaConsole: string;
/** Beta's secret key: beta has no Amadeus connection. */
let betaSk: string;
/** The current supply id of alpha's source, which the search stores on its rows since OBE-146. */
let alphaSupplyId: string;
/** Alpha's tenant id, its office, the Velexis account and the stub's credentials, for `withOwnConnection` (OBE-152). */
let alphaId: string;
let alphaOffice: string;
let velexisAccountId: string;
let stubCredentials: { readonly clientId: string; readonly clientSecret: string };

/** Issues a secret test key of a tenant as the platform does. */
async function issueKey(tenantId: string, scopes: readonly string[] = []): Promise<string> {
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
      ...(scopes.length === 0 ? {} : { scopes: [...scopes] }),
    })
    .execute();
  return key;
}

/**
 * Every platform row of the file, in one place (the lead's ruling S18): the Velexis test Amadeus account with the
 * stub's credentials, the tenants alpha and beta of the template's schemas, alpha's connection on that account
 * (`setAmadeusConnection`), none for beta, and their keys.
 */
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
  const tenantIds: Record<"alpha" | "beta", string> = { alpha: newId("ten"), beta: newId("ten") };
  for (const key of ["alpha", "beta"] as const) {
    await migrator
      .insertInto("platform.tenants")
      .values({ id: tenantIds[key], key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
      .execute();
  }
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  alphaId = tenantIds.alpha;
  alphaOffice = office;
  velexisAccountId = accountId;
  stubCredentials = { clientId, clientSecret: secret };
  await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId: tenantIds.alpha, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
  // Since OBE-146 the registry gives each source its current supply id, which the search stores (ruling T: only the
  // expected `supply_id` values of this file change, from `null` to this id).
  const { supply_id } = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select("i.supply_id")
    .where("c.tenant_id", "=", tenantIds.alpha)
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
  alphaSupplyId = supply_id;
  alphaSk = await issueKey(tenantIds.alpha);
  alphaConsole = await issueKey(tenantIds.alpha, ["console:automation", "queues:read"]);
  betaSk = await issueKey(tenantIds.beta);
}

const search = (key: string, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": key, "Idempotency-Key": randomBytes(16).toString("hex"), ...headers })
    .send(body as object);

/** The search rows of `schema` that the search `id` wrote: its row, its sources' rows and its offers. */
async function stored(schema: "tenant_alpha" | "tenant_beta", id: string) {
  return await tenantTx(tenantDb, schema, async (trx) => ({
    search: await trx
      .selectFrom("flight_searches")
      .select(["status", "error_code", "result_count", "amadeus_request", "duration_ms"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
    sources: await trx
      .selectFrom("flight_search_sources")
      .select([
        "id",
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
      .execute(),
    offers: await trx
      .selectFrom("flight_offers")
      .select([
        "amadeus_offer_id",
        "supplier",
        "supply_id",
        "payload",
        "net_total",
        "selling_total",
        "position",
      ])
      .where("search_id", "=", id)
      .orderBy("position")
      .execute(),
    calls: await trx
      .selectFrom("supplier_requests")
      .select(["response_body", "outcome"])
      .where("search_id", "=", id)
      .execute(),
  }));
}

/** The id of the one search of `schema` written since `before` (a failed search answers no id). */
async function latestSearchId(schema: "tenant_alpha" | "tenant_beta"): Promise<string> {
  const row = await tenantTx(tenantDb, schema, (trx) =>
    trx
      .selectFrom("flight_searches")
      .select("id")
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirstOrThrow(),
  );
  return row.id;
}

/**
 * Runs `run` while alpha's Amadeus test connection is its own, on the stub's credentials, then puts it back on the
 * Velexis account (OBE-152; ruling T, class 1: setup only, the request and its expected answer are as before). The rows
 * go through X-075's helper, and the cache is emptied after each switch, as each test starts.
 */
async function withOwnConnection<T>(run: () => Promise<T>): Promise<T> {
  const writer = { migrator, publisher: redis.client, keys };
  await setAmadeusConnection(writer, {
    tenantId: alphaId,
    source: "tenant",
    officeIds: [alphaOffice],
    own: { baseUrl: stub.url, ...stubCredentials },
  });
  await redis.client.flushdb();
  try {
    return await run();
  } finally {
    await setAmadeusConnection(writer, {
      tenantId: alphaId,
      source: "velexis",
      amadeusAccountId: velexisAccountId,
      officeIds: [alphaOffice],
    });
    await redis.client.flushdb();
  }
}

const flightOfferCalls = () =>
  stub.requests().filter((entry) => entry.operation === "getFlightOffers" && entry.status !== undefined);

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const status of [201, 400, 424, 502, 504]) {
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
  for (const [schema, name] of [
    ["tenant_alpha", "Alpha Travel"],
    ["tenant_beta", "Beta Trips"],
  ] as const) {
    await tenantTx(tenantDb, schema, async (trx) => {
      await seedStorefrontSettings(trx, { name, defaultCurrency: "EUR", defaultLocale: "en" });
      await seedDefaultMarkupRule(trx);
    });
  }
  // Alpha sells at 10 % over the net price, so a stored price that is not the supplier's would show.
  await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx
      .insertInto("markup_rules")
      .values({
        id: newId("mkr"),
        name: "Ten percent",
        scope: JSON.stringify({}),
        calculation: "percentage",
        percentage: "10",
        priority: 10,
        stackable: false,
        is_default: false,
        is_active: true,
      })
      .execute(),
  );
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
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key, full buckets and no cached platform row from the test before.
  await redis.client.flushdb();
  stub.clearRequests();
});

/** A source row as stored, without its id and duration, which the tests check apart. */
const withoutIdAndDuration = ({
  id: _id,
  duration_ms: _duration,
  ...row
}: Awaited<ReturnType<typeof stored>>["sources"][number]) => row;

describe("flights.search through the engine [OBE-115]", () => {
  // Ruling T (OBE-190's note of 2026-12-02): until OBE-190 the API bound no handler; it now binds the supplier
  // selection at Search's pre-action alone, and without a rule it changes no request and no answer (the tests below).
  // Ruling T (OBE-191's note of 2026-12-02): and since OBE-191 the carrier rules after it, at the post-action points of
  // Search and Price; without a rule they change no answer either.
  // Ruling T (OBE-192, 2026-12-19): and since OBE-192 the price rules after the carrier rules, at the same two points;
  // without a rule they change no price.
  it("binds no hook handler but the supplier selection at Search's pre-action and the carrier rules and the price rules at the post-action points of Search and Price: without a rule the engine changes no request and no answer", () => {
    const bindings = api.app.get<readonly HookBinding[]>(SUPPLY_HOOK_BINDINGS);
    expect(bindings.map(({ name, hook, action }) => ({ name, hook, action }))).toEqual([
      { name: "supplier selection", hook: "pre-action", action: "search" },
      { name: "carrier rules", hook: "post-action", action: "search" },
      { name: "carrier rules", hook: "post-action", action: "price" },
      { name: "price rules", hook: "post-action", action: "search" },
      { name: "price rules", hook: "post-action", action: "price" },
    ]);
    expect(NO_HOOK_BINDINGS).toEqual([]);
  });

  it("ok: one flight_search_sources row for the Amadeus source, and every offer stored under it", async () => {
    const res = await search(alphaSk, SIMPLE);
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    const id = (res.body as { id: string }).id;

    const rows = await stored("tenant_alpha", id);
    expect(rows.search).toMatchObject({ status: "completed", result_count: 5 });
    expect(rows.sources.map(withoutIdAndDuration)).toEqual([
      {
        supplier: "amadeus",
        supply_id: alphaSupplyId,
        outcome: "ok",
        skip_reason: null,
        offers_received: 5,
        offers_kept: 5,
        offers_dropped: 0,
      },
    ]);
    expect(rows.sources[0]?.id).toMatch(/^fss_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(Number.isInteger(rows.sources[0]?.duration_ms) && (rows.sources[0]?.duration_ms ?? -1) >= 0).toBe(
      true,
    );
    expect(rows.offers).toHaveLength(5);
    expect(
      rows.offers.every((offer) => offer.supplier === "amadeus" && offer.supply_id === alphaSupplyId),
    ).toBe(true);
    // The rank of each offer in the answer, as before the engine.
    expect(rows.offers.map((offer) => offer.position)).toEqual([0, 1, 2, 3, 4]);
  });

  it("stores the price the supplier answered: with no handler bound, the stored offer's net total and payload are the answer's", () =>
    withOwnConnection(async () => {
      const res = await search(
        alphaConsole,
        { ...SIMPLE, resultOptions: { view: "full", sort: "price", limit: 5 } },
        { "X-Velexis-Scope": "console" },
      );
      expect(res.status).toBe(201);
      const id = (res.body as { id: string }).id;
      const rows = await stored("tenant_alpha", id);
      const [call] = rows.calls;
      const answered = (call?.response_body as { data: Array<{ id: string; price: { grandTotal: string } }> })
        .data;
      expect(rows.offers.map((offer) => [offer.amadeus_offer_id, offer.net_total])).toEqual(
        answered.map((offer) => [offer.id, offer.price.grandTotal]),
      );
      expect(rows.offers.map((offer) => offer.payload)).toEqual(answered);
      // Alpha's markup applies to that net price: the selling price is not the stored net price.
      expect(rows.offers.every((offer) => offer.selling_total !== offer.net_total)).toBe(true);
      // The console answer's net price of each offer is the stored one.
      const offers = (
        res.body as { offers: Array<{ amadeus: { id: string }; netPrice: { amount: string } }> }
      ).offers;
      const answeredPrice = new Map(answered.map((offer) => [offer.id, offer.price.grandTotal]));
      for (const offer of offers) {
        expect(offer.netPrice.amount).toBe(answeredPrice.get(offer.amadeus.id));
      }
    }));

  it("empty: the source answered no offer, the search completes with none", async () => {
    const res = await search(alphaSk, { ...SIMPLE, destinationLocationCode: "ZZZ" });
    expect(res.status).toBe(201);
    const id = (res.body as { id: string }).id;
    const rows = await stored("tenant_alpha", id);
    expect(rows.search).toMatchObject({ status: "completed", result_count: 0 });
    expect(rows.sources.map(withoutIdAndDuration)).toEqual([
      {
        supplier: "amadeus",
        supply_id: alphaSupplyId,
        outcome: "empty",
        skip_reason: null,
        offers_received: 0,
        offers_kept: 0,
        offers_dropped: 0,
      },
    ]);
  });

  it("failed: the one source failed, so the search fails with today's error and its source row", async () => {
    const res = await search(alphaSk, SIMPLE, stubScenario("server-error"));
    expect(res.status).toBe(502);
    expectResponseToMatch("createFlightSearch", res);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_ERROR" } });
    const rows = await stored("tenant_alpha", await latestSearchId("tenant_alpha"));
    expect(rows.search).toMatchObject({ status: "failed", error_code: "SUPPLIER_ERROR", result_count: 0 });
    expect(rows.sources.map(withoutIdAndDuration)).toEqual([
      {
        supplier: "amadeus",
        supply_id: alphaSupplyId,
        outcome: "failed",
        skip_reason: null,
        offers_received: 0,
        offers_kept: 0,
        offers_dropped: 0,
      },
    ]);
    expect(Number.isInteger(rows.sources[0]?.duration_ms)).toBe(true);
  });

  it("timed_out: the source's deadline, the client's timeout, ends the search with 504 and no request after it", async () => {
    const started = performance.now();
    const res = await search(alphaSk, SIMPLE, stubScenario("timeout"));
    const elapsed = performance.now() - started;
    expect(res.status).toBe(504);
    expectResponseToMatch("createFlightSearch", res);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_TIMEOUT" } });
    // The deadline, not the stub's 30 s hold, nor a retry after it.
    expect(elapsed).toBeGreaterThanOrEqual(SEARCH_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(SEARCH_TIMEOUT_MS * 4);
    const id = await latestSearchId("tenant_alpha");
    const rows = await stored("tenant_alpha", id);
    expect(rows.search).toMatchObject({ status: "failed", error_code: "SUPPLIER_TIMEOUT" });
    expect(rows.sources.map(withoutIdAndDuration)).toEqual([
      {
        supplier: "amadeus",
        supply_id: alphaSupplyId,
        outcome: "timed_out",
        skip_reason: null,
        offers_received: 0,
        offers_kept: 0,
        offers_dropped: 0,
      },
    ]);
    expect(rows.sources[0]?.duration_ms ?? 0).toBeGreaterThanOrEqual(SEARCH_TIMEOUT_MS - 50);
    // One Flight Offers Search request when the search answers (the client's unit tests prove that an aborted call is
    // not retried: amadeus.client.test.ts, "the caller's deadline").
    expect(stub.requests().filter((entry) => entry.operation === "getFlightOffers")).toHaveLength(1);
  });

  it("a tenant without a connection: 424 with no source called and no source row, and today's request problems first", async () => {
    const res = await search(betaSk, SIMPLE);
    expect(res.status).toBe(424);
    expectResponseToMatch("createFlightSearch", res);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_NOT_CONFIGURED" } });
    const rows = await stored("tenant_beta", await latestSearchId("tenant_beta"));
    expect(rows.search).toMatchObject({
      status: "failed",
      error_code: "SUPPLIER_NOT_CONFIGURED",
      result_count: 0,
    });
    // The request the search would have sent is stored, as before the engine.
    expect(rows.search.amadeus_request).toMatchObject({ operationId: "getFlightOffers" });
    expect(rows.sources).toEqual([]);
    expect(rows.calls).toEqual([]);
    expect(flightOfferCalls()).toEqual([]);

    const conflict = await search(betaSk, {
      ...SIMPLE,
      includedAirlineCodes: ["AF"],
      excludedAirlineCodes: ["IB"],
    });
    expect(conflict.status).toBe(400);
    expect(conflict.body).toMatchObject({
      error: {
        code: "VALIDATION_FAILED",
        fieldErrors: [{ path: "/excludedAirlineCodes", code: "conflict" }],
      },
    });
  });

  it("answers a problem of the adapter's prepare with today's error, path, code and message, and sends nothing", async () => {
    const searchesOf = async () =>
      (
        await tenantTx(tenantDb, "tenant_alpha", (trx) =>
          trx.selectFrom("flight_searches").select("id").execute(),
        )
      ).length;
    const before = await searchesOf();
    const advanced = {
      mode: "advanced",
      query: {
        originDestinations: [
          {
            id: "1",
            originLocationCode: "MAD",
            destinationLocationCode: "ORY",
            departureDateTimeRange: { date: "2027-01-15" },
          },
        ],
        travelers: [{ id: "1", travelerType: "ADULT" }],
        sources: ["GDS"],
      },
    };

    const conflict = await search(alphaSk, {
      ...SIMPLE,
      includedAirlineCodes: ["AF"],
      excludedAirlineCodes: ["IB"],
    });
    expect(conflict.status).toBe(400);
    expectResponseToMatch("createFlightSearch", conflict);
    expect(conflict.body).toMatchObject({
      error: {
        code: "VALIDATION_FAILED",
        fieldErrors: [
          {
            path: "/excludedAirlineCodes",
            code: "conflict",
            message: "includedAirlineCodes and excludedAirlineCodes cannot be combined.",
          },
        ],
      },
    });

    const negotiated = await search(alphaSk, {
      ...advanced,
      query: { ...advanced.query, searchCriteria: { pricingOptions: { fareType: ["NEGOTIATED"] } } },
    });
    expect(negotiated.status).toBe(403);
    expectResponseToMatch("createFlightSearch", negotiated);
    expect(negotiated.body).toMatchObject({
      error: {
        code: "SCOPE_NOT_ALLOWED",
        message: "Negotiated and corporate fares are not enabled for this storefront.",
        details: { reason: "negotiated_fares" },
      },
    });

    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .updateTable("storefront_settings")
        .set({ search_defaults: JSON.stringify({ sources: ["NDC"] }) })
        .execute(),
    );
    try {
      const sources = await search(alphaSk, advanced);
      expect(sources.status).toBe(403);
      expectResponseToMatch("createFlightSearch", sources);
      expect(sources.body).toMatchObject({
        error: {
          code: "FEATURE_DISABLED",
          message: "None of the requested sources is enabled.",
          details: { feature: "sources" },
        },
      });
    } finally {
      await tenantTx(tenantDb, "tenant_alpha", (trx) =>
        trx
          .updateTable("storefront_settings")
          .set({ search_defaults: JSON.stringify({}) })
          .execute(),
      );
    }
    // Nothing was sent and no search was stored: the problem is answered before the search row.
    expect(stub.requests()).toEqual([]);
    expect(await searchesOf()).toBe(before);
  });
});
