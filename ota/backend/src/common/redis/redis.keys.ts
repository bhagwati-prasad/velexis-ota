// Every Redis key of the OTA backend (ota/docs/architecture.md §7), with its TTL (OBE-002). No other file writes a
// key string: a module asks a builder here for `{ key, ttlSeconds, kind }` and passes `key` to the client, and the
// source scan of redis.keys.test.ts fails on a string or template literal key anywhere else in `src/`, on a cast to
// `RedisKeyName` or `RedisKey`, and on a Redis call whose keys it cannot read.
//
// Redis runs with `maxmemory-policy noeviction` (ADR-0009 item 2), so nothing is ever evicted: every key has a TTL,
// and every write sets it (`SET … EX ttlSeconds`, or `EXPIRE` in the same MULTI). Each builder is tagged with its
// kind:
//
// - `tenant`: tenant data, always under `t:<tenantId>:<env>:` (db README §5), so a tenant's keys can be found and
//   removed by prefix and two tenants or two environments never share one;
// - `shared`: the keys outside that prefix named by the cross-cutting table of docs/mvp/architecture.md ("Redis keys
//   shared between the backends") and platform/docs/architecture.md §6.4 (platform row caches, staff sessions and
//   revocations, portal tokens, key usage, the per-tenant Amadeus bucket), plus the throttler counters (`rl:*`);
// - `credential`: the keys of one Amadeus credential set (the Velexis shared account `ama_…` or an OTA-owned
//   connection `sc_…`), which every OTA on that set shares: tokens, token locks, refused credentials, the
//   per-credential bucket and the shared account cache (ADR-0012, OADR-0001); and the cache of a Velexis supplier
//   account of another supplier (`sac_…`, PBE-079), which every OTA on its source shares (X-061).
//
// The supply registry's keys (X-061: `conn:supply:`, `supplier:`, `supply:src:`, `supplier:acct:`, `supply:id:`)
// are platform row caches that OBE-146 reads; the `connection`, `supplier`, `supply_source` and `supplier_account`
// events delete them (tenancy/platform-cache.ts), except `supply:id:`, which only its TTL ends: a supply id belongs
// to one source for ever. Their key texts, the kind `credential` of `supplier:acct:` (`shared` for the other four)
// and caching no "not found" under any of them are Proposed (lead), made after the owner's go for wave 73 and named
// in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the
// proposals").
//
// Velexis's supply rules (PBE-088: `supply:rules:<tenantId>:<env>`, 60 s) are a platform row cache of the same kind:
// the rules of one environment that apply to one tenant, which the reader of src/supply/rules/ hands to the parser of
// OBE-189. A `supply_rule` event names a rule, not the tenants it applies to, so it deletes the key of every tenant and
// environment, by the pattern `supply:rules:*` (`redisKeyPatterns.supplyRulesOfEveryTenant`), scanned in steps. The
// key's prefix `supply:rules:` with 60 s is the block's step 3, accepted with the owner's go for wave 78; the key's
// full text, its kind `shared`, caching an empty list (no rule applies) and the pattern's name are Proposed (lead),
// made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// Builders validate every part they put into a key (ids, environments, host names, hashes), so a key never holds a
// `:` from user input or a raw secret where a hash belongs. Their errors name the part, never its value.

/** What a key holds; see the file header. */
export type RedisKeyKind = "tenant" | "shared" | "credential";

/** The storefront and API key environments of a tenant (`tenants.storefront_environment`, `api_keys.environment`). */
export type KeyEnvironment = "test" | "live";

/** The connection caches of a tenant (`conn:<kind>:<tenantId>:<env>`). */
export type ConnectionKind = "amadeus" | "payment";

/** A Redis key built by this file. The brand keeps hand-written strings out of the client calls (redis.keys.test.ts). */
export type RedisKeyName = string & { readonly __brand: "RedisKeyName" };

/** One key: the name to pass to the client, how long it lives, and what it holds. */
export interface RedisKey<K extends RedisKeyKind = RedisKeyKind> {
  readonly key: RedisKeyName;
  /** Seconds the key lives after a write (`SET … EX`); always a positive integer. */
  readonly ttlSeconds: number;
  readonly kind: K;
  /**
   * Seconds a "not found" answer is cached under the same key, shorter than `ttlSeconds` (unknown host, tenant key
   * or API key prefix, to absorb scans; OADR-0009 point 4). Only on those caches.
   */
  readonly negativeTtlSeconds?: number;
}

/** A key builder: a function returning a `RedisKey`, tagged with its kind and the documented pattern. */
export type RedisKeyBuilder<A extends readonly unknown[], K extends RedisKeyKind> = ((
  ...args: A
) => RedisKey<K>) & {
  readonly kind: K;
  /** The key as ota/docs/architecture.md §7 writes it, e.g. `t:<tenantId>:<env>:sf:<locale>`. */
  readonly pattern: string;
};

