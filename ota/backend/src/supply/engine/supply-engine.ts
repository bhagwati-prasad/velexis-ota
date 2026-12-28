// The ingestion engine's core (OBE-114; multi-supplier plan §4.1 and §4.3, plan key E2-07; ADR-0030 items 13 and 20;
// OADR-0019 items 3, 4, 8, 11, 12 and 14): one pipeline for every action of the plan's table. Business code calls an
// action and gets an outcome of its set with neutral data, never a supplier's name, payload or error code.
//
//   1. Routing (routing.ts): Search goes to every source of the registry; any other action to the source its caller
//      read from the row, and a row without a known source is refused first (`unknown-source-refused`).
//   2. Pre-action hooks, before any adapter call.
//   3. The adapter step: Search's `prepare` and `send` for each kept source at once, Price's `send`, or the step of a
//      booking action, which the adapter interface has no member for yet (`steps`; phase E moves each into the
//      interface).
//   4. Post-action hooks, once per supplier result.
//   5. For Search, post-merge hooks, once on the merged list: every source's kept offers, the sources in the
//      registry's order. The merge itself (shares, limit, duplicates) is OBE-116's and OBE-117's, at this point.
//      2026-11-30 (OBE-116): the merge (merge.ts: one currency, the shares and the limit) runs at this point before
//      the post-merge hooks, which get the merged list. 2026-11-30 (OBE-117): the merge also removes like-for-like
//      duplicates across sources, after the currency and before the shares, with the settings' defaults.
//
// The action table (actions.ts) says what each hook point may do; hooks.ts types the inputs and results, and checks.ts
// checks each result against its row. With no handler bound at a point the engine builds no hook input and changes
// nothing, so the adapter's answer is passed on as it came; this task binds none (supply-engine.module.ts).
//
// A failing hook (it throws, or answers outside its row, a result that throws while the engine reads it included)
// fails Search, Price and Create order closed: the action answers the outcome of the table's "Closed as" with
// `503 SERVICE_UNAVAILABLE`, and no source's offers are served. On the six other actions the action goes on, and
// nothing a hook returns is applied. Each failure writes one error
// log event `supply.hook_failed` (the lead's ruling S12): the hook, the action, the source and the handler's name,
// with ids and no payload, request, rule, error message or personal data. It reaches Velexis staff through the log
// review (the alert inventory of X-072), never through `StaffAlerts`, which reach OTA staff and would reveal Velexis's
// rules: the engine imports no business module (supply-engine.module.test.ts).
//
// Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
// it: the class `SupplyEngine` with the methods `search`, `price` and `run` and their answers (`SearchAnswer` with the
// request problem of a source's `prepare` before any send, `SearchSourceAnswer` with `dropped`, the skip reason
// `pre_action`, `MergedOffer`, `BookingAnswer`, `BookingStep`, an adapter's `steps`), `503 SERVICE_UNAVAILABLE` as
// the error of a hook that fails an action closed, the event written also where the action fails closed, its fields
// (`hook`, `action`, `source`, `supplyId`, `handler`, `failure`, `closed`, `tenantId`, `environment`, `operation`),
// and an adapter without the call of an action, or a step answering an outcome outside the action's set, as a plain
// `Error`. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
//
// Search through the engine (OBE-115; plan §4.1, plan key E2-08), flights.search being its first user:
//   - The plan (`prepareSearch`): the request prepared for each source of the registry, before anything else, so the
//     caller answers a request problem first, keys its single flight and stores the request it sends. `prepare` is pure,
//     so it runs for the sources that are not on too: their adapters are never called, and the request a search answers
//     a problem for does not depend on whether the tenant's connection is on (as before the engine). `search` takes the
//     plan and calls no `prepare` again; without one it prepares as before.
//   - The deadline: each source's search runs with its own deadline, the one its adapter's search call declares
//     (`deadlineMs`; for Amadeus the client's timeout of today), else DEFAULT_SEARCH_DEADLINE_MS. At the deadline the
//     engine aborts the call's signal and the source answers `timed_out` with `504 SUPPLIER_TIMEOUT`, whatever the
//     adapter answers after it. Each called source's answer carries how long the engine waited for it (`elapsedMs`).
//   - The failure rule (`searchFailureOf`): a search fails only when no called source answers (`ok` or `empty`); it then
//     answers the error of the first source in the registry's order that failed or timed out, or `424
//     SUPPLIER_NOT_CONFIGURED` when no source was called at all (none is on, or every one was skipped).
//   - What an answer carries beside the interface's members (`SearchSupplement`, an offer's `position`) is passed on
//     with the source's answer, through the post-action hooks too.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// `prepareSearch`, `SearchPlan` and the plan's preparation of the sources that are not on; `deadlineMs`,
// DEFAULT_SEARCH_DEADLINE_MS (30 s) and the engine's own `timed_out` at the deadline; `elapsedMs`; `searchFailureOf`
// with the error of the first failing source and `424 SUPPLIER_NOT_CONFIGURED` when no source was called;
// `SearchSupplement`, `OneWayCombinationRefs` and `RankedOffer`. 2026-11-30: accepted with the owner's go for wave 76
// ("start the next development wave").
//
// Price through the engine (OBE-120; plan §4.1, plan key E2-13): flights.price, the re-price of checkout.complete and
// the later loads of a priced offer (priced-offers.service.ts) call `price` with the source they read from the offer or
// priced offer rows, so a row without a known source is refused before any hook or call (`unknown-source-refused`). The
// caller refuses offers of more than one source before it calls the engine: Price has one source.
//   - What a Price answer carries beside the interface's members (`PriceSupplement`: the request as the source sent it,
//     which the priced offer stores) is passed on, through the post-action hooks too.
//   - The context may name the booking a re-price belongs to (`PriceCallContext`), which the adapter writes into the
//     call log row as before the engine; the engine reads no more of it than of the rest of the context.
//   - The engine gives Price no deadline of its own: the adapter's (for Amadeus the client's timeout) applies.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// `PriceSupplement` and its member `storedRequest`, `PriceAnswer`, `PriceCallContext` with `bookingId`, and no deadline
// of the engine's own for Price. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development
// wave").
//
// Read order through the engine (OBE-134; plan §4.1, the row "Read order", plan key E3-11): Read order joined the
// adapter interface (`readOrder`), and `readOrder` here runs it for the booking sync and the refreshes
// (bookings/booking-sync.service.ts) with the source its caller read from the booking row, so a row without a known
// source is refused before any hook or call (`unknown-source-refused`). Its hooks observe at both points, as `run`'s
// do: they get the query and, after the call, the outcome, read-only; nothing they return is applied, and a failing
// hook writes `supply.hook_failed` while the read goes on. The engine gives the read no deadline of its own: the
// adapter's (for Amadeus the client's timeout) applies, and the caller's signal is never aborted. `run("readOrder")`
// still runs the step of an adapter that gives one (`steps`; the fake's), for OBE-114's tests. Proposed (lead), made
// after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the method
// `readOrder`, the hooks' input of the query as the booking action's `request`, and no deadline of the engine's own.
// 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
//
// The merge of a search (OBE-116; plan §4.1, plan key E2-09; merge.ts says how it works):
//   - The one-currency rule before any call: a source whose adapter declares currencies (`searchLimits.currencies`,
//     read through the registry's adapter look-up) without the search's currency is not prepared and not called; the
//     plan holds it as `skipped` with the reason `currency` (the interface's skip reason), and the search answers it
//     so, with no call record. A source that declares `any` (Amadeus, the fake) is prepared as before.
//   - The merge at post-merge: the sources that answered, each with its kept offers, are merged under the limit that
//     the caller gives `search` (SearchesService: what the search asks for, bounded as the adapter's request is) with
//     the settings' defaults (equal shares). The post-merge hooks get the merged list, and the answer carries what the
//     merge kept and dropped of each source that answered (`merge`). The sources' own answers keep what they answered,
//     so a source's offers received are still counted from its answer. Without a limit the merge keeps every offer in
//     the search's currency.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the skip for the currency in the plan, before `prepare` (so a source that is not called answers no request problem
// either); `search`'s fourth parameter `limit`; the answer's member `merge`; the merge before the post-merge hooks.
// 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
//
// Upsell through the engine (OBE-121; plan §4.1 and §4.2, plan key E2-14; the lead's ruling S14, its upsell sentence):
// Upsell is no row of the action table (actions.ts) and adds no outcome: it answers the outcome set of the row "Price,
// extras" and runs that row's hook points. flights.upsell (shopping/upsell.service.ts) asks the capability of the base
// offer's source first (`capabilitiesOf`, routed by the base offer's row, so a row without a known source is refused
// before anything else: `unknown-source-refused`) and calls the engine only for a source that declares `upsell`.
//   - `prepareUpsell` runs the pure `prepare` of the row's adapter: the request to send, which the caller keys its
//     stored upsell by and stores, or the request's problem, which the caller answers before anything is sent.
//   - `upsell` runs the handlers bound at the pre-action point of Price, which may refuse it, with the offers to upsell
//     and the card hints as a pricing request without payloads (`include` empty, `forceClass` false); then the
//     adapter's `send` with the prepared request; then, on a `priced` answer, the handlers bound at the post-action
//     point of Price, once, with the answer's readable offers (none included), which may adjust a price or refuse.
//     The offers keep their payload and rank, and carry the hooks' reading where a price changed.
//   - A failing hook fails the upsell closed, as it fails Price: the table's "Closed as" of Price (`refused` for a
//     refusal, `unavailable` with `503 SERVICE_UNAVAILABLE` for a hook that fails), one `supply.hook_failed` event with
//     the action `price` (the point's) and the call's operation (`flights.upsell`), and no offer is answered.
//   - An adapter that does not declare `upsell`, or declares it without an upsell call, is refused with a plain `Error`
//     (the caller asks the capability first), as is a call that answers an outcome outside Price's set. The engine
//     gives the upsell no deadline of its own: the adapter's (for Amadeus the client's timeout) applies.
//   - What an answer carries beside the interface's members (`UpsellSupplement`: the dictionaries and warnings as the
//     supplier gave them, which the upsell stores) is passed on, through the post-action hooks too.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the methods `capabilitiesOf`, `prepareUpsell` and `upsell`, `UpsellSupplement` and `UpsellAnswer`, the pricing
// request of the upsell's hooks, the post-action run on a `priced` answer with no offer too, the event's action `price`,
// the plain `Error` for an adapter without the capability or the call, and no deadline of the engine's own. 2026-11-30:
// accepted with the owner's go for wave 77 ("and then start wave 77").
//
// Cancel or release through the engine (OBE-136; plan §4.1, the row "Cancel or release", plan key E3-13): Cancel or
// release joined the adapter interface (`cancelOrRelease`), and `cancelOrRelease` here runs it for bookings.cancel and
// console.bookings.cancel (bookings/cancellation.service.ts) with the source its caller read from the booking row, so a
// row without a known source is refused before any hook or call (`unknown-source-refused`). It runs as `readOrder`
// does: its hooks observe at both points, with the query and, after the call, the outcome, read-only; nothing they
// return is applied, and a failing hook writes `supply.hook_failed` while the cancellation goes on. An adapter without
// the call, or a call answering an outcome outside the row's set, is refused with a plain `Error`. The engine gives the
// cancellation no deadline of its own: the adapter's (for Amadeus the client's timeout) applies, and the caller's
// signal is never aborted. Whether a cancellation is sent at all is the caller's, by the declaration's row "Cancel,
// void, refund, change" (`capabilitiesOf`); the engine sends what it is asked to. `run("cancelOrRelease")` still runs
// the step of an adapter that gives one (`steps`; the fake's), for OBE-114's tests. Proposed (lead), made after the
// owner's go for wave 77 and named in the wave's report, where the owner may change it: the method `cancelOrRelease`,
// the hooks' input of the query as the booking action's `request`, and no deadline of the engine's own. 2026-12-01:
// accepted with the owner's go for wave 78.
//
// Find order through the engine (OBE-135; plan §4.1, the row "Find order", and §4.2, the capability "Find order", plan
// key E3-12): Find order joined the adapter interface (`findOrder`), and `findOrder` here runs it for the
// reconciliation of a lost Create order answer (bookings/reconcile.service.ts) and for the review closure's read of the
// record locator staff give (console/review-closure.service.ts), with the source its caller read from the booking row,
// so a row without a known source is refused before any call (`unknown-source-refused`). The action table gives Find
// order no hook point (actions.ts), so no handler runs. Its caller asks the capability first (`capabilitiesOf`): a
// source that declares `none` is never searched, and the engine refuses it with a plain `Error`, as it refuses an
// adapter without the call or an answer outside Find order's outcomes (`found`, `absent`, `incomplete`). The engine
// gives the call no deadline of its own: the adapter's (for Amadeus the client's timeouts of Queue List and of each
// read) applies. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the
// owner may change it: the method `findOrder`, the plain `Error` for a source declared `none`, and no deadline of the
// engine's own. 2026-12-01: accepted with the owner's go for wave 78.
//
// Extras through the engine (OBE-130; plan §4.1, the row "Price, extras", §4.2, the capability "Extras", and §4.11, plan
// key E3-07): the extras joined the adapter interface (`extras`), and two methods here run them with the source their
// caller read from the priced offer's row, so a row without a known source is refused before any hook or call
// (`unknown-source-refused`). Their callers ask the capability first (`capabilitiesOf`, `sellsExtras`: bags or seats
// before booking): for a source that sells none the step is skipped, with no adapter call, and the engine refuses such
// a source with a plain `Error`, as it refuses an adapter without the call or an answer outside Price's outcomes.
//   - `extrasCatalogue` (flights.getAncillaries, checkout.setAncillaries) runs the adapter's catalogue call with the hook
//     points of Price, as `price` runs them (`pricePoints`): the pre-action point, which may refuse it, with the priced
//     offer's offers as a pricing request (`include` empty, the body empty), and the post-action point on a `priced`
//     answer's confirmed offers.
//   - `priceWithExtras` (checkout.setAncillaries, checkout.complete) runs the pre-action point of Price, which may refuse
//     it, with the confirmed offers, the travellers and `fareRules` as a pricing request (`include` empty), then the
//     adapter's price with selections. Its answer holds no offer the engine reads (the confirmed offers are inside the
//     stored answer, which the base priced offer's reader opens), so no post-action point runs. A refusal or a failing
//     hook closes it as it closes Price (`refused`, or `unavailable` with `503 SERVICE_UNAVAILABLE`), the error being
//     both the public error and `pricingError`.
//   - The engine gives the extras no deadline of their own: the adapter's (for Amadeus the client's timeout) applies.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the methods `extrasCatalogue` and `priceWithExtras`, `ExtrasPriceAnswer`, `sellsExtras` (bags or seats), the private
// `pricePoints` shared with `price`, the pricing requests the hooks see, no post-action point for the price with
// selections, the plain `Error` for a source that sells no extras, and no deadline of the engine's own. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// The card-fee quote through the engine (OBE-131; plan §4.1, the row "Price, extras", and §4.2, plan key E3-08): the
// card-fee quote joined the adapter interface (`cardFeeQuote`), and `quoteCardFee` here runs it for checkout.createPayment
// and checkout.updatePayment (payments/card-fees.ts) with the source its caller read from the priced offer's row, so a
// row without a known source is refused before any call (`unknown-source-refused`). It answers the outcome set of the
// row "Price, extras" as the adapter answered it. Its caller asks the capability first (`capabilitiesOf`): a source
// that declares no card-fee quote is never called, and the engine refuses it with a plain `Error`, as it refuses an
// adapter without the call or an answer outside Price's outcomes. No hook point runs: the quote asks the fee of a card
// for offers that Price, with its hook points, already priced, and its answer holds no offer for a hook to read (a
// post-action price rule would make the fare check compare an adjusted fare with the source's own). The engine gives
// the quote no deadline of its own: the adapter's (for Amadeus the client's timeout of Flight Offers Price) applies.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the method `quoteCardFee`, no hook point for the quote, the plain `Error` for a source that declares no card-fee quote,
// and no deadline of the engine's own. 2026-12-02: accepted with the owner's go for wave 79.
//
// Service request and notification through the engine (OBE-139; plan §4.1, the row "Service request", §4.10 and §4.12,
// plan key E3-16): the two optional members of the adapter interface, which no business code calls yet (the endpoint
// for notifications is OBE-182's).
//   - `serviceRequest` runs the adapter's service request with the source its caller read from the booking row, so a
//     row without a known source is refused before any hook or call (`unknown-source-refused`). It never calls an
//     adapter that does not declare the kind: a kind that the declaration's `servicing` serves neither by API nor by
//     request, and an adapter without the member (the Amadeus adapter), are refused with a plain `Error` before any
//     hook or call, as Find order refuses a source declared `none`; the caller asks the declaration first
//     (`capabilitiesOf`). A query whose step is neither `quote` nor `submit` is refused the same way, so a step the
//     adapter does not know never reaches the source as the request itself. Its hooks observe at both points, as Cancel
//     or release's do: the query and, after the call, the outcome, read-only; nothing they return is applied, and a
//     failing hook writes `supply.hook_failed` while the request goes on. An answer outside the row's set, or one its
//     step may not give (a quote answers `quoted` or `refused`, a submit `submitted`, `completed` or `refused`), is
//     refused with a plain `Error`. The engine gives the call no deadline of its own.
//   - `notification` reads an inbound message of a source into its trigger with the adapter's `read`: the source is
//     routed as a row's, so an unknown one is refused, and an adapter without the member is refused with a plain
//     `Error`. Its caller's look-up (`NotificationBookings.find`) gets the trigger alone, a new frozen object with its
//     reference. A message the adapter cannot read, one that names no booking the look-up knows and one that names a
//     booking of another source are dropped: nothing is read, and one warning log event `supply.notification_dropped`
//     holds the source, the reason, how many messages of that source the process has dropped for that reason, and the
//     call's ids, never the message or its reference. Otherwise the engine's only reaction is Read order of that
//     booking, once, through its caller's `readOrder` (the engine's `readOrder` at once, or the booking sync's job
//     queued). The message changes no booking, payment or ticket, and the engine stores it nowhere
//     (`notification-triggers-read-only`).
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the methods `serviceRequest` and `notification`, the plain `Error` for a kind not served, for a step other than
// `quote` and `submit` and for an adapter without the member, the outcomes each step may give, `NotificationContext`, `NotifiedBooking`, `NotificationBookings` with
// `find` and `readOrder`, `NotificationAnswer`, the drop reasons `unreadable` and `unknown_booking`
// (NOTIFICATION_DROP_REASONS), a booking of another source as `unknown_booking`, the event `supply.notification_dropped`
// (NOTIFICATION_DROPPED_EVENT) at the level `warn` with its fields (`source`, `supplyId`, `reason`, `dropped`,
// `operation`, `requestId`), its count kept in the process, and no deadline of the engine's own. 2026-12-02: accepted
// with the owner's go for wave 79.
//
// The supplier selection at Search's pre-action (OBE-190; plan §4.3, plan key E8-04): since this task the API's engine
// has one handler bound, the supplier selection of Velexis's rules (src/supply/rules/supplier-selection.ts), first of
// the pre-action handlers of Search and of no other point; the worker's engine binds none (supply-engine.module.ts).
// A source the handler removes gets no adapter call and answers `skipped` with the reason the handler named, the
// rule's id and version (`rule:<id>@<version>`, checked against its pattern), where a removed source without one keeps
// `pre_action`. A rule read that fails makes the handler throw, so the search fails closed with `503
// SERVICE_UNAVAILABLE` and one `supply.hook_failed` event, which names the handler and no rule (OADR-0019 item 14). A
// search whose every source is removed calls none and answers `424 SUPPLIER_NOT_CONFIGURED` (`searchFailureOf`, as
// OBE-115 has it). Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the
// owner may change it: the reasons of the pre-action point carried in `searchPreAction`'s answer, and the reason in
// place of `pre_action` only for a source the handler names. 2026-12-02: accepted with the owner's go for wave 80.
//
// The carrier rules at the post-action points of Search and Price (OBE-191; plan §4.3, plan key E8-05): the API's
// engine binds a second handler, the carrier rules of Velexis's rules (src/supply/rules/carrier-rules.ts), after the
// supplier selection. At Search's post-action it drops the offers of a Velexis source that a rule with the effect
// `block_carrier` blocks, which count in the source's `dropped`; at Price's post-action it refuses with `409 SOLD_OUT`
// when such a rule blocks a confirmed offer, so the action answers `refused` and nothing is stored as priced. Price's
// point also runs for the upsell and the extras catalogue (`pricePoints`), so the handler runs there too, and leaves
// the two loads of a priced offer (flights.getAncillaries, flights.getFareRules) as they are. The engine itself does
// not change.
//
// The price rules at the post-action points of Search and Price (OBE-192; plan §3, A15 and A20, §4.3, plan key E8-06):
// the API's engine binds a third handler, the price rules of Velexis's rules (src/supply/rules/price-rules.ts), after
// the carrier rules. At Search's post-action, and at Price's for flights.price, the re-price of checkout.complete, the
// upsell and the extras catalogue, it adjusts the fare of each offer of a Velexis source that a rule with the effect
// `adjust_price` matches: the offer's `price` (`base`, `total`, `grandTotal`) gains the adjustment, so the services'
// net total is the OTA's cost price (the supplier's net plus the adjustment). Its result names the rule applied to each
// offer it changed (hooks.ts, `rules`); the engine keeps them for the offers the hooks changed and answers each such
// offer with `priceRule` (`OfferPriceRule`: the rule's id and version and the source's own `grandTotal` before the
// hooks), on a search's and an upsell's offers (`SearchedOffer`, `RankedOffer`) and on a priced answer's confirmed
// offers (`NeutralConfirmedOffer`). The services store the adjustment as the offer's net total less that `grandTotal`
// and a priced offer's pins from the rules; no answer returns either. The stored supplier payload stays the source's:
// the engine keeps it and puts the hooks' reading beside it, as before. The price with selections (`priceWithExtras`)
// still runs no post-action point (OBE-130): the child priced offer with extras keeps its base's adjustment
// (shopping/priced-offers.service.ts `storeServicesPricing`), and the card-fee quote runs none either. The expected
// debit of a source paid from a supplier balance is computed by its price call before the post-action point and passed
// on unchanged (`{ ...result, pricedOffer }`), so no rule moves it (OBE-165). Proposed (lead), made after the owner's go
// for wave 90 and named in the wave's report, where the owner may change it: `priceRule` answered only for an offer
// whose price the hooks changed and whose rule a handler named, and the rules of later handlers added to those of
// earlier ones by the offer's reference.
// 2026-12-21: accepted with the owner's go for wave 91.
//
// Create order through the engine (OBE-128; plan §4.1, the row "Create order", plan key E3-05; OADR-0003 point 9,
// OADR-0004): Create order joined the adapter interface (`createOrder`), and two methods here run it for
// checkout.complete and checkout.completeWithAirlineCard (bookings/booking-orchestrator.service.ts), routed by the
// source of a row, so a row without a known source is refused before any hook or call (`unknown-source-refused`).
//   - `orderPlacement` asks the adapter where it places the tenant's new orders (the connection and offices the claim
//     stores), with the source of the priced offer's row, before the claim. No hook point runs: nothing is sent.
//   - `createOrder` sends the order of a claimed booking with the source of the booking's row. Its pre-action point may
//     refuse it (actions.ts: `refuse`), and a failing hook fails it closed: both close it `not_sent`, with the
//     closing's error and no call, so nothing is sent and the caller keeps today's `not_sent` path. The hook sees the
//     offers by their supplier offer reference, the travellers by their ids, the booking reference and the issue flag:
//     no payload, no personal data, no card. Then the adapter's `send` answers one of the row's outcomes (`created`,
//     `rejected`, `not_sent`, `unknown`), as the adapter classifies its own failures; an answer outside them, and since
//     OBE-218 a throw of the call, is `unknown` (see the note of 2026-12-08 below). An adapter that classifies nothing
//     answers `unknown`, which keeps the booking pending.
//   - The airline card stays outside the common interface: `createOrder` takes it, opaque (`OrderAirlineCard`), and
//     hands it to the adapter's extension `sendWithAirlineCard` (`AirlineCardOrderExtension`), the only code that reads
//     it; an adapter without the extension is refused with a plain `Error` before any hook or call.
//   - No post-action point runs (actions.ts: `none`), and the engine gives the call no deadline of its own: the
//     adapter's (for Amadeus the client's timeout of Flight Create Orders) applies.
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the methods `orderPlacement` and `createOrder`, `OrderAirlineCard` and `AirlineCardOrderExtension`, the hook's view of
// the request, no hook point for the placement, the plain `Error` for a card without the extension, and no deadline of
// the engine's own.
// 2026-12-08: accepted with the owner's go for wave 82.
// 2026-12-08 (OBE-218; the owner's pick 1B for OBE-128's open point (1); OADR-0003 point 9 and its note of 2026-12-08):
// once the pre-action point has let the order through, it may have left, and "only an answer that proves the order was
// not created may fail the booking". So a throw of the adapter's `send` or `sendWithAirlineCard` (a plain `Error` or an
// `AppError` alike) and an answer outside the four outcomes no longer throw: `createOrder` answers `unknown` with the
// public error `502 SUPPLIER_ERROR` (no cause) and no call record, which keeps the booking pending with its
// authorisation. It writes one error event CREATE_ORDER_UNKNOWN_EVENT with the source's supplier, whether the call threw
// or answered outside the row, and the error's name, never its message, the answer or the query, which may hold a
// payload or card data. What happens before the send still throws, so its caller still reads it as `not_sent`: an
// unknown source or an adapter without Create order (`createOrderCallOf`), a card for an adapter without the extension,
// and the guard of a closed outcome. Proposed (lead), made after the owner's go for wave 82 and named in the wave's
// report, where the owner may change it: the event's name and its fields.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// Request ticketing through the engine (OBE-132; plan §4.1, the row "Request ticketing", and §4.9, steps 7 and 8, plan
// key E3-09): Request ticketing joined the adapter interface (`requestTicketing`), and `requestTicketing` here runs it
// for checkout.complete's issue step (bookings/booking-orchestrator.service.ts) with the source its caller read from
// the booking row, so a row without a known source is refused before any hook or call (`unknown-source-refused`). It
// runs as `cancelOrRelease` does: its hooks observe at both points (actions.ts: "observe only"), with the query and,
// after the call, the outcome, read-only; nothing they return is applied, and a failing hook writes
// `supply.hook_failed` while the request goes on. An adapter without the call, or a call answering an outcome outside
// the row's set (`issued`, `accepted`, `rejected`, `balance_refused`, `unknown`), is refused with a plain `Error`. The
// engine gives the request no deadline of its own: the adapter's (for Amadeus the client's timeout of Flight Order
// Issue) applies, and the caller's signal is never aborted. `run("requestTicketing")` still runs the step of an adapter
// that gives one (`steps`; the fake's), for OBE-114's tests. Proposed (lead), made after the owner's go for wave 82 and
// named in the wave's report, where the owner may change it: the method `requestTicketing`, the hooks' input of the
// query as the booking action's `request`, and no deadline of the engine's own.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// Check payable through the engine (OBE-142; plan §4.1, the row "Check payable", and §4.9, step 4 of the flow, plan key
// BM3-01): Check payable joined the adapter interface (`checkPayable`), and `checkPayable` here runs it for
// checkout.complete and checkout.completeWithAirlineCard (bookings/booking-orchestrator.service.ts), between Create
// order and the record step, with the source its caller read from the booking row, so a row without a known source is
// refused before any hook or call (`unknown-source-refused`). It runs as `requestTicketing` does: its hooks observe at
// both points (actions.ts: "observe only"), read-only; nothing they return is applied, and a failing hook writes
// `supply.hook_failed` while the check goes on (A19; `hook-failure-never-blocks-servicing`). The hooks see the order by
// its supplier reference, its offers by their supplier offer reference and its travellers by their ids
// (`checkPayableView`), never its snapshot, a payload or personal data. An adapter without the call, or a call
// answering an outcome outside the row's set (`payable`, `refused`, `higher_amount`, `balance_short`, `unknown`), is
// refused with a plain `Error`. The engine gives the check no deadline of its own. `run("checkPayable")` still runs the
// step of an adapter that gives one (`steps`; the fake's), for OBE-114's tests. Proposed (lead), made after the owner's
// go for wave 82 and named in the wave's report, where the owner may change it: the method `checkPayable`, the hooks'
// view of the query, and no deadline of the engine's own.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// Update order through the engine (OBE-137; plan key E3-14; the block's steps 1 and 2): Update order joined the adapter
// interface as an optional member (`updateOrder`), and `updateOrder` here runs it for bookings.update
// (bookings/booking-changes.service.ts) and console.bookings.patch (console/console-booking-actions.service.ts) with the
// source its caller read from the booking row, so a row without a known source is refused before any hook or call
// (`unknown-source-refused`). Its caller asks the declaration first (`capabilitiesOf`, the row `updateOrder`): a
// source that declares `updateOrder: false` is never called, and the engine refuses it with a plain `Error` before any
// hook or call, as it refuses an adapter without the call or an answer outside the row's set (`applied`, `refused`,
// `version_conflict`, `not_sent`, `unknown`). It runs as `cancelOrRelease` does: its hooks observe at both points
// (actions.ts: "observe only"), read-only; nothing they return is applied, and a failing hook writes
// `supply.hook_failed` while the change goes on. The hooks see the order by its supplier reference and offices, the
// booking's reference, the kind of change and the names of the elements it changes (`updateOrderView`), never their
// values (contacts, travellers and their documents), the stored snapshot or a payload. The engine gives the call no
// deadline of its own: the adapter's (for Amadeus the client's timeout of Flight Order Management PATCH) applies.
// `run("updateOrder")` runs the step of an adapter that gives one (`steps`; the fake's), for OBE-114's tests. Proposed
// (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it: the
// method `updateOrder`, the plain `Error` for a source that declares no update, the hooks' view of the query, and no
// deadline of the engine's own.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// Stored rules for the deadlines, the shares, the preferred source and the minimum saving (OBE-193; plan §4.3, plan key
// E8-07; ADR-0030 items 13 and 20): the engine takes an optional settings resolver (`SearchSettingsResolver`, the
// token `SEARCH_SETTINGS_RESOLVER`) as its fourth constructor parameter. The API's engine module provides the one of
// src/supply/rules/search-settings.ts; the worker twin provides none, and an engine built without one keeps today's
// defaults (each source's declared deadline, `DEFAULT_MERGE_SETTINGS`). It is no hook binding: the bindings and their
// order stay as they were.
//   - When: once per search, after the pre-action hooks and the preparations and before the fan-out, with the sources
//     the search will call (none called, no resolver asked). It answers each source's deadline, if a rule sets one, and
//     the merge's settings; `undefined` keeps the defaults.
//   - The deadline: a rule's deadline replaces the one the source's search call declares at `deadlineOf`; the adapters'
//     calls stay as they are. So a source still held at the rule's deadline answers `timed_out` with `504
//     SUPPLIER_TIMEOUT` then. An adapter whose own client times out first (the Amadeus client's timeout of Flight Offers
//     Search, which its call declares as `deadlineMs`) answers at its own time-out as before: a rule's deadline above
//     the client's time-out shortens nothing and lengthens nothing, the client's answer comes first.
//   - The merge's settings go to `mergeOffers` at post-merge (merge.ts): the shares over the sources that answered, the
//     preferred source and the minimum saving in the removal of duplicates, before the shares. No price changes there,
//     and no source is added: the merge only keeps fewer offers, and the post-merge hooks' check is unchanged.
//   - A resolver that throws (a rule read that fails) fails the search closed with `503 SERVICE_UNAVAILABLE`, no source
//     called, and one `supply.hook_failed` event at the pre-action point of Search that names the resolver (`name`),
//     never a rule; an answer outside its shape (a deadline that is no positive number, a list of another length,
//     settings the merge refuses) is `outside_row` and closes the search the same way (OADR-0019 item 14).
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// `SearchSettingsResolver`, `SearchSettingsInput`, `SearchSettings` and `SEARCH_SETTINGS_RESOLVER`; one resolver call
// per search before the fan-out, for the sources it will call; the event of a failing resolver at the pre-action point
// with the resolver's name; and a rule's deadline in place of the declared one, not the shorter of the two.
// 2026-12-08: accepted with the owner's go for wave 82.
//
// 2026-12-17 (FIX-W88-ENGINE-DEADLINE; the owner's go for wave 88, its fix N3): a deadline above MAX_SEARCH_DEADLINE_MS,
// 2^31 - 1 ms, the longest delay Node's `setTimeout` keeps (a longer one fires at once), counts as no deadline at
// `deadlineOf`: a rule's deadline falls to the one the source's search call declares, a declared one to
// DEFAULT_SEARCH_DEADLINE_MS, so the source no longer times out at once. A resolver's answer keeps its shape: such a
// deadline is a positive number, so the search goes on with the deadline it falls to. Proposed (lead), made after the
// owner's go for wave 88 and named in the wave's report, where the owner may change it: the name and place of
// MAX_SEARCH_DEADLINE_MS, and the bound applied at `deadlineOf` and not in the resolver's shape.
// 2026-12-18: accepted with the owner's go for wave 89.
//
// The ticketing policy by capability (OBE-144; plan §4.9, its last bullet, plan key BM3-03; OADR-0019 open question 2,
// confirmed by the owner on 2026-12-09): `search` takes the OTA's ticketing policy (`SearchOptions.ticketingPolicy`,
// which the search reads from `storefront_settings`), and its pre-action point first leaves out every source that the
// rule of ticketing-policy.ts does not offer for it: for an OTA on `manual_review`, a source whose declaration says that
// it pays its tickets from a supplier balance. That happens before any handler, so the handlers never see the source,
// and no adapter call is made for it (its `prepare`, pure, may have run in the plan); it answers `skipped` with the
// engine's own reason TICKETING_POLICY_SKIP_REASON (`ticketing_policy`), a `SourceSkipReason`, so the interface's
// SEARCH_SKIP_REASONS do not change. A search without a policy leaves nothing out, as before. Proposed (lead), made
// after the owner's go for wave 83 and named in the wave's report, where the owner may change it: `SearchOptions` as
// `search`'s fifth parameter, and the leaving out before the handlers.
// 2026-12-10: accepted with the owner's go for wave 84.
import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import { PinoLogger } from "nestjs-pino";
import type {
  CancelOrReleaseCall,
  CancelOrReleaseCallResult,
  CancelOrReleaseContext,
  CancelOrReleaseQuery,
  ExtrasCall,
  ExtrasCatalogueQuery,
  ExtrasPriceCallResult,
  ExtrasPriceQuery,
  CardFeeQuery,
  CardFeeQuoteCall,
  CardFeeQuoteCallResult,
  CheckPayableCall,
  CheckPayableCallResult,
  CheckPayableContext,
  CheckPayableQuery,
  CreateOrderCall,
  CreateOrderCallResult,
  CreateOrderContext,
  CreateOrderQuery,
  FindOrderCall,
  FindOrderCallResult,
  FindOrderContext,
  FindOrderQuery,
  NeutralOffer,
  NeutralPricedOffer,
  OfferPriceRule,
  NotificationCall,
  NotificationTrigger,
  OrderPlacement,
  OutcomeOf,
  PriceCall,
  PriceCallResult,
  PriceQuery,
  ReadOrderCall,
  ReadOrderCallResult,
  ReadOrderContext,
  ReadOrderQuery,
  RequestTicketingCall,
  RequestTicketingCallResult,
  RequestTicketingContext,
  RequestTicketingQuery,
  SearchCall,
  SearchCallResult,
  SearchPreparation,
  SearchQuery,
  SearchRequestProblem,
  SearchSkipReason,
  SearchedOffer,
  ServiceRequestCall,
  ServiceRequestCallResult,
  ServiceRequestContext,
  ServiceRequestQuery,
  ServiceRequestStep,
  SupplierCapabilities,
  SupplyAction,
  SupplyCallContext,
  SupplyCallRecord,
  UpsellCall,
  UpsellCallResult,
  UpsellPreparation,
  UpsellQuery,
  UpdateOrderCall,
  UpdateOrderCallResult,
  UpdateOrderContext,
  UpdateOrderQuery,
} from "../interface";
import { SERVICE_REQUEST_KINDS, SERVICE_REQUEST_STEPS } from "../interface";
import { SupplyRegistry, type RegisteredAdapter, type SupplySource } from "../registry/supply-registry";
import { ACTION_POLICIES, isOutcomeOf, type BookingAction, type Hook } from "./actions";
import {
  checkPostMerge,
  checkPricePostAction,
  checkRefusal,
  checkSearchPostAction,
  checkSearchPreAction,
  readOnlyCopy,
  type Checked,
  type KeptOffers,
} from "./checks";
import {
  checkBindings,
  SUPPLY_HOOK_BINDINGS,
  type AppliedPriceRule,
  type BookingRequest,
  type DeepReadonly,
  type HookBinding,
  type HookCall,
  type HookSource,
  type MergedHookOffer,
  type PreActionSkipReason,
  type PriceRequestView,
} from "./hooks";
import {
  DEFAULT_MERGE_SETTINGS,
  mergeOffers,
  quotesCurrency,
  type MergeSettings,
  type SourceMerge,
} from "./merge";
import { routeByRow, type RowSource, type SourceDirectory } from "./routing";
import { TICKETING_POLICY_SKIP_REASON, ticketingPolicyOf, type TicketingPolicy } from "./ticketing-policy";

