// The engine core with the fake adapter (OBE-114, its step 7; multi-supplier plan §4.1 and §4.3): routing by row
// (`unknown-source-refused`), what each hook may and may never do, `money-hooks-cannot-mutate`,
// `hook-failure-fails-closed` and `hook-failure-never-blocks-servicing`. The last two cover every action of the plan's
// table between them. The fake supplies the step of each booking action, which the adapter interface has no member
// for yet. The logger is a stub: a failing hook writes one `supply.hook_failed` event to it and nothing else.
// 2026-11-30 (OBE-121): the upsell runs the hooks of Price and fails closed as Price does ("upsell through the engine").
// 2026-12-01 (OBE-130): the extras catalogue and the price with selections go to the row's source only, for a source
// whose declaration sells extras ("extras through the engine").
// 2026-12-01 (OBE-131): the card-fee quote goes to the row's source, runs no hook and answers Price's outcomes ("the
// card-fee quote through the engine").
// 2026-12-01 (OBE-139): the service request, with its observing hooks and the missing-operation answer, and
// `notification-triggers-read-only` ("Service request through the engine", and the notification's describe).
// 2026-12-07 (OBE-128): Create order goes to the row's source only, with its pre-action point that may refuse it and
// fails it closed, the four outcomes of the adapter as they came, the placement with no hook, and the airline card for
// an adapter with the extension only ("Create order through the engine").
// 2026-12-08 (OBE-132): Request ticketing goes to the row's source only, with its observing hooks, the five outcomes of
// the adapter as they came, and the source's ticketing declaration for its caller ("Request ticketing through the
// engine").
// 2026-12-08 (OBE-142): Check payable goes to the row's source only, with its observing hooks that see no snapshot,
// payload or personal data, and the five outcomes of the adapter as they came ("Check payable through the engine").
// 2026-12-09 (OBE-137): Update order, an optional member beyond the plan's table, goes to the row's source only, with
// its observing hooks that see the order's references and the names of the changed elements only, and the five outcomes
// of the adapter as they came ("Update order through the engine"); `hook-failure-never-blocks-servicing` covers it.
// 2026-12-17 (FIX-W88-ENGINE-DEADLINE): a search deadline above 2^31 - 1 ms, declared or a rule's, counts as none, so
// the source gets the next deadline instead of a timer that fires at once ("a search deadline above 2^31 - 1 ms").
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer, fakeOrder } from "../../../test/supply/fake-adapter";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformReadRepository } from "../../tenancy/platform-read.repository";
import {
  SUPPLY_ACTIONS,
  type ExtrasPriceQuery,
  type CardFeeQuery,
  type CreateOrderQuery,
  type NeutralOffer,
  type NotificationTrigger,
  type PriceQuery,
  type ReadOrderQuery,
  type SearchQuery,
  type ServiceRequestQuery,
  type SupplyAction,
  type UpdateOrderQuery,
  type UpsellQuery,
} from "../interface";
import { SupplyRegistry, UnknownSupplierError, type SupplySource } from "../registry/supply-registry";
import {
  ACTION_POLICIES,
  BOOKING_ACTIONS,
  HOOKS,
  type BookingAction,
  type Hook,
  type ObservedAction,
} from "./actions";
import type {
  BookingRequest,
  HookBinding,
  HookSource,
  PricePostActionInput,
  PricePostActionResult,
  PricePreActionInput,
  RefusalResult,
  SearchPostActionInput,
  SearchPostActionResult,
  SearchPostMergeInput,
  SearchPostMergeResult,
  SearchPreActionInput,
  SearchPreActionResult,
} from "./hooks";
import { DEFAULT_MERGE_SETTINGS } from "./merge";
import { UnknownSourceError, type SourceDirectory } from "./routing";
import {
  CREATE_ORDER_UNKNOWN_EVENT,
  DEFAULT_SEARCH_DEADLINE_MS,
  HOOK_FAILED_EVENT,
  MAX_SEARCH_DEADLINE_MS,
  NOTIFICATION_DROPPED_EVENT,
  searchFailureOf,
  SupplyEngine,
  type NotifiedBooking,
  type SearchAnswer,
  type SearchSettingsResolver,
  type SearchSourceAnswer,
} from "./supply-engine";

const A = "fake-a";
const B = "fake-b";
/** Words that must never reach the log: a rule's content in an error, a traveller and an amount of a request. */
const SECRET = "rule 42: block carrier ZZ for Velexis";
const TRAVELLER = "Traveller-Marker";
const AMOUNT = "987.65";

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

/** A booking action's request, new and writable each time, so that a write that reached it would show. */
function request(): BookingRequest {
  return {
    bookingId: "bkg_engine",
    amount: { total: AMOUNT, currency: "EUR" },
    travellers: [{ id: "1", lastName: TRAVELLER }],
  };
}

/** A Price query for `offers` as `adapter` stored them. */
function priceQuery(adapter: FakeAdapter, offers: NeutralOffer[]): PriceQuery {
  return {
    offers: offers.map((offer, index) => ({
      id: `off_${index}`,
      supplierOfferRef: offer.supplierOfferRef,
      payload: adapter.payloadOf(offer),
      travelerIds: offer.travelerPricings.map((pricing) => pricing.travelerId),
      currency: offer.price.currency,
    })),
    body: {},
    include: [],
    forceClass: false,
  };
}

/**
 * The engine over two fake sources, A and B, both on, and the bindings given. `off` is a third fake with an adapter
 * whose source is not on.
 */
function harness(bindings: readonly HookBinding[] = [], settings?: SearchSettingsResolver) {
  const a = new FakeAdapter({ supplier: A });
  const b = new FakeAdapter({ supplier: B });
  const off = new FakeAdapter({ supplier: "fake-off" });
  const adapters = [a, b, off];
  const directory: SourceDirectory = {
    sources: vi.fn(() =>
      Promise.resolve({
        sources: [source(A), source(B)],
        notOn: [{ supplier: "fake-off", reason: "connection_not_active" as const }],
      }),
    ),
    adapter: (supplier: string) => {
      const adapter = adapters.find((candidate) => candidate.supplier === supplier);
      if (adapter === undefined) {
        throw new UnknownSupplierError(supplier);
      }
      return adapter;
    },
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const engine = new SupplyEngine(directory, bindings, logger as unknown as PinoLogger, settings);
  return { engine, a, b, off, logger };
}

const failing = (hook: Hook, action: SupplyAction): HookBinding =>
  ({
    name: "failing handler",
    hook,
    action,
    run: () => {
      throw new Error(SECRET);
    },
  }) as unknown as HookBinding;

const searchPre = (run: (input: SearchPreActionInput) => SearchPreActionResult): HookBinding => ({
  name: "search pre-action",
  hook: "pre-action",
  action: "search",
  run,
});
const searchPost = (run: (input: SearchPostActionInput) => SearchPostActionResult): HookBinding => ({
  name: "search post-action",
  hook: "post-action",
  action: "search",
  run,
});
const searchMerge = (run: (input: SearchPostMergeInput) => SearchPostMergeResult): HookBinding => ({
  name: "search post-merge",
  hook: "post-merge",
  action: "search",
  run,
});
const pricePre = (run: (input: PricePreActionInput) => RefusalResult): HookBinding => ({
  name: "price pre-action",
  hook: "pre-action",
  action: "price",
  run,
});
const pricePost = (run: (input: PricePostActionInput) => PricePostActionResult): HookBinding => ({
  name: "price post-action",
  hook: "post-action",
  action: "price",
  run,
});

/** `offer` with another total. */
const repriced = (offer: NeutralOffer | Readonly<NeutralOffer>, total: string): NeutralOffer => ({
  ...offer,
  price: { ...offer.price, total, grandTotal: total },
});

function searched(answer: SearchAnswer): Extract<SearchAnswer, { kind: "searched" }> {
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

/** A search answer failed closed: every source `failed` with `503 SERVICE_UNAVAILABLE` (or `code`), no offer. */
function expectClosedSearch(answer: SearchAnswer, code = "SERVICE_UNAVAILABLE"): void {
  const { sources, offers } = searched(answer);
  expect(sources.map(({ source: { supplier }, outcome }) => ({ supplier, outcome }))).toEqual([
    { supplier: A, outcome: "failed" },
    { supplier: B, outcome: "failed" },
  ]);
  for (const entry of sources) {
    expect(entry.outcome === "failed" && entry.error.code).toBe(code);
  }
  expect(offers).toEqual([]);
}

const ROW_ACTIONS: ReadonlyArray<"price" | BookingAction> = ["price", ...BOOKING_ACTIONS];

/** Runs a by-row action on `row` with the fakes of `h`. */
function runOnRow(
  h: ReturnType<typeof harness>,
  action: "price" | BookingAction,
  row: { supplier: string | null | undefined },
): Promise<unknown> {
  const context = fakeCallContext({ operation: `test.${action}` });
  return action === "price"
    ? h.engine.price(context, row, priceQuery(h.b, [fakeOffer()]))
    : h.engine.run(action, context, row, request());
}

/** The points of the table where a handler may be bound. */
const BINDABLE = SUPPLY_ACTIONS.flatMap((action) =>
  HOOKS.filter((hook) => ACTION_POLICIES[action].hooks[hook] !== "none").map((hook) => ({ action, hook })),
);

// ---- Routing ---------------------------------------------------------------------------------------------------------

describe("unknown-source-refused", () => {
  const rows = [
    { name: "no source", row: { supplier: null }, refused: null },
    { name: "an absent source", row: { supplier: undefined }, refused: null },
    { name: "an empty source", row: { supplier: "" }, refused: null },
    { name: "a source without an adapter", row: { supplier: "fake-gone" }, refused: "fake-gone" },
  ];

  it.each(ROW_ACTIONS.flatMap((action) => rows.map((row) => ({ action, ...row }))))(
    "$action: a row with $name is refused before any hook and any adapter step",
    async ({ action, row, refused }) => {
      const seen = vi.fn();
      const h = harness(
        BINDABLE.filter((point) => point.action === action).map(({ hook }) => ({
          name: "seen",
          hook,
          action,
          run: seen,
        })) as unknown as HookBinding[],
      );
      const error = await runOnRow(h, action, row).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(UnknownSourceError);
      expect((error as UnknownSourceError).supplier).toBe(refused);
      expect(seen).not.toHaveBeenCalled();
      expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
    },
  );

  it.each(ROW_ACTIONS)(
    "%s goes to the row's source only, and never falls back to another",
    async (action) => {
      const h = harness();
      await runOnRow(h, action, { supplier: B });
      expect(h.a.calls).toEqual([]);
      expect(h.b.calls.map((call) => call.action)).toEqual([
        action === "price" ? "price.send" : `${action}.send`,
      ]);
    },
  );

  it("reaches the source of the row through the registry's adapter look-up", async () => {
    const a = new FakeAdapter({ supplier: A });
    const b = new FakeAdapter({ supplier: B });
    const registry = new SupplyRegistry({} as PlatformCache, {} as PlatformReadRepository, [a, b]);
    const logger = { setContext: vi.fn(), error: vi.fn() };
    const engine = new SupplyEngine(registry, [], logger as unknown as PinoLogger);
    const answer = await engine.run("readOrder", fakeCallContext(), { supplier: B }, request());
    expect(answer).toEqual({ outcome: "order" });
    expect(a.calls).toEqual([]);
    expect(b.callsOf("readOrder.send")).toHaveLength(1);
    await expect(
      engine.run("readOrder", fakeCallContext(), { supplier: "amadeus" }, request()),
    ).rejects.toEqual(new UnknownSourceError("amadeus"));
  });

  it("gives a hook the row's supply id with its supplier", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "checkPayable", run: seen }]);
    await h.engine.run("checkPayable", fakeCallContext(), { supplier: B, supplyId: "sup_b" }, request());
    expect(seen.mock.calls[0]?.[0]).toMatchObject({ source: { supplier: B, supplyId: "sup_b" } });
  });

  it("sends a search to every source of the registry, at once, and answers each in the registry's order", async () => {
    const h = harness();
    const offerA = fakeOffer();
    const offerB = fakeOffer();
    h.a.scriptSearch({ outcome: "ok", offers: [offerA], delayMs: 5 });
    h.b.scriptSearch({ outcome: "ok", offers: [offerB] });
    const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(answer.sources.map(({ source: { supplier }, outcome }) => [supplier, outcome])).toEqual([
      [A, "ok"],
      [B, "ok"],
    ]);
    expect(answer.offers.map(({ source: { supplier }, offer }) => [supplier, offer])).toEqual([
      [A, offerA],
      [B, offerB],
    ]);
    expect(h.off.calls).toEqual([]);
  });

  it("answers a source's request problem before anything is sent", async () => {
    const h = harness();
    const problem = { path: "/adults", code: "too_many", message: "Too many.", kind: "validation" as const };
    h.b.scriptPrepare({ kind: "problem", problem });
    const answer = await h.engine.search(fakeCallContext(), QUERY);
    expect(answer).toEqual({ kind: "problem", source: source(B), problem });
    expect([...h.a.callsOf("search.send"), ...h.b.callsOf("search.send")]).toEqual([]);
  });

  it("refuses an adapter without the call of the action, and a step answering an outcome outside its set", async () => {
    const h = harness();
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [source(A)], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.search(fakeCallContext(), QUERY)).rejects.toThrow("has no search call");
    await expect(engine.price(fakeCallContext(), { supplier: A }, priceQuery(h.a, []))).rejects.toThrow(
      "has no price call",
    );
    await expect(
      engine.run("cancelOrRelease", fakeCallContext(), { supplier: A }, request()),
    ).rejects.toThrow("has no step for cancelOrRelease");
    h.b.scriptStep("readOrder", { outcome: "created" } as never);
    await expect(h.engine.run("readOrder", fakeCallContext(), { supplier: B }, request())).rejects.toThrow(
      "answered no readOrder outcome",
    );
  });

  it.each([
    { name: "skipped, which is prepare's answer", outcome: "skipped" },
    { name: "an outcome of another action", outcome: "created" },
  ])("refuses a search call that answers $name, and a price call outside its set", async ({ outcome }) => {
    const odd = {
      supplier: A,
      capabilities: new FakeAdapter().capabilities,
      search: {
        prepare: () => ({ kind: "prepared" as const, request: {} }),
        send: () => Promise.resolve({ outcome, reason: "currency", call: null }),
      },
      price: { send: () => Promise.resolve({ outcome, error: new AppError("SOLD_OUT"), call: null }) },
    };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [source(A)], notOn: [] }), adapter: () => odd },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.search(fakeCallContext(), QUERY)).rejects.toThrow("answered no search outcome");
    await expect(
      engine.price(fakeCallContext(), { supplier: A }, priceQuery(new FakeAdapter(), [])),
    ).rejects.toThrow("answered no price outcome");
  });
});

// ---- What each hook may and may never do -----------------------------------------------------------------------------

