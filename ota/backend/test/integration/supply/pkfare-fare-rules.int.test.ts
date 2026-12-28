// The fare rules of a PKFare priced offer through PKFare's Penalty API, and no sale without readable rules, against
// PostgreSQL 16, Redis 7 and the PKFare fake of X-058 (OBE-164 steps 2 to 6; multi-supplier plan §4.8, §4.10 and §4.11,
// plan key BM6-07; ADR-0030 items 4 and 12). flights.price of a PKFare offer asks Penalty right after PrecisePricing
// and stores its kept texts beside the solution's copy; the owner's answer of 2026-12-21, "(i) Readable, terms unknown
// (Recommended)", makes the recorded text readable, its terms unknown. This file pins:
//   - acceptance 1: flights.getFareRules of a PKFare priced offer answers, in both scopes, the set of the stored
//     Penalty answer (the recorded text "Be subjected to airline rules.;" as one fare component, the summary unknown,
//     no category, `raw` empty), checked against the OTA document, with no supplier request, no new call-log row, no
//     load stored and no supplier word; flights.price and flights.getPricedOffer embed the same set; it answers so
//     whatever the pricing's `include` and `fareRules`; and a PKFare priced offer stored without Penalty's texts (as
//     before OBE-164: a row derived here by removing them) answers `available: false`, the summary unknown, also with no
//     call, whether its pricing asked for detailed fare rules or not;
//   - acceptance 2: a Penalty refused by a code this file scripts (no Penalty refusal is recorded: facts §14.2), held
//     past the client's time-out on the fake's clock, dropped, or answering what cannot be read (answers derived here at
//     run time from the recorded penalty/success.json: no text, and a text that only names the supplier), and flights.price
//     answers `409 SOLD_OUT`, an error it lists today, with no PKFare code or text, and no `priced_offers` row is
//     written; the call-log rows of PrecisePricing and Penalty stay;
//   - Penalty's call-log row: the request as sent (the confirmed offer's `solutionId` and segments, no traveller) and, of
//     the answer, its code and the number of its texts, never a text.
// Acceptance 3's first part is `pricing.int.test.ts`, unchanged; its low-cost part is recorded for a later release and
// not built (the owner's answer of 2026-12-22, "(α) Not built now (Recommended)"), so this file has no low-cost case.
//
// The rows are those of pkfare-pricing.int.test.ts (X-075's and OBE-159's builders): Velexis's PKFare account with the
// fake's synthetic partner id and its partner key sealed as the platform seals it and its wallet currency USD (OBE-165),
// PKFare's global switch on in `test` (PBE-081), and beta's PKFare connection; beta has no Amadeus connection, so PKFare
// alone serves it, in USD. The fake is reached through `@velexis/testing/pkfare` only, never by its package's name, and
// runs on a `ManualClock` that the test never moves, so a held answer ends at the client's time-out; the account's own
// host is a loopback port where nothing listens, so the environment's override (the fake) wins and nothing leaves the
// machine. The client's time-out of Penalty is short here (`PKFARE_LIMITS`; limits.ts gives 20 s). The derived answers are
// handed to the fake through its `fixtures` option (`withAddedFixtures`) under scenarios named `derived-…`, never written
// under the fake's `fixtures/`, and neither is PKFare's. No request id is written by this file.
import { randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDatabase,
  type TenantDb,
  type Transaction,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  loadFixtureSet,
  ManualClock,
  startPkfareFake,
  withAddedFixtures,
  type PkfareFake,
  type RecordedFixture,
} from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import { decodePkfarePriceReference } from "../../../src/supply/adapters/pkfare/price-reference";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertSupplierAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { consoleScopeLeaks, customerScopeLeaks } from "../../support/json-walk";

/** The client's time-out of Penalty in this file (limits.ts gives 20 s). */
const PENALTY_TIMEOUT_MS = 1_500;
const SCHEMA = "tenant_beta";
/** The one text of the recorded Penalty answer (penalty/success.json; PKF-115). */
const RECORDED_TEXT = "Be subjected to airline rules.;";

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    ...DEFAULT_PKFARE_LIMITS.timeoutMs,
    Shopping: 5_000,
    Penalty: PENALTY_TIMEOUT_MS,
  }),
});

