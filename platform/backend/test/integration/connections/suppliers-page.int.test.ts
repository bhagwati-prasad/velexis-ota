// The portal's Suppliers page (PBE-085; PADR-0020 items 3, 4 and 11, multi-supplier plan §4.5 and §4.7;
// platform/docs/api-inventory-resources.md §3 `getSuppliersPage`) through the HTTP pipeline (createTestApp) on this
// file's database clone:
//
// - For a Velexis-only OTA in each state (`selling`, `pending`, `off` by each level: the per-tenant switch, a disabled
//   connection, the supplier's global switch, a stop of the source; `none`), the Velexis section holds one state per
//   environment, `test` then `live`, with the current supply ids of the OTA's Velexis sources, and its serialised answer
//   holds no "Amadeus", no "PKFare", no office id, no host, no account id, no client id and no connection or source id
//   while FEATURE_OWN_AMADEUS is off. With the switch on, only the descriptor of `ownAccounts` names its supplier.
// - The state is PBE-086's rule on the OTA's Velexis rows: for every Velexis-only OTA the test state is `selling`
//   exactly when getOnboarding's `supply_test` is done; an OTA whose own connection sells has its Velexis section
//   `none`.
// - The supply ids are the current ids: a retired id never shows. An OTA never gets an own source, its own or another
//   OTA's, nor a Velexis source on which it has no row.
// - `liveAccess` follows the rules of requestLiveAmadeus: where the page says `unavailable` the request is refused,
//   where it says `requestable` the request is accepted, and the page then says `requested`.
// - Owners, admins and finance members read the page; agents and viewers get `403 FORBIDDEN` and a non-member
//   `404 NOT_FOUND`, the refusals of listAmadeusConnections.
//
// The registry's, accounts' and connections' rows are written by one setup function, `arrange`, with the builders of
// test/builders/platform-rows.ts and the supply rows of @velexis/testing (X-075; the lead's ruling S18, moved there at
// the merge): `insertSupplySource` writes each source with its first supply id. The retired supply id is the one row
// still written with `insertRow`, as no builder writes a retired id.
// The milestone switches are a stand-in for FeatureSwitches whose `own_amadeus` and `live_switch` a test can turn on and
// off. Tokens come from the application's TokenService. Every answer is checked against the platform document.
import { expectResponseToMatch, insertSupplySource } from "@velexis/testing";
import type { Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TokenService } from "../../../src/auth/token.service";
import { PLATFORM_POOL, type PlatformPool } from "../../../src/common/database";
import {
  FEATURES,
  FEATURE_VARIABLES,
  featuresFor,
  FeatureSwitches,
  type Feature,
  type FeatureConfig,
} from "../../../src/common/features";
import { TENANT_ROLES, type TenantRole } from "../../../src/memberships/tenant-roles";
import {
  insertAccount,
  insertAmadeusAccount,
  insertPlan,
  insertRow,
  insertSupplierConnection,
  testId,
  velexisSource,
  type Queryable,
} from "../../builders/platform-rows";
import { insertMember, insertOta } from "../../builders/tenants";
import { createTestApp, type TestApp } from "../../support/app";

/** Starting the API (database clone, Nest module graph, Ajv compilation of the document) takes seconds on CI. */
const SETUP_TIMEOUT_MS = 60_000;
const FAMILY = testId("asn", 85);
// Documentation addresses (RFC 5737) only.
const PERSON_IP = "203.0.113.85";

/** The milestone switches of this application: `live_switch` on, `own_amadeus` off, unless a test changes them. */
class TestSwitches {
  readonly on = new Set<Feature>(["live_switch"]);

  isEnabled(feature: Feature): boolean {
    return this.on.has(feature);
  }

  features(): ReturnType<FeatureSwitches["features"]> {
    return featuresFor(
      Object.fromEntries(
        FEATURES.map((feature) => [FEATURE_VARIABLES[feature], this.on.has(feature)]),
      ) as FeatureConfig,
    );
  }
}

