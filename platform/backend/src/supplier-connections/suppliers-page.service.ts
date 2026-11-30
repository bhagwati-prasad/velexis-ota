// The server side of the portal's Suppliers page (PBE-085; PADR-0020 items 3, 4 and 11, ADR-0030 items 3, 6 and 21,
// multi-supplier plan §4.5 and §4.7; platform/docs/api-inventory-resources.md §3 `getSuppliersPage`). Owners, admins
// and finance members read it, the roles of `listAmadeusConnections` (TenantRoleGuard checks them before the service
// runs). It is computed on every call, in one read-only transaction with one snapshot (REPEATABLE READ), and writes
// nothing.
//
// - The Velexis section (`velexis`) names no supplier, office id, host, account id or client id: the schema has no
//   member for them, and nothing here reads them. One entry per environment, `test` then `live`:
//   - `state`, from the OTA's Velexis rows (`supplier_connections` with `credential_source = 'velexis'`, of any
//     supplier) and the levels above them, by PBE-086's one rule "a supply source sells in an environment"
//     (`supplySells` of supply-selling.ts with the scope `credentialSource: "velexis"`), so the page, the onboarding
//     item `supply_test` and the go-live precondition `supply_live` never disagree: `selling` when a Velexis row sells;
//     otherwise `pending` while one waits for Velexis (`pending_verification`: an office of the pool, or the live access
//     the OTA requested); otherwise `off` when the OTA has Velexis rows there, each stopped by a level (the per-tenant
//     switch, the supplier's global switch, a stop of its source, a `disabled` connection); `none` without a Velexis
//     row in the environment (live before the request, or an environment where the OTA's own credentials replaced the
//     Velexis connection, PADR-0012 item 4: own Amadeus beside Velexis is milestone M8, PBE-103). The onboarding fact
//     `live_connection_exists`, which counts a live connection of any supplier and any status, is never read: it is
//     PFE-032's (its note of 2026-11-29).
//   - `supplyIds`, the current supply ids (`supply_source_ids.retired_at` NULL; PBE-080 rotates and retires them) of
//     the sources of those rows, ordered and without repeats. A Velexis row without a source (`supply_source_id` NULL,
//     PBE-086's note of 2026-11-28) adds none. An own source, the OTA's or another OTA's, is never among them: only
//     `velexis` rows of this OTA are read, and their composite foreign key keeps them on Velexis sources.
//   - `liveAccess`, whether the live access of `requestLiveAmadeus` can be requested, is requested or is there, by the
//     rules that operation applies (live-office.service.ts): `requested` while the OTA's live Velexis Amadeus connection
//     is `pending_verification`, `granted` once it has another status; without one, `requestable` when
//     `FEATURE_LIVE_SWITCH` is on, the plan has `limits.liveMode` (`planAllowsLiveMode`), the OTA is `active` and it has
//     no live Amadeus connection of its own credentials (`live_connection_exists` of the request), and `unavailable`
//     otherwise. Velexis's own live account is not looked at, so an owner can still ask: without one, the request
//     answers `409 CONFLICT` (`live_account_missing`) and alerts ops, which is how ops learn that it is wanted. The
//     answer is the same for every role; only owners may make the request.
// - The own-account sections (`ownAccounts`): the suppliers of the registry (`platform.suppliers`, ordered by id) that
//   an OTA may connect with its own account, each with its id and name. Before milestone M8 that is Amadeus, and only
//   while `FEATURE_OWN_AMADEUS` is on (OWN_ACCOUNT_SWITCHES); there is no PKFare entry (PBE-102 adds it) and no
//   selection (PBE-104).
//
// The path, the member names, the state and `liveAccess` values, the order of the supply ids and that Velexis's live
// account is not looked at: Proposed (lead), made after the owner's go for wave 75 and named in the wave's report,
// where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development
// wave"). Platform tables only, and only read: no tenant schema is touched (ADR-0003).
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types/platform";
import { AppError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import type { TenantMembership } from "../common/auth/tenant-role.guard";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { FeatureSwitches, type Feature } from "../common/features";
import { planAllowsLiveMode } from "./live-office.service";
import { AMADEUS_PROVIDER } from "./supplier-connections.repository";
import { SupplierRegistryRepository, type SupplierRecord } from "./supplier-registry.repository";
import { supplySells, type SupplyEnvironment } from "./supply-selling";

export type SuppliersPage = components["schemas"]["SuppliersPage"];
export type VelexisSupplyEnvironment = components["schemas"]["VelexisSupplyEnvironment"];
export type VelexisSupplyState = VelexisSupplyEnvironment["state"];
export type LiveAccess = components["schemas"]["VelexisSupply"]["liveAccess"];
export type OwnSupplierAccount = components["schemas"]["OwnSupplierAccount"];

/** The environments of the Velexis section, in the order of the answer. */
export const SUPPLIERS_PAGE_ENVIRONMENTS: readonly SupplyEnvironment[] = Object.freeze(["test", "live"]);

/**
 * The suppliers an OTA may connect with its own account before milestone M8, each with the milestone switch that
 * opens it (PADR-0015): Amadeus behind `FEATURE_OWN_AMADEUS`. PBE-102 adds PKFare with its own switch.
 */
export const OWN_ACCOUNT_SWITCHES: ReadonlyMap<string, Feature> = new Map([
  [AMADEUS_PROVIDER, "own_amadeus"],
]);

/** One of the OTA's Velexis rows, as the page reads it. */
export interface VelexisRow {
  readonly environment: string;
  readonly status: string;
  /** The current supply id of the row's source; `null` for a row without a source. */
  readonly supplyId: string | null;
}

/** What the page is computed from, read in one snapshot. */
export interface SuppliersPageFacts {
  /** `tenants.status`. */
  readonly tenantStatus: string;
  /** The `limits` of the OTA's plan; `null` without one. */
  readonly planLimits: unknown;
  /** Whether a Velexis row of the OTA sells in each environment (`supplySells`, scope `velexis`). */
  readonly selling: Readonly<Record<SupplyEnvironment, boolean>>;
  /** The OTA's Velexis rows (`credential_source = 'velexis'`) of every supplier. */
  readonly velexisRows: readonly VelexisRow[];
  /** The status of the OTA's live Velexis Amadeus connection; `null` without one. */
  readonly liveVelexisStatus: string | null;
  /** The OTA has a live Amadeus connection of its own credentials (`credential_source = 'tenant'`). */
  readonly liveOwnConnection: boolean;
  /** Every supplier of the registry, ordered by id. */
  readonly suppliers: readonly SupplierRecord[];
}

/** The state of the OTA's Velexis supply in one environment (see the file header). */
export function velexisState(selling: boolean, rows: readonly VelexisRow[]): VelexisSupplyState {
  if (selling) {
    return "selling";
  }
  if (rows.some((row) => row.status === "pending_verification")) {
    return "pending";
  }
  return rows.length > 0 ? "off" : "none";
}

/** The current supply ids of `rows`, ordered and without repeats; a row without a source adds none. */
export function supplyIdsOf(rows: readonly VelexisRow[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.supplyId !== null) {
      ids.add(row.supplyId);
    }
  }
  return [...ids].sort();
}

