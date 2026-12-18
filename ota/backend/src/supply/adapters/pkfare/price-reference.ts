// The complete price reference of a PKFare offer (OBE-161 step 3 and acceptance 1; multi-supplier plan §4.10, plan key
// BM6-04, "the complete price reference as `supplier_offer_ref`"; ADR-0030 items 1 and 4; OADR-0019 item 8): what the
// search stores in `flight_offers.supplier_offer_ref` for a PKFare offer, so that the stored row names the offer to
// PrecisePricing again by itself (OBE-162 step 3 builds PrecisePricing's request from it).
//
// The reference is one JSON text, the adapter's own and opaque to the engine, of the members by which PrecisePricing
// names an offer (`docs/pkfare/API Docs/API Reference/Air ticket booking APIs/PrecisePricing V12.md`, the page that
// ota/docs/suppliers/pkfare-facts.md PKF-114 names: `pricing`'s required `journeys`, `adults`, `children`, `infants`
// and `solutionId`, its recommended `solutionKey` and its `multiTags`), in this order:
//   - `solutionId`, whole (opaque; it may hold "+", "/" and "=": PKF-022);
//   - `solutionKey`, when the solution has one;
//   - `adults`, `children` and `infants`, the solution's counts;
//   - `journeys`: `journey_0`, `journey_1`, … in order, each its segments in order, each segment with exactly the nine
//     members PrecisePricing requires, in the page's order: `airline`, `flightNum`, `arrival`, `arrivalDate`,
//     `arrivalTime`, `departure`, `departureDate`, `departureTime` and `bookingCode` (the dates and times are Shopping's
//     `strArrivalDate`, `strArrivalTime`, `strDepartureDate` and `strDepartureTime`);
//   - `multiTags`, when the solution carries tags: per tag type, in the order of the types' names (code-point order),
//     its tags' codes in the answer's order. The stored payload is a `jsonb` column, which gives an object's members
//     back in its own order, not the answer's: so that a stored row and its reading on a page give one text, the text
//     never follows the order of the payload's members.
// `cabin`, `brandFare`, the tags' `constraintType` and `returnMultiTagPrice` are options of OBE-162's request, not names
// of the offer, so the reference holds none of them.
//
// `priceReferenceOf` builds it from the stored copy of a solution (offer-reader.ts `storedSolutionOf`) alone: a solution
// without a member PrecisePricing requires (a segment's booking code among them) or with a tag without its code has no
// complete reference, and its offer is unreadable (dropped and counted, never guessed). `encodePkfarePriceReference`
// writes the text, and `decodePkfarePriceReference` reads it back, a pure function that refuses any other text: an
// Amadeus offer id, a bare `solutionId` (the reference of a row stored before OBE-161), a text without a required member
// or with another member, or one not written as the encoder writes it. One offer has one reference text.
//
// Pure: no I/O, no clock, no injection, no import. Like every file of the folder it imports no business module (X-060's
// rule 2).
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the file's and the names' wording, the members' order in the text (the tag types' in the order of their names), a
// tag without its code making the reference incomplete, and the decoder's refusal of every text the encoder would not
// write.
// 2026-12-18: accepted with the owner's go for wave 89.

type JsonObject = Record<string, unknown>;

/** One segment as PrecisePricing names it: the nine members its request requires. */
export interface PkfareReferenceSegment {
  readonly airline: string;
  readonly flightNum: string;
  readonly arrival: string;
  readonly arrivalDate: string;
  readonly arrivalTime: string;
  readonly departure: string;
  readonly departureDate: string;
  readonly departureTime: string;
  readonly bookingCode: string;
}

