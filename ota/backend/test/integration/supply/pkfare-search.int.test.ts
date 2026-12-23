// flights.search through the ingestion engine with PKFare as a second source, against PostgreSQL 16, Redis 7, the
// Amadeus stub and the PKFare fake of X-058 (OBE-160 steps 2 to 8; multi-supplier plan §4.1, §4.2 and §4.10, plan key
// BM6-03). The API registers the PKFare adapter after Amadeus's; a search fans out to the tenant's sources that sell,
// each within its deadline, and stores each source's offers under it, PKFare's with their reference in
// `supplier_offer_ref` and no `amadeus_offer_id`. This file pins, for the PKFare source: `ok`, `empty`, `failed`,
// `timed_out` and each `skipped` reason with its stored reason and no PKFare call (acceptance 1), the offers stored with
// supplier and supply id and an unreadable offer counted as dropped (2), an answer held past the deadline while the
// search answers the other source's offers (3), a search served by PKFare alone, the OTA's Amadeus source off, with its
// pages and the criteria echo without a supplier request in both scopes, every answer matching the OTA document (4),
// the plan's source rows written before the fan-out, the upsell links of the Amadeus offers kept, an upsell or a price
// of offers of both sources refused with `different_source` before any adapter call, and a PKFare offer's price
// answered `503` until OBE-162 (2026-12-22, OBE-164, a rider: since OBE-162 it is priced with PrecisePricing, the
// paragraph of 2026-12-17 below). 2026-12-17 (OBE-161, the reader completed; the owner's "Yes, all of them" of 2026-12-17
// puts this file in its Files for updated expectations): each PKFare offer's `supplier_offer_ref` is its complete price
// reference, read back to the recorded solution's `solutionId` (whole) and the other members by which PrecisePricing
// names it, also after a drop; and the recorded TG search (`tg-bkk-sin`) is stored and answered as `GDS` (its one
// ContentSource tag), with its references and its included bags, and no PKFare value in any answer. The fake's
// default answer (the AK search, untagged) still answers `OTHER`, and no count of dropped offers changes.
// 2026-12-17 (OBE-162; the owner's "Yes, all of them" of 2026-12-17 puts this file in its Files for updated
// expectations): a PKFare offer's price is answered no longer `503` but priced with PrecisePricing: the case "until
// OBE-162" becomes the priced answer (`201`, the fake's one PrecisePricing request, its row in the call log, the stored
// priced offer with its supplier, supply id, reference validity and version 2 snapshot, no PKFare value in the answer),
// and `priceFlightOffers` is checked against the document for `201` too. The outcomes of PrecisePricing, two callers of
// the atomic step and an expired reference are pkfare-pricing.int.test.ts's; every other case stays.
// 2026-12-22 (OBE-164; the owner's answer of 2026-12-21, "Yes, widen both (Recommended)", puts this file in its Files
// for what it pins of the new Penalty call): a PKFare offer's price asks Penalty right after PrecisePricing, so the priced
// case's request list holds the one PrecisePricing request, then the one Penalty request (answered by the recorded
// penalty/success.json), and its stored answer holds Penalty's kept text; nothing else of the file changes.
//
// The sources are X-075's and OBE-159's rows (test/builders/platform-rows.ts): Velexis's Amadeus account with the
// stub's credentials, Velexis's PKFare account with the fake's synthetic partner id and its partner key sealed as the
// platform seals it, and per tenant an Amadeus connection (`setAmadeusConnection`) and a PKFare connection
// (`insertSupplierConnectionRow`, provider `pkfare`, `velexis`, on the account's source). PKFare's global switch starts
// off in `test` (platform migration 0005), so the file switches it on as staff would (PBE-081). Alpha sells both
// sources; beta's Amadeus connection is switched off (`sales_enabled`), so PKFare alone serves beta. Both search in USD,
// the one currency PKFare's declaration names (the sandbox's; PKF-017 assumed).
//
// The PKFare fake is reached through `@velexis/testing/pkfare` only, never by its package's name (`[X-058 AC4]`). The
// API takes its host from `SupplierHostResolver`: `PKFARE_BASE_URL_TEST` is the fake's loopback URL, and the account's
// own host is a loopback port where nothing listens, so the override is shown to win and nothing leaves the machine.
// The fake answers from the recorded set (X-057; the owner's answer to (46a): build on the recorded set). Two answers
// the set does not hold are derived here at run time from the recorded `shopping/success.json` and handed to the fake
// through its `fixtures` option (`withAddedFixtures`), each under a scenario named `derived-…`: an answer without
// solutions (`empty`) and one whose fourth solution lacks its currency (an unreadable offer); nothing is written under
// the fake's `fixtures/`, and neither is PKFare's. The fake runs on a `ManualClock`, so a slow answer waits until the
// test moves the clock. The client's time-out of Shopping is short here (`PKFARE_LIMITS`), and with it the source's
// deadline (search-call.ts).
//
// The Amadeus stub answers every search in EUR whatever its `currencyCode`, and the merge keeps the search's currency
// only (no conversion), so the API reaches the stub through a loopback relay of this file that names the stub's Flight
// Offers Search offers in the currency the request asked for (Proposed (lead), made after the owner's go for wave 87 and
// named in the wave's report, where the owner may change it): a search in USD then holds the offers of both sources.
// The stub and its fixtures are unchanged, and every other request and answer passes through as it is.
// 2026-12-17: accepted with the owner's go for wave 88.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_DIR } from "../../../src/config";
import { newId } from "../../../src/common/ids";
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
import { readPkfareOffer } from "../../../src/supply/adapters/pkfare/offer-reader";
import {
  decodePkfarePriceReference,
  type PkfarePriceReference,
} from "../../../src/supply/adapters/pkfare/price-reference";
import { PKFARE_SEARCH_DEADLINE_MS } from "../../../src/supply/adapters/pkfare/search-call";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import {
  insertAmadeusAccountRow,
  insertSupplierAccountRow,
  insertSupplierConnectionRow,
} from "../../builders/platform-rows";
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
  credentialBucket: Object.freeze({ ratePerSecond: 20, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 5, burst: 500 }),
});

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({ ...DEFAULT_PKFARE_LIMITS.timeoutMs, Shopping: PKFARE_DEADLINE_MS }),
});

