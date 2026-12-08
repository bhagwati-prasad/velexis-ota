// Velexis's rules for the shares, the deadlines, the preferred source and the minimum saving against PostgreSQL 16 and
// Redis 7 (OBE-193 steps 1 to 6; multi-supplier plan §4.3, plan key E8-07; OADR-0019 items 3, 8, 11, 13 in its Velexis
// part, and 14). The rules are written as velexis_migrator, the platform's owner, as the platform admin's service
// writes them (PBE-089), and the engine reads them as velexis_ota_app through `VelexisSupplyRulesReader` and the
// platform cache, with the API's real handlers bound (the supplier selection and the carrier rules) and the API's
// settings resolver (`SearchSettingsRules`): a search uses a rule's share per source, deadline, preferred source and
// minimum saving, and without a rule the defaults; a rule outside its window, of the other environment or for another
// OTA changes nothing; a source of the OTA's own account is held to no Velexis deadline and keeps the merge's defaults;
// a rule read that fails fails the search closed.
//
// Two sources: Velexis's Amadeus account and Velexis's PKFare account, each with its `velexis` source and supply id,
// written through X-075's builders (`insertAmadeusAccountRow`, `insertSupplierAccountRow`; the lead's ruling S18), and
// beta's own Amadeus connection through `setAmadeusConnection`, which writes its source through the same builders. The
// rules (no builder) are written inline, as X-075's grep allows. Only the Amadeus adapter is registered in the API and
// no PKFare stub answers a search, so the engine runs here over a directory of two fake adapters named after the two
// suppliers (test/supply/fake-adapter.ts), whose sources carry the supply ids the builders wrote: the rules, their read,
// the ownership reads and the cache are the real ones. Before each search the test's Redis is emptied, so no cached rule
// list answers it.
import { randomBytes } from "node:crypto";
import { encryptValue, type KeyProvider } from "@velexis/crypto";
import { createPlatformDb, createPool, sql, type Kysely, type PlatformDatabase } from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import type { PinoLogger } from "nestjs-pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import type { SourceDirectory } from "../../../src/supply/engine/routing";
import { HOOK_FAILED_EVENT, SupplyEngine, type SearchAnswer } from "../../../src/supply/engine/supply-engine";
import type { NeutralOffer, SearchQuery } from "../../../src/supply/interface";
import type { SupplySource } from "../../../src/supply/registry/supply-registry";
import { CarrierRules } from "../../../src/supply/rules/carrier-rules";
import { SEARCH_SETTINGS, SearchSettingsRules } from "../../../src/supply/rules/search-settings";
import { SupplierSelection } from "../../../src/supply/rules/supplier-selection";
import { VelexisSupplyRulesReader } from "../../../src/supply/rules/velexis-rules.reader";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import { insertAmadeusAccountRow, insertSupplierAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testKeyProvider } from "../../helpers/api-env";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../supply/fake-adapter";

interface Source {
  readonly sourceId: string;
  readonly supplyId: string;
}

let db: TestDatabase;
let redis: TestRedis;
let keys: KeyProvider;
let migratorPool: ReturnType<typeof createPool>;
let otaPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let alphaId: string;
let betaId: string;
/** Velexis's Amadeus and PKFare sources of the test environment. */
let amadeus: Source;
let pkfare: Source;
/** Beta's own Amadeus source. */
let betaOwn: Source;
let cache: PlatformCache;
let reader: VelexisSupplyRulesReader;

/** A logger that writes nothing and records the error events. */
function quietLogger() {
  const errors: unknown[][] = [];
  const logger = {
    setContext: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (...args: unknown[]) => {
      errors.push(args);
    },
  };
  return { logger: logger as unknown as PinoLogger, errors };
}

