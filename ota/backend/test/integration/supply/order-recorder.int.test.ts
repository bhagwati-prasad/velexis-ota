// The record step of a neutral order (OBE-127; multi-supplier plan §4.2 and §4.9 step 5, plan key E3-04; ADR-0030
// items 1 and 4, OADR-0019 items 1 and 2; OADR-0008 point 3) against PostgreSQL 16 and Redis 7.
//
// `OrderRecorder.record` takes the neutral order of src/supply/interface/orders.ts: it stores the supplier's order
// reference, the snapshot as the adapter redacted it and the pay-by time, and records an order without a record
// locator. Two orders on a clone of the @velexis/testing template (`tenant_alpha`, storefront time zone Europe/Paris),
// each recorded with the API graph's OrderRecorder in a TenantTx transaction of alpha, as checkout.complete records
// one (createTestApp: no worker consumes the queued e-mails and documents):
//   - an order of the fake source (test/supply/fake-adapter.ts `fakeOrder`): no record locator, an explicit pay-by
//     instant, a snapshot of its own; and one with a local pay-by time, read in the OTA's time zone;
//   - an Amadeus order of the stub's Flight Create Orders fixture, read by `readCreatedOrder` and turned into the
//     neutral order by the adapter's step `neutralOrderOf`, with a card form of payment, a passport, a form of
//     identification, an e-ticket and an earlier ticketing agreement. Its stored rows, events and e-mails are those of
//     the record step before OBE-127, which wrote them from the `CreatedOrder` itself: the expected values below apply
//     that step's own rules to the answer (the shared redactor on the snapshot, the forms of payment and each ticket's
//     details, bookings/identifications.ts `maskedIdentifications` on the forms of identification, OADR-0008's
//     deadline in the OTA's time zone, the Flight Order id in `amadeus_order_id` and `supplier_order_ref`).
// The card number is a test number of the card networks; no row may hold it, nor the passport or identification
// number in full.
import { randomBytes } from "node:crypto";
import { createPool, createTenantDb, sql, tenantTx, type TenantDb, type TenantSchema } from "@velexis/db";
import { redactPayload } from "@velexis/logger";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { maskedIdentifications } from "../../../src/bookings/identifications";
import { OrderRecorder } from "../../../src/bookings/order-recorder";
import {
  type CreatedOrder,
  neutralOrderOf,
  readCreatedOrder,
} from "../../../src/supply/adapters/amadeus/order-reader";
import type { CheckoutContactRow, CheckoutTravelerRow } from "../../../src/checkout/checkout.repository";
import { newId } from "../../../src/common/ids";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import type { NeutralOrder } from "../../../src/supply/interface";
import { TenantContext, type RequestTenant } from "../../../src/tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { buildCreatedOrderBody, newRecordLocator } from "../../builders/bookings";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { FAKE_SUPPLIER, fakeOrder } from "../../supply/fake-adapter";
import { createTestApp, type TestApp } from "../../support/create-test-app";

type JsonObject = Record<string, unknown>;

const TIME_ZONE = "Europe/Paris";
const BOOKING_OFFICE = "NCE1A0001";
/** A test card number of the card networks (never a real card) and document numbers of the test's own. */
const CARD_NUMBER = "4111111111111111";
const PASSPORT_NUMBER = "X98765432";
const IDENTIFICATION_NUMBER = "ID55501234";

let db: TestDatabase;
let redis: TestRedis;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let api: TestApp;
const tenantId = newId("ten");

