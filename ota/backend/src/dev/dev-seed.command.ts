// `dev:seed` of dist/cli.js (OBE-007; README §5 and §6, docs/mvp/local-development.md): the demo OTA a developer needs
// before the storefront, the SDK or the OTA admin are of any use locally. Development and tests only: `APP_ENV=production`
// exits 1 before any configuration is read or connection opened, so nothing is written. It needs the platform's
// `dev:seed` (PBE-034) first: the Velexis test Amadeus account and its pool of test offices.
//
// A DEVELOPMENT-ONLY EXCEPTION to "the OTA backend never writes platform tables" (ADR-0003): what the platform's
// sign-up, `createTenant` and provisioning post-steps would write is written here as velexis_migrator
// (DATABASE_MIGRATOR_URL, the owner of the platform tables, which no app process holds on the VM), each row only when
// it is missing, in one transaction:
//
// 1. the tenant `demo` (`tenant_demo`, "Demo Travel", plan `early_access`, status `provisioning`, storefront `test`);
// 2. its storefront sub-domain `demo.<STOREFRONT_BASE_DOMAIN>` (verified, primary), as `createTenant` inserts it;
// 3. its Amadeus `test` connection through the Velexis shared test account: the office the tenant holds in the account's
//    pool, else the oldest available one, assigned to it (`velexis`, the office as default, queuing and owner office,
//    `active`, switched on), as the `assign_amadeus_office` post-step does, on the account's supply source (X-075: the
//    platform's `dev:seed` writes the account with its source; a `velexis` connection shares it, PBE-078). A demo
//    connection on that account without a source (one written before X-075) is pointed at it;
// 4. its Stripe `test` payment connection in `velexis` mode (manual capture, `active`, default), no secret;
// 5. a `pk_test_…` key without origins, an `sk_test_…` key scoped `storefront` and, since FIX-W37-OTA (lead decision
//    (2f) of 2026-10-31), an `sk_test_…` console automation key (`console:automation` with the least permissions the
//    SDK's server-mode smoke test needs, DEV_SEED_KEY_SCOPES) (PADR-0005: 40 base62 characters from the CSPRNG, the
//    14-character prefix, `last4`, `key_hash = hashApiKey(key, pepper)` with the shared pepper of API_KEY_PEPPER_FILE),
//    each only when the tenant has no valid test key of its role (`keyRoleOf`: a secret key with `console:automation`
//    is the console key, any other secret key the storefront's).
//
// 6. since X-055 (ADR-0030 item 21; the lead's ruling on OBE-106), in a transaction of its own, a second test OTA,
//    `demoown` (DEV_OWN_AMADEUS_TENANT: `tenant_demoown`, "Demo Own Amadeus Travel", no storefront host, no payment
//    connection), whose Amadeus `test` connection is its own credentials on the Amadeus stub (`tenant`, `active`), as
//    the platform applies a verified own-credentials submission (PBE-053): the host AMADEUS_BASE_URL_TEST, or when it
//    is unset the Velexis test account's `base_url` (the stub's, as the platform's dev:seed writes it), a made-up
//    client id, a random client secret envelope-encrypted with the KEKs of MASTER_KEY_DIR for the row's own associated
//    data (`platform.supplier_connections.client_secret_ciphertext:<id>`; the stub accepts any non-empty pair, and the
//    secret is never printed), its own office DEV_OWN_AMADEUS_TENANT.officeId (no office of the Velexis pool), on a
//    supply source of its own (X-075: a `tenant` source of `amadeus` in `test` for the OTA, with its first supply id,
//    `sup_` and 16 random Crockford base-32 characters, as the platform's verifier's apply gives one; an own connection
//    without a source gets one), and an `sk_test_…` console automation key with the demo console key's scopes
//    (DEV_SEED_KEY_SCOPES.console), each only when it is missing. Proposed (lead), made after the owner's go for wave
//    75 and named in the wave's report, where the owner may change it: that a run gives a connection of these two OTAs
//    that has no source its source (steps 3 and 6), and the name of the supply id helper (`newDevSupplyId`).
//    2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). The Amadeus tools (the
//    12 `console.amadeus.*` operations, two queue operations and PNR import) are for an OTA with its own active Amadeus
//    connection, and since OBE-106 the API refuses them to every other OTA (`403 FEATURE_DISABLED`), the demo OTA
//    included, so the SDK's server-mode smoke test makes its raw Amadeus reads with this key
//    (SDK_SMOKE_OWN_CONSOLE_KEY). FEATURE_OWN_AMADEUS stays off: dev:seed writes the applied state, as it writes the
//    demo OTA's.
//
// Then it provisions `tenant_demo` and `tenant_demoown` with `ProvisioningService.provisionTenant`, the worker's real
// provisioning function (velexis_provisioner, DATABASE_PROVISIONER_URL; the platform rows read back as velexis_ota_app,
// DATABASE_URL), and, in a transaction per tenant, sets the tenant `active` with `activated_at`, mirrors the ledger
// into `platform.tenant_schema_migrations` and sets `schema_version`, as the platform's `record_migrations` and
// `activate` post-steps do. The raw keys are printed once, on stdout, when they are created, each on its own labelled
// line (DEV_SEED_KEY_LABELS and DEV_SEED_OWN_KEY_LABEL: `  <label> (<key id>): <key>`, which the nightly workflow's SDK
// smoke step reads by label): they are stored nowhere in clear and never logged, so a second run prints none of them (a
// lost key is revoked and rolled in the portal, or the rows are deleted locally before running the seed again; a
// database seeded before a key existed gets that key alone on its next run).
//
// A second run changes nothing: two tenants, two schemas, three keys of the demo OTA and one of the second. Exit codes
// (cli.ts): 0 when both OTAs are active with their schemas, connections and keys; 1 after the production refusal, an
// invalid configuration or KEK folder, a missing platform seed (no test Amadeus account, an account without its supply
// source, no free test office), a tenant `demo` or `demoown` in another state, or a failed provisioning (its code and
// message on stderr). It never prints a DSN, the pepper or a client secret.
import { randomBytes } from "node:crypto";
import {
  ConfigError,
  defineConfig,
  env,
  loadDevEnvFiles,
  readKeyFile,
  type EnvSource,
} from "@velexis/config";
import {
  aadFor,
  API_KEY_PEPPER_MIN_BYTES,
  encryptValue,
  hashApiKey,
  KeyProviderError,
  LocalFileKeyProvider,
  type KeyProvider,
} from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  sql,
  type Kysely,
  type PlatformDatabase,
  type Transaction,
} from "@velexis/db";
import { createLogger, type Logger } from "@velexis/logger";
import type { CliStreams } from "../cli";
import { Clock } from "../common/clock";
import { newId } from "../common/ids";
import { apiConfigSchema, APP_DIR, workerConfigSchema } from "../config";
import {
  createProvisionerDatabase,
  DEFAULT_PROVISIONING_OPTIONS,
  ProvisioningService,
  type ProvisioningOptions,
} from "../provisioning/provisioning.service";
import { PlatformReadRepository } from "../tenancy/platform-read.repository";

