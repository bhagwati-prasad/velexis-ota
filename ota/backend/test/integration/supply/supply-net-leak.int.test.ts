// Velexis's price rules applied for a Velexis source, against PostgreSQL 16, Redis 7, the Amadeus stub, the PKFare fake
// of X-058 and the fake Stripe API (OBE-192 steps 1 to 5; multi-supplier plan §3, A15 and A20, §4.3 and §4.7, plan key
// E8-06; ADR-0030 items 13 and 20; OADR-0019 item 13 in its Velexis part). A Velexis rule with the effect "adjust the
// price" turns the supplier's net price of an offer of a Velexis source into the OTA's cost price (cost price = net
// price + adjustment), which the offer and the priced offer store as `net_total` with the adjustment as its own amount
// (tenant migration 0017), and which the markup engine takes as net. This file pins:
//   - acceptance 1 (step 5): the answers of flights.search, flights.listResults, flights.getOffer, flights.upsell,
//     flights.price, flights.getPricedOffer, checkout.create and checkout.get, each in customer scope (a secret key) and
//     in console scope (`X-Velexis-Scope: console`; checkout.create in customer scope only, as the storefront opens a
//     checkout, which both scopes then read), are walked (test/support/json-walk.ts) for the supplier's net prices of the adjusted offers, the
//     adjustments and the rules' ids and contents: none is found, in either scope; console scope's `netPrice` is the
//     cost price; and each answered price adds up (`base + taxes + fees + additionalServices = total`, and a traveller's
//     `base + taxes + fees = total`), so no part of it is the supplier's own while the total is the cost price. The
//     tenants keep the default markup rule only (0 %, provisioning/seeds/markup-rules.seed.ts), so a selling amount
//     equals the cost price and a supplier's net left in a traveller's or the per-adult price would be found;
//   - acceptance 2: the adjustment is stored as its own amount on the offer and on the priced offer, the cost price is
//     the net price plus the adjustment to the minor unit, the stored supplier payload stays the supplier's, and the
//     expected debit of a PKFare priced offer does not change: it stays the supplier's amount (OBE-165), while
//     `net_total` is that amount plus the adjustment;
//   - acceptance 3: a priced offer pins the id and version of each rule applied; a later change of the rule changes
//     neither its stored amounts and pins nor its answers, and a new pricing takes the rule's new version;
//   - acceptance 4: an offer that flights.upsell stores for a Velexis source carries the adjustment as a search result
//     does (offer-upsell.int.test.ts, which writes no rule, passes unchanged);
//   - the rule order of the block's note of 2026-11-25 (accepted with the go for wave 90 by the lead's reading): price
//     rules do not stack, the first matching rule by priority, then rule id, applies: alpha has a second matching rule
//     of a lower priority, which never adds to the first.
//
// Two tenants, each on a Velexis source: alpha on Velexis's test Amadeus account (the Amadeus stub), with a rule that
// adjusts the fares of the carrier IB by a percentage, and beta on Velexis's PKFare account (the PKFare fake, the
// wallet's currency USD as pkfare-expected-debit.int.test.ts seeds it: without it the price is refused with OBE-165's
// `424 SUPPLIER_NOT_CONFIGURED`), with a rule that adjusts every fare of its source by a fixed amount in USD. The platform
// rows are written through X-075's builders (`insertAmadeusAccountRow`, `setAmadeusConnection`,
// `insertSupplierAccountRow`, `insertSupplierConnectionRow`; the lead's ruling S18), and the rules, which have no
// builder, inline as velexis_migrator, as PBE-089's service writes them and X-075's grep allows (the `insertRule` of
// velexis-rules-read.int.test.ts). The fake is reached through `@velexis/testing/pkfare` only and runs on a
// `ManualClock`; the accounts' own hosts are loopback addresses (the Amadeus stub's, and a port where nothing listens for
// PKFare), so nothing leaves the machine. Redis is emptied before each test, so no single flight or cached rule list
// answers it.
//
// Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it:
// the two tenants and their rules (a percentage marker on IB for alpha with a second matching rule of a lower priority,
// a fixed amount in USD for beta), the operations walked, the price sums checked, and the rule changed by a new version
// written as PBE-089's service writes one.
// 2026-12-21: accepted with the owner's go for wave 91.
//
// 2026-12-19 (the review of OBE-192): the walk also reads, in both scopes, flights.getSearch and the results' full view
// (`view=full`, with the travellers' breakdown) for both tenants and flights.getOffer for beta, and in console scope the
// two loads of alpha's priced offer (flights.getAncillaries and flights.getFareRules), the console's offer operations
// that console-leak-walk.int.test.ts reads; and acceptance 3's priced offer is checked to keep its stored pricing
// snapshot at version 2 without the adjustment or the rule (ruling (a)).
import { randomBytes, randomUUID } from "node:crypto";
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
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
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
import { Money } from "../../../src/pricing/pricing.types";
import { readStoredOffer } from "../../../src/supply/readers";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import {
  insertAmadeusAccountRow,
  insertSupplierAccountRow,
  insertSupplierConnectionRow,
} from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { consoleScopeLeaks, customerScopeLeaks, findInJson, walkJson } from "../../support/json-walk";

