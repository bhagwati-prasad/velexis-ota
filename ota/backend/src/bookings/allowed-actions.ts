// The self-service actions of a booking for its customer or guest (BookingAllowedActions of the OTA document; OBE-046;
// ota/docs/flows/my-bookings-and-guest-lookup.md §3 step 5, ota/docs/flows/change-and-cancel.md §3). A pure function of
// the booking's state, its segments, its documents, the storefront's switches and the refresh throttle at `now`: the
// storefront shows a button exactly when its action is true, and every false action has its reason.
//
//   Action                       True when (the first failing rule gives the reason)
//   canCancel                    live¹, the departure rule (`cancelDepartureReasonOf`: nothing departed, `flown`;
//                                more than 3 h before the first departure, `too_close_to_departure`), self-service
//                                cancellation on (`disabled_by_ota`), a supplier order (supplier-order.ts
//                                `hasSupplierOrder`, OBE-125) and no cancellation undecided
//                                or waiting for the staff, nor another one's DELETE in flight (`pending`; the fresh
//                                claim since FIX-W33-OTA: cancellation-state.ts `cancellationPendingOf`), nor a
//                                ticketing request of the source between its write-ahead and its final status
//                                (`pending`: the booking is being finalised, OBE-156): the rules of the cancellation
//                                quote and of bookings.cancel (cancellation-mode.ts, FIX-W28-CANCEL)
//   canModifyContacts            live¹, the last flight has not landed (`flown`)
//   canAddRemarks                as canModifyContacts
//   canModifyTravelerDocuments   never in the MVP (`disabled_by_ota`: bookings.update answers travellers' changes
//                                with 403 FEATURE_DISABLED, OBE-048); the state reasons come first
//   canModifyLoyaltyPrograms     as canModifyTravelerDocuments
//   canDownloadDocuments         a ready document exists; else `not_ticketed` before any ticket, `pending` after
//   canRefresh                   a supplier order, live¹ (or flown), a source that can read its orders now
//                                (`not_supported`, OBE-156), no refresh in the last 60 s (`throttled`)
//   canAddAncillaries            never in the MVP: post-booking sales are deferred (scope.md §3), `disabled_by_ota`
//                                after the state, `flown`, `too_close_to_departure` (24 h) and the `ancillaries`
//                                switch rules; then a source that sells extras after booking (`not_supported`,
//                                OBE-156)
//
//   ¹ live: `confirmed`, `ticketed` or `partially_ticketed`; otherwise every action is false with the state as the reason
//     (`pending`, `failed`, `cancelled`).
//
// "Departed" means a segment is flown (Amadeus `isFlown`) or its departure instant has passed; "landed" means every
// segment is flown or the booking's last arrival has passed. The 3-hour and 24-hour windows count from the first
// segment that has not departed yet.
//
// One departure rule for every cancellation (lead decision (1) of 2026-10-26, FIX-W30-OTA): `cancelDepartureReasonOf`
// is the only place that says whether a booking may still be cancelled for its flights, so a booking is never offered
// for cancellation that the cancellation then refuses. canCancel here (bookings.get, the customer's bookings list)
// and the mode of bookings.quoteCancellation and bookings.cancel (cancellation-mode.ts) use it with the self-service
// window (CANCEL_CUTOFF_MS); the console's canCancel (console-bookings.mapper.ts `consoleActionsOf`) and
// console.bookings.cancel (cancellation.service.ts `staffCheck`) use it without a window (OBE-063: staff have no
// self-service window), so they refuse once anything departed, never on the landing of the last flight.
//
// The source's capabilities (OBE-156; multi-supplier plan §4.2 and §4.12, plan key OS-11; OADR-0019 item 9): the
// rules take the declaration of the booking's source (`capabilities`, read by the caller from the supply registry or
// the engine by the booking's supplier; `null` for a supplier without one), as the console's `consoleActionsOf` does
// since OBE-137, and every false action answers a reason that is true for every source: `pending` only for a booking
// that is pending or being finalised (or that has no supplier order yet, as before), `not_supported` for an action that
// the source cannot do. A source can read its orders now when it has a declaration (every adapter has Read order,
// OBE-134), and it sells extras after booking when its declaration says so (`extras.afterBooking`). The capability
// rules come after the rules of before, so for an Amadeus booking every action and reason is as before (the Amadeus
// adapter declares no extras after booking, which post-booking sales, off in the MVP, already refuse with
// `disabled_by_ota`). canCancel is also false, with `pending`, from a ticketing request's write-ahead until its final
// status (`ticketingInFlight`, bookings.repository.ts; the part of OADR-0020 item 13 that OBE-156 builds, named in the
// wave-83 report). canCancel weighs the source's cancel capability through the cancellation's mode only
// (cancellation-mode.ts, OBE-136): by request or missing, the cancellation is a request for the staff, never a refusal.
// So canCancel is never false just for a missing cancel capability: the owner's answer of 2026-12-10 keeps the
// request-only path (plan §4.2, OADR-0019 item 9) and supersedes OBE-156 step 3's "false without a cancel capability".
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the
// owner may change it: the member names `capabilities` and `ticketingInFlight`, a declaration as the capability of a
// refresh, and the place of each capability rule last among its action's rules (before `throttled` for canRefresh).
// 2026-12-10: accepted with the owner's go for wave 84.
import type { components } from "@velexis/api-types";
import type { SupplierCapabilities } from "../supply/interface";
import { hasSupplierOrder, type SupplierOrderColumns } from "./supplier-order";

