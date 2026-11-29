// Unit tests of the Amadeus offer reader (OBE-118; offer-reader.ts): the tests of `parseOffer` and its helpers, moved
// unchanged from shopping/offers.mapper.test.ts with the round trip they read (a copy: the mapper's tests keep theirs),
// and the tests of this file's own: the reader the look-up answers, and the bags it leaves unknown. The type of a
// reading is the neutral offer of src/supply/interface/, which `ParsedOffer` names since OBE-118.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NeutralOffer } from "../../interface";
import {
  AMADEUS_OFFER_READER,
  isoDuration,
  localDateTime,
  parseIsoDuration,
  parseOffer,
} from "./offer-reader";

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

function parsed(payload: unknown = ROUND_TRIP): NeutralOffer {
  const offer = parseOffer(payload);
  if (offer === undefined) {
    throw new Error("the test offer cannot be read");
  }
  return offer;
}

describe("times and durations", () => {
  it("reads ISO 8601 durations in minutes and writes them back", () => {
    expect(parseIsoDuration("PT5H45M")).toBe(345);
    expect(parseIsoDuration("PT45M")).toBe(45);
    expect(parseIsoDuration("P1DT2H")).toBe(1560);
    expect(parseIsoDuration("PT2H30M59S")).toBe(150);
    expect(parseIsoDuration("PT")).toBeUndefined();
    expect(parseIsoDuration("5 hours")).toBeUndefined();
    expect(isoDuration(390)).toBe("PT6H30M");
    expect(isoDuration(45)).toBe("PT45M");
    expect(isoDuration(120)).toBe("PT2H");
  });

  it("normalises Amadeus local date-times to seconds without fraction or offset", () => {
    expect(localDateTime("2027-01-15T06:00")).toBe("2027-01-15T06:00:00");
    expect(localDateTime("2027-01-15T06:00:00.000")).toBe("2027-01-15T06:00:00");
    expect(localDateTime("15/01/2027")).toBeUndefined();
  });

  it("refuses local date-times that do not exist (they would break the minutes and timestamp columns)", () => {
    expect(localDateTime("2027-01-15T24:00:00")).toBeUndefined();
    expect(localDateTime("2027-01-15T06:60:00")).toBeUndefined();
    expect(localDateTime("2027-02-30T06:00:00")).toBeUndefined();
    expect(localDateTime("2028-02-29T23:59:59")).toBe("2028-02-29T23:59:59");
  });
});

