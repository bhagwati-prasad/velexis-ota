// Unit tests of the pure parts of checkout.setAncillaries (OBE-037; ancillaries.service.ts): the selections resolved
// against a catalogue, the Flight Offers Price request with the extras, the extras' nets from Amadeus's
// `price.additionalServices` or the catalogue, their rows and selling prices with the `ancillary_service` fees, the
// checkout total, and the API errors of a failed re-pricing. The flights' net of a confirmed offer with extras
// (priced-offers.service.ts `flightNetOf`) is tested here too, as the re-pricing reads it. 2026-11-29 (OBE-119): the
// stored and the fresh answers are read by the priced-offer reader of the priced offer's supplier, and the confirmed
// offers the request and its reading take are named by their supplier offer reference; the look-up of
// src/supply/readers is spied here, its made-up supplier `other` answered with the Amadeus readers, so the tests show
// which supplier each read asked for.
// 2026-12-01 (OBE-130): the Flight Offers Price request with the extras and the errors of a failed re-pricing moved
// with `buildServicesRequest`, `selectionOfPointer` and `servicesErrorOf` into the Amadeus adapter, and their tests to
// its services-request.test.ts, unchanged; the FIX-W22 tests below still build the request with it. The service prices
// the extras through the engine (ruling T: its constructor takes the engine, not the client), and the tests of "the
// extras step through the engine" run it on the Amadeus adapter with a stub client and on the fake adapter, whose
// priced-offer reader the look-up answers for its own supplier.
// 2026-12-10 (OBE-141): `extraNets`, `extrasMissingFrom`, `flightNetOf` and `additionalServiceAmounts` read the
// confirmed offer's extras through a priced-offer reader (`extraChargesOf`, `carriesExtra`), which their cases here pass:
// the Amadeus reader, with the assertions unchanged, and a reader without the two members.
import type { components } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../test/builders/bookings";
import { priceOffer } from "../pricing/pricing-engine";
import type { FeeLine, FeeRule, PricingInput } from "../pricing/pricing.types";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import { extraOptionOf, SNAPSHOT_KEY } from "../shopping/priced-offers.mapper";
import type { PricedOfferRow } from "../shopping/priced-offers.repository";
import {
  additionalServiceAmounts,
  flightNetOf,
  type CheckoutPricedOffer,
} from "../shopping/priced-offers.service";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import { AMADEUS_PRICED_OFFER_READER } from "../supply/adapters/amadeus/priced-offer-reader";
import { buildServicesRequest } from "../supply/adapters/amadeus/services-request";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../supply/engine";
import type { StoredPricedOfferReader, SupplierCapabilities } from "../supply/interface";
import type * as Readers from "../supply/readers";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import { FakeAdapter, fakeOffer } from "../../test/supply/fake-adapter";
import {
  AncillariesService,
  ancillaryRows,
  checkoutTotalOf,
  extraNets,
  extrasMissingFrom,
  planExtras,
  pricingExtrasOf,
  storedExtrasOf,
  storedOffersOf,
  travelersOf,
  type PlannedExtra,
} from "./ancillaries.service";
import type { CheckoutAncillaryRow } from "./checkout.repository";

/** The look-up's record: the supplier of every priced-offer reader asked for, in order (OBE-119). */
const lookUp = vi.hoisted(() => ({ asked: [] as string[], fakes: new Map<string, unknown>() }));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  // `other`, a supplier without readers, is read with the Amadeus readers; every other supplier as the look-up reads it.
  const as = (supplier: string): string => (supplier === "other" ? actual.AMADEUS_SUPPLIER : supplier);
  return {
    ...actual,
    pricedOfferReaderOf: (supplier: string) => {
      lookUp.asked.push(supplier);
      // A fake source of a test (OBE-130) is read by its own priced-offer reader.
      const fake = lookUp.fakes.get(supplier) as StoredPricedOfferReader | undefined;
      return fake ?? actual.pricedOfferReaderOf(as(supplier));
    },
  };
});

type Schemas = components["schemas"];
type AncillaryCatalogue = Schemas["AncillaryCatalogue"];
type AncillaryOption = Schemas["AncillaryOption"];
type AncillarySelection = Schemas["AncillarySelection"];

const OFFER = "off_01JA4CC3B6E9H2L5N8R1U4X7A0";

/** A catalogue option of offer "2" for traveller "1" on segments "3" and "4" (overrides win). */
function option(overrides: Partial<AncillaryOption> & Pick<AncillaryOption, "id" | "type">): AncillaryOption {
  const segmentIds = overrides.segmentIds ?? ["3", "4"];
  return {
    name: overrides.type === "OTHER_SERVICES" ? "PRIORITY_BOARDING" : "CHECKED_BAG",
    label: `${overrides.type} option`,
    descriptions: [],
    offerId: OFFER,
    travelerIds: ["1"],
    segmentIds,
    bookableByTraveler: true,
    bookableByItinerary: true,
    quantity: null,
    weight: null,
    weightUnit: null,
    serviceName: null,
    requiresSeatNumber: overrides.type === "SEATS",
    price: null,
    netPrice: null,
    ...overrides,
    amadeus: {
      flightOfferId: "2",
      includedKey: overrides.type === "SEATS" ? null : "1",
      segmentIds,
      additionalServices: {},
      raw: null,
      ...overrides.amadeus,
    },
  };
}

const eur = (amount: string) => ({ amount, currency: "EUR" });

