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
import { AMADEUS_OFFICIAL_BASE_URLS } from "../adapters/amadeus/connection-resolver";
import { AMADEUS_SUPPLIER } from "../adapters/amadeus/supplier";

/** The environments of a supply source. */
export type HostEnvironment = "test" | "live";

/** A supplier's official hosts, by environment; an environment without one has none yet. */
export type OfficialHosts = Readonly<Partial<Record<HostEnvironment, string>>>;

/**
 * PKFare's official hosts: none yet (see the file header). OBE-159 adds the test host, X-073 the production host; X-071's
 * list test reads this constant.
 */
export const PKFARE_OFFICIAL_BASE_URLS: OfficialHosts = Object.freeze({});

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