/** The error log event of a failing hook (the lead's ruling S12). */
export const HOOK_FAILED_EVENT = "supply.hook_failed";

/** Why a hook failed: it threw, or it answered a result outside its row. */
export type HookFailure = "threw" | "outside_row";

/**
 * The error log event of a Create order whose adapter call threw, or answered outside Create order's outcomes, after
 * the pre-action point (OBE-218; see the file header): the engine answers `unknown`.
 */
export const CREATE_ORDER_UNKNOWN_EVENT = "supply.create_order_unknown";

/** Why the engine read a Create order as `unknown`: the adapter's call threw, or answered outside the outcomes. */
export type CreateOrderUnknownFailure = "threw" | "outside_row";

/** The name of a thrown value, never its message: the class's name, or the value's type for a thrown non-error. */
function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The warning log event of a dropped notification (OBE-139; see the file header). */
export const NOTIFICATION_DROPPED_EVENT = "supply.notification_dropped";

/**
 * Why a notification is dropped: the adapter read no trigger from it (`unreadable`), or it names no booking of its
 * source that the caller's look-up knows (`unknown_booking`).
 */
export const NOTIFICATION_DROP_REASONS = Object.freeze(["unreadable", "unknown_booking"] as const);
export type NotificationDropReason = (typeof NOTIFICATION_DROP_REASONS)[number];

