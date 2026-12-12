// The capabilities of a booking's source as the customer's allowed actions read them (OBE-156; multi-supplier plan
// §4.2, plan key OS-11; OADR-0019 item 9): the declaration of the adapter that the engine routes the booking's row to
// (its `supplier`, and its `supply_id` when it has one), or `null` for a row without a known source, which every rule
// of allowed-actions.ts reads as a missing capability. One place for the services that build a booking's allowed
// actions (customer-bookings.service.ts, booking-changes.service.ts), so they never read another declaration than the
// booking's own and never test a supplier's name. Proposed (lead), made after the owner's go for wave 83 and named in the
// wave's report, where the owner may change it: the file and its name.
// 2026-12-10: accepted with the owner's go for wave 84.
import { UnknownSourceError, type RowSource, type SupplyEngine } from "../supply/engine";
import type { SupplierCapabilities } from "../supply/interface";

/** The declaration of the row's source, or `null` when the engine knows no source for the row. */
export function sourceCapabilitiesOf(
  engine: Pick<SupplyEngine, "capabilitiesOf">,
  row: RowSource,
): SupplierCapabilities | null {
  try {
    return engine.capabilitiesOf(row);
  } catch (error) {
    if (error instanceof UnknownSourceError) {
      return null;
    }
    throw error;
  }
}
