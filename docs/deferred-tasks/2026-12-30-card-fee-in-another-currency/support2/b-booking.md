# B. One complete booking with payment, then the after-sale flows (repository at 2cec5e1d, read only)

Nothing in the repository was changed. No Amadeus, PKFare or Stripe host was called. No secret and no proof folder was read.
Placeholders: `<OTA key>`, `<requestId>`, `<storefront host>`, `<console host>`, `<platform host>`, `<CUR>` (a currency code).

## 0. Short answer

- **What causes "The supplier's card fee could not be read."**
  - The message comes from one place only: `AmadeusCardFeeCall.send`
    (`ota/backend/src/supply/adapters/amadeus/card-fee-call.ts` lines 71-84).
  - It is reached only after Amadeus answered the card-fee Flight Offers Price with a readable 2xx, and the fare had
    **not** moved. A moved fare gives `409 PRICE_CHANGED` first (lines 61-70). An HTTP or network error gives the
    client's own error through `failedPrice` (lines 52-55), never this text.
  - `quotedCardFee` (`card-fee-request.ts` lines 41-65) returns `undefined` in exactly one case. The answer's
    `included["credit-card-fees"]` has an entry for **the card's brand** and **one of the offers**, and either:
    - its `amount` is missing or is not a plain non-negative decimal (`/^\d+(?:\.\d+)?$/`), or
    - its `currency` is missing or differs from the checkout's currency (line 59).
  - A brand the answer lists no fee for costs `0` and does **not** fail (line 64; test "zero when the answer lists
    none", `card-fee-call.test.ts`).
  - The code header says the same: "an entry of the brand in another currency or form `unavailable` with today's
    `502 SUPPLIER_ERROR`" (`amadeus.adapter.ts` lines 213-215).
- **Where it happened.** At "Review total" on the card page, before "Pay". The card was neither charged nor
  authorised.
  - The page calls `checkout.updatePayment({ paymentId, card: { brand } })` (`checkout-pay-card.js` line 824).
  - The live region reads "Checking the card fee…" (`i18n.js` `payCard.reviewing`, line 468).
  - The failure shows "The airline could not complete this request" (`state.supplier-error`, line 835) with "Try again"
    (`app.retry`, line 19). "Try again" clicks "Review total" again (`failUpdate`, line 764) and sends the same quote,
    so it fails the same way.
- **Most likely reason (UNSURE, the repository cannot settle it).** The OTA sells in a currency, and Amadeus's test
  answer gives the card fee in another currency, or with no currency or amount.
  - The checkout currency is the priced offer's row currency (`card-fees.ts` `prepare`, `currency: row.currency`,
    lines 331 and 349). That is the search currency: body, then `X-Currency`, then `storefront_settings.default_currency`
    (`searches.service.ts` line 412).
  - The real Amadeus answer shape was never recorded. The only card-fee fixture is `"source": "synthetic"`
    (`tools/amadeus-stub/fixtures/flight-offers-price/credit-card-fees.json`).
  - The stub always answers fees in EUR (`tools/amadeus-stub/src/handlers/pricing.ts` lines 199 and 208).
  - The task that would record real test answers, OBE-027, is still open and waits on a human step
    (`ota/docs/plans/agent-tasks.md` line 606; `docs/mvp/plans/roadmap.md` line 381).
- **What to do.**
  1. Read the answer on the VM (§1.2).
  2. If the fee is in another currency, add that currency and search in it (§1.3).
  3. Otherwise try another card brand (§1.3).
  4. If the amount itself is unreadable, the code has no setting around it, and a fix task is needed (§1.3).
- **After that, Flight Create Orders needs a real Amadeus office.** The office is sent as
  `queuingOfficeId`/`ownerOfficeId` (`amadeus.client.ts` `orderBodyOffices`, lines 963-995). §2.2 says what the OTA
  does when Amadeus refuses it.

## 1. The card-fee error in detail

### 1.1 Evidence chain