const BAG = option({
  id: "anc_01JA4CC3B6E9H2L5N8R1U4X7A1",
  type: "CHECKED_BAGS",
  quantity: 1,
  weight: 23,
  weightUnit: "KG",
  price: eur("30.00"),
  netPrice: eur("30.00"),
});
const TWO_BAGS = option({
  id: "anc_01JA4CC3B6E9H2L5N8R1U4X7A2",
  type: "CHECKED_BAGS",
  quantity: 2,
  weight: 23,
  weightUnit: "KG",
  price: eur("65.00"),
  netPrice: eur("65.00"),
  amadeus: { flightOfferId: "2", includedKey: "2", segmentIds: ["3", "4"], additionalServices: {} },
});
const PRIORITY = option({
  id: "anc_01JA4CC3B6E9H2L5N8R1U4X7A3",
  type: "OTHER_SERVICES",
  serviceName: "PRIORITY_BOARDING",
  price: eur("9.00"),
  netPrice: eur("9.00"),
  bookableByItinerary: false,
});
const FAST_TRACK = option({
  id: "anc_01JA4CC3B6E9H2L5N8R1U4X7A4",
  type: "OTHER_SERVICES",
  name: "FAST_TRACK",
  serviceName: "FAST_TRACK",
  segmentIds: ["3"],
  price: eur("12.00"),
  netPrice: eur("12.00"),
});
const SEAT = option({ id: "anc_01JA4CC3B6E9H2L5N8R1U4X7A5", type: "SEATS", name: "SEAT", segmentIds: ["4"] });

const CATALOGUE: AncillaryCatalogue = {
  pricedOfferId: "prc_01JA4CC3B6E9H2L5N8R1U4X7A0",
  currency: "EUR",
  travelers: [{ travelerId: "1", travelerType: "ADULT" }],
  segments: [
    {
      segmentId: "3",
      offerId: OFFER,
      itineraryIndex: 0,
      originCode: "MAD",
      destinationCode: "ORY",
      flightNumber: "IB3436",
      departureAt: "2027-01-15T07:15:00",
    },
  ],
  checkedBags: [BAG, TWO_BAGS],
  cabinBags: [],
  otherServices: [PRIORITY, FAST_TRACK],
  seats: [SEAT],
  seatsSupported: true,
  loadedAt: "2026-10-20T08:00:00.000Z",
  expiresAt: "2026-10-20T08:30:00.000Z",
  warnings: [],
};

/** The error `run` throws. */
function thrown(run: () => unknown): AppError {
  try {
    run();
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
  throw new Error("nothing was thrown");
}

const plan = (selections: AncillarySelection[]): PlannedExtra[] => planExtras(selections, CATALOGUE);

/** The engine over the adapters given by supplier, with no hook bound (OBE-130). */
function engineOf(adapters: Readonly<Record<string, unknown>>): SupplyEngine {
  return new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the extras read no sources")),
      adapter: (supplier: string) => {
        const adapter = adapters[supplier];
        if (adapter === undefined) {
          throw new UnknownSupplierError(supplier);
        }
        return adapter as RegisteredAdapter;
      },
    },
    NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn() } as never,
  );
}

describe("planExtras", () => {
  it("resolves an option id with the option's segments, quantity, weight and catalogue price", () => {
    expect(plan([{ optionId: BAG.id, travelerId: "1" }])).toEqual([
      expect.objectContaining({
        index: 0,
        ref: "selection:0",
        option: BAG,
        type: "CHECKED_BAGS",
        offerId: OFFER,
        amadeusOfferId: "2",
        travelerId: "1",
        segmentIds: ["3", "4"],
        quantity: 1,
        weight: 23,
        weightUnit: "KG",
        serviceName: null,
        seatNumber: null,
        cataloguePrice: "30.00",
      }),
    ]);
  });

  it("finds the option of an explicit selection by type, quantity and service, on part of an itinerary", () => {
    const extras = plan([
      { type: "CHECKED_BAGS", travelerId: "1", quantity: 2, segmentIds: ["3"] },
      { type: "OTHER_SERVICES", serviceName: "FAST_TRACK", travelerId: "1" },
      { type: "SEATS", travelerId: "1", seatNumber: "12C" },
    ]);
    expect(extras.map((extra) => [extra.option.id, extra.segmentIds, extra.quantity])).toEqual([
      [TWO_BAGS.id, ["3"], 2],
      [FAST_TRACK.id, ["3"], 1],
      [SEAT.id, ["4"], 1],
    ]);
    expect(extras[2]).toMatchObject({ seatNumber: "12C", cataloguePrice: null });
  });

  it("answers 422 ANCILLARY_NOT_AVAILABLE with the selection's index and the reason", () => {
    const cases: Array<[AncillarySelection, string]> = [
      [{ optionId: "anc_01JA4CC3B6E9H2L5N8R1U4X7ZZ", travelerId: "1" }, "unknown_option"],
      [{ optionId: BAG.id, type: "CABIN_BAGS", travelerId: "1" }, "unknown_option"],
      [{ optionId: BAG.id, travelerId: "2" }, "not_bookable_for_traveler"],
      [{ optionId: BAG.id, travelerId: "1", segmentIds: ["9"] }, "not_bookable_for_segment"],
      // PRIORITY_BOARDING is sold for both flights at once only.
      [{ optionId: PRIORITY.id, travelerId: "1", segmentIds: ["3"] }, "not_bookable_for_segment"],
      [{ optionId: BAG.id, travelerId: "1", quantity: 2 }, "quantity_exceeded"],
      [{ type: "CHECKED_BAGS", travelerId: "1", quantity: 3 }, "quantity_exceeded"],
      [{ type: "CHECKED_BAGS", travelerId: "1", weight: 32 }, "unknown_option"],
      [{ type: "OTHER_SERVICES", serviceName: "AIRPORT_CHECKIN", travelerId: "1" }, "unknown_option"],
      [{ type: "CABIN_BAGS", travelerId: "1" }, "unknown_option"],
    ];
    for (const [selection, reason] of cases) {
      const error = thrown(() => plan([{ optionId: BAG.id, travelerId: "1" }, selection]));
      expect([reason, error.code, error.status]).toEqual([reason, "ANCILLARY_NOT_AVAILABLE", 422]);
      expect(error.details).toEqual({ selectionIndex: 1, reason });
    }
  });

  it("answers 400 for a selection without a kind or a field of another kind, and for two of a slot", () => {
    const cases: Array<[AncillarySelection[], string, string]> = [
      [[{ travelerId: "1" }], "/selections/0/type", "required"],
      [[{ type: "OTHER_SERVICES", travelerId: "1" }], "/selections/0/serviceName", "required"],
      [[{ optionId: SEAT.id, travelerId: "1" }], "/selections/0/seatNumber", "required"],
      [[{ optionId: BAG.id, travelerId: "1", seatNumber: "12C" }], "/selections/0/seatNumber", "not_allowed"],
      [[{ optionId: PRIORITY.id, travelerId: "1", weight: 23 }], "/selections/0/weight", "not_allowed"],
      [
        [
          { optionId: BAG.id, travelerId: "1" },
          { optionId: TWO_BAGS.id, travelerId: "1", segmentIds: ["4"] },
        ],
        "/selections/1",
        "duplicate",
      ],
    ];
    for (const [selections, path, code] of cases) {
      const error = thrown(() => plan(selections));
      expect([path, error.code]).toEqual([path, "VALIDATION_FAILED"]);
      expect(error.fieldErrors).toEqual([expect.objectContaining({ path, code })]);
    }
    // Two services on one flight, and bags on different flights, are two slots.
    expect(
      plan([
        { optionId: BAG.id, travelerId: "1", segmentIds: ["3"] },
        { optionId: TWO_BAGS.id, travelerId: "1", segmentIds: ["4"] },
        { optionId: PRIORITY.id, travelerId: "1" },
        { optionId: FAST_TRACK.id, travelerId: "1" },
      ]),
    ).toHaveLength(4);
  });
});