/** Writes a rule at version 1 as velexis_migrator, as PBE-089's service writes it: the rule, its version and its rows. */
async function insertRule(rule: {
  readonly hook: "pre-action" | "post-merge";
  readonly effect: unknown;
  readonly conditions?: unknown;
  readonly priority?: number;
  readonly environment?: "test" | "live";
  readonly activeFrom?: Date | null;
  readonly activeUntil?: Date | null;
  readonly tenants?: readonly string[];
  readonly sources?: ReadonlyArray<readonly ["condition" | "preferred", string]>;
}): Promise<string> {
  const id = newId("rul");
  const conditions = JSON.stringify(rule.conditions ?? {});
  const effect = JSON.stringify(rule.effect);
  const priority = rule.priority ?? 10;
  const allTenants = (rule.tenants ?? []).length === 0;
  const activeFrom = rule.activeFrom ?? null;
  const activeUntil = rule.activeUntil ?? null;
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until) VALUES (${id}, ${rule.environment ?? "test"}, 'on', 1, ${rule.hook},
    ${conditions}::jsonb, ${effect}::jsonb, ${priority}, ${allTenants}, ${activeFrom}, ${activeUntil})`.execute(
    migrator,
  );
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, active_from, active_until, reason) VALUES (${id}, 1, ${rule.hook}, ${conditions}::jsonb,
    ${effect}::jsonb, ${priority}, ${allTenants}, ${activeFrom}, ${activeUntil}, 'Written by the test')`.execute(
    migrator,
  );
  for (const tenantId of rule.tenants ?? []) {
    await sql`INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id)
      VALUES (${id}, 1, ${tenantId})`.execute(migrator);
  }
  for (const [role, sourceId] of rule.sources ?? []) {
    await sql`INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id)
      VALUES (${id}, 1, ${role}, ${sourceId})`.execute(migrator);
  }
  return id;
}

const shareRule = (percent: number, source: Source, more: Partial<Parameters<typeof insertRule>[0]> = {}) =>
  insertRule({
    hook: "post-merge",
    effect: { set_share: { percent } },
    sources: [["condition", source.sourceId]],
    ...more,
  });

const deadlineRule = (milliseconds: number, more: Partial<Parameters<typeof insertRule>[0]> = {}) =>
  insertRule({ hook: "pre-action", effect: { set_deadline: { milliseconds } }, ...more });

const preferRule = (
  preferred: Source,
  minimumSaving: string,
  currency = "EUR",
  more: Partial<Parameters<typeof insertRule>[0]> = {},
) =>
  insertRule({
    hook: "post-merge",
    effect: { prefer_source: { minimumSaving, currency } },
    sources: [["preferred", preferred.sourceId]],
    ...more,
  });

/** Writes an active tenant; answers its id. */
async function insertTenant(key: string, name: string): Promise<string> {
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
  return id;
}

