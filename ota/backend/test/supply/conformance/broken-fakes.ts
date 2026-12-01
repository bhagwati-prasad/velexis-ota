// The broken fakes of the suite's own test (OBE-122, step 8): copies of the conforming fake (fake-harness.ts), each
// breaking one rule, so that test/integration/supply/conformance-fake.int.test.ts proves that the matching case fails
// with an assertion. They wrap the harness's adapter and readers here, inside the suite's folder:
// test/supply/fake-adapter.ts is not in OBE-122's Files and stays as it is (the block's note of 2026-11-30). Every case
// of part 1 has at least one broken fake, among them the four of step 8: a leaked name, a late answer, an outcome
// outside the set and an unredacted secret. Proposed (lead), made after the owner's go for wave 76 and named in the
// wave's report, where the owner may change it: `BROKEN_FAKES`, `BrokenFake` and the name of each broken fake.
// 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
import { AppError } from "@velexis/errors";
import type { PriceCallResult, SearchCallResult } from "../../../src/supply/interface";
import { FAKE_PLANTED, fakeHarness } from "./fake-harness";
import type { ConformanceAdapter, ConformanceHarness } from "./harness";

/** A copy of the conforming fake that breaks one rule, and the case (the start of its name) it must fail. */
export interface BrokenFake {
  readonly name: string;
  readonly fails: string;
  build(): ConformanceHarness;
}

/** The conforming fake's harness with `change` applied to its adapter (and, when given, to the rest). */
function broken(
  change: (adapter: ConformanceAdapter) => Partial<ConformanceAdapter>,
  rest: (harness: ConformanceHarness) => Partial<ConformanceHarness> = () => ({}),
): () => ConformanceHarness {
  return () => {
    const harness = fakeHarness();
    const { adapter } = harness;
    const changed = change(adapter);
    return {
      ...harness,
      adapter: {
        supplier: adapter.supplier,
        get capabilities() {
          return changed.capabilities ?? adapter.capabilities;
        },
        search: changed.search ?? adapter.search,
        price: changed.price ?? adapter.price,
      },
      ...rest(harness),
    };
  };
}

/** Search with `map` applied to every answer. */
const mapSearch =
  (map: (result: SearchCallResult, adapter: ConformanceAdapter) => SearchCallResult) =>
  (adapter: ConformanceAdapter): Partial<ConformanceAdapter> => ({
    search: {
      prepare: (query) => adapter.search.prepare(query),
      send: async (context, request) => map(await adapter.search.send(context, request), adapter),
    },
  });

/** Price with `map` applied to every answer. */
const mapPrice =
  (map: (result: PriceCallResult) => PriceCallResult) =>
  (adapter: ConformanceAdapter): Partial<ConformanceAdapter> => ({
    price: { send: async (context, query) => map(await adapter.price.send(context, query)) },
  });

export const BROKEN_FAKES: readonly BrokenFake[] = Object.freeze([
  {
    name: "a declaration with a value outside its row",
    fails: "capabilities: a value",
    build: broken((adapter) => ({
      capabilities: { ...adapter.capabilities, findOrder: "by_phone" as never },
    })),
  },
  {
    name: "a fake that prepares a query beyond its search limits",
    fails: "capabilities: nothing",
    build: broken((adapter) => ({
      search: { prepare: (query) => ({ kind: "prepared", request: { query } }), send: adapter.search.send },
    })),
  },
  {
    name: "a prepare that reads the clock",
    fails: "search: prepare is pure",
    build: broken((adapter) => ({
      search: {
        prepare: (query) => ({ kind: "prepared", request: { query, at: Date.now() } }),
        send: adapter.search.send,
      },
    })),
  },
  {
    name: "a Search outcome outside the set",
    fails: "search: each scenario",
    build: broken(
      mapSearch((result) =>
        result.outcome === "failed" ? ({ ...result, outcome: "error" } as never) : result,
      ),
    ),
  },
  {
    name: "an offer that carries the supplier's payload",
    fails: "search: each scenario",
    build: broken(
      mapSearch((result) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                offer: { ...searched.offer, raw: searched.payload } as typeof searched.offer,
              })),
            }
          : result,
      ),
    ),
  },
  {
    name: "an unreadable offer left uncounted",
    fails: "search: an unreadable offer",
    build: broken(mapSearch((result) => (result.outcome === "ok" ? { ...result, unreadable: 0 } : result))),
  },
  {
    name: "an offer reader that reads another supplier's data",
    fails: "read:",
    build: broken(
      () => ({}),
      (harness) => ({
        readers: {
          ...harness.readers,
          offer: {
            readOffer: (payload) => {
              const offer = (payload as { offer?: unknown } | null)?.offer;
              return typeof offer === "object" && offer !== null
                ? (offer as ReturnType<typeof harness.readers.offer.readOffer>)
                : harness.readers.offer.readOffer(payload);
            },
          },
        },
      }),
    ),
  },
  {
    name: "a Price outcome outside the set",
    fails: "price:",
    build: broken(
      mapPrice((result) =>
        result.outcome === "sold_out" ? ({ ...result, outcome: "gone" } as never) : result,
      ),
    ),
  },
  {
    name: "a late Search answer: the signal is not heeded",
    fails: "deadlines: an answer held past the source's deadline gives timed_out",
    build: broken((adapter) => ({
      search: {
        prepare: (query) => adapter.search.prepare(query),
        send: (context, request) =>
          adapter.search.send({ ...context, signal: new AbortController().signal }, request),
      },
    })),
  },
  {
    name: "a late Price answer: the signal is not heeded",
    fails: "deadlines: an answer held past the source's deadline gives unavailable",
    build: broken((adapter) => ({
      price: {
        send: (context, query) =>
          adapter.price.send({ ...context, signal: new AbortController().signal }, query),
      },
    })),
  },
  {
    name: "an error that quotes the token",
    fails: "redaction:",
    build: broken(
      mapPrice((result) =>
        result.outcome === "priced"
          ? result
          : {
              ...result,
              error: new AppError(result.error.code, {
                message: `The supplier refused the token ${FAKE_PLANTED.tokens[0] ?? ""}.`,
              }),
            },
      ),
    ),
  },
  {
    name: "a stored offer that holds the secret unredacted",
    fails: "redaction:",
    build: broken(
      mapSearch((result) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                payload: { ...(searched.payload as object), credential: FAKE_PLANTED.secrets[0] },
              })),
            }
          : result,
      ),
    ),
  },
  {
    name: "an offer that names its supplier",
    fails: "no supplier name in neutral output",
    build: broken(
      mapSearch((result, adapter) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                offer: { ...searched.offer, validatingAirlineCodes: [adapter.supplier.toUpperCase()] },
              })),
            }
          : result,
      ),
    ),
  },
]);
