// Unit tests of the priced-offer mapping (OBE-023; priced-offers.mapper.ts): the Flight Offers Price request, the
// expiry, the selling price with the booking's fees, the price change, the booking requirements, card fees, the
// ancillary catalogue, the fare rules and the customer- and console-scope answers. The tests of the reading of the
// answer (`readPricingReply`, `confirmedOffersOf`) moved with it to the Amadeus adapter's priced-offer-reader.test.ts
// (OBE-119); the answers here are read with that reader, and the offers of a priced offer are named by their supplier
// offer reference. The pricing snapshot is read in version 1 and version 2 and written in version 1 (OBE-119). The
// tests of `buildPricingRequest` moved with it to the adapter's price-request.test.ts, their assertions unchanged
// (OBE-120); the request's `include` and query stay here. 2026-12-17 (OBE-162 step 1; the owner's "Yes, all of them" of
// 2026-12-17 puts this file in its Files for updated expectations): the snapshot is written in version 2, so the case of
// the writer expects version 2, each offer named by its supplier offer reference, whichever version it was read from;
// the fixture stays a version 1 row as a release before OBE-162 wrote it, and every case that reads version 1 stays.
// 2026-12-22 (OBE-164 step 6): the fare rules of a reply that carries the texts of the fare rules its source answered
// with the priced offer (`fareRuleTexts`), over X-057's recorded Penalty answer (tools/pkfare-stub/fixtures/penalty/
// success.json, its one text "Be subjected to airline rules.;", PKF-115) read by the PKFare priced-offer reader from the
// copy of the recorded PrecisePricing answer (precise-pricing/success.json): the set (the summary unknown, one fare
// component per text, `raw` empty) checked against the OTA document, a text's wording never read into a condition, a
// reply without texts, and the priced offer's `conditions` and embedded fare rules. The texts derived here are named so;
// the recorded files are read, never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { responseChecker } from "@velexis/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { OPENAPI_SETUP_TIMEOUT_MS } from "../../test/helpers/openapi";
import { APP_DIR } from "../config";
import { Money, type FeeLine } from "../pricing/pricing.types";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import { readPricingReply } from "../supply/adapters/amadeus/priced-offer-reader";
import { readPkfareOffer } from "../supply/adapters/pkfare/offer-reader";
import { keptPenaltyTexts } from "../supply/adapters/pkfare/penalty";
import {
  readPkfarePricingReply,
  storedPricingAnswerOf,
  withStoredPenalty,
} from "../supply/adapters/pkfare/priced-offer-reader";
import type { ParsedOffer } from "./offers.mapper";
import {
  ancillaryCatalogueOf,
  ancillaryOptionKeys,
  bookingRequirementsOf,
  catalogueBySource,
  creditCardFeesOf,
  earliestTicketingDate,
  fareRuleSetOf,
  fareRuleSummaryOf,
  hasFareRules,
  keptOptionIds,
  priceChangeOf,
  pricedOfferAmadeusOf,
  pricedOfferExpiry,
  pricedSellingPrice,
  pricingIncludeOf,
  snapshotOf,
  SNAPSHOT_KEY,
  storedSnapshotOf,
  toPricedOffer,
  type ConfirmedOffer,
  type FareRulesSource,
  type PricedOfferPart,
  type PricingSnapshot,
  type PricingSnapshotV1,
  type PricingSnapshotV2,
  type StoredPricedOffer,
} from "./priced-offers.mapper";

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

function parsed(payload: unknown): ParsedOffer {
  const offer = parseOffer(payload);
  if (offer === undefined) {
    throw new Error("the test offer cannot be read");
  }
  return offer;
}

function confirmed(
  payload: Record<string, unknown>,
  offerId = "off_01JA4CA1Q8T1W4Z7C0F3J6M9P2",
): ConfirmedOffer {
  return { offerId, supplierOfferRef: String(payload["id"]), payload, parsed: parsed(payload) };
}

function feeLine(feeType: FeeLine["feeType"], label: string, amount: string): FeeLine {
  return {
    ruleId: `fee_${label.length}`,
    feeType,
    label,
    refundable: false,
    extraRef: null,
    appliesPer: "booking",
    units: 1,
    fixedApplied: true,
    capped: null,
    amount,
  };
}

const FEES = [
  feeLine("booking_service", "Booking service fee", "10.00"),
  feeLine("ticketing", "Ticketing fee", "3.30"),
];

describe("the pricing request", () => {
  it("asks for the request's include in the specification's order, or for the operation's defaults", () => {
    expect(pricingIncludeOf({ include: ["detailed-fare-rules", "bags"] }, true)).toEqual([
      "bags",
      "detailed-fare-rules",
    ]);
    expect(pricingIncludeOf({ include: [] }, true)).toEqual([]);
    expect(pricingIncludeOf({}, true)).toEqual(["bags", "other-services", "detailed-fare-rules"]);
    expect(pricingIncludeOf({}, false)).toEqual(["detailed-fare-rules"]);
    expect(pricingIncludeOf({ payments: [{ brand: "VISA" }] }, false)).toEqual([
      "credit-card-fees",
      "detailed-fare-rules",
    ]);
    // The two assertions of `pricingQuery` moved with it to the adapter's price-request.test.ts (OBE-141).
  });
});

describe("the expiry", () => {
  const now = new Date("2027-01-09T10:00:00Z");

  it("is the offer TTL, or the end of the earliest last ticketing day when that comes first", () => {
    expect(pricedOfferExpiry(now, 30, null).toISOString()).toBe("2027-01-09T10:30:00.000Z");
    expect(pricedOfferExpiry(now, 30, "2027-01-10").toISOString()).toBe("2027-01-09T10:30:00.000Z");
    expect(pricedOfferExpiry(new Date("2027-01-09T23:50:00Z"), 30, "2027-01-09").toISOString()).toBe(
      "2027-01-10T00:00:00.000Z",
    );
    expect(
      earliestTicketingDate([
        confirmed(amadeusOffer({ lastTicketingDate: "2027-01-12" })),
        confirmed(amadeusOffer({ lastTicketingDate: "2027-01-10" })),
        confirmed(amadeusOffer({ lastTicketingDate: undefined })),
      ]),
    ).toBe("2027-01-10");
    expect(earliestTicketingDate([confirmed(amadeusOffer({ lastTicketingDate: undefined }))])).toBeNull();
  });
});

