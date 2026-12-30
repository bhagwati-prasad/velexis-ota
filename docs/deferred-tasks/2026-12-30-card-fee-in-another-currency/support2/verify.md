# Adversarial verification of reports A (card fee), B (booking), C (workaround), repository at 2cec5e1d (read only)

Every claim below was checked by reopening the cited file at 2cec5e1d. Nothing in the repository was changed. No Amadeus,
PKFare or Stripe host was called. The local secrets folder and the proof folders were not read. Placeholders:
`<requestId>`, `<OTA key>`, `<checkout id>`, `<payment id>`, `<PaymentIntent id>`, `<storefront host>`.

Marks: CONFIRMED (the code says exactly this), WRONG (correction and evidence follow), UNSURE (the repository cannot
settle it), IMPRECISE (the point stands, a detail is off).

## Corrections first

1. WRONG (B §2 row 8, B §2.2 last row, B §4.1 item 4 "Operations", B summary "With no booking queue set (no default)").
   - The column `booking_queue_number` has no DB default (tenant `0002` line 152), but provisioning writes 50.
     `STOREFRONT_SETTINGS_DEFAULTS.bookingQueueNumber: 50`, category 0, with the comment "The Velexis shared offices
     reserve queue 50 for new orders" (`ota/backend/src/provisioning/seeds/storefront-settings.seed.ts` lines 19-29).
     `columns0002Of` writes it (lines 41-48), called by `seedStorefrontSettings` (line 91; `seeds/index.ts` line 57).
   - So on a provisioned OTA, Create Orders sends `automatedProcess` `IMMEDIATE`. It names queue 50 and the queuing
     office (`create-order-request.ts` lines 20-21, 216-225).
   - The reconciliation does not end in `no_queue` either. `findBookingOrder` (`reconcile.service.ts` lines 1368-1397)
     searches queue 50 of the queuing office.
   - With a made-up office that search probably fails. A search that is not complete leads, at `reconcile_until`, to
     OADR-0003's manual review: the booking stays `pending` with its authorisation, nothing is voided, and
     `ticketing_status` is `manual_review` (`reconcile.service.ts` header lines 61-70). B instead says "failed, void,
     `booking.not_confirmed`". That path needs a complete search that finds nothing, or no queue.
   - UNSURE what Amadeus test answers to a Queue List with a made-up office.
   - The "Operations" step (B §4.1 item 4) is not needed: the console already shows "Booking queue number" filled in
     (`sections.tsx` lines 282-285).
2. IMPRECISE (A summary, A §5.2 table "A Visa debit card still maps to VISA"; C §2.3).
   - This holds only for the default "Accepted card brands". The mapping follows the OTA's list:
     - `cardBrandsOf` (`storefront.mapper.ts` lines 843-849) maps the list through `STRIPE_CARD_BRANDS` (lines 352-362).
     - `acceptedBrand` takes the first entry whose `psp` matches (`checkout-pay-card.js` lines 183-192).
   - The list is a checkbox group, "Accepted card brands" (`sections.tsx` lines 749-756, `CARD_BRANDS` in
     `settings-rules.ts` lines 173-187). So unticking "Visa" and ticking "Visa Debit" or "Visa Electron" sends Stripe's
     `visa` card to Amadeus as `VISA_DEBIT` or `VISA_ELECTRON`.
   - The same works for `mastercard`: tick "Mastercard Debit" or "Maestro" instead. See missing point 3.
3. IMPRECISE (B summary, B §1 "the task that would record real test answers, OBE-027").
   - OBE-027 step 1 records "search, price, upsell and the error cases", and asks Amadeus about queue 50
     (`ota/docs/plans/agent-tasks.md` lines 606-617). It names neither the card-fee call, nor Create Orders, nor Issue.
   - The point "no real card-fee answer was ever recorded" stands (fixture `credit-card-fees.json` is
     `"source": "synthetic"`).
