// The Redis read-through caches of the platform rows the OTA backend reads (OADR-0009 points 4 and 5, ota/docs/
// architecture.md §7, OBE-012). Every platform lookup of a request goes through here:
//
//   GET <key> → hit:  the cached value, or the cached "not found"
//             → miss: PlatformReadRepository (one short read-only transaction) → SET <key> … EX <ttl> → the value
//
//   Key                              Holds                                                      TTL   "Not found"
//   tenant:<tenantId>                the platform.tenants row (PlatformTenant)                  60 s  not cached
//   tenantkey:<key>                  the tenant id of a tenant key (<key>.<base> hosts)          60 s  10 s
//   host:<hostname>                  the tenant id of a verified storefront domain              60 s  10 s
//   apikey:<prefix>                  the platform.api_keys row (PlatformApiKey)                 60 s  10 s
//   member:<accountId>:<tenantId>    a membership, loaded by its caller (staff sessions)        60 s  not cached
//   conn:<kind>:<tenantId>:<env>     a supplier or payment connection, loaded by its caller     60 s  not cached
//   amadeus:acct:<id>                the shared Amadeus account row, loaded by its caller       60 s  not cached
//
// `amadeus:acct:<id>` holds more than the account row (OBE-079; named here by lead decision (2n) of 2026-11-02,
// FIX-W39-OTA): with it, in the same entry, `offices`, the offices of the account's pool that serve a tenant, each as
// `{officeId, tenantId, status}` with `status` `assigned` or `releasing` (`available` and `retired` offices are left
// out), read with the account in one read-only transaction (PlatformReadRepository.amadeusAccountById). The connection
// resolver serves an existing order of such an office through the Velexis account (the releasing-office rule), and the
// console's raw order and queue reads and the PNR import count the tenant's offices among them as its own
// (ConnectionResolver.tenantOffices). The platform publishes `amadeus_account` after every change of the account or of
// its offices (an assignment, the start of a release, a release, a retirement), which drops the entry; `conn:amadeus:…`
// names the account of its environment (`velexisAccountId`). The entry never holds a secret in clear: the client
// secret stays the platform's envelope ciphertext.
//
// The key names, TTLs and negative TTLs are the builders' of redis.keys.ts. A value is stored as JSON
// `{"v":1,"value":…}` (`"value":null` for a cached "not found") and checked again when it is read back: an entry that
// does not parse (another version, a truncated write) is a miss and is replaced. Rows are cached as the repository
// returns them, plain and JSON-safe; nothing is decrypted to be cached, so the connection rows keep their ciphertext
// (as base64 text) exactly as the platform stored it.
//
// `tenantkey:` and `host:` hold a tenant id, never the row, so the `tenant` invalidation of a status change reaches
// every way to a tenant through one key. `invalidate(event)` deletes exactly the keys of an event (`invalidatedKeys`).
//
// The supply registry's keys (X-061; redis.keys.ts) and their readers (OBE-146), each row under its own key so that one
// event reaches it:
//
//   Key                              Holds                                                      Deleted by
//   conn:supply:<tenantId>:<env>     a tenant's supply rows of one environment                  connection (both envs)
//   supplier:<supplierId>:<env>      a supplier's global state in one environment               supplier
//   supply:src:<sourceId>            a supply source, its current id and its stop               supply_source
//   supplier:acct:<id>               a Velexis supplier account (the OTA role's columns)        supplier_account
//   supply:id:<supplyId>             the source of a supply id, current or old                  never (its 60 s TTL)
//
// `supply:id:` is never invalidated: a supply id belongs to one source for ever (a rotation adds an id and keeps the
// old one resolving), so a `supply_source` event deletes only `supply:src:`. OBE-146's readers load each entry through
// PlatformReadRepository (`supplierState`, `supplyRows`, `supplySource`, `supplierAccount`, `supplySourceOfId`), 60 s,
// and cache no "not found" (a tenant without supply rows included), as `conn:` does; `supplier:acct:` keeps the
// account's ciphertexts as the platform stored them (base64 text). `supply:src:` also names the Velexis supplier
// account that serves the source, which never changes (one account per source, PBE-079). `supplyOf` puts together
// what the selling and servicing rules read of one supplier's row (`supplyRefusal` of platform-read.types.ts): the
// row, the supplier's global switch and the row's source, which must be of the row's supplier, environment, credential
// source and owner, or the row has none. Proposed (lead), made after the owner's go for wave 76 and named in the
// wave's report, where the owner may change it: the readers' names and answers, and the account id in `supply:src:`.
// 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). The key texts are Proposed (lead),
// made after the owner's go for wave 73 and named in the wave's report, where the owner may change it (redis.keys.ts).
// 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). 2026-11-30 (wave-76 records): a
// `supplier_account` event deletes `supplier:acct:` only, so a `supply:src:` entry read before its source's account
// exists keeps `supplierAccountId: null` until its 60 s run out (OBE-146's review; OBE-177's block holds the fix).
//
// Velexis's supply rules (PBE-088): `supply:rules:<tenantId>:<env>` holds the rules of one environment that apply to one
// tenant, as `PlatformReadRepository.velexisSupplyRules` reads them (each with the sources of its current version), for
// 60 s; an empty list (no rule applies) is cached too, since a new or switched rule publishes its event. A
// `supply_rule` event names the rule, not the tenants or environments it applies to, so `invalidatedKeys` answers the
// pattern `supply:rules:*` and `invalidate` deletes the keys of every tenant by SCAN in steps, as the `account` case's
// pattern, never by KEYS. The rows are cached as the platform stored them; the reader of src/supply/rules/ turns them
// into rules with the parser of OBE-189. OBE-146's keys and readers stay as they are. Proposed (lead), made after the
// owner's go for wave 78 and named in the wave's report, where the owner may change it: the reader's name, caching an
// empty list, and the cached shape. 2026-12-02: accepted with the owner's go for wave 79.
//
// A `domain` invalidation also drops the storefront.get entries of the host's tenant, `t:<tenantId>:<env>:sf:*` of
// both environments (lead decision (2g) of 2026-10-31, second batch, FIX-W38-OTA): they name the tenant's storefront
// hosts, the primary one and the servable custom domains (storefront/storefront.service.ts), and live 5 minutes. The
// event names a host, not its tenant, so the tenant is resolved first: from the cached `host:<hostname>` entry, read
// before it is deleted, else from `platform.tenant_domains` (PlatformReadRepository.storefrontDomainTenantId, read-only,
// any verification state). A host of no tenant (a removed domain the cache did not hold, an unknown host) drops
// nothing, and so does a tenant that cannot be resolved now (logged; the entries expire within their 5 minutes).
//
// Degraded mode (point 5): while Redis cannot be reached (the command client is reconnecting), lookups go to
// PostgreSQL directly and nothing is cached; a failing Redis command is the same. A failing platform lookup is
// `503 SERVICE_UNAVAILABLE`; a row the backend cannot read (UnexpectedPlatformValueError, InvalidTenantSchemaError)
// stays an error (500). Cached entries are never used past their TTL: Redis expires them.
//
// A fill that races an invalidation must not put the old row back: the platform publishes after its commit, so a
// lookup that read PostgreSQL before the commit may write after the subscriber deleted the key. Every invalidation
// first bumps `generation` (in this process, which also runs the subscriber); a fill that started under an older
// generation is not written, and one whose write lands after a bump is deleted again. Every process that fills the
// cache (the API, and the worker's jobs since OBE-024) runs its own subscriber for this reason. storefront.get's fill
// applies the same guard to its entries (`invalidationGeneration`, FIX-W38-OTA).
import { Inject, Injectable } from "@nestjs/common";
import type { InvalidationEvent } from "@velexis/api-types/jobs";
import { InvalidTenantSchemaError, isTenantSchema } from "@velexis/db";
import { AppError } from "@velexis/errors";
import type { Redis } from "ioredis";
import { PinoLogger } from "nestjs-pino";
import {
  redisKeyPatterns,
  redisKeys,
  type ConnectionKind,
  type KeyEnvironment,
  type RedisKey,
  type RedisKeyName,
  type RedisKeyPattern,
} from "../common/redis/redis.keys";
import { REDIS_CLIENT } from "../common/redis/redis.module";
import {
  AMADEUS_CREDENTIAL_STATUSES,
  AMADEUS_ENVIRONMENTS,
  API_KEY_ENVIRONMENTS,
  API_KEY_KINDS,
  CREDENTIAL_SOURCES,
  PlatformReadRepository,
  type PlatformApiKey,
} from "./platform-read.repository";
import {
  BILLING_NOTICES,
  STOREFRONT_ENVIRONMENTS,
  SUPPLY_SALES_STOPS,
  TENANT_STATUSES,
  UnexpectedPlatformValueError,
  type PlatformSupplierAccount,
  type PlatformSupplierState,
  type PlatformSupply,
  type PlatformSupplyIdSource,
  type PlatformSupplyRow,
  type PlatformSupplyRule,
  type PlatformSupplySource,
  type PlatformTenant,
} from "./platform-read.types";

