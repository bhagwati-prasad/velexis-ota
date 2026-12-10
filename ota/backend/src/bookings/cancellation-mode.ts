// What cancelling a booking now would do (OBE-049; ota/docs/flows/change-and-cancel.md §3 steps 3 and 5, OADR-0005
// point 7): the mode of bookings.quoteCancellation and bookings.cancel and the customer's refund estimate. Pure: no
// I/O, no clock (the caller passes `now`), money as decimal strings computed with decimal.js (conventions §1).
//
// Modes, the first that applies:
//
//   not_allowed    the booking's `canCancel` is false (allowed-actions.ts, the same rule the storefront shows):
//                  `cancelled`, `flown` (a segment flown or departed, even while a later flight has not landed) and
//                  `too_close_to_departure` (3 hours or less before the first departure), both from the one departure
//                  rule `cancelDepartureReasonOf` (FIX-W30-OTA), `disabled_by_ota` (self-service cancellation off in the
//                  storefront settings), and `pending` for a booking that is not live (`pending`, `failed`) or has no
//                  Amadeus order yet, or (OBE-156) while a ticketing request of its source is between its write-ahead
//                  and its final status (`ticketingInFlight`: the booking is being finalised)
//   release        nothing is ticketed: no ticket that still holds a seat (every stored ticket `VOID` or `REFUNDED`,
//                  or none) and a ticketing state that does not say otherwise; Flight Order Management DELETE cancels
//                  the order
//   void           every ticket that holds a seat was issued today in the OTA's time zone
//                  (`storefront_settings.time_zone`): DELETE voids them; `voidDeadlineAt` is the next midnight there
//   request_only   anything else: a ticket issued before today (outside the void window), a ticket whose issue time
//                  is unknown, or a ticketing state `issued`/`partially_issued` without stored tickets. The MVP has no
//                  automatic airline refund: the request goes to the staff
//
// The last three rows read the stored tickets alone (`supplierModeOf`, no Amadeus call): console.bookings.get answers
// them as `cancellationMode` for a booking console.bookings.cancel accepts (console-bookings.mapper.ts
// `consoleCancellationModeOf`), so the OTA admin's cancel dialog and the API decide a same-day void by one clock, the
// OTA's `storefront_settings.time_zone` (lead decision (2a) of 2026-10-30, FIX-W35-OTA).
//
// Refund estimate (release and void): what the money step gives back of the booking's payment.
//
//   Stripe, captured     what can still be refunded (captured − refunded − refunds in flight), less what the OTA
//                        keeps: the booking's non-refundable fees (`fee_rules.refundable = false` when it was priced,
//                        from the priced offer's snapshot: `keptFeesOf`), the `cancellation` fees of the engine on the
//                        booking total (OADR-0005 point 7) and the payment's card fee unless its line is refundable
//                        (`keptCardFee`, lead decision (2) of 2026-10-23, second batch: card-fees.ts `keptCardFeeOf`;
//                        the Amadeus credit-card fee is never refundable), never below zero
//   Stripe, authorised   the same split of the authorisation (lead decision (1) of 2026-10-23, second batch): the money
//                        step captures the amount kept and Stripe releases the rest, which is the refund; only a kept
//                        amount of zero voids the authorisation (everything back)
//   airline card         what the airline charged: a void reverses its charge (no OTA fee in net pricing; the OTA
//                        holds no money it could keep)
//   none                 0
//
// `request_only` and `not_allowed` estimate 0: the staff decide the refund of a request (flow §3 step 6). Every amount
// has the currency's minor units; the airline penalty of release and void is 0.
//
// The source's capability (OBE-136, its step 5; multi-supplier plan §4.2, the row "Cancel, void, refund, change", and
// §4.12; OADR-0019 item 9). The three rows `release`, `void` and `request_only` above are the order state; the
// declaration of the booking's source (`servicing`, read through the engine or the registry by the booking's
// `supplier`) then decides whether the cancellation is sent (`servicedModeOf`, applied by `supplierModeOf`, so the
// quote, the staff cancellation's step and console.bookings.get's `cancellationMode` follow one rule):
//
//   order state    operation the supplier is asked for    by API    by request, none, or no declaration
//   release        `cancel`                                release   request_only
//   void           `void`                                  void      request_only
//   request_only   (none: a request for the staff)         request_only
//
// "By API" keeps today's rule (`release`, `void` on the day of issue, else `request_only`); "by request" and a missing
// capability give `request_only`, and nothing is sent: the request goes to the staff as today's `request_only` does.
// The plan's assumption A8 is not accepted: this builds only its capability part, not its request and case (the
// block's note of 2026-11-30). Amadeus declares `cancel` and `void` by API, so its modes are today's. No supplier's
// name is tested. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the
// owner may change it: the operation of each mode (`release` asks `cancel`, `void` asks `void`, so an order without a
// ticket of a source whose `cancel` is not by API is a request too, by the plan's column "When missing"), `null` for a
// booking whose supplier has no declaration (it counts as a missing capability, as does a `servicing` left out of
// cancellationModeOf's input), and the names `servicedModeOf`, `MODE_OPERATIONS` and `servicing` of the inputs.
// 2026-12-01: accepted with the owner's go for wave 78.
import type { components } from "@velexis/api-types";
import { knownTimeZoneOr } from "../common/time-zones";
import { Money, type MoneyValue } from "../pricing/pricing.types";
import { distribute } from "../shopping/offers.mapper";
import type { ServiceOperation, ServicingCapability } from "../supply/interface";
import { allowedActionsOf, type ActionSegment } from "./allowed-actions";
import { hasSupplierOrder, supplierOrderColumnsOf, type SupplierOrderColumns } from "./supplier-order";

