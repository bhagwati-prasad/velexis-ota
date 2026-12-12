// OBE-152 (multi-supplier plan §4.3, §4.7 and §4.8, plan key OS-07; ADR-0030 items 6, 17 and 18, Annex A rules 1.1,
// 1.3 and 3.2): the console answers of a source Velexis supplies. A tenant on a Velexis Amadeus source (X-075's
// helpers, the lead's ruling S18) searches, lists the results, opens an offer, upsells it and prices it in console
// scope, and has a booking of that source; staff list the bookings, open the booking with its events and fare rules,
// and ask for its verbatim order. No console answer holds an `amadeus` member that is not `null`, `diagnostics`, a
// supplier warning, an office id, an order id, a call-log id or the actor name "Amadeus"; `netPrice` equals the stored
// cost price (the row's net total: until OBE-192 the price Velexis sets equals the supplier's net), and
// console.bookings.retrieve answers `409 BOOKING_NOT_MODIFIABLE` with `not_supported` and calls no supplier. The one
// `amadeus` member kept was the mapping the contract requires on today's extras options (`AncillaryOption`), until
// OBE-185 (the lead's ruling S16). 2026-12-12 (OBE-185): such a source's lists are empty and its options are in `extras`
// (`ExtraOption`, no mapping, `netPrice` in console scope), so no `amadeus` member is kept (ruling T: the expectation of
// today's lists changed). Then the same flows on the tenant's own connection (X-055) are the positive control:
// an own source answers as before, with the verbatim members, the diagnostics, the order id, the offices, the call log,
// the actor "Amadeus", and a retrieve that reaches the supplier.
// Every answer matches the OTA document. The stub's search and upsell answer no warning, so a supplier's warning is
// written into the stored search and upsell and both are read again (OBE-152's review). The booking rows (the order's
// ids and offices, a queue placement, the supplier's event and its call) are written inline into the tenant's schema
// with the priced offer's source, as the orchestrator's claim writes them (OBE-147), as
// customer-scope-velexis.int.test.ts does. The record locators and the
// offer ids of the console's booking are not asserted: OBE-154's console files and OBE-217's neutral offer id in
// console scope are the owner's open question. Proposed (lead), made after the owner's go for wave 83 and named in the
// wave's report, where the owner may change it: this file's scenarios, its inline rows and its JSON walk.
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes, randomUUID } from "node:crypto";
import type { OtaOperationId } from "@velexis/api-types/operations";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, stubScenario, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { ConnectionResolver } from "../../../src/supply/adapters/amadeus/connection-resolver";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { setAmadeusConnection, type AmadeusConnectionWriter } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const OFFICE = "NCE1A0152";
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});
/** Fare rules as Amadeus answers them for one offer: a refund with a penalty (synthetic). */
const FARE_RULES = Object.freeze({
  currency: "EUR",
  rules: [{ category: "REFUND", maxPenaltyAmount: "40.00", isChargeable: true }],
});
/** The supplier's warning of the stub's `price-changed` pricing answer. */
const PRICE_WARNING = "PRICE DISCREPANCY";
/** A supplier's warning written into a stored search and upsell: the stub's search and upsell answer none (synthetic). */
const STORED_WARNING = Object.freeze({
  code: 10152,
  title: "STORED SUPPLIER NOTICE",
  detail: "Made up for the test.",
});

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let accountId: string;
let tenantId: string;
let consoleKey: string;
let ownCredentials: { readonly clientId: string; readonly clientSecret: string };

/** Inserts the Velexis test Amadeus account with `secret` encrypted as the platform encrypts it. */
async function insertAccount(clientId: string, secret: string): Promise<string> {
  const id = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${id}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  return id;
}

/** Issues a secret test key of the tenant as the platform does. */
async function issueKey(scopes: readonly string[]): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      scopes: [...scopes],
    })
    .execute();
  return key;
}

/**
 * Runs `run` with the tenant on its own Amadeus credentials (X-055), then puts the Velexis connection back, each switch
 * waited for until the API serves it.
 */
