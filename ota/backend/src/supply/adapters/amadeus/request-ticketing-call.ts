// The Amadeus adapter's Request ticketing call (OBE-132, its step 1; multi-supplier plan §4.1, the row "Request
// ticketing", and §4.9, steps 7 and 8, plan key E3-09; ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 8): one Flight
// Order Issue of a booking's order, for checkout.complete's issue step, as the file header of amadeus.adapter.ts
// ("Request ticketing") describes it. The engine (src/supply/engine/) calls it through the adapter that the supply
// registry holds; no business module does. Like every file of the folder it imports no business module (X-060 step 2).
//
//   - The request is built by the adapter's pure step (issue-request.ts, `buildIssueRequest`, moved there from
//     bookings/order-request.builder.ts): the OTA-merchant form of payment for the query's offers. It is sent with
//     `issueFlightOrder` for the order's reference, with the call's ids, the booking's and the booking's order office
//     (`orderOfficeContext`: the owner office, else the queuing office), no signal, as the orchestrator sent it.
//   - A client error (an `AppError`: the connection, the token, the buckets, Amadeus's answer) is classified by
//     `createFailureKind` (order-failures.ts), unchanged: an Amadeus refusal (`rejected`) and a request refused before
//     processing or that never left (`not_sent`) prove that no ticket was issued and answer `rejected`; any other
//     failure (a timeout, a `5xx`, an answer that is not JSON) may have issued them and answers `unknown`. Each with
//     that error as the public error and no call record. Any other error of the client is a defect and is thrown, as
//     the other calls of the folder throw it.
//   - An answer is read with `readCreatedOrder` and redacted with `neutralOrderOf` (order-reader.ts): `issued` with the
//     neutral order and its tickets and the call record of the request when the answer holds a ticket. An answer that
//     holds no ticket is `unknown` with `502 TICKETING_FAILED` (Amadeus declares that ticket numbers are never absent:
//     the tickets were not issued by this answer, and a later read of the order tells); an answer that cannot be read
//     is `unknown` with `502 SUPPLIER_ERROR` and `unreadable` (Amadeus answered `2xx`, so the tickets may exist), and
//     so is a reading that throws. Both carry the answer's warnings and its call record.
//   - Amadeus never answers `accepted` (it tickets now) nor `balance_refused` (the agency pays).
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the class `AmadeusRequestTicketingCall`, this file's name, `not_sent` read as `rejected`, the client error itself as
// the outcome's public error, no call record (`null`) on a client error, and an answer without a ticket as `unknown`
// with `502 TICKETING_FAILED`.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// The forms of payment staff give (OBE-137, its step 3; plan key E3-14): console.bookings.issue requests the tickets
// through the engine, and a query with `formsOfPayment` (the console's request, validated and free of card data) sends
// them as Flight Order Issue's `data.formOfPayments` instead of the OTA-merchant default, byte for byte the body the
// console sent before the engine; a query without them sends the default, as before. Proposed (lead), made after the
// owner's go for wave 83 and named in the wave's report, where the owner may change it: `issueBodyOf`.
// 2026-12-10: accepted with the owner's go for wave 84.
import { AppError, isAppError } from "@velexis/errors";
import type {
  NeutralOrder,
  RequestTicketingCall,
  RequestTicketingCallResult,
  RequestTicketingContext,
  RequestTicketingQuery,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import { orderOfficeContext, type AmadeusCallContext } from "./call-context";
import { buildIssueRequest } from "./issue-request";
import { createFailureKind } from "./order-failures";
import { neutralOrderOf, readCreatedOrder, warningsOf } from "./order-reader";
import { AMADEUS_SUPPLIER } from "./supplier";

type IssueInput = Parameters<AmadeusClient["issueFlightOrder"]>[1];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The error of an issue answer that cannot be read (see the file header). */
function unreadableIssueError(): AppError {
  return new AppError("SUPPLIER_ERROR", {
    message: "The supplier answered the ticketing request, but its answer cannot be read.",
  });
}

/** The error of an issue answer without a ticket (see the file header). */
function ticketlessIssueError(): AppError {
  return new AppError("TICKETING_FAILED", {
    message: "The supplier answered the ticketing request without a ticket.",
  });
}

/** The body of Flight Order Issue: the query's forms of payment, else the OTA-merchant default (see the file header). */
export function issueBodyOf(query: RequestTicketingQuery): {
  readonly data: { readonly formOfPayments: unknown };
} {
  return query.formsOfPayment === undefined
    ? buildIssueRequest(query.supplierOfferRefs)
    : { data: { formOfPayments: query.formsOfPayment.map((entry) => ({ ...entry })) } };
}

/** The Amadeus Request ticketing call (see the file header). */
export class AmadeusRequestTicketingCall implements RequestTicketingCall {
  constructor(private readonly client: AmadeusClient) {}

  /** Flight Order Issue of the booking's order, its failure classified by `createFailureKind`. */
  async request(
    context: RequestTicketingContext,
    query: RequestTicketingQuery,
  ): Promise<RequestTicketingCallResult> {
    let reply: AmadeusResponse<unknown>;
    try {
      reply = await this.client.issueFlightOrder(callContextOf(context, query), {
        flightOrderId: query.supplierOrderRef,
        body: issueBodyOf(query) as unknown as IssueInput["body"],
      });
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return {
        outcome: createFailureKind(error) === "unknown" ? "unknown" : "rejected",
        error,
        call: null,
      };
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
      return {
        outcome: "unknown",
        error: unreadableIssueError(),
        unreadable: true,
        call,
        warnings: warningsOf(isRecord(reply.body) ? reply.body["warnings"] : undefined),
      };
    }
    if (order.tickets.length === 0) {
      return { outcome: "unknown", error: ticketlessIssueError(), call, warnings: order.warnings };
    }
    return { outcome: "issued", order, call };
  }
}

/** The client's context of the issue: the call's ids, the booking's and its order office, as before the engine. */
function callContextOf(context: RequestTicketingContext, query: RequestTicketingQuery): AmadeusCallContext {
  return {
    tenantId: context.tenantId,
    environment: context.environment,
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    ...orderOfficeContext(query),
    ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
  };
}
