// The Amadeus adapter's order reader (OBE-127; multi-supplier plan §4.2 and §4.9 step 5, plan key E3-04; ADR-0030
// items 1 and 4, OADR-0019 items 1 and 2): a Flight Create Orders, Flight Order Issue or Get Flight Order answer, read
// for the record step, and the step that turns it into the neutral order of src/supply/interface/orders.ts.
//
// `readCreatedOrder`, `ticketsOf` and the types `CreatedOrder`, `OrderTicket` and `OrderRecord` moved here unchanged
// from bookings/order-recorder.ts, but for their types, which are the neutral ones (`NeutralOffer`, the contract's
// Warning), and their helpers, which are this file's own copies (as offer-reader.ts keeps its own). `readCreatedOrder`
// reads the answer leniently: the order id, the associated records (the first is the main record locator), the
// offers (through the adapter's offer reader), the tickets, the ticketing agreement, the automated processes and the
// forms of payment. An answer without an id or a record locator cannot be recorded: the orchestration treats it like
// a lost answer (the order may exist). `supplier` is the supplier of the answer, as the caller knows it: another
// supplier's answer is an internal error, never read as Amadeus data (OBE-118's guard, with its message).
// `deadlineLocalOf` (OADR-0008 point 3) moved here with them, because the neutral order's pay-by time is the deadline
// it computes. order-recorder.ts re-exports these six names for their callers until OBE-141 (X-060's list).
//
// `neutralOrderOf` is the new step (OBE-127 step 2): the order's redaction, which the record step did until OBE-127
// (the snapshot and the forms of payment through the shared redactor `redactPayload`, the forms of identification
// with their numbers cut to the last 4 as `maskedIdentifications` cuts them, each ticket's details through the shared
// redactor), the Flight Order id as the supplier order reference, the main associated record as the record locator,
// and the pay-by time that `deadlineLocalOf` computes, read in the OTA's time zone as before. What only Amadeus gives
// (the associated records, the offices, the ticketing agreement, the automated processes, the forms of payment and
// of identification, the dictionaries) fills the neutral order's optional members. The record step stores what it
// gives as given, so an Amadeus booking's rows are those of the record step before OBE-127.
//
// Pure: no I/O, no clock, no injection. Like every file of the folder it imports no business module (X-060 step 2):
// the interface's types, the adapter's offer reader and declaration, and the shared redactor of @velexis/logger.
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the file's name, the name `neutralOrderOf`, the move of `deadlineLocalOf`, and the copies of `warningsOf`
// (shopping/priced-offers.mapper.ts) and `maskedIdentifications` (bookings/identifications.ts), which
// order-reader.test.ts compares with the originals. 2026-11-29: accepted with the owner's go for wave 75 ("keep the
// proposals").
import type { components } from "@velexis/api-types";
import { redactPayload } from "@velexis/logger";
import type { NeutralOffer, NeutralOrder, NeutralOrderTicket, NeutralPayBy } from "../../interface";
import { AMADEUS_SUPPLIER } from "./supplier";
import { AMADEUS_OFFER_READER } from "./offer-reader";

type Warning = components["schemas"]["Warning"];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;

// ---- The created order ---------------------------------------------------------------------------------------------

/** An Amadeus AirTravelDocument of an order. */
export interface OrderTicket {
  readonly documentType: string;
  readonly documentNumber: string;
  readonly documentStatus: string;
  readonly travelerId: string | null;
  readonly segmentIds: readonly string[];
  readonly raw: JsonObject;
}

/** An `associatedRecords` entry. */
export interface OrderRecord {
  readonly reference: string;
  readonly originSystemCode: string;
  readonly creationDate: string | null;
  readonly flightOfferId: string | null;
}

/** A Flight Create Orders (or Flight Order Issue) answer, read for the record step. */
export interface CreatedOrder {
  /** `data.id`. */
  readonly id: string;
  readonly records: readonly OrderRecord[];
  readonly queuingOfficeId: string | null;
  readonly ownerOfficeId: string | null;
  readonly offers: readonly NeutralOffer[];
  readonly travelerIds: readonly string[];
  readonly tickets: readonly OrderTicket[];
  readonly ticketingAgreement: JsonObject | null;
  readonly automatedProcess: readonly JsonObject[];
  readonly formOfPayments: readonly JsonObject[];
  /** `data` as answered (the snapshot is written after the shared redactor). */
  readonly data: JsonObject;
  readonly dictionaries: unknown;
  readonly warnings: readonly Warning[];
}

const DOCUMENT_TYPES = ["ETICKET", "PTICKET", "EMD", "MCO"] as const;
const DOCUMENT_STATUSES = ["ISSUED", "REFUNDED", "VOID", "ORIGINAL", "EXCHANGED"] as const;
const DOCUMENT_NUMBER = /^[0-9]{3}-?[0-9]{6,13}$/;

