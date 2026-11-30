// The supply rules (OBE-189; multi-supplier plan §4.3; A2 and A20): the rule model with its fixed lists and bounds,
// its parser and its matcher, pure and without a supplier's name. Nothing binds them to the engine yet: the handlers
// of OBE-190 to OBE-193 do, and PBE-088's reader hands the parser the stored rules.
export {
  AMOUNT_PATTERN,
  CONDITION_CODES,
  CONDITION_FIELDS,
  CONDITION_RANGE_FIELDS,
  CURRENCY_PATTERN,
  EFFECT_HOOKS,
  PERCENTAGE_PATTERN,
  RULE_BOUNDS,
  RULE_FIELDS,
  RULE_ID_PATTERN,
  RULE_REQUIRED_FIELDS,
  SAVING_PATTERN,
  SUPPLY_EFFECTS,
  SUPPLY_ID_PATTERN,
  type ConditionRangeField,
  type RefusedSupplyRule,
  type RuleAmount,
  type SupplyConditions,
  type SupplyEffect,
  type SupplyEffectKind,
  type SupplyRule,
  type SupplyRuleFacts,
  type SupplyRuleFactsInput,
} from "./supply-rules.types";
export {
  effectFitsHook,
  parseSupplyRule,
  parseSupplyRules,
  type ParsedSupplyRules,
  type SupplyRuleParseResult,
} from "./supply-rule-parser";
export { conditionsMatch, matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