describe("the hooks' limits", () => {
  describe("pre-action", () => {
    it("may remove a source: it gets no adapter call and answers skipped", async () => {
      const h = harness([
        searchPre(({ sources }) => ({ sources: sources.filter(({ supplier }) => supplier === B) })),
      ]);
      h.b.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(answer.sources[0]).toEqual({ source: source(A), outcome: "skipped", reason: "pre_action" });
      expect(answer.sources[1]?.outcome).toBe("ok");
      expect(h.a.calls).toEqual([]);
    });

    // 2026-12-02 (OBE-190): a pre-action handler may name the rule that removed a source; the source answers skipped
    // with that reason in place of `pre_action`.
    it("[OBE-190] may name the reason of a source it removes: the rule's id and version, kept as the skip reason", async () => {
      const reason = "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@3";
      const h = harness([
        searchPre(({ sources }) => ({
          sources: sources.filter(({ supplier }) => supplier === B),
          reasons: sources
            .filter(({ supplier }) => supplier === A)
            .map((removed) => ({ source: removed, reason })),
        })),
      ]);
      h.b.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(answer.sources[0]).toEqual({ source: source(A), outcome: "skipped", reason });
      expect(answer.sources[1]?.outcome).toBe("ok");
      expect(h.a.calls).toEqual([]);
      expect(h.logger.error).not.toHaveBeenCalled();
    });

    it("[OBE-190] keeps the reasons of every handler of the point, and pre_action for a removed source without one", async () => {
      const reason = "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@1";
      const h = harness([
        searchPre(({ sources }) => ({
          sources: sources.filter(({ supplier }) => supplier === B),
          reasons: [{ source: sources[0] as HookSource, reason }],
        })),
        searchPre(() => ({ sources: [] })),
      ]);
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(answer.sources).toEqual([
        { source: source(A), outcome: "skipped", reason },
        { source: source(B), outcome: "skipped", reason: "pre_action" },
      ]);
      expect([...h.a.calls, ...h.b.calls]).toEqual([]);
    });

    it.each([
      { name: "a reason that is not a rule's id and version", reason: "rule 42: exclude fake-a", which: A },
      {
        name: "a reason with a rule's content beside its id",
        reason: "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@1 MAD",
        which: A,
      },
      { name: "a version of 0", reason: "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@0", which: A },
      { name: "a reason for a source it keeps", reason: "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@1", which: B },
    ])("[OBE-190] cannot name $name: the search fails closed", async ({ reason, which }) => {
      const h = harness([
        searchPre(
          ({ sources }) =>
            ({
              sources: sources.filter(({ supplier }) => supplier === B),
              reasons: sources
                .filter(({ supplier }) => supplier === which)
                .map((named) => ({ source: named, reason })),
            }) as never,
        ),
      ]);
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect([...h.a.calls, ...h.b.calls]).toEqual([]);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hook: "pre-action",
          action: "search",
          failure: "outside_row",
          closed: true,
        }),
        HOOK_FAILED_EVENT,
      );
      expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain(reason);
    });

    it("[OBE-190] cannot name a source it was not given, a source twice, or reasons that are no list of sources and reasons", async () => {
      const reason = "rule:rul_01M4TAC3D4E5F6G7H8J9K0M1N2@1";
      const other = Object.freeze({ supplier: "fake-c", supplyId: null });
      for (const reasons of [
        (sources: readonly HookSource[]) => [{ source: other, reason }, ...sources.slice(0, 0)],
        (sources: readonly HookSource[]) => [
          { source: sources[0], reason },
          { source: sources[0], reason },
        ],
        (sources: readonly HookSource[]) => [{ source: sources[0], reason, note: "MAD" }],
        () => ({ reason }),
      ]) {
        const h = harness([
          searchPre(({ sources }) => ({ sources: sources.slice(1), reasons: reasons(sources) }) as never),
        ]);
        expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
        expect([...h.a.calls, ...h.b.calls]).toEqual([]);
      }
    });

    it("gets the sources the registry would call, and the query, read-only", async () => {
      const seen = vi.fn();
      const h = harness([searchPre(seen)]);
      await h.engine.search(fakeCallContext(), QUERY);
      const [input] = seen.mock.calls[0] as [SearchPreActionInput];
      expect(input.sources).toEqual([
        { supplier: A, supplyId: null },
        { supplier: B, supplyId: null },
      ]);
      expect(input.query).toEqual(QUERY);
      expect(input.query).not.toBe(QUERY);
      expect(Object.isFrozen(input.query.request) && Object.isFrozen(input.sources[0])).toBe(true);
      // Who asks, as ids: never the call's signal or another member of the call context.
      expect(input.call).toEqual({
        tenantId: "ten_fake",
        environment: "test",
        operation: "flights.search",
        requestId: "req_fake",
      });
    });

    it.each([
      { name: "a source it was not given", extra: { supplier: "fake-c", supplyId: null } },
      { name: "a switched-off source", extra: { supplier: "fake-off", supplyId: null } },
    ])("cannot add $name: the search fails closed and the source is never called", async ({ extra }) => {
      const h = harness([searchPre(({ sources }) => ({ sources: [...sources, Object.freeze(extra)] }))]);
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hook: "pre-action",
          action: "search",
          failure: "outside_row",
          closed: true,
        }),
        HOOK_FAILED_EVENT,
      );
    });

    it("cannot keep a source twice", async () => {
      const h = harness([searchPre(({ sources }) => ({ sources: [sources[0], sources[0]] as never }))]);
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
    });

    it("cannot change travellers, dates or amounts: neither by writing to the query nor by handing one back", async () => {
      for (const binding of [
        searchPre(({ query }) => {
          (query.request as { adults: number }).adults = 9;
          return undefined;
        }),
        searchPre(({ query }) => {
          (query.request as { departureDate: string }).departureDate = "2027-04-01";
          return undefined;
        }),
        searchPre(({ sources, query }) => ({ sources, query: { ...query, currency: "USD" } }) as never),
      ]) {
        const h = harness([binding]);
        expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
        expect(h.a.calls).toEqual([]);
        expect(QUERY.request).toMatchObject({ adults: 1, departureDate: "2027-03-01" });
      }
    });

    it("may refuse the search: every source answers the refusal's error and none is called", async () => {
      const h = harness([searchPre(() => ({ refuse: new AppError("FEATURE_DISABLED") }))]);
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY), "FEATURE_DISABLED");
      expect([...h.a.calls, ...h.b.calls]).toEqual([]);
      expect(h.logger.error).not.toHaveBeenCalled();
    });

    it("may refuse Price and Create order, before any adapter call", async () => {
      const refusal = new AppError("SOLD_OUT");
      const h = harness([
        pricePre(() => ({ refuse: refusal })),
        { name: "refuse", hook: "pre-action", action: "createOrder", run: () => ({ refuse: refusal }) },
      ]);
      expect(
        await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()])),
      ).toEqual({
        outcome: "refused",
        error: refusal,
        call: null,
      });
      expect(await h.engine.run("createOrder", fakeCallContext(), { supplier: B }, request())).toEqual({
        outcome: "not_sent",
        error: refusal,
      });
      expect(h.b.calls).toEqual([]);
    });

    it("runs every handler of a refusing point in the order bound, until one refuses", async () => {
      const refusal = new AppError("SOLD_OUT");
      const seen: string[] = [];
      const h = harness([
        pricePre(() => void seen.push("price 1")),
        pricePre(() => (seen.push("price 2"), { refuse: refusal })),
        pricePre(() => void seen.push("price 3")),
        { name: "first", hook: "pre-action", action: "createOrder", run: () => void seen.push("order 1") },
        {
          name: "second",
          hook: "pre-action",
          action: "createOrder",
          run: () => (seen.push("order 2"), { refuse: refusal }),
        },
      ]);
      const priced = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(priced).toMatchObject({ outcome: "refused", error: refusal });
      const created = await h.engine.run("createOrder", fakeCallContext(), { supplier: B }, request());
      expect(created).toEqual({ outcome: "not_sent", error: refusal });
      expect(seen).toEqual(["price 1", "price 2", "order 1", "order 2"]);
      expect(h.b.calls).toEqual([]);
    });

    it.each([
      { name: "an error that is not the public error", refuse: { code: "SOLD_OUT", message: SECRET } },
      { name: "a rule's text", refuse: SECRET },
    ])("refuses only with a public error: a refusal with $name is outside its row", async ({ refuse }) => {
      const h = harness([pricePre(() => ({ refuse }) as never)]);
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
      expect(h.b.calls).toEqual([]);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hook: "pre-action", action: "price", failure: "outside_row" }),
        HOOK_FAILED_EVENT,
      );
      expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain(SECRET);
    });

    it("reads a refusal once: what a getter answers later never becomes the action's error", async () => {
      const refusal = new AppError("SOLD_OUT");
      let reads = 0;
      const h = harness([
        {
          name: "getter",
          hook: "pre-action",
          action: "createOrder",
          run: () => ({
            get refuse() {
              reads += 1;
              return reads === 1 ? refusal : SECRET;
            },
          }),
        } as unknown as HookBinding,
      ]);
      expect(await h.engine.run("createOrder", fakeCallContext(), { supplier: B }, request())).toEqual({
        outcome: "not_sent",
        error: refusal,
      });
    });

    it("on Price, only refuses: it cannot remove or replace the row's source", async () => {
      const h = harness([pricePre(() => ({ sources: [] }) as never)]);
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(answer).toMatchObject({
        outcome: "unavailable",
        error: { code: "SERVICE_UNAVAILABLE" },
        call: null,
      });
      expect(h.b.calls).toEqual([]);
    });

    it("sees no stored payload of an offer to price", async () => {
      const seen = vi.fn();
      const h = harness([pricePre(seen)]);
      const offer = fakeOffer();
      await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [offer]));
      const [input] = seen.mock.calls[0] as [PricePreActionInput];
      expect(input.query.offers).toEqual([
        { id: "off_0", supplierOfferRef: offer.supplierOfferRef, travelerIds: ["1"], currency: "EUR" },
      ]);
    });

    it.each([
      {
        name: "the request's options",
        write: (query: PricePreActionInput["query"]) => {
          (query.body as { travelers?: unknown }).travelers = [{ id: "2" }];
        },
      },
      {
        name: "an offer's travellers",
        write: (query: PricePreActionInput["query"]) => {
          (query.offers[0]?.travelerIds as string[]).push("2");
        },
      },
    ])(
      "cannot write to $name on Price: the copy it gets is frozen, and Price answers unavailable",
      async ({ write }) => {
        const h = harness([pricePre(({ query }) => void write(query))]);
        const query = priceQuery(h.b, [fakeOffer()]);
        const answer = await h.engine.price(fakeCallContext(), { supplier: B }, query);
        expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
        expect(h.b.calls).toEqual([]);
        expect(query.body).toEqual({});
        expect(query.offers[0]?.travelerIds).toEqual(["1"]);
      },
    );
  });

  describe("post-action", () => {
    it("runs once per supplier result, and may drop offers and adjust a price on Search", async () => {
      const seen: string[] = [];
      const one = fakeOffer();
      const two = fakeOffer();
      const three = fakeOffer();
      const h = harness([
        searchPost(({ source: { supplier }, offers }) => {
          seen.push(supplier);
          return supplier === A
            ? { offers: [repriced(offers[0] as NeutralOffer, "420.00"), offers[2] as NeutralOffer] }
            : undefined;
        }),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [one, two, three] });
      h.b.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(seen.sort()).toEqual([A, B]);
      const [atA] = answer.sources;
      if (atA?.outcome !== "ok") {
        throw new Error("expected ok");
      }
      expect(atA.dropped).toBe(1);
      expect(atA.offers.map(({ offer }) => [offer.supplierOfferRef, offer.price.total])).toEqual([
        [one.supplierOfferRef, "420.00"],
        [three.supplierOfferRef, "400.00"],
      ]);
      // The stored payload stays the supplier's; an offer without a change is the adapter's own.
      expect(atA.offers[0]?.payload).toEqual(h.a.payloadOf(one));
      expect(atA.offers[1]?.offer).toBe(three);
      expect(answer.offers.map(({ source: { supplier } }) => supplier)).toEqual([A, A, B]);
      expect(answer.offers[0]?.offer.price.total).toBe("420.00");
    });

    it("answers empty for a source whose offers it all drops", async () => {
      const h = harness([searchPost(() => ({ offers: [] }))]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer(), fakeOffer()], unreadable: 1 });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(answer.sources[0]).toMatchObject({ outcome: "empty", unreadable: 1, dropped: 2 });
    });

    it("runs on a source's ok answer only, and passes its other answers on as they came", async () => {
      const seen = vi.fn();
      const h = harness([searchPost(seen)]);
      h.a.scriptSearch({ outcome: "empty", unreadable: 2 });
      h.b.scriptSearch({ outcome: "failed" });
      const { sources } = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(sources[0]).toMatchObject({ outcome: "empty", unreadable: 2, dropped: 0 });
      expect(sources[1]).toMatchObject({ outcome: "failed", error: { code: "SUPPLIER_UNAVAILABLE" } });
      expect(seen).not.toHaveBeenCalled();
    });

    it("cannot add to an array of the offers it gets: the copy is frozen, and the search fails closed", async () => {
      const h = harness([
        searchPost(({ offers }) => {
          (offers[0]?.validatingAirlineCodes as string[]).push("XX");
          return undefined;
        }),
      ]);
      const offer = fakeOffer();
      h.a.scriptSearch({ outcome: "ok", offers: [offer] });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(offer.validatingAirlineCodes).toEqual(["ZZ"]);
    });

    it("cannot change in place an offer that a handler before it repriced: the search fails closed", async () => {
      const h = harness([
        searchPost(({ offers }) => ({
          offers: offers.map((offer) => repriced(offer as NeutralOffer, "420.00")),
        })),
        searchPost(({ offers }) => {
          (offers[0] as unknown as { validatingAirlineCodes: string[] }).validatingAirlineCodes = ["XX"];
          (offers[0]?.price as { currency: string }).currency = "USD";
          return undefined;
        }),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hook: "post-action", action: "search", source: A, failure: "threw" }),
        HOOK_FAILED_EVENT,
      );
    });

    it("keeps a frozen copy of what a handler hands back: the handler's later writes change nothing", async () => {
      let mine: NeutralOffer | undefined;
      const h = harness([
        searchPost(({ offers }) => {
          mine = structuredClone(repriced(offers[0] as NeutralOffer, "420.00"));
          return { offers: [mine] };
        }),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      (mine as { price: { currency: string } }).price.currency = "USD";
      (mine?.itineraries[0]?.segments[0] as { carrierCode: string }).carrierCode = "XX";
      const offer = answer.offers[0]?.offer;
      expect(offer?.price).toEqual({ ...fakeOffer().price, total: "420.00", grandTotal: "420.00" });
      expect(offer?.itineraries[0]?.segments[0]?.carrierCode).toBe("ZZ");
      expect(Object.isFrozen(offer?.price)).toBe(true);
    });

    it("treats a result that throws when read as outside its row: one event, and the search fails closed", async () => {
      const h = harness([
        searchPost(() => ({
          get offers(): never {
            throw new Error(SECRET);
          },
        })),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hook: "post-action", action: "search", source: A, failure: "outside_row" }),
        HOOK_FAILED_EVENT,
      );
      expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain(SECRET);
    });

    const changes: ReadonlyArray<{ name: string; change: (offers: readonly NeutralOffer[]) => unknown[] }> = [
      {
        name: "change a flight's carrier",
        change: ([first]) => [{ ...first, validatingAirlineCodes: ["XX"] }],
      },
      {
        name: "change a segment's time",
        change: ([first]) => {
          const offer = structuredClone(first) as unknown as {
            itineraries: Array<{ segments: Array<{ departure: { at: string } }> }>;
          };
          (offer.itineraries[0]?.segments[0] as { departure: { at: string } }).departure.at =
            "2027-03-01T11:00:00";
          return [offer];
        },
      },
      { name: "add an offer", change: (offers) => [...offers, fakeOffer()] },
      { name: "reorder offers", change: (offers) => [...offers].reverse() },
      { name: "keep an offer twice", change: ([first]) => [first, first] },
      {
        name: "change a currency",
        change: ([first]) => [{ ...first, price: { ...first?.price, currency: "USD" } }],
      },
      {
        name: "write a price as a number",
        change: ([first]) => [{ ...first, price: { ...first?.price, total: 420 } }],
      },
      {
        name: "write a base as a number",
        change: ([first]) => [{ ...first, price: { ...first?.price, base: 300 } }],
      },
      {
        name: "write a fee's amount as a number",
        change: ([first]) => [
          { ...first, price: { ...first?.price, fees: [{ type: "SUPPLIER", amount: 5 }] } },
        ],
      },
      {
        name: "add a member to the price",
        change: ([first]) => [{ ...first, price: { ...first?.price, net: "380.00" } }],
      },
      { name: "hand back something else", change: () => ["offers"] },
    ];

    it.each(changes)("cannot $name on Search: the search fails closed", async ({ change }) => {
      const h = harness([
        searchPost(({ offers }) => ({ offers: change(offers as NeutralOffer[]) as never })),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer(), fakeOffer()] });
      h.b.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(h.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ hook: "post-action", action: "search", failure: "outside_row" }),
        HOOK_FAILED_EVENT,
      );
    });

    it("keeps each source's call record in a closed search", async () => {
      const h = harness([searchPost(() => ({ offers: [fakeOffer()] }))]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      const { sources } = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(sources.map((entry) => entry.outcome === "failed" && entry.call !== null)).toEqual([true, true]);
    });

    it("may adjust the price of a priced offer, and leaves the supplier's answer as it came", async () => {
      const h = harness([
        pricePost(({ offers }) => ({
          offers: offers.map((offer) => repriced(offer as NeutralOffer, "425.50")),
        })),
      ]);
      const one = fakeOffer();
      const two = fakeOffer();
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [one, two]));
      if (answer.outcome !== "priced") {
        throw new Error("expected priced");
      }
      expect(answer.pricedOffer.offers.map(({ parsed }) => parsed.price.total)).toEqual(["425.50", "425.50"]);
      expect(answer.pricedOffer.offers.map(({ payload }) => payload)).toEqual([
        h.b.payloadOf(one),
        h.b.payloadOf(two),
      ]);
      expect(JSON.stringify(answer.response)).not.toContain("425.50");
    });

    it("cannot change in place a priced offer that a handler before it repriced: Price answers unavailable", async () => {
      const h = harness([
        pricePost(({ offers }) => ({
          offers: offers.map((offer) => repriced(offer as NeutralOffer, "425.50")),
        })),
        pricePost(({ offers }) => {
          (offers[0]?.price as { currency: string }).currency = "USD";
          return undefined;
        }),
      ]);
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
    });

    it("may refuse a priced offer, which is not sold: refused with its error and the call record", async () => {
      const h = harness([pricePost(() => ({ refuse: new AppError("SOLD_OUT") }))]);
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(answer).toMatchObject({ outcome: "refused", error: { code: "SOLD_OUT" } });
      expect(answer.call).not.toBeNull();
    });

    it.each([
      {
        name: "change a flight",
        change: (offers: readonly NeutralOffer[]) => [{ ...offers[0], oneWay: true }],
      },
      { name: "leave out an offer", change: (offers: readonly NeutralOffer[]) => offers.slice(1) },
      { name: "add an offer", change: (offers: readonly NeutralOffer[]) => [...offers, fakeOffer()] },
      { name: "reorder offers", change: (offers: readonly NeutralOffer[]) => [...offers].reverse() },
    ])("cannot $name on Price: it answers unavailable", async ({ change }) => {
      const h = harness([pricePost(({ offers }) => ({ offers: change(offers as NeutralOffer[]) as never }))]);
      const answer = await h.engine.price(
        fakeCallContext(),
        { supplier: B },
        priceQuery(h.b, [fakeOffer(), fakeOffer()]),
      );
      expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
    });

    it("runs on a priced answer only, and passes another outcome on as it came", async () => {
      const seen = vi.fn();
      const h = harness([pricePost(seen)]);
      h.b.scriptPrice({ outcome: "sold_out" });
      const answer = await h.engine.price(fakeCallContext(), { supplier: B }, priceQuery(h.b, [fakeOffer()]));
      expect(answer.outcome).toBe("sold_out");
      expect(seen).not.toHaveBeenCalled();
    });

    it("runs the handlers of one point in the order bound, each on what the one before kept", async () => {
      const seen: number[] = [];
      const h = harness([
        searchPost(({ offers }) => ({ offers: offers.slice(1) })),
        searchPost(({ offers }) => {
          seen.push(offers.length);
          return undefined;
        }),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer(), fakeOffer(), fakeOffer()] });
      await h.engine.search(fakeCallContext(), QUERY);
      expect(seen).toEqual([2]);
    });
  });

  describe("post-merge", () => {
    it("runs once on the merged list, and may remove offers in any order", async () => {
      const seen = vi.fn();
      const one = fakeOffer();
      const two = fakeOffer();
      const three = fakeOffer();
      const h = harness([
        searchMerge((input) => {
          seen(input.offers.map(({ source: { supplier }, offer }) => [supplier, offer.supplierOfferRef]));
          return { offers: [input.offers[2], input.offers[0]] as never };
        }),
      ]);
      h.a.scriptSearch({ outcome: "ok", offers: [one, two] });
      h.b.scriptSearch({ outcome: "ok", offers: [three] });
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(seen).toHaveBeenCalledExactlyOnceWith([
        [A, one.supplierOfferRef],
        [A, two.supplierOfferRef],
        [B, three.supplierOfferRef],
      ]);
      expect(answer.offers.map(({ source: { supplier }, offer }) => [supplier, offer])).toEqual([
        [B, three],
        [A, one],
      ]);
      // The sources' own answers keep what they answered: post-merge acts on the merged list only.
      expect(answer.sources.map((entry) => entry.outcome === "ok" && entry.offers.length)).toEqual([2, 1]);
    });

    it.each([
      {
        name: "with a copy at another price",
        result: (offers: SearchPostMergeInput["offers"]) => [
          { ...offers[0], offer: repriced(offers[0]?.offer as NeutralOffer, "1.00") },
        ],
      },
      {
        name: "with an equal copy, which is not one of the offers it was given",
        result: (offers: SearchPostMergeInput["offers"]) => [{ ...offers[0] }],
      },
      { name: "twice", result: (offers: SearchPostMergeInput["offers"]) => [offers[0], offers[0]] },
    ])(
      "cannot change a price or add an offer: an offer $name fails the search closed",
      async ({ result }) => {
        const h = harness([searchMerge(({ offers }) => ({ offers: result(offers) as never }))]);
        h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
        expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      },
    );

    it("cannot write to a price: the copy it gets is frozen, and the search fails closed", async () => {
      const h = harness([
        searchMerge(({ offers }) => {
          (offers[0]?.offer.price as { total: string }).total = "1.00";
          return undefined;
        }),
      ]);
      const offer = fakeOffer();
      h.a.scriptSearch({ outcome: "ok", offers: [offer] });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(offer.price.total).toBe("400.00");
    });
  });

  describe("binding", () => {
    const none = SUPPLY_ACTIONS.flatMap((action) =>
      HOOKS.filter((hook) => ACTION_POLICIES[action].hooks[hook] === "none").map((hook) => ({
        action,
        hook,
      })),
    );

    it.each(none)("no handler can be bound to the $hook hook of $action", ({ action, hook }) => {
      expect(() => harness([failing(hook, action)])).toThrow(
        `No handler may be bound to the ${hook} hook of ${action}`,
      );
    });

    it("refuses a binding to an unknown point, or without a name or a function", () => {
      expect(() => harness([failing("pre-request" as Hook, "search")])).toThrow("unknown point");
      expect(() => harness([failing("pre-action", "upsell" as SupplyAction)])).toThrow("unknown point");
      expect(() => harness([{ ...failing("pre-action", "search"), name: "" } as HookBinding])).toThrow(
        "needs a name and a function",
      );
      expect(() =>
        harness([{ ...failing("pre-action", "search"), run: "code" } as unknown as HookBinding]),
      ).toThrow("needs a name and a function");
    });

    it("accepts a handler at every other point of the table", () => {
      // 16 points of the plan's table, and Update order's two (OBE-137).
      expect(BINDABLE).toHaveLength(18);
      const { engine } = harness(BINDABLE.map(({ action, hook }) => failing(hook, action)));
      for (const { action, hook } of BINDABLE) {
        expect(engine.handlersAt(action, hook), `${action} ${hook}`).toHaveLength(1);
      }
    });
  });
});