async function onOwnConnection<T>(run: () => Promise<T>): Promise<T> {
  const writer: AmadeusConnectionWriter = { migrator, publisher: redis.client, keys };
  const resolver = api.app.get(ConnectionResolver, { strict: false });
  const serves = (source: "velexis" | "tenant") =>
    vi.waitFor(
      async () => {
        expect((await resolver.resolve(tenantId, "test")).credentialSource).toBe(source);
      },
      { timeout: 5000, interval: 20 },
    );
  await setAmadeusConnection(writer, {
    tenantId,
    source: "tenant",
    officeIds: [OFFICE],
    own: { baseUrl: stub.url, ...ownCredentials },
  });
  await serves("tenant");
  try {
    return await run();
  } finally {
    await setAmadeusConnection(writer, {
      tenantId,
      source: "velexis",
      amadeusAccountId: accountId,
      officeIds: [OFFICE],
    });
    await serves("velexis");
  }
}

const consoleHeaders = () => ({
  "X-Api-Key": consoleKey,
  "X-Velexis-Scope": "console",
  "Idempotency-Key": randomUUID(),
});

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The JSON pointers of every member named `name` that is neither `null` nor empty. OBE-185: the extras options'
 * `amadeus` mapping, which this walk left out until OBE-185, is no longer answered for a source Velexis supplies.
 */
function membersNamed(name: string, value: unknown, pointer = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => membersNamed(name, item, `${pointer}/${index}`));
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, member]) => {
    const at = `${pointer}/${key}`;
    const empty = member === null || member === undefined || (Array.isArray(member) && member.length === 0);
    if (key === name && !empty) {
      return [at];
    }
    return membersNamed(name, member, at);
  });
}

/** What no console answer of a Velexis source holds: its supplier's payload, warnings, call details and name. */
function supplierDetailsOf(body: unknown): Record<string, string[]> {
  return {
    amadeus: membersNamed("amadeus", body),
    diagnostics: membersNamed("diagnostics", body),
    warnings: membersNamed("warnings", body),
    recentSupplierRequests: membersNamed("recentSupplierRequests", body),
    supplierRequestId: membersNamed("supplierRequestId", body),
    lastSupplierRequestId: membersNamed("lastSupplierRequestId", body),
    amadeusOrderId: membersNamed("amadeusOrderId", body),
    queuingOfficeId: membersNamed("queuingOfficeId", body),
    ownerOfficeId: membersNamed("ownerOfficeId", body),
    automatedProcess: membersNamed("automatedProcess", body),
  };
}

const NO_SUPPLIER_DETAILS = Object.freeze({
  amadeus: [],
  diagnostics: [],
  warnings: [],
  recentSupplierRequests: [],
  supplierRequestId: [],
  lastSupplierRequestId: [],
  amadeusOrderId: [],
  queuingOfficeId: [],
  ownerOfficeId: [],
  automatedProcess: [],
});

/** One SIMPLE search in console scope, full view: the answer, its id and its first offer's id. */
async function consoleSearch() {
  const res = await request(api.server)
    .post("/v1/flight-searches")
    .set(consoleHeaders())
    .send({ ...SIMPLE, resultOptions: { view: "full", limit: 3 } });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  expectResponseToMatch("createFlightSearch", res);
  const offers = res.body.offers as { id: string }[];
  expect(offers.length).toBeGreaterThan(0);
  return { res, searchId: res.body.id as string, offerId: offers[0]?.id ?? "" };
}

/** Prices `offerId` in console scope with the stub's `price-changed` scenario: the supplier answers a warning. */
async function consolePrice(offerId: string) {
  const res = await request(api.server)
    .post("/v1/priced-offers")
    .set({ ...consoleHeaders(), ...stubScenario("price-changed") })
    .send({ offerIds: [offerId] });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  expectResponseToMatch("priceFlightOffers", res);
  return res;
}

/**
 * Stores `STORED_WARNING` as the supplier's warning of a search and of its upsell, then reads both again in console
 * scope: the search, and the upsell answered from its stored rows (`cached: true`).
 */
