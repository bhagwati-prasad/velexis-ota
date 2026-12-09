// The reconciliation of a booking whose Flight Create Orders outcome is unknown (OBE-043; OADR-0003 points 4–6,
// ota/docs/architecture-booking.md §4, ota/docs/data-model.md §3.3). It runs in the worker only, for one booking of the
// tenant of the current job context (reconcile.processor.ts opens it), and no database transaction is open while
// Amadeus or Stripe is called.
//
// checkout.complete (booking-orchestrator.service.ts) leaves such a booking `pending` with its claim, its checkout
// (locked: CHECKOUT_BEING_COMPLETED) and the authorisation, sets `reconcile_until = create_order_started_at + 15
// minutes` and queues the first `booking.reconcile` 30 seconds later; `bookings.reconcile_scan` (every minute) queues
// the others.
//
// A claim nobody decides (lead decision of 2026-10-21, OADR-0003 point 4): when the process died between the claim and
// Flight Create Orders, or the unknown-outcome write itself failed (`bookings.reconcile_not_scheduled`), the booking is
// `pending` without `reconcile_until`, its checkout locked and its authorisation held. The scan adopts such a booking
// once its create-order attempt (`create_order_started_at`, the claim) started more than RECONCILE_ADOPT_AFTER_MS ago
// (`adoptStaleClaims`: `reconcile_until = now + 15 minutes`, the event `booking.reconcile_adopted`), and it is then
// reconciled like any unknown outcome: the order may exist, so it is looked for first, and voided only once it is
// proven absent. A younger claim is left alone, as its request may still be in flight.
//
// The lock order (lead decision of 2026-10-21, OADR-0003 point 11): a transaction here that locks several of a checkout,
// a booking, a payment and a refund locks them in that order, and a foreign-key lock (the FOR KEY SHARE an insert of a
// row that references a parent takes) counts as a lock of the parent. One attempt:
//
//   1. Claim (T1). The booking is locked `FOR NO KEY UPDATE SKIP LOCKED` (lead decision of 2026-10-22, OADR-0014 point
//      6: a transaction that only holds the booking's `FOR KEY SHARE`, an insert of a booking event, an outbox row or a
//      document row, never makes the claim skip; another attempt's claim or a decision does) and checked again,
//      whatever the job said: `pending`, `reconcile_until` set, no `reconcile_outcome`, its order sent at least
//      RECONCILE_FIRST_DELAY_MS ago, and no other attempt within RECONCILE_CLAIM_GAP_MS (`updated_at` of the last
//      claim), so two jobs of one minute make one search. The claim writes `reconcile_attempts + 1` (the attempt's fencing token) and commits.
//   2. Search. Without a booking queue (`storefront_settings.booking_queue_number`) the order cannot be looked for.
//      Otherwise Queue List of the booking queue in the booking's queuing office (at most RECONCILE_QUEUE_LIST_MAX
//      PNRs), then every PNR created between `create_order_started_at − 1 min` and `+ 5 min` (Queue List gives the
//      minute, read in UTC) whose travellers' names include the lead traveller's last name, the closest in time first,
//      read by record locator (Get Flight Order by Record Locator), at most RECONCILE_MAX_READS per attempt (`readSlice`:
//      the next attempt reads the next ones). An order is accepted only when it carries the general remark
//      `VELEXIS <reference>` with sub-type BACKOFFICE: a name alone never is. A read Amadeus answers `404` (cancelled,
//      purged) is a PNR that is not ours. A search that could not read every PNR that may be the order is incomplete
//      (SearchGap, lead decision of 2026-10-21, third batch): Queue List failed, answered something else than a list,
//      or may have left PNRs out (it holds RECONCILE_QUEUE_LIST_MAX of them, or its `meta.count` says more); an entry
//      that may be the order has no record locator or no readable names (it is not read: without the lead's name it
//      may be any other PNR of the queue); the cap was reached; a read failed or timed out; or the order with the
//      remark cannot be read. An incomplete search never proves the order absent. Both calls name the booking's
//      queuing office (`orderOffice`, `reconcileCallContext`), the office its order was sent to: an order sent on a
//      Velexis office before the tenant switched to its own Amadeus credentials is looked for through the Velexis
//      account while that office is `assigned` or `releasing` for the tenant (the releasing-office rule of
//      connection-resolver.ts, OBE-079), never read by reference with credentials that cannot see it (whose `404`
//      would count as "not ours"); a released office answers `403 OFFICE_NOT_ALLOWED` before any call, a failed read.
//   3. Decide (T2), with the booking locked again and still `pending` without an outcome:
//      - found: the order is recorded as checkout.complete records it (order-recorder.ts: `confirmed` or `ticketed`,
//        children, events, the `booking.confirmed` e-mail), `reconcile_outcome = found`, the checkout `completed`
//        (which releases its lock), the checkout locked before the booking; then the money: the Stripe capture
//        `pi:capture:<pay_id>:<amount>` of the booking's total, which checkout.complete records before Flight Create
//        Orders (the priced offer the order was sent from, a re-price included) and never more than the authorisation
//        (not for the `manual_review` policy without tickets, whose staff are alerted), a failed capture handled as
//        checkout.complete handles it (`manual_review`, `payment.capture_retry` 10 minutes later, staff alert), and its
//        safety net added by T2 before its commit as checkout.complete's record step adds it (the same delayed
//        `capture-retry-<pay_id>`, lead decision (4) of 2026-10-24, FIX-W29-OTA: a worker that stopped between the
//        commit and the capture leaves no authorisation behind, as the decided booking is never claimed again); then,
//        for `issue_after_payment`, the issuance through the ticketing job's own attempt (ticketing.service.ts: a
//        resync first, then Flight Order Issue), its next attempt set to now so the ticketing scan takes it over when
//        needed;
//      - not found by `reconcile_until` (a complete search of an attempt claimed at or after it found nothing; or,
//        without a booking queue, simply once it passed), and only when the attempt still holds its claim: the checkout,
//        the booking and its payments locked in that order, the booking `failed` (`failure_code = SUPPLIER_TIMEOUT`,
//        `reconcile_outcome = not_found`, `checkout_id` cleared), the checkout reopened (`open`, or `expired` past its
//        expiry), `payment.void` of its Stripe authorisation queued on `ota-payments` after the commit
//        (payments.processor.ts voids it, `pi:cancel:<pay_id>`), the e-mail `booking.not_confirmed` to the traveller and
//        a staff alert (`staff.manual_review`; "check the office by hand" without a booking queue);
//      - undecided at `reconcile_until` (the search of an attempt claimed at or after it was incomplete), only while the
//        attempt still holds its claim: OADR-0003 point 5's manual review, nothing voided: the booking stays `pending`
//        with its checkout and authorisation, `reconcile_outcome = manual_review`, `ticketing_status = manual_review`,
//        the staff event `booking.reconcile_manual_review` and a staff alert; the scan stops, the staff decide. Unless
//        the search is incomplete only because of transient failures (lead decision (3) of 2026-10-22: a rate limit,
//        a timeout, a `5xx` or a network error of Queue List or of a by-reference read, `transientFailure`) and fewer
//        than RECONCILE_DEADLINE_RETRIES such attempts were tried again: then the staff event
//        `booking.reconcile_deadline_retry` (their number is the grace used) and the next scan's attempt searches
//        again; a search incomplete for any other reason (the read cap, a truncated or unreadable Queue List, entries
//        or an order that cannot be read) goes to the review at the deadline;
//      - anything else waits for the next attempt: a search before `reconcile_until` that found nothing, or that was
//        incomplete.
//    An airline-card booking (OBE-051, OADR-0004 point 7) is never failed automatically, as the airline may have charged
//    the card: found, its order is recorded and its payment settled as checkout.completeWithAirlineCard settles it
//    (`settleAirlineCardOrder`: `captured` with `airline.charged` when every ticket came back, else the booking's
//    ticketing in `manual_review` and a staff alert); not found by `reconcile_until` (or no booking queue), it goes to
//    the staff's review instead of the failure: the booking stays `pending` with its checkout and its `processing`
//    payment, `reconcile_outcome = manual_review`, `ticketing_status = manual_review`, the staff event
//    `booking.reconcile_manual_review` (`reason: airline_card_not_found`) and a staff alert; the scan stops. Before
//    OBE-051 such a booking stayed `pending` without an outcome and every attempt answered `pending` (`airline_card`).
//
// The staff close a booking of the review (OBE-099, lead decision (15l) of 2026-11-11; OADR-0003's follow-up): the
// writes of the found and not-found decisions are functions of their own (`readFoundOrderInput`, `recordFoundOrder`,
// `capturablePaymentOf`, `failNotFoundBooking`, below), in the caller's transaction after its locks, which this
// service and console.bookings.closeReview (console/review-closure.service.ts) both call; each caller keeps its own
// event, staff alerts (the console's closure raises none: the staff decided) and jobs.
//
// Find order (OBE-135; multi-supplier plan §4.1, the row "Find order", and §4.10; plan key E3-12; OADR-0003 point 4,
// its dated note of 2026-12-01): step 2's search moved unchanged into the Amadeus adapter's Find order call
// (src/supply/adapters/amadeus/find-order-call.ts, with `queueCandidates`, `readSlice`, `listedGap`,
// `carriesVelexisRemark`, `orderOfBooking`, `transientFailure` and their limits), and the attempt reaches it through
// the ingestion engine (`findBookingOrder`, `SupplyEngine.findOrder`) with the booking row's `supplier`, so this file
// imports nothing from src/supply/adapters/ but the re-export of RECONCILE_QUEUE_LIST_MAX (and of
// `queueRecordLocatorOf`, which console/queues.service.ts reads from here) until OBE-141. The decisions stay here
// (`reconcileDecision`): Find order's `found` records the order (its neutral order, `recordFoundOrder`), only `absent`
// (a complete search) fails the booking at `reconcile_until`, and `incomplete` never fails or voids: the booking stays
// `pending`, is searched again and goes to the staff's review at the deadline (after the grace when only transient
// failures left it so). The search asks the capability "Find order" of the booking's source first: a source that
// declares `none` is never searched and never failed by this job (`not_searchable`, plan §4.10), its booking going to
// the staff's review at the deadline with a neutral alert (`notSearchableReason`). A search by queue that lists the
// queue answers its entries, and the alert of a nearly full queue follows the search instead of preceding its reads.
// The adapter's call logs nothing of its own: the attempt writes one line per incomplete search, with the gap, the
// code, the counts and whether it is transient (`bookings.reconcile_lead_unknown` and
// `bookings.reconcile_order_unreadable` as errors, `bookings.reconcile_not_searchable`, and
// `bookings.reconcile_search_partial` for every other gap), in place of the search's own lines of each failed call
// (`bookings.reconcile_queue_failed`, `bookings.reconcile_queue_unreadable`, `bookings.reconcile_read_failed`); the
// client still logs each Amadeus call (`amadeus.call`). The scan's queries keep their Amadeus predicates (OBE-126,
// OBE-145); this task adds none. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report,
// where the owner may change it: `findBookingOrder`, `BookingOrderSearch`, `reconcileFindContext` (which replaces
// `reconcileCallContext`), the gap `not_searchable` with the code `FEATURE_DISABLED`, the log line
// `bookings.reconcile_not_searchable`, the one log line per incomplete search in place of the lines of each failed
// call, `notSearchableReason` and its text, the re-export of `queueRecordLocatorOf`, and the alert after the search.
// 2026-12-01: accepted with the owner's go for wave 78.
//
// Log lines carry ids, attempt numbers, counts and codes, never a name, a record locator of another booking or a body.
import { Inject, Injectable } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { ConfigService } from "@nestjs/config";
import { sql, type TenantSchema } from "@velexis/db";
import { AppError } from "@velexis/errors";
import type { Queue } from "bullmq";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
// The Queue List's `max`, which the alert of a nearly full booking queue names, and the record locator of a Queue
// List entry, which console/queues.service.ts reads from this file: re-exported from the Amadeus adapter's Find order
// call until OBE-141 (X-060's list; OBE-135).
import { queueRecordLocatorOf, RECONCILE_QUEUE_LIST_MAX } from "../supply/adapters/amadeus/find-order-call";
import {
  CheckoutRepository,
  type CheckoutContactRow,
  type CheckoutRemarkRow,
  type CheckoutRow,
  type CheckoutTravelerRow,
} from "../checkout/checkout.repository";
import { TravelerDocuments } from "../checkout/traveler-documents";
import { Clock } from "../common/clock";
import { IdGenerator } from "../common/ids";
import { OTA_QUEUE } from "../common/queues/queue-names";
import type { WorkerConfig } from "../config";
import { InvalidNotificationError, OutboxService } from "../notifications/outbox.service";
import { storefrontUrl } from "../notifications/renderer";
import {
  PAYMENT_GATEWAY,
  recordedPaymentAccount,
  type GatewayContext,
  type GatewayState,
  type PaymentGateway,
} from "../payments/payment-gateway";
import { providerStateUpdate } from "../payments/payment-state";
import {
  addSafetyNet,
  captureAmountOf,
  PAYMENT_JOB,
  paymentJob,
  safetyNetJob,
} from "../payments/payments.processor";
import { PaymentsRepository, type PaymentRow } from "../payments/payments.repository";
import { Money } from "../pricing/pricing.types";
import type { ParsedOffer } from "../shopping/offers.mapper";
import { SupplyEngine } from "../supply/engine";
import type { FindOrderCallResult, FindOrderContext, FindOrderGap, NeutralOrder } from "../supply/interface";
import { AMADEUS_SUPPLIER, offerReaderOf, pricedOfferReaderOf } from "../supply/readers";
import { REGISTERED_SUPPLIERS } from "../supply/registry/supply-registry";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import { PlatformCache } from "../tenancy/platform-cache";
import { velexisSourceById } from "./record-locators";
import type { ContextActor } from "../tenancy/tenant-context";
import { afterCommit, TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  ACTIVE_BOOKING_STATUSES,
  BookingsRepository,
  type BookingRow,
  type BookingSettingsRow,
} from "./bookings.repository";
import {
  eventActorOf,
  OrderRecorder,
  segmentPlansOf,
  type CheckoutTravelerView,
  type RecordedOrder,
  type TicketCoverage,
} from "./order-recorder";
import type { TicketingPolicy } from "./order-request.builder";
import { StaffAlerts } from "./staff-alerts";
import { TicketingService } from "./ticketing.service";

