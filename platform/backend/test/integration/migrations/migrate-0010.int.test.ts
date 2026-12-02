// Migration 0010 on PostgreSQL 16 (PBE-089; plan §4.3; data-model.md §4.15; conventions §9): the four tables of
// Velexis's supply rules. It must apply from scratch and as an upgrade of a database at the previous version:
//   - from scratch: the template database of @velexis/testing (the real runner and the real folders), cloned here;
//   - as an upgrade: a new empty database prepared like deploy/postgres/bootstrap.sql, the runner applied to a
//     temporary folder holding the files of the version before 0010 (0001 to 0009 and the repeatable grants), an OTA
//     and a Velexis source written by velexis_platform_app, then the runner applied to the real folder: only 0010 is
//     applied, in one transaction, and the rows written before it are unchanged.
// The tables' rules are checked as the roles that use them: velexis_platform_app writes a rule, its version, a source
// and an OTA (the CHECKs refuse what the service must never write; it may not delete a rule or change a version), and
// velexis_ota_app reads three of the four (PBE-088's grant: not supply_rule_versions) and writes none.
// supply-rules.int.test.ts uses them through the platform admin's operations. Supply sources are written with X-075's
// builder (the lead's ruling S18).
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
import { insertSupplySource } from "@velexis/testing";
import { insertTenant } from "../../builders/platform-rows";

const REPO = resolve(__dirname, "..", "..", "..", "..", "..");
const PLATFORM_MIGRATIONS = join(REPO, "platform", "backend", "migrations", "platform");
const SCHEMAS_SQL = join(REPO, "deploy", "postgres", "schemas.sql");
const MIGRATION_ID = "0010_add_supply_rules";
/** The files of the version before 0010: 0001 to 0009 and the grants. */
const PREVIOUS_FILES = [
  "0001_baseline.sql",
  "0002_add_mvp_platform_deltas.sql",
  "0003_add_billing_customer_attempts.sql",
  "0004_add_plan_price_warnings.sql",
  "0005_add_supplier_registry.sql",
  "0006_add_supplier_accounts.sql",
  "0007_add_reconciliation_tables.sql",
  "0008_guard_supply_sources.sql",
  "0009_add_tenant_supply_daily_limit.sql",
  "R__ota_read_access.sql",
];
/** The first number of this file's tenants (`ten_…`, `agency<n>`), away from the other test files'. */
const FIRST_TENANT = 9_100;
const TABLES = ["supply_rule_sources", "supply_rule_tenants", "supply_rule_versions", "supply_rules"];

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

const adminUrl = testDatabaseAdminUrl();