/** Whether live access can be requested, is requested or is there, by the rules of `requestLiveAmadeus`. */
export function liveAccessOf(
  facts: Pick<SuppliersPageFacts, "tenantStatus" | "planLimits" | "liveVelexisStatus" | "liveOwnConnection">,
  liveSwitchOn: boolean,
): LiveAccess {
  if (facts.liveVelexisStatus !== null) {
    return facts.liveVelexisStatus === "pending_verification" ? "requested" : "granted";
  }
  const requestable =
    liveSwitchOn &&
    planAllowsLiveMode(facts.planLimits) &&
    facts.tenantStatus === "active" &&
    !facts.liveOwnConnection;
  return requestable ? "requestable" : "unavailable";
}

/** The suppliers of `suppliers` that an OTA may connect with its own account now, in their order. */
export function ownAccountsOf(
  suppliers: readonly SupplierRecord[],
  isEnabled: (feature: Feature) => boolean,
): OwnSupplierAccount[] {
  return suppliers
    .filter((supplier) => {
      const feature = OWN_ACCOUNT_SWITCHES.get(supplier.id);
      return feature !== undefined && isEnabled(feature);
    })
    .map((supplier) => ({ supplierId: supplier.id, name: supplier.name }));
}

/** The answer of `getSuppliersPage` for `facts`, with the milestone switches of `isEnabled`. */
export function toSuppliersPage(
  facts: SuppliersPageFacts,
  isEnabled: (feature: Feature) => boolean,
): SuppliersPage {
  const environments = SUPPLIERS_PAGE_ENVIRONMENTS.map((environment): VelexisSupplyEnvironment => {
    const rows = facts.velexisRows.filter((row) => row.environment === environment);
    return {
      environment,
      state: velexisState(facts.selling[environment], rows),
      supplyIds: supplyIdsOf(rows),
    };
  });
  return {
    velexis: { environments, liveAccess: liveAccessOf(facts, isEnabled("live_switch")) },
    ownAccounts: ownAccountsOf(facts.suppliers, isEnabled),
  };
}