4. IMPRECISE (B §2 table rows 3-4). `checkout.createPayment` is sent by the checkout page's "Continue to payment" button
   (payment step, busy label "Preparing the payment…", `checkout.html` lines 403-407; `checkout.js` lines 1237-1242).
   It is not sent from the card page. The card page (h1 "Pay by card", `pay-card.html` line 33) starts at "Review total".
   B's summary gives the right order.
5. IMPRECISE (C §0 step 2, C §0 step 3).
   - The method is `PaymentsService.update`, not `updatePayment` (`payments.service.ts` line 1159).
   - The storefront's `flights.price` is called by `offer.js` (line 591, `PRICE_INCLUDE` line 59), not `price.js`. C's
     conclusion stands: no card hints are sent.
6. IMPRECISE (A §6.1 command). `--since "-2h"` is valid journalctl syntax, but it can miss the event. The payment the
   owner posted was last updated on the evening of 2026-12-29. Use `--since today`, or a wider window, with the same
   `grep -F '<requestId>'`.

Nothing else in the three reports was found wrong. The claim-by-claim list follows.

## 1. The exact condition and every branch to "The supplier's card fee could not be read."

- CONFIRMED: one source only.
  - `grep -rn "card fee could not be read"` finds `card-fee-call.ts` line 81 and its test `card-fee-call.test.ts`
    line 156, nothing else.
  - The envelope keeps the AppError's message (`error.filter.ts` lines 64-68, `toErrorEnvelope`).
  - `SUPPLIER_ERROR` is status 502 (`packages/errors/src/generated/catalogue.ts` line 338).
- CONFIRMED: an Amadeus error never gives this text.
  - Every `AppError` thrown by `quoteAirOffers` goes to `failedPrice` (`card-fee-call.ts` lines 52-57;
    `price-call.ts` lines 50-58), which keeps the client's own error.
  - An HTTP 500 also maps to `SUPPLIER_ERROR`, but with the mapper's message (`error-mapper.ts` lines 11, 94-108).
- CONFIRMED: the order is fare check first (`changedFares`, line 61, gives 409 `PRICE_CHANGED`), then the fee. The test
  "checks the fare before the fee" (`card-fee-call.test.ts` lines 137-145) pins this.
- CONFIRMED: an answer without `flightOffers` counts as a moved fare. `readPricingReply` gives `[]`, and `changedFares`
  flags every missing id (`card-fee-request.ts` lines 79-82).
- CONFIRMED: `quotedCardFee` (`card-fee-request.ts` lines 41-65).
  - Skipped without effect: an entry that is not an object, a `brand` not strictly equal to the requested one (line 53),
    or a `flightOfferId` not among the offer ids (line 54).
  - `undefined` for a matching entry when any of these holds (line 59):
    - `amount` is not a string, or fails `/^\d+(?:\.\d+)?$/`;
    - `currency` is not a string, or is not `query.currency`.
  - Otherwise the sum is returned with `toFixed(minorUnits)` (line 64).
- CONFIRMED: no `credit-card-fees` member, or no entry for the brand, gives `"0.00"`. Tests: `card-fee-request.test.ts`
  lines 33-35 (DINERS, and `{}` gives "0") and `card-fee-call.test.ts` lines 108-122.
- CONFIRMED: other brand spellings (VI, CA, AX) are skipped silently and give 0. No two-letter code exists in the code.
- CONFIRMED (extra detail): `included["credit-card-fees"]` is read as a map (`isRecord`, line 48). An array, or any
  other shape, also gives 0, never this error. The specification defines it as a map: `additionalProperties`
  `CreditCardFee` (`FlightOffersPrice_v1_Version_1.15_swagger_specification.json`).
- CONFIRMED: minor units are rounded, never refused (`Money` ROUND_HALF_UP, line 12).
- CONFIRMED: the checkout currency is the priced offer row's: `CardFees.prepare` sets `currency: row.currency`
  (`card-fees.ts` lines 331 and 349). It is the search currency: `requested ?? currencyHeader ??
  settings.defaultCurrency` (`searches.service.ts` around line 411).
