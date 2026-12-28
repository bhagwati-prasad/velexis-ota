// The PKFare adapter's pure priced-offer reader (OBE-162 step 5; multi-supplier plan §4.1, §4.2 and §4.10, plan key
// BM6-05; ADR-0030 items 1 and 4; OADR-0019 items 1, 2 and 8): a PrecisePricing V12 answer as the copy a priced offer
// stores (`priced_offers.response`, beside the pricing snapshot), that copy read back into the neutral pricing reply of
// src/supply/interface/, and the confirmed offer of a request read from it. The look-up of src/supply/readers/ answers it
// for a priced offer whose supplier is `pkfare`, as it answers the Amadeus adapter's priced-offer-reader.ts for
// `amadeus`; business code never imports this file.
//
// Pure: no I/O, no clock, no injection. It imports the interface's types and its own folder, never a business module
// (X-060's rule 2).
//
// The stored copy (`storedPricingAnswerOf`) is an allow-list copy of the answer, `{ solution }` (since OBE-164 with
// Penalty's kept texts beside it for a priced offer, the paragraph of 2026-12-22 below): the answer's
// `data.solution` with the flights and segments of `data.flights` and `data.segments` that it names, built by the
// function that builds the search's copy of a Shopping solution (offer-reader.ts `storedSolutionOf`, which reads
// PrecisePricing's `segmentIds` as well as Shopping's `segmengtIds`), so the PKFare offer reader reads it as it reads a
// stored offer. It keeps the solution's `solutionId` whole (PKF-022: the single-use price reference that OBE-169 books
// with, PKF-024), its fares and taxes per traveller type (PKF-033, PKF-056) and its `baggageMap` (for reference only,
// PKF-018); nothing else of the answer: no `miniRuleMap`, `baggages` or `ancillaryAvailability`, and no traveller.
//
// The reading:
//   - `readPricingReply` reads a stored copy (or a fresh one) leniently: its solution is the one confirmed payload, and
//     the reply has no dictionaries, no warnings, no `bookingRequirements` (OBE-163 answers PKFare's requirements through
//     this reader; 2026-12-18: it does, see the paragraph "OBE-163" below) and an empty `included`;
//   - `confirmedOffers` answers the requested offer's confirmation, or `undefined` when the answer cannot be read or
//     confirms another offer: one requested offer and one solution, readable by the PKFare offer reader, in the offer's
//     currency, that flies the same segments in the same journeys (each segment's carrier, flight number, airports and
//     local departure date and time) for the same counts of travellers. The booking code and the price may change (a
//     price change is answered as for any source: `priceChange`, and `409 PRICE_CHANGED` with an `expectedTotal`), and
//     the answer's `solutionId` is the priced offer's reference whether or not it equals the one sent. The confirmed
//     offer keeps the requested offer's reference (`supplierOfferRef`), so the pricing snapshot names the stored offer,
//     as an Amadeus entry does;
//   - no `extraChargesOf` and no `carriesExtra`: PKFare sells no extras through Velexis (PKFARE_CAPABILITIES).
// No member of the neutral offer is added and none is flagged low-cost: under the owner's answer to ADR-0030 question 6
// of 2026-12-17 ("First release without low-cost") no offer is flagged low-cost, and the priced offer's rules match the
// content type its offer row stores (`GDS` or `OTHER` for a PKFare offer, never `LCC`).
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the file's and the names' wording, the stored copy `{ solution }` beside the version 2 snapshot, the confirmation by
// segments, counts and currency rather than by an equal `solutionId`, and the reply's empty members.
// 2026-12-18: accepted with the owner's go for wave 89.
//
// OBE-163 (2026-12-18; plan key BM6-06; the lead's rulings in the block's note of 2026-12-17, point 3): the reply's
// `bookingRequirements` are what PreciseBooking needs of the travellers and contacts of the copy's solution, in the
// member names of the public contract's `PricingBookingRequirements` (booking-requirements.ts
// `pkfareBookingRequirementsOf`: every traveller's date of birth, gender and identity document, no contact field, no
// 3-D Secure requirement, each traveller by the offer reader's id), and `undefined` for a copy without a solution or
// whose travellers cannot be read. flights.price's answer and the stored `priced_offers.booking_requirements` carry the
// same, since the price call builds its reply through this reader. Four requirements of PreciseBooking that the
// checkout's shape cannot express are not among them (booking-requirements.ts names them): a stop point carried to
// OBE-169, the owner's open question. Proposed (lead), made after the owner's go for wave 88 and named in the wave's
// report, where the owner may change it: these requirements through this reader.
// 2026-12-18: accepted with the owner's go for wave 89.
// 2026-12-22 (OBE-221): the checkout refuses those four since this task, by the owner's answer (d) of 2026-12-22,
// "Checkout now, contract later (Recommended)": this reader carries them as the interface's traveller rules
// (`travellerRules`, booking-requirements.ts `PKFARE_TRAVELLER_RULES`), which checkout.setTravelers reads through the
// look-up of src/supply/readers/ by the priced offer's row's supplier; the contract's part waits for a later release.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the rules through this reader. 2026-12-23: accepted with the owner's go for wave 93.
//
// 2026-12-22 (OBE-164 steps 2 and 3; multi-supplier plan §4.8 and §4.10, plan key BM6-07; the lead's rulings (d) and (e)
// of the block's note of 2026-12-22): a pricing stored as a priced offer stores beside the solution's copy what Penalty
// answered and Velexis can read (penalty.ts), so the copy is `{ solution, penalty }` (`withStoredPenalty`), `penalty`
// holding `penalties`, the kept texts in their order, and nothing else of the answer (no code, `remark` or request); a
// load's copy stays `{ solution }`. `storedPricingAnswerOf` still answers the solution's copy alone, from a
// PrecisePricing answer. The reply answers the kept texts as the fare rules' texts of the priced offer
// (`NeutralPricingReply.fareRuleTexts`, read leniently with penalty.ts `keptPenaltyTexts`): none for a copy without
// `penalty` (a priced offer stored before OBE-164, or a load), so a PKFare priced offer's fare rules are always those of
// its stored copy, never loaded again (shopping/priced-offers.service.ts). The texts are the airline's rule text the owner's
// answer of 2026-12-21 keeps ("(i) Readable, terms unknown (Recommended)"); no PKFare code or error text is in the copy.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the name `withStoredPenalty`, and no texts (rather than none at all) for a copy without `penalty`.
// 2026-12-23: accepted with the owner's go for wave 93.
import type {
  NeutralConfirmedOffer,
  NeutralPricingReply,
  RequestedOffer,
  StoredPricedOfferReader,
} from "../../interface";
import { PKFARE_TRAVELLER_RULES, pkfareBookingRequirementsOf } from "./booking-requirements";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import { keptPenaltyTexts } from "./penalty";
import { decodePkfarePriceReference, priceReferenceOf, type PkfarePriceReference } from "./price-reference";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The copy of a PrecisePricing answer's `data` that a priced offer stores (see the file header), or `undefined` when its
 * solution cannot be copied (no solution, or one that names a flight or a segment the answer lacks).
 */
