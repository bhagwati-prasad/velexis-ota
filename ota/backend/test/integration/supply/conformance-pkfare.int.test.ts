// The adapter conformance suite, part 1, against the PKFare adapter (OBE-166 steps 2 to 4; multi-supplier plan §4.1,
// §4.4 and §6, plan key BM6-09; ADR-0030 items 2 and 13; OADR-0019 items 1 and 3; test/supply/conformance/), with the
// PKFare fake of X-058, PostgreSQL 16 and Redis 7: the API's own `PkfareAdapter` and PKFare client, the readers of
// src/supply/readers/, and the call log the client writes (`supplier_requests` of `tenant_alpha`). The same cases as for
// the Amadeus adapter run, none left out: the adapter declares every capability part 1 checks. Part 2 against this
// adapter is OBE-184's, which extends this harness.
//
// The harness (the rulings (a) to (h) of the block's note of 2026-12-22):
//   - the platform rows are written in one set-up function, `writePlatformRows`, as velexis_migrator: Velexis's PKFare
//     account with the fake's synthetic partner id and its partner key sealed as the platform seals it, and the wallet's
//     currency USD, with `insertVelexisSupplierAccount` of @velexis/testing (X-075's and OBE-159's supply rows); the
//     tenant alpha inline (not a supplier row) and its PKFare connection on the account's source with
//     `insertSupplierConnectionRow` of test/builders/platform-rows.ts; PKFare's global switch in `test`, which starts off
//     (platform migration 0005), switched on as staff would (PBE-081);
//   - the API reaches the fake through `PKFARE_BASE_URL_TEST`, its loopback URL (the integration tests run with
//     `APP_ENV` `test`, so the host guard lets the loopback override through; the account's own host is a loopback port
//     where nothing listens). The fake is reached through @velexis/testing/pkfare only, never by its own package's name
//     (`[X-058 AC4]`), and runs on the system clock: a held answer ends when the client goes away;
//   - the client's time-outs of Shopping and PrecisePricing are 2 s here (`PKFARE_LIMITS`, as
//     pkfare-search.int.test.ts shortens Shopping's): the Search deadline is the smaller of PKFARE_SEARCH_DEADLINE_MS and
//     Shopping's time-out (`deadlineMs` of the search call), at which the suite aborts the signal as the engine does;
//     Price has no deadline of the engine's own, so its deadline is PrecisePricing's time-out, `504 SUPPLIER_TIMEOUT`
//     read as `unavailable`, with a signal that is never aborted, as for Amadeus;
//   - every search is the suite's query in USD, the one currency PKFare's declaration names (the sandbox's; PKF-017
//     assumed): `searchScenario` answers the query to send;
//   - the scenarios are the fake's scripts. Search: `ok` an answer derived at run time from the recorded
//     `shopping/success.json` with its solution 1 (AK892) first, since every Price case prices the first searched offer
//     and the recorded PrecisePricing answers confirm only that flight (the recorded answer's first solution is AK880);
//     `empty` the same answer without solutions and `unreadable` the `ok` answer with its first solution's currency
//     taken out (both derived the same way); `failed` PKFare's recorded refusal B009; `held` a `slow` answer, HELD_MS
//     long, far past the deadline. Price: `priced` the recorded PrecisePricing answer; `sold_out` the refusal B020, which
//     the price call reads as `sold_out`; `unavailable` a dropped connection; `refused` a query the adapter refuses
//     before any call, the offer twice (`422 OFFER_COMBINATION_INVALID`, `not_combinable`); `held` a `slow` PrecisePricing
//     answer. The derived answers are handed to the fake through its `fixtures` option (`withAddedFixtures`), each under a
//     scenario named `derived-…`; nothing is written under the fake's `fixtures/`, and none is PKFare's;
//   - the suite's price queries carry no `askedAt`, so each is a load: it asks no Penalty (OBE-164's ruling (a)) and no
//     wallet check applies; a priced scenario makes one request, PrecisePricing, and a held one ends at the deadline
//     with Penalty never sent (the file's own case shows both);
//   - `supplierCalls` reads the fake's request log, a request counting as answered when the fake sent a status (none
//     when the client went away first); `callLog` reads `supplier_requests` of tenant_alpha by request id through
//     `tenantTx`; the log lines are the API's sink;
//   - the planted values are the fake's partner key as the secret, its partner id as the key, no token (PKFare signs and
//     holds no token) and the legacy signature the adapter builds for them, computed with the adapter's own
//     signature.ts; no test output prints the key or a signature;
//   - PKFare's error codes are letters and digits (`B009`), so they and the recorded refusal's text are among
//     `supplierTexts`, which the name check reads caseless; `supplierErrorCodes` (numbers) is empty;
//   - the foreign data the readers must refuse includes an Amadeus offer (test/builders/bookings.ts
//     `pricedFlightOffer`);
//   - the request ids hold no digit (rider Y4 of the owner's answer of 2026-12-22, "Riders on wave-92 tasks
//     (Recommended)"): a call's request id is in its call-log row and its log line, which the redaction case scans for a
//     card number, so the file writes them in FIX-W91-REQUEST-ID's letters form, as conformance-amadeus.int.test.ts
//     does, with its own case of that form.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the two-second time-outs, HELD_MS, the scripts of each scenario (the dropped connection for `unavailable`, B020 for
// `sold_out`, the offer twice for `refused`), the derived answers' scenario names, the solution moved first found by the
// recorded PrecisePricing answer's flights, the Amadeus offer among the foreign data, and the names of this file.
// 2026-12-23: accepted with the owner's go for wave 93.
import { randomBytes } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import { holdsCardNumber, REQUEST_ID_PATTERN } from "@velexis/logger";
import {
  createTestDatabase,
  insertVelexisSupplierAccount,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  fakeAuthentication,
  loadFixtureSet,
  startPkfareFake,
  withAddedFixtures,
  type FakeScript,
  type FixtureSet,
  type PkfareFake,
  type RecordedFixture,
} from "@velexis/testing/pkfare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { jobTenant } from "../../../src/jobs/fan-out";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import { PkfareAdapter } from "../../../src/supply/adapters/pkfare/pkfare.adapter";
import { legacySign } from "../../../src/supply/adapters/pkfare/signature";
import { offerReaderOf, pricedOfferReaderOf } from "../../../src/supply/readers";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertSupplierConnectionRow } from "../../builders/platform-rows";
import { pricedFlightOffer } from "../../builders/bookings";
import { testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import type { ConformanceHarness, PriceScenario, SearchScenario } from "../../supply/conformance/harness";
import { conformancePart1, price, searchedOffers } from "../../supply/conformance/part-1";

/** The client's time-out of Shopping and PrecisePricing in this file: the deadlines of the source. */
const TIMEOUT_MS = 2_000;

/** How long a held answer waits: far past either deadline, ended early when the client goes away. */
const HELD_MS = 30_000;

/** The one currency PKFare's declaration names (pkfare.adapter.ts, PKF-016; PKF-017 assumed): every search's. */
const CURRENCY = "USD";

const LIMITS: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    ...DEFAULT_PKFARE_LIMITS.timeoutMs,
    Shopping: TIMEOUT_MS,
    PrecisePricing: TIMEOUT_MS,
  }),
});

