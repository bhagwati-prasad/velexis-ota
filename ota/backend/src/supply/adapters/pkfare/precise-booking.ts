// The PKFare adapter's pure PreciseBooking step (OBE-169 steps 4 to 6; multi-supplier plan §4.9 and §4.10, plan key
// BM7-03; ADR-0030 items 1, 4 and 5; OADR-0019 items 1, 2 and 8): the order of a claimed booking as PreciseBooking V8's
// request (`docs/pkfare/API Docs/API Reference/Air ticket booking APIs/PreciseBooking V8.md`, the page that
// ota/docs/suppliers/pkfare-facts.md PKF-117 and PKF-134 name), the copies of it and of its answer that the call log
// keeps, the code table of its answers, and the neutral order of an answer that created one. create-order-call.ts sends
// it. Pure: no I/O, no clock, no injection, and like every file of the folder it imports no business module (X-060's
// rule 2).
//
// The request (`preciseBookingOf`; step 4) is built from the consumed price reference, the travellers and the booking's
// reference alone, in the page's order:
//   - `passengers`, one per traveller of the solution in the offer reader's numbering (booking-requirements.ts
//     `pkfareTravellersOf`: the adults, the children, then the infants), each the checkout traveller of that id:
//     `passengerIndex` (its number, as the page's example sends it for every passenger, B078 and B080), `birthday`, the
//     document's `cardType`, `cardNum` and `cardExpiredDate`, `firstName`, `lastName`, `nationality`, `psgType` (ADT,
//     CHD, INF) and `sex`, and for an infant `associatedPassengerIndex`, the adult of its own rank. The name is sent in
//     the form OBE-221 counts (its ruling (d)): the last name with the second last name after one space, the first name
//     with the middle name after one space, in capitals. The gender `MALE` is `M` and `FEMALE` is `F` (PKF-134), the
//     only two that OBE-221 lets a PKFare traveller hold. The document is the traveller's passport, else another
//     identity document the checkout accepted (an identity card within one country or the Schengen area, checkout's
//     `requirementsOf`), the holder's first: a passport is sent as `P`, any other identity document as `O`, the
//     literal reading of PKF-134 ("P as passport, N as Chinese Identity, O as others"); `N` is never sent (the lead's
//     ruling 8 of wave 92). Its `nationality` is the passenger's (the checkout holds a nationality only on a
//     document), and its expiry `cardExpiredDate`. The document is sent whatever `bookingWithoutCard` says, as
//     OBE-163's requirements always ask for it. No frequent flyer, `ktn` or `redress` is sent;
//   - `solution`: the reference's `solutionId` (PKF-022, whole), the solution's `fareType` and its fares and taxes per
//     traveller type as the last PrecisePricing answered them (PKF-033: B017 refuses a changed price), `multiTags` (per
//     tag type its codes) only when the solution carries tags, and the reference's `journeys`, each segment with the
//     nine members PrecisePricing names it by, as answered (price-reference.ts `priceReferenceOf`). The copy keeps no
//     `brandFare` (offer-reader.ts), so none is sent;
//   - `buyerOrder`: the booking's reference, our reference of the order (OBE-182 later puts a routing part into it);
//   - `contact`: Velexis's contact of the configuration (A35; config.ts PKFARE_CONTACT_EMAIL and PKFARE_CONTACT_PHONE):
//     `email` and `buyerEmail` the mailbox, `telCode` and `buyerTelCode` the country calling code without its `+`,
//     `mobile` and `buyerMobile` the number. No contact of the checkout, no `name`, `postcode` or `address` (the page
//     requires no contact member, PKF-134).
// A query that cannot give such a request (not one offer, a solution without a complete price reference or readable
// travellers, a traveller missing or without a name, a date of birth, `MALE` or `FEMALE`, an identity document with
// its number, nationality and expiry) gives none: create-order-call.ts answers `not_sent`, since nothing left.
//
// The call log keeps the request as sent without anything personal (`recordedBookingRequest`): each passenger's index,
// type and associated index, the solution as sent and `buyerOrder`; never a name, a date of birth, a nationality, a
// document or a contact value (acceptance 3). Of the answer it keeps its code (the client's), the order number, the
// solution's `solutionId` and the number of its flights and segments (`recordedBookingData`), never a passenger,
// `pnr` or amount.
//
// The code table (step 5; the lead's ruling (g) of the block's note of 2026-12-22), from the facts file, each row by its
// PKF row:
//   Code                                                     Outcome    Public error
//   0 with an order number and a readable solution          created    —
//   B011 (fare unavailable, PKF-130)                         rejected   409 SOLD_OUT
//   B005 (no matching pricing within 30 min, PKF-025, -037)  rejected   502 SUPPLIER_ERROR
//   B017 (price changed, PKF-033)                            rejected   409 PRICE_CHANGED
//   B029 (duplicate reservation, PKF-034)                    rejected   502 SUPPLIER_ERROR
//   B012, B028 (GDS time-outs, PKF-039)                      unknown    504 SUPPLIER_TIMEOUT
//   B006 (failed, but an order was created, PKF-037; Q07)    unknown    502 SUPPLIER_ERROR
//   any other code, an answer without a code                 unknown    502 SUPPLIER_ERROR
//   0 without an order number or a readable solution         unknown    502 SUPPLIER_ERROR (unreadable)
// create-order-call.ts adds what the client gives: `not_sent` only for the client's refusal before sending
// (`PkfareRequestRefused`); a time-out, a reset or any other failure after sending is `unknown`. A rejected order
// created nothing, so the completion voids the hold and fails the booking; an unknown one may exist, so it keeps both
// (A33). No PKFare code or text leaves the adapter, and no supplier issue is attached (a PKFare source is Velexis's,
// OBE-151).
//
// The neutral order of a created one (`createdPkfareOrderOf`; step 6, OBE-127): the order number (`supplierOrderRef`),
// no record locator (the answer's `pnr` is the GDS's, or PKFare's own for low-cost and NDC content, never the airline's:
// PKF-030), the booked solution read by the offer reader from the answer's allow-list copy (priced-offer-reader.ts
// `storedPricingAnswerOf`, the copy a pricing answer gets, which keeps no traveller), its travellers' ids, no ticket,
// the pay-by time and the snapshot `{ orderNum, solution }` of that copy. The pay-by time is the earliest `lastTktTime`
// of the answer's flights (GMT, `yyyy-MM-dd HH:mm:ss`; PKF-043), as an instant, and `null` when no flight names one
// that can be read (none did in the recorded answers, PKF-131; Q42 open); nothing else is asked for it. The snapshot is
// what order-reader.ts reads back (the look-up of src/supply/readers/ under `pkfare`), so its members change only with
// that reader.
//
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// this file and its names, `passengerIndex` for every passenger, the names in capitals, the passport before an identity
// card and the holder's document first, the contact's members and `telCode` without its `+` (as the recorder's
// synthetic contact, tools/pkfare-stub/src/record.ts, with which the sandbox booked its orders), no `name`, no
// `multiTags` without tags, the public error of each row of the table, no record locator, the snapshot's members, an
// unreadable `lastTktTime` read as none, and the call log's copies.
// 2026-12-23: accepted with the owner's go for wave 93.
import type { ErrorCode } from "@velexis/errors";
import type {
  CreateOrderQuery,
  NeutralOrder,
  NeutralPayBy,
  OrderTravelDocument,
  OrderTraveler,
  TravellerType,
} from "../../interface";
import { pkfareTravellersOf } from "./booking-requirements";
import { readPkfareOffer } from "./offer-reader";
import { storedPricingAnswerOf } from "./priced-offer-reader";
import { priceReferenceOf, type PkfareReferenceSegment } from "./price-reference";

