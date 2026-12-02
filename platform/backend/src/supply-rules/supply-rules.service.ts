// Velexis's supply rules, as the platform admin writes them (PBE-089; plan §4.3; ADR-0030 item 20; OADR-0019 items 12
// and 13; platform/docs/api-inventory-admin.md §12): the four operations `adminListSupplyRules`,
// `adminCreateSupplyRule`, `adminUpdateSupplyRule` and `adminSetSupplyRuleState`. Who may call them is AdminAuthGuard's
// (`platform_admin`; a reconciliation role holder who is no platform admin gets `403 FORBIDDEN`, PBE-091's rule); the
// reasons were trimmed and checked (5–500 characters) by the validation interceptor (`x-reason-required`), and the
// closed schemas of the document refused an unknown field, hook, effect or code.
//
// - Checks (steps 3 and 4), before anything is written, each problem a `400 VALIDATION_FAILED` field error: the
//   content (supply-rule-checks.ts), then the ownership: every source of the rule (`conditions.supplyIds` and the
//   `supplyId` of `prefer_source`) is the current supply id of a Velexis source of the rule's environment, never an
//   OTA's own source or one of the other environment, and every named OTA exists. No rule crosses ownership.
// - Create: the rule at version 1, switched off, its first version with its sources and OTAs, and one audit row
//   `supply_rule.created` (the rule after, the environment, the reason), in one transaction.
// - Change (`If-Match`): the rule `FOR UPDATE`; a stale version answers `412 PRECONDITION_FAILED`; the next version
//   with its sources and OTAs, the rule's current content, and one audit row `supply_rule.updated` (the rule before and
//   after). The earlier version is kept as it was. The environment and the state stay.
// - Switch: the rule `FOR UPDATE`; `state` and who switched it last, and one audit row `supply_rule.state_changed`
//   (the state before and after). A switch is no new version, and a request for the current state writes nothing.
// Every write publishes one `supply_rule` invalidation (the rule's id, no rule value) after its commit. No operation
// deletes a rule. The answers name each source by its supply id current at the time of the answer.
//
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change
// it: the answers' shapes, the order of the rules and their versions, the audit rows' values, that a new rule starts
// switched off, that a switch is no new version and the current state writes nothing, and the field errors. 2026-12-01:
// accepted with the owner's go for wave 78.
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types/platform";
import { AppError, type FieldError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import { AuditService } from "../audit/audit.service";
import { Clock } from "../common/clock";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { IdGenerator } from "../common/ids";
import { InvalidationPublisher, runInTransaction } from "../common/redis/invalidation.publisher";
import {
  supplyRuleContentErrors,
  type SupplyRuleConditions,
  type SupplyRuleContent,
  type SupplyRuleEffect,
} from "./supply-rule-checks";
import {
  SupplyRulesRepository,
  type SupplyRuleContentRow,
  type SupplyRuleRecord,
  type SupplyRuleSourceRecord,
  type SupplyRuleSourceRole,
  type SupplyRuleTenantRecord,
  type SupplyRuleVersionRecord,
} from "./supply-rules.repository";

export type AdminSupplyRule = components["schemas"]["AdminSupplyRule"];
export type AdminSupplyRuleList = components["schemas"]["AdminSupplyRuleList"];
export type AdminSupplyRuleVersion = components["schemas"]["AdminSupplyRuleVersion"];
export type CreateSupplyRuleRequest = components["schemas"]["CreateSupplyRuleRequest"];
export type UpdateSupplyRuleRequest = components["schemas"]["UpdateSupplyRuleRequest"];
export type SetSupplyRuleStateRequest = components["schemas"]["SetSupplyRuleStateRequest"];
type Environment = components["schemas"]["Environment"];

/** The content a create or a change sends, with the OTAs it is for. */
type ContentRequest = SupplyRuleContent & { readonly tenantIds: readonly string[] | null };

/** A source the content names, by its role, with the request's pointer to it. */
interface NamedSource {
  readonly role: SupplyRuleSourceRole;
  readonly supplyId: string;
  readonly path: string;
}

/** The content after the checks: what the tables store, the sources as source ids. */
interface CheckedContent {
  readonly row: SupplyRuleContentRow;
  readonly sources: ReadonlyArray<{ readonly role: SupplyRuleSourceRole; readonly sourceId: string }>;
  readonly tenantIds: readonly string[];
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());
const toDate = (value: string | null | undefined): Date | null =>
  value === undefined || value === null ? null : new Date(value);

/** The sources a content names: the condition sources, then the preferred one. */
function namedSources(content: SupplyRuleContent): NamedSource[] {
  const sources: NamedSource[] = (content.conditions.supplyIds ?? []).map((supplyId, index) => ({
    role: "condition",
    supplyId,
    path: `/conditions/supplyIds/${index}`,
  }));
  const preferred = content.effect.prefer_source;
  if (preferred !== undefined) {
    sources.push({ role: "preferred", supplyId: preferred.supplyId, path: "/effect/prefer_source/supplyId" });
  }
  return sources;
}

/** The stored conditions: every field but `supplyIds`, which the source rows hold. */
function storedConditions(conditions: SupplyRuleConditions): Record<string, unknown> {
  const { supplyIds: _sources, ...rest } = conditions;
  return rest;
}

/** The stored effect: as sent, but the `supplyId` of `prefer_source`, which its source row holds. */
function storedEffect(effect: SupplyRuleEffect): Record<string, unknown> {
  if (effect.prefer_source === undefined) {
    return { ...effect };
  }
  const { supplyId: _source, ...values } = effect.prefer_source;
  return { ...effect, prefer_source: values };
}

@Injectable()
export class SupplyRulesService {
  constructor(
    private readonly rules: SupplyRulesRepository,
    private readonly audit: AuditService,
    private readonly invalidations: InvalidationPublisher,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
  ) {}

  /**
   * adminListSupplyRules: every rule with its versions, ordered by id. The rules, their versions, sources and OTAs and
   * the current supply ids are read in one snapshot (`repeatable read`, as suppliers-page.service.ts reads its page),
   * so a change committed between two of the reads never answers a rule whose first version is not its current one.
   */
  async list(): Promise<AdminSupplyRuleList> {
    const data = await this.db
      .transaction()
      .setIsolationLevel("repeatable read")
      .setAccessMode("read only")
      .execute((trx) => this.views(trx));
    return { data };
  }

  /** adminCreateSupplyRule: a new rule of `request.environment`, switched off, at version 1 (see the file header). */
  async create(accountId: string, request: CreateSupplyRuleRequest): Promise<AdminSupplyRule> {
    const now = this.clock.now();
    const id = this.ids.new("rul");
    return runInTransaction(this.db, async (trx) => {
      const checked = await this.checked(trx, request.environment, request);
      await this.rules.insertRule(trx, { id, environment: request.environment, accountId, now }, checked.row);
      await this.rules.insertVersion(
        trx,
        { ruleId: id, version: 1, accountId, reason: request.reason, now },
        checked.row,
        checked.sources,
        checked.tenantIds,
      );
      const rule = await this.view(trx, id);
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: accountId,
        action: "supply_rule.created",
        targetType: "supply_rule",
        targetId: id,
        after: auditedRule(rule),
        details: { environment: request.environment, reason: request.reason },
      });
      this.invalidations.publishAfterCommit(trx, { v: 1, type: "supply_rule", id });
      return rule;
    });
  }

  /** adminUpdateSupplyRule: the next version of the rule `ruleId`, at `version` (`If-Match`; see the file header). */
  async update(
    accountId: string,
    ruleId: string,
    version: number,
    request: UpdateSupplyRuleRequest,
  ): Promise<AdminSupplyRule> {
    const now = this.clock.now();
    return runInTransaction(this.db, async (trx) => {
      const current = await this.rules.lockRule(trx, ruleId);
      if (current === undefined) {
        throw new AppError("NOT_FOUND");
      }
      if (current.version !== version) {
        throw new AppError("PRECONDITION_FAILED");
      }
      const checked = await this.checked(trx, current.environment as Environment, request);
      const before = await this.view(trx, ruleId);
      const next = current.version + 1;
      await this.rules.insertVersion(
        trx,
        { ruleId, version: next, accountId, reason: request.reason, now },
        checked.row,
        checked.sources,
        checked.tenantIds,
      );
      await this.rules.setContent(trx, ruleId, next, checked.row, accountId, now);
      const rule = await this.view(trx, ruleId);
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: accountId,
        action: "supply_rule.updated",
        targetType: "supply_rule",
        targetId: ruleId,
        before: auditedRule(before),
        after: auditedRule(rule),
        details: { environment: current.environment, reason: request.reason },
      });
      this.invalidations.publishAfterCommit(trx, { v: 1, type: "supply_rule", id: ruleId });
      return rule;
    });
  }

  /** adminSetSupplyRuleState: switches the rule `ruleId` on or off (see the file header). */
  async setState(
    accountId: string,
    ruleId: string,
    request: SetSupplyRuleStateRequest,
  ): Promise<AdminSupplyRule> {
    const now = this.clock.now();
    return runInTransaction(this.db, async (trx) => {
      const current = await this.rules.lockRule(trx, ruleId);
      if (current === undefined) {
        throw new AppError("NOT_FOUND");
      }
      if (current.state !== request.state) {
        await this.rules.setState(trx, ruleId, request.state, accountId, now);
        await this.audit.record(trx, {
          actorType: "platform_admin",
          actorAccountId: accountId,
          action: "supply_rule.state_changed",
          targetType: "supply_rule",
          targetId: ruleId,
          before: { state: current.state },
          after: { state: request.state },
          details: { environment: current.environment, reason: request.reason },
        });
        this.invalidations.publishAfterCommit(trx, { v: 1, type: "supply_rule", id: ruleId });
      }
      return this.view(trx, ruleId);
    });
  }

  /**
   * The content of a create or a change after every check of steps 3 and 4, for the rule's `environment`; throws
   * `400 VALIDATION_FAILED` with every problem as a field error, so nothing is written.
   */
  private async checked(
    trx: PlatformTransaction,
    environment: Environment,
    request: ContentRequest,
  ): Promise<CheckedContent> {
    const errors: FieldError[] = supplyRuleContentErrors(request);
    const named = namedSources(request);
    const found = new Map(
      (await this.rules.supplyIdSources(trx, [...new Set(named.map((source) => source.supplyId))])).map(
        (entry) => [entry.supplyId, entry],
      ),
    );
    const sources: Array<{ readonly role: SupplyRuleSourceRole; readonly sourceId: string }> = [];
    for (const source of named) {
      const entry = found.get(source.supplyId);
      if (entry === undefined) {
        errors.push({ path: source.path, code: "unknown", message: "No supply source has this supply id." });
      } else if (!entry.current) {
        errors.push({
          path: source.path,
          code: "not_current",
          message: "Use the source's current supply id.",
        });
      } else if (entry.credentialSource !== "velexis") {
        errors.push({
          path: source.path,
          code: "own_source",
          message: "Name a Velexis source, not an OTA's own.",
        });
      } else if (entry.environment !== environment) {
        errors.push({
          path: source.path,
          code: "other_environment",
          message: `Name a source of the rule's environment, ${environment}.`,
        });
      } else {
        sources.push({ role: source.role, sourceId: entry.sourceId });
      }
    }
    const tenantIds = request.tenantIds ?? [];
    const existing = await this.rules.existingTenants(trx, tenantIds);
    tenantIds.forEach((tenantId, index) => {
      if (!existing.has(tenantId)) {
        errors.push({ path: `/tenantIds/${index}`, code: "unknown", message: "No OTA has this id." });
      }
    });
    if (errors.length > 0) {
      throw new AppError("VALIDATION_FAILED", { fieldErrors: errors });
    }
    return {
      row: {
        hook: request.hook,
        conditions: storedConditions(request.conditions),
        effect: storedEffect(request.effect),
        priority: request.priority,
        activeFrom: toDate(request.activeFrom),
        activeUntil: toDate(request.activeUntil),
        allTenants: request.tenantIds === null,
      },
      sources,
      tenantIds,
    };
  }

  /** The rule `ruleId` as the API answers it, read in `trx`. */
  private async view(trx: PlatformTransaction, ruleId: string): Promise<AdminSupplyRule> {
    const [rule] = await this.views(trx, [ruleId]);
    if (rule === undefined) {
      throw new Error("SupplyRulesService: the rule just written is not there");
    }
    return rule;
  }

  /** The rules `ids` (every rule when undefined) as the API answers them, read in `db`. */
  private async views(
    db: PlatformDb | PlatformTransaction,
    ids?: readonly string[],
  ): Promise<AdminSupplyRule[]> {
    const rules = await this.rules.rules(db, ids);
    const ruleIds = rules.map((rule) => rule.id);
    const [versions, sources, tenants] = await Promise.all([
      this.rules.versions(db, ruleIds),
      this.rules.sources(db, ruleIds),
      this.rules.tenants(db, ruleIds),
    ]);
    const supplyIds = await this.rules.currentSupplyIds(db, [
      ...new Set(sources.map((source) => source.supply_source_id)),
    ]);
    return rules.map((rule) => toAdminSupplyRule(rule, versions, sources, tenants, supplyIds));
  }
}

