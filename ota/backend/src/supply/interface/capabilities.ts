// What an adapter can do, declared in code (multi-supplier plan §4.2, its capability table; OADR-0019 item 9,
// proposed; OBE-110). The flow skips a step whose capability is missing and never tests a supplier's name.
//
//   Row            Values                                                    When missing
//   searchLimits   journeys, travellers, currencies                          the source is skipped for that query
//   extras         bags, seats, after booking                                the step is skipped for that booking
//   findOrder      by queue and remark, by our reference, none               a lost answer goes to staff
//   ticketing      now or later; paid by the agency or from a supplier       required
//                  balance; ticket numbers may be absent
//   servicing      cancel, void, refund, change: by API, by request, none    today's "request only" path
//
// Every row is required, so a declaration states each one: a missing capability is a value (`false`, `none`, or a
// limit the query exceeds), never an absent member. Types and constants only: capabilities.test.ts pins the rows and
// values against the plan's table.
//
// 2026-11-30 (OBE-121; plan key E2-14, "Upsell as a capability, skipped when missing"): a sixth row, after the plan's
// five, which the plan's table does not hold:
//
//   upsell         true or false                                             the step is skipped for that offer
//
// A source that declares `upsell: false` gets no upsell call: flights.upsell answers today's `no_upsell`, an upsell
// without alternatives, with no adapter call (shopping/upsell.service.ts). A source that declares it has an upsell
// call (adapter.ts, `UpsellCall`), which the engine runs with the hooks of Price (supply-engine.ts). Proposed (lead),
// made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the row's name
// `upsell`, its values (a boolean), its place after the plan's rows and the value `skip_step` of
// WHEN_CAPABILITY_MISSING for it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
//
// 2026-12-01 (OBE-131; plan key E3-08, "Card-fee quote as a capability (`card-fees.ts:373` and its reader)"): a seventh
// row, after the upsell, which the plan's table does not hold either:
//
//   cardFeeQuote   true or false                                             the step is skipped for that payment
//
// A source that declares `cardFeeQuote: false` gets no card-fee quote call: the card fee of a payment for its priced
// offer is the OTA's own `payment_card` fee lines with a supplier fee of zero, and no adapter call is made
// (payments/card-fees.ts). A source that declares it has a card-fee quote call (adapter.ts, `CardFeeQuoteCall`), which
// the engine routes by the priced offer's row (supply-engine.ts). Proposed (lead), made after the owner's go for wave
// 78 and named in the wave's report, where the owner may change it: the row's name `cardFeeQuote`, its values (a
// boolean), its place after the upsell and the value `skip_step` of WHEN_CAPABILITY_MISSING for it. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// 2026-12-08 (OBE-129; plan key E3-06, "... the airline-card completion (refused for a source without that payment
// method)"): an eighth row, after the card-fee quote, which the plan's table does not hold either:
//
//   paymentMethods collected, airline card                                   the method is refused for that checkout
//
// `collected` is a payment the OTA collects through its payment provider (checkout.createPayment's card, which
// checkout.complete completes); `airlineCard` is the card paid to the airline with the order
// (checkout.completeWithAirlineCard). A source that declares `airlineCard: false` gets no airline-card completion:
// checkout.completeWithAirlineCard answers `403 FEATURE_DISABLED` (`details.feature: airlineCard`), the answer of the
// method switched off, before the claim and before any supplier call (bookings/booking-orchestrator.service.ts, step 0).
// The airline-card call itself stays outside the common interface (the engine's `AirlineCardOrderExtension`), and the
// engine still refuses a card for an adapter without that extension, behind this row. The go for wave 82 (2026-12-08)
// accepts the row itself (the block's note of 2026-11-25). Proposed (lead), made after the owner's go for wave 82 and
// named in the wave's report, where the owner may change it: the row's name `paymentMethods`, its values (`collected`
// and `airlineCard`, each a boolean), its place after the card-fee quote and the value `refuse_method` of
// WHEN_CAPABILITY_MISSING for it.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// 2026-12-09 (OBE-137; plan key E3-14, "the console action list reads the capabilities"): a ninth row, after the
// payment methods, which the plan's table does not hold either:
//
//   updateOrder    true or false                                             the change is refused for that booking
//
// `true` is a source that changes an order's contact and traveller details (Update order, outcomes.ts, with its call
// `updateOrder` of adapter.ts). A source that declares `updateOrder: false` gets no Update order call: bookings.update
// and console.bookings.patch refuse the change with `409 BOOKING_NOT_MODIFIABLE` before any adapter call, and the
// console's `canPatch` is false with its reason (console/console-bookings.mapper.ts `consoleActionsOf`). The go for
// wave 83 (2026-12-09) accepts the operation with its capability (the block's note of 2026-11-25). Proposed (lead),
// made after the owner's go for wave 83 and named in the wave's report, where the owner may change it: the row's name
// `updateOrder`, its values (a boolean), its place after the payment methods and the value `refuse_change` of
// WHEN_CAPABILITY_MISSING for it.
// 2026-12-10: accepted with the owner's go for wave 84.

