// Tenant migration 0017 on PostgreSQL 16 (OBE-192 step 3; multi-supplier plan §3, A15 and A20, §4.3, plan key E8-06;
// conventions §9, expand): `flight_offers.price_adjustment`, `priced_offers.price_adjustment` and
// `priced_offers.price_rule_versions`, the adjustment of Velexis's price rules as its own amount and the rules a priced
// offer pins.
//   - empty schema: two nullable `numeric(12,2)` columns and a nullable `jsonb` one without a default, each with its
//     comment, and nothing else (no CHECK, no index); the file's statements pinned in order. Written and read as the
//     application does (OffersRepository.insertOffers and offersByIds, PricedOffersRepository.insert, byId and
//     priceRuleVersions, as velexis_ota_app through tenantTx): an adjusted offer and priced offer store the adjustment
//     exactly (a negative one too: no CHECK) and the pins as written, and a row without them reads as none;
//   - upgrade: a schema at the previous version (0001 to 0005 and 0007 to 0016) with offers and priced offers written by
//     the previous release's writer; the deploy fan-out (`migrateTenants` as velexis_migrator) applies 0017 alone,
//     rewrites no row (both tables keep their file node and every row its xmin), the old rows have none of the new
//     columns, the previous release's writer still inserts during the fan-out beside the new one (schema versions N-1
//     and N: no CHECK makes them required), and both tables end with the catalogue of a fresh schema.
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
import { OffersRepository } from "../../../src/shopping/offers.repository";
import { PricedOffersRepository } from "../../../src/shopping/priced-offers.repository";

const MIGRATION_ID = "0017_add_offer_price_adjustment";
const MIGRATION_FILE = `${MIGRATION_ID}.sql`;
const PREVIOUS_VERSION = "0016_add_priced_offer_expected_debit";
const TABLES = ["flight_offers", "priced_offers"] as const;
type Table = (typeof TABLES)[number];
const NOW = new Date("2027-01-10T08:00:00Z");
const EXPIRES_AT = new Date("2027-01-10T09:00:00Z");
/** The new columns of each table, in the file's order. */
const COLUMNS: Readonly<Record<Table, readonly string[]>> = {
  flight_offers: ["price_adjustment"],
  priced_offers: ["price_adjustment", "price_rule_versions"],
};
const AMADEUS = { supplier: "amadeus", supplyId: null } as const;
const AGENCY = { paidFromSupplierBalance: false } as const;
/** A Velexis price rule's pin (made up). */
const PINS = [{ id: "rul_01M4TAC3D4E5F6G7H8J9K0M1N1", version: 3 }];

const quietPoolLogger = { error: (): void => undefined };

let db: TestDatabase;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: the platform's tenant rows, and catalogue queries on the tenant schemas. */
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;
const folders: string[] = [];
const offers = new OffersRepository();
const pricedOffers = new PricedOffersRepository();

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

/** A tenant migrations folder as the previous release ships it: the release's files before 0017 (schema version N-1). */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe192-n-minus-1-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0017_") {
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

