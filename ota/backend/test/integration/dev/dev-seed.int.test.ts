// The OTA backend's development seed and deploy report against PostgreSQL 16 and Redis 7 (OBE-007): `dev:seed` and
// `tenants:report-migrations` run through `runCli`, as `node dist/cli.js` runs them, on clones of the @velexis/testing
// template. The file plays the platform's `dev:seed` (PBE-034) first: the Velexis test Amadeus account and its test
// offices, inserted as velexis_migrator. Every expensive run happens once in a `beforeAll` hook with its own commented
// budget; the tests compare what the runs printed and wrote. Since X-055 dev:seed also makes a second test OTA on its
// own Amadeus test credentials (`demoown`), whose console key the SDK's smoke test makes its raw Amadeus reads with.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigService } from "@nestjs/config";
import { validateJob, type TenantEvent } from "@velexis/api-types/jobs";
import { aadFor, decryptValue, verifyApiKey } from "@velexis/crypto";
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
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { PinoLogger } from "nestjs-pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { runCli } from "../../../src/cli";
import { ConnectionResolver } from "../../../src/supply/adapters/amadeus/connection-resolver";
import type { ApiConfig } from "../../../src/config";
import {
  DEV_OWN_AMADEUS_TENANT,
  DEV_SEED_KEY_LABELS,
  DEV_SEED_OWN_KEY_LABEL,
  DEV_SEED_OWN_KEY_NAME,
} from "../../../src/dev/dev-seed.command";
import { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { BULLMQ_PREFIX, PLATFORM_TENANT_EVENTS } from "../../../src/common/queues/queue-names";
import { ApiKeyVerifier } from "../../../src/tenancy/api-key.verifier";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import {
  TEST_MASTER_KEY_CURRENT,
  TEST_STOREFRONT_BASE_DOMAIN,
  testApiCredentials,
  testKeyProvider,
} from "../../helpers/api-env";
import { unreachableRedisUrl } from "../../helpers/ports";

/**
 * The last file of migrations/tenant: the version tenant_demo reaches (OBE-008, FIX-W27-SYNC, FIX-W28-CANCEL,
 * FIX-W31-OTA, OBE-113, OBE-196, OBE-125, OBE-145, OBE-168, OBE-149, OBE-159, OBE-153, OBE-162, OBE-165, OBE-192; 0006
 * is reserved for OBE-105).
 */
const SCHEMA_VERSION = "0017_add_offer_price_adjustment";
/** Every file of migrations/tenant, as a schema's ledger lists them. */
const LEDGER = [
  "0001_baseline",
  "0002_add_mvp_tenant_deltas",
  "0003_add_booking_sync_claim",
  "0004_add_payment_card_fee_lines",
  "0005_add_cancellation_claim_tighten_calling_codes",
  "0007_add_offer_source_columns",
  "0008_allow_platform_staff_actor",
  "0009_add_booking_source_columns",
  "0010_add_booking_supplier_fence",
  "0011_add_booking_supplier_orders",
  "0012_add_supplier_request_supply_id",
  "0013_allow_pkfare_supplier_requests",
  "0014_allow_offer_content_types",
  "0015_add_priced_offer_reference_columns",
  "0016_add_priced_offer_expected_debit",
  SCHEMA_VERSION,
];
/** The platform dev:seed's test offices (PBE-034). */
const OFFICES = ["DEV1A0001", "DEV1A0002", "DEV1A0003"];
const KEY_TEXT = /\b[ps]k_test_[A-Za-z0-9]{40}\b/g;
const quietPoolLogger = { error: (): void => undefined };

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(argv: string[], env: Record<string, string>): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    stdout: { write: (chunk: string) => void out.push(chunk) },
    stderr: { write: (chunk: string) => void err.push(chunk) },
    env,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

/** The key printed on the line of `label` (`  <label> (<key id>): <key>`), as the nightly workflow reads it. */
function printedKey(stdout: string, label: string): string | undefined {
  const line = stdout.split("\n").find((text) => text.startsWith(`  ${label} (`));
  return line?.match(KEY_TEXT)?.[0];
}

/** The variables of dev:seed on `db` (the root and app `.env.local` files locally). */
function devSeedEnv(db: TestDatabase, appEnv = "test"): Record<string, string> {
  return {
    APP_ENV: appEnv,
    LOG_LEVEL: "warn",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    DATABASE_MIGRATOR_URL: db.urlFor("migrator"),
    API_KEY_PEPPER_FILE: testApiCredentials().pepperFile,
    STOREFRONT_BASE_DOMAIN: TEST_STOREFRONT_BASE_DOMAIN,
    // The KEKs that seal the second OTA's own client secret (X-055); AMADEUS_BASE_URL_TEST stays unset.
    MASTER_KEY_DIR: testApiCredentials().masterKeyDir,
    MASTER_KEY_CURRENT: TEST_MASTER_KEY_CURRENT,
  };
}

/** What the platform's dev:seed leaves: the Velexis test Amadeus account and its pool of available offices. */
async function platformDevSeed(migrator: Kysely<PlatformDatabase>): Promise<string> {
  const accountId = newId("ama");
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test account (dev:seed)",
    environment: "test",
    base_url: "http://127.0.0.1:4900",
    client_id: "velexis-dev-seed",
    // A placeholder: dev:seed never reads the secret.
    client_secret_ciphertext: Buffer.from("not-a-real-ciphertext"),
    encryption_key_id: "local:v1",
    status: "active",
  });
  for (const officeId of OFFICES) {
    await migrator
      .insertInto("platform.amadeus_offices")
      .values({ id: newId("amo"), amadeus_account_id: accountId, office_id: officeId })
      .execute();
  }
  return accountId;
}

