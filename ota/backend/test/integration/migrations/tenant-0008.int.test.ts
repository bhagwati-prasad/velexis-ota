// Tenant migration 0008 on PostgreSQL 16 (OBE-196; ota/docs/data-model.md, conventions §9,
// ota/backend/migrations/README.md): the actor `platform_staff` of `staff_actions`, a holder of the reconciliation role
// of Velexis staff acting through the support interface, with the platform account's id by value.
//   - upgrade: a schema at the previous version (0001 to 0005 and OBE-113's 0007, the files before 0008) with a row of
//     every actor the console writes; the release's folder applies 0008 (expand, in the schema's transaction), the rows
//     survive, both CHECKs are validated, and the old inline CHECK of `actor_type` is gone;
//   - the rule: `platform_staff` takes `actor_id = account_id = acc_…` and no staff id or role, and the four actors of
//     before are taken as before; anything else is refused by `staff_actions_actor_type_ck` or `staff_actions_actor_ck`.
// 0006 is reserved for OBE-105 and 0007 is OBE-113's: the runner orders the files by number and needs no unbroken
// sequence. Rows are written as velexis_ota_app through tenantTx; the catalogue is read as velexis_migrator.
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Insertable,
  type Kysely,
  type PlatformDatabase,
  type TenantDatabase,
  type TenantDb,
} from "@velexis/db";
import { BASELINE_FILE, migrateTenantSchema } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";

const MIGRATION_ID = "0008_allow_platform_staff_actor";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
/** The files before 0008, as a schema at version N-1 has them: 0001 to 0005 and OBE-113's 0007. */
const PREVIOUS_FILES = [
  BASELINE_FILE,
  "0002_add_mvp_tenant_deltas.sql",
  "0003_add_booking_sync_claim.sql",
  "0004_add_payment_card_fee_lines.sql",
  "0005_add_cancellation_claim_tighten_calling_codes.sql",
  "0007_add_offer_source_columns.sql",
];
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";

const quietPoolLogger = { error: (): void => undefined };

let db: TestDatabase;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: catalogue queries on the tenant schemas (test code may name a schema). */
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let app: TenantDb;
const folders: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 1,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 1,
  });
  app = createTenantDb(otaPool, { appEnv: "test" });
}, 60_000);

