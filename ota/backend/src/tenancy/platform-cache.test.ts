// PlatformCache.invalidate for the `domain` event against an in-memory Redis (FIX-W38-OTA, lead decision (2g) of
// 2026-10-31, second batch): the host's tenant is resolved from the cached `host:<hostname>` entry before it is
// deleted, else from the platform table, and that tenant's storefront.get entries of both environments are dropped
// with it; a host of no tenant drops nothing else. The same against Redis 7 and PostgreSQL 16, with storefront.get
// itself, is in test/integration/tenancy/custom-domains.int.test.ts.
//
// `invalidatedKeys` for the events of the supply registry (X-061): each deletes the one key of its row, `connection`
// also the tenant's `conn:supply:` keys of both environments, none deletes a key of another tenant, supplier,
// environment, source or account, no other event deletes a key of the registry, and no event deletes a `supply:id:`
// key.
//
// The cached Velexis supply rules (PBE-088): `supply:rules:<tenantId>:<env>` for 60 s, an empty list included, and the
// `supply_rule` event's pattern `supply:rules:*`, whose keys of every tenant `invalidate` deletes by SCAN.
import { INVALIDATION_TYPES, type InvalidationEvent, type InvalidationType } from "@velexis/api-types/jobs";
import type { Redis } from "ioredis";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { redisKeys } from "../common/redis/redis.keys";
import {
  PLATFORM_CACHE_FORMAT,
  PlatformCache,
  invalidatedKeys,
  parseVelexisSupplyRules,
} from "./platform-cache";
import type { PlatformReadRepository } from "./platform-read.repository";

const ALPHA = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const BETA = "ten_01M4T9HVE0355QAKGD2AVSQWH2";
const HOST = "book.alpha-travel.example";

/** A Redis of string keys answering the commands PlatformCache sends (GET, SET, DEL, SCAN with a `prefix*` glob). */
function memoryRedis(entries: Readonly<Record<string, string>> = {}) {
  const store = new Map(Object.entries(entries));
  const redis = {
    status: "ready",
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve("OK");
    }),
    del: vi.fn((...keys: string[]) => Promise.resolve(keys.filter((key) => store.delete(key)).length)),
    scan: vi.fn((_cursor: string, _match: "MATCH", glob: string) => {
      const prefix = glob.endsWith("*") ? glob.slice(0, -1) : glob;
      return Promise.resolve(["0", [...store.keys()].filter((key) => key.startsWith(prefix))]);
    }),
  };
  return { redis, store };
}

/** The storefront.get entries of `tenantId`: the default locale's and one more, in both environments. */
function storefrontEntries(tenantId: string): Record<string, string> {
  return Object.fromEntries(
    (["test", "live"] as const).flatMap((environment) =>
      ["und", "fr-FR"].map((locale) => [redisKeys.sf(tenantId, environment, locale).key, "{}"]),
    ),
  );
}

const cachedTenantId = (tenantId: string | null): string =>
  JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value: tenantId });