/**
 * The rows of the declaration, in the order of the plan's table, then the upsell (OBE-121), the card-fee quote (OBE-131),
 * the payment methods (OBE-129) and the order's update (OBE-137).
 */
export const CAPABILITY_ROWS = Object.freeze([
  "searchLimits",
  "extras",
  "findOrder",
  "ticketing",
  "servicing",
  "upsell",
  "cardFeeQuote",
  "paymentMethods",
  "updateOrder",
] as const);
export type CapabilityRow = (typeof CAPABILITY_ROWS)[number];

/** What the flow does when a row's capability is missing (the plan's column "When missing"). */
export const WHEN_CAPABILITY_MISSING = Object.freeze({
  /** The source is skipped for that query (Search answers `skipped`). */
  searchLimits: "skip_source",
  /** The step is skipped for that booking. */
  extras: "skip_step",
  /** A lost answer to Create order goes to staff. */
  findOrder: "to_staff",
  /** Never missing: every adapter declares how it tickets. */
  ticketing: "required",
  /** The operation takes today's "request only" path. */
  servicing: "request_only",
  /** The upsell is skipped for that offer: no adapter call, today's `no_upsell` answer (OBE-121). */
  upsell: "skip_step",
  /** The card-fee quote is skipped for that payment: no adapter call, a supplier fee of zero (OBE-131). */
  cardFeeQuote: "skip_step",
  /** The payment method is refused for that checkout: `403 FEATURE_DISABLED`, nothing sent (OBE-129). */
  paymentMethods: "refuse_method",
  /** The change of the order's details is refused for that booking: `409 BOOKING_NOT_MODIFIABLE`, nothing sent (OBE-137). */
  updateOrder: "refuse_change",
} as const satisfies Readonly<Record<CapabilityRow, string>>);

/** The queries a source can serve; a query beyond one of them skips the source. */
export interface SearchLimits {
  /** The most journeys (origin-destination pairs) of one search. */
  readonly maxJourneys: number;
  /** The most travellers who take a seat in one search (held infants are not counted). */
  readonly maxTravellers: number;
  /** The currencies the source quotes (ISO 4217 codes), or `any`. */
  readonly currencies: "any" | readonly string[];
}

/** The extras a source sells: bags, seats, and extras added after booking. */
export const EXTRAS = Object.freeze(["bags", "seats", "afterBooking"] as const);
export type Extra = (typeof EXTRAS)[number];
export type ExtrasCapability = { readonly [E in Extra]: boolean };

/** How a source finds an order after a lost answer: by queue and remark, by our reference, or not at all. */
export const FIND_ORDER_MODES = Object.freeze(["queue_and_remark", "our_reference", "none"] as const);
export type FindOrderMode = (typeof FIND_ORDER_MODES)[number];

/** When the ticket is issued: in the answer to the ticketing request, or later. */
export const TICKET_ISSUANCE = Object.freeze(["now", "later"] as const);
export type TicketIssuance = (typeof TICKET_ISSUANCE)[number];

/** Who pays the ticket: the agency, or the source from its supplier balance. */
export const TICKET_PAYMENT = Object.freeze(["agency", "supplier_balance"] as const);
export type TicketPayment = (typeof TICKET_PAYMENT)[number];

export interface TicketingCapability {
  readonly issuance: TicketIssuance;
  readonly payment: TicketPayment;
  /** True when an issued booking may come without ticket numbers. */
  readonly ticketNumbersMayBeAbsent: boolean;
}

/** The after-sales operations of the row "Cancel, void, refund, change". */
export const SERVICE_OPERATIONS = Object.freeze(["cancel", "void", "refund", "change"] as const);
export type ServiceOperation = (typeof SERVICE_OPERATIONS)[number];

/** How a source serves an after-sales operation: by API, by request, or not at all. */
export const SERVICE_MODES = Object.freeze(["api", "request", "none"] as const);
export type ServiceMode = (typeof SERVICE_MODES)[number];
export type ServicingCapability = { readonly [O in ServiceOperation]: ServiceMode };

/**
 * The ways a source's orders may be paid at checkout (OBE-129): collected by the OTA through its payment provider, or
 * the card paid to the airline with the order.
 */
export const PAYMENT_METHODS = Object.freeze(["collected", "airlineCard"] as const);
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type PaymentMethodsCapability = { readonly [M in PaymentMethod]: boolean };

/** An adapter's capability declaration: one value per row of the plan's table. */
export interface SupplierCapabilities {
  readonly searchLimits: SearchLimits;
  readonly extras: ExtrasCapability;
  readonly findOrder: FindOrderMode;
  readonly ticketing: TicketingCapability;
  readonly servicing: ServicingCapability;
  /** True when the source offers the other fare families of an offer's flights (OBE-121). */
  readonly upsell: boolean;
  /** True when the source quotes its fee for a card brand on a priced offer's offers (OBE-131). */
  readonly cardFeeQuote: boolean;
  /** The payment methods the source takes, the card paid to the airline among them (OBE-129). */
  readonly paymentMethods: PaymentMethodsCapability;
  /** True when the source changes an order's contact and traveller details (Update order, OBE-137). */
  readonly updateOrder: boolean;
}
