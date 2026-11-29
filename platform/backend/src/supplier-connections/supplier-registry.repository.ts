// The supplier registry as the platform admin reads and changes it (PBE-081; platform/docs/data-model.md §4.11,
// PADR-0020 items 1, 9 and 10): the suppliers, their global state per environment (`supplier_environments`) and their
// Velexis sources (`supply_sources` with `credential_source = 'velexis'`) with the current supply id, the Velexis
// account each sells through and the stop of each. Two writes, each on a row the caller locked in its transaction:
// the global switch of one supplier in one environment, and the stop of one source.
//
// Nothing here reads or answers a key, a signature, a ciphertext or a balance: the columns of `supplier_accounts` and
// `amadeus_accounts` that it touches are their ids and the source they sell through. The platform tables only: no
// tenant schema is touched (ADR-0003). The OTA backend reads the same rows through its own column grants (OBE-146).
import { Injectable } from "@nestjs/common";
import type { PlatformTransaction } from "../audit/audit.repository";
import type { PlatformDb } from "../common/database";

/** An environment of the supply registry. */
export type RegistryEnvironment = "test" | "live";

/** Who may set a stop on a source (`supply_sources_sales_stop_ck`, migration 0005). */
export type SupplyStopKind = "staff" | "wallet_watch" | "balance_refusal";

/** The environments in the order the admin lists them. */
export const REGISTRY_ENVIRONMENTS: readonly RegistryEnvironment[] = ["test", "live"];

/** A supplier row. */
export interface SupplierRecord {
  readonly id: string;
  readonly name: string;
}

/** The global state of a supplier in one environment. */
export interface SupplierEnvironmentRecord {
  readonly supplier_id: string;
  readonly environment: string;
  readonly sales_enabled: boolean;
  readonly version: number;
  readonly updated_at: Date;
}

/** A supply source with its stop, its current supply id and the Velexis account it sells through. */
export interface SupplySourceRecord {
  readonly id: string;
  readonly supplier_id: string;
  readonly environment: string;
  readonly credential_source: string;
  readonly tenant_id: string | null;
  readonly sales_stop: string | null;
  readonly sales_stop_at: Date | null;
  readonly sales_stop_reason: string | null;
  readonly sales_stop_by_account_id: string | null;
  /** The full name of the admin who set a staff stop; `null` without one, or once that account is gone. */
  readonly sales_stop_by_full_name: string | null;
  /** The current supply id (`retired_at` NULL), if the source has one. */
  readonly supply_id: string | null;
  /** The Velexis Amadeus account (`ama_…`) or supplier account (`sac_…`) whose source this is, if any. */
  readonly account_id: string | null;
  readonly version: number;
}

/** The stop to write on a source: who set it, when, why and, for staff, the admin. */
export interface SupplyStopWrite {
  readonly kind: SupplyStopKind;
  readonly at: Date;
  readonly reason: string;
  readonly byAccountId: string | null;
}

/** The stop of `row`, or `null` when it has none. */
export function stopKindOf(row: Pick<SupplySourceRecord, "sales_stop">): SupplyStopKind | null {
  return row.sales_stop === null ? null : (row.sales_stop as SupplyStopKind);
}

@Injectable()
export class SupplierRegistryRepository {
  /** Every supplier, ordered by id. */
  async listSuppliers(db: PlatformDb | PlatformTransaction): Promise<SupplierRecord[]> {
    return db.selectFrom("platform.suppliers").select(["id", "name"]).orderBy("id").execute();
  }

  /** The supplier `supplierId`, or `undefined`. */
  async findSupplier(
    db: PlatformDb | PlatformTransaction,
    supplierId: string,
  ): Promise<SupplierRecord | undefined> {
    return db
      .selectFrom("platform.suppliers")
      .select(["id", "name"])
      .where("id", "=", supplierId)
      .executeTakeFirst();
  }

  /** The global states of `supplierIds` (every supplier when not given), by supplier and environment. */
  async listEnvironments(
    db: PlatformDb | PlatformTransaction,
    supplierIds?: readonly string[],
  ): Promise<SupplierEnvironmentRecord[]> {
    let query = db
      .selectFrom("platform.supplier_environments")
      .select(["supplier_id", "environment", "sales_enabled", "version", "updated_at"])
      .orderBy("supplier_id")
      .orderBy("environment", "desc");
    if (supplierIds !== undefined) {
      if (supplierIds.length === 0) {
        return [];
      }
      query = query.where("supplier_id", "in", [...supplierIds]);
    }
    return query.execute();
  }

