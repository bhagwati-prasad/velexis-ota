// The Amadeus adapter's card-fee quote call (OBE-131, its step 1; multi-supplier plan §4.1 and §4.2, plan key E3-08;
// ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 9): the fee of a card brand for a priced offer's confirmed offers,
// from one Flight Offers Price call with `include=credit-card-fees`, as the file header of amadeus.adapter.ts
// ("Card-fee quote") describes it. The engine (src/supply/engine/) calls it through the adapter that the supply
// registry holds, for checkout.createPayment and checkout.updatePayment (payments/card-fees.ts); no business module
// does. Like every file of the folder it imports no business module (X-060 step 2).
import { AppError } from "@velexis/errors";
import type {
  CardFeeQuery,
  CardFeeQuoteCall,
  CardFeeQuoteCallResult,
  SupplyCallContext,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { cardFeeRequest, changedFares, quotedCardFee } from "./card-fee-request";
import { failedPrice } from "./price-call";
import { readPricingReply } from "./priced-offer-reader";

/** The Amadeus card-fee quote call (see "Card-fee quote" in the file header of amadeus.adapter.ts). */
export class AmadeusCardFeeCall implements CardFeeQuoteCall {
  constructor(private readonly client: AmadeusClient) {}

  /**
   * Flight Offers Price with the query's offers as the stored answer holds them, the card hint and
   * `include=credit-card-fees`; the answer read by the adapter's priced-offer reader, its fares checked against the
   * priced ones and the brand's fee summed.
   */
  async send(context: SupplyCallContext, query: CardFeeQuery): Promise<CardFeeQuoteCallResult> {
    const amadeusOfferIds = query.offers.map((offer) => offer.supplierOfferRef);
    const request = cardFeeRequest(
      query.offers.map((offer) => offer.payload),
      amadeusOfferIds,
      query.card,
      query.forceClass,
    );
    const callContext: AmadeusCallContext = {
      tenantId: context.tenantId,
      environment: context.environment,
      operation: context.operation,
      requestId: context.requestId,
      ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
      ...(context.searchId === undefined ? {} : { searchId: context.searchId }),
    };
    let reply: AmadeusResponse<unknown>;
    try {
      reply = await this.client.quoteAirOffers(callContext, {
        // The priced offer's confirmed Amadeus offers verbatim and the card hint, as the specification defines them.
        body: request.body as unknown as Parameters<AmadeusClient["quoteAirOffers"]>[1]["body"],
        query: request.query,
      });
    } catch (error) {
      if (error instanceof AppError) {
        return failedPrice(error);
      }
      throw error;
    }
    const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
    const answer = readPricingReply(reply.body);
    const grandTotals = new Map(query.offers.map((offer) => [offer.supplierOfferRef, offer.grandTotal]));
    if (changedFares(grandTotals, answer.flightOffers).length > 0) {
      return {
        outcome: "refused",
        error: new AppError("PRICE_CHANGED", {
          message: "The fare changed while the card fee was quoted: price the offer again.",
          details: { reason: "fare_changed" },
        }),
        call,
      };
    }
    const fee = quotedCardFee(
      answer.included,
      query.card.brand,
      amadeusOfferIds,
      query.currency,
      query.minorUnits,
    );
    if (fee === undefined) {
      return {
        outcome: "unavailable",
        error: new AppError("SUPPLIER_ERROR", { message: "The supplier's card fee could not be read." }),
        call,
      };
    }
    return { outcome: "priced", fee, call };
  }
}
