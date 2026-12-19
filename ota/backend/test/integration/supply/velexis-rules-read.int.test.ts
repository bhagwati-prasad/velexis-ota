// Velexis's supply rules read by the OTA backend against PostgreSQL 16, Redis 7 and the Amadeus stub (PBE-088 steps 2
// to 4 and 6; multi-supplier plan §4.3, plan key E8-03; A14's second sentence: Velexis's rules are invisible to OTAs).
// The rules are written with marker values as velexis_migrator, the platform's owner, as the platform admin's service
// writes them (PBE-089), and read by the API process as velexis_ota_app through `VelexisSupplyRulesReader`: the
// platform cache keeps them under `supply:rules:<tenantId>:<env>` and the platform's `supply_rule` event clears them;
// a rule still matches an offer that carries an old supply id of its source. Nothing applies the rules yet (OBE-190 to
// OBE-193), and no answer of search, price or the console's session and settings operations holds a rule's id, a
// marker or an effect's code.
//
// The platform rows are written as in supply-switch.int.test.ts: the Velexis test Amadeus account with X-075's builder
// (`insertAmadeusAccountRow`), the tenant's connection with `setAmadeusConnection`, which writes its source through the
// same builders (the lead's ruling S18). The rules and a retired supply id (no builder) are written inline, as X-075's
// grep allows, each change followed by the platform's event on `vx:invalidate`.
//
// 2026-12-02 (OBE-190; ruling T): since OBE-190 the API applies the rules with the effect "exclude a source" at Search's
// pre-action (test/integration/supply/rules-selection.int.test.ts proves it), so this file's rule `exclude` (origin
// MAD, alpha's Velexis source) now removes alpha's one source from a search from MAD, which then answers `424`. The
// AC3 test's search, which must succeed to be priced, departs from BCN instead: no rule of the file matches it, and its
// assertions stay as they were.
//
// 2026-12-19 (OBE-192; header only, the lead's reading of the go for wave 90, gap B): two sentences above no longer
// hold. The rules are applied: since OBE-190 and OBE-193 the rules `exclude`, `deadline` and `prefer` of this file, and
// since OBE-192 the price rules at the post-action points of Search and Price apply its rule `adjust` (the carrier IB,
// alpha's Velexis source). So AC3's search from BCN is matched by the rule `adjust`, which raises the stub's IB offer to
// a cost price of its own; the test prices the search's first stored offer, which the rule does not adjust. No answer
// holds a rule's id, a marker or an effect's code all the same (the adjustment, an amount the rule computes, is no
// marker), and every assertion, case and set-up of the file stays as it was.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { encryptValue, hashApiKey, sha256Hex, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
} from "@velexis/db";
import {
  createTestDatabase,
  newSupplyId,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import type { PinoLogger } from "nestjs-pino";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import { matchSupplyRules, supplyRuleFacts } from "../../../src/supply/rules";
import { VelexisSupplyRulesReader } from "../../../src/supply/rules/velexis-rules.reader";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** Values no answer of the OTA backend may hold: in the rules' effects and conditions, and the effects' codes. */
const MARKERS = Object.freeze({
  percentage: "987.6543",
  saving: "4242.4242",
  refusedField: "RULEMARKER7F3A",
});
const EFFECT_CODES = [
  "exclude_source",
  "adjust_price",
  "set_deadline",
  "prefer_source",
  "block_carrier",
  "set_share",
];

const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});

/** Buckets large enough for the searches and the pricing of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class VelexisRulesReadLimitsModule {}
  return {
    module: VelexisRulesReadLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: ReturnType<typeof createPool>;
let otaPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
/** Alpha: an active tenant on the Velexis test account, its source and its current supply id at the start. */
let alpha: { id: string; sk: string; sourceId: string; supplyId: string };
/** The rules written in beforeAll, by name. */
const rules: Record<"exclude" | "adjust" | "deadline" | "prefer" | "refused", string> = {
  exclude: "",
  adjust: "",
  deadline: "",
  prefer: "",
  refused: "",
};