type Schemas = components["schemas"];

/** CancellationQuote.mode as the MVP computes it (no automatic `refund` mode: scope.md §3.3). */
export type CancellationMode = Extract<
  Schemas["CancellationQuote"]["mode"],
  "release" | "void" | "request_only" | "not_allowed"
>;

/** CancellationQuote.notAllowedReason. */
export type NotAllowedReason = NonNullable<Schemas["CancellationQuote"]["notAllowedReason"]>;

/** The modes in which bookings.cancel calls Flight Order Management DELETE. */
export const DELETE_MODES: ReadonlySet<CancellationMode> = new Set<CancellationMode>(["release", "void"]);

/** Ticket statuses (Amadeus `documentStatus`) of a ticket that no longer holds a seat or money. */
export const SETTLED_TICKET_STATUSES: ReadonlySet<string> = new Set(["VOID", "REFUNDED"]);

/** Ticketing states that say the booking has tickets, whatever `booking_tickets` holds. */
const TICKETED_STATES: ReadonlySet<string> = new Set(["issued", "partially_issued"]);

const NOT_ALLOWED_REASONS: ReadonlySet<string> = new Set<NotAllowedReason>([
  "cancelled",
  "flown",
  "pending",
  "disabled_by_ota",
  "too_close_to_departure",
]);

/** A stored ticket as the mode reads it. */
export interface ModeTicket {
  readonly status: string;
  /** When it was issued (`booking_tickets.issued_at`), `null` when unknown. */
  readonly issuedAt: Date | null;
}

/** What the mode reads of a booking: with the columns of its supplier order (`hasSupplierOrder`). */
export interface CancellationModeInput extends SupplierOrderColumns {
  readonly status: string;
  readonly ticketingStatus: string;
  readonly lastArrivalAt: Date;
  readonly segments: readonly ActionSegment[];
  readonly tickets: readonly ModeTicket[];
  /** `storefront_settings.features.selfServiceCancellation`. */
  readonly selfServiceCancellation: boolean;
  /** `storefront_settings.time_zone` (IANA); UTC when it is not one the runtime knows. */
  readonly timeZone: string;
  readonly now: Date;
  /**
   * The servicing row of the booking source's declaration (OBE-136); `null` or absent when its supplier has none, a
   * missing capability. bookings.quoteCancellation always passes it.
   */
  readonly servicing?: ServicingCapability | null;
  /**
   * A ticketing request of the booking's source is between its write-ahead and its final status (OBE-156,
   * `BookingRow.ticketingInFlight`): canCancel's `pending`. Absent: none.
   */
  readonly ticketingInFlight?: boolean;
}

/** The mode, why cancellation is not allowed, and the end of the void window. */
export interface CancellationModeResult {
  readonly mode: CancellationMode;
  readonly notAllowedReason: NotAllowedReason | null;
  /** In `void` mode the next midnight in the OTA's time zone, the end of the void window; else `null`. */
  readonly voidDeadlineAt: Date | null;
}

