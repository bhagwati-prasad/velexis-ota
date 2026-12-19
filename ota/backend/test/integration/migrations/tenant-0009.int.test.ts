// Tenant migration 0009 on PostgreSQL 16 (OBE-125; multi-supplier plan §4.1, §4.4 and §4.9, plan key E3-02; the
// lead's rulings S1, S2 and S12; conventions §9, ota/backend/migrations/README.md, ota/docs/data-model.md §3.12):
//   - from scratch: the release's files on an empty schema; `bookings.supplier` (text NOT NULL DEFAULT 'amadeus'),
//     `supply_id` (nullable, the `sup_` prefix CHECK) and `supplier_order_ref` (nullable, no length limit, no pattern),
//     a comment on each, and no CHECK that lists the suppliers;
//   - upgrade: a schema at the previous version (0001 to 0005, 0007 and 0008) with the bookings the previous release
//     writes; the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0009. No row is rewritten (the table
//     keeps its file and every row its xmin), every booking is an Amadeus booking, an insert of the previous release
//     (no new column) still gives one, and the table ends with the catalogue of a fresh schema;
//   - `hasSupplierOrder` as a row (BookingsRepository.booking's columns) and as a query fragment
//     (`hasSupplierOrderSql`): true for an Amadeus booking that holds only `amadeus_order_id` and for a booking that
//     holds only `supplier_order_ref`, false for one that holds neither and for another supplier's that holds only
//     `amadeus_order_id` (on a schema at 0009: OBE-145's 0010 refuses that row, tenant-0010.int.test.ts);
//   - BookingsRepository.insertBooking writes the source it is given and refuses one without a supplier.
// 0006 is reserved for OBE-105. The file runs on its own clone of the @velexis/testing template. Tenant rows are
// written and read as velexis_ota_app through tenantTx, the application's path; the catalogue is read as
// velexis_migrator (test code may name a schema, application code never). Every test uses schemas of its own.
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
import { BASELINE_FILE, migrateTenants, migrateTenantSchema } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository, type BookingInsert } from "../../../src/bookings/bookings.repository";
import {
  amadeusOrderColumns,
  hasSupplierOrder,
  hasSupplierOrderSql,
} from "../../../src/bookings/supplier-order";
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import { AMADEUS_SOURCE } from "../../../src/shopping/offers.repository";

const MIGRATION_ID = "0009_add_booking_source_columns";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
/** The files of the previous release (schema version N-1): 0001 to 0005, OBE-113's 0007 and OBE-196's 0008. */
const PREVIOUS_RELEASE_FILES = [
  BASELINE_FILE,
  "0002_add_mvp_tenant_deltas.sql",
  "0003_add_booking_sync_claim.sql",
  "0004_add_payment_card_fee_lines.sql",
  "0005_add_cancellation_claim_tighten_calling_codes.sql",
  "0007_add_offer_source_columns.sql",
  "0008_allow_platform_staff_actor.sql",
];
const PREVIOUS_VERSION = "0008_allow_platform_staff_actor";
/**
 * The release's file after 0009: OBE-145's supplier fence of the bookings (the CHECK bookings_supplier_fence_ck), which
 * provisioning and the deploy fan-out apply after it.
 */
const SUPPLIER_FENCE_ID = "0010_add_booking_supplier_fence";
/** The release's file after 0010: OBE-168's table booking_supplier_orders, which the deploy fan-out applies after it. */
const SUPPLIER_ORDERS_ID = "0011_add_booking_supplier_orders";
/** The release's file after 0011: OBE-149's supply id of the supplier calls, which the deploy fan-out applies after it. */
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
/** The files of a schema at 0009, before OBE-145's 0010: the previous release's and 0009. */
const FILES_UP_TO_0009 = [...PREVIOUS_RELEASE_FILES, MIGRATION_FILE];
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
const DEPARTURE = new Date("2027-01-15T08:15:00.000Z");
/** A supply id in the platform's format (`sup_` + 16 Crockford base32 characters), made up for the test. */
const SUPPLY_ID = "sup_0A1B2C3D4E5F6G7H";
/**
 * A made-up opaque order reference of another supplier: long, with "+", "/" and "=", kept whole. It is not copied
 * from docs/pkfare/.
 */
const LONG_REFERENCE = `${"T3JkZXJSZWY+/=".repeat(300)}end+/==`;

const quietPoolLogger = { error: (): void => undefined };

let db: TestDatabase;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: the platform's tenant rows, and catalogue queries on the tenant schemas. */
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;
const bookings = new BookingsRepository();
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

