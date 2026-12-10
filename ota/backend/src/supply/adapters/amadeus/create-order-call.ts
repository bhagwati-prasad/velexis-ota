// The Amadeus adapter's Create order call (OBE-128, its steps 2 and 6; multi-supplier plan §4.1, the row "Create order",
// plan key E3-05; ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 8; OADR-0003 points 3 and 9, OADR-0004): one Flight
// Create Orders of a claimed booking, for checkout.complete and checkout.completeWithAirlineCard, as the file header of
// amadeus.adapter.ts ("Create order") describes it. The engine (src/supply/engine/) calls it through the adapter that
// the supply registry holds; no business module does. Like every file of the folder it imports no business module
// (X-060 step 2).
//
//   - `placement` is where the claim placed the booking before the engine: the tenant's connection, resolved as the
//     orchestrator resolved it (`ConnectionResolver.resolve` through the client's `connectionOf`), its id and its
//     queuing and owner offices; the resolver's `424 SUPPLIER_NOT_CONFIGURED` and `503` are thrown as before.
//   - `send` builds the request with the adapter's pure step (`buildCreateOrderRequest`, create-order-request.ts): the
//     priced offer's confirmed offers verbatim, the travellers, contacts and remarks, the booking reference, the queue,
//     the offices the claim stored and the issue flag. A booking without both offices cannot be sent: a `TypeError`,
//     a defect, as the builder's own refusals are. Then `createFlightOrders` with the call's ids and the booking's, no
//     order office and no signal, as the orchestrator sent it.
//   - A client error (an `AppError`: the connection, the token, the buckets, Amadeus's answer) is classified by
//     `createFailureKind` (order-failures.ts), unchanged (OADR-0003 point 9): `rejected`, `not_sent` or `unknown`, each
//     with that error as the public error and no call record. 2026-12-08 (OBE-218; the owner's pick 1B for OBE-128's
//     open point (1)): `send` and `sendWithAirlineCard` wrap their whole body, the request's build, the offer ids, the
//     redacted copy and the client's call, so the call never throws once the engine's pre-action point let it through
//     (the engine reads such a throw as `unknown`). Any error that is not an `AppError` (the builder's `TypeError`, a
//     card that cannot be read, the client's own checks) was raised before the request left: `not_sent`, as
//     `createFailureKind` classes it, with the public error `500 INTERNAL_ERROR`, which neither carries nor names the
//     error, so no card value or payload of its message reaches the outcome, a log line or a stored row. The booking's
//     answer, failure code and kept authorisation are those of before, when the error was thrown. Proposed (lead),
//     made after the owner's go for wave 82 and named in the wave's report, where the owner may change it: the public
//     error `INTERNAL_ERROR` and no cause on it.
//     2026-12-09: accepted with the owner's go for wave 83.
//   - An answer is read with `readCreatedOrder` and redacted with `neutralOrderOf` (order-reader.ts): `created` with
//     the neutral order and the call record of the request. An answer that cannot be read is `unknown` with
//     `unreadable` (the order exists, but cannot be recorded: it is found again like a lost answer, OBE-043), and so is
//     a reading that throws, since the order may exist once Amadeus answered.
//   - The airline card (OBE-051, OADR-0004) is the Amadeus-only extension `sendWithAirlineCard`, outside the common
//     interface: the same request with `formOfPayments` replaced by the card for the offers. The copy that
//     `supplier_requests` keeps is built from the card first (`redactedAirlineCardOrderBody`: brand and last 4 only),
//     then the body with the card's values (`airlineCardOrderBody`), built inside the call and referenced nowhere
//     else, so it ends with the call. `airlineCardOrderBody` is the only reader of the full card
//     (`toAmadeusCreditCard`); both moved here unchanged from bookings/booking-orchestrator.service.ts. The card is
//     read through `AirlineOrderCard`, the two methods of the payments' SensitiveCard this file calls.
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the class `AmadeusCreateOrderCall`, this file's name, the client's `connectionOf`, the extension's name
// `sendWithAirlineCard` and its card type `AirlineOrderCard`, the client error itself as the outcome's public error,
// no call record (`null`) on a failure, and `502 SUPPLIER_ERROR` as the error of an unreadable answer.
// 2026-12-08: accepted with the owner's go for wave 82.
import { AppError, isAppError } from "@velexis/errors";
import type {
  CreateOrderCall,
  CreateOrderCallResult,
  CreateOrderContext,
  CreateOrderQuery,
  NeutralOrder,
  OrderPlacement,
  SupplyCallContext,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { amadeusOfferIdsOf, buildCreateOrderRequest, type CreateOrderRequest } from "./create-order-request";
import { createFailureKind } from "./order-failures";
import { neutralOrderOf, readCreatedOrder } from "./order-reader";
import { AMADEUS_SUPPLIER } from "./supplier";

type JsonObject = Record<string, unknown>;
type CreateOrdersInput = Parameters<AmadeusClient["createFlightOrders"]>[1];

/**
 * The airline card of an order (see the file header): the payments' SensitiveCard, read by its two copies only. The
 * full copy is for the request body alone; the redacted one (brand and last 4) may be stored.
 */
export interface AirlineOrderCard {
  toAmadeusCreditCard(): object;
  toRedactedCreditCard(): object;
}

/** `paymentOperationContext` of the airline card (no 3-D Secure in the MVP, ADR-0011 (B)). */
const AIRLINE_CARD_OPERATION_CONTEXT = Object.freeze({ interactionCondition: "ECOMMERCE" });

/** The `formOfPayments` entry of the airline card for the offers (`creditCard`, Amadeus CreditCard). */
function creditCardFormOfPayment(creditCard: object, flightOfferIds: readonly string[]): JsonObject[] {
  return [
    {
      creditCard: {
        ...creditCard,
        flightOfferIds: [...flightOfferIds],
        paymentOperationContext: { ...AIRLINE_CARD_OPERATION_CONTEXT },
      },
    },
  ];
}

/**
 * The Flight Create Orders body of an airline-card booking (OBE-051): the builder's body with `formOfPayments`
 * replaced by the card for the offers. `card.toAmadeusCreditCard()` is read here and nowhere else; the body is handed
 * to the Amadeus client and dropped after the call.
 */
export function airlineCardOrderBody(
  body: { readonly data: JsonObject },
  card: AirlineOrderCard,
  flightOfferIds: readonly string[],
): { readonly data: JsonObject } {
  return {
    data: {
      ...body.data,
      formOfPayments: creditCardFormOfPayment(card.toAmadeusCreditCard(), flightOfferIds),
    },
  };
}

/**
 * The copy of an airline-card order body that `supplier_requests` keeps (OADR-0004 point 2): the card's brand and last
 * 4 digits; no holder, no expiry and no security code (FIX-W29-SECURITY). Built before the call.
 */
export function redactedAirlineCardOrderBody(
  body: { readonly data: JsonObject },
  card: AirlineOrderCard,
  flightOfferIds: readonly string[],
): { readonly data: JsonObject } {
  return {
    data: {
      ...body.data,
      formOfPayments: creditCardFormOfPayment(card.toRedactedCreditCard(), flightOfferIds),
    },
  };
}

/** The error of an order answer that cannot be read (see the file header). */
function unreadableOrderError(): AppError {
  return new AppError("SUPPLIER_ERROR", {
    message: "The supplier created the order, but its answer cannot be read.",
  });
}

/** The Amadeus Create order call (see the file header). */
export class AmadeusCreateOrderCall implements CreateOrderCall {
  constructor(private readonly client: AmadeusClient) {}

  /** The tenant's connection and its offices, as the claim stores them. */
  async placement(context: SupplyCallContext): Promise<OrderPlacement> {
    const connection = await this.client.connectionOf(context.tenantId, context.environment);
    return {
      connectionId: connection.connectionId,
      queuingOfficeId: connection.offices.queuing,
      ownerOfficeId: connection.offices.owner,
    };
  }

  /** Flight Create Orders of the claimed booking, its failure classified by `createFailureKind`. */
  async send(context: CreateOrderContext, query: CreateOrderQuery): Promise<CreateOrderCallResult> {
    return await this.created(() => {
      const request = createOrderRequestOf(query);
      return this.client.createFlightOrders(callContextOf(context), {
        body: request.body as unknown as CreateOrdersInput["body"],
        query: request.query,
      });
    });
  }

  /**
   * The airline card's Flight Create Orders (see the file header): the redacted copy first, then the body with the
   * card, built in the call and referenced nowhere else.
   */
  async sendWithAirlineCard(
    context: CreateOrderContext,
    query: CreateOrderQuery,
    card: AirlineOrderCard,
  ): Promise<CreateOrderCallResult> {
    return await this.created(() => {
      const request = createOrderRequestOf(query);
      const offerIds = amadeusOfferIdsOf(query.offers.map((offer) => offer.payload));
      const redactedRequest = redactedAirlineCardOrderBody(request.body, card, offerIds);
      return this.client.createFlightOrders(
        callContextOf(context),
        {
          body: airlineCardOrderBody(request.body, card, offerIds) as unknown as CreateOrdersInput["body"],
          query: request.query,
        },
        { redactedRequest },
      );
    });
  }

  /**
   * The outcome of one Flight Create Orders (see the file header). `send` is the whole of the call: the request's
   * build and the client's call, so nothing it throws leaves this method (OBE-218).
   */
  private async created(send: () => Promise<AmadeusResponse<unknown>>): Promise<CreateOrderCallResult> {
    let reply: AmadeusResponse<unknown>;
    try {
      reply = await send();
    } catch (error) {
      if (!isAppError(error)) {
        // A defect of this process, raised before the request left (`createFailureKind`: `not_sent`). Its message may
        // hold a payload or a card value, so the outcome's error neither carries nor names it.
        return { outcome: "not_sent", error: new AppError("INTERNAL_ERROR"), call: null };
      }
      return { outcome: createFailureKind(error), error, call: null };
    }
    const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
    let order: NeutralOrder | undefined;
    try {
      const read = readCreatedOrder(reply.body, AMADEUS_SUPPLIER);
      order = read === undefined ? undefined : neutralOrderOf(read);
    } catch {
      order = undefined;
    }
    if (order === undefined) {
      return { outcome: "unknown", error: unreadableOrderError(), unreadable: true, call };
    }
    return { outcome: "created", order, call };
  }
}

/** The request of the query (create-order-request.ts); a booking without both offices is a defect. */
function createOrderRequestOf(query: CreateOrderQuery): CreateOrderRequest {
  const { queuingOfficeId, ownerOfficeId } = query;
  if (queuingOfficeId === null || ownerOfficeId === null) {
    throw new TypeError("buildCreateOrderRequest: the booking has no office");
  }
  return buildCreateOrderRequest({
    flightOffers: query.offers.map((offer) => offer.payload),
    travelers: query.travelers,
    contacts: query.contacts,
    remarks: query.remarks,
    reference: query.reference,
    queue: query.queue,
    offices: { queuing: queuingOfficeId, owner: ownerOfficeId },
    issue: query.issue,
  });
}

/** The client's context of the order: the call's ids and the booking's, no order office, as before the engine. */
function callContextOf(context: CreateOrderContext): AmadeusCallContext {
  return {
    tenantId: context.tenantId,
    environment: context.environment,
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
  };
}
