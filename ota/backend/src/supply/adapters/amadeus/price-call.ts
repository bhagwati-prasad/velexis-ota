// The Amadeus adapter's price call (OBE-120, its step 2; multi-supplier plan §4.1 and §4.2, plan key E2-13; ADR-0030
// items 1, 4 and 13, OADR-0019 items 1, 2 and 8): Price and re-price for the offers of one Amadeus source, as the file
// header of amadeus.adapter.ts ("Price") describes it. The engine (src/supply/engine/) calls it through the adapter
// that the supply registry holds; no business module does. Like every file of the folder it imports no business module
// (X-060 step 2).
import { AppError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import type {
  PriceCall,
  PriceCallResult,
  PriceQuery,
  RequestedOffer,
  SupplyCallContext,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { buildPricingRequest, pricingQuery, type PricingRequestProblem } from "./price-request";
import { confirmedOffersOf, readPricingReply } from "./priced-offer-reader";

/**
 * The context of a Price call: the interface's ids, and the booking a re-price belongs to (checkout.complete), which
 * the call's `supplier_requests` row names as before the engine.
 */
export type AmadeusPriceContext = SupplyCallContext & { readonly bookingId?: string | undefined };

/**
 * What the price call answers beside the interface's members on a priced answer: the Flight Offers Price request as
 * it was sent, redacted, which the priced offer stores (`priced_offers.amadeus_request`).
 */
export interface AmadeusPriceSupplement {
  readonly storedRequest: unknown;
}

/** The price call's answer: an outcome of the interface, with the supplement on a priced answer. */
export type AmadeusPriceAnswer =
  | (Extract<PriceCallResult, { outcome: "priced" }> & AmadeusPriceSupplement)
  | Exclude<PriceCallResult, { outcome: "priced" }>;

type NotPriced = Exclude<PriceCallResult, { outcome: "priced" }>;

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The outcome of a client error, which stays the public error the caller answers: `409 SOLD_OUT` (Amadeus error 34651)
 * is `sold_out`; an answer Amadeus could not give now (a `5xx` of the error mapper: its own timeout, a connection that
 * failed, an Amadeus `5xx`; and `429 RATE_LIMITED`, the shared buckets) is `unavailable`; any other is `refused`.
 */
export function failedPrice(error: AppError): NotPriced {
  const outcome =
    error.code === "SOLD_OUT"
      ? "sold_out"
      : error.status >= 500 || error.code === "RATE_LIMITED"
        ? "unavailable"
        : "refused";
  return { outcome, error, call: null };
}

/** A request that cannot be sent, refused with today's error: nothing reaches Amadeus. */
function refusedRequest(problem: PricingRequestProblem, offerIds: readonly string[]): NotPriced {
  const error =
    problem.kind === "combination"
      ? new AppError("OFFER_COMBINATION_INVALID", {
          message: problem.message,
          details: { offerIds: [...offerIds], reason: problem.reason },
        })
      : new AppError("VALIDATION_FAILED", {
          fieldErrors: [{ path: problem.path, code: problem.code, message: problem.message }],
        });
  return { outcome: "refused", error, call: null };
}

/** The Amadeus price call (see "Price" in the file header of amadeus.adapter.ts). */
export class AmadeusPriceCall implements PriceCall {
  constructor(private readonly client: AmadeusClient) {}

  /** Flight Offers Price for the query's offers, its answer read by the adapter's priced-offer reader. */
  async send(context: AmadeusPriceContext, query: PriceQuery): Promise<AmadeusPriceAnswer> {
    const request = buildPricingRequest(
      query.offers.map((offer) => ({
        id: offer.id,
        amadeusOfferId: offer.supplierOfferRef,
        payload: offer.payload,
        travelerIds: offer.travelerIds,
      })),
      query.body,
    );
    if ("kind" in request) {
      return refusedRequest(
        request,
        query.offers.map((offer) => offer.id),
      );
    }
    const callContext: AmadeusCallContext = {
      tenantId: context.tenantId,
      environment: context.environment,
      operation: context.operation,
      requestId: context.requestId,
      ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
      ...(context.bookingId === undefined ? {} : { bookingId: context.bookingId }),
      ...(context.searchId === undefined ? {} : { searchId: context.searchId }),
    };
    let reply: AmadeusResponse<unknown>;
    try {
      reply = await this.client.quoteAirOffers(callContext, {
        // The stored Amadeus offers verbatim, the card hints and travellers, as the specification defines them.
        body: request as unknown as Parameters<AmadeusClient["quoteAirOffers"]>[1]["body"],
        query: pricingQuery(query.include, query.forceClass),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return failedPrice(error);
      }
      throw error;
    }
    const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
    const answer = readPricingReply(reply.body);
    const requested: RequestedOffer[] = query.offers.map((offer) => ({
      id: offer.id,
      supplierOfferRef: offer.supplierOfferRef,
      currency: offer.currency,
    }));
    const offers = confirmedOffersOf(requested, answer.flightOffers);
    if (offers === undefined) {
      return {
        outcome: "unavailable",
        error: new AppError("SUPPLIER_ERROR", {
          message: "The supplier's pricing answer could not be read.",
        }),
        call,
      };
    }
    return {
      outcome: "priced",
      pricedOffer: { offers, reply: answer },
      // The answer as received; the redactor changes nothing in offers and only guards against an answer that would
      // echo a traveller's document or a card, which no column outside a `*_ciphertext` one may hold in clear.
      response: redactPayload(isRecord(reply.body) ? reply.body : {}),
      // db README §8: travellers' documents and loyalty or discount numbers masked, the card hints are brand and BIN.
      storedRequest: redactPayload(request),
      call,
    };
  }
}