/** The OTAs of this file, one per case. */
const OTA_NAMES = [
  "selling",
  "pending",
  "granted",
  "switchedOff",
  "disabled",
  "supplierOff",
  "stopped",
  "pkfareSelling",
  "none",
  "suspended",
  "requester",
  "own",
  "other",
] as const;
type OtaName = (typeof OTA_NAMES)[number];

/** The OTAs on Velexis supply only: no connection with their own credentials. */
const VELEXIS_ONLY: readonly OtaName[] = OTA_NAMES.filter((name) => name !== "own" && name !== "other");

/** A supply source of the file with its current supply id. */
interface Source {
  readonly id: string;
  readonly supplyId: string;
}

/** The supply sources of the file. */
type SourceName =
  | "amadeusTest"
  | "amadeusLive"
  | "pkfareTestStopped"
  | "pkfareTestOpen"
  | "pkfareTestUnused"
  | "pkfareLive"
  | "ownTest"
  | "ownLive"
  | "otherOwn";

/** What `arrange` wrote. */
interface World {
  readonly tenants: Readonly<Record<OtaName, string>>;
  /** The owner of each OTA. */
  readonly owners: Readonly<Record<OtaName, string>>;
  /** The members of the `selling` OTA by role, and an account that is no member of it. */
  readonly members: ReadonlyMap<TenantRole | "stranger", string>;
  readonly sources: Readonly<Record<SourceName, Source>>;
  /** A supply id that was retired before the current one of the Velexis Amadeus live source. */
  readonly retiredSupplyId: string;
  /** Every text that must never be in a Velexis section: office ids, hosts, account, client, connection, source ids. */
  readonly hidden: readonly string[];
}

let t: TestApp;
let pool: PlatformPool;
let tokens: TokenService;
let world: World;
const switches = new TestSwitches();

/**
 * Writes the rows of the file (the lead's ruling S18: one setup function): the supply registry's sources with their
 * supply ids, the Velexis Amadeus accounts, one OTA per case with its owner and connections, the members of the
 * `selling` OTA, PKFare switched on globally in `test` (it starts off in both environments), and a stop on one Velexis
 * PKFare test source.
 */