/** The stored (base) Amadeus offer "2": one adult on segments 3 and 4, a seat marker left on segment 4. */
function storedOffer(): { supplierOfferRef: string; payload: Record<string, unknown> } {
  return {
    supplierOfferRef: "2",
    payload: {
      type: "flight-offer",
      id: "2",
      source: "GDS",
      itineraries: [
        {
          duration: "PT5H",
          segments: [
            {
              id: "3",
              departure: { iataCode: "MAD", at: "2027-01-15T07:15:00" },
              arrival: { iataCode: "ORY", at: "2027-01-15T09:20:00" },
              carrierCode: "IB",
              number: "3436",
              duration: "PT2H5M",
              numberOfStops: 0,
            },
            {
              id: "4",
              departure: { iataCode: "ORY", at: "2027-01-15T10:30:00" },
              arrival: { iataCode: "LHR", at: "2027-01-15T11:00:00" },
              carrierCode: "IB",
              number: "7701",
              duration: "PT1H30M",
              numberOfStops: 0,
            },
          ],
        },
      ],
      price: { currency: "EUR", total: "98.47", base: "56.00", grandTotal: "98.47" },
      travelerPricings: [
        {
          travelerId: "1",
          travelerType: "ADULT",
          fareOption: "STANDARD",
          price: { currency: "EUR", total: "98.47", base: "56.00" },
          fareDetailsBySegment: [
            { segmentId: "3", cabin: "ECONOMY", class: "A" },
            { segmentId: "4", cabin: "ECONOMY", class: "A", additionalServices: { chargeableSeat: {} } },
          ],
        },
      ],
    },
  };
}

describe("a selection by the id of an ExtraOption (OBE-185)", () => {
  // The neutral list of the same catalogue, as flights.getAncillaries answers it (for a Velexis source alone).
  const extras = [
    ...CATALOGUE.checkedBags,
    ...CATALOGUE.cabinBags,
    ...CATALOGUE.otherServices,
    ...CATALOGUE.seats,
  ].map(extraOptionOf);

  it("[OBE-185 AC2] plans the same extra as a selection by the option of today's lists", () => {
    const selections = (ids: readonly string[]): AncillarySelection[] =>
      ids.map((optionId) =>
        optionId === SEAT.id
          ? { optionId, travelerId: "1", seatNumber: "12C" }
          : { optionId, travelerId: "1" },
      );
    const byList = plan(selections([BAG.id, PRIORITY.id, SEAT.id]));
    const byExtras = plan(
      selections(
        extras.filter((extra) => [BAG.id, PRIORITY.id, SEAT.id].includes(extra.id)).map((extra) => extra.id),
      ),
    );

    expect(extras.map((extra) => [extra.id, extra.kind])).toEqual([
      [BAG.id, "bag"],
      [TWO_BAGS.id, "bag"],
      [PRIORITY.id, "other"],
      [FAST_TRACK.id, "other"],
      [SEAT.id, "seat"],
    ]);
    expect(byExtras).toEqual(byList);
    expect(byExtras.map((extra) => [extra.option.id, extra.amadeusOfferId, extra.cataloguePrice])).toEqual([
      [BAG.id, "2", "30.00"],
      [PRIORITY.id, "2", "9.00"],
      [SEAT.id, "2", null],
    ]);
  });

  it("[OBE-185 AC2] keeps what a selection needs: a seat number, and no more pieces than the option's maxQuantity", () => {
    const seat = extras.find((extra) => extra.kind === "seat");
    const twoBags = extras.find((extra) => extra.id === TWO_BAGS.id);

    expect(seat).toMatchObject({ requiresSeatNumber: true, maxQuantity: 1 });
    expect(thrown(() => plan([{ optionId: SEAT.id, travelerId: "1" }])).code).toBe("VALIDATION_FAILED");
    expect(twoBags).toMatchObject({ bagType: "checked", maxQuantity: 2 });
    expect(plan([{ optionId: TWO_BAGS.id, travelerId: "1", quantity: 2 }])[0]?.quantity).toBe(2);
    expect(
      thrown(() => plan([{ optionId: TWO_BAGS.id, travelerId: "1", quantity: 3 }])).details,
    ).toMatchObject({
      reason: "quantity_exceeded",
    });
  });
});

