// The Amadeus adapter's pure step of Request ticketing (OBE-132, its step 1; multi-supplier plan §4.1, the row "Request
// ticketing", plan key E3-09): the Flight Order Issue request of a booking's order, moved here unchanged from
// bookings/order-request.builder.ts (OBE-042; the contract's checkout.complete step 7), with its unit test
// (issue-request.test.ts). Pure: no I/O, no clock. bookings/order-request.builder.ts keeps a re-export of
// `buildIssueRequest` and `IssueOrderRequest` until OBE-141, for the files that import it there (the ticketing job and
// the console's issue, and four integration tests); the file stays on X-060's list until then.
//
// Flight Order Issue (`POST /v1/booking/flight-orders/{id}/issuance`), `data.formOfPayments`: the OTA-merchant form of
// payment of the order (`other.method` for every offer, create-order-request.ts `formOfPaymentsOf`), the same as the
// order was created with. Like every file of the folder it imports no business module (X-060 step 2). Proposed (lead),
// made after the owner's go for wave 82 and named in the wave's report, where the owner may change it: this file and
// its name.
// 2026-12-09: accepted with the owner's go for wave 83.
import { formOfPaymentsOf, ORDER_FORM_OF_PAYMENT, type OtherPaymentMethod } from "./create-order-request";

type JsonObject = Record<string, unknown>;

/** The body of Flight Order Issue. */
export interface IssueOrderRequest {
  readonly data: { readonly formOfPayments: readonly JsonObject[] };
}

/** The Flight Order Issue request: the OTA-merchant form of payment for the order's offers. */
export function buildIssueRequest(
  flightOfferIds: readonly string[],
  method: OtherPaymentMethod = ORDER_FORM_OF_PAYMENT,
): IssueOrderRequest {
  return { data: { formOfPayments: formOfPaymentsOf(flightOfferIds, method) } };
}