/** The command word. */
export const DEV_SEED_COMMAND = "dev:seed";

/** The process name of the command's log lines and PostgreSQL connections. */
export const DEV_SEED_APP = "ota-cli-dev-seed";

/** The demo OTA. */
export const DEV_TENANT = Object.freeze({
  key: "demo",
  name: "Demo Travel",
  schemaName: "tenant_demo",
  planCode: "early_access",
  defaultCurrency: "EUR",
  defaultLocale: "en",
  /** The card statement suffix of its Stripe connection (`^[A-Za-z0-9][A-Za-z0-9 .&-]{1,21}$`). */
  statementDescriptorSuffix: "DEMO TRAVEL",
} as const);

/**
 * The second test OTA (step 6 of the file header, X-055): its test connection is its own Amadeus credentials on the
 * stub, so the Amadeus tools serve it.
 */
export const DEV_OWN_AMADEUS_TENANT = Object.freeze({
  key: "demoown",
  name: "Demo Own Amadeus Travel",
  schemaName: "tenant_demoown",
  planCode: "early_access",
  defaultCurrency: "EUR",
  defaultLocale: "en",
  /** The office of its own credentials (`^[A-Z0-9]{9}$`), outside the Velexis pool. */
  officeId: "OWN1A0001",
  /** The client id of its own credentials (made up: the stub accepts any non-empty pair). */
  clientId: "velexis-dev-seed-own",
} as const);

/** The environment of everything dev:seed creates: the demo OTA stays in test. */
const ENVIRONMENT = "test";

/** The names of the keys, as the portal lists them. */
export const DEV_SEED_KEY_NAMES = Object.freeze({
  publishable: "dev:seed publishable test key",
  secret: "dev:seed secret test key",
  console: "dev:seed console automation test key",
} as const);

/**
 * The label of each key's line in the output, which the nightly workflow's SDK smoke step finds the key by
 * (.github/workflows/e2e.yml: `grep -E '^  <label> '`): no label starts another.
 */
export const DEV_SEED_KEY_LABELS = Object.freeze({
  publishable: "Publishable test key",
  secret: "Secret test key",
  console: "Console automation test key",
} as const);

/** The name of the second OTA's console automation key (step 6), as the portal lists it. */
export const DEV_SEED_OWN_KEY_NAME = "dev:seed own Amadeus console automation test key";

/**
 * The label of the second OTA's console automation key line (step 6), which the nightly workflow's SDK smoke step reads
 * as SDK_SMOKE_OWN_CONSOLE_KEY: it starts no other label, and no other label starts it.
 */
export const DEV_SEED_OWN_KEY_LABEL = "Own Amadeus console automation test key";

/**
 * `platform.api_keys.scopes` of each key (PADR-0005 item 6, `scopeProblem` of api-key.verifier.ts). The console key
 * (lead decision (2f) of 2026-10-31, FIX-W37-OTA) is for the SDK's server-mode smoke test (ota/sdk/test/smoke/
 * server-mode.smoke.test.js), least privilege: `console:automation` and only the permissions of the console calls that
 * test makes with the key alone (the permission guard checks those against the key's scopes; scope.guard.ts):
 *
 *   amadeus:read   console.amadeus.getFlightOffers, console.amadeus.getQueue and console.amadeus.getFlightOrder,
 *                  which the test makes with the second OTA's key (step 6, the same scopes): since OBE-106 the API
 *                  refuses the Amadeus tools to an OTA without an active Amadeus connection of its own
 *                  (`403 FEATURE_DISABLED`), and the demo OTA's connection is on the Velexis account, so the demo
 *                  key's getFlightOffers proves that refusal; the permission guard checks `amadeus:read` first
 *
 * Its other console calls carry the staff token it signs in (console.auth.signIn with a test portal token, as the
 * scope guard lets any secret key not scoped `storefront` do): console.auth.me and console.auth.signOut need the
 * session and no permission, and console.bookings.list and console.customers.list are checked against the staff
 * member's role, never against the key (scope.guard.ts). console.bookings.create is a deferred route
 * (pending-operations.ts): it answers `501 NOT_IMPLEMENTED` without any role or permission check, because the staff,
 * scope and permission guards check only operations bound to the document (KI-028). No write, issue, cancel, refund,
 * settings or raw Amadeus write permission; the smoke test proves a key-only call outside these permissions is refused.
 */
