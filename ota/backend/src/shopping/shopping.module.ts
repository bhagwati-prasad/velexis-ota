// The shopping context (ota/docs/architecture.md §2.1, ota/docs/flows/search-and-price.md; OBE-021): flight searches
// and their results, priced with the markup and fee engine (PricingModule) from Flight Offers Search answers
// (AmadeusModule), stored in the tenant's `flight_searches` and `flight_offers` through the tenancy module's `TenantTx`;
// one offer and its Branded Fares Upsell alternatives (`offer_upsells`, OBE-022); priced offers from Flight Offers
// Price with their ancillary catalogue and fare rules (`priced_offers`, OBE-023). API only; the worker never imports it.
// 2026-11-29 (OBE-115): flights.search runs through the ingestion engine (`SupplyEngineModule`, src/supply/engine/),
// the engine's first user, so the engine joins the API's module graph here; the upsell and the pricing keep calling
// `AmadeusClient` of `AmadeusModule` until OBE-121 and OBE-120.
//
// 2026-11-29 (OBE-120): the pricing (flights.price, the re-price of checkout.complete, the later loads of a priced
// offer) runs through the ingestion engine's Price action (`SupplyEngineModule`, src/supply/engine/), so the engine
// joins the API's module graph here; the search and the upsell keep calling `AmadeusClient` of `AmadeusModule` until
// OBE-115 and OBE-121 (the integrator keeps one import of the engine's module at the merge with OBE-115).
//
// 2026-11-30 (the merges of OBE-115 and OBE-120): the search and the pricing both run through the engine, with one
// import of `SupplyEngineModule`; only the upsell keeps calling `AmadeusClient` of `AmadeusModule`, until OBE-121.
//
// 2026-11-30 (wave-76 records, after the merge of OBE-121): the upsell runs through the engine too (upsell.service.ts
// imports nothing from src/supply/adapters/), so no provider of this module calls `AmadeusClient` any more; the
// `AmadeusModule` import stays, and with it this file's entry in X-060's list, until OBE-141 removes it.
//
// 2026-12-10 (OBE-141, its step 2): this module imports the supply module (`SupplyModule`, src/supply/supply.module.ts)
// instead of the Amadeus adapter's `AmadeusModule`, and so imports nothing from src/supply/adapters/; its entry in
// X-060's list is gone with the list. No provider of this module injects the Amadeus client.
import { Module } from "@nestjs/common";
import { SupplyEngineModule } from "../supply/engine/supply-engine.module";
import { SupplyModule } from "../supply/supply.module";
import { RequestContext } from "../common/http/request-context";
import { PricingModule } from "../pricing/pricing.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { OffersController } from "./offers.controller";
import { OffersRepository } from "./offers.repository";
import { OffersService } from "./offers.service";
import { PricedOffersController } from "./priced-offers.controller";
import { PricedOffersRepository } from "./priced-offers.repository";
import { PricedOffersService } from "./priced-offers.service";
import { SearchesController } from "./searches.controller";
import { SearchesRepository } from "./searches.repository";
import { SearchesService } from "./searches.service";
import { UpsellService } from "./upsell.service";

@Module({
  imports: [TenancyModule.forApi(), SupplyModule, SupplyEngineModule, PricingModule],
  controllers: [SearchesController, OffersController, PricedOffersController],
  // RequestContext only reads the request context (nestjs-cls): this module's instance sees the scope the guards set.
  providers: [
    SearchesService,
    SearchesRepository,
    OffersService,
    OffersRepository,
    UpsellService,
    PricedOffersService,
    PricedOffersRepository,
    RequestContext,
  ],
  // The checkout opens from a stored priced offer and renders its flights and prices (OBE-036).
  exports: [PricedOffersService],
})
export class ShoppingModule {}
