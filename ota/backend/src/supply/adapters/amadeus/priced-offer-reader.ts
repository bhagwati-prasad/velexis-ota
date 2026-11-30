// The Amadeus adapter's pure priced-offer reader (OBE-119; multi-supplier plan §4.1 and §4.2, plan key E2-12; ADR-0030
// items 1 and 4, OADR-0019 items 1, 2 and 8): a Flight Offers Price answer, fresh or as `priced_offers.response`
// stores it, read into the neutral pricing reply of src/supply/interface/, and the confirmed offers of a request read
// from it. `readPricingReply` and `confirmedOffersOf` moved here from shopping/priced-offers.mapper.ts unchanged, but
// for their types, which are the neutral ones, the Amadeus offer id, which is the offer's supplier offer reference
// (`supplierOfferRef`, opaque text; PKF-022), and the reader of the offers, which is this folder's own `parseOffer`
// instead of one each caller handed in.
//
// Pure: no I/O, no clock, no injection. It imports the interface's types and this folder's offer reader, nothing else
// of the app: no business module (X-060 step 2). Business code never imports this file: the look-up of
// src/supply/readers/ answers it for a priced offer whose supplier is `amadeus`. Proposed (lead), made after the
// owner's go for wave 74 and named in the wave's report, where the owner may change it: the file's name and the name
// `AMADEUS_PRICED_OFFER_READER`. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
import type {
  NeutralConfirmedOffer,
  NeutralOffer,
  NeutralPricingReply,
  RequestedOffer,
  StoredPricedOfferReader,
} from "../../interface";
import { parseOffer } from "./offer-reader";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A Flight Offers Price answer, read leniently: never throws, and an unreadable answer gives empty members. */
export function readPricingReply(body: unknown): NeutralPricingReply {
  const raw = isRecord(body) ? body : {};
  const data = isRecord(raw["data"]) ? raw["data"] : {};
  return {
    data,
    flightOffers: Array.isArray(data["flightOffers"]) ? data["flightOffers"] : [],
    bookingRequirements: data["bookingRequirements"],
    included: isRecord(raw["included"]) ? raw["included"] : {},
    dictionaries: raw["dictionaries"],
    warnings: raw["warnings"],
  };
}

/**
 * The confirmed payload of every requested offer, in the order of the request, or `undefined` when the answer lacks
 * one of them, has one twice, cannot be read (`parseOffer`) or prices it in another currency: such an answer cannot be
 * stored as a priced offer. An Amadeus offer's supplier offer reference is its Amadeus id.
 */
export function confirmedOffersOf(
  requested: readonly RequestedOffer[],
  flightOffers: readonly unknown[],
): NeutralConfirmedOffer[] | undefined {
  const answered = new Map<string, { payload: unknown; parsed: NeutralOffer | undefined }[]>();
  for (const payload of flightOffers) {
    const id = isRecord(payload) ? text(payload["id"]) : undefined;
    if (id !== undefined) {
      answered.set(id, [...(answered.get(id) ?? []), { payload, parsed: parseOffer(payload) }]);
    }
  }
  const confirmed: NeutralConfirmedOffer[] = [];
  for (const offer of requested) {
    const matches = answered.get(offer.supplierOfferRef) ?? [];
    const [match] = matches;
    if (
      matches.length !== 1 ||
      match?.parsed === undefined ||
      match.parsed.price.currency !== offer.currency
    ) {
      return undefined;
    }
    confirmed.push({
      offerId: offer.id,
      supplierOfferRef: offer.supplierOfferRef,
      payload: match.payload,
      parsed: match.parsed,
    });
  }
  return confirmed;
}

/** The pure reader of an Amadeus pricing answer (`priced_offers.response`, or a fresh Flight Offers Price answer). */
export const AMADEUS_PRICED_OFFER_READER: StoredPricedOfferReader = Object.freeze({
  readPricingReply,
  confirmedOffers: (requested: readonly RequestedOffer[], reply: NeutralPricingReply) =>
    confirmedOffersOf(requested, reply.flightOffers),
});
