// The engine's module and boundary (OBE-114, steps 5 and 6; X-060): the module binds no handler, so no request
// changes, and no file of src/supply/engine/ imports a business module. In particular none reaches `StaffAlerts`
// (src/bookings/staff-alerts.ts) or the notifications: a failing hook reaches Velexis staff through the log alone
// (the lead's ruling S12).
//
// 2026-12-02 (OBE-190; ruling T): the API's module binds the supplier selection at the pre-action point of Search, and
// its worker twin keeps binding none. So the twins' providers are no longer equal, the API's module imports
// `TenancyModule.forApi()` beside the supply module, and "binds no handler" now holds for the worker twin; each test
// that changed says so, and the worker twin is still proven to bind no handler.
//
// 2026-12-02 (OBE-191; ruling T): the API's module also binds the carrier rules, after the supplier selection, at the
// post-action points of Search and of Price (the engine's hook policy, plan §4.3: carrier rules on Search and Price
// only), and provides the handler. So the API's module's providers gain it, its bindings gain the handler's two, and a
// search with no rule reads the tenant's rules at each bound point that runs (pre-action, then the one source's
// post-action) instead of once; each changed test says so. The worker twin still binds no handler.
//
// 2026-12-08 (OBE-193; ruling T): the API's module also provides the engine's settings resolver
// (src/supply/rules/search-settings.ts) and binds it to the engine's optional token `SEARCH_SETTINGS_RESOLVER`; it is
// no hook binding, so the bindings and their order (the test "[OBE-190] [OBE-191 AC3]") stay as they were. So the API's
// module's providers gain the resolver and its token, and a search with no rule reads the tenant's rules once more,
// before the fan-out (the block's note of 2026-12-03 allows at most one more read per search); each changed test says
// so. The worker twin provides no resolver and keeps the defaults.
//
// 2026-12-09 (OBE-144): the engine's folder gains ticketing-policy.ts, the ticketing policy by capability, so the list
// of the engine's files gains it; it imports the interface's types only, and the boundary test holds for it too.
//
// 2026-12-19 (OBE-192; ruling T): the API's module also binds the price rules, after the carrier rules, at the
// post-action points of Search and of Price (the engine's hook policy, plan §4.3: price rules on Search and Price
// only), and provides the handler. So the API's module's providers gain it, its bindings gain the handler's two, and a
// search or a price with no rule reads the tenant's rules once more, at each post-action point that runs (the price
// rules read them as the carrier rules do); each changed test says so, every other assertion kept. The worker twin
// still binds no handler.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Module, type Provider } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { PinoLogger } from "nestjs-pino";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../../test/supply/fake-adapter";
import { Clock } from "../../common/clock";
import { APP_DIR } from "../../config";
import { PlatformCache } from "../../tenancy/platform-cache";
import { TenancyModule } from "../../tenancy/tenancy.module";
import { SUPPLY_ACTIONS, type SearchQuery } from "../interface";
import { SupplyRegistry, type SupplySource } from "../registry/supply-registry";
import { CARRIER_RULES, CarrierRules } from "../rules/carrier-rules";
import { PRICE_RULES, PriceRules } from "../rules/price-rules";
import { SearchSettingsRules } from "../rules/search-settings";
import { SUPPLIER_SELECTION, SupplierSelection } from "../rules/supplier-selection";
import { VelexisSupplyRulesReader } from "../rules/velexis-rules.reader";
import { SupplyModule, SupplyWorkerModule } from "../supply.module";
import { AmadeusToolCalls } from "../tools/amadeus-tool-calls";
import { HOOKS } from "./actions";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS, type HookBinding } from "./hooks";
import { SupplyEngine } from "./supply-engine";
import {
  apiHookBindings,
  apiSearchSettings,
  SupplyEngineModule,
  SupplyEngineWorkerModule,
} from "./supply-engine.module";

const ENGINE_DIR = join(APP_DIR, "src", "supply", "engine");

/** The modules of src/ that the engine never imports: X-060's business modules and the notifications. */
const FORBIDDEN = ["shopping", "checkout", "bookings", "payments", "console", "pricing", "notifications"];

const QUERY = {
  request: { mode: "simple", originLocationCode: "LHR", destinationLocationCode: "JFK" },
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
} as unknown as SearchQuery;

function source(supplier: string): SupplySource {
  return Object.freeze({
    supplier,
    supplyId: null,
    tenantId: "ten_fake",
    environment: "test",
    connectionId: "sc_x",
  });
}