// ---- TTLs (ota/docs/architecture.md §7) ------------------------------------------------------------------------

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Platform row and connection caches, deleted early on `vx:invalidate` (OADR-0009 point 4). */
export const PLATFORM_CACHE_TTL_SECONDS = MINUTE;
/** A cached "not found" for a host, tenant key or API key prefix (OADR-0009 point 4). */
export const NEGATIVE_CACHE_TTL_SECONDS = 10;
/** The caller-independent part of `storefront.get` and the content pages (OADR-0012 point 7). */
export const STOREFRONT_CACHE_TTL_SECONDS = 5 * MINUTE;
/** Single flight of identical concurrent searches (OADR-0002 point 2). */
export const SEARCH_SINGLE_FLIGHT_TTL_SECONDS = 30;
/** A cancellation quote. */
export const CANCELLATION_QUOTE_TTL_SECONDS = 10 * MINUTE;
/** Airline-card attempts of one checkout (OADR-0004). */
export const AIRLINE_CARD_ATTEMPTS_TTL_SECONDS = 2 * HOUR;
/** The window of a tenant's airline-card declines, and how long 20 of them suspend the method (OADR-0004 point 6). */
export const AIRLINE_CARD_DECLINES_TTL_SECONDS = HOUR;
export const AIRLINE_CARD_SUSPENSION_TTL_SECONDS = HOUR;
/** Customer sign-in lockout counter (ADR-0008). */
export const SIGN_IN_LOCKOUT_TTL_SECONDS = 15 * MINUTE;
/**
 * Whether a signed-in customer may still act (FIX-W29-SECURITY, ADR-0008): how long the customer guard trusts the
 * database's last answer, and how long a revocation keeps it from trusting a cached one.
 */
export const CUSTOMER_ACCESS_TTL_SECONDS = MINUTE;
/** Amadeus tokens are stored until `expires_in` minus this margin (ADR-0012, OADR-0001 point 5). */
export const AMADEUS_TOKEN_EXPIRY_MARGIN_SECONDS = 60;
/** `expires_in` of an Amadeus `client_credentials` token, used when a reader builds the key without a response. */
export const AMADEUS_TOKEN_EXPIRES_IN_SECONDS = 1799;
/** Single flight of a token refresh. */
export const AMADEUS_TOKEN_LOCK_TTL_SECONDS = 10;
/** Credentials refused by Amadeus answer `424` without a new token request for this long. */
export const AMADEUS_BAD_CREDENTIALS_TTL_SECONDS = 5 * MINUTE;
/** The Amadeus token buckets per credential set and per tenant. */
export const AMADEUS_BUCKET_TTL_SECONDS = 2;
/** Absolute lifetime of a staff refresh family (OADR-0011 point 2); its revocation lives as long. */
export const STAFF_FAMILY_LIFETIME_SECONDS = 12 * HOUR;
/** Cross-boundary staff revocations by account and by tenant. */
export const STAFF_DENY_TTL_SECONDS = 30 * DAY;
/** The one-time portal token of the staff SSO (PADR-0007). */
export const PORTAL_TOKEN_TTL_SECONDS = MINUTE;
/** The one-time support handoff of the reconciliation role (PBE-093 writes it, OBE-196 takes it with `GETDEL`). */
export const SUPPORT_HANDOFF_TTL_SECONDS = MINUTE;
/**
 * A support token (OBE-196): one booking, one role holder, a quarter of an hour (the 15 minutes and the key
 * `support:session:` are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where
 * the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")).
 */
export const SUPPORT_SESSION_TTL_SECONDS = 15 * MINUTE;
/** Last use of an API key, flushed by the platform worker every 5 minutes. */
export const API_KEY_USED_TTL_SECONDS = DAY;
/**
 * The opening times of the tenants' oldest open cases (OBE-175, `opencases:oldest`): every run of the watchdog
 * `supply.paid_unticketed_watch` (every 5 minutes) writes it again with this lifetime, so it ends a day after the last
 * run. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may
 * change it. 2026-12-01: accepted with the owner's go for wave 78.
 */
export const OPEN_CASES_TTL_SECONDS = DAY;

// ---- Parts -------------------------------------------------------------------------------------------------------

/** One Crockford base32 character (no I, L, O or U). */
const CROCKFORD = "[0-9A-HJKMNP-TV-Z]";
/** Crockford base32 ULID, as `newId` of `@velexis/crypto` writes it after the type prefix. */
const ULID = `${CROCKFORD}{26}`;

function prefixedId(prefixes: string): RegExp {
  return new RegExp(`^(?:${prefixes})_${ULID}$`);
}

