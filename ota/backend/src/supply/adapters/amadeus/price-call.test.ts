// Unit tests of the Amadeus adapter's price call (OBE-120, its step 2; price-call.ts): the request built as before the
// engine (`buildPricingRequest`, `pricingQuery`) and sent with the call's ids, the answer read by the adapter's
// priced-offer reader, and each outcome of Price with today's public error. The client is a double; the answer is the
// Amadeus stub's Flight Offers Price fixture (offer 2). The flows against PostgreSQL and the stub are in
// test/integration/supply/price-engine.int.test.ts and test/integration/shopping/pricing.int.test.ts.
import { AppError, type OtaErrorCode } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../../../test/builders/bookings";
import type { PriceQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusPriceCall, failedPrice, type AmadeusPriceContext } from "./price-call";
import { buildPricingRequest, pricingQuery } from "./price-request";
import { confirmedOffersOf, readPricingReply } from "./priced-offer-reader";

/** The stub's Flight Offers Price answer: offer "2", with bags, other services and detailed fare rules. */
const ANSWER = amadeusFixtureBody("flight-offers-price");
const PAYLOAD = (ANSWER["data"] as { flightOffers: Array<Record<string, unknown>> })
  .flightOffers[0] as Record<string, unknown>;
const TRAVELER_IDS = (PAYLOAD["travelerPricings"] as Array<{ travelerId: string }>).map(
  (pricing) => pricing.travelerId,
);
const OFFER_ID = "off_01JA4CE5H8K1M4P7R0T3V6Y9B2";

const CONTEXT: AmadeusPriceContext = {
  tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  environment: "test",
  operation: "flights.price",
  requestId: "req-1",
  searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  signal: new AbortController().signal,
};

/** A query for the fixture's offer with `body`, `include` and `forceClass`. */
function query(overrides: Partial<PriceQuery> = {}): PriceQuery {
  return {
    offers: [
      {
        id: OFFER_ID,
        supplierOfferRef: String(PAYLOAD["id"]),
        payload: PAYLOAD,
        travelerIds: TRAVELER_IDS,
        currency: "EUR",
      },
    ],
    body: {},
    include: ["bags", "detailed-fare-rules"],
    forceClass: false,
    ...overrides,
  };
}

/** The price call on a client double whose Flight Offers Price answers `answer`, or throws it when it is an error. */
function call(answer: unknown = ANSWER) {
  const quoteAirOffers = vi.fn(() =>
    answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve({ body: answer, call: { supplierRequestId: "sreq_1", durationMs: 7 } }),
  );
  return { price: new AmadeusPriceCall({ quoteAirOffers } as unknown as AmadeusClient), quoteAirOffers };
}