/**
 * An engine module's own providers (SupplyEngineModule's unless `module` says otherwise), with a fake registry over
 * `adapters`, a stub logger and a stub platform cache that holds no rule (2026-12-02, OBE-190: the API's module
 * provides the supplier selection, which reads the rules through the cache; the clock is the global one's class).
 */
async function contextOfEngineProviders(adapters: FakeAdapter[], module: object = SupplyEngineModule) {
  const providers = Reflect.getMetadata("providers", module) as Provider[];
  // Plain objects: Nest looks for lifecycle hooks on every provider.
  const registry = {
    sources: vi.fn(() =>
      Promise.resolve({ sources: adapters.map(({ supplier }) => source(supplier)), notOn: [] }),
    ),
    adapter: (supplier: string) => adapters.find((adapter) => adapter.supplier === supplier),
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const platform = {
    velexisSupplyRules: vi.fn(() => Promise.resolve([])),
    supplySourceOfId: vi.fn(() => Promise.resolve(null)),
    supplySource: vi.fn(() => Promise.resolve(null)),
  };
  @Module({
    providers: [
      ...providers,
      { provide: SupplyRegistry, useValue: registry },
      { provide: PinoLogger, useValue: logger },
      { provide: PlatformCache, useValue: platform },
      Clock,
    ],
  })
  class EngineProvidersModule {}
  const app = await NestFactory.createApplicationContext(EngineProvidersModule, { logger: false });
  return { app, logger, platform };
}

describe("SupplyEngineModule", () => {
  it("imports the supply module for its registry, provides the engine and exports it alone", () => {
    // Ruling T: the API's module also imports the API's tenancy module, for the platform cache the supplier selection
    // and the rules reader read (OBE-190's note of 2026-12-02).
    expect(Reflect.getMetadata("imports", SupplyEngineModule)).toEqual([
      SupplyModule,
      TenancyModule.forApi(),
    ]);
    expect(Reflect.getMetadata("exports", SupplyEngineModule)).toEqual([SupplyEngine]);
    // Ruling T: SupplyModule's exports gain the Amadeus tools class by design (OBE-138's note of 2026-11-30).
    expect(Reflect.getMetadata("exports", SupplyModule)).toEqual([SupplyRegistry, AmadeusToolCalls]);
  });

  it("[OBE-134] has a worker twin on the worker's supply module, with the engine and no handler, exporting the engine", () => {
    expect(Reflect.getMetadata("imports", SupplyEngineWorkerModule)).toEqual([SupplyWorkerModule]);
    // Ruling T: the twins' providers were equal until OBE-190, whose note of 2026-12-02 splits them. Both provide the
    // engine; the worker's binds NO_HOOK_BINDINGS, the API's the supplier selection with what it reads.
    expect(Reflect.getMetadata("providers", SupplyEngineWorkerModule)).toEqual([
      { provide: SUPPLY_HOOK_BINDINGS, useValue: NO_HOOK_BINDINGS },
      SupplyEngine,
    ]);
    // Ruling T (OBE-191's note of 2026-12-02): the API's module provides the carrier rules beside the selection.
    // Ruling T (OBE-193, 2026-12-08): and the settings resolver with its token, before the engine; no binding is added,
    // so the binding pin "[OBE-190] [OBE-191 AC3]" stays as the block's note of 2026-12-03 asks.
    // Ruling T (OBE-192, 2026-12-19): and the price rules after the carrier rules.
    expect(Reflect.getMetadata("providers", SupplyEngineModule)).toEqual([
      VelexisSupplyRulesReader,
      SupplierSelection,
      CarrierRules,
      PriceRules,
      apiHookBindings,
      SearchSettingsRules,
      apiSearchSettings,
      SupplyEngine,
    ]);
    expect(Reflect.getMetadata("exports", SupplyEngineWorkerModule)).toEqual([SupplyEngine]);
    // Ruling T: SupplyWorkerModule's exports gain the Amadeus tools class by design (OBE-138's note of 2026-11-30).
    expect(Reflect.getMetadata("exports", SupplyWorkerModule)).toEqual([SupplyRegistry, AmadeusToolCalls]);
  });

  // Ruling T: until OBE-190 this held for both twins; since its note of 2026-12-02 it holds for the worker twin.
  it("the worker twin binds no handler: no hook point of any action has one (step 6)", async () => {
    const { app } = await contextOfEngineProviders([], SupplyEngineWorkerModule);
    try {
      expect(app.get(SUPPLY_HOOK_BINDINGS)).toBe(NO_HOOK_BINDINGS);
      expect(NO_HOOK_BINDINGS).toEqual([]);
      expect(Object.isFrozen(NO_HOOK_BINDINGS)).toBe(true);
      const engine = app.get(SupplyEngine);
      for (const action of SUPPLY_ACTIONS) {
        for (const hook of HOOKS) {
          expect(engine.handlersAt(action, hook), `${action} ${hook}`).toEqual([]);
        }
      }
    } finally {
      await app.close();
    }
  });

  // Ruling T (OBE-191's note of 2026-12-02): until OBE-191 the API's module bound the supplier selection alone; it now
  // binds the carrier rules after it, at the post-action points of Search and of Price, and still nothing else.
  // Ruling T (OBE-192, 2026-12-19): and the price rules after the carrier rules, at the same two points, third of plan
  // §4.3's fixed order.
  it("[OBE-190] [OBE-191 AC3] [OBE-192 AC4] the API's module binds the supplier selection at Search's pre-action, then the carrier rules and the price rules at the post-action points of Search and Price, and nothing else", async () => {
    const { app } = await contextOfEngineProviders([]);
    try {
      const bindings = app.get<readonly HookBinding[]>(SUPPLY_HOOK_BINDINGS);
      expect(bindings).toEqual([
        app.get(SupplierSelection).binding,
        ...app.get(CarrierRules).bindings,
        ...app.get(PriceRules).bindings,
      ]);
      expect(Object.isFrozen(bindings)).toBe(true);
      const engine = app.get(SupplyEngine);
      const expected: Readonly<Record<string, readonly string[]>> = {
        "search pre-action": [SUPPLIER_SELECTION],
        "search post-action": [CARRIER_RULES, PRICE_RULES],
        "price post-action": [CARRIER_RULES, PRICE_RULES],
      };
      for (const action of SUPPLY_ACTIONS) {
        for (const hook of HOOKS) {
          const names = engine.handlersAt(action, hook).map(({ name }) => name);
          expect(names, `${action} ${hook}`).toEqual(expected[`${action} ${hook}`] ?? []);
        }
      }
    } finally {
      await app.close();
    }
  });

  // Ruling T (OBE-191's note of 2026-12-02): with the carrier rules bound at Search's post-action, the rules are read
  // once per bound point that runs: at pre-action, then for the one source's answer. The price leg is OBE-191's.
  // Ruling T (OBE-193, 2026-12-08; the block's note of 2026-12-03 allows at most one more cached rules read per
  // search): and once by the settings resolver, after the pre-action point and before the fan-out; with no rule it
  // answers the defaults and reads no owner.
  // Ruling T (OBE-192, 2026-12-19): and once more at each post-action point that runs, by the price rules after the
  // carrier rules: four reads for the search of one source, two for a price.
  it("[OBE-190] [OBE-191 AC1] [OBE-192 AC5] with no rule, the API's engine changes no request and no answer, and reads the tenant's rules once per bound handler", async () => {
    const a = new FakeAdapter({ supplier: "fake-a" });
    const { app, logger, platform } = await contextOfEngineProviders([a]);
    try {
      const offers = [fakeOffer(), fakeOffer()];
      a.scriptSearch({ outcome: "ok", offers });
      const engine = app.get(SupplyEngine);
      const searched = await engine.search(fakeCallContext(), QUERY);
      expect(searched.kind === "searched" && searched.offers.map(({ offer }) => offer)).toEqual(offers);
      expect(searched.kind === "searched" && searched.offers[0]?.offer).toBe(offers[0]);
      expect(searched.kind === "searched" && searched.sources[0]).toMatchObject({
        outcome: "ok",
        dropped: 0,
      });
      expect(a.callsOf("search.prepare")[0]?.query).toBe(QUERY);
      expect(platform.velexisSupplyRules.mock.calls).toEqual([
        ["ten_fake", "test"],
        ["ten_fake", "test"],
        ["ten_fake", "test"],
        ["ten_fake", "test"],
      ]);
      platform.velexisSupplyRules.mockClear();
      // Price: the adapter's answer comes back as it came, after one read of the rules by each handler of the
      // post-action point (ruling T, OBE-192: the carrier rules', then the price rules').
      const sent = vi.spyOn(a.price, "send");
      const offer = fakeOffer();
      const query = {
        offers: [
          {
            id: "off_1",
            supplierOfferRef: offer.supplierOfferRef,
            payload: a.payloadOf(offer),
            travelerIds: ["1"],
            currency: "EUR",
          },
        ],
        body: {},
        include: [],
        forceClass: false,
      } as never;
      const priced = await engine.price(
        fakeCallContext({ operation: "flights.price" }),
        { supplier: "fake-a" },
        query,
      );
      expect(priced).toBe(await sent.mock.results[0]?.value);
      expect(priced.outcome).toBe("priced");
      expect(platform.velexisSupplyRules.mock.calls).toEqual([
        ["ten_fake", "test"],
        ["ten_fake", "test"],
      ]);
      // No rule to apply: no owner is read.
      expect(platform.supplySourceOfId).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  // Ruling T: until OBE-190 the API's module bound no handler either; since its note of 2026-12-02 this test runs on
  // the worker twin, which binds none.
  it("with no handler bound, changes no request and no answer: the adapters' answers come back as they came", async () => {
    const a = new FakeAdapter({ supplier: "fake-a" });
    const b = new FakeAdapter({ supplier: "fake-b" });
    const { app, logger } = await contextOfEngineProviders([a, b], SupplyEngineWorkerModule);
    try {
      const engine = app.get(SupplyEngine);
      const offers = [fakeOffer(), fakeOffer()];
      a.scriptSearch({ outcome: "ok", offers });
      const searched = await engine.search(fakeCallContext(), QUERY);
      expect(searched.kind === "searched" && searched.offers.map(({ offer }) => offer)).toEqual(offers);
      expect(searched.kind === "searched" && searched.offers[0]?.offer).toBe(offers[0]);
      expect(a.callsOf("search.prepare")[0]?.query).toBe(QUERY);

      const sent = vi.spyOn(b.price, "send");
      const query = {
        offers: [
          { id: "off_1", supplierOfferRef: "r", payload: b.payloadOf(fakeOffer()), travelerIds: ["1"] },
        ],
        body: {},
        include: [],
        forceClass: false,
      } as never;
      const priced = await engine.price(fakeCallContext(), { supplier: "fake-b" }, query);
      expect(priced).toBe(await sent.mock.results[0]?.value);
      expect(sent).toHaveBeenCalledWith(expect.anything(), query);

      const stepped = vi.spyOn(b.steps, "requestTicketing");
      const asked = { bookingId: "bkg_1" };
      const ticketed = await engine.run("requestTicketing", fakeCallContext(), { supplier: "fake-b" }, asked);
      expect(ticketed).toBe(await stepped.mock.results[0]?.value);
      expect(stepped).toHaveBeenCalledWith(expect.anything(), asked);
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("the engine's imports (X-060)", () => {
  /** Every file of src/supply/engine/ that ships, with the files of src/ it imports, statically or lazily. */
  function engineImports(): Array<{ file: string; imports: string[] }> {
    return readdirSync(ENGINE_DIR)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .map((name) => {
        const file = join(ENGINE_DIR, name);
        const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
        const imports = importedFiles
          .map(({ fileName }) => fileName)
          .filter((specifier) => specifier.startsWith("."))
          .map((specifier) => relative(join(APP_DIR, "src"), resolve(ENGINE_DIR, specifier)));
        return { file: name, imports };
      });
  }

  it("reads the engine's files and their imports", () => {
    const files = engineImports();
    expect(files.map(({ file }) => file).sort()).toEqual([
      "actions.ts",
      "checks.ts",
      "hooks.ts",
      "index.ts",
      "merge.ts",
      "routing.ts",
      "supply-engine.module.ts",
      "supply-engine.ts",
      // OBE-144: the ticketing policy by capability, a pure rule that imports the interface's types only.
      "ticketing-policy.ts",
    ]);
    expect(files.find(({ file }) => file === "supply-engine.ts")?.imports).toContain(
      "supply/registry/supply-registry",
    );
  });

  it("no file imports a business module, the notifications or StaffAlerts", () => {
    const reached = engineImports().flatMap(({ file, imports }) =>
      imports
        .filter((target) => FORBIDDEN.some((module) => target === module || target.startsWith(`${module}/`)))
        .map((target) => `${file} -> ${target}`),
    );
    expect(reached).toEqual([]);
  });
});
