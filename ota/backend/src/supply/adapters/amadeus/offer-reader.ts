// The Amadeus adapter's pure offer reader (OBE-118; multi-supplier plan §4.2, ADR-0030 items 1 and 4, OADR-0019
// items 1, 2 and 8): a verbatim Amadeus flight offer, as Flight Offers Search, Flight Offers Price, Branded Fares
// Upsell and Flight Create Orders answer it and as `flight_offers.payload` stores it, read into the neutral offer of
// src/supply/interface/. `parseOffer` and its helpers moved here from shopping/offers.mapper.ts unchanged, but for
// their types, which are the neutral ones, and the Amadeus offer id, which is the offer's supplier offer reference
// (`supplierOfferRef`, opaque text; PKF-022, OBE-113's note).
//
// Pure: no I/O, no clock, no injection. It imports the interface's types and nothing else of the app: no business
// module (`shopping`, `checkout`, `bookings`, `payments`, `console`, `pricing`; X-060 step 2). Its helpers are its
// own copies; the mapper keeps those it still needs to render an offer. Business code never imports this file: the
// look-up of src/supply/readers/ answers it for a row whose supplier is `amadeus`, and the Amadeus-only sites ask the
// look-up for it behind a guard (OBE-118 steps 2 and 3). Proposed (lead), made after the owner's go for wave 73 and
// named in the wave's report, where the owner may change it: the file's name and the name `AMADEUS_OFFER_READER`.
// 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals").
import type {
  CabinClass,
  NeutralBags,
  NeutralEndpoint,
  NeutralFareDetail,
  NeutralItinerary,
  NeutralOffer,
  NeutralPrice,
  NeutralSegment,
  NeutralTravellerPricing,
  OfferContentType,
  StoredOfferReader,
  TravellerType,
} from "../../interface";

// ---- Enumerations of the document ---------------------------------------------------------------------------------

const TRAVEL_CLASSES: readonly CabinClass[] = Object.freeze([
  "ECONOMY",
  "PREMIUM_ECONOMY",
  "BUSINESS",
  "FIRST",
]);
/**
 * Amadeus's own values of an offer's `source` (`AmadeusFlightOfferSource`): the reader keeps these five, and an offer
 * with any other value is unreadable. The neutral offer's `source` takes the seven content types of
 * `FlightOfferSource`, of which these are five; a Velexis source's offer gets its content type when the search stores
 * it (src/supply/registry/content-type.ts, OBE-153 steps 3 and 4).
 */
const OFFER_SOURCES: readonly Extract<OfferContentType, "GDS" | "LTC" | "PYTON" | "EAC" | "NDC">[] =
  Object.freeze(["GDS", "LTC", "PYTON", "EAC", "NDC"]);
const TRAVELER_TYPES: readonly TravellerType[] = Object.freeze([
  "ADULT",
  "CHILD",
  "SENIOR",
  "YOUNG",
  "HELD_INFANT",
  "SEATED_INFANT",
  "STUDENT",
]);

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

// ---- Loose JSON readers (the payload is stored jsonb, read defensively) ---------------------------------------

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;
const flag = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const decimal = (value: unknown): string | undefined =>
  typeof value === "string" && DECIMAL.test(value) ? value : undefined;
const IATA_LOCATION = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---- Times ---------------------------------------------------------------------------------------------------------

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?/;
const ISO_DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/**
 * An Amadeus local date-time (`2027-01-15T06:00:00`, fractions and offsets dropped) as `YYYY-MM-DDTHH:MM:SS`, or
 * `undefined` when it names no real time (`24:00`, 30 February): the minutes and `timestamp` columns could not hold it.
 */
