// The merge of a search (OBE-116, its step 7; multi-supplier plan §4.1, plan key E2-09): equal shares of the limit, an
// odd limit, a short, an empty and a failed source, three sources, a source skipped for the currency, and one source
// alone, through the engine with fake sources (test/supply/fake-adapter.ts) and as the pure functions of merge.ts.
// The last block pins the limit SearchesService gives the merge (`mergeLimitOf`), that the service hands it to the
// engine's `search`, and that its `search.offers_skipped` log still counts an offer in another currency, which the merge
// now drops: their own unit tests would sit in src/shopping/searches.service.test.ts, which the block keeps out of its
// files unless the service's constructor or the input of `complete` changes (neither does).
// 2026-11-30 (OBE-117, its step 6): the removal of like-for-like duplicates across sources, with two fake sources: equal
// flights, cabins, bags and conditions; a different flight, cabin, bag allowance or condition; an unknown condition;
// cheaper below and above the minimum saving of a preferred source; no preferred source; a tie; the place of a removed
// offer passing on; its count as dropped; and, through `SearchesService.complete`, that it is not stored. The last
// blocks pin `likeForLikeKey` and `removeDuplicates` as pure functions.
// 2026-12-08 (OBE-193): the shares that rules set (`RuleShares`), as the pure `ruleShares` and through `mergeOffers`:
// a source's place of its percent, the rest divided equally among the sources without one, the unused part passed on
// (shares below 100 percent, a short source, the rounding), shares above 100 percent cut in the registry's order, and a
// share rule the merge does not know refused. The resolver that sets them is tested in
// src/supply/rules/search-settings.test.ts.
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import {
  FAKE_CAPABILITIES,
  FakeAdapter,
  fakeCallContext,
  fakeOffer,
} from "../../../test/supply/fake-adapter";
import { SearchesService, mergeLimitOf } from "../../shopping/searches.service";
import type { RequestTenant } from "../../tenancy/tenant-context";
import type {
  NeutralFareDetail,
  NeutralItinerary,
  NeutralOffer,
  NeutralSegment,
  NeutralTravellerPricing,
  SearchQuery,
} from "../interface";
import { UnknownSupplierError, type SupplySource } from "../registry/supply-registry";
import type { HookBinding, SearchPostMergeInput } from "./hooks";
import {
  DEFAULT_MERGE_SETTINGS,
  equalShares,
  likeForLikeKey,
  mergeOffers,
  quotesCurrency,
  removeDuplicates,
  ruleShares,
  type MergeSettings,
} from "./merge";
import type { SourceDirectory } from "./routing";
import { SupplyEngine, type SearchAnswer } from "./supply-engine";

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

function source(supplier: string, supplyId: string | null = null): SupplySource {
  return Object.freeze({
    supplier,
    supplyId,
    tenantId: "ten_fake",
    environment: "test",
    connectionId: `sc_${supplier}`,
  });
}

/**
 * `count` offers of the source `name`, referenced `<name>-1` … `<name>-<count>`, in EUR unless `currency` says
 * otherwise. Their totals go up and down along the answer, so an order by price is not the answer's order.
 */
function offers(name: string, count: number, currency = "EUR"): NeutralOffer[] {
  return Array.from({ length: count }, (_, index) => {
    const total = `${String(400 + ((index * 37) % 11) * 10)}.00`;
    return fakeOffer({
      supplierOfferRef: `${name}-${String(index + 1)}`,
      price: { currency, total, base: total, grandTotal: total, fees: [] },
    });
  });
}

/**
 * The engine over the fake sources `on`, each on in this order (the registry's), and the sources `off`, not on; a
 * source's supply id is the one `supplyIds` names for its supplier, `null` otherwise.
 */
