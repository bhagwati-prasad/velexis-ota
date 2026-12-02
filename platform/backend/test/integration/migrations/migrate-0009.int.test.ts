// Migration 0009 on PostgreSQL 16 (PBE-082; ADR-0030 items 23 and 27, PADR-0020 items 17 and 18, the lead's ruling S8;
// conventions §9): the column `tenants.supply_daily_limit_minor`, an OTA's daily limit of tickets paid from Velexis's
// wallet, in minor units of the wallet's currency per UTC calendar day, 0 by default. It must apply from scratch and as
// an upgrade of a database at the previous version:
//   - from scratch: the template database of @velexis/testing (the real runner and the real folders), cloned here;
//   - as an upgrade: a new empty database prepared like deploy/postgres/bootstrap.sql, the runner applied to a
//     temporary folder holding the files of the version before 0009 (0001 to 0008 and the repeatable grants), one
//     tenant written by velexis_platform_app, then the runner applied to the real folder: only 0009 is applied, in one
//     transaction, and the tenant gets the limit 0 with every other column unchanged (no backfill, the same `version`
//     and `updated_at`).
// The column's rules are checked as the roles that use it: velexis_platform_app writes it (the CHECK and NOT NULL
// refuse what the code must never write), and velexis_ota_app reads `tenants` in full (ADR-0004, R__ota_read_access.sql:
// no grant is added), this column included, and cannot write it. admin-tenants.int.test.ts uses it through
// adminGetTenant and adminSetSupplyDailyLimit.
// Databases are created as TEST_DATABASE_ADMIN_URL with the development role passwords of .env.example (TEST_ROLES),
// named velexis_test_<runId>_<random> so the global teardown removes any left behind.
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPool } from "@velexis/db";
import { runMigrations, type RunMigrationsResult } from "@velexis/db/migrate";
import {
  createTestDatabase,
  databaseGrantStatements,
  databaseUrl,
  dropDatabase,
  runIdOfTemplate,
  TEMPLATE_DATABASE_KEY,
  TEST_DATABASE_PREFIX,
  TEST_ROLES,
  testDatabaseAdminUrl,
  type TestDatabase,
} from "@velexis/testing";
import { copyPreviousMigrations, REPEATABLE_GRANTS_APPLIED } from "../../support/previous-migrations";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertTenant } from "../../builders/platform-rows";

const REPO = resolve(__dirname, "..", "..", "..", "..", "..");
const PLATFORM_MIGRATIONS = join(REPO, "platform", "backend", "migrations", "platform");
const SCHEMAS_SQL = join(REPO, "deploy", "postgres", "schemas.sql");
const MIGRATION_ID = "0009_add_tenant_supply_daily_limit";
/** The platform files after 0009, applied by the same upgrade run: Velexis's supply rules (PBE-089). */
const LATER_IDS = ["0010_add_supply_rules"] as const;
/** The files of the version before 0009: 0001 to 0008 (PBE-080's 0008 merged first in wave 74) and the grants. */
const PREVIOUS_FILES = [
  "0001_baseline.sql",
  "0002_add_mvp_platform_deltas.sql",
  "0003_add_billing_customer_attempts.sql",
  "0004_add_plan_price_warnings.sql",
  "0005_add_supplier_registry.sql",
  "0006_add_supplier_accounts.sql",
  "0007_add_reconciliation_tables.sql",
  "0008_guard_supply_sources.sql",
  "R__ota_read_access.sql",
];
/** The first number of this file's tenants (`ten_…`, `agency<n>`), away from the other test files'. */
const FIRST_TENANT = 9_090;
/** The largest limit the CHECK allows: the largest integer a JSON number holds exactly. */
const MAX_LIMIT = "9007199254740991";

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

const adminUrl = testDatabaseAdminUrl();

function pool(url: string): Pool {
  return createPool(url, {
    applicationName: "platform-int-migrate-0009",
    logger: { error: () => undefined },
    max: 2,
  });
}

