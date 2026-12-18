// Test support: a fake supplier adapter that implements the supplier interface (src/supply/interface; OBE-110). A
// test scripts its capabilities, the answer of `prepare`, and the outcome, delay and offers of each Search and Price
// call, and reads back every call it received. It lives outside `src`, so no build ships it (multi-supplier plan
// §9.1, ADR-0025 item 7): src/supply/interface/fake-adapter.test.ts proves that the build leaves it out.
//
// What it stores is its own: an offer's payload is `{ supplier, offer }` and a pricing answer is
// `{ supplier, data, flightOffers, warnings }`, so its readers read back what it answered and refuse another
// supplier's data. Delays run on the global timers (vi.useFakeTimers drives them) and end early when the call's signal
// aborts: the engine's deadline. An aborted Search answers `timed_out` and an aborted Price `unavailable`.
// `fakeOrder` builds an order of the fake source as its adapter would read it for the record step (OBE-127): the
// neutral order, without a record locator, with an explicit pay-by instant and a snapshot of its own, already redacted.
//
// Search and Price answers are used in order, one per call; a call with none left gets the default: `empty` for
// Search and `priced` (every offer confirmed as asked) for Price. `prepare` stays pure: it answers what
// `scriptPrepare` set, `prepared` by default, whatever the calls before it.
//
// The booking actions (OBE-114). The adapter interface has no member for them until phase E, so the fake also supplies
// the step of each one in `steps`, which the engine calls (src/supply/engine/supply-engine.ts): an outcome scripted
// with `scriptStep`, used in order, else the first outcome of the action's set. Each step records its request.
//
// Read order (OBE-134) has its member of the interface since: `readOrder.read` answers the outcomes scripted with
// `scriptReadOrder`, used in order, else `order` with a `fakeOrder` of the query's reference (its snapshot the fake's
// own, `{ supplier, order }`), not cancelled; each read is recorded as `readOrder.read` (`readOrder.send` stays the
// step's). The reader of a stored snapshot (`readers.order`) reads the fake's snapshots only: their `order`, and the
// fake's offer payloads in `offers`; another supplier's snapshot has no offers and names no order.
//
// Upsell (OBE-121) has its member of the interface too, and the fake declares it by default (`upsell: true`); a test
// scripts the declaration `upsell: false` to have a source without it. The member stays there either way, so a test
// proves that the flow asks the declaration, not the member. `upsell.prepare` is pure and answers what
// `scriptUpsellPrepare` set, `prepared` with the query by default; `upsell.send` answers the steps scripted with
// `scriptUpsell`, used in order, else `priced` with no offer. Both are recorded (`upsell.prepare`, `upsell.send`).
//
// Cancel or release (OBE-136) has its member of the interface too: `cancelOrRelease.cancel` answers the outcomes
// scripted with `scriptCancelOrRelease`, used in order, else `cancelled`; each failure carries its scripted error, else a
// default one of its outcome. Each cancellation is recorded as `cancelOrRelease.cancel` (`cancelOrRelease.send` stays
// the step's). The fake declares every servicing operation `api` by default; a test scripts the declaration (`servicing`
// by `request`, say) to have a source that cancels by request, and the member stays there either way, so a test proves
// that the flow asks the declaration, not the member.
//
// Find order (OBE-135) has its member of the interface too: `findOrder.find` answers the outcomes scripted with
// `scriptFindOrder`, used in order, else `absent` (`no_remark`, a complete search that found nothing); a `found` answer
// without an order gets a `fakeOrder` of the query's reference. Each search is recorded as `findOrder.find`. The fake
// declares `our_reference` by default; a test scripts the declaration `findOrder: "none"` to have a source without it,
// and the member stays there either way, so a test proves that the flow asks the declaration, not the member.
//
// Extras (OBE-130) have their member of the interface too: `extras.catalogue` answers the steps scripted with
// `scriptExtrasCatalogue`, used in order, else `priced` with every offer confirmed as asked, as Price answers; and
// `extras.price` the steps scripted with `scriptExtrasPrice`, used in order, else `priced` with the fake's answer of the
// query's offers (`{ supplier, data, flightOffers, warnings }`, which its priced-offer reader reads) and the query as the
// stored request; a failure carries its scripted error, else a default one of its outcome, as both its public error and
// its `pricingError` unless one is scripted. Each call is recorded (`extras.catalogue`, `extras.price`). The fake
// declares bags, seats and extras after booking by default; a test scripts the declaration `extras` with neither bags
// nor seats to have a source that sells none, and the member stays there either way, so a test proves that the flow asks
// the declaration, not the member.
//
// The card-fee quote (OBE-131) has its member of the interface too, and the fake declares it by default
// (`cardFeeQuote: true`); a test scripts the declaration `cardFeeQuote: false` to have a source without it, and the
// member stays there either way, so a test proves that the flow asks the declaration, not the member.
// `cardFeeQuote.send` answers the steps scripted with `scriptCardFeeQuote`, used in order, else `priced` with a fee of
// zero in the query's minor units; each failure carries its scripted error, else a default one of its outcome. Each
// quote is recorded as `cardFeeQuote.send` with its context and query.
//
// Create order (OBE-128) has its member of the interface too: `createOrder.placement` answers a placement without a
// connection or offices (`null` each: the fake places its orders nowhere), and `createOrder.send` the outcomes scripted
// with `scriptCreateOrder`, used in order, else `created` with a `fakeOrder` of the query's offers' references; each
// failure carries its scripted error, else a default one of its outcome (`unknown` with `unreadable` only when
// scripted). Each placement is recorded as `createOrder.placement` and each order as `createOrder.create`
// (`createOrder.send` stays the step's). The fake has no airline-card
// extension: it shows an adapter that sells no order with the airline's card.
//
// Payment methods (OBE-129): the fake declares the payment the OTA collects and not the card paid to the airline
// (`paymentMethods: { collected: true, airlineCard: false }`), as it has no airline-card extension; a test scripts the
// declaration `airlineCard: true` to have a source that says it takes the card (the extension stays absent, so the
// engine's own refusal behind the declaration shows).
//
// Request ticketing (OBE-132) has its member of the interface too: `requestTicketing.request` answers the outcomes
// scripted with `scriptRequestTicketing`, used in order, else `issued` with a `fakeOrder` of the query's order
// reference, its offers of the query's references and one e-ticket per traveller (`fakeTicket`); each failure carries
// its scripted error, else a default one of its outcome (`unknown` with `unreadable` only when scripted, and with a
// call record only when scripted `answered`, OBE-137's review), and every outcome but `issued` the warnings scripted
// with it. Each request is recorded as `requestTicketing.request`
// (`requestTicketing.send` stays the step's). The fake declares `ticketing` as the agency's, issued now, by default; a
// test scripts the declaration (`issuance: later`, `payment: supplier_balance`) to have a source paid from a supplier
// balance, and the member answers as scripted either way, so a test proves that the flow asks the declaration.
// 2026-12-09 (OBE-144): FAKE_BALANCE_TICKETING is that declaration, for the tests of the ticketing policy by capability.
//
// Check payable (OBE-142) has its member of the interface too: `checkPayable.check` answers the outcomes scripted with
// `scriptCheckPayable`, used in order, else `payable` with no call record (as an adapter that answers from the created
// order); each failure carries its scripted error, else a default one of its outcome. Each check is recorded as
// `checkPayable.check` (`checkPayable.send` stays the step's).
//
// The service request and the notification (OBE-139) have their optional members of the interface too, there whatever
// the declaration says. `serviceRequest.ask` answers the outcomes scripted with `scriptServiceRequest`, used in order,
// else `quoted` with an amount of 0.00 EUR for a quote and `completed` for a submit; a refusal carries its scripted
// error, else `SUPPLIER_REJECTED`. Each request is recorded as `serviceRequest.ask` (`serviceRequest.send` stays the
// step's). `notification.read` reads the fake's own messages, which `notificationOf` builds (`{ supplier, reference }`
// and whatever else a test makes it claim), into their trigger, the reference alone, and any other message into none;
// each reading is recorded as `notification.read`.
//
// Update order (OBE-137) has its optional member of the interface too, there whatever the declaration says, and the
// fake declares it by default (`updateOrder: true`); a test scripts the declaration `updateOrder: false` to have a source
// without it, and the member stays there either way, so a test proves that the flow asks the declaration, not the
// member. `updateOrder.update` answers the outcomes scripted with `scriptUpdateOrder`, used in order, else `applied` with
// the query's stored snapshot when it is the fake's own, else the fake's snapshot of the query's order (`{ supplier,
// order }`), with the changed elements of a console change over it; each failure carries its scripted error, else a
// default one of its outcome (`unknown` with `unreadable` only when scripted), and a refusal the field errors scripted
// with it. Each change is recorded as `updateOrder.update`
// (`updateOrder.send` stays the step's). Read order answers the source's verbatim answer (`verbatim`) only when a step
// scripts one: the fake has no answer of its own as it came.
//
// The search deadline (OBE-193): the fake's search call declares no deadline by default, so the engine gives it
// `DEFAULT_SEARCH_DEADLINE_MS`; a test that passes `searchDeadlineMs` has it declare that deadline (`deadlineMs`), as the
// Amadeus search call declares its client's timeout, to prove that a rule's deadline replaces the declared one.
//
// The expected debit (2026-12-18, OBE-165, src/supply/interface/adapter.ts `ExpectedDebit`): a source whose declaration
// says `ticketing.payment` `supplier_balance` (FAKE_BALANCE_TICKETING) answers, to a Price query with `askedAt` (a
// pricing stored as a priced offer), the expected debit of its priced answer, as the PKFare adapter does: by default the
// sum of the confirmed offers' `price.grandTotal`, added as decimals, in their currency, with a fee of 0. A scripted
// `priced` step may name its own (`expectedDebit`), or `null` for none: a source that breaks the rule, which the
// repository refuses. The default fake (`agency`) answers none, so every test of it answers as before.
import { AppError, type FieldError } from "@velexis/errors";
import { Decimal } from "decimal.js";
import type { BookingAction } from "../../src/supply/engine/actions";
import type { BookingRequest } from "../../src/supply/engine/hooks";
import type { BookingAnswer, BookingSteps } from "../../src/supply/engine/supply-engine";
import { ACTION_OUTCOMES } from "../../src/supply/interface";
import type {
  CancelOrReleaseCall,
  CancelOrReleaseCallResult,
  CancelOrReleaseContext,
  CancelOrReleaseQuery,
  ExpectedDebit,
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
  FindOrderGap,
  FindOrderQuery,
  NeutralConfirmedOffer,
  NeutralOffer,
  NeutralOrder,
  NeutralOrderTicket,
  NeutralOrderWarning,
  NeutralPricingReply,
  NotificationCall,
  NotificationTrigger,
  OrderPlacement,
  OutcomeOf,
  PriceCall,
  PriceCallResult,
  PriceQuery,
  OrderOfferFareRules,
  ReadOrderCall,
  ReadOrderCallResult,
  ReadOrderContext,
  ReadOrderQuery,
  RequestedOffer,
  RequestTicketingCall,
  RequestTicketingCallResult,
  RequestTicketingContext,
  RequestTicketingQuery,
  SearchCall,
  SearchCallResult,
  SearchPreparation,
  SearchQuery,
  ServiceRequestCall,
  ServiceRequestCallResult,
  ServiceRequestContext,
  ServiceRequestQuery,
  SupplierAdapter,
  SupplierCapabilities,
  SupplierReaders,
  SupplyCallContext,
  UpdateOrderCall,
  UpdateOrderCallResult,
  UpdateOrderContext,
  UpdateOrderQuery,
  UpsellCall,
  UpsellCallResult,
  UpsellPreparation,
  UpsellQuery,
  VerbatimOrderReply,
} from "../../src/supply/interface";