describe("travelersOf", () => {
  it("sends what was entered: the name when complete, the date of birth and the gender", () => {
    const travelers = [
      {
        travelerId: "1",
        name: { firstName: "TESTA", lastName: "SAMPLE" },
        dateOfBirth: "1988-04-12",
        gender: "FEMALE",
      },
      { travelerId: "2", name: { firstName: "TESTB" }, dateOfBirth: null, gender: null },
      { travelerId: "3", name: null, dateOfBirth: "2019-02-01", gender: null },
    ] as unknown as Parameters<typeof travelersOf>[0];
    expect(travelersOf(travelers)).toEqual([
      {
        id: "1",
        name: { firstName: "TESTA", lastName: "SAMPLE" },
        dateOfBirth: "1988-04-12",
        gender: "FEMALE",
      },
      { id: "3", dateOfBirth: "2019-02-01" },
    ]);
  });
});

/** A confirmed offer "2" whose `grandTotal` holds `services` on top of the 98.47 of the flights. */
function confirmedWith(services: Array<{ type: string; amount: string }>, grandTotal: string) {
  const payload = {
    ...storedOffer().payload,
    price: { currency: "EUR", total: "98.47", base: "56.00", grandTotal, additionalServices: services },
  };
  return { supplierOfferRef: "2", payload };
}

/**
 * The reader the helpers below read a confirmed offer's extras with (OBE-141): the Amadeus priced-offer reader, which
 * the look-up answers for the priced offer's supplier in the service.
 */
const READER = AMADEUS_PRICED_OFFER_READER;

describe("extraNets", () => {
  const extras = plan([
    { optionId: BAG.id, travelerId: "1", segmentIds: ["3"] },
    { optionId: TWO_BAGS.id, travelerId: "1", segmentIds: ["4"] },
    { optionId: PRIORITY.id, travelerId: "1" },
    { optionId: SEAT.id, travelerId: "1", seatNumber: "12C" },
  ]);

  it("takes the catalogue prices where Amadeus states no amount (a seat has none: 0)", () => {
    expect(extraNets(extras, [confirmedWith([], "98.47")], 2, READER)).toEqual([
      "30.00",
      "65.00",
      "9.00",
      "0.00",
    ]);
  });

  it("shares Amadeus's amount of a kind over its extras by their catalogue prices, to the cent", () => {
    const confirmed = confirmedWith(
      [
        { type: "CHECKED_BAGS", amount: "100.00" },
        { type: "SEATS", amount: "15.00" },
      ],
      "213.47",
    );
    const nets = extraNets(extras, [confirmed], 2, READER);
    expect(nets).toEqual(["31.58", "68.42", "9.00", "15.00"]);
    expect(Number(nets[0]) * 100 + Number(nets[1]) * 100).toBe(10_000);
  });

  it("answers 502 when Amadeus charges a kind no extra of the offer has", () => {
    const [bag] = extras;
    const confirmed = confirmedWith([{ type: "MEALS", amount: "7.00" }], "105.47");
    const error = thrown(() => extraNets(bag === undefined ? [] : [bag], [confirmed], 2, READER));
    expect([error.code, error.status]).toEqual(["SUPPLIER_ERROR", 502]);
    // A kind it states at zero is no charge.
    expect(
      extraNets(
        bag === undefined ? [] : [bag],
        [confirmedWith([{ type: "MEALS", amount: "0.00" }], "98.47")],
        2,
        READER,
      ),
    ).toEqual(["30.00"]);
  });

  it("[OBE-141] takes the catalogue prices with a reader that reads no charges", () => {
    const confirmed = confirmedWith([{ type: "CHECKED_BAGS", amount: "100.00" }], "198.47");
    expect(extraNets(extras, [confirmed], 2, {})).toEqual(["30.00", "65.00", "9.00", "0.00"]);
  });
});

