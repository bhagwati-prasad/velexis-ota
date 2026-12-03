// OBE-148 (multi-supplier plan §4.7, plan key OS-03; ADR-0030 items 3, 9, 11, 14 and 15): one supply id followed from
// search to booking. A tenant on a Velexis Amadeus source (X-075's helpers, the lead's ruling S18) searches, prices and
// has a booking of that source; every answer carries the row's `supplyId` (the booking's in customer scope too: the
// guest lookup's list card and the booking it opens), console scope adds `supplyLabel` "Velexis" (the booking list,
// the booking and a customer's recent bookings included), customer scope never does, and every answer matches the OTA
// document. Then the platform admin's rotation (PBE-080) is written as the migrator role (inline,
// as supply-switch.int.test.ts does: no builder writes a retired id) and the old offer and booking are read again: they
// keep the id they were written with, and its label still resolves. The booking row is written inline into the
// tenant's schema with the priced offer's source, as the orchestrator's claim writes it (OBE-147); a full checkout is
// the subject of the checkout files. Proposed (lead), made after the owner's go for wave 79 and named in the wave's
// report, where the owner may change it: this file's scenarios and its inline booking row. 2026-12-02: accepted with
// the owner's go for wave 80.
import { randomBytes, randomUUID } from "node:crypto";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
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
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AMADEUS_SUPPLIER } from "../../../src/supply/readers";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const OFFICE = "NCE1A0001";
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});
const SUPPLY_ID = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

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

/** The supply source of the tenant's Amadeus test connection and its current supply id. */
async function currentSource(): Promise<{ readonly sourceId: string; readonly supplyId: string }> {
  return await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select(["i.supply_source_id as sourceId", "i.supply_id as supplyId"])
    .where("c.tenant_id", "=", tenantId)
    .where("c.environment", "=", "test")
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
}

const customerHeaders = () => ({ "X-Api-Key": customerKey, "Idempotency-Key": randomUUID() });
const consoleHeaders = () => ({
  "X-Api-Key": consoleKey,
  "X-Velexis-Scope": "console",
  "Idempotency-Key": randomUUID(),
});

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
  consoleKey = await issueKey(["console:automation", "bookings:read", "customers:read"]);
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

interface Offer {
  readonly id: string;
  readonly supplyId?: string;
  readonly supplyLabel?: string;
}