const sha256 = async (path: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

/** The run id of the template the global setup built, so a database of this file is one of the run's clones. */
function runId(): string {
  const template = (inject as (key: string) => unknown)(TEMPLATE_DATABASE_KEY);
  if (typeof template !== "string") {
    throw new Error(
      "no template database: vitest.int.config.ts must use @velexis/testing/vitest-global-setup",
    );
  }
  return runIdOfTemplate(template);
}

/** A new empty database prepared like deploy/postgres/bootstrap.sql (as migrate-0004.int.test.ts prepares one). */
async function createEmptyDatabase(): Promise<string> {
  const name = `${TEST_DATABASE_PREFIX}${runId()}_${randomBytes(6).toString("hex")}`;
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`unexpected database name ${name}`);
  }
  const admin = pool(adminUrl);
  try {
    await admin.query(
      `CREATE DATABASE "${name}" OWNER velexis_migrator ENCODING 'UTF8' ` +
        "LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0",
    );
    for (const statement of databaseGrantStatements(name)) {
      await admin.query(statement);
    }
  } finally {
    await admin.end();
  }
  const migrator = pool(databaseUrl(adminUrl, name, TEST_ROLES.migrator));
  try {
    await migrator.query(await readFile(SCHEMAS_SQL, "utf8"));
  } finally {
    await migrator.end();
  }
  return name;
}

/** The column supply_daily_limit_minor of tenants, as the catalog describes it; `undefined` before 0009. */
async function limitColumn(db: Pool): Promise<Row | undefined> {
  const { rows } = await db.query(
    "SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns " +
      "WHERE table_schema = 'platform' AND table_name = 'tenants' AND column_name = 'supply_daily_limit_minor'",
  );
  return rows[0] as Row | undefined;
}

/** The stored limit of the tenant `id` (an int8, which @velexis/db reads as a string). */
async function limitOf(db: Pool, id: string): Promise<unknown> {
  const { rows } = await db.query("SELECT supply_daily_limit_minor FROM platform.tenants WHERE id = $1", [
    id,
  ]);
  return (rows[0] as Row | undefined)?.["supply_daily_limit_minor"];
}

