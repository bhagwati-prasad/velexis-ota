// Migration 0008 as the runner reads it (PBE-080; ADR-0030 items 3, 11 and 15, PADR-0020 items 5 and 8, conventions
// §9, the block's notes of 2026-11-27 and 2026-11-29): the eighth platform file, an `expand` migration applied in one
// transaction, that closes the three integrity gaps of PBE-078's tables and fills the rows written since 0005. It
// creates no table, adds no column and changes no comment, so the generated table types do not change; it replaces
// the cascade of supply_source_ids by ON DELETE RESTRICT; it revokes UPDATE, DELETE and TRUNCATE on supply_source_ids
// from velexis_platform_app and grants back the UPDATE of retired_at alone, and gives the OTA role nothing; its four
// checks are triggers whose errors carry SQLSTATE 23514 and the check's name; and its fill writes only rows without a
// supply source. No database: test/integration/migrations/migrate-0008.int.test.ts applies it from scratch and as an
// upgrade, and packages/db's baselines.int.test.ts proves the privileges of both roles.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readMigrationFiles, splitSqlStatements } from "@velexis/db/migrate";
import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS_DIR = join(REPO, "platform", "backend", "migrations", "platform");
const MIGRATION_ID = "0008_guard_supply_sources";

/**
 * The four checks: each trigger's name, the table it guards, and the name its error carries (RAISE … CONSTRAINT).
 * Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
 * it: the names. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
 */
const CHECKS = [
  { trigger: "supply_source_ids_history_ck", table: "supply_source_ids", timing: "BEFORE UPDATE" },
  { trigger: "supply_sources_owner_fixed_ck", table: "supply_sources", timing: "BEFORE UPDATE" },
  {
    trigger: "supplier_connections_source_tenant_ck",
    table: "supplier_connections",
    timing: "AFTER INSERT OR UPDATE OF supply_source_id, tenant_id, credential_source",
  },
  {
    trigger: "amadeus_accounts_source_kind_ck",
    table: "amadeus_accounts",
    timing: "AFTER INSERT OR UPDATE OF supply_source_id",
  },
] as const;

const readSql = (): Promise<string> => readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");

/** The statements of the file, each on one line. */
async function statements(): Promise<string[]> {
  return splitSqlStatements(await readSql()).map((statement) => statement.replace(/\s+/g, " ").trim());
}