/** A global module that provides the limits of both clients to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class PkfareSearchLimitsModule {}
  return {
    module: PkfareSearchLimitsModule,
    providers: [
      { provide: AMADEUS_LIMITS, useValue: AMADEUS },
      { provide: PKFARE_LIMITS, useValue: PKFARE },
    ],
    exports: [AMADEUS_LIMITS, PKFARE_LIMITS],
    global: true,
  };
}

// ---- The relay to the Amadeus stub (see the file header) ----------------------------------------------------------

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

// ---- The derived answers (see the file header) ---------------------------------------------------------------------

/** The recorded main Shopping answer with `change` applied to a copy of its body: an answer derived here. */
function derivedShopping(scenario: string, change: (data: { solutions: Record<string, unknown>[] }) => void) {
  const recorded = loadFixtureSet().defaultOf("Shopping");
  if (recorded === undefined) {
    throw new Error("the recorded set holds no Shopping answer");
  }
  const body = structuredClone(recorded.body) as { data: { solutions: Record<string, unknown>[] } };
  change(body.data);
  return {
    ...recorded,
    file: `derived/${scenario}.json (derived at run time from ${recorded.file})`,
    scenario,
    entry: null,
    body,
  } satisfies RecordedFixture;
}

type JsonObject = Record<string, unknown>;

/**
 * What PrecisePricing names each solution of a recorded Shopping answer by (the main search's, or `scenario`'s), in the
 * answer's order, read from the recorded file the test's own way: the expected complete price reference (OBE-161).
 */
function recordedReferences(scenario?: string): PkfarePriceReference[] {
  const set = loadFixtureSet();
  const recorded =
    scenario === undefined
      ? set.defaultOf("Shopping")
      : set.fixturesOf("Shopping").find((fixture) => fixture.scenario === scenario);
  const data = (recorded?.body as { data: JsonObject }).data;
  const flights = data["flights"] as JsonObject[];
  const segments = data["segments"] as JsonObject[];
  return (data["solutions"] as JsonObject[]).map((solution) => {
    const journeys = Object.entries(solution["journeys"] as Record<string, string[]>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, flightIds]) => [
        name,
        flightIds
          .flatMap(
            (flightId) =>
              flights.find((flight) => flight["flightId"] === flightId)?.["segmengtIds"] as string[],
          )
          .map((segmentId) => segments.find((segment) => segment["segmentId"] === segmentId) ?? {})
          .map((segment) => ({
            airline: segment["airline"],
            flightNum: segment["flightNum"],
            arrival: segment["arrival"],
            arrivalDate: segment["strArrivalDate"],
            arrivalTime: segment["strArrivalTime"],
            departure: segment["departure"],
            departureDate: segment["strDepartureDate"],
            departureTime: segment["strDepartureTime"],
            bookingCode: segment["bookingCode"],
          })),
      ]);
    const tags = solution["multiTags"] as Record<string, Array<{ tagCode: string }>> | null;
    return {
      solutionId: solution["solutionId"] as string,
      solutionKey: solution["solutionKey"] as string,
      adults: solution["adults"] as number,
      children: solution["children"] as number,
      infants: solution["infants"] as number,
      journeys: Object.fromEntries(journeys) as PkfarePriceReference["journeys"],
      ...(tags === null
        ? {}
        : {
            multiTags: Object.fromEntries(
              Object.entries(tags).map(([type, entries]) => [type, entries.map((tag) => tag.tagCode)]),
            ),
          }),
    };
  });
}

// ---- The platform rows, the app and the requests -------------------------------------------------------------------

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let relay: Awaited<ReturnType<typeof currencyRelay>>;
let fake: PkfareFake;
let clock: ManualClock;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** The keys of alpha (both sources sell) and beta (PKFare alone sells): secret, and console:automation. */
const keysOf = { alpha: { sk: "", console: "" }, beta: { sk: "", console: "" } };
/** The supply ids of the sources the searches store. */
let alphaAmadeusSupplyId: string;
let pkfareSupplyId: string;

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

/** The current supply id of the source of `connectionOf`'s tenant and supplier. */
async function supplyIdOf(tenantId: string, supplier: string): Promise<string> {
  const { supply_id } = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select("i.supply_id")
    .where("c.tenant_id", "=", tenantId)
    .where("c.provider", "=", supplier)
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return supply_id;
}

/**
 * Every platform row of the file, in one place (the lead's ruling S18): the Velexis accounts of Amadeus and PKFare,
 * PKFare's global switch on in `test`, the tenants alpha and beta of the template's schemas, their connections and keys.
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
  pkfareSupplyId = pkfare.supplyId;
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  const writer = { migrator, publisher: redis.client };
  for (const key of ["alpha", "beta"] as const) {
    const tenantId = newId("ten");
    await migrator
      .insertInto("platform.tenants")
      .values({ id: tenantId, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
      .execute();
    await setAmadeusConnection(writer, {
      tenantId,
      source: "velexis",
      amadeusAccountId,
      officeIds: [`NCE1A${randomBytes(2).toString("hex").toUpperCase()}`],
    });
    await insertSupplierConnectionRow(migrator, {
      id: newId("sc"),
      tenant_id: tenantId,
      provider: "pkfare",
      environment: "test",
      credential_source: "velexis",
      supply_source_id: pkfare.sourceId,
      status: "active",
    });
    keysOf[key] = {
      sk: await issueKey(tenantId),
      console: await issueKey(tenantId, ["console:automation", "queues:read"]),
    };
    if (key === "alpha") {
      alphaAmadeusSupplyId = await supplyIdOf(tenantId, "amadeus");
    } else {
      // "The OTA's Amadeus source off": beta's per-tenant switch of its Amadeus connection (PBE-082).
      await migrator
        .updateTable("platform.supplier_connections")
        .set({ sales_enabled: false })
        .where("tenant_id", "=", tenantId)
        .where("provider", "=", "amadeus")
        .execute();
    }
  }
}

/** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in USD, on a day of its own. */
let day = 0;
function simple(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  day += 1;
  const date = new Date(Date.UTC(2027, 1, 1) + day * 86_400_000).toISOString().slice(0, 10);
  return {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: date,
    adults: 1,
    ...overrides,
  };
}

