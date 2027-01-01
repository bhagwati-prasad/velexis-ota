// The supplier adapter interface (multi-supplier plan §4.2; ADR-0030 item 1; OADR-0019 items 1 and 6; OBE-110). An
// adapter implements it for one supplier: it builds the supplier's requests, reads the answers into neutral objects,
// classifies its own failures into the outcomes of outcomes.ts, redacts what it stores, and declares its capabilities.
// The engine (OBE-114) calls it; business code never does.
//
// Two parts:
// - The pure readers (`SupplierReaders`) of a stored offer and a stored priced offer: no I/O, no clock, no injection,
//   so the look-up from a row's supplier to its reader (OBE-118) works anywhere a row is read.
// - The calls, one member per action: Search, with its pure `prepare` step (a prepared request, `skipped` with a
//   reason, or a request problem) and `send`; and Price. The booking actions get their members in phase E (plan §6).
//
// 2026-11-29 (OBE-134; plan key E3-11): Read order joins the calls, for the booking sync and the refreshes: `read`
// answers `order` with the neutral order of orders.ts, already redacted, and whether the supplier cancelled it;
// `not_found` when the supplier no longer has the order; `unavailable` for any other failure, with the public error
// and, when the supplier's rate limit refused the read, how long until it lets one through. And the readers gain the
// reader of a booking's stored order snapshot (`bookings.order_snapshot`), which src/supply/readers/ looks up by the
// booking's supplier. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where
// the owner may change it: the names `ReadOrderCall` and its `read`, `ReadOrderContext` with `bookingId` and
// `priority`, `ReadOrderQuery` and its members, `ReadOrderCallResult` with `cancelled`, `bags`, `fareRules` and
// `retryAfterMs`, `StoredOrderReader` with `readOffers` and `orderRefOf`, `StoredOrderOffer`, and the readers' member
// `order`. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
//
// 2026-11-30 (OBE-121; plan key E2-14): Upsell joins the calls, as an optional member: an adapter whose declaration
// says `upsell: true` (capabilities.ts) has it, and only such an adapter's upsell call is ever made. Like Search it
// has a pure `prepare` step, which builds the supplier's request from the offers to upsell and the card hints, or
// answers the request's problem, so that the caller keys its stored upsell by the request and answers a problem
// before anything is sent; and `send`, which sends the prepared request and answers an outcome of the row "Price,
// extras" of plan §4.1 (no outcome is added): `priced` with the readable offers of the answer, in its order, each
// with its rank (none when the source has no other fare family), and `sold_out`, `refused` or `unavailable` with the
// public error. Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the
// owner may change it: the names `UpsellCall`, `UpsellQuery` (the offers as Price takes them, and the card hints),
// `UpsellPreparation`, `UpsellRequestProblem` (today's problem of shopping/upsell.service.ts, moved), `UpsoldOffer`
// and `UpsellCallResult`, the member `upsell`, optional, and `priced` as the outcome of an upsell answer that came,
// with or without offers. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
//
// 2026-11-30 (OBE-136; plan key E3-13): Cancel or release joins the calls, for bookings.cancel, console.bookings.cancel
// and nothing else: `cancel` sends the cancellation of a booking's order (an order without a ticket is released, a
// ticket of the day is voided, as the supplier does it) and answers one of the six outcomes of the row "Cancel or
// release" of plan §4.1, the six kinds of the cancellation's `DeleteOutcome` before the engine: `cancelled`, with its
// call record; `order_not_found` (the supplier no longer has the order), `refused` (a business refusal), and
// `version_conflict`, `not_sent` (proof that nothing left the process, or a refusal before any processing) and
// `unknown` (the order may be cancelled), each with the public error the caller answers. Whether a cancellation is
// sent at all is not the call's: the flow asks the declaration's row "Cancel, void, refund, change" first
// (bookings/cancellation-mode.ts). Proposed (lead), made after the owner's go for wave 77 and named in the wave's
// report, where the owner may change it: the names `CancelOrReleaseCall` and its `cancel`, `CancelOrReleaseContext`
// with `bookingId`, `CancelOrReleaseQuery` and its members (the order's reference and offices, as Read order takes
// them), `CancelOrReleaseCallResult` with the public error of every outcome but `cancelled`, and the member
// `cancelOrRelease`. 2026-12-01: accepted with the owner's go for wave 78.
//
// 2026-12-01 (OBE-135; plan key E3-12): Find order joins the calls, as an optional member: an adapter whose
// declaration's `findOrder` (capabilities.ts) is not `none` has it, and only such an adapter's call is ever made; a
// source declared `none` is never searched, and a lost answer of it goes to staff (plan §4.10). `find` looks for the
// booking's order either after a lost answer to Create order (`search`: the way the declaration says, with the
// booking's queue, lead last name, the time the order was sent and the attempt) or by the record locator that staff
// give (`record_locator`). It answers `found` only with an order that carries the booking's reference (in the source's
// own way, as the order request wrote it), redacted as Read order answers it; `absent` only after a complete search, with
// why (`no_order` with the supplier's answer as the public error, `other_office`, `no_remark`); and `incomplete`
// otherwise, with the gap, the public error, whether only transient failures left it so, and its counts. A search by
// queue also answers how many entries the queue holds (`queueEntries`). Proposed (lead), made after the owner's go for
// wave 77 and named in the wave's report, where the owner may change it: the names `FindOrderCall` and its `find`,
// `FindOrderContext`, `FindOrderQuery` with `reference`, `queuingOfficeId` and `where`, `FindOrderWhere` and its two
// kinds and members, FIND_ORDER_GAPS (today's gaps of the reconciliation, moved), FIND_ORDER_ABSENCES,
// `FindOrderCallResult` with `reason`, `error`, `gap`, `transient`, `candidates`, `read`, `unreadable` and
// `queueEntries`, and the member `findOrder`, optional. 2026-12-01: accepted with the owner's go for wave 78.
//
// 2026-12-01 (OBE-130; plan §4.1, the row "Price, extras", §4.2, the capability "Extras", and §4.11): the extras join
// the calls, as an optional member: an adapter whose declaration's `extras` (capabilities.ts) sells bags or seats
// before booking has it, and only such an adapter's calls are ever made; a source that declares neither gets no extras
// step (no adapter call, no call log row), and a selection for its offer is `422 ANCILLARY_NOT_AVAILABLE`. Two calls:
// `catalogue`, the extras catalogue of a priced offer (its offers as Price takes them), which answers as Price answers
// (`priced` with the answer that holds the catalogue, which the priced-offer reader reads; `sold_out`, `refused` or
// `unavailable` with the public error); and `price`, the price with selections: the base priced offer's confirmed
// offers with the selected extras, the travellers entered so far and `fareRules`, which answers `priced` with the
// answer to store (redacted, read by the base priced offer's reader) and the request as it was sent (redacted), or
// `sold_out`, `refused` or `unavailable` with the public error of the extras step (a selection the source refused is
// `422 ANCILLARY_NOT_AVAILABLE`, `refused`) and the error as Price would answer the same failure (`pricingError`), which
// a re-price answers in its own operation's codes. Proposed (lead), made after the owner's go for wave 78 and named in
// the wave's report, where the owner may change it: the names `ExtrasCall` and its `catalogue` and `price`,
// `ExtrasCatalogueQuery`, `ExtrasPriceQuery`, `SelectedExtra` and their members, `ExtrasPriceCallResult` with
// `response`, `storedRequest` and `pricingError`, the member `extras`, optional, and a source that sells extras as one
// whose declaration has bags or seats. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-01 (OBE-131; plan §4.1, the row "Price, extras", and §4.2, plan key E3-08): the card-fee quote joins the
// calls, as an optional member: an adapter whose declaration says `cardFeeQuote: true` (capabilities.ts) has it, and
// only such an adapter's call is ever made; a source without it gets no call, and the card fee of a payment for its
// priced offer has a supplier fee of zero (payments/card-fees.ts). `send` asks the source's fee for a card brand (and
// BIN, when known) on a priced offer's confirmed offers, each sent as the stored pricing answer holds it with the grand
// total it was priced at, and answers an outcome of the row "Price, extras" of plan §4.1 (no outcome is added):
// `priced` with the fee of the brand for those offers, in the priced offer's currency and minor units (zero when the
// source lists none for the brand); `refused` when the answer shows that a fare moved since pricing, with the error the
// caller answers (`409 PRICE_CHANGED`), or for any other refusal; `sold_out` and `unavailable` (an answer whose fee
// cannot be read among them) with the public error. Proposed (lead), made after the owner's go for wave 78 and named
// in the wave's report, where the owner may change it: the names `CardFeeQuoteCall` and its `send`, `CardFeeQuery`
// with `offers`, `card`, `currency`, `minorUnits` and `forceClass`, `CardFeeOffer` with `grandTotal`, `CardFeeHint`,
// `CardFeeQuoteCallResult` with `fee`, the member `cardFeeQuote`, optional, and a moved fare as `refused`. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// 2026-12-01 (OBE-139; plan key E3-16): two optional members join the calls; no business code calls them yet.
//   - The service request (`serviceRequest`): `ask` asks the source for a void, a refund or a change of a booking's
//     order (the operations of the row "Cancel, void, refund, change" of capabilities.ts but `cancel`, which is Cancel
//     or release). A quote (`quote`) changes nothing at the source and answers `quoted` with the amount, or `refused`;
//     the request itself (`submit`), which its caller sends only after the OTA confirmed the quote (plan §4.12),
//     answers `submitted` (the result comes later, by polling), `completed` or `refused`. The engine calls it only
//     for a kind that the declaration serves by API or by request, and only on an adapter that has the member.
//   - The notification (`notification`): `read` reads an inbound message of the source into its neutral trigger,
//     which order it names (our reference, as the order request wrote it) and nothing else. It is pure and never
//     throws; a message that is not the source's, or names no order, gives none. Such messages may not be
//     authenticated (plan §4.10), so the engine's only reaction to a trigger is Read order of the booking it names.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the names `ServiceRequestCall` and its `ask`, `ServiceRequestContext` with `bookingId`, SERVICE_REQUEST_KINDS and
// SERVICE_REQUEST_STEPS with their types, `ServiceRequestQuery` and its members, `ServiceRequestCallResult` with
// `amount` (the contract's `Money`) on `quoted` and the public error on `refused`, the steps a quote and a submit may
// answer, `NotificationCall` and its pure `read`, `NotificationTrigger` with `reference`, and the members
// `serviceRequest` and `notification`, both optional. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-07 (OBE-128; plan §4.1, the row "Create order", and §4.9, plan key E3-05): Create order joins the calls, for
// checkout.complete and checkout.completeWithAirlineCard (bookings/booking-orchestrator.service.ts). `placement` answers
// where the source places the tenant's new orders (the connection and the offices that the claim stores on the
// booking before anything is sent), and `send` sends the order once for a claimed booking and answers one of the four
// outcomes of the row: `created` with the neutral order of orders.ts, already redacted, and its call record;
// `rejected` (the source processed the order and created nothing) and `not_sent` (proof that the request never reached
// the order), each with the public error; and `unknown` (the order may exist), with the source's error, or, for a
// created order whose answer cannot be read, an error that says so and `unreadable`. An adapter that cannot prove a
// refusal or a request that never left answers `unknown` (plan §4.1): the booking stays pending and nothing is voided.
// The query carries the booking's offers as their stored payloads, its travellers with their opened documents (in
// memory only), contacts, special requests, reference, queue, the offices of its placement and whether the order is
// issued at once. The airline card stays outside this interface: one source's adapter takes it in an entry of its own
// (OBE-128 step 6). Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the
// owner may change it: the names `CreateOrderCall` with `placement` and `send`, `OrderPlacement`, `CreateOrderContext`,
// `CreateOrderQuery`, `CreateOrderOffer`, `OrderTraveler`, `OrderTravelDocument`, `OrderContact`, `OrderRemark` and
// `OrderQueue` (the first three of them moved from bookings/order-request.builder.ts, which keeps their names),
// `CreateOrderCallResult` with `unreadable`, and the member `createOrder`, required.
// 2026-12-08: accepted with the owner's go for wave 82.
//
// 2026-12-08 (OBE-132; plan §4.1, the row "Request ticketing", and §4.9, steps 7 and 8, plan key E3-09): Request
// ticketing joins the calls, for checkout.complete's issue step (bookings/booking-orchestrator.service.ts). `request`
// asks the source to ticket a booking's order once and answers one of the five outcomes of the row: `issued` with the
// neutral order of orders.ts, already redacted, with its tickets; `accepted` (the source took the request and tickets
// later: no ticket yet); `rejected` (an answer that proves no ticket was issued: a refusal, a refusal before any
// processing, or a request that never left) and `balance_refused` (the source's balance does not pay the tickets), each
// with the public error; and `unknown` (the tickets may exist), with the source's error, or, for an answer that cannot
// be read, an error that says so and `unreadable`. A failure that came with an answer may carry the answer's warnings.
// The query carries the order's reference, its offers by their supplier offer reference and the booking's offices.
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the names `RequestTicketingCall` and its `request`, `RequestTicketingContext` with `bookingId`,
// `RequestTicketingQuery` with `supplierOrderRef`, `supplierOfferRefs`, `ownerOfficeId` and `queuingOfficeId`,
// `RequestTicketingCallResult` with `unreadable` and `warnings`, the reading of `rejected` above, and the member
// `requestTicketing`, required.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// 2026-12-08 (OBE-142; plan §4.1, the row "Check payable", and §4.9, step 4 of the flow, plan key BM3-01): Check
// payable joins the calls, for checkout.complete and checkout.completeWithAirlineCard, between Create order and the
// record step (bookings/booking-orchestrator.service.ts). `check` asks whether the order Create order just created may
// be paid now, and answers one of the five outcomes of the row: `payable`, with its call record or none (an adapter that
// answers from the created order sends nothing); `refused` (the source refuses the order's payment), `higher_amount`
// (the order costs more than expected) and `balance_short` (the source's balance does not cover it), each with the
// public error; and `unknown` (nothing proves the order payable), with the source's error. Only `payable` lets the
// flow record, confirm and capture. The query carries the created order, as Create order answered it. Proposed (lead),
// made after the owner's go for wave 82 and named in the wave's report, where the owner may change it: the names
// `CheckPayableCall` and its `check`, `CheckPayableContext` with `bookingId`, `CheckPayableQuery` with `order`,
// `CheckPayableCallResult` with a call record that may be `null` on every outcome, and the member `checkPayable`,
// required.
// 2026-12-09: accepted with the owner's go for wave 83.
// 2027-01-01 (OBE-170; plan §4.10, money rule 3; the owner's answer "Add all three files (Recommended)" of 2027-01-01
// to OBE-170's question headed "Wallet check"): the query and the `payable` answer gain three optional members, so an
// adapter that answers from the created order, the fake adapter, the engine and every other caller stay as they are.
// The completion of a source paid from a supplier balance passes the re-priced offer's stored expected debit
// (`expectedDebit`, OBE-165) and the time it asked (`askedAt`); such a source's adapter compares them with the order's
// pricing and the balance, and answers `payable` with what it priced (`orderPricing`: the amount and currency, and the
// hold end), which the completion stores on the booking's order row. A source without them answers as before.
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: the members' names and types.
//
// 2026-12-08 (OBE-218; the owner's pick 1B for OBE-128's open point (1); OADR-0003 point 9): Create order's `send`,
// and a source's airline-card extension, never throw once the engine's pre-action point let the order through, since
// the order may have left. The engine reads a throw of the call, and an answer outside the four outcomes, as `unknown`
// (`502 SUPPLIER_ERROR`, no call record), so the booking stays pending with its authorisation and no second order is
// sent; an adapter that can prove its own error was raised before the request left answers `not_sent` itself (for
// example with `500 INTERNAL_ERROR` for an error that is not an `AppError`).
//
// 2026-12-09 (OBE-137; plan key E3-14; the block's notes of 2026-11-25 and 2026-12-09): Update order joins the calls, as
// an optional member, for bookings.update and console.bookings.patch: an adapter whose declaration says
// `updateOrder: true` (capabilities.ts) has it, and only such an adapter's call is ever made. `update` changes the
// contact and traveller details of a booking's order once and answers one of the five outcomes of Update order
// (outcomes.ts): `applied` with the order as the source answered the change, redacted by the adapter (what the booking
// stores of it), and its call record; `refused` (a business refusal; with the refusal's field errors that point into the
// change, as paths of its elements), `version_conflict` (the order changed at the source meanwhile) and `not_sent`
// (proof that the request never reached the order), each with the public error and nothing changed; and `unknown` (the
// change may have been applied), with the source's error, or, for an answer without an order, an error that says so
// and `unreadable`. The query carries the order's reference and offices, the booking's reference, its stored order
// snapshot (the adapter's own redacted copy, which only it reads) with its segments' offer references, and the change:
// the customer's contacts and special requests (`contacts_and_requests`, bookings.update), or the order's elements as
// console.bookings.patch's contract gives them, each whole, merged by the console with the stored order (`elements`).
// The adapter builds the source's request from them.
// Two more members serve the console's actions that now go through the engine (console.bookings.retrieve and issue):
// Read order's query may ask `verbatim`, and its `order` answer then also carries the source's answer as it came and the
// call's facts, for console scope only (console.bookings.retrieve answers them; nothing stores or logs them); and Request
// ticketing's query may carry the forms of payment staff gave (`formsOfPayment`), which the request carries instead of
// the source's default. The go for wave 83 (2026-12-09) accepts the operation, its capability, its outcome set and the
// hook policy "observe only" (the block's note of 2026-11-25). Proposed (lead), made after the owner's go for wave 83
// and named in the wave's report, where the owner may change it: the names `UpdateOrderCall` and its `update`,
// `UpdateOrderContext` with `bookingId`, `UpdateOrderQuery` with `reference`, `snapshot`, `segmentOfferRefs` and
// `change`, `UpdateOrderChange` with its two kinds, UPDATE_ORDER_ELEMENTS, `UpdateOrderRemark`, `UpdatedOrder` with
// `snapshot` and `dictionaries`, `UpdateOrderCallResult` with `fieldErrors` and `unreadable`, the member `updateOrder`,
// optional; `ReadOrderQuery.verbatim` with `VerbatimOrderReply` and the `order` answer's `verbatim`; and
// `RequestTicketingQuery.formsOfPayment`.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// 2026-12-10 (OBE-141; its block's note of 2026-12-02): the priced-offer reader may read what a confirmed offer of a
// pricing answer says of the request's extras, two optional members, so that business code reads no supplier's payload
// for the extras: `extraChargesOf`, the charges the payload states for them (a kind and a plain decimal amount each,
// which the caller sums and shares over the extras of that kind), and `carriesExtra`, whether the payload carries an
// extra for its traveller on each of its segments. A reader without them states no charge and carries no extra, so
// such an extra is never booked without the source's word. Proposed (lead), made after the owner's go for wave 84 and
// named in the wave's report, where the owner may change it: the members, their optionality, `ExtraCharge` and
// `CarriedExtra`, and what a reader without them answers.
// 2026-12-13: accepted with the owner's go for wave 85.
//
// 2026-12-17 (OBE-162; plan §4.10, money rule 1, plan key BM6-05): Price's query may name when the caller asked
// (`askedAt`, the caller's `Clock`), and a priced answer may name until when the source's price reference holds
// (`supplierValidUntil`), both optional: a source whose reference is used once (OBE-162's source, PKF-024) counts its
// validity from the time asked (PKF-025), the priced offer stores it, and the atomic step that uses the reference
// (shopping/priced-offers.repository.ts) never uses one without it. An adapter that answers no validity is unchanged.
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the names `askedAt` and `supplierValidUntil`, and the time read by the caller before the call.
// 2026-12-18: accepted with the owner's go for wave 89.
//
// 2026-12-18 (OBE-165; plan §4.10, plan key BM6-08; OADR-0020 items 1 and 2): a priced answer may name the expected
// debit (`expectedDebit`, optional): what a source paid from a supplier balance (the declaration `ticketing.payment`
// `supplier_balance`) expects that balance to be debited for the priced offer, the order amount plus the supplier's fee,
// in the wallet's currency, and that fee on its own, as exact decimal strings, never converted. Such a source answers it
// to a query with `askedAt` (a pricing stored as a priced offer), and the priced offer stores it
// (`priced_offers.expected_debit_amount`, `expected_debit_currency`, `supplier_fee_amount`; tenant migration 0016); the
// repository refuses a priced offer of such a source without it. No answer of the API carries it. A source the agency
// pays answers none, and an adapter that answers none is unchanged. Proposed (lead), made after the owner's go for wave 89
// and named in the wave's report, where the owner may change it: the names `expectedDebit` and `ExpectedDebit` and its
// members, and the member answered only to a query with `askedAt`.
// 2026-12-19: accepted with the owner's go for wave 90.
//
// 2026-12-19 (OBE-192; plan A15 and A20; ADR-0030 items 13 and 20; OADR-0019 item 13 in its Velexis part): the queries
// of Search, Price, the upsell and the extras catalogue may name the minor units of their currency (`minorUnits`,
// optional, set by flights.search, flights.price, the re-price of checkout.complete, flights.upsell and the catalogue
// from `reference.currencies`, as the card-fee query has them), which the price rules at the post-action points read to
// round an adjustment; no adapter reads them, and a builder that sets none is unchanged. An offer of a search or an
// upsell answer (`SearchedOffer`) and a confirmed offer (`NeutralConfirmedOffer`, offers.ts) may carry the price rule
// that changed its price there (`priceRule`, `OfferPriceRule`: the rule's id and version and the source's own
// `grandTotal`), which only the engine answers and an adapter never sets. Proposed (lead), made after the owner's go for
// wave 90 and named in the wave's report, where the owner may change it: the names `minorUnits`, `priceRule`,
// `OfferPriceRule` and its members.
// 2026-12-21: accepted with the owner's go for wave 91.
//
// 2026-12-22 (OBE-221; multi-supplier plan §4.2 and §4.9; ADR-0030 items 1 and 4; OADR-0019 items 1, 2 and 9; the
// owner's answer (d) of 2026-12-22, "Checkout now, contract later (Recommended)"): the priced-offer reader may carry
// the rules its source sets on the travellers of its offers beyond the contract's booking requirements, as data
// (`travellerRules`, optional, of the neutral type `TravellerRules`): the genders it takes, the characters its names
// take, the least and the most characters of the last name and the most of the whole name with its separator, the
// members an identity document must be sent with, and the months a document must stay valid after the last flight's
// departure. checkout.setTravelers reads them by the priced offer's row's supplier and refuses a traveller who breaks
// one, with the contract's existing field codes; no answer of the API carries them (the contract's part waits for a
// later release). A reader without the member sets none, and a rule left out of the type is not set. Proposed (lead),
// made after the owner's go for wave 92 and named in the wave's report, where the owner may change it: the names
// `TravellerRules`, its members and their optionality, and the member `travellerRules` as a value, not a function.
// 2026-12-23: accepted with the owner's go for wave 93.
//
// 2026-12-22 (OBE-169; plan §4.10, money rule 1, plan key BM7-03; OADR-0019 items 8 and 9, OADR-0020 item 5): Create
// order's placement may ask the completion to price the offer again before every order (`pricesAgainBeforeOrder`,
// optional): a source whose price reference is used once (OBE-162's `supplierValidUntil`) answers it, the completion
// then always prices again, and the order consumes the new priced offer's reference once
// (shopping/priced-offers.repository.ts `consumePriceReference`) under the booking's lock before anything is sent; a
// reference that is used, expired or without a validity is never sent. A placement without the member, or with
// `false`, keeps the completion of before. It is a member of the adapter's answer, not a row of the declaration
// (capabilities.ts), so the step follows what the adapter asks, never a supplier's name (the lead's ruling (c) of the
// block's note of 2026-12-22). Proposed (lead), made after the owner's go for wave 92 and named in the wave's report,
// where the owner may change it: the member's name and its place on `OrderPlacement`.
// 2026-12-23: accepted with the owner's go for wave 93.
//
// A call never throws for a supplier's failure: it answers an outcome, with the public error the caller answers when
// it must fail. Outcomes and offers carry no supplier name, error code or payload outside the stored payloads that
// only the adapter's readers open; an error's supplier issue reaches console scope only, as today (conventions §6).
// The engine owns each source's deadline and aborts a late call through `SupplyCallContext.signal`; the call then
// answers `timed_out` (Search) or `unavailable` (Price). Types and constants only.
import type { components } from "@velexis/api-types";
import type { AppError, FieldError } from "@velexis/errors";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import type { ServiceOperation, SupplierCapabilities } from "./capabilities";
import type {
  CabinClass,
  NeutralConfirmedOffer,
  NeutralOffer,
  NeutralPricedOffer,
  NeutralPricingReply,
  OfferPriceRule,
} from "./offers";
import type { NeutralOrder, NeutralOrderWarning } from "./orders";
import type {
  CancelOrReleaseOutcome,
  CheckPayableOutcome,
  CreateOrderOutcome,
  FindOrderOutcome,
  PriceOutcome,
  ReadOrderOutcome,
  RequestTicketingOutcome,
  SearchOutcome,
  ServiceRequestOutcome,
  UpdateOrderOutcome,
} from "./outcomes";

