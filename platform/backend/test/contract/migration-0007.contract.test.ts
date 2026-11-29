// Migration 0007 as the runner reads it (PBE-090; ADR-0030 items 7, 8 and 22, PADR-0021 items 2, 4, 6 and 8,
// conventions §9, platform/docs/data-model.md §4.13): the seventh platform file, an `expand` migration applied in one
// transaction, that creates the four reconciliation tables (the staff roles, the supply ledger, the supply cases and
// their events) with a comment on each table and each column; no column holds a traveller's name, contact or document
// number; the ledger is unique by tenant, environment and supplier order number, a role is held at most once at a
// time, and a case event is append-only; it grants nothing (velexis_platform_app gets DML from the default
// privileges of deploy/postgres/bootstrap.sql) and revokes UPDATE, DELETE and TRUNCATE on the case events from the
// platform role, as 0002 does on the audit log; R__ota_read_access.sql names none of the four tables; the `psr_`,
// `sld_`, `scs_` and `sce_` ids are prefixed ULIDs of PLATFORM_ID_PREFIXES; and the Kysely table types generated
// after it (`pnpm db:codegen`) carry the tables and columns, at compile time (`pnpm typecheck`) and in the committed
// file. No database: test/integration/migrations/migrate-0007.int.test.ts applies it from scratch and as an upgrade,
// and packages/db's baselines.int.test.ts proves the privileges of both roles.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PlatformDatabase, Selectable } from "@velexis/db";
import { readMigrationFiles, splitSqlStatements } from "@velexis/db/migrate";
import { describe, expect, expectTypeOf, it } from "vitest";
import { PLATFORM_ID_PREFIXES } from "../../src/common/ids";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS_DIR = join(REPO, "platform", "backend", "migrations", "platform");
const MIGRATION_ID = "0007_add_reconciliation_tables";
const GENERATED_TYPES = join(REPO, "packages", "db", "src", "generated", "platform.ts");

/** The four tables, in the order 0007 creates them, with each one's id prefix. */
const TABLES = [
  { table: "platform_staff_roles", prefix: "psr", columns: 8 },
  { table: "supply_ledger", prefix: "sld", columns: 25 },
  { table: "supply_cases", prefix: "scs", columns: 16 },
  { table: "supply_case_events", prefix: "sce", columns: 10 },
] as const;
/**
 * Column names that would hold a traveller's name, contact or document number (multi-supplier plan §4.13): none of
 * the four tables has one.
 */
const TRAVELLER_FIELD =
  /name|mail|phone|contact|address|passport|document|birth|nationality|traveller|passenger|card/;

