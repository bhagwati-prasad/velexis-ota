// rule-ownership: who Velexis's supply rules apply to, and that no answer returns them, against PostgreSQL 16, Redis 7
// and the Amadeus stub (OBE-194 steps 1 to 3; multi-supplier plan §4.3, §4.15 and §6, plan key E8-08, the exit of P8;
// ADR-0030 items 13, 19 and 20; OADR-0019 item 4 and item 13 in its Velexis part). The direction built before the
// launch: no OTA answer returns Velexis's rules, and no Velexis rule is applied to another owner. Three cases:
//   - a rule for OTA A changes nothing for OTA B: alpha and beta are both on Velexis's test Amadeus account (one source,
//     the account's), and alpha's rules of the three effects an answer shows with one source (exclude a source, block a
//     carrier, adjust the price) change alpha's search, results and price and leave beta's as they were; the reader's
//     list of beta holds none of alpha's rules of any of the six effects (`set_deadline`, `set_share` and
//     `prefer_source` show their result only with a second or a slow source, which rules-merge.int.test.ts proves on
//     the fake, so for them the read is the proof);
//   - no rule applies to a source of an OTA's own account: alpha, then beta, on an Amadeus account of its own on the
//     same stub, with rules for every OTA and for that OTA, each with no source and each naming the Velexis source: its
//     offers and prices stay the stub's (the gate is `velexisSupplyIdOf`, src/supply/rules/shared-facts.ts); and a rule
//     row that names the OTA's own source, which PBE-089's service refuses (`own_source`) and only a broken writer
//     could store, is refused by the reader (`supply_rules.rule_refused` with its id and reason, never its content) and
//     applies to no one;
//   - a rule's id, conditions, effect and amounts are in no answer of either scope: PBE-088's walk
//     (velexis-rules-read.int.test.ts, its AC3 test) over every answer this file gets, in customer scope (a secret key)
//     and in console scope (a secret key with `console:automation` and `X-Velexis-Scope: console`, as
//     console-leak-walk.int.test.ts calls the console), with the console's session and settings reads of PBE-088's
//     walk (the OTA admin's owner signed in by a portal token), the `424` of a removed source and the `409` of a blocked
//     carrier. Forbidden: each rule's id, `rul_`, the six effect codes, `supply_rule`, the sources' `ssr_` ids, and
//     marker values no answer holds by chance (a four-decimal percentage and minimum saving, and a deadline of its
//     own). Condition codes that offers carry anyway (carriers, airports) are no markers. The supplier's net price, the
//     adjustment and console `netPrice` as the cost price are OBE-192's supply-net-leak.int.test.ts; this walk does not
//     repeat them.
//
// PENDING, milestone M8 (step 3; OADR-0019 item 13 in its OTA part): the other direction, that an OTA's own rule never
// touches a Velexis source or another OTA, is OBE-207's, whose step 5 (in OBE-207's block of the plan,
// ota/docs/plans/agent-tasks.md) adds it to this file. Until OBE-207's tenant table `supply_rules` exists no OTA can
// store a rule, so there is nothing to test here yet, and this file holds no test of it (none skipped, none to do).
//
// The platform rows are written through X-075's builders (the lead's ruling S18): Velexis's test Amadeus account with
// `insertAmadeusAccountRow`, each tenant's connection with `setAmadeusConnection`, which writes its source through the
// same builders, on Velexis's account (`source: "velexis"`) and in turn on an account of its own (`source: "tenant"`).
// The rules have no builder and are written inline into PBE-089's four tables as velexis_migrator, in their foreign-key
// order, as velexis-rules-read.int.test.ts's `insertRule` writes them. The stub accepts any credential pair, so the
// OTAs' own accounts reach it too; it answers every search with the same five offers (validated by TP, IB, UX, AF and
// AF; offer 2 is Iberia's) and echoes the offers it prices. Before each search and price the test's Redis is emptied,
// so no cached rule list or single flight answers it.
//
// Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it
// (the go note's ruling (a) and (b), and the builder's own choices): the two tenants switched in turn to their own
// accounts rather than a third tenant schema; the rules of each case, their conditions (the carriers TP and IB, the
// origin BCN) and markers; the operations walked; and step 3's pending direction named here and in the comment above
// the cases rather than as a test.
// 2026-12-21: accepted with the owner's go for wave 91.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, hashApiKey, sha256Hex, type KeyProvider } from "@velexis/crypto";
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
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { newId } from "../../../src/common/ids";
import { Money } from "../../../src/pricing/pricing.types";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import { SUPPLY_EFFECTS } from "../../../src/supply/rules";
import { VelexisSupplyRulesReader } from "../../../src/supply/rules/velexis-rules.reader";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

