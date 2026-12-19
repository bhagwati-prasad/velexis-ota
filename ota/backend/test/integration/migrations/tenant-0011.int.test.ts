// Tenant migration 0011 on PostgreSQL 16 (OBE-168; multi-supplier plan §4.10, plan key BM7-01; conventions §9,
// ota/backend/migrations/README.md, ota/docs/data-model.md §3.15):
//   - from scratch: the release's files on an empty schema; the table `booking_supplier_orders` with its columns, types,
//     NULLs and defaults, its CHECKs validated, the unique key on the booking and the kind, the foreign key to the
//     booking (ON DELETE CASCADE), a comment on the table and on every column, and the DML of velexis_ota_app through
//     the default privileges of provisioning;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0010) with an Amadeus booking and a booking of
//     the fake source; the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0011 alone, rewrites no booking
//     (the table keeps its file and every row its xmin), and the new table ends with the catalogue of a fresh schema;
//   - the CHECKs: the kind (only `flight`), the ticketing write-ahead only with an order number, the supplier's neutral
//     states, the open-case mark (a kind only with its opening time, an alert only on an open case), the order pricing's
//     time with its amount, a currency with any amount; and no CHECK of the suppliers.
// A booking of the fake source writes none of the three columns of bookings_supplier_fence_ck (0010). 0006 is reserved
// for OBE-105. The file runs on its own clone of the @velexis/testing template. Tenant rows are written and read as
// velexis_ota_app through tenantTx, the application's path; the catalogue is read as velexis_migrator (test code may
// name a schema, application code never). Every test uses schemas of its own. No platform row but `platform.tenants`.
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
import { migrateTenants, migrateTenantSchema } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { amadeusOrderColumns } from "../../../src/bookings/supplier-order";
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import { FakeAdapter } from "../../supply/fake-adapter";

const MIGRATION_ID = "0011_add_booking_supplier_orders";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0010_add_booking_supplier_fence";
/** The release's file after 0011: OBE-149's supply id of the supplier calls, which provisioning and the fan-out apply too. */
const NEXT_ID = "0012_add_supplier_request_supply_id";
/** The release's file after that: OBE-159's PKFare calls of the call log, which does not touch the table either. */
const PKFARE_REQUESTS_ID = "0013_allow_pkfare_supplier_requests";
/** And then OBE-153's content types of the offers, which does not touch the table either. */
const OFFER_CONTENT_TYPES_ID = "0014_allow_offer_content_types";
/** And then OBE-162's price reference columns of the priced offers, which does not touch the table either. */
const PRICE_REFERENCE_ID = "0015_add_priced_offer_reference_columns";
/** And then OBE-165's expected debit of the priced offers, which does not touch the table either. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** And then OBE-192's adjustment of Velexis's price rules, which does not touch the table either. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "booking_supplier_orders";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
/** The fake source's supplier (test/supply/fake-adapter.ts): a supplier with an adapter in the tests only. */
const FAKE = new FakeAdapter().supplier;
/** A supplier that no adapter serves: an unknown source. Made up for the test. */
const UNKNOWN = "acme-gds";
const NOW = new Date("2027-03-10T12:00:00.000Z");
const DEPARTURE = new Date("2027-04-15T08:15:00.000Z");
/** The privileges of velexis_ota_app on every tenant table: exactly DML (OADR-0007 item 3). */
const DML = ["DELETE", "INSERT", "SELECT", "UPDATE"];

const quietPoolLogger = { error: (): void => undefined };

/** Rolls back a transaction whose write succeeded, so every test of the CHECKs starts from the same rows. */
class RolledBack extends Error {}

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

/** A tenant migrations folder as the previous release ships it: the release's files before 0011 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe168-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0011_") {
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

/** Each column of the table in `schema`: name, type, nullability and default, in table order. */
async function columns(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s', column_name, data_type, is_nullable, coalesce(column_default, '-')) AS line
    FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ${TABLE}
    ORDER BY ordinal_position`.execute(migrator);
  return rows.map((row) => row.line);
}

/** Each constraint of the table in `schema`: name, definition and whether it is validated, by name. */
async function constraints(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s validated=%s', conname, pg_get_constraintdef(oid), convalidated::text) AS line
    FROM pg_catalog.pg_constraint WHERE conrelid = ${`${schema}.${TABLE}`}::regclass ORDER BY conname`.execute(
    migrator,
  );
  return rows.map((row) => row.line.replaceAll(`${schema}.`, ""));
}