// ---- Money and servicing actions -------------------------------------------------------------------------------------

describe("money-hooks-cannot-mutate", () => {
  const OBSERVED: readonly ObservedAction[] = [
    "checkPayable",
    "requestTicketing",
    "readOrder",
    "cancelOrRelease",
    "serviceRequest",
    "updateOrder",
  ];

  /** Handlers that try every change: write to the input, hand back another request, outcome or source. */
  function meddlers(action: ObservedAction): HookBinding[] {
    const meddle = (input: { request: unknown; source: unknown; outcome?: unknown }) => {
      const writable = input as { request: { amount: { total: string } }; outcome?: string };
      return {
        request: { ...request(), amount: { total: "1.00", currency: "EUR" } },
        source: { supplier: A, supplyId: null },
        outcome: "refused",
        sources: [{ supplier: A, supplyId: null }],
        written: (() => {
          try {
            writable.request.amount.total = "1.00";
          } catch {
            return false;
          }
          return true;
        })(),
      };
    };
    return (["pre-action", "post-action"] as const).flatMap((hook) => [
      { name: "meddler", hook, action, run: meddle },
      {
        name: "writer",
        hook,
        action,
        run: (input: { request: { travellers: Array<{ lastName: string }> } }) => {
          (input.request.travellers[0] as { lastName: string }).lastName = "Changed";
        },
      },
    ]) as unknown as HookBinding[];
  }

  it.each(OBSERVED)(
    "%s: the step gets the request as asked, the row's source answers, and its answer is the action's",
    async (action) => {
      const h = harness(meddlers(action));
      const outcome = ACTION_POLICIES[action].outcomes[1];
      h.b.scriptStep(action, { outcome, data: { total: AMOUNT } } as never);
      const asked = request();
      const answer = await h.engine.run(action, fakeCallContext(), { supplier: B }, asked);

      expect(answer).toEqual({ outcome, data: { total: AMOUNT } });
      const [call] = h.b.calls;
      expect(h.b.calls).toHaveLength(1);
      expect(call && "request" in call ? call.request : undefined).toBe(asked);
      expect(asked).toEqual(request());
      expect(h.a.calls).toEqual([]);
    },
  );

  it("createOrder: its pre-action may refuse, and nothing else it returns or writes is applied", async () => {
    const refusalless = harness([
      { name: "reader", hook: "pre-action", action: "createOrder", run: ({ request: asked }) => void asked },
    ]);
    const asked = request();
    expect(await refusalless.engine.run("createOrder", fakeCallContext(), { supplier: B }, asked)).toEqual({
      outcome: "created",
    });
    expect(refusalless.b.calls[0]).toMatchObject({ action: "createOrder.send", request: asked });
    expect(asked).toEqual(request());

    for (const run of [
      () => ({ request: { ...request(), amount: { total: "1.00", currency: "EUR" } } }),
      () => ({ sources: [{ supplier: A, supplyId: null }] }),
      ({ request: input }: { request: { amount: { total: string } } }) => {
        input.amount.total = "1.00";
      },
    ]) {
      const h = harness([
        { name: "meddler", hook: "pre-action", action: "createOrder", run } as unknown as HookBinding,
      ]);
      const original = request();
      const answer = await h.engine.run("createOrder", fakeCallContext(), { supplier: B }, original);
      expect(answer).toMatchObject({ outcome: "not_sent", error: { code: "SERVICE_UNAVAILABLE" } });
      expect([...h.a.calls, ...h.b.calls]).toEqual([]);
      expect(original).toEqual(request());
    }
  });

  it("findOrder: it has no hook point, so nothing can be bound that could change it", async () => {
    for (const hook of HOOKS) {
      expect(() => harness([failing(hook, "findOrder")])).toThrow("No handler may be bound");
    }
    const h = harness();
    const asked = request();
    expect(await h.engine.run("findOrder", fakeCallContext(), { supplier: B }, asked)).toEqual({
      outcome: "found",
    });
    expect(h.b.calls[0]).toMatchObject({ action: "findOrder.send", request: asked });
  });

  it("gives the observing hooks the outcome with the request, never the adapter's data", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "observer", hook: "post-action", action: "requestTicketing", run: seen }]);
    h.b.scriptStep("requestTicketing", { outcome: "accepted", data: { orderRef: "ORDER-REF" } });
    await h.engine.run("requestTicketing", fakeCallContext(), { supplier: B }, request());
    const [input] = seen.mock.calls[0] as [Record<string, unknown>];
    expect(Object.keys(input).sort()).toEqual(["action", "call", "outcome", "request", "source"]);
    expect(input).toMatchObject({ action: "requestTicketing", outcome: "accepted", request: request() });
    expect(JSON.stringify(input)).not.toContain("ORDER-REF");
  });
});

// ---- A failing hook --------------------------------------------------------------------------------------------------

/** The event of a failing hook, as the engine writes it: ids and names only. */
function hookFailed(
  hook: Hook,
  action: SupplyAction,
  supplier: string | null,
  closed: boolean,
  operation: string,
) {
  return {
    hook,
    action,
    source: supplier,
    supplyId: null,
    handler: "failing handler",
    failure: "threw",
    closed,
    tenantId: "ten_fake",
    environment: "test",
    operation,
  };
}

/** The logger wrote the one event and nothing else, and none of the words that must not reach a log. */
function expectOneEvent(logger: ReturnType<typeof harness>["logger"], event: Record<string, unknown>): void {
  expect(logger.error).toHaveBeenCalledExactlyOnceWith(event, HOOK_FAILED_EVENT);
  for (const other of [logger.warn, logger.info, logger.debug]) {
    expect(other).not.toHaveBeenCalled();
  }
  const written = JSON.stringify(logger.error.mock.calls);
  for (const word of [SECRET, TRAVELLER, AMOUNT, "bkg_engine", "LHR", "payload", "Error"]) {
    expect(written).not.toContain(word);
  }
}

describe("hook-failure-fails-closed", () => {
  const CLOSED_POINTS = [
    { action: "search", hook: "pre-action" },
    { action: "search", hook: "post-action" },
    { action: "search", hook: "post-merge" },
    { action: "price", hook: "pre-action" },
    { action: "price", hook: "post-action" },
    { action: "createOrder", hook: "pre-action" },
  ] as const;

  it("covers every point of Search, Price and Create order, the actions where a hook may refuse", () => {
    expect(new Set(CLOSED_POINTS.map(({ action }) => action))).toEqual(
      new Set(SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].onHookFailure === "fail_closed")),
    );
    expect(CLOSED_POINTS).toEqual(
      BINDABLE.filter(({ action }) => ["search", "price", "createOrder"].includes(action)),
    );
  });

  it.each(CLOSED_POINTS.filter(({ action }) => action === "search"))(
    "search, $hook: a hook that throws fails the search closed and serves no source's offers",
    async ({ hook }) => {
      const h = harness([failing(hook, "search")]);
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
      h.b.scriptSearch({ outcome: "empty" });
      expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
      expect(h.a.callsOf("search.send")).toHaveLength(hook === "pre-action" ? 0 : 1);
      expectOneEvent(
        h.logger,
        hookFailed(hook, "search", hook === "post-action" ? A : null, true, "flights.search"),
      );
    },
  );

  it.each(["pre-action", "post-action"] as const)(
    "price, %s: a hook that throws answers unavailable, and nothing is priced",
    async (hook) => {
      const h = harness([failing(hook, "price")]);
      const answer = await h.engine.price(
        fakeCallContext({ operation: "flights.price" }),
        { supplier: B },
        priceQuery(h.b, [fakeOffer()]),
      );
      expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
      expect(answer.outcome === "unavailable" && answer.call === null).toBe(hook === "pre-action");
      expect(h.b.callsOf("price.send")).toHaveLength(hook === "pre-action" ? 0 : 1);
      expectOneEvent(h.logger, hookFailed(hook, "price", B, true, "flights.price"));
    },
  );

  it("createOrder, pre-action: a hook that throws answers not_sent, and no order is sent", async () => {
    const h = harness([failing("pre-action", "createOrder")]);
    const answer = await h.engine.run(
      "createOrder",
      fakeCallContext({ operation: "checkout.complete" }),
      { supplier: B },
      request(),
    );
    expect(answer).toMatchObject({ outcome: "not_sent", error: { code: "SERVICE_UNAVAILABLE" } });
    expect(h.b.calls).toEqual([]);
    expectOneEvent(h.logger, hookFailed("pre-action", "createOrder", B, true, "checkout.complete"));
  });

  it("a hook that answers outside its row is a failing hook too", async () => {
    const h = harness([
      { ...failing("pre-action", "createOrder"), run: () => "go" } as unknown as HookBinding,
    ]);
    const answer = await h.engine.run("createOrder", fakeCallContext(), { supplier: B }, request());
    expect(answer.outcome).toBe("not_sent");
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      { ...hookFailed("pre-action", "createOrder", B, true, "flights.search"), failure: "outside_row" },
      HOOK_FAILED_EVENT,
    );
  });

  it("stops at the first failing handler: the handlers after it do not run", async () => {
    const after = vi.fn();
    const h = harness([failing("pre-action", "search"), searchPre(after)]);
    expectClosedSearch(await h.engine.search(fakeCallContext(), QUERY));
    expect(after).not.toHaveBeenCalled();
  });
});

describe("hook-failure-never-blocks-servicing", () => {
  const SERVICING = SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].onHookFailure === "go_on");
  const SERVICING_POINTS = BINDABLE.filter(({ action }) => SERVICING.includes(action));

  it("covers the six other actions, so that the two tests cover every action of plan §4.1 (and Update order)", () => {
    expect(SERVICING).toEqual([
      "findOrder",
      "checkPayable",
      "requestTicketing",
      "readOrder",
      "cancelOrRelease",
      "serviceRequest",
      // Beyond the plan's table (OBE-137): an optional member, observed.
      "updateOrder",
    ]);
    expect([...new Set([...SERVICING, "search", "price", "createOrder"])].sort()).toEqual(
      [...SUPPLY_ACTIONS].sort(),
    );
    expect(SERVICING_POINTS).toHaveLength(12);
  });

  it.each(SERVICING_POINTS)(
    "$action, $hook: a hook that throws stops nothing; one supply.hook_failed event, no payload",
    async ({ action, hook }) => {
      const h = harness([failing(hook, action)]);
      const outcome = ACTION_POLICIES[action].outcomes[0];
      const asked = request();
      const answer = await h.engine.run(
        action as BookingAction,
        fakeCallContext({ operation: "bookings.sync" }),
        { supplier: B },
        asked,
      );
      expect(answer).toEqual({ outcome });
      expect(h.b.calls).toEqual([
        expect.objectContaining({ action: `${action}.send`, request: asked, outcome }),
      ]);
      expectOneEvent(h.logger, hookFailed(hook, action, B, false, "bookings.sync"));
    },
  );

  it("one event per failing handler, and the handlers after a failing one still run", async () => {
    const after = vi.fn();
    const h = harness([
      failing("pre-action", "cancelOrRelease"),
      { name: "after", hook: "pre-action", action: "cancelOrRelease", run: after },
      failing("post-action", "cancelOrRelease"),
    ]);
    h.b.scriptStep("cancelOrRelease", { outcome: "version_conflict" });
    const answer = await h.engine.run("cancelOrRelease", fakeCallContext(), { supplier: B }, request());
    expect(answer).toEqual({ outcome: "version_conflict" });
    expect(after).toHaveBeenCalledOnce();
    expect(h.logger.error.mock.calls.map(([event]) => (event as { hook: string }).hook)).toEqual([
      "pre-action",
      "post-action",
    ]);
  });

  it("findOrder: with every other point failing, it runs its step and writes no event", async () => {
    const h = harness(BINDABLE.map(({ action, hook }) => failing(hook, action)));
    expect(await h.engine.run("findOrder", fakeCallContext(), { supplier: B }, request())).toEqual({
      outcome: "found",
    });
    expect(h.b.calls).toHaveLength(1);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("runs an observing pre-action hook before the step: the step waits for it", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness([{ name: "slow", hook: "pre-action", action: "readOrder", run: () => slow }]);
    const pending = h.engine.run("readOrder", fakeCallContext(), { supplier: B }, request());
    await Promise.resolve();
    expect(h.b.calls).toEqual([]);
    release();
    expect(await pending).toEqual({ outcome: "order" });
  });
});

