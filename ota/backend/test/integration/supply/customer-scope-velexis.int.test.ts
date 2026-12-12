// OBE-150 (multi-supplier plan §4.7, plan key OS-05; ADR-0030 items 3, 6, 18 and 24): the customer answers of a source
// Velexis supplies. A tenant on a Velexis Amadeus source (X-075's helpers, the lead's ruling S18) searches, opens an
// offer, upsells it, prices it, opens a checkout of the priced offer and has a booking of that source with a ticket and
// stored fare rules. No customer answer of an offer, a priced offer, a booking, a ticket or the fare rules carries an
// `amadeus` member that is not `null`, or a supplier warning; the one exception was the `amadeus` mapping that the
// contract requires on today's extras options (`AncillaryOption`), until OBE-185 (the lead's ruling S16). 2026-12-12
// (OBE-185): such a source's lists are empty and its options are in `extras` (`ExtraOption`, no mapping), so the walk
// has no exception any more (ruling T: the expectation of today's lists changed). The criteria
// echo of the search is `null` in both scopes, and `amadeusOperationId` mirrors `mode`. The stub's `price-changed`
// scenario gives the pricing answer a supplier warning to leave out. Then the same flows on the tenant's own connection
// (X-055) are the walk's positive control: an own source answers as before, with the members and the warnings.
// A refreshed booking (bookings.get with `refresh=true`) answers the refresh's warnings through a spy on
// BookingSyncService.refresh, because the stub's order reads answer none: none for a Velexis source but Velexis's own
// (the order not found), all of them for an own source (added in review).
// Every answer matches the OTA document. The booking rows are written inline into the tenant's schema with the priced
// offer's source, as the orchestrator's claim writes them (OBE-147), as supply-id-surface.int.test.ts does: a full
// checkout is the subject of the checkout files. Proposed (lead), made after the owner's go for wave 80 and named in the
// wave's report, where the owner may change it: this file's scenarios, its inline rows and its JSON walk.
// 2026-12-03: accepted with the owner's go for wave 81.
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
import {
  BookingSyncService,
  ORDER_NOT_FOUND_WARNING,
  type RefreshOutcome,
} from "../../../src/bookings/booking-sync.service";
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

const OFFICE = "NCE1A0001";
const END_USER_IP = "198.51.100.10";
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});
const ADVANCED = Object.freeze({
  mode: "advanced",
  query: {
    originDestinations: [
      {
        id: "1",
        originLocationCode: "MAD",
        destinationLocationCode: "PAR",
        departureDateTimeRange: { date: "2027-01-15" },
      },
    ],
    travelers: [{ id: "1", travelerType: "ADULT" }],
    sources: ["GDS"],
  },
});
/** Fare rules as Amadeus answers them for one offer: a refund with a penalty (synthetic). */
const FARE_RULES = Object.freeze({
  currency: "EUR",
  rules: [{ category: "REFUND", maxPenaltyAmount: "40.00", isChargeable: true }],
});
/** The supplier's warning of the stub's `price-changed` pricing answer. */
const PRICE_WARNING = "PRICE DISCREPANCY";
/** A warning a refresh of the order answers (the stub's order reads answer none, so the refresh is a spy). */
const ORDER_WARNING = Object.freeze({ title: "ORDER UPDATED", detail: "The order was read again." });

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
let customerKey: string;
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
async function issueKey(scopes: readonly string[] = []): Promise<string> {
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
      ...(scopes.length === 0 ? {} : { scopes: [...scopes] }),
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

const customerHeaders = () => ({ "X-Api-Key": customerKey, "Idempotency-Key": randomUUID() });
const consoleHeaders = () => ({
  "X-Api-Key": consoleKey,
  "X-Velexis-Scope": "console",
  "Idempotency-Key": randomUUID(),
});

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The JSON pointers of every `amadeus` member that is not `null`. OBE-185: the extras options' required mapping, which
 * this walk left out until OBE-185, is no longer answered for a source Velexis supplies (its lists are empty).
 */
function amadeusMembers(value: unknown, pointer = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => amadeusMembers(item, `${pointer}/${index}`));
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, member]) => {
    const at = `${pointer}/${key}`;
    if (key === "amadeus" && member !== null && member !== undefined) {
      return [at];
    }
    return amadeusMembers(member, at);
  });
}

/** The JSON pointers of every `warnings` list that is not empty. */
function warningLists(value: unknown, pointer = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => warningLists(item, `${pointer}/${index}`));
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, member]) => {
    const at = `${pointer}/${key}`;
    if (key === "warnings" && Array.isArray(member) && member.length > 0) {
      return [at];
    }
    return warningLists(member, at);
  });
}

