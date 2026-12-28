// The hooks' inputs, results and handlers (OBE-114; multi-supplier plan §4.3, the hook table; OADR-0019 items 4, 11,
// 14 and 16). A handler is code bound to one hook point of one action; it gets a read-only input and answers a result
// that the engine checks against the action's row (actions.ts) before it applies it (checks.ts).
//
//   Point                     Input                                     Result the engine may apply
//   search, pre-action        the query, the sources it would call      fewer sources, or a refusal
//   search, post-action       one source's offers (neutral)             fewer offers, or other prices
//   search, post-merge        the merged offers of every source         fewer offers, in any order
//   price, pre-action         the pricing request, without payloads     a refusal
//   price, post-action        the confirmed offers (neutral)            other prices, or a refusal (an offer dropped)
//   createOrder, pre-action   the request                               a refusal
//   five actions, pre-action  the request                               nothing: it observes
//   five actions, post-action the request and the outcome               nothing: it observes
//
// 2026-11-30 (OBE-121): an upsell runs the handlers of the two points of Price, with Price's inputs and results: at
// pre-action the offers to upsell and the card hints as a pricing request without payloads, at post-action the
// readable offers of the upsell answer (supply-engine.ts, "Upsell through the engine"). The call's `operation` is
// `flights.upsell`; no point is added and no handler is registered for it.
//
// Every input is a frozen copy: a handler that writes to it throws, which is a failing hook. Inputs hold neutral data
// and ids only: no supplier payload, no signal, no secret. A refusal carries the public error the action answers, and
// never a rule's content.
//
// Handlers are code: nothing from a tenant or from staff is stored or run (A2; plan §4.3). This task binds none
// (`NO_HOOK_BINDINGS`; supply-engine.module.ts), so no request changes; the handlers of OBE-190 to OBE-193 are bound
// in the fixed order of plan §4.3 (supplier selection, carrier rules, price rules, removal of duplicates, limits), and
// the engine runs the handlers of one point in the order they are bound. A binding at a point whose power is `none`
// stops the start (`checkBindings`). 2026-11-30 (OBE-117): the removal of duplicates and the limits run inside the
// merge (merge.ts), at the post-merge point and before the handlers bound there; they are no binding.
//
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the names and shapes below (`HookCall`, `HookSource`, `HookRefusal`, the input and result of each point,
// `HookBinding` with its `name`, the token `SUPPLY_HOOK_BINDINGS`), the observing post-action input of the outcome
// alone, and a bad binding as a plain `Error` at the start. 2026-11-29: accepted with the owner's go for wave 75 ("keep
// the proposals").
//
// 2026-12-02 (OBE-190): the first handler is bound. `SupplyEngineModule` (the API's) binds the supplier selection of
// src/supply/rules/supplier-selection.ts at the pre-action point of Search, first of the fixed order; its worker twin
// `SupplyEngineWorkerModule` keeps `NO_HOOK_BINDINGS`, since Search runs in the API only. A pre-action handler of
// Search may name, beside the sources it keeps, the reason of each source it removes (`reasons`): the id and version
// of the rule that removed it, `rule:<id>@<version>` (`PreActionSkipReason`), which the search's
// `flight_search_sources` row keeps as its skip reason in place of the engine's `pre_action`. A reason is checked
// against its pattern (checks.ts), so no other text, and never a rule's content, reaches the row. Proposed (lead), made
// after the owner's go for wave 79 and named in the wave's report, where the owner may change it: the member `reasons`,
// `HookSkip`, `PreActionSkipReason` and `PRE_ACTION_SKIP_REASON`, and the text `rule:<id>@<version>`. 2026-12-02:
// accepted with the owner's go for wave 80.
//
// 2026-12-02 (OBE-191): the second handler is bound. `SupplyEngineModule` binds the carrier rules of
// src/supply/rules/carrier-rules.ts after the supplier selection, at the post-action points of Search (it drops the
// offers a Velexis rule blocks) and of Price (a refusal, `409 SOLD_OUT`, when a rule blocks a confirmed offer). The
// inputs and results of both points stay as OBE-114 made them; the handler reads the source of the input (`source`)
// and its offers.
//
// 2026-12-08 (OBE-193): the rules for the deadlines, the shares, the preferred source and the minimum saving are no
// binding either: the engine's optional settings resolver (`SearchSettingsResolver`, supply-engine.ts) answers them once
// per search, before the fan-out, and the merge applies the shares and the preferred source at the post-merge point,
// before the handlers bound there. No point, input or result here changes.
//
// 2026-12-19 (OBE-192): the third handler is bound. `SupplyEngineModule` binds the price rules of
// src/supply/rules/price-rules.ts after the carrier rules, at the post-action points of Search and of Price (so for the
// upsell and the extras catalogue too). A post-action result of Search and of Price may name, beside `offers`, the rule
// applied to each offer whose price it changed (`rules`, a list of `{ supplierOfferRef, rule }`), in the text of
// OBE-190's reasons (`rule:<id>@<version>`, `AppliedPriceRule`), checked as the pre-action reasons are (checks.ts): an
// offer not kept, one whose price the result did not change, one named twice or a rule of another text is outside the
// row. The engine answers the rule, with the source's own `grandTotal`, beside each such offer (`priceRule`), and the
// services store the adjustment and the pins from it; neither the rule nor the amount reaches an answer. Proposed
// (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it: the
// member `rules`, `HookPriceRule` and `AppliedPriceRule`.
// 2026-12-21: accepted with the owner's go for wave 91.
import type { AppError } from "@velexis/errors";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import type {
  NeutralOffer,
  OutcomeOf,
  PriceOffer,
  PriceQuery,
  SearchQuery,
  SupplyAction,
} from "../interface";
import {
  ACTION_POLICIES,
  isHook,
  isSupplyAction,
  type BookingAction,
  type Hook,
  type ObservedAction,
} from "./actions";

/** A value and everything it holds, read-only. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends ReadonlyArray<infer E>
    ? ReadonlyArray<DeepReadonly<E>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/** Who asks: ids only, never a body, a token or personal data. */
export interface HookCall {
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  /** The use case or SDK method (`flights.search`). */
  readonly operation: string;
  readonly requestId: string;
}

/**
 * A supply source as a hook sees it: its supplier and its supply id (`null` until OBE-146 gives sources one;
 * 2026-11-30, wave-76 records: since OBE-146 every source the registry answers has one, and `null` stays for a source
 * built from a row without one, as `SupplySource.supplyId` says).
 */
export interface HookSource {
  readonly supplier: string;
  readonly supplyId: string | null;
}

/** A hook's refusal: the public error the action answers. It names no rule, condition or amount of a rule. */
export interface HookRefusal {
  readonly refuse: AppError;
}

/** What a booking action asks its adapter (phase E types each action's request; until then the engine reads none). */
export type BookingRequest = Readonly<Record<string, unknown>>;

/** The pricing request as a hook sees it: the offers without their stored payloads. */
export type PriceRequestView = DeepReadonly<
  Omit<PriceQuery, "offers"> & { readonly offers: ReadonlyArray<Omit<PriceOffer, "payload">> }
>;

// ---- Inputs and results --------------------------------------------------------------------------------------------

export interface SearchPreActionInput {
  readonly call: HookCall;
  readonly query: DeepReadonly<SearchQuery>;
  /** The sources the search would call, in the registry's order. */
  readonly sources: readonly HookSource[];
}
/**
 * Why a pre-action handler of Search removed a source (OBE-190; see the file header): the id and version of the rule
 * that removed it.
 */
export type PreActionSkipReason = `rule:${string}@${number}`;

/** The pattern of a `PreActionSkipReason`: `rule:`, a prefixed ULID (conventions §1), `@` and a version from 1. */
export const PRE_ACTION_SKIP_REASON = /^rule:[a-z]{2,4}_[0-9A-HJKMNP-TV-Z]{26}@[1-9][0-9]{0,9}$/;

/** A source a pre-action handler removed, with its reason. */
export interface HookSkip {
  readonly source: HookSource;
  readonly reason: PreActionSkipReason;
}

/**
 * The rule a post-action handler of Search or Price applied to an offer whose price it changed (OBE-192; see the file
 * header): its id and version, in the text and pattern of `PreActionSkipReason`.
 */
export type AppliedPriceRule = PreActionSkipReason;

/** An offer whose price a post-action handler changed, by its supplier offer reference, with the rule applied. */
export interface HookPriceRule {
  readonly supplierOfferRef: string;
  readonly rule: AppliedPriceRule;
}

/**
 * Nothing (no change), the sources to keep (some of the input's, the same objects) with the reason of each source it
 * removes (`reasons`, optional: a removed source without one keeps the engine's `pre_action`), or a refusal.
 */
export type SearchPreActionResult =
  | undefined
  | { readonly sources: readonly HookSource[]; readonly reasons?: readonly HookSkip[] }
  | HookRefusal;

export interface SearchPostActionInput {
  readonly call: HookCall;
  readonly query: DeepReadonly<SearchQuery>;
  readonly source: HookSource;
  /** The source's offers in the order of its answer. */
  readonly offers: readonly DeepReadonly<NeutralOffer>[];
}
/**
 * Nothing, or the offers to keep in their order, each the same offer with at most another `price`, with the rule
 * applied to each offer whose price it changed (`rules`, optional; OBE-192).
 */
export type SearchPostActionResult =
  | undefined
  | { readonly offers: readonly DeepReadonly<NeutralOffer>[]; readonly rules?: readonly HookPriceRule[] };

/** One offer of the merged list, with its source. */
export interface MergedHookOffer {
  readonly source: HookSource;
  readonly offer: DeepReadonly<NeutralOffer>;
}

export interface SearchPostMergeInput {
  readonly call: HookCall;
  readonly query: DeepReadonly<SearchQuery>;
  /** Every source's kept offers: the sources in the registry's order, each source's in the order of its answer. */
  readonly offers: readonly MergedHookOffer[];
}
/** Nothing, or the merged offers to keep, in any order: some of the input's, the same objects. */
export type SearchPostMergeResult = undefined | { readonly offers: readonly MergedHookOffer[] };

export interface PricePreActionInput {
  readonly call: HookCall;
  readonly source: HookSource;
  readonly query: PriceRequestView;
}
/** Nothing, or a refusal. */
export type RefusalResult = undefined | HookRefusal;

export interface PricePostActionInput {
  readonly call: HookCall;
  readonly source: HookSource;
  readonly query: PriceRequestView;
  /** The confirmed offers, in the order of the request. */
  readonly offers: readonly DeepReadonly<NeutralOffer>[];
}
/**
 * Nothing, every offer in its order with at most another `price` (with the rule applied to each offer whose price it
 * changed, `rules`, optional; OBE-192), or a refusal (an offer that may not be sold).
 */
export type PricePostActionResult =
  | undefined
  | { readonly offers: readonly DeepReadonly<NeutralOffer>[]; readonly rules?: readonly HookPriceRule[] }
  | HookRefusal;

export interface BookingHookInput<A extends BookingAction> {
  readonly call: HookCall;
  readonly action: A;
  readonly source: HookSource;
  readonly request: DeepReadonly<BookingRequest>;
}

export interface BookingPostActionInput<A extends BookingAction> extends BookingHookInput<A> {
  readonly outcome: OutcomeOf<A>;
}

// ---- Handlers ------------------------------------------------------------------------------------------------------

type MaybePromise<T> = T | Promise<T>;

interface Binding<H extends Hook, A extends SupplyAction, I, R> {
  /** The handler's name, for the log (`supply.hook_failed`): code, never a rule's content. */
  readonly name: string;
  readonly hook: H;
  readonly action: A;
  readonly run: (input: I) => MaybePromise<R>;
}

/** An observing handler of one of the five "observe only" actions: what it returns is never applied. */
type ObservingBinding = {
  [A in ObservedAction]:
    | Binding<"pre-action", A, BookingHookInput<A>, void>
    | Binding<"post-action", A, BookingPostActionInput<A>, void>;
}[ObservedAction];

/** A handler bound to one hook point of one action: only the points of the table, with the input and result above. */
export type HookBinding =
  | Binding<"pre-action", "search", SearchPreActionInput, SearchPreActionResult>
  | Binding<"post-action", "search", SearchPostActionInput, SearchPostActionResult>
  | Binding<"post-merge", "search", SearchPostMergeInput, SearchPostMergeResult>
  | Binding<"pre-action", "price", PricePreActionInput, RefusalResult>
  | Binding<"post-action", "price", PricePostActionInput, PricePostActionResult>
  | Binding<"pre-action", "createOrder", BookingHookInput<"createOrder">, RefusalResult>
  | ObservingBinding;

/** Injection token of the bound handlers (`readonly HookBinding[]`). */
export const SUPPLY_HOOK_BINDINGS = "SUPPLY_HOOK_BINDINGS";

/**
 * The handlers this task binds: none (step 6), so no request changes. 2026-12-02 (OBE-190): the worker's engine module
 * binds these; the API's binds the supplier selection (supply-engine.module.ts). 2026-12-02 (OBE-191): and the carrier
 * rules after it. 2026-12-19 (OBE-192): and the price rules after those.
 */
export const NO_HOOK_BINDINGS: readonly HookBinding[] = Object.freeze([]);

/**
 * Checks every binding against the table: a known action and hook, a point whose power is not `none`, a name and a
 * function. A bad binding is a programming error and stops the start.
 */
export function checkBindings(bindings: readonly HookBinding[]): void {
  for (const binding of bindings as readonly unknown[]) {
    const { name, hook, action, run } = (binding ?? {}) as Partial<Record<keyof HookBinding, unknown>>;
    if (!isSupplyAction(action) || !isHook(hook)) {
      throw new Error(`A hook handler is bound to an unknown point: ${JSON.stringify({ hook, action })}`);
    }
    if (ACTION_POLICIES[action].hooks[hook] === "none") {
      throw new Error(`No handler may be bound to the ${hook} hook of ${action}`);
    }
    if (typeof name !== "string" || name === "" || typeof run !== "function") {
      throw new Error(`The handler bound to the ${hook} hook of ${action} needs a name and a function`);
    }
  }
}