async function rereadWithStoredWarning(searchId: string, offerId: string, upsellId: string) {
  await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    const warnings = JSON.stringify([STORED_WARNING]);
    await trx.updateTable("flight_searches").set({ warnings }).where("id", "=", searchId).execute();
    await trx.updateTable("offer_upsells").set({ warnings }).where("id", "=", upsellId).execute();
  });
  const search = await request(api.server).get(`/v1/flight-searches/${searchId}`).set(consoleHeaders());
  expect(search.status, JSON.stringify(search.body).slice(0, 300)).toBe(200);
  expectResponseToMatch("getFlightSearch", search);
  const upsell = await request(api.server)
    .post(`/v1/flight-offers/${offerId}/upsells`)
    .set(consoleHeaders())
    .send({});
  expect(upsell.status, JSON.stringify(upsell.body).slice(0, 300)).toBeLessThan(300);
  expectResponseToMatch("upsellFlightOffer", upsell);
  expect(upsell.body).toMatchObject({ id: upsellId, cached: true });
  return { search, upsell };
}

/** The ids of a booking's supplier details, written inline (see the file header). */
interface BookingOf {
  readonly id: string;
  readonly orderId: string;
  readonly callId: string;
}

/**
 * A booking of the priced offer's source, as the claim writes it (OBE-147): its order id and offices, a queue placement,
 * the order snapshot (the stored offer, read by its supplier's reader), stored fare rules, one issued ticket, the
 * supplier's read of the order in the call log and the supplier's event that names it.
 */
async function bookingOf(pricedOfferId: string, offerId: string): Promise<BookingOf> {
  const id = newId("bkg");
  const orderId = `eJzT${randomBytes(6).toString("hex")}`;
  const callId = newId("sreq");
  await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    const source = await trx
      .selectFrom("priced_offers")
      .select(["supplier", "supply_id"])
      .where("id", "=", pricedOfferId)
      .executeTakeFirstOrThrow();
    const offer = await trx
      .selectFrom("flight_offers")
      .select(["payload", "amadeus_offer_id"])
      .where("id", "=", offerId)
      .executeTakeFirstOrThrow();
    const flightOfferId = offer.amadeus_offer_id ?? "1";
    await trx
      .insertInto("bookings")
      .values({
        id,
        reference: newBookingReference(),
        environment: "test",
        status: "ticketed",
        ticketing_status: "issued",
        supplier: source.supplier,
        supply_id: source.supply_id,
        amadeus_order_id: orderId,
        supplier_order_ref: orderId,
        queuing_office_id: OFFICE,
        owner_office_id: OFFICE,
        automated_process: JSON.stringify([
          { code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: OFFICE },
        ]),
        record_locator: randomBytes(3).toString("hex").toUpperCase(),
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        origin_iata: "MAD",
        destination_iata: "ORY",
        currency: "EUR",
        net_amount: "98.47",
        total_amount: "110.47",
        markup_amount: "12.00",
        first_departure_at: new Date("2027-01-15T07:15:00Z"),
        last_arrival_at: new Date("2027-01-15T09:20:00Z"),
        order_snapshot: JSON.stringify({
          type: "flight-order",
          id: orderId,
          queuingOfficeId: OFFICE,
          ownerOfficeId: OFFICE,
          flightOffers: [offer.payload],
        }),
        order_included: JSON.stringify({
          fareRules: {
            loadedAt: new Date().toISOString(),
            types: ["refunds"],
            offers: [{ flightOfferId, fareRules: FARE_RULES }],
          },
        }),
      })
      .execute();
    await trx
      .insertInto("booking_tickets")
      .values({
        id: newId("tkt"),
        booking_id: id,
        document_type: "ETICKET",
        document_number: `075${randomBytes(5).toString("hex").slice(0, 10).replace(/[a-f]/g, "1")}`,
        status: "ISSUED",
        amadeus_traveler_id: "1",
        issued_at: new Date(),
      })
      .execute();
    await trx
      .insertInto("supplier_requests")
      .values({
        id: callId,
        environment: "test",
        operation: "bookings.sync",
        amadeus_api: "FlightOrderManagement",
        amadeus_operation_id: "getFlightOrder",
        http_method: "GET",
        path: `/v1/booking/flight-orders/${orderId}`,
        office_id: OFFICE,
        outcome: "success",
        http_status: 200,
        booking_id: id,
      })
      .execute();
    await trx
      .insertInto("booking_events")
      .values({
        id: newId("evt"),
        booking_id: id,
        type: "booking.synced",
        actor_type: "supplier",
        actor_id: null,
        summary: "The order was read again.",
        data: JSON.stringify({}),
        visible_to_customer: false,
        supplier_request_id: callId,
      })
      .execute();
  });
  return { id, orderId, callId };
}

