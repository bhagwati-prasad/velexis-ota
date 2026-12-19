// Tenant migration 0012 on PostgreSQL 16 (OBE-149 step 5; multi-supplier plan §4.7, plan key OS-04; conventions §9,
// ota/backend/migrations/README.md, ota/docs/data-model.md §3):
//   - from scratch: the release's files on an empty schema; `supplier_requests.supply_id`, nullable text without a
//     default, with the `sup_` prefix CHECK validated and its comment; the common call log (SupplierRequestsRepository,
//     as velexis_ota_app through tenantTx) writes a call's supply id, and the CHECK refuses a value of another form;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0011) with a call row written by the previous
//     release's writer (no supply id); the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0012 (and, since OBE-159, 0013,
//     since OBE-153, 0014, since OBE-162, 0015, since OBE-165, 0016, and since OBE-192, 0017),
//     rewrites no row (the table keeps its file node and every row its xmin), the old row has no supply id (it is
//     listed as before), the previous release's writer still inserts during the fan-out (schema versions N-1 and N),
//     and the table ends with the catalogue of a fresh schema.
// 0006 is reserved for OBE-105. The file runs on its own clone of the @velexis/testing template. Tenant rows are written
// and read as velexis_ota_app through tenantTx, the application's path; the catalogue is read as velexis_migrator (test
// code may name a schema, application code never). Every test uses schemas of its own. No platform row but
// `platform.tenants`.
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
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import {
  SupplierRequestsRepository,
  type SupplierRequestRecord,
} from "../../../src/supply/supplier-requests.repository";

const MIGRATION_ID = "0012_add_supplier_request_supply_id";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0011_add_booking_supplier_orders";
/** The release's file after 0012: OBE-159's PKFare calls of the call log, which provisioning and the fan-out apply too. */
const NEXT_ID = "0013_allow_pkfare_supplier_requests";
/** The release's file after 0013: OBE-153's content types of the offers, which provisioning and the fan-out apply too. */
const OFFER_CONTENT_TYPES_ID = "0014_allow_offer_content_types";
/** The release's file after 0014: OBE-162's price reference columns, which provisioning and the fan-out apply too. */
const PRICE_REFERENCE_ID = "0015_add_priced_offer_reference_columns";
/** The release's file after 0015: OBE-165's expected debit columns, which provisioning and the fan-out apply too. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** The release's file after 0016: OBE-192's price adjustment columns, which provisioning and the fan-out apply too. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "supplier_requests";
/** A supply id of the `sup_` form (PBE-078's pattern), made up for the test. */
const SUPPLY_ID = "sup_0123456789ABCDEF";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";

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

