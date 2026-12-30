# Topic A: the card-fee chain behind "The supplier's card fee could not be read." (repository at 2cec5e1d, read only)

Nothing in the repository was changed. No Amadeus, PKFare or Stripe host was called. The local secrets folder and the proof folders of real runs were not read. Placeholders: `<requestId>`, `<OTA key>`, `<payment id>`.

## 0. Short answer

- The error has exactly one source: `AmadeusCardFeeCall.send` (`ota/backend/src/supply/adapters/amadeus/card-fee-call.ts` lines 71-83). A grep for the message finds only this line and its unit test.
- To reach it, all of these must be true:
  1. Amadeus answered the card-fee call with a 2xx. A client error would give another outcome and message (`failedPrice`, `price-call.ts` lines 50-58).
  2. The fares did not move. Otherwise the answer is `409 PRICE_CHANGED` (`changedFares`, line 61).
  3. `included["credit-card-fees"]` held an entry with the same brand string and one of the priced offer's Amadeus offer ids, and that entry was unusable for one of three reasons:
     - its `currency` is not the checkout currency, or it has no currency;
     - its `amount` is not a string;
     - its `amount` is not a plain decimal (`^\d+(?:\.\d+)?$`) (`quotedCardFee`, `card-fee-request.ts` lines 41-65).
- These do NOT cause this error:
  - No entry for the brand: the fee is `"0.00"`.
  - Another brand spelling (for example `VI` instead of `VISA`): the fee is also `"0.00"`.
  - Wrong offer ids: the fee is also `"0.00"`.
  - Minor units: the sum is rounded with `toFixed`, never refused.
- Failing closed with 502 is deliberate and in the published contract. No fallback exists for an unreadable fee: no fee 0, no setting, no per-OTA or platform switch.
- The only fee-0 paths are:
  - a source that declares no card-fee quote (PKFare);
  - an Amadeus answer that lists no fee for the brand.
- On the toy VM, the journal of `velexis-ota-api` shows:
  - that the call was a Flight Offers Price that answered 200;
  - the `SUPPLIER_ERROR` line.
  It does not show which of the three conditions failed. Only the `supplier_requests` row's `response_body` shows that.
- The most likely cause is a fee entry in a currency other than the OTA's selling currency. The repository cannot confirm this: no recording of a real Amadeus card-fee answer is committed.

## 1. When the card-fee quote runs, and where the card hint comes from

### 1.1 Trigger (backend)

- `PaymentsService.create` (`ota/backend/src/payments/payments.service.ts`): the hint exists only if the request body has `card`. See line 476: `body.card === undefined ? undefined : { brand: body.card.brand, bin: body.card.bin }`.
  - `prepareCreate` returns without a card plan when `hint === undefined` (line 808).
  - Otherwise it calls `checkBrand` (line 811), then `CardFees.prepare`.
  - The quote runs at line 495, `this.cardFees.quote(ctx, cardPlan, "checkout.createPayment")`.
  - The airline-card branch does the same (line 906; quote at line 920).
- `PaymentsService.update` (checkout.updatePayment; `PATCH v1/payments/:paymentId`, `payments.controller.ts` line 55):
  - The hint is always present (line 1162).
  - It must be a Stripe card payment or an airline-card payment of a checkout. Otherwise the answer is `PAYMENT_NOT_UPDATABLE`.
  - `checkBrand` runs first (line 1200).
  - The same brand and BIN as stored returns without a quote (line 1202).
  - Otherwise the quote runs at line 1219 (`"checkout.updatePayment"`).
- `checkBrand` (line 1475): a brand outside `accepted_card_brands` gives `422 UNPROCESSABLE` (`card_brand_not_accepted`) before any supplier call.
  - The default is `'{VISA,MASTERCARD,AMERICAN_EXPRESS}'` (`ota/backend/migrations/tenant/0001_baseline.sql` line 75).
