// flights.price of a PKFare offer with PrecisePricing and its single-use price reference, against PostgreSQL 16, Redis 7,
// the PKFare fake of X-058 and the fake Stripe API (OBE-162 steps 3 to 8; multi-supplier plan §4.1 and §4.10, plan key
// BM6-05; ADR-0030 items 4 and 13). The API registers the PKFare adapter after Amadeus's, and flights.price routes a
// PKFare offer to its price call, which sends PrecisePricing through the client of OBE-159. This file pins:
//   - `priced`: the recorded answer of the search's price (precise-pricing/success.json) stores a priced offer with its
//     supplier, supply id, the validity of its reference (30 minutes from before the call, PKF-025) and a version 2
//     snapshot beside the answer's allow-list copy, answered in both scopes and by flights.getPricedOffer with no PKFare
//     name, code or payload (acceptance 1); and the recorded changed price (order-c.json): `201` with its price change,
//     and `409 PRICE_CHANGED` with an `expectedTotal`, the priced offer stored;
//   - `sold_out`, `refused` and `unavailable`, each from a refusal of PrecisePricing that this file scripts on the fake
//     by its code (no PrecisePricing refusal is recorded: facts §14.2; option (a) of wave 86's question 5, accepted with
//     the go for wave 87, lets a test script one by any code), an unknown code, a time-out held on the fake's clock and
//     a dropped connection: each answers its error, stores no priced offer and names no PKFare code or text
//     (acceptance 3);
//   - the atomic step (PricedOffersRepository.consumePriceReference, through tenantTx as velexis_ota_app): of two callers
//     one gets a PKFare priced offer's reference, and a consumed or expired one is refused (acceptance 4);
//   - two PKFare offers together refused `422 OFFER_COMBINATION_INVALID` `not_combinable` before any call;
//   - a checkout opened on a PKFare priced offer and paid: since OBE-169 the PKFare Create order books with
//     PreciseBooking (pkfare-one-order-per-checkout.int.test.ts), and its placement needs Velexis's contact of the
//     configuration (A35), which this file's API does not have: checkout.complete answers `424 SUPPLIER_NOT_CONFIGURED`
//     from the placement, before the claim: no booking, the checkout and the payment unchanged, no Stripe or PKFare
//     call. Its traveller carries a date of birth, a gender and a passport with its expiry and nationality, so the
//     completeness check that runs before the placement passes under OBE-163's requirements too. 2026-12-22 (OBE-169;
//     the owner's answer of 2026-12-22, "Yes, OBE-169 may (Recommended)"): this case pinned OBE-162's placeholder
//     (`422 UNPROCESSABLE` `offer_not_bookable` until OBE-169) and changed with it, in a commit of its own.
//
// The rows are those of pkfare-search.int.test.ts (X-075's and OBE-159's builders): Velexis's PKFare account with the
// fake's synthetic partner id and its partner key sealed as the platform seals it, PKFare's global switch on in `test`
// (PBE-081), and beta's PKFare connection; beta has no Amadeus connection, so PKFare alone serves it, in USD, and its
// payments go to Velexis's Stripe account on the fake Stripe API (as ticketing-policy.int.test.ts sets it up). The fake is
// reached through `@velexis/testing/pkfare` only, never by its package's name, and runs on a `ManualClock`; the account's
// own host is a loopback port where nothing listens, so the environment's override (the fake) is shown to win and nothing
// leaves the machine. The client's time-out of PrecisePricing is short here (`PKFARE_LIMITS`). No answer is derived:
// every PrecisePricing answer is a recorded file or a refusal this file scripts, named as scripted.
// 2026-12-22 (OBE-164; the owner's answer of 2026-12-21, "Yes, widen both (Recommended)", puts this file in its Files
// for what it pins of the new Penalty call): a PKFare priced offer's stored answer holds Penalty's kept texts beside the
// solution's copy (`penalty`, answered by the fake's recorded penalty/success.json), so the members of the stored answer
// are `penalty`, `solution` and `velexis`; Penalty's own outcomes are pkfare-fare-rules.int.test.ts's. Nothing else of the
// file changes: its request lists filter by operation, and a refused PrecisePricing sends no Penalty.
import { randomBytes, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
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
  type PkfareFake,
} from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { PricedOffersRepository } from "../../../src/shopping/priced-offers.repository";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import { decodePkfarePriceReference } from "../../../src/supply/adapters/pkfare/price-reference";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { buildStripeConfirmation } from "../../builders/bookings";
import {
  buildContactInput,
  buildPassport,
  buildTravelerInput,
  dateFromToday,
} from "../../builders/checkouts";
import { insertSupplierAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The client's time-out of PrecisePricing in this file (limits.ts gives 20 s). */
const PRECISE_PRICING_TIMEOUT_MS = 1_500;
/** A PKFare reference holds 30 minutes from before the call (PKF-025). */
const VALIDITY_MS = 30 * 60_000;
const SCHEMA = "tenant_beta";
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    ...DEFAULT_PKFARE_LIMITS.timeoutMs,
    Shopping: 5_000,
    PrecisePricing: PRECISE_PRICING_TIMEOUT_MS,
  }),
});

