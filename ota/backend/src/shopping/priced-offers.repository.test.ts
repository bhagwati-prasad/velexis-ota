// Unit tests of the atomic step that uses a priced offer's price reference once (OBE-162 step 7 and step 8's unit test of
// the atomic step; priced-offers.repository.ts `consumePriceReference`): one UPDATE in the caller's transaction that sets
// `consumed_at` and `updated_at` to the caller's time only where the id matches, `consumed_at` is null and
// `supplier_valid_until` is later than that time, and that answers whether this caller set it. The transaction is a
// double that records the query it is given and answers a number of updated rows; PostgreSQL itself (one caller of two
// gets it, a consumed or expired reference refused) is proven by test/integration/migrations/tenant-0015.int.test.ts and
// test/integration/supply/pkfare-pricing.int.test.ts.
//
// 2026-12-18 (OBE-165 step 5 and acceptance 3; priced-offers.repository.ts): `insert` refuses a priced offer of a source
// paid from a supplier balance without its expected debit, its currency or the supplier's fee, by throwing before any
// statement, and writes a priced offer of a source the agency pays without them, as before; and the three columns are
// named by no file of src/ but this repository and the service that builds the row, so no read can answer them (as
// OBE-168's test finds no other writer of its columns, OADR-0020 item 9). The transaction double records the insert it
// is given; PostgreSQL itself (the columns stored, and in no answer) is proven by
// test/integration/migrations/tenant-0016.int.test.ts and test/integration/supply/pkfare-expected-debit.int.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../config";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { PricedOffersRepository, type PricedOfferInsert } from "./priced-offers.repository";

const NOW = new Date("2027-01-10T08:00:00Z");
const PRICED_ID = "prc_01JA4CB2E7G1J4L6N9Q2S5U8W1";

/** A transaction double: the one UPDATE it is asked for, and how many rows it answers updated. */
function transaction(updated: bigint) {
  const query: { table?: string; set?: unknown; where: unknown[][]; executed: number } = {
    where: [],
    executed: 0,
  };
  const builder = {
    set(values: unknown) {
      query.set = values;
      return builder;
    },
    where(...args: unknown[]) {
      query.where.push(args);
      return builder;
    },
    executeTakeFirst() {
      query.executed += 1;
      return Promise.resolve({ numUpdatedRows: updated });
    },
  };
  const trx = {
    updateTable(table: string) {
      query.table = table;
      return builder;
    },
  };
  return { trx: trx as unknown as TenantTransaction, query };
}

describe("PricedOffersRepository.consumePriceReference [OBE-162 AC4]", () => {
  it("sets consumed_at and updated_at to the caller's time, only where the reference is unused and still holds", async () => {
    const { trx, query } = transaction(1n);

    expect(await new PricedOffersRepository().consumePriceReference(trx, PRICED_ID, NOW)).toBe(true);

    expect(query).toEqual({
      table: "priced_offers",
      set: { consumed_at: NOW, updated_at: NOW },
      where: [
        ["id", "=", PRICED_ID],
        ["consumed_at", "is", null],
        ["supplier_valid_until", ">", NOW],
      ],
      executed: 1,
    });
  });

  it("answers false when no row was set: used, expired, without a validity, or no such priced offer", async () => {
    const { trx, query } = transaction(0n);
    expect(await new PricedOffersRepository().consumePriceReference(trx, PRICED_ID, NOW)).toBe(false);
    expect(query.executed).toBe(1);
  });
});

// ---- OBE-165: the expected debit ----------------------------------------------------------------------------------

/** A transaction double for `insert`: the rows it is asked to insert, by table. */
function insertTransaction() {
  const inserted: Array<{ table: string; values: unknown }> = [];
  const trx = {
    insertInto(table: string) {
      return {
        values(values: unknown) {
          return {
            execute() {
              inserted.push({ table, values });
              return Promise.resolve([]);
            },
          };
        },
      };
    },
  };
  return { trx: trx as unknown as TenantTransaction, inserted };
}

