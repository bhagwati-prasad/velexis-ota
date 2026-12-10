// bookings.quoteCancellation and bookings.cancel (quoteBookingCancellation, cancelBooking, `x-scope: customer`; OBE-049,
// OF-08 AC2; ota/docs/flows/change-and-cancel.md §2, §3 steps 3–7, §4, OADR-0003 point 7): what the owning customer,
// or the guest holding the booking's token, may cancel of a booking themselves, and the money that goes back. The
// booking access guard let the request in (`BookingAccessContext.require`); the validation interceptor checked the
// input. The mode and the refund estimate are cancellation-mode.ts's (pure).
//
// **Quote** (`quote`). The booking's order is read again first, with its refund fare rules: the refresh of
// CustomerBookingsService (Flight Order Management GET `fareRules=refunds`, throttled to one per booking and minute
// with bookings.get and getFareRules; a throttled call uses the stored order), which records the snapshot and the
// tickets. Then, read in one transaction: the mode (cancellation-mode.ts; `not_allowed` with `pending` while another
// cancellation is undecided, waits for the staff or has its DELETE in flight, the refusal of step 1 below:
// cancellation-state.ts `cancellationPendingOf` and `cancellationClaimPendingOf`, the fresh claim since FIX-W33-OTA, lead
// decision (1e) of 2026-10-29, so the quote never offers what the cancellation refuses), the payment the money step would act on
// (`moneyOf`: a Stripe payment `captured`/`partially_refunded`, else one `authorized`, else an airline-card payment),
// the booking's non-refundable fees (its priced offer's pricing snapshot, `keptFeesOf`; every OTA fee of the booking
// when the snapshot cannot be read), the `cancellation` fees of the markup and fee engine on the booking total
// (OADR-0005 point 7; the facts come from the booking's own rows, `pricingInputOfBooking`) and the payment's card fee
// unless its stored line is refundable (card-fees.ts `keptCardFeeOf`; lead decision (2) of 2026-10-23, second batch,
// FIX-W28-CANCEL), the estimate split over the
// travellers, and the REFUND and CANCELLATION fare rules behind it (customer scope: the airline's `refundingPreview`
// is net and never shown). The quote is cached for 10 minutes in `t:<tenantId>:<env>:cxq:<bookingId>` (the contract's
// `cxq:{bookingId}` under the tenant prefix every tenant key has, redis.keys.ts) with the booking's `version`; a Redis
// that does not answer only loses the cache.
//
// **Cancel** (`cancel`), `If-Match` and `Idempotency-Key` (the interceptor replays a stored answer, and a same-key
// request waits for the first one, so the handler runs once per key):
//
//   1. Checks without a lock (T0), so that a stale request costs no Amadeus call: `409 BOOKING_ALREADY_CANCELLED`,
//      `412 PRECONDITION_FAILED` (`details.currentVersion`), `403 FEATURE_DISABLED` (`details.feature =
//      "selfServiceCancellation"`) when the storefront has self-service cancellation off, `409 BOOKING_NOT_MODIFIABLE`
//      (`details.reason = "pending"`) while an earlier cancellation is undecided (a DELETE without an answer, below), a
//      cancellation request waits for the staff, or another cancellation's claim is fresh (its DELETE in flight:
//      `bookings.cancellation_claimed_at` younger than 5 minutes, `refuseWhileClaimed`; FIX-W32-OTA, lead decision (1b)
//      of 2026-10-28), and `409 BOOKING_NOT_MODIFIABLE` (`details.reason =
//      "ticketing_in_progress"`, the staff cancellation's refusal: `ticketingInProgress`) while the ticketing job or a
//      staff issuance holds a fresh ticketing claim (OADR-0014 point 6; FIX-W30-OTA, lead decision (1) of 2026-10-26),
//      and (OBE-156) `409 BOOKING_NOT_MODIFIABLE` (`details.reason = "pending"`, canCancel's reason) while a ticketing
//      request of the booking's source is between its write-ahead and its final status (`BookingRow.ticketingInFlight`;
//      the part of OADR-0020 item 13 that OBE-156 builds), checked again in T1 under the lock; the quote answers it as
//      `not_allowed` with `pending` (cancellation-mode.ts).
//   2. The quote: the cached one when it was made for the booking's current `version` and is still valid (a void
//      window that has closed is not, nor is a `not_allowed` quote: quoteValid), else a new one (the refresh above; a
//      timeout of that read answers `503 SUPPLIER_UNAVAILABLE`, as nothing was sent that could cancel). `not_allowed`
//      answers its reason (`409 BOOKING_NOT_MODIFIABLE`, `details.reason`, `details.action = "canCancel"`; `flown` and
//      `too_close_to_departure` come from the departure rule bookings.get's canCancel shows, allowed-actions.ts
//      `cancelDepartureReasonOf`, FIX-W30-OTA). A missing or different `expectedRefund` answers `409
//      REFUND_AMOUNT_CHANGED` with `details.expectedRefund` and `details.newRefund`, and nothing is cancelled.
//   3. The claim (T1): the booking locked `FOR NO KEY UPDATE SKIP LOCKED` (OADR-0014 point 6, lead addition to OBE-049:
//      a booking another claim or writer holds is skipped and answered `503 SERVICE_UNAVAILABLE` with `Retry-After`
//      (`retryAfterOf`, lead decision (8) of 2026-10-23, second batch), which the idempotency layer does not keep, so
//      the same key can be sent again; a transaction that only holds the booking's `FOR KEY
//      SHARE`, the foreign-key lock of an event, outbox or document insert, never makes it skip), every check of step 1
//      again against the locked row (and the quote's `version`), then `version + 1`, its marker. A second request with
//      the same ETag (another key, another tab) answers `503` while T1 holds the booking and `412` once it committed, so
//      Flight Order Management DELETE is sent once per version. In `request_only` mode T1 records the request itself
//      (below) and answers `202`. Since FIX-W31-OTA (lead decision (1) of 2026-10-27) the claim of a DELETE also writes
//      `bookings.cancellation_claimed_at` (`CancellationRepository.claim`), which every outcome step clears: the record
//      of the cancellation (`markCancelled`), of a request (`bumpVersion`), the flag of an unknown outcome (whose
//      `undecided` state holds from then on) and the release of a DELETE that applied nothing (Amadeus's 2552, a request
//      that never reached it, the staff cancellation's refusal: `releaseClaim`). Since FIX-W32-OTA (lead decision (1b)
//      of 2026-10-28) each of them clears its own claim's marker only (the value its T1 wrote: `ownClaimCleared`,
//      `releaseClaim`), so an outcome never ends another claim's hold, and a request with the ETag T1 left (another
//      tab that reloaded the booking) is refused while the marker is fresh (step 1's `pending`, checked again under
//      the lock), so no second DELETE is sent. From T1's
//      commit until then the ticketing job skips the booking (`cancellation_pending`), console.bookings.issue refuses
//      it and checkout.complete's own issuance leaves it to the job (cancellation-state.ts `cancellationHoldOf`), so no
//      Flight Order Issue goes to an order being deleted; a marker 5 minutes old (a request that stopped mid-DELETE)
//      holds nothing back.
//   4. `release` and `void`: Flight Order Management DELETE with no transaction open (OADR-0003 point 1):
//      - `204`: the record step (T2, `CancellationRecorder.recordCancelled`) and the money step in the same
//        transaction, then `200`; a T2 that fails (the order is gone, nothing was recorded) is answered and decided like
//        an unknown outcome (below, the flag's `reason` is `record_failed`), never a `500`;
//      - Amadeus 2552: `409 VERSION_CONFLICT`, nothing recorded;
//      - a business refusal of the airline (an Amadeus `4xx` of OADR-0003 point 9's refusals, such as tickets outside
//        the void window) and an order Amadeus no longer has (`404`, cancelled or purged outside Velexis: the staff
//        check it, no money moves) become a request (`recordRequest`, `202`);
//      - an error raised before the request left the backend, or a `401`/`403`/`429` that Amadeus refused it with
//        (OADR-0003 point 9, "not sent"): its code, nothing recorded (a timeout of the token request as
//        `503 SUPPLIER_UNAVAILABLE`);
//      - an unknown outcome (a timeout, an Amadeus `5xx`, a cut connection: the order may be cancelled): the booking is
//        flagged (`recordUnknownOutcome`: the staff event `booking.cancellation_timeout` with what was asked and the
//        deadline, 15 minutes), `booking.cancellation_check` is queued for the worker (first run 30 s later) and the
//        answer is `504 SUPPLIER_TIMEOUT` (`details.bookingId`), which the idempotency layer keeps with the booking. A
//        same-key retry never calls Amadeus (CancelBookingIdempotencyHooks): it replays the `504`
//        (`details.replayed: true`) until the worker decides, then the final `200` (the booking cancelled by this
//        request) or the final error (`502 SUPPLIER_ERROR`: the airline did not cancel; `409
//        BOOKING_ALREADY_CANCELLED`: someone else did).
//   5. The answer: CancellationResult (`cancellation`, and the booking in customer scope with that cancellation) with
//      the booking's new `ETag`; `200` when cancelled, `202` when pending. The cancellation is the block bookings.get
//      shows (bookings.mapper.ts `cancellationOf`, FIX-W28-CANCEL), so both always say the same.
//
// **Record** (`CancellationRecorder.recordCancelled`, T2 of the request and of the worker's check; the booking locked
// `FOR NO KEY UPDATE` by the caller and still live): `cancelled`, `cancelled_at`, `cancelled_by = customer`,
// `cancel_reason` (the typed reason code), no further ticketing attempt, `version + 1`; every segment `CANCELLED`,
// every ticket that still held a seat `VOID` (the order is gone: a DELETE Amadeus accepted voided them), the booked
// services `cancelled`; the customer-visible event `booking.cancelled` through OrderRecorder.event (the cancelled
// itinerary follows it, OBE-053); the traveller's `booking.cancelled` e-mail with the refund (once per booking). Then
// the money step, once: the status changes in the same transaction and every caller checks it under the lock first.
//
//   Stripe, captured     a `refunds` row (RefundsRepository.create, OBE-040: `pending`, the reason from the reason code,
//                        `requested_by` the customer) for the estimate (never more than can still be refunded), the
//                        customer-visible booking event `refund.requested` (lead decision 6 of 2026-10-22: worded as
//                        asked for; only Stripe's answer, the webhook's `refund.succeeded`, says it was refunded), and
//                        `refund.submit` queued after the commit (its claim and the key `refund:<rfd_id>` make one
//                        Stripe refund of any number of jobs). `refundStatus: pending`. A refund the repository refuses
//                        (refunded meanwhile) alerts the staff: `manual_review`, the cancellation stands
//   Stripe, authorised   lead decision (1) of 2026-10-23, second batch (FIX-W28-CANCEL): the amount the OTA keeps (the
//                        authorisation less the estimate: `authorisationSettlementOf`) is captured after the commit
//                        (`captureKept`, `pi:capture:<pay_id>:cancellation:<amount>`) and Stripe releases the rest;
//                        what Stripe reports is recorded with the capture paths' events and the release (a `refunds`
//                        row `succeeded`, RefundsRepository.recordRelease, and `refund.succeeded`). A capture that
//                        fails is recorded, alerted and retried by `payment.capture_retry` 10 minutes later; it never
//                        undoes the cancellation. `refundStatus: pending`, then `succeeded` with the release as
//                        `refund` (`manual_review` when the retry gives up). Only an authorisation of which nothing is
//                        kept is voided after the commit (`pi:cancel:<pay_id>`, `payment.voided`; a void that fails is
//                        queued as `payment.void`, OBE-040): `refundStatus: authorization_voided`, `pending` while it is
//                        queued. The event's `voidPaymentId`, or `capturePaymentId`, `captureAmount` and
//                        `releaseAmount`, let a later answer (a replay after a `504`, bookings.get) and the capture
//                        retry read which it is
//   airline card         `payment_events` `airline.void_expected` only (the airline reverses its charge; no Stripe
//                        call, no `refunds` row). `refundStatus: not_applicable`
//
// The safety net (lead decision (4) of 2026-10-24, FIX-W29-OTA): the capture of the kept amount and the void run after
// the record step's commit, so a process that stopped in between would have left the authorisation held until the
// authorisation watch's alert after 5 days. The record step therefore ends by adding, before its commit and on its own,
// the job that would retry that call, delayed 10 minutes (`queueSafetyNet`, payments.processor.ts `safetyNetJob`):
// `payment.capture_retry` under `capture-retry-cancellation-<pay_id>`, the id of the retry a failed capture queues (so
// it is that retry), or `payment.void` under `payment-void-cancellation-<pay_id>`. On the normal path it finds the
// payment captured (and the release recorded) or voided and changes nothing; after a crash it captures the kept amount
// with the same key, or voids, once. A record step that rolled back leaves a job that does nothing: the capture job
// captures only for a recorded cancellation, and the void never touches the payment of a booking that stands.
//
// Lock order (OADR-0003 point 11: checkout, booking, payment, refund; a foreign-key lock counts as a lock of the
// parent). No transaction here locks the checkout. T1 claims the booking `FOR NO KEY UPDATE SKIP LOCKED`, T2 locks it
// `FOR NO KEY UPDATE` and waits (OADR-0014 point 6: the foreign-key `FOR KEY SHARE` of another transaction's event,
// outbox or document insert never conflicts with either);
// T2's refund request locks the payment after it (RefundsRepository.create), then inserts the refund; the payment
// event of an airline card references the payment after the booking. The void's record locks the payment only. The
// capture of a kept amount locks the booking `FOR UPDATE` (its `amount_paid`), then the payment, then inserts the
// release's refund row; its failure locks the booking `FOR KEY SHARE` (events, the alert's outbox row), then the
// payment. The worker's check claims the booking `FOR NO KEY UPDATE SKIP LOCKED` (a booking another transaction holds
// is checked at its next run) before its money step.
//
// **Request** (`recordRequest`: `request_only`, a refusal, an order not found): the booking stays as it is
// (`version + 1`); the customer-visible event `booking.cancellation_requested`, the traveller's
// `booking.cancellation_requested` e-mail and a staff alert (`staff.manual_review` through StaffAlerts to
// `ops_alert_email`, else the owners, else, in the worker, Velexis ops: notifications/staff-recipients.ts; flow §3 step
// 6), but none for a staff member's own request (`requestAlertsStaff`, lead decision (2d) of 2026-10-31). The staff
// finish it with the airline, a resync and a refund from the payment; for a booking a Velexis source supplies the alert
// of a `request_only` request sends them to Velexis support instead (`requestAlertReasonOf`, OAD-026, interim until
// OBE-198 and OAD-028); while it waits, every further cancellation, the customer's and the staff's, is refused with
// `pending` (lead decision (2c) of 2026-10-31). `refundStatus: manual_review` (paid) or `not_applicable`.
//
// **The worker's check** (`booking.cancellation_check {tenantId, bookingId}` on `ota-bookings`, CancellationChecks,
// handed over by the queue's consumer reconcile.processor.ts): the claim (`FOR NO KEY UPDATE SKIP LOCKED`, a booking
// still live with an undecided flag), Flight Order Management GET with no transaction open, then under the lock again:
// an order Amadeus no longer has (`404`) or whose every segment is `CANCELLED` was cancelled by the DELETE: the record
// step and the money step as after a `204`; an order still active was not: the staff event
// `booking.cancellation_not_applied` (the customer may try again); a read that fails leaves it undecided and the job
// comes back a minute later, until the deadline (15 minutes after the DELETE), when the staff event
// `booking.cancellation_manual_review` and a staff alert hand it to the staff. A booking someone else cancelled
// meanwhile ends the check (the staff alert of that path covers the money). A lost enqueue of the first check is swept
// by `bookings.reconcile_scan` (reconcile.processor.ts, FIX-W28-CANCEL), under the flag's own job id, and a chain that
// lost a later check (a flag still undecided 5 minutes after its deadline) gets its last check (run
// CANCELLATION_CHECK_MAX_RUNS) from the same scan.
//
// **A staff cancellation** (`cancelByStaff`, console.bookings.cancel, OBE-063; the document's consoleCancelBooking,
// flow console-operations.md §2 "Cancel", change-and-cancel.md §3 step 6): the same claim, DELETE, record step, money
// step, unknown outcome and worker's check, with what the staff decide instead of the quote. Its step is the mode of
// the quote's rule (cancellation-mode.ts `supplierModeOf` over the stored tickets, refreshed first, in
// `storefront_settings.time_zone`; the `cancellationMode` console.bookings.get shows): `release` and `void` send the
// DELETE; `request_only` (a ticket issued before today, or at an unknown time) sends none and records, in the claim's
// transaction, a request to the airline as a customer's `request_only` does (`recordRequest`: `version + 1`,
// `booking.cancellation_requested` with `cancelledBy: staff`, the traveller's e-mail unless `notifyCustomer: false`,
// no staff alert since lead decision (2d) of 2026-10-31: the staff asked for it), with the console's staff action
// (`audit`, cause `request_only`); no money moves (the estimate's refund is 0, as a customer's request: the staff
// refund from the payment once the airline cancelled), and the console answers the booking with
// STAFF_REQUEST_ONLY_WARNING (lead decision (2c) of 2026-10-30, third batch, FIX-W36-OTA; before, the DELETE was sent
// in every mode, as `void` when a ticket held a seat). Such a request takes `refund.mode` `none` or no `refund` only:
// `full` and `amount` answer `422 UNPROCESSABLE` (`details.reason = "refund_not_available"`,
// `staffRequestRefundRefusalOf`) when the claim's check, after the refresh, finds `request_only`, and nothing is
// written or sent (lead decision (2b) of 2026-10-31, FIX-W37-OTA). No self-service window and no quote: the checks are
// the booking of the environment, `409 BOOKING_ALREADY_CANCELLED`, `412`, an Amadeus order (`409
// BOOKING_NOT_MODIFIABLE`), no undecided cancellation, no other cancellation's fresh claim and no request waiting for
// the staff (`details.reason = "pending"`, the claim since FIX-W32-OTA, the request since lead decision (2c) of
// 2026-10-31, FIX-W37-OTA: the customer's refusal, so neither the customer's request nor a staff member's own is
// followed by a second one; until then the staff finished such a request here),
// no fresh ticketing claim of a staff issuance or of the ticketing job
// (`details.reason = "ticketing_in_progress"`: its capture would race the money step; `ticketingInProgress`, which
// bookings.cancel answers too since FIX-W30-OTA) and no segment departed (`details.reason = "flown"`, after the GET
// that refreshes the order and its ticket states through the customer refresh, without its throttle; the departure
// rule of `cancelDepartureReasonOf` without the self-service window, which the console's canCancel shows).
// `refund.mode` gives the amount that goes back of a `release` or `void` (`staffRefundOf`, the estimate's
// `estimatedRefund`, so the money step and the worker's check read it as they read a customer's): `none` (and no
// `refund` for a captured payment) nothing, `full` what can still be refunded, `amount` that amount (`422
// UNPROCESSABLE` above it, `amount_exceeds_captured` or `amount_exceeds_authorized`). An authorisation follows lead
// decision (1) of 2026-10-23, second batch, as a customer's cancellation: the amount that does not go back is captured,
// the rest released, and only an authorisation of which nothing is kept is voided; a request without `refund` voids it
// whole, as the document says of an uncaptured authorisation (staff keep nothing of it unless they say so). An airline
// card is never refunded through Stripe (`422 UNPROCESSABLE`, `details.reason = "refund_via_airline"`, for `full` and
// `amount`): the airline's void expectation is recorded. The record step writes `cancelled_by = staff` and
// `cancel_reason` `<reasonCode>: <reason>`; the customer-visible `booking.cancelled` event names the reason code and
// never the staff member's text; refunds take the document's mapping of the reason code (`consoleRefundReasonOf`),
// `reason_note` the staff member's text and `requested_by` the staff member; `notifyCustomer: false` sends no
// `booking.cancelled` e-mail. The caller (the console) writes its `booking.cancel` staff action in the record step's
// transaction (`audit`). An Amadeus refusal answers `422 SUPPLIER_REJECTED` (no request for the staff: they are the
// staff); an order Amadeus no longer has (`404`, the staff cancelled it at the airline or it was purged) is recorded as
// cancelled, with the money step, since the staff asked for it. A DELETE without an answer is flagged and checked by
// the worker as a customer's (OADR-0003 point 7): the flag holds the staff's part of the ask (`staffCancellationOf`),
// and the console's same-key replays are answered from the booking (`decideReplay` with `staff`).
//
// Through the ingestion engine (2026-11-30, OBE-136; multi-supplier plan §4.1 and §4.2, plan key E3-13; ADR-0030 items
// 1 and 4; OADR-0019 items 2, 8 and 9). The cancellation reaches the booking's supplier through the engine, by the
// booking's `supplier`, and this file imports nothing from src/supply/adapters/:
//   - The DELETE of `cancel` and `cancelByStaff` above is the engine's Cancel or release (`cancelOrRelease` here,
//     `SupplyEngine.cancelOrRelease`), with the booking's order reference and offices; for Amadeus the adapter sends
//     Flight Order Management DELETE as before. Its six outcomes are the kinds of before (`deleteFailureOf` moved,
//     unchanged, into the Amadeus adapter), each failure with the client's error itself, and each takes today's path:
//     `cancelled` the record step, `order_not_found` and `refused` the customer's request (the staff's: the record step,
//     and `422 SUPPLIER_REJECTED`), `version_conflict` and `not_sent` the release of the claim, `unknown` the flag. What
//     the engine throws (a row without a known source, a defect of the adapter) releases the claim and goes on, as a
//     DELETE that raised a defect did before (`not_sent`). The engine's hooks only observe.
//   - The worker's check reads the order with the engine's Read order (OBE-134): `order` decides by its `cancelled`,
//     the supplier's reading of every segment cancelled (for Amadeus the rule of `orderCancelled`, which stays here
//     with its test and is no longer called), `not_found` is a cancelled order, `unavailable`, or what the engine throws,
//     leaves the flag undecided. For Amadeus the adapter's order reader reads the order first: an answer it cannot read
//     as an order is `unavailable` (`502 SUPPLIER_ERROR`), where `orderCancelled` read the answer's segments before.
//   - The mode weighs the capability "Cancel, void, refund, change" of the booking's source (`servicingOf`, through the
//     engine's `capabilitiesOf`; cancellation-mode.ts `servicedModeOf`): the quote's mode and the staff cancellation's
//     step keep today's rule by API; by request or missing, a `release` or a `void` is `request_only`, recorded as a
//     request and nothing is sent. A supplier without an adapter has no declaration, a missing capability.
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it:
// a throw of the engine handled as a DELETE that raised a defect (the claim released, the error answered), `null` for a
// supplier without an adapter, the names `cancelOrRelease`, `servicingOf`, `unreadable` and NO_DEADLINE, and
// `orderCancelled` kept with its test though no longer called. 2026-12-01: accepted with the owner's go for wave 78.
//
// 2026-12-03 (OBE-150; ADR-0030 item 18): the refresh's warnings in the quote are the supplier's. For a booking of a
// source Velexis supplies, as OBE-148's helper tells it after the quote's transaction (`finishDraft`,
// shopping/velexis-supply.ts), the quote and its cache leave them out; ours (the order not found, the request only)
// stay for every source, and nothing is looked up when the supplier gave no warning. Proposed (lead), made after the
// owner's go for wave 80 and named in the wave's report, where the owner may change it: bookings.quoteCancellation
// leaves out the same refresh's warnings that bookings.get leaves out.
// 2026-12-03: accepted with the owner's go for wave 81.
// 2026-12-08 (OBE-217; ADR-0030 Annex A rule 3.5, accepted with the owner's go for wave 82): for such a source the
// quote's `conditions` name each offer by its position in the order (bookings.mapper.ts `toBookingFareRules` with the
// booking's segments), never by the supplier's offer reference, so the source is also looked up when the quote shows
// conditions. The booking of a cancellation's answer is bookings.get's (`answer`), which numbers them alike.
//
// Log lines carry ids, modes and codes, never an amount with a person's data, an address or an Amadeus body.
import { InjectQueue } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { components } from "@velexis/api-types";
import { sql } from "@velexis/db";
import { AppError, isAppError, toErrorEnvelope, type OtaErrorCode } from "@velexis/errors";
import { UnrecoverableError, type Job, type Queue } from "bullmq";
import type { Redis } from "ioredis";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { ifMatchSatisfied } from "../checkout/checkout.mapper";
import { BookingAccessContext } from "../common/auth/booking-access.guard";
import { Clock } from "../common/clock";
import {
  IdempotencyHooksFor,
  type IdempotencyHooks,
  type IdempotencyRecord,
  type IdempotencyResource,
  type IdempotencyResponse,
} from "../common/http/idempotency.service";
import { RequestContext } from "../common/http/request-context";
import { IdGenerator } from "../common/ids";
import { OTA_QUEUE } from "../common/queues/queue-names";
import { CANCELLATION_QUOTE_TTL_SECONDS, redisKeys, type RedisKey } from "../common/redis/redis.keys";
import { REDIS_CLIENT } from "../common/redis/redis.module";
import type { SharedConfig } from "../config";
import { jobTenant } from "../jobs/fan-out";
import { InvalidNotificationError, OutboxService } from "../notifications/outbox.service";
import { storefrontUrl } from "../notifications/renderer";
import { AIRLINE_PROVIDER } from "../payments/airline-card/airline-card.gateway";
import {
  PAYMENT_GATEWAY,
  recordedPaymentAccount,
  type GatewayContext,
  type GatewayPayment,
  type GatewayState,
  type PaymentGateway,
} from "../payments/payment-gateway";
import { providerStateUpdate } from "../payments/payment-state";
import { keptCardFeeOf } from "../payments/card-fees";
import {
  addSafetyNet,
  cancellationCaptureRetryJob,
  PAYMENT_JOB,
  paymentJob,
  safetyNetJob,
} from "../payments/payments.processor";
import { PaymentsRepository, type PaymentRow } from "../payments/payments.repository";
import {
  cancellationRequesterOf,
  REFUNDABLE_PAYMENT_STATUSES,
  refundableAmount,
  RefundsRepository,
  type RefundReason,
  type RefundRequester,
} from "../payments/refunds.repository";
import { priceOffer } from "../pricing/pricing-engine";
import {
  Money,
  PricingInputError,
  TRIP_TYPES,
  type MoneyValue,
  type PricingInput,
  type TripType,
} from "../pricing/pricing.types";
import { RulesRepository } from "../pricing/rules.repository";
import { finishDraft, type SupplyDraft } from "../shopping/velexis-supply";
import { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformTenant, TenantStatus } from "../tenancy/platform-read.types";
import { SupplyEngine, UnknownSourceError } from "../supply/engine";
import type {
  CancelOrReleaseCallResult,
  CancelOrReleaseContext,
  CancelOrReleaseQuery,
  ReadOrderCallResult,
  ReadOrderContext,
  ServicingCapability,
} from "../supply/interface";
import { TenantContext, type ContextActor, type RequestTenant } from "../tenancy/tenant-context";
import { afterCommit, TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import { CAPTURE_RETRY_DELAY_MS, pendingBookingOf, replayedTimeout } from "./booking-orchestrator.service";
import {
  bookingEtagOf,
  snapshotOffersOf,
  storedFareRulesOf,
  toBookingFareRules,
  type BookingFareRule,
} from "./bookings.mapper";
import { cancelDepartureReasonOf, STAFF_CANCEL_CUTOFF_MS } from "./allowed-actions";
import { BookingsRepository, type BookingChildren, type BookingRow } from "./bookings.repository";
import {
  cancellationModeOf,
  expectedRefundMatches,
  keptFeesOf,
  refundEstimateOf,
  refundLinesOf,
  SETTLED_TICKET_STATUSES,
  supplierModeOf,
  type CancellationMode,
  type EstimatePayment,
  type LineTraveler,
  type NotAllowedReason,
  type RefundEstimate,
  type SupplierMode,
  type SupplierModeInput,
} from "./cancellation-mode";
import {
  CANCELLATION_EVENTS,
  cancellationClaimPendingOf,
  cancellationEventsOf,
  cancellationPendingOf,
  cancellationStateOf,
  cancelledEventOf,
  flagOf,
  undecidedFlags,
  type CancellationEventRow,
  type CancellationFlag,
  type CancellationState,
  type UndecidedFlagRow,
} from "./cancellation-state";
import { CustomerBookingsService, ORDER_NOT_FOUND_WARNING } from "./customer-bookings.service";
import { eventActorOf, OrderRecorder, type Booking, type Warning } from "./order-recorder";
import { StaffAlerts } from "./staff-alerts";
import { jobRequestId } from "./ticketing.processor";
import { ticketingClaimFresh } from "./ticketing.service";
import { supplierOrderColumnsOf, supplierOrderRefOf } from "./supplier-order";
import { mainLocatorIn, velexisSourceById, velexisSourceOf } from "./record-locators";

// The cancellation's events and state moved to cancellation-state.ts (FIX-W28-CANCEL: bookings.get reads them too); they
// are still read from here.
export {
  CANCELLATION_EVENTS,
  cancellationStateOf,
  flagOf,
  type CancellationEventRow,
  type CancellationFlag,
  type CancellationState,
};

type Schemas = components["schemas"];
export type CancellationQuote = Schemas["CancellationQuote"];
export type CancellationRequest = Schemas["CancellationRequest"];
export type Cancellation = Schemas["Cancellation"];
export type CancellationResult = Schemas["CancellationResult"];
type MoneyAmount = Schemas["Money"];
type CancellationReasonCode = Schemas["CancellationReason"];
type RefundStatus = Cancellation["refundStatus"];
type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

// ---- Names ----------------------------------------------------------------------------------------------------------

/** `supplier_requests.operation` of the quote's read, the cancellation's DELETE, and the worker's check. */
export const QUOTE_OPERATION = "bookings.quoteCancellation";
export const CANCEL_OPERATION = "bookings.cancel";
export const CANCELLATION_CHECK_OPERATION = "booking.cancellationCheck";

/** The job of the worker's check after a DELETE without an answer (`ota-bookings`). */
export const CANCELLATION_CHECK_JOB = "booking.cancellation_check";

/** `Cache-Control` of both operations (the document: `no-store`). */
export const CANCELLATION_CACHE_CONTROL = "no-store";

/** `details.feature` of `403 FEATURE_DISABLED` when the storefront has self-service cancellation off. */
export const SELF_SERVICE_CANCELLATION_FEATURE = "selfServiceCancellation";

/** The `payment_events.type` of an airline-card booking's cancellation (flow §3 step 5). */
export const AIRLINE_VOID_EXPECTED_EVENT = "airline.void_expected";

/** How long after a DELETE without an answer the worker looks for its outcome (OADR-0003 point 7: 15 minutes). */
export const CANCELLATION_CHECK_WINDOW_MS = 15 * 60_000;
/** The first check comes 30 s after the DELETE, the next ones a minute apart. */
export const CANCELLATION_CHECK_FIRST_DELAY_MS = 30_000;
export const CANCELLATION_CHECK_INTERVAL_MS = 60_000;

/** The refunds reason of each customer reason code (CancellationReason's description). */
export function refundReasonOf(reasonCode: string): RefundReason {
  if (reasonCode === "schedule_change") {
    return "schedule_change";
  }
  return reasonCode === "duplicate_booking" ? "duplicate" : "customer_request";
}

/**
 * The refunds reason of each console reason code (ConsoleBookingCancelRequest.reasonCode's description, the
 * `refunds.reason` CHECK): `no_payment`, `ticketing_deadline` and `airline_request` become `booking_cancelled`, the
 * others keep their value.
 */
export function consoleRefundReasonOf(reasonCode: string): RefundReason {
  switch (reasonCode) {
    case "customer_request":
    case "duplicate":
    case "fraud":
    case "schedule_change":
    case "other":
      return reasonCode;
    default:
      return "booking_cancelled";
  }
}

/** `supplier_requests.operation` of a staff cancellation's calls (the refresh and the DELETE). */
export const STAFF_CANCEL_OPERATION = "console.bookings.cancel";

/** The codes of the client's errors bookings.cancel passes on; any other becomes `502 SUPPLIER_ERROR`. */
const DOCUMENTED_SUPPLIER_CODES: ReadonlySet<string> = new Set<OtaErrorCode>([
  "VERSION_CONFLICT",
  "SUPPLIER_NOT_CONFIGURED",
  "RATE_LIMITED",
  "SUPPLIER_ERROR",
  "SERVICE_UNAVAILABLE",
  "SUPPLIER_UNAVAILABLE",
]);

/** A BCP 47 tag the outbox accepts as a locale (outbox.service.ts). */
const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

/** Redis connection states in which the cache is skipped. */
const REDIS_DOWN: ReadonlySet<string> = new Set(["reconnecting", "close", "end"]);

/** A tenant id and a booking id (the OTA document's `bkg_…` pattern, as documents.processor.ts reads its jobs). */
const TENANT_ID = /^ten_[0-9A-Za-z]{1,60}$/;
const BOOKING_ID = /^bkg_[0-9A-Za-z]{16,40}$/;

/** The statuses of a booking that can still be cancelled. */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["confirmed", "ticketed", "partially_ticketed"]);

