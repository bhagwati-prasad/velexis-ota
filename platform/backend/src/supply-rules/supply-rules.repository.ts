// The tables of Velexis's supply rules (PBE-089; platform/docs/data-model.md §4.15; migration 0010): `supply_rules`,
// one row per rule with its current content; `supply_rule_versions`, every version; `supply_rule_sources` and
// `supply_rule_tenants`, the sources and OTAs each version names. The versions and their rows are only inserted, never
// changed or deleted (0010 revokes the rest from velexis_platform_app), and no rule is deleted.
//
// The reads of the supply registry and of the OTAs that a rule's checks and answers need are here too, read-only and
// in the caller's transaction: the source of a supply id and whether that id is current, the current supply id of a
// source, and which OTAs exist. The platform admin's names come from `accounts`, as the supplier registry's do.
import { Inject, Injectable } from "@nestjs/common";
import type { PlatformDatabase, Selectable } from "@velexis/db";
import type { PlatformTransaction } from "../audit/audit.repository";
import { PLATFORM_DB, type PlatformDb } from "../common/database";

export type SupplyRuleRecord = Selectable<PlatformDatabase["platform.supply_rules"]> & {
  readonly updated_by_full_name: string | null;
};
export type SupplyRuleVersionRecord = Selectable<PlatformDatabase["platform.supply_rule_versions"]> & {
  readonly changed_by_full_name: string | null;
};
export type SupplyRuleSourceRecord = Selectable<PlatformDatabase["platform.supply_rule_sources"]>;
export type SupplyRuleTenantRecord = Selectable<PlatformDatabase["platform.supply_rule_tenants"]>;

/** `condition`: a source of `conditions.supplyIds`; `preferred`: the source of the effect `prefer_source`. */
export type SupplyRuleSourceRole = "condition" | "preferred";

/** The content of one version, as both the rule row and the version row store it. */
export interface SupplyRuleContentRow {
  readonly hook: string;
  readonly conditions: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
  readonly priority: number;
  readonly activeFrom: Date | null;
  readonly activeUntil: Date | null;
  readonly allTenants: boolean;
}

/** A supply id with its source, as the checks of a rule read it. */
export interface SupplyIdSource {
  readonly supplyId: string;
  readonly current: boolean;
  readonly sourceId: string;
  readonly environment: string;
  readonly credentialSource: string;
}

type Db = PlatformDb | PlatformTransaction;

@Injectable()
export class SupplyRulesRepository {
  constructor(@Inject(PLATFORM_DB) private readonly db: PlatformDb) {}

  /** Inserts a rule at version 1, switched off, with the content of its first version. */
  async insertRule(
    trx: PlatformTransaction,
    rule: {
      readonly id: string;
      readonly environment: string;
      readonly accountId: string;
      readonly now: Date;
    },
    content: SupplyRuleContentRow,
  ): Promise<void> {
    await trx
      .insertInto("platform.supply_rules")
      .values({
        id: rule.id,
        environment: rule.environment,
        state: "off",
        version: 1,
        ...contentColumns(content),
        updated_by_account_id: rule.accountId,
        created_at: rule.now,
        updated_at: rule.now,
      })
      .execute();
  }

  /** Inserts one version with the sources and the OTAs it names. */
  async insertVersion(
    trx: PlatformTransaction,
    version: {
      readonly ruleId: string;
      readonly version: number;
      readonly accountId: string;
      readonly reason: string;
      readonly now: Date;
    },
    content: SupplyRuleContentRow,
    sources: ReadonlyArray<{ readonly role: SupplyRuleSourceRole; readonly sourceId: string }>,
    tenantIds: readonly string[],
  ): Promise<void> {
    await trx
      .insertInto("platform.supply_rule_versions")
      .values({
        supply_rule_id: version.ruleId,
        version: version.version,
        ...contentColumns(content),
        changed_by_account_id: version.accountId,
        reason: version.reason,
        created_at: version.now,
      })
      .execute();
    if (sources.length > 0) {
      await trx
        .insertInto("platform.supply_rule_sources")
        .values(
          sources.map((source) => ({
            supply_rule_id: version.ruleId,
            version: version.version,
            role: source.role,
            supply_source_id: source.sourceId,
          })),
        )
        .execute();
    }
    if (tenantIds.length > 0) {
      await trx
        .insertInto("platform.supply_rule_tenants")
        .values(
          tenantIds.map((tenantId) => ({
            supply_rule_id: version.ruleId,
            version: version.version,
            tenant_id: tenantId,
          })),
        )
        .execute();
    }
  }

  /** The rule `id`, locked for the rest of the transaction; `undefined` when there is none. */
  async lockRule(trx: PlatformTransaction, id: string): Promise<SupplyRuleRecord | undefined> {
    const row = await trx
      .selectFrom("platform.supply_rules")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    return row === undefined ? undefined : { ...row, updated_by_full_name: null };
  }