/** The value rules of the key parts: a pattern and the description used in errors. */
const PARTS = {
  tenantId: { pattern: prefixedId("ten"), rule: "a tenant id (ten_ + ULID)" },
  accountId: { pattern: prefixedId("acc"), rule: "an account id (acc_ + ULID)" },
  keyId: { pattern: prefixedId("key"), rule: "an API key id (key_ + ULID)" },
  bookingId: { pattern: prefixedId("bkg"), rule: "a booking id (bkg_ + ULID)" },
  checkoutId: { pattern: prefixedId("chk"), rule: "a checkout id (chk_ + ULID)" },
  customerId: { pattern: prefixedId("cus"), rule: "a customer id (cus_ + ULID)" },
  amadeusAccountId: { pattern: prefixedId("ama"), rule: "an Amadeus account id (ama_ + ULID)" },
  // The supply registry (PBE-078, PBE-079), as the CHECKs of its tables and the invalidation events write them.
  supplierId: {
    pattern: /^[a-z][a-z0-9]{1,31}$/,
    rule: "a supplier id (the CHECK of platform.suppliers.id), e.g. pkfare",
  },
  supplySourceId: { pattern: prefixedId("ssr"), rule: "a supply source id (ssr_ + ULID)" },
  supplierAccountId: { pattern: prefixedId("sac"), rule: "a supplier account id (sac_ + ULID)" },
  supplyId: {
    pattern: new RegExp(`^sup_${CROCKFORD}{16}$`),
    rule: "a supply id (sup_ + 16 Crockford base32 characters)",
  },
  credentialId: {
    pattern: prefixedId("ama|sc"),
    rule: "a credential set id: the Amadeus account (ama_ + ULID) or the supplier connection (sc_ + ULID)",
  },
  familyId: { pattern: prefixedId("[a-z]{2,4}"), rule: "a staff session family id (a prefixed ULID)" },
  staffId: { pattern: prefixedId("stf"), rule: "a staff id (stf_ + ULID)" },
  tenantKey: { pattern: /^[a-z][a-z0-9_]{1,39}$/, rule: "a tenant key (the CHECK of platform.tenants.key)" },
  hostname: {
    // PADR-0004 item 1, as the `domain` invalidation event: lower case, no trailing dot, not an IP address.
    pattern: /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    rule: "a lower-case host name without a trailing dot",
  },
  apiKeyPrefix: {
    pattern: /^(?:pk|sk|hk)_(?:test|live)_[A-Za-z0-9]{6}$/,
    rule: "an API key prefix (PADR-0005), e.g. pk_live_3fA9x2",
  },
  sha256: { pattern: /^[0-9a-f]{64}$/, rule: "a SHA-256 digest in lower-case hex" },
  locale: { pattern: /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/, rule: "a BCP 47 locale, e.g. en-GB" },
  throttler: {
    pattern: /^[a-z][a-z0-9_-]{0,39}$/,
    rule: "a throttler name of lower-case letters, digits, _ and -",
  },
  tracker: { pattern: /^[A-Za-z0-9_-]{1,128}$/, rule: "a throttler tracker key of letters, digits, _ and -" },
} as const satisfies Record<string, { readonly pattern: RegExp; readonly rule: string }>;

type PartName = keyof typeof PARTS;

/** `value` when it matches the part's rule. The error names the builder, the parameter and the rule, never the value. */
function part(builder: string, parameter: string, name: PartName, value: unknown): string {
  if (typeof value !== "string" || !PARTS[name].pattern.test(value)) {
    throw new TypeError(`redisKeys.${builder}: ${parameter} must be ${PARTS[name].rule}`);
  }
  return value;
}