// ---- Pure helpers ---------------------------------------------------------------------------------------------------

/** `amount` in `currency` with the currency's minor units. */
function money(amount: string, currency: string, minorUnits: number): MoneyAmount {
  return { amount: new Money(amount).toFixed(minorUnits), currency };
}

/** The storefront switches a cancellation reads (`storefront_settings.features`). */
export function selfServiceCancellationOf(features: unknown): boolean {
  // Off unless the OTA turns it on: a cancellation moves money (customer-bookings.service.ts featuresOf).
  return isRecord(features) && features["selfServiceCancellation"] === true;
}

/** The payment the money step acts on, and what the estimate sees of it (see the file header). */
export interface MoneyPayment {
  readonly row: PaymentRow;
  readonly estimate: EstimatePayment;
}

/**
 * The payment of a booking the money step acts on: a Stripe payment `captured` or `partially_refunded` with something
 * left to refund (`inFlight`: its refunds `pending` or `processing`), else a Stripe payment `authorized`, else an
 * airline-card payment the airline charged; `undefined` when none.
 */
export function moneyOf(
  payments: readonly PaymentRow[],
  inFlight: ReadonlyMap<string, string>,
): MoneyPayment | undefined {
  for (const row of payments) {
    if (row.provider === "stripe" && REFUNDABLE_PAYMENT_STATUSES.includes(row.status)) {
      const refundable = refundableAmount(row, inFlight.get(row.id) ?? "0");
      if (new Money(refundable).greaterThan(0)) {
        return { row, estimate: { kind: "stripe_captured", captured: row.amountCaptured, refundable } };
      }
    }
  }
  const authorised = payments.find((row) => row.provider === "stripe" && row.status === "authorized");
  if (authorised !== undefined) {
    return {
      row: authorised,
      estimate: { kind: "stripe_authorized", authorized: authorised.amountAuthorized },
    };
  }
  const airline = payments.find(
    (row) => row.provider === AIRLINE_PROVIDER && (row.status === "captured" || row.status === "authorized"),
  );
  return airline === undefined
    ? undefined
    : { row: airline, estimate: { kind: "airline", charged: airline.amountCaptured } };
}

/**
 * The facts of the booking for the markup and fee engine (OADR-0005 point 2), from its own rows, so a booking whose
 * priced offer is gone is priced the same way: the net amount, the route and its countries, the carriers and cabins of
 * its segments, its travellers by type, the trip type and the channel.
 */
export function pricingInputOfBooking(input: {
  readonly booking: BookingRow;
  readonly children: BookingChildren;
  readonly countryOf: (code: string) => string | null;
  readonly minorUnits: number;
  readonly at: Date;
}): PricingInput {
  const { booking, children } = input;
  const segments = children.segments;
  const origin = booking.originIata ?? segments[0]?.departureIata ?? "";
  const destination = booking.destinationIata ?? segments.at(-1)?.arrivalIata ?? "";
  const travelers: Record<string, number> = {};
  for (const traveler of children.travelers) {
    travelers[traveler.travelerType] = (travelers[traveler.travelerType] ?? 0) + 1;
  }
  const distinct = (values: readonly (string | null)[]): string[] =>
    [...new Set(values.filter((value): value is string => value !== null && value !== ""))].sort();
  return {
    at: input.at,
    currency: booking.currency,
    minorUnits: input.minorUnits,
    netTotal: new Money(booking.netAmount).toFixed(input.minorUnits),
    origin,
    destination,
    originCountry: input.countryOf(origin),
    destinationCountry: input.countryOf(destination),
    validatingCarriers: distinct([booking.validatingCarrier]),
    marketingCarriers: distinct(segments.map((segment) => segment.carrierCode)),
    cabins: distinct(segments.map((segment) => segment.cabin)),
    travelers: Object.keys(travelers).length === 0 ? { ADULT: 1 } : travelers,
    segmentCount: Math.max(1, segments.length),
    tripType: (TRIP_TYPES as readonly string[]).includes(booking.tripType ?? "")
      ? (booking.tripType as TripType)
      : "one_way",
    source: booking.originSystemCode ?? "GDS",
    channel: booking.channel === "console" ? "console" : "storefront",
  };
}

/** Each traveller's total over the snapshot's offers (`travelerPricings[].price.total`), the weights of the lines. */
function travelerTotalsOf(snapshot: unknown): Map<string, string> {
  const totals = new Map<string, MoneyValue>();
  for (const offer of isRecord(snapshot) ? records(snapshot["flightOffers"]) : []) {
    for (const pricing of records(offer["travelerPricings"])) {
      const id = text(pricing["travelerId"]);
      const price = isRecord(pricing["price"]) ? text(pricing["price"]["total"]) : undefined;
      if (id !== undefined && price !== undefined && /^\d+(?:\.\d+)?$/.test(price)) {
        totals.set(id, (totals.get(id) ?? new Money(0)).plus(price));
      }
    }
  }
  return new Map([...totals].map(([id, total]) => [id, total.toString()]));
}

/** The travellers of the booking as its refund lines show them (lines of a ticketed booking name the ticket). */
function lineTravelersOf(children: BookingChildren, snapshot: unknown): LineTraveler[] {
  const totals = travelerTotalsOf(snapshot);
  return children.travelers.map((traveler) => ({
    travelerId: traveler.amadeusTravelerId,
    travelerName: `${traveler.firstName} ${traveler.lastName}`,
    ticketNumber:
      children.tickets.find(
        (ticket) =>
          ticket.amadeusTravelerId === traveler.amadeusTravelerId &&
          ticket.documentType === "ETICKET" &&
          !SETTLED_TICKET_STATUSES.has(ticket.status),
      )?.documentNumber ?? null,
    weight: totals.get(traveler.amadeusTravelerId) ?? "0",
  }));
}

/** The answer's refund status of a cancellation that was handed to the staff. */
const requestRefundStatus = (estimate: RefundEstimate): RefundStatus =>
  new Money(estimate.amountPaid).greaterThan(0) ? "manual_review" : "not_applicable";

/** `409 BOOKING_NOT_MODIFIABLE` for a booking that cannot be cancelled, with its reason. */
function notCancellable(reason: NotAllowedReason): AppError {
  if (reason === "cancelled") {
    return new AppError("BOOKING_ALREADY_CANCELLED");
  }
  if (reason === "disabled_by_ota") {
    return new AppError("FEATURE_DISABLED", {
      message: "This booking cannot be cancelled online: please contact the travel agency.",
      details: { feature: SELF_SERVICE_CANCELLATION_FEATURE },
    });
  }
  return new AppError("BOOKING_NOT_MODIFIABLE", {
    message:
      reason === "flown"
        ? "This trip has started: the booking can no longer be cancelled online."
        : reason === "too_close_to_departure"
          ? "The flight leaves too soon to cancel online: please contact the travel agency."
          : "The booking cannot be cancelled online right now.",
    details: { reason, action: "canCancel" },
  });
}

/** The cause of the `503` of a booking another claim or writer holds (`bookingBusy`). */
export class BookingBusyError extends Error {
  override readonly name = "BookingBusyError";
}

/** The `Retry-After` of that `503`: the claims' and writers' transactions hold a booking for a moment only. */
export const BOOKING_BUSY_RETRY_AFTER_SECONDS = 1;

/**
 * The claim found the booking held by another claim or writer (`FOR NO KEY UPDATE SKIP LOCKED`, OADR-0014 point 6): a
 * transient `503` with `Retry-After` (lead decision (8) of 2026-10-23, second batch), which the idempotency layer does
 * not keep, so the same key can be sent again a moment later.
 */