- CONFIRMED: the test with the owner's exact error is a USD entry against an EUR checkout (`card-fee-call.test.ts`
  lines 147-158).
- CONFIRMED: the BIN is not sent from the Stripe page. The page sends only `{ brand: brand.amadeus }`
  (`checkout-pay-card.js` lines 824-827), and `cardFeeRequest` omits `binNumber` without one (`card-fee-request.ts`
  line 100).
- CONFIRMED: the office is not the cause.
  - `quoteAirOffers` is office kind `shopping` (`limits.ts` lines 135-143).
  - The `shopping` case sends no office; it is used only for the log and the row (`amadeus.client.ts` lines 1021-1027).
- UNSURE (not settled by the repository): which of currency, missing amount or non-decimal amount applies. Strongest
  suspect: currency. See missing point 1: the owner's checkout is in USD, and the stub never answered anything but EUR.

## 2. When the quote runs, and whether anything skips it

- CONFIRMED: `PaymentsService.create` quotes only when `body.card` is present (`payments.service.ts` lines 475-476,
  `prepareCreate` lines 808-818; quote at line 495). The storefront never sends `card` on create:
  - `checkout.js` lines 1237-1242;
  - `renew` in `checkout-pay-card.js` lines 630-635.
- CONFIRMED: `PaymentsService.update` (lines 1159-1300).
  - Stripe card or airline-card payment of a checkout only.
  - `requires_payment_method` only.
  - `checkBrand` first (line ~1200; `422 UNPROCESSABLE` `card_brand_not_accepted`, lines 1475-1482).
  - Same brand and BIN as stored: no quote (line ~1202).
  - Otherwise `CardFees.prepare`, then `CardFees.quote(..., "checkout.updatePayment")` outside any transaction.
- CONFIRMED: `CardFees.quote` (`card-fees.ts` lines 362-392).
  - The capability comes first: without it, fee 0 `skipped`.
  - Then the fee the priced offer holds (`pricedOfferCardFee`, same strict currency rule, lines 157-173).
  - Then `SupplyEngine.quoteCardFee`, and `throw answer.error` for any outcome but `priced`.
- CONFIRMED: the capability is a frozen constant.
  - `AMADEUS_CAPABILITIES.cardFeeQuote: true` (`amadeus.adapter.ts` lines 300-310).
  - `capabilitiesOf` returns `routeByRow(...).adapter.capabilities` with no setting (`supply-engine.ts` lines
    1595-1597).
  - `quoteCardFee` adds no hook and no fallback (lines 1974-1994).
  - PKFare is `false` (`pkfare.adapter.ts` line 102).
- CONFIRMED: nothing depends on plan, environment, Stripe mode or Velexis versus own supply. A grep finds no `CARD_FEE`
  or surcharge variable in `config.ts` or the env example, and nothing on card fees in `platform/` or `deploy/`.
- CONFIRMED: no page skips "Review total". `submitPay` returns without a review (`checkout-pay-card.js` lines 869-872).
- CONFIRMED: `paymentTiming` cannot be changed. Anything but `authorize_before_booking` is refused
  (`payment_timing_not_supported`, `storefront-settings.service.ts` lines 54 and 302). So `pay_later` offers no way
  round the card step.
- CONFIRMED: the airline-card path quotes the same fee (`payments.service.ts` header, airline card step 2), and
  `AIRLINE_CARD_ENABLED=false` (`config.ts` lines 444-448; env example lines 96-100).
- WRONG by omission, all three reports: "nothing skips it" holds for the storefront, but not for `checkout.complete`.
  See missing point 4. The API's completion of a Stripe card payment does not require that a fee was ever quoted.

## 3. What "Try again" does

- CONFIRMED: `SUPPLIER_ERROR` maps to `supplier-error` (`errors.js` line 65; `SUPPLIER_REJECTED` maps there too).
- CONFIRMED: the title is `t("state.supplier-error")`, "The airline could not complete this request" (`i18n.js`
  line 835). `pageStateFor` uses the i18n text, never the API message (`errors.js` lines 144-156).