export function localDateTime(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = LOCAL_DATE_TIME.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, year, month, day, hour, minute, second] = match;
  const local = `${year}-${month}-${day}T${hour}:${minute}:${second ?? "00"}`;
  const parsed = Date.parse(`${local}Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 19) === local ? local : undefined;
}

/** Minutes since the epoch of a local date-time read as UTC: differences of times in one place are exact. */
function localEpochMinutes(local: string): number {
  return Math.floor(Date.parse(`${local}Z`) / 60_000);
}

/** Minutes of an ISO 8601 duration (`PT5H45M`, `P1DT2H`), seconds rounded down; `undefined` when malformed. */
export function parseIsoDuration(value: unknown): number | undefined {
  if (typeof value !== "string" || value === "P" || value.endsWith("T")) {
    return undefined;
  }
  const match = ISO_DURATION.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, days, hours, minutes, seconds] = match;
  const part = (digits: string | undefined): number =>
    digits === undefined ? 0 : Number.parseInt(digits, 10);
  return (
    part(days) * 1440 + part(hours) * 60 + part(minutes) + Math.floor(Number.parseFloat(seconds ?? "0") / 60)
  );
}

/**
 * `PT{h}H{m}M` of a number of minutes: what `parseIsoDuration` reads back. The moved unit test of the durations reads
 * and writes them together; the offer mapper writes layovers with its own copy.
 */
export function isoDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return `PT${rest}M`;
  }
  return rest === 0 ? `PT${hours}H` : `PT${hours}H${rest}M`;
}

// ---- The offer ------------------------------------------------------------------------------------------------------

function parseEndpoint(value: unknown): NeutralEndpoint | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const iataCode = text(value["iataCode"]);
  const at = localDateTime(value["at"]);
  if (iataCode === undefined || !IATA_LOCATION.test(iataCode) || at === undefined) {
    return undefined;
  }
  return { iataCode, terminal: text(value["terminal"]) ?? null, at };
}

function parseSegment(value: JsonObject): NeutralSegment | undefined {
  const departure = parseEndpoint(value["departure"]);
  const arrival = parseEndpoint(value["arrival"]);
  const carrierCode = text(value["carrierCode"]);
  const number = text(value["number"]);
  const id = text(value["id"]);
  if (departure === undefined || arrival === undefined || carrierCode === undefined || number === undefined) {
    return undefined;
  }
  const operating = isRecord(value["operating"]) ? text(value["operating"]["carrierCode"]) : undefined;
  const aircraft = isRecord(value["aircraft"]) ? text(value["aircraft"]["code"]) : undefined;
  const duration = text(value["duration"]) ?? null;
  return {
    id: id ?? "",
    departure,
    arrival,
    carrierCode,
    number,
    operatingCarrier: operating ?? null,
    aircraft: aircraft ?? null,
    duration,
    durationMinutes: parseIsoDuration(duration) ?? null,
    numberOfStops: integer(value["numberOfStops"]) ?? 0,
    stops: records(value["stops"]),
    co2Emissions: records(value["co2Emissions"]),
    blacklistedInEU: flag(value["blacklistedInEU"]),
  };
}

function parseItinerary(value: JsonObject): NeutralItinerary | undefined {
  const segments: NeutralSegment[] = [];
  for (const raw of records(value["segments"])) {
    const segment = parseSegment(raw);
    if (segment === undefined) {
      return undefined;
    }
    segments.push(segment);
  }
  const first = segments[0];
  const last = segments.at(-1);
  if (first === undefined || last === undefined) {
    return undefined;
  }
  const duration = text(value["duration"]) ?? null;
  const fromSegments = segments.every((segment) => segment.durationMinutes !== null)
    ? segments.reduce((sum, segment) => sum + (segment.durationMinutes ?? 0), 0) +
      segments.slice(1).reduce((sum, segment, index) => {
        const previous = segments[index];
        return previous === undefined
          ? sum
          : sum +
              Math.max(0, localEpochMinutes(segment.departure.at) - localEpochMinutes(previous.arrival.at));
      }, 0)
    : Math.max(0, localEpochMinutes(last.arrival.at) - localEpochMinutes(first.departure.at));
  return { duration, durationMinutes: parseIsoDuration(duration) ?? fromSegments, segments };
}

function parseBags(value: unknown): NeutralBags | null {
  if (!isRecord(value)) {
    return null;
  }
  // A negative allowance is no allowance anyone can read (and `min_checked_bags` must be at least 0): unknown.
  const count = (field: string): number | null => {
    const read = integer(value[field]);
    return read === undefined || read < 0 ? null : read;
  };
  const quantity = count("quantity");
  const weight = count("weight");
  if (quantity === null && weight === null) {
    return null;
  }
  return { quantity, weight, weightUnit: text(value["weightUnit"]) ?? null };
}

function parseFareDetail(value: JsonObject): NeutralFareDetail | undefined {
  const segmentId = text(value["segmentId"]);
  if (segmentId === undefined) {
    return undefined;
  }
  const cabin = value["cabin"];
  return {
    segmentId,
    cabin: oneOf(cabin, TRAVEL_CLASSES) ? cabin : null,
    fareBasis: text(value["fareBasis"]) ?? null,
    brandedFare: text(value["brandedFare"]) ?? null,
    brandedFareLabel: text(value["brandedFareLabel"]) ?? null,
    bookingClass: text(value["class"]) ?? null,
    isAllotment: flag(value["isAllotment"]),
    checkedBags: parseBags(value["includedCheckedBags"]),
    cabinBags: parseBags(value["includedCabinBags"]),
    amenities: records(value["amenities"]),
  };
}

function parseTravelerPricing(value: JsonObject): NeutralTravellerPricing | undefined {
  const travelerId = text(value["travelerId"]);
  const travelerType = value["travelerType"];
  if (travelerId === undefined || !oneOf(travelerType, TRAVELER_TYPES)) {
    return undefined;
  }
  const price = isRecord(value["price"]) ? value["price"] : {};
  return {
    travelerId,
    travelerType,
    fareOption: text(value["fareOption"]) ?? "STANDARD",
    associatedAdultId: text(value["associatedAdultId"]) ?? null,
    total: decimal(price["total"]) ?? null,
    base: decimal(price["base"]) ?? null,
    taxes: records(price["taxes"]).flatMap((tax) => {
      const code = text(tax["code"]);
      const amount = decimal(tax["amount"]);
      return code === undefined || amount === undefined ? [] : [{ code, amount }];
    }),
    fareDetails: records(value["fareDetailsBySegment"]).flatMap((detail) => parseFareDetail(detail) ?? []),
  };
}

function parsePrice(value: unknown): NeutralPrice | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const currency = text(value["currency"]);
  const total = decimal(value["total"]);
  const base = decimal(value["base"]);
  if (currency === undefined || !/^[A-Z]{3}$/.test(currency) || total === undefined || base === undefined) {
    return undefined;
  }
  return {
    currency,
    total,
    base,
    grandTotal: decimal(value["grandTotal"]) ?? total,
    fees: records(value["fees"]).flatMap((fee) => {
      const type = text(fee["type"]);
      const amount = decimal(fee["amount"]);
      return type === undefined || amount === undefined ? [] : [{ type, amount }];
    }),
  };
}

/** An amenity naming a refund or a change, and one negating it (`NON REFUNDABLE`, `NO CHANGE`, `REFUND NOT …`). */
const amenityPatterns = (word: string): { readonly names: RegExp; readonly negates: RegExp } => ({
  names: new RegExp(word, "i"),
  negates: new RegExp(`\\b(?:NON|NOT|NO)[\\s-]*${word}|${word}\\w*\\s+NOT\\b`, "i"),
});
const REFUND = amenityPatterns("REFUND");
const CHANGE = amenityPatterns("(?:CHANGE|EXCHANGE|REBOOK)");

/**
 * Known refundability and changeability: the fare rules (`fareRules.rules[]`, category REFUND or EXCHANGE, not
 * applicable = no) decide; otherwise a branded-fare amenity naming a refund or a change (included or chargeable)
 * says yes, and one negating it (`NON REFUNDABLE TICKET`) says no; otherwise unknown. Missing amenities never say no.
 */
function conditionsOf(
  offer: JsonObject,
  pricings: readonly NeutralTravellerPricing[],
): { refundable: boolean | null; changeable: boolean | null } {
  const rules = isRecord(offer["fareRules"]) ? records(offer["fareRules"]["rules"]) : [];
  const fromRules = (categories: readonly string[]): boolean | null => {
    const matching = rules.filter((rule) => categories.includes(String(rule["category"])));
    if (matching.length === 0) {
      return null;
    }
    return matching.some((rule) => rule["notApplicable"] !== true);
  };
  const descriptions = pricings.flatMap((pricing) =>
    pricing.fareDetails.flatMap((detail) =>
      detail.amenities.flatMap((amenity) => text(amenity["description"]) ?? []),
    ),
  );
  const fromAmenities = (pattern: { readonly names: RegExp; readonly negates: RegExp }): boolean | null => {
    if (
      descriptions.some(
        (description) => pattern.names.test(description) && !pattern.negates.test(description),
      )
    ) {
      return true;
    }
    return descriptions.some((description) => pattern.negates.test(description)) ? false : null;
  };
  return {
    refundable: fromRules(["REFUND"]) ?? fromAmenities(REFUND),
    changeable: fromRules(["EXCHANGE", "REBOOK", "REISSUE"]) ?? fromAmenities(CHANGE),
  };
}

/**
 * A checked reading of an Amadeus flight offer, or `undefined` when it cannot be shown or priced: no id, an itinerary
 * without segments, a segment without its airports, real local times, carrier or flight number, a price without a
 * currency, total and base, or a traveller pricing without its traveller id and type (or a traveller id twice).
 */
export function parseOffer(payload: unknown): NeutralOffer | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const supplierOfferRef = text(payload["id"]);
  const price = parsePrice(payload["price"]);
  const rawItineraries = records(payload["itineraries"]);
  if (supplierOfferRef === undefined || price === undefined || rawItineraries.length === 0) {
    return undefined;
  }
  const itineraries: NeutralItinerary[] = [];
  for (const raw of rawItineraries) {
    const itinerary = parseItinerary(raw);
    if (itinerary === undefined) {
      return undefined;
    }
    itineraries.push(itinerary);
  }
  const source = payload["source"] ?? "GDS";
  if (!oneOf(source, OFFER_SOURCES)) {
    return undefined;
  }
  // Every traveller pricing must be read: customer scope rewrites the prices of the ones it reads (by traveller id),
  // so one it skipped would keep its net amounts inside `amadeus`.
  const rawPricings: unknown[] = Array.isArray(payload["travelerPricings"])
    ? payload["travelerPricings"]
    : [];
  const travelerPricings: NeutralTravellerPricing[] = [];
  for (const raw of rawPricings) {
    const pricing = isRecord(raw) ? parseTravelerPricing(raw) : undefined;
    if (pricing === undefined || travelerPricings.some((other) => other.travelerId === pricing.travelerId)) {
      return undefined;
    }
    travelerPricings.push(pricing);
  }
  const lastTicketingDate = text(payload["lastTicketingDate"]);
  const seats = integer(payload["numberOfBookableSeats"]);
  return {
    supplierOfferRef,
    source,
    itineraries,
    travelerPricings,
    price,
    validatingAirlineCodes: strings(payload["validatingAirlineCodes"]),
    lastTicketingDate:
      lastTicketingDate !== undefined && DATE.test(lastTicketingDate.slice(0, 10))
        ? lastTicketingDate.slice(0, 10)
        : null,
    lastTicketingDateTime: localDateTime(payload["lastTicketingDateTime"]) ?? null,
    numberOfBookableSeats: seats !== undefined && seats >= 1 && seats <= 9 ? seats : null,
    instantTicketingRequired: payload["instantTicketingRequired"] === true,
    paymentCardRequired: flag(payload["paymentCardRequired"]),
    oneWay: flag(payload["oneWay"]),
    isUpsellOffer: flag(payload["isUpsellOffer"]),
    upsellFlightOfferIds: strings(payload["upsellFlightOfferIds"]),
    ...conditionsOf(payload, travelerPricings),
  };
}

/** The pure reader of a stored Amadeus offer (`flight_offers.payload`): `parseOffer`. */
export const AMADEUS_OFFER_READER: StoredOfferReader = Object.freeze({ readOffer: parseOffer });