type Schemas = components["schemas"];

// ---- Readers -------------------------------------------------------------------------------------------------------

/** Reads a stored offer's payload (`flight_offers.payload`) back into the neutral offer. */
export interface StoredOfferReader {
  /**
   * The neutral offer of `payload`, or `undefined` when it cannot be read, or is not this supplier's: a reader never
   * reads another supplier's data.
   */
  readOffer(payload: unknown): NeutralOffer | undefined;
}

/** An offer a pricing answer must confirm: the stored offer's id, its reference and the currency it was found in. */
export interface RequestedOffer {
  readonly id: string;
  readonly supplierOfferRef: string;
  readonly currency: string;
}

/** A charge a confirmed offer states for the extras of the request (OBE-141): their kind and a plain decimal amount. */
export interface ExtraCharge {
  /** The extras' kind, as the contract's `AncillaryOption.type` names it (`CHECKED_BAGS`, `SEATS`, …). */
  readonly type: string;
  /** A plain decimal (`30.00`), in the offer's currency. */
  readonly amount: string;
}

/** An extra a confirmed offer must carry (OBE-141): its kind, its traveller, its segments and, for a service, its name. */
export interface CarriedExtra {
  readonly type: Schemas["AncillaryOption"]["type"];
  readonly travelerId: string;
  readonly segmentIds: readonly string[];
  /** The service of `OTHER_SERVICES`, as the contract names it. */
  readonly serviceName: string | null;
}

