// Unit tests of the Amadeus adapter's upsell call (OBE-121, its step 1; upsell-call.ts): `prepare` is today's
// `buildUpsellRequest` with its problems, `send` calls Branded Fares Upsell with the call's ids and the prepared request,
// reads the answer with the adapter's offer reader (each readable offer with its rank, the unreadable counted, the
// dictionaries and warnings passed on), and answers each client error as an outcome of Price with today's error. The
// client is a double; the answer is the Amadeus stub's Branded Fares Upsell fixture. The flows against PostgreSQL and
// the stub are in test/integration/shopping/offer-upsell.int.test.ts and the golden comparison of OBE-109.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, type OtaErrorCode } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { APP_DIR } from "../../../config";
import type { SupplyCallContext, UpsellQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AMADEUS_OFFER_READER } from "./offer-reader";
import { failedPrice } from "./price-call";
import { AmadeusUpsellCall } from "./upsell-call";
import { buildUpsellRequest, type AmadeusUpsellRequest } from "./upsell-request";

type JsonObject = Record<string, unknown>;

/** The stub's Branded Fares Upsell answer (synthetic data, tools/amadeus-stub/fixtures/README.md): three offers. */
const ANSWER = (
  JSON.parse(
    readFileSync(
      join(APP_DIR, "../../tools/amadeus-stub/fixtures/branded-fares-upsell/success.json"),
      "utf8",
    ),
  ) as { body: JsonObject }
).body;
const OFFERS = ANSWER["data"] as JsonObject[];
const BASE = OFFERS[0] as JsonObject;

const CONTEXT: SupplyCallContext = {
  tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  environment: "test",
  operation: "flights.upsell",
  requestId: "req-1",
  searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  signal: new AbortController().signal,
};

/** The query of the fixture's first offer, with `payments`. */
function query(payments?: UpsellQuery["payments"]): UpsellQuery {
  return {
    offers: [
      {
        id: "off_01JA4CE5H8K1M4P7R0T3V6Y9B2",
        supplierOfferRef: String(BASE["id"]),
        payload: BASE,
        travelerIds: ["1"],
        currency: "EUR",
      },
    ],
    ...(payments === undefined ? {} : { payments }),
  };
}

/** The upsell call on a client double whose Branded Fares Upsell answers `answer`, or throws it when it is an error. */
function call(answer: unknown = ANSWER) {
  const upsellAirOffers = vi.fn(() =>
    answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve({ body: answer, call: { supplierRequestId: "sreq_1", durationMs: 7 } }),
  );
  return { upsell: new AmadeusUpsellCall({ upsellAirOffers } as unknown as AmadeusClient), upsellAirOffers };
}

/** The request `prepare` answers for `asked`; a test failure when it answers a problem. */
function prepared(upsell: AmadeusUpsellCall, asked: UpsellQuery): AmadeusUpsellRequest {
  const preparation = upsell.prepare(asked);
  if (preparation.kind !== "prepared") {
    throw new Error(`expected a prepared request, got ${preparation.kind}`);
  }
  return preparation.request;
}

describe("the Amadeus upsell call", () => {
  it("prepares today's request: buildUpsellRequest of the stored offers, each reference as its Amadeus id", () => {
    const { upsell, upsellAirOffers } = call();
    const asked = query([{ brand: "VISA", bin: "411111" }]);

    expect(upsell.prepare(asked)).toEqual({
      kind: "prepared",
      request: buildUpsellRequest(
        [{ id: asked.offers[0]?.id as string, amadeusOfferId: String(BASE["id"]), payload: BASE }],
        asked.payments,
      ),
    });
    expect(prepared(upsell, asked)).toMatchObject({
      data: { type: "flight-offer-upsell", flightOffers: [BASE], payments: [{ binNumber: 411111 }] },
    });
    // Pure: the same answer again, and nothing is sent.
    expect(upsell.prepare(asked)).toEqual(upsell.prepare(asked));
    expect(upsellAirOffers).not.toHaveBeenCalled();
  });

  it("answers today's problems of the request: a card for another offer, two offers with one Amadeus id", () => {
    const { upsell } = call();
    expect(upsell.prepare(query([{ brand: "VISA", offerIds: ["off_elsewhere000000000"] }]))).toEqual({
      kind: "problem",
      problem: {
        kind: "validation",
        path: "/payments/0/offerIds/0",
        code: "not_in_request",
        message: expect.any(String) as unknown,
      },
    });
    const twice = query();
    expect(
      upsell.prepare({
        offers: [...twice.offers, { ...(twice.offers[0] as UpsellQuery["offers"][number]), id: "off_other" }],
      }),
    ).toMatchObject({ kind: "problem", problem: { kind: "combination" } });
  });

  it("sends the prepared request with the call's ids and answers the offers of the answer, read [OBE-121 AC3]", async () => {
    const { upsell, upsellAirOffers } = call();
    const request = prepared(upsell, query());

    const answer = await upsell.send(CONTEXT, request);

    expect(upsellAirOffers).toHaveBeenCalledExactlyOnceWith(
      {
        tenantId: CONTEXT.tenantId,
        environment: CONTEXT.environment,
        operation: "flights.upsell",
        requestId: CONTEXT.requestId,
        searchId: CONTEXT.searchId,
      },
      { body: request },
    );
    expect(answer).toEqual({
      outcome: "priced",
      offers: OFFERS.map((payload, position) => ({
        payload,
        offer: AMADEUS_OFFER_READER.readOffer(payload),
        position,
      })),
      unreadable: 0,
      call: { supplierRequestId: "sreq_1", durationMs: 7 },
      dictionaries: ANSWER["dictionaries"],
      warnings: undefined,
    });
  });

  it("leaves out an offer it cannot read and keeps the rank of the others in the answer", async () => {
    const { upsell } = call({ ...ANSWER, data: [{ not: "an offer" }, OFFERS[1]], warnings: ["w"] });
    const answer = await upsell.send(CONTEXT, prepared(upsell, query()));
    expect(answer).toMatchObject({ outcome: "priced", unreadable: 1, warnings: ["w"] });
    expect(answer.outcome === "priced" && answer.offers.map(({ position }) => position)).toEqual([1]);
  });

  it("answers an answer without offers as priced with none, which the upsell stores as no_upsell", async () => {
    const { upsell } = call({});
    expect(await upsell.send(CONTEXT, prepared(upsell, query()))).toEqual({
      outcome: "priced",
      offers: [],
      unreadable: 0,
      call: { supplierRequestId: "sreq_1", durationMs: 7 },
      dictionaries: undefined,
      warnings: undefined,
    });
  });

  it.each<[OtaErrorCode, string]>([
    ["SOLD_OUT", "sold_out"],
    ["SUPPLIER_UNAVAILABLE", "unavailable"],
    ["SUPPLIER_TIMEOUT", "unavailable"],
    ["RATE_LIMITED", "unavailable"],
    ["SUPPLIER_REJECTED", "refused"],
  ])("answers the client's %s as %s, with the same error the upsell answers", async (code, outcome) => {
    const error = new AppError(code);
    const { upsell } = call(error);
    const answer = await upsell.send(CONTEXT, prepared(upsell, query()));
    expect(answer).toEqual(failedPrice(error));
    expect(answer).toMatchObject({ outcome, call: null });
    expect(answer.outcome !== "priced" && answer.error).toBe(error);
  });

  it("throws any error that is not the client's: a defect", async () => {
    const { upsell } = call(new TypeError("broken"));
    await expect(upsell.send(CONTEXT, prepared(upsell, query()))).rejects.toThrow("broken");
  });
});