/** PreciseBooking V8's path of the recorded set (PKF-117; the owner's answer to (46a), 2026-12-16). */
export const PKFARE_PRECISE_BOOKING_PATH = "/json/preciseBooking_V8";

/** Velexis's contact of every PKFare order (A35), as the configuration gives it (see the file header). */
export interface PkfareContact {
  readonly email: string;
  /** The country calling code, digits only. */
  readonly telCode: string;
  readonly mobile: string;
}

/** A passenger of PreciseBooking, in the page's order. */
export interface PkfarePassenger {
  readonly passengerIndex: number;
  readonly birthday: string;
  readonly cardType: PkfareCardType;
  readonly cardNum: string;
  readonly cardExpiredDate: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly nationality: string;
  readonly psgType: PkfarePassengerType;
  readonly sex: "M" | "F";
  readonly associatedPassengerIndex?: number;
}

/** PreciseBooking's document types that Velexis sends: a passport, or another identity document (ruling 8). */
export type PkfareCardType = "P" | "O";

/** PreciseBooking's passenger types. */
export type PkfarePassengerType = "ADT" | "CHD" | "INF";

/** A tag of the booked solution: its code. */
export interface PkfareBookingTag {
  readonly tagCode: string;
}

/** PreciseBooking's `solution`, in the page's order. */
export interface PkfareBookingSolution {
  readonly solutionId: string;
  readonly fareType?: string;
  readonly adtFare?: number;
  readonly adtTax?: number;
  readonly chdFare?: number;
  readonly chdTax?: number;
  readonly infFare?: number;
  readonly infTax?: number;
  readonly multiTags?: Readonly<Record<string, readonly PkfareBookingTag[]>>;
  readonly journeys: Readonly<Record<string, readonly PkfareReferenceSegment[]>>;
}

