// The PKFare adapter's first offer reader (OBE-160 step 5; multi-supplier plan §4.2 and §4.10, plan key BM6-03; ADR-0030
// items 1 and 4; OADR-0019 items 1, 2 and 8): a solution of PKFare's Shopping answer as the payload a search stores
// (`flight_offers.payload`, an allow-list copy) and that payload read back into the neutral offer of
// src/supply/interface/. OBE-161 completes the reader (its step 2 joins the look-up of src/supply/readers/ under `pkfare`,
// which this task does first, by the owner's word of 2026-12-16 on its Files); this one reads what the search, the
// merge and the pages read.
//
// Pure: no I/O, no clock, no injection. It imports the interface's types, its own folder and decimal.js, never a business
// module (X-060's rule 2).
//
// The answer (Shopping V10; the recorded files of tools/pkfare-stub/fixtures/shopping/, which name its members:
// ota/docs/suppliers/pkfare-facts.md names none): `data.solutions`, each with its amounts per traveller type, its counts
// and `journeys` (`journey_0`, `journey_1`: the ids of the flights each journey flies), and beside them `data.flights`
// (`flightId`, `segmengtIds` as PKFare spells it, `journeyTime`) and `data.segments` (`segmentId` and the segment), so a
// solution is read with the flights and segments it names.
//
// The stored payload (`storedSolutionOf`) is a copy of named members only, the flights and segments the solution names
// put in its journeys; anything else of the answer is left out, and a solution that names a flight or a segment the
// answer lacks has no payload (unreadable). The copy keeps:
//   - the solution's reference `solutionId` (opaque, stored whole: PKF-022), `solutionKey`, `fareType`, `currency`,
//     `platingCarrier`, the counts `adults`, `children` and `infants`, the amounts `adtFare`, `adtTax`, `chdFare`,
//     `chdTax`, `infFare`, `infTax`, `tktFee`, `platformServiceFee`, `merchantFee` and `qCharge` (for reference only,
//     PKF-056), and, for OBE-161's reader (bags, content type), `baggageMap` (for reference only, PKF-018) and
//     `multiTags`, each entry with its named members;
//   - per journey, in the order of its number: its flights' `flightId`, `journeyTime`, `transferCount`, `lastTktTime`
//     and their segments, in order, each with `segmentId`, `airline`, `flightNum`, `equipment`, `cabinClass`,
//     `bookingCode`, `availabilityCount`, `departure`, `arrival`, `departureTerminal`, `arrivalTerminal`,
//     `strDepartureDate`, `strDepartureTime`, `strArrivalDate`, `strArrivalTime`, `flightTime`, `stayTime`, `codeShare`,
//     `opFltNo`, `opFltAirline`, `stopover` and `fareBasis` (plain values only).
// `miniRuleMap` is left out: Shopping's mini rules are for reference only and Penalty gives the rules (PKF-018).
//
// The reading (`readPkfareOffer`):
//   - the offer's reference is `solutionId`; its content type `OTHER` (PKFare names no content type of the recorded
//     kinds: OBE-153's mapping, src/supply/registry/content-type.ts); its validating carrier `platingCarrier`;
//     2026-12-17 (OBE-161): the reference and the content type are now those of the paragraph "OBE-161" below;
//   - the price, in the solution's currency, by PKF-056: per traveller fare plus tax, and for the offer that times the
//     travellers of each type, plus `tktFee` per traveller, `platformServiceFee` and `merchantFee`, which the offer's
//     fees name (`TICKETING`, `SUPPLIER`, `FORM_OF_PAYMENT`) when not zero; `qCharge` is for reference only. The base is
//     the fares. Decimal strings, never a JavaScript number;
//   - the travellers: the adults (`ADULT`), children (`CHILD`) and infants (`HELD_INFANT`, without a seat, each with an
//     adult), numbered from 1 in that order, each with its fare details per segment: the cabin, fare basis and booking
//     code of the segment; no branded fare, bags or amenities (OBE-161; 2026-12-17: the bags of the paragraph below);
//   - the itineraries: one per journey, its segments numbered inside the offer from 1, never PKFare's `segmentId` (a
//     hash; OBE-161's note of 2026-12-09), each with its airports, local times (`strDepartureDate`, `strDepartureTime`),
//     terminals, carrier, flight number, operating carrier, aircraft and duration;
//   - `refundable` and `changeable` unknown (`null`): Shopping's mini rules are for reference only (PKF-018; PKF-019
//     assumed), so the merge never removes such an offer as a like-for-like duplicate (merge.ts `likeForLikeKey`);
//   - no last ticketing date (PKF-026, PKF-131), no bookable seats, no upsell offers.
// A payload without its reference, currency, counts, amounts of a traveller type it counts, journeys, or a segment's
// airports, local times, carrier or flight number is unreadable (`undefined`): the search drops and counts it, never
// guessing a value. Another supplier's payload (an Amadeus offer has no `solutionId` and no `journeys`) is unreadable
// too: the reader never reads another supplier's data.
//
// Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it:
// the file's name, `PKFARE_OFFER_READER`, `storedSolutionOf`, `readPkfareOffer`, the members the copy keeps, the price's
// fees and their types, the travellers' order and ids, `OTHER` as the offer's content type, and the cabins read.
// 2026-12-17: accepted with the owner's go for wave 88.
//
// OBE-161 (2026-12-17; plan key BM6-04; the owner's answer to ADR-0030 question 6 of 2026-12-17, "First release without
// low-cost"; the lead's rulings in the block's note of 2026-12-17, point 3) completes the reader; the stored copy, its
// members and `storedSolutionOf` and `shoppingIndexOf` stay as they are:
//   - the reference (`supplierOfferRef`, stored in `flight_offers.supplier_offer_ref`) is the complete price reference
//     of price-reference.ts, built from the stored copy alone: `solutionId` whole among the members by which PrecisePricing
//     names the offer. A solution without a member PrecisePricing requires (a segment's booking code among them) is
//     unreadable: dropped and counted, never guessed;
//   - the content type (`source`) is OBE-153's mapping of the supplier's value (ADR-0030 Annex A rule 2.4): exactly one
//     `ContentSource` tag (`multiTags`) whose code is `GDS` or `NDC` gives that value; any other code, several tags or
//     none give `OTHER`. Never `LCC`, `LTC`, `PYTON` or `EAC`: under the owner's answer no offer is flagged low-cost, so
//     the neutral offer has no low-cost flag in this release, and no offer is dropped for lacking a mark. What the tags
//     mean is PKFare's question Q45, open: the reading takes the tag's name only;
//   - the included bags, for reference only (Shopping's `baggageMap`, PKF-018; whether they bind is PKF-019, Q18): per
//     traveller type (`ADT`, `CHD`, `INF`), the one entry whose `segmentIndexList` names the segment (counted from 1
//     across the offer's journeys, the segments' own numbering) gives the checked bags (`baggageAmount` "nPC" the
//     quantity n, `baggageWeight` "nKG" or "nLB" the weight) and the cabin bags (`carryOnAmount`, `carryOnWeight`). A
//     null or any other value leaves that member `null`, and no entry or several leave the bags `null`: never guessed,
//     and never making the offer unreadable;
//   - the change and refund conditions stay `null` (Shopping's mini rules are for reference only, and the copy leaves
//     `miniRuleMap` out), so the like-for-like key of OBE-117 stays `null` and the merge removes no PKFare offer; every
//     other value the key compares (each segment's carrier, number, airports and local times, each traveller's cabin
//     and checked bags) is read.
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// each of these readings, the bags' forms read (a whole number of pieces or of kilograms or pounds), and the names.
// 2026-12-18: accepted with the owner's go for wave 89.
import { Decimal } from "decimal.js";
import type {
  CabinClass,
  NeutralBags,
  NeutralFareDetail,
  NeutralFee,
  NeutralItinerary,
  NeutralOffer,
  NeutralSegment,
  NeutralTravellerPricing,
  OfferContentType,
  StoredOfferReader,
  TravellerType,
} from "../../interface";
import { encodePkfarePriceReference, priceReferenceOf } from "./price-reference";
import { PKFARE_SUPPLIER } from "./supplier";

