// The settings of a search that stored rules set (OBE-193; multi-supplier plan §3, A17 and A18, §4.3 and §7, plan key
// E8-07; ADR-0030 items 13 and 20; OADR-0019 items 3, 8, 11 and 13 in its Velexis part): each source's search deadline
// (`set_deadline`), its share of the limit (`set_share`), and the preferred source with its minimum saving
// (`prefer_source`). The defaults stay in code: each source's declared deadline (supply-engine.ts, `deadlineOf`) and
// `DEFAULT_MERGE_SETTINGS` (merge.ts: equal shares, no preferred source, a minimum saving of 0).
//
// It is the engine's settings resolver (`SearchSettingsResolver` of supply-engine.ts), internal to the engine and no hook
// binding: the API's engine module provides it as the engine's optional fourth constructor parameter
// (src/supply/engine/supply-engine.module.ts), and the engine asks it once per search, after the pre-action hooks and
// before the fan-out, with the sources the search will call. The worker's engine has none and keeps the defaults, as
// does every engine built without one. It applies Velexis's rules only: before the launch only Velexis's rules exist,
// and an OTA's own rules are milestone M8 (OBE-207).
//
// - The rules: `VelexisSupplyRulesReader.rules` for the call's tenant and environment (PBE-088), one read per search, of
//   which those of `set_deadline` bound to the pre-action hook and those of `set_share` and `prefer_source` bound to
//   the post-merge hook (the parser allows no other hook for them, `EFFECT_HOOKS`). Without such a rule the resolver
//   answers `undefined`, reads no owner, and the search keeps the defaults: the golden files of OBE-109 stay equal.
// - The facts (OBE-191's matching scope): all three effects are resolved before the fan-out, so a rule matches the
//   search, never an offer, by the facts the supplier selection reads (`searchRuleCodes`: the first journey's origin,
//   destination and departure date, the travel date also counted in days before departure, and the airlines the search
//   names) and by the source's current supply id (`supplyIds`). No other condition list has a fact here, so a rule with
//   one of them matches no search: a rule is never applied more broadly than written. The window is checked at the
//   clock's instant, once per search.
// - Ownership (`rule-ownership`): a source is Velexis's by `velexisSupplyIdOf` (shared-facts.ts), the function the
//   supplier selection and the carrier rules call. A deadline or a share applies to a Velexis source only. A source of
//   the OTA's own account, a source without a supply id and one whose id names no Velexis source keep the defaults. The
//   merge's settings decide between sources, so a search that calls such a source keeps the merge's defaults whole (no
//   share and no preferred source from a Velexis rule): no Velexis rule then decides what the OTA's own source keeps.
// - Per setting the first matching rule by priority, then id (`matchSupplyRules`), else the default:
//   - deadline, per Velexis source: the first `set_deadline` rule that matches the search and the source; its
//     milliseconds, inside the model's bounds (`RULE_BOUNDS.deadlineMilliseconds`, OBE-189), replace the deadline the
//     source's call declares, at `deadlineOf`.
//   - share, per Velexis source: the first `set_share` rule that matches the search and the source; the merge applies it
//     over the sources that answered (`ruleShares`, merge.ts), and an unused share passes on. A rule names a source by
//     its current supply id; the answer names it by the supply id the source carries, as the merge reads it (the two
//     differ only for a source whose id was rotated since the registry read it).
//   - preferred source and minimum saving, per search: the first `prefer_source` rule that matches the search and one
//     of the sources to call, among those whose minimum saving is in the search's currency (one in another currency
//     does not apply: there are no exchange rates). When its preferred supply id is no current supply id of a source to
//     call (a source not in this search, an id rotated since the rule was read, or a source without one), the default
//     holds: no preferred source and a minimum saving of 0. The search never fails for it.
// - No rule changes a price, adds a source or orders offers across sources (question (45c) stays open): the resolver
//   answers settings, and the engine applies them where plan §4.3 puts them (the deadline before the fan-out, the
//   preferred source in the removal of duplicates, then the shares, at post-merge).
// - A read that fails (the rules or a source's owner) throws, so the engine fails the search closed with `503
//   SERVICE_UNAVAILABLE` and writes one `supply.hook_failed` event that names the resolver (`SEARCH_SETTINGS`), never a
//   rule. The resolver writes no log line, and nothing here logs a rule's conditions or effect.
//
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the file, the class `SearchSettingsRules` with `searchSettings`, the pure `resolveSearchSettings`, the constant
// `SEARCH_SETTINGS` (`search settings`); all three effects matched by the search's facts and the source's supply id
// before the fan-out; the merge's defaults kept whole for a search that calls a source that is not Velexis's; a
// `prefer_source` rule with a minimum saving in another currency skipped for the next matching rule; and the default
// kept (not the next rule) when the first rule's preferred source is not among the sources to call.
// 2026-12-08: accepted with the owner's go for wave 82.
import { Injectable } from "@nestjs/common";
import { Clock } from "../../common/clock";
import { compareRules } from "../../pricing/rule-matcher";
import { PlatformCache } from "../../tenancy/platform-cache";
import type { DeepReadonly } from "../engine/hooks";
import { DEFAULT_MERGE_SETTINGS, type MergeSettings } from "../engine/merge";
import type { SearchSettings, SearchSettingsInput, SearchSettingsResolver } from "../engine/supply-engine";
import type { SearchQuery } from "../interface";
import { searchRuleCodes } from "./supplier-selection";
import { velexisSupplyIdOf } from "./shared-facts";
import { matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import { RULE_BOUNDS, type SupplyEffect, type SupplyRule } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

/** The resolver's name, for the engine's log (`supply.hook_failed`). */
export const SEARCH_SETTINGS = "search settings";

/** The effects of the settings, each with the hook it is bound to. */
const SETTING_HOOKS = Object.freeze({
  set_deadline: "pre-action",
  set_share: "post-merge",
  prefer_source: "post-merge",
} as const);

type SettingEffect = keyof typeof SETTING_HOOKS;

/** True for a rule of one of the settings, bound to its hook. */
function isSettingRule(rule: SupplyRule): boolean {
  const hook = (SETTING_HOOKS as Readonly<Record<string, string>>)[rule.effect.kind];
  return hook !== undefined && rule.hook === hook;
}

/** What `resolveSearchSettings` takes. */
export interface SearchSettingsFacts {
  /** The rules, as the reader answers them; those of other effects or hooks are ignored. */
  readonly rules: readonly SupplyRule[];
  /** The instant the windows are checked against. */
  readonly at: Date;
  readonly query: DeepReadonly<SearchQuery>;
  /** The sources to call, in the registry's order. */
  readonly sources: readonly SettingsSource[];
}

/** A source to call, as the resolver reads it. */
export interface SettingsSource {
  /** The supply id the source carries, as the engine and the merge name it (`SupplySource.supplyId`). */
  readonly supplyId: string | null;
  /**
   * Its current supply id when it is a Velexis source (`null` while it has none), else `undefined`
   * (`velexisSupplyIdOf`): what a rule's `supplyIds` and preferred source are compared with.
   */
  readonly current: string | null | undefined;
}

/** True for a whole number from `min` to `max`. */
const inside = (value: number, min: number, max: number): boolean =>
  Number.isInteger(value) && value >= min && value <= max;

/** The values of one effect. */
type EffectOf<K extends SettingEffect> = Extract<SupplyEffect, { kind: K }>;

/**
 * The settings of one search (see the file header): per setting the first matching rule by priority, then id, else the
 * default; `undefined` when no rule of the settings is given, so the search keeps every default.
 */
export function resolveSearchSettings({
  rules,
  at,
  query,
  sources,
}: SearchSettingsFacts): SearchSettings | undefined {
  const applying = rules.filter(isSettingRule);
  if (applying.length === 0) {
    return undefined;
  }
  const codes = searchRuleCodes(query);
  const matching = (effect: SettingEffect, supplyId: string | null): readonly SupplyRule[] =>
    matchSupplyRules(applying, supplyRuleFacts({ at, supplyId, ...codes }), effect);

  const deadlines = sources.map(({ current }) => {
    if (current === undefined) {
      return null;
    }
    const effect = matching("set_deadline", current)[0]?.effect as EffectOf<"set_deadline"> | undefined;
    const { min, max } = RULE_BOUNDS.deadlineMilliseconds;
    return effect !== undefined && inside(effect.milliseconds, min, max) ? effect.milliseconds : null;
  });

  return Object.freeze({
    deadlines: Object.freeze(deadlines),
    merge: mergeSettingsOf(sources, query.currency, matching),
  });
}

/**
 * The merge's settings (see the file header): the defaults whole unless every source to call is Velexis's. A share and
 * the preferred source are named by the supply id the source carries, as the merge reads it (`MergeSource.source`).
 */
function mergeSettingsOf(
  sources: readonly SettingsSource[],
  currency: string,
  matching: (effect: SettingEffect, supplyId: string | null) => readonly SupplyRule[],
): MergeSettings {
  if (sources.length === 0 || sources.some(({ current }) => current === undefined)) {
    return DEFAULT_MERGE_SETTINGS;
  }
  const velexis = sources as readonly (SettingsSource & { readonly current: string | null })[];

  const percents = new Map<string, number>();
  for (const { supplyId, current } of velexis) {
    if (supplyId === null || current === null) {
      continue;
    }
    const effect = matching("set_share", current)[0]?.effect as EffectOf<"set_share"> | undefined;
    const { min, max } = RULE_BOUNDS.sharePercent;
    if (effect !== undefined && inside(effect.percent, min, max)) {
      percents.set(supplyId, effect.percent);
    }
  }

  // The `prefer_source` rules that match the search and one of the sources, by priority then id, without those whose
  // minimum saving is in another currency than the search's.
  const preferring = [...new Set(velexis.flatMap(({ current }) => matching("prefer_source", current)))]
    .filter((rule) => (rule.effect as EffectOf<"prefer_source">).minimumSaving.currency === currency)
    .sort(compareRules);
  const preferred = preferring[0]?.effect as EffectOf<"prefer_source"> | undefined;
  // The source to call whose current supply id the rule prefers, named as the merge reads it.
  const named =
    preferred === undefined
      ? undefined
      : velexis.find(({ current, supplyId }) => current === preferred.supplyId && supplyId !== null)
          ?.supplyId;

  return Object.freeze({
    shares: percents.size === 0 ? DEFAULT_MERGE_SETTINGS.shares : Object.freeze({ percents }),
    preferredSource: named ?? DEFAULT_MERGE_SETTINGS.preferredSource,
    minimumSaving:
      named === undefined || preferred === undefined
        ? DEFAULT_MERGE_SETTINGS.minimumSaving
        : preferred.minimumSaving.amount,
  });
}

@Injectable()
export class SearchSettingsRules implements SearchSettingsResolver {
  readonly name = SEARCH_SETTINGS;

  constructor(
    private readonly reader: VelexisSupplyRulesReader,
    private readonly cache: PlatformCache,
    private readonly clock: Clock,
  ) {}

  /**
   * The settings of the search of `input` (see the file header), or `undefined` for the defaults. The rules are read
   * before the owners, and no owner is read without a rule of the settings. A read that fails throws.
   */
  async searchSettings({ call, query, sources }: SearchSettingsInput): Promise<SearchSettings | undefined> {
    const { rules } = await this.reader.rules(call.tenantId, call.environment);
    const applying = rules.filter(isSettingRule);
    if (applying.length === 0) {
      return undefined;
    }
    const owners = await Promise.all(
      sources.map((source) => velexisSupplyIdOf(this.cache, source, call.environment)),
    );
    return resolveSearchSettings({
      rules: applying,
      at: this.clock.now(),
      query,
      sources: sources.map(({ supplyId }, index) => ({ supplyId, current: owners[index] })),
    });
  }
}