const tx = <T>(run: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", run);

interface PendingBooking {
  readonly id: string;
  readonly reference: string;
  readonly email: string;
}

/** A pending booking of `supplier`, as checkout.complete writes it before the order (the booking's own office). */
async function insertPendingBooking(supplier: string): Promise<PendingBooking> {
  const id = newId("bkg");
  const reference = newBookingReference();
  const email = `traveller-${randomBytes(4).toString("hex")}@example.com`;
  const departure = new Date(Date.now() + 60 * 24 * 60 * 60_000);
  await tx((trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference,
        status: "pending",
        ticketing_status: "pending",
        supplier,
        trip_type: "one_way",
        origin_iata: "MAD",
        destination_iata: "ORY",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 2 * 60 * 60_000),
        queuing_office_id: BOOKING_OFFICE,
        owner_office_id: BOOKING_OFFICE,
        currency: "EUR",
        net_amount: "100.00",
        total_amount: "115.00",
        amount_paid: "115.00",
        contact_email: email,
        lead_last_name: "SAMPLE",
      })
      .execute(),
  );
  return { id, reference, email };
}

/** The checkout's traveller and contact, as the record step reads them. */
function checkoutRows(email: string): { travelers: CheckoutTravelerRow[]; contacts: CheckoutContactRow[] } {
  return {
    travelers: [
      {
        id: newId("ctr"),
        amadeusTravelerId: "1",
        travelerType: "ADULT",
        associatedAdultId: null,
        savedTravelerId: null,
        firstName: "TESTA",
        middleName: null,
        lastName: "SAMPLE",
        secondLastName: null,
        dateOfBirth: "1988-04-12",
        gender: "FEMALE",
        contact: null,
        documentsCiphertext: null,
        discountEligibilityCiphertext: null,
        encryptionKeyId: null,
        loyaltyPrograms: [],
        emergencyContact: null,
        saveToProfile: false,
        position: 0,
      },
    ],
    contacts: [
      {
        id: newId("cco"),
        purpose: "STANDARD",
        isPrimary: true,
        firstName: "TESTA",
        lastName: "SAMPLE",
        companyName: null,
        email,
        phones: [],
        address: null,
        language: "en",
      },
    ],
  };
}

/** The record step of `order` on the pending booking, in the API graph's TenantTx (see the file header). */
async function record(
  booking: PendingBooking,
  order: NeutralOrder,
  options: { readonly issueRequested: boolean; readonly now: Date },
): Promise<void> {
  const requestId = `obe127-${randomBytes(4).toString("hex")}`;
  const tenant: RequestTenant = {
    tenantId,
    key: "alpha",
    schemaName: "tenant_alpha" as TenantSchema,
    environment: "test",
    caller: { type: "anonymous", id: "anonymous" },
    actor: { type: "system", id: null },
    requestId,
  };
  const rows = checkoutRows(booking.email);
  await api.app.get(TenantContext, { strict: false }).run(tenant, () =>
    api.app.get(TenantTx, { strict: false }).run(async (trx) => {
      const repository = api.app.get(BookingsRepository, { strict: false });
      const row = await repository.booking(trx, booking.id, true);
      const settings = await repository.settings(trx);
      if (row === undefined || settings === undefined) {
        throw new Error("the booking or the settings are missing");
      }
      await api.app.get(OrderRecorder, { strict: false }).record(trx, {
        schema: "tenant_alpha" as TenantSchema,
        tenantKey: "alpha",
        booking: row,
        order,
        travelers: rows.travelers.map((traveler) => ({ row: traveler, documents: [], discounts: [] })),
        contacts: rows.contacts,
        remarks: [],
        settings,
        policy: options.issueRequested ? "issue_at_booking" : "issue_after_payment",
        issueRequested: options.issueRequested,
        locale: "en",
        actor: { type: "system", id: null },
        requestId,
        supplierRequestId: null,
        now: options.now,
      });
    }),
  );
}

