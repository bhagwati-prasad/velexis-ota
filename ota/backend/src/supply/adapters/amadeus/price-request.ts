// The Amadeus adapter's pure price request (OBE-120; multi-supplier plan §4.1 and §4.2, plan key E2-13; ADR-0030 items
// 1 and 13, OADR-0019 items 1 and 8): the offers of a Price query and the body's card hints, travellers and `fareRules`
// as the Flight Offers Price request, which the adapter's price call (price-call.ts) sends. `buildPricingRequest` and
// the types and helpers that only it uses (`PricingRequestProblem`, `sameMembers`, `cardHint`) moved here from
// shopping/priced-offers.mapper.ts unchanged, as OBE-115 moved `buildAmadeusSearch`; their unit tests moved with them,
// their assertions unchanged (price-request.test.ts; the lead's ruling G8).
//
// The mapper keeps `pricingQuery`, `AmadeusPricingRequest` and `PricingInputOffer`: checkout/ancillaries.service.ts
// imports the first two and bookings/booking-orchestrator.service.ts the first, until OBE-130, and
// supply/interface/offers.test.ts imports the third. This file holds its own copy of each (the block's note of
// 2026-11-29), as OBE-127 did for `warningsOf`: price-request.test.ts compares each copy with the mapper's original.
// 2026-12-02 (wave-78 records): since OBE-130 neither checkout/ancillaries.service.ts nor
// bookings/booking-orchestrator.service.ts imports them; the adapter's extras call (extras-call.ts) uses this file's
// `pricingQuery`, and only unit tests use the mapper's (OBE-141's note of 2026-12-02). 2026-12-10 (OBE-141): the
// mapper's `pricingQuery` and `AmadeusPricingRequest` are removed, so this file's are the only ones; the mapper keeps
// `PricingInputOffer`, which price-request.test.ts still compares with this file's copy.
//
// Pure: no I/O, no clock, no injection. It imports the contract's types and nothing else of the app: no business module
// (X-060 step 2). Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the
// owner may change it: the file's name. 2026-11-30: accepted with the owner's go for wave 76 ("start the next
// development wave").
import type { components } from "@velexis/api-types";

type Schemas = components["schemas"];
type PricingRequest = Schemas["PricingRequest"];
type PricingInclude = Schemas["PricingInclude"];
type OfferPaymentCard = Schemas["OfferPaymentCard"];
type AmadeusTraveler = Schemas["AmadeusTraveler"];

/**
 * One stored offer of a pricing request: its id, Amadeus id, verbatim Amadeus payload and traveller ids (the copy of
 * the mapper's `PricingInputOffer`).
 */
export interface PricingInputOffer {
  readonly id: string;
  readonly amadeusOfferId: string;
  readonly payload: unknown;
  readonly travelerIds: readonly string[];
}

/**
 * The Amadeus Flight Offers Price request body (`FlightOfferPricingIn`), as sent (the copy of the mapper's
 * `AmadeusPricingRequest`).
 */
export interface AmadeusPricingRequest {
  readonly data: {
    readonly type: "flight-offers-pricing";
    readonly flightOffers: readonly unknown[];
    readonly payments?: ReadonlyArray<{
      readonly brand: string;
      readonly binNumber?: number;
      readonly flightOfferIds: readonly string[];
    }>;
    readonly travelers?: readonly AmadeusTraveler[];
    readonly additionalInformation: { readonly fareRules: boolean };
  };
}

/** Why the request cannot be sent: a field error of the body, or offers Amadeus cannot price together. */
export type PricingRequestProblem =
  | { readonly kind: "validation"; readonly path: string; readonly code: string; readonly message: string }
  | {
      readonly kind: "combination";
      readonly reason: "duplicate" | "travelers_mismatch";
      readonly message: string;
    };

const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

/**
 * The Amadeus request for `offers` (in the order of `offerIds`) and the body's card hints, travellers and `fareRules`
 * (default true), or the first problem: two offers with one Amadeus id cannot be told apart in `flightOfferIds`, the
 * offers must have the same travellers, a card's `offerIds` must name offers of the request, and a traveller's `id`
 * must be one of the offers' traveller ids, once.
 */
export function buildPricingRequest(
  offers: readonly PricingInputOffer[],
  body: Pick<PricingRequest, "payments" | "travelers" | "fareRules">,
): AmadeusPricingRequest | PricingRequestProblem {
  const amadeusIds = new Map<string, string>();
  for (const offer of offers) {
    if ([...amadeusIds.values()].includes(offer.amadeusOfferId)) {
      return {
        kind: "combination",
        reason: "duplicate",
        message: "These offers cannot be priced together: price them one at a time.",
      };
    }
    amadeusIds.set(offer.id, offer.amadeusOfferId);
  }
  const travelerIds = offers[0]?.travelerIds ?? [];
  if (offers.some((offer) => !sameMembers(offer.travelerIds, travelerIds))) {
    return {
      kind: "combination",
      reason: "travelers_mismatch",
      message: "Offers priced together must be for the same travellers.",
    };
  }
  const payments: Array<{ brand: string; binNumber?: number; flightOfferIds: string[] }> = [];
  for (const [index, card] of (body.payments ?? []).entries()) {
    const flightOfferIds: string[] = [];
    for (const [position, offerId] of (card.offerIds ?? offers.map((offer) => offer.id)).entries()) {
      const amadeusId = amadeusIds.get(offerId);
      if (amadeusId === undefined) {
        return {
          kind: "validation",
          path: `/payments/${index}/offerIds/${position}`,
          code: "not_in_request",
          message: "The card can only pay for offers of this request (offerIds).",
        };
      }
      flightOfferIds.push(amadeusId);
    }
    payments.push(cardHint(card, flightOfferIds));
  }
  const seen = new Set<string>();
  for (const [index, traveler] of (body.travelers ?? []).entries()) {
    const id = traveler.id;
    const problem =
      id === undefined
        ? { code: "required", message: "Each traveller needs the id of its traveller pricing." }
        : seen.has(id)
          ? { code: "duplicate", message: "Each traveller can be given once." }
          : !travelerIds.includes(id)
            ? {
                code: "unknown_traveler",
                message: "The id must be the travelerId of one of the offers' travellers.",
              }
            : undefined;
    if (problem !== undefined) {
      return { kind: "validation", path: `/travelers/${index}/id`, ...problem };
    }
    seen.add(id as string);
  }
  const travelers = body.travelers ?? [];
  return {
    data: {
      type: "flight-offers-pricing",
      flightOffers: offers.map((offer) => offer.payload),
      ...(payments.length === 0 ? {} : { payments }),
      ...(travelers.length === 0 ? {} : { travelers }),
      additionalInformation: { fareRules: body.fareRules ?? true },
    },
  };
}

function cardHint(
  card: OfferPaymentCard,
  flightOfferIds: string[],
): { brand: string; binNumber?: number; flightOfferIds: string[] } {
  return {
    brand: card.brand,
    // The BIN is six digits (validated); Amadeus takes it as an integer. It is no amount.
    ...(card.bin === undefined ? {} : { binNumber: Number.parseInt(card.bin, 10) }),
    flightOfferIds,
  };
}

/**
 * The Flight Offers Price query: `include` (comma-separated by the client) and `forceClass` (the copy of the mapper's
 * `pricingQuery`).
 */
export function pricingQuery(
  include: readonly PricingInclude[],
  forceClass: boolean,
): { include?: PricingInclude[]; forceClass: boolean } {
  return { ...(include.length === 0 ? {} : { include: [...include] }), forceClass };
}
