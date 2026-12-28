// Unit tests of the offer and search mapping (OBE-021; offers.mapper.ts): Amadeus offers read and normalised into the
// summary columns and the engine's input, stored offers as the API's FlightOffer in customer scope (selling amounts
// only) and console scope (net and markup), and flights.search bodies as Amadeus requests. The tests of the offer
// reader and its helpers moved with them to the Amadeus adapter's offer-reader.test.ts (OBE-118). 2026-11-29 (OBE-119):
// the mapper no longer exports `parseOffer`, so the test offers are read with the adapter's own reader. 2026-11-29
// (OBE-115): `buildAmadeusSearch` became the Amadeus adapter's `prepare` step, and its tests moved unchanged to the
// adapter's search-request.test.ts; the search defaults, the trip summary and the criteria echo stay here.
// 2026-12-16 (OBE-160): the criteria echo of a search that sent no Amadeus request, and a stored PKFare offer read by
// the look-up of src/supply/readers/ (the PKFare reader) into the API's FlightOffer; the stored payload is built from the
// recorded Shopping answer of X-057's set by the PKFare adapter's copy (unit tests may import an adapter, X-060).
// 2026-12-26 (FIX-W95-COMMENTS): that echo's case is a search whose row holds no Amadeus request; whether a row holds
// one goes by the search's plan, not by what it called (searches.service.ts `storedRequestOf`): a planned Amadeus
// source that the pre-action left out is not called, and its prepared request is stored.
// 2026-12-19 (OBE-192; the owner's answer of 2026-12-19 on its Files, gap E): a stored offer of a Velexis source that a
// Velexis price rule adjusted carries the adjustment (`priceAdjustment`), which the selling price folds with the markup
// over the supplier's reading, so its amounts add up to the selling total and none is the supplier's own; console
// scope's `netPrice` is the cost price and its `markup` the OTA's markup; without an adjustment the answer is equal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FAKE_SUPPLIER } from "../../test/supply/fake-adapter";
import { APP_DIR } from "../config";
import { Money, type MoneyValue } from "../pricing/pricing.types";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import { shoppingIndexOf, storedSolutionOf } from "../supply/adapters/pkfare/offer-reader";
import { buildAmadeusSearch } from "../supply/adapters/amadeus/search-request";
import type { components } from "@velexis/api-types";
import {
  AMADEUS_OFFER_SOURCES,
  codesOf,
  criteriaRequestOf,
  DEFAULT_OFFERS_PER_SEARCH,
  distribute,
  MAX_OFFERS_PER_SEARCH,
  netTotalOf,
  OFFER_SOURCES,
  offerColumns,
  offerSourceOf,
  parseSearchDefaults,
  pricingInputOf,
  searchCriteriaOf,
  searchSummaryOf,
  sellingPriceOf,
  toFlightOffer,
  type DisplayNames,
  type FlightSearchAdvancedRequest,
  type FlightSearchSimpleRequest,
  type LocationInfo,
  type OfferMappingContext,
  type ParsedOffer,
  type StoredOffer,
} from "./offers.mapper";
import type { SupplyRow, VelexisSupply } from "./velexis-supply";

/** A synthetic round trip Paris CDG → New York (via Amsterdam) → Paris Orly, one adult and one child. */
const ROUND_TRIP = Object.freeze({
  type: "flight-offer",
  id: "7",
  source: "GDS",
  instantTicketingRequired: false,
  oneWay: false,
  lastTicketingDate: "2027-01-10",
  numberOfBookableSeats: 4,
  itineraries: [
    {
      duration: "PT16H30M",
      segments: [
        {
          departure: { iataCode: "CDG", terminal: "2F", at: "2027-01-15T22:10:00" },
          arrival: { iataCode: "AMS", at: "2027-01-15T23:40:00" },
          carrierCode: "AF",
          number: "1240",
          aircraft: { code: "320" },
          operating: { carrierCode: "KL" },
          duration: "PT1H30M",
          id: "1",
          numberOfStops: 0,
          co2Emissions: [{ weight: 80, weightUnit: "KG", cabin: "ECONOMY" }],
        },
        {
          departure: { iataCode: "AMS", at: "2027-01-16T06:10:00" },
          arrival: { iataCode: "JFK", terminal: "4", at: "2027-01-16T08:40:00" },
          carrierCode: "KL",
          number: "641",
          aircraft: { code: "333" },
          duration: "PT8H30M",
          id: "2",
          numberOfStops: 0,
          co2Emissions: [{ weight: 420, weightUnit: "KG", cabin: "BUSINESS" }],
        },
      ],
    },
    {
      duration: "PT7H5M",
      segments: [
        {
          departure: { iataCode: "JFK", at: "2027-01-22T18:00:00" },
          arrival: { iataCode: "ORY", at: "2027-01-23T07:05:00" },
          carrierCode: "AF",
          number: "9",
          duration: "PT7H5M",
          id: "3",
          numberOfStops: 0,
        },
      ],
    },
  ],
  price: {
    currency: "EUR",
    total: "900.00",
    base: "600.00",
    fees: [
      { amount: "0.00", type: "SUPPLIER" },
      { amount: "5.00", type: "TICKETING" },
    ],
    grandTotal: "900.00",
    margins: [{ amount: "1.00", type: "AGENT" }],
  },
  validatingAirlineCodes: ["AF"],
  fareRules: { rules: [{ category: "REFUND", notApplicable: true }] },
  travelerPricings: [
    {
      travelerId: "1",
      fareOption: "STANDARD",
      travelerType: "ADULT",
      price: {
        currency: "EUR",
        total: "600.00",
        base: "400.00",
        taxes: [{ amount: "150.00", code: "FR" }],
        margins: [{ amount: "1.00" }],
      },
      fareDetailsBySegment: [
        {
          segmentId: "1",
          cabin: "ECONOMY",
          fareBasis: "YLIGHT",
          brandedFare: "LIGHT",
          brandedFareLabel: "ECONOMY LIGHT",
          class: "Y",
          includedCheckedBags: { weight: 23, weightUnit: "KG" },
          amenities: [
            {
              description: "CHANGEABLE TICKET",
              isChargeable: true,
              amenityType: "BRANDED_FARES",
              amenityProvider: { name: "BrandedFare" },
            },
          ],
        },
        {
          segmentId: "2",
          cabin: "BUSINESS",
          fareBasis: "JLIGHT",
          brandedFare: "LIGHT",
          brandedFareLabel: "ECONOMY LIGHT",
          class: "J",
          includedCheckedBags: { quantity: 2 },
        },
        {
          segmentId: "3",
          cabin: "ECONOMY",
          fareBasis: "YSTD",
          brandedFare: "STANDARD",
          brandedFareLabel: "ECONOMY STANDARD",
          class: "Y",
          includedCheckedBags: { quantity: 1 },
        },
      ],
    },
    {
      travelerId: "2",
      fareOption: "STANDARD",
      travelerType: "CHILD",
      price: { currency: "EUR", total: "300.00", base: "200.00" },
      fareDetailsBySegment: [
        { segmentId: "1", cabin: "ECONOMY", class: "Y", includedCheckedBags: { quantity: 1 } },
        { segmentId: "2", cabin: "BUSINESS", class: "J", includedCheckedBags: { quantity: 1 } },
        { segmentId: "3", cabin: "ECONOMY", class: "Y", includedCheckedBags: { quantity: 1 } },
      ],
    },
  ],
});