- `CardFees.quote` (`ota/backend/src/payments/card-fees.ts` lines 362-391) decides in this order:
  1. `!this.engine.capabilitiesOf({ supplier }).cardFeeQuote`: skipped, fee 0, no call, no `supplier_requests` row (line 372).
     - Amadeus declares `cardFeeQuote: true` (`amadeus.adapter.ts` line 307).
     - PKFare declares `cardFeeQuote: false` (`pkfare.adapter.ts` line 102).
     - Both are code constants.
  2. The priced offer already holds a fee of the brand for every offer (`pricedOfferCardFee`, line 157, same currency required): that fee is used, with no call (line 375).
  3. Otherwise: `SupplyEngine.quoteCardFee` (line 387). Any outcome other than `priced` is thrown as is (`throw answer.error`, line 389).
- No other condition exists:
  - nothing depends on the plan, the environment (test or live), the Stripe account mode, or Velexis supply versus the OTA's own Amadeus;
  - the capability is per adapter, not per connection.

### 1.2 Why every storefront card review calls Amadeus

- The storefront prices with `PRICE_INCLUDE = ["bags", "other-services", "detailed-fare-rules"]` and no `payments` (`ota/frontend/src/pages/offer.js` line 59, call at lines 591-592).
  - So the priced offer never holds `creditCardFees`, and step 2 above never applies.
- The storefront's `checkout.createPayment` sends no card:
  - `ota/frontend/src/pages/checkout.js` lines 1237-1242;
  - the restart in `checkout-pay-card.js` lines 630-635.
- So on the storefront the quote runs only from "Review total", always as `checkout.updatePayment`.

### 1.3 Where the hint comes from (storefront)

- `checkout-pay-card.js`, `submitReview` (line 784), runs on the "Review total" button (`ota/frontend/checkout/pay-card.html` lines 73-77). Its busy label is "Checking the card fee…".
- The steps are:
  1. `elements.submit()`, then `stripe.createConfirmationToken({ elements })`.
  2. The brand is Stripe's `token.payment_method_preview.card.brand`, for example `visa` (line 815).
  3. It is mapped by `acceptedBrand(config.payment.pspCardBrands, …)` (line 183). This takes the first entry whose `psp` equals Stripe's brand (case-insensitive).
  4. The page calls `client.checkout.updatePayment({ paymentId, card: { brand: brand.amadeus } })` (lines 824-827).
- No BIN is sent, so `cardFeeRequest` omits `binNumber` (`card-fee-request.ts` line 100).
- The card data stays in Stripe's iframe (file header, lines 1-6).
- `pspCardBrands` is built by `cardBrandsOf` (`ota/backend/src/storefront/storefront.mapper.ts` lines 843-849). It reads the OTA's `accepted_card_brands`, in order, through `STRIPE_CARD_BRANDS` (lines 352-362):

  | Amadeus brand | Stripe brand |
  |---|---|
  | VISA | visa |
  | VISA_ELECTRON | visa |
  | VISA_DEBIT | visa |
  | MASTERCARD | mastercard |
  | MASTERCARD_DEBIT | mastercard |
  | MAESTRO | mastercard |
  | AMERICAN_EXPRESS | amex |
  | DINERS | diners |

- With the default list:
  - visa → `VISA`;
  - mastercard → `MASTERCARD`;
  - amex → `AMERICAN_EXPRESS`.
  These are the full Amadeus `PaymentBrand` enum names. Two-letter codes (VI, CA, AX) appear nowhere in the code.
- `ota/frontend/src/lib/card-brand.js` (first-digits table, brand and BIN) belongs to the airline-card page only, not to the Stripe page.

## 2. `cardFeeRequest` and `quotedCardFee` (`ota/backend/src/supply/adapters/amadeus/card-fee-request.ts`)

### 2.1 The request

`cardFeeRequest` (lines 86-109) builds:

- `POST` Flight Offers Price;
- the body `data.type = "flight-offers-pricing"`;
- `flightOffers` = the priced offer's confirmed offers, verbatim as stored;
- `payments = [{ brand, binNumber?, flightOfferIds }]`;
- the query `{ include: ["credit-card-fees"], forceClass }` (line 106).

