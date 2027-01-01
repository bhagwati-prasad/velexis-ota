# Booking orchestration

This document describes how the OTA backend turns a paid checkout into an Amadeus order and tickets, for both payment methods: Stripe on the hosted storefront and the card passed to the airline through Amadeus. It shows the two booking sequences, the recovery when Amadeus does not answer in time (`SUPPLIER_TIMEOUT`), and how idempotency makes retries safe from the browser to Amadeus and Stripe. The contract's `checkout.complete` description in the [OpenAPI document](../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml) stays the reference for request and response details; this page fixes how the backend implements it.

Related: [`architecture.md`](architecture.md), [OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) (orchestration and recovery), [OADR-0004](adr/0004-airline-card-data-handling.md) (airline card), [OADR-0008](adr/0008-ticketing-policy.md) (ticketing), [OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md) (Stripe), detailed flows [`flows/checkout-stripe.md`](flows/checkout-stripe.md) and [`flows/checkout-airline-card.md`](flows/checkout-airline-card.md), [MVP architecture flow (b)](../../docs/mvp/architecture.md#b-storefront-search--price--checkout--payment--order-and-issue--confirmation).

## 1. The orchestration in five steps

Every booking, whatever the payment method, goes through the same steps in `bookings/booking-orchestrator.service.ts`. No database transaction stays open across an Amadeus or Stripe call, and a transaction that locks several of a checkout, a booking, a payment and a refund locks them in that order: the **checkout, then the booking, then the payment, then the refund** ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 11, lead decisions of 2026-10-21, §1.1). A foreign-key lock counts as a lock of the parent: a transaction that only writes a row referencing a booking or a payment (an outbox alert, a booking or payment event, a refund) takes that parent's `FOR KEY SHARE` in the parent's place in the order, as the row's foreign key takes it anyway.