/** The travel documents of an order's `data` (`tickets[]`), each with a valid type and number. */
export function ticketsOf(data: JsonObject): OrderTicket[] {
  return records(data["tickets"]).flatMap((raw) => {
    const documentType = text(raw["documentType"]);
    const documentNumber = text(raw["documentNumber"]);
    if (
      documentType === undefined ||
      documentNumber === undefined ||
      !(DOCUMENT_TYPES as readonly string[]).includes(documentType) ||
      !DOCUMENT_NUMBER.test(documentNumber)
    ) {
      return [];
    }
    const status = text(raw["documentStatus"]);
    return [
      {
        documentType,
        documentNumber,
        documentStatus:
          status !== undefined && (DOCUMENT_STATUSES as readonly string[]).includes(status)
            ? status
            : "ISSUED",
        travelerId: text(raw["travelerId"]) ?? null,
        segmentIds: strings(raw["segmentIds"]),
        raw: { ...raw },
      },
    ];
  });
}

/**
 * Amadeus warnings as the document's Warning (title required; other fields copied when well-typed). Exported since
 * OBE-132 for the warnings of an issue answer that cannot be read (request-ticketing-call.ts).
 */
export function warningsOf(value: unknown): Warning[] {
  return records(value).flatMap((entry) => {
    const title = text(entry["title"]);
    if (title === undefined) {
      return [];
    }
    const warning: Warning = { title };
    const code = integer(entry["code"]);
    if (code !== undefined) {
      warning.code = code;
    }
    const detail = text(entry["detail"]);
    if (detail !== undefined) {
      warning.detail = detail;
    }
    const source = entry["source"];
    if (isRecord(source)) {
      const copy: NonNullable<Warning["source"]> = {};
      for (const field of ["parameter", "pointer", "example"] as const) {
        const value = text(source[field]);
        if (value !== undefined) {
          copy[field] = value;
        }
      }
      warning.source = copy;
    }
    return [warning];
  });
}

/**
 * The order of a Flight Create Orders or Flight Order Issue answer, or `undefined` when it cannot be recorded (no id,
 * no record locator of the stored form, an offer that cannot be read). `supplier` is the supplier of the answer, as
 * the caller knows it: the Amadeus offer reader reads the offers behind its guard, and another supplier's answer is
 * an internal error (OBE-118). The callers pass `amadeus` until bookings carry their source (OBE-125); a caller that
 * names none reads an Amadeus answer (the Amadeus tools, the sync, the tests). Proposed (lead), made after the owner's
 * go for wave 73 and named in the wave's report, where the owner may change it: `amadeus` as the default. 2026-11-29:
 * accepted with the owner's go for wave 74 ("keep the proposals").
 */
export function readCreatedOrder(
  body: unknown,
  supplier: string = AMADEUS_SUPPLIER,
): CreatedOrder | undefined {
  if (supplier !== AMADEUS_SUPPLIER) {
    throw new Error(`the data of the supplier ${JSON.stringify(supplier)} is not read as Amadeus data`);
  }
  const reader = AMADEUS_OFFER_READER;
  const data = isRecord(body) && isRecord(body["data"]) ? body["data"] : undefined;
  const id = data === undefined ? undefined : text(data["id"]);
  if (data === undefined || id === undefined) {
    return undefined;
  }
  const orderRecords: OrderRecord[] = records(data["associatedRecords"]).flatMap((raw) => {
    const reference = text(raw["reference"]);
    const originSystemCode = text(raw["originSystemCode"]);
    return reference === undefined || originSystemCode === undefined
      ? []
      : [
          {
            reference,
            originSystemCode,
            creationDate: text(raw["creationDate"]) ?? null,
            flightOfferId: text(raw["flightOfferId"]) ?? null,
          },
        ];
  });
  const main = orderRecords[0];
  if (main === undefined || !/^[A-Z0-9]{5,8}$/.test(main.reference)) {
    return undefined;
  }
  const offers: NeutralOffer[] = [];
  for (const raw of records(data["flightOffers"])) {
    const parsed = reader.readOffer(raw);
    if (parsed === undefined) {
      return undefined;
    }
    offers.push(parsed);
  }
  if (offers.length === 0) {
    return undefined;
  }
  const travelerIds = records(data["travelers"]).flatMap((traveler) => strings([traveler["id"]]));
  return {
    id,
    records: orderRecords,
    queuingOfficeId: text(data["queuingOfficeId"]) ?? null,
    ownerOfficeId: text(data["ownerOfficeId"]) ?? null,
    offers,
    travelerIds:
      travelerIds.length > 0
        ? travelerIds
        : [
            ...new Set(
              offers.flatMap((offer) => offer.travelerPricings.map((pricing) => pricing.travelerId)),
            ),
          ],
    tickets: ticketsOf(data),
    ticketingAgreement: isRecord(data["ticketingAgreement"]) ? { ...data["ticketingAgreement"] } : null,
    automatedProcess: records(data["automatedProcess"]),
    formOfPayments: records(data["formOfPayments"]),
    data,
    dictionaries: isRecord(body) ? body["dictionaries"] : undefined,
    warnings: warningsOf(isRecord(body) ? body["warnings"] : undefined),
  };
}

// ---- The ticketing deadline ----------------------------------------------------------------------------------------

