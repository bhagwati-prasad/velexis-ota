// The PKFare adapter's Create order (OBE-169 steps 2, 4, 5 and 6; multi-supplier plan §4.1, the row "Create order",
// §4.9 and §4.10, money rules 1 and 2, plan key BM7-03; ADR-0030 items 1, 4 and 5; OADR-0019 items 8 and 9; OADR-0020
// item 5): one PreciseBooking V8 of a claimed booking, for checkout.complete. The engine (src/supply/engine/) calls it
// through the adapter that the supply registry holds; no business module does. It replaces OBE-162's placeholder, which
// refused every order's placement with `422 offer_not_bookable` until this task (point 3 (k) of OBE-162's note of
// 2026-12-17). Like every file of the folder it imports no business module (X-060's rule 2).
//
//   - `placement`, asked before the claim: Velexis's contact of the configuration (A35; config.ts PKFARE_CONTACT_EMAIL
//     and PKFARE_CONTACT_PHONE, both needed), then the tenant's PKFare source that sells and its guarded host and
//     account (targets.ts); without either it throws `424 SUPPLIER_NOT_CONFIGURED`, which checkout.complete lists, so
//     nothing is claimed, sent or charged (a platform that cannot be read throws its `503`, as the target does). It
//     answers no connection and no office (PKFare has neither), and `pricesAgainBeforeOrder`: PKFare's price reference
//     is used once (PKF-024), so the completion prices the offer again before every order and the order consumes the
//     new reference once, before anything is sent (money rule 1; the interface's member, the lead's ruling (c) of the
//     block's note of 2026-12-22).
//   - `send`, once for a claimed booking whose order row and write-ahead the completion committed before (money rule 2,
//     bookings/booking-orchestrator.service.ts `recordSending`): the request of the pure step (precise-booking.ts) from
//     the consumed reference (the query's one offer, the re-priced offer's stored solution), the travellers and the
//     booking's reference, sent once through the client of OBE-159 (`/json/preciseBooking_V8`) with the call's ids and
//     the engine's signal, within the client's time-out of PreciseBooking (60 s, limits.ts); the client signs it, sends it
//     once and writes its `supplier_requests` row (the request and the answer as precise-booking.ts copies them, nothing
//     personal and no contact value). The outcome follows precise-booking.ts's code table, with what the client gives:
//       - not sent (nothing left the process): no contact or no target (`424 SUPPLIER_NOT_CONFIGURED`), a target that
//         cannot be read (its error), the client's refusal before sending for the host or the key
//         (`PkfareRequestRefused`, `424`), and a request that cannot be built or a refusal the client cannot have caused
//         (an operation or path outside its table), a defect of this process (`500 INTERNAL_ERROR`, no cause);
//       - unknown (the order may exist): a time-out, a reset, an HTTP error, a redirect or an answer that is not JSON
//         after the request left (`PkfareCallError`: `504 SUPPLIER_TIMEOUT` for a time-out or an HTTP 504,
//         `503 SUPPLIER_UNAVAILABLE` for a network error or an HTTP 502, 503 or 429, else `502 SUPPLIER_ERROR`), any
//         other error of the call (it may have left), and the table's `unknown` rows;
//       - rejected and created: the table's rows; `created` answers the neutral order.
//     It never throws (OBE-218: the engine reads a throw as `unknown`).
// The order number reaches the booking's order row through the completion (`supplier_order_ref`), never a log line.
//
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the contact checked before the target in `placement`, the target read there (so a tenant without a PKFare source that
// sells is refused before the claim), the public error of each not-sent and unknown case above, and the names of this
// file's exports. 2026-12-23: accepted with the owner's go for wave 93.
import { AppError, type ErrorCode } from "@velexis/errors";
import { PKFARE_CONTACT_PHONE_PATTERN } from "../../../config";
import type {
  CreateOrderCall,
  CreateOrderCallResult,
  CreateOrderContext,
  CreateOrderQuery,
  OrderPlacement,
  SupplyCallContext,
  SupplyCallRecord,
} from "../../interface";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
} from "./pkfare.client";
import {
  bookingRefusalOf,
  createdPkfareOrderOf,
  PKFARE_PRECISE_BOOKING_PATH,
  preciseBookingOf,
  recordedBookingData,
  type PkfareContact,
} from "./precise-booking";
import type { PkfareTargets } from "./targets";

/** The placement of every PKFare order: no connection or office, and the offer priced again before it (money rule 1). */
export const PKFARE_ORDER_PLACEMENT: OrderPlacement = Object.freeze({
  connectionId: null,
  queuingOfficeId: null,
  ownerOfficeId: null,
  pricesAgainBeforeOrder: true,
});

/**
 * Velexis's contact of the configuration (A35; see the file header), or `undefined` when either entry is missing or the
 * phone is not `+<country calling code> <number>`.
 */
export function pkfareContactOf(
  email: string | undefined,
  phone: string | undefined,
): PkfareContact | undefined {
  const parts = phone === undefined ? null : PKFARE_CONTACT_PHONE_PATTERN.exec(phone);
  const [, telCode, mobile] = parts ?? [];
  if (email === undefined || email === "" || telCode === undefined || mobile === undefined) {
    return undefined;
  }
  return Object.freeze({ email, telCode, mobile });
}