/** The supplier whose rows this reader reads (supplier.ts). */
export { PKFARE_SUPPLIER };

type JsonObject = Record<string, unknown>;
type Plain = string | number | boolean | null;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPlain = (value: unknown): value is Plain =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);

const DECIMAL = /^\d+(?:\.\d+)?$/;
const IATA_LOCATION = /^[A-Z]{3}$/;
const CARRIER = /^[A-Z0-9]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const JOURNEY = /^journey_(\d+)$/;

/** An amount of the answer (a JSON number or a decimal text, not negative), or `undefined`. */
function amount(value: unknown): Decimal | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return new Decimal(value);
  }
  return typeof value === "string" && DECIMAL.test(value) ? new Decimal(value) : undefined;
}

/** A decimal string of `value`, never in exponent form. */
const decimalText = (value: Decimal): string => value.toFixed();

// ---- The stored copy ----------------------------------------------------------------------------------------------

/** The members of a solution the copy keeps as they are (plain values only). */
const SOLUTION_MEMBERS = Object.freeze([
  "solutionId",
  "solutionKey",
  "fareType",
  "currency",
  "platingCarrier",
  "adults",
  "children",
  "infants",
  "adtFare",
  "adtTax",
  "chdFare",
  "chdTax",
  "infFare",
  "infTax",
  "tktFee",
  "platformServiceFee",
  "merchantFee",
  "qCharge",
] as const);

