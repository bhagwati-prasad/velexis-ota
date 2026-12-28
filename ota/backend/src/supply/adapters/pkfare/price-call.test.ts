// Unit tests of the PKFare adapter's price call (OBE-162 steps 3, 4 and 7; price-call.ts): PrecisePricing through the
// client with the stored offer's request and the call's ids, the code table of the file header for every code of
// PrecisePricing V12's Error Code List, an unknown code, an answer without a code and each failure of the client, the
// priced answer of both recorded answers (tools/pkfare-stub/fixtures/precise-pricing/: the price of the search, and a
// changed price), the validity of the price reference (30 minutes from the time asked, capped by a latest ticketing
// time), the copy the call log keeps, and no PKFare code or text in any answer. The client and the targets are fakes;
// the answers derived here from the recorded ones are named as derived; the recorded files are read, never written.
// 2026-12-18 (OBE-165 steps 2 and 5): the expected debit of a pricing stored as a priced offer (the order amount plus
// the merchant fee, and the fee, exact, in the wallet's currency) for both recorded answers (65.42 and 64.09 USD, each
// with a fee of 0) and for an answer derived here with fees above 0; the refusal before sending when Velexis's account
// has no wallet currency or the offers are in another one; and a load, which answers no debit and is not refused. The
// target's account names its wallet currency (`walletCurrency`, USD as the recorded answers): an updated set-up.
// 2026-12-22 (OBE-164 steps 2 to 4 and acceptance 2; the block's note of 2026-12-22, point (5), lists this folder's
// tests as changed by design): a pricing stored as a priced offer asks Penalty after PrecisePricing,
// so the fake client answers each operation its own answer (PrecisePricing the case's, Penalty the recorded
// penalty/success.json unless the case gives another): an updated set-up, and the case of the request now also pins the
// one Penalty request after the one PrecisePricing request. Added: Penalty's request from the confirmed copy (the
// answered booking code, `brandFare` and the tags of answers derived here), the priced answer with Penalty's kept texts
// stored and read, a load that asks no Penalty, and every Penalty refusal, unreadable answer and client failure answered
// `refused` with `409 SOLD_OUT` (scripted codes and derived answers, named so; no Penalty refusal is recorded).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, type ErrorCode } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import type { PriceQuery } from "../../interface";
import { DEFAULT_PKFARE_LIMITS, type PkfareOperationName } from "./limits";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareFailureKind,
  type PkfareRefusal,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import {
  earliestTicketingTimeOf,
  expectedDebitOf,
  PKFARE_PRICE_REFUSED_CODES,
  PKFARE_PRICE_SOLD_OUT_CODES,
  PKFARE_PRICE_UNAVAILABLE_CODES,
  PKFARE_REFERENCE_VALIDITY_MS,
  PkfarePriceCall,
  pricingRefusalOf,
  recordedPricingData,
  supplierValidUntilOf,
} from "./price-call";
import { decodePkfarePriceReference } from "./price-reference";
import { precisePricingOf } from "./price-request";
import { readPkfarePricingReply, storedPricingAnswerOf } from "./priced-offer-reader";
import type { PkfareTargetResolution, PkfareTargets } from "./targets";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The body of a recorded answer (a fresh copy for each call). */
function recordedBody(folder: string, scenario: string): { errorCode: string; data: JsonObject } {
  return (
    JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
      body: { errorCode: string; data: JsonObject };
    }
  ).body;
}

/** The stored reference of solution `index` of the main recorded Shopping answer, as the search stores it. */
function shoppingReference(index: number): string {
  const data = recordedBody("shopping", "success").data;
  const solution = (data["solutions"] as unknown[])[index];
  const reference = readPkfareOffer(storedSolutionOf(solution, shoppingIndexOf(data)))?.supplierOfferRef;
  if (reference === undefined) {
    throw new Error("the recorded solution cannot be read");
  }
  return reference;
}

const OFFER_ID = "off_01JA4C8Q0D5N7R2T6V9X3Z1B4F";
const ASKED_AT = new Date("2027-01-10T08:00:00Z");

/** A price query of solution 1 of the main search (AK892), the offer both recorded answers price. */
function query(overrides: Partial<PriceQuery> = {}): PriceQuery {
  return {
    offers: [
      {
        id: OFFER_ID,
        supplierOfferRef: shoppingReference(1),
        payload: {},
        travelerIds: ["1"],
        currency: "USD",
      },
    ],
    body: { fareRules: true },
    include: ["bags", "other-services"],
    forceClass: false,
    askedAt: ASKED_AT,
    ...overrides,
  };
}

const TARGET: PkfareTarget = {
  environment: "test",
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  // OBE-165: the wallet's currency of Velexis's account, the currency of the recorded answers.
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
};

/** An answer of the client: PKFare's code and data, with the call's row and duration. */
function answered(errorCode: string | null, data?: unknown): PkfareAnswer {
  return { status: 200, errorCode, data, durationMs: 1359, supplierRequestId: "sreq_1" };
}

/** The one text of the recorded Penalty answer (penalty/success.json; PKF-115). */
const RECORDED_PENALTY_TEXT = "Be subjected to airline rules.;";