/** The console answers of a booking: the list (the booking's row), the booking with its fare rules, and its retrieve. */
async function consoleBookingAnswers(booking: BookingOf) {
  const list = await request(api.server).get("/v1/console/bookings?limit=50").set(consoleHeaders());
  expect(list.status, JSON.stringify(list.body).slice(0, 300)).toBe(200);
  expectResponseToMatch("consoleListBookings", list);
  const row = (list.body.data as Json[]).find((entry) => entry["id"] === booking.id);
  expect(row).toBeDefined();
  const opened = await request(api.server)
    .get(`/v1/console/bookings/${booking.id}?fareRules=refunds`)
    .set(consoleHeaders());
  expect(opened.status, JSON.stringify(opened.body).slice(0, 300)).toBe(200);
  expectResponseToMatch("consoleGetBooking", opened);
  stub.clearRequests();
  const retrieved = await request(api.server)
    .get(`/v1/console/bookings/${booking.id}/amadeus-order?updateSnapshot=false`)
    .set(consoleHeaders());
  expectResponseToMatch("consoleRetrieveFlightOrder", retrieved);
  const orderReads = stub.requests().filter((entry) => entry.operation === "getFlightOrder");
  return { list, row: row ?? {}, opened, retrieved, orderReads };
}

/** The stored net total of a flight offer and of a priced offer: the OTA's cost price until OBE-192. */
async function storedNetOf(offerId: string, pricedOfferId: string) {
  return await tenantTx(tenantDb, "tenant_alpha", async (trx) => ({
    offer: (
      await trx
        .selectFrom("flight_offers")
        .select("net_total")
        .where("id", "=", offerId)
        .executeTakeFirstOrThrow()
    ).net_total,
    priced: (
      await trx
        .selectFrom("priced_offers")
        .select("net_total")
        .where("id", "=", pricedOfferId)
        .executeTakeFirstOrThrow()
    ).net_total,
  }));
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const clientSecret = randomBytes(24).toString("base64url");
  ownCredentials = { clientId, clientSecret };
  accountId = await insertAccount(clientId, clientSecret);
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: [OFFICE],
    default_office_id: OFFICE,
    queuing_office_id: OFFICE,
    owner_office_id: OFFICE,
    status: "active",
  });
  consoleKey = await issueKey(["console:automation", "bookings:read"]);
  await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret } });
  api = await createTestApp({ database: db, redis, env: { AMADEUS_BASE_URL_TEST: stub.url } });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  await redis.client.flushdb();
  stub.clearRequests();
});