const publish = (event: InvalidationEvent): Promise<unknown> =>
  redis.client.publish(INVALIDATION_CHANNEL, JSON.stringify(event));

/** Writes a rule at version 1 as velexis_migrator, as PBE-089's service writes it. */
async function insertRule(rule: {
  readonly hook: string;
  readonly conditions: unknown;
  readonly effect: unknown;
  readonly priority: number;
  readonly tenants?: readonly string[];
  readonly sources?: ReadonlyArray<readonly ["condition" | "preferred", string]>;
}): Promise<string> {
  const id = newId("rul");
  const conditions = JSON.stringify(rule.conditions);
  const effect = JSON.stringify(rule.effect);
  const allTenants = (rule.tenants ?? []).length === 0;
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants) VALUES (${id}, 'test', 'on', 1, ${rule.hook}, ${conditions}::jsonb, ${effect}::jsonb, ${rule.priority},
    ${allTenants})`.execute(migrator);
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, reason) VALUES (${id}, 1, ${rule.hook}, ${conditions}::jsonb, ${effect}::jsonb, ${rule.priority},
    ${allTenants}, 'Written by the test')`.execute(migrator);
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

/** Every platform row the file starts from. */
async function writePlatformRows(clientId: string, secret: string): Promise<void> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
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
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id: tenantId,
      key: "alpha",
      name: "Alpha Travel",
      status: "active",
      plan_code: "early_access",
      time_zone: "Europe/London",
      storefront_environment: "test",
    })
    .execute();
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
  const { supply_id: supplyId } = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", sourceId)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  const sk = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: sk.slice(0, 14),
      key_hash: hashApiKey(sk, testApiCredentials().pepper),
      last4: sk.slice(-4),
    })
    .execute();
  alpha = { id: tenantId, sk, sourceId, supplyId };

  rules.exclude = await insertRule({
    hook: "pre-action",
    conditions: { origins: ["MAD"] },
    effect: { exclude_source: {} },
    priority: 10,
    sources: [["condition", sourceId]],
  });
  rules.adjust = await insertRule({
    hook: "post-action",
    conditions: { carriers: ["IB"] },
    effect: { adjust_price: { percentage: MARKERS.percentage } },
    priority: 20,
    tenants: [tenantId],
    sources: [["condition", sourceId]],
  });
  rules.deadline = await insertRule({
    hook: "pre-action",
    conditions: {},
    effect: { set_deadline: { milliseconds: 28_765 } },
    priority: 30,
  });
  rules.prefer = await insertRule({
    hook: "post-merge",
    conditions: {},
    effect: { prefer_source: { minimumSaving: MARKERS.saving, currency: "EUR" } },
    priority: 40,
    sources: [["preferred", sourceId]],
  });
  // Refused by the parser (an unknown condition field): skipped and logged by its id, never with its content.
  rules.refused = await insertRule({
    hook: "pre-action",
    conditions: { origins: ["MAD"], note: MARKERS.refusedField },
    effect: { exclude_source: {} },
    priority: 50,
  });
}

/** The reader as a later handler gets it, on the API process's platform cache, with a logger the test reads. */
function reader() {
  const logger = { setContext: vi.fn(), warn: vi.fn() };
  const instance = new VelexisSupplyRulesReader(
    api.app.get(PlatformCache, { strict: false }),
    logger as unknown as PinoLogger,
  );
  return { reader: instance, logger };
}