function engineOf(
  on: readonly FakeAdapter[],
  {
    off = [],
    bindings = [],
    supplyIds = {},
  }: {
    off?: readonly FakeAdapter[];
    bindings?: readonly HookBinding[];
    supplyIds?: Readonly<Record<string, string>>;
  } = {},
) {
  const all = [...on, ...off];
  const directory: SourceDirectory = {
    sources: vi.fn(() =>
      Promise.resolve({
        sources: on.map((adapter) => source(adapter.supplier, supplyIds[adapter.supplier] ?? null)),
        notOn: off.map((adapter) => ({
          supplier: adapter.supplier,
          reason: "connection_not_active" as const,
        })),
      }),
    ),
    adapter: (supplier: string) => {
      const adapter = all.find((candidate) => candidate.supplier === supplier);
      if (adapter === undefined) {
        throw new UnknownSupplierError(supplier);
      }
      return adapter;
    },
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return new SupplyEngine(directory, bindings, logger as unknown as PinoLogger);
}

function searched(answer: SearchAnswer): Extract<SearchAnswer, { kind: "searched" }> {
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

/** The merged list as `<supplier>:<reference>`, in its order. */
const refs = (answer: Extract<SearchAnswer, { kind: "searched" }>): string[] =>
  answer.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`);

/** `<name>:<name>-<n>` for each n of `numbers`. */
const named = (name: string, ...numbers: number[]): string[] =>
  numbers.map((number) => `${name}:${name}-${String(number)}`);

/** What the merge kept and dropped of each source, as `[supplier, kept, dropped, otherCurrency]`. */
const counts = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  (answer.merge ?? []).map(({ source: { supplier }, kept, dropped, otherCurrency }) => [
    supplier,
    kept,
    dropped,
    otherCurrency,
  ]);

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** Two fake sources, `a` before `b` in the registry. */
function twoSources() {
  const a = new FakeAdapter({ supplier: "a" });
  const b = new FakeAdapter({ supplier: "b" });
  return { a, b, engine: engineOf([a, b]) };
}

describe("the merge through the engine, with two fake sources", () => {
  it("gives each source half of the limit, in the order of its answer, and never more than the limit [OBE-116 AC2]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: offers("a", 8) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 8) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    // Each source's first five offers, the sources one after the other in the registry's order.
    expect(refs(answer)).toEqual([...named("a", 1, 2, 3, 4, 5), ...named("b", 1, 2, 3, 4, 5)]);
    expect(counts(answer)).toEqual([
      ["a", 5, 3, 0],
      ["b", 5, 3, 0],
    ]);
    // The sources' own answers keep what they answered: the offers received are counted from them.
    expect(answer.sources.map((entry) => entry.outcome === "ok" && entry.offers.length)).toEqual([8, 8]);
  });

  it("gives the remainder of an odd limit to the first source in the registry's order [OBE-116]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: offers("a", 8) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 8) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 7));
    expect(refs(answer)).toEqual([...named("a", 1, 2, 3, 4), ...named("b", 1, 2, 3)]);
  });

  it("passes a short source's unused share to the other source [OBE-116 AC2]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: offers("a", 2) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 10) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 8));
    expect(refs(answer)).toEqual([...named("a", 1, 2), ...named("b", ...range(1, 6))]);
    expect(counts(answer)).toEqual([
      ["a", 2, 0, 0],
      ["b", 6, 4, 0],
    ]);
  });

  it("passes an empty source's share to the other source [OBE-116 AC2]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "empty" });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 10) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 6));
    expect(refs(answer)).toEqual(named("b", ...range(1, 6)));
    expect(counts(answer)).toEqual([
      ["a", 0, 0, 0],
      ["b", 6, 4, 0],
    ]);
  });

  it.each(["failed", "timed_out"] as const)(
    "gives a source that %s no share: the other source takes the whole limit [OBE-116]",
    async (outcome) => {
      const { a, b, engine } = twoSources();
      a.scriptSearch({ outcome });
      b.scriptSearch({ outcome: "ok", offers: offers("b", 10) });
      const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 6));
      expect(answer.sources.map(({ outcome: answered }) => answered)).toEqual([outcome, "ok"]);
      expect(refs(answer)).toEqual(named("b", ...range(1, 6)));
      // Only the sources that answered are merged.
      expect(counts(answer)).toEqual([["b", 6, 4, 0]]);
    },
  );

  it("keeps every offer of both sources when they hold fewer than the limit, in the registry's order [OBE-116]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: offers("a", 3) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 2) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    expect(refs(answer)).toEqual([...named("a", 1, 2, 3), ...named("b", 1, 2)]);
  });

  it("keeps the registry's order of the sources, whichever answers first [OBE-116]", async () => {
    const b = new FakeAdapter({ supplier: "b" });
    const a = new FakeAdapter({ supplier: "a" });
    // b comes first in the registry; a answers first.
    b.scriptSearch({ outcome: "ok", offers: offers("b", 4), delayMs: 5 });
    a.scriptSearch({ outcome: "ok", offers: offers("a", 4) });
    const answer = searched(await engineOf([b, a]).search(fakeCallContext(), QUERY, undefined, 5));
    expect(refs(answer)).toEqual([...named("b", 1, 2, 3), ...named("a", 1, 2)]);
  });

  it("drops an offer in another currency, counts it for its source and converts no amount [OBE-116 AC3]", async () => {
    const { a, b, engine } = twoSources();
    const [first, second, third] = offers("a", 3);
    const dollars = offers("x", 1, "USD")[0] as NeutralOffer;
    a.scriptSearch({ outcome: "ok", offers: [first, dollars, second, third] as NeutralOffer[] });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 4) });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 6));
    // The dollar offer takes no place in a's share: a keeps its three offers in euros.
    expect(refs(answer)).toEqual([...named("a", 1, 2, 3), ...named("b", 1, 2, 3)]);
    expect(counts(answer)).toEqual([
      ["a", 3, 1, 1],
      ["b", 3, 1, 0],
    ]);
    expect(answer.offers.map(({ offer }) => offer.price)).toEqual(
      [first, second, third, ...offers("b", 3)].map((offer) => offer?.price),
    );
  });

  it("gives the post-merge hooks the merged list, cut at the limit [OBE-116]", async () => {
    const seen = vi.fn();
    const a = new FakeAdapter({ supplier: "a" });
    const b = new FakeAdapter({ supplier: "b" });
    const engine = engineOf([a, b], {
      bindings: [
        {
          name: "search post-merge",
          hook: "post-merge",
          action: "search",
          run: (input: SearchPostMergeInput) => {
            seen(
              input.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`),
            );
            return undefined;
          },
        },
      ],
    });
    a.scriptSearch({ outcome: "ok", offers: offers("a", 3) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 3) });
    await engine.search(fakeCallContext(), QUERY, undefined, 4);
    expect(seen).toHaveBeenCalledExactlyOnceWith([...named("a", 1, 2), ...named("b", 1, 2)]);
  });

  it("keeps every offer in the search's currency when the caller gives no limit [OBE-116]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: offers("a", 3) });
    b.scriptSearch({ outcome: "ok", offers: [...offers("b", 2), ...offers("y", 1, "USD")] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY));
    expect(refs(answer)).toEqual([...named("a", 1, 2, 3), ...named("b", 1, 2)]);
  });
});

describe("three sources [OBE-116]", () => {
  it("divides the limit in three, the remainder to the first, and passes a short source's rest to the two others", async () => {
    const a = new FakeAdapter({ supplier: "a" });
    const b = new FakeAdapter({ supplier: "b" });
    const c = new FakeAdapter({ supplier: "c" });
    const engine = engineOf([a, b, c]);
    a.scriptSearch({ outcome: "ok", offers: offers("a", 9) }, { outcome: "ok", offers: offers("a", 9) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 9) }, { outcome: "ok", offers: offers("b", 1) });
    c.scriptSearch({ outcome: "ok", offers: offers("c", 9) }, { outcome: "ok", offers: offers("c", 9) });
    const even = searched(await engine.search(fakeCallContext(), QUERY, undefined, 11));
    expect(refs(even)).toEqual([
      ...named("a", ...range(1, 5)),
      ...named("b", 1, 2, 3),
      ...named("c", 1, 2, 3),
    ]);
    // b holds one offer: the ten other places go to a and c, five each.
    const short = searched(await engine.search(fakeCallContext(), QUERY, undefined, 11));
    expect(refs(short)).toEqual([
      ...named("a", ...range(1, 5)),
      ...named("b", 1),
      ...named("c", ...range(1, 5)),
    ]);
    expect(short.offers).toHaveLength(11);
  });
});

describe("a source skipped for the currency [OBE-116 AC3]", () => {
  /** b quotes US dollars only; the search is in euros. */
  function dollarSource() {
    const a = new FakeAdapter({ supplier: "a" });
    const b = new FakeAdapter({
      supplier: "b",
      capabilities: { searchLimits: { ...FAKE_CAPABILITIES.searchLimits, currencies: ["USD"] } },
    });
    a.scriptSearch({ outcome: "ok", offers: offers("a", 8) });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 8) });
    return { a, b, engine: engineOf([a, b]) };
  }

  it("is not called, answers skipped with the reason currency, and the other source takes the whole limit", async () => {
    const { a, b, engine } = dollarSource();
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 6));
    expect(answer.sources.map((entry) => [entry.source.supplier, entry.outcome])).toEqual([
      ["a", "ok"],
      ["b", "skipped"],
    ]);
    expect(answer.sources[1]).toEqual({ source: source("b"), outcome: "skipped", reason: "currency" });
    // Neither prepared nor sent.
    expect(b.calls).toEqual([]);
    expect(a.callsOf("search.send")).toHaveLength(1);
    expect(refs(answer)).toEqual(named("a", ...range(1, 6)));
  });

  it("is planned as skipped with the reason currency, without its prepare, and the plan's search does not call it", async () => {
    const { b, engine } = dollarSource();
    const plan = await engine.prepareSearch(fakeCallContext(), QUERY);
    expect(plan).toMatchObject({
      kind: "planned",
      sources: [
        { preparation: { kind: "prepared" } },
        { preparation: { kind: "skipped", reason: "currency" } },
      ],
    });
    if (plan.kind !== "planned") {
      throw new Error("expected a plan");
    }
    const answer = searched(await engine.search(fakeCallContext(), QUERY, plan, 6));
    expect(answer.sources[1]).toEqual({ source: source("b"), outcome: "skipped", reason: "currency" });
    expect(b.calls).toEqual([]);
  });

  it("is called when its declared currencies hold the search's, as a source that declares any", async () => {
    const a = new FakeAdapter({ supplier: "a" });
    const b = new FakeAdapter({
      supplier: "b",
      capabilities: { searchLimits: { ...FAKE_CAPABILITIES.searchLimits, currencies: ["USD", "EUR"] } },
    });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 2) });
    const answer = searched(await engineOf([a, b]).search(fakeCallContext(), QUERY, undefined, 6));
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["empty", "ok"]);
    expect(b.callsOf("search.send")).toHaveLength(1);
  });

  it("is read from the declaration of a source that is not on too, without its prepare", async () => {
    const a = new FakeAdapter({ supplier: "a" });
    const off = new FakeAdapter({
      supplier: "off",
      capabilities: { searchLimits: { ...FAKE_CAPABILITIES.searchLimits, currencies: ["USD"] } },
    });
    const plan = await engineOf([a], { off: [off] }).prepareSearch(fakeCallContext(), QUERY);
    expect(plan).toMatchObject({
      kind: "planned",
      preparations: [{ kind: "prepared" }, { kind: "skipped", reason: "currency" }],
    });
    expect(off.calls).toEqual([]);
  });
});

