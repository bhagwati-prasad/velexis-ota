// The supplier host guard (OBE-146 step 4; multi-supplier plan §4.4 and §4.15; the lead's ruling S6, whose OTA backend
// part the owner's go for wave 76 accepted on 2026-11-30): which host a supply source's calls go to, and which hosts
// never serve one. One order for every supplier, today's order of the Amadeus connection resolver (rule 5 of
// src/supply/adapters/amadeus/connection-resolver.ts):
//
//   1. the environment's optional override: AMADEUS_BASE_URL_TEST and _LIVE for Amadeus, PKFARE_BASE_URL_TEST and _LIVE
//      for PKFare once OBE-159 adds them (the stub or the fake in development and CI; empty in the deploy template);
//   2. else the account's host: Amadeus's `base_url` (the Velexis account's or the OTA's own connection's), the `host`
//      of the Velexis supplier account of PBE-079 for another supplier;
//   3. else the supplier's official host of the environment: one named constant per supplier,
//      `AMADEUS_OFFICIAL_BASE_URLS` (connection-resolver.ts, since OBE-111) and `PKFARE_OFFICIAL_BASE_URLS` below, which
//      starts without a host (no PKFare fact names this task: OBE-159 adds the test host that
//      ota/docs/suppliers/pkfare-facts.md states, and X-073 the production host once its preconditions are signed).
//
// Then two refusals, whichever of the three gave the host:
//   - a `test` source never resolves to a production supplier host (an official `live` host of any supplier):
//     `production_host_for_test`;
//   - with APP_ENV=production only the supplier's official host of the environment passes, an override included:
//     `not_official` (so PKFare serves nothing in production until X-073 adds its host, as the owner's decision of
//     2026-11-26 keeps it off there until it is certified, ADR-0030 item 28). Proposed (lead) in step 4, accepted with
//     the owner's go for wave 76 on 2026-11-30 (ADR-0030 item 26).
//   - no host at all (no override, no account host, no official host): `no_host`.
// Hosts compare exactly, without trailing slashes, as the platform's `isOfficialAmadeusBaseUrl` compares them: another
// case, a port, a path or a look-alike is not the official host.
//
// The guard keys one official-host constant (and, at the caller, one override pair) by supplier: the lead reads that
// as configuration looked up per supplier, not a flow branch of the kind plan §4.2 forbids (the note of 2026-11-30 on
// OBE-146). It is a pure function: the caller passes the override and the account's host. The first caller that
// takes its host from it is the PKFare client (OBE-159). The Amadeus client keeps taking its base URL from the
// connection resolver, which an adapter's folder may not import the registry for (X-060's rule 2): its rule 5 is this
// order, and it refuses a `test` connection on Amadeus's official `live` host as this guard does. The production rule
// does not reach the Amadeus call path: the OTA backend accepts an Amadeus override in production today (the load
// tests of test/load run with APP_ENV=production against a loopback proxy), and the platform already refuses an
// unofficial Amadeus host in production for its accounts and its own variables (PBE-074). Proposed (lead), made after
// the owner's go for wave 76 and named in the wave's report, where the owner may change it: the names
// `guardSupplierHost`, `SUPPLIER_OFFICIAL_BASE_URLS`, `SupplierHostCandidates`, `GuardedHost` and the refusals
// `production_host_for_test`, `not_official` and `no_host`, the comparison of every supplier's `live` host, and the
// production rule kept off the Amadeus call path. 2026-11-30: accepted with the owner's go for wave 77 ("and then start
// wave 77").
//
// 2026-12-02 (OBE-159 steps 3 and 4; the lead's ruling S6, the part "OBE-159's variables" accepted with the owner's go
// for wave 80; the block's note of 2026-11-30): `PKFARE_OFFICIAL_BASE_URLS` gains PKFare's test host, the sandbox host
// that ota/docs/suppliers/pkfare-facts.md states (PKF-001, stated); its production host stays X-073's (PKF-002, PKF-003).
// And the guard runs where a source's host is resolved, here, outside src/supply/adapters/pkfare/ (X-060's rule 2
// keeps an adapter's folder from importing the registry): `SupplierHostResolver` reads the source and its Velexis
// supplier account through `PlatformCache` (OBE-146), takes the environment's override from the API's configuration
// (`PKFARE_BASE_URL_TEST`/`_LIVE`, one pair per supplier in `SUPPLIER_HOST_OVERRIDES`), and answers the guarded host with
// the account the PKFare client signs with (`SupplierCallTarget`), or why there is none. The PKFare client takes its host
// from this answer only. The source's supplier account is read through `PlatformCache`, whose `supply:src:` entry can
// keep `supplierAccountId: null` for up to 60 s after the account appears (OBE-177's note): the resolver then answers
// `no_supplier_account`. The resolver checks no account status: which source sells or serves stays
// supply-source-resolver.ts's. OBE-159 provided the class in no module (supply.module.ts was not in its files); since
// OBE-160 both supply modules provide it, for the target of the PKFare adapter's calls (`pkfareTargets`,
// supply.module.ts). Proposed (lead), made after the owner's go for wave 80 and named in the wave's report,
// where the owner may change it: the names `SupplierHostResolver`, `SupplierCallTarget`, `SupplierTargetInput`,
// `TargetResolution`, `SUPPLIER_HOST_OVERRIDES` and the refusals `no_supply_source`, `no_supplier_account` and
// `account_mismatch`. 2026-12-03: accepted with the owner's go for wave 81.
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { ApiConfig } from "../../config";
import { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplierAccount } from "../../tenancy/platform-read.types";
import { AMADEUS_OFFICIAL_BASE_URLS } from "../adapters/amadeus/connection-resolver";
import { AMADEUS_SUPPLIER } from "../adapters/amadeus/supplier";

