// The readers of stored supplier data (OBE-118; multi-supplier plan §4.1 and §4.2, OADR-0019 item 8): one pure
// look-up from a row's `supplier` (flight_offers, priced_offers; OBE-113) to the offer reader of its adapter. No I/O,
// no clock, no injection, so it works wherever a row is read, and business code reads stored offers through it
// without importing an adapter (X-060 step 1).
//
// - A site that holds a row dispatches by the row's supplier (`readStoredOffer`, `offerReaderOf`). A supplier
//   without a reader is an internal error, never read with another reader.
// - A site that reads an Amadeus answer or order without such a row asks for the Amadeus reader through
//   `amadeusOfferReader`, a guard that refuses the data of any other supplier with an internal error. 2026-11-29
//   (OBE-127): `readCreatedOrder` no longer asks it: it moved into the Amadeus adapter's order reader, whose guard is
//   written in place there, with the same message.
//
// Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change
// it: this folder's name, the names `AMADEUS_SUPPLIER`, `offerReaderOf`, `readStoredOffer` and `amadeusOfferReader`,
// both refusals as a plain `Error` (`500 INTERNAL_ERROR` at the edge, its message hidden) with the messages below, and
// the data each guard checks (the source a search answer is stored under, an upsell's base offer, reconcile's priced
// offer, and for the order sites their caller's supplier). 2026-11-29: accepted with the owner's go for wave 74 ("keep
// the proposals").
//
// OBE-119 adds the priced-offer readers here, and OBE-134 the readers of booking snapshots.
//
// 2026-11-29 (OBE-119): the priced-offer readers joined. A priced offer's answer (`priced_offers.response`, or a fresh
// pricing answer for a priced offer) is read by the priced-offer reader of the priced offer's supplier
// (`pricedOfferReaderOf`): the row's `supplier` where the site holds the row, else the supplier that comes with the
// answer (the priced offer it re-prices, or the offers it prices). None falls back to a default, and a supplier without
// a reader is an internal error, never read with another reader. Proposed (lead), made after the owner's go for wave 74
// and named in the wave's report, where the owner may change it: the name `pricedOfferReaderOf` and its refusal as a
// plain `Error` with the message below.
import { AMADEUS_OFFER_READER } from "../adapters/amadeus/offer-reader";
import { AMADEUS_PRICED_OFFER_READER } from "../adapters/amadeus/priced-offer-reader";
import type { NeutralOffer, StoredOfferReader, StoredPricedOfferReader } from "../interface";

/** The supplier an Amadeus row names: the default of the rows' `supplier` (OBE-113). */
export const AMADEUS_SUPPLIER = "amadeus";

/** Supplier → the pure reader of its stored offers. */
const OFFER_READERS: ReadonlyMap<string, StoredOfferReader> = new Map([
  [AMADEUS_SUPPLIER, AMADEUS_OFFER_READER],
]);

/** Supplier → the pure reader of its priced offers' answers. */
const PRICED_OFFER_READERS: ReadonlyMap<string, StoredPricedOfferReader> = new Map([
  [AMADEUS_SUPPLIER, AMADEUS_PRICED_OFFER_READER],
]);

/** The offer reader of `supplier`; a supplier without one is an internal error, never read with another reader. */
export function offerReaderOf(supplier: string): StoredOfferReader {
  const reader = OFFER_READERS.get(supplier);
  if (reader === undefined) {
    throw new Error(`no offer reader reads the supplier ${JSON.stringify(supplier)}`);
  }
  return reader;
}

/**
 * A stored offer's payload read by the reader of the row's supplier: the neutral offer, or `undefined` when the
 * payload cannot be read. A row whose supplier has no reader is an internal error.
 */
export function readStoredOffer(row: {
  readonly supplier: string;
  readonly payload: unknown;
}): NeutralOffer | undefined {
  return offerReaderOf(row.supplier).readOffer(row.payload);
}

/**
 * The Amadeus offer reader, for a site that reads an Amadeus answer or order: `supplier` is the supplier of the data
 * the site reads (its row's where one is in reach, else its caller's). Another supplier's data is refused with an
 * internal error, never read as Amadeus data.
 */
export function amadeusOfferReader(supplier: string): StoredOfferReader {
  if (supplier !== AMADEUS_SUPPLIER) {
    throw new Error(`the data of the supplier ${JSON.stringify(supplier)} is not read as Amadeus data`);
  }
  return offerReaderOf(AMADEUS_SUPPLIER);
}

/**
 * The priced-offer reader of `supplier`, the supplier of the priced offer whose answer a site reads; a supplier without
 * one is an internal error, never read with another reader.
 */
export function pricedOfferReaderOf(supplier: string): StoredPricedOfferReader {
  const reader = PRICED_OFFER_READERS.get(supplier);
  if (reader === undefined) {
    throw new Error(`no priced-offer reader reads the supplier ${JSON.stringify(supplier)}`);
  }
  return reader;
}
