// The supply registry (OBE-112; multi-supplier plan §4.1, §4.2 and §4.4, plan key E2-05; ADR-0030 items 2, 13, 14 and
// 16; OADR-0019 items 1, 3 and 9): which supply sources are on for a tenant in an environment, the adapter registered
// for a supplier, and the capability declaration of a source's adapter. The engine (OBE-114) builds on it; no business
// module uses it yet (supply.module.ts provides it). 2026-11-30: since OBE-115, OBE-120 and OBE-134 the engine reads it
// in both processes (`ShoppingModule` and `BookingsModule` import `SupplyEngineModule`, `BookingsWorkerModule` imports
// `SupplyEngineWorkerModule`); business code still reaches it only through the engine.
//
// Sources. Today there is one: the tenant's Amadeus connection of the environment (`platform.supplier_connections`),
// on exactly when its row is `active`. The registry reads the row with the connection resolver's own read
// (`readConnectionRow` of adapters/amadeus/connection-resolver.ts, rule 1): through `PlatformCache`
// (`conn:amadeus:<tenantId>:<env>`, 60 s, dropped on the `connection` invalidation), with no cache and no platform
// query of its own. So a source is on exactly when the resolver would serve the row, and a source that is not on keeps
// the resolver's reason: `no_connection` (no row, or a row of another tenant or environment) or `connection_not_active`
// (`pending_verification`, `invalid_credentials`, `disabled`). A platform that cannot be read rejects with
// `503 SERVICE_UNAVAILABLE`, as the resolver does.
//   - The registry reports the connection whatever its `credential_source` (the Velexis account or the OTA's own): the
//     credential set, account and offices are the resolver's checks, at the call.
//   - One source per supplier. Nothing is built for a second account of an OTA: that is milestone M8.
//   - A source names its supplier and has no supply id yet (`supplyId: null`): OBE-146 reads the platform's supply
//     sources, gives each source its id and replaces this read.
//
// Adapters. `SUPPLIER_ADAPTERS` holds each adapter once, under its `supplier` (two adapters of one supplier stop the
// start). `adapter(supplier)` answers the adapter registered for that supplier; for any other supplier it throws
// `UnknownSupplierError`, and never falls back to another adapter. `capabilities(source)` is the declaration of the
// source's adapter, so an unknown supplier fails there too. Proposed (lead), made after the owner's go for wave 73 and
// named in the wave's report, where the owner may change it: the typed failure is the error class
// `UnknownSupplierError` (an internal error, `500 INTERNAL_ERROR` if nothing catches it), and the answer of `sources`
// is `{ sources, notOn }` with the members below. 2026-11-29: accepted with the owner's go for wave 74 ("keep the
// proposals").
//
// `REGISTERED_SUPPLIERS` (OBE-126) names the suppliers whose adapter supply.module.ts registers, as plain data: the
// reconcile scan of the bookings module reads it (ReconcileRepository.unknownSourceBookings) without the Nest module,
// which no app or worker module imports yet (OBE-112's merge note; 2026-11-30: the API loads it through
// `SupplyEngineModule`, and the worker its twin `SupplyWorkerModule` through `SupplyEngineWorkerModule`, and the scan
// still reads the plain export). A booking whose `supplier` it does not name has no adapter: no job query returns it,
// and the reconcile scan reports it (reconcile.processor.ts). The job queries' own lists name registered suppliers only
// (job-sources.int.test.ts). supply-registry.test.ts holds the list equal to the suppliers of the adapters that
// SupplyModule registers. Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where
// the owner may change it: the export's name and form. 2026-11-29: accepted with the owner's go for wave 75 ("keep the
// proposals").
import { Inject, Injectable } from "@nestjs/common";
import { PlatformCache } from "../../tenancy/platform-cache";
import { PlatformReadRepository } from "../../tenancy/platform-read.repository";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import { AMADEUS_SUPPLIER } from "../adapters/amadeus/amadeus.adapter";
import { readConnectionRow, type ConnectionRowReason } from "../adapters/amadeus/connection-resolver";
import type { SupplierAdapter, SupplierCapabilities } from "../interface";

