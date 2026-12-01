// `supply:backfill-ids` (OBE-147, its steps 2 and 3; supply/backfill/supply-id-backfill.ts, supply-id-sources.ts and
// supply-id-backfill.command.ts) against PostgreSQL 16, run through dist/cli.js's entry (`runCli`) as velexis_ota_app
// with the variables of ota-backend.env: the batched job per tenant that gives the offers, priced offers and bookings
// written before OBE-147 their supply id, copies `amadeus_order_id` into `supplier_order_ref` of the old Amadeus
// bookings, and reports what it could not map.
//
// The file clones the @velexis/testing template (tenant_alpha and tenant_beta provisioned) and writes the platform rows
// as the platform does (as velexis_migrator), through X-075's builders (the lead's ruling S18): the Velexis test
// account with its source, and its offices (inline: they have no builder); alpha on Velexis supply only; beta on
// Velexis supply, then switched to its own credentials with `switchSupplierConnection`, its Velexis office
// `releasing`, so beta has had two sources. The Velexis source also has a retired supply id, written inline (no
// builder writes one): an offer a search stored with it before a rotation keeps it, and the job writes only the current
// id. The tenant rows are written as the release before OBE-147 wrote them, without a supply id. Batches of 2 rows make
// every table take several batches.
import { randomBytes } from "node:crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDatabase,
  type TenantDb,
  type Transaction,
} from "@velexis/db";
import { createTestDatabase, newSupplyId, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  insertAmadeusAccountRow,
  insertSupplierConnectionRow,
  switchSupplierConnection,
} from "../../builders/platform-rows";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { runCli } from "../../../src/cli";
import { newId } from "../../../src/common/ids";
import { OffersRepository } from "../../../src/shopping/offers.repository";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";

type Schema = "tenant_alpha" | "tenant_beta";
type Row = Record<string, unknown>;

/** Cloning the template, seeding and three runs of the command take a few seconds on a loaded CI runner. */
const SETUP_TIMEOUT_MS = 120_000;

/** A retired supply id of the Velexis source, which a search stored with an offer before a rotation. */
const RETIRED_SUPPLY_ID = newSupplyId();
/** The traveller's name of every booking: never in the report. */
const LEAD = `SAMPLE${randomBytes(2).toString("hex").toUpperCase()}`;

let db: TestDatabase;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;

const inTenant = <T>(schema: Schema, run: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, schema, run);

