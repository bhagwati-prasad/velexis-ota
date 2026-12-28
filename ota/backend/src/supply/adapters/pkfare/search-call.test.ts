// Unit tests of the PKFare adapter's search call (OBE-160 steps 4, 5 and 8; search-call.ts): the target of the call,
// Shopping through the client with the call's ids and signal, each outcome by the file header's table (`ok`, `empty`,
// `failed`, `timed_out`) with its public error, an unreadable offer dropped and counted, the copy the call log keeps,
// and the source's deadline, OBE-167's number since 2026-12-23 (before, the engine's default). The client and the
// targets are fakes; the answers are the recorded Shopping files of X-057's set, and the answers derived from them here
// are named as derived. 2026-12-17 (OBE-161): an offer's reference is the complete price reference
// (price-reference.ts), so the `ok` case reads each reference back to its solution's `solutionId` and `solutionKey` (an
// updated expectation that checks no less), and a solution without a member PrecisePricing requires is dropped and
// counted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import { DEFAULT_SEARCH_DEADLINE_MS } from "../../engine";
import { DEFAULT_PKFARE_LIMITS, type PkfareOperationName } from "./limits";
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
import { decodePkfarePriceReference } from "./price-reference";
import { PKFARE_SEARCH_DEADLINE_MS, PKFARE_UNAVAILABLE_CODES, PkfareSearchCall } from "./search-call";
import type { PkfareShoppingRequest } from "./search-request";
import type { PkfareTargetResolution, PkfareTargets } from "./targets";

const SHOPPING = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "shopping");

type JsonObject = Record<string, unknown>;

/** The body of a recorded Shopping file (a fresh copy for each call). */
function recordedBody(scenario: string): { errorCode: string; data?: JsonObject } {
  return (
    JSON.parse(readFileSync(join(SHOPPING, `${scenario}.json`), "utf8")) as { body: { errorCode: string } }
  ).body;
}

const TARGET: PkfareTarget = {
  environment: "test",
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  // OBE-165: the wallet's currency of Velexis's account, the currency of the recorded answers.
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
};

const REQUEST: PkfareShoppingRequest = {
  search: {
    adults: 1,
    children: 0,
    infants: 0,
    nonstop: 0,
    airline: "",
    solutions: 150,
    searchAirLegs: [
      { cabinClass: "Economy", origin: "KUL", destination: "BKK", departureDate: "2027-02-16" },
    ],
  },
};

/** An answer of the client: PKFare's code and data, with the call's row and duration. */
function answered(errorCode: string | null, data?: unknown): PkfareAnswer {
  return { status: 200, errorCode, data, durationMs: 812, supplierRequestId: "sreq_1" };
}

/** The call on a fake client that answers `reply` (or throws it) and fake targets that answer `target`. */
function harness(
  reply: PkfareAnswer | Error,
  target: PkfareTargetResolution | Error = { ok: true, target: TARGET },
  timeoutMs: Partial<Record<PkfareOperationName, number>> = {},
) {
  const client = {
    call: vi.fn((..._args: unknown[]) =>
      reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
    ),
    timeoutMsOf: vi.fn(
      (name: PkfareOperationName) => timeoutMs[name] ?? DEFAULT_PKFARE_LIMITS.timeoutMs[name],
    ),
  };
  const targets: PkfareTargets = {
    target: vi.fn(() => (target instanceof Error ? Promise.reject(target) : Promise.resolve(target))),
  };
  const call = new PkfareSearchCall(client as unknown as PkfareClient, targets);
  return { client, targets, call };
}

