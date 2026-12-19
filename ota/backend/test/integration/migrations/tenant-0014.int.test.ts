// Tenant migration 0014 on PostgreSQL 16 (OBE-153 step 2; multi-supplier plan §4.8, plan key OS-08; ADR-0030 item 17
// and its Annex A part 2; conventions §9, expand): `flight_offers.source` holds the content type of an offer, whatever
// the supplier, with `LCC` and `OTHER` beside Amadeus's five values.
//   - empty schema: the CHECK `flight_offers_source_ck` (the seven values of `FlightOfferSource`) replaces the
//     baseline's inline `flight_offers_source_check`, validated, with its comment and the column's; the default `GDS`
//     stays. The file adds the new CHECK NOT VALID, drops the old one and then validates the new one, in that order. An offer of each of the seven values is stored as velexis_ota_app through tenantTx, and any other value is
//     refused;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0013) with offers of Amadeus's five values
//     written by the previous release's writer; the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0014
//     (and, since OBE-162, 0015, and since OBE-165, 0016, which do not touch the table, and since OBE-192, 0017, which
//     adds a nullable column to it without a default), rewrites no row (the table keeps its file node and every row its
//     xmin), the rows are unchanged, the previous release's writer still inserts
//     during the fan-out (schema versions N-1 and N), and the table ends with the catalogue of a fresh schema.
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

const MIGRATION_ID = "0014_allow_offer_content_types";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0013_allow_pkfare_supplier_requests";
/** The release's file after 0014: OBE-162's price reference columns, which provisioning and the fan-out apply too. */
const PRICE_REFERENCE_ID = "0015_add_priced_offer_reference_columns";
/** The release's file after 0015: OBE-165's expected debit columns, which provisioning and the fan-out apply too. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** The release's file after 0016: OBE-192's price adjustment columns, which provisioning and the fan-out apply too. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "flight_offers";
const CONSTRAINT = "flight_offers_source_ck";
/** Amadeus's five values, which every release before 0014 stores. */
const AMADEUS_VALUES = ["GDS", "LTC", "PYTON", "EAC", "NDC"] as const;
/** The seven values of `FlightOfferSource`, in the CHECK's order. */
const CONTENT_TYPES = [...AMADEUS_VALUES, "LCC", "OTHER"] as const;
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";
const NOW = new Date("2026-12-02T10:00:00Z");
const EXPIRES_AT = new Date("2026-12-02T10:30:00Z");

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

/** A tenant migrations folder as the previous release ships it: the release's files before 0014 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe153-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0014_") {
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
      UNION ALL SELECT format('constraint %s %s validated=%s comment=%s', co.conname, pg_get_constraintdef(co.oid),
        co.convalidated, coalesce(obj_description(co.oid, 'pg_constraint'), ''))
        FROM pg_catalog.pg_constraint co JOIN rel ON rel.oid = co.conrelid
      UNION ALL SELECT format('table comment=%s acl=%s owner=%s', obj_description(c.oid, 'pg_class'), c.relacl,
        c.relowner::regrole) FROM pg_catalog.pg_class c JOIN rel ON rel.oid = c.oid
    )
    SELECT replace(line, ${schema}, '<schema>') AS line FROM lines ORDER BY 1`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The SQL statements of the migration file, without its `--` comment lines and with whitespace runs collapsed. */
async function migrationStatements(): Promise<string[]> {
  const text = await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE), "utf8");
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(/;\s*$/m)
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement !== "");
}

/** The file node of `flight_offers`: an ALTER that rewrote the table would give it a new one. */
async function fileNode(schema: string): Promise<string> {
  const { rows } = await sql<{ node: string }>`
    SELECT c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE}`.execute(migrator);
  return rows[0]?.node ?? "";
}

/** Each offer row's id, source and xmin in `schema`: a rewritten row would get a new xmin. */
async function xmins(schema: string): Promise<Array<{ id: string; source: string; xmin: string }>> {
  return (
    await sql<{
      id: string;
      source: string;
      xmin: string;
    }>`SELECT id, source, xmin::text AS xmin FROM ${sql.table(`${schema}.${TABLE}`)} ORDER BY id`.execute(
      migrator,
    )
  ).rows;
}