describe("flightNetOf and additionalServiceAmounts", () => {
  it("reads the flights' net as grandTotal minus the extras, summed by kind", () => {
    const confirmed = confirmedWith(
      [
        { type: "CHECKED_BAGS", amount: "30.00" },
        { type: "CHECKED_BAGS", amount: "65.00" },
        { type: "OTHER_SERVICES", amount: "9.00" },
      ],
      "202.47",
    );
    const parsed = parseOffer(confirmed.payload);
    if (parsed === undefined) {
      throw new Error("the test offer cannot be parsed");
    }
    expect(
      Object.fromEntries(
        [...additionalServiceAmounts(confirmed.payload, READER)].map(([k, v]) => [k, v.toFixed(2)]),
      ),
    ).toEqual({ CHECKED_BAGS: "95.00", OTHER_SERVICES: "9.00" });
    expect(flightNetOf({ payload: confirmed.payload, parsed }, 2, READER)).toBe("98.47");
    // An answer whose extras exceed its grandTotal cannot be priced.
    expect(
      flightNetOf(
        {
          payload: confirmed.payload,
          parsed: { ...parsed, price: { ...parsed.price, grandTotal: "50.00" } },
        },
        2,
        READER,
      ),
    ).toBeUndefined();
    // [OBE-141] A reader that reads no charges gives none: the flights' net is the whole grandTotal.
    expect(additionalServiceAmounts(confirmed.payload, {}).size).toBe(0);
    expect(flightNetOf({ payload: confirmed.payload, parsed }, 2, {})).toBe("202.47");
  });

  it("[OBE-141] leaves out an entry without a type or a plain decimal amount, as the Amadeus reader reads them", () => {
    const { payload } = confirmedWith(
      [
        { type: "CHECKED_BAGS", amount: "30.00" },
        { type: "CHECKED_BAGS", amount: "-5.00" },
        { type: "CHECKED_BAGS", amount: "1e2" },
        { type: "SEATS", amount: "" },
        { amount: "7.00" } as never,
        { type: "OTHER_SERVICES", amount: 9 } as never,
        { type: "OTHER_SERVICES", amount: "12" },
      ],
      "140.47",
    );
    expect(READER.extraChargesOf?.(payload)).toEqual([
      { type: "CHECKED_BAGS", amount: "30.00" },
      { type: "OTHER_SERVICES", amount: "12" },
    ]);
    expect(
      Object.fromEntries([...additionalServiceAmounts(payload, READER)].map(([k, v]) => [k, v.toFixed(2)])),
    ).toEqual({ CHECKED_BAGS: "30.00", OTHER_SERVICES: "12.00" });
  });
});

const INPUT: PricingInput = {
  at: new Date("2026-10-20T08:00:00Z"),
  currency: "EUR",
  minorUnits: 2,
  netTotal: "98.47",
  origin: "MAD",
  destination: "ORY",
  originCountry: "ES",
  destinationCountry: "FR",
  validatingCarriers: ["IB"],
  marketingCarriers: ["IB"],
  cabins: ["ECONOMY"],
  travelers: { ADULT: 1 },
  segmentCount: 2,
  tripType: "one_way",
  source: "GDS",
  channel: "storefront",
};

const FEE_RULE: FeeRule = {
  id: "fee_01JA4CC3B6E9H2L5N8R1U4X7A0",
  name: "Extras",
  label: "Extras service fee",
  feeType: "ancillary_service",
  scope: {},
  calculation: "percentage_plus_fixed",
  percentage: "10",
  fixedAmount: "1.00",
  fixedCurrency: "EUR",
  appliesPer: "segment",
  minAmount: null,
  maxAmount: null,
  refundable: false,
  priority: 100,
  isActive: true,
  activeFrom: null,
  activeUntil: null,
};

describe("ancillaryRows and checkoutTotalOf", () => {
  it("sells each extra at its net plus its ancillary_service fee lines, and total = offer + ancillaries + fees [OBE-037 AC1]", () => {
    const extras = plan([
      { optionId: BAG.id, travelerId: "1" },
      { optionId: FAST_TRACK.id, travelerId: "1" },
    ]);
    const nets = ["30.00", "12.00"];
    // The engine's step `pricing` with the extras: 10 % of each net plus 1.00 per segment it covers.
    const fees = priceOffer(INPUT, [], [FEE_RULE], {
      kind: "pricing",
      extras: extras.map((extra, position) => ({
        ref: extra.ref,
        amount: nets[position] ?? "0",
        travelers: 1,
        segments: extra.segmentIds.length,
      })),
    });
    const feeLines: FeeLine[] = fees.feeLines.filter((line) => line.extraRef !== null);
    expect(feeLines.map((line) => [line.extraRef, line.amount])).toEqual([
      ["selection:0", "5.00"],
      ["selection:1", "2.20"],
    ]);
    let next = 0;

    const { rows, total } = ancillaryRows({
      checkoutId: "chk_01JA4CC3B6E9H2L5N8R1U4X7A0",
      currency: "EUR",
      minorUnits: 2,
      extras,
      nets,
      feeLines,
      travelerRowIds: new Map([["1", "ctr_01JA4CC3B6E9H2L5N8R1U4X7A0"]]),
      now: new Date("2026-10-20T08:00:00Z"),
      newId: () => `can_01JA4CC3B6E9H2L5N8R1U4X7A${String((next += 1))}`,
    });

    expect(total).toBe("49.20");
    expect(rows).toEqual([
      expect.objectContaining({
        id: "can_01JA4CC3B6E9H2L5N8R1U4X7A1",
        checkout_traveler_id: "ctr_01JA4CC3B6E9H2L5N8R1U4X7A0",
        segment_id: "3",
        type: "CHECKED_BAGS",
        service_code: "1",
        quantity: 1,
        weight: 23,
        weight_unit: "KG",
        seat_number: null,
        currency: "EUR",
        net_amount: "30.00",
        price_amount: "35.00",
        created_at: new Date("2026-10-20T08:00:00.000Z"),
      }),
      expect.objectContaining({
        segment_id: "3",
        type: "OTHER_SERVICES",
        service_code: "FAST_TRACK",
        net_amount: "12.00",
        price_amount: "14.20",
        created_at: new Date("2026-10-20T08:00:00.001Z"),
      }),
    ]);
    expect(JSON.parse(String(rows[0]?.details))).toMatchObject({
      optionId: BAG.id,
      label: BAG.label,
      travelerId: "1",
      segmentIds: ["3", "4"],
      offerId: OFFER,
      feeLines: [expect.objectContaining({ extraRef: "selection:0", amount: "5.00" })],
    });
    // The checkout's total: the flights, the extras and the card fee (none yet).
    expect(checkoutTotalOf("98.47", total, "0.00", 2)).toBe("147.67");
    expect(checkoutTotalOf("98.47", total, "3.10", 2)).toBe("150.77");
  });
});