function harness(
  entries: Readonly<Record<string, string>>,
  storefrontDomainTenantId: () => Promise<string | null>,
) {
  const { redis, store } = memoryRedis(entries);
  const platform = { storefrontDomainTenantId: vi.fn(storefrontDomainTenantId) };
  const logger = { setContext: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const cache = new PlatformCache(
    redis as unknown as Redis,
    platform as unknown as PlatformReadRepository,
    logger as unknown as PinoLogger,
  );
  return { cache, store, platform, logger };
}

const domainEvent: InvalidationEvent = { v: 1, type: "domain", hostname: HOST };

describe("PlatformCache.invalidate: a domain event", () => {
  it("[FIX-W38-OTA AC3] drops the storefront.get entries of the tenant the cached host entry names, in both environments, without a platform read", async () => {
    const { cache, store, platform } = harness(
      {
        [redisKeys.host(HOST).key]: cachedTenantId(ALPHA),
        ...storefrontEntries(ALPHA),
        ...storefrontEntries(BETA),
        [redisKeys.pages(ALPHA, "test", "en").key]: "{}",
      },
      () => Promise.resolve(BETA),
    );

    expect(await cache.invalidate(domainEvent)).toBe(5);

    expect([...store.keys()].sort()).toEqual(
      [...Object.keys(storefrontEntries(BETA)), redisKeys.pages(ALPHA, "test", "en").key].sort(),
    );
    expect(platform.storefrontDomainTenantId).not.toHaveBeenCalled();
  });

  it("[FIX-W38-OTA AC3] resolves the tenant from the platform table when the host is not cached, or cached as unknown", async () => {
    for (const hostEntry of [{}, { [redisKeys.host(HOST).key]: cachedTenantId(null) }]) {
      const { cache, store, platform } = harness(
        { ...hostEntry, ...storefrontEntries(ALPHA), ...storefrontEntries(BETA) },
        () => Promise.resolve(ALPHA),
      );

      await cache.invalidate(domainEvent);

      expect([...store.keys()].sort()).toEqual(Object.keys(storefrontEntries(BETA)).sort());
      expect(platform.storefrontDomainTenantId).toHaveBeenCalledExactlyOnceWith(HOST);
    }
  });

  it("[FIX-W38-OTA AC3] drops nothing but the host entry for a host of no tenant", async () => {
    const { cache, store } = harness(
      { [redisKeys.host(HOST).key]: cachedTenantId(null), ...storefrontEntries(ALPHA) },
      () => Promise.resolve(null),
    );

    expect(await cache.invalidate(domainEvent)).toBe(1);
    expect([...store.keys()].sort()).toEqual(Object.keys(storefrontEntries(ALPHA)).sort());
  });

  it("still deletes the host entry when the platform cannot be read, and logs without the host", async () => {
    const { cache, store, logger } = harness(storefrontEntries(ALPHA), () =>
      Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
    );
    store.set(redisKeys.host(HOST).key, cachedTenantId(null));

    expect(await cache.invalidate(domainEvent)).toBe(1);
    expect(store.has(redisKeys.host(HOST).key)).toBe(false);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.not.objectContaining({ hostname: HOST }),
      "platform_cache.domain_tenant_unavailable",
    );
  });

  it("leaves the storefront.get entries alone on the other events, and counts every invalidation", async () => {
    const { cache, store, platform } = harness(storefrontEntries(ALPHA), () => Promise.resolve(ALPHA));
    const before = cache.invalidationGeneration();

    await cache.invalidate({ v: 1, type: "tenant", id: ALPHA });
    await cache.invalidate({ v: 1, type: "connection", tenantId: ALPHA });

    expect([...store.keys()].sort()).toEqual(Object.keys(storefrontEntries(ALPHA)).sort());
    expect(platform.storefrontDomainTenantId).not.toHaveBeenCalled();
    expect(cache.invalidationGeneration()).toBe(before + 2);
  });
});

// ---- The supply registry (X-061) ---------------------------------------------------------------------------------

const ACCOUNT = "acc_01M4TA0Z9N3QKX8V5B7C2D4E6F";
const AMADEUS_ACCOUNT = "ama_01M4TA5K6M7N8P9Q0R1S2T3V4W";
const SOURCE = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9Y";
const OTHER_SOURCE = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9Z";
const SUPPLIER_ACCOUNT = "sac_01M4TABZ2A3B4C5D6E7F8G9H0J";
const OTHER_SUPPLIER_ACCOUNT = "sac_01M4TABZ2A3B4C5D6E7F8G9H0K";
const SUPPLY_ID = "sup_7K3QX9M2V8TB4N6H";
const SUPPLY_RULE = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
/** The `MATCH` glob of the cached Velexis supply rules of every tenant (PBE-088). */
const SUPPLY_RULES_GLOB = "supply:rules:*";