- CONFIRMED: no `stateHint.supplier-error` key exists (grep finds only `stateHint.supplier-not-configured`, line 857).
- CONFIRMED: `supplier-error` is not in `FINAL_STATES` (`checkout-pay-card.js` lines 92-101).
  - `failUpdate` renders "Try again" (`app.retry`, `i18n.js` line 19) with `onRetry: () => el.reviewButton.click()`
    (line 764).
  - The request id is shown only for `unexpected` and `validation` (line 763).
- CONFIRMED: Retry runs `submitReview` again. That means `elements.submit()`, a new confirmation token, the same
  `updatePayment`, and, since the failure stored nothing, the same deterministic Flight Offers Price request. It does
  not reprice and does not create a payment. Only `PAYMENT_NOT_UPDATABLE` and `PRICE_CHANGED` call `renew`
  (lines 712-739).

## 4. Can another brand, carrier, route or currency avoid it (by the code)?

- CONFIRMED: the code checks brand, offer ids, currency and amount format, never the carrier, route or BIN.
- CONFIRMED: another brand avoids it only if Amadeus lists no entry for that brand (fee 0), or a usable one. The test
  cards Mastercard 5555 5555 5555 4444 and Amex 3782 822463 10005 map to `MASTERCARD` and `AMERICAN_EXPRESS`. Both are
  in the default list (`0001_baseline.sql` line 75; `DEFAULT_CARD_BRANDS`, `storefront-settings.mapper.ts` line 185).
- CONFIRMED with a caution: another offer, carrier, route or date can pass on the same condition.
  - The stub's `creditCardFeesFor` answers one entry for every posted brand, `"0.00"` for an unlisted one, always in the
    fixture's currency (`tools/amadeus-stub/src/handlers/pricing.ts` lines 190-216).
  - If real Amadeus behaves like the stub (an entry for every brand, in its own currency), no brand, carrier or route
    helps. Only the currency does. UNSURE: no recording exists.
- CONFIRMED: another selling currency avoids it if the cause is the currency.
  - A search in the fee's currency gives a priced offer and a checkout in it.
  - Offers in another currency are dropped at merge (`merge.ts` lines 7-8), and the price must stay in the stored
    currency (`priced-offer-reader.ts` lines 74-79).
- CONFIRMED: pricing with card hints does not help (`pricedOfferCardFee`, same currency rule).

## 5. Settings claimed to change it

- CONFIRMED: "Settings" → "Storefront" (`console-nav.tsx` line 68) → tab "Locales and markets"
  (`settings-rules.ts` line 73) → section "Currencies".
  - The description is "The currencies travellers may choose; each must be an active currency with at most 2
    decimals." (`sections.tsx` lines 131-135).
  - Fields: "Default currency" ("Like EUR.") and "Supported currencies" ("Separated by commas, the default included; at
    most 20."), lines 185-188.
  - The button is `Save ${title.toLowerCase()}`, so "Save currencies" (line 113).
- CONFIRMED: the console may also change "Default currency". The service checks only an active currency, at most 2
  decimals, and default among supported (`storefront-settings.service.ts` header lines 44-48, lines 277-288).
  - The portal's create form says "The currency your storefront sells in. It cannot be changed later."
    (`platform/frontend/src/lib/strings.ts` line 660), so the two texts disagree.
  - B noted the portal text. C's "or set it as Default currency" is allowed by the code.
- CONFIRMED: the storefront header shows a "Currency" select only with two or more currencies. A change shows "Prices
  will be shown in {currency} from your next search" (`components/header.js` lines 14-20 and 137-145; `i18n.js` lines
  26-28). A new search is needed: the currency is fixed at search.
- CONFIRMED: "Fees" (`/settings/fees`) only adds `payment_card` lines (`cardFeeTotal`, `card-fees.ts` line 240).
- CONFIRMED: the tab "Payments" holds only "Airline card" (`STOREFRONT_TABS`, `settings-rules.ts` line 76).
- CONFIRMED: "Accepted card brands" ("For Stripe and airline-card payments; at least one.", `sections.tsx` lines
  218-219). Correction 2 adds that it also changes which brand string is quoted.