export function storedPricingAnswerOf(data: unknown): { readonly solution: JsonObject } | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  const solution = storedSolutionOf(data["solution"], shoppingIndexOf(data));
  return solution === undefined ? undefined : { solution };
}

/** What a priced offer stores of a Penalty answer that can be read (OBE-164): the kept texts, nothing else. */
export interface StoredPenalty {
  readonly penalties: readonly string[];
}

/**
 * The copy a pricing stored as a priced offer stores (see the file header, OBE-164): the solution's copy and, beside it,
 * Penalty's kept texts (penalty.ts `readablePenaltyTexts`).
 */
export function withStoredPenalty(
  stored: { readonly solution: JsonObject },
  texts: readonly string[],
): { readonly solution: JsonObject; readonly penalty: StoredPenalty } {
  return { solution: stored.solution, penalty: { penalties: [...texts] } };
}

/**
 * A stored (or fresh) copy, read leniently: never throws, and a copy without a solution confirms nothing. Its booking
 * requirements are PreciseBooking's (booking-requirements.ts; OBE-163), and its fare rules' texts Penalty's kept texts,
 * none for a copy without them (OBE-164).
 */
export function readPkfarePricingReply(body: unknown): NeutralPricingReply {
  const solution = isRecord(body) ? body["solution"] : undefined;
  const penalty = isRecord(body) ? body["penalty"] : undefined;
  return {
    data: isRecord(solution) ? { solution } : {},
    flightOffers: isRecord(solution) ? [solution] : [],
    bookingRequirements: pkfareBookingRequirementsOf(solution),
    included: {},
    dictionaries: undefined,
    warnings: undefined,
    fareRuleTexts: keptPenaltyTexts(isRecord(penalty) ? penalty["penalties"] : undefined),
  };
}