/** An ADVANCED search of `journeys` journeys and travellers of the given types, in USD. */
function advanced(journeys: number, travelers: readonly string[]): Record<string, unknown> {
  day += 1;
  return {
    mode: "advanced",
    query: {
      currencyCode: "USD",
      sources: ["GDS"],
      originDestinations: Array.from({ length: journeys }, (_, index) => ({
        id: String(index + 1),
        originLocationCode: index % 2 === 0 ? "KUL" : "BKK",
        destinationLocationCode: index % 2 === 0 ? "BKK" : "KUL",
        departureDateTimeRange: {
          date: new Date(Date.UTC(2027, 2, 1) + (day * 10 + index) * 86_400_000).toISOString().slice(0, 10),
        },
      })),
      travelers: travelers.map((travelerType, index) => ({
        id: String(index + 1),
        travelerType,
        ...(travelerType === "HELD_INFANT" ? { associatedAdultId: "1" } : {}),
      })),
    },
  };
}

const CONSOLE = { "X-Velexis-Scope": "console" } as const;

const post = (path: string, key: string, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": key, "Idempotency-Key": randomBytes(16).toString("hex"), ...headers })
    .send(body as object);

const get = (path: string, key: string, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .get(path)
    .set({ "X-Api-Key": key, ...headers });

const search = (key: string, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  post("/v1/flight-searches", key, body, headers);

type Schema = "tenant_alpha" | "tenant_beta";

/** The rows the search `id` wrote: its row, its sources' rows, its offers and its calls. */
async function stored(schema: Schema, id: string) {
  return await tenantTx(tenantDb, schema, async (trx) => ({
    search: await trx
      .selectFrom("flight_searches")
      .select(["status", "error_code", "result_count", "amadeus_request"])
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
      .select([
        "id",
        "supplier",
        "supply_id",
        "amadeus_offer_id",
        "supplier_offer_ref",
        "source",
        "position",
        "payload",
      ])
      .where("search_id", "=", id)
      .orderBy("supplier")
      .orderBy("position")
      .execute(),
    calls: await trx
      .selectFrom("supplier_requests")
      .selectAll()
      .where("search_id", "=", id)
      .orderBy("provider")
      .execute(),
  }));
}

/** The source row of `supplier`, without its duration. */
function sourceRow(rows: Awaited<ReturnType<typeof stored>>, supplier: string) {
  const row = rows.sources.find((entry) => entry.supplier === supplier);
  if (row === undefined) {
    return undefined;
  }
  const { duration_ms: _duration, ...rest } = row;
  return rest;
}

/** The latest search of `schema`. */
async function latestSearchId(schema: Schema): Promise<string> {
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

const shoppingCalls = () => fake.requests().filter((entry) => entry.operation === "Shopping");

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201, 400]],
    ["getFlightSearch", [200]],
    ["listFlightSearchResults", [200]],
    ["getFlightOffer", [200]],
    ["priceFlightOffers", [201, 422, 503]],
    ["upsellFlightOffer", [200, 201, 422]],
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
      await seedStorefrontSettings(trx, { name, defaultCurrency: "USD", defaultLocale: "en" });
      await seedDefaultMarkupRule(trx);
    });
  }
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
  relay = await currencyRelay(stub.url);
  clock = new ManualClock(new Date("2027-01-01T00:00:00Z"));
  const empty = derivedShopping("derived-empty", (data) => {
    data.solutions = [];
  });
  const unreadable = derivedShopping("derived-unreadable", (data) => {
    delete data.solutions[3]?.["currency"];
  });
  fake = await startPkfareFake({ clock, fixtures: withAddedFixtures(loadFixtureSet(), [empty, unreadable]) });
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
  // No single-flight key and no cached platform row from the test before; the fake answers its default again.
  await redis.client.flushdb();
  fake.clearScripts();
  fake.clearRequests();
  stub.clearRequests();
});

// ---- The tests -----------------------------------------------------------------------------------------------------