/** A Penalty answer of the client (OBE-164): its own call-log row and duration. */
function penaltyAnswered(errorCode: string | null, data?: unknown): PkfareAnswer {
  return { status: 200, errorCode, data, durationMs: 757, supplierRequestId: "sreq_2" };
}

/** The recorded Penalty answer, as the client answers it. */
const recordedPenalty = (): PkfareAnswer => {
  const body = recordedBody("penalty", "success");
  return penaltyAnswered(body.errorCode, body.data);
};

/**
 * The call on a fake client that answers `reply` to PrecisePricing and `penalty` to Penalty (or throws them; OBE-164),
 * and fake targets that answer `target`.
 */
function harness(
  reply: PkfareAnswer | Error,
  target: PkfareTargetResolution | Error = { ok: true, target: TARGET },
  penalty: PkfareAnswer | Error = recordedPenalty(),
) {
  const client = {
    call: vi.fn((_target: unknown, request: PkfareRequest, ..._rest: unknown[]) => {
      const answer = request.operation === "Penalty" ? penalty : reply;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    }),
    timeoutMsOf: vi.fn((name: PkfareOperationName) => DEFAULT_PKFARE_LIMITS.timeoutMs[name]),
  };
  const targets: PkfareTargets = {
    target: vi.fn(() => (target instanceof Error ? Promise.reject(target) : Promise.resolve(target))),
  };
  const call = new PkfarePriceCall(client as unknown as PkfareClient, targets);
  return { client, targets, call };
}

/** No PKFare code or text in an answer's error: the catalogue's words only. */
function expectNoPkfareText(error: AppError): void {
  const text = JSON.stringify({ code: error.code, message: error.message, details: error.details });
  expect(text).not.toMatch(/\b[BPS]\d{3}\b/);
  expect(text.toLowerCase()).not.toContain("pkfare");
  expect(text).not.toContain("pkfare-stub");
}