/** A tenant migrations folder as the previous release ships it: the release's files before 0012 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe149-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0012_") {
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

/** The column `supply_id` in `schema`: name, type, nullability and default. */
async function supplyIdColumn(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s', column_name, data_type, is_nullable, coalesce(column_default, '-')) AS line
    FROM information_schema.columns
    WHERE table_schema = ${schema} AND table_name = ${TABLE} AND column_name = 'supply_id'`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The constraints of the table in `schema` that name `supply_id`: name, definition and whether it is validated. */
async function supplyIdConstraints(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s validated=%s', conname, pg_get_constraintdef(oid), convalidated::text) AS line
    FROM pg_catalog.pg_constraint
    WHERE conrelid = ${`${schema}.${TABLE}`}::regclass AND pg_get_constraintdef(oid) LIKE '%supply_id%'
    ORDER BY conname`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The comment of `supply_id` in `schema`. */
async function supplyIdComment(schema: string): Promise<string | null> {
  const { rows } = await sql<{ comment: string | null }>`
    SELECT col_description(a.attrelid, a.attnum) AS comment FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = ${`${schema}.${TABLE}`}::regclass AND a.attname = 'supply_id'`.execute(migrator);
  return rows[0]?.comment ?? null;
}

/** The normalised catalogue of the table in `schema`: columns with comments, constraints, indexes, privileges. */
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
      UNION ALL SELECT format('constraint %s %s validated=%s', co.conname, pg_get_constraintdef(co.oid),
        co.convalidated)
        FROM pg_catalog.pg_constraint co JOIN rel ON rel.oid = co.conrelid
      UNION ALL SELECT format('table comment=%s acl=%s owner=%s', obj_description(c.oid, 'pg_class'), c.relacl,
        c.relowner::regrole) FROM pg_catalog.pg_class c JOIN rel ON rel.oid = c.oid
    )
    SELECT replace(line, ${schema}, '<schema>') AS line FROM lines ORDER BY 1`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The file node of `supplier_requests`: an ALTER that rewrote the table would give it a new one. */
async function fileNode(schema: string): Promise<string> {
  const { rows } = await sql<{ node: string }>`
    SELECT c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE}`.execute(migrator);
  return rows[0]?.node ?? "";
}

/** Each call row's id and xmin in `schema`: a rewritten row would get a new xmin. */
async function xmins(schema: string): Promise<Array<{ id: string; xmin: string }>> {
  return (
    await sql<{ id: string; xmin: string }>`SELECT id, xmin::text AS xmin FROM ${sql.table(
      `${schema}.${TABLE}`,
    )} ORDER BY id`.execute(migrator)
  ).rows;
}

// ---- Rows -------------------------------------------------------------------------------------------------------

/** A call of the common call log (OBE-111) with `overrides`; its supply id is none unless they say one. */
const record = (overrides: Partial<SupplierRequestRecord> = {}): SupplierRequestRecord => ({
  id: newId("sreq"),
  environment: "test",
  provider: "amadeus",
  operation: "flights.search",
  amadeusApi: "FlightOffersSearch",
  amadeusOperationId: "searchFlightOffers",
  httpMethod: "POST",
  path: "/v2/shopping/flight-offers",
  officeId: "NCE1A0955",
  httpStatus: 200,
  outcome: "success",
  errorCodes: [],
  durationMs: 12,
  correlationId: null,
  requestId: null,
  requestBody: { sources: ["GDS"] },
  responseBody: undefined,
  bookingId: null,
  searchId: null,
  staffId: null,
  supplyId: null,
  ...overrides,
});

/** A call row as the previous release's writer inserts it: no `supply_id`, a column it does not know. */
const previousReleaseRow = (): Insertable<TenantDatabase["supplier_requests"]> => ({
  id: newId("sreq"),
  environment: "test",
  provider: "amadeus",
  operation: "flights.search",
  amadeus_api: "FlightOffersSearch",
  amadeus_operation_id: "searchFlightOffers",
  http_method: "POST",
  path: "/v2/shopping/flight-offers",
  outcome: "success",
  duration_ms: 12,
});

/** The supply id of each call row in `schema`, by id. */
async function supplyIds(schema: string): Promise<Record<string, string | null>> {
  const rows = await tenantTx(app, schema, (trx) =>
    trx.selectFrom(TABLE).select(["id", "supply_id"]).orderBy("id").execute(),
  );
  return Object.fromEntries(rows.map((row) => [row.id, row.supply_id]));
}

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

describe("tenant migration 0012 on PostgreSQL (OBE-149)", () => {
  it("[OBE-149 AC4] applies 0012 to an empty schema, phase expand: supplier_requests.supply_id, nullable, with its prefix CHECK and comment, which the call log writes", async () => {
    const schema = "tenant_m12_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0013 (OBE-159), 0014 (OBE-153), 0015 (OBE-162), 0016 (OBE-165) and 0017
    // (OBE-192), which follow 0012.
    expect(result.applied.at(-6)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-5)).toMatchObject({ id: NEXT_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-4)).toMatchObject({
      id: OFFER_CONTENT_TYPES_ID,
      phase: "expand",
      status: "applied",
    });
    expect(result.applied.at(-3)).toMatchObject({
      id: PRICE_REFERENCE_ID,
      phase: "expand",
      status: "applied",
    });
    expect(result.applied.at(-2)).toMatchObject({
      id: EXPECTED_DEBIT_ID,
      phase: "expand",
      status: "applied",
    });
    expect(result.applied.at(-1)).toMatchObject({
      id: PRICE_ADJUSTMENT_ID,
      phase: "expand",
      status: "applied",
    });
    expect(result.applied.at(-6)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    expect((await ledgerIds(schema)).slice(-7)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      NEXT_ID,
      OFFER_CONTENT_TYPES_ID,
      PRICE_REFERENCE_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);

    expect(await supplyIdColumn(schema)).toEqual(["supply_id text YES -"]);
    expect(await supplyIdConstraints(schema)).toEqual([
      "supplier_requests_supply_id_check CHECK ((supply_id ~~ 'sup\\_%'::text)) validated=true",
    ]);
    expect(await supplyIdComment(schema)).toMatch(
      /^Supply id \(sup_\) of the source the call was made through/,
    );

    // The common call log writes a call's supply id, and none for a call that names none.
    const withSource = record({ supplyId: SUPPLY_ID });
    const withoutSource = record();
    await tenantTx(app, schema, async (trx) => {
      const repository = new SupplierRequestsRepository();
      await repository.insert(trx, withSource);
      await repository.insert(trx, withoutSource);
    });
    expect(await supplyIds(schema)).toEqual(
      Object.fromEntries(
        [
          [withSource.id, SUPPLY_ID],
          [withoutSource.id, null],
        ].sort(([a], [b]) => String(a).localeCompare(String(b))),
      ),
    );
    // A value that is not a supply id is refused.
    expect(
      await refusal(
        tenantTx(app, schema, (trx) =>
          new SupplierRequestsRepository().insert(
            trx,
            record({ supplyId: "ssr_01JA2Z9W5K7Q3M8N4P6R2T0V1S" }),
          ),
        ),
      ),
    ).toEqual({ code: CHECK_VIOLATION, constraint: "supplier_requests_supply_id_check" });
  });

  describe("on a populated schema of the previous release", () => {
    const schema = "tenant_m12upgrade";
    const referenceSchema = "tenant_m12_reference";
    const old = previousReleaseRow();

    beforeAll(async () => {
      await provision(schema, await previousReleaseFolder());
      await insertTenant("m12upgrade");
      await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(old).execute());
      await provision(referenceSchema);
    });

    it("[OBE-149 AC4] upgrades it with the deploy fan-out: 0012 (then 0013 of OBE-159, 0014 of OBE-153, 0015 of OBE-162, 0016 of OBE-165 and 0017 of OBE-192), no row rewritten, the old row without a supply id, the catalogue of a fresh schema", async () => {
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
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
        OFFER_CONTENT_TYPES_ID,
        PRICE_REFERENCE_ID,
        EXPECTED_DEBIT_ID,
        PRICE_ADJUSTMENT_ID,
      ]);
      // A nullable column without a default: no row was rewritten, the table keeps its file node and every row its
      // xmin, and the old row has no supply id (the console's supplier log lists it as before).
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      expect(await supplyIds(schema)).toEqual({ [old.id]: null });
      // Upgraded or fresh, the table is the same.
      expect(await catalogue(schema)).toEqual(await catalogue(referenceSchema));

      // The fan-out runs while the previous release still serves (schema versions N-1 and N): its writer names no
      // supply id and still inserts beside the new one.
      const previous = previousReleaseRow();
      const current = record({ supplyId: SUPPLY_ID });
      await tenantTx(app, schema, async (trx) => {
        await trx.insertInto(TABLE).values(previous).execute();
        await new SupplierRequestsRepository().insert(trx, current);
      });

      const ids = await supplyIds(schema);
      expect([ids[previous.id], ids[current.id]]).toEqual([null, SUPPLY_ID]);
    });
  });
});
