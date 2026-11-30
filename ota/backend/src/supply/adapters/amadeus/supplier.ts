// The supplier the Amadeus adapter serves (OBE-134): the value of a row's `supplier` (and of
// `supplier_requests.provider`). It has a file of its own so that the adapter's files that guard their data with it
// (order-reader.ts) need not import amadeus.adapter.ts, which imports them since the adapter has its Read order call
// (read-order-call.ts): such an import cycle would break Nest's injection at run time. amadeus.adapter.ts exports it
// as before. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner
// may change it: this file and its name. 2026-11-30: accepted with the owner's go for wave 76 ("start the next
// development wave").

/** The supplier the Amadeus adapter serves. */
export const AMADEUS_SUPPLIER = "amadeus";
