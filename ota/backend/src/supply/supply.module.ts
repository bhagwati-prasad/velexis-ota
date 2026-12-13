// The supply module (OBE-112; ADR-0030 item 16, OADR-0019 item 7): the providers of the ingestion engine. So far the
// supply registry (src/supply/registry/) and the adapters it holds, each registered once under its supplier
// (`SUPPLIER_ADAPTERS`): today the Amadeus adapter, which has its capability declaration only
// (src/supply/adapters/amadeus/amadeus.adapter.ts).
//
// It runs in the API: the registry reads the platform rows through the tenancy caches of `TenancyModule.forApi()`.
// No business module imports it yet (2026-11-30: none imports it directly; since OBE-115 it is in the API's module
// graph through `SupplyEngineModule`, and since OBE-134 its worker twin `SupplyWorkerModule` is in the worker's through
// `SupplyEngineWorkerModule`, the dated notes below). The engine (OBE-114) is its first user: `SupplyEngineModule`
// (src/supply/engine/supply-engine.module.ts) imports this module and provides the engine, so this module keeps
// exporting the registry alone. Until phases D and E of the multi-supplier plan move the business modules onto the
// engine, they keep calling `AmadeusClient` of `AmadeusModule`. Proposed (lead), made after the owner's go for wave 73
// and named in the wave's report, where the owner may change it: the module on `TenancyModule.forApi()` only (no worker
// module yet) and the token `SUPPLIER_ADAPTERS`. 2026-11-29: accepted with the owner's go for wave 74 ("keep the
// proposals").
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
//
// 2026-11-29 (OBE-134): the Amadeus adapter has its Read order call, which calls Amadeus through `AmadeusClient`, its
// one constructor parameter (as OBE-115 gives it for the search call); so this module imports `AmadeusModule`
// (src/supply/adapters/amadeus/amadeus.module.ts), which exports the client. And the booking sync runs in both
// processes (bookings/bookings.module.ts): so, as `AmadeusModule` has `AmadeusWorkerModule`, this module gets a worker
// twin, `SupplyWorkerModule`, on `TenancyModule.forWorker()` and `AmadeusWorkerModule`, with the same providers and
// exporting the registry alone; `SupplyEngineWorkerModule` (src/supply/engine/supply-engine.module.ts) builds on it.
// That makes no import cycle: `AmadeusModule` and `AmadeusWorkerModule` import only the tenancy module of their
// process. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may
// change it: the module `SupplyWorkerModule` and its place in this file. 2026-11-30: accepted with the owner's go for
// wave 76 ("start the next development wave").
//
// 2026-11-30 (OBE-146): the registry takes its sources from the supply source resolver
// (src/supply/registry/supply-source-resolver.ts), which reads the platform's supply registry through the process's
// `PlatformCache`; so it is a provider of both modules, beside the registry, and neither module exports it (the
// registry stays their one export). That makes no import cycle: the resolver imports tenancy only. Proposed (lead),
// made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the resolver
// unexported. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
//
// 2026-11-30 (OBE-138): both modules also provide the Amadeus tools class (src/supply/tools/amadeus-tool-calls.ts), the
// only door from business code to the Amadeus client for the Amadeus-only tools, and export it beside the registry: the
// global `ConsoleModule` imports this module and re-exports the class, so the console's tool services and the gate of
// the 15 tool operations reach it (`StaffAuthService` through the gate's `AmadeusTools`); `JobsModule` imports the
// worker twin for the queue poller. The class takes the client and the connection resolver of its process. In the API
// both come from `AmadeusModule`. In the worker `AmadeusWorkerModule` exports the client alone, so `SupplyWorkerModule`
// also imports `AmadeusToolsResolverWorkerModule` below, which provides one more resolver on the worker's tenancy
// module (stateless: it reads through the worker's `PlatformCache`, as the client's own resolver does); the two modules
// keep the same providers. That makes no import cycle: the tools class imports the adapter's folder and tenancy only.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the worker's resolver module and its name (the note of 2026-11-30 left it open; the adapter's folder, whose worker
// module could export its resolver instead, is not in OBE-138's files). 2026-11-30: accepted with the owner's go for
// wave 77 ("and then start wave 77").
//
// At the merge of OBE-138 (2026-11-30): with both notes above, the modules export the registry and the Amadeus tools
// class; the supply source resolver stays a provider of both, unexported.
//
// 2026-11-30 (wave-76 records): so the first paragraph's "no business module imports it yet" and "keeps exporting the
// registry alone" no longer hold. `ConsoleModule` (global) imports this module directly and, as Nest re-exports an
// imported module and not one of its providers, re-exports the whole module (console.module.ts), not the class alone
// as the OBE-138 note above says: the registry is injectable in the whole API graph, though nothing injects it outside
// the engine. `JobsModule` imports `SupplyWorkerModule` directly (jobs/jobs.module.ts).
//
// 2026-12-01 (OBE-149): the Amadeus tools class also takes the process's `PlatformCache`: its own-account guard reads
// the tenant's Amadeus row and source with `PlatformCache.supplyOf` (OBE-146), no longer through the resolver. Both
// modules' tenancy imports provide the cache, so their providers are unchanged. And `StaffAuthService` (IdentityModule)
// now injects the registry through `ConsoleModule`'s re-export, so "nothing injects it outside the engine" above no
// longer holds (console.module.ts).
//
// 2026-12-02 (OBE-190): this module's providers and exports stay as they are. PBE-088's `VelexisSupplyRulesReader` and
// the supplier selection that reads it are provided by `SupplyEngineModule` (src/supply/engine/supply-engine.module.ts),
// which imports `TenancyModule.forApi()` for their `PlatformCache`; the worker twin of this module provides neither.
//
// 2026-12-10 (OBE-141, its step 2; multi-supplier plan §4.2, "Proof", and the exit of P3): the business modules reach a
// supplier through this file, never through the adapters' modules. `BookingsModule`, `CheckoutModule`,
// `ConsoleModule`, `PaymentsModule` and `ShoppingModule` import `SupplyModule` (the console already did), and
// `BookingsWorkerModule` and `JobsModule` `SupplyWorkerModule` (the jobs module already did), in place of
// `AmadeusModule` and `AmadeusWorkerModule`, which only this module imports now. Neither module's providers or exports
// change: the Amadeus client stays one per process, inside the supply module's graph. The command line reaches the
// adapter's `amadeus:ping` (supply/adapters/amadeus/amadeus-ping.command.ts) through this file too:
// `amadeusPingCommand` below loads it when it runs, as cli.ts loaded it before, so cli.ts imports nothing from
// src/supply/adapters/. Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the
// owner may change it: the loader `amadeusPingCommand` in this file.
// 2026-12-13: accepted with the owner's go for wave 85.
import { Module, type FactoryProvider } from "@nestjs/common";
import { TenancyModule } from "../tenancy/tenancy.module";
import { AmadeusAdapter } from "./adapters/amadeus/amadeus.adapter";
import { AmadeusModule, AmadeusWorkerModule } from "./adapters/amadeus/amadeus.module";
import { ConnectionResolver } from "./adapters/amadeus/connection-resolver";
import { SUPPLIER_ADAPTERS, SupplyRegistry, type RegisteredAdapter } from "./registry/supply-registry";
import { SupplySourceResolver } from "./registry/supply-source-resolver";
import { AmadeusToolCalls } from "./tools/amadeus-tool-calls";
import type * as AmadeusPingCommand from "./adapters/amadeus/amadeus-ping.command";

