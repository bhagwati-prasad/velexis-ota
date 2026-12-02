// The answers of the support reads (OBE-197; plan §4.13, PADR-0021 items 4 and 5; the tag Support of the OTA
// document): allow-lists of their own, built member by member from what the reads selected, never by copying a row or
// the console's booking. Never a document number, a contact (e-mail address or phone number) or a card detail
// (`support-view-redaction`).
//
//   SupportBookingView         the members of the block's step 2, the block's reading of plan §4.13 (Proposed (lead);
//                              accepted with the owner's go for wave 78 on 2026-12-01, ADR-0030 item 26): reference,
//                              status, supply id, the supplier and its order number, flights, travellers' names, ticket
//                              numbers, deadlines, and the amounts and status of the payments
//   SupportSupplierRead        the supplier's status, codes and deadlines of one Read order: cancelled, the order
//                              number, the record locators, the travel documents with their status, the pay-by time
//   SupportSupplierRequest     a call log row without its staff member, its bodies passed through `supportBody`
//   SupportQueueSnapshot       a stored snapshot's office, queue, category, count and time, and of each PNR its record
//                              locator, creation, air segments and the OTA's booking (reference and status): never a
//                              traveller's name and never the entry itself
//
// `supportBody` is the allow-list a stored body passes again on the way out (the block's step 4): the shared redactor
// (`redactPayload`: document, discount and card numbers to their last 4, security codes dropped, tokens and secrets
// `[REDACTED]`), the call log's contact masking (`maskContactData`: e-mail addresses and phone numbers masked), and any
// text or number that holds a card number (`holdsCardNumber`) replaced by `[REDACTED]`. A body stored redacted comes
// out as it went in, but for such a text; a row written before a writer redacted (within the 90 days rows are kept)
// never shows what the writer would have cut. A stored body that is not a JSON object is answered as `{ "value": … }`.
//
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the schemas' names and every member beyond the view's accepted list, the outcome `no_order`, the card-number pass of
// `supportBody`, and the queue item's members. 2026-12-02: accepted with the owner's go for wave 79.
import type { components } from "@velexis/api-types";
import { holdsCardNumber, REDACT_CENSOR, redactPayload } from "@velexis/logger";
import { supplierOrderRefOf } from "../bookings/supplier-order";
import type { ReadOrderCallResult } from "../supply/interface";
import { maskContactData } from "../supply/supplier-requests.repository";
import { toQueueItem } from "../console/queues.service";
import type { QueueBookingLink, QueueSnapshotWithResponse } from "../console/queue-snapshots.repository";
import type { BookingSupplierLogRow } from "../console/supplier-log.repository";
import type {
  SupportBookingRow,
  SupportPaymentRow,
  SupportSegmentRow,
  SupportTicketRow,
  SupportTravelerNameRow,
} from "./support-reads.repository";

type Schemas = components["schemas"];
export type SupportBookingView = Schemas["SupportBookingView"];
export type SupportSupplierRead = Schemas["SupportSupplierRead"];
export type SupportSupplierRequest = Schemas["SupportSupplierRequest"];
export type SupportSupplierRequestPage = Schemas["SupportSupplierRequestPage"];
export type SupportQueueSnapshot = Schemas["SupportQueueSnapshot"];
export type SupportQueueSnapshotList = Schemas["SupportQueueSnapshotList"];
export type SupportQueueItem = Schemas["SupportQueueItem"];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the view reads of the booking's child tables. */
export interface SupportViewRows {
  readonly segments: readonly SupportSegmentRow[];
  readonly travelers: readonly SupportTravelerNameRow[];
  readonly tickets: readonly SupportTicketRow[];
  readonly payments: readonly SupportPaymentRow[];
}

const money = (amount: string, currency: string): Schemas["Money"] => ({ amount, currency });

/** The booking view (see the file header): the accepted members, each from its column. */
export function toSupportBookingView(booking: SupportBookingRow, rows: SupportViewRows): SupportBookingView {
  return {
    bookingId: booking.id,
    environment: booking.environment === "live" ? "live" : "test",
    reference: booking.reference,
    status: booking.status as SupportBookingView["status"],
    supplyId: booking.supplyId,
    supplier: booking.supplier,
    supplierOrderRef: supplierOrderRefOf(booking),
    flights: rows.segments.map((segment) => ({
      carrierCode: segment.carrierCode,
      flightNumber: segment.flightNumber,
      departureIata: segment.departureIata,
      departureAt: segment.departureAt.toISOString(),
      arrivalIata: segment.arrivalIata,
      arrivalAt: segment.arrivalAt.toISOString(),
      status: segment.status,
    })),
    travelers: rows.travelers.map((traveler) => ({
      firstName: traveler.firstName,
      middleName: traveler.middleName,
      lastName: traveler.lastName,
    })),
    tickets: rows.tickets.map((ticket) => ({ number: ticket.number, status: ticket.status })),
    deadlines: {
      ticketingDeadlineAt: booking.ticketingDeadlineAt?.toISOString() ?? null,
      lastTicketingDate: booking.lastTicketingDate,
    },
    payments: rows.payments.map((payment) => ({
      status: payment.status,
      amount: money(payment.amount, payment.currency),
      amountCaptured: money(payment.amountCaptured, payment.currency),
      amountRefunded: money(payment.amountRefunded, payment.currency),
    })),
  };
}

