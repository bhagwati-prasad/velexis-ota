// The Amadeus adapter's Cancel or release call (OBE-136, its steps 1 and 2; multi-supplier plan §4.1, the row "Cancel or
// release", plan key E3-13; ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 8; OADR-0003 point 7): one Flight Order
// Management DELETE of a booking's order, for bookings.cancel and console.bookings.cancel, as the file header of
// amadeus.adapter.ts ("Cancel or release") describes it. The engine (src/supply/engine/) calls it through the adapter
// that the supply registry holds; no business module does. Like every file of the folder it imports no business module
// (X-060 step 2).
//
//   - The request is the cancellation's before the engine: `cancelFlightOrder` with the call's ids, the booking, and
//     the office its order is cancelled for (`bookingOrderOffice`: the owner office, else the queuing office).
//   - Amadeus's `204` is `cancelled`, with the call record of the DELETE.
//   - A client error (an `AppError`: the connection, the buckets, Amadeus's answer) is classified by `deleteFailureOf`
//     (order-failures.ts), unchanged, into the five other outcomes, each with that error as the public error:
//     `order_not_found` (Amadeus's `404`), `version_conflict` (2552), `refused` (a business refusal: the error's code
//     is the outcome's code), `not_sent` (raised before the request left, or a `401`, `403` or `429` that refused it)
//     and `unknown` (a timeout, a `5xx`, a cut connection: the order may be cancelled).
//   - Any other error is a defect and is thrown, as the other calls of the folder throw it.
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it:
// the class `AmadeusCancelOrderCall`, this file's name, the client error itself as the outcome's public error, and no
// call record (`null`) on a failure. 2026-12-01: accepted with the owner's go for wave 78.
import { isAppError } from "@velexis/errors";
import type {
  CancelOrReleaseCall,
  CancelOrReleaseCallResult,
  CancelOrReleaseContext,
  CancelOrReleaseQuery,
} from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { bookingOrderOffice, type AmadeusCallContext } from "./call-context";
import { deleteFailureOf } from "./order-failures";

/** The Amadeus Cancel or release call (see the file header). */
export class AmadeusCancelOrderCall implements CancelOrReleaseCall {
  constructor(private readonly client: AmadeusClient) {}

  /** Flight Order Management DELETE of the query's order, its failure classified by `deleteFailureOf`. */
  async cancel(
    context: CancelOrReleaseContext,
    query: CancelOrReleaseQuery,
  ): Promise<CancelOrReleaseCallResult> {
    const office = bookingOrderOffice(query);
    const callContext: AmadeusCallContext = {
      tenantId: context.tenantId,
      environment: context.environment,
      operation: context.operation,
      requestId: context.requestId,
      ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
      bookingId: context.bookingId,
      ...(office === null ? {} : { orderOffice: office }),
    };
    let reply: Awaited<ReturnType<AmadeusClient["cancelFlightOrder"]>>;
    try {
      reply = await this.client.cancelFlightOrder(callContext, { flightOrderId: query.supplierOrderRef });
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      const outcome = deleteFailureOf(error);
      if (outcome.kind === "cancelled") {
        // deleteFailureOf never answers `cancelled` for an error.
        throw error;
      }
      return { outcome: outcome.kind, error, call: null };
    }
    return {
      outcome: "cancelled",
      call: { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs },
    };
  }
}
