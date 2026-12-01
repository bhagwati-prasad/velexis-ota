// The adapter conformance suite, part 1, against the Amadeus adapter (OBE-122; test/supply/conformance/), with its
// stub, PostgreSQL 16 and Redis 7: the API's own `AmadeusAdapter` and Amadeus client, the readers of
// src/supply/readers/, and the call log the client writes (`supplier_requests` of `tenant_alpha`).
//
// The harness:
//   - the platform rows are written in one set-up function, `writePlatformRows`: the Velexis test Amadeus account with
//     X-075's builder (`insertAmadeusAccountRow` of test/builders/platform-rows.ts), the tenant alpha inline (not a
//     supplier row) and its connection on that account with `setAmadeusConnection` of test/helpers, which writes
//     through the same builders (the lead's ruling S18);
//   - the stub answers the scenarios: `success`, `server-error` (failed, unavailable), `sold-out`, `timeout` (held: the
//     stub holds 30 s, TIMEOUT_HOLD_MS) and the empty answer of the destination `ZZZ`; `refused` is a Price query the
//     adapter cannot build (an offer twice: today's `422 OFFER_COMBINATION_INVALID`, nothing sent); `unreadable` is the
//     `ok` answer with its first offer cut down to its id on the way back (a wrapper of the global `fetch`, which the
//     adapter's client calls), so the adapter's reader cannot read it;
//   - the client's timeouts of Flight Offers Search and Price are 1 s here (LIMITS): the Search deadline is the
//     client's timeout (`deadlineMs` of the search call, OBE-115), at which the suite aborts the signal as the engine
//     does; Price has no deadline of the engine's own, so its deadline is the client's timeout, `504 SUPPLIER_TIMEOUT`
//     read as `unavailable`, with a signal that is never aborted (OBE-120; the block's note of 2026-11-30);
//   - the planted values are the account's client secret and client id (Amadeus's "API key"), and every bearer token
//     the client sent to the stub, read by the same `fetch` wrapper; the token is fetched once in the set-up, while
//     the stub answers `success`, so the failing scenarios never reach the token endpoint.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the one-second timeouts and the cut-down offer of `unreadable`. 2026-11-30: accepted with the owner's go for wave 77
// ("and then start wave 77").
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
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import {
  NO_OFFERS_DESTINATION,
  TIMEOUT_HOLD_MS,
  TOKEN_OPERATION,
  startAmadeusStub,
  type AmadeusStub,
  type StubScenario,
} from "@velexis/testing/amadeus";
import { afterAll, beforeAll, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AmadeusAdapter } from "../../../src/supply/adapters/amadeus/amadeus.adapter";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import type { SearchQuery } from "../../../src/supply/interface";
import { offerReaderOf, pricedOfferReaderOf } from "../../../src/supply/readers";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import type { ConformanceHarness, PriceScenario, SearchScenario } from "../../supply/conformance/harness";
import { BASE_QUERY, conformancePart1 } from "../../supply/conformance/part-1";

/** The client's timeout of Flight Offers Search and Price in this file: the deadlines of the source. */
const TIMEOUT_MS = 1_000;

const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  timeoutMs: Object.freeze({
    ...DEFAULT_AMADEUS_LIMITS.timeoutMs,
    getFlightOffers: TIMEOUT_MS,
    searchFlightOffers: TIMEOUT_MS,
    quoteAirOffers: TIMEOUT_MS,
  }),
  retryDelayMs: Object.freeze({ min: 1, max: 2 }),
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 500 }),
});