describe("the extras of a checkout at checkout.complete's re-pricing (FIX-W22)", () => {
  const extras = plan([
    { optionId: BAG.id, travelerId: "1" },
    { optionId: FAST_TRACK.id, travelerId: "1" },
    { optionId: SEAT.id, travelerId: "1", seatNumber: "12C" },
  ]);
  const nets = ["30.00", "12.00", "8.00"];

  /** The rows `ancillaryRows` writes for `extras`, as CheckoutRepository reads them back. */
  function storedRows(): CheckoutAncillaryRow[] {
    let next = 0;
    const { rows } = ancillaryRows({
      checkoutId: "chk_01JA4CC3B6E9H2L5N8R1U4X7A0",
      currency: "EUR",
      minorUnits: 2,
      extras,
      nets,
      feeLines: [],
      travelerRowIds: new Map([["1", "ctr_01JA4CC3B6E9H2L5N8R1U4X7A0"]]),
      now: new Date("2026-10-20T08:00:00Z"),
      newId: () => `can_01JA4CC3B6E9H2L5N8R1U4X7A${String((next += 1))}`,
    });
    return rows.map((row) => ({
      id: String(row.id),
      checkoutTravelerId: row.checkout_traveler_id ?? null,
      segmentId: row.segment_id ?? null,
      type: String(row.type),
      serviceCode: row.service_code ?? null,
      quantity: Number(row.quantity),
      weight: row.weight ?? null,
      weightUnit: row.weight_unit ?? null,
      seatNumber: row.seat_number ?? null,
      currency: "EUR",
      priceAmount: String(row.price_amount),
      netAmount: String(row.net_amount),
      details: JSON.parse(String(row.details)) as unknown,
    }));
  }

  it("[FIX-W22 AC1] reads the stored extras back as the same additional services, the stored net as their share", () => {
    const stored = storedExtrasOf(storedRows(), [{ offerId: OFFER, supplierOfferRef: "2" }]);

    expect(stored).toEqual(
      extras.map((extra, index) => ({
        index: extra.index,
        ref: extra.ref,
        type: extra.type,
        amadeusOfferId: extra.amadeusOfferId,
        travelerId: extra.travelerId,
        segmentIds: extra.segmentIds,
        quantity: extra.quantity,
        weight: extra.weight,
        weightUnit: extra.weightUnit,
        serviceName: extra.serviceName,
        seatNumber: extra.seatNumber,
        cataloguePrice: nets[index],
      })),
    );
    // The same Flight Offers Price request as checkout.setAncillaries sent.
    expect(buildServicesRequest([storedOffer()], stored ?? [], [], true).request).toEqual(
      buildServicesRequest([storedOffer()], extras, [], true).request,
    );
    expect(pricingExtrasOf(stored ?? [], nets)).toEqual([
      { ref: "selection:0", amount: "30.00", travelers: 1, segments: 2 },
      { ref: "selection:1", amount: "12.00", travelers: 1, segments: 1 },
      { ref: "selection:2", amount: "8.00", travelers: 1, segments: 1 },
    ]);
  });

  it("[FIX-W22 AC1] cannot read back an extra without its offer, traveller, segments, service or seat", () => {
    const offers = [{ offerId: OFFER, supplierOfferRef: "2" }];
    const [bag, service, seat] = storedRows();
    if (bag === undefined || service === undefined || seat === undefined) {
      throw new Error("three rows were written");
    }
    expect(storedExtrasOf([bag], [{ offerId: "off_other", supplierOfferRef: "9" }])).toBeUndefined();
    expect(
      storedExtrasOf([{ ...bag, details: { ...(bag.details as object), travelerId: 1 } }], offers),
    ).toBeUndefined();
    expect(storedExtrasOf([{ ...bag, details: {}, segmentId: null }], offers)).toBeUndefined();
    expect(storedExtrasOf([{ ...service, serviceCode: null }], offers)).toBeUndefined();
    expect(storedExtrasOf([{ ...seat, seatNumber: null }], offers)).toBeUndefined();
    expect(storedExtrasOf([{ ...bag, type: "LOUNGE" }], offers)).toBeUndefined();
    expect(storedExtrasOf([], offers)).toEqual([]);
  });

  it("[FIX-W22 AC1] finds the extras an answer no longer carries on one of their segments", () => {
    const { request } = buildServicesRequest([storedOffer()], extras, [], true);
    const echoed = { supplierOfferRef: "2", payload: request.data.flightOffers[0] };
    expect(extrasMissingFrom(extras, [echoed], READER)).toEqual([]);
    // [OBE-141] A reader that cannot tell carries none.
    expect(extrasMissingFrom(extras, [echoed], {})).toHaveLength(3);

    const answered = structuredClone(echoed);
    const details = (
      answered.payload as {
        travelerPricings: Array<{ fareDetailsBySegment: Array<Record<string, unknown>> }>;
      }
    ).travelerPricings[0]?.fareDetailsBySegment;
    // Segment 4 lost the bag and the seat; segment 3 lost FAST_TRACK.
    if (details?.[0] === undefined || details[1] === undefined) {
      throw new Error("the fixture flies two segments");
    }
    details[0]["additionalServices"] = { chargeableCheckedBags: { quantity: 1 }, otherServices: [] };
    details[1]["additionalServices"] = { otherServices: ["PRIORITY_BOARDING"] };
    expect(extrasMissingFrom(extras, [answered], READER).map((extra) => extra.ref)).toEqual([
      "selection:0",
      "selection:1",
      "selection:2",
    ]);
    // A seat Amadeus echoes by number counts, an answer without the offer carries nothing.
    details[1]["additionalServices"] = {
      chargeableCheckedBags: { quantity: 1 },
      chargeableSeatNumber: "12C",
    };
    expect(extrasMissingFrom(extras, [answered], READER).map((extra) => extra.ref)).toEqual(["selection:1"]);
    expect(extrasMissingFrom(extras, [], READER)).toHaveLength(3);
  });
});