/** The same segments in the same journeys for the same travellers (see the file header); booking codes may differ. */
export function confirmsOffer(requested: PkfarePriceReference, answered: PkfarePriceReference): boolean {
  if (
    requested.adults !== answered.adults ||
    requested.children !== answered.children ||
    requested.infants !== answered.infants
  ) {
    return false;
  }
  const asked = Object.entries(requested.journeys);
  const given = Object.entries(answered.journeys);
  return (
    asked.length === given.length &&
    asked.every(([name, segments], index) => {
      const [givenName, givenSegments] = given[index] ?? [];
      return (
        name === givenName &&
        givenSegments !== undefined &&
        segments.length === givenSegments.length &&
        segments.every((segment, position) => {
          const other = givenSegments[position];
          return (
            other !== undefined &&
            segment.airline === other.airline &&
            segment.flightNum === other.flightNum &&
            segment.departure === other.departure &&
            segment.arrival === other.arrival &&
            segment.departureDate === other.departureDate &&
            segment.departureTime === other.departureTime
          );
        })
      );
    })
  );
}

/**
 * The confirmed offer of `requested` (one offer) in the answer's solutions, or `undefined` when the answer cannot be
 * read or does not confirm it (see the file header): such an answer cannot be stored as a priced offer.
 */
export function confirmedPkfareOffersOf(
  requested: readonly RequestedOffer[],
  flightOffers: readonly unknown[],
): NeutralConfirmedOffer[] | undefined {
  const [offer] = requested;
  const [payload] = flightOffers;
  if (requested.length !== 1 || offer === undefined || flightOffers.length !== 1) {
    return undefined;
  }
  const asked = decodePkfarePriceReference(offer.supplierOfferRef);
  const parsed = readPkfareOffer(payload);
  const answered = priceReferenceOf(payload);
  if (
    asked === undefined ||
    parsed === undefined ||
    answered === undefined ||
    parsed.price.currency !== offer.currency ||
    !confirmsOffer(asked, answered)
  ) {
    return undefined;
  }
  return [{ offerId: offer.id, supplierOfferRef: offer.supplierOfferRef, payload, parsed }];
}

/** The pure reader of a PKFare pricing answer (`priced_offers.response`, or a fresh PrecisePricing answer's copy). */
export const PKFARE_PRICED_OFFER_READER: StoredPricedOfferReader = Object.freeze({
  readPricingReply: readPkfarePricingReply,
  confirmedOffers: (requested: readonly RequestedOffer[], reply: NeutralPricingReply) =>
    confirmedPkfareOffersOf(requested, reply.flightOffers),
  travellerRules: PKFARE_TRAVELLER_RULES,
});
