// Tenant migration 0010 on PostgreSQL 16 (OBE-145; multi-supplier plan §4.9, plan key BM3-04, "Each background job
// query names the supplier it serves": the Amadeus retry and reconciliation jobs select Amadeus rows only, and a
// database CHECK and fence tests hold this; conventions §9, ota/backend/migrations/README.md,
// ota/docs/data-model.md §3.14):
//   - from scratch: the release's files on an empty schema; the CHECK `bookings_supplier_fence_ck` on `bookings`,
//     validated, with its comment: a booking of another supplier than Amadeus holds no `amadeus_order_id`, no
//     ticketing retry time (`ticketing_next_attempt_at`) and no reconciliation window (`reconcile_until`); it names no
//     list of suppliers;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0009) with Amadeus bookings that hold the
//     three columns and a booking of the fake source that holds none; the deploy fan-out (`migrateTenants` as
//     velexis_migrator) applies 0010, added NOT VALID and then validated: no table or row rewritten (the table keeps
//     its file and every row its xmin), and the table ends with the catalogue of a fresh schema;
//   - the refusal: on a booking of the fake source and of an unknown supplier, an insert or an update that sets any
//     one of the three columns fails on the CHECK (SQLSTATE 23514, the constraint's name); an Amadeus booking keeps all
//     three;
//   - a schema at 0009 that holds another supplier's booking with one of the three columns stops at 0009: the
//     validation fails, the schema's transaction rolls back, and nothing changes.
// 0006 is reserved for OBE-105. The file runs on its own clone of the @velexis/testing template. Tenant rows are
// written and read as velexis_ota_app through tenantTx, the application's path; the catalogue is read as
// velexis_migrator (test code may name a schema, application code never). Every test uses schemas of its own.
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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
import { migrateTenants, migrateTenantSchema, TenantMigrationFailedError } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { amadeusOrderColumns } from "../../../src/bookings/supplier-order";
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import { FakeAdapter } from "../../supply/fake-adapter";

const MIGRATION_ID = "0010_add_booking_supplier_fence";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0009_add_booking_source_columns";
/** The release's file after 0010: OBE-168's table booking_supplier_orders, which provisioning and the fan-out apply after it. */
const NEXT_ID = "0011_add_booking_supplier_orders";
/** The release's file after 0011: OBE-149's supply id of the supplier calls, which provisioning and the fan-out apply too. */
const SUPPLY_ID_COLUMN_ID = "0012_add_supplier_request_supply_id";
/** OBE-159's file after it: the PKFare calls of the call log, which does not touch bookings either. */
const PKFARE_REQUESTS_ID = "0013_allow_pkfare_supplier_requests";
/** OBE-153's file after that: the content types of the offers, which does not touch bookings either. */
const OFFER_CONTENT_TYPES_ID = "0014_allow_offer_content_types";
/** OBE-162's file after that: the price reference columns of the priced offers, which does not touch bookings either. */
const PRICE_REFERENCE_ID = "0015_add_priced_offer_reference_columns";
/** OBE-165's file after that: the expected debit of the priced offers, which does not touch bookings either. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** OBE-192's file after that: the adjustment of Velexis's price rules, which does not touch bookings either. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const CONSTRAINT = "bookings_supplier_fence_ck";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
/** The fake source's supplier (test/supply/fake-adapter.ts): a supplier with an adapter in the tests only. */
const FAKE = new FakeAdapter().supplier;
/** A supplier that no adapter serves: an unknown source. Made up for the test. */
const UNKNOWN = "acme-gds";
/** The three columns of the fence: what only an Amadeus booking may hold. */
const FENCED = ["amadeus_order_id", "ticketing_next_attempt_at", "reconcile_until"] as const;
type Fenced = (typeof FENCED)[number];
const NOW = new Date("2027-03-10T12:00:00.000Z");
const DEPARTURE = new Date("2027-04-15T08:15:00.000Z");

const quietPoolLogger = { error: (): void => undefined };

let db: TestDatabase;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: the platform's tenant rows, and catalogue queries on the tenant schemas. */
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;
const folders: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 2,
  });
  app = createTenantDb(otaPool, { appEnv: "test" });
}, 60_000);