describe("the PKFare search call: the target and the request [OBE-160]", () => {
  it("sends Shopping to the tenant's target with the call's ids and signal, and keeps a copy without personal data", async () => {
    const h = harness(answered("0", recordedBody("success").data));
    const signal = new AbortController().signal;
    const context = fakeCallContext({ searchId: "srch_1", staffId: "stf_1", signal });

    await h.call.send(context, REQUEST);

    expect(h.targets.target).toHaveBeenCalledExactlyOnceWith({ tenantId: "ten_fake", environment: "test" });
    expect(h.client.call).toHaveBeenCalledOnce();
    const [target, request, callContext] = h.client.call.mock.calls[0] as [
      PkfareTarget,
      PkfareRequest,
      Record<string, unknown>,
    ];
    expect(target).toBe(TARGET);
    expect(request).toMatchObject({
      operation: "Shopping",
      path: "/json/shoppingV10",
      body: { search: REQUEST.search },
      recordedRequest: REQUEST,
    });
    expect(callContext).toEqual({
      operation: "flights.search",
      requestId: "req_fake",
      searchId: "srch_1",
      staffId: "stf_1",
      signal,
    });
    // The call log keeps the answer's keys and the number of its solutions, never the solutions.
    const data = recordedBody("success").data as JsonObject;
    expect(request.recordData?.(data)).toEqual({
      searchKey: data["searchKey"],
      shoppingKey: data["shoppingKey"],
      solutions: 8,
    });
    expect(request.recordData?.("not data")).toEqual({});
  });

  it("answers failed with 424 SUPPLIER_NOT_CONFIGURED and sends nothing when the source has no target", async () => {
    const h = harness(answered("0", {}), { ok: false, reason: "no_connection" });
    const answer = await h.call.send(fakeCallContext(), REQUEST);
    expect(answer).toEqual({ outcome: "failed", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null });
    expect(h.client.call).not.toHaveBeenCalled();
  });

  it("answers the platform's error when the target cannot be read, and throws what is no public error", async () => {
    const unreadable = harness(answered("0", {}), new AppError("SERVICE_UNAVAILABLE"));
    expect(await unreadable.call.send(fakeCallContext(), REQUEST)).toEqual({
      outcome: "failed",
      error: new AppError("SERVICE_UNAVAILABLE"),
      call: null,
    });
    const defect = harness(answered("0", {}), new Error("a defect"));
    await expect(defect.call.send(fakeCallContext(), REQUEST)).rejects.toThrow("a defect");
  });

  it.each(["bad_host", "no_legacy_key", "key_unreadable"] as const)(
    "answers a refusal before sending (%s) failed with 424 SUPPLIER_NOT_CONFIGURED",
    async (reason: PkfareRefusal) => {
      const h = harness(new PkfareRequestRefused(reason));
      expect(await h.call.send(fakeCallContext(), REQUEST)).toEqual({
        outcome: "failed",
        error: new AppError("SUPPLIER_NOT_CONFIGURED"),
        call: null,
      });
    },
  );

  it.each(["unknown_operation", "bad_path"] as const)(
    "throws a refusal that only a defect of the adapter can cause (%s)",
    async (reason: PkfareRefusal) => {
      const h = harness(new PkfareRequestRefused(reason));
      await expect(h.call.send(fakeCallContext(), REQUEST)).rejects.toBeInstanceOf(PkfareRequestRefused);
    },
  );
});