/** Reads a cached value back: the value when it has the expected shape, else `undefined` (the entry is a miss). */
export type CacheParser<T> = (value: unknown) => T | undefined;

/** The version of the stored JSON (`{"v":1,"value":…}`). */
export const PLATFORM_CACHE_FORMAT = 1;

/** Keys asked of Redis per SCAN step when an invalidation deletes by pattern. */
const SCAN_COUNT = 200;

/** ioredis statuses in which the command client cannot answer: it waits to reconnect, or has been closed. */
const REDIS_DOWN: ReadonlySet<string> = new Set(["reconnecting", "close", "end"]);

/**
 * The connection kinds and environments of a tenant: the four `conn:` keys of a `connection` invalidation (and its
 * two `conn:supply:` keys), and the environments of the storefront.get entries a `domain` invalidation drops.
 */
const CONNECTION_KINDS: readonly ConnectionKind[] = ["amadeus", "payment"];
const ENVIRONMENTS: readonly KeyEnvironment[] = ["test", "live"];

/** The keys an invalidation event deletes: exact keys, and patterns whose matching keys are scanned for. */
export interface InvalidatedKeys {
  readonly keys: readonly RedisKey[];
  readonly patterns: readonly RedisKeyPattern[];
}

const only = (...keys: RedisKey[]): InvalidatedKeys => ({ keys, patterns: [] });