/** The mode of a cancellation of the booking at `input.now` (see the file header). */
export function cancellationModeOf(input: CancellationModeInput): CancellationModeResult {
  const allowed = allowedActionsOf({
    status: input.status,
    ticketingStatus: input.ticketingStatus,
    ...supplierOrderColumnsOf(input),
    lastArrivalAt: input.lastArrivalAt,
    segments: input.segments,
    documentsReady: false,
    features: { selfServiceCancellation: input.selfServiceCancellation, ancillaries: false },
    lastRefreshAt: null,
    ticketingInFlight: input.ticketingInFlight === true,
    // canCancel weighs the source's capability through the mode below (`supplierModeOf`, OBE-136), not here; the other
    // actions, which read the declaration (OBE-156), are not used.
    capabilities: null,
    now: input.now,
  });
  if (!allowed.canCancel) {
    const reason = allowed.reasons["canCancel"];
    return {
      mode: "not_allowed",
      notAllowedReason:
        reason !== undefined && NOT_ALLOWED_REASONS.has(reason) ? (reason as NotAllowedReason) : "pending",
      voidDeadlineAt: null,
    };
  }
  if (!hasSupplierOrder(input)) {
    return { mode: "not_allowed", notAllowedReason: "pending", voidDeadlineAt: null };
  }
  const supplier = supplierModeOf({ ...input, servicing: input.servicing ?? null });
  return { mode: supplier.mode, notAllowedReason: null, voidDeadlineAt: supplier.voidDeadlineAt };
}

/** The modes of a booking that may be cancelled: what Flight Order Management DELETE is expected to do. */
export type SupplierMode = Exclude<CancellationMode, "not_allowed">;

/** What `supplierModeOf` reads of a booking. */
export interface SupplierModeInput {
  readonly ticketingStatus: string;
  readonly tickets: readonly ModeTicket[];
  /** `storefront_settings.time_zone` (IANA); UTC when it is not one the runtime knows. */
  readonly timeZone: string;
  readonly now: Date;
  /** The servicing row of the booking source's declaration; `null` when its supplier has none (OBE-136). */
  readonly servicing: ServicingCapability | null;
}

/** The supplier mode and the end of the void window. */
export interface SupplierModeResult {
  readonly mode: SupplierMode;
  /** In `void` mode the next midnight in the OTA's time zone, the end of the void window; else `null`. */
  readonly voidDeadlineAt: Date | null;
}

/**
 * The mode of a cancellation of a booking that may be cancelled, from its stored tickets alone (the `release`, `void`
 * and `request_only` rows of the file header; no supplier call, no refusal) and the source's capability
 * (`servicedModeOf`, OBE-136): cancellationModeOf's after its refusals, and console.bookings.get's `cancellationMode`
 * after console.bookings.cancel's.
 */
export function supplierModeOf(input: SupplierModeInput): SupplierModeResult {
  return servicedModeOf(orderStateModeOf(input), input.servicing);
}

/** The mode of the order state alone: the `release`, `void` and `request_only` rows of the file header. */
function orderStateModeOf(input: Omit<SupplierModeInput, "servicing">): SupplierModeResult {
  const live = input.tickets.filter((ticket) => !SETTLED_TICKET_STATUSES.has(ticket.status));
  if (live.length === 0) {
    return TICKETED_STATES.has(input.ticketingStatus)
      ? { mode: "request_only", voidDeadlineAt: null }
      : { mode: "release", voidDeadlineAt: null };
  }
  const day = localDayOf(input.now, input.timeZone);
  const issuedToday = live.every(
    (ticket) =>
      ticket.issuedAt !== null &&
      ticket.issuedAt.getTime() >= day.startsAt.getTime() &&
      ticket.issuedAt.getTime() < day.endsAt.getTime(),
  );
  return issuedToday
    ? { mode: "void", voidDeadlineAt: day.endsAt }
    : { mode: "request_only", voidDeadlineAt: null };
}

/** The operation of the row "Cancel, void, refund, change" that each mode sending a cancellation asks for. */
export const MODE_OPERATIONS: Readonly<Record<Exclude<SupplierMode, "request_only">, ServiceOperation>> =
  Object.freeze({ release: "cancel", void: "void" });

/**
 * The mode of the order state as the source's capability allows it (see the file header): a mode that sends a
 * cancellation keeps it when the source serves its operation by API; by request, none, or no declaration
 * (`servicing` null), it is `request_only` and nothing is sent.
 */
export function servicedModeOf(
  state: SupplierModeResult,
  servicing: ServicingCapability | null,
): SupplierModeResult {
  if (state.mode === "request_only") {
    return state;
  }
  return servicing?.[MODE_OPERATIONS[state.mode]] === "api"
    ? state
    : { mode: "request_only", voidDeadlineAt: null };
}

