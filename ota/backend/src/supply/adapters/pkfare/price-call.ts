// The PKFare adapter's price call until OBE-162 (OBE-160; point (3) (i) of its block's note of 2026-12-16). Since this
// task the readers of stored offers serve a PKFare offer (shopping/offers.repository.ts, src/supply/readers/), so
// flights.price can route a PKFare offer to this adapter (the engine's Price goes to the source of the offers' rows).
// PrecisePricing and the single-use price reference are OBE-162's, so until then the call answers `unavailable` with
// `503 SUPPLIER_UNAVAILABLE`, a code flights.price lists, and sends nothing, rather than the engine's internal error for
// an action an adapter lacks. Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where
// the owner may change it: this answer and the class's name.
import { AppError } from "@velexis/errors";
import type { PriceCall, PriceCallResult } from "../../interface";

/** Price of a PKFare offer before OBE-162: `unavailable`, nothing sent, no call log row. */
export class PkfarePriceCall implements PriceCall {
  send(): Promise<PriceCallResult> {
    return Promise.resolve({
      outcome: "unavailable",
      error: new AppError("SUPPLIER_UNAVAILABLE"),
      call: null,
    });
  }
}
