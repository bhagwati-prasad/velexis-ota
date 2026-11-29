// Unit tests of the stored offer's reading in the offers service (OBE-118; offers.service.ts `parsedOfferOf`): the
// reader of the row's supplier reads the payload, and a row of a supplier without a reader is an internal error.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_SUPPLIER } from "../../test/supply/fake-adapter";
import { APP_DIR } from "../config";
import type { OfferRow } from "./offers.repository";
import { parsedOfferOf } from "./offers.service";

/** The first offer of the stub's recorded Flight Offers Search answer. */
const PAYLOAD = (
  JSON.parse(
    readFileSync(
      join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures", "flight-offers-search", "success.json"),
      "utf8",
    ),
  ) as { body: { data: Array<{ id: string }> } }
).body.data[0];

/** A stored offer row of `supplier` holding the recorded Amadeus offer. */
function rowOf(supplier: string): OfferRow {
  return { id: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A", supplier, payload: PAYLOAD } as unknown as OfferRow;
}

describe("a stored offer's reading", () => {
  it("reads the row through the reader of its supplier, and refuses a row of the fake supplier [OBE-118 AC1]", () => {
    expect(parsedOfferOf(rowOf("amadeus")).supplierOfferRef).toBe(PAYLOAD?.id);
    // The fake's row holds an Amadeus payload that the Amadeus reader would read: only the dispatch refuses it.
    expect(() => parsedOfferOf(rowOf(FAKE_SUPPLIER))).toThrow('no offer reader reads the supplier "fake"');
  });
});
