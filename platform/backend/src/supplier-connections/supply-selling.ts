// "A supply source sells in an environment" (PBE-086; PADR-0020 items 9 and 15, multi-supplier plan §4.4 and §4.5,
// the lead's ruling S17): the one rule that the onboarding item `supply_test`, the go-live precondition `supply_live`
// and the portal's Suppliers page (PBE-085) share, so the checklist, go-live and the page never disagree.
//
// A source sells for an OTA in an environment when every level of plan §4.4 that the platform holds allows it:
//
// - the OTA's supplier connection of that environment is `active` (`disabled`, the emergency stop, and
//   `pending_verification` serve nothing) and switched on for the OTA (`supplier_connections.sales_enabled`, the
//   per-tenant switch);
// - its supplier is switched on in that environment (`supplier_environments.sales_enabled`, the global switch, which
//   covers the OTAs' own accounts too);
// - its supply source has no stop (`supply_sources.sales_stop` is NULL: no stop by staff, the wallet watch or a balance
//   refusal).
//
// The OTA's own choice (select or unselect, PBE-104) is milestone M8; until then nothing stores it, so it allows every
// source.
//
// A connection without a supply source (`supply_source_id` NULL) counts as a source without a stop: the source is
// joined with a LEFT JOIN. Until PBE-080 and X-075 give every account and connection its source (PBE-106 makes the
// column NOT NULL in M8), a row written after migration 0005 by a writer that sets none has no source: the Velexis
// Amadeus accounts of a fresh database and their `velexis` connections, and the inline inserts of the tests. An INNER
// JOIN would take `supply_test` from every OTA of a fresh database at the merge; with the LEFT JOIN, for today's rows the
// rule is the active connection, as before. This is the block's note of 2026-11-28: Proposed (lead), made after the
// owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28: accepted with the
// owner's go for wave 73 ("keep the proposals").
//
// It is a query expression, not a read: the repositories that compute their facts in one SQL statement
// (onboarding.repository.ts, go-live.repository.ts) put it in that statement, so the facts stay one consistent read.
// Nothing is selected but the connection's id; the joined tables are only read. The platform tables only: no tenant
// schema is touched (ADR-0003).
import { sql } from "@velexis/db";
import type { PlatformDb } from "../common/database";

/** An environment of the supply sources and the supplier connections. */
export type SupplyEnvironment = "test" | "live";

/** A boolean SQL expression (Kysely's RawBuilder, which @velexis/db does not re-export by name). */
export type SqlCondition = ReturnType<typeof sql.raw<boolean>>;

/** Which of the OTA's connections the rule looks at. */
export interface SellingScope {
  /** Only the connections of this credential source (the Velexis rows, or the OTA's own); every one by default. */
  readonly credentialSource?: "velexis" | "tenant";
}

/**
 * The supplier connections of the OTA `tenantId` in `environment` whose supply source sells there (see the file
 * header), as a sub-query on `db` that selects `sc.id`; the source is LEFT JOINed. Building it runs nothing.
 */
function sellingConnections(
  db: PlatformDb,
  tenantId: string,
  environment: SupplyEnvironment,
  scope: SellingScope,
) {
  const query = db
    .selectFrom("platform.supplier_connections as sc")
    .innerJoin("platform.supplier_environments as se", (join) =>
      join.onRef("se.supplier_id", "=", "sc.provider").onRef("se.environment", "=", "sc.environment"),
    )
    .leftJoin("platform.supply_sources as ss", "ss.id", "sc.supply_source_id")
    .select("sc.id")
    .where("sc.tenant_id", "=", tenantId)
    .where("sc.environment", "=", environment)
    .where("sc.status", "=", "active")
    .where("sc.sales_enabled", "=", true)
    .where("se.sales_enabled", "=", true)
    .where("ss.sales_stop", "is", null);
  return scope.credentialSource === undefined
    ? query
    : query.where("sc.credential_source", "=", scope.credentialSource);
}

/**
 * Whether a supply source of the OTA `tenantId` sells in `environment` (see the file header): `EXISTS` over its
 * supplier connections, as a boolean expression for the caller's statement on `db` (alias it with `.as(…)`). `scope`
 * narrows the connections, for example to the Velexis rows (`credentialSource: "velexis"`). Building it runs nothing:
 * it is run as part of the caller's statement, on the caller's transaction.
 */
export function supplySells(
  db: PlatformDb,
  tenantId: string,
  environment: SupplyEnvironment,
  scope: SellingScope = {},
): SqlCondition {
  return sql<boolean>`exists (${sellingConnections(db, tenantId, environment, scope)})`;
}