/**
 * bookings.get of `booking` with `refresh=true`, its guest token from a lookup, the refresh answering `outcome` (a spy on
 * BookingSyncService.refresh, restored after the call).
 */
async function refreshedBooking(booking: { id: string; reference: string }, outcome: RefreshOutcome) {
  const lookup = await request(api.server)
    .post("/v1/bookings/lookup")
    .set({ ...customerHeaders(), "X-Velexis-End-User-IP": END_USER_IP })
    .send({ bookingReference: booking.reference, lastName: "SAMPLE" });
  expect(lookup.status, JSON.stringify(lookup.body)).toBe(200);
  const refresh = vi
    .spyOn(api.app.get(BookingSyncService, { strict: false }), "refresh")
    .mockResolvedValue(outcome);
  try {
    const opened = await request(api.server)
      .get(`/v1/bookings/${booking.id}?refresh=true`)
      .set({
        "X-Api-Key": customerKey,
        "X-Velexis-End-User-IP": END_USER_IP,
        "X-Booking-Token": lookup.body.bookingToken as string,
      });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expectResponseToMatch("getBooking", opened);
    expect(refresh).toHaveBeenCalledOnce();
    return opened;
  } finally {
    refresh.mockRestore();
  }
}

/** One SIMPLE search in customer scope: its id and its first offer's id. */
async function searchOffer(): Promise<{ readonly searchId: string; readonly offerId: string }> {
  const res = await request(api.server)
    .post("/v1/flight-searches")
    .set(customerHeaders())
    .send({ ...SIMPLE, resultOptions: { view: "full", limit: 2 } });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  const offers = res.body.offers as { id: string }[];
  return { searchId: res.body.id as string, offerId: offers[0]?.id ?? "" };
}

/** Prices `offerId` in customer scope with the stub's `price-changed` scenario: the answer has a supplier warning. */
async function priceWithWarning(offerId: string) {
  return await request(api.server)
    .post("/v1/priced-offers")
    .set({ ...customerHeaders(), ...stubScenario("price-changed") })
    .send({ offerIds: [offerId] });
}

/**
 * A booking of the priced offer's source, as the claim writes it (OBE-147), with its order snapshot (the stored offer,
 * read by its supplier's reader), one issued ticket and stored fare rules; its reference for the guest lookup.
 */
async function bookingOf(pricedOfferId: string, offerId: string): Promise<{ id: string; reference: string }> {
  const id = newId("bkg");
  const reference = newBookingReference();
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
        reference,
        environment: "test",
        status: "ticketed",
        ticketing_status: "issued",
        supplier: source.supplier,
        supply_id: source.supply_id,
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
          id: `ORDER-${id.slice(-10)}`,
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
  });
  return { id, reference };
}

/** The customer answers of a booking: bookings.get (with its fare rules), its fare rules and its ticketing status. */
async function bookingAnswers(booking: { id: string; reference: string }) {
  const lookup = await request(api.server)
    .post("/v1/bookings/lookup")
    .set({ ...customerHeaders(), "X-Velexis-End-User-IP": END_USER_IP })
    .send({ bookingReference: booking.reference, lastName: "SAMPLE" });
  expect(lookup.status, JSON.stringify(lookup.body)).toBe(200);
  expectResponseToMatch("lookupBooking", lookup);
  const headers = {
    "X-Api-Key": customerKey,
    "X-Velexis-End-User-IP": END_USER_IP,
    "X-Booking-Token": lookup.body.bookingToken as string,
  };
  const opened = await request(api.server).get(`/v1/bookings/${booking.id}?fareRules=refunds`).set(headers);
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  expectResponseToMatch("getBooking", opened);
  const fareRules = await request(api.server)
    .get(`/v1/bookings/${booking.id}/fare-rules?types=refunds`)
    .set(headers);
  expect(fareRules.status, JSON.stringify(fareRules.body)).toBe(200);
  expectResponseToMatch("getBookingFareRules", fareRules);
  const ticketing = await request(api.server).get(`/v1/bookings/${booking.id}/ticketing`).set(headers);
  expect(ticketing.status, JSON.stringify(ticketing.body)).toBe(200);
  expectResponseToMatch("getBookingTicketingStatus", ticketing);
  return { lookup, opened, fareRules, ticketing };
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
  customerKey = await issueKey();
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
});

