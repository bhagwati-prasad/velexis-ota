// The supplier selection (OBE-190; multi-supplier plan §4.1 and §4.3, plan key E8-04; ADR-0030 items 13 and 20;
// OADR-0019 items 4, 11, 13 in its Velexis part, and 14): the first of the built-in handlers of plan §4.3's fixed order,
// bound at the pre-action point of Search and of no other point. Only the API's engine binds it
// (src/supply/engine/supply-engine.module.ts): Search runs in the API alone, and the worker's engine binds none.
//
// It applies Velexis's rules with the one effect "exclude a source" (`exclude_source`). Before the launch only
// Velexis's rules exist: an OTA's own rules are milestone M8 (OBE-207).
//
// - The rules: `VelexisSupplyRulesReader.rules` for the call's tenant and environment (PBE-088), of which the rules
//   bound to the pre-action hook with the effect `exclude_source`. The reader skips a refused rule (logged by its id
//   and the parser's reason), and the platform's read keeps only the rules that are on, of the environment, and for
//   every OTA or for this one.
// - The facts of the search (`searchRuleCodes`): the first journey's origin and destination, its departure date (the
//   matcher's travel date), and the airlines the search names (SIMPLE `includedAirlineCodes`, ADVANCED
//   `searchCriteria.flightFilters.carrierRestrictions.includedCarrierCodes`). No other condition list has a fact at
//   this point, so a rule with another list matches no search here, and a rule with `carriers` matches only a search
//   that names one of them: a rule is never applied more broadly than written.
// - Ownership (`rule-ownership`): a source is Velexis's when its supply id names, through the platform cache
//   (`supplySourceOfId`, then `supplySource`), a source with the credential source `velexis`, no tenant, the search's
//   environment and the source's supplier, the rule of OBE-197's support reads (support-reads.service.ts,
//   `onVelexisSource`). A Velexis rule removes Velexis sources only: a source of the OTA's own account, a source
//   without a supply id and one whose id names no such source are never removed. The hook's input stays as OBE-114
//   made it (`HookSource`: the supplier and the supply id).
// - For each Velexis source, the matching rules (`matchSupplyRules`: inside their window at the clock's instant, every
//   condition, by priority then id) that name the source's current supply id or no source; the first removes it, with
//   the reason `rule:<id>@<version>` (`ruleSkipReason`), which the search's `flight_search_sources` row keeps. No rule
//   adds a source: the engine refuses that (checks.ts). A search whose every source is removed calls none and answers
//   `424 SUPPLIER_NOT_CONFIGURED`, as OBE-115's failure rule has it.
// - A read that fails (the rules or a source's owner) throws, so the hook fails and the search fails closed with `503
//   SERVICE_UNAVAILABLE` (`hook-failure-fails-closed`, OADR-0019 item 14). The handler writes no log line: the engine's
//   `supply.hook_failed` names the handler, never a rule, and nothing here logs a rule's conditions or effect.
//
// Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it:
// the file, the class `SupplierSelection` with its `binding` and `select`, the handler's name `supplier selection`,
// `searchRuleCodes` and the facts it reads (the first journey, the named airlines, no other list), `ruleSkipReason`
// and its text `rule:<id>@<version>`, the rules read before the owners (no owner is read without a rule to apply),
// and a departure date that is no calendar date read as none.
import { Injectable } from "@nestjs/common";
import { Clock } from "../../common/clock";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import { PlatformCache } from "../../tenancy/platform-cache";
import type {
  DeepReadonly,
  HookBinding,
  HookSkip,
  HookSource,
  PreActionSkipReason,
  SearchPreActionInput,
  SearchPreActionResult,
} from "../engine/hooks";
import type { SearchQuery } from "../interface";
import { matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import { SUPPLY_ID_PATTERN, type SupplyRule, type SupplyRuleFactsInput } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

/** The handler's name, for the engine's log (`supply.hook_failed`). */
export const SUPPLIER_SELECTION = "supplier selection";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `date` when it is a calendar date (`YYYY-MM-DD`, a day that exists), else `null`. */
function calendarDate(date: string | undefined): string | null {
  const match = date === undefined ? null : DATE.exec(date);
  if (match === null) {
    return null;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
    ? (date as string)
    : null;
}

/** The skip reason of a source a rule removes: the rule's id and version. */
export function ruleSkipReason(rule: Pick<SupplyRule, "id" | "version">): PreActionSkipReason {
  return `rule:${rule.id}@${rule.version}`;
}

/**
 * The facts of a search that the rules match at pre-action (see the file header): the first journey's origin,
 * destination and departure date, and the airlines the search names.
 */
export function searchRuleCodes(
  query: DeepReadonly<SearchQuery>,
): Pick<SupplyRuleFactsInput, "codes" | "departureDate"> {
  const { request } = query;
  if (request.mode === "simple") {
    return {
      codes: {
        origins: [request.originLocationCode],
        destinations: [request.destinationLocationCode],
        carriers: [...(request.includedAirlineCodes ?? [])],
      },
      departureDate: calendarDate(request.departureDate),
    };
  }
  const first = request.query.originDestinations[0];
  const named = request.query.searchCriteria?.flightFilters?.carrierRestrictions?.includedCarrierCodes;
  return {
    codes: {
      origins: [first?.originLocationCode ?? null],
      destinations: [first?.destinationLocationCode ?? null],
      carriers: [...(named ?? [])],
    },
    departureDate: calendarDate(first?.departureDateTimeRange?.date),
  };
}

@Injectable()
export class SupplierSelection {
  /** The binding of the handler: the pre-action point of Search. */
  readonly binding: HookBinding;

  constructor(
    private readonly reader: VelexisSupplyRulesReader,
    private readonly cache: PlatformCache,
    private readonly clock: Clock,
  ) {
    this.binding = Object.freeze({
      name: SUPPLIER_SELECTION,
      hook: "pre-action",
      action: "search",
      run: (input: SearchPreActionInput) => this.select(input),
    });
  }

  /**
   * The sources of `input` to call, with the reason of each source a rule removes; nothing when no rule removes one.
   * A read that fails throws (see the file header).
   */
  async select(input: SearchPreActionInput): Promise<SearchPreActionResult> {
    const { call, query, sources } = input;
    const { rules } = await this.reader.rules(call.tenantId, call.environment);
    const excluding = rules.filter(
      (rule) => rule.hook === "pre-action" && rule.effect.kind === "exclude_source",
    );
    if (excluding.length === 0) {
      return undefined;
    }
    const at = this.clock.now();
    const codes = searchRuleCodes(query);
    const owners = await Promise.all(
      sources.map((source) => this.velexisSupplyIdOf(source, call.environment)),
    );
    const reasons: HookSkip[] = [];
    sources.forEach((source, index) => {
      const supplyId = owners[index];
      if (supplyId === undefined) {
        return;
      }
      const [first] = matchSupplyRules(
        excluding,
        supplyRuleFacts({ at, supplyId, ...codes }),
        "exclude_source",
      );
      if (first !== undefined) {
        reasons.push(Object.freeze({ source, reason: ruleSkipReason(first) }));
      }
    });
    if (reasons.length === 0) {
      return undefined;
    }
    const removed = new Set(reasons.map(({ source }) => source));
    return { sources: sources.filter((source) => !removed.has(source)), reasons };
  }

  /**
   * The current supply id of `source` (`null` while it has none) when it is a Velexis source of `environment` (see the
   * file header), else `undefined`: a source no Velexis rule may remove.
   */
  private async velexisSupplyIdOf(
    source: HookSource,
    environment: TenantEnvironment,
  ): Promise<string | null | undefined> {
    if (source.supplyId === null || !SUPPLY_ID_PATTERN.test(source.supplyId)) {
      return undefined;
    }
    const named = await this.cache.supplySourceOfId(source.supplyId);
    if (named === null) {
      return undefined;
    }
    const owner = await this.cache.supplySource(named.supplySourceId);
    if (
      owner === null ||
      owner.credentialSource !== "velexis" ||
      owner.tenantId !== null ||
      owner.environment !== environment ||
      owner.supplier !== source.supplier
    ) {
      return undefined;
    }
    return owner.supplyId;
  }
}