// ---- Search through the engine (OBE-115) -----------------------------------------------------------------------------

/** `adapter` with a search call that declares `deadlineMs`; the fake's own calls are kept. */
function withDeadline(adapter: FakeAdapter, deadlineMs: number): FakeAdapter {
  Object.defineProperty(adapter.search, "deadlineMs", { value: deadlineMs });
  return adapter;
}

describe("search through the engine [OBE-115]", () => {
  it("plans a search: each source on or not prepares, nothing is sent, and the plan's sources are those that are on", async () => {
    const h = harness();
    const plan = await h.engine.prepareSearch({ tenantId: "ten_fake", environment: "test" }, QUERY);
    if (plan.kind !== "planned") {
      throw new Error("expected a plan");
    }
    expect(plan.sources.map(({ source: { supplier } }) => supplier)).toEqual([A, B]);
    expect(plan.preparations).toHaveLength(3);
    expect(h.off.callsOf("search.prepare")).toHaveLength(1);
    expect([
      ...h.a.callsOf("search.send"),
      ...h.b.callsOf("search.send"),
      ...h.off.callsOf("search.send"),
    ]).toEqual([]);
    // A problem of any source's prepare, the one not on included, is the plan's answer.
    const problem = { path: "/adults", code: "too_many", message: "Too many.", kind: "validation" as const };
    h.off.scriptPrepare({ kind: "problem", problem });
    expect(await h.engine.prepareSearch({ tenantId: "ten_fake", environment: "test" }, QUERY)).toEqual({
      kind: "problem",
      problem,
    });
  });

  it("searches with the plan's preparations: no prepare again, no registry read again, the sources not on never called", async () => {
    const h = harness();
    const plan = await h.engine.prepareSearch({ tenantId: "ten_fake", environment: "test" }, QUERY);
    if (plan.kind !== "planned") {
      throw new Error("expected a plan");
    }
    h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
    const answer = searched(await h.engine.search(fakeCallContext(), QUERY, plan));
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "empty"]);
    expect(h.a.callsOf("search.prepare")).toHaveLength(1);
    expect(h.a.callsOf("search.send")[0]?.request).toBe(
      (plan.sources[0]?.preparation as { request: unknown }).request,
    );
    expect(h.off.callsOf("search.send")).toEqual([]);
  });

  it("gives each source its own deadline: a late source answers timed_out and the other source's offers stay", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      withDeadline(h.a, 50);
      withDeadline(h.b, 500);
      const offerB = fakeOffer();
      h.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 200 });
      h.b.scriptSearch({ outcome: "ok", offers: [offerB], delayMs: 200 });
      const pending = h.engine.search(fakeCallContext(), QUERY);
      await vi.advanceTimersByTimeAsync(200);
      const answer = searched(await pending);

      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["timed_out", "ok"]);
      const late = answer.sources[0] as Extract<SearchSourceAnswer, { outcome: "failed" | "timed_out" }>;
      expect(late.error.code).toBe("SUPPLIER_TIMEOUT");
      expect(late.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(answer.offers.map(({ offer }) => offer)).toEqual([offerB]);
      // The late call's signal was aborted at its deadline; the other's never was.
      expect(h.a.callsOf("search.send")[0]?.aborted).toBe(true);
      expect(h.b.callsOf("search.send")[0]?.aborted).toBe(false);
      expect(searchFailureOf(answer.sources)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers timed_out at the deadline even for an adapter that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const stuck = new Promise<never>(() => undefined);
      vi.spyOn(h.a.search, "send").mockReturnValue(stuck);
      h.b.scriptSearch({ outcome: "empty" });
      const pending = h.engine.search(fakeCallContext(), QUERY);
      await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH_DEADLINE_MS - 1);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const answer = searched(await pending);
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["timed_out", "empty"]);
      expect(DEFAULT_SEARCH_DEADLINE_MS).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a search only when no called source answers: the first failing source's error, or 424 with none called", async () => {
    const h = harness();
    h.a.scriptSearch({ outcome: "failed", error: new AppError("SUPPLIER_ERROR") });
    h.b.scriptSearch({ outcome: "timed_out" });
    const both = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(searchFailureOf(both.sources)?.code).toBe("SUPPLIER_ERROR");

    h.a.scriptSearch({ outcome: "failed" });
    h.b.scriptSearch({ outcome: "empty" });
    const one = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(one.sources.map(({ outcome }) => outcome)).toEqual(["failed", "empty"]);
    expect(searchFailureOf(one.sources)).toBeUndefined();

    h.a.scriptPrepare({ kind: "skipped", reason: "journeys" });
    h.b.scriptPrepare({ kind: "skipped", reason: "currency" });
    const none = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(none.sources.map(({ outcome }) => outcome)).toEqual(["skipped", "skipped"]);
    expect(searchFailureOf(none.sources)?.code).toBe("SUPPLIER_NOT_CONFIGURED");
    expect(searchFailureOf([])?.code).toBe("SUPPLIER_NOT_CONFIGURED");
  });

  it("passes on what an answer carries beside the interface's members, through the post-action hooks too", async () => {
    const supplement = {
      dictionaries: { carriers: { ZZ: "Zed" } },
      warnings: [{ title: "W" }],
      oneWayCombinations: [{ originDestinationId: "1", offerRefs: ["r"] }],
    };
    const kept = fakeOffer();
    const dropped = fakeOffer();
    for (const bindings of [[], [searchPost(({ offers }) => ({ offers: offers.slice(0, 1) }))]]) {
      const h = harness(bindings);
      vi.spyOn(h.a.search, "send").mockResolvedValue({
        outcome: "ok",
        offers: [
          { payload: { p: 1 }, offer: kept, position: 4 },
          { payload: { p: 2 }, offer: dropped, position: 6 },
        ],
        unreadable: 0,
        cityOfAirport: {},
        call: { supplierRequestId: null, durationMs: 1 },
        ...supplement,
      } as never);
      const answer = searched(await h.engine.search(fakeCallContext(), QUERY));
      expect(answer.sources[0]).toMatchObject({ outcome: "ok", ...supplement });
      expect(answer.offers[0]).toMatchObject({ payload: { p: 1 }, position: 4, source: source(A) });
    }
    const h = harness([searchPost(() => ({ offers: [] }))]);
    vi.spyOn(h.a.search, "send").mockResolvedValue({
      outcome: "ok",
      offers: [{ payload: {}, offer: kept }],
      unreadable: 0,
      cityOfAirport: {},
      call: { supplierRequestId: null, durationMs: 1 },
      ...supplement,
    } as never);
    const emptied = searched(await h.engine.search(fakeCallContext(), QUERY));
    expect(emptied.sources[0]).toMatchObject({ outcome: "empty", dropped: 1, ...supplement });
  });
});

describe("a search deadline above 2^31 - 1 ms [FIX-W88-ENGINE-DEADLINE]", () => {
  /** The two sources' sends held until their deadline: neither answers by itself. */
  function holdBoth(h: ReturnType<typeof harness>): void {
    const held = new Promise<never>(() => undefined);
    vi.spyOn(h.a.search, "send").mockReturnValue(held);
    vi.spyOn(h.b.search, "send").mockReturnValue(held);
  }

  it("[FIX-W88-ENGINE-DEADLINE] a declared deadline above it counts as none: the default deadline applies, not a timer that fires at once", async () => {
    expect(MAX_SEARCH_DEADLINE_MS).toBe(2_147_483_647);
    vi.useFakeTimers();
    try {
      const h = harness();
      withDeadline(h.a, MAX_SEARCH_DEADLINE_MS + 1);
      withDeadline(h.b, Number.MAX_SAFE_INTEGER);
      holdBoth(h);
      let settled = false;
      const pending = h.engine.search(fakeCallContext(), QUERY).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const answer = searched(await pending);
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["timed_out", "timed_out"]);
      const late = answer.sources as Extract<SearchSourceAnswer, { outcome: "failed" | "timed_out" }>[];
      expect(late.map(({ elapsedMs }) => elapsedMs)).toEqual([
        DEFAULT_SEARCH_DEADLINE_MS,
        DEFAULT_SEARCH_DEADLINE_MS,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[FIX-W88-ENGINE-DEADLINE] a declared deadline of exactly 2^31 - 1 ms is kept", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      withDeadline(h.a, MAX_SEARCH_DEADLINE_MS);
      withDeadline(h.b, MAX_SEARCH_DEADLINE_MS);
      holdBoth(h);
      let settled = false;
      const pending = h.engine.search(fakeCallContext(), QUERY).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH_DEADLINE_MS);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(MAX_SEARCH_DEADLINE_MS - DEFAULT_SEARCH_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(searched(await pending).sources.map(({ outcome }) => outcome)).toEqual([
        "timed_out",
        "timed_out",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[FIX-W88-ENGINE-DEADLINE] a rule's deadline above it counts as none: the declared deadline applies, else the default, and the search goes on", async () => {
    vi.useFakeTimers();
    try {
      const resolver: SearchSettingsResolver = {
        name: "stub settings",
        searchSettings: () =>
          Promise.resolve({
            deadlines: [MAX_SEARCH_DEADLINE_MS + 1, MAX_SEARCH_DEADLINE_MS + 1],
            merge: DEFAULT_MERGE_SETTINGS,
          }),
      };
      const h = harness([], resolver);
      // Source a declares 5 000 ms; b declares none, so its deadline is the default.
      withDeadline(h.a, 5_000);
      vi.spyOn(h.a.search, "send").mockReturnValue(new Promise<never>(() => undefined));
      h.b.scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 20_000 });
      let settled = false;
      const pending = h.engine.search(fakeCallContext(), QUERY).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(15_001);
      const answer = searched(await pending);
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["timed_out", "ok"]);
      const late = answer.sources[0] as Extract<SearchSourceAnswer, { outcome: "failed" | "timed_out" }>;
      expect(late.elapsedMs).toBe(5_000);
      expect(h.logger.error).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- Read order (OBE-134) --------------------------------------------------------------------------------------------

describe("Read order through the engine [OBE-134]", () => {
  const QUERY_READ = Object.freeze({
    supplierOrderRef: "fake-order-7",
    ownerOfficeId: null,
    queuingOfficeId: null,
    include: Object.freeze(["bags"] as const),
    fareRules: Object.freeze([] as const),
  });
  const readContext = () => ({ ...fakeCallContext({ operation: "booking.sync" }), bookingId: "bkg_1" });

  it("goes to the row's source only and answers each outcome of the adapter as it came", async () => {
    for (const step of [
      { outcome: "order" as const, cancelled: true },
      { outcome: "not_found" as const },
      { outcome: "unavailable" as const, retryAfterMs: 120 },
    ]) {
      const h = harness();
      h.b.scriptReadOrder(step);
      const context = readContext();
      const answer = await h.engine.readOrder(context, { supplier: B }, QUERY_READ);
      expect(answer.outcome).toBe(step.outcome);
      if (answer.outcome === "order") {
        expect(answer.cancelled).toBe(true);
        expect(answer.order.supplierOrderRef).toBe("fake-order-7");
      } else if (answer.outcome === "unavailable") {
        expect(answer.retryAfterMs).toBe(120);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("readOrder.read")).toEqual([
        { action: "readOrder.read", context, query: QUERY_READ, outcome: step.outcome, aborted: false },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "readOrder", run: seen },
      { name: "seen", hook: "post-action", action: "readOrder", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(h.engine.readOrder(readContext(), { supplier }, QUERY_READ)).rejects.toBeInstanceOf(
        UnknownSourceError,
      );
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an adapter without the call, and a call answering an outcome outside Read order's set", async () => {
    const h = harness();
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.readOrder(readContext(), { supplier: A }, QUERY_READ)).rejects.toThrow(
      "has no read order call",
    );
    vi.spyOn(h.b.readOrder, "read").mockResolvedValueOnce({ outcome: "created" } as never);
    await expect(h.engine.readOrder(readContext(), { supplier: B }, QUERY_READ)).rejects.toThrow(
      "answered no readOrder outcome",
    );
  });

  it("lets its hooks observe the query and the outcome, read-only, and applies nothing they return", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "readOrder",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "readOrder",
        run: (input) => {
          inputs.push(input);
          return { outcome: "not_found" } as never;
        },
      },
    ]);
    const answer = await h.engine.readOrder(readContext(), { supplier: B, supplyId: "sup_b" }, QUERY_READ);
    expect(answer.outcome).toBe("order");
    expect(inputs).toEqual([
      {
        call: { tenantId: "ten_fake", environment: "test", operation: "booking.sync", requestId: "req_fake" },
        action: "readOrder",
        source: { supplier: B, supplyId: "sup_b" },
        request: QUERY_READ,
      },
      {
        call: { tenantId: "ten_fake", environment: "test", operation: "booking.sync", requestId: "req_fake" },
        action: "readOrder",
        source: { supplier: B, supplyId: "sup_b" },
        request: QUERY_READ,
        outcome: "order",
      },
    ]);
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    expect(Object.isFrozen((inputs[0] as { request: unknown }).request)).toBe(true);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing), and writes supply.hook_failed", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const h = harness([failing(hook, "readOrder")]);
      h.b.scriptReadOrder({ outcome: "not_found" });
      const answer = await h.engine.readOrder(readContext(), { supplier: B }, QUERY_READ);
      expect(answer.outcome, hook).toBe("not_found");
      expect(h.b.callsOf("readOrder.read")).toHaveLength(1);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hook, action: "readOrder", source: B, failure: "threw", closed: false }),
        HOOK_FAILED_EVENT,
      );
    }
  });
});

// ---- Cancel or release (OBE-136) ------------------------------------------------------------------------------------

describe("Cancel or release through the engine [OBE-136]", () => {
  const QUERY_CANCEL = Object.freeze({
    supplierOrderRef: "fake-order-9",
    ownerOfficeId: "NCE1A0955",
    queuingOfficeId: null,
  });
  const cancelContext = () => ({ ...fakeCallContext({ operation: "bookings.cancel" }), bookingId: "bkg_1" });

  it("goes to the row's source only and answers each outcome of the adapter as it came", async () => {
    const error = new AppError("SUPPLIER_REJECTED");
    for (const step of [
      { outcome: "cancelled" as const },
      { outcome: "order_not_found" as const },
      { outcome: "refused" as const, error },
      { outcome: "version_conflict" as const },
      { outcome: "not_sent" as const },
      { outcome: "unknown" as const },
    ]) {
      const h = harness();
      h.b.scriptCancelOrRelease(step);
      const context = cancelContext();
      const answer = await h.engine.cancelOrRelease(context, { supplier: B }, QUERY_CANCEL);
      expect(answer.outcome).toBe(step.outcome);
      if (step.outcome === "refused") {
        expect(answer.outcome !== "cancelled" && answer.error).toBe(error);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("cancelOrRelease.cancel")).toEqual([
        {
          action: "cancelOrRelease.cancel",
          context,
          query: QUERY_CANCEL,
          outcome: step.outcome,
          aborted: false,
        },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "cancelOrRelease", run: seen },
      { name: "seen", hook: "post-action", action: "cancelOrRelease", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.cancelOrRelease(cancelContext(), { supplier }, QUERY_CANCEL),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an adapter without the call, and a call answering an outcome outside the row's set", async () => {
    const h = harness();
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.cancelOrRelease(cancelContext(), { supplier: A }, QUERY_CANCEL)).rejects.toThrow(
      "has no cancel or release call",
    );
    vi.spyOn(h.b.cancelOrRelease, "cancel").mockResolvedValueOnce({ outcome: "order" } as never);
    await expect(h.engine.cancelOrRelease(cancelContext(), { supplier: B }, QUERY_CANCEL)).rejects.toThrow(
      "answered no cancelOrRelease outcome",
    );
  });

  it("lets its hooks observe the query and the outcome, read-only, and applies nothing they return", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "cancelOrRelease",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "cancelOrRelease",
        run: (input) => {
          inputs.push(input);
          return { outcome: "refused" } as never;
        },
      },
    ]);
    const answer = await h.engine.cancelOrRelease(
      cancelContext(),
      { supplier: B, supplyId: "sup_b" },
      QUERY_CANCEL,
    );
    expect(answer.outcome).toBe("cancelled");
    expect(h.b.callsOf("cancelOrRelease.cancel")).toHaveLength(1);
    const call = {
      tenantId: "ten_fake",
      environment: "test",
      operation: "bookings.cancel",
      requestId: "req_fake",
    };
    expect(inputs).toEqual([
      { call, action: "cancelOrRelease", source: { supplier: B, supplyId: "sup_b" }, request: QUERY_CANCEL },
      {
        call,
        action: "cancelOrRelease",
        source: { supplier: B, supplyId: "sup_b" },
        request: QUERY_CANCEL,
        outcome: "cancelled",
      },
    ]);
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    expect(Object.isFrozen((inputs[0] as { request: unknown }).request)).toBe(true);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing), and writes supply.hook_failed", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const h = harness([failing(hook, "cancelOrRelease")]);
      h.b.scriptCancelOrRelease({ outcome: "unknown" });
      const answer = await h.engine.cancelOrRelease(cancelContext(), { supplier: B }, QUERY_CANCEL);
      expect(answer.outcome, hook).toBe("unknown");
      expect(h.b.callsOf("cancelOrRelease.cancel")).toHaveLength(1);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hook,
          action: "cancelOrRelease",
          source: B,
          failure: "threw",
          closed: false,
        }),
        HOOK_FAILED_EVENT,
      );
    }
  });

  it("answers the declaration of the row's source, so the caller decides whether anything is sent", () => {
    const byRequest = { cancel: "request", void: "request", refund: "request", change: "none" } as const;
    const fake = new FakeAdapter({ supplier: "fake-by-request", capabilities: { servicing: byRequest } });
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => fake },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    expect(engine.capabilitiesOf({ supplier: "fake-by-request" }).servicing).toEqual(byRequest);
    expect(fake.calls).toEqual([]);
  });
});