/** Everything the record step stored for a booking. */
async function storedRows(bookingId: string) {
  return await tx(async (trx) => ({
    booking: await trx
      .selectFrom("bookings")
      .select([
        "status",
        "supplier",
        "supplier_order_ref",
        "amadeus_order_id",
        "record_locator",
        "origin_system_code",
        "queuing_office_id",
        "owner_office_id",
        sql<string | null>`last_ticketing_date::text`.as("last_ticketing_date"),
        "ticketing_deadline_at",
        "ticketing_agreement",
        "automated_process",
        "issued_at",
        "ticketing_status",
        "ticketing_requested_at",
        "ticketing_attempts",
        "ticketing_next_attempt_at",
        "ticketing_error_code",
        "validating_carrier",
        "form_of_payments",
        "form_of_identifications",
        "order_snapshot",
        "order_dictionaries",
        "last_synced_at",
        "version",
      ])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
    records: await trx
      .selectFrom("booking_associated_records")
      .select(["reference", "origin_system_code", "creation_date", "flight_offer_id", "is_primary"])
      .where("booking_id", "=", bookingId)
      .execute(),
    tickets: await trx
      .selectFrom("booking_tickets")
      .select([
        "document_type",
        "document_number",
        "status",
        "amadeus_traveler_id",
        "segment_ids",
        "validating_carrier",
        "details",
      ])
      .where("booking_id", "=", bookingId)
      .orderBy("document_number")
      .execute(),
    events: await trx
      .selectFrom("booking_events")
      .select(["type", "status_from", "status_to", "summary", "data", "visible_to_customer", "actor_type"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("type")
      .execute(),
    emails: await trx
      .selectFrom("notifications")
      .select(["template_key", "recipient", "recipient_type", "locale", "payload", "dedupe_key"])
      .where("booking_id", "=", bookingId)
      .orderBy("template_key")
      .execute(),
    segments: await trx
      .selectFrom("booking_segments")
      .select(["amadeus_flight_offer_id", "carrier_code", "flight_number", "departure_iata", "arrival_iata"])
      .where("booking_id", "=", bookingId)
      .execute(),
    travelers: await trx
      .selectFrom("booking_travelers")
      .select(["amadeus_traveler_id", "first_name", "last_name", "fare_option"])
      .where("booking_id", "=", bookingId)
      .execute(),
  }));
}

/** A Flight Create Orders answer with a card form of payment, a passport, a form of identification and an e-ticket. */
function sensitiveOrderBody(recordLocator: string): JsonObject {
  const body = buildCreatedOrderBody({
    tickets: "full",
    recordLocator,
    agreementDateTime: "2027-01-10T18:30",
    warnings: [{ status: 200, code: 9112, title: "TICKETING" }],
  });
  const data = body["data"] as JsonObject;
  data["ownerOfficeId"] = "NCE1A0955";
  data["formOfPayments"] = [
    {
      creditCard: {
        brand: "VI",
        holder: "TESTA SAMPLE",
        number: CARD_NUMBER,
        expiryDate: "1230",
        securityCode: "123",
        flightOfferIds: ["2"],
      },
    },
  ];
  data["formOfIdentifications"] = [{ identificationType: "PASSPORT", number: IDENTIFICATION_NUMBER }];
  const travelers = data["travelers"] as JsonObject[];
  travelers[0] = {
    ...travelers[0],
    documents: [{ documentType: "PASSPORT", number: PASSPORT_NUMBER, holder: true }],
  };
  const tickets = data["tickets"] as JsonObject[];
  tickets[0] = { ...tickets[0], documents: [{ documentType: "PASSPORT", number: PASSPORT_NUMBER }] };
  return body;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await tx(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await trx.updateTable("storefront_settings").set({ time_zone: TIME_ZONE }).execute();
  });
  api = await createTestApp({ database: db, redis });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await redis?.close();
  await otaPool?.end();
  await db?.drop();
});

