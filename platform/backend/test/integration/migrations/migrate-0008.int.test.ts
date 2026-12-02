// Migration 0008 on PostgreSQL 16 (PBE-080; ADR-0030 items 3, 11 and 15, PADR-0020 items 5 and 8, conventions §9,
// the block's notes of 2026-11-27 and 2026-11-29): the guards of the supply registry and the fill of the rows written
// since 0005. It must apply to an empty and to a populated database:
//   - empty: the template database of @velexis/testing (the real runner and the real folders on an empty database),
//     cloned here: the three integrity gaps of PBE-078's tables are closed (a `tenant` connection on another OTA's own
//     source, an account on a source that is not a `velexis` source of `amadeus`, and a supply id deleted with its
//     source), a source keeps its supplier, environment, credential source and OTA, and the id history is
//     append-only: a source with ids, and an OTA whose own source has ids, are never deleted, while the paths that
//     delete an OTA without such a source, or a Velexis Amadeus account, still work;
//   - populated: a new empty database prepared like deploy/postgres/bootstrap.sql, the runner applied to a temporary
//     folder holding the files before 0008 (0001 to 0007 and the repeatable grants), then the rows as the previous
//     release writes them, as velexis_platform_app: rows that 0005 filled, and a Velexis live account, its `velexis`
//     connection and an OTA's own connection written since 0005 without a supply source; then the runner applied to
//     the real folder: 0008 is applied, in one transaction (and after it only the later files of LATER_IDS, which
//     migrate-0009.int.test.ts tests), every row then has a source of the right kind with one current supply id, and
//     the rows keep every other column, `version` and `updated_at`. On this database, at the version before 0008, a
//     deleted OTA still takes its own source and its ids with it (0005's ON DELETE CASCADE, the assertion
//     migrate-0005.int.test.ts held before 0008); after 0008 the same delete is refused;
//   - broken: the same previous version holding a `tenant` connection on another OTA's own source (gap 1, which the
//     previous version allowed): 0008's final check stops it, and nothing of it is applied.
// packages/db's baselines.int.test.ts proves the privileges of velexis_platform_app and velexis_ota_app.
// Databases are created as TEST_DATABASE_ADMIN_URL with the development role passwords of .env.example (TEST_ROLES),
// named velexis_test_<runId>_<random> so the global teardown removes any left behind.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPool } from "@velexis/db";
import { MigrationFailedError, runMigrations, type RunMigrationsResult } from "@velexis/db/migrate";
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
  testId,
  velexisSource,
  type PlatformRow,
} from "../../builders/platform-rows";

const REPO = resolve(__dirname, "..", "..", "..", "..", "..");
const PLATFORM_MIGRATIONS = join(REPO, "platform", "backend", "migrations", "platform");
const SCHEMAS_SQL = join(REPO, "deploy", "postgres", "schemas.sql");
const MIGRATION_ID = "0008_guard_supply_sources";
/** The numbered platform migrations after 0008: the real folder holds them, so the upgrade applies them after it. */
const LATER_IDS = ["0009_add_tenant_supply_daily_limit", "0010_add_supply_rules"] as const;
/** The files of the version before 0008. */
const PREVIOUS_FILES = [
  "0001_baseline.sql",
  "0002_add_mvp_platform_deltas.sql",
  "0003_add_billing_customer_attempts.sql",
  "0004_add_plan_price_warnings.sql",
  "0005_add_supplier_registry.sql",
  "0006_add_supplier_accounts.sql",
  "0007_add_reconciliation_tables.sql",
  "R__ota_read_access.sql",
];
const SOURCE_ID = /^ssr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUPPLY_ID = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

const adminUrl = testDatabaseAdminUrl();

function pool(url: string): Pool {
  return createPool(url, {
    applicationName: "platform-int-migrate-0008",
    logger: { error: () => undefined },
    max: 2,
  });
}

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

/** A new empty database prepared like deploy/postgres/bootstrap.sql (as migrate-0007.int.test.ts prepares one). */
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