@Injectable()
export class SuppliersPageService {
  constructor(
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
    private readonly registry: SupplierRegistryRepository,
    private readonly features: FeatureSwitches,
  ) {}

  /**
   * getSuppliersPage: the Suppliers page of the caller's OTA (see the file header). A tenant gone between
   * TenantRoleGuard's read and this one answers `404`, as an unknown tenant does.
   */
  async get(membership: TenantMembership): Promise<SuppliersPage> {
    const facts = await this.db
      .transaction()
      .setIsolationLevel("repeatable read")
      .setAccessMode("read only")
      .execute((trx) => this.facts(trx, membership.tenantId));
    if (facts === undefined) {
      throw new AppError("NOT_FOUND");
    }
    return toSuppliersPage(facts, (feature) => this.features.isEnabled(feature));
  }

  /** The facts of the page for `tenantId`, read in `trx`; `undefined` when the tenant does not exist. */
  private async facts(trx: PlatformTransaction, tenantId: string): Promise<SuppliersPageFacts | undefined> {
    const tenant = await trx
      .selectFrom("platform.tenants as t")
      .leftJoin("platform.plans as p", "p.code", "t.plan_code")
      .select((eb) => [
        "t.status",
        "p.limits",
        supplySells(trx, tenantId, "test", { credentialSource: "velexis" }).as("test_selling"),
        supplySells(trx, tenantId, "live", { credentialSource: "velexis" }).as("live_selling"),
        eb
          .selectFrom("platform.supplier_connections as v")
          .select("v.status")
          .where("v.tenant_id", "=", tenantId)
          .where("v.provider", "=", AMADEUS_PROVIDER)
          .where("v.environment", "=", "live")
          .where("v.credential_source", "=", "velexis")
          .as("live_velexis_status"),
        eb
          .exists(
            eb
              .selectFrom("platform.supplier_connections as o")
              .select("o.id")
              .where("o.tenant_id", "=", tenantId)
              .where("o.provider", "=", AMADEUS_PROVIDER)
              .where("o.environment", "=", "live")
              .where("o.credential_source", "=", "tenant"),
          )
          .as("live_own_connection"),
      ])
      .where("t.id", "=", tenantId)
      .executeTakeFirst();
    if (tenant === undefined) {
      return undefined;
    }
    const rows = await trx
      .selectFrom("platform.supplier_connections as sc")
      .leftJoin("platform.supply_source_ids as si", (join) =>
        join.onRef("si.supply_source_id", "=", "sc.supply_source_id").on("si.retired_at", "is", null),
      )
      .select(["sc.environment", "sc.status", "si.supply_id"])
      .where("sc.tenant_id", "=", tenantId)
      .where("sc.credential_source", "=", "velexis")
      .orderBy("sc.environment")
      .orderBy("sc.id")
      .execute();
    return {
      tenantStatus: tenant.status,
      planLimits: tenant.limits ?? null,
      selling: { test: tenant.test_selling === true, live: tenant.live_selling === true },
      velexisRows: rows.map((row) => ({
        environment: row.environment,
        status: row.status,
        supplyId: row.supply_id,
      })),
      liveVelexisStatus: tenant.live_velexis_status ?? null,
      liveOwnConnection: tenant.live_own_connection === true,
      suppliers: await this.registry.listSuppliers(trx),
    };
  }
}
