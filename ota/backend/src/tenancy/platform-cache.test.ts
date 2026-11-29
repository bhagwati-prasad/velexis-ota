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
import { INVALIDATION_TYPES, type InvalidationEvent, type InvalidationType } from "@velexis/api-types/jobs";
import type { Redis } from "ioredis";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { redisKeys } from "../common/redis/redis.keys";
import { PLATFORM_CACHE_FORMAT, PlatformCache, invalidatedKeys } from "./platform-cache";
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
      expect(
        patterns.filter(({ match }) => match.startsWith("supply:") || match.startsWith("*")),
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
