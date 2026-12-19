// The baseline migrations and the OTA read grants of the repository (X-012; ADR-0005 Baselines, ADR-0004
// Database roles, ADR-0021). No database: the files themselves, as the runner reads them. The privileges they
// give on PostgreSQL are proven by test/integration/baselines.int.test.ts.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readMigrationFiles, splitSqlStatements, type MigrationFile, type MigrationSet } from "./index.js";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const PACKAGE_DIR = resolve(__dirname, "..", "..");
const REFERENCE_DDL = resolve(REPO, "docs", "velexis-sdk", "db");

/** The migration folder of each set, and the reference DDL its baseline copies. */
const SETS: ReadonlyArray<{ set: MigrationSet; dir: string; source: string }> = [
  { set: "platform", dir: "platform/backend/migrations/platform", source: "platform.sql" },
  { set: "reference", dir: "platform/backend/migrations/reference", source: "reference.sql" },
  { set: "tenant", dir: "ota/backend/migrations/tenant", source: "tenant.sql" },
];

/** ADR-0004: the platform tables velexis_ota_app may read in full. */
const OTA_READABLE_TABLES = [
  "tenants",
  "tenant_domains",
  "api_keys",
  "api_key_tenant_grants",
  "tenant_memberships",
  "plans",
  "supplier_connections",
  "payment_provider_connections",
];
/** ADR-0004: the only `platform.accounts` columns velexis_ota_app may read. */
const OTA_READABLE_ACCOUNT_COLUMNS = [
  "id",
  "email",
  "email_verified_at",
  "full_name",
  "locale",
  "time_zone",
  "mfa_enabled",
  "status",
  "deleted_at",
  "version",
];
/** ADR-0004, ADR-0021: secrets, hashes and security counters of `platform.accounts`, never granted. */
const NEVER_GRANTED_ACCOUNT_COLUMNS = [
  "password_hash",
  "mfa_secret_ciphertext",
  "encryption_key_id",
  "failed_login_count",
  "locked_until",
  "is_platform_admin",
];
/**
 * Velexis's supply rules (platform migration 0010, PBE-089) that velexis_ota_app may read in full: granted by
 * R__ota_read_access.sql with their only reader (PBE-088; the lead's ruling S16, accepted with the owner's go for wave
 * 78), never supply_rule_versions.
 */
const OTA_READABLE_RULE_TABLES = ["supply_rules", "supply_rule_sources", "supply_rule_tenants"];
/** Platform tables the OTA backend must not read (X-012 AC4). */
const OTA_DENIED_TABLES = [
  "subscriptions",
  "invoices",
  "account_sessions",
  "provisioning_jobs",
  "platform_audit_log",
  "supply_rule_versions",
];

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** One statement on one line, single spaces: the way the assertions below spell them. */
const normalise = (statement: string): string =>
  statement.replace(/\s+/g, " ").replace(/\(\s/g, "(").replace(/\s\)/g, ")").trim();

