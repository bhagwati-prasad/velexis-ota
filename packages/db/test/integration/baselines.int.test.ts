// The baseline migrations and the OTA read grants on PostgreSQL 16 (X-012; ADR-0004 Database roles, ADR-0005
// Baselines, ADR-0021).
//
// One fresh database `velexis_dbtest_<random>` for this file, created as TEST_DATABASE_ADMIN_URL and bootstrapped
// like deploy/postgres/bootstrap.sql: its database section needs psql variables and superuser rights, so it is
// mirrored below; the statements after `\connect :db_name` (base schemas, USAGE, default privileges) are read
// from bootstrap.sql itself and run as velexis_migrator. Then, in beforeAll:
//   - the platform and reference sets are applied as `pnpm db:migrate` applies them: the commands of the
//     `migrate` script of packages/db/package.json, through runMigrateCli, as velexis_migrator. The platform folder
//     also holds 0002_add_mvp_platform_deltas.sql (PBE-002), so its 11 tables and its two OTA grants
//     (amadeus_accounts, amadeus_offices) are expected next to the baseline's, and
//     0003_add_billing_customer_attempts.sql (FIX-W29-PLATFORM), one table the OTA role may not read,
//     0004_add_plan_price_warnings.sql (FIX-W42-PLATFORM), one column of plans and no table, and
//     0005_add_supplier_registry.sql (PBE-078), the four tables of the supply registry, of which the OTA role may
//     read listed columns of three and nothing of suppliers, and 0006_add_supplier_accounts.sql (PBE-079), Velexis's
//     supplier accounts, of which the OTA role may read listed columns (the wallet's currency included, never the
//     floor or the warning level), and their wallet readings, of which it may read nothing, and
//     0007_add_reconciliation_tables.sql (PBE-090), the four reconciliation tables, of which the OTA role may read and
//     write nothing and on whose case events the platform role may only read and insert, and
//     0008_guard_supply_sources.sql (PBE-080), the guards of the supply registry and no table, after which the platform
//     role may only read and insert supply ids and set their retired_at, and
//     0009_add_tenant_supply_daily_limit.sql (PBE-082), one column of
//     tenants and no table, which the OTA role reads under its table-level SELECT on tenants (no grant is added), and
//     0010_add_supply_rules.sql (PBE-089), Velexis's supply rules in four tables, of which the OTA role may read
//     three since PBE-088 (R__ota_read_access.sql grants them with their only reader) and write none, and the
//     platform role may not delete a rule or change a version;
//   - the tenant set is applied to tenant_alpha through the runner library (readMigrationFiles, recordMigration)
//     in one provisioning transaction as velexis_provisioner (db README §3; migrateTenantSchema of X-013 replaces
//     this helper). The tenant folder also holds 0002_add_mvp_tenant_deltas.sql (OBE-008), so its 2 tables are
//     expected next to the baseline's;
//   - velexis_platform_app adds a plan, an account, a tenant, a supply source with a stop and its supply id, a
//     Velexis supplier account on that source with its wallet's currency, floor and warning level, and one reading;
//     and the account's reconciliation role, a case and the case's opening event (a ledger row on the supply id is
//     written only inside the platform role's rolled-back transactions, as the registry tests delete that id).
// The tests compare the privileges of velexis_ota_app and velexis_platform_app with ADR-0004 in the catalog and
// with real queries, logged in as those roles with the development DSNs of ota/backend/.env.example and
// platform/backend/.env.example (dummy values that deploy/scripts/dev-setup.sh and the CI bootstrap set).
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { defineConfig, env, loadDevEnvFiles } from "@velexis/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrateCli } from "../../src/cli/migrate.js";
import {
  MIGRATION_LOCK_TIMEOUT,
  MIGRATION_STATEMENT_TIMEOUT,
  readMigrationFiles,
  recordMigration,
  splitSqlStatements,
  type MigrationFileEvent,
} from "../../src/migrate/index.js";
import { assertTenantSchema } from "../../src/tenant-schema.js";

const PACKAGE_DIR = resolve(__dirname, "..", "..");
const REPO = resolve(PACKAGE_DIR, "..", "..");
const REFERENCE_DDL = join(REPO, "docs", "velexis-sdk", "db");
const TENANT_DIR = join(REPO, "ota", "backend", "migrations", "tenant");
const TENANT = "tenant_alpha";

/** ADR-0004: the platform tables velexis_ota_app may read in full. */
const OTA_READABLE_TABLES = [
  "api_key_tenant_grants",
  "api_keys",
  "payment_provider_connections",
  "plans",
  "supplier_connections",
  "tenant_domains",
  "tenant_memberships",
  "tenants",
];
/**
 * What migration 0002 (PBE-002) changes here: the tables it creates (platform/docs/data-model.md §3), the two of them
 * it grants to velexis_ota_app itself (the rest of ADR-0004's list, "the shared Amadeus account tables of ADR-0012";
 * data-model.md §4.8), and the append-only audit log.
 */
const MIGRATION_0002 = {
  file: "0002_add_mvp_platform_deltas.sql",
  tables: [
    "account_recovery_codes",
    "account_tokens",
    "amadeus_accounts",
    "amadeus_offices",
    "billing_customers",
    "credential_submissions",
    "email_outbox",
    "settlement_lines",
    "settlements",
    "stripe_events",
    "tenant_payout_accounts",
  ],
  otaReadableTables: ["amadeus_accounts", "amadeus_offices"],
  /** Tables on which 0002 revokes UPDATE, DELETE and TRUNCATE from velexis_platform_app (data-model.md §4.7). */
  appendOnlyTables: ["platform_audit_log"],
};
/** Platform migration 0003 (FIX-W29-PLATFORM): one table, not granted to velexis_ota_app. */
const MIGRATION_0003 = {
  file: "0003_add_billing_customer_attempts.sql",
  tables: ["billing_customer_attempts"],
};
/** Platform migration 0004 (FIX-W42-PLATFORM): one column of `plans` (`price_warnings`), no table. */
const MIGRATION_0004 = {
  file: "0004_add_plan_price_warnings.sql",
};
/**
 * Platform migration 0009 (PBE-082): one column of `tenants` (`supply_daily_limit_minor`, an OTA's daily limit of
 * tickets paid from Velexis's wallet, 0 by default), no table and no grant: the OTA role's table-level SELECT on
 * `tenants` (R__ota_read_access.sql) covers it, as OBE-177 reads it with the cached tenant row.
 */
const MIGRATION_0009 = {
  file: "0009_add_tenant_supply_daily_limit.sql",
  column: "supply_daily_limit_minor",
};
/**
 * Platform migration 0005 (PBE-078): the four tables of the supply registry (platform/docs/data-model.md §4.11). The
 * OTA role reads, column by column, what the OTA backend's resolver needs (OBE-146), in table order, and nothing else
 * of them: not who set a stop, when or why, no row version or time, and nothing of `suppliers`. The two columns 0005
 * adds to supplier_connections and the one it adds to amadeus_accounts fall under the table-level SELECT of those
 * tables (R__ota_read_access.sql and 0002).
 */
const MIGRATION_0005 = {
  file: "0005_add_supplier_registry.sql",
  tables: ["supplier_environments", "suppliers", "supply_source_ids", "supply_sources"],
  otaReadableColumns: {
    supplier_environments: ["supplier_id", "environment", "sales_enabled"],
    supply_source_ids: ["supply_id", "supply_source_id", "retired_at"],
    supply_sources: ["id", "supplier_id", "environment", "credential_source", "tenant_id", "sales_stop"],
  } as Record<string, string[]>,
  otaDeniedColumns: {
    supplier_environments: ["version", "created_at", "updated_at"],
    supply_source_ids: ["issued_at"],
    supply_sources: [
      "sales_stop_at",
      "sales_stop_reason",
      "sales_stop_by_account_id",
      "version",
      "created_at",
      "updated_at",
    ],
  } as Record<string, string[]>,
  otaDeniedTables: ["suppliers"],
};
/**
 * Platform migration 0006 (PBE-079): Velexis's supplier accounts and their wallet readings (platform/docs/data-model.md
 * §4.12). The OTA role reads, column by column as on accounts, what an adapter needs to sign a request, which account
 * serves a source, its status and the wallet's currency (OBE-146, OBE-165, OBE-177), in table order; never the floor,
 * the warning level or a verification's details, and nothing of the readings (a balance).
 */
const MIGRATION_0006 = {
  file: "0006_add_supplier_accounts.sql",
  tables: ["supplier_accounts", "supplier_wallet_readings"],
  otaReadableColumns: {
    supplier_accounts: [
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
    ],
  } as Record<string, string[]>,
  otaDeniedColumns: {
    supplier_accounts: [
      "credential_source",
      "last_verified_at",
      "last_error",
      "wallet_floor",
      "wallet_warning_level",
      "version",
      "created_at",
      "updated_at",
    ],
    supplier_wallet_readings: [
      "id",
      "supplier_account_id",
      "read_at",
      "outcome",
      "balance",
      "currency",
      "created_at",
    ],
  } as Record<string, string[]>,
  otaDeniedTables: ["supplier_wallet_readings"],
};
/**
 * Platform migration 0007 (PBE-090): the reconciliation role's grants, the supply ledger, the supply cases and their
 * events (platform/docs/data-model.md §4.13). The OTA role gets nothing of them (R__ota_read_access.sql does not
 * change), and the case events are append-only for the platform role too, as the audit log is (0002).
 */
const MIGRATION_0007 = {
  file: "0007_add_reconciliation_tables.sql",
  tables: ["platform_staff_roles", "supply_case_events", "supply_cases", "supply_ledger"],
  /** Tables on which 0007 revokes UPDATE, DELETE and TRUNCATE from velexis_platform_app (data-model.md §4.13). */
  appendOnlyTables: ["supply_case_events"],
};
/**
 * Platform migration 0008 (PBE-080): the guards of the supply registry, no table. The id history is append-only for the
 * platform role: 0008 revokes UPDATE, DELETE and TRUNCATE on these tables and grants back the UPDATE of `retired_at`.
 */
const MIGRATION_0008 = {
  file: "0008_guard_supply_sources.sql",
  historyTables: ["supply_source_ids"],
  /** The one column the platform role may still update on a history table. */
  historyUpdatableColumn: "retired_at",
};
/**
 * Platform migration 0010 (PBE-089): Velexis's supply rules (data-model.md §4.15). The platform role may not delete or
 * truncate a rule, and may only read and insert the three tables of the versions. The OTA role reads the three tables
 * that the OTA backend's read of the rules needs, granted by R__ota_read_access.sql with that reader (PBE-088), and
 * nothing of supply_rule_versions; it writes none.
 */
const MIGRATION_0010 = {
  file: "0010_add_supply_rules.sql",
  tables: ["supply_rule_sources", "supply_rule_tenants", "supply_rule_versions", "supply_rules"],
  appendOnlyTables: ["supply_rule_sources", "supply_rule_tenants", "supply_rule_versions"],
  noDeleteTables: ["supply_rules"],
  /** PBE-088: the tables velexis_ota_app may read in full (R__ota_read_access.sql). */
  otaReadableTables: ["supply_rule_sources", "supply_rule_tenants", "supply_rules"],
  /** PBE-088: the table velexis_ota_app may not read at all: who wrote each version, when and why. */
  otaDeniedTables: ["supply_rule_versions"],
};
/**
 * One Velexis supply rule, current at version 1, written in beforeAll as velexis_platform_app: for tenant alpha only, on
 * SOURCE (made-up id, conditions, effect and reason).
 */