describe("a search of both sources [OBE-160]", () => {
  it("[OBE-160 AC2] stores PKFare's answer as neutral offers with supplier, supply id and reference, beside Amadeus's offers", async () => {
    const res = await search(keysOf.alpha.sk, simple());
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    const rows = await stored("tenant_alpha", (res.body as { id: string }).id);

    expect(rows.search).toMatchObject({ status: "completed", result_count: 13 });
    // The stored request is the Amadeus source's (the column's own supplier), never PKFare's.
    expect(rows.search.amadeus_request).toMatchObject({
      operationId: "getFlightOffers",
      query: { currencyCode: "USD" },
    });
    expect(sourceRow(rows, "amadeus")).toEqual({
      supplier: "amadeus",
      supply_id: alphaAmadeusSupplyId,
      outcome: "ok",
      skip_reason: null,
      offers_received: 5,
      offers_kept: 5,
      offers_dropped: 0,
    });
    expect(sourceRow(rows, "pkfare")).toEqual({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      outcome: "ok",
      skip_reason: null,
      offers_received: 8,
      offers_kept: 8,
      offers_dropped: 0,
    });
    const pkfareOffers = rows.offers.filter((offer) => offer.supplier === "pkfare");
    // Each PKFare solution, in the answer's order, with its complete price reference in supplier_offer_ref (OBE-161):
    // read back, its solutionId whole and the other members by which PrecisePricing names the solution.
    expect(
      pkfareOffers.map((offer) => [decodePkfarePriceReference(offer.supplier_offer_ref), offer.position]),
    ).toEqual(recordedReferences().map((reference, position) => [reference, position]));
    for (const offer of pkfareOffers) {
      expect(offer).toMatchObject({ supply_id: pkfareSupplyId, amadeus_offer_id: null, source: "OTHER" });
      expect(offer.payload).toMatchObject({
        solutionId: decodePkfarePriceReference(offer.supplier_offer_ref)?.solutionId,
        currency: "USD",
      });
      expect(offer.payload).not.toHaveProperty("miniRuleMap");
    }
    for (const offer of rows.offers.filter((entry) => entry.supplier === "amadeus")) {
      expect(offer.amadeus_offer_id).toMatch(/^\d+$/);
      expect(offer.supplier_offer_ref).toBeNull();
    }
  });

  it("[OBE-160] reaches the PKFare client through the source resolver and SupplierHostResolver: the fake's log and the call's row", async () => {
    const res = await search(keysOf.alpha.sk, simple());
    expect(res.status).toBe(201);
    const id = (res.body as { id: string }).id;
    // One Shopping request at the recorded set's path, answered by the recorded file: the override was used.
    expect(shoppingCalls()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/json/shoppingV10",
        operation: "Shopping",
        outcome: "fixture",
        scenario: "success",
        status: 200,
      }),
    ]);
    const rows = await stored("tenant_alpha", id);
    const call = rows.calls.find((entry) => entry.provider === "pkfare");
    expect(call).toMatchObject({
      environment: "test",
      operation: "flights.search",
      amadeus_api: null,
      amadeus_operation_id: null,
      supplier_operation: "Shopping",
      http_method: "POST",
      path: "/json/shoppingV10",
      http_status: 200,
      outcome: "success",
      supply_id: pkfareSupplyId,
      search_id: id,
      // The request as prepared, which holds no personal data, with the merge's limit; of the answer its code, keys and
      // number of solutions.
      request_body: {
        search: { adults: 1, children: 0, infants: 0, nonstop: 0, airline: "", solutions: 150 },
      },
      response_body: { errorCode: "0", data: { solutions: 8 } },
    });
    // Neither the partner key nor the sign is stored.
    expect(JSON.stringify(call)).not.toContain(FAKE_PARTNER_KEY);
    expect(JSON.stringify(call)).not.toContain(FAKE_PARTNER_ID);
  });

  it("[OBE-160 AC2] counts an unreadable offer as dropped (an answer derived from the recorded one)", async () => {
    fake.script("Shopping", { kind: "fixture", scenario: "derived-unreadable" }, { times: 1 });
    const res = await search(keysOf.alpha.sk, simple());
    expect(res.status).toBe(201);
    const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toMatchObject({
      outcome: "ok",
      offers_received: 8,
      offers_kept: 7,
      offers_dropped: 1,
    });
    // The references of the offers kept, read back (OBE-161): every solution's but the fourth's.
    const references = recordedReferences();
    expect(
      rows.offers
        .filter((offer) => offer.supplier === "pkfare")
        .map((offer) => decodePkfarePriceReference(offer.supplier_offer_ref)),
    ).toEqual(references.filter((_, index) => index !== 3));
  });

  it("empty: an answer without solutions (derived) leaves the PKFare source empty, the search answers Amadeus's offers", async () => {
    fake.script("Shopping", { kind: "fixture", scenario: "derived-empty" }, { times: 1 });
    const res = await search(keysOf.alpha.sk, simple());
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toMatchObject({
      outcome: "empty",
      skip_reason: null,
      offers_received: 0,
      offers_kept: 0,
    });
    expect(rows.search).toMatchObject({ status: "completed", result_count: 5 });
  });

  it("failed: PKFare's recorded refusal B009 fails the PKFare source, the search answers Amadeus's offers", async () => {
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
    const res = await search(keysOf.alpha.sk, simple());
    expect(res.status).toBe(201);
    const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toMatchObject({ outcome: "failed", offers_received: 0 });
    expect(rows.search).toMatchObject({ status: "completed", result_count: 5 });
    expect(shoppingCalls()).toEqual([expect.objectContaining({ outcome: "refusal", errorCode: "B009" })]);
  });

  it("[OBE-160 AC3] timed_out: an answer held past the deadline, and the search still answers the other source's offers", async () => {
    fake.script("Shopping", { kind: "timeout" }, { times: 1 });
    const started = performance.now();
    const res = await search(keysOf.alpha.sk, simple());
    const elapsed = performance.now() - started;
    expect(res.status).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    // The deadline, not the fake's 90 s hold.
    expect(elapsed).toBeGreaterThanOrEqual(PKFARE_DEADLINE_MS - 50);
    expect(elapsed).toBeLessThan(PKFARE_DEADLINE_MS * 4);
    const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
    expect(sourceRow(rows, "pkfare")).toEqual({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      outcome: "timed_out",
      skip_reason: null,
      offers_received: 0,
      offers_kept: 0,
      offers_dropped: 0,
    });
    expect(
      rows.sources.find((entry) => entry.supplier === "pkfare")?.duration_ms ?? 0,
    ).toBeGreaterThanOrEqual(PKFARE_DEADLINE_MS - 50);
    expect(sourceRow(rows, "amadeus")).toMatchObject({ outcome: "ok", offers_kept: 5 });
    expect(rows.search).toMatchObject({ status: "completed", result_count: 5 });
    expect((res.body as { offers: unknown[] }).offers.length).toBeGreaterThan(0);
    // One Shopping request, never sent again.
    expect(shoppingCalls()).toHaveLength(1);
  });

  it("[OBE-160 AC1] skips PKFare with its stored reason and no PKFare call: 3 journeys, 10 seats, another currency, the advanced body", async () => {
    const cases = [
      [advanced(3, ["ADULT"]), "journeys"],
      [advanced(1, [...Array.from({ length: 9 }, () => "ADULT"), "SEATED_INFANT"]), "travellers"],
      [simple({ currencyCode: "EUR" }), "currency"],
      [advanced(1, ["ADULT", "CHILD"]), "unsupported_query"],
    ] as const;
    for (const [body, reason] of cases) {
      const res = await search(keysOf.alpha.sk, body);
      expect({ reason, status: res.status, body: res.status === 201 ? undefined : res.body }).toEqual({
        reason,
        status: 201,
        body: undefined,
      });
      expectResponseToMatch("createFlightSearch", res);
      const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
      expect(sourceRow(rows, "pkfare")).toEqual({
        supplier: "pkfare",
        supply_id: pkfareSupplyId,
        outcome: "skipped",
        skip_reason: reason,
        offers_received: 0,
        offers_kept: 0,
        offers_dropped: 0,
      });
      expect(rows.sources.find((entry) => entry.supplier === "pkfare")?.duration_ms).toBeNull();
      expect(sourceRow(rows, "amadeus")).toMatchObject({ outcome: "ok" });
    }
    expect(fake.requests()).toEqual([]);
  });

  it("[OBE-160 AC1] answers more infants than adults with the request's 400 before any search row or PKFare call", async () => {
    const before = await latestSearchId("tenant_alpha");
    const res = await search(keysOf.alpha.sk, simple({ adults: 1, infants: 2 }));
    expect(res.status).toBe(400);
    expectResponseToMatch("createFlightSearch", res);
    expect(res.body).toMatchObject({
      error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/infants" }] },
    });
    expect(await latestSearchId("tenant_alpha")).toBe(before);
    expect(fake.requests()).toEqual([]);
  });

  it("[OBE-160] writes the plan's sources before the fan-out: a pending search tells which sources take part", async () => {
    fake.script("Shopping", { kind: "slow", delayMs: 60_000 }, { times: 1 });
    const before = await latestSearchId("tenant_alpha");
    const pending = search(keysOf.alpha.console, simple(), CONSOLE).then((res) => res);
    // The pending search, with its plan's rows: both sources `failed` until their answer, no duration.
    const id = await vi.waitFor(
      async () => {
        const latest = await latestSearchId("tenant_alpha");
        expect(latest).not.toBe(before);
        return latest;
      },
      { timeout: PKFARE_DEADLINE_MS / 2, interval: 20 },
    );
    const during = await stored("tenant_alpha", id);
    expect(during.search.status).toBe("pending");
    expect(during.sources).toEqual([
      expect.objectContaining({
        supplier: "amadeus",
        outcome: "failed",
        duration_ms: null,
        offers_received: 0,
      }),
      expect.objectContaining({
        supplier: "pkfare",
        outcome: "failed",
        duration_ms: null,
        offers_received: 0,
      }),
    ]);
    // A source Velexis supplies takes part: the pending search's echo names no supplier request, and console scope
    // gets no diagnostics (OBE-150, OBE-152), though the row holds the Amadeus request.
    const read = await get(`/v1/flight-searches/${id}`, keysOf.alpha.console, CONSOLE);
    expect(read.status).toBe(200);
    expectResponseToMatch("getFlightSearch", read);
    expect(read.body).toMatchObject({
      status: "pending",
      criteria: { amadeusOperationId: "getFlightOffers", amadeusQuery: null, amadeusBody: null },
    });
    expect(read.body).not.toHaveProperty("diagnostics");
    // PKFare answers once the fake's clock moves; the answer's rows replace the plan's.
    clock.advance(60_000);
    const res = await pending;
    expect(res.status).toBe(201);
    const after = await stored("tenant_alpha", id);
    expect(after.sources.map((row) => [row.supplier, row.outcome])).toEqual([
      ["amadeus", "ok"],
      ["pkfare", "ok"],
    ]);
  });
});