/** The `platform.<table>` names created by platform.sql, in file order. */
function platformTables(ddl: string): string[] {
  return [...ddl.matchAll(/^CREATE TABLE platform\.([a-z_]+) \(/gm)].map((match) => match[1] ?? "");
}

/** The column names of `platform.<table>` in platform.sql: the two-space indented lines of its body. */
function platformColumns(ddl: string, table: string): string[] {
  const start = ddl.indexOf(`CREATE TABLE platform.${table} (\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = ddl.slice(start, ddl.indexOf("\n);", start));
  return [...body.matchAll(/^ {2}([a-z][a-z0-9_]*) /gm)].map((match) => match[1] ?? "");
}

async function repeatableFile(): Promise<MigrationFile> {
  const files = await readMigrationFiles(resolve(REPO, "platform/backend/migrations/platform"), "platform");
  const file = files.repeatable.find((candidate) => candidate.id === "R__ota_read_access");
  expect(file).toBeDefined();
  return file as MigrationFile;
}

describe("the baseline migrations", () => {
  for (const { set, dir, source } of SETS) {
    it(`${dir}/0001_baseline.sql has the SHA-256 of docs/velexis-sdk/db/${source} [X-012 AC1]`, async () => {
      const baseline = await readFile(resolve(REPO, dir, "0001_baseline.sql"));
      const reference = await readFile(resolve(REFERENCE_DDL, source));
      expect(sha256(baseline)).toBe(sha256(reference));
      expect(baseline.equals(reference)).toBe(true);
    });

    it(`the runner reads ${dir}: the baseline, phase expand, with the checksum of ${source} [X-012 AC1]`, async () => {
      const files = await readMigrationFiles(resolve(REPO, dir), set);
      expect(files.exists).toBe(true);
      // The baseline comes first; the platform set continues with the MVP deltas of 0002 (PBE-002), the tenant set
      // with its own (OBE-008).
      expect(files.numbered.map((file) => [file.id, file.kind, file.phase, file.noTransaction])).toEqual([
        ["0001_baseline", "numbered", "expand", false],
        ...(set === "platform"
          ? [
              ["0002_add_mvp_platform_deltas", "numbered", "expand", false],
              // The attempts of a tenant's Stripe Customer creation (FIX-W29-PLATFORM).
              ["0003_add_billing_customer_attempts", "numbered", "expand", false],
              // The price warnings of a plan's last comparison with Stripe, a column of plans (FIX-W42-PLATFORM).
              ["0004_add_plan_price_warnings", "numbered", "expand", false],
              // The supplier registry and the supply sources of the connections and Velexis Amadeus accounts (PBE-078).
              ["0005_add_supplier_registry", "numbered", "expand", false],
              // Velexis's supplier accounts and their wallet readings (PBE-079).
              ["0006_add_supplier_accounts", "numbered", "expand", false],
              // The reconciliation tables: staff roles, supply ledger, supply cases and their events (PBE-090).
              ["0007_add_reconciliation_tables", "numbered", "expand", false],
              // The guards of the supply registry and the fill of the rows written since 0005 (PBE-080).
              ["0008_guard_supply_sources", "numbered", "expand", false],
              // An OTA's daily limit of tickets paid from Velexis's wallet, a column of tenants (PBE-082).
              ["0009_add_tenant_supply_daily_limit", "numbered", "expand", false],
              // Velexis's supply rules: the rules table, its versions, sources and OTAs (PBE-089).
              ["0010_add_supply_rules", "numbered", "expand", false],
            ]
          : []),
        ...(set === "tenant"
          ? [
              ["0002_add_mvp_tenant_deltas", "numbered", "expand", false],
              // The booking sync's claim column and last changes (FIX-W27-SYNC).
              ["0003_add_booking_sync_claim", "numbered", "expand", false],
              // The card fee's lines with their refundable flag (FIX-W28-CANCEL).
              ["0004_add_payment_card_fee_lines", "numbered", "expand", false],
              // The cancellation's claim column and the calling-code CHECKs of one to three digits (FIX-W31-OTA).
              ["0005_add_cancellation_claim_tighten_calling_codes", "numbered", "contract", false],
              // The source columns of offers and priced offers and the table flight_search_sources (OBE-113); 0006 is
              // reserved for OBE-105.
              ["0007_add_offer_source_columns", "numbered", "expand", false],
              // The staff_actions actor platform_staff of the support interface (OBE-196). 0006 is reserved for OBE-105
              // and 0007 is OBE-113's; the runner orders the files by number and needs no unbroken sequence.
              ["0008_allow_platform_staff_actor", "numbered", "expand", false],
              // The source columns of bookings (OBE-125): supplier, supply id and the supplier's order reference.
              ["0009_add_booking_source_columns", "numbered", "expand", false],
              // The supplier fence of bookings (OBE-145): the CHECK bookings_supplier_fence_ck, added NOT VALID and then
              // validated.
              ["0010_add_booking_supplier_fence", "numbered", "expand", false],
              // The table booking_supplier_orders (OBE-168): one row per supplier order of a booking whose source is
              // paid from a supplier balance.
              ["0011_add_booking_supplier_orders", "numbered", "expand", false],
              // The supply id of each supplier call (OBE-149): supplier_requests.supply_id, the console's supplier log
              // listing the OTA's own sources.
              ["0012_add_supplier_request_supply_id", "numbered", "expand", false],
              // supplier_requests opened to PKFare (OBE-159): the provider CHECK gains pkfare, the Amadeus columns become
              // nullable behind a CHECK for Amadeus rows, and supplier_operation names the supplier's own operation.
              ["0013_allow_pkfare_supplier_requests", "numbered", "expand", false],
              // flight_offers.source takes the content types LCC and OTHER (OBE-153): its CHECK replaced, added NOT VALID
              // and then validated.
              ["0014_allow_offer_content_types", "numbered", "expand", false],
              // priced_offers.supplier_valid_until and consumed_at (OBE-162): until when a supplier's price reference
              // holds and when it was used, two nullable columns.
              ["0015_add_priced_offer_reference_columns", "numbered", "expand", false],
              // priced_offers.expected_debit_amount, expected_debit_currency and supplier_fee_amount (OBE-165): the
              // expected debit of a source paid from a supplier balance, its currency and the fee, three nullable columns.
              ["0016_add_priced_offer_expected_debit", "numbered", "expand", false],
              // flight_offers.price_adjustment, priced_offers.price_adjustment and price_rule_versions (OBE-192): the
              // adjustment of Velexis's price rules as its own amount and the rules a priced offer pins, three nullable
              // columns.
              ["0017_add_offer_price_adjustment", "numbered", "expand", false],
            ]
          : []),
      ]);
      expect(files.numbered[0]?.checksum).toBe(sha256(await readFile(resolve(REFERENCE_DDL, source))));
      expect(files.repeatable.map((file) => [file.id, file.phase])).toEqual(
        set === "platform" ? [["R__ota_read_access", "repeatable"]] : [],
      );
    });
  }

  it("is what pnpm db:migrate applies: the platform set, then the reference set [X-012 AC6]", async () => {
    const root = JSON.parse(await readFile(resolve(REPO, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(root.scripts["db:migrate"]).toBe("pnpm --filter @velexis/db run migrate");

    const pkg = JSON.parse(await readFile(resolve(PACKAGE_DIR, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const commands = (pkg.scripts["migrate"] ?? "").split("&&").map((command) => command.trim().split(/\s+/));
    expect(commands.map((argv) => argv.slice(0, 4))).toEqual([
      ["node", "dist/cli/migrate.js", "platform", "--dir"],
      ["node", "dist/cli/migrate.js", "reference", "--dir"],
    ]);
    // migrate.js refuses a missing folder (KI-035, which revised ADR-0021's empty set); the paths must still be these.
    const dirs = commands.map((argv) => resolve(PACKAGE_DIR, argv[4] ?? ""));
    expect(dirs).toEqual([
      resolve(REPO, "platform/backend/migrations/platform"),
      resolve(REPO, "platform/backend/migrations/reference"),
    ]);
    for (const dir of dirs) {
      expect((await stat(dir)).isDirectory()).toBe(true);
    }
  });
});

describe("R__ota_read_access.sql", () => {
  it("grants SELECT on exactly the eight platform tables of ADR-0004, the listed accounts columns and the three rule tables of PBE-088 [X-012 AC2] [PBE-088 AC1]", async () => {
    const file = await repeatableFile();
    expect(file.description).toBe(
      "OTA backend read access: SELECT for velexis_ota_app on the baseline platform tables it needs.",
    );
    // PBE-088 adds the third statement by design (ruling T): the read of Velexis's supply rules merges with its grant.
    expect(splitSqlStatements(file.sql).map(normalise)).toEqual([
      `GRANT SELECT ON ${OTA_READABLE_TABLES.map((table) => `platform.${table}`).join(", ")} TO velexis_ota_app`,
      `GRANT SELECT (${OTA_READABLE_ACCOUNT_COLUMNS.join(", ")}) ON platform.accounts TO velexis_ota_app`,
      `GRANT SELECT ON ${OTA_READABLE_RULE_TABLES.map((table) => `platform.${table}`).join(", ")} TO velexis_ota_app`,
    ]);

    // The rule tables exist in the numbered file that adds them, so the grant applies after it on every database.
    const rules = await readFile(
      resolve(REPO, "platform/backend/migrations/platform/0010_add_supply_rules.sql"),
      "utf8",
    );
    expect(platformTables(rules)).toEqual([
      "supply_rules",
      "supply_rule_versions",
      "supply_rule_sources",
      "supply_rule_tenants",
    ]);

    // Every name exists in the baseline, so the grants apply and a typo cannot pass unnoticed.
    const ddl = await readFile(resolve(REFERENCE_DDL, "platform.sql"), "utf8");
    const tables = platformTables(ddl);
    expect(tables).toHaveLength(16);
    expect(tables).toEqual(expect.arrayContaining([...OTA_READABLE_TABLES, "accounts"]));
    expect(platformColumns(ddl, "accounts")).toEqual(expect.arrayContaining(OTA_READABLE_ACCOUNT_COLUMNS));
  });

  it("never grants the secrets, hashes or security counters of platform.accounts [X-012 AC3]", async () => {
    const file = await repeatableFile();
    const ddl = await readFile(resolve(REFERENCE_DDL, "platform.sql"), "utf8");
    const accountColumns = platformColumns(ddl, "accounts");
    // The denied columns are real columns of the baseline: the integration test selects each of them.
    expect(accountColumns).toEqual(expect.arrayContaining(NEVER_GRANTED_ACCOUNT_COLUMNS));
    expect(
      OTA_READABLE_ACCOUNT_COLUMNS.filter((column) => NEVER_GRANTED_ACCOUNT_COLUMNS.includes(column)),
    ).toEqual([]);

    const statements = splitSqlStatements(file.sql).map(normalise);
    for (const statement of statements) {
      for (const column of NEVER_GRANTED_ACCOUNT_COLUMNS) {
        expect(statement).not.toMatch(new RegExp(`\\b${column}\\b`));
      }
    }
    // accounts is granted column by column only: a table-level SELECT would cover every column.
    const onAccounts = statements.filter((statement) => /\bplatform\.accounts\b/.test(statement));
    expect(onAccounts).toEqual([
      expect.stringMatching(/^GRANT SELECT \([a-z_, ]+\) ON platform\.accounts TO /),
    ]);
  });

  it("grants nothing but SELECT, nothing on the other platform tables, and nothing to another role [X-012 AC4]", async () => {
    const statements = splitSqlStatements((await repeatableFile()).sql).map(normalise);
    for (const statement of statements) {
      expect(statement).toMatch(/^GRANT SELECT\b/);
      expect(statement).toMatch(/ TO velexis_ota_app$/);
      expect(statement).not.toMatch(/\bALL\b|\bWITH GRANT OPTION\b|\bPUBLIC\b/i);
    }
    const named = statements.flatMap((statement) =>
      [...statement.matchAll(/\bplatform\.([a-z_]+)/g)].map((match) => match[1]),
    );
    expect(new Set(named)).toEqual(
      new Set([...OTA_READABLE_TABLES, "accounts", ...OTA_READABLE_RULE_TABLES]),
    );
    for (const table of OTA_DENIED_TABLES) {
      expect(named).not.toContain(table);
    }
  });
});