/** A global module that provides the PKFare client's limits to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class PkfarePricingLimitsModule {}
  return {
    module: PkfarePricingLimitsModule,
    providers: [{ provide: PKFARE_LIMITS, useValue: PKFARE }],
    exports: [PKFARE_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let clock: ManualClock;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** beta's secret key, and its key with the console scopes. */
const betaKeys = { sk: "", console: "" };
let pkfareSupplyId: string;
const repository = new PricedOffersRepository();

/** The solution that the recorded PrecisePricing answers price: solution 1 of the recorded AK search (AK892). */
const recordedPricing = (scenario: string) => {
  const fixture = loadFixtureSet()
    .fixturesOf("PrecisePricing")
    .find((entry) => entry.scenario === scenario);
  return (fixture?.body as { data: { solution: { solutionId: string; solutionKey: string } } }).data.solution;
};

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
 * Every platform row of the file: Velexis's PKFare account, PKFare's switch on in `test`, beta, its PKFare connection,
 * its Stripe connection on Velexis's account (for the checkout's payment) and its keys.
 */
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
  pkfareSupplyId = pkfare.supplyId;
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
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: tenantId,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: "BETA TRIPS",
    })
    .execute();
  betaKeys.sk = await issueKey(tenantId);
  betaKeys.console = await issueKey(tenantId, ["console:automation", "queues:read"]);
}

const CONSOLE = { "X-Velexis-Scope": "console" } as const;

const post = (path: string, key: string, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": key, "Idempotency-Key": randomUUID(), ...headers })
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
    departureDate: new Date(Date.UTC(2027, 1, 1) + day * 86_400_000).toISOString().slice(0, 10),
    adults: 1,
  };
}

interface SearchedOffer {
  readonly id: string;
  readonly supplierOfferRef: string;
  readonly sellingTotal: string;
}

/**
 * A search of beta on the fake, and its offers in the answer's order. The second (position 1) is the offer the recorded
 * PrecisePricing answers price.
 */
async function searchOffers(): Promise<{ searchId: string; offers: SearchedOffer[] }> {
  const created = await post("/v1/flight-searches", betaKeys.sk, simple());
  expect(created.status).toBe(201);
  const searchId = (created.body as { id: string }).id;
  const offers = await inBeta((trx) =>
    trx
      .selectFrom("flight_offers")
      .select(["id", "supplier_offer_ref as supplierOfferRef", "selling_total as sellingTotal", "position"])
      .where("search_id", "=", searchId)
      .orderBy("position")
      .execute(),
  );
  expect(decodePkfarePriceReference(offers[1]?.supplierOfferRef)?.solutionId).toBe(
    recordedPricing("success").solutionId,
  );
  return {
    searchId,
    offers: offers.map((offer) => ({
      id: offer.id,
      supplierOfferRef: offer.supplierOfferRef ?? "",
      sellingTotal: String(offer.sellingTotal),
    })),
  };
}

/** The offer the recorded answers price, of a new search. */
async function pricedOfferOfSearch(): Promise<SearchedOffer & { readonly searchId: string }> {
  const { searchId, offers } = await searchOffers();
  const offer = offers[1];
  if (offer === undefined) {
    throw new Error("the search stored no second offer");
  }
  return { ...offer, searchId };
}