// ---- Timing (OADR-0003 point 4) -------------------------------------------------------------------------------------

/** How long after `create_order_started_at` the reconciliation looks for an order: `reconcile_until`. */
export const RECONCILE_WINDOW_MS = 15 * 60_000;

/** The first attempt comes this long after the order was sent (the delay of the first `booking.reconcile`). */
export const RECONCILE_FIRST_DELAY_MS = 30_000;

/**
 * A `pending` booking without `reconcile_until` whose create-order attempt started more than this long ago is adopted
 * by the scan (lead decision of 2026-10-21): no request of checkout.complete is still in flight after it.
 */
export const RECONCILE_ADOPT_AFTER_MS = 2 * 60_000;

/** The event of an adopted claim (`booking_events.type`, staff only). */
export const RECONCILE_ADOPTED_EVENT = "booking.reconcile_adopted";

/**
 * The event of a booking whose search was still incomplete at `reconcile_until` (`booking_events.type`, staff only):
 * `reconcile_outcome = manual_review`, the staff decide. 2026-12-08 (OBE-218; the owner's pick 2B): it also marks an
 * unknown outcome of Create order for a source the reconciliation cannot search (outside RECONCILE_SUPPLIERS), which
 * checkout.complete hands to the staff's review at once (bookings/booking-orchestrator.service.ts, `unknownOutcome`).
 */
export const RECONCILE_MANUAL_REVIEW_EVENT = "booking.reconcile_manual_review";

/**
 * The shortest time between two attempts of one booking: the first job and a scan job of the same minute, or two
 * scans, make one search. Shorter than the scan's minute, so the cadence stays one attempt per minute.
 */
export const RECONCILE_CLAIM_GAP_MS = 45_000;

/**
 * The grace after `reconcile_until` (lead decision (3) of 2026-10-22, OADR-0003 point 5): a search at or after it that
 * is incomplete only because of transient failures (`transientFailure`: a rate limit, a timeout, a `5xx` or a network
 * error of Queue List or of a by-reference read) gets up to this many more attempts, one per reconcile run, before the
 * staff's review. A search incomplete for any other reason goes to the review at once.
 */
export const RECONCILE_DEADLINE_RETRIES = 3;

/**
 * The event of an attempt at or after `reconcile_until` whose search failed transiently and that is tried again
 * (`booking_events.type`, staff only): their number is the grace used (RECONCILE_DEADLINE_RETRIES).
 */
export const RECONCILE_DEADLINE_RETRY_EVENT = "booking.reconcile_deadline_retry";

/**
 * The limits of the search (the window around the order's send, RECONCILE_MAX_READS and RECONCILE_QUEUE_LIST_MAX)
 * moved with it into the Amadeus adapter's Find order call (src/supply/adapters/amadeus/find-order-call.ts; OBE-135).
 */
export { queueRecordLocatorOf, RECONCILE_QUEUE_LIST_MAX };

/**
 * A Queue List answer of the booking queue that holds this many entries or more (or whose `meta.count` says the queue
 * does) raises the staff alert `booking_queue_nearly_full` (lead decision (5) of 2026-10-23: 80 % of the
 * RECONCILE_QUEUE_LIST_MAX one answer can carry; cleaning the queue stays manual in Amadeus: the runbook "Cleaning the
 * booking queue" of ota/backend/README.md §4), at most once a UTC day per OTA and environment (`bookingQueueAlertKey`;
 * test and live separately since FIX-W28-NOTIFY, lead decision (5) of 2026-10-23).
 */
export const BOOKING_QUEUE_ALERT_ENTRIES = 400;

/** The kind of the staff alert of a booking queue that is nearly full (its dedupe key's middle part). */
export const BOOKING_QUEUE_ALERT = "booking_queue_nearly_full";

/**
 * The dedupe key of the queue alert of `environment` (`test`, `live`) and the UTC day of `now`: one alert per OTA (tenant
 * schema), environment and day, so a test queue that fills never silences the live one's alert.
 */
export const bookingQueueAlertKey = (now: Date, environment: string): string =>
  `staff.manual_review:${BOOKING_QUEUE_ALERT}:${environment}:${now.toISOString().slice(0, 10)}`;

// ---- Suppliers (OBE-126) --------------------------------------------------------------------------------------------

/**
 * The suppliers whose bookings the reconciliation looks for and decides (OBE-126; multi-supplier plan §4.9, "Each
 * background job query names the supplier it serves"): Amadeus alone, as the search reads the booking queue and orders
 * of Amadeus. The scan's adoption of stale claims (`adoptStaleClaims`) and its list of the bookings to decide
 * (`dueBookingIds`) select the bookings of these suppliers only; a booking of any other supplier, or of a supplier
 * without a registered adapter, is never adopted or queued (REGISTERED_SUPPLIERS of supply-registry.ts). Proposed
 * (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it: the
 * constant's name, the queries' `suppliers` option, and `unknownSourceBookings` with its `registered` option.
 * 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
 */
export const RECONCILE_SUPPLIERS: readonly string[] = Object.freeze([AMADEUS_SUPPLIER]);

/**
 * The kind of the staff alert of a booking of an unknown supply source (its dedupe key's third part; OBE-126): a
 * booking that is not final and whose `supplier` names no registered adapter, so no job query returns it.
 */
export const UNKNOWN_SOURCE_ALERT = "unknown_source";

/**
 * The dedupe key of the unknown-source alert of booking `bookingId` and the UTC day of `now`: one alert per booking and
 * UTC day (`notifications_dedupe_uq`), however many scans of that day list it.
 */
export const unknownSourceAlertKey = (bookingId: string, now: Date): string =>
  `staff.manual_review:${bookingId}:${UNKNOWN_SOURCE_ALERT}:${now.toISOString().slice(0, 10)}`;

/**
 * The text of the unknown-source alert: neutral, it names no supplier and not the stored value (the error log line
 * holds that, for Velexis), and says what staff can do. 2026-12-01 (OBE-135; the block's note of 2026-11-30 after
 * OBE-126, accepted with the owner's go for wave 76): it names only what is skipped, as a `booking.cancellation_check`
 * that a cancellation request queued still runs for such a booking; before, it also named "the checks of a
 * cancellation".
 */
export const unknownSourceAlertReason = (reference: string): string =>
  `Booking ${reference} is linked to a supply source that is not available, so the automatic steps (ticketing, ` +
  "updates of the booking and the search for a lost order) skip it, and nothing on the booking was changed. " +
  "Review the booking in the console and contact Velexis support.";

/**
 * The text of the staff alert of a booking whose supply source cannot look for an order (`not_searchable`, plan
 * §4.10; OBE-135): neutral, it names no supplier, and says what staff can do. Proposed (lead), made after the owner's
 * go for wave 77 and named in the wave's report, where the owner may change it: this text. 2026-12-01: accepted with
 * the owner's go for wave 78. 2026-12-08 (OBE-218; the owner's pick 2B): its second user is checkout.complete's unknown
 * outcome of a source outside RECONCILE_SUPPLIERS, which goes to the staff's review at once with this text.
 */
export const notSearchableReason = (reference: string): string =>
  `The order of booking ${reference} was not confirmed, and its supply source cannot look for it automatically. ` +
  "The booking stays pending and its payment is neither captured nor voided: check the order with Velexis support " +
  "and settle the booking and its payment from the console.";

/** When `payment.capture_retry` runs after a failed capture (OADR-0008 point 7). */
export const CAPTURE_RETRY_DELAY_MS = 10 * 60_000;

/**
 * Whether the money step captures the payment of a recorded order (checkout.complete's step 4, the reconciliation's
 * found decision): unless the policy is `manual_review` and no ticket was issued (staff issue from the console, which
 * captures first).
 */
export function mustCaptureOrder(policy: string, recorded: Pick<RecordedOrder, "coverage">): boolean {
  return policy !== "manual_review" || recorded.coverage !== "none";
}

/** The Velexis operation of the reconciliation's Amadeus calls (`supplier_requests.operation`). */
export const RECONCILE_OPERATION = "booking.reconcile";

/** The booking events and payment events the reconciliation writes, all as the system. */
const SYSTEM_ACTOR = Object.freeze({ type: "system" as const, id: null });

/** The customer-visible `booking.not_confirmed` of a Stripe booking that failed as not found: its authorisation is voided. */
export const NOT_CONFIRMED_SUMMARY = "The airline did not confirm your booking. You have not been charged.";

/** A BCP 47 locale as the outbox accepts it. */
const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

const POLICIES: readonly TicketingPolicy[] = ["issue_at_booking", "issue_after_payment", "manual_review"];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---- Jobs -----------------------------------------------------------------------------------------------------------

/** The job of `ota-bookings` (architecture §6). */
export const RECONCILE_JOB = "booking.reconcile";

/** The schedule of the scan (jobs/schedulers.ts) and the name of its per-tenant jobs. */
export const RECONCILE_SCAN_JOB = "bookings.reconcile_scan";

/** A tenant id as the platform writes it (`ten_` and a ULID). */
const TENANT_ID = /^ten_[0-9A-Za-z]{1,60}$/;

/** A booking id (`bkg_` and a ULID). */
const BOOKING_ID = /^bkg_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The payload of `booking.reconcile`: the tenant and the booking, nothing else (ADR-0009). */
export interface ReconcileJobData {
  readonly tenantId: string;
  readonly bookingId: string;
}

/** The payload of a `booking.reconcile` job, or `undefined` when it is not one (extra fields included). */
export function parseReconcileJobData(data: unknown): ReconcileJobData | undefined {
  if (!isRecord(data) || Object.keys(data).length !== 2) {
    return undefined;
  }
  const { tenantId, bookingId } = data;
  return typeof tenantId === "string" &&
    TENANT_ID.test(tenantId) &&
    typeof bookingId === "string" &&
    BOOKING_ID.test(bookingId)
    ? { tenantId, bookingId }
    : undefined;
}

/**
 * The id of a `booking.reconcile` job: `booking.reconcile:<bkg_…>:first` for the one checkout.complete queues, and
 * `booking.reconcile:<bkg_…>:<minute bucket>` for those of a scan (three parts, as BullMQ wants a custom id with `:`).
 */
export function reconcileJobId(bookingId: string, suffix: number | "first"): string {
  return `${RECONCILE_JOB}:${bookingId}:${suffix}`;
}

/** The `booking.reconcile` job of a booking, as `Queue.add`/`addBulk` take it; the first one comes 30 s later. */
export function reconcileJob(
  tenantId: string,
  bookingId: string,
  suffix: number | "first",
): {
  readonly name: string;
  readonly data: ReconcileJobData;
  readonly opts: { readonly jobId: string; readonly delay?: number };
} {
  return {
    name: RECONCILE_JOB,
    data: { tenantId, bookingId },
    opts: {
      jobId: reconcileJobId(bookingId, suffix),
      ...(suffix === "first" ? { delay: RECONCILE_FIRST_DELAY_MS } : {}),
    },
  };
}

// ---- The search -----------------------------------------------------------------------------------------------------

/**
 * Why a search could not read every order that may be the booking's: it never proves the order absent. The gaps of
 * Find order (FIND_ORDER_GAPS of src/supply/interface; the search itself moved into the Amadeus adapter's Find order
 * call, OBE-135), and `not_searchable`: the booking's supply source cannot look for an order (its capability "Find
 * order" is `none`), so it is never searched and goes to the staff's review at `reconcile_until` (plan §4.10).
 */
export type SearchGap = FindOrderGap | "not_searchable";

/** A signal nothing aborts (`reconcileFindContext`). */
const NO_DEADLINE: AbortSignal = new AbortController().signal;

/**
 * The context of an attempt's Find order: the booking, the reconciliation's operation and the job's request id. The
 * adapter's calls name the booking's queuing office (the query's `queuingOfficeId`): the office its order was sent to
 * (see the file header). The signal is never aborted: the engine gives Find order no deadline of its own.
 */