The client sends the array comma-separated (`amadeus.client.ts`, the query helper at lines 295-301).

### 2.2 The answer, in `AmadeusCardFeeCall.send`

1. `readPricingReply` (`priced-offer-reader.ts`): `included` is the answer's `included` object, or `{}`.
2. `changedFares` (line 61): an offer that is missing, or whose `price.grandTotal` differs, gives `refused` / `409 PRICE_CHANGED`.
3. `quotedCardFee(included, brand, amadeusOfferIds, currency, minorUnits)` (lines 41-65). It loops over `included["credit-card-fees"]`:
   - An entry is skipped when it is not an object, its `brand` is not exactly the requested brand (`fee["brand"] !== brand`, line 53), or its `flightOfferId` is not one of the offer ids.
   - A skipped entry adds nothing.
   - For a matching entry, it `return undefined` when the amount is not a string, the amount fails `/^\d+(?:\.\d+)?$/`, or the currency is not `query.currency` (line 60).
   - Otherwise it sums the amounts and returns `total.toFixed(minorUnits)` (line 64).
4. The result `undefined` gives `outcome: "unavailable"` with `SUPPLIER_ERROR` "The supplier's card fee could not be read." (lines 78-83). The catalogue status is 502.

### 2.3 What each suspected cause does

| Suspected cause | Effect in the code | This error? |
|---|---|---|
| No `credit-card-fees` entry for the brand | the fee is `"0.00"` (unit test: `quotedCardFee(included, "DINERS", …)` is `"0.00"`; `quotedCardFee({}, …)` is `"0"`; `card-fee-request.test.ts` lines 33-35) | no |
| The fee names another offer id | skipped, so `"0.00"` | no |
| Another brand spelling (VI, CA, AX) | skipped, so `"0.00"`, silently | no |
| The fee is in another currency than the checkout's `priced_offers.currency` | `undefined` (test line 36: USD against EUR; `card-fee-call.test.ts` lines 147-158) | YES |
| The fee has no currency | `undefined` | YES |
| The amount is a number, or is like `"1,20"`, `"-1.00"` or `""` | `undefined` (test lines 37-45 for `"1,20"`) | YES |
| More decimals than the currency's minor units | rounded half up by `toFixed`; never refused | no |

- The checkout currency is the priced offer's currency, so the search currency (`CardFees.prepare`, `currency: row.currency`).
- An OTA's default currency is chosen at creation (provisioning seeds `default_currency` from the tenant's `defaultCurrency`; `storefront-settings.seed.ts` line 97). The database default is EUR (tenant 0001 line 66).

## 3. Design decisions: is failing closed deliberate, and is there a fallback?

### 3.1 The record items named in the task

- ADR-0030 items 1 and 4 (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md`):
  - item 1 is "adapters behind one interface";
  - item 4 is "The flow for all of the suppliers should remain the same."
  - Neither speaks about card fees.
- OADR-0019 (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md`):
  - item 1 is the same adapter decision;
  - item 2 is "One flow";
  - item 9 is "Capabilities: … The flow skips a step whose capability is missing and never tests a supplier's name."
- Multi-supplier plan `docs/mvp/plans/multi-supplier-plan.md`:
  - §4.1 gives the outcome set "Price, extras": `priced`, `sold_out`, `refused`, `unavailable`;
  - §4.2 gives the capability rule.
  - Neither mentions an unreadable fee or a fallback.

### 3.2 Failing closed is deliberate, and recorded in five places

1. The header of `card-fees.ts` (OBE-038 text, lines 10-13): "An answer in another currency cannot be used (`502 SUPPLIER_ERROR`)."
2. The OBE-131 block (`ota/docs/plans/agent-tasks.md` lines 4073-4091):
   - step 3, "With it, it calls the engine and maps each outcome to the error of today";
   - acceptance, "For Amadeus nothing changes".
