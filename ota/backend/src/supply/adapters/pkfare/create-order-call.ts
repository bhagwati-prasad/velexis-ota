// The PKFare adapter's Create order until OBE-169 (OBE-162, point 3 (k) of its block's note of 2026-12-17; plan §4.1,
// the row "Create order"): since OBE-162 a PKFare offer can be priced, and a checkout can be opened on its priced offer,
// but PreciseBooking is OBE-169's. Without this member checkout.complete asked the engine for the order's placement and
// got an internal error for an adapter without Create order (`500 INTERNAL_ERROR`, an answer the contract does not
// document). Until OBE-169 the placement answers `422 UNPROCESSABLE` with `details.reason` `offer_not_bookable`, the
// documented refusal of checkout.complete "before anything is booked or charged and before any supplier is called"
// (nothing claimed, sent or charged: the placement is asked before the claim), and `send` answers `not_sent` with the
// same error, which no caller reaches (the engine sends only after the placement). OBE-169 replaces this file. It
// sends nothing and imports no business module (X-060's rule 2).
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// this answer before OBE-169 (the alternative, no Create order and the `500`, is not taken), its words (those of
// checkout.complete's refusal of an offer the OTA cannot book), and the names of this file.
// 2026-12-18: accepted with the owner's go for wave 89.
import { AppError } from "@velexis/errors";
import type { CreateOrderCall, CreateOrderCallResult, OrderPlacement } from "../../interface";

/** `details.reason` of checkout.complete's documented refusal of an offer the OTA cannot book. */
export const OFFER_NOT_BOOKABLE_REASON = "offer_not_bookable";

/** The refusal of a PKFare order before OBE-169 (see the file header): `422 UNPROCESSABLE`, `offer_not_bookable`. */
export function pkfareOrderRefusal(): AppError {
  return new AppError("UNPROCESSABLE", {
    message: "This offer cannot be booked. Search again and choose another offer.",
    details: { reason: OFFER_NOT_BOOKABLE_REASON },
  });
}

/** Create order of a PKFare offer before OBE-169: refused before anything is sent (see the file header). */
export class PkfareCreateOrderCall implements CreateOrderCall {
  /** Refuses the placement with `422 offer_not_bookable`: nothing is claimed, sent or charged. */
  placement(): Promise<OrderPlacement> {
    return Promise.reject(pkfareOrderRefusal());
  }

  /** `not_sent` with the same refusal: no caller reaches it, since the placement refuses first. */
  send(): Promise<CreateOrderCallResult> {
    return Promise.resolve({ outcome: "not_sent", error: pkfareOrderRefusal(), call: null });
  }
}
