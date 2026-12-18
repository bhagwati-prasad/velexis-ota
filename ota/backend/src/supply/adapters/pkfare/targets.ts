// Where the PKFare adapter's calls go (OBE-160; the block's note of 2026-12-03 after OBE-159 and point (3) (f) of its
// note of 2026-12-16): the tenant's PKFare source that sells, and the guarded host and Velexis account of that source.
// Both are read outside this folder: the supply source resolver (src/supply/registry/supply-source-resolver.ts) and
// `SupplierHostResolver` (src/supply/registry/supply-host-guard.ts) belong to the registry, which imports the adapters,
// and X-060's rule 2 keeps an adapter's folder from importing it. So the adapter takes its target through this token,
// whose one implementation src/supply/supply.module.ts binds to those two classes; a unit test binds its own.
//
// A source without a target (no PKFare source that sells, no Velexis supplier account, no host the guard lets through)
// is answered `failed` with `424 SUPPLIER_NOT_CONFIGURED` by the calls (search-call.ts), today's answer for a source that
// does not sell, and nothing is sent. Proposed (lead), made after the owner's go for wave 87 and named in the wave's
// report, where the owner may change it: the token `PKFARE_TARGETS`, the names of this file's types and the refusal's
// public code.
// 2026-12-17: accepted with the owner's go for wave 88.
import type { TenantEnvironment } from "../../../tenancy/tenant-context";
import type { PkfareTarget } from "./pkfare.client";

/** Injection token of the `PkfareTargets` that src/supply/supply.module.ts binds. */
export const PKFARE_TARGETS = "PKFARE_TARGETS";

/** Whose call needs a target: the tenant and the environment of the call. */
export interface PkfareTargetInput {
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
}

/** The target of a call, or why there is none (the resolvers' reason, for tests and logs; never answered). */
export type PkfareTargetResolution =
  { readonly ok: true; readonly target: PkfareTarget } | { readonly ok: false; readonly reason: string };

/** The target of the tenant's PKFare source that sells (see the file header). */
export interface PkfareTargets {
  /** The source's target, or why there is none; a platform that cannot be read rejects (`503 SERVICE_UNAVAILABLE`). */
  target(input: PkfareTargetInput): Promise<PkfareTargetResolution>;
}