describe("the record step of an order of the fake source (OBE-127 step 5)", () => {
  it("[OBE-127] records an order without a record locator, with its reference, snapshot and pay-by instant", async () => {
    const booking = await insertPendingBooking(FAKE_SUPPLIER);
    const fake = fakeOrder();
    // The fake's snapshot with a document field that the shared redactor drops: the record step stores it as given.
    const probe = [{ documentType: "PASSPORT", issuanceLocation: "TEST CITY" }];
    const order: NeutralOrder = { ...fake, snapshot: { ...fake.snapshot, documents: probe } };
    const now = new Date();

    await record(booking, order, { issueRequested: false, now });

    const stored = await storedRows(booking.id);
    expect(stored.booking).toMatchObject({
      status: "confirmed",
      supplier: FAKE_SUPPLIER,
      supplier_order_ref: order.supplierOrderRef,
      amadeus_order_id: null,
      record_locator: null,
      origin_system_code: null,
      // The fake order gives no office: the booking keeps its own.
      queuing_office_id: BOOKING_OFFICE,
      owner_office_id: BOOKING_OFFICE,
      last_ticketing_date: null,
      // The pay-by instant as given, not read in the OTA's time zone.
      ticketing_deadline_at: new Date("2027-02-26T12:00:00Z"),
      ticketing_agreement: null,
      automated_process: [],
      issued_at: null,
      ticketing_status: "pending",
      validating_carrier: "ZZ",
      form_of_payments: [],
      form_of_identifications: [],
      // The snapshot as the adapter gave it, not redacted again.
      order_snapshot: { supplier: FAKE_SUPPLIER, order: order.supplierOrderRef, documents: probe },
      order_dictionaries: null,
      last_synced_at: now,
    });
    expect(stored.records).toEqual([]);
    expect(stored.tickets).toEqual([]);
    expect(stored.segments).toEqual([
      {
        amadeus_flight_offer_id: order.offers[0]?.supplierOfferRef,
        carrier_code: "ZZ",
        flight_number: "100",
        departure_iata: "LHR",
        arrival_iata: "JFK",
      },
    ]);
    expect(stored.travelers).toEqual([
      { amadeus_traveler_id: "1", first_name: "TESTA", last_name: "SAMPLE", fare_option: "STANDARD" },
    ]);
    expect(stored.events).toEqual([
      {
        type: "booking.created",
        status_from: "pending",
        status_to: "confirmed",
        summary: `Booking ${booking.reference} confirmed.`,
        data: { recordLocator: null, issueRequested: false },
        visible_to_customer: true,
        actor_type: "system",
      },
    ]);
    expect(stored.emails).toHaveLength(1);
    expect(stored.emails[0]).toMatchObject({
      template_key: "booking.confirmed",
      recipient: booking.email,
      dedupe_key: `booking.confirmed:${booking.id}`,
      payload: { booking: { reference: booking.reference, recordLocator: "" } },
    });
  });

  it("[OBE-127] reads a local pay-by time in the OTA's time zone", async () => {
    const booking = await insertPendingBooking(FAKE_SUPPLIER);

    await record(booking, fakeOrder({ payBy: { kind: "local", at: "2027-02-26T12:00:00" } }), {
      issueRequested: false,
      now: new Date(),
    });

    // Noon in Paris in February is 11:00 UTC.
    expect((await storedRows(booking.id)).booking.ticketing_deadline_at).toEqual(
      new Date("2027-02-26T11:00:00Z"),
    );
  });
});

