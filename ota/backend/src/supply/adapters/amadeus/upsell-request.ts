// The Amadeus Branded Fares Upsell request (OBE-022; OBE-121, its step 1): the pure step of the Amadeus adapter's
// upsell call (upsell-call.ts), `buildUpsellRequest`, moved unchanged from shopping/upsell.service.ts with its unit
// tests, so the request an upsell sends and stores (`offer_upsells.amadeus_request`, the key of a stored upsell that
// answers an identical request again) does not change. Its problem is the interface's `UpsellRequestProblem`, the type
// that moved with it. Like every file of the folder it imports no business module (X-060 step 2).
import type { components } from "@velexis/api-types";
import type { UpsellRequestProblem } from "../../interface";

type OfferPaymentCard = components["schemas"]["OfferPaymentCard"];

/** The Amadeus Branded Fares Upsell request (`Get_Upsell_Query`), as sent and as stored in `offer_upsells`. */
export interface AmadeusUpsellRequest {
  readonly data: {
    readonly type: "flight-offer-upsell";
    readonly flightOffers: readonly unknown[];
    readonly payments?: ReadonlyArray<{
      readonly brand: string;
      readonly binNumber?: number;
      readonly flightOfferIds: readonly string[];
    }>;
  };
}

/** One input offer of an upsell: its id, its Amadeus id and its verbatim Amadeus payload. */
export interface UpsellInputOffer {
  readonly id: string;
  readonly amadeusOfferId: string;
  readonly payload: unknown;
}

/**
 * The Amadeus request for `offers` (the path offer first) and the card hints, or the first problem: two offers with
 * the same Amadeus id cannot be told apart in `flightOfferIds` (an offer of the search and an upsell offer), and a
 * card's `offerIds` must name offers of the request. Empty `payments` are left out, so an identical request is
 * stored identically.
 */
export function buildUpsellRequest(
  offers: readonly UpsellInputOffer[],
  payments: readonly OfferPaymentCard[] | undefined,
): AmadeusUpsellRequest | UpsellRequestProblem {
  const amadeusIds = new Map<string, string>();
  for (const offer of offers) {
    if ([...amadeusIds.values()].includes(offer.amadeusOfferId)) {
      return {
        kind: "combination",
        message: "These offers cannot be upsold together: upsell them one at a time.",
      };
    }
    amadeusIds.set(offer.id, offer.amadeusOfferId);
  }
  const cards: Array<{ brand: string; binNumber?: number; flightOfferIds: string[] }> = [];
  for (const [index, card] of (payments ?? []).entries()) {
    const flightOfferIds: string[] = [];
    for (const [position, offerId] of (card.offerIds ?? offers.map((offer) => offer.id)).entries()) {
      const amadeusId = amadeusIds.get(offerId);
      if (amadeusId === undefined) {
        return {
          kind: "validation",
          path: `/payments/${index}/offerIds/${position}`,
          code: "not_in_request",
          message: "The card can only pay for offers of this upsell (offerId and combineWithOfferIds).",
        };
      }
      flightOfferIds.push(amadeusId);
    }
    cards.push({
      brand: card.brand,
      // The BIN is six digits (validated); Amadeus takes it as an integer. It is no amount.
      ...(card.bin === undefined ? {} : { binNumber: Number.parseInt(card.bin, 10) }),
      flightOfferIds,
    });
  }
  return {
    data: {
      type: "flight-offer-upsell",
      flightOffers: offers.map((offer) => offer.payload),
      ...(cards.length === 0 ? {} : { payments: cards }),
    },
  };
}
