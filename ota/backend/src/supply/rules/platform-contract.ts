// The compile-time tie between the rule model of this folder (OBE-189) and the platform's contract (PBE-088 step 5):
// the closed lists of PBE-089's schemas in packages/api-types/src/generated/platform.ts, whose descriptions say
// "PBE-088 ties the two", must hold the same values as the model's lists, or `pnpm typecheck` fails. Three lists:
//   - the hooks: `HOOKS` of supply/engine/actions.ts (OBE-114), imported and not changed, and `SupplyRuleHook`;
//   - the effects: `SUPPLY_EFFECTS` (`SupplyEffectKind`) and the keys of `SupplyRuleEffect`;
//   - the condition fields: the "any of" lists of the markup scope (`ScopeListField`, from `SCOPE_LIST_FIELDS`) and the
//     range fields (`ConditionRangeField`, from `CONDITION_RANGE_FIELDS`), which together make `CONDITION_FIELDS`,
//     and the keys of `SupplyRuleConditions`. `CONDITION_FIELDS` itself is typed `readonly string[]`, so the tie reads
//     the two lists it is built from.
// A value on one side alone fails the tie in either direction (`SameValues`). The backends share no code (PBE-089 step
// 3); `packages/db` types the stored hook as text and the conditions and the effect as JSON, so the tie is with the API
// contract, which takes and answers the same lists. No generated file changes. Proposed (lead), made after the
// owner's go for wave 78 and named in the wave's report, where the owner may change it: this file's name and the
// names of its types. 2026-12-02: accepted with the owner's go for wave 79.
import type { components } from "@velexis/api-types/platform";
import type { ScopeListField } from "../../pricing/pricing.types";
import type { HOOKS } from "../engine/actions";
import type { ConditionRangeField, SupplyEffectKind } from "./supply-rules.types";

type Schemas = components["schemas"];

/** `true` when the two unions hold the same values, `false` when one holds a value the other does not. */
export type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Compiles only for `true`. */
export type Tie<T extends true> = T;

/** The three ties; the type check fails while one of them is `false`. */
export type SupplyRuleContractTie = readonly [
  hooks: Tie<SameValues<(typeof HOOKS)[number], Schemas["SupplyRuleHook"]>>,
  effects: Tie<SameValues<SupplyEffectKind, keyof Schemas["SupplyRuleEffect"]>>,
  conditionFields: Tie<
    SameValues<ScopeListField | ConditionRangeField, keyof Schemas["SupplyRuleConditions"]>
  >,
];
