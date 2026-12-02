// The supplier selection at Search's pre-action against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-190 steps 1
// to 7; multi-supplier plan §4.3, plan key E8-04; OADR-0019 items 13, in its Velexis part, and 14). Velexis's rules
// are written as velexis_migrator, the platform's owner, as the platform admin's service writes them (PBE-089), and
// the API applies them through `VelexisSupplyRulesReader` and the platform cache: a matching rule with the effect
// "exclude a source" removes its source from a search (no adapter call; the search's `flight_search_sources` row is
// `skipped` with the rule's id and version), rules match by origin, destination, travel dates and airline in priority
// order, a rule that is off, outside its window, of the other environment or for another OTA changes nothing, a Velexis
// rule never removes a source of the OTA's own account, and a rule read that fails fails the search closed.
//
// The platform rows are written through X-075's builders (the lead's ruling S18): the Velexis test Amadeus account with
// `insertAmadeusAccountRow`, alpha's connection on it and beta's own connection with `setAmadeusConnection`, which
// writes each source. The rules (no builder) are written inline, as X-075's grep allows. Only the Amadeus adapter is
// registered, so each tenant has one source: alpha's is Velexis's, beta's its own. The stub accepts any credential pair,
// so beta's own client id reaches the same stub. Before each search the test's Redis is emptied, so neither a cached
// rule list nor a single-flight key of an earlier search answers it.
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
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** Buckets large enough for the searches of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class RulesSelectionLimitsModule {}
  return {
    module: RulesSelectionLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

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

/** Writes a rule as velexis_migrator, as PBE-089's service writes it: the rule, its version and its rows. */
async function insertRule(rule: {
  readonly conditions: unknown;
  readonly effect?: unknown;
  readonly hook?: string;
  readonly priority?: number;
  readonly version?: number;
  readonly state?: "on" | "off";
  readonly environment?: "test" | "live";
  readonly activeFrom?: Date | null;
  readonly activeUntil?: Date | null;
  readonly tenants?: readonly string[];
  readonly sources?: readonly string[];
}): Promise<{ id: string; version: number }> {
  const id = newId("rul");
  const version = rule.version ?? 1;
  const hook = rule.hook ?? "pre-action";
  const conditions = JSON.stringify(rule.conditions);
  const effect = JSON.stringify(rule.effect ?? { exclude_source: {} });
  const priority = rule.priority ?? 10;
  const allTenants = (rule.tenants ?? []).length === 0;
  const activeFrom = rule.activeFrom ?? null;
  const activeUntil = rule.activeUntil ?? null;
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until) VALUES (${id}, ${rule.environment ?? "test"}, ${rule.state ?? "on"},
    ${version}, ${hook}, ${conditions}::jsonb, ${effect}::jsonb, ${priority}, ${allTenants}, ${activeFrom},
    ${activeUntil})`.execute(migrator);
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until, reason) VALUES (${id}, ${version}, ${hook}, ${conditions}::jsonb,
    ${effect}::jsonb, ${priority}, ${allTenants}, ${activeFrom}, ${activeUntil}, 'Written by the test')`.execute(
    migrator,
  );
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
      clientId: "own-client-obe190",
      clientSecret: randomBytes(24).toString("base64url"),
    },
  });
  beta = { ...b, schema: "tenant_beta", ...(await sourceOf(betaConnection)) };
}

/** The request of one search: MAD to ORY on a day of its own, with the members given. */
function searchBody(members: Record<string, unknown> = {}): Record<string, unknown> {
  day += 1;
  const departure = new Date(Date.UTC(2027, 0, 1 + day)).toISOString().slice(0, 10);
  return {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: departure,
    adults: 1,
    ...members,
  };
}