/** PreciseBooking's `contact`: Velexis's (A35). */
export interface PkfareBookingContact {
  readonly email: string;
  readonly telCode: string;
  readonly mobile: string;
  readonly buyerEmail: string;
  readonly buyerTelCode: string;
  readonly buyerMobile: string;
}

/** The body of a PreciseBooking call, without the authentication the client adds. */
export interface PkfareBookingRequest {
  readonly booking: {
    readonly passengers: readonly PkfarePassenger[];
    readonly solution: PkfareBookingSolution;
    readonly buyerOrder: string;
    readonly contact: PkfareBookingContact;
  };
}

/** What a Create order query gives: the request and the call log's copy of it, or why none can be built. */
export type PkfareBookingPreparation =
  | { readonly kind: "prepared"; readonly request: PkfareBookingRequest; readonly recorded: unknown }
  | { readonly kind: "unbuildable"; readonly reason: PkfareUnbuildableReason };

/** Why no PreciseBooking can be built (see the file header); never a value of the query. */
export type PkfareUnbuildableReason =
  | "not_one_offer"
  | "unreadable_solution"
  | "traveller_missing"
  | "traveller_incomplete"
  | "no_identity_document";

/** The outcome of a PreciseBooking answer by its code (see the file header's table); `0` is read apart. */
export type PkfareBookingRefusal =
  | { readonly outcome: "rejected"; readonly code: ErrorCode }
  | { readonly outcome: "unknown"; readonly code: ErrorCode };

/** The codes of a refusal that created no order, with their public error (see the file header). */
export const PKFARE_BOOKING_REJECTED_CODES: Readonly<Record<string, ErrorCode>> = Object.freeze({
  B011: "SOLD_OUT",
  B005: "SUPPLIER_ERROR",
  B017: "PRICE_CHANGED",
  B029: "SUPPLIER_ERROR",
});

/** The GDS's time-outs (PKF-039): the order may exist. */
export const PKFARE_BOOKING_TIMEOUT_CODES: ReadonlySet<string> = new Set(["B012", "B028"]);

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const filled = (value: string | null | undefined): value is string =>
  typeof value === "string" && value.trim() !== "";

/** The fares and taxes of a solution, per traveller type, that the request carries (PKF-033). */
const FARE_MEMBERS = Object.freeze(["adtFare", "adtTax", "chdFare", "chdTax", "infFare", "infTax"] as const);

/** The passenger type of each traveller type of the offer reader's numbering. */
const PASSENGER_TYPES: Readonly<Record<TravellerType, PkfarePassengerType | undefined>> = Object.freeze({
  ADULT: "ADT",
  CHILD: "CHD",
  HELD_INFANT: "INF",
  SEATED_INFANT: undefined,
  SENIOR: undefined,
  YOUNG: undefined,
  STUDENT: undefined,
});

/** The genders PreciseBooking takes (PKF-134: "M for male, F for female"). */
const SEXES: Readonly<Record<string, "M" | "F">> = Object.freeze({ MALE: "M", FEMALE: "F" });

/** A date `YYYY-MM-DD`. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `lastTktTime` as the page gives it (`yyyy-MM-dd HH:mm:ss`, GMT; the seconds optional). */
const TICKETING_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/;

/** The parts of a name joined by one space, in capitals (OBE-221's ruling (d): the name as PKFare receives it). */
const joined = (...parts: ReadonlyArray<string | null>): string =>
  parts
    .filter(filled)
    .map((part) => part.trim())
    .join(" ")
    .toUpperCase();

/** PreciseBooking's `contact` of Velexis's contact (A35). */
export function bookingContactOf(contact: PkfareContact): PkfareBookingContact {
  return {
    email: contact.email,
    telCode: contact.telCode,
    mobile: contact.mobile,
    buyerEmail: contact.email,
    buyerTelCode: contact.telCode,
    buyerMobile: contact.mobile,
  };
}

