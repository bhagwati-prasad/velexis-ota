// The reader of Velexis's supply rules (PBE-088 step 4; multi-supplier plan §4.3, plan key E8-03; ADR-0030 items 3, 13
// and 20; OADR-0019 item 13 in its Velexis part): the one part of this folder that reads. It takes the rules that
// apply to a tenant in one environment from the platform cache (`PlatformCache.velexisSupplyRules`,
// `supply:rules:<tenantId>:<env>`, 60 s; the platform's `supply_rule` event deletes the entries of every tenant) and
// turns each into a `SupplyRule` with the parser of OBE-189. It applies none: OBE-190 to OBE-193 bind the rules to the
// engine's hooks, so nothing calls this reader yet (2026-12-24, FIX-W93-STALE-CODE: they have bound them, and `rules`
// is read by the supplier selection, the carrier rules, the price rules and the search settings, supplier-selection.ts,
// carrier-rules.ts, price-rules.ts and search-settings.ts; `currentSupplyIdOf` still has no production caller,
// below). A refused rule is skipped and logged by its id and the parser's reason, never with its content; the others
// are still answered.
//
// A rule keeps its sources as `supply_sources` rows (PBE-089; the lead's ruling S14), so the reader writes each source
// back as its current supply id, as the rule model stores it: `conditions.supplyIds` for the `condition` sources and
// `effect.prefer_source.supplyId` for the `preferred` one. A source must be a Velexis source of the asked environment
// with a current supply id (`PlatformCache.supplySource`, `supply:src:`, which a rotation's event deletes); otherwise
// the rule is refused rather than applied more broadly than written. An offer carries the supply id it was found with,
// current or old: `currentSupplyIdOf` finds its source through OBE-146's id look-up (`supply:id:`) and answers that
// source's current id, so a rule matches an offer whose source's id was rotated since (`supplyRuleFacts` takes it).
//
// No answer of the OTA backend returns a rule's id, conditions or effect (A14, second sentence; Velexis's rules are
// invisible to OTAs): this reader hands them to the engine only. Proposed (lead), made after the owner's go for wave 78
// and named in the wave's report, where the owner may change it: the class and method names, the refusal of a rule
// whose source is not a Velexis source of the environment with a current supply id (or that stores its source ids
// itself, or names a preferred source without `prefer_source`), the reasons' wording, and the log line
// `supply_rules.rule_refused` with `ruleId` and `reason`. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-02 (OBE-190): the supplier selection (supplier-selection.ts) is the reader's first caller: it reads the
// rules at the pre-action point of Search. The API's engine module provides the reader
// (src/supply/engine/supply-engine.module.ts), where the process's `PlatformCache` and the logger resolve; before this
// task no module provided it. `currentSupplyIdOf` still has no caller.
//
// 2026-12-20 (FIX-W90-RULES-MEMO): one read now looks each source up at most once (`PlatformCache.supplySource`), when
// the first of its rules that needs the source asks, and its later rules that need it share that answer, since
// OBE-194's step 5 found that a look-up per rule cost about 600 more `supply:src:` Redis reads per journey (a search
// and its price) at 100 stored rules; nothing is kept across reads, so the next read sees a rotation's event.
import { Injectable } from "@nestjs/common";
import { PinoLogger } from "nestjs-pino";
import type { KeyEnvironment } from "../../common/redis/redis.keys";
import { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplyRule, PlatformSupplySource } from "../../tenancy/platform-read.types";
import { parseSupplyRule, type ParsedSupplyRules } from "./supply-rule-parser";
import {
  RULE_ID_PATTERN,
  SUPPLY_ID_PATTERN,
  type RefusedSupplyRule,
  type SupplyRule,
} from "./supply-rules.types";

/** A stored rule as the parser takes it (supply-rules.types.ts, "A stored rule"), or why the reader refuses it. */
type StoredRule =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string };

/**
 * The source look-ups of one read, by source id (FIX-W90-RULES-MEMO): created in `rules()` for that call only, never
 * kept on the reader, so a rotation's event (which deletes `supply:src:`) is seen by the next read.
 */
type SourceLookups = Map<string, Promise<PlatformSupplySource | null>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const own = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

@Injectable()
export class VelexisSupplyRulesReader {
  constructor(
    private readonly cache: PlatformCache,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(VelexisSupplyRulesReader.name);
  }