/** Searches as `tenant` with an empty Redis; answers the response and the search's `flight_search_sources` rows. */
async function search(tenant: Tenant, body: Record<string, unknown> = searchBody()) {
  await redis.client.flushdb();
  stub.clearRequests();
  const res = await request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": tenant.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
    .send(body);
  const sources = await tenantTx(createTenantDb(otaPool, { appEnv: "test" }), tenant.schema, async (trx) => {
    const row = await trx
      .selectFrom("flight_searches")
      .select(["id", "status", "error_code"])
      .where(sql<boolean>`departure_date = ${body["departureDate"] as string}::date`)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom("flight_search_sources")
      .select(["supplier", "supply_id", "outcome", "skip_reason"])
      .where("search_id", "=", row.id)
      .execute();
    return { search: row, rows };
  });
  const offerCalls = stub
    .requests()
    .filter(({ operation }) => operation !== undefined && operation !== "oauth2Token");
  return { res, ...sources, offerCalls };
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
    await tenantTx(createTenantDb(otaPool, { appEnv: "test" }), schema, async (trx) => {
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

describe("Velexis's rules select the suppliers of a search at pre-action (OBE-190)", () => {
  it("without a rule, each tenant's search calls its source and records it ok", async () => {
    for (const tenant of [alpha, beta]) {
      const { res, rows, offerCalls } = await search(tenant);
      expect([res.status, res.body.error?.code]).toEqual([201, undefined]);
      expect(rows).toEqual([
        { supplier: "amadeus", supply_id: tenant.supplyId, outcome: "ok", skip_reason: null },
      ]);
      expect(offerCalls.map(({ operation }) => operation)).toEqual(["getFlightOffers"]);
    }
  });

  it("[OBE-190 AC1] a matching rule removes its source: zero adapter calls, skipped with the rule's id and version, and 424 when no source is left", async () => {
    const rule = await insertRule({
      conditions: { origins: ["MAD"] },
      version: 3,
      sources: [alpha.sourceId],
    });
    const { res, search: row, rows, offerCalls } = await search(alpha);
    expect([res.status, res.body.error?.code]).toEqual([424, "SUPPLIER_NOT_CONFIGURED"]);
    expect(offerCalls).toEqual([]);
    expect(row).toMatchObject({ status: "failed", error_code: "SUPPLIER_NOT_CONFIGURED" });
    expect(rows).toEqual([
      {
        supplier: "amadeus",
        supply_id: alpha.supplyId,
        outcome: "skipped",
        skip_reason: `rule:${rule.id}@3`,
      },
    ]);
    // The answer names no rule: neither its id nor its version.
    expect(JSON.stringify(res.body)).not.toContain(rule.id);
    expect(JSON.stringify(res.body)).not.toContain("rul_");
  });

  it("[OBE-190 AC2] rules match by origin, destination, travel dates and airline", async () => {
    const cases: ReadonlyArray<{
      readonly conditions: Record<string, unknown>;
      readonly matching: Record<string, unknown>;
      readonly other: Record<string, unknown>;
    }> = [
      {
        conditions: { origins: ["MAD"] },
        matching: {},
        other: { originLocationCode: "BCN" },
      },
      {
        conditions: { destinations: ["ORY"] },
        matching: {},
        other: { destinationLocationCode: "CDG" },
      },
      {
        conditions: { travelDateFrom: "2027-06-01", travelDateTo: "2027-06-30" },
        matching: { departureDate: "2027-06-15" },
        other: { departureDate: "2027-07-15" },
      },
      {
        conditions: { carriers: ["IB"] },
        matching: { includedAirlineCodes: ["IB", "AF"] },
        other: { includedAirlineCodes: ["AF"] },
      },
    ];
    for (const { conditions, matching, other } of cases) {
      await switchRulesOff();
      const rule = await insertRule({ conditions, sources: [alpha.sourceId] });
      const removed = await search(alpha, searchBody(matching));
      expect([JSON.stringify(conditions), removed.res.status]).toEqual([JSON.stringify(conditions), 424]);
      expect(removed.rows[0]).toMatchObject({ outcome: "skipped", skip_reason: `rule:${rule.id}@1` });
      expect(removed.offerCalls).toEqual([]);
      const kept = await search(alpha, searchBody(other));
      expect([JSON.stringify(conditions), kept.res.status]).toEqual([JSON.stringify(conditions), 201]);
      expect(kept.rows[0]).toMatchObject({ outcome: "ok", skip_reason: null });
    }
  });

  it("[OBE-190 AC2] the first matching rule by priority removes the source and names itself", async () => {
    await insertRule({ conditions: { origins: ["MAD"] }, priority: 30, version: 2 });
    const first = await insertRule({ conditions: { destinations: ["ORY"] }, priority: 5, version: 4 });
    await insertRule({ conditions: {}, priority: 10, sources: [alpha.sourceId] });
    const { res, rows } = await search(alpha);
    expect(res.status).toBe(424);
    expect(rows[0]).toMatchObject({ outcome: "skipped", skip_reason: `rule:${first.id}@4` });
  });

  it("[OBE-190 AC2] a rule that is off, outside its window, of the other environment or for another OTA changes nothing", async () => {
    const hour = 3_600_000;
    await insertRule({ conditions: { origins: ["MAD"] }, state: "off" });
    await insertRule({ conditions: { origins: ["MAD"] }, activeFrom: new Date(Date.now() + 24 * hour) });
    await insertRule({ conditions: { origins: ["MAD"] }, activeUntil: new Date(Date.now() - hour) });
    await insertRule({ conditions: { origins: ["MAD"] }, environment: "live" });
    await insertRule({ conditions: { origins: ["MAD"] }, tenants: [beta.id] });
    // Not a rule of the pre-action hook's "exclude a source": a deadline and a post-action rule remove nothing.
    await insertRule({ conditions: {}, effect: { set_deadline: { milliseconds: 25_000 } } });
    await insertRule({
      conditions: { carriers: ["IB"] },
      hook: "post-action",
      effect: { block_carrier: {} },
    });
    const { res, rows, offerCalls } = await search(alpha);
    expect([res.status, res.body.error?.code]).toEqual([201, undefined]);
    expect(rows).toEqual([
      { supplier: "amadeus", supply_id: alpha.supplyId, outcome: "ok", skip_reason: null },
    ]);
    expect(offerCalls.map(({ operation }) => operation)).toEqual(["getFlightOffers"]);
    // A rule inside its window and for alpha by name applies.
    const named = await insertRule({
      conditions: { origins: ["MAD"] },
      activeFrom: new Date(Date.now() - hour),
      activeUntil: new Date(Date.now() + hour),
      tenants: [alpha.id],
    });
    const removed = await search(alpha);
    expect(removed.rows[0]).toMatchObject({ outcome: "skipped", skip_reason: `rule:${named.id}@1` });
  });

  it("[OBE-190 AC3] a Velexis rule never removes a source of the OTA's own account", async () => {
    const everyOta = await insertRule({ conditions: { origins: ["MAD"] } });
    // The OTA on its own account keeps its source and its offers.
    const own = await search(beta);
    expect([own.res.status, own.res.body.error?.code]).toEqual([201, undefined]);
    expect(own.rows).toEqual([
      { supplier: "amadeus", supply_id: beta.supplyId, outcome: "ok", skip_reason: null },
    ]);
    expect(own.offerCalls.map(({ operation }) => operation)).toEqual(["getFlightOffers"]);
    // The same rule removes the Velexis source of an OTA on Velexis's account.
    const velexis = await search(alpha);
    expect(velexis.rows[0]).toMatchObject({ outcome: "skipped", skip_reason: `rule:${everyOta.id}@1` });
    // A rule that names the own source is refused by the reader (not a Velexis source) and applies to no one.
    await switchRulesOff();
    await insertRule({ conditions: { origins: ["MAD"] }, sources: [beta.sourceId] });
    expect((await search(beta)).rows[0]).toMatchObject({ outcome: "ok", skip_reason: null });
  });

  it("a rule read that fails fails the search closed: 503, no adapter call", async () => {
    await insertRule({ conditions: { destinations: ["CDG"] } });
    const repository = api.app.get(PlatformReadRepository, { strict: false });
    const read = vi
      .spyOn(repository, "velexisSupplyRules")
      .mockRejectedValue(new Error(`platform read failed ${randomUUID()}`));
    const { res, search: row, rows, offerCalls } = await search(alpha);
    expect([res.status, res.body.error?.code]).toEqual([503, "SERVICE_UNAVAILABLE"]);
    expect(read).toHaveBeenCalled();
    expect(offerCalls).toEqual([]);
    expect(row).toMatchObject({ status: "failed", error_code: "SERVICE_UNAVAILABLE" });
    expect(rows).toEqual([
      { supplier: "amadeus", supply_id: alpha.supplyId, outcome: "failed", skip_reason: null },
    ]);
  });
});
