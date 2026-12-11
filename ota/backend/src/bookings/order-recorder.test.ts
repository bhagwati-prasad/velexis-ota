// The record step's write of the order (OBE-125; order-recorder.ts `OrderRecorder.record`, supplier-order.ts): the
// booking row it updates holds the Flight Order id in `amadeus_order_id` and in `supplier_order_ref`, so a booking of
// this release has its order by `hasSupplierOrder` without the fallback that OBE-215 removes. Everything around the
// update is a stand-in: the repository records the update, the outbox and the document requests accept everything, and
// the order has no tickets and no travellers, so no document is sealed and no e-ticket e-mail is queued. The whole
// record step against PostgreSQL is test/integration/bookings.
//
// OBE-127: the record step takes the neutral order (supply/interface/orders.ts). An Amadeus order reaches it through
// the adapter's step `neutralOrderOf`; an order of the fake source has no record locator and an explicit pay-by time,
// and the record step stores its reference, snapshot and pay-by time as given, reading no supplier field and
// redacting nothing. order-recorder.ts still exports `readCreatedOrder` and the names that moved with it, the adapter's
// own functions (the re-export of step 4). The whole record step of both orders against PostgreSQL is
// test/integration/supply/order-recorder.int.test.ts.
//
// OBE-143: the held-back confirmation. The ticketing capability of the order's source decides it (`holdsConfirmation`:
// tickets later, paid from a supplier balance), never a supplier's name; with it the record step queues no
// `booking.confirmed` e-mail and writes no `booking.created` event, and the second entry `releaseConfirmation` takes
// the booking's row lock, reads the booking again and writes both only while the confirmation is held back (the stored
// fact `BookingRow.confirmationHeld`). `ticketingMessageOf` answers "We are finalising your booking." while it is held
// back and keeps its other sentences. Against PostgreSQL, with a repeated and a concurrent call:
// test/integration/supply/held-confirmation.int.test.ts.
//
// OBE-217: the offer ids of the booking as an answer (`toBooking`, `orderOfferIdsOf`). For a Velexis source the
// segments and the airline records answer each offer's position in the order, never the supplier's offer reference
// the record step stores (`segmentPlansOf`); an own source answers the stored ids as before. Through checkout, the
// booking reads and the cancellation against PostgreSQL: test/integration/supply/velexis-offer-ids.int.test.ts.
import type { ConfigService } from "@nestjs/config";
import type { TenantSchema } from "@velexis/db";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import type { IdGenerator } from "../common/ids";
import type { SharedConfig } from "../config";
import type { DocumentRequests } from "../documents/documents.processor";
import type { OutboxService } from "../notifications/outbox.service";
import { AMADEUS_CAPABILITIES } from "../supply/adapters/amadeus/amadeus.adapter";
import * as orderReader from "../supply/adapters/amadeus/order-reader";
import { neutralOrderOf, readCreatedOrder } from "../supply/adapters/amadeus/order-reader";
import type { TicketingCapability } from "../supply/interface";
import { FAKE_CAPABILITIES, FAKE_SUPPLIER, fakeOrder } from "../../test/supply/fake-adapter";
import type { TenantContext } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { toTicketingStatus } from "./bookings.mapper";
import type {
  BookingChildren,
  BookingRow,
  BookingSegmentRow,
  BookingSettingsRow,
  BookingsRepository,
} from "./bookings.repository";
import * as orderRecorder from "./order-recorder";
import {
  holdsConfirmation,
  OrderRecorder,
  orderOfferIdsOf,
  segmentPlansOf,
  ticketingMessageOf,
  toBooking,
  type BookingTravelerDocuments,
  type RecordOrderInput,
  type ReleaseConfirmationInput,
} from "./order-recorder";
import { AMADEUS_SUPPLIER, hasSupplierOrder, supplierOrderRefOf } from "./supplier-order";

const NOW = new Date("2026-11-28T10:00:00.000Z");
const TRX = {} as TenantTransaction;

/** A collaborator the record step of an order without travellers or tickets never reaches. */
const unreached = new Proxy(
  {},
  {
    get: (_target, name) => {
      throw new Error(`not reached in this case: ${String(name)}`);
    },
  },
) as never;

/** The pending booking the record step completes (the columns it reads). */
const PENDING = {
  id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  reference: "VXAAAAAA",
  status: "pending",
  supplier: AMADEUS_SUPPLIER,
  supplierOrderRef: null,
  amadeusOrderId: null,
  customerId: null,
  contactEmail: "traveller@example.com",
  totalAmount: "440.00",
  currency: "EUR",
  queuingOfficeId: "NCE1A0950",
  ownerOfficeId: "NCE1A0950",
  validatingCarrier: null,
} as unknown as BookingRow;

const SETTINGS: BookingSettingsRow = {
  ticketingPolicy: "issue_after_payment",
  paymentTiming: "pay_now",
  timeZone: "Europe/Paris",
  bookingQueueNumber: null,
  bookingQueueCategory: 0,
  defaultLocale: "en",
};