afterAll(async () => {
  await otaPool?.end();
  await migratorPool?.end();
  await Promise.all(folders.map((dir) => rm(dir, { recursive: true, force: true })));
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

// ---- Schemas ----------------------------------------------------------------------------------------------------

/** A tenant migrations folder as the previous release ships it: the release's files before 0010 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe145-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0010_") {
      await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  return dir;
}

/** Provisions `schema` as the OTA worker does (velexis_provisioner, `create`), with this release's files or `dir`. */
const provision = (schema: string, dir = TENANT_MIGRATIONS_DIR) =>
  migrateTenantSchema({ schema, dir, url: db.urlFor("provisioner"), create: true });

/** Inserts a tenant as the platform does (velexis_migrator), so the deploy fan-out targets `tenant_<key>`. */
async function insertTenant(key: string): Promise<void> {
  await migrator
    .insertInto("platform.tenants")
    .values({ id: newId("ten"), key, name: `OTA ${key}`, plan_code: "early_access", status: "active" })
    .execute();
}

async function ledgerIds(schema: string): Promise<string[]> {
  return tenantTx(app, schema, async (trx) =>
    (await trx.selectFrom("schema_migrations").select("id").orderBy("id").execute()).map((row) => row.id),
  );
}

/** The fence's CHECK on `bookings` in `schema`: its definition, validation state and comment, or undefined. */
async function fence(
  schema: string,
): Promise<{ definition: string; validated: boolean; comment: string | null } | undefined> {
  const { rows } = await sql<{ definition: string; validated: boolean; comment: string | null }>`
    SELECT pg_get_constraintdef(oid) AS definition, convalidated AS validated,
      obj_description(oid, 'pg_constraint') AS comment
    FROM pg_catalog.pg_constraint
    WHERE conrelid = ${`${schema}.bookings`}::regclass AND conname = ${CONSTRAINT}`.execute(migrator);
  return rows[0];
}

/** The normalised catalogue of `bookings` in `schema`: columns, constraints with their comments, indexes, privileges. */
async function catalogue(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    WITH rel AS (SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = 'bookings'),
    lines AS (
      SELECT format('column %s %s %s %s %s', column_name, data_type, is_nullable, coalesce(column_default, ''),
        ordinal_position) AS line
      FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = 'bookings'
      UNION ALL SELECT format('index %s', indexdef) FROM pg_catalog.pg_indexes
        WHERE schemaname = ${schema} AND tablename = 'bookings'
      UNION ALL SELECT format('constraint %s %s validated=%s comment=%s', co.conname, pg_get_constraintdef(co.oid),
        co.convalidated, coalesce(obj_description(co.oid, 'pg_constraint'), ''))
        FROM pg_catalog.pg_constraint co JOIN rel ON rel.oid = co.conrelid
      UNION ALL SELECT format('acl %s', c.relacl) FROM pg_catalog.pg_class c JOIN rel ON rel.oid = c.oid
    )
    SELECT replace(line, ${schema}, '<schema>') AS line FROM lines ORDER BY 1`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The file node of `bookings`: an ALTER that rewrote the table would give it a new one. */
async function fileNode(schema: string): Promise<string> {
  const { rows } = await sql<{ node: string }>`
    SELECT c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = 'bookings'`.execute(migrator);
  return rows[0]?.node ?? "";
}

/** Each booking's id and xmin in `schema`: a rewritten row would get a new xmin. */
async function xmins(schema: string): Promise<Array<{ id: string; xmin: string }>> {
  return (
    await sql<{ id: string; xmin: string }>`SELECT id, xmin::text AS xmin FROM ${sql.table(
      `${schema}.bookings`,
    )} ORDER BY id`.execute(migrator)
  ).rows;
}

// ---- Rows -------------------------------------------------------------------------------------------------------

type BookingInsert = Insertable<TenantDatabase["bookings"]>;

/** A booking row of `supplier` with what every booking needs; `overrides` set its state. */
function booking(supplier: string, overrides: Partial<BookingInsert> = {}): BookingInsert {
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "confirmed",
    ticketing_status: "pending",
    supplier,
    first_departure_at: DEPARTURE,
    last_arrival_at: new Date(DEPARTURE.getTime() + 3 * 60 * 60_000),
    currency: "EUR",
    net_amount: "400.00",
    total_amount: "440.00",
    contact_email: "traveller@example.com",
    lead_last_name: "SAMPLE",
    ...overrides,
  };
}

/** The value of each fenced column on a row that holds it. */
const fencedValues = (column: Fenced): Partial<BookingInsert> =>
  ({
    // A made-up order id of its own each time (bookings_amadeus_order_uq).
    amadeus_order_id: { amadeus_order_id: `ORD-${newId("bkg")}` },
    ticketing_next_attempt_at: { ticketing_status: "failed", ticketing_next_attempt_at: NOW },
    // A window needs the create-order attempt's start (bookings_reconcile_ck of 0002).
    reconcile_until: {
      status: "pending",
      create_order_started_at: new Date(NOW.getTime() - 5 * 60_000),
      reconcile_until: new Date(NOW.getTime() + 10 * 60_000),
    },
  })[column];

/** An Amadeus booking that holds all three columns (no real booking does at once; the CHECK allows it). */
const amadeusWithAll = (orderId = `ORD-${newId("bkg")}`): BookingInsert =>
  booking("amadeus", {
    ...amadeusOrderColumns(orderId),
    status: "pending",
    ticketing_next_attempt_at: NOW,
    create_order_started_at: new Date(NOW.getTime() - 5 * 60_000),
    reconcile_until: new Date(NOW.getTime() + 10 * 60_000),
  });

const insertRow = (schema: string, row: BookingInsert) =>
  tenantTx(app, schema, (trx) => trx.insertInto("bookings").values(row).execute());

/** The SQLSTATE and constraint of the error that `promise` fails with. */
async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string | undefined; constraint: string | undefined }> {
  const error = (await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as { code?: string; constraint?: string } | undefined;
  expect(error, "the write was expected to fail").toBeInstanceOf(Error);
  return { code: error?.code, constraint: error?.constraint };
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0010 on PostgreSQL (OBE-145)", () => {
  it("[OBE-145 AC1] applies 0010 to an empty schema, phase expand: bookings_supplier_fence_ck validated, with its comment, naming no list of suppliers", async () => {
    const schema = "tenant_m10_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0011 (OBE-168), 0012 (OBE-149), 0013 (OBE-159), 0014 (OBE-153), 0015 (OBE-162),
    // 0016 (OBE-165) and 0017 (OBE-192), which follow 0010 and do not touch bookings.
    expect(result.applied.slice(-8).map((file) => [file.id, file.phase, file.status])).toEqual([
      [MIGRATION_ID, "expand", "applied"],
      [NEXT_ID, "expand", "applied"],
      [SUPPLY_ID_COLUMN_ID, "expand", "applied"],
      [PKFARE_REQUESTS_ID, "expand", "applied"],
      [OFFER_CONTENT_TYPES_ID, "expand", "applied"],
      [PRICE_REFERENCE_ID, "expand", "applied"],
      [EXPECTED_DEBIT_ID, "expand", "applied"],
      [PRICE_ADJUSTMENT_ID, "expand", "applied"],
    ]);
    expect(result.applied.at(-8)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    expect((await ledgerIds(schema)).slice(-9)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      NEXT_ID,
      SUPPLY_ID_COLUMN_ID,
      PKFARE_REQUESTS_ID,
      OFFER_CONTENT_TYPES_ID,
      PRICE_REFERENCE_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);

    const check = await fence(schema);
    expect(check).toEqual({
      definition:
        "CHECK (((supplier = 'amadeus'::text) OR ((amadeus_order_id IS NULL) AND (ticketing_next_attempt_at IS NULL) AND (reconcile_until IS NULL))))",
      validated: true,
      comment: expect.stringContaining("any supplier but amadeus") as string,
    });
    // It names Amadeus once and no list of suppliers: a new supplier needs no migration.
    expect(check?.definition.match(/'[a-z-]+'::text/g)).toEqual(["'amadeus'::text"]);
    expect(check?.definition).not.toMatch(/\bIN\b|ANY|ALL/);
  });

  describe("upgrade from N-1", () => {
    const schema = "tenant_m10upgrade";
    const referenceSchema = "tenant_m10_reference";
    const amadeusRows = FENCED.map((column) => booking("amadeus", fencedValues(column)));
    const fakeClean = booking(FAKE, { status: "pending", supplier_order_ref: "fake-order-clean" });
    let setUp: Promise<void>;

    beforeAll(async () => {
      setUp = (async () => {
        await insertTenant("m10upgrade");
        await provision(schema, await previousReleaseFolder());
        for (const row of [...amadeusRows, amadeusWithAll(), fakeClean]) {
          await insertRow(schema, row);
        }
        await provision(referenceSchema);
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-145 AC1] upgrades a populated schema with the deploy fan-out: the CHECK added NOT VALID and validated, no row rewritten, the catalogue of a fresh schema", async () => {
      await setUp;
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      expect(await fence(schema)).toBeUndefined();
      const before = await xmins(schema);
      const nodeBefore = await fileNode(schema);

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([
        MIGRATION_ID,
        NEXT_ID,
        SUPPLY_ID_COLUMN_ID,
        PKFARE_REQUESTS_ID,
        OFFER_CONTENT_TYPES_ID,
        PRICE_REFERENCE_ID,
        EXPECTED_DEBIT_ID,
        PRICE_ADJUSTMENT_ID,
      ]);
      // The validation read the rows and rewrote none: the file node and every row's xmin are kept.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      expect((await fence(schema))?.validated).toBe(true);
      // Upgraded or fresh, the table is the same.
      expect(await catalogue(schema)).toEqual(await catalogue(referenceSchema));
      // The fence holds on the upgraded schema too.
      expect(await refusal(insertRow(schema, booking(FAKE, fencedValues("reconcile_until"))))).toEqual({
        code: CHECK_VIOLATION,
        constraint: CONSTRAINT,
      });
    });
  });

  describe("the refusal", () => {
    const schema = "tenant_m10_refusal";
    let setUp: Promise<unknown>;

    beforeAll(async () => {
      setUp = provision(schema);
      await setUp.catch(() => undefined);
    }, 60_000);

    it.each([FAKE, UNKNOWN])(
      "[OBE-145 AC1] refuses each Amadeus-only column on a booking of %s, on insert and on update",
      async (supplier) => {
        await setUp;
        for (const column of FENCED) {
          // An insert that names the column.
          expect(
            await refusal(insertRow(schema, booking(supplier, fencedValues(column)))),
            `insert ${column}`,
          ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
          // An update that gives it to a booking that held none of the three.
          const clean = booking(supplier, { supplier_order_ref: `ref-${newId("bkg")}` });
          await insertRow(schema, clean);
          expect(
            await refusal(
              tenantTx(app, schema, (trx) =>
                trx.updateTable("bookings").set(fencedValues(column)).where("id", "=", clean.id).execute(),
              ),
            ),
            `update ${column}`,
          ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
        }
        // An update that moves an Amadeus booking that holds the columns to another supplier is refused too.
        const amadeus = amadeusWithAll();
        await insertRow(schema, amadeus);
        expect(
          await refusal(
            tenantTx(app, schema, (trx) =>
              trx.updateTable("bookings").set({ supplier }).where("id", "=", amadeus.id).execute(),
            ),
          ),
        ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
      },
    );

    it("[OBE-145 AC1] keeps an Amadeus booking that holds all three columns, and another supplier's that holds none", async () => {
      await setUp;
      const amadeus = amadeusWithAll("eJzTd9f3OBE145All");
      const fake = booking(FAKE, {
        status: "pending",
        supplier_order_ref: "fake-order-ok",
        create_order_started_at: NOW,
        ticketing_status: "in_progress",
        ticketing_last_attempt_at: NOW,
      });
      await insertRow(schema, amadeus);
      await insertRow(schema, fake);

      const stored = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("bookings")
          .select(["id", "supplier", ...FENCED])
          .where("id", "in", [amadeus.id, fake.id])
          .orderBy("supplier")
          .execute(),
      );
      expect(stored).toEqual([
        {
          id: amadeus.id,
          supplier: "amadeus",
          amadeus_order_id: "eJzTd9f3OBE145All",
          ticketing_next_attempt_at: NOW,
          reconcile_until: amadeus.reconcile_until,
        },
        {
          id: fake.id,
          supplier: FAKE,
          amadeus_order_id: null,
          ticketing_next_attempt_at: null,
          reconcile_until: null,
        },
      ]);
    });
  });

  it("[OBE-145 AC1] stops at 0009 a schema that holds another supplier's booking in an Amadeus-only state: the validation fails and nothing changes", async () => {
    const schema = "tenant_m10_stopped";
    await provision(schema, await previousReleaseFolder());
    const fenced = booking(FAKE, fencedValues("ticketing_next_attempt_at"));
    await insertRow(schema, fenced);
    const before = await xmins(schema);

    const refused = await migrateTenantSchema({
      schema,
      dir: TENANT_MIGRATIONS_DIR,
      url: db.urlFor("migrator"),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(TenantMigrationFailedError);
    const failed = refused as TenantMigrationFailedError;
    expect(failed.file).toBe(MIGRATION_FILE);
    expect(failed.failure.code).toBe(CHECK_VIOLATION);
    expect(failed.failure.message).toContain(CONSTRAINT);
    // The schema's transaction rolled back: still at 0009, without the CHECK, the row as it was.
    expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
    expect(await fence(schema)).toBeUndefined();
    expect(await xmins(schema)).toEqual(before);
  });
});