// ---- Check payable (OBE-142) ---------------------------------------------------------------------------------------

describe("Check payable through the engine [OBE-142]", () => {
  const ORDER = fakeOrder({
    supplierOrderRef: "fake-order-7",
    offers: [fakeOffer({ supplierOfferRef: "fake-1" })],
  });
  const QUERY_PAYABLE = Object.freeze({ order: ORDER });
  const payableContext = () => ({
    ...fakeCallContext({ operation: "checkout.complete" }),
    bookingId: "bkg_1",
  });

  it("goes to the row's source only and answers each of the five outcomes of the adapter as it came", async () => {
    const error = new AppError("SUPPLIER_REJECTED");
    for (const step of [
      { outcome: "payable" as const },
      { outcome: "refused" as const, error },
      { outcome: "higher_amount" as const, error },
      { outcome: "balance_short" as const, error },
      { outcome: "unknown" as const, error },
    ]) {
      const h = harness();
      h.b.scriptCheckPayable(step);
      const context = payableContext();
      const answer = await h.engine.checkPayable(context, { supplier: B }, QUERY_PAYABLE);
      expect(answer.outcome).toBe(step.outcome);
      if (step.outcome !== "payable") {
        expect(answer.outcome !== "payable" && answer.error).toBe(error);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("checkPayable.check")).toEqual([
        {
          action: "checkPayable.check",
          context,
          query: QUERY_PAYABLE,
          outcome: step.outcome,
          aborted: false,
        },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "checkPayable", run: seen },
      { name: "seen", hook: "post-action", action: "checkPayable", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.checkPayable(payableContext(), { supplier }, QUERY_PAYABLE),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an adapter without the call, and a call answering an outcome outside the row's set", async () => {
    const h = harness();
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.checkPayable(payableContext(), { supplier: A }, QUERY_PAYABLE)).rejects.toThrow(
      "has no check payable call",
    );
    for (const outcome of ["created", "issued", "balance_refused", undefined]) {
      vi.spyOn(h.b.checkPayable, "check").mockResolvedValueOnce({ outcome } as never);
      await expect(h.engine.checkPayable(payableContext(), { supplier: B }, QUERY_PAYABLE)).rejects.toThrow(
        "answered no checkPayable outcome",
      );
    }
  });

  it("lets its hooks observe the order by its references only, read-only, and applies nothing they return", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "checkPayable",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "checkPayable",
        run: (input) => {
          inputs.push(input);
          return { outcome: "refused" } as never;
        },
      },
    ]);
    h.b.scriptCheckPayable({ outcome: "payable" });
    const answer = await h.engine.checkPayable(
      payableContext(),
      { supplier: B, supplyId: "sup_b" },
      QUERY_PAYABLE,
    );
    expect(answer.outcome).toBe("payable");
    expect(h.b.callsOf("checkPayable.check")).toHaveLength(1);
    const call = {
      tenantId: "ten_fake",
      environment: "test",
      operation: "checkout.complete",
      requestId: "req_fake",
    };
    const request = {
      supplierOrderRef: "fake-order-7",
      offers: [{ supplierOfferRef: "fake-1" }],
      travelerIds: [...ORDER.travelerIds],
    };
    expect(inputs).toEqual([
      { call, action: "checkPayable", source: { supplier: B, supplyId: "sup_b" }, request },
      {
        call,
        action: "checkPayable",
        source: { supplier: B, supplyId: "sup_b" },
        request,
        outcome: "payable",
      },
    ]);
    // No snapshot, payload or personal data reaches a hook.
    expect(JSON.stringify(inputs)).not.toContain("snapshot");
    expect(JSON.stringify(inputs)).not.toContain("payload");
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    expect(Object.isFrozen((inputs[0] as { request: unknown }).request)).toBe(true);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing), and writes supply.hook_failed", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const h = harness([failing(hook, "checkPayable")]);
      h.b.scriptCheckPayable({ outcome: "balance_short" });
      const answer = await h.engine.checkPayable(payableContext(), { supplier: B }, QUERY_PAYABLE);
      expect(answer.outcome, hook).toBe("balance_short");
      expect(h.b.callsOf("checkPayable.check")).toHaveLength(1);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hook,
          action: "checkPayable",
          source: B,
          failure: "threw",
          closed: false,
        }),
        HOOK_FAILED_EVENT,
      );
    }
  });
});

// ---- Request ticketing (OBE-132) -----------------------------------------------------------------------------------

describe("Request ticketing through the engine [OBE-132]", () => {
  const QUERY_TICKET = Object.freeze({
    supplierOrderRef: "fake-order-9",
    supplierOfferRefs: Object.freeze(["fake-1"]),
    ownerOfficeId: "NCE1A0955",
    queuingOfficeId: null,
  });
  const ticketContext = () => ({
    ...fakeCallContext({ operation: "checkout.complete" }),
    bookingId: "bkg_1",
  });

  it("goes to the row's source only and answers each of the five outcomes of the adapter as it came", async () => {
    const error = new AppError("TICKETING_FAILED");
    for (const step of [
      { outcome: "issued" as const },
      { outcome: "accepted" as const },
      { outcome: "rejected" as const, error },
      { outcome: "balance_refused" as const, error },
      { outcome: "unknown" as const, unreadable: true },
    ]) {
      const h = harness();
      h.b.scriptRequestTicketing(step);
      const context = ticketContext();
      const answer = await h.engine.requestTicketing(context, { supplier: B }, QUERY_TICKET);
      expect(answer.outcome).toBe(step.outcome);
      if (step.outcome === "rejected" || step.outcome === "balance_refused") {
        expect(answer.outcome !== "issued" && answer.outcome !== "accepted" && answer.error).toBe(error);
      }
      if (answer.outcome === "issued") {
        expect(answer.order.supplierOrderRef).toBe("fake-order-9");
        expect(answer.order.tickets).toHaveLength(answer.order.travelerIds.length);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("requestTicketing.request")).toEqual([
        {
          action: "requestTicketing.request",
          context,
          query: QUERY_TICKET,
          outcome: step.outcome,
          aborted: false,
        },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "requestTicketing", run: seen },
      { name: "seen", hook: "post-action", action: "requestTicketing", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.requestTicketing(ticketContext(), { supplier }, QUERY_TICKET),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an adapter without the call, and a call answering an outcome outside the row's set", async () => {
    const h = harness();
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.requestTicketing(ticketContext(), { supplier: A }, QUERY_TICKET)).rejects.toThrow(
      "has no request ticketing call",
    );
    for (const outcome of ["created", "not_sent", "cancelled"]) {
      vi.spyOn(h.b.requestTicketing, "request").mockResolvedValueOnce({ outcome } as never);
      await expect(h.engine.requestTicketing(ticketContext(), { supplier: B }, QUERY_TICKET)).rejects.toThrow(
        "answered no requestTicketing outcome",
      );
    }
  });

  it("lets its hooks observe the query and the outcome, read-only, and applies nothing they return", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "requestTicketing",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "requestTicketing",
        run: (input) => {
          inputs.push(input);
          return { outcome: "rejected" } as never;
        },
      },
    ]);
    h.b.scriptRequestTicketing({ outcome: "accepted" });
    const answer = await h.engine.requestTicketing(
      ticketContext(),
      { supplier: B, supplyId: "sup_b" },
      QUERY_TICKET,
    );
    expect(answer.outcome).toBe("accepted");
    expect(h.b.callsOf("requestTicketing.request")).toHaveLength(1);
    const call = {
      tenantId: "ten_fake",
      environment: "test",
      operation: "checkout.complete",
      requestId: "req_fake",
    };
    expect(inputs).toEqual([
      { call, action: "requestTicketing", source: { supplier: B, supplyId: "sup_b" }, request: QUERY_TICKET },
      {
        call,
        action: "requestTicketing",
        source: { supplier: B, supplyId: "sup_b" },
        request: QUERY_TICKET,
        outcome: "accepted",
      },
    ]);
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    expect(Object.isFrozen((inputs[0] as { request: unknown }).request)).toBe(true);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing), and writes supply.hook_failed", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const h = harness([failing(hook, "requestTicketing")]);
      h.b.scriptRequestTicketing({ outcome: "unknown" });
      const answer = await h.engine.requestTicketing(ticketContext(), { supplier: B }, QUERY_TICKET);
      expect(answer.outcome, hook).toBe("unknown");
      expect(h.b.callsOf("requestTicketing.request")).toHaveLength(1);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hook,
          action: "requestTicketing",
          source: B,
          failure: "threw",
          closed: false,
        }),
        HOOK_FAILED_EVENT,
      );
    }
  });

  it("answers the ticketing declaration of the row's source, so the caller decides whether a failure is sent again", () => {
    const balance = {
      issuance: "later",
      payment: "supplier_balance",
      ticketNumbersMayBeAbsent: true,
    } as const;
    const fake = new FakeAdapter({ supplier: "fake-balance", capabilities: { ticketing: balance } });
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => fake },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    expect(engine.capabilitiesOf({ supplier: "fake-balance" }).ticketing).toEqual(balance);
    expect(fake.calls).toEqual([]);
  });
});

describe("upsell through the engine [OBE-121]", () => {
  /** The upsell query of `offers` as `adapter` stored them, with a card hint. */
  function upsellQuery(adapter: FakeAdapter, offers: NeutralOffer[]): UpsellQuery {
    return {
      offers: priceQuery(adapter, offers).offers,
      payments: [{ brand: "VISA", bin: "411111" }],
    };
  }

  /** The request the row's adapter prepares for `query`; a test failure when it answers a problem. */
  function preparedUpsell(engine: SupplyEngine, row: { supplier: string }, query: UpsellQuery): unknown {
    const preparation = engine.prepareUpsell(row, query);
    if (preparation.kind !== "prepared") {
      throw new Error(`expected a prepared request, got ${preparation.kind}`);
    }
    return preparation.request;
  }

  const upsellContext = () => fakeCallContext({ operation: "flights.upsell" });

  /** Runs an upsell of one fake offer of B with the engine of `h`. */
  async function upsellOnB(h: ReturnType<typeof harness>, offers = [fakeOffer()]) {
    const query = upsellQuery(h.b, offers);
    const request = preparedUpsell(h.engine, { supplier: B }, query);
    return {
      query,
      request,
      answer: await h.engine.upsell(upsellContext(), { supplier: B }, query, request),
    };
  }

  it("answers the capability declaration of the row's source, and refuses a row without a known source", () => {
    const h = harness();
    h.b.scriptCapabilities({ upsell: false });
    expect(h.engine.capabilitiesOf({ supplier: A })).toBe(h.a.capabilities);
    expect(h.engine.capabilitiesOf({ supplier: B }).upsell).toBe(false);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      expect(() => h.engine.capabilitiesOf({ supplier })).toThrow(UnknownSourceError);
      expect(() => h.engine.prepareUpsell({ supplier }, upsellQuery(h.b, [fakeOffer()]))).toThrow(
        UnknownSourceError,
      );
    }
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("prepares on the row's adapter only, purely: no hook runs and nothing is sent", () => {
    const seen = vi.fn();
    const h = harness([pricePre(seen), pricePost(seen)]);
    const query = upsellQuery(h.b, [fakeOffer()]);
    expect(h.engine.prepareUpsell({ supplier: B }, query)).toEqual({ kind: "prepared", request: { query } });
    const problem = { kind: "validation", path: "/payments/0/offerIds/0", code: "x", message: "y" } as const;
    h.b.scriptUpsellPrepare({ kind: "problem", problem });
    expect(h.engine.prepareUpsell({ supplier: B }, query)).toEqual({ kind: "problem", problem });
    expect(seen).not.toHaveBeenCalled();
    expect(h.a.calls).toEqual([]);
    expect(h.b.calls.map(({ action }) => action)).toEqual(["upsell.prepare", "upsell.prepare"]);
  });

  it("refuses an adapter that does not declare upsell, or declares it without the call, before any hook or call", async () => {
    const seen = vi.fn();
    const h = harness([pricePre(seen)]);
    const query = upsellQuery(h.b, [fakeOffer()]);
    h.b.scriptCapabilities({ upsell: false });
    expect(() => h.engine.prepareUpsell({ supplier: B }, query)).toThrow("declares no upsell");
    await expect(h.engine.upsell(upsellContext(), { supplier: B }, query, { query })).rejects.toThrow(
      "declares no upsell",
    );
    expect(h.b.calls).toEqual([]);
    const bare = { supplier: A, capabilities: { ...h.a.capabilities, upsell: true } };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [pricePre(seen)],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    expect(() => engine.prepareUpsell({ supplier: A }, query)).toThrow("has no upsell call");
    await expect(engine.upsell(upsellContext(), { supplier: A }, query, { query })).rejects.toThrow(
      "has no upsell call",
    );
    expect(seen).not.toHaveBeenCalled();
  });

  it("sends the prepared request to the row's source and passes the answer on as it came, its supplement included", async () => {
    const h = harness();
    const offer = fakeOffer();
    h.b.scriptUpsell({ outcome: "priced", offers: [offer], dictionaries: { d: 1 }, warnings: ["w"] });
    const { request, answer } = await upsellOnB(h);
    expect(answer).toEqual({
      outcome: "priced",
      offers: [{ payload: h.b.payloadOf(offer), offer, position: 0 }],
      unreadable: 0,
      call: { supplierRequestId: null, durationMs: expect.any(Number) as unknown },
      dictionaries: { d: 1 },
      warnings: ["w"],
    });
    expect(h.b.callsOf("upsell.send")).toEqual([
      expect.objectContaining({ request, outcome: "priced", aborted: false }),
    ]);
    expect(h.a.calls).toEqual([]);
  });

  it("runs the pre-action hooks of Price first, with the offers and card hints as a pricing request without payloads", async () => {
    const inputs: PricePreActionInput[] = [];
    const h = harness([pricePre((input) => void inputs.push(input))]);
    const offer = fakeOffer();
    const { query } = await upsellOnB(h, [offer]);
    expect(inputs).toHaveLength(1);
    const [input] = inputs as [PricePreActionInput];
    expect(input.source).toEqual({ supplier: B, supplyId: null });
    expect(input.call).toMatchObject({ operation: "flights.upsell" });
    expect(input.query).toEqual({
      offers: query.offers.map(({ payload: _payload, ...rest }) => rest),
      body: { payments: [{ brand: "VISA", bin: "411111" }] },
      include: [],
      forceClass: false,
    });
    expect(JSON.stringify(input)).not.toContain("payload");
    expect(Object.isFrozen(input.query)).toBe(true);
  });

  it("may be refused at pre-action: refused with the hook's error, and nothing is sent", async () => {
    const refusal = new AppError("OFFER_COMBINATION_INVALID", { message: "not for upsell" });
    const h = harness([pricePre(() => ({ refuse: refusal }))]);
    const { answer } = await upsellOnB(h);
    expect(answer).toEqual({ outcome: "refused", error: refusal, call: null });
    expect(h.b.callsOf("upsell.send")).toEqual([]);
  });

  it("runs the post-action hooks of Price once on the answer's offers: a price it adjusts is kept, with the payload and rank", async () => {
    const inputs: PricePostActionInput[] = [];
    const first = fakeOffer();
    const second = fakeOffer();
    const h = harness([
      pricePost((input) => {
        inputs.push(input);
        return { offers: [input.offers[0], repriced(input.offers[1] as NeutralOffer, "450.00")] } as never;
      }),
    ]);
    h.b.scriptUpsell({ outcome: "priced", offers: [first, second], warnings: ["w"] });
    const { answer } = await upsellOnB(h, [fakeOffer()]);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.offers).toEqual([first, second]);
    expect(inputs[0]?.call).toMatchObject({ operation: "flights.upsell" });
    expect(answer.outcome).toBe("priced");
    if (answer.outcome !== "priced") {
      return;
    }
    expect(answer.offers[0]).toEqual({ payload: h.b.payloadOf(first), offer: first, position: 0 });
    expect(answer.offers[1]).toEqual({
      payload: h.b.payloadOf(second),
      offer: repriced(second, "450.00"),
      position: 1,
    });
    expect((answer as { warnings?: unknown }).warnings).toEqual(["w"]);
  });

  it("may be refused at post-action: refused with the hook's error and the call record", async () => {
    const refusal = new AppError("SOLD_OUT");
    const h = harness([pricePost(() => ({ refuse: refusal }))]);
    h.b.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
    const { answer } = await upsellOnB(h);
    expect(answer).toMatchObject({ outcome: "refused", error: refusal, call: { supplierRequestId: null } });
  });

  it("cannot change a flight at post-action: outside its row, the upsell fails closed", async () => {
    const h = harness([
      pricePost((input) => ({
        offers: input.offers.map((offer) => ({ ...offer, validatingAirlineCodes: ["XX"] })),
      })),
    ]);
    h.b.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
    const { answer } = await upsellOnB(h);
    expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "price", hook: "post-action", failure: "outside_row" }),
      HOOK_FAILED_EVENT,
    );
  });

  it.each(["pre-action", "post-action"] as const)(
    "hook-failure-fails-closed, %s: a hook that throws answers unavailable as Price, and no offer is answered",
    async (hook) => {
      const h = harness([failing(hook, "price")]);
      h.b.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
      const { answer } = await upsellOnB(h);
      expect(answer).toMatchObject({ outcome: "unavailable", error: { code: "SERVICE_UNAVAILABLE" } });
      expect(answer).not.toHaveProperty("offers");
      expect(answer.outcome === "unavailable" && answer.call === null).toBe(hook === "pre-action");
      expect(h.b.callsOf("upsell.send")).toHaveLength(hook === "pre-action" ? 0 : 1);
      expectOneEvent(h.logger, hookFailed(hook, "price", B, true, "flights.upsell"));
    },
  );

  it("runs the post-action hooks on a priced answer without offers too, and on no other outcome", async () => {
    const seen = vi.fn();
    const h = harness([pricePost(seen)]);
    h.b.scriptUpsell({ outcome: "priced" }, { outcome: "sold_out" });
    expect((await upsellOnB(h)).answer).toMatchObject({ outcome: "priced", offers: [] });
    expect(seen).toHaveBeenCalledOnce();
    expect((await upsellOnB(h)).answer).toMatchObject({ outcome: "sold_out", error: { code: "SOLD_OUT" } });
    expect(seen).toHaveBeenCalledOnce();
  });

  it("refuses a call that answers an outcome outside Price's set", async () => {
    const h = harness();
    vi.spyOn(h.b.upsell, "send").mockResolvedValueOnce({ outcome: "created" } as never);
    await expect(upsellOnB(h)).rejects.toThrow("answered no price outcome");
  });
});