/** One event of every type, typed by the type, so a new type does not compile until it is listed here. */
const EVENT_OF: { readonly [T in InvalidationType]: Extract<InvalidationEvent, { type: T }> } = {
  tenant: { v: 1, type: "tenant", id: ALPHA },
  domain: { v: 1, type: "domain", hostname: HOST },
  api_key: { v: 1, type: "api_key", prefix: "pk_live_3fA9x2" },
  connection: { v: 1, type: "connection", tenantId: ALPHA },
  membership: { v: 1, type: "membership", accountId: ACCOUNT, tenantId: ALPHA },
  account: { v: 1, type: "account", accountId: ACCOUNT },
  amadeus_account: { v: 1, type: "amadeus_account", id: AMADEUS_ACCOUNT },
  plan: { v: 1, type: "plan", code: "early_access" },
  supplier: { v: 1, type: "supplier", supplierId: "pkfare", environment: "live" },
  supplier_account: { v: 1, type: "supplier_account", id: SUPPLIER_ACCOUNT },
  supply_source: { v: 1, type: "supply_source", id: SOURCE },
  supply_rule: { v: 1, type: "supply_rule", id: SUPPLY_RULE },
};

/** The names of the exact keys an event deletes, sorted. */
const keysOf = (event: InvalidationEvent): string[] =>
  invalidatedKeys(event)
    .keys.map(({ key }) => key)
    .sort();

/** Every key of the supply registry that an event could reach: the targets of EVENT_OF and their neighbours. */
function supplyRegistryKeys() {
  return {
    connSupplyTest: redisKeys.connSupply(ALPHA, "test").key,
    connSupplyLive: redisKeys.connSupply(ALPHA, "live").key,
    otherTenantConnSupply: redisKeys.connSupply(BETA, "live").key,
    supplier: redisKeys.supplier("pkfare", "live").key,
    supplierOtherEnvironment: redisKeys.supplier("pkfare", "test").key,
    otherSupplier: redisKeys.supplier("amadeus", "live").key,
    supplySource: redisKeys.supplySource(SOURCE).key,
    otherSupplySource: redisKeys.supplySource(OTHER_SOURCE).key,
    supplierAccount: redisKeys.supplierAccount(SUPPLIER_ACCOUNT).key,
    otherSupplierAccount: redisKeys.supplierAccount(OTHER_SUPPLIER_ACCOUNT).key,
    supplyId: redisKeys.supplyId(SUPPLY_ID).key,
  };
}

/** Whether `key` is one of the supply registry's keys (`conn:supply:`, `supplier:`, `supply:`). */
const isSupplyRegistryKey = (key: string): boolean => /^(?:conn:supply:|supplier:|supply:)/.test(key);