describe("the PKFare price call: the target and the request [OBE-162]", () => {
  it("sends PrecisePricing to the tenant's target with the stored offer's request and the call's ids, once, then Penalty once [OBE-164]", async () => {
    const h = harness(answered("0", recordedBody("precise-pricing", "success").data));
    const signal = new AbortController().signal;
    const context = {
      ...fakeCallContext({ operation: "checkout.complete", searchId: "srch_1", staffId: "stf_1", signal }),
      bookingId: "bkg_1",
    };

    await h.call.send(context, query());

    expect(h.targets.target).toHaveBeenCalledExactlyOnceWith({ tenantId: "ten_fake", environment: "test" });
    // OBE-164: PrecisePricing once, then Penalty once (a pricing stored as a priced offer; its request is pinned below).
    expect(h.client.call.mock.calls.map(([, sent]) => sent.operation)).toEqual(["PrecisePricing", "Penalty"]);
    const [target, request, callContext] = h.client.call.mock.calls[0] as [
      PkfareTarget,
      PkfareRequest,
      Record<string, unknown>,
    ];
    expect(target).toBe(TARGET);
    const pricing = precisePricingOf(decodePkfarePriceReference(shoppingReference(1)) ?? fail());
    expect(request).toMatchObject({
      operation: "PrecisePricing",
      path: "/json/precisePricing_V12",
      body: { pricing },
      // The request as sent: the offer's names and the options, no traveller, card or fare-rules option.
      recordedRequest: { pricing },
    });
    expect(Object.keys(request.body)).toEqual(["pricing"]);
    expect(JSON.stringify(request.recordedRequest)).not.toMatch(/travelers|payments|fareRules|include/);
    expect(callContext).toEqual({
      operation: "checkout.complete",
      requestId: "req_fake",
      bookingId: "bkg_1",
      searchId: "srch_1",
      staffId: "stf_1",
      signal,
    });
  });

  it("keeps in the call log the answer's references and counts, no amount", () => {
    const data = recordedBody("precise-pricing", "success").data;
    const solution = data["solution"] as JsonObject;
    expect(recordedPricingData(data)).toEqual({
      solutionId: solution["solutionId"],
      solutionKey: solution["solutionKey"],
      flights: 1,
      segments: 1,
    });
    expect(JSON.stringify(recordedPricingData(data))).not.toMatch(/Fare|Tax|currency|13\.8|51\.62/);
    expect(recordedPricingData("not data")).toEqual({});
    expect(recordedPricingData({})).toEqual({ flights: 0, segments: 0 });
  });

  it("answers unavailable with 424 SUPPLIER_NOT_CONFIGURED and sends nothing when the source has no target", async () => {
    const h = harness(answered("0", {}), { ok: false, reason: "no_connection" });
    expect(await h.call.send(fakeCallContext(), query())).toEqual({
      outcome: "unavailable",
      error: new AppError("SUPPLIER_NOT_CONFIGURED"),
      call: null,
    });
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it("answers the platform's error when the target cannot be read, and throws what is no public error", async () => {
    const unreadable = harness(answered("0", {}), new AppError("SERVICE_UNAVAILABLE"));
    expect(await unreadable.call.send(fakeCallContext(), query())).toEqual({
      outcome: "unavailable",
      error: new AppError("SERVICE_UNAVAILABLE"),
      call: null,
    });
    const broken = harness(answered("0", {}), new Error("a defect"));
    await expect(broken.call.send(fakeCallContext(), query())).rejects.toThrow("a defect");
    expect(broken.client.call).not.toHaveBeenCalled();
  });

  it("answers 424 SUPPLIER_NOT_CONFIGURED for a request the client refused before sending, and throws its defects", async () => {
    for (const reason of ["bad_host", "no_legacy_key", "key_unreadable"] as const satisfies PkfareRefusal[]) {
      const h = harness(new PkfareRequestRefused(reason));
      expect(await h.call.send(fakeCallContext(), query()), reason).toEqual({
        outcome: "unavailable",
        error: new AppError("SUPPLIER_NOT_CONFIGURED"),
        call: null,
      });
    }
    for (const reason of ["unknown_operation", "bad_path"] as const satisfies PkfareRefusal[]) {
      await expect(
        harness(new PkfareRequestRefused(reason)).call.send(fakeCallContext(), query()),
      ).rejects.toThrow(reason);
    }
    await expect(harness(new TypeError("a defect")).call.send(fakeCallContext(), query())).rejects.toThrow(
      "a defect",
    );
  });
});

describe("the PKFare price call: priced [OBE-162 AC1]", () => {
  it.each([
    ["success", "65.42"],
    ["order-c", "64.09"],
  ] as const)(
    "%s: priced at %s USD, the offer confirmed under its own reference, the copy stored",
    async (scenario, total) => {
      const data = recordedBody("precise-pricing", scenario).data;
      const h = harness(answered("0", data));
      const asked = query();

      const answer = await h.call.send(fakeCallContext({ operation: "flights.price" }), asked);

      expect(answer.outcome).toBe("priced");
      if (answer.outcome !== "priced") {
        throw new Error("not priced");
      }
      const stored = storedPricingAnswerOf(data);
      // OBE-164: the copy holds Penalty's kept texts beside the solution's (the recorded Penalty answer's one text).
      expect(answer.response).toEqual({ ...stored, penalty: { penalties: [RECORDED_PENALTY_TEXT] } });
      expect(answer.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 1359 });
      expect(answer.pricedOffer.reply.flightOffers).toEqual([stored?.solution]);
      expect(answer.pricedOffer.reply.fareRuleTexts).toEqual([RECORDED_PENALTY_TEXT]);
      expect(answer.pricedOffer.offers).toEqual([
        {
          offerId: OFFER_ID,
          supplierOfferRef: asked.offers[0]?.supplierOfferRef,
          payload: stored?.solution,
          parsed: readPkfareOffer(stored?.solution),
        },
      ]);
      expect(answer.pricedOffer.offers[0]?.parsed.price).toMatchObject({ currency: "USD", total });
      // The reference holds 30 minutes from the time asked (PKF-025): no latestTktTime in the recorded answers (PKF-131).
      expect(answer.supplierValidUntil).toEqual(new Date(ASKED_AT.getTime() + 30 * 60_000));
      expect(PKFARE_REFERENCE_VALIDITY_MS).toBe(1_800_000);
      // Nothing of the answer but the allow-list copy: no mini rules, no extras availability.
      expect(JSON.stringify(answer.response)).not.toMatch(/miniRuleMap|ancillaryAvailability|baggages"/);
    },
  );

  it("names no validity for a query without the time asked (a load), and stays priced", async () => {
    const h = harness(answered("0", recordedBody("precise-pricing", "success").data));
    const answer = await h.call.send(fakeCallContext(), query({ askedAt: undefined }));
    expect(answer.outcome).toBe("priced");
    expect(answer).not.toHaveProperty("supplierValidUntil");
  });

  it("[OBE-164] asks no Penalty for a load (no time asked): the solution's copy alone, no fare rules' texts", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    // A Penalty that would refuse: a load never meets it.
    const h = harness(answered("0", data), undefined, penaltyAnswered("B023"));

    const answer = await h.call.send(fakeCallContext(), query({ askedAt: undefined }));

    expect(h.client.call).toHaveBeenCalledOnce();
    expect(h.client.call.mock.calls[0]?.[1].operation).toBe("PrecisePricing");
    expect(answer).toMatchObject({ outcome: "priced", response: storedPricingAnswerOf(data) });
    if (answer.outcome !== "priced") {
      throw new Error("not priced");
    }
    expect(answer.pricedOffer.reply.fareRuleTexts).toEqual([]);
  });

  it("caps the validity by the earliest latestTktTime of the answer's flights (derived), and leaves it unknown when one cannot be read", async () => {
    /** The recorded answer with `latestTktTime` on its flight: an answer derived here. */
    const derived = (latestTktTime: unknown): JsonObject => {
      const data = recordedBody("precise-pricing", "success").data;
      return {
        ...data,
        flights: (data["flights"] as JsonObject[]).map((flight) => ({ ...flight, latestTktTime })),
      };
    };
    const capped = await harness(answered("0", derived("2027-01-10 08:10:00"))).call.send(
      fakeCallContext(),
      query(),
    );
    expect(capped).toMatchObject({ outcome: "priced", supplierValidUntil: new Date("2027-01-10T08:10:00Z") });
    const later = await harness(answered("0", derived("2027-02-16 14:45:00"))).call.send(
      fakeCallContext(),
      query(),
    );
    expect(later).toMatchObject({
      supplierValidUntil: new Date(ASKED_AT.getTime() + PKFARE_REFERENCE_VALIDITY_MS),
    });
    const unreadable = await harness(answered("0", derived("16/02/2027"))).call.send(
      fakeCallContext(),
      query(),
    );
    expect(unreadable.outcome).toBe("priced");
    expect(unreadable).not.toHaveProperty("supplierValidUntil");

    expect(
      earliestTicketingTimeOf({
        flights: [{ latestTktTime: "2027-01-10 09:00" }, { latestTktTime: "2027-01-10 08:30:15" }],
      }),
    ).toEqual(new Date("2027-01-10T08:30:15Z"));
    expect(
      earliestTicketingTimeOf({ flights: [{}, { latestTktTime: null }, { latestTktTime: "" }] }),
    ).toBeNull();
    expect(earliestTicketingTimeOf({ flights: [{ latestTktTime: 1802767500000 }] })).toBeUndefined();
    expect(supplierValidUntilOf(undefined, {})).toBeUndefined();
    expect(supplierValidUntilOf(ASKED_AT, {})).toEqual(
      new Date(ASKED_AT.getTime() + PKFARE_REFERENCE_VALIDITY_MS),
    );
  });
});

describe("the PKFare price call: the code table [OBE-162 AC3]", () => {
  /** Every code of PrecisePricing V12's Error Code List but 0, with the outcome and the error of the file header. */
  const TABLE: ReadonlyArray<readonly [string, string, ErrorCode]> = [
    ["S001", "unavailable", "SUPPLIER_UNAVAILABLE"],
    ["B002", "refused", "SUPPLIER_ERROR"],
    ["B003", "refused", "SUPPLIER_ERROR"],
    ["B035", "unavailable", "SUPPLIER_UNAVAILABLE"],
    ["P001", "refused", "SUPPLIER_ERROR"],
    ["P002", "refused", "SUPPLIER_ERROR"],
    ["P004", "refused", "SUPPLIER_ERROR"],
    ["P005", "refused", "SUPPLIER_ERROR"],
    ["P009", "refused", "SUPPLIER_ERROR"],
    ["B013", "unavailable", "SUPPLIER_UNAVAILABLE"],
    ["B015", "refused", "SUPPLIER_ERROR"],
    ["B016", "sold_out", "SOLD_OUT"],
    ["B018", "refused", "SUPPLIER_ERROR"],
    ["B019", "sold_out", "SOLD_OUT"],
    ["B020", "sold_out", "SOLD_OUT"],
    ["B021", "sold_out", "SOLD_OUT"],
    ["B026", "sold_out", "SOLD_OUT"],
    ["B024", "unavailable", "SUPPLIER_UNAVAILABLE"],
    ["B039", "refused", "SUPPLIER_ERROR"],
    ["B046", "unavailable", "SUPPLIER_UNAVAILABLE"],
    ["B068", "refused", "SUPPLIER_ERROR"],
    ["B121", "unavailable", "SUPPLIER_UNAVAILABLE"],
  ];

  it("names each code of the page in one row", () => {
    const named = [
      ...PKFARE_PRICE_SOLD_OUT_CODES,
      ...PKFARE_PRICE_REFUSED_CODES,
      ...PKFARE_PRICE_UNAVAILABLE_CODES,
    ];
    expect(new Set(named).size).toBe(named.length);
    expect([...named].sort()).toEqual(TABLE.map(([code]) => code).sort());
  });

  it.each(TABLE)(
    "%s answers %s with %s, the call's row kept, no PKFare code or text",
    async (code, outcome, error) => {
      const h = harness(answered(code, { message: `${code} refused by the supplier` }));
      const answer = await h.call.send(fakeCallContext(), query());
      expect(answer).toEqual({
        outcome,
        error: new AppError(error),
        call: { supplierRequestId: "sreq_1", durationMs: 1359 },
      });
      if (answer.outcome !== "priced") {
        expectNoPkfareText(answer.error);
      }
      expect(h.client.call).toHaveBeenCalledOnce();
    },
  );

  it("answers an unknown code and an answer without a code unavailable, 503 SUPPLIER_UNAVAILABLE", async () => {
    for (const code of ["B999", "X1", null]) {
      const answer = await harness(answered(code)).call.send(fakeCallContext(), query());
      expect(answer, String(code)).toEqual({
        outcome: "unavailable",
        error: new AppError("SUPPLIER_UNAVAILABLE"),
        call: { supplierRequestId: "sreq_1", durationMs: 1359 },
      });
    }
    expect(pricingRefusalOf("B020")).toMatchObject({ outcome: "sold_out", call: null });
  });

  it("answers code 0 without a solution that can be read, or that confirms another offer, unavailable 502 SUPPLIER_ERROR", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    const solution = data["solution"] as JsonObject;
    const derivedAnswers: unknown[] = [
      undefined,
      {},
      { ...data, solution: undefined },
      { ...data, segments: [] },
      { ...data, solution: { ...solution, currency: undefined } },
      // Derived: the answer in another currency than the offer's, and for two adults.
      { ...data, solution: { ...solution, currency: "EUR" } },
      { ...data, solution: { ...solution, adults: 2 } },
    ];
    for (const answerData of derivedAnswers) {
      const answer = await harness(answered("0", answerData)).call.send(fakeCallContext(), query());
      expect(answer).toMatchObject({
        outcome: "unavailable",
        error: { code: "SUPPLIER_ERROR", status: 502 },
        call: { supplierRequestId: "sreq_1" },
      });
    }
    // The recorded answer confirms solution 1 only: priced as solution 0 (AK880), it confirms another offer.
    const other = await harness(answered("0", data)).call.send(
      fakeCallContext(),
      query({
        offers: [
          {
            id: OFFER_ID,
            supplierOfferRef: shoppingReference(0),
            payload: {},
            travelerIds: ["1"],
            currency: "USD",
          },
        ],
      }),
    );
    expect(other).toMatchObject({ outcome: "unavailable", error: { code: "SUPPLIER_ERROR" } });
  });
});