describe("one source alone [OBE-116 AC1]", () => {
  it("merges to the source's list cut at the limit, in the order of its answer", async () => {
    const a = new FakeAdapter({ supplier: "a" });
    const engine = engineOf([a]);
    a.scriptSearch({ outcome: "ok", offers: offers("a", 7) }, { outcome: "ok", offers: offers("a", 7) });
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 5)))).toEqual(
      named("a", ...range(1, 5)),
    );
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 150)))).toEqual(
      named("a", ...range(1, 7)),
    );
  });
});

describe("equalShares [OBE-116]", () => {
  it.each([
    { limit: 10, available: [8, 8], kept: [5, 5] },
    { limit: 11, available: [8, 8], kept: [6, 5] },
    { limit: 10, available: [9, 9, 9], kept: [4, 3, 3] },
    { limit: 11, available: [9, 9, 9], kept: [5, 3, 3] },
    { limit: 11, available: [2, 20], kept: [2, 9] },
    { limit: 11, available: [20, 2], kept: [9, 2] },
    { limit: 6, available: [0, 10], kept: [0, 6] },
    { limit: 11, available: [20, 0, 20], kept: [6, 0, 5] },
    { limit: 10, available: [1, 20, 20], kept: [1, 5, 4] },
    { limit: 11, available: [6, 20], kept: [6, 5] },
    { limit: 2, available: [9, 9, 9], kept: [2, 0, 0] },
    { limit: 5, available: [7], kept: [5] },
    { limit: 5, available: [3], kept: [3] },
    { limit: 0, available: [3, 3], kept: [0, 0] },
    { limit: Number.POSITIVE_INFINITY, available: [3, 4], kept: [3, 4] },
    { limit: 5, available: [], kept: [] },
  ])("shares $limit among $available as $kept", ({ limit, available, kept }) => {
    expect(equalShares(limit, available)).toEqual(kept);
  });

  it("never gives more than the limit or a source's offers, and gives a source less than an equal share only when it has no more", () => {
    for (let limit = 0; limit <= 13; limit += 1) {
      for (const available of [
        [0, 0],
        [1, 7],
        [5, 5],
        [3, 0, 9],
        [2, 4, 6, 1],
        [13, 13, 13],
      ]) {
        const kept = equalShares(limit, available);
        const total = kept.reduce((sum, count) => sum + count, 0);
        expect(total).toBe(
          Math.min(
            limit,
            available.reduce((sum, count) => sum + count, 0),
          ),
        );
        const share = Math.floor(limit / available.length);
        kept.forEach((count, index) => {
          const has = available[index] ?? 0;
          expect(count).toBeLessThanOrEqual(has);
          expect(count >= share || count === has).toBe(true);
        });
      }
    }
  });
});

describe("mergeOffers [OBE-116]", () => {
  it("refuses a limit that is not a whole number, and a share rule it does not know", () => {
    const one = [{ source: source("a"), offers: [] }];
    expect(() => mergeOffers(one, { limit: 2.5, currency: "EUR" })).toThrow(/whole number/);
    expect(() => mergeOffers(one, { limit: -1, currency: "EUR" })).toThrow(/whole number/);
    expect(() =>
      mergeOffers(
        one,
        { limit: 2, currency: "EUR" },
        { ...DEFAULT_MERGE_SETTINGS, shares: "weighted" as never },
      ),
    ).toThrow(/share rule/);
    // 2026-11-30 (OBE-117): the settings gained the preferred source and the minimum saving, with their defaults.
    expect(DEFAULT_MERGE_SETTINGS).toEqual({ shares: "equal", preferredSource: null, minimumSaving: "0" });
  });

  it("reads a declaration's currencies: any, or the search's among them", () => {
    const limits = FAKE_CAPABILITIES.searchLimits;
    expect(quotesCurrency(limits, "EUR")).toBe(true);
    expect(quotesCurrency({ ...limits, currencies: ["USD", "EUR"] }, "EUR")).toBe(true);
    expect(quotesCurrency({ ...limits, currencies: ["USD"] }, "EUR")).toBe(false);
    expect(quotesCurrency({ ...limits, currencies: [] }, "EUR")).toBe(false);
  });
});

describe("the limit SearchesService gives the merge (mergeLimitOf) [OBE-116]", () => {
  const simple = (max?: number): SearchQuery["request"] =>
    ({ ...QUERY.request, ...(max === undefined ? {} : { max }) }) as SearchQuery["request"];
  const advanced = (maxFlightOffers?: number): SearchQuery["request"] =>
    ({
      mode: "advanced",
      query: {
        originDestinations: [],
        travelers: [],
        sources: ["GDS"],
        ...(maxFlightOffers === undefined ? {} : { searchCriteria: { maxFlightOffers } }),
      },
    }) as unknown as SearchQuery["request"];
  const limitOf = (request: SearchQuery["request"], scope: SearchQuery["scope"], maxResults = 150): number =>
    mergeLimitOf({ ...QUERY, request, scope, defaults: { maxResults } });

  it("is what the search asks for, bounded by the storefront limit in customer scope, or that limit", () => {
    expect(limitOf(simple(), "customer")).toBe(150);
    expect(limitOf(simple(), "customer", 40)).toBe(40);
    expect(limitOf(simple(120), "customer")).toBe(120);
    expect(limitOf(simple(250), "customer", 40)).toBe(40);
    expect(limitOf(advanced(), "customer", 40)).toBe(40);
    expect(limitOf(advanced(30), "customer", 40)).toBe(30);
    expect(limitOf(advanced(100), "customer", 40)).toBe(40);
  });

  it("is bounded by 250 in console scope, whatever the storefront limit, and 250 when the search names none", () => {
    expect(limitOf(simple(), "console", 40)).toBe(250);
    expect(limitOf(simple(200), "console", 40)).toBe(200);
    expect(limitOf(advanced(), "console", 40)).toBe(250);
    expect(limitOf(advanced(400), "console")).toBe(250);
  });

  it("reads a maxFlightOffers that is not a whole number of at least 1 as its whole part, or as none", () => {
    expect(limitOf(advanced(2.5), "customer")).toBe(2);
    expect(limitOf(advanced(0), "customer", 40)).toBe(40);
    expect(limitOf(advanced(-3), "console")).toBe(250);
  });
});