| Step | File and function | What it does |
|---|---|---|
| 1 | `ota/frontend/src/pages/checkout-pay-card.js` `submitReview` (lines 780-860) | `elements.submit()`, then `createConfirmationToken`, then `checkout.updatePayment({ paymentId, card: { brand: brand.amadeus } })`. Brand only, **no BIN** on the Stripe path. The brand is mapped from Stripe's `payment_method_preview.card.brand` through `config.payment.pspCardBrands`. |
| 2 | `ota/backend/src/payments/payments.service.ts` header, "updatePayment" (lines 77-92) | Quotes the fee for the hint (card-fees.ts), sets the PaymentIntent amount, stores the fee lines. |
| 3 | `ota/backend/src/payments/card-fees.ts` `CardFees.quote` (lines 362-392) | Capability `cardFeeQuote` asked first (Amadeus: `true`, `amadeus.adapter.ts` line 307, a constant with no switch). The storefront's `flights.price` sends no card hints (`offer.js` lines 591-593), so the priced offer holds no fee and the engine's quote always runs. |
| 4 | `ota/backend/src/supply/engine/supply-engine.ts` `quoteCardFee` (lines 1974-1994) | Routes to the Amadeus adapter. |
| 5 | `card-fee-request.ts` `cardFeeRequest` (lines 86-108) | Flight Offers Price body: the stored confirmed offers verbatim, `payments: [{ brand, flightOfferIds }]`, query `include=credit-card-fees`. No office is sent on pricing (verify.md Q1f). |
| 6 | `card-fee-call.ts` lines 59-84 | `changedFares` (fare moved means 409), then `quotedCardFee`. `undefined` means `outcome: "unavailable"` with `SUPPLIER_ERROR` "The supplier's card fee could not be read." |
| 7 | `packages/errors/src/generated/catalogue.ts` line 338 | `SUPPLIER_ERROR` is status 502. |
| 8 | `ota/frontend/src/lib/errors.js` line 65; `i18n.js` line 835 | `SUPPLIER_ERROR` maps to state `supplier-error`, "The airline could not complete this request". |

Money effect: none. The PaymentIntent made by `checkout.createPayment` stays `requires_payment_method`.
- A new `createPayment` cancels the checkout's unconfirmed payments (`payments.service.ts` header, createPayment
  step 3).
- An expired checkout's unconfirmed payments get `payment.void` (`checkout-stripe.md` §2 step 8;
  `payments.processor.ts` header lines 5-6).

### 1.2 How to see the exact answer on the VM (read-only)

The Amadeus answer is stored, redacted, in the tenant's `supplier_requests`:
- the columns `request_id`, `amadeus_api`, `http_status`, `response_body`, `truncated` exist (tenant migration
  `0001_baseline.sql` lines 1082-1107);
- the client writes the row with the redacted response (`amadeus.client.ts` line 803; `supplier-requests.repository.ts`
  `supplierRequestBody`).

The console's "Supplier log" does not help here. It is an Amadeus tool, hidden for a Velexis connection
(`console-nav.tsx` lines 82-88, `amadeusTool: true`), and it lists only the OTA's own sources
(`console-operations.md` §2, Supplier log row).

Run this on the VM. It prints no secret, office id or order id: only the offer currency and the fee entries.

```
sudo -u postgres psql -d velexis -x -c "SELECT created_at, http_status, outcome, truncated,
  response_body->'data'->'flightOffers'->0->'price'->>'currency' AS offer_currency,
  request_body->'data'->'payments' AS card_hint,
  response_body->'included'->'credit-card-fees' AS card_fees
  FROM tenant_<OTA key>.supplier_requests
  WHERE request_id = '<requestId>' AND amadeus_api = 'FlightOffersPrice'
  ORDER BY created_at;"
```

- `<requestId>` is the `requestId` of the error JSON. The card-fee call passes the request's id (`card-fees.ts`
  line 382), and that is the error envelope's `requestId`.
- How to read the result:
  - `card_fees` entries whose `currency` differs from `offer_currency` are a currency mismatch.
  - An entry with no `amount`, or with an amount like `""`, is an unreadable amount.
- The 502 request line is also logged: the error filter logs AppErrors with status 500 or more (verify.md Q1a, the
  error filter), so `sudo journalctl -u velexis-ota-api --no-pager | grep -F '<requestId>'` finds it. The log does not
  hold the Amadeus body.

