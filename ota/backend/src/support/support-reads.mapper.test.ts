// The answers of the support reads (OBE-197; support-reads.mapper.ts): the view's accepted members and no other, the
// fresh read's status, codes and deadlines for each outcome, the call log's bodies passed through the allow-list again
// (redactor, contact masking, card numbers in any text), and the queue items without a traveller's name. The reads
// through the API's whole pipeline: test/integration/support/support-view-redaction.int.test.ts.
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import { newId } from "../common/ids";
import type { BookingSupplierLogRow } from "../console/supplier-log.repository";
import type { NeutralOrder, ReadOrderCallResult } from "../supply/interface";
import {
  supportBody,
  toSupportBookingView,
  toSupportQueueItem,
  toSupportSupplierRead,
  toSupportSupplierRequest,
} from "./support-reads.mapper";
import type { SupportBookingRow } from "./support-reads.repository";

const BOOKING_ID = newId("bkg");
const CARD = "4242424242424242";
const PASSPORT = "X98765432";
const EMAIL = "anna.berg@example.com";
const PHONE = "+34 612 345 678";

const booking = (overrides: Partial<SupportBookingRow> = {}): SupportBookingRow => ({
  id: BOOKING_ID,
  environment: "test",
  reference: "VX7K2M9P",
  status: "ticketed",
  supplier: "amadeus",
  supplyId: "sup_01JA2Z9W5K7Q3M8N",
  supplierOrderRef: "eJzTd9f3NjIJdjUBAAtfAkE%3D",
  amadeusOrderId: "eJzTd9f3NjIJdjUBAAtfAkE%3D",
  ownerOfficeId: "MADVX2100",
  queuingOfficeId: "MADVX2100",
  ticketingDeadlineAt: new Date("2026-12-02T23:59:00.000Z"),
  lastTicketingDate: "2026-12-02",
  ...overrides,
});

const ROWS = {
  segments: [
    {
      carrierCode: "IB",
      flightNumber: "3456",
      departureIata: "MAD",
      departureAt: new Date("2026-12-20T08:15:00.000Z"),
      arrivalIata: "ORY",
      arrivalAt: new Date("2026-12-20T10:20:00.000Z"),
      status: "CONFIRMED",
    },
  ],
  travelers: [{ firstName: "ANNA", middleName: null, lastName: "BERG" }],
  tickets: [{ number: "0751234567890", status: "ISSUED" }],
  payments: [
    {
      status: "captured",
      currency: "EUR",
      amount: "110.47",
      amountCaptured: "110.47",
      amountRefunded: "0.00",
    },
  ],
};

const order = (overrides: Partial<NeutralOrder> = {}): NeutralOrder => ({
  supplierOrderRef: "eJzTd9f3NjIJdjUBAAtfAkE%3D",
  recordLocator: { reference: "K2M9PX", originSystemCode: "1A" },
  associatedRecords: [
    { reference: "K2M9PX", originSystemCode: "1A", creationDate: null, flightOfferId: null },
    { reference: "IBX9Q2", originSystemCode: "IB", creationDate: null, flightOfferId: null },
  ],
  offers: [],
  travelerIds: ["1"],
  tickets: [
    {
      documentType: "ETICKET",
      documentNumber: "0751234567890",
      documentStatus: "ISSUED",
      travelerId: "1",
      segmentIds: ["1"],
      details: { documentNumber: "0751234567890" },
    },
  ],
  payBy: { kind: "local", at: "2026-12-02T23:59:00" },
  snapshot: { travelers: [{ documents: [{ number: PASSPORT }], contact: { emailAddress: EMAIL } }] },
  warnings: [],
  formsOfPayment: [{ creditCard: { number: CARD } }],
  ...overrides,
});

