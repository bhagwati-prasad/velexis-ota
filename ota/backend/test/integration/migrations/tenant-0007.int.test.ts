// Tenant migration 0007 on PostgreSQL 16 (OBE-113; multi-supplier plan §4.1 and §4.4, plan key E2-06; the lead's
// rulings S1, S2, S12 and S16; conventions §9, ota/backend/migrations/README.md). 0006 is reserved for OBE-105.
//   - from scratch: the release's files on an empty schema; every new column with its type, NOT NULL and default, the
//     two CHECKs of the Amadeus columns validated, the table flight_search_sources, a comment on each;
//   - upgrade: a schema at version N-1 (0001 to 0005, as the previous release ships them) with the rows the previous
//     release writes (a search, a search offer, an upsell with its offer, a priced offer); the deploy fan-out
//     (`migrateTenants` as velexis_migrator) applies 0007. No row is rewritten (the tables keep their files and every
//     row its xmin), every row is an Amadeus row, an insert of the previous release (no new column) still gives one,
//     and the schema ends with the catalogue of a fresh one;
//   - the default and NOT NULL of each new column, a row of another supplier stored as given (a PKFare-like reference
//     with "+", "/" and "=" kept whole), the CHECKs that keep the Amadeus columns on an Amadeus row;
//   - flight_search_sources: the outcome set of Search (supply/interface SEARCH_OUTCOMES), the skip reason exactly
//     with `skipped`, and the rows deleted with their search;
//   - the insert helpers of this release (SearchesRepository, OffersRepository, PricedOffersRepository) write the
//     source they are given, and the readers that need an Amadeus column answer an offer without it as an internal
//     error (data-model §3.10).
// The file runs on its own clone of the @velexis/testing template. Tenant rows are written and read as velexis_ota_app
// through tenantTx, the application's path; the catalogue is read as velexis_migrator (test code may name a schema,
// application code never). Every test uses schemas of its own.
import { copyFile, mkdtemp, rm } from "node:fs/promises";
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
import { newId } from "../../../src/common/ids";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import {
  AMADEUS_SOURCE,
  OffersRepository,
  sourceColumns,
  type SupplySourceRef,
} from "../../../src/shopping/offers.repository";
import { PricedOffersRepository } from "../../../src/shopping/priced-offers.repository";
import { SearchesRepository } from "../../../src/shopping/searches.repository";
import { amadeusRequestOf } from "../../../src/shopping/searches.service";
import { SEARCH_OUTCOMES } from "../../../src/supply/interface";

const MIGRATION_ID = "0007_add_offer_source_columns";
/** The files of the previous release (schema version N-1): 0006 is reserved for OBE-105 and not in this release. */
const PREVIOUS_RELEASE_FILES = [
  BASELINE_FILE,
  "0002_add_mvp_tenant_deltas.sql",
  "0003_add_booking_sync_claim.sql",
  "0004_add_payment_card_fee_lines.sql",
  "0005_add_cancellation_claim_tighten_calling_codes.sql",
];
const PREVIOUS_VERSION = "0005_add_cancellation_claim_tighten_calling_codes";
/** SQLSTATEs: not_null_violation, check_violation, foreign_key_violation. */
const NOT_NULL_VIOLATION = "23502";
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";
const NOW = new Date("2026-11-28T09:30:00.000Z");
const EXPIRES_AT = new Date("2026-11-28T10:00:00.000Z");
/** A supply id in the platform's format (`sup_` + 16 Crockford base32 characters), made up for the test. */
const SUPPLY_ID = "sup_0A1B2C3D4E5F6G7H";
/**
 * A made-up reference in the shape PKF-022 describes for PKFare's solutionId (pkfare-facts.md): long, with "+", "/"
 * and "=". It is not copied from docs/pkfare/ (rule 5 of the facts file).
 */
const LONG_REFERENCE = `${"Zm9vYmFy+/=".repeat(300)}tail+/==`;

const quietPoolLogger = { error: (): void => undefined };

type Pool = ReturnType<typeof createPool>;
type Row = Record<string, unknown>;

let db: TestDatabase;
let migratorPool: Pool;
/** velexis_migrator: the platform's tenant rows, and catalogue queries on the tenant schemas. */
let migrator: Kysely<PlatformDatabase>;
let otaPool: Pool;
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
});

afterAll(async () => {
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
  await Promise.all(folders.map((dir) => rm(dir, { recursive: true, force: true })));
}, TEST_DATABASE_DROP_BUDGET_MS);

// ---- Schemas ----------------------------------------------------------------------------------------------------

/** A tenant migrations folder as the previous release ships it (0001 to 0005): schema version N-1. */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe113-n-minus-1-"));
  folders.push(dir);
  for (const file of PREVIOUS_RELEASE_FILES) {
    await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
  }
  return dir;
}

/** Provisions `schema` as the OTA worker does (velexis_provisioner, `create`), with this release's files or `dir`. */
async function provision(schema: string, dir = TENANT_MIGRATIONS_DIR) {
  return migrateTenantSchema({ schema, dir, url: db.urlFor("provisioner"), create: true });
}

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

/** The columns of `table` in `schema`, as the catalogue gives them: type, nullability, default and length limit. */
async function columnsOf(schema: string, table: string): Promise<Record<string, ColumnFacts>> {
  const { rows } = await sql<{
    column: string;
    type: string;
    nullable: boolean;
    default: string | null;
    max_length: number | null;
  }>`
    SELECT column_name AS column, data_type AS type, is_nullable = 'YES' AS nullable, column_default AS default,
      character_maximum_length AS max_length
    FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ${table}`.execute(
    migrator,
  );
  return Object.fromEntries(
    rows.map((row) => [
      row.column,
      { type: row.type, nullable: row.nullable, default: row.default, maxLength: row.max_length },
    ]),
  );
}