describe("the selling price of a priced offer", () => {
  const part = (markup: string, payload = amadeusOffer()): PricedOfferPart => ({
    ...confirmed(payload),
    markup,
  });

  it("folds the markup into the base fare and adds the booking's fees, so total = net + markup + fees", () => {
    const price = pricedSellingPrice([part("30.00")], FEES, "EUR", 2);

    expect(price).toMatchObject({
      currency: "EUR",
      total: { amount: "343.30", currency: "EUR" },
      base: { amount: "230.00", currency: "EUR" },
      taxes: { amount: "95.00", currency: "EUR" },
      fees: { amount: "18.30", currency: "EUR" },
      additionalServices: null,
      // The adult's 180.00 + 18.00 of the markup (60 %) + 7.98 of the fees.
      perAdult: { amount: "205.98", currency: "EUR" },
    });
    const sum = ["base", "taxes", "fees"].reduce(
      (total, field) =>
        total.plus((price as unknown as Record<string, { amount: string }>)[field]?.amount ?? 0),
      new Money(0),
    );
    expect(sum.toFixed(2)).toBe(price.total.amount);
    expect(price.breakdown?.travelers).toEqual([
      {
        travelerId: "1",
        travelerType: "ADULT",
        base: { amount: "138.00", currency: "EUR" },
        taxes: { amount: "60.00", currency: "EUR" },
        fees: { amount: "7.98", currency: "EUR" },
        total: { amount: "205.98", currency: "EUR" },
        taxDetails: [{ code: "ES", amount: { amount: "30.00", currency: "EUR" } }],
      },
      {
        travelerId: "2",
        travelerType: "CHILD",
        base: { amount: "92.00", currency: "EUR" },
        taxes: { amount: "40.00", currency: "EUR" },
        fees: { amount: "5.32", currency: "EUR" },
        total: { amount: "137.32", currency: "EUR" },
        taxDetails: [{ code: "ES", amount: { amount: "20.00", currency: "EUR" } }],
      },
    ]);
    expect(price.breakdown?.fees).toEqual([
      { type: "ticketing", amount: { amount: "5.00", currency: "EUR" }, description: null },
      {
        type: "service_fee",
        amount: { amount: "10.00", currency: "EUR" },
        description: "Booking service fee",
      },
      { type: "service_fee", amount: { amount: "3.30", currency: "EUR" }, description: "Ticketing fee" },
    ]);
  });

  it("adds the offers of a combination up per traveller, with their additional services", () => {
    const second = amadeusOffer({
      id: "4",
      price: {
        currency: "EUR",
        total: "100.00",
        base: "80.00",
        grandTotal: "130.00",
        additionalServices: [{ amount: "30.00", type: "CHECKED_BAGS" }],
        refundableTaxes: "10.00",
      },
      travelerPricings: [
        {
          travelerId: "1",
          fareOption: "STANDARD",
          travelerType: "ADULT",
          price: { currency: "EUR", total: "60.00", base: "48.00" },
          fareDetailsBySegment: [],
        },
        {
          travelerId: "2",
          fareOption: "STANDARD",
          travelerType: "CHILD",
          price: { currency: "EUR", total: "40.00", base: "32.00" },
          fareDetailsBySegment: [],
        },
      ],
    });

    const price = pricedSellingPrice([part("0.00"), part("10.00", second)], [], "EUR", 2);

    expect(price.total.amount).toBe("440.00");
    expect(price.additionalServices).toEqual({ amount: "30.00", currency: "EUR" });
    expect(price.breakdown?.additionalServices).toEqual([
      { type: "CHECKED_BAGS", amount: { amount: "30.00", currency: "EUR" } },
    ]);
    // Only one of the offers says which taxes are refundable.
    expect(price.breakdown?.refundableTaxes).toBeNull();
    expect(
      price.breakdown?.travelers.map((traveler) => [traveler.travelerId, traveler.total.amount]),
    ).toEqual([
      ["1", "246.00"],
      ["2", "164.00"],
    ]);
    expect(
      new Money(price.base.amount)
        .plus(price.taxes.amount)
        .plus(price.fees.amount)
        .plus(price.additionalServices?.amount ?? 0)
        .toFixed(2),
    ).toBe(price.total.amount);
  });

  it("compares the confirmed total with the results total plus the same fees", () => {
    expect(priceChangeOf("108.32", "11.08", "119.40", "EUR", 2)).toEqual({
      changed: false,
      oldPrice: { amount: "119.40", currency: "EUR" },
      newPrice: { amount: "119.40", currency: "EUR" },
      difference: { amount: "0.00", currency: "EUR" },
      direction: "none",
    });
    expect(priceChangeOf("108.32", "11.19", "130.51", "EUR", 2)).toMatchObject({
      changed: true,
      oldPrice: { amount: "119.51" },
      difference: { amount: "11.00" },
      direction: "up",
    });
    expect(priceChangeOf("108.32", "0", "100.00", "EUR", 2)).toMatchObject({
      changed: true,
      difference: { amount: "-8.32" },
      direction: "down",
    });
  });
});

describe("booking requirements and card fees", () => {
  const offerIdOf = (amadeusId: string): string | undefined => (amadeusId === "1" ? "off_one" : undefined);

  it("copies the flags Amadeus gives, per traveller, with the 3-D Secure requirements by off_ id", () => {
    expect(
      bookingRequirementsOf(
        {
          mobilePhoneNumberRequired: true,
          postalCodeRequired: false,
          travelerRequirements: [
            { travelerId: "1", genderRequired: true, documentRequired: "yes" },
            { genderRequired: true },
          ],
          threeDomainSecureRequirements: [
            { flightOfferIds: ["1", "9"], is3dsAuthenticationRequired: true },
            { flightOfferIds: ["9"], is3dsAuthenticationRequired: true },
          ],
        },
        offerIdOf,
      ),
    ).toEqual({
      emailAddressRequired: false,
      mobilePhoneNumberRequired: true,
      postalCodeRequired: false,
      travelerRequirements: [{ travelerId: "1", genderRequired: true }],
      threeDomainSecureRequirements: [{ offerIds: ["off_one"], is3dsAuthenticationRequired: true }],
    });
    expect(bookingRequirementsOf(undefined, offerIdOf)).toEqual({
      emailAddressRequired: false,
      mobilePhoneNumberRequired: false,
      travelerRequirements: [],
    });
  });

  it("keeps the card fees of known brands and offers with well-formed amounts", () => {
    expect(
      creditCardFeesOf(
        {
          "credit-card-fees": {
            "2": { brand: "MASTERCARD", amount: "1.50", currency: "EUR", flightOfferId: "1" },
            "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "1" },
            "3": { brand: "DINERS", amount: "2.00", currency: "EUR", flightOfferId: "1" },
            "4": { brand: "VISA", amount: "1,20", currency: "EUR", flightOfferId: "1" },
            "5": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "9" },
          },
        },
        offerIdOf,
      ),
    ).toEqual([
      { brand: "VISA", amount: { amount: "1.20", currency: "EUR" }, offerId: "off_one" },
      { brand: "MASTERCARD", amount: { amount: "1.50", currency: "EUR" }, offerId: "off_one" },
    ]);
  });
});

