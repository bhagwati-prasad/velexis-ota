# Topic C: ways past the card-fee 502 on the toy VM

Repository `/home/user/velexis-ota` at `2cec5e1d`, read only. Nothing was changed in the repository. No Amadeus, PKFare
or Stripe host was called, and the local secrets folder was not read. The placeholders used here are `<OTA key>`,
`<requestId>` and `<currency>`.

## Short answer

- **No setting turns the Amadeus card-fee quote off or relaxes it.** That holds for the env files, the OTA console, the
  platform admin and the supply sources. Section 1 has the evidence.
- **The 502 has exactly two possible causes.** Amadeus answered the quote with HTTP 200 and the same fares. The answer
  then held a card-fee entry, for the card's brand and the offer, that the code cannot use:
  1. the entry's currency is not the checkout currency, or
  2. its amount is missing or is not a plain decimal string.
- **A missing fee is not the cause.** When the answer lists no fee for the brand, the code reads a fee of zero and the
  payment goes on.
- **Currency is the most likely cause, and the owner can change it without code.** The checkout currency is the OTA's
  currency, chosen when the OTA was created. The stored Amadeus answer shows which cause applies: section 2.1 gives the
  read-only SQL.
  - If the entry is in another currency, add that currency to the OTA, choose it in the storefront header and search
    again (section 2.2).
  - If the amount is the problem, only a code change helps. That needs the owner's decision (section 3).
- **No task plans a fallback.** No plan has a task to "treat a missing fee as zero" or to "let the OTA switch the quote
  off". The only skip is for a source that declares no card-fee quote (PKFare). Amadeus declares it.
- **No record in the repository says whether Amadeus's test environment returns `creditCardFees`.**
  - Every Amadeus fixture is hand-written.
  - The card-fee timings in `performance.md` come from the stub.
  - The records say Velexis has never priced, quoted a card fee or created an order on real Amadeus test.

---

## 0. What the 502 proves

The chain, each step checked in the code:

