// The Amadeus adapter (OBE-112; multi-supplier plan §4.2, ADR-0030 items 1 and 13, OADR-0019 items 1 and 9): the class
// that implements the supplier interface of src/supply/interface/ for Amadeus. It started with its declaration only:
// the supplier it serves and its capabilities. Its readers (OBE-118) and its calls (phases D and E of the plan) join it
// later, each from a file of its own in this folder; its search call joined with OBE-115 ("Search" below), its price
// call with OBE-120 ("Price" below) and its Read order call with OBE-134 ("Read order" below). Like every file of the
// folder it imports no business module (`shopping`, `checkout`, `bookings`, `payments`, `console`, `pricing`; X-060
// step 2), only the interface.
//
// The declaration states what the code does today, one value per row of plan §4.2, with the code behind each value
// (amadeus.adapter.test.ts pins them). Proposed (lead), made after the owner's go for wave 73 and named in the wave's
// report, where the owner may change it: the value of each row below. 2026-11-29: accepted with the owner's go for wave
// 74 ("keep the proposals").
//
//   Row                       Value             Today's code
//   searchLimits.maxJourneys  6                 `FlightSearchAdvancedQuery.originDestinations` has `maxItems: 6` in the
//                                               OTA document, which the request validation enforces
//                                               (common/http/openapi-validation.interceptor.ts); SIMPLE sends 1 or 2
//   searchLimits.maxTravellers 9                `MAX_SEATED_TRAVELERS` of shopping/offers.mapper.ts: at most 9 adults and
//                                               children (SIMPLE), 9 travellers older than two (ADVANCED); infants,
//                                               held or seated, are counted against the adults only
//   searchLimits.currencies   any               `buildAmadeusSearch` sends the search's currency as `currencyCode`; the
//                                               search checks the currency itself (shopping/searches.service.ts:
//                                               `reference.currencies`, at most 2 minor units), not per source
//   extras.bags, extras.seats true              checkout.setAncillaries (checkout/ancillaries.service.ts): checked and
//                                               cabin bags and chargeable seats, priced through Flight Offers Price
//   extras.afterBooking       false             bookings.getAncillaries and bookings.addAncillaries are `deferred`
//                                               (common/http/pending-operations.ts; `POST_BOOKING_ANCILLARIES = false`
//                                               of bookings/allowed-actions.ts)
//   findOrder                 queue_and_remark  the reconciliation of an unknown Flight Create Orders outcome
//                                               (bookings/reconcile.service.ts, step 2): Queue List of the booking queue,
//                                               then the order that carries the remark `VELEXIS <reference>`
//                                               (bookings/order-request.builder.ts `generalRemarksOf`); since OBE-135
//                                               the adapter's own Find order call (find-order-call.ts)
//   ticketing.issuance        now               Flight Order Issue answers with the tickets
//                                               (bookings/ticketing.service.ts, step 3)
//   ticketing.payment         agency            the OTA-merchant form of payment: the OTA settles with the airline on
//                                               its own account (bookings/order-request.builder.ts `buildIssueRequest`)
//   ticketing.ticketNumbersMayBeAbsent false    an issue answer without tickets is a failed attempt
//                                               (bookings/ticketing.service.ts, step 3)
//   servicing.cancel          api               mode `release`: Flight Order Management DELETE of an order without a
//                                               ticket (bookings/cancellation-mode.ts, `DELETE_MODES`)
//   servicing.void            api               mode `void`: the same DELETE voids tickets issued today in the OTA's
//                                               time zone (bookings/cancellation-mode.ts)
//   servicing.refund          request           mode `request_only`: no automatic airline refund, the request goes to
//                                               the staff (bookings/cancellation-mode.ts)
//   servicing.change          none              no change of flights: bookings.update applies contacts and remarks only
//                                               (bookings/booking-changes.service.ts; ota/docs/scope.md §3.3)
//   upsell                    true              flights.upsell calls Branded Fares Upsell (`upsellAirOffers`;
//                                               shopping/upsell.service.ts, since OBE-121 through the engine)
//   cardFeeQuote              true              checkout.createPayment and checkout.updatePayment quote the card fee
//                                               of a hint's brand with Flight Offers Price `include=credit-card-fees`
//                                               (`quoteAirOffers`; payments/card-fees.ts, since OBE-131 through the
//                                               engine)
//   paymentMethods.collected  true              checkout.complete completes a card payment the OTA collected through
//                                               Stripe (bookings/booking-orchestrator.service.ts)
//   paymentMethods.airlineCard true             checkout.completeWithAirlineCard sends the card in Flight Create Orders
//                                               (`sendWithAirlineCard`, create-order-call.ts; OBE-051, since OBE-128
//                                               through the engine)
//   updateOrder               true              bookings.update and console.bookings.patch change the order with
//                                               Flight Order Management PATCH (`patchFlightOrder`; update-order-call.ts,
//                                               since OBE-137 through the engine)
//
// Staff's console.bookings.patch passes Amadeus order elements, extras included, to Flight Order Management PATCH; it
// is a console booking action, which the plan's E3-14 moves through the engine, not the extras step of the flow, so it
// does not make `afterBooking` true.
//
// `maxTravellers` of the interface counts the travellers who take a seat. Today's code does not count a seated infant,
// so an ADVANCED search of 9 travellers older than two and a seated infant passes: 9 is today's limit on the
// travellers older than two. OBE-115 moves today's checks unchanged into the adapter's `prepare`.
//
// Search (OBE-115; plan §4.1, plan key E2-08). The adapter gets its search call, `AmadeusSearchCall` of search-call.ts,
// and with it its one constructor parameter, the client (`AmadeusModule`'s `AmadeusClient`). The engine (src/supply/engine/) calls it;
// no business module does.
//   - `prepare` is today's `buildAmadeusSearch` (search-request.ts), pure: the Flight Offers Search request, or the
//     request's problem with today's path, code and message. It never answers `skipped`: the search limits of the
//     declaration are those the request validation and `buildAmadeusSearch` enforce, and the currency is the search's.
//   - `send` calls Flight Offers Search (GET for SIMPLE, POST for ADVANCED) with the call's ids and the engine's signal,
//     and reads the answer with the adapter's offer reader (offer-reader.ts): the readable offers in the answer's order,
//     each with its rank in the answer, the unreadable ones counted; `empty` when none can be read. A client error
//     (an `AppError`: the connection, the buckets, Amadeus's answer) is the outcome: `timed_out` for `504
//     SUPPLIER_TIMEOUT`, `failed` for any other, with the error the search answers when no other source answers; any
//     other error is a defect and is thrown.
//   - The deadline the engine gives the call (`deadlineMs`) is the client's timeout of Flight Offers Search (limits.ts,
//     30 s), the timeout of today; at the deadline the engine aborts the call's signal, and the client sends nothing
//     more and is not retried (AmadeusCallOptions `signal`).
//   - Beside the interface's members the answer carries what the search stores of it today: the dictionaries and
//     warnings as Amadeus sent them, the one-way combinations by offer reference, and each offer's rank
//     (`AmadeusSearchSupplement`, `AmadeusSearchedOffer`); the engine passes them on (supply-engine.ts).
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// the class `AmadeusSearchCall`, the names of the supplement, the deadline as the client's timeout of the operation,
// and `SUPPLIER_TIMEOUT` as the one error that answers `timed_out`. 2026-11-30: accepted with the owner's go for wave
// 76 ("start the next development wave").
//
// Price (OBE-120; plan §4.1, plan key E2-13). The adapter gets its price call, `AmadeusPriceCall` of price-call.ts, and
// with it its one constructor parameter, the client (`AmadeusModule`'s `AmadeusClient`). The engine
// (src/supply/engine/) calls it for flights.price, for the re-price of checkout.complete and for the later loads of
// flights.getAncillaries and flights.getFareRules; no business module does.
//   - The request is built as before the engine: `buildPricingRequest` (price-request.ts, moved there from
//     shopping/priced-offers.mapper.ts) from the query's offers (the stored payloads, each offer's supplier offer
//     reference being its Amadeus id) and the body's card hints, travellers and `fareRules`; `include` and `forceClass`
//     go to the query. A request it cannot build answers `refused` with today's error (`422 OFFER_COMBINATION_INVALID`
//     with `duplicate` or `travelers_mismatch`, `400 VALIDATION_FAILED` at the field), and nothing is sent.
//   - Then Flight Offers Price (`quoteAirOffers`) with the call's ids: the booking's for a re-price, the search's
//     otherwise, so the call's `supplier_requests` row is linked as before. A client error is the outcome, with the
//     error of today: `sold_out` for `409 SOLD_OUT`, `unavailable` for a `5xx` and `429 RATE_LIMITED`, `refused` for
//     any other (`failedPrice`); any other error is a defect and is thrown.
//   - An answer is read by the adapter's priced-offer reader (priced-offer-reader.ts): `priced` with the confirmed
//     offers in the order of the query and the answer to store, redacted; an answer that does not confirm every offer,
//     once and in its currency, is `unavailable` with today's `502 SUPPLIER_ERROR`. Beside the interface's members a
//     priced answer carries the request as sent, redacted, which the priced offer stores (`AmadeusPriceSupplement`).
//   - The engine gives Price no deadline of its own: the client's timeout of Flight Offers Price (limits.ts) applies,
//     as before the engine.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// the class `AmadeusPriceCall`, the file's name, the supplement and its member `storedRequest`, the answer's type
// (`AmadeusPriceAnswer`), the booking id on the call's context (`AmadeusPriceContext`), the outcome of each client error
// (`failedPrice`), an answer that does not confirm every offer as `unavailable`, and the client's timeout as Price's
// only deadline. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
//
// Read order (OBE-134; plan §4.1, the row "Read order", plan key E3-11). The adapter gets its Read order call,
// `AmadeusReadOrderCall` of read-order-call.ts, and with it its one constructor parameter, the client (`AmadeusModule`'s
// `AmadeusClient`, `AmadeusWorkerModule`'s in the worker), as OBE-115 gives the adapter its search call. The engine
// (src/supply/engine/) calls it for the booking sync and the refreshes (bookings/booking-sync.service.ts); no business
// module does. It reads the order with Flight Order Management GET and answers `order` (the neutral order of
// order-reader.ts `neutralOrderOf`, redacted, and whether every segment is cancelled), `not_found` for Amadeus's `404`
// and `unavailable` for any other client error, with the buckets' wait when they refused the read (read-order-call.ts).
// The constant `AMADEUS_SUPPLIER` moved into supplier.ts, so that order-reader.ts does not import this file, which
// imports it through the call; this file exports it as before.
//
// Upsell (OBE-121; plan §4.1 and §4.2, plan key E2-14). The declaration gains the row `upsell`, true (the row above),
// and the adapter its upsell call, `AmadeusUpsellCall` of upsell-call.ts, on its one constructor parameter, the client.
// The engine (src/supply/engine/) calls it for flights.upsell; no business module does.
//   - `prepare` is today's `buildUpsellRequest` (upsell-request.ts, moved there from shopping/upsell.service.ts with its
//     tests), pure: the Branded Fares Upsell request from the offers' stored payloads (each offer's supplier offer
//     reference being its Amadeus id) and the card hints, or the request's problem (`combination`, `validation`) with
//     today's message, path and code, which the service answers as before (`422 OFFER_COMBINATION_INVALID`, `400
//     VALIDATION_FAILED`). The request is the one the upsell stores and keys its stored upsell by, unchanged.
//   - `send` calls Branded Fares Upsell (`upsellAirOffers`) with the call's ids, the search's included, so its
//     `supplier_requests` row links to the base offer's search as before. A client error is the outcome, with the error
//     of today, by the price call's `failedPrice`: `sold_out` for `409 SOLD_OUT` (error 34651), `unavailable` for a `5xx`
//     and `429 RATE_LIMITED`, `refused` for any other; any other error is a defect and is thrown.
//   - An answer is `priced`: its offers read by the adapter's offer reader in the answer's order, each with its rank in
//     the answer, the unreadable ones counted, none when the answer holds none; beside the interface's members it
//     carries the answer's dictionaries and warnings as Amadeus sent them, which the upsell stores
//     (`AmadeusUpsellSupplement`).
//   - The engine gives the upsell no deadline of its own: the client's timeout of Branded Fares Upsell (limits.ts) applies,
//     as before the engine.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the class `AmadeusUpsellCall`, the files' names, the supplement and its answer type (`AmadeusUpsellAnswer`), each
// client error's outcome by `failedPrice`, and `upsell: true` with the code behind it. 2026-11-30: accepted with the
// owner's go for wave 77 ("and then start wave 77").
//
// Cancel or release (OBE-136; plan §4.1, the row "Cancel or release", plan key E3-13). The adapter gets its Cancel or
// release call, `AmadeusCancelOrderCall` of cancel-order-call.ts, on its one constructor parameter, the client. The
// engine (src/supply/engine/) calls it for bookings.cancel and console.bookings.cancel (bookings/cancellation.service.ts);
// no business module does. It sends Flight Order Management DELETE and answers the six outcomes of the row by
// `deleteFailureOf`, which moved, unchanged, from the cancellation into order-failures.ts with `createFailureKind` (plan
// §4.1: "The Amadeus adapter keeps today's `createFailureKind` unchanged"). The declaration is unchanged: `servicing`
// says `cancel: api` and `void: api`, so the flow keeps today's `release` and same-day `void` for Amadeus, and
// `refund: request` keeps a ticket of an earlier day a request for the staff (bookings/cancellation-mode.ts).
//
// Find order (OBE-135; plan §4.1 and §4.2, plan key E3-12). The adapter gets its Find order call,
// `AmadeusFindOrderCall` of find-order-call.ts, on its one constructor parameter, the client (`AmadeusModule`'s, and
// `AmadeusWorkerModule`'s in the worker). The engine (src/supply/engine/) calls it for the reconciliation of a lost
// Flight Create Orders answer (bookings/reconcile.service.ts) and for the review closure's read of the record locator
// staff give (console/review-closure.service.ts); no business module does. The search of the booking queue and its
// remark moved into it unchanged, with its helpers, their limits and their unit tests, and the review closure's read
// with the office rule of the PNR import; the declaration's `findOrder` stays `queue_and_remark` (find-order-call.ts
// says how each answer comes). The client gives the call the tenant's own offices (`tenantOffices`, its connection
// resolver's), so the adapter keeps its one constructor parameter. Proposed (lead), made after the owner's go for wave
// 77 and named in the wave's report, where the owner may change it: the member `findOrder` and the client's
// `tenantOffices`. 2026-12-01: accepted with the owner's go for wave 78.
//
// Extras (OBE-130; plan §4.1, the row "Price, extras", §4.2, the capability "Extras", and §4.11, plan key E3-07). The
// adapter gets its extras call, `AmadeusExtrasCall` of extras-call.ts, on its one constructor parameter, the client, and
// its price call. The engine (src/supply/engine/) calls it for the catalogue of flights.getAncillaries and of
// checkout.setAncillaries, for checkout.setAncillaries' price with selections and for checkout.complete's re-price with
// the checkout's extras; no business module does. The declaration is unchanged: `extras` says bags and seats, as
// checkout.setAncillaries sells them today, and no extras after booking.
//   - `catalogue` is today's later load of flights.getAncillaries: Flight Offers Price of the priced offer's stored
//     offers with `include=bags,other-services` and `fareRules` false, sent and read by the price call, so it answers as
//     Price answers (`failedPrice`; an answer that does not confirm every offer is `unavailable` with `502
//     SUPPLIER_ERROR`). The request is byte-equal to the load's of before.
//   - `price` builds the request as before the engine: `buildServicesRequest` (services-request.ts, moved there from
//     checkout/ancillaries.service.ts with `selectionOfPointer`, `servicesErrorOf` and their unit tests), from the base
//     priced offer's confirmed offers, the selected extras, the travellers entered so far and `fareRules`. An extra the
//     stored offers cannot carry answers `refused` with today's `422 ANCILLARY_NOT_AVAILABLE`, and nothing is sent. Then
//     Flight Offers Price (`quoteAirOffers`, `include=bags,other-services`) with the call's ids: the booking's for
//     checkout.complete, the search's for checkout.setAncillaries, as before. A client error answers today's public
//     error of the extras step (`servicesErrorOf`) with the outcome of the client's error by `failedPrice`, or `refused`
//     when Amadeus refused a selection, and keeps the client's error as Price answers it (`pricingError`), which
//     checkout.complete answers as before; any other error is a defect and is thrown. An answer is `priced`, with the
//     answer to store and the request as sent, both redacted as checkout.setAncillaries stored them; the base priced
//     offer's priced-offer reader reads the answer, as before.
//   - The engine gives the extras no deadline of their own: the client's timeout of Flight Offers Price applies.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the class `AmadeusExtrasCall`, the files' names, the context's booking id (`AmadeusExtrasContext`), the outcome of each
// client error, and the catalogue as the price call's load. 2026-12-02: accepted with the owner's go for wave 79.
//
// Card-fee quote (OBE-131; plan §4.1 and §4.2, plan key E3-08). The declaration gains the row `cardFeeQuote`, true (the
// row above), and the adapter its card-fee quote call, `AmadeusCardFeeCall` of card-fee-call.ts, on its one
// constructor parameter, the client. The engine (src/supply/engine/) calls it for checkout.createPayment and
// checkout.updatePayment when the priced offer holds no fee of the hint's brand (payments/card-fees.ts); no business
// module does.
//   - Its pure step is today's `cardFeeRequest` (card-fee-request.ts, moved there from payments/card-fees.ts with its
//     tests): the priced offer's confirmed Amadeus offers verbatim, as the stored pricing answer holds them, with
//     `data.payments = [{brand, binNumber, flightOfferIds}]` and the query `include=credit-card-fees` and `forceClass`.
//     The request is the one sent before the engine, byte for byte.
//   - Its call is Flight Offers Price (`quoteAirOffers`) with the call's ids, the search's included, so its
//     `supplier_requests` row links to the priced offer's search as before. A client error is the outcome, with the
//     error of today, by the price call's `failedPrice`: `sold_out` for `409 SOLD_OUT`, `unavailable` for a `5xx` and
//     `429 RATE_LIMITED`, `refused` for any other; any other error is a defect and is thrown.
//   - Its reader is what `quotedCardFee` and `changedFares` read of the answer (card-fee-request.ts, moved there with
//     their tests), through the adapter's priced-offer reader: an answer whose offers have another grand total than
//     the priced ones is `refused` with today's `409 PRICE_CHANGED` (`details.reason: fare_changed`), an entry of the
//     brand in another currency or form `unavailable` with today's `502 SUPPLIER_ERROR`, and otherwise `priced` with
//     the brand's fee summed over the offers, zero when the answer lists none.
//   - The engine gives the quote no deadline of its own: the client's timeout of Flight Offers Price (limits.ts)
//     applies, as before the engine.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change
// it: the class `AmadeusCardFeeCall`, the files' names, each client error's outcome by `failedPrice`, a moved fare as
// `refused` and an unreadable fee as `unavailable`, and `cardFeeQuote: true` with the code behind it. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// Service request and notification (OBE-139; plan key E3-16). The adapter declares neither optional member, so the
// engine calls it for neither (amadeus.adapter.test.ts). Its declaration is unchanged: `void: api` stays the same-day
// void of Cancel or release and `refund: request` the request for the staff (bookings/cancellation-mode.ts), neither of
// them a service request of the adapter's.
//
// Create order (OBE-128; plan §4.1, the row "Create order", plan key E3-05; OADR-0003 points 3 and 9, OADR-0004). The
// adapter gets its Create order call, `AmadeusCreateOrderCall` of create-order-call.ts, on its one constructor
// parameter, the client. The engine (src/supply/engine/) calls it for checkout.complete and
// checkout.completeWithAirlineCard; no business module does. `placement` is the tenant's connection and offices the claim
// stores (the client's `connectionOf`, the resolver the orchestrator called before), and `send` the Flight Create
// Orders of before, built by the adapter's pure step (create-order-request.ts, `buildCreateOrderRequest`, moved there
// from bookings/order-request.builder.ts with its unit tests) and classified by `createFailureKind` (order-failures.ts):
// `created` with the neutral order of `neutralOrderOf`, else `rejected`, `not_sent` or `unknown`, as OADR-0003 point 9
// reads each answer. The airline card is the Amadeus-only extension `sendWithAirlineCard` of the same call, outside the
// common interface: the only reader of the full card (create-order-call.ts). The declaration is unchanged.
//
// Request ticketing (OBE-132; plan §4.1, the row "Request ticketing", and §4.9, steps 7 and 8, plan key E3-09). The
// adapter gets its Request ticketing call, `AmadeusRequestTicketingCall` of request-ticketing-call.ts, on its one
// constructor parameter, the client. The engine (src/supply/engine/) calls it for checkout.complete's issue step; no
// business module does (the ticketing job and the console's issue still call the client until OBE-133 and OBE-137).
// `request` sends the Flight Order Issue of before, built by the adapter's pure step (issue-request.ts,
// `buildIssueRequest`, moved there from bookings/order-request.builder.ts with its unit test), and answers `issued` with
// the neutral order of `neutralOrderOf` and its tickets, else `rejected` or `unknown` (request-ticketing-call.ts says how
// each answer comes). The declaration is unchanged: `ticketing` says `issuance: now` and `payment: agency`, so it never
// answers `accepted` or `balance_refused`.
//
// Check payable (OBE-142; plan §4.1, the row "Check payable", and §4.9, step 4 of the flow, "answers from the created
// order", plan key BM3-01). The adapter gets its Check payable call, `AmadeusCheckPayableCall` of check-payable-call.ts,
// which takes no client: the engine calls it for checkout.complete and checkout.completeWithAirlineCard between Create
// order and the record step, and it answers `payable` from the created order without a request, a token or a
// `supplier_requests` row (Amadeus is paid by the agency, so nothing at Amadeus decides whether the order may be paid).
// A completion sends Amadeus the requests of before. The declaration is unchanged.
//
// Payment methods (OBE-129; plan key E3-06). The declaration gains the row `paymentMethods` (the table above): Amadeus
// takes a payment the OTA collected and the card paid to the airline, which only its airline-card extension
// (`sendWithAirlineCard`) reads; the extension stays outside the common interface. checkout.completeWithAirlineCard asks
// the row before the claim. Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where
// the owner may change it: the values `collected: true` and `airlineCard: true` with the code behind them.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// Update order (OBE-137; plan key E3-14, "Contact change and console booking actions through the engine"). The
// declaration gains the row `updateOrder`, true: bookings.update changes the order's contacts and special requests and
// console.bookings.patch its travellers, contacts, remarks and the other elements staff send, each through one Flight
// Order Management PATCH (bookings/booking-changes.service.ts, console/console-booking-actions.service.ts). The adapter
// gets its Update order call, `AmadeusUpdateOrderCall` of update-order-call.ts, on its one constructor parameter, the
// client; the engine (src/supply/engine/) calls it for both, and no business module calls the client for them. The PATCH
// body is built by the adapter's pure step (update-order-request.ts, the builders of bookings.update moved there with
// their unit tests), byte for byte the body of before, and each failure is classified as update-order-call.ts says.
// The console's other order calls go through the engine too: its retrieve and the reads around its issue through Read
// order (the retrieve with `verbatim`, read-order-call.ts), its issue through Request ticketing with the forms of payment
// staff give (request-ticketing-call.ts). Proposed (lead), made after the owner's go for wave 83 and named in the wave's
// report, where the owner may change it: `updateOrder: true` with the code behind it, and the member `updateOrder`.
// 2026-12-10: accepted with the owner's go for wave 84.
import { Injectable } from "@nestjs/common";
import type { SupplierAdapter, SupplierCapabilities } from "../../interface";
import { AmadeusClient } from "./amadeus.client";
import { AmadeusCancelOrderCall } from "./cancel-order-call";
import { AmadeusCreateOrderCall } from "./create-order-call";
import { AmadeusExtrasCall } from "./extras-call";
import { AmadeusCardFeeCall } from "./card-fee-call";
import { AmadeusCheckPayableCall } from "./check-payable-call";
import { AmadeusFindOrderCall } from "./find-order-call";
import { AmadeusPriceCall } from "./price-call";
import { AmadeusReadOrderCall } from "./read-order-call";
import { AmadeusRequestTicketingCall } from "./request-ticketing-call";
import { AmadeusSearchCall } from "./search-call";
import type { AmadeusSearchRequest } from "./search-request";
import { AMADEUS_SUPPLIER } from "./supplier";
import { AmadeusUpdateOrderCall } from "./update-order-call";
import { AmadeusUpsellCall } from "./upsell-call";
import type { AmadeusUpsellRequest } from "./upsell-request";