| Step | Transaction | Does |
|---|---|---|
| 1. **Claim** | T1 | Lock the checkout (`SELECT … FOR UPDATE`), check status, expiry, completeness and payment state, then insert the `bookings` row with `status = pending`, a new `reference`, `create_order_started_at = now()` and the amounts copied from the checkout. `bookings.checkout_id` is `UNIQUE`, so a second claim for the same checkout fails: Flight Create Orders runs **at most once per checkout**. Commit. |
| 2. **Call** | none + T1b | Flight Offers Price when a re-price is needed; then, under the booking's lock (T1b, `recordSending`), the booking must still be `pending` and undecided, and it records what is sent: `issue_requested` and, after an accepted re-price, the priced offer sent with its amounts (lead decision of 2026-10-21, third batch: a process that dies after the send leaves a booking that is captured for the order's total). Then Flight Create Orders. The remark `VELEXIS <reference>` goes into `remarks.general`, and the order is queued to the tenant's booking queue (`automatedProcess`) so it can be found again ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)). |
| 2b. **Check payable** | none + T2b on failure | Since OBE-142: between the created order and the record step, the ingestion engine's Check payable (`SupplyEngine.checkPayable`) asks the booking's source whether the created order may be paid now. Only `payable` goes on to steps 3 to 5. The Amadeus adapter answers `payable` from the created order, without a request or a `supplier_requests` row. Any other outcome records, captures and voids nothing: see below. 2027-01-01 (OBE-170): the three refusals release the order (the source's Cancel or release) and void the hold; a source paid from a supplier balance is asked with the stored expected debit and the time asked, and its `payable` is stored on its order row in T2 (§10). |
| 3. **Record** | T2 | Store the order: `bookings` (`confirmed`, or `ticketed` if tickets came back), children, redacted `order_snapshot`, `booking_events`, guest token, checkout `completed`, notification outbox rows. Commit. Since OBE-127 the record step (`bookings/order-recorder.ts`) takes the neutral order of `supply/interface/orders.ts`: the adapter reads the supplier's answer and redacts it (for Amadeus, `neutralOrderOf` in `supply/adapters/amadeus/order-reader.ts`, which also holds `readCreatedOrder`), and the record step stores the supplier's order reference (`supplier_order_ref`, and `amadeus_order_id` for an Amadeus booking), the snapshot and the pay-by time (`ticketing_deadline_at`) as given, reading no supplier field. An order without a record locator is recorded. The files `orders.ts` and `order-reader.ts`, the name `neutralOrderOf`, the neutral order's members and their forms, and the write of `amadeus_order_id` for an Amadeus booking only are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"), except the write of `amadeus_order_id` for an Amadeus booking only: 2026-11-29: not settled by the owner's go for wave 75; the test of a supplier's name stays for the owner (plan §4.2). |
| 4. **Money** | none + T3 | Stripe: capture the authorisation (`issue_at_booking`, `issue_after_payment`). Airline card: nothing to do, the airline charges the card. |
| 5. **Issue** | none + T4 | `issue_after_payment`: Flight Order Issue, then store tickets. A failure leaves the booking `confirmed` with `ticketing_status = failed` and the ticketing job retries ([OADR-0008](adr/0008-ticketing-policy.md)). Its claim (booking `FOR UPDATE`) leaves the booking to the ticketing job while a cancellation holds it (a claim committed since the confirmation, or a DELETE without an answer still undecided): no Flight Order Issue, the issuance made due now (FIX-W32-OTA, [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) point 6). |

**Check payable** (2026-12-08, OBE-142; multi-supplier plan §4.1, the row "Check payable", and §4.9, step 4 of the flow, plan key BM3-01; [OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) items 4 and 6 in the part OBE-142 builds). The step runs for every source and for both completions, `checkout.complete` and `checkout.completeWithAirlineCard`, routed by the booking row's `supplier` (and `supply_id`), with the created order. Its hooks observe only: they see the order's supplier reference, its offers' references and its travellers' ids, never its snapshot or personal data, and a failing hook writes `supply.hook_failed` while the check goes on. The adapter answers one of five outcomes:

- `payable`: the record step, the capture and the issue run as before. For Amadeus a completion sends the same requests and writes the same `supplier_requests` rows as before (`test/integration/supply/check-payable.int.test.ts`, and the golden comparison of OBE-124).
- `unknown`, and an error the engine throws (an unknown source, an adapter without the call, an answer outside the five outcomes): no record step, so no confirmation, no `booking.confirmed` e-mail and no capture; nothing is voided. In one transaction (T2b; the checkout, then the booking) the booking stays `pending` with its claim, its checkout and the card hold; an accepted re-price moves it and the checkout to the new priced offer, and `issue_requested` is the flag sent, as after an unknown Create order. It gets no `reconcile_until` and no `booking.reconcile` (the reconciliation would record and capture it), though the reconcile scan's adoption of stale claims (Amadeus bookings only, `ReconcileRepository.adoptStaleClaims`) still adopts an Amadeus booking left here, which only an error the engine throws can do, as it did before OBE-142; the staff-only event `booking.order_not_payable` (its data the checkout only) and a staff alert (`staff.manual_review`, kind `order_not_payable`) in neutral words that name no outcome and no supplier. The error log line `bookings.order_not_payable` names the outcome. The API answers `504 SUPPLIER_TIMEOUT` with the booking id (and the guest's token), so the same-key replays answer it as for a lost answer (§5.2).
- `refused`, `higher_amount` and `balance_short`: the plan releases the order and voids the hold (§4.9); that release path is OBE-170's. Until then they take the path of `unknown`, with the same alert (the task's note of 2026-11-25, accepted with the owner's go for wave 82). 2027-01-01 (OBE-170): they release the order through the engine's Cancel or release (for every source, with the created order's number and the booking's offices); a release that answers `cancelled` or `order_not_found` voids the hold (never an airline-card payment's), fails the booking with the check's code and answers `502 SUPPLIER_ERROR` in neutral words, with no alert of its own (`bookings.order_released`); any other answer of the release, or a throw, takes the path of `unknown` above (`bookings.order_release_failed`). §10 has PKFare's Check payable.

Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it: the step for the airline-card completion too, an error the engine throws read as `unknown`, the event's type, summary and data, the alert's kind and words, the log line's name, no reconciliation window for the pending booking, the `504` as the answer, the names of the engine's method and the interface's Check payable types, and the Amadeus file `check-payable-call.ts`. 2026-12-09: accepted with the owner's go for wave 83.

```mermaid
stateDiagram-v2
  [*] --> pending: claim (T1)
  pending --> pending: order created, not payable (Check payable), for the staff
  pending --> confirmed: order created
  pending --> ticketed: order created with tickets
  pending --> failed: Amadeus refused (4xx) or request not sent / reconcile found nothing (Stripe)
  pending --> pending: unknown outcome (timeout, 5xx, unreadable answer), reconciling (max 15 min)
  confirmed --> ticketed: issued
  confirmed --> partially_ticketed: some tickets
  partially_ticketed --> ticketed: rest issued
  confirmed --> cancelled
  ticketed --> cancelled: void or request handled
  failed --> [*]
  cancelled --> [*]
```

### 1.1 Lock order

The order is the checkout, then the booking, then the payment, then the refund ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 11). Two transactions that follow it never wait for each other in a circle, so PostgreSQL never aborts one of them as a deadlock. A foreign-key lock counts as a lock of the parent ("key share": the `FOR KEY SHARE` an insert takes on the row its foreign key references), and a row a transaction inserted itself is its own from the insert (no other transaction can lock it before the commit). The transactions of the money path, each lock in order (FIX-W25-BOOKINGS checked every one, FIX-W26-BOOKINGS added the claims of the ticketing job and the booking documents' write; tables not in the order, such as `priced_offers`, `customers` and the child tables, are left out):

| Transaction | Locks, in order |
|---|---|
| checkout.complete T1, the claim | checkout `FOR UPDATE` → an existing booking of the checkout `FOR UPDATE` → payment `FOR UPDATE` (its event: key share) → the new booking (inserted; the payment's `booking_id` and the claim's event reference it) |
| checkout.complete T1b, what is sent (`recordSending`) | booking `FOR UPDATE` |
| checkout.complete T2, the record step | checkout `FOR UPDATE` → booking `FOR UPDATE` (children, events, the confirmation's outbox row: key share) → the checkout's extras and the checkout updated |
| checkout.complete, the unknown outcome | checkout `FOR UPDATE` → booking `FOR UPDATE` (event: key share) |
| checkout.complete, the failure (`failBooking`) | checkout `FOR UPDATE` (after a void) → booking `FOR UPDATE` → payment `FOR UPDATE` (after a void; its event: key share) |
| checkout.complete, the capture and the failed capture | booking `FOR UPDATE` → payment `FOR UPDATE` (events, the alert: key share) |
| checkout.complete, the issue (two transactions) | booking `FOR UPDATE` |
| checkout.completeWithAirlineCard T1b, what is sent (`recordSending`, OBE-051) | booking `FOR UPDATE` → payment `FOR UPDATE` (`processing` with the card's brand, BIN and last 4; its event: key share) |
| checkout.completeWithAirlineCard T2, the record step and the airline's charge (OBE-051) | checkout `FOR UPDATE` → booking `FOR UPDATE` (children, events, outbox, the staff alert of an order without every ticket: key share) → payment `FOR UPDATE` (`settleAirlineCardOrder`, its event: key share) → the checkout updated |
| checkout.completeWithAirlineCard, a refusal, a decline, a request not sent, a higher re-price (`failBooking`, OBE-051) | checkout `FOR UPDATE` (a re-price only, which moves it) → booking `FOR UPDATE` (event: key share) → payment `FOR UPDATE` (`failed`, or awaiting the card again; its event: key share) |
| checkout.completeWithAirlineCard, the abuse alerts of a decline (OBE-051) | booking key share (the outbox rows) |
| guest token of a booking | booking key share |
| `bookings.reconcile_scan`, the adoption | bookings `FOR NO KEY UPDATE SKIP LOCKED` (events: key share; before FIX-W26-BOOKINGS `FOR UPDATE SKIP LOCKED`) |
| `booking.reconcile`, the claim | booking `FOR NO KEY UPDATE SKIP LOCKED` (before FIX-W26-BOOKINGS `FOR UPDATE SKIP LOCKED`) |
| `booking.reconcile`, found | checkout `FOR UPDATE` → booking `FOR UPDATE` (children, events, outbox: key share) → checkout updated |
| `booking.reconcile`, the capture and the failed capture | booking `FOR UPDATE` → payment `FOR UPDATE` (events, the alert: key share) |
| `booking.reconcile`, not found | checkout `FOR UPDATE` → booking `FOR UPDATE` → payments `FOR UPDATE` (events, outbox: key share) → checkout updated (before FIX-W25-BOOKINGS: booking, payments, then checkout) |
| `booking.reconcile`, found, an airline-card booking (OBE-051) | checkout `FOR UPDATE` → booking `FOR UPDATE` (children, events, outbox: key share) → payment `FOR UPDATE` (`settleAirlineCardOrder`, its event: key share) → checkout updated |
| `booking.reconcile`, not found, an airline-card booking (OBE-051: the staff's review, never a failure) | checkout `FOR UPDATE` → booking `FOR UPDATE` → payments `FOR UPDATE` (event, outbox: key share) |
| `booking.reconcile`, the manual review and the staff alerts | booking `FOR UPDATE` (event, outbox: key share), or booking key share alone |
| `booking.reconcile`, a retry after the deadline (FIX-W26-BOOKINGS) | booking `FOR UPDATE` (event: key share) |
| `ticketing.issue` and the reconciliation's inline issuance, the claim | booking `FOR NO KEY UPDATE SKIP LOCKED` (before FIX-W26-BOOKINGS `FOR UPDATE SKIP LOCKED`) |
| `ticketing.issue`, the result (tickets, a failure, giving up) | booking `FOR UPDATE` (tickets, events, outbox: key share) |
| `booking.sync`, the claim (FIX-W27-SYNC) | booking `FOR NO KEY UPDATE SKIP LOCKED`, then `sync_claimed_at` written (no event, no key column) |
| A refresh (bookings.get, getTicketingStatus, getFareRules, console.bookings.get with `refresh=true`, console.bookings.resync), the claim | booking `FOR UPDATE`, then `sync_claimed_at` written |
| `booking.sync` and the refreshes, the record (`BookingSyncService`, one diff for every path) | booking `FOR NO KEY UPDATE` (tickets, segments, records, events, outbox, the staff alert of an airline cancellation: key share; the payments only read) |
| `booking.reconcile`, the alert of a booking queue that is nearly full (FIX-W27-SYNC) | none (an outbox row without a booking) |
| `document.render`, the write (T2) and the failed row | the booking's documents advisory lock (`pg_advisory_xact_lock(hashtext('velexis.booking_documents'), hashtext(<bkg_…>))`) → booking key share (the version read `FOR KEY SHARE`; the row's foreign keys: the booking's and the ticket's key share) → the document's `booking_documents` rows (inserted, superseded); never `FOR UPDATE` on the booking |
| bookings.cancel, the claim (and the request of `request_only`) (OBE-049) | booking `FOR NO KEY UPDATE SKIP LOCKED` (a booking another claim or writer holds: `503`, nothing written; event, outbox: key share) |
| bookings.cancel and `booking.cancellation_check`, the record step and the money step | booking `FOR NO KEY UPDATE` (children, events, outbox: key share) → payment `FOR UPDATE` (`RefundsRepository.create`, its event: key share) → the new refund; an airline card's payment event: payment key share |
| bookings.cancel, a refusal, an order not found, the flag of an unknown outcome; the check's decisions without money | booking `FOR NO KEY UPDATE` (event, outbox: key share) |
| bookings.cancel and console.bookings.cancel, the release of a claim whose DELETE applied nothing (2552, not sent, the airline's refusal of a staff cancellation: `cancellation_claimed_at` cleared, FIX-W31-OTA; this claim's marker only, FIX-W32-OTA) | booking `FOR NO KEY UPDATE` (its update; nothing else) |
| checkout.complete, the claim of its own issuance (step 5), and its hold by a cancellation (FIX-W32-OTA: the issuance made due, nothing sent) | booking `FOR UPDATE` (the cancellation's facts read after it: `cancellation_claimed_at`, the cancellation events) |
| bookings.cancel and the check, the void of an authorisation | payment `FOR UPDATE` (its event: key share) |
| bookings.cancel and the check, the capture of an authorisation's kept amount (FIX-W28-CANCEL) | booking `FOR UPDATE` (`amount_paid`, events: key share) → payment `FOR UPDATE` (its events: key share) → the release's new refund row; a failed capture: booking key share → payment `FOR UPDATE` (events, the staff alert's outbox row: key share) |
| `booking.cancellation_check`, the claim | booking `FOR NO KEY UPDATE SKIP LOCKED` |
| checkout steps (travellers, contacts, special requests, extras) | checkout `FOR UPDATE` |
| checkout.createPayment, checkout.updatePayment | checkout `FOR UPDATE` → payments `FOR UPDATE` (events: key share) |
| A new PaymentIntent's id, payment reads and refreshes, a replaced payment's void, a provider error | payment `FOR UPDATE` |
| `payment.void` | payment `FOR UPDATE` |
| `payment.capture_retry` | booking `FOR UPDATE` → payment `FOR UPDATE` → for a cancellation's kept amount the release's new refund row; its alerts: booking key share (a cancellation's final failure: booking key share → its payment event's payment key share → the alert) |
| `refund.submit`: the claim, the record, a refusal | booking key share → payment key share (`RefundsRepository.lockParents`) → refund `FOR UPDATE` (before FIX-W25-BOOKINGS: the refund, then the payment's key share with its event) |
| `refund.submit`: the release, the alert of an unknown outcome | refund (updated), or booking key share alone |
| A refund's request (`RefundsRepository.create`) | booking key share → payment `FOR UPDATE` → the new refund |
| `payments.authorisation_watch` | bookings key share → payments `FOR UPDATE SKIP LOCKED` |
| `refunds.sweep` (FIX-W27-FOLLOWUPS) | none (the unclaimed refunds read without a lock; the `refund.submit` job it queues claims each one) |
| Stripe webhook receiver | payment key share (the stored event) |
| `stripe.event`: a PaymentIntent | payment `FOR UPDATE` |
| `stripe.event`: refunds (`applyRefunds`) | payment `FOR UPDATE` → refunds `FOR UPDATE` |
| `stripe.event`: a dispute | booking key share → payment `FOR UPDATE` |

**Claims and key shares** (lead decision (1) of 2026-10-22, [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) point 6). Every claim of a booking that skips a booking held elsewhere (the ticketing job's and the reconciliation's inline issuance, the reconciliation's claim, the scan's adoption, and the booking sync of OBE-045) locks it `FOR NO KEY UPDATE SKIP LOCKED`. That mode conflicts with another claim (`FOR NO KEY UPDATE`), `FOR SHARE` and `FOR UPDATE`, so a booking another claim or a writer holds is still skipped, but not with `FOR KEY SHARE`, the lock an insert of a row that references the booking (an event, an outbox row, a document, a ticket, a guest token) takes through its foreign key: such an insert never makes a claim skip. A claim's update leaves the booking's key columns (`id`, `reference`, `checkout_id`) alone, so it takes no `FOR UPDATE` itself; the sync's and the refreshes' claim is the column `bookings.sync_claimed_at` since lead decision (3) of 2026-10-23 (FIX-W27-SYNC), no longer a `booking.sync_requested` event. The booking documents never lock a booking `FOR UPDATE`, `FOR NO KEY UPDATE` or `FOR SHARE`: their writes of one booking wait for each other on a transaction-level advisory lock keyed on the booking id (no other transaction takes it), and they read the booking's `version` `FOR KEY SHARE` and check it against the version they rendered.

## 2. Stripe booking (`checkout.complete`)

```mermaid
sequenceDiagram
  autonumber
  actor T as Traveller
  participant B as Storefront + SDK (cookie mode)
  participant O as OTA API
  participant D as tenant_acme
  participant S as Stripe
  participant A as Amadeus

  B->>O: checkout.createPayment {method: card} (Idempotency-Key, X-CSRF-Token)
  O->>D: T: payments row (requires_payment_method)
  O->>S: create PaymentIntent (manual capture, idem pi:create:pay_…)
  O->>D: T: provider_payment_id, status
  O-->>B: clientSecret, publishableKey (+ stripeAccount in Connect mode)
  B->>S: Payment Element confirmPayment (3-D Secure)
  S-->>B: requires_capture
  B->>O: checkout.complete {paymentId, expectedTotal} (Idempotency-Key)
  O->>D: T1 idempotency row "processing"
  O->>S: retrieve PaymentIntent (must be requires_capture, amount = total)
  O->>D: T1 lock checkout, insert booking pending, commit
  opt priced offer older than 10 min or expired
    O->>A: Flight Offers Price (with the checkout's extras in additionalServices)
    Note over O: higher total or an extra not confirmed: void, 409 PRICE_CHANGED, booking failed (audit only)
  end
  O->>A: Flight Create Orders (issue per policy, remark VELEXIS ref, automatedProcess queue)
  A-->>O: order (id, record locator)
  O->>D: T2 booking confirmed, children, events, outbox, checkout completed
  O->>S: capture (idem pi:capture:pay_…)
  O->>D: T3 payment captured, payment_events
  opt ticketing_policy = issue_after_payment
    O->>A: Flight Order Issue
    O->>D: T4 tickets, booking ticketed, ticketing issued
  end
  O->>D: idempotency row "completed" (redacted body, token encrypted)
  O-->>B: 201 CheckoutCompletion (Set-Cookie guest token in edge mode)
  Note over O,D: worker: e-mails, PDFs, ticketing retries, sync
```

Failure outcomes, as the contract fixes them:

| Situation | Booking | Payment | Checkout | Answer |
|---|---|---|---|---|
| Payment not authorised | none | unchanged | open | `402 PAYMENT_REQUIRED` / `PAYMENT_DECLINED` |
| Re-price is higher, or an extra is no longer confirmed | `failed` (console only) | voided | moved to the new priced offer, extras and totals | `409 PRICE_CHANGED` |
| Amadeus rejects (a `4xx`: sold out, data) | `failed` | voided | open | `409 SOLD_OUT`, `422 TRAVELER_DATA_INVALID`, `502 SUPPLIER_ERROR` |
| The request never reached the order (token, rate limits, a connection never made, an Amadeus `401`, `403` or `429` without a business code) | `failed` | unchanged (authorised) | `payment_pending` | The error, e.g. `503 SUPPLIER_UNAVAILABLE` ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 9) |
| Capture fails after the order exists | `confirmed`, `ticketing_status = manual_review` | `authorized`, `payment.capture_retry` queued, staff alerted | completed | `201` with a warning |
| The process stops between the record step's commit and the capture | `confirmed` | `authorized`; the record step's safety net (`payment.capture_retry`, queued before the commit, 10 minutes later) captures it once, and makes the issuance of `issue_after_payment` due for the ticketing scan (FIX-W29-OTA, [OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md) point 6) | completed | none (the request ended) |
| Issue fails | `confirmed`, `ticketing_status = failed` | captured | completed | `201`, ticketing job retries |
| Amadeus timeout, `5xx` or unreadable answer on create | `pending`, reconciling | unchanged | `payment_pending`, locked | `504 SUPPLIER_TIMEOUT` (§4) |
| A checkout step while the booking is `pending` | unchanged | unchanged | unchanged | `409 CHECKOUT_BEING_COMPLETED` |

## 3. Airline-card booking (`checkout.completeWithAirlineCard`)

The card is in the request body, lives only in memory, and is used once: the order is created with `issue = true`, so the card is never needed again ([ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md), [OADR-0004](adr/0004-airline-card-data-handling.md)).

```mermaid
sequenceDiagram
  autonumber
  actor T as Traveller
  participant B as Storefront payment page
  participant C as Caddy
  participant O as OTA API (airline-card route)
  participant R as Redis
  participant D as tenant_acme
  participant A as Amadeus

  B->>C: checkout.createPayment {method: airline_card}
  C->>O: edge headers
  O->>D: checkout pricing_mode net, totals = Amadeus total + airline card fee
  O->>D: payments row (provider airline, method airline_card)
  O-->>B: payment (nextAction airline_card_form), totals
  T->>B: types card (own form, no third-party script)
  B->>O: checkout.updatePayment {card: {brand, bin}} (card fee quote)
  B->>C: checkout.completeWithAirlineCard {card, expectedTotal} (Idempotency-Key, X-CSRF-Token)
  C->>O: edge headers, body max 10 KB
  O->>O: edge-only, kill switch, tenant setting for the environment
  O->>R: rate limits (IP, tenant), attempts of this checkout (max 3)
  O->>O: validate Luhn, expiry, brand in accepted brands (card in a SensitiveCard object)
  O->>D: T1 idempotency row (hash of body without card), lock checkout, booking pending
  O->>A: Flight Create Orders issue=true, formOfPayments creditCard {brand, holder, number, expiryDate, securityCode}
  Note over O: supplier_requests row built from the redacted request (last 4 only, no CVV)
  A-->>O: order with tickets (or rejection)
  O->>O: drop the SensitiveCard reference
  O->>D: T2 booking ticketed, payment captured (brand, BIN, last 4), events, outbox
  O-->>B: 201 CheckoutCompletion
```

Outcomes (OBE-051; [flow](flows/checkout-airline-card.md) §4): the airline's charge is recorded in the record step's transaction (T2): the payment `captured` for its amount with `payment_events` `airline.charged` when the order came back with every ticket, else `processing` with the booking's ticketing in `manual_review` (the card is gone, so no issue is retried), a staff alert and `201` with the warning `TICKETING_MANUAL_REVIEW`. A refusal fails the booking and the payment (`airline.declined` for a declined card, which counts as one of the checkout's three attempts, counted before the booking fails and frees the checkout); a request that was not sent leaves the payment awaiting the card; a higher re-price moves the checkout and its payment to the new total (`409 PRICE_CHANGED`, nothing sent). The limits are checked again right before the card is sent, after the claim, so a completion running while the checkout's third decline was counted is refused unsent. The payment of a declined card takes the traveller's next card.

Differences from the Stripe path:

| Topic | Stripe | Airline card |
|---|---|---|
| Who charges | Velexis or the OTA through Stripe | The validating airline, through Amadeus |
| Amount | Selling total (net + markup + fees + card fee) | Amadeus total + Amadeus card fee; `pricing_mode = net` |
| 3-D Secure | Stripe | None in the MVP |
| Issue flag | Per ticketing policy | Always `issue = true` |
| A decline | Stripe error before completion | Amadeus payment error → `402 PAYMENT_DECLINED`, booking `failed`, attempt counted |
| Timeout, `5xx` or unreadable answer | Reconcile, then void if not found | Reconcile, then **manual review** if not found (the card may have been charged) |
| Refund | Stripe refund by the console | Done by the airline when the ticket is voided or refunded |

## 4. `SUPPLIER_TIMEOUT` recovery

A timeout or network error **after** the create-order request was sent means "the order may exist", and so does every other answer that does not prove a refusal: an Amadeus `5xx` (500, 502, 503, 504) or an answer that cannot be read. Only an Amadeus `4xx` business refusal fails the booking with its authorisation voided; a request that never reached the order fails the booking and keeps the authorisation ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 9). The backend never sends Flight Create Orders again for that checkout, and while the booking is `pending` the checkout cannot change: its set steps, `checkout.createPayment` and `checkout.updatePayment` answer `409 CHECKOUT_BEING_COMPLETED` (`details.bookingId`), and the checkout expiry leaves its authorisation to the reconciliation (OADR-0003 point 10).

```mermaid
sequenceDiagram
  autonumber
  participant B as Storefront + SDK
  participant O as OTA API
  participant D as tenant_acme
  participant W as OTA worker
  participant A as Amadeus
  participant S as Stripe

  B->>O: checkout.complete (key K)
  O->>D: T1 booking pending (create_order_started_at)
  O->>A: Flight Create Orders
  A--xO: no answer within 60 s
  O->>D: booking reconcile_until = now() + 15 min, event booking.supplier_timeout
  O->>W: booking.reconcile (delay 30 s)
  O-->>B: 504 SUPPLIER_TIMEOUT {bookingId, bookingToken?}
  B->>O: retry with key K
  O-->>B: same 504 (replayed: true) while undecided
  loop every minute until found or reconcile_until
    W->>A: Queue List (booking queue of the queuing office, max 500)
    W->>A: by-reference GET for every PNR created in the window with the lead name (50 per attempt at most)
    W->>W: match remark VELEXIS {reference}
  end
  alt order found
    W->>D: record the order (step 3), reconcile_outcome found
    W->>S: capture the booking's total (the priced offer sent) and issue per policy
    W->>D: outbox: confirmation e-mail
  else not found by a complete search, Stripe
    W->>D: booking failed (SUPPLIER_TIMEOUT), checkout open, e-mail "not booked, not charged", staff alert
    W->>S: payment.void on ota-payments: void the authorisation
  else search still incomplete at reconcile_until
    W->>D: booking pending, reconcile_outcome manual_review, staff alert (nothing voided)
  else not found, airline card
    W->>D: ticketing_status manual_review, reconcile_outcome manual_review, staff alert
  end
  B->>O: retry with key K
  O-->>B: final 201 or final error
```

Rules:

- **Stale claims** (lead decision of 2026-10-21, OADR-0003 point 4): a booking can be `pending` without `reconcile_until` when the process died between the claim and Flight Create Orders, or when the unknown-outcome write failed (`bookings.reconcile_not_scheduled`). The scan adopts every such booking whose create-order attempt (`create_order_started_at`) started **more than 2 minutes** ago: `reconcile_until = now + 15 min`, event `booking.reconcile_adopted` (staff only), in the scan's transaction with `FOR NO KEY UPDATE SKIP LOCKED` (`FOR UPDATE SKIP LOCKED` before lead decision (1) of 2026-10-22), so two scans adopt it once. It is then reconciled like any unknown outcome: searched for in the queuing office first, voided and its checkout reopened only once it is proven absent. A younger claim is left alone, as its request may still be in flight.
- The window and the cadence: first check after 30 s, then every minute, for 15 minutes. Each check costs one Queue List (`max` 500) and one by-reference call per candidate, at most 50 per attempt. An attempt claims the booking (`FOR NO KEY UPDATE SKIP LOCKED`, `reconcile_attempts + 1`, at most one attempt per 45 s; a transaction that only inserts a row referencing the booking never makes it skip, lead decision (1) of 2026-10-22), so the first job and a scan of the same minute make one search; only the attempt that still holds the claim may decide.
- The candidates: every PNR of the booking queue created from 1 minute before to 5 minutes after `create_order_started_at` (Queue List gives the minute, read in UTC unless it names an offset: an assumption to confirm with Amadeus with the queue convention, OADR-0003 follow-ups) whose travellers include the lead's last name, the closest in time first; a PNR whose creation cannot be read is a candidate too, read last. All of them are read (lead decision of 2026-10-21, third batch: before, only three were, so the order could stay unread behind others of its minute); with more than 50, an attempt reads 50 and the next attempt the next ones.
- A PNR matches only if it carries the general remark `VELEXIS <reference>` with sub-type BACKOFFICE; a name match alone is never enough.
- A search that could not read every candidate is incomplete and decides nothing: the cap was reached, Queue List failed, answered something else than a list or may have left PNRs out (it holds 500, or its `meta.count` says more), an entry that may be the order has no record locator or no readable names, a read failed or timed out (other than a `404`), or an order with the remark cannot be read. The next attempt looks again until `reconcile_until`. Nothing is voided while the order may be in what could not be read.
- Found: the order is recorded as step 3 records it (`reconcile_outcome = found`, the checkout `completed`, which releases its lock), then captured for the booking's total (the priced offer sent, never more than the authorisation) and issued per the policy (step 5 through the ticketing job's attempt, a resync first). Not found (a complete search at or after `reconcile_until`): the booking `failed` with its `checkout_id` cleared, the checkout `open` again (`expired` past its expiry), `payment.void` queued on `ota-payments`, `booking.not_confirmed` to the traveller, a staff alert; checkout.complete then refuses that payment (`402 PAYMENT_REQUIRED`) while its authorisation is voided.
- Undecided (the search of the attempt at or after `reconcile_until` is still incomplete): OADR-0003 point 5's manual review, never a void. The booking stays `pending` with its checkout (still locked) and its authorisation, `reconcile_outcome = manual_review` and `ticketing_status = manual_review` (the console's "needs attention" list, `reconcileOutcome=manual_review`), the staff event `booking.reconcile_manual_review` and a staff alert; the scan stops and the same key's replay keeps answering the `504`. The staff look for the order in the office and settle the booking and its payment from the console.
- A source the reconciliation cannot search (2026-12-08, OBE-218; outside `RECONCILE_SUPPLIERS`, §8): there is no search, window or job. An unknown outcome goes to the same review at once, in checkout.complete's own transaction: `reconcile_outcome = manual_review`, `ticketing_status = manual_review`, the staff event `booking.reconcile_manual_review` and a neutral staff alert (`notSearchableReason`). Staff check the order with Velexis support and settle the booking from the console's close-review.
- Grace after the deadline (lead decision (3) of 2026-10-22, OADR-0003 point 5): when only transient failures (a rate limit, a timeout, a `5xx` or a network error of Queue List or of a by-reference read) left that search incomplete, the attempt is tried again instead, up to 3 more attempts, one per scan (`RECONCILE_DEADLINE_RETRIES`), each with the staff event `booking.reconcile_deadline_retry`; the next attempt decides like any attempt past the deadline (found, not found, or the review above after a fourth transient failure). An incomplete search for any other reason (the read cap, a truncated or unreadable Queue List, entries or an order that cannot be read) goes to the review at the deadline.
- A re-price that was accepted before the order was sent is recorded on the booking before the send (§1 step 2), and the unknown outcome moves the checkout to the new priced offer too, so a found order is captured for the total it was booked at, also when the process died after the send and the scan adopted the claim.
- A booking queue that nears what one Queue List answer carries (lead decision (5) of 2026-10-23, FIX-W27-SYNC): when an attempt's Queue List answer holds 400 entries or more (80 % of the 500), or its `meta.count` says so, staff get an alert (`staff.manual_review`, kind `booking_queue_nearly_full`, with the count and the 500 limit), at most once a UTC day per OTA and environment (test and live separately since FIX-W28-NOTIFY, lead decision (5) of 2026-10-23, second batch), and the search goes on unchanged. Cleaning the queue stays manual in Amadeus ([backend README §4](../backend/README.md#runbook-cleaning-the-booking-queue)); a queue above 500 would leave every search incomplete.
- If the tenant has no booking queue configured, the order cannot be searched for: Stripe bookings are voided after 15 minutes and staff are told to check the office by hand (they can still import the PNR from the console).
- Other operations that may have happened on a timeout: **issue** (resync with Flight Order Management before any retry), **cancel** (GET the order within 15 minutes, then apply the money step once), **patch** (resync, then let the caller retry with `If-Match`).

## 5. Idempotency end to end

### 5.1 The interceptor

State-changing POSTs that call Amadeus or Stripe require `Idempotency-Key` (contract). The interceptor stores records in `idempotency_keys` of the tenant schema:

1. **Scope** = `<environment>:<principal>:<operationId>`. Principal: `cus_…` for customers, `key_…` for API keys, `stf_…` for staff, and `edge-<first 16 hex of sha256(csrf cookie)>` for anonymous storefront visitors.
2. **Insert** `processing` with `request_hash` and `locked_until` in its own short transaction. A unique violation means the key was seen:
   - different `request_hash` → `409 IDEMPOTENCY_KEY_REUSED`;
   - `completed` (or `failed`, a stored final error) → replay the stored status and body (from `response_ciphertext` when it carries a token);
   - `processing` → wait up to 60 s for completion, then replay or answer `409 CONFLICT`. A record whose lease (`locked_until`, 2 minutes, renewed while its handler runs since FIX-W30-OTA: note below) ran out belongs to a process that died: the waiting request takes it over and runs.

   **2026-10-26 (lead decision (1), FIX-W30-OTA): the lease is renewed while the handler runs.** A handler can outlast the 2 minutes (an Amadeus timeout of 60 s, a re-price and the retries), and a same-key request then took the lease over and ran the handler a second time beside the first. The request that holds the lease now renews it every 30 s (`IDEMPOTENCY_LEASE_RENEW_MS`, a quarter of `IDEMPOTENCY_LEASE_MS`) until its outcome is settled: `locked_until` moves to 2 minutes from the renewal, compared with the request's own lease (its token, `IdempotencyRepository.extendLease`), as FIX-W29-PLATFORM renews the platform's Redis lock. A renewal that finds another lease (the record was taken over after renewals failed for 2 minutes) logs `idempotency.lease_lost` and stops: a lost lease is never renewed by the request that lost it, and its outcome is not written over the other one's. A failing renewal is logged (`idempotency.lease_renew_failed`) and tried again 30 s later. A same-key request therefore waits for a live handler, however long it runs, and replays its answer, or answers `409 CONFLICT` (`details.reason: idempotency_key_in_use`) after its own 60 s; only a record whose process died is taken over (2 minutes after its last renewal). [`idempotency.service.ts`](../backend/src/common/http/idempotency.service.ts) `keepLease`, [`idempotency.interceptor.ts`](../backend/src/common/http/idempotency.interceptor.ts).
3. **Store the outcome**: success and final business errors (`4xx`, and `504` linked to a reconciling booking) are kept for 24 hours; transient errors (`503`, `502 PAYMENT_PROVIDER_ERROR` before any provider effect, and also `429` and every other `5xx`) delete the record, so the same key can be retried.
4. **Airline-card route**: `request_hash` is computed on the body with the `card` object replaced by `{brand, last4}`. No hash of a card number is ever stored: on every route, card and identity document data enter the hash only as the shared redactor keeps them (numbers by their last 4), and a request whose hashed input carries a password is refused until its operation has a `hashInput` hook that leaves the password out.
5. **Storage**: `response_body` always holds the copy after the shared redactor. An answer that carries a token, a cookie or unmasked data is also stored verbatim in `response_ciphertext` (ADR-0010, associated data `tenant_<key>.idempotency_keys.response_ciphertext:<idk_…>`), and its replays come from there.

The interceptor runs after the guards and the validation interceptor, so an invalid request writes no record. Per-operation hooks (`hashInput` for point 4, `resourceOf` and `resolveReplay` for §5.2) come from providers marked `@IdempotencyHooksFor` ([`../backend/README.md`](../backend/README.md) §2).

### 5.2 Replay after a reconciliation

For `checkout.complete`, `checkout.completeWithAirlineCard` and `bookings.cancel`, a stored `504` is not final. On replay the interceptor reads the linked booking (`resource_id`): still `pending` (undecided, whatever the time) → the same `504` with `details.replayed: true`; decided → the final `201` built from the booking, or the final error. For `checkout.complete` (OBE-043, `CompleteCheckoutIdempotencyHooks`) the final error of a booking whose order was not found is `502 SUPPLIER_ERROR` (`details.bookingId`, `bookingStatus: failed`): nothing was booked and the authorisation is released; the booking's own `failure_code` stays `SUPPLIER_TIMEOUT`.

### 5.3 Downstream keys

| Call | Idempotency |
|---|---|
| Stripe create PaymentIntent | `Idempotency-Key: pi:create:<pay_id>` |
| Stripe capture, cancel | `pi:capture:<pay_id>:<amount>`, `pi:cancel:<pay_id>`; the capture of a cancellation's kept amount `pi:capture:<pay_id>:cancellation:<amount>` (FIX-W28-CANCEL) |
| Stripe refund | `refund:<rfd_id>` |
| Amadeus Flight Create Orders | Not idempotent: at most once per checkout (claim), reconciled on an unknown outcome (timeout, `5xx`, unreadable answer) |
| Amadeus Flight Order Issue | Booking state lock + resync before retry; never two issue calls in flight |
| Amadeus PATCH, DELETE | `If-Match` on the booking; Amadeus 2552 → `409 VERSION_CONFLICT` |
| Amadeus reads, token | Retried once on timeout or `5xx` |

## 6. The background jobs and the booking's supplier

Each booking row names its supplier (`bookings.supplier`, tenant migration 0009, OBE-125). Since OBE-126 every background job query that picks bookings names the suppliers its job serves, and takes the bookings of those suppliers only (multi-supplier plan §4.9, "Each background job query names the supplier it serves"; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 4 and 13). The list is a query parameter, not a literal in the SQL, so a test can pass another list. Today every list holds Amadeus alone, because each of these jobs still calls Amadeus itself.

| Query | Job | Its suppliers |
|---|---|---|
| `TicketingRepository.dueBookingIds` | the ticketing scan (`ticketing.scan`) | `TICKETING_SUPPLIERS` |
| `BookingSyncRepository.dueBookingIds` | the sync scan (`bookings.sync_scan`) | `BOOKING_SYNC_SUPPLIERS` |
| `ReconcileRepository.adoptStaleClaims` and `dueBookingIds` | the reconcile scan (`bookings.reconcile_scan`), §4 | `RECONCILE_SUPPLIERS` |
| `undecidedFlags` (cancellation-state.ts) | the reconcile scan's sweep of lost cancellation checks | `CANCELLATION_CHECK_SUPPLIERS` |
| `PaymentsRepository.requestIssuanceAfterPayment` | the issuance after a late capture, which the ticketing scan then takes | `ISSUANCE_AFTER_PAYMENT_SUPPLIERS`, equal to the ticketing job's |

Where one of these queries tests for an order, it uses the rule of `supplier-order.ts` (`hasSupplierOrderSql`): `supplier_order_ref`, or for an Amadeus booking without it `amadeus_order_id`. So a booking of another supplier with only `supplier_order_ref` has an order, and the lists above are what keep it away from the Amadeus jobs. The Amadeus-only predicates in the SQL and the CHECK `bookings_supplier_fence_ck` come with OBE-145. 2026-11-30: OBE-145 added them: tenant migration `0010_add_booking_supplier_fence.sql` adds the CHECK (a booking of any supplier but Amadeus holds no `amadeus_order_id`, `ticketing_next_attempt_at` or `reconcile_until`), and the retry branch of `TicketingRepository.dueBookingIds`, `ReconcileRepository.adoptStaleClaims` and `ReconcileRepository.dueBookingIds` carry an Amadeus predicate beside the lists ([`data-model.md`](data-model.md) §3.14).

**A booking of an unknown source.** A booking whose `supplier` names no adapter that the supply registry registers (`REGISTERED_SUPPLIERS` of `supply/registry/supply-registry.ts`) is returned by none of these queries, so no scan queues it for a job. The reconcile scan has one more query for such bookings that are not final (`ReconcileRepository.unknownSourceBookings`: `pending`, `confirmed`, `ticketed` or `partially_ticketed`, the oldest first, at most 100 per scan; while more than 100 such bookings are not final, the newer ones wait until older ones are final). It runs after the scan's other work, in a transaction of its own, and its failure never changes the rest of the scan. Each booking it lists is logged at error level with its id and the stored value only (`bookings.unknown_source`), and raises a staff alert through `StaffAlerts` (`staff.manual_review`), once per booking and UTC day (dedupe key `staff.manual_review:<bkg_…>:unknown_source:<YYYY-MM-DD>`). The alert's text is neutral: it names no supplier and not the stored value, and asks the staff to review the booking and contact Velexis support. Nothing on the booking changes. The error log and `StaffAlerts` as the alert channel (the task block's note of 2026-11-25) are Proposed (lead); accepted with the owner's go for wave 74 on 2026-11-29 (ADR-0030 item 26). Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it: the names of the five lists, the queries' `suppliers` option, `REGISTERED_SUPPLIERS`, `unknownSourceBookings`, the log line's name, the alert's kind `unknown_source`, its dedupe key and text, and the report's own transaction. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").

A job queued in another way still runs as before: the first `booking.reconcile` that `checkout.complete` queues after a lost answer (§4) and the first `booking.cancellation_check` that a cancellation queues. Each job takes only the booking's id, claims the booking and checks it again (§4 and the job files), but it does not check the booking's supplier. Routing a booking to the adapter of its supplier is the engine tasks' (OBE-133 to OBE-136).

## 7. The booking sync through Read order

2026-11-29 (OBE-134; multi-supplier plan §4.1, the row "Read order", plan key E3-11). The booking sync and the refreshes (`bookings/booking-sync.service.ts`) read a booking's order through the ingestion engine's Read order (`SupplyEngine.readOrder`, `src/supply/engine/`), with the claimed row's `supplier` as its source. The sync imports no adapter. The claim, the diff, the events and the e-mails are those of before the engine.

- The engine refuses a row without a known source before any call. Its hooks observe the read before and after the call. Nothing they return is applied, and a failing hook writes `supply.hook_failed` while the read goes on.
- The adapter of the booking's supplier answers one of three outcomes. `order` carries the neutral order (`src/supply/interface/orders.ts`), already redacted, and whether the supplier cancelled it: the cancellation by the airline. `not_found` is recorded as `ORDER_NOT_FOUND`. `unavailable` carries the public error, and the buckets' wait when they refused the read, which the background sync waits within its budget. For Amadeus, `read-order-call.ts` makes the call that the sync made before (Flight Order Management GET, with the booking's office and the call's priority).
- The record step stores the snapshot, the forms of identification and the extras as the adapter redacted them. It redacts no order itself.
- Both processes run the sync, so the engine has a worker twin: `SupplyEngineWorkerModule` on `SupplyWorkerModule` (the worker's tenancy module and Amadeus client). `BookingsModule` imports `SupplyEngineModule`, and `BookingsWorkerModule` imports `SupplyEngineWorkerModule`.
- A booking's stored snapshot (`bookings.order_snapshot`) is read by the snapshot reader of the booking's supplier (`orderSnapshotReaderOf` of `src/supply/readers/`): `snapshotOffersOf` and `customerOrderOf` (`bookings.mapper.ts`) and `consoleOrderOf` (`console/console-bookings.mapper.ts`) take the booking's supplier from their callers. A supplier without a reader is refused, and a reader reads no other supplier's snapshot.

Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the names of the engine's method, the interface's Read order types and the snapshot reader, the worker twins, and the log line `bookings.sync_order_unreadable` for an answer the adapter could not read. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").

## 8. Create order through the engine

2026-12-07 (OBE-128; multi-supplier plan §4.1, the row "Create order", plan key E3-05; [OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 9, dated note). Step 2 of §1 sends the order through the ingestion engine's Create order (`SupplyEngine.createOrder`, `src/supply/engine/`), with the booking row's `supplier` (and `supply_id`) as its source. The orchestrator calls neither the Amadeus client's `createFlightOrders` nor the connection resolver, and builds no supplier request.

- **Placement.** Before the claim, the engine asks the adapter of the priced offer's source where the order goes (`orderPlacement`): the connection id and the queuing and owner offices. For Amadeus, `create-order-call.ts` resolves the tenant's connection as the orchestrator did (`424 SUPPLIER_NOT_CONFIGURED` and `503` are thrown as before). The claim stores them on the booking (`supplier_connection_id`, `queuing_office_id`, `owner_office_id`), and the order is sent with the booking's offices.
- **The query.** The orchestrator hands the engine a neutral query (`CreateOrderQuery`, `src/supply/interface/adapter.ts`): the confirmed offers, the travellers, contacts and remarks, the booking reference, the booking queue, the offices and the issue flag. The adapter builds the supplier request from it: for Amadeus, `buildCreateOrderRequest` moved to `supply/adapters/amadeus/create-order-request.ts`, unchanged, with its unit tests; `bookings/order-request.builder.ts` re-exports it until OBE-141.
- **Outcomes.** The adapter answers one of four outcomes, and the orchestrator follows the row of OADR-0003 point 9 for each: `created` (the neutral order, already redacted, and the call record) goes to the record step (T2), whose failure is unknown; `rejected` fails the booking and voids the authorisation; `not_sent` fails the booking and keeps the authorisation; `unknown` keeps the booking `pending`. Amadeus classifies its failures with `createFailureKind`, unchanged; an answer it cannot read is `unknown` (`bookings.create_order_unreadable`). An adapter that does not classify a failure answers `unknown`: nothing is voided. An error the engine throws before any request (an unknown source, an adapter without Create order, a card for an adapter without the extension) is `not_sent`. 2026-12-08 (OBE-218; the owner's pick 1B; OADR-0003 point 9, dated note): after the engine's pre-action point nothing throws. A throw of the adapter's `send` or `sendWithAirlineCard`, and an answer outside the four outcomes, are `unknown` (`502 SUPPLIER_ERROR` inside the outcome, no call record, one error line `supply.create_order_unknown` with the source and the error's name only), so the booking stays `pending` with its authorisation and the `504 SUPPLIER_TIMEOUT`. The Amadeus adapter wraps its whole send and answers its own errors that are not `AppError`s (raised before the request left) as `not_sent` with `500 INTERNAL_ERROR`. Every Amadeus answer is the one of before.
- **Hooks.** The engine's pre-action hook sees a read-only view of the query (the offers' references, the travellers' ids, the reference and the issue flag) and may refuse Create order; a hook that fails refuses it (fails closed, `supply.hook_failed`). Both are `not_sent`, before any request.
- **The airline card.** `checkout.completeWithAirlineCard` passes the card to the engine, which hands it only to an adapter with the airline-card extension (`sendWithAirlineCard`, Amadeus only); any other adapter is refused before any hook. The adapter's entry is the only reader of the full card: it builds the copy `supplier_requests` keeps (brand and last 4) first, then the body with the card inside the call ([`pci/data-flow.md`](pci/data-flow.md)).
- **Unknown outcome of another source.** `reconcile_until` and the `booking.reconcile` job are written only for a source the reconciliation can search (`RECONCILE_SUPPLIERS`, Amadeus alone today, §6). An unknown outcome of another source leaves the booking `pending` without `reconcile_until` and queues no job; the event `booking.supplier_timeout` carries `reconcileUntil: null` and the API answers `504 SUPPLIER_TIMEOUT` as before. The CHECK `bookings_supplier_fence_ck` (tenant migration 0010) is never hit (`test/integration/supply/create-order-engine.int.test.ts`). 2026-12-08 (OBE-218; the owner's pick 2B; OADR-0003 point 5, dated note): such a booking goes to the staff's review at once, in the same transaction: `reconcile_outcome = manual_review` and `ticketing_status = manual_review` (no `ticketing_next_attempt_at`), the staff event `booking.reconcile_manual_review` after `booking.supplier_timeout`, and one neutral staff alert (`staff.manual_review`, kind `reconcile_manual_review`, the text `notSearchableReason`, which names no supplier). This holds for an unknown Create order, an answer that cannot be read and a failed record step alike; nothing is voided and the checkout stays locked. Staff settle it with the console's close-review (§4). No migration: the fence CHECK does not cover `reconcile_outcome` (`test/integration/supply/unknown-outcome-review.int.test.ts`). The close-review's `not_booked` fails such a booking, queues the void and the `booking.not_confirmed` e-mail, whose flights are read with the offer reader of the booking's own supplier (`offersOfPricedOffer`, 2026-12-09, the owner's word).
- **Go-live gate** (2026-12-08, the owner's pick 2B with option 2A's gate; OADR-0003 point 5, dated note): no source other than Amadeus creates orders (real orders at a supplier, its sandbox included) before OBE-173 and OBE-198 are merged: until OBE-198's one-decider guard, staff could answer "not booked" for an order that exists.

Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it: the names of the engine's methods (`orderPlacement`, `createOrder`), the interface's Create order types, the Amadeus files `create-order-call.ts` and `create-order-request.ts`, the extension's name and type, the hook's view of the query, the placement asked once before the claim, an engine error as `not_sent`, and the unknown outcome of a source without reconciliation as written here. 2026-12-08: accepted with the owner's go for wave 82, except the parts that the owner's picks of 2026-12-08 replace (OBE-218, the sentences above): an engine error after the send is `unknown` (1B), and the unknown outcome of a source without reconciliation goes to the staff's review at once (2B).

## 9. PKFare's order: one PreciseBooking behind a write-ahead

2026-12-22 (OBE-169; multi-supplier plan §4.9 and §4.10, money rules 1 and 2, plan key BM7-03; [OADR-0002](adr/0002-offer-and-priced-offer-caching.md) point 4 and [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 8 and 9; [OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) item 5). The PKFare adapter's Create order (`src/supply/adapters/pkfare/create-order-call.ts`, `precise-booking.ts`) replaces OBE-162's placeholder, which refused every PKFare order with `422 offer_not_bookable`. Step 2 of §1 then runs two money rules, each by what the source declares or answers, never by a supplier's name:

- **Rule 1, a price reference used once.** The placement (§8) of a source whose price reference is used once answers `pricesAgainBeforeOrder`. The completion then prices the offer again before every order, however fresh its priced offer is (`repriceIfNeeded`), and `recordSending` consumes the re-priced offer's reference once (`PricedOffersRepository.consumePriceReference` of OBE-162: `consumed_at`, only before `supplier_valid_until`) in its transaction, under the booking's lock, before anything is sent. A reference that is used, expired or without a validity is never sent: the transaction rolls back, the booking fails with the authorisation kept, the error line `bookings.price_reference_not_consumed` names the booking and the priced offer, and the answer is `503 SUPPLIER_UNAVAILABLE` (the same call may be made again, and prices again). The checkout's own priced offer is never consumed or sent.
- **Rule 2, one order per booking.** For a source paid from a supplier balance (`ticketing.payment = supplier_balance`), `recordSending` commits the booking's order row (`booking_supplier_orders`, kind `flight`, tenant migration 0011) and its order write-ahead in the same transaction, before the request leaves. A booking whose write-ahead is set never sends its order again (`504 SUPPLIER_TIMEOUT`, `bookings.order_written_ahead`), and a restart, a replay or a second tab meets the booking of the checkout first (step 0 and the claim, `existingBookingError`). A created order's number goes to the row at once (`recordOrderRef`), before Check payable; a number that cannot be written is handled like an order that cannot be recorded (`record_failed`).
- **PreciseBooking.** PKFare's placement needs Velexis's contact of the configuration (A35: `PKFARE_CONTACT_EMAIL`, `PKFARE_CONTACT_PHONE`, the [configuration matrix](../../docs/mvp/architecture.md#6-configuration-matrix)) and the tenant's PKFare source; without either it answers `424 SUPPLIER_NOT_CONFIGURED` before the claim. The request is built from the consumed reference (its `solutionId`, fares and journeys), the travellers (the name as OBE-221 counts it; a passport as `P`, any other identity document as `O`, never `N`) and the booking's reference (`buyerOrder`), with Velexis's contact, and sent once through the client of OBE-159. Its call-log copy holds nothing personal and no contact value; the logger censors the passengers' `cardNum` too (`@velexis/logger`).
- **Code table.** `created` (code 0 with an order number), `rejected` (B011 `409 SOLD_OUT`, B005 and B029 `502 SUPPLIER_ERROR`, B017 `409 PRICE_CHANGED`: the hold is voided and the booking fails), `not_sent` only for the client's refusal before sending (or a request this process cannot build), and `unknown` for everything else: the GDS's time-outs B012 and B028, B006, any other code, a time-out, a reset, an answer that cannot be read. An `unknown` PKFare order takes OBE-218's path (§8): pending with its hold, the staff's review at once, one neutral alert.
- **Until OBE-170** (2027-01-01: OBE-170 merged its Check payable and release, §10; a created PKFare order with no wallet set, PKFare's B207, still ends at this path). The PKFare adapter has no Check payable yet, so a created PKFare order is read as `unknown` by Check payable (OBE-142, `bookings.check_payable_error`): the booking stays `pending` with its card hold, nothing captured, the alert `order_not_payable`, and the answer `504 SUPPLIER_TIMEOUT`. The neutral order's pay-by time is PreciseBooking's `lastTktTime` when the answer holds one (none did in the sandbox), else none; the row's hold end stays empty until OBE-170. From this task's merge until OBE-179's, closing the staff review of a PKFare booking whose order answer was lost answers `500` for "order found" and releases the hold for "not booked": the owner accepted that gap on 2026-12-22. PKFare stays off in every deployed environment, and the go-live gate of §8 holds.
- **Reading a PKFare booking back** (the owner's word on this task's Files gap, wave 92; §7). A PKFare booking's stored snapshot is read by the PKFare adapter's snapshot reader (`src/supply/adapters/pkfare/order-reader.ts`, `PKFARE_ORDER_SNAPSHOT_READER`), which `orderSnapshotReaderOf` of `src/supply/readers/` answers under `pkfare`, so `bookings.get`, `console.bookings.get` and the cancellation's read open a PKFare booking instead of answering `500 INTERNAL_ERROR`. The reader is pure and reads only the snapshot `{ orderNum, solution }` that a created order stores: its one offer (the booked solution, read by the PKFare offer reader) and its order number. A pending booking's snapshot `{}`, and a snapshot of any other form (an Amadeus order's data, the fake's), has no offer and names no order. No verbatim order of a Velexis source reaches an answer: the guest's `amadeus` is `null` (OBE-150) and the console drops it (OBE-152).

Tests: `test/integration/supply/pkfare-one-order-per-checkout.int.test.ts` (two tabs, two idempotency keys, a restart after the write-ahead, a lost answer before and after the fake's write, the guest's read of a pending booking), `test/integration/supply/pkfare-price-reference-once.int.test.ts`, the adapter's `create-order-call.test.ts` and `precise-booking.test.ts`, `booking-orchestrator.service.test.ts`, `src/supply/readers/index.test.ts` (the PKFare snapshot reader in the look-up) and `src/bookings/bookings.mapper.test.ts` (a PKFare booking's reader finds nothing in an Amadeus snapshot). Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it: the placement's member, the order of the write-ahead and the consume, the `503` of a reference not consumed, the order number written before Check payable, the code table's public errors, and the snapshot reader's names (`order-reader.ts`, `PKFARE_ORDER_SNAPSHOT_READER`) and the one snapshot form it reads. 2026-12-23: accepted with the owner's go for wave 93.

## 10. PKFare's Check payable and the release

2027-01-01 (OBE-170; multi-supplier plan §4.9, step 4 of the flow, "OrderPricing, then the wallet balance", and §4.10, money rule 3, plan key BM7-04; A21; [OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) items 4 and 6, proposed). A created PKFare order is paid from Velexis's PKFare wallet (ADR-0030 item 5), so the capture of the card hold waits for PKFare to confirm the order payable. For a source paid from a supplier balance (`ticketing.payment = supplier_balance`), step 2b of §1 asks Check payable with, beside the created order, the re-priced offer's stored expected debit and its currency (OBE-165's `priced_offers.expected_debit_amount` and `expected_debit_currency`, read through `PricedOffersRepository.expectedDebitOf`, the one reader besides the service that writes them) and the time the completion asked (`askedAt`, the orchestrator's clock): the interface's three optional members of 2027-01-01 (`src/supply/interface/adapter.ts`), by the owner's answer "Add all three files (Recommended)" of 2027-01-01, so the Amadeus adapter and every other caller stay as they are.

- **The calls.** The PKFare adapter's Check payable (`src/supply/adapters/pkfare/check-payable-call.ts`) sends OrderPricing V6 (`/json/orderPricingV6`) once for the order's number, and only when it answers a payable order, WalletBalance (`/json/walletBalance`) once (A21: "once per completion"; PKF-061 assumed), each through the client of OBE-159 with its time-out (OrderPricing 30 s, WalletBalance 15 s, `limits.ts`), never repeated: none of PKF-051's "try again" codes waits or calls again, as two minutes would exceed the 60 s that `checkout.complete` asks a caller to allow. A query without the expected debit or the time asked answers `unknown` and sends nothing.
- **OrderPricing's table** (`ORDER_PRICING_CODES`, from the facts file): B026 and B115 `refused` (PKF-043); every other code (PKF-051's, PKF-052's B112, the codes no facts row states), an answer without a code, a time-out, a network or HTTP error, a redirect or an unreadable answer `unknown`. Code 0: the hold end is the earliest `lastTktTime` of the answer's flights (PKF-131), none `unknown`, at or before the time asked `refused`; the amount is the answer's solution by OBE-165's rule (`expectedDebitOf`: PKF-054, the answer has no total), exactly with decimal.js, another currency than the debit's `unknown` (nothing converted), above the expected debit `higher_amount`, equal or below goes on.
- **WalletBalance's table** (`WALLET_BALANCE_CODES`): B207 (the wallet is not activated) `unknown` (PKF-127: the sandbox paid orders while answering it); every other code, a failure or an unreadable answer `unknown`. Code 0: exactly one main wallet, else `unknown`; a status other than VALID (without case) `balance_short`; another currency `unknown`; `availableBalance` below the expected debit `balance_short`, equal or above `payable`, with what OrderPricing priced (its amount, currency and the hold end). The balance is compared exactly as read.
- **The five outcomes.** `payable`: the record step (T2) also writes the booking's order row (`SupplierOrdersRepository.recordOrderPricing`: `order_priced_at` the time asked, `order_priced_amount`, `currency`, `hold_ends_at`, `expected_debit_amount`), then the capture and the issue run as before. `refused`, `higher_amount` and `balance_short`: the release of §1 (the public error `422 SUPPLIER_REJECTED` inside, `502 SUPPLIER_ERROR` answered, `failure_code` `SUPPLIER_REJECTED`). `unknown`: the path of `unknown` of §1 (pending, the hold kept, the alert `order_not_payable`, `504`).
- **The release.** The PKFare adapter's Cancel or release (`cancel-order-call.ts`) sends CancelOrder (`/json/cancel`) once: 0 and B041 `cancelled` (PKF-045), B010 and B037 `order_not_found` (CancelOrder's page), B009 and B042 `refused` (PKF-129), every other code or failure `unknown`, the client's refusal before sending `not_sent`. The declaration stays as it is (`servicing.*` is `request`), so `bookings.cancel` and the console's cancellation still ask staff and never send CancelOrder; only the release of a refused order does.
- **Never the balance.** The balance is never stored, logged or returned: WalletBalance's call-log row keeps PKFare's code only (no copy of its data), the call has no log line but the client's `pkfare.call` (ids, code and duration), and no error message names an amount, a balance, a wallet or a supplier; no error carries `error.supplier` (OBE-188).
- **Assumed until the owner's recheck before production.** Which balance Ticketing debits (PKF-060: this compares `availableBalance`, the balance the fake debits) and PKF-017 stay "assumed; money path" and block going live; how often the balance may be read (PKF-061), the hold's length (PKF-044), the image's 60 minutes (PKF-111), PKF-053, Q17, Q24, Q25, Q51 and Q53 stay in the owner's recheck before production (the owner's word of 2026-12-30: "Implement the wallet apis and assume them to be correct for now. I'd recheck them after I move on to product."). The tests run on the PKFare fake's recorded answers and X-076's documented WalletBalance answer only.
- **Until OBE-172.** The PKFare adapter has no Request ticketing yet, so a `payable` PKFare completion is captured and confirmed, and its ticketing request fails (for a source paid from a supplier balance it is not sent again, `TICKETING_NOT_RESENT`): captured money without a ticket, which the watchdog (OBE-175) opens as a case. This is reachable only where PKFare sells, the fake today: PKFare stays off in every deployed environment, and the go-live gate of §8 holds.

Tests: `test/integration/supply/pkfare-capture-needs-payable-order.int.test.ts` (the five outcomes on the fake, the stored values, the balance in no answer, log line or row, one read per completion), `test/integration/supply/check-payable.int.test.ts` (the release of an Amadeus order with its DELETE), the adapter's `check-payable-call.test.ts` and `cancel-order-call.test.ts`, `booking-orchestrator.service.test.ts`, and `priced-offers.repository.test.ts` (the read of the stored debit). Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change it: the interface members' names and types, the read's name, the two code tables, the hold checked in the adapter, WalletBalance read only after a payable OrderPricing, B207 `unknown`, INVALID `balance_short`, the public errors, the release for every source with no alert of its own, the stored values in the record step's transaction and `askedAt` as their time.
