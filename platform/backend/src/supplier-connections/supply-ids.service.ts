// The supply ids of the platform admin (PBE-080 steps 3 and 4; platform/docs/api-inventory-admin.md §10; ADR-0030
// items 9, 11 and 15, PADR-0020 items 5 and 8): `adminRotateSupplyId` and `adminResolveSupplyId`, scope
// `platform_admin` (AdminAuthGuard). This service owns the transactions, their audit rows (`actor_type =
// 'platform_admin'`) and the `supply_source` invalidation after a rotation's commit.
//
// - Rotation: the source `FOR UPDATE`, its current id retired at the time of the rotation (or at its issue time, when
//   that is later), a new current id issued at that same time (SupplySources.issueSupplyId: drawn again while the
//   table holds it), the audit row `supply_source.supply_id_rotated` with both ids, in one transaction;
//   after the commit `vx:invalidate {type: "supply_source", id}`, so the OTA backend reads the new id. An old id still
//   resolves to its source, and is never issued again.
// - Resolution: any id, current or old, answers its source (supplier, environment, credential source and OTA), its
//   dates and the source's whole history. The answer names a supplier, so every answer writes the audit row
//   `supply_source.supply_id_resolved` in the transaction that reads it; an unknown id answers `404` and writes nothing.
// Neither answer holds a credential, a stop's reason or who set it.
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types/platform";
import { AppError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import { AuditService } from "../audit/audit.service";
import type { AccessTokenClaims } from "../auth/token.service";
import { Clock } from "../common/clock";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { InvalidationPublisher, runInTransaction } from "../common/redis/invalidation.publisher";
import {
  SupplySourcesRepository,
  type SupplyIdRecord,
  type SupplySourceRecord,
} from "./supply-sources.repository";
import { SupplySources } from "./supply-sources.service";

export type AdminSupplySource = components["schemas"]["AdminSupplySource"];
export type AdminSupplyIdResolution = components["schemas"]["AdminSupplyIdResolution"];

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

/** The facts of a source that its audit rows keep: never a stop's reason or who set it. */
function auditedSource(source: SupplySourceRecord) {
  return {
    supplierId: source.supplier_id,
    environment: source.environment,
    credentialSource: source.credential_source,
  };
}

@Injectable()
export class SupplyIdsService {
  constructor(
    private readonly sources: SupplySourcesRepository,
    private readonly supplySources: SupplySources,
    private readonly audit: AuditService,
    private readonly invalidations: InvalidationPublisher,
    private readonly clock: Clock,
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
  ) {}

  /** adminRotateSupplyId: a new current supply id of the source `sourceId` (see the file header). */
  async rotate(claims: Pick<AccessTokenClaims, "sub">, sourceId: string): Promise<AdminSupplySource> {
    const now = this.clock.now();
    return runInTransaction(this.db, async (trx) => {
      const source = await this.sources.lockSource(trx, sourceId);
      if (source === undefined) {
        throw new AppError("NOT_FOUND");
      }
      const retired = await this.sources.retireCurrent(trx, sourceId, now);
      const issued = await this.supplySources.issueSupplyId(trx, sourceId, retired?.retired_at ?? now);
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: claims.sub,
        action: "supply_source.supply_id_rotated",
        targetType: "supply_source",
        targetId: sourceId,
        ...(source.tenant_id === null ? {} : { tenantId: source.tenant_id }),
        before: { supplyId: retired?.supply_id ?? null },
        after: { supplyId: issued.supply_id },
        details: auditedSource(source),
      });
      this.invalidations.publishAfterCommit(trx, { v: 1, type: "supply_source", id: sourceId });
      return this.view(trx, source);
    });
  }

  /** adminResolveSupplyId: the source of the supply id `supplyId`, current or old (see the file header). */
  async resolve(claims: Pick<AccessTokenClaims, "sub">, supplyId: string): Promise<AdminSupplyIdResolution> {
    return runInTransaction(this.db, async (trx) => {
      const entry = await this.sources.findSupplyId(supplyId, trx);
      if (entry === undefined) {
        throw new AppError("NOT_FOUND");
      }
      const source = await this.sources.findSource(entry.supply_source_id, trx);
      if (source === undefined) {
        // supply_source_ids_supply_source_fk keeps every id on a source that exists.
        throw new Error("adminResolveSupplyId: the supply id names no source");
      }
      const current = entry.retired_at === null;
      await this.audit.record(trx, {
        actorType: "platform_admin",
        actorAccountId: claims.sub,
        action: "supply_source.supply_id_resolved",
        targetType: "supply_source",
        targetId: source.id,
        ...(source.tenant_id === null ? {} : { tenantId: source.tenant_id }),
        details: { supplyId, current, ...auditedSource(source) },
      });
      return {
        supplyId: entry.supply_id,
        current,
        issuedAt: entry.issued_at.toISOString(),
        retiredAt: iso(entry.retired_at),
        source: await this.view(trx, source),
      };
    });
  }

  /** The API's source: its owner, current id and history, newest first. */
  private async view(trx: PlatformTransaction, source: SupplySourceRecord): Promise<AdminSupplySource> {
    const history: SupplyIdRecord[] = await this.sources.history(source.id, trx);
    const tenant = source.tenant_id === null ? undefined : await this.sources.tenant(source.tenant_id, trx);
    return {
      id: source.id,
      supplierId: source.supplier_id,
      environment: source.environment as AdminSupplySource["environment"],
      credentialSource: source.credential_source as AdminSupplySource["credentialSource"],
      tenant: tenant === undefined ? null : { id: tenant.id, key: tenant.key, name: tenant.name },
      supplyId: history.find((entry) => entry.retired_at === null)?.supply_id ?? null,
      supplyIds: history.map((entry) => ({
        supplyId: entry.supply_id,
        issuedAt: entry.issued_at.toISOString(),
        retiredAt: iso(entry.retired_at),
      })),
    };
  }
}