/** The stored priced offer `id`'s columns this task writes. */
async function pricedRow(id: string) {
  return await inBeta((trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        "supplier",
        "supply_id",
        "supplier_valid_until",
        "consumed_at",
        "amadeus_request",
        "response",
        "created_at",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

const pricedOfferCount = async (): Promise<number> =>
  (await inBeta((trx) => trx.selectFrom("priced_offers").select("id").execute())).length;

/** The atomic step as OBE-169's order will run it: through tenantTx, as velexis_ota_app. */
const consume = (id: string, now: Date) => inBeta((trx) => repository.consumePriceReference(trx, id, now));

/** No PKFare name, code or payload in an answer's text. */
function expectNoPkfareValue(body: unknown, values: readonly string[] = []): void {
  const text = JSON.stringify(body);
  for (const word of [
    "pkfare",
    "PKFare",
    "PrecisePricing",
    "solutionId",
    "solutionKey",
    "pkfare-stub",
    ...values,
  ]) {
    expect(text, word).not.toContain(word);
  }
  expect(text).not.toMatch(/"[BPS]\d{3}"|\b[BPS]\d{3}\b/);
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201, 409, 422, 502, 503, 504]],
    ["getPricedOffer", [200]],
    ["createCheckout", [201]],
    ["setCheckoutTravelers", [200]],
    ["setCheckoutContacts", [200]],
    ["createCheckoutPayment", [201]],
    ["completeCheckout", [422]],
  ] as const) {
    for (const status of statuses) {
      checker.check(operation, { status, body: {} });
    }
  }
  [db, redis, keys, stripe] = await Promise.all([
    createTestDatabase(),
    useRedis(),
    testKeyProvider(),
    startFakeStripe(),
  ]);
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
  clock = new ManualClock(new Date("2027-01-01T00:00:00Z"));
  fake = await startPkfareFake({ clock });
  api = await createTestApp({
    database: db,
    redis,
    env: {
      PKFARE_BASE_URL_TEST: fake.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
    imports: [limitsModule(), stripeEndpointModule(stripe.endpoint)],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await stripe?.close();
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

const pricingCalls = () => fake.requests().filter((entry) => entry.operation === "PrecisePricing");

describe("priced: flights.price of a PKFare offer [OBE-162 AC1]", () => {
  it("[OBE-162 AC1] stores the priced offer with its source, the validity of its reference and a version 2 snapshot, answered in both scopes with no PKFare value", async () => {
    const offer = await pricedOfferOfSearch();
    fake.clearRequests();
    const before = Date.now();

    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

    expect(res.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", res);
    const body = res.body as {
      id: string;
      searchId: string;
      offerIds: string[];
      priceChange: { changed: boolean };
      price: { total: { amount: string; currency: string } };
      offers: Array<{ id: string; source: string; price: { total: { amount: string } } }>;
      supplyId?: string;
    };
    expect(body).toMatchObject({
      searchId: offer.searchId,
      offerIds: [offer.id],
      priceChange: { changed: false },
      offers: [{ id: offer.id, source: "OTHER" }],
      supplyId: pkfareSupplyId,
    });
    expect(body.price.total.currency).toBe("USD");
    expect(body).not.toHaveProperty("amadeus");
    expect(pricingCalls()).toEqual([
      expect.objectContaining({ path: "/json/precisePricing_V12", outcome: "fixture", scenario: "success" }),
    ]);
    const solution = recordedPricing("success");
    expectNoPkfareValue(res.body, [solution.solutionId, solution.solutionKey, offer.supplierOfferRef]);

    const row = await pricedRow(body.id);
    expect(row).toMatchObject({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      consumed_at: null,
      amadeus_request: null,
    });
    // 30 minutes from the time flights.price asked, before PrecisePricing was sent (no latestTktTime: PKF-131).
    const validUntil = row.supplier_valid_until?.getTime() ?? 0;
    expect(validUntil).toBeGreaterThanOrEqual(before + VALIDITY_MS);
    expect(validUntil).toBeLessThanOrEqual(row.created_at.getTime() + VALIDITY_MS);
    // The answer's allow-list copy beside the version 2 snapshot, which names the stored offer by its reference; since
    // OBE-164 with Penalty's kept texts (`penalty`) beside it.
    const response = row.response as { solution: Record<string, unknown>; velexis: Record<string, unknown> };
    expect(Object.keys(response).sort()).toEqual(["penalty", "solution", "velexis"]);
    expect(response.solution["solutionId"]).toBe(solution.solutionId);
    expect(response.solution).not.toHaveProperty("miniRuleMap");
    expect(response.velexis).toMatchObject({
      version: 2,
      offers: [{ offerId: offer.id, supplierOfferRef: offer.supplierOfferRef }],
    });

    // flights.getPricedOffer reads it back alike, in customer and console scope, with no PKFare value either.
    for (const [key, headers] of [
      [betaKeys.sk, {}],
      [betaKeys.console, CONSOLE],
    ] as const) {
      const read = await get(`/v1/priced-offers/${body.id}`, key, headers);
      expect(read.status).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      expect(read.body).toMatchObject({ id: body.id, offerIds: [offer.id], price: body.price });
      expect(read.body).not.toHaveProperty("amadeus");
      expectNoPkfareValue(read.body, [solution.solutionId, solution.solutionKey]);
    }
  });

  it("[OBE-162 AC1] answers the recorded changed price: 201 with its price change, and 409 PRICE_CHANGED with an expectedTotal, the priced offer stored", async () => {
    const offer = await pricedOfferOfSearch();
    // order-c.json: the same offer priced again at 64.09 USD in the recorded run, where the search said 65.42.
    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" }, { times: 1 });
    const changed = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(changed.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", changed);
    expect(changed.body).toMatchObject({ priceChange: { changed: true } });
    const total = (changed.body as { price: { total: { amount: string; currency: string } } }).price.total;
    expectNoPkfareValue(changed.body, [recordedPricing("order-c").solutionId]);

    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" }, { times: 1 });
    const before = await pricedOfferCount();
    const refused = await post("/v1/priced-offers", betaKeys.sk, {
      offerIds: [offer.id],
      expectedTotal: { amount: offer.sellingTotal, currency: "USD" },
    });
    expect(refused.status).toBe(409);
    expectResponseToMatch("priceFlightOffers", refused);
    const error = (refused.body as { error: { code: string; details: Record<string, unknown> } }).error;
    expect(error.code).toBe("PRICE_CHANGED");
    expect(error.details).toMatchObject({ newPrice: total, pricedOfferId: expect.stringMatching(/^prc_/) });
    // The priced offer is stored before the refusal, with its validity.
    expect(await pricedOfferCount()).toBe(before + 1);
    const row = await pricedRow(String(error.details["pricedOfferId"]));
    expect(row.supplier_valid_until).toBeInstanceOf(Date);
    expectNoPkfareValue(refused.body);
  });
});

describe("sold_out, refused and unavailable: each with its error, nothing stored [OBE-162 AC3]", () => {
  /** A scripted refusal of PrecisePricing by its code (no PrecisePricing refusal is recorded; see the file header). */
  const SCRIPTED: ReadonlyArray<readonly [string, number, string]> = [
    // sold_out
    ["B020", 409, "SOLD_OUT"],
    ["B021", 409, "SOLD_OUT"],
    // refused
    ["P002", 502, "SUPPLIER_ERROR"],
    ["B015", 502, "SUPPLIER_ERROR"],
    // unavailable, by a code of the page and by a code the page does not list
    ["B121", 503, "SUPPLIER_UNAVAILABLE"],
    ["B999", 503, "SUPPLIER_UNAVAILABLE"],
  ];

  it.each(SCRIPTED)(
    "a scripted refusal %s answers %i %s, stores no priced offer and names no PKFare code",
    async (code, status, error) => {
      const offer = await pricedOfferOfSearch();
      fake.clearRequests();
      fake.script("PrecisePricing", { kind: "refusal", code }, { times: 1 });
      const before = await pricedOfferCount();

      const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

      expect(res.status).toBe(status);
      expectResponseToMatch("priceFlightOffers", res);
      expect((res.body as { error: { code: string } }).error.code).toBe(error);
      expectNoPkfareValue(res.body, [code, "scripted"]);
      expect(pricingCalls()).toEqual([expect.objectContaining({ outcome: "refusal", errorCode: code })]);
      expect(await pricedOfferCount()).toBe(before);
    },
  );

  it("an answer held past the client's time-out answers 504 SUPPLIER_TIMEOUT, and a dropped connection 503 SUPPLIER_UNAVAILABLE, nothing stored", async () => {
    const offer = await pricedOfferOfSearch();
    const before = await pricedOfferCount();

    fake.clearRequests();
    // Held on the fake's clock, which the test never moves: the client's time-out ends the call.
    fake.script("PrecisePricing", { kind: "timeout" }, { times: 1 });
    const started = Date.now();
    const late = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(late.status).toBe(504);
    expectResponseToMatch("priceFlightOffers", late);
    expect((late.body as { error: { code: string } }).error.code).toBe("SUPPLIER_TIMEOUT");
    expect(Date.now() - started).toBeGreaterThanOrEqual(PRECISE_PRICING_TIMEOUT_MS - 100);
    expect(pricingCalls()).toEqual([expect.objectContaining({ outcome: "timeout" })]);
    expectNoPkfareValue(late.body);

    fake.clearRequests();
    fake.script("PrecisePricing", { kind: "drop" }, { times: 1 });
    const dropped = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(dropped.status).toBe(503);
    expectResponseToMatch("priceFlightOffers", dropped);
    expect((dropped.body as { error: { code: string } }).error.code).toBe("SUPPLIER_UNAVAILABLE");
    expect(pricingCalls()).toEqual([expect.objectContaining({ outcome: "drop" })]);
    expectNoPkfareValue(dropped.body);

    expect(await pricedOfferCount()).toBe(before);
    // Each call has its row in the call log, as a time-out and a network error.
    const calls = await inBeta((trx) =>
      trx
        .selectFrom("supplier_requests")
        .select(["supplier_operation", "outcome", "operation"])
        .where("supplier_operation", "=", "PrecisePricing")
        .where("outcome", "in", ["timeout", "network_error"])
        .execute(),
    );
    expect(calls.map((call) => call.outcome).sort()).toEqual(["network_error", "timeout"]);
  });

  it("refuses two PKFare offers together with 422 OFFER_COMBINATION_INVALID not_combinable, before any call", async () => {
    const { offers } = await searchOffers();
    fake.clearRequests();
    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offers[0]?.id, offers[1]?.id] });
    expect(res.status).toBe(422);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({
      error: { code: "OFFER_COMBINATION_INVALID", details: { reason: "not_combinable" } },
    });
    expect(pricingCalls()).toEqual([]);
    expectNoPkfareValue(res.body);
  });
});

describe("the single-use price reference [OBE-162 AC4]", () => {
  /** A PKFare priced offer of a new search, and its reference's validity. */
  async function pricedReference(): Promise<{ id: string; validUntil: Date }> {
    const offer = await pricedOfferOfSearch();
    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(res.status).toBe(201);
    const id = (res.body as { id: string }).id;
    const validUntil = (await pricedRow(id)).supplier_valid_until;
    if (validUntil === null) {
      throw new Error("a PKFare priced offer without a validity");
    }
    return { id, validUntil };
  }

  it("[OBE-162 AC4] gives the reference to one of two callers in two transactions, and refuses it consumed", async () => {
    const { id } = await pricedReference();
    const now = new Date();

    const both = await Promise.all([consume(id, now), consume(id, now)]);

    expect([...both].sort()).toEqual([false, true]);
    expect((await pricedRow(id)).consumed_at).toEqual(now);
    // A consumed reference is refused to any later caller.
    expect(await consume(id, new Date(now.getTime() + 1_000))).toBe(false);
    expect((await pricedRow(id)).consumed_at).toEqual(now);
  });

  it("[OBE-162 AC4] refuses an expired reference, and never consumes it", async () => {
    const { id, validUntil } = await pricedReference();

    expect(await consume(id, validUntil)).toBe(false);
    expect(await consume(id, new Date(validUntil.getTime() + 60 * 60_000))).toBe(false);
    expect((await pricedRow(id)).consumed_at).toBeNull();
  });
});

describe("a checkout of a PKFare priced offer without Velexis's contact of the configuration (OBE-169; OBE-162's placeholder before it)", () => {
  it("[OBE-169] answers checkout.complete 424 SUPPLIER_NOT_CONFIGURED from the placement, before the claim: no booking, nothing sent or charged", async () => {
    const offer = await pricedOfferOfSearch();
    const priced = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(priced.status).toBe(201);
    const created = await post("/v1/checkouts", betaKeys.sk, {
      pricedOfferId: (priced.body as { id: string }).id,
    });
    expect(created.status).toBe(201);
    expectResponseToMatch("createCheckout", created);
    const checkoutId = (created.body as { id: string }).id;
    // A traveller with a date of birth, a gender and a passport with its expiry and nationality: complete under
    // OBE-163's requirements too, so the completeness check before the placement passes.
    const traveler = buildTravelerInput({
      documents: [buildPassport({ expiryDate: dateFromToday(5 * 365), nationality: "SE" })],
    });
    expect(traveler).toMatchObject({ dateOfBirth: expect.any(String), gender: expect.any(String) });
    for (const [path, body] of [
      ["travelers", { travelers: [traveler] }],
      ["contacts", { contacts: [buildContactInput()] }],
    ] as const) {
      const res = await request(api.server)
        .put(`/v1/checkouts/${checkoutId}/${path}`)
        .set({ "X-Api-Key": betaKeys.sk })
        .send(body);
      expect(res.status, path).toBe(200);
    }
    const paid = await post(`/v1/checkouts/${checkoutId}/payments`, betaKeys.sk, {
      method: "card",
      termsAccepted: true,
    });
    expect(paid.status).toBe(201);
    const payment = paid.body as { id: string; amount: { amount: string }; providerPaymentId: string | null };
    const providerPaymentId = payment.providerPaymentId ?? "";
    stripe.update(
      providerPaymentId,
      buildStripeConfirmation(Math.round(Number(payment.amount.amount) * 100)),
    );
    const checkoutRow = () =>
      inBeta((trx) =>
        trx
          .selectFrom("checkouts")
          .select(["status", "priced_offer_id", "updated_at"])
          .where("id", "=", checkoutId)
          .executeTakeFirstOrThrow(),
      );
    const paymentRow = () =>
      inBeta((trx) =>
        trx
          .selectFrom("payments")
          .select(["status", "booking_id", "amount_captured"])
          .where("id", "=", payment.id)
          .executeTakeFirstOrThrow(),
      );
    const checkoutBefore = await checkoutRow();
    const paymentBefore = await paymentRow();
    stripe.reset();
    fake.clearRequests();
    const logsBefore = api.sink.records().length;

    const res = await post(`/v1/checkouts/${checkoutId}/complete`, betaKeys.sk, {});

    expect(res.status).toBe(424);
    expectResponseToMatch("completeCheckout", res);
    const error = (res.body as { error: { code: string; details?: unknown } }).error;
    expect([error.code, error.details]).toEqual(["SUPPLIER_NOT_CONFIGURED", undefined]);
    expectNoPkfareValue(res.body);
    // Nothing claimed, sent or charged: no booking, no Stripe or PKFare call, the checkout and the payment unchanged.
    expect(
      await inBeta((trx) =>
        trx.selectFrom("bookings").select("id").where("checkout_id", "=", checkoutId).execute(),
      ),
    ).toEqual([]);
    expect(stripe.requests).toEqual([]);
    expect(stripe.intents.get(providerPaymentId)?.status).toBe("requires_capture");
    expect(fake.requests()).toEqual([]);
    expect(await checkoutRow()).toEqual(checkoutBefore);
    expect(await paymentRow()).toEqual(paymentBefore);
    // The refusal is the PKFare Create order's placement (no contact of the configuration), not the ticketing policy's
    // (the OTA is on issue_after_payment, and the policy's refusal logs bookings.offer_not_bookable).
    expect(
      api.sink
        .records()
        .slice(logsBefore)
        .filter((line) => line["msg"] === "bookings.offer_not_bookable"),
    ).toEqual([]);
  });
});