const SOURCE = { supplier: "pkfare", supplyId: "sup_7K2M4P6R8T0V2X4Z" };
const BALANCE = { paidFromSupplierBalance: true } as const;
const AGENCY = { paidFromSupplierBalance: false } as const;
/** The debit of the recorded PrecisePricing answer of the search's price: 65.42 USD, with a fee of 0. */
const DEBIT = { expected_debit_amount: "65.42", expected_debit_currency: "USD", supplier_fee_amount: "0.00" };

/** A priced offer as the service gives it to `insert`, with `debit`'s columns. */
function row(debit: Partial<Record<keyof typeof DEBIT, string | null>> = DEBIT): PricedOfferInsert {
  return {
    id: PRICED_ID,
    environment: "test",
    offer_id: "off_01JA4CB2E7G1J4L6N9Q2S5U8W1",
    offer_ids: ["off_01JA4CB2E7G1J4L6N9Q2S5U8W1"],
    amadeus_request: null,
    response: JSON.stringify({ solution: {}, velexis: { version: 2 } }),
    currency: "USD",
    net_total: "65.42",
    markup_amount: "6.54",
    selling_total: "71.96",
    expires_at: NOW,
    ...debit,
  };
}

describe("PricedOffersRepository.insert and the expected debit [OBE-165 AC3]", () => {
  it("[OBE-165 AC3] writes a priced offer of a source paid from a supplier balance with its debit, its currency and the fee", async () => {
    const { trx, inserted } = insertTransaction();

    await new PricedOffersRepository().insert(trx, SOURCE, row(), BALANCE);

    expect(inserted).toEqual([
      { table: "priced_offers", values: { ...row(), supplier: "pkfare", supply_id: SOURCE.supplyId } },
    ]);
  });

  it.each([
    ["the debit", { expected_debit_amount: null }],
    ["its currency", { expected_debit_currency: null }],
    ["the fee", { supplier_fee_amount: null }],
    ["all three", { expected_debit_amount: null, expected_debit_currency: null, supplier_fee_amount: null }],
  ] as const)(
    "[OBE-165 AC3] refuses a priced offer of a source paid from a supplier balance without %s (null or absent), before any statement",
    async (_what, missing) => {
      for (const values of [
        row({ ...DEBIT, ...missing }),
        Object.fromEntries(Object.entries(row()).filter(([key]) => !(key in missing))) as PricedOfferInsert,
      ]) {
        const { trx, inserted } = insertTransaction();

        await expect(new PricedOffersRepository().insert(trx, SOURCE, values, BALANCE)).rejects.toThrow(
          "a priced offer of a source paid from a supplier balance needs its expected debit, its currency and the fee",
        );
        expect(inserted).toEqual([]);
      }
    },
  );

  it("[OBE-165 AC3] writes a priced offer of a source the agency pays without them, as every row before 0016", async () => {
    const amadeus = { supplier: "amadeus", supplyId: null };
    const none = { expected_debit_amount: null, expected_debit_currency: null, supplier_fee_amount: null };
    for (const values of [row(none), row({})]) {
      const { trx, inserted } = insertTransaction();
      const {
        expected_debit_amount: _a,
        expected_debit_currency: _c,
        supplier_fee_amount: _f,
        ...plain
      } = row();

      await new PricedOffersRepository().insert(trx, amadeus, values, AGENCY);

      expect(inserted).toHaveLength(1);
      expect(inserted[0]?.values).toMatchObject({ ...plain, supplier: "amadeus", supply_id: null });
    }
  });
});

/** Every TypeScript file of src/ but the tests, relative to the package. */
function sourceFiles(directory = join(APP_DIR, "src")): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [relative(APP_DIR, path)] : [];
  });
}

