// Routing by row (OBE-114, its step 2; multi-supplier plan §4.1; OADR-0019 item 8). Search goes to every source of the
// registry; any other action takes the source that its caller read from the offer or booking row (`supplier` of
// flight_offers, priced_offers and bookings; OBE-113, OBE-125). A row without a source, or with a supplier that has
// no registered adapter, is refused before any hook and any adapter step (`unknown-source-refused`): the engine never
// falls back to another source. The registry answers which adapter serves a supplier; a switched-off source is the
// adapter's and the connection's concern at the call, so servicing an existing booking is never refused here.
//
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the typed refusal `UnknownSourceError` (an internal error, `500 INTERNAL_ERROR` if nothing catches it, as the
// registry's `UnknownSupplierError`) with `supplier: null` for a row without a source, and `RowSource`. 2026-11-29:
// accepted with the owner's go for wave 75 ("keep the proposals").
import {
  UnknownSupplierError,
  type RegisteredAdapter,
  type SupplyRegistry,
} from "../registry/supply-registry";
import type { HookSource } from "./hooks";

/** What the engine needs of the registry. */
export type SourceDirectory = Pick<SupplyRegistry, "sources" | "adapter">;

/** The source a caller read from an offer or booking row. */
export interface RowSource {
  /** The row's `supplier`; `null` or absent for a row without a source. */
  readonly supplier: string | null | undefined;
  /** The row's `supply_id`, when it has one (OBE-147 writes it). */
  readonly supplyId?: string | null | undefined;
}

/** The typed refusal of a row without a source or with an unknown one (`unknown-source-refused`). */
export class UnknownSourceError extends Error {
  override readonly name = "UnknownSourceError";

  constructor(readonly supplier: string | null) {
    super(
      supplier === null
        ? "The row names no supply source"
        : `No supplier adapter is registered for the row's source ${JSON.stringify(supplier)}`,
    );
  }
}

/** The source of `row` and the adapter registered for it; `UnknownSourceError` when there is none. */
export function routeByRow(
  directory: SourceDirectory,
  row: RowSource,
): { readonly source: HookSource; readonly adapter: RegisteredAdapter } {
  const { supplier } = row;
  if (typeof supplier !== "string" || supplier === "") {
    throw new UnknownSourceError(null);
  }
  let adapter: RegisteredAdapter;
  try {
    adapter = directory.adapter(supplier);
  } catch (error) {
    if (error instanceof UnknownSupplierError) {
      throw new UnknownSourceError(supplier);
    }
    throw error;
  }
  return { source: Object.freeze({ supplier, supplyId: row.supplyId ?? null }), adapter };
}