function harness() {
  const updateBooking = vi.fn((_trx: TenantTransaction, _id: string, _values: Record<string, unknown>) =>
    Promise.resolve(),
  );
  const instants = vi.fn((_trx: TenantTransaction, locals: readonly unknown[]) =>
    Promise.resolve(locals.map(() => NOW)),
  );
  const insertChildren = vi.fn(
    (
      _trx: TenantTransaction,
      _children: {
        readonly associatedRecords: readonly unknown[];
        readonly tickets: readonly Record<string, unknown>[];
      },
    ) => Promise.resolve(),
  );
  const insertEvent = vi.fn((_trx: TenantTransaction, _event: Record<string, unknown>) => Promise.resolve());
  const enqueue = vi.fn((_trx: TenantTransaction, _message: Record<string, unknown>) => Promise.resolve());
  const repository = {
    airportTimeZones: vi.fn(() => Promise.resolve(new Map<string, string>())),
    instants,
    insertChildren,
    insertEvent,
    updateBooking,
  };
  let sequence = 0;
  const recorder = new OrderRecorder(
    repository as unknown as BookingsRepository,
    unreached as BookingTravelerDocuments, // no traveller to seal
    { enqueue } as unknown as OutboxService,
    {
      newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}`,
    } as unknown as IdGenerator,
    { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    { get: () => "example.test" } as unknown as ConfigService<SharedConfig, true>,
    { afterBookingEvent: vi.fn(() => Promise.resolve()) } as unknown as DocumentRequests,
    unreached as TenantContext, // no e-ticket e-mail
  );
  return { recorder, updateBooking, instants, insertChildren, insertEvent, enqueue };
}

/** The record step's input for `order` on `booking`, in Europe/Paris (SETTINGS). */
function inputOf(booking: BookingRow, order: RecordOrderInput["order"]): RecordOrderInput {
  return {
    schema: "tenant_alpha" as TenantSchema,
    tenantKey: "alpha",
    booking,
    order,
    travelers: [],
    contacts: [],
    remarks: [],
    settings: SETTINGS,
    policy: "issue_after_payment",
    issueRequested: false,
    locale: "en",
    actor: { type: "system", id: null },
    requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    supplierRequestId: null,
    now: NOW,
  };
}

/** The pending booking of the fake source. */
const PENDING_FAKE = { ...PENDING, supplier: FAKE_SUPPLIER } as BookingRow;

/** The one update of the booking row. */
function updated(h: ReturnType<typeof harness>): Record<string, unknown> {
  expect(h.updateBooking).toHaveBeenCalledOnce();
  return h.updateBooking.mock.calls[0]?.[2] ?? {};
}

describe("the record step's write of the order (OBE-125)", () => {
  it("[OBE-125] writes the Flight Order id in amadeus_order_id and in supplier_order_ref", async () => {
    const order = readCreatedOrder(buildCreatedOrderBody());
    if (order === undefined) {
      throw new Error("the fixture's order does not read");
    }
    const h = harness();

    await h.recorder.record(TRX, {
      schema: "tenant_alpha" as TenantSchema,
      tenantKey: "alpha",
      booking: PENDING,
      // The record step takes the neutral order since OBE-127: the adapter's step makes it of the Amadeus order.
      order: neutralOrderOf(order),
      travelers: [],
      contacts: [],
      remarks: [],
      settings: SETTINGS,
      policy: "issue_after_payment",
      issueRequested: false,
      locale: "en",
      actor: { type: "system", id: null },
      requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      supplierRequestId: null,
      now: NOW,
    });

    expect(h.updateBooking).toHaveBeenCalledOnce();
    const [, id, values] = h.updateBooking.mock.calls[0] ?? [];
    expect(id).toBe(PENDING.id);
    expect(values).toMatchObject({ amadeus_order_id: order.id, supplier_order_ref: order.id });
    // The booking as written has its order by the rule, without the fallback to amadeus_order_id.
    const written = {
      supplier: PENDING.supplier,
      supplierOrderRef: values?.["supplier_order_ref"] as string | null,
      amadeusOrderId: null,
    };
    expect(hasSupplierOrder(written)).toBe(true);
    expect(supplierOrderRefOf(written)).toBe(order.id);
  });
});

describe("the record step of a neutral order (OBE-127 step 3)", () => {
  it("[OBE-127] stores the fake source's reference, its snapshot as given and its pay-by instant, without a record locator", async () => {
    const h = harness();
    // A snapshot the record step must not touch: a document number in full, which the shared redactor would mask.
    const order = fakeOrder({ snapshot: { supplier: FAKE_SUPPLIER, documents: [{ number: "X98765432" }] } });

    await h.recorder.record(TRX, inputOf(PENDING_FAKE, order));

    const values = updated(h);
    expect(values).toMatchObject({
      supplier_order_ref: order.supplierOrderRef,
      record_locator: null,
      origin_system_code: null,
      // The booking keeps its own offices: the fake order gives none.
      queuing_office_id: PENDING.queuingOfficeId,
      owner_office_id: PENDING.ownerOfficeId,
      ticketing_deadline_at: new Date("2027-02-26T12:00:00Z"),
      ticketing_agreement: null,
      automated_process: "[]",
      form_of_payments: "[]",
      form_of_identifications: "[]",
      order_snapshot: JSON.stringify(order.snapshot),
      order_dictionaries: null,
      validating_carrier: "ZZ",
    });
    // Only an Amadeus booking holds its order in amadeus_order_id too.
    expect(values).not.toHaveProperty("amadeus_order_id");
    // The pay-by instant is not read in the OTA's time zone: the only instants asked for are the segment's two.
    expect(h.instants).toHaveBeenCalledOnce();
    expect(h.instants.mock.calls[0]?.[1]).toHaveLength(2);
    expect(h.insertChildren.mock.calls[0]?.[1].associatedRecords).toEqual([]);
    const created = h.insertEvent.mock.calls
      .map(([, event]) => event)
      .find((event) => event["type"] === "booking.created");
    expect(created).toMatchObject({
      summary: `Booking ${PENDING.reference} confirmed.`,
      data: JSON.stringify({ recordLocator: null, issueRequested: false }),
    });
    const [, email] = h.enqueue.mock.calls[0] ?? [];
    expect(email).toMatchObject({
      templateKey: "booking.confirmed",
      data: { booking: { recordLocator: "" } },
    });
  });

  it("[OBE-127] reads a local pay-by time in the OTA's time zone", async () => {
    const h = harness();
    const order = fakeOrder({ payBy: { kind: "local", at: "2027-02-25T18:00:00" } });

    await h.recorder.record(TRX, inputOf(PENDING_FAKE, order));

    expect(h.instants.mock.calls.map(([, locals]) => locals)).toContainEqual([
      { local: "2027-02-25T18:00:00", zone: SETTINGS.timeZone },
    ]);
    expect(updated(h)["ticketing_deadline_at"]).toBe(NOW);
  });

  it("[OBE-127] stores no deadline without a pay-by time, and refuses a pay-by instant that does not read", async () => {
    const none = harness();
    await none.recorder.record(TRX, inputOf(PENDING_FAKE, fakeOrder({ payBy: null })));
    expect(updated(none)["ticketing_deadline_at"]).toBeNull();

    const broken = harness();
    await expect(
      broken.recorder.record(
        TRX,
        inputOf(PENDING_FAKE, fakeOrder({ payBy: { kind: "instant", at: "soon" } })),
      ),
    ).rejects.toThrow("the order's pay-by time is not an instant");
    expect(broken.updateBooking).not.toHaveBeenCalled();
  });

  it.each([
    // No offset: `new Date` would read it in the process's time zone.
    [{ kind: "instant", at: "2027-02-26T12:00:00" }, "the order's pay-by time is not an instant"],
    [{ kind: "instant", at: "2027-02-26" }, "the order's pay-by time is not an instant"],
    // An offset: PostgreSQL's `::timestamp` would drop it in silence.
    [{ kind: "local", at: "2027-02-26T12:00:00Z" }, "the order's pay-by time is not a local date-time"],
    [{ kind: "local", at: "2027-02-26T12:00:00+05:30" }, "the order's pay-by time is not a local date-time"],
    [{ kind: "local", at: "2027-02-26" }, "the order's pay-by time is not a local date-time"],
  ] as const)("[OBE-127] refuses the pay-by time %o before any write", async (payBy, message) => {
    const h = harness();

    await expect(h.recorder.record(TRX, inputOf(PENDING_FAKE, fakeOrder({ payBy })))).rejects.toThrow(
      message,
    );

    // Only the segment's local times were read in a time zone, never the pay-by time.
    expect(h.instants.mock.calls.flatMap(([, locals]) => locals)).not.toContainEqual(
      expect.objectContaining({ local: payBy.at }),
    );
    expect(h.insertChildren).not.toHaveBeenCalled();
    expect(h.updateBooking).not.toHaveBeenCalled();
  });

  it("[OBE-127] reads a pay-by instant with an offset as that instant", async () => {
    const h = harness();

    await h.recorder.record(
      TRX,
      inputOf(PENDING_FAKE, fakeOrder({ payBy: { kind: "instant", at: "2027-02-26T13:00:00.250+01:00" } })),
    );

    expect(updated(h)["ticketing_deadline_at"]).toEqual(new Date("2027-02-26T12:00:00.250Z"));
  });

  it("[OBE-127] stores each ticket's details and the forms of identification as given: it redacts nothing", async () => {
    const h = harness();
    // Values that the shared redactor and the cut to the last 4 would change: a document number in full.
    const details = { documentType: "EMD", documents: [{ number: "X98765432" }] };
    const formsOfIdentification = [{ identificationType: "PASSPORT", number: "X98765432" }];
    // An EMD, not an e-ticket: the order stays unticketed, so no e-ticket e-mail is reached.
    const order = fakeOrder({
      tickets: [
        {
          documentType: "EMD",
          documentNumber: "1720000000001",
          documentStatus: "ISSUED",
          travelerId: "1",
          segmentIds: [],
          details,
        },
      ],
      formsOfIdentification,
    });

    await h.recorder.record(TRX, inputOf(PENDING_FAKE, order));

    expect(updated(h)["form_of_identifications"]).toBe(JSON.stringify(formsOfIdentification));
    expect(h.insertChildren.mock.calls[0]?.[1].tickets).toMatchObject([
      { document_type: "EMD", document_number: "1720000000001", details: JSON.stringify(details) },
    ]);
  });

  it("[OBE-127] stores an Amadeus order's record locator, associated records and offices as the adapter gives them", async () => {
    const order = readCreatedOrder(buildCreatedOrderBody({ recordLocator: "AB12CD" }));
    if (order === undefined) {
      throw new Error("the fixture's order does not read");
    }
    const h = harness();

    await h.recorder.record(TRX, inputOf(PENDING, neutralOrderOf(order)));

    expect(updated(h)).toMatchObject({
      amadeus_order_id: order.id,
      supplier_order_ref: order.id,
      record_locator: "AB12CD",
      origin_system_code: "GDS",
      queuing_office_id: "NCE1A0955",
      ticketing_agreement: JSON.stringify({ option: "CONFIRM" }),
      automated_process: JSON.stringify(order.automatedProcess),
    });
    expect(h.insertChildren.mock.calls[0]?.[1].associatedRecords).toMatchObject([
      { reference: "AB12CD", origin_system_code: "GDS", flight_offer_id: "2", is_primary: true },
    ]);
    const created = h.insertEvent.mock.calls
      .map(([, event]) => event)
      .find((event) => event["type"] === "booking.created");
    expect(created).toMatchObject({
      summary: `Booking ${PENDING.reference} confirmed by the airline (record locator AB12CD).`,
    });
  });
});

describe("order-recorder.ts's re-export of the Amadeus order reader (OBE-127 step 4, removed by OBE-141 step 3)", () => {
  it("[OBE-141] no longer exports readCreatedOrder and the names that moved with it: the adapter's own are the only ones", () => {
    for (const name of ["readCreatedOrder", "ticketsOf", "deadlineLocalOf"] as const) {
      expect(orderRecorder).not.toHaveProperty(name);
      expect(orderReader[name]).toBeTypeOf("function");
    }
  });
});

// ---- OBE-143: the held-back confirmation ---------------------------------------------------------------------------

/** Tickets later, paid from a supplier balance: the capability that holds the confirmation back (A34). */
const TICKETS_LATER: TicketingCapability = {
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: false,
};

/** The record step's booking events by type. */
const eventTypes = (h: ReturnType<typeof harness>): unknown[] =>
  h.insertEvent.mock.calls.map(([, event]) => event["type"]);

describe("the option of a source that tickets later (OBE-143 steps 1, 2 and 4)", () => {
  it("[OBE-143] holds the confirmation back for the capability tickets later, paid from a supplier balance, only", () => {
    expect(holdsConfirmation(TICKETS_LATER)).toBe(true);
    // Each half alone, the capability of a source that tickets at once, and no capability: as before.
    expect(holdsConfirmation({ ...TICKETS_LATER, payment: "agency" })).toBe(false);
    expect(holdsConfirmation({ ...TICKETS_LATER, issuance: "now" })).toBe(false);
    expect(holdsConfirmation(AMADEUS_CAPABILITIES.ticketing)).toBe(false);
    expect(holdsConfirmation(FAKE_CAPABILITIES.ticketing)).toBe(false);
    expect(holdsConfirmation(undefined)).toBe(false);
  });

  it("[OBE-143] records the booking and its children as before, but queues no booking.confirmed and writes no booking.created", async () => {
    const held = harness();
    const asBefore = harness();
    const order = fakeOrder();

    await held.recorder.record(TRX, { ...inputOf(PENDING_FAKE, order), ticketing: TICKETS_LATER });
    await asBefore.recorder.record(TRX, inputOf(PENDING_FAKE, order));

    expect(held.enqueue).not.toHaveBeenCalled();
    expect(eventTypes(held)).not.toContain("booking.created");
    // The booking row and its children are written as without the option (the ids come from the same sequence).
    expect(updated(held)).toEqual(updated(asBefore));
    expect(held.insertChildren.mock.calls[0]?.[1]).toEqual(asBefore.insertChildren.mock.calls[0]?.[1]);
    // Without the option the confirmation and its event are there.
    expect(asBefore.enqueue).toHaveBeenCalledOnce();
    expect(asBefore.enqueue.mock.calls[0]?.[1]).toMatchObject({
      templateKey: "booking.confirmed",
      dedupeKey: `booking.confirmed:${PENDING.id}`,
    });
    expect(eventTypes(asBefore)).toEqual(["booking.created"]);
  });

  it("[OBE-143] writes the record step's other events as without the option", async () => {
    const held = harness();
    const asBefore = harness();
    const order = fakeOrder();
    // An issue asked with the order that came back without tickets: the staff-only booking.ticketing_failed.
    const issued = { ...inputOf(PENDING_FAKE, order), issueRequested: true };

    await held.recorder.record(TRX, { ...issued, ticketing: TICKETS_LATER });
    await asBefore.recorder.record(TRX, issued);

    expect(eventTypes(asBefore)).toEqual(["booking.created", "booking.ticketing_failed"]);
    expect(eventTypes(held)).toEqual(["booking.ticketing_failed"]);
    // The same event, but for its id (each harness has its own sequence of ids).
    const { id: _held, ...heldEvent } = held.insertEvent.mock.calls[0]?.[1] ?? {};
    const { id: _before, ...eventBefore } = asBefore.insertEvent.mock.calls[1]?.[1] ?? {};
    expect(heldEvent).toEqual(eventBefore);
    expect(updated(held)).toMatchObject({
      ticketing_status: "failed",
      ticketing_error_code: "TICKETING_FAILED",
    });
  });

  it("[OBE-143] changes nothing for the capability of a source that tickets at once", async () => {
    const amadeus = harness();
    const none = harness();
    const order = readCreatedOrder(buildCreatedOrderBody());
    if (order === undefined) {
      throw new Error("the fixture's order does not read");
    }

    await amadeus.recorder.record(TRX, {
      ...inputOf(PENDING, neutralOrderOf(order)),
      ticketing: AMADEUS_CAPABILITIES.ticketing,
    });
    await none.recorder.record(TRX, inputOf(PENDING, neutralOrderOf(order)));

    expect(amadeus.enqueue.mock.calls).toEqual(none.enqueue.mock.calls);
    expect(amadeus.insertEvent.mock.calls).toEqual(none.insertEvent.mock.calls);
    expect(eventTypes(amadeus)).toContain("booking.created");
    expect(amadeus.enqueue).toHaveBeenCalledOnce();
  });
});

/** A recorded booking of the fake source whose confirmation is held back, as BookingsRepository.booking reads it. */
const HELD = {
  ...PENDING_FAKE,
  status: "confirmed",
  ticketingStatus: "pending",
  recordLocator: null,
  issueRequested: false,
  confirmationHeld: true,
} as BookingRow;

const STORED_CHILDREN = {
  travelers: [{ firstName: "TESTA", lastName: "SAMPLE" }],
  contacts: [
    { isPrimary: false, email: "other@example.com", firstName: "OTHER", lastName: "CONTACT" },
    { isPrimary: true, email: "primary@example.com", firstName: "TESTA", lastName: "SAMPLE" },
  ],
  segments: [
    {
      departureIata: "MAD",
      arrivalIata: "ORY",
      departureLocal: "2027-02-26T08:00:00",
      arrivalLocal: "2027-02-26T10:05:00",
      carrierCode: "ZZ",
      flightNumber: "123",
    },
  ],
  tickets: [],
  remarks: [],
  associatedRecords: [],
} as unknown as BookingChildren;

const RELEASE: ReleaseConfirmationInput = {
  tenantKey: "alpha",
  bookingId: HELD.id,
  locale: "en",
  actor: { type: "system", id: null },
  requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9V",
  supplierRequestId: null,
  now: NOW,
};

/** The second entry around stand-ins: `booking` answers the rows given, in turn (the locked read, then the re-read). */
function releaseHarness(...rows: Array<BookingRow | undefined>) {
  const reads = [...rows];
  const booking = vi.fn((_trx: TenantTransaction, _id: string, _lock?: boolean) =>
    Promise.resolve(reads.shift()),
  );
  const children = vi.fn(() => Promise.resolve(STORED_CHILDREN));
  const insertEvent = vi.fn((_trx: TenantTransaction, _event: Record<string, unknown>) => Promise.resolve());
  const enqueue = vi.fn((_trx: TenantTransaction, _message: Record<string, unknown>) => Promise.resolve());
  const recorder = new OrderRecorder(
    { booking, children, insertEvent } as unknown as BookingsRepository,
    unreached as BookingTravelerDocuments,
    { enqueue } as unknown as OutboxService,
    { newId: (prefix: string) => `${prefix}_${"1".padStart(26, "0")}` } as unknown as IdGenerator,
    { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    { get: () => "example.test" } as unknown as ConfigService<SharedConfig, true>,
    { afterBookingEvent: vi.fn(() => Promise.resolve()) } as unknown as DocumentRequests,
    unreached as TenantContext,
  );
  return { recorder, booking, children, insertEvent, enqueue };
}

describe("the second entry: ticketing accepted (OBE-143 step 3)", () => {
  it("[OBE-143] takes the booking's row lock first, then reads it again, and releases a held confirmation once", async () => {
    const h = releaseHarness(HELD, HELD);

    await expect(h.recorder.releaseConfirmation(TRX, RELEASE)).resolves.toBe(true);

    expect(h.booking.mock.calls.map(([, id, lock]) => [id, lock === true])).toEqual([
      [HELD.id, true],
      [HELD.id, false],
    ]);
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.enqueue.mock.calls[0]?.[1]).toEqual({
      templateKey: "booking.confirmed",
      to: "primary@example.com",
      locale: "en",
      customerId: null,
      bookingId: HELD.id,
      dedupeKey: `booking.confirmed:${HELD.id}`,
      data: {
        booking: {
          reference: HELD.reference,
          recordLocator: "",
          url: `https://alpha.example.test/booking.html?id=${HELD.id}`,
          total: { amount: "440.00", currency: "EUR" },
          contact: { firstName: "TESTA", lastName: "SAMPLE" },
          travellers: [{ firstName: "TESTA", lastName: "SAMPLE" }],
          segments: [
            {
              origin: "MAD",
              destination: "ORY",
              departureAt: "2027-02-26T08:00:00",
              arrivalAt: "2027-02-26T10:05:00",
              carrierCode: "ZZ",
              flightNumber: "123",
            },
          ],
        },
      },
    });
    expect(h.insertEvent).toHaveBeenCalledOnce();
    expect(h.insertEvent.mock.calls[0]?.[1]).toMatchObject({
      booking_id: HELD.id,
      type: "booking.created",
      status_from: "pending",
      status_to: "confirmed",
      summary: `Booking ${HELD.reference} confirmed.`,
      data: JSON.stringify({ recordLocator: null, issueRequested: false }),
      visible_to_customer: true,
      request_id: RELEASE.requestId,
    });
  });

  it("[OBE-143] changes nothing once the confirmation is released, for a booking never held back, or one not recorded", async () => {
    const released = { ...HELD, confirmationHeld: false } as BookingRow;
    const asBefore = { ...HELD } as Record<string, unknown>;
    delete asBefore["confirmationHeld"];
    for (const [locked, current] of [
      // A repeated or concurrent call: the re-read after the lock sees the event of the call before.
      [HELD, released],
      // A booking of a source that tickets at once, read without the fact.
      [asBefore as unknown as BookingRow, asBefore as unknown as BookingRow],
      // A booking that is not recorded: pending, failed, cancelled.
      [HELD, { ...HELD, status: "pending" } as BookingRow],
      [HELD, { ...HELD, status: "failed" } as BookingRow],
      [HELD, { ...HELD, status: "cancelled" } as BookingRow],
      // An unknown booking.
      [undefined, undefined],
    ] as const) {
      const h = releaseHarness(locked, current);

      await expect(h.recorder.releaseConfirmation(TRX, RELEASE)).resolves.toBe(false);

      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.insertEvent).not.toHaveBeenCalled();
    }
  });

  it("[OBE-143] releases a ticketed booking's held confirmation with its record locator", async () => {
    const ticketed = { ...HELD, status: "ticketed", recordLocator: "ABC123" } as BookingRow;
    const h = releaseHarness(ticketed, ticketed);

    await expect(h.recorder.releaseConfirmation(TRX, RELEASE)).resolves.toBe(true);

    expect(h.insertEvent.mock.calls[0]?.[1]).toMatchObject({
      status_to: "ticketed",
      summary: `Booking ${HELD.reference} confirmed by the airline (record locator ABC123).`,
    });
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({ data: { booking: { recordLocator: "ABC123" } } });
  });
});

