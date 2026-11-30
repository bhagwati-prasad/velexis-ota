// Where a booking's cancellation stands, from its rows (OBE-049; FIX-W28-CANCEL): the events a cancellation writes
// (`booking_events`), the flag of a Flight Order Management DELETE without an answer and what it held, the state of a
// live booking's cancellation (none, undecided, not applied, a request waiting for the staff), and the facts the
// `cancellation` block of bookings.get and console.bookings.get is built from (bookings.mapper.ts `cancellationOf`).
// cancellation.service.ts writes these events and decides with the same state; it re-exports what it always exported.
//
// The reads are tenant queries that take the `tenantTx` transaction first and never name a tenant schema, like every
// tenant repository; the rest is pure.
//
// The hold of the ticketing claims (lead decision (1) of 2026-10-27, FIX-W31-OTA, OADR-0014 point 6): the ticketing job
// (ticketing.service.ts `claimSkip`, reason `cancellation_pending`) and console.bookings.issue (`409
// BOOKING_NOT_MODIFIABLE`, `details.reason = cancellation_pending`) leave a booking alone from the commit of a
// cancellation's claim until its outcome is recorded (`bookings.cancellation_claimed_at`, tenant migration 0005,
// fresh for CANCELLATION_CLAIM_TTL_MS) and while its cancellation state is `undecided` (`cancellationHoldOf`), so no
// Flight Order Issue goes to an order whose DELETE may have removed it. Since FIX-W32-OTA (lead decision (1a) of
// 2026-10-28) checkout.complete's own issuance (booking-orchestrator.service.ts `issue`) is the third claim that
// respects it: under the hold it leaves the issuance to the job (`cancellationHoldFactsOf`).
//
// The money facts of a cancelled booking (`CancellationFacts.payments`): the payments its `booking.cancelled` event
// names, the authorisation voided after the commit (`voidPaymentId`) and the authorisation the cancellation captured
// the kept amount of (`capturePaymentId`, lead decision (1) of 2026-10-23, second batch): their status, and for the
// capture whether the payments queue's retry gave up on it (`payment.capture_failed` with `final`, which handed it to
// the staff). bookings.mapper.ts reads `refundStatus` from them.
import { sql } from "@velexis/db";
import type { ContextActor } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type { CancellationMode, RefundEstimate } from "./cancellation-mode";
import { AMADEUS_SUPPLIER, hasSupplierOrderSql } from "./supplier-order";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The booking events of a cancellation. */
export const CANCELLATION_EVENTS = Object.freeze({
  /** Customer-visible: the booking was cancelled (OrderRecorder.event asks for the cancelled itinerary). */
  cancelled: "booking.cancelled",
  /** Customer-visible: the cancellation was handed to the staff (`request_only`, a refusal). */
  requested: "booking.cancellation_requested",
  /** Staff-only: Flight Order Management DELETE got no answer that decides it; the flag the worker checks. */
  timeout: "booking.cancellation_timeout",
  /** Staff-only: the worker found the order still active after a DELETE without an answer. */
  notApplied: "booking.cancellation_not_applied",
  /** Staff-only: still undecided at the deadline; the staff decide. */
  manualReview: "booking.cancellation_manual_review",
} as const);

/** The event types of a live booking's cancellation state (CANCELLATION_EVENTS but `cancelled`). */
export const CANCELLATION_STATE_EVENTS: readonly string[] = Object.freeze([
  CANCELLATION_EVENTS.requested,
  CANCELLATION_EVENTS.timeout,
  CANCELLATION_EVENTS.notApplied,
  CANCELLATION_EVENTS.manualReview,
]);

/** The payment event the payments queue writes when its capture of a cancellation's kept amount gives up. */
export const CAPTURE_FAILED_EVENT = "payment.capture_failed";

/** A booking event of a cancellation, newest first. */
export interface CancellationEventRow {
  readonly type: string;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly data: unknown;
  readonly createdAt: Date;
}