/** A global module that provides the PKFare client's limits to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class PkfareFareRulesLimitsModule {}
  return {
    module: PkfareFareRulesLimitsModule,
    providers: [{ provide: PKFARE_LIMITS, useValue: PKFARE }],
    exports: [PKFARE_LIMITS],
    global: true,
  };
}

/** A Penalty answer derived at run time from the recorded penalty/success.json, named as derived (see the header). */
function derivedPenalty(scenario: string, change: (data: Record<string, unknown>) => void): RecordedFixture {
  const recorded = loadFixtureSet().defaultOf("Penalty");
  if (recorded === undefined) {
    throw new Error("the recorded set holds no Penalty answer");
  }
  const body = structuredClone(recorded.body) as { data: Record<string, unknown> };
  change(body.data);
  return {
    ...recorded,
    file: `derived/${scenario}.json (derived at run time from ${recorded.file})`,
    scenario,
    entry: null,
    body,
  } satisfies RecordedFixture;
}

/** Derived: an answer of code 0 without a text, and one whose one text only names the supplier. */
const NO_TEXT = derivedPenalty("derived-no-text", (data) => {
  data["penalties"] = [];
});
const SUPPLIER_TEXT = derivedPenalty("derived-supplier-text", (data) => {
  data["penalties"] = ["Subject to PKFare rules."];
});

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** beta's secret key, and its key with the console scopes. */
const betaKeys = { sk: "", console: "" };

/** The solution that the recorded PrecisePricing answer prices: solution 1 of the recorded AK search (AK892). */
const recordedSolution = (): { solutionId: string; solutionKey: string } => {
  const fixture = loadFixtureSet().defaultOf("PrecisePricing");
  return (fixture?.body as { data: { solution: { solutionId: string; solutionKey: string } } }).data.solution;
};

/** Issues a test key of a tenant as the platform does. */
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