async function arrange(db: Queryable): Promise<World> {
  const hidden: string[] = [];
  const source = async (
    supplierId: "amadeus" | "pkfare",
    environment: "test" | "live",
    owner: { readonly tenantId: string } | "velexis" = "velexis",
    stop = false,
  ): Promise<Source> => {
    const { sourceId: id, supplyId } = await insertSupplySource(db, {
      supplierId,
      environment,
      credentialSource: owner === "velexis" ? "velexis" : "tenant",
      tenantId: owner === "velexis" ? null : owner.tenantId,
    });
    if (stop) {
      await db.query(
        "UPDATE platform.supply_sources SET sales_stop = 'wallet_watch', sales_stop_at = $2, sales_stop_reason = $3 WHERE id = $1",
        [id, new Date("2026-01-14T09:00:00Z"), "The balance fell under the floor."],
      );
    }
    hidden.push(id);
    return { id, supplyId };
  };

  const livePlan = (
    await insertPlan(db, { limits: { staffSeats: 5, apiKeys: 10, customDomains: 1, liveMode: true } })
  ).code;
  const tenants: Partial<Record<OtaName, string>> = {};
  const owners: Partial<Record<OtaName, string>> = {};
  for (const name of OTA_NAMES) {
    const owner = await insertAccount(db);
    const ota = await insertOta(db, {
      tenant: {
        // The seeded plan has no live mode: the `disabled` OTA keeps it.
        ...(name === "disabled" ? {} : { plan_code: livePlan }),
        ...(name === "suspended" ? { status: "suspended", suspension_reason: "billing" } : {}),
      },
      members: [[owner, "owner"]],
    });
    tenants[name] = ota.tenant.id;
    owners[name] = owner.id;
  }
  const tenantOf = (name: OtaName): { readonly id: string } => ({ id: tenants[name] ?? "" });

  // The registry: one Velexis source per Velexis Amadeus account, three Velexis PKFare test sources (one stopped)
  // and one live; the live Amadeus source had an earlier supply id, retired by a rotation.
  const amadeusTest = await source("amadeus", "test");
  const amadeusLive = await source("amadeus", "live");
  const retiredSupplyId = "sup_0000000000008599";
  await insertRow(db, "supply_source_ids", {
    supply_id: retiredSupplyId,
    supply_source_id: amadeusLive.id,
    issued_at: new Date("2025-12-01T00:00:00Z"),
    retired_at: new Date("2026-01-02T00:00:00Z"),
  });
  const pkfareTestStopped = await source("pkfare", "test", "velexis", true);
  const pkfareTestOpen = await source("pkfare", "test");
  const pkfareTestUnused = await source("pkfare", "test");
  const pkfareLive = await source("pkfare", "live");
  await db.query(
    "UPDATE platform.supplier_environments SET sales_enabled = true WHERE supplier_id = 'pkfare' AND environment = 'test'",
  );
  const testAccount = await insertAmadeusAccount(db, { supply_source_id: amadeusTest.id });
  const liveAccount = await insertAmadeusAccount(db, {
    environment: "live",
    base_url: "https://travel.api.amadeus.com",
    supply_source_id: amadeusLive.id,
  });
  hidden.push(testAccount.id, liveAccount.id, testAccount.base_url, liveAccount.base_url, "127.0.0.1");
  hidden.push(testAccount.client_id, liveAccount.client_id);

  let office = 8500;
  const velexisAmadeus = async (
    name: OtaName,
    environment: "test" | "live",
    columns: { readonly status: string; readonly office?: boolean; readonly sales_enabled?: boolean },
  ): Promise<void> => {
    const officeIds = columns.office === false ? [] : [`NCE1A${String((office += 1)).padStart(4, "0")}`];
    const row = await insertSupplierConnection(db, tenantOf(name), {
      ...velexisSource(environment === "test" ? testAccount : liveAccount),
      supply_source_id: environment === "test" ? amadeusTest.id : amadeusLive.id,
      office_ids: officeIds,
      default_office_id: officeIds[0] ?? null,
      queuing_office_id: officeIds[0] ?? null,
      owner_office_id: officeIds[0] ?? null,
      status: columns.status,
      ...(columns.sales_enabled === undefined ? {} : { sales_enabled: columns.sales_enabled }),
    });
    hidden.push(row.id, ...officeIds);
  };
  const velexisPkfare = async (name: OtaName, environment: "test" | "live", on: Source): Promise<void> => {
    const row = await insertSupplierConnection(db, tenantOf(name), {
      provider: "pkfare",
      environment,
      credential_source: "velexis",
      amadeus_account_id: null,
      supply_source_id: on.id,
      base_url: null,
      client_id: null,
      client_secret_ciphertext: null,
      encryption_key_id: null,
      office_ids: [],
      default_office_id: null,
      status: "active",
    });
    hidden.push(row.id);
  };
  const own = async (name: OtaName, environment: "test" | "live"): Promise<Source> => {
    const ownSource = await source("amadeus", environment, { tenantId: tenants[name] ?? "" });
    const row = await insertSupplierConnection(db, tenantOf(name), {
      environment,
      base_url:
        environment === "test" ? "https://test.travel.api.amadeus.com" : "https://travel.api.amadeus.com",
      supply_source_id: ownSource.id,
      status: "active",
    });
    hidden.push(row.id, row.client_id ?? "", ...row.office_ids, row.base_url ?? "");
    return ownSource;
  };

  await velexisAmadeus("selling", "test", { status: "active" });
  await velexisAmadeus("pending", "test", { status: "pending_verification", office: false });
  await velexisAmadeus("pending", "live", { status: "pending_verification", office: false });
  await velexisAmadeus("granted", "test", { status: "active" });
  await velexisAmadeus("granted", "live", { status: "active" });
  await velexisAmadeus("switchedOff", "test", { status: "active", sales_enabled: false });
  await velexisAmadeus("disabled", "test", { status: "disabled" });
  await velexisPkfare("supplierOff", "live", pkfareLive);
  await velexisPkfare("stopped", "test", pkfareTestStopped);
  await velexisPkfare("pkfareSelling", "test", pkfareTestOpen);
  await velexisAmadeus("suspended", "test", { status: "active" });
  const ownTest = await own("own", "test");
  const ownLive = await own("own", "live");
  const otherOwn = await own("other", "test");
  await velexisAmadeus("other", "live", { status: "active" });

  // The members of the `selling` OTA by role (its owner is one of them), and a stranger.
  const members = new Map<TenantRole | "stranger", string>([["owner", owners.selling ?? ""]]);
  for (const role of TENANT_ROLES.filter((each) => each !== "owner")) {
    const account = await insertAccount(db);
    await insertMember(db, tenantOf("selling"), account, role);
    members.set(role, account.id);
  }
  members.set("stranger", (await insertAccount(db)).id);

  return {
    tenants: tenants as Record<OtaName, string>,
    owners: owners as Record<OtaName, string>,
    members,
    sources: {
      amadeusTest,
      amadeusLive,
      pkfareTestStopped,
      pkfareTestOpen,
      pkfareTestUnused,
      pkfareLive,
      ownTest,
      ownLive,
      otherOwn,
    },
    retiredSupplyId,
    hidden: hidden.filter((text) => text !== ""),
  };
}