/** Waits until `key` is gone from Redis (the subscriber applies an event shortly after it is published). */
async function untilGone(key: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await redis.client.exists(key)) === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${key} is still cached`);
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Signs a new owner of alpha in through the OTA admin's portal token (PADR-0007); answers the sign-in and headers. */
async function signInOwner(): Promise<{ signIn: request.Response; headers: Record<string, string> }> {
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
    .values({ id: staffId, tenant_id: alpha.id, account_id: accountId, role: "owner", status: "active" })
    .execute();
  let portalToken = "ptk_";
  for (let index = 0; index < 43; index += 1) {
    portalToken += BASE62[randomInt(BASE62.length)];
  }
  const value = JSON.stringify({
    v: 1,
    accountId,
    tenantId: alpha.id,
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
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (OTA admin rules read test)",
    "X-Velexis-Environment": "test",
  };
  const signIn = await request(api.server)
    .post("/v1/console/auth/sign-in")
    .set({ ...headers, "Idempotency-Key": randomUUID() })
    .send({ grantType: "portal_token", portalToken });
  expect([signIn.status, signIn.body.error?.code]).toEqual([200, undefined]);
  const accessToken = (signIn.body.session as { accessToken: string }).accessToken;
  return { signIn, headers: { ...headers, Authorization: `Bearer ${accessToken}` } };
}

/** What an answer shows a caller: its status, headers and body as text. */
const shown = (res: request.Response): string =>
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
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  await writePlatformRows(clientId, secret);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  await tenantTx(createTenantDb(otaPool, { appEnv: "test" }), "tenant_alpha", async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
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

describe("Velexis's supply rules read by the OTA backend (PBE-088)", () => {
  it("[PBE-088 AC2] reads the rules of the tenant through the platform cache as velexis_ota_app, skips a refused one by its id, and the supply_rule event clears the entry", async () => {
    const { reader: rulesReader, logger } = reader();
    const key = redisKeys.supplyRules(alpha.id, "test").key;

    const first = await rulesReader.rules(alpha.id, "test");
    expect(first.rules.map((rule) => [rule.id, rule.hook, rule.effect.kind])).toEqual([
      [rules.exclude, "pre-action", "exclude_source"],
      [rules.adjust, "post-action", "adjust_price"],
      [rules.deadline, "pre-action", "set_deadline"],
      [rules.prefer, "post-merge", "prefer_source"],
    ]);
    // The sources come back as the source's current supply id.
    expect(first.rules[0]?.conditions).toEqual({ origins: ["MAD"], supplyIds: [alpha.supplyId] });
    expect(first.rules[3]?.effect).toMatchObject({ kind: "prefer_source", supplyId: alpha.supplyId });
    expect(first.refused).toEqual([{ id: rules.refused, reason: 'conditions has the unknown field "note"' }]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(MARKERS.refusedField);
    expect(await redis.client.ttl(key)).toBeGreaterThan(0);
    expect(await redis.client.ttl(key)).toBeLessThanOrEqual(60);

    // A rule is switched off (PBE-089's switch writes it so) and the platform publishes its event: the entry is gone,
    // and the next read answers without it.
    await migrator
      .updateTable("platform.supply_rules")
      .set({ state: "off" })
      .where("id", "=", rules.adjust)
      .execute();
    await publish({ v: 1, type: "supply_rule", id: rules.adjust });
    await untilGone(key);
    const second = await rulesReader.rules(alpha.id, "test");
    expect(second.rules.map((rule) => rule.id)).toEqual([rules.exclude, rules.deadline, rules.prefer]);
    await migrator
      .updateTable("platform.supply_rules")
      .set({ state: "on" })
      .where("id", "=", rules.adjust)
      .execute();
    await publish({ v: 1, type: "supply_rule", id: rules.adjust });
    await untilGone(key);
  });

  it("[PBE-088 AC3] a rule matches an offer that carries an old supply id of its source", async () => {
    // The source's id is rotated (PBE-080 writes it so; a retired id has no builder): the old id keeps naming it.
    const oldId = alpha.supplyId;
    const newIdOfSource = newSupplyId();
    await migrator
      .updateTable("platform.supply_source_ids")
      .set({ retired_at: new Date() })
      .where("supply_id", "=", oldId)
      .execute();
    await migrator
      .insertInto("platform.supply_source_ids")
      .values({ supply_id: newIdOfSource, supply_source_id: alpha.sourceId })
      .execute();
    await publish({ v: 1, type: "supply_source", id: alpha.sourceId });
    await untilGone(redisKeys.supplySource(alpha.sourceId).key);

    const { reader: rulesReader } = reader();
    const { rules: read } = await rulesReader.rules(alpha.id, "test");
    expect(read.find((rule) => rule.id === rules.exclude)?.conditions.supplyIds).toEqual([newIdOfSource]);
    const facts = (supplyId: string | null) =>
      supplyRuleFacts({
        at: new Date(),
        supplyId,
        codes: { origins: ["MAD"], carriers: ["IB"] },
        departureDate: "2027-01-15",
      });
    expect(await rulesReader.currentSupplyIdOf(oldId)).toBe(newIdOfSource);
    expect(
      matchSupplyRules(read, facts(await rulesReader.currentSupplyIdOf(oldId)), "exclude_source").map(
        (r) => r.id,
      ),
    ).toEqual([rules.exclude]);
    // Without the look-up, the old id alone matches no rule that names the source.
    expect(matchSupplyRules(read, facts(oldId), "exclude_source")).toEqual([]);
  });

  it("[PBE-088 AC3] no answer of search, price or the console's session and settings operations holds a rule's id, a marker or an effect's code", async () => {
    // The rules are cached in this process, as a handler of OBE-190 to OBE-193 will read them.
    const { reader: rulesReader } = reader();
    expect((await rulesReader.rules(alpha.id, "test")).rules).toHaveLength(4);

    const answers: Array<[string, request.Response]> = [];
    const search = await request(api.server)
      .post("/v1/flight-searches")
      .set({ "X-Api-Key": alpha.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
      // Ruling T (OBE-190's note of 2026-12-02): from BCN, which the rule `exclude` (origin MAD) does not match.
      .send({ ...SIMPLE, originLocationCode: "BCN", departureDate: "2027-02-11" });
    expect(search.status).toBe(201);
    answers.push(["flights.search", search]);
    const searchId = (search.body as { id: string }).id;
    const read = await request(api.server)
      .get(`/v1/flight-searches/${searchId}`)
      .set({ "X-Api-Key": alpha.sk });
    expect(read.status).toBe(200);
    answers.push(["flights.getSearch", read]);
    const lastTicketingDate = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
    const offer = await tenantTx(createTenantDb(otaPool, { appEnv: "test" }), "tenant_alpha", async (trx) => {
      await trx
        .updateTable("flight_offers")
        .set({
          payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${lastTicketingDate}::text))`,
          last_ticketing_date: lastTicketingDate,
        })
        .where("search_id", "=", searchId)
        .execute();
      return trx
        .selectFrom("flight_offers")
        .select("id")
        .where("search_id", "=", searchId)
        .orderBy("id")
        .executeTakeFirstOrThrow();
    });
    const price = await request(api.server)
      .post("/v1/priced-offers")
      .set({ "X-Api-Key": alpha.sk, "Idempotency-Key": randomBytes(16).toString("hex") })
      .send({ offerIds: [offer.id] });
    expect(price.status).toBe(201);
    answers.push(["flights.price", price]);

    const { signIn, headers } = await signInOwner();
    answers.push(["console.auth.signIn", signIn]);
    for (const [name, path] of [
      ["console.auth.me", "/v1/console/auth/me"],
      ["console.settings.storefront", "/v1/console/settings/storefront"],
      ["console.settings.markupRules", "/v1/console/settings/markup-rules"],
    ] as const) {
      const res = await request(api.server).get(path).set(headers);
      expect([name, res.status]).toEqual([name, 200]);
      answers.push([name, res]);
    }

    const forbidden = [
      ...Object.values(rules),
      "rul_",
      ...Object.values(MARKERS),
      ...EFFECT_CODES,
      "supply_rule",
      alpha.sourceId,
    ];
    for (const [name, res] of answers) {
      const text = shown(res);
      expect([name, forbidden.filter((value) => text.includes(value))]).toEqual([name, []]);
    }
  });
});
