// The mapping of the portal's Suppliers page (PBE-085 step 5): the state of the OTA's Velexis supply in each
// environment, its current supply ids, the live access by the rules of `requestLiveAmadeus`, and the descriptors of the
// own-account sections behind their milestone switch. The reads (PBE-086's rule on the OTA's Velexis rows, the
// tenant boundary, the roles) are proven through the HTTP pipeline in
// test/integration/connections/suppliers-page.int.test.ts.
import { describe, expect, it } from "vitest";
import type { Feature } from "../common/features";
import type { SupplierRecord } from "./supplier-registry.repository";
import {
  liveAccessOf,
  OWN_ACCOUNT_SWITCHES,
  ownAccountsOf,
  supplyIdsOf,
  toSuppliersPage,
  velexisState,
  type SuppliersPageFacts,
  type VelexisRow,
} from "./suppliers-page.service";

const SUPPLY_A = "sup_0000000000000001";
const SUPPLY_B = "sup_0000000000000002";
const SUPPLY_C = "sup_0000000000000003";

/** The registry as migration 0005 seeds it. */
const REGISTRY: readonly SupplierRecord[] = [
  { id: "amadeus", name: "Amadeus" },
  { id: "pkfare", name: "PKFare" },
];

const LIVE_PLAN = { staffSeats: 5, apiKeys: 10, customDomains: 1, liveMode: true };

function row(overrides: Partial<VelexisRow> = {}): VelexisRow {
  return { environment: "test", status: "active", supplyId: SUPPLY_A, ...overrides };
}

function facts(overrides: Partial<SuppliersPageFacts> = {}): SuppliersPageFacts {
  return {
    tenantStatus: "active",
    planLimits: LIVE_PLAN,
    selling: { test: true, live: false },
    velexisRows: [row()],
    liveVelexisStatus: null,
    liveOwnConnection: false,
    suppliers: REGISTRY,
    ...overrides,
  };
}

/** Switches of `on` only. */
const switches =
  (...on: Feature[]) =>
  (feature: Feature): boolean =>
    on.includes(feature);

describe("velexisState", () => {
  it("[PBE-085 AC1] is selling when a Velexis row sells, whatever the other rows wait for", () => {
    expect(velexisState(true, [row()])).toBe("selling");
    expect(velexisState(true, [row({ status: "pending_verification" }), row()])).toBe("selling");
  });

  it("[PBE-085 AC1] is pending while no row sells and one waits for Velexis", () => {
    expect(velexisState(false, [row({ status: "pending_verification", supplyId: null })])).toBe("pending");
    expect(velexisState(false, [row({ status: "disabled" }), row({ status: "pending_verification" })])).toBe(
      "pending",
    );
  });

  it("[PBE-085 AC1] is off when the OTA has Velexis rows there and a level stops each of them", () => {
    // An active row that does not sell: switched off for the OTA, its supplier off, or its source stopped.
    expect(velexisState(false, [row()])).toBe("off");
    expect(velexisState(false, [row({ status: "disabled" })])).toBe("off");
    expect(velexisState(false, [row({ status: "invalid_credentials" }), row({ status: "disabled" })])).toBe(
      "off",
    );
  });

  it("[PBE-085 AC1] is none without a Velexis row in the environment", () => {
    expect(velexisState(false, [])).toBe("none");
  });
});

describe("supplyIdsOf", () => {
  it("[PBE-085 AC2] answers the current supply ids of the rows, ordered and without repeats, and none of a row without a source", () => {
    expect(
      supplyIdsOf([
        row({ supplyId: SUPPLY_C }),
        row({ supplyId: SUPPLY_A }),
        row({ supplyId: null }),
        row({ supplyId: SUPPLY_C }),
      ]),
    ).toEqual([SUPPLY_A, SUPPLY_C]);
    expect(supplyIdsOf([])).toEqual([]);
    expect(supplyIdsOf([row({ supplyId: null })])).toEqual([]);
  });
});

describe("liveAccessOf", () => {
  it("[PBE-085 step 3] is requested while the live Velexis connection waits, and granted once it has another status", () => {
    expect(liveAccessOf(facts({ liveVelexisStatus: "pending_verification" }), true)).toBe("requested");
    expect(liveAccessOf(facts({ liveVelexisStatus: "active" }), true)).toBe("granted");
    expect(liveAccessOf(facts({ liveVelexisStatus: "disabled" }), true)).toBe("granted");
    // The request is answered whatever the rules of a new request say now.
    expect(
      liveAccessOf(
        facts({ liveVelexisStatus: "pending_verification", planLimits: null, tenantStatus: "suspended" }),
        false,
      ),
    ).toBe("requested");
    expect(liveAccessOf(facts({ liveVelexisStatus: "active", liveOwnConnection: true }), false)).toBe(
      "granted",
    );
  });

  it("[PBE-085 step 3] is requestable without a live connection when the switch is on, the plan has live mode and the OTA is active", () => {
    expect(liveAccessOf(facts(), true)).toBe("requestable");
  });

  it("[PBE-085 step 3] is unavailable when one rule of requestLiveAmadeus refuses a request", () => {
    expect(liveAccessOf(facts(), false)).toBe("unavailable");
    expect(liveAccessOf(facts({ planLimits: { ...LIVE_PLAN, liveMode: false } }), true)).toBe("unavailable");
    expect(liveAccessOf(facts({ planLimits: { ...LIVE_PLAN, liveMode: "true" } }), true)).toBe("unavailable");
    expect(liveAccessOf(facts({ planLimits: null }), true)).toBe("unavailable");
    expect(liveAccessOf(facts({ tenantStatus: "suspended" }), true)).toBe("unavailable");
    expect(liveAccessOf(facts({ tenantStatus: "provisioning" }), true)).toBe("unavailable");
    expect(liveAccessOf(facts({ liveOwnConnection: true }), true)).toBe("unavailable");
  });
});

