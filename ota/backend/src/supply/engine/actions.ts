// The engine's action table (OBE-114; multi-supplier plan §4.1, its action table and column "Hooks", and §4.3, the
// hook table and its last bullet; OADR-0019 items 8, 11 and 14). One table in code drives the pipeline of
// supply-engine.ts: per action, its outcome set (interface/outcomes.ts), how it is routed, what each hook may do there,
// what a failing hook does to it, and the outcome it answers when a hook refuses it or fails it closed.
//
//   Action            Routing        pre-action  post-action  post-merge  A failing hook   Closed as (refused, failed)
//   search            every source   change      change       change      fails it closed  failed, failed
//   price             the row's      change      change       none        fails it closed  refused, unavailable
//   createOrder       the row's      refuse      none         none        fails it closed  not_sent, not_sent
//   findOrder         the row's      none        none         none        (no hook runs)   -
//   checkPayable      the row's      observe     observe      none        the action goes on  -
//   requestTicketing  the row's      observe     observe      none        the action goes on  -
//   readOrder         the row's      observe     observe      none        the action goes on  -
//   cancelOrRelease   the row's      observe     observe      none        the action goes on  -
//   serviceRequest    the row's      observe     observe      none        the action goes on  -
//   updateOrder       the row's      observe     observe      none        the action goes on  -
//
// What a power allows (the hook table of §4.3; hooks.ts types each input and result, and checks.ts checks each
// result against its row):
// - `change`: pre-action may remove a source or refuse the action, never add a source or change travellers, dates or
//   amounts; post-action may drop offers or adjust a price, never change flights; post-merge may remove offers
//   (duplicates, shares, the limit), never change a price. On Price, whose one source is the row's, removing that
//   source is refusing the action, so its pre-action may refuse only; its post-action drops an offer by refusing.
// - `refuse`: the handlers get read-only inputs and may refuse the action; nothing else they return is applied
//   (Create order: "pre may refuse"; ADR-0030 question 17, answered with the owner's go for wave 74).
// - `observe`: the handlers get read-only inputs, and nothing they return is applied ("observe only").
// - `none`: the action has no such hook point, and no handler can be bound there.
// Upsell is no row: it takes the hooks of Price (OBE-121; the lead's ruling S14), and supply-engine.ts runs them.
//
// The money and servicing actions are every action but Search and Price (`money`): there no hook changes an amount,
// a traveller or the supplier (`money-hooks-cannot-mutate`). A failing hook fails the action closed only where a hook
// may refuse it: Search, Price and Create order (`hook-failure-fails-closed`); on the six others the action goes on
// (`hook-failure-never-blocks-servicing`). actions.test.ts pins the table against the plan's column and bullet.
//
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the hook names as code values ("pre-action", "post-action", "post-merge"), the four powers and their names, the
// observing post-action of the five "observe only" actions, and the column "Closed as" (a refused or failed-closed
// Search answers `failed` for each of its sources, Price `refused` or `unavailable`, Create order `not_sent`, which
// is true: nothing left the process). 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
//
// 2026-12-09 (OBE-137): Update order (interface/outcomes.ts), the change of an order's contact and traveller details,
// is a tenth row after the plan's nine: routed by its row, its hooks observe only (the plan's "observe only", as the
// block's step 1 asks), a failing hook never stops it (`hook-failure-never-blocks-servicing`), and it is a money and
// servicing action. The go for wave 83 accepts the row's hook policy (the block's note of 2026-11-25).
import { ACTION_OUTCOMES, SUPPLY_ACTIONS, type OutcomeOf, type SupplyAction } from "../interface";

/** The three hooks (OADR-0019 items 4 and 16), in the order the pipeline runs them. */
export const HOOKS = Object.freeze(["pre-action", "post-action", "post-merge"] as const);
export type Hook = (typeof HOOKS)[number];

/** What a hook point may do (see the file header). */
export const HOOK_POWERS = Object.freeze(["none", "observe", "refuse", "change"] as const);
export type HookPower = (typeof HOOK_POWERS)[number];

/** How an action finds its sources: every source of the registry (Search) or the one its caller read from a row. */
export type Routing = "every_source" | "row_source";

/** What a failing hook does to the action. */
export type HookFailurePolicy = "fail_closed" | "go_on";

/** One row of the table. */
export interface ActionPolicy<A extends SupplyAction> {
  readonly outcomes: (typeof ACTION_OUTCOMES)[A];
  readonly routing: Routing;
  readonly hooks: Readonly<Record<Hook, HookPower>>;
  readonly onHookFailure: HookFailurePolicy;
  /**
   * The outcome the action answers when a hook refuses it and when a hook fails it closed; `null` where no hook may
   * refuse it and a failing hook never stops it.
   */
  readonly closedAs: { readonly refused: OutcomeOf<A>; readonly failed: OutcomeOf<A> } | null;
  /** A money or servicing action: its hooks get read-only inputs and change no amount, traveller or supplier. */
  readonly money: boolean;
}

