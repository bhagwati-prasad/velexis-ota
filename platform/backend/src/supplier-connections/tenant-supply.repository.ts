// The per-tenant reads and writes of the supply registry (PBE-082; ADR-0030 items 2, 23 and 27, PADR-0020 items 1, 9,
// 17 and 18; multi-supplier plan §4.4 and §4.6; platform/docs/data-model.md §4.11 and §4.14): the OTA's supply
// sources with their levels, the per-tenant switch of a source and the OTA's daily limit.
//
// - The sources of an OTA are every Velexis source (`credential_source = 'velexis'`: one of Velexis's accounts, which
//   serves every OTA) and the OTA's own (`tenant_id` = the OTA), each with its current supply id, the supplier's
//   global switch in its environment, its stop, and the OTA's connection on it (`supplier_connections.supply_source_id`
//   = the source, `tenant_id` = the OTA: at most one, by `supplier_connections_env_source_uq` and the composite
//   foreign key on the source's supplier, environment and credential source).
// - The per-tenant switch is `supplier_connections.sales_enabled`. A write first takes the transaction-level advisory
//   lock of the OTA's connection of the supplier and environment (`lockTenantSupplierEnvironment`: for Amadeus the very
//   key of SupplierConnectionsRepository.lockTenantEnvironment, so the switch and the office pool's writers of that
//   row serialise), then the connection `FOR UPDATE`. The switch changes `updated_at` and keeps the row's `version`:
//   the switch is not part of `AmadeusConnection`, so a pending settings edit keeps its `If-Match`.
// - A Velexis source of a supplier other than Amadeus reaches its account through the source, so the OTA's first
//   switch inserts the OTA's `velexis` row on it (`insertVelexisSourceConnection`, the shape
//   `supplier_connections_source_ck` asks: no credentials, no Amadeus account, the supply source).
// - The daily limit is `tenants.supply_daily_limit_minor` (0009). This module writes that one column of `tenants`:
//   the tenants repository is not part of PBE-082's files, and the column belongs to the supply registry's rules.
//   `lockTenantLimit` takes the tenant `FOR NO KEY UPDATE` (the lock an UPDATE takes, which leaves the foreign keys to
//   the tenant free), and `setDailyLimit` writes the value with `updated_at` and keeps `version`: the limit is not part
//   of `Tenant` or `AdminTenant`, so the owner's profile edit and adminUpdateTenant keep their `If-Match`.
//
// The column, the module that writes it, the order of the sources and that neither switch changes a `version`:
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). Platform tables only: no tenant
// schema is touched (ADR-0003).
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "@velexis/db";
import type { PlatformTransaction } from "../audit/audit.repository";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import type { SupplyEnvironment } from "./supply-selling";

/** A supply source of an OTA with its levels and the OTA's connection on it, as `listForTenant` reads it. */
export interface TenantSupplySourceRow {
  readonly id: string;
  readonly supplier_id: string;
  readonly environment: string;
  readonly credential_source: string;
  /** The OTA of an own source; `null` for a Velexis source. */
  readonly tenant_id: string | null;
  readonly sales_stop: string | null;
  /** The current supply id; `null` only for a source without one. */
  readonly supply_id: string | null;
  /** The supplier's global switch in the environment; `null` when the registry has no row for it. */
  readonly supplier_sales_enabled: boolean | null;
  readonly connection_id: string | null;
  readonly connection_status: string | null;
  readonly connection_sales_enabled: boolean | null;
}

/** The OTA's connection of one supplier, environment and credential source, as the switch locks it. */
export interface TenantSupplyConnection {
  readonly id: string;
  readonly supply_source_id: string | null;
  readonly sales_enabled: boolean;
  readonly status: string;
}

/** The columns of the OTA's first connection on a Velexis source of a supplier other than Amadeus. */
export interface VelexisSourceConnectionInsert {
  readonly id: string;
  readonly tenantId: string;
  readonly supplierId: string;
  readonly environment: SupplyEnvironment;
  readonly supplySourceId: string;
  readonly salesEnabled: boolean;
  readonly createdByAccountId: string;
  readonly now: Date;
}

/** The tenant as the limit's change reads it under its lock. */
export interface TenantLimitRow {
  readonly status: string;
  readonly key: string;
  /** An int8, which @velexis/db reads as a string. */
  readonly supply_daily_limit_minor: string;
}

@Injectable()
export class TenantSupplyRepository {
  constructor(@Inject(PLATFORM_DB) private readonly db: PlatformDb) {}