describe("a source Velexis supplies: the customer answers [OBE-150]", () => {
  it("[OBE-150 AC2] the criteria echo names no supplier request in both scopes, and mirrors the mode", async () => {
    for (const [body, operationId] of [
      [SIMPLE, "getFlightOffers"],
      [ADVANCED, "searchFlightOffers"],
    ] as const) {
      for (const headers of [customerHeaders(), consoleHeaders()]) {
        const res = await request(api.server).post("/v1/flight-searches").set(headers).send(body);
        expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
        expectResponseToMatch("createFlightSearch", res);
        expect(res.body.criteria).toMatchObject({
          mode: body.mode,
          amadeusOperationId: operationId,
          amadeusQuery: null,
          amadeusBody: null,
        });
        const read = await request(api.server)
          .get(`/v1/flight-searches/${res.body.id as string}`)
          .set(headers);
        expect(read.status).toBe(200);
        expectResponseToMatch("getFlightSearch", read);
        expect(read.body.criteria).toEqual(res.body.criteria);
      }
    }
  });

  it("[OBE-150 AC1] search, results, offer and upsell carry no amadeus member and no supplier warning", async () => {
    const created = await request(api.server)
      .post("/v1/flight-searches")
      .set(customerHeaders())
      .send({ ...SIMPLE, resultOptions: { view: "full", limit: 5 } });
    expect(created.status).toBe(201);
    expectResponseToMatch("createFlightSearch", created);
    const offers = created.body.offers as { id: string; travelerPricings?: unknown[] }[];
    expect(offers.length).toBeGreaterThan(0);
    // The full view, but no Amadeus offer.
    expect(offers.every((offer) => offer.travelerPricings !== undefined)).toBe(true);
    const searchId = created.body.id as string;
    const offerId = offers[0]?.id ?? "";
    const answers = {
      createFlightSearch: created,
      listFlightSearchResults: await request(api.server)
        .get(`/v1/flight-searches/${searchId}/offers?view=full`)
        .set(customerHeaders()),
      getFlightOffer: await request(api.server).get(`/v1/flight-offers/${offerId}`).set(customerHeaders()),
      upsellFlightOffer: await request(api.server)
        .post(`/v1/flight-offers/${offerId}/upsells`)
        .set(customerHeaders())
        .send({}),
    };
    for (const [operationId, res] of Object.entries(answers)) {
      expect(res.status, `${operationId} ${JSON.stringify(res.body).slice(0, 300)}`).toBeLessThan(300);
      expectResponseToMatch(operationId as OtaOperationId, res);
      expect([operationId, amadeusMembers(res.body)]).toEqual([operationId, []]);
      expect([operationId, warningLists(res.body)]).toEqual([operationId, []]);
    }
  });

  it("[OBE-150 AC1] the priced offer, its catalogue and its fare rules carry no amadeus member and no supplier warning; the extras options are in extras without a mapping [OBE-185 AC1]", async () => {
    const { offerId } = await searchOffer();
    const priced = await priceWithWarning(offerId);
    expect(priced.status, JSON.stringify(priced.body).slice(0, 300)).toBe(201);
    expectResponseToMatch("priceFlightOffers", priced);
    expect(priced.body).not.toHaveProperty("amadeus");
    expect(priced.body.priceChange).toMatchObject({ changed: true });
    const pricedOfferId = priced.body.id as string;
    // The checked bags of the stub's pricing answer. OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags:
    // "For a Velexis source this list is empty, `AncillaryCatalogue.seatsSupported` is false, and the options are in
    // the neutral list `extras` of the same object."): they are options of `extras`, without a mapping, where they were
    // options of `checkedBags` with their required mapping.
    const catalogue = priced.body.ancillaryCatalogue as Json | null;
    expect(catalogue?.["checkedBags"]).toEqual([]);
    const options = (catalogue?.["extras"] ?? []) as unknown[];
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((option) => isRecord(option) && !("amadeus" in option))).toBe(true);
    const answers = {
      priceFlightOffers: priced,
      getPricedOffer: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}`)
        .set(customerHeaders()),
      getPricedOfferAncillaries: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}/ancillaries`)
        .set(customerHeaders()),
      getPricedOfferFareRules: await request(api.server)
        .get(`/v1/priced-offers/${pricedOfferId}/fare-rules`)
        .set(customerHeaders()),
      createCheckout: await request(api.server)
        .post("/v1/checkouts")
        .set(customerHeaders())
        .send({ pricedOfferId }),
    };
    for (const [operationId, res] of Object.entries(answers)) {
      expect(res.status, `${operationId} ${JSON.stringify(res.body).slice(0, 300)}`).toBeLessThan(300);
      expectResponseToMatch(operationId as OtaOperationId, res);
      expect([operationId, amadeusMembers(res.body)]).toEqual([operationId, []]);
      expect([operationId, warningLists(res.body)]).toEqual([operationId, []]);
      expect(JSON.stringify(res.body)).not.toContain(PRICE_WARNING);
    }
  });

  it("[OBE-150 AC1] the booking answers amadeus null, its fare rules and tickets no amadeus member", async () => {
    const { offerId } = await searchOffer();
    const priced = await priceWithWarning(offerId);
    expect(priced.status).toBe(201);
    const { lookup, opened, fareRules, ticketing } = await bookingAnswers(
      await bookingOf(priced.body.id as string, offerId),
    );

    expect(opened.body.amadeus).toBeNull();
    expect(opened.body.fareRules).not.toHaveProperty("amadeus");
    expect(opened.body.fareRules.rules.length).toBeGreaterThan(0);
    expect(fareRules.body).not.toHaveProperty("amadeus");
    expect(fareRules.body.rules.length).toBeGreaterThan(0);
    expect(opened.body.tickets.length).toBe(1);
    expect(ticketing.body.tickets.length).toBe(1);
    for (const res of [lookup, opened, fareRules, ticketing]) {
      expect(amadeusMembers(res.body)).toEqual([]);
      expect(warningLists(res.body)).toEqual([]);
    }
  });
});