/** The file without its comment lines. */
async function statementsText(): Promise<string> {
  const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

/** The column names of a `CREATE TABLE platform.<table> (…);` of the file, in order. */
function createdColumns(sql: string, table: string): string[] {
  const body = new RegExp(`^CREATE TABLE platform\\.${table} \\(\\n([\\s\\S]*?)^\\);$`, "m").exec(sql)?.[1];
  if (body === undefined) {
    throw new Error(`0007 creates no table platform.${table}`);
  }
  return [...body.matchAll(/^ {2}([a-z_]+) +(?:text|char|numeric|integer|timestamptz)\b/gm)].map(
    (match) => match[1] ?? "",
  );
}

describe("migration 0007", () => {
  it("[PBE-090 AC1] is read by the runner as the seventh platform file: expand, one transaction, no transaction control", async () => {
    const files = await readMigrationFiles(MIGRATIONS_DIR, "platform");
    expect(files.numbered.map((file) => file.id).slice(0, 7)).toEqual([
      "0001_baseline",
      "0002_add_mvp_platform_deltas",
      "0003_add_billing_customer_attempts",
      "0004_add_plan_price_warnings",
      "0005_add_supplier_registry",
      "0006_add_supplier_accounts",
      MIGRATION_ID,
    ]);
    expect(files.numbered[6]).toMatchObject({
      kind: "numbered",
      phase: "expand",
      noTransaction: false,
      description: expect.stringMatching(/^Add the reconciliation tables/),
    });
    const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
    expect(sql.startsWith("-- velexis:phase expand\n")).toBe(true);
    expect(sql.endsWith(";\n")).toBe(true);
    for (const statement of splitSqlStatements(sql)) {
      expect(statement).not.toMatch(/^(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|SAVEPOINT)\b/i);
    }
    // New tables only: no existing table is altered or dropped and no row is written.
    expect(await statementsText()).not.toMatch(/^\s*(ALTER TABLE|DROP|INSERT INTO|UPDATE|DELETE FROM)\b/im);
  });

  it("[PBE-090 AC1] creates the four tables and comments every table and column", async () => {
    const sql = await statementsText();
    expect([...sql.matchAll(/^CREATE TABLE (\S+) \(/gm)].map((match) => match[1])).toEqual(
      TABLES.map(({ table }) => `platform.${table}`),
    );
    const commented = [...sql.matchAll(/^COMMENT ON (TABLE|COLUMN) (\S+) IS /gm)].map((match) => match[2]);
    expect(commented).toEqual(
      TABLES.flatMap(({ table }) => [
        `platform.${table}`,
        ...createdColumns(sql, table).map((column) => `platform.${table}.${column}`),
      ]),
    );
    for (const { table, columns } of TABLES) {
      expect(createdColumns(sql, table)).toHaveLength(columns);
    }
  });

  it("[PBE-090 AC4] has no column that holds a traveller's name, contact or document number", async () => {
    const sql = await statementsText();
    const columns = TABLES.flatMap(({ table }) =>
      createdColumns(sql, table).map((column) => `${table}.${column}`),
    );
    expect(columns).toHaveLength(59);
    expect(columns.filter((column) => TRAVELLER_FIELD.test(column.split(".")[1] ?? ""))).toEqual([]);
    // Not vacuous: the pattern finds such a column where one exists.
    expect(TRAVELLER_FIELD.test("traveller_last_name")).toBe(true);
    expect(TRAVELLER_FIELD.test("passport_number")).toBe(true);
    // A booking is named by its id and reference only.
    expect(columns.filter((column) => column.includes("booking"))).toEqual([
      "supply_ledger.booking_id",
      "supply_ledger.booking_reference",
      "supply_cases.booking_id",
    ]);
  });

  it("[PBE-090 AC3] keeps one ledger row per tenant, environment and supplier order, with each amount and its currency, the dates of the facts and the highest sequence", async () => {
    const sql = await statementsText();
    expect(sql).toContain(
      "CONSTRAINT supply_ledger_order_uq UNIQUE (tenant_id, environment, supplier_order_ref)",
    );
    const ledger = createdColumns(sql, "supply_ledger");
    for (const amount of ["cost_price", "expected_debit", "reported_debit", "reimbursements"]) {
      expect(ledger).toEqual(expect.arrayContaining([amount, `${amount}_currency`]));
      expect(sql).toMatch(
        new RegExp(
          `CONSTRAINT supply_ledger_${amount}_ck CHECK \\(\\s+\\(${amount} IS NULL\\) = \\(${amount}_currency IS NULL\\) ` +
            `AND ${amount} >= 0\\s+AND ${amount}_currency ~ '\\^\\[A-Z\\]\\{3\\}\\$'\\s+\\)`,
        ),
      );
    }
    expect(ledger).toEqual(
      expect.arrayContaining(["ordered_at", "paid_at", "ticketed_at", "cancelled_at", "reimbursed_at"]),
    );
    expect(sql).toContain("CHECK (status IN ('created','paid','ticketed','cancelled','reimbursed'))");
    expect(sql).toContain(
      "last_sequence           integer NOT NULL CONSTRAINT supply_ledger_last_sequence_ck",
    );
    expect(sql).toMatch(
      /supply_id +text NOT NULL REFERENCES platform\.supply_source_ids \(supply_id\) ON DELETE RESTRICT,/,
    );
  });

  it("[PBE-090 AC3] lets an account hold a role at most once at a time, and a case at most one opening", async () => {
    const sql = await statementsText();
    expect(sql).toContain(
      "CREATE UNIQUE INDEX platform_staff_roles_current_uq ON platform.platform_staff_roles (account_id, role)\n" +
        "  WHERE revoked_at IS NULL;",
    );
    expect(sql).toContain("CHECK (role IN ('reconciliation'))");
    expect(sql).toContain(
      "CONSTRAINT supply_cases_opening_uq UNIQUE (tenant_id, booking_id, kind, opened_at)",
    );
    expect(sql).toContain(
      "CREATE UNIQUE INDEX supply_case_events_opened_uq ON platform.supply_case_events (supply_case_id)\n" +
        "  WHERE step = 'opened';",
    );
    // Only a case "order unknown" stores a supplier order, by its outcome.
    expect(sql).toMatch(
      /CONSTRAINT supply_cases_order_ck CHECK \(\s+\(order_outcome IS NULL OR kind = 'order_unknown'\)\s+AND \(supplier_order_ref IS NOT NULL\) = \(order_outcome IS NOT DISTINCT FROM 'found'\)\s+\)/,
    );
  });

  it("[PBE-090 AC2] grants nothing, revokes UPDATE, DELETE and TRUNCATE on the case events from the platform role, and gives the OTA role nothing", async () => {
    const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
    const statements = splitSqlStatements(sql)
      .map((statement) => statement.replace(/\s+/g, " ").trim())
      .filter((statement) => /^(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b/.test(statement));
    expect(statements).toEqual([
      "REVOKE UPDATE, DELETE, TRUNCATE ON platform.supply_case_events FROM velexis_platform_app",
    ]);
    // As 0002 makes the audit log append-only.
    const deltas = await readFile(join(MIGRATIONS_DIR, "0002_add_mvp_platform_deltas.sql"), "utf8");
    expect(deltas).toContain(
      "REVOKE UPDATE, DELETE, TRUNCATE ON platform.platform_audit_log FROM velexis_platform_app;",
    );
    expect(await statementsText()).not.toContain("velexis_ota_app");
    // The repeatable OTA grants name none of the four tables.
    const repeatable = await readFile(join(MIGRATIONS_DIR, "R__ota_read_access.sql"), "utf8");
    for (const { table } of TABLES) {
      expect(repeatable).not.toContain(table);
    }
    // The platform role's DML comes from bootstrap.sql's default privileges for tables the migrator creates.
    const bootstrap = await readFile(join(REPO, "deploy", "postgres", "bootstrap.sql"), "utf8");
    expect(bootstrap).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE velexis_migrator IN SCHEMA platform\n" +
        "  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO velexis_platform_app;",
    );
  });

  it("[PBE-090 AC1] gives each row a prefixed ULID of PLATFORM_ID_PREFIXES", async () => {
    const sql = await statementsText();
    for (const { prefix } of TABLES) {
      expect(sql).toMatch(
        new RegExp(`^ {2}id +text PRIMARY KEY CHECK \\(id LIKE '${prefix}\\\\_%'\\),$`, "m"),
      );
      expect(PLATFORM_ID_PREFIXES).toContain(prefix);
    }
  });

  it("[PBE-090 AC1] is in the generated table types: the four tables and their columns", async () => {
    // Compile time: `pnpm typecheck` fails when a table or a column is missing or has another type.
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.platform_staff_roles");
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.supply_ledger");
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.supply_cases");
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.supply_case_events");
    type Role = Selectable<PlatformDatabase["platform.platform_staff_roles"]>;
    expectTypeOf<Role>().toHaveProperty("account_id").toEqualTypeOf<string>();
    expectTypeOf<Role>().toHaveProperty("revoked_at").toEqualTypeOf<Date | null>();
    type Ledger = Selectable<PlatformDatabase["platform.supply_ledger"]>;
    expectTypeOf<Ledger>().toHaveProperty("supplier_order_ref").toEqualTypeOf<string>();
    expectTypeOf<Ledger>().toHaveProperty("reported_debit_currency").toEqualTypeOf<string | null>();
    expectTypeOf<Ledger>().toHaveProperty("last_sequence").toEqualTypeOf<number>();
    type Case = Selectable<PlatformDatabase["platform.supply_cases"]>;
    expectTypeOf<Case>().toHaveProperty("due_at").toEqualTypeOf<Date | null>();
    expectTypeOf<Case>().toHaveProperty("supplier_order_ref").toEqualTypeOf<string | null>();
    type Event = Selectable<PlatformDatabase["platform.supply_case_events"]>;
    expectTypeOf<Event>().toHaveProperty("occurred_at").toEqualTypeOf<Date>();
    expectTypeOf<Event>().toHaveProperty("actor_account_id").toEqualTypeOf<string | null>();

    // Run time: the committed file that `pnpm db:codegen` writes (CI fails on any diff after regenerating it).
    const generated = await readFile(GENERATED_TYPES, "utf8");
    for (const name of ["PlatformStaffRoles", "SupplyLedger", "SupplyCases", "SupplyCaseEvents"]) {
      expect(generated).toMatch(new RegExp(`^export interface Platform${name} \\{$`, "m"));
    }
    const ledger = /^export interface PlatformSupplyLedger \{\n([\s\S]*?)^\}$/m.exec(generated)?.[1];
    expect(ledger).toMatch(/^ {2}expected_debit: Numeric \| null;$/m);
    expect(ledger).toMatch(/^ {2}version: Generated<number>;$/m);
    const cases = /^export interface PlatformSupplyCases \{\n([\s\S]*?)^\}$/m.exec(generated)?.[1];
    expect(cases).toMatch(/^ {2}state: Generated<string>;$/m);
  });
});
