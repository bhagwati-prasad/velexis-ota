// Unit tests of the Amadeus priced-offer reader (OBE-119; priced-offer-reader.ts): the tests of `readPricingReply` and
// `confirmedOffersOf`, moved unchanged from shopping/priced-offers.mapper.test.ts with the synthetic offer they read (a
// copy: the mapper's tests keep theirs), but for the neutral types (each requested offer names its supplier offer
// reference, an Amadeus offer's id) and the reader of the offers, which is this folder's own `parseOffer` instead of an
// argument. The answer's warnings are read by the mapper's `warningsOf`, as before the move: an adapter's unit test may
// import a business module (eslint.config.mjs, rule 2). Then the tests of this file's own: the reader the look-up
// answers, a recorded answer of the Amadeus stub, and the file's imports.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { warningsOf } from "../../../shopping/priced-offers.mapper";
import { parseOffer } from "./offer-reader";
import { AMADEUS_PRICED_OFFER_READER, confirmedOffersOf, readPricingReply } from "./priced-offer-reader";

/** A synthetic one-way Madrid → Orly offer for one adult and one child (no real person, no recorded data). */
function amadeusOffer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "flight-offer",
    id: "1",
    source: "GDS",
    instantTicketingRequired: false,
    lastTicketingDate: "2027-01-10",
    itineraries: [
      {
        duration: "PT2H",
        segments: [
          {
            departure: { iataCode: "MAD", at: "2027-01-15T07:15:00" },
            arrival: { iataCode: "ORY", at: "2027-01-15T09:15:00" },
            carrierCode: "IB",
            number: "3436",
            duration: "PT2H",
            id: "3",
            numberOfStops: 0,
          },
        ],
      },
    ],
    price: {
      currency: "EUR",
      total: "300.00",
      base: "200.00",
      fees: [
        { amount: "0.00", type: "SUPPLIER" },
        { amount: "5.00", type: "TICKETING" },
      ],
      grandTotal: "300.00",
      margins: [{ amount: "1.00" }],
    },
    validatingAirlineCodes: ["IB"],
    travelerPricings: [
      {
        travelerId: "1",
        fareOption: "STANDARD",
        travelerType: "ADULT",
        price: { currency: "EUR", total: "180.00", base: "120.00", taxes: [{ amount: "30.00", code: "ES" }] },
        fareDetailsBySegment: [
          { segmentId: "3", cabin: "ECONOMY", fareBasis: "ADNN", brandedFare: "BASIC", class: "A" },
        ],
      },
      {
        travelerId: "2",
        fareOption: "STANDARD",
        travelerType: "CHILD",
        price: { currency: "EUR", total: "120.00", base: "80.00", taxes: [{ amount: "20.00", code: "ES" }] },
        fareDetailsBySegment: [{ segmentId: "3", cabin: "ECONOMY", fareBasis: "ADNNCH", class: "A" }],
      },
    ],
    ...overrides,
  };
}