3. The header of `amadeus.adapter.ts`, "Card-fee quote" (lines 199-222): "an entry of the brand in another currency or form `unavailable` with today's `502 SUPPLIER_ERROR`".
   - It is marked Proposed (lead) ("an unreadable fee as `unavailable`"), then "2026-12-02: accepted with the owner's go for wave 79".
4. The flow doc `ota/docs/flows/checkout-stripe.md` §2 step 4 (line 53): "answers today's `409 PRICE_CHANGED` for a fare that moved and `502 SUPPLIER_ERROR` for a fee it cannot read".
5. The published contract, `updatePayment` in `docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml` (lines 6866-6900): "Amadeus errors / timeouts → `502` / `503` / `504` (nothing changed, retry)."

The unit test `card-fee-call.test.ts` ("answers unavailable with today's 502 SUPPLIER_ERROR for a fee it cannot read", lines 147-158) pins this behaviour.

### 3.3 Fallbacks: what exists and what does not

| Fallback | Exists? | Evidence |
|---|---|---|
| Fee 0 for a source without the capability | yes, documented and built | `CardFees.quote` line 372, `source: "skipped"`; PKFare only |
| Fee 0 when the answer lists no fee for the brand | yes, documented and built | `quotedCardFee`; `card-fees.ts` header: "A brand the answer lists no fee for costs nothing." |
| Fee 0 (or any value) for an unreadable fee | does NOT exist | — |
| OTA setting to skip the card fee | does NOT exist | the console sections hold no such field (`storefront-settings.mapper.ts` header lists every section) |
| Platform or environment switch | does NOT exist | no `CARD_FEE` variable in `ota/backend/src/config.ts`; the capability is the constant `cardFeeQuote: true` |

- The column `priced_offers.include_credit_card_fees` (tenant 0001 line 507) only records what a pricing asked for. It is not a switch.

## 4. Amadeus's documentation and the committed fixtures

### 4.1 What the Flight Offers Price specification says

Source: `docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`, `host` `test.travel.api.amadeus.com`.

- Query `include`: "credit-card-fees to get the credit card fee applied on the booking" (`collectionFormat: csv`). It is optional.
- Body `FlightOfferPricingIn.payments`: "payment information for retrieve eventual credit card fees".
  - At most 6 items.
  - Each item has `brand` (`PaymentBrand` enum: `VISA`, `AMERICAN_EXPRESS`, `MASTERCARD`, `VISA_ELECTRON`, `VISA_DEBIT`, `MASTERCARD_DEBIT`, `MAESTRO`, `DINERS`, `MASTERCARD_IXARIS`, `VISA_IXARIS`, `MASTERCARD_AIRPLUS`, `UATP_AIRPLUS`, `PYTON`).
  - Each item has `binNumber`: integer, "The first 6 digits of the credit card", pattern `[0-9]{6}`.
  - Each item has `flightOfferIds`.
  - None of these is marked required.
- Answer `included["credit-card-fees"]`: "Map of fee applied by credit card brand".
  - Each value is a `CreditCardFee` with `brand`, `amount` (string, example `"1"`), `currency` (string, example `"USD"`) and `flightOfferId`.
- What the specification does NOT say:
  - which currency the fee is in (the offer's currency or the office's);
  - whether the test environment returns fees.
  It has no answer example that carries card fees. "credit-card-fees" occurs 3 times: the enum, the description and the schema.

### 4.2 Committed fixtures

- Every committed file with card fees is synthetic. No recorded Amadeus card-fee answer is committed: no `"source": "recorded"` fixture exists under `tools/amadeus-stub`.
- `tools/amadeus-stub/fixtures/flight-offers-price/credit-card-fees.json` (synthetic; stub README line 67):
  - fees for the stub's search offer 2 (Iberia, IB);
  - VISA 1.20, MASTERCARD 1.50, AMERICAN_EXPRESS 3.95, all in EUR.
- The stub's `creditCardFeesFor` (`tools/amadeus-stub/src/handlers/pricing.ts` lines 190-216):
  - answers one entry per posted payment brand and offer;
  - gives `0.00` for an unlisted brand;
  - always uses the fixture's currency (EUR), whatever the offer's currency.