const CITIES: Readonly<Record<string, string>> = { CDG: "PAR", ORY: "PAR", AMS: "AMS", JFK: "NYC" };
const cityOf = (code: string): string | null => CITIES[code] ?? null;

const LOCATIONS: Readonly<Record<string, LocationInfo>> = {
  CDG: {
    cityCode: "PAR",
    countryCode: "FR",
    airportName: "Paris Charles de Gaulle",
    cityName: "Paris",
    countryName: "France",
    timeZone: "Europe/Paris",
  },
  JFK: {
    cityCode: "NYC",
    countryCode: "US",
    airportName: "John F. Kennedy International",
    cityName: "New York",
    countryName: "United States",
    timeZone: "America/New_York",
  },
};
const NAMES: DisplayNames = {
  location: (code) => LOCATIONS[code],
  carrierName: (code) => ({ AF: "Air France", KL: "KLM" })[code] ?? null,
  aircraftName: (code) => (code === "320" ? "AIRBUS A320" : null),
};

function parsed(payload: unknown = ROUND_TRIP): ParsedOffer {
  const offer = parseOffer(payload);
  if (offer === undefined) {
    throw new Error("the test offer cannot be read");
  }
  return offer;
}

/** Every row's source is the OTA's own (OBE-150): the answers of OBE-021 and OBE-148 as before. */
const OWN_SUPPLY: VelexisSupply = Object.freeze({ isVelexis: () => false });

/** The stored row of the round trip with a 10 % markup. */
const STORED: StoredOffer = Object.freeze({
  id: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A",
  searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
  supplier: "amadeus",
  source: "GDS",
  payload: ROUND_TRIP,
  currency: "EUR",
  netTotal: "900.00",
  markupAmount: "90.00",
  sellingTotal: "990.00",
  markupRuleId: "mkr_01JA4C8Q2H6K9M3P5S8U1W4Y7B",
  markupRuleName: "Ten percent",
  expiresAt: new Date("2026-10-18T10:30:00Z"),
  createdAt: new Date("2026-10-18T10:00:00Z"),
});

function context(overrides: Partial<OfferMappingContext> = {}): OfferMappingContext {
  return {
    scope: "customer",
    view: "full",
    now: new Date("2026-10-18T10:05:00Z"),
    minorUnits: 2,
    highlights: {
      cheapest: { offerId: STORED.id, price: { amount: "990.00", currency: "EUR" }, durationMinutes: 1415 },
      fastest: null,
      best: null,
    },
    offerIds: new Map(),
    names: NAMES,
    cityOf,
    supply: OWN_SUPPLY,
    ...overrides,
  };
}

/** Every key of a JSON value whose name starts with `net`, as JSON pointers. */
function netKeys(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => netKeys(item, `${path}/${index}`));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => [
      ...(/^net/i.test(key) ? [`${path}/${key}`] : []),
      ...netKeys(item, `${path}/${key}`),
    ]);
  }
  return [];
}

describe("parseOffer", () => {
  it("leaves a negative bag allowance unknown", () => {
    const copy = structuredClone(ROUND_TRIP) as unknown as {
      travelerPricings: Array<{ fareDetailsBySegment: Array<{ includedCheckedBags?: unknown }> }>;
    };
    const details = copy.travelerPricings[0]?.fareDetailsBySegment ?? [];
    details.forEach((detail) => (detail.includedCheckedBags = { quantity: -1 }));
    expect(offerColumns(parsed(copy), cityOf).minCheckedBags).toBeNull();
  });
});

