// The expected debit and the cost price of a PKFare priced offer, against PostgreSQL 16, Redis 7, the PKFare fake of
// X-058 and the fake Stripe API (OBE-165 steps 2 to 6; multi-supplier plan §4.10, plan key BM6-08; OADR-0020 items 1
// and 2). flights.price of a PKFare offer prices it with PrecisePricing (OBE-162), and the PKFare adapter's price call
// answers beside the confirmed offer what PKFare is expected to debit from Velexis's wallet for it: the order amount
// plus the merchant fee, in the wallet's currency, and the fee on its own. This file pins:
//   - acceptance 1: the priced offer stores the expected debit, its currency and the fee, to the minor unit: for the
//     recorded answer of the search's price (precise-pricing/success.json: 13.8 + 51.62 = 65.42 USD, every fee 0), and
//     for an answer derived here from it with fees above 0 (below); the cost price (`net_total`) equals the debit until
//     OBE-192 adds an adjustment (2026-12-24, FIX-W93-STALE-CODE: OBE-192 has merged, and its adjustment comes from a
//     Velexis price rule only, of which this file writes none, so the cost price still equals the debit);
//   - acceptance 2: the answers of flights.price, flights.getPricedOffer and checkout.get (a checkout opened on the priced
//     offer, then read), each in customer scope (a secret key) and in console scope (`X-Velexis-Scope: console`), are
//     walked (`findInJson`, test/support/json-walk.ts) for the known debit's and fee's two-decimal strings, which are
//     found only at the two allowances of option (A) of the owner's question Q1 of the wave-89 report (the owner's
//     answer of 2026-12-18, "Ask PKFare about fee": option (A) is built while PKFare is asked, the choice open;
//     2026-12-24, FIX-W93-STALE-CODE: the question is Q53 of ota/docs/suppliers/pkfare-facts.md): the
//     debit's value in console scope's cost-price members (`netPrice`: until OBE-192 the cost price equals the debit,
//     and since OBE-192 it still does here, where no Velexis price rule applies (2026-12-24, FIX-W93-STALE-CODE),
//     which acceptance 2 allows: "the only net amount in console scope is the cost price"), and the fee's in the price's
//     supplier fee of the type `form_of_payment` (the PKFare offer reader keeps the merchant fee in the offer's price, as
//     OBE-160 built it and the go for wave 88 accepted). No answer carries the stored debit, its currency or the fee as a
//     member of its own; `consoleScopeLeaks` with `costPriceMembers: ["netPrice"]` finds no other net amount in console
//     scope, and `customerScopeLeaks` none in customer scope;
//   - the refusal before sending: Velexis's account without a wallet currency, or with another one than the offers',
//     answers flights.price `424 SUPPLIER_NOT_CONFIGURED`, sends no PrecisePricing and stores nothing.
//
// The rows are those of pkfare-pricing.int.test.ts (X-075's and OBE-159's builders): Velexis's PKFare account with the
// fake's synthetic partner id, its partner key sealed as the platform seals it and its wallet's currency (PBE-079's
// column) USD, PKFare's global switch on in `test` (PBE-081), and beta's PKFare connection and Stripe connection. Beta
// has a 10 % markup rule beside the default one (0 %), so that the customer's total differs from the debit. The fake is
// reached through `@velexis/testing/pkfare` only, never by its package's name, and runs on a `ManualClock`; the
// account's own host is a loopback port where nothing listens, so nothing leaves the machine.
//
// The derived answer: every recorded fee is 0 (precise-pricing/success.json and order-c.json), so a known fee other than
// 0 comes from one PrecisePricing answer derived here at run time from success.json, its `tktFee`, `platformServiceFee`
// and `merchantFee` set to 1.11, 0.37 and 2.29 and everything else as recorded, handed to the fake with
// `withAddedFixtures` under the scenario `derived-fees` on the recorded path, as pkfare-search.int.test.ts derives
// Shopping answers. Nothing is written under the fake's fixtures. It prices the offer at a changed price: 13.8 + 51.62 +
// 1.11 + 0.37 = 66.90 for the order, + 2.29 = 69.19 USD (`201` with `priceChange`).
import { randomBytes, randomUUID } from "node:crypto";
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
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertSupplierAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { consoleScopeLeaks, customerScopeLeaks, findInJson } from "../../support/json-walk";