  /** The global state of `supplierId` in `environment`, locked for the rest of `trx` (`FOR UPDATE`), or `undefined`. */
  async lockEnvironment(
    trx: PlatformTransaction,
    supplierId: string,
    environment: RegistryEnvironment,
  ): Promise<SupplierEnvironmentRecord | undefined> {
    return trx
      .selectFrom("platform.supplier_environments")
      .select(["supplier_id", "environment", "sales_enabled", "version", "updated_at"])
      .where("supplier_id", "=", supplierId)
      .where("environment", "=", environment)
      .forUpdate()
      .executeTakeFirst();
  }

  /** Sets the global switch of a row that `lockEnvironment` locked: `sales_enabled`, `version + 1`, `updated_at`. */
  async setEnvironmentSales(
    trx: PlatformTransaction,
    supplierId: string,
    environment: RegistryEnvironment,
    salesEnabled: boolean,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable("platform.supplier_environments")
      .set((eb) => ({ sales_enabled: salesEnabled, version: eb("version", "+", 1), updated_at: now }))
      .where("supplier_id", "=", supplierId)
      .where("environment", "=", environment)
      .executeTakeFirstOrThrow();
  }

  /**
   * The Velexis sources of `supplierIds` (every supplier when not given), ordered by supplier, environment (`test`
   * first) and id. The OTAs' own sources are left out.
   */
  async listVelexisSources(
    db: PlatformDb | PlatformTransaction,
    supplierIds?: readonly string[],
  ): Promise<SupplySourceRecord[]> {
    if (supplierIds !== undefined && supplierIds.length === 0) {
      return [];
    }
    let query = this.sources(db).where("ss.credential_source", "=", "velexis");
    if (supplierIds !== undefined) {
      query = query.where("ss.supplier_id", "in", [...supplierIds]);
    }
    return query.orderBy("ss.supplier_id").orderBy("ss.environment", "desc").orderBy("ss.id").execute();
  }

  /** The source `sourceId` as `listVelexisSources` reads it (of either owner), or `undefined`. */
  async findSource(
    db: PlatformDb | PlatformTransaction,
    sourceId: string,
  ): Promise<SupplySourceRecord | undefined> {
    return this.sources(db).where("ss.id", "=", sourceId).executeTakeFirst();
  }

  /**
   * Locks the source `sourceId` for the rest of `trx` (`FOR UPDATE` of its `supply_sources` row only) and reads it as
   * `findSource` does, or `undefined` for an unknown id.
   */
  async lockSource(trx: PlatformTransaction, sourceId: string): Promise<SupplySourceRecord | undefined> {
    const locked = await trx
      .selectFrom("platform.supply_sources")
      .select("id")
      .where("id", "=", sourceId)
      .forUpdate()
      .executeTakeFirst();
    return locked === undefined ? undefined : this.findSource(trx, sourceId);
  }

  /**
   * Writes the stop of a source that `lockSource` locked, or lifts it (`stop` null: the four stop columns NULL), with
   * `version + 1` and `updated_at`.
   */
  async setStop(
    trx: PlatformTransaction,
    sourceId: string,
    stop: SupplyStopWrite | null,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable("platform.supply_sources")
      .set((eb) => ({
        sales_stop: stop?.kind ?? null,
        sales_stop_at: stop?.at ?? null,
        sales_stop_reason: stop?.reason ?? null,
        sales_stop_by_account_id: stop?.byAccountId ?? null,
        version: eb("version", "+", 1),
        updated_at: now,
      }))
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
  }

  /** The select of a source with its current supply id, its Velexis account and the admin of a staff stop. */
  private sources(db: PlatformDb | PlatformTransaction) {
    return db
      .selectFrom("platform.supply_sources as ss")
      .leftJoin("platform.accounts as stopper", "stopper.id", "ss.sales_stop_by_account_id")
      .select((eb) => [
        "ss.id",
        "ss.supplier_id",
        "ss.environment",
        "ss.credential_source",
        "ss.tenant_id",
        "ss.sales_stop",
        "ss.sales_stop_at",
        "ss.sales_stop_reason",
        "ss.sales_stop_by_account_id",
        "stopper.full_name as sales_stop_by_full_name",
        "ss.version",
        eb
          .selectFrom("platform.supply_source_ids as sid")
          .select("sid.supply_id")
          .whereRef("sid.supply_source_id", "=", "ss.id")
          .where("sid.retired_at", "is", null)
          .limit(1)
          .as("supply_id"),
        eb.fn
          .coalesce(
            eb
              .selectFrom("platform.amadeus_accounts as ama")
              .select("ama.id")
              .whereRef("ama.supply_source_id", "=", "ss.id")
              .limit(1),
            eb
              .selectFrom("platform.supplier_accounts as sac")
              .select("sac.id")
              .whereRef("sac.supply_source_id", "=", "ss.id")
              .limit(1),
          )
          .as("account_id"),
      ]);
  }
}