export const bookingBusy = (): AppError =>
  new AppError("SERVICE_UNAVAILABLE", {
    message: "The booking is being updated. Please try again in a moment.",
    cause: new BookingBusyError("another claim or writer holds the booking"),
  });

/** The seconds of `Retry-After` of a bookings.cancel error, or `undefined` when it has none (the controller's). */
export function retryAfterOf(error: unknown): number | undefined {
  return isAppError(error) && error.cause instanceof BookingBusyError
    ? BOOKING_BUSY_RETRY_AFTER_SECONDS
    : undefined;
}

/** The cancellation of a booking is undecided, or waits for the staff: no second one until it is settled. */
const cancellationPending = (): AppError =>
  new AppError("BOOKING_NOT_MODIFIABLE", {
    message: "A cancellation of this booking is already being processed.",
    details: { reason: "pending", action: "canCancel" },
  });

/**
 * The tickets of the booking are being issued: the ticketing job or a staff issuance holds a fresh claim (OADR-0014
 * point 6). The refusal of console.bookings.cancel since OBE-063's review, and of bookings.cancel since FIX-W30-OTA:
 * a DELETE and its money step would race the issuance's capture and Flight Order Issue.
 */
export const ticketingInProgress = (): AppError =>
  new AppError("BOOKING_NOT_MODIFIABLE", {
    message: "The tickets of this booking are being issued right now: reload it in a moment.",
    details: { reason: "ticketing_in_progress" },
  });

// How a Flight Order Management DELETE ended (`DeleteOutcome`, `deleteFailureOf`) moved, unchanged, into the Amadeus
// adapter with its test (src/supply/adapters/amadeus/order-failures.ts; OBE-136, its step 2): the adapter's Cancel or
// release call answers its six kinds as the outcomes of the interface (`CancelOrReleaseCallResult`), each failure with
// the client's error itself, which this file reads as it read the kinds (see the file header).

/** A signal nothing aborts: the engine gives Cancel or release and Read order no deadline of their own (OBE-136). */
const NO_DEADLINE: AbortSignal = new AbortController().signal;

/**
 * The answer of a DELETE the airline refused for a staff cancellation (console.bookings.cancel, OBE-063): `422
 * SUPPLIER_REJECTED` with the supplier issue (the console shows it), whatever code the refusal was mapped to.
 */
export function staffRefusalOf(error: unknown): AppError {
  if (isAppError(error) && error.code === "SUPPLIER_REJECTED") {
    return error;
  }
  return new AppError("SUPPLIER_REJECTED", {
    message: "The airline refused the cancellation: handle it with the airline.",
    ...(isAppError(error) && error.supplier !== undefined ? { supplier: error.supplier } : {}),
    cause: error,
  });
}

/**
 * The answer of an error that changed nothing at Amadeus, in the operation's codes: a timeout (of the token request,
 * or of the quote's read) is `503 SUPPLIER_UNAVAILABLE` (a `504` would tell the client a cancellation may have
 * happened), an office the connection may not use `424 SUPPLIER_NOT_CONFIGURED`, the documented codes as they are,
 * any other `502 SUPPLIER_ERROR`.
 */
export function unsentAnswer(error: unknown): unknown {
  if (!isAppError(error)) {
    return error;
  }
  if (error.code === "SUPPLIER_TIMEOUT") {
    return new AppError("SUPPLIER_UNAVAILABLE", { cause: error });
  }
  if (error.code === "OFFICE_NOT_ALLOWED") {
    return new AppError("SUPPLIER_NOT_CONFIGURED", { cause: error });
  }
  if (DOCUMENTED_SUPPLIER_CODES.has(error.code)) {
    return error;
  }
  return new AppError("SUPPLIER_ERROR", {
    ...(error.supplier === undefined ? {} : { supplier: error.supplier }),
    cause: error,
  });
}

/** `504 SUPPLIER_TIMEOUT` of a DELETE without an answer, linked to its booking for the replays. */
function cancellationTimeout(bookingId: string, cause: unknown): AppError {
  return new AppError("SUPPLIER_TIMEOUT", {
    message:
      "The airline did not confirm in time. We are checking the booking; do not repeat the request with a new key.",
    details: { bookingId, replayed: false },
    cause,
  });
}

/** The final error of a cancellation whose DELETE the worker found was not applied. */
export function cancellationNotApplied(bookingId: string): AppError {
  return new AppError("SUPPLIER_ERROR", {
    message: "The airline did not cancel the booking. Nothing was changed or refunded; you can try again.",
    details: { bookingId, cancellation: "not_applied" },
  });
}

// ---- The quote cache ------------------------------------------------------------------------------------------------

/** A cached quote: the answer, and the booking version it was made for. */
export interface CachedQuote {
  readonly v: 1;
  readonly version: number;
  readonly quote: CancellationQuote;
}

function decodeCachedQuote(raw: string, bookingId: string): CachedQuote | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) &&
      value["v"] === 1 &&
      Number.isInteger(value["version"]) &&
      isRecord(value["quote"]) &&
      value["quote"]["bookingId"] === bookingId
      ? (value as unknown as CachedQuote)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a cached quote still answers for the booking at `version` and `now`. A `not_allowed` quote never does: what
 * made it so (a cancellation undecided when it was made, decided since by the worker) can change without the booking's
 * `version`, so bookings.cancel computes it again.
 */
export function quoteValid(cached: CachedQuote, version: number, now: Date): boolean {
  const { quote } = cached;
  return (
    cached.version === version &&
    quote.mode !== "not_allowed" &&
    Date.parse(quote.expiresAt) > now.getTime() &&
    (quote.voidDeadlineAt === null ||
      quote.voidDeadlineAt === undefined ||
      Date.parse(quote.voidDeadlineAt) > now.getTime())
  );
}

// ---- The repository -------------------------------------------------------------------------------------------------

/**
 * The `cancellation_claimed_at` change of an outcome step (FIX-W32-OTA, lead decision (1b) of 2026-10-28): it clears the
 * marker of its own claim (`claimedAt`, the value its T1 wrote) and leaves any other claim's, as `releaseClaim` does;
 * without a claim of its own (`null`) it changes nothing.
 */
function ownClaimCleared(claimedAt: Date | null) {
  return claimedAt === null
    ? {}
    : {
        cancellation_claimed_at: sql<Date | null>`case when cancellation_claimed_at = ${claimedAt} then null
          else cancellation_claimed_at end`,
      };
}

/**
 * The storefront settings a cancellation reads. No alert address: StaffRecipients chooses the recipients of a staff
 * alert (notifications/staff-recipients.ts, OADR-0013).
 */
export interface CancellationSettingsRow {
  readonly features: unknown;
  readonly timeZone: string;
  readonly defaultLocale: string;
}

/**
 * What a cancellation reads and writes besides BookingsRepository and PaymentsRepository. Like every tenant repository
 * it takes the `tenantTx` transaction first and never names a tenant schema.
 */
@Injectable()
export class CancellationRepository {
  /**
   * Locks the booking `FOR NO KEY UPDATE` (waiting, or `SKIP LOCKED` for a claim); answers whether it holds it. The
   * caller reads the row in a statement after the lock, so it sees what a transaction it waited for committed.
   */
  async lock(trx: TenantTransaction, bookingId: string, skipLocked = false): Promise<boolean> {
    const query = trx.selectFrom("bookings").select("id").where("id", "=", bookingId).forNoKeyUpdate();
    const row = await (skipLocked ? query.skipLocked() : query).executeTakeFirst();
    return row !== undefined;
  }

  async settings(trx: TenantTransaction): Promise<CancellationSettingsRow | undefined> {
    return await trx
      .selectFrom("storefront_settings")
      .select(["features", "time_zone as timeZone", "default_locale as defaultLocale"])
      .executeTakeFirst();
  }

  /** The stored answer of a priced offer (`priced_offers.response`), `undefined` once it is purged. */
  async pricedOfferResponse(trx: TenantTransaction, pricedOfferId: string): Promise<unknown> {
    const row = await trx
      .selectFrom("priced_offers")
      .select("response")
      .where("id", "=", pricedOfferId)
      .executeTakeFirst();
    return row?.response ?? undefined;
  }

  /**
   * The booking's ticketing claim (`ticketing_status` and its fencing token `ticketing_last_attempt_at`, OBE-044), or
   * `undefined` for no such booking.
   */
  async ticketingClaim(
    trx: TenantTransaction,
    bookingId: string,
  ): Promise<{ readonly ticketingStatus: string; readonly ticketingLastAttemptAt: Date | null } | undefined> {
    return await trx
      .selectFrom("bookings")
      .select(["ticketing_status as ticketingStatus", "ticketing_last_attempt_at as ticketingLastAttemptAt"])
      .where("id", "=", bookingId)
      .executeTakeFirst();
  }

  /** The events of a cancellation's state (CANCELLATION_EVENTS but `cancelled`), newest first, at most 50. */
  async cancellationEvents(trx: TenantTransaction, bookingId: string): Promise<CancellationEventRow[]> {
    return await cancellationEventsOf(trx, bookingId);
  }

  /** The newest `booking.cancelled` event of the booking, or `undefined`. */
  async cancelledEvent(trx: TenantTransaction, bookingId: string): Promise<CancellationEventRow | undefined> {
    return await cancelledEventOf(trx, bookingId);
  }

  /** The live bookings whose cancellation flag is undecided (cancellation-state.ts `undecidedFlags`). */
  async undecidedFlags(
    trx: TenantTransaction,
    window: Parameters<typeof undecidedFlags>[1],
  ): Promise<UndecidedFlagRow[]> {
    return await undecidedFlags(trx, window);
  }

  /**
   * The cancellation recorded on the booking, `version + 1` (see the file header): `cancelled_by` the customer or the
   * staff, `cancel_reason` the customer's reason code or the staff's `<reasonCode>: <reason>`.
   */
  async markCancelled(
    trx: TenantTransaction,
    bookingId: string,
    values: {
      readonly cancelledBy: "customer" | "staff";
      readonly cancelReason: string;
      readonly now: Date;
      /** The claim whose outcome this is (`ownClaimCleared`); `null` for the worker's check, whose flag ended it. */
      readonly claimedAt: Date | null;
    },
  ): Promise<void> {
    await trx
      .updateTable("bookings")
      .set({
        status: "cancelled",
        cancelled_at: values.now,
        cancelled_by: values.cancelledBy,
        cancel_reason: values.cancelReason,
        ticketing_status: sql<string>`case when ticketing_status in ('pending', 'in_progress', 'failed',
          'manual_review') then 'not_applicable' else ticketing_status end`,
        ticketing_next_attempt_at: null,
        // The outcome of the cancellation's claim (FIX-W31-OTA): recorded; its own marker only (FIX-W32-OTA).
        ...ownClaimCleared(values.claimedAt),
        updated_at: values.now,
        version: sql`version + 1`,
      })
      .where("id", "=", bookingId)
      .execute();
  }

  /** Every segment `CANCELLED`, every ticket that held a seat `VOID`, every booked service `cancelled`. */
  async cancelChildren(trx: TenantTransaction, bookingId: string, now: Date): Promise<number> {
    await trx
      .updateTable("booking_segments")
      .set({ status: "CANCELLED", updated_at: now })
      .where("booking_id", "=", bookingId)
      .where("status", "<>", "CANCELLED")
      .execute();
    const voided = await trx
      .updateTable("booking_tickets")
      .set({ status: "VOID", updated_at: now })
      .where("booking_id", "=", bookingId)
      .where("status", "not in", [...SETTLED_TICKET_STATUSES])
      .executeTakeFirst();
    await trx
      .updateTable("booking_ancillaries")
      .set({ status: "cancelled", updated_at: now })
      .where("booking_id", "=", bookingId)
      .where("status", "in", ["requested", "confirmed", "issued"])
      .execute();
    return Number(voided.numUpdatedRows);
  }

  /**
   * The claim of a cancellation (T1, see the file header): `version + 1`, its marker, and `cancellation_claimed_at =
   * now`, which holds the ticketing claims back until the outcome is recorded (FIX-W31-OTA, cancellation-state.ts
   * `cancellationHoldOf`). The caller locked the booking `FOR NO KEY UPDATE`; the key columns stay as they are.
   */
  async claim(trx: TenantTransaction, bookingId: string, now: Date): Promise<void> {
    await trx
      .updateTable("bookings")
      .set({ updated_at: now, version: sql`version + 1`, cancellation_claimed_at: now })
      .where("id", "=", bookingId)
      .execute();
  }

  /**
   * `version + 1` (the record of a request, an outcome: the cancellation's claim ends with it). `claimedAt` is the claim
   * whose outcome this is (its own marker only, FIX-W32-OTA: `ownClaimCleared`); `null` for a request recorded by the
   * claim's own transaction (`request_only`), which wrote no marker.
   */
  async bumpVersion(
    trx: TenantTransaction,
    bookingId: string,
    now: Date,
    claimedAt: Date | null,
  ): Promise<void> {
    await trx
      .updateTable("bookings")
      .set({ updated_at: now, version: sql`version + 1`, ...ownClaimCleared(claimedAt) })
      .where("id", "=", bookingId)
      .execute();
  }

  /**
   * Ends a cancellation's claim without another change (FIX-W31-OTA): the flag of a DELETE without an answer (whose
   * `undecided` state holds the ticketing claims from then on), or a DELETE that applied nothing (Amadeus's 2552, a
   * request that never reached it, a refusal of the airline that the staff's cancellation answers). Only the claim of
   * `claimedAt` (a later claim's marker stays: FIX-W32-OTA, lead decision (1b) of 2026-10-28, every outcome step).
   * `version` and `updated_at` stay as they are.
   */
  async releaseClaim(trx: TenantTransaction, bookingId: string, claimedAt: Date): Promise<void> {
    await trx
      .updateTable("bookings")
      .set({ cancellation_claimed_at: null })
      .where("id", "=", bookingId)
      .where("cancellation_claimed_at", "=", claimedAt)
      .execute();
  }
}

// ---- The record step and the money step (both processes) ------------------------------------------------------------

/** What a cancellation was asked with: the quote's mode and estimate, and who asked. */
export interface CancellationAsk {
  readonly mode: CancellationMode;
  readonly reasonCode: string;
  readonly comment: string | null;
  readonly estimate: RefundEstimate;
  readonly currency: string;
  readonly actor: ContextActor;
  /** When the customer asked (the request's time). */
  readonly requestedAt: Date;
  /** A staff cancellation's own part (console.bookings.cancel, OBE-063); absent for a customer's. */
  readonly staff?: StaffCancellation | undefined;
}

/** `refund.mode` of console.bookings.cancel, `default` when the request has no `refund`. */
export type StaffRefundMode = "default" | "none" | "full" | "amount";

/** What a staff cancellation adds to the ask (see the file header, "A staff cancellation"). */
export interface StaffCancellation {
  /** The staff member's justification: `cancel_reason` after the code, `refunds.reason_note`. */
  readonly reason: string;
  readonly refundMode: StaffRefundMode;
  /** The traveller's `booking.cancelled` e-mail (`notifyCustomer`, default true). */
  readonly notifyCustomer: boolean;
}

/**
 * Who asked for a cancellation's refunds and releases (`refunds.requested_by`): `cancellationRequesterOf`, which the
 * payments queue's capture retry uses too (FIX-W30-OTA). A console key has no staff member: its staff action names it.
 */
function refundRequesterOf(ask: CancellationAsk): KeptCapture["requestedBy"] {
  return cancellationRequesterOf(ask.staff === undefined ? "customer" : "staff", ask.actor);
}

/** The `refunds.reason` of a cancellation's refunds and releases. */
const refundReasonOfAsk = (ask: CancellationAsk): RefundReason =>
  ask.staff === undefined ? refundReasonOf(ask.reasonCode) : consoleRefundReasonOf(ask.reasonCode);

/** `bookings.cancel_reason`: the customer's reason code, or the staff's `<reasonCode>: <reason>`. */
export const cancelReasonOf = (ask: Pick<CancellationAsk, "reasonCode" | "staff">): string =>
  ask.staff === undefined ? ask.reasonCode : `${ask.reasonCode}: ${ask.staff.reason}`;

/** A refund of console.bookings.cancel (ConsoleBookingCancelRequest.refund). */
export interface StaffRefundRequest {
  readonly mode: "none" | "full" | "amount";
  readonly amount?: MoneyAmount | undefined;
}

/** A decimal amount of a request: digits, at most two decimals, no sign (`numeric(12,2)`). */
const REQUEST_DECIMAL = /^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,2})?$/;

/** `422 UNPROCESSABLE` of a staff refund the payment cannot take. */
function refundRefused(reason: string, message: string, details: JsonObject = {}): AppError {
  return new AppError("UNPROCESSABLE", { message, details: { reason, ...details } });
}

/**
 * The estimate of a staff cancellation (see the file header): what was paid and what goes back for `refund` (absent:
 * `default`) on the payment the money step acts on (`moneyOf`), in `currency` with `minorUnits` decimals. Throws the
 * request's refusals: `400 VALIDATION_FAILED` for an amount without mode `amount`, a mode `amount` without one or an
 * amount that is not positive with at most the currency's decimals; `422 UNPROCESSABLE` for another currency
 * (`currency_mismatch`), an amount above what can be refunded or was authorised, a refund of an airline card
 * (`refund_via_airline`; `airlineCard`: the booking has an airline-card payment, charged or not) or of a booking
 * without a payment.
 */
export function staffRefundOf(
  target: MoneyPayment | undefined,
  refund: StaffRefundRequest | undefined,
  currency: string,
  minorUnits: number,
  airlineCard = target?.estimate.kind === "airline",
): { readonly mode: StaffRefundMode; readonly estimate: RefundEstimate } {
  const mode: StaffRefundMode = refund?.mode ?? "default";
  let amount: MoneyValue | undefined;
  if (refund?.amount !== undefined && mode !== "amount") {
    throw new AppError("VALIDATION_FAILED", {
      fieldErrors: [
        { path: "/refund/amount", code: "not_allowed", message: "is only sent with mode amount" },
      ],
    });
  }
  if (mode === "amount") {
    if (refund?.amount === undefined) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [{ path: "/refund/amount", code: "required", message: "is required with mode amount" }],
      });
    }
    if (refund.amount.currency !== currency) {
      throw refundRefused(
        "currency_mismatch",
        `The amount must be in the booking's currency (${currency}).`,
        {
          currency,
        },
      );
    }
    const value = REQUEST_DECIMAL.test(refund.amount.amount) ? new Money(refund.amount.amount) : undefined;
    if (value === undefined || !value.greaterThan(0) || value.decimalPlaces() > minorUnits) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [
          {
            path: "/refund/amount/amount",
            code: "amount",
            message: `must be a positive amount with at most ${Math.min(minorUnits, 2)} decimals`,
          },
        ],
      });
    }
    amount = value;
  }
  const fixed = (value: MoneyValue | string): string => new Money(value).toFixed(minorUnits);
  const estimateOf = (paid: string, back: MoneyValue | string): RefundEstimate => {
    const kept = Money.max(new Money(paid).minus(back), new Money("0"));
    return {
      amountPaid: fixed(paid),
      estimatedRefund: fixed(back),
      penalty: fixed("0"),
      otaFee: fixed(kept),
    };
  };
  const estimate = target?.estimate ?? { kind: "none" as const };
  if (airlineCard && (mode === "full" || mode === "amount")) {
    throw refundRefused(
      "refund_via_airline",
      "The airline charged this card; it is refunded by the airline when the booking is cancelled.",
    );
  }
  switch (estimate.kind) {
    case "none":
      if (mode === "amount") {
        throw refundRefused("amount_exceeds_captured", "The booking has no payment to refund.", {
          refundable: { amount: fixed("0"), currency },
        });
      }
      return { mode, estimate: estimateOf("0", "0") };
    case "airline":
      return { mode, estimate: estimateOf(estimate.charged, "0") };
    case "stripe_captured": {
      const back =
        mode === "full" ? new Money(estimate.refundable) : mode === "amount" ? amount : new Money("0");
      if (back !== undefined && back.greaterThan(estimate.refundable)) {
        throw refundRefused("amount_exceeds_captured", "The refund is above what can still be refunded.", {
          refundable: { amount: fixed(estimate.refundable), currency },
        });
      }
      return { mode, estimate: estimateOf(estimate.captured, back ?? "0") };
    }
    case "stripe_authorized": {
      // Without `refund` the authorisation is voided whole (the document); `none` keeps all of it.
      const back =
        mode === "amount" ? amount : mode === "none" ? new Money("0") : new Money(estimate.authorized);
      if (back !== undefined && back.greaterThan(estimate.authorized)) {
        throw refundRefused("amount_exceeds_authorized", "The refund is above the authorised amount.", {
          authorized: { amount: fixed(estimate.authorized), currency },
        });
      }
      return { mode, estimate: estimateOf(estimate.authorized, back ?? "0") };
    }
  }
}