const SCHEMA = "tenant_beta";
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;
const CONSOLE = { "X-Velexis-Scope": "console" } as const;
/** The scenario of the answer derived here (see the file header). */
const DERIVED = "derived-fees";
/** The derived answer's fees (see the file header): above 0, and different from each other. */
const DERIVED_FEES = { tktFee: 1.11, platformServiceFee: 0.37, merchantFee: 2.29 } as const;

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** beta's secret key, and its key with the console scopes. */
const betaKeys = { sk: "", console: "" };
let pkfareAccountId: string;

type JsonObject = Record<string, unknown>;

/** The recorded PrecisePricing answer of `scenario`. */
function recordedPricing(scenario: string): RecordedFixture {
  const fixture = loadFixtureSet()
    .fixturesOf("PrecisePricing")
    .find((entry) => entry.scenario === scenario);
  if (fixture === undefined) {
    throw new Error(`the recorded set holds no PrecisePricing answer ${scenario}`);
  }
  return fixture;
}

/** The solution of a PrecisePricing answer's body. */
const solutionOf = (fixture: RecordedFixture): JsonObject =>
  (fixture.body as { data: { solution: JsonObject } }).data.solution;

/** The recorded answer of the search's price with DERIVED_FEES: an answer derived here (see the file header). */
function derivedPricing(): RecordedFixture {
  const recorded = recordedPricing("success");
  const body = structuredClone(recorded.body) as { data: { solution: JsonObject } };
  Object.assign(body.data.solution, DERIVED_FEES);
  return {
    ...recorded,
    file: `derived/${DERIVED}.json (derived at run time from ${recorded.file})`,
    scenario: DERIVED,
    entry: null,
    body,
  } satisfies RecordedFixture;
}

/**
 * The expected debit of a solution as the test computes it from the file, apart from the adapter: one adult (both
 * answers count one), fare plus tax plus `tktFee`, plus `platformServiceFee`, plus `merchantFee`; in cents.
 */
function debitOfFile(solution: JsonObject): { amount: string; fee: string } {
  expect([solution["adults"], solution["children"], solution["infants"]]).toEqual([1, 0, 0]);
  const cents = (member: string): number => Math.round(Number(solution[member]) * 100);
  const total =
    cents("adtFare") + cents("adtTax") + cents("tktFee") + cents("platformServiceFee") + cents("merchantFee");
  return { amount: (total / 100).toFixed(2), fee: (cents("merchantFee") / 100).toFixed(2) };
}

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
 * Every platform row of the file: Velexis's PKFare account (its wallet's currency USD), PKFare's switch on in `test`,
 * beta, its PKFare connection, its Stripe connection on Velexis's account and its keys.
 */
