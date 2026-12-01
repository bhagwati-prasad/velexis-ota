// The harness of the adapter conformance suite (OBE-122, part 1; multi-supplier plan §4.2 "Proof" and §4.15, plan key
// E2-15; ADR-0030 items 1, 4 and 13; OADR-0019 items 1, 2, 8 and 9). The suite (part-1.ts) is one function that takes a
// harness; each adapter has one small test file that builds its harness and calls it
// (test/integration/supply/conformance-<supplier>.int.test.ts). A harness does three things for the suite:
//   - it builds the adapter: its supplier, its capability declaration, its Search and Price calls, and the pure readers
//     of what it stores;
//   - it makes the adapter's supplier answer a scenario (`searchScenario`, `priceScenario`): the Amadeus stub's
//     scenarios, or a script of the fake;
//   - it reads what the calls left behind: the requests the supplier saw, the call-log rows of a call
//     (`supplier_requests`, OBE-111), the log lines, and the values the scenario planted that must stay hidden.
// The suite plays the engine where the engine owns something: it aborts a Search's signal at the source's deadline, as
// the engine does (supply-engine.ts `sendWithin`), and a Price's signal only when the harness says the deadline is
// reached that way (`priceDeadline.abortsSignal`), since the engine gives Price no deadline of its own (OBE-120).
//
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// this folder's files and their names (`harness.ts`, `part-1.ts`, `checks.ts`, `fake-harness.ts`, `broken-fakes.ts`),
// the names of this file (`ConformanceHarness`, `ConformanceAdapter`, `SearchScenario`, `PriceScenario`,
// `SupplierCallSeen`, `PlantedValues`, `ConformanceDeadline`) and their members. 2026-11-30: accepted with the owner's
// go for wave 77 ("and then start wave 77").
import type {
  PriceCall,
  PriceQuery,
  SearchCall,
  SearchQuery,
  SupplierCapabilities,
  SupplierReaders,
  SupplyCallContext,
} from "../../../src/supply/interface";

/**
 * What the supplier answers to the Search calls that follow:
 *   - `ok`: offers (at least two);
 *   - `empty`: no offer;
 *   - `unreadable`: the answer of `ok` with its first offer unreadable, the others as in `ok`;
 *   - `failed`: a failure of the supplier;
 *   - `held`: no answer before `heldMs`, far past the source's deadline.
 */
export type SearchScenario = "ok" | "empty" | "unreadable" | "failed" | "held";

/**
 * What the supplier answers to the Price calls that follow, or what the query asks that the adapter refuses:
 * `priced`, `sold_out`, `refused` and `unavailable` give the outcome of the same name; `held` is no answer before
 * `heldMs`.
 */
export type PriceScenario = "priced" | "sold_out" | "refused" | "unavailable" | "held";

/** What the suite calls of an adapter: the interface's members of part 1 (Read order is part 2's, OBE-140). */
export interface ConformanceAdapter {
  /** The supplier the adapter serves: the value it stores in a row's `supplier`. */
  readonly supplier: string;
  readonly capabilities: SupplierCapabilities;
  readonly search: SearchCall<unknown>;
  readonly price: PriceCall;
}

/** A request the supplier received since the last scenario was set. */
export interface SupplierCallSeen {
  /** False when the caller went away before the supplier answered: the call was aborted. */
  readonly answered: boolean;
}

/**
 * The values of the scenario that no call-log row, log line or error may hold, and that nothing stored may hold. Each
 * list may be empty for a supplier that has no such value; every value is checked.
 */
export interface PlantedValues {
  /** The credential's secrets (Amadeus: the client secret). */
  readonly secrets: readonly string[];
  /** The access tokens the calls used (Amadeus: every bearer token sent to the stub). */
  readonly tokens: readonly string[];
  /** The credential's keys (Amadeus: the client id, the "API key"). */
  readonly keys: readonly string[];
  /** The request signatures the adapter built (none for Amadeus, which signs nothing). */
  readonly signatures: readonly string[];
}

/** The deadline of a source's Price: its length, and whether the engine's signal is what reaches it. */
export interface ConformanceDeadline {
  readonly ms: number;
  /**
   * True when the caller's signal aborts at the deadline (the fake); false when the adapter's own timeout is the
   * deadline and the signal is never aborted (Amadeus: the client's timeout of Flight Offers Price, OBE-120).
   */
  readonly abortsSignal: boolean;
}

/** Everything the suite needs of one adapter (see the file header). */
export interface ConformanceHarness {
  /** The adapter's name in the test names. */
  readonly name: string;
  readonly adapter: ConformanceAdapter;
  /** The pure readers of what the adapter stores (src/supply/readers/ for Amadeus, the fake's own). */
  readonly readers: Pick<SupplierReaders, "supplier" | "offer" | "pricedOffer">;
  /** The source's Search deadline, at which the suite aborts the call's signal as the engine does. */
  readonly searchDeadlineMs: number;
  readonly priceDeadline: ConformanceDeadline;
  /** How long the supplier holds its answer in `held`: far longer than either deadline. */
  readonly heldMs: number;
  /** True when every request sent writes a call-log row whose id the answer gives (`call.supplierRequestId`). */
  readonly writesCallLog: boolean;
  /** Texts that only the supplier's own data holds (its error titles); the supplier's name is always one. */
  readonly supplierTexts: readonly string[];
  /** The supplier's own error codes of the scenarios, which no public error may name. */
  readonly supplierErrorCodes: readonly number[];
  /** Another supplier's stored data, which the readers must refuse, beside the foreign data the suite builds. */
  readonly foreignData?:
    { readonly offers?: readonly unknown[]; readonly pricingAnswers?: readonly unknown[] } | undefined;
  /** Makes the supplier answer `scenario` to the Search calls that follow; the query to send for it. */
  searchScenario(scenario: SearchScenario, query: SearchQuery): Promise<SearchQuery>;
  /** Makes the supplier answer `scenario` to the Price calls that follow; the query to send for it. */
  priceScenario(scenario: PriceScenario, query: PriceQuery): Promise<PriceQuery>;
  /** A call context for one call, with a request id of its own and `signal`. */
  context(operation: string, signal: AbortSignal): SupplyCallContext;
  /** Runs a call where the adapter can make it (Amadeus: in a tenant context of the harness's tenant). */
  run<T>(call: () => Promise<T>): Promise<T>;
  /** The requests the supplier received since the last scenario was set, oldest first, once each has ended. */
  supplierCalls(): Promise<readonly SupplierCallSeen[]>;
  /** The call-log rows of the calls made with `requestId`, every column; none when the adapter writes none. */
  callLog(requestId: string): Promise<readonly Readonly<Record<string, unknown>>[]>;
  /** Every log line written so far, as written. */
  logLines(): readonly string[];
  /** The values the scenarios planted (see PlantedValues), read after the calls. */
  planted(): Promise<PlantedValues>;
}
