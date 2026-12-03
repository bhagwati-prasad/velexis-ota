// Unit tests of the Amadeus adapter's pure request of the price with selections (OBE-130; services-request.ts): the
// Flight Offers Price request with the extras, the selection an Amadeus pointer names, and the API errors of a failed
// re-pricing. They moved here from checkout/ancillaries.service.test.ts with the functions, their assertions unchanged;
// the catalogue and the selections they plan from are the checkout's (`planExtras`), as before. An adapter's unit tests
// may import a business module (X-060, the exception of rule 2).
import type { components } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import { planExtras, type PlannedExtra } from "../../../checkout/ancillaries.service";
import { mapAmadeusError, type AmadeusIssue } from "./error-mapper";
import { buildServicesRequest, selectionOfPointer, servicesErrorOf } from "./services-request";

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

describe("buildServicesRequest", () => {
  const extras = plan([
    { optionId: BAG.id, travelerId: "1" },
    { optionId: PRIORITY.id, travelerId: "1" },
    { optionId: FAST_TRACK.id, travelerId: "1" },
    { optionId: SEAT.id, travelerId: "1", seatNumber: "12C" },
  ]);

  it("puts exactly the extras into copies of the stored offers' fare details, with the travellers entered", () => {
    const stored = storedOffer();
    const travelers = [{ id: "1", dateOfBirth: "1988-04-12" }];

    const { request, pointers } = buildServicesRequest([stored], extras, travelers, true);

    const details = (
      request.data.flightOffers[0] as { travelerPricings: Array<{ fareDetailsBySegment: unknown[] }> }
    ).travelerPricings[0]?.fareDetailsBySegment;
    expect(details).toEqual([
      {
        segmentId: "3",
        cabin: "ECONOMY",
        class: "A",
        additionalServices: {
          chargeableCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" },
          otherServices: ["PRIORITY_BOARDING", "FAST_TRACK"],
        },
      },
      {
        segmentId: "4",
        cabin: "ECONOMY",
        class: "A",
        additionalServices: {
          chargeableCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" },
          otherServices: ["PRIORITY_BOARDING"],
          chargeableSeat: { number: "12C" },
        },
      },
    ]);
    expect(request.data).toMatchObject({
      type: "flight-offers-pricing",
      travelers,
      additionalInformation: { fareRules: true },
    });
    expect([...pointers]).toEqual([
      ["/data/flightOffers/0/travelerPricings/0/fareDetailsBySegment/0", [0, 1, 2]],
      ["/data/flightOffers/0/travelerPricings/0/fareDetailsBySegment/1", [0, 1, 3]],
    ]);
    // The stored offer is left as it was.
    expect(stored).toEqual(storedOffer());
  });

  it("drops the stored offers' own additionalServices without extras, and leaves travellers out when none", () => {
    const { request } = buildServicesRequest([storedOffer()], [], [], false);
    expect(JSON.stringify(request)).not.toContain("additionalServices");
    expect(request.data).not.toHaveProperty("travelers");
  });

  it("answers 422 for an extra of a segment the stored offer does not fly", () => {
    const [bag] = plan([{ optionId: BAG.id, travelerId: "1" }]);
    const short = storedOffer();
    const pricing = (short.payload["travelerPricings"] as Array<{ fareDetailsBySegment: unknown[] }>)[0];
    pricing?.fareDetailsBySegment.pop();
    const error = thrown(() => buildServicesRequest([short], bag === undefined ? [] : [bag], [], true));
    expect(error.details).toEqual({ selectionIndex: 0, reason: "not_bookable_for_segment" });
  });
});