beforeAll(async () => {
  t = await createTestApp({ overrides: [{ provide: FeatureSwitches, useValue: switches }] });
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  tokens = t.app.get(TokenService);
  world = await arrange(pool);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await t?.close();
}, SETUP_TIMEOUT_MS);

beforeEach(() => {
  switches.on.clear();
  switches.on.add("live_switch");
});

/** The headers of a portal call by `accountId`. */
async function as(accountId: string): Promise<Record<string, string>> {
  const { token } = await tokens.sign({ aud: "portal", sub: accountId, sid: FAMILY, ev: true, amr: ["pwd"] });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(PERSON_IP) };
}

/** getSuppliersPage of the OTA `name` by its owner, checked against the document. */
async function pageOf(name: OtaName): Promise<Response> {
  const res = await t.http
    .get(`/v1/tenants/${world.tenants[name]}/suppliers`)
    .set(await as(world.owners[name]));
  expect(res.status, name).toBe(200);
  expectResponseToMatch("getSuppliersPage", res, { document: "platform" });
  return res;
}

/** The Velexis section of a page as the document answers it. */
interface VelexisBody {
  readonly environments: ReadonlyArray<{
    readonly environment: string;
    readonly state: string;
    readonly supplyIds: string[];
  }>;
  readonly liveAccess: string;
}

function velexisOf(res: Response): VelexisBody {
  return (res.body as { velexis: VelexisBody }).velexis;
}

/** The two environments of a Velexis section, each as `[state, supplyIds]`. */
function environmentsOf(res: Response): Record<string, [string, string[]]> {
  return Object.fromEntries(
    velexisOf(res).environments.map((each) => [each.environment, [each.state, each.supplyIds]]),
  );
}

function errorOf(res: Response): string {
  return (res.body as { error: { code: string } }).error.code;
}