/** The supplier this adapter serves: the value of a row's `supplier` (and of `supplier_requests.provider`). */
export { AMADEUS_SUPPLIER };

/** What Amadeus does through today's code, one value per row of plan §4.2 (see the file header). */
export const AMADEUS_CAPABILITIES: SupplierCapabilities = Object.freeze({
  searchLimits: Object.freeze({ maxJourneys: 6, maxTravellers: 9, currencies: "any" as const }),
  extras: Object.freeze({ bags: true, seats: true, afterBooking: false }),
  findOrder: "queue_and_remark",
  ticketing: Object.freeze({ issuance: "now", payment: "agency", ticketNumbersMayBeAbsent: false }),
  servicing: Object.freeze({ cancel: "api", void: "api", refund: "request", change: "none" }),
  upsell: true,
  cardFeeQuote: true,
  paymentMethods: Object.freeze({ collected: true, airlineCard: true }),
  updateOrder: true,
});

/**
 * The Amadeus adapter: its declaration, its search call, its price call, its Create order call, its Check payable call,
 * its Request ticketing call, its Read order call, its upsell call, its Cancel or release call, its Find order call,
 * its extras call, its card-fee quote call and its Update order call (see the file header).
 */
@Injectable()
export class AmadeusAdapter implements Pick<
  SupplierAdapter<AmadeusSearchRequest, AmadeusUpsellRequest>,
  | "supplier"
  | "capabilities"
  | "search"
  | "price"
  | "createOrder"
  | "checkPayable"
  | "requestTicketing"
  | "readOrder"
  | "upsell"
  | "cancelOrRelease"
  | "findOrder"
  | "extras"
  | "cardFeeQuote"
  | "updateOrder"