async function writePlatformRows(): Promise<void> {
  pkfareAccountId = newId("sac");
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

/** Sets the wallet's currency of Velexis's PKFare account; the platform cache is emptied before each test. */
async function setWalletCurrency(currency: string | null): Promise<void> {
  await migrator
    .updateTable("platform.supplier_accounts")
    .set({ wallet_currency: currency })
    .where("id", "=", pkfareAccountId)
    .execute();
  await redis.client.flushdb();
}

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

/** The offer of a new search that the recorded PrecisePricing answers price (position 1), and its stored net. */
async function searchedOffer(): Promise<{ id: string; netTotal: string }> {
  const created = await post("/v1/flight-searches", betaKeys.sk, simple());
  expect(created.status).toBe(201);
  const searchId = (created.body as { id: string }).id;
  const offers = await inBeta((trx) =>
    trx
      .selectFrom("flight_offers")
      .select(["id", sql<string>`net_total::text`.as("netTotal")])
      .where("search_id", "=", searchId)
      .orderBy("position")
      .execute(),
  );
  const offer = offers[1];
  if (offer === undefined) {
    throw new Error("the search stored no second offer");
  }
  return offer;
}

/** The stored priced offer's amounts: the cost price, the expected debit, its currency and the fee. */
async function storedAmounts(id: string) {
  return await inBeta((trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        sql<string>`net_total::text`.as("net_total"),
        sql<string>`selling_total::text`.as("selling_total"),
        sql<string | null>`expected_debit_amount::text`.as("expected_debit_amount"),
        "expected_debit_currency",
        sql<string | null>`supplier_fee_amount::text`.as("supplier_fee_amount"),
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

const pricedOfferCount = async (): Promise<number> =>
  (await inBeta((trx) => trx.selectFrom("priced_offers").select("id").execute())).length;

const pricingCalls = () => fake.requests().filter((entry) => entry.operation === "PrecisePricing");

/** The value at an RFC 6901 pointer of `body`. */
function at(body: unknown, pointer: string): unknown {
  return pointer
    .split("/")
    .slice(1)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce<unknown>(
      (value, part) =>
        typeof value === "object" && value !== null ? (value as JsonObject)[part] : undefined,
      body,
    );
}

/**
 * Allowance 1 of option (A) (see the file header): the debit's value in console scope, under a cost-price member
 * (`netPrice` of the priced offer and of its offers): the OTA's cost price, which equals the debit here: no Velexis
 * price rule (OBE-192) applies in this file.
 */
const isCostPrice = (pointer: string): boolean => pointer.split("/").includes("netPrice");

/**
 * Allowance 2 of option (A) (see the file header): the fee's value as the amount of a supplier fee of the type
 * `form_of_payment` in a price's breakdown (`/price/breakdown/fees/<n>/amount/amount` of a priced offer and of its
 * offers, `/totals/breakdown/fees/<n>/amount/amount` of a checkout): the merchant fee in the offer's price.
 */
function isPaymentFee(body: unknown, pointer: string): boolean {
  const match = /^(.*\/breakdown\/fees\/\d+)\/amount\/amount$/.exec(pointer);
  return (
    match !== null && (at(body, match[1] ?? "") as { type?: unknown } | undefined)?.type === "form_of_payment"
  );
}

/** The members of `body` named after the debit or the supplier's fee (none: no answer carries them as a member). */
const debitMembers = (body: unknown): string[] =>
  findInJson(body, (entry) => typeof entry.key === "string" && /debit|supplier_?fee/i.test(entry.key));

/** Where a string value equal to `value` is in `body`. */
const pointersOf = (body: unknown, value: string): string[] =>
  findInJson(body, (entry) => entry.value === value);

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201, 424]],
    ["getPricedOffer", [200]],
    ["createCheckout", [201]],
    ["getCheckout", [200]],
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
    // A markup above 0 %: with the default rule alone the customer's total would equal the debit.
    await trx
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
      .execute();
  });
  const clock = new ManualClock(new Date("2027-01-01T00:00:00Z"));
  fake = await startPkfareFake({ clock, fixtures: withAddedFixtures(loadFixtureSet(), [derivedPricing()]) });
  api = await createTestApp({
    database: db,
    redis,
    env: {
      PKFARE_BASE_URL_TEST: fake.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
    imports: [stripeEndpointModule(stripe.endpoint)],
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

describe("the expected debit stored on a PKFare priced offer [OBE-165 AC1]", () => {
  it("[OBE-165 AC1] stores the recorded answer's debit, 65.42 USD with a fee of 0.00, the order amount plus the fee to the minor unit", async () => {
    const offer = await searchedOffer();
    const expected = debitOfFile(solutionOf(recordedPricing("success")));
    expect(expected).toEqual({ amount: "65.42", fee: "0.00" });

    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

    expect(res.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", res);
    expect(pricingCalls()).toEqual([expect.objectContaining({ outcome: "fixture", scenario: "success" })]);
    const stored = await storedAmounts((res.body as { id: string }).id);
    expect(stored).toMatchObject({
      expected_debit_amount: expected.amount,
      expected_debit_currency: "USD",
      supplier_fee_amount: expected.fee,
      // The cost price, which the markup engine took as net, equals the debit: no Velexis price rule (OBE-192) applies.
      net_total: expected.amount,
    });
    expect(stored.selling_total).not.toBe(expected.amount);
  });

  it("[OBE-165 AC1] stores a derived answer's debit with its fees: 69.19 USD with a fee of 2.29", async () => {
    const offer = await searchedOffer();
    const expected = debitOfFile(solutionOf(derivedPricing()));
    expect(expected).toEqual({ amount: "69.19", fee: "2.29" });
    fake.script("PrecisePricing", { kind: "fixture", scenario: DERIVED });

    const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

    expect(res.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({ priceChange: { changed: true } });
    expect(pricingCalls()).toEqual([expect.objectContaining({ outcome: "fixture", scenario: DERIVED })]);
    expect(await storedAmounts((res.body as { id: string }).id)).toMatchObject({
      expected_debit_amount: expected.amount,
      expected_debit_currency: "USD",
      supplier_fee_amount: expected.fee,
      net_total: expected.amount,
    });
  });
});

describe("the expected debit in no answer of either scope [OBE-165 AC2]", () => {
  /** flights.price, flights.getPricedOffer and checkout.get of one PKFare priced offer in both scopes, with its debit. */
  async function answersOf(scenario: string) {
    const offer = await searchedOffer();
    if (scenario !== "success") {
      fake.script("PrecisePricing", { kind: "fixture", scenario });
    }
    const priced = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });
    expect(priced.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", priced);
    const consolePriced = await post(
      "/v1/priced-offers",
      betaKeys.console,
      { offerIds: [offer.id] },
      CONSOLE,
    );
    expect(consolePriced.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", consolePriced);
    const id = (priced.body as { id: string }).id;
    const created = await post("/v1/checkouts", betaKeys.sk, { pricedOfferId: id });
    expect(created.status).toBe(201);
    expectResponseToMatch("createCheckout", created);
    const checkoutId = (created.body as { id: string }).id;
    const answers: Array<{ name: string; scope: "customer" | "console"; body: unknown }> = [
      { name: "flights.price", scope: "customer", body: priced.body },
      { name: "flights.price", scope: "console", body: consolePriced.body },
    ];
    for (const [scope, key, headers] of [
      ["customer", betaKeys.sk, {}],
      ["console", betaKeys.console, CONSOLE],
    ] as const) {
      const read = await get(`/v1/priced-offers/${id}`, key, headers);
      expect(read.status, scope).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      answers.push({ name: "flights.getPricedOffer", scope, body: read.body });
      const checkout = await get(`/v1/checkouts/${checkoutId}`, key, headers);
      expect(checkout.status, scope).toBe(200);
      expectResponseToMatch("getCheckout", checkout);
      answers.push({ name: "checkout.get", scope, body: checkout.body });
    }
    const stored = await storedAmounts(id);
    return { answers, stored, searchNet: offer.netTotal };
  }

  /** The supplier words of the walks: the supplier's name and the answer's references, never in an answer. */
  const supplierWordsOf = (scenario: string): string[] => {
    const solution = solutionOf(scenario === DERIVED ? derivedPricing() : recordedPricing(scenario));
    return ["pkfare", String(solution["solutionId"]), String(solution["solutionKey"])];
  };

  it("[OBE-165 AC2] finds the known debit and fee of a derived answer only at the two named allowances, and no other net amount", async () => {
    const { answers, stored, searchNet } = await answersOf(DERIVED);
    const debit = stored.expected_debit_amount ?? "";
    const fee = stored.supplier_fee_amount ?? "";
    expect([debit, fee, stored.expected_debit_currency]).toEqual(["69.19", "2.29", "USD"]);
    // First: the two values equal no other amount the three answers could hold for another reason (the recorded fare
    // and tax, the derived ticketing and platform fees, their sum with the fee, the order amount, the search's net and
    // the customer's total), so a value found below is the debit or the fee.
    const others = ["13.80", "51.62", "1.11", "0.37", "3.77", "66.90", searchNet, stored.selling_total];
    expect(others).not.toContain(debit);
    expect(others).not.toContain(fee);

    let costPrices = 0;
    let paymentFees = 0;
    for (const { name, scope, body } of answers) {
      const label = `${name} (${scope})`;
      // The debit: in console scope only, and only as the cost price (allowance 1).
      const debitAt = pointersOf(body, debit);
      expect(
        debitAt.filter((pointer) => scope !== "console" || !isCostPrice(pointer)),
        label,
      ).toEqual([]);
      costPrices += debitAt.length;
      // The fee: only as the price's form-of-payment fee (allowance 2), in either scope.
      const feeAt = pointersOf(body, fee);
      expect(
        feeAt.filter((pointer) => !isPaymentFee(body, pointer)),
        label,
      ).toEqual([]);
      paymentFees += feeAt.length;
      // No member of its own: no member of the answer is named after the debit or the supplier's fee.
      expect(debitMembers(body), label).toEqual([]);
      // The leak walks of each scope (net amounts: the debit and the search's stored net).
      if (scope === "console") {
        expect(
          consoleScopeLeaks(body, {
            supplierWords: supplierWordsOf(DERIVED),
            netAmounts: [debit, searchNet],
            costPriceMembers: ["netPrice"],
          }),
          label,
        ).toEqual([]);
      } else {
        expect(
          customerScopeLeaks(body, {
            netAmounts: [debit, searchNet],
            velexis: { supplierWords: supplierWordsOf(DERIVED) },
          }),
          label,
        ).toEqual([]);
      }
    }
    // Both allowances are where option (A) says: the cost price in console scope, the fee in the price's breakdown.
    expect(costPrices).toBeGreaterThan(0);
    expect(paymentFees).toBeGreaterThan(0);
  });

  it("[OBE-165 AC2] finds the recorded answer's debit only as the cost price in console scope", async () => {
    const { answers, stored, searchNet } = await answersOf("success");
    const debit = stored.expected_debit_amount ?? "";
    expect([debit, stored.supplier_fee_amount]).toEqual(["65.42", "0.00"]);
    let costPrices = 0;
    for (const { name, scope, body } of answers) {
      const label = `${name} (${scope})`;
      const debitAt = pointersOf(body, debit);
      expect(
        debitAt.filter((pointer) => scope !== "console" || !isCostPrice(pointer)),
        label,
      ).toEqual([]);
      costPrices += debitAt.length;
      expect(debitMembers(body), label).toEqual([]);
      if (scope === "console") {
        expect(
          consoleScopeLeaks(body, {
            supplierWords: supplierWordsOf("success"),
            netAmounts: [debit, searchNet],
            costPriceMembers: ["netPrice"],
          }),
          label,
        ).toEqual([]);
      } else {
        expect(
          customerScopeLeaks(body, {
            netAmounts: [debit, searchNet],
            velexis: { supplierWords: supplierWordsOf("success") },
          }),
          label,
        ).toEqual([]);
      }
    }
    expect(costPrices).toBeGreaterThan(0);
  });
});

describe("the wallet's currency: nothing converted, nothing sent without it [OBE-165]", () => {
  it("[OBE-165] answers flights.price 424 SUPPLIER_NOT_CONFIGURED, sends no PrecisePricing and stores nothing, when the account has no wallet currency or another one", async () => {
    const offer = await searchedOffer();
    try {
      for (const currency of [null, "EUR"]) {
        await setWalletCurrency(currency);
        fake.clearRequests();
        const before = await pricedOfferCount();

        const res = await post("/v1/priced-offers", betaKeys.sk, { offerIds: [offer.id] });

        expect(res.status, String(currency)).toBe(424);
        expectResponseToMatch("priceFlightOffers", res);
        expect((res.body as { error: { code: string } }).error.code).toBe("SUPPLIER_NOT_CONFIGURED");
        expect(JSON.stringify(res.body).toLowerCase()).not.toContain("pkfare");
        expect(pricingCalls()).toEqual([]);
        expect(await pricedOfferCount()).toBe(before);
      }
    } finally {
      await setWalletCurrency("USD");
    }
  });
});
