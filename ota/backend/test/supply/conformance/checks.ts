// The checks the cases of the conformance suite share (OBE-122; see harness.ts): the shape of a neutral offer, the
// public and the full text of an error, the search for a value in what a call left behind, and the copies the cases
// make (a stored copy, a frozen query). Each check fails with Vitest's `expect`, so a case that runs it fails with an
// assertion and its message names what was found where. Proposed (lead), made after the owner's go for wave 76 and
// named in the wave's report, where the owner may change it: the names of this file (`expectNeutralOffer`,
// `publicError`, `neutralError`, `fullErrorText`, `textOf`, `Place`, `Hidden`, `expectNoneFound`, `expectNoCardNumber`,
// `expectNoErrorCode`, `storedCopy`, `frozenCopy`). 2026-11-30: accepted with the owner's go for wave 77 ("and then
// start wave 77").
// 2026-12-09 (OBE-140): `madeUpCardNumber`, the card number a scenario of part 2 plants, joins the file.
import { randomBytes } from "node:crypto";
import { AppError, toErrorEnvelope } from "@velexis/errors";
import { holdsCardNumber } from "@velexis/logger";
import { expect } from "vitest";
import type {
  NeutralBags,
  NeutralEndpoint,
  NeutralFareDetail,
  NeutralItinerary,
  NeutralOffer,
  NeutralPrice,
  NeutralSegment,
  NeutralTravellerPricing,
  OfferContentType,
} from "../../../src/supply/interface";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The members of `T`, every one named once: the type fails to compile when a member is added or removed. */
function membersOf<T>(members: { readonly [K in keyof Required<T>]: true }): ReadonlySet<string> {
  return new Set(Object.keys(members));
}

const OFFER_MEMBERS = membersOf<NeutralOffer>({
  supplierOfferRef: true,
  source: true,
  itineraries: true,
  travelerPricings: true,
  price: true,
  validatingAirlineCodes: true,
  lastTicketingDate: true,
  lastTicketingDateTime: true,
  numberOfBookableSeats: true,
  instantTicketingRequired: true,
  paymentCardRequired: true,
  oneWay: true,
  isUpsellOffer: true,
  upsellFlightOfferIds: true,
  refundable: true,
  changeable: true,
});
const ITINERARY_MEMBERS = membersOf<NeutralItinerary>({
  duration: true,
  durationMinutes: true,
  segments: true,
});
const SEGMENT_MEMBERS = membersOf<NeutralSegment>({
  id: true,
  departure: true,
  arrival: true,
  carrierCode: true,
  number: true,
  operatingCarrier: true,
  aircraft: true,
  duration: true,
  durationMinutes: true,
  numberOfStops: true,
  stops: true,
  co2Emissions: true,
  blacklistedInEU: true,
});
const ENDPOINT_MEMBERS = membersOf<NeutralEndpoint>({ iataCode: true, terminal: true, at: true });
const PRICING_MEMBERS = membersOf<NeutralTravellerPricing>({
  travelerId: true,
  travelerType: true,
  fareOption: true,
  associatedAdultId: true,
  total: true,
  base: true,
  taxes: true,
  fareDetails: true,
});
const FARE_DETAIL_MEMBERS = membersOf<NeutralFareDetail>({
  segmentId: true,
  cabin: true,
  fareBasis: true,
  brandedFare: true,
  brandedFareLabel: true,
  bookingClass: true,
  isAllotment: true,
  checkedBags: true,
  cabinBags: true,
  amenities: true,
});
const BAGS_MEMBERS = membersOf<NeutralBags>({ quantity: true, weight: true, weightUnit: true });
const PRICE_MEMBERS = membersOf<NeutralPrice>({
  currency: true,
  total: true,
  base: true,
  grandTotal: true,
  fees: true,
});

/** The content types of the contract's `FlightOffer.source`, every one named once: a new one does not compile here. */
const CONTENT_TYPES: readonly string[] = Object.keys({
  GDS: true,
  LTC: true,
  PYTON: true,
  EAC: true,
  NDC: true,
  LCC: true,
  OTHER: true,
} satisfies { readonly [T in OfferContentType]: true });
const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;
const IATA = /^[A-Z]{3}$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