// ---- The OTA's day -----------------------------------------------------------------------------------------------

/** A calendar day in a time zone: its first instant and the first instant of the next day. */
export interface LocalDay {
  /** `YYYY-MM-DD` in the zone. */
  readonly date: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
}

/** The wall clock of `at` in `timeZone` as the epoch milliseconds of the same wall clock in UTC (whole seconds). */
function wallClockMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  return Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour"),
    value("minute"),
    value("second"),
  );
}

/** The instant whose wall clock in `timeZone` is the UTC wall clock `wall` (the later one of a repeated hour). */
function instantOfWallClock(wall: number, timeZone: string): Date {
  const first = wall - (wallClockMs(new Date(wall), timeZone) - wall);
  const second = wall - (wallClockMs(new Date(first), timeZone) - first);
  return new Date(second);
}

/** The day of `at` in `timeZone` (UTC when unknown), with its bounds (see LocalDay). */
export function localDayOf(at: Date, timeZone: string): LocalDay {
  const zone = knownTimeZoneOr(timeZone);
  const wall = new Date(wallClockMs(at, zone));
  const midnight = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate());
  const next = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + 1);
  return {
    date: new Date(midnight).toISOString().slice(0, 10),
    startsAt: instantOfWallClock(midnight, zone),
    endsAt: instantOfWallClock(next, zone),
  };
}

// ---- The refund estimate -----------------------------------------------------------------------------------------

/** The payment the money step acts on (see the file header). */
export type EstimatePayment =
  | { readonly kind: "none" }
  /**
   * A Stripe payment `captured` or `partially_refunded`: what it captured, and what can still be refunded of it
   * (captured − refunded − refunds in flight).
   */
  | { readonly kind: "stripe_captured"; readonly captured: string; readonly refundable: string }
  /** A Stripe payment `authorized` and not captured: the amount it holds. */
  | { readonly kind: "stripe_authorized"; readonly authorized: string }
  /** An airline-card payment: what the airline charged. */
  | { readonly kind: "airline"; readonly charged: string };

/** What the estimate is computed from. */
export interface RefundEstimateInput {
  readonly mode: CancellationMode;
  readonly minorUnits: number;
  readonly payment: EstimatePayment;
  /** The booking's OTA fees that are not refunded (`keptFeesOf`), a decimal string. */
  readonly keptFees: string;
  /** The amounts of the engine's `cancellation` fee lines on the booking total. */
  readonly cancellationFees: readonly string[];
  /** The part of the payment's card fee that is kept (card-fees.ts `keptCardFeeOf`), a decimal string. */
  readonly keptCardFee: string;
}

/** CancellationQuote's amounts, decimal strings with the currency's minor units. */
export interface RefundEstimate {
  /** What the customer paid (CancellationQuote.amountPaid: captured, else authorised, else charged by the airline). */
  readonly amountPaid: string;
  readonly estimatedRefund: string;
  /** The airline's penalty (0 in release and void). */
  readonly penalty: string;
  /** The OTA fees kept: non-refundable fees, the card fee unless refundable and the cancellation fee (`otaFee`). */
  readonly otaFee: string;
}

const sumOf = (amounts: readonly string[]): MoneyValue =>
  amounts.reduce((total, amount) => total.plus(amount), new Money(0));

/** The refund estimate of a cancellation (see the file header). */
export function refundEstimateOf(input: RefundEstimateInput): RefundEstimate {
  const fixed = (value: MoneyValue): string => value.toFixed(input.minorUnits);
  const zero = new Money(0);
  const { payment } = input;
  const paid =
    payment.kind === "stripe_captured"
      ? new Money(payment.captured)
      : payment.kind === "stripe_authorized"
        ? new Money(payment.authorized)
        : payment.kind === "airline"
          ? new Money(payment.charged)
          : zero;
  if (!DELETE_MODES.has(input.mode) || payment.kind === "none") {
    return {
      amountPaid: fixed(paid),
      estimatedRefund: fixed(zero),
      penalty: fixed(zero),
      otaFee: fixed(zero),
    };
  }
  if (payment.kind === "airline") {
    // The airline reverses its whole charge.
    return {
      amountPaid: fixed(paid),
      estimatedRefund: fixed(paid),
      penalty: fixed(zero),
      otaFee: fixed(zero),
    };
  }
  // What is left to refund of a capture, or the authorisation, less what the OTA keeps (never more than there is).
  const base = payment.kind === "stripe_captured" ? new Money(payment.refundable) : paid;
  const kept = Money.min(
    base,
    new Money(input.keptFees).plus(sumOf(input.cancellationFees)).plus(input.keptCardFee),
  );
  return {
    amountPaid: fixed(paid),
    estimatedRefund: fixed(Money.max(zero, base.minus(kept))),
    penalty: fixed(zero),
    otaFee: fixed(Money.max(zero, kept)),
  };
}

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The fee lines of a pricing snapshot list that the cancellation keeps (`refundable: false`), with their amounts. */
function keptLines(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const amounts: string[] = [];
  for (const line of value) {
    if (!isRecord(line) || typeof line["amount"] !== "string" || !/^\d+(?:\.\d+)?$/.test(line["amount"])) {
      return undefined;
    }
    if (line["refundable"] !== true) {
      amounts.push(line["amount"]);
    }
  }
  return amounts;
}

