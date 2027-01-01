// checkout.complete for Stripe payments (completeCheckout, `x-scope: both`; OBE-042; ota/docs/architecture-booking.md
// §1 and §2, OADR-0003 points 1–3, OADR-0008 points 1 and 7, ota/docs/flows/checkout-stripe.md §2 steps 5–7 and §3).
// Five steps; no database transaction stays open across an Amadeus or Stripe call (OADR-0003 point 1), and a
// transaction that locks several of the checkout, the booking and the payment locks them in that order, a foreign-key
// lock (the FOR KEY SHARE an insert of a row that references a parent takes) counting as a lock of the parent (lead
// decision of 2026-10-21, OADR-0003 point 11): the claim, T2, the unknown outcome and the failure lock the checkout
// first.
//
//   0. Read (T0) and the PaymentIntent. The checkout as its own checkout.get reads it (environment and access, `404`
//      otherwise); a booking of the checkout answers `409 CHECKOUT_ALREADY_COMPLETED` (`details.bookingId`), or, while
//      it is `pending`, `504 SUPPLIER_TIMEOUT` with the same details (the order may exist: never a second Flight Create
//      Orders); `410 CHECKOUT_EXPIRED`; travellers and contacts against the requirements (`422 CHECKOUT_INCOMPLETE`);
//      the payment (`paymentId`, else the checkout's active one; an airline-card payment is `422 UNPROCESSABLE`,
//      `details.reason = use_airline_card_completion`). The source's placement is asked (`424`; since OBE-128 through
//      the engine: for Amadeus the tenant's connection and offices). The
//      PaymentIntent is read again from Stripe: `requires_capture` for exactly the checkout total (`409
//      PAYMENT_AMOUNT_MISMATCH` otherwise); not confirmed yet `402 PAYMENT_REQUIRED`, declined `402 PAYMENT_DECLINED`.
//      A total above `expectedTotal` is `409 PRICE_CHANGED` (nothing claimed, nothing voided).
//   1. Claim (T1). The checkout locked (`FOR UPDATE`); a checkout or payment that changed since step 0 starts again
//      (three times at most); the refreshed payment state is applied; the `bookings` row is inserted `pending` with a
//      new reference, `create_order_started_at`, the amounts of the checkout and its priced offer, the trip and the
//      lead traveller; the payment is linked to it. `bookings.checkout_id` is UNIQUE: a concurrent claim of the same
//      checkout fails there and answers as step 0 does for a booking.
//   2. Call. A priced offer that expired, is older than REPRICE_AFTER_MS, or whose travellers carry discount data is
//      priced again (a child priced offer): without extras PricedOffersService.repriceForCheckout; with the checkout's
//      extras (setAncillaries) the base priced offer's offers with the same additional services again, stored with
//      PricedOffersService.storeServicesPricing (`repriceWithExtras`), so that the new priced offer, the totals and the
//      order keep them. A higher total (or one above `expectedTotal`), or an extra that Amadeus no longer confirms (it
//      refuses one, or answers without one): the checkout moves to the new priced offer, extras and totals, the
//      authorisation is voided, the booking `failed`, `409 PRICE_CHANGED` (`details.oldPrice`, `newPrice`,
//      `pricedOfferId`, and `reason: extras_unavailable` for an extra): never a booking without the extras the
//      customer chose and paid for. A lower one is accepted (only it is captured; warning `PRICE_DECREASED`). Then,
//      under the booking's lock (`recordSending`, lead decision of 2026-10-21, third batch), the booking must still be
//      `pending` and undecided (else nothing is sent), and it records what is sent: `issue_requested` and, after an
//      accepted re-price, the priced offer sent with its amounts, so that a process that dies after the send leaves a
//      booking whose reconciliation captures the re-priced total (the checkout moves only once the order may exist).
//      Then Create order through the engine (since OBE-128; for Amadeus Flight Create Orders, the adapter's
//      create-order-call.ts). Its outcomes (the adapter's; for Amadeus `createFailureKind`):
//        - rejected (Amadeus answered a `4xx` business refusal: sold out, data, price, ticketing): the authorisation
//          is voided, the booking `failed` (`checkout_id` cleared, so the checkout stays open and can be completed
//          again with a new payment), and `409 SOLD_OUT`, `409 PRICE_CHANGED`, `422 TRAVELER_DATA_INVALID`,
//          `502 TICKETING_FAILED` or `502 SUPPLIER_ERROR`;
//        - not sent (the token request, the rate limits, a connection never made, an Amadeus `401`, `403` or `429`
//          that refused the request before processing it): the booking `failed`, the authorisation kept and the
//          checkout still `payment_pending`, the error answered (a retry runs again);
//        - unknown (OADR-0003 points 2 and 4): every other answer once the request may have reached Amadeus — no
//          answer in time, a reset connection, an Amadeus `5xx` (500, 502, 503, 504), an answer that cannot be read:
//          the order may exist. The booking stays `pending` with the authorisation and its `checkout_id` (the
//          checkout cannot change, CHECKOUT_BEING_COMPLETED, and is never completed a second time),
//          `reconcile_until = create_order_started_at + 15 minutes` and the event `booking.supplier_timeout`, and the
//          first `booking.reconcile` is queued 30 seconds later (reconcile.service.ts decides it, OBE-043); a re-price
//          that was accepted moves the booking and the checkout to the new priced offer now, as the order sent holds
//          it. The answer is `504 SUPPLIER_TIMEOUT` with `details.bookingId`. Nothing is voided and Flight Create
//          Orders is never sent again for the checkout.
//   Check payable (OBE-142, below): between the created order and the record step, through the engine; only `payable`
//      goes on to steps 3 to 5, any other outcome leaves the booking `pending` for the staff, nothing captured.
//   3. Record (T2): order-recorder.ts (`confirmed` or `ticketed`, children, events, redacted snapshot, deadline,
//      outbox `booking.confirmed`), checkout `completed`. An order that cannot be recorded (an answer that cannot be
//      read, a T2 that fails) exists at Amadeus: it is an unknown outcome as above (`504 SUPPLIER_TIMEOUT`).
//   4. Money. Stripe capture (`pi:capture:<pay_id>:<amount>`) unless the policy is `manual_review` and no ticket was
//      issued (staff issue from the console, which captures first; the staff are alerted). A failed capture leaves the
//      booking `confirmed` with `ticketing_status = manual_review` (a ticketed one keeps `issued`), queues
//      `payment.capture_retry` on `ota-payments` (10 minutes later, OADR-0008 point 7; OBE-040 runs it), alerts the
//      staff (`staff.manual_review`), and the answer is `201` with the warning `CAPTURE_FAILED`. The capture runs after
//      the record step's commit, so the record step adds its safety net before that commit (lead decision (4) of
//      2026-10-24, FIX-W29-OTA; payments.processor.ts): the same `payment.capture_retry`, `capture-retry-<pay_id>`,
//      delayed 10 minutes and removed once it completed. It is the retry of a failed capture (BullMQ ignores the
//      failure's add while it holds the job), finds a captured payment and changes nothing on the normal path, and
//      captures the booking's total with the request's key once after a process that stopped before the capture.
//   5. Issue. `issue_after_payment` after a capture: Request ticketing through the ingestion engine (for Amadeus Flight
//      Order Issue; OBE-132, below), then the tickets (T4). A failure leaves the booking `confirmed` with
//      `ticketing_status = failed` and the next attempt 5 minutes later (OBE-044 retries); a source the ticketing job
//      does not serve, or one paid from a supplier balance, gets no next attempt and a staff alert instead (OBE-132).
//      The claim (T3) locks the booking `FOR UPDATE` and, like the ticketing job's claim and console.bookings.issue,
//      leaves it alone while a cancellation holds it (lead decision (1a) of 2026-10-28, FIX-W32-OTA; cancellation-state.ts
//      `cancellationHoldOf`: a customer's or staff cancellation whose claim committed between the confirmation and this
//      step, its DELETE in flight, or a DELETE without an answer still undecided): no Flight Order Issue is sent, the
//      issuance is made due now (`PaymentsRepository.requestIssuanceAfterPayment`) and the answer is the `201` of the
//      confirmed booking; the ticketing job skips it while the hold lasts and issues it once nothing holds it.
//
// The answer is `201` CheckoutCompletion: the booking in customer scope (order-recorder.ts `toBooking`), the Amadeus
// warnings of pricing, create and issue and ours, and for a guest booking (no customer) its guest token (OBE-047,
// guest-access.service.ts): valid for 30 days or until 7 days after the last flight, whichever is later, in
// `bookingToken`/`bookingTokenExpiresAt` for a key caller, in the `__Host-vx_bt` cookie for the storefront edge (both
// fields `null`). The `504 SUPPLIER_TIMEOUT` of an unknown outcome carries one too (`details.bookingToken`,
// `details.bookingTokenExpiresAt`, or the cookie), so the guest can follow the pending booking; a customer's booking
// never gets one. The token row is written in a short transaction of its own after the booking's, and handed out once
// it committed; a token that cannot be written is logged and the answer goes out without it (the booking exists: the
// guest can look it up), so it never costs the answer or the reconciliation's schedule.
//
// Same-key retries (OBE-043, OADR-0003 point 6, architecture-booking.md §5.2): the idempotency hooks of
// completeCheckout (`CompleteCheckoutIdempotencyHooks`) link a stored `504 SUPPLIER_TIMEOUT` to its booking
// (`resourceOf`), so the record is kept instead of released, and answer its replays from the booking
// (`resolveReplay`): the same `504` with `details.replayed: true` while the booking is `pending`, then the final `201`
// built from the booking once the reconciliation found the order (with the guest token of the stored `504`: its
// details, or its `Set-Cookie`), or the final `502 SUPPLIER_ERROR` ("nothing was booked") once it proved it absent. A
// payment whose booking failed that way is not used again (`402 PAYMENT_REQUIRED`): its authorisation is being
// voided.
//
// checkout.completeWithAirlineCard (completeCheckoutWithAirlineCard, edge only; OBE-051; OADR-0004 points 2, 3, 5 and
// 7, ota/docs/flows/checkout-airline-card.md §3 steps 5–7 and §4, architecture-booking.md §3) runs the same five steps
// with the card the airline charges (`completeWithAirlineCard`; the completion service of payments/airline-card/ checked
// the switches, the limits and the card, and holds the card in a SensitiveCard that it discards once this returns):
//   0. The payment named by `paymentId` must be the checkout's `airline_card` payment awaiting the card
//      (`requires_payment_method`, or `failed` after a declined attempt; `422 UNPROCESSABLE` otherwise, a Stripe payment
//      too), in the checkout's `net` pricing, for exactly the checkout total, which must be `expectedTotal` (`409
//      PAYMENT_AMOUNT_MISMATCH`); a card of another brand than the one its Amadeus card fee was quoted for
//      (`checkouts.payment_brand`), or a card whose fee was never quoted (no brand yet: the airline would charge a fee
//      the traveller did not see), is `409 PAYMENT_AMOUNT_MISMATCH` too (`details.reason = "card_changed"`). No
//      provider is called.
//   1. The claim as above: the booking `pending`, at the airline's price (`pricing_mode = net`, `markup_amount = 0`,
//      no OTA fee), with `issue_requested` always true.
//   2. A re-price as above, never with a void: a higher total fails the booking and moves the checkout and its payment
//      to the new total (`409 PRICE_CHANGED`; the traveller confirms it and types the card again). Right before the
//      card is sent the completion service checks the limits once more (`beforeSend`): a decline of a concurrent
//      completion of the checkout counted since its first check, or a suspension since, fails the booking unsent (the
//      payment awaiting the card) and answers the limit's `403` (or `503`). Under the booking's lock `recordSending`
//      also sets the payment `processing` with the card's brand, BIN and last 4. Flight Create Orders is sent with
//      `issue = true` and `formOfPayments: [{creditCard: {brand, holder (upper case), number, expiryDate "YYYY-MM",
//      securityCode, flightOfferIds, paymentOperationContext: {interactionCondition: ECOMMERCE}}}]` (no 3-D Secure);
//      the copy for `supplier_requests` (brand and the last 4 digits; no holder, no expiry, no security code) is
//      built from the SensitiveCard before the call and given to the client as `redactedRequest`, and the request body
//      is dropped after the call. Outcomes: a refusal fails the booking and the payment (`failed` with the public code;
//      `airline.declined` for a declined card, whose answer the completion service gives: `402 PAYMENT_DECLINED`, or
//      `403 PAYMENT_ATTEMPTS_EXCEEDED` at the third; it counts the decline before the booking fails, which frees the
//      checkout, so a concurrent completion's `beforeSend` sees it); not sent: the booking `failed`, the payment
//      awaiting the card again; unknown: as above, the payment `processing`, and the reconciliation records the order
//      or sends the booking to the staff's review, never to a failure (the card may have been charged).
//   3. Record (T2) as above; in the same transaction the payment (locked after the checkout and the booking) is
//      `captured` for its amount (`amount_captured = amount`, `payment_events` `airline.charged`, the booking's
//      `amount_paid`) when the order came back with every ticket (`settleAirlineCardOrder` of reconcile.service.ts,
//      which the reconciliation's record step uses too). An order without every ticket stays `processing`: Flight Order
//      Issue never carries the card (it is gone), so the booking's ticketing goes to `manual_review` (the ticketing
//      job never takes it), the staff are alerted, and the answer is `201` with the warning `TICKETING_MANUAL_REVIEW`.
//   4. and 5. Nothing: the airline charged the card, and the order was issued at its creation.
// Same-key retries of a `504` are answered from the booking as for checkout.complete
// (AirlineCardCompletionIdempotencyHooks of payments/airline-card/airline-card-completion.service.ts).
//
// 2026-12-01 (OBE-130; multi-supplier plan §4.1, the row "Price, extras", and §4.11, plan key E3-07): step 2's re-price
// with the checkout's extras (`repriceWithExtras`) goes through the ingestion engine's price with selections
// (`SupplyEngine.priceWithExtras`), routed to the base priced offer's source; the request moved with
// `buildServicesRequest` into the Amadeus adapter and is byte-equal to the one of before. An extra the source refuses,
// or one the stored offers cannot carry (`422 ANCILLARY_NOT_AVAILABLE`), prices the flights again alone as before; any
// other failure answers the source's error as Price answers it (`pricingError`) in this operation's codes, as before.
// This file keeps its other adapter imports, and its entry in X-060's list, for OBE-128 and OBE-132. Proposed (lead),
// made after the owner's go for wave 78 and named in the wave's report, where the owner may change it: the refusal
// read by its `reason` (`not_bookable_for_segment` logs no `bookings.extras_refused`), and an error the engine throws
// answered as a failed re-price. 2026-12-02: accepted with the owner's go for wave 79.
// 2026-12-02 (OBE-150): the supplier's warnings of a completion (the re-price, the created order and its issuance) are
// marked (`supplierWarnings`) and left out of the answer when OBE-148's helper, asked outside any transaction, says the
// booking's source is Velexis's (`answeredWarnings`); Velexis's own warnings stay. Proposed (lead), made after the
// owner's go for wave 80 and named in the wave's report, where the owner may change it: the marking and its names.
// 2026-12-03: accepted with the owner's go for wave 81.
// 2026-12-07 (OBE-128; multi-supplier plan §4.1, the row "Create order", plan key E3-05; OADR-0003 point 9): step 2's
// order goes through the ingestion engine. Before the claim, `SupplyEngine.orderPlacement`, routed by the priced
// offer's row, gives the source's placement (for Amadeus the tenant's connection and offices, resolved by the adapter as
// this file resolved them), which the claim stores; this file no longer takes the connection resolver. After the
// claim, `SupplyEngine.createOrder`, routed by the booking's row, sends the order the Amadeus adapter builds
// (create-order-request.ts, the builder moved there) with the confirmed offers, travellers, contacts, remarks,
// reference, queue, the offices the claim stored and the issue flag. This file knows the outcomes only:
//   - `created`: the neutral order the adapter read and redacted, recorded with the call's `supplier_requests` id;
//   - `rejected`, `not_sent` and `unknown`: the paths of step 2 above, unchanged (OADR-0003 point 9), each with the
//     adapter's error; an `unknown` answer that could not be read is `create_order_unreadable` as before, and an error
//     the engine throws (a request that cannot be built, an unknown source) is `not_sent`, as a request that never left
//     (since OBE-218 only errors before the send are thrown: see the note of 2026-12-08 below);
//   - the engine's pre-action point may refuse the order, and a failing hook fails it closed: both answer `not_sent`.
// The airline card is the Amadeus adapter's extension (`sendWithAirlineCard`): this file hands the SensitiveCard to the
// engine and never reads it; the adapter alone builds the body with the card and the redacted copy for
// `supplier_requests`. The unknown outcome of a source the reconciliation does not look for (RECONCILE_SUPPLIERS of
// reconcile.service.ts: Amadeus alone) writes no `reconcile_until`, which the CHECK `bookings_supplier_fence_ck` refuses
// on such a booking, and queues no `booking.reconcile`: the booking stays pending, nothing is voided, and its event
// says it is not looked for automatically (since OBE-218 it goes to the staff's review at once: the note of 2026-12-08
// below). Every API answer is unchanged. `createFailureKind` stays imported here only
// for its re-export. Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the
// owner may change it: the placement asked once before the claim, the offices read from the claimed booking, an error
// the engine throws as `not_sent`, and the unknown outcome of a source without reconciliation (no window, no job, its
// event's `reconcileUntil: null` and summary).
// 2026-12-08: accepted with the owner's go for wave 82, except the parts that the owner's picks of 2026-12-08 replace
// (OBE-218, the note of 2026-12-08 below): a throw after the send is `unknown` (1B), and the unknown outcome of a
// source without reconciliation goes to the staff's review at once (2B).
// 2026-12-08 (OBE-132; multi-supplier plan §4.1, the row "Request ticketing", and §4.9, steps 7 and 8, plan key E3-09):
// step 5's issue goes through the ingestion engine (`SupplyEngine.requestTicketing`), routed by the booking's row, with
// the order's reference, its offers and the offices the booking stored; the Amadeus adapter sends the Flight Order
// Issue of before (request-ticketing-call.ts, the builder moved to issue-request.ts), byte-equal. This file no longer
// calls `issueFlightOrder`. The claim (T3), its cancellation hold and the hooks (observing only) stay. The outcomes:
//   - `issued`: the tickets of the neutral order (their details redacted by the adapter) and its redacted snapshot,
//     recorded as before;
//   - `accepted` (a source that tickets later): `recordTicketingAccepted` of ticketing.service.ts, the one function the
//     ticketing job reuses with OBE-133: no ticket row, the booking not `ticketed`, `ticketing_status` back to
//     `pending` and the staff-only event `booking.ticketing_accepted`; the claim reads `ticketingAcceptedOf` after its
//     lock, so no second request leaves for the booking;
//   - `rejected`, `balance_refused` and `unknown`, and an error the engine throws: for a source the ticketing job
//     serves (TICKETING_SUPPLIERS: Amadeus) and paid by the agency, the failure path and retry schedule of before (an
//     unreadable answer keeps `TICKETING_FAILED`, any other failure the adapter's error code). For any other source, or
//     one paid from a supplier balance (`ticketing.payment = supplier_balance`): `failed` with no next attempt (which
//     the CHECK `bookings_supplier_fence_ck` refuses on a booking of a supplier but Amadeus), its
//     `booking.ticketing_failed` event with `retried: false`, and a staff alert (`staff.manual_review`, kind
//     TICKETING_NOT_RESENT) in neutral words; nothing is sent again.
// The record step's own next attempt (order-recorder.ts, an order created with `issue` whose tickets are missing) is
// OBE-217's file and is not changed here. The constructor keeps its AmadeusClient parameter, unused, because a test
// outside this task's Files builds the orchestrator with it (create-order-engine.int.test.ts); OBE-141 or OBE-137
// removes it. `createFailureKind` stays imported here only for its re-export, so this file keeps its X-060 entry until
// OBE-137. Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may
// change it: a source that is not sent again (outside TICKETING_SUPPLIERS or paid from a supplier balance), the code of
// each failure, the event's summary and `retried: false`, the alert's kind and words, `ticketing_error` "The ticketing
// request failed: <code>" for such a source, the acceptance read in the claim, and the kept constructor parameter.
// 2026-12-09: accepted with the owner's go for wave 83.
// 2026-12-08 (OBE-142; multi-supplier plan §4.1, the row "Check payable", and §4.9, step 4 of the flow, plan key BM3-01;
// OADR-0020 items 4 and 6 in the part this builds): Check payable is a step of its own between Create order's `created`
// and the record step, for every source and both completions (checkout.complete and checkout.completeWithAirlineCard):
// `SupplyEngine.checkPayable`, routed by the booking's row, with the created order. Its hooks observe only. The Amadeus
// adapter answers `payable` from the created order without a call, so an Amadeus completion sends the requests of
// before and writes the same `supplier_requests` rows.
//   - `payable`: the record step, the capture and the issue, as before.
//   - `unknown`, and an error the engine throws (an unknown source, an adapter without the call, an answer outside the
//     five outcomes): no record step, so no confirmation, no `booking.confirmed` e-mail and no capture; nothing voided.
//     Under the checkout's and the booking's locks (OADR-0003 point 11) the booking stays `pending` with its claim and
//     the card hold (an accepted re-price moves it and the checkout to the new priced offer, and `issue_requested` is
//     the flag sent, as the unknown outcome of Create order writes them), with no `reconcile_until` and no
//     `booking.reconcile` (the reconciliation would record and capture it), the staff-only event NOT_PAYABLE_EVENT and
//     a staff alert (`staff.manual_review`, kind NOT_PAYABLE) in neutral words; the error log line
//     `bookings.order_not_payable` names the outcome. The answer is the `504 SUPPLIER_TIMEOUT` of a pending booking,
//     with its guest token, so the same-key replays answer it as before.
//   - `refused`, `higher_amount` and `balance_short`: the plan releases the order and voids the hold (§4.9); that
//     release path is OBE-170's. Until then they take the path of `unknown` (the note of 2026-11-25, accepted with the
//     owner's go for wave 82), and the staff alert's words are the same for all four.
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the step for the airline-card completion too, an error the engine throws read as `unknown`, the event's type
// (`booking.order_not_payable`), summary and data (the checkout, never the outcome), the alert's kind
// (`order_not_payable`) and words, the log line's name, no reconciliation window for the pending booking, and the `504`
// as the answer.
// 2026-12-09: accepted with the owner's go for wave 83.
// 2027-01-01 (OBE-170; plan §4.9, "Check payable refused, or the capture deadline passed: the order is released and the
// card hold is voided", and §4.10, money rule 3, plan key BM7-04; OADR-0020 items 4 and 6): the release path of the
// three refusals, and what a balance-paid source is asked and stores.
//   - The query: for a source paid from a supplier balance (`writesAhead`), the stored expected debit of the priced
//     offer the order was sent for (the re-priced offer after money rule 1; OBE-165's columns, read through
//     `PricedOffersRepository.expectedDebitOf` in a tenant transaction, by the owner's answer "Add all three files
//     (Recommended)" of 2027-01-01) and the time asked (`askedAt`, this file's clock); for any other source the created
//     order alone, as before. A debit that cannot be read is none: the source answers `unknown`.
//   - `refused`, `higher_amount` and `balance_short` (RELEASED_OUTCOMES): the order is released through the engine's
//     Cancel or release, routed by the booking's row, for the created order's number and the booking's offices.
//     `cancelled` or `order_not_found` (nothing is left to pay): the card hold is voided (an airline-card payment is
//     never voided, as `repriceIfNeeded` does), the booking fails with the check's code and the void's state, and the
//     answer is the error of a rejected order (`rejectionAnswer`: `502 SUPPLIER_ERROR` in neutral words); no event of
//     its own, no staff alert, the info line `bookings.order_released`. Any other answer of the release, or a throw:
//     the path of `unknown` above (pending, the hold kept, the staff alert, `504`), with the error line
//     `bookings.order_release_failed` (the outcome, the release's outcome and its code).
//   - `payable` with what the source priced (`orderPricing`): the record step's transaction also writes the booking's
//     order row (`SupplierOrdersRepository.recordOrderPricing`: the time asked, the pricing's amount and currency, the
//     hold end and the expected debit), so a confirmed booking always has them and a failed write rolls the record back
//     (the record step's own failure path). The wallet balance is never read, stored or logged here.
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: the release for every source, the order number from the created order in hand, no event of its own and no staff
// alert on a clean release, the log lines' names, the stored values in the record step's transaction, `askedAt` stored
// as the time of the order pricing, and no void of an airline-card payment.
// 2026-12-08 (OBE-129; multi-supplier plan §4.2 and §4.9, plan key E3-06; OADR-0003 point 6): the other completion
// entries dispatch by the source.
//   - checkout.completeWithAirlineCard: step 0 reads the source of the checkout's priced offer and its declaration
//     (`SupplyEngine.capabilitiesOf`, routed by the priced offer's row) right after the priced offer, so before the
//     claim, the placement, the card's checks of `admit` and any supplier call. A source whose `paymentMethods`
//     (supply/interface/capabilities.ts) leaves out `airlineCard` answers `403 FEATURE_DISABLED` with `details.feature
//     = "airlineCard"` (`airlineCardNotTaken`), the answer of the method switched off: nothing claimed, nothing sent,
//     no payment changed; the info line `bookings.airline_card_not_taken` names the checkout and the supplier, never
//     the card. An unknown source is refused by the routing (`UnknownSourceError`), as the placement refused it before.
//     The engine's throw for a card without the adapter's airline-card extension stays the guard behind this check.
//   - The same-key replay (`replay`) reads the booking's `supplier` with its row and asks the engine whether an adapter
//     serves it (`serves`: the declaration only, no call). One that none serves is never read as another source: the
//     stored `504` (`replayed: true`), and the error line `bookings.replay_source_unknown` with the booking's id.
//     Otherwise the replay answers as before: the same `504` while the booking is `pending`, else the final answer
//     built from the stored rows; it never calls an adapter and reads no stored supplier payload.
// Every other answer is unchanged, and no contract changes. Proposed (lead), made after the owner's go for wave 82 and
// named in the wave's report, where the owner may change it: the check in step 0 after the checkout's access, its
// existing booking and its priced offer (so a caller who may not see the checkout keeps its `404`), the refusal's
// message, the info line's name and fields, the unknown source's replay as the stored `504` marked `replayed`, and the
// error line's name.
// 2026-12-09: accepted with the owner's go for wave 83.
// 2026-12-08 (OBE-218; the owner's picks 1B and 2B for OBE-128's two open points; OADR-0003 points 5 and 9 and their
// notes of 2026-12-08): two changes to step 2's failures.
//   - 1B: `SupplyEngine.createOrder` no longer throws after its pre-action point: a throw of the adapter's call and an
//     answer outside the four outcomes come back as `unknown` (`502 SUPPLIER_ERROR`), which takes the unknown path
//     here: `504 SUPPLIER_TIMEOUT`, the booking `pending` with its authorisation and its checkout locked, and no second
//     order. The catch around `engine.createOrder` keeps `not_sent` for what still throws, all of it before the send:
//     this file's query, an unknown source, an adapter without Create order and a card for an adapter without the
//     extension. The Amadeus adapter answers its own errors that are not `AppError`s as `not_sent` with `500
//     INTERNAL_ERROR`, so an Amadeus completion answers as before.
//   - 2B: `unknownOutcome` hands the booking of a source outside RECONCILE_SUPPLIERS to the staff's review at once, in
//     its transaction: `reconcile_outcome = manual_review` and `ticketing_status = manual_review` with
//     `issue_requested` (no `reconcile_until` and no `ticketing_next_attempt_at`, so the CHECK
//     `bookings_supplier_fence_ck` is never hit, and no job), the `booking.supplier_timeout` event as before, then the
//     staff-only event RECONCILE_MANUAL_REVIEW_EVENT (`pending` to `pending`, `data` the review and the reason) and one
//     neutral staff alert (`staff.manual_review`, kind NOT_SEARCHABLE_REVIEW, the text `notSearchableReason` of
//     reconcile.service.ts, which names no supplier) in the storefront's default locale. It holds for every reason of
//     `unknownOutcome` (an unknown Create order, `create_order_unreadable`, `record_failed`); Check payable's `unknown`
//     is OBE-142's `notPayable`, which raises its own alert and does not pass here. Staff settle the booking with the
//     console's close-review (OBE-099). An Amadeus booking keeps its window, its job and the review at the deadline.
//     No migration: `bookings_reconcile_outcome_ck` allows `manual_review`, and the fence CHECK does not cover
//     `reconcile_outcome`. The go-live gate (OADR-0003's note of 2026-12-08): no source other than Amadeus creates
//     orders before OBE-173 and OBE-198 are merged.
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the alert's kind (the reconciliation's own `reconcile_manual_review`, one per booking), the review event's summary,
// actor (the completion's caller, as its `booking.supplier_timeout`) and `data`, and the warning line
// `bookings.source_not_read` when the booking's source cannot be told for the alert's locator (OBE-142's event, here
// with the booking's id and the error's name only, never its message).
// 2026-12-09: accepted with the owner's go for wave 83.
// 2026-12-09 (OBE-144; multi-supplier plan §4.9, its last bullet, plan key BM3-03; OADR-0019 open question 2, confirmed
// by the owner on 2026-12-09; OADR-0008 point 1 and its dated note of 2026-12-09): the OTA's ticketing policy applies by
// the source's ticketing capability, through the engine's one rule (supply/engine/ticketing-policy.ts), never by a
// supplier's name. Step 0 reads the declaration of the priced offer's source (`SupplyEngine.capabilitiesOf`, routed by
// the priced offer's row, as OBE-129's check reads `paymentMethods`) right after the priced offer, so before the claim,
// the placement and any supplier call:
//   - checkout.complete of a source paid from a supplier balance (`ticketing.payment = supplier_balance`) for an OTA on
//     `manual_review` answers `422 UNPROCESSABLE` with `details.reason = "offer_not_bookable"` (`offerNotBookable`, in
//     neutral words that name no policy; the one reason of every completion refusal the traveller did not cause, the
//     lead's ruling S16): nothing claimed, nothing sent, no payment changed; the info line `bookings.offer_not_bookable`
//     names the checkout only.
//   - `issue_at_booking` runs as `issue_after_payment` for such a source: `issueAtCreate` takes the capability, so the
//     order is created without the issue flag, and step 5 requests ticketing after the capture (`runsUnder`). The
//     answer's `policy` stays the OTA's own setting.
// A source paid by the agency (Amadeus) keeps every policy as before.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the check after OBE-129's (so a caller who may not see the checkout keeps its `404`), the message, the info line's name
// and fields, the answer's `policy` as the OTA's setting, and checkout.completeWithAirlineCard left as it is (the card
// paid to the airline pays the order, never a supplier balance, and that completion always issues at creation).
// 2026-12-10: accepted with the owner's go for wave 84.
// 2026-12-10 (OBE-141, its steps 2 and 3; OBE-137's note of 2026-12-09, point (2)): the last adapter imports of this
// file are gone, and with them its entry in X-060's list. The constructor no longer takes the `AmadeusClient` it kept
// unused since OBE-132 (the owner's answer 2 of 2026-12-10 lets the four tests that build the orchestrator drop that
// one argument), and the re-export of `createFailureKind` and its type is gone with its import: its two tests import
// it from the adapter's order-failures.ts. This file imports nothing from src/supply/adapters/. And the price with
// extras' confirmation reads the answer's extras through the priced-offer reader of the base priced offer's supplier
// (`extrasMissingFrom` and `extraNets` take it; its block's note of 2026-12-02), as it reads the confirmed offers.
// 2026-12-22 (OBE-169; multi-supplier plan §4.10, money rules 1 and 2, plan key BM7-03; OADR-0019 items 8 and 9;
// OADR-0020 item 5): step 2 of a source whose price reference is used once, or that is paid from a supplier balance.
//   - Rule 1: the placement asked before the claim (OBE-128) may ask for it (`pricesAgainBeforeOrder`, the adapter's
//     answer, never a supplier's name): `repriceIfNeeded` then always prices again, whatever the priced offer's age,
//     and `recordSending` consumes the re-priced offer's reference once (`PricedOffersRepository.consumePriceReference`
//     of OBE-162) in its transaction, under the booking's lock, before anything is sent. A reference that is used,
//     expired or without a validity is never sent: the transaction rolls back, the booking fails with the authorisation
//     kept (as a request that never left), the error line `bookings.price_reference_not_consumed` names the booking and
//     the priced offer, and the answer is `503 SUPPLIER_UNAVAILABLE` (`priceReferenceRefused`), so the same call may be
//     made again and prices again.
//   - Rule 2: for a source paid from a supplier balance (`ticketing.payment = supplier_balance`, read in step 0, the
//     sources OBE-168's table is for), `recordSending` commits the booking's order row (kind `flight`) and its
//     write-ahead in the same transaction, before the request leaves; a booking whose write-ahead is set never sends its
//     order again (`504 SUPPLIER_TIMEOUT` of the pending booking, the error line `bookings.order_written_ahead`), and a
//     restart, a replay or a second tab meets the booking of the checkout first (step 0's and the claim's
//     `existingBookingError`). A created order's number goes to that row at once (`recordOrderRef`), before Check
//     payable; a number that cannot be written leaves the booking pending like an order that cannot be recorded
//     (`record_failed`, the error line `bookings.order_ref_not_recorded` with the error's name only).
// The unknown outcome of such a source is OBE-218's (the staff's review at once, no reconciliation window, one neutral
// alert): this task adds no alert. Until OBE-170 the PKFare adapter has no Check payable, so a created PKFare order ends
// at `notPayable` (`504 SUPPLIER_TIMEOUT`, the booking pending with its hold, nothing captured, the alert NOT_PAYABLE).
// 2027-01-01 (OBE-170): it has one (OrderPricing, then WalletBalance), so a created PKFare order is payable, released or
// pending by the paragraph of OBE-170 above; with no wallet set PKFare's B207 keeps it at `notPayable`.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the write-ahead before the consume in the transaction, the `503` and its words, the log lines' names, the order
// number written before Check payable, and the placement carried with the claim (`Claimed.placement`).
// 2026-12-23: accepted with the owner's go for wave 93.
import { InjectQueue } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { components } from "@velexis/api-types";
import type { TenantDatabase, Updateable } from "@velexis/db";
import { AppError, toErrorEnvelope } from "@velexis/errors";
import type { JobsOptions, Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import {
  extraNets,
  extrasMissingFrom,
  extrasPriceQueryOf,
  pricingExtrasOf,
  SERVICES_INCLUDE,
  storedExtrasOf,
  storedOffersOf,
  type ServiceExtra,
} from "../checkout/ancillaries.service";
import { effectiveStatus, progressOf, type TravelerView } from "../checkout/checkout.mapper";
import { CheckoutRepository, type CheckoutChildren, type CheckoutRow } from "../checkout/checkout.repository";
import {
  baseAmountsFor,
  isPricingMode,
  type PricingMode,
  type SelectionPrices,
} from "../checkout/pricing-mode";
import { requirementsForPricedOffer } from "../checkout/requirements";
import { TravelerDocuments } from "../checkout/traveler-documents";
import { CustomerContext } from "../common/auth/customer.guard";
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
import type { SharedConfig } from "../config";
import { InvalidNotificationError } from "../notifications/outbox.service";
import { StaffRecipients } from "../notifications/staff-recipients";
import {
  AIRLINE_CARD_FEATURE,
  AIRLINE_CARD_METHOD,
  AIRLINE_PROVIDER,
} from "../payments/airline-card/airline-card.gateway";
import type { SensitiveCard } from "../payments/airline-card/sensitive-card";
import {
  PAYMENT_GATEWAY,
  recordedPaymentAccount,
  type GatewayContext,
  type GatewayPayment,
  type GatewayState,
  type PaymentGateway,
} from "../payments/payment-gateway";
import { PaymentsRepository, type PaymentRow } from "../payments/payments.repository";
import { addSafetyNet, safetyNetJob } from "../payments/payments.processor";
import { stateValues, toPayment } from "../payments/payments.service";
import { Money, type FeeLine } from "../pricing/pricing.types";
import type { ParsedOffer } from "../shopping/offers.mapper";
import { offerReaderOf, pricedOfferReaderOf } from "../supply/readers";
import { snapshotOf, warningsOf } from "../shopping/priced-offers.mapper";
import { finishDraft, velexisSupplyOf, type SupplyDraft } from "../shopping/velexis-supply";
import { PricedOffersRepository } from "../shopping/priced-offers.repository";
import {
  PricedOffersService,
  type CheckoutPricedOffer,
  type ServicesPricing,
} from "../shopping/priced-offers.service";
import {
  paidFromSupplierBalance,
  SupplyEngine,
  ticketingPolicyFrom,
  ticketingPolicyOf,
  UnknownSourceError,
  type ExtrasPriceAnswer,
  type RowSource,
  type SourceTicketingPolicy,
} from "../supply/engine";
import type {
  CancelOrReleaseCallResult,
  CheckPayableCallResult,
  CheckPayableQuery,
  CreateOrderCallResult,
  CreateOrderQuery,
  ExtrasPriceQuery,
  NeutralOrder,
  OrderPlacement,
  RequestTicketingCallResult,
  SupplyCallContext,
  TicketingCapability,
} from "../supply/interface";
import { CallerContext } from "../tenancy/caller-resolver";
import { PlatformCache } from "../tenancy/platform-cache";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { afterCommit, TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import { newBookingReference } from "./booking-reference";
import { BookingsRepository, type BookingRow, type BookingSettingsRow } from "./bookings.repository";
import { cancellationHoldFactsOf, cancellationHoldOf } from "./cancellation-state";
import { mainLocatorIn, velexisSourceOf } from "./record-locators";
import {
  completionTokenExpiry,
  GuestAccessService,
  NO_BOOKING_TOKEN,
  type DeliveredBookingToken,
  type IssuedBookingToken,
} from "./guest-access.service";
import {
  BookingTravelerDocuments,
  eventActorOf,
  FIRST_TICKETING_RETRY_MS,
  OrderRecorder,
  ticketCoverage,
  ticketingStateOf,
  toBooking,
  type BookingViewInput,
  type CheckoutCompletion,
  type CheckoutTravelerView,
  type RecordedOrder,
  type Warning,
} from "./order-recorder";
import {
  issueAtCreate,
  pricingTravelersOf,
  requiresInstantTicketing,
  type OrderTraveler,
  type TicketingPolicy,
} from "./order-request.builder";
import {
  AIRLINE_CARD_NOT_TICKETED,
  CAPTURE_RETRY_DELAY_MS,
  mustCaptureOrder,
  notSearchableReason,
  RECONCILE_MANUAL_REVIEW_EVENT,
  RECONCILE_SUPPLIERS,
  RECONCILE_WINDOW_MS,
  reconcileJob,
  ReconcileRepository,
  settleAirlineCardOrder,
  type AirlineCardSettlementDeps,
} from "./reconcile.service";
import { SupplierOrdersRepository } from "./supplier-orders.repository";
import { recordTicketingAccepted, TICKETING_SUPPLIERS, ticketingAcceptedOf } from "./ticketing.service";

export { CAPTURE_RETRY_DELAY_MS, RECONCILE_WINDOW_MS };

type Schemas = components["schemas"];
export type CheckoutCompleteRequest = Schemas["CheckoutCompleteRequest"];
type MoneyAmount = Schemas["Money"];

/** The input of checkout.complete. */
export interface CompleteCheckoutInput {
  readonly checkoutId: string;
  readonly body: CheckoutCompleteRequest;
  readonly acceptLanguage?: string | undefined;
}

/** The booking of a card the airline declined, for the completion service's answer and alerts. */
export interface DeclinedBooking {
  readonly id: string;
  readonly reference: string;
  readonly checkoutId: string;
  /** The OTA's default locale (its staff alerts). */
  readonly locale: string;
}

/**
 * The input of checkout.completeWithAirlineCard (OBE-051), after the completion service's checks: the switches, the
 * limits, the card's Luhn digit, expiry and brand.
 */
export interface AirlineCardCompletionInput {
  readonly checkoutId: string;
  readonly paymentId: string;
  readonly expectedTotal: MoneyAmount;
  /** The traveller's card, in memory for this request only: the completion service discards it once this returns. */
  readonly card: SensitiveCard;
  readonly acceptLanguage?: string | undefined;
  /**
   * The limits checked once more right before the card is sent (the claim committed, so no other completion of the
   * checkout can send a card meanwhile): throws the limit's error (`403 PAYMENT_ATTEMPTS_EXCEEDED`, `403
   * FEATURE_DISABLED` while suspended, `503 SERVICE_UNAVAILABLE`), and the booking then fails unsent.
   */
  readonly beforeSend: () => Promise<void>;
  /**
   * The answer to a card the airline declined, called before the booking and the payment are recorded `failed` (which
   * frees the checkout for the next completion, whose `beforeSend` must see this attempt): the completion service
   * counts the attempt and alerts (`402 PAYMENT_DECLINED`, or `403 PAYMENT_ATTEMPTS_EXCEEDED`).
   */
  readonly declined: (booking: DeclinedBooking, error: AppError) => Promise<AppError>;
}

/** What both completions share once their bodies are read. */
interface CompletionRequest {
  readonly checkoutId: string;
  /** The payment to complete with; the checkout's active one when absent (checkout.complete only). */
  readonly paymentId: string | undefined;
  readonly expectedTotal: MoneyAmount | undefined;
  readonly acceptLanguage: string | undefined;
  /** The card of checkout.completeWithAirlineCard; `undefined` for a Stripe payment. */
  readonly airline: AirlineCardSend | undefined;
}

/** The airline card of a completion, the last check of the limits and the answer to a decline. */
interface AirlineCardSend {
  readonly card: SensitiveCard;
  readonly beforeSend: AirlineCardCompletionInput["beforeSend"];
  readonly declined: AirlineCardCompletionInput["declined"];
}

/** The warning of an airline-card order that came back without every ticket (`201`, OADR-0004). */
export const TICKETING_MANUAL_REVIEW_WARNING = "TICKETING_MANUAL_REVIEW";

/**
 * The staff alert's kind of a ticketing request that failed and is not sent again (OBE-132, step 5; the file header):
 * its dedupe key is `staff.manual_review:<bkg_…>:ticketing_not_resent`.
 */
export const TICKETING_NOT_RESENT = "ticketing_not_resent";

/**
 * The staff-only booking event of a created order that Check payable did not answer `payable` (OBE-142; the file
 * header): the booking stays `pending`, nothing captured.
 */
export const NOT_PAYABLE_EVENT = "booking.order_not_payable";

/**
 * The staff alert's kind of a created order that Check payable did not answer `payable` (OBE-142; the file header): its
 * dedupe key is `staff.manual_review:<bkg_…>:order_not_payable`.
 */
export const NOT_PAYABLE = "order_not_payable";

/**
 * The outcomes of Check payable whose order is released (OBE-170; plan §4.9): the source refuses the order, prices it
 * above the expected debit, or its balance does not cover it (see the file header).
 */
const RELEASED_OUTCOMES: ReadonlySet<string> = new Set(["refused", "higher_amount", "balance_short"]);

/**
 * The staff alert's kind of an unknown outcome of a source the reconciliation does not look for (OBE-218; the file
 * header): the kind of the reconciliation's own review alert, so its dedupe key is
 * `staff.manual_review:<bkg_…>:reconcile_manual_review`, one per booking.
 */
export const NOT_SEARCHABLE_REVIEW = "reconcile_manual_review";

/** The statuses of an airline-card payment that a completion may send the card for. */
const AIRLINE_CARD_PAYABLE: ReadonlySet<string> = new Set(["requires_payment_method", "failed"]);

/** A priced offer older than this is priced again before the order (contract step 4, `repriceAfterMinutes`). */
export const REPRICE_AFTER_MS = 10 * 60_000;

/** How long a job enqueue after a commit may take before it is left to the jobs' own scans. */
export const ENQUEUE_TIMEOUT_MS = 2000;

/**
 * The job names this module adds to `ota-payments` (OBE-040 consumes them). Their payload is the queue's
 * `{tenantId, id}` with the payment id (ota/docs/architecture.md §6: ids only, ADR-0009 point 10).
 */
export const PAYMENT_JOBS = Object.freeze({
  captureRetry: "payment.capture_retry",
  void: "payment.void",
} as const);

/** The payload of a `PAYMENT_JOBS` job: the tenant and the payment (`pay_…`). */
export interface PaymentJobData {
  readonly tenantId: string;
  readonly id: string;
}

/** How often the read and claim start again when the checkout or its payment changed meanwhile. */
const CLAIM_ATTEMPTS = 3;

/** `fieldErrors` of a `422 CHECKOUT_INCOMPLETE`, at most. */
const MAX_FIELD_ERRORS = 50;

const POLICIES: readonly TicketingPolicy[] = ["issue_at_booking", "issue_after_payment", "manual_review"];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What step 0 read, for the claim and the call. */
interface Prepared {
  readonly checkout: CheckoutRow;
  readonly children: CheckoutChildren;
  readonly travelers: readonly CheckoutTravelerView[];
  readonly settings: BookingSettingsRow;
  /** The OTA's ticketing policy, as its settings hold it. */
  readonly policy: TicketingPolicy;
  /**
   * The ticketing capability of the priced offer's source (OBE-144), by which the policy applies (`runsUnder`); absent
   * where step 0 did not read it.
   */
  readonly ticketing?: TicketingCapability;
  readonly priced: CheckoutPricedOffer;
  readonly payment: PaymentRow;
  readonly minorUnits: number;
  readonly pricingMode: string;
  readonly createdByStaffId: string | null;
  readonly locale: string;
}

/** A claimed booking. */
interface Claimed {
  readonly booking: BookingRow;
  readonly payment: PaymentRow;
  /**
   * Where the source places the order, as asked before the claim (OBE-128); since OBE-169 its `pricesAgainBeforeOrder`
   * makes step 2 price again before every order and consume the new reference (`repriceIfNeeded`, `recordSending`).
   * Absent where the caller has none: the completion of before.
   */
  readonly placement?: OrderPlacement | undefined;
}

/** The travellers a re-price sends (`pricingTravelersOf`), as the pricing request takes them. */
type AmadeusTravelers = ExtrasPriceQuery["travelers"];

/** The new prices of one stored extra after a re-price: selling and Amadeus price, its `ancillary_service` lines. */
interface ExtraPrices extends SelectionPrices {
  readonly feeLines: readonly FeeLine[];
}

/** A re-pricing of step 2: the new priced offer and, per stored extra in their order, its new prices or `undefined`. */
interface RepriceQuote {
  readonly priced: CheckoutPricedOffer;
  /** The Amadeus `warnings` of the pricing answer. */
  readonly warnings: unknown;
  readonly extras: ReadonlyArray<ExtraPrices | undefined>;
}

/** Where a re-price moves the checkout (and, when accepted, its booking): amounts in its pricing mode. */
interface Repriced {
  readonly priced: CheckoutPricedOffer;
  readonly offer: string;
  readonly ancillaries: string;
  /** Σ of the confirmed extras' Amadeus prices (`bookings.net_services_amount`). */
  readonly netServices: string;
  readonly total: string;
  /** The stored extras with their new prices (`details` as JSON text), and those Amadeus no longer confirms. */
  readonly extras: {
    readonly update: ReadonlyArray<{
      readonly id: string;
      readonly priceAmount: string;
      readonly netAmount: string;
      readonly details: string;
    }>;
    readonly remove: readonly string[];
  };
  readonly warnings: Warning[];
}

/** The unique constraints of `bookings` a claim can hit. */
const CHECKOUT_UNIQUE = "bookings_checkout_id_key";
const REFERENCE_UNIQUE = "bookings_reference_key";

/** The PostgreSQL unique violation of `constraint`. */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    isRecord(error) &&
    (error as { code?: unknown }).code === "23505" &&
    (error as { constraint?: unknown }).constraint === constraint
  );
}