describe("offerColumns", () => {
  it("fills the summary columns of a round trip", () => {
    const columns = offerColumns(parsed(), cityOf);

    expect(columns).toMatchObject({
      originIata: "CDG",
      destinationIata: "JFK",
      firstDepartureLocal: "2027-01-15T22:10:00",
      lastArrivalLocal: "2027-01-23T07:05:00",
      maxStops: 1,
      marketingCarriers: ["AF", "KL"],
      operatingCarriers: ["KL"],
      validatingCarrier: "AF",
      departureMinutes: [1330, 1080],
      arrivalMinutes: [520, 425],
      durationMinutes: [990, 425],
      totalDurationMinutes: 1415,
      // The longest segment (AMS–JFK, 8 h 30) is in business for the adult.
      mainCabin: "BUSINESS",
      cabins: ["ECONOMY", "BUSINESS"],
      // A weight-only allowance counts as one bag; the adult's fewest is 1.
      minCheckedBags: 1,
      refundable: false,
      changeable: true,
      brandedFares: ["LIGHT", "STANDARD"],
      tripType: "round_trip",
      segmentCount: 3,
      travelers: { ADULT: 1, CHILD: 1 },
      bookableSeats: 4,
      lastTicketingDate: "2027-01-10",
      instantTicketingRequired: false,
    });
  });

  it("leaves the bags unknown when a segment of the lead traveller has no allowance", () => {
    const copy = structuredClone(ROUND_TRIP) as unknown as {
      travelerPricings: Array<{ fareDetailsBySegment: Array<Record<string, unknown>> }>;
    };
    delete copy.travelerPricings[0]?.fareDetailsBySegment[2]?.["includedCheckedBags"];
    expect(offerColumns(parsed(copy), cityOf).minCheckedBags).toBeNull();
  });

  it("gives the engine the offer's facts", () => {
    const offer = parsed();
    const columns = offerColumns(offer, cityOf);
    const input = pricingInputOf(offer, columns, {
      at: new Date("2026-10-18T10:00:00Z"),
      minorUnits: 2,
      netTotal: "900.00",
      channel: "storefront",
      countryOf: (code) => ({ CDG: "FR", JFK: "US" })[code] ?? null,
    });
    expect(input).toMatchObject({
      currency: "EUR",
      netTotal: "900.00",
      origin: "CDG",
      destination: "JFK",
      originCountry: "FR",
      destinationCountry: "US",
      validatingCarriers: ["AF"],
      marketingCarriers: ["AF", "KL"],
      cabins: ["ECONOMY", "BUSINESS"],
      travelers: { ADULT: 1, CHILD: 1 },
      segmentCount: 3,
      tripType: "round_trip",
      source: "GDS",
      channel: "storefront",
    });
  });

  it("prices the net total only in the currency's minor units", () => {
    expect(netTotalOf(parsed(), 2)).toBe("900.00");
    const yen = structuredClone(ROUND_TRIP) as unknown as { price: Record<string, unknown> };
    yen.price = { currency: "JPY", total: "120000.00", base: "80000", grandTotal: "120000.00" };
    expect(netTotalOf(parsed(yen), 0)).toBe("120000");
    yen.price = { currency: "JPY", total: "120000.50", base: "80000", grandTotal: "120000.50" };
    expect(netTotalOf(parsed(yen), 0)).toBeUndefined();
    // `net_total` is numeric(12,2): an amount it cannot hold is not priced (the offer is left out).
    yen.price = { currency: "JPY", total: "10000000000", base: "1", grandTotal: "10000000000" };
    expect(netTotalOf(parsed(yen), 0)).toBeUndefined();
  });

  it("lists the codes a response needs names for", () => {
    expect(codesOf(parsed())).toEqual({
      locations: ["AMS", "CDG", "JFK", "ORY"],
      carriers: ["AF", "KL"],
      aircraft: ["320", "333"],
    });
  });
});

describe("distribute", () => {
  const amounts = (values: readonly MoneyValue[]): string[] => values.map((value) => value.toFixed(2));

  it("splits in proportion, the shares adding up to the total exactly", () => {
    expect(amounts(distribute(new Money("90.00"), [new Money(600), new Money(300)], 2))).toEqual([
      "60.00",
      "30.00",
    ]);
    const thirds = distribute(new Money("10.00"), [new Money(1), new Money(1), new Money(1)], 2);
    expect(amounts(thirds)).toEqual(["3.34", "3.33", "3.33"]);
    expect(thirds.reduce((sum, value) => sum.plus(value), new Money(0)).toFixed(2)).toBe("10.00");
  });

  it("keeps the sign of a discount and splits equally when every weight is zero", () => {
    expect(amounts(distribute(new Money("-0.05"), [new Money(1), new Money(1)], 2))).toEqual([
      "-0.03",
      "-0.02",
    ]);
    expect(amounts(distribute(new Money("1.00"), [new Money(0), new Money(0)], 2))).toEqual(["0.50", "0.50"]);
    expect(distribute(new Money("1.00"), [], 2)).toEqual([]);
    expect(
      distribute(new Money("7"), [new Money(1), new Money(2)], 0).map((value) => value.toFixed(0)),
    ).toEqual(["2", "5"]);
  });
});