### 1.3 Ways around it at this commit

1. **The fee is in another currency.** Sell in that currency.
   - Open the console: the portal's "Open console" (`platform/frontend/src/lib/strings.ts` line 2855).
   - Go to "Settings", then "Storefront" (`console-nav.tsx` line 68), section "Currencies" ("The currencies travellers
     may choose; each must be an active currency with at most 2 decimals.", `settings/storefront/sections.tsx` lines
     131-135).
   - Add `<CUR>` to "Supported currencies" and save. The button is `Save ${title.toLowerCase()}`, so "Save currencies"
     (line 113).
   - With two or more currencies, the storefront header shows a "Currency" select (`header.js` lines 14 and 137-145;
     `i18n.js` `header.currency`). Choosing one shows "Prices will be shown in {currency} from your next search".
     Search again, then book.
   - The portal's create-OTA hint says the default currency "cannot be changed later" (`platform/frontend/src/lib/strings.ts`
     line 660). Adding a supported currency in the console is a different setting.
2. **Only one brand is affected.** Try another brand the OTA accepts. "Accepted card brands" defaults to VISA,
   MASTERCARD and AMERICAN_EXPRESS (`storefront-settings.mapper.ts` `DEFAULT_CARD_BRANDS`, line 185). A brand the
   answer lists no fee for costs 0. Test cards are in §3.
3. **The amount itself is unreadable, or every brand fails.** Nothing on the VM avoids the quote. `cardFeeQuote: true`
   is a constant (`amadeus.adapter.ts` line 307), and the airline-card path quotes the same fee
   (`payments.service.ts` header, airline_card step 2). A code change is needed. How a fee in another currency should
   be treated (refuse, convert, or zero) is the owner's product decision, so it is not proposed here.

## 2. The full checkout path, in order

Sources: `ota/docs/flows/checkout-stripe.md` §1-§3, `booking-orchestrator.service.ts` header (lines 9-80),
`ticketing-and-documents.md` §1-§3.