/**
 * The identity document a traveller is booked with (see the file header): a passport, else another identity document,
 * the holder's first; `undefined` when the traveller has none.
 */
export function bookingDocumentOf(
  documents: readonly OrderTravelDocument[],
): { readonly document: OrderTravelDocument; readonly cardType: PkfareCardType } | undefined {
  for (const [documentType, cardType] of [
    ["PASSPORT", "P"],
    ["IDENTITY_CARD", "O"],
  ] as const) {
    const ofType = documents.filter((document) => document.documentType === documentType);
    const document = ofType.find((entry) => entry.holder) ?? ofType[0];
    if (document !== undefined) {
      return { document, cardType };
    }
  }
  return undefined;
}

/** One passenger of PreciseBooking, or why the traveller cannot be one. */
function passengerOf(
  traveller: OrderTraveler,
  passengerIndex: number,
  psgType: PkfarePassengerType,
  associatedPassengerIndex: number | undefined,
): PkfarePassenger | PkfareUnbuildableReason {
  const firstName = joined(traveller.firstName, traveller.middleName);
  const lastName = joined(traveller.lastName, traveller.secondLastName);
  const sex = traveller.gender === null ? undefined : SEXES[traveller.gender];
  const birthday = traveller.dateOfBirth;
  if (firstName === "" || lastName === "" || sex === undefined || birthday === null || !DATE.test(birthday)) {
    return "traveller_incomplete";
  }
  const booked = bookingDocumentOf(traveller.documents);
  if (booked === undefined) {
    return "no_identity_document";
  }
  const { document, cardType } = booked;
  if (!filled(document.number) || !filled(document.nationality) || !filled(document.expiryDate)) {
    return "traveller_incomplete";
  }
  return {
    passengerIndex,
    birthday,
    cardType,
    cardNum: document.number,
    cardExpiredDate: document.expiryDate,
    firstName,
    lastName,
    nationality: document.nationality,
    psgType,
    sex,
    ...(associatedPassengerIndex === undefined ? {} : { associatedPassengerIndex }),
  };
}

/** PreciseBooking's `solution` of a stored solution and its complete price reference (see the file header). */
function bookingSolutionOf(solution: JsonObject): PkfareBookingSolution | undefined {
  const reference = priceReferenceOf(solution);
  if (reference === undefined) {
    return undefined;
  }
  const fares: Partial<Record<(typeof FARE_MEMBERS)[number], number>> = {};
  for (const member of FARE_MEMBERS) {
    const value = solution[member];
    if (typeof value === "number" && Number.isFinite(value)) {
      fares[member] = value;
    }
  }
  const fareType = solution["fareType"];
  return {
    solutionId: reference.solutionId,
    ...(typeof fareType === "string" && fareType !== "" ? { fareType } : {}),
    ...fares,
    ...(reference.multiTags === undefined
      ? {}
      : {
          multiTags: Object.fromEntries(
            Object.entries(reference.multiTags).map(([type, codes]) => [
              type,
              codes.map((tagCode): PkfareBookingTag => ({ tagCode })),
            ]),
          ),
        }),
    journeys: reference.journeys,
  };
}

/** The request of a Create order query (see the file header), or why none can be built. */
export function preciseBookingOf(query: CreateOrderQuery, contact: PkfareContact): PkfareBookingPreparation {
  const [offer] = query.offers;
  if (query.offers.length !== 1 || offer === undefined) {
    return { kind: "unbuildable", reason: "not_one_offer" };
  }
  const solution = isRecord(offer.payload) ? offer.payload : undefined;
  const travellers = pkfareTravellersOf(solution);
  const booked = solution === undefined ? undefined : bookingSolutionOf(solution);
  if (travellers === undefined || booked === undefined) {
    return { kind: "unbuildable", reason: "unreadable_solution" };
  }
  const byId = new Map(query.travelers.map((traveller) => [traveller.travelerId, traveller]));
  const passengers: PkfarePassenger[] = [];
  for (const [index, traveller] of travellers.entries()) {
    const checkout = byId.get(traveller.travelerId);
    const psgType = PASSENGER_TYPES[traveller.travelerType];
    if (checkout === undefined || psgType === undefined) {
      return { kind: "unbuildable", reason: "traveller_missing" };
    }
    const associated =
      traveller.associatedAdultId === null
        ? undefined
        : travellers.findIndex((other) => other.travelerId === traveller.associatedAdultId) + 1;
    const passenger = passengerOf(checkout, index + 1, psgType, associated === 0 ? undefined : associated);
    if (typeof passenger === "string") {
      return { kind: "unbuildable", reason: passenger };
    }
    passengers.push(passenger);
  }
  const request: PkfareBookingRequest = {
    booking: {
      passengers,
      solution: booked,
      buyerOrder: query.reference,
      contact: bookingContactOf(contact),
    },
  };
  return { kind: "prepared", request, recorded: recordedBookingRequest(request) };
}