describe("the record step of an Amadeus order through the adapter's step (OBE-127 step 5)", () => {
  it("[OBE-127] stores the rows, events and e-mails that the record step stored before OBE-127", async () => {
    const booking = await insertPendingBooking("amadeus");
    const recordLocator = newRecordLocator();
    const body = sensitiveOrderBody(recordLocator);
    const order: CreatedOrder | undefined = readCreatedOrder(body);
    if (order === undefined) {
      throw new Error("the fixture's order does not read");
    }
    const data = body["data"] as JsonObject;
    const ticket = order.tickets[0];
    const now = new Date();

    await record(booking, neutralOrderOf(order), { issueRequested: true, now });

    const stored = await storedRows(booking.id);
    // The record step's rules before OBE-127, applied to the answer.
    expect(stored.booking).toEqual({
      status: "ticketed",
      supplier: "amadeus",
      supplier_order_ref: order.id,
      amadeus_order_id: order.id,
      record_locator: recordLocator,
      origin_system_code: "GDS",
      queuing_office_id: "NCE1A0955",
      owner_office_id: "NCE1A0955",
      last_ticketing_date: "2027-01-15",
      // The agreement's 18:30 in Paris (UTC+1 in January), earlier than the start of lastTicketingDate.
      ticketing_deadline_at: new Date("2027-01-10T17:30:00Z"),
      ticketing_agreement: { option: "CONFIRM", dateTime: "2027-01-10T18:30" },
      automated_process: data["automatedProcess"],
      issued_at: now,
      ticketing_status: "issued",
      ticketing_requested_at: now,
      ticketing_attempts: 1,
      ticketing_next_attempt_at: null,
      ticketing_error_code: null,
      validating_carrier: order.offers[0]?.validatingAirlineCodes[0],
      form_of_payments: redactPayload(data["formOfPayments"]),
      form_of_identifications: maskedIdentifications(data["formOfIdentifications"]),
      order_snapshot: redactPayload(data),
      order_dictionaries: body["dictionaries"],
      last_synced_at: now,
      version: expect.any(Number) as number,
    });
    expect(stored.booking.form_of_identifications).toEqual([
      { identificationType: "PASSPORT", number: "1234" },
    ]);
    const associated = (data["associatedRecords"] as JsonObject[])[0] ?? {};
    expect(stored.records).toEqual([
      {
        reference: recordLocator,
        origin_system_code: "GDS",
        // The answer's local creation time, stored as an instant of the session's UTC.
        creation_date: new Date(`${String(associated["creationDate"])}Z`),
        flight_offer_id: "2",
        is_primary: true,
      },
    ]);
    expect(stored.tickets).toEqual([
      {
        document_type: "ETICKET",
        document_number: ticket?.documentNumber,
        status: "ISSUED",
        amadeus_traveler_id: "1",
        segment_ids: ["3"],
        validating_carrier: order.offers[0]?.validatingAirlineCodes[0],
        details: redactPayload(ticket?.raw),
      },
    ]);
    expect(stored.events).toEqual([
      {
        type: "booking.created",
        status_from: "pending",
        status_to: "ticketed",
        summary: `Booking ${booking.reference} confirmed by the airline (record locator ${recordLocator}).`,
        data: { recordLocator, issueRequested: true },
        visible_to_customer: true,
        actor_type: "system",
      },
      {
        type: "booking.ticketed",
        status_from: "ticketed",
        status_to: "ticketed",
        summary: "E-tickets issued.",
        data: { tickets: [ticket?.documentNumber] },
        visible_to_customer: true,
        actor_type: "system",
      },
    ]);
    expect(stored.emails.map((email) => [email.template_key, email.recipient, email.dedupe_key])).toEqual([
      ["booking.confirmed", booking.email, `booking.confirmed:${booking.id}`],
      ["booking.ticketed", booking.email, `booking.ticketed:${booking.id}:v${stored.booking.version}`],
    ]);
    expect(stored.emails[0]?.payload).toMatchObject({
      booking: {
        reference: booking.reference,
        recordLocator,
        total: { amount: "115.00", currency: "EUR" },
        contact: { firstName: "TESTA", lastName: "SAMPLE" },
        travellers: [{ firstName: "TESTA", lastName: "SAMPLE" }],
        segments: stored.segments.map((segment) => ({
          origin: segment.departure_iata,
          destination: segment.arrival_iata,
          carrierCode: segment.carrier_code,
          flightNumber: segment.flight_number,
        })),
      },
    });
    expect(stored.emails[1]?.payload).toMatchObject({
      booking: { reference: booking.reference, recordLocator },
      tickets: [{ number: ticket?.documentNumber, travellerName: "TESTA SAMPLE" }],
    });
    // No row holds the card number, its security code or a document number in full.
    const all = JSON.stringify(stored);
    for (const secret of [CARD_NUMBER, "securityCode", PASSPORT_NUMBER, IDENTIFICATION_NUMBER]) {
      expect(all, secret).not.toContain(secret);
    }
  });
});