/** A Warning of our own (Warning.code is Amadeus's integer: ours name themselves in `title`). */
function ownWarning(title: string, detail: string): Warning {
  return { title, detail };
}

/**
 * The warnings of a completion that the supplier gave (the re-price, the created order and its issuance), as opposed to
 * Velexis's own (`ownWarning`). OBE-150: a checkout of a source Velexis supplies answers only its own.
 */
const SUPPLIER_WARNINGS = new WeakSet<Warning>();

/** `warnings`, each marked as the supplier's (`SUPPLIER_WARNINGS`). */
export function supplierWarnings(warnings: readonly Warning[]): Warning[] {
  warnings.forEach((warning) => SUPPLIER_WARNINGS.add(warning));
  return [...warnings];
}

/**
 * The answer to a checkout that already has a booking (steps 0 and 1). A request with another key gets no guest
 * token: the one of the first answer exists only there and in its replays.
 */
function existingBookingError(booking: { readonly id: string; readonly status: string }): AppError {
  if (booking.status === "pending") {
    return new AppError("SUPPLIER_TIMEOUT", {
      message: "We are confirming your booking with the airline. Do not book again.",
      details: { bookingId: booking.id, ...NO_BOOKING_TOKEN, replayed: false },
    });
  }
  return new AppError("CHECKOUT_ALREADY_COMPLETED", { details: { bookingId: booking.id } });
}