async function count(
  db: Kysely<PlatformDatabase>,
  query: ReturnType<typeof sql<{ n: string }>>,
): Promise<number> {
  const { rows } = await query.execute(db);
  return Number(rows[0]?.n ?? 0);
}

/** A tenant's Amadeus test connection with its supply source and the source's ids (X-075). */
interface SourcedConnection {
  readonly provider: string;
  readonly credential_source: string;
  readonly sales_enabled: boolean;
  readonly supply_source_id: string | null;
  readonly source: Record<string, unknown> | undefined;
  readonly ids: readonly { supply_id: string; current: boolean }[];
}

async function sourcedConnection(db: Kysely<PlatformDatabase>, tenantId: string): Promise<SourcedConnection> {
  const connection = await db
    .selectFrom("platform.supplier_connections")
    .select(["provider", "credential_source", "sales_enabled", "supply_source_id"])
    .where("tenant_id", "=", tenantId)
    .where("environment", "=", "test")
    .executeTakeFirstOrThrow();
  const source = await db
    .selectFrom("platform.supply_sources")
    .select(["id", "supplier_id", "environment", "credential_source", "tenant_id", "sales_stop"])
    .where("id", "=", connection.supply_source_id ?? "")
    .executeTakeFirst();
  const ids = await db
    .selectFrom("platform.supply_source_ids")
    .select(["supply_id", sql<boolean>`retired_at IS NULL`.as("current")])
    .where("supply_source_id", "=", connection.supply_source_id ?? "")
    .execute();
  return { ...connection, source, ids };
}

/** The supply sources and supply ids of the registry, counted. */
async function sourceCounts(db: Kysely<PlatformDatabase>): Promise<{ sources: string; ids: string }> {
  const { rows } = await sql<{ sources: string; ids: string }>`
    SELECT (SELECT count(*) FROM platform.supply_sources) AS sources,
           (SELECT count(*) FROM platform.supply_source_ids) AS ids
  `.execute(db);
  return rows[0] ?? { sources: "-1", ids: "-1" };
}

/** The Velexis test account's supply source (the platform's seed writes it with the account). */
async function accountSource(db: Kysely<PlatformDatabase>): Promise<string | null> {
  const account = await db
    .selectFrom("platform.amadeus_accounts")
    .select("supply_source_id")
    .where("environment", "=", "test")
    .executeTakeFirstOrThrow();
  return account.supply_source_id;
}

