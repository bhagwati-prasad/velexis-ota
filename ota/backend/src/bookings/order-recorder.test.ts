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
import type { ConfigService } from "@nestjs/config";
import type { TenantSchema } from "@velexis/db";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import type { IdGenerator } from "../common/ids";
import type { SharedConfig } from "../config";
import type { DocumentRequests } from "../documents/documents.processor";
import type { OutboxService } from "../notifications/outbox.service";
import * as orderReader from "../supply/adapters/amadeus/order-reader";
import { neutralOrderOf } from "../supply/adapters/amadeus/order-reader";
import { FAKE_SUPPLIER, fakeOrder } from "../../test/supply/fake-adapter";
import type { TenantContext } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type { BookingRow, BookingSettingsRow, BookingsRepository } from "./bookings.repository";
import * as orderRecorder from "./order-recorder";
import {
  OrderRecorder,
  readCreatedOrder,
  type BookingTravelerDocuments,
  type RecordOrderInput,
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

describe("order-recorder.ts's re-export of the Amadeus order reader (OBE-127 step 4)", () => {
  it("[OBE-127] exports readCreatedOrder and the names that moved with it, the adapter's own until OBE-141", () => {
    expect(orderRecorder.readCreatedOrder).toBe(orderReader.readCreatedOrder);
    expect(orderRecorder.ticketsOf).toBe(orderReader.ticketsOf);
    expect(orderRecorder.deadlineLocalOf).toBe(orderReader.deadlineLocalOf);
  });
});