function pool(url: string): Pool {
  return createPool(url, {
    applicationName: "platform-int-migrate-0010",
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

/** The four tables of 0010 that exist, by name. */
async function rulesTables(db: Pool): Promise<string[]> {
  const { rows } = await db.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'platform' AND table_name = ANY($1) " +
      "ORDER BY table_name",
    [TABLES],
  );
  return rows.map((row) => (row as Row)["table_name"] as string);
}

const RULE_ID = "rul_01JD2A3B4C5D6E7F8G9H0J1K2M";
const ACCOUNT_REASON = "Summer fares of the sandbox.";

describe("migration 0010 from scratch", () => {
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

  it("[PBE-089] is in the ledger as an expand migration and creates the four tables of the supply rules", async () => {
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
    expect(await rulesTables(migrator)).toEqual(TABLES);
  });

  it("[PBE-089] lets velexis_platform_app write a rule within its CHECKs, never delete it nor change a version, and gives velexis_ota_app only PBE-088's read", async () => {
    const tenant = await insertTenant(platformApp, {
      id: `ten_01J9ZK3V5Q8X2M4N6P7R9S${String(FIRST_TENANT).padStart(4, "0")}`,
      key: `agency${FIRST_TENANT}`,
    });
    const source = await insertSupplySource(platformApp, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "velexis",
    });
    const rule = (overrides: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = {
        id: RULE_ID,
        environment: "test",
        hook: "post-action",
        conditions: "{}",
        effect: '{"adjust_price":{"percentage":"2"}}',
        priority: 100,
        all_tenants: false,
        ...overrides,
      };
      const columns = Object.keys(row);
      return platformApp.query(
        `INSERT INTO platform.supply_rules (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
        Object.values(row),
      );
    };
    for (const [overrides, constraint] of [
      [{ hook: "pre-merge" }, "supply_rules_hook_ck"],
      [{ state: "paused" }, "supply_rules_state_ck"],
      [{ priority: 100_001 }, "supply_rules_priority_ck"],
      [{ effect: "[]" }, "supply_rules_effect_ck"],
      [
        { active_from: "2027-05-01T00:00:00Z", active_until: "2027-04-01T00:00:00Z" },
        "supply_rules_window_ck",
      ],
    ] as const) {
      await expect(rule(overrides), constraint).rejects.toMatchObject({ code: "23514", constraint });
    }
    await expect(rule({ id: "sup_01JD2A3B4C5D6E7F8G9H0J1K2M" })).rejects.toMatchObject({ code: "23514" });
    await rule();
    const version = (reason: string) =>
      platformApp.query(
        "INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, effect, priority, all_tenants, reason) " +
          'VALUES ($1, 1, \'post-action\', \'{"adjust_price":{"percentage":"2"}}\', 100, false, $2)',
        [RULE_ID, reason],
      );
    await expect(version("why")).rejects.toMatchObject({
      code: "23514",
      constraint: "supply_rule_versions_reason_ck",
    });
    await version(ACCOUNT_REASON);
    await platformApp.query(
      "INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id) VALUES ($1, 1, 'condition', $2)",
      [RULE_ID, source.sourceId],
    );
    await expect(
      platformApp.query(
        "INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id) VALUES ($1, 1, 'other', $2)",
        [RULE_ID, source.sourceId],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "supply_rule_sources_role_ck" });
    await platformApp.query(
      "INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id) VALUES ($1, 1, $2)",
      [RULE_ID, tenant.id],
    );
    // A version names only sources and OTAs that exist, and a rule's versions only rules that exist.
    await expect(
      platformApp.query(
        "INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id) VALUES ($1, 2, $2)",
        [RULE_ID, tenant.id],
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // No rule is deleted, and no version, source or OTA row is changed or deleted, by the platform role.
    await expect(platformApp.query("DELETE FROM platform.supply_rules")).rejects.toMatchObject({
      code: "42501",
    });
    for (const table of ["supply_rule_versions", "supply_rule_sources", "supply_rule_tenants"]) {
      await expect(platformApp.query(`DELETE FROM platform.${table}`), table).rejects.toMatchObject({
        code: "42501",
      });
    }
    await expect(
      platformApp.query("UPDATE platform.supply_rule_versions SET priority = 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await platformApp.query("UPDATE platform.supply_rules SET state = 'on' WHERE id = $1", [RULE_ID]);

    // A version names at most one preferred source (supply_rule_sources_preferred_uq).
    const otherSource = await insertSupplySource(platformApp, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "velexis",
    });
    const preferred = (sourceId: string) =>
      platformApp.query(
        "INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id) VALUES ($1, 1, 'preferred', $2)",
        [RULE_ID, sourceId],
      );
    await preferred(source.sourceId);
    await expect(preferred(otherSource.sourceId)).rejects.toMatchObject({
      code: "23505",
      constraint: "supply_rule_sources_preferred_uq",
    });

    // A deleted OTA leaves the versions that named it: the cascade runs as the table's owner, although the platform
    // role may not delete a row of supply_rule_tenants itself; the version and its sources stay.
    await platformApp.query("DELETE FROM platform.tenants WHERE id = $1", [tenant.id]);
    const { rows: named } = await platformApp.query(
      "SELECT tenant_id FROM platform.supply_rule_tenants WHERE supply_rule_id = $1",
      [RULE_ID],
    );
    expect(named).toEqual([]);
    const { rows: kept } = await platformApp.query(
      "SELECT v.version, count(s.*)::int AS sources FROM platform.supply_rule_versions v " +
        "LEFT JOIN platform.supply_rule_sources s ON s.supply_rule_id = v.supply_rule_id AND s.version = v.version " +
        "WHERE v.supply_rule_id = $1 GROUP BY v.version",
      [RULE_ID],
    );
    expect(kept).toEqual([{ version: 1, sources: 2 }]);

    // PBE-088 grants the OTA role the read of three of the four (ruling T: this answer changes by design); it reads no
    // version and writes none of the four.
    for (const table of TABLES) {
      if (table === "supply_rule_versions") {
        await expect(ota.query(`SELECT 1 FROM platform.${table}`), table).rejects.toMatchObject({
          code: "42501",
        });
      } else {
        await expect(ota.query(`SELECT 1 FROM platform.${table}`), table).resolves.toBeDefined();
      }
      await expect(ota.query(`DELETE FROM platform.${table}`), table).rejects.toMatchObject({
        code: "42501",
      });
    }
  });
});

describe("migration 0010 as an upgrade from the previous version", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let previousRun: RunMigrationsResult;
  let upgradeRun: RunMigrationsResult;
  let migrator: Pool;
  let platformApp: Pool;
  let tenantBefore: Row;
  let tablesBefore: string[];

  beforeAll(async () => {
    name = await createEmptyDatabase();
    const migratorUrl = databaseUrl(adminUrl, name, TEST_ROLES.migrator);
    migrator = pool(migratorUrl);
    platformApp = pool(databaseUrl(adminUrl, name, TEST_ROLES.platform));

    previousDir = await mkdtemp(join(tmpdir(), "velexis-pbe-089-0009-"));
    await copyPreviousMigrations(PLATFORM_MIGRATIONS, PREVIOUS_FILES, previousDir);
    previousRun = await runMigrations({ set: "platform", dir: previousDir, url: migratorUrl });
    tenantBefore = await insertTenant(platformApp, {
      id: `ten_01J9ZK3V5Q8X2M4N6P7R9S${String(FIRST_TENANT + 1).padStart(4, "0")}`,
      key: `agency${FIRST_TENANT + 1}`,
      version: 3,
    });
    await insertSupplySource(platformApp, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "velexis",
    });
    tablesBefore = await rulesTables(migrator);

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

  it("[PBE-089] applies 0010 on top of the previous version (then PBE-088's repeatable grants again), in a transaction, and leaves the rows written before it as they were", async () => {
    expect(previousRun.applied.map((event) => event.id)).toEqual(
      PREVIOUS_FILES.map((file) => file.replace(/\.sql$/, "")),
    );
    expect(tablesBefore).toEqual([]);
    expect(
      upgradeRun.applied.map(({ id, phase, status, transaction }) => ({ id, phase, status, transaction })),
    ).toEqual([
      { id: MIGRATION_ID, phase: "expand", status: "applied", transaction: true },
      // Then the repeatable grants again (ruling T: PBE-088 grants three of 0010's tables in them).
      REPEATABLE_GRANTS_APPLIED,
    ]);
    expect(await rulesTables(migrator)).toEqual(TABLES);
    const { rows } = await platformApp.query("SELECT * FROM platform.tenants WHERE id = $1", [
      tenantBefore["id"],
    ]);
    expect(rows).toEqual([tenantBefore]);
    const { rows: rules } = await platformApp.query("SELECT count(*)::int AS n FROM platform.supply_rules");
    expect(rules).toEqual([{ n: 0 }]);
  });
});