/** The supplier the fake serves unless a test names another one (two fake sources need two names). */
export const FAKE_SUPPLIER = "fake";

/**
 * The fake's default declaration: every capability present, so no step is skipped unless a test says so; the one
 * exception is the airline card, which the fake neither declares nor takes (OBE-129).
 */
export const FAKE_CAPABILITIES: SupplierCapabilities = Object.freeze({
  searchLimits: Object.freeze({ maxJourneys: 6, maxTravellers: 9, currencies: "any" as const }),
  extras: Object.freeze({ bags: true, seats: true, afterBooking: true }),
  findOrder: "our_reference",
  ticketing: Object.freeze({ issuance: "now", payment: "agency", ticketNumbersMayBeAbsent: false }),
  servicing: Object.freeze({ cancel: "api", void: "api", refund: "api", change: "api" }),
  upsell: true,
  cardFeeQuote: true,
  paymentMethods: Object.freeze({ collected: true, airlineCard: false }),
  updateOrder: true,
});

/**
 * The ticketing declaration of a source paid from a supplier balance (OBE-144): it tickets later, from its balance. A
 * test passes it as `capabilities: { ticketing: FAKE_BALANCE_TICKETING }`; the ticketing policy applies to such a source
 * by this declaration (src/supply/engine/ticketing-policy.ts), and the fake's members answer as scripted either way.
 */
export const FAKE_BALANCE_TICKETING: SupplierCapabilities["ticketing"] = Object.freeze({
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: false,
});

/** The fake's prepared request: the query it was prepared from. */
export interface FakePreparedSearch {
  readonly query: SearchQuery;
}

/** The fake's prepared upsell request: the query it was prepared from (OBE-121). */
export interface FakePreparedUpsell {
  readonly query: UpsellQuery;
}

interface Delayed {
  /** How long the fake takes before it answers (milliseconds of the global timers); 0 by default. */
  readonly delayMs?: number;
}

/** One scripted Search answer. */
export type FakeSearchStep = Delayed &
  (
    | {
        readonly outcome: "ok";
        readonly offers: readonly NeutralOffer[];
        readonly unreadable?: number;
        readonly cityOfAirport?: Readonly<Record<string, string>>;
      }
    | { readonly outcome: "empty"; readonly unreadable?: number }
    | { readonly outcome: "failed" | "timed_out"; readonly error?: AppError }
  );

/** One scripted Price answer. */
export type FakePriceStep = Delayed &
  (
    | {
        readonly outcome: "priced";
        /** How the supplier confirms each offer (a changed price, say); as it was asked by default. */
        readonly confirm?: (offer: NeutralOffer) => NeutralOffer;
        readonly warnings?: unknown;
        /**
         * The expected debit a source paid from a supplier balance answers (OBE-165; see the file header): the
         * confirmed offers' total with a fee of 0 by default, this one when given, none when `null`.
         */
        readonly expectedDebit?: ExpectedDebit | null;
      }
    | { readonly outcome: "sold_out" | "refused" | "unavailable"; readonly error?: AppError }
  );

/** One scripted Upsell answer (OBE-121): `priced` with the offers of the other fare families, or a failure. */
export type FakeUpsellStep = Delayed &
  (
    | {
        readonly outcome: "priced";
        readonly offers?: readonly NeutralOffer[];
        readonly unreadable?: number;
        readonly dictionaries?: unknown;
        readonly warnings?: unknown;
      }
    | { readonly outcome: "sold_out" | "refused" | "unavailable"; readonly error?: AppError }
  );

/** One scripted answer of the price with selections (OBE-130). */
export type FakeExtrasPriceStep = Delayed &
  (
    | {
        readonly outcome: "priced";
        /** How the supplier confirms each offer with its extras (a changed price, say); as it was asked by default. */
        readonly confirm?: (offer: NeutralOffer) => NeutralOffer;
        readonly warnings?: unknown;
      }
    | {
        readonly outcome: "sold_out" | "refused" | "unavailable";
        readonly error?: AppError;
        /** The error as Price would answer it; the public error by default. */
        readonly pricingError?: AppError;
      }
  );

/** One scripted Read order answer (OBE-134). */
export type FakeReadOrderStep =
  | {
      readonly outcome: "order";
      /** The order answered; a `fakeOrder` of the query's reference by default. */
      readonly order?: NeutralOrder;
      readonly cancelled?: boolean;
      readonly bags?: unknown;
      readonly fareRules?: readonly OrderOfferFareRules[];
      /** The source's answer as it came (OBE-137), answered when the query asks `verbatim`; none by default. */
      readonly verbatim?: VerbatimOrderReply;
    }
  | { readonly outcome: "not_found"; readonly error?: AppError }
  | { readonly outcome: "unavailable"; readonly error?: AppError; readonly retryAfterMs?: number };

