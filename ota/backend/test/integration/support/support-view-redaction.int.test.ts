// support-view-redaction (OBE-197 AC1 and AC3; plan §4.13, the table of the three channels: "never a document number,
// contact or card detail"), through the API's whole pipeline against PostgreSQL 16, Redis 7 and the Amadeus stub:
//   - a booking of OTA alpha on Velexis's Amadeus source holds a known passport number, e-mail address, phone number
//     and test card number in every place a read could take them from: the booking's contact e-mail and order
//     snapshot, a traveller's contact, the supplier's order (the stub stores what Flight Create Orders sent), two call
//     log rows stored as an old writer might have left them (unredacted, in structured members and in free text), and
//     a stored queue snapshot of the Velexis office;
//   - the four support reads answer 200 with their documented schemas, and no answer and no staff_actions row holds
//     one of the four values;
//   - each read writes exactly one staff_actions row with the actor platform_staff, the booking and the handoff's
//     reason; a failed supplier read writes it with the outcome `failed`.
// Platform rows go through X-075's builders (the lead's ruling S18): the Velexis account with insertAmadeusAccountRow,
// the tenant's connection with setAmadeusConnection; the tenant itself is inserted inline (not a supplier row).
import { randomBytes, randomUUID } from "node:crypto";
import { encryptValue, generateToken, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
  type TenantSchema,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import type { OtaOperationId } from "@velexis/api-types/operations";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { readCreatedOrder } from "../../../src/supply/adapters/amadeus/order-reader";
import { buildCreateOrderRequest } from "../../../src/supply/adapters/amadeus/create-order-request";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { SUPPORT_READ_ACTIONS } from "../../../src/support/support-reads.service";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import {
  buildOrderContact,
  buildOrderRequestInput,
  buildOrderTraveler,
  buildStoredPassport,
  pricedFlightOffer,
} from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const SETUP_TIMEOUT_MS = Math.max(OPENAPI_SETUP_TIMEOUT_MS, 120_000);
const SCHEMA = "tenant_alpha" as TenantSchema;

// The four known values, made up per run.
const PASSPORT = `PX${randomBytes(4).readUInt32BE(0).toString().padStart(9, "7")}`;
const EMAIL = `anna.${randomBytes(3).toString("hex")}@example.com`;
const PHONE_DIGITS = `6${String(randomBytes(4).readUInt32BE(0) % 100_000_000).padStart(8, "1")}`;
const PHONE = `+34 ${PHONE_DIGITS.slice(0, 3)} ${PHONE_DIGITS.slice(3, 6)} ${PHONE_DIGITS.slice(6)}`;
const CARD = "4242424242424242";
/** Every form of the four values an answer or a row must not hold. */
const SECRETS = [PASSPORT, EMAIL, PHONE, PHONE_DIGITS, CARD, "4242 4242 4242 4242"];

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let api: TestApp;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;

let tenantId = "";
let office = "";
let bookingId = "";
let supplyId = "";
/** The booking's row as seeded: no support read may change it. */
let seededBooking: unknown;
const foreignCallId = newId("sreq");
const foreignSnapshotId = newId("qsn");
const stubCredentials = { clientId: "", clientSecret: "" };

let ipCounter = 0;
const supportHeaders = (token?: string): Record<string, string> => {
  ipCounter += 1;
  return {
    "X-Api-Key": testApiCredentials().supportKey,
    "X-Velexis-End-User-IP": `198.51.100.${ipCounter % 250}`,
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (platform admin, support redaction test)",
    "X-Velexis-Environment": "test",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
};

const base = (): string => `/internal/support/v1/tenants/${tenantId}/bookings/${bookingId}`;

/** The four reads: operation id and path. */
const READS = (): (readonly [OtaOperationId, string])[] => [
  ["getSupportBooking", base()],
  ["readSupportSupplierOrder", `${base()}/supplier-order`],
  ["listSupportSupplierRequests", `${base()}/supplier-requests`],
  ["listSupportQueueSnapshots", `${base()}/queue-snapshots`],
];

/** A handoff as the platform's createSupportHandoff writes it, redeemed into a support token. */
async function openSupportToken(): Promise<{
  readonly token: string;
  readonly accountId: string;
  reason: string;
}> {
  const { token: handoff, hash } = generateToken("sho", 32);
  const accountId = newId("acc");
  const reason = `Supplier asks about order ${randomBytes(3).toString("hex")}`;
  const key = redisKeys.supportHandoff(hash);
  await redis.client.set(
    key.key,
    JSON.stringify({
      v: 1,
      tenantId,
      environment: "test",
      bookingId,
      accountId,
      reason,
      requestId: `req_${randomUUID()}`,
      issuedAt: new Date().toISOString(),
    }),
    "EX",
    key.ttlSeconds,
    "NX",
  );
  const res = await request(api.server)
    .post(`${base()}/sessions`)
    .set(supportHeaders())
    .send({ handoffToken: handoff });
  expect(res.status).toBe(200);
  return { token: String(res.body.token), accountId, reason };
}

function staffRows(accountId: string) {
  return tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .selectFrom("staff_actions")
      .selectAll()
      .where("actor_id", "=", accountId)
      .orderBy("created_at")
      .execute(),
  );
}

/** The booking's row as it is now. */
const bookingRowNow = () =>
  tenantTx(tenantDb, SCHEMA, (trx) =>
    trx.selectFrom("bookings").selectAll().where("id", "=", bookingId).executeTakeFirstOrThrow(),
  );

const leaked = (text: string): string[] => SECRETS.filter((secret) => text.includes(secret));

/** An order of the stub with the known passport, e-mail and phone in its traveller and contact. */
async function createStubOrder(
  reference: string,
): Promise<{ readonly id: string; readonly recordLocator: string }> {
  const phones = [{ deviceType: "MOBILE" as const, countryCallingCode: "34", number: PHONE_DIGITS }];
  const orderRequest = buildCreateOrderRequest(
    buildOrderRequestInput({
      flightOffers: [pricedFlightOffer()],
      travelers: [
        buildOrderTraveler({
          travelerId: "1",
          contact: { emailAddress: EMAIL, phones },
          documents: [buildStoredPassport({ number: PASSPORT })],
        }),
      ],
      contacts: [buildOrderContact({ email: EMAIL, phones })],
      reference,
      offices: { queuing: office, owner: office },
      issue: false,
    }),
  );
  const app = api.app;
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenantId);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `support-redaction-${randomBytes(4).toString("hex")}`;
  const reply = await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () =>
      app.get(AmadeusClient, { strict: false }).createFlightOrders(
        { tenantId, environment: "test", operation: "test.setup", requestId },
        {
          body: orderRequest.body as unknown as Parameters<AmadeusClient["createFlightOrders"]>[1]["body"],
          query: orderRequest.query,
        },
      ),
    );
  const order = readCreatedOrder(reply.body);
  const recordLocator = order?.records[0]?.reference;
  if (order === undefined || recordLocator === undefined) {
    throw new Error("the stub did not create a readable order");
  }
  return { id: order.id, recordLocator };
}