/**
 * The non-refundable OTA fees of a booking from its priced offer's stored answer (`priced_offers.response`): the fee
 * lines of its pricing snapshot (`velexis.feeLines`, the `booking_service` and `ticketing` fees, and the
 * `ancillary_service` fees of its extras, `velexis.extras.feeLines`) whose rule was not refundable, summed; a line
 * without the flag counts as kept, as `fee_rules.refundable` defaults to false. `undefined` when the snapshot cannot be
 * read (the caller then keeps every fee of the booking).
 */
export function keptFeesOf(response: unknown, minorUnits: number): string | undefined {
  const snapshot = isRecord(response) ? response["velexis"] : undefined;
  if (!isRecord(snapshot)) {
    return undefined;
  }
  const booking = keptLines(snapshot["feeLines"]);
  const extras = isRecord(snapshot["extras"]) ? keptLines(snapshot["extras"]["feeLines"]) : [];
  if (booking === undefined || extras === undefined) {
    return undefined;
  }
  return sumOf([...booking, ...extras]).toFixed(minorUnits);
}

// ---- Lines per traveller ----------------------------------------------------------------------------------------

/** A traveller of the booking as a refund line shows it. */
export interface LineTraveler {
  /** The Amadeus traveller id. */
  readonly travelerId: string;
  readonly travelerName: string | null;
  /** The traveller's ticket that still holds a seat, `null` when not ticketed. */
  readonly ticketNumber: string | null;
  /** The share of the booking this traveller paid (a traveller pricing's total), a decimal string; any scale. */
  readonly weight: string;
}

/** One CancellationRefundLine, its amounts as decimal strings. */
export interface RefundLine {
  readonly travelerId: string;
  readonly travelerName: string | null;
  readonly ticketNumber: string | null;
  readonly paid: string;
  readonly refund: string;
  readonly penalty: string;
}

/**
 * The estimate split over the travellers in proportion to their weights (equally when none is known), each amount in
 * the currency's minor units, the lines summing exactly to the totals (largest remainders).
 */
export function refundLinesOf(
  travelers: readonly LineTraveler[],
  estimate: RefundEstimate,
  minorUnits: number,
): RefundLine[] {
  const weights = travelers.map((traveler) => new Money(traveler.weight));
  const paid = distribute(new Money(estimate.amountPaid), weights, minorUnits);
  const refund = distribute(new Money(estimate.estimatedRefund), weights, minorUnits);
  const penalty = distribute(new Money(estimate.penalty), weights, minorUnits);
  return travelers.map((traveler, index) => ({
    travelerId: traveler.travelerId,
    travelerName: traveler.travelerName,
    ticketNumber: traveler.ticketNumber,
    paid: (paid[index] ?? new Money(0)).toFixed(minorUnits),
    refund: (refund[index] ?? new Money(0)).toFixed(minorUnits),
    penalty: (penalty[index] ?? new Money(0)).toFixed(minorUnits),
  }));
}

/**
 * Whether the amount a client sent as `expectedRefund` is the quote's estimate: same currency, same amount (any
 * number of trailing zeros). A missing one never matches: bookings.cancel moves money only for an amount the customer
 * saw (`409 REFUND_AMOUNT_CHANGED` with `details.newRefund`).
 */
export function expectedRefundMatches(
  expected: { readonly amount: string; readonly currency: string } | undefined,
  quoted: { readonly amount: string; readonly currency: string },
): boolean {
  return (
    expected !== undefined &&
    expected.currency === quoted.currency &&
    /^\d+(?:\.\d+)?$/.test(expected.amount) &&
    new Money(expected.amount).equals(quoted.amount)
  );
}
