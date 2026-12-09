# OADR-0008: Ticketing policy: automatic and manual issuance

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** OTA backend tech lead. Decided during planning; revisit when pay-later holds are requested, when the queuing office time zone is stored with the offices, or after the first month of live ticketing data.
**Revisions:** 2026-12-01 (OBE-175; [OADR-0020](0020-suppliers-paid-from-a-balance.md) item 9): for a source paid from a supplier balance, a rejected, balance-refused or unknown ticketing answer opens a case without a re-send, in place of the retry schedule of point 4 (still proposed, until OBE-171 to OBE-173 build it), and a watch alerts staff daily about captured money without a ticket N minutes after the capture (accepted with the owner's go for wave 77); an Amadeus booking keeps points 4 to 6 (dated note under point 6). 2026-12-09 (OBE-144; [OADR-0019](0019-supplier-ingestion-engine-and-adapters.md) open question 2, confirmed by the owner on 2026-12-09): for a source paid from a supplier balance the policies of point 1 apply by capability: `manual_review` gets none of its content and `issue_at_booking` runs as `issue_after_payment`; a source paid by the agency keeps point 1 as it is (dated note under point 1).

## Context

`storefront_settings.ticketing_policy` offers `issue_at_booking`, `issue_after_payment` and `manual_review`; `payment_timing` offers `authorize_before_booking`, `capture_before_booking` and `pay_later`. The contract describes the retry job for failed issuance "until the ticketing deadline", staff notifications, `manual_review` leaving the authorisation for staff, and `DELAY_TO_CANCEL` agreements for pay-later. [ADR-0011](../../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md) forces `issue = true` for airline-card bookings. Stripe authorisations expire after about 7 days. The deadline must be computed from `lastTicketingDate` "in the office time zone", which the platform does not store.

## Decision

1. **Policies in the MVP.**

   | Policy | Meaning | Default |
   |---|---|---|
   | `issue_after_payment` | Create the order without tickets, capture, then issue in the same request | **yes** |
   | `issue_at_booking` | Create the order with `issue=true`, then capture | |
   | `manual_review` | Create the order without tickets, keep the authorisation; staff issue from the console (which captures first) | |

   Airline-card bookings and offers with `instantTicketingRequired` always use `issue=true`, whatever the policy.

   **2026-12-09 (OBE-144; [OADR-0019](0019-supplier-ingestion-engine-and-adapters.md) open question 2, confirmed by the owner on 2026-12-09; [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §4.9, its last bullet, plan key BM3-03).** For a source paid from a supplier balance (its adapter declares the ticketing capability `payment: supplier_balance`; by capability, never by a supplier's name) the policies above apply by that capability, as one pure rule decides (`ota/backend/src/supply/engine/ticketing-policy.ts`): an OTA on `manual_review` gets none of the source's content: the source is left out of the search at the engine's pre-action point, with no adapter call, and its `flight_search_sources` row says `skipped` with the reason `ticketing_policy`; checkout.complete refuses a checkout of the source before the claim and any supplier call, with `422 UNPROCESSABLE` and the neutral `details.reason` `offer_not_bookable` (the lead's ruling S16), so no order of the source waits for staff while the supplier's balance and the traveller's authorisation are both at stake. `issue_at_booking` runs as `issue_after_payment` for such a source: the order is created without `issue=true` and ticketing is requested after the capture, so the supplier's balance never pays a ticket before the traveller's money is captured. `issue_after_payment` is unchanged, and so is the line above on `instantTicketingRequired`. This is the exception to OADR-0019 items 2 and 3 ("one flow" and "all enabled suppliers") that the owner confirmed on 2026-12-09. A source paid by the agency (Amadeus) keeps every policy of the table as it is. The OTA admin's ticketing policy field carries a static, neutral note that says this. The note's form follows the dated notes of [OADR-0003](0003-booking-orchestration-and-supplier-timeout-recovery.md).
2. **Payment timing** is `authorize_before_booking` only. `capture_before_booking` (charging before an order exists) and `pay_later` (holds with `DELAY_TO_CANCEL`) are refused by the settings API (`422 UNPROCESSABLE`) until a later decision.
3. **Deadline.** `ticketing_deadline_at` = the start (00:00) of `lastTicketingDate` in the OTA's `storefront_settings.time_zone`, or the order's `ticketingAgreement.dateTime` if earlier. Using the start of the day is an early, safe reading while the office time zone is unknown.
4. **Retry schedule** after a failed issuance: +5 min, +15 min, +1 h, then every 2 h; at most 8 attempts; never after `ticketing_deadline_at − 2 h`. Each attempt starts with a Flight Order Management GET so a ticket issued by an earlier timed-out call is recorded rather than issued twice. Failures for payment reasons are not retried.
5. **Giving up** sets `ticketing_next_attempt_at = NULL`, alerts staff (`staff.ticketing_failed` to `ops_alert_email` or the owners) and tells the traveller (`booking.ticketing_delayed`). Staff issue or cancel from the console. The worker never cancels automatically.
6. **Authorisation watch.** A daily job alerts staff about authorised, uncaptured Stripe payments older than 5 days, so `manual_review` bookings are issued (and captured) before the authorisation lapses.

   2026-12-01 (OBE-175; [OADR-0020](0020-suppliers-paid-from-a-balance.md) item 9, the waiting note of its list "Notes that wait for a decision"): a source paid from a supplier balance is one whose adapter declares that it tickets later and is paid from a supplier balance (by capability, never by a supplier's name; [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) A34). For such a source, a rejected, balance-refused or unknown ticketing answer opens a case without a re-send, in place of the retry schedule of point 4. That half is still proposed: OADR-0020 item 9 leaves which answers open a case proposed until OBE-171 to OBE-173 build it. The second half is a watch beside this point's: the schedule `supply.paid_unticketed_watch` (every 5 minutes, [architecture](../architecture.md) §6; the pattern is Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it; 2026-12-01: accepted with the owner's go for wave 78) marks a booking of such a source that holds captured money without a ticket N minutes after the capture as an open case (OBE-168's `SupplierOrdersRepository.markOpenCase`, the one writer of the mark) and alerts staff about it once per UTC day while the booking has no ticket and the payment is not refunded; the worker's readiness reports the age of the oldest open case, and the on-VM check alerts above H. N (30 minutes) and H (24 hours) are named constants until the owner sets them (plan §8; OADR-0020 item 7, proposed). The watch after N minutes and the daily alert are Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30 (ADR-0030 item 26). An Amadeus booking keeps points 4 to 6 as written: Amadeus tickets in its answer and is paid by the agency, so the watch never marks it.
7. **Capture failure after the order** (rare: authorisation expired or revoked): booking `confirmed`, `ticketing_status = manual_review`, `payment.capture_retry` once after 10 minutes, then staff.
8. **Suspended tenants**: issuance retries and booking sync continue for paid bookings ([PADR-0014](../../../platform/docs/adr/0014-tenant-suspension-and-resume.md)).

## Consequences

### Positive

- The default never issues a ticket that is not paid, and never captures money without an order.
- Retries are bounded and visible; staff know exactly when they must act.
- No double issuance after timeouts.

### Negative

- No pay-later holds in the MVP, which some OTAs use for group or corporate sales.
- The deadline reading can be up to a day early for offices far from the OTA's time zone; staff may see alerts earlier than strictly necessary.
- `issue_at_booking` issues before capture; a capture failure then leaves the OTA exposed for that booking (staff alerted).

### Follow-ups

- Store the office time zone with `amadeus_offices` (platform) and use it for the deadline.
- Pay-later holds with `DELAY_TO_CANCEL` and reminder e-mails, after launch.

## Alternatives considered

- **`issue_at_booking` by default.** Fewer Amadeus calls, but issues before the money is captured.
- **Unbounded retries until the deadline.** Can hammer Amadeus for days on a permanent error.
- **Automatic cancellation at the deadline.** Takes a commercial decision that belongs to staff; the airline's own time limit already cancels unticketed PNRs.

## References

- `storefront_settings`, `bookings` ticketing columns in [`tenant.sql`](../../../docs/velexis-sdk/db/tenant.sql), [db README §2.1, §6](../../../docs/velexis-sdk/db/README.md)
- Contract `checkout.complete`, `console.bookings.issue`, `bookings.getTicketingStatus` in the [OpenAPI document](../../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml)
- [ADR-0011](../../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md), [`../flows/ticketing-and-documents.md`](../flows/ticketing-and-documents.md), [OADR-0003](0003-booking-orchestration-and-supplier-timeout-recovery.md)