describe("toSupportBookingView", () => {
  it("[OBE-197 AC1] answers the members of the block's step 2 and no other", () => {
    const view = toSupportBookingView(booking(), ROWS);

    expect(Object.keys(view).sort()).toEqual(
      [
        "bookingId",
        "environment",
        "reference",
        "status",
        "supplyId",
        "supplier",
        "supplierOrderRef",
        "flights",
        "travelers",
        "tickets",
        "deadlines",
        "payments",
      ].sort(),
    );
    expect(view).toMatchObject({
      bookingId: BOOKING_ID,
      supplyId: "sup_01JA2Z9W5K7Q3M8N",
      supplier: "amadeus",
      supplierOrderRef: "eJzTd9f3NjIJdjUBAAtfAkE%3D",
      travelers: [{ firstName: "ANNA", middleName: null, lastName: "BERG" }],
      tickets: [{ number: "0751234567890", status: "ISSUED" }],
      deadlines: { ticketingDeadlineAt: "2026-12-02T23:59:00.000Z", lastTicketingDate: "2026-12-02" },
      payments: [
        {
          status: "captured",
          amount: { amount: "110.47", currency: "EUR" },
          amountCaptured: { amount: "110.47", currency: "EUR" },
          amountRefunded: { amount: "0.00", currency: "EUR" },
        },
      ],
    });
    expect(view.flights[0]).toEqual({
      carrierCode: "IB",
      flightNumber: "3456",
      departureIata: "MAD",
      departureAt: "2026-12-20T08:15:00.000Z",
      arrivalIata: "ORY",
      arrivalAt: "2026-12-20T10:20:00.000Z",
      status: "CONFIRMED",
    });
  });

  it("[OBE-197] takes the order number from amadeus_order_id for an old Amadeus booking only", () => {
    expect(toSupportBookingView(booking({ supplierOrderRef: null }), ROWS).supplierOrderRef).toBe(
      "eJzTd9f3NjIJdjUBAAtfAkE%3D",
    );
    expect(
      toSupportBookingView(booking({ supplier: "pkfare", supplierOrderRef: null }), ROWS).supplierOrderRef,
    ).toBeNull();
  });
});

describe("toSupportSupplierRead", () => {
  const READ_AT = new Date("2026-12-01T10:05:00.000Z");

  it("[OBE-197] answers the order's status, codes and deadlines, never its snapshot or forms of payment", () => {
    const answer: ReadOrderCallResult = {
      outcome: "order",
      order: order(),
      cancelled: false,
      call: { supplierRequestId: "sreq_01JA2Z9W5K7Q3M8N4P6R2T0V1X", durationMs: 120 },
    };
    const read = toSupportSupplierRead(BOOKING_ID, { kind: "answer", answer }, READ_AT);

    expect(read).toEqual({
      bookingId: BOOKING_ID,
      readAt: "2026-12-01T10:05:00.000Z",
      outcome: "order",
      errorCode: null,
      supplierRequestId: "sreq_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      order: {
        supplierOrderRef: "eJzTd9f3NjIJdjUBAAtfAkE%3D",
        cancelled: false,
        recordLocators: ["K2M9PX", "IBX9Q2"],
        tickets: [{ number: "0751234567890", status: "ISSUED" }],
        payBy: { kind: "local", at: "2026-12-02T23:59:00" },
      },
    });
    const text = JSON.stringify(read);
    for (const secret of [CARD, PASSPORT, EMAIL]) {
      expect(text).not.toContain(secret);
    }
  });

  it("[OBE-197] answers not_found and unavailable with the error's code, no_order without a call", () => {
    const notFound = toSupportSupplierRead(
      BOOKING_ID,
      {
        kind: "answer",
        answer: { outcome: "not_found", error: new AppError("NOT_FOUND"), call: null },
      },
      READ_AT,
    );
    const unavailable = toSupportSupplierRead(
      BOOKING_ID,
      {
        kind: "answer",
        answer: {
          outcome: "unavailable",
          error: new AppError("SUPPLIER_UNAVAILABLE"),
          call: { supplierRequestId: "sreq_01JA2Z9W5K7Q3M8N4P6R2T0V1Y", durationMs: 30_000 },
        },
      },
      READ_AT,
    );
    const none = toSupportSupplierRead(BOOKING_ID, { kind: "no_order" }, READ_AT);

    expect(notFound).toMatchObject({ outcome: "not_found", errorCode: "NOT_FOUND", order: null });
    expect(unavailable).toMatchObject({
      outcome: "unavailable",
      errorCode: "SUPPLIER_UNAVAILABLE",
      supplierRequestId: "sreq_01JA2Z9W5K7Q3M8N4P6R2T0V1Y",
      order: null,
    });
    expect(none).toMatchObject({
      outcome: "no_order",
      errorCode: null,
      supplierRequestId: null,
      order: null,
    });
  });
});