> {
  readonly supplier = AMADEUS_SUPPLIER;
  readonly capabilities = AMADEUS_CAPABILITIES;
  readonly search: AmadeusSearchCall;
  readonly price: AmadeusPriceCall;
  readonly createOrder: AmadeusCreateOrderCall;
  readonly checkPayable: AmadeusCheckPayableCall;
  readonly requestTicketing: AmadeusRequestTicketingCall;
  readonly readOrder: AmadeusReadOrderCall;
  readonly upsell: AmadeusUpsellCall;
  readonly cancelOrRelease: AmadeusCancelOrderCall;
  readonly findOrder: AmadeusFindOrderCall;
  readonly extras: AmadeusExtrasCall;
  readonly cardFeeQuote: AmadeusCardFeeCall;
  readonly updateOrder: AmadeusUpdateOrderCall;

  constructor(private readonly client: AmadeusClient) {
    this.search = new AmadeusSearchCall(this.client);
    this.price = new AmadeusPriceCall(this.client);
    this.createOrder = new AmadeusCreateOrderCall(this.client);
    this.checkPayable = new AmadeusCheckPayableCall();
    this.requestTicketing = new AmadeusRequestTicketingCall(this.client);
    this.readOrder = new AmadeusReadOrderCall(this.client);
    this.upsell = new AmadeusUpsellCall(this.client);
    this.cancelOrRelease = new AmadeusCancelOrderCall(this.client);
    this.findOrder = new AmadeusFindOrderCall(this.client);
    this.extras = new AmadeusExtrasCall(this.client, this.price);
    this.cardFeeQuote = new AmadeusCardFeeCall(this.client);
    this.updateOrder = new AmadeusUpdateOrderCall(this.client);
  }
}