type Response = request.Response;

/** Values no answer may hold: in the rules' effects (four decimals, which a two-decimal amount never contains). */
const MARKERS = Object.freeze({
  percentage: "13.5791",
  saving: "2468.1357",
  deadline: "27913",
});
const CONSOLE = Object.freeze({ "X-Velexis-Scope": "console" });
/** The stub's offers by Amadeus offer id, with the carrier that validates each, and their net totals in EUR. */
const STUB_OFFERS = Object.freeze({
  "1": { carrier: "TP", net: "92.15" },
  "2": { carrier: "IB", net: "98.47" },
  "3": { carrier: "UX", net: "109.32" },
  "4": { carrier: "AF", net: "131.86" },
  "5": { carrier: "AF", net: "558.94" },
});
type StubOfferId = keyof typeof STUB_OFFERS;

/** Buckets large enough for the searches and prices of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class RuleOwnershipLimitsModule {}
  return {
    module: RuleOwnershipLimitsModule,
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

interface Tenant {
  readonly key: "alpha" | "beta";
  readonly id: string;
  readonly schema: "tenant_alpha" | "tenant_beta";
  /** A secret key (customer scope). */
  readonly sk: string;
  /** A secret key with `console:automation` (console scope). */
  readonly console: string;
  readonly office: string;
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let otaPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let tenantDb: TenantDb;
let alpha: Tenant;
let beta: Tenant;
/** Velexis's test Amadeus account, its source and the source's current supply id. */
let velexis: { readonly accountId: string; readonly sourceId: string; readonly supplyId: string };
/** Every rule id the file wrote, and every source id it wrote: no answer may hold one. */
const written: { rules: string[]; sources: string[] } = { rules: [], sources: [] };
/** Every answer the file got, by its operation and scope: the walk of case 3 reads them all. */
const answers: Array<{ readonly name: string; readonly res: Response }> = [];

/** Writes a rule at version 1 as velexis_migrator, as PBE-089's service writes it (velexis-rules-read's insertRule). */
async function insertRule(rule: {
  readonly hook: "pre-action" | "post-action" | "post-merge";
  readonly conditions: unknown;
  readonly effect: unknown;
  readonly priority?: number;
  readonly tenants?: readonly string[];
  readonly sources?: ReadonlyArray<readonly ["condition" | "preferred", string]>;
}): Promise<string> {
  const id = newId("rul");
  const conditions = JSON.stringify(rule.conditions);
  const effect = JSON.stringify(rule.effect);
  const allTenants = (rule.tenants ?? []).length === 0;
  const priority = rule.priority ?? 10;
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants) VALUES (${id}, 'test', 'on', 1, ${rule.hook}, ${conditions}::jsonb, ${effect}::jsonb, ${priority},
    ${allTenants})`.execute(migrator);
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, reason) VALUES (${id}, 1, ${rule.hook}, ${conditions}::jsonb, ${effect}::jsonb, ${priority},
    ${allTenants}, 'Written by the test')`.execute(migrator);
  for (const tenantId of rule.tenants ?? []) {
    await sql`INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id)
      VALUES (${id}, 1, ${tenantId})`.execute(migrator);
  }
  for (const [role, sourceId] of rule.sources ?? []) {
    await sql`INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id)
      VALUES (${id}, 1, ${role}, ${sourceId})`.execute(migrator);
  }
  written.rules.push(id);
  return id;
}

/** Switches every rule of the file off, so a test starts from none. */
async function switchRulesOff(): Promise<void> {
  await migrator.updateTable("platform.supply_rules").set({ state: "off" }).execute();
}

/**
 * Alpha's rules of the six effects, each for alpha alone: the three whose result an answer shows with one source (a
 * removed source for a search from BCN, the carrier TP blocked, the carrier IB adjusted by the marker percentage), and
 * a deadline, a share and a preferred source, which show their result only with a second or a slow source.
 */
