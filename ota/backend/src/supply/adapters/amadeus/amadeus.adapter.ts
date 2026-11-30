// The Amadeus adapter (OBE-112; multi-supplier plan §4.2, ADR-0030 items 1 and 13, OADR-0019 items 1 and 9): the class
// that implements the supplier interface of src/supply/interface/ for Amadeus. It started with its declaration only: the
// supplier it serves and its capabilities. Its readers (OBE-118) and its calls (phases D and E of the plan) join it
// later, each from a file of its own in this folder; its search call joined with OBE-115 ("Search" below). Like every file of the folder it imports no business module
// (`shopping`, `checkout`, `bookings`, `payments`, `console`, `pricing`; X-060 step 2), only the interface.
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
//                                               (bookings/order-request.builder.ts `generalRemarksOf`)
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
// and `SUPPLIER_TIMEOUT` as the one error that answers `timed_out`.
import { Injectable } from "@nestjs/common";
import type { SupplierAdapter, SupplierCapabilities } from "../../interface";
import { AmadeusClient } from "./amadeus.client";
import { AmadeusSearchCall } from "./search-call";
import type { AmadeusSearchRequest } from "./search-request";

/** The supplier this adapter serves: the value of a row's `supplier` (and of `supplier_requests.provider`). */
export const AMADEUS_SUPPLIER = "amadeus";

/** What Amadeus does through today's code, one value per row of plan §4.2 (see the file header). */
export const AMADEUS_CAPABILITIES: SupplierCapabilities = Object.freeze({
  searchLimits: Object.freeze({ maxJourneys: 6, maxTravellers: 9, currencies: "any" as const }),
  extras: Object.freeze({ bags: true, seats: true, afterBooking: false }),
  findOrder: "queue_and_remark",
  ticketing: Object.freeze({ issuance: "now", payment: "agency", ticketNumbersMayBeAbsent: false }),
  servicing: Object.freeze({ cancel: "api", void: "api", refund: "request", change: "none" }),
});

/** The Amadeus adapter: its declaration and its search call (see the file header). */
@Injectable()
export class AmadeusAdapter implements Pick<
  SupplierAdapter<AmadeusSearchRequest>,
  "supplier" | "capabilities" | "search"
> {
  readonly supplier = AMADEUS_SUPPLIER;
  readonly capabilities = AMADEUS_CAPABILITIES;
  readonly search: AmadeusSearchCall;

  constructor(private readonly client: AmadeusClient) {
    this.search = new AmadeusSearchCall(this.client);
  }
}