describe("SearchesService and the merge [OBE-116]", () => {
  const TENANT = {
    tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "api_key", id: "key_1" },
    requestId: "req-1",
  } as unknown as RequestTenant;
  const NOW = new Date("2027-01-01T10:00:00.000Z");

  /** The service over fakes: `engine`, `repository` and `rules` as given, a transaction that runs its work at once. */
  function service(fakes: { engine?: object; repository?: object; rules?: object; console?: boolean }) {
    const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let next = 0;
    const searches = new SearchesService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work({}) } as never,
      { require: () => TENANT, requestId: () => TENANT.requestId } as never,
      { isConsoleScope: () => fakes.console === true } as never,
      (fakes.repository ?? {}) as never,
      (fakes.rules ?? {}) as never,
      (fakes.engine ?? {}) as never,
      { now: () => NOW } as never,
      { newId: (prefix: string) => `${prefix}_${String((next += 1)).padStart(26, "0")}` } as never,
      // A Redis that cannot answer: no single flight, the search runs at once.
      { status: "end" } as never,
      logger as never,
      // The owners of the sources (OBE-153): the fake sources have no supply id, so none is known.
      { supplySourceOfId: () => Promise.resolve(null), supplySource: () => Promise.resolve(null) } as never,
    );
    return { searches, logger };
  }

  it.each([
    { asked: "no max", scope: "customer", max: undefined, maxResults: 40, limit: 40 },
    { asked: "max 7", scope: "customer", max: 7, maxResults: 40, limit: 7 },
    { asked: "no max", scope: "console", max: undefined, maxResults: 40, limit: 250 },
  ] as const)(
    "gives the engine's search the limit $limit for a search in $scope scope with $asked and a storefront limit of $maxResults",
    async ({ scope, max, maxResults, limit }) => {
      const stop = new Error("stopped after the engine's search");
      const search = vi.fn((..._args: unknown[]) => Promise.reject(stop));
      const plan = { kind: "planned", sources: [], preparations: [] };
      const { searches } = service({
        console: scope === "console",
        engine: { prepareSearch: () => Promise.resolve(plan), search },
        repository: {
          settings: () =>
            Promise.resolve({ defaultCurrency: "EUR", offerTtlMinutes: 20, searchDefaults: { maxResults } }),
          currencies: () => Promise.resolve([{ code: "EUR", minorUnits: 2 }]),
          insertSearch: () => Promise.resolve(),
          failSearch: () => Promise.resolve(),
          insertSearchSources: () => Promise.resolve(),
        },
      });
      const body = { ...QUERY.request, ...(max === undefined ? {} : { max }) } as SearchQuery["request"];
      await expect(searches.create({ body } as never)).rejects.toBe(stop);
      expect(search).toHaveBeenCalledOnce();
      const [, query, given, limitGiven] = search.mock.calls[0] ?? [];
      expect(given).toBe(plan);
      expect(limitGiven).toBe(limit);
      expect(limitGiven).toBe(mergeLimitOf(query as SearchQuery));
    },
  );

  it("still counts an offer in another currency, which the merge dropped, in its search.offers_skipped log", async () => {
    const a = source("a");
    const { searches, logger } = service({
      rules: { loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }) },
      repository: {
        airports: () => Promise.resolve([]),
        cities: () => Promise.resolve([]),
        airlines: () => Promise.resolve([]),
        aircraft: () => Promise.resolve([]),
        currencies: () => Promise.resolve([]),
        insertOffers: () => Promise.resolve(),
        insertSearchSources: () => Promise.resolve(),
        completeSearch: () => Promise.resolve(),
      },
    });
    const answer: Extract<SearchAnswer, { kind: "searched" }> = {
      kind: "searched",
      sources: [
        {
          source: a,
          outcome: "ok",
          offers: [],
          unreadable: 1,
          cityOfAirport: {},
          call: { supplierRequestId: null, durationMs: 7 },
          dropped: 0,
          elapsedMs: 9,
        },
      ],
      offers: [],
      merge: [{ source: a, kept: 0, dropped: 2, otherCurrency: 2 }],
    };
    await (
      searches as unknown as {
        complete(tenant: RequestTenant, id: string, prepared: unknown, found: typeof answer): Promise<void>;
      }
    ).complete(
      TENANT,
      "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
      { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2, channel: "storefront" },
      answer,
    );
    // The unreadable offer and the two in another currency.
    expect(logger.warn).toHaveBeenCalledWith(
      { searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F", unreadable: 3, unpriced: 0 },
      "search.offers_skipped",
    );
  });
});

// ---- The removal of like-for-like duplicates across sources (OBE-117) ----------------------------------------------

/** Two supply ids of the fake sources (`sup_` plus 16 Crockford base32 characters). */
const SUP_A = "sup_AAAAAAAAAAAAAAAA";
const SUP_B = "sup_BBBBBBBBBBBBBBBB";

/** `total` in euros as a neutral price. */
const euros = (total: string): NeutralOffer["price"] => ({
  currency: "EUR",
  total,
  base: total,
  grandTotal: total,
  fees: [],
});

/**
 * The offer `<name>-<n>` of the fake's one flight (ZZ 100 LHR-JFK, economy, one checked bag) with known conditions (not
 * refundable, changeable) and the total `total` in euros; `overrides` replace whole members.
 */
function like(name: string, n: number, total: string, overrides: Partial<NeutralOffer> = {}): NeutralOffer {
  return fakeOffer({
    supplierOfferRef: `${name}-${String(n)}`,
    price: euros(total),
    refundable: false,
    changeable: true,
    ...overrides,
  });
}

/** `offer` with its first segment changed by `change`. */
function withSegment(offer: NeutralOffer, change: Partial<NeutralSegment>): NeutralOffer {
  const itinerary = offer.itineraries[0] as NeutralItinerary;
  const segment = itinerary.segments[0] as NeutralSegment;
  return { ...offer, itineraries: [{ ...itinerary, segments: [{ ...segment, ...change }] }] };
}

/** `offer` with every fare detail of every traveller changed by `change`. */
function withFare(offer: NeutralOffer, change: Partial<NeutralFareDetail>): NeutralOffer {
  return {
    ...offer,
    travelerPricings: offer.travelerPricings.map((pricing) => ({
      ...pricing,
      fareDetails: pricing.fareDetails.map((detail) => ({ ...detail, ...change })),
    })),
  };
}

