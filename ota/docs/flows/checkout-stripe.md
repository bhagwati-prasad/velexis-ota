# Flow: checkout with Stripe

This flow covers the checkout on the hosted storefront when the traveller pays by card through Stripe: opening a checkout from a priced offer, entering travellers, contacts, extras and special requests, authorising the card with 3-D Secure in Stripe's Payment Element, and completing the checkout into an Amadeus order that is paid and ticketed. It is milestone **M3** with the Velexis Stripe account; the OTA's own Stripe account (Connect Standard or API keys) uses the same flow from M5. The orchestration and its failure cases are explained in [`../architecture-booking.md`](../architecture-booking.md); this page lists the concrete steps, tables and SDK calls.

Related: [ADR-0011](../../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md), [OADR-0010](../adr/0010-stripe-gateway-and-payment-webhooks.md), [OADR-0003](../adr/0003-booking-orchestration-and-supplier-timeout-recovery.md), [OADR-0008](../adr/0008-ticketing-policy.md), [SDK guide B3](../../../docs/velexis-sdk/sdk/docs/B3.md), [`ticketing-and-documents.md`](ticketing-and-documents.md).

## 1. Sequence

```mermaid
sequenceDiagram
  autonumber
  actor T as Traveller
  participant B as Storefront checkout page + SDK
  participant O as OTA API
  participant D as tenant_acme
  participant S as Stripe
  participant A as Amadeus
  participant W as OTA worker

  B->>O: checkout.create {pricedOfferId}
  O->>D: checkouts (open, expires_at = now + checkout TTL), totals from priced offer
  O-->>B: chk_… with requirements (from bookingRequirements)
  B->>O: checkout.setTravelers / setContacts / setAncillaries / setRemarks (If-Match)
  O->>D: checkout_* rows (documents encrypted), version + 1
  opt extras selected
    O->>A: Flight Offers Price with additionalServices
    O->>D: child priced offer, totals
  end
  B->>O: checkout.createPayment {method: card, termsAccepted: true}
  O->>D: payments (requires_payment_method), checkout payment_pending
  O->>S: PaymentIntent (amount, currency, capture_method manual, metadata, statement descriptor suffix)
  O-->>B: clientSecret, publishableKey (accountId in Connect mode)
  B->>B: load Stripe.js (payment page only), mount Payment Element
  B->>O: checkout.updatePayment {card: {brand, bin}} (card fee quote)
  T->>B: Pay
  B->>S: confirmPayment (3-D Secure challenge if needed)
  S-->>B: status requires_capture
  S->>O: webhook payment_intent.amount_capturable_updated
  O->>D: payment_events (provider_event_id unique) → worker sets authorized
  B->>O: checkout.complete {paymentId, expectedTotal} (Idempotency-Key)
  O->>A: Flight Create Orders (claim, call, record as in architecture-booking.md)
  O->>S: capture
  O->>A: Flight Order Issue (issue_after_payment)
  O-->>B: 201 booking + Set-Cookie __Host-vx_bt (guest)
  W->>W: e-mail confirmation, itinerary PDF, e-ticket receipts
```

## 2. Steps