/** A global module that provides LIMITS to the API's PKFare client. */
function pkfareLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class ConformancePkfareLimitsModule {}
  return {
    module: ConformancePkfareLimitsModule,
    providers: [{ provide: PKFARE_LIMITS, useValue: LIMITS }],
    exports: [PKFARE_LIMITS],
    global: true,
  };
}

// ---- The derived answers (see the file header) ---------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

/** What a Shopping answer's `data` holds that the derived answers change or read. */
interface ShoppingData {
  solutions: JsonObject[];
  flights: JsonObject[];
  segments: JsonObject[];
}

/** The derived scenarios of Shopping, each served beside the recorded set (`withAddedFixtures`). */
const DERIVED = Object.freeze({
  ok: "derived-conformance-ok",
  empty: "derived-conformance-empty",
  unreadable: "derived-conformance-unreadable",
});

/** The flights of a solution of a Shopping answer, as airline and flight number, in its journeys' order. */
function flightsOf(data: ShoppingData, solution: JsonObject): string[] {
  const journeys = (solution["journeys"] ?? {}) as Record<string, string[]>;
  return Object.keys(journeys)
    .sort()
    .flatMap((name) => journeys[name] ?? [])
    .flatMap(
      (flightId) =>
        (data.flights.find((flight) => flight["flightId"] === flightId)?.["segmengtIds"] ?? []) as string[],
    )
    .map((segmentId) => data.segments.find((segment) => segment["segmentId"] === segmentId) ?? {})
    .map((segment) => `${String(segment["airline"])}${String(segment["flightNum"])}`);
}