/** The registered adapters, one per supplier. */
export const supplierAdapters: FactoryProvider<readonly RegisteredAdapter[]> = {
  provide: SUPPLIER_ADAPTERS,
  inject: [AmadeusAdapter],
  useFactory: (amadeus: AmadeusAdapter): readonly RegisteredAdapter[] => Object.freeze([amadeus]),
};

/**
 * The providers of both modules: the adapters, the supply source resolver, the registry and the Amadeus tools class
 * (OBE-138), on the process's tenancy module and client.
 */
const PROVIDERS = [AmadeusAdapter, supplierAdapters, SupplySourceResolver, SupplyRegistry, AmadeusToolCalls];

/** What both modules export: the registry and the Amadeus tools class (OBE-138). */
const EXPORTS = [SupplyRegistry, AmadeusToolCalls];

@Module({
  imports: [TenancyModule.forApi(), AmadeusModule],
  providers: PROVIDERS,
  exports: EXPORTS,
})
export class SupplyModule {}

/**
 * The connection resolver of the worker's Amadeus tools class (OBE-138; see the file header): `AmadeusWorkerModule`
 * exports the client alone. Only `SupplyWorkerModule` imports it.
 */
@Module({
  imports: [TenancyModule.forWorker()],
  providers: [ConnectionResolver],
  exports: [ConnectionResolver],
})
export class AmadeusToolsResolverWorkerModule {}

/** The worker's supply module (see the file header); only worker modules import it. */
@Module({
  imports: [TenancyModule.forWorker(), AmadeusWorkerModule, AmadeusToolsResolverWorkerModule],
  providers: PROVIDERS,
  exports: EXPORTS,
})
export class SupplyWorkerModule {}

/**
 * The support check of an OTA's Amadeus connection (`amadeus:ping` of dist/cli.js; OBE-025), loaded when it runs: the
 * command line's way to the adapter's command (OBE-141; see the file header).
 */
export function amadeusPingCommand(): Promise<typeof AmadeusPingCommand> {
  return import("./adapters/amadeus/amadeus-ping.command.js");
}
