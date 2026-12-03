// The carrier rules at the post-action points of Search and Price against PostgreSQL 16, Redis 7 and the Amadeus stub
// (OBE-191 steps 1 to 6; multi-supplier plan §4.3 and §4.11, plan key E8-05; OADR-0019 items 13, in its Velexis part,
// and 14). Velexis's rules are written as velexis_migrator, the platform's owner, as the platform admin's service
// writes them (PBE-089), and the API applies them through `VelexisSupplyRulesReader` and the platform cache: every
// carrier is on until a rule with the effect "block a carrier" matches an offer; then the offers of a Velexis source
// that it blocks are not stored and count as dropped for their source, a priced offer of the carrier is refused at
// Price with `409 SOLD_OUT` and nothing is stored as priced, and the offers of the OTA's own account are never touched.
//
// The platform rows are written through X-075's builders (the lead's ruling S18): the Velexis test Amadeus account with
// `insertAmadeusAccountRow`, alpha's connection on it and beta's own connection with `setAmadeusConnection`, which
// writes each source. The rules (no builder) are written inline, as X-075's grep allows. Only the Amadeus adapter is
// registered, so each tenant has one source: alpha's is Velexis's, beta's its own. The stub accepts any credential
// pair, so beta's own client id reaches the same stub, and it answers every search with the same five offers, Madrid
// to Orly on 2027-01-15 (validated by TP, IB, UX, AF and AF; offer 2 is Iberia's), and echoes the offers it prices.
// Before each search and price the test's Redis is emptied, so no cached rule list or single flight answers it.
import { randomBytes, randomUUID } from "node:crypto";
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
} from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** Buckets large enough for the searches and prices of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class RulesCarriersLimitsModule {}
  return {
    module: RulesCarriersLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

/**
 * The last ticketing day of the offers the tests price, 60 days ahead: the stub echoes the posted offers, whose fixture
 * date would bound a priced offer's expiry (as in price-engine.int.test.ts).
 */
const LAST_TICKETING_DATE = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

/** The offers of the stub's search answer by Amadeus offer id, with the carrier that validates each. */
const STUB_OFFERS = Object.freeze({ "1": "TP", "2": "IB", "3": "UX", "4": "AF", "5": "AF" });

interface Tenant {
  readonly id: string;
  readonly schema: "tenant_alpha" | "tenant_beta";
  readonly sk: string;
  readonly sourceId: string;
  readonly supplyId: string;
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: ReturnType<typeof createPool>;
let otaPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
/** Alpha: on the Velexis test account. */
let alpha: Tenant;
/** Beta: on its own Amadeus test account. */
let beta: Tenant;
/** Each search of the file departs on its own day, so no two searches share a request. */
let day = 0;

/** Writes a post-action rule as velexis_migrator, as PBE-089's service writes it: the rule, its version and its rows. */
async function insertRule(rule: {
  readonly conditions: unknown;
  readonly effect?: unknown;
  readonly hook?: string;
  readonly version?: number;
  readonly state?: "on" | "off";
  readonly tenants?: readonly string[];
  readonly sources?: readonly string[];
}): Promise<{ id: string; version: number }> {
  const id = newId("rul");
  const version = rule.version ?? 1;
  const hook = rule.hook ?? "post-action";
  const conditions = JSON.stringify(rule.conditions);
  const effect = JSON.stringify(rule.effect ?? { block_carrier: {} });
  const allTenants = (rule.tenants ?? []).length === 0;
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until) VALUES (${id}, 'test', ${rule.state ?? "on"}, ${version}, ${hook},
    ${conditions}::jsonb, ${effect}::jsonb, 10, ${allTenants}, NULL, NULL)`.execute(migrator);
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until, reason) VALUES (${id}, ${version}, ${hook}, ${conditions}::jsonb,
    ${effect}::jsonb, 10, ${allTenants}, NULL, NULL, 'Written by the test')`.execute(migrator);
  for (const tenantId of rule.tenants ?? []) {
    await sql`INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id)
      VALUES (${id}, ${version}, ${tenantId})`.execute(migrator);
  }
  for (const sourceId of rule.sources ?? []) {
    await sql`INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id)
      VALUES (${id}, ${version}, 'condition', ${sourceId})`.execute(migrator);
  }
  return { id, version };
}

/** Writes an active tenant of `schema` with a server key; answers its id and key. */
async function insertTenant(
  key: "alpha" | "beta",
  name: string,
): Promise<{ readonly id: string; readonly sk: string }> {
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
  const sk = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: id,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: sk.slice(0, 14),
      key_hash: hashApiKey(sk, testApiCredentials().pepper),
      last4: sk.slice(-4),
    })
    .execute();
  return { id, sk };
}

/** The supply source of a tenant's Amadeus test connection and its current supply id, as the builders wrote them. */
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