/** Injection token of the registered adapters (`readonly RegisteredAdapter[]`, supply.module.ts). */
export const SUPPLIER_ADAPTERS = "SUPPLIER_ADAPTERS";

/**
 * The suppliers whose adapter supply.module.ts registers under `SUPPLIER_ADAPTERS`, as plain data: today Amadeus alone
 * (see the file header).
 */
export const REGISTERED_SUPPLIERS: readonly string[] = Object.freeze([AMADEUS_SUPPLIER]);

/**
 * What the registry holds of an adapter: the supplier it serves and its capability declaration. The readers and the
 * calls of `SupplierAdapter` join as the adapters gain them.
 */
export type RegisteredAdapter = Pick<SupplierAdapter, "supplier" | "capabilities">;

/** A supply source that is on: one supplier through one account of the tenant, in one environment. */
export interface SupplySource {
  /** The supplier whose adapter serves the source (the value a row's `supplier` holds). */
  readonly supplier: string;
  /** `sup_…` once OBE-146 reads the platform's supply sources; `null` until then. */
  readonly supplyId: string | null;
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  /** The tenant's connection the source is read from (`sc_…`). */
  readonly connectionId: string;
}

/** A source that is not on, with the reason of the read that left it out. */
export interface SourceNotOn {
  readonly supplier: string;
  readonly reason: ConnectionRowReason;
}

/** The sources of a tenant in one environment: those that are on, and those that are not with their reason. */
export interface TenantSources {
  readonly sources: readonly SupplySource[];
  readonly notOn: readonly SourceNotOn[];
}

/** The typed failure of a look-up for a supplier that has no registered adapter. */
export class UnknownSupplierError extends Error {
  override readonly name = "UnknownSupplierError";

  constructor(readonly supplier: string) {
    super(`No supplier adapter is registered for ${JSON.stringify(supplier)}`);
  }
}

@Injectable()
export class SupplyRegistry {
  private readonly adapters: ReadonlyMap<string, RegisteredAdapter>;

  constructor(
    private readonly cache: PlatformCache,
    private readonly platform: PlatformReadRepository,
    @Inject(SUPPLIER_ADAPTERS) adapters: readonly RegisteredAdapter[],
  ) {
    const bySupplier = new Map<string, RegisteredAdapter>();
    for (const adapter of adapters) {
      if (bySupplier.has(adapter.supplier)) {
        throw new Error(`Two supplier adapters are registered for ${JSON.stringify(adapter.supplier)}`);
      }
      bySupplier.set(adapter.supplier, adapter);
    }
    this.adapters = bySupplier;
  }

  /** The sources of `tenantId` in `environment` (see the file header). */
  async sources(tenantId: string, environment: TenantEnvironment): Promise<TenantSources> {
    const read = await readConnectionRow(this.cache, this.platform, tenantId, environment);
    if (!read.active) {
      return Object.freeze({
        sources: Object.freeze([]),
        notOn: Object.freeze([Object.freeze({ supplier: AMADEUS_SUPPLIER, reason: read.reason })]),
      });
    }
    const { connection } = read;
    const source: SupplySource = Object.freeze({
      supplier: AMADEUS_SUPPLIER,
      supplyId: null,
      tenantId: connection.tenantId,
      environment: connection.environment,
      connectionId: connection.id,
    });
    return Object.freeze({ sources: Object.freeze([source]), notOn: Object.freeze([]) });
  }

  /** The adapter registered for `supplier`; `UnknownSupplierError` for any other supplier. */
  adapter(supplier: string): RegisteredAdapter {
    const adapter = this.adapters.get(supplier);
    if (adapter === undefined) {
      throw new UnknownSupplierError(supplier);
    }
    return adapter;
  }

  /** The capability declaration of the adapter of `source`'s supplier; `UnknownSupplierError` when none is registered. */
  capabilities(source: Pick<SupplySource, "supplier">): SupplierCapabilities {
    return this.adapter(source.supplier).capabilities;
  }
}