/** The supply source of a connection and its current supply id, as the builders wrote them. */
async function sourceOfConnection(connectionId: string): Promise<Source> {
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

/** Every platform row the file starts from: the two Velexis accounts with their sources, alpha on Velexis's Amadeus
 * account and beta on its own. */
async function writePlatformRows(): Promise<void> {
  const accountId = newId("ama");
  const secret = await encryptValue(randomBytes(24).toString("base64url"), {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  const account = await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: `velexis-test-${randomBytes(4).toString("hex")}`,
    client_secret_ciphertext: secret.ciphertext,
    encryption_key_id: secret.kekId,
    status: "active",
  });
  const pkfareId = newId("sac");
  const key = await encryptValue(`made-up-partner-key-${randomBytes(4).toString("hex")}`, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${pkfareId}`,
    keys,
  });
  const written = await insertSupplierAccountRow(migrator, {
    id: pkfareId,
    supplier_id: "pkfare",
    environment: "test",
    host: "https://127.0.0.1:9",
    partner_id: "made-up-partner-193",
    partner_key_ciphertext: key.ciphertext,
    encryption_key_id: key.kekId,
    status: "active",
    wallet_currency: "EUR",
  });
  pkfare = { sourceId: written.sourceId, supplyId: written.supplyId };
  alphaId = await insertTenant("alpha", "Alpha Travel");
  betaId = await insertTenant("beta", "Beta Trips");
  const writer = { migrator, publisher: redis.client, keys };
  amadeus = await sourceOfConnection(
    await setAmadeusConnection(writer, {
      tenantId: alphaId,
      source: "velexis",
      amadeusAccountId: account.id,
      officeIds: [`NCE1A${randomBytes(2).toString("hex").toUpperCase()}`],
    }),
  );
  betaOwn = await sourceOfConnection(
    await setAmadeusConnection(writer, {
      tenantId: betaId,
      source: "tenant",
      officeIds: [`PAR1A${randomBytes(2).toString("hex").toUpperCase()}`],
      own: {
        baseUrl: "https://127.0.0.1:9",
        clientId: "own-client-obe193",
        clientSecret: randomBytes(24).toString("base64url"),
      },
    }),
  );
}

const QUERY: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: "2027-03-15",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
};

/**
 * The engine of the API's handlers and settings resolver, over the fake sources `amadeus` (first in the registry) and
 * `pkfare` of `tenantId`: Velexis's two sources for alpha, beta's own Amadeus source and Velexis's PKFare for beta.
 */
function engineFor(tenantId: string, declaredMs?: number) {
  const options = declaredMs === undefined ? {} : { searchDeadlineMs: declaredMs };
  const a = new FakeAdapter({ supplier: "amadeus", ...options });
  const p = new FakeAdapter({ supplier: "pkfare", ...options });
  const own = tenantId === betaId;
  const sources: SupplySource[] = [
    Object.freeze({
      supplier: "amadeus",
      supplyId: own ? betaOwn.supplyId : amadeus.supplyId,
      tenantId,
      environment: "test",
      connectionId: "sc_amadeus",
    }),
    Object.freeze({
      supplier: "pkfare",
      supplyId: pkfare.supplyId,
      tenantId,
      environment: "test",
      connectionId: "sc_pk",
    }),
  ];
  const directory: SourceDirectory = {
    sources: () => Promise.resolve({ sources, notOn: [] }),
    adapter: (supplier: string) => (supplier === "amadeus" ? a : p),
  };
  const clock = new Clock();
  const { logger, errors } = quietLogger();
  const selection = new SupplierSelection(reader, cache, clock);
  const carriers = new CarrierRules(reader, cache, clock);
  const engine = new SupplyEngine(
    directory,
    [selection.binding, ...carriers.bindings],
    logger,
    new SearchSettingsRules(reader, cache, clock),
  );
  return { a, p, engine, errors };
}

/** A search of `tenantId` with an empty Redis, under the limit `limit`. */
async function search(engine: SupplyEngine, tenantId: string, limit = 10) {
  await redis.client.flushdb();
  const answer = await engine.search(fakeCallContext({ tenantId }), QUERY, undefined, limit);
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

/** `count` offers of `name` in euros, with no like-for-like key. */
const offers = (name: string, count: number): NeutralOffer[] =>
  Array.from({ length: count }, (_, index) =>
    fakeOffer({
      supplierOfferRef: `${name}-${String(index + 1)}`,
      price: { currency: "EUR", total: "400.00", base: "400.00", grandTotal: "400.00", fees: [] },
    }),
  );

/** The fake's one flight with known conditions and the total `total` in euros: like for like across the sources. */
const like = (ref: string, total: string): NeutralOffer =>
  fakeOffer({
    supplierOfferRef: ref,
    price: { currency: "EUR", total, base: total, grandTotal: total, fees: [] },
    refundable: false,
    changeable: true,
  });

const kept = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  (answer.merge ?? []).map(({ source: { supplier }, kept: count }) => [supplier, count]);

const refs = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  answer.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`);

beforeAll(async () => {
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: { error: () => undefined },
    max: 2,
  });
  await writePlatformRows();
  const { logger } = quietLogger();
  cache = new PlatformCache(redis.client, new PlatformReadRepository(createPlatformDb(otaPool)), logger);
  reader = new VelexisSupplyRulesReader(cache, logger);
}, 60_000);