1. **Open.** `checkout.create` takes a `prc_…` that is not expired (`410 OFFER_EXPIRED` otherwise) and creates the checkout for the signed-in customer (`customer_id`) or a guest (`is_guest`). Requirements (documents, birth dates, contact fields) come from the priced offer's `booking_requirements`. 2026-12-18 (OBE-163): a priced offer's requirements come from its source's priced-offer reader, in the contract's `PricingBookingRequirements` (an Amadeus answer carries them; the PKFare reader builds them from PreciseBooking V8's page), and `requirementsOf` ([`requirements.ts`](../../backend/src/checkout/requirements.ts), unchanged) reads every source's alike. A PKFare priced offer asks every traveller's date of birth, gender and an identity document (whatever PrecisePricing's `bookingWithoutCard` says, since a document is the checkout's only carrier of a nationality) and no contact field beyond the primary contact's e-mail, with no 3-D Secure requirement ([`booking-requirements.ts`](../../backend/src/supply/adapters/pkfare/booking-requirements.ts)). Four requirements of PreciseBooking that the checkout's shape cannot express (a nationality for every traveller; the gender M or F only; names of English letters and spaces within PKFare's lengths; a document's expiry at least six months after the last flight, and its nationality) are not expressed here: they wait for the owner's answer, needed before OBE-169 (PKFare booking) starts. Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it: these requirements of a PKFare priced offer. 2026-12-18: accepted with the owner's go for wave 89.
2. **Data.** Each `set*` call replaces its part and bumps `checkouts.version` (`If-Match`). Travellers' documents and discount cards are encrypted in `*_ciphertext` columns; only last 4, expiry and countries stay readable. Extras re-price through Flight Offers Price into a child priced offer (`parent_priced_offer_id`), so `checkouts.priced_offer_id` always points at what will be booked. 2026-12-01 (OBE-130): the extras catalogue and the price with extras go through the ingestion engine (`SupplyEngine.extrasCatalogue`, `SupplyEngine.priceWithExtras`) to the source of the base priced offer's row, whose Amadeus adapter sends the same Flight Offers Price requests as before; the step asks the source's capability "Extras" first, so a source that sells neither bags nor seats answers an empty catalogue with no supplier call, a selection for its offer `422 ANCILLARY_NOT_AVAILABLE`, and an empty `selections` keeps the base priced offer without a call. checkout.complete's re-price with the checkout's extras goes through the same engine call. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it: the engine's method names and the base kept without a call for such a source. 2026-12-02: accepted with the owner's go for wave 79.
3. **Payment session.** `checkout.createPayment {method: "card"}` requires complete data and `termsAccepted`. The `StripeGateway` creates a PaymentIntent on the account of the tenant's connection mode ([OADR-0010](../adr/0010-stripe-gateway-and-payment-webhooks.md)) with `capture_method = manual`, 3-D Secure `automatic` (or `any` when `require_3ds`), metadata `velexis_tenant_id`, `velexis_environment`, `checkout_id`, `payment_id`, and the idempotency key `pi:create:<pay_id>`. The payment row records that account (OBE-077, [`../data-model.md`](../data-model.md) §2.2), and every later Stripe call for the payment is made on it, also after the OTA switches mode ([PADR-0011](../../../platform/docs/adr/0011-stripe-connect-standard-and-api-key-connections.md) point 7). 2026-12-09 (OBE-155): every checkout answer carries `paymentMethods`, the methods `storefront.get` answers the same caller (the payment account's methods, and `airline_card` for the hosted storefront's edge when it is offered there), cut by the `paymentMethods` capability row of the priced offer's source (OBE-129: `collected` keeps `card` and the other collected methods, `airlineCard` keeps `airline_card`); it is empty when no method is left (no payment account and no airline card for the caller, or a source that is not known). The hosted storefront offers exactly those methods (one with no choice) and, for a checkout answered without the member, the storefront configuration's as before ([`../../frontend/docs/pages.md`](../../frontend/docs/pages.md) §7). `checkout.createPayment` refuses a method outside the list with `403 FEATURE_DISABLED` (`details.feature` the method): after the method's own refusals (which answer as before) and before the card-fee quote, the payment row and any call to Stripe or a supplier, so no payment is created. A source that takes no payment the OTA collects (`collected: false`) therefore gets no card payment. Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it: the empty list when no method is left, the place of the refusal after the method's own refusals, and the method-to-row table. 2026-12-10: accepted with the owner's go for wave 84.
4. **Card fee.** When the Payment Element reports the brand and BIN, the storefront calls `checkout.updatePayment`; the backend quotes the Amadeus credit-card fee (Flight Offers Price `include=credit-card-fees`) plus `payment_card` fee rules, updates the totals and the PaymentIntent amount, and stores the fee's lines with the payment, each with whether a cancellation refunds it (`payments.card_fee_lines`: the Amadeus fee never, an OTA fee when its rule is refundable; FIX-W28-CANCEL). 2026-12-01 (OBE-131): the supplier's card-fee quote is a capability of the priced offer's source (`cardFeeQuote`) and goes through the ingestion engine (`SupplyEngine.quoteCardFee`) to that source, whose Amadeus adapter sends the same Flight Offers Price request as before and answers today's `409 PRICE_CHANGED` for a fare that moved and `502 SUPPLIER_ERROR` for a fee it cannot read. The backend asks the capability first: for a source without it the step is skipped, with no supplier call and a supplier fee of zero, and only the OTA's `payment_card` fee lines apply. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it: the capability's name, the engine's method name, and the capability asked before a fee that the priced offer holds. 2026-12-02: accepted with the owner's go for wave 79. 2026-12-10 (OBE-219): the labels are neutral. "The Amadeus credit-card fee" above reads as the supplier's credit-card fee of the priced offer's source, any source: the quote's `supplierFee`, whose `source` says where it came from (`priced_offer` the priced offer, `supplier_quote` the source's quote through the engine, `skipped` nowhere, the fee being zero); the payment events' `cardFeeSource` and the log lines `payments.created` and `payments.amount_updated` carry that value, and the event `payment.amount_updated` names the fee `supplierCardFee` (events written before keep `amadeusCardFee` and `cardFeeSource: "amadeus"`). The stored line of that fee keeps `source: "amadeus"`, whatever the source, never refundable ([`../data-model.md`](../data-model.md) §3.8). The `payment_card` rules are matched with the content type that each offer's row stores (`flight_offers.source`, OBE-153: `GDS`, `NDC`, `LCC` or `OTHER`, and for an OTA's own Amadeus source also `EAC`, `LTC` or `PYTON`), as the priced offer's own pricing rules were, never with the supplier's value of the pricing answer; for an Amadeus offer of an OTA's own source the two are the same, so its fee lines do not change. No amount of the OTA's API changes. Accepted with the owner's go for wave 84: the names, the stored value kept, and the match by the stored content type.
5. **Confirm.** Stripe.js confirms the payment in the browser; card data goes from the browser to Stripe only. The page then calls `checkout.complete`; it does not wait for the webhook, because `complete` re-reads the PaymentIntent.
6. **Complete.** Claim, re-price if needed, Flight Create Orders with `formOfPayments` from the storefront settings (OTA-merchant model: `other.method`), record, capture (`pi:capture:<pay_id>:<amount>`), then issue per the ticketing policy ([`../architecture-booking.md`](../architecture-booking.md) §2). 2026-12-09 (wave-82 records): the order is created through the supply engine (OBE-128), the engine's Check payable runs between Create order and the record step (OBE-142; [OADR-0020](../adr/0020-suppliers-paid-from-a-balance.md) items 4 and 6 in part), and the issue step asks the engine's Request ticketing (OBE-132). The Amadeus adapter answers Check payable `payable` without a call, so an Amadeus checkout sends what it sent before. Any other outcome of Check payable, or an error the engine throws, leaves the booking `pending` with its claim and authorisation, nothing captured, confirmed or voided, one staff alert (`order_not_payable`) and `504 SUPPLIER_TIMEOUT`. An `unknown` Create order of a source the reconciliation does not search goes to the staff's review at once (`manual_review`, OBE-218; [OADR-0003](../adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) points 5 and 9, the notes of 2026-12-08).
7. **After.** The outbox holds `booking.confirmed`; the worker sends it with the itinerary. When tickets exist, `booking.ticketed` follows with e-ticket receipts ([`ticketing-and-documents.md`](ticketing-and-documents.md)).
8. **Expiry.** An unfinished checkout expires after `checkout_ttl_minutes` (extended by 15 minutes when a payment is created); the `checkouts.expire` job voids its authorisation, except while the checkout's booking is `pending`: the order may exist, so only the reconciliation decides about that authorisation ([OADR-0003](../adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)). 2026-10-27 (lead decision (3), accepted as built): after each run's commit the job queues `payment.void` for the Stripe payments, unconfirmed or `authorized`, of the checkouts expired in the last 24 hours that pay for no order, re-reading those checkouts on every run, so a void lost after a commit is queued again ([`../../backend/README.md`](../../backend/README.md), `checkouts.expire`).

## 3. Failure handling

| Situation | Backend | Traveller sees |
|---|---|---|
| Data invalid against requirements | `422 TRAVELER_DATA_INVALID` / `CONTACT_DATA_INVALID` with `fieldErrors` | Field errors, focus on the error summary |
| A special request or an emergency contact's text holds a card number (FIX-W68-CARDTEXT, lead decision (37c)) | `400 VALIDATION_FAILED`, field code `card_data` at `/remarks/<index>/text` or `/travelers/<index>/emergencyContact/text`, refused in the request validation before anything is stored or sent to Amadeus; the error never repeats the text ([`card-free-text.ts`](../../backend/src/common/http/card-free-text.ts)) | "Remove the card number: card details never go in this field" at the special request it was typed in, focus on the error summary (the storefront collects no emergency contact; a storefront of its own shows the field error at its own field) |
| Stripe unreachable at payment creation | `502 PAYMENT_PROVIDER_ERROR`, nothing charged | Retry |
| 3-D Secure failed or card declined | Stripe.js error; payment stays `requires_payment_method` | Try another card |
| `complete` before authorisation | `402 PAYMENT_REQUIRED` | Payment step again |
| Total changed at re-price (the extras are priced again with the fare), or an extra no longer confirmed | `409 PRICE_CHANGED`, authorisation voided, checkout on the new price (an extra that is gone removed, `details.reason = extras_unavailable`) | New price, pay again |
| Sold out at order creation | `409 SOLD_OUT`, authorisation voided, booking `failed` (console only) | Back to results |
| Amadeus timeout, `5xx` or unreadable answer at order creation | `504 SUPPLIER_TIMEOUT` with `bookingId`; booking `pending` with `reconcile_until`, nothing voided; reconciliation ([OADR-0003](../adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)) | "We are confirming your booking" page that polls `bookings.getTicketingStatus` |
| A checkout step while its booking is `pending` | `409 CHECKOUT_BEING_COMPLETED` with `bookingId`; nothing changes | The same confirmation page |
| Capture fails after the order exists | Booking `confirmed`, ticketing `manual_review`, capture retried, staff alerted | Confirmation with "tickets are being issued" |
| The process stops between the record step's commit and the capture | Booking `confirmed`, payment authorised; the safety net the record step queued before its commit (`payment.capture_retry`, `capture-retry-<pay_id>`, 10 minutes later) captures the booking's total with the request's key, once, and makes the issuance of `issue_after_payment` due for the ticketing scan (lead decision (4) of 2026-10-24, FIX-W29-OTA; [OADR-0010](../adr/0010-stripe-gateway-and-payment-webhooks.md) point 6) | The request fails; the booking is confirmed and paid within minutes, then ticketed |
| Issue fails | Booking `confirmed`, ticketing `failed`, retries until the deadline | Same |
| Webhook before the payment row has the PaymentIntent id | Lookup by `metadata.payment_id` | — |

## 4. Tables

`checkouts`, `checkout_travelers`, `checkout_contacts`, `checkout_ancillaries`, `checkout_remarks`, `priced_offers`, `payments`, `payment_events`, `refunds` (on a void after capture), `bookings` and children, `booking_access_tokens` (guests), `booking_events`, `notifications`, `supplier_requests`, `idempotency_keys`; platform `payment_provider_connections`, `supplier_connections` (read-only).

## 5. SDK methods

`checkout.create`, `checkout.get`, `checkout.setTravelers`, `checkout.setContacts`, `checkout.setAncillaries`, `checkout.setRemarks`, `checkout.createPayment`, `checkout.updatePayment`, `checkout.getPayment`, `checkout.complete`, then `bookings.get` and `bookings.getTicketingStatus` on the confirmation page.

## 6. Tests

- Integration with Stripe test mode mocked at the HTTP layer and signed fixture webhooks (`@velexis/testing/stripe`): happy path for each ticketing policy, price changed, sold out, timeout with reconcile found and not found, capture failure, duplicate webhook.
- Idempotency: two `complete` calls with the same key create one order; another key returns `409 CHECKOUT_ALREADY_COMPLETED`.
- End to end (Playwright, M3): search → checkout as guest → Stripe test card with 3-D Secure (`4000 0027 6000 3184`) → confirmation → e-mail in Mailpit.