/**
 * The keys of each invalidation type (platform architecture §6.3, OADR-0009 point 4). `tenantkey:` is never
 * invalidated: it maps an immutable key to an immutable id, and a cached "not found" lives 10 s. `plan` deletes
 * nothing yet: no cache of the OTA backend holds plan data (nothing reads `platform.plans` before plan-gated
 * features exist); the feature that caches plan rows adds its key here. A `domain` event's storefront.get entries
 * depend on the host's tenant, which `PlatformCache.invalidate` resolves first (see the file header). The supply
 * registry's events (X-061) delete the one key of their row, and `connection` also the tenant's `conn:supply:` keys of
 * both environments; `supply:id:` is never invalidated (see the file header). `supply_rule` (PBE-089) deletes the
 * cached Velexis supply rules of every tenant and environment (PBE-088), by their pattern: the event names a rule, not
 * the tenants it applies to.
 */
export function invalidatedKeys(event: InvalidationEvent): InvalidatedKeys {
  switch (event.type) {
    case "tenant":
      return only(redisKeys.tenant(event.id));
    case "domain":
      return only(redisKeys.host(event.hostname));
    case "api_key":
      return only(redisKeys.apiKey(event.prefix));
    case "connection":
      return only(
        ...CONNECTION_KINDS.flatMap((kind) =>
          ENVIRONMENTS.map((environment) => redisKeys.conn(kind, event.tenantId, environment)),
        ),
        ...ENVIRONMENTS.map((environment) => redisKeys.connSupply(event.tenantId, environment)),
      );
    case "membership":
      return only(redisKeys.member(event.accountId, event.tenantId));
    case "account":
      // Account status, lock and MFA reach the OTA backend only through its cached memberships.
      return { keys: [], patterns: [redisKeyPatterns.membersOfAccount(event.accountId)] };
    case "amadeus_account":
      return only(redisKeys.amadeusAccount(event.id));
    case "plan":
      return only();
    case "supplier":
      return only(redisKeys.supplier(event.supplierId, event.environment));
    case "supplier_account":
      return only(redisKeys.supplierAccount(event.id));
    case "supply_source":
      return only(redisKeys.supplySource(event.id));
    case "supply_rule":
      // PBE-089's event of a created, changed or switched Velexis supply rule: the rules of every tenant, scanned by
      // `invalidate` (PBE-088).
      return { keys: [], patterns: [redisKeyPatterns.supplyRulesOfEveryTenant()] };
  }
}

/** One entry read from Redis: the cached value, or `null` for a cached "not found". */
interface Entry<T> {
  readonly value: T | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const nullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** A tenant id as the platform writes it (`ten_` and a ULID); `tenantkey:` and `host:` hold one. */
const TENANT_ID = /^ten_[0-9A-Za-z]{1,60}$/;

/** A cached tenant id. */
export const parseTenantId: CacheParser<string> = (value) =>
  typeof value === "string" && TENANT_ID.test(value) ? value : undefined;

/** A cached `PlatformTenant`, with its schema name checked as `toPlatformTenant` checks it. */
export const parseTenant: CacheParser<PlatformTenant> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const {
    id,
    key,
    name,
    status,
    schemaName,
    storefrontEnvironment,
    defaultCurrency,
    defaultLocale,
    billingNotice,
  } = value;
  if (
    typeof id !== "string" ||
    typeof key !== "string" ||
    typeof name !== "string" ||
    typeof defaultCurrency !== "string" ||
    typeof defaultLocale !== "string" ||
    !isOneOf(status, TENANT_STATUSES) ||
    !isOneOf(storefrontEnvironment, STOREFRONT_ENVIRONMENTS) ||
    !(billingNotice === null || isOneOf(billingNotice, BILLING_NOTICES)) ||
    !isTenantSchema(schemaName) ||
    schemaName !== `tenant_${key}`
  ) {
    return undefined;
  }
  return Object.freeze({
    id,
    key,
    name,
    status,
    schemaName,
    storefrontEnvironment,
    defaultCurrency,
    defaultLocale,
    billingNotice,
  });
};