/** Every platform row of the file: Velexis's PKFare account, PKFare's switch on in `test`, beta and its keys. */
async function writePlatformRows(): Promise<void> {
  const pkfareAccountId = newId("sac");
  const sealedKey = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${pkfareAccountId}`,
    keys,
  });
  const pkfare = await insertSupplierAccountRow(migrator, {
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
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "beta", name: "Beta Trips", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: pkfare.sourceId,
    status: "active",
  });
  betaKeys.sk = await issueKey(tenantId);
  betaKeys.console = await issueKey(tenantId, ["console:automation", "queues:read"]);
}

const CONSOLE = { "X-Velexis-Scope": "console" } as const;

const post = (path: string, key: string, body: unknown) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": key, "Idempotency-Key": randomUUID() })
    .send(body as object);

const get = (path: string, key: string, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .get(path)
    .set({ "X-Api-Key": key, ...headers });

/** Work in beta's schema as the application does it: through tenantTx, as velexis_ota_app. */
const inBeta = <T>(work: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, SCHEMA, work);

/** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in USD, on a day of its own. */
let day = 0;
function simple(): Record<string, unknown> {
  day += 1;
  return {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: new Date(Date.UTC(2027, 2, 1) + day * 86_400_000).toISOString().slice(0, 10),
    adults: 1,
  };
}

/**
 * The offer of a new search that the recorded PrecisePricing answer prices (position 1), with its stored reference.
 */
async function pricedOfferOfSearch(): Promise<{ id: string; supplierOfferRef: string; searchId: string }> {
  const created = await post("/v1/flight-searches", betaKeys.sk, simple());
  expect(created.status).toBe(201);
  const searchId = (created.body as { id: string }).id;
  const offer = await inBeta((trx) =>
    trx
      .selectFrom("flight_offers")
      .select(["id", "supplier_offer_ref as supplierOfferRef"])
      .where("search_id", "=", searchId)
      .where("position", "=", 1)
      .executeTakeFirstOrThrow(),
  );
  const supplierOfferRef = offer.supplierOfferRef ?? "";
  expect(decodePkfarePriceReference(supplierOfferRef)?.solutionId).toBe(recordedSolution().solutionId);
  return { id: offer.id, supplierOfferRef, searchId };
}

const pricedOfferCount = async (): Promise<number> =>
  (await inBeta((trx) => trx.selectFrom("priced_offers").select("id").execute())).length;

/** The call-log rows of beta, oldest first. */
const callRows = () =>
  inBeta((trx) =>
    trx
      .selectFrom("supplier_requests")
      .select([
        "id",
        "supplier_operation",
        "operation",
        "path",
        "outcome",
        "http_status",
        "request_body",
        "response_body",
        "search_id",
      ])
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );

const penaltyCalls = () => fake.requests().filter((entry) => entry.operation === "Penalty");

/** The summary of every readable Penalty answer (the owner's answer (i)): the terms unknown. */
const UNKNOWN = {
  refundable: null,
  changeable: null,
  refundPenalty: null,
  changePenalty: null,
  source: "unknown",
};

/** No PKFare name, code or payload in an answer's text. */
function expectNoPkfareValue(body: unknown, values: readonly string[] = []): void {
  const text = JSON.stringify(body);
  for (const word of [
    "pkfare",
    "PKFare",
    "PKFARE",
    "PrecisePricing",
    "penaltyV4",
    "solutionId",
    "solutionKey",
    "pkfare-stub",
    "derived",
    ...values,
  ]) {
    expect(text, word).not.toContain(word);
  }
  expect(text).not.toMatch(/"[BPS]\d{3}"|\b[BPS]\d{3}\b/);
}

/** No supplier word in either scope's walk (test/support/json-walk.ts). */
function expectNoLeak(body: unknown, scope: "customer" | "console"): void {
  const solution = recordedSolution();
  const supplierWords = ["pkfare", solution.solutionId, solution.solutionKey];
  if (scope === "customer") {
    expect(customerScopeLeaks(body, { velexis: { supplierWords } })).toEqual([]);
  } else {
    expect(consoleScopeLeaks(body, { supplierWords })).toEqual([]);
  }
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201, 409]],
    ["getPricedOffer", [200]],
    ["getPricedOfferFareRules", [200]],
  ] as const) {
    for (const status of statuses) {
      checker.check(operation, { status, body: {} });
    }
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
    max: 4,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await writePlatformRows();
  await inBeta(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Beta Trips", defaultCurrency: "USD", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  fake = await startPkfareFake({
    clock: new ManualClock(new Date("2027-01-01T00:00:00Z")),
    fixtures: withAddedFixtures(loadFixtureSet(), [NO_TEXT, SUPPLIER_TEXT]),
  });
  api = await createTestApp({
    database: db,
    redis,
    env: { PKFARE_BASE_URL_TEST: fake.url },
    imports: [limitsModule()],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key and no cached platform row from the test before; the fake answers its default again.
  await redis.client.flushdb();
  fake.clearScripts();
  fake.clearRequests();
});

describe("flights.getFareRules of a PKFare priced offer, from the stored Penalty answer [OBE-164 AC1]", () => {
  it("[OBE-164 AC1] prices with PrecisePricing then Penalty, and answers the stored text in both scopes with no supplier call, call-log row, load or supplier word", async () => {
    const offer = await pricedOfferOfSearch();
    fake.clearRequests();
    const callsBefore = (await callRows()).length;

    const priced = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

    expect(priced.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", priced);
    // One PrecisePricing request, then one Penalty request, each answered by its recorded file.
    expect(fake.requests()).toEqual([
      expect.objectContaining({
        path: "/json/precisePricing_V12",
        operation: "PrecisePricing",
        outcome: "fixture",
      }),
      expect.objectContaining({
        path: "/json/penaltyV4",
        operation: "Penalty",
        outcome: "fixture",
        scenario: "success",
      }),
    ]);
    const pricedBody = priced.body as { id: string; conditions: unknown; fareRules: unknown };
    const row = await inBeta((trx) =>
      trx
        .selectFrom("priced_offers")
        .select(["response", "created_at"])
        .where("id", "=", pricedBody.id)
        .executeTakeFirstOrThrow(),
    );
    // The stored copy: Penalty's kept text beside the solution's, nothing else of its answer.
    expect((row.response as { penalty: unknown }).penalty).toEqual({ penalties: [RECORDED_TEXT] });
    // Penalty's call-log row: the request as sent (the confirmed offer, no traveller) and, of the answer, its code and
    // the number of its texts, never a text.
    const calls = (await callRows()).slice(callsBefore);
    expect(calls.map((call) => call.supplier_operation)).toEqual(["PrecisePricing", "Penalty"]);
    const reference = decodePkfarePriceReference(offer.supplierOfferRef);
    expect(calls[1]).toMatchObject({
      operation: "flights.price",
      path: "/json/penaltyV4",
      outcome: "success",
      http_status: 200,
      search_id: offer.searchId,
      request_body: { penalty: { solutionId: recordedSolution().solutionId, journeys: reference?.journeys } },
      response_body: { errorCode: "0", data: { penalties: 1 } },
    });
    expect(JSON.stringify(calls[1])).not.toContain(RECORDED_TEXT);
    expect(JSON.stringify(calls[1])).not.toMatch(/travel|passenger|document/i);
    expect(JSON.stringify(calls[1])).not.toContain(FAKE_PARTNER_KEY);

    const expected = {
      pricedOfferId: pricedBody.id,
      currency: "USD",
      available: true,
      summary: UNKNOWN,
      categories: [],
      fareComponents: [
        {
          key: "1",
          fareBasis: null,
          name: null,
          segmentId: null,
          category: null,
          notes: [{ descriptionType: null, text: RECORDED_TEXT }],
        },
      ],
      raw: { fareRules: [], detailedFareRules: {} },
      loadedAt: row.created_at.toISOString(),
      warnings: [],
    };
    // flights.price embeds the set (fare rules are asked by default) and answers the conditions unknown.
    expect(pricedBody.conditions).toEqual(UNKNOWN);
    expect(pricedBody.fareRules).toEqual(expected);
    expectNoPkfareValue(priced.body);

    fake.clearRequests();
    const callsAtRead = (await callRows()).length;
    for (const [scope, key, headers] of [
      ["customer", betaKeys.sk, {}],
      ["console", betaKeys.console, CONSOLE],
    ] as const) {
      const rules = await get(`/v1/priced-offers/${pricedBody.id}/fare-rules`, key, headers);
      expect(rules.status, scope).toBe(200);
      expectResponseToMatch("getPricedOfferFareRules", rules);
      expect(rules.body, scope).toEqual(expected);
      expectNoPkfareValue(rules.body);
      expectNoLeak(rules.body, scope);

      const read = await get(`/v1/priced-offers/${pricedBody.id}`, key, headers);
      expect(read.status, scope).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      expect(read.body, scope).toMatchObject({ conditions: UNKNOWN, fareRules: expected });
      expect(read.body).not.toHaveProperty("amadeus");
      expectNoPkfareValue(read.body);
    }
    // No supplier call, no call-log row and no load stored by the reads.
    expect(fake.requests()).toEqual([]);
    expect((await callRows()).length).toBe(callsAtRead);
    const after = await inBeta((trx) =>
      trx
        .selectFrom("priced_offers")
        .select("response")
        .where("id", "=", pricedBody.id)
        .executeTakeFirstOrThrow(),
    );
    expect((after.response as { velexis: { loads: unknown } }).velexis.loads).toEqual({});
  });

  it("[OBE-164 AC1] answers the stored text whatever the pricing asked: no include and fare rules off, or detailed fare rules asked", async () => {
    for (const body of [
      { include: [], fareRules: false },
      { include: ["detailed-fare-rules"], fareRules: true },
    ] as const) {
      const offer = await pricedOfferOfSearch();
      const priced = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id], ...body });
      expect(priced.status, JSON.stringify(body)).toBe(201);
      expectResponseToMatch("priceFlightOffers", priced);
      const id = (priced.body as { id: string }).id;
      // Neither detailed fare rules nor fare rules asked: flights.price embeds none; asked: it embeds the set.
      expect((priced.body as { fareRules: unknown }).fareRules === null, JSON.stringify(body)).toBe(
        body.fareRules === false,
      );
      fake.clearRequests();

      const rules = await get(`/v1/priced-offers/${id}/fare-rules`, betaKeys.sk);

      expect(rules.status).toBe(200);
      expectResponseToMatch("getPricedOfferFareRules", rules);
      expect(rules.body).toMatchObject({
        available: true,
        summary: UNKNOWN,
        fareComponents: [{ key: "1", notes: [{ descriptionType: null, text: RECORDED_TEXT }] }],
        raw: { fareRules: [], detailedFareRules: {} },
      });
      expect(fake.requests()).toEqual([]);
    }
  });

  it("[OBE-164] answers a PKFare priced offer stored without Penalty's texts (derived) with no fare rules, the summary unknown, and no call", async () => {
    // Priced as asked by default, and without detailed fare rules (`include: []`), where no stored answer could serve
    // the fare rules and only the stored copy keeps flights.getFareRules from a supplier call.
    for (const asked of [{}, { include: [] }] as const) {
      const offer = await pricedOfferOfSearch();
      const priced = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id], ...asked });
      expect(priced.status, JSON.stringify(asked)).toBe(201);
      const id = (priced.body as { id: string }).id;
      // Derived here: the row as a release before OBE-164 stored it, the copy without `penalty`.
      await inBeta((trx) =>
        trx
          .updateTable("priced_offers")
          .set({ response: sql`response - 'penalty'` })
          .where("id", "=", id)
          .execute(),
      );
      fake.clearRequests();
      const callsBefore = (await callRows()).length;

      const rules = await get(`/v1/priced-offers/${id}/fare-rules`, betaKeys.console, CONSOLE);

      expect(rules.status, JSON.stringify(asked)).toBe(200);
      expectResponseToMatch("getPricedOfferFareRules", rules);
      expect(rules.body, JSON.stringify(asked)).toMatchObject({
        available: false,
        summary: UNKNOWN,
        categories: [],
        fareComponents: [],
        raw: { fareRules: [], detailedFareRules: {} },
        warnings: [],
      });
      const read = await get(`/v1/priced-offers/${id}`, betaKeys.sk);
      expect(read.status).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      expect(read.body).toMatchObject({ conditions: UNKNOWN, fareRules: null });
      expect(fake.requests(), JSON.stringify(asked)).toEqual([]);
      expect((await callRows()).length).toBe(callsBefore);
    }
  });
});

describe("no sale without readable rules [OBE-164 AC2]", () => {
  /** flights.price of a new search's offer, and what it left: the fake's Penalty requests and the call-log rows. */
  async function priceWithoutRules(): Promise<{
    res: request.Response;
    calls: Awaited<ReturnType<typeof callRows>>;
  }> {
    const offer = await pricedOfferOfSearch();
    const before = await pricedOfferCount();
    const callsBefore = (await callRows()).length;
    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(res.status).toBe(409);
    expectResponseToMatch("priceFlightOffers", res);
    expect((res.body as { error: { code: string } }).error.code).toBe("SOLD_OUT");
    // No priced offer is stored.
    expect(await pricedOfferCount()).toBe(before);
    const calls = (await callRows()).slice(callsBefore);
    // The rows of PrecisePricing and Penalty stay.
    expect(calls.map((call) => call.supplier_operation)).toEqual(["PrecisePricing", "Penalty"]);
    return { res, calls };
  }

  it.each(["B023", "S001", "P001", "B003"])(
    "[OBE-164 AC2] a Penalty refusal %s scripted on the fake answers 409 SOLD_OUT, nothing stored, no PKFare code or text",
    async (code) => {
      fake.script("Penalty", { kind: "refusal", code }, { times: 1 });

      const { res, calls } = await priceWithoutRules();

      expect(penaltyCalls()).toEqual([expect.objectContaining({ outcome: "refusal", errorCode: code })]);
      expect(calls[1]).toMatchObject({ outcome: "success", response_body: { errorCode: code } });
      expectNoPkfareValue(res.body, [code, "scripted"]);
    },
  );

  it("[OBE-164 AC2] a Penalty held past the client's time-out answers 409 SOLD_OUT, and a dropped connection too, nothing stored", async () => {
    // Held on the fake's clock, which the test never moves: the client's time-out ends the call.
    fake.script("Penalty", { kind: "timeout" }, { times: 1 });
    const started = Date.now();
    const late = await priceWithoutRules();
    expect(Date.now() - started).toBeGreaterThanOrEqual(PENALTY_TIMEOUT_MS - 100);
    expect(penaltyCalls()).toEqual([expect.objectContaining({ outcome: "timeout" })]);
    expect(late.calls[1]).toMatchObject({ outcome: "timeout", http_status: null });
    expectNoPkfareValue(late.res.body);

    fake.clearRequests();
    fake.script("Penalty", { kind: "drop" }, { times: 1 });
    const dropped = await priceWithoutRules();
    expect(penaltyCalls()).toEqual([expect.objectContaining({ outcome: "drop" })]);
    expect(dropped.calls[1]).toMatchObject({ outcome: "network_error" });
    expectNoPkfareValue(dropped.res.body);
  });

  it.each([
    ["derived-no-text", "no text"],
    ["derived-supplier-text", "a text that only names the supplier"],
  ])(
    "[OBE-164 AC2] a Penalty answer of code 0 with %s (%s, derived) answers 409 SOLD_OUT, nothing stored",
    async (scenario) => {
      fake.script("Penalty", { kind: "fixture", scenario }, { times: 1 });

      const { res, calls } = await priceWithoutRules();

      expect(penaltyCalls()).toEqual([expect.objectContaining({ outcome: "fixture", scenario })]);
      expect(calls[1]).toMatchObject({ outcome: "success", response_body: { errorCode: "0" } });
      expectNoPkfareValue(res.body);
    },
  );
});
