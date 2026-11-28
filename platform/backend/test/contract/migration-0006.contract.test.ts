// Migration 0006 as the runner reads it (PBE-079; ADR-0030 item 5, PADR-0020 items 6, 7 and 13, conventions §9,
// platform/docs/data-model.md §4.12): the sixth platform file, an `expand` migration applied in one transaction, that
// creates Velexis's supplier accounts and their wallet readings with a comment on each table and each column; the
// account holds the legacy key and the Signature V2 pair (PKF-004, PKF-005, PKF-010), each nullable behind two CHECKs,
// and its supply source by a composite foreign key with `credential_source` fixed to `velexis`; it grants DML on both
// tables to velexis_platform_app and, column by column, what an adapter needs to sign a request and the wallet's
// currency to velexis_ota_app; the `sac_` and `swr_` ids are prefixed ULIDs of PLATFORM_ID_PREFIXES; secrets:rewrap
// covers both ciphertext columns; and the Kysely table types generated after it (`pnpm db:codegen`) carry the tables
// and columns, at compile time (`pnpm typecheck`) and in the committed file. No database:
// test/integration/migrations/migrate-0006.int.test.ts applies it from scratch and as an upgrade and refuses every row
// its constraints refuse, and packages/db's baselines.int.test.ts proves the grants and denials of the OTA role.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PlatformDatabase, Selectable } from "@velexis/db";
import { readMigrationFiles, splitSqlStatements } from "@velexis/db/migrate";
import { describe, expect, expectTypeOf, it } from "vitest";
import { PLATFORM_ID_PREFIXES } from "../../src/common/ids";
import { REWRAP_SOURCES } from "../../src/secrets/rewrap.repository";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const MIGRATIONS_DIR = join(REPO, "platform", "backend", "migrations", "platform");
const MIGRATION_ID = "0006_add_supplier_accounts";
const GENERATED_TYPES = join(REPO, "packages", "db", "src", "generated", "platform.ts");

/** The two tables, in the order 0006 creates them. */
const TABLES = ["supplier_accounts", "supplier_wallet_readings"] as const;
/** What velexis_ota_app may read of supplier_accounts, in table order; nothing of supplier_wallet_readings. */
const OTA_COLUMNS = [
  "id",
  "supplier_id",
  "environment",
  "host",
  "partner_id",
  "partner_key_ciphertext",
  "signature_key_id",
  "signature_secret_ciphertext",
  "encryption_key_id",
  "status",
  "wallet_currency",
  "supply_source_id",
] as const;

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
    throw new Error(`0006 creates no table platform.${table}`);
  }
  return [...body.matchAll(/^ {2}([a-z_]+) +(?:text|bytea|char|numeric|integer|timestamptz)\b/gm)].map(
    (match) => match[1] ?? "",
  );
}

