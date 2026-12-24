// Rows → the console bookings answers of the OTA document (OBE-061; ota/docs/flows/console-operations.md §2, the
// document's ConsoleBookingSummary, ConsoleBookingPage and ConsoleBooking): what staff see of a booking, which is more
// than customer scope shows (bookings/bookings.mapper.ts) and never less safe:
//
//   - net amounts, markup, margin, the markup rule, offices, the ticketing agreement, automated processes, commissions,
//     the creating staff member, the supplier sync state, every remark (staff and system ones included), the whole
//     timeline (staff-only events included), staff notes, the last Amadeus calls and staff actions, and the failure of a
//     failed booking appear here only;
//   - `amadeus.order` is the stored snapshot itself (net prices, written after the shared redactor: document, discount
//     card and certificate numbers to their last 4 characters, card data removed), read through the redactor again;
//     form of identification numbers are cut to their last 4 here as in customer scope;
//   - traveller documents are shown as customer scope shows them (`numberMasked`, decrypted only to build it): the full
//     numbers are the audited console.bookings.retrieve's (OBE-062), as the document's ConsoleBookingExample shows;
//   - forms of payment come from `bookings.form_of_payments` (redacted at write: brand, last 4, method; no holder and no
//     expiry since FIX-W29-SECURITY, so `holder` and `expiryDate` are null for every booking recorded since);
//   - event data passes the shared redactor; staff actions carry no before or after, Amadeus calls no bodies.
//
// The sync state (ConsoleBookingSyncStatus): `not_applicable` without an Amadeus order (pending, failed), else
// `order_not_found` when the last refresh found no order, `failed` after another sync error, `fresh` within 6 h of the
// last sync, else `stale`; a refresh of this request makes it `refreshed` or `throttled`. The inherited
// `Booking.syncStatus` maps `order_not_found` to `failed` and `not_applicable` to `fresh` (the document's rule). The
// supplier sync block fills `nextScheduledSyncAt` from the background sync's schedule and `differences` from the last
// recorded synchronisation's diff (FIX-W27-SYNC; `toSupplierSync`).
//
// `consoleActions` weighs the caller's permissions (the role's, or a key's own) and the booking's state; a refused
// action names its reason (`no_permission` first). `canCancel` follows the departure rule console.bookings.cancel
// checks (`cancelDepartureReasonOf` without the self-service window, FIX-W30-OTA): `flown` once any segment departed,
// not only once the last one landed, which `canIssue` keeps. `cancellationMode` is what that cancellation would ask
// Amadeus for now (`consoleCancellationModeOf`: cancellation-mode.ts `supplierModeOf` over the stored tickets in the
// OTA's `storefront_settings.time_zone`, lead decision (2a) of 2026-10-30, FIX-W35-OTA), `null` when canCancel's rule
// refuses the booking whoever asks (`staffCancelRefusalOf`). Since OBE-136 it follows the capability of the booking's
// source as the staff cancellation does: by request or missing, a `release` or `void` is `request_only` (the servicing
// row of the declaration, which console-bookings.service.ts reads from the supply registry). Since OBE-099,
// `canCloseReview` offers console.bookings.closeReview (`bookings:cancel`) for a booking in Reconciliation review only
// (`pending` with `reconcile_outcome = manual_review`, `reviewClosureRefusalOf`), else reason `not_in_review`; it is
// always answered, though not in the document's `required` list. The list cursor is opaque base64url JSON: the sort key
// (an instant in UTC with microseconds, a total, or `null` for a booking without a ticketing deadline), the id and a
// fingerprint of the environment, filters and sort, so a cursor of other filters is refused (`400 VALIDATION_FAILED`).
//
// Since OBE-137 (plan key E3-14) `consoleActionsOf` also takes the capabilities of the booking's source
// (`capabilities`, the declaration console-bookings.service.ts reads from the supply registry; `null` for a supplier
// without one), and the actions that reach the source follow them by one rule, `consoleSourceRefusalOf`, which
// console-booking-actions.service.ts asks before any call of the same operation: `canPatch` needs `updateOrder` (a
// change of the order), and `canIssue`, `canResync` and `canRetrieve` need a known source (a declaration). An action
// whose capability is missing is false with the reason `no_amadeus_order`, the contract's reason for a booking without an
// order to act on (no contract change); it comes after the booking's own reasons (no order, cancelled, already ticketed,
// flown, deadline passed) and before `throttled`. `canCancel` keeps its rule: a source that cancels by request, or
// none, makes the cancellation a request (`cancellationMode`), never a refusal. Proposed (lead), made after the owner's
// go for wave 83 and named in the wave's report, where the owner may change it: the member `capabilities`, the name
// `consoleSourceRefusalOf` and its operations, the reason `no_amadeus_order` for a missing capability, its place among
// the reasons, and a known source as the capability of issue, resync and retrieve.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// Since OBE-156 (plan key OS-11) the action list answers the neutral reason `not_supported` where OBE-137 answered
// `no_amadeus_order` for a missing capability (the go for wave 83 accepts it), and for a booking of a source Velexis
// supplies (`velexisSource`, OBE-148's helper as console-bookings.service.ts asks it after the transaction) it never
// answers `no_amadeus_order`, which names the supplier: a booking of such a source without a supplier order answers
// `not_supported` there too, in each action and in canCancel (`staffCancelRefusalOf`). `consoleSourceRefusalOf` itself
// still answers `no_amadeus_order`, the refusal of the console operations (console-booking-actions.service.ts, outside
// OBE-156's Files); the list maps it (`listReasonOf`). Proposed (lead), made after the owner's go for wave 83 and named
// in the wave's report, where the owner may change it: the member `velexisSource` (absent: an own source), the mapping
// in the list only, and `not_supported` for a Velexis booking without a supplier order.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// Since OBE-152 (plan key OS-07; ADR-0030 items 17 and 18, Annex A rules 1.1, 1.3 and 3.2) console scope answers no
// verbatim order and no supplier call detail for a booking of a source Velexis supplies (`velexisSource`, OBE-148's
// helper as console-bookings.service.ts asks it after the transaction); an OTA's own source answers as before:
//   - the list's and the detail's `amadeusOrderId`, the detail's `queuingOfficeId` and `ownerOfficeId`, the sync
//     block's `lastSupplierRequestId` and each event's `supplierRequestId` are `null`; `recentSupplierRequests` and
//     `automatedProcess` (whose entries name an office) are empty; the inherited `amadeus` (the wrapped order,
//     `consoleOrderOf`) is `null` and the fare rules have no `amadeus` member;
//   - an event whose actor is the supplier names it "Supplier", not "Amadeus" (`eventActorOf`);
//   - `canRetrieve` is false with `not_supported`: console.bookings.retrieve answers the verbatim order, which such a
//     booking never shows (console-booking-actions.service.ts refuses it with `409 BOOKING_NOT_MODIFIABLE`).
//   The net amounts (`net`, `ConsoleBookingPricing`) are the OTA's cost price (rule 3.2): until Velexis's price rules
//   exist (OBE-192) the price Velexis sets equals the supplier's net, so the stored amounts are answered as they are.
//   2026-12-24 (FIX-W93-STALE-CODE): since OBE-192 the stored amounts are that cost price, the supplier's net plus the
//   adjustment of a Velexis price rule that applied (a booking's net starts at its priced offer's `net_total`), so they
//   are still answered as they are.
//   The actor name "Supplier" is the block's proposal, accepted with the owner's go for wave 83. Proposed (lead), made
//   after the owner's go for wave 83 and named in the wave's report, where the owner may change it: the member and
//   parameter `velexisSource` of each function, the events' call-log id, the empty `automatedProcess`, and the place of
//   `not_supported` among canRetrieve's reasons (after the booking's own reasons and the capability).
//   2026-12-10: accepted with the owner's go for wave 84.
//
// Since FIX-W84-CONSOLE (the owner's answer 7 of 2026-12-11, which settles "whether the console answers OBE-217's
// neutral offer id": yes) the record locators and the offer ids of a booking of a source Velexis supplies are as
// customer scope answers them; an OTA's own source answers as before:
//   - the detail's customer-shaped base (`toConsoleBase`) is toCustomerBooking in console scope with the booking's
//     source: the airline records only, the airline's main locator or `null` while the airline has given none
//     (bookings/record-locators.ts `visibleRecordsOf`, OBE-154's rule), the ticketless line naming that locator, and
//     OBE-217's neutral offer ids (order-recorder.ts `orderOfferIdsOf`, ADR-0030 Annex A rule 3.5) in the segments,
//     the records and the fare rules (bookings.mapper.ts `toBookingFareRules` with the booking's segments);
//   - the list row's main locator is the airline's or `null` (`toConsoleBookingSummary` with its `source`,
//     record-locators.ts `summaryLocatorOf` over the stored locators the list reads);
//   - the console-only `formOfPayments[].flightOfferIds` and `formOfIdentifications[].flightOfferIds` answer the same
//     neutral ids (`toConsoleBooking` with the booking's `segments`); an id of an offer outside the order is left out,
//     and a form of identification left with none answers no `flightOfferIds` (the member is optional, at least one
//     item when present).
// Every console answer of a booking goes through console.bookings.get (console-bookings.service.ts), so the booking
// that patch, issue, cancel, resync and the review closure answer follows it too. Proposed (lead), made after the
// owner's go for wave 84 and named in the wave's report, where the owner may change it: the names `ConsoleBaseInput`
// and `toConsoleBase`, the member `segments` of `ConsoleDetailsInput`, the neutral ids of the forms of payment and of
// identification, and leaving out an id outside the order.
// 2026-12-13: accepted with the owner's go for wave 85.
//
// Since FIX-W85-CONSOLE (the owner's answer 2 of 2026-12-13, which applies answer 7's console rule to the stored event
// summaries): the timeline of a booking of a source Velexis supplies names no supplier record either. Rows stored
// before OBE-154 (`booking.created`, `booking.reconciled`) and the review closure's `booking.reconcile_closed` hold the
// booking's stored main record, which for such a source is the supplier's; they are hidden when answered, never
// rewritten (`maskedRecordOf`, `toConsoleEvent`): the stored main record (`bookings.record_locator`), when it is not one
// of the airline records the base answers, is the masked one; an event's `data.recordLocator` equal to it answers
// `null`, and the text " (record locator X)" of its summary is left out. A staff note (`staff.note`, in `events` and in
// `notes`) is the staff's own words and is answered verbatim; an OTA's own source answers every event as stored.
// Proposed (lead), made after the owner's go for wave 85 and named in the wave's report, where the owner may change it:
// the masking at read time, its rule and the names `maskedRecordOf` and `withoutRecordOf`.
// 2026-12-15: accepted with the owner's go for wave 86.
import { supplyMembersOf } from "../supply/registry/supply-label";
import type { components } from "@velexis/api-types";
import { redactPayload } from "@velexis/logger";
import { cancelDepartureReasonOf, STAFF_CANCEL_CUTOFF_MS } from "../bookings/allowed-actions";
import { VELEXIS_REMARK_PREFIX } from "../bookings/booking-reference";
import { supplierModeOf, type ModeTicket } from "../bookings/cancellation-mode";
import {
  dictionariesOf,
  FRESH_SYNC_MS,
  listFingerprint,
  toBookingFareRules,
  toCustomerBooking,
  type BookingAmadeus,
  type CustomerBookingInput,
  type FareRulesInput,
} from "../bookings/bookings.mapper";
import type { BookingRemarkRow, BookingRow, BookingSegmentRow } from "../bookings/bookings.repository";
import { ORDER_NOT_FOUND } from "../bookings/customer-bookings.service";
import { maskedIdentifications } from "../bookings/identifications";
import { orderOfferIdsOf, type Booking, type OrderOfferIds } from "../bookings/order-recorder";
import type { StaffPermission } from "../common/auth/roles";
import { Money, type MoneyValue } from "../pricing/pricing.types";
import { invalidCursor } from "../reference/reference.mapper";
import type { ServicingCapability, SupplierCapabilities } from "../supply/interface";
import { orderSnapshotReaderOf } from "../supply/readers";
import type {
  ConsoleBookingDetailsRow,
  ConsoleBookingFilters,
  ConsoleBookingListRow,
  ConsoleBookingSort,
  ConsoleEventRow,
  ConsoleStaffActionRow,
  ConsoleSupplierRequestRow,
} from "./console-bookings.repository";
import { sortOf, STAFF_NOTE_EVENT } from "./console-bookings.repository";
import { hasSupplierOrder, type SupplierOrderColumns } from "../bookings/supplier-order";
import { summaryLocatorOf, type StoredLocators } from "../bookings/record-locators";

