// Integration tests of task X-015 steps 2 and 3 on PostgreSQL 16: the template database that the global setup
// (src/vitest-global-setup.ts, configured in vitest.int.config.ts) builds once per run, and createTestDatabase()
// clones of it. They need TEST_DATABASE_ADMIN_URL (velexis_test_admin) and the development role passwords of
// .env.example, as set by deploy/scripts/dev-setup.sh and the CI bootstrap. Every database created here is dropped
// by the test that created it, or by afterAll.
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { sql, tenantTx } from "@velexis/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDatabase,
  databaseUrl,
  dropDatabase,
  REFERENCE_FIXTURE,
  runIdOfTemplate,
  TEMPLATE_DATABASE_KEY,
  TEMPLATE_DATABASE_PREFIX,
  TEST_DATABASE_PREFIX,
  TEST_ROLE_NAMES,
  TEST_ROLES,
  TEST_TENANTS,
  testDatabaseAdminUrl,
  type TestDatabase,
} from "../../src/index.js";
import setup from "../../src/vitest-global-setup.js";
import {
  arrive,
  BARRIER_TIMEOUT_MS,
  customerIds,
  leave,
  markerId,
  templateName,
  withTenantDb,
  writeMarkers,
} from "./parallel-isolation.js";

/** The acceptance limit of one clone (X-015 AC2), measured locally at 0.1 to 0.4 s. */
const CLONE_LIMIT_MS = 1_000;
// Building a whole template (in the setup hook of the global setup's test) migrates three sets: a few seconds, more on
// a busy runner.
const TEMPLATE_TIMEOUT_MS = 120_000;

/**
 * How long the global setup's test waits for the template's build sessions to leave pg_stat_activity, and how often it
 * looks (lead decision 7(e) of 2026-11-05, FIX-W44-PLATFORM): `client.end()` returns once the client has sent its
 * Terminate message, and the server process exits a moment later, so a build session can still be listed just after
 * the build. They go within milliseconds; one still there after 5 s fails the test.
 */
const SESSIONS_END_WAIT = { timeoutMs: 5_000, intervalMs: 50 } as const;

const adminUrl = testDatabaseAdminUrl();

/** Runs `fn` with one connection as `url`, then closes it. */
async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, application_name: "velexis-testing-int" });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Runs one query as velexis_test_admin on `database` (default: the maintenance database). */
async function adminQuery<R extends pg.QueryResultRow>(
  text: string,
  values: unknown[] = [],
  database?: string,
): Promise<R[]> {
  const url = database === undefined ? adminUrl : databaseUrl(adminUrl, database);
  return await withClient(url, async (client) => (await client.query<R>(text, values)).rows);
}