/** The CHECK constraints of `table`: name → definition and validation state. */
async function checksOf(
  schema: string,
  table: string,
): Promise<Record<string, { definition: string; validated: boolean }>> {
  const { rows } = await sql<{ name: string; definition: string; validated: boolean }>`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition, convalidated AS validated
    FROM pg_catalog.pg_constraint WHERE conrelid = ${`${schema}.${table}`}::regclass AND contype = 'c'`.execute(
    migrator,
  );
  return Object.fromEntries(
    rows.map((row) => [row.name, { definition: row.definition, validated: row.validated }]),
  );
}

/** The comment of each column of `table` (and `''` for the table itself), as `pg_description` holds them. */
async function commentsOf(schema: string, table: string): Promise<Record<string, string>> {
  const { rows } = await sql<{ column: string; comment: string }>`
    SELECT coalesce(a.attname, '') AS column, d.description AS comment FROM pg_catalog.pg_description d
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = d.objoid AND a.attnum = d.objsubid AND d.objsubid > 0
    WHERE d.objoid = ${`${schema}.${table}`}::regclass AND d.classoid = 'pg_catalog.pg_class'::regclass`.execute(
    migrator,
  );
  return Object.fromEntries(rows.map((row) => [row.column, row.comment]));
}

/**
 * The normalised catalogue of the five tables 0007 changes or creates in `schema`: columns, constraints with their
 * validation state, indexes, comments and privileges, the schema's own name taken out.
 */
async function catalogue(schema: string): Promise<string[]> {
  const tables = [
    "flight_searches",
    "flight_offers",
    "offer_upsells",
    "priced_offers",
    "flight_search_sources",
  ];
  const { rows } = await sql<{ line: string }>`
    WITH rels AS (SELECT c.oid, c.relname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${schema}
      AND c.relname = ANY(${tables}::text[])),
    lines AS (
      SELECT format('column %s.%s %s %s %s %s', table_name, column_name, data_type,
        coalesce(character_maximum_length::text, ''), is_nullable, coalesce(column_default, '')) AS line
      FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = ANY(${tables}::text[])
      UNION ALL SELECT format('index %s', indexdef) FROM pg_catalog.pg_indexes
        WHERE schemaname = ${schema} AND tablename = ANY(${tables}::text[])
      UNION ALL SELECT format('constraint %s %s %s validated=%s', r.relname, co.conname,
          pg_get_constraintdef(co.oid), co.convalidated)
        FROM pg_catalog.pg_constraint co JOIN rels r ON r.oid = co.conrelid
      UNION ALL SELECT format('comment %s.%s %s', r.relname, coalesce(a.attname, ''), d.description)
        FROM pg_catalog.pg_description d JOIN rels r ON r.oid = d.objoid
        AND d.classoid = 'pg_catalog.pg_class'::regclass
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum = d.objsubid AND d.objsubid > 0
      UNION ALL SELECT format('acl %s %s', c.relname, c.relacl) FROM pg_catalog.pg_class c JOIN rels r ON r.oid = c.oid
    )
    SELECT replace(line, ${schema}, '<schema>') AS line FROM lines ORDER BY 1`.execute(migrator);
  return rows.map((row) => row.line);
}

/** The file node of each shopping table: an ALTER that rewrote a table would give it a new one. */
async function fileNodes(schema: string): Promise<Record<string, string>> {
  const { rows } = await sql<{ table: string; node: string }>`
    SELECT c.relname AS table, c.relfilenode::text AS node FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relkind = 'r'
      AND c.relname IN ('flight_searches', 'flight_offers', 'offer_upsells', 'priced_offers')`.execute(
    migrator,
  );
  return Object.fromEntries(rows.map((row) => [row.table, row.node]));
}

// ---- Rows -------------------------------------------------------------------------------------------------------

type SearchInsert = Insertable<TenantDatabase["flight_searches"]>;
type OfferInsert = Insertable<TenantDatabase["flight_offers"]>;
type PricedOfferInsert = Insertable<TenantDatabase["priced_offers"]>;

/** A search as every release writes it: with its Amadeus request. */
function searchRow(overrides: Partial<SearchInsert> = {}): SearchInsert {
  return {
    id: newId("srch", NOW),
    environment: "test",
    criteria: JSON.stringify({ mode: "simple", originLocationCode: "MAD", destinationLocationCode: "ORY" }),
    amadeus_request: JSON.stringify({ operationId: "getFlightOffers", query: { originLocationCode: "MAD" } }),
    currency: "EUR",
    status: "completed",
    expires_at: EXPIRES_AT,
    ...overrides,
  };
}

/** The Amadeus offer id of the next offer row, unique within the file (a search holds each id once). */
let nextAmadeusOfferId = 100;

/** A search offer as the previous release inserts it: no supplier, supply id or supplier reference. */
function offerRow(searchId: string, overrides: Partial<OfferInsert> = {}): OfferInsert {
  const amadeusOfferId = String(nextAmadeusOfferId++);
  return {
    id: newId("off", NOW),
    environment: "test",
    search_id: searchId,
    amadeus_offer_id: amadeusOfferId,
    payload: JSON.stringify({ id: amadeusOfferId, type: "flight-offer" }),
    currency: "EUR",
    net_total: "200.00",
    markup_amount: "20.00",
    selling_total: "220.00",
    first_departure_local: "2027-01-15 08:15:00",
    expires_at: EXPIRES_AT,
    ...overrides,
  };
}

/** A priced offer as the previous release inserts it: no supplier, supply id or supplier reference. */
function pricedOfferRow(offerId: string, overrides: Partial<PricedOfferInsert> = {}): PricedOfferInsert {
  return {
    id: newId("prc", NOW),
    environment: "test",
    offer_id: offerId,
    offer_ids: [offerId],
    amadeus_request: JSON.stringify({ data: { type: "flight-offers-pricing" } }),
    response: JSON.stringify({ data: { flightOffers: [] } }),
    currency: "EUR",
    net_total: "200.00",
    markup_amount: "20.00",
    fee_amount: "5.00",
    selling_total: "225.00",
    expires_at: EXPIRES_AT,
    ...overrides,
  };
}