1. **The button.** "Review total" (`ota/frontend/checkout/pay-card.html` line 77; its busy label is "Checking the card
   fee…") runs `submitReview`. That calls `client.checkout.updatePayment({ paymentId, card: { brand: brand.amadeus } })`
   (`ota/frontend/src/pages/checkout-pay-card.js` lines 824-825).
   - Only the brand is sent, never a BIN.
   - The page offers no way to pay without this review step.
2. **The backend quote.** `PaymentsService.updatePayment` builds the hint (`payments.service.ts` line 1162), runs
   `CardFees.prepare` (line 1208) and then `CardFees.quote(ctx, plan, "checkout.updatePayment")` (line 1219).
3. **No stored fee.** `CardFees.quote` (`ota/backend/src/payments/card-fees.ts` lines 362-392) asks the capability
   first (line 372); Amadeus has it. Next, it uses a fee that the priced offer holds (line 375). The storefront's price
   page sends no card hints (`ota/frontend/src/pages/price.js` has no `card` or `payments`), so the priced offer holds
   none. The code then calls `SupplyEngine.quoteCardFee` (line 387) and throws any outcome other than `priced` (line
   389).
4. **The Amadeus call.** `AmadeusCardFeeCall.send` (`ota/backend/src/supply/adapters/amadeus/card-fee-call.ts`) calls
   Flight Offers Price with `include=credit-card-fees` and `data.payments = [{brand, flightOfferIds}]` (`cardFeeRequest`,
   `card-fee-request.ts` lines 86-108). The answer is then handled in this order:
   - A client error (Amadeus 4xx or 5xx, timeout, rate limit) is answered by `failedPrice`, which keeps the client's
     own error and message (`price-call.ts` lines 50-58). So such an error does **not** give the owner's message.
   - A moved fare gives `409 PRICE_CHANGED` (lines 61-70). An answer with no offers counts as a moved fare
     (`changedFares`, `card-fee-request.ts` lines 79-82).
   - Only when `quotedCardFee(...)` is `undefined` does the call answer `SUPPLIER_ERROR` with "The supplier's card fee
     could not be read." (`card-fee-call.ts` lines 71-84). A grep of the whole repository finds this text only there
     and in its test.
5. **Why `quotedCardFee` gives `undefined`** (`card-fee-request.ts` lines 41-65):
   - It skips every entry of another brand or another offer id (lines 51-56).
   - For a matching entry it returns `undefined` when either holds (line 59):
     - `amount` is not a string matching `^\d+(?:\.\d+)?$` (missing, a JSON number, negative, a comma, a suffix); or
     - `currency` is not the checkout currency.
   - With no matching entry it returns `"0.00"`. The doc comment says "`0` when the answer lists none for the brand",
     and the unit test "zero when the answer lists none" (`card-fee-call.test.ts` lines 108-122) proves it.
   - The test "answers unavailable with today's 502 SUPPLIER_ERROR for a fee it cannot read" uses a USD entry against
     an EUR checkout (lines 147-158). It is the owner's exact error.
6. **The page.** `SUPPLIER_ERROR` maps to `supplier-error` (`ota/frontend/src/lib/errors.js` line 65), whose text is
   "The airline could not complete this request" (`i18n.js` line 835). The button is "Try again" (`app.retry`, line
   19). `failUpdate` wires Retry to `el.reviewButton.click()` (`checkout-pay-card.js` line 764), so Retry sends the same
   quote again. With a fixed cause it fails the same way.

So these are proved: the token, the connection and the Amadeus call all worked, and the fares matched. The problem is
in what Amadeus put in `included["credit-card-fees"]`.

What is **not** the cause:

- **The office id.** `quoteAirOffers` uses the `shopping` office kind (`limits.ts` lines 135-143), and
  `prepareOffices`, case `shopping`, sends no office (`amadeus.client.ts` lines 1021-1027). A made-up office therefore
  does not affect the quote. It does matter later, at Create Orders (section 5).
- **The BIN.** The Stripe page does not send one (step 1).
- **The Stripe keys and the webhook.** The quote comes before the PaymentIntent update. Nothing is changed when it
  throws (`payments.service.ts`: the quote at line 1219 is outside the transaction that stores the new amount).

---

## 1. Is there any configuration that skips or relaxes the quote?

**No.** Each place was checked.

| Place | What exists | What it changes | Applies to the Amadeus card fee? |
|---|---|---|---|
| `deploy/env/ota-backend.env.example` and `ota/backend/src/config.ts` | No variable named card fee, `CARD_FEE` or surcharge. A grep of `config.ts` for "card" finds only the Stripe comments (lines 155-156), the ops alerts comment (line 224) and `AIRLINE_CARD_ENABLED` (lines 444-448). | n/a | No |
| `AIRLINE_CARD_ENABLED` (`config.ts` lines 444-448; env example lines 96-100, `false`) | "The global kill switch of the airline-card method". "Off, checkout.createPayment refuses `airline_card` (`403 FEATURE_DISABLED`) and storefront.get never lists it". | Only whether the "pay the airline directly" method exists. | No. The airline-card path quotes the same fee: `payments.service.ts` header, airline card step 2, "its Amadeus credit-card fee is quoted as for a card (card-fees.ts, between transactions)". Turning it on would not help and is barred until the go-live runbook (env example lines 96-99). |
| `STRIPE_*` variables (env example lines 57-75) | Keys and webhook secrets | Whether card payments exist at all (`424 PAYMENT_PROVIDER_NOT_CONFIGURED` without keys) | No |
| `AMADEUS_BASE_URL_TEST` (env example line 79, empty; `config.ts` lines 410-413) | Sends every OTA API Amadeus call to another origin (the stub in development). | The host, not the quote. See option D in section 5. | Not a relaxation |
| OTA console, Settings → "Fees" (`/settings/fees`, `console-nav.tsx` line 67) | The OTA's own `payment_card` fee rules | Added on top of the supplier fee: `CardFees.prepare` prices them (`card-fees.ts` lines 314-327), and the total is `supplierFee + Σ feeLines` (`cardFeeTotal`, line 240). | No. They never replace or skip the Amadeus quote. |
| OTA console, Settings → "Storefront" (`/settings/storefront`), tab "Payments" | Holds only the section "Airline card" (`STOREFRONT_TABS`, `settings-rules.ts` line 76) | The per-OTA airline-card switch | No |
| OTA console, Settings → "Storefront", tab "Policies", field "Accepted card brands" (`sections.tsx` line 218) | `storefront_settings.accepted_card_brands` (default `{VISA,MASTERCARD,AMERICAN_EXPRESS}`, tenant 0001 line 75) | A brand outside the list is refused with `422 UNPROCESSABLE` before the quote (`checkBrand`, `payments.service.ts` line 1200). The page shows its "We cannot take this card" message. | No: it can only refuse earlier |
| OTA console, Settings → "Storefront", tab "Locales and markets", section "Currencies" (`settings-rules.ts` line 73; `sections.tsx` lines 131-134, 185-188) | "Default currency" and "Supported currencies" | The currency of the next searches, and therefore of the checkout and of the fee check | **Indirectly yes**: see section 2 |
| Platform admin (plans, tenant pages, payment settings) | A grep of `platform/` and `deploy/` for "card fee", "card-fee", "cardFee" and "surcharge" finds nothing. | n/a | No |
| Per-supplier or per-source flags | The capability is a constant: `AMADEUS_CAPABILITIES` is frozen with `cardFeeQuote: true` (`amadeus.adapter.ts` lines 300-310). PKFare has `cardFeeQuote: false` (`pkfare.adapter.ts` line 102). `SupplyEngine.capabilitiesOf` only returns `routeByRow(...).adapter.capabilities` (`supply-engine.ts` lines 1595-1597), with no lookup of any setting. The source switches (supplier environment, connection status, `sales_enabled`) only turn the whole supply on or off. | n/a | No |

---

## 2. Does the quote depend on brand, carrier, route or currency?

The code checks four things: the brand, the offer ids, the currency (strictly) and the amount format (strictly). It
does not look at the carrier, the route or the BIN. Whatever Amadeus decides to list per carrier, route or office then
passes through those four checks.

### 2.1 Currency: the strongest suspect

**How the checkout currency is chosen**

- **At search.** `SearchesService.prepare` takes `requested ?? currencyHeader ?? settings.defaultCurrency`
  (`searches.service.ts` line 412): the body's `currencyCode`, else the storefront's `X-Currency` header, else the OTA's
  default currency.
  - The header is set by the storefront's currency selector (`boot.js` header lines 20-23).
  - The selector is shown only with two or more currencies (`components/header.js` line 14).
- **The default currency.** At provisioning, `storefront_settings.default_currency` is set to the tenant's
  `defaultCurrency`, and `supported_currencies` to that currency alone (`storefront-settings.seed.ts` lines 97-98). That
  is the currency the owner chose when creating the OTA.
- **What Amadeus is asked.** The search sends that currency as `currencyCode` (`search-request.ts` line 141 in simple
  mode; line 217 in advanced mode, unless the body names one).
- **Offers in another currency.** They are dropped at merge: "One currency, no conversion: an offer in another currency
  than the search's is dropped" (`supply/engine/merge.ts` lines 7-8).
- **At price.** A priced offer must be in the stored offer's currency (`confirmedOffersOf`, `priced-offer-reader.ts`
  line 77).
