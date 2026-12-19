// Tenant migration 0015 on PostgreSQL 16 (OBE-162 step 6 and acceptance 5; multi-supplier plan §4.10, money rule 1, plan
// key BM6-05; conventions §9, expand): `priced_offers.supplier_valid_until` and `priced_offers.consumed_at`, until when a
// supplier's price reference holds and when it was used.
//   - empty schema: two nullable `timestamptz` columns without a default, each with its comment, and nothing else (no
//     CHECK, no index); the file's statements pinned in order. The atomic step that uses a reference
//     (PricedOffersRepository.consumePriceReference, as velexis_ota_app through tenantTx, the application's path) sets
//     `consumed_at` once, while the reference holds: a consumed, an expired, a reference without a validity (an Amadeus
//     priced offer) and an unknown priced offer are refused, and of two callers in two transactions one gets it;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0014) with priced offers written by the
//     previous release's writer (an Amadeus one, with its request); the deploy fan-out (`migrateTenants` as
//     velexis_migrator) applies 0015 (and, since OBE-165, 0016, three nullable columns of the same table without a
//     default, and since OBE-192, 0017, two more and one of flight_offers), rewrites no row (the table keeps its file
//     node and every row its xmin), the old rows have neither
//     column, so their reference is never consumed, the previous release's writer still inserts during the fan-out
//     (schema versions N-1 and N), and the table ends with the catalogue of a fresh schema.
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

const MIGRATION_ID = "0015_add_priced_offer_reference_columns";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0014_allow_offer_content_types";
/** The release's file after 0015: OBE-165's expected debit columns, which provisioning and the fan-out apply too. */
const EXPECTED_DEBIT_ID = "0016_add_priced_offer_expected_debit";
/** The release's file after 0016: OBE-192's price adjustment columns, which provisioning and the fan-out apply too. */
const PRICE_ADJUSTMENT_ID = "0017_add_offer_price_adjustment";
const TABLE = "priced_offers";
const NOW = new Date("2027-01-10T08:00:00Z");
/** 30 minutes after NOW: a PKFare reference's validity (PKF-025). */
const VALID_UNTIL = new Date("2027-01-10T08:30:00Z");
const EXPIRES_AT = new Date("2027-01-10T09:00:00Z");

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