type Schemas = components["schemas"];
export type ConsoleBookingSummary = Schemas["ConsoleBookingSummary"];
export type ConsoleBookingPage = Schemas["ConsoleBookingPage"];
export type ConsoleBooking = Schemas["ConsoleBooking"];
export type ConsoleBookingSyncStatus = Schemas["ConsoleBookingSyncStatus"];
export type ConsoleBookingActions = Schemas["ConsoleBookingActions"];
export type ConsoleCancellationMode = Schemas["ConsoleCancellationMode"];
type ConsoleBookingPricing = Schemas["ConsoleBookingPricing"];
type ConsoleSupplierSync = Schemas["ConsoleSupplierSync"];
type ConsoleSyncChange = Schemas["ConsoleSyncChange"];
type ConsoleFormOfPayment = Schemas["ConsoleFormOfPayment"];
type ConsoleActor = Schemas["ConsoleActor"];
type ConsoleBookingEvent = Schemas["ConsoleBookingEvent"];
type ConsoleBookingNote = Schemas["ConsoleBookingNote"];
type ConsoleStaffAction = Schemas["ConsoleStaffAction"];
type ConsoleSupplierRequest = Schemas["ConsoleSupplierRequest"];
type ConsoleCustomerRef = Schemas["ConsoleCustomerRef"];
type MoneyAmount = Schemas["Money"];
type Remark = Schemas["Remark"];
type ActionReason = ConsoleBookingActions["reasons"][string];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** `Cache-Control` of console.bookings.list and get (personal data, never cached). */
export const CONSOLE_BOOKING_CACHE_CONTROL = "private, no-store";