describe("a refreshed booking of a source Velexis supplies [OBE-150]", () => {
  it("[OBE-150 AC1] answers none of the refresh's supplier warnings, and still Velexis's own", async () => {
    const { offerId } = await searchOffer();
    const priced = await priceWithWarning(offerId);
    expect(priced.status).toBe(201);
    const booking = await bookingOf(priced.body.id as string, offerId);

    const refreshed = await refreshedBooking(booking, { kind: "refreshed", warnings: [ORDER_WARNING] });
    expect(refreshed.body.syncStatus).toBe("refreshed");
    expect(refreshed.body).not.toHaveProperty("warnings");
    expect(warningLists(refreshed.body)).toEqual([]);
    const gone = await refreshedBooking(booking, { kind: "not_found" });
    expect(gone.body.warnings).toEqual([ORDER_NOT_FOUND_WARNING]);
  });
});

describe("an own source: the walk's positive control [OBE-150 AC3]", () => {
  it("answers a refreshed booking's supplier warnings as before", async () => {
    await onOwnConnection(async () => {
      const { offerId } = await searchOffer();
      const priced = await priceWithWarning(offerId);
      expect(priced.status).toBe(201);
      const booking = await bookingOf(priced.body.id as string, offerId);

      const refreshed = await refreshedBooking(booking, { kind: "refreshed", warnings: [ORDER_WARNING] });
      expect(refreshed.body.warnings).toEqual([ORDER_WARNING]);
    });
  });

  it("answers the echo, the amadeus members and the supplier's warning as before", async () => {
    await onOwnConnection(async () => {
      const created = await request(api.server)
        .post("/v1/flight-searches")
        .set(customerHeaders())
        .send({ ...SIMPLE, resultOptions: { view: "full", limit: 2 } });
      expect(created.status).toBe(201);
      expectResponseToMatch("createFlightSearch", created);
      expect(created.body.criteria).toMatchObject({
        amadeusOperationId: "getFlightOffers",
        amadeusBody: null,
      });
      expect(created.body.criteria.amadeusQuery).toMatchObject({ originLocationCode: "MAD" });
      expect(amadeusMembers(created.body)).toHaveLength((created.body.offers as unknown[]).length);
      const offerId = (created.body.offers as { id: string }[])[0]?.id ?? "";
      const priced = await priceWithWarning(offerId);
      expect(priced.status).toBe(201);
      expectResponseToMatch("priceFlightOffers", priced);
      expect(amadeusMembers(priced.body)).toContain("/amadeus");
      expect(priced.body.warnings).toEqual([expect.objectContaining({ title: PRICE_WARNING })]);
      expect(warningLists(priced.body)).toEqual([
        "/fareRules/warnings",
        "/ancillaryCatalogue/warnings",
        "/warnings",
      ]);
      const { opened, fareRules } = await bookingAnswers(await bookingOf(priced.body.id as string, offerId));
      expect(opened.body.amadeus).toMatchObject({ order: { type: "flight-order" } });
      expect(opened.body.fareRules.amadeus).toHaveLength(1);
      expect(fareRules.body.amadeus).toHaveLength(1);
    });
  });
});