export const DEV_SEED_KEY_SCOPES = Object.freeze({
  publishable: Object.freeze([] as string[]),
  secret: Object.freeze(["storefront"]),
  console: Object.freeze(["console:automation", "amadeus:read"]),
} as const);
// The second OTA's console key (step 6) has the console key's scopes. Since X-055 the smoke test makes the three raw
// Amadeus reads above with that key, against that OTA's own connection; since OBE-106 the demo OTA's key is refused
// them (`403 FEATURE_DISABLED`), which the test proves on getFlightOffers.

/** The variables dev:seed reads (README §3; root and app `.env.local` locally). */
export const DEV_SEED_CONFIG_SCHEMA = {
  APP_ENV: workerConfigSchema.APP_ENV,
  LOG_LEVEL: workerConfigSchema.LOG_LEVEL,
  // velexis_ota_app: provisionTenant re-reads the tenant through the read-only platform repository.
  DATABASE_URL: workerConfigSchema.DATABASE_URL,
  // velexis_provisioner: the provisioning transaction.
  DATABASE_PROVISIONER_URL: workerConfigSchema.DATABASE_PROVISIONER_URL,
  // velexis_migrator: the development-only platform writes (the file header). Never in an app's configuration.
  DATABASE_MIGRATOR_URL: env.url({ protocols: ["postgres:", "postgresql:"] }),
  API_KEY_PEPPER_FILE: apiConfigSchema.API_KEY_PEPPER_FILE,
  STOREFRONT_BASE_DOMAIN: apiConfigSchema.STOREFRONT_BASE_DOMAIN,
  // The KEKs that seal the second OTA's own client secret (step 6), the API's: it decrypts the secret for a token.
  MASTER_KEY_DIR: apiConfigSchema.MASTER_KEY_DIR,
  MASTER_KEY_CURRENT: apiConfigSchema.MASTER_KEY_CURRENT,
  // The host of the second OTA's own credentials (step 6); when unset, the Velexis test account's (the stub's locally).
  AMADEUS_BASE_URL_TEST: apiConfigSchema.AMADEUS_BASE_URL_TEST,
} as const;

// ---- API keys (PADR-0005) ----------------------------------------------------------------------------------------

/** The base62 characters after `pk_test_` / `sk_test_` (PADR-0005 item 1). */
export const API_KEY_SECRET_LENGTH = 40;
/** The visible, unique prefix: the first 14 characters (PADR-0005 item 2). */
export const API_KEY_PREFIX_LENGTH = 14;
/** How many keys are made at most when their prefix exists already (PADR-0005 item 2). */
const API_KEY_MAX_TRIES = 3;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Bytes from 248 up are drawn again, so every character is uniform (248 = 4 × 62). */
const BASE62_BYTE_LIMIT = 248;

/** `length` uniform base62 characters from the CSPRNG (rejection sampling). */
export function randomBase62(length: number): string {
  let text = "";
  while (text.length < length) {
    const bytes = randomBytes(length - text.length + 8);
    for (const byte of bytes) {
      if (byte < BASE62_BYTE_LIMIT && text.length < length) {
        text += BASE62[byte % 62] ?? "";
      }
    }
    bytes.fill(0);
  }
  return text;
}

export type DevKeyKind = keyof typeof DEV_SEED_KEY_NAMES;

/** `platform.api_keys.kind` of each key: the console key is a secret key. */
export function apiKeyKindOf(kind: DevKeyKind): "publishable" | "secret" {
  return kind === "publishable" ? "publishable" : "secret";
}

/**
 * The role of a valid key of the tenant: a publishable key, the console key (a secret key with `console:automation`),
 * or the storefront's secret key (any other secret key), so each is created only when the tenant has none of its role.
 */
export function keyRoleOf(kind: string, scopes: readonly string[]): DevKeyKind | undefined {
  if (kind === "publishable") {
    return "publishable";
  }
  if (kind !== "secret") {
    return undefined;
  }
  return scopes.includes("console:automation") ? "console" : "secret";
}

/** A new test key of `kind`: the full key (shown once) and the columns of its row. */
export function newTestKey(
  kind: DevKeyKind,
  pepper: Buffer,
): { readonly key: string; readonly prefix: string; readonly last4: string; readonly keyHash: string } {
  const key = `${kind === "publishable" ? "pk" : "sk"}_${ENVIRONMENT}_${randomBase62(API_KEY_SECRET_LENGTH)}`;
  return {
    key,
    prefix: key.slice(0, API_KEY_PREFIX_LENGTH),
    last4: key.slice(-4),
    keyHash: hashApiKey(key, pepper),
  };
}

// ---- The seed ----------------------------------------------------------------------------------------------------

type MigratorDb = Kysely<PlatformDatabase>;
type MigratorTx = Transaction<PlatformDatabase>;

/** Something the platform's dev:seed should have created, or a state dev:seed does not change. */
export class DevSeedRefusal extends Error {
  override readonly name = "DevSeedRefusal";
}

/** What the platform rows step found or did. */
export interface PlatformSeedOutcome {
  readonly tenantId: string;
  readonly tenantCreated: boolean;
  readonly tenantStatus: string;
  readonly hostname: string;
  readonly domainCreated: boolean;
  readonly officeId: string | null;
  readonly connectionCreated: boolean;
  readonly amadeusAccountStatus: string;
  readonly paymentConnectionCreated: boolean;
  /** The keys created by this run, with their full text (shown once). */
  readonly createdKeys: ReadonlyArray<{
    readonly kind: DevKeyKind;
    readonly id: string;
    readonly key: string;
  }>;
  /** The kinds whose valid test key existed already. */
  readonly existingKeys: readonly DevKeyKind[];
}

/** The tenant statuses dev:seed continues from: before or after its own provisioning. */
const SEEDABLE_STATUSES: readonly string[] = ["provisioning", "active"];