/** What a cancellation flag (the `booking.cancellation_timeout` event) holds: the request, to decide it later. */
export interface CancellationFlag {
  readonly mode: CancellationMode;
  readonly reasonCode: string;
  readonly comment: string | null;
  readonly estimate: RefundEstimate;
  readonly currency: string;
  readonly requestedAt: string;
  readonly until: string;
  readonly actor: ContextActor;
  readonly requestId: string;
  /** Who asked: the customer (bookings.cancel), or the staff (console.bookings.cancel, OBE-063: data `cancelledBy`). */
  readonly cancelledBy: "customer" | "staff";
}

/** The flag of `row`, or `undefined` when its data cannot be read. */
export function flagOf(row: CancellationEventRow): CancellationFlag | undefined {
  const data = isRecord(row.data) ? row.data : {};
  const estimate = isRecord(data["estimate"]) ? data["estimate"] : {};
  const amounts = ["amountPaid", "estimatedRefund", "penalty", "otaFee"].map((key) => text(estimate[key]));
  const actor = isRecord(data["actor"]) ? data["actor"] : {};
  const mode = data["mode"];
  if (
    (mode !== "release" && mode !== "void") ||
    typeof data["reasonCode"] !== "string" ||
    typeof data["until"] !== "string" ||
    typeof data["currency"] !== "string" ||
    amounts.some((amount) => amount === undefined || !/^\d+(?:\.\d+)?$/.test(amount))
  ) {
    return undefined;
  }
  const [amountPaid, estimatedRefund, penalty, otaFee] = amounts as [string, string, string, string];
  const actorType = actor["type"];
  return {
    mode,
    reasonCode: data["reasonCode"],
    comment: text(data["comment"]) ?? null,
    estimate: { amountPaid, estimatedRefund, penalty, otaFee },
    currency: data["currency"],
    requestedAt: text(data["requestedAt"]) ?? data["until"],
    until: data["until"],
    actor: {
      type: actorType === "customer" || actorType === "guest" ? actorType : "system",
      id: text(actor["id"]) ?? null,
    },
    requestId: text(data["requestId"]) ?? "unknown",
    cancelledBy: data["cancelledBy"] === "staff" ? "staff" : "customer",
  };
}

/** Where a booking's cancellation stands, from its events (newest first). */
export type CancellationState =
  | { readonly kind: "none" }
  /** A DELETE without an answer, not decided yet. */
  | { readonly kind: "undecided"; readonly flag: CancellationFlag; readonly flaggedAt: Date }
  /** The worker found the order still active after the DELETE without an answer. */
  | { readonly kind: "not_applied" }
  /** A cancellation request waits for the staff (`event` is its `booking.cancellation_requested`). */
  | { readonly kind: "requested"; readonly event?: CancellationEventRow };

/** The state of a live booking's cancellation (see CancellationState); the events newest first. */
export function cancellationStateOf(events: readonly CancellationEventRow[]): CancellationState {
  const latest = events[0];
  if (latest === undefined) {
    return { kind: "none" };
  }
  if (latest.type === CANCELLATION_EVENTS.requested) {
    return { kind: "requested", event: latest };
  }
  if (latest.type === CANCELLATION_EVENTS.notApplied) {
    return { kind: "not_applied" };
  }
  if (latest.type === CANCELLATION_EVENTS.timeout || latest.type === CANCELLATION_EVENTS.manualReview) {
    const flagRow = events.find((event) => event.type === CANCELLATION_EVENTS.timeout);
    const flag = flagRow === undefined ? undefined : flagOf(flagRow);
    return flag === undefined || flagRow === undefined
      ? { kind: "none" }
      : { kind: "undecided", flag, flaggedAt: flagRow.createdAt };
  }
  return { kind: "none" };
}

/**
 * Whether a cancellation of the live booking is undecided, waits for the staff, or has its Flight Order Management
 * DELETE in flight (`claimPending`: another cancellation's fresh claim, `cancellationClaimPendingOf`): no second one
 * until it is settled. bookings.cancel refuses each with `409 BOOKING_NOT_MODIFIABLE`, `details.reason = "pending"`,
 * and bookings.quoteCancellation and canCancel show the same refusal (FIX-W33-OTA, lead decision (1e) of 2026-10-29),
 * so no screen offers a cancellation that the cancellation refuses.
 */
export function cancellationPendingOf(facts: {
  readonly state: CancellationState;
  readonly claimPending: boolean;
}): boolean {
  return facts.state.kind === "undecided" || facts.state.kind === "requested" || facts.claimPending;
}