// ---- Answers -------------------------------------------------------------------------------------------------------

/**
 * Why a source was not called: its adapter's reason, or a pre-action hook removed it (`pre_action`). 2026-12-02
 * (OBE-190): a pre-action handler that names its reason for a source it removes gives the rule's id and version
 * instead (`PreActionSkipReason`, `rule:<id>@<version>`).
 */
export type SourceSkipReason =
  SearchSkipReason | "pre_action" | PreActionSkipReason | typeof TICKETING_POLICY_SKIP_REASON;

/** What a search takes beside its query (OBE-144; see the file header). */
export interface SearchOptions {
  /**
   * The OTA's ticketing policy (`storefront_settings.ticketing_policy`): a source the rule does not offer for it is
   * left out at the pre-action point (`skipped`, `ticketing_policy`). Absent: nothing is left out.
   */
  readonly ticketingPolicy?: TicketingPolicy | undefined;
}

/** The deadline of a source's search that declares none (see the file header). */
export const DEFAULT_SEARCH_DEADLINE_MS = 30_000;

/**
 * The longest deadline the engine applies (milliseconds): 2^31 - 1, the longest delay Node's `setTimeout` keeps. A
 * longer one counts as no deadline (FIX-W88-ENGINE-DEADLINE; see the file header).
 */
