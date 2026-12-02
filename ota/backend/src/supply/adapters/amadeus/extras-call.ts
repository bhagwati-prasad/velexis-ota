// The Amadeus adapter's extras call (OBE-130, its steps 1 and 2; multi-supplier plan §4.1, the row "Price, extras", §4.2,
// the capability "Extras", and §4.11; ADR-0030 items 4 and 12, OADR-0019 items 2 and 6): the extras catalogue of a
// priced offer and the price with selections, as the file header of amadeus.adapter.ts ("Extras") describes them. The
// engine (src/supply/engine/) calls it through the adapter that the supply registry holds; no business module does.
// Like every file of the folder it imports no business module (X-060 step 2).
import { AppError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import type {
  ExtrasCall,
  ExtrasCatalogueQuery,
  ExtrasPriceCallResult,
  ExtrasPriceQuery,
  SupplyCallContext,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { failedPrice, type AmadeusPriceAnswer, type AmadeusPriceCall } from "./price-call";
import { pricingQuery } from "./price-request";
import {
  buildServicesRequest,
  servicesErrorOf,
  SERVICES_INCLUDE,
  type ServicesExtra,
} from "./services-request";

/** The context of an extras call: the interface's ids, and the booking a re-price with extras belongs to. */
export type AmadeusExtrasContext = SupplyCallContext & { readonly bookingId?: string | undefined };

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type NotPriced = Exclude<ExtrasPriceCallResult, { outcome: "priced" }>;

/**
 * A failed price with selections: `refused` with today's `422 ANCILLARY_NOT_AVAILABLE` when Amadeus refused a selection,
 * else the outcome of the client's error as Price classifies it (`failedPrice`), with the extras step's public error
 * (`servicesErrorOf`) and the client's error as Price answers it (`pricingError`).
 */
function failedServices(
  error: AppError,
  pointers: ReadonlyMap<string, readonly number[]>,
  extras: readonly ServicesExtra[],
): NotPriced {
  const mapped = servicesErrorOf(error, pointers, extras) as AppError;
  const outcome = mapped.code === "ANCILLARY_NOT_AVAILABLE" ? "refused" : failedPrice(error).outcome;
  return { outcome, error: mapped, pricingError: error, call: null };
}

/** The Amadeus extras call (see "Extras" in the file header of amadeus.adapter.ts). */
export class AmadeusExtrasCall implements ExtrasCall {
  constructor(
    private readonly client: AmadeusClient,
    private readonly priceCall: AmadeusPriceCall,
  ) {}

  /**
   * The catalogue: Flight Offers Price of the priced offer's offers with `include=bags,other-services` and `fareRules`
   * false, as the later load of flights.getAncillaries sent it before the engine; the price call reads the answer.
   */
  async catalogue(context: SupplyCallContext, query: ExtrasCatalogueQuery): Promise<AmadeusPriceAnswer> {
    return await this.priceCall.send(context, {
      offers: query.offers,
      body: { fareRules: false },
      include: SERVICES_INCLUDE,
      forceClass: query.forceClass,
    });
  }

  /** The price with selections: Flight Offers Price of the confirmed offers with the extras (see the file header). */
  async price(context: AmadeusExtrasContext, query: ExtrasPriceQuery): Promise<ExtrasPriceCallResult> {
    const extras: ServicesExtra[] = query.extras.map((extra) => ({
      index: extra.index,
      type: extra.type,
      amadeusOfferId: extra.supplierOfferRef,
      travelerId: extra.travelerId,
      segmentIds: extra.segmentIds,
      quantity: extra.quantity,
      weight: extra.weight,
      weightUnit: extra.weightUnit,
      serviceName: extra.serviceName,
      seatNumber: extra.seatNumber,
    }));
    let built: ReturnType<typeof buildServicesRequest>;
    try {
      built = buildServicesRequest(query.offers, extras, query.travelers, query.fareRules);
    } catch (error) {
      if (error instanceof AppError) {
        // An extra the stored offers cannot carry: nothing is sent.
        return { outcome: "refused", error, pricingError: error, call: null };
      }
      throw error;
    }
    const { request, pointers } = built;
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
        // The stored Amadeus offers verbatim with the extras, as the specification defines them.
        body: request as unknown as Parameters<AmadeusClient["quoteAirOffers"]>[1]["body"],
        query: pricingQuery(SERVICES_INCLUDE, query.forceClass),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return failedServices(error, pointers, extras);
      }
      throw error;
    }
    return {
      outcome: "priced",
      // The answer as received, redacted as the priced offer stores it; the base priced offer's reader reads it.
      response: redactPayload(isRecord(reply.body) ? reply.body : {}),
      // db README §8: travellers' documents and loyalty or discount numbers masked.
      storedRequest: redactPayload(request),
      call: { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs },
    };
  }
}