/** The complete price reference of a PKFare offer (see the file header). */
export interface PkfarePriceReference {
  readonly solutionId: string;
  readonly solutionKey?: string;
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  /** `journey_0`, `journey_1`, …: each journey's segments, in order. */
  readonly journeys: Readonly<Record<string, readonly PkfareReferenceSegment[]>>;
  /** Per tag type, its tags' codes. */
  readonly multiTags?: Readonly<Record<string, readonly string[]>>;
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const CARRIER = /^[A-Z0-9]{2}$/;
const IATA_LOCATION = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const JOURNEY = /^journey_(0|[1-9]\d*)$/;
const TAG_TYPE = /^[A-Za-z]{1,40}$/;

/** The tag types' order in the reference: by their names' code points, never the order a payload gives them in. */
const byTagType = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** The members of a segment, in PrecisePricing's order. */
const SEGMENT_MEMBERS = Object.freeze([
  "airline",
  "flightNum",
  "arrival",
  "arrivalDate",
  "arrivalTime",
  "departure",
  "departureDate",
  "departureTime",
  "bookingCode",
] as const satisfies ReadonlyArray<keyof PkfareReferenceSegment>);

/** The members of the reference, in their order. */
const REFERENCE_MEMBERS = Object.freeze([
  "solutionId",
  "solutionKey",
  "adults",
  "children",
  "infants",
  "journeys",
  "multiTags",
] as const satisfies ReadonlyArray<keyof PkfarePriceReference>);

/** A real calendar date `YYYY-MM-DD`. */
function realDate(value: string): boolean {
  if (!DATE.test(value)) {
    return false;
  }
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/** A segment whose nine members are what PrecisePricing requires, or `undefined`. */
function segmentOf(value: JsonObject): PkfareReferenceSegment | undefined {
  const segment = {
    airline: text(value["airline"]),
    flightNum: text(value["flightNum"]),
    arrival: text(value["arrival"]),
    arrivalDate: text(value["arrivalDate"]),
    arrivalTime: text(value["arrivalTime"]),
    departure: text(value["departure"]),
    departureDate: text(value["departureDate"]),
    departureTime: text(value["departureTime"]),
    bookingCode: text(value["bookingCode"]),
  };
  const {
    airline,
    flightNum,
    arrival,
    arrivalDate,
    arrivalTime,
    departure,
    departureDate,
    departureTime,
    bookingCode,
  } = segment;
  if (
    airline === undefined ||
    !CARRIER.test(airline) ||
    flightNum === undefined ||
    arrival === undefined ||
    !IATA_LOCATION.test(arrival) ||
    arrivalDate === undefined ||
    !realDate(arrivalDate) ||
    arrivalTime === undefined ||
    !TIME.test(arrivalTime) ||
    departure === undefined ||
    !IATA_LOCATION.test(departure) ||
    departureDate === undefined ||
    !realDate(departureDate) ||
    departureTime === undefined ||
    !TIME.test(departureTime) ||
    bookingCode === undefined
  ) {
    return undefined;
  }
  return {
    airline,
    flightNum,
    arrival,
    arrivalDate,
    arrivalTime,
    departure,
    departureDate,
    departureTime,
    bookingCode,
  };
}

/** The counts, when they are counts of travellers PrecisePricing prices (at least one adult; no more infants). */
function countsOf(value: JsonObject): { adults: number; children: number; infants: number } | undefined {
  const adults = count(value["adults"]);
  const children = count(value["children"]);
  const infants = count(value["infants"]);
  if (
    adults === undefined ||
    children === undefined ||
    infants === undefined ||
    adults === 0 ||
    infants > adults
  ) {
    return undefined;
  }
  return { adults, children, infants };
}

/** The reference of its parts, or `undefined` when a part is missing (see the file header). */
function referenceOf(
  solutionId: string | undefined,
  solutionKey: string | undefined,
  counts: { adults: number; children: number; infants: number } | undefined,
  journeys: ReadonlyArray<readonly PkfareReferenceSegment[]> | undefined,
  multiTags: ReadonlyArray<readonly [string, readonly string[]]> | undefined,
): PkfarePriceReference | undefined {
  if (
    solutionId === undefined ||
    counts === undefined ||
    journeys === undefined ||
    journeys.length === 0 ||
    multiTags === undefined
  ) {
    return undefined;
  }
  return {
    solutionId,
    ...(solutionKey === undefined ? {} : { solutionKey }),
    ...counts,
    journeys: Object.fromEntries(journeys.map((segments, index) => [`journey_${String(index)}`, segments])),
    ...(multiTags.length === 0 ? {} : { multiTags: Object.fromEntries(multiTags) }),
  };
}

// ---- From the stored copy -------------------------------------------------------------------------------------------

/** The stored copy's tags: per type with tags (`byTagType`'s order), their codes; `undefined` when a tag has no code. */
function storedTagsOf(value: unknown): Array<readonly [string, string[]]> | undefined {
  if (value === undefined || value === null) {
    return [];
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const tags: Array<readonly [string, string[]]> = [];
  for (const [type, entries] of Object.entries(value)) {
    if (!TAG_TYPE.test(type) || !Array.isArray(entries)) {
      return undefined;
    }
    const codes: string[] = [];
    for (const entry of entries) {
      const code = isRecord(entry) ? text(entry["tagCode"]) : undefined;
      if (code === undefined) {
        return undefined;
      }
      codes.push(code);
    }
    if (codes.length > 0) {
      tags.push([type, codes]);
    }
  }
  return tags.sort(byTagType);
}

/** The stored copy's journeys as PrecisePricing names their segments, or `undefined` when a member is missing. */
function storedJourneysOf(value: unknown): PkfareReferenceSegment[][] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const journeys: PkfareReferenceSegment[][] = [];
  for (const journey of value) {
    if (!isRecord(journey) || !Array.isArray(journey["flights"])) {
      return undefined;
    }
    const segments: PkfareReferenceSegment[] = [];
    for (const flight of journey["flights"]) {
      if (!isRecord(flight) || !Array.isArray(flight["segments"])) {
        return undefined;
      }
      for (const stored of flight["segments"]) {
        const segment = isRecord(stored)
          ? segmentOf({
              airline: stored["airline"],
              flightNum: stored["flightNum"],
              arrival: stored["arrival"],
              arrivalDate: stored["strArrivalDate"],
              arrivalTime: stored["strArrivalTime"],
              departure: stored["departure"],
              departureDate: stored["strDepartureDate"],
              departureTime: stored["strDepartureTime"],
              bookingCode: stored["bookingCode"],
            })
          : undefined;
        if (segment === undefined) {
          return undefined;
        }
        segments.push(segment);
      }
    }
    if (segments.length === 0) {
      return undefined;
    }
    journeys.push(segments);
  }
  return journeys;
}

/**
 * The complete price reference of a stored PKFare payload (offer-reader.ts `storedSolutionOf`), or `undefined` when the
 * payload lacks a member PrecisePricing requires (see the file header).
 */
export function priceReferenceOf(payload: unknown): PkfarePriceReference | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  return referenceOf(
    text(payload["solutionId"]),
    text(payload["solutionKey"]),
    countsOf(payload),
    storedJourneysOf(payload["journeys"]),
    storedTagsOf(payload["multiTags"]),
  );
}

// ---- The text -------------------------------------------------------------------------------------------------------

/** The reference's text: its members in the order of the file header (the tag types in `byTagType`'s), as JSON. */
export function encodePkfarePriceReference(reference: PkfarePriceReference): string {
  const ordered: JsonObject = {};
  for (const member of REFERENCE_MEMBERS) {
    const value = reference[member];
    if (value === undefined) {
      continue;
    }
    if (member === "journeys") {
      ordered[member] = Object.fromEntries(
        Object.entries(reference.journeys).map(([name, segments]) => [
          name,
          segments.map((segment) => Object.fromEntries(SEGMENT_MEMBERS.map((key) => [key, segment[key]]))),
        ]),
      );
    } else if (member === "multiTags") {
      ordered[member] = Object.fromEntries(
        Object.entries(reference.multiTags ?? {})
          .sort(byTagType)
          .map(([type, codes]) => [type, [...codes]]),
      );
    } else {
      ordered[member] = value;
    }
  }
  return JSON.stringify(ordered);
}

/** `value`'s own members are among `allowed` (and it has every one of `required`). */
function hasOnly(value: JsonObject, allowed: readonly string[], required: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => Object.hasOwn(value, key));
}