/** `value` has no member outside `members`: nothing of the supplier's payload rides along. */
function onlyMembers(
  value: unknown,
  members: ReadonlySet<string>,
  where: string,
): asserts value is JsonObject {
  expect(isRecord(value), `${where} is an object`).toBe(true);
  const extra = Object.keys(value as JsonObject).filter((key) => !members.has(key));
  expect(extra, `members of ${where} outside the neutral type`).toEqual([]);
}

const nullOr = (value: unknown, test: (value: unknown) => boolean): boolean => value === null || test(value);
const isText = (value: unknown): boolean => typeof value === "string" && value !== "";
const isDecimal = (value: unknown): boolean => typeof value === "string" && DECIMAL.test(value);

/**
 * `offer` is a neutral offer (src/supply/interface/offers.ts): only the neutral members, each of its type, with a
 * supplier offer reference.
 */
export function expectNeutralOffer(offer: unknown, where: string): asserts offer is NeutralOffer {
  onlyMembers(offer, OFFER_MEMBERS, where);
  const o = offer as JsonObject;
  expect(isText(o["supplierOfferRef"]), `${where}: a supplier offer reference`).toBe(true);
  expect(CONTENT_TYPES, `${where}: a content type of the contract`).toContain(o["source"]);
  const itineraries = o["itineraries"];
  expect(Array.isArray(itineraries) && itineraries.length > 0, `${where}: itineraries`).toBe(true);
  (itineraries as unknown[]).forEach((itinerary, i) => {
    const at = `${where}.itineraries[${i}]`;
    onlyMembers(itinerary, ITINERARY_MEMBERS, at);
    expect(Number.isInteger(itinerary["durationMinutes"]), `${at}.durationMinutes`).toBe(true);
    const segments = itinerary["segments"];
    expect(Array.isArray(segments) && segments.length > 0, `${at}.segments`).toBe(true);
    (segments as unknown[]).forEach((segment, s) => {
      const seg = `${at}.segments[${s}]`;
      onlyMembers(segment, SEGMENT_MEMBERS, seg);
      for (const end of ["departure", "arrival"] as const) {
        onlyMembers(segment[end], ENDPOINT_MEMBERS, `${seg}.${end}`);
        const endpoint = segment[end] as JsonObject;
        expect(endpoint["iataCode"], `${seg}.${end}.iataCode`).toMatch(IATA);
        expect(endpoint["at"], `${seg}.${end}.at`).toMatch(LOCAL_DATE_TIME);
      }
      expect(isText(segment["carrierCode"]) && isText(segment["number"]), `${seg}: flight`).toBe(true);
      expect(Number.isInteger(segment["numberOfStops"]), `${seg}.numberOfStops`).toBe(true);
    });
  });
  const pricings = o["travelerPricings"];
  expect(Array.isArray(pricings) && pricings.length > 0, `${where}: traveller pricings`).toBe(true);
  (pricings as unknown[]).forEach((pricing, p) => {
    const at = `${where}.travelerPricings[${p}]`;
    onlyMembers(pricing, PRICING_MEMBERS, at);
    expect(isText(pricing["travelerId"]), `${at}.travelerId`).toBe(true);
    expect(nullOr(pricing["total"], isDecimal), `${at}.total`).toBe(true);
    for (const [d, detail] of (Array.isArray(pricing["fareDetails"])
      ? pricing["fareDetails"]
      : []
    ).entries()) {
      onlyMembers(detail, FARE_DETAIL_MEMBERS, `${at}.fareDetails[${d}]`);
      for (const bags of ["checkedBags", "cabinBags"] as const) {
        if (detail[bags] !== null && detail[bags] !== undefined) {
          onlyMembers(detail[bags], BAGS_MEMBERS, `${at}.fareDetails[${d}].${bags}`);
        }
      }
    }
  });
  onlyMembers(o["price"], PRICE_MEMBERS, `${where}.price`);
  const price = o["price"];
  expect(price["currency"], `${where}.price.currency`).toMatch(CURRENCY);
  for (const amount of ["total", "base", "grandTotal"] as const) {
    expect(isDecimal(price[amount]), `${where}.price.${amount} is a decimal string`).toBe(true);
  }
  for (const list of ["validatingAirlineCodes", "upsellFlightOfferIds"] as const) {
    const items = o[list];
    expect(Array.isArray(items) && items.every(isText), `${where}.${list}`).toBe(true);
  }
  expect(typeof o["instantTicketingRequired"], `${where}.instantTicketingRequired`).toBe("boolean");
}

