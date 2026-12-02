// Migration 0006 on PostgreSQL 16 (PBE-079; ADR-0030 item 5, PADR-0020 items 6, 7 and 13, conventions §9,
// platform/docs/data-model.md §4.12): Velexis's supplier accounts and their wallet readings. It must apply to an empty
// and to a populated database:
//   - empty: the template database of @velexis/testing (the real runner and the real folders on an empty database),
//     cloned here: every CHECK, the composite foreign key on the account's supply source, the one account per supplier
//     and environment and the readings' foreign key refuse the rows the code must never write, as
//     velexis_platform_app writes the tables, and the rows the code writes are stored with their defaults;
//   - populated: a new empty database prepared like deploy/postgres/bootstrap.sql, the runner applied to a temporary
//     folder holding the files before 0006 (0001 to 0005 and the repeatable grants), then the rows of today's seeds as
//     velexis_platform_app (a Velexis Amadeus account with its source, an OTA's velexis connection on it, and a
//     Velexis PKFare source without an account); then the runner applied to the real folder: 0006 is applied, in one
//     transaction (and after it the later files of LATER_IDS, which migrate-0007.int.test.ts tests), it writes no
//     row, the rows before it keep every column, and an account can then be added on the PKFare source.
// packages/db's baselines.int.test.ts proves the grants and denials of velexis_ota_app on both tables, and
// test/integration/secrets/rewrap.int.test.ts the re-wrap of both ciphertext columns.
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
  insertAmadeusAccount,
  insertRow,
  insertSupplierConnection,
  insertTenant,
  PLACEHOLDER_KEK_ID,
  testId,
  velexisSource,
  type PlatformInsert,
  type PlatformRow,
} from "../../builders/platform-rows";

const REPO = resolve(__dirname, "..", "..", "..", "..", "..");
const PLATFORM_MIGRATIONS = join(REPO, "platform", "backend", "migrations", "platform");
const SCHEMAS_SQL = join(REPO, "deploy", "postgres", "schemas.sql");
const MIGRATION_ID = "0006_add_supplier_accounts";
/** The files of the version before 0006. */
const PREVIOUS_FILES = [
  "0001_baseline.sql",
  "0002_add_mvp_platform_deltas.sql",
  "0003_add_billing_customer_attempts.sql",
  "0004_add_plan_price_warnings.sql",
  "0005_add_supplier_registry.sql",
  "R__ota_read_access.sql",
];
/** The numbered platform migrations after 0006: the real folder holds them, so the upgrade applies them after it. */
const LATER_IDS = [
  "0007_add_reconciliation_tables",
  "0008_guard_supply_sources",
  "0009_add_tenant_supply_daily_limit",
  "0010_add_supply_rules",
] as const;
/** The fake's loopback address of development and CI, as X-065's seed writes the host column. */
const FAKE_HOST = "http://127.0.0.1:4910";

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

const adminUrl = testDatabaseAdminUrl();