describe("getSuppliersPage", () => {
  it("[PBE-085 AC1] answers each state of a Velexis-only OTA per environment, test then live, with the current supply ids of its Velexis sources", async () => {
    const { sources } = world;
    const expected: Partial<Record<OtaName, Record<string, [string, string[]]>>> = {
      selling: { test: ["selling", [sources.amadeusTest.supplyId]], live: ["none", []] },
      pending: {
        test: ["pending", [sources.amadeusTest.supplyId]],
        live: ["pending", [sources.amadeusLive.supplyId]],
      },
      granted: {
        test: ["selling", [sources.amadeusTest.supplyId]],
        live: ["selling", [sources.amadeusLive.supplyId]],
      },
      // The per-tenant switch, the emergency stop, the supplier's global switch and a stop of the source.
      switchedOff: { test: ["off", [sources.amadeusTest.supplyId]], live: ["none", []] },
      disabled: { test: ["off", [sources.amadeusTest.supplyId]], live: ["none", []] },
      supplierOff: { test: ["none", []], live: ["off", [sources.pkfareLive.supplyId]] },
      stopped: { test: ["off", [sources.pkfareTestStopped.supplyId]], live: ["none", []] },
      pkfareSelling: { test: ["selling", [sources.pkfareTestOpen.supplyId]], live: ["none", []] },
      none: { test: ["none", []], live: ["none", []] },
      suspended: { test: ["selling", [sources.amadeusTest.supplyId]], live: ["none", []] },
    };

    for (const [name, environments] of Object.entries(expected)) {
      const res = await pageOf(name as OtaName);
      expect(
        velexisOf(res).environments.map((each) => each.environment),
        name,
      ).toEqual(["test", "live"]);
      expect(environmentsOf(res), name).toEqual(environments);
    }
  });

  it("[PBE-085 AC1] holds no Amadeus, no PKFare, no office id and no host in the answer of any Velexis-only OTA while FEATURE_OWN_AMADEUS is off", async () => {
    for (const name of VELEXIS_ONLY) {
      const text = JSON.stringify((await pageOf(name)).body);

      expect(text, name).not.toMatch(/amadeus|pkfare/i);
      expect(text, name).not.toMatch(/NCE1A|https?:|ama_|sc_|ssr_/);
      for (const hidden of world.hidden) {
        expect(text.includes(hidden), `${name}: ${hidden}`).toBe(false);
      }
      expect((await pageOf(name)).body).toMatchObject({ ownAccounts: [] });
    }
  });

  it("[PBE-085 AC1, AC3] with FEATURE_OWN_AMADEUS on, holds the Amadeus descriptor, and only it names its supplier", async () => {
    const before = new Map<OtaName, VelexisBody>();
    for (const name of VELEXIS_ONLY) {
      before.set(name, velexisOf(await pageOf(name)));
    }
    switches.on.add("own_amadeus");

    for (const name of [...VELEXIS_ONLY, "own"] as const) {
      const res = await pageOf(name);
      const body = res.body as { velexis: VelexisBody; ownAccounts: unknown };

      expect(body.ownAccounts, name).toEqual([{ supplierId: "amadeus", name: "Amadeus" }]);
      expect(JSON.stringify(body.velexis), name).not.toMatch(/amadeus|pkfare/i);
      expect(JSON.stringify(body), name).not.toMatch(/pkfare/i);
      if (name !== "own") {
        expect(body.velexis, name).toEqual(before.get(name));
      }
    }
  });

  it("[PBE-085 AC2] never answers an own source, the OTA's or another OTA's, a retired supply id or a Velexis source the OTA has no row on", async () => {
    const { sources } = world;
    // The OTA whose own connections sell: its Velexis section is empty in both environments.
    const own = await pageOf("own");
    expect(environmentsOf(own)).toEqual({ test: ["none", []], live: ["none", []] });

    // Another OTA's live Velexis row is its own: it never makes this OTA's live state or ids.
    const other = await pageOf("other");
    expect(environmentsOf(other)).toEqual({
      test: ["none", []],
      live: ["selling", [sources.amadeusLive.supplyId]],
    });

    const never = [
      sources.ownTest.supplyId,
      sources.ownLive.supplyId,
      sources.otherOwn.supplyId,
      sources.pkfareTestUnused.supplyId,
      world.retiredSupplyId,
    ];
    for (const name of OTA_NAMES) {
      const text = JSON.stringify((await pageOf(name)).body);
      for (const supplyId of never) {
        expect(text.includes(supplyId), `${name}: ${supplyId}`).toBe(false);
      }
    }
  });

  it("[PBE-085 AC1] says selling in test exactly when getOnboarding's supply_test is done, for every Velexis-only OTA", async () => {
    for (const name of VELEXIS_ONLY) {
      const page = await pageOf(name);
      const onboarding = await t.http
        .get(`/v1/tenants/${world.tenants[name]}/onboarding`)
        .set(await as(world.owners[name]));
      expect(onboarding.status, name).toBe(200);
      const item = (onboarding.body as { items: Array<{ id: string; done: boolean }> }).items.find(
        (each) => each.id === "supply_test",
      );

      expect(environmentsOf(page)["test"]?.[0] === "selling", name).toBe(item?.done);
    }
    // The own connection counts for the checklist and never for the Velexis section.
    const onboarding = await t.http
      .get(`/v1/tenants/${world.tenants.own}/onboarding`)
      .set(await as(world.owners.own));
    expect(
      (onboarding.body as { items: Array<{ id: string; done: boolean }> }).items.find(
        (each) => each.id === "supply_test",
      )?.done,
    ).toBe(true);
    expect(environmentsOf(await pageOf("own"))["test"]?.[0]).toBe("none");
  });

  it("[PBE-085 step 3] says for live whether access can be requested, is requested or is there, by the rules of requestLiveAmadeus", async () => {
    const access = async (name: OtaName): Promise<string> => velexisOf(await pageOf(name)).liveAccess;
    const request = async (name: OtaName): Promise<Response> =>
      t.http
        .post(`/v1/tenants/${world.tenants[name]}/amadeus-connections/live/request`)
        .set(await as(world.owners[name]))
        .send({});

    expect(await access("pending")).toBe("requested");
    expect(await access("granted")).toBe("granted");
    // Requestable without a live Amadeus connection, a Velexis PKFare live row included (the rules of the request).
    expect(await access("none")).toBe("requestable");
    expect(await access("supplierOff")).toBe("requestable");

    // Unavailable where the request is refused: a plan without live mode, an OTA that is not active, an own live
    // connection, a live connection that exists already; the refusals write nothing.
    const refused: ReadonlyArray<readonly [OtaName, string, number, string]> = [
      ["disabled", "unavailable", 403, "FEATURE_DISABLED"],
      ["suspended", "unavailable", 409, "TENANT_NOT_ACTIVE"],
      ["own", "unavailable", 409, "CONFLICT"],
      ["pending", "requested", 409, "CONFLICT"],
      ["granted", "granted", 409, "CONFLICT"],
    ];
    for (const [name, liveAccess, status, code] of refused) {
      expect(await access(name), name).toBe(liveAccess);
      const res = await request(name);
      expect([res.status, errorOf(res)], name).toEqual([status, code]);
      expect(await access(name), name).toBe(liveAccess);
    }

    // With the live switch off nothing can be requested, and what was requested or granted stays so.
    switches.on.delete("live_switch");
    expect(await access("requester")).toBe("unavailable");
    expect(await access("pending")).toBe("requested");
    expect(await access("granted")).toBe("granted");
    const off = await request("requester");
    expect([off.status, errorOf(off)]).toEqual([403, "FEATURE_DISABLED"]);

    // With it on, the page's `requestable` is a request that is accepted; then it is requested and pending.
    switches.on.add("live_switch");
    expect(await access("requester")).toBe("requestable");
    const accepted = await request("requester");
    expect(accepted.status).toBe(202);
    const after = await pageOf("requester");
    expect(velexisOf(after).liveAccess).toBe("requested");
    expect(environmentsOf(after)).toEqual({
      test: ["none", []],
      live: ["pending", [world.sources.amadeusLive.supplyId]],
    });
  });

  it("[PBE-085 AC4] lets owners, admins and finance members read the page, and refuses the others as listAmadeusConnections does", async () => {
    const tenantId = world.tenants.selling;
    const readers = new Set<string>(["owner", "admin", "finance"]);
    const owner = await pageOf("selling");

    for (const [who, accountId] of world.members) {
      const headers = await as(accountId);
      const res = await t.http.get(`/v1/tenants/${tenantId}/suppliers`).set(headers);
      const list = await t.http.get(`/v1/tenants/${tenantId}/amadeus-connections`).set(headers);

      if (readers.has(who)) {
        expect(res.status, who).toBe(200);
        expectResponseToMatch("getSuppliersPage", res, { document: "platform" });
        expect(res.body, who).toEqual(owner.body);
        continue;
      }
      const expected = who === "stranger" ? [404, "NOT_FOUND"] : [403, "FORBIDDEN"];
      expect([res.status, errorOf(res)], who).toEqual(expected);
      expect([list.status, errorOf(list)], who).toEqual(expected);
      expectResponseToMatch("getSuppliersPage", res, { document: "platform" });
    }
  });
});
