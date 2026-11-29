// The ingestion engine's core (OBE-114; multi-supplier plan §4.1 and §4.3, plan key E2-07; ADR-0030 items 13 and 20;
// OADR-0019 items 3, 4, 8, 11, 12 and 14): one pipeline for every action of the plan's table. Business code calls an
// action and gets an outcome of its set with neutral data, never a supplier's name, payload or error code.
//
//   1. Routing (routing.ts): Search goes to every source of the registry; any other action to the source its caller
//      read from the row, and a row without a known source is refused first (`unknown-source-refused`).
//   2. Pre-action hooks, before any adapter call.
//   3. The adapter step: Search's `prepare` and `send` for each kept source at once, Price's `send`, or the step of a
//      booking action, which the adapter interface has no member for yet (`steps`; phase E moves each into the
//      interface).
//   4. Post-action hooks, once per supplier result.
//   5. For Search, post-merge hooks, once on the merged list: every source's kept offers, the sources in the
//      registry's order. The merge itself (shares, limit, duplicates) is OBE-116's and OBE-117's, at this point.
//
// The action table (actions.ts) says what each hook point may do; hooks.ts types the inputs and results, and checks.ts
// checks each result against its row. With no handler bound at a point the engine builds no hook input and changes
// nothing, so the adapter's answer is passed on as it came; this task binds none (supply-engine.module.ts).
//
// A failing hook (it throws, or answers outside its row, a result that throws while the engine reads it included)
// fails Search, Price and Create order closed: the action answers the outcome of the table's "Closed as" with
// `503 SERVICE_UNAVAILABLE`, and no source's offers are served. On the six other actions the action goes on, and
// nothing a hook returns is applied. Each failure writes one error
// log event `supply.hook_failed` (the lead's ruling S12): the hook, the action, the source and the handler's name,
// with ids and no payload, request, rule, error message or personal data. It reaches Velexis staff through the log
// review (the alert inventory of X-072), never through `StaffAlerts`, which reach OTA staff and would reveal Velexis's
// rules: the engine imports no business module (supply-engine.module.test.ts).
//
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the class `SupplyEngine` with the methods `search`, `price` and `run` and their answers (`SearchAnswer` with the
// request problem of a source's `prepare` before any send, `SearchSourceAnswer` with `dropped`, the skip reason
// `pre_action`, `MergedOffer`, `BookingAnswer`, `BookingStep`, an adapter's `steps`), `503 SERVICE_UNAVAILABLE` as
// the error of a hook that fails an action closed, the event written also where the action fails closed, its fields
// (`hook`, `action`, `source`, `supplyId`, `handler`, `failure`, `closed`, `tenantId`, `environment`, `operation`),
// and an adapter without the call of an action, or a step answering an outcome outside the action's set, as a plain
// `Error`.
import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import { PinoLogger } from "nestjs-pino";
import type {
  NeutralOffer,
  NeutralPricedOffer,
  OutcomeOf,
  PriceCall,
  PriceCallResult,
  PriceQuery,
  SearchCall,
  SearchCallResult,
  SearchQuery,
  SearchRequestProblem,
  SearchSkipReason,
  SearchedOffer,
  SupplyAction,
  SupplyCallContext,
  SupplyCallRecord,
} from "../interface";
import { SupplyRegistry, type RegisteredAdapter, type SupplySource } from "../registry/supply-registry";
import { ACTION_POLICIES, isOutcomeOf, type BookingAction, type Hook } from "./actions";
import {
  checkPostMerge,
  checkPricePostAction,
  checkRefusal,
  checkSearchPostAction,
  checkSearchPreAction,
  readOnlyCopy,
  type Checked,
} from "./checks";
import {
  checkBindings,
  SUPPLY_HOOK_BINDINGS,
  type BookingRequest,
  type DeepReadonly,
  type HookBinding,
  type HookCall,
  type HookSource,
  type MergedHookOffer,
  type PriceRequestView,
} from "./hooks";
import { routeByRow, type RowSource, type SourceDirectory } from "./routing";

/** The error log event of a failing hook (the lead's ruling S12). */
export const HOOK_FAILED_EVENT = "supply.hook_failed";

/** Why a hook failed: it threw, or it answered a result outside its row. */
export type HookFailure = "threw" | "outside_row";

// ---- Answers -------------------------------------------------------------------------------------------------------

/** Why a source was not called: its adapter's reason, or a pre-action hook removed it. */
export type SourceSkipReason = SearchSkipReason | "pre_action";

/** What one source of a search answered, after its post-action hooks. */
export type SearchSourceAnswer =
  | {
      readonly source: SupplySource;
      readonly outcome: "ok";
      /** The kept offers in the order of the source's answer, never empty. */
      readonly offers: readonly SearchedOffer[];
      readonly unreadable: number;
      readonly cityOfAirport: Readonly<Record<string, string>>;
      readonly call: SupplyCallRecord;
      /** Offers the post-action hooks dropped. */
      readonly dropped: number;
    }
  | {
      readonly source: SupplySource;
      /** The source answered no offer, or the post-action hooks dropped all of them. */
      readonly outcome: "empty";
      readonly unreadable: number;
      readonly call: SupplyCallRecord;
      readonly dropped: number;
    }
  | {
      readonly source: SupplySource;
      readonly outcome: "failed" | "timed_out";
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
    }
  | { readonly source: SupplySource; readonly outcome: "skipped"; readonly reason: SourceSkipReason };

/** One offer of the merged list, with its source. */
export interface MergedOffer extends SearchedOffer {
  readonly source: SupplySource;
}

/** The answer of Search. */
export type SearchAnswer =
  | {
      /** A source's `prepare` found a problem of the request: nothing was sent, and the caller answers the problem. */
      readonly kind: "problem";
      readonly source: SupplySource;
      readonly problem: SearchRequestProblem;
    }
  | {
      readonly kind: "searched";
      /** One answer per source of the registry, in its order. */
      readonly sources: readonly SearchSourceAnswer[];
      /** The merged offers after the post-merge hooks. */
      readonly offers: readonly MergedOffer[];
    };

/** The answer of a booking action's step, and of the action. */
export interface BookingAnswer<A extends BookingAction> {
  readonly outcome: OutcomeOf<A>;
  /** The public error the caller answers when the outcome fails the action. */
  readonly error?: AppError;
  /** What the adapter answers beside the outcome: neutral data, never a supplier's payload. */
  readonly data?: unknown;
}

/** The step of a booking action on one adapter. */
export type BookingStep<A extends BookingAction> = (
  context: SupplyCallContext,
  request: BookingRequest,
) => Promise<BookingAnswer<A>>;

/** The steps an adapter supplies for the booking actions, until phase E gives each a member of the interface. */
export type BookingSteps = { readonly [A in BookingAction]?: BookingStep<A> };

/** What the engine calls on a registered adapter beside its declaration. */
export interface EngineCalls {
  readonly search?: SearchCall<unknown>;
  readonly price?: PriceCall;
  readonly steps?: BookingSteps;
}

// ---- The engine ----------------------------------------------------------------------------------------------------

type Closing = { readonly kind: "refused" | "failed"; readonly error: AppError };
/** A hook point's result: what the engine applies, or the closing of the action. */
type Applied<T> =
  { readonly kind: "applied"; readonly value: T } | { readonly kind: "closed"; readonly closing: Closing };
const applied = <T>(value: T): Applied<T> => ({ kind: "applied", value });
type Ran = { readonly kind: "ran"; readonly result: unknown } | { readonly kind: "threw" };

const pointKey = (action: SupplyAction, hook: Hook): string => `${action}:${hook}`;

/** A neutral offer's frozen copy, as an offer the engine answers (the copy has the offer's members). */
const asOffer = (offer: DeepReadonly<NeutralOffer>): NeutralOffer => offer as NeutralOffer;

/** The ids of a call, for the hooks and the log. */
function hookCall(context: SupplyCallContext): HookCall {
  return Object.freeze({
    tenantId: context.tenantId,
    environment: context.environment,
    operation: context.operation,
    requestId: context.requestId,
  });
}

function sourceView(source: Pick<SupplySource, "supplier" | "supplyId">): HookSource {
  return Object.freeze({ supplier: source.supplier, supplyId: source.supplyId });
}

/** The pricing request without the stored payloads, read-only. */
function priceView(query: PriceQuery): PriceRequestView {
  return readOnlyCopy({
    ...query,
    offers: query.offers.map(({ payload: _payload, ...offer }) => offer),
  });
}

/** Computes `make` once, when first asked. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/**
 * A handler's result checked against its row: `undefined` when the handler threw. A result that throws while the
 * engine reads it (a getter of the handler's, say) is outside its row, so it fails the action as a failing hook does
 * and writes the event, rather than escaping the pipeline as an unlogged error.
 */
function checkedOf<T>(ran: Ran, check: (result: unknown) => Checked<T>): Checked<T> | undefined {
  if (ran.kind !== "ran") {
    return undefined;
  }
  try {
    return check(ran.result);
  } catch {
    return { kind: "outside_row" };
  }
}

@Injectable()
export class SupplyEngine {
  private readonly bound: ReadonlyMap<string, readonly HookBinding[]>;

  constructor(
    @Inject(SupplyRegistry) private readonly directory: SourceDirectory,
    @Inject(SUPPLY_HOOK_BINDINGS) bindings: readonly HookBinding[],
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(SupplyEngine.name);
    checkBindings(bindings);
    const bound = new Map<string, HookBinding[]>();
    for (const binding of bindings) {
      const key = pointKey(binding.action, binding.hook);
      bound.set(key, [...(bound.get(key) ?? []), binding]);
    }
    this.bound = bound;
  }

  /** The handlers bound to one hook point, in the order they run. */
  handlersAt(action: SupplyAction, hook: Hook): readonly HookBinding[] {
    return this.bound.get(pointKey(action, hook)) ?? [];
  }

  // ---- Search ----------------------------------------------------------------------------------------------------

  /** Search: every source of the registry that is on, each through its pre-action, step and post-action hooks. */
  async search(context: SupplyCallContext, query: SearchQuery): Promise<SearchAnswer> {
    const { sources } = await this.directory.sources(context.tenantId, context.environment);
    const calls = new Map(sources.map((source) => [source, this.searchCallOf(source)]));
    const call = hookCall(context);
    const queryView = once(() => readOnlyCopy(query));

    const pre = await this.searchPreAction(call, queryView, sources);
    if (pre.kind === "closed") {
      return closedSearch(sources, pre.closing, new Map());
    }

    const answers = new Map<SupplySource, SearchSourceAnswer>();
    const toSend: Array<{ source: SupplySource; search: SearchCall<unknown>; request: unknown }> = [];
    for (const source of sources) {
      if (!pre.value.includes(source)) {
        answers.set(source, { source, outcome: "skipped", reason: "pre_action" });
        continue;
      }
      const search = calls.get(source) as SearchCall<unknown>;
      const preparation = search.prepare(query);
      if (preparation.kind === "problem") {
        return { kind: "problem", source, problem: preparation.problem };
      }
      if (preparation.kind === "skipped") {
        answers.set(source, { source, outcome: "skipped", reason: preparation.reason });
        continue;
      }
      toSend.push({ source, search, request: preparation.request });
    }

    // Every source at once; a source's post-action runs when its answer comes. All settle before the answer.
    const settled = await Promise.allSettled(
      toSend.map(async ({ source, search, request }) => {
        const result = await search.send(context, request);
        // `skipped` is `prepare`'s answer, never a call's.
        if (!isOutcomeOf("search", result.outcome) || (result.outcome as string) === "skipped") {
          throw new Error(`The search of ${JSON.stringify(source.supplier)} answered no search outcome`);
        }
        return { source, result, after: await this.searchPostAction(call, queryView, source, result) };
      }),
    );
    const sent: Array<{
      source: SupplySource;
      result: SearchCallResult;
      after: Applied<SearchSourceAnswer>;
    }> = [];
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
      sent.push(outcome.value);
    }
    const callRecords = new Map(sent.map(({ source, result }) => [source, result.call]));
    const closed = sent.find(({ after }) => after.kind === "closed")?.after;
    if (closed?.kind === "closed") {
      return closedSearch(sources, closed.closing, callRecords);
    }
    for (const { source, after } of sent) {
      if (after.kind === "applied") {
        answers.set(source, after.value);
      }
    }

    const ordered = sources.map((source) => answers.get(source) as SearchSourceAnswer);
    const merged: MergedOffer[] = ordered.flatMap((answer) =>
      answer.outcome === "ok" ? answer.offers.map((offer) => ({ ...offer, source: answer.source })) : [],
    );
    const merge = await this.searchPostMerge(call, queryView, merged);
    if (merge.kind === "closed") {
      return closedSearch(sources, merge.closing, callRecords);
    }
    return { kind: "searched", sources: ordered, offers: merge.value };
  }

  private async searchPreAction(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    sources: readonly SupplySource[],
  ): Promise<Applied<readonly SupplySource[]>> {
    const bindings = this.handlersAt("search", "pre-action");
    if (bindings.length === 0) {
      return { kind: "applied", value: sources };
    }
    const views = sources.map(sourceView);
    let current: readonly HookSource[] = Object.freeze(views);
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), sources: current });
      const ran = await this.runHandler(binding, call, null, input);
      const checked = checkedOf(ran, (result) => checkSearchPreAction(current, result));
      const closing = this.closingOf(binding, call, null, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value]);
      }
    }
    return {
      kind: "applied",
      value: sources.filter((_, index) => current.includes(views[index] as HookSource)),
    };
  }

  /** One source's answer after the post-action hooks, or the closing of the search. */
  private async searchPostAction(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    source: SupplySource,
    result: SearchCallResult,
  ): Promise<Applied<SearchSourceAnswer>> {
    if (result.outcome !== "ok") {
      return applied(
        result.outcome === "empty"
          ? { source, outcome: "empty", unreadable: result.unreadable, call: result.call, dropped: 0 }
          : { source, outcome: result.outcome, error: result.error, call: result.call },
      );
    }
    const bindings = this.handlersAt("search", "post-action");
    if (bindings.length === 0) {
      return applied({ ...result, source, dropped: 0 });
    }
    const view = sourceView(source);
    const given = Object.freeze(result.offers.map(({ offer }) => readOnlyCopy(offer)));
    let current: readonly DeepReadonly<NeutralOffer>[] = given;
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), source: view, offers: current });
      const ran = await this.runHandler(binding, call, view, input);
      const checked = checkedOf(ran, (result) => checkSearchPostAction(current, result));
      const closing = this.closingOf(binding, call, view, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value]);
      }
    }
    // Back to the source's offers: the same payload, and the hooks' reading where they changed a price.
    const offers: SearchedOffer[] = [];
    let next = 0;
    for (const kept of current) {
      // The check made `current` a subsequence of `given`, so each kept offer is found after the one before it.
      while (next < given.length && given[next]?.supplierOfferRef !== kept.supplierOfferRef) {
        next += 1;
      }
      const original = result.offers[next] as SearchedOffer;
      offers.push(kept === given[next] ? original : { payload: original.payload, offer: asOffer(kept) });
      next += 1;
    }
    const dropped = result.offers.length - offers.length;
    return applied(
      offers.length === 0
        ? { source, outcome: "empty", unreadable: result.unreadable, call: result.call, dropped }
        : { ...result, source, offers, dropped },
    );
  }

  /** The merged offers after the post-merge hooks, or the closing of the search. */
  private async searchPostMerge(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    merged: readonly MergedOffer[],
  ): Promise<Applied<readonly MergedOffer[]>> {
    const bindings = this.handlersAt("search", "post-merge");
    if (bindings.length === 0) {
      return applied(merged);
    }
    const sourceViews = new Map<SupplySource, HookSource>();
    const viewOf = (source: SupplySource): HookSource => {
      const known = sourceViews.get(source) ?? sourceView(source);
      sourceViews.set(source, known);
      return known;
    };
    const given: readonly MergedHookOffer[] = Object.freeze(
      merged.map(({ source, offer }) =>
        Object.freeze({ source: viewOf(source), offer: readOnlyCopy(offer) }),
      ),
    );
    let current = given;
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), offers: current });
      const ran = await this.runHandler(binding, call, null, input);
      const checked = checkedOf(ran, (result) => checkPostMerge(current, result));
      const closing = this.closingOf(binding, call, null, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value]);
      }
    }
    const indexOf = new Map(given.map((offer, index) => [offer, index]));
    return applied(current.map((kept) => merged[indexOf.get(kept) as number] as MergedOffer));
  }

  private searchCallOf(source: SupplySource): SearchCall<unknown> {
    const { search } = this.directory.adapter(source.supplier) as RegisteredAdapter & EngineCalls;
    if (typeof search?.prepare !== "function" || typeof search.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no search call`);
    }
    return search;
  }

  // ---- Price -----------------------------------------------------------------------------------------------------

  /** Price (and re-price): the source of the offers' rows, its pre-action and post-action hooks. */
  async price(context: SupplyCallContext, row: RowSource, query: PriceQuery): Promise<PriceCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { price } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof price?.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no price call`);
    }
    const call = hookCall(context);
    const queryView = once(() => priceView(query));

    const pre = await this.refusalPoint("price", call, source, () =>
      Object.freeze({ call, source, query: queryView() }),
    );
    if (pre !== undefined) {
      return { outcome: closedPrice(pre.kind), error: pre.error, call: null };
    }

    const result = await price.send(context, query);
    if (!isOutcomeOf("price", result.outcome)) {
      throw new Error(`The price call of ${JSON.stringify(source.supplier)} answered no price outcome`);
    }
    const bindings = this.handlersAt("price", "post-action");
    if (result.outcome !== "priced" || bindings.length === 0) {
      return result;
    }
    const given = Object.freeze(result.pricedOffer.offers.map(({ parsed }) => readOnlyCopy(parsed)));
    let current: readonly DeepReadonly<NeutralOffer>[] = given;
    for (const binding of bindings) {
      const input = Object.freeze({ call, source, query: queryView(), offers: current });
      const ran = await this.runHandler(binding, call, source, input);
      const checked = checkedOf(ran, (result) => checkPricePostAction(current, result));
      const closing = this.closingOf(binding, call, source, checked);
      if (closing !== undefined) {
        return { outcome: closedPrice(closing.kind), error: closing.error, call: result.call };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value]);
      }
    }
    if (current.every((offer, index) => offer === given[index])) {
      return result;
    }
    const pricedOffer: NeutralPricedOffer = {
      ...result.pricedOffer,
      offers: result.pricedOffer.offers.map((offer, index) =>
        current[index] === given[index]
          ? offer
          : { ...offer, parsed: asOffer(current[index] as NeutralOffer) },
      ),
    };
    return { ...result, pricedOffer };
  }

  // ---- Booking actions -------------------------------------------------------------------------------------------

  /** A booking action: the source of the booking's row, the action's hook points and the adapter's step. */
  async run<A extends BookingAction>(
    action: A,
    context: SupplyCallContext,
    row: RowSource,
    request: BookingRequest,
  ): Promise<BookingAnswer<A>> {
    const { source, adapter } = routeByRow(this.directory, row);
    const step = (adapter as RegisteredAdapter & EngineCalls).steps?.[action];
    if (typeof step !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no step for ${action}`);
    }
    const policy = ACTION_POLICIES[action];
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(request));

    if (policy.hooks["pre-action"] === "refuse") {
      const closing = await this.refusalPoint(action as "createOrder", call, source, () =>
        Object.freeze({ call, action, source, request: requestView() }),
      );
      if (closing !== undefined) {
        return { outcome: closedOutcome(action, closing.kind), error: closing.error };
      }
    } else if (policy.hooks["pre-action"] === "observe") {
      await this.observe(action, "pre-action", call, source, () =>
        Object.freeze({ call, action, source, request: requestView() }),
      );
    }

    const answer = await step(context, request);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The ${action} step of ${JSON.stringify(source.supplier)} answered no ${action} outcome`,
      );
    }

    if (policy.hooks["post-action"] === "observe") {
      await this.observe(action, "post-action", call, source, () =>
        Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
      );
    }
    return answer;
  }

  // ---- Hook points -----------------------------------------------------------------------------------------------

  /** A pre-action point that may refuse only (Price, Create order): the closing, or `undefined` to go on. */
  private async refusalPoint(
    action: "price" | "createOrder",
    call: HookCall,
    source: HookSource,
    input: () => object,
  ): Promise<Closing | undefined> {
    for (const binding of this.handlersAt(action, "pre-action")) {
      const ran = await this.runHandler(binding, call, source, input());
      const closing = this.closingOf(binding, call, source, checkedOf(ran, checkRefusal));
      if (closing !== undefined) {
        return closing;
      }
    }
    return undefined;
  }

  /** An observing point: every handler runs with the read-only input; what it returns is never read. */
  private async observe(
    action: SupplyAction,
    hook: Hook,
    call: HookCall,
    source: HookSource,
    input: () => object,
  ): Promise<void> {
    for (const binding of this.handlersAt(action, hook)) {
      await this.runHandler(binding, call, source, input());
    }
  }

  /** Runs one handler; a handler that throws is logged as a failing hook. */
  private async runHandler(
    binding: HookBinding,
    call: HookCall,
    source: HookSource | null,
    input: object,
  ): Promise<Ran> {
    try {
      // Each binding's input type is its point's; the callers build the input of the binding's point.
      const result: unknown = await (binding.run as unknown as (input: object) => unknown)(input);
      return { kind: "ran", result };
    } catch {
      this.hookFailed(binding, call, source, "threw");
      return { kind: "threw" };
    }
  }

  /**
   * What a handler's checked result does: `undefined` to go on (no change, or a change the caller applies), or the
   * closing of the action (a refusal; a handler that threw, `checked` undefined, or answered outside its row).
   */
  private closingOf(
    binding: HookBinding,
    call: HookCall,
    source: HookSource | null,
    checked: Checked<unknown> | undefined,
  ): Closing | undefined {
    if (checked === undefined) {
      return { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") };
    }
    if (checked.kind === "refused") {
      return { kind: "refused", error: checked.error };
    }
    if (checked.kind === "outside_row") {
      this.hookFailed(binding, call, source, "outside_row");
      return { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") };
    }
    return undefined;
  }

  /** The one error event of a failing hook: ids and names only (see the file header). */
  private hookFailed(
    binding: HookBinding,
    call: HookCall,
    source: HookSource | null,
    failure: HookFailure,
  ): void {
    this.logger.error(
      {
        hook: binding.hook,
        action: binding.action,
        source: source?.supplier ?? null,
        supplyId: source?.supplyId ?? null,
        handler: binding.name,
        failure,
        closed: ACTION_POLICIES[binding.action].onHookFailure === "fail_closed",
        tenantId: call.tenantId,
        environment: call.environment,
        operation: call.operation,
      },
      HOOK_FAILED_EVENT,
    );
  }
}

/** The outcome of the table's "Closed as" for `action` (actions.ts). */
function closedOutcome<A extends SupplyAction>(action: A, kind: Closing["kind"]): OutcomeOf<A> {
  const { closedAs } = ACTION_POLICIES[action];
  if (closedAs === null) {
    throw new Error(`No hook closes ${action}`);
  }
  return closedAs[kind];
}

/**
 * A search refused or failed closed: every source of the registry answers the table's outcome (`failed`) with the
 * closing's error and the call record of its call, if it was called; no offer is served.
 */
function closedSearch(
  sources: readonly SupplySource[],
  closing: Closing,
  calls: ReadonlyMap<SupplySource, SupplyCallRecord | null>,
): SearchAnswer {
  const outcome = closedOutcome("search", closing.kind);
  if (outcome !== "failed" && outcome !== "timed_out") {
    throw new Error(`A closed search answers failed, not ${outcome}`);
  }
  return {
    kind: "searched",
    sources: sources.map((source) => ({
      source,
      outcome,
      error: closing.error,
      call: calls.get(source) ?? null,
    })),
    offers: [],
  };
}

/** The outcome of a closed Price: the table never closes it as `priced`. */
function closedPrice(kind: Closing["kind"]): Exclude<OutcomeOf<"price">, "priced"> {
  const outcome = closedOutcome("price", kind);
  if (outcome === "priced") {
    throw new Error("A closed price answers no offer");
  }
  return outcome;
}