async function databaseExists(name: string): Promise<boolean> {
  return (await adminQuery("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length === 1;
}

/**
 * The sessions on `database` (pg_stat_activity: role, application and state), read again every
 * SESSIONS_END_WAIT.intervalMs until none is listed or SESSIONS_END_WAIT.timeoutMs has passed; then what is left.
 */
async function sessionsLeftOn(database: string): Promise<unknown[]> {
  const deadline = performance.now() + SESSIONS_END_WAIT.timeoutMs;
  for (;;) {
    const sessions = await adminQuery(
      "SELECT usename, application_name, state FROM pg_stat_activity WHERE datname = $1",
      [database],
    );
    if (sessions.length === 0 || performance.now() >= deadline) {
      return sessions;
    }
    await delay(SESSIONS_END_WAIT.intervalMs);
  }
}

/** The database's ACL as `grantee:privilege` pairs, sorted (`PUBLIC` for the grantee 0). */
async function databaseAcl(name: string): Promise<string[]> {
  const rows = await adminQuery<{ entry: string }>(
    "SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type " +
      "AS entry FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a " +
      "WHERE d.datname = $1 ORDER BY 1",
    [name],
  );
  return rows.map((row) => row.entry);
}

describe("createTestDatabase", () => {
  let db: TestDatabase;
  let cloneMs: number;

  beforeAll(async () => {
    const started = performance.now();
    db = await createTestDatabase();
    cloneMs = performance.now() - started;
  });

  afterAll(async () => {
    await db?.drop();
  });

  it("clones the migrated template: platform, reference, tenant_alpha and tenant_beta [X-015 AC1]", async () => {
    const schemas = await adminQuery<{ name: string; owner: string }>(
      "SELECT nspname AS name, nspowner::regrole::text AS owner FROM pg_namespace " +
        "WHERE nspname IN ('platform', 'reference', 'tenant_alpha', 'tenant_beta', 'public') ORDER BY 1",
      [],
      db.name,
    );
    expect(schemas).toEqual([
      { name: "platform", owner: "velexis_migrator" },
      { name: "public", owner: "pg_database_owner" },
      { name: "reference", owner: "velexis_migrator" },
      { name: "tenant_alpha", owner: "velexis_provisioner" },
      { name: "tenant_beta", owner: "velexis_provisioner" },
    ]);
    // Every set was applied by the real runner: its ledger records the baseline (and the repeatable OTA grants), the
    // platform set the MVP deltas of its migration 0002 (PBE-002), the Stripe Customer attempts of 0003
    // (FIX-W29-PLATFORM), the plans' price warnings of 0004 (FIX-W42-PLATFORM), the supplier registry of 0005
    // (PBE-078), Velexis's supplier accounts of 0006 (PBE-079), the reconciliation tables of 0007 (PBE-090) and the
    // guards of the supply registry of 0008 (PBE-080), the tenants' daily limit of 0009 (PBE-082), and the tenant
    // schemas those of
    // theirs (OBE-008) and the booking sync's claim column of 0003 (FIX-W27-SYNC), the card fee's lines of 0004
    // (FIX-W28-CANCEL), the cancellation's claim column and calling-code CHECKs of 0005 (FIX-W31-OTA), the source
    // columns of the offers and the table flight_search_sources of 0007 (OBE-113; 0006 is reserved for OBE-105), the
    // staff_actions actor platform_staff of 0008 (OBE-196), the source columns of the bookings of 0009 (OBE-125), the
    // supplier fence of the bookings of 0010 (OBE-145), the table booking_supplier_orders of 0011 (OBE-168), the
    // supply id of the supplier calls of 0012 (OBE-149), the PKFare calls of 0013 (OBE-159), the content types of the
    // offers of 0014 (OBE-153), the validity and use of a priced offer's price reference of 0015 (OBE-162), the
    // expected debit of a priced offer of 0016 (OBE-165) and the adjustment of Velexis's price rules of the offers and
    // the priced offers with a priced offer's pinned rules of 0017 (OBE-192).
    const ledgers: Record<string, string[]> = {
      platform: [
        "0001_baseline",
        "0002_add_mvp_platform_deltas",
        "0003_add_billing_customer_attempts",
        "0004_add_plan_price_warnings",
        "0005_add_supplier_registry",
        "0006_add_supplier_accounts",
        "0007_add_reconciliation_tables",
        "0008_guard_supply_sources",
        "0009_add_tenant_supply_daily_limit",
        "0010_add_supply_rules",
        "R__ota_read_access",
      ],
      reference: ["0001_baseline"],
      tenant_alpha: [
        "0001_baseline",
        "0002_add_mvp_tenant_deltas",
        "0003_add_booking_sync_claim",
        "0004_add_payment_card_fee_lines",
        "0005_add_cancellation_claim_tighten_calling_codes",
        "0007_add_offer_source_columns",
        "0008_allow_platform_staff_actor",
        "0009_add_booking_source_columns",
        "0010_add_booking_supplier_fence",
        "0011_add_booking_supplier_orders",
        "0012_add_supplier_request_supply_id",
        "0013_allow_pkfare_supplier_requests",
        "0014_allow_offer_content_types",
        "0015_add_priced_offer_reference_columns",
        "0016_add_priced_offer_expected_debit",
        "0017_add_offer_price_adjustment",
      ],
      tenant_beta: [
        "0001_baseline",
        "0002_add_mvp_tenant_deltas",
        "0003_add_booking_sync_claim",
        "0004_add_payment_card_fee_lines",
        "0005_add_cancellation_claim_tighten_calling_codes",
        "0007_add_offer_source_columns",
        "0008_allow_platform_staff_actor",
        "0009_add_booking_source_columns",
        "0010_add_booking_supplier_fence",
        "0011_add_booking_supplier_orders",
        "0012_add_supplier_request_supply_id",
        "0013_allow_pkfare_supplier_requests",
        "0014_allow_offer_content_types",
        "0015_add_priced_offer_reference_columns",
        "0016_add_priced_offer_expected_debit",
        "0017_add_offer_price_adjustment",
      ],
    };
    for (const [schema, ids] of Object.entries(ledgers)) {
      const ledger = await adminQuery<{ id: string }>(
        `SELECT id FROM ${pg.escapeIdentifier(schema)}.schema_migrations ORDER BY id`,
        [],
        db.name,
      );
      expect({ schema, ids: ledger.map((row) => row.id) }).toEqual({ schema, ids });
    }
    // The tenant tables are reachable as velexis_ota_app through tenantTx, empty, with the reference fixture.
    await withTenantDb(db, async (tenants) => {
      for (const tenant of TEST_TENANTS) {
        const counts = await tenantTx(tenants, tenant, async (trx) => {
          const result = await sql<{ customers: string; currencies: string }>`
            SELECT (SELECT count(*) FROM customers) AS customers, (SELECT count(*) FROM currencies) AS currencies
          `.execute(trx);
          return result.rows[0];
        });
        expect({ tenant, ...counts }).toEqual({ tenant, customers: "0", currencies: "3" });
      }
    });
  });

  it("loads the reference fixture: 3 currencies, 3 countries, 5 airports, 3 airlines", async () => {
    await withClient(db.urlFor("platform"), async (client) => {
      for (const [table, key] of [
        ["currencies", "code"],
        ["countries", "code"],
        ["airports", "iata_code"],
        ["airlines", "iata_code"],
      ] as const) {
        const { rows } = await client.query<{ key: string }>(
          `SELECT ${key} AS key FROM reference.${table} ORDER BY 1`,
        );
        const expected = REFERENCE_FIXTURE[table].map((row) => (row as Record<string, string>)[key]).sort();
        expect({ table, keys: rows.map((row) => row.key) }).toEqual({ table, keys: expected });
      }
    });
  });

  it("logs every role in with its development password; velexis_ota_app resolves no schema [X-015 AC1]", async () => {
    for (const role of TEST_ROLE_NAMES) {
      const row = await withClient(db.urlFor(role), async (client) => {
        const { rows } = await client.query<{ user: string; database: string; search_path: string }>(
          "SELECT current_user AS user, current_database() AS database, current_setting('search_path') AS search_path",
        );
        return rows[0];
      });
      expect(row?.user).toBe(TEST_ROLES[role].user);
      expect(row?.database).toBe(db.name);
      if (role === "ota") {
        expect(row?.search_path).toBe("pg_catalog");
      }
    }
  });

  it("gives the clone the database grants of bootstrap.sql, which PostgreSQL does not copy [X-015 AC1]", async () => {
    const expected = [
      "velexis_migrator:CONNECT",
      "velexis_migrator:CREATE",
      "velexis_migrator:TEMPORARY",
      "velexis_ota_app:CONNECT",
      "velexis_ota_app:TEMPORARY",
      "velexis_platform_app:CONNECT",
      "velexis_platform_app:TEMPORARY",
      "velexis_provisioner:CONNECT",
      "velexis_provisioner:CREATE",
      "velexis_provisioner:TEMPORARY",
    ];
    expect(await databaseAcl(templateName())).toEqual(expected);
    expect(await databaseAcl(db.name)).toEqual(expected);
    const [owner] = await adminQuery<{ owner: string }>(
      "SELECT datdba::regrole::text AS owner FROM pg_database WHERE datname = $1",
      [db.name],
    );
    expect(owner?.owner).toBe("velexis_migrator");
  });

  it("keeps two databases apart: a change in one is invisible in the other [X-015 AC1]", async () => {
    const [one, two] = await Promise.all([createTestDatabase(), createTestDatabase()]);
    try {
      expect(one.name).not.toBe(two.name);
      await writeMarkers(one, "first");
      expect(await customerIds(one)).toEqual({
        tenant_alpha: [markerId("first", "tenant_alpha")],
        tenant_beta: [markerId("first", "tenant_beta")],
      });
      expect(await customerIds(two)).toEqual({ tenant_alpha: [], tenant_beta: [] });
      expect(await customerIds(db)).toEqual({ tenant_alpha: [], tenant_beta: [] });
    } finally {
      await Promise.all([one.drop(), two.drop()]);
    }
  });

  it("builds the template once per run and clones it in less than 1 s [X-015 AC2]", async () => {
    const template = templateName();
    const runId = runIdOfTemplate(template);
    expect(db.name.startsWith(`${TEST_DATABASE_PREFIX}${runId}_`)).toBe(true);
    // One template for this run, however many files and clones there are (the other test file checks at the
    // barrier that it got the same one).
    const templateOid = async (): Promise<Array<{ name: string; oid: string }>> =>
      await adminQuery("SELECT datname AS name, oid::text AS oid FROM pg_database WHERE datname = $1", [
        `${TEMPLATE_DATABASE_PREFIX}${runId}`,
      ]);
    const before = await templateOid();
    expect(before.map((row) => row.name)).toEqual([template]);
    // Clones never rebuild it: three more each take less than the limit, like the first one, and the template is
    // still the very same database afterwards.
    const durations = [cloneMs];
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      const clone = await createTestDatabase();
      durations.push(performance.now() - started);
      await clone.drop();
    }
    expect(durations.filter((ms) => ms >= CLONE_LIMIT_MS)).toEqual([]);
    expect(await templateOid()).toEqual(before);
  });

  it("drop() removes the database while connections of every role are open (WITH (FORCE)) [X-015 AC3]", async () => {
    const victim = await createTestDatabase();
    const clients: pg.Client[] = [];
    try {
      for (const role of TEST_ROLE_NAMES) {
        const client = new pg.Client({
          connectionString: victim.urlFor(role),
          application_name: "velexis-testing-int",
        });
        // The session is terminated under the client: its 'error' event must not crash the worker.
        client.on("error", () => undefined);
        await client.connect();
        clients.push(client);
      }
      // velexis_ota_app also holds a transaction open, as a request waiting on a supplier would.
      await clients[3]?.query("BEGIN");
      await clients[3]?.query("SELECT 1");
      const sessions = await adminQuery<{ usename: string }>(
        "SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = $1 ORDER BY 1",
        [victim.name],
      );
      expect(sessions.map((row) => row.usename)).toEqual(
        TEST_ROLE_NAMES.map((role) => TEST_ROLES[role].user).sort(),
      );

      await victim.drop();

      expect(await databaseExists(victim.name)).toBe(false);
      for (const client of clients) {
        await expect(client.query("SELECT 1")).rejects.toThrow();
      }
      // Idempotent.
      await expect(victim.drop()).resolves.toBeUndefined();
    } finally {
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
      await victim.drop();
    }
  });
});

describe("the global setup", () => {
  /** What a run of the global setup gave, observed in the setup hook; the test below asserts on it. */
  interface SetupRun {
    readonly name: string | undefined;
    readonly existed: boolean;
    readonly throwawayExisted: boolean;
    readonly sessions: unknown[];
    readonly cloneCustomers: Awaited<ReturnType<typeof customerIds>>;
    readonly leftoverExisted: boolean;
    readonly leftovers: readonly string[];
    readonly oursSurvived: boolean;
    readonly existsAfterTeardown: boolean;
    readonly leftoversAfterTeardown: readonly boolean[];
  }
  let observed: SetupRun;

  // The global setup builds a whole template (it migrates three sets), then the teardown drops it: a few seconds, more
  // on a busy runner. It runs here, in the setup hook with TEMPLATE_TIMEOUT_MS, and not inside the test's 5 s.
  beforeAll(async () => {
    // A clone of this run's template, which the other run's teardown must leave alone.
    const ours = await createTestDatabase();
    const provided = new Map<string, string>();
    const teardown = await setup({ provide: (key, value) => provided.set(key, value) });
    const name = provided.get("velexisTestTemplateDatabase");
    const leftovers: string[] = [];
    let existed: boolean;
    let throwawayExisted: boolean;
    let sessions: unknown[];
    let cloneCustomers: SetupRun["cloneCustomers"];
    let leftoverExisted: boolean;
    try {
      existed = await databaseExists(name as string);
      // The throwaway database whose DROP flushed the template's files (flushTemplateFiles) is gone again.
      throwawayExisted = await databaseExists(`${name as string}_flush`);
      // A template keeps no session of its own after the build, so it can be cloned: once the build's sessions have
      // exited (a bounded wait, SESSIONS_END_WAIT), none is left; the test asserts that.
      sessions = await sessionsLeftOn(name as string);
      const clone = await createTestDatabase({ template: name });
      cloneCustomers = await customerIds(clone);
      await clone.drop();
      // A clone whose test file never called drop() (it crashed before afterAll): the teardown removes it.
      const leftover = await createTestDatabase({ template: name });
      leftovers.push(leftover.name);
      leftoverExisted = await databaseExists(leftover.name);
    } finally {
      await teardown();
    }
    // (Should anything above fail, this run's own teardown drops `ours`.)
    const oursSurvived = await databaseExists(ours.name);
    await ours.drop();
    observed = {
      name,
      existed,
      throwawayExisted,
      sessions,
      cloneCustomers,
      leftoverExisted,
      leftovers,
      oursSurvived,
      existsAfterTeardown: await databaseExists(name as string),
      leftoversAfterTeardown: await Promise.all(leftovers.map(async (leftover) => databaseExists(leftover))),
    };
  }, TEMPLATE_TIMEOUT_MS);

  it("builds a template, provides its name to the test files, and drops it at teardown with leftover clones", () => {
    const { name } = observed;
    expect(name).toMatch(/^velexis_test_tpl_[a-z0-9]+_[0-9a-f]{6}$/);
    expect(name).not.toBe(templateName());
    expect(observed.existed).toBe(true);
    expect(observed.sessions).toEqual([]);
    expect(observed.cloneCustomers).toEqual({ tenant_alpha: [], tenant_beta: [] });
    expect(observed.leftoverExisted).toBe(true);

    expect(observed.oursSurvived).toBe(true);
    expect(observed.existsAfterTeardown).toBe(false);
    expect(observed.leftovers).toHaveLength(1);
    for (const existsAfter of observed.leftoversAfterTeardown) {
      expect(existsAfter).toBe(false);
    }
  });

  it("leaves no throwaway database of the build behind [FIX-W60-TESTS]", () => {
    expect(observed.existed).toBe(true);
    expect(observed.throwawayExisted).toBe(false);
  });
});

describe("two test files running in parallel", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await leave("first");
    await db?.drop();
  });

  it(
    "each get their own database, and changes in one are invisible to the other [X-015 AC1]",
    async () => {
      await writeMarkers(db, "first");
      // test-database-parallel.int.test.ts has written its own rows into its own database by now.
      const other = await arrive("first", db.name);
      // Their own databases, cloned from the one template of the run (X-015 AC2).
      expect(other.database).toMatch(new RegExp(`^${TEST_DATABASE_PREFIX}`));
      expect(other.database).not.toBe(db.name);
      expect(other.template).toBe(templateName());
      expect(await customerIds(db)).toEqual({
        tenant_alpha: [markerId("first", "tenant_alpha")],
        tenant_beta: [markerId("first", "tenant_beta")],
      });
    },
    BARRIER_TIMEOUT_MS + 10_000,
  );
});