/** The rows the previous release writes for a search, an upsell and a pricing; returns their ids. */
async function insertPreviousReleaseRows(schema: string) {
  const search = searchRow();
  const offer = offerRow(search.id);
  const upsellId = newId("ups", NOW);
  const upsold = offerRow(search.id, {
    origin: "upsell",
    upsell_id: upsellId,
    amadeus_offer_id: "2",
    payload: JSON.stringify({ id: "2" }),
  });
  const priced = pricedOfferRow(offer.id);
  await tenantTx(app, schema, async (trx) => {
    await trx.insertInto("flight_searches").values(search).execute();
    await trx.insertInto("flight_offers").values(offer).execute();
    await trx
      .insertInto("offer_upsells")
      .values({
        id: upsellId,
        base_offer_id: offer.id,
        amadeus_request: JSON.stringify({ data: { type: "flight-offers-upselling" } }),
        expires_at: EXPIRES_AT,
      })
      .execute();
    await trx.insertInto("flight_offers").values(upsold).execute();
    await trx.insertInto("priced_offers").values(priced).execute();
  });
  return { searchId: search.id, offerIds: [offer.id, upsold.id], pricedOfferId: priced.id, upsellId };
}

/** Every row of the four shopping tables with its xmin (the transaction that last wrote it), ordered by id. */
async function shoppingRows(schema: string): Promise<Record<string, Row[]>> {
  return tenantTx(app, schema, async (trx) => {
    const all = async (table: "flight_searches" | "flight_offers" | "offer_upsells" | "priced_offers") =>
      (await sql<Row>`SELECT xmin::text AS xmin, * FROM ${sql.table(table)} ORDER BY id`.execute(trx)).rows;
    return {
      flight_searches: await all("flight_searches"),
      flight_offers: await all("flight_offers"),
      offer_upsells: await all("offer_upsells"),
      priced_offers: await all("priced_offers"),
    };
  });
}

/** The PostgreSQL error of a failed statement: its SQLSTATE, the constraint and the column it names. */
async function failure(
  promise: Promise<unknown>,
): Promise<{ code: string | undefined; constraint: string | undefined; column: string | undefined }> {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error, "the statement was expected to fail").toBeInstanceOf(Error);
  const { code, constraint, column } = error as { code?: string; constraint?: string; column?: string };
  return { code, constraint, column };
}

/** The error a call throws, or `undefined` when it returns. */
async function thrown(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => undefined,
    (error: unknown) => error,
  );
}

const insertOffer = (schema: string, row: OfferInsert) =>
  tenantTx(app, schema, (trx) => trx.insertInto("flight_offers").values(row).execute());
