// The rule of a booking's supplier order (OBE-125, supplier-order.ts): `supplier_order_ref`, or for an Amadeus booking
// without it `amadeus_order_id`. The query fragment runs against PostgreSQL in
// test/integration/migrations/tenant-0009.int.test.ts.
import { describe, expect, it } from "vitest";
import {
  AMADEUS_SUPPLIER,
  amadeusOrderColumns,
  hasSupplierOrder,
  supplierOrderColumnsOf,
  supplierOrderRefOf,
  type SupplierOrderColumns,
} from "./supplier-order";

const ORDER_ID = "eJzTd9f3NjIJdgMADeQCtg";
/** A made-up opaque reference of another supplier, with "+", "/" and "=". */
const OTHER_REF = "Zm9vYmFy+/=tail==";

const row = (overrides: Partial<SupplierOrderColumns> = {}): SupplierOrderColumns => ({
  supplier: AMADEUS_SUPPLIER,
  supplierOrderRef: null,
  amadeusOrderId: null,
  ...overrides,
});

describe("hasSupplierOrder and supplierOrderRefOf (OBE-125)", () => {
  it("[OBE-125 AC2] is true for an Amadeus booking that holds only amadeus_order_id, as the previous release writes it", () => {
    const previousRelease = row({ amadeusOrderId: ORDER_ID });
    expect(hasSupplierOrder(previousRelease)).toBe(true);
    expect(supplierOrderRefOf(previousRelease)).toBe(ORDER_ID);
  });

  it("[OBE-125] is true for a booking that holds only supplier_order_ref, of another supplier or of Amadeus", () => {
    const other = row({ supplier: "fake", supplierOrderRef: OTHER_REF });
    expect(hasSupplierOrder(other)).toBe(true);
    expect(supplierOrderRefOf(other)).toBe(OTHER_REF);
    const amadeus = row({ supplierOrderRef: ORDER_ID });
    expect(hasSupplierOrder(amadeus)).toBe(true);
    expect(supplierOrderRefOf(amadeus)).toBe(ORDER_ID);
  });

  it("[OBE-125] is false for a booking that holds neither column", () => {
    expect(hasSupplierOrder(row())).toBe(false);
    expect(supplierOrderRefOf(row())).toBeNull();
    expect(hasSupplierOrder(row({ supplier: "fake" }))).toBe(false);
  });

  it("[OBE-125] falls back to amadeus_order_id for an Amadeus booking only", () => {
    const other = row({ supplier: "fake", amadeusOrderId: ORDER_ID });
    expect(hasSupplierOrder(other)).toBe(false);
    expect(supplierOrderRefOf(other)).toBeNull();
  });

  it("[OBE-125] reads supplier_order_ref first when a booking holds both", () => {
    expect(supplierOrderRefOf(row({ supplierOrderRef: "the-ref", amadeusOrderId: ORDER_ID }))).toBe(
      "the-ref",
    );
  });

  it("[OBE-125] picks the three columns of the rule from a wider row", () => {
    const wide = { ...row({ supplierOrderRef: OTHER_REF, amadeusOrderId: ORDER_ID }), status: "confirmed" };
    expect(supplierOrderColumnsOf(wide)).toEqual({
      supplier: AMADEUS_SUPPLIER,
      supplierOrderRef: OTHER_REF,
      amadeusOrderId: ORDER_ID,
    });
  });
});

describe("amadeusOrderColumns (OBE-125)", () => {
  it("[OBE-125] gives a writer of an Amadeus order both columns, so the booking has its order without the fallback", () => {
    const columns = amadeusOrderColumns(ORDER_ID);
    expect(columns).toEqual({ amadeus_order_id: ORDER_ID, supplier_order_ref: ORDER_ID });
    expect(
      supplierOrderRefOf({
        supplier: "fake",
        supplierOrderRef: columns.supplier_order_ref,
        amadeusOrderId: null,
      }),
    ).toBe(ORDER_ID);
  });
});