| # | Storefront (exact label) | API operation | Amadeus call (what it needs) | Stripe | On failure |
|---|---|---|---|---|---|
| 1 | Home "Search flights" | `flights.search` | Flight Offers Search. Needs an active connection; the office is **not** sent (verify.md Q1f). The currency is `currencyCode` (`search-request.ts` line 141). | — | 424 `SUPPLIER_NOT_CONFIGURED` (Topic A) |
| 2 | Offer page "Continue with this fare" (`offer.html` line 82) | `flights.price` with `include` bags, other-services, detailed-fare-rules (`offer.js` lines 9-11) | Flight Offers Price with the offer as stored | — | price page shows a changed price |
| 3 | Checkout page; travellers, contacts, extras; "Continue to payment" (`checkout.html` line 407) | `checkout.create`, `setTravelers`, `setContacts`, `setAncillaries`, `setRemarks` | Flight Offers Price with `additionalServices`, only when extras are chosen (`checkout-stripe.md` §2 step 2) | — | 422 field errors |
| 4 | Card page "Pay by card" | `checkout.createPayment {method: card, termsAccepted}` | — (only with a card hint, and the storefront sends none here) | PaymentIntent with `capture_method: "manual"` (`stripe.gateway.ts` line 545), 3-D Secure `any` when `require_3ds` (line 548). `require_3ds` defaults to true (tenant `0001_baseline.sql` line 76). Key `pi:create:<pay_id>`. | 502 `PAYMENT_PROVIDER_ERROR` |
| 5 | "Review total" | `checkout.updatePayment {card:{brand}}` | **Flight Offers Price, `include=credit-card-fees`, `payments:[{brand}]`** | PaymentIntent amount updated (`pi:update:<pay_id>:<version>`) | **the owner's 502 here** |
| 6 | "Pay {price}" (`payCard.pay`) | — | — | Stripe.js `confirmPayment` in the browser, with the 3-D Secure challenge in Stripe's frame; status `requires_capture` | Stripe's message under the element |
| 7 | Complete page, automatic | `checkout.complete {paymentId, expectedTotal}`, key `complete-<checkoutId>-<paymentId>` (`checkout-complete.js` lines 9-12) | Re-reads the PaymentIntent from Stripe, so **no webhook is needed** (`checkout-stripe.md` §2 step 5; guide step 20 "Why"). Re-prices with Flight Offers Price when the priced offer is older than `REPRICE_AFTER_MS` = 10 min (`booking-orchestrator.service.ts` line 575). | retrieve PI | 402, 409 `PRICE_CHANGED` (voided) |
| 8 | — | (same request) | **Flight Create Orders**. Needs travellers and contacts, remark `VELEXIS <reference>`, `formOfPayments` other `ACCOUNT` (`create-order-request.ts` line 43, header lines 19-24), `ticketingAgreement CONFIRM`, `queuingOfficeId`/`ownerOfficeId` from the connection (`orderBodyOffices`). `automatedProcess` only with a booking queue, and `booking_queue_number` has no default (tenant `0002` line 152). `issue=false` under the default `issue_after_payment` (`0001` line 70; `ticketing-and-documents.md` §1). | — | see §2.2 |
| 9 | — | (same) | Check payable: no call for Amadeus (`checkout-stripe.md` §2 step 6) | — | — |
| 10 | — | (same) | — | **capture** `pi:capture:<pay_id>:<amount>` | booking `confirmed`, ticketing `manual_review`, `payment.capture_retry` 10 min later |
| 11 | — | (same) | **Flight Order Issue**, Request ticketing (`issue-request.ts`). The body holds the `other` form of payment only. | — | ticketing `failed`; retries +5 min, +15 min, +1 h, then every 2 h, at most 8, until deadline − 2 h (`ticketing-and-documents.md` §3 step 3) |
| 12 | Confirmation page: "Your tickets are issued", or "There is a problem with your tickets", or "Your tickets are being issued. We will e-mail you when they are ready." (`i18n.js` lines 504, 514, 524) | `bookings.get`, `bookings.getTicketingStatus` | — | — | — |
| 13 | E-mails, in Mailpit | worker outbox | — | — | `booking.confirmed` with the itinerary PDF; `booking.ticketed` with the e-ticket receipts (`ticketing-and-documents.md` §3 step 7) |

Later, in the background:
- `bookings.sync_scan` re-reads active bookings with Flight Order Management GET (`ticketing-and-documents.md` §3
  step 5).
- The ticketing job does a GET, then Flight Order Issue.

### 2.2 A made-up office at Flight Create Orders: what the OTA does

The office goes into the body (`orderBodyOffices` with `fill`, `amadeus.client.ts` lines 963-995). What Amadeus test
answers to an office that does not exist is **UNSURE** (verify.md, Open). The OTA classifies the answer with
`createFailureKind` (`order-failures.ts` lines 66-83) and `codeForStatus` (`error-mapper.ts` line 94):

| Amadeus answer | Code | Outcome | Money | Traveller sees |
|---|---|---|---|---|
| 4xx other than 401/403/429 (e.g. 400 invalid data) | `422 SUPPLIER_REJECTED` (a `REJECTION_CODES` member, lines 24-32) | `rejected` | **PaymentIntent cancelled** (`voidPayment`, `booking-orchestrator.service.ts` line 2425; `stripe.gateway.ts` `void`, `paymentIntents.cancel`). Booking `failed`, checkout reopened. **No refund is needed: nothing was captured yet.** | "Your booking did not go through" / "The airline could not confirm it. You have not been charged." (`checkout-complete.js` `NOT_BOOKED_CODES` line 71, lines 510-517; `i18n.js` lines 497 and 876) |
| 403 | `403 OFFICE_NOT_ALLOWED` | `not_sent` | Booking `failed`, **authorisation kept**, checkout still `payment_pending` (`afterCreateFailure`, lines 2393-2396). The checkout expiry later voids it (`checkout-stripe.md` §2 step 8). | not in `NOT_BOOKED_CODES`; which state the complete page shows was not checked |
| 401 (after a token retry), 429 | `502 SUPPLIER_ERROR` / `503` | `not_sent` | as for 403 | "Your booking did not go through" (`SUPPLIER_ERROR` is a not-booked code) |
| 5xx, timeout, unreadable answer | `504 SUPPLIER_TIMEOUT` | `unknown` | Booking `pending`, reconciliation for 15 min (`RECONCILE_WINDOW_MS`). **Without a booking queue the order cannot be searched for.** After the window: booking `failed`, `payment.void`, e-mail `booking.not_confirmed`, and a staff alert "check the office by hand" (`reconcile.service.ts` header lines 61-67). | "We are confirming your booking with the airline", then the not-confirmed state |