describe("the Amadeus price call", () => {
  it("sends the request of before the engine with the call's ids, and answers the confirmed offers [OBE-120 AC1]", async () => {
    const { price, quoteAirOffers } = call();
    const asked = query({
      body: { travelers: [{ id: TRAVELER_IDS[0] as string, dateOfBirth: "1990-01-01" }], fareRules: false },
      forceClass: true,
    });

    const answer = await price.send(CONTEXT, asked);

    const built = buildPricingRequest(
      [{ id: OFFER_ID, amadeusOfferId: String(PAYLOAD["id"]), payload: PAYLOAD, travelerIds: TRAVELER_IDS }],
      asked.body,
    );
    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(quoteAirOffers).toHaveBeenCalledWith(
      {
        tenantId: CONTEXT.tenantId,
        environment: "test",
        operation: "flights.price",
        requestId: "req-1",
        searchId: CONTEXT.searchId,
      },
      { body: built, query: pricingQuery(["bags", "detailed-fare-rules"], true) },
    );
    const reply = readPricingReply(ANSWER);
    expect(answer).toEqual({
      outcome: "priced",
      pricedOffer: {
        offers: confirmedOffersOf(
          [{ id: OFFER_ID, supplierOfferRef: String(PAYLOAD["id"]), currency: "EUR" }],
          reply.flightOffers,
        ),
        reply,
      },
      response: redactPayload(ANSWER),
      storedRequest: redactPayload(built),
      call: { supplierRequestId: "sreq_1", durationMs: 7 },
    });
  });

  it("names the booking of a re-price in the call's ids, as before the engine", async () => {
    const { price, quoteAirOffers } = call();

    await price.send(
      {
        ...CONTEXT,
        operation: "checkout.complete",
        searchId: undefined,
        bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
      },
      query(),
    );

    expect(quoteAirOffers).toHaveBeenCalledWith(
      {
        tenantId: CONTEXT.tenantId,
        environment: "test",
        operation: "checkout.complete",
        requestId: "req-1",
        bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
      },
      expect.anything(),
    );
  });

  it("stores the request with a traveller's document number masked, and sends it as built", async () => {
    const { price, quoteAirOffers } = call();
    const number = "X98765432";
    const traveler = {
      id: TRAVELER_IDS[0] as string,
      dateOfBirth: "1990-02-15",
      documents: [
        {
          documentType: "PASSPORT" as const,
          number,
          expiryDate: "2031-05-01",
          issuanceCountry: "ES",
          nationality: "ES",
          holder: true,
        },
      ],
    };

    const answer = await price.send(CONTEXT, query({ body: { travelers: [traveler] } }));

    expect(answer.outcome).toBe("priced");
    // db README §8: what the priced offer stores masks the number (its last four stay); Amadeus gets the request as
    // built, as before the engine (the client's call log keeps its own redacted copy).
    const stored = JSON.stringify(answer.outcome === "priced" ? answer.storedRequest : null);
    expect(stored).not.toContain(number);
    expect(stored).toContain(number.slice(-4));
    expect(JSON.stringify(quoteAirOffers.mock.calls[0])).toContain(number);
  });

  it("refuses a request it cannot build with today's error, and sends nothing", async () => {
    const { price, quoteAirOffers } = call();
    const second = {
      ...(query().offers[0] as PriceQuery["offers"][number]),
      id: "off_01JA4CE5H8K1M4P7R0T3V6Y9C3",
    };

    const duplicate = await price.send(CONTEXT, query({ offers: [...query().offers, second] }));
    const traveler = await price.send(CONTEXT, query({ body: { travelers: [{ id: "9" }] } }));

    expect(duplicate).toMatchObject({ outcome: "refused", call: null });
    expect(duplicate.outcome !== "priced" && duplicate.error).toMatchObject({
      code: "OFFER_COMBINATION_INVALID",
      details: { offerIds: [OFFER_ID, second.id], reason: "duplicate" },
    });
    expect(traveler.outcome !== "priced" && traveler.error).toMatchObject({
      code: "VALIDATION_FAILED",
      fieldErrors: [{ path: "/travelers/0/id", code: "unknown_traveler" }],
    });
    expect(quoteAirOffers).not.toHaveBeenCalled();
  });

  it("answers each client error as its outcome, with the error itself", async () => {
    const cases: Array<[OtaErrorCode, string]> = [
      ["SOLD_OUT", "sold_out"],
      ["SUPPLIER_TIMEOUT", "unavailable"],
      ["SUPPLIER_UNAVAILABLE", "unavailable"],
      ["SUPPLIER_ERROR", "unavailable"],
      ["SERVICE_UNAVAILABLE", "unavailable"],
      ["RATE_LIMITED", "unavailable"],
      ["SUPPLIER_REJECTED", "refused"],
      ["TRAVELER_DATA_INVALID", "refused"],
      ["SUPPLIER_NOT_CONFIGURED", "refused"],
    ];
    for (const [code, outcome] of cases) {
      const error = new AppError(code);
      const { price } = call(error);

      const answer = await price.send(CONTEXT, query());

      expect(answer, code).toEqual({ outcome, error, call: null });
      expect(failedPrice(error), code).toEqual({ outcome, error, call: null });
    }
  });

  it("throws an error that is no client error: a defect", async () => {
    const { price } = call(new TypeError("a defect"));

    await expect(price.send(CONTEXT, query())).rejects.toThrow("a defect");
  });

  it("answers an answer that does not confirm every offer as unavailable with today's 502 SUPPLIER_ERROR", async () => {
    const otherCurrency = query({
      offers: [{ ...(query().offers[0] as PriceQuery["offers"][number]), currency: "USD" }],
    });
    for (const [answered, asked] of [
      [{ data: { flightOffers: [] } }, query()],
      [ANSWER, otherCurrency],
      ["not json", query()],
    ] as const) {
      const { price } = call(answered);

      const answer = await price.send(CONTEXT, asked);

      expect(answer).toMatchObject({ outcome: "unavailable", call: { supplierRequestId: "sreq_1" } });
      expect(answer.outcome !== "priced" && answer.error).toMatchObject({
        code: "SUPPLIER_ERROR",
        status: 502,
        message: "The supplier's pricing answer could not be read.",
      });
    }
  });
});
