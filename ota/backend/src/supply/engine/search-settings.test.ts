// The engine's optional settings resolver (OBE-193; supply-engine.ts, "Stored rules for the deadlines, the shares, the
// preferred source and the minimum saving"), with a stub resolver over two fake sources (test/supply/fake-adapter.ts):
// an engine built with three parameters, as the 22 constructions of the tests before this task, keeps the defaults; the
// resolver is asked once per search, after the pre-action hooks and before the fan-out, with the sources to call only,
// frozen, and not at all when no source is called; its deadline replaces the declared one at `deadlineOf`; its merge
// settings reach the merge; and an answer outside its shape, or a resolver that throws, fails the search closed with
// one `supply.hook_failed` event that names the resolver. The API's resolver is tested in
// src/supply/rules/search-settings.test.ts.
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../../test/supply/fake-adapter";
import type { NeutralOffer, SearchQuery } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import type { HookBinding, SearchPreActionInput } from "./hooks";
import { DEFAULT_MERGE_SETTINGS } from "./merge";
import type { SourceDirectory } from "./routing";
import {
  HOOK_FAILED_EVENT,
  SupplyEngine,
  type SearchAnswer,
  type SearchSettings,
  type SearchSettingsInput,
  type SearchSettingsResolver,
} from "./supply-engine";

const SUP_A = "sup_AAAAAAAAAAAAAAAA";
const SUP_B = "sup_BBBBBBBBBBBBBBBB";

const QUERY: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "LHR",
    destinationLocationCode: "JFK",
    departureDate: "2027-03-01",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
};

const source = (supplier: string, supplyId: string): SupplySource =>
  Object.freeze({
    supplier,
    supplyId,
    tenantId: "ten_fake",
    environment: "test",
    connectionId: `sc_${supplier}`,
  });

/** A stub resolver that answers `answer` (or what `answer` answers) and records its inputs. */
function stub(answer: SearchSettings | undefined | (() => unknown)): SearchSettingsResolver & {
  readonly asked: SearchSettingsInput[];
} {
  const asked: SearchSettingsInput[] = [];
  return {
    name: "stub settings",
    asked,
    searchSettings: (input) => {
      asked.push(input);
      return Promise.resolve(
        (typeof answer === "function" ? answer() : answer) as SearchSettings | undefined,
      );
    },
  };
}

