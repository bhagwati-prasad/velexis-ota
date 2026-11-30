// The supplier host guard (OBE-146 step 4; the lead's ruling S6): the order of the hosts (the override, then the
// account's host, then the supplier's official host), a `test` source never on a production supplier host, and with
// APP_ENV=production only the official host of the environment, an override included. The hosts below are made up or
// the official Amadeus hosts; PKFare has no official host yet (PKFARE_OFFICIAL_BASE_URLS starts empty).
import { describe, expect, it } from "vitest";
import { AMADEUS_OFFICIAL_BASE_URLS } from "../adapters/amadeus/connection-resolver";
import {
  guardSupplierHost,
  PKFARE_OFFICIAL_BASE_URLS,
  SUPPLIER_OFFICIAL_BASE_URLS,
  type SupplierHostCandidates,
} from "./supply-host-guard";

const STUB = "http://127.0.0.1:4900";
const FAKE = "http://127.0.0.1:4950";
const ACCOUNT_HOST = "https://account.supplier.example.net";

function guard(candidates: Partial<SupplierHostCandidates> = {}) {
  return guardSupplierHost({
    supplier: "amadeus",
    environment: "test",
    appEnv: "development",
    ...candidates,
  });
}

describe("the official hosts", () => {
  it("are one named constant per supplier, looked up by its id; PKFare's starts without a host", () => {
    expect(SUPPLIER_OFFICIAL_BASE_URLS["amadeus"]).toBe(AMADEUS_OFFICIAL_BASE_URLS);
    expect(SUPPLIER_OFFICIAL_BASE_URLS["pkfare"]).toBe(PKFARE_OFFICIAL_BASE_URLS);
    expect(PKFARE_OFFICIAL_BASE_URLS).toEqual({});
    expect(Object.isFrozen(PKFARE_OFFICIAL_BASE_URLS)).toBe(true);
    expect(Object.isFrozen(SUPPLIER_OFFICIAL_BASE_URLS)).toBe(true);
    expect(Object.keys(SUPPLIER_OFFICIAL_BASE_URLS).sort()).toEqual(["amadeus", "pkfare"]);
  });
});

describe("the order of the hosts", () => {
  it("[OBE-146 AC2] takes the override, then the account's host, then the official host", () => {
    expect(guard({ override: STUB, accountHost: ACCOUNT_HOST })).toEqual({
      ok: true,
      host: STUB,
      from: "override",
    });
    expect(guard({ accountHost: ACCOUNT_HOST })).toEqual({ ok: true, host: ACCOUNT_HOST, from: "account" });
    expect(guard({})).toEqual({ ok: true, host: AMADEUS_OFFICIAL_BASE_URLS.test, from: "official" });
    expect(guard({ environment: "live" })).toEqual({
      ok: true,
      host: AMADEUS_OFFICIAL_BASE_URLS.live,
      from: "official",
    });
  });

  it("[OBE-146 AC2] treats an empty override or account host as none, and drops a trailing slash", () => {
    expect(guard({ override: "", accountHost: `${ACCOUNT_HOST}/` })).toEqual({
      ok: true,
      host: ACCOUNT_HOST,
      from: "account",
    });
    expect(guard({ override: undefined, accountHost: "" })).toEqual({
      ok: true,
      host: AMADEUS_OFFICIAL_BASE_URLS.test,
      from: "official",
    });
    expect(guard({ accountHost: null })).toMatchObject({ ok: true, from: "official" });
  });

  it("[OBE-146 AC2] gives PKFare the override or its account's host, and no host without either", () => {
    const pkfare = { supplier: "pkfare" } as const;
    expect(guard({ ...pkfare, override: FAKE, accountHost: ACCOUNT_HOST })).toEqual({
      ok: true,
      host: FAKE,
      from: "override",
    });
    expect(guard({ ...pkfare, accountHost: ACCOUNT_HOST })).toEqual({
      ok: true,
      host: ACCOUNT_HOST,
      from: "account",
    });
    expect(guard({ ...pkfare })).toEqual({ ok: false, reason: "no_host" });
    // A supplier without a constant has no official host either.
    expect(guard({ supplier: "duffel" })).toEqual({ ok: false, reason: "no_host" });
  });
});

describe("the environment check", () => {
  it("[OBE-146 AC2] a test source never resolves to a production supplier host, wherever the host came from", () => {
    const live = AMADEUS_OFFICIAL_BASE_URLS.live;
    for (const candidates of [
      { override: live },
      { override: `${live}/` },
      { accountHost: live },
      { supplier: "pkfare", accountHost: live },
    ]) {
      expect(guard({ environment: "test", ...candidates })).toEqual({
        ok: false,
        reason: "production_host_for_test",
      });
    }
    // In production too, and the live source keeps its host.
    expect(guard({ environment: "test", override: live, appEnv: "production" })).toEqual({
      ok: false,
      reason: "production_host_for_test",
    });
    expect(guard({ environment: "live", accountHost: live })).toEqual({
      ok: true,
      host: live,
      from: "account",
    });
  });
});

describe("APP_ENV=production", () => {
  const production = { appEnv: "production" } as const;

  it("[OBE-146 AC2] passes only the official host of the environment", () => {
    expect(guard({ ...production })).toEqual({
      ok: true,
      host: AMADEUS_OFFICIAL_BASE_URLS.test,
      from: "official",
    });
    expect(guard({ ...production, accountHost: `${AMADEUS_OFFICIAL_BASE_URLS.test}/` })).toEqual({
      ok: true,
      host: AMADEUS_OFFICIAL_BASE_URLS.test,
      from: "account",
    });
    expect(guard({ ...production, environment: "live", override: AMADEUS_OFFICIAL_BASE_URLS.live })).toEqual({
      ok: true,
      host: AMADEUS_OFFICIAL_BASE_URLS.live,
      from: "override",
    });
  });

  it("[OBE-146 AC2] refuses a host that is not the official one, an override included", () => {
    for (const candidates of [
      { override: STUB },
      { override: STUB, accountHost: AMADEUS_OFFICIAL_BASE_URLS.test },
      { accountHost: ACCOUNT_HOST },
      { accountHost: "https://test.travel.api.amadeus.com.example.net" },
      { accountHost: "https://TEST.travel.api.amadeus.com" },
      { accountHost: "https://test.travel.api.amadeus.com:443" },
      // The official host of the other environment.
      { environment: "live", accountHost: AMADEUS_OFFICIAL_BASE_URLS.test },
    ] as const) {
      expect(guard({ ...production, ...candidates })).toEqual({ ok: false, reason: "not_official" });
    }
    // The same hosts pass outside production.
    expect(guard({ override: STUB })).toMatchObject({ ok: true, host: STUB });
    expect(guard({ accountHost: ACCOUNT_HOST })).toMatchObject({ ok: true, host: ACCOUNT_HOST });
  });

  it("[OBE-146 AC2] refuses every PKFare host while PKFARE_OFFICIAL_BASE_URLS has none", () => {
    for (const environment of ["test", "live"] as const) {
      expect(guard({ ...production, supplier: "pkfare", environment, override: FAKE })).toEqual({
        ok: false,
        reason: "not_official",
      });
      expect(guard({ ...production, supplier: "pkfare", environment, accountHost: ACCOUNT_HOST })).toEqual({
        ok: false,
        reason: "not_official",
      });
    }
  });
});
