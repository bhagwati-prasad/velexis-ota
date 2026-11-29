// The neutral offer has the members of today's `ParsedOffer` (shopping/offers.mapper.ts), with the supplier offer
// reference in place of `amadeusId`, and the neutral priced offer builds on it (OBE-110). The mappers kept their types
// until OBE-118 and OBE-119, so these tests compared the two shapes member for member: `pnpm typecheck` checks the type
// assertions, and the runtime checks read the stub's recorded offers through today's readers. Since OBE-118
// `ParsedOffer` is the neutral offer: no member of the two differs any more, and `amadeusId` is `supplierOfferRef`
// (ruling T: the expected answer changes by design). The priced offer keeps its own types until OBE-119.
// 2026-11-29 (OBE-119): the priced-offer mapper's `ConfirmedOffer` is the neutral confirmed offer, so no member of the
// two differs any more and `amadeusOfferId` is `supplierOfferRef`, and the Amadeus adapter's priced-offer reader
// (`confirmedOffersOf`, moved from the mapper) takes the neutral requested offer (ruling T: the expected answers change
// by design). The mappers no longer export the Amadeus readers, so the recorded answers are read with the adapter's,
// which a unit test may import (X-060 step 1).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { APP_DIR } from "../../config";
import type {
  ParsedOffer,
  SearchDefaults as MapperSearchDefaults,
  SearchRequestProblem as MapperSearchRequestProblem,
} from "../../shopping/offers.mapper";
import type { ConfirmedOffer, PricingInputOffer, PricingReply } from "../../shopping/priced-offers.mapper";
import { parseOffer } from "../adapters/amadeus/offer-reader";
import {
  AMADEUS_PRICED_OFFER_READER,
  readPricingReply,
  type confirmedOffersOf,
} from "../adapters/amadeus/priced-offer-reader";
import type {
  NeutralConfirmedOffer,
  NeutralOffer,
  NeutralPricedOffer,
  NeutralPricingReply,
  PriceOffer,
  RequestedOffer,
  SearchDefaults,
  SearchRequestProblem,
} from "./index";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures");

/** The `body` of a recorded answer of the Amadeus stub. */
function recorded(path: string): Record<string, unknown> {
  return (JSON.parse(readFileSync(join(FIXTURES, path), "utf8")) as { body: Record<string, unknown> }).body;
}

/** Today's parsed offer as the neutral offer: the same members, with `supplierOfferRef` as the reference. */
function neutralOf(parsed: ParsedOffer): NeutralOffer {
  const { supplierOfferRef, ...members } = parsed;
  return { ...members, supplierOfferRef };
}

describe("the neutral offer", () => {
  it("is today's parsed offer since OBE-118: no member differs, and the reference is the old id [OBE-118 AC1]", () => {
    expectTypeOf<Exclude<keyof ParsedOffer, keyof NeutralOffer>>().toEqualTypeOf<never>();
    expectTypeOf<Exclude<keyof NeutralOffer, keyof ParsedOffer>>().toEqualTypeOf<never>();
    expectTypeOf<NeutralOffer["supplierOfferRef"]>().toEqualTypeOf<ParsedOffer["supplierOfferRef"]>();
  });

  it("has every other member of today's parsed offer, with the same type", () => {
    expectTypeOf<Omit<NeutralOffer, "supplierOfferRef">>().toEqualTypeOf<
      Omit<ParsedOffer, "supplierOfferRef">
    >();
  });

  it("holds every offer today's parser reads from a recorded search, the reference taking the old id", () => {
    const data = recorded("flight-offers-search/success.json")["data"] as unknown[];
    expect(data.length).toBeGreaterThan(0);
    for (const payload of data) {
      const parsed = parseOffer(payload);
      expect(parsed).toBeDefined();
      const neutral = neutralOf(parsed as ParsedOffer);
      expect(neutral.supplierOfferRef).toBe((payload as { id: string }).id);
      expect(Object.keys(neutral).sort()).toEqual(
        Object.keys(parsed as ParsedOffer)
          .filter((member) => member !== "supplierOfferRef")
          .concat("supplierOfferRef")
          .sort(),
      );
    }
  });
});

describe("the neutral priced offer", () => {
  it("reads a pricing answer as today's reply, member for member", () => {
    expectTypeOf<NeutralPricingReply>().toEqualTypeOf<PricingReply>();
  });

  it("is today's confirmed offer since OBE-119: no member differs, and the reference is the old id [OBE-119 AC1]", () => {
    expectTypeOf<Exclude<keyof ConfirmedOffer, keyof NeutralConfirmedOffer>>().toEqualTypeOf<never>();
    expectTypeOf<Exclude<keyof NeutralConfirmedOffer, keyof ConfirmedOffer>>().toEqualTypeOf<never>();
    expectTypeOf<NeutralConfirmedOffer>().toEqualTypeOf<ConfirmedOffer>();
    expectTypeOf<NeutralConfirmedOffer["parsed"]>().toEqualTypeOf<NeutralOffer>();
    expectTypeOf<NeutralPricedOffer["offers"]>().toEqualTypeOf<readonly NeutralConfirmedOffer[]>();
  });

  it("asks for the offers today's reader and pricing request take, with the reference", () => {
    expectTypeOf<Parameters<typeof confirmedOffersOf>[0][number]>().toEqualTypeOf<RequestedOffer>();
    expectTypeOf<Omit<PriceOffer, "supplierOfferRef" | "currency">>().toEqualTypeOf<
      Omit<PricingInputOffer, "amadeusOfferId">
    >();
  });

  it("holds what today's readers confirm from a recorded pricing answer", () => {
    const reply: NeutralPricingReply = readPricingReply(recorded("flight-offers-price/success.json"));
    const requested = reply.flightOffers.map((payload, index) => {
      const parsed = parseOffer(payload) as ParsedOffer;
      return {
        id: `off_${index}`,
        supplierOfferRef: parsed.supplierOfferRef,
        currency: parsed.price.currency,
      };
    });
    expect(requested.length).toBeGreaterThan(0);
    const today = AMADEUS_PRICED_OFFER_READER.confirmedOffers(requested, reply);
    expect(today).toBeDefined();
    const offers = (today as ConfirmedOffer[]).map(({ parsed, ...members }): NeutralConfirmedOffer => ({
      ...members,
      parsed: neutralOf(parsed),
    }));
    const priced: NeutralPricedOffer = { offers, reply };
    expect(priced.offers.map((offer) => offer.supplierOfferRef)).toEqual(
      requested.map((offer) => offer.supplierOfferRef),
    );
    expect(priced.offers.map((offer) => offer.payload)).toEqual(reply.flightOffers);
  });
});

describe("the search types", () => {
  it("take today's search defaults and request problems as they are", () => {
    expectTypeOf<SearchDefaults>().toEqualTypeOf<MapperSearchDefaults>();
    expectTypeOf<SearchRequestProblem>().toEqualTypeOf<MapperSearchRequestProblem>();
  });
});