/** Each offer as a source's answer holds it. */
const ranked = (...given: NeutralOffer[]) =>
  given.map((offer, index) => ({ payload: { offer: offer.supplierOfferRef }, offer, position: index }));

/** The pure merge of the sources `a` (first in the registry) and `b`, with the supply ids SUP_A and SUP_B. */
function mergeTwo(
  a: readonly NeutralOffer[],
  b: readonly NeutralOffer[],
  settings: Partial<MergeSettings> = {},
  limit = 10,
) {
  const merged = mergeOffers(
    [
      { source: source("a", SUP_A), offers: ranked(...a) },
      { source: source("b", SUP_B), offers: ranked(...b) },
    ],
    { limit, currency: "EUR" },
    { ...DEFAULT_MERGE_SETTINGS, ...settings },
  );
  return {
    refs: merged.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`),
    counts: merged.counts.map(({ source: { supplier }, kept, dropped, otherCurrency }) => [
      supplier,
      kept,
      dropped,
      otherCurrency,
    ]),
  };
}

describe("the removal of like-for-like duplicates through the engine, with two fake sources [OBE-117]", () => {
  it("keeps one of two like-for-like offers, the cheaper, before the post-merge hooks, and counts the other as dropped [OBE-117 AC1]", async () => {
    const seen = vi.fn();
    const a = new FakeAdapter({ supplier: "a" });
    const b = new FakeAdapter({ supplier: "b" });
    const engine = engineOf([a, b], {
      bindings: [
        {
          name: "search post-merge",
          hook: "post-merge",
          action: "search",
          run: (input: SearchPostMergeInput) => {
            seen(
              input.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`),
            );
            return undefined;
          },
        },
      ],
    });
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00")] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00")] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    expect(refs(answer)).toEqual(["b:b-1"]);
    expect(seen).toHaveBeenCalledExactlyOnceWith(["b:b-1"]);
    expect(counts(answer)).toEqual([
      ["a", 0, 1, 0],
      ["b", 1, 0, 0],
    ]);
    // The source's own answer keeps what it answered: its offer counts as received.
    expect(answer.sources.map((entry) => entry.outcome === "ok" && entry.offers.length)).toEqual([1, 1]);
  });

  it("keeps the first source's offer when it is the cheaper one [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "389.99")] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00")] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    expect(refs(answer)).toEqual(["a:a-1"]);
    expect(counts(answer)).toEqual([
      ["a", 1, 0, 0],
      ["b", 0, 1, 0],
    ]);
  });

  it("keeps the first source in the registry's order on a tie, with no preferred source [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00")] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "400.00")] });
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual(["a:a-1"]);
    // b first in the registry: b's offer stays.
    const first = new FakeAdapter({ supplier: "b" });
    const second = new FakeAdapter({ supplier: "a" });
    first.scriptSearch({ outcome: "ok", offers: [like("b", 1, "400.00")] });
    second.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00")] });
    expect(
      refs(searched(await engineOf([first, second]).search(fakeCallContext(), QUERY, undefined, 10))),
    ).toEqual(["b:b-1"]);
  });

  const cheaper = like("b", 1, "390.00");
  it.each([
    ["another marketing carrier", withSegment(cheaper, { carrierCode: "YY" })],
    ["another flight number", withSegment(cheaper, { number: "101" })],
    [
      "another departure airport",
      withSegment(cheaper, { departure: { iataCode: "LGW", terminal: null, at: "2027-03-01T10:00:00" } }),
    ],
    [
      "another arrival airport",
      withSegment(cheaper, { arrival: { iataCode: "EWR", terminal: null, at: "2027-03-01T13:00:00" } }),
    ],
    [
      "another departure time",
      withSegment(cheaper, { departure: { iataCode: "LHR", terminal: null, at: "2027-03-01T10:05:00" } }),
    ],
    [
      "another arrival time",
      withSegment(cheaper, { arrival: { iataCode: "JFK", terminal: null, at: "2027-03-01T13:05:00" } }),
    ],
    ["another cabin", withFare(cheaper, { cabin: "PREMIUM_ECONOMY" })],
    ["two checked bags", withFare(cheaper, { checkedBags: { quantity: 2, weight: null, weightUnit: null } })],
    [
      "a checked bag of 23 kg",
      withFare(cheaper, { checkedBags: { quantity: 1, weight: 23, weightUnit: "KG" } }),
    ],
    ["no checked bag", withFare(cheaper, { checkedBags: null })],
    ["another refund condition", { ...cheaper, refundable: true }],
    ["another change condition", { ...cheaper, changeable: false }],
  ])("keeps both offers when the other has %s [OBE-117 AC1]", async (_, other) => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00")] });
    b.scriptSearch({ outcome: "ok", offers: [other] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    expect(refs(answer)).toEqual(["a:a-1", "b:b-1"]);
    expect(counts(answer)).toEqual([
      ["a", 1, 0, 0],
      ["b", 1, 0, 0],
    ]);
  });

  it.each([
    ["an unknown refund condition on one", { refundable: null }, {}],
    ["an unknown change condition on one", { changeable: null }, {}],
    ["an unknown refund condition on both", { refundable: null }, { refundable: null }],
    ["an unknown change condition on both", { changeable: null }, { changeable: null }],
    [
      "unknown conditions on both",
      { refundable: null, changeable: null },
      { refundable: null, changeable: null },
    ],
  ] as const)(
    "keeps both offers with %s: such an offer is like no other offer [OBE-117 AC1]",
    async (_, ofA, ofB) => {
      const { a, b, engine } = twoSources();
      a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00", ofA)] });
      b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00", ofB)] });
      expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual([
        "a:a-1",
        "b:b-1",
      ]);
    },
  );

  it("gives the place of a removed offer to the other offers: the removal runs before the shares [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    // a-1 and b-1 are like for like, b-1 cheaper; the other offers' conditions are unknown, so none is a duplicate.
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00"), ...offers("a", 2).slice(1)] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00"), ...offers("b", 4).slice(1)] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 4));
    // a keeps its one offer left and b takes the three other places of the limit.
    expect(refs(answer)).toEqual(["a:a-2", "b:b-1", "b:b-2", "b:b-3"]);
    expect(counts(answer)).toEqual([
      ["a", 1, 1, 0],
      ["b", 3, 1, 0],
    ]);
  });

  it("never compares two offers of one source: with one source, or a second source without such an offer, both stay [OBE-117]", async () => {
    const alone = new FakeAdapter({ supplier: "a" });
    alone.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00"), like("a", 2, "380.00")] });
    expect(refs(searched(await engineOf([alone]).search(fakeCallContext(), QUERY, undefined, 10)))).toEqual([
      "a:a-1",
      "a:a-2",
    ]);
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00"), like("a", 2, "380.00")] });
    b.scriptSearch({ outcome: "ok", offers: offers("b", 1) });
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual([
      "a:a-1",
      "a:a-2",
      "b:b-1",
    ]);
  });

  it("keeps every offer of the key of the winning source, whose cheapest offer is compared [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "420.00"), like("a", 2, "400.00")] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "410.00")] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    expect(refs(answer)).toEqual(["a:a-1", "a:a-2"]);
    expect(counts(answer)).toEqual([
      ["a", 2, 0, 0],
      ["b", 0, 1, 0],
    ]);
  });

  it("counts a removed offer as dropped and an offer in another currency in otherCurrency too [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({
      outcome: "ok",
      offers: [like("a", 1, "400.00"), offers("x", 1, "USD")[0] as NeutralOffer],
    });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00")] });
    expect(counts(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual([
      ["a", 0, 2, 1],
      ["b", 1, 0, 0],
    ]);
  });

  it("compares the net total with additional services (price.grandTotal), not price.total [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00")] });
    b.scriptSearch({
      outcome: "ok",
      offers: [like("b", 1, "380.00", { price: { ...euros("380.00"), grandTotal: "410.00" } })],
    });
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual(["a:a-1"]);
  });

  it("keeps an offer whose total is no decimal string: it takes part in no comparison [OBE-117]", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00", { price: euros("4e2") })] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00")] });
    expect(refs(searched(await engine.search(fakeCallContext(), QUERY, undefined, 10)))).toEqual([
      "a:a-1",
      "b:b-1",
    ]);
  });
});