/** What a tenant row of dev:seed is made of (DEV_TENANT, DEV_OWN_AMADEUS_TENANT). */
interface DevTenantSpec {
  readonly key: string;
  readonly name: string;
  readonly planCode: string;
  readonly defaultCurrency: string;
  readonly defaultLocale: string;
}

async function seedTenantRow(
  trx: MigratorTx,
  now: Date,
  spec: DevTenantSpec = DEV_TENANT,
): Promise<{ id: string; created: boolean; status: string }> {
  const id = newId("ten", now);
  const inserted = await trx
    .insertInto("platform.tenants")
    .values({
      id,
      key: spec.key,
      name: spec.name,
      status: "provisioning",
      plan_code: spec.planCode,
      default_currency: spec.defaultCurrency,
      default_locale: spec.defaultLocale,
      storefront_environment: ENVIRONMENT,
      created_at: now,
      updated_at: now,
    })
    .onConflict((conflict) => conflict.column("key").doNothing())
    .returning(["id", "status"])
    .executeTakeFirst();
  if (inserted !== undefined) {
    return { id: inserted.id, created: true, status: inserted.status };
  }
  const existing = await trx
    .selectFrom("platform.tenants")
    .select(["id", "status"])
    .where("key", "=", spec.key)
    .forUpdate()
    .executeTakeFirstOrThrow();
  return { id: existing.id, created: false, status: existing.status };
}

