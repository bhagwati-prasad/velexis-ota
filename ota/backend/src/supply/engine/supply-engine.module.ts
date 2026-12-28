// The engine's module (OBE-114): the engine on top of the supply module's registry, with the handlers bound to its hook
// points. It binds none (`NO_HOOK_BINDINGS`, the block's step 6), so no request changes: handlers are code, and nothing
// from a tenant or from staff is stored or run. No business module imports it yet; OBE-115 is its first user.
// 2026-11-30: `ShoppingModule` imports it since OBE-115 (Search) and OBE-120 (Price), and `BookingsModule` since
// OBE-134 (Read order), whose worker module imports the worker twin below. 2026-12-02 (wave-78 records): so do
// `ConsoleModule` since OBE-135 (Find order), `CheckoutModule` since OBE-130 (the extras), `PaymentsModule` since
// OBE-131 (the card-fee quote) and `SupportModule` since OBE-197 (the support reads' fresh Read order); still with no
// handler bound.
//
// The engine has a module of its own, beside src/supply/supply.module.ts, so that the supply module keeps exporting the
// registry alone and its providers keep resolving without a logger (src/supply/registry/supply-registry.test.ts). The
// logger is nestjs-pino's `PinoLogger` of the global `LoggerModule`. Proposed (lead), made after the owner's go for
// wave 74 and named in the wave's report, where the owner may change it: the module `SupplyEngineModule` and its
// place. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). 2026-11-30 (wave-76 records): the
// supply module no longer exports the registry alone: since OBE-138 it exports the Amadeus tools class beside it
// (src/supply/supply.module.ts); the engine keeps its own module.
//
// 2026-11-29 (OBE-134): the booking sync, which runs in both processes, reads orders through the engine, so the engine
// module gets a worker twin as the supply module does: `SupplyEngineWorkerModule`, on `SupplyWorkerModule`, with the
// same providers and exporting the engine alone. `BookingsModule` imports `SupplyEngineModule` and
// `BookingsWorkerModule` imports `SupplyEngineWorkerModule` (src/bookings/bookings.module.ts). Proposed (lead), made
// after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the module
// `SupplyEngineWorkerModule` and its place in this file. 2026-11-30: accepted with the owner's go for wave 76 ("start
// the next development wave").
//
// 2026-12-02 (OBE-190): the first handler is bound, in the API's module alone. `SupplyEngineModule` binds the supplier
// selection (src/supply/rules/supplier-selection.ts) at the pre-action point of Search, and provides what it reads:
// PBE-088's `VelexisSupplyRulesReader` (no module provided it before) and the process's `PlatformCache`, through
// `TenancyModule.forApi()`, which it now imports beside the supply module (the module object the supply module
// imports too, so no second pool); the logger is the global `PinoLogger`, the clock the global `Clock`. The worker
// twin keeps `NO_HOOK_BINDINGS`: Search runs in the API only (shopping/searches.service.ts), and the worker reads
// orders, whose hooks the selection never joins. So the providers the twins shared split: both provide the engine, and
// each its own bindings. The supply module's providers and exports stay as they were. Proposed (lead), made after the
// owner's go for wave 79 and named in the wave's report, where the owner may change it: the bindings as a factory of
// the handler's `binding` (`apiHookBindings`), the reader and the handler provided here (unexported), and the import of
// `TenancyModule.forApi()` here rather than in the supply module. 2026-12-02: accepted with the owner's go for wave 80.
//
// 2026-12-02 (OBE-191): the API's module binds the carrier rules (src/supply/rules/carrier-rules.ts) after the
// supplier selection, at the post-action points of Search and of Price, in plan §4.3's fixed order, and provides the
// handler beside the selection, with what it reads (the same reader, cache and clock). The worker twin still keeps
// `NO_HOOK_BINDINGS`: Search and Price run in the API only. Proposed (lead), made after the owner's go for wave 80 and
// named in the wave's report, where the owner may change it: the handler provided here (unexported) and its bindings
// spread after the selection's in `apiHookBindings`. 2026-12-03: accepted with the owner's go for wave 81.
//
// 2026-12-08 (OBE-193): the API's module provides the engine's settings resolver (src/supply/rules/search-settings.ts),
// the engine's optional fourth constructor parameter (`SEARCH_SETTINGS_RESOLVER`): the deadlines, the shares, the
// preferred source and the minimum saving that Velexis's rules set. It is no hook binding: `apiHookBindings` and its
// order stay as they were. The worker twin provides none, so its engine keeps the defaults in code (each source's
// declared deadline, `DEFAULT_MERGE_SETTINGS`): Search runs in the API only. Proposed (lead), made after the owner's go
// for wave 81 and named in the wave's report, where the owner may change it: the resolver provided here (unexported)
// and bound to the token with `useExisting`.
// 2026-12-08: accepted with the owner's go for wave 82.
//
// 2026-12-19 (OBE-192): the API's module binds the price rules (src/supply/rules/price-rules.ts) after the carrier
// rules, at the post-action points of Search and of Price, third of plan §4.3's fixed order, and provides the handler
// beside the others, with what it reads (the same reader, cache and clock). The worker twin still keeps
// `NO_HOOK_BINDINGS`: Search, Price and the upsell run in the API only. Proposed (lead), made after the owner's go for
// wave 90 and named in the wave's report, where the owner may change it: the handler provided here (unexported) and its
// bindings spread after the carrier rules' in `apiHookBindings`.
// 2026-12-21: accepted with the owner's go for wave 91.
import { Module, type ExistingProvider, type FactoryProvider } from "@nestjs/common";
import { TenancyModule } from "../../tenancy/tenancy.module";
import { CarrierRules } from "../rules/carrier-rules";
import { PriceRules } from "../rules/price-rules";
import { SearchSettingsRules } from "../rules/search-settings";
import { SupplierSelection } from "../rules/supplier-selection";
import { VelexisSupplyRulesReader } from "../rules/velexis-rules.reader";
import { SupplyModule, SupplyWorkerModule } from "../supply.module";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS, type HookBinding } from "./hooks";
import { SEARCH_SETTINGS_RESOLVER, SupplyEngine } from "./supply-engine";