describe("the winner of like-for-like offers: the preferred source and the minimum saving [OBE-117]", () => {
  it.each([
    { a: "400.00", b: "390.01", stays: "a:a-1", why: "b is cheaper by less than the minimum saving" },
    { a: "400.00", b: "390.00", stays: "b:b-1", why: "b is cheaper by the minimum saving" },
    { a: "400.00", b: "389.99", stays: "b:b-1", why: "b is cheaper by more than the minimum saving" },
    { a: "400.00", b: "400.00", stays: "a:a-1", why: "b costs the same" },
    { a: "400.00", b: "410.00", stays: "a:a-1", why: "b is dearer" },
  ])(
    "with the preferred source a and a minimum saving of 10.00, keeps $stays when $why [OBE-117 AC2]",
    ({ a, b, stays }) => {
      const merged = mergeTwo([like("a", 1, a)], [like("b", 1, b)], {
        preferredSource: SUP_A,
        minimumSaving: "10.00",
      });
      expect(merged.refs).toEqual([stays]);
      // The losing offer is not in the merged list and counts as dropped for its source.
      expect(merged.counts).toEqual([
        ["a", stays === "a:a-1" ? 1 : 0, stays === "a:a-1" ? 0 : 1, 0],
        ["b", stays === "b:b-1" ? 1 : 0, stays === "b:b-1" ? 0 : 1, 0],
      ]);
    },
  );

  it.each([
    { a: "395.00", stays: "b:b-1", why: "a is cheaper by less than the minimum saving" },
    { a: "385.00", stays: "a:a-1", why: "a is cheaper by the minimum saving" },
    { a: "400.00", stays: "b:b-1", why: "a costs the same" },
  ])(
    "with the preferred source b, second in the registry, keeps $stays when $why [OBE-117 AC2]",
    ({ a, stays }) => {
      expect(
        mergeTwo([like("a", 1, a)], [like("b", 1, "400.00")], {
          preferredSource: SUP_B,
          minimumSaving: "15",
        }).refs,
      ).toEqual([stays]);
    },
  );

  it("with a preferred source and a minimum saving of 0, keeps the other source's offer when it is cheaper at all, and the preferred one on a tie", () => {
    const preferA = { preferredSource: SUP_A, minimumSaving: "0" };
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "399.99")], preferA).refs).toEqual(["b:b-1"]);
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "400.00")], preferA).refs).toEqual(["a:a-1"]);
    const preferB = { preferredSource: SUP_B, minimumSaving: "0" };
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "400.00")], preferB).refs).toEqual(["b:b-1"]);
  });

  it("with no preferred source, keeps the cheaper offer whatever the minimum saving, and the first source on a tie", () => {
    const none = { preferredSource: null, minimumSaving: "10.00" };
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "399.00")], none).refs).toEqual(["b:b-1"]);
    expect(mergeTwo([like("a", 1, "399.00")], [like("b", 1, "400.00")], none).refs).toEqual(["a:a-1"]);
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "400.00")], none).refs).toEqual(["a:a-1"]);
  });

  it("names the preferred source by its supply id: a supply id no source of the key has, or a source without one, prefers none", () => {
    const other = { preferredSource: "sup_CCCCCCCCCCCCCCCC", minimumSaving: "10.00" };
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "399.00")], other).refs).toEqual(["b:b-1"]);
    // The supplier's name is no supply id.
    const byName = { preferredSource: "a", minimumSaving: "10.00" };
    expect(mergeTwo([like("a", 1, "400.00")], [like("b", 1, "399.00")], byName).refs).toEqual(["b:b-1"]);
    // A source whose supply id is null never matches.
    const merged = mergeOffers(
      [
        { source: source("a"), offers: ranked(like("a", 1, "400.00")) },
        { source: source("b"), offers: ranked(like("b", 1, "399.00")) },
      ],
      { limit: 10, currency: "EUR" },
      { ...DEFAULT_MERGE_SETTINGS, preferredSource: "a", minimumSaving: "10.00" },
    );
    expect(merged.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(["b-1"]);
  });

  it("refuses a minimum saving that is no decimal string or is negative", () => {
    for (const minimumSaving of ["-1", "1e3", "", "ten", " 1"]) {
      expect(() => mergeTwo([], [], { minimumSaving })).toThrow(/minimum saving/);
    }
    expect(() => mergeTwo([], [], { minimumSaving: "0.5" })).not.toThrow();
  });
});

