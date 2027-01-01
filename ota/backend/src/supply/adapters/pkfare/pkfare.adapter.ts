// The PKFare adapter (OBE-160; multi-supplier plan §4.1, §4.2 and §4.10, plan key BM6-03; ADR-0030 items 1, 2 and 13;
// OADR-0019 items 1, 3 and 9; OADR-0020): the class that implements the supplier interface of src/supply/interface/ for
// PKFare, the second supplier the registry holds (src/supply/registry/supply-registry.ts; supply.module.ts registers it
// after Amadeus's). It has its declaration, its search call (search-call.ts) and, until OBE-162, a price call that
// answers `unavailable` (price-call.ts); the booking actions join it with the later blocks of the plan's phase BM6.
// 2026-12-17 (OBE-162): the price call prices with PrecisePricing (price-call.ts), and until OBE-169 a Create order whose
// placement refuses every order with `422 offer_not_bookable` before anything is sent (create-order-call.ts).
// 2026-12-22 (OBE-169): Create order sends PreciseBooking (create-order-call.ts, precise-booking.ts) with Velexis's
// contact of the configuration (A35), which the adapter reads once through the global `ConfigService`
// (`PKFARE_CONTACT_EMAIL`, `PKFARE_CONTACT_PHONE`, config.ts): the API's; the worker has neither, and no job sends an
// order.
// Like every file of the folder it imports no business module (X-060's rule 2): the client of OBE-159
// (pkfare.client.ts) and the target of its calls (targets.ts), which supply.module.ts binds.
//
// The declaration, one value per row of plan §4.2, by the facts of ota/docs/suppliers/pkfare-facts.md and the lead's
// readings of point (3) (i) of the block's note of 2026-12-16 (pkfare.adapter.test.ts pins them):
//
//   Row                         Value              Why
//   searchLimits.maxJourneys    2                  PKF-015 (B066)
//   searchLimits.maxTravellers  9                  PKF-015 (P004): travellers with a seat
//   searchLimits.currencies     USD                PKF-016; the sandbox's one currency, PKF-017 assumed (Q17):
//                                                  search-request.ts
//   extras                      none               no extras step yet (AncillaryPricing is a later block's)
//   findOrder                   none               OrderDetail reads an order by PKFare's order number only (PKF-047),
//                                                  no other way is known (PKF-048, assumed): a lost answer goes to
//                                                  staff (plan §4.10). The block that makes the review closure refuse
//                                                  such a booking first is OBE-179, with OBE-198 (named for the lead)
//   ticketing.issuance          later              Ticketing asks PKFare to pay; ticket numbers come later (PKF-055)
//   ticketing.payment           supplier_balance   PKFare deducts the order from the buyer's credit (PKF-055; OADR-0020)
//   ticketing.ticketNumbersMayBeAbsent false       the low-cost exception of plan §4.11 waits for ADR-0030 question 6.
//                                                  2026-12-17 (OBE-161): the owner answered it ("First release without
//                                                  low-cost"), so the value stays false: no PKFare booking without
//                                                  ticket numbers in the first release; the exception waits for the
//                                                  later release (plan §4.11; OADR-0020 item 12; OBE-181's note of
//                                                  2026-12-17)
//   servicing.*                 request            every after-sales operation is a request for staff (plan §4.12)
//   upsell                      false              PKFare offers no other fare families through Velexis: an upsell of a
//                                                  PKFare offer is skipped (`no_upsell`), and one that names offers of
//                                                  two sources is refused (shopping/upsell.service.ts)
//   cardFeeQuote                false              no card fee is quoted: a supplier fee of zero
//   paymentMethods.collected    true               the OTA collects the traveller's payment
//   paymentMethods.airlineCard  false              no card is paid to the airline
//   updateOrder                 false              no change of an order's details is sent
//
// The rows that no step of this task reads take the value that skips or refuses their step; the later blocks set them.
// The adapter declares the members it has: `supplier`, `capabilities`, `search` and `price`. The registry holds the
// declaration (`RegisteredAdapter`), and the engine refuses an action whose member an adapter lacks; no PKFare booking
// can exist before PKFare's offers can be priced (OBE-162), and no deployed environment turns PKFare on before then
// (named for the lead). 2026-12-17 (OBE-162): the members are `supplier`, `capabilities`, `search`, `price` and
// `createOrder`, whose placement refuses every order until OBE-169 (point 3 (k) of OBE-162's note of 2026-12-17), so no
// PKFare booking can exist before OBE-169, PKFare's PreciseBooking; PKFare stays off in every deployed environment (when
// staff switch it on is the owner's).
// 2026-12-22 (OBE-169): `createOrder` books with PreciseBooking, so a PKFare booking can exist where PKFare sells (today
// the fake, in development and tests); PKFare stays off in every deployed environment, and the go-live gate of OBE-169's
// note of 2026-12-08 holds (no real order at a supplier before OBE-173 and OBE-198). Check payable is OBE-170's: until
// then a created PKFare order is not confirmed as payable, and its booking stays pending for the staff. Find order stays
// `none` (the row above): until OBE-179 merges, closing the staff review of a PKFare booking whose order answer was lost
// answers `500` for "order found" and releases the hold for "not booked", a gap the owner accepted on 2026-12-22
// ("Accept the gap (Recommended)"; OBE-169's note of that day on dialog 4). A PKFare booking is read back through the
// folder's snapshot reader (order-reader.ts), which src/supply/readers/ looks up under `pkfare` (the owner's word on
// OBE-169's Files gap, wave 92), so the guest's and the staff's reads and the cancellation's read open it.
// 2027-01-01 (OBE-170): the members gain `checkPayable` (check-payable-call.ts: OrderPricing, then WalletBalance, each
// once, against the re-priced offer's expected debit) and `cancelOrRelease` (cancel-order-call.ts: CancelOrder), on the
// adapter's client and targets, so a created PKFare order is checked payable before the record step and the capture,
// and an order Check payable refuses is released. The declaration stays as it is: `servicing.*` is still `request`, so
// bookings.cancel and the console's cancellation ask staff and never send CancelOrder (OBE-136's mode); only the
// release of a refused order calls it. Request ticketing stays OBE-172's: until then a payable PKFare completion is
// captured and its ticketing request fails (the issue step's path for a source paid from a supplier balance).
//
// Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it:
// the class's and file's names, and each value of the table above.
// 2026-12-17: accepted with the owner's go for wave 88.
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { ApiConfig } from "../../../config";
import type { SupplierAdapter, SupplierCapabilities } from "../../interface";
import { PkfareCancelOrderCall } from "./cancel-order-call";
import { PkfareCheckPayableCall } from "./check-payable-call";
import { PkfareCreateOrderCall, pkfareContactOf } from "./create-order-call";
import { PkfareClient } from "./pkfare.client";
import { PkfarePriceCall } from "./price-call";
import { PkfareSearchCall } from "./search-call";
import {
  PKFARE_MAX_JOURNEYS,
  PKFARE_MAX_SEATED_TRAVELLERS,
  PKFARE_SEARCH_CURRENCIES,
  type PkfareShoppingRequest,
} from "./search-request";
import { PKFARE_SUPPLIER } from "./supplier";
import { PKFARE_TARGETS, type PkfareTargets } from "./targets";