/** A cached `PlatformApiKey`. */
export const parseApiKey: CacheParser<PlatformApiKey> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, tenantId, kind, environment, prefix, keyHash, allowedOrigins, scopes, expiresAt, revokedAt } =
    value;
  if (
    typeof id !== "string" ||
    !nullableString(tenantId) ||
    !isOneOf(kind, API_KEY_KINDS) ||
    !isOneOf(environment, API_KEY_ENVIRONMENTS) ||
    typeof prefix !== "string" ||
    typeof keyHash !== "string" ||
    !isStringArray(allowedOrigins) ||
    !isStringArray(scopes) ||
    !nullableString(expiresAt) ||
    !nullableString(revokedAt)
  ) {
    return undefined;
  }
  return Object.freeze({
    id,
    tenantId,
    kind,
    environment,
    prefix,
    keyHash,
    allowedOrigins: Object.freeze([...allowedOrigins]),
    scopes: Object.freeze([...scopes]),
    expiresAt,
    revokedAt,
  });
};

/** base64 text, as `Buffer#toString("base64")` writes it (a ciphertext as the repository returns it). */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const nullableCiphertext = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value !== "" && BASE64.test(value));

/** A cached `PlatformSupplierState` (`supplier:<supplierId>:<env>`). */
export const parseSupplierState: CacheParser<PlatformSupplierState> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { supplierId, environment, salesEnabled } = value;
  if (
    typeof supplierId !== "string" ||
    !isOneOf(environment, AMADEUS_ENVIRONMENTS) ||
    typeof salesEnabled !== "boolean"
  ) {
    return undefined;
  }
  return Object.freeze({ supplierId, environment, salesEnabled });
};

/** One cached `PlatformSupplyRow`, or `undefined`. */
function parseSupplyRow(value: unknown): PlatformSupplyRow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const {
    connectionId,
    tenantId,
    environment,
    supplier,
    credentialSource,
    supplySourceId,
    salesEnabled,
    status,
  } = value;
  if (
    typeof connectionId !== "string" ||
    typeof tenantId !== "string" ||
    !isOneOf(environment, AMADEUS_ENVIRONMENTS) ||
    typeof supplier !== "string" ||
    !isOneOf(credentialSource, CREDENTIAL_SOURCES) ||
    !nullableString(supplySourceId) ||
    typeof salesEnabled !== "boolean" ||
    !isOneOf(status, AMADEUS_CREDENTIAL_STATUSES)
  ) {
    return undefined;
  }
  return Object.freeze({
    connectionId,
    tenantId,
    environment,
    supplier,
    credentialSource,
    supplySourceId,
    salesEnabled,
    status,
  });
}

/** A cached list of a tenant's supply rows (`conn:supply:<tenantId>:<env>`); one row that does not parse is a miss. */
export const parseSupplyRows: CacheParser<readonly PlatformSupplyRow[]> = (value) => {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const rows = (value as readonly unknown[]).map(parseSupplyRow);
  return rows.some((row) => row === undefined) ? undefined : Object.freeze(rows as PlatformSupplyRow[]);
};

/** A cached `PlatformSupplySource` (`supply:src:<sourceId>`). */
export const parseSupplySource: CacheParser<PlatformSupplySource> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, supplier, environment, credentialSource, tenantId, salesStop, supplyId, supplierAccountId } =
    value;
  if (
    typeof id !== "string" ||
    typeof supplier !== "string" ||
    !isOneOf(environment, AMADEUS_ENVIRONMENTS) ||
    !isOneOf(credentialSource, CREDENTIAL_SOURCES) ||
    !nullableString(tenantId) ||
    !(salesStop === null || isOneOf(salesStop, SUPPLY_SALES_STOPS)) ||
    !nullableString(supplyId) ||
    // An entry without the account's id is a miss, read again with it.
    !nullableString(supplierAccountId)
  ) {
    return undefined;
  }
  return Object.freeze({
    id,
    supplier,
    environment,
    credentialSource,
    tenantId,
    salesStop,
    supplyId,
    supplierAccountId,
  });
};