describe("SearchesService stores no losing duplicate [OBE-117 AC2]", () => {
  const TENANT = {
    tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "api_key", id: "key_1" },
    requestId: "req-1",
  } as unknown as RequestTenant;

  it("stores the winning offer only, and counts the loser in its source's offers dropped", async () => {
    const { a, b, engine } = twoSources();
    a.scriptSearch({ outcome: "ok", offers: [like("a", 1, "400.00"), ...offers("a", 2).slice(1)] });
    b.scriptSearch({ outcome: "ok", offers: [like("b", 1, "390.00")] });
    const answer = searched(await engine.search(fakeCallContext(), QUERY, undefined, 10));
    const inserted: Array<{ source: unknown; refs: string[] }> = [];
    const amadeusIds: Array<string | null> = [];
    const records: unknown[] = [];
    let next = 0;
    const searches = new SearchesService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work({}) } as never,
      { require: () => TENANT, requestId: () => TENANT.requestId } as never,
      { isConsoleScope: () => false } as never,
      {
        airports: () => Promise.resolve([]),
        cities: () => Promise.resolve([]),
        airlines: () => Promise.resolve([]),
        aircraft: () => Promise.resolve([]),
        currencies: () => Promise.resolve([]),
        // By design since OBE-160 (the owner's answer of 2026-12-16): an offer of a source other than Amadeus
        // stores its reference in `supplier_offer_ref` and no `amadeus_offer_id` (tenant migration 0007's column
        // comments): the fake sources' references are read from there, and their Amadeus column must stay empty.
        insertOffers: (
          _trx: unknown,
          sourceRef: unknown,
          rows: Array<{ amadeus_offer_id: string | null; supplier_offer_ref: string | null }>,
        ) => {
          inserted.push({ source: sourceRef, refs: rows.map((row) => row.supplier_offer_ref ?? "") });
          amadeusIds.push(...rows.map((row) => row.amadeus_offer_id));
          return Promise.resolve();
        },
        insertSearchSources: (_trx: unknown, _searchId: string, given: unknown[]) => {
          records.push(...given);
          return Promise.resolve();
        },
        completeSearch: () => Promise.resolve(),
      } as never,
      {
        loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }),
      } as never,
      {} as never,
      { now: () => new Date("2027-01-01T10:00:00.000Z") } as never,
      { newId: (prefix: string) => `${prefix}_${String((next += 1)).padStart(26, "0")}` } as never,
      { status: "end" } as never,
      { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      { supplySourceOfId: () => Promise.resolve(null), supplySource: () => Promise.resolve(null) } as never,
    );
    await (
      searches as unknown as {
        complete(tenant: RequestTenant, id: string, prepared: unknown, found: typeof answer): Promise<void>;
      }
    ).complete(
      TENANT,
      "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
      { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2, channel: "storefront" },
      answer,
    );
    expect(inserted.flatMap(({ refs: stored }) => stored)).toEqual(["a-2", "b-1"]);
    expect(amadeusIds).toEqual([null, null]);
    expect(records).toMatchObject([
      { outcome: "ok", offersReceived: 2, offersKept: 1, offersDropped: 1 },
      { outcome: "ok", offersReceived: 1, offersKept: 1, offersDropped: 0 },
    ]);
  });
});

describe("likeForLikeKey [OBE-117]", () => {
  const base = like("a", 1, "400.00");

  it("is the same for offers that differ only in what like for like does not compare", () => {
    const renumbered: NeutralOffer = {
      ...withFare(
        withSegment(base, {
          id: "7",
          aircraft: "789",
          departure: { iataCode: "LHR", terminal: "5", at: "2027-03-01T10:00:00" },
        }),
        {
          segmentId: "7",
          fareBasis: "YLOW",
          bookingClass: "K",
          brandedFare: "LIGHT",
        },
      ),
      supplierOfferRef: "b-9",
      price: euros("123.45"),
      travelerPricings: withFare(base, { segmentId: "7" }).travelerPricings.map((pricing) => ({
        ...pricing,
        travelerId: "42",
        total: "123.45",
        fareDetails: pricing.fareDetails.map((detail) => ({
          ...detail,
          segmentId: "7",
          fareBasis: "YLOW",
          bookingClass: "K",
        })),
      })),
    };
    expect(likeForLikeKey(renumbered)).not.toBeNull();
    expect(likeForLikeKey(renumbered)).toBe(likeForLikeKey(base));
  });

  it("reads the travellers by their type, whatever their order and ids", () => {
    const adult = base.travelerPricings[0] as NeutralTravellerPricing;
    const child: NeutralTravellerPricing = {
      ...adult,
      travelerId: "2",
      travelerType: "CHILD",
      fareDetails: adult.fareDetails.map((detail) => ({ ...detail, checkedBags: null })),
    };
    const one = { ...base, travelerPricings: [adult, child] };
    const other = {
      ...base,
      travelerPricings: [
        { ...child, travelerId: "1" },
        { ...adult, travelerId: "2" },
      ],
    };
    expect(likeForLikeKey(one)).toBe(likeForLikeKey(other));
    // The child's bag on the adult's: not like for like.
    const swapped = {
      ...base,
      travelerPricings: [
        { ...adult, fareDetails: child.fareDetails },
        { ...child, fareDetails: adult.fareDetails },
      ],
    };
    expect(likeForLikeKey(swapped)).not.toBe(likeForLikeKey(one));
  });

  it("differs for a flight split otherwise into itineraries", () => {
    const itinerary = base.itineraries[0] as NeutralItinerary;
    const segment = itinerary.segments[0] as NeutralSegment;
    const back: NeutralSegment = {
      ...segment,
      id: "2",
      number: "101",
      departure: { iataCode: "JFK", terminal: null, at: "2027-03-08T18:00:00" },
      arrival: { iataCode: "LHR", terminal: null, at: "2027-03-09T06:00:00" },
    };
    const roundTrip = { ...base, itineraries: [itinerary, { ...itinerary, segments: [back] }] };
    const oneItinerary = { ...base, itineraries: [{ ...itinerary, segments: [segment, back] }] };
    expect(likeForLikeKey(roundTrip)).not.toBe(likeForLikeKey(oneItinerary));
  });

  it("compares the included checked bags by their quantity, weight and unit [OBE-117 AC1]", () => {
    const bagged = (offer: NeutralOffer, quantity: number, weight: number, weightUnit: string) =>
      withFare(offer, { checkedBags: { quantity, weight, weightUnit } });
    // The same allowance on both: like for like, so one stays, the cheaper.
    expect(
      mergeTwo([bagged(like("a", 1, "400.00"), 1, 23, "KG")], [bagged(like("b", 1, "390.00"), 1, 23, "KG")])
        .refs,
    ).toEqual(["b:b-1"]);
    // Another quantity, weight or unit: both stay.
    for (const [quantity, weight, weightUnit] of [
      [2, 23, "KG"],
      [1, 20, "KG"],
      [1, 23, "LB"],
    ] as const) {
      expect(
        mergeTwo(
          [bagged(like("a", 1, "400.00"), 1, 23, "KG")],
          [bagged(like("b", 1, "390.00"), quantity, weight, weightUnit)],
        ).refs,
      ).toEqual(["a:a-1", "b:b-1"]);
    }
  });

  it("is null when a change or refund condition is unknown", () => {
    expect(likeForLikeKey({ ...base, refundable: null })).toBeNull();
    expect(likeForLikeKey({ ...base, changeable: null })).toBeNull();
    expect(likeForLikeKey(fakeOffer())).toBeNull();
  });
});

describe("removeDuplicates [OBE-117]", () => {
  it("answers each source's offers that stay, in their order, and compares only offers of different sources", () => {
    const kept = removeDuplicates([
      { source: source("a", SUP_A), offers: ranked(like("a", 1, "400.00"), ...offers("a", 2).slice(1)) },
      { source: source("b", SUP_B), offers: ranked(like("b", 1, "390.00"), like("b", 2, "380.00")) },
    ]);
    expect(kept.map((given) => given.map(({ offer }) => offer.supplierOfferRef))).toEqual([
      ["a-2"],
      ["b-1", "b-2"],
    ]);
  });
});

// ---- The shares rules set (OBE-193) ---------------------------------------------------------------------------------