describe("toFlightOffer", () => {
  it("gives customer scope selling amounts only, inside `amadeus` too [OBE-021 AC1]", () => {
    const offer = toFlightOffer(STORED, context());

    expect(offer?.price).toEqual({
      currency: "EUR",
      total: { amount: "990.00", currency: "EUR" },
      base: { amount: "690.00", currency: "EUR" },
      taxes: { amount: "295.00", currency: "EUR" },
      fees: { amount: "5.00", currency: "EUR" },
      additionalServices: null,
      perAdult: { amount: "660.00", currency: "EUR" },
      breakdown: {
        travelers: [
          {
            travelerId: "1",
            travelerType: "ADULT",
            base: { amount: "460.00", currency: "EUR" },
            taxes: { amount: "200.00", currency: "EUR" },
            fees: { amount: "0.00", currency: "EUR" },
            total: { amount: "660.00", currency: "EUR" },
            taxDetails: [{ code: "FR", amount: { amount: "150.00", currency: "EUR" } }],
          },
          {
            travelerId: "2",
            travelerType: "CHILD",
            base: { amount: "230.00", currency: "EUR" },
            taxes: { amount: "100.00", currency: "EUR" },
            fees: { amount: "0.00", currency: "EUR" },
            total: { amount: "330.00", currency: "EUR" },
            taxDetails: [],
          },
        ],
        fees: [{ type: "ticketing", amount: { amount: "5.00", currency: "EUR" }, description: null }],
      },
    });
    const amadeus = offer?.amadeus as unknown as {
      price: Record<string, unknown>;
      travelerPricings: Array<{ price: Record<string, unknown> }>;
    };
    expect(amadeus.price).toMatchObject({ base: "690.00", total: "990.00", grandTotal: "990.00" });
    expect(amadeus.price).not.toHaveProperty("margins");
    expect(
      amadeus.travelerPricings.map((pricing) => [pricing.price["base"], pricing.price["total"]]),
    ).toEqual([
      ["460.00", "660.00"],
      ["230.00", "330.00"],
    ]);
    expect(amadeus.travelerPricings[0]?.price).not.toHaveProperty("margins");
    expect(offer).not.toHaveProperty("netPrice");
    expect(offer).not.toHaveProperty("markup");
    expect(netKeys(offer)).toEqual([]);
    // The stored payload is left as it was.
    expect(ROUND_TRIP.price.grandTotal).toBe("900.00");
  });

  it("gives console scope the verbatim offer, the net price and the markup", () => {
    const offer = toFlightOffer(STORED, context({ scope: "console" }));

    expect(offer?.amadeus).toEqual(ROUND_TRIP);
    expect(offer?.netPrice).toEqual({ amount: "900.00", currency: "EUR" });
    expect(offer?.markup).toEqual({
      amount: { amount: "90.00", currency: "EUR" },
      ruleId: STORED.markupRuleId,
      ruleName: "Ten percent",
      serviceFee: null,
    });
    expect(offer?.price.total).toEqual({ amount: "990.00", currency: "EUR" });
  });

  it("leaves `amadeus`, the traveller pricings and the breakdown out of the summary view", () => {
    const offer = toFlightOffer(STORED, context({ view: "summary" }));

    expect(offer).not.toHaveProperty("amadeus");
    expect(offer).not.toHaveProperty("travelerPricings");
    expect(offer?.price).not.toHaveProperty("breakdown");
    expect(offer?.summary).toMatchObject({
      tripType: "round_trip",
      originCode: "CDG",
      destinationCode: "JFK",
      departureAt: "2027-01-15T22:10:00",
      returnAt: "2027-01-22T18:00:00",
      maxStops: 1,
      cabins: ["ECONOMY", "BUSINESS"],
      brandedFares: [
        { itineraryIndex: 0, code: "LIGHT", label: "ECONOMY LIGHT" },
        { itineraryIndex: 1, code: "STANDARD", label: "ECONOMY STANDARD" },
      ],
      includedCheckedBags: { quantity: null, weight: 23, weightUnit: "KG" },
      refundable: false,
      changeable: true,
      co2Kg: null,
      tags: ["cheapest"],
    });
  });

  it("maps itineraries and segments with names, layovers and day offsets", () => {
    const offer = toFlightOffer(STORED, context());
    const [outbound, inbound] = offer?.itineraries ?? [];

    expect(outbound).toMatchObject({
      index: 0,
      originCode: "CDG",
      destinationCode: "JFK",
      departureAt: "2027-01-15T22:10:00",
      arrivalAt: "2027-01-16T08:40:00",
      durationMinutes: 990,
      stops: 1,
      stopAirports: ["AMS"],
      arrivalDayOffset: 1,
      marketingCarriers: ["AF", "KL"],
    });
    expect(outbound?.segments[0]).toMatchObject({
      id: "1",
      departure: {
        iataCode: "CDG",
        terminal: "2F",
        at: "2027-01-15T22:10:00",
        cityCode: "PAR",
        countryCode: "FR",
        airportName: "Paris Charles de Gaulle",
        cityName: "Paris",
      },
      carrierName: "Air France",
      flightNumber: "AF1240",
      operating: { carrierCode: "KL", carrierName: "KLM" },
      aircraft: { code: "320", name: "AIRBUS A320" },
      durationMinutes: 90,
      cabin: "ECONOMY",
      bookingClass: "Y",
      brandedFare: "LIGHT",
      co2Emissions: [{ weight: 80, weightUnit: "KG", cabin: "ECONOMY" }],
      layoverAfter: {
        duration: "PT6H30M",
        durationMinutes: 390,
        airportChange: false,
        overnight: true,
        nextDepartureCode: "AMS",
      },
    });
    expect(outbound?.segments[1]?.layoverAfter).toBeNull();
    expect(inbound).toMatchObject({ index: 1, stops: 0, arrivalDayOffset: 1, stopAirports: [] });
    expect(offer?.travelerPricings?.[0]?.segments[0]?.amenities).toEqual([
      {
        code: null,
        description: "CHANGEABLE TICKET",
        amenityType: "BRANDED_FARES",
        status: "chargeable",
        provider: "BrandedFare",
      },
    ]);
  });

  it("marks an offer expired after its expiry, and leaves out one it cannot read", () => {
    expect(toFlightOffer(STORED, context({ now: new Date("2026-10-18T10:30:00Z") }))?.status).toBe("expired");
    expect(toFlightOffer({ ...STORED, payload: { id: "1" } }, context())).toBeUndefined();
  });

  it("normalises a technical stop's times with the mapper's own reading of local times [OBE-118 AC1]", () => {
    const payload = structuredClone(ROUND_TRIP) as unknown as {
      itineraries: Array<{ segments: Array<Record<string, unknown>> }>;
    };
    const [first] = payload.itineraries[0]?.segments ?? [];
    if (first !== undefined) {
      first["stops"] = [
        {
          iataCode: "BRU",
          duration: "PT45M",
          arrivalAt: "2027-01-15T22:50",
          departureAt: "2027-01-15T24:00:00",
        },
        // A time of the right form on a day that does not exist, and one with a fraction and an offset.
        { iataCode: "LUX", arrivalAt: "2027-02-30T06:00:00", departureAt: "2027-01-16T06:10:00.000+01:00" },
      ];
    }
    const segment = toFlightOffer({ ...STORED, payload }, context())?.itineraries[0]?.segments[0];
    expect(segment?.stops).toEqual([
      { iataCode: "BRU", duration: "PT45M", arrivalAt: "2027-01-15T22:50:00", departureAt: null },
      { iataCode: "LUX", duration: null, arrivalAt: null, departureAt: "2027-01-16T06:10:00" },
    ]);
  });

  it("reads a row through the reader of its supplier, and refuses a row of the fake supplier [OBE-118 AC1]", () => {
    expect(toFlightOffer(STORED, context())?.id).toBe(STORED.id);
    // The fake's row holds an Amadeus payload that the Amadeus reader would read: only the dispatch refuses it.
    expect(() => toFlightOffer({ ...STORED, supplier: FAKE_SUPPLIER }, context())).toThrow(
      'no offer reader reads the supplier "fake"',
    );
  });
});

