// Migration 0007 on PostgreSQL 16 (PBE-090; ADR-0030 items 7, 8 and 22, PADR-0021 items 2, 4, 6 and 8, conventions
// §9, platform/docs/data-model.md §4.13): the reconciliation role's grants, the supply ledger, the supply cases and
// their append-only events. It must apply to an empty and to a populated database:
//   - empty: the template database of @velexis/testing (the real runner and the real folders on an empty database),
//     cloned here: as velexis_platform_app writes the tables, a second ledger row for the same tenant, environment
//     and supplier order is refused (a live order of the same number is its own row), an account holds a role at most
//     once at a time, a case and its opening are stored once, a
//     case event cannot be updated, deleted or truncated, and every CHECK refuses the rows the code must never write,
//     while the rows the code writes are stored with their defaults;
//   - populated: a new empty database prepared like deploy/postgres/bootstrap.sql, the runner applied to a temporary
//     folder holding the files before 0007 (0001 to 0006 and the repeatable grants), then the rows of today's seeds as
//     velexis_platform_app (an account, an OTA, a Velexis PKFare source with its supply id); then the runner applied
//     to the real folder: 0007 is applied, in one transaction (and after it only the later files of LATER_IDS, which
//     migrate-0008.int.test.ts and migrate-0009.int.test.ts test), it writes no row, the rows before it keep every
//     column, and a ledger row then takes the supply id written before it.
// packages/db's baselines.int.test.ts proves that velexis_ota_app has no privilege on the four tables and that
// velexis_platform_app holds DML from the default privileges, with only SELECT and INSERT on the case events.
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
import {
  insertAccount,
  insertRow,
  insertTenant,
  testId,
  type PlatformInsert,
  type PlatformRow,
} from "../../builders/platform-rows";

const REPO = resolve(__dirname, "..", "..", "..", "..", "..");
const PLATFORM_MIGRATIONS = join(REPO, "platform", "backend", "migrations", "platform");
const SCHEMAS_SQL = join(REPO, "deploy", "postgres", "schemas.sql");
const MIGRATION_ID = "0007_add_reconciliation_tables";
/** The files of the version before 0007. */
const PREVIOUS_FILES = [
  "0001_baseline.sql",
  "0002_add_mvp_platform_deltas.sql",
  "0003_add_billing_customer_attempts.sql",
  "0004_add_plan_price_warnings.sql",
  "0005_add_supplier_registry.sql",
  "0006_add_supplier_accounts.sql",
  "R__ota_read_access.sql",
];
/** The numbered platform migrations after 0007: the real folder holds them, so the upgrade applies them after it. */
const LATER_IDS = [
  "0008_guard_supply_sources",
  "0009_add_tenant_supply_daily_limit",
  "0010_add_supply_rules",
] as const;
/** The four tables of 0007. */
const TABLES = ["platform_staff_roles", "supply_ledger", "supply_cases", "supply_case_events"] as const;
/** A booking id of the OTA's schema, as a value (no platform foreign key reaches a tenant schema). */
const BOOKING_ID = "bkg_01JATESTRW0000000000000901";

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

const adminUrl = testDatabaseAdminUrl();

