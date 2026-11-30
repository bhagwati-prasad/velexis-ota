// The global supplier switch and the staff stop of a Velexis source, as the platform admin uses them (PBE-081;
// platform/docs/api-inventory-admin.md §11, ADR-0030 item 2, PADR-0020 items 1, 9 and 10, multi-supplier plan §4.4).
// Who may call them is AdminAuthGuard's (`platform_admin`); the reason of the two writes was trimmed and checked
// (5–500 characters) by the validation interceptor (`x-reason-required`).
//
// - `list` (adminListSuppliers): every supplier, its global state in `test` and `live`, and its Velexis sources with
//   their current supply id, their Velexis account and their stop (who set it, the admin of a staff stop, when and
//   why). The OTAs' own sources are left out, and nothing holds a key, a signature, a ciphertext or a balance.
// - `setState` (adminSetSupplierState): one transaction locks the supplier's row of the environment
//   (`supplier_environments`; `404 NOT_FOUND` for a supplier the platform does not know) and sets `sales_enabled`
//   (`version + 1`), with one `supplier.state_changed` audit row (`actor_type = 'platform_admin'`, the state before
//   and after, the environment and the reason) and, after the commit, the `supplier` invalidation of the supplier and
//   environment. Off covers every source of the supplier in that environment, the OTAs' own accounts included (the
//   rule of supply-selling.ts reads the switch for every connection). A request for the current state writes nothing.
// - `setSourceStop` (adminSetSupplySourceStop): the one stop function of SupplySourceStops, with the admin as the
//   actor: `stopped: true` sets a staff stop, `false` lifts any stop.
//
// Neither write touches a connection: `supplier_connections.status = 'disabled'` stays the separate emergency stop
// (PADR-0020 item 10). The answers are the supplier and the source as `list` shows them, read in the transaction of
// the write. Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner
// may change it: the answers' shapes, the order of the suppliers and of their sources, the audit action
// `supplier.state_changed` with the target type `supplier`, and that a request for the current state writes nothing.
// 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types/platform";
import { AppError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import { AuditService } from "../audit/audit.service";
import { Clock } from "../common/clock";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { InvalidationPublisher, runInTransaction } from "../common/redis/invalidation.publisher";
import {
  REGISTRY_ENVIRONMENTS,
  SupplierRegistryRepository,
  stopKindOf,
  type RegistryEnvironment,
  type SupplierEnvironmentRecord,
  type SupplierRecord,
  type SupplySourceRecord,
} from "./supplier-registry.repository";
import { SupplySourceStops } from "./supply-source-stops";

export type AdminSupplierList = components["schemas"]["AdminSupplierList"];
export type AdminSupplier = components["schemas"]["AdminSupplier"];
export type AdminSupplierSource = components["schemas"]["AdminSupplierSource"];
export type SetSupplierStateRequest = components["schemas"]["SetSupplierStateRequest"];
export type SetSupplySourceStopRequest = components["schemas"]["SetSupplySourceStopRequest"];

/** The API's source of a registry row: never a key, a signature, a ciphertext or a balance. */
export function toAdminSupplierSource(row: SupplySourceRecord): AdminSupplierSource {
  const kind = stopKindOf(row);
  return {
    id: row.id,
    environment: row.environment as AdminSupplierSource["environment"],
    accountId: row.account_id,
    supplyId: row.supply_id,
    stop:
      kind === null || row.sales_stop_at === null || row.sales_stop_reason === null
        ? null
        : {
            setBy: kind,
            setByAccount:
              kind === "staff" &&
              row.sales_stop_by_account_id !== null &&
              row.sales_stop_by_full_name !== null
                ? { accountId: row.sales_stop_by_account_id, fullName: row.sales_stop_by_full_name }
                : null,
            setAt: row.sales_stop_at.toISOString(),
            reason: row.sales_stop_reason,
          },
  };
}

/**
 * The API's supplier of its rows: the state in each environment, `test` then `live` (an environment without a row,
 * which the migrations do not leave, is left out), and its Velexis sources in the order they were read.
 */
export function toAdminSupplier(
  supplier: SupplierRecord,
  environments: readonly SupplierEnvironmentRecord[],
  sources: readonly SupplySourceRecord[],
): AdminSupplier {
  const states = REGISTRY_ENVIRONMENTS.flatMap((environment) => {
    const row = environments.find(
      (each) => each.supplier_id === supplier.id && each.environment === environment,
    );
    return row === undefined
      ? []
      : [{ environment, salesEnabled: row.sales_enabled, updatedAt: row.updated_at.toISOString() }];
  });
  return {
    id: supplier.id,
    name: supplier.name,
    environments: states,
    sources: sources.filter((source) => source.supplier_id === supplier.id).map(toAdminSupplierSource),
  };
}

@Injectable()
export class SupplierSwitchesService {
  constructor(
    private readonly registry: SupplierRegistryRepository,
    private readonly stops: SupplySourceStops,
    private readonly audit: AuditService,
    private readonly invalidations: InvalidationPublisher,
    private readonly clock: Clock,
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
  ) {}

  /** Every supplier with its global state and its Velexis sources (adminListSuppliers). */
  async list(): Promise<AdminSupplierList> {
    const suppliers = await this.registry.listSuppliers(this.db);
    const [environments, sources] = await Promise.all([
      this.registry.listEnvironments(this.db),
      this.registry.listVelexisSources(this.db),
    ]);
    return { data: suppliers.map((supplier) => toAdminSupplier(supplier, environments, sources)) };
  }

  /** Switches `supplierId` on or off in `environment` for the platform admin `accountId` (see the file header). */
  async setState(
    accountId: string,
    supplierId: string,
    environment: RegistryEnvironment,
    request: SetSupplierStateRequest,
  ): Promise<AdminSupplier> {
    return runInTransaction(this.db, async (trx) => {
      const supplier = await this.registry.findSupplier(trx, supplierId);
      const state =
        supplier === undefined
          ? undefined
          : await this.registry.lockEnvironment(trx, supplierId, environment);
      if (supplier === undefined || state === undefined) {
        throw new AppError("NOT_FOUND");
      }
      if (state.sales_enabled !== request.salesEnabled) {
        await this.registry.setEnvironmentSales(
          trx,
          supplierId,
          environment,
          request.salesEnabled,
          this.clock.now(),
        );
        await this.audit.record(trx, {
          actorType: "platform_admin",
          actorAccountId: accountId,
          action: "supplier.state_changed",
          targetType: "supplier",
          targetId: supplierId,
          before: { salesEnabled: state.sales_enabled },
          after: { salesEnabled: request.salesEnabled },
          details: { environment, reason: request.reason },
        });
        this.invalidations.publishAfterCommit(trx, { v: 1, type: "supplier", supplierId, environment });
      }
      return this.supplierIn(trx, supplier);
    });
  }

  /** Sets or lifts the stop of the Velexis source `sourceId` for the platform admin `accountId` (see the file header). */
  async setSourceStop(
    accountId: string,
    sourceId: string,
    request: SetSupplySourceStopRequest,
  ): Promise<AdminSupplierSource> {
    const { source } = await this.stops.change(
      sourceId,
      { stopped: request.stopped, reason: request.reason },
      { type: "platform_admin", accountId },
    );
    return toAdminSupplierSource(source);
  }

  /** `supplier` as `list` shows it, read in `trx`. */
  private async supplierIn(trx: PlatformTransaction, supplier: SupplierRecord): Promise<AdminSupplier> {
    const environments = await this.registry.listEnvironments(trx, [supplier.id]);
    const sources = await this.registry.listVelexisSources(trx, [supplier.id]);
    return toAdminSupplier(supplier, environments, sources);
  }
}