/** The normalised catalogue of `table` in `schema`: columns with comments, constraints, indexes, privileges. */
async function catalogue(schema: string, table: Table): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    WITH rel AS (SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = ${table}),
    lines AS (
      SELECT format('column %s %s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
        coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attnum, coalesce(col_description(a.attrelid, a.attnum), ''))
        AS line
      FROM pg_catalog.pg_attribute a JOIN rel ON rel.oid = a.attrelid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT format('index %s', indexdef) FROM pg_catalog.pg_indexes
        WHERE schemaname = ${schema} AND tablename = ${table}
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

/** The file node of `table`: an ALTER that rewrote the table would give it a new one. */
async function fileNode(schema: string, table: Table): Promise<string> {
  const { rows } = await sql<{ node: string }>`
    SELECT c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${table}`.execute(migrator);
  return rows[0]?.node ?? "";
}

/** Each row's id and xmin of `table` in `schema`: a rewritten row would get a new xmin. */
async function xmins(schema: string, table: Table): Promise<Array<{ id: string; xmin: string }>> {
  return (
    await sql<{ id: string; xmin: string }>`SELECT id, xmin::text AS xmin FROM ${sql.table(
      `${schema}.${table}`,
    )} ORDER BY id`.execute(migrator)
  ).rows;
}

/** The new columns of `table`: `name type nullable default comment?`. */
async function newColumns(schema: string, table: Table): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    SELECT format('%s %s %s %s %s', a.attname, format_type(a.atttypid, a.atttypmod), (NOT a.attnotnull)::text,
      coalesce(pg_get_expr(d.adbin, d.adrelid), 'none'), (col_description(a.attrelid, a.attnum) IS NOT NULL)::text)
      AS line
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = ${schema} AND c.relname = ${table} AND a.attname IN (${sql.join([...COLUMNS[table]])})
      AND NOT a.attisdropped
    ORDER BY a.attnum`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The constraints and indexes of `table` that name any new column. */
async function newConstraintsAndIndexes(schema: string, table: Table): Promise<string[]> {
  const lines = await catalogue(schema, table);
  return lines.filter(
    (line) =>
      (line.startsWith("constraint ") || line.startsWith("index ")) &&
      COLUMNS[table].some((column) => line.includes(column)),
  );
}

// ---- Rows -------------------------------------------------------------------------------------------------------

type SearchInsert = Insertable<TenantDatabase["flight_searches"]>;
type OfferInsert = Insertable<TenantDatabase["flight_offers"]>;
type PricedInsert = Insertable<TenantDatabase["priced_offers"]>;

/** A search, as every release writes it; answers its id. */
async function insertSearch(schema: string): Promise<string> {
  const search: SearchInsert = {
    id: newId("srch", NOW),
    environment: "test",
    criteria: JSON.stringify({ mode: "simple", originLocationCode: "MAD", destinationLocationCode: "ORY" }),
    amadeus_request: JSON.stringify({ operationId: "getFlightOffers", query: { originLocationCode: "MAD" } }),
    currency: "EUR",
    status: "completed",
    expires_at: EXPIRES_AT,
  };
  await tenantTx(app, schema, (trx) => trx.insertInto("flight_searches").values(search).execute());
  return search.id;
}

/** An Amadeus offer of `searchId` as the previous release's writer inserts it: no adjustment. */
function offerRow(searchId: string, amadeusOfferId = "1"): OfferInsert {
  return {
    id: newId("off", NOW),
    environment: "test",
    search_id: searchId,
    amadeus_offer_id: amadeusOfferId,
    payload: JSON.stringify({ id: amadeusOfferId, type: "flight-offer" }),
    currency: "EUR",
    net_total: "98.47",
    markup_amount: "0.00",
    selling_total: "98.47",
    first_departure_local: "2027-01-15 08:15:00",
    expires_at: EXPIRES_AT,
  };
}

/** The same offer as this release writes it for an offer a Velexis price rule adjusted: the cost price and the rule's amount. */
function adjustedOfferRow(searchId: string, amadeusOfferId = "2"): OfferInsert {
  return {
    ...offerRow(searchId, amadeusOfferId),
    net_total: "1071.01",
    selling_total: "1071.01",
    price_adjustment: "972.54",
  };
}

/** A priced offer of `offerId` as the previous release's writer inserts it: an Amadeus one, with its request. */
function pricedRow(offerId: string): PricedInsert {
  return {
    id: newId("prc", NOW),
    environment: "test",
    offer_id: offerId,
    offer_ids: [offerId],
    amadeus_request: JSON.stringify({ data: { type: "flight-offers-pricing" } }),
    response: JSON.stringify({ data: { flightOffers: [] }, velexis: { version: 2 } }),
    currency: "EUR",
    net_total: "98.47",
    markup_amount: "0.00",
    selling_total: "98.47",
    expires_at: EXPIRES_AT,
  };
}

/** The same priced offer as this release writes it for an adjusted offer: the adjustment and the pinned rule. */
function adjustedPricedRow(offerId: string): PricedInsert {
  return {
    ...pricedRow(offerId),
    net_total: "1071.01",
    selling_total: "1071.01",
    price_adjustment: "972.54",
    price_rule_versions: JSON.stringify(PINS),
  };
}

async function insertRaw(schema: string, table: Table, row: OfferInsert | PricedInsert): Promise<string> {
  await tenantTx(app, schema, (trx) =>
    trx
      .insertInto(table)
      .values(row as never)
      .execute(),
  );
  return row.id;
}

/** The new columns of a row of `table`, as text; `undefined` when it does not exist. */
async function adjustmentOf(schema: string, table: Table, id: string) {
  return await tenantTx(app, schema, (trx) =>
    table === "flight_offers"
      ? trx
          .selectFrom("flight_offers")
          .select([sql<string | null>`price_adjustment::text`.as("price_adjustment")])
          .where("id", "=", id)
          .executeTakeFirst()
      : trx
          .selectFrom("priced_offers")
          .select([sql<string | null>`price_adjustment::text`.as("price_adjustment"), "price_rule_versions"])
          .where("id", "=", id)
          .executeTakeFirst(),
  );
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0017 on PostgreSQL (OBE-192)", () => {
  it("[OBE-192 AC2] applies 0017 to an empty schema, phase expand: two nullable numeric(12,2) columns and a nullable jsonb one, each with its comment, no CHECK and no index", async () => {
    const schema = "tenant_m17_scratch";
    const result = await provision(schema);

    expect(result.created).toBe(true);
    expect(result.applied.at(-1)).toMatchObject({ id: MIGRATION_ID, phase: "expand", status: "applied" });
    expect(result.applied.at(-1)?.checksum).toBe(
      createHash("sha256")
        .update(await readFile(join(TENANT_MIGRATIONS_DIR, MIGRATION_FILE)))
        .digest("hex"),
    );
    // One ALTER per table, its columns nullable and without a default (no row is rewritten), then the comments.
    expect(
      (await migrationStatements()).map((statement) => statement.replace(/ IS '[\s\S]*'$/, " IS '…'")),
    ).toEqual([
      "ALTER TABLE flight_offers ADD COLUMN price_adjustment numeric(12,2)",
      "ALTER TABLE priced_offers ADD COLUMN price_adjustment numeric(12,2), ADD COLUMN price_rule_versions jsonb",
      "COMMENT ON COLUMN flight_offers.price_adjustment IS '…'",
      "COMMENT ON COLUMN priced_offers.price_adjustment IS '…'",
      "COMMENT ON COLUMN priced_offers.price_rule_versions IS '…'",
    ]);
    expect((await ledgerIds(schema)).slice(-2)).toEqual([PREVIOUS_VERSION, MIGRATION_ID]);
    expect(await newColumns(schema, "flight_offers")).toEqual([
      "price_adjustment numeric(12,2) true none true",
    ]);
    expect(await newColumns(schema, "priced_offers")).toEqual([
      "price_adjustment numeric(12,2) true none true",
      "price_rule_versions jsonb true none true",
    ]);
    for (const table of TABLES) {
      expect(await newConstraintsAndIndexes(schema, table), table).toEqual([]);
    }
  });

  describe("the rows the application writes and reads (the shopping repositories)", () => {
    const schema = "tenant_m17_rows";
    let searchId: string;

    beforeAll(async () => {
      await provision(schema);
      searchId = await insertSearch(schema);
    });

    it("[OBE-192 AC2] [OBE-192 AC3] stores an adjusted offer's and priced offer's adjustment exactly and the pins as written, and reads them back", async () => {
      const offer = adjustedOfferRow(searchId);
      const { supplier: _supplier, supply_id: _supplyId, ...offerValues } = offer;
      await tenantTx(app, schema, (trx) => offers.insertOffers(trx, AMADEUS, [offerValues]));
      const [read] = await tenantTx(app, schema, (trx) => offers.offersByIds(trx, [offer.id]));
      expect(read).toMatchObject({ netTotal: "1071.01", sellingTotal: "1071.01", priceAdjustment: "972.54" });

      const priced = adjustedPricedRow(offer.id);
      const { supplier: _pricedSupplier, supply_id: _pricedSupplyId, ...pricedValues } = priced;
      await tenantTx(app, schema, (trx) => pricedOffers.insert(trx, AMADEUS, pricedValues, AGENCY));
      const row = await tenantTx(app, schema, (trx) => pricedOffers.byId(trx, priced.id));
      expect(row).toMatchObject({ netTotal: "1071.01", priceAdjustment: "972.54" });
      // byId reads no pin: only the child with extras reads them, through priceRuleVersions.
      expect(row).not.toHaveProperty("priceRuleVersions");
      expect(await tenantTx(app, schema, (trx) => pricedOffers.priceRuleVersions(trx, priced.id))).toEqual(
        PINS,
      );
      expect(await adjustmentOf(schema, "priced_offers", priced.id)).toEqual({
        price_adjustment: "972.54",
        price_rule_versions: PINS,
      });
    });

    it("[OBE-192 AC2] stores a negative adjustment (no CHECK), and a row without an adjustment reads as none", async () => {
      const discounted = {
        ...adjustedOfferRow(searchId, "3"),
        net_total: "88.22",
        price_adjustment: "-10.25",
      };
      discounted.selling_total = "88.22";
      await insertRaw(schema, "flight_offers", discounted);
      expect(await adjustmentOf(schema, "flight_offers", discounted.id)).toEqual({
        price_adjustment: "-10.25",
      });

      const plain = offerRow(searchId, "4");
      await insertRaw(schema, "flight_offers", plain);
      const [read] = await tenantTx(app, schema, (trx) => offers.offersByIds(trx, [plain.id]));
      expect(read?.priceAdjustment).toBeNull();
      const priced = pricedRow(plain.id);
      await insertRaw(schema, "priced_offers", priced);
      expect(
        (await tenantTx(app, schema, (trx) => pricedOffers.byId(trx, priced.id)))?.priceAdjustment,
      ).toBeNull();
      expect(await tenantTx(app, schema, (trx) => pricedOffers.priceRuleVersions(trx, priced.id))).toBeNull();
    });
  });

  describe("a populated schema at 0016 (N-1)", () => {
    const schema = "tenant_m17upgrade";
    let searchId: string;
    const oldIds: Record<Table, string[]> = { flight_offers: [], priced_offers: [] };

    beforeAll(async () => {
      await insertTenant("m17upgrade");
      const previous = await provision(schema, await previousReleaseFolder());
      expect(previous.applied.at(-1)?.id).toBe(PREVIOUS_VERSION);
      searchId = await insertSearch(schema);
      // The previous release's writer: offers and priced offers naming none of the new columns.
      for (const ref of ["1", "2"]) {
        const offerId = await insertRaw(schema, "flight_offers", offerRow(searchId, ref));
        oldIds.flight_offers.push(offerId);
        oldIds.priced_offers.push(await insertRaw(schema, "priced_offers", pricedRow(offerId)));
      }
      for (const table of TABLES) {
        expect(await newColumns(schema, table), table).toEqual([]);
      }
    });

    it("[OBE-192 AC5] upgrades it with the deploy fan-out: 0017 alone, no row rewritten, the old rows without an adjustment, the previous writer still inserting beside the new one, the catalogue of a fresh schema", async () => {
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const before = {
        flight_offers: await xmins(schema, "flight_offers"),
        priced_offers: await xmins(schema, "priced_offers"),
      };
      const nodesBefore = {
        flight_offers: await fileNode(schema, "flight_offers"),
        priced_offers: await fileNode(schema, "priced_offers"),
      };
      expect(before.flight_offers.map((row) => row.id)).toEqual([...oldIds.flight_offers].sort());

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      expect(fanOut.report?.target).toBe(MIGRATION_ID);
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([MIGRATION_ID]);
      for (const table of TABLES) {
        // Nullable columns without a default: each table keeps its file node and every row its xmin.
        expect(await fileNode(schema, table), table).toBe(nodesBefore[table]);
        expect(await xmins(schema, table), table).toEqual(before[table]);
        // The old rows have no adjustment and pin no rule.
        for (const id of oldIds[table]) {
          expect(await adjustmentOf(schema, table, id), id).toEqual(
            table === "flight_offers"
              ? { price_adjustment: null }
              : { price_adjustment: null, price_rule_versions: null },
          );
        }
      }
      // The previous release's writer still inserts during the fan-out, naming none of the columns, beside the new
      // writer, which names them: no CHECK makes them required (conventions §9).
      const previousOffer = await insertRaw(schema, "flight_offers", offerRow(searchId, "5"));
      const previousPriced = await insertRaw(schema, "priced_offers", pricedRow(previousOffer));
      const newOffer = await insertRaw(schema, "flight_offers", adjustedOfferRow(searchId, "6"));
      const newPriced = await insertRaw(schema, "priced_offers", adjustedPricedRow(newOffer));
      expect(await adjustmentOf(schema, "priced_offers", previousPriced)).toEqual({
        price_adjustment: null,
        price_rule_versions: null,
      });
      expect(await adjustmentOf(schema, "priced_offers", newPriced)).toEqual({
        price_adjustment: "972.54",
        price_rule_versions: PINS,
      });
      expect(await adjustmentOf(schema, "flight_offers", newOffer)).toEqual({ price_adjustment: "972.54" });
      // The catalogue of a fresh schema.
      const fresh = "tenant_m17_fresh";
      await provision(fresh);
      for (const table of TABLES) {
        expect(await catalogue(schema, table), table).toEqual(await catalogue(fresh, table));
      }
    });
  });
});
