// The content type of an offer (OBE-153 step 4; multi-supplier plan §4.8, A10 and A28, plan key OS-08; ADR-0030 item
// 17 and its Annex A rule 2.4, accepted with the owner's go for wave 71).
//
// `FlightOffer.source` is the offer's content type, whatever the supplier (the contract's `FlightOfferSource`): `GDS`,
// `NDC`, `LCC` for low-cost content or `OTHER` for any other content; `EAC`, `LTC` and `PYTON` come only from an
// Amadeus connection of the OTA's own.
//   - A Velexis source's offer: `velexisContentTypeOf`, one pure function, where the first row that matches decides
//     (Annex A rule 2.4, which wins over the block's step 4): the supplier marks the offer as low-cost, `LCC` (the
//     neutral offer's low-cost flag, which OBE-161 adds; until then no offer carries it; 2026-12-24,
//     FIX-W93-STALE-CODE: OBE-161 added none, since low-cost content comes in a later release and no offer is flagged
//     low-cost in the first, ADR-0030 item 12 as changed on 2026-12-17, so no offer carries it in this release); the
//     supplier's value `GDS`, `GDS`; `NDC`, `NDC`; any other value, Amadeus's `EAC`, `LTC` and `PYTON` among them, or
//     none, `OTHER`. A Velexis source never answers `LTC`, `PYTON` or `EAC`: they are Amadeus's own names and would
//     name the supplier.
//   - An OTA's own source keeps its supplier's value (`contentTypeOf`).
// Velexis or own is decided by source, through OBE-148's helper (`supplySourceLabelOf`, supply-label.ts), never by a
// supplier's name. The search and the upsell read the owner of each source that answered outside the tenant transaction
// and give each offer its content type before it is priced and stored (shopping/searches.service.ts `complete`,
// shopping/upsell.service.ts `upsell`), so the stored column `flight_offers.source`, `toFlightOffer` (which answers the
// column) and the rule matcher (`offerFacts` of the offer's pricing input) see one value; a pricing compares the stored
// value too (shopping/priced-offers.service.ts `priceConfirmed`).
//
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the file and the names `velexisContentTypeOf`, `contentTypeOf`, `withContentType`, `sourceOwnersOf`, `OwnedSource`,
// `ContentTypeInput` and `VelexisContentType`; a source whose owner the helper cannot tell (`null`: no supply id, or an
// id the platform does not know) taking the Velexis mapping, so that no value Amadeus names reaches an answer unless
// the source is known to be the OTA's own; the upsell applying it too; and a pricing comparing the stored value.
// 2026-12-03: accepted with the owner's go for wave 81.
import type { OfferContentType } from "../interface";
import {
  supplySourceLabelOf,
  type SupplyIdReads,
  type SupplySourceLabel,
  type SupplyTenant,
} from "./supply-label";

/** The content types a Velexis source answers (Annex A rule 2.4). */
export type VelexisContentType = Extract<OfferContentType, "GDS" | "NDC" | "LCC" | "OTHER">;

/** What the content type of an offer is read from: its supplier's value and the supplier's low-cost mark. */
export interface ContentTypeInput {
  /** The supplier's value of the offer's content (the neutral offer's `source`), or none. */
  readonly source?: string | null | undefined;
  /**
   * The supplier marks the offer as low-cost: a flag the neutral offer does not have in this release (OBE-161 added
   * none; ADR-0030 item 12), so no production caller sets it today.
   */
  readonly lowCost?: boolean | undefined;
}

/** The content type of a Velexis source's offer: the first row of Annex A rule 2.4 that matches. */
export function velexisContentTypeOf(offer: ContentTypeInput): VelexisContentType {
  if (offer.lowCost === true) {
    return "LCC";
  }
  if (offer.source === "GDS" || offer.source === "NDC") {
    return offer.source;
  }
  return "OTHER";
}

/**
 * The content type an offer of a source is stored and answered with: the supplier's value for the OTA's own source
 * (`owner.velexis` false), the Velexis mapping for a Velexis source and for one whose owner cannot be told (`null`).
 */
export function contentTypeOf(
  offer: ContentTypeInput & { readonly source: OfferContentType },
  owner: SupplySourceLabel | null,
): OfferContentType {
  return owner !== null && !owner.velexis ? offer.source : velexisContentTypeOf(offer);
}

/** The offer with the content type of `contentTypeOf` as its `source` (the same object when it does not change). */
export function withContentType<Offer extends ContentTypeInput & { readonly source: OfferContentType }>(
  offer: Offer,
  owner: SupplySourceLabel | null,
): Offer {
  const source = contentTypeOf(offer, owner);
  return source === offer.source ? offer : { ...offer, source };
}

/** A source as the engine's answer and a stored row name it: its supplier and its supply id. */
export interface OwnedSource {
  readonly supplier: string;
  readonly supplyId: string | null;
}

/**
 * The owner of each distinct source, through OBE-148's helper (the source's supply id, its supplier, and the request's
 * tenant and environment), one platform read after the other through the 60-second cache. Called outside any tenant
 * transaction, so no platform read waits for a second connection while a tenant connection is held (the header of
 * supply-label.ts). A read that fails throws.
 */
export async function sourceOwnersOf<Source extends OwnedSource>(
  reads: SupplyIdReads,
  tenant: SupplyTenant,
  sources: Iterable<Source>,
): Promise<Map<Source, SupplySourceLabel | null>> {
  const owners = new Map<Source, SupplySourceLabel | null>();
  for (const source of new Set(sources)) {
    owners.set(
      source,
      await supplySourceLabelOf(reads, tenant.tenantId, {
        supplyId: source.supplyId,
        supplier: source.supplier,
        environment: tenant.environment,
      }),
    );
  }
  return owners;
}