describe("ownAccountsOf", () => {
  it("[PBE-085 AC3] is empty while FEATURE_OWN_AMADEUS is off, whatever the other switches say", () => {
    expect(ownAccountsOf(REGISTRY, switches())).toEqual([]);
    expect(
      ownAccountsOf(
        REGISTRY,
        switches("stripe_billing", "own_stripe", "settlements", "custom_domains", "live_switch"),
      ),
    ).toEqual([]);
  });

  it("[PBE-085 AC3] holds the Amadeus entry of the registry while FEATURE_OWN_AMADEUS is on, and never a PKFare entry", () => {
    expect(ownAccountsOf(REGISTRY, switches("own_amadeus"))).toEqual([
      { supplierId: "amadeus", name: "Amadeus" },
    ]);
    // The name is the registry's, not a constant of the code.
    expect(ownAccountsOf([{ id: "amadeus", name: "Amadeus Enterprise" }], switches("own_amadeus"))).toEqual([
      { supplierId: "amadeus", name: "Amadeus Enterprise" },
    ]);
    // A supplier without an own-account switch never gets an entry, an id like an Object key included.
    expect(
      ownAccountsOf(
        [...REGISTRY, { id: "constructor", name: "Other" }, { id: "tostring", name: "Other" }],
        () => true,
      ),
    ).toEqual([{ supplierId: "amadeus", name: "Amadeus" }]);
    expect([...OWN_ACCOUNT_SWITCHES]).toEqual([["amadeus", "own_amadeus"]]);
  });
});

describe("toSuppliersPage", () => {
  it("[PBE-085 AC1] answers test, then live, each from its own rows, with the live access and the switches given", () => {
    const page = toSuppliersPage(
      facts({
        selling: { test: true, live: false },
        velexisRows: [
          row({ environment: "live", status: "pending_verification", supplyId: SUPPLY_B }),
          row({ environment: "test", supplyId: SUPPLY_A }),
          row({ environment: "test", status: "disabled", supplyId: SUPPLY_C }),
        ],
        liveVelexisStatus: "pending_verification",
      }),
      switches("live_switch"),
    );

    expect(page).toEqual({
      velexis: {
        environments: [
          { environment: "test", state: "selling", supplyIds: [SUPPLY_A, SUPPLY_C] },
          { environment: "live", state: "pending", supplyIds: [SUPPLY_B] },
        ],
        liveAccess: "requested",
      },
      ownAccounts: [],
    });
  });

  it("[PBE-085 AC1] reads the live switch for the live access", () => {
    const velexisOnly = facts({ selling: { test: true, live: false } });

    expect(toSuppliersPage(velexisOnly, switches("live_switch")).velexis.liveAccess).toBe("requestable");
    expect(toSuppliersPage(velexisOnly, switches("own_amadeus")).velexis.liveAccess).toBe("unavailable");
  });

  it("[PBE-085 AC1] names no supplier while FEATURE_OWN_AMADEUS is off, and only the descriptor names Amadeus while it is on", () => {
    const states: ReadonlyArray<Partial<SuppliersPageFacts>> = [
      { selling: { test: true, live: true }, velexisRows: [row(), row({ environment: "live" })] },
      { selling: { test: false, live: false }, velexisRows: [row({ status: "pending_verification" })] },
      { selling: { test: false, live: false }, velexisRows: [row({ status: "disabled" })] },
      { selling: { test: false, live: false }, velexisRows: [] },
    ];
    for (const state of states) {
      const off = JSON.stringify(toSuppliersPage(facts(state), switches("live_switch")));
      expect(off).not.toMatch(/amadeus|pkfare/i);

      const on = toSuppliersPage(facts(state), switches("live_switch", "own_amadeus"));
      expect(JSON.stringify(on.velexis)).not.toMatch(/amadeus|pkfare/i);
      expect(on.ownAccounts).toEqual([{ supplierId: "amadeus", name: "Amadeus" }]);
      expect(JSON.stringify(on)).not.toMatch(/pkfare/i);
    }
  });
});