/** How long after a refresh (or a sync) a staff refresh is throttled (console.bookings.get `refresh=true`). */
export const CONSOLE_REFRESH_THROTTLE_MS = 10_000;

const money = (amount: MoneyValue | string, currency: string, minorUnits: number): MoneyAmount => ({
  amount: new Money(amount).toFixed(minorUnits),
  currency,
});

// ---- Cursors -------------------------------------------------------------------------------------------------------

const CURSOR_VERSION = 1;
const INSTANT_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
const AMOUNT_KEY = /^-?\d{1,12}\.\d{2}$/;
const BOOKING_ID = /^bkg_[0-9A-Za-z]{16,40}$/;
const MAX_CURSOR_LENGTH = 400;

/** The fingerprint of a console list: the environment, every filter and the sort. */
export function consoleListFingerprint(
  environment: string,
  sort: ConsoleBookingSort,
  filters: ConsoleBookingFilters,
): string {
  const parts: Record<string, string | undefined> = { list: "console.bookings", environment, sort };
  for (const [name, value] of Object.entries(filters) as [string, unknown][]) {
    if (value === undefined) {
      continue;
    }
    parts[name] = Array.isArray(value) ? [...(value as string[])].sort().join(",") : String(value);
  }
  return listFingerprint(parts);
}

/** The opaque cursor after a row with this sort key and id. */
export function encodeConsoleCursor(fingerprint: string, key: string | null, id: string): string {
  return Buffer.from(JSON.stringify([CURSOR_VERSION, fingerprint, key, id])).toString("base64url");
}

/**
 * The keyset position of `value` for the list of `fingerprint` sorted by `sort`; `400 VALIDATION_FAILED`
 * (`/query/cursor`) for a value this API did not write or a cursor of other filters.
 */
export function decodeConsoleCursor(
  value: string,
  fingerprint: string,
  sort: ConsoleBookingSort,
): { readonly key: string | null; readonly id: string } {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw invalidCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) {
    throw invalidCursor();
  }
  const [version, print, key, id] = parsed as unknown[];
  const { field } = sortOf(sort);
  const keyValid =
    field === "total"
      ? typeof key === "string" && AMOUNT_KEY.test(key)
      : (typeof key === "string" && INSTANT_KEY.test(key)) || (key === null && field === "ticketingDeadline");
  if (
    version !== CURSOR_VERSION ||
    print !== fingerprint ||
    !keyValid ||
    typeof id !== "string" ||
    !BOOKING_ID.test(id)
  ) {
    throw invalidCursor();
  }
  return { key: key as string | null, id };
}

// ---- Shared --------------------------------------------------------------------------------------------------------

/** The sync state of a booking that this request did not refresh (see the file header). */
export function storedConsoleSyncStatusOf(
  input: SupplierOrderColumns & {
    readonly status: string;
    readonly lastSyncedAt: Date | null;
    readonly syncError: string | null;
    readonly now: Date;
  },
): ConsoleBookingSyncStatus {
  if (!hasSupplierOrder(input) || input.status === "pending" || input.status === "failed") {
    return "not_applicable";
  }
  if (input.syncError === ORDER_NOT_FOUND) {
    return "order_not_found";
  }
  if (input.syncError !== null) {
    return "failed";
  }
  return input.lastSyncedAt !== null && input.now.getTime() - input.lastSyncedAt.getTime() < FRESH_SYNC_MS
    ? "fresh"
    : "stale";
}

/** `Booking.syncStatus` of a console sync state (the document's mapping). */
export function bookingSyncStatusOf(status: ConsoleBookingSyncStatus): Booking["syncStatus"] {
  if (status === "order_not_found") {
    return "failed";
  }
  return status === "not_applicable" ? "fresh" : status;
}

/** `customers.status` of a deleted account. */
const DELETED_CUSTOMER = "deleted";

/**
 * A customer reference without its names (`null`): a deleted account as the console shows it (ConsoleCustomerRef,
 * "null for deleted accounts"). console.customers.get's recent bookings and console.bookings.list and get use it.
 */
export function withoutDeletedName(ref: ConsoleCustomerRef): ConsoleCustomerRef {
  return { ...ref, firstName: null, lastName: null };
}

/** The owning customer, or `null` for a guest booking (or one whose customer row is gone). */
function customerRefOf(row: {
  readonly customerId: string | null;
  readonly customerEmail: string | null;
  readonly customerFirstName: string | null;
  readonly customerLastName: string | null;
  readonly customerStatus: string | null;
}): ConsoleCustomerRef | null {
  if (row.customerId === null || row.customerEmail === null) {
    return null;
  }
  const ref: ConsoleCustomerRef = {
    id: row.customerId,
    email: row.customerEmail,
    firstName: row.customerFirstName,
    lastName: row.customerLastName,
  };
  // A deleted account keeps its row (and, until the purge, its names) for its bookings, but its names are not shown:
  // `null`, as the contract says of ConsoleCustomerRef (FIX-W32-OTA, lead decision (1f) of 2026-10-28; OBE-066's rule
  // of console.customers.get's recent bookings, `withoutDeletedName`). Its address is the `…@deleted.invalid`
  // placeholder already.
  return row.customerStatus === DELETED_CUSTOMER ? withoutDeletedName(ref) : ref;
}

// ---- console.bookings.list -----------------------------------------------------------------------------------------

/**
 * What the main locator of a console list row follows (OBE-154): the booking's source as OBE-148's helper told it after
 * the transaction, and its records read in it (record-locators.ts `storedLocatorsOf`).
 */
export interface ConsoleSummarySource {
  readonly velexisSource: boolean;
  readonly locators: StoredLocators | undefined;
}

/**
 * A row of console.bookings.list. Without `source` the row's own main locator is answered, as before OBE-154; with it,
 * a Velexis source answers the airline's reference or `null` (record-locators.ts `summaryLocatorOf`). `velexisSource`
 * (OBE-152): the booking's source is one Velexis supplies, so `amadeusOrderId` is `null`; it leaves the main locator as
 * `source` decides it. console.bookings.list passes both since FIX-W84-CONSOLE (see the file header).
 */