describe("servicesErrorOf and selectionOfPointer", () => {
  const extras = plan([
    { optionId: BAG.id, travelerId: "1" },
    { optionId: SEAT.id, travelerId: "1", seatNumber: "12C" },
  ]);
  const { pointers } = buildServicesRequest([storedOffer()], extras, [], true);
  // The OTA's own source (OBE-151: the client's error carries the issue only with the OTA's own credentials).
  const amadeus400 = (issues: AmadeusIssue[]) =>
    mapAmadeusError("quoteAirOffers", { kind: "http", status: 400, issues }, "tenant");
  const detail = "/data/flightOffers/0/travelerPricings/0/fareDetailsBySegment";

  it("finds the selection of an Amadeus pointer, in either notation", () => {
    expect(selectionOfPointer(`${detail}/1/additionalServices/chargeableSeat/number`, pointers, extras)).toBe(
      1,
    );
    expect(
      selectionOfPointer(
        "/data/flightOffers[0]/travelerPricings[0]/fareDetailsBySegment[1]",
        pointers,
        extras,
      ),
    ).toBe(0);
    expect(selectionOfPointer(`${detail}/0/additionalServices/chargeableCheckedBags`, pointers, extras)).toBe(
      0,
    );
    expect(selectionOfPointer("/data/travelers/0", pointers, extras)).toBeUndefined();
    expect(selectionOfPointer(undefined, pointers, extras)).toBeUndefined();
  });

  it("answers 422 ANCILLARY_NOT_AVAILABLE for a rejected selection, with the seat of a seat", () => {
    const bag = servicesErrorOf(
      amadeus400([
        {
          code: 4926,
          title: "INVALID DATA RECEIVED",
          source: { pointer: `${detail}/0/additionalServices/chargeableCheckedBags` },
        },
      ]),
      pointers,
      extras,
    ) as AppError;
    expect([bag.code, bag.status, bag.details]).toEqual([
      "ANCILLARY_NOT_AVAILABLE",
      422,
      { selectionIndex: 0, reason: "rejected_by_airline" },
    ]);
    expect(bag.supplier).toMatchObject({ provider: "amadeus", code: 4926 });
    // A call on Velexis's account carries no issue, and the extras' error adds none (OBE-151).
    const shared = servicesErrorOf(
      mapAmadeusError(
        "quoteAirOffers",
        {
          kind: "http",
          status: 400,
          issues: [{ status: 400, code: 4926, source: { pointer: `${detail}/0` } }],
        },
        "velexis",
      ),
      pointers,
      extras,
    ) as AppError;
    expect([shared.code, shared.supplier]).toEqual(["ANCILLARY_NOT_AVAILABLE", undefined]);

    const seat = servicesErrorOf(
      amadeus400([
        {
          code: 32171,
          title: "MANDATORY DATA MISSING",
          source: { pointer: `${detail}/1/additionalServices/chargeableSeat` },
        },
      ]),
      pointers,
      extras,
    ) as AppError;
    expect(seat.details).toEqual({
      selectionIndex: 1,
      reason: "seat_unavailable",
      seatNumber: "12C",
      segmentId: "4",
    });

    const anywhere = servicesErrorOf(
      amadeus400([{ code: 4926, title: "INVALID DATA RECEIVED" }]),
      pointers,
      extras,
    ) as AppError;
    expect([anywhere.code, anywhere.details]).toEqual([
      "ANCILLARY_NOT_AVAILABLE",
      { reason: "rejected_by_airline" },
    ]);
  });

  it("keeps the operation's supplier codes and answers 502 SUPPLIER_ERROR for anything else", () => {
    const soldOut = amadeus400([{ code: 34651, title: "SEGMENT SELL FAILURE" }]);
    expect(servicesErrorOf(soldOut, pointers, extras)).toBe(soldOut);
    const timeout = mapAmadeusError("quoteAirOffers", { kind: "timeout" });
    expect(servicesErrorOf(timeout, pointers, extras)).toBe(timeout);
    for (const failure of [
      // Traveller data Amadeus refused is no extra's fault; the operation has no TRAVELER_DATA_INVALID.
      amadeus400([
        { code: 4926, title: "INVALID DATA RECEIVED", source: { pointer: "/data/travelers/0/dateOfBirth" } },
      ]),
      amadeus400([{ code: 477, title: "INVALID FORMAT" }]),
      mapAmadeusError("quoteAirOffers", { kind: "http", status: 409, issues: [{ code: 2552 }] }),
    ]) {
      const mapped = servicesErrorOf(failure, pointers, extras) as AppError;
      expect([mapped.code, mapped.status]).toEqual(["SUPPLIER_ERROR", 502]);
    }
    // OBE-151: the extras' SUPPLIER_ERROR passes on only the issue the client attached, the OTA's own source's.
    const ownFailure = servicesErrorOf(
      amadeus400([{ code: 477, title: "INVALID FORMAT" }]),
      pointers,
      extras,
    ) as AppError;
    const sharedFailure = servicesErrorOf(
      mapAmadeusError(
        "quoteAirOffers",
        { kind: "http", status: 400, issues: [{ status: 400, code: 477, title: "INVALID FORMAT" }] },
        "velexis",
      ),
      pointers,
      extras,
    ) as AppError;
    expect([ownFailure.code, ownFailure.supplier?.code]).toEqual(["SUPPLIER_ERROR", 477]);
    expect([sharedFailure.code, sharedFailure.supplier]).toEqual(["SUPPLIER_ERROR", undefined]);
    // Without extras a rejection is the supplier's; errors that are no AppError pass as they are.
    expect((servicesErrorOf(amadeus400([{ code: 4926 }]), new Map(), []) as AppError).code).toBe(
      "SUPPLIER_ERROR",
    );
    const bug = new TypeError("bug");
    expect(servicesErrorOf(bug, pointers, extras)).toBe(bug);
  });
});