/** The supplier this adapter serves (supplier.ts). */
export { PKFARE_SUPPLIER };

/** What PKFare does through Velexis today, one value per row of plan §4.2 (see the file header). */
export const PKFARE_CAPABILITIES: SupplierCapabilities = Object.freeze({
  searchLimits: Object.freeze({
    maxJourneys: PKFARE_MAX_JOURNEYS,
    maxTravellers: PKFARE_MAX_SEATED_TRAVELLERS,
    currencies: PKFARE_SEARCH_CURRENCIES,
  }),
  extras: Object.freeze({ bags: false, seats: false, afterBooking: false }),
  findOrder: "none",
  ticketing: Object.freeze({
    issuance: "later",
    payment: "supplier_balance",
    ticketNumbersMayBeAbsent: false,
  }),
  servicing: Object.freeze({ cancel: "request", void: "request", refund: "request", change: "request" }),
  upsell: false,
  cardFeeQuote: false,
  paymentMethods: Object.freeze({ collected: true, airlineCard: false }),
  updateOrder: false,
});

/**
 * The PKFare adapter: its declaration, its search call, its price call, its Create order, PreciseBooking (OBE-169), its
 * Check payable and its Cancel or release (OBE-170; see the file header).
 */
@Injectable()
export class PkfareAdapter implements Pick<
  SupplierAdapter<PkfareShoppingRequest>,
  "supplier" | "capabilities" | "search" | "price" | "createOrder" | "checkPayable" | "cancelOrRelease"
> {
  readonly supplier = PKFARE_SUPPLIER;
  readonly capabilities = PKFARE_CAPABILITIES;
  readonly search: PkfareSearchCall;
  readonly price: PkfarePriceCall;
  readonly createOrder: PkfareCreateOrderCall;
  readonly checkPayable: PkfareCheckPayableCall;
  readonly cancelOrRelease: PkfareCancelOrderCall;

  constructor(
    private readonly client: PkfareClient,
    @Inject(PKFARE_TARGETS) private readonly targets: PkfareTargets,
    config: ConfigService<ApiConfig, true>,
  ) {
    this.search = new PkfareSearchCall(this.client, this.targets);
    this.price = new PkfarePriceCall(this.client, this.targets);
    // Velexis's contact of every order (A35), read once; none in the worker, whose configuration has neither entry.
    this.createOrder = new PkfareCreateOrderCall(
      this.client,
      this.targets,
      pkfareContactOf(
        config.get("PKFARE_CONTACT_EMAIL", { infer: true }),
        config.get("PKFARE_CONTACT_PHONE", { infer: true }),
      ),
    );
    this.checkPayable = new PkfareCheckPayableCall(this.client, this.targets);
    this.cancelOrRelease = new PkfareCancelOrderCall(this.client, this.targets);
  }
}
