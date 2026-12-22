// Unit tests of the look-up of src/supply/readers (OBE-118): a row's supplier picks its offer reader, a supplier
// without one is an internal error, never read with another reader, and the Amadeus-only guard refuses the data of any
// other supplier. The fake supplier (test/supply/fake-adapter.ts) has no reader in the look-up. The module is pure:
// it imports the interface's types and the adapters' pure readers only. 2026-11-29 (OBE-119): the priced-offer readers
// joined the look-up (`pricedOfferReaderOf`), so the module imports the Amadeus priced-offer reader too (ruling T: the
// expected import list changes by design). 2026-11-29 (OBE-134): the readers of booking snapshots joined the look-up
// (`orderSnapshotReaderOf`), so the module imports the Amadeus order reader too (ruling T again). OBE-160 (the owner's
// word on its Files gap, wave 87): the PKFare offer reader joins the look-up of stored offers, so the module imports it
// and `pkfare` leaves the list of suppliers without an offer reader, by design; it stays in the lists of the priced-offer
// and snapshot look-ups, which have no PKFare reader yet. 2026-12-17 (OBE-161): the PKFare reader is complete, so a
// stored PKFare row read through the look-up names its offer by the complete price reference its column holds, and an
// Amadeus row's payload or offer id is no PKFare offer or reference. 2026-12-17 (OBE-162): the PKFare priced-offer
// reader joins the look-up of priced offers, so the module imports it and `pkfare` leaves the list of suppliers without
// a priced-offer reader, by design (ruling T); it stays in the list of the snapshot look-up, which has no PKFare reader
// yet. 2026-12-22 (OBE-169, the owner's word on its Files gap, wave 92): the PKFare snapshot reader joins the look-up
// of booking snapshots, so the module imports it and `pkfare` leaves the list of suppliers without a snapshot reader,
// by design: a mis-cased `"PKFare"` takes its place, and a case of its own pins the PKFare reader.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeAdapter, FAKE_SUPPLIER } from "../../../test/supply/fake-adapter";
import { APP_DIR } from "../../config";
import { buildCreatedOrderBody } from "../../../test/builders/bookings";
import { AMADEUS_OFFER_READER } from "../adapters/amadeus/offer-reader";
import { AMADEUS_ORDER_SNAPSHOT_READER } from "../adapters/amadeus/order-reader";
import { AMADEUS_PRICED_OFFER_READER } from "../adapters/amadeus/priced-offer-reader";
import {
  PKFARE_OFFER_READER,
  PKFARE_SUPPLIER,
  shoppingIndexOf,
  storedSolutionOf,
} from "../adapters/pkfare/offer-reader";
import { decodePkfarePriceReference } from "../adapters/pkfare/price-reference";
import { PKFARE_ORDER_SNAPSHOT_READER } from "../adapters/pkfare/order-reader";
import { PKFARE_PRICED_OFFER_READER, storedPricingAnswerOf } from "../adapters/pkfare/priced-offer-reader";
import {
  AMADEUS_SUPPLIER,
  amadeusOfferReader,
  offerReaderOf,
  orderSnapshotReaderOf,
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

  it("answers the PKFare reader for a PKFare row, which reads no Amadeus payload [OBE-160]", () => {
    expect(PKFARE_SUPPLIER).toBe("pkfare");
    expect(offerReaderOf(PKFARE_SUPPLIER)).toBe(PKFARE_OFFER_READER);
    expect(readStoredOffer({ supplier: PKFARE_SUPPLIER, payload: AMADEUS_PAYLOAD })).toBeUndefined();
  });

  it("reads a stored PKFare row by its supplier into the offer its column names, and no Amadeus row as PKFare's [OBE-161 AC4]", () => {
    const data = (
      JSON.parse(
        readFileSync(
          join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "shopping", "tg-bkk-sin.json"),
          "utf8",
        ),
      ) as { body: { data: Record<string, unknown> } }
    ).body.data;
    const [solution] = data["solutions"] as Array<Record<string, unknown>>;
    const payload = storedSolutionOf(solution, shoppingIndexOf(data));
    const reference = PKFARE_OFFER_READER.readOffer(payload)?.supplierOfferRef;
    // The row as the search stores it, through the columns' JSON.
    const row = JSON.parse(
      JSON.stringify({ supplier: PKFARE_SUPPLIER, supplier_offer_ref: reference, payload }),
    ) as {
      supplier: string;
      supplier_offer_ref: string;
      payload: unknown;
    };
    const offer = readStoredOffer(row);
    expect(offer?.supplierOfferRef).toBe(row.supplier_offer_ref);
    expect(offer?.source).toBe("GDS");
    expect(decodePkfarePriceReference(row.supplier_offer_ref)?.solutionId).toBe(solution?.["solutionId"]);
    // Another supplier's row: its payload is no PKFare offer, its offer id no PKFare reference.
    expect(readStoredOffer({ supplier: PKFARE_SUPPLIER, payload: AMADEUS_PAYLOAD })).toBeUndefined();
    expect(decodePkfarePriceReference(AMADEUS_PAYLOAD?.id)).toBeUndefined();
    // And the Amadeus reader reads no PKFare payload.
    expect(readStoredOffer({ supplier: AMADEUS_SUPPLIER, payload: row.payload })).toBeUndefined();
  });

  it("refuses a supplier without a reader, whatever the payload: never another supplier's reader [OBE-118 AC1]", () => {
    const fake = new FakeAdapter();
    const fakePayload = fake.payloadOf(
      readStoredOffer({ supplier: "amadeus", payload: AMADEUS_PAYLOAD }) ?? fail(),
    );
    // OBE-160: `pkfare` has its reader now (the case above); "PKFare" in another case still has none.
    for (const supplier of [FAKE_SUPPLIER, "PKFare", "", "Amadeus"]) {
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

  it("answers the PKFare priced-offer reader for a PKFare priced offer, which reads no Amadeus answer [OBE-162 AC1]", () => {
    expect(pricedOfferReaderOf(PKFARE_SUPPLIER)).toBe(PKFARE_PRICED_OFFER_READER);
    const data = (
      JSON.parse(
        readFileSync(
          join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "precise-pricing", "success.json"),
          "utf8",
        ),
      ) as { body: { data: Record<string, unknown> } }
    ).body.data;
    const stored = storedPricingAnswerOf(data);
    expect(pricedOfferReaderOf("pkfare").readPricingReply(stored).flightOffers).toEqual([stored?.solution]);
    // Each reader reads its own supplier's answer only: an Amadeus answer holds no PKFare solution, and the reverse.
    expect(
      pricedOfferReaderOf(PKFARE_SUPPLIER).readPricingReply({ data: { flightOffers: [AMADEUS_PAYLOAD] } })
        .flightOffers,
    ).toEqual([]);
    expect(pricedOfferReaderOf(AMADEUS_SUPPLIER).readPricingReply(stored).flightOffers).toEqual([]);
  });

  it("refuses a supplier without a priced-offer reader: never another supplier's reader [OBE-119 AC1]", () => {
    // OBE-162: `pkfare` has its priced-offer reader now (the case above); "PKFare" in another case still has none.
    for (const supplier of [FAKE_SUPPLIER, "PKFare", "", "Amadeus"]) {
      expect(() => pricedOfferReaderOf(supplier)).toThrow(
        `no priced-offer reader reads the supplier ${JSON.stringify(supplier)}`,
      );
    }
  });
});