- The golden files `ota/backend/test/supply/golden/price/*.json` record the app against the stub. Only `card-hints-and-travelers.json` has a fee: VISA 1.20 EUR for offer 2.
  - It appears in the answer's `creditCardFees`, in `priced_offers.response.included`, and in `supplier_requests.response_body.included`.
  - So a stored `supplier_requests` row keeps the fee entries.
  - The other price golden files answer `creditCardFees: []`.

## 5. The storefront: what shows, what "Try again" does, what could succeed

### 5.1 The texts on screen

- `SUPPLIER_ERROR` maps to the state `supplier-error` (`ota/frontend/src/lib/errors.js` line 65).
- Its title is "The airline could not complete this request" (`ota/frontend/src/lib/i18n.js` line 835, `state.supplier-error`).
- It has no second line: no `stateHint.supplier-error` key exists.
- The button reads "Try again" (`ota/frontend/partials/states.html` lines 18 and 40; fallback `app.retry`, i18n.js line 19).
- The request id is not printed for this state. `failUpdate` passes it only for `unexpected` and `validation`.

### 5.2 What "Try again" does

- `failUpdate` (`checkout-pay-card.js` line 705) handles `PAYMENT_NOT_UPDATABLE`, `PRICE_CHANGED` and `UNPROCESSABLE` itself.
- For any other non-final state it renders the inline state with `onRetry: () => el.reviewButton.click()` (line 764). `supplier-error` is not in `FINAL_STATES`, line 92.
- So "Try again" simply runs "Review total" again:
  1. a new Stripe confirmation token;
  2. the same `updatePayment` with the same Amadeus brand;
  3. because the failed attempt stored nothing, the "same hint" short-cut (line 1202) does not apply, and the backend sends the same Flight Offers Price request again.
- It does not reprice and does not create a new payment. Only a `409 PRICE_CHANGED` leads to `renew` (a new payment).
- The request is deterministic (`cardFeeRequest`). The same answer from Amadeus gives the same error every time.

### 5.3 What could succeed, according to the code

| Attempt | Can it succeed? |
|---|---|
| Try again | only if Amadeus answers differently; nothing in the code changes between attempts |
| Another brand (Stripe test cards: Mastercard 5555 5555 5555 4444 → `MASTERCARD`; Amex 3782 822463 10005 → `AMERICAN_EXPRESS`, both in the default accepted list) | yes, if Amadeus lists no fee for that brand (fee 0), or lists one in the checkout currency with a plain decimal amount; the request differs only in `payments[0].brand` |
| A Visa debit test card | no change: Stripe still reports `visa`, which maps to `VISA` (first Visa entry of the accepted list) |
| Another offer, carrier, date or route | yes, under the same condition: fees are entries per offer in Amadeus's answer |
| Another selling currency | if the cause is a currency mismatch, a search in the currency Amadeus quotes the fee in gives a priced offer in that currency (one currency per search, plan §4.1); see the note below |
| Pricing with card hints so the priced offer holds the fee | no help: `pricedOfferCardFee` applies the same currency rule and falls back to the quote |

Note on the currency: the console has "Currencies" with "Default currency" and "Supported currencies" (`ota/admin/src/app/(console)/settings/storefront/sections.tsx` lines 132, 185 and 187). Which currency Amadeus test uses for its fees is unknown until the row is read (section 6).

## 6. Diagnosis on the VM

### 6.1 Logs (the owner's way)

```
sudo journalctl -u velexis-ota-api --since "-2h" --no-pager | grep -F '<requestId>'
```