In every row the capture never happened: capture is step 10, after a created order. So no Stripe refund is ever made
for a failed Create Orders. To test bookings for real, the OTA needs a real Amadeus-issued test office. Swapping a
placeholder takes five steps: verify.md, missing point 3.

## 3. Stripe test cards

AGENTS.md line 124: "Test cards are Stripe's documented test numbers only."

| Card | What it tests here | In the repository? |
|---|---|---|
| 4242 4242 4242 4242, any future expiry, any CVC, any postal code | Success, brand Visa, so the quote uses `VISA`. The guide's own booking test (gcp-minimal.html step 20). | yes: `tools/e2e/support/stripe.ts`, `tools/e2e/README.md`, `guidebook/content/journeys/book-with-stripe.json` |
| 4000 0027 6000 3184 | 3-D Secure challenge, then "Complete" in Stripe's test frame | yes: `checkout-stripe.md` §6; OFE-017 step 2; `tools/e2e/support/stripe.ts` |
| 4000 0000 0000 0002 | Generic decline. Stripe.js error under the element; payment stays `requires_payment_method`; "Try another card" (`checkout-stripe.md` §3) | yes, but only in airline-card and leak tests (`checkout-airline-card.e2e.ts`, `pan-absence.int.test.ts`) |
| 5555 5555 5555 4444 | Success, brand Mastercard, so the quote uses `MASTERCARD` | yes, in unit and integration tests (`card-brand.test.js`, `airline-card-completion.int.test.ts`) |
| 3782 822463 10005 | Success, brand American Express, so the quote uses `AMERICAN_EXPRESS` | yes, in unit tests (`card-validation.test.ts`, `card-brand.test.js`, `pay-airline.test.js`, `redact-payload.test.ts`, `orders.test.ts`) |
| 4000 0000 0000 9995 | Decline, insufficient funds | **no** (Stripe's documentation only) |
| 4000 0000 0000 0259 | Payment succeeds, then Stripe opens a dispute | **no** (Stripe's documentation only). It needs the webhook (§4) |

How the brand reaches the quote:
- The card-fee quote uses the **brand of the test card and nothing else**. The page sends `card: { brand }` with no BIN
  (`checkout-pay-card.js` line 824-826).
- The brand mapping is `STRIPE_CARD_BRANDS` (`ota/backend/src/storefront/storefront.mapper.ts` lines 352-362): `visa`
  to VISA, `mastercard` to MASTERCARD, `amex` to AMERICAN_EXPRESS, `diners` to DINERS.
- A brand outside "Accepted card brands" shows the "We cannot take this card" message (`brandMessage`).

3-D Secure: `require_3ds` is on by default, so Stripe is asked for 3-D Secure `any`. Its test frame may therefore
appear for 4242 too (Stripe behaviour, not shown in the repository). The setting is "Always ask for 3-D Secure on card
payments" under "Policies" (`sections.tsx` line 217).

## 4. One complete booking, then every after-sale process on the toy VM

### 4.1 Before the booking (one-time)

1. A **real Amadeus test office** assigned to the OTA (Topic A, verify.md).
2. The card-fee issue resolved (§1.3). Without that, no Stripe checkout passes "Review total".
3. The **Stripe test webhook**, for refunds and disputes (table 4.3).
   - In the Stripe Dashboard: endpoint `https://api.ota.<domain>/webhooks/stripe/velexis/test` with the seven events
     the guide lists (`gcp-minimal.html` lines 777-800; `WEBHOOK_URL`, line 2315).
   - On the VM: its `whsec_…` set as `STRIPE_WEBHOOK_SECRET_VELEXIS_TEST` in `/etc/velexis/ota-backend.env`
     (`ENV_FILES`, line 2388).
   - Check it without printing it: `sudo grep -c '^STRIPE_WEBHOOK_SECRET_VELEXIS_TEST=whsec_' /etc/velexis/ota-backend.env`
     prints `1` when set.
   - The guide says that without the webhook "refunds, declines, cancellations and disputes never reach Velexis".
4. Optional settings, all in the console under "Settings", then "Storefront":
   - **"Features"**: tick "Self-service cancellation" ("Travellers may cancel from their booking's page.",
     `sections.tsx` lines 206-209), then "Save features". It is off by default:
     `features["selfServiceCancellation"] === true` (`cancellation.service.ts` line 495).
   - **"Policies"**: "Ticketing" (line 212) with "Issue after payment" (default), "Issue at booking" or "Manual review"
     ("Every booking waits for staff to issue it in the OTA admin.", `settings-rules.ts` lines 151-169).
     "Manual review" keeps the authorisation uncaptured, so the void path can be tested (4.3).
   - **"Operations"**: the booking queue, so a Create Orders timeout can be reconciled (§2.2).

### 4.2 The booking

This is guide step 20 (`gcp-minimal.html` lines 1840-1885):
1. On `https://<OTA key>.<storefront host>/`, search a busy route a few weeks ahead. More than 3 hours ahead is needed
   for self-service cancel: `cancelDepartureReasonOf`, `change-and-cancel.md` §3 step 3.
2. Choose an offer, then "Continue with this fare".
3. Fill travellers and contact, accept the terms, then "Continue to payment".
4. On the card page, enter the card, choose "Review total", then "Pay {price}", then complete 3-D Secure if asked.
5. Wait for the confirmation page.

### 4.3 What can be tested afterwards

Console URL: the portal's "Open console". The environment badge reads "TEST" (`env-banner.tsx` line 20).

| Process | Exact UI path and labels | Amadeus | Stripe webhook | Built? |
|---|---|---|---|---|
| Bookings list and detail | "Bookings" (`console-nav.tsx` line 44), then the booking. Tabs "Overview", "Travellers and contacts", "Tickets and documents", "Payments", "Timeline and notes", "Staff actions" (`sections.tsx` lines 148-155). "Amadeus order" is hidden for a Velexis connection (`bookingTabs`, line 175). The "Supply" row reads "Velexis" (`lib/supply.ts` `VELEXIS_SUPPLY_LABEL`). | no (a refresh does a GET) | no | yes (OBE-061, OAD-006/007 ✅) |
| Resync | "Resync from the supplier" (`patch-form.tsx` line 762) | Flight Order Management GET | no | yes (OBE-062 ✅) |
| Notes | "Timeline and notes", then "Add a note". Field "Note", checkbox "Visible to the customer in their booking's timeline", button "Add note" (`note-form.tsx` lines 27-36) | no | no | yes |
| Edit order / tell traveller | "Edit the order", then e.g. "Edit the … contact"; tick "E-mail the traveller about the change"; "Save to the order" (`patch-form.tsx` lines 260-282) | Flight Order Management PATCH | no | yes |
| **Resend confirmation** | **Does NOT exist.** No booking operation resends it: `grep resend` finds only `auth.resendVerification`. The nearest is the patch above with the e-mail box, which sends `booking.updated` with the itinerary (`ticketing-and-documents.md` §3 step 7 table). | — | — | not built, not planned |
| Issue tickets (after a failure, or under "Manual review") | "Issue tickets", dialog "Issue the tickets of {reference}?", box "E-mail the e-ticket receipts to the traveller", confirm "Issue tickets" (`issue-dialog.tsx` lines 34-53). It captures first. | GET, then Flight Order Issue | no | yes (OBE-063 ✅) |
| Cancel by staff | "Cancel the booking". Dialog "Cancel {reference}?", "Reason category" (`CANCEL_REASON_CODES`, `action-rules.ts` lines 145-153), "The money", "E-mail the cancellation to the traveller" (`cancel-dialog.tsx` lines 62-110). Supplier step text: release, void or request_only. | GET, then **DELETE** (release or void) | refund status only, see below | yes |
| — money, captured payment | "Refund nothing" / "Refund everything still refundable (…)" / "Refund an amount" | — | **yes** for the final status: the refund row stays `processing` until `charge.refunded` (`payments.processor.ts` header lines 65-68) | yes |
| — money, authorised payment ("Manual review" policy) | "Release the whole authorisation (…)" (**this is the void**: "The authorisation is voided: the traveller is not charged."), "Release an amount, capture the rest", "Capture the whole authorisation (…)" | — | **no**: the void and capture states come from Stripe's answer (`cancellation.service.ts` header, the money step) | yes |
| Capture by staff | "Payments" tab or "Payments" page (`console-nav.tsx` line 57), then "Capture". "Capture payment {id}?", "Amount to capture ({CUR})". Empty means the whole authorisation (`payment-dialogs.tsx` lines 35-40). | no | no | yes (OBE-068 ✅) |
| Refund, full or partial | "Refund". "Refund payment {id}?", "Still refundable:", "Amount to refund ({CUR})", "Reason category" (`REFUND_REASONS`, lines 158-165). Text: "The refund is recorded at once and sent to Stripe by the payments queue; the traveller sees it as requested until Stripe confirms it." (lines 41-46) | no | **yes** to reach "succeeded" (`refund.succeeded` comes from the webhook, `stripe-events.processor.ts` header lines 33-37) | yes |
| A standalone "Void payment" button | **Does NOT exist.** The only console payment actions are "Capture" and "Refund" (`PAYMENT_STRINGS`). A void happens through cancel (authorised, "Release the whole authorisation"), a rejected Create Orders, checkout expiry, or the review closure. | — | — | by design |
| Dispute | Card 4000 0000 0000 0259. The webhook writes `payment.dispute_created` (console payment, "Events") and a `staff.manual_review` alert e-mail, to `ops_alert_email`, else the owners, else `OPS_ALERT_EMAIL`. "Disputes are alerted, not managed, in the MVP" (`stripe-events.processor.ts` lines 38-41). | no | **yes** | alert only |
| Decline | Card 4000 0000 0000 0002 on the card page | no | optional: the page reads Stripe itself | yes |
| Traveller: guest access | The confirmation sets the `__Host-vx_bt` cookie. Or "Find your booking": "Booking reference", "Last name", "Find my booking" (`lookup.html` lines 26-77). | refresh GET | no | yes (OBE-047, OFE-016 ✅) |
| Traveller: manage booking | Booking page, "Manage your booking": "Change contact details", "Cancel booking"; "Refresh from airline" (`booking.html` lines 61-108). "Cancel booking" shows only with "Self-service cancellation" on. Otherwise "This booking can no longer be cancelled online." | PATCH (contacts); GET with `fareRules=refunds`, then DELETE (cancel) | refund status of a captured payment: yes | yes (OBE-048/049, OFE-015 ✅) |
| Platform admin | `<platform host>` admin: "Tenants", then the OTA, then the "Connections" tab, "Payments" panel ("Stripe, Test", "Velexis Stripe account"; `strings.ts` lines 544-546 and 1509). **No per-booking or per-payment view exists in the platform**: the platform never reads tenant schemas (CLAUDE.md rule 5). "Settlements" holds **live** statements only when `APP_ENV=production` (`settlementEnvironment`, `settlement-generator.ts` lines 112-115), so test payments never appear on the toy VM. "Stripe events" is the platform's own inbox (`/webhooks/stripe/billing` and `/webhooks/stripe/connect-accounts`), not the OTA's payment webhook (`/webhooks/stripe/velexis/:environment`). | — | — | — |
| Stripe side | Stripe Dashboard, test mode: Payments. Shows uncaptured, captured, refunded and cancelled PaymentIntents. | — | — | — |

What Amadeus's test environment may not do (UNSURE: none of this was recorded, OBE-027 open):
- **Issue tickets.** The guide itself expects "There is a problem with your tickets when Amadeus's test environment
  does not issue them" (step 20). Then the booking is `confirmed` with the payment **captured** (capture comes before
  the issue under "Issue after payment"), and the ticketing job retries per the schedule.
  - When it gives up: `staff.ticketing_failed` and `booking.ticketing_delayed` (`ticketing-and-documents.md` §3
    step 4).
  - The cancellation mode is then `release` (nothing ticketed), and the money is a Stripe **refund**, which needs the
    webhook to show "succeeded".
- **Accept the DELETE.** If Amadeus refuses it, the cancellation becomes a request (`202`).
  - For a Velexis-supplied booking, the dialog says to write to Velexis support (`CANCEL_STRINGS.velexis`).
  - The case tools for this (OBE-198, OAD-028) are not built.
- **Make schedule changes or airline cancellations happen.** The sync only reports what the order shows.
- **The void window ("issued today").** It applies only if tickets were issued.

## 5. Built or planned (`ota/docs/plans/agent-tasks.md` at 2cec5e1d)

**Built (✅)** — the whole Stripe path and its after-sales:
- OBE-039 webhooks; OBE-040 voids, capture retries, refunds and the authorisation watch;
- OBE-042 orchestrator; OBE-043 reconcile; OBE-044 ticketing retries; OBE-045 sync;
- OBE-046/047 customer bookings and guest access; OBE-048 contacts; OBE-049 cancellation with the money step;
- OBE-053 to OBE-056 documents and e-mails; OBE-061 to OBE-063 and OBE-068 console bookings, issue, cancel and
  payments;
- OBE-099 and OAD-022 review closure;
- OAD-006 to OAD-008 and OAD-011 console pages; OAD-027 open-cases list;
- OFE-012/013/015/016 storefront pages.

**Not built or not finished — do not look for them:**
- OBE-027: confirm the Amadeus error table against the test environment. No Status line; it waits for "the Amadeus
  credentials and a person's test recordings" (line 606; roadmap line 381). So the **real test answers (card fees,
  Create Orders, Issue) have never been recorded**.
