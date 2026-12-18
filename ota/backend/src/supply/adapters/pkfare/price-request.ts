// The PKFare adapter's pure price request (OBE-162 step 3; multi-supplier plan §4.1 and §4.10, plan key BM6-05;
// ADR-0030 items 4 and 13; OADR-0019 item 8): the offers of a flights.price, a re-price or a load of a PKFare priced offer
// as PrecisePricing V12's request (`API Docs/API Reference/Air ticket booking APIs/PrecisePricing V12.md`, the page that
// ota/docs/suppliers/pkfare-facts.md PKF-114 names), or why none can be sent. Pure: no I/O, no clock, no injection, and
// like every file of the folder it imports no business module (X-060's rule 2).
//
// The request is built from the stored offer's complete price reference alone (`supplier_offer_ref`, OBE-161's
// price-reference.ts, read back by `decodePkfarePriceReference`), never from a Shopping answer or a cache: `pricing`
// holds, in the page's order, the reference's `journeys` (each segment with the nine members PrecisePricing requires),
// `adults`, `children`, `infants` and `solutionId` (whole, PKF-022), then the options that are not names of the offer:
//   - `cabin` "", so the booking code of each segment decides (the page: "if both 'cabin' and 'bookingCode' is valued
//     … precisePricing service would base on 'bookingCode'"), as every recorded PrecisePricing request of 2026-12-15
//     sent it;
//   - `solutionKey` when the reference holds it (the page recommends it);
//   - no `brandFare`: without it PKFare checks the brand fare cached with the `solutionId`;
//   - `multiTags` only when the reference holds tags: per tag type its codes, each with `constraintType` 1, "required
//     match" (the page: it "identifies the selected Shopping product for non-direct pricing"). No recorded request
//     carried tags, so this is a reading of the page;
//   - no `returnMultiTagPrice` (it serves direct pricing only).
// The flights.price body's `travelers`, `payments` and `fareRules` and the query's `include` and `forceClass` name
// nothing PrecisePricing takes, so they are not sent (the priced offer's snapshot keeps them, as for any source).
// PrecisePricing prices one solution: a price of two PKFare offers together is refused before any call
// (`not_combinable`), and an offer whose stored reference cannot be read back (a row stored before OBE-161, whose
// reference is a bare `solutionId`) is refused before any call too (`unreadable_reference`), never guessed.
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the options above (`cabin` "", no `brandFare`, `constraintType` 1, no `returnMultiTagPrice`), the refusal of two offers,
// and the names of this file.
// 2026-12-18: accepted with the owner's go for wave 89.
import {
  decodePkfarePriceReference,
  type PkfarePriceReference,
  type PkfareReferenceSegment,
} from "./price-reference";

/** PrecisePricing V12's path of the recorded set (PKF-114; the owner's answer to (46a), 2026-12-16). */
export const PKFARE_PRECISE_PRICING_PATH = "/json/precisePricing_V12";

/** A tag of the request: its code, and how PrecisePricing applies it (1: required match). */
export interface PkfarePricingTag {
  readonly tagCode: string;
  readonly constraintType: 1;
}

/** PrecisePricing's `pricing`, in the page's order (see the file header). */
export interface PkfarePricing {
  readonly journeys: Readonly<Record<string, readonly PkfareReferenceSegment[]>>;
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  readonly solutionId: string;
  readonly cabin: "";
  readonly solutionKey?: string;
  readonly multiTags?: Readonly<Record<string, readonly PkfarePricingTag[]>>;
}

/** The body of a PrecisePricing call, without the authentication the client adds. */
export interface PkfarePricingRequest {
  readonly pricing: PkfarePricing;
}

/** What the offers of a price query give: the request to send and the reference it was built from, or why none. */
export type PkfarePricingPreparation =
  | {
      readonly kind: "prepared";
      readonly request: PkfarePricingRequest;
      /** The offer's complete price reference, decoded: the offer the answer must confirm. */
      readonly reference: PkfarePriceReference;
    }
  /** Not one offer: PrecisePricing prices one solution. */
  | { readonly kind: "not_combinable" }
  /** The stored reference is not a complete price reference (never guessed). */
  | { readonly kind: "unreadable_reference" };

/** PrecisePricing's `pricing` of a complete price reference (see the file header). */
export function precisePricingOf(reference: PkfarePriceReference): PkfarePricing {
  return {
    journeys: Object.fromEntries(
      Object.entries(reference.journeys).map(([name, segments]) => [
        name,
        segments.map((segment) => ({
          airline: segment.airline,
          flightNum: segment.flightNum,
          arrival: segment.arrival,
          arrivalDate: segment.arrivalDate,
          arrivalTime: segment.arrivalTime,
          departure: segment.departure,
          departureDate: segment.departureDate,
          departureTime: segment.departureTime,
          bookingCode: segment.bookingCode,
        })),
      ]),
    ),
    adults: reference.adults,
    children: reference.children,
    infants: reference.infants,
    solutionId: reference.solutionId,
    cabin: "",
    ...(reference.solutionKey === undefined ? {} : { solutionKey: reference.solutionKey }),
    ...(reference.multiTags === undefined
      ? {}
      : {
          multiTags: Object.fromEntries(
            Object.entries(reference.multiTags).map(([type, codes]) => [
              type,
              codes.map((tagCode): PkfarePricingTag => ({ tagCode, constraintType: 1 })),
            ]),
          ),
        }),
  };
}

/** The PrecisePricing request of the offers of a price query, by their stored references (see the file header). */
export function preparePkfarePricing(
  offers: ReadonlyArray<{ readonly supplierOfferRef: string }>,
): PkfarePricingPreparation {
  const [offer] = offers;
  if (offers.length !== 1 || offer === undefined) {
    return { kind: "not_combinable" };
  }
  const reference = decodePkfarePriceReference(offer.supplierOfferRef);
  if (reference === undefined) {
    return { kind: "unreadable_reference" };
  }
  return { kind: "prepared", request: { pricing: precisePricingOf(reference) }, reference };
}