describe("ruleShares [OBE-193]", () => {
  it.each([
    // No share: equal shares, as before.
    { limit: 10, available: [8, 8], percents: [undefined, undefined], kept: [5, 5] },
    // A share for each source.
    { limit: 10, available: [10, 10], percents: [70, 30], kept: [7, 3] },
    // One source with a share, the other dividing the rest.
    { limit: 10, available: [10, 10], percents: [undefined, 30], kept: [7, 3] },
    { limit: 10, available: [10, 10, 10], percents: [40, undefined, undefined], kept: [4, 3, 3] },
    { limit: 11, available: [20, 20, 20], percents: [40, undefined, undefined], kept: [4, 4, 3] },
    // Shares below 100 percent: the unused part passes on, divided again, the remainder to the first.
    { limit: 10, available: [10, 10], percents: [50, 20], kept: [7, 3] },
    { limit: 10, available: [10, 10], percents: [0, 0], kept: [5, 5] },
    // A short source keeps all it has, and its unused place passes on.
    { limit: 10, available: [4, 10], percents: [70, 30], kept: [4, 6] },
    { limit: 10, available: [0, 10], percents: [70, 30], kept: [0, 10] },
    // A share of 0 percent keeps no place of its own, but takes what the others leave.
    { limit: 10, available: [10, 10], percents: [0, 100], kept: [0, 10] },
    { limit: 10, available: [10, 4], percents: [0, 100], kept: [6, 4] },
    // Shares above 100 percent: cut in the registry's order.
    { limit: 10, available: [10, 10], percents: [80, 80], kept: [8, 2] },
    { limit: 10, available: [10, 10, 10], percents: [60, 60, undefined], kept: [6, 4, 0] },
    // The rounding passes on: 33 % of 10 is 3.
    { limit: 10, available: [10, 10, 10], percents: [33, 33, 33], kept: [4, 3, 3] },
    // No limit: every offer.
    { limit: Number.POSITIVE_INFINITY, available: [3, 4], percents: [10, undefined], kept: [3, 4] },
    { limit: 0, available: [3, 3], percents: [50, 50], kept: [0, 0] },
  ])(
    "shares $limit among $available with the shares $percents as $kept",
    ({ limit, available, percents, kept }) => {
      expect(ruleShares(limit, available, percents)).toEqual(kept);
    },
  );

  it("never gives more than the limit or a source's offers, and fills the limit while a source has more", () => {
    const shares = [undefined, 0, 10, 33, 50, 70, 100];
    for (let limit = 0; limit <= 13; limit += 1) {
      for (const available of [
        [0, 0],
        [1, 7],
        [5, 5],
        [3, 0, 9],
        [13, 13, 13],
      ]) {
        for (const first of shares) {
          for (const second of shares) {
            const percents = available.map((_, index) =>
              index === 0 ? first : index === 1 ? second : undefined,
            );
            const kept = ruleShares(limit, available, percents);
            expect(kept.reduce((sum, count) => sum + count, 0)).toBe(
              Math.min(
                limit,
                available.reduce((sum, count) => sum + count, 0),
              ),
            );
            kept.forEach((count, index) => {
              const has = available[index] ?? 0;
              expect(count).toBeLessThanOrEqual(has);
              const percent = percents[index];
              // A source with a share keeps at least its place, or all it has, when the shares add up to 100 or less.
              if (percent !== undefined && (first ?? 0) + (second ?? 0) <= 100) {
                expect(count >= Math.min(has, Math.floor((limit * percent) / 100))).toBe(true);
              }
            });
          }
        }
      }
    }
  });
});

describe("mergeOffers with the shares rules set [OBE-193]", () => {
  const percents = (entries: Record<string, number>): MergeSettings["shares"] => ({
    percents: new Map(Object.entries(entries)),
  });

  it("gives each source its share by its supply id, a source without one the rest, and changes no price", () => {
    const a = offers("a", 10);
    const b = offers("b", 10);
    const merged = mergeOffers(
      [
        { source: source("a", SUP_A), offers: ranked(...a) },
        { source: source("b", SUP_B), offers: ranked(...b) },
      ],
      { limit: 10, currency: "EUR" },
      { ...DEFAULT_MERGE_SETTINGS, shares: percents({ [SUP_B]: 30 }) },
    );
    expect(
      merged.offers.map(({ source: { supplier }, offer }) => `${supplier}:${offer.supplierOfferRef}`),
    ).toEqual([...named("a", ...range(1, 7)), ...named("b", ...range(1, 3))]);
    expect(merged.counts.map(({ kept, dropped }) => [kept, dropped])).toEqual([
      [7, 3],
      [3, 7],
    ]);
    // The same offer objects: no price changes at post-merge.
    expect(merged.offers.map(({ offer }) => offer)).toEqual([...a.slice(0, 7), ...b.slice(0, 3)]);
    merged.offers.forEach(({ offer }, index) => {
      expect(offer).toBe([...a.slice(0, 7), ...b.slice(0, 3)][index]);
    });
  });

  it("names no source without a supply id: such a source divides the rest with the others without a share", () => {
    const merged = mergeOffers(
      [
        { source: source("a", null), offers: ranked(...offers("a", 10)) },
        { source: source("b", SUP_B), offers: ranked(...offers("b", 10)) },
      ],
      { limit: 10, currency: "EUR" },
      { ...DEFAULT_MERGE_SETTINGS, shares: percents({ [SUP_A]: 90, [SUP_B]: 20 }) },
    );
    expect(merged.counts.map(({ kept }) => kept)).toEqual([8, 2]);
  });

  it("removes the duplicates before the shares, with the preferred source and the minimum saving a rule sets", () => {
    // b's offer is cheaper by 5, below the minimum saving of 10: a, the preferred source, keeps its offer, and b's
    // place passes on to b's other offers.
    const merged = mergeTwo(
      [like("a", 1, "400.00"), ...offers("a", 4).slice(1)],
      [like("b", 1, "395.00"), ...offers("b", 4).slice(1)],
      { preferredSource: SUP_A, minimumSaving: "10", shares: percents({ [SUP_A]: 25, [SUP_B]: 75 }) },
      4,
    );
    expect(merged.refs).toEqual(["a:a-1", "b:b-2", "b:b-3", "b:b-4"]);
    expect(merged.counts).toEqual([
      ["a", 1, 3, 0],
      ["b", 3, 1, 0],
    ]);
  });

  it("refuses a share rule it does not know: another word, no map, or a share outside 0 to 100", () => {
    const one = [{ source: source("a", SUP_A), offers: [] }];
    for (const shares of [
      "weighted",
      {},
      { percents: { [SUP_A]: 50 } },
      { percents: new Map([[SUP_A, 101]]) },
      { percents: new Map([[SUP_A, -1]]) },
      { percents: new Map([[SUP_A, 12.5]]) },
      null,
    ]) {
      expect(() =>
        mergeOffers(
          one,
          { limit: 2, currency: "EUR" },
          { ...DEFAULT_MERGE_SETTINGS, shares: shares as never },
        ),
      ).toThrow(/share rule/);
    }
  });
});