/**
 * The local date-time of the ticketing deadline (OADR-0008 point 3): the start of `lastTicketingDate`, or the order's
 * `ticketingAgreement.dateTime` when it is earlier (a date is read at 00:00); `null` when neither is known. The caller
 * reads it in the OTA's time zone.
 */
export function deadlineLocalOf(
  lastTicketingDate: string | null,
  agreement: JsonObject | null,
): string | null {
  const local = (value: unknown): string | undefined => {
    if (typeof value !== "string") {
      return undefined;
    }
    const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?)?/.exec(value);
    if (match?.[1] === undefined) {
      return undefined;
    }
    return `${match[1]}T${match[2] ?? "00:00"}:${match[3] ?? "00"}`;
  };
  const candidates = [local(lastTicketingDate), local(agreement?.["dateTime"])].filter(
    (value): value is string => value !== undefined,
  );
  return candidates.sort()[0] ?? null;
}

// ---- The neutral order ---------------------------------------------------------------------------------------------

/**
 * Forms of identification with their numbers cut to the last 4 characters, after the shared redactor: this file's
 * copy of bookings/identifications.ts `maskedIdentifications` (order-reader.test.ts compares the two). Exported since
 * OBE-137 for the call log's copy of a console change (update-order-call.ts `keptOrderCopyOf`).
 */
export function maskedIdentifications(value: unknown): JsonObject[] {
  return records(redactPayload(value)).map((entry) => {
    const number = entry["number"];
    return typeof number === "string" ? { ...entry, number: number.slice(-4) } : entry;
  });
}

/** A ticket of the order with its details through the shared redactor (`booking_tickets.details`). */
function neutralTicketOf(ticket: OrderTicket): NeutralOrderTicket {
  return {
    documentType: ticket.documentType,
    documentNumber: ticket.documentNumber,
    documentStatus: ticket.documentStatus,
    travelerId: ticket.travelerId,
    segmentIds: [...ticket.segmentIds],
    details: redactPayload(ticket.raw),
  };
}

/**
 * The pay-by time of the order: the deadline of OADR-0008 point 3 (`deadlineLocalOf` of the offers' earliest
 * `lastTicketingDate` and the ticketing agreement), a local date-time that the record step reads in the OTA's time
 * zone; `null` when neither is known.
 */
function payByOf(order: CreatedOrder): NeutralPayBy | null {
  const lastTicketingDate = order.offers.flatMap((offer) => offer.lastTicketingDate ?? []).sort()[0] ?? null;
  const local = deadlineLocalOf(lastTicketingDate, order.ticketingAgreement);
  return local === null ? null : { kind: "local", at: local };
}

/** The neutral order of an Amadeus order, redacted for the record step (see the file header). */
export function neutralOrderOf(order: CreatedOrder): NeutralOrder {
  const main = order.records[0];
  return {
    supplierOrderRef: order.id,
    recordLocator:
      main === undefined ? null : { reference: main.reference, originSystemCode: main.originSystemCode },
    offers: order.offers,
    travelerIds: order.travelerIds,
    tickets: order.tickets.map(neutralTicketOf),
    payBy: payByOf(order),
    snapshot: redactPayload(order.data),
    warnings: order.warnings,
    associatedRecords: order.records.map((record) => ({ ...record })),
    queuingOfficeId: order.queuingOfficeId,
    ownerOfficeId: order.ownerOfficeId,
    ticketingAgreement: order.ticketingAgreement,
    automatedProcess: order.automatedProcess,
    formsOfPayment: redactPayload(order.formOfPayments),
    formsOfIdentification: maskedIdentifications(order.data["formOfIdentifications"]),
    dictionaries: order.dictionaries,
  };
}

// ---- The stored snapshot (OBE-134) ---------------------------------------------------------------------------------
//
// The reader of an Amadeus booking's stored order snapshot (`bookings.order_snapshot`: the order's `data` as the record
// step and the synchronisations store it, redacted), which src/supply/readers/ looks up by a booking's `supplier`
// (`orderSnapshotReaderOf`; OBE-134 step 4). Its offers are the entries of `flightOffers`, each read by the adapter's
// offer reader; the order it names is its `id`. A snapshot that is not of that form (another supplier's) has no offers
// and names no order. Pure. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report,
// where the owner may change it: the name `AMADEUS_ORDER_SNAPSHOT_READER` and its place in this file. 2026-11-30:
// accepted with the owner's go for wave 76 ("start the next development wave").

/** The reader of an Amadeus booking's stored order snapshot (see above): a `StoredOrderReader` of the interface. */
export const AMADEUS_ORDER_SNAPSHOT_READER = Object.freeze({
  readOffers: (
    snapshot: unknown,
  ): Array<{ readonly payload: unknown; readonly offer: NeutralOffer | undefined }> =>
    (isRecord(snapshot) && Array.isArray(snapshot["flightOffers"]) ? snapshot["flightOffers"] : []).map(
      (payload: unknown) => ({ payload, offer: AMADEUS_OFFER_READER.readOffer(payload) }),
    ),
  orderRefOf: (snapshot: unknown): string | undefined =>
    isRecord(snapshot) ? text(snapshot["id"]) : undefined,
});