describe("the PKFare price call: the client's failures [OBE-162 AC3]", () => {
  const FAILURES: ReadonlyArray<readonly [PkfareFailureKind, number | null, ErrorCode]> = [
    ["timeout", null, "SUPPLIER_TIMEOUT"],
    ["http", 504, "SUPPLIER_TIMEOUT"],
    ["network", null, "SUPPLIER_UNAVAILABLE"],
    ["http", 502, "SUPPLIER_UNAVAILABLE"],
    ["http", 503, "SUPPLIER_UNAVAILABLE"],
    ["http", 429, "SUPPLIER_UNAVAILABLE"],
    ["http", 500, "SUPPLIER_ERROR"],
    ["http", 400, "SUPPLIER_ERROR"],
    ["redirect", 302, "SUPPLIER_ERROR"],
    ["unreadable", 200, "SUPPLIER_ERROR"],
  ];

  it.each(FAILURES)(
    "%s (%s) answers unavailable with %s, the call's row kept",
    async (kind, status, code) => {
      const answer = await harness(new PkfareCallError(kind, "PrecisePricing", status, "sreq_9")).call.send(
        fakeCallContext(),
        query(),
      );
      expect(answer).toEqual({
        outcome: "unavailable",
        error: new AppError(code),
        call: { supplierRequestId: "sreq_9", durationMs: expect.any(Number) },
      });
    },
  );

  it("answers no call record for a failure whose row could not be written", async () => {
    const answer = await harness(new PkfareCallError("network", "PrecisePricing", null, null)).call.send(
      fakeCallContext(),
      query(),
    );
    expect(answer).toEqual({
      outcome: "unavailable",
      error: new AppError("SUPPLIER_UNAVAILABLE"),
      call: null,
    });
  });
});