/** One scripted Update order answer (OBE-137). */
export type FakeUpdateOrderStep =
  | {
      readonly outcome: "applied";
      /** The order's snapshot answered; the fake's snapshot of the query's order by default. */
      readonly snapshot?: Record<string, unknown>;
      readonly dictionaries?: unknown;
    }
  | { readonly outcome: "refused"; readonly error?: AppError; readonly fieldErrors?: readonly FieldError[] }
  | { readonly outcome: "version_conflict" | "not_sent"; readonly error?: AppError }
  | { readonly outcome: "unknown"; readonly error?: AppError; readonly unreadable?: boolean };

/** One scripted Cancel or release answer (OBE-136). */
export type FakeCancelStep =
  | { readonly outcome: "cancelled" }
  | {
      readonly outcome: Exclude<CancelOrReleaseCallResult["outcome"], "cancelled">;
      readonly error?: AppError;
    };

/** One scripted Create order answer (OBE-128). */
export type FakeCreateOrderStep =
  | {
      readonly outcome: "created";
      /** The order answered; a `fakeOrder` of the query's offers by default. */
      readonly order?: NeutralOrder;
    }
  | { readonly outcome: "rejected" | "not_sent"; readonly error?: AppError }
  | { readonly outcome: "unknown"; readonly error?: AppError; readonly unreadable?: boolean };

/** One scripted Check payable answer (OBE-142). */
export type FakeCheckPayableStep =
  | { readonly outcome: "payable" }
  | {
      readonly outcome: "refused" | "higher_amount" | "balance_short" | "unknown";
      readonly error?: AppError;
    };

/** One scripted Request ticketing answer (OBE-132). */
export type FakeRequestTicketingStep =
  | {
      readonly outcome: "issued";
      /** The order answered; a `fakeOrder` of the query with one e-ticket per traveller by default. */
      readonly order?: NeutralOrder;
    }
  | { readonly outcome: "accepted"; readonly warnings?: readonly NeutralOrderWarning[] }
  | {
      readonly outcome: "rejected" | "balance_refused";
      readonly error?: AppError;
      readonly warnings?: readonly NeutralOrderWarning[];
    }
  | {
      readonly outcome: "unknown";
      readonly error?: AppError;
      readonly unreadable?: boolean;
      /** The source answered (OBE-137's review): the answer carries a call record, else none. */
      readonly answered?: boolean;
      readonly warnings?: readonly NeutralOrderWarning[];
    };

/** One scripted Find order answer (OBE-135). */
export type FakeFindOrderStep =
  | {
      readonly outcome: "found";
      /** The order answered; a `fakeOrder` of the query's reference by default. */
      readonly order?: NeutralOrder;
      readonly queueEntries?: number;
    }
  | {
      readonly outcome: "absent";
      readonly reason?: "no_order" | "other_office" | "no_remark";
      readonly error?: AppError;
      readonly candidates?: number;
      readonly queueEntries?: number;
    }
  | {
      readonly outcome: "incomplete";
      readonly gap?: FindOrderGap;
      readonly error?: AppError;
      readonly transient?: boolean;
      readonly queueEntries?: number;
    };

/** One scripted card-fee quote answer (OBE-131): `priced` with the fee, or a failure. */
export type FakeCardFeeStep =
  | { readonly outcome: "priced"; readonly fee: string }
  | { readonly outcome: "sold_out" | "refused" | "unavailable"; readonly error?: AppError };

/** One scripted service request answer (OBE-139). */
export type FakeServiceRequestStep =
  | { readonly outcome: "quoted"; readonly amount?: { readonly amount: string; readonly currency: string } }
  | { readonly outcome: "submitted" | "completed" }
  | {
      readonly outcome: "refused";
      readonly error?: AppError;
      /** False when the source refused before anything was sent (no call log row); true by default. */
      readonly sent?: boolean;
    };

/** One scripted answer of a booking action's step. */
export interface FakeActionStep<A extends BookingAction> {
  readonly outcome: OutcomeOf<A>;
  readonly error?: AppError;
  readonly data?: unknown;
}

/** One call of a booking action's step. */
export type FakeStepCall = {
  [A in BookingAction]: {
    readonly action: `${A}.send`;
    readonly context: SupplyCallContext;
    readonly request: BookingRequest;
    readonly outcome: OutcomeOf<A>;
    /** A step answers at once, so nothing aborts it. */
    readonly aborted: false;
  };
}[BookingAction];

/** One call the fake received, in order. */
export type FakeCall =
  | FakeStepCall
  | {
      readonly action: "readOrder.read";
      readonly context: ReadOrderContext;
      readonly query: ReadOrderQuery;
      readonly outcome: ReadOrderCallResult["outcome"];
      /** A read answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "createOrder.placement";
      readonly context: SupplyCallContext;
      /** A placement answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "createOrder.create";
      readonly context: CreateOrderContext;
      readonly query: CreateOrderQuery;
      readonly outcome: CreateOrderCallResult["outcome"];
      /** An order answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "checkPayable.check";
      readonly context: CheckPayableContext;
      readonly query: CheckPayableQuery;
      readonly outcome: CheckPayableCallResult["outcome"];
      /** A check answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "requestTicketing.request";
      readonly context: RequestTicketingContext;
      readonly query: RequestTicketingQuery;
      readonly outcome: RequestTicketingCallResult["outcome"];
      /** A request answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "cancelOrRelease.cancel";
      readonly context: CancelOrReleaseContext;
      readonly query: CancelOrReleaseQuery;
      readonly outcome: CancelOrReleaseCallResult["outcome"];
      /** A cancellation answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "updateOrder.update";
      readonly context: UpdateOrderContext;
      readonly query: UpdateOrderQuery;
      readonly outcome: UpdateOrderCallResult["outcome"];
      /** A change answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "serviceRequest.ask";
      readonly context: ServiceRequestContext;
      readonly query: ServiceRequestQuery;
      readonly outcome: ServiceRequestCallResult["outcome"];
      /** A request answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "notification.read";
      readonly message: unknown;
      /** The trigger the fake read, or `undefined` for a message it does not read. */
      readonly trigger: NotificationTrigger | undefined;
      /** A reading is pure and answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "findOrder.find";
      readonly context: FindOrderContext;
      readonly query: FindOrderQuery;
      readonly outcome: FindOrderCallResult["outcome"];
      /** A search answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | {
      readonly action: "cardFeeQuote.send";
      readonly context: SupplyCallContext;
      readonly query: CardFeeQuery;
      readonly outcome: CardFeeQuoteCallResult["outcome"];
      /** A quote answers at once, so nothing aborts it. */
      readonly aborted: false;
    }
  | { readonly action: "search.prepare"; readonly query: SearchQuery }
  | {
      readonly action: "search.send";
      readonly context: SupplyCallContext;
      readonly request: FakePreparedSearch;
      readonly outcome: SearchCallResult["outcome"];
      /** True when the call's signal aborted it before its answer. */
      readonly aborted: boolean;
    }
  | {
      readonly action: "price.send";
      readonly context: SupplyCallContext;
      readonly query: PriceQuery;
      readonly outcome: PriceCallResult["outcome"];
      readonly aborted: boolean;
    }
  | {
      readonly action: "extras.catalogue";
      readonly context: SupplyCallContext;
      readonly query: ExtrasCatalogueQuery;
      readonly outcome: PriceCallResult["outcome"];
      readonly aborted: boolean;
    }
  | {
      readonly action: "extras.price";
      readonly context: SupplyCallContext;
      readonly query: ExtrasPriceQuery;
      readonly outcome: ExtrasPriceCallResult["outcome"];
      readonly aborted: boolean;
    }
  | { readonly action: "upsell.prepare"; readonly query: UpsellQuery }
  | {
      readonly action: "upsell.send";
      readonly context: SupplyCallContext;
      readonly request: FakePreparedUpsell;
      readonly outcome: UpsellCallResult["outcome"];
      readonly aborted: boolean;
    };

export interface FakeAdapterOptions {
  readonly supplier?: string;
  readonly capabilities?: Partial<SupplierCapabilities>;
  /** The deadline the search call declares (milliseconds; OBE-193); none by default. */
  readonly searchDeadlineMs?: number;
}