describe("the ancillary catalogue", () => {
  const included = {
    bags: {
      "1": {
        quantity: 1,
        weight: 23,
        weightUnit: "KG",
        name: "CHECKED_BAG",
        price: { amount: "30.00", currencyCode: "EUR" },
        bookableByItinerary: true,
        segmentIds: ["3"],
        travelerIds: ["1", "2", "7"],
      },
      "2": {
        quantity: 2,
        name: "CABIN_BAG",
        price: { amount: "15.00A", currencyCode: "EUR" },
        segmentIds: ["3"],
      },
      "3": { quantity: 1, name: "CHECKED_BAG", price: { amount: "28.00", currencyCode: "USD" } },
      "4": { quantity: 1, name: "CHECKED_BAG", price: { amount: "28.005", currencyCode: "EUR" } },
    },
    "other-services": {
      "1": {
        name: "PRIORITY_BOARDING",
        price: { amount: "9.00", currencyCode: "EUR" },
        bookableByTraveler: true,
        bookableByItinerary: true,
        segmentIds: ["3"],
        travelerIds: ["1"],
      },
      "2": { name: "LOUNGE", price: { amount: "40.00", currencyCode: "EUR" } },
    },
  };
  const seatOffer = amadeusOffer({
    travelerPricings: [
      {
        travelerId: "1",
        fareOption: "STANDARD",
        travelerType: "ADULT",
        price: { currency: "EUR", total: "180.00", base: "120.00" },
        fareDetailsBySegment: [
          {
            segmentId: "3",
            cabin: "ECONOMY",
            amenities: [{ description: "SEAT", isChargeable: true, amenityType: "PRE_RESERVED_SEAT" }],
          },
        ],
      },
      {
        travelerId: "2",
        fareOption: "STANDARD",
        travelerType: "CHILD",
        price: { currency: "EUR", total: "120.00", base: "80.00" },
        fareDetailsBySegment: [{ segmentId: "3", cabin: "ECONOMY" }],
      },
    ],
  });
  const offers = [confirmed(seatOffer, "off_seat")];
  const keys = ancillaryOptionKeys(included, offers, "EUR", 2);
  const optionIds = Object.fromEntries(
    keys.map((key, index) => [key, `anc_${String(index).padStart(16, "0")}`]),
  );
  const context = {
    pricedOfferId: "prc_01JA4CB2E7G1J4L6N9Q2S5U8W1",
    currency: "EUR",
    minorUnits: 2,
    scope: "customer" as const,
    expiresAt: new Date("2027-01-09T10:30:00Z"),
    offers,
  };
  const source = { included, optionIds, loadedAt: new Date("2027-01-09T10:00:00Z"), warnings: [] };

  it("has an option per usable included entry and per chargeable seat, in a stable order", () => {
    expect(keys).toEqual(["bags:1", "bags:2", "other-services:1", "seats:off_seat:3"]);
  });

  it("lists the options by kind with selling prices, their Amadeus items, and no net price in customer scope", () => {
    const catalogue = ancillaryCatalogueOf(source, context);

    expect(catalogue).toMatchObject({
      pricedOfferId: context.pricedOfferId,
      currency: "EUR",
      travelers: [
        { travelerId: "1", travelerType: "ADULT" },
        { travelerId: "2", travelerType: "CHILD" },
      ],
      segments: [
        {
          segmentId: "3",
          offerId: "off_seat",
          itineraryIndex: 0,
          originCode: "MAD",
          destinationCode: "ORY",
          flightNumber: "IB3436",
          departureAt: "2027-01-15T07:15:00",
        },
      ],
      seatsSupported: true,
      loadedAt: "2027-01-09T10:00:00.000Z",
      expiresAt: "2027-01-09T10:30:00.000Z",
      warnings: [],
    });
    expect(catalogue.checkedBags).toEqual([
      {
        id: optionIds["bags:1"],
        type: "CHECKED_BAGS",
        name: "CHECKED_BAG",
        label: "1 extra checked bag (23 kg) – MAD–ORY",
        descriptions: [],
        offerId: "off_seat",
        travelerIds: ["1", "2"],
        segmentIds: ["3"],
        bookableByTraveler: true,
        bookableByItinerary: true,
        quantity: 1,
        weight: 23,
        weightUnit: "KG",
        serviceName: null,
        requiresSeatNumber: false,
        price: { amount: "30.00", currency: "EUR" },
        amadeus: {
          flightOfferId: "1",
          includedKey: "1",
          segmentIds: ["3"],
          additionalServices: { chargeableCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" } },
          raw: included.bags["1"],
        },
      },
    ]);
    expect(
      catalogue.cabinBags.map((option) => [option.label, option.price, option.amadeus.additionalServices]),
    ).toEqual([
      [
        "2 extra cabin bags – MAD–ORY",
        { amount: "15.00", currency: "EUR" },
        { chargeableCabinBags: { quantity: 2 } },
      ],
    ]);
    expect(
      catalogue.otherServices.map((option) => [
        option.serviceName,
        option.travelerIds,
        option.amadeus.additionalServices,
      ]),
    ).toEqual([["PRIORITY_BOARDING", ["1"], { otherServices: ["PRIORITY_BOARDING"] }]]);
    expect(catalogue.seats).toEqual([
      expect.objectContaining({
        type: "SEATS",
        travelerIds: ["1"],
        segmentIds: ["3"],
        requiresSeatNumber: true,
        price: null,
        amadeus: expect.objectContaining({
          includedKey: null,
          additionalServices: { chargeableSeat: {} },
          raw: null,
        }),
      }),
    ]);
    for (const option of [
      ...catalogue.checkedBags,
      ...catalogue.cabinBags,
      ...catalogue.otherServices,
      ...catalogue.seats,
    ]) {
      expect(option).not.toHaveProperty("netPrice");
    }
  });

  it("names the offer of every kind of option by the confirmed offer's supplier offer reference [OBE-119 AC1]", () => {
    const catalogue = ancillaryCatalogueOf(source, context);
    const options = [
      ...catalogue.checkedBags,
      ...catalogue.cabinBags,
      ...catalogue.otherServices,
      ...catalogue.seats,
    ];

    // The stored offer "off_seat" is the reference "1" in the answer: each option's Amadeus item names the reference.
    expect(offers.map((offer) => [offer.offerId, offer.supplierOfferRef])).toEqual([["off_seat", "1"]]);
    expect(options.map((option) => [option.type, option.offerId, option.amadeus.flightOfferId])).toEqual([
      ["CHECKED_BAGS", "off_seat", "1"],
      ["CABIN_BAGS", "off_seat", "1"],
      ["OTHER_SERVICES", "off_seat", "1"],
      ["SEATS", "off_seat", "1"],
    ]);
  });

  it("gives console scope the Amadeus price, and leaves out options without an id", () => {
    const catalogue = ancillaryCatalogueOf(
      { ...source, optionIds: { "bags:1": "anc_0000000000000001" } },
      { ...context, scope: "console" },
    );

    expect(catalogue.checkedBags.map((option) => [option.id, option.netPrice])).toEqual([
      ["anc_0000000000000001", { amount: "30.00", currency: "EUR" }],
    ]);
    expect(catalogue.cabinBags).toEqual([]);
    expect(catalogue.otherServices).toEqual([]);
    expect(catalogue.seatsSupported).toBe(false);
  });

  it("[OBE-185 AC1] answers every option again in extras: neutral, under the same id, in the order of the lists", () => {
    const catalogue = ancillaryCatalogueOf(source, context);
    const seatId = catalogue.seats[0]?.id;

    expect(catalogue.extras).toEqual([
      {
        id: optionIds["bags:1"],
        kind: "bag",
        bagType: "checked",
        label: "1 extra checked bag (23 kg) – MAD–ORY",
        descriptions: [],
        offerId: "off_seat",
        travelerIds: ["1", "2"],
        segmentIds: ["3"],
        price: { amount: "30.00", currency: "EUR" },
        maxQuantity: 1,
        requiresSeatNumber: false,
      },
      {
        id: optionIds["bags:2"],
        kind: "bag",
        bagType: "cabin",
        label: "2 extra cabin bags – MAD–ORY",
        descriptions: [],
        offerId: "off_seat",
        travelerIds: ["1", "2"],
        segmentIds: ["3"],
        price: { amount: "15.00", currency: "EUR" },
        maxQuantity: 2,
        requiresSeatNumber: false,
      },
      {
        id: optionIds["other-services:1"],
        kind: "other",
        bagType: null,
        label: "Priority boarding – MAD–ORY",
        descriptions: [],
        offerId: "off_seat",
        travelerIds: ["1"],
        segmentIds: ["3"],
        price: { amount: "9.00", currency: "EUR" },
        maxQuantity: 1,
        requiresSeatNumber: false,
      },
      {
        id: seatId,
        kind: "seat",
        bagType: null,
        label: "Seat selection – MAD–ORY",
        descriptions: [],
        offerId: "off_seat",
        travelerIds: ["1"],
        segmentIds: ["3"],
        price: null,
        maxQuantity: 1,
        requiresSeatNumber: true,
      },
    ]);
    // The same ids as today's lists, in their order; no option names its supplier or carries a net price here.
    expect(catalogue.extras?.map((option) => option.id)).toEqual(
      [...catalogue.checkedBags, ...catalogue.cabinBags, ...catalogue.otherServices, ...catalogue.seats].map(
        (option) => option.id,
      ),
    );
    expect(JSON.stringify(catalogue.extras).toLowerCase()).not.toContain("amadeus");

    // Console scope: each extra carries the cost price of its option (OBE-152), a seat's still null.
    const staff = ancillaryCatalogueOf(source, { ...context, scope: "console" });
    expect(staff.extras?.map((option) => [option.id, option.netPrice])).toEqual(
      [...staff.checkedBags, ...staff.cabinBags, ...staff.otherServices, ...staff.seats].map((option) => [
        option.id,
        option.netPrice,
      ]),
    );
    expect(staff.extras?.[0]?.netPrice).toEqual({ amount: "30.00", currency: "EUR" });
  });

  it("[OBE-185 AC1] cuts the catalogue by its source: an own source keeps today's lists, a Velexis source has extras only", () => {
    const catalogue = ancillaryCatalogueOf(source, context);

    // An OTA's own source: today's lists keep their options with their Amadeus items, and extras holds the same ones.
    const own = catalogueBySource(catalogue, false);
    expect(own).toEqual(catalogue);
    expect(own.checkedBags.map((option) => option.amadeus.flightOfferId)).toEqual(["1"]);
    expect(own.seatsSupported).toBe(true);
    expect(own.extras).toHaveLength(4);

    // A source Velexis supplies: today's lists are empty, seats are not supported, the options are in extras.
    const velexis = catalogueBySource(catalogue, true);
    expect(velexis).toEqual({
      ...catalogue,
      checkedBags: [],
      cabinBags: [],
      otherServices: [],
      seats: [],
      seatsSupported: false,
      extras: catalogue.extras,
    });
    expect(JSON.stringify(velexis).toLowerCase()).not.toContain("amadeus");
  });

  it("[OBE-185 AC1] answers an empty extras list for a catalogue without options", () => {
    const empty = ancillaryCatalogueOf(
      { included: {}, optionIds: {}, loadedAt: new Date("2027-01-09T10:00:00Z"), warnings: [] },
      { ...context, offers: [confirmed(amadeusOffer(), "off_plain")] },
    );

    expect(empty.extras).toEqual([]);
    expect(catalogueBySource(empty, true).extras).toEqual([]);
  });

  it("keeps the ids of the embedded catalogue for the options a later load answers unchanged", () => {
    // The pricing included bags only: its catalogue has the bags and the seat; the later load adds the services, and
    // its bag "2" is another entry (another price) under the same key.
    const embeddedIncluded = { bags: included.bags };
    const embeddedIds = Object.fromEntries(
      ancillaryOptionKeys(embeddedIncluded, offers, "EUR", 2).map((key) => [key, `id-of-${key}`]),
    );
    const later = {
      bags: {
        ...included.bags,
        "2": { ...included.bags["2"], price: { amount: "17.00", currencyCode: "EUR" } },
      },
      "other-services": included["other-services"],
    };

    expect(
      keptOptionIds(
        { included: embeddedIncluded, optionIds: embeddedIds },
        later,
        ancillaryOptionKeys(later, offers, "EUR", 2),
      ),
    ).toEqual({ "bags:1": "id-of-bags:1", "seats:off_seat:3": "id-of-seats:off_seat:3" });
    expect(keptOptionIds({ included: {}, optionIds: {} }, later, ["bags:1", "seats:off_seat:3"])).toEqual({});
  });
});

describe("the fare rules", () => {
  const rules = {
    currency: "EUR",
    rules: [
      {
        category: "EXCHANGE",
        maxPenaltyAmount: "50.00",
        isChargeable: true,
        applicability: { segmentIds: ["3"] },
      },
      {
        category: "REFUND",
        notApplicable: true,
        descriptions: [{ descriptionType: "PENALTIES", text: "NO REFUND" }],
      },
      { category: "UNKNOWN_CATEGORY" },
    ],
  };
  const detailed = {
    "1": {
      fareBasis: "ADNN",
      name: "PENALTIES",
      segmentId: "3",
      fareNotes: {
        descriptions: [
          {
            descriptionType: "PENALTIES",
            text: "CHANGES\n  ANY TIME CHARGE EUR 70.00.\nTICKET IS NON-REFUNDABLE.",
          },
        ],
      },
    },
  };
  const sourceOf = (
    fareRules: unknown,
    detailedFareRules: unknown,
    payload = amadeusOffer(),
  ): FareRulesSource => ({
    offers: [{ offerId: "off_one", fareRules, parsed: parsed(payload) }],
    detailedFareRules,
    loadedAt: new Date("2027-01-09T10:00:00Z"),
    warnings: [],
  });

  it("lists every rule of the document's categories and the detailed notes, with the raw data", () => {
    const set = fareRuleSetOf("prc_01JA4CB2E7G1J4L6N9Q2S5U8W1", "EUR", sourceOf(rules, detailed));

    expect(set).toMatchObject({
      pricedOfferId: "prc_01JA4CB2E7G1J4L6N9Q2S5U8W1",
      currency: "EUR",
      available: true,
      summary: {
        refundable: false,
        changeable: true,
        refundPenalty: null,
        changePenalty: { amount: "50.00", currency: "EUR" },
        source: "fare_rules",
      },
      fareComponents: [
        {
          key: "1",
          fareBasis: "ADNN",
          name: "PENALTIES",
          segmentId: "3",
          category: null,
          notes: [{ descriptionType: "PENALTIES", text: expect.stringContaining("NON-REFUNDABLE") }],
        },
      ],
      raw: { fareRules: [{ offerId: "off_one", fareRules: rules }], detailedFareRules: detailed },
      loadedAt: "2027-01-09T10:00:00.000Z",
    });
    expect(set.categories).toEqual([
      {
        offerId: "off_one",
        category: "EXCHANGE",
        applicable: true,
        chargeable: true,
        maxPenalty: { amount: "50.00", currency: "EUR" },
        circumstances: null,
        travelerIds: [],
        segmentIds: ["3"],
        texts: [],
      },
      {
        offerId: "off_one",
        category: "REFUND",
        applicable: false,
        chargeable: null,
        maxPenalty: null,
        circumstances: null,
        travelerIds: [],
        segmentIds: [],
        texts: [{ descriptionType: "PENALTIES", text: "NO REFUND" }],
      },
    ]);
  });

  it("reads unambiguous detailed notes, then the amenities, when no rule decides", () => {
    expect(fareRuleSummaryOf(sourceOf(undefined, detailed), "EUR")).toMatchObject({
      refundable: false,
      changeable: true,
      source: "detailed_fare_rules",
    });
    const amenities = amadeusOffer({
      travelerPricings: [
        {
          travelerId: "1",
          fareOption: "STANDARD",
          travelerType: "ADULT",
          price: { currency: "EUR", total: "300.00", base: "200.00" },
          fareDetailsBySegment: [
            { segmentId: "3", amenities: [{ description: "REFUNDABLE TICKET", isChargeable: true }] },
          ],
        },
      ],
    });
    expect(fareRuleSummaryOf(sourceOf(undefined, {}, amenities), "EUR")).toMatchObject({
      refundable: true,
      changeable: null,
      source: "amenities",
    });
    const nothing = sourceOf(undefined, undefined);
    expect(fareRuleSummaryOf(nothing, "EUR")).toEqual({
      refundable: null,
      changeable: null,
      refundPenalty: null,
      changePenalty: null,
      source: "unknown",
    });
    expect(hasFareRules(nothing)).toBe(false);
    expect(fareRuleSetOf("prc_01JA4CB2E7G1J4L6N9Q2S5U8W1", "EUR", nothing)).toMatchObject({
      available: false,
      categories: [],
      fareComponents: [],
      raw: { fareRules: [], detailedFareRules: {} },
    });
  });

  it("takes the most restrictive verdict over several offers", () => {
    const source: FareRulesSource = {
      offers: [
        {
          offerId: "off_one",
          fareRules: { rules: [{ category: "REFUND" }] },
          parsed: parsed(amadeusOffer()),
        },
        { offerId: "off_two", fareRules: undefined, parsed: parsed(amadeusOffer({ id: "4" })) },
      ],
      detailedFareRules: undefined,
      loadedAt: new Date(),
      warnings: [],
    };
    expect(fareRuleSummaryOf(source, "EUR")).toMatchObject({ refundable: null, source: "fare_rules" });
    expect(
      fareRuleSummaryOf(
        {
          ...source,
          offers: [
            ...source.offers.slice(0, 1),
            {
              offerId: "off_two",
              fareRules: { rules: [{ category: "REFUND", notApplicable: true }] },
              parsed: parsed(amadeusOffer({ id: "4" })),
            },
          ],
        },
        "EUR",
      ),
    ).toMatchObject({ refundable: false });
  });
});

describe("the priced offer answer", () => {
  const payload = amadeusOffer();
  const parts: PricedOfferPart[] = [{ ...confirmed(payload), markup: "30.00" }];
  // As a release before OBE-162 wrote it: version 1, the offer named by its Amadeus offer id (still read, OBE-119).
  const snapshot: PricingSnapshotV1 = {
    version: 1,
    searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
    customerId: null,
    channel: "storefront",
    include: ["detailed-fare-rules"],
    fareRules: true,
    forceClass: false,
    minorUnits: 2,
    resultsTotal: "330.00",
    offers: [
      {
        offerId: parts[0]?.offerId ?? "",
        amadeusOfferId: "1",
        net: "300.00",
        markup: "30.00",
        selling: "330.00",
        markupRuleId: "mkr_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
        markupRuleName: "Ten percent",
        markupLines: [],
      },
    ],
    feeLines: FEES,
    optionIds: {},
    loads: {},
  };
  const response = {
    data: {
      type: "flight-offers-pricing",
      flightOffers: [payload],
      bookingRequirements: { emailAddressRequired: true },
    },
    included: {
      "detailed-fare-rules": {
        "1": { fareBasis: "ADNN", fareNotes: { descriptions: [{ text: "TICKET IS NON-REFUNDABLE." }] } },
      },
    },
    warnings: [],
    [SNAPSHOT_KEY]: snapshot,
  };
  const stored: StoredPricedOffer = {
    id: "prc_01JA4CB2E7G1J4L6N9Q2S5U8W1",
    searchId: snapshot.searchId,
    offerIds: [parts[0]?.offerId ?? ""],
    currency: "EUR",
    netTotal: "300.00",
    markupAmount: "30.00",
    feeAmount: "13.30",
    sellingTotal: "343.30",
    markupRuleId: "mkr_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
    lastTicketingDate: "2027-01-10",
    expiresAt: new Date("2027-01-09T10:30:00Z"),
    createdAt: new Date("2027-01-09T10:00:00Z"),
    snapshot: snapshotOf(response),
    reply: readPricingReply(response),
  };
  const context = {
    scope: "customer" as const,
    velexisSource: false,
    now: new Date("2027-01-09T10:05:00Z"),
    parts,
    offers: [],
    dictionaries: { locations: {}, carriers: {}, aircraft: {}, currencies: {} },
  };

  describe("for a source Velexis supplies [OBE-150]", () => {
    // The supplier's warning, and one checked bag for the offer's segment and both travellers, so the catalogue has an
    // option (since OBE-185 in `extras` only, for such a source).
    const withBags = {
      ...response,
      included: {
        ...response.included,
        bags: {
          "1": {
            quantity: 1,
            weight: 23,
            weightUnit: "KG",
            name: "CHECKED_BAG",
            price: { amount: "30.00", currencyCode: "EUR" },
            bookableByItinerary: true,
            segmentIds: ["3"],
            travelerIds: ["1", "2"],
          },
        },
      },
      warnings: [{ code: 2, title: "PRICING CONFIRMED", detail: "Supplier detail." }],
    };
    const optionIds = Object.fromEntries(
      ancillaryOptionKeys(withBags.included, [confirmed(payload)], "EUR", 2).map((key, index) => [
        key,
        `anc_${String(index).padStart(16, "0")}`,
      ]),
    );
    const warned = {
      ...withBags,
      [SNAPSHOT_KEY]: { ...snapshot, include: ["bags", "detailed-fare-rules"], optionIds },
    };
    const priced: StoredPricedOffer = {
      ...stored,
      snapshot: snapshotOf(warned),
      reply: readPricingReply(warned),
    };

    // OBE-185 (ruling T: a test of a Velexis source changes only its expectation of today's lists): this case was "the
    // options keeping their mapping", with a non-empty `checkedBags` whose options had their `amadeus` mapping. Since
    // OBE-185 such a source's lists are empty and the option is in `extras`, without a mapping (ADR-0030 Annex A rule
    // 3.4, the contract's description of `AncillaryCatalogue.checkedBags`).
    it("answers no amadeus member and no supplier warning in customer scope, the options in extras only [OBE-150 AC1] [OBE-185 AC1]", () => {
      const answer = toPricedOffer(priced, { ...context, velexisSource: true });

      expect(answer).not.toHaveProperty("amadeus");
      expect(answer.warnings).toEqual([]);
      expect(answer.fareRules?.warnings).toEqual([]);
      expect(answer.ancillaryCatalogue?.warnings).toEqual([]);
      expect(answer.ancillaryCatalogue?.checkedBags).toEqual([]);
      expect(answer.ancillaryCatalogue?.seatsSupported).toBe(false);
      expect(answer.ancillaryCatalogue?.extras?.length).toBeGreaterThan(0);
      for (const option of answer.ancillaryCatalogue?.extras ?? []) {
        expect(option).not.toHaveProperty("amadeus");
      }
      // Which kinds the airline offers is read from every option: the same as for an own source.
      expect(answer.ancillaries).toEqual(
        toPricedOffer(priced, { ...context, velexisSource: false }).ancillaries,
      );
      expect(answer.ancillaries.checkedBags).toBe(true);
    });

    it("answers an own source as before: the amadeus member and the supplier's warnings [OBE-150 AC3]", () => {
      const answer = toPricedOffer(priced, { ...context, velexisSource: false });
      const warning = { code: 2, title: "PRICING CONFIRMED", detail: "Supplier detail." };

      expect(answer.amadeus?.data.flightOffers).toHaveLength(1);
      expect(answer.warnings).toEqual([warning]);
      expect(answer.fareRules?.warnings).toEqual([warning]);
      expect(answer.ancillaryCatalogue?.warnings).toEqual([warning]);
    });

    it("[OBE-185 AC1] answers an own source's catalogue with today's lists and their mapping, and the same options in extras", () => {
      const answer = toPricedOffer(priced, { ...context, velexisSource: false });
      const catalogue = answer.ancillaryCatalogue;

      expect(catalogue?.checkedBags.length).toBeGreaterThan(0);
      for (const option of catalogue?.checkedBags ?? []) {
        expect(option.amadeus).toBeDefined();
      }
      expect(catalogue?.extras?.map((option) => option.id)).toEqual(
        catalogue?.checkedBags.map((option) => option.id),
      );
    });

    // OBE-152 (ruling T, class 2): this case was "keeps the member and the warnings in console scope, which is
    // OBE-152's"; since OBE-152 console scope answers neither for a source Velexis supplies.
    it("answers no amadeus member and no supplier warning in console scope either, since OBE-152 [OBE-152 AC1]", () => {
      const answer = toPricedOffer(priced, { ...context, scope: "console", velexisSource: true });

      expect(answer).not.toHaveProperty("amadeus");
      expect(answer.warnings).toEqual([]);
      expect(answer.fareRules?.warnings).toEqual([]);
      expect(answer.ancillaryCatalogue?.warnings).toEqual([]);
    });

    it("[OBE-152 AC2] answers netPrice and the options' netPrice in console scope, the stored net amounts", () => {
      const velexis = toPricedOffer(priced, { ...context, scope: "console", velexisSource: true });
      const own = toPricedOffer(priced, { ...context, scope: "console", velexisSource: false });

      expect(velexis.netPrice).toEqual({ amount: priced.netTotal, currency: priced.currency });
      expect(velexis.netPrice).toEqual(own.netPrice);
      expect(velexis.markup).toEqual(own.markup);
      // OBE-185 (ruling T): the options of a Velexis source are in `extras` since OBE-185 (they were read from
      // `checkedBags`, now empty for it); each keeps the cost price that the own source's option answers.
      const options = velexis.ancillaryCatalogue?.extras ?? [];
      expect(velexis.ancillaryCatalogue?.checkedBags).toEqual([]);
      expect(options.length).toBeGreaterThan(0);
      expect(options.map((option) => option.netPrice)).toEqual(
        (own.ancillaryCatalogue?.checkedBags ?? []).map((option) => option.netPrice),
      );
      expect(options.every((option) => option.netPrice !== undefined && option.netPrice !== null)).toBe(true);
    });

    it("[OBE-152 AC3] answers an own source in console scope as before: the verbatim member and the warnings", () => {
      const answer = toPricedOffer(priced, { ...context, scope: "console", velexisSource: false });

      expect(answer.amadeus?.data.flightOffers).toEqual([payload]);
      expect(answer.warnings).toHaveLength(1);
      expect(answer.ancillaryCatalogue?.warnings).toHaveLength(1);
    });
  });

  it("answers the row's supply id in both scopes, and none for a row without one [OBE-148 AC1]", () => {
    const supplyId = "sup_0123456789ABCDEF";
    for (const scope of ["customer", "console"] as const) {
      const answer = toPricedOffer({ ...stored, supplyId }, { ...context, scope });
      expect(answer.supplyId, scope).toBe(supplyId);
      expect(answer, scope).not.toHaveProperty("supplyLabel");
    }
    expect(toPricedOffer({ ...stored, supplyId: null }, { ...context, scope: "console" })).not.toHaveProperty(
      "supplyId",
    );
  });

  it("answers selling amounts only in customer scope, with the Amadeus offers rewritten to them", () => {
    const answer = toPricedOffer(stored, context);

    expect(answer).toMatchObject({
      id: stored.id,
      status: "active",
      customerId: null,
      price: { total: { amount: "343.30" } },
      priceChange: { changed: false, oldPrice: { amount: "343.30" }, newPrice: { amount: "343.30" } },
      bookingRequirements: { emailAddressRequired: true, mobilePhoneNumberRequired: false },
      creditCardFees: [],
      selectedAncillaries: [],
      ancillaries: {
        loaded: false,
        checkedBags: false,
        cabinBags: false,
        otherServices: false,
        seats: false,
      },
      ancillaryCatalogue: null,
      fareRules: { available: true, summary: { refundable: false } },
      include: ["detailed-fare-rules"],
      lastTicketingDate: "2027-01-10",
      instantTicketingRequired: false,
      paymentCardRequired: false,
      amadeus: { query: { include: "detailed-fare-rules", forceClass: false } },
      createdAt: "2027-01-09T10:00:00.000Z",
      expiresAt: "2027-01-09T10:30:00.000Z",
    });
    expect(answer).not.toHaveProperty("netPrice");
    expect(answer).not.toHaveProperty("markup");
    const offer = answer.amadeus?.data.flightOffers[0] as unknown as {
      price: Record<string, unknown>;
      travelerPricings: Array<{ price: { total: string } }>;
    };
    expect(offer.price).toMatchObject({ total: "330.00", base: "230.00", grandTotal: "330.00" });
    expect(offer.price).not.toHaveProperty("margins");
    expect(offer.travelerPricings.map((pricing) => pricing.price.total)).toEqual(["198.00", "132.00"]);
    // The stored answer itself is never changed.
    expect((payload["price"] as Record<string, unknown>)["grandTotal"]).toBe("300.00");
    expect(toPricedOffer(stored, { ...context, now: new Date("2027-01-09T10:30:00Z") }).status).toBe(
      "expired",
    );
  });

  it("adds the net price, the markup and the verbatim Amadeus answer in console scope", () => {
    const answer = toPricedOffer(stored, { ...context, scope: "console" });

    expect(answer.netPrice).toEqual({ amount: "300.00", currency: "EUR" });
    expect(answer.markup).toEqual({
      amount: { amount: "30.00", currency: "EUR" },
      ruleId: "mkr_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
      ruleName: "Ten percent",
      serviceFee: { amount: "13.30", currency: "EUR" },
    });
    expect(answer.amadeus?.data.flightOffers[0]).toEqual(payload);
    expect(
      pricedOfferAmadeusOf(stored.reply, parts, { include: [], forceClass: true }, "console", 2).query,
    ).toEqual({ include: "", forceClass: true });
  });

  it("never gives customer scope an answered offer that is not one of the priced offers (its amounts are net)", () => {
    const stray = amadeusOffer({ id: "9" });
    const reply = readPricingReply({
      data: { type: "flight-offers-pricing", flightOffers: [stray, payload] },
    });

    const customer = pricedOfferAmadeusOf(reply, parts, { include: [], forceClass: false }, "customer", 2);
    const verbatim = pricedOfferAmadeusOf(reply, parts, { include: [], forceClass: false }, "console", 2);

    expect(customer.data.flightOffers.map((offer) => [offer.id, offer.price?.grandTotal])).toEqual([
      ["1", "330.00"],
    ]);
    expect(verbatim.data.flightOffers.map((offer) => offer.id)).toEqual(["9", "1"]);
  });

  it("refuses a stored answer without its snapshot", () => {
    expect(() => snapshotOf({ data: {} })).toThrow("no readable pricing snapshot");
    expect(() => snapshotOf({ [SNAPSHOT_KEY]: { ...snapshot, version: 2 } })).toThrow();
  });

  /** The fixture's snapshot as version 2 stores it: each offer named by its supplier offer reference. */
  const version2 = (): PricingSnapshotV2 => ({
    ...snapshot,
    version: 2,
    offers: snapshot.offers.map(({ amadeusOfferId, ...entry }) => ({
      ...entry,
      supplierOfferRef: amadeusOfferId,
    })),
    loads: {
      fareRules: {
        loadedAt: "2027-01-09T10:01:00.000Z",
        fareRules: { "1": {} },
        detailedFareRules: {},
        warnings: [],
      },
    },
  });

  it("reads version 1 and version 2 into one shape, keyed by the supplier offer reference [OBE-119 AC2]", () => {
    const first = snapshotOf(response);
    const second = snapshotOf({ ...response, [SNAPSHOT_KEY]: version2() });

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    // A version 1 snapshot is an Amadeus priced offer's: its Amadeus offer id is the reference.
    expect(first.offers).toEqual([
      {
        offerId: parts[0]?.offerId,
        supplierOfferRef: "1",
        net: "300.00",
        markup: "30.00",
        selling: "330.00",
        markupRuleId: "mkr_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
        markupRuleName: "Ten percent",
        markupLines: [],
      },
    ]);
    expect(second.offers).toEqual(first.offers);
    expect({ ...first, version: 2, loads: second.loads }).toEqual(second);
    expect(second.loads.fareRules?.fareRules).toEqual({ "1": {} });
    // The stored response is read, never rewritten.
    expect(response[SNAPSHOT_KEY].offers[0]).toEqual(snapshot.offers[0]);
    expect(response[SNAPSHOT_KEY].version).toBe(1);
  });

  it("refuses an unknown version, and a version 2 offer not named by its reference [OBE-119 AC2]", () => {
    for (const version of [0, 3, "1", "2", null, undefined]) {
      expect(() => snapshotOf({ [SNAPSHOT_KEY]: { ...version2(), version } }), String(version)).toThrow(
        "a stored priced offer has no readable pricing snapshot",
      );
      expect(() => snapshotOf({ [SNAPSHOT_KEY]: { ...snapshot, version } }), String(version)).toThrow(
        "a stored priced offer has no readable pricing snapshot",
      );
    }
    const [entry] = version2().offers;
    const withOffer = (offer: unknown): unknown => ({ [SNAPSHOT_KEY]: { ...version2(), offers: [offer] } });
    expect(() => snapshotOf(withOffer({ ...entry, supplierOfferRef: undefined }))).toThrow("no readable");
    expect(() => snapshotOf(withOffer({ ...entry, supplierOfferRef: 1 }))).toThrow("no readable");
    expect(() => snapshotOf(withOffer({ ...entry, offerId: undefined }))).toThrow("no readable");
    expect(() => snapshotOf(withOffer("1"))).toThrow("no readable");
    expect(() => snapshotOf({ [SNAPSHOT_KEY]: { ...snapshot, offers: [null] } })).toThrow("no readable");
    expect(snapshotOf(withOffer(entry)).offers).toEqual([entry]);
  });

  it("writes version 2, each offer named by its supplier offer reference, as this release writes it [OBE-119 AC2] [OBE-162 AC2]", () => {
    const { version: _version, ...members } = snapshotOf({ ...response, [SNAPSHOT_KEY]: version2() });
    const written = storedSnapshotOf({ ...members, loads: {} });

    expect(written).toEqual({ ...version2(), loads: {} });
    expect(written.offers[0]).not.toHaveProperty("amadeusOfferId");
    expect(written.offers[0]?.supplierOfferRef).toBe("1");
    expect(snapshotOf({ [SNAPSHOT_KEY]: written })).toEqual({ ...snapshotOf(response), version: 2 });
    // Whatever version it was read from, the snapshot is written in version 2, with the same entries.
    const read: PricingSnapshot = snapshotOf({ ...response, [SNAPSHOT_KEY]: version2() });
    expect(storedSnapshotOf(read).version).toBe(2);
    const first: PricingSnapshot = snapshotOf(response);
    expect(first.version).toBe(1);
    expect(storedSnapshotOf(first)).toEqual({ ...version2(), loads: {} });
  });

  it("answers a priced offer with a version 2 snapshot as one with version 1: no answer changes [OBE-119 AC3]", () => {
    const second: StoredPricedOffer = {
      ...stored,
      snapshot: snapshotOf({ ...response, [SNAPSHOT_KEY]: version2() }),
    };
    for (const scope of ["customer", "console"] as const) {
      expect(toPricedOffer(second, { ...context, scope }), scope).toEqual(
        toPricedOffer(stored, { ...context, scope }),
      );
    }
  });

  it("names the 3-D Secure and card fee offers by the priced offer's supplier offer reference [OBE-119 AC1]", () => {
    const withRequirements: StoredPricedOffer = {
      ...stored,
      reply: readPricingReply({
        ...response,
        data: {
          ...response.data,
          bookingRequirements: {
            threeDomainSecureRequirements: [
              { flightOfferIds: ["1", "9"], is3dsAuthenticationRequired: true },
            ],
          },
        },
        included: {
          "credit-card-fees": { "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "1" } },
        },
      }),
    };
    // The part's reference is "1" and its stored offer another id: the answer's "1" is matched by the reference.
    const answer = toPricedOffer(withRequirements, {
      ...context,
      parts: [{ ...(parts[0] as PricedOfferPart), offerId: "off_01JA4CA1Q8T1W4Z7C0F3J6M9P9" }],
    });

    expect(answer.bookingRequirements.threeDomainSecureRequirements).toEqual([
      { offerIds: ["off_01JA4CA1Q8T1W4Z7C0F3J6M9P9"], is3dsAuthenticationRequired: true },
    ]);
    expect(answer.creditCardFees).toEqual([
      {
        brand: "VISA",
        amount: { amount: "1.20", currency: "EUR" },
        offerId: "off_01JA4CA1Q8T1W4Z7C0F3J6M9P9",
      },
    ]);
  });
});

describe("the fare rules a source answers with the priced offer [OBE-164]", () => {
  // The response check of the tests below parses the OTA document the first time a test process asks for it: about
  // 0.8 s alone, several times that while every package's tests run at once on a 4-CPU runner (the first test took
  // 5801 ms, past Vitest's 5 s bound, in CI run 51669287311). Paid once here, with the budget of
  // test/helpers/openapi.ts that only stops a hang, and not inside the first test's bound.
  beforeAll(() => {
    responseChecker("ota");
  }, OPENAPI_SETUP_TIMEOUT_MS);

  const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");
  const PRICED_OFFER_ID = "prc_01JA4CB2E7G1J4L6N9Q2S5U8W7";
  const OFFER_ID = "off_01JA4CA1Q8T1W4Z7C0F3J6M9P7";
  const LOADED_AT = new Date("2027-01-09T10:00:00Z");

  /** The `data` of a recorded answer (a fresh copy for each call). */
  const recorded = (folder: string, scenario: string): Record<string, unknown> =>
    (
      JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
        body: { data: Record<string, unknown> };
      }
    ).body.data;

  /** The recorded Penalty answer's texts, as the PKFare adapter keeps them: its one text. */
  const TEXTS = keptPenaltyTexts(recorded("penalty", "success")["penalties"]);

  /** The copy of the recorded PrecisePricing answer with `texts`, through JSON as the `jsonb` column gives it back. */
  function storedAnswer(texts: readonly string[]): Record<string, unknown> {
    const copy = storedPricingAnswerOf(recorded("precise-pricing", "success"));
    if (copy === undefined) {
      throw new Error("the recorded answer cannot be copied");
    }
    return JSON.parse(JSON.stringify(withStoredPenalty(copy, texts))) as Record<string, unknown>;
  }

  /** The reply the PKFare reader reads from that copy, and its confirmed offer as a part (no markup). */
  function pricedOf(texts: readonly string[]) {
    const answer = storedAnswer(texts);
    const reply = readPkfarePricingReply(answer);
    const payload = reply.flightOffers[0];
    const offer = readPkfareOffer(payload);
    if (offer === undefined) {
      throw new Error("the recorded solution cannot be read");
    }
    const part: PricedOfferPart = {
      offerId: OFFER_ID,
      supplierOfferRef: offer.supplierOfferRef,
      payload,
      parsed: offer,
      markup: "0.00",
    };
    return { answer, reply, part };
  }

  /** The fare-rule source of such a reply, as the service and `toPricedOffer` build it. */
  function sourceOf(texts: readonly string[] | undefined): FareRulesSource {
    const { part } = pricedOf([]);
    return {
      offers: [{ offerId: OFFER_ID, fareRules: undefined, parsed: part.parsed }],
      detailedFareRules: undefined,
      loadedAt: LOADED_AT,
      warnings: [],
      fareRuleTexts: texts,
    };
  }

  const UNKNOWN = {
    refundable: null,
    changeable: null,
    refundPenalty: null,
    changePenalty: null,
    source: "unknown",
  };

  it("[OBE-164 AC1] answers the recorded text as one fare component, the summary unknown, no category, raw empty, in the document's shape", () => {
    const { reply } = pricedOf(TEXTS);
    expect(reply.fareRuleTexts).toEqual(["Be subjected to airline rules.;"]);

    const set = fareRuleSetOf(PRICED_OFFER_ID, "USD", sourceOf(reply.fareRuleTexts));

    expect(set).toEqual({
      pricedOfferId: PRICED_OFFER_ID,
      currency: "USD",
      available: true,
      summary: UNKNOWN,
      categories: [],
      fareComponents: [
        {
          key: "1",
          fareBasis: null,
          name: null,
          segmentId: null,
          category: null,
          notes: [{ descriptionType: null, text: "Be subjected to airline rules.;" }],
        },
      ],
      raw: { fareRules: [], detailedFareRules: {} },
      loadedAt: "2027-01-09T10:00:00.000Z",
      warnings: [],
    });
    expect(hasFareRules(sourceOf(reply.fareRuleTexts))).toBe(true);
    // The OTA document's answer of flights.getFareRules holds it; a broken set is seen.
    const checker = responseChecker("ota");
    expect(checker.check("getPricedOfferFareRules", { status: 200, body: set })).toEqual([]);
    expect(
      checker.check("getPricedOfferFareRules", {
        status: 200,
        body: { ...set, fareComponents: [{ key: 1, notes: [{ text: 1 }] }] },
      }),
    ).not.toEqual([]);
  });

  it("[OBE-164] keeps several texts in their order, each its own fare component (derived)", () => {
    const texts = ["Refund: subject to the airline's rules.", "Change: permitted with a charge."];
    const set = fareRuleSetOf(PRICED_OFFER_ID, "USD", sourceOf(texts));
    expect(set.fareComponents.map((component) => [component.key, component.notes])).toEqual([
      ["1", [{ descriptionType: null, text: texts[0] }]],
      ["2", [{ descriptionType: null, text: texts[1] }]],
    ]);
  });

  it("[OBE-164] never reads a text's wording into a condition: the summary stays unknown (derived)", () => {
    // Derived here: a text that the detailed fare notes of an Amadeus answer would read as not refundable and not
    // changeable (`notesVerdict`).
    const text = "TICKET IS NON-REFUNDABLE. CHANGES NOT PERMITTED.";
    expect(fareRuleSummaryOf(sourceOf([text]), "USD")).toEqual(UNKNOWN);
    expect(fareRuleSetOf(PRICED_OFFER_ID, "USD", sourceOf([text])).summary).toEqual(UNKNOWN);
    // The same words as an Amadeus detailed fare note are read, as before.
    expect(
      fareRuleSummaryOf(
        {
          ...sourceOf(undefined),
          detailedFareRules: { "1": { fareNotes: { descriptions: [{ text }] } } },
        },
        "USD",
      ),
    ).toMatchObject({ refundable: false, changeable: false, source: "detailed_fare_rules" });
  });

  it("[OBE-164] answers a reply without texts with no fare rules: available false, the summary unknown", () => {
    const { reply } = pricedOf([]);
    expect(reply.fareRuleTexts).toEqual([]);
    const source = sourceOf(reply.fareRuleTexts);

    expect(hasFareRules(source)).toBe(false);
    const set = fareRuleSetOf(PRICED_OFFER_ID, "USD", source);
    expect(set).toMatchObject({
      available: false,
      summary: UNKNOWN,
      categories: [],
      fareComponents: [],
      raw: { fareRules: [], detailedFareRules: {} },
      warnings: [],
    });
    expect(responseChecker("ota").check("getPricedOfferFareRules", { status: 200, body: set })).toEqual([]);
  });

  describe("in the priced offer's answer", () => {
    /** The stored priced offer of the copy with `texts`, asked with or without fare rules. */
    function stored(
      texts: readonly string[],
      fareRules: boolean,
    ): {
      stored: StoredPricedOffer;
      part: PricedOfferPart;
    } {
      const { answer, reply, part } = pricedOf(texts);
      const snapshot: PricingSnapshotV2 = {
        version: 2,
        searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4G",
        customerId: null,
        channel: "storefront",
        include: [],
        fareRules,
        forceClass: false,
        minorUnits: 2,
        resultsTotal: "65.42",
        offers: [
          {
            offerId: OFFER_ID,
            supplierOfferRef: part.supplierOfferRef,
            net: "65.42",
            markup: "0.00",
            selling: "65.42",
            markupRuleId: null,
            markupRuleName: null,
            markupLines: [],
          },
        ],
        feeLines: [],
        optionIds: {},
        loads: {},
      };
      return {
        part,
        stored: {
          id: PRICED_OFFER_ID,
          searchId: snapshot.searchId,
          offerIds: [OFFER_ID],
          currency: "USD",
          netTotal: "65.42",
          markupAmount: "0.00",
          feeAmount: "0.00",
          sellingTotal: "65.42",
          markupRuleId: null,
          lastTicketingDate: null,
          expiresAt: new Date("2027-01-09T10:30:00Z"),
          createdAt: LOADED_AT,
          snapshot: snapshotOf({ ...answer, [SNAPSHOT_KEY]: snapshot }),
          reply,
        },
      };
    }

    const contextOf = (part: PricedOfferPart, scope: "customer" | "console") => ({
      scope,
      velexisSource: true,
      now: new Date("2027-01-09T10:05:00Z"),
      parts: [part],
      offers: [],
      dictionaries: { locations: {}, carriers: {}, aircraft: {}, currencies: {} },
    });

    it("[OBE-164 AC1] embeds the set when fare rules were asked, in both scopes, with conditions unknown as before", () => {
      for (const scope of ["customer", "console"] as const) {
        const { stored: priced, part } = stored(TEXTS, true);

        const answer = toPricedOffer(priced, contextOf(part, scope));

        expect(answer.conditions, scope).toEqual(UNKNOWN);
        expect(answer.fareRules, scope).toEqual(
          fareRuleSetOf(PRICED_OFFER_ID, "USD", {
            ...sourceOf(TEXTS),
            offers: [{ offerId: OFFER_ID, fareRules: undefined, parsed: part.parsed }],
          }),
        );
        expect(answer.fareRules?.fareComponents[0]?.notes).toEqual([
          { descriptionType: null, text: "Be subjected to airline rules.;" },
        ]);
        expect(answer).not.toHaveProperty("amadeus");
        expect(JSON.stringify(answer).toLowerCase()).not.toContain("pkfare");
      }
    });

    it("[OBE-164] embeds none when fare rules were not asked, or when the stored answer holds no text; conditions unknown", () => {
      for (const [texts, fareRules] of [
        [TEXTS, false],
        [[], true],
      ] as const) {
        const { stored: priced, part } = stored(texts, fareRules);
        const answer = toPricedOffer(priced, contextOf(part, "customer"));
        expect(answer.fareRules, JSON.stringify([texts, fareRules])).toBeNull();
        expect(answer.conditions).toEqual(UNKNOWN);
      }
    });
  });
});