- OFE-017: the guest Stripe end-to-end journey. Status "in progress … pending: the nightly run with the Stripe test
  keys" (line 1630). So the full Stripe path has not yet been proven end to end.
- OAD-023 todo: keep the last action's message on the booking page after it re-renders.
- OBE-178 todo: send `booking.ticketing_problem`. The template exists, but nothing sends it yet
  (`ticketing-and-documents.md` §3, the 2026-12-13 note).
- OBE-198, OBE-199, OBE-200 and OAD-028 todo: cases for cancel requests, schedule changes and lost orders, with the
  refund proposal.
- OBE-171 todo: capture deadline. OBE-209 and OBE-210 todo: PKFare void and refund (PKFare only).
- OBE-213 todo: paid bags after ticketing.
- Deferred by scope (`ota/docs/scope.md` §3.3 and §3.4):
  - extras after booking (`bookings.getAncillaries`, `.addAncillaries`, `.createPayment`);
  - the automatic airline `refund` mode after the void window;
  - traveller document changes (`403 FEATURE_DISABLED`);
  - `console.bookings.create`;
  - raw Amadeus write operations.
- Also not present: a "resend confirmation" action, a standalone void button, dispute handling beyond the alert, and
  credit notes (`change-and-cancel.md` §3 step 7).

## 6. Open points

1. Amadeus's actual `credit-card-fees` entry, its currency and amount form, in the Enterprise test answer. §1.2's
   query settles it on the VM.
2. Whether Amadeus test answers fees for other brands, or for a different `currencyCode`, in a readable form.
3. What Amadeus test answers to a made-up office at Flight Create Orders (400, 403 or another), and therefore which
   row of §2.2 applies.
4. Whether Amadeus test issues tickets and accepts the DELETE for these offices.
5. Whether Stripe test mode shows the 3-D Secure frame for 4242 with `request_three_d_secure: any`, and when 0259 opens
   its dispute for a manual-capture PaymentIntent (Stripe behaviour, outside the repository).
6. Whether the OTA's storefront currency on the VM is EUR. It is unknown here, and the stub answers fees in EUR only.