/** The column `source`: `type not-null default comment?`. */
async function sourceColumn(schema: string): Promise<string> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s', format_type(a.atttypid, a.atttypmod), a.attnotnull::text,
      coalesce(pg_get_expr(d.adbin, d.adrelid), 'none'), (col_description(a.attrelid, a.attnum) IS NOT NULL)::text)
      AS line
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE} AND a.attname = 'source'`.execute(migrator);
  return rows[0]?.line ?? "";
}

/** The CHECKs of `flight_offers` on `source`: name, definition, validated, comment. */
async function sourceChecks(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s | %s | %s | %s', co.conname, pg_get_constraintdef(co.oid), co.convalidated::text,
      (obj_description(co.oid, 'pg_constraint') IS NOT NULL)::text) AS line
    FROM pg_catalog.pg_constraint co
    JOIN pg_catalog.pg_class c ON c.oid = co.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE} AND co.contype = 'c' AND co.conname LIKE '%source%'
    ORDER BY co.conname`.execute(migrator);
  return rows.map((row) => row.line);
}

// ---- Rows -------------------------------------------------------------------------------------------------------

type SearchInsert = Insertable<TenantDatabase["flight_searches"]>;
type OfferInsert = Insertable<TenantDatabase["flight_offers"]>;

/** A search as every release writes it. */
function searchRow(): SearchInsert {
  return {
    id: newId("srch", NOW),
    environment: "test",
    criteria: JSON.stringify({ mode: "simple", originLocationCode: "MAD", destinationLocationCode: "ORY" }),
    amadeus_request: JSON.stringify({ operationId: "getFlightOffers", query: { originLocationCode: "MAD" } }),
    currency: "EUR",
    status: "completed",
    expires_at: EXPIRES_AT,
  };
}

/** The Amadeus offer id of the next offer row, unique within the file (a search holds each id once). */
let nextAmadeusOfferId = 100;

/** A search offer as the previous release inserts it, with `source` (none: the column's default). */
function offerRow(searchId: string, source?: string): OfferInsert {
  const amadeusOfferId = String(nextAmadeusOfferId++);
  return {
    id: newId("off", NOW),
    environment: "test",
    search_id: searchId,
    amadeus_offer_id: amadeusOfferId,
    ...(source === undefined ? {} : { source }),
    payload: JSON.stringify({ id: amadeusOfferId, type: "flight-offer" }),
    currency: "EUR",
    net_total: "200.00",
    markup_amount: "20.00",
    selling_total: "220.00",
    first_departure_local: "2027-01-15 08:15:00",
    expires_at: EXPIRES_AT,
  };
}