/** A transaction whose one read, the booking's stored records (`storedRecordsOf`), answers the rows given. */
function recordsTrx(rows: readonly Record<string, unknown>[]) {
  const tables: string[] = [];
  const query = {
    select: () => query,
    where: () => query,
    orderBy: () => query,
    execute: () => Promise.resolve(rows.map((row) => ({ bookingId: HELD.id, ...row }))),
  };
  const trx = {
    selectFrom: (table: string) => {
      tables.push(table);
      return query;
    },
  } as unknown as TenantTransaction;
  return { trx, tables };
}

describe("the second entry for a Velexis source (OBE-154 step 4)", () => {
  // The supplier's record copied into the booking row, and the airline's record of the same order.
  const ticketed = {
    ...HELD,
    status: "ticketed",
    recordLocator: "ABC123",
    originSystemCode: "1A",
  } as BookingRow;
  const SUPPLIER_RECORD = {
    reference: "ABC123",
    originSystemCode: "1A",
    flightOfferId: "1",
    isPrimary: true,
    creationDate: null,
  };
  const AIRLINE_RECORD = {
    reference: "AFX7Y2",
    originSystemCode: "AF",
    flightOfferId: "1",
    isPrimary: false,
    creationDate: null,
  };

  it("[OBE-154] releases the held booking.created event and e-mail with the airline's locator, never the supplier's", async () => {
    const h = releaseHarness(ticketed, ticketed);
    const { trx, tables } = recordsTrx([SUPPLIER_RECORD, AIRLINE_RECORD]);

    await expect(h.recorder.releaseConfirmation(trx, { ...RELEASE, velexisSource: true })).resolves.toBe(
      true,
    );

    expect(tables).toEqual(["booking_associated_records"]);
    expect(h.insertEvent.mock.calls[0]?.[1]).toMatchObject({
      type: "booking.created",
      status_to: "ticketed",
      summary: `Booking ${HELD.reference} confirmed by the airline (record locator AFX7Y2).`,
      data: JSON.stringify({ recordLocator: "AFX7Y2", issueRequested: false }),
    });
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({ data: { booking: { recordLocator: "AFX7Y2" } } });
  });

  it("[OBE-154] names no locator in the released event and e-mail when only the supplier's record is stored", async () => {
    const h = releaseHarness(ticketed, ticketed);
    const { trx } = recordsTrx([SUPPLIER_RECORD]);

    await expect(h.recorder.releaseConfirmation(trx, { ...RELEASE, velexisSource: true })).resolves.toBe(
      true,
    );

    expect(h.insertEvent.mock.calls[0]?.[1]).toMatchObject({
      summary: `Booking ${HELD.reference} confirmed.`,
      data: JSON.stringify({ recordLocator: null, issueRequested: false }),
    });
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({ data: { booking: { recordLocator: "" } } });
    expect(JSON.stringify([h.insertEvent.mock.calls, h.enqueue.mock.calls])).not.toContain("ABC123");
  });
});

