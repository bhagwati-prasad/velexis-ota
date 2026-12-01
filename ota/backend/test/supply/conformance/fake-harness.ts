// The harness of the fake adapter (OBE-122; harness.ts): the conformance suite's cases against
// test/supply/fake-adapter.ts, and the conforming fake that broken-fakes.ts breaks one rule at a time.
//
// The fake is a scripted test double, so its harness scripts it as an adapter that conforms would answer:
//   - each scenario gets a fake of its own (its scripts never leak into the next call), behind one adapter object
//     whose members call the fake of the current scenario;
//   - `prepare` answers `skipped`, with its reason, for a query beyond the declaration's search limits, and `prepared`
//     otherwise (the fake's default prepares any query);
//   - the offers are `fakeOffer`s whose references do not name the supplier (the default `fake-<n>` would);
//   - `held` delays the answer by `heldMs` on the global timers, which the call's signal ends early: Search answers
//     `timed_out` and Price `unavailable` (fake-adapter.ts); the suite aborts both signals at the deadline, Price's too
//     (`priceDeadline.abortsSignal`), as the block's note of 2026-11-30 says;
//   - it writes no call log (`supplierRequestId` is null) and no log line, and holds no credential: its planted
//     values are made-up ones that only a broken fake would leak (broken-fakes.ts).
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// `fakeHarness`, `FakeHarnessOptions`, `FAKE_PLANTED` and the deadlines of 300 ms and the hold of 1.5 s. 2026-11-30:
// accepted with the owner's go for wave 77 ("and then start wave 77").
import { randomBytes } from "node:crypto";
import type {
  NeutralOffer,
  SearchPreparation,
  SearchQuery,
  SupplyCallContext,
} from "../../../src/supply/interface";
import {
  FakeAdapter,
  fakeCallContext,
  fakeOffer,
  type FakeAdapterOptions,
  type FakePreparedSearch,
} from "../fake-adapter";
import type { ConformanceAdapter, ConformanceHarness, PlantedValues, SupplierCallSeen } from "./harness";

/** The fake's made-up credential values: no conforming fake ever shows them (see broken-fakes.ts). */
export const FAKE_PLANTED: PlantedValues = Object.freeze({
  secrets: [`fake-secret-${randomBytes(8).toString("hex")}`],
  tokens: [`fake-token-${randomBytes(8).toString("hex")}`],
  keys: [`fake-key-${randomBytes(8).toString("hex")}`],
  signatures: [],
});

export interface FakeHarnessOptions extends FakeAdapterOptions {
  /** The deadline of Search and Price (default 300 ms). */
  readonly deadlineMs?: number;
  /** How long `held` holds the answer (default 1.5 s): long past the deadline, short enough for a broken fake. */
  readonly heldMs?: number;
}

/** The travellers of a query who take a seat, and its journeys. */
function needsOf(query: SearchQuery): { readonly seated: number; readonly journeys: number } {
  const request = query.request as unknown as Record<string, unknown>;
  if (request["mode"] === "advanced") {
    const body = (request["query"] ?? {}) as {
      originDestinations?: unknown[];
      travelers?: Array<{ travelerType?: string }>;
    };
    return {
      seated: (body.travelers ?? []).filter((traveler) => traveler.travelerType !== "HELD_INFANT").length,
      journeys: (body.originDestinations ?? []).length,
    };
  }
  const count = (key: string): number => (typeof request[key] === "number" ? request[key] : 0);
  return {
    seated: count("adults") + count("children"),
    journeys: typeof request["returnDate"] === "string" ? 2 : 1,
  };
}

/** The harness of a fake that conforms (see the file header). */
export function fakeHarness(options: FakeHarnessOptions = {}): ConformanceHarness {
  const deadlineMs = options.deadlineMs ?? 300;
  const heldMs = options.heldMs ?? 1_500;
  const newFake = (): FakeAdapter => {
    const fake = new FakeAdapter(options);
    fake.scriptPrepare((query): SearchPreparation<FakePreparedSearch> => {
      const limits = fake.capabilities.searchLimits;
      const needs = needsOf(query);
      if (needs.journeys > limits.maxJourneys) {
        return { kind: "skipped", reason: "journeys" };
      }
      if (needs.seated > limits.maxTravellers) {
        return { kind: "skipped", reason: "travellers" };
      }
      if (limits.currencies !== "any" && !limits.currencies.includes(query.currency)) {
        return { kind: "skipped", reason: "currency" };
      }
      return { kind: "prepared", request: { query } };
    });
    return fake;
  };
  let current = newFake();
  const offers: readonly NeutralOffer[] = [1, 2, 3].map((n) => fakeOffer({ supplierOfferRef: `ref-${n}` }));
  const adapter: ConformanceAdapter = {
    supplier: current.supplier,
    get capabilities() {
      return current.capabilities;
    },
    search: {
      prepare: (query) => current.search.prepare(query),
      send: (context, request) => current.search.send(context, request as FakePreparedSearch),
    },
    price: { send: (context, query) => current.price.send(context, query) },
  };
  return {
    name: `the fake (${current.supplier})`,
    adapter,
    readers: current.readers,
    searchDeadlineMs: deadlineMs,
    priceDeadline: { ms: deadlineMs, abortsSignal: true },
    heldMs,
    writesCallLog: false,
    supplierTexts: [],
    supplierErrorCodes: [],
    searchScenario(scenario, query) {
      current = newFake();
      switch (scenario) {
        case "ok":
          current.scriptSearch({ outcome: "ok", offers });
          break;
        case "empty":
          current.scriptSearch({ outcome: "empty" });
          break;
        case "unreadable":
          current.scriptSearch({ outcome: "ok", offers: offers.slice(1), unreadable: 1 });
          break;
        case "failed":
          current.scriptSearch({ outcome: "failed" });
          break;
        case "held":
          current.scriptSearch({ outcome: "ok", offers, delayMs: heldMs });
          break;
      }
      return Promise.resolve(query);
    },
    priceScenario(scenario, query) {
      current = newFake();
      current.scriptPrice(
        scenario === "held"
          ? { outcome: "priced", delayMs: heldMs }
          : scenario === "priced"
            ? { outcome: "priced" }
            : { outcome: scenario },
      );
      return Promise.resolve(query);
    },
    context(operation: string, signal: AbortSignal): SupplyCallContext {
      return fakeCallContext({
        operation,
        requestId: `conformance-${randomBytes(6).toString("hex")}`,
        signal,
      });
    },
    run: (call) => call(),
    supplierCalls(): Promise<readonly SupplierCallSeen[]> {
      return Promise.resolve(
        current.calls
          .filter((call) => call.action === "search.send" || call.action === "price.send")
          .map((call) => ({ answered: !call.aborted })),
      );
    },
    callLog: () => Promise.resolve([]),
    logLines: () => [],
    planted: () => Promise.resolve(FAKE_PLANTED),
  };
}