- CONFIRMED: no platform-admin, env or per-source switch for the card fee exists.

## 6. Checkout order and money

- CONFIRMED: the order of the steps.
  1. Search.
  2. "Continue with this fare" (`offer.html` line 82): `flights.price`.
  3. Checkout steps, then "Continue to payment" with the terms box ("I accept the terms and conditions, the privacy
     policy and the fare rules.", `checkout.html` line 396). This is `checkout.createPayment`: a PaymentIntent with
     `capture_method: "manual"` and `request_three_d_secure` `any` when `require_3ds`
     (`ota/backend/src/payments/stripe/stripe.gateway.ts` lines 545-548; `require_3ds` default true,
     `0001_baseline.sql` line 76).
  4. "Review total" (`pay-card.html` line 77; busy text "Checking the card fee…", `i18n.js` line 468):
     `checkout.updatePayment` and the card-fee Flight Offers Price.
  5. "Pay {price}" (`i18n.js` line 474): Stripe.js `confirmPayment`.
  6. The complete page: `checkout.complete`, which re-reads the PaymentIntent, so no webhook is needed
     (`checkout-stripe.md` §2 step 5).
  7. Create Orders, Check payable (no call for Amadeus), capture, issue (`booking-orchestrator.service.ts` header
     lines 9-80).
- CONFIRMED: the card fee comes before the Stripe confirmation. When it fails, nothing is held or charged.
  - The quote throws before `gateway.updateAmount` and before the storing transaction (`payments.service.ts` lines
    1219-1232).
  - The payment JSON the owner posted agrees: `status requires_payment_method`, `amountAuthorized 0.00`, `cardFee null`,
    `cardHint null`, `captureMethod manual`, `threeDSecure.required true`.
- CONFIRMED: an unconfirmed payment is cancelled by a new `createPayment` (README line 459, "Not yet confirmed payments
  of the checkout are cancelled by a new one"). The checkout expiry queues `payment.void` (`checkout-stripe.md` §2
  step 8).
- CONFIRMED: `REPRICE_AFTER_MS = 10 * 60_000` (`booking-orchestrator.service.ts` line 575);
  `RECONCILE_WINDOW_MS = 15 * 60_000` (`reconcile.service.ts` line 195).
- CONFIRMED: Create Orders failures (`order-failures.ts` lines 66-83; `error-mapper.ts` lines 94-108).
  - A 4xx whose mapped code is in `REJECTION_CODES` (a plain 400 becomes `SUPPLIER_REJECTED`) is `rejected`: the
    PaymentIntent is voided and the booking fails.
  - 401, 403 (`OFFICE_NOT_ALLOWED`) and 429 are `not_sent`: the booking fails and the authorisation is kept.
  - 5xx, a timeout or an unreadable answer is `unknown`: the booking stays `pending` with the 504.
  - Capture only comes after a recorded order, so no refund is needed.
  - Precision: "rejected" needs a mapped code in `REJECTION_CODES`. A 4xx mapped to another code is `not_sent`.
- CONFIRMED: complete-page texts. "Your booking did not go through" (`complete.notBooked`, `i18n.js` line 497) and "The
  airline could not confirm it. You have not been charged." (`stateHint.complete-not-booked`, line 876) for
  `SUPPLIER_ERROR`, `SUPPLIER_REJECTED` and `TICKETING_FAILED` (`checkout-complete.js` line 71). For 401/429 the
  authorisation is still held until the void, though the text says "not charged".
- CONFIRMED: confirmation texts. "Your tickets are issued", "There is a problem with your tickets", and "Your tickets
  are being issued. We will e-mail you when they are ready." (`i18n.js` lines 504, 514, 524). The guide expects the
  second on Amadeus test (`gcp-minimal.html` line 1873).

## 7. After-sale flows: labels, routes, built or planned

- CONFIRMED: booking tabs "Overview", "Travellers and contacts", "Tickets and documents", "Payments", "Timeline and
  notes", "Staff actions"; the order tab is hidden without the Amadeus tools (`bookings/[bookingId]/sections.tsx` lines
  148-178).