/** What the record step did with the money. */
export interface RecordedMoney {
  readonly refundStatus: RefundStatus;
  /** The `refunds` row asked for (`pending`). */
  readonly refund: {
    readonly id: string;
    readonly paymentId: string;
    readonly amount: string;
    readonly currency: string;
  } | null;
  /** The Stripe payment to void after the commit (an authorisation of which nothing is kept). */
  readonly voidPayment: PaymentRow | null;
  /** The Stripe authorisation of which the kept amount is captured after the commit, the rest released. */
  readonly capture: KeptCapture | null;
}

/**
 * The capture of the amount a cancellation keeps of an authorisation (lead decision (1) of 2026-10-23, second batch):
 * `amount` is captured with `pi:capture:<pay_id>:cancellation:<amount>`, Stripe releases `release`.
 */
export interface KeptCapture {
  readonly payment: PaymentRow;
  /** What the OTA keeps: the cancellation fee, the fees that are not refunded, any airline penalty. */
  readonly amount: string;
  /** What goes back to the customer: the authorisation less `amount`. */
  readonly release: string;
  readonly reason: RefundReason;
  /**
   * Who cancelled (`refunds.requested_by` of the release): the customer (`cus_…`, `null` for a guest), or the staff
   * member (`stf_…`, `null` for a console key) of a staff cancellation.
   */
  readonly requestedBy: { readonly type: RefundRequester; readonly id: string | null };
}

/**
 * How a cancellation settles a Stripe authorisation of `authorized` when the customer gets `estimatedRefund` back:
 * the amount kept (`authorized − refund`, never below zero) is captured and the rest released; nothing kept voids it.
 */
export function authorisationSettlementOf(
  authorized: string,
  estimatedRefund: string,
  minorUnits: number,
):
  | { readonly kind: "void" }
  | { readonly kind: "capture"; readonly amount: string; readonly release: string } {
  const whole = new Money(authorized);
  const release = Money.max(Money.min(new Money(estimatedRefund), whole), 0);
  const kept = whole.minus(release);
  return kept.greaterThan(0)
    ? { kind: "capture", amount: kept.toFixed(minorUnits), release: release.toFixed(minorUnits) }
    : { kind: "void" };
}

/** What `staffStepOf` reads: the booking's tickets, the OTA's day and the estimate of `refund.mode`. */
export interface StaffStepInput extends SupplierModeInput {
  /** `staffRefundOf`'s estimate of the request's `refund`. */
  readonly estimate: RefundEstimate;
  readonly minorUnits: number;
}

/**
 * The step of a staff cancellation and the estimate its money step reads (lead decision (2c) of 2026-10-30, third
 * batch; see the file header): the mode of the quote's rule over the stored tickets in the OTA's time zone
 * (`supplierModeOf`, console.bookings.get's `cancellationMode`), `release` and `void` with the estimate of
 * `refund.mode`, `request_only` (no DELETE, a request to the airline) with a refund of 0, as a customer's request: no
 * money moves until the airline cancelled.
 */
export function staffStepOf(input: StaffStepInput): {
  readonly mode: SupplierMode;
  readonly estimate: RefundEstimate;
} {
  const { mode } = supplierModeOf(input);
  if (mode !== "request_only") {
    return { mode, estimate: input.estimate };
  }
  // A request's estimate, as refundEstimateOf gives a customer's: what was paid, nothing back, nothing kept yet.
  const zero = new Money(0).toFixed(input.minorUnits);
  return {
    mode,
    estimate: { amountPaid: input.estimate.amountPaid, estimatedRefund: zero, penalty: zero, otaFee: zero },
  };
}

/**
 * Whether a cancellation handed to the staff (`recordRequest`) alerts them (`staff.manual_review`): a customer's request
 * always does (they finish it); a staff member's own `request_only` request does not (lead decision (2d) of
 * 2026-10-31, FIX-W37-OTA: the staff asked for it, and the console's answer says what to do next). The traveller's
 * `booking.cancellation_requested` e-mail is not this rule's (it follows `notifyCustomer`).
 */
export function requestAlertsStaff(
  ask: Pick<CancellationAsk, "staff">,
  cause: "request_only" | "refused" | "order_not_found",
): boolean {
  return ask.staff === undefined || cause !== "request_only";
}

/**
 * The `reason` of the staff alert (`staff.manual_review`) of a cancellation handed to the staff (`recordRequest`): who
 * asked, why it is a request and what the staff do. For a booking a Velexis source supplies (`velexisSource`, OBE-148's
 * helper) a request to the airline (`request_only`) sends the staff to Velexis support with the booking reference, and
 * the refund follows its answer (OAD-026): its staff have no supplier terminal, and the text names no terminal, no
 * airline desk and no supplier; it builds on the OTA admin's open-cases help text (OAD-027) and says what the cancel
 * dialog says. Interim: the cases of the reconciliation phase (OBE-198, OAD-028) replace it. The other causes, and every
 * cause of the OTA's own source, keep their words (OBE-198 words the other alerts of a Velexis source: the lead's
 * ruling of 2026-11-25). Only the reason changes; the template stays.
 */
export function requestAlertReasonOf(
  ask: Pick<CancellationAsk, "staff" | "reasonCode">,
  cause: "request_only" | "refused" | "order_not_found",
  supplierCode: string | null,
  velexisSource: boolean,
): string {
  const who = ask.staff === undefined ? "The customer" : "A staff member";
  if (velexisSource && cause === "request_only") {
    return (
      `${who} asked to cancel this booking (${ask.reasonCode}), which is recorded as a request: nothing was ` +
      "cancelled or voided. Write to Velexis support with the booking reference, then refund the selling amount less " +
      "the penalties from the console once Velexis support answers."
    );
  }
  const why =
    cause === "request_only"
      ? "it is ticketed outside the void window"
      : cause === "refused"
        ? `the airline refused the cancellation (${supplierCode ?? "SUPPLIER_REJECTED"})`
        : "Amadeus no longer returns its order: check the office";
  return (
    `${who} asked to cancel this booking (${ask.reasonCode}) and ${why}. Cancel it at the airline and ` +
    "refund the selling amount less the penalties from the console."
  );
}

/** The message of `refund_not_available` (the console's dialog says what to do instead). */
export const REFUND_NOT_AVAILABLE_MESSAGE =
  "This cancellation is a request to the airline (a ticket was issued before today, or at an unknown time): the " +
  "airline is asked first, and the refund is made from the payment once it answered. Cancel without a refund.";

/**
 * The refusal of a refund asked with a staff member's request to the airline (lead decision (2b) of 2026-10-31,
 * FIX-W37-OTA): in `request_only` mode, as the API decides it after the order's refresh (`staffStepOf`), `refund.mode`
 * `full` or `amount` answers `422 UNPROCESSABLE` with `details.reason = refund_not_available` before anything is
 * written or sent, as no money moves until the airline answered; `none` and no `refund` (`default`) are accepted. Every
 * other mode takes every refund mode. `undefined` when the request is accepted.
 */
export function staffRequestRefundRefusalOf(
  mode: SupplierMode,
  refundMode: StaffRefundMode,
): AppError | undefined {
  return mode === "request_only" && (refundMode === "full" || refundMode === "amount")
    ? refundRefused("refund_not_available", REFUND_NOT_AVAILABLE_MESSAGE)
    : undefined;
}

/** What `recordCancelled` did. */
export type RecordedCancellation =
  | { readonly kind: "cancelled"; readonly money: RecordedMoney; readonly ticketsVoided: boolean }
  /** The booking is no longer live (someone else cancelled it). */
  | { readonly kind: "not_live"; readonly status: string };

/** The tenant a recorder call works for: the request's, or the job's. */
export interface CancellationTenant {
  readonly tenantId: string;
  readonly key: string;
  readonly environment: "test" | "live";
  readonly requestId: string;
  /**
   * The source of the one booking this call handles is one Velexis supplies (OBE-154): OBE-148's helper, asked before
   * the call's transactions (record-locators.ts `velexisSourceOf`). The e-mails and staff alerts then hold the airline's
   * reference or none (`mainLocatorIn`). Left out: the OTA's own source.
   */
  readonly velexisSource?: boolean | undefined;
}

/**
 * The writes of a cancellation, shared by the API (bookings.cancel) and the worker (the check after a DELETE without
 * an answer): the record step and the money step, a request handed to the staff, the flag of an unknown outcome and
 * its decisions, and the void of an authorisation (see the file header).
 */
@Injectable()
export class CancellationRecorder {
  private readonly baseDomain: string;

  constructor(
    private readonly tx: TenantTx,
    private readonly bookings: BookingsRepository,
    private readonly repository: CancellationRepository,
    private readonly payments: PaymentsRepository,
    private readonly refunds: RefundsRepository,
    private readonly recorder: OrderRecorder,
    private readonly outbox: OutboxService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @InjectQueue(OTA_QUEUE.payments) private readonly paymentsQueue: Queue,
    private readonly alerts: StaffAlerts,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    config: ConfigService<SharedConfig, true>,
    @InjectPinoLogger(CancellationRecorder.name) private readonly logger: PinoLogger,
  ) {
    this.baseDomain = config.get("STOREFRONT_BASE_DOMAIN", { infer: true });
  }

  /**
   * The record step and the money step (see the file header), in `trx`, whose caller locked the booking `FOR NO KEY
   * UPDATE` and found it live. `via` says what proved the cancellation (the DELETE's `204`, the worker's read, or, for
   * a staff cancellation, an order Amadeus no longer has), and which claim's outcome it is (`claimedAt`: its marker is
   * cleared, and only it, FIX-W32-OTA; `null` for the worker's check, whose flag ended the claim).
   */
  async recordCancelled(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    bookingId: string,
    ask: CancellationAsk,
    via: {
      readonly cause: "deleted" | "checked" | "order_not_found";
      readonly supplierRequestId: string | null;
      readonly claimedAt: Date | null;
    },
  ): Promise<RecordedCancellation> {
    const now = this.clock.now();
    const booking = await this.bookings.booking(trx, bookingId);
    if (booking === undefined) {
      throw new AppError("NOT_FOUND");
    }
    if (!LIVE_STATUSES.has(booking.status)) {
      // Someone else cancelled it meanwhile: this claim's outcome all the same, its marker ends here.
      if (via.claimedAt !== null) {
        await this.repository.releaseClaim(trx, bookingId, via.claimedAt);
      }
      return { kind: "not_live", status: booking.status };
    }
    const children = await this.bookings.children(trx, bookingId);
    const cancelledBy = ask.staff === undefined ? "customer" : "staff";
    await this.repository.markCancelled(trx, bookingId, {
      cancelledBy,
      cancelReason: cancelReasonOf(ask),
      now,
      claimedAt: via.claimedAt,
    });
    const voided = await this.repository.cancelChildren(trx, bookingId, now);
    const money = await this.moneyStep(
      trx,
      tenant,
      booking,
      ask,
      via.cause === "checked" ? "system" : "api",
      now,
    );
    const actor = eventActorOf(ask.actor);
    await this.recorder.event(trx, bookingId, {
      type: CANCELLATION_EVENTS.cancelled,
      actor,
      statusFrom: booking.status,
      statusTo: "cancelled",
      summary: `Booking ${booking.reference} cancelled.`,
      data: {
        cancelledBy,
        mode: ask.mode,
        reasonCode: ask.reasonCode,
        // The reason of a refund or release this cancellation records (refunds.reason).
        refundReason: refundReasonOfAsk(ask),
        // A staff cancellation's refund mode; never the staff member's text (the event is the customer's to see).
        ...(ask.staff === undefined ? {} : { refundMode: ask.staff.refundMode }),
        ...(ask.comment === null ? {} : { comment: ask.comment }),
        requestedAt: ask.requestedAt.toISOString(),
        ticketsVoided: voided > 0,
        estimatedRefund: { amount: ask.estimate.estimatedRefund, currency: ask.currency },
        refundStatus: money.refundStatus,
        ...(money.refund === null ? {} : { refundId: money.refund.id }),
        // The authorisation voided after the commit: a later answer reads the payment for the outcome.
        ...(money.voidPayment === null ? {} : { voidPaymentId: money.voidPayment.id }),
        // The authorisation whose kept amount is captured after the commit, the rest released (FIX-W28-CANCEL): the
        // payments queue's capture retry reads the amount here, a later answer the payment and its release.
        ...(money.capture === null
          ? {}
          : {
              capturePaymentId: money.capture.payment.id,
              captureAmount: money.capture.amount,
              releaseAmount: money.capture.release,
            }),
        ...(via.cause === "checked" ? { cause: "checked_after_timeout" } : {}),
        ...(via.cause === "order_not_found" ? { cause: "order_not_found" } : {}),
      },
      visibleToCustomer: true,
      supplierRequestId: via.supplierRequestId,
      requestId: tenant.requestId,
      now,
    });
    if (money.refund !== null) {
      // The booking's FOR NO KEY UPDATE lock is held: the event's foreign key needs nothing more.
      await this.payments.insertRefundBookingEvent(trx, {
        id: this.ids.newId("evt"),
        kind: "requested",
        bookingId,
        refundId: money.refund.id,
        paymentId: money.refund.paymentId,
        amount: money.refund.amount,
        currency: money.refund.currency,
        actor,
        requestId: tenant.requestId,
        // One millisecond after the cancellation: the timeline orders events by time.
        now: new Date(now.getTime() + 1),
      });
    }
    if (ask.staff?.notifyCustomer !== false) {
      await this.travellerEmail(trx, tenant, booking, children, "booking.cancelled", {
        dedupeKey: `booking.cancelled:${booking.id}`,
        refund:
          money.refundStatus === "not_applicable" && new Money(ask.estimate.estimatedRefund).isZero()
            ? { amount: "", currency: "" }
            : { amount: money.refund?.amount ?? ask.estimate.estimatedRefund, currency: ask.currency },
      });
    }
    this.logger.info(
      { bookingId, mode: ask.mode, refundStatus: money.refundStatus, cause: via.cause },
      "bookings.cancelled",
    );
    await this.queueSafetyNet(tenant, bookingId, money);
    return { kind: "cancelled", money, ticketsVoided: voided > 0 };
  }

  /**
   * The safety net of the money step's part after the commit (lead decision (4) of 2026-10-24, FIX-W29-OTA; see the
   * file header): the delayed `payment.capture_retry` of the kept amount (`capture-retry-cancellation-<pay_id>`, the id
   * of the retry its failure queues) or `payment.void` (`payment-void-cancellation-<pay_id>`), added by the record step
   * before its commit, on its own (payments.processor.ts `safetyNetJob`). Never throws: a net Redis does not take is
   * logged, and the call after the commit still runs.
   */
  private async queueSafetyNet(
    tenant: CancellationTenant,
    bookingId: string,
    money: RecordedMoney,
  ): Promise<void> {
    const net =
      money.capture !== null
        ? safetyNetJob(
            "cancellation_capture",
            tenant.tenantId,
            money.capture.payment.id,
            CAPTURE_RETRY_DELAY_MS,
          )
        : money.voidPayment !== null
          ? safetyNetJob("cancellation_void", tenant.tenantId, money.voidPayment.id, CAPTURE_RETRY_DELAY_MS)
          : undefined;
    if (net === undefined) {
      return;
    }
    const outcome = await addSafetyNet(this.paymentsQueue, net);
    if (outcome !== "added") {
      this.logger.warn(
        { bookingId, jobId: net.opts.jobId, outcome },
        "bookings.cancel_safety_net_not_queued",
      );
    }
  }

  /** The money step (see the file header), once: the caller's transaction cancelled the booking under its lock. */
  private async moneyStep(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    ask: CancellationAsk,
    source: "api" | "system",
    now: Date,
  ): Promise<RecordedMoney> {
    const rows: PaymentRow[] = [];
    const inFlight = new Map<string, string>();
    for (const id of await this.bookings.paymentIdsOf(trx, booking.id)) {
      const row = await this.payments.payment(trx, id);
      if (row !== undefined) {
        rows.push(row);
        inFlight.set(row.id, await this.refunds.inFlightAmount(trx, row.id));
      }
    }
    const target = moneyOf(rows, inFlight);
    const none: RecordedMoney = {
      refundStatus: "not_applicable",
      refund: null,
      voidPayment: null,
      capture: null,
    };
    if (target === undefined) {
      return none;
    }
    const { row, estimate } = target;
    switch (estimate.kind) {
      case "airline":
        // The airline reverses its charge when the order is cancelled: the expectation is recorded, nothing is sent.
        await this.payments.insertEvent(trx, {
          id: this.ids.newId("pev"),
          payment_id: row.id,
          type: AIRLINE_VOID_EXPECTED_EVENT,
          source,
          status_from: row.status,
          status_to: row.status,
          amount: row.amountCaptured,
          currency: row.currency,
          payload: JSON.stringify({ bookingId: booking.id, mode: ask.mode, reasonCode: ask.reasonCode }),
          created_at: now,
          updated_at: now,
        });
        return none;
      case "stripe_authorized": {
        // Lead decision (1) of 2026-10-23, second batch: the amount kept is captured and the rest released after the
        // commit; only an authorisation of which nothing is kept is voided.
        const settlement = authorisationSettlementOf(
          estimate.authorized,
          ask.estimate.estimatedRefund,
          (await this.payments.currencyMinorUnits(trx, row.currency)) ?? 2,
        );
        if (settlement.kind === "void") {
          return { refundStatus: "pending", refund: null, voidPayment: row, capture: null };
        }
        return {
          // Nothing goes back when the whole authorisation is kept.
          refundStatus: new Money(settlement.release).isZero() ? "not_applicable" : "pending",
          refund: null,
          voidPayment: null,
          capture: {
            payment: row,
            amount: settlement.amount,
            release: settlement.release,
            reason: refundReasonOfAsk(ask),
            requestedBy: refundRequesterOf(ask),
          },
        };
      }
      case "none":
        return none;
      case "stripe_captured":
        break;
    }
    // Stripe, captured: the estimate, never more than can still be refunded.
    const wanted = Money.min(new Money(ask.estimate.estimatedRefund), new Money(estimate.refundable));
    if (!wanted.greaterThan(0)) {
      return none;
    }
    const created = await this.refunds.create(trx, {
      id: this.ids.newId("rfd"),
      paymentId: row.id,
      bookingId: booking.id,
      amount: wanted.toFixed(2),
      reason: refundReasonOfAsk(ask),
      reasonNote:
        ask.staff === undefined ? `${CANCEL_OPERATION}: ${ask.reasonCode}` : ask.staff.reason.slice(0, 500),
      requestedBy: refundRequesterOf(ask),
      now,
    });
    if (!created.ok) {
      this.logger.warn({ bookingId: booking.id, reason: created.reason }, "bookings.cancel_refund_refused");
      await this.staffAlert(trx, tenant, booking, "cancellation_refund", {
        reason:
          `${ask.staff === undefined ? "The customer" : "The staff"} cancelled this booking, but its refund could ` +
          `not be asked for (${created.reason}): refund the customer from the console.`,
      });
      return { refundStatus: "manual_review", refund: null, voidPayment: null, capture: null };
    }
    const job = paymentJob(PAYMENT_JOB.refundSubmit, tenant.tenantId, created.refund.id);
    afterCommit(trx, () => this.enqueue(this.paymentsQueue, job.name, job.data, job.opts));
    return {
      refundStatus: "pending",
      refund: {
        id: created.refund.id,
        paymentId: row.id,
        amount: created.refund.amount,
        currency: created.refund.currency,
      },
      voidPayment: null,
      capture: null,
    };
  }