const RULE = {
  id: "rul_01J9ZK3V5Q8X2M4N6P7R9S1TEK",
  conditions: '{"origins": ["MAD"]}',
  effect: '{"exclude_source": {}}',
  reason: "Keep the source out of Madrid",
};
/** The rows of the four reconciliation tables velexis_platform_app writes in beforeAll (made-up ids and values). */
const RECONCILIATION = {
  roleId: "psr_01J9ZK3V5Q8X2M4N6P7R9S1T9E",
  ledgerId: "sld_01J9ZK3V5Q8X2M4N6P7R9S1TAF",
  caseId: "scs_01J9ZK3V5Q8X2M4N6P7R9S1TBG",
  eventId: "sce_01J9ZK3V5Q8X2M4N6P7R9S1TCH",
  bookingId: "bkg_01J9ZK3V5Q8X2M4N6P7R9S1TDJ",
  orderRef: "PKF-ORDER-0001",
};
/** The supply source and supply id velexis_platform_app writes in beforeAll: a Velexis PKFare source stopped by staff. */
const SOURCE = {
  id: "ssr_01J9ZK3V5Q8X2M4N6P7R9S1T5Z",
  supplyId: "sup_7KQ2M9XW3HT6PBNC",
  reason: "Paused for the pilot",
};
/**
 * Velexis's PKFare test account on SOURCE and one reading of its wallet, written in beforeAll. The ciphertexts are
 * placeholder bytes (no envelope, no secret); the partner and key ids are made up.
 */
const SUPPLIER_ACCOUNT = {
  id: "sac_01J9ZK3V5Q8X2M4N6P7R9S1T6A",
  host: "http://127.0.0.1:4910",
  partnerId: "partner-test-1",
  partnerKey: Buffer.from("placeholder partner key ciphertext", "utf8"),
  signatureKeyId: "key-id-test-1",
  signatureSecret: Buffer.from("placeholder signature secret ciphertext", "utf8"),
  kekId: "local:v1",
  walletCurrency: "USD",
  readingId: "swr_01J9ZK3V5Q8X2M4N6P7R9S1T7B",
};
/** What tenant migration 0002 (OBE-008, ota/docs/data-model-migration-0002.md) adds after the tenant baseline. */
const TENANT_MIGRATION_0002 = {
  id: "0002_add_mvp_tenant_deltas",
  file: "0002_add_mvp_tenant_deltas.sql",
  tables: ["storefront_assets", "storefront_pages"],
};
/** Tenant migration 0003 (FIX-W27-SYNC): two columns of `bookings`, no table. */
const TENANT_MIGRATION_0003 = {
  id: "0003_add_booking_sync_claim",
  file: "0003_add_booking_sync_claim.sql",
};
/** Tenant migration 0004 (FIX-W28-CANCEL): one column of `payments`, no table. */
const TENANT_MIGRATION_0004 = {
  id: "0004_add_payment_card_fee_lines",
  file: "0004_add_payment_card_fee_lines.sql",
};
/** Tenant migration 0005 (FIX-W31-OTA): one column of `bookings` and two CHECKs replaced, no table. */
const TENANT_MIGRATION_0005 = {
  id: "0005_add_cancellation_claim_tighten_calling_codes",
  file: "0005_add_cancellation_claim_tighten_calling_codes.sql",
};
/**
 * Tenant migration 0007 (OBE-113; 0006 is reserved for OBE-105): the source columns of `flight_offers` and
 * `priced_offers`, and the table `flight_search_sources`.
 */
const TENANT_MIGRATION_0007 = {
  id: "0007_add_offer_source_columns",
  file: "0007_add_offer_source_columns.sql",
  tables: ["flight_search_sources"],
};
/**
 * Tenant migration 0008 (OBE-196): the actor `platform_staff` of `staff_actions`, two CHECKs replaced, no table. 0006
 * is reserved for OBE-105 and 0007 is OBE-113's; the runner orders the files by number and needs no unbroken sequence.
 */
const TENANT_MIGRATION_0008 = {
  id: "0008_allow_platform_staff_actor",
  file: "0008_allow_platform_staff_actor.sql",
};
/** Tenant migration 0009 (OBE-125): the source columns of `bookings`, no table. */
const TENANT_MIGRATION_0009 = {
  id: "0009_add_booking_source_columns",
  file: "0009_add_booking_source_columns.sql",
};
/** Tenant migration 0010 (OBE-145): the CHECK `bookings_supplier_fence_ck` of `bookings`, no table. */
const TENANT_MIGRATION_0010 = {
  id: "0010_add_booking_supplier_fence",
  file: "0010_add_booking_supplier_fence.sql",
};
/** Tenant migration 0011 (OBE-168): the table `booking_supplier_orders`. */
const TENANT_MIGRATION_0011 = {
  id: "0011_add_booking_supplier_orders",
  file: "0011_add_booking_supplier_orders.sql",
  tables: ["booking_supplier_orders"],
};
/** Tenant migration 0012 (OBE-149): the column `supplier_requests.supply_id`, no table. */
const TENANT_MIGRATION_0012 = {
  id: "0012_add_supplier_request_supply_id",
  file: "0012_add_supplier_request_supply_id.sql",
};
/**
 * Tenant migration 0013 (OBE-159): `supplier_requests` opened to PKFare (the provider CHECK, the nullable Amadeus
 * columns behind their CHECK and the column `supplier_operation`), no table.
 */
const TENANT_MIGRATION_0013 = {
  id: "0013_allow_pkfare_supplier_requests",
  file: "0013_allow_pkfare_supplier_requests.sql",
};
/** Tenant migration 0014 (OBE-153): the CHECK of `flight_offers.source` takes `LCC` and `OTHER`, no table. */
const TENANT_MIGRATION_0014 = {
  id: "0014_allow_offer_content_types",
  file: "0014_allow_offer_content_types.sql",
};
/** Tenant migration 0015 (OBE-162): `priced_offers.supplier_valid_until` and `consumed_at`, no table. */
const TENANT_MIGRATION_0015 = {
  id: "0015_add_priced_offer_reference_columns",
  file: "0015_add_priced_offer_reference_columns.sql",
};
/** Tenant migration 0016 (OBE-165): the expected debit, its currency and the fee of `priced_offers`, no table. */
const TENANT_MIGRATION_0016 = {
  id: "0016_add_priced_offer_expected_debit",
  file: "0016_add_priced_offer_expected_debit.sql",
};
/**
 * Tenant migration 0017 (OBE-192): the adjustment of Velexis's price rules of `flight_offers` and `priced_offers` and
 * the pinned rules of `priced_offers`, no table.
 */
const TENANT_MIGRATION_0017 = {
  id: "0017_add_offer_price_adjustment",
  file: "0017_add_offer_price_adjustment.sql",
};
/** ADR-0004: the only platform.accounts columns velexis_ota_app may read, in table order. */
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
/** ADR-0004, ADR-0021: secrets, hashes and security counters of platform.accounts, never granted. */
const NEVER_GRANTED_ACCOUNT_COLUMNS = [
  "password_hash",
  "mfa_secret_ciphertext",
  "encryption_key_id",
  "failed_login_count",
  "locked_until",
  "is_platform_admin",
];
/** Platform tables the OTA backend must not read (X-012 AC4). */
const OTA_DENIED_TABLES = [
  "subscriptions",
  "invoices",
  "account_sessions",
  "provisioning_jobs",
  "platform_audit_log",
];
/** Every table privilege PostgreSQL knows. */
const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

const ACCOUNT = {
  id: "acc_01J9ZK3V5Q8X2M4N6P7R9S1T2W",
  email: "owner@example.com",
  full_name: "Ada Owner",
};

