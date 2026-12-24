// The held-back confirmation (OBE-143; multi-supplier plan §4.9 step 5 and §4.10, plan key BM3-02; A34's other half
// and the part of OADR-0020 item 11 that OBE-143 builds, accepted with the owner's go for wave 78 on 2026-12-01)
// against PostgreSQL 16 and Redis 7.
//
// For an order of a source that tickets later and is paid from a supplier balance, the record step's option (the
// source's ticketing capability, `RecordOrderInput.ticketing`) writes the booking and its children but queues no
// `booking.confirmed` e-mail and writes no `booking.created` event; the traveller reads "We are finalising your
// booking." The second entry `OrderRecorder.releaseConfirmation`, which OBE-178 calls where Request ticketing answers
// `accepted`, queues the e-mail and writes the event once: called twice, or by two transactions at once (one held open
// on the booking's row lock while the other waits), it changes nothing the second time. Without the option, and for
// the ticketing capability of a source that tickets at once, the record step is as before and the second entry changes
// nothing.
//
// The stored fact is rows, not a column (the block's note of 2026-12-01): the booking has a `booking_supplier_orders`
// row and no customer-visible `booking.created` event; BookingsRepository.booking derives it. No production code
// writes an order row before OBE-169, so each booking of a source paid from a supplier balance gets its row here
// through SupplierOrdersRepository.insertOrder, as OBE-169's write-ahead will before the order is sent. The bookings
// are of the fake source (test/supply/fake-adapter.ts); no supply source is registered and no platform row is written.
// Each is recorded with the API graph's OrderRecorder in a TenantTx transaction of `tenant_alpha` (createTestApp: no
// worker consumes the queued e-mails and documents); the traveller's view is read through the API graph's
// CustomerBookingsService with the booking access of a guest token. pg_locks is read as velexis_migrator.
// 2026-12-24 (FIX-W93-STALE-CODE): OBE-169 has merged, and the completion of a checkout of a source paid from a
// supplier balance now writes that order row with its write-ahead before the order is sent (`recordSending` of
// bookings/booking-orchestrator.service.ts); this file records its bookings with OrderRecorder, without a checkout, so
// it still writes the row itself.
import { randomBytes } from "node:crypto";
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
  TEST_DATABASE_DROP_BUDGET_MS,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { CustomerBookingsService } from "../../../src/bookings/customer-bookings.service";
import { OrderRecorder, toBooking } from "../../../src/bookings/order-recorder";
import { SupplierOrdersRepository } from "../../../src/bookings/supplier-orders.repository";
import type { CheckoutContactRow, CheckoutTravelerRow } from "../../../src/checkout/checkout.repository";
import { BookingAccessContext } from "../../../src/common/auth/booking-access.guard";
import { newId } from "../../../src/common/ids";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AMADEUS_CAPABILITIES } from "../../../src/supply/adapters/amadeus/amadeus.adapter";
import type { TicketingCapability } from "../../../src/supply/interface";
import { TenantContext, type RequestTenant } from "../../../src/tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { FAKE_CAPABILITIES, FAKE_SUPPLIER, fakeOrder } from "../../supply/fake-adapter";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const SCHEMA = "tenant_alpha" as TenantSchema;
const FINALISING = "We are finalising your booking.";
const CONFIRMED = "Your booking is confirmed. E-tickets are being issued.";

/** Tickets later, paid from a supplier balance: the capability that holds the confirmation back (A34). */
const TICKETS_LATER: TicketingCapability = {
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: false,
};

let db: TestDatabase;
let redis: TestRedis;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: pg_locks only. */
let migrator: Kysely<PlatformDatabase>;
let api: TestApp;
const tenantId = newId("ten");
const orders = new SupplierOrdersRepository();

const tx = <T>(run: (trx: TenantTransaction) => Promise<T>): Promise<T> => tenantTx(tenantDb, SCHEMA, run);

/** The tenant of a request of `tenant_alpha`, as the tenant guard sets it. */
function tenantOf(requestId: string): RequestTenant {
  return {
    tenantId,
    key: "alpha",
    schemaName: SCHEMA,
    environment: "test",
    caller: { type: "anonymous", id: "anonymous" },
    actor: { type: "system", id: null },
    requestId,
  };
}

/** `run` in a TenantTx transaction of the API graph, in a request context of `tenant_alpha`. */
function inApi<T>(run: (trx: TenantTransaction) => Promise<T>): Promise<T> {
  const requestId = `obe143-${randomBytes(4).toString("hex")}`;
  return api.app
    .get(TenantContext, { strict: false })
    .run(tenantOf(requestId), () => api.app.get(TenantTx, { strict: false }).run(run));
}

