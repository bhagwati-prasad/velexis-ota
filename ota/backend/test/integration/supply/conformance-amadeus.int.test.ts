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
//
// Part 2 (OBE-140): the file runs part 2 beside part 1, against the same adapter and stub; its harness is one of part 2
// (`ConformanceHarnessPart2`):
//   - the order calls are the adapter's Create order, Request ticketing, Read order, Cancel or release and Find order;
//     the adapter has no service request and no notification call (amadeus.adapter.ts), so those two cases are
//     skipped. Its orders are placed on the booking queue 50, category 0, of the tenant's office;
//   - each order call names a booking of tenant_alpha, whose row `booking` writes (`tenantTx`), so the client's
//     `supplier_requests` row of the call, which refers to it, is written;
//   - the stub answers the scenarios by its default scenario: Create order `success` (created), `sold-out` (rejected:
//     34651, no order stored), `rate-limited` (not_sent: a `429` refuses the request before any processing),
//     `server-error` (unknown) and `timeout` (lost: the stub stores the order, then holds the answer, and the client's
//     timeout of Flight Create Orders, 1 s here as Search's and Price's, gives up); Read order and Cancel or release
//     `success`, a flight order id the stub does not know (`not_found`, `order_not_found`), `server-error`
//     (unavailable, unknown), `cancel-refused` (refused), `version-conflict` and `rate-limited` (not_sent); ticketing
//     `success` (issued now, with tickets);
//   - Find order's searches that cannot be complete come from the same `fetch` wrapper: `cut_list` answers Queue List
//     without its entries while its `meta.count` still counts them, `failed_read` sends each Get Flight Order by Record
//     Locator with `X-Stub-Scenario: server-error`, which the stub answers `500`, and `unreadable_entry` drops each
//     Queue List entry's `id`, so its record locator cannot be read;
//   - the planted card number is a made-up one that the wrapper adds to each Flight Create Orders answer as a
//     `creditCard` form of payment, as an answer that echoes a card would; `supplierOrders` counts the orders the stub
//     stored since the scenario was set (`stub.orders.list()`).
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// these scenarios, the one-second timeout of Flight Create Orders, the booking rows and the card the wrapper plants.
// 2026-12-10: accepted with the owner's go for wave 84.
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
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import {
  NO_OFFERS_DESTINATION,
  SCENARIO_HEADER,
  TIMEOUT_HOLD_MS,
  TOKEN_OPERATION,
  startAmadeusStub,
  type AmadeusStub,
  type StubScenario,
} from "@velexis/testing/amadeus";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AmadeusAdapter } from "../../../src/supply/adapters/amadeus/amadeus.adapter";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import type {
  CancelOrReleaseOutcome,
  ReadOrderOutcome,
  SearchQuery,
  SupplierCalls,
} from "../../../src/supply/interface";
import { offerReaderOf, pricedOfferReaderOf } from "../../../src/supply/readers";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { madeUpCardNumber } from "../../supply/conformance/checks";
import type {
  ConformanceHarnessPart2,
  CreateOrderScenario,
  FindOrderScenario,
  PriceScenario,
  SearchScenario,
} from "../../supply/conformance/harness";
import { BASE_QUERY, conformancePart1 } from "../../supply/conformance/part-1";
import { conformancePart2 } from "../../supply/conformance/part-2";

/** The client's timeout of Flight Offers Search and Price in this file: the deadlines of the source. */
const TIMEOUT_MS = 1_000;