function pool(url: string): Pool {
  return createPool(url, {
    applicationName: "platform-int-migrate-0007",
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

/** A new empty database prepared like deploy/postgres/bootstrap.sql (as migrate-0006.int.test.ts prepares one). */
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

const rowsOf = async (db: Pool, text: string, values: unknown[] = []): Promise<Row[]> =>
  (await db.query(text, values)).rows as Row[];

/** The rejection of a constraint violation: SQLSTATE `code` and the constraint's name. */
const violates = (code: "23503" | "23505" | "23514", constraint: string) => ({ code, constraint });
/** The rejection of a statement the role holds no privilege for. */
const denied = (table: string) => ({ code: "42501", message: `permission denied for table ${table}` });

/** Runs `fn` in a transaction of `db` that is always rolled back, so a check leaves no row behind. */
async function rolledBack(db: Pool, fn: (client: Pool) => Promise<void>): Promise<void> {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    await fn(client as unknown as Pool);
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true;
    }
    client.release(broken);
  }
}

/** A Velexis PKFare source of `environment` (test by default) and its supply id, written by velexis_platform_app. */
async function insertSourceWithId(
  db: Pool,
  n: number,
  environment: "test" | "live" = "test",
): Promise<{ sourceId: string; supplyId: string }> {
  const source = await insertRow(db, "supply_sources", {
    id: testId("ssr", n),
    supplier_id: "pkfare",
    environment,
    credential_source: "velexis",
  });
  const supplyId = `sup_${String(n).padStart(16, "0")}`;
  await insertRow(db, "supply_source_ids", { supply_id: supplyId, supply_source_id: source.id });
  return { sourceId: source.id, supplyId };
}

/** A ledger row of a paid supplier order, as PBE-092's consumer writes it from a fact `paid` with sequence 2. */
function ledgerRow(
  n: number,
  tenantId: string,
  supplyId: string,
  overrides: Partial<PlatformInsert<"supply_ledger">> = {},
): PlatformInsert<"supply_ledger"> {
  return {
    id: testId("sld", n),
    tenant_id: tenantId,
    environment: "test",
    booking_id: BOOKING_ID,
    booking_reference: "VX7K2M",
    supply_id: supplyId,
    supplier_order_ref: `PKF-${n}`,
    status: "paid",
    cost_price: "412.50",
    cost_price_currency: "USD",
    expected_debit: "398.20",
    expected_debit_currency: "USD",
    ordered_at: new Date("2026-11-28T09:00:00.000Z"),
    paid_at: new Date("2026-11-28T09:01:00.000Z"),
    last_sequence: 2,
    ...overrides,
  };
}

describe("migration 0007 on an empty database", () => {
  let clone: TestDatabase;
  let migrator: Pool;
  let platformApp: Pool;
  let staff: PlatformRow<"accounts">;
  let holder: PlatformRow<"accounts">;
  let other: PlatformRow<"accounts">;
  let tenant: PlatformRow<"tenants">;
  let otherTenant: PlatformRow<"tenants">;
  let supplyId: string;
  let liveSupplyId: string;

  beforeAll(async () => {
    clone = await createTestDatabase();
    migrator = pool(clone.urlFor("migrator"));
    platformApp = pool(clone.urlFor("platform"));
    staff = await insertAccount(platformApp, { is_platform_admin: true });
    holder = await insertAccount(platformApp);
    other = await insertAccount(platformApp);
    tenant = await insertTenant(platformApp);
    otherTenant = await insertTenant(platformApp);
    ({ supplyId } = await insertSourceWithId(platformApp, 1));
    ({ supplyId: liveSupplyId } = await insertSourceWithId(platformApp, 2, "live"));
  });

  afterAll(async () => {
    await Promise.all([migrator?.end(), platformApp?.end()]);
    await clone?.drop();
  });

  /** A grant of the reconciliation role to `account` by the platform admin. */
  const grantRow = (
    n: number,
    account: PlatformRow<"accounts">,
    overrides: Partial<PlatformInsert<"platform_staff_roles">> = {},
  ): PlatformInsert<"platform_staff_roles"> => ({
    id: testId("psr", n),
    account_id: account.id,
    role: "reconciliation",
    granted_by_account_id: staff.id,
    grant_reason: "Works the supplier cases",
    ...overrides,
  });

  /** A case "paid and not ticketed" on BOOKING_ID, as PBE-092 writes it from a supply.case_opened. */
  const caseRow = (
    n: number,
    overrides: Partial<PlatformInsert<"supply_cases">> = {},
  ): PlatformInsert<"supply_cases"> => ({
    id: testId("scs", n),
    tenant_id: tenant.id,
    environment: "test",
    booking_id: BOOKING_ID,
    kind: "paid_not_ticketed",
    opened_at: new Date("2026-11-28T10:00:00.000Z"),
    ...overrides,
  });

  it("[PBE-090 AC1] is in the ledger as an expand migration and creates the four tables empty", async () => {
    expect(
      await rowsOf(
        migrator,
        "SELECT id, phase, status, checksum FROM platform.schema_migrations WHERE id = $1",
        [MIGRATION_ID],
      ),
    ).toEqual([
      {
        id: MIGRATION_ID,
        phase: "expand",
        status: "applied",
        checksum: await sha256(join(PLATFORM_MIGRATIONS, `${MIGRATION_ID}.sql`)),
      },
    ]);
    for (const table of TABLES) {
      expect(await rowsOf(migrator, `SELECT count(*)::int AS rows FROM platform.${table}`)).toEqual([
        { rows: 0 },
      ]);
    }
  });

  it("[PBE-090 AC4] has no column that holds a traveller's name, contact or document number", async () => {
    const columns = await rowsOf(
      migrator,
      "SELECT table_name AS table, column_name AS column FROM information_schema.columns " +
        "WHERE table_schema = 'platform' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position",
      [TABLES],
    );
    expect(columns).toHaveLength(59);
    expect(
      columns.filter(({ column }) =>
        /name|mail|phone|contact|address|passport|document|birth|nationality|traveller|passenger|card/.test(
          String(column),
        ),
      ),
    ).toEqual([]);
  });

  it("[PBE-090 AC3] stores a grant with its defaults and lets an account hold a role at most once at a time", async () => {
    await rolledBack(platformApp, async (tx) => {
      const first = await insertRow(tx, "platform_staff_roles", grantRow(10, holder));
      expect(first).toMatchObject({
        role: "reconciliation",
        granted_by_account_id: staff.id,
        revoked_at: null,
        revoked_by_account_id: null,
      });
      expect(first.granted_at).toBeInstanceOf(Date);
      // A second current grant of the same role to the same account is refused.
      await expect(insertRow(tx, "platform_staff_roles", grantRow(11, holder))).rejects.toMatchObject(
        violates("23505", "platform_staff_roles_current_uq"),
      );
    });
    await rolledBack(platformApp, async (tx) => {
      // Another account may hold the role at the same time.
      await insertRow(tx, "platform_staff_roles", grantRow(12, holder));
      await expect(insertRow(tx, "platform_staff_roles", grantRow(13, other))).resolves.toMatchObject({
        account_id: other.id,
      });
      // Once revoked, the row stays and the account may get the role again; still one current grant.
      await tx.query(
        "UPDATE platform.platform_staff_roles SET revoked_at = now(), revoked_by_account_id = $1 WHERE id = $2",
        [staff.id, testId("psr", 12)],
      );
      await expect(insertRow(tx, "platform_staff_roles", grantRow(14, holder))).resolves.toMatchObject({
        revoked_at: null,
      });
      expect(
        await rowsOf(
          tx,
          "SELECT id, revoked_at IS NULL AS current FROM platform.platform_staff_roles WHERE account_id = $1 " +
            "ORDER BY id",
          [holder.id],
        ),
      ).toEqual([
        { id: testId("psr", 12), current: false },
        { id: testId("psr", 14), current: true },
      ]);
      // Still one current grant: a second one is refused (the last statement, as it aborts the transaction).
      await expect(insertRow(tx, "platform_staff_roles", grantRow(15, holder))).rejects.toMatchObject(
        violates("23505", "platform_staff_roles_current_uq"),
      );
    });
  });

  it("[PBE-090 AC3] refuses a grant whose id, role, reason, revoke or accounts the code must never write", async () => {
    const refusals: ReadonlyArray<
      readonly [Partial<PlatformInsert<"platform_staff_roles">>, string, string]
    > = [
      [{ id: testId("acc", 20) }, "23514", "platform_staff_roles_id_check"],
      [{ role: "platform_admin" }, "23514", "platform_staff_roles_role_ck"],
      [{ grant_reason: "why" }, "23514", "platform_staff_roles_grant_reason_ck"],
      [{ grant_reason: "x".repeat(501) }, "23514", "platform_staff_roles_grant_reason_ck"],
      [{ revoked_at: new Date() }, "23514", "platform_staff_roles_revoke_ck"],
      [{ revoked_by_account_id: staff.id }, "23514", "platform_staff_roles_revoke_ck"],
      [
        {
          granted_at: new Date("2026-11-28T10:00:00.000Z"),
          revoked_at: new Date("2026-11-28T09:59:59.000Z"),
          revoked_by_account_id: staff.id,
        },
        "23514",
        "platform_staff_roles_revoke_order_ck",
      ],
      [{ account_id: testId("acc", 999) }, "23503", "platform_staff_roles_account_id_fkey"],
      [
        { granted_by_account_id: testId("acc", 999) },
        "23503",
        "platform_staff_roles_granted_by_account_id_fkey",
      ],
      [
        {
          granted_at: new Date("2026-11-28T10:00:00.000Z"),
          revoked_at: new Date("2026-11-28T11:00:00.000Z"),
          revoked_by_account_id: testId("acc", 999),
        },
        "23503",
        "platform_staff_roles_revoked_by_account_id_fkey",
      ],
    ];
    for (const [overrides, code, constraint] of refusals) {
      await rolledBack(platformApp, async (tx) => {
        await expect(
          insertRow(tx, "platform_staff_roles", grantRow(20, holder, overrides)),
        ).rejects.toMatchObject(violates(code as "23503" | "23514", constraint));
      });
    }
  });

  it("[PBE-090 AC3] stores a ledger row and refuses a second row for the same tenant, environment and supplier order", async () => {
    await rolledBack(platformApp, async (tx) => {
      const row = await insertRow(tx, "supply_ledger", ledgerRow(30, tenant.id, supplyId));
      expect(row).toMatchObject({
        status: "paid",
        cost_price: "412.50",
        reported_debit: null,
        reported_debit_currency: null,
        reimbursements: null,
        ticketed_at: null,
        last_sequence: 2,
        version: 1,
      });
      // The same order of the same OTA in the same environment again, even for another booking or reference.
      await expect(
        insertRow(
          tx,
          "supply_ledger",
          ledgerRow(31, tenant.id, supplyId, {
            supplier_order_ref: "PKF-30",
            booking_id: "bkg_01JATESTRW0000000000000902",
            booking_reference: "QZ8P3N",
          }),
        ),
      ).rejects.toMatchObject(violates("23505", "supply_ledger_order_uq"));
    });
    await rolledBack(platformApp, async (tx) => {
      await insertRow(tx, "supply_ledger", ledgerRow(37, tenant.id, supplyId));
      // A live order with the same number as a test order is its own row: test and live never share a row.
      await expect(
        insertRow(
          tx,
          "supply_ledger",
          ledgerRow(38, tenant.id, liveSupplyId, {
            supplier_order_ref: "PKF-37",
            booking_id: "bkg_01JATESTRW0000000000000903",
            environment: "live",
          }),
        ),
      ).resolves.toMatchObject({ environment: "live", supplier_order_ref: "PKF-37" });
      expect(
        await rowsOf(
          tx,
          "SELECT environment FROM platform.supply_ledger WHERE tenant_id = $1 AND supplier_order_ref = 'PKF-37' " +
            "ORDER BY environment",
          [tenant.id],
        ),
      ).toEqual([{ environment: "live" }, { environment: "test" }]);
      // A second live row of that order is refused.
      await expect(
        insertRow(
          tx,
          "supply_ledger",
          ledgerRow(39, tenant.id, liveSupplyId, { supplier_order_ref: "PKF-37", environment: "live" }),
        ),
      ).rejects.toMatchObject(violates("23505", "supply_ledger_order_uq"));
    });
    await rolledBack(platformApp, async (tx) => {
      await insertRow(tx, "supply_ledger", ledgerRow(32, tenant.id, supplyId));
      // Another OTA's order with the same number is its own row; another order of the same booking too.
      await expect(
        insertRow(
          tx,
          "supply_ledger",
          ledgerRow(33, otherTenant.id, supplyId, { supplier_order_ref: "PKF-32" }),
        ),
      ).resolves.toMatchObject({ tenant_id: otherTenant.id });
      await expect(insertRow(tx, "supply_ledger", ledgerRow(34, tenant.id, supplyId))).resolves.toMatchObject(
        {
          booking_id: BOOKING_ID,
        },
      );
      // PBE-092's upsert: a fact with a lower sequence changes nothing, a higher one replaces the values.
      const upsert =
        "INSERT INTO platform.supply_ledger (id, tenant_id, environment, booking_id, booking_reference, supply_id, " +
        "supplier_order_ref, status, ordered_at, ticketed_at, last_sequence) " +
        "VALUES ($1, $2, 'test', $3, 'VX7K2M', $4, 'PKF-32', $5, now(), $6, $7) " +
        "ON CONFLICT (tenant_id, environment, supplier_order_ref) DO UPDATE SET status = EXCLUDED.status, " +
        "ticketed_at = COALESCE(EXCLUDED.ticketed_at, supply_ledger.ticketed_at), " +
        "last_sequence = EXCLUDED.last_sequence, version = supply_ledger.version + 1 " +
        "WHERE supply_ledger.last_sequence < EXCLUDED.last_sequence";
      await tx.query(upsert, [testId("sld", 35), tenant.id, BOOKING_ID, supplyId, "created", null, 1]);
      await tx.query(upsert, [testId("sld", 36), tenant.id, BOOKING_ID, supplyId, "ticketed", new Date(), 3]);
      expect(
        await rowsOf(
          tx,
          "SELECT id, status, last_sequence, version FROM platform.supply_ledger " +
            "WHERE tenant_id = $1 AND supplier_order_ref = 'PKF-32'",
          [tenant.id],
        ),
      ).toEqual([{ id: testId("sld", 32), status: "ticketed", last_sequence: 3, version: 2 }]);
    });
  });

  it("[PBE-090 AC3] refuses a ledger row whose status, amounts, dates, sequence, supply id or tenant the code must never write", async () => {
    const refusals: ReadonlyArray<readonly [Partial<PlatformInsert<"supply_ledger">>, string, string]> = [
      [{ id: testId("ssr", 40) }, "23514", "supply_ledger_id_check"],
      [{ environment: "prod" }, "23514", "supply_ledger_environment_check"],
      [{ status: "refunded", paid_at: null }, "23514", "supply_ledger_status_ck"],
      [{ cost_price_currency: null }, "23514", "supply_ledger_cost_price_ck"],
      [{ cost_price: "-0.01" }, "23514", "supply_ledger_cost_price_ck"],
      [{ cost_price_currency: "usd" }, "23514", "supply_ledger_cost_price_ck"],
      [{ expected_debit: null }, "23514", "supply_ledger_expected_debit_ck"],
      [{ reported_debit: "398.20" }, "23514", "supply_ledger_reported_debit_ck"],
      [
        { reported_debit: "-1.00", reported_debit_currency: "USD" },
        "23514",
        "supply_ledger_reported_debit_ck",
      ],
      [{ reimbursements_currency: "EUR" }, "23514", "supply_ledger_reimbursements_ck"],
      [
        { reimbursements: "10.00", reimbursements_currency: "E1R" },
        "23514",
        "supply_ledger_reimbursements_ck",
      ],
      // The status's fact has its date: a paid row without paid_at, a ticketed one without ticketed_at.
      [{ paid_at: null }, "23514", "supply_ledger_status_date_ck"],
      [{ status: "ticketed" }, "23514", "supply_ledger_status_date_ck"],
      [{ status: "reimbursed" }, "23514", "supply_ledger_status_date_ck"],
      [{ last_sequence: 0 }, "23514", "supply_ledger_last_sequence_ck"],
      [{ supply_id: "sup_9999999999999999" }, "23503", "supply_ledger_supply_id_fkey"],
      [{ tenant_id: testId("ten", 999) }, "23503", "supply_ledger_tenant_id_fkey"],
    ];
    for (const [overrides, code, constraint] of refusals) {
      await rolledBack(platformApp, async (tx) => {
        await expect(
          insertRow(tx, "supply_ledger", ledgerRow(40, tenant.id, supplyId, overrides)),
        ).rejects.toMatchObject(violates(code as "23503" | "23514", constraint));
      });
    }
    // Each status with its date is stored.
    for (const [status, column] of [
      ["created", "ordered_at"],
      ["cancelled", "cancelled_at"],
      ["reimbursed", "reimbursed_at"],
    ] as const) {
      await rolledBack(platformApp, async (tx) => {
        await expect(
          insertRow(
            tx,
            "supply_ledger",
            ledgerRow(41, tenant.id, supplyId, {
              status,
              paid_at: null,
              ...({ [column]: new Date() } as Partial<PlatformInsert<"supply_ledger">>),
            }),
          ),
        ).resolves.toMatchObject({ status });
      });
    }
  });

  it("[PBE-090 AC3] stores a case once per opening, with its defaults, and only an order-unknown case stores an order", async () => {
    await rolledBack(platformApp, async (tx) => {
      const opened = await insertRow(tx, "supply_cases", caseRow(50));
      expect(opened).toMatchObject({
        state: "open",
        due_at: null,
        taken_by_account_id: null,
        escalated_at: null,
        order_outcome: null,
        supplier_order_ref: null,
        version: 1,
      });
      // A second delivery of the same supply.case_opened is refused, and PBE-092's insert adds nothing.
      await expect(insertRow(tx, "supply_cases", caseRow(51))).rejects.toMatchObject(
        violates("23505", "supply_cases_opening_uq"),
      );
    });
    await rolledBack(platformApp, async (tx) => {
      await insertRow(tx, "supply_cases", caseRow(52));
      const again = await tx.query(
        "INSERT INTO platform.supply_cases (id, tenant_id, environment, booking_id, kind, opened_at) " +
          "VALUES ($1, $2, 'test', $3, 'paid_not_ticketed', $4) ON CONFLICT DO NOTHING RETURNING id",
        [testId("scs", 53), tenant.id, BOOKING_ID, new Date("2026-11-28T10:00:00.000Z")],
      );
      expect(again.rows).toEqual([]);
      // Another kind, or a later opening, of the same booking is a case of its own.
      await insertRow(tx, "supply_cases", caseRow(54, { kind: "order_unknown" }));
      await insertRow(tx, "supply_cases", caseRow(55, { opened_at: new Date("2026-11-29T10:00:00.000Z") }));
      expect(
        await rowsOf(tx, "SELECT count(*)::int AS cases FROM platform.supply_cases WHERE booking_id = $1", [
          BOOKING_ID,
        ]),
      ).toEqual([{ cases: 3 }]);
      // The outcome of "order unknown": the order number found, or no order.
      await expect(
        tx.query(
          "UPDATE platform.supply_cases SET state = 'outcome_recorded', order_outcome = 'found', " +
            "supplier_order_ref = 'PKF-1001', taken_by_account_id = $1, taken_at = now() WHERE id = $2 RETURNING id",
          [holder.id, testId("scs", 54)],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
    });
    const refusals: ReadonlyArray<readonly [Partial<PlatformInsert<"supply_cases">>, string, string]> = [
      [{ id: testId("sld", 56) }, "23514", "supply_cases_id_check"],
      [{ environment: "prod" }, "23514", "supply_cases_environment_check"],
      [{ kind: "refund" }, "23514", "supply_cases_kind_ck"],
      [{ state: "escalated" }, "23514", "supply_cases_state_ck"],
      [{ taken_by_account_id: holder.id }, "23514", "supply_cases_taken_ck"],
      [{ taken_at: new Date() }, "23514", "supply_cases_taken_ck"],
      [{ kind: "order_unknown", order_outcome: "lost" }, "23514", "supply_cases_order_outcome_ck"],
      // Another kind stores no order; "order unknown" stores one only when found.
      [{ order_outcome: "found", supplier_order_ref: "PKF-1002" }, "23514", "supply_cases_order_ck"],
      [{ supplier_order_ref: "PKF-1003" }, "23514", "supply_cases_order_ck"],
      [{ kind: "order_unknown", order_outcome: "found" }, "23514", "supply_cases_order_ck"],
      [
        { kind: "order_unknown", order_outcome: "no_order", supplier_order_ref: "PKF-1004" },
        "23514",
        "supply_cases_order_ck",
      ],
      [
        { taken_by_account_id: testId("acc", 999), taken_at: new Date() },
        "23503",
        "supply_cases_taken_by_account_id_fkey",
      ],
      [{ tenant_id: testId("ten", 999) }, "23503", "supply_cases_tenant_id_fkey"],
    ];
    for (const [overrides, code, constraint] of refusals) {
      await rolledBack(platformApp, async (tx) => {
        await expect(insertRow(tx, "supply_cases", caseRow(56, overrides))).rejects.toMatchObject(
          violates(code as "23503" | "23514", constraint),
        );
      });
    }
    await rolledBack(platformApp, async (tx) => {
      await expect(
        insertRow(tx, "supply_cases", caseRow(57, { kind: "order_unknown", order_outcome: "no_order" })),
      ).resolves.toMatchObject({ order_outcome: "no_order", supplier_order_ref: null });
    });
  });

  it("[PBE-090 AC3] keeps the case events append-only: the platform role inserts and reads a step, and cannot update, delete or truncate one", async () => {
    const opened = await insertRow(platformApp, "supply_cases", caseRow(60));
    const event = await insertRow(platformApp, "supply_case_events", {
      id: testId("sce", 60),
      supply_case_id: opened.id,
      step: "opened",
      actor_type: "ota",
      occurred_at: opened.opened_at,
    });
    const quote = await insertRow(platformApp, "supply_case_events", {
      id: testId("sce", 61),
      supply_case_id: opened.id,
      step: "quoted",
      actor_type: "account",
      actor_account_id: holder.id,
      occurred_at: new Date("2026-11-28T11:00:00.000Z"),
      amount: "350.00",
      currency: "USD",
      note: "Refund quote from the supplier",
    });
    expect(quote).toMatchObject({ amount: "350.00", currency: "USD", actor_account_id: holder.id });
    expect(
      await rowsOf(
        platformApp,
        "SELECT id, step FROM platform.supply_case_events WHERE supply_case_id = $1 ORDER BY occurred_at",
        [opened.id],
      ),
    ).toEqual([
      { id: event.id, step: "opened" },
      { id: quote.id, step: "quoted" },
    ]);

    await expect(
      platformApp.query("UPDATE platform.supply_case_events SET note = 'changed afterwards' WHERE id = $1", [
        quote.id,
      ]),
    ).rejects.toMatchObject(denied("supply_case_events"));
    await expect(
      platformApp.query("UPDATE platform.supply_case_events SET note = note WHERE false"),
    ).rejects.toMatchObject(denied("supply_case_events"));
    await expect(
      platformApp.query("DELETE FROM platform.supply_case_events WHERE id = $1", [event.id]),
    ).rejects.toMatchObject(denied("supply_case_events"));
    await expect(platformApp.query("TRUNCATE platform.supply_case_events")).rejects.toMatchObject(
      denied("supply_case_events"),
    );
    // The same statements are valid as the owner, so the refusal is the privilege (velexis_migrator owns the table).
    await rolledBack(migrator, async (tx) => {
      await expect(
        tx.query("UPDATE platform.supply_case_events SET note = 'changed afterwards' WHERE id = $1", [
          quote.id,
        ]),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(
        tx.query("DELETE FROM platform.supply_case_events WHERE id = $1", [event.id]),
      ).resolves.toMatchObject({ rowCount: 1 });
    });
    // Both steps are still there, unchanged, and a case with steps is not deleted.
    expect(
      await rowsOf(
        platformApp,
        "SELECT id, note FROM platform.supply_case_events WHERE supply_case_id = $1 ORDER BY id",
        [opened.id],
      ),
    ).toEqual([
      { id: event.id, note: null },
      { id: quote.id, note: "Refund quote from the supplier" },
    ]);
    await expect(
      platformApp.query("DELETE FROM platform.supply_cases WHERE id = $1", [opened.id]),
    ).rejects.toMatchObject(violates("23503", "supply_case_events_supply_case_id_fkey"));
  });

  it("[PBE-090 AC3] refuses a case event whose step, actor, amount or note the code must never write, and a second opening", async () => {
    const opened = await insertRow(
      platformApp,
      "supply_cases",
      caseRow(70, { opened_at: new Date("2026-11-30T10:00:00.000Z") }),
    );
    await insertRow(platformApp, "supply_case_events", {
      id: testId("sce", 70),
      supply_case_id: opened.id,
      step: "opened",
      actor_type: "ota",
      occurred_at: opened.opened_at,
    });
    const step = (
      overrides: Partial<PlatformInsert<"supply_case_events">>,
    ): PlatformInsert<"supply_case_events"> => ({
      id: testId("sce", 71),
      supply_case_id: opened.id,
      step: "note",
      actor_type: "account",
      actor_account_id: holder.id,
      occurred_at: new Date("2026-11-28T12:00:00.000Z"),
      note: "Called the supplier",
      ...overrides,
    });
    const refusals: ReadonlyArray<readonly [Partial<PlatformInsert<"supply_case_events">>, string, string]> =
      [
        [{ id: testId("scs", 71) }, "23514", "supply_case_events_id_check"],
        [{ step: "deleted" }, "23514", "supply_case_events_step_ck"],
        [
          { actor_type: "platform_admin", actor_account_id: null },
          "23514",
          "supply_case_events_actor_type_ck",
        ],
        [{ actor_account_id: null }, "23514", "supply_case_events_actor_ck"],
        [{ actor_type: "system" }, "23514", "supply_case_events_actor_ck"],
        [{ amount: "10.00" }, "23514", "supply_case_events_amount_ck"],
        [{ currency: "USD" }, "23514", "supply_case_events_amount_ck"],
        [{ amount: "-10.00", currency: "USD" }, "23514", "supply_case_events_amount_ck"],
        [{ amount: "10.00", currency: "us" }, "23514", "supply_case_events_amount_ck"],
        [{ note: "" }, "23514", "supply_case_events_note_ck"],
        [{ note: "x".repeat(2001) }, "23514", "supply_case_events_note_ck"],
        [{ supply_case_id: testId("scs", 999) }, "23503", "supply_case_events_supply_case_id_fkey"],
        [{ actor_account_id: testId("acc", 999) }, "23503", "supply_case_events_actor_account_id_fkey"],
        [
          { step: "opened", actor_type: "ota", actor_account_id: null },
          "23505",
          "supply_case_events_opened_uq",
        ],
      ];
    for (const [overrides, code, constraint] of refusals) {
      await rolledBack(platformApp, async (tx) => {
        await expect(insertRow(tx, "supply_case_events", step(overrides))).rejects.toMatchObject(
          violates(code as "23503" | "23505" | "23514", constraint),
        );
      });
    }
    // The platform's own job writes an overdue step without an account; a note may run to 2,000 characters.
    await rolledBack(platformApp, async (tx) => {
      await expect(
        insertRow(
          tx,
          "supply_case_events",
          step({ step: "overdue", actor_type: "system", actor_account_id: null }),
        ),
      ).resolves.toMatchObject({ actor_type: "system" });
      await expect(
        insertRow(tx, "supply_case_events", step({ id: testId("sce", 72), note: "x".repeat(2000) })),
      ).resolves.toMatchObject({ step: "note" });
    });
  });
});

describe("migration 0007 as an upgrade from 0006 holding the rows of today's seeds", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let previousRun: RunMigrationsResult;
  let upgradeRun: RunMigrationsResult;
  let migrator: Pool;
  let platformApp: Pool;
  let tenantId: string;
  let supplyId: string;
  let before: Record<string, Row[]>;

  /** Every row of the tables the seeds wrote, in id order. */
  const snapshot = async (): Promise<Record<string, Row[]>> => ({
    accounts: await rowsOf(platformApp, "SELECT * FROM platform.accounts ORDER BY id"),
    tenants: await rowsOf(platformApp, "SELECT * FROM platform.tenants ORDER BY id"),
    supply_sources: await rowsOf(platformApp, "SELECT * FROM platform.supply_sources ORDER BY id"),
    supply_source_ids: await rowsOf(
      platformApp,
      "SELECT * FROM platform.supply_source_ids ORDER BY supply_id",
    ),
  });

  beforeAll(async () => {
    name = await createEmptyDatabase();
    const migratorUrl = databaseUrl(adminUrl, name, TEST_ROLES.migrator);
    migrator = pool(migratorUrl);
    platformApp = pool(databaseUrl(adminUrl, name, TEST_ROLES.platform));

    previousDir = await mkdtemp(join(tmpdir(), "velexis-pbe090-0006-"));
    await copyPreviousMigrations(PLATFORM_MIGRATIONS, PREVIOUS_FILES, previousDir);
    previousRun = await runMigrations({ set: "platform", dir: previousDir, url: migratorUrl });

    // A platform admin, an OTA and a Velexis PKFare source with its supply id, as the seeds write them.
    await insertAccount(platformApp, { is_platform_admin: true });
    tenantId = (await insertTenant(platformApp, { key: "demo" })).id;
    ({ supplyId } = await insertSourceWithId(platformApp, 100));

    before = await snapshot();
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

  it("[PBE-090 AC1] applies 0007 on top of 0006 (then only the later files), in one transaction, and writes no row", async () => {
    expect(previousRun.applied.map((event) => event.id)).toEqual([
      "0001_baseline",
      "0002_add_mvp_platform_deltas",
      "0003_add_billing_customer_attempts",
      "0004_add_plan_price_warnings",
      "0005_add_supplier_registry",
      "0006_add_supplier_accounts",
      "R__ota_read_access",
    ]);
    // 0007 first, then only the later numbered files (LATER_IDS, which migrate-0008.int.test.ts and
    // migrate-0009.int.test.ts test), then the repeatable grants again (ruling T: PBE-088 grants the tables of 0010 in
    // them, so the previous version's file is copied without that grant and differs).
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
    // The four tables and the ledger row were written by one transaction.
    const xids = await rowsOf(
      migrator,
      "SELECT xmin::text AS xid FROM pg_class WHERE oid = ANY(ARRAY['platform.platform_staff_roles', " +
        "'platform.supply_ledger', 'platform.supply_cases', 'platform.supply_case_events']::regclass[]) UNION " +
        "SELECT xmin::text FROM platform.schema_migrations WHERE id = $1",
      [MIGRATION_ID],
    );
    expect(xids).toHaveLength(1);
    for (const table of TABLES) {
      expect(await rowsOf(platformApp, `SELECT count(*)::int AS rows FROM platform.${table}`)).toEqual([
        { rows: 0 },
      ]);
    }
  });

  it("[PBE-090 AC1] keeps every row written before it, every column, version and updated_at", async () => {
    expect(before["supply_source_ids"]).toHaveLength(1);
    // A later file of the same upgrade (0009, PBE-082) adds the OTA's daily limit to tenants, at its default 0.
    expect(await snapshot()).toEqual({
      ...before,
      tenants: (before["tenants"] ?? []).map((row) => ({ ...row, supply_daily_limit_minor: "0" })),
    });
  });

  it("[PBE-090 AC1] then takes a ledger row on the supply id written before it, once per supplier order", async () => {
    await rolledBack(platformApp, async (tx) => {
      await expect(insertRow(tx, "supply_ledger", ledgerRow(101, tenantId, supplyId))).resolves.toMatchObject(
        {
          supply_id: supplyId,
        },
      );
      await expect(
        insertRow(tx, "supply_ledger", ledgerRow(102, tenantId, supplyId, { supplier_order_ref: "PKF-101" })),
      ).rejects.toMatchObject(violates("23505", "supply_ledger_order_uq"));
    });
  });

  it("[PBE-090 AC1] applies nothing on a second run", async () => {
    if (name === undefined) {
      throw new Error("beforeAll did not create the database");
    }
    const again = await runMigrations({
      set: "platform",
      dir: PLATFORM_MIGRATIONS,
      url: databaseUrl(adminUrl, name, TEST_ROLES.migrator),
    });
    expect(again.applied).toEqual([]);
  });
});