- CONFIRMED: actions "Issue tickets", "Cancel the booking", "Resync from the supplier", "Add a note"
  (`sections.tsx` lines 395-401); "Edit the order", "Save to the order", "E-mail the traveller about the change"
  (`patch-form.tsx` lines 261, 279-280, 762).
- CONFIRMED: note form "Add a note", "Visible to the customer in their booking's timeline", "Add note"
  (`note-form.tsx` lines 28-32).
- CONFIRMED: issue dialog "Issue the tickets of {reference}?", "E-mail the e-ticket receipts to the traveller"
  (`issue-dialog.tsx` lines 35-52).
- CONFIRMED: cancel dialog (`cancel-dialog.tsx`).
  - "Cancel {reference}?", "Reason category", "The money", "E-mail the cancellation to the traveller" (lines 62-96).
  - For a captured payment: "Refund nothing", "Refund everything still refundable (…)", "Refund an amount" (lines
    107-109).
  - For an authorised payment: "Release the whole authorisation (…)", "Release an amount, capture the rest", "Capture
    the whole authorisation (…)", with "The authorisation is voided: the traveller is not charged." (lines 122-127).
  - The Velexis-supply request texts are at lines 80-90.
- CONFIRMED: payment dialogs "Capture", "Capture payment {id}?", "Amount to capture ({CUR})", "Refund", "Refund payment
  {id}?", "Still refundable:", "Amount to refund ({CUR})", "Reason category", and the refund text quoted by B
  (`payment-dialogs.tsx` lines 34-49).
- CONFIRMED: no standalone void button exists; only "Capture" and "Refund" (`PAYMENT_STRINGS`). No "resend
  confirmation" action exists.
- CONFIRMED: refunds stay `processing` until the webhook (`payments.processor.ts` lines 65-68). `refund.succeeded` comes
  from `charge.refunded` (`stripe-events.processor.ts` lines 33-37). Disputes are alerted, not managed (lines 38-41).
  No refund poll without the webhook exists (grep finds none).
- CONFIRMED: an authorised cancellation voids or captures from Stripe's answer, with no webhook needed
  (`cancellation.service.ts` lines 99-115).
- CONFIRMED: storefront labels.
  - "Find your booking", "Booking reference", "Last name", "Find my booking" (`lookup.html` lines 26-75).
  - "Manage your booking", "Change contact details", "Cancel booking", "Refresh from airline", and "This booking can no
    longer be cancelled online." (`booking.html` lines 67-112).
  - Self-service cancellation is off unless `features.selfServiceCancellation === true` (`cancellation.service.ts`
    lines 493-495; `features` default `'{}'`).
  - In the console: tab "Features and search" (`settings-rules.ts` line 74), section "Features", "Self-service
    cancellation" ("Travellers may cancel from their booking's page.", `sections.tsx` lines 206-209), then "Save
    features". B wrote "Features" for the tab, which is named "Features and search".
  - The 3-hour cutoff is `cancelDepartureReasonOf` (`allowed-actions.ts` lines 7-9; `change-and-cancel.md` line 88).
