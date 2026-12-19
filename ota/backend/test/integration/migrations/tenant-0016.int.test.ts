// Tenant migration 0016 on PostgreSQL 16 (OBE-165 step 4 and acceptance 4; multi-supplier plan §4.10, plan key BM6-08;
// OADR-0020 items 1 and 2; conventions §9, expand): `priced_offers.expected_debit_amount`, `expected_debit_currency` and
// `supplier_fee_amount`, the expected debit of a source paid from a supplier balance, its currency and the supplier's fee.
//   - empty schema: two nullable `numeric(12,2)` columns and a nullable `char(3)` one without a default, each with its
//     comment, and nothing else (no CHECK, no index); the file's statements pinned in order. Written as the application
//     writes them (PricedOffersRepository.insert, as velexis_ota_app through tenantTx): a priced offer of a source paid
//     from a supplier balance stores the three values exactly and reads them back, one without them is refused before
//     any statement (nothing stored), and one of a source the agency pays stores none;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0015) with priced offers written by the
//     previous release's writer (an Amadeus one, with its request, and a PKFare one with its reference's validity); the
//     deploy fan-out (`migrateTenants` as velexis_migrator) applies 0016 (and, since OBE-192, 0017, two nullable columns
//     of the same table and one of flight_offers, without a default), rewrites no row (the table keeps its file node
//     and every row its xmin), the old rows have none of the three columns, the previous release's writer still
//     inserts during the fan-out (schema versions N-1 and N: no CHECK makes them required), and the table ends with the
//     catalogue of a fresh schema.
// 0006 is reserved for OBE-105. The file runs on its own clone of the @velexis/testing template. Tenant rows are written
// and read as velexis_ota_app through tenantTx; the catalogue is read as velexis_migrator (test code may name a schema,
// application code never). Every test uses schemas of its own. No platform row but `platform.tenants`.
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
import { PricedOffersRepository } from "../../../src/shopping/priced-offers.repository";

const MIGRATION_ID = "0016_add_priced_offer_expected_debit";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0015_add_priced_offer_reference_columns";
/** The release's file after 0016: OBE-192's price adjustment columns, which provisioning and the fan-out apply too. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "priced_offers";
const NOW = new Date("2027-01-10T08:00:00Z");
/** 30 minutes after NOW: a PKFare reference's validity (PKF-025). */
const VALID_UNTIL = new Date("2027-01-10T08:30:00Z");
const EXPIRES_AT = new Date("2027-01-10T09:00:00Z");
/** The three new columns, in the file's order. */
const COLUMNS = ["expected_debit_amount", "expected_debit_currency", "supplier_fee_amount"] as const;
const BALANCE = { paidFromSupplierBalance: true } as const;
const AGENCY = { paidFromSupplierBalance: false } as const;

const quietPoolLogger = { error: (): void => undefined };

let db: TestDatabase;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: the platform's tenant rows, and catalogue queries on the tenant schemas. */
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;
const folders: string[] = [];
const repository = new PricedOffersRepository();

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
    max: 4,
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

/** A tenant migrations folder as the previous release ships it: the release's files before 0016 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe165-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0016_") {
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

/** The file node of `priced_offers`: an ALTER that rewrote the table would give it a new one. */
async function fileNode(schema: string): Promise<string> {
  const { rows } = await sql<{ node: string }>`
    SELECT c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE}`.execute(migrator);
  return rows[0]?.node ?? "";
}

/** Each priced offer's id and xmin in `schema`: a rewritten row would get a new xmin. */
async function xmins(schema: string): Promise<Array<{ id: string; xmin: string }>> {
  return (
    await sql<{ id: string; xmin: string }>`SELECT id, xmin::text AS xmin FROM ${sql.table(
      `${schema}.${TABLE}`,
    )} ORDER BY id`.execute(migrator)
  ).rows;
}