async function alphaRules(): Promise<Record<(typeof SUPPLY_EFFECTS)[number], string>> {
  const tenants = [alpha.id];
  const named = [["condition", velexis.sourceId]] as const;
  return {
    exclude_source: await insertRule({
      hook: "pre-action",
      conditions: { origins: ["BCN"] },
      effect: { exclude_source: {} },
      tenants,
      sources: named,
    }),
    block_carrier: await insertRule({
      hook: "post-action",
      conditions: { carriers: ["TP"] },
      effect: { block_carrier: {} },
      tenants,
      sources: named,
    }),
    adjust_price: await insertRule({
      hook: "post-action",
      conditions: { carriers: ["IB"] },
      effect: { adjust_price: { percentage: MARKERS.percentage } },
      tenants,
      sources: named,
    }),
    set_deadline: await insertRule({
      hook: "pre-action",
      conditions: {},
      effect: { set_deadline: { milliseconds: Number(MARKERS.deadline) } },
      tenants,
      sources: named,
    }),
    set_share: await insertRule({
      hook: "post-merge",
      conditions: {},
      effect: { set_share: { percent: 40 } },
      tenants,
      sources: named,
    }),
    prefer_source: await insertRule({
      hook: "post-merge",
      conditions: {},
      effect: { prefer_source: { minimumSaving: MARKERS.saving, currency: "EUR" } },
      tenants,
      sources: [["preferred", velexis.sourceId]],
    }),
  };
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

/** An active tenant of `key` with its two keys, its storefront settings and the default markup rule (0 %). */
async function insertTenant(key: "alpha" | "beta", name: string): Promise<Tenant> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id,
      key,
      name,
      status: "active",
      plan_code: "early_access",
      time_zone: "Europe/London",
      storefront_environment: "test",
    })
    .execute();
  const tenant: Tenant = {
    key,
    id,
    schema: key === "alpha" ? "tenant_alpha" : "tenant_beta",
    sk: await issueKey(id),
    console: await issueKey(id, ["console:automation", "queues:read"]),
    office: `${key === "alpha" ? "NCE" : "PAR"}1A${randomBytes(2).toString("hex").toUpperCase()}`,
  };
  await tenantTx(tenantDb, tenant.schema, async (trx) => {
    await seedStorefrontSettings(trx, { name, defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  return tenant;
}

/** The supply source of a connection and its current supply id, as the builders wrote them. */
async function sourceOf(connectionId: string): Promise<{ sourceId: string; supplyId: string }> {
  const { supply_source_id: sourceId } = await migrator
    .selectFrom("platform.supplier_connections")
    .select("supply_source_id")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  if (sourceId === null) {
    throw new Error("the builder wrote no supply source");
  }
  const { supply_id: supplyId } = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", sourceId)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return { sourceId, supplyId };
}

const writer = () => ({ migrator, publisher: redis.client, keys });

/** Puts `tenant` on Velexis's account (its source the account's). */
async function onVelexis(tenant: Tenant): Promise<void> {
  await setAmadeusConnection(writer(), {
    tenantId: tenant.id,
    source: "velexis",
    amadeusAccountId: velexis.accountId,
    officeIds: [tenant.office],
  });
}

/** Puts `tenant` on an Amadeus account of its own on the stub; answers its own source and supply id. */
async function onOwnAccount(tenant: Tenant): Promise<{ sourceId: string; supplyId: string }> {
  const connectionId = await setAmadeusConnection(writer(), {
    tenantId: tenant.id,
    source: "tenant",
    officeIds: [tenant.office],
    own: {
      baseUrl: stub.url,
      clientId: `own-client-${tenant.key}-obe194`,
      clientSecret: randomBytes(24).toString("base64url"),
    },
  });
  const own = await sourceOf(connectionId);
  written.sources.push(own.sourceId);
  return own;
}

/** Each search of the file departs on its own day, so no two searches share a request. */
let day = 0;

const keyOf = (tenant: Tenant, scope: "customer" | "console") =>
  scope === "customer" ? { "X-Api-Key": tenant.sk } : { "X-Api-Key": tenant.console, ...CONSOLE };

/** Sends a request as `tenant` in `scope` and records its answer for the walk. */
async function send(
  tenant: Tenant,
  scope: "customer" | "console",
  name: string,
  method: "get" | "post",
  path: string,
  body?: object,
): Promise<Response> {
  const sent = request(api.server)
    [method](path)
    .set({ ...keyOf(tenant, scope), ...(method === "post" ? { "Idempotency-Key": randomUUID() } : {}) });
  const res = method === "get" ? await sent : await sent.send(body ?? {});
  answers.push({ name: `${tenant.key} ${name} (${scope})`, res });
  return res;
}

/** A stored offer as the test reads it. */
interface StoredOffer {
  readonly id: string;
  readonly amadeusOfferId: string;
  readonly carrier: string;
  readonly netTotal: string;
  readonly sellingTotal: string;
  readonly priceAdjustment: string | null;
}

/**
 * Searches as `tenant` in `scope` from `origin` to Orly on a day of its own with an empty Redis; answers the response,
 * the search's source rows and its stored offers (each priceable for 60 days).
 */
async function search(tenant: Tenant, scope: "customer" | "console" = "customer", origin = "MAD") {
  await redis.client.flushdb();
  day += 1;
  const departure = new Date(Date.UTC(2027, 3, 1) + day * 86_400_000).toISOString().slice(0, 10);
  const res = await send(tenant, scope, `flights.search from ${origin}`, "post", "/v1/flight-searches", {
    mode: "simple",
    originLocationCode: origin,
    destinationLocationCode: "ORY",
    departureDate: departure,
    adults: 1,
  });
  return await tenantTx(tenantDb, tenant.schema, async (trx) => {
    const row = await trx
      .selectFrom("flight_searches")
      .select(["id", "status", "error_code"])
      .where(sql<boolean>`departure_date = ${departure}::date`)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    const sources = await trx
      .selectFrom("flight_search_sources")
      .select(["supply_id", "outcome", "offers_received", "offers_kept", "offers_dropped"])
      .where("search_id", "=", row.id)
      .execute();
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", row.id)
      .execute();
    const offers: StoredOffer[] = await trx
      .selectFrom("flight_offers")
      .select([
        "id",
        sql<string>`amadeus_offer_id`.as("amadeusOfferId"),
        sql<string>`validating_carrier`.as("carrier"),
        sql<string>`net_total::text`.as("netTotal"),
        sql<string>`selling_total::text`.as("sellingTotal"),
        sql<string | null>`price_adjustment::text`.as("priceAdjustment"),
      ])
      .where("search_id", "=", row.id)
      .orderBy("amadeus_offer_id")
      .execute();
    return { res, search: row, sources, offers };
  });
}

/** The stored offer of a search with the Amadeus offer id `amadeusId`. */
function offerOf(found: { readonly offers: readonly StoredOffer[] }, amadeusId: StubOfferId): string {
  const offer = found.offers.find((candidate) => candidate.amadeusOfferId === amadeusId);
  if (offer === undefined) {
    throw new Error(`offer ${amadeusId} was not stored`);
  }
  return offer.id;
}

/** Prices one stored offer as `tenant` in `scope` with an empty Redis; answers the response and its priced offers. */
async function price(tenant: Tenant, offerId: string, scope: "customer" | "console" = "customer") {
  await redis.client.flushdb();
  const res = await send(tenant, scope, "flights.price", "post", "/v1/priced-offers", {
    offerIds: [offerId],
  });
  const priced = await tenantTx(tenantDb, tenant.schema, (trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        "id",
        sql<string>`net_total::text`.as("netTotal"),
        sql<string | null>`price_adjustment::text`.as("priceAdjustment"),
        "price_rule_versions as priceRuleVersions",
      ])
      .where("offer_id", "=", offerId)
      .orderBy("created_at")
      .execute(),
  );
  return { res, priced };
}

/** The stub's five offers as a search without any rule stores them: every net total the stub's, none adjusted. */
const unruled = (): Array<[string, string, string | null]> =>
  Object.entries(STUB_OFFERS).map(([id, { net }]) => [id, net, null]);

const amountsOf = (offers: readonly StoredOffer[]) =>
  offers.map(({ amadeusOfferId, netTotal, priceAdjustment }) => [amadeusOfferId, netTotal, priceAdjustment]);

/** `net` adjusted by `percentage`: the adjustment half-up to the cent and the cost price (OADR-0005 point 5). */
function adjusted(net: string, percentage: string): { adjustment: string; cost: string } {
  const adjustment = new Money(net).times(percentage).dividedBy(100).toDecimalPlaces(2, Money.ROUND_HALF_UP);
  return { adjustment: adjustment.toFixed(2), cost: new Money(net).plus(adjustment).toFixed(2) };
}

/** The reader as the API's handlers read the rules: the API process's own (its platform cache), with an empty Redis. */
async function rulesOf(tenant: Tenant) {
  await redis.client.flushdb();
  return await api.app.get(VelexisSupplyRulesReader, { strict: false }).rules(tenant.id, "test");
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Signs a new owner of `tenant` in through the OTA admin's portal token (PADR-0007), as PBE-088's walk does. */
async function signInOwner(tenant: Tenant): Promise<Record<string, string>> {
  const accountId = newId("acc");
  await migrator
    .insertInto("platform.accounts")
    .values({
      id: accountId,
      email: `owner.${randomBytes(4).toString("hex")}@example.com`,
      full_name: "Maria Lopez",
      status: "active",
      email_verified_at: new Date(),
      locale: "en-GB",
      time_zone: "Europe/London",
      mfa_enabled: true,
    })
    .execute();
  const staffId = newId("stf");
  await migrator
    .insertInto("platform.tenant_memberships")
    .values({ id: staffId, tenant_id: tenant.id, account_id: accountId, role: "owner", status: "active" })
    .execute();
  let portalToken = "ptk_";
  for (let index = 0; index < 43; index += 1) {
    portalToken += BASE62[randomInt(BASE62.length)];
  }
  const value = JSON.stringify({
    v: 1,
    accountId,
    tenantId: tenant.id,
    membershipId: staffId,
    role: "owner",
    mfa: true,
    issuedAt: new Date().toISOString(),
    requestId: randomUUID(),
  });
  await redis.client.set(redisKeys.portalToken(sha256Hex(portalToken)).key, value, "EX", 60, "NX");
  const headers = {
    "X-Api-Key": testApiCredentials().serviceKey,
    "X-Velexis-End-User-IP": `203.0.113.${randomInt(1, 250)}`,
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (OTA admin rule-ownership test)",
    "X-Velexis-Environment": "test",
  };
  const signIn = await request(api.server)
    .post("/v1/console/auth/sign-in")
    .set({ ...headers, "Idempotency-Key": randomUUID() })
    .send({ grantType: "portal_token", portalToken });
  answers.push({ name: `${tenant.key} console.auth.signIn (console)`, res: signIn });
  expect([signIn.status, signIn.body.error?.code]).toEqual([200, undefined]);
  const accessToken = (signIn.body.session as { accessToken: string }).accessToken;
  return { ...headers, Authorization: `Bearer ${accessToken}` };
}

/** What an answer shows a caller: its status, headers and body as text (PBE-088's walk). */
const shown = (res: Response): string =>
  JSON.stringify({ status: res.status, headers: res.headers, body: res.body as unknown, text: res.text });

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
  // Any credential pair: Velexis's account and the OTAs' own reach the same stub.
  stub = await startAmadeusStub();
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(randomBytes(24).toString("base64url"), {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: `velexis-test-${randomBytes(4).toString("hex")}`,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  alpha = await insertTenant("alpha", "Alpha Travel");
  beta = await insertTenant("beta", "Beta Trips");
  const connectionId = await setAmadeusConnection(writer(), {
    tenantId: alpha.id,
    source: "velexis",
    amadeusAccountId: accountId,
    officeIds: [alpha.office],
  });
  velexis = { accountId, ...(await sourceOf(connectionId)) };
  written.sources.push(velexis.sourceId);
  await onVelexis(beta);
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

beforeEach(switchRulesOff);

// The cases below are the direction built before the launch (steps 1 and 2): Velexis's rules apply to Velexis sources
// of the OTAs they name, and no answer returns them. The other direction, an OTA's own rules (OBE-207, M8), is PENDING
// as the file header says: no OTA can store a rule before OBE-207's tenant table exists, so no test of it is here.
describe("rule-ownership: Velexis's rules apply to the OTAs and sources they name and are in no answer (OBE-194)", () => {
  it("[OBE-194 AC1] a rule for OTA A changes nothing for OTA B: alpha's rules remove, block and adjust alpha's answers only, and beta's rule list holds none of them", async () => {
    // Before any rule: both tenants' searches store the stub's five offers at its net prices.
    const before = { alpha: await search(alpha), beta: await search(beta) };
    for (const found of Object.values(before)) {
      expect([found.res.status, found.res.body.error?.code]).toEqual([201, undefined]);
      expect(amountsOf(found.offers)).toEqual(unruled());
    }

    const rules = await alphaRules();

    // Alpha: a search from BCN has no source left (`exclude_source`): 424, nothing stored.
    const removed = await search(alpha, "customer", "BCN");
    expect([removed.res.status, removed.res.body.error?.code]).toEqual([424, "SUPPLIER_NOT_CONFIGURED"]);
    expect(removed.search).toMatchObject({ status: "failed", error_code: "SUPPLIER_NOT_CONFIGURED" });
    expect(removed.offers).toEqual([]);
    // From MAD: TP is blocked (`block_carrier`), IB adjusted (`adjust_price`) at the marker percentage.
    const ib = adjusted(STUB_OFFERS["2"].net, MARKERS.percentage);
    const ruled = await search(alpha);
    expect([ruled.res.status, ruled.res.body.error?.code]).toEqual([201, undefined]);
    expect(ruled.sources).toEqual([
      { supply_id: velexis.supplyId, outcome: "ok", offers_received: 5, offers_kept: 4, offers_dropped: 1 },
    ]);
    expect(amountsOf(ruled.offers)).toEqual([
      ["2", ib.cost, ib.adjustment],
      ["3", STUB_OFFERS["3"].net, null],
      ["4", STUB_OFFERS["4"].net, null],
      ["5", STUB_OFFERS["5"].net, null],
    ]);
    // TP's offer found before the rule is refused at Price; IB's is priced at the cost price with the rule pinned.
    const blocked = await price(alpha, offerOf(before.alpha, "1"));
    expect([blocked.res.status, blocked.res.body.error?.code]).toEqual([409, "SOLD_OUT"]);
    expect(blocked.priced).toEqual([]);
    const pricedIb = await price(alpha, offerOf(ruled, "2"));
    expect(pricedIb.res.status).toBe(201);
    expect(pricedIb.priced).toEqual([
      {
        id: pricedIb.res.body.id,
        netTotal: ib.cost,
        priceAdjustment: ib.adjustment,
        priceRuleVersions: [{ id: rules.adjust_price, version: 1 }],
      },
    ]);

    // Beta, on the same Velexis source: everything answers as without the rules.
    const fromBcn = await search(beta, "customer", "BCN");
    expect([fromBcn.res.status, fromBcn.res.body.error?.code]).toEqual([201, undefined]);
    expect(fromBcn.sources).toEqual([
      { supply_id: velexis.supplyId, outcome: "ok", offers_received: 5, offers_kept: 5, offers_dropped: 0 },
    ]);
    const after = await search(beta);
    expect([after.res.status, after.res.body.error?.code]).toEqual([201, undefined]);
    expect(after.sources).toEqual(fromBcn.sources);
    expect(amountsOf(after.offers)).toEqual(unruled());
    expect(after.offers.map(({ carrier, sellingTotal }) => [carrier, sellingTotal])).toEqual(
      before.beta.offers.map(({ carrier, sellingTotal }) => [carrier, sellingTotal]),
    );
    for (const [offerId, net] of [
      [offerOf(before.beta, "1"), STUB_OFFERS["1"].net],
      [offerOf(after, "2"), STUB_OFFERS["2"].net],
    ] as const) {
      const priced = await price(beta, offerId);
      expect(priced.res.status).toBe(201);
      expect(priced.priced).toEqual([
        { id: priced.res.body.id, netTotal: net, priceAdjustment: null, priceRuleVersions: null },
      ]);
    }

    // The reader: alpha's list holds its six rules, one of each effect; beta's none of them.
    const ofAlpha = await rulesOf(alpha);
    expect(
      Object.fromEntries(
        ofAlpha.rules
          .filter((rule) => Object.values(rules).includes(rule.id))
          .map((rule) => [rule.effect.kind, rule.id]),
      ),
    ).toEqual(rules);
    expect(new Set(Object.keys(rules))).toEqual(new Set(SUPPLY_EFFECTS));
    const ofBeta = await rulesOf(beta);
    expect(ofBeta.rules.filter((rule) => Object.values(rules).includes(rule.id))).toEqual([]);
    expect(ofBeta.refused).toEqual([]);
  });

  it("[OBE-194 AC1] no rule applies to a source of an OTA's own account; a rule naming the OTA's own source is refused by the reader, by its id only, and applies to no one", async () => {
    for (const tenant of [alpha, beta]) {
      const own = await onOwnAccount(tenant);
      try {
        await switchRulesOff();
        // Rules for every OTA and for this OTA, each with no source and each naming Velexis's source, of the three
        // effects an answer shows: none may touch the OTA's own source.
        const ruleIds: string[] = [];
        for (const tenants of [[], [tenant.id]]) {
          for (const sources of [[], [["condition", velexis.sourceId]]] as const) {
            ruleIds.push(
              await insertRule({
                hook: "pre-action",
                conditions: { origins: ["MAD"] },
                effect: { exclude_source: {} },
                tenants,
                sources,
              }),
              await insertRule({
                hook: "post-action",
                conditions: { carriers: ["TP"] },
                effect: { block_carrier: {} },
                tenants,
                sources,
              }),
              await insertRule({
                hook: "post-action",
                conditions: { carriers: ["IB"] },
                effect: { adjust_price: { percentage: MARKERS.percentage } },
                tenants,
                sources,
              }),
            );
          }
        }
        // A row that names the OTA's own source: only a broken writer could store it (PBE-089 refuses `own_source`).
        const ownSourceRule = await insertRule({
          hook: "pre-action",
          conditions: { origins: ["MAD"] },
          effect: { exclude_source: {} },
          tenants: [tenant.id],
          sources: [["condition", own.sourceId]],
        });

        const found = await search(tenant);
        expect([tenant.key, found.res.status, found.res.body.error?.code]).toEqual([
          tenant.key,
          201,
          undefined,
        ]);
        expect(found.sources).toEqual([
          { supply_id: own.supplyId, outcome: "ok", offers_received: 5, offers_kept: 5, offers_dropped: 0 },
        ]);
        expect(amountsOf(found.offers)).toEqual(unruled());
        for (const amadeusId of ["1", "2"] as const) {
          const priced = await price(tenant, offerOf(found, amadeusId));
          expect([tenant.key, amadeusId, priced.res.status]).toEqual([tenant.key, amadeusId, 201]);
          expect(priced.priced).toEqual([
            {
              id: priced.res.body.id,
              netTotal: STUB_OFFERS[amadeusId].net,
              priceAdjustment: null,
              priceRuleVersions: null,
            },
          ]);
        }

        // The reader reads the rules of every OTA and of this one, and refuses the own-source row by id and reason.
        const sink = api.sink.lines.length;
        const read = await rulesOf(tenant);
        expect(read.rules.map((rule) => rule.id).sort()).toEqual([...ruleIds].sort());
        const reason =
          "a source of the rule is not a Velexis source of the environment with a current supply id";
        expect(read.refused).toEqual([{ id: ownSourceRule, reason }]);
        const refusals = api.sink
          .records()
          .slice(sink)
          .filter((line) => line["msg"] === "supply_rules.rule_refused");
        expect(refusals.map((line) => [line["ruleId"], line["reason"], line["level"]])).toEqual([
          [ownSourceRule, reason, 40],
        ]);
        // Its content is in no log line: not its source, its conditions or its effect.
        for (const word of [own.sourceId, "exclude_source", '"MAD"']) {
          expect(JSON.stringify(refusals)).not.toContain(word);
        }
        // It applies to no one: the other OTA's list does not hold it either.
        const other = tenant === alpha ? beta : alpha;
        const ofOther = await rulesOf(other);
        expect([...ofOther.rules.map((rule) => rule.id), ...ofOther.refused.map((r) => r.id)]).not.toContain(
          ownSourceRule,
        );
      } finally {
        await onVelexis(tenant);
      }
    }
  });

  it("[OBE-194 AC1] a rule's id, conditions, effect and amounts are in no answer of either scope: search, results, offer, upsell, price, the console's session and settings, and the 424 and 409 the rules cause", async () => {
    // An offer of each tenant found before the rules: TP's, which alpha's rule then blocks at Price (409).
    const tpOffer = offerOf(await search(alpha), "1");
    await alphaRules();
    for (const scope of ["customer", "console"] as const) {
      for (const tenant of [alpha, beta]) {
        const found = await search(tenant, scope);
        expect([tenant.key, scope, found.res.status]).toEqual([tenant.key, scope, 201]);
        expectResponseToMatch("createFlightSearch", found.res);
        const searchId = found.search.id;
        for (const [name, operation, path] of [
          ["flights.getSearch", "getFlightSearch", `/v1/flight-searches/${searchId}`],
          ["flights.listResults", "listFlightSearchResults", `/v1/flight-searches/${searchId}/offers`],
          [
            "flights.listResults (full)",
            "listFlightSearchResults",
            `/v1/flight-searches/${searchId}/offers?view=full`,
          ],
          ["flights.getOffer", "getFlightOffer", `/v1/flight-offers/${offerOf(found, "2")}`],
        ] as const) {
          const read = await send(tenant, scope, name, "get", path);
          expect([tenant.key, scope, name, read.status]).toEqual([tenant.key, scope, name, 200]);
          expectResponseToMatch(operation, read);
        }
        await redis.client.flushdb();
        const upsell = await send(
          tenant,
          scope,
          "flights.upsell",
          "post",
          `/v1/flight-offers/${offerOf(found, "2")}/upsells`,
        );
        expect([tenant.key, scope, upsell.status]).toEqual([tenant.key, scope, 200]);
        expectResponseToMatch("upsellFlightOffer", upsell);
        const priced = await price(tenant, offerOf(found, "2"), scope);
        expect([tenant.key, scope, priced.res.status]).toEqual([tenant.key, scope, 201]);
        expectResponseToMatch("priceFlightOffers", priced.res);
        const read = await send(
          tenant,
          scope,
          "flights.getPricedOffer",
          "get",
          `/v1/priced-offers/${priced.res.body.id}`,
        );
        expect(read.status).toBe(200);
      }
      // The answers the rules cause: the 424 of alpha's removed source and the 409 of its blocked carrier.
      const removed = await search(alpha, scope, "BCN");
      expect([scope, removed.res.status, removed.res.body.error?.code]).toEqual([
        scope,
        424,
        "SUPPLIER_NOT_CONFIGURED",
      ]);
      const blocked = await price(alpha, tpOffer, scope);
      expect([scope, blocked.res.status, blocked.res.body.error?.code]).toEqual([scope, 409, "SOLD_OUT"]);
    }
    // The console's session and settings reads of PBE-088's walk, for each tenant's owner.
    for (const tenant of [alpha, beta]) {
      const headers = await signInOwner(tenant);
      for (const [name, path] of [
        ["console.auth.me", "/v1/console/auth/me"],
        ["console.settings.storefront", "/v1/console/settings/storefront"],
        ["console.settings.markupRules", "/v1/console/settings/markup-rules"],
      ] as const) {
        const res = await request(api.server).get(path).set(headers);
        answers.push({ name: `${tenant.key} ${name} (console)`, res });
        expect([tenant.key, name, res.status]).toEqual([tenant.key, name, 200]);
      }
    }

    // Every answer of the file, the other cases' too (Vitest runs a file's tests in order).
    const forbidden = [
      ...written.rules,
      "rul_",
      ...Object.values(MARKERS),
      ...SUPPLY_EFFECTS,
      "supply_rule",
      ...written.sources,
    ];
    expect(written.rules.length).toBeGreaterThanOrEqual(6);
    expect(answers.length).toBeGreaterThan(40);
    for (const { name, res } of answers) {
      const text = shown(res);
      expect([name, forbidden.filter((value) => text.includes(value))]).toEqual([name, []]);
    }
  });
});
