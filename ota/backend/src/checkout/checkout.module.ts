// The checkout context (ota/docs/architecture.md §2.1, ota/docs/flows/checkout-stripe.md; OBE-036): the checkout
// aggregate opened from a priced offer (ShoppingModule's PricedOffersService) for a signed-in customer (IdentityModule's
// CustomerContext) or a guest, with its travellers (documents and discount cards sealed with the KEKs of
// MASTER_KEY_DIR, traveller-documents.ts), contacts and special requests, in the tenant's `checkouts` and
// `checkout_*` tables through the tenancy module's `TenantTx`. The extras (AncillariesService, OBE-037) are re-priced
// with Amadeus (since OBE-130 through the engine, below) into child priced offers (PricedOffersService); checkout.complete
// (OBE-042) is the bookings module's BookingOrchestrator behind this module's route (BookingsModule never imports this
// module); the payment steps (PaymentsModule, OBE-038) read a checkout through the exported `CheckoutService`, with its
// access rules and progress. API only; the worker never imports it.
//
// 2026-12-01 (OBE-130): AncillariesService prices the extras through the ingestion engine (SupplyEngineModule's
// SupplyEngine), so this module imports SupplyEngineModule. It keeps AmadeusModule and its entry in X-060's list until
// OBE-141 (the lead's ruling S4). Proposed (lead), made after the owner's go for wave 78 and named in the wave's
// report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-09 (OBE-155): every checkout answer lists the methods it can be paid with, the OTA's as storefront.get reads
// them (the payment account through the payment gateway, the airline card's suspension through its abuse limits), so
// this module imports PaymentGatewayModule (its own file: payments.module.ts imports this module). The owner's answer
// of 2026-12-09 pre-approved this import.
//
// 2026-12-10 (OBE-141, its step 2): this module imports the supply module (`SupplyModule`, src/supply/supply.module.ts)
// instead of the Amadeus adapter's `AmadeusModule`, and so imports nothing from src/supply/adapters/; its entry in
// X-060's list is gone with the list. No provider of this module injects the Amadeus client.
import { Module } from "@nestjs/common";
import { BookingsModule } from "../bookings/bookings.module";
import { RequestContext } from "../common/http/request-context";
import { IdentityModule } from "../identity/identity.module";
import { PaymentGatewayModule } from "../payments/payment-gateway.module";
import { ShoppingModule } from "../shopping/shopping.module";
import { SupplyEngineModule } from "../supply/engine/supply-engine.module";
import { SupplyModule } from "../supply/supply.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { AncillariesService } from "./ancillaries.service";
import { CheckoutController } from "./checkout.controller";
import { CheckoutRepository } from "./checkout.repository";
import { CheckoutService } from "./checkout.service";
import { checkoutKeyProvider, TravelerDocuments } from "./traveler-documents";

@Module({
  imports: [
    TenancyModule.forApi(),
    IdentityModule,
    ShoppingModule,
    SupplyModule,
    SupplyEngineModule,
    BookingsModule,
    PaymentGatewayModule,
  ],
  controllers: [CheckoutController],
  // RequestContext only reads the request context (nestjs-cls): this module's instance sees the scope the guards set.
  providers: [
    checkoutKeyProvider,
    TravelerDocuments,
    CheckoutRepository,
    CheckoutService,
    AncillariesService,
    RequestContext,
  ],
  exports: [CheckoutService],
})
export class CheckoutModule {}