describe("ticketingMessageOf with the held-back confirmation (OBE-143 step 5)", () => {
  it("[OBE-143] answers the finalising sentence while the confirmation is held back", () => {
    for (const status of ["pending", "in_progress", "issued", "failed", "manual_review"]) {
      expect(ticketingMessageOf("confirmed", status, true)).toBe("We are finalising your booking.");
    }
    // A booking not yet recorded, or one that failed or was cancelled, keeps its sentence.
    expect(ticketingMessageOf("pending", "pending", true)).toBe(
      "We are confirming your booking with the airline.",
    );
    expect(ticketingMessageOf("failed", "not_applicable", true)).toBeNull();
    expect(ticketingMessageOf("cancelled", "pending", true)).toBeNull();
  });

  it("[OBE-143] keeps every other sentence, the manual_review one with 'Our team will issue your e-tickets'", () => {
    const sentences = {
      pending: "Your booking is confirmed. E-tickets are being issued.",
      issued: "Your booking is confirmed and your e-tickets are issued.",
      // OBE-156 drops "shortly" (no time is promised); the pinned words stay (ruling T, class 2).
      manual_review: "Your booking is confirmed. Our team will issue your e-tickets.",
    };
    for (const [status, sentence] of Object.entries(sentences)) {
      expect(ticketingMessageOf("confirmed", status)).toBe(sentence);
      expect(ticketingMessageOf("confirmed", status, false)).toBe(sentence);
    }
    expect(ticketingMessageOf("confirmed", "manual_review")).toMatch(/Our team will issue your e-tickets/);
  });

  it("[OBE-156 AC2] pins the sentence of each state, the failed one without 'E-tickets are being issued'", () => {
    const sentences: Record<string, string | null> = {
      pending: "Your booking is confirmed. E-tickets are being issued.",
      in_progress: "Your booking is confirmed. E-tickets are being issued.",
      partially_issued: "Your booking is confirmed. E-tickets are being issued.",
      issued: "Your booking is confirmed and your e-tickets are issued.",
      failed: "Your e-tickets are not issued. The travel agency's team is working on your booking.",
      manual_review: "Your booking is confirmed. Our team will issue your e-tickets.",
    };
    for (const [status, sentence] of Object.entries(sentences)) {
      expect([status, ticketingMessageOf("confirmed", status)]).toEqual([status, sentence]);
    }
    expect(ticketingMessageOf("confirmed", "failed")).not.toMatch(/being issued/i);
    expect(ticketingMessageOf("confirmed", "manual_review")).not.toMatch(/shortly/i);
    // The booking's own states keep theirs, and the held-back confirmation (OBE-143) still comes first.
    expect(ticketingMessageOf("pending", "pending")).toBe("We are confirming your booking with the airline.");
    expect(ticketingMessageOf("failed", "not_applicable")).toBeNull();
    expect(ticketingMessageOf("cancelled", "failed")).toBeNull();
    expect(ticketingMessageOf("confirmed", "failed", true)).toBe("We are finalising your booking.");
    // No sentence names a supplier.
    for (const sentence of Object.values(sentences)) {
      expect(sentence).not.toMatch(/amadeus|pkfare/i);
    }
  });

  it("[OBE-143] reaches the ticketing status and the booking from the stored fact", () => {
    const status = (booking: BookingRow) =>
      toTicketingStatus({
        booking,
        policy: "issue_after_payment",
        requestedAt: null,
        lastAttemptAt: null,
        errorCode: null,
        tickets: [],
      }).message;
    const row = {
      ...HELD,
      ticketingDeadlineAt: null,
      issuedAt: null,
      ticketingNextAttemptAt: null,
      ticketingAttempts: 0,
      lastSyncedAt: null,
    } as BookingRow;

    expect(status(row)).toBe("We are finalising your booking.");
    expect(status({ ...row, confirmationHeld: false } as BookingRow)).toBe(
      "Your booking is confirmed. E-tickets are being issued.",
    );
    const { confirmationHeld: _left, ...withoutFact } = row;
    expect(status(withoutFact as BookingRow)).toBe("Your booking is confirmed. E-tickets are being issued.");
  });
});