/** A body as an old writer might have stored it: the four values in clear, in members and in free text. */
const rawBody = () => ({
  data: {
    travelers: [
      {
        name: { firstName: "ANNA", lastName: "BERG" },
        documents: [{ documentType: "PASSPORT", number: PASSPORT }],
        contact: { emailAddress: EMAIL, phones: [{ number: PHONE }] },
      },
    ],
    formOfPayments: [{ creditCard: { number: CARD, holder: "ANNA BERG", expiryDate: "2030-12" } }],
    remarks: { general: [{ text: `PAX PAID ${CARD} CONTACT ${EMAIL}` }] },
  },
});

async function seedBooking(order: { readonly id: string; readonly recordLocator: string }): Promise<void> {
  const departure = new Date(Date.now() + 30 * 86_400_000);
  const arrival = new Date(departure.getTime() + 2 * 3_600_000);
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    await trx
      .insertInto("bookings")
      .values({
        id: bookingId,
        environment: "test",
        reference: newBookingReference(),
        status: "confirmed",
        ticketing_status: "pending",
        trip_type: "one_way",
        origin_iata: "MAD",
        destination_iata: "ORY",
        first_departure_at: departure,
        last_arrival_at: arrival,
        travelers_count: 1,
        currency: "EUR",
        net_amount: "98.47",
        total_amount: "110.47",
        contact_email: EMAIL,
        lead_last_name: "BERG",
        supplier: "amadeus",
        supply_id: supplyId,
        supplier_order_ref: order.id,
        amadeus_order_id: order.id,
        record_locator: order.recordLocator,
        owner_office_id: office,
        queuing_office_id: office,
        ticketing_deadline_at: new Date(Date.now() + 2 * 86_400_000),
        order_snapshot: JSON.stringify(rawBody().data),
        form_of_payments: JSON.stringify([{ method: "CARD", brand: "VISA", last4: "4242" }]),
      })
      .execute();
    await trx
      .insertInto("booking_travelers")
      .values({
        id: newId("btr"),
        booking_id: bookingId,
        amadeus_traveler_id: "1",
        traveler_type: "ADULT",
        first_name: "ANNA",
        last_name: "BERG",
        contact: JSON.stringify({ emailAddress: EMAIL, phones: [{ number: PHONE }] }),
      })
      .execute();
    await trx
      .insertInto("booking_segments")
      .values({
        id: newId("seg"),
        booking_id: bookingId,
        amadeus_segment_id: "1",
        itinerary_index: 0,
        segment_index: 0,
        carrier_code: "IB",
        flight_number: "3456",
        departure_iata: "MAD",
        departure_local: departure,
        departure_at: departure,
        arrival_iata: "ORY",
        arrival_local: arrival,
        arrival_at: arrival,
      })
      .execute();
    await trx
      .insertInto("booking_tickets")
      .values({
        id: newId("tkt"),
        booking_id: bookingId,
        document_type: "ETICKET",
        document_number: "075-1234567890",
        details: JSON.stringify({ documentNumber: "075-1234567890", travelerId: "1", contact: EMAIL }),
      })
      .execute();
    await trx
      .insertInto("payments")
      .values({
        id: newId("pay"),
        environment: "test",
        provider: "stripe",
        currency: "EUR",
        amount: "110.47",
        amount_authorized: "110.47",
        amount_captured: "110.47",
        status: "captured",
        booking_id: bookingId,
        card_brand: "visa",
        card_last4: "4242",
        metadata: JSON.stringify({ note: `card ${CARD}` }),
      })
      .execute();
    for (const minutes of [10, 20]) {
      await trx
        .insertInto("supplier_requests")
        .values({
          id: newId("sreq"),
          environment: "test",
          operation: "bookings.sync",
          amadeus_api: "FlightOrderManagement",
          amadeus_operation_id: "getFlightOrder",
          http_method: "GET",
          path: `/v1/booking/flight-orders/${order.id}`,
          office_id: office,
          http_status: 200,
          outcome: "success",
          booking_id: bookingId,
          request_body: JSON.stringify(rawBody()),
          response_body: JSON.stringify(rawBody()),
          created_at: new Date(Date.now() - minutes * 60_000),
        })
        .execute();
    }
    // Rows of the OTA that are not this booking's or not of a Velexis office of the OTA: never answered.
    await trx
      .insertInto("supplier_requests")
      .values({
        id: foreignCallId,
        environment: "test",
        operation: "flights.search",
        amadeus_api: "FlightOffersSearch",
        amadeus_operation_id: "getFlightOffers",
        http_method: "POST",
        path: "/v2/shopping/flight-offers",
        office_id: office,
        http_status: 200,
        outcome: "success",
        booking_id: null,
      })
      .execute();
    await trx
      .insertInto("queue_snapshots")
      .values({
        id: foreignSnapshotId,
        environment: "test",
        office_id: "LON1A0000",
        queue_id: 50,
        category: 0,
        max_requested: null,
        item_count: 0,
        response: JSON.stringify({ data: [] }),
        fetched_by_staff_id: null,
        supplier_request_id: null,
        fetched_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    await trx
      .insertInto("queue_snapshots")
      .values({
        id: newId("qsn"),
        environment: "test",
        office_id: office,
        queue_id: 50,
        category: 0,
        max_requested: null,
        item_count: 1,
        response: JSON.stringify({
          data: [
            {
              id: `${order.recordLocator}-2026-11-30`,
              creation: { dateTime: "2026-11-30T17:02:00" },
              travelers: [
                {
                  names: [{ firstName: "ANNA", lastName: "BERG" }],
                  contact: { emailAddress: EMAIL, phones: [{ number: PHONE }] },
                  documents: [{ number: PASSPORT }],
                },
              ],
              remarks: [{ text: `card ${CARD}` }],
              products: [
                {
                  airSegment: {
                    segment: {
                      carrierCode: "IB",
                      number: "3456",
                      arrival: { iataCode: "ORY", localDateTime: "2026-12-20T11:20:00" },
                    },
                  },
                },
              ],
            },
          ],
        }),
        fetched_by_staff_id: null,
        supplier_request_id: null,
        fetched_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
  });
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  keys = await testKeyProvider();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-reader",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  stubCredentials.clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  stubCredentials.clientSecret = randomBytes(24).toString("base64url");
  stub = await startAmadeusStub({ credentials: stubCredentials });

  // The Velexis test account (on the stub through AMADEUS_BASE_URL_TEST) and alpha on it, with one office.
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(stubCredentials.clientSecret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  const account = await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: stubCredentials.clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id: tenantId,
      key: "alpha",
      name: "alpha Travel",
      status: "active",
      plan_code: "early_access",
      time_zone: "Europe/Madrid",
      storefront_environment: "test",
    })
    .execute();
  office = `MAD1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await setAmadeusConnection(
    { migrator, publisher: redis.client, keys },
    { tenantId, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
  const current = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", String(account.supply_source_id))
    .where(sql<boolean>`retired_at IS NULL`)
    .executeTakeFirstOrThrow();
  supplyId = current.supply_id;

  api = await createTestApp({ database: db, redis, env: { AMADEUS_BASE_URL_TEST: stub.url } });
  bookingId = newId("bkg");
  const order = await createStubOrder(newBookingReference());
  await seedBooking(order);
  seededBooking = await bookingRowNow();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
});

describe("support-view-redaction", () => {
  it("[OBE-197 AC1] answers no document number, e-mail address, phone number or card number on any of the four reads, and stores none in their staff_actions rows", async () => {
    const { token, accountId } = await openSupportToken();
    const texts: Record<string, string> = {};
    for (const [operationId, path] of READS()) {
      const res = await request(api.server).get(path).set(supportHeaders(token));
      expect([operationId, res.status]).toEqual([operationId, 200]);
      expectResponseToMatch(operationId, res);
      expect(res.headers["cache-control"]).toBe("no-store");
      texts[operationId] = JSON.stringify(res.body);
      expect([operationId, leaked(texts[operationId] ?? "")]).toEqual([operationId, []]);
    }
    // The reads answered what the booking holds: the view its members, the read the stub's order, the call log the
    // two stored rows and the read's own call, the queue the PNR linked to the booking.
    const view = JSON.parse(texts["getSupportBooking"] ?? "{}") as Record<string, unknown>;
    expect(view).toMatchObject({
      bookingId,
      supplyId,
      supplier: "amadeus",
      travelers: [{ firstName: "ANNA", middleName: null, lastName: "BERG" }],
      tickets: [{ number: "075-1234567890", status: "ISSUED" }],
      payments: [{ status: "captured", amount: { amount: "110.47", currency: "EUR" } }],
    });
    const read = JSON.parse(texts["readSupportSupplierOrder"] ?? "{}") as Record<string, unknown>;
    expect(read).toMatchObject({ outcome: "order", errorCode: null });
    const calls = JSON.parse(texts["listSupportSupplierRequests"] ?? "{}") as { data: { id: string }[] };
    expect(calls.data.length).toBeGreaterThanOrEqual(3);
    expect(calls.data.map((call) => call.id)).not.toContain(foreignCallId);
    const queues = JSON.parse(texts["listSupportQueueSnapshots"] ?? "{}") as {
      data: { id: string; officeId: string; items: unknown[] }[];
    };
    expect(queues.data).toHaveLength(1);
    expect(queues.data.map((snapshot) => [snapshot.officeId, snapshot.id === foreignSnapshotId])).toEqual([
      [office, false],
    ]);
    expect(queues.data[0]?.items[0]).toMatchObject({
      bookingReference: view["reference"],
      bookingStatus: "confirmed",
    });
    expect(texts["listSupportQueueSnapshots"]).not.toContain("BERG");

    const rows = await staffRows(accountId);
    expect(leaked(JSON.stringify(rows))).toEqual([]);
    // The redeem's row and one per read; no key or token in a row or a log line.
    expect(rows.map((row) => row.action)).toEqual([
      "support.handoff_redeemed",
      SUPPORT_READ_ACTIONS.view,
      SUPPORT_READ_ACTIONS.supplierRead,
      SUPPORT_READ_ACTIONS.supplierRequests,
      SUPPORT_READ_ACTIONS.queueSnapshots,
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(api.sink.text()).not.toContain(token);
    expect(leaked(api.sink.text())).toEqual([]);
  });

  it("[OBE-197 AC3] writes exactly one staff_actions row per read: actor platform_staff, the booking, the handoff's reason, the role holder's address", async () => {
    const { token, accountId, reason } = await openSupportToken();
    for (const [operationId, path] of READS()) {
      const before = (await staffRows(accountId)).length;
      const headers = { ...supportHeaders(token), "X-Velexis-End-User-IP": "203.0.113.77" };
      const res = await request(api.server).get(path).set(headers);
      expect([operationId, res.status]).toEqual([operationId, 200]);
      const rows = await staffRows(accountId);
      expect([operationId, rows.length - before]).toEqual([operationId, 1]);
      expect(rows.at(-1)).toMatchObject({
        actor_type: "platform_staff",
        actor_id: accountId,
        account_id: accountId,
        staff_id: null,
        target_type: "booking",
        target_id: bookingId,
        booking_id: bookingId,
        reason,
        outcome: "succeeded",
        ip_address: "203.0.113.77",
      });
    }
  });

  it("[OBE-197 AC3] writes the row of a failed supplier read with the outcome failed, and answers the failure", async () => {
    const { token, accountId } = await openSupportToken();
    stub.setDefaultScenario("server-error");
    try {
      const res = await request(api.server).get(`${base()}/supplier-order`).set(supportHeaders(token));
      expect(res.status).toBe(200);
      expectResponseToMatch("readSupportSupplierOrder", res);
      expect(res.body).toMatchObject({ outcome: "unavailable", order: null });
      expect(typeof res.body.errorCode).toBe("string");
    } finally {
      stub.setDefaultScenario("success");
    }
    const rows = await staffRows(accountId);
    expect(rows.filter((row) => row.action === SUPPORT_READ_ACTIONS.supplierRead)).toEqual([
      expect.objectContaining({ outcome: "failed", actor_type: "platform_staff", booking_id: bookingId }),
    ]);
  });

  it("[OBE-197] changes no booking with a fresh supplier read", async () => {
    const { token } = await openSupportToken();
    const before = await bookingRowNow();
    // The reads of the tests before this one, the fresh reads among them, changed nothing either.
    expect(before).toEqual(seededBooking);
    stub.orders.cancelByAirline(String(before.supplier_order_ref));

    const res = await request(api.server).get(`${base()}/supplier-order`).set(supportHeaders(token));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "order", order: { cancelled: true } });
    expect(await bookingRowNow()).toEqual(before);
  });
});
