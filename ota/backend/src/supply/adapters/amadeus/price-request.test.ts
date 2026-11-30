// Unit tests of the Amadeus adapter's price request (OBE-120; price-request.ts). The two tests of `buildPricingRequest`
// moved here from shopping/priced-offers.mapper.test.ts with the function, their assertions unchanged (the lead's
// ruling G8). The file's copies of the mapper's `pricingQuery`, `AmadeusPricingRequest` and `PricingInputOffer` are
// compared with the originals: the same answers, the same types. Like every adapter test it may import the business
// module it compares with (X-060 step 1 excepts tests).
import { describe, expect, expectTypeOf, it } from "vitest";
import * as mapper from "../../../shopping/priced-offers.mapper";
import {
  buildPricingRequest,
  pricingQuery,
  type AmadeusPricingRequest,
  type PricingInputOffer,
} from "./price-request";

describe("the pricing request", () => {
  const offers = [
    { id: "off_a", amadeusOfferId: "1", payload: { id: "1" }, travelerIds: ["1", "2"] },
    { id: "off_b", amadeusOfferId: "4", payload: { id: "4" }, travelerIds: ["2", "1"] },
  ];

  it("sends the stored offers verbatim with the card hints, travellers and fareRules", () => {
    const request = buildPricingRequest(offers, {
      payments: [
        { brand: "VISA", bin: "411111" },
        { brand: "MASTERCARD", offerIds: ["off_b"] },
      ],
      travelers: [{ id: "2", dateOfBirth: "2015-01-01" }],
    });

    expect(request).toEqual({
      data: {
        type: "flight-offers-pricing",
        flightOffers: [{ id: "1" }, { id: "4" }],
        payments: [
          { brand: "VISA", binNumber: 411111, flightOfferIds: ["1", "4"] },
          { brand: "MASTERCARD", flightOfferIds: ["4"] },
        ],
        travelers: [{ id: "2", dateOfBirth: "2015-01-01" }],
        additionalInformation: { fareRules: true },
      },
    });
    expect(buildPricingRequest(offers.slice(0, 1), { fareRules: false })).toEqual({
      data: {
        type: "flight-offers-pricing",
        flightOffers: [{ id: "1" }],
        additionalInformation: { fareRules: false },
      },
    });
  });

  it("refuses cards and travellers that are not the request's, offers it cannot tell apart and other travellers", () => {
    expect(buildPricingRequest(offers, { payments: [{ brand: "VISA", offerIds: ["off_c"] }] })).toMatchObject(
      {
        kind: "validation",
        path: "/payments/0/offerIds/0",
        code: "not_in_request",
      },
    );
    expect(buildPricingRequest(offers, { travelers: [{ id: "3" }] })).toMatchObject({
      kind: "validation",
      path: "/travelers/0/id",
      code: "unknown_traveler",
    });
    expect(buildPricingRequest(offers, { travelers: [{ id: "1" }, { id: "1" }] })).toMatchObject({
      path: "/travelers/1/id",
      code: "duplicate",
    });
    expect(buildPricingRequest(offers, { travelers: [{ dateOfBirth: "2015-01-01" }] })).toMatchObject({
      path: "/travelers/0/id",
      code: "required",
    });
    expect(
      buildPricingRequest(
        [
          offers[0] as (typeof offers)[number],
          { ...(offers[1] as (typeof offers)[number]), amadeusOfferId: "1" },
        ],
        {},
      ),
    ).toMatchObject({ kind: "combination", reason: "duplicate" });
    expect(
      buildPricingRequest(
        [
          offers[0] as (typeof offers)[number],
          { ...(offers[1] as (typeof offers)[number]), travelerIds: ["1"] },
        ],
        {},
      ),
    ).toMatchObject({ kind: "combination", reason: "travelers_mismatch" });
  });
});

describe("the copies of the mapper's request members", () => {
  it("asks for the query as shopping/priced-offers.mapper.ts pricingQuery asks for it", () => {
    for (const include of [
      [],
      ["bags"],
      ["credit-card-fees", "bags", "other-services", "detailed-fare-rules"],
    ] as const) {
      for (const forceClass of [true, false]) {
        expect(pricingQuery(include, forceClass)).toEqual(mapper.pricingQuery(include, forceClass));
      }
    }
    expect(pricingQuery([], false)).not.toHaveProperty("include");
  });

  it("types the request and its offers as the mapper's AmadeusPricingRequest and PricingInputOffer", () => {
    expectTypeOf<AmadeusPricingRequest>().toEqualTypeOf<mapper.AmadeusPricingRequest>();
    expectTypeOf<PricingInputOffer>().toEqualTypeOf<mapper.PricingInputOffer>();
  });
});