afterAll(async () => {
  await otaPool?.end();
  await migratorPool?.end();
  await Promise.all(folders.map((dir) => rm(dir, { recursive: true, force: true })));
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe-196-n-minus-1-"));
  folders.push(dir);
  for (const file of PREVIOUS_FILES) {
    await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
  }
  return dir;
}

const provision = (schema: string, dir = TENANT_MIGRATIONS_DIR) =>
  migrateTenantSchema({ schema, dir, url: db.urlFor("provisioner"), create: true });

/** As `migrate.js tenant` and the deploy fan-out run the release (velexis_migrator, no --create). */
const migrate = (schema: string) =>
  migrateTenantSchema({ schema, dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

type StaffActionRow = Insertable<TenantDatabase["staff_actions"]>;

/** A staff_actions row of `actor`, with the other columns a console row has. */
const row = (actor: Partial<StaffActionRow>, outcome = "succeeded"): StaffActionRow => ({
  id: newId("sact"),
  action: "support.handoff_redeemed",
  target_type: "booking",
  target_id: newId("bkg"),
  outcome,
  request_id: "req_obe196",
  ...actor,
});

const ACCOUNT_ID = newId("acc");
const STAFF_ID = newId("stf");
const KEY_ID = newId("key");

/** One row of every actor the console wrote before 0008. */
const ROWS_BEFORE: readonly StaffActionRow[] = [
  row({
    actor_type: "staff",
    actor_id: STAFF_ID,
    staff_id: STAFF_ID,
    account_id: ACCOUNT_ID,
    staff_role: "agent",
  }),
  row({ actor_type: "staff", actor_id: null, staff_id: null, staff_email: "who@example.com" }, "denied"),
  row({ actor_type: "api_key", actor_id: KEY_ID, staff_id: null }),
  row({ actor_type: "system", actor_id: null, staff_id: null }),
];

const insert = (schema: string, value: StaffActionRow) =>
  tenantTx(app, schema, (trx) => trx.insertInto("staff_actions").values(value).execute());

async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string | undefined; constraint: string | undefined }> {
  const error = (await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as { code?: string; constraint?: string } | undefined;
  expect(error, "the insert was expected to fail").toBeInstanceOf(Error);
  return { code: error?.code, constraint: error?.constraint };
}

/** The CHECK constraints of staff_actions: name, definition, validated. */
async function checksOf(
  schema: string,
): Promise<Array<{ name: string; validated: boolean; definition: string }>> {
  const { rows } = await sql<{ name: string; validated: boolean; definition: string }>`
    SELECT conname AS name, convalidated AS validated, pg_get_constraintdef(oid) AS definition
    FROM pg_catalog.pg_constraint
    WHERE conrelid = ${`${schema}.staff_actions`}::regclass AND contype = 'c' AND conname LIKE 'staff_actions_actor%'
    ORDER BY conname`.execute(migrator);
  return rows;
}

describe("tenant migration 0008 on PostgreSQL (OBE-196)", () => {
  it("[OBE-196] upgrades a schema at the previous version: expand, one transaction, the rows of every actor kept, both CHECKs validated", async () => {
    const schema = "tenant_m8_upgrade";
    await provision(schema, await previousReleaseFolder());
    for (const value of ROWS_BEFORE) {
      await insert(schema, value);
    }
    expect((await checksOf(schema)).map((check) => check.name)).toEqual([
      "staff_actions_actor_ck",
      "staff_actions_actor_type_check",
    ]);

    const result = await migrate(schema);

    // The release's folder also holds 0009 (OBE-125), 0010 (OBE-145), 0011 (OBE-168), 0012 (OBE-149), 0013 (OBE-159),
    // 0014 (OBE-153), 0015 (OBE-162), 0016 (OBE-165) and 0017 (OBE-192), which follow 0008.
    expect(result.applied.map((file) => [file.id, file.phase, file.transaction, file.status])).toEqual([
      [MIGRATION_ID, "expand", true, "applied"],
      ["0009_add_booking_source_columns", "expand", true, "applied"],
      ["0010_add_booking_supplier_fence", "expand", true, "applied"],
      ["0011_add_booking_supplier_orders", "expand", true, "applied"],
      ["0012_add_supplier_request_supply_id", "expand", true, "applied"],
      ["0013_allow_pkfare_supplier_requests", "expand", true, "applied"],
      ["0014_allow_offer_content_types", "expand", true, "applied"],
      ["0015_add_priced_offer_reference_columns", "expand", true, "applied"],
      ["0016_add_priced_offer_expected_debit", "expand", true, "applied"],
      ["0017_add_offer_price_adjustment", "expand", true, "applied"],
    ]);
    expect(result.applied[0]?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    const checks = await checksOf(schema);
    expect(checks.map(({ name, validated }) => [name, validated])).toEqual([
      ["staff_actions_actor_ck", true],
      ["staff_actions_actor_type_ck", true],
    ]);
    expect(checks.find((check) => check.name === "staff_actions_actor_type_ck")?.definition).toContain(
      "'platform_staff'",
    );
    const kept = await tenantTx(app, schema, (trx) =>
      trx.selectFrom("staff_actions").select(["id", "actor_type", "actor_id"]).orderBy("id").execute(),
    );
    expect(kept).toEqual(
      ROWS_BEFORE.map(({ id, actor_type, actor_id }) => ({
        id,
        actor_type,
        actor_id: actor_id ?? null,
      })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    );
    // A second run applies nothing.
    expect(await migrate(schema)).toMatchObject({ applied: [] });
  });

  it("[OBE-196 AC4] takes platform_staff with the platform account by value and refuses it with a staff id, a role or another id", async () => {
    const schema = "tenant_m8_rule";
    await provision(schema);

    const accountId = newId("acc");
    await insert(
      schema,
      row({ actor_type: "platform_staff", actor_id: accountId, account_id: accountId, staff_id: null }),
    );
    for (const value of ROWS_BEFORE) {
      await insert(schema, { ...value, id: newId("sact") });
    }

    const refused = [
      // Another account than the actor, no account, or a staff or key id as the actor.
      row({ actor_type: "platform_staff", actor_id: accountId, account_id: newId("acc") }),
      row({ actor_type: "platform_staff", actor_id: accountId, account_id: null }),
      row({ actor_type: "platform_staff", actor_id: STAFF_ID, account_id: STAFF_ID }),
      row({ actor_type: "platform_staff", actor_id: null, account_id: null }),
      // A staff member or a role beside it: the role holder is no member of the OTA.
      row({ actor_type: "platform_staff", actor_id: accountId, account_id: accountId, staff_id: STAFF_ID }),
      row({ actor_type: "platform_staff", actor_id: accountId, account_id: accountId, staff_role: "owner" }),
    ];
    for (const value of refused) {
      expect(await refusal(insert(schema, value))).toEqual({
        code: CHECK_VIOLATION,
        constraint: "staff_actions_actor_ck",
      });
    }
    expect(await refusal(insert(schema, row({ actor_type: "customer", actor_id: newId("cus") })))).toEqual({
      code: CHECK_VIOLATION,
      // PostgreSQL checks the CHECKs in the order of their names: the actor rule refuses it first (no branch has the
      // value), and the type rule names the value list (checksOf above).
      constraint: "staff_actions_actor_ck",
    });
    const stored = await tenantTx(app, schema, (trx) =>
      trx
        .selectFrom("staff_actions")
        .select(["actor_type", "actor_id", "account_id", "staff_id", "staff_role"])
        .where("actor_type", "=", "platform_staff")
        .execute(),
    );
    expect(stored).toEqual([
      {
        actor_type: "platform_staff",
        actor_id: accountId,
        account_id: accountId,
        staff_id: null,
        staff_role: null,
      },
    ]);
    // Documented like every column and constraint (conventions §9).
    const { rows } = await sql<{ comment: string | null }>`
      SELECT obj_description(oid, 'pg_constraint') AS comment FROM pg_catalog.pg_constraint
      WHERE conrelid = ${`${schema}.staff_actions`}::regclass AND conname = 'staff_actions_actor_ck'`.execute(
      migrator,
    );
    expect(rows.map((entry) => (entry.comment ?? "").includes("platform_staff"))).toEqual([true]);
  });
});