describe("the PKFare price call: the expected debit [OBE-165 AC1]", () => {
  it.each([
    ["success", "65.42"],
    ["order-c", "64.09"],
  ] as const)(
    "[OBE-165 AC1] %s: answers the debit %s USD with a fee of 0, the order amount plus the fee, equal to the confirmed total",
    async (scenario, debit) => {
      const h = harness(answered("0", recordedBody("precise-pricing", scenario).data));

      const answer = await h.call.send(fakeCallContext({ operation: "flights.price" }), query());

      expect(answer.outcome).toBe("priced");
      if (answer.outcome !== "priced") {
        throw new Error("not priced");
      }
      expect(answer.expectedDebit).toEqual({ amount: debit, currency: "USD", fee: "0" });
      // Computed apart from the price, it equals the confirmed offer's total, as the adapter answers it: a Velexis
      // price rule (OBE-192) adjusts the price later, in the engine, and never the debit.
      expect(answer.pricedOffer.offers[0]?.parsed.price.grandTotal).toBe(debit);
    },
  );

  it("[OBE-165 AC1] answers a derived answer's debit with its fees: the order amount with tktFee and platformServiceFee, plus merchantFee as the fee", async () => {
    // Derived here from success.json: fees above 0 and different from each other (every recorded fee is 0).
    const data = recordedBody("precise-pricing", "success").data;
    const solution = data["solution"] as JsonObject;
    const derived = {
      ...data,
      solution: { ...solution, tktFee: 1.11, platformServiceFee: 0.37, merchantFee: 2.29 },
    };

    const answer = await harness(answered("0", derived)).call.send(fakeCallContext(), query());

    expect(answer).toMatchObject({
      outcome: "priced",
      // 13.8 + 51.62 + 1.11 (one adult) + 0.37 = 66.90 for the order, + 2.29 = 69.19.
      expectedDebit: { amount: "69.19", currency: "USD", fee: "2.29" },
    });
    if (answer.outcome !== "priced") {
      throw new Error("not priced");
    }
    // The offer reader keeps the fee in the offer's price, as before, while PKFare is asked about it (the owner's answer
    // of 2026-12-18, "Ask PKFare about fee"; the choice stays open until PKFare answers). 2026-12-22 (OBE-164, a rider):
    // the question is Q53 of ota/docs/suppliers/pkfare-facts.md, in the message not sent until the owner says so.
    // 2026-12-26 (FIX-W95-COMMENTS): the message is recorded as sent by the owner's answer "Sent already" of 2026-12-25
    // (the day it went is not known); as of 2026-12-26 PKFare has not answered it (the owner's answer "Not yet").
    expect(answer.pricedOffer.offers[0]?.parsed.price).toMatchObject({
      grandTotal: "69.19",
      fees: [
        { type: "TICKETING", amount: "1.11" },
        { type: "SUPPLIER", amount: "0.37" },
        { type: "FORM_OF_PAYMENT", amount: "2.29" },
      ],
    });
  });

  it("[OBE-165 AC1] computes the debit exactly for each counted traveller type, from numbers or decimal strings", () => {
    const solution = {
      currency: "USD",
      adults: 2,
      children: 1,
      infants: 1,
      adtFare: "100.10",
      adtTax: 20.2,
      chdFare: 75,
      chdTax: "15.05",
      infFare: 10,
      infTax: 0.1,
      tktFee: "1.5",
      platformServiceFee: 0.3,
      merchantFee: "0.07",
    };
    // Adults 2 × (100.10 + 20.20 + 1.50) = 243.60; child 75 + 15.05 + 1.50 = 91.55; infant 10 + 0.10 + 1.50 = 11.60;
    // plus 0.30: 347.05 for the order, plus 0.07: 347.12.
    expect(expectedDebitOf(solution)).toEqual({ amount: "347.12", currency: "USD", fee: "0.07" });
    // A type the solution does not count needs no amounts: 243.60 + 0.30 + 0.07.
    expect(
      expectedDebitOf({ ...solution, children: 0, infants: 0, chdFare: undefined, infTax: undefined }),
    ).toEqual({ amount: "243.97", currency: "USD", fee: "0.07" });
  });

  it("[OBE-165] answers no debit for a solution it cannot read by the offer reader's rules", () => {
    const solution = recordedBody("precise-pricing", "success").data["solution"] as JsonObject;
    expect(expectedDebitOf(solution)).toEqual({ amount: "65.42", currency: "USD", fee: "0" });
    for (const broken of [
      undefined,
      [],
      { ...solution, merchantFee: undefined },
      { ...solution, tktFee: -1 },
      { ...solution, platformServiceFee: "1,5" },
      { ...solution, adults: undefined },
      { ...solution, adults: 1.5 },
      { ...solution, adtTax: undefined },
      { ...solution, currency: undefined },
    ]) {
      expect(expectedDebitOf(broken), JSON.stringify(broken)).toBeUndefined();
    }
  });

  it("[OBE-165] refuses a stored pricing 424 SUPPLIER_NOT_CONFIGURED before sending when the account has no wallet currency or the offers are in another", async () => {
    for (const walletCurrency of [null, "EUR"]) {
      const target = { ...TARGET, account: { ...TARGET.account, walletCurrency } };
      const h = harness(answered("0", recordedBody("precise-pricing", "success").data), { ok: true, target });

      const answer = await h.call.send(fakeCallContext(), query());

      expect(answer, String(walletCurrency)).toEqual({
        outcome: "unavailable",
        error: new AppError("SUPPLIER_NOT_CONFIGURED"),
        call: null,
      });
      expect(h.targets.target).toHaveBeenCalledOnce();
      expect(h.client.call).not.toHaveBeenCalled();
      if (answer.outcome !== "priced") {
        expectNoPkfareText(answer.error);
      }
    }
  });

  it("[OBE-165] answers no debit for a load (no time asked), and does not refuse it without a wallet currency", async () => {
    const target = { ...TARGET, account: { ...TARGET.account, walletCurrency: null } };
    const h = harness(answered("0", recordedBody("precise-pricing", "success").data), { ok: true, target });

    const answer = await h.call.send(fakeCallContext(), query({ askedAt: undefined }));

    expect(answer.outcome).toBe("priced");
    expect(answer).not.toHaveProperty("expectedDebit");
    expect(h.client.call).toHaveBeenCalledOnce();
  });
});