export function reconcileFindContext(
  tenantId: string,
  environment: "test" | "live",
  booking: Pick<ReconcileBookingRow, "id">,
  requestId: string,
): FindOrderContext {
  return {
    tenantId,
    environment,
    operation: RECONCILE_OPERATION,
    requestId,
    bookingId: booking.id,
    signal: NO_DEADLINE,
  };
}

// ---- The repository -------------------------------------------------------------------------------------------------

/** What the reconciliation reads of a booking. */
export interface ReconcileBookingRow {
  readonly id: string;
  readonly environment: string;
  readonly reference: string;
  /** `bookings.supplier`: the source Find order goes to (OBE-135). */
  readonly supplier: string;
  readonly status: string;
  readonly customerId: string | null;
  readonly checkoutId: string | null;
  readonly pricedOfferId: string | null;
  readonly queuingOfficeId: string | null;
  readonly issueRequested: boolean;
  readonly contactEmail: string;
  readonly leadLastName: string;
  readonly currency: string;
  readonly totalAmount: string;
  readonly createOrderStartedAt: Date | null;
  readonly reconcileUntil: Date | null;
  readonly reconcileAttempts: number;
  readonly reconcileOutcome: string | null;
  readonly updatedAt: Date;
}

/** A payment of a booking, as the decisions read it. */
export interface ReconcilePaymentRow {
  readonly id: string;
  readonly provider: string;
  readonly method: string;
  readonly status: string;
  readonly providerPaymentId: string | null;
}

/** A booking of an unknown supply source that is not final (`unknownSourceBookings`, OBE-126). */
export interface UnknownSourceBooking {
  readonly id: string;
  readonly reference: string;
  /** The stored `bookings.supplier`, which names no registered adapter. */
  readonly supplier: string;
}

/** A claim the scan adopted (`adoptStaleClaims`). */
export interface AdoptedClaim {
  readonly id: string;
  readonly reference: string;
  readonly createOrderStartedAt: Date;
  /** `now + RECONCILE_WINDOW_MS`: the adoption's deadline. */
  readonly reconcileUntil: Date;
}

/** Before this instant a claim without `reconcile_until` is stale at `now` (RECONCILE_ADOPT_AFTER_MS). */
export function staleClaimBefore(now: Date): Date {
  return new Date(now.getTime() - RECONCILE_ADOPT_AFTER_MS);
}

/** The `reconcile_until` of a claim adopted at `now`: the normal window, from the adoption. */
export function adoptedReconcileUntil(now: Date): Date {
  return new Date(now.getTime() + RECONCILE_WINDOW_MS);
}

/** The reconciliation's queries (tenant repository: the `tenantTx` transaction first, never a schema name). */
@Injectable()
export class ReconcileRepository {
  /**
   * Adopts the stale claims of `now` (see the file header): the `pending` bookings without `reconcile_until` or an
   * outcome whose create-order attempt started before `staleClaimBefore(now)`, at most `limit`, the oldest first, locked
   * `FOR NO KEY UPDATE SKIP LOCKED` (a booking another transaction holds, such as its own request's or another scan's,
   * is left to a later scan; one whose `FOR KEY SHARE` alone is held, by the insert of a row that references it, is
   * adopted: lead decision of 2026-10-22, OADR-0014 point 6), get `reconcile_until = now + RECONCILE_WINDOW_MS`. A
   * claim is adopted once: an adopted booking has its `reconcile_until`, and a concurrent scan skips the rows this one
   * holds. Answers what it adopted; the caller writes their events in the same transaction. Bookings of
   * `query.suppliers` only (a query parameter, RECONCILE_SUPPLIERS unless a test passes another; OBE-126), and of
   * Amadeus only whatever the list (the supplier fence, OBE-145: a predicate of its own, so no caller widens it; the
   * CHECK `bookings_supplier_fence_ck` of tenant migration 0010 refuses `reconcile_until` on another supplier's
   * booking). `bookings_status_idx` (environment, status) serves it.
   */
  async adoptStaleClaims(
    trx: TenantTransaction,
    query: { readonly now: Date; readonly limit: number; readonly suppliers?: readonly string[] },
  ): Promise<AdoptedClaim[]> {
    const suppliers = [...(query.suppliers ?? RECONCILE_SUPPLIERS)];
    const rows = await trx
      .selectFrom("bookings")
      .select(["id", "reference", "create_order_started_at as createOrderStartedAt"])
      .where("environment", "in", ["test", "live"])
      .where("status", "=", "pending")
      .where(sql<boolean>`supplier = ANY(${suppliers}::text[])`)
      // The supplier fence (OBE-145): Amadeus bookings only, whatever the caller's list.
      .where("supplier", "=", AMADEUS_SUPPLIER)
      .where("reconcile_until", "is", null)
      .where("reconcile_outcome", "is", null)
      .where("create_order_started_at", "<", staleClaimBefore(query.now))
      .orderBy("create_order_started_at")
      .orderBy("id")
      .limit(query.limit)
      .forNoKeyUpdate()
      .skipLocked()
      .execute();
    const reconcileUntil = adoptedReconcileUntil(query.now);
    const adopted = rows.flatMap((row): AdoptedClaim[] =>
      row.createOrderStartedAt === null
        ? []
        : [
            {
              id: row.id,
              reference: row.reference,
              createOrderStartedAt: row.createOrderStartedAt,
              reconcileUntil,
            },
          ],
    );
    if (adopted.length > 0) {
      // As checkout.complete's unknown outcome writes it (a new ETag: the booking's state changed).
      await trx
        .updateTable("bookings")
        .set({ reconcile_until: reconcileUntil, updated_at: query.now, version: sql`version + 1` })
        .where(
          "id",
          "in",
          adopted.map((claim) => claim.id),
        )
        .execute();
    }
    return adopted;
  }

  /**
   * The ids of the bookings the reconciliation still has to decide at `now` (`pending`, `reconcile_until` set, no
   * outcome, the order sent at least RECONCILE_FIRST_DELAY_MS ago), the earliest deadline first, at most `limit`:
   * bookings of `query.suppliers` only (a query parameter, RECONCILE_SUPPLIERS unless a test passes another; OBE-126),
   * and of Amadeus only whatever the list (the supplier fence, OBE-145, as in `adoptStaleClaims`). The partial index
   * `bookings_reconcile_idx` serves it.
   */
  async dueBookingIds(
    trx: TenantTransaction,
    query: { readonly now: Date; readonly limit: number; readonly suppliers?: readonly string[] },
  ): Promise<string[]> {
    const sentBefore = new Date(query.now.getTime() - RECONCILE_FIRST_DELAY_MS);
    const suppliers = [...(query.suppliers ?? RECONCILE_SUPPLIERS)];
    const rows = await trx
      .selectFrom("bookings")
      .select("id")
      .where("status", "=", "pending")
      .where(sql<boolean>`supplier = ANY(${suppliers}::text[])`)
      // The supplier fence (OBE-145): Amadeus bookings only, whatever the caller's list.
      .where("supplier", "=", AMADEUS_SUPPLIER)
      .where("reconcile_until", "is not", null)
      .where("reconcile_outcome", "is", null)
      .where("create_order_started_at", "<=", sentBefore)
      .orderBy("reconcile_until")
      .orderBy("id")
      .limit(query.limit)
      .execute();
    return rows.map((row) => row.id);
  }

  /**
   * The bookings of an unknown supply source (OBE-126): not final (ACTIVE_BOOKING_STATUSES: `pending`, `confirmed`,
   * `ticketed`, `partially_ticketed`) and with a `supplier` that `query.registered` does not name (REGISTERED_SUPPLIERS
   * of supply-registry.ts unless a test passes another list), the oldest first, at most `limit`. No job query returns
   * such a booking; the reconcile scan logs and alerts each (reconcile.processor.ts). Read without a lock: it writes
   * nothing on the booking. The partial index `bookings_sync_idx` covers exactly these statuses.
   */
  async unknownSourceBookings(
    trx: TenantTransaction,
    query: { readonly limit: number; readonly registered?: readonly string[] },
  ): Promise<UnknownSourceBooking[]> {
    const registered = [...(query.registered ?? REGISTERED_SUPPLIERS)];
    return await trx
      .selectFrom("bookings")
      .select(["id", "reference", "supplier"])
      .where("status", "in", [...ACTIVE_BOOKING_STATUSES])
      .where(sql<boolean>`supplier <> ALL(${registered}::text[])`)
      .orderBy("created_at")
      .orderBy("id")
      .limit(query.limit)
      .execute();
  }

  /**
   * The booking `id`, locked `FOR NO KEY UPDATE SKIP LOCKED` (the claim, see the file header) or `FOR UPDATE` (the
   * decision, which waits); `undefined` when it does not exist or, with `skipLocked`, when another claim or a decision
   * holds it (`FOR NO KEY UPDATE` or stronger; a `FOR KEY SHARE` holder never makes the claim skip).
   */
  async lock(
    trx: TenantTransaction,
    id: string,
    options: { readonly skipLocked: boolean },
  ): Promise<ReconcileBookingRow | undefined> {
    const query = trx
      .selectFrom("bookings")
      .select([
        "id",
        "environment",
        "reference",
        "supplier",
        "status",
        "customer_id as customerId",
        "checkout_id as checkoutId",
        "priced_offer_id as pricedOfferId",
        "queuing_office_id as queuingOfficeId",
        "issue_requested as issueRequested",
        "contact_email as contactEmail",
        "lead_last_name as leadLastName",
        "create_order_started_at as createOrderStartedAt",
        "reconcile_until as reconcileUntil",
        "reconcile_attempts as reconcileAttempts",
        "reconcile_outcome as reconcileOutcome",
        "updated_at as updatedAt",
        sql<string>`currency::text`.as("currency"),
        sql<string>`total_amount::text`.as("totalAmount"),
      ])
      .where("id", "=", id);
    return await (
      options.skipLocked ? query.forNoKeyUpdate().skipLocked() : query.forUpdate()
    ).executeTakeFirst();
  }

  /**
   * How many attempts after `reconcile_until` failed transiently and were tried again (RECONCILE_DEADLINE_RETRY_EVENT,
   * lead decision (3) of 2026-10-22): the grace used. The booking's own events count it, so no column is needed;
   * `booking_events_booking_idx` serves it.
   */
  async deadlineRetries(trx: TenantTransaction, bookingId: string): Promise<number> {
    const row = await trx
      .selectFrom("booking_events")
      .select(sql<number>`count(*)::int`.as("retries"))
      .where("booking_id", "=", bookingId)
      .where("type", "=", RECONCILE_DEADLINE_RETRY_EVENT)
      .executeTakeFirst();
    return row?.retries ?? 0;
  }

  /** Records a claimed attempt: `reconcile_attempts` (the fencing token) and `updated_at`; the ETag stays as it is. */
  async markAttempt(trx: TenantTransaction, id: string, attempts: number, now: Date): Promise<void> {
    await trx
      .updateTable("bookings")
      .set({ reconcile_attempts: attempts, updated_at: now })
      .where("id", "=", id)
      .execute();
  }