describe("migration 0006", () => {
  it("[PBE-079 AC1] is read by the runner as the sixth platform file: expand, one transaction, no transaction control", async () => {
    const files = await readMigrationFiles(MIGRATIONS_DIR, "platform");
    expect(files.numbered.map((file) => file.id).slice(0, 6)).toEqual([
      "0001_baseline",
      "0002_add_mvp_platform_deltas",
      "0003_add_billing_customer_attempts",
      "0004_add_plan_price_warnings",
      "0005_add_supplier_registry",
      MIGRATION_ID,
    ]);
    expect(files.numbered[5]).toMatchObject({
      kind: "numbered",
      phase: "expand",
      noTransaction: false,
      description: expect.stringMatching(/^Add Velexis's supplier accounts and their wallet readings/),
    });
    const sql = await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8");
    expect(sql.startsWith("-- velexis:phase expand\n")).toBe(true);
    expect(sql.endsWith(";\n")).toBe(true);
    for (const statement of splitSqlStatements(sql)) {
      expect(statement).not.toMatch(/^(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|SAVEPOINT)\b/i);
    }
    // New tables only: no existing table is altered and no row is written.
    expect(sql).not.toMatch(/^\s*(ALTER TABLE|INSERT INTO|UPDATE|DELETE FROM)\b/im);
  });

  it("[PBE-079 AC1] creates the two tables and comments every table and column", async () => {
    const sql = await statementsText();
    expect([...sql.matchAll(/^CREATE TABLE (\S+) \(/gm)].map((match) => match[1])).toEqual(
      TABLES.map((table) => `platform.${table}`),
    );
    const commented = [...sql.matchAll(/^COMMENT ON (TABLE|COLUMN) (\S+) IS /gm)].map((match) => match[2]);
    expect(commented).toEqual(
      TABLES.flatMap((table) => [
        `platform.${table}`,
        ...createdColumns(sql, table).map((column) => `platform.${table}.${column}`),
      ]),
    );
    expect(createdColumns(sql, "supplier_accounts")).toHaveLength(20);
    expect(createdColumns(sql, "supplier_wallet_readings")).toHaveLength(7);
    // A reading holds no body and no signature.
    expect(createdColumns(sql, "supplier_wallet_readings").join(",")).not.toMatch(
      /body|sign|key|request|answer/,
    );
  });

  it("[PBE-079 AC1] holds the legacy key and the Signature V2 pair, nullable, behind the pair CHECK and the credential CHECK", async () => {
    const sql = await statementsText();
    expect(sql).toContain("  partner_key_ciphertext      bytea,\n");
    expect(sql).toContain("  signature_key_id            text,\n");
    expect(sql).toContain("  signature_secret_ciphertext bytea,\n");
    expect(sql).toContain("  encryption_key_id           text NOT NULL,\n");
    expect(sql).toContain(
      "CONSTRAINT supplier_accounts_signature_pair_ck CHECK ((signature_key_id IS NULL) = (signature_secret_ciphertext IS NULL))",
    );
    expect(sql).toContain(
      "CONSTRAINT supplier_accounts_credential_ck CHECK (partner_key_ciphertext IS NOT NULL OR signature_secret_ciphertext IS NOT NULL)",
    );
    // secrets:rewrap moves both ciphertexts together under the row's one key id.
    expect(REWRAP_SOURCES.find((source) => source.table === "supplier_accounts")).toEqual({
      table: "supplier_accounts",
      idColumn: "id",
      kekIdColumn: "encryption_key_id",
      columns: ["partner_key_ciphertext", "signature_secret_ciphertext"],
    });
  });

  it("[PBE-079 AC1] ties an account to a Velexis source of its supplier and environment by a composite foreign key, one account per supplier and environment", async () => {
    const sql = await statementsText();
    expect(sql).toMatch(
      /CONSTRAINT supplier_accounts_supply_source_fk FOREIGN KEY \(supply_source_id, supplier_id, environment, credential_source\)\s+REFERENCES platform\.supply_sources \(id, supplier_id, environment, credential_source\)/,
    );
    // The referenced columns are supply_sources_connection_uq of 0005.
    const registry = await readFile(join(MIGRATIONS_DIR, "0005_add_supplier_registry.sql"), "utf8");
    expect(registry).toContain(
      "CONSTRAINT supply_sources_connection_uq UNIQUE (id, supplier_id, environment, credential_source)",
    );
    expect(sql).toMatch(
      /credential_source +text NOT NULL DEFAULT 'velexis'\s+CONSTRAINT supplier_accounts_credential_source_ck CHECK \(credential_source = 'velexis'\),/,
    );
    expect(sql).toContain("supply_source_id            text NOT NULL,");
    expect(sql).toContain("CONSTRAINT supplier_accounts_supplier_env_uq UNIQUE (supplier_id, environment)");
    // One account per source: with the composite foreign key it follows from the key above, so no row reaches it
    // first; it stays as the index of the source → account read (OBE-146).
    expect(sql).toContain("CONSTRAINT supplier_accounts_supply_source_uq UNIQUE (supply_source_id)");
    expect(sql).toContain("CONSTRAINT supplier_accounts_not_amadeus_ck CHECK (supplier_id <> 'amadeus')");
    // The host is a column with no fixed value: https, or the loopback fake (PKF-002, PKF-003).
    expect(sql).toContain("CHECK (host ~ '^https://' OR host ~ '^http://127\\.0\\.0\\.1(:[0-9]+)?$')");
  });

  it("[PBE-079 AC1] stores a reading's three outcomes, with a balance and its currency for a balance only", async () => {
    const sql = await statementsText();
    expect(sql).toContain("CHECK (outcome IN ('balance','rejected','unavailable'))");
    expect(sql).toMatch(
      /CONSTRAINT supplier_wallet_readings_balance_ck CHECK \(\s+\(outcome = 'balance' AND balance IS NOT NULL AND currency IS NOT NULL\)\s+OR \(outcome <> 'balance' AND balance IS NULL AND currency IS NULL\)\s+\)/,
    );
    // The balance's comment says that which balance ticketing debits is assumed (PKF-060).
    expect(await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8")).toMatch(
      /COMMENT ON COLUMN platform\.supplier_wallet_readings\.balance IS '[^']*PKF-060[^']*';/,
    );
  });

  it("[PBE-079 AC1] gives an account an sac_ ULID and a reading an swr_ ULID of PLATFORM_ID_PREFIXES", async () => {
    const sql = await statementsText();
    expect(sql).toContain("id                          text PRIMARY KEY CHECK (id LIKE 'sac\\_%'),");
    expect(sql).toContain("id                  text PRIMARY KEY CHECK (id LIKE 'swr\\_%'),");
    expect(PLATFORM_ID_PREFIXES).toContain("sac");
    expect(PLATFORM_ID_PREFIXES).toContain("swr");
  });

  it("[PBE-079 AC1] grants DML to the platform role and, column by column, to the OTA role only what an adapter needs and the wallet's currency", async () => {
    const statements = splitSqlStatements(await readFile(join(MIGRATIONS_DIR, `${MIGRATION_ID}.sql`), "utf8"))
      .map((statement) => statement.replace(/\s+/g, " ").trim())
      .filter((statement) => /^(GRANT|REVOKE)\b/.test(statement));
    expect(statements).toEqual([
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES.map((table) => `platform.${table}`).join(", ")} ` +
        "TO velexis_platform_app",
      `GRANT SELECT (${OTA_COLUMNS.join(", ")}) ON platform.supplier_accounts TO velexis_ota_app`,
    ]);
    for (const never of ["wallet_floor", "wallet_warning_level", "balance"]) {
      expect(OTA_COLUMNS as readonly string[]).not.toContain(never);
    }
  });

  it("[PBE-079 AC1] is in the generated table types: the two tables and their columns", async () => {
    // Compile time: `pnpm typecheck` fails when a table or a column is missing or has another type.
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.supplier_accounts");
    expectTypeOf<PlatformDatabase>().toHaveProperty("platform.supplier_wallet_readings");
    type Account = Selectable<PlatformDatabase["platform.supplier_accounts"]>;
    expectTypeOf<Account>().toHaveProperty("partner_key_ciphertext").toEqualTypeOf<Buffer | null>();
    expectTypeOf<Account>().toHaveProperty("signature_key_id").toEqualTypeOf<string | null>();
    expectTypeOf<Account>().toHaveProperty("signature_secret_ciphertext").toEqualTypeOf<Buffer | null>();
    expectTypeOf<Account>().toHaveProperty("encryption_key_id").toEqualTypeOf<string>();
    expectTypeOf<Account>().toHaveProperty("wallet_currency").toEqualTypeOf<string | null>();
    expectTypeOf<Account>().toHaveProperty("supply_source_id").toEqualTypeOf<string>();
    expectTypeOf<Account>().toHaveProperty("credential_source").toEqualTypeOf<string>();
    type Reading = Selectable<PlatformDatabase["platform.supplier_wallet_readings"]>;
    expectTypeOf<Reading>().toHaveProperty("outcome").toEqualTypeOf<string>();
    expectTypeOf<Reading>().toHaveProperty("currency").toEqualTypeOf<string | null>();
    expectTypeOf<Reading>().toHaveProperty("read_at").toEqualTypeOf<Date>();

    // Run time: the committed file that `pnpm db:codegen` writes (CI fails on any diff after regenerating it).
    const generated = await readFile(GENERATED_TYPES, "utf8");
    for (const name of ["SupplierAccounts", "SupplierWalletReadings"]) {
      expect(generated).toMatch(new RegExp(`^export interface Platform${name} \\{$`, "m"));
    }
    const accounts = /^export interface PlatformSupplierAccounts \{\n([\s\S]*?)^\}$/m.exec(generated)?.[1];
    expect(accounts).toMatch(/^ {2}credential_source: Generated<string>;$/m);
    expect(accounts).toMatch(/^ {2}wallet_floor: Numeric \| null;$/m);
  });
});
