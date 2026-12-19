// Tenant migration 0013 on PostgreSQL 16 (OBE-159 step 5; multi-supplier plan §4.6 and §4.15, plan key BM6-01;
// conventions §9, expand): `supplier_requests` opened to PKFare.
//   - empty schema: the provider CHECK `supplier_requests_provider_ck` (amadeus, pkfare) replaces the old one, validated;
//     `amadeus_api` and `amadeus_operation_id` are nullable behind `supplier_requests_amadeus_columns_ck`, validated;
//     `supplier_operation` is nullable `text` without a default; each has its comment. The common call log
//     (SupplierRequestsRepository, as velexis_ota_app through tenantTx) stores a PKFare row without the Amadeus columns,
//     and an Amadeus row without them, or a row of another supplier, is refused;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0012) with an Amadeus call row written by the
//     previous release's writer; the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0013 (and, since
//     OBE-153, 0014, since OBE-162, 0015, since OBE-165, 0016, and since OBE-192, 0017, which do not touch the table),
//     rewrites
//     no row (the table keeps its file node and every row its xmin), the old row is unchanged, the previous release's
//     writer still inserts during the fan-out (schema versions N-1 and N), and the table ends with the catalogue of a
//     fresh schema.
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

const MIGRATION_ID = "0013_allow_pkfare_supplier_requests";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0012_add_supplier_request_supply_id";
/** The release's file after 0013: OBE-153's content types of the offers, which provisioning and the fan-out apply too. */
const NEXT_ID = "0014_allow_offer_content_types";
/** The release's file after 0014: OBE-162's price reference columns, which provisioning and the fan-out apply too. */
const PRICE_REFERENCE_ID = "0015_add_priced_offer_reference_columns";
/** The release's file after 0015: OBE-165's expected debit columns, which provisioning and the fan-out apply too. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** The release's file after 0016: OBE-192's price adjustment columns, which provisioning and the fan-out apply too. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "supplier_requests";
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

/** A tenant migrations folder as the previous release ships it: the release's files before 0013 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe159-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0013_") {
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

/** A call row as the previous release's writer inserts it: no `supplier_operation`, a column it does not know. */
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

/** The PKFare call of a Shopping request, as the PKFare client hands it to the call log (OBE-159). */
const pkfareRecord = (overrides: Partial<SupplierRequestRecord> = {}): SupplierRequestRecord =>
  record({
    provider: "pkfare",
    amadeusApi: null,
    amadeusOperationId: null,
    supplierOperation: "Shopping",
    path: "/json/shoppingV10",
    officeId: null,
    requestBody: { search: { adults: 1 } },
    responseBody: { errorCode: "B009", errorMsg: "Supplier is offline." },
    ...overrides,
  });

/** The columns of `supplier_requests` that 0013 changes, as `name type nullable default comment?` lines. */
async function changedColumns(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), (NOT a.attnotnull)::text,
      coalesce(pg_get_expr(d.adbin, d.adrelid), 'none'), (col_description(a.attrelid, a.attnum) IS NOT NULL)::text) AS line
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE}
      AND a.attname IN ('provider', 'amadeus_api', 'amadeus_operation_id', 'supplier_operation')
    ORDER BY a.attname`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The CHECKs of `supplier_requests` on the provider and the Amadeus columns: name, definition, validated, comment. */
async function providerChecks(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s | %s | %s | %s', co.conname, pg_get_constraintdef(co.oid), co.convalidated::text,
      (obj_description(co.oid, 'pg_constraint') IS NOT NULL)::text) AS line
    FROM pg_catalog.pg_constraint co
    JOIN pg_catalog.pg_class c ON c.oid = co.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE} AND co.contype = 'c'
      AND (co.conname LIKE '%provider%' OR co.conname LIKE '%amadeus_columns%')
    ORDER BY co.conname`.execute(migrator);
  return rows.map((row) => row.line);
}