describe("the upsell links and the actions on offers of both sources [OBE-160]", () => {
  /** A search of alpha in console scope, its offers by supplier, and Amadeus offer 1 naming offer 2 as its upsell. */
  async function bothSources(): Promise<{
    id: string;
    amadeus: Map<string, string>;
    pkfare: string[];
  }> {
    const res = await search(keysOf.alpha.console, simple(), CONSOLE);
    expect(res.status).toBe(201);
    const id = (res.body as { id: string }).id;
    const rows = await stored("tenant_alpha", id);
    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .updateTable("flight_offers")
        .set({ payload: sql`jsonb_set(payload, '{upsellFlightOfferIds}', '["2"]'::jsonb)` })
        .where("search_id", "=", id)
        .where("amadeus_offer_id", "=", "1")
        .execute(),
    );
    return {
      id,
      amadeus: new Map(
        rows.offers.flatMap((offer) =>
          offer.amadeus_offer_id === null ? [] : [[offer.amadeus_offer_id, offer.id]],
        ),
      ),
      pkfare: rows.offers.filter((offer) => offer.supplier === "pkfare").map((offer) => offer.id),
    };
  }

  it("keeps the upsell links of its Amadeus offers, and gives PKFare's offers none, in a page and an offer", async () => {
    const { id, amadeus, pkfare } = await bothSources();
    for (const [key, headers] of [
      [keysOf.alpha.sk, {}],
      [keysOf.alpha.console, CONSOLE],
    ] as const) {
      const page = await get(`/v1/flight-searches/${id}/offers?view=full&limit=50`, key, headers);
      expect(page.status).toBe(200);
      expectResponseToMatch("listFlightSearchResults", page);
      const offers = (page.body as { data: Array<{ id: string; upsellOfferIds: string[] }> }).data;
      expect(offers).toHaveLength(13);
      expect(offers.find((offer) => offer.id === amadeus.get("1"))?.upsellOfferIds).toEqual([
        amadeus.get("2"),
      ]);
      for (const offerId of pkfare) {
        expect(offers.find((offer) => offer.id === offerId)?.upsellOfferIds).toEqual([]);
      }
      const offer = await get(`/v1/flight-offers/${amadeus.get("1") ?? ""}`, key, headers);
      expect(offer.status).toBe(200);
      expectResponseToMatch("getFlightOffer", offer);
      expect((offer.body as { upsellOfferIds: string[] }).upsellOfferIds).toEqual([amadeus.get("2")]);
    }
  });

  it("refuses an upsell of offers of both sources with 422 different_source before any adapter call", async () => {
    const { amadeus, pkfare } = await bothSources();
    const amadeusOffer = amadeus.get("1") ?? "";
    const pkfareOffer = pkfare[0] ?? "";
    stub.clearRequests();
    fake.clearRequests();
    for (const [base, combined] of [
      [amadeusOffer, pkfareOffer],
      [pkfareOffer, amadeusOffer],
    ]) {
      const res = await post(
        `/v1/flight-offers/${base}/upsells`,
        keysOf.alpha.console,
        { combineWithOfferIds: [combined] },
        CONSOLE,
      );
      expect(res.status).toBe(422);
      expectResponseToMatch("upsellFlightOffer", res);
      expect(res.body).toMatchObject({
        error: {
          code: "OFFER_COMBINATION_INVALID",
          details: { reason: "different_source", offerIds: [base, combined] },
        },
      });
    }
    // No adapter call: no Branded Fares Upsell at the stub, nothing at the fake, no upsell stored.
    expect(stub.requests().filter((entry) => entry.operation === "upsellAirOffers")).toEqual([]);
    expect(fake.requests()).toEqual([]);
    const upsells = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .selectFrom("offer_upsells")
        .select("id")
        .where("base_offer_id", "in", [amadeusOffer, pkfareOffer])
        .execute(),
    );
    expect(upsells).toEqual([]);
  });

  it("refuses a price of offers of both sources with 422 different_source before any adapter call (OBE-120)", async () => {
    const { amadeus, pkfare } = await bothSources();
    stub.clearRequests();
    fake.clearRequests();
    const res = await post("/v1/priced-offers", keysOf.alpha.sk, { offerIds: [amadeus.get("1"), pkfare[0]] });
    expect(res.status).toBe(422);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({
      error: { code: "OFFER_COMBINATION_INVALID", details: { reason: "different_source" } },
    });
    expect(stub.requests().filter((entry) => entry.operation === "quoteAirOffers")).toEqual([]);
    expect(fake.requests()).toEqual([]);
  });
});