/** A new empty database migrated with the files of the version before 0008 (a temporary folder). */
async function previousVersion(prefix: string): Promise<{
  name: string;
  dir: string;
  run: RunMigrationsResult;
  migratorUrl: string;
}> {
  const name = await createEmptyDatabase();
  const migratorUrl = databaseUrl(adminUrl, name, TEST_ROLES.migrator);
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await copyPreviousMigrations(PLATFORM_MIGRATIONS, PREVIOUS_FILES, dir);
  const run = await runMigrations({ set: "platform", dir, url: migratorUrl });
  return { name, dir, run, migratorUrl };
}

const rowsOf = async (db: Pool, text: string, values: unknown[] = []): Promise<Row[]> =>
  (await db.query(text, values)).rows as Row[];

/** The rejection of a constraint violation or of a check: SQLSTATE `code` and the constraint's or check's name. */
const violates = (code: "23503" | "23514", constraint: string) => ({ code, constraint });

/** The rejection of a statement the role holds no privilege for. */
const denied = (table: string) => ({
  code: "42501",
  message: expect.stringContaining(`permission denied for table ${table}`),
});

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

/** `text` fails in a transaction of its own, which is rolled back, with `rejection`. */
async function refused(db: Pool, text: string, values: unknown[], rejection: object): Promise<void> {
  await rolledBack(db, async (tx) => {
    await expect(tx.query(text, values)).rejects.toMatchObject(rejection);
  });
}

/** A supply source written by velexis_platform_app, with its current supply id `sup_<n, 16 digits>`. */
async function insertSource(
  db: Pool,
  n: number,
  source: { supplier_id: string; environment: string; credential_source: string; tenant_id?: string | null },
): Promise<{ id: string; supplyId: string }> {
  const row = await insertRow(db, "supply_sources", { id: testId("ssr", n), ...source });
  const supplyId = `sup_${String(n).padStart(16, "0")}`;
  await insertRow(db, "supply_source_ids", { supply_id: supplyId, supply_source_id: row.id });
  return { id: row.id, supplyId };
}