/** The content of one version (`rule` at its version, or a version row) as the API answers it. */
function contentView(
  content: Pick<
    SupplyRuleVersionRecord,
    "hook" | "conditions" | "effect" | "priority" | "active_from" | "active_until" | "all_tenants"
  >,
  ruleId: string,
  version: number,
  sources: readonly SupplyRuleSourceRecord[],
  tenants: readonly SupplyRuleTenantRecord[],
  supplyIds: ReadonlyMap<string, string>,
) {
  const supplyIdOf = (sourceId: string): string => {
    const supplyId = supplyIds.get(sourceId);
    if (supplyId === undefined) {
      // supply_source_ids_current_uq and 0008's checks keep one current id per source.
      throw new Error("SupplyRulesService: a source of a rule has no current supply id");
    }
    return supplyId;
  };
  const own = sources.filter((source) => source.supply_rule_id === ruleId && source.version === version);
  const conditionIds = own
    .filter((source) => source.role === "condition")
    .map((source) => supplyIdOf(source.supply_source_id))
    .sort();
  const conditions = {
    ...(content.conditions as SupplyRuleConditions),
    ...(conditionIds.length > 0 ? { supplyIds: conditionIds } : {}),
  };
  const stored = content.effect as Record<string, Record<string, unknown>>;
  const preferred = own.find((source) => source.role === "preferred");
  const effect = (
    preferred === undefined || stored["prefer_source"] === undefined
      ? stored
      : {
          ...stored,
          prefer_source: { supplyId: supplyIdOf(preferred.supply_source_id), ...stored["prefer_source"] },
        }
  ) as SupplyRuleEffect;
  return {
    hook: content.hook as AdminSupplyRule["hook"],
    conditions,
    effect,
    priority: content.priority,
    activeFrom: iso(content.active_from),
    activeUntil: iso(content.active_until),
    tenantIds: content.all_tenants
      ? null
      : tenants
          .filter((tenant) => tenant.supply_rule_id === ruleId && tenant.version === version)
          .map((tenant) => tenant.tenant_id),
  };
}