describe("search requests", () => {
  const DEFAULTS = parseSearchDefaults({});
  const SIMPLE: FlightSearchSimpleRequest = {
    mode: "simple",
    originLocationCode: "PAR",
    destinationLocationCode: "NYC",
    departureDate: "2027-01-15",
    returnDate: "2027-01-22",
    adults: 2,
    children: 1,
    includedAirlineCodes: ["AF", "KL"],
    max: 300,
  };

  const ADVANCED: FlightSearchAdvancedRequest = {
    mode: "advanced",
    query: {
      originDestinations: [
        {
          id: "1",
          originLocationCode: "PAR",
          destinationLocationCode: "NYC",
          departureDateTimeRange: { date: "2027-01-15" },
        },
        {
          id: "2",
          originLocationCode: "NYC",
          destinationLocationCode: "MIA",
          departureDateTimeRange: { date: "2027-01-20" },
        },
      ],
      travelers: [
        { id: "1", travelerType: "ADULT" },
        { id: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
      ],
      sources: ["GDS", "NDC"],
      searchCriteria: {
        maxFlightOffers: 400,
        additionalInformation: { fareRules: false },
        flightFilters: {
          cabinRestrictions: [
            { cabin: "BUSINESS", coverage: "MOST_SEGMENTS", originDestinationIds: ["1", "2"] },
          ],
          connectionRestriction: { maxNumberOfConnections: 0 },
        },
      },
    },
    resultOptions: { limit: 5 },
  };

  it("reads search_defaults leniently", () => {
    expect(parseSearchDefaults(null)).toEqual({
      maxResults: DEFAULT_OFFERS_PER_SEARCH,
      nonStop: undefined,
      cabin: undefined,
      sources: undefined,
    });
    expect(parseSearchDefaults({ maxResults: 0, nonStop: "yes", cabin: "LUXURY", sources: ["XYZ"] })).toEqual(
      {
        maxResults: DEFAULT_OFFERS_PER_SEARCH,
        nonStop: undefined,
        cabin: undefined,
        sources: undefined,
      },
    );
  });

  it("asks for 150 offers by default and keeps a storefront's own maxResults of 1 to 250 [OBE-096 AC2] [FIX-W48-OTA AC2]", () => {
    // Lead decision (15i) of 2026-11-11 lowered the default of lead decision (13d) of 2026-11-10 from 175 to 150
    // (ota/docs/performance.md §5); what a search stores stays bounded by 250 (OADR-0002 point 1).
    expect(DEFAULT_OFFERS_PER_SEARCH).toBe(150);
    expect(MAX_OFFERS_PER_SEARCH).toBe(250);
    for (const unset of [null, undefined, {}, { maxResults: null }, { nonStop: true }]) {
      expect(parseSearchDefaults(unset).maxResults).toBe(150);
    }
    for (const invalid of [0, -1, 251, 1000, 1.5, 149.5, "250", "100", true, Number.NaN]) {
      expect(parseSearchDefaults({ maxResults: invalid }).maxResults).toBe(150);
    }
    for (const own of [1, 20, 149, 150, 151, 175, 200, 249, 250]) {
      expect(parseSearchDefaults({ maxResults: own }).maxResults).toBe(own);
    }
    expect(parseSearchDefaults({ maxResults: 250, nonStop: true, cabin: "BUSINESS" })).toEqual({
      maxResults: 250,
      nonStop: true,
      cabin: "BUSINESS",
      sources: undefined,
    });
  });

  it("describes the trip and the criteria of both modes", () => {
    expect(searchSummaryOf(SIMPLE)).toEqual({
      tripType: "round_trip",
      legs: [
        { originDestinationId: "1", originCode: "PAR", destinationCode: "NYC", departureDate: "2027-01-15" },
        { originDestinationId: "2", originCode: "NYC", destinationCode: "PAR", departureDate: "2027-01-22" },
      ],
      travelers: { adults: 2, children: 1, infants: 0, total: 3 },
      travelClass: null,
      nonStop: false,
    });
    expect(searchSummaryOf(ADVANCED)).toEqual({
      tripType: "multi_city",
      legs: [
        { originDestinationId: "1", originCode: "PAR", destinationCode: "NYC", departureDate: "2027-01-15" },
        { originDestinationId: "2", originCode: "NYC", destinationCode: "MIA", departureDate: "2027-01-20" },
      ],
      travelers: { adults: 1, children: 0, infants: 1, total: 2 },
      travelClass: "BUSINESS",
      nonStop: true,
    });
    expect(criteriaRequestOf(ADVANCED)).not.toHaveProperty("resultOptions");
    const built = buildAmadeusSearch(SIMPLE, "EUR", DEFAULTS, "customer");
    if ("kind" in built) {
      throw new Error("the SIMPLE search was refused");
    }
    expect(searchCriteriaOf(SIMPLE, built)).toMatchObject({
      mode: "simple",
      amadeusOperationId: "getFlightOffers",
      amadeusQuery: { adults: "2", max: String(DEFAULT_OFFERS_PER_SEARCH), includedAirlineCodes: "AF,KL" },
      amadeusBody: null,
    });
  });

  it("echoes no supplier request when a source Velexis supplies took part: the operation mirrors the mode [OBE-150 AC2]", () => {
    expect(searchCriteriaOf(SIMPLE, undefined)).toEqual({
      mode: "simple",
      request: criteriaRequestOf(SIMPLE),
      amadeusOperationId: "getFlightOffers",
      amadeusQuery: null,
      amadeusBody: null,
    });
    expect(searchCriteriaOf(ADVANCED, undefined)).toEqual({
      mode: "advanced",
      request: criteriaRequestOf(ADVANCED),
      amadeusOperationId: "searchFlightOffers",
      amadeusQuery: null,
      amadeusBody: null,
    });
    const advanced = buildAmadeusSearch(ADVANCED, "EUR", DEFAULTS, "customer");
    if ("kind" in advanced) {
      throw new Error("the ADVANCED search was refused");
    }
    expect(searchCriteriaOf(ADVANCED, advanced)).toMatchObject({
      amadeusOperationId: "searchFlightOffers",
      amadeusQuery: null,
      amadeusBody: expect.objectContaining({ originDestinations: expect.any(Array) }),
    });
  });

  it("echoes no supplier request for a search whose row holds no Amadeus request, in both modes: the operation mirrors the mode [OBE-160]", () => {
    // A search that called PKFare alone stores no Amadeus request (`flight_searches.amadeus_request` is null), and
    // searches.service.ts passes none to the echo, as for a search a Velexis source took part in (OBE-150's branch).
    for (const [request, operation] of [
      [SIMPLE, "getFlightOffers"],
      [ADVANCED, "searchFlightOffers"],
    ] as const) {
      expect(searchCriteriaOf(request, undefined)).toEqual({
        mode: request.mode,
        request: criteriaRequestOf(request),
        amadeusOperationId: operation,
        amadeusQuery: null,
        amadeusBody: null,
      });
    }
  });
});

describe("toFlightOffer supply members [OBE-148 AC1, AC2]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";

  it.each(["customer", "console"] as const)(
    "answers the row's supply id in %s scope, and never a label",
    (scope) => {
      const offer = toFlightOffer({ ...STORED, supplyId: SUPPLY_ID }, context({ scope }));
      expect(offer?.supplyId).toBe(SUPPLY_ID);
      expect(offer).not.toHaveProperty("supplyLabel");
    },
  );

  it.each([null, undefined])("answers no supply id for a row without one (%s)", (supplyId) => {
    const offer = toFlightOffer({ ...STORED, supplyId }, context({ scope: "console" }));
    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty("supplyId");
  });
});