  /**
   * A cancellation handed to the staff (`request_only`, a refusal, an order Amadeus no longer has), in `trx`, whose
   * caller locked the booking and found it live: `version + 1`, the event, the traveller's e-mail and the staff alert.
   * `claimedAt` is the claim whose outcome this is (its marker is cleared, and only it, FIX-W32-OTA); `null` for a
   * `request_only` request, which T1 records itself without a claim.
   */
  async recordRequest(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    ask: CancellationAsk,
    cause: "request_only" | "refused" | "order_not_found",
    supplierCode: string | null,
    claimedAt: Date | null,
  ): Promise<void> {
    const now = this.clock.now();
    const children = await this.bookings.children(trx, booking.id);
    await this.repository.bumpVersion(trx, booking.id, now, claimedAt);
    await this.recorder.event(trx, booking.id, {
      type: CANCELLATION_EVENTS.requested,
      actor: eventActorOf(ask.actor),
      statusFrom: booking.status,
      statusTo: booking.status,
      summary: "Cancellation requested: the travel agency will confirm it.",
      data: {
        mode: ask.mode,
        cause,
        // A staff member's request (console.bookings.cancel in `request_only` mode, FIX-W36-OTA); never their text.
        ...(ask.staff === undefined ? {} : { cancelledBy: "staff" }),
        reasonCode: ask.reasonCode,
        ...(ask.comment === null ? {} : { comment: ask.comment }),
        requestedAt: ask.requestedAt.toISOString(),
        // What the customer paid (captured, else authorised): the pending cancellation's `refundStatus` reads it.
        amountPaid: ask.estimate.amountPaid,
        estimatedRefund: { amount: ask.estimate.estimatedRefund, currency: ask.currency },
        ...(supplierCode === null ? {} : { supplierCode }),
      },
      visibleToCustomer: true,
      requestId: tenant.requestId,
      now,
    });
    if (ask.staff?.notifyCustomer !== false) {
      await this.travellerEmail(trx, tenant, booking, children, "booking.cancellation_requested", {
        dedupeKey: `booking.cancellation_requested:${booking.id}:v${booking.version + 1}`,
      });
    }
    if (requestAlertsStaff(ask, cause)) {
      // OAD-026: a Velexis source's request sends the staff to Velexis support (interim, until OBE-198 and OAD-028).
      await this.staffAlert(trx, tenant, booking, `cancellation_requested_v${booking.version + 1}`, {
        reason: requestAlertReasonOf(ask, cause, supplierCode, tenant.velexisSource === true),
      });
    }
    this.logger.info({ bookingId: booking.id, mode: ask.mode, cause }, "bookings.cancellation_requested");
  }

  /**
   * The flag of a DELETE without an answer (the staff event the worker decides), in the caller's transaction; the claim
   * of `claimedAt` ends with it (its marker only, FIX-W32-OTA).
   */
  async recordUnknownOutcome(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    ask: CancellationAsk,
    reason: string,
    claimedAt: Date,
  ): Promise<Date> {
    const now = this.clock.now();
    const until = new Date(now.getTime() + CANCELLATION_CHECK_WINDOW_MS);
    await this.recorder.event(trx, booking.id, {
      type: CANCELLATION_EVENTS.timeout,
      actor: eventActorOf(ask.actor),
      statusFrom: booking.status,
      statusTo: booking.status,
      summary: `The supplier did not confirm the cancellation of ${booking.reference}; the order is checked until ${until.toISOString()}.`,
      data: {
        mode: ask.mode,
        reasonCode: ask.reasonCode,
        ...(ask.comment === null ? {} : { comment: ask.comment }),
        estimate: { ...ask.estimate },
        currency: ask.currency,
        requestedAt: ask.requestedAt.toISOString(),
        until: until.toISOString(),
        actor: { type: ask.actor.type, id: ask.actor.id },
        requestId: tenant.requestId,
        reason,
        // A staff cancellation's part (a staff-only event): the worker's check reads it (`staffCancellationOf`).
        ...(ask.staff === undefined ? {} : { cancelledBy: "staff", staff: { ...ask.staff } }),
      },
      visibleToCustomer: false,
      requestId: tenant.requestId,
      now,
    });
    // The claim ends with its flag: the flag's `undecided` state holds the ticketing claims from here until the
    // worker decides (FIX-W31-OTA), in the same transaction, so there is no moment without either. Its own marker only
    // (FIX-W32-OTA): another claim's stays.
    await this.repository.releaseClaim(trx, booking.id, claimedAt);
    return until;
  }

  /** The worker found the order still active after a DELETE without an answer. */
  async recordNotApplied(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    supplierRequestId: string | null,
  ): Promise<void> {
    await this.recorder.event(trx, booking.id, {
      type: CANCELLATION_EVENTS.notApplied,
      actor: { type: "system", id: null },
      statusFrom: booking.status,
      statusTo: booking.status,
      summary: "The airline did not cancel the booking: its order is still active.",
      data: { cause: "order_active" },
      visibleToCustomer: false,
      supplierRequestId,
      requestId: tenant.requestId,
      now: this.clock.now(),
    });
    this.logger.info({ bookingId: booking.id }, "bookings.cancellation_not_applied");
  }

  /** Still undecided at the deadline: the staff decide. */
  async recordManualReview(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    code: string,
  ): Promise<void> {
    await this.recorder.event(trx, booking.id, {
      type: CANCELLATION_EVENTS.manualReview,
      actor: { type: "system", id: null },
      statusFrom: booking.status,
      statusTo: booking.status,
      summary:
        "The outcome of the cancellation could not be read from the supplier in time: staff check the order.",
      data: { code },
      visibleToCustomer: false,
      requestId: tenant.requestId,
      now: this.clock.now(),
    });
    await this.staffAlert(trx, tenant, booking, "cancellation_unknown", {
      reason:
        "Amadeus did not answer the customer's cancellation and its order could not be read for 15 minutes " +
        `(${code}): check the order in the office, then cancel and refund, or tell the customer it stands.`,
    });
    this.logger.warn({ bookingId: booking.id, code }, "bookings.cancellation_manual_review");
  }

  /**
   * The money step's part after the commit (see the file header): an authorisation of which nothing is kept is voided
   * (`voidAuthorisation`), one of which the cancellation keeps an amount is captured for that amount and the rest
   * released (`captureKept`); nothing else. No transaction is open.
   */
  async settleAuthorisation(
    tenant: CancellationTenant,
    bookingId: string,
    money: RecordedMoney,
    source: "api" | "system",
  ): Promise<void> {
    if (money.voidPayment !== null) {
      await this.voidAuthorisation(tenant, money.voidPayment);
    } else if (money.capture !== null) {
      await this.captureKept(tenant, bookingId, money.capture, source);
    }
  }

  /**
   * Voids the authorisation of a cancelled booking (`pi:cancel:<pay_id>`) with no transaction open, then records it
   * (the payment locked; no booking row is written). A void that fails is queued as `payment.void` (OBE-040). Answers
   * whether it was voided now.
   */
  async voidAuthorisation(tenant: CancellationTenant, row: PaymentRow): Promise<boolean> {
    const ctx: GatewayContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      requestId: tenant.requestId,
    };
    try {
      const minorUnits = await this.minorUnits(row.currency);
      const gatewayPayment: GatewayPayment = {
        id: row.id,
        checkoutId: row.checkoutId,
        providerPaymentId: row.providerPaymentId,
        currency: row.currency,
        amount: new Money(row.amount).toFixed(minorUnits),
        minorUnits,
        version: row.version,
        account: recordedPaymentAccount(row.metadata),
        connectionId: row.providerConnectionId,
      };
      const state = await this.gateway.void(ctx, gatewayPayment);
      return await this.tx.run(async (trx) => {
        const now = this.clock.now();
        const current = await this.payments.payment(trx, row.id, true);
        if (current === undefined) {
          return false;
        }
        const update = providerStateUpdate(current, state, now);
        if (update.kind === "apply") {
          await this.payments.updatePayment(trx, current.id, current.version, update.values);
          await this.payments.insertEvent(trx, {
            id: this.ids.newId("pev"),
            payment_id: current.id,
            type: "payment.voided",
            source: "api",
            status_from: current.status,
            status_to: update.status,
            amount: null,
            currency: null,
            payload: JSON.stringify({ reason: "booking_cancelled", bookingId: current.bookingId }),
            created_at: now,
            updated_at: now,
          });
        }
        return state.status === "canceled";
      });
    } catch (error) {
      this.logger.warn(
        { paymentId: row.id, code: error instanceof AppError ? error.code : undefined },
        "bookings.cancel_void_failed",
      );
      const job = paymentJob(PAYMENT_JOB.void, tenant.tenantId, row.id);
      await this.enqueue(this.paymentsQueue, job.name, job.data, job.opts);
      return false;
    }
  }

  /**
   * Captures the amount a cancellation keeps of an authorisation (see the file header), with no transaction open:
   * `pi:capture:<pay_id>:cancellation:<amount>` (Stripe releases the rest), then records what Stripe reports
   * (`recordKeptCapture`). A capture that fails, or whose answer is lost, never undoes the cancellation: it is
   * recorded (`payment.capture_failed`), the staff are alerted, and the payments queue captures it once more
   * CAPTURE_RETRY_DELAY_MS later with the same key (`payment.capture_retry`, payments.processor.ts), which alerts the
   * staff again when it cannot. `source` names the process (`api`: the request; `system`: the worker's check). Answers
   * whether the kept amount is captured now.
   */
  async captureKept(
    tenant: CancellationTenant,
    bookingId: string,
    capture: KeptCapture,
    source: "api" | "system",
  ): Promise<boolean> {
    const ctx: GatewayContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      requestId: tenant.requestId,
    };
    const { payment } = capture;
    let code: string;
    try {
      const minorUnits = await this.minorUnits(payment.currency);
      const gatewayPayment: GatewayPayment = {
        id: payment.id,
        checkoutId: payment.checkoutId,
        providerPaymentId: payment.providerPaymentId,
        currency: payment.currency,
        amount: new Money(payment.amount).toFixed(minorUnits),
        minorUnits,
        version: payment.version,
        account: recordedPaymentAccount(payment.metadata),
        connectionId: payment.providerConnectionId,
      };
      const state = await this.gateway.capture(ctx, gatewayPayment, capture.amount, "cancellation");
      if (state.status === "captured") {
        await this.tx.run((trx) => this.recordKeptCapture(trx, tenant, bookingId, capture, state, source));
        this.logger.info({ bookingId, paymentId: payment.id }, "bookings.cancel_kept_captured");
        return true;
      }
      code = `provider_status_${state.status}`;
    } catch (error) {
      code = isAppError(error) ? error.code : "INTERNAL_ERROR";
    }
    this.logger.warn({ bookingId, paymentId: payment.id, code }, "bookings.cancel_capture_failed");
    await this.recordCaptureFailure(tenant, bookingId, capture, code, source);
    return false;
  }

  /**
   * What a capture of the kept amount that Stripe reports changes, in one transaction: the booking (`FOR UPDATE`, its
   * `amount_paid` changes), then the payment (its state through payment-state.ts, `payment.captured`), then the
   * release's refund row (OADR-0003 point 11: booking, payment, refund): the events the capture paths write (the
   * payment's `payment.captured`, the booking's `amount_paid` and `payment.captured`) and the release
   * (RefundsRepository.recordRelease, with the customer-visible `refund.succeeded`), once.
   */
  private async recordKeptCapture(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    bookingId: string,
    capture: KeptCapture,
    state: GatewayState,
    source: "api" | "system",
  ): Promise<void> {
    const now = this.clock.now();
    const [booking] = await this.payments.lockBookings(trx, [bookingId], "update");
    const current = await this.payments.payment(trx, capture.payment.id, true);
    if (booking === undefined || current === undefined) {
      return;
    }
    const captured = Money.min(new Money(state.amountReceived), new Money(current.amount));
    const update = providerStateUpdate(current, state, now);
    if (update.kind === "apply") {
      await this.payments.updatePayment(trx, current.id, current.version, update.values);
      await this.payments.insertEvent(trx, {
        id: this.ids.newId("pev"),
        payment_id: current.id,
        type: "payment.captured",
        source,
        status_from: current.status,
        status_to: update.status,
        amount: captured.toFixed(2),
        currency: current.currency,
        payload: JSON.stringify({ bookingId, purpose: "cancellation", requestId: tenant.requestId }),
        created_at: now,
        updated_at: now,
      });
    }
    if (new Money(booking.amountPaid).lessThan(captured)) {
      await this.payments.setAmountPaid(trx, bookingId, captured.toFixed(2), now);
      await this.recorder.event(trx, bookingId, {
        type: "payment.captured",
        actor: { type: "system", id: null },
        summary: "The amount kept for the cancellation was charged; the rest of the payment was released.",
        data: { paymentId: current.id, amount: captured.toFixed(2), purpose: "cancellation" },
        visibleToCustomer: true,
        requestId: tenant.requestId,
        now,
      });
    }
    // What Stripe released: the authorisation less what it captured (Stripe's word, not the estimate's).
    const authorised = Money.max(new Money(current.amountAuthorized), captured);
    const released = await this.refunds.recordRelease(trx, {
      id: this.ids.newId("rfd"),
      paymentId: current.id,
      bookingId,
      amount: authorised.minus(captured).toFixed(2),
      kept: captured.toFixed(2),
      reason: capture.reason,
      requestedBy: capture.requestedBy,
      source,
      now,
    });
    if (released !== undefined) {
      await this.payments.insertRefundBookingEvent(trx, {
        id: this.ids.newId("evt"),
        kind: "succeeded",
        bookingId,
        refundId: released.id,
        paymentId: current.id,
        amount: released.amount,
        currency: released.currency,
        actor: { type: "system", id: null },
        requestId: tenant.requestId,
        // One millisecond after the capture: the timeline orders events by time.
        now: new Date(now.getTime() + 1),
      });
    }
  }

  /**
   * A capture of the kept amount that did not happen (see `captureKept`): the payment's `payment.capture_failed` (the
   * amount and the purpose), the staff-only booking event `payment.capture_failed` and a staff alert in one
   * transaction (the booking `FOR KEY SHARE` for the event and the outbox row, then the payment), then the payments
   * queue's `payment.capture_retry` (job id `capture-retry-cancellation-<pay_id>`), CAPTURE_RETRY_DELAY_MS later,
   * also when that transaction failed (the retry reads the amount from the `booking.cancelled` event). Never throws.
   */
  private async recordCaptureFailure(
    tenant: CancellationTenant,
    bookingId: string,
    capture: KeptCapture,
    code: string,
    source: "api" | "system",
  ): Promise<void> {
    const { payment } = capture;
    try {
      await this.tx.run(async (trx) => {
        const now = this.clock.now();
        await this.payments.lockBookings(trx, [bookingId], "key share");
        const current = await this.payments.payment(trx, payment.id, true);
        const booking = await this.bookings.booking(trx, bookingId);
        if (current === undefined || booking === undefined) {
          return;
        }
        await this.payments.insertEvent(trx, {
          id: this.ids.newId("pev"),
          payment_id: current.id,
          type: "payment.capture_failed",
          source,
          status_from: null,
          status_to: null,
          amount: null,
          currency: null,
          payload: JSON.stringify({ bookingId, amount: capture.amount, purpose: "cancellation", code }),
          created_at: now,
          updated_at: now,
        });
        await this.recorder.event(trx, bookingId, {
          type: "payment.capture_failed",
          actor: { type: "system", id: null },
          summary:
            "The amount kept for the cancellation could not be charged; staff will review the payment.",
          data: { paymentId: current.id, amount: capture.amount, purpose: "cancellation", code },
          visibleToCustomer: false,
          requestId: tenant.requestId,
          now,
        });
        await this.staffAlert(trx, tenant, booking, "cancellation_capture_failed", {
          reason:
            `${capture.requestedBy.type === "staff" ? "The staff" : "The customer"} cancelled this booking, but ` +
            `the amount it keeps (${capture.amount} ${current.currency}: ` +
            `the cancellation fee and the fees that are not refunded) could not be captured from the card payment ` +
            `${current.id} (${code}). The cancellation stands. The capture is retried once in 10 minutes; if it ` +
            "fails too, capture the kept amount from the console or release the authorisation.",
        });
      });
    } catch (error) {
      this.logger.error(
        { bookingId, paymentId: payment.id, err: error },
        "bookings.cancel_capture_not_recorded",
      );
    }
    const job = cancellationCaptureRetryJob(tenant.tenantId, payment.id);
    await this.enqueue(this.paymentsQueue, job.name, job.data, {
      ...job.opts,
      delay: CAPTURE_RETRY_DELAY_MS,
    });
  }

  private async minorUnits(currency: string): Promise<number> {
    return (await this.tx.run((trx) => this.payments.currencyMinorUnits(trx, currency))) ?? 2;
  }

  /** An e-mail to the booking's traveller; refused calls are logged and skipped (the state is recorded all the same). */
  private async travellerEmail(
    trx: TenantTransaction,
    tenant: CancellationTenant,
    booking: BookingRow,
    children: BookingChildren,
    templateKey: "booking.cancelled" | "booking.cancellation_requested",
    extra: {
      readonly dedupeKey: string;
      readonly refund?: { readonly amount: string; readonly currency: string };
    },
  ): Promise<void> {
    const settings = await this.repository.settings(trx);
    const primary = children.contacts.find((contact) => contact.isPrimary) ?? children.contacts[0];
    const language = primary?.language ?? null;
    try {
      await this.outbox.enqueue(trx, {
        templateKey,
        to: primary?.email ?? booking.contactEmail,
        locale: language !== null && LOCALE.test(language) ? language : (settings?.defaultLocale ?? "en"),
        customerId: booking.customerId,
        bookingId: booking.id,
        dedupeKey: extra.dedupeKey,
        data: {
          booking: {
            reference: booking.reference,
            // OBE-154: the helper's main locator (record-locators.ts), "" without one.
            recordLocator: (await mainLocatorIn(trx, booking, tenant.velexisSource === true)) ?? "",
            url: `${storefrontUrl(tenant.key, this.baseDomain)}/booking.html?id=${booking.id}`,
            total: { amount: booking.totalAmount, currency: booking.currency },
            contact: { firstName: primary?.firstName ?? "", lastName: primary?.lastName ?? "" },
            travellers: children.travelers.map((traveler) => ({
              firstName: traveler.firstName,
              lastName: traveler.lastName,
            })),
            segments: children.segments.map((segment) => ({
              origin: segment.departureIata,
              destination: segment.arrivalIata,
              departureAt: segment.departureLocal,
              arrivalAt: segment.arrivalLocal,
              carrierCode: segment.carrierCode,
              flightNumber: segment.flightNumber,
            })),
          },
          ...(extra.refund === undefined ? {} : { refund: extra.refund }),
        },
      });
    } catch (error) {
      if (!(error instanceof InvalidNotificationError)) {
        throw error;
      }
      this.logger.error({ bookingId: booking.id, template: templateKey }, "bookings.cancel_email_invalid");
    }
  }

  /**
   * A staff alert (`staff.manual_review`) through StaffAlerts (staff-alerts.ts): to `ops_alert_email`, else the owners,
   * else OPS_ALERT_EMAIL (both processes since FIX-W28-NOTIFY; notifications/staff-recipients.ts); skipped and logged
   * without any, as is a call the outbox refuses. Once per booking and kind.
   */
  private async staffAlert(
    trx: TenantTransaction,
    tenant: Pick<CancellationTenant, "velexisSource">,
    booking: BookingRow,
    kind: string,
    alert: { readonly reason: string },
  ): Promise<void> {
    const settings = await this.repository.settings(trx);
    // OBE-154: the helper's main locator (record-locators.ts).
    const recordLocator = await mainLocatorIn(trx, booking, tenant.velexisSource === true);
    await this.alerts.send(trx, {
      settings,
      fallbackLocale: "en",
      booking: { id: booking.id, reference: booking.reference, recordLocator },
      dedupeKey: `staff.manual_review:${booking.id}:${kind}`,
      reason: alert.reason,
    });
  }

  /** Adds a job; never throws (a failure is logged: the payments queue's sweeps find the row). */
  async enqueue(
    queue: Queue,
    name: string,
    data: unknown,
    opts: { readonly jobId: string; readonly delay?: number },
  ): Promise<void> {
    try {
      await queue.add(name, data, { ...opts });
    } catch (error) {
      this.logger.warn({ job: name, jobId: opts.jobId, err: error }, "bookings.cancel_enqueue_failed");
    }
  }
}

// ---- bookings.quoteCancellation and bookings.cancel (the API) --------------------------------------------------------

