// Unit tests of the Amadeus adapter's card-fee quote call (OBE-131, its step 1; card-fee-call.ts): `send` builds
// today's request with `cardFeeRequest` from the query's offers and card, calls Flight Offers Price with the call's ids
// (the search's included), reads the answer with the adapter's priced-offer reader, refuses a moved fare with today's
// `409 PRICE_CHANGED`, answers an unreadable fee with today's `502 SUPPLIER_ERROR`, and answers each client error as an
// outcome of Price with today's error. The client is a double; the offer is the Amadeus stub's priced Madrid–Paris Orly
// offer (tools/amadeus-stub/fixtures/flight-offers-price/success.json). The flows against PostgreSQL and the stub are in
// test/integration/payments/create-payment.int.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, type OtaErrorCode } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { APP_DIR } from "../../../config";
import type { CardFeeQuery, SupplyCallContext } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCardFeeCall } from "./card-fee-call";
import { failedPrice } from "./price-call";

type JsonObject = Record<string, unknown>;

const PRICED = JSON.parse(
  readFileSync(join(APP_DIR, "../../tools/amadeus-stub/fixtures/flight-offers-price/success.json"), "utf8"),
) as { body: { data: { flightOffers: JsonObject[] } } };
/** The stub's priced offer `2`, grand total 98.47 EUR. */
const PAYLOAD = PRICED.body.data.flightOffers[0] as JsonObject;

const CONTEXT: SupplyCallContext = {
  tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  environment: "test",
  operation: "checkout.updatePayment",
  requestId: "req-1",
  searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  signal: new AbortController().signal,
};

const QUERY: CardFeeQuery = {
  offers: [{ supplierOfferRef: "2", payload: PAYLOAD, grandTotal: "98.47" }],
  card: { brand: "VISA", bin: "424242" },
  currency: "EUR",
  minorUnits: 2,
  forceClass: false,
};

/** An answer of Flight Offers Price with `offers` and the card fees of `fees`. */
function answer(offers: readonly unknown[], fees: JsonObject = {}): JsonObject {
  return {
    data: { type: "flight-offers-pricing", flightOffers: offers },
    included: { "credit-card-fees": fees },
  };
}

/** The card-fee call on a client double whose Flight Offers Price answers `body`, or throws it when it is an error. */
function call(body: unknown) {
  const quoteAirOffers = vi.fn(() =>
    body instanceof Error
      ? Promise.reject(body)
      : Promise.resolve({ body, call: { supplierRequestId: "sreq_1", durationMs: 7 } }),
  );
  return { quote: new AmadeusCardFeeCall({ quoteAirOffers } as unknown as AmadeusClient), quoteAirOffers };
}