describe("toFlightOffer for a source Velexis supplies [OBE-150]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const VELEXIS: VelexisSupply = Object.freeze({ isVelexis: (row: SupplyRow) => row.supplyId === SUPPLY_ID });
  const row: StoredOffer = { ...STORED, supplyId: SUPPLY_ID };

  it("leaves the amadeus member out in customer scope, and keeps the rest of the offer [OBE-150 AC1]", () => {
    const offer = toFlightOffer(row, context({ supply: VELEXIS }));
    const own = toFlightOffer(row, context());

    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty("amadeus");
    const { amadeus: _amadeus, ...rest } = own ?? {};
    expect(offer).toEqual(rest);
  });

  it("answers an own source's offer with the amadeus member, as before [OBE-150 AC3]", () => {
    const offer = toFlightOffer(
      { ...STORED, supplyId: "sup_FEDCBA9876543210" },
      context({ supply: VELEXIS }),
    );
    expect(offer?.amadeus).toBeDefined();
    expect(offer?.amadeus?.price).toBeDefined();
  });

  // OBE-152 (ruling T, class 2): this expectation was "keeps the verbatim offer in console scope, which is OBE-152's";
  // since OBE-152 console scope leaves it out too (the describe below).
  it("leaves the verbatim offer out in console scope too, since OBE-152 [OBE-152 AC1]", () => {
    const offer = toFlightOffer(row, context({ scope: "console", supply: VELEXIS }));
    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty("amadeus");
  });

  it("asks nothing in the summary view, which has no amadeus member", () => {
    const isVelexis = vi.fn(() => true);
    const offer = toFlightOffer(row, context({ view: "summary", supply: { isVelexis } }));
    expect(offer).not.toHaveProperty("amadeus");
    expect(isVelexis).not.toHaveBeenCalled();
  });
});