/** The members of a flight the copy keeps. */
const FLIGHT_MEMBERS = Object.freeze(["flightId", "journeyTime", "transferCount", "lastTktTime"] as const);

/** The members of a segment the copy keeps. */
const SEGMENT_MEMBERS = Object.freeze([
  "segmentId",
  "airline",
  "flightNum",
  "equipment",
  "cabinClass",
  "bookingCode",
  "availabilityCount",
  "departure",
  "arrival",
  "departureTerminal",
  "arrivalTerminal",
  "strDepartureDate",
  "strDepartureTime",
  "strArrivalDate",
  "strArrivalTime",
  "flightTime",
  "stayTime",
  "codeShare",
  "opFltNo",
  "opFltAirline",
  "stopover",
  "fareBasis",
] as const);

/** The members of a `baggageMap` entry the copy keeps. */
const BAGGAGE_MEMBERS = Object.freeze([
  "baggageAmount",
  "baggageWeight",
  "carryOnAmount",
  "carryOnWeight",
  "carryOnSize",
] as const);

/** The members of a `multiTags` entry the copy keeps. */
const TAG_MEMBERS = Object.freeze(["tagCode", "tagName"] as const);

/** The plain values of `members` that `from` holds. */
function pick(from: JsonObject, members: readonly string[]): JsonObject {
  const copy: JsonObject = {};
  for (const member of members) {
    const value = from[member];
    if (isPlain(value)) {
      copy[member] = value;
    }
  }
  return copy;
}

/** `baggageMap`: per traveller type, its entries with their named members and the segments they apply to. */
function baggageCopy(value: unknown): JsonObject | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const copy: JsonObject = {};
  for (const [type, entries] of Object.entries(value)) {
    if (/^[A-Z]{3}$/.test(type)) {
      copy[type] = records(entries).map((entry) => ({
        ...pick(entry, BAGGAGE_MEMBERS),
        segmentIndexList: Array.isArray(entry["segmentIndexList"])
          ? entry["segmentIndexList"].filter((index): index is number => Number.isInteger(index))
          : [],
      }));
    }
  }
  return copy;
}

/** `multiTags`: per tag type, its tags with their code and name. */
function tagsCopy(value: unknown): JsonObject | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const copy: JsonObject = {};
  for (const [type, tags] of Object.entries(value)) {
    if (/^[A-Za-z]{1,40}$/.test(type)) {
      copy[type] = records(tags).map((tag) => pick(tag, TAG_MEMBERS));
    }
  }
  return copy;
}

/** The flights and segments of an answer's `data`, by their ids. */
export interface ShoppingIndex {
  readonly flights: ReadonlyMap<string, JsonObject>;
  readonly segments: ReadonlyMap<string, JsonObject>;
}