function pool(url: string): Pool {
  return createPool(url, {
    applicationName: "platform-int-migrate-0006",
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

/** A new empty database prepared like deploy/postgres/bootstrap.sql (as migrate-0005.int.test.ts prepares one). */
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

/** Bytes for a ciphertext column: a placeholder, no envelope and no secret. */
const placeholder = (what: string): Buffer => Buffer.from(`placeholder ${what}, not an envelope`, "utf8");

/** A supply source written by velexis_platform_app. */
async function insertSource(
  db: Pool,
  n: number,
  source: { supplier_id: string; environment: string; credential_source: string; tenant_id?: string | null },
): Promise<PlatformRow<"supply_sources">> {
  return insertRow(db, "supply_sources", { id: testId("ssr", n), ...source });
}

/** A Velexis supplier account of PKFare on `source`, with the legacy key only, as PBE-084's create writes it. */
function accountRow(
  n: number,
  source: Pick<PlatformRow<"supply_sources">, "id" | "supplier_id" | "environment">,
  overrides: Partial<PlatformInsert<"supplier_accounts">> = {},
): PlatformInsert<"supplier_accounts"> {
  return {
    id: testId("sac", n),
    supplier_id: source.supplier_id,
    environment: source.environment,
    host: FAKE_HOST,
    partner_id: `partner-${n}`,
    partner_key_ciphertext: placeholder("partner key"),
    encryption_key_id: PLACEHOLDER_KEK_ID,
    supply_source_id: source.id,
    ...overrides,
  };
}

describe("migration 0006 on an empty database", () => {
  let clone: TestDatabase;
  let migrator: Pool;
  let platformApp: Pool;
  /** Velexis sources: PKFare in test and in live, Amadeus in test. */
  let sources: {
    pkfareTest: PlatformRow<"supply_sources">;
    pkfareLive: PlatformRow<"supply_sources">;
    amadeusTest: PlatformRow<"supply_sources">;
  };

  beforeAll(async () => {
    clone = await createTestDatabase();
    migrator = pool(clone.urlFor("migrator"));
    platformApp = pool(clone.urlFor("platform"));
    sources = {
      pkfareTest: await insertSource(platformApp, 1, {
        supplier_id: "pkfare",
        environment: "test",
        credential_source: "velexis",
      }),
      pkfareLive: await insertSource(platformApp, 2, {
        supplier_id: "pkfare",
        environment: "live",
        credential_source: "velexis",
      }),
      amadeusTest: await insertSource(platformApp, 3, {
        supplier_id: "amadeus",
        environment: "test",
        credential_source: "velexis",
      }),
    };
  });

  afterAll(async () => {
    await Promise.all([migrator?.end(), platformApp?.end()]);
    await clone?.drop();
  });

  /** Inserts the account in a transaction that is rolled back, so each check starts from the same rows. */
  const insertAccountRolledBack = async (
    row: PlatformInsert<"supplier_accounts">,
  ): Promise<PlatformRow<"supplier_accounts">> => {
    const client = await platformApp.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      return await insertRow(client, "supplier_accounts", row);
    } finally {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true;
      }
      client.release(broken);
    }
  };

  it("[PBE-079 AC1] is in the ledger as an expand migration and creates both tables empty", async () => {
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
    expect(
      await rowsOf(
        migrator,
        "SELECT (SELECT count(*)::int FROM platform.supplier_accounts) AS accounts, " +
          "(SELECT count(*)::int FROM platform.supplier_wallet_readings) AS readings",
      ),
    ).toEqual([{ accounts: 0, readings: 0 }]);
  });

  it("[PBE-079 AC1] stores an account with the legacy key, the Signature V2 pair or both, with its defaults", async () => {
    const keyOnly = await insertAccountRolledBack(accountRow(10, sources.pkfareTest));
    expect(keyOnly).toMatchObject({
      credential_source: "velexis",
      status: "pending_verification",
      wallet_currency: null,
      wallet_floor: null,
      wallet_warning_level: null,
      signature_key_id: null,
      signature_secret_ciphertext: null,
      version: 1,
      last_verified_at: null,
      last_error: null,
    });
    const pairOnly = await insertAccountRolledBack(
      accountRow(11, sources.pkfareTest, {
        partner_key_ciphertext: null,
        signature_key_id: "key-id-11",
        signature_secret_ciphertext: placeholder("signature secret"),
      }),
    );
    expect(pairOnly).toMatchObject({ partner_key_ciphertext: null, signature_key_id: "key-id-11" });
    const both = await insertAccountRolledBack(
      accountRow(12, sources.pkfareLive, {
        host: "https://api.pkfare.com",
        signature_key_id: "key-id-12",
        signature_secret_ciphertext: placeholder("signature secret"),
        status: "active",
        wallet_currency: "USD",
        wallet_floor: "500.00",
        wallet_warning_level: "2000.00",
      }),
    );
    expect(both).toMatchObject({
      environment: "live",
      status: "active",
      wallet_currency: "USD",
      wallet_floor: "500.00",
      wallet_warning_level: "2000.00",
    });
  });

  it("[PBE-079 AC1] keeps the V2 pair both set or both empty, and requires the key, the pair or both", async () => {
    // A key id without its secret, and a secret without its key id.
    await expect(
      insertAccountRolledBack(accountRow(20, sources.pkfareTest, { signature_key_id: "key-id-20" })),
    ).rejects.toMatchObject(violates("23514", "supplier_accounts_signature_pair_ck"));
    await expect(
      insertAccountRolledBack(
        accountRow(21, sources.pkfareTest, { signature_secret_ciphertext: placeholder("signature secret") }),
      ),
    ).rejects.toMatchObject(violates("23514", "supplier_accounts_signature_pair_ck"));
    // Neither the key nor the pair.
    await expect(
      insertAccountRolledBack(accountRow(22, sources.pkfareTest, { partner_key_ciphertext: null })),
    ).rejects.toMatchObject(violates("23514", "supplier_accounts_credential_ck"));
  });

  it("[PBE-079 AC1] refuses an account whose id, supplier, environment, host, status, currency, floor or warning level the code must never write", async () => {
    const refusals: ReadonlyArray<readonly [Partial<PlatformInsert<"supplier_accounts">>, string]> = [
      [{ id: testId("ama", 30) }, "supplier_accounts_id_check"],
      [{ environment: "prod" }, "supplier_accounts_environment_check"],
      [{ host: "http://api.pkfare.com" }, "supplier_accounts_host_ck"],
      [{ host: "ftp://127.0.0.1" }, "supplier_accounts_host_ck"],
      [{ host: "http://127.0.0.1.example.com" }, "supplier_accounts_host_ck"],
      [{ status: "verified" }, "supplier_accounts_status_check"],
      [{ wallet_currency: "usd" }, "supplier_accounts_wallet_currency_ck"],
      [{ wallet_currency: "U1D" }, "supplier_accounts_wallet_currency_ck"],
      [{ wallet_floor: "-0.01" }, "supplier_accounts_wallet_floor_ck"],
      [{ wallet_warning_level: "-1.00" }, "supplier_accounts_wallet_warning_level_ck"],
    ];
    for (const [overrides, constraint] of refusals) {
      await expect(
        insertAccountRolledBack(accountRow(30, sources.pkfareTest, overrides)),
        `${JSON.stringify(overrides)} → ${constraint}`,
      ).rejects.toMatchObject(violates("23514", constraint));
    }
    // A floor and a warning level of 0 are allowed (no CHECK orders them; PBE-084 owns the floor rule).
    await expect(
      insertAccountRolledBack(
        accountRow(31, sources.pkfareTest, { wallet_floor: "0", wallet_warning_level: "0" }),
      ),
    ).resolves.toMatchObject({ wallet_floor: "0.00", wallet_warning_level: "0.00" });
  });

  it("[PBE-079 AC1] holds no Amadeus account: amadeus_accounts keeps those", async () => {
    await expect(insertAccountRolledBack(accountRow(40, sources.amadeusTest))).rejects.toMatchObject(
      violates("23514", "supplier_accounts_not_amadeus_ck"),
    );
  });

  it("[PBE-079 AC1] fixes credential_source to velexis and ties the account to a Velexis source of its own supplier and environment", async () => {
    const tenant = await insertTenant(platformApp);
    const ownPkfare = await insertSource(platformApp, 50, {
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "tenant",
      tenant_id: tenant.id,
    });
    await platformApp.query("INSERT INTO platform.suppliers (id, name) VALUES ('duffel', 'Duffel')");
    const otherSupplier = await insertSource(platformApp, 51, {
      supplier_id: "duffel",
      environment: "test",
      credential_source: "velexis",
    });

    // An account of an OTA's own source: refused by the CHECK, even with the source's own values.
    await expect(
      insertAccountRolledBack(accountRow(52, ownPkfare, { credential_source: "tenant" })),
    ).rejects.toMatchObject(violates("23514", "supplier_accounts_credential_source_ck"));
    // A velexis account on an OTA's own source of the same supplier and environment: the credential source is part of
    // the composite foreign key (supply_sources_connection_uq), so it is refused.
    await expect(insertAccountRolledBack(accountRow(53, ownPkfare))).rejects.toMatchObject(
      violates("23503", "supplier_accounts_supply_source_fk"),
    );
    // A source of another supplier, and of another environment.
    await expect(
      insertAccountRolledBack(accountRow(54, { ...otherSupplier, supplier_id: "pkfare" })),
    ).rejects.toMatchObject(violates("23503", "supplier_accounts_supply_source_fk"));
    await expect(
      insertAccountRolledBack(accountRow(55, { ...sources.pkfareLive, environment: "test" })),
    ).rejects.toMatchObject(violates("23503", "supplier_accounts_supply_source_fk"));
    // A source that does not exist.
    await expect(
      insertAccountRolledBack(accountRow(56, { ...sources.pkfareTest, id: testId("ssr", 56) })),
    ).rejects.toMatchObject(violates("23503", "supplier_accounts_supply_source_fk"));
    // The same rows on their own sources are stored.
    await expect(insertAccountRolledBack(accountRow(57, otherSupplier))).resolves.toMatchObject({
      supplier_id: "duffel",
      supply_source_id: otherSupplier.id,
    });
    // An account's source cannot be moved to a source of another environment either.
    await rolledBack(platformApp, async (tx) => {
      const account = await insertRow(tx, "supplier_accounts", accountRow(58, sources.pkfareTest));
      await expect(
        tx.query("UPDATE platform.supplier_accounts SET supply_source_id = $2 WHERE id = $1", [
          account.id,
          sources.pkfareLive.id,
        ]),
      ).rejects.toMatchObject(violates("23503", "supplier_accounts_supply_source_fk"));
    });
  });

  it("[PBE-079 AC1] holds one main account per supplier and environment, and one account per source", async () => {
    const second = await insertSource(platformApp, 60, {
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
    });
    await rolledBack(platformApp, async (tx) => {
      await insertRow(tx, "supplier_accounts", accountRow(61, sources.pkfareTest));
      await expect(insertRow(tx, "supplier_accounts", accountRow(62, second))).rejects.toMatchObject(
        violates("23505", "supplier_accounts_supplier_env_uq"),
      );
    });
    // One account per source as well: with the composite foreign key, a second account on a source shares its
    // supplier and environment, so the key above refuses it first and no row reaches supplier_accounts_supply_source_uq.
    // The catalog shows both keys and the foreign key, as 0006 declares them.
    expect(
      await rowsOf(
        migrator,
        "SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint " +
          "WHERE conrelid = 'platform.supplier_accounts'::regclass AND contype IN ('u', 'f') ORDER BY conname",
      ),
    ).toEqual([
      { name: "supplier_accounts_supplier_env_uq", definition: "UNIQUE (supplier_id, environment)" },
      {
        name: "supplier_accounts_supply_source_fk",
        definition:
          "FOREIGN KEY (supply_source_id, supplier_id, environment, credential_source) " +
          "REFERENCES platform.supply_sources(id, supplier_id, environment, credential_source)",
      },
      { name: "supplier_accounts_supply_source_uq", definition: "UNIQUE (supply_source_id)" },
    ]);
  });

  it("[PBE-079 AC1] stores a reading's three outcomes, a balance with its currency only for a balance, and keeps an account with readings", async () => {
    const account = await insertRow(platformApp, "supplier_accounts", accountRow(70, sources.pkfareTest));
    const reading = (n: number, extra: Partial<PlatformInsert<"supplier_wallet_readings">>) =>
      insertRow(platformApp, "supplier_wallet_readings", {
        id: testId("swr", n),
        supplier_account_id: account.id,
        read_at: new Date("2026-11-28T09:00:00.000Z"),
        outcome: "balance",
        ...extra,
      } as PlatformInsert<"supplier_wallet_readings">);

    const refusals: ReadonlyArray<readonly [Partial<PlatformInsert<"supplier_wallet_readings">>, string]> = [
      [{ id: testId("sac", 71), balance: "1.00", currency: "USD" }, "supplier_wallet_readings_id_check"],
      [{ outcome: "ok" }, "supplier_wallet_readings_outcome_ck"],
      // A balance without its amount or its currency.
      [{ currency: "USD" }, "supplier_wallet_readings_balance_ck"],
      [{ balance: "1.00" }, "supplier_wallet_readings_balance_ck"],
      // A failed read with an amount or a currency.
      [{ outcome: "rejected", balance: "1.00", currency: "USD" }, "supplier_wallet_readings_balance_ck"],
      [{ outcome: "unavailable", currency: "USD" }, "supplier_wallet_readings_balance_ck"],
      [{ outcome: "unavailable", balance: "0.00" }, "supplier_wallet_readings_balance_ck"],
      [{ balance: "1.00", currency: "usd" }, "supplier_wallet_readings_currency_ck"],
    ];
    for (const [index, [extra, constraint]] of refusals.entries()) {
      await expect(
        reading(72 + index, extra),
        `${JSON.stringify(extra)} → ${constraint}`,
      ).rejects.toMatchObject(violates("23514", constraint));
    }
    await expect(
      insertRow(platformApp, "supplier_wallet_readings", {
        id: testId("swr", 90),
        supplier_account_id: testId("sac", 90),
        read_at: new Date(),
        outcome: "unavailable",
      }),
    ).rejects.toMatchObject(violates("23503", "supplier_wallet_readings_supplier_account_id_fkey"));

    await expect(reading(91, { balance: "1234.56", currency: "USD" })).resolves.toMatchObject({
      outcome: "balance",
      balance: "1234.56",
      currency: "USD",
      created_at: expect.any(Date),
    });
    await expect(reading(92, { outcome: "rejected" })).resolves.toMatchObject({
      balance: null,
      currency: null,
    });
    await expect(reading(93, { outcome: "unavailable" })).resolves.toMatchObject({ balance: null });
    // A balance may be negative (a wallet on credit): no CHECK on its sign.
    await expect(reading(94, { balance: "-12.50", currency: "USD" })).resolves.toMatchObject({
      balance: "-12.50",
    });
    // An account with readings is not deleted with them (ON DELETE RESTRICT): disable it instead.
    await rolledBack(platformApp, async (tx) => {
      await expect(
        tx.query("DELETE FROM platform.supplier_accounts WHERE id = $1", [account.id]),
      ).rejects.toMatchObject(violates("23503", "supplier_wallet_readings_supplier_account_id_fkey"));
    });
    expect(
      await rowsOf(
        platformApp,
        "SELECT outcome FROM platform.supplier_wallet_readings WHERE supplier_account_id = $1 " +
          "ORDER BY read_at DESC, id LIMIT 3",
        [account.id],
      ),
    ).toEqual([{ outcome: "balance" }, { outcome: "rejected" }, { outcome: "unavailable" }]);
  });
});

describe("migration 0006 as an upgrade from 0005 holding the rows of today's seeds", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let previousRun: RunMigrationsResult;
  let upgradeRun: RunMigrationsResult;
  let migrator: Pool;
  let platformApp: Pool;
  let pkfareSource: PlatformRow<"supply_sources">;
  let before: Record<string, Row[]>;

  /** Every row of the tables the seeds wrote, in id order. */
  const snapshot = async (): Promise<Record<string, Row[]>> => ({
    amadeus_accounts: await rowsOf(platformApp, "SELECT * FROM platform.amadeus_accounts ORDER BY id"),
    supplier_connections: await rowsOf(
      platformApp,
      "SELECT * FROM platform.supplier_connections ORDER BY id",
    ),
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

    previousDir = await mkdtemp(join(tmpdir(), "velexis-pbe079-0005-"));
    await copyPreviousMigrations(PLATFORM_MIGRATIONS, PREVIOUS_FILES, previousDir);
    previousRun = await runMigrations({ set: "platform", dir: previousDir, url: migratorUrl });

    // The Velexis test Amadeus account with its source and an OTA's velexis connection on it, as the seeds of PBE-080
    // and X-075 write them, and a Velexis PKFare source of the test environment without an account yet.
    const amadeusSource = await insertSource(platformApp, 100, {
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
    });
    await insertRow(platformApp, "supply_source_ids", {
      supply_id: "sup_0000000000000100",
      supply_source_id: amadeusSource.id,
    });
    const account = await insertAmadeusAccount(platformApp, { supply_source_id: amadeusSource.id });
    const tenant = await insertTenant(platformApp, { key: "demo" });
    await insertSupplierConnection(platformApp, tenant, {
      ...velexisSource(account),
      supply_source_id: amadeusSource.id,
      status: "active",
    });
    pkfareSource = await insertSource(platformApp, 101, {
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
    });
    await insertRow(platformApp, "supply_source_ids", {
      supply_id: "sup_0000000000000101",
      supply_source_id: pkfareSource.id,
    });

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

  it("[PBE-079 AC1] applies 0006 on top of 0005 (then only the later files), in one transaction, and writes no row", async () => {
    expect(previousRun.applied.map((event) => event.id)).toEqual([
      "0001_baseline",
      "0002_add_mvp_platform_deltas",
      "0003_add_billing_customer_attempts",
      "0004_add_plan_price_warnings",
      "0005_add_supplier_registry",
      "R__ota_read_access",
    ]);
    // 0006 first, then only the later numbered files, then the repeatable grants again (ruling T: PBE-088 grants the
    // tables of 0010 in them, so the previous version's file is copied without that grant and differs).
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
    // Both tables and the ledger row were written by one transaction.
    const xids = await rowsOf(
      migrator,
      "SELECT xmin::text AS xid FROM pg_class WHERE oid IN ('platform.supplier_accounts'::regclass, " +
        "'platform.supplier_wallet_readings'::regclass) UNION " +
        "SELECT xmin::text FROM platform.schema_migrations WHERE id = $1",
      [MIGRATION_ID],
    );
    expect(xids).toHaveLength(1);
    expect(
      await rowsOf(
        platformApp,
        "SELECT (SELECT count(*)::int FROM platform.supplier_accounts) AS accounts, " +
          "(SELECT count(*)::int FROM platform.supplier_wallet_readings) AS readings",
      ),
    ).toEqual([{ accounts: 0, readings: 0 }]);
  });

  it("[PBE-079 AC1] keeps every row written before it, every column, version and updated_at", async () => {
    expect(before["supplier_connections"]).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
  });

  it("[PBE-079 AC1] then takes the Velexis PKFare account on the source written before it", async () => {
    await rolledBack(platformApp, async (tx) => {
      const account = await insertRow(tx, "supplier_accounts", accountRow(102, pkfareSource));
      expect(account).toMatchObject({ supply_source_id: pkfareSource.id, credential_source: "velexis" });
      await expect(
        insertRow(tx, "supplier_wallet_readings", {
          id: testId("swr", 102),
          supplier_account_id: account.id,
          read_at: new Date(),
          outcome: "balance",
          balance: "10.00",
          currency: "USD",
        }),
      ).resolves.toMatchObject({ outcome: "balance" });
    });
  });

  it("[PBE-079 AC1] applies nothing on a second run", async () => {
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