- **At the quote.** The query's currency is the priced offer row's currency (`card-fees.ts` line 349,
  `currency: row.currency`).
- **The check.** `quotedCardFee` refuses any matching fee entry whose `currency` differs from it (`card-fee-request.ts`
  line 59).

**Why this fits the owner's case**

- If Amadeus test lists the card fee in a currency other than the one asked for, every Stripe payment fails. Examples:
  the office's or the carrier's currency, an OTA set up in a non-EUR currency, an entry with no `currency`.
- No rule converts the fee. OADR-0005's summary in `ota/docs/adr/README.md` line 15 says "no FX for fixed amounts", and
  the card-fees header says "An answer in another currency cannot be used (`502 SUPPLIER_ERROR`)" (`card-fees.ts` line
  13).
- Nothing in the repository ever tried a non-EUR quote end to end.
  - The stub answers every search in EUR whatever `currencyCode` says: no stub handler reads `currencyCode`.
  - Its card fees are always EUR (`tools/amadeus-stub/src/handlers/pricing.ts`, `creditCardFeesFor`, lines 190-215).
  - The only non-EUR case is the unit test with a USD entry, which expects the 502.
- **UNSURE:** what Amadeus Enterprise test actually puts in `currency`. Only the stored answer can tell (below).

**How the owner can see the cause, read only, on the VM**

The quote's answer is stored in the tenant's `supplier_requests` row:

- Its `response_body` is "Response body after the redaction rule (may be truncated)" (tenant 0001, the table at lines
  1081-1107).
- The row's `request_id` is the API request id (`amadeus.client.ts` line 801, from the call context). The payment
  service passes `this.tenants.requestId()` (`payments.service.ts` line 1352), so it should be the `requestId` of the
  502 JSON.