describe("tenant migration 0013 on PostgreSQL (OBE-159)", () => {
  it("[OBE-159 AC3] applies 0013 to an empty schema, phase expand: the provider CHECK with pkfare, the nullable Amadeus columns behind their CHECK and supplier_operation, each with its comment", async () => {
    const schema = "tenant_m13_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0014 (OBE-153), 0015 (OBE-162), 0016 (OBE-165) and 0017 (OBE-192), which follow
    // 0013.
    expect(result.applied.at(-5)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-4)).toMatchObject({ id: NEXT_ID, phase: "expand", status: "applied" });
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
    expect(result.applied.at(-5)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    expect((await ledgerIds(schema)).slice(-6)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      NEXT_ID,
      PRICE_REFERENCE_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);
    expect(await changedColumns(schema)).toEqual([
      "amadeus_api text true none true",
      "amadeus_operation_id text true none true",
      "provider text false 'amadeus'::text true",
      "supplier_operation text true none true",
    ]);
    expect(await providerChecks(schema)).toEqual([
      "supplier_requests_amadeus_columns_ck | CHECK (((provider <> 'amadeus'::text) OR ((amadeus_api IS NOT NULL) AND (amadeus_operation_id IS NOT NULL)))) | true | true",
      "supplier_requests_provider_ck | CHECK ((provider = ANY (ARRAY['amadeus'::text, 'pkfare'::text]))) | true | true",
    ]);
  });

  it("[OBE-159 AC3] stores a PKFare row without amadeus_api through the call log, and refuses an Amadeus row without it and a row of another supplier", async () => {
    const schema = "tenant_m13_rows";
    await provision(schema);
    const repository = new SupplierRequestsRepository();
    const pkfare = pkfareRecord();
    const amadeus = record();

    await tenantTx(app, schema, (trx) => repository.insert(trx, pkfare));
    await tenantTx(app, schema, (trx) => repository.insert(trx, amadeus));

    const stored = await tenantTx(app, schema, (trx) =>
      trx
        .selectFrom(TABLE)
        .select([
          "id",
          "provider",
          "amadeus_api",
          "amadeus_operation_id",
          "supplier_operation",
          "error_codes",
        ])
        .orderBy("provider")
        .execute(),
    );
    expect(stored).toEqual([
      {
        id: amadeus.id,
        provider: "amadeus",
        amadeus_api: "FlightOffersSearch",
        amadeus_operation_id: "searchFlightOffers",
        supplier_operation: null,
        error_codes: [],
      },
      {
        id: pkfare.id,
        provider: "pkfare",
        amadeus_api: null,
        amadeus_operation_id: null,
        supplier_operation: "Shopping",
        error_codes: [],
      },
    ]);
    // An Amadeus row needs both Amadeus columns.
    for (const missing of [{ amadeusApi: null }, { amadeusOperationId: null }] as const) {
      expect(
        await refusal(tenantTx(app, schema, (trx) => repository.insert(trx, record({ ...missing })))),
      ).toEqual({ code: CHECK_VIOLATION, constraint: "supplier_requests_amadeus_columns_ck" });
    }
    // The provider CHECK still lists the suppliers whose calls the log holds.
    expect(
      await refusal(
        tenantTx(app, schema, (trx) => repository.insert(trx, pkfareRecord({ provider: "other-supplier" }))),
      ),
    ).toEqual({ code: CHECK_VIOLATION, constraint: "supplier_requests_provider_ck" });
  });

  describe("a populated schema at 0012 (N-1)", () => {
    const schema = "tenant_m13upgrade";
    let oldRow: string;

    beforeAll(async () => {
      await insertTenant("m13upgrade");
      await provision(schema, await previousReleaseFolder());
      const row = previousReleaseRow();
      oldRow = row.id;
      await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(row).execute());
    });

    it("[OBE-159 AC3] upgrades it with the deploy fan-out: 0013 (then 0014 of OBE-153, 0015 of OBE-162, 0016 of OBE-165 and 0017 of OBE-192), no row rewritten, the old row kept, the previous writer still inserting, the catalogue of a fresh schema", async () => {
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const before = await xmins(schema);
      const nodeBefore = await fileNode(schema);

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([MIGRATION_ID, NEXT_ID, PRICE_REFERENCE_ID, EXPECTED_DEBIT_ID, PRICE_ADJUSTMENT_ID]);
      // A NOT NULL dropped, a column without a default and two CHECKs validated: nothing was rewritten.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      const old = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom(TABLE)
          .select(["provider", "amadeus_api", "amadeus_operation_id", "supplier_operation"])
          .where("id", "=", oldRow)
          .executeTakeFirstOrThrow(),
      );
      expect(old).toEqual({
        provider: "amadeus",
        amadeus_api: "FlightOffersSearch",
        amadeus_operation_id: "searchFlightOffers",
        supplier_operation: null,
      });
      // The previous release's writer, which names no supplier_operation, still inserts during the fan-out.
      await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(previousReleaseRow()).execute());
      // The catalogue of a fresh schema.
      const fresh = "tenant_m13_fresh";
      await provision(fresh);
      expect(await catalogue(schema)).toEqual(await catalogue(fresh));
    });
  });
});