/** The outcome of a fresh read: the engine's answer, or `no_order` for a booking without a supplier order. */
export type SupportReadOutcome =
  { readonly kind: "answer"; readonly answer: ReadOrderCallResult } | { readonly kind: "no_order" };

/** The fresh supplier read (see the file header). */
export function toSupportSupplierRead(
  bookingId: string,
  read: SupportReadOutcome,
  readAt: Date,
): SupportSupplierRead {
  const base = { bookingId, readAt: readAt.toISOString() };
  if (read.kind === "no_order") {
    return { ...base, outcome: "no_order", errorCode: null, supplierRequestId: null, order: null };
  }
  const { answer } = read;
  if (answer.outcome !== "order") {
    return {
      ...base,
      outcome: answer.outcome,
      errorCode: answer.error.code,
      supplierRequestId: answer.call?.supplierRequestId ?? null,
      order: null,
    };
  }
  const { order } = answer;
  const locators = [
    ...(order.recordLocator === null ? [] : [order.recordLocator.reference]),
    ...(order.associatedRecords ?? []).map((record) => record.reference),
  ];
  return {
    ...base,
    outcome: "order",
    errorCode: null,
    supplierRequestId: answer.call.supplierRequestId,
    order: {
      supplierOrderRef: order.supplierOrderRef,
      cancelled: answer.cancelled,
      recordLocators: [...new Set(locators)],
      tickets: order.tickets.map((ticket) => ({
        number: ticket.documentNumber,
        status: ticket.documentStatus,
      })),
      payBy: order.payBy === null ? null : { kind: order.payBy.kind, at: order.payBy.at },
    },
  };
}

/** `[REDACTED]` for a text or number that holds a card number, walked through objects and arrays (a copy). */
function withoutCardNumbers(value: unknown): unknown {
  if (typeof value === "string") {
    return holdsCardNumber(value) ? REDACT_CENSOR : value;
  }
  if (typeof value === "number") {
    return holdsCardNumber(String(value)) ? REDACT_CENSOR : value;
  }
  if (Array.isArray(value)) {
    return value.map(withoutCardNumbers);
  }
  if (isRecord(value)) {
    const copy: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: withoutCardNumbers(child),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

/** A stored body as the support reads answer it (see the file header), or `null` for none. */
export function supportBody(stored: unknown): JsonObject | null {
  if (stored === undefined || stored === null) {
    return null;
  }
  const passed = withoutCardNumbers(maskContactData(redactPayload(stored)));
  return isRecord(passed) ? passed : { value: passed };
}

/** A call log row of the booking (see the file header). */
export function toSupportSupplierRequest(row: BookingSupplierLogRow): SupportSupplierRequest {
  return {
    id: row.id,
    supplier: row.supplier,
    operation: row.operation,
    supplierApi: row.amadeusApi,
    supplierOperationId: row.amadeusOperationId,
    httpMethod: row.httpMethod,
    path: row.path,
    officeId: row.officeId,
    httpStatus: row.httpStatus,
    outcome: row.outcome,
    errorCodes: [...row.errorCodes],
    durationMs: row.durationMs,
    correlationId: row.correlationId,
    truncated: row.truncated,
    createdAt: row.createdAt.toISOString(),
    requestBody: supportBody(row.requestBody),
    responseBody: supportBody(row.responseBody),
  };
}

/** A queue entry as the support reads answer it: the allow-listed members of the console's reading of it. */
export function toSupportQueueItem(entry: JsonObject, link: QueueBookingLink | undefined): SupportQueueItem {
  const item = toQueueItem(entry, link);
  return {
    recordLocator: item.recordLocator,
    creationDateTime: item.creationDateTime,
    segments: item.segments.map((segment) => ({
      carrierCode: segment.carrierCode,
      number: segment.number,
      arrivalIataCode: segment.arrivalIataCode,
      arrivalLocalDateTime: segment.arrivalLocalDateTime,
    })),
    bookingReference: item.bookingReference,
    bookingStatus: item.bookingStatus,
  };
}

/** A stored snapshot with its items (see the file header). */
export function toSupportQueueSnapshot(
  row: QueueSnapshotWithResponse,
  items: readonly SupportQueueItem[],
): SupportQueueSnapshot {
  return {
    id: row.id,
    officeId: row.officeId,
    queueId: row.queueId,
    category: row.category,
    itemCount: row.itemCount,
    fetchedAt: row.fetchedAt.toISOString(),
    items: [...items],
  };
}