export function toConsoleBookingSummary(
  row: ConsoleBookingListRow,
  minorUnits: number,
  now: Date,
  source?: ConsoleSummarySource,
  velexisSource = false,
): ConsoleBookingSummary {
  const customer = customerRefOf(row);
  return {
    id: row.id,
    reference: row.reference,
    status: row.status as ConsoleBookingSummary["status"],
    channel: row.channel as ConsoleBookingSummary["channel"],
    environment: row.environment as ConsoleBookingSummary["environment"],
    recordLocator: summaryLocatorOf(row, source?.velexisSource === true, source?.locators),
    amadeusOrderId: velexisSource ? null : row.amadeusOrderId,
    customer,
    isGuest: row.customerId === null,
    leadTravelerName: row.leadTravelerName ?? row.leadLastName,
    travelersCount: row.travelersCount,
    tripType: (row.tripType ?? "one_way") as ConsoleBookingSummary["tripType"],
    originCode: row.originIata ?? "",
    destinationCode: row.destinationIata ?? "",
    departureAt: row.firstDepartureLocal,
    returnAt: row.returnLocal,
    validatingCarrier: row.validatingCarrier,
    ticketingStatus: row.ticketingStatus as ConsoleBookingSummary["ticketingStatus"],
    ticketingDeadlineAt: row.ticketingDeadlineAt?.toISOString() ?? null,
    paymentStatus: row.paymentStatus as ConsoleBookingSummary["paymentStatus"],
    total: money(row.totalAmount, row.currency, minorUnits),
    net: money(row.netAmount, row.currency, minorUnits),
    markup: money(row.markupAmount, row.currency, minorUnits),
    syncStatus: storedConsoleSyncStatusOf({ ...row, now }),
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    hasScheduleChange: row.hasScheduleChange,
    tags: [...row.tags],
    createdByStaffId: row.createdByStaffId,
    createdAt: row.createdAt.toISOString(),
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    // OBE-148: the row's supply id; the label is added after the transaction (supply-label.interceptor.ts).
    ...supplyMembersOf(row.supplyId),
  };
}

// ---- console.bookings.get: pieces ----------------------------------------------------------------------------------

/** How the selling total was built (ConsoleBookingPricing). */
export function toConsolePricing(
  booking: Pick<
    BookingRow,
    | "currency"
    | "pricingMode"
    | "netAmount"
    | "netBaseAmount"
    | "netFeesAmount"
    | "taxesAmount"
    | "markupAmount"
    | "feesAmount"
    | "cardFeeAmount"
    | "totalAmount"
  >,
  details: Pick<ConsoleBookingDetailsRow, "netServicesAmount" | "markupRuleId" | "markupRuleName">,
  minorUnits: number,
): ConsoleBookingPricing {
  const { currency } = booking;
  const amount = (value: MoneyValue | string) => money(value, currency, minorUnits);
  const selling = new Money(booking.totalAmount);
  const margin = selling.minus(booking.netAmount);
  return {
    currency,
    net: amount(booking.netAmount),
    netBase: amount(booking.netBaseAmount ?? "0"),
    netTaxes: amount(booking.taxesAmount),
    netFees: amount(booking.netFeesAmount ?? "0"),
    netServices: amount(details.netServicesAmount ?? "0"),
    markup: amount(booking.markupAmount),
    serviceFees: amount(booking.feesAmount),
    cardFees: new Money(booking.cardFeeAmount).isZero() ? null : amount(booking.cardFeeAmount),
    selling: amount(selling),
    margin: amount(margin),
    marginPercent: selling.isZero() ? "0.00" : margin.div(selling).times(100).toFixed(2),
    pricingMode: booking.pricingMode as ConsoleBookingPricing["pricingMode"],
    markupRuleId: details.markupRuleId,
    markupRuleName: details.markupRuleName,
  };
}

/** The stored `sync_changes` (order-diff.ts `syncChangesOf`) as ConsoleSyncChange entries; anything else is left out. */
export function syncDifferencesOf(value: unknown): ConsoleSyncChange[] {
  return records(value).flatMap((entry) => {
    const path = text(entry["path"]);
    const label = text(entry["label"]);
    return path === undefined || label === undefined || !path.startsWith("/")
      ? []
      : [{ path, label, before: entry["before"] ?? null, after: entry["after"] ?? null }];
  });
}

/**
 * The supplier sync block of the detail: `nextScheduledSyncAt` is when the background sync is due next
 * (bookings/sync-schedule.ts: every 6 h for upcoming trips, hourly in the 24 h before the ticketing deadline, never
 * within 30 minutes of a claim; `null` when it no longer reads the booking), `differences` what the last recorded
 * synchronisation changed, whichever path read the order (`bookings.sync_changes`, FIX-W27-SYNC).
 */
export function toSupplierSync(input: {
  readonly status: ConsoleBookingSyncStatus;
  readonly lastSyncedAt: Date | null;
  readonly lastAttemptAt: Date | null;
  readonly syncError: string | null;
  readonly lastSupplierRequestId: string | null;
  readonly nextScheduledSyncAt: Date | null;
  /** `bookings.sync_changes`. */
  readonly differences: unknown;
  /** The booking's source is one Velexis supplies (OBE-152): no call-log id. Absent: an own source. */
  readonly velexisSource?: boolean;
}): ConsoleSupplierSync {
  return {
    status: input.status,
    lastSyncedAt: input.lastSyncedAt?.toISOString() ?? null,
    lastAttemptAt: input.lastAttemptAt?.toISOString() ?? null,
    lastError: input.syncError,
    lastSupplierRequestId: input.velexisSource === true ? null : input.lastSupplierRequestId,
    nextScheduledSyncAt: input.nextScheduledSyncAt?.toISOString() ?? null,
    differences: syncDifferencesOf(input.differences),
  };
}

type CardBrand = NonNullable<ConsoleFormOfPayment["brand"]>;
type OtherPaymentMethod = NonNullable<ConsoleFormOfPayment["method"]>;

/** The card brands of the document (AmadeusCreditCardBrand); typed, so a name it does not have fails to compile. */
const CARD_BRANDS: ReadonlySet<string> = new Set<CardBrand>([
  "VISA",
  "AMERICAN_EXPRESS",
  "MASTERCARD",
  "VISA_ELECTRON",
  "VISA_DEBIT",
  "MASTERCARD_DEBIT",
  "MAESTRO",
  "DINERS",
  "EASYPAY",
]);
/** The other payment methods of the document (AmadeusOtherPaymentMethod). */
const OTHER_METHODS: ReadonlySet<string> = new Set<OtherPaymentMethod>([
  "ACCOUNT",
  "CHECK",
  "CASH",
  "NONREFUNDABLE",
  "PYTON",
]);
const isCardBrand = (value: string | undefined): value is CardBrand =>
  value !== undefined && CARD_BRANDS.has(value);
const isOtherPaymentMethod = (value: string | undefined): value is OtherPaymentMethod =>
  value !== undefined && OTHER_METHODS.has(value);

