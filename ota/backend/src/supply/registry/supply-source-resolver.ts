// The supply source resolver (OBE-146 steps 2, 3 and 5; multi-supplier plan §4.4, plan key SP-07; ADR-0030 items 2,
// 3 and 14; PADR-0020 items 1, 9 and 10; OADR-0019 item 8): which of a tenant's supply sources sells in an environment
// and which serves, read from the platform's supply registry through `PlatformCache` and `PlatformReadRepository`.
//
//   - Selling (a new search, pricing, availability, upsell or order: the office roles `shopping` and `create` of
//     limits.ts): every level allows it. The supplier is on in that environment (the global switch, own accounts
//     included), the tenant's row is on (the per-tenant switch) and `active`, and the source has no stop.
//   - Servicing (an existing offer or booking: the office roles `order`, `retrieval` and `queue`; ticketing, polling,
//     sync and servicing): the row keeps its source whatever the switches and the stop. A row that is not `active`
//     serves nothing, as today: `disabled` stays the emergency stop.
//   - Nothing of another tenant or environment serves: a row is read under the tenant's and environment's key and
//     checked again, and its source must be of the row's supplier, environment, credential source and owner
//     (PlatformCache.supplyOf).
// Both rules are the one function `supplyRefusal` (tenancy/platform-read.types.ts), which the Amadeus connection
// resolver applies on the adapter's call path too (src/supply/adapters/amadeus/connection-resolver.ts): the Amadeus
// client asks it for a source that sells on a call of the roles `shopping` and `create`, and for one that serves on
// the other three, so a checkout of a source that does not sell is refused at Create order. A refused call answers
// `424 SUPPLIER_NOT_CONFIGURED`, today's answer for a connection that is not active.
//
// The supply registry (supply-registry.ts) takes its sources from here: the sources that sell, each with its supply id,
// and the others with their reason. A tenant's row of a supplier without a registered adapter is not read (it has no
// adapter to serve it); a registered supplier without a row is `no_connection`, as before. The selling rule does not
// read the OTA's daily limit (ADR-0030 question 15 is open; the note of 2026-11-26 on OBE-146), and no level stands
// for the OTA's own choice (milestone M8, ADR-0030 item 30).
//
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the class's methods `sources` and `resolve` and their answers, the reason `no_connection` kept for a supplier without
// a row, the rows of suppliers without an adapter left unread, the reasons of `SupplyRefusal`, and the servicing rule's
// refusal of a row neither `active` nor `disabled` (as today; OBE-146 step 3 names `disabled` only). 2026-11-30:
// accepted with the owner's go for wave 77 ("and then start wave 77").
import { Injectable } from "@nestjs/common";
import { PlatformCache } from "../../tenancy/platform-cache";
import {
  supplyRefusal,
  type PlatformSupply,
  type SupplyNeed,
  type SupplyRefusal,
} from "../../tenancy/platform-read.types";
import type { TenantEnvironment } from "../../tenancy/tenant-context";

/** Why a source does not sell or serve: no row of the supplier, or the level that refuses it. */
export type SourceRefusal = "no_connection" | SupplyRefusal;

/** A source that meets the need of a call: one supplier through one account of the tenant, in one environment. */
export interface ResolvedSource {
  readonly supplier: string;
  /** The source's current supply id (`sup_…`); `null` only for a source that serves an existing offer or booking. */
  readonly supplyId: string | null;
  /** The source (`ssr_…`), or `null` for a row that names none (it may still serve). */
  readonly supplySourceId: string | null;
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  /** The tenant's connection the source is read from (`sc_…`). */
  readonly connectionId: string;
}

/** The resolver's answer for one supplier: the source, or why it does not meet the need. */
export type SourceResolution =
  | { readonly ok: true; readonly source: ResolvedSource }
  | { readonly ok: false; readonly supplier: string; readonly reason: SourceRefusal };

/** The sources of a tenant in one environment that sell, and the others with their reason. */
export interface SellingSources {
  readonly sources: readonly ResolvedSource[];
  readonly notOn: ReadonlyArray<{ readonly supplier: string; readonly reason: SourceRefusal }>;
}

/** The source of a supply row as a call sees it. */
function sourceOf(supply: PlatformSupply): ResolvedSource {
  return Object.freeze({
    supplier: supply.row.supplier,
    supplyId: supply.source?.supplyId ?? null,
    supplySourceId: supply.source?.id ?? null,
    tenantId: supply.row.tenantId,
    environment: supply.row.environment,
    connectionId: supply.row.connectionId,
  });
}

@Injectable()
export class SupplySourceResolver {
  /** Reads through `PlatformCache`, which loads a miss through `PlatformReadRepository` (OBE-146 step 1). */
  constructor(private readonly cache: PlatformCache) {}

  /** `supplier`'s source of `tenantId` in `environment` when it meets `need`, else why not (see the file header). */
  async resolve(
    tenantId: string,
    environment: TenantEnvironment,
    supplier: string,
    need: SupplyNeed,
  ): Promise<SourceResolution> {
    const supply = await this.cache.supplyOf(tenantId, environment, supplier);
    if (supply === null) {
      return Object.freeze({ ok: false, supplier, reason: "no_connection" });
    }
    const refusal = supplyRefusal(supply, need);
    return refusal === null
      ? Object.freeze({ ok: true, source: sourceOf(supply) })
      : Object.freeze({ ok: false, supplier, reason: refusal });
  }

  /** The sources of `suppliers` that sell for `tenantId` in `environment`, in that order, and the others. */
  async sources(
    tenantId: string,
    environment: TenantEnvironment,
    suppliers: readonly string[],
  ): Promise<SellingSources> {
    const resolved = await Promise.all(
      suppliers.map((supplier) => this.resolve(tenantId, environment, supplier, "sell")),
    );
    const sources: ResolvedSource[] = [];
    const notOn: Array<{ supplier: string; reason: SourceRefusal }> = [];
    for (const resolution of resolved) {
      if (resolution.ok) {
        sources.push(resolution.source);
      } else {
        notOn.push(Object.freeze({ supplier: resolution.supplier, reason: resolution.reason }));
      }
    }
    return Object.freeze({ sources: Object.freeze(sources), notOn: Object.freeze(notOn) });
  }
}