describe("the reads of the base priced offer's answers (OBE-119)", () => {
  const answer = amadeusFixtureBody("flight-offers-price");
  const payload = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers[0];
  /** The base priced offer of `supplier`: the stub's answer and a version 2 snapshot of its offer. */
  const baseOf = (supplier: string): PricedOfferRow =>
    ({
      id: "prc_01JA4CC3B6E9H2L5N8R1U4X7A0",
      supplier,
      currency: "EUR",
      forceClass: false,
      searchId: "srch_01JA4CC3B6E9H2L5N8R1U4X7A0",
      response: {
        ...answer,
        [SNAPSHOT_KEY]: {
          version: 2,
          searchId: "srch_01JA4CC3B6E9H2L5N8R1U4X7A0",
          resultsTotal: "98.47",
          minorUnits: 2,
          fareRules: false,
          offers: [{ offerId: OFFER, supplierOfferRef: payload?.id }],
          feeLines: [],
          optionIds: {},
          loads: {},
        },
      },
    }) as unknown as PricedOfferRow;

  it("reads the stored answer with the priced-offer reader of the priced offer's supplier [OBE-119 AC1]", () => {
    lookUp.asked.length = 0;
    expect(storedOffersOf(baseOf("other")).map((offer) => [offer.offerId, offer.supplierOfferRef])).toEqual([
      [OFFER, payload?.id],
    ]);
    expect(lookUp.asked).toEqual(["other"]);
    expect(() => storedOffersOf(baseOf("fake"))).toThrow('no priced-offer reader reads the supplier "fake"');
  });

  it("reads the answer of the extras' Flight Offers Price by the base priced offer's supplier [OBE-119 AC1]", async () => {
    lookUp.asked.length = 0;
    const quoteAirOffers = vi.fn(() => Promise.resolve({ body: answer, call: { durationMs: 1 } }));
    // Ruling T (OBE-130): the service prices through the engine, here on the Amadeus adapter with the stub client.
    const service = new AncillariesService(
      {} as never,
      { requestId: () => "req-1" } as never,
      {} as never,
      {} as never,
      {} as never,
      engineOf({ other: new AmadeusAdapter({ quoteAirOffers } as never) }),
      {} as never,
      {} as never,
      { setContext: vi.fn() } as never,
    );
    const base = {
      row: baseOf("other"),
      owner: null,
      minorUnits: 2,
      pricedOffer: {},
    } as unknown as CheckoutPricedOffer;
    const quote = await (
      service as unknown as {
        quote(
          tenant: unknown,
          base: CheckoutPricedOffer,
          extras: readonly PlannedExtra[],
          view: unknown,
        ): Promise<{
          readonly nets: readonly string[];
        }>;
      }
    ).quote({ tenantId: "ten_1", environment: "test", requestId: "req-1" }, base, [], { travelers: [] });

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(quote.nets).toEqual([]);
    // The base's stored answer (its offers), then the answer of the call.
    expect(lookUp.asked).toEqual(["other", "other"]);
  });
});

