// The ticketing policy by capability (OBE-144; multi-supplier plan §4.9, its last bullet, plan key BM3-03; OADR-0019
// open question 2, confirmed by the owner on 2026-12-09, the exception to its items 2 and 3; OADR-0008 point 1 and its
// dated note of 2026-12-09). One pure rule decides how the OTA's `storefront_settings.ticketing_policy` applies to a
// source, by the source's declared ticketing capability alone (supply/interface/capabilities.ts, the row `ticketing`),
// never by a supplier's name:
//
//   Source's ticketing payment    issue_at_booking       issue_after_payment    manual_review
//   agency                        issue_at_booking       issue_after_payment    manual_review
//   supplier_balance              issue_after_payment    issue_after_payment    not offered
//
// "Not offered": the OTA gets none of the source's content. The engine leaves the source out of a search at Search's
// pre-action point, before any handler and with no adapter call (supply-engine.ts, `searchPreAction`; the source's
// `flight_search_sources` row says `skipped` with the reason TICKETING_POLICY_SKIP_REASON), and checkout.complete
// refuses a checkout of the source before the claim and any supplier call (bookings/booking-orchestrator.service.ts,
// step 0: `422 UNPROCESSABLE`, `details.reason` `offer_not_bookable`). `issue_at_booking` runs as `issue_after_payment`
// for such a source: the order is created without the issue flag and ticketing is requested after the capture
// (bookings/order-request.builder.ts, `issueAtCreate`), so the supplier's balance never pays a ticket before the
// traveller's money is captured. A source paid by the agency (Amadeus) keeps every policy as before.
//
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the names of this file, `ticketingPolicyOf`, `SourceTicketingPolicy`, the value `not_offered` and the skip reason's
// text `ticketing_policy`.
// 2026-12-10: accepted with the owner's go for wave 84.
import type { TicketingCapability } from "../interface";

/** The OTA's ticketing policies (`storefront_settings.ticketing_policy`, the contract's IssuancePolicy). */
export const TICKETING_POLICIES = Object.freeze([
  "issue_at_booking",
  "issue_after_payment",
  "manual_review",
] as const);
export type TicketingPolicy = (typeof TICKETING_POLICIES)[number];

/** The policy a source runs under, or `not_offered`: the OTA gets none of the source's content. */
export type SourceTicketingPolicy = TicketingPolicy | "not_offered";

/** The skip reason of a source the ticketing policy leaves out of a search (`flight_search_sources.skip_reason`). */
export const TICKETING_POLICY_SKIP_REASON = "ticketing_policy";

/** Whether a source's declaration says that it pays its tickets from a supplier balance (`payment: supplier_balance`). */
export function paidFromSupplierBalance(ticketing: Pick<TicketingCapability, "payment">): boolean {
  return ticketing.payment === "supplier_balance";
}

/** The policy a source runs under, by its ticketing capability and the OTA's policy (see the table above). */
export function ticketingPolicyOf(
  ticketing: Pick<TicketingCapability, "payment">,
  policy: TicketingPolicy,
): SourceTicketingPolicy {
  if (!paidFromSupplierBalance(ticketing)) {
    return policy;
  }
  return policy === "manual_review" ? "not_offered" : "issue_after_payment";
}

/** The OTA's policy of a stored value, or `undefined` for a value that is not one (never stored: the CHECK refuses it). */
export function ticketingPolicyFrom(value: unknown): TicketingPolicy | undefined {
  return TICKETING_POLICIES.find((policy) => policy === value);
}
