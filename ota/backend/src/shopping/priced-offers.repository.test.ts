// Unit tests of the atomic step that uses a priced offer's price reference once (OBE-162 step 7 and step 8's unit test of
// the atomic step; priced-offers.repository.ts `consumePriceReference`): one UPDATE in the caller's transaction that sets
// `consumed_at` and `updated_at` to the caller's time only where the id matches, `consumed_at` is null and
// `supplier_valid_until` is later than that time, and that answers whether this caller set it. The transaction is a
// double that records the query it is given and answers a number of updated rows; PostgreSQL itself (one caller of two
// gets it, a consumed or expired reference refused) is proven by test/integration/migrations/tenant-0015.int.test.ts and
// test/integration/supply/pkfare-pricing.int.test.ts.
import { describe, expect, it } from "vitest";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { PricedOffersRepository } from "./priced-offers.repository";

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