interface PendingBooking {
  readonly id: string;
  readonly reference: string;
  readonly email: string;
}

/** A pending booking of the fake source, as checkout.complete writes it before the order. */
async function insertPendingBooking(): Promise<PendingBooking> {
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
        supplier: FAKE_SUPPLIER,
        trip_type: "one_way",
        origin_iata: "LHR",
        destination_iata: "JFK",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 8 * 60 * 60_000),
        currency: "EUR",
        net_amount: "100.00",
        total_amount: "115.00",
        amount_paid: "0.00",
        contact_email: email,
        lead_last_name: "SAMPLE",
      })
      .execute(),
  );
  return { id, reference, email };
}

/**
 * The booking's flight order row, as OBE-169's completion inserts it before the order is sent; the write-ahead mark it
 * then sets (`order_write_ahead_at`) is left out, since the held confirmation reads of this row only that it exists.
 */
async function insertOrderRow(bookingId: string): Promise<void> {
  await tx((trx) =>
    orders.insertOrder(trx, {
      bookingId,
      supplier: FAKE_SUPPLIER,
      supplyId: null,
      kind: "flight",
      now: new Date(),
    }),
  );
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

/** The record step of the fake source's order on the pending booking, with the option `ticketing` when given. */
async function record(booking: PendingBooking, ticketing?: TicketingCapability): Promise<void> {
  const rows = checkoutRows(booking.email);
  await inApi(async (trx) => {
    const repository = api.app.get(BookingsRepository, { strict: false });
    const row = await repository.booking(trx, booking.id, true);
    const settings = await repository.settings(trx);
    if (row === undefined || settings === undefined) {
      throw new Error("the booking or the settings are missing");
    }
    await api.app.get(OrderRecorder, { strict: false }).record(trx, {
      schema: SCHEMA,
      tenantKey: "alpha",
      booking: row,
      order: fakeOrder(),
      travelers: rows.travelers.map((traveler) => ({ row: traveler, documents: [], discounts: [] })),
      contacts: rows.contacts,
      remarks: [],
      settings,
      policy: "issue_after_payment",
      issueRequested: false,
      locale: "en",
      actor: { type: "system", id: null },
      requestId: `obe143-record-${randomBytes(4).toString("hex")}`,
      supplierRequestId: null,
      now: new Date(),
      ...(ticketing === undefined ? {} : { ticketing }),
    });
  });
}

/** The second entry for the booking in `trx`: ticketing accepted (OBE-178 calls it). */
function release(trx: TenantTransaction, bookingId: string): Promise<boolean> {
  return api.app.get(OrderRecorder, { strict: false }).releaseConfirmation(trx, {
    tenantKey: "alpha",
    bookingId,
    locale: "en",
    actor: { type: "system", id: null },
    requestId: `obe143-release-${randomBytes(4).toString("hex")}`,
    supplierRequestId: null,
    now: new Date(),
  });
}

/** The booking's events and e-mails, oldest first. */
async function stored(bookingId: string) {
  return await tx(async (trx) => ({
    booking: await trx
      .selectFrom("bookings")
      .select(["status", "ticketing_status", "version"])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
    segments: await trx
      .selectFrom("booking_segments")
      .select(["carrier_code", "flight_number", "departure_iata", "arrival_iata"])
      .where("booking_id", "=", bookingId)
      .execute(),
    travelers: await trx
      .selectFrom("booking_travelers")
      .select(["first_name", "last_name"])
      .where("booking_id", "=", bookingId)
      .execute(),
    events: await trx
      .selectFrom("booking_events")
      .select(["type", "status_from", "status_to", "summary", "data", "visible_to_customer"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
    emails: await trx
      .selectFrom("notifications")
      .select(["template_key", "recipient", "locale", "payload", "dedupe_key"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .execute(),
  }));
}

/** The traveller's view of the booking: the ticketing message of bookings.get and getTicketingStatus, the events. */
async function travellerView(bookingId: string) {
  return await inApi(async (trx) => {
    api.app.get(BookingAccessContext, { strict: false }).set({ bookingId, via: "booking_token" });
    const repository = api.app.get(BookingsRepository, { strict: false });
    const booking = await repository.booking(trx, bookingId);
    if (booking === undefined) {
      throw new Error("the booking is missing");
    }
    const children = await repository.children(trx, bookingId);
    const customer = api.app.get(CustomerBookingsService, { strict: false });
    const status = await customer.ticketingStatus(bookingId, false);
    const events = await customer.events(bookingId, {});
    return {
      held: booking.confirmationHeld,
      bookingMessage: toBooking({
        booking,
        children,
        travelers: [],
        payments: [],
        policy: "issue_after_payment",
        minorUnits: 2,
        now: new Date(),
      }).ticketing.message,
      statusMessage: status.message,
      eventTypes: events.data.map((event) => event.type),
    };
  });
}

/**
 * Resolves once a backend of this test's database waits for a lock that another holds: an ungranted lock in pg_locks of
 * a session of this database.
 */
async function aLockWaiter(): Promise<void> {
  const deadline = Date.now() + 4_000;
  for (;;) {
    const { rows } = await sql<{ waiting: number }>`
      SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks l
      JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`.execute(migrator);
    if ((rows[0]?.waiting ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("no transaction waited for the held row lock within 4 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 1,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  await tx(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
  });
  api = await createTestApp({ database: db, redis });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

describe("the record step with the option of a source that tickets later (OBE-143 steps 1 and 2)", () => {
  it("[OBE-143] records the booking and its children, queues no booking.confirmed, writes no booking.created and reads 'finalising'", async () => {
    const booking = await insertPendingBooking();
    await insertOrderRow(booking.id);

    await record(booking, TICKETS_LATER);

    const rows = await stored(booking.id);
    expect(rows.booking).toMatchObject({ status: "confirmed", ticketing_status: "pending" });
    expect(rows.segments).toEqual([
      { carrier_code: "ZZ", flight_number: "100", departure_iata: "LHR", arrival_iata: "JFK" },
    ]);
    expect(rows.travelers).toEqual([{ first_name: "TESTA", last_name: "SAMPLE" }]);
    expect(rows.emails).toEqual([]);
    expect(rows.events).toEqual([]);
    expect(await travellerView(booking.id)).toEqual({
      held: true,
      bookingMessage: FINALISING,
      statusMessage: FINALISING,
      eventTypes: [],
    });
  });

  it("[OBE-143] holds nothing back for a capability that is not tickets later, paid from a supplier balance", async () => {
    for (const ticketing of [
      { ...TICKETS_LATER, payment: "agency" as const },
      { ...TICKETS_LATER, issuance: "now" as const },
    ]) {
      const booking = await insertPendingBooking();
      await insertOrderRow(booking.id);

      await record(booking, ticketing);

      const rows = await stored(booking.id);
      expect(rows.emails.map((email) => email.template_key)).toEqual(["booking.confirmed"]);
      expect(rows.events.map((event) => event.type)).toEqual(["booking.created"]);
      expect((await travellerView(booking.id)).held).toBe(false);
    }
  });

  it("[OBE-143] ends the hold only with a booking.created event visible to the customer", async () => {
    const booking = await insertPendingBooking();
    await insertOrderRow(booking.id);
    await record(booking, TICKETS_LATER);
    // A staff-only booking.created event (none is written today) does not end the hold: the fact reads the visible one.
    await tx((trx) =>
      trx
        .insertInto("booking_events")
        .values({
          id: newId("evt"),
          booking_id: booking.id,
          type: "booking.created",
          actor_type: "system",
          summary: "A staff-only note.",
          visible_to_customer: false,
        })
        .execute(),
    );

    expect(await travellerView(booking.id)).toMatchObject({ held: true, statusMessage: FINALISING });
    expect(await inApi((trx) => release(trx, booking.id))).toBe(true);
    const rows = await stored(booking.id);
    expect(rows.events.map((event) => [event.type, event.visible_to_customer])).toEqual([
      ["booking.created", false],
      ["booking.created", true],
    ]);
    expect((await travellerView(booking.id)).held).toBe(false);
  });
});

describe("the second entry: ticketing accepted (OBE-143 step 3)", () => {
  it("[OBE-143] queues the held-back e-mail and writes the event once; called again it changes nothing", async () => {
    const booking = await insertPendingBooking();
    await insertOrderRow(booking.id);
    await record(booking, TICKETS_LATER);
    // The e-mail the record step queues for the same order without the option.
    const twin = await insertPendingBooking();
    await record(twin);
    const twinEmail = (await stored(twin.id)).emails[0];

    expect(await inApi((trx) => release(trx, booking.id))).toBe(true);

    const once = await stored(booking.id);
    expect(once.events).toEqual([
      {
        type: "booking.created",
        status_from: "pending",
        status_to: "confirmed",
        summary: `Booking ${booking.reference} confirmed.`,
        data: { recordLocator: null, issueRequested: false },
        visible_to_customer: true,
      },
    ]);
    expect(once.emails).toHaveLength(1);
    expect(once.emails[0]).toMatchObject({
      template_key: "booking.confirmed",
      recipient: booking.email,
      locale: "en",
      dedupe_key: `booking.confirmed:${booking.id}`,
      payload: {
        booking: {
          reference: booking.reference,
          url: expect.stringContaining(`/booking.html?id=${booking.id}`) as unknown,
        },
      },
    });
    // The same e-mail as without the option, from the stored rows: only the booking's own reference and link differ.
    const sameAs = (payload: unknown) => {
      const {
        reference: _reference,
        url: _url,
        ...rest
      } = (payload as { booking: Record<string, unknown> }).booking;
      return rest;
    };
    expect(sameAs(once.emails[0]?.payload)).toEqual(sameAs(twinEmail?.payload));
    expect(once.emails[0]?.template_key).toBe(twinEmail?.template_key);
    expect(once.booking.status).toBe("confirmed");
    expect(await travellerView(booking.id)).toEqual({
      held: false,
      bookingMessage: CONFIRMED,
      statusMessage: CONFIRMED,
      eventTypes: ["booking.created"],
    });

    // A repeated call: nothing more.
    expect(await inApi((trx) => release(trx, booking.id))).toBe(false);
    expect(await stored(booking.id)).toEqual(once);
  });

  it("[OBE-143] releases once when two calls run at once: the second waits on the booking's row lock", async () => {
    const booking = await insertPendingBooking();
    await insertOrderRow(booking.id);
    await record(booking, TICKETS_LATER);

    let firstDone!: () => void;
    const firstReleased = new Promise<void>((resolve) => (firstDone = resolve));
    const first = inApi(async (trx) => {
      const answer = await release(trx, booking.id);
      firstDone();
      // The first transaction stays open, holding the booking's row lock, until the second waits for it.
      await aLockWaiter();
      return answer;
    });
    await firstReleased;
    const second = inApi((trx) => release(trx, booking.id));

    expect(await Promise.all([first, second])).toEqual([true, false]);
    const rows = await stored(booking.id);
    expect(rows.events.map((event) => event.type)).toEqual(["booking.created"]);
    expect(rows.emails.map((email) => email.dedupe_key)).toEqual([`booking.confirmed:${booking.id}`]);
  });
});

describe("a source that tickets at once (OBE-143 step 4)", () => {
  it("[OBE-143] records the confirmation as before, and the second entry changes nothing", async () => {
    for (const ticketing of [undefined, AMADEUS_CAPABILITIES.ticketing, FAKE_CAPABILITIES.ticketing]) {
      const booking = await insertPendingBooking();

      await record(booking, ticketing);

      const recorded = await stored(booking.id);
      expect(recorded.events.map((event) => event.type)).toEqual(["booking.created"]);
      expect(recorded.emails.map((email) => email.dedupe_key)).toEqual([`booking.confirmed:${booking.id}`]);
      expect(await travellerView(booking.id)).toEqual({
        held: false,
        bookingMessage: CONFIRMED,
        statusMessage: CONFIRMED,
        eventTypes: ["booking.created"],
      });

      expect(await inApi((trx) => release(trx, booking.id))).toBe(false);
      expect(await stored(booking.id)).toEqual(recorded);
    }
  });

  it("[OBE-143] leaves a booking with an order row recorded without the option confirmed, and a pending one alone", async () => {
    // An order row and a booking.created event: not held back (a source paid from a supplier balance before OBE-178).
    const recorded = await insertPendingBooking();
    await insertOrderRow(recorded.id);
    await record(recorded);
    expect((await travellerView(recorded.id)).held).toBe(false);
    expect(await inApi((trx) => release(trx, recorded.id))).toBe(false);
    expect((await stored(recorded.id)).events.map((event) => event.type)).toEqual(["booking.created"]);

    // A pending booking with its order row (the write-ahead before the order): the fact holds, but the traveller still
    // reads the pending sentence, and the second entry writes nothing.
    const pending = await insertPendingBooking();
    await insertOrderRow(pending.id);
    expect(await travellerView(pending.id)).toMatchObject({
      held: true,
      bookingMessage: "We are confirming your booking with the airline.",
    });
    expect(await inApi((trx) => release(trx, pending.id))).toBe(false);
    expect(await stored(pending.id)).toMatchObject({
      events: [],
      emails: [],
      booking: { status: "pending" },
    });

    // Without an order row (an Amadeus booking never has one) nothing is held back.
    const withoutOrder = await insertPendingBooking();
    expect((await travellerView(withoutOrder.id)).held).toBe(false);
  });
});