/** The environments of a supply source. */
export type HostEnvironment = "test" | "live";

/** A supplier's official hosts, by environment; an environment without one has none yet. */
export type OfficialHosts = Readonly<Partial<Record<HostEnvironment, string>>>;

/**
 * PKFare's official hosts (see the file header): the test host is the sandbox host of PKF-001 (OBE-159); X-073 adds the
 * production host. X-071's list test reads this constant.
 */
export const PKFARE_OFFICIAL_BASE_URLS: OfficialHosts = Object.freeze({ test: "https://api.pkfare.com" });

/** The official hosts of each supplier: one named constant per supplier, looked up by its id. */
export const SUPPLIER_OFFICIAL_BASE_URLS: Readonly<Record<string, OfficialHosts>> = Object.freeze({
  [AMADEUS_SUPPLIER]: AMADEUS_OFFICIAL_BASE_URLS,
  pkfare: PKFARE_OFFICIAL_BASE_URLS,
});

/** What the guard chooses from, for one supply source. */
export interface SupplierHostCandidates {
  /** The supplier id of the source (`amadeus`, `pkfare`). */
  readonly supplier: string;
  readonly environment: HostEnvironment;
  /** The environment's override for the supplier (an origin), when one is set. */
  readonly override?: string | undefined;
  /** The account's host (an origin), when the account names one. */
  readonly accountHost?: string | null | undefined;
  /** APP_ENV of the process. */
  readonly appEnv: string;
}

/** Why the guard gives a source no host. */
export type HostRefusal = "no_host" | "production_host_for_test" | "not_official";

/** The guard's answer: the host and where it came from, or why there is none. */
export type GuardedHost =
  | { readonly ok: true; readonly host: string; readonly from: "override" | "account" | "official" }
  | { readonly ok: false; readonly reason: HostRefusal };

const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** The official hosts of `supplier`, none for a supplier without a constant. */
function officialHostsOf(supplier: string): OfficialHosts {
  return Object.hasOwn(SUPPLIER_OFFICIAL_BASE_URLS, supplier)
    ? (SUPPLIER_OFFICIAL_BASE_URLS[supplier] ?? {})
    : {};
}

/** Every supplier's official `live` host: the production supplier hosts that a `test` source never resolves to. */
function productionHosts(): ReadonlySet<string> {
  return new Set(
    Object.values(SUPPLIER_OFFICIAL_BASE_URLS).flatMap((hosts) =>
      hosts.live === undefined ? [] : [withoutTrailingSlash(hosts.live)],
    ),
  );
}

/** The host of a source's calls, in the guard's order and with its refusals (see the file header). */
export function guardSupplierHost(candidates: SupplierHostCandidates): GuardedHost {
  const official = officialHostsOf(candidates.supplier)[candidates.environment];
  const chosen: { host: string; from: "override" | "account" | "official" } | undefined =
    candidates.override !== undefined && candidates.override !== ""
      ? { host: candidates.override, from: "override" }
      : candidates.accountHost !== undefined &&
          candidates.accountHost !== null &&
          candidates.accountHost !== ""
        ? { host: candidates.accountHost, from: "account" }
        : official !== undefined
          ? { host: official, from: "official" }
          : undefined;
  if (chosen === undefined) {
    return Object.freeze({ ok: false, reason: "no_host" });
  }
  const host = withoutTrailingSlash(chosen.host);
  if (candidates.environment === "test" && productionHosts().has(host)) {
    return Object.freeze({ ok: false, reason: "production_host_for_test" });
  }
  if (
    candidates.appEnv === "production" &&
    (official === undefined || host !== withoutTrailingSlash(official))
  ) {
    return Object.freeze({ ok: false, reason: "not_official" });
  }
  return Object.freeze({ ok: true, host, from: chosen.from });
}