/**
 * A `pending` booking whose order may exist (a lost answer): `504 SUPPLIER_TIMEOUT` with the booking and, for a
 * guest's key caller, its guest token.
 */
function supplierTimeout(
  bookingId: string,
  cause?: unknown,
  token: DeliveredBookingToken = NO_BOOKING_TOKEN,
): AppError {
  return new AppError("SUPPLIER_TIMEOUT", {
    message: "We are confirming your booking with the airline. Do not book again.",
    details: {
      bookingId,
      bookingToken: token.bookingToken,
      bookingTokenExpiresAt: token.bookingTokenExpiresAt,
      replayed: false,
    },
    cause,
  });
}

/**
 * The guest token of a stored `504 SUPPLIER_TIMEOUT` (its `details`, as the first answer gave it), for the final `201`
 * of its replays; none when the details hold none (a customer's booking, the edge, whose token is in the cookie).
 */
export function storedBookingTokenOf(response: IdempotencyResponse): DeliveredBookingToken {
  const error = isRecord(response.body) ? response.body["error"] : undefined;
  const details = isRecord(error) && isRecord(error["details"]) ? error["details"] : {};
  const token = details["bookingToken"];
  const expiresAt = details["bookingTokenExpiresAt"];
  return typeof token === "string" && typeof expiresAt === "string"
    ? { bookingToken: token, bookingTokenExpiresAt: expiresAt }
    : NO_BOOKING_TOKEN;
}

/** A booking id as checkout.complete writes them. */
const BOOKING_ID = /^bkg_[0-9A-Za-z]{16,40}$/;

/**
 * The pending booking a stored answer of checkout.complete names: a `504 SUPPLIER_TIMEOUT` with `details.bookingId`
 * (the idempotency `resourceOf` hook); `undefined` for any other answer.
 */
export function pendingBookingOf(response: IdempotencyResponse): IdempotencyResource | undefined {
  const error = isRecord(response.body) ? response.body["error"] : undefined;
  if (response.status !== 504 || !isRecord(error) || error["code"] !== "SUPPLIER_TIMEOUT") {
    return undefined;
  }
  const bookingId = isRecord(error["details"]) ? error["details"]["bookingId"] : undefined;
  return typeof bookingId === "string" && BOOKING_ID.test(bookingId)
    ? { type: "booking", id: bookingId }
    : undefined;
}

/** A stored `504 SUPPLIER_TIMEOUT` as its replays send it while the booking is undecided: `details.replayed: true`. */
export function replayedTimeout(response: IdempotencyResponse): IdempotencyResponse {
  const body = isRecord(response.body) ? response.body : {};
  const error = isRecord(body["error"]) ? body["error"] : {};
  const details = isRecord(error["details"]) ? error["details"] : {};
  return {
    ...response,
    body: { ...body, error: { ...error, details: { ...details, replayed: true } } },
  };
}

/**
 * The final error of a checkout.complete whose booking failed after its `504` (the reconciliation proved the order
 * absent): `502 SUPPLIER_ERROR`, the public code of a reconciled create-order that failed; nothing was booked and the
 * authorisation is released. An airline-card booking is never failed by the reconciliation (the card may have been
 * charged); one the staff failed answers with the airline's wording (`airline`).
 */
export function reconciledFailure(bookingId: string, airline = false): AppError {
  return new AppError("SUPPLIER_ERROR", {
    message: airline
      ? "The airline did not confirm the booking. Nothing was booked; a charge on your card is reversed by the airline."
      : "The airline did not confirm the booking. Nothing was booked and your payment was released.",
    details: { bookingId, bookingStatus: "failed" },
  });
}

/** The answer of a refused order (step 2), with the supplier issue kept for console scope. */
export function rejectionAnswer(error: AppError, priceDetails: JsonObject): AppError {
  if (
    error.code === "SOLD_OUT" ||
    error.code === "TRAVELER_DATA_INVALID" ||
    error.code === "TICKETING_FAILED"
  ) {
    return error;
  }
  const supplier = error.supplier === undefined ? {} : { supplier: error.supplier };
  if (error.code === "PRICE_CHANGED") {
    return new AppError("PRICE_CHANGED", {
      message: "The airline changed the price. Please review the new total.",
      details: priceDetails,
      ...supplier,
      cause: error,
    });
  }
  return new AppError("SUPPLIER_ERROR", { ...supplier, cause: error });
}

/**
 * The answer to an Amadeus call that did not create an order (a re-price that failed, or a Flight Create Orders that
 * was not sent), in the operation's codes: a timeout of the token request or of the pricing is `503
 * SUPPLIER_UNAVAILABLE` (a `504` would tell the client to look for a booking that does not exist), an office the
 * connection may not use `424 SUPPLIER_NOT_CONFIGURED`, a pricing Amadeus refused (`SUPPLIER_REJECTED`,
 * `VERSION_CONFLICT`) `502 SUPPLIER_ERROR` with the supplier issue; the others as they are.
 */
export function notSentAnswer(error: unknown): unknown {
  if (!(error instanceof AppError)) {
    return error;
  }
  if (error.code === "SUPPLIER_TIMEOUT") {
    return new AppError("SUPPLIER_UNAVAILABLE", { cause: error });
  }
  if (error.code === "OFFICE_NOT_ALLOWED") {
    return new AppError("SUPPLIER_NOT_CONFIGURED", { cause: error });
  }
  if (error.code === "SUPPLIER_REJECTED" || error.code === "VERSION_CONFLICT") {
    return new AppError("SUPPLIER_ERROR", {
      ...(error.supplier === undefined ? {} : { supplier: error.supplier }),
      cause: error,
    });
  }
  return error;
}

// `createFailureKind` and its type moved, unchanged, into the Amadeus adapter's folder with the two sets it reads
// (src/supply/adapters/amadeus/order-failures.ts; OBE-136 and its note of 2026-11-30: an adapter classifies its own
// failures, plan §4.1). This file re-exported them, with their import, until OBE-141 removed both (X-060's list in
// eslint.config.mjs is gone with it); the tests that read them import them from the adapter.

/** True for an airline-card payment (`payments.method = airline_card`): the airline charges it (OADR-0004). */
export function isAirlineCard(payment: Pick<PaymentRow, "method">): boolean {
  return payment.method === AIRLINE_CARD_METHOD;
}

// The airline card's Flight Create Orders bodies (`airlineCardOrderBody`, `redactedAirlineCardOrderBody`, OBE-051 and
// FIX-W29-SECURITY) moved, unchanged, into the Amadeus adapter's Create order call with their tests
// (src/supply/adapters/amadeus/create-order-call.ts; OBE-128 step 6): the adapter's airline-card extension is the only
// reader of the full card, and this file hands the SensitiveCard to the engine without reading it.

/** The answer to a card the airline declined (Amadeus 1304): `402 PAYMENT_DECLINED`, the supplier issue for console. */
export function airlineCardDeclined(error: AppError): AppError {
  return new AppError("PAYMENT_DECLINED", {
    message: "The airline declined the card. Check the card details or pay with another card.",
    ...(error.supplier === undefined ? {} : { supplier: error.supplier }),
    cause: error,
  });
}

/**
 * The answer to checkout.completeWithAirlineCard for a checkout whose source takes no airline card (OBE-129; its
 * declaration's `paymentMethods.airlineCard` is false): the `403 FEATURE_DISABLED` of the method switched off
 * (`details.feature: airlineCard`, AirlineCardGateway), in neutral words.
 */
export function airlineCardNotTaken(): AppError {
  return new AppError("FEATURE_DISABLED", {
    message: "The airline card cannot pay for this booking. Choose another payment method.",
    details: { feature: AIRLINE_CARD_FEATURE },
  });
}

/** The neutral `details.reason` of a completion refused for a cause the traveller did not cause (OBE-144, ruling S16). */
export const OFFER_NOT_BOOKABLE = "offer_not_bookable";

/**
 * The answer to checkout.complete for a checkout whose offer the OTA cannot book (OBE-144; for an OTA on `manual_review`,
 * a source paid from a supplier balance): `422 UNPROCESSABLE` with `details.reason = "offer_not_bookable"`, in neutral
 * words that name no policy, stop, cap or limit.
 */
export function offerNotBookable(): AppError {
  return new AppError("UNPROCESSABLE", {
    message: "This offer cannot be booked. Search again and choose another offer.",
    details: { reason: OFFER_NOT_BOOKABLE },
  });
}

/**
 * Whether step 2 commits the booking's order row and its write-ahead before the order leaves (OBE-169, money rule 2):
 * a source paid from a supplier balance (`ticketing.payment = supplier_balance`, the sources OBE-168's table is for), by
 * the ticketing capability step 0 read, never by a supplier's name.
 */
function writesAhead(prepared: Pick<Prepared, "ticketing">): boolean {
  return prepared.ticketing !== undefined && paidFromSupplierBalance(prepared.ticketing);
}

/**
 * Thrown inside `recordSending`'s transaction (OBE-169, money rule 1) when the re-priced offer's reference cannot be
 * consumed (used, expired or without a validity): the transaction rolls back and nothing is sent.
 */
export class PriceReferenceNotConsumed extends Error {
  override readonly name = "PriceReferenceNotConsumed";

  constructor(readonly pricedOfferId: string | undefined) {
    super("the price reference of the order could not be consumed");
  }
}

/**
 * The answer to a completion whose price reference could not be consumed (OBE-169): nothing was booked or charged and
 * the authorisation is kept, so the same call may be made again, which prices again (`503 SUPPLIER_UNAVAILABLE`, which
 * releases the Idempotency-Key and checkout.complete lists).
 */
export function priceReferenceRefused(): AppError {
  return new AppError("SUPPLIER_UNAVAILABLE", {
    message: "The price of this offer could not be confirmed. Nothing was booked or charged; try again.",
  });
}

/**
 * The policy a completion runs under (OBE-144): the OTA's, applied by the ticketing capability of the priced offer's
 * source when step 0 read it (supply/engine/ticketing-policy.ts), else the OTA's as it is.
 */
function runsUnder(prepared: Pick<Prepared, "policy" | "ticketing">): SourceTicketingPolicy {
  return prepared.ticketing === undefined
    ? prepared.policy
    : ticketingPolicyOf(prepared.ticketing, prepared.policy);
}

/**
 * The OTA's share of a booking in its pricing mode: the priced offer's markup, rule and fees at the selling price, none
 * at the airline's price (`net`: the airline charges its fare, OADR-0004 point 4; `bookings_net_pricing_ck`).
 */
export function sellingPartsOf(
  pricingMode: string,
  priced: Pick<CheckoutPricedOffer["row"], "markupAmount" | "markupRuleId" | "feeAmount">,
): { readonly markup_amount: string; readonly markup_rule_id: string | null; readonly fees_amount: string } {
  return pricingMode === "net"
    ? { markup_amount: "0", markup_rule_id: null, fees_amount: "0" }
    : {
        markup_amount: priced.markupAmount,
        markup_rule_id: priced.markupRuleId,
        fees_amount: priced.feeAmount,
      };
}

