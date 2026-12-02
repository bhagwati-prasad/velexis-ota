// The compile-time tie of the rule model's lists to the platform's contract (PBE-088 step 5; platform-contract.ts):
// `pnpm typecheck` compiles this file, so each `@ts-expect-error` below proves that a value on one side alone fails the
// tie, and the test proves the three ties of the real lists hold.
import type { components } from "@velexis/api-types/platform";
import { describe, expect, it } from "vitest";
import { HOOKS } from "../engine/actions";
import type { SameValues, SupplyRuleContractTie, Tie } from "./platform-contract";
import { CONDITION_FIELDS, SUPPLY_EFFECTS } from "./supply-rules.types";

type Schemas = components["schemas"];

// Each case below is one list with a value on one side alone; `Tie` refuses its `false`, which `@ts-expect-error` needs.
type ModelOnlyHooks = SameValues<(typeof HOOKS)[number] | "post-ticketing", Schemas["SupplyRuleHook"]>;
type ContractOnlyHooks = SameValues<"pre-action" | "post-action", Schemas["SupplyRuleHook"]>;
type ModelOnlyEffects = SameValues<
  (typeof SUPPLY_EFFECTS)[number] | "set_fee",
  keyof Schemas["SupplyRuleEffect"]
>;
type MissingConditions = SameValues<"origins" | "supplyIds", keyof Schemas["SupplyRuleConditions"]>;
// @ts-expect-error a hook on the model's side alone
export type ModelOnlyHook = Tie<ModelOnlyHooks>;
// @ts-expect-error a hook on the contract's side alone
export type ContractOnlyHook = Tie<ContractOnlyHooks>;
// @ts-expect-error an effect on the model's side alone
export type ModelOnlyEffect = Tie<ModelOnlyEffects>;
// @ts-expect-error condition fields missing on the model's side
export type MissingCondition = Tie<MissingConditions>;

describe("the rule model's lists and the platform's contract (PBE-088 step 5)", () => {
  it("[PBE-088] holds the same hooks, effects and condition fields as the generated platform types", () => {
    // Compiles only while each tie holds (platform-contract.ts).
    const tie: SupplyRuleContractTie = [true, true, true];
    expect(tie).toEqual([true, true, true]);
    // The runtime lists the types come from.
    expect([...HOOKS]).toEqual(["pre-action", "post-action", "post-merge"]);
    expect([...SUPPLY_EFFECTS].sort()).toEqual([
      "adjust_price",
      "block_carrier",
      "exclude_source",
      "prefer_source",
      "set_deadline",
      "set_share",
    ]);
    expect(CONDITION_FIELDS).toHaveLength(15);
  });
});