export const MAX_SEARCH_DEADLINE_MS = 2 ** 31 - 1;

/** A search call as the engine reads it: the interface's, with the deadline it may declare (milliseconds). */
export type TimedSearchCall = SearchCall<unknown> & { readonly deadlineMs?: number };

/** What the settings resolver gets (OBE-193; see the file header): the call, the search, the sources it will call. */
export interface SearchSettingsInput {
  readonly call: HookCall;
  readonly query: DeepReadonly<SearchQuery>;
  /** The sources the search will call, in the registry's order. */
  readonly sources: readonly HookSource[];
}

/** The settings of one search that stored rules set (OBE-193). */
export interface SearchSettings {
  /** Per source of the input, in its order: the deadline a rule sets (milliseconds), or `null` to keep its own. */
  readonly deadlines: readonly (number | null)[];
  /** The merge's settings (merge.ts). */
  readonly merge: MergeSettings;
}

/**
 * The engine's optional settings resolver (OBE-193; see the file header): the settings of a search, or `undefined` for
 * the defaults. It throws when it cannot tell them (a rule read that fails), which fails the search closed.
 */
export interface SearchSettingsResolver {
  /** Its name, for the engine's log (`supply.hook_failed`). */
  readonly name: string;
  searchSettings(input: SearchSettingsInput): Promise<SearchSettings | undefined>;
}

/** The injection token of the engine's settings resolver; a module that provides none keeps the defaults. */
export const SEARCH_SETTINGS_RESOLVER = "SEARCH_SETTINGS_RESOLVER";

/** The settings of a search without a resolver, or when it answers none. */
const DEFAULT_SETTINGS = (count: number): SearchSettings => ({
  deadlines: Array.from({ length: count }, () => null),
  merge: DEFAULT_MERGE_SETTINGS,
});

/** A one-way combination of a source's answer, by the supplier offer references of its offers. */
export interface OneWayCombinationRefs {
  readonly originDestinationId: string;
  readonly offerRefs: readonly string[];
}

/**
 * What a source's Search answer may carry beside the interface's members (see the file header): the answer's
 * dictionaries and warnings as the supplier gave them, which the search stores, and its one-way combinations. Opaque to
 * the engine, which passes them on; an adapter that has none leaves them out.
 */
export interface SearchSupplement {
  readonly dictionaries?: unknown;
  readonly warnings?: unknown;
  readonly oneWayCombinations?: readonly OneWayCombinationRefs[];
}

/** An offer of a source's answer, with its rank in that answer when the adapter gives one. */
export type RankedOffer = SearchedOffer & { readonly position?: number };

/** What one source of a search answered, after its post-action hooks. */
export type SearchSourceAnswer =
  | ({
      readonly source: SupplySource;
      readonly outcome: "ok";
      /** The kept offers in the order of the source's answer, never empty. */
      readonly offers: readonly RankedOffer[];
      readonly unreadable: number;
      readonly cityOfAirport: Readonly<Record<string, string>>;
      readonly call: SupplyCallRecord;
      /** Offers the post-action hooks dropped. */
      readonly dropped: number;
      /** How long the engine waited for the source's answer (milliseconds). */
      readonly elapsedMs: number;
    } & SearchSupplement)
  | ({
      readonly source: SupplySource;
      /** The source answered no offer, or the post-action hooks dropped all of them. */
      readonly outcome: "empty";
      readonly unreadable: number;
      readonly call: SupplyCallRecord;
      readonly dropped: number;
      readonly elapsedMs: number;
    } & SearchSupplement)
  | {
      readonly source: SupplySource;
      readonly outcome: "failed" | "timed_out";
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
      /** How long the engine waited for the source; absent when the search closed before the source was called. */
      readonly elapsedMs?: number;
    }
  | { readonly source: SupplySource; readonly outcome: "skipped"; readonly reason: SourceSkipReason };

/** One offer of the merged list, with its source. */
export type MergedOffer = RankedOffer & {
  readonly source: SupplySource;
};

/** What `prepare` answered for one source of the plan: the request to send, or why the source is not called. */
export type PlannedPreparation = Exclude<SearchPreparation<unknown>, { kind: "problem" }>;

/** The plan of a search (`prepareSearch`, see the file header). */
export type SearchPlan =
  | {
      /** A source's `prepare` found a problem of the request: the caller answers it, and nothing is sent. */
      readonly kind: "problem";
      readonly problem: SearchRequestProblem;
    }
  | {
      readonly kind: "planned";
      /** The sources that are on, in the registry's order, each with what its `prepare` answered. */
      readonly sources: readonly {
        readonly source: SupplySource;
        readonly preparation: PlannedPreparation;
      }[];
      /** What `prepare` answered for every source of the registry, on or not, in the registry's order. */
      readonly preparations: readonly PlannedPreparation[];
    };

/** The answer of Search. */
export type SearchAnswer =
  | {
      /** A source's `prepare` found a problem of the request: nothing was sent, and the caller answers the problem. */
      readonly kind: "problem";
      readonly source: SupplySource;
      readonly problem: SearchRequestProblem;
    }
  | {
      readonly kind: "searched";
      /** One answer per source of the registry, in its order. */
      readonly sources: readonly SearchSourceAnswer[];
      /** The merged offers after the post-merge hooks. */
      readonly offers: readonly MergedOffer[];
      /**
       * What the merge kept and dropped of each source that answered, in the registry's order (merge.ts), before the
       * post-merge hooks; absent in a search refused or failed closed.
       */
      readonly merge?: readonly SourceMerge[];
    };

/**
 * What a source's Price answer may carry beside the interface's members (see the file header): the request as the
 * source sent it, redacted, which the priced offer stores. Opaque to the engine, which passes it on; an adapter that
 * stores none leaves it out.
 */
export interface PriceSupplement {
  readonly storedRequest?: unknown;
}

/** The answer of Price: an outcome of the interface, with the supplement a priced answer may carry. */
export type PriceAnswer = PriceCallResult & PriceSupplement;

/** The context of a Price call: the interface's, and the booking a re-price belongs to (see the file header). */
export type PriceCallContext = SupplyCallContext & { readonly bookingId?: string | undefined };

/** The answer of a booking action's step, and of the action. */
export interface BookingAnswer<A extends BookingAction> {
  readonly outcome: OutcomeOf<A>;
  /** The public error the caller answers when the outcome fails the action. */
  readonly error?: AppError;
  /** What the adapter answers beside the outcome: neutral data, never a supplier's payload. */
  readonly data?: unknown;
}

/** The step of a booking action on one adapter. */
export type BookingStep<A extends BookingAction> = (
  context: SupplyCallContext,
  request: BookingRequest,
) => Promise<BookingAnswer<A>>;

/** The steps an adapter supplies for the booking actions, until phase E gives each a member of the interface. */
export type BookingSteps = { readonly [A in BookingAction]?: BookingStep<A> };

/**
 * What an upsell answer may carry beside the interface's members (see the file header): the answer's dictionaries and
 * warnings as the supplier gave them, which the upsell stores. Opaque to the engine, which passes them on.
 */
export interface UpsellSupplement {
  readonly dictionaries?: unknown;
  readonly warnings?: unknown;
}

/** The answer of Upsell: an outcome of Price's set, with the supplement an answer may carry. */
export type UpsellAnswer = UpsellCallResult & UpsellSupplement;

/**
 * The airline card of an order (OBE-128): opaque to the engine, which hands it to the adapter's airline-card extension
 * (`sendWithAirlineCard`), the only code that reads it (see the file header).
 */
export type OrderAirlineCard = object;

/**
 * The airline card's extension of a Create order call (OBE-128), outside the common interface: the same order paid with
 * the card. Only an adapter that sells with the airline's card has it.
 */
export interface AirlineCardOrderExtension {
  readonly sendWithAirlineCard?: (
    context: CreateOrderContext,
    query: CreateOrderQuery,
    card: OrderAirlineCard,
  ) => Promise<CreateOrderCallResult>;
}

/** What the engine calls on a registered adapter beside its declaration. */
export interface EngineCalls {
  readonly search?: TimedSearchCall;
  readonly price?: PriceCall;
  /** Create order (OBE-128), with the airline card's extension of an adapter that has one. */
  readonly createOrder?: CreateOrderCall & AirlineCardOrderExtension;
  /** Check payable (OBE-142). */
  readonly checkPayable?: CheckPayableCall;
  /** Request ticketing (OBE-132). */
  readonly requestTicketing?: RequestTicketingCall;
  /** Read order (OBE-134). */
  readonly readOrder?: ReadOrderCall;
  /** Cancel or release (OBE-136). */
  readonly cancelOrRelease?: CancelOrReleaseCall;
  /** Upsell (OBE-121), for an adapter that declares it. */
  readonly upsell?: UpsellCall<unknown>;
  /** Find order (OBE-135), for an adapter whose declaration's `findOrder` is not `none`. */
  readonly findOrder?: FindOrderCall;
  /** Extras (OBE-130), for an adapter whose declaration sells extras (`sellsExtras`). */
  readonly extras?: ExtrasCall;
  /** The card-fee quote (OBE-131), for an adapter that declares it. */
  readonly cardFeeQuote?: CardFeeQuoteCall;
  /** The service request (OBE-139), optional. */
  readonly serviceRequest?: ServiceRequestCall;
  /** The notification (OBE-139), optional. */
  readonly notification?: NotificationCall;
  /** Update order (OBE-137), for an adapter that declares it. */
  readonly updateOrder?: UpdateOrderCall;
  readonly steps?: BookingSteps;
}

/** The answer of the price with selections (OBE-130): an outcome of the row "Price, extras". */
export type ExtrasPriceAnswer = ExtrasPriceCallResult;

/**
 * True when a declaration sells extras before booking (OBE-130): bags or seats. The extras step runs only for such a
 * source; `afterBooking` is the after-booking extras' (bookings.getAncillaries), which stay deferred.
 */
export function sellsExtras(capabilities: Pick<SupplierCapabilities, "extras">): boolean {
  return capabilities.extras.bags || capabilities.extras.seats;
}

/** Who receives an inbound message (OBE-139): the call's ids, before any tenant or booking is known. */
export interface NotificationContext {
  /** The use case that received the message; the log's operation. */
  readonly operation: string;
  /** `X-Request-Id` of the request that brought the message. */
  readonly requestId: string;
}

/** The booking a notification names, as the caller's look-up found it (OBE-139). */
export interface NotifiedBooking {
  /** `bkg_…` */
  readonly bookingId: string;
  /** The booking row's source (`bookings.supplier`, `supply_id`): a source's message reads only its own bookings. */
  readonly row: RowSource;
}

/**
 * What the caller of `notification` gives the engine (OBE-139): its look-up of the booking a trigger names, and the one
 * reaction the engine may ask of it. `B` is the caller's own record of the booking, handed back to `readOrder` as
 * `find` gave it.
 */
export interface NotificationBookings<B extends NotifiedBooking = NotifiedBooking> {
  /** The booking the trigger names, found by the trigger alone (through `tenantTx`); `undefined` when none is known. */
  find(trigger: NotificationTrigger): Promise<B | undefined>;
  /**
   * Read order of `booking`: the engine's `readOrder` at once, or the booking sync's job queued, which runs it. Nothing
   * else: the message changes no booking, payment or ticket.
   */
  readOrder(booking: B): Promise<void>;
}

/** The answer of `notification`: the booking whose order is read, or why the message is dropped. */
export type NotificationAnswer =
  | { readonly kind: "read"; readonly bookingId: string }
  | { readonly kind: "dropped"; readonly reason: NotificationDropReason };

/** The outcomes each step of a service request may give (see the file header). */
const STEP_OUTCOMES: { readonly [S in ServiceRequestStep]: readonly ServiceRequestCallResult["outcome"][] } =
  Object.freeze({
    quote: Object.freeze(["quoted", "refused"] as const),
    submit: Object.freeze(["submitted", "completed", "refused"] as const),
  });

// ---- The engine ----------------------------------------------------------------------------------------------------

type Closing = { readonly kind: "refused" | "failed"; readonly error: AppError };
/** A hook point's result: what the engine applies, or the closing of the action. */
type Applied<T> =
  { readonly kind: "applied"; readonly value: T } | { readonly kind: "closed"; readonly closing: Closing };
const applied = <T>(value: T): Applied<T> => ({ kind: "applied", value });
type Ran = { readonly kind: "ran"; readonly result: unknown } | { readonly kind: "threw" };

const pointKey = (action: SupplyAction, hook: Hook): string => `${action}:${hook}`;

/** A neutral offer's frozen copy, as an offer the engine answers (the copy has the offer's members). */
const asOffer = (offer: DeepReadonly<NeutralOffer>): NeutralOffer => offer as NeutralOffer;