  /**
   * Velexis's supply rules of `environment` that apply to `tenantId`, parsed, in evaluation order, and the rules
   * refused (skipped, logged by id and reason).
   */
  async rules(tenantId: string, environment: KeyEnvironment): Promise<ParsedSupplyRules> {
    const rows = await this.cache.velexisSupplyRules(tenantId, environment);
    const rules: SupplyRule[] = [];
    const refused: RefusedSupplyRule[] = [];
    const lookups: SourceLookups = new Map();
    for (const row of rows) {
      const stored = await this.storedRule(row, environment, lookups);
      const parsed = stored.ok ? parseSupplyRule(stored.value) : stored;
      if (parsed.ok) {
        rules.push(parsed.rule);
        continue;
      }
      const ruleId = RULE_ID_PATTERN.test(row.id) ? row.id : null;
      refused.push(Object.freeze({ id: ruleId, reason: parsed.reason }));
      this.logger.warn({ ruleId, reason: parsed.reason }, "supply_rules.rule_refused");
    }
    return Object.freeze({ rules: Object.freeze(rules), refused: Object.freeze(refused) });
  }

  /**
   * The current supply id of the source of `supplyId`, current or old (OBE-146's id look-up), or `null` when no source
   * has it or the source has no current id: what an offer's facts compare with a rule's `supplyIds`.
   */
  async currentSupplyIdOf(supplyId: string): Promise<string | null> {
    if (!SUPPLY_ID_PATTERN.test(supplyId)) {
      return null;
    }
    const owner = await this.cache.supplySourceOfId(supplyId);
    if (owner === null) {
      return null;
    }
    const source = await this.cache.supplySource(owner.supplySourceId);
    return source?.supplyId ?? null;
  }

  /**
   * The source `sourceId` as this read's one look-up of it answers, made when the read's first rule that needs the
   * source asks. The rules share the look-up's promise, never a value made of its error: a look-up that fails
   * rejects `rules()`, as before.
   */
  private sourceOf(sourceId: string, lookups: SourceLookups): Promise<PlatformSupplySource | null> {
    let lookup = lookups.get(sourceId);
    if (lookup === undefined) {
      lookup = this.cache.supplySource(sourceId);
      lookups.set(sourceId, lookup);
    }
    return lookup;
  }

  /** The row as the rule model stores a rule, its sources written back as their current supply ids. */
  private async storedRule(
    row: PlatformSupplyRule,
    environment: KeyEnvironment,
    lookups: SourceLookups,
  ): Promise<StoredRule> {
    const { conditions, effect } = row;
    if (isRecord(conditions) && own(conditions, "supplyIds")) {
      return {
        ok: false,
        reason: "conditions.supplyIds is stored in the rule's sources, not in its conditions",
      };
    }
    const preferValues =
      isRecord(effect) && isRecord(effect["prefer_source"]) ? effect["prefer_source"] : null;
    if (preferValues !== null && own(preferValues, "supplyId")) {
      return {
        ok: false,
        reason: "effect.prefer_source.supplyId is stored in the rule's sources, not in its effect",
      };
    }
    const conditionIds: string[] = [];
    const preferredIds: string[] = [];
    for (const source of row.sources) {
      if (source.role === "condition") {
        conditionIds.push(source.supplySourceId);
      } else if (source.role === "preferred") {
        preferredIds.push(source.supplySourceId);
      } else {
        return { ok: false, reason: "a source of the rule has an unknown role" };
      }
    }
    if (preferredIds.length > 1 || (preferredIds.length === 1 && preferValues === null)) {
      return { ok: false, reason: "the rule's preferred source does not fit its effect" };
    }
    const current = new Map<string, string>();
    for (const sourceId of new Set([...conditionIds, ...preferredIds])) {
      const source = await this.sourceOf(sourceId, lookups);
      if (
        source === null ||
        source.environment !== environment ||
        source.credentialSource !== "velexis" ||
        source.tenantId !== null ||
        source.supplyId === null
      ) {
        return {
          ok: false,
          reason: "a source of the rule is not a Velexis source of the environment with a current supply id",
        };
      }
      current.set(sourceId, source.supplyId);
    }
    const idOf = (sourceId: string): string => current.get(sourceId) as string;
    return {
      ok: true,
      value: {
        id: row.id,
        version: row.version,
        hook: row.hook,
        conditions:
          isRecord(conditions) && conditionIds.length > 0
            ? { ...conditions, supplyIds: conditionIds.map(idOf) }
            : conditions,
        effect:
          preferValues !== null && preferredIds.length === 1
            ? {
                ...(effect as Record<string, unknown>),
                prefer_source: { ...preferValues, supplyId: idOf(preferredIds[0] as string) },
              }
            : effect,
        priority: row.priority,
        activeFrom: row.activeFrom,
        activeUntil: row.activeUntil,
      },
    };
  }
}