/** Every platform row the file starts from: the Velexis account, alpha on it, beta on its own account. */
async function writePlatformRows(): Promise<void> {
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
  const writer = { migrator, publisher: redis.client, keys };
  const a = await insertTenant("alpha", "Alpha Travel");
  const alphaConnection = await setAmadeusConnection(writer, {
    tenantId: a.id,
    source: "velexis",
    amadeusAccountId: accountId,
    officeIds: [`NCE1A${randomBytes(2).toString("hex").toUpperCase()}`],
  });
  alpha = { ...a, schema: "tenant_alpha", ...(await sourceOf(alphaConnection)) };
  const b = await insertTenant("beta", "Beta Trips");
  const betaConnection = await setAmadeusConnection(writer, {
    tenantId: b.id,
    source: "tenant",
    officeIds: [`PAR1A${randomBytes(2).toString("hex").toUpperCase()}`],
    own: {
      baseUrl: stub.url,
      clientId: "own-client-obe191",
      clientSecret: randomBytes(24).toString("base64url"),
    },
  });
  beta = { ...b, schema: "tenant_beta", ...(await sourceOf(betaConnection)) };
}

const tenantDb = () => createTenantDb(otaPool, { appEnv: "test" });

/**
 * Searches as `tenant` (MAD to ORY on a day of its own) with an empty Redis; answers the response, the search's
 * `flight_search_sources` rows and its stored offers by Amadeus offer id.
 */
async function search(tenant: Tenant) {
  await redis.client.flushdb();
  day += 1;
  const departure = new Date(Date.UTC(2027, 0, 1 + day)).toISOString().slice(0, 10);
  const res = await request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": tenant.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: departure,
      adults: 1,
    });
  return await tenantTx(tenantDb(), tenant.schema, async (trx) => {
    const row = await trx
      .selectFrom("flight_searches")
      .select(["id", "status", "error_code"])
      .where(sql<boolean>`departure_date = ${departure}::date`)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom("flight_search_sources")
      .select(["supply_id", "outcome", "offers_received", "offers_kept", "offers_dropped"])
      .where("search_id", "=", row.id)
      .execute();
    // The offers can be priced up to 60 days from now (see LAST_TICKETING_DATE).
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", row.id)
      .execute();
    const offers = await trx
      .selectFrom("flight_offers")
      .select(["id", "amadeus_offer_id", "validating_carrier", "marketing_carriers"])
      .where("search_id", "=", row.id)
      .orderBy("amadeus_offer_id")
      .execute();
    return { res, search: row, rows, offers };
  });
}