@Injectable()
export class BookingOrchestrator {
  private readonly baseDomain: string;

  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly callers: CallerContext,
    private readonly requestContext: RequestContext,
    private readonly customers: CustomerContext,
    private readonly repository: BookingsRepository,
    private readonly checkouts: CheckoutRepository,
    private readonly payments: PaymentsRepository,
    private readonly checkoutDocuments: TravelerDocuments,
    private readonly bookingDocuments: BookingTravelerDocuments,
    private readonly recorder: OrderRecorder,
    private readonly pricedOffers: PricedOffersService,
    private readonly engine: SupplyEngine,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly staffRecipients: StaffRecipients,
    @InjectQueue(OTA_QUEUE.payments) private readonly paymentsQueue: Queue,
    @InjectQueue(OTA_QUEUE.bookings) private readonly bookingsQueue: Queue,
    private readonly reconcile: ReconcileRepository,
    private readonly guestAccess: GuestAccessService,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: PinoLogger,
    config: ConfigService<SharedConfig, true>,
  ) {
    logger.setContext(BookingOrchestrator.name);
    this.baseDomain = config.get("STOREFRONT_BASE_DOMAIN", { infer: true });
  }

  /**
   * The registry reads of OBE-148's helper (OBE-150). A property, not a constructor parameter, so the constructor and
   * the tests that build the orchestrator argument by argument stay as they are.
   */
  @Inject(PlatformCache) private readonly platform!: PlatformCache;

  /**
   * Step 2's money rules 1 and 2 (OBE-169): the orders of a source paid from a supplier balance (OBE-168), whose order
   * row and write-ahead `recordSending` commits, and the single-use price reference of a priced offer (OBE-162), which
   * it consumes. Properties, as `platform`, so the constructor and the tests that build the orchestrator argument by
   * argument stay as they are.
   */
  @Inject(SupplierOrdersRepository) private readonly supplierOrders!: SupplierOrdersRepository;
  @Inject(PricedOffersRepository) private readonly pricedOfferRows!: PricedOffersRepository;

  // ---- checkout.complete -------------------------------------------------------------------------------------------

  async complete(input: CompleteCheckoutInput): Promise<CheckoutCompletion> {
    const tenant = this.tenants.require();
    const ctx = this.gatewayContext(tenant);
    const request: CompletionRequest = {
      checkoutId: input.checkoutId,
      paymentId: input.body.paymentId,
      expectedTotal: input.body.expectedTotal,
      acceptLanguage: input.acceptLanguage,
      airline: undefined,
    };
    return await this.completeWith(tenant, ctx, request, async (prepared) => {
      const state = await this.gateway.refresh(
        ctx,
        this.gatewayPaymentOf(prepared.payment, prepared.minorUnits),
      );
      this.checkPaymentState(prepared, state, request);
      return state;
    });
  }

  /**
   * checkout.completeWithAirlineCard (OBE-051, see the file header): the same steps with the card the airline charges.
   * The caller (the completion service) checked the switches, the limits and the card, and discards the card once this
   * returns or throws.
   */
  async completeWithAirlineCard(input: AirlineCardCompletionInput): Promise<CheckoutCompletion> {
    const tenant = this.tenants.require();
    const ctx = this.gatewayContext(tenant);
    const request: CompletionRequest = {
      checkoutId: input.checkoutId,
      paymentId: input.paymentId,
      expectedTotal: input.expectedTotal,
      acceptLanguage: input.acceptLanguage,
      airline: { card: input.card, beforeSend: input.beforeSend, declined: input.declined },
    };
    return await this.completeWith(tenant, ctx, request, (prepared) => {
      this.checkAirlinePayment(prepared, input.expectedTotal, input.card);
      return Promise.resolve(undefined);
    });
  }

  /**
   * Steps 0 and 1, then the rest (see the file header): `admit` checks the payment step 0 read (Stripe: its
   * PaymentIntent, read again; the airline card: its amount and card) and answers the provider's state, if any.
   */
  private async completeWith(
    tenant: RequestTenant,
    ctx: GatewayContext,
    request: CompletionRequest,
    admit: (prepared: Prepared) => Promise<GatewayState | undefined>,
  ): Promise<CheckoutCompletion> {
    let claimed:
      | { readonly prepared: Prepared; readonly claim: Claimed; readonly state: GatewayState | undefined }
      | undefined;
    let placement: OrderPlacement | undefined;
    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS && claimed === undefined; attempt += 1) {
      const prepared = await this.tx.run((trx) => this.prepare(trx, tenant, request));
      // Where the priced offer's source places the order (OBE-128): the adapter's placement through the engine, routed
      // by the priced offer's row (for Amadeus the tenant's connection and offices; `424` without one).
      placement ??= await this.engine.orderPlacement(this.supplyContext(tenant), {
        supplier: prepared.priced.row.supplier,
        supplyId: prepared.priced.row.supplyId ?? null,
      });
      const state = await admit(prepared);
      const claim = await this.claim(tenant, prepared, state, placement);
      if (claim !== undefined) {
        claimed = { prepared, claim: { ...claim, placement }, state };
      }
    }
    if (claimed === undefined || placement === undefined) {
      // CONFLICT is not one of the operation's codes; a 503 releases the Idempotency-Key, so the same call can retry.
      throw new AppError("SERVICE_UNAVAILABLE", {
        message: "The checkout changed while it was completed; try again.",
      });
    }
    return await this.afterClaim(tenant, ctx, claimed.prepared, claimed.claim, claimed.state, request);
  }

  // ---- Step 0: read ------------------------------------------------------------------------------------------------

  private async prepare(
    trx: TenantTransaction,
    tenant: RequestTenant,
    input: CompletionRequest,
  ): Promise<Prepared> {
    const now = this.clock.now();
    const checkout = await this.checkouts.checkout(trx, input.checkoutId);
    if (checkout === undefined || checkout.environment !== tenant.environment || !this.mayAccess(checkout)) {
      throw new AppError("NOT_FOUND", { message: "No checkout with this id." });
    }
    const existing = await this.repository.bookingOfCheckout(trx, checkout.id);
    if (existing !== undefined) {
      throw existingBookingError(existing);
    }
    const status = effectiveStatus(checkout, now);
    if (status === "completed") {
      throw new AppError("CHECKOUT_ALREADY_COMPLETED");
    }
    if (status === "expired" || status === "abandoned") {
      throw new AppError("CHECKOUT_EXPIRED");
    }
    const settings = await this.repository.settings(trx);
    if (settings === undefined) {
      this.logger.warn({ tenantId: tenant.tenantId }, "bookings.settings_missing");
      throw new AppError("TENANT_SUSPENDED", { message: "The storefront of this OTA is not ready yet." });
    }
    if (settings.paymentTiming !== "authorize_before_booking") {
      // OADR-0008 point 2: the settings API refuses the other timings until a later decision.
      throw new AppError("UNPROCESSABLE", {
        message: "This payment timing is not supported.",
        details: { reason: "payment_timing_not_supported" },
      });
    }
    const priced = await this.pricedOffers.forCheckout(trx, checkout.pricedOfferId, input.acceptLanguage);
    if (priced === undefined) {
      throw new Error("the priced offer of a checkout is missing");
    }
    if (input.airline !== undefined && !this.takesAirlineCard(priced.row)) {
      // OBE-129: the priced offer's source takes no airline card: refused as the method switched off, before the claim,
      // the placement and any use of the card (see the file header).
      this.logger.info(
        { checkoutId: checkout.id, supplier: priced.row.supplier },
        "bookings.airline_card_not_taken",
      );
      throw airlineCardNotTaken();
    }
    // OBE-144: the OTA's policy applies by the source's ticketing capability (see the file header). For an OTA on
    // `manual_review` a source paid from a supplier balance is not offered: checkout.complete refuses it here, before the
    // claim, the placement and any supplier call.
    const policy = ticketingPolicyFrom(settings.ticketingPolicy) ?? "issue_after_payment";
    const ticketing = this.engine.capabilitiesOf({
      supplier: priced.row.supplier,
      supplyId: priced.row.supplyId ?? null,
    }).ticketing;
    if (input.airline === undefined && ticketingPolicyOf(ticketing, policy) === "not_offered") {
      this.logger.info({ checkoutId: checkout.id }, "bookings.offer_not_bookable");
      throw offerNotBookable();
    }
    const children = await this.checkouts.children(trx, checkout.id);
    const travelers: CheckoutTravelerView[] = [];
    for (const row of children.travelers) {
      const opened = await this.checkoutDocuments.open(tenant.schemaName, row.id, row);
      travelers.push({ row, documents: opened.documents, discounts: opened.discounts });
    }
    const progress = progressOf(
      travelers as readonly TravelerView[],
      children.contacts,
      requirementsForPricedOffer(priced.pricedOffer),
      true,
    );
    if (!progress.travelersComplete || !progress.contactsComplete) {
      throw new AppError("CHECKOUT_INCOMPLETE", {
        message: "Complete the traveller and contact details before booking.",
        fieldErrors: progress.missing.slice(0, MAX_FIELD_ERRORS),
      });
    }
    const paymentId = input.paymentId ?? (await this.repository.activePaymentId(trx, checkout.id));
    if (paymentId === undefined) {
      throw new AppError("PAYMENT_REQUIRED", { message: "Pay for the checkout before completing it." });
    }
    const payment = await this.payments.payment(trx, paymentId);
    if (
      payment === undefined ||
      payment.checkoutId !== checkout.id ||
      payment.environment !== tenant.environment
    ) {
      throw new AppError("NOT_FOUND", { message: "No payment with this id." });
    }
    const extras = await this.repository.checkoutExtras(trx, checkout.id);
    if (input.airline !== undefined) {
      this.checkAirlinePayable(payment, extras?.pricingMode);
    } else if (payment.method === AIRLINE_CARD_METHOD) {
      throw new AppError("UNPROCESSABLE", {
        message: "Complete an airline-card payment with checkout.completeWithAirlineCard.",
        details: { reason: "use_airline_card_completion" },
      });
    } else if (payment.provider !== "stripe") {
      throw new AppError("UNPROCESSABLE", {
        message: "This payment cannot complete the checkout.",
        details: { reason: "payment_provider_not_supported" },
      });
    } else if (
      payment.providerPaymentId === null ||
      ["canceled", "refunded", "partially_refunded"].includes(payment.status) ||
      // The reconciliation proved the order of this payment's booking absent: its authorisation is being voided.
      (payment.bookingId !== null && (await this.reconcile.notFound(trx, payment.bookingId)))
    ) {
      throw new AppError("PAYMENT_REQUIRED", { message: "Pay for the checkout before completing it." });
    }
    return {
      checkout,
      children,
      travelers,
      settings,
      policy,
      ticketing,
      priced,
      payment,
      minorUnits: (await this.payments.currencyMinorUnits(trx, checkout.currency)) ?? 2,
      pricingMode: extras?.pricingMode ?? "markup_rules",
      createdByStaffId: extras?.createdByStaffId ?? null,
      locale: checkout.locale ?? settings.defaultLocale,
    };
  }

  /**
   * Whether the source of a priced offer's row takes the card paid to the airline (OBE-129): its declaration's
   * `paymentMethods.airlineCard`, read through the engine, routed by the row (an unknown source is refused there,
   * `UnknownSourceError`, as the placement would refuse it).
   */
  private takesAirlineCard(row: RowSource): boolean {
    return this.engine.capabilitiesOf({ supplier: row.supplier, supplyId: row.supplyId ?? null })
      .paymentMethods.airlineCard;
  }

  /**
   * An airline-card completion's payment (step 0, see the file header): the checkout's `airline_card` payment awaiting
   * the card, in the checkout's `net` pricing; `422 UNPROCESSABLE` otherwise.
   */
  private checkAirlinePayable(payment: PaymentRow, pricingMode: string | undefined): void {
    if (payment.method !== AIRLINE_CARD_METHOD || payment.provider !== AIRLINE_PROVIDER) {
      throw new AppError("UNPROCESSABLE", {
        message: "This payment is not an airline-card payment: complete it with checkout.complete.",
        details: { reason: "not_airline_card_payment" },
      });
    }
    if (!AIRLINE_CARD_PAYABLE.has(payment.status)) {
      throw new AppError("UNPROCESSABLE", {
        message: "This payment does not take a card any more. Start the payment again.",
        details: { reason: "payment_not_awaiting_card", status: payment.status },
      });
    }
    if (pricingMode !== "net") {
      // checkout.createPayment {method: "airline_card"} sets it; a card payment made since cancelled this one.
      throw new AppError("UNPROCESSABLE", {
        message: "The checkout is not at the airline's price. Start the payment again.",
        details: { reason: "pricing_mode_not_net" },
      });
    }
  }

  /**
   * The airline-card payment must hold the checkout total, which must be the `expectedTotal` the traveller saw, and its
   * Amadeus card fee must have been quoted for this card's brand (`checkouts.payment_brand`, the brand of the last card
   * hint: checkout.createPayment and checkout.updatePayment keep it). A total without a quoted fee (no brand yet) holds
   * no card fee, while the airline charges the fee of the card's brand: refused too. `409 PAYMENT_AMOUNT_MISMATCH`
   * otherwise (step 0). Nothing is sent and the attempt is not counted.
   */
  private checkAirlinePayment(prepared: Prepared, expected: MoneyAmount, card: SensitiveCard): void {
    const { checkout, payment, minorUnits } = prepared;
    const details = {
      paymentId: payment.id,
      paymentAmount: this.money(payment.amount, payment.currency, minorUnits),
      checkoutTotal: this.money(checkout.totalAmount, checkout.currency, minorUnits),
    };
    if (payment.currency !== checkout.currency || !new Money(payment.amount).equals(checkout.totalAmount)) {
      throw new AppError("PAYMENT_AMOUNT_MISMATCH", {
        message: "The total changed after the payment was created. Please start the payment again.",
        details,
      });
    }
    if (expected.currency !== payment.currency || !new Money(expected.amount).equals(payment.amount)) {
      throw new AppError("PAYMENT_AMOUNT_MISMATCH", {
        message: "The amount the airline charges is not the one you confirmed. Please review it.",
        details: { ...details, expectedTotal: { amount: expected.amount, currency: expected.currency } },
      });
    }
    if (checkout.paymentBrand !== card.brand()) {
      // The Amadeus card fee in the total was quoted for another brand, or for none (checkout.updatePayment).
      throw new AppError("PAYMENT_AMOUNT_MISMATCH", {
        message:
          checkout.paymentBrand === null
            ? "The card fee was not quoted for this card yet. Update the payment with this card and review the total."
            : "The card fee was quoted for another card. Update the payment with this card and review the total.",
        details: { ...details, reason: "card_changed" },
      });
    }
  }

  /** The PaymentIntent must hold the checkout total (step 0). */
  private checkPaymentState(prepared: Prepared, state: GatewayState, body: CompletionRequest): void {
    const { checkout, payment, minorUnits } = prepared;
    if (state.status === "failed") {
      throw new AppError("PAYMENT_DECLINED", { message: "The payment was declined. Pay with another card." });
    }
    if (state.status !== "authorized" && state.status !== "captured") {
      throw new AppError("PAYMENT_REQUIRED", { message: "The payment is not authorised yet." });
    }
    if (state.card !== null && payment.cardBrand !== null && state.card.brand !== payment.cardBrand) {
      // The card fee was quoted for the hint's brand (README, payments "Not yet"); the amount is what decides.
      this.logger.warn({ paymentId: payment.id }, "bookings.card_brand_differs_from_hint");
    }
    const held = state.status === "authorized" ? state.amountCapturable : state.amountReceived;
    if (!new Money(held).equals(checkout.totalAmount)) {
      throw new AppError("PAYMENT_AMOUNT_MISMATCH", {
        message: "The total changed after the payment was created. Please pay again.",
        details: {
          paymentId: payment.id,
          paymentAmount: this.money(held, checkout.currency, minorUnits),
          checkoutTotal: this.money(checkout.totalAmount, checkout.currency, minorUnits),
        },
      });
    }
    const expected = body.expectedTotal;
    if (
      expected !== undefined &&
      (expected.currency !== checkout.currency ||
        new Money(checkout.totalAmount).greaterThan(expected.amount))
    ) {
      throw new AppError("PRICE_CHANGED", {
        message: "The total is higher than the one you confirmed. Please review it.",
        details: {
          oldPrice: { amount: expected.amount, currency: expected.currency },
          newPrice: this.money(checkout.totalAmount, checkout.currency, minorUnits),
          pricedOfferId: checkout.pricedOfferId,
        },
      });
    }
  }

  // ---- Step 1: claim -----------------------------------------------------------------------------------------------

  /** T1 (see the file header); `undefined` when the checkout or the payment changed since step 0. */
  private async claim(
    tenant: RequestTenant,
    prepared: Prepared,
    state: GatewayState | undefined,
    placement: OrderPlacement,
  ): Promise<Claimed | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.tx.run((trx) => this.claimIn(trx, tenant, prepared, state, placement));
      } catch (error) {
        if (isUniqueViolation(error, REFERENCE_UNIQUE) && attempt < 3) {
          continue;
        }
        if (isUniqueViolation(error, CHECKOUT_UNIQUE)) {
          const existing = await this.tx.run((trx) =>
            this.repository.bookingOfCheckout(trx, prepared.checkout.id),
          );
          throw existing === undefined ? error : existingBookingError(existing);
        }
        throw error;
      }
    }
  }

  private async claimIn(
    trx: TenantTransaction,
    tenant: RequestTenant,
    prepared: Prepared,
    state: GatewayState | undefined,
    placement: OrderPlacement,
  ): Promise<Claimed | undefined> {
    const now = this.clock.now();
    const checkout = await this.checkouts.checkout(trx, prepared.checkout.id, true);
    if (checkout === undefined) {
      throw new AppError("NOT_FOUND", { message: "No checkout with this id." });
    }
    const existing = await this.repository.bookingOfCheckout(trx, checkout.id, true);
    if (existing !== undefined) {
      throw existingBookingError(existing);
    }
    if (checkout.version !== prepared.checkout.version) {
      return undefined;
    }
    const status = effectiveStatus(checkout, now);
    if (status === "expired" || status === "abandoned") {
      throw new AppError("CHECKOUT_EXPIRED");
    }
    if (status === "completed") {
      throw new AppError("CHECKOUT_ALREADY_COMPLETED");
    }
    let payment = await this.payments.payment(trx, prepared.payment.id, true);
    if (state === undefined) {
      // The airline card: the payment step 0 checked, unchanged since (no provider state to apply).
      if (
        payment === undefined ||
        payment.version !== prepared.payment.version ||
        !AIRLINE_CARD_PAYABLE.has(payment.status)
      ) {
        return undefined;
      }
    } else if (payment === undefined || payment.providerPaymentId !== state.providerPaymentId) {
      return undefined;
    } else if (
      !["requires_payment_method", "requires_action", "processing", "authorized", "captured"].includes(
        payment.status,
      )
    ) {
      throw new AppError("PAYMENT_REQUIRED", { message: "The payment is not authorised." });
    } else if (payment.status !== state.status) {
      const { values } = stateValues(payment, state, now);
      await this.payments.updatePayment(trx, payment.id, payment.version, values);
      await this.paymentEvent(trx, payment, {
        type: `payment.${state.status}`,
        statusFrom: payment.status,
        statusTo: state.status,
        payload: { source: "checkout.complete" },
        now,
      });
      payment = await this.payments.payment(trx, payment.id, true);
      if (payment === undefined) {
        return undefined;
      }
    }
    const bookingId = this.ids.newId("bkg");
    const reference = newBookingReference();
    const { priced } = prepared;
    const parsed = confirmedOffersOf(priced).map((entry) => entry.parsed);
    const segments = parsed.flatMap((offer) => offer.itineraries.flatMap((itinerary) => itinerary.segments));
    const zones = await this.repository.airportTimeZones(
      trx,
      segments.flatMap((segment) => [segment.departure.iataCode, segment.arrival.iataCode]),
    );
    const firstSegment = segments[0];
    const lastSegment = segments.at(-1);
    if (firstSegment === undefined || lastSegment === undefined) {
      throw new Error("a priced offer without segments");
    }
    const [firstDeparture, lastArrival] = await this.repository.instants(trx, [
      { local: firstSegment.departure.at, zone: zones.get(firstSegment.departure.iataCode) ?? "UTC" },
      { local: lastSegment.arrival.at, zone: zones.get(lastSegment.arrival.iataCode) ?? "UTC" },
    ]);
    const departure = firstDeparture ?? now;
    const amounts = netAmountsOf(priced, prepared.minorUnits);
    const netServices = prepared.children.ancillaries
      .reduce((sum, row) => sum.plus(row.netAmount), new Money(0))
      .toFixed(prepared.minorUnits);
    const lead =
      prepared.travelers.find((view) => view.row.travelerType !== "HELD_INFANT") ?? prepared.travelers[0];
    const primary =
      prepared.children.contacts.find((contact) => contact.isPrimary) ?? prepared.children.contacts[0];
    const summary = priced.pricedOffer.offers[0]?.summary;
    const itineraries = priced.pricedOffer.offers.flatMap((offer) => offer.itineraries);
    // The booking is ordered from the source that priced its offer (OBE-125): the priced offer's supplier and, since
    // OBE-147, its supply id (none for a priced offer stored without one, which the batched job fills).
    const source = await this.repository.pricedOfferSource(trx, priced.row.id);
    if (source === undefined) {
      throw new Error("the priced offer of a checkout is missing");
    }
    await this.repository.insertBooking(trx, source, {
      id: bookingId,
      environment: tenant.environment,
      reference,
      channel: checkout.channel === "console" ? "console" : "storefront",
      customer_id: checkout.customerId,
      checkout_id: checkout.id,
      priced_offer_id: priced.row.id,
      created_by_staff_id: prepared.createdByStaffId,
      status: "pending",
      // Where the source places the order (OBE-128): the adapter's placement, `null` where the source has none.
      supplier_connection_id: placement.connectionId,
      queuing_office_id: placement.queuingOfficeId,
      owner_office_id: placement.ownerOfficeId,
      last_ticketing_date: priced.row.lastTicketingDate,
      // The airline card is always sent with issue=true (the card is used once, OADR-0004).
      issue_requested:
        isAirlineCard(prepared.payment) ||
        issueAtCreate(
          prepared.policy,
          requiresInstantTicketing(confirmedPayloadsOf(priced)),
          prepared.ticketing,
        ),
      ticketing_status: "pending",
      trip_type: tripTypeOf(itineraries.length, summary?.tripType),
      origin_iata: itineraries[0]?.originCode ?? firstSegment.departure.iataCode,
      destination_iata: itineraries[0]?.destinationCode ?? lastSegment.arrival.iataCode,
      first_departure_at: departure,
      last_arrival_at:
        lastArrival === undefined || lastArrival.getTime() < departure.getTime() ? departure : lastArrival,
      validating_carrier: parsed[0]?.validatingAirlineCodes[0] ?? null,
      travelers_count: Math.max(1, prepared.travelers.length),
      currency: checkout.currency,
      pricing_mode: prepared.pricingMode,
      // The Amadeus total with the booked services (a child priced offer's net is its flights'), as the column holds.
      net_amount: new Money(priced.row.netTotal).plus(netServices).toFixed(prepared.minorUnits),
      net_base_amount: amounts.base,
      net_fees_amount: amounts.fees,
      net_services_amount: netServices,
      // No markup and no OTA fee at the airline's price (`net`, the airline card).
      ...sellingPartsOf(prepared.pricingMode, priced.row),
      card_fee_amount: checkout.feesAmount,
      ancillaries_amount: checkout.ancillariesAmount,
      taxes_amount: amounts.taxes,
      total_amount: checkout.totalAmount,
      contact_email: primary?.email ?? "",
      lead_last_name: (lead?.row.lastName ?? "").toUpperCase(),
      metadata: JSON.stringify(isRecord(checkout.metadata) ? checkout.metadata : {}),
      create_order_started_at: now,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    // The payment's foreign key takes the new booking's FOR KEY SHARE after the payment's lock: a row this transaction
    // inserted, which no other transaction can see or lock before the commit, so it never waits. The claim's order is
    // the checkout, an existing booking, the payment (OADR-0003 point 11).
    await this.payments.updatePayment(trx, payment.id, payment.version, {
      booking_id: bookingId,
      updated_at: now,
    });
    await this.recorder.event(trx, bookingId, {
      type: "booking.create_order_started",
      actor: eventActorOf(tenant.actor),
      statusTo: "pending",
      summary: `Booking ${reference} claimed for checkout ${checkout.id}.`,
      data: { checkoutId: checkout.id, paymentId: payment.id },
      visibleToCustomer: false,
      requestId: this.requestId(tenant),
      now,
    });
    const booking = await this.repository.booking(trx, bookingId);
    const linked = await this.payments.payment(trx, payment.id);
    if (booking === undefined || linked === undefined) {
      throw new Error("a claimed booking is not readable in its own transaction");
    }
    return { booking, payment: linked };
  }

  // ---- Steps 2 to 5 ------------------------------------------------------------------------------------------------

  private async afterClaim(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    state: GatewayState | undefined,
    input: CompletionRequest,
  ): Promise<CheckoutCompletion> {
    const { booking } = claim;
    const warnings: Warning[] = [];
    let priced = prepared.priced;
    let total = prepared.checkout.totalAmount;
    let repriced: Repriced | undefined;
    try {
      repriced = await this.repriceIfNeeded(tenant, ctx, prepared, claim, input);
      if (repriced !== undefined) {
        priced = repriced.priced;
        total = repriced.total;
        warnings.push(...repriced.warnings);
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      await this.failBooking(tenant, prepared, claim, { code: "INTERNAL_ERROR", voided: false });
      throw error;
    }

    const confirmed = confirmedOffersOf(priced);
    // The airline card is used once: the order is issued at its creation (OADR-0004).
    const issue =
      input.airline !== undefined ||
      issueAtCreate(
        prepared.policy,
        requiresInstantTicketing(confirmed.map((entry) => entry.payload)),
        prepared.ticketing,
      );
    if (input.airline !== undefined) {
      // The limits once more, right before the card is sent (see the file header, step 2): a refusal sends nothing.
      try {
        await input.airline.beforeSend();
      } catch (error) {
        await this.failBooking(tenant, prepared, claim, {
          code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
          voided: false,
        });
        throw error;
      }
    }
    let decided: AppError | undefined;
    try {
      decided = await this.recordSending(prepared, claim, { repriced, issue, card: input.airline?.card });
    } catch (error) {
      // Nothing was sent: the booking fails and the authorisation is kept, as for a request that never left.
      if (error instanceof PriceReferenceNotConsumed) {
        // OBE-169: a price reference that is used, expired or without a validity is never sent (money rule 1).
        this.logger.error(
          { bookingId: booking.id, pricedOfferId: error.pricedOfferId ?? null },
          "bookings.price_reference_not_consumed",
        );
        const answer = priceReferenceRefused();
        await this.failBooking(tenant, prepared, claim, { code: answer.code, voided: false });
        throw answer;
      }
      await this.failBooking(tenant, prepared, claim, { code: "INTERNAL_ERROR", voided: false });
      throw error;
    }
    if (decided !== undefined) {
      throw decided;
    }
    const sent = { priced, repriced, issue, airline: input.airline };
    // Create order through the engine (OBE-128), routed by the booking's row to the source that priced its offer, with
    // the offices the claim stored; the airline card goes to the adapter's extension alone (see the file header).
    let created: CreateOrderCallResult;
    try {
      created = await this.engine.createOrder(
        { ...this.supplyContext(tenant), bookingId: booking.id },
        { supplier: booking.supplier, supplyId: booking.supplyId ?? null },
        this.createOrderQuery(prepared, booking, confirmed, issue),
        input.airline?.card,
      );
    } catch (error) {
      // Only what fails before the send still throws (OBE-218): this file's query, an unknown source, an adapter
      // without Create order, a card for an adapter without the extension. Not sent, as a request that never left
      // (OADR-0003 point 9). After the engine's pre-action point a throw or a stray answer is the engine's `unknown`.
      throw await this.afterCreateFailure(tenant, ctx, prepared, claim, "not_sent", error, sent);
    }
    if (created.outcome === "unknown" && created.unreadable === true) {
      // The order exists (a 2xx) but its answer cannot be recorded: it is found again like a lost answer (OBE-043).
      this.logger.error({ bookingId: booking.id }, "bookings.create_order_unreadable");
      throw await this.unknownOutcome(tenant, prepared, claim, "create_order_unreadable", {
        repriced,
        issue,
      });
    }
    if (created.outcome !== "created") {
      throw await this.afterCreateFailure(tenant, ctx, prepared, claim, created.outcome, created.error, sent);
    }
    // The neutral order, redacted by the adapter's step (OBE-127, OBE-128).
    const { order } = created;
    warnings.push(...supplierWarnings(order.warnings));
    // OBE-169: the order number on the booking's order row of a source paid from a supplier balance, at once (Check
    // payable and the record step come after it). An order that exists but whose number cannot be written is found
    // again like one that cannot be recorded (OBE-043): the booking stays pending with its hold.
    if (writesAhead(prepared)) {
      try {
        await this.tx.run((trx) =>
          this.supplierOrders.recordOrderRef(
            trx,
            booking.id,
            "flight",
            order.supplierOrderRef,
            this.clock.now(),
          ),
        );
      } catch (error) {
        // The error's name only, never its message (it may quote a value of the row).
        this.logger.error(
          { bookingId: booking.id, errorName: error instanceof Error ? error.name : typeof error },
          "bookings.order_ref_not_recorded",
        );
        throw await this.unknownOutcome(tenant, prepared, claim, "record_failed", { repriced, issue });
      }
    }

    // Check payable (OBE-142): only `payable` goes on to the record step and the capture (see the file header). OBE-170:
    // a source paid from a supplier balance is asked with the stored expected debit of the priced offer the order was
    // sent for and the time asked, and the three refusals release the order.
    const debit = writesAhead(prepared) ? await this.expectedDebitOf(priced.row.id) : undefined;
    const askedAt = this.clock.now();
    const query: CheckPayableQuery = writesAhead(prepared)
      ? { order, expectedDebit: debit, askedAt }
      : { order };
    const payable = await this.checkPayable(tenant, booking, query);
    if (payable.outcome !== "payable") {
      if (RELEASED_OUTCOMES.has(payable.outcome)) {
        throw await this.releaseOrder(tenant, ctx, prepared, claim, order, payable, {
          priced,
          repriced,
          issue,
        });
      }
      throw await this.notPayable(tenant, prepared, claim, payable.outcome, payable.error, {
        repriced,
        issue,
      });
    }
    // OBE-170: what the source priced, with the expected debit, goes on the booking's order row in the record step.
    const orderPricing =
      payable.orderPricing === undefined || debit === undefined
        ? undefined
        : {
            pricedAt: askedAt,
            amount: payable.orderPricing.amount,
            currency: payable.orderPricing.currency,
            holdEndsAt: payable.orderPricing.holdEndsAt,
            expectedDebit: debit.amount,
          };

    let velexisSource: boolean;
    let recorded: { readonly result: RecordedOrder; readonly airlineCaptured: boolean | undefined };
    try {
      // OBE-154: the booking's source, told by OBE-148's helper before the record step's transaction: the main locator
      // of its e-mail, event and staff alerts (record-locators.ts). Inside this `try`: the order exists, so a platform
      // that cannot be read leaves the booking to be found again like a lost answer, as a failed record step does.
      velexisSource = await this.velexisSource(booking);
      recorded = await this.tx.run(async (trx) => {
        const now = this.clock.now();
        // The lock order: the checkout, then the booking (OADR-0003 point 11), as the claim takes them.
        await this.checkouts.checkout(trx, prepared.checkout.id, true);
        const locked = await this.repository.booking(trx, booking.id, true);
        if (locked === undefined || locked.status !== "pending") {
          throw new Error("a claimed booking left `pending` during its own request");
        }
        if (repriced !== undefined) {
          await this.moveToPricedOffer(trx, prepared, booking.id, repriced, now);
        }
        const current = await this.repository.booking(trx, booking.id);
        if (current === undefined) {
          throw new Error("a claimed booking is not readable");
        }
        if (
          orderPricing !== undefined &&
          !(await this.supplierOrders.recordOrderPricing(trx, booking.id, "flight", orderPricing))
        ) {
          // OBE-170: a balance-paid source's order row holds what Check payable priced, or nothing is recorded.
          throw new Error("a claimed booking of a source paid from a supplier balance has no order row");
        }
        const result = await this.recorder.record(trx, {
          schema: tenant.schemaName,
          tenantKey: tenant.key,
          booking: current,
          order,
          travelers: prepared.travelers,
          contacts: prepared.children.contacts,
          remarks: prepared.children.remarks,
          settings: prepared.settings,
          policy: prepared.policy,
          issueRequested: issue,
          locale: prepared.locale,
          actor: tenant.actor,
          requestId: this.requestId(tenant),
          supplierRequestId: created.call.supplierRequestId,
          now,
          velexisSource,
        });
        await this.repository.updateCheckout(trx, prepared.checkout.id, {
          status: "completed",
          completed_at: now,
          updated_at: now,
        });
        if (input.airline === undefined) {
          // Step 4's capture runs after this commit: its safety net is added before it (FIX-W29-OTA).
          if (
            state !== undefined &&
            state.status !== "captured" &&
            mustCaptureOrder(prepared.policy, result)
          ) {
            await this.queueCaptureSafetyNet(tenant, booking.id, claim.payment.id);
          }
          return { result, airlineCaptured: undefined };
        }
        // Step 3 of the airline card: the airline charged the card for an order with every ticket (the payment
        // locked after the checkout and the booking, OADR-0003 point 11).
        const settled = await settleAirlineCardOrder(trx, this.settlementDeps(), {
          bookingId: booking.id,
          coverage: result.coverage,
          actor: eventActorOf(tenant.actor),
          source: "api",
          requestId: this.requestId(tenant),
          now: new Date(now.getTime() + 1),
        });
        if (settled?.captured !== true) {
          await this.staffAlert(trx, current, velexisSource, AIRLINE_CARD_NOT_TICKETED, {
            reason:
              `The airline created the order of booking ${current.reference} paid by airline card, but did not ` +
              "issue every ticket. The card cannot be used again: check the order in the office, then issue the " +
              "tickets with another form of payment or cancel the booking from the console.",
            locale: prepared.settings.defaultLocale,
          });
        }
        return { result, airlineCaptured: settled?.captured ?? false };
      });
    } catch (error) {
      // The order exists at Amadeus, but T2 rolled back (or never ran: the booking's source could not be read): the
      // booking is still `pending` with its claim, and the authorisation is untouched. It is answered and found again
      // like a lost answer (OBE-043), never booked twice.
      this.logger.error({ bookingId: booking.id, err: error }, "bookings.record_failed");
      throw await this.unknownOutcome(tenant, prepared, claim, "record_failed", { repriced, issue });
    }

    if (recorded.airlineCaptured !== undefined) {
      // Steps 4 and 5 of the airline card: the airline charged the card, and issued what it issued at the creation.
      if (!recorded.airlineCaptured) {
        warnings.push(
          ownWarning(
            TICKETING_MANUAL_REVIEW_WARNING,
            "Your booking is confirmed, but the airline has not issued every ticket yet. Our team checks it and " +
              "contacts you; do not pay again.",
          ),
        );
      }
    } else if (state !== undefined) {
      // Step 4: money.
      let captured = state.status === "captured";
      const mustCapture = mustCaptureOrder(prepared.policy, recorded.result);
      if (!captured && mustCapture) {
        captured = await this.capture(
          tenant,
          ctx,
          prepared,
          claim,
          total,
          recorded.result.status,
          warnings,
          velexisSource,
        );
      } else if (!captured) {
        await this.tx.run(async (trx) => {
          await this.staffAlert(trx, booking, velexisSource, "manual_review_policy", {
            reason:
              "The ticketing policy of the OTA is manual review: issue the tickets from the console, which captures the payment first.",
            locale: prepared.settings.defaultLocale,
          });
        });
      }

      // Step 5: issue.
      if (
        captured &&
        runsUnder(prepared) === "issue_after_payment" &&
        recorded.result.coverage === "none" &&
        !issue
      ) {
        await this.issue(tenant, booking, order, warnings, velexisSource, prepared.settings.defaultLocale);
      }
    }

    const completion = await this.answer(
      tenant,
      prepared,
      booking.id,
      await this.answeredWarnings(booking, warnings),
    );
    this.logger.info(
      {
        bookingId: booking.id,
        checkoutId: prepared.checkout.id,
        status: completion.booking.status,
        ticketingStatus: completion.booking.ticketing.status,
        policy: prepared.policy,
        method: prepared.payment.method,
        // Whether step 2 priced the offers again; never the re-priced offer itself (it holds Amadeus's answer).
        repriced: repriced !== undefined,
      },
      "bookings.completed",
    );
    return completion;
  }

  /**
   * Check payable through the engine (OBE-142), routed by the booking's row, with the created order (and, since OBE-170,
   * for a source paid from a supplier balance, the expected debit and the time asked). An error the engine throws (an
   * unknown source, an adapter without the call, an answer outside the five outcomes) is `unknown`: nothing proves the
   * order payable.
   */
  private async checkPayable(
    tenant: RequestTenant,
    booking: BookingRow,
    query: CheckPayableQuery,
  ): Promise<CheckPayableCallResult> {
    try {
      return await this.engine.checkPayable(
        { ...this.supplyContext(tenant), bookingId: booking.id },
        { supplier: booking.supplier, supplyId: booking.supplyId ?? null },
        query,
      );
    } catch (error) {
      if (error instanceof AppError) {
        return { outcome: "unknown", error, call: null };
      }
      // A defect, not a supplier's answer: logged with its stack, then read as `unknown`.
      this.logger.error({ bookingId: booking.id, err: error }, "bookings.check_payable_error");
      return { outcome: "unknown", error: new AppError("INTERNAL_ERROR", { cause: error }), call: null };
    }
  }

  /**
   * The stored expected debit of priced offer `pricedOfferId` and its currency (OBE-165), for Check payable (OBE-170),
   * read through the priced offers' repository in a tenant transaction; `undefined` for a priced offer that holds none,
   * or a read that failed (logged with the error's name only): Check payable then answers `unknown`.
   */
  private async expectedDebitOf(
    pricedOfferId: string,
  ): Promise<{ readonly amount: string; readonly currency: string } | undefined> {
    try {
      return await this.tx.run((trx) => this.pricedOfferRows.expectedDebitOf(trx, pricedOfferId));
    } catch (error) {
      this.logger.error(
        { pricedOfferId, errorName: error instanceof Error ? error.name : typeof error },
        "bookings.expected_debit_not_read",
      );
      return undefined;
    }
  }

  /**
   * The release of an order that Check payable refused (OBE-170; see the file header): Cancel or release through the
   * engine, routed by the booking's row, for the created order's number and the booking's offices. `cancelled` or
   * `order_not_found`: the hold voided (never an airline-card payment's), the booking failed with the check's code, and
   * the error of a rejected order as the answer. Any other outcome or a throw: the path of `unknown` (`notPayable`),
   * nothing voided.
   */
  private async releaseOrder(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    order: NeutralOrder,
    payable: Exclude<CheckPayableCallResult, { outcome: "payable" }>,
    sent: {
      readonly priced: CheckoutPricedOffer;
      readonly repriced: Repriced | undefined;
      readonly issue: boolean;
    },
  ): Promise<unknown> {
    const { booking } = claim;
    let released: CancelOrReleaseCallResult | undefined;
    try {
      released = await this.engine.cancelOrRelease(
        { ...this.supplyContext(tenant), bookingId: booking.id },
        { supplier: booking.supplier, supplyId: booking.supplyId ?? null },
        {
          supplierOrderRef: order.supplierOrderRef,
          ownerOfficeId: booking.ownerOfficeId,
          queuingOfficeId: booking.queuingOfficeId,
        },
      );
    } catch (error) {
      released = undefined;
      this.logger.error(
        {
          bookingId: booking.id,
          outcome: payable.outcome,
          release: "thrown",
          code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
        },
        "bookings.order_release_failed",
      );
    }
    if (released === undefined) {
      return await this.notPayable(tenant, prepared, claim, payable.outcome, payable.error, sent);
    }
    if (released.outcome !== "cancelled" && released.outcome !== "order_not_found") {
      this.logger.error(
        {
          bookingId: booking.id,
          outcome: payable.outcome,
          release: released.outcome,
          code: released.error.code,
        },
        "bookings.order_release_failed",
      );
      return await this.notPayable(tenant, prepared, claim, payable.outcome, payable.error, sent);
    }
    this.logger.info(
      { bookingId: booking.id, outcome: payable.outcome, release: released.outcome },
      "bookings.order_released",
    );
    // As `repriceIfNeeded` does: an airline-card payment has nothing to void.
    const voided = isAirlineCard(prepared.payment)
      ? false
      : await this.voidPayment(tenant, ctx, prepared, claim.payment);
    await this.failBooking(tenant, prepared, claim, { code: payable.error.code, voided });
    const { checkout, minorUnits } = prepared;
    return rejectionAnswer(payable.error, {
      oldPrice: this.money(checkout.totalAmount, checkout.currency, minorUnits),
      pricedOfferId: sent.priced.row.id,
    });
  }

  /**
   * The Create order query of a claimed booking (OBE-128): the priced offer's confirmed offers verbatim, in the order of
   * its snapshot, the travellers (their documents decrypted, in memory only), contacts and special requests, the
   * booking's reference, the tenant's booking queue, the offices the claim stored, and the issue flag.
   */
  private createOrderQuery(
    prepared: Prepared,
    booking: BookingRow,
    confirmed: ReadonlyArray<{ readonly payload: unknown; readonly parsed: ParsedOffer }>,
    issue: boolean,
  ): CreateOrderQuery {
    return {
      offers: confirmed.map(({ payload, parsed }) => ({
        supplierOfferRef: parsed.supplierOfferRef,
        payload,
      })),
      travelers: prepared.travelers.map(orderTravelerOf),
      contacts: prepared.children.contacts,
      remarks: prepared.children.remarks,
      reference: booking.reference,
      queue:
        prepared.settings.bookingQueueNumber === null
          ? null
          : {
              number: prepared.settings.bookingQueueNumber,
              category: prepared.settings.bookingQueueCategory,
            },
      queuingOfficeId: booking.queuingOfficeId,
      ownerOfficeId: booking.ownerOfficeId,
      issue,
    };
  }

  // ---- Step 2: re-price --------------------------------------------------------------------------------------------

  /**
   * The re-price of step 2, or `undefined` when the priced offer is still good (see the file header). The new prices
   * are compared in the checkout's pricing mode (pricing-mode.ts): a higher total, or an extra Amadeus no longer
   * confirms, voids the authorisation, fails the booking, moves the checkout and answers `409 PRICE_CHANGED`.
   */
  private async repriceIfNeeded(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    input: CompletionRequest,
  ): Promise<Repriced | undefined> {
    const now = this.clock.now();
    const { priced, checkout, minorUnits } = prepared;
    const discounts = prepared.travelers.some((view) => view.discounts.length > 0);
    const stale =
      priced.row.expiresAt.getTime() <= now.getTime() ||
      now.getTime() - priced.row.createdAt.getTime() > REPRICE_AFTER_MS;
    // OBE-169, money rule 1: a source whose placement asks for it is priced again before every order.
    const always = claim.placement?.pricesAgainBeforeOrder === true;
    if (!stale && !discounts && !always) {
      return undefined;
    }
    const travelers = discounts
      ? (pricingTravelersOf(prepared.travelers.map(orderTravelerOf)) as unknown as AmadeusTravelers)
      : undefined;
    const rows = prepared.children.ancillaries;
    const quote =
      rows.length === 0
        ? await this.repriceFlights(tenant, ctx, prepared, claim, input, travelers)
        : await this.repriceWithExtras(tenant, ctx, prepared, claim, input, travelers);
    const kept = rows.flatMap((row, index) => {
      const price = quote.extras[index];
      return price === undefined ? [] : [{ row, price }];
    });
    const dropped = rows.filter((_, index) => quote.extras[index] === undefined);
    const mode: PricingMode = isPricingMode(prepared.pricingMode) ? prepared.pricingMode : "markup_rules";
    const amounts = baseAmountsFor(
      mode,
      { sellingTotal: quote.priced.row.sellingTotal, netTotal: quote.priced.row.netTotal },
      kept.map((entry) => entry.price),
      minorUnits,
    );
    const newTotal = new Money(amounts.offer)
      .plus(amounts.ancillaries)
      .plus(checkout.feesAmount)
      .toFixed(minorUnits);
    const moved: Omit<Repriced, "warnings"> = {
      priced: quote.priced,
      offer: amounts.offer,
      ancillaries: amounts.ancillaries,
      netServices: kept
        .reduce((sum, entry) => sum.plus(entry.price.netAmount), new Money(0))
        .toFixed(minorUnits),
      total: newTotal,
      extras: {
        update: kept.map(({ row, price }) => ({
          id: row.id,
          priceAmount: price.priceAmount,
          netAmount: price.netAmount,
          details: JSON.stringify({
            ...(isRecord(row.details) ? row.details : {}),
            feeLines: price.feeLines,
          }),
        })),
        remove: dropped.map((row) => row.id),
      },
    };
    const expected = input.expectedTotal;
    const higher =
      new Money(newTotal).greaterThan(checkout.totalAmount) ||
      (expected !== undefined && new Money(newTotal).greaterThan(expected.amount));
    if (higher || dropped.length > 0) {
      // Never booked without an extra the customer chose and paid for: the price-changed path of the contract. An
      // airline-card payment has nothing to void: it follows the checkout to the new total (failBooking).
      const voided = isAirlineCard(prepared.payment)
        ? false
        : await this.voidPayment(tenant, ctx, prepared, claim.payment);
      await this.failBooking(tenant, prepared, claim, {
        code: "PRICE_CHANGED",
        voided,
        moveTo: { ...moved, warnings: [] },
      });
      throw new AppError("PRICE_CHANGED", {
        message:
          dropped.length > 0
            ? "An extra you chose is no longer available. Please review your booking."
            : "The airline changed the price. Please review the new total.",
        details: {
          oldPrice: expected ?? this.money(checkout.totalAmount, checkout.currency, minorUnits),
          newPrice: this.money(newTotal, checkout.currency, minorUnits),
          pricedOfferId: quote.priced.row.id,
          ...(dropped.length > 0 ? { reason: "extras_unavailable" } : {}),
        },
      });
    }
    const warnings = supplierWarnings(warningsOf(quote.warnings));
    if (new Money(newTotal).lessThan(checkout.totalAmount)) {
      warnings.push(
        ownWarning(
          "PRICE_DECREASED",
          `The airline lowered the price: ${this.money(newTotal, checkout.currency, minorUnits).amount} ${checkout.currency} is charged.`,
        ),
      );
    }
    return { ...moved, warnings };
  }

  /**
   * The flights alone priced again (PricedOffersService.repriceForCheckout: the search offers, a child priced offer
   * priced as flights.price prices one); every stored extra counts as not confirmed (`extras` all `undefined`).
   */
  private async repriceFlights(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    input: CompletionRequest,
    travelers: AmadeusTravelers | undefined,
  ): Promise<RepriceQuote> {
    try {
      const repriced = await this.pricedOffers.repriceForCheckout({
        pricedOfferId: prepared.priced.row.id,
        travelers: travelers as Parameters<PricedOffersService["repriceForCheckout"]>[0]["travelers"],
        bookingId: claim.booking.id,
        acceptLanguage: input.acceptLanguage,
      });
      return {
        priced: repriced.current,
        warnings: repriced.warnings,
        extras: prepared.children.ancillaries.map(() => undefined),
      };
    } catch (error) {
      throw await this.repriceFailed(tenant, ctx, prepared, claim, error);
    }
  }

  /**
   * The base priced offer's confirmed offers priced again with the checkout's extras through the engine's price with
   * selections (the same additional services as checkout.setAncillaries sent: `storedExtrasOf`, the source's request;
   * OBE-130), stored as a child of the base as
   * checkout.setAncillaries stores one (PricedOffersService.storeServicesPricing). Each extra gets its new net
   * (`extraNets`) and `ancillary_service` fee lines; one the answer does not carry is not confirmed (`undefined`). When
   * Amadeus refuses an extra (4926, 32171 on it), the flights are priced again alone and no extra is confirmed.
   */
  private async repriceWithExtras(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    input: CompletionRequest,
    travelers: AmadeusTravelers | undefined,
  ): Promise<RepriceQuote> {
    const { checkout } = prepared;
    const base = await this.tx.run((trx) =>
      this.pricedOffers.forCheckout(trx, checkout.basePricedOfferId, input.acceptLanguage),
    );
    if (base === undefined) {
      throw new Error("the base priced offer of a checkout is missing");
    }
    const stored = storedOffersOf(base.row);
    const extras = storedExtrasOf(prepared.children.ancillaries, stored);
    if (extras === undefined) {
      throw new Error("the extras of a checkout cannot be read back");
    }
    // The price with the extras through the engine, routed to the base priced offer's source (OBE-130); the call log
    // row names the booking, as before the engine.
    let answer: ExtrasPriceAnswer;
    try {
      answer = await this.engine.priceWithExtras(
        {
          tenantId: tenant.tenantId,
          environment: tenant.environment,
          operation: "checkout.complete",
          requestId: this.requestId(tenant),
          bookingId: claim.booking.id,
          // The engine gives the call no deadline of its own: the source's applies.
          signal: new AbortController().signal,
        },
        { supplier: base.row.supplier },
        extrasPriceQueryOf(base.row, stored, extras, travelers ?? []),
      );
    } catch (error) {
      throw await this.repriceFailed(tenant, ctx, prepared, claim, error);
    }
    if (answer.outcome !== "priced") {
      if (answer.error.code === "ANCILLARY_NOT_AVAILABLE") {
        // The stored offers lack an extra's traveller or segment, or the airline refused an extra: it cannot be
        // booked as chosen, so the flights are priced again alone.
        if (answer.error.details?.["reason"] !== "not_bookable_for_segment") {
          this.logger.warn({ bookingId: claim.booking.id, extras: extras.length }, "bookings.extras_refused");
        }
        return await this.repriceFlights(tenant, ctx, prepared, claim, input, travelers);
      }
      // The failure as a re-price of the flights answers it, in this operation's codes.
      throw await this.repriceFailed(tenant, ctx, prepared, claim, answer.pricingError);
    }
    const units = base.minorUnits;
    let child: ServicesPricing;
    let kept: ServiceExtra[];
    let nets: string[];
    // The answer re-prices the base priced offer's offers: its supplier's priced-offer reader reads it (OBE-119).
    const reader = pricedOfferReaderOf(base.row.supplier);
    try {
      const confirmed = reader.confirmedOffers(
        stored.map((offer) => ({
          id: offer.offerId,
          supplierOfferRef: offer.supplierOfferRef,
          currency: base.row.currency,
        })),
        reader.readPricingReply(answer.response),
      );
      if (confirmed === undefined) {
        throw new AppError("SUPPLIER_ERROR", { message: "The supplier's pricing answer could not be read." });
      }
      const missing = new Set(extrasMissingFrom(extras, confirmed, reader).map((extra) => extra.index));
      // `extraNets` places each net at its extra's index: the confirmed extras, numbered again.
      kept = extras
        .filter((extra) => !missing.has(extra.index))
        .map((extra, position) => ({ ...extra, index: position }));
      nets = extraNets(kept, confirmed, units, reader);
      const extrasToPrice = pricingExtrasOf(kept, nets);
      child = await this.tx.run((trx) =>
        this.pricedOffers.storeServicesPricing(trx, {
          base: base.row,
          request: answer.storedRequest,
          include: SERVICES_INCLUDE,
          reply: { body: answer.response },
          extras: extrasToPrice,
          acceptLanguage: input.acceptLanguage,
        }),
      );
    } catch (error) {
      throw await this.repriceFailed(tenant, ctx, prepared, claim, error);
    }
    const prices = new Map(
      kept.map((extra, position): [string, ExtraPrices] => {
        const net = new Money(nets[position] ?? 0);
        const feeLines = child.extraFeeLines.filter((line) => line.extraRef === extra.ref);
        return [
          extra.ref,
          {
            priceAmount: feeLines.reduce((sum, line) => sum.plus(line.amount), net).toFixed(units),
            netAmount: net.toFixed(units),
            feeLines,
          },
        ];
      }),
    );
    this.logger.info(
      {
        bookingId: claim.booking.id,
        pricedOfferId: child.priced.row.id,
        extras: extras.length,
        kept: kept.length,
      },
      "bookings.repriced_with_extras",
    );
    return {
      priced: child.priced,
      warnings: reader.readPricingReply(answer.response).warnings,
      extras: extras.map((extra) => prices.get(extra.ref)),
    };
  }

  /**
   * A re-pricing that failed: a fare that is gone voids the authorisation (`409 SOLD_OUT`); any other failure (a read
   * that did not answer, an answer that could not be read or priced) books nothing and keeps the authorisation for a
   * retry, answered in the operation's codes (`notSentAnswer`). The booking is `failed` either way.
   */
  private async repriceFailed(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    error: unknown,
  ): Promise<unknown> {
    if (error instanceof AppError && error.code === "SOLD_OUT") {
      // An airline-card payment has nothing to void: it fails with the code (the card was never sent).
      await this.failBooking(
        tenant,
        prepared,
        claim,
        isAirlineCard(prepared.payment)
          ? { code: "SOLD_OUT", voided: false, paymentFailed: true }
          : { code: "SOLD_OUT", voided: await this.voidPayment(tenant, ctx, prepared, claim.payment) },
      );
      return error;
    }
    await this.failBooking(tenant, prepared, claim, {
      code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
      voided: false,
    });
    return notSentAnswer(error);
  }

  /**
   * Step 2, before Flight Create Orders is sent (lead decision of 2026-10-21, third batch): under the booking's lock,
   * the booking must still be `pending` and undecided (the reconciliation may have adopted a claim whose request took
   * longer than its 2 minutes, OADR-0003 point 4: then nothing is sent), and it records what is about to be sent, so
   * that a process that dies after the send leaves a booking that holds the order's amounts: `issue_requested` the flag
   * sent and, after an accepted re-price, the priced offer sent with its amounts (`repricedBookingValues`). The
   * reconciliation of an adopted claim captures that total, never the first priced offer's. The checkout is moved
   * only once the order may exist (T2, or the unknown outcome): a request that is not sent leaves it on the total its
   * authorisation holds. Answers `undefined` to send, else the answer to give instead.
   *
   * Since OBE-169 (money rules 1 and 2 of plan §4.10), in the same transaction and under the same lock: for a source
   * paid from a supplier balance (`writesAhead`), the booking's order row (OBE-168, kind `flight`) and its write-ahead,
   * which only one caller sets (a booking whose write-ahead is set answers the pending booking's `504` and sends
   * nothing again: no second order, whatever the caller); then, for a source whose placement asks for it
   * (`pricesAgainBeforeOrder`), the re-priced offer's reference consumed once (OBE-162's step): a reference that is used,
   * expired or without a validity throws `PriceReferenceNotConsumed`, which rolls the transaction back, so nothing is
   * written or sent and the caller fails the booking with the authorisation kept.
   */
  private async recordSending(
    prepared: Prepared,
    claim: Claimed,
    sent: {
      readonly repriced: Repriced | undefined;
      readonly issue: boolean;
      /** The airline card about to be sent (OBE-051); `undefined` for a Stripe payment. */
      readonly card: SensitiveCard | undefined;
    },
  ): Promise<AppError | undefined> {
    return await this.tx.run(async (trx): Promise<AppError | undefined> => {
      const now = this.clock.now();
      const booking = await this.reconcile.lock(trx, claim.booking.id, { skipLocked: false });
      if (booking === undefined) {
        throw new Error("a claimed booking is not readable");
      }
      if (booking.status !== "pending" || booking.reconcileOutcome !== null) {
        // Decided by the reconciliation before the order left: it is never sent for this claim.
        this.logger.error(
          { bookingId: booking.id, status: booking.status, outcome: booking.reconcileOutcome },
          "bookings.decided_before_send",
        );
        return booking.status === "failed"
          ? reconciledFailure(booking.id, sent.card !== undefined)
          : booking.status === "pending"
            ? supplierTimeout(booking.id)
            : existingBookingError(booking);
      }
      // OBE-169, money rule 2: the order row and its write-ahead, committed before the request leaves (OBE-168's table).
      if (writesAhead(prepared)) {
        const order =
          (await this.supplierOrders.orderOfBooking(trx, booking.id, "flight")) ??
          (await this.supplierOrders.insertOrder(trx, {
            bookingId: booking.id,
            supplier: claim.booking.supplier,
            supplyId: claim.booking.supplyId ?? null,
            kind: "flight",
            now,
          }));
        if (!(await this.supplierOrders.setOrderWriteAhead(trx, order.id, now))) {
          // Its order request may have left already: never a second one.
          this.logger.error({ bookingId: booking.id }, "bookings.order_written_ahead");
          return supplierTimeout(booking.id);
        }
      }
      // OBE-169, money rule 1: the re-priced offer's reference, used once; nothing is sent without it.
      if (claim.placement?.pricesAgainBeforeOrder === true) {
        const pricedOfferId = sent.repriced?.priced.row.id;
        if (
          pricedOfferId === undefined ||
          !(await this.pricedOfferRows.consumePriceReference(trx, pricedOfferId, now))
        ) {
          throw new PriceReferenceNotConsumed(pricedOfferId);
        }
      }
      if (sent.repriced !== undefined || booking.issueRequested !== sent.issue) {
        await this.repository.updateBooking(trx, booking.id, {
          ...(sent.repriced === undefined ? {} : this.repricedBookingValues(prepared, sent.repriced)),
          issue_requested: sent.issue,
          updated_at: now,
        });
      }
      if (sent.card !== undefined) {
        // The lock order: the booking, then the payment (OADR-0003 point 11).
        await this.airlineCardSending(trx, claim, sent.card, sent.repriced?.total, now);
      }
      return undefined;
    });
  }

  /**
   * The airline-card payment of a claim about to be sent (OBE-051): `processing`, with the brand, BIN and last 4 of the
   * card sent (ADR-0011 (B): nothing more of the card is kept), no failure, and the amount the order holds after an
   * accepted re-price (a lower total: the airline charges the order's).
   */
  private async airlineCardSending(
    trx: TenantTransaction,
    claim: Claimed,
    card: SensitiveCard,
    repricedTotal: string | undefined,
    now: Date,
  ): Promise<void> {
    const payment = await this.payments.payment(trx, claim.payment.id, true);
    if (payment === undefined || !AIRLINE_CARD_PAYABLE.has(payment.status)) {
      throw new Error("the airline-card payment of a claim is not awaiting the card");
    }
    await this.payments.updatePayment(trx, payment.id, payment.version, {
      status: "processing",
      card_brand: card.brand(),
      card_bin: card.bin(),
      card_last4: card.last4(),
      failure_code: null,
      failure_message: null,
      ...(repricedTotal === undefined ? {} : { amount: repricedTotal }),
      updated_at: now,
    });
    await this.paymentEvent(trx, payment, {
      type: "payment.processing",
      statusFrom: payment.status,
      statusTo: "processing",
      payload: { bookingId: claim.booking.id, source: "checkout.completeWithAirlineCard" },
      now,
    });
  }

  /** The booking's columns of an accepted re-price: the priced offer sent and its amounts. */
  private repricedBookingValues(
    prepared: Prepared,
    repriced: Repriced,
  ): Omit<Updateable<TenantDatabase["bookings"]>, "version" | "id"> {
    const { priced } = repriced;
    const amounts = netAmountsOf(priced, prepared.minorUnits);
    return {
      priced_offer_id: priced.row.id,
      net_amount: new Money(priced.row.netTotal).plus(repriced.netServices).toFixed(prepared.minorUnits),
      net_base_amount: amounts.base,
      net_fees_amount: amounts.fees,
      net_services_amount: repriced.netServices,
      taxes_amount: amounts.taxes,
      ...sellingPartsOf(prepared.pricingMode, priced.row),
      ancillaries_amount: repriced.ancillaries,
      total_amount: repriced.total,
      last_ticketing_date: priced.row.lastTicketingDate,
    };
  }

  /**
   * The booking and the checkout follow an accepted re-price (in T2, or at an unknown outcome), the checkout's extras
   * with their new prices; the caller locked the checkout, then the booking.
   */
  private async moveToPricedOffer(
    trx: TenantTransaction,
    prepared: Prepared,
    bookingId: string,
    repriced: Repriced,
    now: Date,
  ): Promise<void> {
    await this.repository.updateBooking(trx, bookingId, {
      ...this.repricedBookingValues(prepared, repriced),
      updated_at: now,
    });
    await this.moveCheckout(trx, prepared, repriced, now);
  }

  /** The checkout on a re-priced offer: its extras' new prices (the others removed) and its amounts. */
  private async moveCheckout(
    trx: TenantTransaction,
    prepared: Prepared,
    repriced: Omit<Repriced, "warnings">,
    now: Date,
    status?: string,
  ): Promise<void> {
    const checkoutId = prepared.checkout.id;
    for (const extra of repriced.extras.update) {
      await this.checkouts.updateAncillary(trx, checkoutId, extra.id, {
        price_amount: extra.priceAmount,
        net_amount: extra.netAmount,
        details: extra.details,
        updated_at: now,
      });
    }
    await this.checkouts.deleteAncillaries(trx, checkoutId, repriced.extras.remove);
    await this.repository.updateCheckout(trx, checkoutId, {
      ...(status === undefined ? {} : { status }),
      priced_offer_id: repriced.priced.row.id,
      offer_amount: repriced.offer,
      ancillaries_amount: repriced.ancillaries,
      total_amount: repriced.total,
      updated_at: now,
    });
  }

  // ---- Step 2: failures --------------------------------------------------------------------------------------------

  /**
   * The answer after Create order failed (see the file header): `kind` is the outcome the source's adapter gave
   * (OBE-128; until then this file classified the client's error with `createFailureKind`), `not_sent` for an error the
   * engine threw.
   */
  private async afterCreateFailure(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    kind: Exclude<CreateOrderCallResult["outcome"], "created">,
    error: unknown,
    sent: {
      readonly priced: CheckoutPricedOffer;
      readonly repriced: Repriced | undefined;
      readonly issue: boolean;
      readonly airline?: AirlineCardSend | undefined;
    },
  ): Promise<unknown> {
    const { priced, airline } = sent;
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    this.logger.warn(
      { bookingId: claim.booking.id, code, outcome: kind },
      kind === "unknown" ? "bookings.create_order_timeout" : "bookings.create_order_failed",
    );
    if (kind === "unknown") {
      return await this.unknownOutcome(tenant, prepared, claim, code, sent, error);
    }
    if (kind === "not_sent") {
      await this.failBooking(tenant, prepared, claim, { code, voided: false });
      return notSentAnswer(error);
    }
    const { checkout, minorUnits } = prepared;
    const priceDetails = {
      oldPrice: this.money(checkout.totalAmount, checkout.currency, minorUnits),
      pricedOfferId: priced.row.id,
    };
    if (airline !== undefined) {
      // The airline refused the order or the card: nothing to void, the payment fails with the code (OADR-0004). A
      // declined card is counted first: failing the booking frees the checkout for the next completion, which must see
      // this attempt (`beforeSend`). The booking fails whatever the count gave.
      let answer: unknown;
      try {
        answer =
          code === "PAYMENT_DECLINED"
            ? await airline.declined(
                {
                  id: claim.booking.id,
                  reference: claim.booking.reference,
                  checkoutId: checkout.id,
                  locale: prepared.settings.defaultLocale,
                },
                airlineCardDeclined(error as AppError),
              )
            : rejectionAnswer(error as AppError, priceDetails);
      } finally {
        await this.failBooking(tenant, prepared, claim, { code, voided: false, paymentFailed: true });
      }
      return answer;
    }
    const voided = await this.voidPayment(tenant, ctx, prepared, claim.payment);
    await this.failBooking(tenant, prepared, claim, { code, voided });
    return rejectionAnswer(error as AppError, priceDetails);
  }

  /**
   * The unknown outcome of step 2 (see the file header): the booking stays `pending` with its claim and the
   * authorisation, `reconcile_until = create_order_started_at + RECONCILE_WINDOW_MS` and the event
   * `booking.supplier_timeout` (`reason`: the error code, or what could not be recorded); the booking holds what the
   * order sent holds (an accepted re-price moves it and the checkout to the new priced offer, `issue_requested` is the
   * flag sent), and the first `booking.reconcile` is queued after the commit, 30 seconds later (the scan of
   * reconcile.processor.ts queues it all the same when Redis does not answer); answers `504 SUPPLIER_TIMEOUT`. Nothing
   * is voided. A T that fails here is logged and the `504` stays the answer, as the booking is pending either way. A
   * source outside RECONCILE_SUPPLIERS gets no window and no job but the staff's review at once (OBE-218,
   * `notSearchableReview`).
   */
  private async unknownOutcome(
    tenant: RequestTenant,
    prepared: Prepared,
    claim: Claimed,
    reason: string,
    sent: { readonly repriced: Repriced | undefined; readonly issue: boolean },
    cause?: unknown,
  ): Promise<AppError> {
    // A source the reconciliation does not look for goes to the staff's review at once (OBE-218): the alert's locator
    // is read outside the transaction, as the record step reads it.
    let velexisSource = true;
    if (!RECONCILE_SUPPLIERS.includes(claim.booking.supplier)) {
      try {
        velexisSource = await this.velexisSource(claim.booking);
      } catch (error) {
        // The alert's locator stays the neutral one of a Velexis source (record-locators.ts); the booking has none yet.
        // The error's name only, never its message (OBE-218: no thrown message reaches a log line).
        this.logger.warn(
          { bookingId: claim.booking.id, errorName: error instanceof Error ? error.name : typeof error },
          "bookings.source_not_read",
        );
      }
    }
    let pending: BookingRow | undefined;
    try {
      pending = await this.tx.run(async (trx): Promise<BookingRow | undefined> => {
        const now = this.clock.now();
        // The lock order: the checkout (which an accepted re-price moves), then the booking (OADR-0003 point 11).
        await this.checkouts.checkout(trx, prepared.checkout.id, true);
        const booking = await this.repository.booking(trx, claim.booking.id, true);
        if (booking === undefined || booking.status !== "pending") {
          return undefined;
        }
        if (sent.repriced !== undefined) {
          await this.moveToPricedOffer(trx, prepared, booking.id, sent.repriced, now);
        }
        const started = booking.createOrderStartedAt ?? now;
        // Only a source the reconciliation looks for gets its window and job (OBE-128): the CHECK
        // `bookings_supplier_fence_ck` refuses `reconcile_until` on any other source's booking, which stays pending and
        // goes to the staff's review at once (OBE-218): both `manual_review` columns, no `ticketing_next_attempt_at`.
        const until = RECONCILE_SUPPLIERS.includes(booking.supplier)
          ? new Date(started.getTime() + RECONCILE_WINDOW_MS)
          : null;
        await this.repository.updateBooking(trx, booking.id, {
          ...(until === null
            ? { reconcile_outcome: "manual_review", ticketing_status: "manual_review" }
            : { reconcile_until: until }),
          issue_requested: sent.issue,
          updated_at: now,
        });
        await this.recorder.event(trx, booking.id, {
          type: "booking.supplier_timeout",
          actor: eventActorOf(tenant.actor),
          statusFrom: "pending",
          statusTo: "pending",
          summary:
            until === null
              ? `The supplier did not confirm booking ${booking.reference}; its source is not looked for automatically.`
              : `The supplier did not confirm booking ${booking.reference}; the order is looked for until ${until.toISOString()}.`,
          data: { checkoutId: prepared.checkout.id, reason, reconcileUntil: until?.toISOString() ?? null },
          visibleToCustomer: false,
          requestId: this.requestId(tenant),
          now,
        });
        if (until !== null) {
          const job = reconcileJob(tenant.tenantId, booking.id, "first");
          afterCommit(trx, () => this.enqueue(tenant, this.bookingsQueue, job.name, job.data, job.opts));
        } else {
          await this.notSearchableReview(trx, tenant, prepared, booking, reason, velexisSource, now);
        }
        return booking;
      });
    } catch (error) {
      this.logger.error({ bookingId: claim.booking.id, err: error }, "bookings.reconcile_not_scheduled");
    }
    // The guest follows the pending booking with its token (bookings.getTicketingStatus) until it is decided.
    return supplierTimeout(claim.booking.id, cause, await this.guestTokenOf(pending));
  }

  /**
   * The staff's review of an unknown outcome of a source the reconciliation does not look for (OBE-218; the owner's pick
   * 2B; the file header), in `unknownOutcome`'s transaction after its `booking.supplier_timeout` event: the staff-only
   * event RECONCILE_MANUAL_REVIEW_EVENT (`pending` to `pending`, with the reason) and one neutral staff alert
   * (`staff.manual_review`, the text `notSearchableReason`, which names no supplier) in the storefront's default
   * locale. Staff settle the booking with the console's close-review (console/review-closure.service.ts).
   */
  private async notSearchableReview(
    trx: TenantTransaction,
    tenant: RequestTenant,
    prepared: Prepared,
    booking: BookingRow,
    reason: string,
    velexisSource: boolean,
    now: Date,
  ): Promise<void> {
    await this.recorder.event(trx, booking.id, {
      type: RECONCILE_MANUAL_REVIEW_EVENT,
      actor: eventActorOf(tenant.actor),
      statusFrom: "pending",
      statusTo: "pending",
      summary:
        `The order of booking ${booking.reference} was not confirmed, and its supply source cannot look for it ` +
        "automatically; the payment authorisation is kept for the staff to decide.",
      data: { reconcileOutcome: "manual_review", reason },
      visibleToCustomer: false,
      requestId: this.requestId(tenant),
      now,
    });
    await this.staffAlert(trx, booking, velexisSource, NOT_SEARCHABLE_REVIEW, {
      reason: notSearchableReason(booking.reference),
      locale: prepared.settings.defaultLocale,
    });
  }

  /**
   * A created order that Check payable did not answer `payable` (OBE-142; the file header): nothing recorded, captured
   * or voided. The booking stays `pending` with its claim and the card hold, holds what the order sent holds (an accepted
   * re-price moves it and the checkout to the new priced offer, `issue_requested` is the flag sent), gets no
   * `reconcile_until` and no `booking.reconcile`, the staff-only event NOT_PAYABLE_EVENT and a staff alert (NOT_PAYABLE)
   * in neutral words; the error log line names the outcome. Answers the `504 SUPPLIER_TIMEOUT` of a pending booking.
   * A transaction that fails here is logged and the `504` stays the answer, as the booking is pending either way.
   */
  private async notPayable(
    tenant: RequestTenant,
    prepared: Prepared,
    claim: Claimed,
    outcome: Exclude<CheckPayableCallResult["outcome"], "payable">,
    cause: AppError,
    sent: { readonly repriced: Repriced | undefined; readonly issue: boolean },
  ): Promise<AppError> {
    this.logger.error(
      { bookingId: claim.booking.id, outcome, code: cause.code },
      "bookings.order_not_payable",
    );
    let velexisSource = true;
    try {
      velexisSource = await this.velexisSource(claim.booking);
    } catch (error) {
      // The alert's locator stays the neutral one of a Velexis source (record-locators.ts); the booking has none yet.
      // The error's name only, never its message (OBE-170, as OBE-218's line in `unknownOutcome`).
      const errorName = error instanceof Error ? error.name : typeof error;
      this.logger.warn({ bookingId: claim.booking.id, errorName }, "bookings.source_not_read");
    }
    let pending: BookingRow | undefined;
    try {
      pending = await this.tx.run(async (trx): Promise<BookingRow | undefined> => {
        const now = this.clock.now();
        // The lock order: the checkout (which an accepted re-price moves), then the booking (OADR-0003 point 11).
        await this.checkouts.checkout(trx, prepared.checkout.id, true);
        const booking = await this.repository.booking(trx, claim.booking.id, true);
        if (booking === undefined || booking.status !== "pending") {
          return undefined;
        }
        if (sent.repriced !== undefined) {
          await this.moveToPricedOffer(trx, prepared, booking.id, sent.repriced, now);
        }
        await this.repository.updateBooking(trx, booking.id, {
          issue_requested: sent.issue,
          updated_at: now,
        });
        await this.recorder.event(trx, booking.id, {
          type: NOT_PAYABLE_EVENT,
          actor: eventActorOf(tenant.actor),
          statusFrom: "pending",
          statusTo: "pending",
          summary:
            `The order of booking ${booking.reference} was created, but it could not be confirmed as payable; ` +
            "nothing was captured, and the staff were told.",
          data: { checkoutId: prepared.checkout.id },
          visibleToCustomer: false,
          requestId: this.requestId(tenant),
          now,
        });
        await this.staffAlert(trx, booking, velexisSource, NOT_PAYABLE, {
          reason:
            "The order for this booking was created, but it could not be confirmed as payable. The payment was not " +
            "captured and the card authorisation is kept. Check the order with the supplier, then confirm or cancel " +
            "the booking.",
          locale: prepared.settings.defaultLocale,
        });
        return booking;
      });
    } catch (error) {
      this.logger.error(
        { bookingId: claim.booking.id, err: error },
        "bookings.order_not_payable_not_recorded",
      );
    }
    // The guest follows the pending booking with its token (bookings.getTicketingStatus), as after a lost answer.
    return supplierTimeout(claim.booking.id, cause, await this.guestTokenOf(pending));
  }

  /**
   * Voids the authorisation at Stripe (`pi:cancel:<pay_id>`); answers the provider's state, or `null` when the call
   * failed: then `payment.void` is queued for the payments queue (OBE-040) and the row stays as it is.
   */
  private async voidPayment(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    payment: PaymentRow,
  ): Promise<GatewayState | null> {
    try {
      return await this.gateway.void(ctx, this.gatewayPaymentOf(payment, prepared.minorUnits));
    } catch (error) {
      this.logger.warn(
        { paymentId: payment.id, code: error instanceof AppError ? error.code : undefined },
        "bookings.void_failed",
      );
      await this.enqueue(
        tenant,
        this.paymentsQueue,
        PAYMENT_JOBS.void,
        { tenantId: tenant.tenantId, id: payment.id },
        { jobId: `payment-void-${payment.id}` },
      );
      return null;
    }
  }

  /**
   * The booking is `failed` (`checkout_id` cleared so the checkout can be completed again), with its event; a voided
   * payment is `canceled` and its checkout `open` again (moved to a re-priced offer when given); a payment that was
   * not voided keeps the checkout `payment_pending`. An airline-card payment (OBE-051) is never voided: it fails with
   * the code when the airline refused the order or the card (`paymentFailed`), else it awaits the card again
   * (`requires_payment_method`, for the checkout's total); a re-price moves the checkout (still `payment_pending`) and
   * the payment to the new total.
   */
  private async failBooking(
    tenant: RequestTenant,
    prepared: Prepared,
    claim: Claimed,
    failure: {
      readonly code: string;
      /** The provider's state after a void, `null` when the void call failed, `false` when nothing was voided. */
      readonly voided: GatewayState | null | false;
      readonly moveTo?: Repriced;
      /** The airline card: the airline refused the order or the card, so the payment fails with `code`. */
      readonly paymentFailed?: boolean;
    },
  ): Promise<void> {
    const airline = isAirlineCard(prepared.payment);
    await this.tx.run(async (trx) => {
      const now = this.clock.now();
      // The lock order: the checkout (reopened below after a void, or moved), the booking, then the payment (OADR-0003
      // point 11).
      if (failure.voided !== false || (airline && failure.moveTo !== undefined)) {
        await this.checkouts.checkout(trx, prepared.checkout.id, true);
      }
      const booking = await this.repository.booking(trx, claim.booking.id, true);
      if (booking === undefined || booking.status !== "pending") {
        return;
      }
      await this.repository.updateBooking(trx, booking.id, {
        status: "failed",
        ticketing_status: "not_applicable",
        checkout_id: null,
        failure_code: failure.code,
        failure_message: `checkout.complete: ${failure.code}`,
        updated_at: now,
      });
      await this.recorder.event(trx, booking.id, {
        type: "booking.failed",
        actor: eventActorOf(tenant.actor),
        statusFrom: "pending",
        statusTo: "failed",
        summary: `Booking ${booking.reference} not created: ${failure.code}.`,
        data: {
          checkoutId: prepared.checkout.id,
          code: failure.code,
          paymentVoided: failure.voided !== false && failure.voided !== null,
        },
        visibleToCustomer: false,
        requestId: this.requestId(tenant),
        now,
      });
      if (airline) {
        await this.airlineCardFailed(trx, prepared, claim, failure, booking.id, now);
        return;
      }
      if (failure.voided === false) {
        return;
      }
      if (failure.voided !== null) {
        const payment = await this.payments.payment(trx, claim.payment.id, true);
        if (payment !== undefined && failure.voided.status === "canceled" && payment.status !== "canceled") {
          const { values } = stateValues(payment, failure.voided, now);
          await this.payments.updatePayment(trx, payment.id, payment.version, values);
          await this.paymentEvent(trx, payment, {
            type: "payment.voided",
            statusFrom: payment.status,
            statusTo: "canceled",
            payload: { reason: failure.code, bookingId: booking.id },
            now,
          });
        }
      }
      if (failure.moveTo === undefined) {
        await this.repository.updateCheckout(trx, prepared.checkout.id, { status: "open", updated_at: now });
      } else {
        await this.moveCheckout(trx, prepared, failure.moveTo, now, "open");
      }
    });
  }

  /**
   * The airline-card payment of a failed booking (`failBooking`, OBE-051), locked after the checkout and the booking:
   * `failed` with the public code (`airline.declined` for a declined card, `payment.failed` otherwise) when the airline
   * refused; otherwise awaiting the card again for the checkout's total, which a re-price moves with the checkout.
   */
  private async airlineCardFailed(
    trx: TenantTransaction,
    prepared: Prepared,
    claim: Claimed,
    failure: { readonly code: string; readonly moveTo?: Repriced; readonly paymentFailed?: boolean },
    bookingId: string,
    now: Date,
  ): Promise<void> {
    const payment = await this.payments.payment(trx, claim.payment.id, true);
    if (payment !== undefined && failure.paymentFailed === true) {
      await this.payments.updatePayment(trx, payment.id, payment.version, {
        status: "failed",
        failure_code: failure.code,
        failure_message: null,
        updated_at: now,
      });
      await this.paymentEvent(trx, payment, {
        type: failure.code === "PAYMENT_DECLINED" ? "airline.declined" : "payment.failed",
        statusFrom: payment.status,
        statusTo: "failed",
        amount: payment.amount,
        payload: { bookingId, code: failure.code },
        now,
      });
    } else if (payment !== undefined) {
      const amount = failure.moveTo?.total ?? prepared.checkout.totalAmount;
      const changed =
        payment.status !== "requires_payment_method" || !new Money(payment.amount).equals(amount);
      if (changed) {
        await this.payments.updatePayment(trx, payment.id, payment.version, {
          status: "requires_payment_method",
          amount,
          updated_at: now,
        });
        await this.paymentEvent(trx, payment, {
          type: failure.moveTo === undefined ? "payment.requires_payment_method" : "payment.amount_updated",
          statusFrom: payment.status,
          statusTo: "requires_payment_method",
          amount,
          payload: { bookingId, code: failure.code },
          now,
        });
      }
    }
    if (failure.moveTo !== undefined) {
      await this.moveCheckout(trx, prepared, failure.moveTo, now);
    }
  }

  // ---- Step 4: money -----------------------------------------------------------------------------------------------

  /**
   * The safety net of step 4's capture (lead decision (4) of 2026-10-24, FIX-W29-OTA; see the file header): the delayed
   * `payment.capture_retry` of the payment (`capture-retry-<pay_id>`, the id of the retry a failed capture queues),
   * added in the record step's transaction before its commit, on its own (payments.processor.ts `safetyNetJob`). Never
   * throws: a net Redis does not take is logged, and the capture after the commit still runs.
   */
  private async queueCaptureSafetyNet(
    tenant: RequestTenant,
    bookingId: string,
    paymentId: string,
  ): Promise<void> {
    const net = safetyNetJob("capture", tenant.tenantId, paymentId, CAPTURE_RETRY_DELAY_MS);
    const outcome = await addSafetyNet(this.paymentsQueue, net);
    if (outcome !== "added") {
      this.logger.warn(
        { bookingId, jobId: net.opts.jobId, outcome },
        "bookings.capture_safety_net_not_queued",
      );
    }
  }

  /** Captures `amount`; answers whether it was captured (a failure is recorded, see the file header). */
  private async capture(
    tenant: RequestTenant,
    ctx: GatewayContext,
    prepared: Prepared,
    claim: Claimed,
    amount: string,
    bookingStatus: string,
    warnings: Warning[],
    velexisSource: boolean,
  ): Promise<boolean> {
    const { minorUnits } = prepared;
    const captureAmount = new Money(amount).toFixed(minorUnits);
    let state: GatewayState;
    try {
      state = await this.gateway.capture(
        ctx,
        this.gatewayPaymentOf(claim.payment, minorUnits),
        captureAmount,
      );
    } catch (error) {
      this.logger.warn(
        {
          bookingId: claim.booking.id,
          paymentId: claim.payment.id,
          code: error instanceof AppError ? error.code : undefined,
        },
        "bookings.capture_failed",
      );
      await this.tx.run(async (trx) => {
        const now = this.clock.now();
        const booking = await this.repository.booking(trx, claim.booking.id, true);
        if (booking === undefined) {
          return;
        }
        await this.repository.updateBooking(trx, booking.id, {
          // A ticketed booking keeps `issued` (bookings_ticketing_ck); the others wait for staff.
          ...(bookingStatus === "ticketed"
            ? {}
            : { ticketing_status: "manual_review", ticketing_next_attempt_at: null }),
          ticketing_error_code: "PAYMENT_CAPTURE_FAILED",
          ticketing_error: "The Stripe capture failed after the order was created",
          updated_at: now,
        });
        const payment = await this.payments.payment(trx, claim.payment.id, true);
        if (payment !== undefined) {
          await this.paymentEvent(trx, payment, {
            type: "payment.capture_failed",
            payload: { bookingId: booking.id, amount: captureAmount },
            now,
          });
        }
        await this.recorder.event(trx, booking.id, {
          type: "payment.capture_failed",
          actor: eventActorOf(tenant.actor),
          summary: "The payment could not be captured; staff will review the booking.",
          data: { paymentId: claim.payment.id },
          visibleToCustomer: false,
          requestId: this.requestId(tenant),
          now,
        });
        await this.staffAlert(trx, booking, velexisSource, "capture_failed", {
          reason:
            "The payment could not be captured after the order was created. The capture is retried once in 10 minutes; check the payment before issuing.",
          locale: prepared.settings.defaultLocale,
        });
        afterCommit(trx, () =>
          this.enqueue(
            tenant,
            this.paymentsQueue,
            PAYMENT_JOBS.captureRetry,
            { tenantId: tenant.tenantId, id: claim.payment.id },
            { jobId: `capture-retry-${claim.payment.id}`, delay: CAPTURE_RETRY_DELAY_MS },
          ),
        );
      });
      warnings.push(
        ownWarning(
          "CAPTURE_FAILED",
          "Your booking is confirmed; the payment is being finalised and the tickets are issued once it is.",
        ),
      );
      return false;
    }
    await this.tx.run(async (trx) => {
      const now = this.clock.now();
      // The lock order of a transaction that changes a booking and its payment: the booking first, then the payment
      // (OADR-0003 point 11), as the failed capture above, failBooking and the reconciliation take them.
      await this.repository.booking(trx, claim.booking.id, true);
      const payment = await this.payments.payment(trx, claim.payment.id, true);
      if (payment !== undefined && payment.status !== "captured") {
        const { values } = stateValues(payment, state, now);
        await this.payments.updatePayment(trx, payment.id, payment.version, values);
        await this.paymentEvent(trx, payment, {
          type: "payment.captured",
          statusFrom: payment.status,
          statusTo: state.status,
          amount: captureAmount,
          payload: { bookingId: claim.booking.id },
          now,
        });
      }
      await this.repository.updateBooking(trx, claim.booking.id, {
        amount_paid: new Money(state.amountReceived).toFixed(minorUnits),
        updated_at: now,
      });
      await this.recorder.event(trx, claim.booking.id, {
        type: "payment.captured",
        actor: eventActorOf(tenant.actor),
        summary: "Payment received.",
        data: { paymentId: claim.payment.id, amount: captureAmount },
        visibleToCustomer: true,
        requestId: this.requestId(tenant),
        now,
      });
    });
    return true;
  }

  // ---- Step 5: issue -----------------------------------------------------------------------------------------------

  private async issue(
    tenant: RequestTenant,
    claimed: BookingRow,
    order: NeutralOrder,
    warnings: Warning[],
    velexisSource: boolean,
    locale: string,
  ): Promise<void> {
    const started = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const booking = await this.repository.booking(trx, claimed.id, true);
      if (booking === undefined || booking.status !== "confirmed" || booking.ticketingStatus !== "pending") {
        return undefined;
      }
      // A request the source accepted is not sent again (OBE-132, step 4; ticketing.service.ts
      // `recordTicketingAccepted`): its booking stays `pending` until its tickets come.
      if (await ticketingAcceptedOf(trx, booking.id)) {
        return undefined;
      }
      // A cancellation holds the booking (FIX-W32-OTA, lead decision (1a) of 2026-10-28; the file header, step 5): its
      // facts read after the lock, so a cancellation's claim (T1) that committed first is seen here, and a T1 that
      // comes later skips the booking this transaction holds and finds the issuance's claim. The issuance is left to
      // the ticketing job, made due now as the payments queue's safety net makes it: the job skips the booking while
      // the hold lasts and issues it once nothing holds it (a cancellation handed to the staff, or not applied).
      const hold = cancellationHoldOf(await cancellationHoldFactsOf(trx, booking.id), now);
      if (hold !== undefined) {
        await this.payments.requestIssuanceAfterPayment(trx, booking.id, now);
        this.logger.info({ bookingId: booking.id, hold }, "bookings.issue_held_by_cancellation");
        return undefined;
      }
      await this.repository.updateBooking(trx, booking.id, {
        ticketing_status: "in_progress",
        ticketing_requested_at: now,
        ticketing_attempts: booking.ticketingAttempts + 1,
        ticketing_last_attempt_at: now,
        ticketing_next_attempt_at: null,
        updated_at: now,
      });
      return booking;
    });
    if (started === undefined) {
      return;
    }
    const row = { supplier: started.supplier, supplyId: started.supplyId ?? null };
    let answer: RequestTicketingCallResult | undefined;
    let failureCode = "TICKETING_FAILED";
    // Whether a failure is sent again: a source the ticketing job serves, paid by the agency (the file header). A
    // booking of any other supplier never is, even when the engine cannot route it.
    let resent = TICKETING_SUPPLIERS.includes(started.supplier);
    try {
      resent &&= this.engine.capabilitiesOf(row).ticketing.payment !== "supplier_balance";
      answer = await this.engine.requestTicketing(
        { ...this.supplyContext(tenant), bookingId: started.id },
        row,
        {
          supplierOrderRef: order.supplierOrderRef,
          supplierOfferRefs: order.offers.map((offer) => offer.supplierOfferRef),
          ownerOfficeId: started.ownerOfficeId,
          queuingOfficeId: started.queuingOfficeId,
        },
      );
      warnings.push(
        ...supplierWarnings(answer.outcome === "issued" ? answer.order.warnings : (answer.warnings ?? [])),
      );
      if (answer.outcome !== "issued" && answer.outcome !== "accepted") {
        failureCode =
          answer.outcome === "unknown" && answer.unreadable === true ? "TICKETING_FAILED" : answer.error.code;
        this.logger.warn(
          { bookingId: started.id, code: failureCode, outcome: answer.outcome },
          "bookings.issue_failed",
        );
      }
    } catch (error) {
      failureCode = error instanceof AppError ? error.code : "INTERNAL_ERROR";
      this.logger.warn({ bookingId: started.id, code: failureCode }, "bookings.issue_failed");
    }
    const supplierRequestId = answer?.call?.supplierRequestId ?? null;
    const issued = answer?.outcome === "issued" ? answer.order : undefined;
    const coverage = issued === undefined ? "none" : ticketCoverage(issued.travelerIds, issued.tickets);
    await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const booking = await this.repository.booking(trx, started.id, true);
      if (booking === undefined) {
        return;
      }
      if (answer?.outcome === "accepted") {
        await recordTicketingAccepted(trx, { bookings: this.repository, recorder: this.recorder }, booking, {
          actor: eventActorOf(tenant.actor),
          attempt: booking.ticketingAttempts,
          supplierRequestId,
          requestId: this.requestId(tenant),
          now,
        });
        return;
      }
      if (issued === undefined || coverage === "none") {
        if (!resent) {
          // A source the ticketing job does not serve, or paid from a supplier balance: never sent again, so no next
          // attempt (which the CHECK `bookings_supplier_fence_ck` refuses on a booking of a supplier but Amadeus) and
          // a staff alert (OBE-132, step 5).
          await this.repository.updateBooking(trx, booking.id, {
            ticketing_status: "failed",
            ticketing_next_attempt_at: null,
            ticketing_error_code: failureCode,
            ticketing_error: `The ticketing request failed: ${failureCode}`,
            updated_at: now,
          });
          await this.recorder.event(trx, booking.id, {
            type: "booking.ticketing_failed",
            actor: eventActorOf(tenant.actor),
            summary:
              "The ticketing request failed; it is not sent again automatically, and the staff were told.",
            data: { attempt: booking.ticketingAttempts, code: failureCode, retried: false },
            visibleToCustomer: false,
            supplierRequestId,
            requestId: this.requestId(tenant),
            now,
          });
          await this.staffAlert(trx, booking, velexisSource, TICKETING_NOT_RESENT, {
            reason:
              "The ticketing request for this booking failed and is not sent again automatically. " +
              "Check the order with the supplier before you issue it or refund the customer.",
            locale,
          });
          return;
        }
        await this.repository.updateBooking(trx, booking.id, {
          ticketing_status: "failed",
          ticketing_next_attempt_at: new Date(now.getTime() + FIRST_TICKETING_RETRY_MS),
          ticketing_error_code: failureCode,
          ticketing_error: `Flight Order Issue failed: ${failureCode}`,
          updated_at: now,
        });
        await this.recorder.event(trx, booking.id, {
          type: "booking.ticketing_failed",
          actor: eventActorOf(tenant.actor),
          summary: "The airline did not issue the tickets yet; the issuance is retried.",
          data: { attempt: booking.ticketingAttempts, code: failureCode },
          visibleToCustomer: false,
          supplierRequestId,
          requestId: this.requestId(tenant),
          now,
        });
        return;
      }
      const travelerIds = await this.repository.travelerIds(trx, booking.id);
      await this.repository.insertTickets(
        trx,
        this.recorder.ticketRows(
          booking.id,
          // The neutral tickets, whose details the adapter redacted (booking-sync.service.ts `ticketsOf`).
          {
            tickets: issued.tickets.map((ticket) => ({ ...ticket, raw: ticket.details })),
            offers: issued.offers,
          },
          travelerIds,
          now,
        ),
      );
      const state = ticketingStateOf(coverage, { issueRequested: true, policy: "issue_after_payment" });
      await this.repository.updateBooking(trx, booking.id, {
        status: state.status,
        ticketing_status: state.ticketingStatus,
        issued_at: now,
        ticketing_error_code: null,
        ticketing_error: null,
        // The answer's order, redacted by the adapter (`neutralOrderOf`), as stored before the engine.
        order_snapshot: JSON.stringify(issued.snapshot),
        last_synced_at: now,
        updated_at: now,
      });
      await this.recorder.event(trx, booking.id, {
        type: "booking.ticketed",
        actor: eventActorOf(tenant.actor),
        statusFrom: booking.status,
        statusTo: state.status,
        summary: "E-tickets issued.",
        data: { tickets: issued.tickets.map((ticket) => ticket.documentNumber) },
        visibleToCustomer: true,
        supplierRequestId,
        requestId: this.requestId(tenant),
        now,
        velexisSource,
      });
    });
  }

  // ---- The answer --------------------------------------------------------------------------------------------------

  /** The `201` of step 5: the booking read again, with the guest token of a guest booking (see the file header). */
  private async answer(
    tenant: RequestTenant,
    prepared: Prepared,
    bookingId: string,
    warnings: readonly Warning[],
  ): Promise<CheckoutCompletion> {
    const { draft, booking } = await this.tx.run(async (trx) => {
      const row = await this.repository.booking(trx, bookingId);
      if (row === undefined) {
        throw new Error("a recorded booking is not readable");
      }
      return {
        draft: await this.completionIn(trx, tenant, row, {
          checkoutId: prepared.checkout.id,
          policy: prepared.policy,
          minorUnits: prepared.minorUnits,
          warnings,
        }),
        booking: row,
      };
    });
    // OBE-154: the booking's record locators by its source, told after the transaction (record-locators.ts).
    const completion = await finishDraft(this.platform, tenant, draft);
    return { ...completion, ...(await this.guestTokenOf(booking)) };
  }

  /**
   * The guest token of a booking without a customer (`booking_created`), written in a short transaction of its own and
   * handed out once it committed (a cookie or a body token never names a token that does not exist); none for a
   * customer's booking. Best effort: the booking exists and is answered even when the token cannot be written or
   * handed out (logged; the guest can still look the booking up).
   */
  private async guestTokenOf(booking: BookingRow | undefined): Promise<DeliveredBookingToken> {
    if (booking === undefined || booking.customerId !== null) {
      return NO_BOOKING_TOKEN;
    }
    try {
      const issued: IssuedBookingToken = await this.tx.run((trx) =>
        this.guestAccess.issue(trx, {
          bookingId: booking.id,
          environment: booking.environment,
          issuedVia: "booking_created",
          expiresAt: completionTokenExpiry(this.clock.now(), booking.lastArrivalAt),
        }),
      );
      return this.guestAccess.deliver(issued);
    } catch (error) {
      this.logger.error({ bookingId: booking.id, err: error }, "bookings.guest_token_not_issued");
      return NO_BOOKING_TOKEN;
    }
  }

  /**
   * The CheckoutCompletion of a booking, read in `trx` (step 5's answer, and the replay of a decided booking), without
   * a guest token (the callers add theirs). A draft (OBE-154): its record locators follow the booking's source, which
   * OBE-148's helper tells after the transaction (`finishDraft`; record-locators.ts).
   */
  private async completionIn(
    trx: TenantTransaction,
    tenant: RequestTenant,
    booking: BookingRow,
    answer: {
      readonly checkoutId: string;
      readonly policy: TicketingPolicy;
      readonly minorUnits: number;
      readonly warnings: readonly Warning[];
    },
  ): Promise<SupplyDraft<CheckoutCompletion>> {
    const now = this.clock.now();
    const children = await this.repository.children(trx, booking.id);
    const travelers: BookingViewInput["travelers"][number][] = [];
    for (const row of children.travelers) {
      const opened = await this.bookingDocuments.open(tenant.schemaName, row);
      travelers.push({ row, documents: opened.documents, discounts: opened.discounts });
    }
    const payments: BookingViewInput["payments"][number][] = [];
    for (const id of await this.repository.paymentIdsOf(trx, booking.id)) {
      const row = await this.payments.payment(trx, id);
      if (row !== undefined) {
        payments.push(
          toPayment(row, { minorUnits: answer.minorUnits, clientSecret: null, publishableKey: null }),
        );
      }
    }
    return {
      rows: [booking],
      finish: (supply) => ({
        checkoutId: answer.checkoutId,
        booking: toBooking({
          booking,
          children,
          travelers,
          payments,
          policy: answer.policy,
          minorUnits: answer.minorUnits,
          now,
          velexisSource: supply.isVelexis(booking),
        }),
        ...NO_BOOKING_TOKEN,
        warnings: [...answer.warnings],
      }),
    };
  }

  /** Whether the booking's source is one Velexis supplies (OBE-148's helper), asked outside any transaction. */
  private async velexisSource(booking: BookingRow): Promise<boolean> {
    return await velexisSourceOf(this.platform, this.tenants.require().tenantId, booking);
  }

  /**
   * The warnings a completion answers (OBE-150): without the supplier's (`SUPPLIER_WARNINGS`) when the booking's source
   * is one Velexis supplies, as OBE-148's helper tells it, outside any transaction; no look-up when the supplier gave
   * none.
   */
  private async answeredWarnings(booking: BookingRow, warnings: readonly Warning[]): Promise<Warning[]> {
    if (!warnings.some((warning) => SUPPLIER_WARNINGS.has(warning))) {
      return [...warnings];
    }
    const supply = await velexisSupplyOf(this.platform, this.tenants.require(), [booking]);
    return supply.isVelexis(booking)
      ? warnings.filter((warning) => !SUPPLIER_WARNINGS.has(warning))
      : [...warnings];
  }

  // ---- Same-key retries (OBE-043) ----------------------------------------------------------------------------------

  /**
   * The answer to a same-key retry of a checkout.complete or checkout.completeWithAirlineCard whose stored answer is a
   * `504` linked to its booking (the idempotency `resolveReplay` hook; see the file header): the same `504`
   * (`replayed: true`) while the booking is `pending` (an airline-card booking in the staff's review included), the
   * final `502 SUPPLIER_ERROR` once it failed, else the final `201` built from the booking. `undefined` (the stored
   * answer) for any other record, or a booking this request cannot read.
   */
  async replay(record: IdempotencyRecord): Promise<IdempotencyResponse | undefined> {
    if (record.resource?.type !== "booking" || record.response.status !== 504) {
      return undefined;
    }
    const bookingId = record.resource.id;
    const tenant = this.tenants.require();
    const outcome = await this.tx.run(
      async (trx): Promise<IdempotencyResponse | SupplyDraft<IdempotencyResponse> | undefined> => {
        const booking = await this.repository.booking(trx, bookingId);
        if (booking === undefined || booking.environment !== tenant.environment) {
          return undefined;
        }
        if (!this.serves(booking)) {
          // OBE-129: a supplier no adapter serves is never read as another one: the stored `504`, the defect logged.
          this.logger.error({ bookingId }, "bookings.replay_source_unknown");
          return replayedTimeout(record.response);
        }
        if (booking.status === "pending") {
          return replayedTimeout(record.response);
        }
        if (booking.status === "failed") {
          const airline = record.operationId === "completeCheckoutWithAirlineCard";
          const { status, body } = toErrorEnvelope(
            reconciledFailure(booking.id, airline),
            this.requestId(tenant),
            {
              exposeSupplier: this.requestContext.isConsoleScope(),
            },
          );
          return { status, headers: { "cache-control": "no-store" }, setCookie: [], body };
        }
        if (booking.checkoutId === null) {
          return undefined;
        }
        const settings = await this.repository.settings(trx);
        const draft = await this.completionIn(trx, tenant, booking, {
          checkoutId: booking.checkoutId,
          policy: POLICIES.find((entry) => entry === settings?.ticketingPolicy) ?? "issue_after_payment",
          minorUnits: (await this.payments.currencyMinorUnits(trx, booking.currency)) ?? 2,
          warnings: [],
        });
        this.logger.info({ bookingId, status: booking.status }, "bookings.completion_replayed");
        // The guest token of the first answer, as it gave it: in its details (a key caller) or its cookie (the edge).
        return {
          rows: draft.rows,
          finish: (supply) => ({
            status: 201,
            headers: { location: `/v1/bookings/${booking.id}`, "cache-control": "no-store" },
            setCookie: [...record.response.setCookie],
            body: { ...draft.finish(supply), ...storedBookingTokenOf(record.response) },
          }),
        };
      },
    );
    // OBE-154: a built answer's record locators follow the booking's source, told after the transaction.
    return outcome !== undefined && "finish" in outcome
      ? await finishDraft(this.platform, tenant, outcome)
      : outcome;
  }

  /**
   * Whether an adapter serves the booking's source (OBE-129): its declaration read through the engine, routed by the
   * row's `supplier`, without a call; false for `UnknownSourceError`, any other error thrown.
   */
  private serves(booking: Pick<BookingRow, "supplier" | "supplyId">): boolean {
    try {
      this.engine.capabilitiesOf({ supplier: booking.supplier, supplyId: booking.supplyId ?? null });
      return true;
    } catch (error) {
      if (error instanceof UnknownSourceError) {
        return false;
      }
      throw error;
    }
  }

  // ---- Shared ------------------------------------------------------------------------------------------------------

  /** As checkout.get's access (checkout.service.ts): console scope, a guest checkout's id, its customer, a secret key. */
  private mayAccess(row: CheckoutRow): boolean {
    if (this.requestContext.isConsoleScope()) {
      return true;
    }
    if (row.customerId === null && row.isGuest) {
      return true;
    }
    const customer = this.customers.get();
    if (customer !== undefined) {
      return row.customerId !== null && row.customerId === customer.customerId;
    }
    const caller = this.callers.get();
    return caller?.type === "key" && caller.kind === "secret";
  }

  /**
   * A staff alert (`staff.manual_review`) to `ops_alert_email`, else the owners, else OPS_ALERT_EMAIL, which the API
   * reads too since FIX-W28-NOTIFY (notifications/staff-recipients.ts); skipped (and logged) only without any. Its
   * console link is `https://admin.<STOREFRONT_BASE_DOMAIN>/bookings/<bkg_…>`: the API has no PUBLIC_OTA_ADMIN_URL.
   */
  private async staffAlert(
    trx: TenantTransaction,
    booking: BookingRow,
    velexisSource: boolean,
    kind: string,
    alert: { readonly reason: string; readonly locale: string },
  ): Promise<void> {
    // OBE-154: the helper's main locator (record-locators.ts), "" without one.
    const recordLocator = await mainLocatorIn(trx, booking, velexisSource);
    try {
      await this.staffRecipients.enqueue(trx, {
        templateKey: "staff.manual_review",
        locale: alert.locale,
        bookingId: booking.id,
        dedupeKey: `staff.manual_review:${booking.id}:${kind}`,
        data: {
          booking: {
            reference: booking.reference,
            recordLocator: recordLocator ?? "",
            consoleUrl: `https://admin.${this.baseDomain}/bookings/${booking.id}`,
          },
          review: { reason: alert.reason },
        },
      });
    } catch (error) {
      if (!(error instanceof InvalidNotificationError)) {
        throw error;
      }
      this.logger.warn({ bookingId: booking.id, kind }, "bookings.staff_alert_invalid");
    }
  }

  /**
   * Adds a job to `ota-payments` or `ota-bookings`; never throws (a failure or a Redis that does not answer is logged:
   * the jobs' own scans find the work).
   */
  private async enqueue(
    tenant: RequestTenant,
    queue: Queue,
    name: string,
    data: PaymentJobData | { readonly tenantId: string; readonly bookingId: string },
    opts: JobsOptions,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const added = queue.add(name, data, opts).then(
      () => true,
      (error: unknown) => {
        this.logger.warn({ tenantId: tenant.tenantId, job: name, err: error }, "bookings.enqueue_failed");
        return false;
      },
    );
    const timedOut = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), ENQUEUE_TIMEOUT_MS);
    });
    try {
      if ((await Promise.race([added, timedOut])) === "timeout") {
        this.logger.warn({ tenantId: tenant.tenantId, job: name }, "bookings.enqueue_timeout");
      }
    } finally {
      clearTimeout(timer);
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
      readonly payload?: Record<string, unknown>;
      readonly now: Date;
    },
  ): Promise<void> {
    await this.payments.insertEvent(trx, {
      id: this.ids.newId("pev"),
      payment_id: row.id,
      type: event.type,
      source: "api",
      status_from: event.statusFrom ?? null,
      status_to: event.statusTo ?? null,
      amount: event.amount ?? null,
      currency: event.amount === undefined ? null : row.currency,
      payload: JSON.stringify(event.payload ?? {}),
      created_at: event.now,
      updated_at: event.now,
    });
  }

  /** What `settleAirlineCardOrder` (reconcile.service.ts) writes with. */
  private settlementDeps(): AirlineCardSettlementDeps {
    return { bookings: this.repository, payments: this.payments, recorder: this.recorder, ids: this.ids };
  }

  /**
   * The engine's call context of the completion (OBE-128): the request's ids, the staff member of a console call, and no
   * deadline of the engine's own (the source's applies).
   */
  private supplyContext(tenant: RequestTenant): SupplyCallContext {
    return {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: "checkout.complete",
      requestId: this.requestId(tenant),
      ...(tenant.actor.type === "staff" && tenant.actor.id !== null ? { staffId: tenant.actor.id } : {}),
      signal: new AbortController().signal,
    };
  }

  private gatewayContext(tenant: RequestTenant): GatewayContext {
    return { tenantId: tenant.tenantId, environment: tenant.environment, requestId: this.requestId(tenant) };
  }

  private requestId(tenant: RequestTenant): string {
    return this.tenants.requestId() ?? tenant.requestId;
  }

  private gatewayPaymentOf(row: PaymentRow, minorUnits: number): GatewayPayment {
    return {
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
  }

  private money(amount: string, currency: string, minorUnits: number): MoneyAmount {
    return { amount: new Money(amount).toFixed(minorUnits), currency };
  }
}

