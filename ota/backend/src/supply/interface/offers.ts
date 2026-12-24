// The neutral offer and the neutral priced offer (multi-supplier plan §4.1 and §4.2; OBE-110). An adapter reads its
// supplier's offers into these shapes; business code reads them and never the supplier's payload, which only the
// adapter's own reader opens.
//
// The neutral offer has the members of today's `ParsedOffer` (shopping/offers.mapper.ts), with `supplierOfferRef`, an
// opaque text that the adapter chooses, in place of the supplier's own offer id. The neutral priced offer builds on
// it: the confirmed offers of a pricing answer, each with its reference and its reading. The mappers keep their own
// types until OBE-118 and OBE-119 move them onto these; offers.test.ts proves that the shapes match member for member.
// 2026-11-29: since OBE-118 the offer mapper's `ParsedOffer` is `NeutralOffer`; the priced-offer mapper keeps its own
// types until OBE-119. 2026-11-29 (OBE-119): the priced-offer mapper's `PricingReply` and `ConfirmedOffer` are
// `NeutralPricingReply` and `NeutralConfirmedOffer`, which the priced-offer reader of a priced offer's supplier
// answers (src/supply/readers/, each adapter's `priced-offer-reader.ts`), and a confirmed offer is named by its
// supplier offer reference. Types only. Codes are those of the public contract (`@velexis/api-types`),
// not a supplier's.
// 2026-12-19 (OBE-192): a confirmed offer may carry the Velexis price rule that changed its price at Price's
// post-action point (`priceRule`, `OfferPriceRule`), which only the engine answers; a reader never does.
// 2026-12-22 (OBE-164; the lead's ruling (e) of the block's note of 2026-12-22): a pricing reply may carry the texts of
// the fare rules that a source answers with its priced offer (`fareRuleTexts`), an optional member that only such a
// source's priced-offer reader fills, so no other reader or adapter changes; the priced-offer mapper and service tell
// such a reply by that member, never by a supplier's name. Proposed (lead), made after the owner's go for wave 92 and
// named in the wave's report, where the owner may change it: the member's name and its meaning when it is empty.
// 2026-12-23: accepted with the owner's go for wave 93.
import type { components } from "@velexis/api-types";

type Schemas = components["schemas"];
type JsonObject = Record<string, unknown>;

/** The content type of an offer, as the contract's `FlightOffer.source` gives it (ADR-0030 item 17). */
export type OfferContentType = Schemas["FlightOffer"]["source"];

/** A cabin, as the contract's fare detail of a segment gives it. */
export type CabinClass = NonNullable<Schemas["SegmentFareDetail"]["cabin"]>;

/** A traveller type, as the contract's traveller pricing gives it. */
export type TravellerType = Schemas["OfferTravelerPricing"]["travelerType"];

export interface NeutralEndpoint {
  readonly iataCode: string;
  readonly terminal: string | null;
  /** `YYYY-MM-DDTHH:MM:SS`, local time of the airport. */
  readonly at: string;
}

export interface NeutralSegment {
  /** The segment's id within its offer, as the supplier numbers it. */
  readonly id: string;
  readonly departure: NeutralEndpoint;
  readonly arrival: NeutralEndpoint;
  readonly carrierCode: string;
  readonly number: string;
  readonly operatingCarrier: string | null;
  readonly aircraft: string | null;
  /** ISO 8601 duration, `null` when the supplier gave none. */
  readonly duration: string | null;
  readonly durationMinutes: number | null;
  readonly numberOfStops: number;
  readonly stops: readonly JsonObject[];
  readonly co2Emissions: readonly JsonObject[];
  readonly blacklistedInEU: boolean | undefined;
}

export interface NeutralItinerary {
  readonly duration: string | null;
  readonly durationMinutes: number;
  readonly segments: readonly NeutralSegment[];
}

export interface NeutralBags {
  readonly quantity: number | null;
  readonly weight: number | null;
  readonly weightUnit: string | null;
}

export interface NeutralFareDetail {
  readonly segmentId: string;
  readonly cabin: CabinClass | null;
  readonly fareBasis: string | null;
  readonly brandedFare: string | null;
  readonly brandedFareLabel: string | null;
  readonly bookingClass: string | null;
  readonly isAllotment: boolean | undefined;
  readonly checkedBags: NeutralBags | null;
  readonly cabinBags: NeutralBags | null;
  readonly amenities: readonly JsonObject[];
}

export interface NeutralTravellerPricing {
  /** The traveller's id within the offer, used by pricing, extras and checkout. */
  readonly travelerId: string;
  readonly travelerType: TravellerType;
  readonly fareOption: string;
  readonly associatedAdultId: string | null;
  /** Net traveller total (taxes included), a decimal string; `null` when the supplier gave none. */
  readonly total: string | null;
  readonly base: string | null;
  readonly taxes: ReadonlyArray<{ readonly code: string; readonly amount: string }>;
  readonly fareDetails: readonly NeutralFareDetail[];
}