/**
 * The price rule a post-action handler applied to `kept`, the hooks' reading of the source's offer `original`, with the
 * source's own `grandTotal` (OBE-192; see the file header): only for an offer whose price the hooks changed and whose
 * rule a handler named; `undefined` otherwise.
 */
function priceRuleOf(
  original: NeutralOffer,
  kept: DeepReadonly<NeutralOffer>,
  rules: ReadonlyMap<string, AppliedPriceRule>,
): OfferPriceRule | undefined {
  const rule = rules.get(kept.supplierOfferRef);
  return rule === undefined || isDeepStrictEqual(original.price, kept.price)
    ? undefined
    : Object.freeze({ rule, sourceGrandTotal: original.price.grandTotal });
}

/** The rules a checked post-action result named, added to those of the handlers before it (OBE-192). */
function withAppliedRules(
  rules: ReadonlyMap<string, AppliedPriceRule>,
  checked: KeptOffers,
): ReadonlyMap<string, AppliedPriceRule> {
  return checked.rules.size === 0 ? rules : new Map([...rules, ...checked.rules]);
}

/** The ids of a call, for the hooks and the log. */
function hookCall(context: SupplyCallContext): HookCall {
  return Object.freeze({
    tenantId: context.tenantId,
    environment: context.environment,
    operation: context.operation,
    requestId: context.requestId,
  });
}

function sourceView(source: Pick<SupplySource, "supplier" | "supplyId">): HookSource {
  return Object.freeze({ supplier: source.supplier, supplyId: source.supplyId });
}

/** The pricing request without the stored payloads, read-only. */
function priceView(query: PriceQuery): PriceRequestView {
  return readOnlyCopy({
    ...query,
    offers: query.offers.map(({ payload: _payload, ...offer }) => offer),
  });
}

/**
 * The upsell's offers and card hints as the hooks of Price see a pricing request (see the file header), with the minor
 * units of their currency when the query names them (OBE-192).
 */
function upsellView(query: UpsellQuery): PriceRequestView {
  return priceView({
    offers: query.offers,
    body: query.payments === undefined ? {} : { payments: [...query.payments] },
    include: [],
    forceClass: false,
    ...(query.minorUnits === undefined ? {} : { minorUnits: query.minorUnits }),
  });
}

/** Computes `make` once, when first asked. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/**
 * Create order's request as its pre-action hook sees it (OBE-128): the offers by their supplier offer reference, the
 * travellers by their ids, the booking reference and the issue flag, read-only; no payload, no personal data, no card.
 */
function createOrderView(query: CreateOrderQuery): DeepReadonly<BookingRequest> {
  return readOnlyCopy({
    offers: query.offers.map((offer) => ({ supplierOfferRef: offer.supplierOfferRef })),
    travelerIds: query.travelers.map((traveler) => traveler.travelerId),
    reference: query.reference,
    issue: query.issue,
  }) as DeepReadonly<BookingRequest>;
}

/**
 * Check payable's query as its hooks see it (OBE-142): the order's supplier reference, its offers by their supplier
 * offer reference and its travellers by their ids, read-only; no snapshot, no payload, no personal data.
 */
function checkPayableView(query: CheckPayableQuery): DeepReadonly<BookingRequest> {
  return readOnlyCopy({
    supplierOrderRef: query.order.supplierOrderRef,
    offers: query.order.offers.map((offer) => ({ supplierOfferRef: offer.supplierOfferRef })),
    travelerIds: [...query.order.travelerIds],
  }) as DeepReadonly<BookingRequest>;
}

/**
 * What the hooks of Update order see of its query (OBE-137): the order by its supplier reference and offices, the
 * booking's reference, the kind of change and the names of the elements it changes, never their values (contacts,
 * travellers and their documents), the stored snapshot or a payload.
 */
function updateOrderView(query: UpdateOrderQuery): DeepReadonly<BookingRequest> {
  const { change } = query;
  const elements =
    change.kind === "elements"
      ? Object.keys(change.elements)
      : [
          ...(change.contacts === undefined ? [] : ["contacts"]),
          ...(change.specialRequests === undefined ? [] : ["remarks"]),
        ];
  return readOnlyCopy({
    supplierOrderRef: query.supplierOrderRef,
    ownerOfficeId: query.ownerOfficeId,
    queuingOfficeId: query.queuingOfficeId,
    reference: query.reference,
    change: change.kind,
    elements,
  }) as DeepReadonly<BookingRequest>;
}

/**
 * A handler's result checked against its row: `undefined` when the handler threw. A result that throws while the
 * engine reads it (a getter of the handler's, say) is outside its row, so it fails the action as a failing hook does
 * and writes the event, rather than escaping the pipeline as an unlogged error.
 */
function checkedOf<T>(ran: Ran, check: (result: unknown) => Checked<T>): Checked<T> | undefined {
  if (ran.kind !== "ran") {
    return undefined;
  }
  try {
    return check(ran.result);
  } catch {
    return { kind: "outside_row" };
  }
}

@Injectable()
export class SupplyEngine {
  private readonly bound: ReadonlyMap<string, readonly HookBinding[]>;
  /** The notifications this process dropped, by source and reason (OBE-139). */
  private readonly dropped = new Map<string, number>();

  constructor(
    @Inject(SupplyRegistry) private readonly directory: SourceDirectory,
    @Inject(SUPPLY_HOOK_BINDINGS) bindings: readonly HookBinding[],
    private readonly logger: PinoLogger,
    @Optional()
    @Inject(SEARCH_SETTINGS_RESOLVER)
    private readonly settings?: SearchSettingsResolver,
  ) {
    logger.setContext(SupplyEngine.name);
    checkBindings(bindings);
    const bound = new Map<string, HookBinding[]>();
    for (const binding of bindings) {
      const key = pointKey(binding.action, binding.hook);
      bound.set(key, [...(bound.get(key) ?? []), binding]);
    }
    this.bound = bound;
  }

  /** The handlers bound to one hook point, in the order they run. */
  handlersAt(action: SupplyAction, hook: Hook): readonly HookBinding[] {
    return this.bound.get(pointKey(action, hook)) ?? [];
  }

  // ---- Search ----------------------------------------------------------------------------------------------------

  /**
   * The plan of a search (see the file header): what `prepare` answers for each source of the registry, on or not, or
   * the first problem of the request. Pure but for the registry's read; nothing is sent.
   */
  async prepareSearch(
    tenant: Pick<SupplyCallContext, "tenantId" | "environment">,
    query: SearchQuery,
  ): Promise<SearchPlan> {
    const { sources, notOn } = await this.directory.sources(tenant.tenantId, tenant.environment);
    const planned: Array<{ source: SupplySource; preparation: PlannedPreparation }> = [];
    const preparations: PlannedPreparation[] = [];
    for (const source of [...sources, ...notOn]) {
      const preparation = this.preparationOf(source, this.searchCallOf(source), query);
      if (preparation.kind === "problem") {
        return { kind: "problem", problem: preparation.problem };
      }
      preparations.push(preparation);
      if (sources.includes(source as SupplySource)) {
        planned.push({ source: source as SupplySource, preparation });
      }
    }
    return { kind: "planned", sources: planned, preparations };
  }

  /**
   * Search: every source of the registry that is on, each through its pre-action, step and post-action hooks, each
   * with its own deadline, then the merge under `limit` (merge.ts; every offer in the search's currency without one)
   * and the post-merge hooks. With a `plan` (`prepareSearch`) the plan's sources and preparations are used, and no
   * `prepare` runs again. The OTA's ticketing policy (`options`, OBE-144) leaves out at the pre-action point the
   * sources the rule does not offer for it.
   */
  async search(
    context: SupplyCallContext,
    query: SearchQuery,
    plan?: Extract<SearchPlan, { kind: "planned" }>,
    limit: number = Number.POSITIVE_INFINITY,
    options: SearchOptions = {},
  ): Promise<SearchAnswer> {
    const sources =
      plan === undefined
        ? (await this.directory.sources(context.tenantId, context.environment)).sources
        : plan.sources.map(({ source }) => source);
    const planned = new Map(plan?.sources.map(({ source, preparation }) => [source, preparation]) ?? []);
    const calls = new Map(sources.map((source) => [source, this.searchCallOf(source)]));
    const call = hookCall(context);
    const queryView = once(() => readOnlyCopy(query));

    const pre = await this.searchPreAction(call, queryView, sources, options.ticketingPolicy);
    if (pre.kind === "closed") {
      return closedSearch(sources, pre.closing, new Map());
    }

    const answers = new Map<SupplySource, SearchSourceAnswer>();
    const toSend: Array<{ source: SupplySource; search: TimedSearchCall; request: unknown }> = [];
    for (const source of sources) {
      if (!pre.value.kept.includes(source)) {
        answers.set(source, {
          source,
          outcome: "skipped",
          reason: pre.value.reasons.get(source) ?? "pre_action",
        });
        continue;
      }
      const search = calls.get(source) as TimedSearchCall;
      const preparation = planned.get(source) ?? this.preparationOf(source, search, query);
      if (preparation.kind === "problem") {
        return { kind: "problem", source, problem: preparation.problem };
      }
      if (preparation.kind === "skipped") {
        answers.set(source, { source, outcome: "skipped", reason: preparation.reason });
        continue;
      }
      toSend.push({ source, search, request: preparation.request });
    }

    // The settings stored rules set for this search (OBE-193): each source's deadline and the merge's settings.
    const settings = await this.searchSettingsOf(
      call,
      queryView,
      toSend.map(({ source }) => source),
    );
    if (settings.kind === "closed") {
      return closedSearch(sources, settings.closing, new Map());
    }

    // Every source at once, each within its deadline; a source's post-action runs when its answer comes. All settle
    // before the answer.
    const settled = await Promise.allSettled(
      toSend.map(async ({ source, search, request }, index) => {
        const started = performance.now();
        const ruled = settings.value.deadlines[index] ?? null;
        const result = await this.sendWithin(context, search, request, ruled);
        const elapsedMs = Math.round(performance.now() - started);
        // `skipped` is `prepare`'s answer, never a call's.
        if (!isOutcomeOf("search", result.outcome) || (result.outcome as string) === "skipped") {
          throw new Error(`The search of ${JSON.stringify(source.supplier)} answered no search outcome`);
        }
        return {
          source,
          result,
          after: await this.searchPostAction(call, queryView, source, result, elapsedMs),
        };
      }),
    );
    const sent: Array<{
      source: SupplySource;
      result: SearchCallResult;
      after: Applied<SearchSourceAnswer>;
    }> = [];
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
      sent.push(outcome.value);
    }
    const callRecords = new Map(sent.map(({ source, result }) => [source, result.call]));
    const closed = sent.find(({ after }) => after.kind === "closed")?.after;
    if (closed?.kind === "closed") {
      return closedSearch(sources, closed.closing, callRecords);
    }
    for (const { source, after } of sent) {
      if (after.kind === "applied") {
        answers.set(source, after.value);
      }
    }