/** The copy of a request that the call log keeps: nothing personal (see the file header). */
export function recordedBookingRequest(request: PkfareBookingRequest): unknown {
  return {
    booking: {
      passengers: request.booking.passengers.map((passenger) => ({
        passengerIndex: passenger.passengerIndex,
        psgType: passenger.psgType,
        ...(passenger.associatedPassengerIndex === undefined
          ? {}
          : { associatedPassengerIndex: passenger.associatedPassengerIndex }),
      })),
      solution: request.booking.solution,
      buyerOrder: request.booking.buyerOrder,
    },
  };
}

/** The copy of an answer's `data` that the call log keeps: the order number and the solution's id, counts only. */
export function recordedBookingData(data: unknown): unknown {
  if (!isRecord(data)) {
    return {};
  }
  const solution = isRecord(data["solution"]) ? data["solution"] : {};
  return {
    ...(typeof data["orderNum"] === "string" ? { orderNum: data["orderNum"] } : {}),
    ...(typeof solution["solutionId"] === "string" ? { solutionId: solution["solutionId"] } : {}),
    flights: Array.isArray(data["flights"]) ? data["flights"].length : 0,
    segments: Array.isArray(data["segments"]) ? data["segments"].length : 0,
  };
}

/**
 * The outcome of a PreciseBooking answer's code other than `0` (see the file header's table). Only the table's own
 * rows count: a code that names a member every object inherits (`constructor`, `__proto__`) is an unknown code.
 */
export function bookingRefusalOf(code: string | null): PkfareBookingRefusal {
  const rejected =
    code === null || !Object.hasOwn(PKFARE_BOOKING_REJECTED_CODES, code)
      ? undefined
      : PKFARE_BOOKING_REJECTED_CODES[code];
  if (rejected !== undefined) {
    return { outcome: "rejected", code: rejected };
  }
  if (code !== null && PKFARE_BOOKING_TIMEOUT_CODES.has(code)) {
    return { outcome: "unknown", code: "SUPPLIER_TIMEOUT" };
  }
  return { outcome: "unknown", code: "SUPPLIER_ERROR" };
}

/**
 * The pay-by time of an answer: the earliest `lastTktTime` of its flights, as an instant, or `null` when none names
 * one that can be read (see the file header).
 */
export function bookingPayByOf(data: JsonObject): NeutralPayBy | null {
  let earliest: number | undefined;
  for (const flight of Array.isArray(data["flights"]) ? data["flights"] : []) {
    const value: unknown = isRecord(flight) ? flight["lastTktTime"] : undefined;
    const match = typeof value === "string" ? TICKETING_TIME.exec(value) : null;
    const at = match === null ? Number.NaN : Date.parse(`${match[1]}T${match[2]}${match[3] ?? ":00"}Z`);
    if (!Number.isNaN(at) && (earliest === undefined || at < earliest)) {
      earliest = at;
    }
  }
  return earliest === undefined
    ? null
    : { kind: "instant", at: new Date(earliest).toISOString().replace(/\.000Z$/, "Z") };
}

/**
 * The neutral order of an answer with code `0` (see the file header), or `undefined` when it holds no order number or
 * no solution the offer reader can read: the order may exist but cannot be recorded.
 */
export function createdPkfareOrderOf(data: unknown): NeutralOrder | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  const orderNum = data["orderNum"];
  if (typeof orderNum !== "string" || orderNum.trim() === "") {
    return undefined;
  }
  const stored = storedPricingAnswerOf(data);
  const offer = stored === undefined ? undefined : readPkfareOffer(stored.solution);
  const travellers = stored === undefined ? undefined : pkfareTravellersOf(stored.solution);
  if (stored === undefined || offer === undefined || travellers === undefined) {
    return undefined;
  }
  return {
    supplierOrderRef: orderNum,
    recordLocator: null,
    offers: [offer],
    travelerIds: travellers.map((traveller) => traveller.travelerId),
    tickets: [],
    payBy: bookingPayByOf(data),
    snapshot: { orderNum, solution: stored.solution },
    warnings: [],
  };
}
