// The Amadeus requests of the booking orchestration (OBE-042; ota/docs/architecture-booking.md §1 step 2, OADR-0003
// point 3, OADR-0008 point 1, the contract's checkout.complete steps 5 and 7). Pure functions: no I/O, no clock.
//
// 2026-12-07 (OBE-128; multi-supplier plan §4.1, the row "Create order", plan key E3-05): Flight Create Orders became
// the Amadeus adapter's pure step of Create order. `buildCreateOrderRequest` moved, unchanged, with the names it is
// built from and its unit tests, into src/supply/adapters/amadeus/create-order-request.ts (whose header describes the
// request); the orchestrator sends the order through the ingestion engine. This file keeps a re-export of the builder
// and of those names until OBE-141 (20 test files import the builder here; the lead's rulings S4 and S16), so it is on
// X-060's list (`ADAPTER_IMPORT_LIST` of eslint.config.mjs) with OBE-141 as the task that removes the entry. The
// traveller, contact and remark types are the interface's (`OrderTraveler`, `OrderContact`, `OrderRemark`, and
// `OrderQueue` as `BookingQueue`), under the names they had here.
//
// What stays here: whether the order is issued at its creation (`issueAtCreate`, `requiresInstantTicketing`), the
// remarks' sub-types that the record step and the booking changes write, and the travellers of a re-price.
//
// 2026-12-08 (OBE-132; multi-supplier plan §4.1, the row "Request ticketing", plan key E3-09): Flight Order Issue
// became the Amadeus adapter's pure step of Request ticketing. `buildIssueRequest` and `IssueOrderRequest` moved,
// unchanged, with their unit test into src/supply/adapters/amadeus/issue-request.ts; the orchestrator's issue step
// requests ticketing through the ingestion engine. This file keeps a re-export of both until OBE-141, for the ticketing
// job, the console's issue and the four integration tests that import the builder here (the block's note of
// 2026-12-08), so it stays on X-060's list with OBE-141 as the task that removes the entry.
import type { components } from "@velexis/api-types";
import type { OrderQueue, OrderTraveler } from "../supply/interface";

export {
  amadeusOfferIdsOf,
  amadeusOrderContactOf,
  amadeusTravelerOf,
  buildCreateOrderRequest,
  formOfPaymentsOf,
  generalRemarksOf,
  ORDER_FORM_OF_PAYMENT,
  type CreateOrderRequest,
  type OrderRequestInput,
  type OtherPaymentMethod,
} from "../supply/adapters/amadeus/create-order-request";
export { buildIssueRequest, type IssueOrderRequest } from "../supply/adapters/amadeus/issue-request";
export type { OrderContact, OrderRemark, OrderTraveler } from "../supply/interface";

type Schemas = components["schemas"];

/** `storefront_settings.ticketing_policy` (IssuancePolicy). */
export type TicketingPolicy = Schemas["IssuancePolicy"];

/** The general remark type of the `VELEXIS <reference>` remark (contract step 5). */
export const VELEXIS_REMARK_SUBTYPE = "BACKOFFICE";

/** The general remark type of the traveller's special requests (checkout_remarks). */
export const SPECIAL_REQUEST_SUBTYPE = "GENERAL_MISCELLANEOUS";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The tenant's booking queue (`storefront_settings`), or none. */
export type BookingQueue = OrderQueue;

/** `issue` of Flight Create Orders: `issue_at_booking`, or an offer that must be ticketed at once (OADR-0008 point 1). */
export function issueAtCreate(policy: TicketingPolicy, instantTicketingRequired: boolean): boolean {
  return policy === "issue_at_booking" || instantTicketingRequired;
}

/** Whether any offer must be ticketed at once (`instantTicketingRequired`). */
export function requiresInstantTicketing(flightOffers: readonly unknown[]): boolean {
  return flightOffers.some((offer) => isRecord(offer) && offer["instantTicketingRequired"] === true);
}

/** An object without the keys whose value is `null` or `undefined`. */
function compact(entries: Record<string, unknown>): JsonObject {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== null && value !== undefined),
  );
}

/**
 * The travellers a re-price sends to Flight Offers Price when one of them carries discount data (contract step 4):
 * their id, date of birth and discount entries, the fields the pricing uses.
 */
export function pricingTravelersOf(travelers: readonly OrderTraveler[]): JsonObject[] {
  return travelers.map((traveler) =>
    compact({
      id: traveler.travelerId,
      dateOfBirth: traveler.dateOfBirth,
      discountEligibility:
        traveler.discounts.length > 0 ? traveler.discounts.map((entry) => ({ ...entry })) : undefined,
    }),
  );
}
