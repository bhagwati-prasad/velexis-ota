// The Flight Order Issue request (OBE-042; issue-request.ts): the OTA-merchant form of payment for the order's offers.
// OBE-132 (2026-12-08) moved this test here unchanged from bookings/order-request.builder.test.ts with the builder it
// proves. Pure functions, built from the Amadeus stub's synthetic fixtures (test/builders/bookings.ts); no service is
// called.
import { describe, expect, it } from "vitest";
import { pricedFlightOffer } from "../../../../test/builders/bookings";
import { amadeusOfferIdsOf } from "./create-order-request";
import { buildIssueRequest } from "./issue-request";

describe("Flight Order Issue", () => {
  it("issues with the same OTA-merchant form of payment for the order's offers", () => {
    expect(buildIssueRequest(["2"])).toEqual({
      data: { formOfPayments: [{ other: { method: "ACCOUNT", flightOfferIds: ["2"] } }] },
    });
    expect(buildIssueRequest(["1", "2"], "CASH").data.formOfPayments).toEqual([
      { other: { method: "CASH", flightOfferIds: ["1", "2"] } },
    ]);
    expect(amadeusOfferIdsOf([pricedFlightOffer(), { id: 3 }, "x"])).toEqual(["2"]);
  });
});
