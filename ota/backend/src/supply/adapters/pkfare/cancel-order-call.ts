// The PKFare adapter's Cancel or release (OBE-170 step 5; multi-supplier plan §4.1, the row "Cancel or release", and
// §4.9, "Check payable refused, or the capture deadline passed: the order is released and the card hold is voided",
// plan key BM7-04; ADR-0030 item 4; OADR-0019 items 1, 2 and 8): one CancelOrder of a booking's order, for the release
// of an order that Check payable refused (checkout.complete, bookings/booking-orchestrator.service.ts). The engine
// (src/supply/engine/) calls it through the adapter that the supply registry holds; no business module does. Like every
// file of the folder it imports no business module (X-060's rule 2).
//
// The declaration stays as it is (pkfare.adapter.ts: `servicing.cancel` is `request`), so bookings.cancel and the
// console's cancellation never send a PKFare cancellation: they ask staff (OBE-136's mode). Only the release of a
// refused order calls this.
//
//   - The target (targets.ts): none answers `not_sent` with `424 SUPPLIER_NOT_CONFIGURED`, one that cannot be read its
//     own error, nothing sent.
//   - CancelOrder (`/json/cancel`, the recorded set's path, PKF-121) for the query's order number, once, through the
//     client of OBE-159 with the call's ids and the engine's signal, within its time-out (30 s, limits.ts); never
//     repeated. Its call-log row keeps the request as sent (the order number) and of the answer its code.
//   - The outcome, by CANCEL_ORDER_CODES:
//       0 (the order is cancelled, CNCL; PKF-045, PKF-121)                   cancelled
//       B041 (the order had been cancelled; PKF-045)                          cancelled
//       B010, B037 (no such order; CancelOrder.md's Error Code List)          order_not_found  404 NOT_FOUND
//       B009 (the order is not TO_BE_PAID; PKF-045), B042 (a paid order;      refused          422 SUPPLIER_REJECTED
//         PKF-129)
//       any other code, an answer without a code; a time-out, a network or   unknown          the public error of
//         HTTP error, a redirect, an answer that is not JSON                                   create-order-call.ts
//                                                                                              `failureCodeOf`, or
//                                                                                              502 SUPPLIER_ERROR
//       the client's refusal before sending for the host or the key          not_sent         424
//                                                                                              SUPPLIER_NOT_CONFIGURED
// No PKFare code or text leaves the adapter, and no error carries `error.supplier` (OBE-188: a PKFare source is
// Velexis's). A refusal that the client cannot have caused (an operation or path outside its table), or any error that
// is not the client's, is a defect and is thrown.
//
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: the table above (B041 `cancelled`), the public errors, the declaration left as it is, and the names of this
// file's exports.
import { AppError } from "@velexis/errors";
import type {
  CancelOrReleaseCall,
  CancelOrReleaseCallResult,
  CancelOrReleaseContext,
  CancelOrReleaseQuery,
  SupplyCallRecord,
} from "../../interface";
import { failureCodeOf } from "./create-order-call";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
} from "./pkfare.client";
import type { PkfareTargets } from "./targets";

/** CancelOrder's path of the recorded set (PKF-121). */
export const PKFARE_CANCEL_ORDER_PATH = "/json/cancel";

/** An outcome of Cancel or release that a code may give. */
type CodeOutcome = "cancelled" | "order_not_found" | "refused" | "unknown";

/** CancelOrder's codes (see the file header); every code that is not a row here is `unknown`. */
export const CANCEL_ORDER_CODES: Readonly<Record<string, CodeOutcome>> = Object.freeze({
  "0": "cancelled",
  B041: "cancelled",
  B010: "order_not_found",
  B037: "order_not_found",
  B009: "refused",
  B042: "refused",
});

/** The public error of each outcome but `cancelled` that a code gives. */
const CODE_ERRORS = Object.freeze({
  order_not_found: () => new AppError("NOT_FOUND", { message: "The order was not found at the supplier." }),
  refused: () => new AppError("SUPPLIER_REJECTED", { message: "The order cannot be cancelled now." }),
  unknown: () => new AppError("SUPPLIER_ERROR"),
});

/** The client's context of the cancellation: the call's ids and the booking's, and the engine's signal, never a body. */
function clientContextOf(context: CancelOrReleaseContext) {
  return {
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    searchId: context.searchId ?? null,
    staffId: context.staffId ?? null,
    signal: context.signal,
  };
}

/** The outcome of a CancelOrder answer that came (see the file header's table). */
function answerOf(answer: PkfareAnswer): CancelOrReleaseCallResult {
  const call: SupplyCallRecord = {
    supplierRequestId: answer.supplierRequestId,
    durationMs: answer.durationMs,
  };
  const code = answer.errorCode;
  const outcome: CodeOutcome =
    code !== null && Object.hasOwn(CANCEL_ORDER_CODES, code)
      ? (CANCEL_ORDER_CODES[code] ?? "unknown")
      : "unknown";
  return outcome === "cancelled" ? { outcome, call } : { outcome, error: CODE_ERRORS[outcome](), call };
}

/** The PKFare Cancel or release (see the file header). */
export class PkfareCancelOrderCall implements CancelOrReleaseCall {
  constructor(
    private readonly client: PkfareClient,
    private readonly targets: PkfareTargets,
  ) {}

  /** CancelOrder of the query's order, once (see the file header). */
  async cancel(
    context: CancelOrReleaseContext,
    query: CancelOrReleaseQuery,
  ): Promise<CancelOrReleaseCallResult> {
    let resolution: Awaited<ReturnType<PkfareTargets["target"]>>;
    try {
      resolution = await this.targets.target({
        tenantId: context.tenantId,
        environment: context.environment,
      });
    } catch (error) {
      if (error instanceof AppError) {
        return { outcome: "not_sent", error, call: null };
      }
      throw error;
    }
    if (!resolution.ok) {
      return { outcome: "not_sent", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
    }
    const cancel = { orderNum: query.supplierOrderRef };
    const request: PkfareRequest = {
      operation: "CancelOrder",
      path: PKFARE_CANCEL_ORDER_PATH,
      body: { cancel },
      recordedRequest: { cancel },
    };
    const started = performance.now();
    try {
      return answerOf(await this.client.call(resolution.target, request, clientContextOf(context)));
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        if (error.reason === "unknown_operation" || error.reason === "bad_path") {
          throw error;
        }
        return { outcome: "not_sent", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
      }
      if (!(error instanceof PkfareCallError)) {
        throw error;
      }
      const call: SupplyCallRecord | null =
        error.supplierRequestId === null
          ? null
          : {
              supplierRequestId: error.supplierRequestId,
              durationMs: Math.round(performance.now() - started),
            };
      return { outcome: "unknown", error: new AppError(failureCodeOf(error)), call };
    }
  }
}