describe("the Amadeus card-fee quote call (OBE-131)", () => {
  it("sends today's request, byte for byte, with the call's ids and the search", async () => {
    const { quote, quoteAirOffers } = call(answer([PAYLOAD]));

    await quote.send(CONTEXT, QUERY);

    expect(quoteAirOffers).toHaveBeenCalledTimes(1);
    const [context, request] = quoteAirOffers.mock.calls[0] as unknown as [unknown, JsonObject];
    expect(context).toEqual({
      tenantId: CONTEXT.tenantId,
      environment: "test",
      operation: "checkout.updatePayment",
      requestId: "req-1",
      searchId: CONTEXT.searchId,
    });
    // Today's body of card-fees.ts: the confirmed offers verbatim, the brand, the BIN as an integer and the offers' ids.
    expect(JSON.stringify(request)).toBe(
      JSON.stringify({
        body: {
          data: {
            type: "flight-offers-pricing",
            flightOffers: [PAYLOAD],
            payments: [{ brand: "VISA", binNumber: 424242, flightOfferIds: ["2"] }],
          },
        },
        query: { include: ["credit-card-fees"], forceClass: false },
      }),
    );
  });

  it("leaves the BIN out when the card has none, and sends the forced class", async () => {
    const { quote, quoteAirOffers } = call(answer([PAYLOAD]));

    await quote.send(CONTEXT, { ...QUERY, card: { brand: "MASTERCARD" }, forceClass: true });

    expect((quoteAirOffers.mock.calls[0] as unknown[] | undefined)?.[1]).toEqual({
      body: {
        data: {
          type: "flight-offers-pricing",
          flightOffers: [PAYLOAD],
          payments: [{ brand: "MASTERCARD", flightOfferIds: ["2"] }],
        },
      },
      query: { include: ["credit-card-fees"], forceClass: true },
    });
  });

  it("answers priced with the brand's fee of the offers, and zero when the answer lists none", async () => {
    const fees = {
      "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "2" },
      "2": { brand: "MASTERCARD", amount: "1.50", currency: "EUR", flightOfferId: "2" },
    };

    expect(await call(answer([PAYLOAD], fees)).quote.send(CONTEXT, QUERY)).toEqual({
      outcome: "priced",
      fee: "1.20",
      call: { supplierRequestId: "sreq_1", durationMs: 7 },
    });
    expect(
      await call(answer([PAYLOAD], fees)).quote.send(CONTEXT, { ...QUERY, card: { brand: "DINERS" } }),
    ).toMatchObject({ outcome: "priced", fee: "0.00" });
  });

  it("refuses a fare that moved since pricing with today's 409 PRICE_CHANGED", async () => {
    const raised = { ...PAYLOAD, price: { currency: "EUR", grandTotal: "120.00" } };

    const result = await call(answer([raised])).quote.send(CONTEXT, QUERY);

    expect(result.outcome).toBe("refused");
    expect(result.outcome !== "priced" && result.error).toMatchObject({
      code: "PRICE_CHANGED",
      message: "The fare changed while the card fee was quoted: price the offer again.",
      details: { reason: "fare_changed" },
    });
    expect(result.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 7 });
  });

  it("checks the fare before the fee: a moved fare with an unreadable fee is still PRICE_CHANGED", async () => {
    const raised = { ...PAYLOAD, price: { currency: "EUR", grandTotal: "120.00" } };
    const usd = { "1": { brand: "VISA", amount: "1.20", currency: "USD", flightOfferId: "2" } };

    const result = await call(answer([raised], usd)).quote.send(CONTEXT, QUERY);

    expect(result.outcome !== "priced" && result.error.code).toBe("PRICE_CHANGED");
  });

  it("answers unavailable with today's 502 SUPPLIER_ERROR for a fee it cannot read", async () => {
    const usd = { "1": { brand: "VISA", amount: "1.20", currency: "USD", flightOfferId: "2" } };

    const result = await call(answer([PAYLOAD], usd)).quote.send(CONTEXT, QUERY);

    expect(result.outcome).toBe("unavailable");
    expect(result.outcome !== "priced" && result.error).toBeInstanceOf(AppError);
    expect(result.outcome !== "priced" && result.error).toMatchObject({
      code: "SUPPLIER_ERROR",
      message: "The supplier's card fee could not be read.",
    });
  });

  it.each<[OtaErrorCode, string]>([
    ["SOLD_OUT", "sold_out"],
    ["SUPPLIER_ERROR", "unavailable"],
    ["SUPPLIER_TIMEOUT", "unavailable"],
    ["RATE_LIMITED", "unavailable"],
    ["SUPPLIER_REJECTED", "refused"],
  ])("answers the client's %s as %s, with that error (failedPrice)", async (code, outcome) => {
    const error = new AppError(code);

    const result = await call(error).quote.send(CONTEXT, QUERY);

    expect(result).toEqual({ outcome, error, call: null });
    expect(result).toEqual(failedPrice(error));
  });

  it("throws an error that is not the client's: a defect", async () => {
    await expect(call(new TypeError("boom")).quote.send(CONTEXT, QUERY)).rejects.toThrow("boom");
  });
});