describe("toFlightOffer in console scope, for both kinds of source [OBE-152]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const VELEXIS: VelexisSupply = Object.freeze({ isVelexis: (row: SupplyRow) => row.supplyId === SUPPLY_ID });
  const velexisRow: StoredOffer = { ...STORED, supplyId: SUPPLY_ID };
  const ownRow: StoredOffer = { ...STORED, supplyId: "sup_FEDCBA9876543210" };

  it("[OBE-152 AC1] a Velexis source's offer has no verbatim offer, and otherwise the own source's console answer", () => {
    const velexis = toFlightOffer(velexisRow, context({ scope: "console", supply: VELEXIS }));
    const own = toFlightOffer(velexisRow, context({ scope: "console" }));

    expect(velexis).not.toHaveProperty("amadeus");
    const { amadeus: _amadeus, ...rest } = own ?? {};
    expect(velexis).toEqual(rest);
  });

  it("[OBE-152 AC2] netPrice is the row's net total, the OTA's cost price, with the markup as before", () => {
    const velexis = toFlightOffer(velexisRow, context({ scope: "console", supply: VELEXIS }));

    expect(velexis?.netPrice).toEqual({ amount: STORED.netTotal, currency: STORED.currency });
    expect(velexis?.markup?.amount).toEqual({ amount: STORED.markupAmount, currency: STORED.currency });
  });

  it("[OBE-152 AC3] an own source's offer keeps the verbatim offer and netPrice, as before", () => {
    const own = toFlightOffer(ownRow, context({ scope: "console", supply: VELEXIS }));

    expect(own?.amadeus).toEqual(ROUND_TRIP);
    expect(own?.netPrice).toEqual({ amount: STORED.netTotal, currency: STORED.currency });
  });
});

describe("an offer adjusted by a Velexis price rule (OBE-192, gap E)", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const VELEXIS: VelexisSupply = Object.freeze({ isVelexis: (row: SupplyRow) => row.supplyId === SUPPLY_ID });
  /** The round trip (the supplier's net 900.00) at a cost price of 1023.45 (an adjustment of 123.45), 50.00 markup. */
  const ADJUSTED: StoredOffer = Object.freeze({
    ...STORED,
    supplyId: SUPPLY_ID,
    netTotal: "1023.45",
    priceAdjustment: "123.45",
    markupAmount: "50.00",
    sellingTotal: "1073.45",
  });
  /** Every string of a JSON value. */
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.flatMap(strings)
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(strings)
        : typeof value === "string"
          ? [value]
          : [];

  it("[OBE-192 AC1] folds the adjustment with the markup into the base fare: every amount adds up to the selling total, and none is the supplier's own price or the adjustment", () => {
    const offer = toFlightOffer(ADJUSTED, context({ supply: VELEXIS }));

    expect(offer?.price).toEqual({
      currency: "EUR",
      total: { amount: "1073.45", currency: "EUR" },
      base: { amount: "773.45", currency: "EUR" },
      taxes: { amount: "295.00", currency: "EUR" },
      fees: { amount: "5.00", currency: "EUR" },
      additionalServices: null,
      perAdult: { amount: "715.63", currency: "EUR" },
      breakdown: {
        travelers: [
          {
            travelerId: "1",
            travelerType: "ADULT",
            base: { amount: "515.63", currency: "EUR" },
            taxes: { amount: "200.00", currency: "EUR" },
            fees: { amount: "0.00", currency: "EUR" },
            total: { amount: "715.63", currency: "EUR" },
            taxDetails: [{ code: "FR", amount: { amount: "150.00", currency: "EUR" } }],
          },
          {
            travelerId: "2",
            travelerType: "CHILD",
            base: { amount: "257.82", currency: "EUR" },
            taxes: { amount: "100.00", currency: "EUR" },
            fees: { amount: "0.00", currency: "EUR" },
            total: { amount: "357.82", currency: "EUR" },
            taxDetails: [],
          },
        ],
        fees: [{ type: "ticketing", amount: { amount: "5.00", currency: "EUR" }, description: null }],
      },
    });
    const price = offer?.price;
    const sum = (...amounts: Array<{ amount: string } | null | undefined>): string =>
      amounts.reduce((total, amount) => total.plus(amount?.amount ?? 0), new Money(0)).toFixed(2);
    expect(sum(price?.base, price?.taxes, price?.fees, price?.additionalServices)).toBe(price?.total.amount);
    expect(sum(...(price?.breakdown?.travelers ?? []).map((traveler) => traveler.total))).toBe(
      price?.total.amount,
    );
    // The supplier's net price (900.00, a traveller's 600.00 and 300.00, the base 600.00) and the adjustment (123.45)
    // are in no member; no `amadeus` member for a Velexis source.
    expect(offer).not.toHaveProperty("amadeus");
    for (const amount of ["900.00", "600.00", "300.00", "123.45", "1023.45"]) {
      expect(strings(offer), amount).not.toContain(amount);
    }
  });

  it("[OBE-192 AC1] console scope answers the cost price as netPrice and the OTA's markup as markup, the price as customer scope's", () => {
    const offer = toFlightOffer(ADJUSTED, context({ scope: "console", supply: VELEXIS }));
    const customer = toFlightOffer(ADJUSTED, context({ supply: VELEXIS }));

    expect(offer?.netPrice).toEqual({ amount: "1023.45", currency: "EUR" });
    expect(offer?.markup?.amount).toEqual({ amount: "50.00", currency: "EUR" });
    expect(offer?.price).toEqual(customer?.price);
    expect(strings(offer)).not.toContain("123.45");
    expect(strings(offer)).not.toContain("900.00");
  });

  it("[OBE-192 AC5] without an adjustment (null or absent) the selling price and the answer are those of before", () => {
    const offer = parsed();
    for (const priceAdjustment of [null, undefined]) {
      expect(sellingPriceOf(offer, { ...STORED, priceAdjustment }, 2, true)).toEqual(
        sellingPriceOf(offer, STORED, 2, true),
      );
      for (const scope of ["customer", "console"] as const) {
        expect(toFlightOffer({ ...STORED, priceAdjustment }, context({ scope }))).toEqual(
          toFlightOffer(STORED, context({ scope })),
        );
      }
    }
    expect(sellingPriceOf(offer, STORED, 2, false).base).toEqual({ amount: "690.00", currency: "EUR" });
  });
});

