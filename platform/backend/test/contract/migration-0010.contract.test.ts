// Migration 0010 as the runner reads it (PBE-089; plan §4.3; data-model.md §4.15; conventions §9): a platform file
// after 0009 and the last one, an `expand` migration applied in one transaction, that creates the four tables of
// Velexis's supply rules with their comments, grants nothing to the OTA role (PBE-088 adds its read with its reader,
// and R__ota_read_access.sql does not change), revokes what keeps the rules undeleted and the versions append-only,
// and writes no row; and the Kysely table types generated after it (`pnpm db:codegen`) carry the four tables. No
// database: test/integration/migrations/migrate-0010.int.test.ts applies it from scratch and as an upgrade.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PlatformDatabase, Selectable } from "@velexis/db";
import { readMigrationFiles } from "@velexis/db/migrate";
import { describe, expect, expectTypeOf, it } from "vitest";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS_DIR = join(REPO, "platform", "backend", "migrations", "platform");
const MIGRATION_ID = "0010_add_supply_rules";
const GENERATED_TYPES = join(REPO, "packages", "db", "src", "generated", "platform.ts");
const TABLES = ["supply_rules", "supply_rule_versions", "supply_rule_sources", "supply_rule_tenants"];

describe("migration 0010", () => {
  it("[PBE-089] is read by the runner after 0009 and last: expand, one transaction, four commented tables, no grant to the OTA role, no row", async () => {
    const files = await readMigrationFiles(MIGRATIONS_DIR, "platform");
    const ids = files.numbered.map((file) => file.id);
    expect(ids.indexOf(MIGRATION_ID)).toBe(ids.indexOf("0009_add_tenant_supply_daily_limit") + 1);
    expect(ids.at(-1)).toBe(MIGRATION_ID);
    expect(files.numbered.find((file) => file.id === MIGRATION_ID)).toMatchObject({
      kind: "numbered",
      phase: "expand",
      noTransaction: false,
      description: expect.stringMatching(/^Add Velexis's supply rules/),
    });

    const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
    expect(sql.startsWith("-- velexis:phase expand\n")).toBe(true);
    const statements = sql
      .split("\n")
      .filter((line) => !line.startsWith("--") && line.trim() !== "")
      .join("\n");
    expect([...statements.matchAll(/^CREATE TABLE platform\.(\S+) \(/gm)].map((m) => m[1])).toEqual(TABLES);
    for (const table of TABLES) {
      expect(statements, table).toMatch(new RegExp(`^COMMENT ON TABLE platform\\.${table} IS `, "m"));
    }
    // The rule's id is a prefixed ULID of PLATFORM_ID_PREFIXES; the hooks and the states are closed lists.
    expect(statements).toContain("id                    text PRIMARY KEY CHECK (id LIKE 'rul\\_%')");
    expect(statements).toContain("CHECK (hook IN ('pre-action','post-action','post-merge'))");
    expect(statements).toContain("CHECK (state IN ('on','off'))");
    // Sources are kept as supply_sources rows, never deleted while a version names them.
    expect(statements).toContain(
      "supply_source_id text NOT NULL REFERENCES platform.supply_sources (id) ON DELETE RESTRICT",
    );
    // No rule is deleted and the versions are append-only; nothing is granted, the OTA role least of all.
    expect([...statements.matchAll(/^REVOKE ([^;]+);/gms)].map((m) => m[1]?.replace(/\s+/g, " "))).toEqual([
      "DELETE, TRUNCATE ON platform.supply_rules FROM velexis_platform_app",
      "UPDATE, DELETE, TRUNCATE ON platform.supply_rule_versions, platform.supply_rule_sources, platform.supply_rule_tenants FROM velexis_platform_app",
    ]);
    expect(statements).not.toMatch(/^(GRANT|INSERT|UPDATE|DELETE|DROP)\b/m);
    expect(statements).not.toContain("velexis_ota_app");
  });

  it("[PBE-089] is in the generated table types: the four tables, with the rule's environment, state and version", async () => {
    type RuleRow = Selectable<PlatformDatabase["platform.supply_rules"]>;
    expectTypeOf<RuleRow["environment"]>().toEqualTypeOf<string>();
    expectTypeOf<RuleRow["version"]>().toEqualTypeOf<number>();
    expectTypeOf<
      Selectable<PlatformDatabase["platform.supply_rule_sources"]>["supply_source_id"]
    >().toEqualTypeOf<string>();

    const generated = await readFile(GENERATED_TYPES, "utf8");
    for (const name of ["SupplyRules", "SupplyRuleVersions", "SupplyRuleSources", "SupplyRuleTenants"]) {
      expect(generated, name).toMatch(new RegExp(`^export interface Platform${name} \\{$`, "m"));
    }
  });
});