describe("the pricing answer", () => {
  it("matches each requested offer with its confirmed payload, or refuses an answer that lacks or changes one", () => {
    const one = amadeusOffer();
    const four = amadeusOffer({ id: "4" });
    const requested = [
      { id: "off_a", supplierOfferRef: "4", currency: "EUR" },
      { id: "off_b", supplierOfferRef: "1", currency: "EUR" },
    ];

    expect(confirmedOffersOf(requested, [one, four])?.map((offer) => offer.offerId)).toEqual([
      "off_a",
      "off_b",
    ]);
    expect(confirmedOffersOf(requested, [one])).toBeUndefined();
    expect(confirmedOffersOf(requested, [one, four, four])).toBeUndefined();
    expect(confirmedOffersOf(requested, [one, { id: "4" }])).toBeUndefined();
    expect(
      confirmedOffersOf(requested.slice(0, 1), [
        amadeusOffer({ id: "4", price: { currency: "USD", total: "1", base: "1" } }),
      ]),
    ).toBeUndefined();
  });

  it("reads the answer leniently", () => {
    expect(readPricingReply(undefined)).toEqual({
      data: {},
      flightOffers: [],
      bookingRequirements: undefined,
      included: {},
      dictionaries: undefined,
      warnings: undefined,
    });
    const reply = readPricingReply({
      data: { type: "flight-offers-pricing", flightOffers: [{ id: "1" }], bookingRequirements: { a: 1 } },
      included: { bags: {} },
      warnings: [{ code: 37200, title: "PRICE DISCREPANCY", status: 200 }],
    });
    expect(reply.flightOffers).toEqual([{ id: "1" }]);
    expect(reply.included).toEqual({ bags: {} });
    expect(warningsOf(reply.warnings)).toEqual([{ code: 37200, title: "PRICE DISCREPANCY" }]);
    expect(warningsOf([{ detail: "no title" }, "text"])).toEqual([]);
  });
});

describe("the reader the look-up answers", () => {
  it("reads an answer and confirms its offers as the two functions do [OBE-119 AC1]", () => {
    const body = {
      data: { type: "flight-offers-pricing", flightOffers: [amadeusOffer(), amadeusOffer({ id: "4" })] },
      included: { bags: {} },
      warnings: [],
    };
    const requested = [
      { id: "off_a", supplierOfferRef: "4", currency: "EUR" },
      { id: "off_b", supplierOfferRef: "1", currency: "EUR" },
    ];
    const reply = AMADEUS_PRICED_OFFER_READER.readPricingReply(body);

    expect(reply).toEqual(readPricingReply(body));
    expect(AMADEUS_PRICED_OFFER_READER.confirmedOffers(requested, reply)).toEqual(
      confirmedOffersOf(requested, reply.flightOffers),
    );
    expect(
      AMADEUS_PRICED_OFFER_READER.confirmedOffers(requested, reply)?.map((offer) => [
        offer.offerId,
        offer.supplierOfferRef,
        offer.parsed.supplierOfferRef,
      ]),
    ).toEqual([
      ["off_a", "4", "4"],
      ["off_b", "1", "1"],
    ]);
    // The confirmed payload is the answered one, verbatim, read by the adapter's offer reader.
    const [first] = AMADEUS_PRICED_OFFER_READER.confirmedOffers(requested, reply) ?? [];
    expect(first?.payload).toBe(reply.flightOffers[1]);
    expect(first?.parsed).toEqual(parseOffer(reply.flightOffers[1]));
  });

  it("confirms the offers of the stub's recorded pricing answer by their Amadeus ids [OBE-119 AC1]", () => {
    const recorded = JSON.parse(
      readFileSync(
        join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures", "flight-offers-price", "success.json"),
        "utf8",
      ),
    ) as { body: unknown };
    const reply = AMADEUS_PRICED_OFFER_READER.readPricingReply(recorded.body);
    const ids = reply.flightOffers.map((offer) => (offer as { id: string }).id);
    expect(ids.length).toBeGreaterThan(0);
    const confirmed = AMADEUS_PRICED_OFFER_READER.confirmedOffers(
      ids.map((id, index) => ({ id: `off_${index}`, supplierOfferRef: id, currency: "EUR" })),
      reply,
    );
    expect(confirmed?.map((offer) => offer.supplierOfferRef)).toEqual(ids);
  });
});

describe("the reader's file", () => {
  it("imports the interface's types and this folder's offer reader, no business module (X-060 step 2) [OBE-119 AC1]", () => {
    const source = readFileSync(join(__dirname, "priced-offer-reader.ts"), "utf8");
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)].map((match) => [
      match[1] === undefined ? "value" : "type",
      match[2],
    ]);
    expect(imports).toEqual([
      ["type", "../../interface"],
      ["value", "./offer-reader"],
    ]);
  });
});