/**
 * The rules a source sets on the travellers of its offers beyond the contract's booking requirements (OBE-221), as
 * data: checkout.setTravelers refuses a traveller sent against one, with the contract's existing field codes. Each
 * member is one rule; a member left out sets none.
 */
export interface TravellerRules {
  /** The genders the source takes: a traveller sent with another is refused. */
  readonly genders?: readonly NonNullable<Schemas["TravelerInput"]["gender"]>[];
  /** The characters the source takes in a name. */
  readonly nameCharacters?: {
    /**
     * A pattern a whole name part (first, middle, last or second last name) matches when it holds no other
     * character.
     */
    readonly pattern: RegExp;
    /** Those characters in words, for the refusal's message ("the letters A to Z and spaces"). */
    readonly inWords: string;
  };
  /**
   * The least and the most characters of the last name as the source receives it: the second last name after one
   * space.
   */
  readonly lastNameLength?: { readonly min: number; readonly max: number };
  /**
   * The most characters of the whole name as the source receives it, its separator included: the last name (the second
   * last name after one space), the separator, then the first name (the middle name after one space).
   */
  readonly wholeName?: { readonly separator: string; readonly maxLength: number };
  /** The members an identity document (a passport or an identity card) must be sent with. */
  readonly identityDocumentMembers?: readonly ("nationality" | "expiryDate")[];
  /**
   * The calendar months an identity document must stay valid after the local date of the last flight's departure: it
   * may expire on the date those months give, not before.
   */
  readonly documentValidityMonths?: number;
}

/** Reads a stored or fresh pricing answer (`priced_offers.response`) back into the neutral priced offer. */
export interface StoredPricedOfferReader {
  /** The answer, read leniently: never throws, and an unreadable answer gives empty members. */
  readPricingReply(body: unknown): NeutralPricingReply;
  /**
   * The confirmed offers of `requested`, in its order, or `undefined` when the answer lacks one of them, has one
   * twice, cannot read one, or prices one in another currency: such an answer cannot be stored as a priced offer.
   */
  confirmedOffers(
    requested: readonly RequestedOffer[],
    reply: NeutralPricingReply,
  ): NeutralConfirmedOffer[] | undefined;
  /**
   * The charges a confirmed offer's payload states for the extras of the request, in the answer's order: only those
   * with a kind and a plain decimal amount (OBE-141). A reader without this member states none.
   */
  extraChargesOf?(payload: unknown): readonly ExtraCharge[];
  /**
   * Whether a confirmed offer's payload (`undefined` when the answer lacks the extra's offer) carries `extra` for its
   * traveller on each of its segments (OBE-141). A reader without this member carries none.
   */
  carriesExtra?(payload: unknown, extra: CarriedExtra): boolean;
  /**
   * The rules the source sets on the travellers of its offers beyond the booking requirements (OBE-221), which the
   * checkout applies when it stores a traveller. A reader without this member sets none.
   */
  readonly travellerRules?: TravellerRules;
}

