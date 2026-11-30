// Unit tests of the Amadeus Branded Fares Upsell request (OBE-022; upsell-request.ts). Moved unchanged with
// `buildUpsellRequest` from shopping/upsell.service.test.ts (OBE-121, its step 1): only the import path changed.
import { describe, expect, it } from "vitest";
import { buildUpsellRequest } from "./upsell-request";

/** A one-segment Amadeus offer flying `flight` (`IB3436`) at `at`. */
function amadeusOffer(id: string, flight: string, at = "2027-01-15T07:15:00"): unknown {
  return {
    type: "flight-offer",
    id,
    source: "GDS",
    itineraries: [
      {
        duration: "PT2H5M",
        segments: [
          {
            id: "1",
            departure: { iataCode: "MAD", at },
            arrival: { iataCode: "ORY", at: "2027-01-15T09:20:00" },
            carrierCode: flight.slice(0, 2),
            number: flight.slice(2),
            duration: "PT2H5M",
            numberOfStops: 0,
          },
        ],
      },
    ],
    price: { currency: "EUR", total: "98.47", base: "56.00", grandTotal: "98.47" },
    travelerPricings: [{ travelerId: "1", travelerType: "ADULT", fareOption: "STANDARD", price: {} }],
  };
}

describe("buildUpsellRequest", () => {
  const baseInput = { id: "off_base", amadeusOfferId: "2", payload: amadeusOffer("2", "IB3436") };
  const offers = [baseInput, { id: "off_other", amadeusOfferId: "3", payload: amadeusOffer("3", "UX1027") }];

  it("sends the stored Amadeus offers verbatim and leaves out empty payments", () => {
    expect(buildUpsellRequest(offers, undefined)).toEqual({
      data: { type: "flight-offer-upsell", flightOffers: offers.map((offer) => offer.payload) },
    });
    expect(buildUpsellRequest(offers, [])).toEqual(buildUpsellRequest(offers, undefined));
  });

  it("sends the BIN as the integer binNumber and the offers a card pays as Amadeus ids, all by default", () => {
    const request = buildUpsellRequest(offers, [
      { brand: "VISA", bin: "411111" },
      { brand: "MASTERCARD", offerIds: ["off_other"] },
    ]);
    expect(request).toMatchObject({
      data: {
        payments: [
          { brand: "VISA", binNumber: 411111, flightOfferIds: ["2", "3"] },
          { brand: "MASTERCARD", flightOfferIds: ["3"] },
        ],
      },
    });
    expect(request).not.toHaveProperty("data.payments.1.binNumber");
  });

  it("refuses a card for an offer outside the request and two offers with one Amadeus id", () => {
    expect(buildUpsellRequest(offers, [{ brand: "VISA", offerIds: ["off_base", "off_elsewhere"] }])).toEqual({
      kind: "validation",
      path: "/payments/0/offerIds/1",
      code: "not_in_request",
      message: expect.any(String) as unknown,
    });
    expect(
      buildUpsellRequest(
        [baseInput, { id: "off_upsold", amadeusOfferId: "2", payload: amadeusOffer("2", "IB3436") }],
        undefined,
      ),
    ).toMatchObject({ kind: "combination" });
  });
});