  /** The payments of a booking, oldest first, locked `FOR UPDATE` (after the booking: the lock order of payments). */
  async lockPayments(trx: TenantTransaction, bookingId: string): Promise<ReconcilePaymentRow[]> {
    return await trx
      .selectFrom("payments")
      .select(["id", "provider", "method", "status", "provider_payment_id as providerPaymentId"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .forUpdate()
      .execute();
  }

  /**
   * Whether the booking `bookingId` failed because its order was not found (`reconcile_outcome = not_found`): the
   * authorisation of its payment is being voided, so checkout.complete does not complete with that payment again.
   */
  async notFound(trx: TenantTransaction, bookingId: string): Promise<boolean> {
    const row = await trx
      .selectFrom("bookings")
      .select("id")
      .where("id", "=", bookingId)
      .where("status", "=", "failed")
      .where("reconcile_outcome", "=", "not_found")
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * The answer stored with a priced offer (`priced_offers.response`) and the supplier of its source (OBE-113), whose
   * reader reads it (OBE-118); `undefined` without the row.
   */
  async pricedOfferResponse(
    trx: TenantTransaction,
    pricedOfferId: string,
  ): Promise<{ readonly supplier: string; readonly response: unknown } | undefined> {
    return await trx
      .selectFrom("priced_offers")
      .select(["supplier", "response"])
      .where("id", "=", pricedOfferId)
      .executeTakeFirst();
  }
}

// ---- The airline card's settlement (OBE-051) ------------------------------------------------------------------------

/** The kind (dedupe key's last part) of the staff alert of an airline-card order without every ticket. */
export const AIRLINE_CARD_NOT_TICKETED = "airline_card_not_ticketed";

/** The reason and alert kind of an airline-card booking whose order was not found by `reconcile_until`. */
export const AIRLINE_CARD_NOT_FOUND = "airline_card_not_found";

/** The booking event of an airline-card order without every ticket (staff only): the staff decide. */
export const AIRLINE_CARD_TICKETING_REVIEW_EVENT = "booking.ticketing_manual_review";

/** What `settleAirlineCardOrder` writes with: the orchestration's or the reconciliation's own repositories. */
export interface AirlineCardSettlementDeps {
  readonly bookings: BookingsRepository;
  readonly payments: PaymentsRepository;
  readonly recorder: OrderRecorder;
  readonly ids: IdGenerator;
}

/** What `settleAirlineCardOrder` did. */
export interface AirlineCardSettlement {
  readonly paymentId: string;
  /** True when the airline charged the card (every ticket came back): the payment is `captured`. */
  readonly captured: boolean;
}

/**
 * The payment of an airline-card booking whose order was just recorded (OADR-0004 point 5; OBE-051), in the record
 * step's transaction, which locked the checkout and the booking: the booking's airline-card payment is locked next
 * (OADR-0003 point 11). An order with every ticket: the airline charged the card, so the payment is `captured` for its
 * amount (`amount_authorized = amount_captured = amount`, `payment_events` `airline.charged` with the amount only),
 * the booking's `amount_paid` is that amount and the customer's timeline says so (`payment.captured`). Otherwise the
 * payment stays `processing` (the staff check what the airline charged) and the booking's ticketing goes to
 * `manual_review` without a next attempt: Flight Order Issue never carries the card, which is gone (api-changes.md
 * §3.2), so the ticketing job never takes it (it skips airline-card bookings anyway); the caller alerts the staff
 * (AIRLINE_CARD_NOT_TICKETED). `undefined` for a booking without an airline-card payment.
 */
export async function settleAirlineCardOrder(
  trx: TenantTransaction,
  deps: AirlineCardSettlementDeps,
  input: {
    readonly bookingId: string;
    readonly coverage: TicketCoverage;
    readonly actor: { readonly type: string; readonly id: string | null };
    /** `payment_events.source`: the API's request or the worker's job. */
    readonly source: "api" | "system";
    readonly requestId: string;
    readonly now: Date;
  },
): Promise<AirlineCardSettlement | undefined> {
  const { bookingId, now } = input;
  let paymentId: string | undefined;
  for (const id of await deps.bookings.paymentIdsOf(trx, bookingId)) {
    const row = await deps.payments.payment(trx, id);
    if (row?.method === "airline_card") {
      paymentId = row.id;
    }
  }
  const payment = paymentId === undefined ? undefined : await deps.payments.payment(trx, paymentId, true);
  if (payment === undefined) {
    return undefined;
  }
  if (input.coverage !== "full") {
    await deps.bookings.updateBooking(trx, bookingId, {
      ticketing_status: "manual_review",
      ticketing_next_attempt_at: null,
      ticketing_error_code: "TICKETING_FAILED",
      ticketing_error:
        "Flight Create Orders with issue=true and the airline card returned no ticket for every traveller; the card " +
        "cannot be used again",
      updated_at: now,
    });
    await deps.recorder.event(trx, bookingId, {
      type: AIRLINE_CARD_TICKETING_REVIEW_EVENT,
      actor: input.actor,
      summary:
        "The airline did not issue every ticket of the order paid by airline card; staff check the order and decide.",
      data: { paymentId: payment.id, coverage: input.coverage },
      visibleToCustomer: false,
      requestId: input.requestId,
      now,
    });
    return { paymentId: payment.id, captured: false };
  }
  if (payment.status !== "captured") {
    await deps.payments.updatePayment(trx, payment.id, payment.version, {
      status: "captured",
      amount_authorized: payment.amount,
      amount_captured: payment.amount,
      authorized_at: payment.authorizedAt ?? now,
      captured_at: payment.capturedAt ?? now,
      failure_code: null,
      failure_message: null,
      updated_at: now,
    });
    await deps.payments.insertEvent(trx, {
      id: deps.ids.newId("pev"),
      payment_id: payment.id,
      type: "airline.charged",
      source: input.source,
      status_from: payment.status,
      status_to: "captured",
      amount: payment.amount,
      currency: payment.currency,
      payload: JSON.stringify({ bookingId }),
      created_at: now,
      updated_at: now,
    });
    await deps.bookings.updateBooking(trx, bookingId, { amount_paid: payment.amount, updated_at: now });
    await deps.recorder.event(trx, bookingId, {
      type: "payment.captured",
      actor: input.actor,
      summary: "The airline charged your card.",
      data: { paymentId: payment.id, amount: payment.amount },
      visibleToCustomer: true,
      requestId: input.requestId,
      now,
    });
  }
  return { paymentId: payment.id, captured: true };
}

// ---- The decisions, shared with the console's review closure (OBE-099) ----------------------------------------------
//
// The found and not-found decisions write the same rows whoever decides: the reconciliation here, or the staff who
// close a booking it handed to them (console.bookings.closeReview, console/review-closure.service.ts; OADR-0003's
// follow-up, lead decision (15l) of 2026-11-11). Each runs in its caller's transaction, after the caller locked the
// checkout, the booking and, for the not-found decision, its payments (OADR-0003 point 11) and checked that the booking
// is still `pending` in that checkout; the caller writes its own staff alerts and queues its own jobs.

/** What the decisions write with: the reconciliation's providers in the worker, or the console's in the API. */
export interface ReconcileDecisionDeps extends AirlineCardSettlementDeps {
  readonly checkouts: CheckoutRepository;
}

/** What the record step of a found order needs, read (and its documents decrypted) before the decision's transaction. */
export interface FoundOrderInput {
  readonly settings: BookingSettingsRow;
  readonly checkout: CheckoutRow;
  readonly contacts: readonly CheckoutContactRow[];
  readonly remarks: readonly CheckoutRemarkRow[];
  readonly travelers: readonly CheckoutTravelerView[];
  readonly policy: TicketingPolicy;
}

/**
 * Reads what the record step of a found order needs: the OTA's settings, the booking's checkout and its children, in a
 * short transaction, then the checkout travellers' documents decrypted outside it. Throws when the settings or the
 * checkout are missing (a `pending` booking always has both).
 */
export async function readFoundOrderInput(
  tx: TenantTx,
  deps: {
    readonly bookings: BookingsRepository;
    readonly checkouts: CheckoutRepository;
    readonly documents: TravelerDocuments;
  },
  schema: TenantSchema,
  checkoutId: string,
): Promise<FoundOrderInput> {
  const read = await tx.run(async (trx) => {
    const settings = await deps.bookings.settings(trx);
    const checkout = await deps.checkouts.checkout(trx, checkoutId);
    const children = await deps.checkouts.children(trx, checkoutId);
    return { settings, checkout, children };
  });
  if (read.settings === undefined || read.checkout === undefined) {
    throw new Error("the settings or the checkout of a pending booking are missing");
  }
  const { settings, checkout, children } = read;
  const travelers: CheckoutTravelerView[] = [];
  for (const row of children.travelers) {
    const opened = await deps.documents.open(schema, row.id, row);
    travelers.push({ row, documents: opened.documents, discounts: opened.discounts });
  }
  return {
    settings,
    checkout,
    contacts: children.contacts,
    remarks: children.remarks,
    travelers,
    policy: POLICIES.find((entry) => entry === settings.ticketingPolicy) ?? "issue_after_payment",
  };
}

/** The decision's own staff-only event: `booking.reconciled` of the reconciliation, `booking.reconcile_closed` of the staff. */
export interface DecisionEvent {
  readonly type: string;
  readonly summary: string;
  /**
   * The event's data, or the data built from what the record step recorded: its main locator is the helper's (OBE-154;
   * record-locators.ts), which only the record step knows.
   */
  readonly data: Record<string, unknown> | ((recorded: RecordedOrder) => Record<string, unknown>);
}

/** What the found decision recorded. */
export interface FoundOrderRecord {
  readonly result: RecordedOrder;
  /** The airline-card payment's settlement (OBE-051); `undefined` for a booking paid otherwise. */
  readonly airline: AirlineCardSettlement | undefined;
  /**
   * The Stripe payment the money step captures, not captured yet; `undefined` for an airline card, for the
   * `manual_review` policy without a ticket (`mustCaptureOrder`), or without one.
   */
  readonly capture: PaymentRow | undefined;
}

/**
 * The found decision (see the file header), in the caller's transaction: the order recorded as checkout.complete
 * records it (order-recorder.ts: its children, `confirmed`, `ticketed` or `partially_ticketed`, its events and the
 * `booking.confirmed` e-mail, by `actor`), `reconcile_outcome = found`, the checkout `completed` (which releases its
 * lock), the decision's `event` one millisecond later, and an airline-card payment settled as the airline charged it
 * (`settleAirlineCardOrder`). Answers what the caller's money step needs.
 */
export async function recordFoundOrder(
  trx: TenantTransaction,
  deps: ReconcileDecisionDeps,
  input: {
    readonly schema: TenantSchema;
    readonly tenantKey: string;
    /** The booking, locked by the caller after its checkout, still `pending` in `found.checkout`. */
    readonly booking: BookingRow;
    /** The order Find order found, read and redacted by its adapter (OBE-135; an Amadeus order by `neutralOrderOf`). */
    readonly order: NeutralOrder;
    readonly found: FoundOrderInput;
    readonly actor: ContextActor;
    readonly event: DecisionEvent;
    /** `payment_events.source` of an airline card's charge: the API's request or the worker's job. */
    readonly source: "api" | "system";
    readonly requestId: string;
    readonly supplierRequestId: string | null;
    readonly now: Date;
    /**
     * The booking's source is one Velexis supplies, told before the caller's transaction (OBE-154; RecordOrderInput).
     * Left out: the OTA's own source.
     */
    readonly velexisSource?: boolean | undefined;
  },
): Promise<FoundOrderRecord> {
  const { booking, found, now, requestId, supplierRequestId } = input;
  const result = await deps.recorder.record(trx, {
    schema: input.schema,
    tenantKey: input.tenantKey,
    booking,
    // The neutral order found, redacted by the adapter's step (OBE-127), which Find order answers (OBE-135).
    order: input.order,
    travelers: found.travelers,
    contacts: found.contacts,
    remarks: found.remarks,
    settings: found.settings,
    policy: found.policy,
    issueRequested: booking.issueRequested,
    locale: found.checkout.locale ?? found.settings.defaultLocale,
    actor: input.actor,
    requestId,
    supplierRequestId,
    now,
    velexisSource: input.velexisSource,
  });
  await deps.bookings.updateBooking(trx, booking.id, { reconcile_outcome: "found", updated_at: now });
  await deps.bookings.updateCheckout(trx, found.checkout.id, {
    status: "completed",
    completed_at: now,
    updated_at: now,
  });
  const actor = eventActorOf(input.actor);
  await deps.recorder.event(trx, booking.id, {
    type: input.event.type,
    actor,
    statusFrom: "pending",
    statusTo: result.status,
    summary: input.event.summary,
    data: typeof input.event.data === "function" ? input.event.data(result) : input.event.data,
    visibleToCustomer: false,
    supplierRequestId,
    requestId,
    // One millisecond after the record step's events: the timeline orders by time, then by the random id.
    now: new Date(now.getTime() + 1),
  });
  // An airline-card booking: the airline charged the card with the order (OBE-051), nothing to capture.
  const airline = await settleAirlineCardOrder(trx, deps, {
    bookingId: booking.id,
    coverage: result.coverage,
    actor,
    source: input.source,
    requestId,
    now: new Date(now.getTime() + 2),
  });
  const payment =
    airline === undefined && mustCaptureOrder(found.policy, result)
      ? await capturablePaymentOf(trx, deps, booking.id)
      : undefined;
  return { result, airline, capture: payment?.status === "captured" ? undefined : payment };
}

/** The booking's Stripe payment with a PaymentIntent (the last one), or `undefined` (an airline-card booking). */
export async function capturablePaymentOf(
  trx: TenantTransaction,
  deps: { readonly bookings: BookingsRepository; readonly payments: PaymentsRepository },
  bookingId: string,
): Promise<PaymentRow | undefined> {
  let payment: PaymentRow | undefined;
  for (const paymentId of await deps.bookings.paymentIdsOf(trx, bookingId)) {
    const row = await deps.payments.payment(trx, paymentId);
    if (row?.provider === "stripe" && row.providerPaymentId !== null) {
      payment = row;
    }
  }
  return payment;
}

/** The payment statuses of a Stripe payment whose authorisation the not-found decision voids (`payment.void`). */
const VOIDABLE_STATUSES: readonly string[] = [
  "requires_payment_method",
  "requires_action",
  "processing",
  "authorized",
];

/** What the not-found decision's e-mail needs besides the decision's providers. */
export interface NotConfirmedEmailDeps {
  readonly outbox: OutboxService;
  readonly reconcile: ReconcileRepository;
  /** STOREFRONT_BASE_DOMAIN: the booking page's link. */
  readonly baseDomain: string;
  /** Called for an e-mail the outbox refuses (InvalidNotificationError): the caller logs it, the decision stands. */
  readonly onEmailRefused: (bookingId: string) => void;
}

/**
 * The not-found decision (see the file header), in the caller's transaction, which locked the checkout, the booking
 * (`booking`, still `pending` in that checkout) and its payments: the booking `failed` (`failure_code =
 * SUPPLIER_TIMEOUT`, `reconcile_outcome = not_found`, `checkout_id` cleared) with the staff-only `booking.failed`
 * (`failed`, by `actor`) and the customer-visible `booking.not_confirmed` (`traveller.summary`), the checkout reopened
 * (`open`, or `expired` past its expiry) and, with `traveller.email`, the traveller's `booking.not_confirmed` e-mail.
 * Answers the Stripe payments whose authorisation the caller voids after the commit (`payment.void`); an airline-card
 * payment is never one of them.
 */
export async function failNotFoundBooking(
  trx: TenantTransaction,
  deps: ReconcileDecisionDeps & NotConfirmedEmailDeps,
  input: {
    readonly tenant: { readonly key: string; readonly defaultLocale: string };
    readonly booking: ReconcileBookingRow;
    readonly checkout: CheckoutRow | undefined;
    readonly payments: readonly ReconcilePaymentRow[];
    readonly settings: BookingSettingsRow | undefined;
    readonly actor: { readonly type: string; readonly id: string | null };
    readonly failureMessage: string;
    /** `booking.failed`: its summary and data (`paymentVoidQueued` is added). */
    readonly failed: { readonly summary: string; readonly data: Record<string, unknown> };
    /** The traveller's side: the customer-visible event's summary, and whether the e-mail goes. */
    readonly traveller: { readonly summary: string; readonly email: boolean };
    readonly requestId: string;
    readonly now: Date;
  },
): Promise<{ readonly voidable: readonly ReconcilePaymentRow[] }> {
  const { booking, checkout, now } = input;
  await deps.bookings.updateBooking(trx, booking.id, {
    status: "failed",
    ticketing_status: "not_applicable",
    checkout_id: null,
    failure_code: "SUPPLIER_TIMEOUT",
    failure_message: input.failureMessage,
    reconcile_outcome: "not_found",
    updated_at: now,
  });
  const voidable = input.payments.filter(
    (payment) =>
      payment.provider === "stripe" &&
      payment.providerPaymentId !== null &&
      VOIDABLE_STATUSES.includes(payment.status),
  );
  await deps.recorder.event(trx, booking.id, {
    type: "booking.failed",
    actor: input.actor,
    statusFrom: "pending",
    statusTo: "failed",
    summary: input.failed.summary,
    data: { ...input.failed.data, paymentVoidQueued: voidable.length > 0 },
    visibleToCustomer: false,
    requestId: input.requestId,
    now,
  });
  await deps.recorder.event(trx, booking.id, {
    type: "booking.not_confirmed",
    actor: input.actor,
    statusFrom: "pending",
    statusTo: "failed",
    summary: input.traveller.summary,
    visibleToCustomer: true,
    requestId: input.requestId,
    now: new Date(now.getTime() + 1),
  });
  if (checkout !== undefined && (checkout.status === "open" || checkout.status === "payment_pending")) {
    // The checkout can be completed again (with a new payment) while it has not expired.
    await deps.bookings.updateCheckout(trx, checkout.id, {
      status: checkout.expiresAt.getTime() > now.getTime() ? "open" : "expired",
      updated_at: now,
    });
  }
  if (input.traveller.email) {
    const children = checkout === undefined ? undefined : await deps.checkouts.children(trx, checkout.id);
    await queueNotConfirmedEmail(trx, deps, {
      tenant: input.tenant,
      booking,
      locale: checkout?.locale ?? null,
      contacts: children?.contacts ?? [],
      travelers: children?.travelers ?? [],
      settings: input.settings,
    });
  }
  return { voidable };
}

/** The e-mail `booking.not_confirmed` to the traveller (the checkout's primary contact, else the booking's e-mail). */
async function queueNotConfirmedEmail(
  trx: TenantTransaction,
  deps: NotConfirmedEmailDeps,
  input: {
    readonly tenant: { readonly key: string; readonly defaultLocale: string };
    readonly booking: ReconcileBookingRow;
    readonly locale: string | null;
    readonly contacts: readonly CheckoutContactRow[];
    readonly travelers: readonly CheckoutTravelerRow[];
    readonly settings: BookingSettingsRow | undefined;
  },
): Promise<void> {
  const { booking, contacts, travelers, settings, tenant } = input;
  const primary = contacts.find((contact) => contact.isPrimary) ?? contacts[0];
  const offers = await offersOfPricedOffer(trx, deps.reconcile, booking.pricedOfferId);
  const language = primary?.language ?? null;
  const locale = [language, input.locale, settings?.defaultLocale ?? null].find(
    (value): value is string => value !== null && LOCALE.test(value),
  );
  try {
    await deps.outbox.enqueue(trx, {
      templateKey: "booking.not_confirmed",
      to: primary?.email ?? booking.contactEmail,
      locale: locale ?? tenant.defaultLocale,
      customerId: booking.customerId,
      bookingId: booking.id,
      dedupeKey: `booking.not_confirmed:${booking.id}`,
      data: {
        booking: {
          reference: booking.reference,
          recordLocator: "",
          url: `${storefrontUrl(tenant.key, deps.baseDomain)}/booking.html?id=${booking.id}`,
          total: { amount: booking.totalAmount, currency: booking.currency },
          contact: { firstName: primary?.firstName ?? "", lastName: primary?.lastName ?? "" },
          travellers: travelers.map((traveler) => ({
            firstName: traveler.firstName ?? "",
            lastName: traveler.lastName ?? "",
          })),
          segments: segmentPlansOf(offers).map((segment) => ({
            origin: segment.departureIata,
            destination: segment.arrivalIata,
            departureAt: segment.departureLocal,
            arrivalAt: segment.arrivalLocal,
            carrierCode: segment.carrierCode,
            flightNumber: segment.flightNumber,
          })),
        },
      },
    });
  } catch (error) {
    // A call the outbox refuses (InvalidNotificationError, raised before any SQL) is reported and skipped, so the
    // booking's state is recorded all the same.
    if (!(error instanceof InvalidNotificationError)) {
      throw error;
    }
    deps.onEmailRefused(booking.id);
  }
}

/**
 * The offers of a priced offer, for the e-mail's flights; none when they cannot be read. The stored answer is read by
 * the priced-offer reader of the priced offer's supplier (OBE-119), and its offers by the offer reader of the same
 * supplier: a supplier without a reader is an internal error, never read with another reader (OBE-118). 2026-12-09
 * (OBE-218, the owner's word "Extend Files, merge now"): the offers were read with the Amadeus reader alone, whose
 * guard refused another supplier's priced offer, so the console's `not_booked` of a booking of another source
 * answered `500`; they are now read with the booking supplier's own offer reader.
 */
export async function offersOfPricedOffer(
  trx: TenantTransaction,
  repository: Pick<ReconcileRepository, "pricedOfferResponse">,
  pricedOfferId: string | null,
): Promise<ParsedOffer[]> {
  if (pricedOfferId === null) {
    return [];
  }
  const priced = await repository.pricedOfferResponse(trx, pricedOfferId);
  if (priced === undefined) {
    return [];
  }
  const pricedReader = pricedOfferReaderOf(priced.supplier);
  const reader = offerReaderOf(priced.supplier);
  return pricedReader
    .readPricingReply(priced.response)
    .flightOffers.flatMap((offer) => reader.readOffer(offer) ?? []);
}

// ---- The service ----------------------------------------------------------------------------------------------------

/** Why an attempt did nothing. */
export type ReconcileSkip =
  /** No such booking in the tenant, or another transaction holds it. */
  | "not_claimable"
  | "not_pending"
  /**
   * Pending without `reconcile_until`: its checkout.complete is still under way, or the scan has not adopted its stale
   * claim yet (RECONCILE_ADOPT_AFTER_MS).
   */
  | "not_reconciling"
  | "decided"
  /** Sent less than RECONCILE_FIRST_DELAY_MS ago, or attempted less than RECONCILE_CLAIM_GAP_MS ago. */
  | "not_due";

/** Why an attempt left the booking `pending`. */
export type ReconcileWait =
  /** A complete search before `reconcile_until` found nothing. */
  | "not_found_yet"
  /** No booking queue, before `reconcile_until`: nothing to search. */
  | "no_queue"
  /**
   * Before `reconcile_until`, a search that could not read every PNR that may be the order (SearchGap): the next
   * attempt looks again.
   */
  | "search_incomplete"
  /**
   * At or after `reconcile_until`, a search incomplete only because of transient failures, within the grace of
   * RECONCILE_DEADLINE_RETRIES more attempts (lead decision (3) of 2026-10-22): the next attempt searches again.
   */
  | "deadline_retry"
  /** The order was found but could not be recorded: the next attempt tries again, staff were alerted. */
  | "record_failed";

/** What one attempt did (kept with the BullMQ job): ids, counts and codes, never more. */
export type ReconcileOutcome =
  | { readonly outcome: "skipped"; readonly reason: ReconcileSkip }
  | {
      readonly outcome: "pending";
      readonly attempts: number;
      readonly reason: ReconcileWait;
      /** `deadline_retry`: which of the RECONCILE_DEADLINE_RETRIES more attempts comes next (1 to 3). */
      readonly retry?: number;
    }
  | {
      readonly outcome: "found";
      readonly attempts: number;
      readonly status: string;
      readonly captured: boolean;
      readonly ticketing: string | null;
    }
  | { readonly outcome: "not_found"; readonly attempts: number; readonly voids: number }
  /**
   * The search at `reconcile_until` was still incomplete: the booking stays `pending` with its authorisation and
   * `reconcile_outcome = manual_review`, and the staff decide (OADR-0003 point 5).
   */
  | { readonly outcome: "manual_review"; readonly attempts: number; readonly gap: SearchGap }
  /**
   * An airline-card booking whose order was not found by `reconcile_until` (or without a booking queue): the staff's
   * review instead of the failure, as the airline may have charged the card (OBE-051, OADR-0004 point 7).
   */
  | {
      readonly outcome: "manual_review";
      readonly attempts: number;
      readonly reason: typeof AIRLINE_CARD_NOT_FOUND;
    }
  /** Decided meanwhile by another attempt or by staff, or another attempt claimed it since: nothing written. */
  | { readonly outcome: "decided_elsewhere" | "claim_lost"; readonly attempts: number };

/** A claimed booking. */
interface Claim {
  readonly booking: ReconcileBookingRow;
  /** `reconcile_attempts` after the claim: its fencing token. */
  readonly attempts: number;
  /** The more attempts after `reconcile_until` already given (RECONCILE_DEADLINE_RETRY_EVENT), at the claim. */
  readonly deadlineRetries: number;
  /** When the attempt claimed the booking, before its search. */
  readonly claimedAt: Date;
  readonly startedAt: Date;
  readonly until: Date;
  readonly environment: "test" | "live";
}

/** What a search found. */
export type SearchResult =
  | { readonly kind: "found"; readonly order: NeutralOrder; readonly supplierRequestId: string | null }
  /** Every PNR that may be the order was read, and none carries the booking's remark: the order is absent. */
  | { readonly kind: "absent"; readonly candidates: number }
  /**
   * Not every PNR that may be the order could be read (`gap`, with the API code of a failed call): proves nothing.
   * `candidates` and `read` count the PNRs worth reading and those read. `transient`: only calls that failed
   * transiently (Find order's `transient`) left it incomplete, so the grace after `reconcile_until` applies.
   */
  | {
      readonly kind: "incomplete";
      readonly gap: SearchGap;
      readonly code: string;
      readonly candidates: number;
      readonly read: number;
      /** Entries that may be the order but cannot be read (OBE-135: Find order's count, for the log). */
      readonly unreadable: number;
      readonly transient: boolean;
    }
  | { readonly kind: "no_queue" };

/** The search of a booking whose source cannot look for an order (plan §4.10): never made, incomplete for ever. */
const NOT_SEARCHABLE: SearchResult = Object.freeze({
  kind: "incomplete",
  gap: "not_searchable",
  code: "FEATURE_DISABLED",
  candidates: 0,
  read: 0,
  unreadable: 0,
  transient: false,
});

/** What an attempt reads of the booking and its settings for its search (`findBookingOrder`). */
export interface BookingOrderSearch {
  readonly tenantId: string;
  readonly environment: "test" | "live";
  readonly booking: Pick<
    ReconcileBookingRow,
    "id" | "reference" | "supplier" | "queuingOfficeId" | "leadLastName"
  >;
  /** `create_order_started_at`: when the order was sent. */
  readonly startedAt: Date;
  /** The attempt's number (its claim's `reconcile_attempts`). */
  readonly attempt: number;
  readonly settings: Pick<BookingSettingsRow, "bookingQueueNumber" | "bookingQueueCategory"> | undefined;
  readonly requestId: string;
}

/**
 * The search of an attempt (step 2 of the file header), through the ingestion engine (OBE-135): the capability "Find
 * order" of the booking's source first (never its name). A source that declares `none` is never searched: the search
 * is incomplete (`not_searchable`), so the booking stays `pending` and goes to the staff's review at `reconcile_until`
 * (plan §4.10). A search by queue and remark without the OTA's booking queue is `no_queue`, as before. Otherwise Find
 * order with the booking's reference, queuing office, queue, lead last name, the time its order was sent and the
 * attempt's number; its answer becomes the search's result, with the queue's entries when the queue was listed.
 */
export async function findBookingOrder(
  engine: Pick<SupplyEngine, "capabilitiesOf" | "findOrder">,
  search: BookingOrderSearch,
): Promise<{ readonly result: SearchResult; readonly queueEntries: number | undefined }> {
  const { booking, settings } = search;
  const row = { supplier: booking.supplier };
  const mode = engine.capabilitiesOf(row).findOrder;
  if (mode === "none") {
    return { result: NOT_SEARCHABLE, queueEntries: undefined };
  }
  const queue = settings?.bookingQueueNumber ?? null;
  if (mode === "queue_and_remark" && queue === null) {
    return { result: { kind: "no_queue" }, queueEntries: undefined };
  }
  const answer = await engine.findOrder(
    reconcileFindContext(search.tenantId, search.environment, booking, search.requestId),
    row,
    {
      reference: booking.reference,
      queuingOfficeId: booking.queuingOfficeId,
      where: {
        kind: "search",
        queue: queue === null ? null : { number: queue, category: settings?.bookingQueueCategory ?? 0 },
        leadLastName: booking.leadLastName,
        sentAt: search.startedAt,
        attempt: search.attempt,
      },
    },
  );
  return { result: searchResultOf(answer), queueEntries: answer.queueEntries };
}

/** The search's result of Find order's answer: only `absent` is the complete search that proves the order absent. */
function searchResultOf(answer: FindOrderCallResult): SearchResult {
  switch (answer.outcome) {
    case "found":
      return { kind: "found", order: answer.order, supplierRequestId: answer.call.supplierRequestId };
    case "absent":
      return { kind: "absent", candidates: answer.candidates };
    case "incomplete":
      return {
        kind: "incomplete",
        gap: answer.gap,
        code: answer.error.code,
        candidates: answer.candidates,
        read: answer.read,
        unreadable: answer.unreadable,
        transient: answer.transient,
      };
  }
}

/** The API code of a failed call: an AppError's code, `INTERNAL_ERROR` for anything else (a bug). */
function codeOf(error: unknown): string {
  return error instanceof AppError ? error.code : "INTERNAL_ERROR";
}

/** Why the claim of `row` is refused at `now`, or `undefined` when it may be claimed. */
export function reconcileClaimSkip(row: ReconcileBookingRow, now: Date): ReconcileSkip | undefined {
  if (row.status !== "pending") {
    return "not_pending";
  }
  if (row.reconcileUntil === null || row.createOrderStartedAt === null) {
    return "not_reconciling";
  }
  if (row.reconcileOutcome !== null) {
    return "decided";
  }
  if (now.getTime() < row.createOrderStartedAt.getTime() + RECONCILE_FIRST_DELAY_MS) {
    return "not_due";
  }
  if (row.reconcileAttempts > 0 && now.getTime() - row.updatedAt.getTime() < RECONCILE_CLAIM_GAP_MS) {
    return "not_due";
  }
  return undefined;
}

/**
 * The decision an attempt takes after its search (see the file header): a found order is recorded; before
 * `reconcile_until` anything else waits for the next attempt; at or after it, a complete search that found nothing
 * (or the lack of a booking queue, OADR-0003 point 5) fails the booking and voids, and an incomplete one goes to the
 * staff's review (lead decision of 2026-10-21, third batch: an incomplete search never proves the order absent),
 * unless only transient failures left it incomplete (`grace.transient`) and fewer than RECONCILE_DEADLINE_RETRIES
 * more attempts were given (`grace.used`): then it is tried again (lead decision (3) of 2026-10-22).
 */
export function reconcileDecision(
  search: SearchResult["kind"],
  pastDeadline: boolean,
  grace: { readonly transient: boolean; readonly used: number } = { transient: false, used: 0 },
): "record" | "fail" | "review" | "retry" | "wait" {
  if (search === "found") {
    return "record";
  }
  if (!pastDeadline) {
    return "wait";
  }
  if (search !== "incomplete") {
    return "fail";
  }
  return grace.transient && grace.used < RECONCILE_DEADLINE_RETRIES ? "retry" : "review";
}

/** Runs one reconciliation attempt of a booking (see the file header). */
@Injectable()
export class ReconcileService {
  private readonly baseDomain: string;

  constructor(
    private readonly tx: TenantTx,
    private readonly repository: ReconcileRepository,
    private readonly bookings: BookingsRepository,
    private readonly checkouts: CheckoutRepository,
    private readonly documents: TravelerDocuments,
    private readonly payments: PaymentsRepository,
    private readonly recorder: OrderRecorder,
    private readonly ticketing: TicketingService,
    private readonly engine: SupplyEngine,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly outbox: OutboxService,
    private readonly alerts: StaffAlerts,
    @InjectQueue(OTA_QUEUE.payments) private readonly paymentsQueue: Queue,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    config: ConfigService<WorkerConfig, true>,
    @InjectPinoLogger(ReconcileService.name) private readonly logger: PinoLogger,
  ) {
    this.baseDomain = config.get("STOREFRONT_BASE_DOMAIN", { infer: true });
  }

  /** The platform reads OBE-148's helper looks the booking's source up in (OBE-154), before the decision's transaction. */
  @Inject(PlatformCache) private readonly platform!: PlatformCache;

  /**
   * One attempt for the booking `bookingId` of `tenant`, in the tenant's job context; `requestId` names the job in the
   * Amadeus and Stripe calls and the events. Amadeus and Stripe failures are recorded or waited out, never thrown; a
   * database error is thrown (the job fails, and BullMQ or the next scan tries again).
   */
  async attempt(tenant: PlatformTenant, bookingId: string, requestId: string): Promise<ReconcileOutcome> {
    const claim = await this.claim(bookingId);
    if (typeof claim === "string") {
      this.logger.debug({ bookingId, reason: claim }, "bookings.reconcile_skipped");
      return { outcome: "skipped", reason: claim };
    }
    const settings = await this.tx.run((trx) => this.bookings.settings(trx));
    const search = await this.search(tenant, claim, settings, requestId);
    // Only a search that started at or after `reconcile_until` may prove the order absent.
    const pastDeadline = claim.claimedAt.getTime() >= claim.until.getTime();
    this.logger.info(
      {
        bookingId,
        attempt: claim.attempts,
        search: search.kind,
        ...(search.kind === "absent" ? { candidates: search.candidates } : {}),
        ...(search.kind === "incomplete"
          ? {
              gap: search.gap,
              code: search.code,
              candidates: search.candidates,
              read: search.read,
              transient: search.transient,
            }
          : {}),
        pastDeadline,
      },
      "bookings.reconcile_searched",
    );
    const grace = {
      transient: search.kind === "incomplete" && search.transient,
      used: claim.deadlineRetries,
    };
    switch (reconcileDecision(search.kind, pastDeadline, grace)) {
      case "record":
        return search.kind === "found"
          ? await this.recordFound(tenant, claim, search.order, search.supplierRequestId, requestId)
          : { outcome: "pending", attempts: claim.attempts, reason: "search_incomplete" };
      case "fail":
        return await this.failNotFound(tenant, claim, settings, search.kind === "no_queue", requestId);
      case "review":
        return search.kind === "incomplete"
          ? await this.manualReview(tenant, claim, settings, search, requestId)
          : { outcome: "pending", attempts: claim.attempts, reason: "search_incomplete" };
      case "retry":
        return search.kind === "incomplete"
          ? await this.deadlineRetry(claim, search, requestId)
          : { outcome: "pending", attempts: claim.attempts, reason: "search_incomplete" };
      case "wait":
        return {
          outcome: "pending",
          attempts: claim.attempts,
          reason:
            search.kind === "incomplete"
              ? "search_incomplete"
              : search.kind === "no_queue"
                ? "no_queue"
                : "not_found_yet",
        };
    }
  }

  // ---- Step 1: the claim -------------------------------------------------------------------------------------------

  private async claim(bookingId: string): Promise<Claim | ReconcileSkip> {
    return await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const row = await this.repository.lock(trx, bookingId, { skipLocked: true });
      if (row === undefined) {
        return "not_claimable";
      }
      const skip = reconcileClaimSkip(row, now);
      if (skip !== undefined) {
        return skip;
      }
      if (
        (row.environment !== "test" && row.environment !== "live") ||
        row.createOrderStartedAt === null ||
        row.reconcileUntil === null
      ) {
        return "not_claimable";
      }
      const attempts = row.reconcileAttempts + 1;
      await this.repository.markAttempt(trx, row.id, attempts, now);
      // The grace used so far (lead decision (3) of 2026-10-22); only an attempt past the deadline asks.
      const deadlineRetries =
        now.getTime() >= row.reconcileUntil.getTime()
          ? await this.repository.deadlineRetries(trx, row.id)
          : 0;
      this.logger.info({ bookingId: row.id, attempt: attempts }, "bookings.reconcile_claimed");
      return {
        booking: row,
        attempts,
        deadlineRetries,
        claimedAt: now,
        startedAt: row.createOrderStartedAt,
        until: row.reconcileUntil,
        environment: row.environment,
      };
    });
  }

  // ---- Step 2: the search ------------------------------------------------------------------------------------------

  private async search(
    tenant: PlatformTenant,
    claim: Claim,
    settings: BookingSettingsRow | undefined,
    requestId: string,
  ): Promise<SearchResult> {
    const bookingId = claim.booking.id;
    const { result, queueEntries } = await findBookingOrder(this.engine, {
      tenantId: tenant.id,
      environment: claim.environment,
      booking: claim.booking,
      startedAt: claim.startedAt,
      attempt: claim.attempts,
      settings,
      requestId,
    });
    const queue = settings?.bookingQueueNumber ?? null;
    if (queue !== null && queueEntries !== undefined && queueEntries >= BOOKING_QUEUE_ALERT_ENTRIES) {
      // Staff clean the queue by hand before it outgrows one answer; the search's answer stands as it would without it.
      await this.queueNearlyFull(tenant, claim, settings, queue, queueEntries);
    }
    if (result.kind === "incomplete") {
      const { gap, code, candidates, unreadable, read, transient } = result;
      const fields = { bookingId, gap, code, candidates, unreadable, read, transient };
      if (gap === "lead_unknown" || gap === "order_unreadable") {
        // No name to match a PNR with, or an order that exists but cannot be recorded: never failed for it.
        this.logger.error(fields, `bookings.reconcile_${gap}`);
      } else if (gap === "not_searchable") {
        this.logger.warn(fields, "bookings.reconcile_not_searchable");
      } else {
        this.logger.warn(fields, "bookings.reconcile_search_partial");
      }
    }
    return result;
  }

  // ---- Step 3: found -----------------------------------------------------------------------------------------------

  private async recordFound(
    tenant: PlatformTenant,
    claim: Claim,
    order: NeutralOrder,
    supplierRequestId: string | null,
    requestId: string,
  ): Promise<ReconcileOutcome> {
    const id = claim.booking.id;
    const checkoutId = claim.booking.checkoutId;
    if (checkoutId === null) {
      throw new Error("a pending booking without its checkout");
    }
    // What the record step needs, read (and decrypted) before the decision's transaction.
    const found = await readFoundOrderInput(
      this.tx,
      { bookings: this.bookings, checkouts: this.checkouts, documents: this.documents },
      tenant.schemaName,
      checkoutId,
    );
    const { settings, policy } = found;
    // OBE-154: the booking's source, before the decision's transaction (record-locators.ts).
    const velexisSource = await velexisSourceById(this.tx, this.platform, tenant.id, id);
    let recorded: (FoundOrderRecord & { readonly issueRequested: boolean }) | undefined;
    try {
      recorded = await this.tx.run(async (trx) => {
        const now = this.clock.now();
        // The lock order: the checkout, then the booking (lead decision of 2026-10-21, OADR-0003 point 11).
        await this.checkouts.checkout(trx, checkoutId, true);
        const current = await this.repository.lock(trx, id, { skipLocked: false });
        if (
          current?.status !== "pending" ||
          current.reconcileOutcome !== null ||
          current.checkoutId !== checkoutId
        ) {
          return undefined;
        }
        const booking = await this.bookings.booking(trx, id);
        if (booking === undefined) {
          return undefined;
        }
        const decided = await recordFoundOrder(trx, this.decisionDeps(), {
          schema: tenant.schemaName,
          tenantKey: tenant.key,
          booking,
          order,
          found,
          actor: SYSTEM_ACTOR,
          event: {
            type: "booking.reconciled",
            summary: `The order of booking ${booking.reference} was found at the airline after a timeout and recorded.`,
            // OBE-154: the helper's main locator, as the record step wrote it.
            data: ({ recordLocator }) => ({ outcome: "found", attempt: claim.attempts, recordLocator }),
          },
          source: "system",
          requestId,
          supplierRequestId,
          now,
          velexisSource,
        });
        const { airline } = decided;
        if (airline?.captured === false) {
          await this.staffAlert(trx, tenant, booking, settings, AIRLINE_CARD_NOT_TICKETED, {
            reason:
              `The order of booking ${booking.reference}, paid by airline card, was found after a timeout without ` +
              "every ticket. The card cannot be used again: check the order in the office, then issue the tickets " +
              "with another form of payment or cancel the booking from the console.",
          });
        }
        if (decided.capture !== undefined) {
          // The capture below runs after this commit: its safety net is added before it (FIX-W29-OTA).
          await this.queueCaptureSafetyNet(tenant, id, decided.capture.id);
        }
        return { ...decided, issueRequested: booking.issueRequested };
      });
    } catch (error) {
      // The order exists at Amadeus but T2 rolled back: the booking stays pending, and the next attempt finds it again.
      this.logger.error({ bookingId: id, err: error }, "bookings.reconcile_record_failed");
      await this.tx.run((trx) =>
        this.staffAlert(trx, tenant, claim.booking, settings, "reconcile_record_failed", {
          reason:
            `The order of booking ${claim.booking.reference} was found at the airline after a timeout, but it could ` +
            "not be recorded; the reconciliation tries again every minute. Check the booking.",
        }),
      );
      return { outcome: "pending", attempts: claim.attempts, reason: "record_failed" };
    }
    if (recorded === undefined) {
      this.logger.warn({ bookingId: id, attempt: claim.attempts }, "bookings.reconcile_decided_elsewhere");
      return { outcome: "decided_elsewhere", attempts: claim.attempts };
    }
    const { result } = recorded;
    this.logger.info(
      { tenantId: tenant.id, bookingId: id, attempt: claim.attempts, status: result.status },
      "bookings.reconcile_found",
    );

    if (recorded.airline !== undefined) {
      // The airline card: charged by the airline with the order, which was issued at its creation (OBE-051).
      const final = await this.tx.run((trx) => this.bookings.booking(trx, id));
      return {
        outcome: "found",
        attempts: claim.attempts,
        status: final?.status ?? result.status,
        captured: recorded.airline.captured,
        ticketing: null,
      };
    }

    // The money, as checkout.complete's step 4.
    const mustCapture = mustCaptureOrder(policy, result);
    const issueDue =
      policy === "issue_after_payment" && result.coverage === "none" && !recorded.issueRequested;
    let captured = false;
    if (mustCapture) {
      captured = await this.capture(tenant, claim, result.status, issueDue, settings, requestId);
    } else {
      await this.tx.run((trx) =>
        this.staffAlert(trx, tenant, claim.booking, settings, "manual_review_policy", {
          reason:
            "The ticketing policy of the OTA is manual review: issue the tickets from the console, which captures the payment first.",
        }),
      );
    }

    // The issuance, as checkout.complete's step 5: through the ticketing job's attempt (a resync, then the issue).
    let ticketing: string | null = null;
    if (captured && issueDue) {
      const issued = await this.ticketing.attempt(tenant, id, requestId);
      ticketing = issued.outcome;
    }
    const final = await this.tx.run((trx) => this.bookings.booking(trx, id));
    return {
      outcome: "found",
      attempts: claim.attempts,
      status: final?.status ?? result.status,
      captured,
      ticketing,
    };
  }

  /**
   * The capture of the booking's Stripe payment (`pi:capture:<pay_id>:<amount>`); answers whether the payment is
   * captured. A booking without one (an airline-card booking) has nothing to capture. A failure is handled as
   * checkout.complete handles it (see the file header). A capture that worked makes the issuance due at once when
   * `issueDue` (`issue_after_payment` and no ticket yet).
   */
  private async capture(
    tenant: PlatformTenant,
    claim: Claim,
    bookingStatus: string,
    issueDue: boolean,
    settings: BookingSettingsRow,
    requestId: string,
  ): Promise<boolean> {
    const id = claim.booking.id;
    const read = await this.tx.run(async (trx) => {
      const booking = await this.bookings.booking(trx, id);
      const payment = await capturablePaymentOf(
        trx,
        { bookings: this.bookings, payments: this.payments },
        id,
      );
      const minorUnits =
        booking === undefined ? 2 : ((await this.payments.currencyMinorUnits(trx, booking.currency)) ?? 2);
      return { booking, payment, minorUnits };
    });
    if (read.booking === undefined || read.payment === undefined) {
      this.logger.info({ bookingId: id }, "bookings.reconcile_nothing_to_capture");
      return false;
    }
    const { booking, payment, minorUnits } = read;
    const ctx: GatewayContext = { tenantId: tenant.id, environment: claim.environment, requestId };
    // The total of the priced offer the order was sent from, which checkout.complete records on the booking before it
    // sends Flight Create Orders (a re-price included, lead decision of 2026-10-21, third batch), and never more than
    // the authorisation (`captureAmountOf`: a total above it captures the amount authorised).
    const amount = captureAmountOf(booking.totalAmount, payment, minorUnits);
    if (!new Money(amount).equals(booking.totalAmount)) {
      this.logger.error(
        { bookingId: id, paymentId: payment.id, total: booking.totalAmount, captured: amount },
        "bookings.reconcile_total_above_authorisation",
      );
    }
    let state: GatewayState | undefined;
    if (payment.status !== "captured") {
      try {
        state = await this.gateway.capture(
          ctx,
          {
            id: payment.id,
            checkoutId: payment.checkoutId,
            providerPaymentId: payment.providerPaymentId,
            currency: payment.currency,
            amount: new Money(payment.amount).toFixed(minorUnits),
            minorUnits,
            version: payment.version,
            account: recordedPaymentAccount(payment.metadata),
            connectionId: payment.providerConnectionId,
          },
          amount,
        );
      } catch (error) {
        this.logger.warn(
          { bookingId: id, paymentId: payment.id, code: codeOf(error) },
          "bookings.reconcile_capture_failed",
        );
        await this.captureFailed(tenant, claim, payment, bookingStatus, amount, settings, requestId);
        return false;
      }
    }
    await this.tx.run(async (trx) => {
      const now = this.clock.now();
      // The lock order of a transaction that changes a booking and its payment: the booking first, then the payment.
      await this.bookings.booking(trx, id, true);
      const current = await this.payments.payment(trx, payment.id, true);
      if (current !== undefined && state !== undefined) {
        const update = providerStateUpdate(current, state, now);
        if (update.kind === "apply") {
          await this.payments.updatePayment(trx, current.id, current.version, update.values);
          await this.paymentEvent(trx, current, {
            type: "payment.captured",
            statusFrom: current.status,
            statusTo: update.status,
            amount,
            payload: { bookingId: id, source: RECONCILE_OPERATION },
            now,
          });
        }
      }
      const received = state === undefined ? payment.amountCaptured : state.amountReceived;
      await this.bookings.updateBooking(trx, id, {
        amount_paid: new Money(received).toFixed(minorUnits),
        // Step 5 of checkout.complete: the issuance is requested by the capture and due now (the ticketing scan takes it
        // when this job does not); `ticketing_requested_at` is when issuance was first requested (tenant.sql).
        ...(issueDue ? { ticketing_requested_at: now, ticketing_next_attempt_at: now } : {}),
        updated_at: now,
      });
      await this.recorder.event(trx, id, {
        type: "payment.captured",
        actor: SYSTEM_ACTOR,
        summary: "Payment received.",
        data: { paymentId: payment.id, amount },
        visibleToCustomer: true,
        requestId,
        now,
      });
    });
    return true;
  }

  /** The providers the decisions shared with the console's review closure write with (OBE-099). */
  private decisionDeps(): ReconcileDecisionDeps & NotConfirmedEmailDeps {
    return {
      bookings: this.bookings,
      checkouts: this.checkouts,
      payments: this.payments,
      recorder: this.recorder,
      ids: this.ids,
      outbox: this.outbox,
      reconcile: this.repository,
      baseDomain: this.baseDomain,
      onEmailRefused: (bookingId) => {
        this.logger.error(
          { bookingId, template: "booking.not_confirmed" },
          "bookings.reconcile_email_invalid",
        );
      },
    };
  }

  /**
   * The safety net of the capture after the record step (lead decision (4) of 2026-10-24, FIX-W29-OTA; see the file
   * header): the delayed `payment.capture_retry` of the payment (`capture-retry-<pay_id>`), added in the record step's
   * transaction before its commit. Never throws: a net Redis does not take is logged.
   */
  private async queueCaptureSafetyNet(
    tenant: PlatformTenant,
    bookingId: string,
    paymentId: string,
  ): Promise<void> {
    const net = safetyNetJob("capture", tenant.id, paymentId, CAPTURE_RETRY_DELAY_MS);
    const outcome = await addSafetyNet(this.paymentsQueue, net);
    if (outcome !== "added") {
      this.logger.warn(
        { bookingId, jobId: net.opts.jobId, outcome },
        "bookings.capture_safety_net_not_queued",
      );
    }
  }

  /** A failed capture after the order was recorded: as checkout.complete's (see the file header). */
  private async captureFailed(
    tenant: PlatformTenant,
    claim: Claim,
    payment: PaymentRow,
    bookingStatus: string,
    amount: string,
    settings: BookingSettingsRow,
    requestId: string,
  ): Promise<void> {
    const id = claim.booking.id;
    await this.tx.run(async (trx) => {
      const now = this.clock.now();
      await this.bookings.updateBooking(trx, id, {
        // A ticketed booking keeps `issued` (bookings_ticketing_ck); the others wait for staff.
        ...(bookingStatus === "ticketed"
          ? {}
          : { ticketing_status: "manual_review", ticketing_next_attempt_at: null }),
        ticketing_error_code: "PAYMENT_CAPTURE_FAILED",
        ticketing_error: "The Stripe capture failed after the order was found and recorded",
        updated_at: now,
      });
      const current = await this.payments.payment(trx, payment.id, true);
      if (current !== undefined) {
        await this.paymentEvent(trx, current, {
          type: "payment.capture_failed",
          payload: { bookingId: id, amount },
          now,
        });
      }
      await this.recorder.event(trx, id, {
        type: "payment.capture_failed",
        actor: SYSTEM_ACTOR,
        summary: "The payment could not be captured; staff will review the booking.",
        data: { paymentId: payment.id },
        visibleToCustomer: false,
        requestId,
        now,
      });
      await this.staffAlert(trx, tenant, claim.booking, settings, "capture_failed", {
        reason:
          "The payment could not be captured after the order was found and recorded. The capture is retried once in 10 minutes; check the payment before issuing.",
      });
      const job = paymentJob(PAYMENT_JOB.captureRetry, tenant.id, payment.id);
      afterCommit(trx, () =>
        this.paymentsQueue.add(job.name, job.data, { ...job.opts, delay: CAPTURE_RETRY_DELAY_MS }).then(
          () => undefined,
          (error: unknown) => {
            this.logger.warn({ paymentId: payment.id, err: error }, "bookings.enqueue_failed");
          },
        ),
      );
    });
  }

  // ---- Step 3: not found -------------------------------------------------------------------------------------------

  private async failNotFound(
    tenant: PlatformTenant,
    claim: Claim,
    settings: BookingSettingsRow | undefined,
    noQueue: boolean,
    requestId: string,
  ): Promise<ReconcileOutcome> {
    const id = claim.booking.id;
    const checkoutId = claim.booking.checkoutId;
    const decided = await this.tx.run(async (trx): Promise<ReconcileOutcome> => {
      const now = this.clock.now();
      // The lock order of the claim: the checkout, then the booking, then its payments (lead decision of 2026-10-21,
      // OADR-0003 point 11). Before FIX-W25-BOOKINGS the checkout came last, after the booking and the payments.
      const checkout = checkoutId === null ? undefined : await this.checkouts.checkout(trx, checkoutId, true);
      const current = await this.repository.lock(trx, id, { skipLocked: false });
      if (
        current?.status !== "pending" ||
        current.reconcileOutcome !== null ||
        current.checkoutId !== checkoutId
      ) {
        return { outcome: "decided_elsewhere", attempts: claim.attempts };
      }
      if (current.reconcileAttempts !== claim.attempts) {
        // Another attempt claimed the booking since: it decides with its own, newer search.
        return { outcome: "claim_lost", attempts: claim.attempts };
      }
      const payments = await this.repository.lockPayments(trx, id);
      if (payments.some((payment) => payment.method === "airline_card")) {
        // The airline may have charged the card: never an automatic failure, the staff decide (OADR-0004 point 7).
        return await this.airlineCardReview(trx, tenant, claim, current, settings, noQueue, requestId, now);
      }
      const { voidable } = await failNotFoundBooking(trx, this.decisionDeps(), {
        tenant,
        booking: current,
        checkout,
        payments,
        settings,
        actor: SYSTEM_ACTOR,
        failureMessage: noQueue
          ? "booking.reconcile: no booking queue to look for the order in; not confirmed after 15 minutes"
          : "booking.reconcile: the order was not found in the booking queue within 15 minutes",
        failed: {
          summary: `Booking ${current.reference} not confirmed: the order was not found after the timeout.`,
          data: {
            code: "SUPPLIER_TIMEOUT",
            reconcileOutcome: "not_found",
            attempt: claim.attempts,
            bookingQueue: !noQueue,
          },
        },
        traveller: {
          summary: NOT_CONFIRMED_SUMMARY,
          email: true,
        },
        requestId,
        now,
      });
      await this.staffAlert(trx, tenant, current, settings, "reconcile_not_found", {
        reason: noQueue
          ? `Amadeus did not confirm booking ${current.reference} and the OTA has no booking queue, so the order could ` +
            "not be looked for: check the office by hand. The booking is marked failed and the payment authorisation " +
            "is released; if the order exists, import it from the console and settle the payment with the traveller."
          : `Amadeus did not confirm booking ${current.reference} and its order was not found in the booking queue ` +
            "within 15 minutes. The booking is marked failed and the payment authorisation is released; if the order " +
            "turns up, import it from the console and settle the payment with the traveller.",
      });
      for (const payment of voidable) {
        const job = paymentJob(PAYMENT_JOB.void, tenant.id, payment.id);
        afterCommit(trx, () =>
          this.paymentsQueue.add(job.name, job.data, job.opts).then(
            () => undefined,
            (error: unknown) => {
              this.logger.warn({ paymentId: payment.id, err: error }, "bookings.enqueue_failed");
            },
          ),
        );
      }
      return { outcome: "not_found", attempts: claim.attempts, voids: voidable.length };
    });
    if (decided.outcome === "not_found") {
      this.logger.warn(
        { tenantId: tenant.id, bookingId: id, attempt: claim.attempts, noQueue, voids: decided.voids },
        "bookings.reconcile_not_found",
      );
    } else if (decided.outcome === "manual_review") {
      this.logger.warn(
        { tenantId: tenant.id, bookingId: id, attempt: claim.attempts, noQueue },
        "bookings.reconcile_airline_card_review",
      );
    } else {
      this.logger.warn(
        { bookingId: id, attempt: claim.attempts, outcome: decided.outcome },
        "bookings.reconcile_not_decided",
      );
    }
    return decided;
  }

  /**
   * An airline-card booking whose order was not found by `reconcile_until` (or without a booking queue; see the file
   * header), in the not-found decision's transaction, which locked the checkout, the booking and its payments: the
   * staff's review, nothing else changes (the checkout stays locked by the pending booking, the payment `processing`).
   */
  private async airlineCardReview(
    trx: TenantTransaction,
    tenant: PlatformTenant,
    claim: Claim,
    booking: ReconcileBookingRow,
    settings: BookingSettingsRow | undefined,
    noQueue: boolean,
    requestId: string,
    now: Date,
  ): Promise<ReconcileOutcome> {
    await this.bookings.updateBooking(trx, booking.id, {
      reconcile_outcome: "manual_review",
      ticketing_status: "manual_review",
      ticketing_next_attempt_at: null,
      updated_at: now,
    });
    await this.recorder.event(trx, booking.id, {
      type: RECONCILE_MANUAL_REVIEW_EVENT,
      actor: SYSTEM_ACTOR,
      statusFrom: "pending",
      statusTo: "pending",
      summary:
        `The order of booking ${booking.reference}, paid by airline card, was not found by ` +
        `${claim.until.toISOString()}; the airline may have charged the card, so the staff decide.`,
      data: {
        reconcileOutcome: "manual_review",
        reason: AIRLINE_CARD_NOT_FOUND,
        attempt: claim.attempts,
        bookingQueue: !noQueue,
      },
      visibleToCustomer: false,
      requestId,
      now,
    });
    await this.staffAlert(trx, tenant, booking, settings, `reconcile_${AIRLINE_CARD_NOT_FOUND}`, {
      reason: noQueue
        ? `Amadeus did not confirm booking ${booking.reference}, paid by airline card, and the OTA has no booking ` +
          "queue, so the order could not be looked for. The airline may have charged the card: look for the order " +
          `with the remark VELEXIS ${booking.reference} in the office, then settle the booking from the console.`
        : `Amadeus did not confirm booking ${booking.reference}, paid by airline card, and its order was not found ` +
          "in the booking queue within 15 minutes. The airline may have charged the card: look for the order with " +
          `the remark VELEXIS ${booking.reference} in the office, then settle the booking from the console (a ` +
          "charge without an order is reversed by the airline).",
    });
    return { outcome: "manual_review", attempts: claim.attempts, reason: AIRLINE_CARD_NOT_FOUND };
  }

  // ---- Step 3: undecided ---------------------------------------------------------------------------------------

  /**
   * The search of an attempt claimed at or after `reconcile_until` could not read every PNR that may be the order
   * (lead decision of 2026-10-21, third batch): the order may exist, so nothing is voided. As OADR-0003 point 5 settles
   * an order the reconciliation cannot decide, the booking stays `pending` with its checkout (still locked) and its
   * authorisation, gets `reconcile_outcome = manual_review` and `ticketing_status = manual_review` (the console's
   * "needs attention" list; the scan stops), the staff event `booking.reconcile_manual_review` and a staff alert; only
   * while the attempt still holds its claim. The staff look for the order in the office and decide.
   */
  private async manualReview(
    tenant: PlatformTenant,
    claim: Claim,
    settings: BookingSettingsRow | undefined,
    search: Extract<SearchResult, { kind: "incomplete" }>,
    requestId: string,
  ): Promise<ReconcileOutcome> {
    const id = claim.booking.id;
    const decided = await this.tx.run(async (trx): Promise<ReconcileOutcome> => {
      const now = this.clock.now();
      const current = await this.repository.lock(trx, id, { skipLocked: false });
      if (current?.status !== "pending" || current.reconcileOutcome !== null) {
        return { outcome: "decided_elsewhere", attempts: claim.attempts };
      }
      if (current.reconcileAttempts !== claim.attempts) {
        return { outcome: "claim_lost", attempts: claim.attempts };
      }
      await this.bookings.updateBooking(trx, id, {
        reconcile_outcome: "manual_review",
        ticketing_status: "manual_review",
        ticketing_next_attempt_at: null,
        updated_at: now,
      });
      await this.recorder.event(trx, id, {
        type: RECONCILE_MANUAL_REVIEW_EVENT,
        actor: SYSTEM_ACTOR,
        statusFrom: "pending",
        statusTo: "pending",
        summary:
          `The order of booking ${current.reference} could be neither found nor proven absent by ` +
          `${claim.until.toISOString()}; the payment authorisation is kept for the staff to decide.`,
        data: {
          reconcileOutcome: "manual_review",
          attempt: claim.attempts,
          gap: search.gap,
          code: search.code,
          candidates: search.candidates,
          read: search.read,
          deadlineRetries: claim.deadlineRetries,
        },
        visibleToCustomer: false,
        requestId,
        now,
      });
      await this.staffAlert(trx, tenant, current, settings, "reconcile_manual_review", {
        reason:
          search.gap === "not_searchable"
            ? notSearchableReason(current.reference)
            : `Amadeus did not confirm booking ${current.reference}, and by its deadline the reconciliation could ` +
              `not read every order of the booking queue that may be it (${search.gap}, ${search.code}). The ` +
              "booking stays pending and its payment is neither captured nor voided: look for the order with the " +
              `remark VELEXIS ${current.reference} in the office and settle the booking and its payment from the ` +
              "console.",
      });
      return { outcome: "manual_review", attempts: claim.attempts, gap: search.gap };
    });
    this.logger.warn(
      {
        tenantId: tenant.id,
        bookingId: id,
        attempt: claim.attempts,
        outcome: decided.outcome,
        gap: search.gap,
      },
      "bookings.reconcile_manual_review",
    );
    return decided;
  }

  /**
   * The search of an attempt claimed at or after `reconcile_until` is incomplete only because of transient failures,
   * and fewer than RECONCILE_DEADLINE_RETRIES more attempts were given (lead decision (3) of 2026-10-22, OADR-0003
   * point 5): only while the attempt still holds its claim, the staff event RECONCILE_DEADLINE_RETRY_EVENT (the grace
   * used is their number) and nothing else; the booking stays `pending` without an outcome, so the next scan's attempt
   * searches again, and decides like any attempt past the deadline (found, absent, or, failing again, another retry or
   * the review).
   */
  private async deadlineRetry(
    claim: Claim,
    search: Extract<SearchResult, { kind: "incomplete" }>,
    requestId: string,
  ): Promise<ReconcileOutcome> {
    const id = claim.booking.id;
    const retry = claim.deadlineRetries + 1;
    const decided = await this.tx.run(async (trx): Promise<ReconcileOutcome> => {
      const now = this.clock.now();
      const current = await this.repository.lock(trx, id, { skipLocked: false });
      if (current?.status !== "pending" || current.reconcileOutcome !== null) {
        return { outcome: "decided_elsewhere", attempts: claim.attempts };
      }
      if (current.reconcileAttempts !== claim.attempts) {
        return { outcome: "claim_lost", attempts: claim.attempts };
      }
      await this.recorder.event(trx, id, {
        type: RECONCILE_DEADLINE_RETRY_EVENT,
        actor: SYSTEM_ACTOR,
        statusFrom: "pending",
        statusTo: "pending",
        summary:
          `The search for the order of booking ${current.reference} at its deadline failed for a moment ` +
          `(${search.code}); it is tried again (${retry} of ${RECONCILE_DEADLINE_RETRIES}).`,
        data: {
          attempt: claim.attempts,
          retry,
          retries: RECONCILE_DEADLINE_RETRIES,
          gap: search.gap,
          code: search.code,
          candidates: search.candidates,
          read: search.read,
        },
        visibleToCustomer: false,
        requestId,
        now,
      });
      return { outcome: "pending", attempts: claim.attempts, reason: "deadline_retry", retry };
    });
    this.logger.warn(
      {
        bookingId: id,
        attempt: claim.attempts,
        outcome: decided.outcome,
        retry,
        gap: search.gap,
        code: search.code,
      },
      "bookings.reconcile_deadline_retry",
    );
    return decided;
  }

  // ---- Shared ------------------------------------------------------------------------------------------------------

  /**
   * A staff alert (`staff.manual_review`) to `ops_alert_email`, else the owners, else OPS_ALERT_EMAIL
   * (notifications/staff-recipients.ts), once per booking and kind (dedupe key `staff.manual_review:<bkg_…>:<kind>`),
   * written by StaffAlerts (staff-alerts.ts). A call the outbox refuses is logged and skipped, as the e-mails of
   * `enqueue` are.
   */
  private async staffAlert(
    trx: TenantTransaction,
    tenant: PlatformTenant,
    booking: Pick<ReconcileBookingRow, "id" | "reference">,
    settings: BookingSettingsRow | undefined,
    kind: string,
    alert: { readonly reason: string },
  ): Promise<void> {
    await this.alerts.send(trx, {
      settings,
      fallbackLocale: tenant.defaultLocale,
      booking: { id: booking.id, reference: booking.reference },
      dedupeKey: `staff.manual_review:${booking.id}:${kind}`,
      reason: alert.reason,
    });
  }

  /**
   * The staff alert of a booking queue that is nearly full (lead decision (5) of 2026-10-23): `staff.manual_review`
   * about the OTA, not a booking, at most once a UTC day per OTA and environment (`bookingQueueAlertKey`, the
   * environment of the booking whose search read the queue), in a short transaction of its own between two Amadeus
   * calls. Its failure is logged and never changes the search.
   */
  private async queueNearlyFull(
    tenant: PlatformTenant,
    claim: Claim,
    settings: BookingSettingsRow | undefined,
    queue: number,
    entries: number,
  ): Promise<void> {
    const now = this.clock.now();
    const category = settings?.bookingQueueCategory ?? 0;
    const office = claim.booking.queuingOfficeId ?? "the queuing office";
    try {
      const queued = await this.tx.run((trx) =>
        this.alerts.send(trx, {
          settings,
          fallbackLocale: tenant.defaultLocale,
          booking: null,
          path: "bookings",
          dedupeKey: bookingQueueAlertKey(now, claim.environment),
          reason:
            `The booking queue ${queue} (category ${category}) of ${office} (${claim.environment}) holds ${entries} ` +
            `PNRs; one Queue List answer carries at most ${RECONCILE_QUEUE_LIST_MAX}, and a fuller queue leaves the ` +
            "search for bookings whose answer was lost incomplete (they go to the staff's review instead of being " +
            "decided). Remove the PNRs of finished bookings from the queue by hand in Amadeus (runbook: Cleaning " +
            "the booking queue, ota/backend/README.md).",
        }),
      );
      this.logger.warn(
        {
          tenantId: tenant.id,
          bookingId: claim.booking.id,
          entries,
          limit: RECONCILE_QUEUE_LIST_MAX,
          queued,
        },
        "bookings.booking_queue_nearly_full",
      );
    } catch (error) {
      this.logger.error(
        { tenantId: tenant.id, bookingId: claim.booking.id, err: error },
        "bookings.booking_queue_alert_failed",
      );
    }
  }

  private async paymentEvent(
    trx: TenantTransaction,
    row: PaymentRow,
    event: {
      readonly type: string;
      readonly statusFrom?: string | undefined;
      readonly statusTo?: string | undefined;
      readonly amount?: string | undefined;
      readonly payload: Record<string, unknown>;
      readonly now: Date;
    },
  ): Promise<void> {
    await this.payments.insertEvent(trx, {
      id: this.ids.newId("pev"),
      payment_id: row.id,
      type: event.type,
      source: "system",
      status_from: event.statusFrom ?? null,
      status_to: event.statusTo ?? null,
      amount: event.amount ?? null,
      currency: event.amount === undefined ? null : row.currency,
      payload: JSON.stringify(event.payload),
      created_at: event.now,
      updated_at: event.now,
    });
  }
}