/** One offer of a stored order snapshot: the snapshot's own entry, and its reading. */
export interface StoredOrderOffer {
  /** The entry as the snapshot holds it, opaque. */
  readonly payload: unknown;
  /** The neutral offer of the entry; `undefined` when it cannot be read. */
  readonly offer: NeutralOffer | undefined;
}

/**
 * Reads a booking's stored order snapshot (`bookings.order_snapshot`) back. A reader never reads another supplier's
 * snapshot: one that is not of its supplier's form has no offers and names no order.
 */
export interface StoredOrderReader {
  /** The snapshot's offers in its order, each with its reading; none when the snapshot holds none. */
  readOffers(snapshot: unknown): readonly StoredOrderOffer[];
  /** The supplier's order reference that the snapshot names, or `undefined` when it names none. */
  orderRefOf(snapshot: unknown): string | undefined;
}

/** The pure readers of one supplier's stored data, usable without injection. */
export interface SupplierReaders {
  /** The supplier whose rows these readers read (the rows' `supplier`). */
  readonly supplier: string;
  readonly offer: StoredOfferReader;
  readonly pricedOffer: StoredPricedOfferReader;
  /** The reader of a booking's stored order snapshot (OBE-134). */
  readonly order: StoredOrderReader;
}

// ---- Calls ---------------------------------------------------------------------------------------------------------

/** Who asks, what the call belongs to and its deadline: ids and a signal, never a body, a token or personal data. */
export interface SupplyCallContext {
  /** `ten_…`: the tenant the call is made for. */
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  /** The use case or SDK method (`flights.search`, `flights.price`); the call log's operation. */
  readonly operation: string;
  /** `X-Request-Id` of the triggering API call, or the job's request id. */
  readonly requestId: string;
  /** `stf_…` for console calls of a staff member. */
  readonly staffId?: string | undefined;
  /** `srch_…`: the search the call belongs to. */
  readonly searchId?: string | undefined;
  /** Aborted by the engine when the source's deadline passes. */
  readonly signal: AbortSignal;
}

/** The call log of a call: its row and how long the supplier took. */
export interface SupplyCallRecord {
  /** `sreq_…` of the call log row of the request that answered; `null` when the row could not be written. */
  readonly supplierRequestId: string | null;
  readonly durationMs: number;
}

/** Who reads an answer: customer scope (selling amounts only) or console scope. */
export type SearchScope = "customer" | "console";

/** The storefront's search defaults (`storefront_settings.search_defaults`), as far as they are well-formed. */
export interface SearchDefaults {
  /** The offers a customer-scope search asks for when it names more or none. */
  readonly maxResults: number;
  /** `nonStop` of a SIMPLE search that does not send it. */
  readonly nonStop?: boolean | undefined;
  /** `travelClass` of a SIMPLE search that does not send it. */
  readonly cabin?: CabinClass | undefined;
  /**
   * The values of an ADVANCED body's `sources` that an ADVANCED search may use; any when not set. They are the
   * request's values (`FlightSearchAdvancedQuery.sources`, ADR-0030 Annex A rule 2.3), not the content types of the
   * answer's offers, which hold two more (`OfferContentType`, OBE-153).
   */
  readonly sources?:
    readonly NonNullable<Schemas["FlightSearchAdvancedQuery"]["sources"]>[number][] | undefined;
}

/** What `prepare` reads: the search request as the API received it, its currency, the defaults and the scope. */
export interface SearchQuery {
  readonly request: Schemas["FlightSearchCreateRequest"];
  /** The search's one currency (ISO 4217): a source that cannot quote it is skipped, nothing is converted. */
  readonly currency: string;
  readonly defaults: SearchDefaults;
  readonly scope: SearchScope;
  /**
   * The minor units of `currency` (`reference.currencies`), which flights.search names (OBE-192): the price rules at
   * Search's post-action point round an adjustment to them. No adapter reads it; absent where no service set it.
   */
  readonly minorUnits?: number | undefined;
}

/** Why a source is not called for a query, as `prepare` answers it. */
export const SEARCH_SKIP_REASONS = Object.freeze([
  "journeys",
  "travellers",
  "infants",
  "currency",
  "unsupported_query",
] as const);
export type SearchSkipReason = (typeof SEARCH_SKIP_REASONS)[number];

/** Why a search request cannot be sent, as a field error of the request body (a pointer into it). */
export interface SearchRequestProblem {
  readonly path: string;
  readonly code: string;
  readonly message: string;
  /** `403 FEATURE_DISABLED` (no allowed content type) or `403 SCOPE_NOT_ALLOWED` (negotiated fares) instead of a 400. */
  readonly kind: "validation" | "sources" | "negotiated";
}

/** The answer of `prepare`: the request to send, a skip with its reason, or a problem of the request. */
export type SearchPreparation<Prepared> =
  | { readonly kind: "prepared"; readonly request: Prepared }
  | { readonly kind: "skipped"; readonly reason: SearchSkipReason }
  | { readonly kind: "problem"; readonly problem: SearchRequestProblem };

/** One offer of a search answer: its payload to store, opaque, and its reading. */
export interface SearchedOffer {
  readonly payload: unknown;
  readonly offer: NeutralOffer;
  /**
   * The price rule that changed `offer`'s price at a post-action point (OBE-192), which the engine answers; an adapter
   * never sets it, and it is absent when no rule changed the price.
   */
  readonly priceRule?: OfferPriceRule | undefined;
}

