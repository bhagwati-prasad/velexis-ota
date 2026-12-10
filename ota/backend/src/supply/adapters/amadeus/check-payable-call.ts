// The Amadeus adapter's Check payable call (OBE-142, its step 2; multi-supplier plan §4.1, the row "Check payable", and
// §4.9, step 4 of the flow, "answers from the created order", plan key BM3-01; OADR-0019 items 2 and 8): the check of
// checkout.complete and checkout.completeWithAirlineCard between Create order and the record step, as the file header
// of amadeus.adapter.ts ("Check payable") describes it. The engine (src/supply/engine/) calls it through the adapter
// that the supply registry holds; no business module does. Like every file of the folder it imports no business module
// (X-060 step 2).
//
// Amadeus is paid by the agency: the order Flight Create Orders created is priced as it was confirmed, and the payment
// is the traveller's card hold of the checkout, so nothing at Amadeus decides whether it may be paid. The call answers
// `payable` from the created order alone: it sends no request (no client, no token, no rate-limit bucket) and writes no
// `supplier_requests` row (`call: null`), so a completion sends Amadeus exactly the requests of before (the golden
// comparison of OBE-124). It never answers `refused`, `higher_amount`, `balance_short` or `unknown`.
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the class `AmadeusCheckPayableCall`, this file's name, and `call: null` for an answer that sent nothing.
// 2026-12-09: accepted with the owner's go for wave 83.
import type {
  CheckPayableCall,
  CheckPayableCallResult,
  CheckPayableContext,
  CheckPayableQuery,
} from "../../interface";

/** Check payable for Amadeus (see the file header): `payable` from the created order, with no call. */
export class AmadeusCheckPayableCall implements CheckPayableCall {
  check(_context: CheckPayableContext, _query: CheckPayableQuery): Promise<CheckPayableCallResult> {
    return Promise.resolve({ outcome: "payable", call: null });
  }
}