// ---- Where a source's host is resolved (OBE-159) -----------------------------------------------------------------

/** The API's override variables of each supplier whose calls take their host from this resolver. */
export const SUPPLIER_HOST_OVERRIDES: Readonly<
  Record<string, Readonly<Record<HostEnvironment, "PKFARE_BASE_URL_TEST" | "PKFARE_BASE_URL_LIVE">>>
> = Object.freeze({
  pkfare: Object.freeze({ test: "PKFARE_BASE_URL_TEST", live: "PKFARE_BASE_URL_LIVE" }),
});

/** The source whose calls need a host. */
export interface SupplierTargetInput {
  readonly supplier: string;
  readonly environment: HostEnvironment;
  /** `ssr_…`: the source of the offer, booking or tenant row. */
  readonly supplySourceId: string;
  /** The supply id the call is made through (`sup_…`), stored on the call-log row; `null` when it names none. */
  readonly supplyId: string | null;
}

/** What a supplier client calls with: the guarded host and the Velexis account that signs. */
export interface SupplierCallTarget {
  readonly supplier: string;
  readonly environment: HostEnvironment;
  /** The guarded origin, without a trailing slash. */
  readonly host: string;
  readonly from: "override" | "account" | "official";
  readonly supplyId: string | null;
  /** Its ciphertexts stay encrypted: only the client decrypts the key, in memory, at send time. */
  readonly account: PlatformSupplierAccount;
}

/** Why a source has no target: the guard's refusals, or the source and its account as read. */
export type TargetRefusal = HostRefusal | "no_supply_source" | "no_supplier_account" | "account_mismatch";

export type TargetResolution =
  | { readonly ok: true; readonly target: SupplierCallTarget }
  | { readonly ok: false; readonly reason: TargetRefusal };

/** What the resolver reads of the platform: `PlatformCache`'s two reads. */
export type SupplierTargetReads = Pick<PlatformCache, "supplySource" | "supplierAccount">;

const refused = (reason: TargetRefusal): TargetResolution => Object.freeze({ ok: false, reason });

/**
 * The target of a source's calls (see the file header): its source and Velexis supplier account, read through `reads`,
 * then the guard with the environment's override of `overrides` and `appEnv`.
 */
export async function resolveSupplierTarget(
  reads: SupplierTargetReads,
  settings: {
    readonly appEnv: string;
    readonly override: (input: SupplierTargetInput) => string | undefined;
  },
  input: SupplierTargetInput,
): Promise<TargetResolution> {
  const source = await reads.supplySource(input.supplySourceId);
  if (source === null || source.supplier !== input.supplier || source.environment !== input.environment) {
    return refused("no_supply_source");
  }
  if (source.supplierAccountId === null) {
    return refused("no_supplier_account");
  }
  const account = await reads.supplierAccount(source.supplierAccountId);
  if (account === null) {
    return refused("no_supplier_account");
  }
  if (
    account.supplier !== input.supplier ||
    account.environment !== input.environment ||
    account.supplySourceId !== source.id
  ) {
    return refused("account_mismatch");
  }
  const guarded = guardSupplierHost({
    supplier: input.supplier,
    environment: input.environment,
    override: settings.override(input),
    accountHost: account.host,
    appEnv: settings.appEnv,
  });
  if (!guarded.ok) {
    return refused(guarded.reason);
  }
  return Object.freeze({
    ok: true,
    target: Object.freeze({
      supplier: input.supplier,
      environment: input.environment,
      host: guarded.host,
      from: guarded.from,
      supplyId: input.supplyId,
      account,
    }),
  });
}

/** `resolveSupplierTarget` on the process's `PlatformCache` and the API's configuration. */
@Injectable()
export class SupplierHostResolver {
  constructor(
    private readonly cache: PlatformCache,
    private readonly config: ConfigService<ApiConfig, true>,
  ) {}

  /** The guarded host and signing account of `input`'s calls, or why there is none. */
  target(input: SupplierTargetInput): Promise<TargetResolution> {
    return resolveSupplierTarget(
      this.cache,
      {
        appEnv: this.config.get("APP_ENV", { infer: true }),
        override: (source) => {
          const names = Object.hasOwn(SUPPLIER_HOST_OVERRIDES, source.supplier)
            ? SUPPLIER_HOST_OVERRIDES[source.supplier]
            : undefined;
          return names === undefined
            ? undefined
            : this.config.get(names[source.environment], { infer: true });
        },
      },
      input,
    );
  }
}