describe("parseOffer", () => {
  it("refuses an offer it cannot show or price", () => {
    const without = (mutate: (copy: Record<string, unknown>) => void): unknown => {
      const copy = structuredClone(ROUND_TRIP) as unknown as Record<string, unknown>;
      mutate(copy);
      return copy;
    };
    expect(parseOffer(null)).toBeUndefined();
    expect(parseOffer(without((copy) => delete copy["id"]))).toBeUndefined();
    expect(parseOffer(without((copy) => (copy["itineraries"] = [])))).toBeUndefined();
    expect(parseOffer(without((copy) => (copy["itineraries"] = [{ segments: [] }])))).toBeUndefined();
    expect(parseOffer(without((copy) => (copy["price"] = { currency: "EUR", total: "1" })))).toBeUndefined();
    expect(parseOffer(without((copy) => (copy["source"] = "OTHER")))).toBeUndefined();
    expect(
      parseOffer(
        without((copy) => {
          const [first] = copy["itineraries"] as Array<{ segments: Array<Record<string, unknown>> }>;
          delete first?.segments[0]?.["carrierCode"];
        }),
      ),
    ).toBeUndefined();
  });

  it("reads refundability from the fare rules and changeability from a branded-fare amenity", () => {
    const offer = parsed();
    expect(offer.refundable).toBe(false);
    expect(offer.changeable).toBe(true);
    const plain = structuredClone(ROUND_TRIP) as unknown as Record<string, unknown>;
    delete plain["fareRules"];
    expect(parsed(plain).refundable).toBeNull();
  });

  it("reads an amenity that negates a refund or a change as no, never as yes", () => {
    const withAmenities = (descriptions: readonly string[]): NeutralOffer => {
      const copy = structuredClone(ROUND_TRIP) as unknown as {
        fareRules?: unknown;
        travelerPricings: Array<{ fareDetailsBySegment: Array<{ amenities?: unknown }> }>;
      };
      delete copy.fareRules;
      const [first] = copy.travelerPricings[0]?.fareDetailsBySegment ?? [];
      if (first !== undefined) {
        first.amenities = descriptions.map((description) => ({ description, isChargeable: false }));
      }
      return parsed(copy);
    };
    expect(withAmenities(["NON REFUNDABLE TICKET", "NON-CHANGEABLE TICKET"])).toMatchObject({
      refundable: false,
      changeable: false,
    });
    expect(withAmenities(["NO REFUND", "CHANGES NOT PERMITTED"])).toMatchObject({
      refundable: false,
      changeable: false,
    });
    expect(withAmenities(["REFUNDABLE TICKET", "CHANGEABLE TICKET"])).toMatchObject({
      refundable: true,
      changeable: true,
    });
    expect(withAmenities(["PRE RESERVED SEAT ASSIGNMENT"])).toMatchObject({
      refundable: null,
      changeable: null,
    });
  });

  it("refuses an offer with a traveller pricing it cannot read: its net price would stay in `amadeus`", () => {
    const withPricings = (mutate: (pricings: Array<Record<string, unknown>>) => void): unknown => {
      const copy = structuredClone(ROUND_TRIP) as unknown as {
        travelerPricings: Array<Record<string, unknown>>;
      };
      mutate(copy.travelerPricings);
      return copy;
    };
    expect(
      parseOffer(withPricings((pricings) => (pricings[1] = { ...pricings[1], travelerType: "PET" }))),
    ).toBe(undefined);
    expect(parseOffer(withPricings((pricings) => delete pricings[1]?.["travelerId"]))).toBeUndefined();
    expect(parseOffer(withPricings((pricings) => (pricings[1] = { ...pricings[1], travelerId: "1" })))).toBe(
      undefined,
    );
  });

  it("leaves a negative bag allowance unknown in the reading [OBE-118 AC1]", () => {
    const copy = structuredClone(ROUND_TRIP) as unknown as {
      travelerPricings: Array<{ fareDetailsBySegment: Array<{ includedCheckedBags?: unknown }> }>;
    };
    const details = copy.travelerPricings[0]?.fareDetailsBySegment ?? [];
    details.forEach((detail) => (detail.includedCheckedBags = { quantity: -1 }));
    const lead = parsed(copy).travelerPricings[0];
    expect(lead?.fareDetails.map((detail) => detail.checkedBags)).toEqual([null, null, null]);
    expect(parsed().travelerPricings[0]?.fareDetails.map((detail) => detail.checkedBags)).toEqual([
      { quantity: null, weight: 23, weightUnit: "KG" },
      { quantity: 2, weight: null, weightUnit: null },
      { quantity: 1, weight: null, weightUnit: null },
    ]);
  });

  it("names the offer by its Amadeus id, the supplier offer reference [OBE-118 AC1]", () => {
    expect(parsed().supplierOfferRef).toBe("7");
  });
});

describe("the reader the look-up answers", () => {
  it("reads a stored payload as parseOffer does [OBE-118 AC1]", () => {
    expect(AMADEUS_OFFER_READER.readOffer(ROUND_TRIP)).toEqual(parseOffer(ROUND_TRIP));
    expect(AMADEUS_OFFER_READER.readOffer({ supplier: "fake", offer: {} })).toBeUndefined();
  });
});

describe("the reader's file", () => {
  it("imports the interface's types and no business module (X-060 step 2) [OBE-118 AC2]", () => {
    const source = readFileSync(join(__dirname, "offer-reader.ts"), "utf8");
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)].map((match) => [
      match[1] === undefined ? "value" : "type",
      match[2],
    ]);
    expect(imports).toEqual([["type", "../../interface"]]);
  });
});