/** A rule with its versions, newest first, as the API answers it. */
function toAdminSupplyRule(
  rule: SupplyRuleRecord,
  versions: readonly SupplyRuleVersionRecord[],
  sources: readonly SupplyRuleSourceRecord[],
  tenants: readonly SupplyRuleTenantRecord[],
  supplyIds: ReadonlyMap<string, string>,
): AdminSupplyRule {
  const own = versions.filter((version) => version.supply_rule_id === rule.id);
  return {
    id: rule.id,
    environment: rule.environment as AdminSupplyRule["environment"],
    state: rule.state as AdminSupplyRule["state"],
    version: rule.version,
    ...contentView(rule, rule.id, rule.version, sources, tenants, supplyIds),
    createdAt: rule.created_at.toISOString(),
    updatedAt: rule.updated_at.toISOString(),
    updatedBy:
      rule.updated_by_account_id === null || rule.updated_by_full_name === null
        ? null
        : { accountId: rule.updated_by_account_id, fullName: rule.updated_by_full_name },
    versions: own.map((version): AdminSupplyRuleVersion => ({
      version: version.version,
      ...contentView(version, rule.id, version.version, sources, tenants, supplyIds),
      changedBy:
        version.changed_by_account_id === null || version.changed_by_full_name === null
          ? null
          : { accountId: version.changed_by_account_id, fullName: version.changed_by_full_name },
      changedAt: version.created_at.toISOString(),
      reason: version.reason,
    })),
  };
}

/** What an audit row keeps of a rule: its state, version and content, never who changed it or the versions. */
function auditedRule(rule: AdminSupplyRule): Record<string, unknown> {
  return {
    state: rule.state,
    version: rule.version,
    hook: rule.hook,
    conditions: rule.conditions,
    effect: rule.effect,
    priority: rule.priority,
    activeFrom: rule.activeFrom,
    activeUntil: rule.activeUntil,
    tenantIds: rule.tenantIds,
  };
}