    const ordered = sources.map((source) => answers.get(source) as SearchSourceAnswer);
    // The merge (merge.ts) of the sources that answered: a source that failed, timed out or was skipped gets no share.
    const merged = mergeOffers(
      ordered.filter(answered).map((answer) => ({
        source: answer.source,
        offers: answer.outcome === "ok" ? answer.offers : [],
      })),
      { limit, currency: query.currency },
      settings.value.merge,
    );
    const merge = await this.searchPostMerge(call, queryView, merged.offers);
    if (merge.kind === "closed") {
      return closedSearch(sources, merge.closing, callRecords);
    }
    return { kind: "searched", sources: ordered, offers: merge.value, merge: merged.counts };
  }

  /**
   * What a source's `prepare` answers for `query`, or `skipped` with the reason `currency`, without `prepare`, when the
   * source's adapter declares currencies without the search's (the one-currency rule, merge.ts).
   */
  private preparationOf(
    source: Pick<SupplySource, "supplier">,
    search: TimedSearchCall,
    query: SearchQuery,
  ): SearchPreparation<unknown> {
    const { capabilities } = this.directory.adapter(source.supplier);
    if (!quotesCurrency(capabilities.searchLimits, query.currency)) {
      return { kind: "skipped", reason: "currency" };
    }
    return search.prepare(query);
  }

  /**
   * The pre-action point of Search: the sources to call, and the reason a handler named for each source it removed
   * (2026-12-02, OBE-190; a removed source without one answers `pre_action`). First, before any handler, the sources
   * the OTA's ticketing policy leaves out (OBE-144, ticketing-policy.ts), each with the reason `ticketing_policy`; the
   * handlers get the others.
   */
  private async searchPreAction(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    all: readonly SupplySource[],
    policy: TicketingPolicy | undefined,
  ): Promise<
    Applied<{
      readonly kept: readonly SupplySource[];
      readonly reasons: ReadonlyMap<SupplySource, SourceSkipReason>;
    }>
  > {
    const reasonOf = new Map<SupplySource, SourceSkipReason>();
    const sources = all.filter((source) => {
      if (policy === undefined || this.offeredUnder(source, policy)) {
        return true;
      }
      reasonOf.set(source, TICKETING_POLICY_SKIP_REASON);
      return false;
    });
    const bindings = this.handlersAt("search", "pre-action");
    if (bindings.length === 0) {
      return { kind: "applied", value: { kept: sources, reasons: reasonOf } };
    }
    const views = sources.map(sourceView);
    let current: readonly HookSource[] = Object.freeze(views);
    const reasons = new Map<HookSource, PreActionSkipReason>();
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), sources: current });
      const ran = await this.runHandler(binding, call, null, input);
      const checked = checkedOf(ran, (result) => checkSearchPreAction(current, result));
      const closing = this.closingOf(binding, call, null, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value.sources]);
        for (const [source, reason] of checked.value.reasons) {
          reasons.set(source, reason);
        }
      }
    }
    const kept: SupplySource[] = [];
    sources.forEach((source, index) => {
      const view = views[index] as HookSource;
      if (current.includes(view)) {
        kept.push(source);
      }
      const reason = reasons.get(view);
      if (reason !== undefined) {
        reasonOf.set(source, reason);
      }
    });
    return { kind: "applied", value: { kept, reasons: reasonOf } };
  }

  /** Whether the ticketing policy offers a source's content (OBE-144): the rule of ticketing-policy.ts, by declaration. */
  private offeredUnder(source: Pick<SupplySource, "supplier">, policy: TicketingPolicy): boolean {
    const { capabilities } = this.directory.adapter(source.supplier);
    return ticketingPolicyOf(capabilities.ticketing, policy) !== "not_offered";
  }

  /**
   * The settings of a search (OBE-193; see the file header): the resolver's answer for the sources to call, the
   * defaults without a resolver, a source to call or an answer, or the closing of the search when the resolver fails.
   */
  private async searchSettingsOf(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    sources: readonly SupplySource[],
  ): Promise<Applied<SearchSettings>> {
    const resolver = this.settings;
    if (resolver === undefined || sources.length === 0) {
      return applied(DEFAULT_SETTINGS(sources.length));
    }
    const point = { hook: "pre-action", action: "search", name: resolver.name } as const;
    let answer: unknown;
    try {
      answer = await resolver.searchSettings(
        Object.freeze({ call, query: query(), sources: Object.freeze(sources.map(sourceView)) }),
      );
    } catch {
      this.hookFailed(point, call, null, "threw");
      return { kind: "closed", closing: { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") } };
    }
    if (answer === undefined) {
      return applied(DEFAULT_SETTINGS(sources.length));
    }
    const checked = checkSearchSettings(answer, sources.length);
    if (checked === undefined) {
      this.hookFailed(point, call, null, "outside_row");
      return { kind: "closed", closing: { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") } };
    }
    return applied(checked);
  }

  /**
   * A source's search within its deadline (see the file header): at the deadline the call's signal aborts and the
   * source answers `timed_out`, whatever the adapter answers after it. A rule's deadline (`ruled`, OBE-193) replaces
   * the one the call declares.
   */
  private async sendWithin(
    context: SupplyCallContext,
    search: TimedSearchCall,
    request: unknown,
    ruled: number | null = null,
  ): Promise<SearchCallResult> {
    const deadline = new AbortController();
    const signal = AbortSignal.any([context.signal, deadline.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<SearchCallResult>((resolve) => {
      timer = setTimeout(
        () => {
          deadline.abort();
          resolve({ outcome: "timed_out", error: new AppError("SUPPLIER_TIMEOUT"), call: null });
        },
        deadlineOf(search, ruled),
      );
    });
    try {
      return await Promise.race([search.send({ ...context, signal }, request), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One source's answer after the post-action hooks, or the closing of the search. */
  private async searchPostAction(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    source: SupplySource,
    result: SearchCallResult,
    elapsedMs: number,
  ): Promise<Applied<SearchSourceAnswer>> {
    if (result.outcome !== "ok") {
      return applied(
        result.outcome === "empty"
          ? { ...result, source, dropped: 0, elapsedMs }
          : { source, outcome: result.outcome, error: result.error, call: result.call, elapsedMs },
      );
    }
    const bindings = this.handlersAt("search", "post-action");
    if (bindings.length === 0) {
      return applied({ ...result, source, dropped: 0, elapsedMs });
    }
    const view = sourceView(source);
    const given = Object.freeze(result.offers.map(({ offer }) => readOnlyCopy(offer)));
    let current: readonly DeepReadonly<NeutralOffer>[] = given;
    let rules: ReadonlyMap<string, AppliedPriceRule> = new Map();
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), source: view, offers: current });
      const ran = await this.runHandler(binding, call, view, input);
      const checked = checkedOf(ran, (result) => checkSearchPostAction(current, result));
      const closing = this.closingOf(binding, call, view, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value.offers]);
        rules = withAppliedRules(rules, checked.value);
      }
    }
    // Back to the source's offers: the same payload, and the hooks' reading where they changed a price.
    const offers: RankedOffer[] = [];
    let next = 0;
    for (const kept of current) {
      // The check made `current` a subsequence of `given`, so each kept offer is found after the one before it.
      while (next < given.length && given[next]?.supplierOfferRef !== kept.supplierOfferRef) {
        next += 1;
      }
      const original = result.offers[next] as RankedOffer;
      // The source's offer with the hooks' reading: its payload and rank stay. 2026-12-19 (OBE-192): with the price
      // rule a handler applied to it, when one changed its price.
      const priceRule = kept === given[next] ? undefined : priceRuleOf(original.offer, kept, rules);
      offers.push(
        kept === given[next]
          ? original
          : { ...original, offer: asOffer(kept), ...(priceRule === undefined ? {} : { priceRule }) },
      );
      next += 1;
    }
    const dropped = result.offers.length - offers.length;
    return applied(
      offers.length === 0
        ? {
            ...supplementOf(result),
            source,
            outcome: "empty",
            unreadable: result.unreadable,
            call: result.call,
            dropped,
            elapsedMs,
          }
        : { ...result, source, offers, dropped, elapsedMs },
    );
  }

  /** The merged offers after the post-merge hooks, or the closing of the search. */
  private async searchPostMerge(
    call: HookCall,
    query: () => DeepReadonly<SearchQuery>,
    merged: readonly MergedOffer[],
  ): Promise<Applied<readonly MergedOffer[]>> {
    const bindings = this.handlersAt("search", "post-merge");
    if (bindings.length === 0) {
      return applied(merged);
    }
    const sourceViews = new Map<SupplySource, HookSource>();
    const viewOf = (source: SupplySource): HookSource => {
      const known = sourceViews.get(source) ?? sourceView(source);
      sourceViews.set(source, known);
      return known;
    };
    const given: readonly MergedHookOffer[] = Object.freeze(
      merged.map(({ source, offer }) =>
        Object.freeze({ source: viewOf(source), offer: readOnlyCopy(offer) }),
      ),
    );
    let current = given;
    for (const binding of bindings) {
      const input = Object.freeze({ call, query: query(), offers: current });
      const ran = await this.runHandler(binding, call, null, input);
      const checked = checkedOf(ran, (result) => checkPostMerge(current, result));
      const closing = this.closingOf(binding, call, null, checked);
      if (closing !== undefined) {
        return { kind: "closed", closing };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value]);
      }
    }
    const indexOf = new Map(given.map((offer, index) => [offer, index]));
    return applied(current.map((kept) => merged[indexOf.get(kept) as number] as MergedOffer));
  }

  private searchCallOf(source: Pick<SupplySource, "supplier">): TimedSearchCall {
    const { search } = this.directory.adapter(source.supplier) as RegisteredAdapter & EngineCalls;
    if (typeof search?.prepare !== "function" || typeof search.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no search call`);
    }
    return search;
  }

  // ---- Price -----------------------------------------------------------------------------------------------------

  /** Price (and re-price): the source of the offers' rows, its pre-action and post-action hooks. */
  async price(context: PriceCallContext, row: RowSource, query: PriceQuery): Promise<PriceAnswer> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { price } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof price?.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no price call`);
    }
    return await this.pricePoints(
      context,
      source,
      once(() => priceView(query)),
      "price",
      () => price.send(context, query),
    );
  }

  /**
   * The hook points of Price around one call that answers as Price answers: the pre-action point, which may refuse it,
   * then the call, then the post-action point on a `priced` answer's confirmed offers.
   */
  private async pricePoints(
    context: SupplyCallContext,
    source: HookSource,
    queryView: () => PriceRequestView,
    what: string,
    send: () => Promise<PriceAnswer>,
  ): Promise<PriceAnswer> {
    const call = hookCall(context);
    const pre = await this.refusalPoint("price", call, source, () =>
      Object.freeze({ call, source, query: queryView() }),
    );
    if (pre !== undefined) {
      return { outcome: closedPrice(pre.kind), error: pre.error, call: null };
    }

    const result: PriceAnswer = await send();
    if (!isOutcomeOf("price", result?.outcome)) {
      throw new Error(`The ${what} call of ${JSON.stringify(source.supplier)} answered no price outcome`);
    }
    const bindings = this.handlersAt("price", "post-action");
    if (result.outcome !== "priced" || bindings.length === 0) {
      return result;
    }
    const given = Object.freeze(result.pricedOffer.offers.map(({ parsed }) => readOnlyCopy(parsed)));
    let current: readonly DeepReadonly<NeutralOffer>[] = given;
    let rules: ReadonlyMap<string, AppliedPriceRule> = new Map();
    for (const binding of bindings) {
      const input = Object.freeze({ call, source, query: queryView(), offers: current });
      const ran = await this.runHandler(binding, call, source, input);
      const checked = checkedOf(ran, (result) => checkPricePostAction(current, result));
      const closing = this.closingOf(binding, call, source, checked);
      if (closing !== undefined) {
        return { outcome: closedPrice(closing.kind), error: closing.error, call: result.call };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value.offers]);
        rules = withAppliedRules(rules, checked.value);
      }
    }
    if (current.every((offer, index) => offer === given[index])) {
      return result;
    }
    // 2026-12-19 (OBE-192): each changed offer with the price rule a handler applied to it, when one changed its price.
    const pricedOffer: NeutralPricedOffer = {
      ...result.pricedOffer,
      offers: result.pricedOffer.offers.map((offer, index) => {
        const kept = current[index] as DeepReadonly<NeutralOffer>;
        if (kept === given[index]) {
          return offer;
        }
        const priceRule = priceRuleOf(offer.parsed, kept, rules);
        return { ...offer, parsed: asOffer(kept), ...(priceRule === undefined ? {} : { priceRule }) };
      }),
    };
    return { ...result, pricedOffer };
  }

  // ---- Extras ----------------------------------------------------------------------------------------------------

  /**
   * The extras catalogue of a priced offer (OBE-130): the source of the priced offer's row, the hook points of Price
   * around the adapter's catalogue call, as Price runs them (see the file header).
   */
  async extrasCatalogue(
    context: PriceCallContext,
    row: RowSource,
    query: ExtrasCatalogueQuery,
  ): Promise<PriceAnswer> {
    const { source, call: extras } = this.extrasCallOf(row);
    const view = once(() =>
      priceView({
        offers: query.offers,
        body: {},
        include: [],
        forceClass: query.forceClass,
        ...(query.minorUnits === undefined ? {} : { minorUnits: query.minorUnits }),
      }),
    );
    return await this.pricePoints(context, source, view, "extras catalogue", () =>
      extras.catalogue(context, query),
    );
  }

  /**
   * The price with selections (OBE-130): the source of the base priced offer's row, the pre-action point of Price,
   * which may refuse it, and the adapter's call (see the file header).
   */
  async priceWithExtras(
    context: PriceCallContext,
    row: RowSource,
    query: ExtrasPriceQuery,
  ): Promise<ExtrasPriceAnswer> {
    const { source, call: extras } = this.extrasCallOf(row);
    const call = hookCall(context);
    const pre = await this.refusalPoint("price", call, source, () =>
      Object.freeze({
        call,
        source,
        query: priceView({
          offers: query.offers,
          body: { travelers: [...query.travelers], fareRules: query.fareRules },
          include: [],
          forceClass: query.forceClass,
        }),
      }),
    );
    if (pre !== undefined) {
      return { outcome: closedPrice(pre.kind), error: pre.error, pricingError: pre.error, call: null };
    }
    const result = await extras.price(context, query);
    if (!isOutcomeOf("price", result?.outcome)) {
      throw new Error(
        `The extras price call of ${JSON.stringify(source.supplier)} answered no price outcome`,
      );
    }
    return result;
  }

  /** The row's source and its adapter's extras call; a plain `Error` for a source that sells none, or without the call. */
  private extrasCallOf(row: RowSource): { readonly source: HookSource; readonly call: ExtrasCall } {
    const { source, adapter } = routeByRow(this.directory, row);
    if (!sellsExtras(adapter.capabilities)) {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} declares no extras`);
    }
    const { extras } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof extras?.catalogue !== "function" || typeof extras.price !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no extras call`);
    }
    return { source, call: extras };
  }

  // ---- Upsell ----------------------------------------------------------------------------------------------------

  /** The capability declaration of the row's source (`unknown-source-refused` for a row without a known one). */
  capabilitiesOf(row: RowSource): SupplierCapabilities {
    return routeByRow(this.directory, row).adapter.capabilities;
  }

  /** The upsell's pure `prepare` on the adapter of the row's source (see the file header). */
  prepareUpsell(row: RowSource, query: UpsellQuery): UpsellPreparation<unknown> {
    return this.upsellCallOf(row).call.prepare(query);
  }

  /**
   * Upsell: the source of the base offer's row, the hooks of Price around the adapter's `send` of the prepared
   * request, and a failing hook fails it closed as it fails Price (see the file header).
   */
  async upsell(
    context: SupplyCallContext,
    row: RowSource,
    query: UpsellQuery,
    request: unknown,
  ): Promise<UpsellAnswer> {
    const { source, call: upsell } = this.upsellCallOf(row);
    const call = hookCall(context);
    const queryView = once(() => upsellView(query));

    const pre = await this.refusalPoint("price", call, source, () =>
      Object.freeze({ call, source, query: queryView() }),
    );
    if (pre !== undefined) {
      return { outcome: closedPrice(pre.kind), error: pre.error, call: null };
    }

    const result: UpsellAnswer = await upsell.send(context, request);
    if (!isOutcomeOf("price", result?.outcome)) {
      throw new Error(`The upsell call of ${JSON.stringify(source.supplier)} answered no price outcome`);
    }
    const bindings = this.handlersAt("price", "post-action");
    if (result.outcome !== "priced" || bindings.length === 0) {
      return result;
    }
    const given = Object.freeze(result.offers.map(({ offer }) => readOnlyCopy(offer)));
    let current: readonly DeepReadonly<NeutralOffer>[] = given;
    let rules: ReadonlyMap<string, AppliedPriceRule> = new Map();
    for (const binding of bindings) {
      const input = Object.freeze({ call, source, query: queryView(), offers: current });
      const ran = await this.runHandler(binding, call, source, input);
      const checked = checkedOf(ran, (answer) => checkPricePostAction(current, answer));
      const closing = this.closingOf(binding, call, source, checked);
      if (closing !== undefined) {
        return { outcome: closedPrice(closing.kind), error: closing.error, call: result.call };
      }
      if (checked?.kind === "changed") {
        current = Object.freeze([...checked.value.offers]);
        rules = withAppliedRules(rules, checked.value);
      }
    }
    if (current.every((offer, index) => offer === given[index])) {
      return result;
    }
    // The source's offers with the hooks' reading: each keeps its payload and rank. 2026-12-19 (OBE-192): with the
    // price rule a handler applied to it, when one changed its price.
    const offers = result.offers.map((offer, index) => {
      const kept = current[index] as DeepReadonly<NeutralOffer>;
      if (kept === given[index]) {
        return offer;
      }
      const priceRule = priceRuleOf(offer.offer, kept, rules);
      return { ...offer, offer: asOffer(kept), ...(priceRule === undefined ? {} : { priceRule }) };
    });
    return { ...result, offers };
  }

  /** The row's source and its adapter's upsell call; a plain `Error` without the capability or the call. */
  private upsellCallOf(row: RowSource): { readonly source: HookSource; readonly call: UpsellCall<unknown> } {
    const { source, adapter } = routeByRow(this.directory, row);
    if (adapter.capabilities.upsell !== true) {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} declares no upsell`);
    }
    const { upsell } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof upsell?.prepare !== "function" || typeof upsell.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no upsell call`);
    }
    return { source, call: upsell };
  }

  // ---- Create order ----------------------------------------------------------------------------------------------

  /**
   * Where the source of the priced offer's row places the tenant's new orders (OBE-128): the adapter's `placement`,
   * asked before the claim, with no hook (see the file header). A plain `Error` for an adapter without the call.
   */
  async orderPlacement(context: SupplyCallContext, row: RowSource): Promise<OrderPlacement> {
    const { createOrder } = this.createOrderCallOf(row);
    return await createOrder.placement(context);
  }

  /**
   * Create order (OBE-128): the source of the booking's row, the action's pre-action point, which may refuse it, and
   * the adapter's `send`, or its airline-card extension with `card` (see the file header). A refusal or a failing hook
   * closes it `not_sent` with no call. A plain `Error` for an adapter without the call or a card for an adapter without
   * the extension (both before any hook or call). After the pre-action point nothing throws (OBE-218): a throw of the
   * call or an answer outside Create order's outcomes is `unknown` (`createOrderUnknown`).
   */
  async createOrder(
    context: CreateOrderContext,
    row: RowSource,
    query: CreateOrderQuery,
    card?: OrderAirlineCard,
  ): Promise<CreateOrderCallResult> {
    const { source, createOrder } = this.createOrderCallOf(row);
    const withCard = createOrder.sendWithAirlineCard;
    if (card !== undefined && typeof withCard !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} takes no airline card`);
    }
    const action = "createOrder" as const;
    const call = hookCall(context);
    const closing = await this.refusalPoint(action, call, source, () =>
      Object.freeze({ call, action, source, request: createOrderView(query) }),
    );
    if (closing !== undefined) {
      const outcome = closedOutcome(action, closing.kind);
      if (outcome !== "not_sent") {
        throw new Error(`A closed create order answers not_sent, not ${outcome}`);
      }
      return { outcome, error: closing.error, call: null };
    }
    // After the pre-action point the order may have left (OBE-218, the owner's pick 1B; OADR-0003 point 9): a throw of
    // the adapter's call and an answer outside the four outcomes prove nothing, so they are `unknown`, never a throw.
    let answer: CreateOrderCallResult;
    try {
      answer =
        card === undefined || withCard === undefined
          ? await createOrder.send(context, query)
          : await withCard.call(createOrder, context, query, card);
    } catch (error) {
      return this.createOrderUnknown(source, "threw", error);
    }
    if (!isOutcomeOf(action, (answer as Partial<CreateOrderCallResult> | null | undefined)?.outcome)) {
      return this.createOrderUnknown(source, "outside_row");
    }
    return answer;
  }

  /**
   * The `unknown` answer of a Create order whose call threw or answered outside its outcomes (OBE-218; see the file
   * header): `502 SUPPLIER_ERROR` with no cause and no call record, and one error event CREATE_ORDER_UNKNOWN_EVENT with
   * the source's supplier and the error's name only, never its message, the answer or the query.
   */
  private createOrderUnknown(
    source: HookSource,
    failure: CreateOrderUnknownFailure,
    error?: unknown,
  ): CreateOrderCallResult {
    this.logger.error(
      {
        source: source.supplier,
        failure,
        errorName: failure === "threw" ? errorNameOf(error) : null,
      },
      CREATE_ORDER_UNKNOWN_EVENT,
    );
    return { outcome: "unknown", error: new AppError("SUPPLIER_ERROR"), call: null };
  }

  /** The source of the row and its adapter's Create order call; a plain `Error` for an adapter without it. */
  private createOrderCallOf(row: RowSource): {
    readonly source: HookSource;
    readonly createOrder: CreateOrderCall & AirlineCardOrderExtension;
  } {
    const { source, adapter } = routeByRow(this.directory, row);
    const { createOrder } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof createOrder?.send !== "function" || typeof createOrder.placement !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no create order call`);
    }
    return { source, createOrder };
  }

  // ---- Check payable ---------------------------------------------------------------------------------------------

  /**
   * Check payable (OBE-142): the source of the booking's row, its observing hooks and the adapter's call (see the file
   * header). A plain `Error` for an adapter without the call, or an answer outside Check payable's outcomes.
   */
  async checkPayable(
    context: CheckPayableContext,
    row: RowSource,
    query: CheckPayableQuery,
  ): Promise<CheckPayableCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { checkPayable } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof checkPayable?.check !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no check payable call`);
    }
    const action = "checkPayable" as const;
    const call = hookCall(context);
    const requestView = once(() => checkPayableView(query));
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await checkPayable.check(context, query);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The check payable call of ${JSON.stringify(source.supplier)} answered no checkPayable outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Request ticketing -----------------------------------------------------------------------------------------

  /**
   * Request ticketing (OBE-132): the source of the booking's row, its observing hooks and the adapter's call (see the
   * file header). A plain `Error` for an adapter without the call, or an answer outside Request ticketing's outcomes.
   */
  async requestTicketing(
    context: RequestTicketingContext,
    row: RowSource,
    query: RequestTicketingQuery,
  ): Promise<RequestTicketingCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { requestTicketing } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof requestTicketing?.request !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no request ticketing call`);
    }
    const action = "requestTicketing" as const;
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(query) as DeepReadonly<BookingRequest>);
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await requestTicketing.request(context, query);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The request ticketing call of ${JSON.stringify(source.supplier)} answered no requestTicketing outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Read order ------------------------------------------------------------------------------------------------

  /** Read order: the source of the booking's row, its observing hooks and the adapter's Read order call. */
  async readOrder(
    context: ReadOrderContext,
    row: RowSource,
    query: ReadOrderQuery,
  ): Promise<ReadOrderCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { readOrder } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof readOrder?.read !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no read order call`);
    }
    const action = "readOrder" as const;
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(query) as DeepReadonly<BookingRequest>);
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await readOrder.read(context, query);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The read order call of ${JSON.stringify(source.supplier)} answered no readOrder outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Cancel or release -----------------------------------------------------------------------------------------

  /** Cancel or release: the source of the booking's row, its observing hooks and the adapter's call (OBE-136). */
  async cancelOrRelease(
    context: CancelOrReleaseContext,
    row: RowSource,
    query: CancelOrReleaseQuery,
  ): Promise<CancelOrReleaseCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { cancelOrRelease } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof cancelOrRelease?.cancel !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no cancel or release call`);
    }
    const action = "cancelOrRelease" as const;
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(query) as DeepReadonly<BookingRequest>);
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await cancelOrRelease.cancel(context, query);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The cancel or release call of ${JSON.stringify(source.supplier)} answered no cancelOrRelease outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Update order ----------------------------------------------------------------------------------------------

  /**
   * Update order (OBE-137): the source of the booking's row, its observing hooks and the adapter's call (see the file
   * header). A plain `Error` for a source that declares no update (its caller asks `capabilitiesOf` first), an adapter
   * without the call, or an answer outside Update order's outcomes.
   */
  async updateOrder(
    context: UpdateOrderContext,
    row: RowSource,
    query: UpdateOrderQuery,
  ): Promise<UpdateOrderCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    if (adapter.capabilities.updateOrder !== true) {
      throw new Error(`The source of ${JSON.stringify(source.supplier)} declares no update of an order`);
    }
    const { updateOrder } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof updateOrder?.update !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no update order call`);
    }
    const action = "updateOrder" as const;
    const call = hookCall(context);
    const requestView = once(() => updateOrderView(query));
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await updateOrder.update(context, query);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The update order call of ${JSON.stringify(source.supplier)} answered no updateOrder outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Find order ------------------------------------------------------------------------------------------------

  /**
   * Find order: the source of the booking's row and the adapter's Find order call, with no hook (see the file header).
   * A plain `Error` for a source declared `none` (its caller asks `capabilitiesOf` first), an adapter without the call,
   * or an answer outside Find order's outcomes.
   */
  async findOrder(
    context: FindOrderContext,
    row: RowSource,
    query: FindOrderQuery,
  ): Promise<FindOrderCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    if (adapter.capabilities.findOrder === "none") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} declares no find order`);
    }
    const { findOrder } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof findOrder?.find !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no find order call`);
    }
    const answer = await findOrder.find(context, query);
    if (!isOutcomeOf("findOrder", answer?.outcome)) {
      throw new Error(
        `The find order call of ${JSON.stringify(source.supplier)} answered no findOrder outcome`,
      );
    }
    return answer;
  }

  // ---- Card-fee quote --------------------------------------------------------------------------------------------

  /**
   * The card-fee quote: the source of the priced offer's row and the adapter's call, with no hook (see the file
   * header). A plain `Error` for a source that declares no card-fee quote (its caller asks `capabilitiesOf` first), an
   * adapter without the call, or an answer outside Price's outcomes.
   */
  async quoteCardFee(
    context: SupplyCallContext,
    row: RowSource,
    query: CardFeeQuery,
  ): Promise<CardFeeQuoteCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    if (adapter.capabilities.cardFeeQuote !== true) {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} declares no card-fee quote`);
    }
    const { cardFeeQuote } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof cardFeeQuote?.send !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no card-fee quote call`);
    }
    const answer = await cardFeeQuote.send(context, query);
    if (!isOutcomeOf("price", answer?.outcome)) {
      throw new Error(
        `The card-fee quote call of ${JSON.stringify(source.supplier)} answered no price outcome`,
      );
    }
    return answer;
  }

  // ---- Service request -------------------------------------------------------------------------------------------

  /**
   * The service request (OBE-139): the source of the booking's row, its observing hooks and the adapter's call. A plain
   * `Error`, before any hook or call, for a kind the declaration does not serve, a step other than `quote` and `submit`
   * and an adapter without the call;
   * and for an answer outside the row's set or one the query's step may not give (see the file header).
   */
  async serviceRequest(
    context: ServiceRequestContext,
    row: RowSource,
    query: ServiceRequestQuery,
  ): Promise<ServiceRequestCallResult> {
    const { source, adapter } = routeByRow(this.directory, row);
    const { kind, step } = query;
    if (!(SERVICE_REQUEST_STEPS as readonly unknown[]).includes(step)) {
      throw new Error(`A service request has no step ${String(step)}`);
    }
    const mode = (SERVICE_REQUEST_KINDS as readonly string[]).includes(kind)
      ? adapter.capabilities.servicing[kind]
      : undefined;
    if (mode !== "api" && mode !== "request") {
      throw new Error(
        `The adapter of ${JSON.stringify(source.supplier)} declares no ${String(kind)} request`,
      );
    }
    const { serviceRequest } = adapter as RegisteredAdapter & EngineCalls;
    if (typeof serviceRequest?.ask !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no service request call`);
    }
    const action = "serviceRequest" as const;
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(query) as DeepReadonly<BookingRequest>);
    await this.observe(action, "pre-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView() }),
    );
    const answer = await serviceRequest.ask(context, query);
    if (!isOutcomeOf(action, answer?.outcome) || !STEP_OUTCOMES[step].includes(answer.outcome)) {
      throw new Error(
        `The service request call of ${JSON.stringify(source.supplier)} answered no ${String(step)} outcome`,
      );
    }
    await this.observe(action, "post-action", call, source, () =>
      Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
    );
    return answer;
  }

  // ---- Notification ----------------------------------------------------------------------------------------------

  /**
   * A notification (OBE-139): the adapter of `source` reads `message` into its trigger, the caller's look-up finds the
   * booking it names, and the engine's only reaction is Read order of that booking, through the caller's `readOrder`.
   * A message read into no trigger, or naming no booking of the source, is dropped and counted (see the file header).
   */
  async notification<B extends NotifiedBooking>(
    context: NotificationContext,
    source: RowSource,
    message: unknown,
    bookings: NotificationBookings<B>,
  ): Promise<NotificationAnswer> {
    const routed = routeByRow(this.directory, source);
    const { notification } = routed.adapter as RegisteredAdapter & EngineCalls;
    if (typeof notification?.read !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(routed.source.supplier)} has no notification call`);
    }
    const trigger = triggerOf(notification.read(message));
    if (trigger === undefined) {
      return this.dropNotification(context, routed.source, "unreadable");
    }
    const booking = await bookings.find(trigger);
    if (booking === undefined || booking.row.supplier !== routed.source.supplier) {
      return this.dropNotification(context, routed.source, "unknown_booking");
    }
    await bookings.readOrder(booking);
    return { kind: "read", bookingId: booking.bookingId };
  }

  /** Drops a notification: one warning event with the source's count of that reason and ids, nothing of the message. */
  private dropNotification(
    context: NotificationContext,
    source: HookSource,
    reason: NotificationDropReason,
  ): NotificationAnswer {
    const key = `${source.supplier}\u0000${reason}`;
    const dropped = (this.dropped.get(key) ?? 0) + 1;
    this.dropped.set(key, dropped);
    this.logger.warn(
      {
        source: source.supplier,
        supplyId: source.supplyId,
        reason,
        dropped,
        operation: context.operation,
        requestId: context.requestId,
      },
      NOTIFICATION_DROPPED_EVENT,
    );
    return { kind: "dropped", reason };
  }

  // ---- Booking actions -------------------------------------------------------------------------------------------

  /** A booking action: the source of the booking's row, the action's hook points and the adapter's step. */
  async run<A extends BookingAction>(
    action: A,
    context: SupplyCallContext,
    row: RowSource,
    request: BookingRequest,
  ): Promise<BookingAnswer<A>> {
    const { source, adapter } = routeByRow(this.directory, row);
    const step = (adapter as RegisteredAdapter & EngineCalls).steps?.[action];
    if (typeof step !== "function") {
      throw new Error(`The adapter of ${JSON.stringify(source.supplier)} has no step for ${action}`);
    }
    const policy = ACTION_POLICIES[action];
    const call = hookCall(context);
    const requestView = once(() => readOnlyCopy(request));

    if (policy.hooks["pre-action"] === "refuse") {
      const closing = await this.refusalPoint(action as "createOrder", call, source, () =>
        Object.freeze({ call, action, source, request: requestView() }),
      );
      if (closing !== undefined) {
        return { outcome: closedOutcome(action, closing.kind), error: closing.error };
      }
    } else if (policy.hooks["pre-action"] === "observe") {
      await this.observe(action, "pre-action", call, source, () =>
        Object.freeze({ call, action, source, request: requestView() }),
      );
    }

    const answer = await step(context, request);
    if (!isOutcomeOf(action, answer?.outcome)) {
      throw new Error(
        `The ${action} step of ${JSON.stringify(source.supplier)} answered no ${action} outcome`,
      );
    }

    if (policy.hooks["post-action"] === "observe") {
      await this.observe(action, "post-action", call, source, () =>
        Object.freeze({ call, action, source, request: requestView(), outcome: answer.outcome }),
      );
    }
    return answer;
  }

  // ---- Hook points -----------------------------------------------------------------------------------------------

  /** A pre-action point that may refuse only (Price, Create order): the closing, or `undefined` to go on. */
  private async refusalPoint(
    action: "price" | "createOrder",
    call: HookCall,
    source: HookSource,
    input: () => object,
  ): Promise<Closing | undefined> {
    for (const binding of this.handlersAt(action, "pre-action")) {
      const ran = await this.runHandler(binding, call, source, input());
      const closing = this.closingOf(binding, call, source, checkedOf(ran, checkRefusal));
      if (closing !== undefined) {
        return closing;
      }
    }
    return undefined;
  }

  /** An observing point: every handler runs with the read-only input; what it returns is never read. */
  private async observe(
    action: SupplyAction,
    hook: Hook,
    call: HookCall,
    source: HookSource,
    input: () => object,
  ): Promise<void> {
    for (const binding of this.handlersAt(action, hook)) {
      await this.runHandler(binding, call, source, input());
    }
  }

  /** Runs one handler; a handler that throws is logged as a failing hook. */
  private async runHandler(
    binding: HookBinding,
    call: HookCall,
    source: HookSource | null,
    input: object,
  ): Promise<Ran> {
    try {
      // Each binding's input type is its point's; the callers build the input of the binding's point.
      const result: unknown = await (binding.run as unknown as (input: object) => unknown)(input);
      return { kind: "ran", result };
    } catch {
      this.hookFailed(binding, call, source, "threw");
      return { kind: "threw" };
    }
  }

  /**
   * What a handler's checked result does: `undefined` to go on (no change, or a change the caller applies), or the
   * closing of the action (a refusal; a handler that threw, `checked` undefined, or answered outside its row).
   */
  private closingOf(
    binding: HookBinding,
    call: HookCall,
    source: HookSource | null,
    checked: Checked<unknown> | undefined,
  ): Closing | undefined {
    if (checked === undefined) {
      return { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") };
    }
    if (checked.kind === "refused") {
      return { kind: "refused", error: checked.error };
    }
    if (checked.kind === "outside_row") {
      this.hookFailed(binding, call, source, "outside_row");
      return { kind: "failed", error: new AppError("SERVICE_UNAVAILABLE") };
    }
    return undefined;
  }

  /**
   * The one error event of a failing hook: ids and names only (see the file header). 2026-12-08 (OBE-193): also of a
   * failing settings resolver, named as a handler at the pre-action point of Search.
   */
  private hookFailed(
    binding: Pick<HookBinding, "hook" | "action" | "name">,
    call: HookCall,
    source: HookSource | null,
    failure: HookFailure,
  ): void {
    this.logger.error(
      {
        hook: binding.hook,
        action: binding.action,
        source: source?.supplier ?? null,
        supplyId: source?.supplyId ?? null,
        handler: binding.name,
        failure,
        closed: ACTION_POLICIES[binding.action].onHookFailure === "fail_closed",
        tenantId: call.tenantId,
        environment: call.environment,
        operation: call.operation,
      },
      HOOK_FAILED_EVENT,
    );
  }
}

/** The outcome of the table's "Closed as" for `action` (actions.ts). */
function closedOutcome<A extends SupplyAction>(action: A, kind: Closing["kind"]): OutcomeOf<A> {
  const { closedAs } = ACTION_POLICIES[action];
  if (closedAs === null) {
    throw new Error(`No hook closes ${action}`);
  }
  return closedAs[kind];
}

/**
 * A search refused or failed closed: every source of the registry answers the table's outcome (`failed`) with the
 * closing's error and the call record of its call, if it was called; no offer is served.
 */
function closedSearch(
  sources: readonly SupplySource[],
  closing: Closing,
  calls: ReadonlyMap<SupplySource, SupplyCallRecord | null>,
): SearchAnswer {
  const outcome = closedOutcome("search", closing.kind);
  if (outcome !== "failed" && outcome !== "timed_out") {
    throw new Error(`A closed search answers failed, not ${outcome}`);
  }
  return {
    kind: "searched",
    sources: sources.map((source) => ({
      source,
      outcome,
      error: closing.error,
      call: calls.get(source) ?? null,
    })),
    offers: [],
  };
}

/** True for a deadline in a resolver's answer (OBE-193): a finite number of milliseconds above 0. */
const isDeadline = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** True for a deadline the engine applies: one of `isDeadline` that a timer keeps, at most MAX_SEARCH_DEADLINE_MS. */
const isTimerDeadline = (value: unknown): value is number =>
  isDeadline(value) && value <= MAX_SEARCH_DEADLINE_MS;

/**
 * The deadline of a source's search: a rule's (`ruled`, OBE-193), else the one its search call declares, else
 * DEFAULT_SEARCH_DEADLINE_MS; one above MAX_SEARCH_DEADLINE_MS counts as none (FIX-W88-ENGINE-DEADLINE).
 */
function deadlineOf(search: TimedSearchCall, ruled: number | null = null): number {
  if (isTimerDeadline(ruled)) {
    return ruled;
  }
  const declared = search.deadlineMs;
  return isTimerDeadline(declared) ? declared : DEFAULT_SEARCH_DEADLINE_MS;
}

/**
 * A resolver's answer as the engine applies it (OBE-193), or `undefined` when it is outside its shape: a list of
 * `count` deadlines, each `null` or a positive number of milliseconds, and the merge's settings as an object. The merge
 * checks the settings' values itself (merge.ts).
 */
function checkSearchSettings(answer: unknown, count: number): SearchSettings | undefined {
  try {
    if (typeof answer !== "object" || answer === null) {
      return undefined;
    }
    const { deadlines, merge } = answer as { readonly deadlines?: unknown; readonly merge?: unknown };
    if (
      !Array.isArray(deadlines) ||
      deadlines.length !== count ||
      !deadlines.every((deadline) => deadline === null || isDeadline(deadline)) ||
      typeof merge !== "object" ||
      merge === null
    ) {
      return undefined;
    }
    const given = merge as MergeSettings;
    const settings: MergeSettings = Object.freeze({
      shares: given.shares,
      preferredSource: given.preferredSource,
      minimumSaving: given.minimumSaving,
    });
    if (settings.preferredSource !== null && typeof settings.preferredSource !== "string") {
      return undefined;
    }
    // The merge refuses a share rule or a minimum saving it does not know with a plain `Error`: asked here with no
    // source, so such an answer closes the search as outside its shape instead of failing it unlogged at post-merge.
    mergeOffers([], { limit: 0, currency: "" }, settings);
    return Object.freeze({
      deadlines: Object.freeze([...(deadlines as (number | null)[])]),
      merge: settings,
    });
  } catch {
    // A getter that throws while the engine reads the answer, or settings the merge refuses.
    return undefined;
  }
}

/** The supplement of a source's answer (SearchSupplement), as the adapter gave it. */
function supplementOf(result: SearchCallResult): SearchSupplement {
  const { dictionaries, warnings, oneWayCombinations } = result as SearchCallResult & SearchSupplement;
  return {
    ...(dictionaries === undefined ? {} : { dictionaries }),
    ...(warnings === undefined ? {} : { warnings }),
    ...(oneWayCombinations === undefined ? {} : { oneWayCombinations }),
  };
}

/** True for a source's answer that came: `ok` or `empty`. */
export function answered(
  answer: SearchSourceAnswer,
): answer is Extract<SearchSourceAnswer, { outcome: "ok" | "empty" }> {
  return answer.outcome === "ok" || answer.outcome === "empty";
}

/**
 * The failure rule of a search (see the file header): `undefined` when a called source answered (`ok` or `empty`);
 * else the error of the first source in the registry's order that failed or timed out, or `424
 * SUPPLIER_NOT_CONFIGURED` when no source was called.
 */
export function searchFailureOf(sources: readonly SearchSourceAnswer[]): AppError | undefined {
  if (sources.some(answered)) {
    return undefined;
  }
  for (const answer of sources) {
    if (answer.outcome === "failed" || answer.outcome === "timed_out") {
      return answer.error;
    }
  }
  return new AppError("SUPPLIER_NOT_CONFIGURED");
}

/** The outcome of a closed Price: the table never closes it as `priced`. */
function closedPrice(kind: Closing["kind"]): Exclude<OutcomeOf<"price">, "priced"> {
  const outcome = closedOutcome("price", kind);
  if (outcome === "priced") {
    throw new Error("A closed price answers no offer");
  }
  return outcome;
}

/**
 * The trigger an adapter read, as the engine hands it on (OBE-139): a new frozen object with its reference alone, so
 * nothing else the adapter's reading held reaches the caller; `undefined` when it read none (no object, or no reference
 * that is a non-empty string).
 */
function triggerOf(read: unknown): NotificationTrigger | undefined {
  if (typeof read !== "object" || read === null) {
    return undefined;
  }
  const { reference } = read as { readonly reference?: unknown };
  return typeof reference === "string" && reference !== "" ? Object.freeze({ reference }) : undefined;
}