Use the access form of `deploy/README.md` line 141 (`sudo -u postgres psql -d velexis`). The schema is
`'tenant_' || key` (platform 0001 line 68). The query:

```sql
SELECT id, created_at, http_status, outcome, truncated,
       request_body   #> '{data,payments}'                         AS sent_payments,
       jsonb_path_query_array(response_body, '$.data.flightOffers[*].price.currency') AS offer_currencies,
       response_body  #> '{included,credit-card-fees}'             AS card_fees
FROM   tenant_<OTA key>.supplier_requests
WHERE  amadeus_operation_id = 'quoteAirOffers'
  AND  operation = 'checkout.updatePayment'
  AND  (request_id = '<requestId>' OR created_at > now() - interval '1 day')
ORDER  BY created_at DESC
LIMIT  3;
```

- `sent_payments` holds only the brand and offer ids. The Stripe page sends no BIN.
- `card_fees` shows the cause directly:
  - an entry whose `currency` differs from `offer_currencies` is cause 1;
  - an entry with no `amount`, a numeric `amount` (no quotes) or an odd format is cause 2.
- If `truncated` is true, the stored body is a 64 KB preview and `included` may be cut off (`supplier-requests.repository.ts`
  header, step 3). A one-offer quote is normally well below that.
- The query selects no `office_id` and no traveller data. Even so, do not paste the output publicly.

Also check the OTA's currency settings:
`SELECT default_currency, supported_currencies FROM tenant_<OTA key>.storefront_settings;`

### 2.2 The no-code workaround, if the cause is the currency

Make the checkout currency the one Amadeus quotes the fee in:

1. Open the OTA console: Settings → "Storefront" → tab "Locales and markets" → section "Currencies".
   - Add the fee's currency to "Supported currencies" ("Separated by commas, the default included; at most 20.").
   - Or make it the "Default currency" ("Like EUR.").
   - The section's rule: "each must be an active currency with at most 2 decimals" (`sections.tsx` lines 131-134 and
     185-188). The default must be among the supported ones (`settings-rules.ts` line 368).
2. On the storefront, choose it in the header's "Currency" selector, which appears with two or more currencies. The page
   then says "Prices will be shown in {currency} from your next search" (`i18n.js` lines 26-28).
3. Start a **new search**. The currency of an existing checkout is fixed at search, so the old checkout keeps the old
   currency. Then price, checkout, "Review total".

What this costs:

- Changing the default currency changes what every new storefront search is priced in.
- The OTA's price rules have their own currency. New rules start in "the OTA's default currency" (`pricing-rule-form.tsx`
  line 682), so a fixed-amount markup in another currency may not apply.
- This is a test OTA, so the cost is small. Switch back afterwards if wanted.

### 2.3 Brand

- **The request.** It carries the one brand of the card (`cardFeeRequest`, lines 97-103).
- **The filter.** `quotedCardFee` ignores entries of other brands, and a brand with no entry costs `"0.00"`.
  - If the airline quotes a fee only for some brands, another brand may pass.
  - If the entry for every brand has the wrong currency, no brand helps.
- **Accepted brands.** The storefront maps the Stripe brand to the Amadeus brand through `config.payment.pspCardBrands`
  (`acceptedBrand`, `checkout-pay-card.js` lines 183-192). The brand must be in "Accepted card brands".
- **Stripe test cards** (any future expiry, any CVC):
  - Visa `4242 4242 4242 4242`
  - Mastercard `5555 5555 5555 4444`
  - American Express `3782 822463 10005`
- **Cheap to try**, but it only helps if Amadeus lists no fee for that brand.

### 2.4 Carrier and route

- Velexis code does not look at them for the quote. Amadeus decides which fees it lists per carrier, route and office.
- A carrier that files no card fee may give an answer with no entry, which passes as `"0.00"`.
- Trying another route or carrier is also cheap. **UNSURE** whether Amadeus test lists an entry anyway, for example
  `"0.00"` in its own currency.

---

## 3. Plans and decisions: is a fallback planned?

**No task plans one.** Searches of `docs/mvp/plans`, `ota/docs/plans`, `docs/mvp/decisions.md`, `docs/mvp/adr` and
`ota/docs/adr` find none, and no known-issues register mentions the card fee.

What the records say:

- **OBE-038** (done) set up the quote: "quote the Amadeus credit-card fee (`include=credit-card-fees`) plus
  `payment_card` rules" (`ota/docs/plans/agent-tasks.md` line 1072).