describe("migration 0009 from scratch", () => {
  let clone: TestDatabase;
  let migrator: Pool;
  let platformApp: Pool;
  let ota: Pool;

  beforeAll(async () => {
    clone = await createTestDatabase();
    migrator = pool(clone.urlFor("migrator"));
    platformApp = pool(clone.urlFor("platform"));
    ota = pool(clone.urlFor("ota"));
  });

  afterAll(async () => {
    await Promise.all([migrator?.end(), platformApp?.end(), ota?.end()]);
    await clone?.drop();
  });

  it("[PBE-082 AC3] is in the ledger as an expand migration and adds tenants.supply_daily_limit_minor, an int8 that is never null and 0 by default", async () => {
    const { rows } = await migrator.query(
      "SELECT id, phase, status, checksum FROM platform.schema_migrations WHERE id = $1",
      [MIGRATION_ID],
    );
    expect(rows).toEqual([
      {
        id: MIGRATION_ID,
        phase: "expand",
        status: "applied",
        checksum: await sha256(join(PLATFORM_MIGRATIONS, `${MIGRATION_ID}.sql`)),
      },
    ]);
    expect(await limitColumn(migrator)).toEqual({
      column_name: "supply_daily_limit_minor",
      data_type: "bigint",
      is_nullable: "NO",
      column_default: "0",
    });
  });

  it("[PBE-082 AC3] gives a new OTA the limit 0, lets velexis_platform_app keep 0 to 9007199254740991 only, and lets velexis_ota_app read it but never write it", async () => {
    const tenant = await insertTenant(platformApp, {
      id: `ten_01J9ZK3V5Q8X2M4N6P7R9S${String(FIRST_TENANT).padStart(4, "0")}`,
      key: `agency${FIRST_TENANT}`,
    });
    // The owner's default: no ticket is paid from the wallet until staff set a limit.
    expect(tenant["supply_daily_limit_minor"]).toBe("0");
    const write = (value: string | null) =>
      platformApp.query("UPDATE platform.tenants SET supply_daily_limit_minor = $2 WHERE id = $1", [
        tenant.id,
        value,
      ]);

    for (const outside of ["-1", "9007199254740992", "9223372036854775807"]) {
      await expect(write(outside)).rejects.toMatchObject({
        code: "23514",
        constraint: "tenants_supply_daily_limit_minor_ck",
      });
    }
    await expect(write(null)).rejects.toMatchObject({ code: "23502" });
    await write(MAX_LIMIT);
    expect(await limitOf(platformApp, tenant.id)).toBe(MAX_LIMIT);
    await write("250000");
    expect(await limitOf(platformApp, tenant.id)).toBe("250000");

    // ADR-0004: the OTA backend reads tenants in full (OBE-177 reads the limit with the cached tenant row), and writes
    // no platform table.
    expect(await limitOf(ota, tenant.id)).toBe("250000");
    await expect(
      ota.query("UPDATE platform.tenants SET supply_daily_limit_minor = 1 WHERE id = $1", [tenant.id]),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("migration 0009 as an upgrade from the previous version", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let previousRun: RunMigrationsResult;
  let upgradeRun: RunMigrationsResult;
  let migrator: Pool;
  let platformApp: Pool;
  let tenantBefore: Row;
  let columnBefore: Row | undefined;

  beforeAll(async () => {
    name = await createEmptyDatabase();
    const migratorUrl = databaseUrl(adminUrl, name, TEST_ROLES.migrator);
    migrator = pool(migratorUrl);
    platformApp = pool(databaseUrl(adminUrl, name, TEST_ROLES.platform));

    previousDir = await mkdtemp(join(tmpdir(), "velexis-pbe-082-0007-"));
    await copyPreviousMigrations(PLATFORM_MIGRATIONS, PREVIOUS_FILES, previousDir);
    previousRun = await runMigrations({ set: "platform", dir: previousDir, url: migratorUrl });
    tenantBefore = await insertTenant(platformApp, {
      id: `ten_01J9ZK3V5Q8X2M4N6P7R9S${String(FIRST_TENANT + 1).padStart(4, "0")}`,
      key: `agency${FIRST_TENANT + 1}`,
      version: 3,
    });
    columnBefore = await limitColumn(migrator);

    upgradeRun = await runMigrations({ set: "platform", dir: PLATFORM_MIGRATIONS, url: migratorUrl });
  });

  afterAll(async () => {
    await Promise.all([migrator?.end(), platformApp?.end()]);
    if (previousDir !== undefined) {
      await rm(previousDir, { recursive: true, force: true });
    }
    if (name !== undefined) {
      await dropDatabase(adminUrl, name);
    }
  });

  it("[PBE-082 AC3] applies only 0009 on top of the previous version, in a transaction, and gives the OTA written before it the limit 0 with every other column unchanged", async () => {
    expect(previousRun.applied.map((event) => event.id)).toEqual(
      PREVIOUS_FILES.map((file) => file.replace(/\.sql$/, "")),
    );
    expect(columnBefore).toBeUndefined();
    // 0009, then only the later files (ruling T: PBE-089 adds 0010 after it), then the repeatable grants again (ruling
    // T: PBE-088 grants the tables of 0010 in them, so the previous version's file is copied without that grant and
    // differs).
    expect(
      upgradeRun.applied.map(({ id, phase, status, transaction }) => ({ id, phase, status, transaction })),
    ).toEqual([
      ...[MIGRATION_ID, ...LATER_IDS].map((id) => ({
        id,
        phase: "expand",
        status: "applied",
        transaction: true,
      })),
      REPEATABLE_GRANTS_APPLIED,
    ]);
    expect(await limitColumn(migrator)).toMatchObject({ data_type: "bigint", is_nullable: "NO" });

    // The existing row gets the default, and nothing else changes: no backfill, the same version and updated_at.
    const { rows } = await platformApp.query("SELECT * FROM platform.tenants WHERE id = $1", [
      tenantBefore["id"],
    ]);
    expect(rows).toEqual([{ ...tenantBefore, supply_daily_limit_minor: "0" }]);
    expect(tenantBefore["version"]).toBe(3);
  });
});