const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;
const CONSOLE = { "X-Velexis-Scope": "console" } as const;

/** Alpha's rule on IB: a percentage that is a marker no answer may hold (987.6543 % is velexis-rules-read's). */
const ALPHA_PERCENTAGE = "11.1111";
/** Alpha's second matching rule, of a lower priority: never applied, as price rules do not stack. */
const ALPHA_SECOND_PERCENTAGE = "33.3333";
/** Alpha's rule after its change (version 2): acceptance 3. */
const ALPHA_CHANGED_PERCENTAGE = "22.2222";
/** Beta's rule: a fixed amount in the wallet's currency. */
const BETA_AMOUNT = "7.77";

/** The supplier's net totals of the stub's IB fares (the search's offer 2 and the upsell's three brands). */
const IB_NETS = Object.freeze({ search: "98.47", BASIC: "98.47", CLASSIC: "126.47", FLEXIBLE: "189.47" });

/** Buckets large enough for the searches and prices of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class SupplyNetLeakLimitsModule {}
  return {
    module: SupplyNetLeakLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

/**
 * The last ticketing day of the offers the tests price, 60 days ahead: the stub echoes the posted offers, whose fixture
 * date would bound a priced offer's expiry (as in rules-carriers.int.test.ts).
 */
const LAST_TICKETING_DATE = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let fake: PkfareFake;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;

interface Tenant {
  readonly id: string;
  readonly schema: "tenant_alpha" | "tenant_beta";
  readonly sk: string;
  /** Its key with the console scopes. */
  readonly console: string;
  readonly sourceId: string;
  /** The words of the supplier no answer may hold (its name, an office). */
  readonly supplierWords: readonly string[];
}
let alpha: Tenant;
let beta: Tenant;
/** The rules of the file by name. */
const rules = { alpha: "", alphaSecond: "", beta: "" };

type JsonObject = Record<string, unknown>;
type Response = request.Response;

const publish = (event: InvalidationEvent): Promise<unknown> =>
  redis.client.publish(INVALIDATION_CHANNEL, JSON.stringify(event));

/** Writes a rule at version 1 as velexis_migrator, as PBE-089's service writes it (velexis-rules-read's insertRule). */
async function insertRule(rule: {
  readonly conditions: unknown;
  readonly effect: unknown;
  readonly priority: number;
  readonly tenants: readonly string[];
  readonly sources: readonly string[];
}): Promise<string> {
  const id = newId("rul");
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants) VALUES (${id}, 'test', 'on', 1, 'post-action', ${JSON.stringify(rule.conditions)}::jsonb,
    ${JSON.stringify(rule.effect)}::jsonb, ${rule.priority}, false)`.execute(migrator);
  await writeVersion(id, 1, rule);
  return id;
}

/** The version row of a rule, with its tenants and sources (PBE-089's tables, in their foreign-key order). */
async function writeVersion(
  id: string,
  version: number,
  rule: {
    readonly conditions: unknown;
    readonly effect: unknown;
    readonly priority: number;
    readonly tenants: readonly string[];
    readonly sources: readonly string[];
  },
): Promise<void> {
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, reason) VALUES (${id}, ${version}, 'post-action', ${JSON.stringify(rule.conditions)}::jsonb,
    ${JSON.stringify(rule.effect)}::jsonb, ${rule.priority}, false, 'Written by the test')`.execute(migrator);
  for (const tenantId of rule.tenants) {
    await sql`INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id)
      VALUES (${id}, ${version}, ${tenantId})`.execute(migrator);
  }
  for (const sourceId of rule.sources) {
    await sql`INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id)
      VALUES (${id}, ${version}, 'condition', ${sourceId})`.execute(migrator);
  }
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

/** A tenant with its Stripe connection on Velexis's account. */
async function insertTenant(key: "alpha" | "beta", name: string): Promise<string> {
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key, name, status: "active", plan_code: "early_access" })
    .execute();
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
      statement_descriptor_suffix: name.toUpperCase().slice(0, 22),
    })
    .execute();
  return tenantId;
}

/** Alpha on Velexis's test Amadeus account, the stub's host. */
async function writeAlpha(clientId: string, secret: string): Promise<Tenant> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: stub.url,
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  const tenantId = await insertTenant("alpha", "Alpha Travel");
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  const connectionId = await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
  const { supply_source_id: sourceId } = await migrator
    .selectFrom("platform.supplier_connections")
    .select("supply_source_id")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  if (sourceId === null) {
    throw new Error("the builder wrote no supply source");
  }
  return {
    id: tenantId,
    schema: "tenant_alpha",
    sk: await issueKey(tenantId),
    console: await issueKey(tenantId, ["console:automation", "queues:read"]),
    sourceId,
    supplierWords: ["amadeus", office, new URL(stub.url).host],
  };
}