describe("a source Velexis supplies: the console's shopping answers [OBE-152]", () => {
  it("[OBE-152 AC1] the search, its results, an offer and its upsell hold no verbatim offer, diagnostics or supplier warning", async () => {
    const { res, searchId, offerId } = await consoleSearch();
    const answers = {
      createFlightSearch: res,
      getFlightSearch: await request(api.server).get(`/v1/flight-searches/${searchId}`).set(consoleHeaders()),
      listFlightSearchResults: await request(api.server)
        .get(`/v1/flight-searches/${searchId}/offers?view=full`)
        .set(consoleHeaders()),
      getFlightOffer: await request(api.server).get(`/v1/flight-offers/${offerId}`).set(consoleHeaders()),
      upsellFlightOffer: await request(api.server)
        .post(`/v1/flight-offers/${offerId}/upsells`)
        .set(consoleHeaders())
        .send({}),
    };
    for (const [operationId, answer] of Object.entries(answers)) {
      expect(answer.status, `${operationId} ${JSON.stringify(answer.body).slice(0, 300)}`).toBeLessThan(300);
      expectResponseToMatch(operationId as OtaOperationId, answer);
      expect([operationId, supplierDetailsOf(answer.body)]).toEqual([operationId, NO_SUPPLIER_DETAILS]);
    }
    // The full view's traveller pricings stay, and so does the echo's required mirror of the mode.
    expect(answers.getFlightOffer.body.travelerPricings.length).toBeGreaterThan(0);
    expect(res.body.criteria).toMatchObject({ amadeusOperationId: "getFlightOffers", amadeusQuery: null });
    // The stub's search and upsell answer no warning: one stored as the supplier's is not answered either.
    const again = await rereadWithStoredWarning(
      searchId,
      offerId,
      answers.upsellFlightOffer.body.id as string,
    );
    expect([again.search.body.warnings, again.upsell.body.warnings]).toEqual([[], []]);
  });

  it("[OBE-152 AC2] netPrice of an offer and of a priced offer equals the stored cost price", async () => {
    const { offerId } = await consoleSearch();
    const priced = await consolePrice(offerId);
    const stored = await storedNetOf(offerId, priced.body.id as string);
    const offer = await request(api.server).get(`/v1/flight-offers/${offerId}`).set(consoleHeaders());
    expectResponseToMatch("getFlightOffer", offer);

    expect(offer.body.netPrice).toEqual({ amount: stored.offer, currency: "EUR" });
    expect(priced.body.netPrice).toEqual({ amount: stored.priced, currency: "EUR" });
    expect(priced.body.markup).toMatchObject({ amount: { currency: "EUR" } });
  });

  it("[OBE-152 AC1] the priced offer, its catalogue and its fare rules hold no verbatim answer and no supplier warning; the options keep their netPrice in extras, without a mapping [OBE-185 AC1]", async () => {
    const { offerId } = await consoleSearch();
    const priced = await consolePrice(offerId);
    expect(priced.body.priceChange).toMatchObject({ changed: true });
    const pricedOfferId = priced.body.id as string;
    // OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags: "For a Velexis source this list is empty,
    // `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral list `extras` of the same
    // object."): the options are in `extras` with their netPrice and without a mapping, where they were options of
    // `checkedBags` with their netPrice and their required mapping.
    const catalogue = priced.body.ancillaryCatalogue as Json | null;
    expect(catalogue?.["checkedBags"]).toEqual([]);
    const options = (catalogue?.["extras"] ?? []) as Json[];
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((option) => !("amadeus" in option) && isRecord(option["netPrice"]))).toBe(true);
    const answers = {
      priceFlightOffers: priced,
      getPricedOffer: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}`)
        .set(consoleHeaders()),
      getPricedOfferAncillaries: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}/ancillaries`)
        .set(consoleHeaders()),
      getPricedOfferFareRules: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}/fare-rules`)
        .set(consoleHeaders()),
    };
    for (const [operationId, answer] of Object.entries(answers)) {
      expect(answer.status, `${operationId} ${JSON.stringify(answer.body).slice(0, 300)}`).toBeLessThan(300);
      expectResponseToMatch(operationId as OtaOperationId, answer);
      expect([operationId, supplierDetailsOf(answer.body)]).toEqual([operationId, NO_SUPPLIER_DETAILS]);
      expect(JSON.stringify(answer.body)).not.toContain(PRICE_WARNING);
    }
  });
});

describe("a source Velexis supplies: the console's booking answers [OBE-152]", () => {
  it("[OBE-152 AC1] the list and the booking hold no order, office, call-log id, verbatim order or the actor name Amadeus", async () => {
    const { offerId } = await consoleSearch();
    const priced = await consolePrice(offerId);
    const booking = await bookingOf(priced.body.id as string, offerId);

    const { list, row, opened } = await consoleBookingAnswers(booking);

    expect(row).toMatchObject({ amadeusOrderId: null, net: { amount: "98.47", currency: "EUR" } });
    expect(supplierDetailsOf(row)).toEqual(NO_SUPPLIER_DETAILS);
    expect(supplierDetailsOf(opened.body)).toEqual(NO_SUPPLIER_DETAILS);
    expect(opened.body).toMatchObject({
      amadeus: null,
      amadeusOrderId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      automatedProcess: [],
      recentSupplierRequests: [],
      supplierSync: { lastSupplierRequestId: null },
      pricing: { net: { amount: "98.47", currency: "EUR" } },
      consoleActions: { canRetrieve: false, reasons: { canRetrieve: "not_supported" } },
    });
    expect(opened.body.fareRules.rules.length).toBeGreaterThan(0);
    expect(opened.body.fareRules).not.toHaveProperty("amadeus");
    const events = opened.body.events as { actor: Json; supplierRequestId: unknown }[];
    expect(events).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({ type: "supplier", name: "Supplier" }),
        supplierRequestId: null,
      }),
    ]);
    for (const answer of [list.body, opened.body]) {
      const text = JSON.stringify(answer);
      for (const word of [OFFICE, booking.orderId, booking.callId, '"Amadeus"']) {
        expect([word, text.includes(word)]).toEqual([word, false]);
      }
    }
  });

  it("[OBE-152 AC2] console.bookings.retrieve answers 409 BOOKING_NOT_MODIFIABLE with not_supported, calling no supplier", async () => {
    const { offerId } = await consoleSearch();
    const priced = await consolePrice(offerId);
    const booking = await bookingOf(priced.body.id as string, offerId);

    const { retrieved, orderReads } = await consoleBookingAnswers(booking);

    expect(retrieved.status).toBe(409);
    expect(retrieved.body).toMatchObject({
      error: { code: "BOOKING_NOT_MODIFIABLE", details: { reason: "not_supported" } },
    });
    expect(JSON.stringify(retrieved.body)).not.toMatch(/amadeus/i);
    expect(orderReads).toEqual([]);
    const calls = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx.selectFrom("supplier_requests").select("id").where("booking_id", "=", booking.id).execute(),
    );
    expect(calls.map((call) => call.id)).toEqual([booking.callId]);
  });
});

describe("an own source: the positive control [OBE-152 AC3]", () => {
  it("answers the console's shopping as before: the verbatim members, the diagnostics and the supplier's warnings", async () => {
    await onOwnConnection(async () => {
      const { res, searchId, offerId } = await consoleSearch();
      expect(membersNamed("amadeus", res.body)).toHaveLength((res.body.offers as unknown[]).length);
      expect(res.body.diagnostics).toMatchObject({ amadeusOperationId: "getFlightOffers" });
      const upsell = await request(api.server)
        .post(`/v1/flight-offers/${offerId}/upsells`)
        .set(consoleHeaders())
        .send({});
      expect(upsell.status, JSON.stringify(upsell.body).slice(0, 300)).toBeLessThan(300);
      const again = await rereadWithStoredWarning(searchId, offerId, upsell.body.id as string);
      expect([again.search.body.warnings, again.upsell.body.warnings]).toEqual([
        [STORED_WARNING],
        [STORED_WARNING],
      ]);
      const priced = await consolePrice(offerId);
      expect(priced.body.amadeus).toMatchObject({ data: { type: "flight-offers-pricing" } });
      expect(priced.body.warnings).toEqual([expect.objectContaining({ title: PRICE_WARNING })]);
      const stored = await storedNetOf(offerId, priced.body.id as string);
      expect(priced.body.netPrice).toEqual({ amount: stored.priced, currency: "EUR" });
    });
  });

  it("answers the console's booking as before: the order, the offices, the call log, Amadeus, and a retrieve that reaches the supplier", async () => {
    await onOwnConnection(async () => {
      const { offerId } = await consoleSearch();
      const priced = await consolePrice(offerId);
      const booking = await bookingOf(priced.body.id as string, offerId);

      const { row, opened, retrieved, orderReads } = await consoleBookingAnswers(booking);

      expect(row).toMatchObject({ amadeusOrderId: booking.orderId });
      expect(opened.body).toMatchObject({
        amadeus: { flightOrderId: booking.orderId },
        amadeusOrderId: booking.orderId,
        queuingOfficeId: OFFICE,
        ownerOfficeId: OFFICE,
        automatedProcess: [expect.objectContaining({ officeId: OFFICE })],
        recentSupplierRequests: [expect.objectContaining({ id: booking.callId, officeId: OFFICE })],
        supplierSync: { lastSupplierRequestId: booking.callId },
        consoleActions: { canRetrieve: true },
      });
      expect(opened.body.fareRules.amadeus).toHaveLength(1);
      expect(opened.body.events).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ type: "supplier", name: "Amadeus" }),
          supplierRequestId: booking.callId,
        }),
      ]);
      // The retrieve reaches the supplier, which does not know this inline order (404 with the supplier's error).
      expect(retrieved.status).not.toBe(409);
      expect(orderReads).toHaveLength(1);
    });
  });
});