- Every line logged during a request carries `requestId` (`packages/logger/src/http.ts`, "binds `requestId` to `req.log`").
- Nothing sets `LOG_LEVEL` on the toy VM, so the level is `info`.
- Expect three lines:
  1. `amadeus.call` (`amadeus.client.ts`, `logCall`, lines 836-866), with `operation: "checkout.updatePayment"`, `amadeusOperation: "quoteAirOffers"`, `amadeusApi: "FlightOffersPrice"`, `status: 200`, `outcome: "success"`, `supplierRequestId` and `durationMs`.
     - It never carries a body.
     - It does carry `officeId` and `tenantId`. Do not paste it publicly.
  2. `http.request_failed`, with `code: "SUPPLIER_ERROR"` and `status: 502` (`ota/backend/src/common/http/error.filter.ts` lines 70-74).
     - `err` is empty: the AppError has no cause.
  3. The request line: `method: "PATCH"`, `route` (the template `…/payments/:paymentId`), `status: 502`.
- What the lines prove: Amadeus answered 2xx and the fares were unchanged. So the cause is the fee entry.
- What they cannot tell: which of the three conditions of §2 failed (currency, a non-string amount, or a non-decimal amount).
- No log line carries the fee or its currency. The engine's `quoteCardFee` logs nothing. `payments.amount_updated` is logged only on success (payments.service.ts line 1290).

### 6.2 The `supplier_requests` table

- The table records the call (tenant 0001 lines 1082-1107). The row has:
  - `operation` `checkout.updatePayment`, `amadeus_operation_id` `quoteAirOffers`;
  - `http_status`, `outcome` and `request_id` (the `<requestId>`);
  - `search_id`, with `booking_id` NULL;
  - the redacted `request_body` and `response_body`.
- A body over 64 KB is replaced by a preview (`supplier-requests.repository.ts` header, rule 3).
- A card-fee answer without bags or fare rules is normally far smaller.
- The golden file of §4 shows that `included.credit-card-fees` is stored.
- This row is the only place that shows the fee entry's brand, amount and currency next to the offer's currency.

Developer only (read-only; per this task, not a step for the owner):

```sql
SELECT http_status,
       outcome,
       truncated,
       response_body->'included'->'credit-card-fees' AS fees,
       response_body->'data'->'flightOffers'->0->'price'->>'currency' AS offer_currency
FROM tenant_<OTA key>.supplier_requests
WHERE request_id = '<requestId>'
  AND amadeus_operation_id = 'quoteAirOffers';
```

### 6.3 No page shows the failure

- The OTA console's "Supplier log" (`console.supplierRequests.list`) has `amadeusTool: true` (`ota/admin/src/components/console-nav.tsx` lines 85-88). It is hidden for an OTA on Velexis supply (ADR-0030 item 18: no call log for a Velexis source).
- The failed quote writes no `payments` or `payment_events` change: `CardFees.quote` throws before the transaction in `PaymentsService.update`.
- admin.platform never reads tenant schemas.
- So no console or admin page shows this failure for an OTA on Velexis supply.

## 7. What this means for getting one booking through (the card-fee step only)

1. Run the grep of §6.1 for the `<requestId>`. Confirm the `amadeus.call` line reads `quoteAirOffers`, 200, success.
2. On the same checkout, try "Review total" with Mastercard 5555 5555 5555 4444, then Amex 3782 822463 10005 (any future expiry, any CVC).
   - If one passes, the problem is that brand's fee entry.
3. If every brand fails, search again for another carrier, date or route, and retry.
4. If every attempt fails, the likely cause is a currency mismatch, but the row of §6.2 must confirm it.
   - Selling in the fee's currency is the only change that is a setting, not code. The console fields are "Default currency" and "Supported currencies".
5. No switch skips the Amadeus card fee.
   - A fallback (for example fee 0 or the OTA's lines alone for an unreadable fee) would change behaviour that is recorded, accepted and in the published contract.
   - That needs the owner's decision under `docs/mvp/decisions.md`, then a task. It is not a configuration step.
6. Two points outside the card fee:
   - The Stripe webhook does not take part in this step: the quote runs before Stripe confirms. `checkout.complete` re-reads the PaymentIntent itself (`checkout-stripe.md` §2 step 5).
   - The next hurdle is the office: Flight Create Orders sends the office id (support1 `verify.md` Q1f, an earlier report on the 424, not kept). A made-up office id is likely to fail there.