type AllowedActions = components["schemas"]["BookingAllowedActions"];

/** A reason of BookingAllowedActions.reasons. */
export type ActionReason = AllowedActions["reasons"][string];

/** The actions BookingAllowedActions names, in the document's order. */
export const BOOKING_ACTIONS = [
  "canCancel",
  "canModifyContacts",
  "canModifyTravelerDocuments",
  "canModifyLoyaltyPrograms",
  "canAddRemarks",
  "canDownloadDocuments",
  "canRefresh",
  "canAddAncillaries",
] as const;

export type BookingAction = (typeof BOOKING_ACTIONS)[number];

/** Cancellation stops this long before the first remaining departure (change-and-cancel §3 step 3). */
export const CANCEL_CUTOFF_MS = 3 * 60 * 60_000;

/** The window of a staff cancellation (console.bookings.cancel, OBE-063): none, only a departure stops it. */
export const STAFF_CANCEL_CUTOFF_MS = 0;

/** Extra bags stop this long before the first remaining departure (BookingAllowedActions.canAddAncillaries). */
export const ANCILLARIES_CUTOFF_MS = 24 * 60 * 60_000;

/** How long after a refresh (or a sync) the next one is throttled (bookings.get `refresh=true`). */
export const REFRESH_THROTTLE_MS = 60_000;

/** Post-booking extra bags are deferred in the MVP (getBookingAncillaries and addBookingAncillaries are `deferred`). */
export const POST_BOOKING_ANCILLARIES = false;

/** Traveller changes through bookings.update are not offered in the MVP (OBE-048: `403 FEATURE_DISABLED`). */
export const TRAVELER_CHANGES = false;

/** A segment as the rules read it. */
export interface ActionSegment {
  readonly departureAt: Date;
  readonly arrivalAt: Date;
  readonly isFlown: boolean;
}

/** What the rules read of a booking: with the columns of its supplier order (`hasSupplierOrder`). */
export interface AllowedActionsInput extends SupplierOrderColumns {
  readonly status: string;
  readonly ticketingStatus: string;
  readonly lastArrivalAt: Date;
  readonly segments: readonly ActionSegment[];
  /** A document of the booking is `ready`. */
  readonly documentsReady: boolean;
  /** The storefront's switches (`storefront_settings.features`). */
  readonly features: { readonly selfServiceCancellation: boolean; readonly ancillaries: boolean };
  /** The last refresh or sync of the booking (claim time), or `null`. */
  readonly lastRefreshAt: Date | null;
  /**
   * A cancellation of the booking is undecided (a DELETE without an answer), waits for the staff (a request), or has
   * its DELETE in flight (another cancellation's fresh claim, FIX-W33-OTA): cancellation-state.ts
   * `cancellationPendingOf`. Absent: none.
   */
  readonly cancellationPending?: boolean;
  /**
   * A ticketing request of the booking's source is between its write-ahead and its final status (OBE-156;
   * bookings.repository.ts `BookingRow.ticketingInFlight`): the booking is being finalised and nobody cancels it.
   * Absent: none.
   */
  readonly ticketingInFlight?: boolean;
  /**
   * The capabilities of the booking's source (OBE-156): its declaration, `null` for a supplier without one (see the file
   * header).
   */
  readonly capabilities: SupplierCapabilities | null;
  readonly now: Date;
}

const LIVE_STATUSES: ReadonlySet<string> = new Set(["confirmed", "ticketed", "partially_ticketed"]);

/** The reason every action has when the booking is not live, or `undefined` for a live booking. */
function stateReason(status: string): ActionReason | undefined {
  if (LIVE_STATUSES.has(status)) {
    return undefined;
  }
  if (status === "pending" || status === "failed" || status === "cancelled") {
    return status;
  }
  // An unknown state (a status the document does not have) allows nothing either.
  return "pending";
}

/** The first rule that fails, or `undefined` when all pass. */
function firstFailing(rules: ReadonlyArray<readonly [boolean, ActionReason]>): ActionReason | undefined {
  return rules.find(([passes]) => !passes)?.[1];
}

/** A segment departed at `now`: flown (Amadeus `isFlown`), or its departure instant has passed. */
function departedAt(segment: Pick<ActionSegment, "departureAt" | "isFlown">, now: number): boolean {
  return segment.isFlown || segment.departureAt.getTime() <= now;
}

/** The departure instant (epoch ms) of the first segment that has not departed at `now`, or `undefined`. */
function nextDepartureOf(
  segments: readonly Pick<ActionSegment, "departureAt" | "isFlown">[],
  now: number,
): number | undefined {
  return segments
    .filter((segment) => !departedAt(segment, now))
    .reduce<number | undefined>(
      (earliest, segment) =>
        earliest === undefined || segment.departureAt.getTime() < earliest
          ? segment.departureAt.getTime()
          : earliest,
      undefined,
    );
}