function oneOf<T extends string>(
  builder: string,
  parameter: string,
  allowed: readonly T[],
  value: unknown,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new TypeError(`redisKeys.${builder}: ${parameter} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

const ENVIRONMENTS: readonly KeyEnvironment[] = ["test", "live"];
const CONNECTION_KINDS: readonly ConnectionKind[] = ["amadeus", "payment"];

/** `value` when it is a positive, finite duration in seconds. */
function seconds(builder: string, parameter: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`redisKeys.${builder}: ${parameter} must be a positive number of seconds`);
  }
  return value;
}

// ---- Builders ----------------------------------------------------------------------------------------------------

interface KeyParts {
  readonly segments: readonly string[];
  readonly ttlSeconds: number;
  readonly negativeTtlSeconds?: number;
}

function makeKey<K extends RedisKeyKind>(kind: K, parts: KeyParts): RedisKey<K> {
  if (!Number.isSafeInteger(parts.ttlSeconds) || parts.ttlSeconds < 1) {
    // A bug in this file, never a caller's mistake: every builder has a positive TTL (noeviction).
    throw new RangeError(`redis key of kind ${kind} without a positive TTL`);
  }
  const key: RedisKey<K> = {
    key: parts.segments.join(":") as RedisKeyName,
    ttlSeconds: parts.ttlSeconds,
    kind,
    ...(parts.negativeTtlSeconds === undefined ? {} : { negativeTtlSeconds: parts.negativeTtlSeconds }),
  };
  return Object.freeze(key);
}

function builder<A extends readonly unknown[], K extends RedisKeyKind>(
  kind: K,
  pattern: string,
  build: (...args: A) => KeyParts,
): RedisKeyBuilder<A, K> {
  const fn = (...args: A): RedisKey<K> => makeKey(kind, build(...args));
  return Object.freeze(Object.assign(fn, { kind, pattern }));
}

/**
 * A tenant-data builder: the first two parameters are always the tenant id and the environment, and the key always
 * starts with `t:<tenantId>:<env>:`; `build` only adds what follows the prefix.
 */
function tenantBuilder<A extends readonly unknown[]>(
  name: string,
  pattern: string,
  build: (...args: A) => KeyParts,
): RedisKeyBuilder<[tenantId: string, env: KeyEnvironment, ...rest: A], "tenant"> {
  return builder("tenant", pattern, (tenantId: string, env: KeyEnvironment, ...rest: A) => {
    const prefix = ["t", part(name, "tenantId", "tenantId", tenantId), oneOf(name, "env", ENVIRONMENTS, env)];
    const parts = build(...rest);
    return { ...parts, segments: [...prefix, ...parts.segments] };
  });
}

/**
 * The key builders of the OTA backend, one per key of ota/docs/architecture.md §7. redis.keys.test.ts lists them by
 * name: a new builder fails that test until it is listed there, where its TTL and its prefix are checked.
 */
export const redisKeys = Object.freeze({
  // -- shared: platform row caches (OADR-0009 point 4), deleted on `vx:invalidate` -----------------------------
  /** `tenant:<tenantId>`: the `platform.tenants` row. */
  tenant: builder("shared", "tenant:<tenantId>", (tenantId: string) => ({
    segments: ["tenant", part("tenant", "tenantId", "tenantId", tenantId)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /** `tenantkey:<key>`: tenant key → tenant id, for `<key>.<STOREFRONT_BASE_DOMAIN>` hosts. */
  tenantByKey: builder("shared", "tenantkey:<key>", (tenantKey: string) => ({
    segments: ["tenantkey", part("tenantByKey", "tenantKey", "tenantKey", tenantKey)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
    negativeTtlSeconds: NEGATIVE_CACHE_TTL_SECONDS,
  })),
  /** `host:<hostname>`: a verified storefront domain → tenant id. */
  host: builder("shared", "host:<hostname>", (hostname: string) => ({
    segments: ["host", part("host", "hostname", "hostname", hostname)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
    negativeTtlSeconds: NEGATIVE_CACHE_TTL_SECONDS,
  })),
  /** `apikey:<prefix>`: the `platform.api_keys` row of a key prefix. */
  apiKey: builder("shared", "apikey:<prefix>", (prefix: string) => ({
    segments: ["apikey", part("apiKey", "prefix", "apiKeyPrefix", prefix)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
    negativeTtlSeconds: NEGATIVE_CACHE_TTL_SECONDS,
  })),
  /** `member:<accountId>:<tenantId>`: a staff member's membership (role, status). */
  member: builder("shared", "member:<accountId>:<tenantId>", (accountId: string, tenantId: string) => ({
    segments: [
      "member",
      part("member", "accountId", "accountId", accountId),
      part("member", "tenantId", "tenantId", tenantId),
    ],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /** `conn:<kind>:<tenantId>:<env>`: a tenant's supplier or payment connection; ciphertext stays encrypted. */
  conn: builder(
    "shared",
    "conn:<amadeus|payment>:<tenantId>:<env>",
    (kind: ConnectionKind, tenantId: string, env: KeyEnvironment) => ({
      segments: [
        "conn",
        oneOf("conn", "kind", CONNECTION_KINDS, kind),
        part("conn", "tenantId", "tenantId", tenantId),
        oneOf("conn", "env", ENVIRONMENTS, env),
      ],
      ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
    }),
  ),

  // -- shared: the supply registry's platform rows (X-061; OBE-146 reads them), deleted on `vx:invalidate` -------
  /**
   * `conn:supply:<tenantId>:<env>`: a tenant's supply rows of one environment (its connection rows with their
   * source ids and switches; a source itself is under `supply:src:`, which its own event deletes), deleted by the
   * tenant's `connection` event, as `conn:<kind>:…` is.
   */
  connSupply: builder("shared", "conn:supply:<tenantId>:<env>", (tenantId: string, env: KeyEnvironment) => ({
    segments: [
      "conn",
      "supply",
      part("connSupply", "tenantId", "tenantId", tenantId),
      oneOf("connSupply", "env", ENVIRONMENTS, env),
    ],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /** `supplier:<supplierId>:<env>`: a supplier's global state in one environment, deleted by its `supplier` event. */
  supplier: builder("shared", "supplier:<supplierId>:<env>", (supplierId: string, env: KeyEnvironment) => ({
    segments: [
      "supplier",
      part("supplier", "supplierId", "supplierId", supplierId),
      oneOf("supplier", "env", ENVIRONMENTS, env),
    ],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /** `supply:src:<sourceId>`: a supply source with its current id and its stop, deleted by its `supply_source` event. */
  supplySource: builder("shared", "supply:src:<sourceId>", (supplySourceId: string) => ({
    segments: ["supply", "src", part("supplySource", "supplySourceId", "supplySourceId", supplySourceId)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /**
   * `supply:id:<supplyId>`: the source of a supply id, current or old. Never invalidated: an id belongs to one source
   * for ever (a rotation adds an id and keeps the old one), so only the TTL ends the entry.
   */
  supplyId: builder("shared", "supply:id:<supplyId>", (supplyId: string) => ({
    segments: ["supply", "id", part("supplyId", "supplyId", "supplyId", supplyId)],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /**
   * `supply:rules:<tenantId>:<env>`: Velexis's supply rules of one environment that apply to one tenant, each with the
   * sources of its current version (PBE-088), deleted for every tenant by a `supply_rule` event.
   */
  supplyRules: builder(
    "shared",
    "supply:rules:<tenantId>:<env>",
    (tenantId: string, env: KeyEnvironment) => ({
      segments: [
        "supply",
        "rules",
        part("supplyRules", "tenantId", "tenantId", tenantId),
        oneOf("supplyRules", "env", ENVIRONMENTS, env),
      ],
      ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
    }),
  ),
  /**
   * `supplier:acct:<id>`: a Velexis supplier account of a supplier other than Amadeus, the columns the OTA role may
   * read (PBE-079); ciphertext stays encrypted. Deleted by its `supplier_account` event.
   */
  supplierAccount: builder("credential", "supplier:acct:<id>", (supplierAccountId: string) => ({
    segments: [
      "supplier",
      "acct",
      part("supplierAccount", "supplierAccountId", "supplierAccountId", supplierAccountId),
    ],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),

  // -- credential: one Amadeus credential set, shared by every OTA on it (ADR-0012, OADR-0001) -----------------
  /** `amadeus:acct:<id>`: the Velexis shared Amadeus account row; ciphertext stays encrypted. */
  amadeusAccount: builder("credential", "amadeus:acct:<id>", (amadeusAccountId: string) => ({
    segments: [
      "amadeus",
      "acct",
      part("amadeusAccount", "amadeusAccountId", "amadeusAccountId", amadeusAccountId),
    ],
    ttlSeconds: PLATFORM_CACHE_TTL_SECONDS,
  })),
  /**
   * `amadeus:token:<credId>:<env>`: the encrypted OAuth access token, kept until `expires_in` − 60 s. Writers pass
   * the token response's `expires_in`; readers may omit it (the TTL is then the one of a standard Amadeus token).
   */
  amadeusToken: builder(
    "credential",
    "amadeus:token:<credId>:<env>",
    (
      credentialId: string,
      env: KeyEnvironment,
      expiresInSeconds: number = AMADEUS_TOKEN_EXPIRES_IN_SECONDS,
    ) => ({
      segments: [
        "amadeus",
        "token",
        part("amadeusToken", "credentialId", "credentialId", credentialId),
        oneOf("amadeusToken", "env", ENVIRONMENTS, env),
      ],
      // A token that lives no longer than the margin is still cached for a second rather than written without a TTL.
      ttlSeconds: Math.max(
        1,
        Math.floor(seconds("amadeusToken", "expiresInSeconds", expiresInSeconds)) -
          AMADEUS_TOKEN_EXPIRY_MARGIN_SECONDS,
      ),
    }),
  ),
  /** `amadeus:tokenlock:<credId>:<env>`: single flight of a token refresh (`SET NX EX 10`). */
  amadeusTokenLock: builder(
    "credential",
    "amadeus:tokenlock:<credId>:<env>",
    (credentialId: string, env: KeyEnvironment) => ({
      segments: [
        "amadeus",
        "tokenlock",
        part("amadeusTokenLock", "credentialId", "credentialId", credentialId),
        oneOf("amadeusTokenLock", "env", ENVIRONMENTS, env),
      ],
      ttlSeconds: AMADEUS_TOKEN_LOCK_TTL_SECONDS,
    }),
  ),
  /** `amadeus:badcred:<credId>`: credentials refused by Amadeus; calls answer `424` without a token request. */
  amadeusBadCredentials: builder("credential", "amadeus:badcred:<credId>", (credentialId: string) => ({
    segments: [
      "amadeus",
      "badcred",
      part("amadeusBadCredentials", "credentialId", "credentialId", credentialId),
    ],
    ttlSeconds: AMADEUS_BAD_CREDENTIALS_TTL_SECONDS,
  })),
  /** `rl:amadeus:cred:<credId>:<env>`: the token bucket of a credential set. */
  amadeusCredentialBucket: builder(
    "credential",
    "rl:amadeus:cred:<credId>:<env>",
    (credentialId: string, env: KeyEnvironment) => ({
      segments: [
        "rl",
        "amadeus",
        "cred",
        part("amadeusCredentialBucket", "credentialId", "credentialId", credentialId),
        oneOf("amadeusCredentialBucket", "env", ENVIRONMENTS, env),
      ],
      ttlSeconds: AMADEUS_BUCKET_TTL_SECONDS,
    }),
  ),

  // -- shared: per-tenant Amadeus bucket, staff sessions and revocations, hand-offs ----------------------------
  /** `rl:amadeus:ten:<tenantId>:<env>`: the token bucket of a tenant. */
  amadeusTenantBucket: builder(
    "shared",
    "rl:amadeus:ten:<tenantId>:<env>",
    (tenantId: string, env: KeyEnvironment) => ({
      segments: [
        "rl",
        "amadeus",
        "ten",
        part("amadeusTenantBucket", "tenantId", "tenantId", tenantId),
        oneOf("amadeusTenantBucket", "env", ENVIRONMENTS, env),
      ],
      ttlSeconds: AMADEUS_BUCKET_TTL_SECONDS,
    }),
  ),
  /** `staffsess:<familyId>`: a staff refresh family; rotations keep its absolute expiry (`KEEPTTL`). */
  staffSession: builder("shared", "staffsess:<familyId>", (familyId: string) => ({
    segments: ["staffsess", part("staffSession", "familyId", "familyId", familyId)],
    ttlSeconds: STAFF_FAMILY_LIFETIME_SECONDS,
  })),
  /** `staffdeny:<familyId>`: a revoked staff family, as long as the family could live. */
  staffDeny: builder("shared", "staffdeny:<familyId>", (familyId: string) => ({
    segments: ["staffdeny", part("staffDeny", "familyId", "familyId", familyId)],
    ttlSeconds: STAFF_FAMILY_LIFETIME_SECONDS,
  })),
  /** `staffdeny:acct:<accountId>`: the platform's revocation cut-off of an account (read here, PADR-0007). */
  staffDenyAccount: builder("shared", "staffdeny:acct:<accountId>", (accountId: string) => ({
    segments: ["staffdeny", "acct", part("staffDenyAccount", "accountId", "accountId", accountId)],
    ttlSeconds: STAFF_DENY_TTL_SECONDS,
  })),
  /** `staffdeny:tenant:<tenantId>`: written on `tenant.suspend`, deleted on `tenant.resume` (OADR-0007). */
  staffDenyTenant: builder("shared", "staffdeny:tenant:<tenantId>", (tenantId: string) => ({
    segments: ["staffdeny", "tenant", part("staffDenyTenant", "tenantId", "tenantId", tenantId)],
    ttlSeconds: STAFF_DENY_TTL_SECONDS,
  })),
  /**
   * `staffdeny:member:<staffId>`: the cut-off (epoch ms) of console.auth.signOut with `scope: all` (OBE-059): the staff
   * families of the membership created before it are refused. It lives as long as a family can, so when it expires
   * every family it refused has ended too.
   */
  staffDenyMember: builder("shared", "staffdeny:member:<staffId>", (staffId: string) => ({
    segments: ["staffdeny", "member", part("staffDenyMember", "staffId", "staffId", staffId)],
    ttlSeconds: STAFF_FAMILY_LIFETIME_SECONDS,
  })),
  /** `ptk:<sha256(token)>`: the platform's one-time portal token, taken with `GETDEL` (PADR-0007). */
  portalToken: builder("shared", "ptk:<sha256>", (tokenSha256: string) => ({
    segments: ["ptk", part("portalToken", "tokenSha256", "sha256", tokenSha256)],
    ttlSeconds: PORTAL_TOKEN_TTL_SECONDS,
  })),
  /**
   * `support:handoff:<sha256(token)>`: the platform's one-time handoff of one booking to a holder of the reconciliation
   * role (PBE-093 writes it with `SET … EX 60 NX`; OBE-196 takes it with `GETDEL`; the key is the lead's ruling S17,
   * accepted with the owner's go for wave 72). Shared with the platform's builder, which gives the same key.
   */
  supportHandoff: builder("shared", "support:handoff:<sha256>", (tokenSha256: string) => ({
    segments: ["support", "handoff", part("supportHandoff", "tokenSha256", "sha256", tokenSha256)],
    ttlSeconds: SUPPORT_HANDOFF_TTL_SECONDS,
  })),
  /**
   * `support:session:<sha256(token)>`: a support token that a redeemed handoff opened (OBE-196), bound to one tenant,
   * environment and booking; written and read by the OTA backend only.
   */
  supportSession: builder("shared", "support:session:<sha256>", (tokenSha256: string) => ({
    segments: ["support", "session", part("supportSession", "tokenSha256", "sha256", tokenSha256)],
    ttlSeconds: SUPPORT_SESSION_TTL_SECONDS,
  })),
  /**
   * `opencases:oldest`: one sorted set for every tenant (OBE-175): the member is a tenant id, its score the opening time
   * (epoch ms) of the tenant's oldest open case; a tenant without an open case has no member. No booking data. The
   * watchdog `supply.paid_unticketed_watch` writes it; the worker's readiness reads its first member
   * (health/queue-age.ts). The key's text is Proposed (lead), made after the owner's go for wave 77 and named in the
   * wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78.
   */
  openCases: builder("shared", "opencases:oldest", () => ({
    segments: ["opencases", "oldest"],
    ttlSeconds: OPEN_CASES_TTL_SECONDS,
  })),
  /** `apikey:used:<keyId>`: `{at, ip}` of a key's last use, flushed by the platform worker. */
  apiKeyUsed: builder("shared", "apikey:used:<keyId>", (keyId: string) => ({
    segments: ["apikey", "used", part("apiKeyUsed", "keyId", "keyId", keyId)],
    ttlSeconds: API_KEY_USED_TTL_SECONDS,
  })),
  /**
   * `rl:<throttler>:<tracker>`: a throttler counter (architecture §8), living for its window. `amadeus` is reserved
   * for the Amadeus buckets above.
   */
  throttle: builder(
    "shared",
    "rl:<throttler>:<tracker>",
    (throttler: string, tracker: string, windowSeconds: number) => {
      if (part("throttle", "throttler", "throttler", throttler) === "amadeus") {
        throw new TypeError("redisKeys.throttle: throttler must not be amadeus (the Amadeus buckets use it)");
      }
      return {
        segments: ["rl", throttler, part("throttle", "tracker", "tracker", tracker)],
        ttlSeconds: Math.ceil(seconds("throttle", "windowSeconds", windowSeconds)),
      };
    },
  ),

  // -- tenant: tenant data under t:<tenantId>:<env>: (db README §5) --------------------------------------------
  /** `t:<tenantId>:<env>:sf:<locale>`: the caller-independent part of `storefront.get` (OADR-0012 point 7). */
  sf: tenantBuilder("sf", "t:<tenantId>:<env>:sf:<locale>", (locale: string) => ({
    segments: ["sf", part("sf", "locale", "locale", locale)],
    ttlSeconds: STOREFRONT_CACHE_TTL_SECONDS,
  })),
  /**
   * `t:<tenantId>:<env>:pages:<locale>`: the published content pages of one storefront locale (OADR-0012 point 7,
   * OBE-072), a hash of the page list and each page's blocks, deleted on every page or settings change.
   */
  pages: tenantBuilder("pages", "t:<tenantId>:<env>:pages:<locale>", (locale: string) => ({
    segments: ["pages", part("pages", "locale", "locale", locale)],
    ttlSeconds: STOREFRONT_CACHE_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:search:<sha256>`: single flight of identical searches (normalised criteria hash). */
  search: tenantBuilder("search", "t:<tenantId>:<env>:search:<sha256>", (criteriaSha256: string) => ({
    segments: ["search", part("search", "criteriaSha256", "sha256", criteriaSha256)],
    ttlSeconds: SEARCH_SINGLE_FLIGHT_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:cxq:<bookingId>`: a cancellation quote. */
  cxq: tenantBuilder("cxq", "t:<tenantId>:<env>:cxq:<bookingId>", (bookingId: string) => ({
    segments: ["cxq", part("cxq", "bookingId", "bookingId", bookingId)],
    ttlSeconds: CANCELLATION_QUOTE_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:ac:chk:<checkoutId>`: airline-card attempts of one checkout (at most 3). */
  acChk: tenantBuilder("acChk", "t:<tenantId>:<env>:ac:chk:<checkoutId>", (checkoutId: string) => ({
    segments: ["ac", "chk", part("acChk", "checkoutId", "checkoutId", checkoutId)],
    ttlSeconds: AIRLINE_CARD_ATTEMPTS_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:ac:declines`: airline-card declines of the tenant in the hour since the first (OBE-051). */
  acDeclines: tenantBuilder("acDeclines", "t:<tenantId>:<env>:ac:declines", () => ({
    segments: ["ac", "declines"],
    ttlSeconds: AIRLINE_CARD_DECLINES_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:ac:suspended`: the airline card suspended for an hour after 20 declines (OBE-051). */
  acSuspended: tenantBuilder("acSuspended", "t:<tenantId>:<env>:ac:suspended", () => ({
    segments: ["ac", "suspended"],
    ttlSeconds: AIRLINE_CARD_SUSPENSION_TTL_SECONDS,
  })),
  /** `t:<tenantId>:<env>:authfail:<sha256(email)>`: customer sign-in failures of one identity. */
  authfail: tenantBuilder("authfail", "t:<tenantId>:<env>:authfail:<sha256>", (emailSha256: string) => ({
    segments: ["authfail", part("authfail", "emailSha256", "sha256", emailSha256)],
    ttlSeconds: SIGN_IN_LOCKOUT_TTL_SECONDS,
  })),
  /**
   * `t:<tenantId>:<env>:cust:<customerId>`: whether a signed-in customer may still act (FIX-W29-SECURITY, ADR-0008
   * note of 2026-10-24; identity/customer-access.ts). `1`: the database said so at most a minute ago (the customer
   * guard writes it with `NX`); `0`: account.delete (or a path that disables a customer) revoked it after its commit,
   * in both environments, and the guard reads the database for as long as it lives and caches nothing over it.
   */
  customerAccess: tenantBuilder(
    "customerAccess",
    "t:<tenantId>:<env>:cust:<customerId>",
    (customerId: string) => ({
      segments: ["cust", part("customerAccess", "customerId", "customerId", customerId)],
      ttlSeconds: CUSTOMER_ACCESS_TTL_SECONDS,
    }),
  ),
});

/** The names of the builders. */
export type RedisKeyBuilderName = keyof typeof redisKeys;

// ---- Patterns ----------------------------------------------------------------------------------------------------

/**
 * The keys of one builder that share a prefix, for `SCAN … MATCH` (OBE-012: the `account` invalidation drops every
 * cached membership of the account; FIX-W38-OTA: the `domain` invalidation drops every storefront.get entry of the
 * host's tenant; PBE-088: the `supply_rule` invalidation drops the cached Velexis supply rules of every tenant).
 * `match` is the glob of the scan; `keyOf` turns a name the scan returned back into the builder's key, or `undefined`
 * when the name is not one (so only keys this file would build are deleted).
 */
export interface RedisKeyPattern<K extends RedisKeyKind = RedisKeyKind> {
  /** The `MATCH` glob, such as `member:acc_…:*`; its fixed part has no glob characters. */
  readonly match: string;
  keyOf(name: string): RedisKey<K> | undefined;
}

/** The patterns of the OTA backend, built from validated parts like the keys. */
export const redisKeyPatterns = Object.freeze({
  /** `member:<accountId>:*`: every cached membership of one account, in any tenant. */
  membersOfAccount(accountId: string): RedisKeyPattern<"shared"> {
    const account = part("membersOfAccount", "accountId", "accountId", accountId);
    const prefix = `member:${account}:`;
    return Object.freeze({
      match: `${prefix}*`,
      keyOf(name: string): RedisKey<"shared"> | undefined {
        const tenantId = name.startsWith(prefix) ? name.slice(prefix.length) : "";
        return PARTS.tenantId.pattern.test(tenantId) ? redisKeys.member(account, tenantId) : undefined;
      },
    });
  },
  /**
   * `t:<tenantId>:<env>:sf:*`: every cached storefront.get entry of one tenant and environment, whatever its locale
   * (`sf:und` and the supported locales'; lead decision (2g) of 2026-10-31, second batch, FIX-W38-OTA).
   */
  storefrontEntriesOf(tenantId: string, env: KeyEnvironment): RedisKeyPattern<"tenant"> {
    const tenant = part("storefrontEntriesOf", "tenantId", "tenantId", tenantId);
    const environment = oneOf("storefrontEntriesOf", "env", ENVIRONMENTS, env);
    const prefix = `t:${tenant}:${environment}:sf:`;
    return Object.freeze({
      match: `${prefix}*`,
      keyOf(name: string): RedisKey<"tenant"> | undefined {
        const locale = name.startsWith(prefix) ? name.slice(prefix.length) : "";
        return PARTS.locale.pattern.test(locale) ? redisKeys.sf(tenant, environment, locale) : undefined;
      },
    });
  },
  /**
   * `supply:rules:*`: the cached Velexis supply rules of every tenant and environment (PBE-088). A `supply_rule` event
   * names a rule, not the tenants it applies to, so it drops all of them.
   */
  supplyRulesOfEveryTenant(): RedisKeyPattern<"shared"> {
    const prefix = "supply:rules:";
    return Object.freeze({
      match: `${prefix}*`,
      keyOf(name: string): RedisKey<"shared"> | undefined {
        const parts = name.startsWith(prefix) ? name.slice(prefix.length).split(":") : [];
        const [tenantId, env] = parts;
        return parts.length === 2 &&
          tenantId !== undefined &&
          PARTS.tenantId.pattern.test(tenantId) &&
          (ENVIRONMENTS as readonly string[]).includes(env ?? "")
          ? redisKeys.supplyRules(tenantId, env as KeyEnvironment)
          : undefined;
      },
    });
  },
});