/**
 * A tenant migrations folder as the previous release ships it: schema version N-1 (or, with `files`, the folder of
 * those files).
 */
async function previousReleaseFolder(files: readonly string[] = PREVIOUS_RELEASE_FILES): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe125-n-minus-1-"));
  folders.push(dir);
  for (const file of files) {
    await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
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

interface ColumnFacts {
  readonly type: string;
  readonly nullable: boolean;
  readonly default: string | null;
  readonly maxLength: number | null;
}

/** The columns of `bookings` in `schema`, as the catalogue gives them: type, nullability, default and length limit. */
async function bookingColumns(schema: string): Promise<Record<string, ColumnFacts>> {
  const { rows } = await sql<{
    column: string;
    type: string;
    nullable: boolean;
    default: string | null;
    max_length: number | null;
  }>`
    SELECT column_name AS column, data_type AS type, is_nullable = 'YES' AS nullable, column_default AS default,
      character_maximum_length AS max_length
    FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = 'bookings'`.execute(
    migrator,
  );
  return Object.fromEntries(
    rows.map((row) => [
      row.column,
      { type: row.type, nullable: row.nullable, default: row.default, maxLength: row.max_length },
    ]),
  );
}

/** The CHECK constraints of `bookings`: name → definition and validation state. */
async function bookingChecks(
  schema: string,
): Promise<Record<string, { definition: string; validated: boolean }>> {
  const { rows } = await sql<{ name: string; definition: string; validated: boolean }>`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition, convalidated AS validated
    FROM pg_catalog.pg_constraint WHERE conrelid = ${`${schema}.bookings`}::regclass AND contype = 'c'`.execute(
    migrator,
  );
  return Object.fromEntries(
    rows.map((row) => [row.name, { definition: row.definition, validated: row.validated }]),
  );
}

/** The comment of each column of `bookings`, as `pg_description` holds them. */
async function bookingComments(schema: string): Promise<Record<string, string>> {
  const { rows } = await sql<{ column: string; comment: string }>`
    SELECT a.attname AS column, d.description AS comment FROM pg_catalog.pg_description d
    JOIN pg_catalog.pg_attribute a ON a.attrelid = d.objoid AND a.attnum = d.objsubid
    WHERE d.objoid = ${`${schema}.bookings`}::regclass AND d.classoid = 'pg_catalog.pg_class'::regclass
      AND d.objsubid > 0`.execute(migrator);
  return Object.fromEntries(rows.map((row) => [row.column, row.comment]));
}

/** The normalised catalogue of `bookings` in `schema`: columns, constraints, indexes, comments and privileges. */
async function catalogue(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    WITH rel AS (SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = 'bookings'),
    lines AS (
      SELECT format('column %s %s %s %s %s %s', column_name, data_type, coalesce(character_maximum_length::text, ''),
        is_nullable, coalesce(column_default, ''), ordinal_position) AS line
      FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = 'bookings'
      UNION ALL SELECT format('index %s', indexdef) FROM pg_catalog.pg_indexes
        WHERE schemaname = ${schema} AND tablename = 'bookings'
      UNION ALL SELECT format('constraint %s %s validated=%s', co.conname, pg_get_constraintdef(co.oid), co.convalidated)
        FROM pg_catalog.pg_constraint co JOIN rel ON rel.oid = co.conrelid
      UNION ALL SELECT format('comment %s %s', coalesce(a.attname, ''), d.description)
        FROM pg_catalog.pg_description d JOIN rel ON rel.oid = d.objoid
        AND d.classoid = 'pg_catalog.pg_class'::regclass
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = rel.oid AND a.attnum = d.objsubid AND d.objsubid > 0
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

// ---- Rows -------------------------------------------------------------------------------------------------------

type BookingRowInsert = Insertable<TenantDatabase["bookings"]>;

/** A booking as the previous release inserts it: no supplier, supply id or supplier order reference. */
function previousReleaseBooking(overrides: Partial<BookingInsert> = {}): BookingInsert {
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "confirmed",
    ticketing_status: "pending",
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

/** Inserts `row` as given, through tenantTx (a raw insert: the columns it names and no more). */
const insertRaw = (schema: string, row: BookingRowInsert) =>
  tenantTx(app, schema, (trx) => trx.insertInto("bookings").values(row).execute());

const sourceOf = (schema: string, id: string) =>
  tenantTx(app, schema, (trx) =>
    trx
      .selectFrom("bookings")
      .select(["supplier", "supply_id", "supplier_order_ref", "amadeus_order_id"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );

async function refusal(promise: Promise<unknown>): Promise<{ code: string | undefined; message: string }> {
  const error = (await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as { code?: string; message: string } | undefined;
  expect(error, "the insert was expected to fail").toBeInstanceOf(Error);
  return { code: error?.code, message: error?.message ?? "" };
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0009 on PostgreSQL (OBE-125)", () => {
  it("[OBE-125 AC1] applies 0009 to an empty schema, phase expand: supplier, supply_id and supplier_order_ref on bookings, each with its comment, no CHECK of the suppliers", async () => {
    const schema = "tenant_m9_scratch";
    // The release's files up to 0009: OBE-145's 0010 follows with a CHECK that names Amadeus (no list of suppliers),
    // which tenant-0010.int.test.ts checks; this test is about 0009's own columns and CHECKs.
    const result = await provision(schema, await previousReleaseFolder(FILES_UP_TO_0009));

    expect(result.created).toBe(true);
    expect(result.applied.at(-1)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-1)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    expect((await ledgerIds(schema)).at(-1)).toBe(MIGRATION_ID);

    const columns = await bookingColumns(schema);
    expect(columns["supplier"]).toEqual({
      type: "text",
      nullable: false,
      default: "'amadeus'::text",
      maxLength: null,
    });
    expect(columns["supply_id"]).toEqual({ type: "text", nullable: true, default: null, maxLength: null });
    expect(columns["supplier_order_ref"]).toEqual({
      type: "text",
      nullable: true,
      default: null,
      maxLength: null,
    });

    // supply_id keeps the prefix of a supply id; no CHECK names the suppliers or gives the reference a pattern.
    const checks = Object.values(await bookingChecks(schema));
    expect(checks.filter((check) => check.definition.includes("supply_id"))).toEqual([
      { definition: "CHECK ((supply_id ~~ 'sup\\_%'::text))", validated: true },
    ]);
    expect(
      checks.filter((check) =>
        /supplier_order_ref|supplier IN|supplier = ANY|\(supplier\b/.test(check.definition),
      ),
    ).toEqual([]);

    const comments = await bookingComments(schema);
    for (const column of ["supplier", "supply_id", "supplier_order_ref"]) {
      expect((comments[column] ?? "").length, column).toBeGreaterThan(20);
    }
  });

  describe("upgrade from N-1", () => {
    const schema = "tenant_m9upgrade";
    const referenceSchema = "tenant_m9_reference";
    const withOrder = previousReleaseBooking({ amadeus_order_id: "eJzTd9f3NjIJdgMADeQCtg" });
    const pending = previousReleaseBooking({ status: "pending" });
    let setUp: Promise<void>;

    beforeAll(async () => {
      setUp = (async () => {
        await insertTenant("m9upgrade");
        await provision(schema, await previousReleaseFolder());
        await insertRaw(schema, withOrder);
        await insertRaw(schema, pending);
        await provision(referenceSchema);
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-125 AC1] [OBE-125 AC2] upgrades a populated schema with the deploy fan-out: no row rewritten, every booking an Amadeus booking, an insert without the new columns still one, the catalogue of a fresh schema", async () => {
      await setUp;
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const xmins = async () =>
        (
          await sql<{ id: string; xmin: string }>`SELECT id, xmin::text AS xmin FROM ${sql.table(
            `${schema}.bookings`,
          )} ORDER BY id`.execute(migrator)
        ).rows;
      const before = await xmins();
      const nodeBefore = await fileNode(schema);

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([
        MIGRATION_ID,
        SUPPLIER_FENCE_ID,
        SUPPLIER_ORDERS_ID,
        SUPPLY_ID_COLUMN_ID,
        PKFARE_REQUESTS_ID,
        OFFER_CONTENT_TYPES_ID,
        PRICE_REFERENCE_ID,
        EXPECTED_DEBIT_ID,
        PRICE_ADJUSTMENT_ID,
      ]);
      // No table was rewritten and no row either: the file node and every row's xmin are kept.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins()).toEqual(before);
      // Every booking of the previous release is an Amadeus booking, with no supply id or supplier order reference.
      expect(await sourceOf(schema, withOrder.id)).toEqual({
        supplier: "amadeus",
        supply_id: null,
        supplier_order_ref: null,
        amadeus_order_id: withOrder.amadeus_order_id,
      });
      expect(await sourceOf(schema, pending.id)).toMatchObject({
        supplier: "amadeus",
        supplier_order_ref: null,
      });

      // An insert of the previous release during the fan-out, which names no new column, is an Amadeus booking.
      const late = previousReleaseBooking({ amadeus_order_id: "eJzTd9f3LateOrder" });
      await insertRaw(schema, late);
      expect(await sourceOf(schema, late.id)).toEqual({
        supplier: "amadeus",
        supply_id: null,
        supplier_order_ref: null,
        amadeus_order_id: "eJzTd9f3LateOrder",
      });

      // Upgraded or fresh, the table is the same.
      expect(await catalogue(schema)).toEqual(await catalogue(referenceSchema));
      // A second run applies nothing.
      expect(
        await migrateTenantSchema({ schema, dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") }),
      ).toMatchObject({ applied: [] });
    });
  });

  describe("hasSupplierOrder, as a row and as a query fragment", () => {
    const schema = "tenant_m9_rule";
    const rows = {
      amadeusOrderIdOnly: previousReleaseBooking({ amadeus_order_id: "eJzTd9f3OnlyAmadeus" }),
      supplierOrderRefOnly: previousReleaseBooking({ supplier_order_ref: LONG_REFERENCE }),
      neither: previousReleaseBooking({ status: "pending" }),
      otherWithAmadeusOrderIdOnly: previousReleaseBooking({ amadeus_order_id: "eJzTd9f3NotTheFake" }),
      both: previousReleaseBooking(amadeusOrderColumns("eJzTd9f3BothColumns")),
    };
    const expected: Record<keyof typeof rows, boolean> = {
      amadeusOrderIdOnly: true,
      supplierOrderRefOnly: true,
      neither: false,
      otherWithAmadeusOrderIdOnly: false,
      both: true,
    };
    let setUp: Promise<void>;

    beforeAll(async () => {
      setUp = (async () => {
        // A schema at 0009: since OBE-145's 0010 the CHECK bookings_supplier_fence_ck refuses another supplier's
        // booking that holds amadeus_order_id, so the rule meets such a row only on a schema that the deploy fan-out
        // has not brought to 0010 yet (tenant-0010.int.test.ts shows the refusal). Since OBE-143
        // BookingsRepository.booking also reads OBE-168's table booking_supplier_orders (the held-back confirmation),
        // so the schema gets 0011's table too, without 0010's CHECK.
        await provision(
          schema,
          await previousReleaseFolder([...FILES_UP_TO_0009, `${SUPPLIER_ORDERS_ID}.sql`]),
        );
        await tenantTx(app, schema, async (trx) => {
          await bookings.insertBooking(trx, AMADEUS_SOURCE, rows.amadeusOrderIdOnly);
          await bookings.insertBooking(trx, { supplier: "fake", supplyId: null }, rows.supplierOrderRefOnly);
          await bookings.insertBooking(trx, AMADEUS_SOURCE, rows.neither);
          await bookings.insertBooking(
            trx,
            { supplier: "fake", supplyId: null },
            rows.otherWithAmadeusOrderIdOnly,
          );
          await bookings.insertBooking(trx, AMADEUS_SOURCE, rows.both);
        });
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-125 AC2] is true for a booking that holds only amadeus_order_id and for one that holds only supplier_order_ref, false for neither, on the rows BookingsRepository.booking reads", async () => {
      await setUp;
      for (const [name, row] of Object.entries(rows) as Array<[keyof typeof rows, BookingInsert]>) {
        const read = await tenantTx(app, schema, (trx) => bookings.booking(trx, row.id));
        if (read === undefined) {
          throw new Error(`booking ${name} not read`);
        }
        expect(hasSupplierOrder(read), name).toBe(expected[name]);
      }
      // The other supplier's reference is stored whole.
      expect((await sourceOf(schema, rows.supplierOrderRefOnly.id)).supplier_order_ref).toBe(LONG_REFERENCE);
    });

    it("[OBE-125 AC2] selects the same bookings in SQL, with an alias and with the table's name", async () => {
      await setUp;
      const want = (Object.keys(rows) as Array<keyof typeof rows>)
        .filter((name) => expected[name])
        .map((name) => rows[name].id)
        .sort();
      const aliased = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("bookings as b")
          .select("b.id")
          .where(hasSupplierOrderSql("b"))
          .orderBy("b.id")
          .execute(),
      );
      expect(aliased.map((row) => row.id)).toEqual(want);
      const named = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("bookings")
          .select("bookings.id")
          .where(hasSupplierOrderSql("bookings"))
          .orderBy("bookings.id")
          .execute(),
      );
      expect(named.map((row) => row.id)).toEqual(want);
      // Inside a raw template too, as the job queries of OBE-126 use it.
      const raw = await tenantTx(app, schema, async (trx) =>
        (
          await sql<{
            id: string;
          }>`SELECT b.id FROM bookings b WHERE ${hasSupplierOrderSql("b")} ORDER BY b.id`.execute(trx)
        ).rows.map((row) => row.id),
      );
      expect(raw).toEqual(want);
    });
  });

  describe("BookingsRepository.pricedOfferSupplier", () => {
    const schema = "tenant_m9_priced";
    let setUp: Promise<unknown>;

    beforeAll(async () => {
      setUp = provision(schema);
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-125] reads the supplier of the priced offer that the claim orders the booking from", async () => {
      await setUp;
      const expiresAt = new Date("2026-11-28T10:00:00.000Z");
      const searchId = newId("srch");
      const offerId = newId("off");
      const amadeusPriced = newId("prc");
      const otherPriced = newId("prc");
      const money = { currency: "EUR", net_total: "200.00", markup_amount: "20.00", selling_total: "220.00" };
      await tenantTx(app, schema, async (trx) => {
        await trx
          .insertInto("flight_searches")
          .values({
            id: searchId,
            environment: "test",
            criteria: JSON.stringify({ mode: "simple" }),
            amadeus_request: JSON.stringify({ operationId: "getFlightOffers" }),
            currency: "EUR",
            status: "completed",
            expires_at: expiresAt,
          })
          .execute();
        await trx
          .insertInto("flight_offers")
          .values({
            id: offerId,
            environment: "test",
            search_id: searchId,
            amadeus_offer_id: "1",
            payload: JSON.stringify({ id: "1", type: "flight-offer" }),
            first_departure_local: "2027-01-15 08:15:00",
            expires_at: expiresAt,
            ...money,
          })
          .execute();
        const priced = (id: string) => ({
          id,
          environment: "test",
          offer_id: offerId,
          offer_ids: [offerId],
          response: JSON.stringify({ data: { flightOffers: [] } }),
          fee_amount: "0.00",
          expires_at: expiresAt,
          ...money,
        });
        await trx
          .insertInto("priced_offers")
          .values({ ...priced(amadeusPriced), amadeus_request: JSON.stringify({ data: {} }) })
          .execute();
        await trx
          .insertInto("priced_offers")
          .values({ ...priced(otherPriced), supplier: "fake" })
          .execute();
      });
      const read = (id: string) => tenantTx(app, schema, (trx) => bookings.pricedOfferSupplier(trx, id));
      expect(await read(amadeusPriced)).toBe("amadeus");
      expect(await read(otherPriced)).toBe("fake");
      expect(await read(newId("prc"))).toBeUndefined();
    });
  });

  describe("BookingsRepository.insertBooking", () => {
    const schema = "tenant_m9_insert";
    let setUp: Promise<unknown>;

    beforeAll(async () => {
      setUp = provision(schema);
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-125] writes the supplier and the supply id it is given, and refuses a source without a supplier", async () => {
      await setUp;
      const amadeus = previousReleaseBooking();
      const other = previousReleaseBooking();
      await tenantTx(app, schema, async (trx) => {
        await bookings.insertBooking(trx, AMADEUS_SOURCE, amadeus);
        await bookings.insertBooking(trx, { supplier: "fake", supplyId: SUPPLY_ID }, other);
      });
      expect(await sourceOf(schema, amadeus.id)).toMatchObject({ supplier: "amadeus", supply_id: null });
      expect(await sourceOf(schema, other.id)).toMatchObject({ supplier: "fake", supply_id: SUPPLY_ID });

      const empty = await refusal(
        tenantTx(app, schema, (trx) =>
          bookings.insertBooking(trx, { supplier: "", supplyId: null }, previousReleaseBooking()),
        ),
      );
      expect(empty.message).toBe("a booking needs the supplier of its source");
      // The supply id is the source's sup_ id by value; another id (the supply source's own ssr_) is refused.
      const wrongId = await refusal(
        tenantTx(app, schema, (trx) =>
          bookings.insertBooking(
            trx,
            { supplier: "amadeus", supplyId: "ssr_0A1B2C3D4E5F6G7H" },
            previousReleaseBooking(),
          ),
        ),
      );
      expect(wrongId.code).toBe(CHECK_VIOLATION);
    });
  });
});