/** A stored (redacted) Amadeus form of payment as staff see it; `undefined` for an entry of no known kind. */
export function toConsoleFormOfPayment(entry: unknown): ConsoleFormOfPayment | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  for (const kind of ["creditCard", "other", "b2bWallet"] as const) {
    const value = entry[kind];
    if (!isRecord(value)) {
      continue;
    }
    const brand = text(value["brand"]);
    const number = text(value["number"]);
    const method = text(value["method"]);
    return {
      kind,
      brand: kind === "creditCard" && isCardBrand(brand) ? brand : null,
      // The stored number is the redactor's last 4 digits already; nothing longer is ever shown.
      last4: kind === "creditCard" && number !== undefined && /\d{4}$/.test(number) ? number.slice(-4) : null,
      holder: kind === "creditCard" ? (text(value["holder"]) ?? null) : null,
      expiryDate: kind === "creditCard" ? (text(value["expiryDate"]) ?? null) : null,
      method: kind === "other" && isOtherPaymentMethod(method) ? method : null,
      cardFriendlyName: kind === "b2bWallet" ? (text(value["cardFriendlyName"]) ?? null) : null,
      flightOfferIds: strings(value["flightOfferIds"]),
    };
  }
  return undefined;
}

/**
 * Forms of identification with their numbers cut to the last 4 characters (customer scope does the same): OBE-062's
 * projection, which the record step and the synchronisations also write since FIX-W27-SYNC (bookings/identifications.ts).
 */
export { maskedIdentifications };

/**
 * The stored order as staff see it (see the file header): the snapshot through the shared redactor, net prices and
 * every element kept, form of identification numbers cut; `null` without a snapshot that names an order. `supplier`
 * is the booking's (`bookings.supplier`): the snapshot reader of that supplier names the order (supply/readers
 * `orderSnapshotReaderOf`; OBE-134). A supplier without a reader is an internal error, never read with another reader,
 * and a snapshot that reader cannot read (another supplier's) shows no order. A booking of a source Velexis supplies
 * (`velexisSource`, OBE-152) shows none either: the order is the supplier's verbatim payload.
 */
export function consoleOrderOf(
  snapshot: unknown,
  dictionaries: unknown,
  supplier: string,
  velexisSource = false,
): BookingAmadeus | null {
  const reader = orderSnapshotReaderOf(supplier);
  if (velexisSource || !isRecord(snapshot)) {
    return null;
  }
  const data = structuredClone(redactPayload(snapshot));
  const flightOrderId = reader.orderRefOf(data);
  if (flightOrderId === undefined) {
    return null;
  }
  if (Array.isArray(data["formOfIdentifications"])) {
    data["formOfIdentifications"] = maskedIdentifications(data["formOfIdentifications"]);
  }
  return {
    flightOrderId,
    order: data as BookingAmadeus["order"],
    dictionaries: dictionariesOf(dictionaries),
  };
}

/** Every remark of the booking: staff ones, the customer's requests, and the system's (the Velexis back-office one). */
export function consoleRemarksOf(rows: readonly BookingRemarkRow[]): Remark[] {
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind === "airline" ? "airline" : "general",
    subType: row.subType as Remark["subType"],
    text: row.text,
    travelerIds: [...row.travelerIds],
    source:
      row.createdByStaffId !== null
        ? "staff"
        : row.visibleToCustomer &&
            !(row.subType === "BACKOFFICE" && row.text.startsWith(`${VELEXIS_REMARK_PREFIX} `))
          ? "customer"
          : "system",
    createdAt: row.createdAt.toISOString(),
  }));
}

const EVENT_ACTORS: ReadonlySet<string> = new Set([
  "staff",
  "api_key",
  "system",
  "customer",
  "guest",
  "supplier",
]);

/** The name of the actor `supplier` for a booking of a source Velexis supplies (OBE-152): it names no supplier. */
export const NEUTRAL_SUPPLIER_NAME = "Supplier";

/**
 * Who caused an event, as far as the tenant tables tell. The supplier is "Amadeus" for an own source and "Supplier" for
 * a booking of a source Velexis supplies (`velexisSource`, OBE-152).
 */
export function eventActorOf(
  row: Pick<ConsoleEventRow, "actorType" | "actorId" | "actorName">,
  velexisSource = false,
): ConsoleActor {
  const type = (EVENT_ACTORS.has(row.actorType) ? row.actorType : "system") as ConsoleActor["type"];
  const names: Partial<Record<ConsoleActor["type"], string>> = {
    system: "Velexis",
    supplier: velexisSource ? NEUTRAL_SUPPLIER_NAME : "Amadeus",
  };
  return {
    type,
    id: type === "guest" || type === "system" || type === "supplier" ? null : row.actorId,
    name: type === "customer" ? row.actorName : (names[type] ?? null),
    email: null,
    role: null,
  };
}

/**
 * The record a stored event of a booking of a source Velexis supplies must not answer (FIX-W85-CONSOLE, see the file
 * header): the booking's stored main record (`bookings.record_locator`) when it is not one of the airline records the
 * answer lists (`visible`), else `null` (nothing to hide). A booking without a main record hides none.
 */
export function maskedRecordOf(
  storedMain: string | null | undefined,
  visible: readonly { readonly reference: string }[] | undefined,
): string | null {
  if (storedMain === null || storedMain === undefined || storedMain === "") {
    return null;
  }
  return (visible ?? []).some((record) => record.reference === storedMain) ? null : storedMain;
}

/** `summary` without the text " (record locator `record`)" (FIX-W85-CONSOLE). */
export function withoutRecordOf(summary: string, record: string): string {
  return summary.split(` (record locator ${record})`).join("");
}

/**
 * A booking event in console scope (its data through the shared redactor). For a booking of a source Velexis supplies
 * (`velexisSource`, OBE-152) the supplier is named "Supplier" and the call-log id is `null`; since FIX-W85-CONSOLE the
 * supplier's record a stored event names (`masked`, `maskedRecordOf`) is left out of its summary and its
 * `data.recordLocator` answers `null`, a staff note excepted (see the file header).
 */
export function toConsoleEvent(
  row: ConsoleEventRow,
  velexisSource = false,
  masked: string | null = null,
): ConsoleBookingEvent {
  const summary = row.summary ?? row.type;
  const data = isRecord(row.data) ? (redactPayload(row.data) as JsonObject) : {};
  const hide = velexisSource && masked !== null && row.type !== STAFF_NOTE_EVENT;
  return {
    id: row.id,
    type: row.type,
    actor: eventActorOf(row, velexisSource),
    summary: hide ? withoutRecordOf(summary, masked) : summary,
    statusFrom: row.statusFrom,
    statusTo: row.statusTo,
    visibleToCustomer: row.visibleToCustomer,
    supplierRequestId: velexisSource ? null : row.supplierRequestId,
    data: hide && data["recordLocator"] === masked ? { ...data, recordLocator: null } : data,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A staff note (a `staff.note` event: its text is `data.text`, else the summary). */
export function toConsoleNote(row: ConsoleEventRow, bookingId: string): ConsoleBookingNote {
  const data = isRecord(row.data) ? row.data : {};
  return {
    id: row.id,
    bookingId,
    text: text(data["text"]) ?? row.summary ?? "",
    visibleToCustomer: row.visibleToCustomer,
    author: eventActorOf(row),
    createdAt: row.createdAt.toISOString(),
  };
}

const STAFF_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "agent", "finance", "viewer"]);