afterAll(async () => {
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

/** Each test starts from no rule. */
beforeEach(async () => {
  await migrator.updateTable("platform.supply_rules").set({ state: "off" }).execute();
});

describe("Velexis's rules set the shares, the deadlines, the preferred source and the minimum saving (OBE-193)", () => {
  it("[OBE-193 AC1] without a rule a search keeps the defaults: equal shares and each source's own deadline", async () => {
    const h = engineFor(alphaId);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) });
    const answer = await search(h.engine, alphaId);
    expect(kept(answer)).toEqual([
      ["amadeus", 5],
      ["pkfare", 5],
    ]);
    expect(h.errors).toEqual([]);
  });

  it("[OBE-193 AC1] [OBE-193 AC4] a rule's share per source, never more than the limit and no price changed", async () => {
    await shareRule(70, amadeus);
    const h = engineFor(alphaId);
    const givenA = offers("a", 10);
    const givenP = offers("p", 10);
    h.a.scriptSearch({ outcome: "ok", offers: givenA });
    h.p.scriptSearch({ outcome: "ok", offers: givenP });
    const answer = await search(h.engine, alphaId);
    expect(kept(answer)).toEqual([
      ["amadeus", 7],
      ["pkfare", 3],
    ]);
    expect(answer.offers).toHaveLength(10);
    // The merged offers are the sources' own: the same objects, so the same prices.
    expect(answer.offers.map(({ offer }) => offer)).toEqual([...givenA.slice(0, 7), ...givenP.slice(0, 3)]);
    answer.offers.forEach(({ offer }) => expect([...givenA, ...givenP]).toContain(offer));
  });

  it("[OBE-193 step 4] shares that do not add up to 100 percent pass the unused share on", async () => {
    await shareRule(50, amadeus);
    await shareRule(20, pkfare);
    const h = engineFor(alphaId);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) }, { outcome: "ok", offers: offers("a", 2) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) }, { outcome: "ok", offers: offers("p", 10) });
    expect(kept(await search(h.engine, alphaId))).toEqual([
      ["amadeus", 7],
      ["pkfare", 3],
    ]);
    // A short source's unused place passes on too.
    expect(kept(await search(h.engine, alphaId))).toEqual([
      ["amadeus", 2],
      ["pkfare", 8],
    ]);
  });

  it("[OBE-193 AC2] a source held past a rule's deadline gets timed_out at that deadline", async () => {
    await deadlineRule(1_000, { sources: [["condition", pkfare.sourceId]] });
    const h = engineFor(alphaId, 20_000);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 2) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 2), delayMs: 5_000 });
    const started = Date.now();
    const answer = await search(h.engine, alphaId);
    const waited = Date.now() - started;
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "timed_out"]);
    const late = answer.sources[1] as { error: { code: string }; elapsedMs: number };
    expect(late.error.code).toBe("SUPPLIER_TIMEOUT");
    expect(late.elapsedMs).toBeGreaterThanOrEqual(990);
    expect(waited).toBeLessThan(4_000);
    expect(h.p.callsOf("search.send")[0]?.aborted).toBe(true);
    expect(refs(answer)).toEqual(["amadeus:a-1", "amadeus:a-2"]);
  });

  it("[OBE-193 AC3] with a preferred source and a minimum saving, the other's like-for-like offer wins only when cheaper by at least that saving", async () => {
    await preferRule(amadeus, "10.00");
    for (const { a, p, winner } of [
      { a: "400.00", p: "395.00", winner: "amadeus:a-1" },
      { a: "400.00", p: "390.00", winner: "pkfare:p-1" },
      { a: "400.00", p: "370.00", winner: "pkfare:p-1" },
    ]) {
      const h = engineFor(alphaId);
      h.a.scriptSearch({ outcome: "ok", offers: [like("a-1", a)] });
      h.p.scriptSearch({ outcome: "ok", offers: [like("p-1", p)] });
      expect(refs(await search(h.engine, alphaId))).toEqual([winner]);
    }
  });

  it("a minimum saving in another currency than the search's does not apply: the cheaper offer wins", async () => {
    await preferRule(amadeus, "10.00", "USD");
    const h = engineFor(alphaId);
    h.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "400.00")] });
    h.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "395.00")] });
    expect(refs(await search(h.engine, alphaId))).toEqual(["pkfare:p-1"]);
  });

  it("a rule outside its window, of the other environment or for another OTA changes nothing", async () => {
    const later = new Date(Date.now() + 86_400_000);
    await shareRule(90, amadeus, { activeFrom: later });
    await shareRule(90, amadeus, { activeUntil: new Date(Date.now() - 60_000) });
    await insertRule({ hook: "post-merge", effect: { set_share: { percent: 90 } }, environment: "live" });
    await shareRule(90, amadeus, { tenants: [betaId] });
    await deadlineRule(1_000, { activeFrom: later });
    const h = engineFor(alphaId, 20_000);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10), delayMs: 1_200 });
    const answer = await search(h.engine, alphaId);
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
    expect(kept(answer)).toEqual([
      ["amadeus", 5],
      ["pkfare", 5],
    ]);
  });

  it("rules apply in priority order, and by the search's facts", async () => {
    await shareRule(80, amadeus, { priority: 20 });
    await shareRule(30, amadeus, { priority: 5, conditions: { origins: ["MAD"] } });
    await shareRule(60, amadeus, { priority: 1, conditions: { origins: ["BCN"] } });
    const h = engineFor(alphaId);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) });
    expect(kept(await search(h.engine, alphaId))).toEqual([
      ["amadeus", 3],
      ["pkfare", 7],
    ]);
  });

  it("[rule-ownership] the OTA's own source gets no Velexis deadline, and a search that calls it keeps the merge's defaults", async () => {
    await deadlineRule(1_000);
    await shareRule(90, pkfare);
    await preferRule(pkfare, "50.00");
    const h = engineFor(betaId, 20_000);
    h.a.scriptSearch({
      outcome: "ok",
      offers: [like("a-1", "390.00"), ...offers("a", 10).slice(1)],
      delayMs: 1_200,
    });
    h.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "400.00"), ...offers("p", 10).slice(1)] });
    const answer = await search(h.engine, betaId);
    // beta's own Amadeus source answers after the Velexis rule's deadline: it is not held to it.
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
    // Equal shares, and the cheaper like-for-like offer (the own source's) wins: the Velexis share of 90 percent and
    // the preferred source with its minimum saving of 50 decide nothing here.
    expect(kept(answer)).toEqual([
      ["amadeus", 5],
      ["pkfare", 5],
    ]);
    expect(refs(answer)).toContain("amadeus:a-1");
    expect(refs(answer)).not.toContain("pkfare:p-1");
    // For alpha, whose two sources are Velexis's, the same rules apply.
    const velexis = engineFor(alphaId, 20_000);
    velexis.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "390.00"), ...offers("a", 10).slice(1)] });
    velexis.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "400.00"), ...offers("p", 10).slice(1)] });
    const ruled = await search(velexis.engine, alphaId);
    expect(kept(ruled)).toEqual([
      ["amadeus", 1],
      ["pkfare", 9],
    ]);
    expect(refs(ruled)).toContain("pkfare:p-1");
    expect(refs(ruled)).not.toContain("amadeus:a-1");
  });

  it("[hook-failure-fails-closed] a rule read that fails fails the search closed and names the resolver, never a rule", async () => {
    const ruleId = await deadlineRule(1_000);
    const h = engineFor(alphaId);
    // The supplier selection's read at pre-action succeeds; the settings resolver's read fails.
    const original = cache.velexisSupplyRules.bind(cache);
    vi.spyOn(cache, "velexisSupplyRules")
      .mockImplementationOnce(original)
      .mockRejectedValue(new Error("platform read failed"));
    const answer = await search(h.engine, alphaId);
    expect(answer.offers).toEqual([]);
    expect(
      answer.sources.map((source) => [source.outcome, (source as { error?: { code: string } }).error?.code]),
    ).toEqual([
      ["failed", "SERVICE_UNAVAILABLE"],
      ["failed", "SERVICE_UNAVAILABLE"],
    ]);
    expect(h.a.callsOf("search.send")).toEqual([]);
    expect(h.errors).toEqual([
      [
        expect.objectContaining({ handler: SEARCH_SETTINGS, hook: "pre-action", failure: "threw" }),
        HOOK_FAILED_EVENT,
      ],
    ]);
    expect(JSON.stringify(h.errors)).not.toContain(ruleId);
  });
});