/** A global module that provides LIMITS to the API's Amadeus client and rate limiter. */
function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class ConformanceLimitsModule {}
  return {
    module: ConformanceLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

const SEARCH_STUB: Readonly<Record<SearchScenario, StubScenario>> = {
  ok: "success",
  empty: "success",
  unreadable: "success",
  failed: "server-error",
  held: "timeout",
};
const PRICE_STUB: Readonly<Record<PriceScenario, StubScenario>> = {
  priced: "success",
  sold_out: "sold-out",
  refused: "success",
  unavailable: "server-error",
  held: "timeout",
};

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let alphaId: string;
let clientId: string;
let clientSecret: string;
let harness: ConformanceHarness;

/** The `fetch` the adapter's client calls (see the file header): it reads the bearer tokens, and cuts an offer down. */
const realFetch = globalThis.fetch;
const tokens = new Set<string>();
let cutFirstOffer = false;

async function conformanceFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const authorization = new Headers(init?.headers).get("authorization");
  if (authorization?.startsWith("Bearer ") === true) {
    tokens.add(authorization.slice("Bearer ".length));
  }
  const response = await realFetch(input, init);
  const url = input instanceof Request ? input.url : String(input);
  if (!cutFirstOffer || !url.includes("/v2/shopping/flight-offers") || !response.ok) {
    return response;
  }
  const body = (await response.json()) as { data?: unknown[] };
  const [first] = body.data ?? [];
  if (first !== undefined && body.data !== undefined) {
    body.data[0] = { type: "flight-offer", id: (first as { id?: unknown }).id };
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(JSON.stringify(body), { status: response.status, headers });
}

/**
 * Every platform row of the file, in one place (the lead's ruling S18): the Velexis test Amadeus account with the
 * stub's credentials, the tenant alpha of the template's schema and its connection on that account.
 */
async function writePlatformRows(): Promise<void> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(clientSecret, {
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
  alphaId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: alphaId, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId: alphaId, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
}

/** A fresh request id of the file's calls. */
const requestId = (): string => `conformance-${randomBytes(6).toString("hex")}`;

/** The harness of the Amadeus adapter (see the file header). */
async function amadeusHarness(): Promise<ConformanceHarness> {
  const adapter = api.app.get(AmadeusAdapter, { strict: false });
  const row = await api.app.get(PlatformCache, { strict: false }).tenantById(alphaId);
  if (row === null) {
    throw new Error("the tenant alpha is not readable");
  }
  const contexts = api.app.get(TenantContext, { strict: false });
  return {
    name: "the Amadeus adapter with its stub",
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
    heldMs: TIMEOUT_HOLD_MS,
    writesCallLog: true,
    supplierTexts: ["SYSTEM ERROR HAS OCCURRED", "SEGMENT SELL FAILURE", "Could not sell segment"],
    supplierErrorCodes: [141, 34651],
    searchScenario(scenario, query) {
      stub.clearRequests();
      stub.setDefaultScenario(SEARCH_STUB[scenario]);
      cutFirstOffer = scenario === "unreadable";
      return Promise.resolve(
        scenario === "empty"
          ? ({
              ...query,
              request: { ...query.request, destinationLocationCode: NO_OFFERS_DESTINATION },
            } as SearchQuery)
          : query,
      );
    },
    priceScenario(scenario, query) {
      stub.clearRequests();
      stub.setDefaultScenario(PRICE_STUB[scenario]);
      cutFirstOffer = false;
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
      const sent = () => stub.requests().filter((entry) => entry.operation !== TOKEN_OPERATION);
      // A held request ends when the client goes away; its record is complete once the stub saw it close.
      await vi.waitFor(
        () => {
          if (sent().some((entry) => entry.durationMs === undefined)) {
            throw new Error("a request of the stub has not ended");
          }
        },
        { timeout: 3_000, interval: 20 },
      );
      return sent().map((entry) => ({ answered: entry.status !== undefined }));
    },
    callLog: async (id) =>
      await tenantTx(tenantDb, "tenant_alpha", (trx) =>
        trx.selectFrom("supplier_requests").selectAll().where("request_id", "=", id).execute(),
      ),
    logLines: () => api.sink.lines,
    planted: () =>
      Promise.resolve({ secrets: [clientSecret], tokens: [...tokens], keys: [clientId], signatures: [] }),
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
  clientId = `velexis-conformance-${randomBytes(4).toString("hex")}`;
  clientSecret = randomBytes(24).toString("base64url");
  await writePlatformRows();
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret } });
  globalThis.fetch = conformanceFetch;
  api = await createTestApp({
    database: db,
    redis,
    env: { AMADEUS_BASE_URL_TEST: stub.url },
    imports: [amadeusLimitsModule()],
  });
  harness = await amadeusHarness();
  // The token, while the stub answers `success` (see the file header).
  const prepared = harness.adapter.search.prepare(BASE_QUERY);
  if (prepared.kind !== "prepared") {
    throw new Error("the base query is not prepared");
  }
  const context = harness.context("flights.search", new AbortController().signal);
  await harness.run(() => harness.adapter.search.send(context, prepared.request));
  // The redaction case looks for the tokens that the `fetch` wrapper saw: with none seen it would find nothing.
  if (tokens.size === 0) {
    throw new Error("no bearer token was sent through the fetch the client calls");
  }
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

conformancePart1("the Amadeus adapter with its stub", () => harness);