/** Beta on Velexis's PKFare account (its wallet's currency USD), PKFare's switch on in `test`. */
async function writeBeta(): Promise<Tenant> {
  const accountId = newId("sac");
  const sealedKey = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${accountId}`,
    keys,
  });
  const pkfare = await insertSupplierAccountRow(migrator, {
    id: accountId,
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
  const tenantId = await insertTenant("beta", "Beta Trips");
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: pkfare.sourceId,
    status: "active",
  });
  return {
    id: tenantId,
    schema: "tenant_beta",
    sk: await issueKey(tenantId),
    console: await issueKey(tenantId, ["console:automation", "queues:read"]),
    sourceId: pkfare.sourceId,
    supplierWords: ["pkfare"],
  };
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

/** Work in a tenant's schema as the application does it: through tenantTx, as velexis_ota_app. */
const inSchema = <T>(tenant: Tenant, work: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, tenant.schema, work);

/** `net` adjusted by `percentage`: the adjustment half-up to the cent and the cost price (OADR-0005 point 5). */
function adjusted(net: string, percentage: string): { adjustment: string; cost: string } {
  const adjustment = new Money(net).times(percentage).dividedBy(100).toDecimalPlaces(2, Money.ROUND_HALF_UP);
  return { adjustment: adjustment.toFixed(2), cost: new Money(net).plus(adjustment).toFixed(2) };
}

/** The search days of the file, one per search, so no two searches share a single flight. */
let day = 0;
const nextDay = (): string => {
  day += 1;
  return new Date(Date.UTC(2027, 2, 1) + day * 86_400_000).toISOString().slice(0, 10);
};

/** Alpha's search Madrid → Orly for one adult (the stub's five offers, offer 2 Iberia's). */
async function alphaSearch(
  key = alpha.sk,
  headers: Readonly<Record<string, string>> = {},
  more: Readonly<Record<string, unknown>> = {},
): Promise<Response> {
  const res = await post(
    "/v1/flight-searches",
    key,
    {
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: nextDay(),
      adults: 1,
      ...more,
    },
    headers,
  );
  expect(res.status, JSON.stringify(res.body).slice(0, 400)).toBe(201);
  expectResponseToMatch("createFlightSearch", res);
  return res;
}

/**
 * The stored offers of a search or an upsell: id, Amadeus offer id, net total, adjustment, and the `grandTotal` of the
 * stored payload as its supplier's reader reads it (the supplier's own net, since the payload stays the supplier's).
 */
async function storedOffers(tenant: Tenant, where: { searchId?: string; upsellId?: string }) {
  const rows = await inSchema(tenant, (trx) => {
    let query = trx
      .selectFrom("flight_offers")
      .select([
        "id",
        "supplier",
        "payload",
        "amadeus_offer_id as amadeusOfferId",
        "position",
        sql<string>`net_total::text`.as("netTotal"),
        sql<string>`selling_total::text`.as("sellingTotal"),
        sql<string | null>`price_adjustment::text`.as("priceAdjustment"),
      ]);
    if (where.searchId !== undefined) {
      query = query.where("search_id", "=", where.searchId).where("origin", "=", "search");
    }
    if (where.upsellId !== undefined) {
      query = query.where("upsell_id", "=", where.upsellId);
    }
    return query.orderBy("position").orderBy("id").execute();
  });
  return rows.map(({ supplier, payload, ...row }) => {
    const grandTotal = readStoredOffer({ supplier, payload })?.price.grandTotal;
    if (grandTotal === undefined) {
      throw new Error(`the stored payload of ${row.id} is not readable`);
    }
    return { ...row, payloadGrandTotal: grandTotal };
  });
}

/** Lets the stored offers of a search be priced for 60 days (the stub echoes them; see LAST_TICKETING_DATE). */
async function extendTicketing(tenant: Tenant, searchId: string): Promise<void> {
  await inSchema(tenant, (trx) =>
    trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", searchId)
      .execute(),
  );
}

/** A stored priced offer's amounts, adjustment, pins and expected debit. */
async function storedPriced(tenant: Tenant, id: string) {
  return await inSchema(tenant, (trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        sql<string>`net_total::text`.as("netTotal"),
        sql<string>`selling_total::text`.as("sellingTotal"),
        sql<string | null>`price_adjustment::text`.as("priceAdjustment"),
        "price_rule_versions as priceRuleVersions",
        sql<string | null>`expected_debit_amount::text`.as("expectedDebit"),
        "price_changed as priceChanged",
        sql<string>`response->'data'->'flightOffers'->0->'price'->>'grandTotal'`.as("responseGrandTotal"),
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

/** A stored priced offer's pricing snapshot (`response.velexis`), as stored. */
async function storedSnapshot(tenant: Tenant, id: string): Promise<unknown> {
  const row = await inSchema(tenant, (trx) =>
    trx
      .selectFrom("priced_offers")
      .select(sql<unknown>`response->'velexis'`.as("snapshot"))
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
  return row.snapshot;
}

/**
 * Every answered price that does not add up, by its pointer: a SellingPrice (`base + taxes + fees +
 * additionalServices = total`) and a traveller's price (`base + taxes + fees = total`); an object without these four
 * Money members is not a price.
 */
function unbalancedPrices(body: unknown): string[] {
  const amountOf = (value: unknown): string | undefined => {
    const amount = typeof value === "object" && value !== null ? (value as JsonObject)["amount"] : undefined;
    return typeof amount === "string" ? amount : undefined;
  };
  const found: string[] = [];
  walkJson(body, ({ pointer, value }) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return;
    }
    const price = value as JsonObject;
    const [total, base, taxes, fees] = ["total", "base", "taxes", "fees"].map((name) =>
      amountOf(price[name]),
    );
    if (total === undefined || base === undefined || taxes === undefined || fees === undefined) {
      return;
    }
    const extras = amountOf(price["additionalServices"]) ?? "0";
    if (!new Money(base).plus(taxes).plus(fees).plus(extras).equals(total)) {
      found.push(pointer);
    }
  });
  return found;
}

/** Where a string value equal to one of `values` is, or one that holds one of `words`. */
function forbiddenIn(body: unknown, values: readonly string[], words: readonly string[]): string[] {
  return findInJson(
    body,
    ({ value }) =>
      typeof value === "string" && (values.includes(value) || words.some((word) => value.includes(word))),
  );
}

/** One answer of the walk. */
interface Walked {
  readonly name: string;
  readonly scope: "customer" | "console";
  readonly res: Response;
}

/**
 * Walks `answers` (step 5): no supplier net price or adjustment (`values`), no rule id or content (`words`), no leak of
 * its scope, and every price adds up.
 */
function walk(
  answers: readonly Walked[],
  tenant: Tenant,
  values: readonly string[],
  words: readonly string[],
) {
  for (const { name, scope, res } of answers) {
    const label = `${name} (${scope})`;
    expect(forbiddenIn(res.body, values, words), label).toEqual([]);
    expect(JSON.stringify(res.headers), label).not.toContain("rul_");
    expect(unbalancedPrices(res.body), label).toEqual([]);
    if (scope === "console") {
      // No cost-price member is allowed a supplier's net here: for an adjusted offer `netPrice` is the cost price.
      expect(
        consoleScopeLeaks(res.body, { supplierWords: tenant.supplierWords, netAmounts: values }),
        label,
      ).toEqual([]);
    } else {
      expect(
        customerScopeLeaks(res.body, {
          netAmounts: values,
          velexis: { supplierWords: tenant.supplierWords },
        }),
        label,
      ).toEqual([]);
    }
  }
}

/** The contents of the rules that no answer may hold, and the rules' id prefix. */
const ruleWords = (): string[] => [
  "rul_",
  ...Object.values(rules),
  ALPHA_PERCENTAGE,
  ALPHA_SECOND_PERCENTAGE,
  ALPHA_CHANGED_PERCENTAGE,
  "adjust_price",
];

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["getFlightSearch", [200]],
    ["listFlightSearchResults", [200]],
    ["getFlightOffer", [200]],
    ["getPricedOfferAncillaries", [200]],
    ["getPricedOfferFareRules", [200]],
    ["upsellFlightOffer", [200]],
    ["priceFlightOffers", [201]],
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
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
  alpha = await writeAlpha(clientId, secret);
  beta = await writeBeta();
  rules.alpha = await insertRule({
    conditions: { carriers: ["IB"] },
    effect: { adjust_price: { percentage: ALPHA_PERCENTAGE } },
    priority: 10,
    tenants: [alpha.id],
    sources: [alpha.sourceId],
  });
  rules.alphaSecond = await insertRule({
    conditions: { carriers: ["IB"] },
    effect: { adjust_price: { percentage: ALPHA_SECOND_PERCENTAGE } },
    priority: 20,
    tenants: [alpha.id],
    sources: [alpha.sourceId],
  });
  rules.beta = await insertRule({
    conditions: {},
    effect: { adjust_price: { amount: BETA_AMOUNT, currency: "USD" } },
    priority: 10,
    tenants: [beta.id],
    sources: [beta.sourceId],
  });
  await inSchema(alpha, async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  await inSchema(beta, async (trx) => {
    await seedStorefrontSettings(trx, { name: "Beta Trips", defaultCurrency: "USD", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  fake = await startPkfareFake({ clock: new ManualClock(new Date("2027-01-01T00:00:00Z")) });
  api = await createTestApp({
    database: db,
    redis,
    env: {
      AMADEUS_BASE_URL_TEST: stub.url,
      PKFARE_BASE_URL_TEST: fake.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
    imports: [amadeusLimitsModule(), stripeEndpointModule(stripe.endpoint)],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await stub?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key and no cached platform row or rule list from the test before.
  await redis.client.flushdb();
  stub.setDefaultScenario("success");
  stub.clearRequests();
  fake.clearScripts();
  fake.clearRequests();
});

describe("alpha: a price rule on IB for Velexis's Amadeus source", () => {
  const ib = adjusted(IB_NETS.search, ALPHA_PERCENTAGE);

  it("[OBE-192 AC2] a search stores the IB offer at the cost price with the adjustment as its own amount and the supplier's payload; the other offers as before", async () => {
    // 11.1111 % of 98.47 is 10.9411... → 10.94: the cost price 109.41.
    expect(ib).toEqual({ adjustment: "10.94", cost: "109.41" });
    const searched = await alphaSearch();
    const stored = await storedOffers(alpha, { searchId: (searched.body as { id: string }).id });

    expect(
      stored.map((row) => [row.amadeusOfferId, row.netTotal, row.priceAdjustment, row.payloadGrandTotal]),
    ).toEqual([
      ["1", "92.15", null, "92.15"],
      ["2", ib.cost, ib.adjustment, IB_NETS.search],
      ["3", "109.32", null, "109.32"],
      ["4", "131.86", null, "131.86"],
      ["5", "558.94", null, "558.94"],
    ]);
    // Cost price = net price + adjustment, to the minor unit; the default 0 % markup sells at the cost price. The
    // second rule (33.3333 %, priority 20) adds nothing: no stacking.
    const row = stored[1];
    expect(new Money(IB_NETS.search).plus(row?.priceAdjustment ?? "0").toFixed(2)).toBe(row?.netTotal);
    expect(row?.sellingTotal).toBe(ib.cost);
  });

  it("[OBE-192 AC1] a SIMPLE maxPrice compares the selling price per traveller with the adjustment, as the answer shows it", async () => {
    // The supplier's 98.47 is below 105, the answered 109.41 above it: the IB offer is left out; below 110 it stays.
    for (const [maxPrice, kept] of [
      [105, ["1"]],
      [110, ["1", "2", "3"]],
    ] as const) {
      const searched = await alphaSearch(alpha.sk, {}, { maxPrice });
      const stored = await storedOffers(alpha, { searchId: (searched.body as { id: string }).id });
      expect(
        stored.map((row) => row.amadeusOfferId),
        String(maxPrice),
      ).toEqual(kept);
    }
  });

  it("[OBE-192 AC1] [OBE-192 AC4] no answer of search, results, offer, upsell, price, priced offer and checkout, in either scope, holds a supplier's net price of an adjusted offer, an adjustment or a rule; console netPrice is the cost price; every price adds up", async () => {
    const answers: Walked[] = [];
    let checkoutId = "";
    const upsold: Array<{ amadeusOfferId: string | null; netTotal: string; priceAdjustment: string | null }> =
      [];
    for (const [scope, key, headers] of [
      ["customer", alpha.sk, {}],
      ["console", alpha.console, CONSOLE],
    ] as const) {
      const searched = await alphaSearch(key, headers);
      answers.push({ name: "flights.search", scope, res: searched });
      const searchId = (searched.body as { id: string }).id;
      await extendTicketing(alpha, searchId);
      const results = await get(`/v1/flight-searches/${searchId}/offers`, key, headers);
      expect(results.status, scope).toBe(200);
      expectResponseToMatch("listFlightSearchResults", results);
      answers.push({ name: "flights.listResults", scope, res: results });
      // 2026-12-19 (OBE-192 review): the search read and the results' full view (the travellers' breakdown) too, as
      // console-leak-walk.int.test.ts reads them.
      const search = await get(`/v1/flight-searches/${searchId}`, key, headers);
      expect(search.status, scope).toBe(200);
      expectResponseToMatch("getFlightSearch", search);
      answers.push({ name: "flights.getSearch", scope, res: search });
      const full = await get(`/v1/flight-searches/${searchId}/offers?view=full`, key, headers);
      expect(full.status, scope).toBe(200);
      expectResponseToMatch("listFlightSearchResults", full);
      answers.push({ name: "flights.listResults (full)", scope, res: full });
      const offerId =
        (await storedOffers(alpha, { searchId })).find((row) => row.amadeusOfferId === "2")?.id ?? "";
      const offer = await get(`/v1/flight-offers/${offerId}`, key, headers);
      expect(offer.status, scope).toBe(200);
      expectResponseToMatch("getFlightOffer", offer);
      answers.push({ name: "flights.getOffer", scope, res: offer });
      expect((offer.body as { price: { total: { amount: string } } }).price.total.amount, scope).toBe(
        ib.cost,
      );
      if (scope === "console") {
        // The OTA's cost price, the stored net total, and the OTA's own markup (0 %).
        expect(offer.body).toMatchObject({
          netPrice: { amount: ib.cost, currency: "EUR" },
          markup: { amount: { amount: "0.00", currency: "EUR" } },
        });
      }
      const upsell = await post(`/v1/flight-offers/${offerId}/upsells`, key, {}, headers);
      expect(upsell.status, `${scope} ${JSON.stringify(upsell.body).slice(0, 300)}`).toBe(200);
      expectResponseToMatch("upsellFlightOffer", upsell);
      answers.push({ name: "flights.upsell", scope, res: upsell });
      upsold.push(...(await storedOffers(alpha, { upsellId: (upsell.body as { id: string }).id })));
      const priced = await post("/v1/priced-offers", key, { offerIds: [offerId] }, headers);
      expect(priced.status, scope).toBe(201);
      expectResponseToMatch("priceFlightOffers", priced);
      answers.push({ name: "flights.price", scope, res: priced });
      const pricedId = (priced.body as { id: string }).id;
      expect(priced.body, scope).toMatchObject({
        price: { total: { amount: ib.cost } },
        priceChange: { changed: false },
      });
      const read = await get(`/v1/priced-offers/${pricedId}`, key, headers);
      expect(read.status, scope).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      answers.push({ name: "flights.getPricedOffer", scope, res: read });
      if (scope === "console") {
        expect(read.body).toMatchObject({ netPrice: { amount: ib.cost, currency: "EUR" } });
        // 2026-12-19 (OBE-192 review): the console's two loads of the priced offer (left as they are by the rules,
        // ruling (i)), as console-leak-walk.int.test.ts reads them: neither holds a net price, an adjustment or a rule.
        for (const [name, operation, path] of [
          ["flights.getAncillaries", "getPricedOfferAncillaries", "ancillaries"],
          ["flights.getFareRules", "getPricedOfferFareRules", "fare-rules"],
        ] as const) {
          const load = await get(`/v1/priced-offers/${pricedId}/${path}`, key, headers);
          expect(load.status, `${name} ${JSON.stringify(load.body).slice(0, 300)}`).toBe(200);
          expectResponseToMatch(operation, load);
          answers.push({ name, scope, res: load });
        }
      }
      // The checkout is opened as the storefront opens it, on the customer's priced offer, then read in each scope.
      if (scope === "customer") {
        const created = await post("/v1/checkouts", alpha.sk, { pricedOfferId: pricedId });
        expect(created.status).toBe(201);
        expectResponseToMatch("createCheckout", created);
        answers.push({ name: "checkout.create", scope, res: created });
        checkoutId = (created.body as { id: string }).id;
      }
      const checkout = await get(`/v1/checkouts/${checkoutId}`, key, headers);
      expect(checkout.status, scope).toBe(200);
      expectResponseToMatch("getCheckout", checkout);
      answers.push({ name: "checkout.get", scope, res: checkout });
      expect(checkout.body, scope).toMatchObject({ totals: { offer: { amount: ib.cost } } });
    }

    // Acceptance 4: each upsold offer of the source carries its adjustment as a search result does (all IB fares).
    expect(upsold.length).toBeGreaterThan(0);
    const upsoldNets = [IB_NETS.BASIC, IB_NETS.CLASSIC, IB_NETS.FLEXIBLE];
    const upsoldAdjustments = upsoldNets.map((net) => adjusted(net, ALPHA_PERCENTAGE));
    for (const row of upsold) {
      const index = upsoldAdjustments.findIndex((entry) => entry.cost === row.netTotal);
      expect(index, JSON.stringify(row)).toBeGreaterThanOrEqual(0);
      expect(row.priceAdjustment).toBe(upsoldAdjustments[index]?.adjustment);
    }

    // The values no answer may hold: the supplier's nets of the adjusted fares and their adjustments. First, none of
    // them is a value the answers hold for another reason (the cost prices, the unadjusted offers' nets, taxes).
    const values = [...new Set([...upsoldNets, ...upsoldAdjustments.map((entry) => entry.adjustment)])];
    const legitimate = [
      ib.cost,
      ...upsoldAdjustments.map((entry) => entry.cost),
      "92.15",
      "109.32",
      "131.86",
      "558.94",
      "42.47",
    ];
    expect(values.filter((value) => legitimate.includes(value))).toEqual([]);
    walk(answers, alpha, values, ruleWords());
  });

  it("[OBE-192 AC2] [OBE-192 AC3] a priced offer stores the cost price and the adjustment and pins the rule's id and version; a later change of the rule changes neither it nor its answers, and a new pricing takes the new version", async () => {
    const searched = await alphaSearch();
    const searchId = (searched.body as { id: string }).id;
    await extendTicketing(alpha, searchId);
    const offerId =
      (await storedOffers(alpha, { searchId })).find((row) => row.amadeusOfferId === "2")?.id ?? "";
    const priced = await post("/v1/priced-offers", alpha.sk, { offerIds: [offerId] });
    expect(priced.status).toBe(201);
    const pricedId = (priced.body as { id: string }).id;
    const before = await storedPriced(alpha, pricedId);
    expect(before).toEqual({
      netTotal: ib.cost,
      sellingTotal: ib.cost,
      priceAdjustment: ib.adjustment,
      priceRuleVersions: [{ id: rules.alpha, version: 1 }],
      expectedDebit: null,
      priceChanged: false,
      // The stored supplier answer stays the supplier's.
      responseGrandTotal: IB_NETS.search,
    });
    // 2026-12-19 (OBE-192 review): the stored pricing snapshot stays version 2 with the cost price as its entry's
    // `net`, and holds neither the adjustment nor the rule (ruling (a): their own columns only).
    const snapshot = await storedSnapshot(alpha, pricedId);
    expect(snapshot).toMatchObject({ version: 2, offers: [{ net: ib.cost }] });
    expect(
      findInJson(
        snapshot,
        ({ value }) => value === ib.adjustment || (typeof value === "string" && value.includes("rul_")),
      ),
    ).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain(rules.alpha);
    const answersBefore = {
      customer: (await get(`/v1/priced-offers/${pricedId}`, alpha.sk)).body as JsonObject,
      console: (await get(`/v1/priced-offers/${pricedId}`, alpha.console, CONSOLE)).body as JsonObject,
    };

    // The rule's version 2 (another percentage), as PBE-089's service writes a change, and the platform's event.
    await writeVersion(rules.alpha, 2, {
      conditions: { carriers: ["IB"] },
      effect: { adjust_price: { percentage: ALPHA_CHANGED_PERCENTAGE } },
      priority: 10,
      tenants: [alpha.id],
      sources: [alpha.sourceId],
    });
    await migrator
      .updateTable("platform.supply_rules")
      .set({
        version: 2,
        effect: JSON.stringify({ adjust_price: { percentage: ALPHA_CHANGED_PERCENTAGE } }),
      })
      .where("id", "=", rules.alpha)
      .execute();
    await publish({ v: 1, type: "supply_rule", id: rules.alpha });
    await redis.client.flushdb();

    // The stored priced offer keeps its amounts and pins, and answers as before: reading it never computes again.
    expect(await storedPriced(alpha, pricedId)).toEqual(before);
    expect((await get(`/v1/priced-offers/${pricedId}`, alpha.sk)).body).toEqual(answersBefore.customer);
    expect((await get(`/v1/priced-offers/${pricedId}`, alpha.console, CONSOLE)).body).toEqual(
      answersBefore.console,
    );

    // A new pricing is a new pricing with the rule of that moment: version 2 and its adjustment.
    const changed = adjusted(IB_NETS.search, ALPHA_CHANGED_PERCENTAGE);
    expect(changed).toEqual({ adjustment: "21.88", cost: "120.35" });
    const again = await post("/v1/priced-offers", alpha.sk, { offerIds: [offerId] });
    expect(again.status).toBe(201);
    expect(await storedPriced(alpha, (again.body as { id: string }).id)).toMatchObject({
      netTotal: changed.cost,
      priceAdjustment: changed.adjustment,
      priceRuleVersions: [{ id: rules.alpha, version: 2 }],
      // The search stored the offer at the cost price of version 1: the price changed.
      priceChanged: true,
    });
  });
});

describe("beta: a price rule for Velexis's PKFare source", () => {
  /** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in USD (pkfare-expected-debit's). */
  async function betaSearch(
    key = beta.sk,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Response> {
    const res = await post(
      "/v1/flight-searches",
      key,
      {
        mode: "simple",
        originLocationCode: "KUL",
        destinationLocationCode: "BKK",
        departureDate: nextDay(),
        adults: 1,
      },
      headers,
    );
    expect(res.status, JSON.stringify(res.body).slice(0, 400)).toBe(201);
    expectResponseToMatch("createFlightSearch", res);
    return res;
  }

  /** The search's offer that the recorded PrecisePricing answers price (position 1), as stored. */
  async function pricedPosition(searchId: string) {
    const offer = (await storedOffers(beta, { searchId }))[1];
    if (offer === undefined) {
      throw new Error("the search stored no second offer");
    }
    return offer;
  }

  /** The debit of the recorded PrecisePricing answer of the search's price (OBE-165): 13.8 + 51.62 USD. */
  const DEBIT = "65.42";

  it("[OBE-192 AC2] the expected debit of a PKFare priced offer does not change: it stays the supplier's amount, while net_total is that amount plus the adjustment", async () => {
    const searched = await betaSearch();
    const searchId = (searched.body as { id: string }).id;
    const stored = await storedOffers(beta, { searchId });
    expect(stored.length).toBeGreaterThan(1);
    // Every offer of the source is adjusted by the fixed amount, its payload the supplier's.
    for (const row of stored) {
      expect(row.priceAdjustment, row.id).toBe("7.77");
      expect(row.netTotal, row.id).toBe(new Money(row.payloadGrandTotal).plus(BETA_AMOUNT).toFixed(2));
    }
    const offer = await pricedPosition(searchId);

    const priced = await post("/v1/priced-offers", beta.sk, { offerIds: [offer.id] });

    expect(priced.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", priced);
    const cost = new Money(DEBIT).plus(BETA_AMOUNT).toFixed(2);
    expect(await storedPriced(beta, (priced.body as { id: string }).id)).toMatchObject({
      // OBE-165's debit, computed by the price call before the post-action point: the supplier's amount.
      expectedDebit: DEBIT,
      netTotal: cost,
      sellingTotal: cost,
      priceAdjustment: "7.77",
      priceRuleVersions: [{ id: rules.beta, version: 1 }],
    });
    expect((priced.body as { price: { total: { amount: string } } }).price.total.amount).toBe(cost);
  });

  it("[OBE-192 AC1] no answer of search, price, priced offer and checkout, in either scope, holds the supplier's net price, the expected debit, the adjustment or the rule; console netPrice is the cost price; every price adds up", async () => {
    const answers: Walked[] = [];
    let checkoutId = "";
    const supplierNets = new Set<string>([DEBIT]);
    const cost = new Money(DEBIT).plus(BETA_AMOUNT).toFixed(2);
    const solution = (
      loadFixtureSet()
        .fixturesOf("PrecisePricing")
        .find((entry) => entry.scenario === "success")?.body as { data: { solution: JsonObject } }
    ).data.solution;
    const words = [String(solution["solutionId"]), String(solution["solutionKey"])];
    for (const [scope, key, headers] of [
      ["customer", beta.sk, {}],
      ["console", beta.console, CONSOLE],
    ] as const) {
      const searched = await betaSearch(key, headers);
      answers.push({ name: "flights.search", scope, res: searched });
      const searchId = (searched.body as { id: string }).id;
      for (const row of await storedOffers(beta, { searchId })) {
        supplierNets.add(row.payloadGrandTotal);
      }
      const offer = await pricedPosition(searchId);
      // 2026-12-19 (OBE-192 review): the search read, its results (both views) and the offer read too, as alpha's walk.
      for (const [name, operation, path] of [
        ["flights.getSearch", "getFlightSearch", `/v1/flight-searches/${searchId}`],
        ["flights.listResults", "listFlightSearchResults", `/v1/flight-searches/${searchId}/offers`],
        [
          "flights.listResults (full)",
          "listFlightSearchResults",
          `/v1/flight-searches/${searchId}/offers?view=full`,
        ],
        ["flights.getOffer", "getFlightOffer", `/v1/flight-offers/${offer.id}`],
      ] as const) {
        const read = await get(path, key, headers);
        expect(read.status, `${name} ${scope}`).toBe(200);
        expectResponseToMatch(operation, read);
        answers.push({ name, scope, res: read });
      }
      const priced = await post("/v1/priced-offers", key, { offerIds: [offer.id] }, headers);
      expect(priced.status, scope).toBe(201);
      expectResponseToMatch("priceFlightOffers", priced);
      answers.push({ name: "flights.price", scope, res: priced });
      const pricedId = (priced.body as { id: string }).id;
      const read = await get(`/v1/priced-offers/${pricedId}`, key, headers);
      expect(read.status, scope).toBe(200);
      expectResponseToMatch("getPricedOffer", read);
      answers.push({ name: "flights.getPricedOffer", scope, res: read });
      if (scope === "console") {
        expect(read.body).toMatchObject({ netPrice: { amount: cost, currency: "USD" } });
      }
      if (scope === "customer") {
        const created = await post("/v1/checkouts", beta.sk, { pricedOfferId: pricedId });
        expect(created.status).toBe(201);
        expectResponseToMatch("createCheckout", created);
        answers.push({ name: "checkout.create", scope, res: created });
        checkoutId = (created.body as { id: string }).id;
      }
      const checkout = await get(`/v1/checkouts/${checkoutId}`, key, headers);
      expect(checkout.status, scope).toBe(200);
      expectResponseToMatch("getCheckout", checkout);
      answers.push({ name: "checkout.get", scope, res: checkout });
    }
    // The supplier's nets of every offer of the searches (each adjusted), the debit and the adjustment; none is a cost
    // price the answers hold for that reason.
    const values = [...supplierNets, BETA_AMOUNT];
    const costs = [...supplierNets].map((net) => new Money(net).plus(BETA_AMOUNT).toFixed(2));
    expect(values.filter((value) => costs.includes(value))).toEqual([]);
    walk(answers, beta, values, [...ruleWords(), ...words]);
  });
});