const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  timeoutMs: Object.freeze({
    ...DEFAULT_AMADEUS_LIMITS.timeoutMs,
    getFlightOffers: TIMEOUT_MS,
    searchFlightOffers: TIMEOUT_MS,
    quoteAirOffers: TIMEOUT_MS,
    createFlightOrders: TIMEOUT_MS,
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

/** The stub's scenario of each Create order scenario (see the file header). */
const CREATE_STUB: Readonly<Record<CreateOrderScenario, StubScenario>> = {
  created: "success",
  rejected: "sold-out",
  not_sent: "rate-limited",
  unknown: "server-error",
  lost: "timeout",
};
/** The stub's scenario of each Read order outcome; `not_found` is an order id the stub does not know. */
const READ_STUB: Readonly<Record<ReadOrderOutcome, StubScenario>> = {
  order: "success",
  not_found: "success",
  unavailable: "server-error",
};
/** The stub's scenario of each Cancel or release outcome; `order_not_found` is an order id the stub does not know. */
const CANCEL_STUB: Readonly<Record<CancelOrReleaseOutcome, StubScenario>> = {
  cancelled: "success",
  order_not_found: "success",
  refused: "cancel-refused",
  version_conflict: "version-conflict",
  not_sent: "rate-limited",
  unknown: "server-error",
};
/** The booking queue of the file's orders, on the tenant's office. */
const QUEUE = Object.freeze({ number: 50, category: 0 });
/** The card number the wrapper adds to each Flight Create Orders answer (see the file header). */
const PLANTED_CARD = madeUpCardNumber();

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
let harness: ConformanceHarnessPart2;

/** The `fetch` the adapter's client calls (see the file header): it reads the bearer tokens, and cuts an offer down. */
const realFetch = globalThis.fetch;
const tokens = new Set<string>();
let cutFirstOffer = false;
/** Find order's search that cannot be complete, made by the wrapper (see the file header); none by default. */
let findGap: Exclude<FindOrderScenario, "found" | "absent"> | undefined;

/** A JSON answer of the wrapper's: `body` with the status and headers of `response`. */
function answerWith(response: Response, body: unknown): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(JSON.stringify(body), { status: response.status, headers });
}

/** The answer of part 2's requests, as the wrapper changes it (see the file header). */
async function orderAnswer(path: string, method: string, response: Response): Promise<Response> {
  if (!response.ok) {
    return response;
  }
  if (method === "POST" && path === "/v1/booking/flight-orders") {
    const body = (await response.json()) as { data?: Record<string, unknown> };
    if (body.data !== undefined) {
      const forms = Array.isArray(body.data["formOfPayments"]) ? body.data["formOfPayments"] : [];
      body.data["formOfPayments"] = [
        ...forms,
        {
          creditCard: { brand: "VISA", holder: "TESTA SAMPLE", number: PLANTED_CARD, expiryDate: "2030-12" },
        },
      ];
    }
    return answerWith(response, body);
  }
  if (path.startsWith("/v1/office/queues/") && (findGap === "cut_list" || findGap === "unreadable_entry")) {
    const body = (await response.json()) as { data?: unknown[]; meta?: Record<string, unknown> };
    const entries = body.data ?? [];
    if (findGap === "cut_list") {
      body.meta = { ...body.meta, count: Math.max(entries.length, 1) };
      body.data = [];
    } else {
      body.data = entries.map((entry) => {
        const { id: _id, ...rest } = entry as Record<string, unknown>;
        return rest;
      });
    }
    return answerWith(response, body);
  }
  return response;
}

async function conformanceFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const authorization = new Headers(init?.headers).get("authorization");
  if (authorization?.startsWith("Bearer ") === true) {
    tokens.add(authorization.slice("Bearer ".length));
  }
  const url = input instanceof Request ? input.url : String(input);
  const { pathname } = new URL(url);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  let sent = init;
  if (findGap === "failed_read" && pathname === "/v1/booking/flight-orders/by-reference") {
    const headers = new Headers(init?.headers);
    headers.set(SCENARIO_HEADER, "server-error");
    sent = { ...init, headers };
  }
  const response = await realFetch(input, sent);
  if (pathname.startsWith("/v1/")) {
    return await orderAnswer(pathname, method, response);
  }
  if (!cutFirstOffer || !url.includes("/v2/shopping/flight-offers") || !response.ok) {
    return response;
  }
  const body = (await response.json()) as { data?: unknown[] };
  const [first] = body.data ?? [];
  if (first !== undefined && body.data !== undefined) {
    body.data[0] = { type: "flight-offer", id: (first as { id?: unknown }).id };
  }
  return answerWith(response, body);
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

/** The 16 letters that write the random bits of a request id, 4 bits each: never a digit (see `requestIdOf`). */
const REQUEST_ID_LETTERS = "ghijklmnopqrstuv";

/**
 * The request id of the file's calls for `bytes`: `conformance-` and two letters of REQUEST_ID_LETTERS per byte. A
 * call's request id is in its call-log row and its log line, which the redaction cases of both parts scan with
 * `holdsCardNumber`, so it holds no digit: as 12 random hex characters it was all decimal, from 2 to 6 and
 * Luhn-valid in about one draw in 5,600, which read as a card number (FIX-W91-REQUEST-ID).
 */
const requestIdOf = (bytes: Uint8Array): string =>
  `conformance-${[...bytes]
    .map((byte) => `${REQUEST_ID_LETTERS.charAt(byte >> 4)}${REQUEST_ID_LETTERS.charAt(byte & 15)}`)
    .join("")}`;

/** A fresh request id of the file's calls: 48 random bits (`requestIdOf`); the request ids' case checks one. */
const requestId = (): string => requestIdOf(randomBytes(6));

/** The harness of the Amadeus adapter (see the file header). */
async function amadeusHarness(): Promise<ConformanceHarnessPart2> {
  const adapter = api.app.get(AmadeusAdapter, { strict: false });
  // The optional members the adapter does not have (amadeus.adapter.ts, "Service request and notification").
  const optional = adapter as unknown as Partial<
    Pick<SupplierCalls<unknown>, "serviceRequest" | "notification">
  >;
  /** The orders the stub held when the last Create order scenario was set. */
  let ordersBefore = stub.orders.list().length;
  /** Sets the stub's default scenario for the order calls that follow, with an empty request log. */
  const orderScenario = (scenario: StubScenario): void => {
    stub.clearRequests();
    stub.setDefaultScenario(scenario);
    cutFirstOffer = false;
    findGap = undefined;
  };
  /** A flight order id the stub does not know: it answers `404` (1797). */
  const unknownOrderId = (): string => `eJzTd9f3NjIwMQEACWQB${randomBytes(4).toString("hex")}`;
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
    orders: {
      createOrder: adapter.createOrder,
      requestTicketing: adapter.requestTicketing,
      readOrder: adapter.readOrder,
      cancelOrRelease: adapter.cancelOrRelease,
      findOrder: adapter.findOrder,
      serviceRequest: optional.serviceRequest,
      notification: optional.notification,
    },
    queue: QUEUE,
    outcomes: {
      readOrder: ["order", "not_found", "unavailable"],
      cancelOrRelease: ["cancelled", "order_not_found", "refused", "version_conflict", "not_sent", "unknown"],
      serviceRequest: { quote: [], submit: [] },
    },
    booking: (reference) => booking(reference),
    createOrderScenario(scenario) {
      orderScenario(CREATE_STUB[scenario]);
      ordersBefore = stub.orders.list().length;
      return Promise.resolve();
    },
    findOrderScenario(scenario) {
      orderScenario("success");
      findGap = scenario === "found" || scenario === "absent" ? undefined : scenario;
      return Promise.resolve();
    },
    ticketingScenario() {
      orderScenario("success");
      return Promise.resolve();
    },
    readOrderScenario(outcome, query) {
      orderScenario(READ_STUB[outcome]);
      return Promise.resolve(
        outcome === "not_found" ? { ...query, supplierOrderRef: unknownOrderId() } : query,
      );
    },
    cancelScenario(outcome, query) {
      orderScenario(CANCEL_STUB[outcome]);
      return Promise.resolve(
        outcome === "order_not_found" ? { ...query, supplierOrderRef: unknownOrderId() } : query,
      );
    },
    serviceRequestScenario() {
      throw new Error("the Amadeus adapter has no service request call");
    },
    notificationOf() {
      throw new Error("the Amadeus adapter has no notification call");
    },
    supplierOrders: () => Promise.resolve(stub.orders.list().length - ordersBefore),
    orderPlanted: () => Promise.resolve({ cards: [PLANTED_CARD] }),
  };
}

/**
 * A booking of tenant_alpha with `reference`, pending, for the order calls of part 2 (`tenantTx`): the client's
 * `supplier_requests` row of a call names it, so the row needs it.
 */
async function booking(reference: string): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference,
        status: "pending",
        ticketing_status: "pending",
        supplier: "amadeus",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 3 * 60 * 60_000),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        customer_id: null,
        create_order_started_at: new Date(),
      })
      .execute(),
  );
  return id;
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

describe("the harness's request ids", () => {
  it("hold no digit, so a call's row or log line never reads as a card number by chance [FIX-W91-REQUEST-ID]", () => {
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

conformancePart1("the Amadeus adapter with its stub", () => harness);

conformancePart2("the Amadeus adapter with its stub", () => harness);