type NotCreated = Exclude<CreateOrderCallResult, { outcome: "created" }>;

/** Nothing left the process: `not_sent` with `error` and no call record. */
const notSent = (error: AppError): NotCreated => ({ outcome: "not_sent", error, call: null });

/** A defect of this process before anything left: `not_sent`, `500 INTERNAL_ERROR`, no cause (see the file header). */
const defect = (): NotCreated => notSent(new AppError("INTERNAL_ERROR"));

/**
 * The public error of a call that left and failed (see the file header); since OBE-170 check-payable-call.ts and
 * cancel-order-call.ts read their failures by it too.
 */
export function failureCodeOf(error: PkfareCallError): ErrorCode {
  if (error.kind === "timeout" || (error.kind === "http" && error.status === 504)) {
    return "SUPPLIER_TIMEOUT";
  }
  if (
    error.kind === "network" ||
    (error.kind === "http" && (error.status === 502 || error.status === 503 || error.status === 429))
  ) {
    return "SUPPLIER_UNAVAILABLE";
  }
  return "SUPPLIER_ERROR";
}

/** The error of an answer with code `0` that cannot be read into an order (see the file header). */
function unreadableOrderError(): AppError {
  return new AppError("SUPPLIER_ERROR", {
    message: "The supplier created the order, but its answer cannot be read.",
  });
}

/** The client's context of the order: the call's ids and the booking's, and the engine's signal, never a body. */
function clientContextOf(context: CreateOrderContext) {
  return {
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    searchId: context.searchId ?? null,
    staffId: context.staffId ?? null,
    signal: context.signal,
  };
}

/** The PKFare Create order (see the file header). */
export class PkfareCreateOrderCall implements CreateOrderCall {
  constructor(
    private readonly client: PkfareClient,
    private readonly targets: PkfareTargets,
    private readonly contact: PkfareContact | undefined,
  ) {}

  /**
   * Where PKFare places the tenant's orders: nowhere of its own, after the contact and the target are checked, with the
   * offer priced again before the order (see the file header).
   */
  async placement(context: SupplyCallContext): Promise<OrderPlacement> {
    if (this.contact === undefined) {
      throw new AppError("SUPPLIER_NOT_CONFIGURED");
    }
    const resolution = await this.targets.target({
      tenantId: context.tenantId,
      environment: context.environment,
    });
    if (!resolution.ok) {
      throw new AppError("SUPPLIER_NOT_CONFIGURED");
    }
    return PKFARE_ORDER_PLACEMENT;
  }

  /** PreciseBooking of the claimed booking, once; never throws (see the file header). */
  async send(context: CreateOrderContext, query: CreateOrderQuery): Promise<CreateOrderCallResult> {
    if (this.contact === undefined) {
      return notSent(new AppError("SUPPLIER_NOT_CONFIGURED"));
    }
    let request: PkfareRequest;
    try {
      const prepared = preciseBookingOf(query, this.contact);
      if (prepared.kind !== "prepared") {
        return defect();
      }
      request = {
        operation: "PreciseBooking",
        path: PKFARE_PRECISE_BOOKING_PATH,
        body: { booking: prepared.request.booking },
        // The request as sent, without anything personal or a contact value (precise-booking.ts).
        recordedRequest: prepared.recorded,
        recordData: recordedBookingData,
      };
    } catch {
      return defect();
    }
    let resolution: Awaited<ReturnType<PkfareTargets["target"]>>;
    try {
      resolution = await this.targets.target({
        tenantId: context.tenantId,
        environment: context.environment,
      });
    } catch (error) {
      return error instanceof AppError ? notSent(error) : defect();
    }
    if (!resolution.ok) {
      return notSent(new AppError("SUPPLIER_NOT_CONFIGURED"));
    }
    const started = performance.now();
    let answer: PkfareAnswer;
    try {
      answer = await this.client.call(resolution.target, request, clientContextOf(context));
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        return error.reason === "unknown_operation" || error.reason === "bad_path"
          ? defect()
          : notSent(new AppError("SUPPLIER_NOT_CONFIGURED"));
      }
      const call: SupplyCallRecord | null =
        error instanceof PkfareCallError && error.supplierRequestId !== null
          ? {
              supplierRequestId: error.supplierRequestId,
              durationMs: Math.round(performance.now() - started),
            }
          : null;
      return {
        outcome: "unknown",
        error: new AppError(error instanceof PkfareCallError ? failureCodeOf(error) : "SUPPLIER_ERROR"),
        call,
      };
    }
    return answerOf(answer);
  }
}

/** The outcome of a PreciseBooking answer that came (see precise-booking.ts's table); never throws. */
function answerOf(answer: PkfareAnswer): CreateOrderCallResult {
  const call: SupplyCallRecord = {
    supplierRequestId: answer.supplierRequestId,
    durationMs: answer.durationMs,
  };
  if (answer.errorCode !== "0") {
    const refusal = bookingRefusalOf(answer.errorCode);
    return { outcome: refusal.outcome, error: new AppError(refusal.code), call };
  }
  let order: ReturnType<typeof createdPkfareOrderOf>;
  try {
    order = createdPkfareOrderOf(answer.data);
  } catch {
    order = undefined;
  }
  return order === undefined
    ? { outcome: "unknown", error: unreadableOrderError(), unreadable: true, call }
    : { outcome: "created", order, call };
}