describe("the offer ids of a booking's answer (OBE-217)", () => {
  // Two offers of the supplier's own references priced together (two bounds), the first with two segments.
  const OUTBOUND_REF = "stub-offer-7f3a9c";
  const RETURN_REF = "stub-offer-2b81d4";
  const segment = (
    amadeusFlightOfferId: string,
    itineraryIndex: number,
    segmentIndex: number,
    amadeusSegmentId: string,
  ): BookingSegmentRow => ({
    id: `seg_${String(itineraryIndex)}${String(segmentIndex)}`,
    amadeusFlightOfferId,
    amadeusSegmentId,
    itineraryIndex,
    segmentIndex,
    carrierCode: "IB",
    flightNumber: `34${String(itineraryIndex)}${String(segmentIndex)}`,
    operatingCarrierCode: null,
    aircraftCode: null,
    departureIata: "MAD",
    departureTerminal: null,
    departureLocal: "2027-03-01T07:15:00",
    departureAt: new Date("2027-03-01T06:15:00Z"),
    arrivalIata: "ORY",
    arrivalTerminal: null,
    arrivalLocal: "2027-03-01T09:20:00",
    arrivalAt: new Date("2027-03-01T08:20:00Z"),
    durationMinutes: 125,
    numberOfStops: 0,
    cabin: "ECONOMY",
    bookingClass: "Y",
    fareBasis: null,
    brandedFare: null,
    includedCheckedBags: null,
    status: "confirmed",
    isFlown: false,
  });
  const SEGMENTS = [
    segment(OUTBOUND_REF, 0, 0, "1"),
    segment(OUTBOUND_REF, 0, 1, "2"),
    segment(RETURN_REF, 1, 0, "3"),
  ];
  const record = (
    reference: string,
    originSystemCode: string,
    flightOfferId: string | null,
    isPrimary: boolean,
  ) => ({
    reference,
    originSystemCode,
    creationDate: null,
    flightOfferId,
    isPrimary,
  });
  const RECORDS = [
    record("S7Q2LM", "1S", OUTBOUND_REF, true),
    record("AFX7Y2", "IB", RETURN_REF, false),
    record("IBK4P9", "IB", OUTBOUND_REF, false),
    record("IBZ8W3", "IB", "stub-offer-elsewhere", false),
    record("IBN0NE", "IB", null, false),
  ];
  const booking = {
    ...HELD,
    status: "confirmed",
    confirmationHeld: false,
    recordLocator: "S7Q2LM",
    originSystemCode: "1S",
    tripType: "round_trip",
    currency: "EUR",
    netBaseAmount: "180.00",
    netFeesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "240.90",
    amountPaid: "240.90",
    amountRefunded: "0.00",
    metadata: {},
    lastSyncedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  } as BookingRow;
  const answer = (velexisSource: boolean | undefined) =>
    toBooking({
      booking,
      children: {
        travelers: [],
        contacts: [],
        segments: SEGMENTS,
        tickets: [],
        remarks: [],
        associatedRecords: RECORDS,
      },
      travelers: [],
      payments: [],
      policy: "issue_after_payment",
      minorUnits: 2,
      now: NOW,
      velexisSource,
    });

  it("numbers a Velexis source's offers by their first segment, and none that no segment names", () => {
    const ids = orderOfferIdsOf(SEGMENTS, true);
    expect([OUTBOUND_REF, RETURN_REF, "stub-offer-elsewhere"].map((id) => ids.of(id))).toEqual([
      "1",
      "2",
      null,
    ]);
    // An own source answers what is stored, whatever it is.
    const own = orderOfferIdsOf(SEGMENTS, false);
    expect([OUTBOUND_REF, "stub-offer-elsewhere"].map((id) => own.of(id))).toEqual([
      OUTBOUND_REF,
      "stub-offer-elsewhere",
    ]);
    expect(orderOfferIdsOf([], true).of(OUTBOUND_REF)).toBeNull();
  });

  it("[OBE-217 AC1] a Velexis source's segments and records answer the offers' positions, never the stored reference", () => {
    const velexis = answer(true);
    expect(
      velexis.itineraries.map((itinerary) =>
        itinerary.segments.map(({ id, flightOfferId }) => [id, flightOfferId]),
      ),
    ).toEqual([
      [
        ["1", "1"],
        ["2", "1"],
      ],
      [["3", "2"]],
    ]);
    expect(velexis.recordLocators.map(({ reference, flightOfferId }) => [reference, flightOfferId])).toEqual([
      ["AFX7Y2", "2"],
      ["IBK4P9", "1"],
      ["IBZ8W3", null],
      ["IBN0NE", null],
    ]);
    const text = JSON.stringify(velexis);
    expect(text).not.toContain(OUTBOUND_REF);
    expect(text).not.toContain(RETURN_REF);
    expect(text).not.toContain("stub-offer-elsewhere");
  });

  it("[OBE-217 AC1] an own source answers the stored offer ids as before", () => {
    for (const velexisSource of [false, undefined]) {
      const own = answer(velexisSource);
      expect(own.itineraries.flatMap((itinerary) => itinerary.segments.map((s) => s.flightOfferId))).toEqual([
        OUTBOUND_REF,
        OUTBOUND_REF,
        RETURN_REF,
      ]);
      expect(own.recordLocators.map(({ reference, flightOfferId }) => [reference, flightOfferId])).toEqual([
        ["S7Q2LM", OUTBOUND_REF],
        ["AFX7Y2", RETURN_REF],
        ["IBK4P9", OUTBOUND_REF],
        ["IBZ8W3", "stub-offer-elsewhere"],
        ["IBN0NE", null],
      ]);
    }
  });

  it("[OBE-217 step 2] the record step still stores each segment's offer reference as the supplier gives it", () => {
    const order = fakeOrder();
    const [offer] = order.offers;
    expect(offer).toBeDefined();
    expect(segmentPlansOf(order.offers).map((plan) => plan.amadeusFlightOfferId)).toEqual([
      offer?.supplierOfferRef,
    ]);
  });
});