function testUrls(): { admin: string; migrator: string } {
  loadDevEnvFiles({ appDir: PACKAGE_DIR });
  const postgres = { protocols: ["postgres:", "postgresql:"] };
  const config = defineConfig({
    TEST_DATABASE_ADMIN_URL: env.url(postgres),
    DATABASE_MIGRATOR_URL: env.url(postgres),
  });
  return { admin: config.TEST_DATABASE_ADMIN_URL, migrator: config.DATABASE_MIGRATOR_URL };
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * The DSN of an app role on `database`: user and development password from `<component>/backend/.env.example`
 * (DATABASE_URL), host and port from TEST_DATABASE_ADMIN_URL. Never printed.
 */
async function appRoleUrl(
  component: "platform" | "ota",
  role: string,
  admin: string,
  database: string,
): Promise<string> {
  const example = await readFile(join(REPO, component, "backend", ".env.example"), "utf8");
  const value = /^DATABASE_URL=(\S+)$/m.exec(example)?.[1];
  if (value === undefined) {
    throw new Error(`${component}/backend/.env.example has no DATABASE_URL line`);
  }
  const dsn = new URL(value);
  if (dsn.username !== role) {
    throw new Error(`${component}/backend/.env.example: DATABASE_URL is not the role ${role}`);
  }
  const url = new URL(withDatabase(admin, database));
  url.username = dsn.username;
  url.password = dsn.password;
  return url.toString();
}

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url, application_name: "velexis-db-int-test" });
  await client.connect();
  return client;
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const sha256 = async (path: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

/** The statements of bootstrap.sql that run inside the database (after `\connect :db_name`). */
async function bootstrapDatabaseStatements(): Promise<string[]> {
  const script = await readFile(join(REPO, "deploy", "postgres", "bootstrap.sql"), "utf8");
  const connect = /^\\connect :db_name[ \t]*$/m.exec(script);
  if (connect === null) {
    throw new Error("deploy/postgres/bootstrap.sql has no \\connect :db_name line");
  }
  const rest = script.slice(connect.index + connect[0].length);
  // Plain SQL only: a psql meta-command or variable would need psql, and this test would no longer mirror it.
  if (/^\s*\\/m.test(rest) || /:'?[a-z_]+'?/i.test(rest.replace(/--.*$/gm, "").replace(/::/g, ""))) {
    throw new Error("bootstrap.sql after \\connect is no longer plain SQL; update baselines.int.test.ts");
  }
  return splitSqlStatements(rest);
}

/**
 * Applies the tenant set to the new schema `tenant` in one transaction, the way provisioning does it (db README
 * §3, ADR-0021): as velexis_provisioner, schema and files together, then the grants of velexis_ota_app.
 */
async function provisionTenantSchema(migratorUrl: string, tenant: string): Promise<void> {
  assertTenantSchema(tenant);
  const identifier = pg.escapeIdentifier(tenant);
  const files = await readMigrationFiles(TENANT_DIR, "tenant");
  await withClient(migratorUrl, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`);
      await client.query(`SET LOCAL statement_timeout = '${MIGRATION_STATEMENT_TIMEOUT}'`);
      await client.query("SET LOCAL ROLE velexis_provisioner");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1::text))", [tenant]);
      await client.query(`CREATE SCHEMA ${identifier} AUTHORIZATION velexis_provisioner`);
      await client.query("SELECT set_config('search_path', $1, true)", [`${tenant}, reference`]);
      for (const file of files.numbered) {
        if (file.noTransaction) {
          throw new Error(`${file.file}: no-transaction tenant files need migrateTenantSchema (X-013)`);
        }
        const start = performance.now();
        await client.query(file.sql);
        await recordMigration(client, tenant, file, Math.round(performance.now() - start));
      }
      await client.query(`GRANT USAGE ON SCHEMA ${identifier} TO velexis_ota_app`);
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${identifier} TO velexis_ota_app`,
      );
      await client.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE velexis_provisioner IN SCHEMA ${identifier} ` +
          "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO velexis_ota_app",
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

interface CliRun {
  readonly argv: readonly string[];
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly events: MigrationFileEvent[];
}

/**
 * `pnpm db:migrate`: the `&&`-joined `node dist/cli/migrate.js …` commands of the `migrate` script, run in
 * packages/db (so the relative --dir paths resolve as in the script) with DATABASE_MIGRATOR_URL on `url`.
 */
async function dbMigrate(url: string): Promise<CliRun[]> {
  const pkg = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const runs: CliRun[] = [];
  for (const command of (pkg.scripts["migrate"] ?? "").split("&&")) {
    const [node, script, ...argv] = command.trim().split(/\s+/);
    if (node !== "node" || script !== "dist/cli/migrate.js") {
      throw new Error(`unexpected command in the migrate script: ${command.trim()}`);
    }
    let stdout = "";
    let stderr = "";
    const code = await runMigrateCli(argv, {
      stdout: { write: (chunk: string) => (stdout += chunk) },
      stderr: { write: (chunk: string) => (stderr += chunk) },
      env: { APP_ENV: "test", DATABASE_MIGRATOR_URL: url },
      cwd: PACKAGE_DIR,
    });
    const events = stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as MigrationFileEvent);
    runs.push({ argv, code, stdout, stderr, events });
    if (code !== 0) {
      break;
    }
  }
  return runs;
}

let databaseName = "";
let adminUrl = "";
let migratorUrl = "";
let dropDatabase: (() => Promise<void>) | undefined;
/** velexis_test_admin (member of velexis_migrator) on the fresh database: catalog queries. */
let admin: pg.Client | undefined;
/** velexis_ota_app (role default search_path = pg_catalog). */
let ota: pg.Client | undefined;
/** velexis_platform_app. */
let platformApp: pg.Client | undefined;
/** The first `pnpm db:migrate` on the fresh database. */
let firstMigrate: CliRun[] = [];

const clients = () => {
  if (admin === undefined || ota === undefined || platformApp === undefined) {
    throw new Error("beforeAll did not finish");
  }
  return { admin, ota, platformApp };
};

beforeAll(async () => {
  const urls = testUrls();
  databaseName = `velexis_dbtest_${randomBytes(6).toString("hex")}`;
  const database = pg.escapeIdentifier(databaseName);
  // The database section of bootstrap.sql (psql variables there): owner, encoding and database grants.
  await withClient(urls.admin, async (client) => {
    await client.query(
      `CREATE DATABASE ${database} OWNER velexis_migrator ENCODING 'UTF8' ` +
        `LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0`,
    );
  });
  dropDatabase = () =>
    withClient(
      urls.admin,
      async (client) => void (await client.query(`DROP DATABASE IF EXISTS ${database}`)),
    );
  await withClient(urls.admin, async (client) => {
    await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
    await client.query(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${database} TO velexis_platform_app, velexis_ota_app`,
    );
    await client.query(`GRANT CONNECT, TEMPORARY, CREATE ON DATABASE ${database} TO velexis_provisioner`);
    await client.query(`GRANT ALL ON DATABASE ${database} TO velexis_migrator`);
  });
  adminUrl = withDatabase(urls.admin, databaseName);
  migratorUrl = withDatabase(urls.migrator, databaseName);

  // The rest of bootstrap.sql, statement by statement, as the migrator that owns the database.
  const statements = await bootstrapDatabaseStatements();
  await withClient(adminUrl, async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE velexis_migrator");
    for (const statement of statements) {
      await client.query(statement);
    }
    await client.query("COMMIT");
  });

  firstMigrate = await dbMigrate(migratorUrl);
  if (firstMigrate.some((run) => run.code !== 0)) {
    throw new Error(`pnpm db:migrate failed: ${firstMigrate.map((run) => run.stderr).join("")}`);
  }
  await provisionTenantSchema(migratorUrl, TENANT);

  admin = await connect(adminUrl);
  ota = await connect(await appRoleUrl("ota", "velexis_ota_app", urls.admin, databaseName));
  platformApp = await connect(await appRoleUrl("platform", "velexis_platform_app", urls.admin, databaseName));

  await platformApp.query("INSERT INTO platform.plans (code, name) VALUES ('starter', 'Starter')");
  await platformApp.query(
    "INSERT INTO platform.accounts (id, email, full_name, status, email_verified_at) " +
      "VALUES ($1, $2, $3, 'active', now())",
    [ACCOUNT.id, ACCOUNT.email, ACCOUNT.full_name],
  );
  await platformApp.query(
    "INSERT INTO platform.tenants (id, key, name, plan_code) VALUES ('ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X', 'alpha', 'Alpha Travel', 'starter')",
  );
  await platformApp.query(
    "INSERT INTO platform.supply_sources (id, supplier_id, environment, credential_source, sales_stop, " +
      "sales_stop_at, sales_stop_reason, sales_stop_by_account_id) " +
      "VALUES ($1, 'pkfare', 'test', 'velexis', 'staff', now(), $2, $3)",
    [SOURCE.id, SOURCE.reason, ACCOUNT.id],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) VALUES ($1, $2)",
    [SOURCE.supplyId, SOURCE.id],
  );
  await platformApp.query(
    "INSERT INTO platform.supplier_accounts (id, supplier_id, environment, host, partner_id, partner_key_ciphertext, " +
      "signature_key_id, signature_secret_ciphertext, encryption_key_id, status, last_verified_at, last_error, " +
      "wallet_currency, wallet_floor, wallet_warning_level, supply_source_id) " +
      "VALUES ($1, 'pkfare', 'test', $2, $3, $4, $5, $6, $7, 'active', now(), 'HTTP 503 on an earlier read', $8, " +
      "500.00, 2000.00, $9)",
    [
      SUPPLIER_ACCOUNT.id,
      SUPPLIER_ACCOUNT.host,
      SUPPLIER_ACCOUNT.partnerId,
      SUPPLIER_ACCOUNT.partnerKey,
      SUPPLIER_ACCOUNT.signatureKeyId,
      SUPPLIER_ACCOUNT.signatureSecret,
      SUPPLIER_ACCOUNT.kekId,
      SUPPLIER_ACCOUNT.walletCurrency,
      SOURCE.id,
    ],
  );
  await platformApp.query(
    "INSERT INTO platform.supplier_wallet_readings (id, supplier_account_id, read_at, outcome, balance, currency) " +
      "VALUES ($1, $2, now(), 'balance', 1234.56, $3)",
    [SUPPLIER_ACCOUNT.readingId, SUPPLIER_ACCOUNT.id, SUPPLIER_ACCOUNT.walletCurrency],
  );
  await platformApp.query(
    "INSERT INTO platform.platform_staff_roles (id, account_id, role, granted_by_account_id, grant_reason) " +
      "VALUES ($1, $2, 'reconciliation', $2, 'Works the PKFare cases')",
    [RECONCILIATION.roleId, ACCOUNT.id],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_cases (id, tenant_id, environment, booking_id, kind, opened_at) " +
      "VALUES ($1, 'ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X', 'test', $2, 'paid_not_ticketed', now())",
    [RECONCILIATION.caseId, RECONCILIATION.bookingId],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_case_events (id, supply_case_id, step, actor_type, occurred_at) " +
      "VALUES ($1, $2, 'opened', 'ota', now())",
    [RECONCILIATION.eventId, RECONCILIATION.caseId],
  );
  // A supply rule as the platform admin's service writes it (PBE-089): the rule, its version, its source and its OTA.
  await platformApp.query(
    "INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority, " +
      "all_tenants, updated_by_account_id) VALUES ($1, 'test', 'on', 1, 'pre-action', $2, $3, 100, false, $4)",
    [RULE.id, RULE.conditions, RULE.effect, ACCOUNT.id],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority, " +
      "all_tenants, changed_by_account_id, reason) VALUES ($1, 1, 'pre-action', $2, $3, 100, false, $4, $5)",
    [RULE.id, RULE.conditions, RULE.effect, ACCOUNT.id, RULE.reason],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id) " +
      "VALUES ($1, 1, 'condition', $2)",
    [RULE.id, SOURCE.id],
  );
  await platformApp.query(
    "INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id) " +
      "VALUES ($1, 1, 'ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X')",
    [RULE.id],
  );
});

afterAll(async () => {
  const open = [admin, ota, platformApp].filter((client): client is pg.Client => client !== undefined);
  await Promise.all(open.map((client) => client.end().catch(() => undefined)));
  await dropDatabase?.();
});

/** Rows of a catalog query as velexis_test_admin. */
async function catalog<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<R[]> {
  return (await clients().admin.query<R>(text, values)).rows;
}

async function tablesOf(schema: string): Promise<string[]> {
  const rows = await catalog<{ table: string }>(
    "SELECT tablename AS table FROM pg_tables WHERE schemaname = $1 ORDER BY tablename",
    [schema],
  );
  return rows.map((row) => row.table);
}