  /**
   * The supply sources of the OTA `tenantId` (see the file header), read on `db`, ordered by supplier, environment
   * (`test` first), whose account (Velexis's first) and id; `sourceId` narrows them to one.
   */
  async listForTenant(
    tenantId: string,
    db: PlatformDb | PlatformTransaction = this.db,
    sourceId?: string,
  ): Promise<TenantSupplySourceRow[]> {
    let query = db
      .selectFrom("platform.supply_sources as ss")
      .leftJoin("platform.supply_source_ids as si", (join) =>
        join.onRef("si.supply_source_id", "=", "ss.id").on("si.retired_at", "is", null),
      )
      .leftJoin("platform.supplier_environments as se", (join) =>
        join.onRef("se.supplier_id", "=", "ss.supplier_id").onRef("se.environment", "=", "ss.environment"),
      )
      .leftJoin("platform.supplier_connections as sc", (join) =>
        join.onRef("sc.supply_source_id", "=", "ss.id").on("sc.tenant_id", "=", tenantId),
      )
      .select([
        "ss.id",
        "ss.supplier_id",
        "ss.environment",
        "ss.credential_source",
        "ss.tenant_id",
        "ss.sales_stop",
        "si.supply_id",
        "se.sales_enabled as supplier_sales_enabled",
        "sc.id as connection_id",
        "sc.status as connection_status",
        "sc.sales_enabled as connection_sales_enabled",
      ])
      .where((eb) => eb.or([eb("ss.credential_source", "=", "velexis"), eb("ss.tenant_id", "=", tenantId)]));
    if (sourceId !== undefined) {
      query = query.where("ss.id", "=", sourceId);
    }
    return query
      .orderBy("ss.supplier_id")
      .orderBy(sql`ss.environment = 'live'`)
      .orderBy(sql`ss.credential_source = 'tenant'`)
      .orderBy("ss.id")
      .execute();
  }

  /**
   * Waits until no other transaction holds the lock of the OTA's connection of `supplierId` in `environment`, and
   * holds it until `trx` ends (`pg_advisory_xact_lock`). For Amadeus it is the key of
   * SupplierConnectionsRepository.lockTenantEnvironment.
   */
  async lockTenantSupplierEnvironment(
    trx: PlatformTransaction,
    tenantId: string,
    supplierId: string,
    environment: SupplyEnvironment,
  ): Promise<void> {
    const key = `platform.supplier_connections:${tenantId}:${supplierId}:${environment}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }

  /** The OTA's connection of the supplier, environment and credential source, locked for the rest of `trx`. */
  async lockConnection(
    trx: PlatformTransaction,
    tenantId: string,
    supplierId: string,
    environment: SupplyEnvironment,
    credentialSource: "velexis" | "tenant",
  ): Promise<TenantSupplyConnection | undefined> {
    return trx
      .selectFrom("platform.supplier_connections")
      .select(["id", "supply_source_id", "sales_enabled", "status"])
      .where("tenant_id", "=", tenantId)
      .where("provider", "=", supplierId)
      .where("environment", "=", environment)
      .where("credential_source", "=", credentialSource)
      .forUpdate()
      .executeTakeFirst();
  }

  /** Sets the per-tenant switch of a connection locked by `lockConnection`, with `updated_at` and the same `version`. */
  async setSalesEnabled(
    trx: PlatformTransaction,
    connectionId: string,
    salesEnabled: boolean,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable("platform.supplier_connections")
      .set({ sales_enabled: salesEnabled, updated_at: now })
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();
  }

  /**
   * Inserts the OTA's first connection on a Velexis source of a supplier other than Amadeus (see the file header):
   * `velexis`, no credentials, no Amadeus account, no office, the source, `active`, switched as asked. The caller holds
   * `lockTenantSupplierEnvironment`.
   */
  async insertVelexisSourceConnection(
    trx: PlatformTransaction,
    row: VelexisSourceConnectionInsert,
  ): Promise<void> {
    await trx
      .insertInto("platform.supplier_connections")
      .values({
        id: row.id,
        tenant_id: row.tenantId,
        provider: row.supplierId,
        environment: row.environment,
        credential_source: "velexis",
        amadeus_account_id: null,
        supply_source_id: row.supplySourceId,
        sales_enabled: row.salesEnabled,
        office_ids: [],
        // jsonb columns are written as JSON text.
        ticketing_defaults: JSON.stringify({}),
        monitored_queues: JSON.stringify([]),
        status: "active",
        created_by_account_id: row.createdByAccountId,
        created_at: row.now,
        updated_at: row.now,
      })
      .executeTakeFirstOrThrow();
  }

  /** The tenant's status, key and limit, locked `FOR NO KEY UPDATE` for the rest of `trx`. */
  async lockTenantLimit(trx: PlatformTransaction, tenantId: string): Promise<TenantLimitRow | undefined> {
    return trx
      .selectFrom("platform.tenants")
      .select(["status", "key", "supply_daily_limit_minor"])
      .where("id", "=", tenantId)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }

  /** Writes the OTA's daily limit of a tenant locked by `lockTenantLimit`, with `updated_at` and the same `version`. */
  async setDailyLimit(trx: PlatformTransaction, tenantId: string, amount: number, now: Date): Promise<void> {
    await trx
      .updateTable("platform.tenants")
      .set({ supply_daily_limit_minor: String(amount), updated_at: now })
      .where("id", "=", tenantId)
      .executeTakeFirstOrThrow();
  }
}
