// The supply registry's sources and their supply ids (`supply_sources`, `supply_source_ids`; PBE-078's tables, PBE-080's
// writes; platform/docs/architecture.md §2.1: SupplierConnectionsModule owns them). Kysely on the process's
// `PLATFORM_DB` or the caller's transaction, schema-qualified tables (ADR-0005).
//
// The id history is append-only (migration 0008): a source with ids is never deleted, and velexis_platform_app inserts
// ids and sets `retired_at` once, nothing else. `insertSupplyIdIfNew` names the primary key as its conflict target, so
// an id that the table holds already inserts nothing and the caller draws again (SupplySources.issueSupplyId), while a
// second current id of a source still fails on `supply_source_ids_current_uq`.
import { Inject, Injectable } from "@nestjs/common";
import { sql, type PlatformDatabase, type Selectable } from "@velexis/db";
import type { PlatformTransaction } from "../audit/audit.repository";
import { PLATFORM_DB, type PlatformDb } from "../common/database";

/** A `platform.supply_sources` row. */
export type SupplySourceRecord = Selectable<PlatformDatabase["platform.supply_sources"]>;

/** A `platform.supply_source_ids` row. */
export type SupplyIdRecord = Selectable<PlatformDatabase["platform.supply_source_ids"]>;

/** Whose account a source is: one of Velexis's, or the OTA's own (`supply_sources.credential_source`). */
export type SupplyCredentialSource = "velexis" | "tenant";

/** The columns of a new source. */
export interface SupplySourceInsert {
  readonly id: string;
  readonly supplierId: string;
  readonly environment: string;
  readonly credentialSource: SupplyCredentialSource;
  /** The OTA of an own source; `null` for a Velexis source (`supply_sources_owner_ck`). */
  readonly tenantId: string | null;
  readonly now: Date;
}

/** The OTA of an own source, as the admin's answers name it. */
export interface SupplySourceTenant {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

@Injectable()
export class SupplySourcesRepository {
  constructor(@Inject(PLATFORM_DB) private readonly db: PlatformDb) {}

  /** Inserts a source without a stop, at version 1. */
  async insertSource(trx: PlatformTransaction, row: SupplySourceInsert): Promise<SupplySourceRecord> {
    return trx
      .insertInto("platform.supply_sources")
      .values({
        id: row.id,
        supplier_id: row.supplierId,
        environment: row.environment,
        credential_source: row.credentialSource,
        tenant_id: row.tenantId,
        created_at: row.now,
        updated_at: row.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * Inserts `supplyId` as the current id of `sourceId`, issued at `issuedAt`, unless the table holds that id already
   * (`ON CONFLICT (supply_id) DO NOTHING`, so the transaction stays usable); `undefined` when it did not insert.
   */
  async insertSupplyIdIfNew(
    trx: PlatformTransaction,
    sourceId: string,
    supplyId: string,
    issuedAt: Date,
  ): Promise<SupplyIdRecord | undefined> {
    return trx
      .insertInto("platform.supply_source_ids")
      .values({ supply_id: supplyId, supply_source_id: sourceId, issued_at: issuedAt })
      .onConflict((conflict) => conflict.column("supply_id").doNothing())
      .returningAll()
      .executeTakeFirst();
  }

  /** The source `id`, locked for the rest of the caller's transaction (`FOR UPDATE`). */
  async lockSource(trx: PlatformTransaction, id: string): Promise<SupplySourceRecord | undefined> {
    return trx
      .selectFrom("platform.supply_sources")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
  }

  /** The source `id`. */
  async findSource(
    id: string,
    db: PlatformDb | PlatformTransaction = this.db,
  ): Promise<SupplySourceRecord | undefined> {
    return db.selectFrom("platform.supply_sources").selectAll().where("id", "=", id).executeTakeFirst();
  }

  /**
   * Retires the current id of a source locked by `lockSource` at `now`, or at its issue time when that is later (the
   * CHECK `supply_source_ids_dates_ck`), and answers it; `undefined` when the source has no current id.
   */
  async retireCurrent(
    trx: PlatformTransaction,
    sourceId: string,
    now: Date,
  ): Promise<SupplyIdRecord | undefined> {
    return trx
      .updateTable("platform.supply_source_ids")
      .set({ retired_at: sql<Date>`greatest(${now}::timestamptz, issued_at)` })
      .where("supply_source_id", "=", sourceId)
      .where("retired_at", "is", null)
      .returningAll()
      .executeTakeFirst();
  }

  /** The supply id `supplyId`, current or old. */
  async findSupplyId(
    supplyId: string,
    db: PlatformDb | PlatformTransaction = this.db,
  ): Promise<SupplyIdRecord | undefined> {
    return db
      .selectFrom("platform.supply_source_ids")
      .selectAll()
      .where("supply_id", "=", supplyId)
      .executeTakeFirst();
  }

  /** Every id of the source, newest first. */
  async history(sourceId: string, db: PlatformDb | PlatformTransaction = this.db): Promise<SupplyIdRecord[]> {
    return db
      .selectFrom("platform.supply_source_ids")
      .selectAll()
      .where("supply_source_id", "=", sourceId)
      .orderBy("issued_at", "desc")
      .orderBy(sql`retired_at IS NULL`, "desc")
      .orderBy("supply_id", "desc")
      .execute();
  }

  /** The OTA `tenantId` by id, key and name; `undefined` for an unknown id. */
  async tenant(
    tenantId: string,
    db: PlatformDb | PlatformTransaction = this.db,
  ): Promise<SupplySourceTenant | undefined> {
    return db
      .selectFrom("platform.tenants")
      .select(["id", "key", "name"])
      .where("id", "=", tenantId)
      .executeTakeFirst();
  }

  /** The supply source of the connection `connectionId` (`null` while it has none), read in `trx`. */
  async connectionSource(trx: PlatformTransaction, connectionId: string): Promise<string | null> {
    const row = await trx
      .selectFrom("platform.supplier_connections")
      .select("supply_source_id")
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();
    return row.supply_source_id;
  }

  /**
   * Points the connection `connectionId`, which has no source, at `sourceId`. The row's version and `updated_at` stay:
   * no answer carries the source, and the write that made the connection already counted.
   */
  async setConnectionSource(trx: PlatformTransaction, connectionId: string, sourceId: string): Promise<void> {
    await trx
      .updateTable("platform.supplier_connections")
      .set({ supply_source_id: sourceId })
      .where("id", "=", connectionId)
      .where("supply_source_id", "is", null)
      .executeTakeFirstOrThrow();
  }
}