/**
 * The recorded set with this file's derived Shopping answers beside it: `ok` (the recorded main answer with the solution
 * the recorded PrecisePricing answer prices moved first), `empty` (no solution) and `unreadable` (`ok` with its first
 * solution's currency taken out).
 */
function conformanceFixtures(): FixtureSet {
  const set = loadFixtureSet();
  const shopping = set.defaultOf("Shopping");
  const pricing = set.defaultOf("PrecisePricing");
  if (shopping === undefined || pricing === undefined) {
    throw new Error("the recorded set holds no Shopping or PrecisePricing answer");
  }
  const priced = ((pricing.body as { data: { segments: JsonObject[] } }).data.segments ?? []).map(
    (segment) => `${String(segment["airline"])}${String(segment["flightNum"])}`,
  );
  const derive = (scenario: string, change: (data: ShoppingData) => void): RecordedFixture => {
    const body = structuredClone(shopping.body) as { data: ShoppingData };
    change(body.data);
    return {
      ...shopping,
      file: `derived/${scenario}.json (derived at run time from ${shopping.file})`,
      scenario,
      entry: null,
      body,
    } satisfies RecordedFixture;
  };
  const pricedFirst = (data: ShoppingData): void => {
    const matches = data.solutions.filter(
      (solution) => JSON.stringify(flightsOf(data, solution)) === JSON.stringify(priced),
    );
    const [first] = matches;
    if (matches.length !== 1 || first === undefined) {
      throw new Error(
        "the recorded Shopping answer holds no single solution of the recorded PrecisePricing answer",
      );
    }
    data.solutions = [first, ...data.solutions.filter((solution) => solution !== first)];
  };
  return withAddedFixtures(set, [
    derive(DERIVED.ok, pricedFirst),
    derive(DERIVED.empty, (data) => {
      data.solutions = [];
    }),
    derive(DERIVED.unreadable, (data) => {
      pricedFirst(data);
      delete data.solutions[0]?.["currency"];
    }),
  ]);
}

/** The fake's Shopping script of each Search scenario (see the file header). */
const SEARCH_SCRIPTS: Readonly<Record<SearchScenario, FakeScript>> = {
  ok: { kind: "fixture", scenario: DERIVED.ok },
  empty: { kind: "fixture", scenario: DERIVED.empty },
  unreadable: { kind: "fixture", scenario: DERIVED.unreadable },
  failed: { kind: "refusal", code: "B009" },
  held: { kind: "slow", delayMs: HELD_MS },
};

/** The fake's PrecisePricing script of each Price scenario; none for a query refused before any call. */
const PRICE_SCRIPTS: Readonly<Record<PriceScenario, FakeScript | undefined>> = {
  priced: undefined,
  sold_out: { kind: "refusal", code: "B020" },
  refused: undefined,
  unavailable: { kind: "drop" },
  held: { kind: "slow", delayMs: HELD_MS },
};

// ---- The harness ---------------------------------------------------------------------------------------------------

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let alphaId: string;
let harness: ConformanceHarness;

/**
 * Every platform row of the file, in one place (the lead's ruling S18): Velexis's PKFare account with the fake's
 * synthetic partner id and its partner key sealed as the platform seals it, PKFare's global switch on in `test`, the
 * tenant alpha of the template's schema and its PKFare connection on the account's source.
 */
