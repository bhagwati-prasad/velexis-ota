// The supply registry (OBE-112; multi-supplier plan §4.1, §4.2 and §4.4, plan key E2-05; ADR-0030 items 2, 13, 14 and
// 16; OADR-0019 items 1, 3 and 9): which supply sources are on for a tenant in an environment, the adapter registered
// for a supplier, and the capability declaration of a source's adapter. The engine (OBE-114) builds on it; no business
// module uses it yet (supply.module.ts provides it). 2026-11-30: since OBE-115, OBE-120 and OBE-134 the engine reads it
// in both processes (`ShoppingModule` and `BookingsModule` import `SupplyEngineModule`, `BookingsWorkerModule` imports
// `SupplyEngineWorkerModule`); business code still reaches it only through the engine.
//
// Sources. Today there is one: the tenant's Amadeus connection of the environment (`platform.supplier_connections`).
// OBE-112 read it with the connection resolver's own read (`readConnectionRow`), on exactly when its row was `active`.
// Since OBE-146 (2026-11-30) the registry takes its sources from the supply source resolver (supply-source-resolver.ts),
// which reads the platform's supply registry through `PlatformCache`: a source is on exactly when it sells (the
// supplier on in the environment, the tenant's row on and `active`, the source without a stop), and each source
// carries its current supply id. A source that does not sell is in `notOn` with the level that refuses it:
// `no_connection` (no row of the supplier for the tenant and environment), `connection_not_active`
// (`pending_verification`, `invalid_credentials`, `disabled`), `supplier_off`, `connection_off`, `no_supply_source` or
// `source_stopped`. A platform that cannot be read rejects with `503 SERVICE_UNAVAILABLE`, as the resolver does. A
// source that does not sell still serves its existing offers and bookings: the engine routes those by row
// (routing.ts), and the adapter's connection applies the servicing rule at the call.
//   - The registry reports the connection whatever its `credential_source` (the Velexis account or the OTA's own): the
//     credential set, account and offices are the connection resolver's checks, at the call.
//   - One source per supplier, for the suppliers whose adapter is registered. Nothing is built for a second account of
//     an OTA: that is milestone M8.
//   - OBE-112's `supplyId: null` ends here: a source that sells has its supply id (`sup_…`), which flights.search
//     stores on its source and offer rows (searches.service.ts).
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the resolver as an optional fourth constructor parameter (built from the cache when a unit test passes three), and
// `SourceNotOn.reason` widened to the resolver's reasons. 2026-11-30: accepted with the owner's go for wave 77 ("and
// then start wave 77").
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
// still reads the plain export; 2026-11-30, wave-76 records: since OBE-138 `ConsoleModule` imports `SupplyModule`, and
// `JobsModule` `SupplyWorkerModule`, directly too). A booking whose `supplier` it does not name has no adapter: no job
// query returns it, and the reconcile scan reports it (reconcile.processor.ts). The job queries' own lists name
// registered suppliers only (job-sources.int.test.ts). supply-registry.test.ts holds the list equal to the suppliers of
// the adapters that SupplyModule registers. Proposed (lead), made after the owner's go for wave 74 and named in the
// wave's report, where the owner may change it: the export's name and form. 2026-11-29: accepted with the owner's go
// for wave 75 ("keep the proposals").
//
// 2026-12-16 (OBE-160): the second adapter is registered, PKFare's (src/supply/adapters/pkfare/), after Amadeus's, and
// `REGISTERED_SUPPLIERS` names both. Every tenant now has a source of each in `sources`: a tenant without a PKFare
// connection gets `{ supplier: "pkfare", reason: "no_connection" }` in `notOn`, after Amadeus's entry (the resolver
// reads every registered supplier, in this order). Nothing else changes here: no override for tests is added (the spies
// of OBE-175 and OBE-176 on `adapter` stay, the block's note of 2026-12-01, point (3)).
import { Inject, Injectable, Optional } from "@nestjs/common";
import { PlatformCache } from "../../tenancy/platform-cache";
import { PlatformReadRepository } from "../../tenancy/platform-read.repository";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import { AMADEUS_SUPPLIER } from "../adapters/amadeus/amadeus.adapter";
import { PKFARE_SUPPLIER } from "../adapters/pkfare/supplier";
import type { SupplierAdapter, SupplierCapabilities } from "../interface";
import { SupplySourceResolver, type SourceRefusal } from "./supply-source-resolver";

/** Injection token of the registered adapters (`readonly RegisteredAdapter[]`, supply.module.ts). */
export const SUPPLIER_ADAPTERS = "SUPPLIER_ADAPTERS";

/**
 * The suppliers whose adapter supply.module.ts registers under `SUPPLIER_ADAPTERS`, as plain data, in the registry's
 * order: Amadeus, and since OBE-160 PKFare (see the file header).
 */
export const REGISTERED_SUPPLIERS: readonly string[] = Object.freeze([AMADEUS_SUPPLIER, PKFARE_SUPPLIER]);

/**
 * What the registry holds of an adapter: the supplier it serves and its capability declaration. The readers and the
 * calls of `SupplierAdapter` join as the adapters gain them.
 */
export type RegisteredAdapter = Pick<SupplierAdapter, "supplier" | "capabilities">;

/** A supply source that is on: one supplier through one account of the tenant, in one environment. */
export interface SupplySource {
  /** The supplier whose adapter serves the source (the value a row's `supplier` holds). */
  readonly supplier: string;
  /**
   * The source's current supply id (`sup_…`): since OBE-146 every source the registry answers has one; the type keeps
   * `null` for the sources that the engine's callers build from a row without one.
   */
  readonly supplyId: string | null;
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  /** The tenant's connection the source is read from (`sc_…`). */
  readonly connectionId: string;
}

/** A source that is not on, with the level that left it out (supply-source-resolver.ts). */
export interface SourceNotOn {
  readonly supplier: string;
  readonly reason: SourceRefusal;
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
  private readonly resolver: SupplySourceResolver;

  constructor(
    cache: PlatformCache,
    // Kept for the providers and the unit tests that build the registry with three parameters; the resolver reads
    // through the cache, which loads through the repository.
    readonly platform: PlatformReadRepository,
    @Inject(SUPPLIER_ADAPTERS) adapters: readonly RegisteredAdapter[],
    @Optional() resolver?: SupplySourceResolver,
  ) {
    this.resolver = resolver ?? new SupplySourceResolver(cache);
    const bySupplier = new Map<string, RegisteredAdapter>();
    for (const adapter of adapters) {
      if (bySupplier.has(adapter.supplier)) {
        throw new Error(`Two supplier adapters are registered for ${JSON.stringify(adapter.supplier)}`);
      }
      bySupplier.set(adapter.supplier, adapter);
    }
    this.adapters = bySupplier;
  }

  /** The sources of `tenantId` in `environment` (see the file header): those that sell, and the others. */
  async sources(tenantId: string, environment: TenantEnvironment): Promise<TenantSources> {
    const { sources, notOn } = await this.resolver.sources(tenantId, environment, [...this.adapters.keys()]);
    return Object.freeze({
      // A source that sells has its current supply id (`supplyRefusal` refuses a source without one).
      sources: Object.freeze(
        sources.map((source): SupplySource =>
          Object.freeze({
            supplier: source.supplier,
            supplyId: source.supplyId,
            tenantId: source.tenantId,
            environment: source.environment,
            connectionId: source.connectionId,
          }),
        ),
      ),
      notOn: Object.freeze(
        notOn.map((entry) => Object.freeze({ supplier: entry.supplier, reason: entry.reason })),
      ),
    });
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