/**
 * The API's bound handlers, in the fixed order of plan §4.3: the supplier selection at the pre-action point of Search
 * (OBE-190), then the carrier rules at the post-action points of Search and of Price (OBE-191), then the price rules at
 * the same two points (OBE-192).
 */
export const apiHookBindings: FactoryProvider<readonly HookBinding[]> = {
  provide: SUPPLY_HOOK_BINDINGS,
  inject: [SupplierSelection, CarrierRules, PriceRules],
  useFactory: (
    selection: SupplierSelection,
    carriers: CarrierRules,
    prices: PriceRules,
  ): readonly HookBinding[] => Object.freeze([selection.binding, ...carriers.bindings, ...prices.bindings]),
};

/** The API's settings resolver (OBE-193), the engine's optional fourth constructor parameter. */
export const apiSearchSettings: ExistingProvider<SearchSettingsRules> = {
  provide: SEARCH_SETTINGS_RESOLVER,
  useExisting: SearchSettingsRules,
};

@Module({
  imports: [SupplyModule, TenancyModule.forApi()],
  providers: [
    VelexisSupplyRulesReader,
    SupplierSelection,
    CarrierRules,
    PriceRules,
    apiHookBindings,
    SearchSettingsRules,
    apiSearchSettings,
    SupplyEngine,
  ],
  exports: [SupplyEngine],
})
export class SupplyEngineModule {}

/** The worker's engine module (see the file header): no handler bound. Only worker modules import it. */
@Module({
  imports: [SupplyWorkerModule],
  providers: [{ provide: SUPPLY_HOOK_BINDINGS, useValue: NO_HOOK_BINDINGS }, SupplyEngine],
  exports: [SupplyEngine],
})
export class SupplyEngineWorkerModule {}