async function writePlatformRows(): Promise<void> {
  const accountId = newId("sac");
  const sealed = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${accountId}`,
    keys,
  });
  const account = await insertVelexisSupplierAccount(migratorPool, {
    id: accountId,
    supplier_id: "pkfare",
    environment: "test",
    // Nothing listens there: the environment's override (the fake) wins, and nothing leaves the machine.
    host: "http://127.0.0.1:9",
    partner_id: FAKE_PARTNER_ID,
    partner_key_ciphertext: sealed.ciphertext,
    encryption_key_id: sealed.kekId,
    status: "active",
    wallet_currency: CURRENCY,
  });
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  alphaId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: alphaId, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: alphaId,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: account.sourceId,
    status: "active",
  });
}

/** The 16 letters that write the random bits of a request id, 4 bits each: never a digit (see `requestIdOf`). */
const REQUEST_ID_LETTERS = "ghijklmnopqrstuv";

/**
 * The request id of the file's calls for `bytes`: `conformance-` and two letters of REQUEST_ID_LETTERS per byte. A
 * call's request id is in its call-log row and its log line, which the redaction case scans with
 * `holdsCardNumber`, so it holds no digit: as 12 random hex characters it was all decimal, from 2 to 6 and
 * Luhn-valid in about one draw in 5,600, which read as a card number (FIX-W91-REQUEST-ID).
 */
const requestIdOf = (bytes: Uint8Array): string =>
  `conformance-${[...bytes]
    .map((byte) => `${REQUEST_ID_LETTERS.charAt(byte >> 4)}${REQUEST_ID_LETTERS.charAt(byte & 15)}`)
    .join("")}`;

/** A fresh request id of the file's calls: 48 random bits (`requestIdOf`); the request ids' case checks one. */
const requestId = (): string => requestIdOf(randomBytes(6));

/** The harness of the PKFare adapter (see the file header). */
async function pkfareHarness(): Promise<ConformanceHarness> {
  const adapter = api.app.get(PkfareAdapter, { strict: false });
  const row = await api.app.get(PlatformCache, { strict: false }).tenantById(alphaId);
  if (row === null) {
    throw new Error("the tenant alpha is not readable");
  }
  const contexts = api.app.get(TenantContext, { strict: false });
  const offline = loadFixtureSet()
    .fixturesOf("Shopping")
    .find((fixture) => fixture.errorCode === "B009");
  const offlineText = (offline?.body as { errorMsg?: unknown } | undefined)?.errorMsg;
  // The signature the adapter builds for the fake's partner id and key, by its own signature.ts.
  const signature = legacySign(FAKE_PARTNER_ID, Buffer.from(FAKE_PARTNER_KEY, "utf8"));
  // The planted signature is the one the fake checks: else the redaction case would look for one nothing sends.
  if (signature !== fakeAuthentication().sign) {
    throw new Error(
      "the adapter's signature of the fake's partner id and key is not the one the fake checks",
    );
  }
  return {
    name: "the PKFare adapter with its fake",
    adapter: {
      supplier: adapter.supplier,
      capabilities: adapter.capabilities,
      search: adapter.search,
      price: adapter.price,
    },
    readers: {
      supplier: adapter.supplier,
      offer: offerReaderOf(adapter.supplier),
      pricedOffer: pricedOfferReaderOf(adapter.supplier),
    },
    searchDeadlineMs: adapter.search.deadlineMs,
    priceDeadline: { ms: TIMEOUT_MS, abortsSignal: false },
    heldMs: HELD_MS,
    writesCallLog: true,
    supplierTexts: ["B009", "B020", ...(typeof offlineText === "string" ? [offlineText] : [])],
    supplierErrorCodes: [],
    foreignData: { offers: [pricedFlightOffer()] },
    searchScenario(scenario, query) {
      fake.clearRequests();
      fake.clearScripts();
      fake.script("Shopping", SEARCH_SCRIPTS[scenario]);
      return Promise.resolve({ ...query, currency: CURRENCY });
    },
    priceScenario(scenario, query) {
      fake.clearRequests();
      fake.clearScripts();
      const script = PRICE_SCRIPTS[scenario];
      if (script !== undefined) {
        fake.script("PrecisePricing", script);
      }
      const [first] = query.offers;
      return Promise.resolve(
        scenario === "refused" && first !== undefined
          ? { ...query, offers: [...query.offers, first] }
          : query,
      );
    },
    context: (operation, signal) => ({
      tenantId: alphaId,
      environment: "test",
      operation,
      requestId: requestId(),
      signal,
    }),
    run: (call) => contexts.run(jobTenant(row, { id: requestId(), name: "conformance" }), call),
    async supplierCalls() {
      // A held request ends when the client goes away; its record is complete once the fake saw it close.
      await vi.waitFor(
        () => {
          if (fake.requests().some((entry) => entry.durationMs === undefined)) {
            throw new Error("a request of the fake has not ended");
          }
        },
        { timeout: 3_000, interval: 20 },
      );
      return fake.requests().map((entry) => ({ answered: entry.status !== undefined }));
    },
    callLog: async (id) =>
      await tenantTx(tenantDb, "tenant_alpha", (trx) =>
        trx.selectFrom("supplier_requests").selectAll().where("request_id", "=", id).execute(),
      ),
    logLines: () => api.sink.lines,
    planted: () =>
      Promise.resolve({
        secrets: [FAKE_PARTNER_KEY],
        tokens: [],
        keys: [FAKE_PARTNER_ID],
        signatures: [signature],
      }),
  };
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
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await writePlatformRows();
  fake = await startPkfareFake({ fixtures: conformanceFixtures() });
  api = await createTestApp({
    database: db,
    redis,
    env: { PKFARE_BASE_URL_TEST: fake.url },
    imports: [pkfareLimitsModule()],
  });
  harness = await pkfareHarness();
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

describe("the harness's request ids", () => {
  it("hold no digit, so a call's row or log line never reads as a card number by chance [OBE-166]", () => {
    expect(requestId()).toMatch(/^conformance-[g-v]{12}$/);
    // Every byte value, at each of the 6 places: two letters, never a digit, and 256 different pairs.
    const ids = Array.from({ length: 256 }, (_, value) => requestIdOf(new Uint8Array(6).fill(value)));
    const unfit = ids.filter((id) => !/^conformance-[g-v]{12}$/.test(id) || !REQUEST_ID_PATTERN.test(id));
    expect(unfit).toEqual([]);
    expect(new Set(ids).size).toBe(256);
    // The 6 bytes whose hex is a made-up run of 12 digits that starts with 4 and passes the Luhn check (one check
    // digit of ten): as hex, the id reads as a card number in a log line; as this file's id, it does not.
    const runs = [..."0123456789"].map((check) => `40000000000${check}`);
    const shaped = runs.filter((run) => holdsCardNumber(run));
    expect(shaped).toHaveLength(1);
    const bytes = Buffer.from(shaped[0] ?? "", "hex");
    expect(holdsCardNumber(JSON.stringify({ requestId: `conformance-${bytes.toString("hex")}` }))).toBe(true);
    expect(holdsCardNumber(JSON.stringify({ requestId: requestIdOf(bytes) }))).toBe(false);
  });
});

describe("the harness's Price: a load, which asks no Penalty (ruling (f)) [OBE-166]", () => {
  it("a priced scenario sends PrecisePricing alone, and a held one ends at the deadline with Penalty never sent [OBE-166]", async () => {
    const offers = (await searchedOffers(harness)).slice(0, 1);
    const priced = await price(harness, "priced", offers);
    expect(priced.query).not.toHaveProperty("askedAt");
    expect(priced.result.outcome).toBe("priced");
    expect(fake.requests().map((entry) => [entry.operation, entry.status])).toEqual([
      ["PrecisePricing", 200],
    ]);
    const held = await price(harness, "held", offers);
    expect(held.result.outcome).toBe("unavailable");
    expect((await harness.supplierCalls()).map((call) => call.answered)).toEqual([false]);
    expect(fake.requests().map((entry) => entry.operation)).toEqual(["PrecisePricing"]);
  });
});

conformancePart1("the PKFare adapter with its fake", () => harness);
