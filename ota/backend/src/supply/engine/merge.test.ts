// The merge of a search (OBE-116, its step 7; multi-supplier plan §4.1, plan key E2-09): equal shares of the limit, an
// odd limit, a short, an empty and a failed source, three sources, a source skipped for the currency, and one source
// alone, through the engine with fake sources (test/supply/fake-adapter.ts) and as the pure functions of merge.ts.
// The last block pins the limit SearchesService gives the merge (`mergeLimitOf`), that the service hands it to the
// engine's `search`, and that its `search.offers_skipped` log still counts an offer in another currency, which the merge
// now drops: their own unit tests would sit in src/shopping/searches.service.test.ts, which the block keeps out of its
// files unless the service's constructor or the input of `complete` changes (neither does).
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
import type { NeutralOffer, SearchQuery } from "../interface";
import { UnknownSupplierError, type SupplySource } from "../registry/supply-registry";
import type { HookBinding, SearchPostMergeInput } from "./hooks";
import { DEFAULT_MERGE_SETTINGS, equalShares, mergeOffers, quotesCurrency } from "./merge";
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

function source(supplier: string): SupplySource {
  return Object.freeze({
    supplier,
    supplyId: null,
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

/** The engine over the fake sources `on`, each on in this order (the registry's), and the sources `off`, not on. */
function engineOf(
  on: readonly FakeAdapter[],
  { off = [], bindings = [] }: { off?: readonly FakeAdapter[]; bindings?: readonly HookBinding[] } = {},
) {
  const all = [...on, ...off];
  const directory: SourceDirectory = {
    sources: vi.fn(() =>
      Promise.resolve({
        sources: on.map((adapter) => source(adapter.supplier)),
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
    expect(() => mergeOffers(one, { limit: 2, currency: "EUR" }, { shares: "weighted" as never })).toThrow(
      /share rule/,
    );
    expect(DEFAULT_MERGE_SETTINGS).toEqual({ shares: "equal" });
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