/**
 * The idempotency hooks of checkout.complete (OBE-043; idempotency.service.ts): a stored `504 SUPPLIER_TIMEOUT` is
 * linked to its pending booking and kept, and its same-key replays are answered from the booking
 * (`BookingOrchestrator.replay`; see the file header).
 */
@Injectable()
@IdempotencyHooksFor(["completeCheckout"])
export class CompleteCheckoutIdempotencyHooks implements IdempotencyHooks {
  constructor(private readonly orchestrator: BookingOrchestrator) {}

  resourceOf(response: IdempotencyResponse): IdempotencyResource | undefined {
    return pendingBookingOf(response);
  }

  resolveReplay(record: IdempotencyRecord): Promise<IdempotencyResponse | undefined> {
    return this.orchestrator.replay(record);
  }
}

// ---- Helpers -------------------------------------------------------------------------------------------------------

/**
 * The priced offer's confirmed offers, verbatim and parsed, in the order of its snapshot. The readers of the priced
 * offer's supplier read them: its priced-offer reader the stored answer, its offer reader each offer (OBE-118); a
 * supplier without a reader is an internal error. Each snapshot entry takes the answered offer whose reading has its
 * supplier offer reference (OBE-119), the first one if two have; an entry without one is left out.
 */
export function confirmedOffersOf(
  priced: CheckoutPricedOffer,
): Array<{ readonly payload: unknown; readonly parsed: ParsedOffer }> {
  const reader = offerReaderOf(priced.row.supplier);
  const snapshot = snapshotOf(priced.row.response);
  const answered = pricedOfferReaderOf(priced.row.supplier)
    .readPricingReply(priced.row.response)
    .flightOffers.flatMap((payload) => {
      const parsed = reader.readOffer(payload);
      return parsed === undefined ? [] : [{ payload, parsed }];
    });
  return snapshot.offers.flatMap(
    (entry) => answered.find((offer) => offer.parsed.supplierOfferRef === entry.supplierOfferRef) ?? [],
  );
}