/** The error as a customer-scope caller gets it: the API's envelope without the supplier's issue. */
export function publicError(error: AppError): unknown {
  return toErrorEnvelope(error, "req_conformance", { exposeSupplier: false }).body;
}

/**
 * What the adapter put in the public error: the envelope of `publicError`. Until OBE-151 the message was left out when
 * it was the catalogue's own text of the code, because the catalogue's texts of five supplier codes named Amadeus;
 * OBE-151 made them neutral and removed that exception (its note of 2026-11-30), so the check of supplier names covers
 * every public error's message. The function keeps its name for the cases that call it.
 */
export function neutralError(error: AppError): unknown {
  return publicError(error);
}

/** Everything an error carries: its message, its envelope with the supplier's issue, and the messages of its causes. */
export function fullErrorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
    } else {
      parts.push(textOf(current));
    }
    if (current instanceof AppError) {
      parts.push(textOf(toErrorEnvelope(current, "req_conformance", { exposeSupplier: true }).body));
      parts.push(
        textOf({ details: current.details, fieldErrors: current.fieldErrors, supplier: current.supplier }),
      );
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join("\n");
}

/** A value as text: a string as it is, anything else as its JSON (`undefined` as nothing). */
export function textOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return (
    JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item)) ?? ""
  );
}

/** A place a call left something behind, as text. */
export interface Place {
  readonly where: string;
  readonly text: string;
}

/** A value that must not be found. */
export interface Hidden {
  readonly what: string;
  readonly value: string;
}

/** No `hidden` value is in any of `places` (`caseless`: letter case ignored, for a name). */
export function expectNoneFound(
  places: readonly Place[],
  hidden: readonly Hidden[],
  options: { readonly caseless?: boolean } = {},
): void {
  const fold = (text: string): string => (options.caseless === true ? text.toLowerCase() : text);
  const found: string[] = [];
  for (const { what, value } of hidden) {
    if (value === "") {
      continue;
    }
    for (const { where, text } of places) {
      if (fold(text).includes(fold(value))) {
        found.push(`${what} in ${where}`);
      }
    }
  }
  expect(found, "values found where none may be").toEqual([]);
}

/** No place holds a card number (`holdsCardNumber` of @velexis/logger). */
export function expectNoCardNumber(places: readonly Place[]): void {
  expect(
    places.filter((place) => holdsCardNumber(place.text)).map((place) => place.where),
    "places that hold a card number",
  ).toEqual([]);
}

/** No public error names one of the supplier's error `codes` as a number of its own. */
export function expectNoErrorCode(places: readonly Place[], codes: readonly number[]): void {
  const found = places.flatMap(({ where, text }) =>
    codes
      .filter((code) => new RegExp(`(?<![\\d.])${code}(?![\\d.])`).test(text))
      .map((code) => `${code} in ${where}`),
  );
  expect(found, "supplier error codes in public errors").toEqual([]);
}

/** The value as a jsonb column gives it back. */
export function storedCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value) ?? "null") as T;
}

/** A deep-frozen copy of `value`: a call that changes it throws. */
export function frozenCopy<T>(value: T): T {
  const freeze = (item: unknown): unknown => {
    if (typeof item === "object" && item !== null) {
      for (const child of Object.values(item)) {
        freeze(child);
      }
      Object.freeze(item);
    }
    return item;
  };
  return freeze(structuredClone(value)) as T;
}

/**
 * A made-up card number for a scenario to plant (OBE-140): 16 digits, the first a 4, the next 14 random and the last the
 * Luhn check digit, so `holdsCardNumber` takes it for a card number. It reaches no card network.
 */
export function madeUpCardNumber(): string {
  const digits = [4, ...[...randomBytes(14)].map((byte) => byte % 10)];
  // The Luhn sum of the 15 digits, every second one doubled from the right one, completed to a multiple of 10.
  const sum = digits
    .slice()
    .reverse()
    .reduce((total, digit, index) => {
      const value = index % 2 === 0 ? digit * 2 : digit;
      return total + (value > 9 ? value - 9 : value);
    }, 0);
  return [...digits, (10 - (sum % 10)) % 10].join("");
}