/** The answer of `send`: one of the search outcomes but `skipped`, which `prepare` answers. */
export type SearchCallResult =
  | {
      readonly outcome: Extract<SearchOutcome, "ok">;
      /** The readable offers in the order of the supplier's answer, never empty. */
      readonly offers: readonly SearchedOffer[];
      /** Offers of the answer that could not be read; they are left out. */
      readonly unreadable: number;
      /** Airport code → its city code, as the answer gives it (the trip type); `{}` when it gives none. */
      readonly cityOfAirport: Readonly<Record<string, string>>;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<SearchOutcome, "empty">;
      /** Offers of the answer that could not be read: an answer of unreadable offers only is `empty`. */
      readonly unreadable: number;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<SearchOutcome, "failed" | "timed_out">;
      /** The public error the search answers when no other source answers. */
      readonly error: AppError;
      /** `null` when no call log row exists for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** One offer to price: the stored offer's id, its reference, its stored payload, travellers and currency. */
export interface PriceOffer {
  readonly id: string;
  readonly supplierOfferRef: string;
  readonly payload: unknown;
  readonly travelerIds: readonly string[];
  readonly currency: string;
}

/** What Price sends: the offers in the order of the request, and the request's options as the API received them. */
export interface PriceQuery {
  readonly offers: readonly PriceOffer[];
  readonly body: Pick<Schemas["PricingRequest"], "payments" | "travelers" | "fareRules">;
  /** What the answer includes (bags, other services, card fees, detailed fare rules). */
  readonly include: readonly Schemas["PricingInclude"][];
  readonly forceClass: boolean;
  /**
   * When the caller asked (its `Clock`, read before the call), for a pricing whose answer is stored as a priced offer
   * (OBE-162): a source whose price reference holds for a time counts it from then. Absent for a load, whose answer is
   * not stored as a priced offer; the source then answers no validity.
   */
  readonly askedAt?: Date | undefined;
  /**
   * The minor units of the offers' currency (`reference.currencies`), which flights.price and the re-price of
   * checkout.complete name (OBE-192): the price rules at Price's post-action point round an adjustment to them. No
   * adapter reads it; absent for a load, whose fare price nothing stores.
   */
  readonly minorUnits?: number | undefined;
}

/**
 * What a source paid from a supplier balance expects that balance to be debited for a priced offer (OBE-165; plan §4.10):
 * exact decimal strings in the wallet's currency, never converted and never rounded.
 */
export interface ExpectedDebit {
  /** The order amount plus the supplier's fee. */
  readonly amount: string;
  /** The wallet's currency (ISO 4217), which is the priced offer's currency. */
  readonly currency: string;
  /** The supplier's fee inside `amount` (the plan's merchant fee), kept as its own amount. */
  readonly fee: string;
}

/** The answer of Price. */
export type PriceCallResult =
  | {
      readonly outcome: Extract<PriceOutcome, "priced">;
      readonly pricedOffer: NeutralPricedOffer;
      /** The answer to store (`priced_offers.response`), redacted: the priced-offer reader reads it again. */
      readonly response: unknown;
      readonly call: SupplyCallRecord;
      /**
       * Until when the source's price reference of the answer holds, for a source whose reference is used once
       * (OBE-162), which the priced offer stores (`priced_offers.supplier_valid_until`). Absent for a source whose
       * reference holds no such time, or when the query named no `askedAt`: such a reference is never consumed.
       */
      readonly supplierValidUntil?: Date | undefined;
      /**
       * The expected debit of a source paid from a supplier balance (OBE-165), which the priced offer stores and no
       * answer returns. Absent for a source the agency pays, and when the query named no `askedAt`.
       */
      readonly expectedDebit?: ExpectedDebit | undefined;
    }
  | {
      readonly outcome: Extract<PriceOutcome, "sold_out" | "refused" | "unavailable">;
      /** The public error the caller answers. */
      readonly error: AppError;
      /** `null` when no request was sent or no call log row exists for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** Search: the pure `prepare` step, then `send`. `Prepared` is the adapter's own request, opaque to the engine. */
export interface SearchCall<Prepared> {
  /** Pure: no I/O, no clock. The same query always gives the same answer. */
  prepare(query: SearchQuery): SearchPreparation<Prepared>;
  /** Sends what `prepare` answered as `prepared`. */
  send(context: SupplyCallContext, request: Prepared): Promise<SearchCallResult>;
}

/** Price, and re-price: one pricing request for the offers of one source. */
export interface PriceCall {
  send(context: SupplyCallContext, query: PriceQuery): Promise<PriceCallResult>;
}

/** What Upsell asks: the offer to upsell first, then the offers combined with it, and the card hints. */
export interface UpsellQuery {
  /**
   * The offers as Price takes them, of one search and one currency (flights.upsell checks both): the offer to upsell
   * first, whose source the engine routes the upsell to.
   */
  readonly offers: readonly PriceOffer[];
  /** The card hints as the API received them (`UpsellRequest.payments`); none when absent. */
  readonly payments?: readonly Schemas["OfferPaymentCard"][] | undefined;
  /**
   * The minor units of the offers' currency (`reference.currencies`), which flights.upsell names (OBE-192), for the
   * price rules at Price's post-action point. No adapter reads it.
   */
  readonly minorUnits?: number | undefined;
}

/** Why the offers cannot be upsold together: a field error of the body, or offers the source cannot combine. */
export type UpsellRequestProblem =
  | { readonly kind: "validation"; readonly path: string; readonly code: string; readonly message: string }
  | { readonly kind: "combination"; readonly message: string };

/** The answer of the upsell's `prepare`: the request to send, or a problem of the request. */
export type UpsellPreparation<Prepared> =
  | { readonly kind: "prepared"; readonly request: Prepared }
  | { readonly kind: "problem"; readonly problem: UpsellRequestProblem };

/** One offer of an upsell answer: its payload to store, opaque, its reading, and its rank in the answer. */
export interface UpsoldOffer extends SearchedOffer {
  readonly position: number;
}

/** The answer of the upsell's `send`: an outcome of Price's set. */
export type UpsellCallResult =
  | {
      readonly outcome: Extract<PriceOutcome, "priced">;
      /** The readable offers in the order of the supplier's answer; none when it has no other fare family. */
      readonly offers: readonly UpsoldOffer[];
      /** Offers of the answer that could not be read; they are left out. */
      readonly unreadable: number;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<PriceOutcome, "sold_out" | "refused" | "unavailable">;
      /** The public error the caller answers. */
      readonly error: AppError;
      /** `null` when no call log row exists for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** Upsell: the pure `prepare` step, then `send` (OBE-121). `Prepared` is the adapter's own request. */
export interface UpsellCall<Prepared> {
  /** Pure: no I/O, no clock. The same query always gives the same answer. */
  prepare(query: UpsellQuery): UpsellPreparation<Prepared>;
  /** Sends what `prepare` answered as `prepared`. */
  send(context: SupplyCallContext, request: Prepared): Promise<UpsellCallResult>;
}

/** What the extras catalogue asks (OBE-130): the priced offer's offers, as Price takes them, and its forced class. */
export interface ExtrasCatalogueQuery {
  readonly offers: readonly PriceOffer[];
  readonly forceClass: boolean;
  /**
   * The minor units of the offers' currency (`reference.currencies`), for the price rules at Price's post-action point
   * (OBE-192). No adapter reads it.
   */
  readonly minorUnits?: number | undefined;
}

/** One extra selected for the price with selections (OBE-130): a traveller's extra on segments of one offer. */
export interface SelectedExtra {
  /** Its position among the selections: a refused selection's error names it (`details.selectionIndex`). */
  readonly index: number;
  readonly type: Schemas["AncillaryOption"]["type"];
  /** The supplier offer reference of the confirmed offer it is bought with. */
  readonly supplierOfferRef: string;
  readonly travelerId: string;
  readonly segmentIds: readonly string[];
  /** Bags: the pieces; 1 for a service or a seat. */
  readonly quantity: number;
  readonly weight: number | null;
  readonly weightUnit: string | null;
  /** The service of `OTHER_SERVICES`, as the contract names it. */
  readonly serviceName: NonNullable<Schemas["AncillaryOption"]["serviceName"]> | null;
  readonly seatNumber: string | null;
}

/** What the price with selections asks (OBE-130): the base priced offer's confirmed offers with the selected extras. */
export interface ExtrasPriceQuery {
  /** The base priced offer's confirmed offers, as Price takes them: each by its supplier offer reference and payload. */
  readonly offers: readonly PriceOffer[];
  readonly extras: readonly SelectedExtra[];
  /** The travellers entered so far, as the pricing request takes them; none when nobody entered anything. */
  readonly travelers: NonNullable<Schemas["PricingRequest"]["travelers"]>;
  readonly fareRules: boolean;
  readonly forceClass: boolean;
}

/** The answer of the price with selections (OBE-130): an outcome of the row "Price, extras". */
export type ExtrasPriceCallResult =
  | {
      readonly outcome: Extract<PriceOutcome, "priced">;
      /** The answer to store (`priced_offers.response`), redacted: the base priced offer's reader reads it. */
      readonly response: unknown;
      /** The request as it was sent, redacted, which the priced offer stores. */
      readonly storedRequest: unknown;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<PriceOutcome, "sold_out" | "refused" | "unavailable">;
      /** The public error of the extras step: a selection the source refused is `422 ANCILLARY_NOT_AVAILABLE`. */
      readonly error: AppError;
      /** The error as Price would answer the same failure, which a re-price answers in its own codes. */
      readonly pricingError: AppError;
      /** `null` when no request was sent or no call log row exists for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** Extras (OBE-130): the catalogue of a priced offer and the price with selections. */
export interface ExtrasCall {
  catalogue(context: SupplyCallContext, query: ExtrasCatalogueQuery): Promise<PriceCallResult>;
  price(context: SupplyCallContext, query: ExtrasPriceQuery): Promise<ExtrasPriceCallResult>;
}

/**
 * Where a source places a tenant's new orders (OBE-128): what the claim stores on the booking before Create order is
 * sent (`bookings.supplier_connection_id`, `queuing_office_id`, `owner_office_id`), and the offices the order is then
 * sent for. `null` where the source has no such thing.
 */
export interface OrderPlacement {
  /** The tenant's connection that serves the order (`sc_…`), by value. */
  readonly connectionId: string | null;
  readonly queuingOfficeId: string | null;
  readonly ownerOfficeId: string | null;
  /**
   * True for a source whose price reference is used once (OBE-169, money rule 1 of plan §4.10): the completion prices
   * the offer again before every order, and the order consumes the new priced offer's reference once, under the
   * booking's lock, before anything is sent. Absent or false: the completion prices again only when it did before.
   */
  readonly pricesAgainBeforeOrder?: boolean | undefined;
}

/** Who creates an order: the interface's context and the claimed booking the order is for (OBE-128). */
export interface CreateOrderContext extends SupplyCallContext {
  /** `bkg_…`: the claimed booking; the call log names it. */
  readonly bookingId: string;
}

/** One offer of an order: a confirmed offer of the priced offer, as its stored pricing answer holds it (OBE-128). */
export interface CreateOrderOffer {
  readonly supplierOfferRef: string;
  /** The confirmed offer as the stored pricing answer holds it, opaque: only the source's adapter opens it. */
  readonly payload: unknown;
}

/** A travel document of a traveller, as the checkout stores it sealed and opens it for the order (OBE-128). */
export interface OrderTravelDocument {
  readonly documentType: Schemas["TravelerDocument"]["documentType"];
  readonly number: string;
  readonly issuanceDate?: string;
  readonly expiryDate?: string;
  readonly issuanceCountry?: string;
  readonly issuanceLocation?: string;
  readonly nationality?: string;
  readonly birthPlace?: string;
  readonly validityCountry?: string;
  readonly birthCountry?: string;
  readonly holder: boolean;
}

/** A checkout traveller as the order needs it, decrypted lists included (in memory only; OBE-128). */
export interface OrderTraveler {
  /** The traveller's id within the priced offer (`"1"`). */
  readonly travelerId: string;
  readonly firstName: string | null;
  readonly middleName: string | null;
  readonly lastName: string | null;
  readonly secondLastName: string | null;
  /** `YYYY-MM-DD`. */
  readonly dateOfBirth: string | null;
  readonly gender: string | null;
  readonly contact: unknown;
  readonly documents: readonly OrderTravelDocument[];
  readonly discounts: readonly NonNullable<Schemas["TravelerInput"]["discountEligibility"]>[number][];
  readonly loyaltyPrograms: unknown;
  readonly emergencyContact: unknown;
}

/** A checkout contact as the order needs it (OBE-128). */
export interface OrderContact {
  readonly purpose: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly companyName: string | null;
  readonly email: string | null;
  readonly phones: unknown;
  readonly address: unknown;
  readonly language: string | null;
}

/** A special request of the checkout (OBE-128). */
export interface OrderRemark {
  readonly text: string;
  readonly travelerIds: readonly string[];
}

/** The tenant's booking queue (`storefront_settings.booking_queue_number` and category), or none (OBE-128). */
export interface OrderQueue {
  readonly number: number;
  readonly category: number;
}

/** What Create order sends: the claimed booking's offers, travellers, contacts and remarks (OBE-128). */
export interface CreateOrderQuery {
  /** The priced offer's confirmed offers, in the order of its stored answer. */
  readonly offers: readonly CreateOrderOffer[];
  readonly travelers: readonly OrderTraveler[];
  readonly contacts: readonly OrderContact[];
  readonly remarks: readonly OrderRemark[];
  /**
   * The booking's reference (`bookings.reference`): our reference of the order, which the order carries in the
   * source's own way, so that Find order can prove an order is the booking's.
   */
  readonly reference: string;
  readonly queue: OrderQueue | null;
  /** The offices of the booking's placement, as the claim stored them (`OrderPlacement`). */
  readonly queuingOfficeId: string | null;
  readonly ownerOfficeId: string | null;
  /** Whether the order is to be ticketed at its creation. */
  readonly issue: boolean;
}

/** The answer of Create order (plan §4.1, the row "Create order"; OBE-128). */
export type CreateOrderCallResult =
  | {
      readonly outcome: Extract<CreateOrderOutcome, "created">;
      /** The created order, redacted by the adapter: what the record step stores of it. */
      readonly order: NeutralOrder;
      readonly call: SupplyCallRecord;
    }
  | {
      /**
       * `rejected`: the source processed the order and created nothing; `not_sent`: proof that the request never
       * reached the order (raised before it left the process, or refused before any processing).
       */
      readonly outcome: Extract<CreateOrderOutcome, "rejected" | "not_sent">;
      /** The public error the caller answers, or reads the outcome's code from. */
      readonly error: AppError;
      /** `null` when no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
    }
  | {
      /** The order may exist: every answer that proves neither a creation nor a refusal. */
      readonly outcome: Extract<CreateOrderOutcome, "unknown">;
      /** The source's error, or, for an answer that cannot be read, an error that says so. */
      readonly error: AppError;
      /** True when the source answered that it created the order, but the answer cannot be read. */
      readonly unreadable?: boolean | undefined;
      readonly call: SupplyCallRecord | null;
    };

/** Create order (OBE-128): where the source places a tenant's orders, and one order sent for a claimed booking. */
export interface CreateOrderCall {
  /**
   * Where the source places the context's tenant's new orders, asked before the claim. Throws the public error of a
   * source that cannot serve the tenant (`424 SUPPLIER_NOT_CONFIGURED`, `503`), as its calls would.
   */
  placement(context: SupplyCallContext): Promise<OrderPlacement>;
  /**
   * Sends the order once; the caller never sends it again for the same booking. It never throws: the engine reads a
   * throw as `unknown` (OBE-218).
   */
  send(context: CreateOrderContext, query: CreateOrderQuery): Promise<CreateOrderCallResult>;
}

/** Who checks an order payable: the interface's context and the claimed booking the order is for (OBE-142). */
export interface CheckPayableContext extends SupplyCallContext {
  /** `bkg_…`: the claimed booking; the call log names it when the source is called. */
  readonly bookingId: string;
}

/** What Check payable asks (OBE-142): whether the order Create order just created may be paid now. */
export interface CheckPayableQuery {
  /** The created order, as Create order answered it (redacted by the adapter). */
  readonly order: NeutralOrder;
  /**
   * The expected debit of the priced offer the order was sent for (OBE-165, `priced_offers.expected_debit_amount` and
   * `expected_debit_currency`), as decimal text and its currency; given for a source paid from a supplier balance only
   * (OBE-170). A source that compares with it answers `unknown` without it.
   */
  readonly expectedDebit?: { readonly amount: string; readonly currency: string } | undefined;
  /** When the completion asked (OBE-170): the hold must end after it; given with `expectedDebit`. */
  readonly askedAt?: Date | undefined;
}

/** The answer of Check payable (plan §4.1, the row "Check payable"; OBE-142). */
export type CheckPayableCallResult =
  | {
      /** The order may be paid now: the flow records it and captures the payment. */
      readonly outcome: Extract<CheckPayableOutcome, "payable">;
      /** `null` when the source was not called (an answer read from the created order) or no call log row is known. */
      readonly call: SupplyCallRecord | null;
      /**
       * What the source priced the order at (OBE-170): the amount as decimal text, its currency and the end of the
       * order's hold, which the completion stores on the booking's order row; absent for a source that prices nothing.
       */
      readonly orderPricing?:
        { readonly amount: string; readonly currency: string; readonly holdEndsAt: Date } | undefined;
    }
  | {
      /**
       * `refused`: the source refuses the order's payment; `higher_amount`: the order costs more than expected;
       * `balance_short`: the source's balance does not cover the order.
       */
      readonly outcome: Extract<CheckPayableOutcome, "refused" | "higher_amount" | "balance_short">;
      /** The public error of the refusal. */
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
    }
  | {
      /** Nothing proves the order payable: a lost answer, or one that cannot be read. */
      readonly outcome: Extract<CheckPayableOutcome, "unknown">;
      /** The source's error, or, for an answer that cannot be read, an error that says so. */
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
    };

/** Check payable (OBE-142): whether a booking's created order may be paid now, asked once before the record step. */
export interface CheckPayableCall {
  /** Asks once for the created order; only `payable` lets the flow go on to the record step and the capture. */
  check(context: CheckPayableContext, query: CheckPayableQuery): Promise<CheckPayableCallResult>;
}

/** Who requests ticketing: the interface's context and the booking whose order is ticketed (OBE-132). */
export interface RequestTicketingContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order is ticketed; the call log names it. */
  readonly bookingId: string;
}

/** What Request ticketing asks (OBE-132): the tickets of the booking's order at its source, for the order's offers. */
export interface RequestTicketingQuery {
  /** The supplier's reference of the order (`bookings.supplier_order_ref`). */
  readonly supplierOrderRef: string;
  /** The supplier offer references of the order's offers, in the order's order. */
  readonly supplierOfferRefs: readonly string[];
  /** The booking's offices of the order (`bookings.owner_office_id`, `queuing_office_id`); `null` when unknown. */
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
  /**
   * The forms of payment staff gave (console.bookings.issue, OBE-137), as its contract gives them and free of card data,
   * which the request carries instead of the source's default; absent: the source's own default.
   */
  readonly formsOfPayment?: readonly Readonly<Record<string, unknown>>[] | undefined;
}

/** The answer of Request ticketing (plan §4.1, the row "Request ticketing"; OBE-132). */
export type RequestTicketingCallResult =
  | {
      readonly outcome: Extract<RequestTicketingOutcome, "issued">;
      /** The ticketed order with its tickets, redacted by the adapter: what the issue step records of it. */
      readonly order: NeutralOrder;
      readonly call: SupplyCallRecord;
    }
  | {
      /** The source took the request and tickets later: no ticket yet, and the request is never sent again. */
      readonly outcome: Extract<RequestTicketingOutcome, "accepted">;
      readonly call: SupplyCallRecord;
      readonly warnings?: readonly NeutralOrderWarning[] | undefined;
    }
  | {
      /**
       * `rejected`: an answer that proves no ticket was issued (a refusal, a refusal before any processing, or a request
       * that never left); `balance_refused`: the source's balance does not pay the tickets.
       */
      readonly outcome: Extract<RequestTicketingOutcome, "rejected" | "balance_refused">;
      /** The public error the caller answers, or reads the outcome's code from. */
      readonly error: AppError;
      /** `null` when no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
      /** The warnings of an answer that came, as the contract's Warning gives them. */
      readonly warnings?: readonly NeutralOrderWarning[] | undefined;
    }
  | {
      /** The tickets may exist: every answer that proves neither an issuance, an acceptance nor a refusal. */
      readonly outcome: Extract<RequestTicketingOutcome, "unknown">;
      /** The source's error, or, for an answer that cannot be read, an error that says so. */
      readonly error: AppError;
      /** True when the source answered, but the answer cannot be read. */
      readonly unreadable?: boolean | undefined;
      readonly call: SupplyCallRecord | null;
      readonly warnings?: readonly NeutralOrderWarning[] | undefined;
    };

/** Request ticketing (OBE-132): one ticketing request of a booking's order at its source. */
export interface RequestTicketingCall {
  /** Sends the request once; the caller never sends it again for the same booking after `accepted`. */
  request(
    context: RequestTicketingContext,
    query: RequestTicketingQuery,
  ): Promise<RequestTicketingCallResult>;
}

/** Who reads an order: the interface's context, the booking it belongs to, and whether a person waits for it. */
export interface ReadOrderContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order is read; the call log names it. */
  readonly bookingId: string;
  /**
   * `background` for a read that can wait (the booking sync's): it leaves the supplier's rate reserve to the calls a
   * person waits for. `interactive` when absent.
   */
  readonly priority?: "interactive" | "background" | undefined;
}

/** What Read order reads: the booking's order and what its answer must include. */
export interface ReadOrderQuery {
  /** The supplier's reference of the order (`bookings.supplier_order_ref`). */
  readonly supplierOrderRef: string;
  /** The booking's offices of the order (`bookings.owner_office_id`, `queuing_office_id`); `null` when unknown. */
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
  /** The extras whose options the answer includes: the extra bags. */
  readonly include: readonly "bags"[];
  /** The fare rules the answer includes, of these types (the contract's rebooking and refund rules). */
  readonly fareRules: readonly ("rebooks" | "refunds")[];
  /**
   * console.bookings.retrieve (OBE-137): the `order` answer also carries the source's answer as it came and the call's
   * facts (`VerbatimOrderReply`), for console scope only. Absent or false: none.
   */
  readonly verbatim?: boolean | undefined;
}

/**
 * The source's answer to a verbatim read, as it came (OBE-137): console scope only, since it holds net prices and full
 * documents. Nothing stores or logs it; console.bookings.retrieve answers it with the call's facts.
 */
export interface VerbatimOrderReply {
  /** The answer's body as the source sent it. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The call as the console shows it (the contract's console call, without the ids its caller knows). */
  readonly call: {
    readonly officeId: string | null;
    readonly httpStatus: number;
    readonly correlationId: string | null;
    readonly api: string;
    readonly operationId: string;
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly path: string;
  };
}

/** The fare rules of one offer of an order, as the supplier gives them, redacted. */
export interface OrderOfferFareRules {
  readonly supplierOfferRef: string;
  readonly fareRules: Readonly<Record<string, unknown>>;
}

/** The answer of Read order. */
export type ReadOrderCallResult =
  | {
      readonly outcome: Extract<ReadOrderOutcome, "order">;
      /** The order, redacted by the adapter: what the booking stores of it. */
      readonly order: NeutralOrder;
      /** True when the supplier cancelled the order: every segment of it is cancelled. */
      readonly cancelled: boolean;
      /** The options of extra bags, as the supplier gives them, redacted, when the query asked for them. */
      readonly bags?: unknown;
      /** The fare rules of the order's offers, when the query asked for them; none for an offer without. */
      readonly fareRules?: readonly OrderOfferFareRules[] | undefined;
      /** The source's answer as it came, when the query asked `verbatim` (OBE-137): console scope only. */
      readonly verbatim?: VerbatimOrderReply | undefined;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<ReadOrderOutcome, "not_found">;
      /** The supplier's answer as the public error. */
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
    }
  | {
      readonly outcome: Extract<ReadOrderOutcome, "unavailable">;
      /** The public error the caller answers when it must fail. */
      readonly error: AppError;
      /** How long until the supplier's rate limit lets a read through, when it is what refused this one. */
      readonly retryAfterMs?: number | undefined;
      readonly call: SupplyCallRecord | null;
    };

/** Read order: one read of a booking's order at its supplier. */
export interface ReadOrderCall {
  read(context: ReadOrderContext, query: ReadOrderQuery): Promise<ReadOrderCallResult>;
}

/** Who cancels an order: the interface's context and the booking the order belongs to (OBE-136). */
export interface CancelOrReleaseContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order is cancelled; the call log names it. */
  readonly bookingId: string;
}

/** What Cancel or release cancels: the booking's order at its supplier and the offices it was booked for. */
export interface CancelOrReleaseQuery {
  /** The supplier's reference of the order (`bookings.supplier_order_ref`). */
  readonly supplierOrderRef: string;
  /** The booking's offices of the order (`bookings.owner_office_id`, `queuing_office_id`); `null` when unknown. */
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
}

/** The answer of Cancel or release (see the file header). */
export type CancelOrReleaseCallResult =
  | {
      readonly outcome: Extract<CancelOrReleaseOutcome, "cancelled">;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Exclude<CancelOrReleaseOutcome, "cancelled">;
      /** The public error the caller answers, or reads the outcome's code from. */
      readonly error: AppError;
      /** `null` when no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** Cancel or release: one cancellation of a booking's order at its supplier (OBE-136). */
export interface CancelOrReleaseCall {
  cancel(context: CancelOrReleaseContext, query: CancelOrReleaseQuery): Promise<CancelOrReleaseCallResult>;
}

/** Who looks for an order: the interface's context and the booking whose order is looked for. */
export interface FindOrderContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order is looked for; the call log names it. */
  readonly bookingId: string;
}

/**
 * Where Find order looks (OBE-135): `search`, the search after a lost answer to Create order, done the way the
 * source's capability says (by queue and remark, or by our reference); `record_locator`, the order of the record
 * locator that staff give when they close a booking's review.
 */
export type FindOrderWhere =
  | {
      readonly kind: "search";
      /** The booking's queue (`storefront_settings.booking_queue_number` and category), for a search by queue. */
      readonly queue: { readonly number: number; readonly category: number } | null;
      /** The lead traveller's last name, as the booking stores it: an order found by queue must name it. */
      readonly leadLastName: string;
      /** When the order was sent (`bookings.create_order_started_at`): the search looks around this time. */
      readonly sentAt: Date;
      /** The attempt's number, from 1: a search capped in one attempt goes on from there in the next. */
      readonly attempt: number;
    }
  | {
      readonly kind: "record_locator";
      /** The airline's record locator, as staff gave it. */
      readonly recordLocator: string;
    };

/** What Find order looks for: the booking's order, which carries the booking's reference. */
export interface FindOrderQuery {
  /**
   * The booking's reference (`bookings.reference`): our reference of the order, which every order of the booking
   * carries in the source's own way (as the order request wrote it, a remark or the source's own field); the only
   * proof that an order is the booking's.
   */
  readonly reference: string;
  /** The office the booking's order was sent to (`bookings.queuing_office_id`); `null` when unknown. */
  readonly queuingOfficeId: string | null;
  readonly where: FindOrderWhere;
}

/** Why a search could not look at everything that may be the order: an `incomplete` answer, which proves nothing. */
export const FIND_ORDER_GAPS = Object.freeze([
  "queue_failed",
  "queue_unreadable",
  "queue_truncated",
  "lead_unknown",
  "candidate_unreadable",
  "read_cap",
  "read_failed",
  "order_unreadable",
] as const);
export type FindOrderGap = (typeof FIND_ORDER_GAPS)[number];

/**
 * Why Find order answers `absent`: the supplier has no order of the record locator (`no_order`), its orders are of
 * offices that are not the tenant's (`other_office`), or none of the orders read carries the booking's reference
 * (`no_remark`), the only answer of a complete search after a lost answer.
 */
export const FIND_ORDER_ABSENCES = Object.freeze(["no_order", "other_office", "no_remark"] as const);
export type FindOrderAbsence = (typeof FIND_ORDER_ABSENCES)[number];

/** The answer of Find order (plan §4.1, its row "Find order"). */
export type FindOrderCallResult = (
  | {
      readonly outcome: Extract<FindOrderOutcome, "found">;
      /** The booking's order, redacted by the adapter: what the record step stores of it. */
      readonly order: NeutralOrder;
      /** The call log of the read that found it. */
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<FindOrderOutcome, "absent">;
      readonly reason: FindOrderAbsence;
      /** `no_order`: the supplier's answer as the public error. */
      readonly error?: AppError | undefined;
      /** The orders worth reading, every one of them read; none for a lookup by record locator. */
      readonly candidates: number;
    }
  | {
      readonly outcome: Extract<FindOrderOutcome, "incomplete">;
      readonly gap: FindOrderGap;
      /** The public error of the call that failed; `502 SUPPLIER_ERROR` or `500 INTERNAL_ERROR` when none did. */
      readonly error: AppError;
      /** True when only calls that failed transiently (a rate limit, a timeout, a `5xx`, a network error) did. */
      readonly transient: boolean;
      /** The orders worth reading, those read, and the entries that may be the order but cannot be read. */
      readonly candidates: number;
      readonly read: number;
      readonly unreadable: number;
    }
) & {
  /**
   * A search by queue: how many entries the booking's queue holds as far as its listing tells, for the alert of a queue
   * that is nearly full; absent when the queue was not listed.
   */
  readonly queueEntries?: number | undefined;
};

/** Find order (OBE-135): one search for a booking's order, after a lost answer or by a record locator. */
export interface FindOrderCall {
  find(context: FindOrderContext, query: FindOrderQuery): Promise<FindOrderCallResult>;
}

/** The card a fee is quoted for (OBE-131): its brand and, when known, the first six digits of its number. */
export interface CardFeeHint {
  /** The card brand, as the checkout's card hint names it (`VISA`). */
  readonly brand: string;
  /** The first six digits of the card number; never more. */
  readonly bin?: string | undefined;
}

/** One offer a card fee is quoted on (OBE-131): a confirmed offer of the priced offer, as its stored answer holds it. */
export interface CardFeeOffer {
  readonly supplierOfferRef: string;
  /** The confirmed offer as the stored pricing answer holds it, opaque: only the source's adapter opens it. */
  readonly payload: unknown;
  /** The offer's grand total as it was priced: an answer with another one shows that the fare moved. */
  readonly grandTotal: string;
}

/** What the card-fee quote asks (OBE-131): the fee of a card for a priced offer's confirmed offers. */
export interface CardFeeQuery {
  /** The priced offer's confirmed offers, in the order of its stored answer. */
  readonly offers: readonly CardFeeOffer[];
  readonly card: CardFeeHint;
  /** The priced offer's currency (ISO 4217): a fee in another one cannot be used. */
  readonly currency: string;
  /** The currency's minor units, which the fee is rounded to. */
  readonly minorUnits: number;
  /** The priced offer's forced booking class, as it was priced. */
  readonly forceClass: boolean;
}

/** The answer of the card-fee quote (OBE-131): an outcome of the row "Price, extras". */
export type CardFeeQuoteCallResult =
  | {
      readonly outcome: Extract<PriceOutcome, "priced">;
      /** The source's fee of the card for the offers, a decimal string in the query's currency and minor units. */
      readonly fee: string;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<PriceOutcome, "sold_out" | "refused" | "unavailable">;
      /** The public error the caller answers (`409 PRICE_CHANGED` for a fare that moved). */
      readonly error: AppError;
      /** `null` when no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** The card-fee quote (OBE-131): one quote of a source's card fee for a priced offer's offers. */
export interface CardFeeQuoteCall {
  send(context: SupplyCallContext, query: CardFeeQuery): Promise<CardFeeQuoteCallResult>;
}

/** Who asks a service request: the interface's context and the booking whose order it concerns (OBE-139). */
export interface ServiceRequestContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order the request concerns; the call log names it. */
  readonly bookingId: string;
}

/**
 * What a service request asks of the source (OBE-139): the operations of the row "Cancel, void, refund, change" but
 * `cancel`, which is Cancel or release.
 */
export const SERVICE_REQUEST_KINDS = Object.freeze([
  "void",
  "refund",
  "change",
] as const satisfies readonly ServiceOperation[]);
export type ServiceRequestKind = (typeof SERVICE_REQUEST_KINDS)[number];

/**
 * The two steps of a service request: `quote`, which changes nothing at the source, and `submit`, the request itself,
 * which its caller sends only after the OTA confirmed the quote (plan §4.12).
 */
export const SERVICE_REQUEST_STEPS = Object.freeze(["quote", "submit"] as const);
export type ServiceRequestStep = (typeof SERVICE_REQUEST_STEPS)[number];

/** What a service request asks: the kind and the step, for the booking's order at its source. */
export interface ServiceRequestQuery {
  readonly kind: ServiceRequestKind;
  readonly step: ServiceRequestStep;
  /** The supplier's reference of the order (`bookings.supplier_order_ref`). */
  readonly supplierOrderRef: string;
  /** The booking's offices of the order (`bookings.owner_office_id`, `queuing_office_id`); `null` when unknown. */
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
}

/**
 * The answer of a service request (plan §4.1, the row "Service request"). A quote answers `quoted` or `refused` only,
 * and a submit `submitted`, `completed` or `refused` only: the engine refuses any other answer.
 */
export type ServiceRequestCallResult =
  | {
      readonly outcome: Extract<ServiceRequestOutcome, "quoted">;
      /**
       * The amount of the quote, in the order's currency: what the source would return to the agency for a void or a
       * refund, or charge it for a change.
       */
      readonly amount: Schemas["Money"];
      readonly call: SupplyCallRecord;
    }
  | {
      /** `submitted`: the source took the request and its result comes later; `completed`: it is done. */
      readonly outcome: Extract<ServiceRequestOutcome, "submitted" | "completed">;
      readonly call: SupplyCallRecord;
    }
  | {
      readonly outcome: Extract<ServiceRequestOutcome, "refused">;
      /** The public error the caller answers. */
      readonly error: AppError;
      /** `null` when nothing was sent (the order does not allow it) or no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
    };

/** The service request (OBE-139): one quote or one request of a void, a refund or a change at the source. */
export interface ServiceRequestCall {
  ask(context: ServiceRequestContext, query: ServiceRequestQuery): Promise<ServiceRequestCallResult>;
}

/**
 * The neutral trigger of an inbound message of a source (OBE-139): which order it names, and nothing else. Whatever
 * else the message claims (a ticket, an amount, a status) is not read into it.
 */
export interface NotificationTrigger {
  /**
   * Our reference of the order that the message names, as the order request wrote it in the source's own way; opaque
   * to the engine, which hands it to its caller's look-up of the booking.
   */
  readonly reference: string;
}

/** The notification (OBE-139): reads an inbound message of the source into its trigger. */
export interface NotificationCall {
  /**
   * Pure: no I/O, no clock, and it never throws. The trigger of `message` (the body as it came), or `undefined` when
   * the message is not the source's or names no order.
   */
  read(message: unknown): NotificationTrigger | undefined;
}

// ---- Update order (OBE-137) -----------------------------------------------------------------------------------------

/** Who changes an order: the interface's context and the booking whose order it is (OBE-137). */
export interface UpdateOrderContext extends SupplyCallContext {
  /** `bkg_…`: the booking whose order is changed; the call log names it. */
  readonly bookingId: string;
}

/**
 * The elements of an order that console.bookings.patch replaces, each whole (OBE-137): the names of its contract's
 * ConsoleBookingPatchRequest, which the console's order view holds.
 */
export const UPDATE_ORDER_ELEMENTS = Object.freeze([
  "travelers",
  "contacts",
  "remarks",
  "formOfPayments",
  "ticketingAgreement",
  "automatedProcess",
  "queuingOfficeId",
  "ownerOfficeId",
  "commissions",
  "formOfIdentifications",
] as const);
export type UpdateOrderElement = (typeof UPDATE_ORDER_ELEMENTS)[number];

/** A special request a change adds to the order (OBE-137): its text in upper case and its travellers' ids. */
export interface UpdateOrderRemark {
  readonly text: string;
  readonly travelerIds: readonly string[];
}

/** What a change of an order's details changes (OBE-137; see the file header). */
export type UpdateOrderChange =
  | {
      /** bookings.update: the customer's contacts and the special requests to add. */
      readonly kind: "contacts_and_requests";
      /** The contacts, all of them, as the contract's ContactInput gives them; absent: the contacts stay. */
      readonly contacts?: readonly Schemas["ContactInput"][] | undefined;
      /**
       * The special requests to add, each once, with the order's remarks as the booking knows them (its stored order's,
       * else those of its remark rows: `stored`); absent: the remarks stay.
       */
      readonly specialRequests?:
        | {
            readonly stored: Readonly<Record<string, unknown>>;
            readonly added: readonly UpdateOrderRemark[];
          }
        | undefined;
    }
  | {
      /**
       * console.bookings.patch: the order's elements to replace, each whole, as its contract gives them and merged by
       * the console with the stored order; the source receives them as given.
       */
      readonly kind: "elements";
      readonly elements: { readonly [E in UpdateOrderElement]?: unknown };
    };

/** What Update order changes (OBE-137): the booking's order at its source, and the change. */
export interface UpdateOrderQuery {
  /** The supplier's reference of the order (`bookings.supplier_order_ref`). */
  readonly supplierOrderRef: string;
  /** The booking's offices of the order (`bookings.owner_office_id`, `queuing_office_id`); `null` when unknown. */
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
  /** The booking's reference (`VX…`), which the order's back-office remark names: a change of the remarks keeps it. */
  readonly reference: string;
  /**
   * The booking's stored order snapshot (`bookings.order_snapshot`), opaque: the adapter's own redacted copy, which only
   * it reads (the order's offers); `null` when the booking has none.
   */
  readonly snapshot: unknown;
  /** The supplier offer references of the booking's segments, in their order: the order's offers when the snapshot names none. */
  readonly segmentOfferRefs: readonly string[];
  readonly change: UpdateOrderChange;
}

/** The order as the source answered a change (OBE-137). */
export interface UpdatedOrder {
  /**
   * The order as the source answered the change, redacted by the adapter: what the booking stores of it
   * (`bookings.order_snapshot`) and reads the change back from.
   */
  readonly snapshot: Record<string, unknown>;
  /** The dictionaries of the answer (`bookings.order_dictionaries`), when it has them. */
  readonly dictionaries?: unknown;
}

/** The answer of Update order (OBE-137; see the file header). */
export type UpdateOrderCallResult =
  | {
      readonly outcome: Extract<UpdateOrderOutcome, "applied">;
      readonly order: UpdatedOrder;
      readonly call: SupplyCallRecord;
    }
  | {
      /** A business refusal: nothing changed. */
      readonly outcome: Extract<UpdateOrderOutcome, "refused">;
      /** The public error the caller answers, or reads the outcome's code from. */
      readonly error: AppError;
      /** The refusal's field errors that point into the change, as paths of its elements (`/contacts/0/emailAddress`). */
      readonly fieldErrors?: readonly FieldError[] | undefined;
      /** `null` when no call log row is known for the call. */
      readonly call: SupplyCallRecord | null;
    }
  | {
      /** `version_conflict`: the order changed at the source meanwhile; `not_sent`: the request never reached it. */
      readonly outcome: Extract<UpdateOrderOutcome, "version_conflict" | "not_sent">;
      readonly error: AppError;
      readonly call: SupplyCallRecord | null;
    }
  | {
      /** The change may have been applied: every answer that proves neither the change nor a refusal. */
      readonly outcome: Extract<UpdateOrderOutcome, "unknown">;
      /** The source's error, or, for an answer without an order, an error that says so. */
      readonly error: AppError;
      /** True when the source answered, but the answer holds no order. */
      readonly unreadable?: boolean | undefined;
      readonly call: SupplyCallRecord | null;
    };

/** Update order (OBE-137): one change of a booking order's contact and traveller details at its source. */
export interface UpdateOrderCall {
  update(context: UpdateOrderContext, query: UpdateOrderQuery): Promise<UpdateOrderCallResult>;
}

/** The calls of an adapter, one member per action. */
export interface SupplierCalls<Prepared, UpsellPrepared = unknown> {
  readonly search: SearchCall<Prepared>;
  readonly price: PriceCall;
  /** Create order (OBE-128). */
  readonly createOrder: CreateOrderCall;
  /** Check payable (OBE-142). */
  readonly checkPayable: CheckPayableCall;
  /** Request ticketing (OBE-132). */
  readonly requestTicketing: RequestTicketingCall;
  /** Read order (OBE-134). */
  readonly readOrder: ReadOrderCall;
  /** Cancel or release (OBE-136). */
  readonly cancelOrRelease: CancelOrReleaseCall;
  /** Upsell (OBE-121): present when the declaration's `upsell` is true, and called only then. */
  readonly upsell?: UpsellCall<UpsellPrepared> | undefined;
  /** Find order (OBE-135): present when the declaration's `findOrder` is not `none`, and called only then. */
  readonly findOrder?: FindOrderCall | undefined;
  /** Extras (OBE-130): present when the declaration's `extras` sells bags or seats, and called only then. */
  readonly extras?: ExtrasCall | undefined;
  /** The card-fee quote (OBE-131): present when the declaration's `cardFeeQuote` is true, and called only then. */
  readonly cardFeeQuote?: CardFeeQuoteCall | undefined;
  /**
   * The service request (OBE-139): optional, and called only for a kind that the declaration's `servicing` serves by
   * API or by request.
   */
  readonly serviceRequest?: ServiceRequestCall | undefined;
  /** The notification (OBE-139): optional; an adapter without it reads no inbound message. */
  readonly notification?: NotificationCall | undefined;
  /** Update order (OBE-137): present when the declaration's `updateOrder` is true, and called only then. */
  readonly updateOrder?: UpdateOrderCall | undefined;
}

/** An adapter: the supplier it serves, its capability declaration, its readers and its calls. */
export interface SupplierAdapter<Prepared = unknown, UpsellPrepared = unknown> extends SupplierCalls<
  Prepared,
  UpsellPrepared
> {
  /** The supplier this adapter serves: the value it stores in a row's `supplier`. */
  readonly supplier: string;
  readonly capabilities: SupplierCapabilities;
  readonly readers: SupplierReaders;
}