/**
 * The same for a staff cancellation (console.bookings.cancel `staffCheck`, OBE-063), which the console's canCancel shows
 * (FIX-W33-OTA): since lead decision (2c) of 2026-10-31 (FIX-W37-OTA) the very refusal of a customer's cancellation
 * (`cancellationPendingOf`): an undecided cancellation, another cancellation's fresh claim, and a cancellation request
 * waiting for the staff (the customer's, or a staff member's own `request_only` request), so no second request to the
 * airline, traveller e-mail or staff alert is ever recorded. Until then console.bookings.cancel finished a request
 * waiting for the staff.
 */
export function staffCancellationPendingOf(facts: {
  readonly state: CancellationState;
  readonly claimPending: boolean;
}): boolean {
  return cancellationPendingOf(facts);
}

// ---- The ticketing claims and an undecided cancellation (FIX-W31-OTA) ---------------------------------------------

/**
 * How long a cancellation's claim (`bookings.cancellation_claimed_at`, written by T1 of bookings.cancel and
 * console.bookings.cancel) holds the ticketing claims back at most: the ticketing claim's own 5 minutes
 * (ticketing.service.ts TICKETING_CLAIM_TTL_MS, which holds a cancellation back as long). A request that died while
 * its DELETE was in flight leaves the column behind; past this age it holds nothing back, and the next ticketing
 * attempt starts with its resync GET, which finds an order the DELETE removed (a failed attempt, never an issuance).
 */
export const CANCELLATION_CLAIM_TTL_MS = 5 * 60_000;

/** What the ticketing claims read of a booking's cancellation, under the booking's lock. */
export interface CancellationHoldFacts {
  /** `bookings.cancellation_claimed_at`: a cancellation's claim whose outcome is not recorded yet. */
  readonly cancellationClaimedAt: Date | null;
  /** The booking's cancellation state is `undecided` (cancellationStateOf: a DELETE without an answer). */
  readonly cancellationUndecided: boolean;
}

/** Why the ticketing claims leave a booking alone: a cancellation's DELETE in flight, or one without an answer. */
export type CancellationHold = "claimed" | "undecided";

/** Whether a cancellation's claim (`bookings.cancellation_claimed_at`) is fresh at `now`. */
export function cancellationClaimFresh(claimedAt: Date | null, now: Date): boolean {
  return claimedAt !== null && now.getTime() - claimedAt.getTime() <= CANCELLATION_CLAIM_TTL_MS;
}

/**
 * Whether a cancellation holds the ticketing claims back (lead decision (1) of 2026-10-27, FIX-W31-OTA, OADR-0014
 * point 6): from the commit of a cancellation's claim (T1) until its outcome is recorded (`claimed`: the column is
 * fresh), and while a DELETE without an answer is undecided (`undecided`: the flag, then the staff's review of one the
 * worker could not read, which only the staff settle). `undefined` when nothing holds it.
 */
export function cancellationHoldOf(facts: CancellationHoldFacts, now: Date): CancellationHold | undefined {
  if (facts.cancellationUndecided) {
    return "undecided";
  }
  return cancellationClaimFresh(facts.cancellationClaimedAt, now) ? "claimed" : undefined;
}

/**
 * `bookings.cancellation_claimed_at` of the booking (a cancellation's claim whose outcome is not recorded yet), or
 * `null`; read in a statement of its own, so after the caller's lock in T1 it holds what another cancellation's T1
 * committed.
 */
export async function cancellationClaimedAtOf(
  trx: TenantTransaction,
  bookingId: string,
): Promise<Date | null> {
  const row = await trx
    .selectFrom("bookings")
    .select("cancellation_claimed_at as claimedAt")
    .where("id", "=", bookingId)
    .executeTakeFirst();
  return row?.claimedAt ?? null;
}

/**
 * Whether another cancellation's claim of the booking is fresh at `now` (its DELETE in flight, its outcome not recorded:
 * FIX-W32-OTA, lead decision (1b) of 2026-10-28). The one check of bookings.cancel and console.bookings.cancel
 * (cancellation.service.ts `refuseWhileClaimed`), of bookings.quoteCancellation and of the facts canCancel is built
 * from (`cancellationFactsOf`; FIX-W33-OTA, lead decision (1e) of 2026-10-29).
 */
