// The Amadeus adapter's upsell call (OBE-121, its step 1; multi-supplier plan §4.1 and §4.2, plan key E2-14; ADR-0030
// items 1, 4 and 13, OADR-0019 items 1, 2 and 9): Branded Fares Upsell for the offers of one Amadeus source, as the
// file header of amadeus.adapter.ts ("Upsell") describes it. The engine (src/supply/engine/) calls it through the
// adapter that the supply registry holds; no business module does. Like every file of the folder it imports no
// business module (X-060 step 2).
import { AppError } from "@velexis/errors";
import type {
  SupplyCallContext,
  UpsellCall,
  UpsellCallResult,
  UpsellPreparation,
  UpsellQuery,
  UpsoldOffer,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { AMADEUS_OFFER_READER } from "./offer-reader";
import { failedPrice } from "./price-call";
import { buildUpsellRequest, type AmadeusUpsellRequest } from "./upsell-request";

/**
 * What the upsell call answers beside the interface's members on an answer that came: the answer's dictionaries and
 * warnings as Amadeus sent them, which the upsell stores (`offer_upsells.dictionaries`, `warnings`).
 */
export interface AmadeusUpsellSupplement {
  readonly dictionaries: unknown;
  readonly warnings: unknown;
}

/** The upsell call's answer: an outcome of the interface, with the supplement on an answer that came. */
export type AmadeusUpsellAnswer =
  | (Extract<UpsellCallResult, { outcome: "priced" }> & AmadeusUpsellSupplement)
  | Exclude<UpsellCallResult, { outcome: "priced" }>;

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The Amadeus upsell call (see "Upsell" in the file header of amadeus.adapter.ts). */
export class AmadeusUpsellCall implements UpsellCall<AmadeusUpsellRequest> {
  constructor(private readonly client: AmadeusClient) {}

  /** Pure: today's `buildUpsellRequest` and its problems, unchanged; an offer's reference is its Amadeus id. */
  prepare(query: UpsellQuery): UpsellPreparation<AmadeusUpsellRequest> {
    const built = buildUpsellRequest(
      query.offers.map((offer) => ({
        id: offer.id,
        amadeusOfferId: offer.supplierOfferRef,
        payload: offer.payload,
      })),
      query.payments,
    );
    return "kind" in built ? { kind: "problem", problem: built } : { kind: "prepared", request: built };
  }

  /** Branded Fares Upsell with the prepared request, its answer read by the adapter's offer reader. */
  async send(context: SupplyCallContext, request: AmadeusUpsellRequest): Promise<AmadeusUpsellAnswer> {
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
      reply = await this.client.upsellAirOffers(callContext, {
        // The stored Amadeus offers verbatim and the card hints, as the Branded Fares Upsell specification defines them.
        body: request as unknown as Parameters<AmadeusClient["upsellAirOffers"]>[1]["body"],
      });
    } catch (error) {
      if (error instanceof AppError) {
        return failedPrice(error);
      }
      throw error;
    }
    return answerOf(reply);
  }
}

/** The answer of Branded Fares Upsell: its readable offers in order, each with its rank, and its supplement. */
function answerOf(reply: AmadeusResponse<unknown>): AmadeusUpsellAnswer {
  const body = isRecord(reply.body) ? reply.body : {};
  const data: unknown[] = Array.isArray(body["data"]) ? body["data"] : [];
  const offers: UpsoldOffer[] = [];
  let unreadable = 0;
  data.forEach((payload, position) => {
    const offer = AMADEUS_OFFER_READER.readOffer(payload);
    if (offer === undefined) {
      unreadable += 1;
      return;
    }
    offers.push({ payload, offer, position });
  });
  return {
    outcome: "priced",
    offers,
    unreadable,
    call: { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs },
    dictionaries: body["dictionaries"],
    warnings: body["warnings"],
  };
}
