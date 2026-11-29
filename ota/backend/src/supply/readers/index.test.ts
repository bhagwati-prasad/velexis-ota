// Unit tests of the look-up of src/supply/readers (OBE-118): a row's supplier picks its offer reader, a supplier
// without one is an internal error, never read with another reader, and the Amadeus-only guard refuses the data of any
// other supplier. The fake supplier (test/supply/fake-adapter.ts) has no reader in the look-up. The module is pure:
// it imports the interface's types and the adapters' pure readers only. 2026-11-29 (OBE-119): the priced-offer readers
// joined the look-up (`pricedOfferReaderOf`), so the module imports the Amadeus priced-offer reader too (ruling T: the
// expected import list changes by design).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeAdapter, FAKE_SUPPLIER } from "../../../test/supply/fake-adapter";
import { APP_DIR } from "../../config";
import { AMADEUS_OFFER_READER } from "../adapters/amadeus/offer-reader";
import { AMADEUS_PRICED_OFFER_READER } from "../adapters/amadeus/priced-offer-reader";
import {
  AMADEUS_SUPPLIER,
  amadeusOfferReader,
  offerReaderOf,
  pricedOfferReaderOf,
  readStoredOffer,
} from "./index";

/** The first offer of the stub's recorded Flight Offers Search answer. */
const AMADEUS_PAYLOAD = (
  JSON.parse(
    readFileSync(
      join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures", "flight-offers-search", "success.json"),
      "utf8",
    ),
  ) as { body: { data: Array<{ id: string }> } }
).body.data[0];

describe("the look-up from a row's supplier to its offer reader", () => {
  it("answers the Amadeus reader for an Amadeus row [OBE-118 AC1]", () => {
    expect(AMADEUS_SUPPLIER).toBe("amadeus");
    expect(offerReaderOf(AMADEUS_SUPPLIER)).toBe(AMADEUS_OFFER_READER);
    expect(readStoredOffer({ supplier: "amadeus", payload: AMADEUS_PAYLOAD })?.supplierOfferRef).toBe(
      AMADEUS_PAYLOAD?.id,
    );
  });

  it("refuses a supplier without a reader, whatever the payload: never another supplier's reader [OBE-118 AC1]", () => {
    const fake = new FakeAdapter();
    const fakePayload = fake.payloadOf(
      readStoredOffer({ supplier: "amadeus", payload: AMADEUS_PAYLOAD }) ?? fail(),
    );
    for (const supplier of [FAKE_SUPPLIER, "pkfare", "", "Amadeus"]) {
      expect(() => offerReaderOf(supplier)).toThrow(
        `no offer reader reads the supplier ${JSON.stringify(supplier)}`,
      );
      expect(() => readStoredOffer({ supplier, payload: AMADEUS_PAYLOAD })).toThrow("no offer reader");
      expect(() => readStoredOffer({ supplier, payload: fakePayload })).toThrow("no offer reader");
    }
  });
});

describe("the look-up from a priced offer's supplier to its priced-offer reader", () => {
  it("answers the Amadeus priced-offer reader for an Amadeus priced offer [OBE-119 AC1]", () => {
    expect(pricedOfferReaderOf(AMADEUS_SUPPLIER)).toBe(AMADEUS_PRICED_OFFER_READER);
    expect(
      pricedOfferReaderOf("amadeus").readPricingReply({ data: { flightOffers: [AMADEUS_PAYLOAD] } }),
    ).toEqual(expect.objectContaining({ flightOffers: [AMADEUS_PAYLOAD] }));
  });

  it("refuses a supplier without a priced-offer reader: never another supplier's reader [OBE-119 AC1]", () => {
    for (const supplier of [FAKE_SUPPLIER, "pkfare", "", "Amadeus"]) {
      expect(() => pricedOfferReaderOf(supplier)).toThrow(
        `no priced-offer reader reads the supplier ${JSON.stringify(supplier)}`,
      );
    }
  });
});

describe("the guard of the Amadeus-only sites", () => {
  it("answers the Amadeus reader for Amadeus data and refuses any other supplier's [OBE-118 AC1]", () => {
    expect(amadeusOfferReader(AMADEUS_SUPPLIER)).toBe(AMADEUS_OFFER_READER);
    for (const supplier of [FAKE_SUPPLIER, "pkfare", "", "AMADEUS"]) {
      expect(() => amadeusOfferReader(supplier)).toThrow(
        `the data of the supplier ${JSON.stringify(supplier)} is not read as Amadeus data`,
      );
    }
  });
});

describe("the module", () => {
  it("is pure: it imports the interface's types and the adapters' readers, nothing else [OBE-118 AC1]", () => {
    const source = readFileSync(join(__dirname, "index.ts"), "utf8");
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)].map((match) => [
      match[1] === undefined ? "value" : "type",
      match[2],
    ]);
    expect(imports).toEqual([
      ["value", "../adapters/amadeus/offer-reader"],
      ["value", "../adapters/amadeus/priced-offer-reader"],
      ["type", "../interface"],
    ]);
  });
});

function fail(): never {
  throw new Error("the recorded offer cannot be read");
}