/** The flights and segments of a Shopping answer's `data`, by id (`flightId`, `segmentId`). */
export function shoppingIndexOf(data: JsonObject): ShoppingIndex {
  const byId = (items: unknown, id: string): Map<string, JsonObject> =>
    new Map(records(items).flatMap((item) => (typeof item[id] === "string" ? [[item[id], item]] : [])));
  return { flights: byId(data["flights"], "flightId"), segments: byId(data["segments"], "segmentId") };
}

/** A flight's segment ids: `segmengtIds`, as PKFare spells it, or `segmentIds`. */
function segmentIdsOf(flight: JsonObject): unknown[] | undefined {
  const ids = flight["segmengtIds"] ?? flight["segmentIds"];
  return Array.isArray(ids) ? ids : undefined;
}

/**
 * The payload a search stores of `solution` (see the file header): its named members, and its journeys with the flights
 * and segments of `index` they name; `undefined` when it names a flight or a segment the answer lacks, or no journey.
 */
export function storedSolutionOf(solution: unknown, index: ShoppingIndex): JsonObject | undefined {
  if (!isRecord(solution) || !isRecord(solution["journeys"])) {
    return undefined;
  }
  const journeys = Object.entries(solution["journeys"])
    .flatMap(([name, flightIds]) => {
      const match = JOURNEY.exec(name);
      return match === null ? [] : [{ order: Number(match[1]), flightIds }];
    })
    .sort((a, b) => a.order - b.order);
  if (journeys.length === 0) {
    return undefined;
  }
  const copied: JsonObject[] = [];
  for (const journey of journeys) {
    if (!Array.isArray(journey.flightIds) || journey.flightIds.length === 0) {
      return undefined;
    }
    const flights: JsonObject[] = [];
    for (const flightId of journey.flightIds) {
      const flight = typeof flightId === "string" ? index.flights.get(flightId) : undefined;
      const segmentIds = flight === undefined ? undefined : segmentIdsOf(flight);
      if (flight === undefined || segmentIds === undefined || segmentIds.length === 0) {
        return undefined;
      }
      const segments: JsonObject[] = [];
      for (const segmentId of segmentIds) {
        const segment = typeof segmentId === "string" ? index.segments.get(segmentId) : undefined;
        if (segment === undefined) {
          return undefined;
        }
        segments.push(pick(segment, SEGMENT_MEMBERS));
      }
      flights.push({ ...pick(flight, FLIGHT_MEMBERS), segments });
    }
    copied.push({ flights });
  }
  const baggageMap = baggageCopy(solution["baggageMap"]);
  const multiTags = tagsCopy(solution["multiTags"]);
  return {
    ...pick(solution, SOLUTION_MEMBERS),
    journeys: copied,
    ...(baggageMap === undefined ? {} : { baggageMap }),
    ...(multiTags === undefined ? {} : { multiTags }),
  };
}

// ---- The reading ----------------------------------------------------------------------------------------------------

/** The contract's cabins for PKFare's words (`ECONOMY` as the answers give it, `Business` as requests name it). */
const CABINS: Readonly<Record<string, CabinClass>> = Object.freeze({
  ECONOMY: "ECONOMY",
  PREMIUMECONOMY: "PREMIUM_ECONOMY",
  PREMIUM_ECONOMY: "PREMIUM_ECONOMY",
  BUSINESS: "BUSINESS",
  FIRST: "FIRST",
});

/**
 * The traveller types of a solution: PKFare's prefix of its amounts, the contract's type, the count's member, and the
 * type's key in `baggageMap`.
 */
const TRAVELLER_TYPES = Object.freeze([
  { prefix: "adt", type: "ADULT", count: "adults", bags: "ADT" },
  { prefix: "chd", type: "CHILD", count: "children", bags: "CHD" },
  { prefix: "inf", type: "HELD_INFANT", count: "infants", bags: "INF" },
] as const satisfies ReadonlyArray<{ prefix: string; type: TravellerType; count: string; bags: string }>);