describe("one supply id from search to booking [OBE-148]", () => {
  let supplyId: string;
  let sourceId: string;
  let offerId: string;
  let bookingId: string;

  it("[OBE-148 AC1, AC2] search answers the row's supply id in both scopes and the label in console scope only", async () => {
    ({ supplyId, sourceId } = await currentSource());
    expect(supplyId).toMatch(SUPPLY_ID);

    const customer = await request(api.server)
      .post("/v1/flight-searches")
      .set(customerHeaders())
      .send(SIMPLE);
    expect(customer.status, JSON.stringify(customer.body).slice(0, 300)).toBe(201);
    expectResponseToMatch("createFlightSearch", customer);
    const customerOffers = customer.body.offers as Offer[];
    expect(customerOffers.length).toBeGreaterThan(0);
    for (const offer of customerOffers) {
      expect(offer.supplyId).toBe(supplyId);
      expect(offer).not.toHaveProperty("supplyLabel");
    }

    const console = await request(api.server).post("/v1/flight-searches").set(consoleHeaders()).send(SIMPLE);
    expect(console.status, JSON.stringify(console.body).slice(0, 300)).toBe(201);
    expectResponseToMatch("createFlightSearch", console);
    const consoleOffers = console.body.offers as Offer[];
    expect(consoleOffers.length).toBeGreaterThan(0);
    for (const offer of consoleOffers) {
      expect(offer).toMatchObject({ supplyId, supplyLabel: "Velexis" });
    }
    offerId = (consoleOffers[0] as Offer).id;
    const stored = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx.selectFrom("flight_offers").select("supply_id").where("id", "=", offerId).executeTakeFirstOrThrow(),
    );
    expect(stored.supply_id).toBe(supplyId);
  });

  it("[OBE-148 AC1, AC2] pricing answers the priced offer's supply id, and the label in console scope", async () => {
    const priced = await request(api.server)
      .post("/v1/priced-offers")
      .set(consoleHeaders())
      .send({ offerIds: [offerId] });
    expect(priced.status, JSON.stringify(priced.body).slice(0, 300)).toBe(201);
    expectResponseToMatch("priceFlightOffers", priced);
    expect(priced.body).toMatchObject({ supplyId, supplyLabel: "Velexis" });
    expect((priced.body.offers as Offer[])[0]).toMatchObject({ supplyId, supplyLabel: "Velexis" });

    // The booking the claim writes from this priced offer: its source, as BookingsRepository.pricedOfferSource reads it.
    const source = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .selectFrom("priced_offers")
        .select(["supplier", "supply_id"])
        .where("id", "=", priced.body.id as string)
        .executeTakeFirstOrThrow(),
    );
    expect(source.supply_id).toBe(supplyId);
    bookingId = newId("bkg");
    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .insertInto("bookings")
        .values({
          id: bookingId,
          reference: newBookingReference(),
          environment: "test",
          supplier: source.supplier,
          supply_id: source.supply_id,
          contact_email: "traveller@example.com",
          lead_last_name: "SAMPLE",
          origin_iata: "MAD",
          destination_iata: "ORY",
          currency: "EUR",
          net_amount: "100.00",
          total_amount: "110.00",
          first_departure_at: new Date("2027-01-15T07:15:00Z"),
          last_arrival_at: new Date("2027-01-15T09:20:00Z"),
        })
        .execute(),
    );
  });

  it("[OBE-148 AC1, AC2] the console booking and its list row carry the supply id and the label", async () => {
    const one = await request(api.server).get(`/v1/console/bookings/${bookingId}`).set(consoleHeaders());
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expectResponseToMatch("consoleGetBooking", one);
    expect(one.body).toMatchObject({ supplyId, supplyLabel: "Velexis" });
    const list = await request(api.server).get("/v1/console/bookings").set(consoleHeaders());
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expectResponseToMatch("consoleListBookings", list);
    expect((list.body.data as { id: string }[]).find((row) => row.id === bookingId)).toMatchObject({
      supplyId,
      supplyLabel: "Velexis",
    });
  });

  it("[OBE-148 AC1, AC2] customer scope: the lookup's list card and the booking it opens carry the supply id, never a label", async () => {
    const reference = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx.selectFrom("bookings").select("reference").where("id", "=", bookingId).executeTakeFirstOrThrow(),
    );
    const lookup = await request(api.server)
      .post("/v1/bookings/lookup")
      .set({ ...customerHeaders(), "X-Velexis-End-User-IP": "198.51.100.10" })
      .send({ bookingReference: reference.reference, lastName: "SAMPLE" });
    expect(lookup.status, JSON.stringify(lookup.body)).toBe(200);
    expectResponseToMatch("lookupBooking", lookup);
    expect(lookup.body.booking).toMatchObject({ id: bookingId, supplyId });
    expect(lookup.body.booking).not.toHaveProperty("supplyLabel");

    const opened = await request(api.server)
      .get(`/v1/bookings/${bookingId}`)
      .set({
        "X-Api-Key": customerKey,
        "X-Velexis-End-User-IP": "198.51.100.10",
        "X-Booking-Token": lookup.body.bookingToken as string,
      });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expectResponseToMatch("getBooking", opened);
    expect(opened.body).toMatchObject({ id: bookingId, supplyId });
    expect(opened.body).not.toHaveProperty("supplyLabel");
  });

  it("[OBE-148 AC1, AC2] console scope: a customer's recent bookings carry the supply id and the label", async () => {
    const customerId = newId("cus");
    const customerBookingId = newId("bkg");
    await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
      await trx
        .insertInto("customers")
        .values({ id: customerId, email: `${customerId}@example.com` })
        .execute();
      await trx
        .insertInto("bookings")
        .values({
          id: customerBookingId,
          reference: newBookingReference(),
          environment: "test",
          customer_id: customerId,
          supplier: AMADEUS_SUPPLIER,
          supply_id: supplyId,
          contact_email: `${customerId}@example.com`,
          lead_last_name: "SAMPLE",
          origin_iata: "MAD",
          destination_iata: "ORY",
          currency: "EUR",
          net_amount: "100.00",
          total_amount: "110.00",
          first_departure_at: new Date("2027-01-15T07:15:00Z"),
          last_arrival_at: new Date("2027-01-15T09:20:00Z"),
        })
        .execute();
    });
    const customer = await request(api.server)
      .get(`/v1/console/customers/${customerId}`)
      .set(consoleHeaders());
    expect(customer.status, JSON.stringify(customer.body)).toBe(200);
    expectResponseToMatch("consoleGetCustomer", customer);
    expect(
      (customer.body.recentBookings as { id: string }[]).find((row) => row.id === customerBookingId),
    ).toMatchObject({ supplyId, supplyLabel: "Velexis" });
  });

  it("[OBE-148 AC3] after a rotation the old offer and booking keep their id, and its label still resolves", async () => {
    const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const rotated = `sup_${Array.from(randomBytes(16), (byte) => crockford[byte % 32]).join("")}`;
    await migrator.transaction().execute(async (trx) => {
      await trx
        .updateTable("platform.supply_source_ids")
        .set({ retired_at: sql<Date>`now()` })
        .where("supply_source_id", "=", sourceId)
        .where("retired_at", "is", null)
        .execute();
      await trx
        .insertInto("platform.supply_source_ids")
        .values({ supply_id: rotated, supply_source_id: sourceId })
        .execute();
    });
    await redis.client.flushdb();
    expect((await currentSource()).supplyId).toBe(rotated);

    const offer = await request(api.server).get(`/v1/flight-offers/${offerId}`).set(consoleHeaders());
    expect(offer.status, JSON.stringify(offer.body)).toBe(200);
    expectResponseToMatch("getFlightOffer", offer);
    expect(offer.body).toMatchObject({ supplyId, supplyLabel: "Velexis" });
    const booking = await request(api.server).get(`/v1/console/bookings/${bookingId}`).set(consoleHeaders());
    expect(booking.status, JSON.stringify(booking.body)).toBe(200);
    expect(booking.body).toMatchObject({ supplyId, supplyLabel: "Velexis" });
    const customerOffer = await request(api.server)
      .get(`/v1/flight-offers/${offerId}`)
      .set(customerHeaders());
    expect(customerOffer.status, JSON.stringify(customerOffer.body)).toBe(200);
    expectResponseToMatch("getFlightOffer", customerOffer);
    expect(customerOffer.body.supplyId).toBe(supplyId);
    expect(customerOffer.body).not.toHaveProperty("supplyLabel");
  });

  it("[OBE-148 AC1] a booking without a supply id answers without either member", async () => {
    const withoutId = newId("bkg");
    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .insertInto("bookings")
        .values({
          id: withoutId,
          reference: newBookingReference(),
          environment: "test",
          supplier: AMADEUS_SUPPLIER,
          supply_id: null,
          contact_email: "traveller@example.com",
          lead_last_name: "SAMPLE",
          origin_iata: "MAD",
          destination_iata: "ORY",
          currency: "EUR",
          net_amount: "100.00",
          total_amount: "110.00",
          first_departure_at: new Date("2027-01-15T07:15:00Z"),
          last_arrival_at: new Date("2027-01-15T09:20:00Z"),
        })
        .execute(),
    );
    const one = await request(api.server).get(`/v1/console/bookings/${withoutId}`).set(consoleHeaders());
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).not.toHaveProperty("supplyId");
    expect(one.body).not.toHaveProperty("supplyLabel");
  });
});