describe("Create order through the engine [OBE-128]", () => {
  const orderContext = () => ({
    ...fakeCallContext({ operation: "checkout.complete" }),
    bookingId: "bkg_engine",
  });
  /** A Create order query of one fake offer and one traveller, new each time. */
  const orderQuery = (adapter: FakeAdapter): CreateOrderQuery => {
    const offer = fakeOffer();
    return {
      offers: [{ supplierOfferRef: offer.supplierOfferRef, payload: adapter.payloadOf(offer) }],
      travelers: [
        {
          travelerId: "1",
          firstName: "ANNA",
          middleName: null,
          lastName: TRAVELLER,
          secondLastName: null,
          dateOfBirth: "1988-04-12",
          gender: "FEMALE",
          contact: null,
          documents: [],
          discounts: [],
          loyaltyPrograms: null,
          emergencyContact: null,
        },
      ],
      contacts: [],
      remarks: [{ text: SECRET, travelerIds: ["1"] }],
      reference: "VXK7M2Q9",
      queue: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      issue: true,
    };
  };

  it("goes to the row's source only and answers each of the four outcomes of the adapter as it came", async () => {
    const error = new AppError("SOLD_OUT");
    for (const step of [
      { outcome: "created" as const },
      { outcome: "rejected" as const, error },
      { outcome: "not_sent" as const },
      { outcome: "unknown" as const },
      { outcome: "unknown" as const, unreadable: true },
    ]) {
      const h = harness();
      h.b.scriptCreateOrder(step);
      const context = orderContext();
      const query = orderQuery(h.b);
      const answer = await h.engine.createOrder(context, { supplier: B, supplyId: "sup_b" }, query);
      expect(answer.outcome).toBe(step.outcome);
      if (step.outcome === "rejected") {
        expect(answer).toEqual({ outcome: "rejected", error, call: null });
      }
      if ("unreadable" in step) {
        expect(answer).toMatchObject({ outcome: "unknown", unreadable: true });
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("createOrder.create")).toEqual([
        { action: "createOrder.create", context, query, outcome: step.outcome, aborted: false },
      ]);
      expect(h.b.callsOf("createOrder.send")).toEqual([]);
    }
  });

  it("asks the row's source where it places the order, with no hook, and sends nothing", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    const context = fakeCallContext({ operation: "checkout.complete" });
    expect(await h.engine.orderPlacement(context, { supplier: B })).toEqual({
      connectionId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
    });
    expect(seen).not.toHaveBeenCalled();
    expect(h.a.calls).toEqual([]);
    expect(h.b.calls).toEqual([{ action: "createOrder.placement", context, aborted: false }]);
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.createOrder(orderContext(), { supplier }, orderQuery(h.b)),
      ).rejects.toBeInstanceOf(UnknownSourceError);
      await expect(h.engine.orderPlacement(orderContext(), { supplier })).rejects.toBeInstanceOf(
        UnknownSourceError,
      );
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an adapter without the call and a card for an adapter without the extension, and reads an answer outside the row's set as unknown", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.createOrder(orderContext(), { supplier: A }, orderQuery(h.a))).rejects.toThrow(
      "has no create order call",
    );
    await expect(engine.orderPlacement(orderContext(), { supplier: A })).rejects.toThrow(
      "has no create order call",
    );
    // The fake has no airline-card extension: the card is refused before any hook or call.
    await expect(
      h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b), { brand: "VISA" }),
    ).rejects.toThrow("takes no airline card");
    expect(seen).not.toHaveBeenCalled();
    expect(h.b.calls).toEqual([]);
    vi.spyOn(h.b.createOrder, "send").mockResolvedValueOnce({ outcome: "cancelled" } as never);
    await expect(h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b))).resolves.toEqual({
      outcome: "unknown",
      error: expect.objectContaining({ code: "SUPPLIER_ERROR" }),
      call: null,
    });
  });

  /** The one event of a Create order read as `unknown`: the supplier, the failure and the error's name only. */
  function expectUnknownEvent(
    logger: ReturnType<typeof harness>["logger"],
    failure: "threw" | "outside_row",
    errorName: string | null,
  ): void {
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { source: B, failure, errorName },
      CREATE_ORDER_UNKNOWN_EVENT,
    );
    for (const other of [logger.warn, logger.info, logger.debug]) {
      expect(other).not.toHaveBeenCalled();
    }
    const written = JSON.stringify(logger.error.mock.calls);
    for (const word of [SECRET, TRAVELLER, "bkg_engine", "payload", "VXK7M2Q9", "4111"]) {
      expect(written).not.toContain(word);
    }
  }

  it("reads a throw of send after the pre-action point as unknown: a plain Error [OBE-218 AC1]", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    const send = vi.spyOn(h.b.createOrder, "send").mockRejectedValueOnce(new Error(`${SECRET} 4111`));
    const answer = await h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b));
    expect(answer).toEqual({
      outcome: "unknown",
      error: expect.objectContaining({ code: "SUPPLIER_ERROR" }),
      call: null,
    });
    expect(answer.outcome === "unknown" && answer.error.cause).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(seen).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expectUnknownEvent(h.logger, "threw", "Error");
  });

  it("reads a throw of send after the pre-action point as unknown: an AppError [OBE-218 AC1]", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    const thrown = new AppError("SUPPLIER_TIMEOUT", { message: SECRET });
    vi.spyOn(h.b.createOrder, "send").mockRejectedValueOnce(thrown);
    const answer = await h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b));
    expect(answer).toEqual({
      outcome: "unknown",
      error: expect.objectContaining({ code: "SUPPLIER_ERROR" }),
      call: null,
    });
    expect(answer.outcome === "unknown" && answer.error).not.toBe(thrown);
    expect(seen).toHaveBeenCalledOnce();
    expectUnknownEvent(h.logger, "threw", "AppError");
  });

  it("reads a throw of sendWithAirlineCard after the pre-action point as unknown, and logs no card [OBE-218 AC1]", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    const withCard = vi.fn((..._args: unknown[]) => Promise.reject(new Error("card 4111111111111111")));
    Object.assign(h.b.createOrder, { sendWithAirlineCard: withCard });
    const card = Object.freeze({ brand: "VISA", number: "4111111111111111" });
    const answer = await h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b), card);
    expect(answer).toEqual({
      outcome: "unknown",
      error: expect.objectContaining({ code: "SUPPLIER_ERROR" }),
      call: null,
    });
    expect(JSON.stringify(answer)).not.toContain("4111");
    expect(seen).toHaveBeenCalledOnce();
    expect(withCard).toHaveBeenCalledOnce();
    expect(h.b.callsOf("createOrder.create")).toEqual([]);
    expectUnknownEvent(h.logger, "threw", "Error");
  });

  it("logs an answer outside the row's set by its failure only, with no name and nothing of the answer [OBE-218 AC1]", async () => {
    const seen = vi.fn();
    const h = harness([{ name: "seen", hook: "pre-action", action: "createOrder", run: seen }]);
    vi.spyOn(h.b.createOrder, "send").mockResolvedValueOnce({ outcome: "cancelled", order: SECRET } as never);
    expect(await h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b))).toMatchObject({
      outcome: "unknown",
      call: null,
    });
    expect(seen).toHaveBeenCalledOnce();
    expectUnknownEvent(h.logger, "outside_row", null);
  });

  it("hands the card to the adapter's extension alone, and runs the pre-action point before it", async () => {
    const h = harness();
    const order = await h.b.createOrder.send(orderContext(), orderQuery(h.b));
    h.b.calls.length = 0;
    const withCard = vi.fn((..._args: unknown[]) => Promise.resolve(order));
    Object.assign(h.b.createOrder, { sendWithAirlineCard: withCard });
    const card = Object.freeze({ brand: "VISA" });
    const context = orderContext();
    const query = orderQuery(h.b);

    expect(await h.engine.createOrder(context, { supplier: B }, query, card)).toBe(order);
    expect(withCard).toHaveBeenCalledExactlyOnceWith(context, query, card);
    expect(h.b.callsOf("createOrder.create")).toEqual([]);

    const refusal = new AppError("FORBIDDEN");
    const refused = harness([
      { name: "no", hook: "pre-action", action: "createOrder", run: () => ({ refuse: refusal }) },
    ]);
    const refusedCard = vi.fn();
    Object.assign(refused.b.createOrder, { sendWithAirlineCard: refusedCard });
    expect(
      await refused.engine.createOrder(orderContext(), { supplier: B }, orderQuery(refused.b), card),
    ).toEqual({
      outcome: "not_sent",
      error: refusal,
      call: null,
    });
    expect(refusedCard).not.toHaveBeenCalled();
  });

  it("may be refused at pre-action: not_sent with the hook's error, and nothing is sent", async () => {
    const refusal = new AppError("SUPPLIER_NOT_CONFIGURED", { message: "not this source" });
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "no",
        hook: "pre-action",
        action: "createOrder",
        run: (input) => {
          inputs.push(input);
          return { refuse: refusal };
        },
      },
    ]);
    const query = orderQuery(h.b);
    const answer = await h.engine.createOrder(orderContext(), { supplier: B, supplyId: "sup_b" }, query);
    expect(answer).toEqual({ outcome: "not_sent", error: refusal, call: null });
    expect(h.b.calls).toEqual([]);
    // The hook sees ids, the reference and the flag: no payload, no personal data.
    expect(inputs).toHaveLength(1);
    const [input] = inputs as Array<Record<string, unknown>>;
    expect(input).toMatchObject({
      action: "createOrder",
      source: { supplier: B, supplyId: "sup_b" },
      call: { operation: "checkout.complete" },
      request: {
        offers: [{ supplierOfferRef: query.offers[0]?.supplierOfferRef }],
        travelerIds: ["1"],
        reference: "VXK7M2Q9",
        issue: true,
      },
    });
    expect(Object.keys((input as { request: object }).request).sort()).toEqual([
      "issue",
      "offers",
      "reference",
      "travelerIds",
    ]);
    const seen = JSON.stringify(input);
    for (const word of [TRAVELLER, SECRET, "payload", "bkg_engine"]) {
      expect(seen).not.toContain(word);
    }
  });

  it("fails closed when its pre-action hook fails: not_sent with 503, one event, and nothing is sent (hook-failure-fails-closed)", async () => {
    const h = harness([failing("pre-action", "createOrder")]);
    const answer = await h.engine.createOrder(orderContext(), { supplier: B }, orderQuery(h.b));
    expect(answer).toMatchObject({ outcome: "not_sent", error: { code: "SERVICE_UNAVAILABLE" }, call: null });
    expect(h.b.calls).toEqual([]);
    expectOneEvent(h.logger, hookFailed("pre-action", "createOrder", B, true, "checkout.complete"));
  });
});

describe("Find order through the engine [OBE-135]", () => {
  const QUERY_FIND = Object.freeze({
    reference: "VXK7M2Q9",
    queuingOfficeId: null,
    where: Object.freeze({ kind: "record_locator" as const, recordLocator: "ABC123" }),
  });
  const findContext = () => ({ ...fakeCallContext({ operation: "booking.reconcile" }), bookingId: "bkg_1" });

  it("goes to the row's source only and answers each outcome of the adapter as it came", async () => {
    for (const step of [
      { outcome: "found" as const, queueEntries: 3 },
      { outcome: "absent" as const, reason: "other_office" as const },
      { outcome: "incomplete" as const, gap: "read_cap" as const, transient: true },
    ]) {
      const h = harness();
      h.b.scriptFindOrder(step);
      const context = findContext();
      const answer = await h.engine.findOrder(context, { supplier: B }, QUERY_FIND);
      expect(answer.outcome).toBe(step.outcome);
      if (answer.outcome === "found") {
        expect(answer.order.supplierOrderRef).toBe("fake-order-of-VXK7M2Q9");
        expect(answer.queueEntries).toBe(3);
      } else if (answer.outcome === "absent") {
        expect(answer.reason).toBe("other_office");
      } else {
        expect([answer.gap, answer.transient]).toEqual(["read_cap", true]);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("findOrder.find")).toEqual([
        { action: "findOrder.find", context, query: QUERY_FIND, outcome: step.outcome, aborted: false },
      ]);
    }
  });

  it("refuses a row without a known source before any call (unknown-source-refused)", async () => {
    const h = harness();
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(h.engine.findOrder(findContext(), { supplier }, QUERY_FIND)).rejects.toBeInstanceOf(
        UnknownSourceError,
      );
    }
    expect([...h.a.calls, ...h.b.calls]).toEqual([]);
  });

  it("never calls a source that declares no Find order, an adapter without the call, nor passes another outcome", async () => {
    const none = harness();
    none.b.scriptCapabilities({ findOrder: "none" });
    await expect(none.engine.findOrder(findContext(), { supplier: B }, QUERY_FIND)).rejects.toThrow(
      "declares no find order",
    );
    expect(none.b.calls).toEqual([]);

    const without = harness();
    (without.b as { findOrder?: unknown }).findOrder = undefined;
    await expect(without.engine.findOrder(findContext(), { supplier: B }, QUERY_FIND)).rejects.toThrow(
      "has no find order call",
    );

    const other = harness();
    vi.spyOn(other.b.findOrder, "find").mockResolvedValueOnce({ outcome: "order" } as never);
    await expect(other.engine.findOrder(findContext(), { supplier: B }, QUERY_FIND)).rejects.toThrow(
      "answered no findOrder outcome",
    );
  });

  it("runs no hook: Find order has no hook point", async () => {
    expect(HOOKS.map((hook) => ACTION_POLICIES.findOrder.hooks[hook])).toEqual(["none", "none", "none"]);
    const h = harness();
    await h.engine.findOrder(findContext(), { supplier: B }, QUERY_FIND);
    expect(h.logger.error).not.toHaveBeenCalled();
    expect(h.b.callsOf("findOrder.find")).toHaveLength(1);
  });
});