describe("the PKFare price call: Penalty after PrecisePricing [OBE-164]", () => {
  /** The `penalty` of the Penalty request a harness sent. */
  function sentPenalty(h: ReturnType<typeof harness>): {
    request: PkfareRequest;
    context: Record<string, unknown>;
  } {
    const call = h.client.call.mock.calls.find(([, sent]) => sent.operation === "Penalty");
    if (call === undefined) {
      throw new Error("no Penalty request was sent");
    }
    return { request: call[1], context: call[2] as Record<string, unknown> };
  }

  it("[OBE-164] asks Penalty for the confirmed solution with the copy's solutionId and segments, the call's ids and signal, and no traveller", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    const h = harness(answered("0", data));
    const signal = new AbortController().signal;
    const context = {
      ...fakeCallContext({ operation: "flights.price", searchId: "srch_1", signal }),
      bookingId: "bkg_1",
    };

    await h.call.send(context, query());

    const { request, context: callContext } = sentPenalty(h);
    const solution = data["solution"] as JsonObject;
    const reference = decodePkfarePriceReference(shoppingReference(1)) ?? fail();
    expect(request).toEqual({
      operation: "Penalty",
      path: "/json/penaltyV4",
      body: {
        penalty: { solutionId: solution["solutionId"], journeys: reference.journeys },
      },
      // The request as sent, which the call log keeps: the offer's names, no traveller.
      recordedRequest: {
        penalty: { solutionId: solution["solutionId"], journeys: reference.journeys },
      },
      recordData: expect.any(Function),
    });
    expect(JSON.stringify(request.body)).not.toMatch(/travel|passenger|document|card|brandFare|multiTags/i);
    // Of the answer, the call log keeps the number of its texts, never a text.
    expect(request.recordData?.(recordedBody("penalty", "success").data)).toEqual({ penalties: 1 });
    expect(JSON.stringify(request.recordData?.(recordedBody("penalty", "success").data))).not.toContain(
      RECORDED_PENALTY_TEXT,
    );
    expect(callContext).toEqual({
      operation: "flights.price",
      requestId: "req_fake",
      bookingId: "bkg_1",
      searchId: "srch_1",
      staffId: null,
      signal,
    });
  });

  it("[OBE-164] asks with the booking code as PrecisePricing answered it, and with brandFare and the tags when the solution carries them (derived)", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    const solution = data["solution"] as JsonObject;
    // Derived here: the answer gives another booking code, a brand fare and a tag (no recorded answer carries either).
    const derived = {
      ...data,
      segments: (data["segments"] as JsonObject[]).map((segment) => ({ ...segment, bookingCode: "Y" })),
      solution: {
        ...solution,
        brandFare: "SAVER",
        multiTags: { ContentSource: [{ tagCode: "GDS", tagName: "GDS" }] },
      },
    };
    const h = harness(answered("0", derived));

    expect((await h.call.send(fakeCallContext(), query())).outcome).toBe("priced");

    const { penalty } = sentPenalty(h).request.body as {
      penalty: { solutionId: string; journeys: Record<string, Array<Record<string, unknown>>> };
    };
    expect(penalty).toMatchObject({
      solutionId: solution["solutionId"],
      brandFare: "SAVER",
      multiTags: { ContentSource: [{ tagCode: "GDS" }] },
    });
    expect(Object.keys(penalty)).toEqual(["solutionId", "journeys", "brandFare", "multiTags"]);
    expect(penalty.journeys["journey_0"]?.map((segment) => segment["bookingCode"])).toEqual(["Y"]);
    // An empty brand fare is not sent.
    const empty = harness(answered("0", { ...data, solution: { ...solution, brandFare: "" } }));
    await empty.call.send(fakeCallContext(), query());
    expect(sentPenalty(empty).request.body).not.toHaveProperty("penalty.brandFare");
  });

  it("[OBE-164 AC1] prices with Penalty's kept texts, in their order, stored beside the solution's copy and read as the fare rules' texts", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    // Derived here: several texts, one naming the supplier and one empty, which are left out.
    const texts = [
      "Refund: subject to the airline's rules.",
      "",
      "Changes via PKFARE only.",
      "   ",
      "Change: permitted with a charge.",
    ];
    const h = harness(answered("0", data), undefined, penaltyAnswered("0", { penalties: texts }));

    const answer = await h.call.send(fakeCallContext({ operation: "flights.price" }), query());

    expect(answer.outcome).toBe("priced");
    if (answer.outcome !== "priced") {
      throw new Error("not priced");
    }
    const kept = ["Refund: subject to the airline's rules.", "Change: permitted with a charge."];
    expect(answer.response).toEqual({ ...storedPricingAnswerOf(data), penalty: { penalties: kept } });
    expect(answer.pricedOffer.reply).toEqual(readPkfarePricingReply(answer.response));
    expect(answer.pricedOffer.reply.fareRuleTexts).toEqual(kept);
    // The priced call is PrecisePricing's row; the debit and the validity are as before.
    expect(answer.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 1359 });
    expect(answer.expectedDebit).toEqual({ amount: "65.42", currency: "USD", fee: "0" });
    expect(answer.supplierValidUntil).toEqual(new Date(ASKED_AT.getTime() + PKFARE_REFERENCE_VALIDITY_MS));
    expect(JSON.stringify(answer.response).toLowerCase()).not.toContain("pkfare");
    // A remark is never kept.
    const remarked = await harness(
      answered("0", data),
      undefined,
      penaltyAnswered("0", { penalties: [RECORDED_PENALTY_TEXT], remark: "a remark" }),
    ).call.send(fakeCallContext(), query());
    expect(remarked).toMatchObject({ response: { penalty: { penalties: [RECORDED_PENALTY_TEXT] } } });
    expect(JSON.stringify(remarked)).not.toContain("a remark");
  });

  /** Every code of Penalty V4's Error Code List but 0, and codes the page does not list or none (scripted here). */
  const REFUSALS: ReadonlyArray<string | null> = ["S001", "P001", "B002", "B003", "B023", "B020", "X1", null];

  it.each(REFUSALS)(
    "[OBE-164 AC2] a Penalty refusal %s answers refused 409 SOLD_OUT with Penalty's row, no PKFare code or text",
    async (code) => {
      const h = harness(
        answered("0", recordedBody("precise-pricing", "success").data),
        undefined,
        // A text that could be read beside the refusal's code (derived): the code alone refuses.
        penaltyAnswered(code, {
          penalties: [RECORDED_PENALTY_TEXT],
          message: `${String(code)} refused by the supplier`,
        }),
      );

      const answer = await h.call.send(fakeCallContext(), query());

      expect(answer).toEqual({
        outcome: "refused",
        error: new AppError("SOLD_OUT"),
        call: { supplierRequestId: "sreq_2", durationMs: 757 },
      });
      if (answer.outcome !== "priced") {
        expectNoPkfareText(answer.error);
      }
      expect(h.client.call.mock.calls.map(([, sent]) => sent.operation)).toEqual([
        "PrecisePricing",
        "Penalty",
      ]);
    },
  );

  it("[OBE-164 AC2] answers refused 409 SOLD_OUT for a code-0 answer without a text that can be read (derived)", async () => {
    const pricing = recordedBody("precise-pricing", "success").data;
    // Derived here from penalty/success.json: no data, no texts, empty texts, a remark alone, texts that are not text,
    // and texts that only name the supplier.
    for (const data of [
      undefined,
      "Be subjected to airline rules.;",
      {},
      { penalties: [] },
      { penalties: "Be subjected to airline rules.;" },
      { penalties: [""] },
      { penalties: ["  ", "\n"] },
      { penalties: [], remark: "Be subjected to airline rules." },
      { remark: "Be subjected to airline rules." },
      { penalties: [1, null, { text: "Be subjected to airline rules." }] },
      { penalties: ["See PKFare's rules.", "pkfare"] },
    ]) {
      const answer = await harness(answered("0", pricing), undefined, penaltyAnswered("0", data)).call.send(
        fakeCallContext(),
        query(),
      );
      expect(answer, JSON.stringify(data)).toEqual({
        outcome: "refused",
        error: new AppError("SOLD_OUT"),
        call: { supplierRequestId: "sreq_2", durationMs: 757 },
      });
    }
  });

  const FAILURES: ReadonlyArray<readonly [PkfareFailureKind, number | null]> = [
    ["timeout", null],
    ["network", null],
    ["http", 504],
    ["http", 503],
    ["http", 500],
    ["http", 400],
    ["redirect", 302],
    ["unreadable", 200],
  ];

  it.each(FAILURES)(
    "[OBE-164 AC2] a Penalty that failed (%s, %s) answers refused 409 SOLD_OUT with its row",
    async (kind, status) => {
      const answer = await harness(
        answered("0", recordedBody("precise-pricing", "success").data),
        undefined,
        new PkfareCallError(kind, "Penalty", status, "sreq_9"),
      ).call.send(fakeCallContext(), query());

      expect(answer).toEqual({
        outcome: "refused",
        error: new AppError("SOLD_OUT"),
        call: { supplierRequestId: "sreq_9", durationMs: expect.any(Number) },
      });
    },
  );

  it("[OBE-164 AC2] answers refused 409 SOLD_OUT without a row for a failure whose row could not be written, or a request the client refused before sending; throws its defects", async () => {
    const pricing = answered("0", recordedBody("precise-pricing", "success").data);
    const failures: Error[] = [
      new PkfareCallError("timeout", "Penalty", null, null),
      new PkfareRequestRefused("bad_host"),
      new PkfareRequestRefused("no_legacy_key"),
      new PkfareRequestRefused("key_unreadable"),
    ];
    for (const failure of failures) {
      expect(
        await harness(pricing, undefined, failure).call.send(fakeCallContext(), query()),
        failure.message,
      ).toEqual({ outcome: "refused", error: new AppError("SOLD_OUT"), call: null });
    }
    for (const reason of ["unknown_operation", "bad_path"] as const satisfies PkfareRefusal[]) {
      await expect(
        harness(pricing, undefined, new PkfareRequestRefused(reason)).call.send(fakeCallContext(), query()),
      ).rejects.toThrow(reason);
    }
    await expect(
      harness(pricing, undefined, new TypeError("a defect")).call.send(fakeCallContext(), query()),
    ).rejects.toThrow("a defect");
  });

  it("[OBE-164] sends no Penalty when PrecisePricing does not confirm the offer, refuses it, or no debit can be read", async () => {
    const data = recordedBody("precise-pricing", "success").data;
    const solution = data["solution"] as JsonObject;
    for (const reply of [
      answered("B020"),
      answered("0", { ...data, solution: { ...solution, currency: "EUR" } }),
      answered("0", { ...data, solution: { ...solution, merchantFee: undefined } }),
      new PkfareCallError("timeout", "PrecisePricing", null, "sreq_9"),
    ]) {
      const h = harness(reply);
      expect((await h.call.send(fakeCallContext(), query())).outcome).not.toBe("priced");
      expect(h.client.call.mock.calls.map(([, sent]) => sent.operation)).toEqual(["PrecisePricing"]);
    }
  });
});

function fail(): never {
  throw new Error("the recorded reference cannot be read");
}
