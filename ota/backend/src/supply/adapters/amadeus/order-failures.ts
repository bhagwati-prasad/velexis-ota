// How an Amadeus order call failed (OBE-136, its step 2; multi-supplier plan §4.1, its first bullet: "The Amadeus adapter
// keeps today's `createFailureKind` unchanged"; OADR-0003 points 7 and 9). Two classifications of a failed call, moved
// here unchanged from the business code, so that the adapter classifies its own failures (plan §4.1, plan key E3-13):
//   - `createFailureKind`, with the two sets it reads, from bookings/booking-orchestrator.service.ts: how a Flight
//     Create Orders call failed (`rejected`, `not_sent`, `unknown`), which the adapter's Create order call
//     (create-order-call.ts) reads into the outcomes of the interface since OBE-128 (2026-12-07; until then the
//     orchestrator asked it for its own call); the orchestrator keeps its import and re-exports it, with its type, for
//     the business files that read it (booking-changes.service.ts, console/console-booking-actions.service.ts) until
//     the task that takes the orchestrator's last adapter import away (OBE-130 or OBE-132; X-060's list in
//     eslint.config.mjs);
//   - `deleteFailureOf` and `DeleteOutcome`, from bookings/cancellation.service.ts: how a Flight Order Management DELETE
//     ended, which the adapter's Cancel or release call (cancel-order-call.ts) reads into the outcomes of the interface.
// Like every file of the folder it imports no business module (X-060 step 2): only `@velexis/errors` and the folder's
// error mapper. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner
// may change it: this file and its name. 2026-12-01: accepted with the owner's go for wave 78.
import { AppError, isAppError } from "@velexis/errors";
import { AmadeusCallError } from "./error-mapper";

/**
 * The codes of an Amadeus `4xx` answer that refused the order as a business decision (error-mapper.ts): Amadeus
 * processed the request and did not create the order, so the authorisation is voided (step 2). A `5xx` is never one
 * of them, whatever its code (OADR-0003: the order may exist).
 */
const REJECTION_CODES: ReadonlySet<string> = new Set([
  "SOLD_OUT",
  "PRICE_CHANGED",
  "TRAVELER_DATA_INVALID",
  "SUPPLIER_REJECTED",
  "TICKETING_FAILED",
  "PAYMENT_DECLINED",
  "VERSION_CONFLICT",
]);

/**
 * The socket and TLS errors of a connection that was never made (the name, the address or the certificate failed):
 * the request cannot have reached Amadeus. Any other network error may have cut an answer off.
 */
const NOT_CONNECTED_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** How a Flight Create Orders call failed (step 2). */
export type CreateFailureKind = "rejected" | "not_sent" | "unknown";

/**
 * How a Flight Create Orders call failed (OADR-0003: only an answer that proves the order was not created may fail
 * the booking). Only an error whose cause is the order call's own AmadeusCallError says anything about the order:
 *   - no answer: a connection never made (NOT_CONNECTED_CODES) did not reach Amadeus (`not_sent`); a timeout, a reset
 *     or any other network error may have created the order (`unknown`);
 *   - an Amadeus `4xx`: a business refusal of REJECTION_CODES did not create it (`rejected`); a `401`, `403` or `429`
 *     refused the request before processing it (`not_sent`);
 *   - anything else (a `5xx`, 500, 502, 503 and 504 included, an answer that is not JSON, another status): the order
 *     may exist (`unknown`).
 * Every other error was raised before the request left this process (the token request, the rate limiter, the
 * office checks, a bug): `not_sent`.
 */
export function createFailureKind(error: unknown): CreateFailureKind {
  if (!(error instanceof AppError) || !(error.cause instanceof AmadeusCallError)) {
    return "not_sent";
  }
  const cause = error.cause;
  const status = cause.httpStatus;
  if (status === undefined) {
    const notConnected =
      cause.outcome === "network_error" && cause.code !== undefined && NOT_CONNECTED_CODES.has(cause.code);
    return notConnected ? "not_sent" : "unknown";
  }
  if (status >= 400 && status < 500) {
    return REJECTION_CODES.has(error.code) ? "rejected" : "not_sent";
  }
  return "unknown";
}

/** How a Flight Order Management DELETE ended (see the file header). */
export type DeleteOutcome =
  | { readonly kind: "cancelled"; readonly supplierRequestId: string | null }
  | { readonly kind: "order_not_found" }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "version_conflict"; readonly error: unknown }
  | { readonly kind: "not_sent"; readonly error: unknown }
  | { readonly kind: "unknown"; readonly error: unknown };

/** The outcome of a DELETE that failed with `error` (OADR-0003 point 9, applied to a cancellation). */
export function deleteFailureOf(error: unknown): DeleteOutcome {
  if (isAppError(error) && error.cause instanceof AmadeusCallError && error.cause.httpStatus === 404) {
    return { kind: "order_not_found" };
  }
  if (isAppError(error) && error.code === "VERSION_CONFLICT") {
    return { kind: "version_conflict", error };
  }
  const kind = createFailureKind(error);
  if (kind === "rejected") {
    return { kind: "refused", code: isAppError(error) ? error.code : "SUPPLIER_REJECTED" };
  }
  return kind === "not_sent" ? { kind: "not_sent", error } : { kind: "unknown", error };
}