/** Inserts a search in `schema` and answers its id. */
async function insertSearch(schema: string): Promise<string> {
  const search = searchRow();
  await tenantTx(app, schema, (trx) => trx.insertInto("flight_searches").values(search).execute());
  return search.id;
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

describe("tenant migration 0014 on PostgreSQL (OBE-153)", () => {
  it("[OBE-153 AC4] applies 0014 to an empty schema, phase expand: the CHECK of the seven content types added NOT VALID and validated, the old CHECK gone, each with its comment", async () => {
    const schema = "tenant_m14_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0015 (OBE-162), 0016 (OBE-165) and 0017 (OBE-192), which follow 0014.
    expect(result.applied.at(-4)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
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
    expect(result.applied.at(-4)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    // The file adds the new CHECK NOT VALID (no scan of the rows under the table's exclusive lock), drops the old one
    // and only then validates the new one, so the column is never unchecked (conventions §9); then the two comments.
    expect(
      (await migrationStatements()).map((statement) => statement.replace(/ IS '[\s\S]*'$/, " IS '…'")),
    ).toEqual([
      `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CONSTRAINT} CHECK (source IN (${CONTENT_TYPES.map((value) => `'${value}'`).join(",")})) NOT VALID`,
      `ALTER TABLE ${TABLE} DROP CONSTRAINT flight_offers_source_check`,
      `ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${CONSTRAINT}`,
      `COMMENT ON COLUMN ${TABLE}.source IS '…'`,
      `COMMENT ON CONSTRAINT ${CONSTRAINT} ON ${TABLE} IS '…'`,
    ]);
    expect((await ledgerIds(schema)).slice(-5)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      PRICE_REFERENCE_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);
    // The column keeps its type, NOT NULL and default, and gains its comment.
    expect(await sourceColumn(schema)).toBe("text true 'GDS'::text true");
    // One CHECK on the column, the new one, validated and with its comment: the baseline's inline CHECK is gone.
    expect(await sourceChecks(schema)).toEqual([
      `${CONSTRAINT} | CHECK ((source = ANY (ARRAY[${CONTENT_TYPES.map((value) => `'${value}'::text`).join(", ")}]))) | true | true`,
    ]);
  });

  it("[OBE-153 AC4] stores an offer of each of the seven content types, the default GDS, and refuses any other value", async () => {
    const schema = "tenant_m14_rows";
    await provision(schema);
    const searchId = await insertSearch(schema);

    const rows = CONTENT_TYPES.map((source) => offerRow(searchId, source));
    const byDefault = offerRow(searchId);
    await tenantTx(app, schema, (trx) =>
      trx
        .insertInto(TABLE)
        .values([...rows, byDefault])
        .execute(),
    );

    const stored = await tenantTx(app, schema, (trx) =>
      trx.selectFrom(TABLE).select(["id", "source"]).orderBy("id").execute(),
    );
    expect(stored).toEqual(
      [...rows.map((row) => ({ id: row.id, source: row.source })), { id: byDefault.id, source: "GDS" }].sort(
        (a, b) => (a.id < b.id ? -1 : 1),
      ),
    );
    // A value of no content type, the lower case of a new one, and the empty string are refused by the new CHECK.
    for (const source of ["LOW_COST", "lcc", "", "PKFARE"]) {
      expect(
        await refusal(
          tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(offerRow(searchId, source)).execute()),
        ),
      ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
    }
    // An update to a value of no content type is refused too.
    expect(
      await refusal(
        tenantTx(app, schema, (trx) =>
          trx.updateTable(TABLE).set({ source: "OTHERS" }).where("id", "=", byDefault.id).execute(),
        ),
      ),
    ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
  });

  describe("a populated schema at 0013 (N-1)", () => {
    const schema = "tenant_m14upgrade";
    let searchId: string;
    const oldIds: string[] = [];

    beforeAll(async () => {
      await insertTenant("m14upgrade");
      const previous = await provision(schema, await previousReleaseFolder());
      expect(previous.applied.at(-1)?.id).toBe(PREVIOUS_VERSION);
      searchId = await insertSearch(schema);
      // The previous release writes Amadeus's five values, and the default.
      const rows = [...AMADEUS_VALUES.map((source) => offerRow(searchId, source)), offerRow(searchId)];
      oldIds.push(...rows.map((row) => row.id));
      await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(rows).execute());
      // Before 0014 the new values are refused by the baseline's CHECK.
      expect(
        await refusal(
          tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(offerRow(searchId, "LCC")).execute()),
        ),
      ).toEqual({ code: CHECK_VIOLATION, constraint: "flight_offers_source_check" });
    });

    it("[OBE-153 AC4] upgrades it with the deploy fan-out: 0014 (then 0015 of OBE-162, 0016 of OBE-165 and 0017 of OBE-192), no row rewritten, the rows kept, the previous writer still inserting, the catalogue of a fresh schema", async () => {
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const before = await xmins(schema);
      const nodeBefore = await fileNode(schema);
      expect(before.map((row) => row.id)).toEqual([...oldIds].sort());

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(fanOut.report?.target).toBe(PRICE_ADJUSTMENT_ID);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([MIGRATION_ID, PRICE_REFERENCE_ID, EXPECTED_DEBIT_ID, PRICE_ADJUSTMENT_ID]);
      // A CHECK added NOT VALID and then validated: the validation read the rows and rewrote none (and 0017's nullable
      // column without a default rewrote none either).
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      expect(before.map((row) => row.source).sort()).toEqual([...AMADEUS_VALUES, "GDS"].sort());
      // The previous release's writer still inserts during the fan-out (its five values), and the new values are
      // stored now.
      await tenantTx(app, schema, (trx) =>
        trx
          .insertInto(TABLE)
          .values([
            offerRow(searchId, "EAC"),
            offerRow(searchId),
            offerRow(searchId, "LCC"),
            offerRow(searchId, "OTHER"),
          ])
          .execute(),
      );
      // The catalogue of a fresh schema.
      const fresh = "tenant_m14_fresh";
      await provision(fresh);
      expect(await catalogue(schema)).toEqual(await catalogue(fresh));
    });
  });
});