/** The confirmed Amadeus offers of a priced offer, verbatim. */
export function confirmedPayloadsOf(priced: CheckoutPricedOffer): unknown[] {
  return confirmedOffersOf(priced).map((entry) => entry.payload);
}

/**
 * Σ of the confirmed offers' Amadeus base fares, fees and taxes (`total − base − fees`), in minor units. 2026-12-19
 * (OBE-192): the base is the cost price's, the supplier's base fares plus the priced offer's adjustment of Velexis's
 * price rules (`priced_offers.price_adjustment`, none before tenant migration 0017), so the booking's net amounts add up
 * to its `net_amount` and no answer shows the supplier's own base.
 */
export function netAmountsOf(
  priced: CheckoutPricedOffer,
  minorUnits: number,
): { readonly base: string; readonly fees: string; readonly taxes: string } {
  let base = new Money(priced.row.priceAdjustment ?? 0);
  let fees = new Money(0);
  let taxes = new Money(0);
  for (const { parsed } of confirmedOffersOf(priced)) {
    const offerFees = parsed.price.fees.reduce((sum, fee) => sum.plus(fee.amount), new Money(0));
    base = base.plus(parsed.price.base);
    fees = fees.plus(offerFees);
    taxes = taxes.plus(new Money(parsed.price.total).minus(parsed.price.base).minus(offerFees));
  }
  return { base: base.toFixed(minorUnits), fees: fees.toFixed(minorUnits), taxes: taxes.toFixed(minorUnits) };
}

/** `bookings.trip_type`: the priced offer's, else from the number of bounds. */
function tripTypeOf(bounds: number, summary: string | undefined): string {
  if (summary === "one_way" || summary === "round_trip" || summary === "multi_city") {
    return bounds > 1 && summary === "one_way" ? "multi_city" : summary;
  }
  return bounds <= 1 ? "one_way" : "multi_city";
}

/** A checkout traveller as the order request builder reads it. */
export function orderTravelerOf(view: CheckoutTravelerView): OrderTraveler {
  const { row } = view;
  return {
    travelerId: row.amadeusTravelerId,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    secondLastName: row.secondLastName,
    dateOfBirth: row.dateOfBirth,
    gender: row.gender,
    contact: row.contact,
    documents: view.documents,
    discounts: view.discounts,
    loyaltyPrograms: row.loyaltyPrograms,
    emergencyContact: row.emergencyContact,
  };
}