/** The comment of the table (`table`) and of each column, by name. */
async function comments(schema: string): Promise<Record<string, string | null>> {
  const { rows } = await sql<{ name: string; comment: string | null }>`
    SELECT 'table' AS name, obj_description(${`${schema}.${TABLE}`}::regclass, 'pg_class') AS comment
    UNION ALL
    SELECT a.attname, col_description(a.attrelid, a.attnum) FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = ${`${schema}.${TABLE}`}::regclass AND a.attnum > 0 AND NOT a.attisdropped`.execute(
    migrator,
  );
  return Object.fromEntries(rows.map((row) => [row.name, row.comment]));
}

/** The normalised catalogue of the table in `schema`: columns, constraints with comments, indexes, privileges. */
async function catalogue(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    WITH rel AS (SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = ${TABLE}),
    lines AS (
      SELECT format('column %s %s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
        coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attnum, coalesce(col_description(a.attrelid, a.attnum), ''))
        AS line
      FROM pg_catalog.pg_attribute a JOIN rel ON rel.oid = a.attrelid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT format('index %s', indexdef) FROM pg_catalog.pg_indexes
        WHERE schemaname = ${schema} AND tablename = ${TABLE}
      UNION ALL SELECT format('constraint %s %s validated=%s comment=%s', co.conname, pg_get_constraintdef(co.oid),
        co.convalidated, coalesce(obj_description(co.oid, 'pg_constraint'), ''))
        FROM pg_catalog.pg_constraint co JOIN rel ON rel.oid = co.conrelid
      UNION ALL SELECT format('table comment=%s acl=%s owner=%s', obj_description(c.oid, 'pg_class'), c.relacl,
        c.relowner::regrole) FROM pg_catalog.pg_class c JOIN rel ON rel.oid = c.oid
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
type OrderInsert = Insertable<TenantDatabase["booking_supplier_orders"]>;

/**
 * A booking row of `supplier` with what every booking needs. A booking of any supplier but Amadeus holds none of the
 * three columns of bookings_supplier_fence_ck (amadeus_order_id, ticketing_next_attempt_at, reconcile_until).
 */
function booking(supplier: string, overrides: Partial<BookingInsert> = {}): BookingInsert {
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "pending",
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

/** A flight order of `bookingId` with what every order needs; `overrides` set its state. */
const order = (bookingId: string, overrides: Partial<OrderInsert> = {}): OrderInsert => ({
  id: newId("bso", NOW),
  booking_id: bookingId,
  supplier: FAKE,
  kind: "flight",
  ...overrides,
});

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

describe("tenant migration 0011 on PostgreSQL (OBE-168)", () => {
  it("[OBE-168 AC1] applies 0011 to an empty schema, phase expand: booking_supplier_orders with its columns, CHECKs, unique key, foreign key and comments", async () => {
    const schema = "tenant_m11_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0012 (OBE-149), 0013 (OBE-159), 0014 (OBE-153), 0015 (OBE-162), 0016 (OBE-165)
    // and 0017 (OBE-192), which follow 0011 and do not touch its table.
    expect(result.applied.slice(-7).map((file) => [file.id, file.phase, file.status])).toEqual([
      [MIGRATION_ID, "expand", "applied"],
      [NEXT_ID, "expand", "applied"],
      [PKFARE_REQUESTS_ID, "expand", "applied"],
      [OFFER_CONTENT_TYPES_ID, "expand", "applied"],
      [PRICE_REFERENCE_ID, "expand", "applied"],
      [EXPECTED_DEBIT_ID, "expand", "applied"],
      [PRICE_ADJUSTMENT_ID, "expand", "applied"],
    ]);
    expect(result.applied.at(-7)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    expect((await ledgerIds(schema)).slice(-8)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      NEXT_ID,
      PKFARE_REQUESTS_ID,
      OFFER_CONTENT_TYPES_ID,
      PRICE_REFERENCE_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);

    expect(await columns(schema)).toEqual([
      "id text NO -",
      "booking_id text NO -",
      "supplier text NO -",
      "supply_id text YES -",
      "kind text NO -",
      "supplier_order_ref text YES -",
      "order_write_ahead_at timestamp with time zone YES -",
      "ticketing_write_ahead_at timestamp with time zone YES -",
      "hold_ends_at timestamp with time zone YES -",
      "order_priced_at timestamp with time zone YES -",
      "order_priced_amount numeric YES -",
      "capture_deadline_at timestamp with time zone YES -",
      "currency character YES -",
      "expected_debit_amount numeric YES -",
      "reported_debit_amount numeric YES -",
      "supplier_status text YES -",
      "supplier_status_read_at timestamp with time zone YES -",
      "open_case_kind text YES -",
      "open_case_opened_at timestamp with time zone YES -",
      "open_case_last_alert_at timestamp with time zone YES -",
      "created_at timestamp with time zone NO now()",
      "updated_at timestamp with time zone NO now()",
    ]);
    expect(await constraints(schema)).toEqual([
      "booking_supplier_orders_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE validated=true",
      "booking_supplier_orders_booking_kind_uq UNIQUE (booking_id, kind) validated=true",
      "booking_supplier_orders_currency_check CHECK ((currency ~ '^[A-Z]{3}$'::text)) validated=true",
      "booking_supplier_orders_currency_ck CHECK (((currency IS NOT NULL) OR ((order_priced_amount IS NULL) AND (expected_debit_amount IS NULL) AND (reported_debit_amount IS NULL)))) validated=true",
      "booking_supplier_orders_expected_debit_amount_check CHECK ((expected_debit_amount >= (0)::numeric)) validated=true",
      "booking_supplier_orders_id_check CHECK ((id ~~ 'bso\\_%'::text)) validated=true",
      "booking_supplier_orders_kind_ck CHECK ((kind = 'flight'::text)) validated=true",
      "booking_supplier_orders_open_case_ck CHECK ((((open_case_kind IS NULL) = (open_case_opened_at IS NULL)) AND ((open_case_last_alert_at IS NULL) OR (open_case_opened_at IS NOT NULL)))) validated=true",
      "booking_supplier_orders_open_case_kind_ck CHECK ((open_case_kind = ANY (ARRAY['paid_unticketed'::text, 'order_unknown'::text]))) validated=true",
      "booking_supplier_orders_order_priced_amount_check CHECK ((order_priced_amount >= (0)::numeric)) validated=true",
      "booking_supplier_orders_order_pricing_ck CHECK (((order_priced_at IS NULL) = (order_priced_amount IS NULL))) validated=true",
      "booking_supplier_orders_pkey PRIMARY KEY (id) validated=true",
      "booking_supplier_orders_reported_debit_amount_check CHECK ((reported_debit_amount >= (0)::numeric)) validated=true",
      "booking_supplier_orders_supplier_status_ck CHECK ((supplier_status = ANY (ARRAY['in_progress'::text, 'issued'::text, 'rejected'::text, 'cancelled'::text]))) validated=true",
      "booking_supplier_orders_supply_id_check CHECK ((supply_id ~~ 'sup\\_%'::text)) validated=true",
      "booking_supplier_orders_ticketing_write_ahead_ck CHECK (((ticketing_write_ahead_at IS NULL) OR (supplier_order_ref IS NOT NULL))) validated=true",
    ]);
    // Money columns are numeric(12,2) and the currency char(3), as everywhere in the schema.
    expect(
      (await catalogue(schema)).filter(
        (line) => line.startsWith("column ") && /amount|currency/.test(line.split(" ")[1] ?? ""),
      ),
    ).toEqual([
      expect.stringMatching(/^column currency character\(3\) f /),
      expect.stringMatching(/^column expected_debit_amount numeric\(12,2\) f /),
      expect.stringMatching(/^column order_priced_amount numeric\(12,2\) f /),
      expect.stringMatching(/^column reported_debit_amount numeric\(12,2\) f /),
    ]);
    // A comment on the table and on every column.
    const described = await comments(schema);
    expect(Object.keys(described)).toHaveLength(23);
    expect(Object.entries(described).filter(([, comment]) => !comment)).toEqual([]);
    // The supplier column names no list of suppliers.
    expect((await constraints(schema)).filter((line) => line.includes("supplier ")).join("\n")).toBe("");

    // velexis_ota_app reads and writes the new table through the default privileges of provisioning, nothing more.
    const { rows } = await sql<{ privilege: string }>`
      SELECT privilege_type AS privilege FROM information_schema.role_table_grants
      WHERE table_schema = ${schema} AND table_name = ${TABLE} AND grantee = 'velexis_ota_app'
      ORDER BY privilege_type`.execute(migrator);
    expect(rows.map((row) => row.privilege)).toEqual(DML);
  });

  describe("upgrade from N-1", () => {
    const schema = "tenant_m11upgrade";
    const referenceSchema = "tenant_m11_reference";
    const amadeusRow = booking("amadeus", {
      ...amadeusOrderColumns(`ORD-${newId("bkg")}`),
      status: "confirmed",
    });
    const fakeRow = booking(FAKE, { supplier_order_ref: "fake-order-upgrade" });
    let setUp: Promise<void>;

    beforeAll(async () => {
      setUp = (async () => {
        await insertTenant("m11upgrade");
        await provision(schema, await previousReleaseFolder());
        await tenantTx(app, schema, (trx) =>
          trx.insertInto("bookings").values([amadeusRow, fakeRow]).execute(),
        );
        await provision(referenceSchema);
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-168 AC1] upgrades a populated schema with the deploy fan-out: 0011 alone, no booking rewritten, the catalogue of a fresh schema", async () => {
      await setUp;
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const before = await xmins(schema);
      const nodeBefore = await fileNode(schema);
      expect(before).toHaveLength(2);

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([
        MIGRATION_ID,
        NEXT_ID,
        PKFARE_REQUESTS_ID,
        OFFER_CONTENT_TYPES_ID,
        PRICE_REFERENCE_ID,
        EXPECTED_DEBIT_ID,
        PRICE_ADJUSTMENT_ID,
      ]);
      // A new table: no booking was rewritten, and the bookings keep their file node and every row its xmin.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      // Upgraded or fresh, the table is the same, and it starts empty.
      expect(await catalogue(schema)).toEqual(await catalogue(referenceSchema));
      expect((await catalogue(schema)).length).toBeGreaterThan(30);
      await tenantTx(app, schema, async (trx) => {
        expect(await trx.selectFrom(TABLE).select("id").execute()).toEqual([]);
        // An existing booking of the fake source gets its order on the upgraded schema.
        await trx.insertInto(TABLE).values(order(fakeRow.id)).execute();
        expect(await trx.selectFrom(TABLE).select("booking_id").execute()).toEqual([
          { booking_id: fakeRow.id },
        ]);
      });
    });
  });

  describe("the CHECKs", () => {
    const schema = "tenant_m11_checks";
    const fakeBooking = booking(FAKE);
    let setUp: Promise<unknown>;

    beforeAll(async () => {
      setUp = (async () => {
        await provision(schema);
        await tenantTx(app, schema, (trx) => trx.insertInto("bookings").values(fakeBooking).execute());
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    /** Inserts an order of the fake booking, in a transaction of its own that is rolled back when it succeeds. */
    const insertOrder = (overrides: Partial<OrderInsert>) =>
      tenantTx(app, schema, async (trx) => {
        await trx.insertInto(TABLE).values(order(fakeBooking.id, overrides)).execute();
        throw new RolledBack();
      }).catch((error: unknown) => {
        if (error instanceof RolledBack) return "stored";
        throw error;
      });

    it("[OBE-168] stores an order of the fake source and of an unknown supplier alike, with every column set, and no CHECK of the suppliers", async () => {
      await setUp;
      const full: Partial<OrderInsert> = {
        supply_id: "sup_ABCDEFGHJKMNPQRS",
        supplier_order_ref: "fake/order+ref=1",
        order_write_ahead_at: NOW,
        ticketing_write_ahead_at: NOW,
        hold_ends_at: NOW,
        order_priced_at: NOW,
        order_priced_amount: "412.50",
        capture_deadline_at: NOW,
        currency: "USD",
        expected_debit_amount: "415.00",
        reported_debit_amount: "415.00",
        supplier_status: "issued",
        supplier_status_read_at: NOW,
        open_case_kind: "paid_unticketed",
        open_case_opened_at: NOW,
        open_case_last_alert_at: NOW,
      };
      expect(await insertOrder(full)).toBe("stored");
      expect(await insertOrder({ ...full, supplier: UNKNOWN })).toBe("stored");
      // Only the order's own columns: the bookings row keeps its fenced columns empty.
      const fenced = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("bookings")
          .select(["amadeus_order_id", "ticketing_next_attempt_at", "reconcile_until"])
          .where("id", "=", fakeBooking.id)
          .executeTakeFirstOrThrow(),
      );
      expect(fenced).toEqual({
        amadeus_order_id: null,
        ticketing_next_attempt_at: null,
        reconcile_until: null,
      });
    });

    it.each([
      ["a kind other than flight", { kind: "extras" }, "booking_supplier_orders_kind_ck"],
      [
        "a ticketing write-ahead without an order number",
        { ticketing_write_ahead_at: NOW },
        "booking_supplier_orders_ticketing_write_ahead_ck",
      ],
      [
        "a supplier status that is no neutral state",
        { supplier_status: "TICKETED" },
        "booking_supplier_orders_supplier_status_ck",
      ],
      [
        "an open-case kind that is not known",
        { open_case_kind: "lost", open_case_opened_at: NOW },
        "booking_supplier_orders_open_case_kind_ck",
      ],
      [
        "an open-case kind without its opening time",
        { open_case_kind: "order_unknown" },
        "booking_supplier_orders_open_case_ck",
      ],
      [
        "an opening time without a kind",
        { open_case_opened_at: NOW },
        "booking_supplier_orders_open_case_ck",
      ],
      [
        "a last alert without an open case",
        { open_case_last_alert_at: NOW },
        "booking_supplier_orders_open_case_ck",
      ],
      [
        "an order pricing's amount without its time",
        { order_priced_amount: "1.00", currency: "EUR" },
        "booking_supplier_orders_order_pricing_ck",
      ],
      [
        "an order pricing's time without its amount",
        { order_priced_at: NOW },
        "booking_supplier_orders_order_pricing_ck",
      ],
      [
        "an expected debit without a currency",
        { expected_debit_amount: "1.00" },
        "booking_supplier_orders_currency_ck",
      ],
      [
        "a reported debit without a currency",
        { reported_debit_amount: "1.00" },
        "booking_supplier_orders_currency_ck",
      ],
      [
        "a supply id without the sup_ prefix",
        { supply_id: "src_1" },
        "booking_supplier_orders_supply_id_check",
      ],
    ] as const)("[OBE-168] refuses %s", async (_name, overrides, constraint) => {
      await setUp;
      expect(await refusal(insertOrder(overrides as Partial<OrderInsert>))).toEqual({
        code: CHECK_VIOLATION,
        constraint,
      });
    });

    it("[OBE-168] takes a ticketing write-ahead once the order number is known, and goes with its booking", async () => {
      await setUp;
      const other = booking(FAKE);
      await tenantTx(app, schema, async (trx) => {
        await trx.insertInto("bookings").values(other).execute();
        await trx
          .insertInto(TABLE)
          .values(order(other.id, { supplier_order_ref: "fake-order-7" }))
          .execute();
        await trx
          .updateTable(TABLE)
          .set({ ticketing_write_ahead_at: NOW })
          .where("booking_id", "=", other.id)
          .execute();
        await trx.deleteFrom("bookings").where("id", "=", other.id).execute();
        expect(await trx.selectFrom(TABLE).select("id").where("booking_id", "=", other.id).execute()).toEqual(
          [],
        );
      });
    });
  });
});