const DEFAULT_ERRORS = {
  failed: "SUPPLIER_UNAVAILABLE",
  timed_out: "SUPPLIER_TIMEOUT",
  sold_out: "SOLD_OUT",
  refused: "SUPPLIER_REJECTED",
  unavailable: "SUPPLIER_UNAVAILABLE",
  not_found: "NOT_FOUND",
} as const;

/** The default error of each failed Create order outcome (OBE-128). */
const DEFAULT_CREATE_ORDER_ERRORS = {
  rejected: "SUPPLIER_REJECTED",
  not_sent: "SUPPLIER_UNAVAILABLE",
  unknown: "SUPPLIER_TIMEOUT",
} as const satisfies Readonly<Record<Exclude<CreateOrderCallResult["outcome"], "created">, string>>;

/** The default error of each Check payable outcome but `payable` (OBE-142). */
const DEFAULT_CHECK_PAYABLE_ERRORS = {
  refused: "SUPPLIER_REJECTED",
  higher_amount: "PRICE_CHANGED",
  balance_short: "SUPPLIER_REJECTED",
  unknown: "SUPPLIER_TIMEOUT",
} as const satisfies Readonly<Record<Exclude<CheckPayableCallResult["outcome"], "payable">, string>>;

/** The default error of each failed Request ticketing outcome (OBE-132). */
const DEFAULT_REQUEST_TICKETING_ERRORS = {
  rejected: "TICKETING_FAILED",
  balance_refused: "TICKETING_FAILED",
  unknown: "SUPPLIER_TIMEOUT",
} as const satisfies Readonly<
  Record<Exclude<RequestTicketingCallResult["outcome"], "issued" | "accepted">, string>
>;

/** The default error of each failed Update order outcome (OBE-137). */
const DEFAULT_UPDATE_ORDER_ERRORS = {
  refused: "SUPPLIER_REJECTED",
  version_conflict: "VERSION_CONFLICT",
  not_sent: "SUPPLIER_UNAVAILABLE",
  unknown: "SUPPLIER_TIMEOUT",
} as const satisfies Readonly<Record<Exclude<UpdateOrderCallResult["outcome"], "applied">, string>>;