  /** Makes `content` the rule's current content at `version`. */
  async setContent(
    trx: PlatformTransaction,
    id: string,
    version: number,
    content: SupplyRuleContentRow,
    accountId: string,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable("platform.supply_rules")
      .set({ version, ...contentColumns(content), updated_by_account_id: accountId, updated_at: now })
      .where("id", "=", id)
      .execute();
  }

  /** Switches the rule on or off; its content and version stay. */
  async setState(
    trx: PlatformTransaction,
    id: string,
    state: "on" | "off",
    accountId: string,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable("platform.supply_rules")
      .set({ state, updated_by_account_id: accountId, updated_at: now })
      .where("id", "=", id)
      .execute();
  }

  /** The rules `ids` (every rule when `ids` is undefined), ordered by id, with the name of who updated each last. */
  async rules(db: Db = this.db, ids?: readonly string[]): Promise<SupplyRuleRecord[]> {
    if (ids?.length === 0) {
      return [];
    }
    let query = db
      .selectFrom("platform.supply_rules as r")
      .leftJoin("platform.accounts as a", "a.id", "r.updated_by_account_id")
      .selectAll("r")
      .select("a.full_name as updated_by_full_name")
      .orderBy("r.id");
    if (ids !== undefined) {
      query = query.where("r.id", "in", [...ids]);
    }
    return query.execute();
  }

  /** Every version of the rules `ids`, newest first per rule, with the name of who wrote each. */
  async versions(db: Db, ids: readonly string[]): Promise<SupplyRuleVersionRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    return db
      .selectFrom("platform.supply_rule_versions as v")
      .leftJoin("platform.accounts as a", "a.id", "v.changed_by_account_id")
      .selectAll("v")
      .select("a.full_name as changed_by_full_name")
      .where("v.supply_rule_id", "in", [...ids])
      .orderBy("v.supply_rule_id")
      .orderBy("v.version", "desc")
      .execute();
  }

  /** The source rows of every version of the rules `ids`. */
  async sources(db: Db, ids: readonly string[]): Promise<SupplyRuleSourceRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    return db
      .selectFrom("platform.supply_rule_sources")
      .selectAll()
      .where("supply_rule_id", "in", [...ids])
      .execute();
  }

  /** The OTA rows of every version of the rules `ids`, ordered by OTA. */
  async tenants(db: Db, ids: readonly string[]): Promise<SupplyRuleTenantRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    return db
      .selectFrom("platform.supply_rule_tenants")
      .selectAll()
      .where("supply_rule_id", "in", [...ids])
      .orderBy("tenant_id")
      .execute();
  }

  /** The source of each of `supplyIds` that a source has had, current or not. */
  async supplyIdSources(db: Db, supplyIds: readonly string[]): Promise<SupplyIdSource[]> {
    if (supplyIds.length === 0) {
      return [];
    }
    const rows = await db
      .selectFrom("platform.supply_source_ids as i")
      .innerJoin("platform.supply_sources as s", "s.id", "i.supply_source_id")
      .select(["i.supply_id", "i.retired_at", "s.id", "s.environment", "s.credential_source"])
      .where("i.supply_id", "in", [...supplyIds])
      .execute();
    return rows.map((row) => ({
      supplyId: row.supply_id,
      current: row.retired_at === null,
      sourceId: row.id,
      environment: row.environment,
      credentialSource: row.credential_source,
    }));
  }

  /** The current supply id of each of the sources `sourceIds`, by source. */
  async currentSupplyIds(db: Db, sourceIds: readonly string[]): Promise<Map<string, string>> {
    if (sourceIds.length === 0) {
      return new Map();
    }
    const rows = await db
      .selectFrom("platform.supply_source_ids")
      .select(["supply_source_id", "supply_id"])
      .where("supply_source_id", "in", [...sourceIds])
      .where("retired_at", "is", null)
      .execute();
    return new Map(rows.map((row) => [row.supply_source_id, row.supply_id]));
  }

  /** Which of the OTAs `tenantIds` exist. */
  async existingTenants(db: Db, tenantIds: readonly string[]): Promise<Set<string>> {
    if (tenantIds.length === 0) {
      return new Set();
    }
    const rows = await db
      .selectFrom("platform.tenants")
      .select("id")
      .where("id", "in", [...tenantIds])
      .execute();
    return new Set(rows.map((row) => row.id));
  }
}

/** The content columns that `supply_rules` and `supply_rule_versions` share. */
function contentColumns(content: SupplyRuleContentRow) {
  return {
    hook: content.hook,
    conditions: JSON.stringify(content.conditions),
    effect: JSON.stringify(content.effect),
    priority: content.priority,
    active_from: content.activeFrom,
    active_until: content.activeUntil,
    all_tenants: content.allTenants,
  };
}