describe("extras through the engine [OBE-130]", () => {
  const extrasContext = () => fakeCallContext({ operation: "checkout.setAncillaries" });
  const NONE = Object.freeze({ bags: false, seats: false, afterBooking: true });

  /** The price with selections of one offer of `adapter` with one checked bag. */
  function extrasQuery(adapter: FakeAdapter, offer = fakeOffer()): ExtrasPriceQuery {
    return {
      offers: priceQuery(adapter, [offer]).offers,
      extras: [
        {
          index: 0,
          type: "CHECKED_BAGS",
          supplierOfferRef: offer.supplierOfferRef,
          travelerId: "1",
          segmentIds: ["1"],
          quantity: 1,
          weight: 23,
          weightUnit: "KG",
          serviceName: null,
          seatNumber: null,
        },
      ],
      travelers: [],
      fareRules: false,
      forceClass: false,
    };
  }

  it("routes the catalogue and the price with selections to the row's source only [OBE-130 AC1]", async () => {
    const h = harness();
    const offer = fakeOffer();
    const catalogue = await h.engine.extrasCatalogue(
      extrasContext(),
      { supplier: B },
      { offers: priceQuery(h.b, [offer]).offers, forceClass: false },
    );
    expect(catalogue.outcome).toBe("priced");
    const priced = await h.engine.priceWithExtras(extrasContext(), { supplier: B }, extrasQuery(h.b, offer));
    expect(priced).toMatchObject({ outcome: "priced", storedRequest: { query: extrasQuery(h.b, offer) } });
    expect(h.a.calls).toEqual([]);
    expect(h.b.calls.map(({ action }) => action)).toEqual(["extras.catalogue", "extras.price"]);
    expect(h.b.callsOf("extras.price")[0]?.context.operation).toBe("checkout.setAncillaries");
  });

  it("passes each outcome of the price with selections on, with its public error and pricingError [OBE-130]", async () => {
    const h = harness();
    const refusal = new AppError("ANCILLARY_NOT_AVAILABLE", { details: { selectionIndex: 0 } });
    const client = new AppError("SUPPLIER_REJECTED");
    h.b.scriptExtrasPrice(
      { outcome: "sold_out" },
      { outcome: "refused", error: refusal, pricingError: client },
      { outcome: "unavailable" },
    );
    const outcomes = [];
    for (let i = 0; i < 3; i += 1) {
      outcomes.push(await h.engine.priceWithExtras(extrasContext(), { supplier: B }, extrasQuery(h.b)));
    }
    expect(outcomes.map((answer) => answer.outcome)).toEqual(["sold_out", "refused", "unavailable"]);
    expect(outcomes[1]).toMatchObject({ error: refusal, pricingError: client });
    expect(outcomes[0]).toMatchObject({ error: { code: "SOLD_OUT" }, pricingError: { code: "SOLD_OUT" } });
    h.b.scriptExtrasCatalogue({ outcome: "sold_out" });
    const catalogue = await h.engine.extrasCatalogue(
      extrasContext(),
      { supplier: B },
      { offers: priceQuery(h.b, [fakeOffer()]).offers, forceClass: false },
    );
    expect(catalogue).toMatchObject({ outcome: "sold_out", error: { code: "SOLD_OUT" } });
  });

  it("refuses a source whose declaration sells no extras, or one without the call, before any hook or call [OBE-130 AC1]", async () => {
    const seen = vi.fn();
    const h = harness([pricePre(seen)]);
    h.b.scriptCapabilities({ extras: NONE });
    await expect(
      h.engine.priceWithExtras(extrasContext(), { supplier: B }, extrasQuery(h.b)),
    ).rejects.toThrow("declares no extras");
    await expect(
      h.engine.extrasCatalogue(extrasContext(), { supplier: B }, { offers: [], forceClass: false }),
    ).rejects.toThrow("declares no extras");
    expect(seen).not.toHaveBeenCalled();
    expect(h.b.calls).toEqual([]);
    // Seats alone are extras too.
    h.b.scriptCapabilities({ extras: { ...NONE, seats: true } });
    expect((await h.engine.priceWithExtras(extrasContext(), { supplier: B }, extrasQuery(h.b))).outcome).toBe(
      "priced",
    );
    expect(h.b.calls.map(({ action }) => action)).toEqual(["extras.price"]);
    const bare = { supplier: A, capabilities: h.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.reject(new Error("no search")), adapter: () => bare as never },
      [],
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.priceWithExtras(extrasContext(), { supplier: A }, extrasQuery(h.a))).rejects.toThrow(
      "has no extras call",
    );
    for (const supplier of [null, "", "amadeus"]) {
      await expect(engine.priceWithExtras(extrasContext(), { supplier }, extrasQuery(h.a))).rejects.toThrow();
    }
    await expect(
      h.engine.priceWithExtras(extrasContext(), { supplier: null }, extrasQuery(h.a)),
    ).rejects.toThrow(UnknownSourceError);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(h.a.calls).toEqual([]);
  });

  it("lets a pre-action handler of Price refuse the price with selections before any call [OBE-130]", async () => {
    const refusal = new AppError("FEATURE_DISABLED", { message: "No extras on this route." });
    const views: PricePreActionInput[] = [];
    const h = harness([
      pricePre((input) => {
        views.push(input);
        return { refuse: refusal };
      }),
    ]);
    const answer = await h.engine.priceWithExtras(extrasContext(), { supplier: B }, extrasQuery(h.b));
    expect(answer).toEqual({ outcome: "refused", error: refusal, pricingError: refusal, call: null });
    expect(h.b.calls).toEqual([]);
    // The handler saw the offers without their payloads, the travellers and fareRules.
    expect(views[0]?.query.offers[0]).not.toHaveProperty("payload");
    expect(views[0]?.query.body).toEqual({ travelers: [], fareRules: false });
  });

  it("runs the catalogue behind the hook points of Price: a pre-action refusal before any call, a post-action handler on its offers [OBE-130]", async () => {
    const refusal = new AppError("FEATURE_DISABLED", { message: "No extras on this route." });
    const views: PricePreActionInput[] = [];
    const refused = harness([
      pricePre((input) => {
        views.push(input);
        return { refuse: refusal };
      }),
    ]);
    const offer = fakeOffer();
    const answer = await refused.engine.extrasCatalogue(
      extrasContext(),
      { supplier: B },
      { offers: priceQuery(refused.b, [offer]).offers, forceClass: true },
    );
    expect(answer).toEqual({ outcome: "refused", error: refusal, call: null });
    expect(refused.b.calls).toEqual([]);
    // The handler saw the priced offer's offers without their payloads, as a pricing request with nothing included.
    expect(views[0]?.query.offers[0]).not.toHaveProperty("payload");
    expect(views[0]?.query).toMatchObject({ include: [], body: {}, forceClass: true });

    const seen = vi.fn();
    const adjusted = harness([
      pricePost(({ offers }) => {
        seen(offers.length);
        return { offers: offers.map((entry) => repriced(entry as NeutralOffer, "425.50")) };
      }),
    ]);
    const priced = await adjusted.engine.extrasCatalogue(
      extrasContext(),
      { supplier: B },
      { offers: priceQuery(adjusted.b, [offer]).offers, forceClass: false },
    );
    if (priced.outcome !== "priced") {
      throw new Error("expected priced");
    }
    expect(seen).toHaveBeenCalledWith(1);
    expect(priced.pricedOffer.offers.map(({ parsed }) => parsed.price.total)).toEqual(["425.50"]);
    expect(adjusted.b.callsOf("extras.catalogue")).toHaveLength(1);
  });
});

describe("the card-fee quote through the engine [OBE-131]", () => {
  /** A card-fee query for one fake offer as `adapter` stored it. */
  function cardFeeQuery(adapter: FakeAdapter): CardFeeQuery {
    const offer = fakeOffer();
    return Object.freeze({
      offers: [
        { supplierOfferRef: offer.supplierOfferRef, payload: adapter.payloadOf(offer), grandTotal: "400.00" },
      ],
      card: { brand: "VISA", bin: "424242" },
      currency: "EUR",
      minorUnits: 2,
      forceClass: false,
    });
  }
  const quoteContext = () => fakeCallContext({ operation: "checkout.updatePayment" });

  it("goes to the row's source only and answers each outcome of Price's set as the adapter answered it", async () => {
    for (const step of [
      { outcome: "priced" as const, fee: "1.20" },
      { outcome: "sold_out" as const, error: new AppError("SOLD_OUT") },
      { outcome: "refused" as const, error: new AppError("PRICE_CHANGED") },
      { outcome: "unavailable" as const, error: new AppError("SUPPLIER_ERROR") },
    ]) {
      const h = harness();
      h.b.scriptCardFeeQuote(step);
      const context = quoteContext();
      const query = cardFeeQuery(h.b);
      const answer = await h.engine.quoteCardFee(context, { supplier: B }, query);
      expect(answer.outcome).toBe(step.outcome);
      if (answer.outcome === "priced") {
        expect(answer.fee).toBe("1.20");
      } else {
        expect(answer.error).toBe("error" in step ? step.error : undefined);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("cardFeeQuote.send")).toEqual([
        { action: "cardFeeQuote.send", context, query, outcome: step.outcome, aborted: false },
      ]);
    }
  });

  it("refuses a row without a known source before any call (unknown-source-refused)", async () => {
    const h = harness();
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.quoteCardFee(quoteContext(), { supplier }, cardFeeQuery(h.b)),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("never calls a source that declares no card-fee quote, an adapter without the call, nor passes another outcome", async () => {
    const none = harness();
    none.b.scriptCapabilities({ cardFeeQuote: false });
    await expect(
      none.engine.quoteCardFee(quoteContext(), { supplier: B }, cardFeeQuery(none.b)),
    ).rejects.toThrow("declares no card-fee quote");
    expect(none.b.calls).toEqual([]);

    const without = harness();
    (without.b as { cardFeeQuote?: unknown }).cardFeeQuote = undefined;
    await expect(
      without.engine.quoteCardFee(quoteContext(), { supplier: B }, cardFeeQuery(without.b)),
    ).rejects.toThrow("has no card-fee quote call");

    const other = harness();
    vi.spyOn(other.b.cardFeeQuote, "send").mockResolvedValueOnce({ outcome: "order" } as never);
    await expect(
      other.engine.quoteCardFee(quoteContext(), { supplier: B }, cardFeeQuery(other.b)),
    ).rejects.toThrow("answered no price outcome");
  });

  it("runs no hook, not even the hooks bound to Price", async () => {
    const seen = vi.fn();
    const h = harness([
      pricePre((input) => {
        seen(input);
        return { refuse: new AppError("FORBIDDEN") };
      }),
      failing("post-action", "price"),
    ]);
    h.b.scriptCardFeeQuote({ outcome: "priced", fee: "2.50" });

    const answer = await h.engine.quoteCardFee(quoteContext(), { supplier: B }, cardFeeQuery(h.b));

    expect(answer).toMatchObject({ outcome: "priced", fee: "2.50" });
    expect(seen).not.toHaveBeenCalled();
    expect(h.logger.error).not.toHaveBeenCalled();
    expect(h.b.callsOf("cardFeeQuote.send")).toHaveLength(1);
  });
});

// ---- Service request (OBE-139) ---------------------------------------------------------------------------------------

describe("Service request through the engine [OBE-139]", () => {
  const ORDER = Object.freeze({
    supplierOrderRef: "fake-order-9",
    ownerOfficeId: "NCE1A0955",
    queuingOfficeId: null,
  });
  const ask = (
    step: ServiceRequestQuery["step"],
    kind: ServiceRequestQuery["kind"] = "refund",
  ): ServiceRequestQuery => Object.freeze({ ...ORDER, kind, step });
  const serviceContext = () => ({
    ...fakeCallContext({ operation: "support.serviceRequest" }),
    bookingId: "bkg_1",
  });

  it("goes to the row's source only and answers each of the four outcomes of the adapter as it came", async () => {
    const amount = { amount: "120.50", currency: "EUR" };
    const error = new AppError("SUPPLIER_REJECTED");
    const cases = [
      { query: ask("quote", "refund"), step: { outcome: "quoted" as const, amount } },
      { query: ask("submit", "refund"), step: { outcome: "submitted" as const } },
      { query: ask("submit", "void"), step: { outcome: "completed" as const } },
      { query: ask("quote", "change"), step: { outcome: "refused" as const, error, sent: false } },
      { query: ask("submit", "change"), step: { outcome: "refused" as const, error } },
    ];
    for (const { query, step } of cases) {
      const h = harness();
      h.b.scriptServiceRequest(step);
      const context = serviceContext();
      const answer = await h.engine.serviceRequest(context, { supplier: B }, query);
      expect(answer.outcome).toBe(step.outcome);
      if (answer.outcome === "quoted") {
        expect(answer.amount).toEqual(amount);
      }
      if (answer.outcome === "refused") {
        expect(answer.error).toBe(error);
        expect(answer.call).toEqual("sent" in step ? null : { supplierRequestId: null, durationMs: 0 });
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.calls).toEqual([
        { action: "serviceRequest.ask", context, query, outcome: step.outcome, aborted: false },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "serviceRequest", run: seen },
      { name: "seen", hook: "post-action", action: "serviceRequest", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.serviceRequest(serviceContext(), { supplier }, ask("submit")),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("never calls an adapter that does not declare the kind, nor one without the call: the missing-operation answer", async () => {
    const seen = vi.fn();
    const bindings: HookBinding[] = [
      { name: "seen", hook: "pre-action", action: "serviceRequest", run: seen },
      { name: "seen", hook: "post-action", action: "serviceRequest", run: seen },
    ];
    // A kind declared `none` is refused before any hook and any call; `request` and `api` are served.
    const none = harness(bindings);
    none.b.scriptCapabilities({
      servicing: { cancel: "api", void: "none", refund: "request", change: "api" },
    });
    for (const step of ["quote", "submit"] as const) {
      await expect(
        none.engine.serviceRequest(serviceContext(), { supplier: B }, ask(step, "void")),
      ).rejects.toThrow('The adapter of "fake-b" declares no void request');
    }
    // `cancel` is Cancel or release, never a service request, whatever the declaration says of it.
    await expect(
      none.engine.serviceRequest(
        serviceContext(),
        { supplier: B },
        { ...ask("submit"), kind: "cancel" as never },
      ),
    ).rejects.toThrow("declares no cancel request");
    expect(seen).not.toHaveBeenCalled();
    expect(none.b.calls).toEqual([]);
    expect(
      (await none.engine.serviceRequest(serviceContext(), { supplier: B }, ask("submit", "refund"))).outcome,
    ).toBe("completed");
    expect(
      (await none.engine.serviceRequest(serviceContext(), { supplier: B }, ask("quote", "change"))).outcome,
    ).toBe("quoted");
    expect(none.b.callsOf("serviceRequest.ask")).toHaveLength(2);

    // An adapter without the call is never called, whatever it declares: the Amadeus adapter's case (step 4).
    const without = harness(bindings);
    seen.mockClear();
    (without.b as { serviceRequest?: unknown }).serviceRequest = undefined;
    await expect(
      without.engine.serviceRequest(serviceContext(), { supplier: B }, ask("quote")),
    ).rejects.toThrow('The adapter of "fake-b" has no service request call');
    const bare = { supplier: A, capabilities: without.a.capabilities };
    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => bare },
      bindings,
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
    await expect(engine.serviceRequest(serviceContext(), { supplier: A }, ask("submit"))).rejects.toThrow(
      "has no service request call",
    );
    expect(seen).not.toHaveBeenCalled();
    expect(without.b.calls).toEqual([]);
  });

  it("refuses a step other than quote and submit before any hook and any call: it never reaches the source", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "serviceRequest", run: seen },
      { name: "seen", hook: "post-action", action: "serviceRequest", run: seen },
    ]);
    for (const step of ["request", "", "toString", undefined, null]) {
      await expect(
        h.engine.serviceRequest(serviceContext(), { supplier: B }, { ...ask("quote"), step: step as never }),
      ).rejects.toThrow(`A service request has no step ${String(step)}`);
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses an answer outside the row's set, and one its step may not give: a quote never submits", async () => {
    const outside = harness();
    vi.spyOn(outside.b.serviceRequest, "ask").mockResolvedValueOnce({ outcome: "cancelled" } as never);
    await expect(
      outside.engine.serviceRequest(serviceContext(), { supplier: B }, ask("submit")),
    ).rejects.toThrow("answered no submit outcome");
    for (const outcome of ["submitted", "completed"] as const) {
      const h = harness();
      h.b.scriptServiceRequest({ outcome });
      await expect(h.engine.serviceRequest(serviceContext(), { supplier: B }, ask("quote"))).rejects.toThrow(
        'The service request call of "fake-b" answered no quote outcome',
      );
    }
    const quotedOnSubmit = harness();
    quotedOnSubmit.b.scriptServiceRequest({ outcome: "quoted" });
    await expect(
      quotedOnSubmit.engine.serviceRequest(serviceContext(), { supplier: B }, ask("submit")),
    ).rejects.toThrow("answered no submit outcome");
  });

  it("lets its hooks observe the query and the outcome, read-only, and applies nothing they return", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "serviceRequest",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "serviceRequest",
        run: (input) => {
          inputs.push(input);
          return { outcome: "refused", amount: { amount: "1.00", currency: "EUR" } } as never;
        },
      },
    ]);
    h.b.scriptServiceRequest({ outcome: "quoted", amount: { amount: "120.50", currency: "EUR" } });
    // A writable query: the hooks get a frozen copy of it, never the query itself.
    const query: ServiceRequestQuery = { ...ask("quote") };
    const answer = await h.engine.serviceRequest(serviceContext(), { supplier: B, supplyId: "sup_b" }, query);
    expect(answer).toEqual({
      outcome: "quoted",
      amount: { amount: "120.50", currency: "EUR" },
      call: { supplierRequestId: null, durationMs: 0 },
    });
    expect(h.b.callsOf("serviceRequest.ask")).toHaveLength(1);
    const call = {
      tenantId: "ten_fake",
      environment: "test",
      operation: "support.serviceRequest",
      requestId: "req_fake",
    };
    expect(inputs).toEqual([
      { call, action: "serviceRequest", source: { supplier: B, supplyId: "sup_b" }, request: query },
      {
        call,
        action: "serviceRequest",
        source: { supplier: B, supplyId: "sup_b" },
        request: query,
        outcome: "quoted",
      },
    ]);
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    for (const input of inputs as Array<{ request: unknown }>) {
      expect(input.request).not.toBe(query);
      expect(Object.isFrozen(input.request)).toBe(true);
    }
    expect(Object.isFrozen(query)).toBe(false);
    expect(h.b.callsOf("serviceRequest.ask")[0]?.query).toBe(query);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing): one supply.hook_failed event, no payload", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const after = vi.fn();
      const h = harness([
        failing(hook, "serviceRequest"),
        { name: "after", hook, action: "serviceRequest", run: after },
      ]);
      h.b.scriptServiceRequest({ outcome: "submitted" });
      const answer = await h.engine.serviceRequest(serviceContext(), { supplier: B }, ask("submit"));
      expect(answer.outcome, hook).toBe("submitted");
      expect(h.b.callsOf("serviceRequest.ask")).toHaveLength(1);
      expect(after).toHaveBeenCalledOnce();
      expectOneEvent(h.logger, hookFailed(hook, "serviceRequest", B, false, "support.serviceRequest"));
    }
  });
});