/** A cached `PlatformSupplierAccount` (`supplier:acct:<id>`), the ciphertexts as base64 text. */
export const parseSupplierAccount: CacheParser<PlatformSupplierAccount> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const {
    id,
    supplier,
    environment,
    host,
    partnerId,
    partnerKeyCiphertext,
    signatureKeyId,
    signatureSecretCiphertext,
    encryptionKeyId,
    status,
    walletCurrency,
    supplySourceId,
  } = value;
  if (
    typeof id !== "string" ||
    typeof supplier !== "string" ||
    !isOneOf(environment, AMADEUS_ENVIRONMENTS) ||
    typeof host !== "string" ||
    typeof partnerId !== "string" ||
    !nullableCiphertext(partnerKeyCiphertext) ||
    !nullableString(signatureKeyId) ||
    !nullableCiphertext(signatureSecretCiphertext) ||
    typeof encryptionKeyId !== "string" ||
    !isOneOf(status, AMADEUS_CREDENTIAL_STATUSES) ||
    !nullableString(walletCurrency) ||
    typeof supplySourceId !== "string"
  ) {
    return undefined;
  }
  return Object.freeze({
    id,
    supplier,
    environment,
    host,
    partnerId,
    partnerKeyCiphertext,
    signatureKeyId,
    signatureSecretCiphertext,
    encryptionKeyId,
    status,
    walletCurrency,
    supplySourceId,
  });
};

/** A cached `PlatformSupplyIdSource` (`supply:id:<supplyId>`). */
export const parseSupplyIdSource: CacheParser<PlatformSupplyIdSource> = (value) => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { supplyId, supplySourceId, current } = value;
  if (typeof supplyId !== "string" || typeof supplySourceId !== "string" || typeof current !== "boolean") {
    return undefined;
  }
  return Object.freeze({ supplyId, supplySourceId, current });
};

/** One cached source of a rule, or `undefined`. */
function parseRuleSource(value: unknown): PlatformSupplyRule["sources"][number] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { role, supplySourceId } = value;
  return typeof role === "string" && typeof supplySourceId === "string"
    ? Object.freeze({ role, supplySourceId })
    : undefined;
}

/** One cached `PlatformSupplyRule`, or `undefined`: the conditions and the effect stay as stored (JSON objects). */
function parseVelexisSupplyRule(value: unknown): PlatformSupplyRule | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, version, hook, conditions, effect, priority, activeFrom, activeUntil, sources } = value;
  if (
    typeof id !== "string" ||
    !Number.isSafeInteger(version) ||
    typeof hook !== "string" ||
    !isRecord(conditions) ||
    !isRecord(effect) ||
    !Number.isSafeInteger(priority) ||
    !nullableString(activeFrom) ||
    !nullableString(activeUntil) ||
    !Array.isArray(sources)
  ) {
    return undefined;
  }
  const parsed = (sources as readonly unknown[]).map(parseRuleSource);
  if (parsed.some((source) => source === undefined)) {
    return undefined;
  }
  return Object.freeze({
    id,
    version: version as number,
    hook,
    conditions,
    effect,
    priority: priority as number,
    activeFrom,
    activeUntil,
    sources: Object.freeze(parsed as PlatformSupplyRule["sources"][number][]),
  });
}

/**
 * A cached list of Velexis supply rules (`supply:rules:<tenantId>:<env>`), an empty list included; one rule that does
 * not parse makes the entry a miss.
 */
export const parseVelexisSupplyRules: CacheParser<readonly PlatformSupplyRule[]> = (value) => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rules = (value as readonly unknown[]).map(parseVelexisSupplyRule);
  return rules.some((rule) => rule === undefined) ? undefined : Object.freeze(rules as PlatformSupplyRule[]);
};

/**
 * `source` when it is the source `row` names and of the row's supplier, environment, credential source and owner (a
 * Velexis source has none), else `null`: nothing of another tenant or environment serves the row.
 */
function sourceOfRow(
  row: PlatformSupplyRow,
  source: PlatformSupplySource | null,
): PlatformSupplySource | null {
  if (
    source === null ||
    source.id !== row.supplySourceId ||
    source.supplier !== row.supplier ||
    source.environment !== row.environment ||
    source.credentialSource !== row.credentialSource ||
    source.tenantId !== (row.credentialSource === "tenant" ? row.tenantId : null)
  ) {
    return null;
  }
  return source;
}

/** The key `build` returns, or `undefined` when a part cannot be a key part (the lookup then skips the cache). */
function keyOf<K extends RedisKey>(build: () => K): K | undefined {
  try {
    return build();
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      return undefined;
    }
    throw error;
  }
}