/** The tables a DDL file creates, sorted (without the schema prefix). */
function createdTables(ddl: string): string[] {
  return [...ddl.matchAll(/^CREATE TABLE (?:[a-z]+\.)?([a-z_]+) \(/gm)].map((match) => match[1] ?? "").sort();
}

/** The tables a reference DDL file creates, sorted (without the schema prefix). */
async function ddlTables(file: string): Promise<string[]> {
  return createdTables(await readFile(join(REFERENCE_DDL, file), "utf8"));
}

const denied = (table: string) => ({ code: "42501", message: `permission denied for table ${table}` });

/**
 * The ledger row of RECONCILIATION, written by velexis_platform_app inside a transaction it rolls back: a committed
 * row would hold the supply id of SOURCE, which the registry tests delete in their own rolled-back transactions.
 */
async function insertLedgerRow(platformApp: pg.Client): Promise<void> {
  await platformApp.query(
    "INSERT INTO platform.supply_ledger (id, tenant_id, environment, booking_id, booking_reference, supply_id, " +
      "supplier_order_ref, status, cost_price, cost_price_currency, expected_debit, expected_debit_currency, " +
      "ordered_at, paid_at, last_sequence) " +
      "VALUES ($1, 'ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X', 'test', $2, 'VX7K2M', $3, $4, 'paid', 412.50, 'USD', " +
      "398.20, 'USD', now(), now(), 2)",
    [RECONCILIATION.ledgerId, RECONCILIATION.bookingId, SOURCE.supplyId, RECONCILIATION.orderRef],
  );
}

describe("the baselines and the OTA read grants on PostgreSQL", () => {
  it("applies the platform and reference baselines: 16 and 7 tables, each set with its ledger [X-012 AC1]", async () => {
    const platformTables = await ddlTables("platform.sql");
    const referenceTables = await ddlTables("reference.sql");
    expect(platformTables).toHaveLength(16);
    expect(referenceTables).toHaveLength(7);
    // The platform set continues with 0002 (PBE-002), which creates 11 more tables, 0003 (FIX-W29-PLATFORM), one, and
    // 0004 (FIX-W42-PLATFORM), none.
    const migrationTables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0002.file), "utf8"),
    );
    expect(migrationTables).toEqual(MIGRATION_0002.tables);
    const migration0003Tables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0003.file), "utf8"),
    );
    expect(migration0003Tables).toEqual(MIGRATION_0003.tables);
    expect(
      createdTables(
        await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0004.file), "utf8"),
      ),
    ).toEqual([]);
    // 0005 (PBE-078) creates the four tables of the supply registry.
    const migration0005Tables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0005.file), "utf8"),
    );
    expect(migration0005Tables).toEqual(MIGRATION_0005.tables);
    // 0006 (PBE-079) creates Velexis's supplier accounts and their wallet readings.
    const migration0006Tables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0006.file), "utf8"),
    );
    expect(migration0006Tables).toEqual(MIGRATION_0006.tables);
    // 0007 (PBE-090) creates the four reconciliation tables.
    const migration0007Tables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0007.file), "utf8"),
    );
    expect(migration0007Tables).toEqual(MIGRATION_0007.tables);
    // 0010 (PBE-089) creates the four tables of Velexis's supply rules.
    const migration0010Tables = createdTables(
      await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0010.file), "utf8"),
    );
    expect(migration0010Tables).toEqual(MIGRATION_0010.tables);
    // 0009 (PBE-082) adds a column of tenants and no table.
    expect(
      createdTables(
        await readFile(join(REPO, "platform/backend/migrations/platform", MIGRATION_0009.file), "utf8"),
      ),
    ).toEqual([]);
    expect(await tablesOf("platform")).toEqual(
      [
        ...platformTables,
        ...migrationTables,
        ...migration0003Tables,
        ...migration0005Tables,
        ...migration0006Tables,
        ...migration0007Tables,
        ...migration0010Tables,
        "schema_migrations",
      ].sort(),
    );
    expect(await tablesOf("reference")).toEqual([...referenceTables, "schema_migrations"].sort());

    for (const set of ["platform", "reference"] as const) {
      const ledger = await catalog<{ id: string; checksum: string; phase: string; status: string }>(
        `SELECT id, checksum, phase, status FROM ${set}.schema_migrations WHERE id = '0001_baseline'`,
      );
      expect(ledger).toEqual([
        {
          id: "0001_baseline",
          checksum: await sha256(join(REFERENCE_DDL, `${set}.sql`)),
          phase: "expand",
          status: "applied",
        },
      ]);
    }
    const [repeatable] = await catalog<{ checksum: string; phase: string }>(
      "SELECT checksum, phase FROM platform.schema_migrations WHERE id = 'R__ota_read_access'",
    );
    expect(repeatable).toEqual({
      checksum: await sha256(join(REPO, "platform/backend/migrations/platform/R__ota_read_access.sql")),
      phase: "repeatable",
    });
    // The migrator owns every table, so bootstrap.sql's default privileges reached them.
    expect(
      await catalog(
        "SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname IN ('platform', 'reference')",
      ),
    ).toEqual([{ owner: "velexis_migrator" }]);
  });

  it("applies the tenant set to tenant_alpha through the runner library: the baseline's 42 tables and those of 0002, owned by velexis_provisioner [X-012 AC1]", async () => {
    const tenantTables = await ddlTables("tenant.sql");
    expect(tenantTables).toHaveLength(42);
    expect(tenantTables).toContain("schema_migrations");
    // The tenant set continues with 0002 (OBE-008), which creates 2 more tables.
    const migrationTables = createdTables(
      await readFile(join(TENANT_DIR, TENANT_MIGRATION_0002.file), "utf8"),
    );
    expect(migrationTables).toEqual(TENANT_MIGRATION_0002.tables);
    // 0007 (OBE-113) creates one more.
    const migration0007Tables = createdTables(
      await readFile(join(TENANT_DIR, TENANT_MIGRATION_0007.file), "utf8"),
    );
    expect(migration0007Tables).toEqual(TENANT_MIGRATION_0007.tables);
    // 0011 (OBE-168) creates one more.
    const migration0011Tables = createdTables(
      await readFile(join(TENANT_DIR, TENANT_MIGRATION_0011.file), "utf8"),
    );
    expect(migration0011Tables).toEqual(TENANT_MIGRATION_0011.tables);
    expect(await tablesOf(TENANT)).toEqual(
      [...tenantTables, ...migrationTables, ...migration0007Tables, ...migration0011Tables].sort(),
    );

    expect(
      await catalog(
        `SELECT id, checksum, phase, status FROM ${pg.escapeIdentifier(TENANT)}.schema_migrations ORDER BY id`,
      ),
    ).toEqual([
      {
        id: "0001_baseline",
        checksum: await sha256(join(REFERENCE_DDL, "tenant.sql")),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0002.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0002.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0003.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0003.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0004.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0004.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0005.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0005.file)),
        phase: "contract",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0007.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0007.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0008.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0008.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0009.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0009.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0010.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0010.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0011.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0011.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0012.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0012.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0013.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0013.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0014.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0014.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0015.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0015.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0016.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0016.file)),
        phase: "expand",
        status: "applied",
      },
      {
        id: TENANT_MIGRATION_0017.id,
        checksum: await sha256(join(TENANT_DIR, TENANT_MIGRATION_0017.file)),
        phase: "expand",
        status: "applied",
      },
    ]);
    expect(
      await catalog(
        "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = $1 UNION " +
          "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = $1",
        [TENANT],
      ),
    ).toEqual([{ owner: "velexis_provisioner" }]);

    // The OTA role works in the schema through tenantTx's search_path; here schema-qualified, for the check only.
    const { ota } = clients();
    await ota.query("BEGIN");
    try {
      await ota.query(
        `INSERT INTO ${pg.escapeIdentifier(TENANT)}.customers (id, email, first_name, last_name) ` +
          "VALUES ('cus_01J9ZK3V5Q8X2M4N6P7R9S1T4Y', 'traveller@example.com', 'Tia', 'Traveller')",
      );
      const { rows } = await ota.query(`SELECT id FROM ${pg.escapeIdentifier(TENANT)}.customers`);
      expect(rows).toEqual([{ id: "cus_01J9ZK3V5Q8X2M4N6P7R9S1T4Y" }]);
    } finally {
      await ota.query("ROLLBACK");
    }
  });

  it("lets velexis_ota_app select the eight platform tables of ADR-0004 and the listed accounts columns [X-012 AC2]", async () => {
    const { ota } = clients();
    for (const table of OTA_READABLE_TABLES) {
      await expect(ota.query(`SELECT * FROM platform.${table}`)).resolves.toBeDefined();
    }
    // `early_access` is the plan migration 0002 seeds (PBE-002); `starter` was added in beforeAll.
    const { rows: plans } = await ota.query("SELECT code FROM platform.plans ORDER BY code");
    expect(plans).toEqual([{ code: "early_access" }, { code: "starter" }]);
    const { rows: tenants } = await ota.query("SELECT key, schema_name, status FROM platform.tenants");
    expect(tenants).toEqual([{ key: "alpha", schema_name: TENANT, status: "provisioning" }]);
    // 0009 (PBE-082): the OTA's daily limit, 0 by default, is readable under the table-level SELECT, with no grant of
    // its own (an int8, which the pg client reads as a string).
    const { rows: limits } = await ota.query(`SELECT ${MIGRATION_0009.column} FROM platform.tenants`);
    expect(limits).toEqual([{ [MIGRATION_0009.column]: "0" }]);

    const { rows: accounts } = await ota.query(
      `SELECT ${OTA_READABLE_ACCOUNT_COLUMNS.join(", ")} FROM platform.accounts`,
    );
    expect(accounts).toEqual([
      {
        ...ACCOUNT,
        email_verified_at: expect.any(Date),
        locale: "en",
        time_zone: "UTC",
        mfa_enabled: false,
        status: "active",
        deleted_at: null,
        version: 1,
      },
    ]);
  });

  it("gives velexis_ota_app exactly the platform privileges of ADR-0004 and nothing else [X-012 AC2]", async () => {
    const tableGrants = await catalog(
      "SELECT c.relname AS table, a.privilege_type AS privilege FROM pg_class c " +
        "CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND a.grantee = 'velexis_ota_app'::regrole ORDER BY 1, 2",
    );
    // ADR-0004's list: the eight baseline tables of R__ota_read_access.sql, the shared Amadeus account tables of
    // ADR-0012, which migration 0002 grants itself, and the three tables of Velexis's supply rules that
    // R__ota_read_access.sql grants since PBE-088.
    expect(tableGrants).toEqual(
      [...OTA_READABLE_TABLES, ...MIGRATION_0002.otaReadableTables, ...MIGRATION_0010.otaReadableTables]
        .sort()
        .map((table) => ({ table, privilege: "SELECT" })),
    );

    // Column by column: the accounts columns of R__ota_read_access.sql, the registry columns that 0005 grants and the
    // supplier account columns that 0006 grants, in table order.
    const columnGrants = await catalog(
      "SELECT c.relname AS table, att.attname AS column, a.privilege_type AS privilege FROM pg_attribute att " +
        "JOIN pg_class c ON c.oid = att.attrelid CROSS JOIN LATERAL aclexplode(att.attacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND a.grantee = 'velexis_ota_app'::regrole " +
        "ORDER BY c.relname, att.attnum",
    );
    expect(columnGrants).toEqual(
      [
        ["accounts", OTA_READABLE_ACCOUNT_COLUMNS] as const,
        ...Object.entries(MIGRATION_0005.otaReadableColumns),
        ...Object.entries(MIGRATION_0006.otaReadableColumns),
      ]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .flatMap(([table, columns]) => columns.map((column) => ({ table, column, privilege: "SELECT" }))),
    );

    // No default privileges in platform, no grant to PUBLIC, USAGE only on the schema (bootstrap.sql).
    expect(
      await catalog(
        "SELECT a.grantee::regrole::text AS grantee FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a " +
          "WHERE d.defaclnamespace = 'platform'::regnamespace AND a.grantee IN (0, 'velexis_ota_app'::regrole)",
      ),
    ).toEqual([]);
    expect(
      await catalog(
        "SELECT c.relname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a " +
          "WHERE c.relnamespace = 'platform'::regnamespace AND a.grantee = 0",
      ),
    ).toEqual([]);
    expect(
      await catalog(
        "SELECT a.privilege_type AS privilege FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a " +
          "WHERE n.nspname = 'platform' AND a.grantee = 'velexis_ota_app'::regrole",
      ),
    ).toEqual([{ privilege: "USAGE" }]);
  });

  it("re-applying R__ota_read_access.sql changes no privilege", async () => {
    const acl = () =>
      catalog(
        "SELECT c.relname, c.relacl::text, (SELECT array_agg(att.attname || '=' || att.attacl::text ORDER BY att.attnum) " +
          "FROM pg_attribute att WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL) AS columns " +
          "FROM pg_class c WHERE c.relnamespace = 'platform'::regnamespace ORDER BY 1",
      );
    const before = await acl();
    const sql = await readFile(
      join(REPO, "platform/backend/migrations/platform/R__ota_read_access.sql"),
      "utf8",
    );
    await withClient(migratorUrl, async (client) => void (await client.query(sql)));
    expect(await acl()).toEqual(before);
  });

  it.each(NEVER_GRANTED_ACCOUNT_COLUMNS)(
    "denies velexis_ota_app platform.accounts.%s with permission denied [X-012 AC3]",
    async (column) => {
      const { ota, platformApp } = clients();
      await expect(ota.query(`SELECT ${column} FROM platform.accounts`)).rejects.toMatchObject(
        denied("accounts"),
      );
      await expect(
        ota.query(`SELECT id FROM platform.accounts WHERE ${column} IS NULL`),
      ).rejects.toMatchObject(denied("accounts"));
      // The column exists and the platform role reads it: the denial is a privilege, not a typo.
      await expect(platformApp.query(`SELECT ${column} FROM platform.accounts`)).resolves.toMatchObject({
        rowCount: 1,
      });
      const [privilege] = await catalog<{ allowed: boolean }>(
        "SELECT has_column_privilege('velexis_ota_app', 'platform.accounts', $1, 'SELECT') AS allowed",
        [column],
      );
      expect(privilege?.allowed).toBe(false);
    },
  );

  it("denies velexis_ota_app SELECT * on platform.accounts [X-012 AC3]", async () => {
    await expect(clients().ota.query("SELECT * FROM platform.accounts")).rejects.toMatchObject(
      denied("accounts"),
    );
  });

  it.each(OTA_DENIED_TABLES)(
    "denies velexis_ota_app SELECT on platform.%s with permission denied [X-012 AC4]",
    async (table) => {
      const { ota, platformApp } = clients();
      await expect(ota.query(`SELECT * FROM platform.${table}`)).rejects.toMatchObject(denied(table));
      await expect(ota.query(`SELECT count(*) FROM platform.${table}`)).rejects.toMatchObject(denied(table));
      await expect(platformApp.query(`SELECT * FROM platform.${table}`)).resolves.toBeDefined();
    },
  );

  it("lets velexis_ota_app read the granted columns of the supply registry, with real rows [PBE-078 AC3]", async () => {
    const { ota } = clients();
    // supplier_environments: the global switch of each supplier and environment that 0005 seeds.
    await expect(
      ota.query(
        `SELECT ${MIGRATION_0005.otaReadableColumns["supplier_environments"]?.join(", ")} ` +
          "FROM platform.supplier_environments ORDER BY supplier_id, environment",
      ),
    ).resolves.toMatchObject({
      rows: [
        { supplier_id: "amadeus", environment: "live", sales_enabled: true },
        { supplier_id: "amadeus", environment: "test", sales_enabled: true },
        { supplier_id: "pkfare", environment: "live", sales_enabled: false },
        { supplier_id: "pkfare", environment: "test", sales_enabled: false },
      ],
    });
    // supply_sources: the source and whether a stop is set, never who set it, when or why.
    await expect(
      ota.query(
        `SELECT ${MIGRATION_0005.otaReadableColumns["supply_sources"]?.join(", ")} FROM platform.supply_sources`,
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          id: SOURCE.id,
          supplier_id: "pkfare",
          environment: "test",
          credential_source: "velexis",
          tenant_id: null,
          sales_stop: "staff",
        },
      ],
    });
    // supply_source_ids: the source of an id, and whether the id is current.
    await expect(
      ota.query(
        `SELECT ${MIGRATION_0005.otaReadableColumns["supply_source_ids"]?.join(", ")} FROM platform.supply_source_ids`,
      ),
    ).resolves.toMatchObject({
      rows: [{ supply_id: SOURCE.supplyId, supply_source_id: SOURCE.id, retired_at: null }],
    });
    // The resolver's join: an id, current or old, to its source and its stop.
    await expect(
      ota.query(
        "SELECT s.id, s.sales_stop IS NOT NULL AS stopped FROM platform.supply_source_ids i " +
          "JOIN platform.supply_sources s ON s.id = i.supply_source_id WHERE i.supply_id = $1 AND i.retired_at IS NULL",
        [SOURCE.supplyId],
      ),
    ).resolves.toMatchObject({ rows: [{ id: SOURCE.id, stopped: true }] });
    // The columns 0005 adds to supplier_connections and amadeus_accounts are covered by their table-level SELECT.
    await expect(
      ota.query("SELECT supply_source_id, sales_enabled FROM platform.supplier_connections"),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(ota.query("SELECT supply_source_id FROM platform.amadeus_accounts")).resolves.toMatchObject({
      rowCount: 0,
    });
  });

  it("lets velexis_ota_app read exactly the listed columns of the registry in the catalog, and no registry table as a whole [PBE-078 AC3]", async () => {
    // The catalog: every column of the three tables is either granted or listed as denied, so a column added later
    // and granted by mistake, or a grant dropped, fails here.
    for (const table of Object.keys(MIGRATION_0005.otaReadableColumns)) {
      const columns = await catalog<{ column: string; allowed: boolean }>(
        "SELECT a.attname AS column, has_column_privilege('velexis_ota_app', a.attrelid, a.attnum, 'SELECT') AS allowed " +
          "FROM pg_attribute a WHERE a.attrelid = format('platform.%I', $1::text)::regclass AND a.attnum > 0 " +
          "AND NOT a.attisdropped ORDER BY a.attnum",
        [table],
      );
      expect({ table, allowed: columns.filter((row) => row.allowed).map((row) => row.column) }).toEqual({
        table,
        allowed: MIGRATION_0005.otaReadableColumns[table],
      });
      expect({
        table,
        denied: columns
          .filter((row) => !row.allowed)
          .map((row) => row.column)
          .sort(),
      }).toEqual({
        table,
        denied: [...(MIGRATION_0005.otaDeniedColumns[table] ?? [])].sort(),
      });
    }
    // No table-level privilege on any of the four.
    for (const table of MIGRATION_0005.tables) {
      const [privilege] = await catalog<{ allowed: boolean }>(
        "SELECT has_table_privilege('velexis_ota_app', format('platform.%I', $1::text), 'SELECT') AS allowed",
        [table],
      );
      expect({ table, allowed: privilege?.allowed }).toEqual({ table, allowed: false });
    }
  });

  it.each(
    Object.entries(MIGRATION_0005.otaDeniedColumns).flatMap(([table, columns]) =>
      columns.map((column) => [table, column] as const),
    ),
  )("denies velexis_ota_app platform.%s.%s with permission denied [PBE-078 AC3]", async (table, column) => {
    const { ota, platformApp } = clients();
    await expect(ota.query(`SELECT ${column} FROM platform.${table}`)).rejects.toMatchObject(denied(table));
    await expect(
      ota.query(`SELECT 1 FROM platform.${table} WHERE ${column} IS NOT NULL`),
    ).rejects.toMatchObject(denied(table));
    // The column exists and the platform role reads it: the denial is a privilege, not a typo.
    await expect(platformApp.query(`SELECT ${column} FROM platform.${table}`)).resolves.toBeDefined();
  });

  it.each([...Object.keys(MIGRATION_0005.otaDeniedColumns), ...MIGRATION_0005.otaDeniedTables])(
    "denies velexis_ota_app SELECT * on platform.%s [PBE-078 AC3]",
    async (table) => {
      const { ota, platformApp } = clients();
      await expect(ota.query(`SELECT * FROM platform.${table}`)).rejects.toMatchObject(denied(table));
      await expect(platformApp.query(`SELECT * FROM platform.${table}`)).resolves.toMatchObject({
        rowCount: expect.any(Number),
      });
    },
  );

  it("denies velexis_ota_app every column of platform.suppliers [PBE-078 AC3]", async () => {
    const { ota, platformApp } = clients();
    for (const column of ["id", "name", "created_at", "updated_at"]) {
      await expect(ota.query(`SELECT ${column} FROM platform.suppliers`)).rejects.toMatchObject(
        denied("suppliers"),
      );
    }
    await expect(ota.query("SELECT count(*) FROM platform.suppliers")).rejects.toMatchObject(
      denied("suppliers"),
    );
    await expect(platformApp.query("SELECT id FROM platform.suppliers ORDER BY id")).resolves.toMatchObject({
      rows: [{ id: "amadeus" }, { id: "pkfare" }],
    });
    expect(
      await catalog(
        "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'platform.suppliers'::regclass AND a.attnum > 0 " +
          "AND has_column_privilege('velexis_ota_app', a.attrelid, a.attnum, 'SELECT')",
      ),
    ).toEqual([]);
  });

  it("denies velexis_ota_app every write on the supply registry, as the platform role makes them [PBE-078 AC3]", async () => {
    const { ota, platformApp } = clients();
    const writes: ReadonlyArray<readonly [string, string, unknown[]]> = [
      ["suppliers", "INSERT INTO platform.suppliers (id, name) VALUES ('duffel', 'Duffel')", []],
      [
        "supplier_environments",
        "UPDATE platform.supplier_environments SET sales_enabled = false WHERE supplier_id = 'amadeus'",
        [],
      ],
      [
        "supply_sources",
        "UPDATE platform.supply_sources SET sales_stop = NULL, sales_stop_at = NULL, sales_stop_reason = NULL, sales_stop_by_account_id = NULL WHERE id = $1",
        [SOURCE.id],
      ],
      [
        "supply_source_ids",
        "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id, retired_at) VALUES ('sup_8KQ2M9XW3HT6PBNC', $1, now())",
        [SOURCE.id],
      ],
      [
        "supply_source_ids",
        "UPDATE platform.supply_source_ids SET retired_at = now() WHERE supply_id = $1",
        [SOURCE.supplyId],
      ],
      ["supply_source_ids", "DELETE FROM platform.supply_source_ids WHERE supply_id = $1", [SOURCE.supplyId]],
    ];
    for (const [table, text, values] of writes) {
      await expect(ota.query(text, values)).rejects.toMatchObject(denied(table));
      // The same statement is valid: the platform role runs it, in a transaction that is rolled back. The DELETE of
      // a supply id is the exception since 0008 (PBE-080): the id history is append-only for the platform role too,
      // so it is shown valid as the owner (velexis_test_admin is a member of velexis_migrator).
      const historyDelete = text.startsWith("DELETE FROM platform.supply_source_ids");
      const runner = historyDelete ? clients().admin : platformApp;
      if (historyDelete) {
        await expect(platformApp.query(text, values)).rejects.toMatchObject(denied(table));
      }
      await runner.query("BEGIN");
      try {
        await expect(runner.query(text, values)).resolves.toBeDefined();
      } finally {
        await runner.query("ROLLBACK");
      }
    }
  });

  it("lets velexis_ota_app read the granted columns of supplier_accounts, the wallet's currency included, with a real row [PBE-079 AC1]", async () => {
    const { ota } = clients();
    await expect(
      ota.query(
        `SELECT ${MIGRATION_0006.otaReadableColumns["supplier_accounts"]?.join(", ")} FROM platform.supplier_accounts`,
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          id: SUPPLIER_ACCOUNT.id,
          supplier_id: "pkfare",
          environment: "test",
          host: SUPPLIER_ACCOUNT.host,
          partner_id: SUPPLIER_ACCOUNT.partnerId,
          partner_key_ciphertext: SUPPLIER_ACCOUNT.partnerKey,
          signature_key_id: SUPPLIER_ACCOUNT.signatureKeyId,
          signature_secret_ciphertext: SUPPLIER_ACCOUNT.signatureSecret,
          encryption_key_id: SUPPLIER_ACCOUNT.kekId,
          status: "active",
          wallet_currency: SUPPLIER_ACCOUNT.walletCurrency,
          supply_source_id: SOURCE.id,
        },
      ],
    });
    // The resolver's read (OBE-146): a supply id to its source and to the Velexis account that serves it, with the
    // wallet's currency in which OBE-165 prices the expected debit and OBE-177 counts the daily limit.
    await expect(
      ota.query(
        "SELECT a.id, a.host, a.wallet_currency FROM platform.supply_source_ids i " +
          "JOIN platform.supply_sources s ON s.id = i.supply_source_id " +
          "JOIN platform.supplier_accounts a ON a.supply_source_id = s.id " +
          "WHERE i.supply_id = $1 AND i.retired_at IS NULL AND a.status = 'active'",
        [SOURCE.supplyId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          id: SUPPLIER_ACCOUNT.id,
          host: SUPPLIER_ACCOUNT.host,
          wallet_currency: SUPPLIER_ACCOUNT.walletCurrency,
        },
      ],
    });
  });

  it("lets velexis_ota_app read exactly the listed columns of supplier_accounts in the catalog, nothing of supplier_wallet_readings, and neither table as a whole [PBE-079 AC1]", async () => {
    // Every column of both tables is either granted or listed as denied, so a column added later and granted by
    // mistake, or a grant dropped, fails here.
    for (const table of MIGRATION_0006.tables) {
      const columns = await catalog<{ column: string; allowed: boolean }>(
        "SELECT a.attname AS column, has_column_privilege('velexis_ota_app', a.attrelid, a.attnum, 'SELECT') AS allowed " +
          "FROM pg_attribute a WHERE a.attrelid = format('platform.%I', $1::text)::regclass AND a.attnum > 0 " +
          "AND NOT a.attisdropped ORDER BY a.attnum",
        [table],
      );
      expect({ table, allowed: columns.filter((row) => row.allowed).map((row) => row.column) }).toEqual({
        table,
        allowed: MIGRATION_0006.otaReadableColumns[table] ?? [],
      });
      expect({
        table,
        denied: columns
          .filter((row) => !row.allowed)
          .map((row) => row.column)
          .sort(),
      }).toEqual({ table, denied: [...(MIGRATION_0006.otaDeniedColumns[table] ?? [])].sort() });
      const [privilege] = await catalog<{ allowed: boolean }>(
        "SELECT has_table_privilege('velexis_ota_app', format('platform.%I', $1::text), 'SELECT') AS allowed",
        [table],
      );
      expect({ table, allowed: privilege?.allowed }).toEqual({ table, allowed: false });
    }
    // The floor, the warning level and a balance are among the denied columns, by name.
    expect(MIGRATION_0006.otaDeniedColumns["supplier_accounts"]).toEqual(
      expect.arrayContaining(["wallet_floor", "wallet_warning_level"]),
    );
    expect(MIGRATION_0006.otaDeniedColumns["supplier_wallet_readings"]).toEqual(
      expect.arrayContaining(["balance", "currency"]),
    );
  });

  it.each(
    Object.entries(MIGRATION_0006.otaDeniedColumns).flatMap(([table, columns]) =>
      columns.map((column) => [table, column] as const),
    ),
  )("denies velexis_ota_app platform.%s.%s with permission denied [PBE-079 AC1]", async (table, column) => {
    const { ota, platformApp } = clients();
    await expect(ota.query(`SELECT ${column} FROM platform.${table}`)).rejects.toMatchObject(denied(table));
    await expect(
      ota.query(`SELECT 1 FROM platform.${table} WHERE ${column} IS NOT NULL`),
    ).rejects.toMatchObject(denied(table));
    // The column exists, holds a value, and the platform role reads it: the denial is a privilege, not a typo.
    await expect(
      platformApp.query(`SELECT ${column} FROM platform.${table} WHERE ${column} IS NOT NULL`),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it.each(MIGRATION_0006.tables)(
    "denies velexis_ota_app SELECT * on platform.%s [PBE-079 AC1]",
    async (table) => {
      const { ota, platformApp } = clients();
      await expect(ota.query(`SELECT * FROM platform.${table}`)).rejects.toMatchObject(denied(table));
      await expect(platformApp.query(`SELECT * FROM platform.${table}`)).resolves.toMatchObject({
        rowCount: 1,
      });
    },
  );

  it("denies velexis_ota_app every count and join of supplier_wallet_readings [PBE-079 AC1]", async () => {
    const { ota } = clients();
    for (const table of MIGRATION_0006.otaDeniedTables) {
      await expect(ota.query(`SELECT count(*) FROM platform.${table}`)).rejects.toMatchObject(denied(table));
    }
    await expect(
      ota.query(
        "SELECT a.id FROM platform.supplier_accounts a WHERE EXISTS " +
          "(SELECT 1 FROM platform.supplier_wallet_readings r WHERE r.supplier_account_id = a.id)",
      ),
    ).rejects.toMatchObject(denied("supplier_wallet_readings"));
  });

  it("denies velexis_ota_app every write on supplier_accounts and supplier_wallet_readings, as the platform role makes them [PBE-079 AC1]", async () => {
    const { ota, platformApp } = clients();
    const writes: ReadonlyArray<readonly [string, string, unknown[]]> = [
      [
        "supplier_accounts",
        "INSERT INTO platform.supplier_accounts (id, supplier_id, environment, host, partner_id, " +
          "partner_key_ciphertext, encryption_key_id, supply_source_id) " +
          "VALUES ('sac_01J9ZK3V5Q8X2M4N6P7R9S1T8C', 'pkfare', 'test', 'https://example.invalid', 'partner-x', $1, " +
          "'local:v1', $2) ON CONFLICT DO NOTHING",
        [Buffer.from("placeholder", "utf8"), SOURCE.id],
      ],
      [
        "supplier_accounts",
        "UPDATE platform.supplier_accounts SET wallet_currency = 'EUR' WHERE id = $1",
        [SUPPLIER_ACCOUNT.id],
      ],
      [
        "supplier_accounts",
        "UPDATE platform.supplier_accounts SET status = 'disabled', version = version + 1 WHERE id = $1",
        [SUPPLIER_ACCOUNT.id],
      ],
      [
        "supplier_accounts",
        "DELETE FROM platform.supplier_accounts WHERE id = 'sac_01J9ZK3V5Q8X2M4N6P7R9S1T8C'",
        [],
      ],
      [
        "supplier_wallet_readings",
        "INSERT INTO platform.supplier_wallet_readings (id, supplier_account_id, read_at, outcome) " +
          "VALUES ('swr_01J9ZK3V5Q8X2M4N6P7R9S1T8D', $1, now(), 'unavailable')",
        [SUPPLIER_ACCOUNT.id],
      ],
      [
        "supplier_wallet_readings",
        "UPDATE platform.supplier_wallet_readings SET balance = 0 WHERE id = $1",
        [SUPPLIER_ACCOUNT.readingId],
      ],
      [
        "supplier_wallet_readings",
        "DELETE FROM platform.supplier_wallet_readings WHERE id = $1",
        [SUPPLIER_ACCOUNT.readingId],
      ],
    ];
    for (const [table, text, values] of writes) {
      await expect(ota.query(text, values)).rejects.toMatchObject(denied(table));
      // The same statement is valid: the platform role runs it, in a transaction that is rolled back.
      await platformApp.query("BEGIN");
      try {
        await expect(platformApp.query(text, values)).resolves.toBeDefined();
      } finally {
        await platformApp.query("ROLLBACK");
      }
    }
  });

  it("[PBE-090 AC2] gives velexis_ota_app no privilege on any of the four reconciliation tables, in the catalog", async () => {
    // No table privilege of any kind, and no column privilege.
    const held = await catalog(
      "SELECT c.relname AS table, p.privilege FROM pg_class c CROSS JOIN unnest($2::text[]) AS p(privilege) " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND (has_table_privilege('velexis_ota_app', c.oid, p.privilege) " +
        "OR (p.privilege IN ('SELECT','INSERT','UPDATE','REFERENCES') " +
        "AND has_any_column_privilege('velexis_ota_app', c.oid, p.privilege)))",
      [MIGRATION_0007.tables, TABLE_PRIVILEGES],
    );
    expect(held).toEqual([]);
    // No ACL entry of a table or a column names the OTA role or PUBLIC.
    const entries = await catalog(
      "SELECT c.relname AS object FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee IN (0, 'velexis_ota_app'::regrole) " +
        "UNION ALL SELECT c.relname || '.' || att.attname FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid " +
        "CROSS JOIN LATERAL aclexplode(att.attacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee IN (0, 'velexis_ota_app'::regrole)",
      [MIGRATION_0007.tables],
    );
    expect(entries).toEqual([]);
    // Not vacuous: the four tables exist, and the repeatable grants name none of them.
    expect(
      await catalog(
        "SELECT relname AS table FROM pg_class WHERE relnamespace = 'platform'::regnamespace AND relkind = 'r' " +
          "AND relname = ANY($1::text[]) ORDER BY relname",
        [MIGRATION_0007.tables],
      ),
    ).toEqual(MIGRATION_0007.tables.map((table) => ({ table })));
    const repeatable = await readFile(
      join(REPO, "platform/backend/migrations/platform/R__ota_read_access.sql"),
      "utf8",
    );
    for (const table of MIGRATION_0007.tables) {
      expect(repeatable).not.toContain(table);
    }
  });

  // PBE-088 replaces PBE-089's pin "no privilege on the four tables, and R__ota_read_access.sql names no rule table" by
  // design (ruling T; the block's note of 2026-12-01): the OTA role reads three of the tables with their only reader.
  it("[PBE-088 AC1] gives velexis_ota_app only SELECT on supply_rules, supply_rule_sources and supply_rule_tenants, nothing on supply_rule_versions, and velexis_platform_app no DELETE of a rule and only SELECT and INSERT on the versions", async () => {
    const { ota } = clients();
    const held = await catalog(
      "SELECT c.relname AS table, p.privilege FROM pg_class c CROSS JOIN unnest($2::text[]) AS p(privilege) " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND (has_table_privilege('velexis_ota_app', c.oid, p.privilege) " +
        "OR (p.privilege IN ('SELECT','INSERT','UPDATE','REFERENCES') " +
        "AND has_any_column_privilege('velexis_ota_app', c.oid, p.privilege))) ORDER BY 1, 2",
      [MIGRATION_0010.tables, TABLE_PRIVILEGES],
    );
    expect(held).toEqual(MIGRATION_0010.otaReadableTables.map((table) => ({ table, privilege: "SELECT" })));
    // Table-level grants only, no column privilege, nothing to PUBLIC.
    const entries = await catalog(
      "SELECT c.relname AS object, a.grantee::regrole::text AS grantee FROM pg_class c " +
        "CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee IN (0, 'velexis_ota_app'::regrole) " +
        "UNION ALL SELECT c.relname || '.' || att.attname, a.grantee::regrole::text FROM pg_attribute att " +
        "JOIN pg_class c ON c.oid = att.attrelid CROSS JOIN LATERAL aclexplode(att.attacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee IN (0, 'velexis_ota_app'::regrole) ORDER BY 1",
      [MIGRATION_0010.tables],
    );
    expect(entries).toEqual(
      MIGRATION_0010.otaReadableTables.map((object) => ({ object, grantee: "velexis_ota_app" })),
    );
    for (const table of MIGRATION_0010.otaDeniedTables) {
      await expect(ota.query(`SELECT 1 FROM platform.${table} LIMIT 1`)).rejects.toMatchObject(denied(table));
    }
    // The repeatable file grants them, one statement for the three, and never names the versions.
    const repeatable = await readFile(
      join(REPO, "platform/backend/migrations/platform/R__ota_read_access.sql"),
      "utf8",
    );
    expect(repeatable).toContain(
      "GRANT SELECT ON platform.supply_rules, platform.supply_rule_sources, platform.supply_rule_tenants\n  TO velexis_ota_app;",
    );
    expect(repeatable).not.toMatch(/GRANT[^;]*supply_rule_versions/);
    const grants = await catalog(
      "SELECT c.relname AS table, a.privilege_type AS privilege FROM pg_class c " +
        "CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee = 'velexis_platform_app'::regrole ORDER BY 1, 2",
      [MIGRATION_0010.tables],
    );
    expect(grants).toEqual(
      MIGRATION_0010.tables.flatMap((table) =>
        (MIGRATION_0010.appendOnlyTables.includes(table)
          ? ["INSERT", "SELECT"]
          : ["INSERT", "SELECT", "UPDATE"]
        ).map((privilege) => ({ table, privilege })),
      ),
    );
  });

  it("[PBE-088 AC1] lets velexis_ota_app read the rule, its sources and its OTAs with real rows, and denies every write on the four rule tables, as the platform role makes them", async () => {
    const { ota, platformApp, admin } = clients();
    const { rows: rules } = await ota.query(
      "SELECT id, environment, state, version, hook, conditions, effect, priority, active_from, active_until, " +
        "all_tenants FROM platform.supply_rules",
    );
    expect(rules).toEqual([
      {
        id: RULE.id,
        environment: "test",
        state: "on",
        version: 1,
        hook: "pre-action",
        conditions: JSON.parse(RULE.conditions),
        effect: JSON.parse(RULE.effect),
        priority: 100,
        active_from: null,
        active_until: null,
        all_tenants: false,
      },
    ]);
    // The read of PlatformReadRepository: the rows of the rule's current version, joined on supply_rules.version.
    const { rows: sources } = await ota.query(
      "SELECT s.role, s.supply_source_id FROM platform.supply_rule_sources s JOIN platform.supply_rules r " +
        "ON r.id = s.supply_rule_id AND r.version = s.version WHERE r.id = $1",
      [RULE.id],
    );
    expect(sources).toEqual([{ role: "condition", supply_source_id: SOURCE.id }]);
    const { rows: tenants } = await ota.query(
      "SELECT t.tenant_id FROM platform.supply_rule_tenants t JOIN platform.supply_rules r " +
        "ON r.id = t.supply_rule_id AND r.version = t.version WHERE r.id = $1",
      [RULE.id],
    );
    expect(tenants).toEqual([{ tenant_id: "ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X" }]);
    // Nothing of the versions: not a column, not a count, not a join.
    for (const text of [
      "SELECT reason FROM platform.supply_rule_versions",
      "SELECT count(*) FROM platform.supply_rule_versions",
      "SELECT r.id FROM platform.supply_rules r JOIN platform.supply_rule_versions v ON v.supply_rule_id = r.id",
    ]) {
      await expect(ota.query(text)).rejects.toMatchObject(denied("supply_rule_versions"));
    }

    const otherRule = "rul_01J9ZK3V5Q8X2M4N6P7R9S1TFM";
    // [table, statement, values, who may run it: the platform role, or only the owner (0010's revokes)].
    const writes: ReadonlyArray<readonly [string, string, unknown[], "platform" | "owner"]> = [
      ["supply_rules", "UPDATE platform.supply_rules SET state = 'off' WHERE id = $1", [RULE.id], "platform"],
      [
        "supply_rules",
        "INSERT INTO platform.supply_rules (id, environment, hook, effect, priority, all_tenants) " +
          "VALUES ($1, 'test', 'pre-action', '{\"exclude_source\": {}}', 10, true)",
        [otherRule],
        "platform",
      ],
      ["supply_rules", "DELETE FROM platform.supply_rules WHERE id = $1", [otherRule], "owner"],
      [
        "supply_rule_versions",
        "INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, effect, priority, all_tenants, " +
          "reason) VALUES ($1, 2, 'pre-action', '{\"exclude_source\": {}}', 10, false, 'A second version')",
        [RULE.id],
        "platform",
      ],
      [
        "supply_rule_sources",
        "INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id) " +
          "VALUES ($1, 1, 'preferred', $2)",
        [RULE.id, SOURCE.id],
        "platform",
      ],
      [
        "supply_rule_sources",
        "UPDATE platform.supply_rule_sources SET role = role WHERE supply_rule_id = $1",
        [RULE.id],
        "owner",
      ],
      [
        "supply_rule_tenants",
        "DELETE FROM platform.supply_rule_tenants WHERE supply_rule_id = $1",
        [RULE.id],
        "owner",
      ],
    ];
    for (const [table, text, values, runnerRole] of writes) {
      await expect(ota.query(text, values), text).rejects.toMatchObject(denied(table));
      // The same statement is valid, run in a transaction that is rolled back: by the platform role, or by the owner
      // (velexis_test_admin is a member of velexis_migrator) where 0010 withdrew it from the platform role.
      const runner = runnerRole === "platform" ? platformApp : admin;
      if (runnerRole === "owner") {
        await expect(platformApp.query(text, values), text).rejects.toMatchObject(denied(table));
      }
      await runner.query("BEGIN");
      try {
        await expect(runner.query(text, values), text).resolves.toBeDefined();
      } finally {
        await runner.query("ROLLBACK");
      }
    }
  });

  it("[PBE-090 AC2] denies velexis_ota_app every read and write on the four reconciliation tables, as the platform role makes them", async () => {
    const { ota, platformApp } = clients();
    const tenantId = "ten_01J9ZK3V5Q8X2M4N6P7R9S1T3X";
    // Statements the platform role may run on a table that has rows (beforeAll), each valid as written.
    const statements: ReadonlyArray<readonly [string, string, unknown[]]> = [
      ["platform_staff_roles", "SELECT * FROM platform.platform_staff_roles", []],
      ["platform_staff_roles", "SELECT count(*) FROM platform.platform_staff_roles", []],
      [
        "platform_staff_roles",
        "INSERT INTO platform.platform_staff_roles (id, account_id, role, granted_by_account_id, granted_at, " +
          "grant_reason, revoked_by_account_id, revoked_at) VALUES ('psr_01J9ZK3V5Q8X2M4N6P7R9S1TEK', $1, " +
          "'reconciliation', $1, now() - interval '2 days', 'An earlier grant', $1, now() - interval '1 day')",
        [ACCOUNT.id],
      ],
      [
        "platform_staff_roles",
        "UPDATE platform.platform_staff_roles SET revoked_at = now(), revoked_by_account_id = $1 WHERE id = $2",
        [ACCOUNT.id, RECONCILIATION.roleId],
      ],
      [
        "platform_staff_roles",
        "DELETE FROM platform.platform_staff_roles WHERE id = $1",
        [RECONCILIATION.roleId],
      ],
      ["supply_ledger", "SELECT * FROM platform.supply_ledger", []],
      ["supply_ledger", "SELECT count(*) FROM platform.supply_ledger", []],
      [
        "supply_ledger",
        "INSERT INTO platform.supply_ledger (id, tenant_id, environment, booking_id, booking_reference, supply_id, " +
          "supplier_order_ref, status, ordered_at, last_sequence) " +
          "VALUES ('sld_01J9ZK3V5Q8X2M4N6P7R9S1TFM', $1, 'test', $2, 'VX7K2M', $3, 'PKF-ORDER-0002', 'created', " +
          "now(), 1)",
        [tenantId, RECONCILIATION.bookingId, SOURCE.supplyId],
      ],
      [
        "supply_ledger",
        "UPDATE platform.supply_ledger SET status = 'ticketed', ticketed_at = now(), last_sequence = 3 " +
          "WHERE id = $1 AND last_sequence < 3",
        [RECONCILIATION.ledgerId],
      ],
      ["supply_ledger", "DELETE FROM platform.supply_ledger WHERE id = $1", [RECONCILIATION.ledgerId]],
      ["supply_cases", "SELECT * FROM platform.supply_cases", []],
      ["supply_cases", "SELECT count(*) FROM platform.supply_cases", []],
      [
        "supply_cases",
        "INSERT INTO platform.supply_cases (id, tenant_id, environment, booking_id, kind, opened_at) " +
          "VALUES ('scs_01J9ZK3V5Q8X2M4N6P7R9S1TGN', $1, 'test', $2, 'order_unknown', now())",
        [tenantId, RECONCILIATION.bookingId],
      ],
      [
        "supply_cases",
        "UPDATE platform.supply_cases SET state = 'taken', taken_by_account_id = $1, taken_at = now(), " +
          "version = version + 1 WHERE id = $2",
        [ACCOUNT.id, RECONCILIATION.caseId],
      ],
      ["supply_cases", "DELETE FROM platform.supply_cases WHERE id = 'scs_01J9ZK3V5Q8X2M4N6P7R9S1THP'", []],
      ["supply_case_events", "SELECT * FROM platform.supply_case_events", []],
      ["supply_case_events", "SELECT count(*) FROM platform.supply_case_events", []],
      [
        "supply_case_events",
        "INSERT INTO platform.supply_case_events (id, supply_case_id, step, actor_type, actor_account_id, " +
          "occurred_at, note) VALUES ('sce_01J9ZK3V5Q8X2M4N6P7R9S1TJQ', $1, 'note', 'account', $2, now(), " +
          "'Asked the supplier for the ticket')",
        [RECONCILIATION.caseId, ACCOUNT.id],
      ],
    ];
    for (const [table, text, values] of statements) {
      await expect(ota.query(text, values)).rejects.toMatchObject(denied(table));
      await platformApp.query("BEGIN");
      try {
        await insertLedgerRow(platformApp);
        await expect(platformApp.query(text, values)).resolves.toMatchObject({
          rowCount: text.startsWith("SELECT count") ? 1 : expect.any(Number),
        });
      } finally {
        await platformApp.query("ROLLBACK");
      }
    }
    // A join from a table the OTA role reads is refused too, and so is TRUNCATE on each table.
    await expect(
      ota.query(
        "SELECT t.id FROM platform.tenants t WHERE EXISTS " +
          "(SELECT 1 FROM platform.supply_ledger l WHERE l.tenant_id = t.id)",
      ),
    ).rejects.toMatchObject(denied("supply_ledger"));
    for (const table of MIGRATION_0007.tables) {
      await expect(ota.query(`TRUNCATE platform.${table}`)).rejects.toMatchObject(denied(table));
    }
  });

  it("[PBE-090 AC3] gives velexis_platform_app DML on the reconciliation tables from the default privileges, and only SELECT and INSERT on supply_case_events", async () => {
    const { admin, platformApp } = clients();
    const grants = await catalog(
      "SELECT c.relname AS table, a.privilege_type AS privilege FROM pg_class c " +
        "CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relname = ANY($1::text[]) " +
        "AND a.grantee = 'velexis_platform_app'::regrole ORDER BY 1, 2",
      [MIGRATION_0007.tables],
    );
    expect(grants).toEqual(
      MIGRATION_0007.tables.flatMap((table) =>
        (MIGRATION_0007.appendOnlyTables.includes(table)
          ? ["INSERT", "SELECT"]
          : ["DELETE", "INSERT", "SELECT", "UPDATE"]
        ).map((privilege) => ({ table, privilege })),
      ),
    );
    // The case events are append-only for the platform role: no update, delete or truncate of a step, though the
    // same statements are valid as the owner (velexis_test_admin is a member of velexis_migrator).
    const refused = [
      "UPDATE platform.supply_case_events SET note = 'changed afterwards' WHERE id = $1",
      "DELETE FROM platform.supply_case_events WHERE id = $1",
    ];
    for (const text of refused) {
      await expect(platformApp.query(text, [RECONCILIATION.eventId])).rejects.toMatchObject(
        denied("supply_case_events"),
      );
      await admin.query("BEGIN");
      try {
        await expect(admin.query(text, [RECONCILIATION.eventId])).resolves.toMatchObject({ rowCount: 1 });
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    await expect(platformApp.query("TRUNCATE platform.supply_case_events")).rejects.toMatchObject(
      denied("supply_case_events"),
    );
    expect(
      await catalog("SELECT count(*)::int AS events FROM platform.supply_case_events WHERE id = $1", [
        RECONCILIATION.eventId,
      ]),
    ).toEqual([{ events: 1 }]);
  });

  it("[PBE-080] gives velexis_platform_app SELECT, INSERT and only the UPDATE of retired_at on supply_source_ids", async () => {
    const { admin, platformApp } = clients();
    // The table's own privileges: no UPDATE, DELETE or TRUNCATE of the table (0008 revokes them), and the one
    // column privilege it grants back.
    expect(
      await catalog(
        "SELECT a.privilege_type AS privilege FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a " +
          "WHERE c.oid = 'platform.supply_source_ids'::regclass AND a.grantee = 'velexis_platform_app'::regrole " +
          "ORDER BY 1",
      ),
    ).toEqual([{ privilege: "INSERT" }, { privilege: "SELECT" }]);
    expect(
      await catalog(
        "SELECT att.attname AS column, a.privilege_type AS privilege FROM pg_attribute att " +
          "CROSS JOIN LATERAL aclexplode(att.attacl) a " +
          "WHERE att.attrelid = 'platform.supply_source_ids'::regclass " +
          "AND a.grantee = 'velexis_platform_app'::regrole ORDER BY 1, 2",
      ),
    ).toEqual([{ column: MIGRATION_0008.historyUpdatableColumn, privilege: "UPDATE" }]);
    // Real statements: a supply id is never deleted, truncated or re-pointed by the platform role, though each is
    // valid as the owner; retiring it is allowed.
    const refused = [
      "DELETE FROM platform.supply_source_ids WHERE supply_id = $1",
      "UPDATE platform.supply_source_ids SET supply_source_id = supply_source_id WHERE supply_id = $1",
      "UPDATE platform.supply_source_ids SET issued_at = issued_at WHERE supply_id = $1",
    ];
    for (const text of refused) {
      await expect(platformApp.query(text, [SOURCE.supplyId])).rejects.toMatchObject(
        denied("supply_source_ids"),
      );
      await admin.query("BEGIN");
      try {
        await expect(admin.query(text, [SOURCE.supplyId])).resolves.toMatchObject({ rowCount: 1 });
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    await expect(platformApp.query("TRUNCATE platform.supply_source_ids")).rejects.toMatchObject(
      denied("supply_source_ids"),
    );
    await platformApp.query("BEGIN");
    try {
      await expect(
        platformApp.query(
          "UPDATE platform.supply_source_ids SET retired_at = now() WHERE supply_id = $1 AND retired_at IS NULL",
          [SOURCE.supplyId],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await platformApp.query("ROLLBACK");
    }
  });

  it("denies velexis_ota_app UPDATE, and every other write, on every platform table [X-012 AC4]", async () => {
    const { ota, platformApp } = clients();
    // One plain column per table (not generated, not identity), so the statement itself is valid.
    const targets = await catalog<{ table: string; column: string }>(
      "SELECT DISTINCT ON (c.relname) c.relname AS table, a.attname AS column FROM pg_class c " +
        "JOIN pg_attribute a ON a.attrelid = c.oid " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 " +
        "AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = '' ORDER BY c.relname, a.attnum",
    );
    expect(targets.map((target) => target.table)).toEqual(await tablesOf("platform"));
    // 16 baseline tables, the ledger, the 11 tables of migration 0002, the one of 0003, the four of 0005, the two
    // of 0006 and the four of 0007.
    expect(targets).toHaveLength(
      17 +
        MIGRATION_0002.tables.length +
        MIGRATION_0003.tables.length +
        MIGRATION_0005.tables.length +
        MIGRATION_0006.tables.length +
        MIGRATION_0007.tables.length +
        MIGRATION_0010.tables.length,
    );
    for (const { table, column } of targets) {
      const update =
        `UPDATE platform.${pg.escapeIdentifier(table)} ` +
        `SET ${pg.escapeIdentifier(column)} = ${pg.escapeIdentifier(column)} WHERE false`;
      await expect(ota.query(update)).rejects.toMatchObject(denied(table));
      await expect(
        ota.query(`DELETE FROM platform.${pg.escapeIdentifier(table)} WHERE false`),
      ).rejects.toMatchObject(denied(table));
      if (
        [
          ...MIGRATION_0002.appendOnlyTables,
          ...MIGRATION_0007.appendOnlyTables,
          ...MIGRATION_0008.historyTables,
          ...MIGRATION_0010.appendOnlyTables,
        ].includes(table)
      ) {
        // Migration 0002 makes the audit log append-only for the platform role too (PADR-0006), 0007 the case
        // events (PBE-090) and 0008 the supply ids but their retired_at (PBE-080), so the same statement is shown
        // valid as the owner (velexis_test_admin is a member of velexis_migrator).
        await expect(platformApp.query(update)).rejects.toMatchObject(denied(table));
        await expect(clients().admin.query(update)).resolves.toMatchObject({ rowCount: 0 });
        if (MIGRATION_0008.historyTables.includes(table)) {
          const column = pg.escapeIdentifier(MIGRATION_0008.historyUpdatableColumn);
          await expect(
            platformApp.query(
              `UPDATE platform.${pg.escapeIdentifier(table)} SET ${column} = ${column} WHERE false`,
            ),
          ).resolves.toMatchObject({ rowCount: 0 });
        }
      } else {
        // The same statement is valid: the platform role runs it.
        await expect(platformApp.query(update)).resolves.toMatchObject({ rowCount: 0 });
      }
    }

    const writes = await catalog(
      "SELECT c.relname AS table, p.privilege FROM pg_class c " +
        "CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(privilege) " +
        "WHERE c.relnamespace = 'platform'::regnamespace AND c.relkind IN ('r','p','v','m','f') " +
        "AND (has_table_privilege('velexis_ota_app', c.oid, p.privilege) " +
        "OR (p.privilege IN ('INSERT','UPDATE','REFERENCES') AND has_any_column_privilege('velexis_ota_app', c.oid, p.privilege)))",
    );
    expect(writes).toEqual([]);
    expect(
      await catalog(
        "SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'platform'::regnamespace AND c.relkind = 'S' " +
          "AND (has_sequence_privilege('velexis_ota_app', c.oid, 'USAGE') OR has_sequence_privilege('velexis_ota_app', c.oid, 'UPDATE'))",
      ),
    ).toEqual([]);
  });

  it("gives velexis_platform_app no privilege on tenant_alpha [X-012 AC5]", async () => {
    const { platformApp } = clients();
    const [schema] = await catalog<{ usage: boolean; create: boolean }>(
      "SELECT has_schema_privilege('velexis_platform_app', $1, 'USAGE') AS usage, " +
        "has_schema_privilege('velexis_platform_app', $1, 'CREATE') AS create",
      [TENANT],
    );
    expect(schema).toEqual({ usage: false, create: false });

    const relations = await catalog(
      "SELECT c.relname AS table, p.privilege FROM pg_class c CROSS JOIN unnest($2::text[]) AS p(privilege) " +
        "WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r','p','v','m','f') " +
        "AND (has_table_privilege('velexis_platform_app', c.oid, p.privilege) " +
        "OR (p.privilege IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege('velexis_platform_app', c.oid, p.privilege)))",
      [TENANT, TABLE_PRIVILEGES],
    );
    expect(relations).toEqual([]);

    // No ACL entry anywhere in the schema names the platform role or PUBLIC.
    const entries = await catalog(
      "SELECT 'schema' AS object FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a " +
        "WHERE n.nspname = $1 AND a.grantee IN (0, 'velexis_platform_app'::regrole) " +
        "UNION ALL SELECT c.relname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a " +
        "WHERE c.relnamespace = $1::regnamespace AND a.grantee IN (0, 'velexis_platform_app'::regrole) " +
        "UNION ALL SELECT c.relname || '.' || att.attname FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid " +
        "CROSS JOIN LATERAL aclexplode(att.attacl) a " +
        "WHERE c.relnamespace = $1::regnamespace AND a.grantee IN (0, 'velexis_platform_app'::regrole) " +
        "UNION ALL SELECT 'default privileges' FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a " +
        "WHERE d.defaclnamespace = $1::regnamespace AND a.grantee IN (0, 'velexis_platform_app'::regrole)",
      [TENANT],
    );
    expect(entries).toEqual([]);

    for (const table of await tablesOf(TENANT)) {
      await expect(
        platformApp.query(`SELECT * FROM ${pg.escapeIdentifier(TENANT)}.${pg.escapeIdentifier(table)}`),
      ).rejects.toMatchObject({ code: "42501", message: `permission denied for schema ${TENANT}` });
    }
  });

  it("lets velexis_platform_app insert into reference.airports [X-012 AC5]", async () => {
    const { platformApp, ota } = clients();
    await platformApp.query("BEGIN");
    try {
      await platformApp.query("INSERT INTO reference.countries (code, name) VALUES ('FR', 'France')");
      const inserted = await platformApp.query(
        "INSERT INTO reference.airports (iata_code, name, country_code) " +
          "VALUES ('CDG', 'Paris Charles de Gaulle', 'FR') RETURNING iata_code",
      );
      expect(inserted.rows).toEqual([{ iata_code: "CDG" }]);
    } finally {
      await platformApp.query("ROLLBACK");
    }
    // The OTA role reads reference data but never writes it.
    await expect(ota.query("SELECT iata_code FROM reference.airports")).resolves.toMatchObject({
      rowCount: 0,
    });
    await expect(
      ota.query(
        "INSERT INTO reference.airports (iata_code, name, country_code) VALUES ('ORY', 'Orly', 'FR')",
      ),
    ).rejects.toMatchObject(denied("airports"));
  });

  it("prints one applied line per file on the first pnpm db:migrate, then nothing on a second run [X-012 AC6]", async () => {
    expect(firstMigrate.map((run) => [run.argv[0], run.code, run.stderr])).toEqual([
      ["platform", 0, ""],
      ["reference", 0, ""],
    ]);
    expect(
      firstMigrate.flatMap((run) => run.events.map((event) => [event.set, event.file, event.status])),
    ).toEqual([
      ["platform", "0001_baseline.sql", "applied"],
      ["platform", MIGRATION_0002.file, "applied"],
      ["platform", MIGRATION_0003.file, "applied"],
      ["platform", MIGRATION_0004.file, "applied"],
      ["platform", MIGRATION_0005.file, "applied"],
      ["platform", MIGRATION_0006.file, "applied"],
      ["platform", MIGRATION_0007.file, "applied"],
      ["platform", MIGRATION_0008.file, "applied"],
      ["platform", MIGRATION_0009.file, "applied"],
      ["platform", MIGRATION_0010.file, "applied"],
      ["platform", "R__ota_read_access.sql", "applied"],
      ["reference", "0001_baseline.sql", "applied"],
    ]);
    // One line per file: every line is one event.
    for (const run of firstMigrate) {
      expect(run.stdout.split("\n").filter((line) => line !== "")).toHaveLength(run.events.length);
    }

    const second = await dbMigrate(migratorUrl);
    expect(second.map((run) => [run.argv[0], run.code, run.stdout, run.stderr])).toEqual([
      ["platform", 0, "", ""],
      ["reference", 0, "", ""],
    ]);
  });
});