describe("the global setup's teardown while a clone's drop still runs", () => {
  /** How the clone's drop and the teardown ended (`fulfilled`, or the reason), and what was left. */
  interface RaceRun {
    readonly outcomes: readonly string[];
    readonly cloneExistsAfter: boolean;
    readonly templateExistsAfter: boolean;
  }
  let observed: RaceRun;
  /** The template and the clone this block made; afterAll removes what a failed run left of them. */
  const made: string[] = [];

  // A file's afterAll that went past its hook budget leaves its clone's DROP running while Vitest starts the global
  // teardown (FIX-W60-TESTS). During that DROP, PostgreSQL marks the clone invalid (datconnlimit -2), and an ALTER
  // DATABASE on it fails with a FATAL 55000; the teardown must still drop the clone and the template. Whether the
  // teardown meets the clone in that window depends on timing (it did in 6 of 6 local runs with the dropDatabase of
  // before FIX-W60-TESTS, and this test failed each time with "cannot alter invalid database"); the outcome must not.
  // The global setup builds a whole template, so this runs in the setup hook with TEMPLATE_TIMEOUT_MS, and not inside
  // the test's 5 s. The block comes after "two test files running in parallel", so its template build never delays
  // this file's arrival at the barrier, where test-database-parallel.int.test.ts waits at most BARRIER_TIMEOUT_MS.
  beforeAll(async () => {
    const provided = new Map<string, string>();
    const teardown = await setup({ provide: (key, value) => provided.set(key, value) });
    const template = provided.get(TEMPLATE_DATABASE_KEY) as string;
    made.push(template);
    let clone: TestDatabase;
    try {
      clone = await createTestDatabase({ template });
    } catch (error) {
      await teardown();
      throw error;
    }
    made.push(clone.name);
    // The clone's drop starts first and is not awaited before the teardown starts.
    const settled = await Promise.allSettled([clone.drop(), teardown()]);
    observed = {
      outcomes: settled.map((result) =>
        result.status === "fulfilled" ? "fulfilled" : String(result.reason),
      ),
      cloneExistsAfter: await databaseExists(clone.name),
      templateExistsAfter: await databaseExists(template),
    };
  }, TEMPLATE_TIMEOUT_MS);

  // Nothing is left when the test passes. After a failure the clone and the template go here, best effort, so that a
  // failed run leaves no database behind (this run's teardown drops only the clones of its own run id).
  afterAll(async () => {
    for (const name of made) {
      await dropDatabase(adminUrl, name).catch(() => undefined);
    }
  });

  it("lets both resolve and leaves neither the clone nor the template [FIX-W60-TESTS]", () => {
    expect(observed.outcomes).toEqual(["fulfilled", "fulfilled"]);
    expect(observed.cloneExistsAfter).toBe(false);
    expect(observed.templateExistsAfter).toBe(false);
  });
});