const insertPricedOffer = (schema: string, row: PricedOfferInsert) =>
  tenantTx(app, schema, (trx) => trx.insertInto("priced_offers").values(row).execute());

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("tenant migration 0007 on PostgreSQL (OBE-113)", () => {
  describe("from scratch", () => {
    const schema = "tenant_m7_scratch";
    let provisioned: ReturnType<typeof provision>;

    beforeAll(async () => {
      provisioned = provision(schema);
      await provisioned.catch(() => undefined);
    }, 60_000);

    it("[OBE-113 AC1] applies 0007 to an empty schema, phase expand: the new columns, the nullable Amadeus columns and flight_search_sources, each with its comment", async () => {
      const result = await provisioned;
      expect(result.created).toBe(true);
      // The release's folder also holds 0008 (OBE-196), 0009 (OBE-125), 0010 (OBE-145), 0011 (OBE-168), 0012
      // (OBE-149), 0013 (OBE-159), 0014 (OBE-153), 0015 (OBE-162), 0016 (OBE-165) and 0017 (OBE-192), which follow
      // 0007.
      expect(result.applied.map((file) => [file.id, file.phase, file.status]).slice(-11)).toEqual([
        [MIGRATION_ID, "expand", "applied"],
        ["0008_allow_platform_staff_actor", "expand", "applied"],
        ["0009_add_booking_source_columns", "expand", "applied"],
        ["0010_add_booking_supplier_fence", "expand", "applied"],
        ["0011_add_booking_supplier_orders", "expand", "applied"],
        ["0012_add_supplier_request_supply_id", "expand", "applied"],
        ["0013_allow_pkfare_supplier_requests", "expand", "applied"],
        ["0014_allow_offer_content_types", "expand", "applied"],
        ["0015_add_priced_offer_reference_columns", "expand", "applied"],
        ["0016_add_priced_offer_expected_debit", "expand", "applied"],
        ["0017_add_offer_price_adjustment", "expand", "applied"],
      ]);
      expect(await ledgerIds(schema)).toContain(MIGRATION_ID);

      // supplier: NOT NULL, DEFAULT 'amadeus'; supply_id and supplier_offer_ref: nullable, no default, no length limit.
      for (const table of ["flight_offers", "priced_offers"]) {
        const columns = await columnsOf(schema, table);
        expect(columns["supplier"]).toEqual({
          type: "text",
          nullable: false,
          default: "'amadeus'::text",
          maxLength: null,
        });
        expect(columns["supply_id"]).toEqual({
          type: "text",
          nullable: true,
          default: null,
          maxLength: null,
        });
        expect(columns["supplier_offer_ref"]).toEqual({
          type: "text",
          nullable: true,
          default: null,
          maxLength: null,
        });
      }
      expect((await columnsOf(schema, "flight_offers"))["amadeus_offer_id"]?.nullable).toBe(true);
      expect((await columnsOf(schema, "priced_offers"))["amadeus_request"]?.nullable).toBe(true);
      expect((await columnsOf(schema, "flight_searches"))["amadeus_request"]?.nullable).toBe(true);
      expect((await columnsOf(schema, "offer_upsells"))["amadeus_request"]?.nullable).toBe(true);

      // The CHECKs of the Amadeus columns, validated; none lists the suppliers, and the reference has no pattern.
      const offerChecks = await checksOf(schema, "flight_offers");
      expect(offerChecks["flight_offers_amadeus_offer_id_ck"]).toEqual({
        definition: "CHECK (((supplier <> 'amadeus'::text) OR (amadeus_offer_id IS NOT NULL)))",
        validated: true,
      });
      const pricedChecks = await checksOf(schema, "priced_offers");
      expect(pricedChecks["priced_offers_amadeus_request_ck"]).toEqual({
        definition: "CHECK (((supplier <> 'amadeus'::text) OR (amadeus_request IS NOT NULL)))",
        validated: true,
      });
      for (const checks of [offerChecks, pricedChecks]) {
        const onNewColumns = Object.values(checks)
          .map((check) => check.definition)
          .filter((definition) => /supplier_offer_ref|supplier IN|supplier = ANY/.test(definition));
        expect(onNewColumns).toEqual([]);
      }

      // flight_search_sources: every column with its NOT NULL and default.
      expect(await columnsOf(schema, "flight_search_sources")).toEqual({
        id: { type: "text", nullable: false, default: null, maxLength: null },
        search_id: { type: "text", nullable: false, default: null, maxLength: null },
        supplier: { type: "text", nullable: false, default: null, maxLength: null },
        supply_id: { type: "text", nullable: true, default: null, maxLength: null },
        outcome: { type: "text", nullable: false, default: null, maxLength: null },
        skip_reason: { type: "text", nullable: true, default: null, maxLength: null },
        offers_received: { type: "integer", nullable: false, default: "0", maxLength: null },
        offers_kept: { type: "integer", nullable: false, default: "0", maxLength: null },
        offers_dropped: { type: "integer", nullable: false, default: "0", maxLength: null },
        duration_ms: { type: "integer", nullable: true, default: null, maxLength: null },
        created_at: { type: "timestamp with time zone", nullable: false, default: "now()", maxLength: null },
      });

      // A comment on every new table and column (conventions §9).
      for (const table of ["flight_offers", "priced_offers"]) {
        const comments = await commentsOf(schema, table);
        for (const column of ["supplier", "supply_id", "supplier_offer_ref"]) {
          expect((comments[column] ?? "").length, `${table}.${column}`).toBeGreaterThan(20);
        }
      }
      const sourceComments = await commentsOf(schema, "flight_search_sources");
      expect(Object.keys(sourceComments).sort()).toEqual(
        ["", ...Object.keys(await columnsOf(schema, "flight_search_sources"))].sort(),
      );
    });
  });

  describe("upgrade from N-1", () => {
    const schema = "tenant_m7upgrade";
    const referenceSchema = "tenant_m7_reference";
    let setUp: Promise<{
      readonly searchId: string;
      readonly offerIds: string[];
      readonly pricedOfferId: string;
    }>;

    beforeAll(async () => {
      setUp = (async () => {
        await insertTenant("m7upgrade");
        await provision(schema, await previousReleaseFolder());
        const ids = await insertPreviousReleaseRows(schema);
        await provision(referenceSchema);
        return ids;
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-113 AC1] [OBE-113 AC2] upgrades a populated schema at 0005 with the deploy fan-out: no row rewritten, every row an Amadeus row, an insert without the new columns still one, the catalogue of a fresh schema", async () => {
      const ids = await setUp;
      expect((await ledgerIds(schema)).at(-1)).toBe(PREVIOUS_VERSION);
      const before = await shoppingRows(schema);
      const nodesBefore = await fileNodes(schema);
      expect(Object.values(before).map((rows) => rows.length)).toEqual([1, 2, 1, 1]);

      const fanOut = await migrateTenants({ dir: TENANT_MIGRATIONS_DIR, url: db.urlFor("migrator") });

      expect(fanOut.exitCode).toBe(0);
      expect(fanOut.report?.failed).toEqual([]);
      // 0008 (OBE-196), 0009 (OBE-125), 0010 (OBE-145), 0011 (OBE-168), 0012 (OBE-149), 0013 (OBE-159), 0014
      // (OBE-153), 0015 (OBE-162), 0016 (OBE-165) and 0017 (OBE-192) follow 0007 in the release.
      expect(
        fanOut.report?.applied.find((entry) => entry.schema === schema)?.files.map((file) => file.id),
      ).toEqual([
        MIGRATION_ID,
        "0008_allow_platform_staff_actor",
        "0009_add_booking_source_columns",
        "0010_add_booking_supplier_fence",
        "0011_add_booking_supplier_orders",
        "0012_add_supplier_request_supply_id",
        "0013_allow_pkfare_supplier_requests",
        "0014_allow_offer_content_types",
        "0015_add_priced_offer_reference_columns",
        "0016_add_priced_offer_expected_debit",
        "0017_add_offer_price_adjustment",
      ]);
      // No table was rewritten, and no row either: each keeps its file node and its xmin, and only gains the new
      // columns, the source of an Amadeus row (DEFAULT 'amadeus') and no supply id or reference. 2026-12-17 (OBE-162):
      // a priced offer also gains 0015's two columns, empty (no validity of a price reference, never consumed).
      // 2026-12-18 (OBE-165): and 0016's three, empty (no expected debit: an Amadeus priced offer).
      // 2026-12-19 (OBE-192): an offer and a priced offer also gain 0017's columns, empty (no adjustment of a Velexis
      // price rule, no pinned rule).
      expect(await fileNodes(schema)).toEqual(nodesBefore);
      const after = await shoppingRows(schema);
      expect(after.flight_searches).toEqual(before.flight_searches);
      expect(after.offer_upsells).toEqual(before.offer_upsells);
      const source = { supplier: "amadeus", supply_id: null, supplier_offer_ref: null };
      expect(after.flight_offers).toEqual(
        (before.flight_offers ?? []).map((row) => ({ ...row, ...source, price_adjustment: null })),
      );
      expect(after.priced_offers).toEqual(
        (before.priced_offers ?? []).map((row) => ({
          ...row,
          ...source,
          supplier_valid_until: null,
          consumed_at: null,
          expected_debit_amount: null,
          expected_debit_currency: null,
          supplier_fee_amount: null,
          price_adjustment: null,
          price_rule_versions: null,
        })),
      );
      const checks = await checksOf(schema, "flight_offers");
      expect(checks["flight_offers_amadeus_offer_id_ck"]?.validated).toBe(true);
      expect((await checksOf(schema, "priced_offers"))["priced_offers_amadeus_request_ck"]?.validated).toBe(
        true,
      );

      // An insert of the previous release during the fan-out, which names no new column, is an Amadeus row.
      const late = offerRow(ids.searchId, { amadeus_offer_id: "3", payload: JSON.stringify({ id: "3" }) });
      await insertOffer(schema, late);
      const latePriced = pricedOfferRow(late.id);
      await insertPricedOffer(schema, latePriced);
      expect(
        await tenantTx(app, schema, async (trx) => ({
          offer: await trx
            .selectFrom("flight_offers")
            .select(["supplier", "supply_id", "supplier_offer_ref"])
            .where("id", "=", late.id)
            .executeTakeFirstOrThrow(),
          priced: await trx
            .selectFrom("priced_offers")
            .select(["supplier", "supply_id", "supplier_offer_ref"])
            .where("id", "=", latePriced.id)
            .executeTakeFirstOrThrow(),
        })),
      ).toEqual({ offer: source, priced: source });

      // The upgraded schema has exactly the catalogue of a schema provisioned with the release's files.
      const reference = await catalogue(referenceSchema);
      expect(reference.length).toBeGreaterThan(150);
      expect(await catalogue(schema)).toEqual(reference);
    });
  });

  describe("the new columns, the Amadeus CHECKs and another supplier's rows", () => {
    const schema = "tenant_m7_rows";
    let setUp: Promise<string>;

    beforeAll(async () => {
      setUp = (async () => {
        await provision(schema);
        const search = searchRow();
        await tenantTx(app, schema, (trx) => trx.insertInto("flight_searches").values(search).execute());
        return search.id;
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    it("[OBE-113 AC2] gives a row without supplier the default amadeus and refuses a NULL supplier on both tables", async () => {
      const searchId = await setUp;
      const offer = offerRow(searchId);
      await insertOffer(schema, offer);
      const priced = pricedOfferRow(offer.id);
      await insertPricedOffer(schema, priced);
      const read = (table: "flight_offers" | "priced_offers", id: string) =>
        tenantTx(app, schema, (trx) =>
          trx
            .selectFrom(table)
            .select(["supplier", "supply_id", "supplier_offer_ref"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow(),
        );
      expect(await read("flight_offers", offer.id)).toEqual({
        supplier: "amadeus",
        supply_id: null,
        supplier_offer_ref: null,
      });
      expect(await read("priced_offers", priced.id)).toEqual({
        supplier: "amadeus",
        supply_id: null,
        supplier_offer_ref: null,
      });

      // NOT NULL: an explicit NULL is refused, it does not fall back to the default.
      const nullSupplier = { supplier: null as unknown as string };
      expect(await failure(insertOffer(schema, offerRow(searchId, nullSupplier)))).toMatchObject({
        code: NOT_NULL_VIOLATION,
        column: "supplier",
      });
      expect(await failure(insertPricedOffer(schema, pricedOfferRow(offer.id, nullSupplier)))).toMatchObject({
        code: NOT_NULL_VIOLATION,
        column: "supplier",
      });
    });

    it("[OBE-113 AC2] stores another supplier's offer and priced offer as given, without Amadeus columns, the reference kept whole", async () => {
      const searchId = await setUp;
      const offer = offerRow(searchId, {
        supplier: "pkfare",
        supply_id: SUPPLY_ID,
        supplier_offer_ref: LONG_REFERENCE,
        amadeus_offer_id: null,
      });
      await insertOffer(schema, offer);
      const priced = pricedOfferRow(offer.id, {
        supplier: "pkfare",
        supply_id: SUPPLY_ID,
        supplier_offer_ref: `${LONG_REFERENCE}+priced`,
        amadeus_request: null,
      });
      await insertPricedOffer(schema, priced);
      // The fake source of the tests and a supplier no list knows are stored too (no CHECK lists the suppliers).
      for (const supplier of ["fake", "nonesuch"]) {
        await insertOffer(schema, offerRow(searchId, { supplier, amadeus_offer_id: null }));
      }

      const stored = await tenantTx(app, schema, async (trx) => ({
        offer: await trx
          .selectFrom("flight_offers")
          .select(["supplier", "supply_id", "supplier_offer_ref", "amadeus_offer_id"])
          .where("id", "=", offer.id)
          .executeTakeFirstOrThrow(),
        priced: await trx
          .selectFrom("priced_offers")
          .select(["supplier", "supply_id", "supplier_offer_ref", "amadeus_request"])
          .where("id", "=", priced.id)
          .executeTakeFirstOrThrow(),
        suppliers: (
          await trx
            .selectFrom("flight_offers")
            .select("supplier")
            .where("search_id", "=", searchId)
            .orderBy("supplier")
            .execute()
        ).map((row) => row.supplier),
      }));
      expect(stored.offer).toEqual({
        supplier: "pkfare",
        supply_id: SUPPLY_ID,
        supplier_offer_ref: LONG_REFERENCE,
        amadeus_offer_id: null,
      });
      expect(stored.offer.supplier_offer_ref).toHaveLength(LONG_REFERENCE.length);
      expect(stored.priced).toEqual({
        supplier: "pkfare",
        supply_id: SUPPLY_ID,
        supplier_offer_ref: `${LONG_REFERENCE}+priced`,
        amadeus_request: null,
      });
      expect(stored.suppliers).toEqual(expect.arrayContaining(["fake", "nonesuch", "pkfare"]));

      // A search and an upsell without an Amadeus request are stored too: those columns have no CHECK.
      const bare = searchRow({ amadeus_request: null });
      await tenantTx(app, schema, async (trx) => {
        await trx.insertInto("flight_searches").values(bare).execute();
        await trx
          .insertInto("offer_upsells")
          .values({
            id: newId("ups", NOW),
            base_offer_id: offer.id,
            amadeus_request: null,
            expires_at: EXPIRES_AT,
          })
          .execute();
      });
    });

    it("[OBE-113 AC2] refuses an Amadeus offer without its offer id and an Amadeus priced offer without its request, and a supply id of another kind", async () => {
      const searchId = await setUp;
      // Named or by the default, an Amadeus row keeps its Amadeus column.
      for (const overrides of [{ amadeus_offer_id: null }, { supplier: "amadeus", amadeus_offer_id: null }]) {
        expect(await failure(insertOffer(schema, offerRow(searchId, overrides)))).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "flight_offers_amadeus_offer_id_ck",
        });
      }
      const offer = offerRow(searchId, { amadeus_offer_id: "7", payload: JSON.stringify({ id: "7" }) });
      await insertOffer(schema, offer);
      for (const overrides of [{ amadeus_request: null }, { supplier: "amadeus", amadeus_request: null }]) {
        expect(await failure(insertPricedOffer(schema, pricedOfferRow(offer.id, overrides)))).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "priced_offers_amadeus_request_ck",
        });
      }
      // The supply id is the source's sup_ id, never the supply source's own ssr_ id.
      expect(
        await failure(
          insertOffer(schema, offerRow(searchId, { supply_id: "ssr_01J9ZK3V5Q8X2M4N6P7R9S1T5Z" })),
        ),
      ).toMatchObject({ code: CHECK_VIOLATION, constraint: "flight_offers_supply_id_check" });
      expect(
        await failure(
          insertPricedOffer(schema, pricedOfferRow(offer.id, { supply_id: "SUP_0A1B2C3D4E5F6G7H" })),
        ),
      ).toMatchObject({ code: CHECK_VIOLATION, constraint: "priced_offers_supply_id_check" });
    });
  });

  describe("flight_search_sources", () => {
    const schema = "tenant_m7_sources";
    let setUp: Promise<string>;

    beforeAll(async () => {
      setUp = (async () => {
        await provision(schema);
        const search = searchRow();
        await tenantTx(app, schema, (trx) => trx.insertInto("flight_searches").values(search).execute());
        return search.id;
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    type SourceInsert = Insertable<TenantDatabase["flight_search_sources"]>;
    const sourceRow = (searchId: string, overrides: Partial<SourceInsert> = {}): SourceInsert => ({
      id: newId("fss", NOW),
      search_id: searchId,
      supplier: "amadeus",
      outcome: "ok",
      ...overrides,
    });
    const insertSource = (row: SourceInsert) =>
      tenantTx(app, schema, (trx) => trx.insertInto("flight_search_sources").values(row).execute());

    it("[OBE-113 AC1] takes exactly the five Search outcomes, the skip reason with skipped only, and defaults the counts to 0", async () => {
      const searchId = await setUp;
      expect([...SEARCH_OUTCOMES]).toEqual(["ok", "empty", "failed", "timed_out", "skipped"]);
      for (const outcome of SEARCH_OUTCOMES) {
        await insertSource(
          sourceRow(searchId, { outcome, skip_reason: outcome === "skipped" ? "currency" : null }),
        );
      }
      for (const outcome of ["OK", "priced", "unknown", ""]) {
        expect(await failure(insertSource(sourceRow(searchId, { outcome })))).toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "flight_search_sources_outcome_check",
        });
      }
      expect(
        await failure(insertSource(sourceRow(searchId, { outcome: "skipped", skip_reason: null }))),
      ).toMatchObject({ code: CHECK_VIOLATION, constraint: "flight_search_sources_skip_reason_ck" });
      expect(
        await failure(insertSource(sourceRow(searchId, { outcome: "ok", skip_reason: "currency" }))),
      ).toMatchObject({ code: CHECK_VIOLATION, constraint: "flight_search_sources_skip_reason_ck" });

      // The defaults: no counts named gives 0 each, no duration is NULL, the row time is the insert's.
      const plain = sourceRow(searchId, { supplier: "fake" });
      await insertSource(plain);
      const row = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("flight_search_sources")
          .select([
            "supplier",
            "supply_id",
            "offers_received",
            "offers_kept",
            "offers_dropped",
            "duration_ms",
            "created_at",
          ])
          .where("id", "=", plain.id)
          .executeTakeFirstOrThrow(),
      );
      expect(row).toEqual({
        supplier: "fake",
        supply_id: null,
        offers_received: 0,
        offers_kept: 0,
        offers_dropped: 0,
        duration_ms: null,
        created_at: expect.any(Date),
      });

      // NOT NULL: the supplier, the outcome and the counts never fall back to NULL.
      for (const column of [
        "supplier",
        "outcome",
        "offers_received",
        "offers_kept",
        "offers_dropped",
      ] as const) {
        expect(
          await failure(insertSource(sourceRow(searchId, { [column]: null as unknown as string }))),
          column,
        ).toMatchObject({ code: NOT_NULL_VIOLATION, column });
      }
      expect(await failure(insertSource(sourceRow(searchId, { offers_dropped: -1 })))).toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "flight_search_sources_offers_dropped_check",
      });
    });

    it("[OBE-113 AC1] goes with its search: deleting the search deletes its rows, and a row needs a search", async () => {
      await setUp;
      const search = searchRow();
      const other = searchRow();
      await tenantTx(app, schema, async (trx) => {
        await trx.insertInto("flight_searches").values([search, other]).execute();
      });
      await insertSource(sourceRow(search.id));
      await insertSource(sourceRow(search.id, { supplier: "pkfare", outcome: "timed_out" }));
      const kept = sourceRow(other.id);
      await insertSource(kept);
      expect(await failure(insertSource(sourceRow(newId("srch", NOW))))).toMatchObject({
        code: FOREIGN_KEY_VIOLATION,
        constraint: "flight_search_sources_search_id_fkey",
      });

      await tenantTx(app, schema, (trx) =>
        trx.deleteFrom("flight_searches").where("id", "=", search.id).execute(),
      );

      const left = await tenantTx(app, schema, (trx) =>
        trx
          .selectFrom("flight_search_sources")
          .select(["id", "search_id"])
          .where("search_id", "in", [search.id, other.id])
          .execute(),
      );
      expect(left).toEqual([{ id: kept.id, search_id: other.id }]);
    });
  });

  describe("the insert helpers and the readers of this release", () => {
    const schema = "tenant_m7_helpers";
    const searches = new SearchesRepository();
    const offers = new OffersRepository();
    const pricedOffers = new PricedOffersRepository();
    const OWN: SupplySourceRef = { supplier: "fake", supplyId: SUPPLY_ID };
    /** OBE-165: how the two sources are paid, for the priced offers' insert: by the agency, not from a balance. */
    const AGENCY_PAID = { paidFromSupplierBalance: false } as const;
    let setUp: Promise<string>;

    beforeAll(async () => {
      setUp = (async () => {
        await provision(schema);
        const search = searchRow();
        await tenantTx(app, schema, (trx) => searches.insertSearch(trx, search));
        return search.id;
      })();
      await setUp.catch(() => undefined);
    }, 60_000);

    /** An offer row as a writer gives it to the helpers: without the source's columns. */
    const helperOffer = (searchId: string, amadeusOfferId: string | null) => {
      const {
        supplier: _supplier,
        supply_id: _supplyId,
        ...row
      } = offerRow(searchId, {
        amadeus_offer_id: amadeusOfferId,
      });
      return row;
    };

    it("[OBE-113 AC3] writes the source each helper is given on every offer, priced offer and search source row", async () => {
      const searchId = await setUp;
      const searchOffer = helperOffer(searchId, "11");
      const fakeOffer = helperOffer(searchId, null);
      const upsellId = newId("ups", NOW);
      const upsold = { ...helperOffer(searchId, "12"), origin: "upsell", upsell_id: upsellId };
      // Each helper also gets a source that is not the column's default, so that a helper that left out the source
      // columns would fail here: the default would make the row an Amadeus row without its Amadeus column.
      const fakeUpsellId = newId("ups", NOW);
      const fakeUpsold = { ...helperOffer(searchId, null), origin: "upsell", upsell_id: fakeUpsellId };
      const { supplier: _s, supply_id: _i, ...priced } = pricedOfferRow(searchOffer.id);
      const {
        supplier: _fs,
        supply_id: _fi,
        ...fakePriced
      } = pricedOfferRow(fakeOffer.id, {
        amadeus_request: null,
      });
      const sourceIds = [newId("fss", NOW), newId("fss", NOW)];
      await tenantTx(app, schema, async (trx) => {
        await searches.insertOffers(trx, AMADEUS_SOURCE, [searchOffer]);
        await searches.insertOffers(trx, OWN, [fakeOffer]);
        await offers.insertUpsell(trx, {
          id: upsellId,
          base_offer_id: searchOffer.id,
          amadeus_request: JSON.stringify({ data: {} }),
          expires_at: EXPIRES_AT,
        });
        await offers.insertOffers(trx, AMADEUS_SOURCE, [upsold]);
        await offers.insertUpsell(trx, {
          id: fakeUpsellId,
          base_offer_id: fakeOffer.id,
          amadeus_request: null,
          expires_at: EXPIRES_AT,
        });
        await offers.insertOffers(trx, OWN, [fakeUpsold]);
        // OBE-165: neither source is paid from a supplier balance, so neither row needs an expected debit.
        await pricedOffers.insert(trx, AMADEUS_SOURCE, priced, AGENCY_PAID);
        await pricedOffers.insert(trx, OWN, fakePriced, AGENCY_PAID);
        await searches.insertSearchSources(
          trx,
          searchId,
          [
            {
              id: sourceIds[0] ?? "",
              source: AMADEUS_SOURCE,
              outcome: "ok",
              skipReason: null,
              offersReceived: 3,
              offersKept: 2,
              offersDropped: 1,
              durationMs: 412,
            },
            {
              id: sourceIds[1] ?? "",
              source: OWN,
              outcome: "skipped",
              skipReason: "currency",
              offersReceived: 0,
              offersKept: 0,
              offersDropped: 0,
              durationMs: null,
            },
          ],
          NOW,
        );
      });

      const stored = await tenantTx(app, schema, async (trx) => ({
        offers: await trx
          .selectFrom("flight_offers")
          .select(["id", "supplier", "supply_id"])
          .where("id", "in", [searchOffer.id, fakeOffer.id, upsold.id, fakeUpsold.id])
          .orderBy("id")
          .execute(),
        priced: await trx
          .selectFrom("priced_offers")
          .select(["supplier", "supply_id"])
          .where("id", "=", priced.id)
          .executeTakeFirstOrThrow(),
        fakePriced: await trx
          .selectFrom("priced_offers")
          .select(["supplier", "supply_id"])
          .where("id", "=", fakePriced.id)
          .executeTakeFirstOrThrow(),
        sources: await trx
          .selectFrom("flight_search_sources")
          .selectAll()
          .where("search_id", "=", searchId)
          .orderBy("supplier")
          .execute(),
      }));
      expect(stored.offers).toEqual(
        [
          { id: searchOffer.id, supplier: "amadeus", supply_id: null },
          { id: fakeOffer.id, supplier: "fake", supply_id: SUPPLY_ID },
          { id: upsold.id, supplier: "amadeus", supply_id: null },
          { id: fakeUpsold.id, supplier: "fake", supply_id: SUPPLY_ID },
        ].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
      expect(stored.priced).toEqual({ supplier: "amadeus", supply_id: null });
      expect(stored.fakePriced).toEqual({ supplier: "fake", supply_id: SUPPLY_ID });
      expect(stored.sources).toEqual([
        {
          id: sourceIds[0],
          search_id: searchId,
          supplier: "amadeus",
          supply_id: null,
          outcome: "ok",
          skip_reason: null,
          offers_received: 3,
          offers_kept: 2,
          offers_dropped: 1,
          duration_ms: 412,
          created_at: NOW,
        },
        {
          id: sourceIds[1],
          search_id: searchId,
          supplier: "fake",
          supply_id: SUPPLY_ID,
          outcome: "skipped",
          skip_reason: "currency",
          offers_received: 0,
          offers_kept: 0,
          offers_dropped: 0,
          duration_ms: null,
          created_at: NOW,
        },
      ]);

      // A source without a supplier is refused before any insert.
      expect(() => sourceColumns({ supplier: "", supplyId: null })).toThrow(
        "a stored offer or priced offer needs the supplier of its source",
      );
    });

    it("[OBE-113 AC3] answers an offer or a search without its Amadeus column as an internal error in the readers that need it", async () => {
      await setUp;
      // A search of its own, so that only this test's offers are in it.
      const search = searchRow();
      await tenantTx(app, schema, (trx) => searches.insertSearch(trx, search));
      const searchId = search.id;
      const amadeusOffer = helperOffer(searchId, "21");
      await tenantTx(app, schema, (trx) => searches.insertOffers(trx, AMADEUS_SOURCE, [amadeusOffer]));
      // The readers answer an Amadeus offer as before.
      const read = await tenantTx(app, schema, async (trx) => ({
        byId: (await offers.offersByIds(trx, [amadeusOffer.id])).map((row) => row.amadeusOfferId),
        ids: await offers.searchOfferIds(trx, searchId),
        summaries: (await searches.offerSummaries(trx, searchId)).map((row) => row.amadeusOfferId),
      }));
      expect(read.byId).toEqual(["21"]);
      expect(read.ids.get("21")).toBe(amadeusOffer.id);
      expect(read.summaries).toContain("21");

      // Another supplier's row with neither an Amadeus offer id nor a supplier_offer_ref: since OBE-160 these readers
      // serve another supplier's offer that names its supplier_offer_ref, and a row that names neither stays an error.
      const other = helperOffer(searchId, null);
      await tenantTx(app, schema, (trx) => searches.insertOffers(trx, OWN, [other]));
      const message = `the stored offer ${other.id} has no Amadeus offer id`;
      expect(await thrown(() => tenantTx(app, schema, (trx) => offers.offersByIds(trx, [other.id])))).toEqual(
        new Error(message),
      );
      expect(
        await thrown(() => tenantTx(app, schema, (trx) => offers.searchOfferIds(trx, searchId))),
      ).toEqual(new Error(message));
      expect(
        await thrown(() => tenantTx(app, schema, (trx) => searches.offerSummaries(trx, searchId))),
      ).toEqual(new Error(message));

      // The upsold offers of an upsell (OFFER_COLUMNS too): an Amadeus one as before, and another supplier's one that
      // names neither reference an error (since OBE-160 one that names its supplier_offer_ref is served, as above).
      const upsellId = newId("ups", NOW);
      const upsold = { ...helperOffer(searchId, "22"), origin: "upsell", upsell_id: upsellId };
      const otherUpsellId = newId("ups", NOW);
      const otherUpsold = { ...helperOffer(searchId, null), origin: "upsell", upsell_id: otherUpsellId };
      await tenantTx(app, schema, async (trx) => {
        await offers.insertUpsell(trx, {
          id: upsellId,
          base_offer_id: amadeusOffer.id,
          amadeus_request: JSON.stringify({ data: { flightOffers: ["21"] } }),
          expires_at: EXPIRES_AT,
        });
        await offers.insertOffers(trx, AMADEUS_SOURCE, [upsold]);
        await offers.insertUpsell(trx, {
          id: otherUpsellId,
          base_offer_id: other.id,
          amadeus_request: null,
          expires_at: EXPIRES_AT,
        });
        await offers.insertOffers(trx, OWN, [otherUpsold]);
      });
      expect(
        await tenantTx(app, schema, async (trx) =>
          (await offers.upsellOffers(trx, upsellId)).map((row) => [row.id, row.amadeusOfferId]),
        ),
      ).toEqual([[upsold.id, "22"]]);
      expect(
        await thrown(() => tenantTx(app, schema, (trx) => offers.upsellOffers(trx, otherUpsellId))),
      ).toEqual(new Error(`the stored offer ${otherUpsold.id} has no Amadeus offer id`));

      // reusableUpsell never matches an upsell without an Amadeus request, even the latest one of the base offer.
      const request = JSON.stringify({ data: { flightOffers: ["21"], payments: [] } });
      const sent = newId("ups", NOW);
      const sentNone = newId("ups", NOW);
      await tenantTx(app, schema, async (trx) => {
        await offers.insertUpsell(trx, {
          id: sent,
          base_offer_id: amadeusOffer.id,
          amadeus_request: request,
          expires_at: EXPIRES_AT,
          created_at: new Date(NOW.getTime() - 60_000),
        });
        await offers.insertUpsell(trx, {
          id: sentNone,
          base_offer_id: amadeusOffer.id,
          amadeus_request: null,
          expires_at: EXPIRES_AT,
          created_at: NOW,
        });
      });
      expect(
        (await tenantTx(app, schema, (trx) => offers.reusableUpsell(trx, amadeusOffer.id, request, NOW)))?.id,
      ).toBe(sent);
      expect(
        await tenantTx(app, schema, (trx) =>
          offers.reusableUpsell(trx, other.id, JSON.stringify({ data: {} }), NOW),
        ),
      ).toBeUndefined();

      // The criteria echo needs the search's Amadeus request.
      const bare = searchRow({ amadeus_request: null });
      await tenantTx(app, schema, (trx) => searches.insertSearch(trx, bare));
      const row = await tenantTx(app, schema, (trx) => searches.searchById(trx, bare.id));
      expect(row?.amadeusRequest).toBeNull();
      expect(() => amadeusRequestOf(row ?? { id: bare.id, amadeusRequest: null })).toThrow(
        `the search ${bare.id} has no Amadeus request`,
      );
      const withRequest = await tenantTx(app, schema, (trx) => searches.searchById(trx, searchId));
      expect(amadeusRequestOf(withRequest ?? { id: searchId, amadeusRequest: null })).toEqual({
        operationId: "getFlightOffers",
        query: { originLocationCode: "MAD" },
      });
    });
  });
});
