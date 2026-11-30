// The supply module (OBE-112; ADR-0030 item 16, OADR-0019 item 7): the providers of the ingestion engine. So far the
// supply registry (src/supply/registry/) and the adapters it holds, each registered once under its supplier
// (`SUPPLIER_ADAPTERS`): today the Amadeus adapter, which has its capability declaration only
// (src/supply/adapters/amadeus/amadeus.adapter.ts).
//
// It runs in the API: the registry reads the platform rows through the tenancy caches of `TenancyModule.forApi()`.
// No business module imports it yet. The engine (OBE-114) is its first user: `SupplyEngineModule`
// (src/supply/engine/supply-engine.module.ts) imports this module and provides the engine, so this module keeps
// exporting the registry alone. Until phases D and E of the multi-supplier plan move the business modules onto the
// engine, they keep calling `AmadeusClient` of `AmadeusModule`. Proposed
// (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it: the
// module on `TenancyModule.forApi()` only (no worker module yet) and the token `SUPPLIER_ADAPTERS`. 2026-11-29:
// accepted with the owner's go for wave 74 ("keep the proposals").
//
// 2026-11-29 (OBE-115): the Amadeus adapter has its search call, which calls Amadeus through `AmadeusClient`, its one
// constructor parameter; so this module imports `AmadeusModule` (src/supply/adapters/amadeus/amadeus.module.ts), which
// exports the client. That makes no import cycle: `AmadeusModule` imports only `TenancyModule.forApi()`. The engine
// joins the API's module graph through `ShoppingModule`, flights.search being its first user.
//
// 2026-11-29 (OBE-120): the Amadeus adapter has its price call, which calls Amadeus through `AmadeusClient`, its one
// constructor parameter; so this module imports `AmadeusModule` (src/supply/adapters/amadeus/amadeus.module.ts), which
// exports the client, as OBE-115 does for the search call (the integrator keeps one constructor and one import). That
// makes no import cycle: `AmadeusModule` imports only `TenancyModule.forApi()`. The engine joins the API's module graph
// through `ShoppingModule`, whose pricing goes through it.
import { Module, type FactoryProvider } from "@nestjs/common";
import { TenancyModule } from "../tenancy/tenancy.module";
import { AmadeusAdapter } from "./adapters/amadeus/amadeus.adapter";
import { AmadeusModule } from "./adapters/amadeus/amadeus.module";
import { SUPPLIER_ADAPTERS, SupplyRegistry, type RegisteredAdapter } from "./registry/supply-registry";

/** The registered adapters, one per supplier. */
export const supplierAdapters: FactoryProvider<readonly RegisteredAdapter[]> = {
  provide: SUPPLIER_ADAPTERS,
  inject: [AmadeusAdapter],
  useFactory: (amadeus: AmadeusAdapter): readonly RegisteredAdapter[] => Object.freeze([amadeus]),
};

@Module({
  imports: [TenancyModule.forApi(), AmadeusModule],
  providers: [AmadeusAdapter, supplierAdapters, SupplyRegistry],
  exports: [SupplyRegistry],
})
export class SupplyModule {}
