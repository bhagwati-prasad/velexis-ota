// The PKFare adapter's pure reader of a booking's stored order snapshot (OBE-169, the owner's word on its Files gap,
// wave 92, 2026-12-22; plan §4.1 and §4.2; OBE-134's look-up of src/supply/readers/): `bookings.order_snapshot` of a
// PKFare booking is the snapshot of the neutral order that precise-booking.ts `createdPkfareOrderOf` makes
// (`{ orderNum, solution }`, the allow-list copy of PreciseBooking's answer), and a booking that has none yet (a
// pending one) stores `{}`. The reader answers the snapshot's one offer, read by the PKFare offer reader, and its order
// number; any other form (an Amadeus order's data, the fake's, nothing) has no offer and names no order, as the
// interface asks. Pure: no I/O, no clock, no injection, and like every file of the folder it imports no business
// module (X-060's rule 2).
import type { StoredOrderOffer, StoredOrderReader } from "../../interface";
import { readPkfareOffer } from "./offer-reader";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A PKFare snapshot: an order number and its solution's copy, nothing of another supplier's form. */
function pkfareSnapshotOf(
  snapshot: unknown,
): { readonly orderNum: string; readonly solution: JsonObject } | undefined {
  if (!isRecord(snapshot) || typeof snapshot["orderNum"] !== "string" || snapshot["orderNum"] === "") {
    return undefined;
  }
  const solution = snapshot["solution"];
  return isRecord(solution) ? { orderNum: snapshot["orderNum"], solution } : undefined;
}

/** The reader of a PKFare booking's stored order snapshot (see the file header). */
export const PKFARE_ORDER_SNAPSHOT_READER: StoredOrderReader = Object.freeze({
  readOffers: (snapshot: unknown): readonly StoredOrderOffer[] => {
    const read = pkfareSnapshotOf(snapshot);
    return read === undefined ? [] : [{ payload: read.solution, offer: readPkfareOffer(read.solution) }];
  },
  orderRefOf: (snapshot: unknown): string | undefined => pkfareSnapshotOf(snapshot)?.orderNum,
});
