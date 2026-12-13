// The Amadeus adapter's names that business code still reads (OBE-141, its step 3; multi-supplier plan §4.2, "Proof",
// and the exit of P3; X-060 rule 1). Until OBE-141 the business files `bookings/order-recorder.ts`,
// `bookings/order-request.builder.ts` and `bookings/reconcile.service.ts` re-exported them from the adapter, and so
// stayed on X-060's list (`ADAPTER_IMPORT_LIST` of eslint.config.mjs); OBE-141 removed those re-exports and the list.
// The business sites that read an Amadeus answer or an Amadeus order without the engine read these names here, as a
// site that reads an Amadeus offer asks this folder for `amadeusOfferReader` (index.ts): this folder is in src/supply/,
// so business code that imports it imports nothing from src/supply/adapters/.
//
// - The Amadeus order as the record step reads it (the adapter's order-reader.ts): the types `CreatedOrder`,
//   `OrderTicket` and `OrderRecord` (the record step, the order diff, the booking sync's tickets and the customer
//   mapper's associated records), `readCreatedOrder` (the console's PNR import reads an order it fetched itself) and
//   `deadlineLocalOf` (the console's PNR import and booking actions).
// - The Amadeus traveller and contact of a Flight Create Orders body (the adapter's create-order-request.ts):
//   `amadeusTravelerOf` and `amadeusOrderContactOf`, which the console's booking actions compare with the order.
// - The Amadeus Queue List (the adapter's find-order-call.ts): `queueRecordLocatorOf`, the record locator of an entry
//   (console.queues.list), and `RECONCILE_QUEUE_LIST_MAX`, the most entries one answer carries, which the
//   reconciliation's alert of a nearly full booking queue names.
//
// Test files import these names from the adapter itself, as unit and integration tests may (X-060 step 1). Proposed
// (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change it: this
// file, its name and the names it holds (the block's note of 2026-12-10 leaves their place to this task).
// 2026-12-13: accepted with the owner's go for wave 85.
export {
  deadlineLocalOf,
  readCreatedOrder,
  type CreatedOrder,
  type OrderRecord,
  type OrderTicket,
} from "../adapters/amadeus/order-reader";
export { amadeusOrderContactOf, amadeusTravelerOf } from "../adapters/amadeus/create-order-request";
export { queueRecordLocatorOf, RECONCILE_QUEUE_LIST_MAX } from "../adapters/amadeus/find-order-call";