/** A number of pieces (`baggageAmount`, `carryOnAmount`): "nPC". */
const PIECES = /^(\d{1,3})PC$/;
/** A weight (`baggageWeight`, `carryOnWeight`): a whole number of kilograms or pounds. */
const WEIGHT = /^(\d{1,4})(KG|LB)$/;

/** The bags of a pieces value and a weight value: `null` when neither is of a form read (see the file header). */
function allowanceOf(pieces: unknown, weight: unknown): NeutralBags | null {
  const quantity = typeof pieces === "string" ? PIECES.exec(pieces) : null;
  const weighed = typeof weight === "string" ? WEIGHT.exec(weight) : null;
  if (quantity === null && weighed === null) {
    return null;
  }
  return {
    quantity: quantity === null ? null : Number(quantity[1]),
    weight: weighed === null ? null : Number(weighed[1]),
    weightUnit: weighed?.[2] ?? null,
  };
}

/** The checked and cabin bags of a traveller type on the segment numbered `segment` (from 1), by `baggageMap`. */
function bagsOf(
  baggageMap: unknown,
  type: string,
  segment: number,
): { checkedBags: NeutralBags | null; cabinBags: NeutralBags | null } {
  const entries = isRecord(baggageMap) ? records(baggageMap[type]) : [];
  const named = entries.filter(
    (entry) => Array.isArray(entry["segmentIndexList"]) && entry["segmentIndexList"].includes(segment),
  );
  const [entry] = named;
  if (named.length !== 1 || entry === undefined) {
    return { checkedBags: null, cabinBags: null };
  }
  return {
    checkedBags: allowanceOf(entry["baggageAmount"], entry["baggageWeight"]),
    cabinBags: allowanceOf(entry["carryOnAmount"], entry["carryOnWeight"]),
  };
}

/** The content type of the supplier's value: the one `ContentSource` tag `GDS` or `NDC`, else `OTHER`. */
function contentTypeOf(multiTags: unknown): Extract<OfferContentType, "GDS" | "NDC" | "OTHER"> {
  const tags = isRecord(multiTags) ? multiTags["ContentSource"] : undefined;
  if (!Array.isArray(tags) || tags.length !== 1 || !isRecord(tags[0])) {
    return "OTHER";
  }
  const code = tags[0]["tagCode"];
  return code === "GDS" || code === "NDC" ? code : "OTHER";
}

