// The Amadeus adapter's extras call (OBE-130, its steps 1, 2 and 5): the catalogue is today's later load of
// flights.getAncillaries, sent and read by the price call; the price with selections sends today's request (pinned
// here byte for byte), answers `refused` before any call for an extra the stored offers cannot carry, classifies each
// client error with today's public error of the extras step and keeps the client's error as Price answers it, and
// answers `priced` with the answer and the request redacted. The client is a stub.
import type { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../../../test/builders/bookings";
import type { ExtrasPriceQuery, SupplyCallContext } from "../../interface";
import { AmadeusAdapter } from "./amadeus.adapter";
import type { AmadeusClient } from "./amadeus.client";
import { mapAmadeusError } from "./error-mapper";

const ANSWER = amadeusFixtureBody("flight-offers-price");
/** The fixture's offer "2": one adult ("1") on segment "3". */
const PAYLOAD = (ANSWER["data"] as { flightOffers: Array<Record<string, unknown>> }).flightOffers[0] ?? {};

const context = (extra: Partial<SupplyCallContext> & { bookingId?: string } = {}) => ({
  tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  environment: "test" as const,
  operation: "checkout.setAncillaries",
  requestId: "req-1",
  searchId: "srch_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  signal: new AbortController().signal,
  ...extra,
});

/** The price with one checked bag of 23 kg for traveller "1" on segment "3" of offer "2". */
function bagQuery(segmentIds: readonly string[] = ["3"]): ExtrasPriceQuery {
  return {
    offers: [
      {
        id: "off_01JA4H1A3C5E7G9J1L3N5Q7S9U",
        supplierOfferRef: "2",
        payload: PAYLOAD,
        travelerIds: ["1"],
        currency: "EUR",
      },
    ],
    extras: [
      {
        index: 0,
        type: "CHECKED_BAGS",
        supplierOfferRef: "2",
        travelerId: "1",
        segmentIds,
        quantity: 1,
        weight: 23,
        weightUnit: "KG",
        serviceName: null,
        seatNumber: null,
      },
    ],
    travelers: [{ id: "1", dateOfBirth: "1988-04-12" }],
    fareRules: false,
    forceClass: false,
  };
}

function adapterWith(quoteAirOffers: (...args: unknown[]) => Promise<unknown>) {
  const spy = vi.fn(quoteAirOffers);
  return { adapter: new AmadeusAdapter({ quoteAirOffers: spy } as unknown as AmadeusClient), spy };
}

const answered = () =>
  Promise.resolve({ body: ANSWER, call: { supplierRequestId: "sreq_1", durationMs: 3 } });

describe("the Amadeus extras call", () => {
  it("loads the catalogue as flights.getAncillaries loaded it: bags and other services, fareRules false [OBE-130]", async () => {
    const { adapter, spy } = adapterWith(answered);

    const result = await adapter.extras.catalogue(context({ operation: "flights.getAncillaries" }), {
      offers: bagQuery().offers,
      forceClass: true,
    });

    expect(result.outcome).toBe("priced");
    expect(spy).toHaveBeenCalledOnce();
    const [callContext, options] = spy.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(callContext).toMatchObject({ operation: "flights.getAncillaries", searchId: context().searchId });
    expect(options).toEqual({
      body: {
        data: {
          type: "flight-offers-pricing",
          flightOffers: [PAYLOAD],
          additionalInformation: { fareRules: false },
        },
      },
      query: { include: ["bags", "other-services"], forceClass: true },
    });
  });

  it("sends today's request of the price with selections, byte for byte, with the call's ids [OBE-130 AC3]", async () => {
    const { adapter, spy } = adapterWith(answered);

    const result = await adapter.extras.price(
      context({ operation: "checkout.complete", bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U" }),
      bagQuery(),
    );

    expect(result.outcome).toBe("priced");
    const [callContext, options] = spy.mock.calls[0] as [
      Record<string, unknown>,
      { body: unknown; query: unknown },
    ];
    expect(callContext).toMatchObject({
      operation: "checkout.complete",
      bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      searchId: context().searchId,
    });
    const offer = structuredClone(PAYLOAD) as {
      travelerPricings: Array<{ fareDetailsBySegment: Array<Record<string, unknown>> }>;
    };
    for (const detail of offer.travelerPricings[0]?.fareDetailsBySegment ?? []) {
      delete detail["additionalServices"];
    }
    const [detail] = offer.travelerPricings[0]?.fareDetailsBySegment ?? [];
    if (detail !== undefined) {
      detail["additionalServices"] = { chargeableCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" } };
    }
    expect(JSON.stringify(options.body)).toBe(
      JSON.stringify({
        data: {
          type: "flight-offers-pricing",
          flightOffers: [offer],
          travelers: [{ id: "1", dateOfBirth: "1988-04-12" }],
          additionalInformation: { fareRules: false },
        },
      }),
    );
    expect(options.query).toEqual({ include: ["bags", "other-services"], forceClass: false });
    if (result.outcome === "priced") {
      expect(result.storedRequest).toEqual(options.body);
      expect(result.response).toEqual(ANSWER);
      expect(result.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 3 });
    }
  });

  it("answers the supplier's answer redacted, as the priced offer stores it [OBE-130]", async () => {
    // A made-up document in the answer: its number keeps its last four characters and its birth place is dropped.
    const withDocument = {
      ...ANSWER,
      data: {
        ...(ANSWER["data"] as Record<string, unknown>),
        travelers: [
          { id: "1", documents: [{ documentType: "PASSPORT", number: "X12345678", birthPlace: "Madrid" }] },
        ],
      },
    };
    const { adapter } = adapterWith(() =>
      Promise.resolve({ body: withDocument, call: { supplierRequestId: "sreq_1", durationMs: 3 } }),
    );

    const result = await adapter.extras.price(context(), bagQuery());

    expect(result.outcome).toBe("priced");
    if (result.outcome === "priced") {
      const answer = result.response as { data: { travelers: Array<{ documents: unknown[] }> } };
      expect(answer.data.travelers[0]?.documents).toEqual([{ documentType: "PASSPORT", number: "5678" }]);
      expect(JSON.stringify(result.response)).not.toContain("X12345678");
    }
  });

  it("refuses an extra the stored offers cannot carry before any call [OBE-130]", async () => {
    const { adapter, spy } = adapterWith(answered);

    const result = await adapter.extras.price(context(), bagQuery(["9"]));

    expect(spy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: "refused",
      error: {
        code: "ANCILLARY_NOT_AVAILABLE",
        details: { selectionIndex: 0, reason: "not_bookable_for_segment" },
      },
      call: null,
    });
    if (result.outcome !== "priced") {
      expect(result.pricingError).toBe(result.error);
    }
  });

  it("answers each client error with the step's public error and the client's error as Price answers it [OBE-130]", async () => {
    const pointer =
      "/data/flightOffers/0/travelerPricings/0/fareDetailsBySegment/0/additionalServices/chargeableCheckedBags";
    const cases: Array<[AppError, string, string, string]> = [
      // [the client's error, the outcome, the public error, the pricing error]
      [
        mapAmadeusError("quoteAirOffers", { kind: "http", status: 409, issues: [{ code: 34651 }] }),
        "sold_out",
        "SOLD_OUT",
        "SOLD_OUT",
      ],
      [
        mapAmadeusError("quoteAirOffers", { kind: "timeout" }),
        "unavailable",
        "SUPPLIER_TIMEOUT",
        "SUPPLIER_TIMEOUT",
      ],
      [
        mapAmadeusError("quoteAirOffers", {
          kind: "http",
          status: 400,
          issues: [{ code: 4926, title: "INVALID DATA RECEIVED", source: { pointer } }],
        }),
        "refused",
        "ANCILLARY_NOT_AVAILABLE",
        "SUPPLIER_REJECTED",
      ],
      [
        mapAmadeusError("quoteAirOffers", { kind: "http", status: 400, issues: [{ code: 477 }] }),
        "refused",
        "SUPPLIER_ERROR",
        "SUPPLIER_REJECTED",
      ],
    ];
    for (const [error, outcome, code, pricingCode] of cases) {
      const { adapter } = adapterWith(() => Promise.reject(error));
      const result = await adapter.extras.price(context(), bagQuery());
      expect([result.outcome, result.outcome === "priced" ? null : result.error.code], code).toEqual([
        outcome,
        code,
      ]);
      if (result.outcome !== "priced") {
        expect(result.pricingError, code).toBe(error);
        expect(result.pricingError.code).toBe(pricingCode);
      }
    }
    const bug = new TypeError("bug");
    const { adapter } = adapterWith(() => Promise.reject(bug));
    await expect(adapter.extras.price(context(), bagQuery())).rejects.toBe(bug);
  });
});
