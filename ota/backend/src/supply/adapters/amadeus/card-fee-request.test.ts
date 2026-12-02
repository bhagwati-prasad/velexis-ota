// The Amadeus adapter's card-fee quote, its pure part (OBE-131, its step 1; card-fee-request.ts): the Amadeus fee of a
// brand in a Flight Offers Price answer, the fare check of that answer, and the request of the quote. The tests moved
// here unchanged from payments/card-fees.test.ts with `quotedCardFee`, `changedFares` and `cardFeeRequest`, under their
// describe titles; the Amadeus offer is the stub's priced Madrid–Paris Orly offer
// (tools/amadeus-stub/fixtures/flight-offers-price/success.json).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { cardFeeRequest, changedFares, quotedCardFee } from "./card-fee-request";

const PRICED = JSON.parse(
  readFileSync(join(APP_DIR, "../../tools/amadeus-stub/fixtures/flight-offers-price/success.json"), "utf8"),
) as { body: { data: { flightOffers: unknown[] } } };
const PAYLOAD = PRICED.body.data.flightOffers[0];

describe("the Amadeus fee of a quote", () => {
  const included = {
    "credit-card-fees": {
      "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "2" },
      "2": { brand: "VISA", amount: "0.30", currency: "EUR", flightOfferId: "3" },
      "3": { brand: "MASTERCARD", amount: "1.50", currency: "EUR", flightOfferId: "2" },
      "4": { brand: "VISA", amount: "9.99", currency: "EUR", flightOfferId: "7" },
    },
  };

  it("sums the brand's entries of the priced offers only", () => {
    expect(quotedCardFee(included, "VISA", ["2", "3"], "EUR", 2)).toBe("1.50");
    expect(quotedCardFee(included, "MASTERCARD", ["2"], "EUR", 2)).toBe("1.50");
  });

  it("is zero when the answer lists no fee for the brand, and unusable in another currency or form", () => {
    expect(quotedCardFee(included, "DINERS", ["2"], "EUR", 2)).toBe("0.00");
    expect(quotedCardFee({}, "VISA", ["2"], "EUR", 0)).toBe("0");
    expect(quotedCardFee(included, "VISA", ["2"], "USD", 2)).toBeUndefined();
    expect(
      quotedCardFee(
        {
          "credit-card-fees": { "1": { brand: "VISA", amount: "1,20", currency: "EUR", flightOfferId: "2" } },
        },
        "VISA",
        ["2"],
        "EUR",
        2,
      ),
    ).toBeUndefined();
  });

  it("finds the offers whose grand total moved since pricing", () => {
    const totals = new Map([
      ["2", "98.47"],
      ["3", "50.00"],
    ]);

    expect(
      changedFares(totals, [
        { id: "2", price: { grandTotal: "98.470" } },
        { id: "3", price: { grandTotal: "50.00" } },
      ]),
    ).toEqual([]);
    expect(
      changedFares(totals, [
        { id: "2", price: { grandTotal: "101.20" } },
        { id: "3", price: { grandTotal: "50.00" } },
      ]),
    ).toEqual(["2"]);
    expect(changedFares(totals, [{ id: "2", price: { grandTotal: "98.47" } }])).toEqual(["3"]);
  });
});

describe("the quote", () => {
  const hint = { brand: "VISA", bin: "424242" };

  it("asks the Amadeus card fee of the hint's brand and BIN for the priced offer's confirmed offers", () => {
    expect(cardFeeRequest([PAYLOAD], ["2"], hint, true)).toEqual({
      body: {
        data: {
          type: "flight-offers-pricing",
          flightOffers: [PAYLOAD],
          payments: [{ brand: "VISA", binNumber: 424242, flightOfferIds: ["2"] }],
        },
      },
      query: { include: ["credit-card-fees"], forceClass: true },
    });
    expect(cardFeeRequest([PAYLOAD], ["2"], { brand: "VISA" }, false).body.data.payments).toEqual([
      { brand: "VISA", flightOfferIds: ["2"] },
    ]);
  });
});