/** The warning of a quote in `request_only` mode. */
export const REQUEST_ONLY_WARNING: Warning = Object.freeze({
  title: "CANCELLATION BY THE TRAVEL AGENCY",
  detail:
    "The tickets were issued before today: the travel agency cancels the booking with the airline and confirms the " +
    "refund.",
});

/** The fare rule categories a quote shows (CancellationQuote.conditions). */
const QUOTE_CONDITION_CATEGORIES: ReadonlySet<string> = new Set(["REFUND", "CANCELLATION"]);

/** What bookings.cancel answers: the HTTP status, the result and the booking's version for the `ETag`. */
export interface CancelAnswer {
  readonly status: 200 | 202;
  readonly result: CancellationResult;
  readonly version: number;
}

/** What the claim (T1) decided. */
type Claim =
  | { readonly kind: "requested"; readonly booking: BookingRow }
  | {
      readonly kind: "claimed";
      readonly booking: BookingRow;
      readonly orderId: string;
      /** `bookings.cancellation_claimed_at` of the claim (FIX-W31-OTA). */
      readonly claimedAt: Date;
    };

/** Where the cancellation of a stored `504` stands for a same-key replay (`decideReplay`). */
export type ReplayDecision =
  | { readonly kind: "undecided" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly error: AppError };

/** What console.bookings.cancel asks (ConsoleBookingCancelRequest, OBE-063). */
export interface StaffCancelRequest {
  readonly reasonCode: string;
  readonly reason: string;
  readonly refund?: StaffRefundRequest | undefined;
  readonly notifyCustomer?: boolean | undefined;
}

/** What a staff cancellation recorded, for the console's staff action (written in the record step's transaction). */
export interface StaffCancelRecord {
  /** The booking as the claim found it. */
  readonly before: {
    readonly status: string;
    readonly version: number;
    readonly amountPaid: string;
    readonly refundMode: StaffRefundMode;
  };
  readonly ask: CancellationAsk;
  readonly money: RecordedMoney;
  readonly ticketsVoided: boolean;
  /**
   * `deleted`: Amadeus cancelled the order; `order_not_found`: Amadeus no longer had it; `request_only`: no DELETE was
   * sent, the booking records a request to the airline (FIX-W36-OTA; nothing cancelled, no money moved).
   */
  readonly cause: "deleted" | "order_not_found" | "request_only";
}

/**
 * What console.bookings.cancel answers with the booking: an order Amadeus no longer had, and a request to the airline
 * instead of a DELETE (`request_only`, FIX-W36-OTA), are warnings.
 */
export interface StaffCancelOutcome {
  readonly orderNotFound: boolean;
  readonly requested: boolean;
}

/**
 * The warning of a staff cancellation whose order the supplier no longer had (the booking was cancelled locally). Its
 * words name no supplier, for every supply source (OBE-151 step 3; multi-supplier plan §4.7). Proposed (lead), made
 * after the owner's go for wave 80 and named in the wave's report, where the owner may change it: these words.
 * 2026-12-03: accepted with the owner's go for wave 81.
 */
export const ORDER_GONE_WARNING: Warning = Object.freeze({
  title: "ORDER NOT FOUND AT THE SUPPLIER",
  detail:
    "The supplier no longer has this order (cancelled at the airline or purged): the booking was cancelled in " +
    "Velexis and its money settled as asked. Check with the supplier if the order should still exist.",
});

/**
 * The warning of a staff cancellation in `request_only` mode (lead decision (2c) of 2026-10-30, third batch): no DELETE
 * was sent, the booking records a request to the airline and stays as it is. Its words name no supplier (OBE-151 step
 * 3; Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change
 * it; 2026-12-03: accepted with the owner's go for wave 81).
 */
export const STAFF_REQUEST_ONLY_WARNING: Warning = Object.freeze({
  title: "CANCELLATION REQUESTED FROM THE AIRLINE",
  detail:
    "A ticket was issued before today (or at an unknown time): the supplier was not asked to void the tickets and the " +
    "booking was not cancelled. Cancel it with the airline, resync the booking, then refund from the payment; no " +
    "money moved.",
});

/** What the claim of a staff cancellation read. */
interface StaffClaim {
  readonly booking: BookingRow;
  readonly orderId: string;
  readonly ask: CancellationAsk;
}

