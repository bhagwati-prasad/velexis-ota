// Migration 0009 as the runner reads it (PBE-082; ADR-0030 items 23 and 27, PADR-0020 items 17 and 18, the lead's
// ruling S8; conventions §9): a platform file after 0007, an `expand` migration applied in one transaction, that adds
// one column to `tenants` (`supply_daily_limit_minor`, an OTA's daily limit of tickets paid from Velexis's wallet in
// minor units, 0 by default) with its CHECK and comment, creates no table, grants nothing (the table-level privileges
// on `tenants` cover the column, for the OTA role too) and writes no row; and the Kysely table types generated after
// it (`pnpm db:codegen`) carry the column, at compile time (`pnpm typecheck`) and in the committed file. The number is
// the block's note of 2026-11-29: PBE-080 takes 0008 in the same wave, and the runner needs no unbroken sequence. No
// database: test/integration/migrations/migrate-0009.int.test.ts applies it from scratch and as an upgrade.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PlatformDatabase, Selectable } from "@velexis/db";
import { readMigrationFiles } from "@velexis/db/migrate";
import { describe, expect, expectTypeOf, it } from "vitest";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS_DIR = join(REPO, "platform", "backend", "migrations", "platform");
const MIGRATION_ID = "0009_add_tenant_supply_daily_limit";
const GENERATED_TYPES = join(REPO, "packages", "db", "src", "generated", "platform.ts");

describe("migration 0009", () => {
  it("[PBE-082 AC3] is read by the runner after 0007: expand, one transaction, one commented column of tenants with its bounds, no grant", async () => {
    const files = await readMigrationFiles(MIGRATIONS_DIR, "platform");
    const ids = files.numbered.map((file) => file.id);
    expect(ids.indexOf(MIGRATION_ID)).toBeGreaterThan(ids.indexOf("0007_add_reconciliation_tables"));
    // Ruling T (by design): PBE-089's 0010 follows it, and is the last file since; migration-0010.contract.test.ts
    // checks that.
    expect(ids.slice(ids.indexOf(MIGRATION_ID) + 1)).toEqual(["0010_add_supply_rules"]);
    expect(files.numbered.find((file) => file.id === MIGRATION_ID)).toMatchObject({
      kind: "numbered",
      phase: "expand",
      noTransaction: false,
      description: expect.stringMatching(/^Add an OTA's daily limit of tickets paid from Velexis's wallet/),
    });

    const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
    expect(sql.startsWith("-- velexis:phase expand\n")).toBe(true);
    expect(sql.endsWith(";\n")).toBe(true);
    const statements = sql
      .split("\n")
      .filter((line) => !line.startsWith("--") && line.trim() !== "")
      .join("\n");
    expect(
      [...statements.matchAll(/^ALTER TABLE (\S+) ADD COLUMN (\S+) /gm)].map((m) => [m[1], m[2]]),
    ).toEqual([["platform.tenants", "supply_daily_limit_minor"]]);
    // Never null, 0 by default (no ticket paid from the wallet until staff set a limit), and bounded so that the API
    // answers it as an exact JSON number.
    expect(statements).toContain(
      "ADD COLUMN supply_daily_limit_minor bigint NOT NULL DEFAULT 0\n" +
        "  CONSTRAINT tenants_supply_daily_limit_minor_ck\n" +
        "    CHECK (supply_daily_limit_minor BETWEEN 0 AND 9007199254740991);",
    );
    expect(Number.MAX_SAFE_INTEGER).toBe(9007199254740991);
    expect([...statements.matchAll(/^COMMENT ON (TABLE|COLUMN) (\S+) IS /gm)].map((m) => m[2])).toEqual([
      "platform.tenants.supply_daily_limit_minor",
    ]);
    // No table, no privilege and no data: every OTA has the default 0 until staff set a limit.
    expect(statements).not.toMatch(/^(CREATE|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE)\b/m);
  });

  it("[PBE-082 AC3] is in the generated table types: supply_daily_limit_minor of tenants is an int8, generated (it has a default)", async () => {
    // Compile time: `pnpm typecheck` fails when the column is missing or has another type.
    type TenantRow = Selectable<PlatformDatabase["platform.tenants"]>;
    expectTypeOf<TenantRow>().toHaveProperty("supply_daily_limit_minor");
    expectTypeOf<TenantRow["supply_daily_limit_minor"]>().not.toBeAny();
    expectTypeOf<TenantRow["supply_daily_limit_minor"]>().toEqualTypeOf<string>();

    // Run time: the committed file that `pnpm db:codegen` writes (CI fails on any diff after regenerating it).
    const generated = await readFile(GENERATED_TYPES, "utf8");
    const tenants = /^export interface PlatformTenants \{\n([\s\S]*?)^\}$/m.exec(generated)?.[1] ?? "";
    expect(tenants).toMatch(/^ {2}supply_daily_limit_minor: Generated<Int8>;$/m);
  });
});
