// Unit tests of the Amadeus adapter's search call (OBE-115; search-call.ts, amadeus.adapter.ts "Search"): `prepare` is
// today's `buildAmadeusSearch` with its problems, `send` reads Flight Offers Search's answer with the adapter's reader
// and answers the outcome of a client error, and the deadline is the client's timeout. The client is a fake; the
// answer is the stub's recorded Flight Offers Search answer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import { parseSearchDefaults } from "../../../shopping/offers.mapper";
import type { SearchQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { DEFAULT_AMADEUS_LIMITS } from "./limits";
import { AmadeusSearchCall } from "./search-call";
import { buildAmadeusSearch, type AmadeusSearchRequest } from "./search-request";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures");

/** The `body` of the stub's recorded Flight Offers Search answer: five one-way offers in EUR. */
const SEARCH_ANSWER = (
  JSON.parse(readFileSync(join(FIXTURES, "flight-offers-search/success.json"), "utf8")) as {
    body: { data: unknown[]; dictionaries: Record<string, unknown> };
  }
).body;

const SIMPLE = {
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
} as SearchQuery["request"];

const query = (
  request: SearchQuery["request"] = SIMPLE,
  scope: SearchQuery["scope"] = "customer",
): SearchQuery => ({
  request,
  currency: "EUR",
  defaults: parseSearchDefaults({}),
  scope,
});

/** A fake client answering `body` (or failing with `error`) on both Flight Offers Search calls. */
function fakeClient(reply: { body?: unknown; error?: unknown } = { body: SEARCH_ANSWER }) {
  const answer = (..._args: unknown[]): Promise<unknown> =>
    reply.error === undefined
      ? Promise.resolve({ body: reply.body, call: { supplierRequestId: "sreq_1", durationMs: 42 } })
      : Promise.reject(reply.error);
  const client = {
    getFlightOffers: vi.fn(answer),
    searchFlightOffers: vi.fn(answer),
    timeoutMsOf: vi.fn(
      (name: keyof typeof DEFAULT_AMADEUS_LIMITS.timeoutMs) => DEFAULT_AMADEUS_LIMITS.timeoutMs[name],
    ),
  };
  return { client, call: new AmadeusSearchCall(client as unknown as AmadeusClient) };
}

function prepared(request: SearchQuery["request"] = SIMPLE): AmadeusSearchRequest {
  const preparation = fakeClient().call.prepare(query(request));
  if (preparation.kind !== "prepared") {
    throw new Error("the request was not prepared");
  }
  return preparation.request;
}

describe("the Amadeus search call [OBE-115]", () => {
  it("prepares today's request with today's problems, and never skips", () => {
    const { call } = fakeClient();
    expect(call.prepare(query())).toEqual({
      kind: "prepared",
      request: buildAmadeusSearch(SIMPLE, "EUR", parseSearchDefaults({}), "customer"),
    });
    const conflict = {
      ...SIMPLE,
      includedAirlineCodes: ["AF"],
      excludedAirlineCodes: ["IB"],
    } as SearchQuery["request"];
    expect(call.prepare(query(conflict))).toEqual({
      kind: "problem",
      problem: buildAmadeusSearch(conflict, "EUR", parseSearchDefaults({}), "customer"),
    });
  });

  it("declares the client's timeout of Flight Offers Search as its deadline", () => {
    const { call, client } = fakeClient();
    expect(call.deadlineMs).toBe(DEFAULT_AMADEUS_LIMITS.timeoutMs.getFlightOffers);
    client.timeoutMsOf.mockImplementation((name) => (name === "searchFlightOffers" ? 1_200 : 800));
    expect(call.deadlineMs).toBe(1_200);
  });

  it("sends the prepared request with the call's ids and the engine's signal, and reads the answer in its order", async () => {
    const { call, client } = fakeClient();
    const controller = new AbortController();
    const context = fakeCallContext({ searchId: "srch_1", signal: controller.signal });
    const request = prepared() as Extract<AmadeusSearchRequest, { operationId: "getFlightOffers" }>;
    const answer = await call.send(context, request);

    expect(client.getFlightOffers).toHaveBeenCalledExactlyOnceWith(
      {
        tenantId: context.tenantId,
        environment: context.environment,
        operation: context.operation,
        requestId: context.requestId,
        searchId: "srch_1",
      },
      { query: request.query },
      { signal: controller.signal },
    );
    expect(client.searchFlightOffers).not.toHaveBeenCalled();
    if (answer.outcome !== "ok") {
      throw new Error(`expected ok, got ${answer.outcome}`);
    }
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(
      SEARCH_ANSWER.data.map((offer) => (offer as { id: string }).id),
    );
    expect(answer.offers.map(({ position }) => position)).toEqual(
      SEARCH_ANSWER.data.map((_, index) => index),
    );
    expect(answer.offers.map(({ payload }) => payload)).toEqual(SEARCH_ANSWER.data);
    expect(answer.unreadable).toBe(0);
    expect(answer.call).toEqual({ supplierRequestId: "sreq_1", durationMs: 42 });
    expect(answer.dictionaries).toBe(SEARCH_ANSWER.dictionaries);
    expect(answer.cityOfAirport).toMatchObject({ MAD: "MAD" });
  });

  it("sends an ADVANCED search as the POST body", async () => {
    const { call, client } = fakeClient();
    const advanced = {
      mode: "advanced",
      query: {
        originDestinations: [
          {
            id: "1",
            originLocationCode: "MAD",
            destinationLocationCode: "PAR",
            departureDateTimeRange: { date: "2027-01-15" },
          },
        ],
        travelers: [{ id: "1", travelerType: "ADULT" }],
        sources: ["GDS"],
      },
    } as SearchQuery["request"];
    const request = prepared(advanced);
    await call.send(fakeCallContext(), request);
    expect(client.searchFlightOffers).toHaveBeenCalledOnce();
    expect(client.searchFlightOffers.mock.calls[0]?.[1]).toEqual({
      body: (request as { body: unknown }).body,
    });
    expect(client.getFlightOffers).not.toHaveBeenCalled();
  });

  it("counts unreadable offers, keeps the rank of the readable ones, and answers empty when none can be read", async () => {
    const [first, second] = SEARCH_ANSWER.data;
    const mixed = fakeClient({
      body: {
        data: [{ id: "x" }, first, "junk", second],
        meta: {
          oneWayCombinations: [
            { originDestinationId: "1", flightOfferIds: ["1", 2] },
            { flightOfferIds: ["1"] },
          ],
        },
      },
    });
    const answer = await mixed.call.send(fakeCallContext(), prepared());
    expect(answer).toMatchObject({ outcome: "ok", unreadable: 2, cityOfAirport: {}, warnings: undefined });
    expect(answer.outcome === "ok" && answer.offers.map(({ position }) => position)).toEqual([1, 3]);
    expect(answer.outcome === "ok" && answer.oneWayCombinations).toEqual([
      { originDestinationId: "1", offerRefs: ["1"] },
    ]);

    const unreadable = await fakeClient({
      body: { data: [{ id: "x" }], warnings: [{ title: "W" }] },
    }).call.send(fakeCallContext(), prepared());
    expect(unreadable).toEqual({
      outcome: "empty",
      unreadable: 1,
      call: { supplierRequestId: "sreq_1", durationMs: 42 },
      dictionaries: undefined,
      warnings: [{ title: "W" }],
      oneWayCombinations: [],
    });
  });

  it("answers timed_out for 504 SUPPLIER_TIMEOUT, failed for any other client error, and throws a defect", async () => {
    for (const [code, outcome] of [
      ["SUPPLIER_TIMEOUT", "timed_out"],
      ["SUPPLIER_ERROR", "failed"],
      ["SUPPLIER_NOT_CONFIGURED", "failed"],
      ["RATE_LIMITED", "failed"],
    ] as const) {
      const error = new AppError(code);
      const answer = await fakeClient({ error }).call.send(fakeCallContext(), prepared());
      expect(answer).toEqual({ outcome, error, call: null });
    }
    const defect = new TypeError("a bug");
    await expect(fakeClient({ error: defect }).call.send(fakeCallContext(), prepared())).rejects.toBe(defect);
  });
});