describe("supportBody", () => {
  it("[OBE-197 AC1] passes a stored body through the allow-list again: documents, contacts and card numbers", () => {
    const stored = {
      data: {
        travelers: [
          {
            name: { firstName: "ANNA", lastName: "BERG" },
            documents: [{ number: PASSPORT, documentType: "PASSPORT" }],
            contact: { emailAddress: EMAIL, phones: [{ number: PHONE }] },
          },
        ],
        remarks: { general: [{ text: `PAID WITH ${CARD} CALL ${EMAIL}` }] },
        formOfPayments: [{ other: { method: "CASH" } }],
        reference: Number(CARD),
      },
    };
    const text = JSON.stringify(supportBody(stored));

    for (const secret of [CARD, PASSPORT, EMAIL, PHONE, "612 345 678"]) {
      expect([secret, text.includes(secret)]).toEqual([secret, false]);
    }
    // Names stay, as the stored body has them; what was cut keeps its last characters.
    expect(text).toContain("ANNA");
    expect(text).toContain("5432");
  });

  it("[OBE-197] answers null for no body and wraps a body that is not an object", () => {
    expect(supportBody(null)).toBeNull();
    expect(supportBody(undefined)).toBeNull();
    expect(supportBody(["a", CARD])).toEqual({ value: ["a", "[REDACTED]"] });
    expect(supportBody(`card ${CARD}`)).toEqual({ value: "[REDACTED]" });
  });
});

describe("toSupportSupplierRequest", () => {
  it("[OBE-197] answers the call without its staff member or search, with the bodies through supportBody", () => {
    const row: BookingSupplierLogRow = {
      id: "sreq_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      supplier: "amadeus",
      operation: "bookings.sync",
      amadeusApi: "FlightOrderManagement",
      amadeusOperationId: "getFlightOrder",
      httpMethod: "GET",
      path: "/v1/booking/flight-orders/abc",
      officeId: "MADVX2100",
      httpStatus: 200,
      outcome: "success",
      errorCodes: [],
      durationMs: 120,
      correlationId: "0002B8V3RQFZ2X",
      truncated: false,
      createdAt: new Date("2026-12-01T09:00:00.000Z"),
      requestBody: null,
      responseBody: { data: { contacts: [{ emailAddress: EMAIL }] } },
      sortKey: "2026-12-01T09:00:00.000000",
    };
    const call = toSupportSupplierRequest(row);

    expect(Object.keys(call)).not.toEqual(expect.arrayContaining(["staffId"]));
    expect(call).toMatchObject({
      supplierApi: "FlightOrderManagement",
      supplierOperationId: "getFlightOrder",
    });
    expect(call.requestBody).toBeNull();
    expect(JSON.stringify(call)).not.toContain(EMAIL);
    expect(call).not.toHaveProperty("sortKey");
  });
});

describe("toSupportQueueItem", () => {
  it("[OBE-197] answers the record locator, creation, segments and the OTA's booking, never a traveller's name", () => {
    const entry = {
      id: "K2M9PX-2026-11-30",
      creation: { dateTime: "2026-11-30T17:02:00" },
      travelers: [{ names: [{ firstName: "ANNA", lastName: "BERG" }] }],
      products: [
        {
          airSegment: {
            segment: { carrierCode: "IB", number: "3456", arrival: { iataCode: "ORY", localDateTime: "x" } },
          },
        },
      ],
    };
    const item = toSupportQueueItem(entry, {
      bookingId: BOOKING_ID,
      reference: "VX7K2M9P",
      status: "ticketed",
    });

    expect(item).toEqual({
      recordLocator: "K2M9PX",
      creationDateTime: "2026-11-30T17:02:00",
      segments: [{ carrierCode: "IB", number: "3456", arrivalIataCode: "ORY", arrivalLocalDateTime: "x" }],
      bookingReference: "VX7K2M9P",
      bookingStatus: "ticketed",
    });
    expect(JSON.stringify(item)).not.toContain("BERG");
    expect(toSupportQueueItem(entry, undefined)).toMatchObject({
      bookingReference: null,
      bookingStatus: null,
    });
  });
});