describe("the PKFare search call: the outcomes [OBE-160]", () => {
  it("ok: every recorded solution as a neutral offer with its payload and rank, and the call's record [OBE-160 AC2]", async () => {
    const data = recordedBody("success").data as JsonObject;
    const answer = await harness(answered("0", data)).call.send(fakeCallContext(), REQUEST);
    expect(answer.outcome).toBe("ok");
    if (answer.outcome !== "ok") {
      return;
    }
    const solutions = data["solutions"] as JsonObject[];
    // Each offer's reference, read back: its solution's solutionId whole and solutionKey, in the answer's order (OBE-161).
    expect(
      answer.offers.map(({ offer, position }) => {
        const reference = decodePkfarePriceReference(offer.supplierOfferRef);
        return [reference?.solutionId, reference?.solutionKey, position];
      }),
    ).toEqual(
      solutions.map((solution, position) => [solution["solutionId"], solution["solutionKey"], position]),
    );
    expect(answer.unreadable).toBe(0);
    expect(answer.cityOfAirport).toEqual({});
    expect(answer.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 812 });
    expect((answer.offers[0]?.payload as JsonObject)["solutionId"]).toBe(solutions[0]?.["solutionId"]);
  });

  it("drops and counts an unreadable offer (derived: one solution without its currency) [OBE-160 AC2]", async () => {
    const data = recordedBody("success").data as JsonObject;
    delete (data["solutions"] as JsonObject[])[3]?.["currency"];
    const answer = await harness(answered("0", data)).call.send(fakeCallContext(), REQUEST);
    expect(answer).toMatchObject({ outcome: "ok", unreadable: 1 });
    expect(answer.outcome === "ok" ? answer.offers.map(({ position }) => position) : []).toEqual([
      0, 1, 2, 4, 5, 6, 7,
    ]);
  });

  it("drops and counts a solution without a booking code (derived), which has no complete price reference [OBE-161 AC1]", async () => {
    const data = recordedBody("success").data as JsonObject;
    const solutions = data["solutions"] as JsonObject[];
    // The segment of the solution at position 2 only: its flight names it, and no other solution's flight does.
    const [flightId] = (solutions[2]?.["journeys"] as Record<string, string[]>)["journey_0"] ?? [];
    const flight = (data["flights"] as JsonObject[]).find((entry) => entry["flightId"] === flightId);
    const [segmentId] = (flight?.["segmengtIds"] as string[] | undefined) ?? [];
    const segment = (data["segments"] as JsonObject[]).find((entry) => entry["segmentId"] === segmentId);
    expect(segment).toBeDefined();
    delete segment?.["bookingCode"];
    const answer = await harness(answered("0", data)).call.send(fakeCallContext(), REQUEST);
    expect(answer).toMatchObject({ outcome: "ok", unreadable: 1 });
    expect(answer.outcome === "ok" ? answer.offers.map(({ position }) => position) : []).toEqual([
      0, 1, 3, 4, 5, 6, 7,
    ]);
  });

  it("empty: an answer without solutions (derived), or without a readable one", async () => {
    const none = recordedBody("success").data as JsonObject;
    none["solutions"] = [];
    expect(await harness(answered("0", none)).call.send(fakeCallContext(), REQUEST)).toEqual({
      outcome: "empty",
      unreadable: 0,
      call: { supplierRequestId: "sreq_1", durationMs: 812 },
    });
    const unreadable = recordedBody("success").data as JsonObject;
    for (const solution of unreadable["solutions"] as JsonObject[]) {
      delete solution["solutionId"];
    }
    expect(await harness(answered("0", unreadable)).call.send(fakeCallContext(), REQUEST)).toMatchObject({
      outcome: "empty",
      unreadable: 8,
    });
  });

  it("failed: the recorded refusal B009 (supplier offline) is 503 SUPPLIER_UNAVAILABLE, with the call's record", async () => {
    const body = recordedBody("supplier-offline");
    expect(body.errorCode).toBe("B009");
    expect(await harness(answered(body.errorCode, body.data)).call.send(fakeCallContext(), REQUEST)).toEqual({
      outcome: "failed",
      error: new AppError("SUPPLIER_UNAVAILABLE"),
      call: { supplierRequestId: "sreq_1", durationMs: 812 },
    });
  });

  it.each([
    ...["B009", "S001", "B024", "B034", "B035", "B046", "B013", "B059", "B060"].map(
      (code) => [code, "SUPPLIER_UNAVAILABLE"] as const,
    ),
    ...[
      "B002",
      "B003",
      "B014",
      "B038",
      "B039",
      "B066",
      "B070",
      "B195",
      "P001",
      "P002",
      "P004",
      "P005",
      "P009",
      "X999",
    ].map((code) => [code, "SUPPLIER_ERROR"] as const),
  ])("failed: PKFare's code %s is %s", async (code, expected) => {
    expect(await harness(answered(code)).call.send(fakeCallContext(), REQUEST)).toMatchObject({
      outcome: "failed",
      error: { code: expected },
    });
  });

  it("names the unavailable codes of Shopping V10's list and nothing else", () => {
    expect([...PKFARE_UNAVAILABLE_CODES].sort()).toEqual(
      ["B009", "B013", "B024", "B034", "B035", "B046", "B059", "B060", "S001"].sort(),
    );
  });

  it("failed: an answer without a code, or code 0 without solutions, is 502 SUPPLIER_ERROR", async () => {
    for (const reply of [answered(null), answered("0"), answered("0", { solutions: "none" })]) {
      expect(await harness(reply).call.send(fakeCallContext(), REQUEST)).toMatchObject({
        outcome: "failed",
        error: { code: "SUPPLIER_ERROR" },
      });
    }
  });

  it.each([
    ["timeout", null, "timed_out", "SUPPLIER_TIMEOUT"],
    ["http", 504, "timed_out", "SUPPLIER_TIMEOUT"],
    ["network", null, "failed", "SUPPLIER_UNAVAILABLE"],
    ["http", 502, "failed", "SUPPLIER_UNAVAILABLE"],
    ["http", 503, "failed", "SUPPLIER_UNAVAILABLE"],
    ["http", 429, "failed", "SUPPLIER_UNAVAILABLE"],
    ["http", 500, "failed", "SUPPLIER_ERROR"],
    ["http", 400, "failed", "SUPPLIER_ERROR"],
    ["redirect", 302, "failed", "SUPPLIER_ERROR"],
    ["unreadable", 200, "failed", "SUPPLIER_ERROR"],
  ] as const)(
    "a call that failed after it was sent (%s, %s) is %s with %s and its row",
    async (kind: PkfareFailureKind, status, outcome, code) => {
      const answer = await harness(new PkfareCallError(kind, "Shopping", status, "sreq_9")).call.send(
        fakeCallContext(),
        REQUEST,
      );
      expect(answer).toMatchObject({ outcome, error: { code } });
      expect(answer.outcome === "failed" || answer.outcome === "timed_out" ? answer.call : undefined).toEqual(
        {
          supplierRequestId: "sreq_9",
          durationMs: expect.any(Number),
        },
      );
    },
  );

  it("a failed call without a row has no call record, and an error that is not the client's is thrown", async () => {
    const noRow = await harness(new PkfareCallError("network", "Shopping", null, null)).call.send(
      fakeCallContext(),
      REQUEST,
    );
    expect(noRow).toEqual({ outcome: "failed", error: new AppError("SUPPLIER_UNAVAILABLE"), call: null });
    await expect(harness(new TypeError("a defect")).call.send(fakeCallContext(), REQUEST)).rejects.toThrow(
      "a defect",
    );
  });
});