/** A file's code without its comments (`//` to the end of the line, and `/* … *\/`). */
function codeOf(file: string): string {
  return readFileSync(join(APP_DIR, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("no answer can read the expected debit [OBE-165 AC2]", () => {
  const REPOSITORY = "src/shopping/priced-offers.repository.ts";
  const SERVICE = "src/shopping/priced-offers.service.ts";

  it("[OBE-165 AC2] names the three columns in no file of src/ but the repository and the service that builds the row", () => {
    const naming = (column: string) => sourceFiles().filter((file) => codeOf(file).includes(column));

    expect(naming("expected_debit_currency")).toEqual([REPOSITORY, SERVICE]);
    expect(naming("supplier_fee_amount")).toEqual([REPOSITORY, SERVICE]);
    // OBE-168's booking_supplier_orders has a column of the same name (tenant migration 0011), which its own repository
    // reads; that file never names priced_offers.
    const supplierOrders = "src/bookings/supplier-orders.repository.ts";
    expect(naming("expected_debit_amount").sort()).toEqual([supplierOrders, REPOSITORY, SERVICE].sort());
    expect(codeOf(supplierOrders)).not.toContain("priced_offers");
  });

  it("[OBE-165 AC2] selects every column of priced_offers nowhere, and the repository's read names its own, not the three", async () => {
    const readers = sourceFiles().filter((file) => codeOf(file).includes("priced_offers"));
    expect(readers).toContain(REPOSITORY);
    for (const file of readers) {
      expect(codeOf(file), file).not.toMatch(/selectAll\(|SELECT\s+\*|\bp\.\*/);
    }
    // byId's select list, as the transaction double records it.
    const selected: unknown[] = [];
    const builder = {
      innerJoin: () => builder,
      select: (columns: unknown) => {
        selected.push(columns);
        return builder;
      },
      where: () => builder,
      executeTakeFirst: () => Promise.resolve(undefined),
    };
    const trx = { selectFrom: () => builder } as unknown as TenantTransaction;
    await new PricedOffersRepository().byId(trx, PRICED_ID);
    expect(selected).toHaveLength(1);
    expect(JSON.stringify(selected)).not.toMatch(/expected_debit|supplier_fee/);
  });
});

// ---- OBE-170: the expected debit read back for Check payable -------------------------------------------------------

/** A transaction double for a one-row read: the table, the selection (compiled to SQL text) and the filter it gets. */
function selectTransaction(row: unknown) {
  const query: { table?: string; selected: string[]; where: unknown[][]; executed: number } = {
    selected: [],
    where: [],
    executed: 0,
  };
  const builder = {
    select(columns: ReadonlyArray<{ toOperationNode(): unknown }>) {
      for (const column of columns) {
        query.selected.push(JSON.stringify(column.toOperationNode()));
      }
      return builder;
    },
    where(...args: unknown[]) {
      query.where.push(args);
      return builder;
    },
    executeTakeFirst() {
      query.executed += 1;
      return Promise.resolve(row);
    },
  };
  const trx = {
    selectFrom(table: string) {
      query.table = table;
      return builder;
    },
  };
  return { trx: trx as unknown as TenantTransaction, query };
}

describe("PricedOffersRepository.expectedDebitOf [OBE-170 step 9]", () => {
  it("[OBE-170 AC9] reads the stored expected debit and its currency of one priced offer as text, and answers undefined without both", async () => {
    const { trx, query } = selectTransaction({ amount: "65.42", currency: "USD" });

    expect(await new PricedOffersRepository().expectedDebitOf(trx, PRICED_ID)).toEqual({
      amount: "65.42",
      currency: "USD",
    });

    // One statement: the two columns as text, by the priced offer's id, in the caller's transaction; not the fee.
    expect(query.table).toBe("priced_offers");
    expect(query.where).toEqual([["id", "=", PRICED_ID]]);
    expect(query.executed).toBe(1);
    expect(query.selected).toHaveLength(2);
    expect(query.selected[0]).toMatch(/expected_debit_amount::text/);
    expect(query.selected[0]).toMatch(/"amount"/);
    expect(query.selected[1]).toMatch(/expected_debit_currency::text/);
    expect(query.selected[1]).toMatch(/"currency"/);
    expect(query.selected.join()).not.toMatch(/supplier_fee/);

    // A priced offer of a source the agency pays (no debit), one with half of it, or no such priced offer.
    for (const row of [
      { amount: null, currency: null },
      { amount: "65.42", currency: null },
      { amount: null, currency: "USD" },
      undefined,
    ]) {
      const other = selectTransaction(row);
      expect(await new PricedOffersRepository().expectedDebitOf(other.trx, PRICED_ID)).toBeUndefined();
    }
  });
});
