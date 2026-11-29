// Whether a booking has an order at its supplier, and that order's reference (OBE-125; multi-supplier plan §4.1 and
// §4.9, plan key E3-02; ADR-0030 items 3 and 14; OADR-0019 items 2 and 8; ota/docs/data-model.md §3.12). The one place
// of the rule, for a row (`hasSupplierOrder`, `supplierOrderRefOf`) and, as a query fragment, for SQL
// (`hasSupplierOrderSql`):
//
//   a booking has a supplier order when `supplier_order_ref` holds it, or, for an Amadeus booking without it, when
//   `amadeus_order_id` does.
//
// Tenant migration 0009 added `supplier_order_ref` and filled no row (conventions §9), and the previous release writes
// `amadeus_order_id` alone while the deploy fan-out runs, so an Amadeus booking may hold only `amadeus_order_id`. Since
// 0009 both writers of `amadeus_order_id` (`OrderRecorder.record`, the PNR import) also write `supplier_order_ref`
// (`amadeusOrderColumns`), so a new Amadeus booking holds both. The batched job of OBE-147 copies `amadeus_order_id`
// into `supplier_order_ref` of the old Amadeus bookings, and the contract step OBE-215 (M8) removes the fallback here:
// from then on the rule reads `supplier_order_ref` alone. A booking of another supplier never falls back to
// `amadeus_order_id`.
//
// Where a booking's order is sent to Amadeus, the callers send `supplierOrderRefOf`'s reference, which for every booking
// of this release is the Flight Order id; the shape of this file (the row helpers, the fragment and
// `amadeusOrderColumns`) and that use are Proposed (lead), made after the owner's go for wave 73 and named in the
// wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the
// proposals").
//
// Outside this file only the four job queries that OBE-126 rewrites still test `amadeus_order_id` for null: the
// ticketing scan (ticketing.service.ts `dueBookingIds`), the sync scan (booking-sync.service.ts `dueBookingIds`), the
// undecided cancellations (cancellation-state.ts) and the issuance after a late capture (payments.repository.ts).
// 2026-11-29 (OBE-126): none does any more. Each of the five job queries selects by `supplier`, and the four that
// test for an order use `hasSupplierOrderSql`.
import { sql } from "@velexis/db";

/** The supplier of the bookings that the previous release writes and that hold an order in `amadeus_order_id`. */
export const AMADEUS_SUPPLIER = "amadeus";

/** What the rule reads of a booking: `supplier`, `supplier_order_ref` and `amadeus_order_id`. */
export interface SupplierOrderColumns {
  readonly supplier: string;
  readonly supplierOrderRef: string | null;
  readonly amadeusOrderId: string | null;
}

/** The three columns of the rule, picked from a wider booking row (for the pure functions that weigh a booking). */
export function supplierOrderColumnsOf(row: SupplierOrderColumns): SupplierOrderColumns {
  return {
    supplier: row.supplier,
    supplierOrderRef: row.supplierOrderRef,
    amadeusOrderId: row.amadeusOrderId,
  };
}

/**
 * The reference of the booking's order at its supplier: `supplier_order_ref`, else, for an Amadeus booking, its
 * `amadeus_order_id` (the fallback that OBE-215 removes); `null` when the booking has no supplier order. For an Amadeus
 * booking it is the Flight Order id, as both writers store the same value in both columns.
 */
export function supplierOrderRefOf(row: SupplierOrderColumns): string | null {
  if (row.supplierOrderRef !== null) {
    return row.supplierOrderRef;
  }
  return row.supplier === AMADEUS_SUPPLIER ? row.amadeusOrderId : null;
}

/** The booking has an order at its supplier (see the file header). */
export function hasSupplierOrder(row: SupplierOrderColumns): boolean {
  return supplierOrderRefOf(row) !== null;
}

/**
 * `hasSupplierOrder` as a query fragment on the `bookings` row named `table` (its alias, as `b` or `bookings`): true
 * exactly when the row helper is true for that row. A where condition of Kysely, or a part of a `sql` template.
 */
export function hasSupplierOrderSql(table: string) {
  const column = (name: string) => sql.ref(`${table}.${name}`);
  return sql<boolean>`(${column("supplier_order_ref")} IS NOT NULL OR (${column("supplier")} = ${AMADEUS_SUPPLIER} AND ${column("amadeus_order_id")} IS NOT NULL))`;
}

/**
 * The order columns that a writer of an Amadeus order sets on its booking: the Flight Order id in `amadeus_order_id`
 * and, since 0009, in `supplier_order_ref` too, so that the booking has its order by the rule without the fallback.
 */
export function amadeusOrderColumns(orderId: string): {
  readonly amadeus_order_id: string;
  readonly supplier_order_ref: string;
} {
  return { amadeus_order_id: orderId, supplier_order_ref: orderId };
}
