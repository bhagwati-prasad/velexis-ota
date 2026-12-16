// The supplier the PKFare adapter serves (OBE-160; multi-supplier plan §4.2, ADR-0030 items 1 and 13): the value of a
// row's `supplier` (`flight_offers`, `flight_search_sources`) for a PKFare source, the key of its adapter in the supply
// registry (src/supply/registry/supply-registry.ts) and of its offer reader in the look-up of src/supply/readers/. It is
// the same text as the call log's provider (`PKFARE_PROVIDER` of pkfare.client.ts, OBE-159). A file of its own, as the
// Amadeus adapter's supplier.ts, so the pure readers import it without the adapter's calls.

/** The supplier of every PKFare row: `pkfare`. */
export const PKFARE_SUPPLIER = "pkfare";
