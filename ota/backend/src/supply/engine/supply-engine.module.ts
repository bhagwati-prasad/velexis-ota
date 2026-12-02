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
import { Module } from "@nestjs/common";
import { SupplyModule, SupplyWorkerModule } from "../supply.module";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS } from "./hooks";
import { SupplyEngine } from "./supply-engine";

/** The providers of both modules: the bound handlers (none) and the engine. */
const PROVIDERS = [{ provide: SUPPLY_HOOK_BINDINGS, useValue: NO_HOOK_BINDINGS }, SupplyEngine];

@Module({
  imports: [SupplyModule],
  providers: PROVIDERS,
  exports: [SupplyEngine],
})
export class SupplyEngineModule {}

/** The worker's engine module (see the file header); only worker modules import it. */
@Module({
  imports: [SupplyWorkerModule],
  providers: PROVIDERS,
  exports: [SupplyEngine],
})
export class SupplyEngineWorkerModule {}