@Injectable()
export class CancellationService {
  constructor(
    private readonly tx: TenantTx,
    private readonly bookings: BookingsRepository,
    private readonly repository: CancellationRepository,
    private readonly payments: PaymentsRepository,
    private readonly refunds: RefundsRepository,
    private readonly rules: RulesRepository,
    private readonly recorder: CancellationRecorder,
    private readonly customerBookings: CustomerBookingsService,
    private readonly engine: SupplyEngine,
    private readonly tenants: TenantContext,
    private readonly access: BookingAccessContext,
    private readonly requestContext: RequestContext,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @InjectQueue(OTA_QUEUE.bookings) private readonly bookingsQueue: Queue,
    private readonly clock: Clock,
    @InjectPinoLogger(CancellationService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * The registry reads of OBE-148's helper (OBE-150). A property, not a constructor parameter, so the constructor and
   * the tests that build the service argument by argument stay as they are.
   */
  @Inject(PlatformCache) private readonly platform!: PlatformCache;

  // ---- bookings.quoteCancellation ----------------------------------------------------------------------------------

  /** The cancellation quote of a booking (see the file header). */
  async quote(bookingId: string): Promise<CancellationQuote> {
    this.access.require(bookingId);
    const tenant = this.tenants.require();
    return (await this.freshQuote(tenant, bookingId, QUOTE_OPERATION)).quote;
  }

  /** The order read again with its refund fare rules, the quote computed and cached (see the file header). */
  private async freshQuote(
    tenant: RequestTenant,
    bookingId: string,
    operation: string,
  ): Promise<CachedQuote> {
    // OBE-150: the refresh's warnings are the supplier's; ours (the order not found) stay for every source.
    let supplierWarnings: readonly Warning[] = [];
    let ownWarnings: readonly Warning[] = [];
    const outcome = await this.customerBookings.refresh(tenant, bookingId, operation, {
      fareRules: ["refunds"],
    });
    if (outcome.kind === "refreshed") {
      supplierWarnings = outcome.warnings;
    } else if (outcome.kind === "not_found") {
      ownWarnings = [ORDER_NOT_FOUND_WARNING];
    }
    const draft = await this.tx.run((trx) =>
      this.computeQuote(trx, tenant, bookingId, supplierWarnings, ownWarnings),
    );
    // The booking's source, told by OBE-148's helper after the transaction (OBE-150).
    const cached = await finishDraft(this.platform, tenant, draft);
    await this.writeCache(tenant, bookingId, cached);
    return cached;
  }

  /**
   * The quote of the booking as it is stored now (see the file header), as a draft: the supplier's warnings are left
   * out for a source Velexis supplies (OBE-150) and the conditions name the offers by their positions (OBE-217); the
   * booking's source is asked only when the supplier gave warnings or the quote shows conditions.
   */
  private async computeQuote(
    trx: TenantTransaction,
    tenant: RequestTenant,
    bookingId: string,
    supplierWarnings: readonly Warning[],
    ownWarnings: readonly Warning[],
  ): Promise<SupplyDraft<CachedQuote>> {
    const now = this.clock.now();
    const booking = await this.bookings.booking(trx, bookingId);
    const details = await this.bookings.bookingDetails(trx, bookingId);
    if (booking === undefined || details === undefined || booking.environment !== tenant.environment) {
      // The guard read it in this request: only a concurrent erasure gets here.
      throw new AppError("NOT_FOUND");
    }
    const children = await this.bookings.children(trx, bookingId);
    const settings = await this.repository.settings(trx);
    const minorUnits = (await this.payments.currencyMinorUnits(trx, booking.currency)) ?? 2;
    const computed = cancellationModeOf({
      status: booking.status,
      ticketingStatus: booking.ticketingStatus,
      ...supplierOrderColumnsOf(booking),
      lastArrivalAt: booking.lastArrivalAt,
      segments: children.segments,
      tickets: children.tickets,
      selfServiceCancellation: selfServiceCancellationOf(settings?.features),
      timeZone: settings?.timeZone ?? "UTC",
      now,
      // The source's capability (OBE-136): by request or missing, a cancellation that would send one is a request.
      servicing: this.servicingOf(booking),
      // OBE-156: a ticketing request of the source in flight (canCancel's `pending`).
      ticketingInFlight: booking.ticketingInFlight === true,
    });
    const state = cancellationStateOf(await this.repository.cancellationEvents(trx, bookingId));
    // A cancellation that is undecided, waits for the staff or has its DELETE in flight (another cancellation's fresh
    // claim, the check bookings.cancel refuses with: FIX-W33-OTA, lead decision (1e) of 2026-10-29) allows no second
    // one.
    const claimPending = await cancellationClaimPendingOf(trx, bookingId, now);
    const mode =
      computed.mode !== "not_allowed" && cancellationPendingOf({ state, claimPending })
        ? { mode: "not_allowed" as const, notAllowedReason: "pending" as const, voidDeadlineAt: null }
        : computed;
    const rows: PaymentRow[] = [];
    const inFlight = new Map<string, string>();
    for (const id of await this.bookings.paymentIdsOf(trx, bookingId)) {
      const row = await this.payments.payment(trx, id);
      if (row !== undefined) {
        rows.push(row);
        inFlight.set(row.id, await this.refunds.inFlightAmount(trx, row.id));
      }
    }
    const target = moneyOf(rows, inFlight);
    const net = booking.pricingMode === "net";
    const keptFees = net
      ? "0"
      : ((booking.pricedOfferId === null
          ? undefined
          : keptFeesOf(await this.repository.pricedOfferResponse(trx, booking.pricedOfferId), minorUnits)) ??
        booking.feesAmount);
    const estimate = refundEstimateOf({
      mode: mode.mode,
      minorUnits,
      payment: target?.estimate ?? { kind: "none" },
      keptFees,
      cancellationFees: net ? [] : await this.cancellationFees(trx, booking, children, minorUnits, now),
      // The card fee unless its line is refundable (lead decision (2) of 2026-10-23, second batch).
      keptCardFee:
        target !== undefined && target.row.provider === "stripe"
          ? keptCardFeeOf(target.row, minorUnits)
          : "0",
    });
    const lines = refundLinesOf(lineTravelersOf(children, details.orderSnapshot), estimate, minorUnits);
    const stored = storedFareRulesOf(details.orderIncluded);
    // OBE-217: for a source Velexis supplies the conditions' offer ids are the offers' positions in the order, numbered
    // by the booking's segments as its itineraries are (bookings.mapper.ts `toBookingFareRules`).
    const conditionsOf = (velexisSource: boolean): BookingFareRule[] =>
      stored === undefined || !stored.types.includes("refunds")
        ? []
        : toBookingFareRules({
            booking,
            stored,
            offers: snapshotOffersOf(details.orderSnapshot, booking.supplier),
            minorUnits,
            velexisSource,
            segments: children.segments,
          }).rules.filter((rule) => QUOTE_CONDITION_CATEGORIES.has(rule.category));
    const conditions = conditionsOf(false);
    const currency = booking.currency;
    const quote: CancellationQuote = {
      bookingId,
      cancellable: mode.mode !== "not_allowed",
      mode: mode.mode,
      notAllowedReason: mode.notAllowedReason,
      currency,
      amountPaid: money(estimate.amountPaid, currency, minorUnits),
      estimatedRefund: money(estimate.estimatedRefund, currency, minorUnits),
      penalty: money(estimate.penalty, currency, minorUnits),
      otaFee: money(estimate.otaFee, currency, minorUnits),
      voidDeadlineAt: mode.voidDeadlineAt?.toISOString() ?? null,
      lines: lines.map((line) => ({
        travelerId: line.travelerId,
        travelerName: line.travelerName,
        ticketNumber: line.ticketNumber,
        paid: money(line.paid, currency, minorUnits),
        refund: money(line.refund, currency, minorUnits),
        penalty: money(line.penalty, currency, minorUnits),
        refundableTaxes: null,
      })),
      conditions,
      expiresAt: new Date(now.getTime() + CANCELLATION_QUOTE_TTL_SECONDS * 1000).toISOString(),
      source: "policy",
      warnings: [...ownWarnings, ...(mode.mode === "request_only" ? [REQUEST_ONLY_WARNING] : [])],
    };
    // The booking's source is asked when the answer depends on it: the supplier gave warnings, or the quote shows
    // conditions (OBE-217).
    const asks = supplierWarnings.length > 0 || conditions.length > 0;
    return {
      rows: asks ? [booking] : [],
      finish: (supply) => {
        const velexis = asks && supply.isVelexis(booking);
        const sourced = velexis ? { ...quote, conditions: conditionsOf(true) } : quote;
        return {
          v: 1,
          version: booking.version,
          quote:
            supplierWarnings.length === 0 || velexis
              ? sourced
              : { ...sourced, warnings: [...supplierWarnings, ...(sourced.warnings ?? [])] },
        };
      },
    };
  }

  /** The amounts of the `cancellation` fee lines of the engine on the booking total (OADR-0005 point 7). */
  private async cancellationFees(
    trx: TenantTransaction,
    booking: BookingRow,
    children: BookingChildren,
    minorUnits: number,
    now: Date,
  ): Promise<string[]> {
    const codes = [
      booking.originIata,
      booking.destinationIata,
      ...children.segments.flatMap((segment) => [segment.departureIata, segment.arrivalIata]),
    ].filter((code): code is string => code !== null);
    const countries = await this.payments.airportCountries(trx, [...new Set(codes)]);
    const input = pricingInputOfBooking({
      booking,
      children,
      countryOf: (code) => countries.get(code) ?? null,
      minorUnits,
      at: now,
    });
    const active = await this.rules.loadActiveRules(trx);
    try {
      return priceOffer(input, active.markupRules, active.feeRules, {
        kind: "cancellation",
        baseAmount: new Money(booking.totalAmount).toFixed(minorUnits),
      }).feeLines.map((line) => line.amount);
    } catch (error) {
      if (!(error instanceof PricingInputError)) {
        throw error;
      }
      // A booking the engine cannot price (a currency or amount it refuses) gets no cancellation fee.
      this.logger.warn({ bookingId: booking.id, field: error.field }, "bookings.cancellation_fee_unpriced");
      return [];
    }
  }

  // ---- bookings.cancel ---------------------------------------------------------------------------------------------

  /** Cancels the booking (see the file header). */
  async cancel(bookingId: string, ifMatch: string, body: CancellationRequest): Promise<CancelAnswer> {
    this.access.require(bookingId);
    const tenant = this.tenants.require();
    const requestedAt = this.clock.now();
    // 1. The checks without a lock: no Amadeus call for a request that is refused anyway.
    const version = await this.tx.run((trx) => this.check(trx, tenant, bookingId, ifMatch, undefined));
    // 2. The quote.
    let cached = await this.readCache(tenant, bookingId);
    if (cached === undefined || !quoteValid(cached, version.version, requestedAt)) {
      try {
        cached = await this.freshQuote(tenant, bookingId, CANCEL_OPERATION);
      } catch (error) {
        throw unsentAnswer(error);
      }
    }
    const { quote } = cached;
    if (quote.mode === "not_allowed") {
      throw notCancellable(quote.notAllowedReason ?? "pending");
    }
    if (!expectedRefundMatches(body.expectedRefund, quote.estimatedRefund)) {
      throw new AppError("REFUND_AMOUNT_CHANGED", {
        message: "The refund amount changed. Please confirm the new amount.",
        details: { expectedRefund: body.expectedRefund ?? null, newRefund: quote.estimatedRefund },
      });
    }
    const ask: CancellationAsk = {
      mode: quote.mode as CancellationMode,
      reasonCode: body.reasonCode,
      comment: body.comment === undefined || body.comment.trim() === "" ? null : body.comment.trim(),
      estimate: {
        amountPaid: quote.amountPaid.amount,
        estimatedRefund: quote.estimatedRefund.amount,
        penalty: quote.penalty.amount,
        otaFee: quote.otaFee.amount,
      },
      currency: quote.currency,
      actor: tenant.actor,
      requestedAt,
    };
    const ctenant = await this.cancellationTenant(tenant, bookingId);
    // 3. The claim.
    const claim = await this.tx.run(async (trx): Promise<Claim> => {
      const booking = await this.check(trx, tenant, bookingId, ifMatch, cached.version);
      if (ask.mode === "request_only") {
        await this.recorder.recordRequest(trx, ctenant, booking.row, ask, "request_only", null, null);
        return { kind: "requested", booking: booking.row };
      }
      const orderId = supplierOrderRefOf(booking.row);
      if (orderId === null) {
        throw notCancellable("pending");
      }
      const claimedAt = this.clock.now();
      await this.repository.claim(trx, bookingId, claimedAt);
      return { kind: "claimed", booking: booking.row, orderId, claimedAt };
    });
    if (claim.kind === "requested") {
      return await this.answer(bookingId, 202, this.pendingCancellation(bookingId, ask, quote));
    }
    // 4. Cancel or release through the engine (Flight Order Management DELETE for Amadeus), no transaction open.
    const outcome = await this.cancelOrRelease(
      tenant,
      claim.booking,
      claim.orderId,
      CANCEL_OPERATION,
      claim.claimedAt,
    );
    switch (outcome.outcome) {
      case "cancelled":
        return await this.recordDeleted(
          ctenant,
          bookingId,
          ask,
          outcome.call.supplierRequestId,
          claim.claimedAt,
        );
      case "order_not_found":
      case "refused": {
        const cause = outcome.outcome;
        const supplierCode = outcome.outcome === "refused" ? outcome.error.code : null;
        await this.tx.run(async (trx) => {
          const booking = await this.lockedLive(trx, bookingId);
          await this.recorder.recordRequest(trx, ctenant, booking, ask, cause, supplierCode, claim.claimedAt);
        });
        this.logger.info({ bookingId, cause }, "bookings.cancel_converted_to_request");
        return await this.answer(bookingId, 202, this.pendingCancellation(bookingId, ask, quote));
      }
      case "version_conflict":
        await this.releaseClaim(bookingId, claim.claimedAt);
        throw outcome.error;
      case "not_sent":
        await this.releaseClaim(bookingId, claim.claimedAt);
        throw unsentAnswer(outcome.error);
      case "unknown":
        throw await this.unknownOutcome(
          ctenant,
          bookingId,
          ask,
          outcome.error.code,
          outcome.error,
          claim.claimedAt,
        );
    }
  }

  /**
   * Cancel or release of the claimed booking's order through the engine, by the booking's source (OBE-136, see the
   * file header). What the engine throws (a row without a known source, a defect of the adapter) is no outcome: the
   * claim is released and the error goes on, as a DELETE that raised a defect before the engine was `not_sent` (its
   * claim released, the error answered as it was).
   */
  private async cancelOrRelease(
    tenant: RequestTenant,
    booking: BookingRow,
    orderId: string,
    operation: string,
    claimedAt: Date,
  ): Promise<CancelOrReleaseCallResult> {
    const context: CancelOrReleaseContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation,
      requestId: this.requestId(tenant),
      bookingId: booking.id,
      signal: NO_DEADLINE,
    };
    const query: CancelOrReleaseQuery = {
      supplierOrderRef: orderId,
      ownerOfficeId: booking.ownerOfficeId,
      queuingOfficeId: booking.queuingOfficeId,
    };
    try {
      return await this.engine.cancelOrRelease(context, { supplier: booking.supplier }, query);
    } catch (error) {
      await this.releaseClaim(booking.id, claimedAt);
      throw error;
    }
  }

  /**
   * The servicing row of the declaration of the booking's source (OBE-136, cancellation-mode.ts `servicedModeOf`), read
   * through the engine by the booking's `supplier`; `null` for a supplier without an adapter, which has no declaration
   * and so no capability: its cancellation is a request, and nothing is sent.
   */
  private servicingOf(booking: Pick<BookingRow, "supplier">): ServicingCapability | null {
    try {
      return this.engine.capabilitiesOf({ supplier: booking.supplier }).servicing;
    } catch (error) {
      if (error instanceof UnknownSourceError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * A cancellation whose outcome is not known (a DELETE without an answer, or a record step that failed after the
   * DELETE's `204`): the booking is flagged, the worker's check is queued after the commit, and the answer is the `504`
   * that the idempotency layer keeps with the booking (see the file header). Never throws itself: a flag that cannot be
   * written is logged, and the same `504` is answered.
   */
  private async unknownOutcome(
    tenant: CancellationTenant,
    bookingId: string,
    ask: CancellationAsk,
    reason: string,
    cause: unknown,
    claimedAt: Date,
  ): Promise<AppError> {
    try {
      await this.tx.run(async (trx) => {
        const booking = await this.lockedLive(trx, bookingId);
        const until = await this.recorder.recordUnknownOutcome(trx, tenant, booking, ask, reason, claimedAt);
        const job = cancellationCheckJob(tenant.tenantId, bookingId, until.getTime(), 1);
        afterCommit(trx, () => this.recorder.enqueue(this.bookingsQueue, job.name, job.data, job.opts));
      });
    } catch (error) {
      this.logger.error({ bookingId, err: error }, "bookings.cancellation_check_not_scheduled");
    }
    return cancellationTimeout(bookingId, cause);
  }

  /**
   * Ends the claim of a cancellation whose DELETE applied nothing (FIX-W31-OTA; `CancellationRepository.releaseClaim`,
   * this claim's marker only), so the ticketing claims go on at once. Never throws: a release that fails is logged,
   * and the marker holds the ticketing claims back until it is 5 minutes old.
   */
  private async releaseClaim(bookingId: string, claimedAt: Date): Promise<void> {
    try {
      await this.tx.run((trx) => this.repository.releaseClaim(trx, bookingId, claimedAt));
    } catch (error) {
      this.logger.error({ bookingId, err: error }, "bookings.cancel_claim_release_failed");
    }
  }

  /**
   * The checks of bookings.cancel on the booking as `trx` reads it (see the file header); `quoteVersion` given, the
   * claim's: the booking is locked first and must still be at the quote's version.
   */
  private async check(
    trx: TenantTransaction,
    tenant: RequestTenant,
    bookingId: string,
    ifMatch: string,
    quoteVersion: number | undefined,
  ): Promise<{ readonly row: BookingRow; readonly version: number }> {
    if (quoteVersion !== undefined && !(await this.repository.lock(trx, bookingId, true))) {
      // The claim skips a booking another claim or writer holds (OADR-0014 point 6), a transient answer.
      if ((await this.bookings.booking(trx, bookingId)) === undefined) {
        throw new AppError("NOT_FOUND");
      }
      throw bookingBusy();
    }
    const booking = await this.bookings.booking(trx, bookingId);
    if (booking === undefined || booking.environment !== tenant.environment) {
      throw new AppError("NOT_FOUND");
    }
    if (booking.status === "cancelled") {
      throw new AppError("BOOKING_ALREADY_CANCELLED");
    }
    if (!ifMatchSatisfied(ifMatch, booking.version)) {
      throw new AppError("PRECONDITION_FAILED", { details: { currentVersion: booking.version } });
    }
    const settings = await this.repository.settings(trx);
    if (!selfServiceCancellationOf(settings?.features)) {
      throw notCancellable("disabled_by_ota");
    }
    const state = cancellationStateOf(await this.repository.cancellationEvents(trx, bookingId));
    if (state.kind === "undecided" || state.kind === "requested") {
      throw cancellationPending();
    }
    // Another cancellation's DELETE in flight (FIX-W32-OTA, lead decision (1b) of 2026-10-28): its T1 bumped the
    // version, so a request with the new ETag would claim again and send a second DELETE.
    await this.refuseWhileClaimed(trx, bookingId);
    // An issuance in progress (FIX-W30-OTA): the staff cancellation's check. Before the quote (no Amadeus call for a
    // request refused anyway) and again under the claim's lock, which a ticketing claim also takes: the claim never
    // passes while an issuance holds a fresh claim, so no DELETE races it.
    await this.refuseWhileIssuing(trx, bookingId);
    // A ticketing request of the source between its write-ahead and its final status (OBE-156, canCancel's `pending`):
    // nobody cancels a booking that is being finalised. Before the quote and again under the claim's lock.
    if (booking.ticketingInFlight === true) {
      throw notCancellable("pending");
    }
    if (quoteVersion !== undefined && quoteVersion !== booking.version) {
      // The booking changed after the quote (a refresh stored new tickets): its estimate may be another.
      throw new AppError("PRECONDITION_FAILED", { details: { currentVersion: booking.version } });
    }
    return { row: booking, version: booking.version };
  }

  /**
   * `409 BOOKING_NOT_MODIFIABLE` (`ticketing_in_progress`) while the ticketing job or a staff issuance holds a fresh
   * claim of the booking (OBE-044, OADR-0014 point 6; `ticketingClaimFresh`): the check of every cancellation, the
   * customer's (FIX-W30-OTA) and the staff's (OBE-063).
   */
  private async refuseWhileIssuing(trx: TenantTransaction, bookingId: string): Promise<void> {
    const ticketing = await this.repository.ticketingClaim(trx, bookingId);
    if (ticketing !== undefined && ticketingClaimFresh(ticketing, this.clock.now())) {
      throw ticketingInProgress();
    }
  }

  /**
   * `409 BOOKING_NOT_MODIFIABLE` (`pending`, the answer of an undecided cancellation) while another cancellation's claim
   * is fresh (`bookings.cancellation_claimed_at`, FIX-W32-OTA, lead decision (1b) of 2026-10-28): its DELETE is in
   * flight and its outcome not recorded. The check of every cancellation, the customer's and the staff's, in T0 and
   * again in T1 under the booking's lock (read in a statement after it). A claim older than CANCELLATION_CLAIM_TTL_MS
   * (a request that stopped mid-DELETE) holds nothing back, as for the ticketing claims.
   */
  private async refuseWhileClaimed(trx: TenantTransaction, bookingId: string): Promise<void> {
    // The function bookings.quoteCancellation and canCancel show it with (FIX-W33-OTA).
    if (await cancellationClaimPendingOf(trx, bookingId, this.clock.now())) {
      throw cancellationPending();
    }
  }

  /** The booking locked `FOR NO KEY UPDATE` and still live; `409 BOOKING_ALREADY_CANCELLED` when it is not. */
  private async lockedLive(trx: TenantTransaction, bookingId: string): Promise<BookingRow> {
    if (!(await this.repository.lock(trx, bookingId))) {
      throw new AppError("NOT_FOUND");
    }
    const booking = await this.bookings.booking(trx, bookingId);
    if (booking === undefined) {
      throw new AppError("NOT_FOUND");
    }
    if (!LIVE_STATUSES.has(booking.status)) {
      throw new AppError("BOOKING_ALREADY_CANCELLED");
    }
    return booking;
  }

  /**
   * T2 after a DELETE Amadeus accepted, then the void of an authorisation or the capture of its kept amount (no
   * transaction open); the `200` answer.
   */
  private async recordDeleted(
    tenant: CancellationTenant,
    bookingId: string,
    ask: CancellationAsk,
    supplierRequestId: string | null,
    claimedAt: Date,
  ): Promise<CancelAnswer> {
    let recorded: RecordedCancellation;
    try {
      recorded = await this.tx.run(async (trx) => {
        if (!(await this.repository.lock(trx, bookingId))) {
          throw new AppError("NOT_FOUND");
        }
        return await this.recorder.recordCancelled(trx, tenant, bookingId, ask, {
          cause: "deleted",
          supplierRequestId,
          claimedAt,
        });
      });
    } catch (error) {
      if (isAppError(error) && error.code === "NOT_FOUND") {
        throw error;
      }
      // Amadeus cancelled the order, but T2 rolled back: the booking is still live and nothing of the money moved. It
      // is decided like a DELETE without an answer (OADR-0003 points 7 and 9): flagged, the worker's read finds the
      // order gone and records the cancellation with its money step, once; never a `500` the client would retry with
      // a stale `If-Match`.
      this.logger.error({ bookingId, err: error }, "bookings.cancel_record_failed");
      throw await this.unknownOutcome(tenant, bookingId, ask, "record_failed", error, claimedAt);
    }
    if (recorded.kind === "not_live") {
      throw new AppError("BOOKING_ALREADY_CANCELLED");
    }
    await this.recorder.settleAuthorisation(tenant, bookingId, recorded.money, "api");
    return await this.answer(bookingId, 200);
  }

  // ---- console.bookings.cancel (OBE-063) ---------------------------------------------------------------------------

  /**
   * Cancels the booking for OTA staff (see the file header, "A staff cancellation"); `audit` writes the console's staff
   * action in the record step's transaction. The caller answers the booking.
   */
  async cancelByStaff(
    bookingId: string,
    ifMatch: string,
    request: StaffCancelRequest,
    audit: (trx: TenantTransaction, record: StaffCancelRecord) => Promise<void>,
  ): Promise<StaffCancelOutcome> {
    const tenant = this.tenants.require();
    const requestedAt = this.clock.now();
    // 1. The checks without a lock: no Amadeus call for a request that is refused anyway.
    await this.tx.run((trx) => this.staffCheck(trx, tenant, bookingId, ifMatch, request, requestedAt, false));
    // 2. The order read again: its ticket states and flown segments recorded through the refresh, without its throttle.
    try {
      await this.customerBookings.refresh(tenant, bookingId, STAFF_CANCEL_OPERATION, {}, { throttleMs: 0 });
    } catch (error) {
      throw unsentAnswer(error);
    }
    const ctenant = await this.cancellationTenant(tenant, bookingId);
    const beforeOf = (checked: StaffClaim): StaffCancelRecord["before"] => ({
      status: checked.booking.status,
      version: checked.booking.version,
      amountPaid: checked.booking.amountPaid,
      refundMode: checked.ask.staff?.refundMode ?? "default",
    });
    // 3. The claim: the checks again under the booking's lock, then `version + 1` and the claim's marker; in
    // `request_only` mode the request to the airline instead, with the staff action, and no DELETE (FIX-W36-OTA).
    const claim = await this.tx.run(async (trx) => {
      const checked = await this.staffCheck(trx, tenant, bookingId, ifMatch, request, requestedAt, true);
      if (checked.ask.mode === "request_only") {
        await this.recorder.recordRequest(
          trx,
          ctenant,
          checked.booking,
          checked.ask,
          "request_only",
          null,
          null,
        );
        await audit(trx, {
          before: beforeOf(checked),
          ask: checked.ask,
          money: {
            refundStatus: requestRefundStatus(checked.ask.estimate),
            refund: null,
            voidPayment: null,
            capture: null,
          },
          ticketsVoided: false,
          cause: "request_only",
        });
        return { kind: "requested" as const };
      }
      const claimedAt = this.clock.now();
      await this.repository.claim(trx, bookingId, claimedAt);
      return { kind: "claimed" as const, ...checked, claimedAt };
    });
    if (claim.kind === "requested") {
      return { orderNotFound: false, requested: true };
    }
    const before = beforeOf(claim);
    // 4. Cancel or release through the engine (Flight Order Management DELETE for Amadeus), no transaction open.
    const outcome = await this.cancelOrRelease(
      tenant,
      claim.booking,
      claim.orderId,
      STAFF_CANCEL_OPERATION,
      claim.claimedAt,
    );
    switch (outcome.outcome) {
      case "cancelled":
      case "order_not_found": {
        const cause = outcome.outcome === "cancelled" ? "deleted" : "order_not_found";
        await this.recordStaffCancelled(ctenant, bookingId, claim.ask, before, {
          cause,
          supplierRequestId: outcome.outcome === "cancelled" ? outcome.call.supplierRequestId : null,
          claimedAt: claim.claimedAt,
          audit,
        });
        return { orderNotFound: cause === "order_not_found", requested: false };
      }
      case "refused":
        // The staff asked: nothing is handed to them as a request. The airline's refusal, with its supplier issue.
        this.logger.info({ bookingId, code: outcome.error.code }, "bookings.staff_cancel_refused");
        await this.releaseClaim(bookingId, claim.claimedAt);
        throw staffRefusalOf(outcome.error);
      case "version_conflict":
        await this.releaseClaim(bookingId, claim.claimedAt);
        throw outcome.error;
      case "not_sent":
        await this.releaseClaim(bookingId, claim.claimedAt);
        throw unsentAnswer(outcome.error);
      case "unknown":
        throw await this.unknownOutcome(
          ctenant,
          bookingId,
          claim.ask,
          outcome.error.code,
          outcome.error,
          claim.claimedAt,
        );
    }
  }

  /**
   * The checks of a staff cancellation on the booking as `trx` reads it, and its ask (see the file header); `lock`
   * claims the booking first (`FOR NO KEY UPDATE SKIP LOCKED`: a booking another claim or writer holds answers the
   * transient `503`).
   */
  private async staffCheck(
    trx: TenantTransaction,
    tenant: RequestTenant,
    bookingId: string,
    ifMatch: string,
    request: StaffCancelRequest,
    requestedAt: Date,
    lock: boolean,
  ): Promise<StaffClaim> {
    if (lock && !(await this.repository.lock(trx, bookingId, true))) {
      if ((await this.bookings.booking(trx, bookingId)) === undefined) {
        throw new AppError("NOT_FOUND");
      }
      throw bookingBusy();
    }
    const booking = await this.bookings.booking(trx, bookingId);
    if (booking === undefined || booking.environment !== tenant.environment) {
      throw new AppError("NOT_FOUND");
    }
    if (booking.status === "cancelled") {
      throw new AppError("BOOKING_ALREADY_CANCELLED");
    }
    if (!ifMatchSatisfied(ifMatch, booking.version)) {
      throw new AppError("PRECONDITION_FAILED", { details: { currentVersion: booking.version } });
    }
    const orderId = supplierOrderRefOf(booking);
    if (orderId === null || !LIVE_STATUSES.has(booking.status)) {
      throw new AppError("BOOKING_NOT_MODIFIABLE", {
        message: "The booking has no supplier order to cancel.",
        details: { status: booking.status },
      });
    }
    // An undecided cancellation is checked by the worker; a request waiting for the staff, the customer's or a staff
    // member's own, refuses a second one as bookings.cancel refuses it (lead decision (2c) of 2026-10-31, FIX-W37-OTA:
    // no second request to the airline, traveller e-mail or staff alert; until then such a request was finished here).
    const state = cancellationStateOf(await this.repository.cancellationEvents(trx, bookingId));
    if (state.kind === "undecided" || state.kind === "requested") {
      throw cancellationPending();
    }
    // Another cancellation's DELETE in flight, the customer's or the staff's (FIX-W32-OTA): never a second DELETE.
    await this.refuseWhileClaimed(trx, bookingId);
    // A staff issuance or the ticketing job holds a fresh claim (OBE-044): its capture and Flight Order Issue would race
    // the DELETE and the money step (an authorisation captured while it is voided), so the staff wait for its outcome.
    await this.refuseWhileIssuing(trx, bookingId);
    const children = await this.bookings.children(trx, bookingId);
    // The one departure rule of every cancellation, without the self-service window (allowed-actions.ts, FIX-W30-OTA):
    // the console's canCancel shows the same.
    if (cancelDepartureReasonOf(children.segments, this.clock.now(), STAFF_CANCEL_CUTOFF_MS) !== undefined) {
      throw new AppError("BOOKING_NOT_MODIFIABLE", {
        message: "A flight of this booking has departed: cancel the rest with the airline.",
        details: { reason: "flown" },
      });
    }
    const rows: PaymentRow[] = [];
    const inFlight = new Map<string, string>();
    for (const id of await this.bookings.paymentIdsOf(trx, bookingId)) {
      const row = await this.payments.payment(trx, id);
      if (row !== undefined) {
        rows.push(row);
        inFlight.set(row.id, await this.refunds.inFlightAmount(trx, row.id));
      }
    }
    const minorUnits = (await this.payments.currencyMinorUnits(trx, booking.currency)) ?? 2;
    const refund = staffRefundOf(
      moneyOf(rows, inFlight),
      request.refund,
      booking.currency,
      minorUnits,
      rows.some((row) => row.provider === AIRLINE_PROVIDER),
    );
    // The step by the quote's rule, in the OTA's time zone (lead decision (2c) of 2026-10-30, third batch): `release`
    // and `void` send the DELETE, `request_only` a request to the airline (see the file header).
    const settings = await this.repository.settings(trx);
    const step = staffStepOf({
      ticketingStatus: booking.ticketingStatus,
      tickets: children.tickets,
      timeZone: settings?.timeZone ?? "UTC",
      now: this.clock.now(),
      // The source's capability (OBE-136): by request or missing, the step is a request to the airline, no DELETE.
      servicing: this.servicingOf(booking),
      estimate: refund.estimate,
      minorUnits,
    });
    // A refund asked with a request to the airline (lead decision (2b) of 2026-10-31, FIX-W37-OTA): refused by the mode
    // the claim's check decides, which reads the tickets the refresh recorded (the checks without a lock run before the
    // refresh, whose tickets may give another mode); the claim's transaction then writes nothing and nothing is sent.
    const refusal = lock ? staffRequestRefundRefusalOf(step.mode, refund.mode) : undefined;
    if (refusal !== undefined) {
      throw refusal;
    }
    return {
      booking,
      orderId,
      ask: {
        mode: step.mode,
        reasonCode: request.reasonCode,
        comment: null,
        estimate: step.estimate,
        currency: booking.currency,
        actor: tenant.actor,
        requestedAt,
        staff: {
          reason: request.reason.trim(),
          refundMode: refund.mode,
          notifyCustomer: request.notifyCustomer !== false,
        },
      },
    };
  }

  /**
   * T2 of a staff cancellation whose order Amadeus cancelled or no longer has: the record step and the money step with
   * the console's staff action (`audit`) in one transaction, then the void or the capture of an authorisation (no
   * transaction open). A T2 that fails is decided like a DELETE without an answer, as a customer's.
   */
  private async recordStaffCancelled(
    tenant: CancellationTenant,
    bookingId: string,
    ask: CancellationAsk,
    before: StaffCancelRecord["before"],
    via: {
      readonly cause: Exclude<StaffCancelRecord["cause"], "request_only">;
      readonly supplierRequestId: string | null;
      /** The claim whose outcome this is. */
      readonly claimedAt: Date;
      readonly audit: (trx: TenantTransaction, record: StaffCancelRecord) => Promise<void>;
    },
  ): Promise<void> {
    let recorded: RecordedCancellation;
    try {
      recorded = await this.tx.run(async (trx) => {
        if (!(await this.repository.lock(trx, bookingId))) {
          throw new AppError("NOT_FOUND");
        }
        const result = await this.recorder.recordCancelled(trx, tenant, bookingId, ask, {
          cause: via.cause,
          supplierRequestId: via.supplierRequestId,
          claimedAt: via.claimedAt,
        });
        if (result.kind === "cancelled") {
          await via.audit(trx, {
            before,
            ask,
            money: result.money,
            ticketsVoided: result.ticketsVoided,
            cause: via.cause,
          });
        }
        return result;
      });
    } catch (error) {
      if (isAppError(error) && error.code === "NOT_FOUND") {
        throw error;
      }
      this.logger.error({ bookingId, err: error }, "bookings.staff_cancel_record_failed");
      throw await this.unknownOutcome(tenant, bookingId, ask, "record_failed", error, via.claimedAt);
    }
    if (recorded.kind === "not_live") {
      throw new AppError("BOOKING_ALREADY_CANCELLED");
    }
    await this.recorder.settleAuthorisation(tenant, bookingId, recorded.money, "api");
  }

  /** The cancellation of a booking handed to the staff (`202`). */
  private pendingCancellation(
    bookingId: string,
    ask: CancellationAsk,
    quote: CancellationQuote,
  ): Cancellation {
    return {
      bookingId,
      status: "pending",
      requestedAt: ask.requestedAt.toISOString(),
      cancelledAt: null,
      cancelledBy: "customer",
      reasonCode: ask.reasonCode as CancellationReasonCode,
      comment: ask.comment,
      ticketsVoided: false,
      estimatedRefund: quote.estimatedRefund,
      refund: null,
      refundStatus: requestRefundStatus(ask.estimate),
    };
  }

  /**
   * The answer: the booking in customer scope and its cancellation, as bookings.get shows it (bookings.mapper.ts
   * `cancellationOf`: the same block, whichever asks); `fallback` only when the booking shows none (a request the
   * staff settled in the meantime).
   */
  private async answer(bookingId: string, status: 200 | 202, fallback?: Cancellation): Promise<CancelAnswer> {
    const booking: Booking = await this.customerBookings.get(bookingId, { refresh: false });
    const cancellation = booking.cancellation ?? fallback;
    if (cancellation === undefined || cancellation === null) {
      throw new Error("a cancelled booking shows no cancellation");
    }
    return {
      status,
      result: { cancellation, booking: { ...booking, cancellation } },
      version: booking.version,
    };
  }

  // ---- Replays of a 504 (CancelBookingIdempotencyHooks) -------------------------------------------------------------

  /**
   * The answer of a same-key retry of a `504 SUPPLIER_TIMEOUT`, from the booking's state (never an Amadeus call):
   * the same `504` while the worker has not decided, then the final answer (see the file header).
   */
  async replay(record: IdempotencyRecord): Promise<IdempotencyResponse | undefined> {
    if (record.resource?.type !== "booking" || record.response.status !== 504) {
      return undefined;
    }
    const bookingId = record.resource.id;
    const decided = await this.decideReplay(bookingId, "customer");
    if (decided === undefined) {
      return undefined;
    }
    if (decided.kind === "undecided") {
      return replayedTimeout(record.response);
    }
    if (decided.kind === "error") {
      return this.errorReplay(decided.error);
    }
    const answer = await this.answer(bookingId, 200);
    this.logger.info({ bookingId }, "bookings.cancel_replayed");
    return {
      status: 200,
      headers: { etag: bookingEtagOf(answer.version), "cache-control": CANCELLATION_CACHE_CONTROL },
      setCookie: [],
      body: answer.result,
    };
  }

  /**
   * Where the cancellation of a stored `504` stands, from the booking of the request's environment (never an Amadeus
   * call): `undecided` while the worker has not decided; `cancelled` once a cancellation of `cancelledBy` (the
   * customer's bookings.cancel, the staff's console.bookings.cancel) recorded it after the flag; else the final error.
   * `undefined` for a booking of another environment or none.
   */
  async decideReplay(
    bookingId: string,
    cancelledBy: "customer" | "staff",
  ): Promise<ReplayDecision | undefined> {
    const tenant = this.tenants.require();
    return await this.tx.run(async (trx): Promise<ReplayDecision | undefined> => {
      const booking = await this.bookings.booking(trx, bookingId);
      if (booking === undefined || booking.environment !== tenant.environment) {
        return undefined;
      }
      const events = await this.repository.cancellationEvents(trx, bookingId);
      const flagged = events.findIndex((event) => event.type === CANCELLATION_EVENTS.timeout);
      if (booking.status === "cancelled") {
        const cancelled = await this.repository.cancelledEvent(trx, bookingId);
        const ours =
          cancelled !== undefined &&
          isRecord(cancelled.data) &&
          cancelled.data["cancelledBy"] === cancelledBy &&
          (flagged < 0 || cancelled.createdAt.getTime() >= (events[flagged]?.createdAt.getTime() ?? 0));
        return ours
          ? { kind: "cancelled" }
          : { kind: "error", error: new AppError("BOOKING_ALREADY_CANCELLED") };
      }
      const state = cancellationStateOf(events);
      if (state.kind === "not_applied") {
        return { kind: "error", error: cancellationNotApplied(bookingId) };
      }
      return { kind: "undecided" };
    });
  }

  /** The stored answer of a replay that ends in `error` (`Cache-Control: no-store`). */
  errorReplay(error: AppError): IdempotencyResponse {
    const tenant = this.tenants.require();
    const { status, body } = toErrorEnvelope(error, this.requestId(tenant), {
      exposeSupplier: this.requestContext.isConsoleScope(),
    });
    return { status, headers: { "cache-control": "no-store" }, setCookie: [], body };
  }

  // ---- Shared ------------------------------------------------------------------------------------------------------

  /**
   * The CancellationTenant of a request about one booking, with its source (OBE-154): OBE-148's helper with the row's
   * supplier, asked here, before the caller's next transaction and outside any.
   */
  private async cancellationTenant(tenant: RequestTenant, bookingId: string): Promise<CancellationTenant> {
    return {
      tenantId: tenant.tenantId,
      key: tenant.key,
      environment: tenant.environment,
      requestId: this.requestId(tenant),
      velexisSource: await velexisSourceById(this.tx, this.platform, tenant.tenantId, bookingId),
    };
  }

  private requestId(tenant: RequestTenant): string {
    return this.tenants.requestId() ?? tenant.requestId;
  }

  /** The key of the booking's quote, or `undefined` when an id cannot be a key part (the cache is then skipped). */
  private keyOf(tenant: RequestTenant, bookingId: string): RedisKey | undefined {
    try {
      return redisKeys.cxq(tenant.tenantId, tenant.environment, bookingId);
    } catch (error) {
      if (error instanceof TypeError) {
        return undefined;
      }
      throw error;
    }
  }

  /** The cached quote, or `undefined` for a miss, an unreadable entry or a Redis that does not answer. */
  private async readCache(tenant: RequestTenant, bookingId: string): Promise<CachedQuote | undefined> {
    const key = this.keyOf(tenant, bookingId);
    if (key === undefined || REDIS_DOWN.has(this.redis.status)) {
      return undefined;
    }
    let raw: string | null;
    try {
      raw = await this.redis.get(key.key);
    } catch {
      return undefined; // The connection logs the outage (redis.module.ts); the quote is computed again.
    }
    return raw === null ? undefined : decodeCachedQuote(raw, bookingId);
  }

  /** Caches a quote for 10 minutes; Redis errors are ignored (bookings.cancel then computes it again). */
  private async writeCache(tenant: RequestTenant, bookingId: string, cached: CachedQuote): Promise<void> {
    const key = this.keyOf(tenant, bookingId);
    if (key === undefined || REDIS_DOWN.has(this.redis.status)) {
      return;
    }
    try {
      await this.redis.set(key.key, JSON.stringify(cached), "EX", key.ttlSeconds);
    } catch {
      // Not cached this time.
    }
  }
}

/**
 * The idempotency hooks of bookings.cancel (OBE-014 hooks, as checkout.complete's of OBE-043): a `504
 * SUPPLIER_TIMEOUT` is linked to its booking and kept, and its same-key replays are answered from the booking
 * (`CancellationService.replay`).
 */
@Injectable()
@IdempotencyHooksFor(["cancelBooking"])
export class CancelBookingIdempotencyHooks implements IdempotencyHooks {
  constructor(private readonly cancellations: CancellationService) {}

  resourceOf(response: IdempotencyResponse): IdempotencyResource | undefined {
    return pendingBookingOf(response);
  }

  resolveReplay(record: IdempotencyRecord): Promise<IdempotencyResponse | undefined> {
    return this.cancellations.replay(record);
  }
}

// ---- The worker's check after a DELETE without an answer --------------------------------------------------------------

/** The payload of `booking.cancellation_check`: the tenant and the booking, nothing else (ADR-0009). */
export interface CancellationCheckJobData {
  readonly tenantId: string;
  readonly bookingId: string;
}

/** The payload of a `booking.cancellation_check` job, or `undefined` when it is not one (extra fields included). */
export function parseCancellationCheckJobData(data: unknown): CancellationCheckJobData | undefined {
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
 * The `run`-th check of a flag of a booking: job id `booking.cancellation_check:<bkg_…>:<deadline>-<run>` (three
 * parts, as BullMQ wants a custom id with `:`; `<deadline>` is the flag's deadline in epoch milliseconds, so a later
 * flag of the same booking starts a chain of its own while BullMQ still keeps the jobs of the earlier one), the first
 * 30 s after the DELETE, the next ones a minute apart.
 */
export function cancellationCheckJob(
  tenantId: string,
  bookingId: string,
  deadlineMs: number,
  run: number,
): {
  readonly name: string;
  readonly data: CancellationCheckJobData;
  readonly opts: { readonly jobId: string; readonly delay: number };
} {
  return {
    name: CANCELLATION_CHECK_JOB,
    data: { tenantId, bookingId },
    opts: {
      jobId: `${CANCELLATION_CHECK_JOB}:${bookingId}:${deadlineMs}-${run}`,
      delay: run === 1 ? CANCELLATION_CHECK_FIRST_DELAY_MS : CANCELLATION_CHECK_INTERVAL_MS,
    },
  };
}

/** The flag deadline and the run of a check job from its id (`{0, 1}` when it cannot be read). */
export function checkRunOf(job: Pick<Job, "id">): { readonly deadlineMs: number; readonly run: number } {
  const match = /:(\d{1,15})-(\d{1,4})$/.exec(String(job.id ?? ""));
  return match === null ? { deadlineMs: 0, run: 1 } : { deadlineMs: Number(match[1]), run: Number(match[2]) };
}

/** The runs of one flag's chain at most: a booking another transaction keeps holding is not checked for ever. */
export const CANCELLATION_CHECK_MAX_RUNS = 30;

/** The tenant statuses whose cancellations are checked (as the reconciliation's, OADR-0014 point 4). */
const CHECK_TENANT_STATUSES: readonly TenantStatus[] = Object.freeze(["active", "suspended"]);

/** What a finished `booking.cancellation_check` job returns (BullMQ keeps it with the job). */
export interface CancellationCheckResult {
  readonly tenantId: string;
  readonly bookingId: string;
  readonly outcome:
    | "cancelled"
    | "not_applied"
    | "manual_review"
    | "rescheduled"
    | "gave_up"
    | "nothing_to_check"
    | "tenant_skipped";
}

/** What the claim of a check read. */
type CheckClaim =
  | { readonly kind: "busy" }
  | { readonly kind: "nothing" }
  | {
      readonly kind: "claimed";
      readonly booking: BookingRow;
      readonly orderId: string;
      readonly flag: CancellationFlag;
      /** The staff's part of a staff cancellation's flag, with its actor; `undefined` for a customer's. */
      readonly staff: ReturnType<typeof staffCancellationOf>;
    };

const STAFF_REFUND_MODES: readonly StaffRefundMode[] = ["default", "none", "full", "amount"];

/**
 * The staff's part of a cancellation flag's data (a staff cancellation's `booking.cancellation_timeout`, see the file
 * header) and the staff member or console key who asked, or `undefined` for a customer's flag or data that cannot be
 * read.
 */
export function staffCancellationOf(
  data: unknown,
): { readonly staff: StaffCancellation; readonly actor: ContextActor } | undefined {
  if (!isRecord(data) || data["cancelledBy"] !== "staff" || !isRecord(data["staff"])) {
    return undefined;
  }
  const staff = data["staff"];
  const reason = staff["reason"];
  const refundMode = STAFF_REFUND_MODES.find((mode) => mode === staff["refundMode"]);
  const notifyCustomer = staff["notifyCustomer"];
  if (typeof reason !== "string" || refundMode === undefined || typeof notifyCustomer !== "boolean") {
    return undefined;
  }
  const actor = isRecord(data["actor"]) ? data["actor"] : {};
  const type = actor["type"] === "staff" || actor["type"] === "api_key" ? actor["type"] : "system";
  return { staff: { reason, refundMode, notifyCustomer }, actor: { type, id: text(actor["id"]) ?? null } };
}

/** How the order read of a check ended. */
type OrderState =
  | { readonly kind: "cancelled"; readonly supplierRequestId: string | null }
  | { readonly kind: "active"; readonly supplierRequestId: string | null }
  | { readonly kind: "unreadable"; readonly code: string };

/** Whether every segment of every offer of an order's `data` is `CANCELLED` (and there is at least one). */
export function orderCancelled(data: unknown): boolean {
  const statuses = (isRecord(data) ? records(data["flightOffers"]) : []).flatMap((offer) =>
    records(offer["itineraries"]).flatMap((itinerary) =>
      records(itinerary["segments"]).map((segment) => segment["bookingStatus"]),
    ),
  );
  return statuses.length > 0 && statuses.every((status) => status === "CANCELLED");
}

/**
 * `booking.cancellation_check` (worker only; reconcile.processor.ts hands the jobs of `ota-bookings` over): decides a
 * cancellation whose DELETE got no answer (see the file header).
 */
@Injectable()
export class CancellationChecks {
  constructor(
    private readonly tx: TenantTx,
    private readonly bookings: BookingsRepository,
    private readonly repository: CancellationRepository,
    private readonly recorder: CancellationRecorder,
    private readonly engine: SupplyEngine,
    private readonly cache: PlatformCache,
    private readonly tenants: TenantContext,
    @InjectQueue(OTA_QUEUE.bookings) private readonly queue: Queue,
    private readonly clock: Clock,
    @InjectPinoLogger(CancellationChecks.name) private readonly logger: PinoLogger,
  ) {}

  /** One job (the payload checked first: exactly the two ids, else it fails at once with `UnrecoverableError`). */
  async process(job: Job): Promise<CancellationCheckResult> {
    const data = parseCancellationCheckJobData(job.data);
    if (data === undefined) {
      this.logger.error({ queue: job.queueName, jobId: job.id }, "bookings.cancellation_check_job_invalid");
      throw new UnrecoverableError("the job is not booking.cancellation_check {tenantId, bookingId}");
    }
    const tenant = await this.cache.tenantById(data.tenantId);
    if (tenant === null || !CHECK_TENANT_STATUSES.includes(tenant.status)) {
      return { ...data, outcome: "tenant_skipped" };
    }
    const requestId = jobRequestId(job);
    const outcome = await this.tenants.run({ ...jobTenant(tenant, job), requestId }, () =>
      this.check(tenant, data.bookingId, requestId, checkRunOf(job)),
    );
    return { ...data, outcome };
  }

  /** One check of a booking (see the file header). */
  async check(
    tenant: PlatformTenant,
    bookingId: string,
    requestId: string,
    chain: { readonly deadlineMs: number; readonly run: number },
  ): Promise<CancellationCheckResult["outcome"]> {
    const claim = await this.tx.run(async (trx): Promise<CheckClaim> => {
      if (!(await this.repository.lock(trx, bookingId, true))) {
        return { kind: "busy" };
      }
      const booking = await this.bookings.booking(trx, bookingId);
      const orderId = booking === undefined ? null : supplierOrderRefOf(booking);
      if (booking === undefined || !LIVE_STATUSES.has(booking.status) || orderId === null) {
        return { kind: "nothing" };
      }
      const events = await this.repository.cancellationEvents(trx, bookingId);
      const state = cancellationStateOf(events);
      return state.kind === "undecided"
        ? {
            kind: "claimed",
            booking,
            orderId,
            flag: state.flag,
            // The flag cancellationStateOf read: the newest one.
            staff: staffCancellationOf(
              events.find((event) => event.type === CANCELLATION_EVENTS.timeout)?.data,
            ),
          }
        : { kind: "nothing" };
    });
    if (claim.kind === "nothing") {
      return "nothing_to_check";
    }
    if (claim.kind === "busy") {
      return await this.reschedule(tenant, bookingId, chain);
    }
    const { booking, flag } = claim;
    const environment = booking.environment === "live" ? "live" : "test";
    const ctenant: CancellationTenant = {
      tenantId: tenant.id,
      key: tenant.key,
      environment,
      requestId,
      // OBE-154: OBE-148's helper with the row's supplier, after the claim's transaction.
      velexisSource: await velexisSourceOf(this.cache, tenant.id, booking),
    };
    const order = await this.readOrder(ctenant, booking, claim.orderId);
    const now = this.clock.now();
    if (order.kind === "unreadable") {
      if (now.getTime() < Date.parse(flag.until)) {
        return await this.reschedule(tenant, bookingId, {
          deadlineMs: Date.parse(flag.until),
          run: chain.run,
        });
      }
      await this.tx.run(async (trx) => {
        if (await this.stillUndecided(trx, bookingId)) {
          const current = await this.bookings.booking(trx, bookingId);
          if (current !== undefined) {
            await this.recorder.recordManualReview(trx, ctenant, current, order.code);
          }
        }
      });
      return "manual_review";
    }
    if (order.kind === "active") {
      await this.tx.run(async (trx) => {
        if (await this.stillUndecided(trx, bookingId)) {
          const current = await this.bookings.booking(trx, bookingId);
          if (current !== undefined) {
            await this.recorder.recordNotApplied(trx, ctenant, current, order.supplierRequestId);
          }
        }
      });
      return "not_applied";
    }
    const ask: CancellationAsk = {
      mode: flag.mode,
      reasonCode: flag.reasonCode,
      comment: flag.comment,
      estimate: flag.estimate,
      currency: flag.currency,
      actor: claim.staff?.actor ?? flag.actor,
      requestedAt: new Date(flag.requestedAt),
      staff: claim.staff?.staff,
    };
    const recorded = await this.tx.run(async (trx) => {
      if (!(await this.stillUndecided(trx, bookingId))) {
        return undefined;
      }
      return await this.recorder.recordCancelled(trx, ctenant, bookingId, ask, {
        cause: "checked",
        supplierRequestId: order.supplierRequestId,
        // The flag ended the claim of its request (FIX-W31-OTA): no marker of the check's own to clear.
        claimedAt: null,
      });
    });
    if (recorded?.kind === "cancelled") {
      await this.recorder.settleAuthorisation(ctenant, bookingId, recorded.money, "system");
    }
    return recorded?.kind === "cancelled" ? "cancelled" : "nothing_to_check";
  }

  /** Locks the booking (waiting) and answers whether it is still live with an undecided flag. */
  private async stillUndecided(trx: TenantTransaction, bookingId: string): Promise<boolean> {
    if (!(await this.repository.lock(trx, bookingId))) {
      return false;
    }
    const booking = await this.bookings.booking(trx, bookingId);
    return (
      booking !== undefined &&
      LIVE_STATUSES.has(booking.status) &&
      cancellationStateOf(await this.repository.cancellationEvents(trx, bookingId)).kind === "undecided"
    );
  }

  /**
   * Read order through the engine (OBE-134's action; OBE-136, its step 4), by the booking's source, no transaction
   * open: Flight Order Management GET for Amadeus. `order` decides by its `cancelled`, the supplier's reading of every
   * segment cancelled, as `orderCancelled` decided it before; `not_found` is an order the DELETE that got no answer
   * cancelled; `unavailable`, or what the engine throws (a row without a known source, a defect), leaves the flag
   * undecided.
   */
  private async readOrder(
    tenant: CancellationTenant,
    booking: BookingRow,
    orderId: string,
  ): Promise<OrderState> {
    const context: ReadOrderContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: CANCELLATION_CHECK_OPERATION,
      requestId: tenant.requestId,
      bookingId: booking.id,
      signal: NO_DEADLINE,
    };
    let answer: ReadOrderCallResult;
    try {
      answer = await this.engine.readOrder(
        context,
        { supplier: booking.supplier },
        {
          supplierOrderRef: orderId,
          ownerOfficeId: booking.ownerOfficeId,
          queuingOfficeId: booking.queuingOfficeId,
          include: [],
          fareRules: [],
        },
      );
    } catch (error) {
      return this.unreadable(booking.id, error);
    }
    if (answer.outcome === "order") {
      const supplierRequestId = answer.call.supplierRequestId;
      return answer.cancelled
        ? { kind: "cancelled", supplierRequestId }
        : { kind: "active", supplierRequestId };
    }
    if (answer.outcome === "not_found") {
      // The order is gone: the DELETE that got no answer cancelled it.
      return { kind: "cancelled", supplierRequestId: null };
    }
    return this.unreadable(booking.id, answer.error);
  }

  /** A read that failed: logged with its code, the flag left undecided. */
  private unreadable(bookingId: string, error: unknown): OrderState {
    const code = isAppError(error) ? error.code : "INTERNAL_ERROR";
    this.logger.warn({ bookingId, code, err: error }, "bookings.cancellation_check_read_failed");
    return { kind: "unreadable", code };
  }

  /** Queues the next check of the chain a minute later, up to CANCELLATION_CHECK_MAX_RUNS runs. */
  private async reschedule(
    tenant: PlatformTenant,
    bookingId: string,
    chain: { readonly deadlineMs: number; readonly run: number },
  ): Promise<CancellationCheckResult["outcome"]> {
    if (chain.run >= CANCELLATION_CHECK_MAX_RUNS) {
      this.logger.warn(
        { tenantId: tenant.id, bookingId, run: chain.run },
        "bookings.cancellation_check_gave_up",
      );
      return "gave_up";
    }
    const job = cancellationCheckJob(tenant.id, bookingId, chain.deadlineMs, chain.run + 1);
    await this.recorder.enqueue(this.queue, job.name, job.data, job.opts);
    return "rescheduled";
  }
}