describe("the PKFare search deadline [OBE-160]", () => {
  // 2026-12-23 (OBE-167 step 4): the number of OBE-167's timed runs (ota/docs/performance.md §15), provisional until
  // PKFare confirms it; it was the engine's default, 30 000 ms, until then. Updated expectations by design.
  it("is 8200 ms, fixed by OBE-167 from its timed runs (provisional), below the engine's default deadline [OBE-167]", () => {
    expect(PKFARE_SEARCH_DEADLINE_MS).toBe(8_200);
    expect(PKFARE_SEARCH_DEADLINE_MS).toBeLessThan(DEFAULT_SEARCH_DEADLINE_MS);
    // It lets an answer at the sandbox's 95th percentile of Shopping (8041 ms, pkfare-facts.md 14.1) through.
    expect(PKFARE_SEARCH_DEADLINE_MS).toBeGreaterThan(8_041);
    expect(PKFARE_SEARCH_DEADLINE_MS).toBeLessThan(DEFAULT_PKFARE_LIMITS.timeoutMs.Shopping);
    expect(harness(answered("0")).call.deadlineMs).toBe(PKFARE_SEARCH_DEADLINE_MS);
    expect(harness(answered("0")).call.deadlineMs).toBe(8_200);
  });

  it("is never later than the client's time-out of Shopping, which a test shortens through PKFARE_LIMITS", () => {
    const h = harness(answered("0"), { ok: true, target: TARGET }, { Shopping: 1_000 });
    expect(h.call.deadlineMs).toBe(1_000);
    expect(h.client.timeoutMsOf).toHaveBeenCalledWith("Shopping");
    // A client time-out above the number leaves the number.
    expect(harness(answered("0"), { ok: true, target: TARGET }, { Shopping: 45_000 }).call.deadlineMs).toBe(
      PKFARE_SEARCH_DEADLINE_MS,
    );
    expect(harness(answered("0"), { ok: true, target: TARGET }, { Shopping: 8_201 }).call.deadlineMs).toBe(
      8_200,
    );
    expect(harness(answered("0"), { ok: true, target: TARGET }, { Shopping: 8_199 }).call.deadlineMs).toBe(
      8_199,
    );
  });
});