// ---- Notification (OBE-139) ------------------------------------------------------------------------------------------

describe("notification-triggers-read-only [OBE-139]", () => {
  /** The order of the booking a notification names, as the booking sync would read it. */
  const READ_QUERY: ReadOrderQuery = Object.freeze({
    supplierOrderRef: "fake-order-9",
    ownerOfficeId: null,
    queuingOfficeId: null,
    include: [],
    fareRules: [],
  });
  const CLAIMS = Object.freeze({
    status: "TICKETED",
    ticketNumber: "1259876543210",
    amount: AMOUNT,
    currency: "EUR",
    paid: true,
  });
  const notificationContext = () => ({ operation: "supply.notification", requestId: "req_notification" });

  type Booking = NotifiedBooking & { readonly query: ReadOrderQuery };

  /**
   * The caller's side: its look-up of a booking by our reference, its one reaction (Read order of the booking, through
   * the engine), and every write a caller could make, each a spy that the engine must never call.
   */
  function caller(h: ReturnType<typeof harness>, bookings: Readonly<Record<string, Booking>>) {
    const writes = {
      updateBooking: vi.fn(),
      recordPayment: vi.fn(),
      issueTickets: vi.fn(),
      storeMessage: vi.fn(),
    };
    const find = vi.fn((trigger: NotificationTrigger) => Promise.resolve(bookings[trigger.reference]));
    const readOrder = vi.fn(async (booking: Booking) => {
      await h.engine.readOrder(
        {
          ...fakeCallContext({ operation: "supply.notification" }),
          bookingId: booking.bookingId,
          priority: "background",
        },
        booking.row,
        booking.query,
      );
    });
    return { find, readOrder, writes, port: { find, readOrder, ...writes } };
  }

  const booking = (supplier = B): Booking =>
    Object.freeze({
      bookingId: "bkg_1",
      row: Object.freeze({ supplier, supplyId: "sup_b" }),
      query: READ_QUERY,
    });

  it("a message that claims a ticket, an amount and a payment leads to one Read order of its booking, and no other write", async () => {
    const h = harness();
    const known = booking();
    const side = caller(h, { VXK7M2Q9: known });
    const message = h.b.notificationOf("VXK7M2Q9", CLAIMS);

    const answer = await h.engine.notification(notificationContext(), { supplier: B }, message, side.port);

    expect(answer).toEqual({ kind: "read", bookingId: "bkg_1" });
    // The look-up gets the trigger alone: the reference, frozen, nothing the message claims.
    expect(side.find).toHaveBeenCalledOnce();
    const [trigger] = side.find.mock.calls[0] as [NotificationTrigger];
    expect(trigger).toStrictEqual({ reference: "VXK7M2Q9" });
    expect(Object.isFrozen(trigger)).toBe(true);
    // The one reaction: Read order of that booking, once, at its source.
    expect(side.readOrder).toHaveBeenCalledExactlyOnceWith(known);
    expect(h.b.calls.map(({ action }) => action)).toEqual(["notification.read", "readOrder.read"]);
    expect(h.b.callsOf("readOrder.read")[0]?.query).toBe(READ_QUERY);
    expect([...h.a.calls, ...h.off.calls]).toEqual([]);
    // No other write, and the message reaches no log.
    for (const write of Object.values(side.writes)) {
      expect(write).not.toHaveBeenCalled();
    }
    for (const level of [h.logger.error, h.logger.warn, h.logger.info, h.logger.debug]) {
      expect(level).not.toHaveBeenCalled();
    }
  });

  it("drops and counts a message that names no known booking: nothing is read, and the log holds counts and ids only", async () => {
    const h = harness();
    const side = caller(h, {});
    for (const dropped of [1, 2]) {
      const answer = await h.engine.notification(
        notificationContext(),
        { supplier: B },
        h.b.notificationOf("UNKNOWN42", CLAIMS),
        side.port,
      );
      expect(answer).toEqual({ kind: "dropped", reason: "unknown_booking" });
      expect(h.logger.warn).toHaveBeenLastCalledWith(
        {
          source: B,
          supplyId: null,
          reason: "unknown_booking",
          dropped,
          operation: "supply.notification",
          requestId: "req_notification",
        },
        NOTIFICATION_DROPPED_EVENT,
      );
    }
    // Each source counts its own drops.
    await h.engine.notification(
      notificationContext(),
      { supplier: A },
      h.a.notificationOf("UNKNOWN42"),
      side.port,
    );
    expect(h.logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: A, reason: "unknown_booking", dropped: 1 }),
      NOTIFICATION_DROPPED_EVENT,
    );
    expect(side.find).toHaveBeenCalledTimes(3);
    expect(side.readOrder).not.toHaveBeenCalled();
    expect(h.b.callsOf("readOrder.read")).toEqual([]);
    for (const write of Object.values(side.writes)) {
      expect(write).not.toHaveBeenCalled();
    }
    const written = JSON.stringify(h.logger.warn.mock.calls);
    for (const word of ["UNKNOWN42", CLAIMS.ticketNumber, AMOUNT, "TICKETED"]) {
      expect(written).not.toContain(word);
    }
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("drops a message it cannot read without looking anything up, and counts it apart", async () => {
    const h = harness();
    const side = caller(h, { VXK7M2Q9: booking() });
    const unreadable = [
      h.a.notificationOf("VXK7M2Q9", CLAIMS), // another source's message
      { ...h.b.notificationOf("VXK7M2Q9"), reference: "" },
      null,
      "VXK7M2Q9",
      {},
    ];
    for (const [index, message] of unreadable.entries()) {
      const answer = await h.engine.notification(notificationContext(), { supplier: B }, message, side.port);
      expect(answer).toEqual({ kind: "dropped", reason: "unreadable" });
      expect(h.logger.warn).toHaveBeenLastCalledWith(
        expect.objectContaining({ source: B, reason: "unreadable", dropped: index + 1 }),
        NOTIFICATION_DROPPED_EVENT,
      );
    }
    expect(side.find).not.toHaveBeenCalled();
    expect(side.readOrder).not.toHaveBeenCalled();
    expect(h.b.callsOf("notification.read")).toHaveLength(unreadable.length);
    expect(h.b.callsOf("readOrder.read")).toEqual([]);
    // The same source's drops of the other reason have their own count, which starts at one.
    expect(
      await h.engine.notification(
        notificationContext(),
        { supplier: B },
        h.b.notificationOf("UNKNOWN42"),
        side.port,
      ),
    ).toEqual({ kind: "dropped", reason: "unknown_booking" });
    expect(h.logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: B, reason: "unknown_booking", dropped: 1 }),
      NOTIFICATION_DROPPED_EVENT,
    );
  });

  it("drops a booking of another source: a source's message reads only its own bookings", async () => {
    const h = harness();
    const side = caller(h, { VXK7M2Q9: booking(A) });
    const answer = await h.engine.notification(
      notificationContext(),
      { supplier: B },
      h.b.notificationOf("VXK7M2Q9"),
      side.port,
    );
    expect(answer).toEqual({ kind: "dropped", reason: "unknown_booking" });
    expect(side.readOrder).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.callsOf("readOrder.read")]).toEqual([]);
  });

  it("hands the look-up the reference alone, whatever else the adapter's reading holds", async () => {
    const h = harness();
    const side = caller(h, { VXK7M2Q9: booking() });
    vi.spyOn(h.b.notification, "read")
      .mockReturnValueOnce({ reference: "VXK7M2Q9", ...CLAIMS } as never)
      .mockReturnValueOnce({ reference: 42 } as never)
      .mockReturnValueOnce({ reference: "" } as never)
      .mockReturnValueOnce("VXK7M2Q9" as never);
    const first = await h.engine.notification(notificationContext(), { supplier: B }, {}, side.port);
    expect(first).toEqual({ kind: "read", bookingId: "bkg_1" });
    expect(side.find.mock.calls[0]?.[0]).toStrictEqual({ reference: "VXK7M2Q9" });
    for (let more = 0; more < 3; more += 1) {
      expect(await h.engine.notification(notificationContext(), { supplier: B }, {}, side.port)).toEqual({
        kind: "dropped",
        reason: "unreadable",
      });
    }
    expect(side.find).toHaveBeenCalledOnce();
    expect(side.readOrder).toHaveBeenCalledOnce();
  });

  it("refuses an unknown source and an adapter without the call before reading anything: the missing-operation answer", async () => {
    const h = harness();
    const side = caller(h, { VXK7M2Q9: booking() });
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(
        h.engine.notification(notificationContext(), { supplier }, h.b.notificationOf("VXK7M2Q9"), side.port),
      ).rejects.toBeInstanceOf(UnknownSourceError);
    }
    (h.b as { notification?: unknown }).notification = undefined;
    await expect(
      h.engine.notification(
        notificationContext(),
        { supplier: B },
        h.b.notificationOf("VXK7M2Q9"),
        side.port,
      ),
    ).rejects.toThrow('The adapter of "fake-b" has no notification call');
    expect(side.find).not.toHaveBeenCalled();
    expect(side.readOrder).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
    expect(h.logger.warn).not.toHaveBeenCalled();
  });
});

// ---- Update order through the engine (OBE-137) -----------------------------------------------------------------------

describe("Update order through the engine [OBE-137]", () => {
  const QUERY_UPDATE: UpdateOrderQuery = Object.freeze({
    supplierOrderRef: "fake-order-7",
    ownerOfficeId: "FAKE0001",
    queuingOfficeId: "FAKE0001",
    reference: "VXK7M2Q9",
    snapshot: Object.freeze({ id: "fake-order-7", travelers: [{ name: TRAVELLER }] }),
    segmentOfferRefs: ["fake-1"],
    change: Object.freeze({
      kind: "contacts_and_requests" as const,
      contacts: [{ emailAddress: "traveller@example.com", phones: [] }],
      specialRequests: { stored: {}, added: [{ text: "WHEELCHAIR", travelerIds: [] }] },
    }),
  }) as unknown as UpdateOrderQuery;
  const updateContext = () => ({ ...fakeCallContext({ operation: "bookings.update" }), bookingId: "bkg_1" });

  it("goes to the row's source only and answers each of the five outcomes of the adapter as it came", async () => {
    const error = new AppError("SUPPLIER_REJECTED");
    for (const step of [
      { outcome: "applied" as const },
      { outcome: "refused" as const, error },
      { outcome: "version_conflict" as const, error },
      { outcome: "not_sent" as const, error },
      { outcome: "unknown" as const, error },
    ]) {
      const h = harness();
      h.b.scriptUpdateOrder(step);
      const context = updateContext();
      const answer = await h.engine.updateOrder(context, { supplier: B }, QUERY_UPDATE);
      expect(answer.outcome).toBe(step.outcome);
      if (step.outcome !== "applied") {
        expect(answer.outcome !== "applied" && answer.error).toBe(error);
      }
      expect(h.a.calls).toEqual([]);
      expect(h.b.callsOf("updateOrder.update")).toEqual([
        { action: "updateOrder.update", context, query: QUERY_UPDATE, outcome: step.outcome, aborted: false },
      ]);
    }
  });

  it("refuses a row without a known source before any hook and any call (unknown-source-refused)", async () => {
    const seen = vi.fn();
    const h = harness([
      { name: "seen", hook: "pre-action", action: "updateOrder", run: seen },
      { name: "seen", hook: "post-action", action: "updateOrder", run: seen },
    ]);
    for (const supplier of [null, undefined, "", "amadeus"]) {
      await expect(h.engine.updateOrder(updateContext(), { supplier }, QUERY_UPDATE)).rejects.toBeInstanceOf(
        UnknownSourceError,
      );
    }
    expect(seen).not.toHaveBeenCalled();
    expect([...h.a.calls, ...h.b.calls, ...h.off.calls]).toEqual([]);
  });

  it("refuses a source that declares no update, an adapter without the call, and an outcome outside the row's set", async () => {
    const h = harness();
    const undeclared = new FakeAdapter({ supplier: A, capabilities: { updateOrder: false } });
    const bare = { supplier: A, capabilities: h.a.capabilities };
    for (const adapter of [undeclared, bare]) {
      const engine = new SupplyEngine(
        { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => adapter },
        [],
        { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
      );
      await expect(engine.updateOrder(updateContext(), { supplier: A }, QUERY_UPDATE)).rejects.toThrow(
        adapter === bare ? "has no update order call" : "declares no update of an order",
      );
    }
    expect(undeclared.calls).toEqual([]);
    for (const outcome of ["created", "issued", "order", undefined]) {
      vi.spyOn(h.b.updateOrder, "update").mockResolvedValueOnce({ outcome } as never);
      await expect(h.engine.updateOrder(updateContext(), { supplier: B }, QUERY_UPDATE)).rejects.toThrow(
        "answered no updateOrder outcome",
      );
    }
  });

  it("lets its hooks observe the order's references and the changed elements' names only, read-only", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      {
        name: "pre",
        hook: "pre-action",
        action: "updateOrder",
        run: (input) => {
          inputs.push(input);
          return { refuse: new AppError("SERVICE_UNAVAILABLE") } as never;
        },
      },
      {
        name: "post",
        hook: "post-action",
        action: "updateOrder",
        run: (input) => {
          inputs.push(input);
          return { outcome: "refused" } as never;
        },
      },
    ]);
    const answer = await h.engine.updateOrder(
      updateContext(),
      { supplier: B, supplyId: "sup_b" },
      QUERY_UPDATE,
    );
    expect(answer.outcome).toBe("applied");
    expect(h.b.callsOf("updateOrder.update")).toHaveLength(1);
    const call = {
      tenantId: "ten_fake",
      environment: "test",
      operation: "bookings.update",
      requestId: "req_fake",
    };
    const request = {
      supplierOrderRef: "fake-order-7",
      ownerOfficeId: "FAKE0001",
      queuingOfficeId: "FAKE0001",
      reference: "VXK7M2Q9",
      change: "contacts_and_requests",
      elements: ["contacts", "remarks"],
    };
    const source = { supplier: B, supplyId: "sup_b" };
    expect(inputs).toEqual([
      { call, action: "updateOrder", source, request },
      { call, action: "updateOrder", source, request, outcome: "applied" },
    ]);
    // No snapshot, contact, request text or traveller reaches a hook.
    for (const word of ["snapshot", "traveller@example.com", "WHEELCHAIR", TRAVELLER]) {
      expect(JSON.stringify(inputs)).not.toContain(word);
    }
    expect(inputs.every((input) => Object.isFrozen(input))).toBe(true);
    expect(Object.isFrozen((inputs[0] as { request: unknown }).request)).toBe(true);
  });

  it("names the elements of an `elements` change, not their values", async () => {
    const inputs: unknown[] = [];
    const h = harness([
      { name: "pre", hook: "pre-action", action: "updateOrder", run: (input) => void inputs.push(input) },
    ]);
    await h.engine.updateOrder(updateContext(), { supplier: B }, {
      ...QUERY_UPDATE,
      change: { kind: "elements", elements: { travelers: [{ name: TRAVELLER }], remarks: {} } },
    } as unknown as UpdateOrderQuery);
    expect(inputs).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({ change: "elements", elements: ["travelers", "remarks"] }),
      }),
    ]);
    expect(JSON.stringify(inputs)).not.toContain(TRAVELLER);
  });

  it("goes on when a hook fails (hook-failure-never-blocks-servicing), and writes supply.hook_failed", async () => {
    for (const hook of ["pre-action", "post-action"] as const) {
      const h = harness([failing(hook, "updateOrder")]);
      h.b.scriptUpdateOrder({ outcome: "version_conflict" });
      const answer = await h.engine.updateOrder(updateContext(), { supplier: B }, QUERY_UPDATE);
      expect(answer.outcome, hook).toBe("version_conflict");
      expect(h.b.callsOf("updateOrder.update")).toHaveLength(1);
      expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ hook, action: "updateOrder", source: B, failure: "threw", closed: false }),
        HOOK_FAILED_EVENT,
      );
    }
  });
});