describe("migration 0008", () => {
  it("[PBE-080] is read by the runner as the eighth platform file: expand, one transaction, no transaction control", async () => {
    const files = await readMigrationFiles(MIGRATIONS_DIR, "platform");
    expect(files.numbered.map((file) => file.id).slice(0, 8)).toEqual([
      "0001_baseline",
      "0002_add_mvp_platform_deltas",
      "0003_add_billing_customer_attempts",
      "0004_add_plan_price_warnings",
      "0005_add_supplier_registry",
      "0006_add_supplier_accounts",
      "0007_add_reconciliation_tables",
      MIGRATION_ID,
    ]);
    expect(files.numbered[7]).toMatchObject({
      kind: "numbered",
      phase: "expand",
      noTransaction: false,
      description: expect.stringMatching(/^Close the three integrity gaps of the supply registry/),
    });
    const sql = await readSql();
    expect(sql.startsWith("-- velexis:phase expand\n")).toBe(true);
    expect(sql.endsWith(";\n")).toBe(true);
    for (const statement of await statements()) {
      expect(statement).not.toMatch(/^(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|SAVEPOINT)\b/i);
    }
  });

  it("[PBE-080] creates no table and adds or drops no column, so the generated table types stay as they are", async () => {
    const all = (await statements()).join("\n");
    expect(all).not.toMatch(/\bCREATE TABLE\b/i);
    expect(all).not.toMatch(/\bADD COLUMN\b/i);
    expect(all).not.toMatch(/\bDROP (TABLE|COLUMN)\b/i);
    // No comment changes either: the generated types carry the comments of 0005.
    expect(all).not.toMatch(/\bCOMMENT ON\b/i);
    // The one constraint it drops is the cascading foreign key of 0005, after its replacement is in place.
    const drops = (await statements()).filter((statement) => /\bDROP\b/i.test(statement));
    expect(drops).toEqual([
      "ALTER TABLE platform.supply_source_ids DROP CONSTRAINT supply_source_ids_supply_source_id_fkey",
    ]);
  });

  it("[PBE-080] replaces the cascade of supply_source_ids by ON DELETE RESTRICT (gap 3)", async () => {
    const list = await statements();
    const add = list.findIndex((statement) =>
      statement.startsWith(
        "ALTER TABLE platform.supply_source_ids ADD CONSTRAINT supply_source_ids_supply_source_fk FOREIGN KEY (supply_source_id) REFERENCES platform.supply_sources (id) ON DELETE RESTRICT NOT VALID",
      ),
    );
    const drop = list.indexOf(
      "ALTER TABLE platform.supply_source_ids DROP CONSTRAINT supply_source_ids_supply_source_id_fkey",
    );
    const validate = list.indexOf(
      "ALTER TABLE platform.supply_source_ids VALIDATE CONSTRAINT supply_source_ids_supply_source_fk",
    );
    expect(add).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(add);
    expect(validate).toBeGreaterThan(drop);
    // 0005's foreign key was the cascade this replaces.
    const registry = await readFile(join(MIGRATIONS_DIR, "0005_add_supplier_registry.sql"), "utf8");
    expect(registry).toContain(
      "supply_source_id text NOT NULL REFERENCES platform.supply_sources (id) ON DELETE CASCADE",
    );
    expect((await statements()).join("\n")).not.toMatch(/ON DELETE CASCADE/);
  });

  it("[PBE-080] revokes UPDATE, DELETE and TRUNCATE on supply_source_ids from the platform role, grants back the UPDATE of retired_at alone, and gives the OTA role nothing", async () => {
    const grants = (await statements()).filter((statement) =>
      /^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b/.test(statement),
    );
    expect(grants).toEqual([
      "REVOKE UPDATE, DELETE, TRUNCATE ON platform.supply_source_ids FROM velexis_platform_app",
      "GRANT UPDATE (retired_at) ON platform.supply_source_ids TO velexis_platform_app",
    ]);
    const sql = (await readSql())
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toContain("velexis_ota_app");
    // The repeatable OTA grants keep the OTA role's read of the three columns of 0005 and nothing more.
    const repeatable = await readFile(join(MIGRATIONS_DIR, "R__ota_read_access.sql"), "utf8");
    expect(repeatable).not.toMatch(/GRANT[^;]*(UPDATE|DELETE|INSERT)[^;]*supply_source_ids/);
  });

  it("[PBE-080] guards the registry with four triggers, each raising SQLSTATE 23514 with its check's name (gaps 1 and 2)", async () => {
    const sql = await readSql();
    for (const { trigger, table, timing } of CHECKS) {
      expect(sql, trigger).toMatch(
        new RegExp(
          `CREATE (CONSTRAINT )?TRIGGER ${trigger}\\s+${timing.replace(/ /g, "\\s+")}\\s+ON platform\\.${table}\\b`,
        ),
      );
      expect(sql, trigger).toContain(`CONSTRAINT = '${trigger}'`);
      expect(sql, trigger).toContain(`TABLE = '${table}'`);
    }
    // One per trigger, and the final check's two cross-table checks, which name the same constraints.
    expect(sql.match(/ERRCODE = 'check_violation'/g)).toHaveLength(CHECKS.length + 2);
    // The two cross-table checks are constraint triggers: they run after the row, at the end of the statement.
    expect(sql).toContain("CREATE CONSTRAINT TRIGGER supplier_connections_source_tenant_ck");
    expect(sql).toContain("CREATE CONSTRAINT TRIGGER amadeus_accounts_source_kind_ck");
    // Gap 1: a tenant connection's source is its own OTA's; gap 2: an account's source a velexis source of amadeus.
    expect(sql).toContain("s.id = NEW.supply_source_id AND s.tenant_id = NEW.tenant_id");
    expect(sql).toContain(
      "WHERE s.id = NEW.supply_source_id AND s.supplier_id = 'amadeus' AND s.credential_source = 'velexis'",
    );
  });

  it("[PBE-080] fills only the rows without a supply source, as 0005 did, and checks every row afterwards", async () => {
    const list = await statements();
    const writes = list.filter((statement) => /^(WITH|UPDATE|INSERT|DELETE)\b/.test(statement));
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect(write).toMatch(/supply_source_id IS NULL/);
    }
    // The ids are drawn in SQL from gen_random_uuid() (core PostgreSQL 16), per row, as in 0005.
    expect(writes[0]).toContain("gen_random_uuid()");
    expect(writes[0]).toContain("drawn AS MATERIALIZED");
    // The final check stops the migration on a row left without a source or on a broken check.
    const check = list.find((statement) => statement.startsWith("DO $$"));
    expect(check).toBeDefined();
    for (const message of [
      "without a supply source after the fill",
      "source(s) without exactly one current supply id after the fill",
      "tenant connection(s) on another OTA''s source",
      "account(s) on a source that is not a velexis source of amadeus",
    ]) {
      expect(check).toContain(message);
    }
  });
});