/** Whether the Redis `MATCH` glob `glob` matches `key`: `*`, `?` and `[…]`, as SCAN reads them. */
function globMatches(glob: string, key: string): boolean {
  const source = glob
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`).test(key);
}

describe("invalidatedKeys: the supply registry (X-061)", () => {
  it("[X-061 AC3] deletes the keys of step 3 and nothing else of the registry", () => {
    const registry = supplyRegistryKeys();
    const expected: Readonly<Record<string, readonly string[]>> = {
      connection: [
        ...(["amadeus", "payment"] as const).flatMap((kind) =>
          (["test", "live"] as const).map((environment) => redisKeys.conn(kind, ALPHA, environment).key),
        ),
        registry.connSupplyTest,
        registry.connSupplyLive,
      ],
      supplier: [registry.supplier],
      supplier_account: [registry.supplierAccount],
      supply_source: [registry.supplySource],
    };
    for (const [type, keys] of Object.entries(expected)) {
      const event = EVENT_OF[type as InvalidationType];
      expect(keysOf(event), type).toEqual([...keys].sort());
      expect(invalidatedKeys(event).patterns, type).toEqual([]);
    }
    // No other type reaches the registry: the other seven delete none of its keys.
    for (const type of INVALIDATION_TYPES) {
      expect(keysOf(EVENT_OF[type]).filter(isSupplyRegistryKey), type).toEqual(
        [...(expected[type] ?? [])].filter(isSupplyRegistryKey).sort(),
      );
    }
  });

  it("[X-061 AC3] never deletes a key of another tenant, supplier, environment, source or account", () => {
    const registry = supplyRegistryKeys();
    const neighbours = [
      registry.otherTenantConnSupply,
      registry.supplierOtherEnvironment,
      registry.otherSupplier,
      registry.otherSupplySource,
      registry.otherSupplierAccount,
      redisKeys.conn("amadeus", BETA, "test").key,
    ];
    for (const type of INVALIDATION_TYPES) {
      const deleted = new Set(keysOf(EVENT_OF[type]));
      expect(
        neighbours.filter((key) => deleted.has(key)),
        type,
      ).toEqual([]);
    }
    // The same event for the neighbour reaches the neighbour only: the keys follow the event's ids.
    expect(keysOf({ v: 1, type: "supplier", supplierId: "pkfare", environment: "test" })).toEqual([
      registry.supplierOtherEnvironment,
    ]);
    expect(keysOf({ v: 1, type: "supplier", supplierId: "amadeus", environment: "live" })).toEqual([
      registry.otherSupplier,
    ]);
    expect(keysOf({ v: 1, type: "supply_source", id: OTHER_SOURCE })).toEqual([registry.otherSupplySource]);
    expect(keysOf({ v: 1, type: "supplier_account", id: OTHER_SUPPLIER_ACCOUNT })).toEqual([
      registry.otherSupplierAccount,
    ]);
    expect(keysOf({ v: 1, type: "connection", tenantId: BETA })).toContain(registry.otherTenantConnSupply);
    expect(keysOf({ v: 1, type: "connection", tenantId: BETA })).not.toContain(registry.connSupplyLive);
  });

  it("[X-061 AC3] never invalidates supply:id:, by key or by pattern, for any type", () => {
    const supplyIdKey = redisKeys.supplyId(SUPPLY_ID).key;
    for (const type of INVALIDATION_TYPES) {
      const { keys, patterns } = invalidatedKeys(EVENT_OF[type]);
      expect(
        keys.filter(({ key }) => key.startsWith("supply:id:")),
        type,
      ).toEqual([]);
      // PBE-088 (ruling T, by design): the `supply_rule` event's pattern of the cached rules, `supply:rules:*`, is the one
      // pattern under `supply:`; the checks below still prove it reaches no supply id.
      expect(
        patterns.filter(
          ({ match }) =>
            (match.startsWith("supply:") && match !== SUPPLY_RULES_GLOB) || match.startsWith("*"),
        ),
        type,
      ).toEqual([]);
      // Whatever its text, no pattern matches a supply id's key or claims it as one of its keys.
      expect(
        patterns.filter(
          (pattern) => globMatches(pattern.match, supplyIdKey) || pattern.keyOf(supplyIdKey) !== undefined,
        ),
        type,
      ).toEqual([]);
    }
    // The glob check itself: a pattern of every key, and one of the registry's prefix, would match.
    expect(globMatches("*", supplyIdKey)).toBe(true);
    expect(globMatches("s?pply:*", supplyIdKey)).toBe(true);
    expect(globMatches("supply:src:*", supplyIdKey)).toBe(false);
  });

  it("[X-061 AC3] deletes them from Redis on invalidate, leaving the neighbours and the supply ids", async () => {
    const registry = supplyRegistryKeys();
    const entries = Object.fromEntries(Object.values(registry).map((key) => [key, "{}"]));
    const { cache, store } = harness(entries, () => Promise.resolve(null));

    expect(await cache.invalidate(EVENT_OF.connection)).toBe(2);
    expect(await cache.invalidate(EVENT_OF.supplier)).toBe(1);
    expect(await cache.invalidate(EVENT_OF.supplier_account)).toBe(1);
    expect(await cache.invalidate(EVENT_OF.supply_source)).toBe(1);
    // Every other type, and the four again, delete nothing more of the registry.
    for (const type of INVALIDATION_TYPES) {
      expect(await cache.invalidate(EVENT_OF[type]), type).toBe(0);
    }

    expect([...store.keys()].sort()).toEqual(
      [
        registry.otherTenantConnSupply,
        registry.supplierOtherEnvironment,
        registry.otherSupplier,
        registry.otherSupplySource,
        registry.otherSupplierAccount,
        registry.supplyId,
      ].sort(),
    );
  });
});

// ---- A supply rule (PBE-089, PBE-088) -----------------------------------------------------------------------------
// PBE-088 replaces PBE-089's two cases by design (ruling T; the block's note of 2026-12-01): the `supply_rule` case
// deleted nothing until PBE-088 added the rules' key; now it deletes the cached rules of every tenant.

/** The cached Velexis supply rules of alpha in both environments and of beta in `live`. */
function supplyRuleKeys() {
  return {
    alphaTest: redisKeys.supplyRules(ALPHA, "test").key,
    alphaLive: redisKeys.supplyRules(ALPHA, "live").key,
    betaLive: redisKeys.supplyRules(BETA, "live").key,
  };
}

describe("invalidatedKeys: a Velexis supply rule (PBE-088)", () => {
  it("[PBE-088 AC2] answers the pattern of every tenant's cached rules, and no exact key", () => {
    const { keys, patterns } = invalidatedKeys(EVENT_OF.supply_rule);
    expect(keys).toEqual([]);
    expect(patterns.map(({ match }) => match)).toEqual([SUPPLY_RULES_GLOB]);
    const [pattern] = patterns;
    for (const key of Object.values(supplyRuleKeys())) {
      expect(pattern?.keyOf(key)?.key).toBe(key);
      expect(globMatches(SUPPLY_RULES_GLOB, key)).toBe(true);
    }
    // Nothing else of the registry: no source, supply id, supply row or supplier.
    for (const key of Object.values(supplyRegistryKeys())) {
      expect([key, pattern?.keyOf(key)]).toEqual([key, undefined]);
      expect([key, globMatches(SUPPLY_RULES_GLOB, key)]).toEqual([key, false]);
    }
  });

  it("[PBE-088 AC2] no other event reaches the cached rules", () => {
    const ruleKeys = Object.values(supplyRuleKeys());
    for (const type of INVALIDATION_TYPES.filter((candidate) => candidate !== "supply_rule")) {
      const { keys, patterns } = invalidatedKeys(EVENT_OF[type]);
      expect(
        keys.filter(({ key }) => ruleKeys.includes(key)),
        type,
      ).toEqual([]);
      expect(
        patterns.filter((pattern) =>
          ruleKeys.some((key) => globMatches(pattern.match, key) || pattern.keyOf(key) !== undefined),
        ),
        type,
      ).toEqual([]);
    }
  });

  it("[PBE-088 AC2] deletes the cached rules of every tenant and environment by SCAN on invalidate, and nothing else", async () => {
    const registry = supplyRegistryKeys();
    const rules = supplyRuleKeys();
    const others: Record<string, string> = {
      ...storefrontEntries(ALPHA),
      ...Object.fromEntries(Object.values(registry).map((key) => [key, "{}"])),
      [redisKeys.tenant(ALPHA).key]: "{}",
      [redisKeys.host(HOST).key]: cachedTenantId(ALPHA),
      [redisKeys.conn("amadeus", ALPHA, "test").key]: "{}",
    };
    const entries = { ...others, ...Object.fromEntries(Object.values(rules).map((key) => [key, "[]"])) };
    const { redis, store } = memoryRedis(entries);
    const platform = { storefrontDomainTenantId: vi.fn(() => Promise.resolve(ALPHA)) };
    const cache = new PlatformCache(
      redis as unknown as Redis,
      platform as unknown as PlatformReadRepository,
      { setContext: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
    const before = cache.invalidationGeneration();

    expect(await cache.invalidate(EVENT_OF.supply_rule)).toBe(3);

    expect([...store.keys()].sort()).toEqual(Object.keys(others).sort());
    expect(redis.scan).toHaveBeenCalledWith("0", "MATCH", SUPPLY_RULES_GLOB, "COUNT", 200);
    expect(redis.del).toHaveBeenCalledWith(...Object.values(rules));
    expect(platform.storefrontDomainTenantId).not.toHaveBeenCalled();
    expect(cache.invalidationGeneration()).toBe(before + 1);
  });
});

// The reader of Velexis's supply rules (PBE-088 step 3): one entry per tenant and environment for 60 s, an empty list
// cached too, the rows as the repository answers them.
describe("PlatformCache.velexisSupplyRules (PBE-088)", () => {
  const RULE = Object.freeze({
    id: SUPPLY_RULE,
    version: 2,
    hook: "pre-action",
    conditions: { origins: ["MAD"] },
    effect: { exclude_source: {} },
    priority: 100,
    activeFrom: "2026-12-01T00:00:00.000Z",
    activeUntil: null,
    sources: [{ role: "condition", supplySourceId: SOURCE }],
  });

  function rulesHarness(entries: Readonly<Record<string, string>> = {}, rows: readonly unknown[] = [RULE]) {
    const { redis, store } = memoryRedis(entries);
    const platform = { velexisSupplyRules: vi.fn(() => Promise.resolve(rows)) };
    const cache = new PlatformCache(
      redis as unknown as Redis,
      platform as unknown as PlatformReadRepository,
      { setContext: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
    return { cache, store, redis, platform };
  }

  it("[PBE-088] reads a miss through the repository and keeps it 60 s under supply:rules:<tenantId>:<env>", async () => {
    const { cache, store, redis, platform } = rulesHarness();
    const key = redisKeys.supplyRules(ALPHA, "live").key;

    expect(await cache.velexisSupplyRules(ALPHA, "live")).toEqual([RULE]);
    expect(platform.velexisSupplyRules).toHaveBeenCalledWith(ALPHA, "live");
    expect(redis.set).toHaveBeenCalledWith(
      key,
      JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value: [RULE] }),
      "EX",
      60,
    );
    expect([...store.keys()]).toEqual([key]);

    // A hit: the repository is not asked again, and the other environment and tenant have their own entries.
    expect(await cache.velexisSupplyRules(ALPHA, "live")).toEqual([RULE]);
    expect(platform.velexisSupplyRules).toHaveBeenCalledTimes(1);
    await cache.velexisSupplyRules(ALPHA, "test");
    await cache.velexisSupplyRules(BETA, "live");
    expect(platform.velexisSupplyRules).toHaveBeenCalledTimes(3);
  });

  it("[PBE-088] caches an empty list: no rule applies until the next supply_rule event or the 60 s", async () => {
    const { cache, store, platform } = rulesHarness({}, []);

    expect(await cache.velexisSupplyRules(ALPHA, "test")).toEqual([]);
    expect(await cache.velexisSupplyRules(ALPHA, "test")).toEqual([]);
    expect(platform.velexisSupplyRules).toHaveBeenCalledTimes(1);
    expect(store.get(redisKeys.supplyRules(ALPHA, "test").key)).toBe(
      JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value: [] }),
    );
  });

  it("[PBE-088] reads an entry that does not parse as a miss and replaces it", async () => {
    const key = redisKeys.supplyRules(ALPHA, "test").key;
    const { sources: _sources, ...withoutSources } = RULE;
    const { cache, store, platform } = rulesHarness({
      [key]: JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value: [withoutSources] }),
    });

    expect(await cache.velexisSupplyRules(ALPHA, "test")).toEqual([RULE]);
    expect(platform.velexisSupplyRules).toHaveBeenCalledTimes(1);
    expect(store.get(key)).toBe(JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value: [RULE] }));
  });

  it("[PBE-088] parses a cached list only when every rule has its shape", () => {
    expect(parseVelexisSupplyRules([])).toEqual([]);
    expect(parseVelexisSupplyRules([RULE])).toEqual([RULE]);
    for (const broken of [
      { ...RULE, version: "2" },
      { ...RULE, conditions: [] },
      { ...RULE, effect: null },
      { ...RULE, activeFrom: 1 },
      { ...RULE, sources: [{ role: "condition" }] },
      { ...RULE, sources: "ssr" },
    ]) {
      expect(parseVelexisSupplyRules([RULE, broken])).toBeUndefined();
    }
    expect(parseVelexisSupplyRules({})).toBeUndefined();
  });
});

// The readers of the supply registry (OBE-146 step 1): each row under its X-061 key for 60 s, a miss loaded through
// PlatformReadRepository, no "not found" cached (a tenant without supply rows included), ciphertexts kept as the
// repository answers them, and `supplyOf` checking that a row's source is of its supplier, environment and owner.
describe("PlatformCache: the readers of the supply registry (OBE-146)", () => {
  const ROW = Object.freeze({
    connectionId: "sc_01M4TAC0000000000000000001",
    tenantId: ALPHA,
    environment: "test" as const,
    supplier: "amadeus",
    credentialSource: "velexis" as const,
    supplySourceId: SOURCE,
    salesEnabled: true,
    status: "active",
  });
  const SOURCE_ROW = Object.freeze({
    id: SOURCE,
    supplier: "amadeus",
    environment: "test" as const,
    credentialSource: "velexis" as const,
    tenantId: null,
    salesStop: null,
    supplyId: SUPPLY_ID,
    supplierAccountId: null,
  });
  const STATE = Object.freeze({ supplierId: "amadeus", environment: "test" as const, salesEnabled: true });
  const CIPHERTEXT = Buffer.from("an envelope, never decrypted here").toString("base64");
  const ACCOUNT_ROW = Object.freeze({
    id: SUPPLIER_ACCOUNT,
    supplier: "pkfare",
    environment: "test" as const,
    host: "http://127.0.0.1:4950",
    partnerId: "partner-made-up",
    partnerKeyCiphertext: CIPHERTEXT,
    signatureKeyId: null,
    signatureSecretCiphertext: null,
    encryptionKeyId: "kek-local-1",
    status: "active",
    walletCurrency: "USD",
    supplySourceId: OTHER_SOURCE,
  });

  function supplyHarness(
    entries: Readonly<Record<string, string>> = {},
    world: {
      rows?: readonly unknown[];
      source?: unknown;
      state?: unknown;
      account?: unknown;
      idSource?: unknown;
    } = {},
  ) {
    const { redis, store } = memoryRedis(entries);
    const platform = {
      supplyRows: vi.fn(() => Promise.resolve(world.rows ?? [ROW])),
      supplySource: vi.fn(() => Promise.resolve(world.source === undefined ? SOURCE_ROW : world.source)),
      supplierState: vi.fn(() => Promise.resolve(world.state === undefined ? STATE : world.state)),
      supplierAccount: vi.fn(() =>
        Promise.resolve(world.account === undefined ? ACCOUNT_ROW : world.account),
      ),
      supplySourceOfId: vi.fn(() =>
        Promise.resolve(
          world.idSource === undefined
            ? { supplyId: SUPPLY_ID, supplySourceId: SOURCE, current: true }
            : world.idSource,
        ),
      ),
    };
    const logger = { setContext: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const cache = new PlatformCache(
      redis as unknown as Redis,
      platform as unknown as PlatformReadRepository,
      logger as unknown as PinoLogger,
    );
    return { cache, store, redis, platform };
  }

  const stored = (value: unknown): string => JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value });

  it("[OBE-146] keeps each row under its X-061 key for 60 s and answers it again without a platform read", async () => {
    const { cache, store, redis, platform } = supplyHarness();

    expect(await cache.supplyRows(ALPHA, "test")).toEqual([ROW]);
    expect(await cache.supplySource(SOURCE)).toEqual(SOURCE_ROW);
    expect(await cache.supplierState("amadeus", "test")).toEqual(STATE);
    expect(await cache.supplierAccount(SUPPLIER_ACCOUNT)).toEqual(ACCOUNT_ROW);
    expect(await cache.supplySourceOfId(SUPPLY_ID)).toEqual({
      supplyId: SUPPLY_ID,
      supplySourceId: SOURCE,
      current: true,
    });
    expect([...store.keys()].sort()).toEqual(
      [
        redisKeys.connSupply(ALPHA, "test").key,
        redisKeys.supplySource(SOURCE).key,
        redisKeys.supplier("amadeus", "test").key,
        redisKeys.supplierAccount(SUPPLIER_ACCOUNT).key,
        redisKeys.supplyId(SUPPLY_ID).key,
      ].sort(),
    );
    for (const call of redis.set.mock.calls) {
      expect(call.slice(2)).toEqual(["EX", 60]);
    }
    // The account's ciphertext stays as the repository answered it: nothing is decrypted to be cached.
    expect(store.get(redisKeys.supplierAccount(SUPPLIER_ACCOUNT).key)).toContain(CIPHERTEXT);

    await cache.supplyRows(ALPHA, "test");
    await cache.supplySource(SOURCE);
    await cache.supplierState("amadeus", "test");
    await cache.supplierAccount(SUPPLIER_ACCOUNT);
    await cache.supplySourceOfId(SUPPLY_ID);
    for (const read of Object.values(platform)) {
      expect(read).toHaveBeenCalledTimes(1);
    }
  });

  it("[OBE-146] caches no 'not found', a tenant without supply rows included", async () => {
    const { cache, store, platform } = supplyHarness(
      {},
      { rows: [], source: null, state: null, account: null, idSource: null },
    );

    expect(await cache.supplyRows(ALPHA, "test")).toEqual([]);
    expect(await cache.supplySource(SOURCE)).toBeNull();
    expect(await cache.supplierState("amadeus", "test")).toBeNull();
    expect(await cache.supplierAccount(SUPPLIER_ACCOUNT)).toBeNull();
    expect(await cache.supplySourceOfId(SUPPLY_ID)).toBeNull();
    expect(store.size).toBe(0);
    await cache.supplyRows(ALPHA, "test");
    expect(platform.supplyRows).toHaveBeenCalledTimes(2);
  });

  it("[OBE-146] reads an entry that does not parse as a miss and replaces it", async () => {
    const key = redisKeys.connSupply(ALPHA, "test").key;
    const { cache, store, platform } = supplyHarness({
      [key]: stored([{ ...ROW, salesEnabled: "yes" }]),
      [redisKeys.supplySource(SOURCE).key]: stored({ ...SOURCE_ROW, salesStop: "someone" }),
    });

    expect(await cache.supplyRows(ALPHA, "test")).toEqual([ROW]);
    expect(await cache.supplySource(SOURCE)).toEqual(SOURCE_ROW);
    expect(platform.supplyRows).toHaveBeenCalledTimes(1);
    expect(store.get(key)).toBe(stored([ROW]));
  });

  it("[OBE-146] supplyOf puts the row, the global switch and the row's source together", async () => {
    const { cache } = supplyHarness();

    expect(await cache.supplyOf(ALPHA, "test", "amadeus")).toEqual({
      row: ROW,
      supplierSalesEnabled: true,
      source: SOURCE_ROW,
    });
    expect(await cache.supplyOf(ALPHA, "test", "pkfare")).toBeNull();
    // A supplier without a state row in the environment is off.
    expect(
      (await supplyHarness({}, { state: null }).cache.supplyOf(ALPHA, "test", "amadeus"))
        ?.supplierSalesEnabled,
    ).toBe(false);
  });

  it("[OBE-146 AC3] supplyOf never answers a row of another tenant or environment, nor a source not of the row", async () => {
    // A read that answers another tenant's row, or a row of the other environment.
    for (const row of [
      { ...ROW, tenantId: BETA },
      { ...ROW, environment: "live" },
    ]) {
      expect(await supplyHarness({}, { rows: [row] }).cache.supplyOf(ALPHA, "test", "amadeus")).toBeNull();
    }
    // A source of another supplier, environment, credential source or owner, or another source than the row's.
    for (const source of [
      { ...SOURCE_ROW, supplier: "pkfare" },
      { ...SOURCE_ROW, environment: "live" },
      { ...SOURCE_ROW, credentialSource: "tenant", tenantId: ALPHA },
      { ...SOURCE_ROW, tenantId: BETA },
      { ...SOURCE_ROW, id: OTHER_SOURCE },
    ]) {
      const supply = await supplyHarness({}, { source }).cache.supplyOf(ALPHA, "test", "amadeus");
      expect(supply?.source).toBeNull();
    }
    // The OTA's own source serves its own row.
    const own = { ...SOURCE_ROW, credentialSource: "tenant" as const, tenantId: ALPHA };
    const ownRow = { ...ROW, credentialSource: "tenant" as const };
    expect(
      (await supplyHarness({}, { rows: [ownRow], source: own }).cache.supplyOf(ALPHA, "test", "amadeus"))
        ?.source,
    ).toEqual(own);
  });
});