/**
 * The actions whose step has no member in the adapter interface yet (phase E adds them): all but Search and Price.
 * 2026-11-29 (OBE-134): Read order has its member since (`readOrder`, run by the engine's `readOrder`); it stays in
 * this list, the money and servicing actions of the table, and `run` still takes an adapter's step for it.
 * 2026-11-30 (OBE-136): so has Cancel or release (`cancelOrRelease`, run by the engine's `cancelOrRelease`), which
 * stays in this list for the same reasons.
 * 2026-12-01 (OBE-135): so has Find order (`findOrder`, run by the engine's `findOrder`), which stays in this list too.
 * 2026-12-01 (OBE-139): so has Service request, an optional member (`serviceRequest`, run by the engine's
 * `serviceRequest` with this table's observing row), which stays in this list too.
 * 2026-12-08 (OBE-132): so has Request ticketing (`requestTicketing`, run by the engine's `requestTicketing` with this
 * table's observing row), which stays in this list too.
 * 2026-12-08 (OBE-142): so has Check payable (`checkPayable`, run by the engine's `checkPayable` with this table's
 * observing row), which stays in this list too.
 * 2026-12-09 (OBE-137): so has Update order, an optional member (`updateOrder`, run by the engine's `updateOrder` with
 * this table's observing row), which joins this list.
 */
export const BOOKING_ACTIONS = Object.freeze([
  "createOrder",
  "findOrder",
  "checkPayable",
  "requestTicketing",
  "readOrder",
  "cancelOrRelease",
  "serviceRequest",
  "updateOrder",
] as const satisfies readonly SupplyAction[]);
export type BookingAction = (typeof BOOKING_ACTIONS)[number];

/** The booking actions whose hooks only observe. */
export type ObservedAction = Exclude<BookingAction, "createOrder" | "findOrder">;

const OBSERVED: Readonly<Record<Hook, HookPower>> = Object.freeze({
  "pre-action": "observe",
  "post-action": "observe",
  "post-merge": "none",
});

function observed<A extends ObservedAction>(action: A): ActionPolicy<A> {
  return Object.freeze({
    outcomes: ACTION_OUTCOMES[action],
    routing: "row_source",
    hooks: OBSERVED,
    onHookFailure: "go_on",
    closedAs: null,
    money: true,
  });
}

/** The action table (see the file header). */
export const ACTION_POLICIES: { readonly [A in SupplyAction]: ActionPolicy<A> } = Object.freeze({
  search: Object.freeze({
    outcomes: ACTION_OUTCOMES.search,
    routing: "every_source",
    hooks: Object.freeze({ "pre-action": "change", "post-action": "change", "post-merge": "change" }),
    onHookFailure: "fail_closed",
    closedAs: Object.freeze({ refused: "failed", failed: "failed" }),
    money: false,
  }),
  price: Object.freeze({
    outcomes: ACTION_OUTCOMES.price,
    routing: "row_source",
    hooks: Object.freeze({ "pre-action": "change", "post-action": "change", "post-merge": "none" }),
    onHookFailure: "fail_closed",
    closedAs: Object.freeze({ refused: "refused", failed: "unavailable" }),
    money: false,
  }),
  createOrder: Object.freeze({
    outcomes: ACTION_OUTCOMES.createOrder,
    routing: "row_source",
    hooks: Object.freeze({ "pre-action": "refuse", "post-action": "none", "post-merge": "none" }),
    onHookFailure: "fail_closed",
    closedAs: Object.freeze({ refused: "not_sent", failed: "not_sent" }),
    money: true,
  }),
  findOrder: Object.freeze({
    outcomes: ACTION_OUTCOMES.findOrder,
    routing: "row_source",
    hooks: Object.freeze({ "pre-action": "none", "post-action": "none", "post-merge": "none" }),
    onHookFailure: "go_on",
    closedAs: null,
    money: true,
  }),
  checkPayable: observed("checkPayable"),
  requestTicketing: observed("requestTicketing"),
  readOrder: observed("readOrder"),
  cancelOrRelease: observed("cancelOrRelease"),
  serviceRequest: observed("serviceRequest"),
  updateOrder: observed("updateOrder"),
});

/** True when `value` is an action of the table. */
export function isSupplyAction(value: unknown): value is SupplyAction {
  return typeof value === "string" && (SUPPLY_ACTIONS as readonly string[]).includes(value);
}

/** True when `value` is a hook. */
export function isHook(value: unknown): value is Hook {
  return typeof value === "string" && (HOOKS as readonly string[]).includes(value);
}

/** True when `outcome` is one of `action`'s outcomes. */
export function isOutcomeOf<A extends SupplyAction>(action: A, outcome: unknown): outcome is OutcomeOf<A> {
  return typeof outcome === "string" && (ACTION_OUTCOMES[action] as readonly string[]).includes(outcome);
}