/** A tenant migrations folder as the previous release ships it: the release's files before 0015 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe162-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0015_") {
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

/** The two new columns: `name type nullable default comment?`. */
async function referenceColumns(schema: string): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), (NOT a.attnotnull)::text,
      coalesce(pg_get_expr(d.adbin, d.adrelid), 'none'), (col_description(a.attrelid, a.attnum) IS NOT NULL)::text)
      AS line
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ${schema} AND c.relname = ${TABLE} AND a.attname IN ('supplier_valid_until', 'consumed_at')
      AND NOT a.attisdropped
    ORDER BY a.attnum`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The constraints and indexes of `priced_offers` that name either new column. */
async function referenceConstraintsAndIndexes(schema: string): Promise<string[]> {
  const lines = await catalogue(schema);
  return lines.filter(
    (line) =>
      (line.startsWith("constraint ") || line.startsWith("index ")) &&
      (line.includes("supplier_valid_until") || line.includes("consumed_at")),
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

/** A PKFare priced offer of `offerId` as this release's writer inserts it: its reference's validity, no request. */
function pkfarePricedRow(offerId: string, supplierValidUntil: Date | null): PricedInsert {
  return {
    ...amadeusPricedRow(offerId),
    supplier: "pkfare",
    amadeus_request: null,
    response: JSON.stringify({ solution: {}, velexis: { version: 2 } }),
    supplier_valid_until: supplierValidUntil,
  };
}

async function insertPriced(schema: string, row: PricedInsert): Promise<string> {
  await tenantTx(app, schema, (trx) => trx.insertInto(TABLE).values(row).execute());
  return row.id;
}

/** The new columns of a priced offer. */
async function referenceOf(
  schema: string,
  id: string,
): Promise<{ supplier_valid_until: Date | null; consumed_at: Date | null; updated_at: Date }> {
  return await tenantTx(app, schema, (trx) =>
    trx
      .selectFrom(TABLE)
      .select(["supplier_valid_until", "consumed_at", "updated_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

/** The atomic step as the application runs it: through tenantTx, as velexis_ota_app. */
const consume = (schema: string, id: string, now: Date) =>
  tenantTx(app, schema, (trx) => repository.consumePriceReference(trx, id, now));

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0015 on PostgreSQL (OBE-162)", () => {
  it("[OBE-162 AC5] applies 0015 to an empty schema, phase expand: two nullable timestamptz columns, each with its comment, no CHECK and no index", async () => {
    const schema = "tenant_m15_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    // The release's folder also holds 0016 (OBE-165) and 0017 (OBE-192), which follow 0015.
    expect(result.applied.at(-3)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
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
    expect(result.applied.at(-3)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    // One ALTER that adds both columns, nullable and without a default (no row is rewritten), then the two comments.
    expect(
      (await migrationStatements()).map((statement) => statement.replace(/ IS '[\s\S]*'$/, " IS '…'")),
    ).toEqual([
      `ALTER TABLE ${TABLE} ADD COLUMN supplier_valid_until timestamptz, ADD COLUMN consumed_at timestamptz`,
      `COMMENT ON COLUMN ${TABLE}.supplier_valid_until IS '…'`,
      `COMMENT ON COLUMN ${TABLE}.consumed_at IS '…'`,
    ]);
    expect((await ledgerIds(schema)).slice(-4)).toEqual([
      PREVIOUS_VERSION,
      MIGRATION_ID,
      EXPECTED_DEBIT_ID,
      PRICE_ADJUSTMENT_ID,
    ]);
    expect(await referenceColumns(schema)).toEqual([
      "supplier_valid_until timestamp with time zone true none true",
      "consumed_at timestamp with time zone true none true",
    ]);
    expect(await referenceConstraintsAndIndexes(schema)).toEqual([]);
  });

  describe("the atomic step that uses a price reference once (PricedOffersRepository.consumePriceReference)", () => {
    const schema = "tenant_m15_rows";
    let offerId: string;

    beforeAll(async () => {
      await provision(schema);
      offerId = await insertOffer(schema);
    });

    it("[OBE-162 AC4] sets consumed_at once while the reference holds, and refuses it consumed afterwards", async () => {
      const id = await insertPriced(schema, pkfarePricedRow(offerId, VALID_UNTIL));
      expect(await referenceOf(schema, id)).toMatchObject({
        supplier_valid_until: VALID_UNTIL,
        consumed_at: null,
      });

      expect(await consume(schema, id, NOW)).toBe(true);
      expect(await referenceOf(schema, id)).toEqual({
        supplier_valid_until: VALID_UNTIL,
        consumed_at: NOW,
        updated_at: NOW,
      });
      // A consumed reference is refused, and the row keeps its first use.
      const later = new Date(NOW.getTime() + 60_000);
      expect(await consume(schema, id, later)).toBe(false);
      expect((await referenceOf(schema, id)).consumed_at).toEqual(NOW);
    });

    it("[OBE-162 AC4] refuses an expired reference, one without a validity (an Amadeus priced offer) and an unknown priced offer", async () => {
      const expired = await insertPriced(schema, pkfarePricedRow(offerId, VALID_UNTIL));
      // At the validity's own instant the reference no longer holds, nor after it.
      expect(await consume(schema, expired, VALID_UNTIL)).toBe(false);
      expect(await consume(schema, expired, new Date(VALID_UNTIL.getTime() + 1))).toBe(false);
      expect((await referenceOf(schema, expired)).consumed_at).toBeNull();
      // One millisecond before it, it holds.
      expect(await consume(schema, expired, new Date(VALID_UNTIL.getTime() - 1))).toBe(true);

      const unknownValidity = await insertPriced(schema, pkfarePricedRow(offerId, null));
      const amadeus = await insertPriced(schema, amadeusPricedRow(offerId));
      for (const id of [unknownValidity, amadeus]) {
        expect(await consume(schema, id, NOW)).toBe(false);
        expect((await referenceOf(schema, id)).consumed_at).toBeNull();
      }
      expect(await consume(schema, newId("prc", NOW), NOW)).toBe(false);
    });

    it("[OBE-162 AC4] gives the reference to one of two callers in two transactions", async () => {
      const id = await insertPriced(schema, pkfarePricedRow(offerId, VALID_UNTIL));
      // The first caller sets it and holds its transaction open; the second waits for the row and then finds it used.
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstDone: (value: boolean) => void = () => undefined;
      const firstResult = new Promise<boolean>((resolve) => {
        firstDone = resolve;
      });
      const first = tenantTx(app, schema, async (trx) => {
        const won = await repository.consumePriceReference(trx, id, NOW);
        firstDone(won);
        await held;
        return won;
      });
      expect(await firstResult).toBe(true);
      const second = consume(schema, id, new Date(NOW.getTime() + 1_000));
      // The second waits on the first's row lock while the first is open.
      const early = await Promise.race([
        second,
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 300)),
      ]);
      expect(early).toBe("waiting");
      release();
      expect(await Promise.all([first, second])).toEqual([true, false]);
      expect((await referenceOf(schema, id)).consumed_at).toEqual(NOW);

      // Started together, exactly one of two callers gets a fresh reference.
      const fresh = await insertPriced(schema, pkfarePricedRow(offerId, VALID_UNTIL));
      const both = await Promise.all([consume(schema, fresh, NOW), consume(schema, fresh, NOW)]);
      expect(both.filter(Boolean)).toHaveLength(1);
    });
  });

  describe("a populated schema at 0014 (N-1)", () => {
    const schema = "tenant_m15upgrade";
    let offerId: string;
    const oldIds: string[] = [];

    beforeAll(async () => {
      await insertTenant("m15upgrade");
      const previous = await provision(schema, await previousReleaseFolder());
      expect(previous.applied.at(-1)?.id).toBe(PREVIOUS_VERSION);
      offerId = await insertOffer(schema);
      // The previous release's writer: an Amadeus priced offer, and one of another supplier, neither naming the columns.
      for (const row of [amadeusPricedRow(offerId), { ...pkfarePricedRow(offerId, null) }]) {
        const { supplier_valid_until: _none, ...previousRow } = row;
        oldIds.push(await insertPriced(schema, previousRow));
      }
      expect(await referenceColumns(schema)).toEqual([]);
    });

    it("[OBE-162 AC5] upgrades it with the deploy fan-out: 0015 (then 0016 of OBE-165 and 0017 of OBE-192), no row rewritten, the old rows without a validity, the previous writer still inserting, the catalogue of a fresh schema", async () => {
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
      ).toEqual([MIGRATION_ID, EXPECTED_DEBIT_ID, PRICE_ADJUSTMENT_ID]);
      // Two nullable columns without a default (and 0016's three, and 0017's two): the table keeps its file node and
      // every row its xmin.
      expect(await fileNode(schema)).toBe(nodeBefore);
      expect(await xmins(schema)).toEqual(before);
      // The old rows have neither column, so their reference is never consumed.
      for (const id of oldIds) {
        expect(await referenceOf(schema, id)).toMatchObject({
          supplier_valid_until: null,
          consumed_at: null,
        });
        expect(await consume(schema, id, NOW)).toBe(false);
      }
      // The previous release's writer still inserts during the fan-out, naming neither column.
      const { supplier_valid_until: _none, ...previousRow } = pkfarePricedRow(offerId, null);
      await insertPriced(schema, amadeusPricedRow(offerId));
      await insertPriced(schema, previousRow);
      // The catalogue of a fresh schema.
      const fresh = "tenant_m15_fresh";
      await provision(fresh);
      expect(await catalogue(schema)).toEqual(await catalogue(fresh));
    });
  });
});