@Injectable()
export class PlatformCache {
  /** Bumped by every invalidation; see the file header. */
  private generation = 0;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly platform: PlatformReadRepository,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(PlatformCache.name);
  }

  /** The tenant with this id, or `null` when there is none (`tenant:<id>`; a missing tenant is not cached). */
  async tenantById(tenantId: string): Promise<PlatformTenant | null> {
    return this.readThrough(
      keyOf(() => redisKeys.tenant(tenantId)),
      () => this.platform.tenantById(tenantId),
      parseTenant,
    );
  }

  /** The tenant with this key, or `null` (`tenantkey:<key>` → `tenant:<id>`; an unknown key is cached 10 s). */
  async tenantByKey(tenantKey: string): Promise<PlatformTenant | null> {
    const key = keyOf(() => redisKeys.tenantByKey(tenantKey));
    const cached = key === undefined ? undefined : await this.read(key, parseTenantId);
    if (cached !== undefined) {
      return cached.value === null ? null : this.tenantById(cached.value);
    }
    const generation = this.generation;
    const tenant = await this.load(() => this.platform.tenantByKey(tenantKey));
    if (key !== undefined) {
      const tenantKeyEntry: [RedisKey, unknown] = [key, tenant?.id ?? null];
      const rowKey = tenant === null ? undefined : keyOf(() => redisKeys.tenant(tenant.id));
      await this.fill(
        rowKey === undefined ? [tenantKeyEntry] : [tenantKeyEntry, [rowKey, tenant]],
        generation,
      );
    }
    return tenant;
  }

  /**
   * The tenant of a verified storefront domain (`host:<hostname>` → `tenant:<id>`), whatever its status, or `null`
   * for an unknown, pending, failed or other-purpose host (cached 10 s).
   */
  async tenantByStorefrontHost(hostname: string): Promise<PlatformTenant | null> {
    const tenantId = await this.readThrough(
      keyOf(() => redisKeys.host(hostname)),
      () => this.platform.tenantIdByStorefrontHost(hostname),
      parseTenantId,
    );
    return tenantId === null ? null : this.tenantById(tenantId);
  }

  /** The API key row of a prefix, or `null` (`apikey:<prefix>`; an unknown prefix is cached 10 s). */
  async apiKeyByPrefix(prefix: string): Promise<PlatformApiKey | null> {
    return this.readThrough(
      keyOf(() => redisKeys.apiKey(prefix)),
      () => this.platform.apiKeyByPrefix(prefix),
      parseApiKey,
    );
  }

  /** A staff member's membership (`member:<accountId>:<tenantId>`), loaded by `load` on a miss. */
  async membership<T>(
    accountId: string,
    tenantId: string,
    load: () => Promise<T | null>,
    parse: CacheParser<T>,
  ): Promise<T | null> {
    return this.readThrough(
      keyOf(() => redisKeys.member(accountId, tenantId)),
      load,
      parse,
    );
  }

  /**
   * A tenant's supplier or payment connection of one environment (`conn:<kind>:<tenantId>:<env>`), loaded by `load`
   * on a miss. The value must be JSON-safe with its ciphertext as text; it is cached as it is, never decrypted.
   */
  async connection<T>(
    kind: ConnectionKind,
    tenantId: string,
    environment: KeyEnvironment,
    load: () => Promise<T | null>,
    parse: CacheParser<T>,
  ): Promise<T | null> {
    return this.readThrough(
      keyOf(() => redisKeys.conn(kind, tenantId, environment)),
      load,
      parse,
    );
  }

  /** The Velexis shared Amadeus account row (`amadeus:acct:<id>`), loaded by `load` on a miss; as `connection`. */
  async amadeusAccount<T>(
    amadeusAccountId: string,
    load: () => Promise<T | null>,
    parse: CacheParser<T>,
  ): Promise<T | null> {
    return this.readThrough(
      keyOf(() => redisKeys.amadeusAccount(amadeusAccountId)),
      load,
      parse,
    );
  }

  /** A supplier's global state in one environment (`supplier:<supplierId>:<env>`), or `null` when it has none. */
  async supplierState(
    supplierId: string,
    environment: KeyEnvironment,
  ): Promise<PlatformSupplierState | null> {
    return this.readThrough(
      keyOf(() => redisKeys.supplier(supplierId, environment)),
      () => this.platform.supplierState(supplierId, environment),
      parseSupplierState,
    );
  }

  /** The tenant's supply rows of one environment (`conn:supply:<tenantId>:<env>`); none is not cached. */
  async supplyRows(tenantId: string, environment: KeyEnvironment): Promise<readonly PlatformSupplyRow[]> {
    const rows = await this.readThrough(
      keyOf(() => redisKeys.connSupply(tenantId, environment)),
      async () => {
        const found = await this.platform.supplyRows(tenantId, environment);
        return found.length === 0 ? null : found;
      },
      parseSupplyRows,
    );
    return rows ?? [];
  }

  /** A supply source with its current id, its stop and its account (`supply:src:<sourceId>`), or `null`. */
  async supplySource(sourceId: string): Promise<PlatformSupplySource | null> {
    return this.readThrough(
      keyOf(() => redisKeys.supplySource(sourceId)),
      () => this.platform.supplySource(sourceId),
      parseSupplySource,
    );
  }

  /** A Velexis supplier account (`supplier:acct:<id>`), its ciphertexts encrypted, or `null`. */
  async supplierAccount(accountId: string): Promise<PlatformSupplierAccount | null> {
    return this.readThrough(
      keyOf(() => redisKeys.supplierAccount(accountId)),
      () => this.platform.supplierAccount(accountId),
      parseSupplierAccount,
    );
  }

  /** The source of a supply id, current or old (`supply:id:<supplyId>`), or `null`. */
  async supplySourceOfId(supplyId: string): Promise<PlatformSupplyIdSource | null> {
    return this.readThrough(
      keyOf(() => redisKeys.supplyId(supplyId)),
      () => this.platform.supplySourceOfId(supplyId),
      parseSupplyIdSource,
    );
  }

  /**
   * Velexis's supply rules of `environment` that apply to `tenantId` (`supply:rules:<tenantId>:<env>`, PBE-088), each
   * with the sources of its current version, as the platform stored them; an empty list is cached too (see the file
   * header).
   */
  async velexisSupplyRules(
    tenantId: string,
    environment: KeyEnvironment,
  ): Promise<readonly PlatformSupplyRule[]> {
    const rules = await this.readThrough(
      keyOf(() => redisKeys.supplyRules(tenantId, environment)),
      () => this.platform.velexisSupplyRules(tenantId, environment),
      parseVelexisSupplyRules,
    );
    return rules ?? [];
  }

  /**
   * What the selling and servicing rules read of `supplier`'s row of the tenant in one environment (see the file
   * header), or `null` when the tenant has no row of that supplier there.
   */
  async supplyOf(
    tenantId: string,
    environment: KeyEnvironment,
    supplier: string,
  ): Promise<PlatformSupply | null> {
    const row = (await this.supplyRows(tenantId, environment)).find(
      (candidate) =>
        candidate.supplier === supplier &&
        candidate.tenantId === tenantId &&
        candidate.environment === environment,
    );
    if (row === undefined) {
      return null;
    }
    const [state, source] = await Promise.all([
      this.supplierState(supplier, environment),
      row.supplySourceId === null ? Promise.resolve(null) : this.supplySource(row.supplySourceId),
    ]);
    return Object.freeze({
      row,
      supplierSalesEnabled: state !== null && state.environment === environment && state.salesEnabled,
      source: sourceOfRow(row, source),
    });
  }

  /**
   * Deletes the keys of an invalidation event (`invalidatedKeys`), and for a `domain` event the storefront.get entries
   * of the host's tenant (see the file header), and resolves to how many existed. Fills in flight are not written back
   * (see the file header). Throws when Redis does not answer.
   */
  async invalidate(event: InvalidationEvent): Promise<number> {
    this.generation += 1;
    const { keys, patterns } = invalidatedKeys(event);
    const tenantPatterns = event.type === "domain" ? await this.storefrontEntriesOfHost(event.hostname) : [];
    const unique = new Set<RedisKeyName>(keys.map((key) => key.key));
    for (const pattern of [...patterns, ...tenantPatterns]) {
      for (const key of await this.scan(pattern)) {
        unique.add(key.key);
      }
    }
    const names = [...unique];
    return names.length === 0 ? 0 : await this.redis.del(...names);
  }

  /**
   * How many invalidations this process has applied so far: a cache outside this class that holds platform data
   * (storefront.get's entries) compares it before and after a fill, as this class's own fills do (see the file
   * header).
   */
  invalidationGeneration(): number {
    return this.generation;
  }

  /**
   * The patterns of the storefront.get entries of the tenant of storefront host `hostname`, in both environments, or
   * none for a host of no tenant or a tenant that cannot be resolved now (see the file header).
   */
  private async storefrontEntriesOfHost(hostname: string): Promise<RedisKeyPattern[]> {
    const tenantId = await this.tenantOfHost(hostname);
    if (tenantId === null) {
      return [];
    }
    try {
      return ENVIRONMENTS.map((environment) => redisKeyPatterns.storefrontEntriesOf(tenantId, environment));
    } catch (error) {
      if (error instanceof TypeError) {
        return []; // Not a tenant id the keys are built with: no entry of it exists.
      }
      throw error;
    }
  }

  /**
   * The tenant id of `hostname`: the cached `host:<hostname>` entry's (read before the invalidation deletes it), else
   * the `platform.tenant_domains` row's whatever its verification state, else `null`. A cached "unknown" says nothing
   * here (the event may be the verification that ends it). A platform that cannot be read is logged without the host.
   */
  private async tenantOfHost(hostname: string): Promise<string | null> {
    const key = keyOf(() => redisKeys.host(hostname));
    const cached = key === undefined ? undefined : await this.read(key, parseTenantId);
    if (typeof cached?.value === "string") {
      return cached.value;
    }
    try {
      return await this.platform.storefrontDomainTenantId(hostname);
    } catch (error) {
      this.logger.warn({ err: error }, "platform_cache.domain_tenant_unavailable");
      return null;
    }
  }

  /** `key` from Redis, else `load` from PostgreSQL, cached for the key's TTL (a `null` for its negative TTL). */
  private async readThrough<T>(
    key: RedisKey | undefined,
    load: () => Promise<T | null>,
    parse: CacheParser<T>,
  ): Promise<T | null> {
    const cached = key === undefined ? undefined : await this.read(key, parse);
    if (cached !== undefined) {
      return cached.value;
    }
    const generation = this.generation;
    const value = await this.load(load);
    if (key !== undefined) {
      await this.fill([[key, value]], generation);
    }
    return value;
  }

  /** The entry of `key`, or `undefined` for a miss, an unreadable entry, or a Redis that does not answer. */
  private async read<T>(key: RedisKey, parse: CacheParser<T>): Promise<Entry<T> | undefined> {
    if (REDIS_DOWN.has(this.redis.status)) {
      return undefined;
    }
    let raw: string | null;
    try {
      raw = await this.redis.get(key.key);
    } catch {
      return undefined; // The connection logs the outage (redis.module.ts); PostgreSQL answers meanwhile.
    }
    if (raw === null) {
      return undefined;
    }
    const entry = decode(raw, parse, key.negativeTtlSeconds !== undefined);
    if (entry === undefined) {
      this.logger.warn({ cache: cacheNameOf(key) }, "platform_cache.entry_unreadable");
    }
    return entry;
  }

  /**
   * Writes the entries with their TTLs, unless an invalidation came after `generation`; deletes them again when one
   * came while they were written. A `null` is written only for a key with a negative TTL. Redis errors are ignored.
   */
  private async fill(
    entries: ReadonlyArray<readonly [RedisKey, unknown]>,
    generation: number,
  ): Promise<void> {
    const writable = entries.filter(([key, value]) => value !== null || key.negativeTtlSeconds !== undefined);
    if (writable.length === 0 || generation !== this.generation || REDIS_DOWN.has(this.redis.status)) {
      return;
    }
    try {
      await Promise.all(
        writable.map(([key, value]) =>
          this.redis.set(
            key.key,
            JSON.stringify({ v: PLATFORM_CACHE_FORMAT, value }),
            "EX",
            value === null ? (key.negativeTtlSeconds ?? key.ttlSeconds) : key.ttlSeconds,
          ),
        ),
      );
      if (generation !== this.generation) {
        await this.redis.del(...writable.map(([key]) => key.key));
      }
    } catch {
      // Not cached this time; the next lookup reads PostgreSQL again.
    }
  }

  /**
   * `load` against PostgreSQL. A failure to read is `503 SERVICE_UNAVAILABLE`; an `AppError` and a row the backend
   * cannot read keep their own meaning.
   */
  private async load<T>(load: () => Promise<T>): Promise<T> {
    try {
      return await load();
    } catch (error) {
      if (
        error instanceof AppError ||
        error instanceof UnexpectedPlatformValueError ||
        error instanceof InvalidTenantSchemaError
      ) {
        throw error;
      }
      throw new AppError("SERVICE_UNAVAILABLE", { cause: error });
    }
  }

  /** The keys of `pattern` that exist (SCAN, in steps; a key the pattern does not rebuild is left alone). */
  private async scan(pattern: RedisKeyPattern): Promise<RedisKey[]> {
    const found: RedisKey[] = [];
    let cursor = "0";
    do {
      const [next, names] = await this.redis.scan(cursor, "MATCH", pattern.match, "COUNT", SCAN_COUNT);
      cursor = next;
      for (const name of names) {
        const key = pattern.keyOf(name);
        if (key !== undefined) {
          found.push(key);
        }
      }
    } while (cursor !== "0");
    return found;
  }
}

/** A stored entry, or `undefined` when it is not one this version wrote (a `null` only where "not found" is cached). */
function decode<T>(raw: string, parse: CacheParser<T>, negativeCached: boolean): Entry<T> | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(stored) || stored["v"] !== PLATFORM_CACHE_FORMAT || !("value" in stored)) {
    return undefined;
  }
  if (stored["value"] === null) {
    return negativeCached ? { value: null } : undefined;
  }
  const value = parse(stored["value"]);
  return value === undefined ? undefined : { value };
}

/** The cache of a key for a log line (`tenant:<id>` → `tenant`), never its ids, hosts or prefixes. */
function cacheNameOf(key: RedisKey): string {
  return key.key.split(":", 1)[0] ?? "";
}