/** The default error of each failed Cancel or release outcome (OBE-136). */
const DEFAULT_CANCEL_ERRORS = {
  order_not_found: "SUPPLIER_REJECTED",
  refused: "SUPPLIER_REJECTED",
  version_conflict: "VERSION_CONFLICT",
  not_sent: "SUPPLIER_UNAVAILABLE",
  unknown: "SUPPLIER_TIMEOUT",
} as const satisfies Readonly<Record<Exclude<CancelOrReleaseCallResult["outcome"], "cancelled">, string>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Waits `ms` on the global timers, or less when `signal` aborts first. */
function wait(ms: number, signal: AbortSignal): Promise<"elapsed" | "aborted"> {
  if (signal.aborted) {
    return Promise.resolve("aborted");
  }
  if (ms <= 0) {
    return Promise.resolve("elapsed");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("elapsed");
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class FakeAdapter implements SupplierAdapter<FakePreparedSearch, FakePreparedUpsell> {
  readonly supplier: string;
  readonly readers: SupplierReaders;
  /** Search, with the deadline it declares when the options give one (OBE-193). */
  readonly search: SearchCall<FakePreparedSearch> & { readonly deadlineMs?: number };
  readonly price: PriceCall;
  /** Create order (OBE-128): no airline-card extension (see the file header). */
  readonly createOrder: CreateOrderCall;
  /** Check payable (OBE-142): answers as scripted, else `payable` with no call record (see the file header). */
  readonly checkPayable: CheckPayableCall;
  /** Request ticketing (OBE-132): answers as scripted, whatever the declaration says (see the file header). */
  readonly requestTicketing: RequestTicketingCall;
  readonly readOrder: ReadOrderCall;
  /** Cancel or release (OBE-136): there whatever the declaration says (see the file header). */
  readonly cancelOrRelease: CancelOrReleaseCall;
  /** Update order (OBE-137): there whatever the declaration says (see the file header). */
  readonly updateOrder: UpdateOrderCall;
  /** Upsell (OBE-121): there whatever the declaration says (see the file header). */
  readonly upsell: UpsellCall<FakePreparedUpsell>;
  /** Find order (OBE-135): there whatever the declaration says (see the file header). */
  readonly findOrder: FindOrderCall;
  /** Extras (OBE-130): there whatever the declaration says (see the file header). */
  readonly extras: ExtrasCall;
  /** The card-fee quote (OBE-131): there whatever the declaration says (see the file header). */
  readonly cardFeeQuote: CardFeeQuoteCall;
  /** The service request (OBE-139): there whatever the declaration says (see the file header). */
  readonly serviceRequest: ServiceRequestCall;
  /** The notification (OBE-139): reads the fake's own messages (see the file header). */
  readonly notification: NotificationCall;
  /** The step of each booking action (see the file header). */
  readonly steps: Required<BookingSteps>;
  /** Every call received, in order. */
  readonly calls: FakeCall[] = [];

  private declaration: SupplierCapabilities;
  private preparation: (query: SearchQuery) => SearchPreparation<FakePreparedSearch>;
  private readonly searchSteps: FakeSearchStep[] = [];
  private readonly priceSteps: FakePriceStep[] = [];
  private readonly readOrderSteps: FakeReadOrderStep[] = [];
  private readonly createOrderSteps: FakeCreateOrderStep[] = [];
  private readonly checkPayableSteps: FakeCheckPayableStep[] = [];
  private readonly requestTicketingSteps: FakeRequestTicketingStep[] = [];
  private readonly cancelSteps: FakeCancelStep[] = [];
  private readonly updateOrderSteps: FakeUpdateOrderStep[] = [];
  private readonly findOrderSteps: FakeFindOrderStep[] = [];
  private readonly cardFeeSteps: FakeCardFeeStep[] = [];
  private readonly serviceRequestSteps: FakeServiceRequestStep[] = [];
  private upsellPreparation: (query: UpsellQuery) => UpsellPreparation<FakePreparedUpsell>;
  private readonly upsellSteps: FakeUpsellStep[] = [];
  private readonly extrasCatalogueSteps: FakePriceStep[] = [];
  private readonly extrasPriceSteps: FakeExtrasPriceStep[] = [];
  private readonly actionSteps = new Map<BookingAction, unknown[]>();

  constructor(options: FakeAdapterOptions = {}) {
    this.supplier = options.supplier ?? FAKE_SUPPLIER;
    this.declaration = { ...FAKE_CAPABILITIES, ...options.capabilities };
    this.preparation = (query) => ({ kind: "prepared", request: { query } });
    this.upsellPreparation = (query) => ({ kind: "prepared", request: { query } });
    this.readers = {
      supplier: this.supplier,
      offer: { readOffer: (payload) => this.readOffer(payload) },
      pricedOffer: {
        readPricingReply: (body) => this.readPricingReply(body),
        confirmedOffers: (requested, reply) => this.confirmedOffers(requested, reply),
      },
      order: {
        readOffers: (snapshot) => this.snapshotOffers(snapshot),
        orderRefOf: (snapshot) => this.snapshotOrderRef(snapshot),
      },
    };
    this.search = {
      prepare: (query) => {
        this.calls.push({ action: "search.prepare", query });
        return this.preparation(query);
      },
      send: (context, request) => this.sendSearch(context, request),
      ...(options.searchDeadlineMs === undefined ? {} : { deadlineMs: options.searchDeadlineMs }),
    };
    this.price = { send: (context, query) => this.sendPrice(context, query) };
    this.createOrder = {
      placement: (context) => this.placeOrder(context),
      send: (context, query) => this.sendCreateOrder(context, query),
    };
    this.checkPayable = { check: (context, query) => this.sendCheckPayable(context, query) };
    this.requestTicketing = { request: (context, query) => this.sendRequestTicketing(context, query) };
    this.readOrder = { read: (context, query) => this.sendReadOrder(context, query) };
    this.cancelOrRelease = { cancel: (context, query) => this.sendCancel(context, query) };
    this.updateOrder = { update: (context, query) => this.sendUpdateOrder(context, query) };
    this.findOrder = { find: (context, query) => this.sendFindOrder(context, query) };
    this.extras = {
      catalogue: (context, query) => this.sendExtrasCatalogue(context, query),
      price: (context, query) => this.sendExtrasPrice(context, query),
    };
    this.cardFeeQuote = { send: (context, query) => this.sendCardFeeQuote(context, query) };
    this.serviceRequest = { ask: (context, query) => this.askServiceRequest(context, query) };
    this.notification = { read: (message) => this.readNotification(message) };
    this.upsell = {
      prepare: (query) => {
        this.calls.push({ action: "upsell.prepare", query });
        return this.upsellPreparation(query);
      },
      send: (context, request) => this.sendUpsell(context, request),
    };
    this.steps = {
      createOrder: (context, request) => this.sendStep("createOrder", context, request),
      findOrder: (context, request) => this.sendStep("findOrder", context, request),
      checkPayable: (context, request) => this.sendStep("checkPayable", context, request),
      requestTicketing: (context, request) => this.sendStep("requestTicketing", context, request),
      readOrder: (context, request) => this.sendStep("readOrder", context, request),
      cancelOrRelease: (context, request) => this.sendStep("cancelOrRelease", context, request),
      serviceRequest: (context, request) => this.sendStep("serviceRequest", context, request),
      updateOrder: (context, request) => this.sendStep("updateOrder", context, request),
    };
  }

  get capabilities(): SupplierCapabilities {
    return this.declaration;
  }

  /** Replaces the rows given; the others keep their value. */
  scriptCapabilities(rows: Partial<SupplierCapabilities>): this {
    this.declaration = { ...this.declaration, ...rows };
    return this;
  }

  /** What `prepare` answers from now on: one answer for every query, or a pure function of the query. */
  scriptPrepare(
    answer:
      | Exclude<SearchPreparation<FakePreparedSearch>, { kind: "prepared" }>
      | ((query: SearchQuery) => SearchPreparation<FakePreparedSearch>),
  ): this {
    this.preparation = typeof answer === "function" ? answer : () => answer;
    return this;
  }

  /** Adds Search answers, used in order. */
  scriptSearch(...steps: FakeSearchStep[]): this {
    this.searchSteps.push(...steps);
    return this;
  }

  /** Adds Price answers, used in order. */
  scriptPrice(...steps: FakePriceStep[]): this {
    this.priceSteps.push(...steps);
    return this;
  }

  /** What the upsell's `prepare` answers from now on: one problem for every query, or a pure function of the query. */
  scriptUpsellPrepare(
    answer:
      | Exclude<UpsellPreparation<FakePreparedUpsell>, { kind: "prepared" }>
      | ((query: UpsellQuery) => UpsellPreparation<FakePreparedUpsell>),
  ): this {
    this.upsellPreparation = typeof answer === "function" ? answer : () => answer;
    return this;
  }

  /** Adds Upsell answers, used in order. */
  scriptUpsell(...steps: FakeUpsellStep[]): this {
    this.upsellSteps.push(...steps);
    return this;
  }

  /** Adds answers of the extras catalogue, used in order (OBE-130). */
  scriptExtrasCatalogue(...steps: FakePriceStep[]): this {
    this.extrasCatalogueSteps.push(...steps);
    return this;
  }

  /** Adds answers of the price with selections, used in order (OBE-130). */
  scriptExtrasPrice(...steps: FakeExtrasPriceStep[]): this {
    this.extrasPriceSteps.push(...steps);
    return this;
  }

  /** Adds Read order answers, used in order. */
  scriptReadOrder(...steps: FakeReadOrderStep[]): this {
    this.readOrderSteps.push(...steps);
    return this;
  }

  /** Adds Create order answers, used in order (OBE-128). */
  scriptCreateOrder(...steps: FakeCreateOrderStep[]): this {
    this.createOrderSteps.push(...steps);
    return this;
  }

  /** Adds Check payable answers, used in order (OBE-142). */
  scriptCheckPayable(...steps: FakeCheckPayableStep[]): this {
    this.checkPayableSteps.push(...steps);
    return this;
  }

  /** Adds Request ticketing answers, used in order (OBE-132). */
  scriptRequestTicketing(...steps: FakeRequestTicketingStep[]): this {
    this.requestTicketingSteps.push(...steps);
    return this;
  }

  /** Adds Cancel or release answers, used in order (OBE-136). */
  scriptCancelOrRelease(...steps: FakeCancelStep[]): this {
    this.cancelSteps.push(...steps);
    return this;
  }

  /** Adds Update order answers, used in order (OBE-137). */
  scriptUpdateOrder(...steps: FakeUpdateOrderStep[]): this {
    this.updateOrderSteps.push(...steps);
    return this;
  }

  /** Adds Find order answers, used in order (OBE-135). */
  scriptFindOrder(...steps: FakeFindOrderStep[]): this {
    this.findOrderSteps.push(...steps);
    return this;
  }

  /** Adds card-fee quote answers, used in order (OBE-131). */
  scriptCardFeeQuote(...steps: FakeCardFeeStep[]): this {
    this.cardFeeSteps.push(...steps);
    return this;
  }

  /** Adds service request answers, used in order (OBE-139). */
  scriptServiceRequest(...steps: FakeServiceRequestStep[]): this {
    this.serviceRequestSteps.push(...steps);
    return this;
  }

  /**
   * A message of the fake source that names our reference `reference` (OBE-139), with whatever else `claims` makes it
   * claim (a ticket, an amount, a status): its reader reads the reference alone.
   */
  notificationOf(reference: string, claims: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
    return { ...claims, supplier: this.supplier, reference };
  }

  /** The fake's snapshot of `order` with the fake's payloads of `offers` (as `readers.order` reads it). */
  snapshotOf(order: string, offers: readonly NeutralOffer[] = []): Record<string, unknown> {
    return { supplier: this.supplier, order, offers: offers.map((offer) => this.payloadOf(offer)) };
  }

  /** Adds answers of a booking action's step, used in order. */
  scriptStep<A extends BookingAction>(action: A, ...steps: FakeActionStep<A>[]): this {
    this.actionSteps.set(action, [...(this.actionSteps.get(action) ?? []), ...steps]);
    return this;
  }

  /** The calls of one action, in order. */
  callsOf<A extends FakeCall["action"]>(action: A): Array<Extract<FakeCall, { action: A }>> {
    return this.calls.filter((call): call is Extract<FakeCall, { action: A }> => call.action === action);
  }

  /** The payload the fake stores for `offer`. */
  payloadOf(offer: NeutralOffer): unknown {
    return { supplier: this.supplier, offer };
  }

  private readOffer(payload: unknown): NeutralOffer | undefined {
    if (!isRecord(payload) || payload["supplier"] !== this.supplier || !isRecord(payload["offer"])) {
      return undefined;
    }
    const offer = payload["offer"];
    return typeof offer["supplierOfferRef"] === "string" ? (offer as unknown as NeutralOffer) : undefined;
  }

  /** The fake's own snapshot, or `undefined` for another supplier's. */
  private ownSnapshot(snapshot: unknown): Record<string, unknown> | undefined {
    return isRecord(snapshot) && snapshot["supplier"] === this.supplier ? snapshot : undefined;
  }

  private snapshotOffers(snapshot: unknown): Array<{ payload: unknown; offer: NeutralOffer | undefined }> {
    const offers = this.ownSnapshot(snapshot)?.["offers"];
    return (Array.isArray(offers) ? offers : []).map((payload: unknown) => ({
      payload,
      offer: this.readOffer(payload),
    }));
  }

  private snapshotOrderRef(snapshot: unknown): string | undefined {
    const order = this.ownSnapshot(snapshot)?.["order"];
    return typeof order === "string" && order !== "" ? order : undefined;
  }

  private sendReadOrder(context: ReadOrderContext, query: ReadOrderQuery): Promise<ReadOrderCallResult> {
    const step = this.readOrderSteps.shift() ?? { outcome: "order" };
    const call = { supplierRequestId: null, durationMs: 0 };
    let result: ReadOrderCallResult;
    if (step.outcome === "order") {
      const order = step.order ?? {
        ...fakeOrder({ supplierOrderRef: query.supplierOrderRef }),
        snapshot: this.snapshotOf(query.supplierOrderRef),
      };
      result = {
        outcome: "order",
        order,
        cancelled: step.cancelled ?? false,
        ...(step.bags === undefined ? {} : { bags: step.bags }),
        ...(step.fareRules === undefined ? {} : { fareRules: step.fareRules }),
        ...(query.verbatim === true && step.verbatim !== undefined ? { verbatim: step.verbatim } : {}),
        call,
      };
    } else if (step.outcome === "not_found") {
      result = { outcome: "not_found", error: step.error ?? new AppError(DEFAULT_ERRORS.not_found), call };
    } else {
      result = {
        outcome: "unavailable",
        error: step.error ?? new AppError(DEFAULT_ERRORS.unavailable),
        ...(step.retryAfterMs === undefined ? {} : { retryAfterMs: step.retryAfterMs }),
        call: null,
      };
    }
    this.calls.push({ action: "readOrder.read", context, query, outcome: result.outcome, aborted: false });
    return Promise.resolve(result);
  }

  private placeOrder(context: SupplyCallContext): Promise<OrderPlacement> {
    this.calls.push({ action: "createOrder.placement", context, aborted: false });
    return Promise.resolve({ connectionId: null, queuingOfficeId: null, ownerOfficeId: null });
  }

  private sendCreateOrder(
    context: CreateOrderContext,
    query: CreateOrderQuery,
  ): Promise<CreateOrderCallResult> {
    const step = this.createOrderSteps.shift() ?? { outcome: "created" };
    let result: CreateOrderCallResult;
    if (step.outcome === "created") {
      const supplierOrderRef = `fake-order-of-${query.reference}`;
      result = {
        outcome: "created",
        order: step.order ?? {
          ...fakeOrder({ supplierOrderRef }),
          snapshot: this.snapshotOf(supplierOrderRef),
        },
        call: { supplierRequestId: null, durationMs: 0 },
      };
    } else if (step.outcome === "unknown") {
      result = {
        outcome: "unknown",
        error: step.error ?? new AppError(DEFAULT_CREATE_ORDER_ERRORS.unknown),
        ...(step.unreadable === true ? { unreadable: true } : {}),
        call: null,
      };
    } else {
      result = {
        outcome: step.outcome,
        error: step.error ?? new AppError(DEFAULT_CREATE_ORDER_ERRORS[step.outcome]),
        call: null,
      };
    }
    this.calls.push({
      action: "createOrder.create",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  private sendCheckPayable(
    context: CheckPayableContext,
    query: CheckPayableQuery,
  ): Promise<CheckPayableCallResult> {
    const step = this.checkPayableSteps.shift() ?? { outcome: "payable" };
    const result: CheckPayableCallResult =
      step.outcome === "payable"
        ? { outcome: "payable", call: null }
        : {
            outcome: step.outcome,
            error: step.error ?? new AppError(DEFAULT_CHECK_PAYABLE_ERRORS[step.outcome]),
            call: null,
          };
    this.calls.push({
      action: "checkPayable.check",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  private sendRequestTicketing(
    context: RequestTicketingContext,
    query: RequestTicketingQuery,
  ): Promise<RequestTicketingCallResult> {
    const step = this.requestTicketingSteps.shift() ?? { outcome: "issued" };
    const call = { supplierRequestId: null, durationMs: 0 };
    let result: RequestTicketingCallResult;
    if (step.outcome === "issued") {
      let order = step.order;
      if (order === undefined) {
        const offers = query.supplierOfferRefs.map((supplierOfferRef) => fakeOffer({ supplierOfferRef }));
        const placed = fakeOrder({
          supplierOrderRef: query.supplierOrderRef,
          ...(offers.length > 0 ? { offers } : {}),
          snapshot: this.snapshotOf(query.supplierOrderRef, offers),
        });
        order = { ...placed, tickets: placed.travelerIds.map((travelerId) => fakeTicket(travelerId)) };
      }
      result = { outcome: "issued", order, call };
    } else if (step.outcome === "accepted") {
      result = {
        outcome: "accepted",
        call,
        ...(step.warnings === undefined ? {} : { warnings: step.warnings }),
      };
    } else {
      const warnings = step.warnings === undefined ? {} : { warnings: step.warnings };
      const error = step.error ?? new AppError(DEFAULT_REQUEST_TICKETING_ERRORS[step.outcome]);
      result =
        step.outcome === "unknown"
          ? {
              outcome: "unknown",
              error,
              ...(step.unreadable === true ? { unreadable: true } : {}),
              call: step.answered === true ? call : null,
              ...warnings,
            }
          : { outcome: step.outcome, error, call: null, ...warnings };
    }
    this.calls.push({
      action: "requestTicketing.request",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  private sendCancel(
    context: CancelOrReleaseContext,
    query: CancelOrReleaseQuery,
  ): Promise<CancelOrReleaseCallResult> {
    const step = this.cancelSteps.shift() ?? { outcome: "cancelled" };
    const result: CancelOrReleaseCallResult =
      step.outcome === "cancelled"
        ? { outcome: "cancelled", call: { supplierRequestId: null, durationMs: 0 } }
        : {
            outcome: step.outcome,
            error: step.error ?? new AppError(DEFAULT_CANCEL_ERRORS[step.outcome]),
            call: null,
          };
    this.calls.push({
      action: "cancelOrRelease.cancel",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  private sendUpdateOrder(
    context: UpdateOrderContext,
    query: UpdateOrderQuery,
  ): Promise<UpdateOrderCallResult> {
    const step = this.updateOrderSteps.shift() ?? { outcome: "applied" };
    let result: UpdateOrderCallResult;
    if (step.outcome === "applied") {
      const changed = query.change.kind === "elements" ? query.change.elements : {};
      result = {
        outcome: "applied",
        order: {
          snapshot: step.snapshot ?? {
            ...(this.ownSnapshot(query.snapshot) ?? this.snapshotOf(query.supplierOrderRef)),
            ...changed,
          },
          ...(step.dictionaries === undefined ? {} : { dictionaries: step.dictionaries }),
        },
        call: { supplierRequestId: null, durationMs: 0 },
      };
    } else if (step.outcome === "refused") {
      result = {
        outcome: "refused",
        error: step.error ?? new AppError(DEFAULT_UPDATE_ORDER_ERRORS.refused),
        ...(step.fieldErrors === undefined ? {} : { fieldErrors: step.fieldErrors }),
        call: null,
      };
    } else if (step.outcome === "unknown") {
      result = {
        outcome: "unknown",
        error: step.error ?? new AppError(DEFAULT_UPDATE_ORDER_ERRORS.unknown),
        ...(step.unreadable === true ? { unreadable: true } : {}),
        call: null,
      };
    } else {
      result = {
        outcome: step.outcome,
        error: step.error ?? new AppError(DEFAULT_UPDATE_ORDER_ERRORS[step.outcome]),
        call: null,
      };
    }
    this.calls.push({
      action: "updateOrder.update",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  private sendFindOrder(context: FindOrderContext, query: FindOrderQuery): Promise<FindOrderCallResult> {
    const step = this.findOrderSteps.shift() ?? { outcome: "absent" };
    const entries = step.queueEntries === undefined ? {} : { queueEntries: step.queueEntries };
    let result: FindOrderCallResult;
    if (step.outcome === "found") {
      const order = step.order ?? {
        ...fakeOrder({ supplierOrderRef: `fake-order-of-${query.reference}` }),
        snapshot: this.snapshotOf(`fake-order-of-${query.reference}`),
      };
      result = { outcome: "found", order, call: { supplierRequestId: null, durationMs: 0 }, ...entries };
    } else if (step.outcome === "absent") {
      result = {
        outcome: "absent",
        reason: step.reason ?? "no_remark",
        ...(step.error === undefined ? {} : { error: step.error }),
        candidates: step.candidates ?? 0,
        ...entries,
      };
    } else {
      result = {
        outcome: "incomplete",
        gap: step.gap ?? "read_failed",
        error: step.error ?? new AppError(DEFAULT_ERRORS.unavailable),
        transient: step.transient ?? false,
        candidates: 0,
        read: 0,
        unreadable: 0,
        ...entries,
      };
    }
    this.calls.push({ action: "findOrder.find", context, query, outcome: result.outcome, aborted: false });
    return Promise.resolve(result);
  }

  private sendCardFeeQuote(context: SupplyCallContext, query: CardFeeQuery): Promise<CardFeeQuoteCallResult> {
    const step = this.cardFeeSteps.shift() ?? { outcome: "priced", fee: (0).toFixed(query.minorUnits) };
    const call = { supplierRequestId: null, durationMs: 0 };
    const result: CardFeeQuoteCallResult =
      step.outcome === "priced"
        ? { outcome: "priced", fee: step.fee, call }
        : { outcome: step.outcome, error: step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]), call };
    this.calls.push({ action: "cardFeeQuote.send", context, query, outcome: result.outcome, aborted: false });
    return Promise.resolve(result);
  }

  private askServiceRequest(
    context: ServiceRequestContext,
    query: ServiceRequestQuery,
  ): Promise<ServiceRequestCallResult> {
    const step: FakeServiceRequestStep =
      this.serviceRequestSteps.shift() ??
      (query.step === "quote" ? { outcome: "quoted" } : { outcome: "completed" });
    const call = { supplierRequestId: null, durationMs: 0 };
    let result: ServiceRequestCallResult;
    if (step.outcome === "quoted") {
      result = { outcome: "quoted", amount: step.amount ?? { amount: "0.00", currency: "EUR" }, call };
    } else if (step.outcome === "refused") {
      result = {
        outcome: "refused",
        error: step.error ?? new AppError(DEFAULT_ERRORS.refused),
        call: step.sent === false ? null : call,
      };
    } else {
      result = { outcome: step.outcome, call };
    }
    this.calls.push({
      action: "serviceRequest.ask",
      context,
      query,
      outcome: result.outcome,
      aborted: false,
    });
    return Promise.resolve(result);
  }

  /** The trigger of one of the fake's own messages: its reference alone; none for any other message. */
  private readNotification(message: unknown): NotificationTrigger | undefined {
    const reference =
      isRecord(message) && message["supplier"] === this.supplier ? message["reference"] : undefined;
    const trigger = typeof reference === "string" && reference !== "" ? { reference } : undefined;
    this.calls.push({ action: "notification.read", message, trigger, aborted: false });
    return trigger;
  }

  private readPricingReply(body: unknown): NeutralPricingReply {
    const own = isRecord(body) && body["supplier"] === this.supplier ? body : {};
    const flightOffers = own["flightOffers"];
    return {
      data: isRecord(own["data"]) ? own["data"] : {},
      flightOffers: Array.isArray(flightOffers) ? flightOffers : [],
      bookingRequirements: undefined,
      included: {},
      dictionaries: undefined,
      warnings: own["warnings"],
    };
  }

  private confirmedOffers(
    requested: readonly RequestedOffer[],
    reply: NeutralPricingReply,
  ): NeutralConfirmedOffer[] | undefined {
    // As the interface says: an offer of the answer that was not asked for does not matter, even when it cannot be
    // read; a requested offer that cannot be read is one the answer lacks.
    const answered = new Map<string, Array<{ payload: unknown; parsed: NeutralOffer }>>();
    for (const payload of reply.flightOffers) {
      const parsed = this.readOffer(payload);
      if (parsed === undefined) {
        continue;
      }
      answered.set(parsed.supplierOfferRef, [
        ...(answered.get(parsed.supplierOfferRef) ?? []),
        { payload, parsed },
      ]);
    }
    const confirmed: NeutralConfirmedOffer[] = [];
    for (const offer of requested) {
      const matches = answered.get(offer.supplierOfferRef) ?? [];
      const [match] = matches;
      if (matches.length !== 1 || match === undefined || match.parsed.price.currency !== offer.currency) {
        return undefined;
      }
      confirmed.push({
        offerId: offer.id,
        supplierOfferRef: offer.supplierOfferRef,
        payload: match.payload,
        parsed: match.parsed,
      });
    }
    return confirmed;
  }

  private async sendSearch(
    context: SupplyCallContext,
    request: FakePreparedSearch,
  ): Promise<SearchCallResult> {
    const step = this.searchSteps.shift() ?? { outcome: "empty" };
    const started = Date.now();
    const waited = await wait(step.delayMs ?? 0, context.signal);
    const call = { supplierRequestId: null, durationMs: Date.now() - started };
    const result: SearchCallResult =
      waited === "aborted"
        ? { outcome: "timed_out", error: new AppError(DEFAULT_ERRORS.timed_out), call }
        : step.outcome === "ok"
          ? {
              outcome: "ok",
              offers: step.offers.map((offer) => ({ payload: this.payloadOf(offer), offer })),
              unreadable: step.unreadable ?? 0,
              cityOfAirport: step.cityOfAirport ?? {},
              call,
            }
          : step.outcome === "empty"
            ? { outcome: "empty", unreadable: step.unreadable ?? 0, call }
            : {
                outcome: step.outcome,
                error: step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]),
                call,
              };
    this.calls.push({
      action: "search.send",
      context,
      request,
      outcome: result.outcome,
      aborted: waited === "aborted",
    });
    return result;
  }

  private sendStep<A extends BookingAction>(
    action: A,
    context: SupplyCallContext,
    request: BookingRequest,
  ): Promise<BookingAnswer<A>> {
    const scripted = this.actionSteps.get(action)?.shift() as FakeActionStep<A> | undefined;
    const answer: BookingAnswer<A> = scripted ?? { outcome: ACTION_OUTCOMES[action][0] as OutcomeOf<A> };
    this.calls.push({
      action: `${action}.send`,
      context,
      request,
      outcome: answer.outcome,
      aborted: false,
    } as FakeStepCall);
    return Promise.resolve(answer);
  }

  private async sendUpsell(
    context: SupplyCallContext,
    request: FakePreparedUpsell,
  ): Promise<UpsellCallResult & { readonly dictionaries?: unknown; readonly warnings?: unknown }> {
    const step = this.upsellSteps.shift() ?? { outcome: "priced" };
    const started = Date.now();
    const waited = await wait(step.delayMs ?? 0, context.signal);
    const call = { supplierRequestId: null, durationMs: Date.now() - started };
    const result =
      waited === "aborted"
        ? { outcome: "unavailable" as const, error: new AppError(DEFAULT_ERRORS.unavailable), call }
        : step.outcome === "priced"
          ? {
              outcome: "priced" as const,
              offers: (step.offers ?? []).map((offer, position) => ({
                payload: this.payloadOf(offer),
                offer,
                position,
              })),
              unreadable: step.unreadable ?? 0,
              call,
              ...(step.dictionaries === undefined ? {} : { dictionaries: step.dictionaries }),
              ...(step.warnings === undefined ? {} : { warnings: step.warnings }),
            }
          : {
              outcome: step.outcome,
              error: step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]),
              call,
            };
    this.calls.push({
      action: "upsell.send",
      context,
      request,
      outcome: result.outcome,
      aborted: waited === "aborted",
    });
    return result;
  }

  private async sendExtrasCatalogue(
    context: SupplyCallContext,
    query: ExtrasCatalogueQuery,
  ): Promise<PriceCallResult> {
    const step = this.extrasCatalogueSteps.shift() ?? { outcome: "priced" };
    const started = Date.now();
    const waited = await wait(step.delayMs ?? 0, context.signal);
    const call = { supplierRequestId: null, durationMs: Date.now() - started };
    let result: PriceCallResult;
    if (waited === "aborted") {
      result = { outcome: "unavailable", error: new AppError(DEFAULT_ERRORS.unavailable), call };
    } else if (step.outcome !== "priced") {
      result = {
        outcome: step.outcome,
        error: step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]),
        call,
      };
    } else {
      result = this.priced(
        { offers: query.offers, body: {}, include: [], forceClass: query.forceClass },
        step,
        call,
      );
    }
    this.calls.push({
      action: "extras.catalogue",
      context,
      query,
      outcome: result.outcome,
      aborted: waited === "aborted",
    });
    return result;
  }

  private async sendExtrasPrice(
    context: SupplyCallContext,
    query: ExtrasPriceQuery,
  ): Promise<ExtrasPriceCallResult> {
    const step = this.extrasPriceSteps.shift() ?? { outcome: "priced" };
    const started = Date.now();
    const waited = await wait(step.delayMs ?? 0, context.signal);
    const call = { supplierRequestId: null, durationMs: Date.now() - started };
    let result: ExtrasPriceCallResult;
    if (waited === "aborted") {
      const error = new AppError(DEFAULT_ERRORS.unavailable);
      result = { outcome: "unavailable", error, pricingError: error, call };
    } else if (step.outcome !== "priced") {
      const error = step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]);
      result = { outcome: step.outcome, error, pricingError: step.pricingError ?? error, call };
    } else {
      const priced = this.priced(
        {
          offers: query.offers,
          body: { travelers: [...query.travelers], fareRules: query.fareRules },
          include: [],
          forceClass: query.forceClass,
        },
        step,
        call,
      );
      result =
        priced.outcome === "priced"
          ? { outcome: "priced", response: priced.response, storedRequest: { query }, call }
          : { ...priced, pricingError: priced.error };
    }
    this.calls.push({
      action: "extras.price",
      context,
      query,
      outcome: result.outcome,
      aborted: waited === "aborted",
    });
    return result;
  }

  private async sendPrice(context: SupplyCallContext, query: PriceQuery): Promise<PriceCallResult> {
    const step = this.priceSteps.shift() ?? { outcome: "priced" };
    const started = Date.now();
    const waited = await wait(step.delayMs ?? 0, context.signal);
    const call = { supplierRequestId: null, durationMs: Date.now() - started };
    let result: PriceCallResult;
    if (waited === "aborted") {
      result = { outcome: "unavailable", error: new AppError(DEFAULT_ERRORS.unavailable), call };
    } else if (step.outcome !== "priced") {
      result = {
        outcome: step.outcome,
        error: step.error ?? new AppError(DEFAULT_ERRORS[step.outcome]),
        call,
      };
    } else {
      result = this.priced(query, step, call);
    }
    this.calls.push({
      action: "price.send",
      context,
      query,
      outcome: result.outcome,
      aborted: waited === "aborted",
    });
    return result;
  }

  /** Confirms every offer of `query`; an offer whose payload is not the fake's is refused, as a supplier would. */
  private priced(
    query: PriceQuery,
    step: Extract<FakePriceStep, { outcome: "priced" }>,
    call: { supplierRequestId: null; durationMs: number },
  ): PriceCallResult {
    const confirm = step.confirm ?? ((offer: NeutralOffer) => offer);
    const flightOffers: unknown[] = [];
    for (const offer of query.offers) {
      const parsed = this.readOffer(offer.payload);
      if (parsed === undefined) {
        return { outcome: "refused", error: new AppError(DEFAULT_ERRORS.refused), call };
      }
      flightOffers.push(this.payloadOf(confirm(parsed)));
    }
    const response = { supplier: this.supplier, data: {}, flightOffers, warnings: step.warnings };
    const reply = this.readPricingReply(response);
    const offers = this.confirmedOffers(
      query.offers.map((offer) => ({
        id: offer.id,
        supplierOfferRef: offer.supplierOfferRef,
        currency: offer.currency,
      })),
      reply,
    );
    if (offers === undefined) {
      return { outcome: "refused", error: new AppError(DEFAULT_ERRORS.refused), call };
    }
    const expectedDebit = this.expectedDebitOf(query, step, offers);
    return {
      outcome: "priced",
      pricedOffer: { offers, reply },
      response,
      call,
      ...(expectedDebit === undefined ? {} : { expectedDebit }),
    };
  }

  /**
   * The expected debit of a priced answer (OBE-165; see the file header): only a source paid from a supplier balance
   * answers one, to a query with `askedAt`; the step's own, else the confirmed offers' total with a fee of 0.
   */
  private expectedDebitOf(
    query: PriceQuery,
    step: Extract<FakePriceStep, { outcome: "priced" }>,
    offers: readonly NeutralConfirmedOffer[],
  ): ExpectedDebit | undefined {
    if (this.declaration.ticketing.payment !== "supplier_balance" || query.askedAt === undefined) {
      return undefined;
    }
    if (step.expectedDebit !== undefined) {
      return step.expectedDebit ?? undefined;
    }
    const total = offers.reduce((sum, offer) => sum.plus(offer.parsed.price.grandTotal), new Decimal(0));
    return { amount: total.toFixed(), currency: offers[0]?.parsed.price.currency ?? "", fee: "0" };
  }
}

let offerCount = 0;

/**
 * A neutral offer for tests: one adult, one segment from LHR to JFK, 400.00 in EUR. `overrides` replace whole
 * members; the reference is `fake-<n>` unless given.
 */
export function fakeOffer(overrides: Partial<NeutralOffer> = {}): NeutralOffer {
  offerCount += 1;
  return {
    supplierOfferRef: `fake-${offerCount}`,
    source: "GDS",
    itineraries: [
      {
        duration: "PT8H",
        durationMinutes: 480,
        segments: [
          {
            id: "1",
            departure: { iataCode: "LHR", terminal: null, at: "2027-03-01T10:00:00" },
            arrival: { iataCode: "JFK", terminal: null, at: "2027-03-01T13:00:00" },
            carrierCode: "ZZ",
            number: "100",
            operatingCarrier: null,
            aircraft: null,
            duration: "PT8H",
            durationMinutes: 480,
            numberOfStops: 0,
            stops: [],
            co2Emissions: [],
            blacklistedInEU: undefined,
          },
        ],
      },
    ],
    travelerPricings: [
      {
        travelerId: "1",
        travelerType: "ADULT",
        fareOption: "STANDARD",
        associatedAdultId: null,
        total: "400.00",
        base: "300.00",
        taxes: [{ code: "GB", amount: "100.00" }],
        fareDetails: [
          {
            segmentId: "1",
            cabin: "ECONOMY",
            fareBasis: null,
            brandedFare: null,
            brandedFareLabel: null,
            bookingClass: "Y",
            isAllotment: undefined,
            checkedBags: { quantity: 1, weight: null, weightUnit: null },
            cabinBags: null,
            amenities: [],
          },
        ],
      },
    ],
    price: { currency: "EUR", total: "400.00", base: "300.00", grandTotal: "400.00", fees: [] },
    validatingAirlineCodes: ["ZZ"],
    lastTicketingDate: null,
    lastTicketingDateTime: null,
    numberOfBookableSeats: 9,
    instantTicketingRequired: false,
    paymentCardRequired: undefined,
    oneWay: undefined,
    isUpsellOffer: undefined,
    upsellFlightOfferIds: [],
    refundable: null,
    changeable: null,
    ...overrides,
  };
}

/** A call context for tests, with a signal that nothing aborts unless `signal` is given. */
export function fakeCallContext(overrides: Partial<SupplyCallContext> = {}): SupplyCallContext {
  return {
    tenantId: "ten_fake",
    environment: "test",
    operation: "flights.search",
    requestId: "req_fake",
    signal: new AbortController().signal,
    ...overrides,
  };
}

let orderCount = 0;
let ticketCount = 0;

/**
 * An e-ticket of the fake source for `travelerId` (OBE-132): `ETICKET`, `ISSUED`, a number of its own
 * (`999-<10 digits>`), no segment, and details of the fake's own, already redacted.
 */
export function fakeTicket(
  travelerId: string | null,
  overrides: Partial<NeutralOrderTicket> = {},
): NeutralOrderTicket {
  ticketCount += 1;
  return {
    documentType: "ETICKET",
    documentNumber: `999-${String(ticketCount).padStart(10, "0")}`,
    documentStatus: "ISSUED",
    travelerId,
    segmentIds: [],
    details: { supplier: FAKE_SUPPLIER },
    ...overrides,
  };
}

/**
 * A neutral order of the fake source for the record step (OBE-127): the offers of `offers` (one `fakeOffer` by
 * default) and their travellers, no record locator, no ticket, the pay-by instant `2027-02-26T12:00:00Z` and a snapshot
 * of the fake's own (`{ supplier, order }`), with none of the optional members. `overrides` replace whole members;
 * the reference is `fake-order-<n>` unless given.
 */
export function fakeOrder(overrides: Partial<NeutralOrder> = {}): NeutralOrder {
  orderCount += 1;
  const supplierOrderRef = overrides.supplierOrderRef ?? `fake-order-${orderCount}`;
  const offers = overrides.offers ?? [fakeOffer()];
  return {
    supplierOrderRef,
    recordLocator: null,
    offers,
    travelerIds: [
      ...new Set(offers.flatMap((offer) => offer.travelerPricings.map((pricing) => pricing.travelerId))),
    ],
    tickets: [],
    payBy: { kind: "instant", at: "2027-02-26T12:00:00Z" },
    snapshot: { supplier: FAKE_SUPPLIER, order: supplierOrderRef },
    warnings: [],
    ...overrides,
  };
}