export interface NeutralFee {
  readonly type: string;
  readonly amount: string;
}

/** Net amounts as decimal strings, never a JavaScript number. */
export interface NeutralPrice {
  readonly currency: string;
  /** Base + taxes + supplier fees (net). */
  readonly total: string;
  readonly base: string;
  /** `total` + additional services (net); `total` when the supplier gave none. */
  readonly grandTotal: string;
  readonly fees: readonly NeutralFee[];
}

/** A checked, normalised reading of a supplier's offer. */
export interface NeutralOffer {
  /** The supplier offer reference: an opaque text that the adapter chooses and alone reads. */
  readonly supplierOfferRef: string;
  readonly source: OfferContentType;
  readonly itineraries: readonly NeutralItinerary[];
  readonly travelerPricings: readonly NeutralTravellerPricing[];
  readonly price: NeutralPrice;
  readonly validatingAirlineCodes: readonly string[];
  readonly lastTicketingDate: string | null;
  readonly lastTicketingDateTime: string | null;
  readonly numberOfBookableSeats: number | null;
  readonly instantTicketingRequired: boolean;
  readonly paymentCardRequired: boolean | undefined;
  readonly oneWay: boolean | undefined;
  readonly isUpsellOffer: boolean | undefined;
  /** The supplier offer references of this offer's upsell offers, from the same answer. */
  readonly upsellFlightOfferIds: readonly string[];
  /** Known refundability from the fare rules or the branded-fare amenities, `null` when unknown. */
  readonly refundable: boolean | null;
  readonly changeable: boolean | null;
}

/** A pricing answer, stored or fresh, read leniently: what the adapter's priced-offer reader answers. */
export interface NeutralPricingReply {
  /** The answer's data, as answered. */
  readonly data: JsonObject;
  /** The confirmed offers' payloads, opaque: the adapter's reader reads them. */
  readonly flightOffers: readonly unknown[];
  /**
   * What the source needs of the travellers and contacts at booking: the contact flags and the flags per traveller (by
   * its id in the confirmed offers) in the member names of the public contract's `PricingBookingRequirements`, and any
   * 3-D Secure requirement as `{ flightOfferIds, is3dsAuthenticationRequired }`, its offers named by their supplier
   * offer references (the contract's `offerIds` are the OTA's ids). The answer's own when it carries them so, else
   * built by the adapter's reader from the answer (2026-12-18, OBE-163); `undefined` when there are none. The checkout
   * copies only the contract's members (shopping/priced-offers.mapper.ts `bookingRequirementsOf`).
   */
  readonly bookingRequirements: unknown;
  /** Data of the answer beside its offers (extras, fare rules), `{}` when absent. */
  readonly included: JsonObject;
  readonly dictionaries: unknown;
  readonly warnings: unknown;
  /**
   * The texts of the fare rules a source answers with its priced offer itself, from a call of its own after the price
   * (2026-12-22, OBE-164), as the source gave them and in its order: the priced offer's fare rules are then those texts,
   * whatever the answer's `included` holds, and none when the stored answer holds none. Only such a source's reader
   * fills it; `undefined` for a source whose fare rules come from the pricing answer's own data or a later load.
   */
  readonly fareRuleTexts?: readonly string[] | undefined;
}

/**
 * The Velexis price rule that changed an offer's price at a post-action point of Search or Price (OBE-192), as the
 * engine answers it beside the offer: the rule's id and version (`rule:<id>@<version>`, the text of OBE-190's reasons)
 * and the source's own `grandTotal` before the hooks. The services store the adjustment (the offer's net total less
 * that `grandTotal`) and a priced offer's pins from it; no answer of the API returns it.
 */
export interface OfferPriceRule {
  readonly rule: `rule:${string}@${number}`;
  readonly sourceGrandTotal: string;
}

/** One offer of a priced offer, as its supplier confirmed it. */
export interface NeutralConfirmedOffer {
  /** `off_…`: the stored offer that was priced. */
  readonly offerId: string;
  readonly supplierOfferRef: string;
  /** The confirmed payload, opaque: only the adapter's reader opens it. */
  readonly payload: unknown;
  readonly parsed: NeutralOffer;
  /**
   * The price rule that changed `parsed`'s price at Price's post-action point (OBE-192), which the engine answers;
   * absent when no rule changed it, and in every reader's answer.
   */
  readonly priceRule?: OfferPriceRule | undefined;
}

/** A priced offer: the confirmed offers in the order of the request, and the answer they came in. */
export interface NeutralPricedOffer {
  readonly offers: readonly NeutralConfirmedOffer[];
  readonly reply: NeutralPricingReply;
}
