// The supply rules (OBE-189; multi-supplier plan §4.3; A2 and A20): the rule model with its fixed lists and bounds,
// its parser and its matcher, pure and without a supplier's name. Nothing binds them to the engine yet: the handlers
// of OBE-190 to OBE-193 do. Since PBE-088 the folder also holds the reader of Velexis's supply rules
// (velexis-rules.reader.ts), its one part that reads (the platform cache), which hands the parser the stored rules,
// and the compile-time tie of the model's lists to the platform's contract (platform-contract.ts). 2026-12-02
// (OBE-190): and the first handler, the supplier selection (supplier-selection.ts), which the API's engine binds at the
// pre-action point of Search; the handlers of OBE-191 to OBE-193 follow. 2026-12-02 (OBE-191): and the carrier rules
// (carrier-rules.ts), which the API's engine binds at the post-action points of Search and of Price, with the functions
// both handlers share (shared-facts.ts: a source's owner and a calendar date). 2026-12-08 (OBE-193): and the settings
// resolver (search-settings.ts), which the API's engine asks once per search for the deadlines, the shares, the
// preferred source and the minimum saving that rules set; it is no hook binding. 2026-12-19 (OBE-192): and the price
// rules (price-rules.ts), which the API's engine binds after the carrier rules at the post-action points of Search and
// of Price: a Velexis rule with the effect `adjust_price` turns the supplier's net price of a Velexis source's offer into
// the OTA's cost price.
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
export type { SameValues, SupplyRuleContractTie, Tie } from "./platform-contract";
export { VelexisSupplyRulesReader } from "./velexis-rules.reader";
export { ruleSkipReason, searchRuleCodes, SUPPLIER_SELECTION, SupplierSelection } from "./supplier-selection";
export { CARRIER_RULES, CarrierRules, offerRuleCodes, PRICED_OFFER_LOADS } from "./carrier-rules";
export { PRICE_RULES, PriceRules, priceAdjustmentOf } from "./price-rules";
export { calendarDate, velexisSupplyIdOf, type SourceOwnerReads } from "./shared-facts";
export {
  resolveSearchSettings,
  SEARCH_SETTINGS,
  SearchSettingsRules,
  type SearchSettingsFacts,
  type SettingsSource,
} from "./search-settings";