const officeId = (): string => `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;

async function insertTenant(key: "alpha" | "beta"): Promise<string> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
    .execute();
  return id;
}

/** An office of the Velexis account's pool that serves `tenantId` (no builder: inline, as the platform writes it). */
async function insertOffice(
  accountId: string,
  office: string,
  tenantId: string,
  status: "assigned" | "releasing",
): Promise<void> {
  await migrator
    .insertInto("platform.amadeus_offices")
    .values({
      id: newId("amo"),
      amadeus_account_id: accountId,
      office_id: office,
      status,
      assigned_tenant_id: tenantId,
      assigned_at: new Date(),
      release_requested_at: status === "releasing" ? new Date() : null,
    })
    .execute();
}

/** The current supply id of the source `sourceId` (read as the platform's owner). */
async function currentSupplyIdOf(sourceId: string | null): Promise<string> {
  if (sourceId === null) {
    throw new Error("the builder wrote no supply source");
  }
  const row = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", sourceId)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return row.supply_id;
}

/** The source of the connection `connectionId`. */
async function connectionSourceOf(connectionId: string): Promise<string | null> {
  const row = await migrator
    .selectFrom("platform.supplier_connections")
    .select("supply_source_id")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  return row.supply_source_id;
}

const EXPIRES_AT = new Date(Date.now() + 2 * 60 * 60_000);
const MONEY = { currency: "EUR", net_total: "200.00", markup_amount: "20.00", selling_total: "220.00" };

/**
 * A search with one offer and a priced offer of it, and a child priced offer of that one when `child` (the price with
 * extras), as the release before OBE-147 wrote them; the offer carries `offerSupplyId` when given.
 */
async function insertPricing(
  schema: Schema,
  options: { readonly child?: boolean; readonly offerSupplyId?: string; readonly priced?: boolean } = {},
): Promise<{ offerId: string; pricedOfferId: string | null; childId: string | null }> {
  const searchId = newId("srch");
  const offerId = newId("off");
  const pricedOfferId = options.priced === false ? null : newId("prc");
  const childId = options.child === true ? newId("prc") : null;
  await inTenant(schema, async (trx) => {
    await trx
      .insertInto("flight_searches")
      .values({
        id: searchId,
        environment: "test",
        criteria: JSON.stringify({ mode: "simple" }),
        amadeus_request: JSON.stringify({ operationId: "getFlightOffers" }),
        currency: "EUR",
        status: "completed",
        expires_at: EXPIRES_AT,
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
        expires_at: EXPIRES_AT,
        ...(options.offerSupplyId === undefined ? {} : { supply_id: options.offerSupplyId }),
        ...MONEY,
      })
      .execute();
    const priced = (id: string, parent: string | null) => ({
      id,
      environment: "test",
      offer_id: offerId,
      offer_ids: [offerId],
      parent_priced_offer_id: parent,
      amadeus_request: JSON.stringify({ data: {} }),
      response: JSON.stringify({ data: { flightOffers: [] } }),
      fee_amount: "0.00",
      expires_at: EXPIRES_AT,
      ...MONEY,
    });
    if (pricedOfferId !== null) {
      await trx.insertInto("priced_offers").values(priced(pricedOfferId, null)).execute();
    }
    if (childId !== null && pricedOfferId !== null) {
      await trx.insertInto("priced_offers").values(priced(childId, pricedOfferId)).execute();
    }
  });
  return { offerId, pricedOfferId, childId };
}

/** A booking as the release before OBE-147 wrote it: no supply id; its office, order and priced offer as given. */
async function insertBooking(
  schema: Schema,
  row: {
    readonly office: string | null;
    readonly pricedOfferId?: string | null;
    readonly supplier?: string;
    readonly amadeusOrderId?: string | null;
    readonly supplierOrderRef?: string | null;
  },
): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await inTenant(schema, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        channel: "storefront",
        status: "ticketed",
        ticketing_status: "issued",
        ...(row.supplier === undefined ? {} : { supplier: row.supplier }),
        amadeus_order_id: row.amadeusOrderId ?? null,
        supplier_order_ref: row.supplierOrderRef ?? null,
        priced_offer_id: row.pricedOfferId ?? null,
        owner_office_id: row.office,
        queuing_office_id: row.office,
        record_locator: randomBytes(3).toString("hex").toUpperCase(),
        origin_system_code: "GDS",
        trip_type: "one_way",
        origin_iata: "MAD",
        destination_iata: "ORY",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 2 * 60 * 60_000),
        validating_carrier: "IB",
        travelers_count: 1,
        currency: "EUR",
        pricing_mode: "net",
        net_amount: "98.47",
        net_base_amount: "56.00",
        net_fees_amount: "0.00",
        net_services_amount: "0.00",
        markup_amount: "0.00",
        fees_amount: "0.00",
        taxes_amount: "42.47",
        total_amount: "98.47",
        contact_email: "a***@example.com",
        lead_last_name: LEAD,
        version: 3,
        created_at: new Date(Date.now() - 3 * 24 * 60 * 60_000),
        updated_at: new Date(Date.now() - 2 * 24 * 60 * 60_000),
      })
      .execute(),
  );
  return id;
}

/** Every row of the three tables and the copy's columns of `schema`, by id. */
async function rowsOf(schema: Schema): Promise<Record<string, Row>> {
  return await inTenant(schema, async (trx) => {
    const bookings = await trx
      .selectFrom("bookings")
      .select(["id", "supply_id", "supplier_order_ref", "amadeus_order_id", "version", "updated_at"])
      .execute();
    const priced = await trx.selectFrom("priced_offers").select(["id", "supply_id", "updated_at"]).execute();
    const offers = await trx.selectFrom("flight_offers").select(["id", "supply_id", "updated_at"]).execute();
    return Object.fromEntries([...bookings, ...priced, ...offers].map((row) => [row.id, row as Row]));
  });
}

/** The platform's supply rows, as the platform's owner reads them: the job never writes them. */
async function platformRows(): Promise<unknown[]> {
  return [
    await migrator.selectFrom("platform.supplier_connections").selectAll().orderBy("id").execute(),
    await migrator.selectFrom("platform.supply_sources").selectAll().orderBy("id").execute(),
    await migrator.selectFrom("platform.supply_source_ids").selectAll().orderBy("supply_id").execute(),
  ];
}

/** One run of the command through dist/cli.js's entry, with the variables of ota-backend.env. */
async function backfill(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["supply:backfill-ids", ...args], {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    env: { APP_ENV: "test", LOG_LEVEL: "error", DATABASE_URL: db.urlFor("ota") },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

const ids: Record<string, string> = {};
const supply = { velexis: "", own: "" };
let platformBefore: unknown[];
let alphaBefore: Record<string, Row>;
let betaFirst: Awaited<ReturnType<typeof backfill>>;
let alphaAfterBeta: Record<string, Row>;
let all: Awaited<ReturnType<typeof backfill>>;
let again: Awaited<ReturnType<typeof backfill>>;
let after: { alpha: Record<string, Row>; beta: Record<string, Row> };
let afterAgain: { alpha: Record<string, Row>; beta: Record<string, Row> };

beforeAll(async () => {
  db = await createTestDatabase();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-backfill",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });

  // The platform: the Velexis test account and its source; alpha on it; beta on it, then on its own credentials.
  const alphaId = await insertTenant("alpha");
  const betaId = await insertTenant("beta");
  const account = await insertAmadeusAccountRow(migrator, {
    id: newId("ama"),
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: "velexis-test-client",
    client_secret_ciphertext: randomBytes(32),
    encryption_key_id: "kek_test",
    status: "active",
  });
  const [alphaOffice, velexisOffice, ownOffice] = [officeId(), officeId(), officeId()];
  ids["alphaOffice"] = alphaOffice;
  ids["velexisOffice"] = velexisOffice;
  ids["ownOffice"] = ownOffice;
  await insertOffice(account.id, alphaOffice, alphaId, "assigned");
  await insertOffice(account.id, velexisOffice, betaId, "assigned");
  const connection = (tenantId: string, office: string) => ({
    id: newId("sc"),
    tenant_id: tenantId,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: account.id,
    office_ids: [office],
    default_office_id: office,
    queuing_office_id: office,
    owner_office_id: office,
    status: "active",
  });
  const alphaConnection = connection(alphaId, alphaOffice);
  const betaConnection = connection(betaId, velexisOffice);
  await insertSupplierConnectionRow(migrator, alphaConnection);
  await insertSupplierConnectionRow(migrator, betaConnection);
  const velexisSource = await connectionSourceOf(alphaConnection.id);
  supply.velexis = await currentSupplyIdOf(velexisSource);
  // An id of the Velexis source before a rotation (no builder writes a retired id: inline).
  await migrator
    .insertInto("platform.supply_source_ids")
    .values({
      supply_id: RETIRED_SUPPLY_ID,
      supply_source_id: velexisSource ?? "",
      issued_at: new Date(Date.now() - 20 * 24 * 60 * 60_000),
      retired_at: new Date(Date.now() - 10 * 24 * 60 * 60_000),
    })
    .execute();
  const switched = await switchSupplierConnection(migrator, {
    connectionId: betaConnection.id,
    to: "tenant",
    credentials: {
      base_url: "https://test.travel.api.amadeus.com",
      client_id: "beta-own-client",
      client_secret_ciphertext: randomBytes(32),
      encryption_key_id: "kek_test",
    },
    set: {
      office_ids: [ownOffice],
      default_office_id: ownOffice,
      queuing_office_id: ownOffice,
      owner_office_id: ownOffice,
    },
  });
  if (switched === undefined) {
    throw new Error("beta's connection was not switched");
  }
  await migrator
    .updateTable("platform.amadeus_offices")
    .set({ status: "releasing", release_requested_at: new Date() })
    .where("office_id", "=", velexisOffice)
    .execute();
  supply.own = await currentSupplyIdOf(await connectionSourceOf(betaConnection.id));

  // alpha, on Velexis supply only: a booking with its order and its pricing; an offer a writer already gave a supply
  // id; a booking of a supplier the tenant has no source of.
  const alphaPricing = await insertPricing("tenant_alpha");
  ids["alphaOffer"] = alphaPricing.offerId;
  ids["alphaPriced"] = alphaPricing.pricedOfferId ?? "";
  ids["alphaBooking"] = await insertBooking("tenant_alpha", {
    office: alphaOffice,
    pricedOfferId: alphaPricing.pricedOfferId,
    amadeusOrderId: `eJzT${randomBytes(8).toString("hex")}`,
  });
  ids["alphaStored"] = (
    await insertPricing("tenant_alpha", { offerSupplyId: RETIRED_SUPPLY_ID, priced: false })
  ).offerId;
  ids["alphaFake"] = await insertBooking("tenant_alpha", { office: null, supplier: "fake" });

  // beta, which has had two sources: a booking of its Velexis office from a child priced offer (the price with
  // extras); a booking of its own office whose order reference a writer already set; a pricing that led to no
  // booking; a booking of an office of neither source.
  const velexisPricing = await insertPricing("tenant_beta", { child: true });
  ids["velexisOffer"] = velexisPricing.offerId;
  ids["velexisPriced"] = velexisPricing.pricedOfferId ?? "";
  ids["velexisChild"] = velexisPricing.childId ?? "";
  ids["velexisBooking"] = await insertBooking("tenant_beta", {
    office: velexisOffice,
    pricedOfferId: velexisPricing.childId,
    amadeusOrderId: `eJzT${randomBytes(8).toString("hex")}`,
  });
  // A second booking of the Velexis office, without a priced offer (an import): three references to copy in batches of 2.
  ids["velexisSecond"] = await insertBooking("tenant_beta", {
    office: velexisOffice,
    amadeusOrderId: `eJzT${randomBytes(8).toString("hex")}`,
  });
  const ownPricing = await insertPricing("tenant_beta");
  ids["ownOffer"] = ownPricing.offerId;
  ids["ownPriced"] = ownPricing.pricedOfferId ?? "";
  const ownOrder = `eJzT${randomBytes(8).toString("hex")}`;
  ids["ownOrder"] = ownOrder;
  ids["ownBooking"] = await insertBooking("tenant_beta", {
    office: ownOffice,
    pricedOfferId: ownPricing.pricedOfferId,
    amadeusOrderId: ownOrder,
    supplierOrderRef: ownOrder,
  });
  const lone = await insertPricing("tenant_beta");
  ids["loneOffer"] = lone.offerId;
  ids["lonePriced"] = lone.pricedOfferId ?? "";
  ids["strayBooking"] = await insertBooking("tenant_beta", {
    office: "LON1A0001",
    amadeusOrderId: `eJzT${randomBytes(8).toString("hex")}`,
  });

  platformBefore = await platformRows();
  alphaBefore = await rowsOf("tenant_alpha");
  betaFirst = await backfill("--tenant", "beta", "--batch-size", "2");
  alphaAfterBeta = await rowsOf("tenant_alpha");
  all = await backfill("--all", "--batch-size", "2");
  after = { alpha: await rowsOf("tenant_alpha"), beta: await rowsOf("tenant_beta") };
  again = await backfill("--all", "--batch-size", "2");
  afterAgain = { alpha: await rowsOf("tenant_alpha"), beta: await rowsOf("tenant_beta") };
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

/** The supply id of the row `name` after the run `rows`. */
const supplyIdOf = (rows: Record<string, Row>, name: string): unknown => rows[ids[name] ?? ""]?.["supply_id"];

describe("supply:backfill-ids (OBE-147)", () => {
  it("[OBE-147 AC1] gives every row of a tenant on one source that source's supply id, and copies the order reference", () => {
    expect(all.code).toBe(0);
    for (const name of ["alphaBooking", "alphaPriced", "alphaOffer"]) {
      expect(supplyIdOf(after.alpha, name), name).toBe(supply.velexis);
    }
    const booking = after.alpha[ids["alphaBooking"] ?? ""];
    expect(booking?.["supplier_order_ref"]).toBe(booking?.["amadeus_order_id"]);
    // A supply id a writer stored is never rewritten, a retired one included; the job writes the current id only.
    expect(supplyIdOf(after.alpha, "alphaStored")).toBe(RETIRED_SUPPLY_ID);
    expect(supply.velexis).not.toBe(RETIRED_SUPPLY_ID);
  });

  it("[OBE-147 AC1] lets the booking's office decide for a tenant that has had a Velexis source and an own source", () => {
    expect(betaFirst.code).toBe(0);
    // The Velexis office's booking, its child priced offer, the base priced offer and the offer: the Velexis source.
    for (const name of ["velexisBooking", "velexisSecond", "velexisChild", "velexisPriced", "velexisOffer"]) {
      expect(supplyIdOf(after.beta, name), name).toBe(supply.velexis);
    }
    // The own office's booking, its priced offer and its offer: the own source.
    for (const name of ["ownBooking", "ownPriced", "ownOffer"]) {
      expect(supplyIdOf(after.beta, name), name).toBe(supply.own);
    }
    expect(supply.own).not.toBe(supply.velexis);
    for (const name of ["velexisBooking", "velexisSecond", "strayBooking"]) {
      const booking = after.beta[ids[name] ?? ""];
      expect(booking?.["supplier_order_ref"], name).toBe(booking?.["amadeus_order_id"]);
    }
    expect(after.beta[ids["ownBooking"] ?? ""]?.["supplier_order_ref"]).toBe(ids["ownOrder"]);
  });

  it("[OBE-147 AC2] keeps NULL on a row it cannot map and lists it with its reason; never a guessed id", () => {
    expect(supplyIdOf(after.alpha, "alphaFake")).toBeNull();
    for (const name of ["strayBooking", "lonePriced", "loneOffer"]) {
      expect(supplyIdOf(after.beta, name), name).toBeNull();
    }
    for (const line of [
      `supply:backfill-ids: unmapped: tenant alpha, bookings, ${ids["alphaFake"]}, no_source.`,
      `supply:backfill-ids: unmapped: tenant beta, bookings, ${ids["strayBooking"]}, several_sources.`,
      `supply:backfill-ids: unmapped: tenant beta, priced_offers, ${ids["lonePriced"]}, several_sources.`,
      `supply:backfill-ids: unmapped: tenant beta, flight_offers, ${ids["loneOffer"]}, several_sources.`,
    ]) {
      expect(all.stdout).toContain(line);
    }
    expect(all.stdout).toContain(
      "supply:backfill-ids: 2 of 2 tenant schema(s) done; 4 row(s) left unmapped.\n",
    );
  });

  it("[OBE-147 AC2] reports per tenant the bookings copied into supplier_order_ref and those left without it", () => {
    // beta's first run: the two Velexis bookings and the stray one copied, the own booking's reference already set.
    expect(betaFirst.stdout).toContain(
      "supply:backfill-ids: tenant_beta: bookings 3 set of 4 read without one (1 unmapped); priced_offers 3 set of 4 " +
        "read without one (1 unmapped); flight_offers 2 set of 3 read without one (1 unmapped); supplier_order_ref 3 " +
        "copied (0 left with amadeus_order_id and without it).\n",
    );
    expect(all.stdout).toContain(
      "supply:backfill-ids: tenant_alpha: bookings 1 set of 2 read without one (1 unmapped); priced_offers 1 set of 1 " +
        "read without one (0 unmapped); flight_offers 1 set of 1 read without one (0 unmapped); supplier_order_ref 1 " +
        "copied (0 left with amadeus_order_id and without it).\n",
    );
    // The report holds counts and row ids: never a traveller's name, an e-mail, an order id or a supply id.
    for (const output of [betaFirst.stdout, all.stdout, again.stdout, all.stderr]) {
      expect(output).not.toContain(LEAD);
      expect(output).not.toContain("@example.com");
      expect(output).not.toContain("eJzT");
      expect(output).not.toContain("sup_");
    }
  });

  it("[OBE-147 AC1] changes nothing when it runs again, and --tenant leaves the other tenants alone", () => {
    expect(again.code).toBe(0);
    expect(afterAgain).toEqual(after);
    expect(again.stdout).toContain(
      "supply:backfill-ids: tenant_beta: bookings 0 set of 1 read without one (1 unmapped); priced_offers 0 set of 1 " +
        "read without one (1 unmapped); flight_offers 0 set of 1 read without one (1 unmapped); supplier_order_ref 0 " +
        "copied (0 left with amadeus_order_id and without it).\n",
    );
    // beta's run wrote nothing of alpha's.
    expect(alphaAfterBeta).toEqual(alphaBefore);
    // No other column of a row changed: a booking keeps its version and its updated_at.
    for (const name of ["alphaBooking", "velexisBooking", "velexisSecond", "ownBooking"]) {
      const before = (name === "alphaBooking" ? alphaBefore : {})[ids[name] ?? ""];
      const row = (name === "alphaBooking" ? after.alpha : after.beta)[ids[name] ?? ""];
      expect(row?.["version"], name).toBe(3);
      if (before !== undefined) {
        expect(row?.["updated_at"], name).toEqual(before["updated_at"]);
      }
    }
  });

  it("[OBE-147 AC3] reads the supply ids back where the writers that follow these rows take theirs", async () => {
    // The price, the price with extras and the upsell take the stored offers' supply id (OffersRepository), the claim
    // the priced offer's (BookingsRepository.pricedOfferSource): a filled row now gives the next row its supply id.
    const offers = new OffersRepository();
    const bookings = new BookingsRepository();
    const read = await inTenant("tenant_alpha", async (trx) => ({
      offers: await offers.offersByIds(trx, [ids["alphaOffer"] ?? "", ids["alphaStored"] ?? ""]),
      priced: await bookings.pricedOfferSource(trx, ids["alphaPriced"] ?? ""),
    }));
    expect(Object.fromEntries(read.offers.map((row) => [row.id, row.supplyId]))).toEqual({
      [ids["alphaOffer"] ?? ""]: supply.velexis,
      [ids["alphaStored"] ?? ""]: RETIRED_SUPPLY_ID,
    });
    expect(read.priced).toEqual({ supplier: "amadeus", supplyId: supply.velexis });
    // A priced offer the job could not map gives none: nothing is guessed.
    expect(
      await inTenant("tenant_beta", (trx) => bookings.pricedOfferSource(trx, ids["lonePriced"] ?? "")),
    ).toEqual({ supplier: "amadeus", supplyId: null });
  });

  it("[OBE-147 AC3] writes no platform table, and refuses an unknown tenant", async () => {
    expect(await platformRows()).toEqual(platformBefore);
    const unknown = await backfill("--tenant", "gamma");
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toBe("supply:backfill-ids: no tenant has the key gamma; nothing was written.\n");
  });
});