/** A local date-time of a segment (`YYYY-MM-DDTHH:MM:00`), from its date and time members, or `undefined`. */
function localAt(date: unknown, time: unknown): string | undefined {
  if (typeof date !== "string" || !DATE.test(date) || typeof time !== "string" || !TIME.test(time)) {
    return undefined;
  }
  const local = `${date}T${time}:00`;
  const parsed = Date.parse(`${local}Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 19) === local ? local : undefined;
}

/** Minutes since the epoch of a local date-time read as UTC: differences of times in one place are exact. */
const localEpochMinutes = (local: string): number => Math.floor(Date.parse(`${local}Z`) / 60_000);

/** `PT{h}H{m}M` of a number of minutes. */
function isoDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return `PT${rest}M`;
  }
  return rest === 0 ? `PT${hours}H` : `PT${hours}H${rest}M`;
}

/** One stored segment as the neutral segment numbered `id` inside the offer, or `undefined`. */
function readSegment(value: JsonObject, id: string): NeutralSegment | undefined {
  const origin = text(value["departure"]);
  const destination = text(value["arrival"]);
  const departureAt = localAt(value["strDepartureDate"], value["strDepartureTime"]);
  const arrivalAt = localAt(value["strArrivalDate"], value["strArrivalTime"]);
  const carrierCode = text(value["airline"]);
  const number = text(value["flightNum"]);
  if (
    origin === undefined ||
    !IATA_LOCATION.test(origin) ||
    destination === undefined ||
    !IATA_LOCATION.test(destination) ||
    departureAt === undefined ||
    arrivalAt === undefined ||
    carrierCode === undefined ||
    !CARRIER.test(carrierCode) ||
    number === undefined
  ) {
    return undefined;
  }
  const operating = text(value["opFltAirline"]);
  const minutes = count(value["flightTime"]);
  return {
    id,
    departure: { iataCode: origin, terminal: text(value["departureTerminal"]) ?? null, at: departureAt },
    arrival: { iataCode: destination, terminal: text(value["arrivalTerminal"]) ?? null, at: arrivalAt },
    carrierCode,
    number,
    operatingCarrier: operating !== undefined && CARRIER.test(operating) ? operating : null,
    aircraft: text(value["equipment"]) ?? null,
    duration: minutes === undefined ? null : isoDuration(minutes),
    durationMinutes: minutes ?? null,
    numberOfStops: 0,
    stops: [],
    co2Emissions: [],
    blacklistedInEU: undefined,
  };
}

/** A segment's fare detail of a traveller: its cabin, fare basis and booking code, and the type's bags. */
function fareDetailOf(
  segment: NeutralSegment,
  stored: JsonObject,
  bags: { checkedBags: NeutralBags | null; cabinBags: NeutralBags | null },
): NeutralFareDetail {
  const cabin = text(stored["cabinClass"])?.toUpperCase().replaceAll(" ", "");
  return {
    segmentId: segment.id,
    cabin: (cabin === undefined ? undefined : CABINS[cabin]) ?? null,
    fareBasis: text(stored["fareBasis"]) ?? null,
    brandedFare: null,
    brandedFareLabel: null,
    bookingClass: text(stored["bookingCode"]) ?? null,
    isAllotment: undefined,
    checkedBags: bags.checkedBags,
    cabinBags: bags.cabinBags,
    amenities: [],
  };
}

/** The itineraries of a stored payload's journeys, with each segment's stored copy, or `undefined`. */
function readJourneys(
  journeys: unknown,
): { itineraries: NeutralItinerary[]; segments: Array<[NeutralSegment, JsonObject]> } | undefined {
  const stored = records(journeys);
  if (stored.length === 0 || !Array.isArray(journeys) || stored.length !== journeys.length) {
    return undefined;
  }
  const itineraries: NeutralItinerary[] = [];
  const all: Array<[NeutralSegment, JsonObject]> = [];
  for (const journey of stored) {
    const flights = records(journey["flights"]);
    const segments: NeutralSegment[] = [];
    let minutes = 0;
    let known = true;
    for (const flight of flights) {
      const journeyTime = count(flight["journeyTime"]);
      if (journeyTime === undefined) {
        known = false;
      }
      minutes += journeyTime ?? 0;
      for (const raw of records(flight["segments"])) {
        const segment = readSegment(raw, String(all.length + 1));
        if (segment === undefined) {
          return undefined;
        }
        segments.push(segment);
        all.push([segment, raw]);
      }
    }
    const first = segments[0];
    const last = segments.at(-1);
    if (flights.length === 0 || first === undefined || last === undefined) {
      return undefined;
    }
    // One flight per journey in every recorded answer: its `journeyTime`; else the time from the first departure to the
    // last arrival, which local times of two places can only approximate.
    const durationMinutes =
      known && flights.length === 1
        ? minutes
        : Math.max(0, localEpochMinutes(last.arrival.at) - localEpochMinutes(first.departure.at));
    itineraries.push({ duration: isoDuration(durationMinutes), durationMinutes, segments });
  }
  return { itineraries, segments: all };
}

/** The neutral offer of a stored PKFare payload, or `undefined` when it cannot be read (see the file header). */
export function readPkfareOffer(payload: unknown): NeutralOffer | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  // The complete price reference (price-reference.ts): a solution without it is unreadable (OBE-161).
  const reference = priceReferenceOf(payload);
  const currency = text(payload["currency"]);
  if (reference === undefined || currency === undefined || !CURRENCY.test(currency)) {
    return undefined;
  }
  const supplierOfferRef = encodePkfarePriceReference(reference);
  const read = readJourneys(payload["journeys"]);
  const tktFee = amount(payload["tktFee"]);
  const platformServiceFee = amount(payload["platformServiceFee"]);
  const merchantFee = amount(payload["merchantFee"]);
  if (
    read === undefined ||
    tktFee === undefined ||
    platformServiceFee === undefined ||
    merchantFee === undefined
  ) {
    return undefined;
  }
  // The travellers of each type, with the type's fare and tax; a type it counts without them is unreadable.
  const types: Array<{ type: TravellerType; bags: string; travellers: number; fare: Decimal; tax: Decimal }> =
    [];
  for (const { prefix, type, count: member, bags } of TRAVELLER_TYPES) {
    const travellers = count(payload[member]);
    if (travellers === undefined) {
      return undefined;
    }
    if (travellers === 0) {
      continue;
    }
    const fare = amount(payload[`${prefix}Fare`]);
    const tax = amount(payload[`${prefix}Tax`]);
    if (fare === undefined || tax === undefined) {
      return undefined;
    }
    types.push({ type, bags, travellers, fare, tax });
  }
  const adults = types.find(({ type }) => type === "ADULT")?.travellers ?? 0;
  const infants = types.find(({ type }) => type === "HELD_INFANT")?.travellers ?? 0;
  if (adults === 0 || infants > adults) {
    return undefined;
  }
  const travelerPricings: NeutralTravellerPricing[] = [];
  let base = new Decimal(0);
  let fares = new Decimal(0);
  let travellers = 0;
  for (const { type, bags, travellers: of, fare, tax } of types) {
    // The type's bags per segment (each segment's number inside the offer is its id, from 1).
    const bagsBySegment = read.segments.map(([segment]) =>
      bagsOf(payload["baggageMap"], bags, Number(segment.id)),
    );
    for (let index = 0; index < of; index += 1) {
      travellers += 1;
      travelerPricings.push({
        travelerId: String(travellers),
        travelerType: type,
        fareOption: "STANDARD",
        // An infant travels with the adult of its own rank (adults are numbered first, from 1).
        associatedAdultId: type === "HELD_INFANT" ? String(index + 1) : null,
        total: decimalText(fare.plus(tax)),
        base: decimalText(fare),
        taxes: [],
        fareDetails: read.segments.map(([segment, stored], position) =>
          fareDetailOf(segment, stored, bagsBySegment[position] ?? { checkedBags: null, cabinBags: null }),
        ),
      });
      base = base.plus(fare);
      fares = fares.plus(fare).plus(tax);
    }
  }
  const ticketing = tktFee.times(travellers);
  const fees: NeutralFee[] = [
    { type: "TICKETING", amount: ticketing },
    { type: "SUPPLIER", amount: platformServiceFee },
    { type: "FORM_OF_PAYMENT", amount: merchantFee },
  ]
    .filter((fee) => !fee.amount.isZero())
    .map((fee) => ({ type: fee.type, amount: decimalText(fee.amount) }));
  const total = decimalText(fares.plus(ticketing).plus(platformServiceFee).plus(merchantFee));
  const plating = text(payload["platingCarrier"]);
  return {
    supplierOfferRef,
    source: contentTypeOf(payload["multiTags"]),
    itineraries: read.itineraries,
    travelerPricings,
    price: { currency, total, base: decimalText(base), grandTotal: total, fees },
    validatingAirlineCodes: plating !== undefined && CARRIER.test(plating) ? [plating] : [],
    lastTicketingDate: null,
    lastTicketingDateTime: null,
    numberOfBookableSeats: null,
    instantTicketingRequired: false,
    paymentCardRequired: undefined,
    oneWay: undefined,
    isUpsellOffer: undefined,
    upsellFlightOfferIds: [],
    refundable: null,
    changeable: null,
  };
}

/** The pure reader of a stored PKFare offer (`flight_offers.payload`): `readPkfareOffer`. */
export const PKFARE_OFFER_READER: StoredOfferReader = Object.freeze({ readOffer: readPkfareOffer });

/**
 * The reader's rules of an amount and of a count, and its traveller types, by which the price call computes a priced
 * offer's expected debit apart from the price (OBE-165, price-call.ts `expectedDebitOf`).
 */
export { amount as pkfareAmount, count as pkfareCount, TRAVELLER_TYPES as PKFARE_TRAVELLER_TYPES };