/**
 * The departure rule of every cancellation (see the file header; lead decision (1) of 2026-10-26, FIX-W30-OTA): `flown`
 * once any segment departed (flown, or its departure instant passed), even while a later flight has not landed; with a
 * window (`cutoffMs` > 0, the self-service CANCEL_CUTOFF_MS), `too_close_to_departure` within it of the first
 * departure, or without a departure to count from; else `undefined`: the flights allow the cancellation. A staff
 * cancellation passes STAFF_CANCEL_CUTOFF_MS (no window).
 */
export function cancelDepartureReasonOf(
  segments: readonly Pick<ActionSegment, "departureAt" | "isFlown">[],
  now: Date,
  cutoffMs: number = CANCEL_CUTOFF_MS,
): "flown" | "too_close_to_departure" | undefined {
  const at = now.getTime();
  if (segments.some((segment) => departedAt(segment, at))) {
    return "flown";
  }
  if (cutoffMs <= 0) {
    return undefined;
  }
  const next = nextDepartureOf(segments, at);
  return next !== undefined && next - at > cutoffMs ? undefined : "too_close_to_departure";
}

/** The allowed actions of a booking at `input.now` (see the file header). */
export function allowedActionsOf(input: AllowedActionsInput): AllowedActions {
  const now = input.now.getTime();
  const state = stateReason(input.status);
  const departed = input.segments.some((segment) => departedAt(segment, now));
  const landed =
    input.lastArrivalAt.getTime() <= now ||
    (input.segments.length > 0 && input.segments.every((segment) => segment.isFlown));
  const next = nextDepartureOf(input.segments, now);
  const before = (cutoffMs: number): boolean => next !== undefined && next - now > cutoffMs;
  const departure = cancelDepartureReasonOf(input.segments, input.now, CANCEL_CUTOFF_MS);
  const throttled = input.lastRefreshAt !== null && now - input.lastRefreshAt.getTime() < REFRESH_THROTTLE_MS;
  const ticketed =
    input.ticketingStatus === "issued" ||
    input.ticketingStatus === "partially_issued" ||
    input.status === "ticketed" ||
    input.status === "partially_ticketed";
  const live = (): readonly [boolean, ActionReason] => [state === undefined, state ?? "pending"];

  const failing: Record<BookingAction, ActionReason | undefined> = {
    canCancel: firstFailing([
      live(),
      [departure === undefined, departure ?? "flown"],
      [input.features.selfServiceCancellation, "disabled_by_ota"],
      [hasSupplierOrder(input), "pending"],
      [input.cancellationPending !== true, "pending"],
      // OBE-156: from a ticketing request's write-ahead until its final status the booking is being finalised.
      [input.ticketingInFlight !== true, "pending"],
    ]),
    canModifyContacts: firstFailing([live(), [!landed, "flown"]]),
    canModifyTravelerDocuments: firstFailing([
      live(),
      [!landed, "flown"],
      [TRAVELER_CHANGES, "disabled_by_ota"],
    ]),
    canModifyLoyaltyPrograms: firstFailing([
      live(),
      [!landed, "flown"],
      [TRAVELER_CHANGES, "disabled_by_ota"],
    ]),
    canAddRemarks: firstFailing([live(), [!landed, "flown"]]),
    canDownloadDocuments: firstFailing([
      // Documents of a cancelled booking (the cancelled itinerary) stay downloadable once they exist.
      [input.documentsReady || state === undefined, state ?? "pending"],
      [input.documentsReady, ticketed ? "pending" : "not_ticketed"],
    ]),
    canRefresh: firstFailing([
      [state === undefined, state ?? "pending"],
      [hasSupplierOrder(input), "pending"],
      // OBE-156: a source that can read its orders now (a declaration).
      [input.capabilities !== null, "not_supported"],
      [!throttled, "throttled"],
    ]),
    canAddAncillaries: firstFailing([
      live(),
      [!departed, "flown"],
      [before(ANCILLARIES_CUTOFF_MS), "too_close_to_departure"],
      [input.features.ancillaries && POST_BOOKING_ANCILLARIES, "disabled_by_ota"],
      // OBE-156: a source that sells extras after booking.
      [input.capabilities?.extras.afterBooking === true, "not_supported"],
    ]),
  };
  const reasons: Record<string, ActionReason> = {};
  for (const action of BOOKING_ACTIONS) {
    const reason = failing[action];
    if (reason !== undefined) {
      reasons[action] = reason;
    }
  }
  return {
    canCancel: failing.canCancel === undefined,
    canModifyContacts: failing.canModifyContacts === undefined,
    canModifyTravelerDocuments: failing.canModifyTravelerDocuments === undefined,
    canModifyLoyaltyPrograms: failing.canModifyLoyaltyPrograms === undefined,
    canAddRemarks: failing.canAddRemarks === undefined,
    canDownloadDocuments: failing.canDownloadDocuments === undefined,
    canRefresh: failing.canRefresh === undefined,
    canAddAncillaries: failing.canAddAncillaries === undefined,
    reasons,
  };
}
