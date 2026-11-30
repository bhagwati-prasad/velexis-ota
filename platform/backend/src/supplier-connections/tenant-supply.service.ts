// The per-tenant supply switch and the daily limit per OTA (PBE-082; ADR-0030 items 2, 23 and 27, PADR-0020 items 1,
// 9, 17 and 18; multi-supplier plan §4.4 and §4.6; platform/docs/api-inventory-admin.md §3). The platform admin's
// tenant page reads both with adminGetTenant (`sources`, and `toSupplyDailyLimit` of the tenant row) and changes them
// with adminSetSupplySourceState (`setSourceState`) and adminSetSupplyDailyLimit (`setDailyLimit`), each with a
// written reason (PADR-0006 Access item 5, checked and trimmed by the validation interceptor). The SQL is
// TenantSupplyRepository's.
//
// The switch of one source for one OTA (plan §4.4, the level "Per tenant"):
// - The OTA must be one the admin sees (MEMBER_VISIBLE_TENANT_STATUSES), read `FOR SHARE` first so it cannot change
//   status meanwhile, and the source one of Velexis's or the OTA's own; anything else answers `404 NOT_FOUND`.
// - Then the advisory lock of the OTA's connection of the source's supplier and environment, and the connection
//   `FOR UPDATE`. A connection on the source is switched. Without one, a Velexis source of a supplier other than
//   Amadeus gets the OTA's first connection on it (a Velexis source is off for an OTA until staff switch it on, and the
//   first switch creates the row); a Velexis Amadeus source answers `409 CONFLICT` with `details.reason =
//   no_connection`, because its connection comes with an office of the pool (provisioning, the live request,
//   adminAssignAmadeusOffice), and keeps selling as it did. Switching a source on while the OTA's connection of the
//   supplier, environment and credential source is on another source (or on none) answers `details.reason =
//   other_source`. A source on which the OTA has no connection is off for it, so switching it off writes nothing,
//   whichever of these cases holds.
// - A change writes one audit row `supply_source.tenant_state_changed` (target the source, the OTA, `before` and
//   `after` of `salesEnabled`, the reason, the supplier, the environment and the connection) and publishes the
//   OTA's `connection` invalidation after the commit, so the OTA backend reads the switch again. Asking for the state
//   the source already has writes and publishes nothing. The connection's `status` never changes here: `disabled`
//   stays the separate emergency stop (adminSetConnectionStatus).
//
// The daily limit (plan §4.6): one value per OTA, in minor units of the currency of Velexis's PKFare wallet per UTC
// calendar day, 0 by default ("no ticket is paid from the wallet until staff set a limit."). A change writes one audit
// row `tenant.supply_daily_limit_changed` (`before` and `after` of the amount, the reason) and publishes the OTA's
// `tenant` invalidation after the commit, because the OTA backend reads the value with the cached tenant row
// (`tenant:<tenantId>`, OBE-177). The same value writes and publishes nothing. Nothing here enforces the limit.
//
// The audit actions, the target type `supply_source`, the two `details.reason` values, that a request that changes
// nothing writes nothing, and the answer shapes: Proposed (lead), made after the owner's go for wave 74 and named in
// the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the
// proposals").
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types/platform";
import { AppError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import { AuditService } from "../audit/audit.service";
import { MEMBER_VISIBLE_TENANT_STATUSES } from "../common/auth/tenant-role.guard";
import { Clock } from "../common/clock";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { IdGenerator } from "../common/ids";
import { InvalidationPublisher, runInTransaction } from "../common/redis/invalidation.publisher";
import { AMADEUS_PROVIDER, SupplierConnectionsRepository } from "./supplier-connections.repository";
import type { SupplyEnvironment } from "./supply-selling";
import { TenantSupplyRepository, type TenantSupplySourceRow } from "./tenant-supply.repository";

export type AdminTenantSupplySource = components["schemas"]["AdminTenantSupplySource"];
export type AdminSupplyDailyLimit = components["schemas"]["AdminSupplyDailyLimit"];

/** The switch of one source for one OTA, as the controller passes it on. */
export interface SupplySourceStateChange {
  readonly salesEnabled: boolean;
  /** 5–500 characters, trimmed by the validation interceptor. */
  readonly reason: string;
}

/** The new daily limit of one OTA, as the controller passes it on. */
export interface SupplyDailyLimitChange {
  /** Minor units of the wallet's currency, 0 to Number.MAX_SAFE_INTEGER (the document's bounds). */
  readonly amount: number;
  /** 5–500 characters, trimmed by the validation interceptor. */
  readonly reason: string;
}

/** True when the admin sees a tenant of `status`. */
function isShownStatus(status: string | undefined): boolean {
  return status !== undefined && (MEMBER_VISIBLE_TENANT_STATUSES as readonly string[]).includes(status);
}

/** The API's `AdminTenantSupplySource` of a row of `TenantSupplyRepository.listForTenant`. */
export function toAdminTenantSupplySource(row: TenantSupplySourceRow): AdminTenantSupplySource {
  const salesEnabled = row.connection_sales_enabled === true;
  const supplierSalesEnabled = row.supplier_sales_enabled === true;
  return {
    id: row.id,
    supplierId: row.supplier_id,
    environment: row.environment as AdminTenantSupplySource["environment"],
    credentialSource: row.credential_source as AdminTenantSupplySource["credentialSource"],
    supplyId: row.supply_id,
    salesEnabled,
    connectionId: row.connection_id,
    connectionStatus: row.connection_status as AdminTenantSupplySource["connectionStatus"],
    supplierSalesEnabled,
    salesStop: row.sales_stop as AdminTenantSupplySource["salesStop"],
    sells:
      row.connection_status === "active" && salesEnabled && supplierSalesEnabled && row.sales_stop === null,
  };
}

/**
 * The API's `AdminSupplyDailyLimit` of the stored `tenants.supply_daily_limit_minor`, an int8 that @velexis/db reads as
 * a string (its CHECK keeps it a safe integer): adminGetTenant maps the tenant row it reads with it.
 */
export function toSupplyDailyLimit(stored: string): AdminSupplyDailyLimit {
  return { amount: Number(stored) };
}

@Injectable()
export class TenantSupplyService {
  constructor(
    private readonly supply: TenantSupplyRepository,
    private readonly connections: SupplierConnectionsRepository,
    private readonly audit: AuditService,
    private readonly invalidations: InvalidationPublisher,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
  ) {}

  /** adminGetTenant's `supplySources`: the OTA's supply sources with their levels (see the file header). */
  async sources(
    tenantId: string,
    db: PlatformDb | PlatformTransaction = this.db,
  ): Promise<AdminTenantSupplySource[]> {
    return (await this.supply.listForTenant(tenantId, db)).map(toAdminTenantSupplySource);
  }

  /** adminSetSupplySourceState: switches the source `sourceId` on or off for the OTA `tenantId` (see the file header). */
  async setSourceState(
    accountId: string,
    tenantId: string,
    sourceId: string,
    change: SupplySourceStateChange,
  ): Promise<AdminTenantSupplySource> {
    return runInTransaction(this.db, async (trx) => {
      if (!isShownStatus(await this.connections.tenantStatusForShare(trx, tenantId))) {
        throw new AppError("NOT_FOUND");
      }
      const [source] = await this.supply.listForTenant(tenantId, trx, sourceId);
      if (source === undefined) {
        throw new AppError("NOT_FOUND");
      }
      const environment = source.environment as SupplyEnvironment;
      const credentialSource = source.credential_source as "velexis" | "tenant";
      await this.supply.lockTenantSupplierEnvironment(trx, tenantId, source.supplier_id, environment);
      const connection = await this.supply.lockConnection(
        trx,
        tenantId,
        source.supplier_id,
        environment,
        credentialSource,
      );
      const now = this.clock.now();
      let connectionId: string;
      if (connection !== undefined) {
        if (connection.supply_source_id !== source.id) {
          // The OTA has no connection on this source, so it is off for the OTA: switching it off changes nothing.
          if (!change.salesEnabled) {
            return this.sourceOf(trx, tenantId, source.id);
          }
          throw new AppError("CONFLICT", { details: { reason: "other_source" } });
        }
        if (connection.sales_enabled === change.salesEnabled) {
          return this.sourceOf(trx, tenantId, source.id);
        }
        await this.supply.setSalesEnabled(trx, connection.id, change.salesEnabled, now);
        connectionId = connection.id;
      } else if (credentialSource === "velexis" && source.supplier_id !== AMADEUS_PROVIDER) {
        // A Velexis source is off for an OTA until staff switch it on: switching it off changes nothing.
        if (!change.salesEnabled) {
          return this.sourceOf(trx, tenantId, source.id);
        }
        connectionId = this.ids.new("sc");
        await this.supply.insertVelexisSourceConnection(trx, {
          id: connectionId,
          tenantId,
          supplierId: source.supplier_id,
          environment,
          supplySourceId: source.id,
          salesEnabled: true,
          createdByAccountId: accountId,
          now,
        });
      } else if (!change.salesEnabled) {
        // No connection on the source: it is already off for the OTA.
        return this.sourceOf(trx, tenantId, source.id);
      } else {
        throw new AppError("CONFLICT", { details: { reason: "no_connection" } });
      }
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: accountId,
        action: "supply_source.tenant_state_changed",
        targetType: "supply_source",
        targetId: source.id,
        tenantId,
        before: { salesEnabled: !change.salesEnabled },
        after: { salesEnabled: change.salesEnabled },
        details: {
          supplierId: source.supplier_id,
          environment,
          credentialSource,
          connectionId,
          reason: change.reason,
        },
      });
      this.invalidations.publishAfterCommit(trx, { v: 1, type: "connection", tenantId });
      return this.sourceOf(trx, tenantId, source.id);
    });
  }

  /** adminSetSupplyDailyLimit: sets the daily limit of the OTA `tenantId` (see the file header). */
  async setDailyLimit(
    accountId: string,
    tenantId: string,
    change: SupplyDailyLimitChange,
  ): Promise<AdminSupplyDailyLimit> {
    return runInTransaction(this.db, async (trx) => {
      const tenant = await this.supply.lockTenantLimit(trx, tenantId);
      if (tenant === undefined || !isShownStatus(tenant.status)) {
        throw new AppError("NOT_FOUND");
      }
      const before = toSupplyDailyLimit(tenant.supply_daily_limit_minor).amount;
      if (before === change.amount) {
        return { amount: before };
      }
      await this.supply.setDailyLimit(trx, tenantId, change.amount, this.clock.now());
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: accountId,
        action: "tenant.supply_daily_limit_changed",
        targetType: "tenant",
        targetId: tenantId,
        tenantId,
        tenantKey: tenant.key,
        before: { supplyDailyLimit: before },
        after: { supplyDailyLimit: change.amount },
        details: { reason: change.reason },
      });
      this.invalidations.publishAfterCommit(trx, { v: 1, type: "tenant", id: tenantId });
      return { amount: change.amount };
    });
  }

  /** The source `sourceId` of the OTA as adminGetTenant shows it, read in `trx`. */
  private async sourceOf(
    trx: PlatformTransaction,
    tenantId: string,
    sourceId: string,
  ): Promise<AdminTenantSupplySource> {
    const [row] = await this.supply.listForTenant(tenantId, trx, sourceId);
    if (row === undefined) {
      throw new AppError("NOT_FOUND");
    }
    return toAdminTenantSupplySource(row);
  }
}