- **OBE-131** (done, wave 78; `agent-tasks.md` lines 4073-4094) made the quote a capability. Its acceptance pins today's
  behaviour:
  - "For a priced offer whose source declares no card-fee quote, `CardFees.quote` makes no adapter call and answers the
    OTA's fee lines with a supplier fee of zero."
  - "For Amadeus nothing changes: the payments integration tests pass unchanged, and the quote's request body is
    byte-equal to today's."
- **The checkout flow** (`ota/docs/flows/checkout-stripe.md` §2 step 4, line 53) records the behaviour: the Amadeus
  adapter "answers today's `409 PRICE_CHANGED` for a fare that moved and `502 SUPPLIER_ERROR` for a fee it cannot read".
- **OADR-0005 point 7** (`ota/docs/adr/0005-markup-and-fee-engine.md` line 34): "Card brand known
  (`checkout.updatePayment`) | Amadeus credit-card fee + `payment_card` rules matching `cardBrands`". The README line 15
  adds "no FX for fixed amounts".
- **OADR-0019 item 9** (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md` line 23): "An adapter declares
  what it can do … The flow skips a step whose capability is missing and never tests a supplier's name."
- **ADR-0030 items 1 and 4** (owner's words: suppliers as adapters, and "The flow for all of the suppliers should remain
  the same."). These are the decisions OBE-131 builds on.

**If only a code change helps (for example, cause 2):** the smallest change I can see is below. It is **not** proposed
for now, because it needs the owner's decision.

- **Where.** In `CardFees.quote` (`card-fees.ts` lines 387-390). When the engine's answer is `unavailable` with the
  unreadable-fee error, and the environment is `test`, answer a supplier fee of zero:
  `done(new Money(0).toFixed(plan.minorUnits), "skipped")`, as line 373 already does for a source without the
  capability.
- **Size.** About five lines, plus one new case in `card-fees.test.ts`. `card-fee-call.test.ts` stays as it is, since
  no test may be weakened (CLAUDE.md rule 4).
- **Which decisions it touches.**
  - OADR-0005 point 7: the fee would no longer always include the Amadeus fee.
  - OBE-131's acceptance "For Amadeus nothing changes", and the flow document's "`502 SUPPLIER_ERROR` for a fee it
    cannot read".
  - It needs a FIX task block and the owner's go (CLAUDE.md rules 1 and 2).
- **Alternatives that are larger and touch more records.**
  - An env switch that turns the Amadeus capability off: it would make the frozen `AMADEUS_CAPABILITIES` depend on
    config, which affects OADR-0019 item 9 and ADR-0030 items 1 and 4. It would also add a variable to
    `config.ts`, to the env example and to the guide's `ENV_FILES`.
  - Converting the fee's currency: this contradicts "no FX".
- **Why it matters beyond test.** If the stored answer shows that Amadeus quotes card fees in a currency other than the
  one asked for, the same 502 would hit every live card payment of a non-matching OTA. A test-only bypass would hide a
  launch blocker. The owner should decide knowing that.

---

## 4. Earlier records about Amadeus TEST and `creditCardFees`

**No note in the repository says whether Amadeus's test environment does or does not return `creditCardFees`.** What
exists:

- **Fixtures.** All Amadeus stub fixtures are hand-written. `tools/amadeus-stub/fixtures/` holds only `success.json`
  files and `credit-card-fees.json`, and no file contains `"source": "recorded"`.
  - The README row says: "`flight-offers-price/credit-card-fees.json` | synthetic | Read for `include=credit-card-fees`:
    the fee of each brand | The same pricing with `include=credit-card-fees` and VISA (1.20), MASTERCARD (1.50) and
    AMERICAN_EXPRESS (3.95 EUR) payments for offer 2" (`tools/amadeus-stub/fixtures/README.md` line 67).
  - The fixture's own description: "written by hand, no card data … VISA 1.20, MASTERCARD 1.50, AMERICAN_EXPRESS 3.95
    EUR, any other brand 0.00."
- **The only facts file is PKFare's** (`ota/docs/suppliers/pkfare-facts.md`). The only recordings manifest is PKFare's
  (`tools/pkfare-stub/fixtures/manifest.json`). There is no Amadeus facts file or manifest.
- **`ota/docs/performance.md`.** Its card-fee rows (`checkout.updatePayment` "(card fee: Flight Offers Price)", lines
  475, 786 and 1151) were measured against the stub. Line 450 says "the stub holding every answer 300 ms".
- **The plan note on real Amadeus test** (`docs/mvp/plans/multi-supplier-plan.md` line 143, 2026-12-08): "(1) OBE-128's
  proof on the real test environment: the Amadeus Enterprise test credentials work (an access token and a read-only
  search), but no office id was given and the backend books only with a connection's offices, so the ask is the office
  id for the test application".
  - The same is in the guidebook: "the proof on the real Amadeus test environment has not run, since no office id for
    the test application was given and the backend books only with a connection's offices (ADR-0012)"
    (`guidebook/content/apps/ota-api/architecture.md` lines 729-731).
  - And: "A run on Amadeus's real test environment waits on an office id for the test application, which the owner has
    been asked for." (`guidebook/content/pages/getting-started.md` lines 176-177).
  - **So the owner's run is the first time** a Flight Offers Price card-fee quote has gone to real Amadeus test, as far
    as the repository records.
- **The Amadeus specification** (`docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`)
  defines `included.credit-card-fees` as a "Map of fee applied by credit card brand". Each `CreditCardFee` has `brand`,
  `amount` (`"type": "string", "example": "1"`), `currency` (`"example": "USD"`) and `flightOfferId`. It says nothing
  about which currency the fee is given in.

---

## 5. What to do, in order

1. **Read the stored answer** with the SQL of section 2.1 (read only). It settles cause 1 against cause 2.
2. **Cause 1 (currency):** add or switch the currency (section 2.2), search again and press "Review total".
   - Retry is useless until then.
   - If the entry lists a fee in the right currency, the payment step goes on.
3. **No entry, or an unclear answer:** try another brand with the Stripe test cards (section 2.3) and another route or
   carrier (section 2.4).
4. **Cause 2 (amount format), or a currency that cannot be chosen:** only a code change helps. Bring the owner section
   3's facts.
5. **After the card fee passes**, the next step that touches the office is Create Orders. Booking sends
   `queuingOfficeId` and `ownerOfficeId` from the connection (`orderBodyOffices`; `amadeus.client.ts` case `create`,
   lines 1028-1037).
   - A made-up office is likely to fail there (support1 `verify.md`, "Missing points" item 3; an earlier report on the 424, not kept).
   - A complete booking on real Amadeus test therefore also needs a real test office id.
6. **Option D, not recommended, listed for completeness: the Amadeus stub on the VM.** The VM has the source checkout
   with `pnpm install` (`gcp-minimal.html` lines 1289 and 1341), and the stub is `pnpm stub:amadeus` on
   `127.0.0.1:4900` (root `package.json` line 30; `tools/amadeus-stub/src/server.ts` line 47).
   - **Why it works for the API.** The OTA API accepts an Amadeus override in production: "the OTA backend accepts an
     Amadeus override in production today" (`supply/registry/supply-host-guard.ts` header). The stub's token endpoint
     accepts any non-empty client id and secret (`tools/amadeus-stub/README.md` line 27).
   - **Caveats:**
     - The worker has no `AMADEUS_BASE_URL_*` override, "so its calls go to the account's `base_url`"
       (`amadeus.module.ts` lines 8-10). Its jobs would go to real Amadeus test for orders that exist only in the
       stub.
     - The platform refuses an unofficial Amadeus host in production for its accounts (PBE-074, same header).
     - The stub answers only EUR offers and EUR fees, so the OTA must search in EUR.
     - "Restarting the stub forgets every order it created" (`guidebook/content/pages/getting-started.md`, bug-hunt
       box).
     - The real test credentials would be sent to the loopback stub.
     - The guide does not cover this set-up. **UNSURE** that cancellation and the worker's jobs behave well in this
       split.

## Open

- Which of the two causes applies: only the stored `supplier_requests` answer on the VM shows it.
- What Amadeus Enterprise test puts in `credit-card-fees[*].currency` and `amount`, and whether it depends on the office,
  the carrier or the requested `currencyCode`. No recorded answer exists in the repository.
- Whether the stored row's `request_id` equals the `requestId` of the 502 JSON. Both come from the request context
  (`payments.service.ts` line 1352; `error.filter.ts` line 65), but I did not trace `tenants.requestId()` to the same
  value, so the SQL also matches the last day's rows.
- Whether a quote answer could be large enough to be truncated, so that `included` is lost.
- What Amadeus test answers at Create Orders for a made-up office id.
- Whether option D (stub on the VM) works end to end, given that the worker still calls the real host.