describe("the offer's content type (OBE-153)", () => {
  /** The contract's `FlightOfferSource` and `AmadeusFlightOfferSource`, every value named once. */
  const FLIGHT_OFFER_SOURCE = {
    GDS: true,
    LTC: true,
    PYTON: true,
    EAC: true,
    NDC: true,
    LCC: true,
    OTHER: true,
  } satisfies { readonly [T in components["schemas"]["FlightOfferSource"]]: true };
  const AMADEUS_FLIGHT_OFFER_SOURCE = {
    GDS: true,
    LTC: true,
    PYTON: true,
    EAC: true,
    NDC: true,
  } satisfies { readonly [T in components["schemas"]["AmadeusFlightOfferSource"]]: true };

  it("[OBE-153] splits the sources: the stored row takes the seven content types, the Amadeus request side Amadeus's five", () => {
    expect([...OFFER_SOURCES].sort()).toEqual(Object.keys(FLIGHT_OFFER_SOURCE).sort());
    expect([...AMADEUS_OFFER_SOURCES].sort()).toEqual(Object.keys(AMADEUS_FLIGHT_OFFER_SOURCE).sort());
    for (const source of OFFER_SOURCES) {
      expect(offerSourceOf(source)).toBe(source);
    }
    for (const value of ["", "gds", "LOWCOST", "PKFARE"]) {
      expect(offerSourceOf(value)).toBeUndefined();
    }
  });

  it("[OBE-153 AC2] answers FlightOffer.source as the row stores it, whatever the supplier's payload says", () => {
    // The payload is an Amadeus offer of `GDS`; the row stores the content type that the search gave the offer.
    for (const source of OFFER_SOURCES) {
      for (const scope of ["customer", "console"] as const) {
        expect(toFlightOffer({ ...STORED, source }, context({ scope }))?.source).toBe(source);
      }
    }
    const ltc = { ...STORED, payload: { ...ROUND_TRIP, source: "LTC" } };
    expect(toFlightOffer({ ...ltc, source: "OTHER" }, context())?.source).toBe("OTHER");
    expect(toFlightOffer({ ...ltc, source: "LTC" }, context())?.source).toBe("LTC");
  });

  it("[OBE-153 AC2] keeps the search defaults' sources to Amadeus's five values, so the Amadeus request sends no other", () => {
    expect(parseSearchDefaults({ sources: ["GDS", "LCC", "NDC", "OTHER", "PYTON"] }).sources).toEqual([
      "GDS",
      "NDC",
      "PYTON",
    ]);
    expect(parseSearchDefaults({ sources: ["LCC", "OTHER"] }).sources).toBeUndefined();
    const request = buildAmadeusSearch(
      {
        mode: "advanced",
        query: {
          currencyCode: "EUR",
          originDestinations: [
            {
              id: "1",
              originLocationCode: "CDG",
              destinationLocationCode: "JFK",
              departureDateTimeRange: { date: "2027-01-15" },
            },
          ],
          travelers: [{ id: "1", travelerType: "ADULT" }],
          sources: ["GDS", "NDC"],
        },
      } as FlightSearchAdvancedRequest,
      "EUR",
      parseSearchDefaults({ sources: ["NDC", "LCC", "OTHER"] }),
      "customer",
    );
    expect(request).toMatchObject({ body: { sources: ["NDC"] } });
  });
});

describe("a search without an Amadeus request and a PKFare offer (OBE-160)", () => {
  /** The first solution of the recorded main Shopping answer, as the PKFare adapter stores it. */
  function pkfarePayload(): Record<string, unknown> {
    const file = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "shopping", "success.json");
    const data = (JSON.parse(readFileSync(file, "utf8")) as { body: { data: Record<string, unknown> } }).body
      .data;
    const payload = storedSolutionOf((data["solutions"] as unknown[])[0], shoppingIndexOf(data));
    if (payload === undefined) {
      throw new Error("the recorded solution cannot be stored");
    }
    return payload;
  }

  it("reads a stored PKFare offer through the PKFare reader, with no supplier payload in either scope [OBE-160]", () => {
    const SUPPLY_ID = "sup_0123456789ABCDEF";
    const VELEXIS: VelexisSupply = Object.freeze({
      isVelexis: (row: SupplyRow) => row.supplyId === SUPPLY_ID,
    });
    const payload = pkfarePayload();
    const row: StoredOffer = {
      ...STORED,
      supplier: "pkfare",
      supplyId: SUPPLY_ID,
      source: "OTHER",
      payload,
      currency: "USD",
      netTotal: "72.87",
      markupAmount: "7.29",
      sellingTotal: "80.16",
    };
    for (const scope of ["customer", "console"] as const) {
      const offer = toFlightOffer(row, context({ scope, supply: VELEXIS, highlights: null }));
      expect(offer).toBeDefined();
      expect(offer).not.toHaveProperty("amadeus");
      expect(offer).toMatchObject({
        id: STORED.id,
        source: "OTHER",
        supplyId: SUPPLY_ID,
        validatingAirlineCodes: ["AK"],
        lastTicketingDate: null,
        upsellOfferIds: [],
        price: { currency: "USD", total: { amount: "80.16", currency: "USD" } },
      });
      expect(offer?.itineraries).toHaveLength(1);
      expect(offer?.itineraries[0]?.segments[0]).toMatchObject({ carrierCode: "AK", id: "1" });
      expect(
        offer?.travelerPricings?.map(({ travelerId, travelerType }) => [travelerId, travelerType]),
      ).toEqual([["1", "ADULT"]]);
      expect(offer?.summary).toMatchObject({ refundable: null, changeable: null, validatingCarrier: "AK" });
      // Customer scope gets selling amounts only; console scope the net price too.
      expect(offer?.netPrice === undefined).toBe(scope === "customer");
    }
  });
});
