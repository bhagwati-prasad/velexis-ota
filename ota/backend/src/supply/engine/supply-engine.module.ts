// The engine's module (OBE-114): the engine on top of the supply module's registry, with the handlers bound to its hook
// points. It binds none (`NO_HOOK_BINDINGS`, the block's step 6), so no request changes: handlers are code, and nothing
// from a tenant or from staff is stored or run. No business module imports it yet; OBE-115 is its first user.
//
// The engine has a module of its own, beside src/supply/supply.module.ts, so that the supply module keeps exporting the
// registry alone and its providers keep resolving without a logger (src/supply/registry/supply-registry.test.ts). The
// logger is nestjs-pino's `PinoLogger` of the global `LoggerModule`. Proposed (lead), made after the owner's go for
// wave 74 and named in the wave's report, where the owner may change it: the module `SupplyEngineModule` and its
// place.
import { Module } from "@nestjs/common";
import { SupplyModule } from "../supply.module";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS } from "./hooks";
import { SupplyEngine } from "./supply-engine";

@Module({
  imports: [SupplyModule],
  providers: [{ provide: SUPPLY_HOOK_BINDINGS, useValue: NO_HOOK_BINDINGS }, SupplyEngine],
  exports: [SupplyEngine],
})
export class SupplyEngineModule {}