describe("migration 0008 on an empty database", () => {
  let clone: TestDatabase;
  let migrator: Pool;
  let platformApp: Pool;
  let tenants: { a: PlatformRow<"tenants">; b: PlatformRow<"tenants"> };
  let sources: {
    ownA: { id: string; supplyId: string };
    ownB: { id: string; supplyId: string };
    velexisAmadeus: { id: string; supplyId: string };
    velexisPkfare: { id: string; supplyId: string };
  };
  let account: PlatformRow<"amadeus_accounts">;

  beforeAll(async () => {
    clone = await createTestDatabase();
    migrator = pool(clone.urlFor("migrator"));
    platformApp = pool(clone.urlFor("platform"));
    tenants = { a: await insertTenant(platformApp), b: await insertTenant(platformApp) };
    sources = {
      ownA: await insertSource(platformApp, 8001, {
        supplier_id: "amadeus",
        environment: "test",
        credential_source: "tenant",
        tenant_id: tenants.a.id,
      }),
      ownB: await insertSource(platformApp, 8002, {
        supplier_id: "amadeus",
        environment: "test",
        credential_source: "tenant",
        tenant_id: tenants.b.id,
      }),
      velexisAmadeus: await insertSource(platformApp, 8003, {
        supplier_id: "amadeus",
        environment: "test",
        credential_source: "velexis",
      }),
      velexisPkfare: await insertSource(platformApp, 8004, {
        supplier_id: "pkfare",
        environment: "test",
        credential_source: "velexis",
      }),
    };
    // The Velexis test account on its source, as AmadeusAccountsService.create writes it from PBE-080.
    account = await insertAmadeusAccount(platformApp, { supply_source_id: sources.velexisAmadeus.id });
  });

  afterAll(async () => {
    await Promise.all([migrator?.end(), platformApp?.end()]);
    await clone?.drop();
  });

  it("[PBE-080] is in the ledger as an expand migration", async () => {
    expect(
      await rowsOf(migrator, "SELECT id, phase, status FROM platform.schema_migrations WHERE id = $1", [
        MIGRATION_ID,
      ]),
    ).toEqual([{ id: MIGRATION_ID, phase: "expand", status: "applied" }]);
  });

  it("[PBE-080] gap 1: keeps a tenant connection on its own OTA's source, on insert and on update", async () => {
    // Another OTA's own source: refused, though supplier, environment and credential source match (the composite
    // foreign key of 0005 passes).
    await rolledBack(platformApp, async (tx) => {
      await expect(
        insertSupplierConnection(tx, tenants.a, { supply_source_id: sources.ownB.id }),
      ).rejects.toMatchObject(violates("23514", "supplier_connections_source_tenant_ck"));
    });
    // Its own: allowed; then re-pointed at the other OTA's, or moved to the other OTA with its source: refused.
    const own = await insertSupplierConnection(platformApp, tenants.a, { supply_source_id: sources.ownA.id });
    expect(own).toMatchObject({ credential_source: "tenant", supply_source_id: sources.ownA.id });
    await refused(
      platformApp,
      "UPDATE platform.supplier_connections SET supply_source_id = $2 WHERE id = $1",
      [own.id, sources.ownB.id],
      violates("23514", "supplier_connections_source_tenant_ck"),
    );
    await refused(
      platformApp,
      "UPDATE platform.supplier_connections SET tenant_id = $2 WHERE id = $1",
      [own.id, tenants.b.id],
      violates("23514", "supplier_connections_source_tenant_ck"),
    );
    // A tenant connection without a source yet (the verifier gives it one) and a velexis connection on its account's
    // source are not this check's business.
    await rolledBack(platformApp, async (tx) => {
      await expect(
        insertSupplierConnection(tx, tenants.b, { environment: "live", supply_source_id: null }),
      ).resolves.toMatchObject({
        supply_source_id: null,
      });
      await expect(
        insertSupplierConnection(tx, tenants.b, {
          ...velexisSource(account),
          supply_source_id: sources.velexisAmadeus.id,
        }),
      ).resolves.toMatchObject({ supply_source_id: sources.velexisAmadeus.id });
    });
  });

  it("[PBE-080] gap 2: keeps a Velexis Amadeus account on a velexis source of amadeus", async () => {
    // A Velexis PKFare source, and an OTA's own Amadeus source, both of the account's environment: refused.
    for (const source of [sources.velexisPkfare, sources.ownA]) {
      await refused(
        platformApp,
        "UPDATE platform.amadeus_accounts SET supply_source_id = $2 WHERE id = $1",
        [account.id, source.id],
        violates("23514", "amadeus_accounts_source_kind_ck"),
      );
    }
    await rolledBack(platformApp, async (tx) => {
      await expect(
        insertAmadeusAccount(tx, {
          environment: "live",
          base_url: "https://travel.api.amadeus.com",
          supply_source_id: (
            await insertSource(tx, 8005, {
              supplier_id: "pkfare",
              environment: "live",
              credential_source: "velexis",
            })
          ).id,
        }),
      ).rejects.toMatchObject(violates("23514", "amadeus_accounts_source_kind_ck"));
    });
    // A velexis source of amadeus of its environment: allowed (the account's own, written in beforeAll).
    await expect(
      rowsOf(platformApp, "SELECT supply_source_id FROM platform.amadeus_accounts WHERE id = $1", [
        account.id,
      ]),
    ).resolves.toEqual([{ supply_source_id: sources.velexisAmadeus.id }]);
  });

  it("[PBE-080] keeps a source's supplier, environment, credential source and OTA, and lets its stop change", async () => {
    const changes: ReadonlyArray<readonly [string, string, unknown[]]> = [
      [sources.velexisPkfare.id, "environment = 'live'", []],
      [sources.velexisPkfare.id, "supplier_id = 'amadeus'", []],
      [sources.ownA.id, "tenant_id = $2", [tenants.b.id]],
      [sources.ownA.id, "credential_source = 'velexis', tenant_id = NULL", []],
    ];
    for (const [id, set, extra] of changes) {
      await refused(
        platformApp,
        `UPDATE platform.supply_sources SET ${set} WHERE id = $1`,
        [id, ...extra],
        violates("23514", "supply_sources_owner_fixed_ck"),
      );
    }
    await rolledBack(platformApp, async (tx) => {
      await expect(
        tx.query(
          "UPDATE platform.supply_sources SET sales_stop = 'staff', sales_stop_at = now(), " +
            "sales_stop_reason = 'Paused for the pilot', version = version + 1 WHERE id = $1",
          [sources.velexisPkfare.id],
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
    });
  });

  it("[PBE-080] gap 3: never deletes a supply id, and refuses to delete a source with ids or an OTA whose own source has ids, even as the owner", async () => {
    // A source with ids: refused for the owner too (ON DELETE RESTRICT, which no privilege bypasses).
    for (const db of [platformApp, migrator]) {
      await refused(
        db,
        "DELETE FROM platform.supply_sources WHERE id = $1",
        [sources.velexisPkfare.id],
        violates("23503", "supply_source_ids_supply_source_fk"),
      );
    }
    // An OTA whose own source has ids, after its connections: refused.
    await rolledBack(platformApp, async (tx) => {
      await tx.query("DELETE FROM platform.supplier_connections WHERE tenant_id = $1", [tenants.a.id]);
      await expect(
        tx.query("DELETE FROM platform.tenants WHERE id = $1", [tenants.a.id]),
      ).rejects.toMatchObject(violates("23503", "supply_source_ids_supply_source_fk"));
    });
    // The platform role may not delete, truncate or re-point a supply id.
    for (const text of [
      "DELETE FROM platform.supply_source_ids WHERE supply_id = $1",
      "UPDATE platform.supply_source_ids SET supply_source_id = supply_source_id WHERE supply_id = $1",
    ]) {
      await refused(platformApp, text, [sources.ownA.supplyId], denied("supply_source_ids"));
    }
    await refused(platformApp, "TRUNCATE platform.supply_source_ids", [], denied("supply_source_ids"));
    // Every source and id is still there.
    expect(
      await rowsOf(
        platformApp,
        "SELECT count(*)::int AS ids FROM platform.supply_source_ids WHERE supply_source_id = ANY($1::text[])",
        [Object.values(sources).map((source) => source.id)],
      ),
    ).toEqual([{ ids: 4 }]);
  });

  it("[PBE-080] still deletes an OTA without an own source with ids, and a Velexis Amadeus account, as the harness does", async () => {
    // An OTA on Velexis supply only: deleted with its connections (ON DELETE CASCADE of the baseline).
    const velexisOnly = await insertTenant(platformApp);
    await insertSupplierConnection(platformApp, velexisOnly, {
      ...velexisSource(account),
      supply_source_id: sources.velexisAmadeus.id,
    });
    await rolledBack(platformApp, async (tx) => {
      await expect(
        tx.query("DELETE FROM platform.tenants WHERE id = $1", [velexisOnly.id]),
      ).resolves.toMatchObject({ rowCount: 1 });
      expect(
        await rowsOf(
          tx,
          "SELECT count(*)::int AS rows FROM platform.supplier_connections WHERE tenant_id = $1",
          [velexisOnly.id],
        ),
      ).toEqual([{ rows: 0 }]);
    });
    // tools/e2e's restoreVelexisLivePool deletes the journey's live connections, offices and Velexis live account:
    // the account goes, and its source and supply id stay.
    await rolledBack(platformApp, async (tx) => {
      const live = await insertSource(tx, 8006, {
        supplier_id: "amadeus",
        environment: "live",
        credential_source: "velexis",
      });
      const liveAccount = await insertAmadeusAccount(tx, {
        environment: "live",
        base_url: "https://travel.api.amadeus.com",
        supply_source_id: live.id,
      });
      await insertSupplierConnection(tx, velexisOnly, {
        ...velexisSource(liveAccount),
        supply_source_id: live.id,
      });
      await tx.query(
        "DELETE FROM platform.supplier_connections WHERE tenant_id = $1 AND environment = 'live' AND amadeus_account_id = $2",
        [velexisOnly.id, liveAccount.id],
      );
      await expect(
        tx.query("DELETE FROM platform.amadeus_accounts WHERE id = $1 AND environment = 'live'", [
          liveAccount.id,
        ]),
      ).resolves.toMatchObject({ rowCount: 1 });
      expect(
        await rowsOf(tx, "SELECT supply_id FROM platform.supply_source_ids WHERE supply_source_id = $1", [
          live.id,
        ]),
      ).toEqual([{ supply_id: live.supplyId }]);
    });
  });

  it("[PBE-080] keeps a supply id's source and issue time, and a retired id retired, even for the owner", async () => {
    const history = violates("23514", "supply_source_ids_history_ck");
    await refused(
      migrator,
      "UPDATE platform.supply_source_ids SET supply_source_id = $2 WHERE supply_id = $1",
      [sources.ownA.supplyId, sources.ownB.id],
      history,
    );
    await refused(
      migrator,
      "UPDATE platform.supply_source_ids SET issued_at = issued_at - interval '1 day' WHERE supply_id = $1",
      [sources.ownA.supplyId],
      history,
    );
    await refused(
      migrator,
      "UPDATE platform.supply_source_ids SET supply_id = 'sup_ZZZZZZZZZZZZZZZZ' WHERE supply_id = $1",
      [sources.ownA.supplyId],
      history,
    );
    // The platform role retires the current id (a rotation's write); a retired id never becomes current again or
    // changes its retirement.
    for (const again of ["retired_at = NULL", "retired_at = retired_at + interval '1 hour'"]) {
      await rolledBack(platformApp, async (tx) => {
        await expect(
          tx.query(
            "UPDATE platform.supply_source_ids SET retired_at = now() WHERE supply_id = $1 AND retired_at IS NULL",
            [sources.ownA.supplyId],
          ),
        ).resolves.toMatchObject({ rowCount: 1 });
        await expect(
          tx.query(`UPDATE platform.supply_source_ids SET ${again} WHERE supply_id = $1`, [
            sources.ownA.supplyId,
          ]),
        ).rejects.toMatchObject(history);
      });
    }
  });
});

describe("migration 0008 as an upgrade from 0007 holding the rows written since 0005", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let previousRun: RunMigrationsResult;
  let upgradeRun: RunMigrationsResult;
  let migrator: Pool;
  let platformApp: Pool;
  let startedAt: number;
  /** The rows the previous release wrote, before 0008. */
  let rows: {
    testAccount: PlatformRow<"amadeus_accounts">;
    liveAccount: PlatformRow<"amadeus_accounts">;
    filledVelexis: PlatformRow<"supplier_connections">;
    newVelexis: PlatformRow<"supplier_connections">;
    filledOwn: PlatformRow<"supplier_connections">;
    newOwn: PlatformRow<"supplier_connections">;
    pkfare: { id: string; supplyId: string };
    ownSource: { id: string; supplyId: string };
    velexisSource: { id: string; supplyId: string };
    ownOta: PlatformRow<"tenants">;
    filledOta: PlatformRow<"tenants">;
  };
  let before: { accounts: Row[]; connections: Row[]; sources: Row[]; ids: Row[] };
  /** 0005's cascade on this database before 0008: what a deleted OTA left of the sources and ids. */
  let cascadeBefore: { sources: Row[]; ids: Row[] };

  const snapshot = async () => ({
    accounts: await rowsOf(platformApp, "SELECT * FROM platform.amadeus_accounts ORDER BY id"),
    connections: await rowsOf(platformApp, "SELECT * FROM platform.supplier_connections ORDER BY id"),
    sources: await rowsOf(platformApp, "SELECT * FROM platform.supply_sources ORDER BY id"),
    ids: await rowsOf(platformApp, "SELECT * FROM platform.supply_source_ids ORDER BY supply_id"),
  });

  beforeAll(async () => {
    const previous = await previousVersion("velexis-pbe080-0007-");
    name = previous.name;
    previousDir = previous.dir;
    previousRun = previous.run;
    migrator = pool(previous.migratorUrl);
    platformApp = pool(databaseUrl(adminUrl, name, TEST_ROLES.platform));

    // Rows 0005 filled: the Velexis test account on its source, the demo OTA's velexis test connection sharing it,
    // and an OTA's own test connection on its own source; a Velexis PKFare source of PBE-079.
    const velexis = await insertSource(platformApp, 8101, {
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
    });
    const testAccount = await insertAmadeusAccount(platformApp, { supply_source_id: velexis.id });
    const demo = await insertTenant(platformApp, { key: "demo", status: "active" });
    const filledVelexis = await insertSupplierConnection(platformApp, demo, {
      ...velexisSource(testAccount),
      supply_source_id: velexis.id,
      status: "active",
    });
    const filledOta = await insertTenant(platformApp, { key: "filledota", status: "active" });
    const ownSource = await insertSource(platformApp, 8102, {
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "tenant",
      tenant_id: filledOta.id,
    });
    const filledOwn = await insertSupplierConnection(platformApp, filledOta, {
      supply_source_id: ownSource.id,
      status: "active",
    });
    const pkfare = await insertSource(platformApp, 8103, {
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
    });
    // Rows written since 0005 without a source: the Velexis live account of adminCreateAmadeusAccount, the demo
    // OTA's velexis live connection on it (accountSupplySource read NULL), and an OTA's own live connection that the
    // verifier inserted (insertTenant), at version 3.
    const liveAccount = await insertAmadeusAccount(platformApp, {
      environment: "live",
      base_url: "https://travel.api.amadeus.com",
      status: "pending_verification",
      supply_source_id: null,
    });
    const newVelexis = await insertSupplierConnection(platformApp, demo, {
      ...velexisSource(liveAccount),
      status: "pending_verification",
    });
    const ownOta = await insertTenant(platformApp, { key: "ownota", status: "active" });
    const newOwn = await insertSupplierConnection(platformApp, ownOta, {
      environment: "live",
      base_url: "https://travel.api.amadeus.com",
      status: "active",
      version: 3,
      supply_source_id: null,
    });
    rows = {
      testAccount,
      liveAccount,
      filledVelexis,
      newVelexis,
      filledOwn,
      newOwn,
      pkfare,
      ownSource,
      velexisSource: velexis,
      ownOta,
      filledOta,
    };

    // 0005's cascade at this version: a deleted OTA took its own source and its id with it, and a Velexis source
    // stayed (rolled back).
    const client = await platformApp.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM platform.supplier_connections WHERE tenant_id = $1", [filledOta.id]);
      await client.query("DELETE FROM platform.tenants WHERE id = $1", [filledOta.id]);
      cascadeBefore = {
        sources: (
          await client.query(
            "SELECT id FROM platform.supply_sources WHERE id = ANY($1::text[]) ORDER BY id",
            [[ownSource.id, velexis.id]],
          )
        ).rows as Row[],
        ids: (
          await client.query("SELECT supply_id FROM platform.supply_source_ids WHERE supply_id = $1", [
            ownSource.supplyId,
          ])
        ).rows as Row[],
      };
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }

    before = await snapshot();
    startedAt = Date.now();
    upgradeRun = await runMigrations({
      set: "platform",
      dir: PLATFORM_MIGRATIONS,
      url: previous.migratorUrl,
    });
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

  it("[PBE-080] let a deleted OTA take its own source and its ids before 0008 (0005's cascade)", () => {
    expect(cascadeBefore).toEqual({ sources: [{ id: rows.velexisSource.id }], ids: [] });
  });

  it("[PBE-080] applies 0008 on top of 0007 (then only the later files), in one transaction with its rows", async () => {
    expect(previousRun.applied.map((event) => event.id)).toEqual(
      PREVIOUS_FILES.map((file) => file.replace(/\.sql$/, "")),
    );
    // 0008, then only the later numbered files, then the repeatable grants again (ruling T: PBE-088 grants the tables
    // of 0010 in them, so the previous version's file is copied without that grant and differs).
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
    // The new sources, their ids and the ledger row were written by one transaction.
    const old = before.sources.map((source) => source["id"] as string);
    const xids = await rowsOf(
      migrator,
      "SELECT DISTINCT xmin::text AS xid FROM platform.supply_sources WHERE id <> ALL($2::text[]) UNION " +
        "SELECT DISTINCT xmin::text FROM platform.supply_source_ids WHERE supply_source_id <> ALL($2::text[]) UNION " +
        "SELECT xmin::text FROM platform.schema_migrations WHERE id = $1",
      [MIGRATION_ID, old],
    );
    expect(xids).toHaveLength(1);
  });

  it("[PBE-080] gives each row written since 0005 a source of its kind: the account a velexis one, its connection the account's, an own connection its OTA's own", async () => {
    const connections = await rowsOf(
      platformApp,
      "SELECT c.id, c.supply_source_id, s.supplier_id, s.environment, s.credential_source, s.tenant_id, " +
        "a.supply_source_id AS account_source_id " +
        "FROM platform.supplier_connections c JOIN platform.supply_sources s ON s.id = c.supply_source_id " +
        "LEFT JOIN platform.amadeus_accounts a ON a.id = c.amadeus_account_id ORDER BY c.id",
    );
    expect(connections).toHaveLength(4);
    const byId = new Map(connections.map((row) => [row["id"], row]));
    const [live] = await rowsOf(
      platformApp,
      "SELECT a.supply_source_id, s.supplier_id, s.environment, s.credential_source, s.tenant_id " +
        "FROM platform.amadeus_accounts a JOIN platform.supply_sources s ON s.id = a.supply_source_id WHERE a.id = $1",
      [rows.liveAccount.id],
    );
    expect(live).toMatchObject({
      supply_source_id: expect.stringMatching(SOURCE_ID),
      supplier_id: "amadeus",
      environment: "live",
      credential_source: "velexis",
      tenant_id: null,
    });
    expect(byId.get(rows.newVelexis.id)).toMatchObject({
      supply_source_id: live?.["supply_source_id"],
      account_source_id: live?.["supply_source_id"],
    });
    expect(byId.get(rows.newOwn.id)).toMatchObject({
      supply_source_id: expect.stringMatching(SOURCE_ID),
      supplier_id: "amadeus",
      environment: "live",
      credential_source: "tenant",
      tenant_id: rows.ownOta.id,
    });
    // The rows 0005 filled keep their sources.
    expect(byId.get(rows.filledVelexis.id)).toMatchObject({ supply_source_id: rows.velexisSource.id });
    expect(byId.get(rows.filledOwn.id)).toMatchObject({ supply_source_id: rows.ownSource.id });
    await expect(
      rowsOf(platformApp, "SELECT supply_source_id FROM platform.amadeus_accounts WHERE id = $1", [
        rows.testAccount.id,
      ]),
    ).resolves.toEqual([{ supply_source_id: rows.velexisSource.id }]);
  });

  it("[PBE-080] gives each new source exactly one current supply id of its own, and keeps the old ids as they were", async () => {
    const after = await snapshot();
    const added = after.sources.filter((source) => !before.sources.some((old) => old["id"] === source["id"]));
    expect(added).toHaveLength(2);
    for (const source of added) {
      expect(source["id"]).toMatch(SOURCE_ID);
      expect(source).toMatchObject({ sales_stop: null, version: 1 });
      const ids = after.ids.filter((entry) => entry["supply_source_id"] === source["id"]);
      expect(ids).toHaveLength(1);
      expect(ids[0]).toMatchObject({ supply_id: expect.stringMatching(SUPPLY_ID), retired_at: null });
      expect((ids[0]?.["issued_at"] as Date).getTime()).toBeGreaterThanOrEqual(startedAt - 1_000);
    }
    expect(new Set(after.ids.map((entry) => entry["supply_id"])).size).toBe(after.ids.length);
    // The sources and ids written before keep every column.
    expect(
      after.sources.filter((source) => before.sources.some((old) => old["id"] === source["id"])),
    ).toEqual(before.sources);
    expect(
      after.ids.filter((entry) => before.ids.some((old) => old["supply_id"] === entry["supply_id"])),
    ).toEqual(before.ids);
  });

  it("[PBE-080] keeps every other column of the accounts and connections, their version and updated_at", async () => {
    const after = await snapshot();
    const withoutSource = (list: Row[]) =>
      list.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([column]) => column !== "supply_source_id")),
      );
    expect(withoutSource(after.accounts)).toEqual(withoutSource(before.accounts));
    expect(withoutSource(after.connections)).toEqual(withoutSource(before.connections));
    expect(after.connections.find((row) => row["id"] === rows.newOwn.id)).toMatchObject({ version: 3 });
  });

  it("[PBE-080] then refuses the delete of an OTA whose own source has ids (ON DELETE RESTRICT)", async () => {
    await rolledBack(platformApp, async (tx) => {
      await tx.query("DELETE FROM platform.supplier_connections WHERE tenant_id = $1", [rows.filledOta.id]);
      await expect(
        tx.query("DELETE FROM platform.tenants WHERE id = $1", [rows.filledOta.id]),
      ).rejects.toMatchObject(violates("23503", "supply_source_ids_supply_source_fk"));
    });
    expect(
      await rowsOf(platformApp, "SELECT supply_id FROM platform.supply_source_ids WHERE supply_id = $1", [
        rows.ownSource.supplyId,
      ]),
    ).toEqual([{ supply_id: rows.ownSource.supplyId }]);
  });

  it("[PBE-080] applies nothing on a second run", async () => {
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

describe("migration 0008 as an upgrade from 0007 holding a tenant connection on another OTA's own source", () => {
  let name: string | undefined;
  let previousDir: string | undefined;
  let migrator: Pool;
  let failure: unknown;

  beforeAll(async () => {
    const previous = await previousVersion("velexis-pbe080-broken-");
    name = previous.name;
    previousDir = previous.dir;
    migrator = pool(previous.migratorUrl);
    const platformApp = pool(databaseUrl(adminUrl, name, TEST_ROLES.platform));
    try {
      // Gap 1 as the previous version allowed it: the OTA's own connection on another OTA's own source.
      const ota = await insertTenant(platformApp);
      const other = await insertTenant(platformApp);
      const otherSource = await insertSource(platformApp, 8201, {
        supplier_id: "amadeus",
        environment: "test",
        credential_source: "tenant",
        tenant_id: other.id,
      });
      await insertSupplierConnection(platformApp, ota, { supply_source_id: otherSource.id });
    } finally {
      await platformApp.end();
    }
    failure = await runMigrations({
      set: "platform",
      dir: PLATFORM_MIGRATIONS,
      url: previous.migratorUrl,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
  });

  afterAll(async () => {
    await migrator?.end();
    if (previousDir !== undefined) {
      await rm(previousDir, { recursive: true, force: true });
    }
    if (name !== undefined) {
      await dropDatabase(adminUrl, name);
    }
  });

  it("[PBE-080] stops at its final check, and nothing of it is applied", async () => {
    expect(failure).toBeInstanceOf(MigrationFailedError);
    expect((failure as Error).message).toContain("1 tenant connection(s) on another OTA's source");
    expect(
      await rowsOf(migrator, "SELECT id FROM platform.schema_migrations WHERE id = $1", [MIGRATION_ID]),
    ).toEqual([]);
    // The cascade of 0005 is still in place and no trigger of 0008 exists.
    expect(
      await rowsOf(
        migrator,
        "SELECT conname FROM pg_constraint WHERE conrelid = 'platform.supply_source_ids'::regclass AND contype = 'f'",
      ),
    ).toEqual([{ conname: "supply_source_ids_supply_source_id_fkey" }]);
    expect(
      await rowsOf(
        migrator,
        "SELECT tgname FROM pg_trigger WHERE tgname LIKE '%\\_ck' AND tgrelid IN " +
          "('platform.supply_source_ids'::regclass, 'platform.supply_sources'::regclass, " +
          "'platform.supplier_connections'::regclass, 'platform.amadeus_accounts'::regclass)",
      ),
    ).toEqual([]);
  });
});