/** The three new columns: `name type nullable default comment?`. */
async function debitColumns(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), (NOT a.attnotnull)::text,
      coalesce(pg_get_expr(d.adbin, d.adrelid), 'none'), (col_description(a.attrelid, a.attnum) IS NOT NULL)::text)
      AS line
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE} AND a.attname IN (${sql.join([...COLUMNS])})
      AND NOT a.attisdropped
    ORDER BY a.attnum`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The constraints and indexes of `priced_offers` that name any new column. */
async function debitConstraintsAndIndexes(schema: string): Promise<string[]> {
  const lines = await catalogue(schema);
  return lines.filter(
    (line) =>
      (line.startsWith("constraint ") || line.startsWith("index ")) &&
      COLUMNS.some((column) => line.includes(column)),
  );
}

// ---- Rows -------------------------------------------------------------------------------------------------------

type SearchInsert = Insertable<TenantDatabase["flight_searches"]>;
type OfferInsert = Insertable<TenantDatabase["flight_offers"]>;
type PricedInsert = Insertable<TenantDatabase["priced_offers"]>;

/** A search and one Amadeus offer of it, as every release writes them; answers the offer's id. */
async function insertOffer(schema: string): Promise<string> {
  const search: SearchInsert = {
    id: newId("srch", NOW),
    environment: "test",
    criteria: JSON.stringify({ mode: "simple", originLocationCode: "MAD", destinationLocationCode: "ORY" }),
    amadeus_request: JSON.stringify({ operationId: "getFlightOffers", query: { originLocationCode: "MAD" } }),
    currency: "EUR",
    status: "completed",
    expires_at: EXPIRES_AT,
  };
  const offer: OfferInsert = {
    id: newId("off", NOW),
    environment: "test",
    search_id: search.id,
    amadeus_offer_id: "1",
    payload: JSON.stringify({ id: "1", type: "flight-offer" }),
    currency: "EUR",
    net_total: "200.00",
    markup_amount: "20.00",
    selling_total: "220.00",
    first_departure_local: "2027-01-15 08:15:00",
    expires_at: EXPIRES_AT,
  };
  await tenantTx(app, schema, async (trx) => {
    await trx.insertInto("flight_searches").values(search).execute();
    await trx.insertInto("flight_offers").values(offer).execute();
  });
  return offer.id;
}

/** A priced offer of `offerId` as the previous release's writer inserts it: an Amadeus one, with its request. */
function amadeusPricedRow(offerId: string): PricedInsert {
  return {
    id: newId("prc", NOW),
    environment: "test",
    offer_id: offerId,
    offer_ids: [offerId],
    amadeus_request: JSON.stringify({ data: { type: "flight-offers-pricing" } }),
    response: JSON.stringify({ data: { flightOffers: [] }, velexis: { version: 1 } }),
    currency: "EUR",
    net_total: "200.00",
    markup_amount: "20.00",
    selling_total: "220.00",
    expires_at: EXPIRES_AT,
  };
}

/** A PKFare priced offer of `offerId` as the previous release's writer inserts it: its reference's validity, no request. */
function pkfarePricedRow(offerId: string): PricedInsert {
  return {
    ...amadeusPricedRow(offerId),
    supplier: "pkfare",
    amadeus_request: null,
    response: JSON.stringify({ solution: {}, velexis: { version: 2 } }),
    currency: "USD",
    net_total: "65.42",
    markup_amount: "6.54",
    selling_total: "71.96",
    supplier_valid_until: VALID_UNTIL,
  };
}

/** The debit of the recorded PrecisePricing answer of the search's price: 65.42 USD with a fee of 0 (OBE-165). */
const DEBIT = { expected_debit_amount: "65.42", expected_debit_currency: "USD", supplier_fee_amount: "0.00" };

async function insertPriced(schema: string, row: PricedInsert): Promise<string> {
  await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(row).execute());
  return row.id;
}

/** The repository's insert as the application runs it: through tenantTx, as velexis_ota_app. */
const insertThroughRepository = (
  schema: string,
  row: PricedInsert,
  payment: { readonly paidFromSupplierBalance: boolean },
) => {
  const { supplier, supply_id: supplyId, ...values } = row;
  return tenantTx(app, schema, (trx) =>
    repository.insert(trx, { supplier: supplier ?? "amadeus", supplyId: supplyId ?? null }, values, payment),
  );
};

/** The new columns of a priced offer, `null` when it does not exist. */
async function debitOf(schema: string, id: string) {
  return await tenantTx(app, schema, (trx) =>
    trx
      .selectFrom(TABLE)
      .select([
        sql<string | null>`expected_debit_amount::text`.as("expected_debit_amount"),
        "expected_debit_currency",
        sql<string | null>`supplier_fee_amount::text`.as("supplier_fee_amount"),
      ])
      .where("id", "=", id)
      .executeTakeFirst(),
  );
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0016 on PostgreSQL (OBE-165)", () => {
  it("[OBE-165 AC4] applies 0016 to an empty schema, phase expand: two nullable numeric(12,2) columns and a nullable char(3) one, each with its comment, no CHECK and no index", async () => {
    const schema = "tenant_m16_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0017 (OBE-192), which follows 0016.
    expect(result.applied.at(-2)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-1)).toMatchObject({
      id: PRICE_ADJUSTMENT_ID,
      phase: "expand",
      status: "applied",
    });
    expect(result.applied.at(-2)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    // One ALTER that adds the three columns, nullable and without a default (no row is rewritten), then the comments.
    expect(
      (await migrationStatements()).map((statement) => statement.replace(/ IS '[\s\S]*'$/, " IS '…'")),
    ).toEqual([
      `ALTER TABLE ${TABLE} ADD COLUMN expected_debit_amount numeric(12,2), ADD COLUMN expected_debit_currency char(3), ADD COLUMN supplier_fee_amount numeric(12,2)`,
      `COMMENT ON COLUMN ${TABLE}.expected_debit_amount IS '…'`,
      `COMMENT ON COLUMN ${TABLE}.expected_debit_currency IS '…'`,
      `COMMENT ON COLUMN ${TABLE}.supplier_fee_amount IS '…'`,
    ]);
    expect((await ledgerIds(schema)).slice(-3)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      PRICE_ADJUSTMENT_ID,
    ]);
    expect(await debitColumns(schema)).toEqual([
      "expected_debit_amount numeric(12,2) true none true",
      "expected_debit_currency character(3) true none true",
      "supplier_fee_amount numeric(12,2) true none true",
    ]);
    expect(await debitConstraintsAndIndexes(schema)).toEqual([]);
  });

  describe("the rows the application writes (PricedOffersRepository.insert)", () => {
    const schema = "tenant_m16_rows";
    let offerId: string;

    beforeAll(async () => {
      await provision(schema);
      offerId = await insertOffer(schema);
    });

    it("[OBE-165 AC1] stores a priced offer of a source paid from a supplier balance with its debit, its currency and the fee, exactly", async () => {
      const row = { ...pkfarePricedRow(offerId), ...DEBIT };
      await insertThroughRepository(schema, row, BALANCE);
      expect(await debitOf(schema, row.id)).toEqual(DEBIT);

      // A debit with a fee above 0, to the minor unit.
      const withFee = {
        ...pkfarePricedRow(offerId),
        expected_debit_amount: "69.19",
        expected_debit_currency: "USD",
        supplier_fee_amount: "2.29",
      };
      await insertThroughRepository(schema, withFee, BALANCE);
      expect(await debitOf(schema, withFee.id)).toEqual({
        expected_debit_amount: "69.19",
        expected_debit_currency: "USD",
        supplier_fee_amount: "2.29",
      });
    });

    it("[OBE-165 AC3] refuses one without its debit, its currency or the fee before any statement, and stores one of a source the agency pays without them", async () => {
      for (const missing of COLUMNS) {
        const row = { ...pkfarePricedRow(offerId), ...DEBIT, [missing]: null };
        await expect(insertThroughRepository(schema, row, BALANCE), missing).rejects.toThrow(
          "needs its expected debit, its currency and the fee",
        );
        expect(await debitOf(schema, row.id), missing).toBeUndefined();
      }
      const amadeus = amadeusPricedRow(offerId);
      await insertThroughRepository(schema, amadeus, AGENCY);
      expect(await debitOf(schema, amadeus.id)).toEqual({
        expected_debit_amount: null,
        expected_debit_currency: null,
        supplier_fee_amount: null,
      });
    });
  });

  describe("a populated schema at 0015 (N-1)", () => {
    const schema = "tenant_m16upgrade";
    let offerId: string;
    const oldIds: string[] = [];

    beforeAll(async () => {
      await insertTenant("m16upgrade");
      const previous = await provision(schema, await previousReleaseFolder());
      expect(previous.applied.at(-1)?.id).toBe(PREVIOUS_VERSION);
      offerId = await insertOffer(schema);
      // The previous release's writer: an Amadeus priced offer and a PKFare one, neither naming the new columns.
      for (const row of [amadeusPricedRow(offerId), pkfarePricedRow(offerId)]) {
        oldIds.push(await insertPriced(schema, row));
      }
      expect(await debitColumns(schema)).toEqual([]);
    });

    it("[OBE-165 AC4] upgrades it with the deploy fan-out: 0016 (then 0017 of OBE-192), no row rewritten, the old rows without a debit, the previous writer still inserting, the catalogue of a fresh schema", async () => {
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
      ).toEqual([MIGRATION_ID, PRICE_ADJUSTMENT_ID]);
      // Three nullable columns without a default (and 0017's two): the table keeps its file node and every row its
      // xmin.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      // The old rows have none of the three columns.
      for (const id of oldIds) {
        expect(await debitOf(schema, id)).toEqual({
          expected_debit_amount: null,
          expected_debit_currency: null,
          supplier_fee_amount: null,
        });
      }
      // The previous release's writer still inserts during the fan-out, naming none of the columns: no CHECK makes them
      // required (conventions §9).
      const newer = [
        await insertPriced(schema, amadeusPricedRow(offerId)),
        await insertPriced(schema, pkfarePricedRow(offerId)),
      ];
      for (const id of newer) {
        expect(await debitOf(schema, id)).toMatchObject({ expected_debit_amount: null });
      }
      // The catalogue of a fresh schema.
      const fresh = "tenant_m16_fresh";
      await provision(fresh);
      expect(await catalogue(schema)).toEqual(await catalogue(fresh));
    });
  });
});
