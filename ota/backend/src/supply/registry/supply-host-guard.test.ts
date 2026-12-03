// The supplier host guard (OBE-146 step 4; the lead's ruling S6): the order of the hosts (the override, then the
// account's host, then the supplier's official host), a `test` source never on a production supplier host, and with
// APP_ENV=production only the official host of the environment, an override included. The hosts below are made up or
// the official hosts; since OBE-159 PKFare's official test host is the sandbox host of PKF-001 and it has no official
// live host yet (ruling T: the cases that read the empty constant now read that host; no request is sent anywhere).
// OBE-159 adds the resolver that reads a source's Velexis supplier account and runs the guard (resolveSupplierTarget).
import type { ConfigService } from "@nestjs/config";
import { describe, expect, it } from "vitest";
import type { ApiConfig } from "../../config";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplierAccount, PlatformSupplySource } from "../../tenancy/platform-read.types";
import { AMADEUS_OFFICIAL_BASE_URLS } from "../adapters/amadeus/connection-resolver";
import {
  guardSupplierHost,
  PKFARE_OFFICIAL_BASE_URLS,
  resolveSupplierTarget,
  SUPPLIER_HOST_OVERRIDES,
  SUPPLIER_OFFICIAL_BASE_URLS,
  SupplierHostResolver,
  type SupplierHostCandidates,
  type SupplierTargetInput,
  type SupplierTargetReads,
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
  it("are one named constant per supplier, looked up by its id; PKFare's has its sandbox host (PKF-001) and no live host", () => {
    expect(SUPPLIER_OFFICIAL_BASE_URLS["amadeus"]).toBe(AMADEUS_OFFICIAL_BASE_URLS);
    expect(SUPPLIER_OFFICIAL_BASE_URLS["pkfare"]).toBe(PKFARE_OFFICIAL_BASE_URLS);
    expect(PKFARE_OFFICIAL_BASE_URLS).toEqual({ test: "https://api.pkfare.com" });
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

  it("[OBE-146 AC2] gives PKFare the override, its account's host, then its official test host, and no live host without either", () => {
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
    expect(guard({ ...pkfare })).toEqual({
      ok: true,
      host: PKFARE_OFFICIAL_BASE_URLS.test,
      from: "official",
    });
    expect(guard({ ...pkfare, environment: "live" })).toEqual({ ok: false, reason: "no_host" });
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

  it("[OBE-159 AC2] passes only PKFare's official test host, and no live host while PKFARE_OFFICIAL_BASE_URLS has none", () => {
    expect(guard({ ...production, supplier: "pkfare" })).toEqual({
      ok: true,
      host: PKFARE_OFFICIAL_BASE_URLS.test,
      from: "official",
    });
    expect(
      guard({ ...production, supplier: "pkfare", accountHost: `${PKFARE_OFFICIAL_BASE_URLS.test ?? ""}/` }),
    ).toEqual({
      ok: true,
      host: PKFARE_OFFICIAL_BASE_URLS.test,
      from: "account",
    });
    expect(guard({ ...production, supplier: "pkfare", environment: "live" })).toEqual({
      ok: false,
      reason: "no_host",
    });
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

// ---- The resolver of a source's target (OBE-159) -----------------------------------------------------------------

const SOURCE: PlatformSupplySource = {
  id: "ssr_01JD00000000000000000000P1",
  supplier: "pkfare",
  environment: "test",
  credentialSource: "velexis",
  tenantId: null,
  salesStop: null,
  supplyId: "sup_0123456789ABCDEF",
  supplierAccountId: "sac_01JD00000000000000000000P1",
};
const ACCOUNT: PlatformSupplierAccount = {
  id: "sac_01JD00000000000000000000P1",
  supplier: "pkfare",
  environment: "test",
  host: FAKE,
  partnerId: "made-up-partner",
  partnerKeyCiphertext: "Y2lwaGVydGV4dA==",
  signatureKeyId: null,
  signatureSecretCiphertext: null,
  encryptionKeyId: "local:v1",
  status: "active",
  walletCurrency: "USD",
  supplySourceId: SOURCE.id,
};
const INPUT: SupplierTargetInput = {
  supplier: "pkfare",
  environment: "test",
  supplySourceId: SOURCE.id,
  supplyId: "sup_0123456789ABCDEF",
};

function reads(
  source: PlatformSupplySource | null = SOURCE,
  account: PlatformSupplierAccount | null = ACCOUNT,
): SupplierTargetReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    supplySource: (id: string) => {
      calls.push(`source:${id}`);
      return Promise.resolve(source);
    },
    supplierAccount: (id: string) => {
      calls.push(`account:${id}`);
      return Promise.resolve(account);
    },
  };
}

const settings = (appEnv = "development", override?: string) => ({ appEnv, override: () => override });

describe("resolveSupplierTarget (OBE-159)", () => {
  it("[OBE-159 AC2] answers the account's host and the account, or the override first", async () => {
    expect(await resolveSupplierTarget(reads(), settings(), INPUT)).toEqual({
      ok: true,
      target: {
        supplier: "pkfare",
        environment: "test",
        host: FAKE,
        from: "account",
        supplyId: INPUT.supplyId,
        account: ACCOUNT,
      },
    });
    expect(await resolveSupplierTarget(reads(), settings("development", STUB), INPUT)).toMatchObject({
      ok: true,
      target: { host: STUB, from: "override", account: ACCOUNT },
    });
  });

  it("[OBE-159 AC2] with APP_ENV=production refuses a PKFare host outside PKFARE_OFFICIAL_BASE_URLS, an override included", async () => {
    expect(await resolveSupplierTarget(reads(), settings("production"), INPUT)).toEqual({
      ok: false,
      reason: "not_official",
    });
    expect(await resolveSupplierTarget(reads(), settings("production", FAKE), INPUT)).toEqual({
      ok: false,
      reason: "not_official",
    });
    const official = { ...ACCOUNT, host: PKFARE_OFFICIAL_BASE_URLS.test ?? "" };
    expect(await resolveSupplierTarget(reads(SOURCE, official), settings("production"), INPUT)).toMatchObject(
      {
        ok: true,
        target: { host: PKFARE_OFFICIAL_BASE_URLS.test, from: "account" },
      },
    );
  });

  it("[OBE-159 AC2] refuses a source it cannot read, one without an account, and an account of another source", async () => {
    expect(await resolveSupplierTarget(reads(null), settings(), INPUT)).toEqual({
      ok: false,
      reason: "no_supply_source",
    });
    for (const source of [
      { ...SOURCE, supplier: "amadeus" },
      { ...SOURCE, environment: "live" as const },
    ]) {
      expect(await resolveSupplierTarget(reads(source), settings(), INPUT)).toEqual({
        ok: false,
        reason: "no_supply_source",
      });
    }
    const unread = reads({ ...SOURCE, supplierAccountId: null });
    expect(await resolveSupplierTarget(unread, settings(), INPUT)).toEqual({
      ok: false,
      reason: "no_supplier_account",
    });
    expect(unread.calls).toEqual([`source:${SOURCE.id}`]);
    expect(await resolveSupplierTarget(reads(SOURCE, null), settings(), INPUT)).toEqual({
      ok: false,
      reason: "no_supplier_account",
    });
    for (const account of [
      { ...ACCOUNT, supplier: "other-supplier" },
      { ...ACCOUNT, environment: "live" as const },
      { ...ACCOUNT, supplySourceId: "ssr_01JD00000000000000000000P2" },
    ]) {
      expect(await resolveSupplierTarget(reads(SOURCE, account), settings(), INPUT)).toEqual({
        ok: false,
        reason: "account_mismatch",
      });
    }
  });

  it("names one override pair per supplier that takes its host from it", () => {
    expect(SUPPLIER_HOST_OVERRIDES).toEqual({
      pkfare: { test: "PKFARE_BASE_URL_TEST", live: "PKFARE_BASE_URL_LIVE" },
    });
  });
});

describe("SupplierHostResolver (OBE-159)", () => {
  /** A resolver on `reads` and an API configuration of `values`, keeping every variable it read. */
  function resolver(values: Record<string, string | undefined>, source = SOURCE, account = ACCOUNT) {
    const read: string[] = [];
    const config = {
      get: (name: string) => {
        read.push(name);
        return values[name];
      },
    } as unknown as ConfigService<ApiConfig, true>;
    return {
      resolver: new SupplierHostResolver(reads(source, account) as unknown as PlatformCache, config),
      read,
    };
  }
  const LIVE_SOURCE: PlatformSupplySource = { ...SOURCE, environment: "live" };
  const LIVE_ACCOUNT: PlatformSupplierAccount = { ...ACCOUNT, environment: "live", host: ACCOUNT_HOST };

  it("[OBE-159 AC2] takes the override of the source's environment from the API's configuration, else the account's host", async () => {
    const test = resolver({ APP_ENV: "development", PKFARE_BASE_URL_TEST: STUB, PKFARE_BASE_URL_LIVE: FAKE });
    expect(await test.resolver.target(INPUT)).toMatchObject({
      ok: true,
      target: { host: STUB, from: "override" },
    });
    expect(test.read).toEqual(["APP_ENV", "PKFARE_BASE_URL_TEST"]);

    const live = resolver(
      { APP_ENV: "development", PKFARE_BASE_URL_TEST: STUB, PKFARE_BASE_URL_LIVE: FAKE },
      LIVE_SOURCE,
      LIVE_ACCOUNT,
    );
    expect(await live.resolver.target({ ...INPUT, environment: "live" })).toMatchObject({
      ok: true,
      target: { host: FAKE, from: "override" },
    });
    expect(live.read).toEqual(["APP_ENV", "PKFARE_BASE_URL_LIVE"]);

    const none = resolver({ APP_ENV: "development", PKFARE_BASE_URL_TEST: "" });
    expect(await none.resolver.target(INPUT)).toMatchObject({
      ok: true,
      target: { host: FAKE, from: "account" },
    });
  });

  it("[OBE-159 AC2] refuses with APP_ENV=production a host outside PKFARE_OFFICIAL_BASE_URLS, and reads no override of a supplier without one", async () => {
    const production = resolver({ APP_ENV: "production", PKFARE_BASE_URL_TEST: STUB });
    expect(await production.resolver.target(INPUT)).toEqual({ ok: false, reason: "not_official" });

    const other = resolver(
      { APP_ENV: "development" },
      { ...SOURCE, supplier: "other-supplier" },
      {
        ...ACCOUNT,
        supplier: "other-supplier",
      },
    );
    expect(await other.resolver.target({ ...INPUT, supplier: "other-supplier" })).toMatchObject({
      ok: true,
      target: { host: FAKE, from: "account" },
    });
    expect(other.read).toEqual(["APP_ENV"]);
  });
});