export async function cancellationClaimPendingOf(
  trx: TenantTransaction,
  bookingId: string,
  now: Date,
): Promise<boolean> {
  return cancellationClaimFresh(await cancellationClaimedAtOf(trx, bookingId), now);
}

/** Whether the booking's cancellation state is `undecided` (its events read in `trx`, after the booking's lock). */
export async function cancellationUndecidedOf(trx: TenantTransaction, bookingId: string): Promise<boolean> {
  return cancellationStateOf(await cancellationEventsOf(trx, bookingId)).kind === "undecided";
}

/**
 * What a hold of the booking's cancellation is read from (CancellationHoldFacts), in statements after the caller's
 * lock of the booking, so they hold what a cancellation whose claim or outcome it waited for committed (FIX-W32-OTA:
 * checkout.complete's own issuance, which locks the booking `FOR UPDATE`, as the ticketing job reads its row).
 */
export async function cancellationHoldFactsOf(
  trx: TenantTransaction,
  bookingId: string,
): Promise<CancellationHoldFacts> {
  return {
    cancellationClaimedAt: await cancellationClaimedAtOf(trx, bookingId),
    cancellationUndecided: await cancellationUndecidedOf(trx, bookingId),
  };
}

// ---- Reads -------------------------------------------------------------------------------------------------------

/** The events of a cancellation's state (CANCELLATION_STATE_EVENTS), newest first, at most 50. */
export async function cancellationEventsOf(
  trx: TenantTransaction,
  bookingId: string,
): Promise<CancellationEventRow[]> {
  return await trx
    .selectFrom("booking_events")
    .select(["type", "actor_type as actorType", "actor_id as actorId", "data", "created_at as createdAt"])
    .where("booking_id", "=", bookingId)
    .where("type", "in", [...CANCELLATION_STATE_EVENTS])
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(50)
    .execute();
}

/** The newest `booking.cancelled` event of the booking, or `undefined`. */
export async function cancelledEventOf(
  trx: TenantTransaction,
  bookingId: string,
): Promise<CancellationEventRow | undefined> {
  return await trx
    .selectFrom("booking_events")
    .select(["type", "actor_type as actorType", "actor_id as actorId", "data", "created_at as createdAt"])
    .where("booking_id", "=", bookingId)
    .where("type", "=", CANCELLATION_EVENTS.cancelled)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .executeTakeFirst();
}

/** A payment a cancellation's money step acted on, as the `cancellation` block reads it. */
export interface CancellationPaymentFact {
  /** `payments.status`. */
  readonly status: string;
  /** The payments queue gave up capturing the kept amount and alerted the staff (`payment.capture_failed`, `final`). */
  readonly captureReviewed: boolean;
}

/** What the `cancellation` block of a booking is built from besides its row, its tickets and its refunds. */
export interface CancellationFacts {
  /** The newest `booking.cancelled` event. */
  readonly cancelled: CancellationEventRow | undefined;
  /** The state of a live booking's cancellation. */
  readonly state: CancellationState;
  /** Another cancellation's claim is fresh: its DELETE is in flight (`cancellationClaimPendingOf`, FIX-W33-OTA). */
  readonly claimPending: boolean;
  /** The payments the `booking.cancelled` event names (`voidPaymentId`, `capturePaymentId`), by id. */
  readonly payments: ReadonlyMap<string, CancellationPaymentFact>;
}

/** The ids of the payments a `booking.cancelled` event names. */
function namedPaymentIds(event: CancellationEventRow | undefined): string[] {
  const data = isRecord(event?.data) ? event.data : {};
  return [text(data["voidPaymentId"]), text(data["capturePaymentId"])].filter(
    (id): id is string => id !== undefined,
  );
}