/** The decoded journeys: `journey_0` … in order, each with its segments, or `undefined`. */
function decodedJourneysOf(value: unknown): PkfareReferenceSegment[][] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  const journeys: PkfareReferenceSegment[][] = [];
  for (const [index, [name, segments]] of entries.entries()) {
    const match = JOURNEY.exec(name);
    if (match === null || Number(match[1]) !== index || !Array.isArray(segments) || segments.length === 0) {
      return undefined;
    }
    const read: PkfareReferenceSegment[] = [];
    for (const segment of segments) {
      const decoded =
        isRecord(segment) && hasOnly(segment, SEGMENT_MEMBERS, SEGMENT_MEMBERS)
          ? segmentOf(segment)
          : undefined;
      if (decoded === undefined) {
        return undefined;
      }
      read.push(decoded);
    }
    journeys.push(read);
  }
  return journeys;
}

/** The decoded tags: per type at least one code, or `undefined`. */
function decodedTagsOf(value: unknown): Array<readonly [string, string[]]> | undefined {
  if (value === undefined) {
    return [];
  }
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return undefined;
  }
  const tags: Array<readonly [string, string[]]> = [];
  for (const [type, codes] of Object.entries(value)) {
    if (
      !TAG_TYPE.test(type) ||
      !Array.isArray(codes) ||
      codes.length === 0 ||
      !codes.every((code) => text(code) !== undefined)
    ) {
      return undefined;
    }
    tags.push([type, codes as string[]]);
  }
  return tags;
}

/**
 * The reference a stored `supplier_offer_ref` holds, or `undefined` for any other text (see the file header): the
 * decoder OBE-162's Price call builds PrecisePricing's request with.
 */
export function decodePkfarePriceReference(reference: unknown): PkfarePriceReference | undefined {
  if (typeof reference !== "string" || !reference.startsWith("{")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reference);
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    !hasOnly(parsed, REFERENCE_MEMBERS, ["solutionId", "adults", "children", "infants", "journeys"]) ||
    (Object.hasOwn(parsed, "solutionKey") && text(parsed["solutionKey"]) === undefined)
  ) {
    return undefined;
  }
  const decoded = referenceOf(
    text(parsed["solutionId"]),
    text(parsed["solutionKey"]),
    countsOf(parsed),
    decodedJourneysOf(parsed["journeys"]),
    decodedTagsOf(parsed["multiTags"]),
  );
  // One offer, one text: a text the encoder would not write (another order, spacing or escape) is another text.
  return decoded !== undefined && encodePkfarePriceReference(decoded) === reference ? decoded : undefined;
}
