// The Amadeus adapter's Update order call (OBE-137, its steps 1 and 2; multi-supplier plan §4.1, plan key E3-14;
// ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 8; OADR-0003 points 7 and 9): one Flight Order Management PATCH of a
// booking's order, for bookings.update and console.bookings.patch, as the file header of amadeus.adapter.ts ("Update
// order") describes it. The engine (src/supply/engine/) calls it through the adapter that the supply registry holds; no
// business module does. Like every file of the folder it imports no business module (X-060 step 2).
//
//   - The request is the PATCH of before the engine: `patchFlightOrder` with the call's ids (the staff member's for
//     console.bookings.patch), the booking, the office its order is changed for (`bookingOrderOffice`: the owner office,
//     else the queuing office), and the body of the pure step (update-order-request.ts `updateOrderBodyOf`), byte for
//     byte the body bookings.update and console.bookings.patch sent before. A console change (`elements`) passes the
//     call log a copy of the request as Velexis keeps an order (`keptOrderCopyOf`: the shared redactor, then the numbers
//     of the forms of identification cut to their last 4), as console.bookings.patch passed it; bookings.update's
//     change passes none, as before.
//   - `applied`: a `2xx` with an order (`data`), its snapshot the shared redactor's copy of `data`, with the answer's
//     dictionaries; a `2xx` without one is `unknown` with `unreadable` and `502 SUPPLIER_ERROR` (the change happened,
//     what the source holds is unknown).
//   - A client error (an `AppError`: the connection, the buckets, Amadeus's answer) is classified by `updateFailureOf`,
//     each with that error as the public error: `unknown` for a timeout (`504 SUPPLIER_TIMEOUT`, whatever its cause)
//     and for every answer `createFailureKind` (order-failures.ts) reads as `unknown` (an Amadeus `5xx`, a cut
//     connection: the change may have been applied); `version_conflict` for Amadeus 2552 (`409 VERSION_CONFLICT`);
//     `refused` for any other answer `createFailureKind` reads as `rejected`, with the issues of Amadeus's answer that
//     point into the request as field errors of the change (`updateFieldErrorsOf`: `/data/contacts[0]/phones[0]/number`
//     becomes `/contacts/0/phones/0/number`); and `not_sent` for the rest (raised before the request left, or a `401`,
//     `403` or `429` that refused it).
//   - Any other error is a defect and is thrown, as the other calls of the folder throw it.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the class `AmadeusUpdateOrderCall`, this file's name, `updateFailureOf`, `updateFieldErrorsOf` and `keptOrderCopyOf`,
// a timeout as `unknown` whatever its cause, the client error itself as the outcome's public error, and no call record
// (`null`) on a failure.
// 2026-12-10: accepted with the owner's go for wave 84.
import { AppError, isAppError, type FieldError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import type {
  UpdateOrderCall,
  UpdateOrderCallResult,
  UpdateOrderContext,
  UpdateOrderQuery,
} from "../../interface";
import type { AmadeusClient, PatchFlightOrderRequest } from "./amadeus.client";
import { bookingOrderOffice, type AmadeusCallContext } from "./call-context";
import { AmadeusCallError } from "./error-mapper";
import { createFailureKind } from "./order-failures";
import { maskedIdentifications } from "./order-reader";
import { updateOrderBodyOf } from "./update-order-request";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How a failed PATCH ended (see the file header). */
export type UpdateFailure = Exclude<UpdateOrderCallResult["outcome"], "applied">;

/** The outcome of a PATCH that failed with the client error `error` (see the file header). */
export function updateFailureOf(error: AppError): UpdateFailure {
  if (error.code === "SUPPLIER_TIMEOUT") {
    return "unknown";
  }
  const kind = createFailureKind(error);
  if (kind === "unknown") {
    return "unknown";
  }
  if (error.code === "VERSION_CONFLICT") {
    return "version_conflict";
  }
  return kind === "rejected" ? "refused" : "not_sent";
}

/**
 * The field errors of an Amadeus refusal (`SUPPLIER_REJECTED` caused by the PATCH's own AmadeusCallError): one per
 * issue that points into the request's `data`, as the path of the change's element (`/data/contacts[0]/emailAddress`
 * becomes `/contacts/0/emailAddress`), `invalid`, with the issue's title; none for anything else.
 */
export function updateFieldErrorsOf(error: AppError): FieldError[] {
  if (error.code !== "SUPPLIER_REJECTED" || !(error.cause instanceof AmadeusCallError)) {
    return [];
  }
  return error.cause.issues.flatMap((issue): FieldError[] => {
    const pointer = issue.source?.pointer;
    const match =
      typeof pointer === "string" ? /^\/data(\/.+)$/.exec(pointer.replace(/\[(\d+)\]/g, "/$1")) : null;
    const path = match?.[1];
    return path === undefined
      ? []
      : [{ path, code: "invalid", ...(issue.title === undefined ? {} : { message: issue.title }) }];
  });
}

/**
 * An order's `data` as Velexis keeps a copy of it (the PATCH request of the call log): the shared redactor, then the
 * numbers of its forms of identification cut to their last 4 (console/console-booking-actions.service.ts
 * `keptOrderDataOf`, which console.bookings.patch passed before the engine).
 */
export function keptOrderCopyOf(data: JsonObject): JsonObject {
  const redacted = redactPayload(data);
  return Array.isArray(redacted["formOfIdentifications"])
    ? { ...redacted, formOfIdentifications: maskedIdentifications(redacted["formOfIdentifications"]) }
    : redacted;
}

/** The Amadeus Update order call (see the file header). */
export class AmadeusUpdateOrderCall implements UpdateOrderCall {
  constructor(private readonly client: AmadeusClient) {}

  /** Flight Order Management PATCH of the query's order, its failure classified by `updateFailureOf`. */
  async update(context: UpdateOrderContext, query: UpdateOrderQuery): Promise<UpdateOrderCallResult> {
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
    const data = updateOrderBodyOf(query);
    const request = {
      flightOrderId: query.supplierOrderRef,
      // Built from the validated request and the stored order, as JSON.
      body: { data } as unknown as PatchFlightOrderRequest["body"],
    };
    let reply: Awaited<ReturnType<AmadeusClient["patchFlightOrder"]>>;
    try {
      reply =
        query.change.kind === "elements"
          ? await this.client.patchFlightOrder(callContext, request, {
              redactedRequest: { data: keptOrderCopyOf(data) },
            })
          : await this.client.patchFlightOrder(callContext, request);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      const outcome = updateFailureOf(error);
      if (outcome === "refused") {
        const fieldErrors = updateFieldErrorsOf(error);
        return { outcome, error, ...(fieldErrors.length > 0 ? { fieldErrors } : {}), call: null };
      }
      return { outcome, error, call: null };
    }
    const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
    const body: unknown = reply.body;
    const order = isRecord(body) && isRecord(body["data"]) ? body["data"] : undefined;
    if (order === undefined) {
      return { outcome: "unknown", error: new AppError("SUPPLIER_ERROR"), unreadable: true, call };
    }
    return {
      outcome: "applied",
      order: {
        snapshot: redactPayload(order),
        ...(isRecord(body) && body["dictionaries"] !== undefined
          ? { dictionaries: body["dictionaries"] }
          : {}),
      },
      call,
    };
  }
}