/**
 * The name of the `platform_staff` actor in the console (OBE-196). The name and the actor's form (the platform account
 * as its id, no e-mail and no role) are Proposed (lead), made after the owner's go for wave 72 and named in the wave's
 * report, where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals").
 */
export const VELEXIS_SUPPORT_NAME = "Velexis support";

/** A staff action of the booking (no before or after). */
export function toConsoleStaffAction(row: ConsoleStaffActionRow): ConsoleStaffAction {
  const type: ConsoleActor["type"] =
    row.actorType === "api_key"
      ? "api_key"
      : row.actorType === "system"
        ? "system"
        : row.actorType === "platform_staff"
          ? "platform_staff"
          : "staff";
  if (type === "platform_staff") {
    // OBE-196: the support interface's actions, which the OTA sees among the booking's staff actions (PADR-0021
    // item 4): the role holder's platform account by its id, under the name of Velexis support.
    return {
      id: row.id,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      bookingId: row.bookingId,
      reason: row.reason,
      outcome: row.outcome as ConsoleStaffAction["outcome"],
      actor: { type, id: row.actorId, name: VELEXIS_SUPPORT_NAME, email: null, role: null },
      requestId: row.requestId,
      createdAt: row.createdAt.toISOString(),
    };
  }
  return {
    id: row.id,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    bookingId: row.bookingId,
    reason: row.reason,
    outcome: row.outcome as ConsoleStaffAction["outcome"],
    actor: {
      type,
      id: type === "system" ? null : row.actorId,
      name: type === "system" ? "Velexis" : null,
      email: type === "staff" ? row.staffEmail : null,
      role:
        type === "staff" && row.staffRole !== null && STAFF_ROLES.has(row.staffRole)
          ? (row.staffRole as NonNullable<ConsoleActor["role"]>)
          : null,
    },
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** An Amadeus call of the booking (no bodies). */
export function toConsoleSupplierRequest(row: ConsoleSupplierRequestRow): ConsoleSupplierRequest {
  return {
    id: row.id,
    environment: row.environment as ConsoleSupplierRequest["environment"],
    operation: row.operation,
    amadeusApi: row.amadeusApi as ConsoleSupplierRequest["amadeusApi"],
    amadeusOperationId: row.amadeusOperationId,
    httpMethod: row.httpMethod as ConsoleSupplierRequest["httpMethod"],
    path: row.path,
    officeId: row.officeId,
    httpStatus: row.httpStatus,
    outcome: row.outcome as ConsoleSupplierRequest["outcome"],
    errorCodes: [...row.errorCodes],
    durationMs: row.durationMs,
    correlationId: row.correlationId,
    requestId: row.requestId,
    bookingId: row.bookingId,
    searchId: row.searchId,
    staffId: row.staffId,
    redacted: row.redacted,
    truncated: row.truncated,
    createdAt: row.createdAt.toISOString(),
  };
}

/** What `consoleActionsOf` weighs: with the columns of the booking's supplier order (`hasSupplierOrder`). */
export interface ConsoleActionsInput extends SupplierOrderColumns {
  readonly status: string;
  readonly ticketingStatus: string;
  readonly ticketingDeadlineAt: Date | null;
  readonly lastArrivalAt: Date;
  /** The booking's segments: their departure instants and Amadeus `isFlown` (the departure rule of canCancel). */
  readonly segments: readonly { readonly departureAt: Date; readonly isFlown: boolean }[];
  /** The last refresh claim or sync (`bookingDetails.lastRefreshAt`). */
  readonly lastRefreshAt: Date | null;
  /**
   * A cancellation is undecided, another one's DELETE is in flight or (since lead decision (2c) of 2026-10-31,
   * FIX-W37-OTA) a request waits for the staff (cancellation-state.ts `staffCancellationPendingOf`):
   * console.bookings.cancel refuses with `pending`, canCancel shows it (FIX-W33-OTA). Absent: none.
   */
  readonly cancellationPending?: boolean;
  readonly now: Date;
  /**
   * `bookings.reconcile_outcome` (OBE-099): `manual_review` with `pending` is the Reconciliation review that
   * canCloseReview offers to close. Absent or `null`: not in review.
   */
  readonly reconcileOutcome?: string | null;
  /** Whether the caller holds a permission (the staff member's role, or a key-only call's scopes). */
  readonly can: (permission: StaffPermission) => boolean;
  /**
   * The capabilities of the booking's source (OBE-137): its declaration, `null` for a supplier without one. The actions
   * that reach the source follow them (`consoleSourceRefusalOf`).
   */
  readonly capabilities: SupplierCapabilities | null;
  /**
   * The booking's source is one Velexis supplies (OBE-156; OBE-148's helper, shopping/velexis-supply.ts): no reason
   * names the supplier, so `no_amadeus_order` becomes `not_supported`. Absent: an own source (or one that cannot be told).
   * Since OBE-152 canRetrieve is false with `not_supported` for it.
   */
  readonly velexisSource?: boolean;
}

/**
 * A reason of the action list as the console answers it (OBE-156): `no_amadeus_order` becomes `not_supported` for a
 * missing capability (`missingCapability`) and, for a source Velexis supplies, in every case; any other reason as it is.
 */
function listReasonOf(
  reason: ActionReason | undefined,
  velexisSource: boolean,
  missingCapability = false,
): ActionReason | undefined {
  return reason === "no_amadeus_order" && (missingCapability || velexisSource) ? "not_supported" : reason;
}

/** The console operations that reach the booking's source, each refused by `consoleSourceRefusalOf` (OBE-137). */
export type ConsoleSourceOperation = "patch" | "issue" | "resync" | "retrieve";

/**
 * Why the booking's source cannot take a console operation (see the file header, OBE-137): `no_amadeus_order` when the
 * capability the operation needs is missing (`updateOrder` for a patch, a declaration for the others), else
 * `undefined`. The console's action list and each console operation, before any call, ask this one rule.
 */
export function consoleSourceRefusalOf(
  operation: ConsoleSourceOperation,
  capabilities: SupplierCapabilities | null,
): ActionReason | undefined {
  if (capabilities === null) {
    return "no_amadeus_order";
  }
  return operation === "patch" && capabilities.updateOrder !== true ? "no_amadeus_order" : undefined;
}

/** Why a booking without an order cannot be acted on at Amadeus, or `undefined` when it has one. */
function withoutOrderOf(
  input: Pick<ConsoleActionsInput, "status" | keyof SupplierOrderColumns>,
): ActionReason | undefined {
  if (input.status === "pending") {
    return "pending";
  }
  if (input.status === "failed") {
    return "failed";
  }
  return hasSupplierOrder(input) ? undefined : "no_amadeus_order";
}

/** Why the booking cannot be acted on at Amadeus or changed: no order, or cancelled; `undefined` when it is live. */
function notLiveOf(
  input: Pick<ConsoleActionsInput, "status" | keyof SupplierOrderColumns>,
): ActionReason | undefined {
  return withoutOrderOf(input) ?? (input.status === "cancelled" ? "cancelled" : undefined);
}

/** What `staffCancelRefusalOf` weighs. */
export type StaffCancelInput = Pick<
  ConsoleActionsInput,
  "status" | keyof SupplierOrderColumns | "segments" | "cancellationPending" | "now" | "velexisSource"
>;

/**
 * Why console.bookings.cancel refuses the booking now, whoever asks (canCancel's reason without `no_permission`), or
 * `undefined` when it accepts it: the one departure rule of every cancellation (bookings/allowed-actions.ts,
 * FIX-W30-OTA), without the self-service window, as console.bookings.cancel checks it, after its order of checks: no
 * order or cancelled, then an undecided cancellation or another one's DELETE in flight (`pending`, FIX-W33-OTA), then the
 * departure rule, which without a window answers `flown` (any segment departed, not only landed) or nothing.
 */
export function staffCancelRefusalOf(input: StaffCancelInput): ActionReason | undefined {
  return (
    // OBE-156: for a source Velexis supplies no reason names the supplier.
    listReasonOf(notLiveOf(input), input.velexisSource === true) ??
    (input.cancellationPending === true ? "pending" : undefined) ??
    (cancelDepartureReasonOf(input.segments, input.now, STAFF_CANCEL_CUTOFF_MS) === undefined
      ? undefined
      : "flown")
  );
}

/**
 * Why console.bookings.closeReview refuses the booking now, whoever asks (canCloseReview's reason without
 * `no_permission`; OBE-099): `not_in_review` unless it is `pending` with `reconcile_outcome = manual_review`, the
 * booking the reconciliation handed to the staff (OADR-0003 point 5); `undefined` when the review can be closed.
 */
export function reviewClosureRefusalOf(
  input: Pick<ConsoleActionsInput, "status" | "reconcileOutcome">,
): ActionReason | undefined {
  return input.status === "pending" && input.reconcileOutcome === "manual_review"
    ? undefined
    : "not_in_review";
}

/** What `consoleCancellationModeOf` weighs: the cancellation's refusal, the stored tickets and the capability. */
export interface ConsoleCancellationModeInput extends StaffCancelInput {
  readonly ticketingStatus: string;
  /** The booking's stored tickets (`booking_tickets`: Amadeus `documentStatus` and `issued_at`). */
  readonly tickets: readonly ModeTicket[];
  /** `storefront_settings.time_zone` (IANA), the OTA's day; UTC when the runtime does not know it. */
  readonly timeZone: string;
  /** The servicing row of the booking source's declaration; `null` when its supplier has none (OBE-136). */
  readonly servicing: ServicingCapability | null;
}

/**
 * ConsoleBookingDetails.cancellationMode (see the file header): `null` when console.bookings.cancel refuses the booking
 * whoever asks, else the supplier mode of its stored tickets in the OTA's time zone as the source's capability allows
 * it (cancellation-mode.ts `supplierModeOf`, the rule of the customer's quote and of the staff cancellation's step,
 * OBE-136), with the end of a void window.
 */
export function consoleCancellationModeOf(
  input: ConsoleCancellationModeInput,
): ConsoleCancellationMode | null {
  if (staffCancelRefusalOf(input) !== undefined) {
    return null;
  }
  const supplier = supplierModeOf(input);
  return { mode: supplier.mode, voidDeadlineAt: supplier.voidDeadlineAt?.toISOString() ?? null };
}

/** The console actions the caller may take on the booking now (see the file header). */
export function consoleActionsOf(input: ConsoleActionsInput): ConsoleBookingActions {
  const reasons: Record<string, ActionReason> = {};
  const now = input.now.getTime();
  const flown =
    input.lastArrivalAt.getTime() <= now ||
    (input.segments.length > 0 && input.segments.every((segment) => segment.isFlown));
  const velexis = input.velexisSource === true;
  // OBE-156: for a source Velexis supplies no reason names the supplier (`listReasonOf`).
  const withoutOrder = (): ActionReason | undefined => listReasonOf(withoutOrderOf(input), velexis);
  const decide = (action: string, permission: StaffPermission, reason: ActionReason | undefined): boolean => {
    const refused: ActionReason | undefined = input.can(permission) ? reason : "no_permission";
    if (refused !== undefined) {
      reasons[action] = refused;
    }
    return refused === undefined;
  };
  const live = (): ActionReason | undefined => listReasonOf(notLiveOf(input), velexis);
  const issueReason = (): ActionReason | undefined => {
    const state = live();
    if (state !== undefined) {
      return state;
    }
    if (input.status === "ticketed" || input.ticketingStatus === "issued") {
      return "already_ticketed";
    }
    if (flown) {
      return "flown";
    }
    return input.ticketingDeadlineAt !== null && input.ticketingDeadlineAt.getTime() <= now
      ? "deadline_passed"
      : source("issue");
  };
  // OBE-137: the capability of the booking's source the operation needs (consoleSourceRefusalOf), answered in the list
  // with the neutral `not_supported` (OBE-156).
  const source = (operation: ConsoleSourceOperation): ActionReason | undefined =>
    listReasonOf(consoleSourceRefusalOf(operation, input.capabilities), velexis, true);
  const throttled =
    input.lastRefreshAt !== null && now - input.lastRefreshAt.getTime() < CONSOLE_REFRESH_THROTTLE_MS;
  return {
    canIssue: decide("canIssue", "bookings:issue", issueReason()),
    canPatch: decide("canPatch", "bookings:write", live() ?? source("patch")),
    // console.bookings.cancel's rule (staffCancelRefusalOf): refused once any segment departed, not only landed.
    canCancel: decide("canCancel", "bookings:cancel", staffCancelRefusalOf(input)),
    canResync: decide(
      "canResync",
      "bookings:write",
      withoutOrder() ?? source("resync") ?? (throttled ? "throttled" : undefined),
    ),
    // OBE-152: a source Velexis supplies never shows its verbatim order (console.bookings.retrieve refuses it).
    canRetrieve: decide(
      "canRetrieve",
      "bookings:read",
      withoutOrder() ?? source("retrieve") ?? (velexis ? "not_supported" : undefined),
    ),
    canAddNote: decide("canAddNote", "bookings:write", undefined),
    // OBE-099: the staff who cancel bookings and release their payments close a review.
    canCloseReview: decide("canCloseReview", "bookings:cancel", reviewClosureRefusalOf(input)),
    reasons,
  };
}

/** The failure of a failed booking, else `null`. */
export function failureOf(
  status: string,
  details: Pick<ConsoleBookingDetailsRow, "failureCode" | "failureMessage">,
): ConsoleBooking["failure"] {
  if (status !== "failed") {
    return null;
  }
  return {
    code: details.failureCode ?? "SUPPLIER_ERROR",
    message: details.failureMessage ?? "The booking could not be created with the airline.",
    supplier: null,
  };
}

/**
 * What the customer-shaped base of the detail is built from (FIX-W84-CONSOLE): toCustomerBooking's input without its
 * scope and the booking's source, and the fare rules' input when they are asked for and stored (`null`: none answered).
 */
export interface ConsoleBaseInput extends Omit<
  CustomerBookingInput,
  "scope" | "velexisSource" | "fareRules"
> {
  readonly fareRules: Omit<FareRulesInput, "velexisSource" | "segments"> | null;
}

/**
 * The customer-shaped base of console.bookings.get (see the file header): toCustomerBooking in console scope with the
 * booking's source, so a source Velexis supplies answers the airline records only, the airline's main locator or
 * `null`, and OBE-217's neutral offer ids, its fare rules' too (numbered with the booking's segments, as customer scope
 * numbers them). An OTA's own source (`velexisSource` false) answers the stored records and offer ids, as before.
 */
export function toConsoleBase(input: ConsoleBaseInput, velexisSource: boolean): Booking {
  const { fareRules, ...rest } = input;
  return toCustomerBooking({
    ...rest,
    scope: "console",
    velexisSource,
    fareRules:
      fareRules === null
        ? null
        : toBookingFareRules({ ...fareRules, velexisSource, segments: input.children.segments }),
  });
}

/** Everything the console detail adds to the customer-shaped booking. */
export interface ConsoleDetailsInput {
  readonly booking: BookingRow;
  readonly details: ConsoleBookingDetailsRow;
  readonly minorUnits: number;
  readonly supplierSync: ConsoleSupplierSync;
  readonly events: readonly ConsoleEventRow[];
  readonly notes: readonly ConsoleEventRow[];
  readonly supplierRequests: readonly ConsoleSupplierRequestRow[];
  readonly staffActions: readonly ConsoleStaffActionRow[];
  readonly consoleActions: ConsoleBookingActions;
  /** What a cancellation would ask Amadeus for now (`consoleCancellationModeOf`). */
  readonly cancellationMode: ConsoleCancellationMode | null;
  /**
   * The booking's source is one Velexis supplies (OBE-152; OBE-148's helper, told after the transaction): no verbatim
   * order, office id, order id or call detail (see the file header). Absent: an own source.
   */
  readonly velexisSource?: boolean;
  /**
   * The booking's segments in their order (BookingsRepository.children), which number a Velexis source's offers in the
   * forms of payment and of identification as in the base (FIX-W84-CONSOLE; order-recorder.ts `orderOfferIdsOf`).
   * Absent for a Velexis source: no offer id of those members is answered.
   */
  readonly segments?: readonly Pick<BookingSegmentRow, "amadeusFlightOfferId">[] | undefined;
}

/** The ids of `ids` as `offerIds` answers them, an id of an offer outside the order left out (FIX-W84-CONSOLE). */
function neutralOfferIdsOf(ids: readonly string[], offerIds: OrderOfferIds): string[] {
  return ids.flatMap((id) => {
    const neutral = offerIds.of(id);
    return neutral === null ? [] : [neutral];
  });
}

/** A form of identification with its offer ids as `offerIds` answers them, none left: no `flightOfferIds`. */
function withNeutralOfferIds(entry: JsonObject, offerIds: OrderOfferIds): JsonObject {
  if (!Array.isArray(entry["flightOfferIds"])) {
    return entry;
  }
  const { flightOfferIds, ...rest } = entry;
  const neutral = neutralOfferIdsOf(strings(flightOfferIds), offerIds);
  return neutral.length === 0 ? rest : { ...rest, flightOfferIds: neutral };
}

/**
 * What a booking of a source Velexis supplies shows in place of `base`'s supplier payloads (OBE-152): no wrapped order,
 * and fare rules without the supplier's verbatim rules (`amadeus`).
 */
function withoutVerbatimOrderOf(base: Booking): Pick<Booking, "amadeus" | "fareRules"> {
  if (base.fareRules === null || base.fareRules === undefined) {
    return { amadeus: null };
  }
  const { amadeus: _amadeus, ...fareRules } = base.fareRules;
  return { amadeus: null, fareRules };
}

/** The booking in console scope: the customer-shaped `base` (see the file header) and the console-only details. */
export function toConsoleBooking(base: Booking, input: ConsoleDetailsInput): ConsoleBooking {
  const { booking, details } = input;
  // OBE-152: a source Velexis supplies shows no verbatim order, office id, order id or call detail.
  const velexis = input.velexisSource === true;
  // FIX-W84-CONSOLE: a Velexis source's offer ids in the console-only members, numbered as the base's.
  const offerIds = orderOfferIdsOf(input.segments ?? [], velexis);
  const formOfPayments = records(details.formOfPayments).flatMap(
    (entry) => toConsoleFormOfPayment(entry) ?? [],
  );
  const formOfIdentifications = maskedIdentifications(details.formOfIdentifications);
  // FIX-W85-CONSOLE: the supplier's record the stored events of a Velexis source name, left out when answered.
  const masked = velexis ? maskedRecordOf(booking.recordLocator, base.recordLocators) : null;
  return {
    ...base,
    ...(velexis ? withoutVerbatimOrderOf(base) : {}),
    environment: booking.environment as ConsoleBooking["environment"],
    amadeusOrderId: velexis ? null : booking.amadeusOrderId,
    queuingOfficeId: velexis ? null : booking.queuingOfficeId,
    ownerOfficeId: velexis ? null : booking.ownerOfficeId,
    createdByStaffId: details.createdByStaffId,
    checkoutId: booking.checkoutId,
    pricedOfferId: booking.pricedOfferId,
    customer: customerRefOf({ customerId: booking.customerId, ...details }),
    contactEmail: booking.contactEmail,
    pricing: toConsolePricing(booking, details, input.minorUnits),
    paymentStatus: details.paymentStatus as ConsoleBooking["paymentStatus"],
    supplierSync: input.supplierSync,
    ticketingAgreement: isRecord(details.ticketingAgreement)
      ? (details.ticketingAgreement as ConsoleBooking["ticketingAgreement"])
      : null,
    automatedProcess: velexis
      ? []
      : (records(details.automatedProcess) as ConsoleBooking["automatedProcess"]),
    formOfPayments: velexis
      ? formOfPayments.map((entry) => ({
          ...entry,
          flightOfferIds: neutralOfferIdsOf(entry.flightOfferIds, offerIds),
        }))
      : formOfPayments,
    commissions: records(details.commissions) as ConsoleBooking["commissions"],
    formOfIdentifications: (velexis
      ? formOfIdentifications.map((entry) => withNeutralOfferIds(entry, offerIds))
      : formOfIdentifications) as ConsoleBooking["formOfIdentifications"],
    issueRequested: booking.issueRequested,
    notes: input.notes.map((row) => toConsoleNote(row, booking.id)),
    events: input.events.map((row) => toConsoleEvent(row, velexis, masked)),
    recentSupplierRequests: velexis ? [] : input.supplierRequests.map(toConsoleSupplierRequest),
    recentStaffActions: input.staffActions.map(toConsoleStaffAction),
    consoleActions: input.consoleActions,
    cancellationMode: input.cancellationMode,
    failure: failureOf(booking.status, details),
    tags: [...details.tags],
  };
}