describe("the look-up from a booking's supplier to its snapshot reader [OBE-134 AC2]", () => {
  /** An Amadeus booking's stored snapshot: the order's `data`, as the record step stores it. */
  const snapshot = buildCreatedOrderBody()["data"];

  it("answers the Amadeus snapshot reader for an Amadeus booking, which reads the order and its offers", () => {
    const reader = orderSnapshotReaderOf(AMADEUS_SUPPLIER);
    expect(reader).toBe(AMADEUS_ORDER_SNAPSHOT_READER);
    const data = snapshot as { id: string; flightOffers: unknown[] };
    expect(reader.orderRefOf(snapshot)).toBe(data.id);
    const offers = reader.readOffers(snapshot);
    expect(offers.map(({ payload }) => payload)).toEqual(data.flightOffers);
    expect(offers.map(({ offer }) => offer?.supplierOfferRef)).toEqual(["2"]);
    expect(offers[0]?.offer).toEqual(AMADEUS_OFFER_READER.readOffer(data.flightOffers[0]));
  });

  it("the Amadeus reader refuses another supplier's snapshot: no order and no offer in it", () => {
    const fake = new FakeAdapter();
    const offer = readStoredOffer({ supplier: "amadeus", payload: AMADEUS_PAYLOAD }) ?? fail();
    const fakeSnapshot = fake.snapshotOf("fake-order-1", [offer]);
    const reader = orderSnapshotReaderOf(AMADEUS_SUPPLIER);
    expect(reader.orderRefOf(fakeSnapshot)).toBeUndefined();
    expect(reader.readOffers(fakeSnapshot)).toEqual([]);
    // And the fake's own reader reads its snapshot, but never the Amadeus one.
    expect(fake.readers.order.orderRefOf(fakeSnapshot)).toBe("fake-order-1");
    expect(fake.readers.order.readOffers(fakeSnapshot).map((entry) => entry.offer)).toEqual([offer]);
    expect(fake.readers.order.orderRefOf(snapshot)).toBeUndefined();
    expect(fake.readers.order.readOffers(snapshot)).toEqual([]);
    for (const nothing of [undefined, null, "x", [], {}]) {
      expect(reader.orderRefOf(nothing)).toBeUndefined();
      expect(reader.readOffers(nothing)).toEqual([]);
    }
  });

  it("[OBE-169] answers the PKFare snapshot reader for a PKFare booking: the booked solution and its order number, none for another form", () => {
    const reader = orderSnapshotReaderOf("pkfare");
    expect(reader).toBe(PKFARE_ORDER_SNAPSHOT_READER);
    const recorded = JSON.parse(
      readFileSync(
        join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "precise-booking", "success.json"),
        "utf8",
      ),
    ) as { body: { data: Record<string, unknown> } };
    const solution = storedPricingAnswerOf(recorded.body.data)?.solution;
    const pkfareSnapshot = { orderNum: recorded.body.data["orderNum"], solution };
    expect(reader.orderRefOf(pkfareSnapshot)).toBe(recorded.body.data["orderNum"]);
    expect(reader.readOffers(pkfareSnapshot)).toEqual([
      { payload: solution, offer: PKFARE_OFFER_READER.readOffer(solution) },
    ]);
    // Any other form: another supplier's, nothing, and a PKFare-like snapshot without one of its two members or with
    // one of another type (the review of 2026-12-22: each check of the reader is pinned on its own).
    const { orderNum } = recorded.body.data;
    for (const other of [
      snapshot,
      undefined,
      null,
      "x",
      [],
      {},
      { orderNum },
      { solution },
      { orderNum: "", solution },
      { orderNum: 7, solution },
      { orderNum, solution: [] },
      { orderNum, solution: "x" },
    ]) {
      expect(reader.orderRefOf(other)).toBeUndefined();
      expect(reader.readOffers(other)).toEqual([]);
    }
    expect(orderSnapshotReaderOf(AMADEUS_SUPPLIER).readOffers(pkfareSnapshot)).toEqual([]);
  });

  it("refuses a supplier without a snapshot reader, whatever the snapshot: never another supplier's reader", () => {
    const fake = new FakeAdapter();
    for (const supplier of [FAKE_SUPPLIER, "PKFare", "", "Amadeus"]) {
      expect(() => orderSnapshotReaderOf(supplier)).toThrow(
        `no order snapshot reader reads the supplier ${JSON.stringify(supplier)}`,
      );
    }
    expect(() => orderSnapshotReaderOf(fake.supplier)).toThrow("no order snapshot reader");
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
      ["value", "../adapters/amadeus/order-reader"],
      ["value", "../adapters/amadeus/priced-offer-reader"],
      ["value", "../adapters/pkfare/offer-reader"],
      ["value", "../adapters/pkfare/order-reader"],
      ["value", "../adapters/pkfare/priced-offer-reader"],
      ["type", "../interface"],
    ]);
  });
});

function fail(): never {
  throw new Error("the recorded offer cannot be read");
}