/** The facts of the booking's `cancellation` block and of its canCancel (see the file header), read in `trx` at `now`. */
export async function cancellationFactsOf(
  trx: TenantTransaction,
  bookingId: string,
  now: Date,
): Promise<CancellationFacts> {
  const cancelled = await cancelledEventOf(trx, bookingId);
  const state = cancellationStateOf(await cancellationEventsOf(trx, bookingId));
  const claimPending = await cancellationClaimPendingOf(trx, bookingId, now);
  const payments = new Map<string, CancellationPaymentFact>();
  for (const id of namedPaymentIds(cancelled)) {
    const row = await trx
      .selectFrom("payments")
      .select("status")
      .where("id", "=", id)
      .where("booking_id", "=", bookingId)
      .executeTakeFirst();
    if (row === undefined) {
      continue;
    }
    const reviewed =
      row.status === "authorized" &&
      (await trx
        .selectFrom("payment_events")
        .select("id")
        .where("payment_id", "=", id)
        .where("type", "=", CAPTURE_FAILED_EVENT)
        .where(sql<string>`payload ->> 'final'`, "=", "true")
        .executeTakeFirst()) !== undefined;
    payments.set(id, { status: row.status, captureReviewed: reviewed });
  }
  return { cancelled, state, claimPending, payments };
}

/**
 * The suppliers whose bookings the cancellation check decides (OBE-126; multi-supplier plan §4.9, "Each background job
 * query names the supplier it serves"): Amadeus alone, as the check reads the order with Flight Order Management. The
 * reconcile scan's sweep of lost checks (`undecidedFlags`) selects the bookings of these suppliers only; a booking of
 * any other supplier, or of a supplier without a registered adapter, is never returned (REGISTERED_SUPPLIERS of
 * supply-registry.ts; the reconcile scan reports the latter). Proposed (lead), made after the owner's go for wave 74
 * and named in the wave's report, where the owner may change it: the constant's name and the sweep's `suppliers`
 * option. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
 */
export const CANCELLATION_CHECK_SUPPLIERS: readonly string[] = Object.freeze([AMADEUS_SUPPLIER]);

/** A live booking whose cancellation flag is still undecided (the reconcile scan's sweep of lost checks). */
export interface UndecidedFlagRow {
  readonly bookingId: string;
  /** The flag's deadline (`data.until`), the `<deadline>` of its check jobs' ids. */
  readonly until: Date;
}

/**
 * The live bookings of `window.suppliers` (CANCELLATION_CHECK_SUPPLIERS by default, a query parameter; OBE-126) with a
 * supplier order (supplier-order.ts `hasSupplierOrderSql`) whose newest cancellation event is a flag
 * (`booking.cancellation_timeout`) written at `flaggedBefore` or earlier, of the bookings changed since `changedSince`
 * (the claim of a cancellation bumps the booking before its flag, so a flag of that window has its booking in it), the
 * oldest flag first, at most `limit`. A flag the staff were handed (`booking.cancellation_manual_review`) or that a
 * check decided is not one of them. Read without a lock: the check job claims the booking itself.
 */
export async function undecidedFlags(
  trx: TenantTransaction,
  window: {
    readonly changedSince: Date;
    readonly flaggedBefore: Date;
    readonly limit: number;
    readonly suppliers?: readonly string[];
  },
): Promise<UndecidedFlagRow[]> {
  const suppliers = [...(window.suppliers ?? CANCELLATION_CHECK_SUPPLIERS)];
  const { rows } = await sql<{ bookingId: string; until: string | null }>`
    SELECT b.id AS "bookingId", e.data ->> 'until' AS until
    FROM bookings b
    CROSS JOIN LATERAL (
      SELECT type, data, created_at, id FROM booking_events
      WHERE booking_id = b.id AND type IN (${sql.join([...CANCELLATION_STATE_EVENTS])})
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    ) e
    WHERE b.status IN ('confirmed', 'ticketed', 'partially_ticketed')
      AND b.supplier = ANY(${suppliers}::text[])
      AND ${hasSupplierOrderSql("b")}
      AND b.updated_at >= ${window.changedSince}
      AND e.type = ${CANCELLATION_EVENTS.timeout}
      AND e.created_at <= ${window.flaggedBefore}
    ORDER BY e.created_at, b.id
    LIMIT ${window.limit}`.execute(trx);
  return rows.flatMap((row) => {
    const until = row.until === null ? Number.NaN : Date.parse(row.until);
    return Number.isNaN(until) ? [] : [{ bookingId: row.bookingId, until: new Date(until) }];
  });
}