async function seedSubdomain(
  trx: MigratorTx,
  tenantId: string,
  hostname: string,
  now: Date,
): Promise<boolean> {
  const inserted = await trx
    .insertInto("platform.tenant_domains")
    .values({
      id: newId("dom", now),
      tenant_id: tenantId,
      hostname,
      kind: "subdomain",
      purpose: "storefront",
      is_primary: true,
      verification_status: "verified",
      verified_at: now,
      created_at: now,
      updated_at: now,
    })
    // The host name is unique, and so is a tenant's primary storefront host: either conflict keeps what is there.
    .onConflict((conflict) => conflict.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (inserted !== undefined) {
    return true;
  }
  const owner = await trx
    .selectFrom("platform.tenant_domains")
    .select("tenant_id")
    .where("hostname", "=", hostname)
    .executeTakeFirst();
  if (owner === undefined) {
    throw new DevSeedRefusal(
      `The tenant ${DEV_TENANT.key} has another primary storefront host than ${hostname} (was STOREFRONT_BASE_DOMAIN ` +
        "changed?); dev:seed leaves it alone.",
    );
  }
  if (owner.tenant_id !== tenantId) {
    throw new DevSeedRefusal(
      `The host name ${hostname} belongs to another tenant; dev:seed leaves it alone.`,
    );
  }
  return false;
}

/** Crockford's base-32 alphabet (no I, L, O or U), as ULIDs and supply ids use it. */
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A new supply id: `sup_` and 16 Crockford base-32 characters of 80 random bits from the CSPRNG, no time part (the
 * CHECK `supply_source_ids_supply_id_ck` of platform migration 0005), as the platform's SupplyIdGenerator draws one.
 */
export function newDevSupplyId(): string {
  let bits = 0n;
  for (const byte of randomBytes(10)) {
    bits = (bits << 8n) | BigInt(byte);
  }
  let text = "";
  for (let index = 0; index < 16; index += 1) {
    text = `${CROCKFORD_BASE32[Number(bits & 31n)] ?? "0"}${text}`;
    bits >>= 5n;
  }
  return `sup_${text}`;
}

/**
 * The OTA's own source of Amadeus in `test` (step 6): a new `tenant` source (`ssr_` and a ULID) with its first supply
 * id, as the platform's verifier's apply writes one (SupplySources.ensureOwnSource, PBE-080). Answers its id.
 */
async function insertOwnSupplySource(trx: MigratorTx, tenantId: string, now: Date): Promise<string> {
  const id = newId("ssr", now);
  await trx
    .insertInto("platform.supply_sources")
    .values({
      id,
      supplier_id: "amadeus",
      environment: ENVIRONMENT,
      credential_source: "tenant",
      tenant_id: tenantId,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await trx
    .insertInto("platform.supply_source_ids")
    .values({ supply_id: newDevSupplyId(), supply_source_id: id, issued_at: now })
    .execute();
  return id;
}

/** The Amadeus test connection (step 3 of the file header). */
async function seedAmadeusConnection(
  trx: MigratorTx,
  tenantId: string,
  now: Date,
): Promise<{ officeId: string | null; created: boolean; accountStatus: string }> {
  const account = await trx
    .selectFrom("platform.amadeus_accounts")
    .select(["id", "status", "supply_source_id"])
    .where("environment", "=", ENVIRONMENT)
    .executeTakeFirst();
  if (account === undefined) {
    throw new DevSeedRefusal(
      "There is no Velexis test Amadeus account: run the platform's dev:seed first " +
        "(pnpm --filter @velexis/platform-backend dev:seed), then this one again.",
    );
  }
  // The account's supply source, which the demo OTA's connection shares (X-075).
  const sourceId = account.supply_source_id;
  if (sourceId === null) {
    throw new DevSeedRefusal(
      "The Velexis test Amadeus account has no supply source: run the platform's dev:seed first " +
        "(pnpm --filter @velexis/platform-backend dev:seed), then this one again.",
    );
  }
  const existing = await trx
    .selectFrom("platform.supplier_connections")
    .select(["id", "default_office_id", "credential_source", "amadeus_account_id", "supply_source_id"])
    .where("tenant_id", "=", tenantId)
    .where("provider", "=", "amadeus")
    .where("environment", "=", ENVIRONMENT)
    .executeTakeFirst();
  if (existing !== undefined) {
    if (
      existing.supply_source_id === null &&
      existing.credential_source === "velexis" &&
      existing.amadeus_account_id === account.id
    ) {
      await trx
        .updateTable("platform.supplier_connections")
        .set({ supply_source_id: sourceId })
        .where("id", "=", existing.id)
        .where("supply_source_id", "is", null)
        .execute();
    }
    return { officeId: existing.default_office_id, created: false, accountStatus: account.status };
  }
  let office = await trx
    .selectFrom("platform.amadeus_offices")
    .select(["id", "office_id"])
    .where("amadeus_account_id", "=", account.id)
    .where("assigned_tenant_id", "=", tenantId)
    .where("status", "=", "assigned")
    .executeTakeFirst();
  if (office === undefined) {
    office = await trx
      .selectFrom("platform.amadeus_offices")
      .select(["id", "office_id"])
      .where("amadeus_account_id", "=", account.id)
      .where("status", "=", "available")
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .limit(1)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (office === undefined) {
      throw new DevSeedRefusal(
        "The Velexis test Amadeus account has no available office: run the platform's dev:seed first, or add an " +
          "office to the pool in the platform admin.",
      );
    }
    await trx
      .updateTable("platform.amadeus_offices")
      .set({
        status: "assigned",
        assigned_tenant_id: tenantId,
        assigned_at: now,
        release_requested_at: null,
        version: sql<number>`version + 1`,
        updated_at: now,
      })
      .where("id", "=", office.id)
      .where("status", "=", "available")
      .executeTakeFirstOrThrow();
  }
  await trx
    .insertInto("platform.supplier_connections")
    .values({
      id: newId("sc", now),
      tenant_id: tenantId,
      provider: "amadeus",
      environment: ENVIRONMENT,
      credential_source: "velexis",
      amadeus_account_id: account.id,
      supply_source_id: sourceId,
      sales_enabled: true,
      office_ids: [office.office_id],
      default_office_id: office.office_id,
      queuing_office_id: office.office_id,
      owner_office_id: office.office_id,
      // jsonb columns are written as JSON text.
      ticketing_defaults: JSON.stringify({}),
      monitored_queues: JSON.stringify([]),
      status: "active",
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { officeId: office.office_id, created: true, accountStatus: account.status };
}

async function seedPaymentConnection(trx: MigratorTx, tenantId: string, now: Date): Promise<boolean> {
  const inserted = await trx
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc", now),
      tenant_id: tenantId,
      provider: "stripe",
      environment: ENVIRONMENT,
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: DEV_TENANT.statementDescriptorSuffix,
      created_at: now,
      updated_at: now,
    })
    .onConflict((conflict) => conflict.columns(["tenant_id", "provider", "environment"]).doNothing())
    .returning("id")
    .executeTakeFirst();
  return inserted !== undefined;
}

/** The roles (`keyRoleOf`) of which the tenant has a valid (neither revoked nor expired) test key. */
async function validKeyRoles(trx: MigratorTx, tenantId: string, now: Date): Promise<Set<DevKeyKind>> {
  const rows = await trx
    .selectFrom("platform.api_keys")
    .select(["kind", "scopes"])
    .where("tenant_id", "=", tenantId)
    .where("environment", "=", ENVIRONMENT)
    .where("revoked_at", "is", null)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
    .execute();
  const roles = new Set<DevKeyKind>();
  for (const row of rows) {
    const role = keyRoleOf(row.kind, row.scopes);
    if (role !== undefined) {
      roles.add(role);
    }
  }
  return roles;
}

async function insertKey(
  trx: MigratorTx,
  tenantId: string,
  kind: DevKeyKind,
  pepper: Buffer,
  now: Date,
  name: string = DEV_SEED_KEY_NAMES[kind],
): Promise<{ id: string; key: string }> {
  for (let attempt = 0; attempt < API_KEY_MAX_TRIES; attempt += 1) {
    const made = newTestKey(kind, pepper);
    const id = newId("key", now);
    const inserted = await trx
      .insertInto("platform.api_keys")
      .values({
        id,
        tenant_id: tenantId,
        name,
        kind: apiKeyKindOf(kind),
        environment: ENVIRONMENT,
        prefix: made.prefix,
        key_hash: made.keyHash,
        last4: made.last4,
        allowed_origins: [],
        scopes: [...DEV_SEED_KEY_SCOPES[kind]],
        created_at: now,
        updated_at: now,
      })
      // A prefix that exists already costs a new key, not the transaction (PADR-0005 item 2).
      .onConflict((conflict) => conflict.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (inserted !== undefined) {
      return { id, key: made.key };
    }
  }
  throw new Error(`dev:seed: no unused prefix for a ${kind} key after ${API_KEY_MAX_TRIES} tries`);
}

/** Steps 1 to 5 of the file header, in one transaction as velexis_migrator. */
export async function seedPlatformRows(
  migrator: MigratorDb,
  options: { readonly baseDomain: string; readonly pepper: Buffer; readonly now: Date },
): Promise<PlatformSeedOutcome> {
  const { now, pepper } = options;
  const hostname = `${DEV_TENANT.key}.${options.baseDomain}`;
  return migrator.transaction().execute(async (trx) => {
    const tenant = await seedTenantRow(trx, now);
    if (!SEEDABLE_STATUSES.includes(tenant.status)) {
      throw new DevSeedRefusal(
        `The tenant ${DEV_TENANT.key} (${tenant.id}) is ${tenant.status}; dev:seed only continues a provisioning or ` +
          "active demo tenant and changes nothing else.",
      );
    }
    const domainCreated = await seedSubdomain(trx, tenant.id, hostname, now);
    const amadeus = await seedAmadeusConnection(trx, tenant.id, now);
    const paymentConnectionCreated = await seedPaymentConnection(trx, tenant.id, now);
    const valid = await validKeyRoles(trx, tenant.id, now);
    const createdKeys: Array<{ kind: DevKeyKind; id: string; key: string }> = [];
    const existingKeys: DevKeyKind[] = [];
    for (const kind of ["publishable", "secret", "console"] as const) {
      if (valid.has(kind)) {
        existingKeys.push(kind);
      } else {
        createdKeys.push({ kind, ...(await insertKey(trx, tenant.id, kind, pepper, now)) });
      }
    }
    return {
      tenantId: tenant.id,
      tenantCreated: tenant.created,
      tenantStatus: tenant.status,
      hostname,
      domainCreated,
      officeId: amadeus.officeId,
      connectionCreated: amadeus.created,
      amadeusAccountStatus: amadeus.accountStatus,
      paymentConnectionCreated,
      createdKeys,
      existingKeys,
    };
  });
}

/** What the second OTA's step (step 6 of the file header) found or did. */
export interface OwnAmadeusSeedOutcome {
  readonly tenantId: string;
  readonly tenantCreated: boolean;
  readonly tenantStatus: string;
  /** Its test connection's source (`tenant` as dev:seed writes it) and default office. */
  readonly credentialSource: string;
  readonly officeId: string | null;
  readonly connectionCreated: boolean;
  /** The console key created by this run, with its full text (shown once); `undefined` when a valid one existed. */
  readonly createdKey: { readonly id: string; readonly key: string } | undefined;
}

/** The host of the Velexis test account (the stub's in development): the second OTA's own host by default (step 6). */
async function velexisTestBaseUrl(trx: MigratorTx): Promise<string> {
  const account = await trx
    .selectFrom("platform.amadeus_accounts")
    .select("base_url")
    .where("environment", "=", ENVIRONMENT)
    .executeTakeFirst();
  if (account === undefined) {
    throw new DevSeedRefusal(
      "There is no Velexis test Amadeus account: run the platform's dev:seed first " +
        "(pnpm --filter @velexis/platform-backend dev:seed), then this one again.",
    );
  }
  return account.base_url;
}

/** The second OTA's own Amadeus test connection (step 6), only when the tenant has no test connection yet. */
async function seedOwnAmadeusConnection(
  trx: MigratorTx,
  tenantId: string,
  options: { readonly keys: KeyProvider; readonly baseUrl: string | undefined; readonly now: Date },
): Promise<{ credentialSource: string; officeId: string | null; created: boolean }> {
  const existing = await trx
    .selectFrom("platform.supplier_connections")
    .select(["id", "credential_source", "default_office_id", "supply_source_id"])
    .where("tenant_id", "=", tenantId)
    .where("provider", "=", "amadeus")
    .where("environment", "=", ENVIRONMENT)
    .executeTakeFirst();
  if (existing !== undefined) {
    if (existing.supply_source_id === null && existing.credential_source === "tenant") {
      // An own connection written before X-075: it gets its own source now.
      const sourceId = await insertOwnSupplySource(trx, tenantId, options.now);
      await trx
        .updateTable("platform.supplier_connections")
        .set({ supply_source_id: sourceId })
        .where("id", "=", existing.id)
        .where("supply_source_id", "is", null)
        .execute();
    }
    return {
      credentialSource: existing.credential_source,
      officeId: existing.default_office_id,
      created: false,
    };
  }
  const { now } = options;
  const baseUrl = options.baseUrl ?? (await velexisTestBaseUrl(trx));
  const id = newId("sc", now);
  const office = DEV_OWN_AMADEUS_TENANT.officeId;
  // A random client secret, sealed at once for this row and never printed or kept in clear.
  const { ciphertext, kekId } = await encryptValue(randomBytes(32).toString("base64url"), {
    aad: aadFor("platform", "supplier_connections", "client_secret_ciphertext", id),
    keys: options.keys,
  });
  const sourceId = await insertOwnSupplySource(trx, tenantId, now);
  await trx
    .insertInto("platform.supplier_connections")
    .values({
      id,
      tenant_id: tenantId,
      provider: "amadeus",
      environment: ENVIRONMENT,
      credential_source: "tenant",
      supply_source_id: sourceId,
      sales_enabled: true,
      base_url: baseUrl,
      client_id: DEV_OWN_AMADEUS_TENANT.clientId,
      client_secret_ciphertext: ciphertext,
      encryption_key_id: kekId,
      office_ids: [office],
      default_office_id: office,
      queuing_office_id: office,
      owner_office_id: office,
      // jsonb columns are written as JSON text.
      ticketing_defaults: JSON.stringify({}),
      monitored_queues: JSON.stringify([]),
      status: "active",
      last_verified_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { credentialSource: "tenant", officeId: office, created: true };
}

/** Step 6 of the file header, in one transaction as velexis_migrator. */
export async function seedOwnAmadeusRows(
  migrator: MigratorDb,
  options: {
    readonly pepper: Buffer;
    readonly keys: KeyProvider;
    /** AMADEUS_BASE_URL_TEST; `undefined`: the Velexis test account's host. */
    readonly baseUrl: string | undefined;
    readonly now: Date;
  },
): Promise<OwnAmadeusSeedOutcome> {
  const { now, pepper } = options;
  return migrator.transaction().execute(async (trx) => {
    const tenant = await seedTenantRow(trx, now, DEV_OWN_AMADEUS_TENANT);
    if (!SEEDABLE_STATUSES.includes(tenant.status)) {
      throw new DevSeedRefusal(
        `The tenant ${DEV_OWN_AMADEUS_TENANT.key} (${tenant.id}) is ${tenant.status}; dev:seed only continues a ` +
          "provisioning or active second test OTA and changes nothing else.",
      );
    }
    const connection = await seedOwnAmadeusConnection(trx, tenant.id, options);
    const valid = await validKeyRoles(trx, tenant.id, now);
    const createdKey = valid.has("console")
      ? undefined
      : await insertKey(trx, tenant.id, "console", pepper, now, DEV_SEED_OWN_KEY_NAME);
    return {
      tenantId: tenant.id,
      tenantCreated: tenant.created,
      tenantStatus: tenant.status,
      credentialSource: connection.credentialSource,
      officeId: connection.officeId,
      connectionCreated: connection.created,
      createdKey,
    };
  });
}

/**
 * The platform's side of a successful provisioning, in one transaction: the ledger mirror and `schema_version`
 * (`record_migrations`), then `provisioning → active` with `activated_at` (`activate`). Returns true when this call
 * activated the tenant.
 */
export async function recordProvisioning(
  migrator: MigratorDb,
  tenantId: string,
  payload: {
    readonly schemaName: string;
    readonly schemaVersion: string;
    readonly migrations: ReadonlyArray<{
      readonly version: string;
      readonly checksum: string;
      readonly phase: string;
      readonly appliedAt: string;
      readonly durationMs: number | null;
    }>;
  },
  now: Date,
): Promise<boolean> {
  return migrator.transaction().execute(async (trx) => {
    for (const migration of payload.migrations) {
      const finishedAt = new Date(migration.appliedAt);
      const values = {
        schema_name: payload.schemaName,
        checksum: migration.checksum,
        phase: migration.phase,
        status: "applied",
        runner_id: DEV_SEED_COMMAND,
        started_at:
          migration.durationMs === null ? finishedAt : new Date(finishedAt.getTime() - migration.durationMs),
        finished_at: finishedAt,
        duration_ms: migration.durationMs,
        error: null,
        updated_at: now,
      };
      await trx
        .insertInto("platform.tenant_schema_migrations")
        .values({ ...values, tenant_id: tenantId, version: migration.version, created_at: now })
        .onConflict((conflict) => conflict.columns(["tenant_id", "version"]).doUpdateSet(values))
        .execute();
    }
    await trx
      .updateTable("platform.tenants")
      .set({ schema_version: payload.schemaVersion, updated_at: now })
      .where("id", "=", tenantId)
      .where((eb) =>
        eb.or([eb("schema_version", "is", null), eb("schema_version", "!=", payload.schemaVersion)]),
      )
      .execute();
    const activated = await trx
      .updateTable("platform.tenants")
      .set({ status: "active", activated_at: now, version: sql<number>`version + 1`, updated_at: now })
      .where("id", "=", tenantId)
      .where("status", "=", "provisioning")
      .returning("id")
      .executeTakeFirst();
    return activated !== undefined;
  });
}

// ---- The command -------------------------------------------------------------------------------------------------

/** What `runDevSeed` gets from cli.ts. */
export interface DevSeedIo extends CliStreams {
  /** The configuration variables instead of the process environment and `.env.local` files (tests). */
  readonly env?: EnvSource | undefined;
  /** The tenant migrations folder and template folder (tests); default the release's. */
  readonly provisioning?: ProvisioningOptions | undefined;
}

/** APP_ENV as the source gives it, before any `.env.local` file is read; `undefined` when missing or invalid. */
function plainAppEnv(source: EnvSource | undefined): string | undefined {
  try {
    return defineConfig({ APP_ENV: DEV_SEED_CONFIG_SCHEMA.APP_ENV }, source).APP_ENV;
  } catch (error) {
    if (error instanceof ConfigError) {
      return undefined;
    }
    throw error;
  }
}

function refuseProduction(io: CliStreams): number {
  io.stderr.write(
    `${DEV_SEED_COMMAND} creates development data and refuses APP_ENV=production; nothing was written.\n`,
  );
  return 1;
}

function loadDevSeedConfig(source: EnvSource | undefined) {
  if (source !== undefined) {
    return defineConfig(DEV_SEED_CONFIG_SCHEMA, source);
  }
  loadDevEnvFiles({ appDir: APP_DIR });
  return defineConfig(DEV_SEED_CONFIG_SCHEMA);
}

function cliLogger(config: { APP_ENV: string; LOG_LEVEL: string }, io: CliStreams): Logger {
  const level = config.LOG_LEVEL === "debug" ? "debug" : config.LOG_LEVEL === "error" ? "error" : "warn";
  return createLogger({
    app: DEV_SEED_APP,
    env: config.APP_ENV,
    level,
    destination: { write: (line: string) => void io.stderr.write(line) },
  });
}

function seedLines(outcome: PlatformSeedOutcome): string[] {
  const state = (created: boolean): string => (created ? "created" : "exists already");
  const lines = [
    `Tenant ${DEV_TENANT.key} (${outcome.tenantId}), schema ${DEV_TENANT.schemaName}: ${state(outcome.tenantCreated)}.`,
    `Storefront host ${outcome.hostname}: ${state(outcome.domainCreated)}.`,
    `Amadeus test connection through the Velexis test account (${outcome.amadeusAccountStatus}), office ` +
      `${outcome.officeId ?? "none"}: ${state(outcome.connectionCreated)}.`,
    `Stripe test payment connection (velexis mode): ${state(outcome.paymentConnectionCreated)}.`,
  ];
  for (const kind of outcome.existingKeys) {
    lines.push(`${DEV_SEED_KEY_LABELS[kind]}: exists already (its key was shown when dev:seed created it).`);
  }
  if (outcome.createdKeys.length > 0) {
    lines.push("Test API keys created. Shown once, never again:");
    for (const created of outcome.createdKeys) {
      // One key per line, after its label (DEV_SEED_KEY_LABELS), which the nightly SDK smoke step reads it by.
      lines.push(`  ${DEV_SEED_KEY_LABELS[created.kind]} (${created.id}): ${created.key}`);
    }
  }
  return lines;
}

function ownSeedLines(outcome: OwnAmadeusSeedOutcome): string[] {
  const state = (created: boolean): string => (created ? "created" : "exists already");
  const lines = [
    `Tenant ${DEV_OWN_AMADEUS_TENANT.key} (${outcome.tenantId}), schema ${DEV_OWN_AMADEUS_TENANT.schemaName}: ` +
      `${state(outcome.tenantCreated)}.`,
    `Amadeus test connection on its own credentials (${outcome.credentialSource}), office ` +
      `${outcome.officeId ?? "none"}: ${state(outcome.connectionCreated)}.`,
  ];
  if (outcome.createdKey === undefined) {
    lines.push(`${DEV_SEED_OWN_KEY_LABEL}: exists already (its key was shown when dev:seed created it).`);
  } else {
    lines.push(
      "Test API key created. Shown once, never again:",
      // After its label (DEV_SEED_OWN_KEY_LABEL), which the nightly SDK smoke step reads it by.
      `  ${DEV_SEED_OWN_KEY_LABEL} (${outcome.createdKey.id}): ${outcome.createdKey.key}`,
    );
  }
  return lines;
}

/** `dev:seed` (see the file header). */
export async function runDevSeed(args: readonly string[], io: DevSeedIo): Promise<number> {
  if (args.length > 0) {
    io.stderr.write(
      `${DEV_SEED_COMMAND}: the command takes no arguments.\nUsage: node dist/cli.js ${DEV_SEED_COMMAND}\n`,
    );
    return 1;
  }
  if (plainAppEnv(io.env) === "production") {
    return refuseProduction(io);
  }
  let config: ReturnType<typeof loadDevSeedConfig>;
  let pepper: Buffer;
  let keys: KeyProvider;
  try {
    config = loadDevSeedConfig(io.env);
    if (config.APP_ENV === "production") {
      return refuseProduction(io);
    }
    const key = readKeyFile(config.API_KEY_PEPPER_FILE, { minBytes: API_KEY_PEPPER_MIN_BYTES });
    if (!Buffer.isBuffer(key)) {
      throw new TypeError("API_KEY_PEPPER_FILE must be a base64 key file");
    }
    pepper = key;
    keys = await LocalFileKeyProvider.fromDir(config.MASTER_KEY_DIR, config.MASTER_KEY_CURRENT);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.stderr.write(`${DEV_SEED_COMMAND}: the configuration is invalid:\n${error.message}\n`);
      return 1;
    }
    if (error instanceof KeyProviderError) {
      io.stderr.write(
        `${DEV_SEED_COMMAND}: the KEKs of MASTER_KEY_DIR cannot be loaded (${error.message}); run pnpm dev:keys, ` +
          "then dev:seed again. Nothing was written.\n",
      );
      return 1;
    }
    throw error;
  }

  const logger = cliLogger(config, io);
  const clock = new Clock();
  const migratorPool = createPool(config.DATABASE_MIGRATOR_URL, {
    applicationName: DEV_SEED_APP,
    logger,
    max: 2,
  });
  const otaPool = createPool(config.DATABASE_URL, { applicationName: DEV_SEED_APP, logger, max: 2 });
  const provisioner = createProvisionerDatabase(config, logger);
  try {
    const migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    let outcome: PlatformSeedOutcome;
    let own: OwnAmadeusSeedOutcome;
    const lines: string[] = [];
    try {
      outcome = await seedPlatformRows(migrator, {
        baseDomain: config.STOREFRONT_BASE_DOMAIN,
        pepper,
        now: clock.now(),
      });
      lines.push(...seedLines(outcome));
      own = await seedOwnAmadeusRows(migrator, {
        pepper,
        keys,
        baseUrl: config.AMADEUS_BASE_URL_TEST,
        now: clock.now(),
      });
      lines.push(...ownSeedLines(own));
    } catch (error) {
      if (error instanceof DevSeedRefusal) {
        // The demo OTA's keys, when this run created them, are printed all the same: they exist nowhere else in clear.
        if (lines.length > 0) {
          io.stdout.write(`${lines.join("\n")}\n`);
        }
        io.stderr.write(`${DEV_SEED_COMMAND}: ${error.message}\n`);
        return 1;
      }
      throw error;
    }

    const service = new ProvisioningService(
      new PlatformReadRepository(createPlatformDb(otaPool)),
      provisioner,
      io.provisioning ?? DEFAULT_PROVISIONING_OPTIONS,
      clock,
    );
    for (const tenant of [
      { id: outcome.tenantId, schemaName: DEV_TENANT.schemaName },
      { id: own.tenantId, schemaName: DEV_OWN_AMADEUS_TENANT.schemaName },
    ]) {
      const result = await service.provisionTenant(tenant.id);
      if (result.status === "failed") {
        io.stdout.write(`${lines.join("\n")}\n`);
        io.stderr.write(
          `${DEV_SEED_COMMAND}: provisioning ${tenant.schemaName} failed: ${result.payload.error.code}: ` +
            `${result.payload.error.message}${result.payload.retryable ? " (retryable: run dev:seed again)" : ""}\n`,
        );
        return 1;
      }
      const activated = await recordProvisioning(migrator, tenant.id, result.payload, clock.now());
      lines.push(
        `Schema ${result.payload.schemaName} at ${result.payload.schemaVersion}: ` +
          `${result.payload.steps.some((step) => step.status === "succeeded") ? "provisioned" : "complete already"}; ` +
          `tenant ${activated ? "activated" : "active"}.`,
      );
    }
    lines.push(`Try it: curl -H "X-Api-Key: <the publishable key>" http://localhost:4000/v1/storefront`);
    io.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    await Promise.all([
      migratorPool.end().catch(() => undefined),
      otaPool.end().catch(() => undefined),
      provisioner.pool.end().catch(() => undefined),
    ]);
  }
}