/** Prices one stored offer as `tenant` with an empty Redis; answers the response and the offer's priced offers. */
async function price(tenant: Tenant, offerId: string) {
  await redis.client.flushdb();
  const res = await request(api.server)
    .post("/v1/priced-offers")
    .set({ "X-Api-Key": tenant.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
    .send({ offerIds: [offerId], include: [] });
  const priced = await tenantTx(tenantDb(), tenant.schema, (trx) =>
    trx.selectFrom("priced_offers").select("id").where("offer_id", "=", offerId).execute(),
  );
  return { res, priced };
}

/** The stored offer of `tenant`'s search with the Amadeus offer id `amadeusId`. */
function offerOf(found: Awaited<ReturnType<typeof search>>, amadeusId: keyof typeof STUB_OFFERS): string {
  const offer = found.offers.find(({ amadeus_offer_id: id }) => id === amadeusId);
  if (offer === undefined) {
    throw new Error(`offer ${amadeusId} was not stored`);
  }
  return offer.id;
}

/** Switches every rule of the file off, so a test starts from none. */
async function switchRulesOff(): Promise<void> {
  await migrator.updateTable("platform.supply_rules").set({ state: "off" }).execute();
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
  // Any credential pair: the Velexis account's and beta's own reach the same stub.
  stub = await startAmadeusStub();
  await writePlatformRows();
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  for (const [schema, name] of [
    ["tenant_alpha", "Alpha Travel"],
    ["tenant_beta", "Beta Trips"],
  ] as const) {
    await tenantTx(tenantDb(), schema, async (trx) => {
      await seedStorefrontSettings(trx, { name, defaultCurrency: "EUR", defaultLocale: "en" });
      await seedDefaultMarkupRule(trx);
    });
  }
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
afterEach(() => vi.restoreAllMocks());

describe("Velexis's carrier rules at post-action (OBE-191)", () => {
  it("[OBE-191 AC1] every carrier is on without a rule: each tenant's search stores all five offers and drops none", async () => {
    for (const tenant of [alpha, beta]) {
      const found = await search(tenant);
      expect([found.res.status, found.res.body.error?.code]).toEqual([201, undefined]);
      expect(found.rows).toEqual([
        { supply_id: tenant.supplyId, outcome: "ok", offers_received: 5, offers_kept: 5, offers_dropped: 0 },
      ]);
      expect(found.offers.map(({ validating_carrier: carrier }) => carrier)).toEqual(
        Object.values(STUB_OFFERS),
      );
    }
  });

  it("[OBE-191 AC2] a rule that blocks a carrier removes its offers of the Velexis source, counted as dropped, and never those of the OTA's own account", async () => {
    const rule = await insertRule({ conditions: { carriers: ["IB"] } });
    const velexis = await search(alpha);
    expect([velexis.res.status, velexis.res.body.error?.code]).toEqual([201, undefined]);
    expect(velexis.rows).toEqual([
      { supply_id: alpha.supplyId, outcome: "ok", offers_received: 5, offers_kept: 4, offers_dropped: 1 },
    ]);
    expect(velexis.offers.map(({ amadeus_offer_id: id }) => id)).toEqual(["1", "3", "4", "5"]);
    expect(velexis.offers.flatMap(({ marketing_carriers: carriers }) => carriers)).not.toContain("IB");
    // The answer names no rule.
    expect(JSON.stringify(velexis.res.body)).not.toContain(rule.id);
    // The OTA on its own account keeps every offer (rule-ownership).
    const own = await search(beta);
    expect(own.rows).toEqual([
      { supply_id: beta.supplyId, outcome: "ok", offers_received: 5, offers_kept: 5, offers_dropped: 0 },
    ]);
    expect(own.offers.map(({ validating_carrier: carrier }) => carrier)).toContain("IB");
  });

  it("a rule that names the Velexis source blocks its offers; one that names the OTA's own source is refused and blocks nothing", async () => {
    await insertRule({ conditions: { carriers: ["AF"] }, sources: [alpha.sourceId] });
    const named = await search(alpha);
    expect(named.rows[0]).toMatchObject({ offers_kept: 3, offers_dropped: 2 });
    expect(named.offers.map(({ amadeus_offer_id: id }) => id)).toEqual(["1", "2", "3"]);
    await switchRulesOff();
    // The reader refuses a rule whose source is not a Velexis source of the environment: it is never applied.
    await insertRule({ conditions: { carriers: ["IB"] }, sources: [beta.sourceId] });
    for (const tenant of [alpha, beta]) {
      expect((await search(tenant)).rows[0]).toMatchObject({ offers_kept: 5, offers_dropped: 0 });
    }
  });

  it("matches the offer's route and departure date, and a condition post-action cannot read matches nothing", async () => {
    const cases: ReadonlyArray<readonly [conditions: Record<string, unknown>, dropped: number]> = [
      [{ carriers: ["IB"], origins: ["MAD"], destinations: ["ORY"] }, 1],
      [{ carriers: ["IB"], destinations: ["CDG"] }, 0],
      // The stub's offers depart on 2027-01-15, whatever day the search asks for: the offer's date is matched.
      [{ carriers: ["IB"], travelDateFrom: "2027-01-15", travelDateTo: "2027-01-15" }, 1],
      [{ carriers: ["IB"], travelDateTo: "2027-01-14" }, 0],
      [{ carriers: ["IB"], cabins: ["ECONOMY"] }, 0],
    ];
    for (const [conditions, dropped] of cases) {
      await switchRulesOff();
      await insertRule({ conditions });
      const found = await search(alpha);
      expect([JSON.stringify(conditions), found.rows[0]?.offers_dropped]).toEqual([
        JSON.stringify(conditions),
        dropped,
      ]);
    }
  });

  it("[OBE-191 AC2] a priced offer of a blocked carrier is refused at Price with 409 SOLD_OUT and nothing is stored as priced", async () => {
    // Searched before the rule: the Iberia offer is stored.
    const velexis = await search(alpha);
    const own = await search(beta);
    const rule = await insertRule({ conditions: { carriers: ["IB"] } });
    const refused = await price(alpha, offerOf(velexis, "2"));
    expect([refused.res.status, refused.res.body.error?.code]).toEqual([409, "SOLD_OUT"]);
    expect(refused.priced).toEqual([]);
    expect(JSON.stringify(refused.res.body)).not.toContain(rule.id);
    // Another carrier of the same source is priced and stored.
    const other = await price(alpha, offerOf(velexis, "4"));
    expect([other.res.status, other.priced]).toEqual([201, [{ id: other.res.body.id }]]);
    // The OTA's own account still sells the carrier.
    const ownPriced = await price(beta, offerOf(own, "2"));
    expect([ownPriced.res.status, ownPriced.priced.length]).toEqual([201, 1]);
  });

  it("a rule read that fails at post-action fails Price and Search closed with 503", async () => {
    const found = await search(alpha);
    await insertRule({ conditions: { carriers: ["IB"] } });
    const repository = api.app.get(PlatformReadRepository, { strict: false });
    vi.spyOn(repository, "velexisSupplyRules").mockRejectedValue(
      new Error(`platform read failed ${randomUUID()}`),
    );
    const failed = await price(alpha, offerOf(found, "4"));
    expect([failed.res.status, failed.res.body.error?.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    expect(failed.priced).toEqual([]);
    vi.restoreAllMocks();
    // Search: the selection's read at pre-action succeeds, the carrier rules' read at post-action fails.
    const cache = api.app.get(PlatformCache, { strict: false });
    const original = cache.velexisSupplyRules.bind(cache);
    vi.spyOn(cache, "velexisSupplyRules")
      .mockImplementationOnce(original)
      .mockRejectedValue(new Error(`platform read failed ${randomUUID()}`));
    const closed = await search(alpha);
    expect([closed.res.status, closed.res.body.error?.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    expect(closed.search).toMatchObject({ status: "failed", error_code: "SERVICE_UNAVAILABLE" });
    expect(closed.offers).toEqual([]);
  });
});