/** The engine over the fake sources `a` and `b` (in this order), with `bindings` and the resolver `resolver`. */
function engineOf(
  resolver?: SearchSettingsResolver,
  bindings: readonly HookBinding[] = [],
  declaredMs?: number,
) {
  const options = declaredMs === undefined ? {} : { searchDeadlineMs: declaredMs };
  const a = new FakeAdapter({ supplier: "a", ...options });
  const b = new FakeAdapter({ supplier: "b", ...options });
  const directory: SourceDirectory = {
    sources: vi.fn(() => Promise.resolve({ sources: [source("a", SUP_A), source("b", SUP_B)], notOn: [] })),
    adapter: (supplier: string) => (supplier === "a" ? a : b),
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const engine =
    resolver === undefined
      ? new SupplyEngine(directory, bindings, logger as unknown as PinoLogger)
      : new SupplyEngine(directory, bindings, logger as unknown as PinoLogger, resolver);
  return { a, b, engine, logger };
}

function searched(answer: SearchAnswer): Extract<SearchAnswer, { kind: "searched" }> {
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

const offers = (name: string, count: number): NeutralOffer[] =>
  Array.from({ length: count }, (_, index) =>
    fakeOffer({ supplierOfferRef: `${name}-${String(index + 1)}` }),
  );

const kept = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  (answer.merge ?? []).map(({ source: { supplier }, kept: count }) => [supplier, count]);

describe("the engine's settings resolver [OBE-193]", () => {
  it("an engine built without one, or one that answers nothing, keeps the defaults", async () => {
    for (const resolver of [undefined, stub(undefined)]) {
      const h = engineOf(resolver);
      h.a.scriptSearch({ outcome: "ok", offers: offers("a", 6) });
      h.b.scriptSearch({ outcome: "ok", offers: offers("b", 6) });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY, undefined, 6));
      expect(kept(answer)).toEqual([
        ["a", 3],
        ["b", 3],
      ]);
      expect(h.logger.error).not.toHaveBeenCalled();
    }
  });

  it("is asked once, after the pre-action hooks, with the call, the query and the sources to call only, frozen", async () => {
    const resolver = stub(undefined);
    const removeB: HookBinding = {
      name: "remove b",
      hook: "pre-action",
      action: "search",
      run: (input: SearchPreActionInput) => ({
        sources: input.sources.filter(({ supplier }) => supplier !== "b"),
      }),
    };
    const h = engineOf(resolver, [removeB]);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 1) });
    await h.engine.search(fakeCallContext({ requestId: "req_settings" }), QUERY);
    expect(resolver.asked).toHaveLength(1);
    const [input] = resolver.asked;
    expect(input?.sources).toEqual([{ supplier: "a", supplyId: SUP_A }]);
    expect(input?.call).toEqual({
      tenantId: "ten_fake",
      environment: "test",
      operation: "flights.search",
      requestId: "req_settings",
    });
    expect(input?.query).toEqual(QUERY);
    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(input?.sources)).toBe(true);
    expect(Object.isFrozen(input?.query)).toBe(true);
    // Asked before the fan-out: no source had been sent when it was asked.
    expect(h.b.callsOf("search.send")).toEqual([]);
  });

  it("is not asked when the search calls no source", async () => {
    const resolver = stub(undefined);
    const removeAll: HookBinding = {
      name: "remove all",
      hook: "pre-action",
      action: "search",
      run: () => ({ sources: [] }),
    };
    const h = engineOf(resolver, [removeAll]);
    const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["skipped", "skipped"]);
    expect(resolver.asked).toEqual([]);
  });

  it("applies its deadlines per source in place of the declared one, and its settings in the merge", async () => {
    vi.useFakeTimers();
    try {
      const resolver = stub({
        deadlines: [null, 100],
        merge: { ...DEFAULT_MERGE_SETTINGS, shares: { percents: new Map([[SUP_A, 80]]) } },
      });
      const h = engineOf(resolver, [], 5_000);
      h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10), delayMs: 200 });
      h.b.scriptSearch({ outcome: "ok", offers: offers("b", 10), delayMs: 200 });
      const pending = h.engine.search(fakeCallContext(), QUERY, undefined, 5);
      await vi.advanceTimersByTimeAsync(200);
      const answer = searched(await pending);
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "timed_out"]);
      expect(kept(answer)).toEqual([["a", 5]]);

      const shared = engineOf(
        stub({
          deadlines: [null, null],
          merge: { ...DEFAULT_MERGE_SETTINGS, shares: { percents: new Map([[SUP_A, 80]]) } },
        }),
      );
      shared.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
      shared.b.scriptSearch({ outcome: "ok", offers: offers("b", 10) });
      const both = shared.engine.search(fakeCallContext(), QUERY, undefined, 5);
      await vi.advanceTimersByTimeAsync(0);
      expect(kept(searched(await both))).toEqual([
        ["a", 4],
        ["b", 1],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "no object", answer: "settings" },
    { name: "a list of another length", answer: { deadlines: [null], merge: DEFAULT_MERGE_SETTINGS } },
    {
      name: "a deadline that is no positive number",
      answer: { deadlines: [null, -5], merge: DEFAULT_MERGE_SETTINGS },
    },
    {
      name: "a deadline that is not finite",
      answer: { deadlines: [Infinity, null], merge: DEFAULT_MERGE_SETTINGS },
    },
    { name: "no merge settings", answer: { deadlines: [null, null] } },
    {
      name: "a share rule the merge does not know",
      answer: { deadlines: [null, null], merge: { ...DEFAULT_MERGE_SETTINGS, shares: "weighted" } },
    },
    {
      name: "a share outside 0 to 100",
      answer: {
        deadlines: [null, null],
        merge: { ...DEFAULT_MERGE_SETTINGS, shares: { percents: new Map([[SUP_A, 120]]) } },
      },
    },
    {
      name: "a minimum saving that is no decimal string",
      answer: { deadlines: [null, null], merge: { ...DEFAULT_MERGE_SETTINGS, minimumSaving: "-1" } },
    },
    {
      name: "a preferred source that is no string",
      answer: { deadlines: [null, null], merge: { ...DEFAULT_MERGE_SETTINGS, preferredSource: 7 } },
    },
    {
      name: "a member that throws when read",
      answer: Object.defineProperty({ merge: DEFAULT_MERGE_SETTINGS }, "deadlines", {
        get: () => {
          throw new Error("boom");
        },
        enumerable: true,
      }),
    },
  ])("closes the search with 503 for an answer outside its shape: $name", async ({ answer }) => {
    const h = engineOf(stub(() => answer));
    const result = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(result.offers).toEqual([]);
    expect(result.sources.map(({ outcome }) => outcome)).toEqual(["failed", "failed"]);
    expect(h.a.callsOf("search.send")).toEqual([]);
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        handler: "stub settings",
        failure: "outside_row",
        hook: "pre-action",
        closed: true,
      }),
      HOOK_FAILED_EVENT,
    );
  });

  it("closes the search with 503 when it throws, with one event that names it", async () => {
    const resolver: SearchSettingsResolver = {
      name: "stub settings",
      searchSettings: () => Promise.reject(new Error("read failed")),
    };
    const h = engineOf(resolver);
    const result = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(
      result.sources.map((answer) => [answer.outcome, (answer as { error?: { code: string } }).error?.code]),
    ).toEqual([
      ["failed", "SERVICE_UNAVAILABLE"],
      ["failed", "SERVICE_UNAVAILABLE"],
    ]);
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ handler: "stub settings", failure: "threw", action: "search", source: null }),
      HOOK_FAILED_EVENT,
    );
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain("read failed");
  });
});