/** What the demo OTA's and the second OTA's connections must hold (X-075). */
async function expectSeededSources(
  db: Kysely<PlatformDatabase>,
  demoId: string,
  ownId: string,
): Promise<void> {
  const velexisSource = await accountSource(db);
  expect(velexisSource).toMatch(/^ssr_[0-9A-HJKMNP-TV-Z]{26}$/);
  // The demo OTA's connection shares the account's `velexis` source of `amadeus`, named and switched on.
  expect(await sourcedConnection(db, demoId)).toEqual({
    provider: "amadeus",
    credential_source: "velexis",
    sales_enabled: true,
    supply_source_id: velexisSource,
    source: {
      id: velexisSource,
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
      sales_stop: null,
    },
    ids: [{ supply_id: expect.stringMatching(/^sup_[0-9A-HJKMNP-TV-Z]{16}$/) as unknown, current: true }],
  });
  // The second OTA's own connection sells through a `tenant` source of its own with its first supply id.
  const own = await sourcedConnection(db, ownId);
  expect(own.supply_source_id).toMatch(/^ssr_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(own).toEqual({
    provider: "amadeus",
    credential_source: "tenant",
    sales_enabled: true,
    supply_source_id: own.supply_source_id,
    source: {
      id: own.supply_source_id,
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "tenant",
      tenant_id: ownId,
      sales_stop: null,
    },
    ids: [{ supply_id: expect.stringMatching(/^sup_[0-9A-HJKMNP-TV-Z]{16}$/) as unknown, current: true }],
  });
}

describe("dev:seed", () => {
  let db: TestDatabase;
  let migratorPool: ReturnType<typeof createPool>;
  let migrator: Kysely<PlatformDatabase>;
  let otaPool: ReturnType<typeof createPool>;
  let first: CliRun;
  let second: CliRun;

  // A clone of the template, the platform's seed, then dev:seed twice: two provisioning transactions (the first
  // creates tenant_demo, the second finds it complete). About 3 s here; budgeted for a loaded CI runner.
  beforeAll(async () => {
    db = await createTestDatabase();
    migratorPool = createPool(db.urlFor("migrator"), {
      applicationName: "ota-test-migrator",
      logger: quietPoolLogger,
      max: 2,
    });
    migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    otaPool = createPool(db.urlFor("ota"), {
      applicationName: "ota-test-app",
      logger: quietPoolLogger,
      max: 2,
    });
    await platformDevSeed(migrator);
    first = await cli(["dev:seed"], devSeedEnv(db));
    second = await cli(["dev:seed"], devSeedEnv(db));
  }, 120_000);

  afterAll(async () => {
    await migratorPool?.end();
    await otaPool?.end();
    await db?.drop();
  });

  async function demoTenant() {
    return migrator
      .selectFrom("platform.tenants")
      .selectAll()
      .where("key", "=", "demo")
      .executeTakeFirstOrThrow();
  }

  it("twice leaves one tenant, one schema and three keys, printed once [OBE-007 AC2] [FIX-W37-OTA AC5]", async () => {
    expect(first).toMatchObject({ code: 0, stderr: "" });
    expect(second).toMatchObject({ code: 0, stderr: "" });

    expect(
      await count(
        migrator,
        sql<{ n: string }>`SELECT count(*) AS n FROM platform.tenants WHERE key = 'demo'`,
      ),
    ).toBe(1);
    expect(
      await count(
        migrator,
        sql<{ n: string }>`SELECT count(*) AS n FROM pg_catalog.pg_namespace WHERE nspname = 'tenant_demo'`,
      ),
    ).toBe(1);
    const tenant = await demoTenant();
    const keys = await migrator
      .selectFrom("platform.api_keys")
      .select(["kind", "environment", "prefix", "scopes", "allowed_origins", "revoked_at"])
      .where("tenant_id", "=", tenant.id)
      // The console key's name ("dev:seed console automation …") comes before the storefront's ("dev:seed secret …").
      .orderBy("kind")
      .orderBy("name")
      .execute();
    expect(
      keys.map(({ kind, environment, scopes, allowed_origins, revoked_at }) => ({
        kind,
        environment,
        scopes,
        allowed_origins,
        revoked_at,
      })),
    ).toEqual([
      { kind: "publishable", environment: "test", scopes: [], allowed_origins: [], revoked_at: null },
      // The console automation key of the SDK's smoke test (lead decision (2f) of 2026-10-31): least privilege.
      {
        kind: "secret",
        environment: "test",
        scopes: ["console:automation", "amadeus:read"],
        allowed_origins: [],
        revoked_at: null,
      },
      { kind: "secret", environment: "test", scopes: ["storefront"], allowed_origins: [], revoked_at: null },
    ]);

    // The raw keys are printed by the run that creates them, each on its own labelled line, and never again: the demo
    // OTA's three and the second OTA's console key (X-055).
    const ownKeyPrefix = printedKey(first.stdout, DEV_SEED_OWN_KEY_LABEL)?.slice(0, 14);
    const printed = first.stdout.match(KEY_TEXT) ?? [];
    expect(printed).toHaveLength(4);
    expect(printed.map((key) => key.slice(0, 14)).sort()).toEqual(
      [...keys.map((key) => key.prefix), ownKeyPrefix].sort(),
    );
    for (const [kind, label] of Object.entries(DEV_SEED_KEY_LABELS)) {
      const lines = first.stdout.split("\n").filter((line) => line.startsWith(`  ${label} (`));
      expect(lines, kind).toHaveLength(1);
      expect(lines[0], kind).toMatch(
        new RegExp(
          `^  ${label} \\(key_[0-9A-Z]{26}\\): ${kind === "publishable" ? "pk" : "sk"}_test_[A-Za-z0-9]{40}$`,
        ),
      );
    }
    expect(second.stdout.match(KEY_TEXT)).toBeNull();
    expect(second.stdout).toContain("exists already");
  });

  it("stores only the keys' HMAC, and the printed sk_test authenticates with the shared pepper [OBE-007 AC2]", async () => {
    const tenant = await demoTenant();
    const secret = printedKey(first.stdout, DEV_SEED_KEY_LABELS.secret);
    const publishable = printedKey(first.stdout, DEV_SEED_KEY_LABELS.publishable);
    const automation = printedKey(first.stdout, DEV_SEED_KEY_LABELS.console);
    expect(secret).toBeDefined();
    expect(publishable).toBeDefined();
    expect(automation).toBeDefined();

    const { rows } = await sql<{ key_hash: string; last4: string; prefix: string }>`
      SELECT key_hash, last4, prefix FROM platform.api_keys WHERE prefix = ${(secret ?? "").slice(0, 14)}
    `.execute(migrator);
    expect(rows[0]?.last4).toBe((secret ?? "").slice(-4));
    expect(verifyApiKey(secret ?? "", testApiCredentials().pepper, rows[0]?.key_hash ?? "")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(secret ?? "-");

    // The OTA backend's own key verifier (OBE-011) accepts both keys for the demo tenant.
    const verifier = new ApiKeyVerifier(
      new PlatformReadRepository(createPlatformDb(otaPool)),
      testApiCredentials().pepper,
      new Clock(),
      { setContext: () => undefined, info: () => undefined } as unknown as PinoLogger,
    );
    await expect(verifier.verify(secret ?? "")).resolves.toMatchObject({
      tenantId: tenant.id,
      kind: "secret",
      environment: "test",
      scopes: ["storefront"],
    });
    await expect(verifier.verify(publishable ?? "")).resolves.toMatchObject({
      tenantId: tenant.id,
      kind: "publishable",
    });
    // The console automation key passes the verifier's scope rules (console:automation needs a permission).
    await expect(verifier.verify(automation ?? "")).resolves.toMatchObject({
      tenantId: tenant.id,
      kind: "secret",
      environment: "test",
      scopes: ["console:automation", "amadeus:read"],
    });
  });

  it("provisions tenant_demo through the real provisioning function and activates the tenant [OBE-007 AC2]", async () => {
    const tenant = await demoTenant();
    expect(tenant).toMatchObject({
      name: "Demo Travel",
      status: "active",
      schema_name: "tenant_demo",
      schema_version: SCHEMA_VERSION,
      storefront_environment: "test",
      plan_code: "early_access",
    });
    expect(tenant.activated_at).not.toBeNull();

    // The seeds of OBE-004 and the ledger, read as velexis_ota_app through tenantTx.
    const tenants = createTenantDb(otaPool, { appEnv: "test" });
    const { settings, ledger } = await tenantTx(tenants, "tenant_demo", async (trx) => ({
      settings: (await sql<{ brand_name: string }>`SELECT brand_name FROM storefront_settings`.execute(trx))
        .rows,
      ledger: (
        await sql<{
          id: string;
        }>`SELECT id FROM schema_migrations WHERE status = 'applied' ORDER BY id`.execute(trx)
      ).rows,
    }));
    expect(settings).toEqual([{ brand_name: "Demo Travel" }]);
    expect(ledger.map((row) => row.id)).toEqual(LEDGER);

    // The platform's mirror of the ledger, as the record_migrations post-step writes it.
    const mirror = await migrator
      .selectFrom("platform.tenant_schema_migrations")
      .select(["version", "status", "schema_name"])
      .where("tenant_id", "=", tenant.id)
      .orderBy("version")
      .execute();
    expect(mirror).toEqual(
      LEDGER.map((version) => ({ version, status: "applied", schema_name: "tenant_demo" })),
    );
    expect(first.stdout).toContain(`Schema tenant_demo at ${SCHEMA_VERSION}: provisioned; tenant activated.`);
    expect(second.stdout).toContain(
      `Schema tenant_demo at ${SCHEMA_VERSION}: complete already; tenant active.`,
    );
  });

  it("gives the demo tenant its sub-domain, an Amadeus test office and a velexis Stripe test connection [OBE-007 AC2]", async () => {
    const tenant = await demoTenant();
    const domains = await migrator
      .selectFrom("platform.tenant_domains")
      .select(["hostname", "kind", "purpose", "is_primary", "verification_status"])
      .where("tenant_id", "=", tenant.id)
      .execute();
    expect(domains).toEqual([
      {
        hostname: `demo.${TEST_STOREFRONT_BASE_DOMAIN}`,
        kind: "subdomain",
        purpose: "storefront",
        is_primary: true,
        verification_status: "verified",
      },
    ]);

    const connections = await migrator
      .selectFrom("platform.supplier_connections")
      .select(["environment", "credential_source", "office_ids", "default_office_id", "status"])
      .where("tenant_id", "=", tenant.id)
      .execute();
    expect(connections).toEqual([
      {
        environment: "test",
        credential_source: "velexis",
        office_ids: ["DEV1A0001"],
        default_office_id: "DEV1A0001",
        status: "active",
      },
    ]);
    const offices = await migrator
      .selectFrom("platform.amadeus_offices")
      .select(["office_id", "status", "assigned_tenant_id"])
      .orderBy("office_id")
      .execute();
    expect(offices).toEqual([
      { office_id: "DEV1A0001", status: "assigned", assigned_tenant_id: tenant.id },
      { office_id: "DEV1A0002", status: "available", assigned_tenant_id: null },
      { office_id: "DEV1A0003", status: "available", assigned_tenant_id: null },
    ]);

    const payments = await migrator
      .selectFrom("platform.payment_provider_connections")
      .select(["provider", "environment", "account_mode", "capture_mode", "status", "is_default"])
      .where("tenant_id", "=", tenant.id)
      .execute();
    expect(payments).toEqual([
      {
        provider: "stripe",
        environment: "test",
        account_mode: "velexis",
        capture_mode: "manual",
        status: "active",
        is_default: true,
      },
    ]);
  });

  it("[X-075 AC1] [X-075 AC4] puts the demo OTA's connection on the account's source and the second OTA's on its own, and a second run writes no source", async () => {
    const demo = await demoTenant();
    const own = await migrator
      .selectFrom("platform.tenants")
      .select("id")
      .where("key", "=", DEV_OWN_AMADEUS_TENANT.key)
      .executeTakeFirstOrThrow();
    await expectSeededSources(migrator, demo.id, own.id);
    // The account's source and the second OTA's own: the second run wrote none.
    expect(second.code, second.stderr).toBe(0);
    expect(await sourceCounts(migrator)).toEqual({ sources: "2", ids: "2" });
  });

  describe("the second test OTA on its own Amadeus test credentials [X-055]", () => {
    let redis: TestRedis;

    beforeAll(async () => {
      redis = await useRedis();
    });

    afterAll(async () => {
      await redis?.close();
    });

    async function ownTenant() {
      return migrator
        .selectFrom("platform.tenants")
        .selectAll()
        .where("key", "=", DEV_OWN_AMADEUS_TENANT.key)
        .executeTakeFirstOrThrow();
    }

    it("is provisioned and active, twice leaving one tenant, one schema and one console key, printed once [X-055]", async () => {
      expect(
        await count(
          migrator,
          sql<{
            n: string;
          }>`SELECT count(*) AS n FROM platform.tenants WHERE key = ${DEV_OWN_AMADEUS_TENANT.key}`,
        ),
      ).toBe(1);
      expect(
        await count(
          migrator,
          sql<{
            n: string;
          }>`SELECT count(*) AS n FROM pg_catalog.pg_namespace WHERE nspname = ${DEV_OWN_AMADEUS_TENANT.schemaName}`,
        ),
      ).toBe(1);
      const tenant = await ownTenant();
      expect(tenant).toMatchObject({
        name: DEV_OWN_AMADEUS_TENANT.name,
        status: "active",
        schema_name: DEV_OWN_AMADEUS_TENANT.schemaName,
        schema_version: SCHEMA_VERSION,
        storefront_environment: "test",
      });
      expect(first.stdout).toContain(
        `Schema ${DEV_OWN_AMADEUS_TENANT.schemaName} at ${SCHEMA_VERSION}: provisioned; tenant activated.`,
      );
      expect(second.stdout).toContain(
        `Schema ${DEV_OWN_AMADEUS_TENANT.schemaName} at ${SCHEMA_VERSION}: complete already; tenant active.`,
      );

      // One console automation key with the demo console key's scopes, on its own labelled line, printed once.
      const keys = await migrator
        .selectFrom("platform.api_keys")
        .select(["name", "kind", "environment", "prefix", "scopes", "allowed_origins", "revoked_at"])
        .where("tenant_id", "=", tenant.id)
        .execute();
      expect(keys.map(({ prefix: _prefix, ...rest }) => rest)).toEqual([
        {
          name: DEV_SEED_OWN_KEY_NAME,
          kind: "secret",
          environment: "test",
          scopes: ["console:automation", "amadeus:read"],
          allowed_origins: [],
          revoked_at: null,
        },
      ]);
      const lines = first.stdout
        .split("\n")
        .filter((line) => line.startsWith(`  ${DEV_SEED_OWN_KEY_LABEL} (`));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        new RegExp(`^  ${DEV_SEED_OWN_KEY_LABEL} \\(key_[0-9A-Z]{26}\\): sk_test_[A-Za-z0-9]{40}$`),
      );
      // No other label starts the second OTA's label, and it starts none: the nightly step reads each by its own.
      for (const label of Object.values(DEV_SEED_KEY_LABELS)) {
        expect(label.startsWith(DEV_SEED_OWN_KEY_LABEL) || DEV_SEED_OWN_KEY_LABEL.startsWith(label)).toBe(
          false,
        );
      }
      const automation = printedKey(first.stdout, DEV_SEED_OWN_KEY_LABEL);
      expect(automation?.slice(0, 14)).toBe(keys[0]?.prefix);
      expect(second.stdout).toContain(`${DEV_SEED_OWN_KEY_LABEL}: exists already`);
      const verifier = new ApiKeyVerifier(
        new PlatformReadRepository(createPlatformDb(otaPool)),
        testApiCredentials().pepper,
        new Clock(),
        { setContext: () => undefined, info: () => undefined } as unknown as PinoLogger,
      );
      await expect(verifier.verify(automation ?? "")).resolves.toMatchObject({
        tenantId: tenant.id,
        kind: "secret",
        environment: "test",
        scopes: ["console:automation", "amadeus:read"],
      });
    });

    it("has its own test connection, tenant and active on the stub, which the resolver serves; no Velexis office [X-055]", async () => {
      const tenant = await ownTenant();
      const connections = await migrator
        .selectFrom("platform.supplier_connections")
        .selectAll()
        .where("tenant_id", "=", tenant.id)
        .execute();
      expect(connections).toHaveLength(1);
      const [connection] = connections;
      // AMADEUS_BASE_URL_TEST is unset here: the host is the Velexis test account's (the stub's, as the platform seeds it).
      const account = await migrator
        .selectFrom("platform.amadeus_accounts")
        .select("base_url")
        .where("environment", "=", "test")
        .executeTakeFirstOrThrow();
      expect(account.base_url).toBe("http://127.0.0.1:4900");
      expect(connection).toMatchObject({
        environment: "test",
        credential_source: "tenant",
        amadeus_account_id: null,
        base_url: account.base_url,
        client_id: DEV_OWN_AMADEUS_TENANT.clientId,
        office_ids: [DEV_OWN_AMADEUS_TENANT.officeId],
        default_office_id: DEV_OWN_AMADEUS_TENANT.officeId,
        queuing_office_id: DEV_OWN_AMADEUS_TENANT.officeId,
        owner_office_id: DEV_OWN_AMADEUS_TENANT.officeId,
        status: "active",
      });
      expect(connection?.last_verified_at).not.toBeNull();
      // The client secret is sealed for this row with the test KEK, and the runs never printed it.
      const secret = await decryptValue(connection?.client_secret_ciphertext ?? Buffer.alloc(0), {
        aad: aadFor("platform", "supplier_connections", "client_secret_ciphertext", connection?.id ?? ""),
        keys: await testKeyProvider(),
      });
      expect(secret.length).toBeGreaterThan(0);
      expect(first.stdout + first.stderr + second.stdout).not.toContain(secret.toString("utf8"));

      // The connection resolver serves the OTA's calls on its own credentials.
      const platform = new PlatformReadRepository(createPlatformDb(otaPool));
      const logger = {
        setContext: () => undefined,
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      } as unknown as PinoLogger;
      const resolver = new ConnectionResolver(new PlatformCache(redis.client, platform, logger), platform, {
        get: () => undefined,
      } as unknown as ConfigService<ApiConfig, true>);
      expect(await resolver.resolve(tenant.id, "test")).toMatchObject({
        connectionId: connection?.id,
        credentialSource: "tenant",
        credId: connection?.id,
        baseUrl: account.base_url,
        officeIds: [DEV_OWN_AMADEUS_TENANT.officeId],
      });

      // It holds no office of the Velexis pool, and has no storefront host and no payment connection.
      expect(
        await count(
          migrator,
          sql<{
            n: string;
          }>`SELECT count(*) AS n FROM platform.amadeus_offices WHERE assigned_tenant_id = ${tenant.id}`,
        ),
      ).toBe(0);
      expect(
        await count(
          migrator,
          sql<{
            n: string;
          }>`SELECT count(*) AS n FROM platform.tenant_domains WHERE tenant_id = ${tenant.id}`,
        ),
      ).toBe(0);
      expect(
        await count(
          migrator,
          sql<{
            n: string;
          }>`SELECT count(*) AS n FROM platform.payment_provider_connections WHERE tenant_id = ${tenant.id}`,
        ),
      ).toBe(0);
    });
  });

  describe("tenants:report-migrations on the seeded database", () => {
    let redis: TestRedis;
    let events: Queue;
    let eventsConnection: Redis;
    let folder: string;
    let report: string;
    let published: CliRun;
    let again: CliRun;
    let refused: CliRun;
    let alphaId: string;

    // A fan-out report naming tenant_demo (migrated), tenant_gone (migrated, but its schema was dropped since: the
    // search_path would resolve its ledger to the reference one) and tenant_alpha (failed), published twice on a Redis
    // database of the file's own and once towards a Redis where nothing listens (three refused connection attempts,
    // about 1 s).
    beforeAll(async () => {
      redis = await useRedis();
      eventsConnection = new Redis(redis.url, { maxRetriesPerRequest: null });
      events = new Queue(PLATFORM_TENANT_EVENTS, { connection: eventsConnection, prefix: BULLMQ_PREFIX });
      alphaId = newId("ten");
      await migrator
        .insertInto("platform.tenants")
        .values([
          { id: alphaId, key: "alpha", name: "Alpha", plan_code: "early_access", status: "active" },
          { id: newId("ten"), key: "gone", name: "Gone", plan_code: "early_access", status: "active" },
        ])
        .execute();
      folder = await mkdtemp(join(tmpdir(), "ota-dev-seed-report-"));
      report = join(folder, "migrate-0123456abcdef.json");
      await writeFile(
        report,
        JSON.stringify({
          target: SCHEMA_VERSION,
          total: 3,
          applied: [
            { schema: "tenant_demo", files: [] },
            { schema: "tenant_gone", files: [] },
          ],
          failed: [
            {
              schema: "tenant_alpha",
              file: `${SCHEMA_VERSION}.sql`,
              error: { message: "lock timeout", code: "55P03" },
              exitCode: 1,
            },
          ],
          skipped: [],
        }),
      );
      const env = { APP_ENV: "test", DATABASE_URL: db.urlFor("ota"), REDIS_URL: redis.url };
      published = await cli(["tenants:report-migrations", "--report", report], env);
      again = await cli(["tenants:report-migrations", "--report", report], env);
      refused = await cli(["tenants:report-migrations", "--report", report], {
        ...env,
        REDIS_URL: await unreachableRedisUrl(),
      });
    }, 120_000);

    afterAll(async () => {
      await events?.close();
      await eventsConnection?.quit();
      await redis?.close();
      if (folder !== undefined) {
        await rm(folder, { recursive: true, force: true });
      }
    });

    it("publishes tenant.migrated with the full ledger and tenant.migration_failed, jobId null, each run [OBE-007 AC1]", async () => {
      const skippedGone =
        "tenants:report-migrations: tenant_gone has no schema_migrations ledger any more; no event for it.\n";
      expect(published).toMatchObject({ code: 0, stderr: skippedGone });
      expect(again).toMatchObject({ code: 0, stderr: skippedGone });
      expect(published.stdout).toContain(
        "2 event(s) published on platform-tenant-events (request deploy-0123456abcdef)",
      );
      expect(published.stdout).toContain(`tenant.migrated tenant_demo (`);
      expect(published.stdout).toContain(`tenant.migration_failed tenant_alpha (${alphaId}) LOCK_TIMEOUT`);

      const jobs = await events.getJobs(["waiting", "delayed", "active", "completed", "failed"]);
      const received = jobs
        .map((job) => validateJob(job.name, job.data) as TenantEvent)
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(received).toHaveLength(4);
      const tenant = await demoTenant();
      const migrated = received.filter((event) => event.name === "tenant.migrated");
      const failed = received.filter((event) => event.name === "tenant.migration_failed");
      expect(migrated).toHaveLength(2);
      expect(failed).toHaveLength(2);
      for (const event of received) {
        expect(event).toMatchObject({ v: 1, jobId: null, requestId: "deploy-0123456abcdef" });
      }
      for (const event of migrated) {
        expect(event.tenantId).toBe(tenant.id);
        expect(event.payload).toMatchObject({
          schemaVersion: SCHEMA_VERSION,
          migrations: LEDGER.map((version) => ({ version })),
        });
      }
      for (const event of failed) {
        expect(event.tenantId).toBe(alphaId);
        expect(event.payload).toMatchObject({ version: SCHEMA_VERSION, error: { code: "LOCK_TIMEOUT" } });
      }
    });

    it("exits 1 when Redis refuses the events [OBE-007 AC1]", () => {
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("Redis refused the events (ECONNREFUSED); 0 of 2 were published.");
      expect(refused.stderr).not.toContain("dummy");
    });
  });

  // Last in this describe, so the runs above are what its other tests read.
  describe("a database whose console automation key is gone (or one seeded before that key existed)", () => {
    /** A run after the console automation key was revoked. */
    let third: CliRun;

    // One more dev:seed run, which finds tenant_demo complete: about 1 s here; budgeted for a loaded CI runner.
    beforeAll(async () => {
      const automation = printedKey(first.stdout, DEV_SEED_KEY_LABELS.console) ?? "";
      await migrator
        .updateTable("platform.api_keys")
        .set({ revoked_at: new Date() })
        .where("prefix", "=", automation.slice(0, 14))
        .execute();
      third = await cli(["dev:seed"], devSeedEnv(db));
    }, 60_000);

    it("[FIX-W37-OTA AC5] creates a missing console automation key alone, as it does each of its keys, printing only it", async () => {
      expect(third).toMatchObject({ code: 0, stderr: "" });
      const printed = third.stdout.match(KEY_TEXT) ?? [];
      expect(printed).toHaveLength(1);
      expect(printedKey(third.stdout, DEV_SEED_KEY_LABELS.console)).toBe(printed[0]);
      expect(third.stdout).toContain(`${DEV_SEED_KEY_LABELS.publishable}: exists already`);
      expect(third.stdout).toContain(`${DEV_SEED_KEY_LABELS.secret}: exists already`);
      // The second OTA's console key is another tenant's: still valid, not created again (X-055).
      expect(third.stdout).toContain(`${DEV_SEED_OWN_KEY_LABEL}: exists already`);
      const tenant = await demoTenant();
      const valid = await migrator
        .selectFrom("platform.api_keys")
        .select(["prefix", "scopes"])
        .where("tenant_id", "=", tenant.id)
        .where("revoked_at", "is", null)
        .where("name", "=", "dev:seed console automation test key")
        .execute();
      expect(valid).toEqual([
        { prefix: (printed[0] ?? "").slice(0, 14), scopes: ["console:automation", "amadeus:read"] },
      ]);
    });
  });
});

describe("dev:seed with APP_ENV=production", () => {
  let db: TestDatabase;
  let migratorPool: ReturnType<typeof createPool>;
  let migrator: Kysely<PlatformDatabase>;
  let refused: CliRun;

  // A fresh clone with the platform's seed, then one refused run with every other variable valid.
  beforeAll(async () => {
    db = await createTestDatabase();
    migratorPool = createPool(db.urlFor("migrator"), {
      applicationName: "ota-test-migrator",
      logger: quietPoolLogger,
      max: 1,
    });
    migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    await platformDevSeed(migrator);
    refused = await cli(["dev:seed"], devSeedEnv(db, "production"));
  }, 60_000);

  afterAll(async () => {
    await migratorPool?.end();
    await db?.drop();
  });

  it("exits 1 without writing anything [OBE-007 AC3]", async () => {
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("refuses APP_ENV=production; nothing was written");
    const written = await sql<{
      tenants: string;
      keys: string;
      domains: string;
      schemas: string;
      assigned: string;
    }>`
      SELECT (SELECT count(*) FROM platform.tenants) AS tenants,
             (SELECT count(*) FROM platform.api_keys) AS keys,
             (SELECT count(*) FROM platform.tenant_domains) AS domains,
             (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspname = 'tenant_demo') AS schemas,
             (SELECT count(*) FROM platform.amadeus_offices WHERE status <> 'available') AS assigned
    `.execute(migrator);
    expect(written.rows[0]).toEqual({ tenants: "0", keys: "0", domains: "0", schemas: "0", assigned: "0" });
  });
});

describe("dev:seed without the KEKs of MASTER_KEY_DIR [X-055]", () => {
  let db: TestDatabase;
  let migratorPool: ReturnType<typeof createPool>;
  let migrator: Kysely<PlatformDatabase>;
  let folder: string;
  let refused: CliRun;

  // A fresh clone with the platform's seed, then one run whose MASTER_KEY_DIR holds no key file (a checkout before
  // `pnpm dev:keys`), every other variable valid: the second OTA's client secret could not be sealed.
  beforeAll(async () => {
    db = await createTestDatabase();
    migratorPool = createPool(db.urlFor("migrator"), {
      applicationName: "ota-test-migrator",
      logger: quietPoolLogger,
      max: 1,
    });
    migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    await platformDevSeed(migrator);
    folder = await mkdtemp(join(tmpdir(), "ota-dev-seed-no-keks-"));
    refused = await cli(["dev:seed"], { ...devSeedEnv(db), MASTER_KEY_DIR: folder });
  }, 60_000);

  afterAll(async () => {
    await migratorPool?.end();
    await db?.drop();
    if (folder !== undefined) {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("exits 1 before writing anything and names pnpm dev:keys", async () => {
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("the KEKs of MASTER_KEY_DIR cannot be loaded");
    expect(refused.stderr).toContain("run pnpm dev:keys, then dev:seed again. Nothing was written.");
    const written = await sql<{ tenants: string; keys: string; connections: string; schemas: string }>`
      SELECT (SELECT count(*) FROM platform.tenants) AS tenants,
             (SELECT count(*) FROM platform.api_keys) AS keys,
             (SELECT count(*) FROM platform.supplier_connections) AS connections,
             (SELECT count(*) FROM pg_catalog.pg_namespace
               WHERE nspname IN ('tenant_demo', ${DEV_OWN_AMADEUS_TENANT.schemaName})) AS schemas
    `.execute(migrator);
    expect(written.rows[0]).toEqual({ tenants: "0", keys: "0", connections: "0", schemas: "0" });
  });
});

describe("dev:seed while the Velexis test account has no supply source (X-075)", () => {
  let db: TestDatabase;
  let migratorPool: ReturnType<typeof createPool>;
  let migrator: Kysely<PlatformDatabase>;
  let refused: CliRun;

  // A fresh clone with the platform's seed whose account has lost its source (as the platform's seed left it between
  // migration 0008 and X-075), then one refused run.
  beforeAll(async () => {
    db = await createTestDatabase();
    migratorPool = createPool(db.urlFor("migrator"), {
      applicationName: "ota-test-migrator",
      logger: quietPoolLogger,
      max: 1,
    });
    migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    await platformDevSeed(migrator);
    await migrator
      .updateTable("platform.amadeus_accounts")
      .set({ supply_source_id: null })
      .where("environment", "=", "test")
      .execute();
    refused = await cli(["dev:seed"], devSeedEnv(db));
  }, 60_000);

  afterAll(async () => {
    await migratorPool?.end();
    await db?.drop();
  });

  it("[X-075 AC1] exits 1, asks for the platform's dev:seed and writes no tenant row", async () => {
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "The Velexis test Amadeus account has no supply source: run the platform's dev:seed first " +
        "(pnpm --filter @velexis/platform-backend dev:seed), then this one again.",
    );
    const written = await sql<{ tenants: string; connections: string; schemas: string }>`
      SELECT (SELECT count(*) FROM platform.tenants WHERE key = 'demo') AS tenants,
             (SELECT count(*) FROM platform.supplier_connections) AS connections,
             (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspname = 'tenant_demo') AS schemas
    `.execute(migrator);
    expect(written.rows[0]).toEqual({ tenants: "0", connections: "0", schemas: "0" });
  });
});

describe("dev:seed on connections written before their supply source (X-075)", () => {
  let db: TestDatabase;
  let migratorPool: ReturnType<typeof createPool>;
  let migrator: Kysely<PlatformDatabase>;
  let repaired: CliRun;
  let again: CliRun;
  let countsAfterRepair: { sources: string; ids: string };
  let countsAfterAgain: { sources: string; ids: string };
  let tenants: { demo: string; own: string };

  // A fresh clone, one dev:seed run, then both OTAs' connections without a source (as dev:seed wrote them between
  // migration 0008 and X-075), and two more runs: about 4 s here; budgeted for a loaded CI runner.
  beforeAll(async () => {
    db = await createTestDatabase();
    migratorPool = createPool(db.urlFor("migrator"), {
      applicationName: "ota-test-migrator",
      logger: quietPoolLogger,
      max: 1,
    });
    migrator = createPlatformDb<PlatformDatabase>(migratorPool);
    await platformDevSeed(migrator);
    const seeded = await cli(["dev:seed"], devSeedEnv(db));
    expect(seeded.code, seeded.stderr).toBe(0);
    const rows = await migrator.selectFrom("platform.tenants").select(["id", "key"]).execute();
    tenants = {
      demo: rows.find((row) => row.key === "demo")?.id ?? "",
      own: rows.find((row) => row.key === DEV_OWN_AMADEUS_TENANT.key)?.id ?? "",
    };
    await migrator
      .updateTable("platform.supplier_connections")
      .set({ supply_source_id: null })
      .where("tenant_id", "in", [tenants.demo, tenants.own])
      .execute();
    repaired = await cli(["dev:seed"], devSeedEnv(db));
    countsAfterRepair = await sourceCounts(migrator);
    again = await cli(["dev:seed"], devSeedEnv(db));
    countsAfterAgain = await sourceCounts(migrator);
  }, 120_000);

  afterAll(async () => {
    await migratorPool?.end();
    await db?.drop();
  });

  it("[X-075 AC1] points the demo OTA's connection at the account's source and gives the second OTA a new one of its own", async () => {
    expect(repaired.code, repaired.stderr).toBe(0);
    await expectSeededSources(migrator, tenants.demo, tenants.own);
    // The account's source, the second OTA's first own source (kept: a source with a supply id is never deleted) and
    // its new one.
    expect(countsAfterRepair).toEqual({ sources: "3", ids: "3" });
  });

  it("[X-075 AC4] changes nothing on the next run", () => {
    expect(again.code, again.stderr).toBe(0);
    expect(countsAfterAgain).toEqual(countsAfterRepair);
  });
});