- CONFIRMED: "Ticketing" choices "Issue after payment", "Issue at booking", "Manual review" ("Every booking waits for
  staff to issue it in the OTA admin.", `settings-rules.ts` lines 151-169). Under `manual_review` no capture is made
  (orchestrator header step 4).
- CONFIRMED: platform admin. "Payments" panel with `${provider}, ${environment}` and "Velexis Stripe account"
  (`platform/admin/src/lib/strings.ts` lines 544-546, 1509). `settlementEnvironment` gives `live` only for
  `APP_ENV=production` (`settlement-generator.ts` lines 112-115).
- CONFIRMED: console entry "Open console" (`platform/frontend/src/lib/strings.ts` line 2855), with the badge "TEST"
  (`env-banner.tsx` line 20).
- CONFIRMED: built (✅): OBE-039/040/042-049/053-056/061-063/068/099, OAD-006/007/008/011/022/027,
  OFE-012/013/015/016.
- CONFIRMED: not built. OFE-017 "in progress … pending: the nightly run with the Stripe test keys"
  (`agent-tasks.md` line 1630). OAD-023, OBE-178, OBE-198/199/200, OAD-028, OBE-171, OBE-213 and OBE-209/210 have no ✅.
  OBE-027 has no Status line. See correction 3 for what it covers.

## 8. Commands, logs and SQL

- CONFIRMED: every line during a request carries `requestId` (`packages/logger/src/http.ts` lines 57-82).
  - The CLS id and the pino id are the same (`idGenerator: requestIdOf`, `app.module.ts` line 89).
  - `amadeus.call` sets `requestId` itself (`amadeus.client.ts` lines 836-866) and logs at info for `success`.
  - `http.request_failed` logs `{code, status, err}` for AppErrors of status 500 and above (`error.filter.ts` lines
    70-74).
  - The request line is at level error for a 5xx.
  - `LOG_LEVEL` defaults to info (`config.ts` line 186; env example line 12).
- CONFIRMED: no log line carries the fee or its currency. `logCall` never logs a body, and `payments.amount_updated` is
  logged only on success (`payments.service.ts` lines 1290-1293).
- CONFIRMED: the `supplier_requests` row (tenant `0001` lines 1081-1107).
  - The card-fee call passes no `recordedResponse`, so the whole answer is stored, redacted (`amadeus.client.ts` lines
    751-759).
  - `request_body` is the body `{data: {...}}` (`recordedOf`, lines 1014-1027), so `request_body->'data'->'payments'`
    works.
  - `amadeus_api` is `FlightOffersPrice` and `amadeus_operation_id` is `quoteAirOffers` (`limits.ts` lines 135-143).
  - The redactor keeps brands (`redact-payload.ts` line 33).
- CONFIRMED (resolves C's open point): the row's `request_id` is the error JSON's `requestId`. Both are the CLS id:
  `TenantContext.requestId()` (`tenant-context.ts` lines 97-99) and `RequestContext.requestId()`
  (`request-context.ts` lines 57-59), used by the payments context (`payments.service.ts` line 1352) and the error
  filter (line 65).
- CONFIRMED: access `sudo -u postgres psql -d velexis` (`deploy/README.md` line 141; `provision-vm.sh` line 119).
  The schema is `tenant_<OTA key>`. The SQL of A §6.2, B §1.2 and C §2.1 use existing columns. They were not run (no
  database here).
- CONFIRMED: `sudo grep -c '^STRIPE_WEBHOOK_SECRET_VELEXIS_TEST=whsec_' /etc/velexis/ota-backend.env` prints only a
  count. The variable is in `ENV_FILES` (`gcp-minimal.html` line 2388), and the route is
  `/webhooks/stripe/velexis/{environment}` (`stripe-velexis-webhook.controller.ts` line 1).
- CONFIRMED: the guide's seven webhook events (`gcp-minimal.html` lines 780-784).
- CONFIRMED: "Supplier log" is `amadeusTool: true` (`console-nav.tsx` lines 82-88). No console or admin page shows the
  stored answer for Velexis supply.
- CONFIRMED (C option D, stub on the VM): the OTA API accepts the override (`supply-host-guard.ts` line 32), and the
  worker has none (`amadeus.module.ts` lines 8-10). Not recommended, as C says.

## Missing points the owner needs (none of the three reports says them)

1. **The owner's checkout is in USD, and no non-EUR card fee was ever tested.**
   - The payment JSON the owner posted has a USD amount.
   - The stub answers fees in EUR only (`pricing.ts` lines 190-216), and the only non-EUR test expects the 502.
   - The currency check also refuses a zero fee in another currency. A `"0.00"` entry in EUR (or the office's currency)
     against a USD checkout gives exactly this 502 (`card-fee-request.ts` line 59 runs before the sum).
   - So the likeliest fix with no code is to sell in the currency of the stored fee entry. Open point 6 of B (is it
     EUR?) is answered: it is USD.
2. **The JSON the owner pasted contains `clientSecret`.** It is a per-payment secret, test mode, so low risk. Do not paste
   it, or the publishable key and ids, in public places again.
3. **More brand tries than the three test cards** (correction 2).
   - In "Accepted card brands": untick "Visa" and tick "Visa Debit" (or "Visa Electron"), save, then "Review total" with
     4242 4242 4242 4242. It is quoted as `VISA_DEBIT`.
   - Or untick "Mastercard" and tick "Mastercard Debit" or "Maestro" for 5555 5555 5555 4444.
   - Or tick "Diners Club" for Stripe's Diners test card (Stripe docs only).
   - This helps only if Amadeus lists no entry, or a usable one, for that brand. The stub's design hints that Amadeus
     lists an entry for every posted brand. Restore the boxes afterwards.
4. **`checkout.complete` does not require a quoted card fee for a Stripe card payment.**
   - `checkPaymentState` checks only status and amount (`booking-orchestrator.service.ts` lines 1287-1310). A brand that
     differs from the hint only logs `bookings.card_brand_differs_from_hint` (line 1297).
   - The "no hint means refused" rule is in `checkAirlinePayment` only (lines 1248-1283, method at line 1255). The backend README says "the
     amount authorised is what it checks" (README line 466).
   - So a developer-only test path exists, per the code but untested:
     1. Untick "Always ask for 3-D Secure on card payments" (`sections.tsx` line 217). It is read when the PaymentIntent
        is created.
     2. Start a new payment ("Continue to payment").
     3. Confirm that PaymentIntent outside the storefront with the Stripe CLI and Stripe's test payment method
        `pm_card_visa`, using the test secret key without printing it.
     4. Open `https://<OTA key>.<storefront host>/checkout/complete.html?id=<checkout id>&payment=<payment id>`. A guest
        checkout is a capability URL (`checkout.service.ts` header lines 28-30). The page calls `checkout.complete` with
        `expectedTotal: payment.amount` (`checkout-complete.js` lines 9-12).
   - This skips the card fee (fee 0) and is not how a traveller pays. It reaches Create Orders, so it tests the office.
   - For the lead: the same gap lets any API client skip the Amadeus card fee on a Stripe payment. This is a design
     point, not for the owner.
5. **Create Orders also places the order on queue 50 of the queuing office** (correction 1). With a made-up office,
   expect a refusal at Create Orders, or a timeout that ends in manual review. The automatic void does not happen in
   that second case. A real test office is needed for a real booking.
6. **The guide's step 20 says "choose Pay"** (`gcp-minimal.html` lines 1859-1860). The "Pay {price}" button appears only
   after "Review total" (`submitPay` returns without a review). The owner already found this step.
7. **A "dummy" card number that is not a Stripe test number** passes "Review total" (only the brand is used), but Stripe
   refuses it at "Pay" in test mode. This is Stripe behaviour, outside the repository (UNSURE). Use 4242 4242 4242 4242.
8. **`quotedCardFee` stops at the first unusable matching entry** (line 60). An answer listing the same brand and offer
   in two currencies fails even if one of them is the checkout currency.

## Open

- Which field of the stored entry fails (currency, amount missing, or amount format): only the `supplier_requests` row
  on the VM shows it.
- Whether Amadeus Enterprise test lists an entry for every posted brand, and in which currency. No recording exists.
- What Amadeus test answers to a made-up office at Create Orders and at Queue List.
- Whether missing point 4 works end to end. It depends on Stripe behaviour that was not tested, and whether to tell the
  owner is the lead's choice.
- Whether Stripe's test mode raises the 3-D Secure frame for 4242 with `request_three_d_secure: any`.