describe("a search served by PKFare alone, the OTA's Amadeus source off [OBE-160 AC4]", () => {
  it("[OBE-160 AC4] answers its offers, its pages and the criteria echo without a supplier request in both scopes, each matching the OTA document", async () => {
    const body = simple();
    const created = await search(keysOf.beta.sk, { ...body, resultOptions: { limit: 3, view: "full" } });
    expect(created.status).toBe(201);
    expectResponseToMatch("createFlightSearch", created);
    const id = (created.body as { id: string }).id;

    const rows = await stored("tenant_beta", id);
    // PKFare alone took part: Amadeus's connection is off, so it is no source of the plan and has no row.
    expect(rows.sources.map((row) => [row.supplier, row.outcome])).toEqual([["pkfare", "ok"]]);
    expect(rows.search).toMatchObject({ status: "completed", result_count: 8, amadeus_request: null });
    expect(rows.offers.every((offer) => offer.supplier === "pkfare" && offer.amadeus_offer_id === null)).toBe(
      true,
    );
    expect(stub.requests()).toEqual([]);

    const echo = {
      mode: "simple",
      amadeusOperationId: "getFlightOffers",
      amadeusQuery: null,
      amadeusBody: null,
    };
    expect(created.body).toMatchObject({ status: "completed", resultCount: 8, criteria: echo });
    const firstPage = created.body as { offers: Array<{ id: string }>; page: { nextCursor: string | null } };
    expect(firstPage.offers).toHaveLength(3);
    expect(firstPage.page.nextCursor).not.toBeNull();

    for (const [key, headers] of [
      [keysOf.beta.sk, {}],
      [keysOf.beta.console, CONSOLE],
    ] as const) {
      const read = await get(`/v1/flight-searches/${id}`, key, headers);
      expect(read.status).toBe(200);
      expectResponseToMatch("getFlightSearch", read);
      expect(read.body).toMatchObject({ status: "completed", criteria: echo, warnings: [] });
      expect(read.body).not.toHaveProperty("diagnostics");

      // Every page of the offers, three at a time.
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const path = `/v1/flight-searches/${id}/offers?view=full&limit=3${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
        const page = await get(path, key, headers);
        expect(page.status).toBe(200);
        expectResponseToMatch("listFlightSearchResults", page);
        const listed = page.body as {
          data: Array<{ id: string; source: string; amadeus?: unknown; supplyId?: string; price: unknown }>;
          page: { nextCursor: string | null };
        };
        for (const offer of listed.data) {
          expect(offer).not.toHaveProperty("amadeus");
          expect(offer).toMatchObject({ source: "OTHER", supplyId: pkfareSupplyId });
          seen.push(offer.id);
        }
        cursor = listed.page.nextCursor;
      } while (cursor !== null);
      expect([...seen].sort()).toEqual(rows.offers.map((offer) => offer.id).sort());

      const offer = await get(`/v1/flight-offers/${seen[0] ?? ""}`, key, headers);
      expect(offer.status).toBe(200);
      expectResponseToMatch("getFlightOffer", offer);
      expect(offer.body).not.toHaveProperty("amadeus");
      expect(offer.body).toMatchObject({ source: "OTHER", validatingAirlineCodes: ["AK"] });
    }
  });

  it("[OBE-162 AC1] prices a PKFare offer with PrecisePricing: 201, the priced offer stored with its source, validity and version 2 snapshot, no PKFare value answered", async () => {
    const created = await search(keysOf.beta.sk, simple());
    expect(created.status).toBe(201);
    const searchId = (created.body as { id: string }).id;
    const rows = await stored("tenant_beta", searchId);
    // The fake answers PrecisePricing with the recorded precise-pricing/success.json, which prices solution 1 of the
    // recorded AK search (AK892): the stored offer whose reference names that solutionId.
    const recorded = loadFixtureSet().defaultOf("PrecisePricing");
    const pricedSolution = (
      recorded?.body as { data: { solution: { solutionId: string; solutionKey: string } } }
    ).data.solution;
    const offer = rows.offers.find(
      (entry) =>
        decodePkfarePriceReference(entry.supplier_offer_ref)?.solutionId === pricedSolution.solutionId,
    );
    expect(offer?.position).toBe(1);
    fake.clearRequests();
    const before = Date.now();

    const res = await post("/v1/priced-offers", keysOf.beta.sk, { offerIds: [offer?.id] });

    expect(res.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", res);
    const body = res.body as {
      id: string;
      offerIds: string[];
      price: { total: { amount: string; currency: string } };
      offers: Array<{ id: string; source: string }>;
    };
    expect(body).toMatchObject({ offerIds: [offer?.id], offers: [{ id: offer?.id, source: "OTHER" }] });
    expect(body.price.total.currency).toBe("USD");
    expect(body).not.toHaveProperty("amadeus");
    // No PKFare name, code or payload reaches the answer: neither the reference nor the answer's own members.
    const text = JSON.stringify(res.body);
    for (const value of [
      pricedSolution.solutionId,
      pricedSolution.solutionKey,
      offer?.supplier_offer_ref ?? "",
    ]) {
      expect(text).not.toContain(value);
    }
    for (const word of ["pkfare", "PKFare", "PrecisePricing", "solutionId", "multiTags", "baggageMap"]) {
      expect(text).not.toContain(word);
    }
    // One PrecisePricing request to the fake, answered by the recorded file; then (OBE-164) one Penalty request for the
    // confirmed offer, answered by the recorded penalty/success.json.
    expect(fake.requests()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/json/precisePricing_V12",
        operation: "PrecisePricing",
        outcome: "fixture",
        scenario: "success",
        status: 200,
      }),
      expect.objectContaining({
        method: "POST",
        path: "/json/penaltyV4",
        operation: "Penalty",
        outcome: "fixture",
        scenario: "success",
        status: 200,
      }),
    ]);
    // The call log: the request as sent (the offer's names, no traveller) and of the answer its code and references.
    const call = (await stored("tenant_beta", searchId)).calls.find(
      (entry) => entry.supplier_operation === "PrecisePricing",
    );
    expect(call).toMatchObject({
      provider: "pkfare",
      operation: "flights.price",
      path: "/json/precisePricing_V12",
      http_status: 200,
      outcome: "success",
      supply_id: pkfareSupplyId,
      request_body: {
        pricing: {
          ...decodePkfarePriceReference(offer?.supplier_offer_ref),
          cabin: "",
        },
      },
      response_body: {
        errorCode: "0",
        data: {
          solutionId: pricedSolution.solutionId,
          solutionKey: pricedSolution.solutionKey,
          flights: 1,
          segments: 1,
        },
      },
    });
    expect(JSON.stringify(call)).not.toContain(FAKE_PARTNER_KEY);
    // The stored priced offer: its source, the validity of its reference (30 minutes from before the call) and a
    // version 2 snapshot, beside the answer's copy with its solutionId whole.
    const priced = await tenantTx(tenantDb, "tenant_beta", (trx) =>
      trx
        .selectFrom("priced_offers")
        .select([
          "supplier",
          "supply_id",
          "supplier_valid_until",
          "consumed_at",
          "amadeus_request",
          "response",
        ])
        .where("id", "=", body.id)
        .executeTakeFirstOrThrow(),
    );
    expect(priced).toMatchObject({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      consumed_at: null,
      amadeus_request: null,
    });
    const validUntil = priced.supplier_valid_until?.getTime() ?? 0;
    expect(validUntil).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1_000);
    expect(validUntil).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    expect(priced.response).toMatchObject({
      solution: { solutionId: pricedSolution.solutionId },
      velexis: { version: 2, offers: [{ offerId: offer?.id, supplierOfferRef: offer?.supplier_offer_ref }] },
    });
    // OBE-164: Penalty's kept text beside the solution's copy, nothing else of its answer.
    expect((priced.response as { penalty?: unknown }).penalty).toEqual({
      penalties: ["Be subjected to airline rules.;"],
    });
  });

  it("answers the upsell of a PKFare offer no_upsell, skipped by capability with no adapter call", async () => {
    const created = await search(keysOf.beta.console, simple(), CONSOLE);
    expect(created.status).toBe(201);
    const rows = await stored("tenant_beta", (created.body as { id: string }).id);
    const offerId = rows.offers[0]?.id ?? "";
    fake.clearRequests();
    const res = await post(`/v1/flight-offers/${offerId}/upsells`, keysOf.beta.console, {}, CONSOLE);
    expect([200, 201]).toContain(res.status);
    expectResponseToMatch("upsellFlightOffer", res);
    expect(res.body).toMatchObject({ baseOfferId: offerId, offers: [] });
    expect(fake.requests()).toEqual([]);
  });

  it("[OBE-160] fails the search with 503 when PKFare, its one source, refuses with B009", async () => {
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
    const res = await search(keysOf.beta.sk, simple());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_UNAVAILABLE" } });
    const rows = await stored("tenant_beta", await latestSearchId("tenant_beta"));
    expect(rows.search).toMatchObject({
      status: "failed",
      error_code: "SUPPLIER_UNAVAILABLE",
      amadeus_request: null,
    });
    expect(rows.sources.map((row) => [row.supplier, row.outcome])).toEqual([["pkfare", "failed"]]);
  });
});

describe("the recorded TG search read whole: content type, reference and bags [OBE-161]", () => {
  it("[OBE-161 AC2] [OBE-161 AC3] stores and answers each TG offer as GDS, with its complete price reference and its included bags, and no PKFare value in any answer", async () => {
    fake.script("Shopping", { kind: "fixture", scenario: "tg-bkk-sin" }, { times: 1 });
    const created = await search(
      keysOf.beta.sk,
      simple({ originLocationCode: "BKK", destinationLocationCode: "SIN" }),
    );
    expect(created.status).toBe(201);
    expectResponseToMatch("createFlightSearch", created);
    expect(shoppingCalls()).toEqual([
      expect.objectContaining({
        operation: "Shopping",
        outcome: "fixture",
        scenario: "tg-bkk-sin",
        status: 200,
      }),
    ]);
    const id = (created.body as { id: string }).id;
    const rows = await stored("tenant_beta", id);
    // Nothing dropped for a mark: the 8 solutions are kept.
    expect(sourceRow(rows, "pkfare")).toEqual({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      outcome: "ok",
      skip_reason: null,
      offers_received: 8,
      offers_kept: 8,
      offers_dropped: 0,
    });
    // Each stored row: the content type of its one ContentSource tag, GDS (never LCC), and its complete reference.
    const references = recordedReferences("tg-bkk-sin");
    expect(
      rows.offers.map((offer) => [
        offer.source,
        decodePkfarePriceReference(offer.supplier_offer_ref),
        offer.position,
      ]),
    ).toEqual(references.map((reference, position) => ["GDS", reference, position]));
    for (const reference of references) {
      expect(reference.multiTags?.["ContentSource"]).toEqual(["GDS"]);
    }
    // The payload as PostgreSQL's jsonb gives it back (its members in jsonb's order, not the answer's) is read to the
    // same reference text as its column: a stored row and its reading on a page name one offer.
    expect(rows.offers.map((offer) => readPkfareOffer(offer.payload)?.supplierOfferRef)).toEqual(
      rows.offers.map((offer) => offer.supplier_offer_ref),
    );

    /** The included bags of a stored row's offer: a connection (positions 4 and 7, plated by EK) has two checked bags. */
    const expectedOf = (offerId: string) => {
      const row = rows.offers.find((offer) => offer.id === offerId);
      const connection = row?.position === 4 || row?.position === 7;
      return {
        validating: connection ? "EK" : "TG",
        segments: connection ? 2 : 1,
        checked: { quantity: connection ? 2 : 1, weight: null, weightUnit: null },
        cabin: { quantity: 1, weight: 7, weightUnit: "KG" },
        reference: references[row?.position ?? -1],
      };
    };
    type Answered = {
      id: string;
      source: string;
      validatingAirlineCodes: string[];
      summary: { includedCheckedBags: unknown; includedCabinBags: unknown };
      travelerPricings?: Array<{ travelerType: string; segments: unknown[] }>;
    };
    const checkOffer = (offer: Answered) => {
      const want = expectedOf(offer.id);
      expect(offer).toMatchObject({
        source: "GDS",
        validatingAirlineCodes: [want.validating],
        summary: { includedCheckedBags: want.checked, includedCabinBags: want.cabin },
      });
      expect(offer.travelerPricings).toEqual([
        expect.objectContaining({
          travelerType: "ADULT",
          segments: Array.from({ length: want.segments }, () =>
            expect.objectContaining({
              cabin: "ECONOMY",
              includedCheckedBags: want.checked,
              includedCabinBags: want.cabin,
            }),
          ),
        }),
      ]);
      // No PKFare value reaches an answer: neither the reference nor its solutionId or solutionKey.
      const text = JSON.stringify(offer);
      expect(want.reference).toBeDefined();
      expect(text).not.toContain(want.reference?.solutionId ?? "");
      expect(text).not.toContain(want.reference?.solutionKey ?? "");
      expect(text).not.toContain("multiTags");
      expect(text).not.toContain("ContentSource");
    };

    for (const [key, headers] of [
      [keysOf.beta.sk, {}],
      [keysOf.beta.console, CONSOLE],
    ] as const) {
      const page = await get(`/v1/flight-searches/${id}/offers?view=full&limit=50`, key, headers);
      expect(page.status).toBe(200);
      expectResponseToMatch("listFlightSearchResults", page);
      const offers = (page.body as { data: Answered[] }).data;
      expect(offers.map((offer) => offer.id).sort()).toEqual(rows.offers.map((offer) => offer.id).sort());
      offers.forEach(checkOffer);
      const one = await get(`/v1/flight-offers/${offers[0]?.id ?? ""}`, key, headers);
      expect(one.status).toBe(200);
      expectResponseToMatch("getFlightOffer", one);
      checkOffer(one.body as Answered);
    }
  });
});

describe("the search module's boundary [OBE-160 AC5]", () => {
  it("searches.service.ts imports nothing from src/supply/adapters/", () => {
    const source = readFileSync(join(APP_DIR, "src", "shopping", "searches.service.ts"), "utf8");
    const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => specifier?.includes("supply/adapters"))).toEqual([]);
  });
});

// ---- The engine's deadline below the client's time-out (FIX-W88-DEADLINE-INT) -------------------------------------
//
// Everywhere above, the client's time-out of Shopping (2 s) is also the PKFare source's deadline (search-call.ts: the
// smaller of PKFARE_SEARCH_DEADLINE_MS and that time-out), so a held answer ends at the same time whichever of the two
// ends it, and a `deadlineMs` broken on its own (an unbounded one, say) still passes there. This block builds a second
// API whose client waits PKFARE_SEARCH_DEADLINE_MS + 10 s for Shopping: the source's deadline is then the constant, and
// only the engine's deadline can end a held call before the client does. The search waits that deadline in real time
// (8200 ms since OBE-167 fixed it, provisional; this block follows it). Proposed (lead), made after the owner's go for
// wave 88 and named in the wave's report, where the owner may change it: a second API in this file, the held answer
// (`timeout`) and the bound of the client's time-out minus 5 s.
// 2026-12-18: accepted with the owner's go for wave 89.
describe("the engine's deadline below the client's time-out of Shopping [FIX-W88-DEADLINE-INT]", () => {
  /** The client's time-out of Shopping in this block: longer than the adapter's deadline constant. */
  const LONG_SHOPPING_TIMEOUT_MS = PKFARE_SEARCH_DEADLINE_MS + 10_000;
  let longApi: TestApp | undefined;

  beforeAll(async () => {
    @Global()
    @Module({})
    class LongShoppingLimitsModule {}
    const pkfare: PkfareLimits = Object.freeze({
      timeoutMs: Object.freeze({ ...DEFAULT_PKFARE_LIMITS.timeoutMs, Shopping: LONG_SHOPPING_TIMEOUT_MS }),
    });
    longApi = await createTestApp({
      database: db,
      redis,
      env: { AMADEUS_BASE_URL_TEST: relay.url, PKFARE_BASE_URL_TEST: fake.url },
      imports: [
        {
          module: LongShoppingLimitsModule,
          providers: [
            { provide: AMADEUS_LIMITS, useValue: AMADEUS },
            { provide: PKFARE_LIMITS, useValue: pkfare },
          ],
          exports: [AMADEUS_LIMITS, PKFARE_LIMITS],
          global: true,
        },
      ],
    });
  }, OPENAPI_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await longApi?.close();
  });

  it(
    "[FIX-W88-DEADLINE-INT] a held answer times out at the source's deadline, before the client's longer time-out, and the search answers the other source's offers",
    async () => {
      if (longApi === undefined) {
        throw new Error("the second API did not start");
      }
      fake.script("Shopping", { kind: "timeout" }, { times: 1 });
      const started = performance.now();
      const res = await request(longApi.server)
        .post("/v1/flight-searches")
        .set({ "X-Api-Key": keysOf.alpha.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
        .send(simple());
      const elapsed = performance.now() - started;
      expect(res.status).toBe(201);
      expectResponseToMatch("createFlightSearch", res);
      // The source's deadline, the constant, and not the client's time-out 10 s later.
      expect(elapsed).toBeGreaterThanOrEqual(PKFARE_SEARCH_DEADLINE_MS - 50);
      expect(elapsed).toBeLessThan(LONG_SHOPPING_TIMEOUT_MS - 5_000);
      const rows = await stored("tenant_alpha", (res.body as { id: string }).id);
      const pkfare = rows.sources.find((entry) => entry.supplier === "pkfare");
      expect(pkfare).toMatchObject({ outcome: "timed_out", offers_received: 0 });
      expect(pkfare?.duration_ms ?? 0).toBeGreaterThanOrEqual(PKFARE_SEARCH_DEADLINE_MS - 50);
      expect(pkfare?.duration_ms ?? Infinity).toBeLessThan(LONG_SHOPPING_TIMEOUT_MS - 5_000);
      expect(sourceRow(rows, "amadeus")).toMatchObject({ outcome: "ok" });
      expect(rows.search).toMatchObject({ status: "completed" });
      expect((res.body as { offers: unknown[] }).offers.length).toBeGreaterThan(0);
      // One Shopping request, never sent again.
      expect(shoppingCalls()).toHaveLength(1);
    },
    LONG_SHOPPING_TIMEOUT_MS + 15_000,
  );
});
