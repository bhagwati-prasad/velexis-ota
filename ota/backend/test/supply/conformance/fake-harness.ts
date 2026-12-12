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
//
// Part 2 (OBE-140): the harness is one of part 2 too (`ConformanceHarnessPart2`). Its order calls (`orders`) call the
// fake of the current scenario as Search and Price do, and each order scenario gets a fake of its own, scripted as an
// adapter that conforms would answer: Create order the scenario's outcome (`lost` as `unknown`, the order created at
// the supplier all the same), Find order `found`, `absent` (`no_remark`, a complete search) or `incomplete` with the
// gap of the scenario (`queue_truncated`, `read_failed`, `candidate_unreadable`), Request ticketing `issued` or
// `accepted` as the declaration's `ticketing.issuance` says, Read order, Cancel or release and the service request the
// outcome asked. The fake holds no orders: `supplierOrders` counts the Create order requests of the current scenario
// when it is `created` or `lost`, the scenarios in which a supplier creates the order. Its supplier can produce every
// outcome of Read order, Cancel or release and the service request; it places orders on no queue, writes no call log
// and needs no booking row (`booking` answers a new id). Its answers carry no card: the planted card number
// (`FAKE_CARD`) is a made-up one that only a broken fake would leak (broken-fakes.ts). Proposed (lead), made after the
// owner's go for wave 83 and named in the wave's report, where the owner may change it: these scripts, `FAKE_CARD`
// and the notification's claims (`FAKE_NOTIFICATION_CLAIMS`).
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes } from "node:crypto";
import { newId } from "../../../src/common/ids";
import { madeUpCardNumber } from "./checks";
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
  type FakeCall,
  type FakeFindOrderStep,
  type FakePreparedSearch,
} from "../fake-adapter";
import type {
  ConformanceAdapter,
  ConformanceHarnessPart2,
  ConformanceOrderCalls,
  CreateOrderScenario,
  FindOrderScenario,
  PlantedValues,
  SupplierCallSeen,
} from "./harness";

/** The fake's made-up card number: no conforming fake ever shows it (see broken-fakes.ts). */
export const FAKE_CARD: string = madeUpCardNumber();

/** What the fake's message claims beside the order it names (part 2's notification case): none of it is read. */
export const FAKE_NOTIFICATION_CLAIMS: Readonly<Record<string, unknown>> = Object.freeze({
  ticket: "999-0000000042",
  amount: "12.00",
  status: "TICKETED",
});

/** The requests of the fake's calls that reach its supplier, Search and Price and the order calls. */
const SUPPLIER_ACTIONS: ReadonlySet<FakeCall["action"]> = new Set([
  "search.send",
  "price.send",
  "createOrder.create",
  "requestTicketing.request",
  "readOrder.read",
  "cancelOrRelease.cancel",
  "findOrder.find",
  "serviceRequest.ask",
]);

/** The fake's Find order answer of each scenario (see the file header). */
const FIND_STEPS: { readonly [S in FindOrderScenario]: FakeFindOrderStep } = {
  found: { outcome: "found" },
  absent: { outcome: "absent", reason: "no_remark", candidates: 2 },
  cut_list: { outcome: "incomplete", gap: "queue_truncated", transient: false },
  failed_read: { outcome: "incomplete", gap: "read_failed", transient: true },
  unreadable_entry: { outcome: "incomplete", gap: "candidate_unreadable", transient: false },
};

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

/** The harness of a fake that conforms (see the file header), of part 1 and part 2. */
export function fakeHarness(options: FakeHarnessOptions = {}): ConformanceHarnessPart2 {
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
  const orders: ConformanceOrderCalls = {
    createOrder: {
      placement: (context) => current.createOrder.placement(context),
      send: (context, query) => current.createOrder.send(context, query),
    },
    requestTicketing: { request: (context, query) => current.requestTicketing.request(context, query) },
    readOrder: { read: (context, query) => current.readOrder.read(context, query) },
    cancelOrRelease: { cancel: (context, query) => current.cancelOrRelease.cancel(context, query) },
    findOrder: { find: (context, query) => current.findOrder.find(context, query) },
    serviceRequest: { ask: (context, query) => current.serviceRequest.ask(context, query) },
    notification: { read: (message) => current.notification.read(message) },
  };
  let createScenario: CreateOrderScenario | undefined;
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
          .filter((call) => SUPPLIER_ACTIONS.has(call.action))
          .map((call) => ({ answered: !("aborted" in call && call.aborted) })),
      );
    },
    callLog: () => Promise.resolve([]),
    logLines: () => [],
    planted: () => Promise.resolve(FAKE_PLANTED),
    orders,
    queue: null,
    outcomes: {
      readOrder: ["order", "not_found", "unavailable"],
      cancelOrRelease: ["cancelled", "order_not_found", "refused", "version_conflict", "not_sent", "unknown"],
      serviceRequest: { quote: ["quoted", "refused"], submit: ["submitted", "completed", "refused"] },
    },
    booking: () => Promise.resolve(newId("bkg")),
    createOrderScenario(scenario) {
      current = newFake();
      createScenario = scenario;
      current.scriptCreateOrder(scenario === "lost" ? { outcome: "unknown" } : { outcome: scenario });
      return Promise.resolve();
    },
    findOrderScenario(scenario) {
      current = newFake();
      current.scriptFindOrder(FIND_STEPS[scenario]);
      return Promise.resolve();
    },
    ticketingScenario() {
      current = newFake();
      current.scriptRequestTicketing(
        current.capabilities.ticketing.issuance === "now" ? { outcome: "issued" } : { outcome: "accepted" },
      );
      return Promise.resolve();
    },
    readOrderScenario(outcome, query) {
      current = newFake();
      current.scriptReadOrder({ outcome });
      return Promise.resolve(query);
    },
    cancelScenario(outcome, query) {
      current = newFake();
      current.scriptCancelOrRelease({ outcome });
      return Promise.resolve(query);
    },
    serviceRequestScenario(outcome, query) {
      current = newFake();
      current.scriptServiceRequest({ outcome });
      return Promise.resolve(query);
    },
    notificationOf: (reference) => current.notificationOf(reference, FAKE_NOTIFICATION_CLAIMS),
    supplierOrders: () =>
      Promise.resolve(
        createScenario === "created" || createScenario === "lost"
          ? current.callsOf("createOrder.create").length
          : 0,
      ),
    orderPlanted: () => Promise.resolve({ cards: [FAKE_CARD] }),
  };
}