describe("the extras step through the engine (OBE-130)", () => {
  const FAKE = "fake-extras";
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const NONE: SupplierCapabilities["extras"] = { bags: false, seats: false, afterBooking: false };
  const tenant = { tenantId: "ten_01JA4CC3B6E9H2L5N8R1U4X7A0", environment: "test", requestId: "req-1" };

  class Stop extends Error {}

  /** A fake source and a base priced offer of it: the fake's offer "2" and its own pricing answer. */
  function fakeBase(expired: boolean) {
    const fake = new FakeAdapter({ supplier: FAKE });
    lookUp.fakes.set(FAKE, fake.readers.pricedOffer);
    const offer = fakeOffer({ supplierOfferRef: "2" });
    const row = {
      id: "prc_01JA4CC3B6E9H2L5N8R1U4X7A0",
      supplier: FAKE,
      currency: "EUR",
      forceClass: false,
      searchId: "srch_01JA4CC3B6E9H2L5N8R1U4X7A0",
      expiresAt: new Date(NOW.getTime() + (expired ? -60_000 : 60_000)),
      response: {
        supplier: FAKE,
        data: {},
        flightOffers: [fake.payloadOf(offer)],
        [SNAPSHOT_KEY]: {
          version: 2,
          searchId: "srch_01JA4CC3B6E9H2L5N8R1U4X7A0",
          resultsTotal: "400.00",
          minorUnits: 2,
          // Priced with fare rules: the price with selections asks for the base's `fareRules`, not a constant.
          fareRules: true,
          offers: [{ offerId: OFFER, supplierOfferRef: "2" }],
          feeLines: [],
          optionIds: {},
          loads: {},
        },
      },
    } as unknown as PricedOfferRow;
    const base = { row, owner: null, minorUnits: 2, pricedOffer: {} } as unknown as CheckoutPricedOffer;
    return { fake, offer, base };
  }

  /**
   * The service over `engine`, up to the writing transaction, which stops the test (`Stop`); `catalogue` is what the
   * priced offer's catalogue answers for a selection.
   */
  function serviceOver(engine: SupplyEngine, base: CheckoutPricedOffer, catalogue = CATALOGUE) {
    const view = {
      id: "chk_1",
      status: "open",
      bookingId: null,
      version: 1,
      basePricedOfferId: base.row.id,
      travelers: [],
    };
    const reached = vi.fn(() => Promise.reject(new Stop("stop at the writing transaction")));
    const service = new AncillariesService(
      { run: (work: (trx: unknown) => unknown) => Promise.resolve(work({})) } as never,
      { require: () => tenant, requestId: () => "req-1" } as never,
      { get: () => Promise.resolve(view), refuseWhileCompleting: () => Promise.resolve() } as never,
      { checkout: reached } as never,
      {
        checkAncillariesForCheckout: () => Promise.resolve(),
        ancillariesForCheckout: () => Promise.resolve(catalogue),
        forCheckout: () => Promise.resolve(base),
      } as never,
      engine,
      { now: () => NOW } as never,
      {} as never,
      { setContext: vi.fn(), info: vi.fn() } as never,
    );
    const input = {
      checkoutId: view.id,
      body: { selections: [] },
      ifMatch: undefined,
      acceptLanguage: undefined,
    };
    return { service, reached, input: input as never, view };
  }

  it("[OBE-130 AC1] skips the step for a source whose declaration sells no extras: no adapter call, even expired", async () => {
    const { fake, base } = fakeBase(true);
    fake.scriptCapabilities({ extras: NONE });
    const { service, reached, input } = serviceOver(engineOf({ [FAKE]: fake }), base);

    await expect(service.setAncillaries(input)).rejects.toBeInstanceOf(Stop);

    expect(reached).toHaveBeenCalledOnce();
    expect(fake.calls).toEqual([]);
  });

  it("[OBE-130 AC1] answers a selection 422 ANCILLARY_NOT_AVAILABLE before any adapter call when the catalogue is empty", async () => {
    const { fake, base } = fakeBase(false);
    const empty: AncillaryCatalogue = {
      ...CATALOGUE,
      checkedBags: [],
      cabinBags: [],
      otherServices: [],
      seats: [],
      seatsSupported: false,
    };
    const { service, reached, input } = serviceOver(engineOf({ [FAKE]: fake }), base, empty);
    const select = (selection: AncillarySelection) =>
      service.setAncillaries({ ...(input as object), body: { selections: [selection] } } as never);

    for (const selection of [
      { optionId: BAG.id, travelerId: "1" },
      { type: "CHECKED_BAGS", travelerId: "1", quantity: 1 },
    ] as AncillarySelection[]) {
      await expect(select(selection)).rejects.toMatchObject({
        code: "ANCILLARY_NOT_AVAILABLE",
        status: 422,
        details: { selectionIndex: 0, reason: "unknown_option" },
      });
    }

    expect(reached).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it("[OBE-130 AC1] prices an expired base again through the engine for a source that sells extras", async () => {
    const { fake, base } = fakeBase(true);
    const { service, reached, input } = serviceOver(engineOf({ [FAKE]: fake }), base);

    await expect(service.setAncillaries(input)).rejects.toBeInstanceOf(Stop);

    expect(reached).toHaveBeenCalledOnce();
    expect(fake.calls.map(({ action }) => action)).toEqual(["extras.price"]);
  });

  it("[OBE-130 AC2] routes the price with selections to the base priced offer's source and answers each outcome's error", async () => {
    const quoteAirOffers = vi.fn(() => Promise.reject(new Error("the other source is never called")));
    const { fake, offer, base } = fakeBase(false);
    const engine = engineOf({ [FAKE]: fake, other: new AmadeusAdapter({ quoteAirOffers } as never) });
    const { service, view } = serviceOver(engine, base);
    const quote = (extras: readonly PlannedExtra[]) =>
      (
        service as unknown as {
          quote(
            tenant: unknown,
            base: CheckoutPricedOffer,
            extras: readonly PlannedExtra[],
            view: unknown,
          ): Promise<unknown>;
        }
      ).quote(tenant, base, extras, view);
    const refusal = new AppError("ANCILLARY_NOT_AVAILABLE", {
      details: { selectionIndex: 0, reason: "rejected_by_airline" },
    });
    fake.scriptExtrasPrice(
      { outcome: "sold_out" },
      { outcome: "refused", error: refusal, pricingError: new AppError("SUPPLIER_REJECTED") },
      { outcome: "unavailable" },
    );
    const extras = plan([{ optionId: BAG.id, travelerId: "1" }]);

    await expect(quote(extras)).rejects.toMatchObject({ code: "SOLD_OUT" });
    await expect(quote(extras)).rejects.toBe(refusal);
    await expect(quote(extras)).rejects.toMatchObject({ code: "SUPPLIER_UNAVAILABLE" });
    // The default answer, priced: read by the base priced offer's (the fake's) reader.
    lookUp.asked.length = 0;
    await expect(quote([])).resolves.toMatchObject({ nets: [], extras: [] });
    expect(lookUp.asked).toEqual([FAKE, FAKE]);

    expect(quoteAirOffers).not.toHaveBeenCalled();
    const [first] = fake.callsOf("extras.price");
    expect(first?.context).toMatchObject({
      operation: "checkout.setAncillaries",
      searchId: base.row.searchId,
    });
    expect(first?.query).toEqual({
      offers: [
        {
          id: OFFER,
          supplierOfferRef: "2",
          payload: fake.payloadOf(offer),
          travelerIds: ["1"],
          currency: "EUR",
        },
      ],
      extras: [
        {
          index: 0,
          type: "CHECKED_BAGS",
          supplierOfferRef: "2",
          travelerId: "1",
          segmentIds: ["3", "4"],
          quantity: 1,
          weight: 23,
          weightUnit: "KG",
          serviceName: null,
          seatNumber: null,
        },
      ],
      travelers: [],
      // The base's own `fareRules` (its snapshot says true).
      fareRules: true,
      forceClass: false,
    });
  });
});
