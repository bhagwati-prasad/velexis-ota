// The Amadeus adapter's pure step of Update order (OBE-137, its step 2; multi-supplier plan §4.1, plan key E3-14): the
// Flight Order Management PATCH body of a change of a booking's order, built from the query of the interface
// (`UpdateOrderQuery`). The builders of bookings.update moved here unchanged from bookings/booking-changes.service.ts
// (OBE-048; ota/docs/flows/change-and-cancel.md §3 steps 1–2), with their unit tests (update-order-request.test.ts):
// `amadeusContactsOf`, `patchRemarksOf` with `isVelexisRemark`, and `flightOfferRefsOf`, which now takes the booking's
// segment offer references instead of its segment rows. Pure functions: no I/O, no clock. Like every file of the folder
// it imports no business module (X-060 step 2): its input types are the interface's, and the remark's form is the
// reconciliation's (find-order-call.ts) and Create order's (create-order-request.ts).
//
// The PATCH `data`, in this order, which the golden baseline of bookings.update compares byte for byte
// (test/supply/golden/booking/update/):
//   - `type: flight-order` and `id`, the order's Flight Order id;
//   - `flightOffers`: the order's flight offers named by id only (the specification requires the element; an id adds no
//     service): the snapshot's, else the booking's segments' (`"1"` when none);
//   - then the change. bookings.update's change (`contacts_and_requests`): the full contacts list (Amadeus replaces
//     it; `isPrimary` is the OTA's, never sent) and, when special requests are added, the order's whole `remarks`
//     element (Amadeus replaces it too: the stored general and airline remarks, the `VELEXIS <reference>` back-office
//     remark always among them, and each new special request as GENERAL_MISCELLANEOUS). console.bookings.patch's change
//     (`elements`): each element as staff's merge built it, in the order given.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change
// it: this file and its name, `updateOrderBodyOf`, and `flightOfferRefsOf` with the segment offer references.
// 2026-12-10: accepted with the owner's go for wave 84.
import type { components } from "@velexis/api-types";
import type { UpdateOrderQuery, UpdateOrderRemark } from "../../interface";
import { orderRemarkText, SPECIAL_REQUEST_SUBTYPE } from "./create-order-request";
import { VELEXIS_REMARK_PREFIX, VELEXIS_REMARK_SUBTYPE } from "./find-order-call";

type JsonObject = Record<string, unknown>;
type ContactInput = components["schemas"]["ContactInput"];

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The Amadeus contacts of a request's contacts: the fields the specification declares, without the OTA's `isPrimary`. */
export function amadeusContactsOf(contacts: readonly ContactInput[]): JsonObject[] {
  return contacts.map((contact) => {
    const entry: JsonObject = { purpose: contact.purpose ?? "STANDARD" };
    for (const field of [
      "addresseeName",
      "companyName",
      "emailAddress",
      "phones",
      "address",
      "language",
    ] as const) {
      if (contact[field] !== undefined) {
        entry[field] = structuredClone(contact[field]);
      }
    }
    return entry;
  });
}

/** True for the `VELEXIS <reference>` back-office remark of an Amadeus `remarks.general` entry. */
const isVelexisRemark = (remark: JsonObject): boolean =>
  remark["subType"] === VELEXIS_REMARK_SUBTYPE &&
  (text(remark["text"]) ?? "").startsWith(`${VELEXIS_REMARK_PREFIX} `);

/**
 * The `remarks` element of the PATCH: the stored general remarks, the new special requests and the stored airline
 * remarks; the `VELEXIS <reference>` remark is added back when the stored element lost it.
 */
export function patchRemarksOf(
  stored: Readonly<Record<string, unknown>>,
  added: readonly UpdateOrderRemark[],
  reference: string,
): JsonObject {
  const general = records(stored["general"]).map((remark) => ({ ...remark }));
  general.push(
    ...added.map((remark) => ({
      subType: SPECIAL_REQUEST_SUBTYPE,
      text: remark.text,
      ...(remark.travelerIds.length > 0 ? { travelerIds: [...remark.travelerIds] } : {}),
    })),
  );
  if (!general.some(isVelexisRemark)) {
    general.push({ subType: VELEXIS_REMARK_SUBTYPE, text: orderRemarkText(reference) });
  }
  const airline = records(stored["airline"]).map((remark) => ({ ...remark }));
  return { general, ...(airline.length > 0 ? { airline } : {}) };
}

/** The order's flight offers named by id only: the snapshot's, else the booking's segments' (`"1"` when none). */
export function flightOfferRefsOf(snapshot: unknown, segmentOfferRefs: readonly string[]): JsonObject[] {
  const fromSnapshot = isRecord(snapshot)
    ? records(snapshot["flightOffers"]).flatMap((offer) => text(offer["id"]) ?? [])
    : [];
  const ids = fromSnapshot.length > 0 ? fromSnapshot : [...new Set(segmentOfferRefs)];
  return (ids.length > 0 ? ids : ["1"]).map((id) => ({ type: "flight-offer", id }));
}

/** The Flight Order Management PATCH `data` of a change (see the file header). */
export function updateOrderBodyOf(query: UpdateOrderQuery): JsonObject {
  const data: JsonObject = {
    type: "flight-order",
    id: query.supplierOrderRef,
    flightOffers: flightOfferRefsOf(query.snapshot, query.segmentOfferRefs),
  };
  const { change } = query;
  if (change.kind === "elements") {
    for (const [element, value] of Object.entries(change.elements)) {
      if (value !== undefined) {
        data[element] = value;
      }
    }
    return data;
  }
  if (change.contacts !== undefined) {
    data["contacts"] = amadeusContactsOf(change.contacts);
  }
  if (change.specialRequests !== undefined && change.specialRequests.added.length > 0) {
    data["remarks"] = patchRemarksOf(
      change.specialRequests.stored,
      change.specialRequests.added,
      query.reference,
    );
  }
  return data;
}
