// The record locators an OTA may see of a booking (OBE-154; multi-supplier plan §4.7 and §4.8, plan key OS-09;
// ADR-0030 item 17 and Annex A rule 3.3, question 9).
//
// A booking's associated records (`booking_associated_records`) are of two kinds (`BookingRecordLocator.kind`):
//   - `supplier`: the booking system's record, the one the record step copied into `bookings.record_locator` (stored
//     with `is_primary`; the sync marks the same record so, `applyAssociatedRecords`). A record whose reference and
//     system are the booking's `record_locator` and `origin_system_code` is that record too.
//   - `airline`: every other record, an airline's own reference (the one online check-in uses). A later adapter that
//     stores the airline's reference as a record of its own, not primary (OBE-174, OBE-181), gets this kind.
// No supplier's name and no system code is compared with a value: the kind is told by which record the booking copied.
//
// Which ones an OTA sees depends on the booking's source, as OBE-148's helper tells it (`velexisSupplyOf`, with the
// row's supplier, after the tenant transaction; shopping/velexis-supply.ts):
//   - the OTA's own source: every record with its kind, and the main locator `bookings.record_locator`, as before;
//   - a Velexis source: the airline records only, in customer and console scope, and the main locator is the first of
//     them (the record kept first: by `is_primary`, then by reference) or `null` while the airline has given none
//     (Annex A rule 3.3: "The main record locator; for a Velexis source it is the airline's own reference, or `null`
//     while the airline has given none."). The supplier's record and the supplier's order number
//     (`bookings.supplier_order_ref`, OBE-125) never are.
// The e-mails, staff alerts, documents and new `booking.created` events take the same main locator (`mainLocatorOf`;
// with none, the e-mail data holds "" and the default templates print no line, and the PDFs print their dash). Rows
// and events stored before phase G keep their text: no read-time filter is built for them (the third note of
// 2026-11-25 of OBE-154, accepted with the owner's go for wave 80).
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
//   - the file and its names (`RecordKind`, `StoredRecord`, `LocatorBooking`, `VisibleLocators`, `StoredLocators`,
//     `SourcedBooking`, `BookingSources`, `recordKindOf`, `visibleRecordsOf`, `mainLocatorOf`, `storedRecordsOf`,
//     `storedLocatorsOf`, `summaryLocatorOf`, `mainLocatorIn`, `velexisSourceOf`, `velexisSourceById`,
//     `velexisSourcesOf`) and the kind rule above;
//   - the first airline record as the main locator, `primary: true` on that record in the answer of a Velexis source,
//     and a Velexis source whose records were not read answering no main locator (never the supplier's);
//   - the optional `velexisSource` inputs (`RecordOrderInput`, `ReleaseConfirmationInput`, the recorder's ticketed
//     event, `IssuedTicketsEvent`, `CancellationTenant`, `recordFoundOrder`'s, `BookingUpdatedInput`, `SummaryInput`
//     and `PaymentAlert`; left out: the OTA's own source, as before), OBE-150's `CustomerBookingInput.velexisSource`
//     moved to `BookingViewInput` (so `toBooking` hides the supplier's record in every scope), and
//     `RecordedOrder.recordLocator`, the main locator the record step wrote;
//   - the source read after the claim or the row read and before the work's tenant transaction, never inside it: a
//     platform that cannot be read fails `bookings.update`, the cancellation, the sync, the ticketing, the reconcile's
//     found order and the document render before their main work (a render writes its failed row and is retried),
//     checkout.complete's record step reads it after the order exists, inside the `try` of its record step, so a
//     platform that cannot be read there is an unknown outcome that the reconciliation finds again (`record_failed`),
//     while the payment alerts fail closed (payments.processor.ts `alertSourcesOf`: every booking a Velexis source, so
//     no supplier's locator) and the authorisation watch reads its candidates in a transaction of their own first;
//   - without a main locator, the e-mail data holds "" (no "Airline reference" line), the PDFs print their dash and
//     the `booking.created` summary names no locator;
//   - the storefront's choice of the airline records (booking.js and confirmation.js `isAirlineRecord`: by `kind`, and
//     for an answer without it every record whose system is not `1A`, as before).
// 2026-12-03: accepted with the owner's go for wave 81.
//
// OBE-217 (ADR-0030 Annex A rule 3.5, accepted with the owner's go for wave 82): a Velexis source's records answer no
// supplier offer reference either. `visibleRecordsOf` takes the order's offer ids (order-recorder.ts `orderOfferIdsOf`,
// which `toBooking` passes): each airline record's `flightOfferId` is its offer's position in the order, or `null` when
// the record names an offer that is not in the order. The OTA's own source answers the stored id, as before.
import type { components } from "@velexis/api-types";
import { sql } from "@velexis/db";
import type { TenantTransaction, TenantTx } from "../tenancy/tenant-tx";
import { velexisSupplyOf, type SupplyRow } from "../shopping/velexis-supply";
import type { SupplyIdReads } from "../supply/registry/supply-label";

type BookingRecordLocator = components["schemas"]["BookingRecordLocator"];

/** `BookingRecordLocator.kind`. */
export type RecordKind = NonNullable<BookingRecordLocator["kind"]>;

/** A stored associated record (`booking_associated_records`), as the answers read it. */
export interface StoredRecord {
  readonly reference: string;
  readonly originSystemCode: string;
  /** `YYYY-MM-DDTHH:MM:SS.mmm`, local as the supplier gives it. */
  readonly creationDate: string | null;
  readonly flightOfferId: string | null;
  /** The record copied into `bookings.record_locator`. */
  readonly isPrimary: boolean;
}

/** What the rule reads of the booking: its main record (`bookings.record_locator`, `bookings.origin_system_code`). */
export interface LocatorBooking {
  readonly recordLocator: string | null;
  /** Absent where the caller does not read it: the record's `is_primary` then decides alone. */
  readonly originSystemCode?: string | null | undefined;
}

/** The kind of a stored record (see the file header). */
export function recordKindOf(
  booking: LocatorBooking,
  record: Pick<StoredRecord, "reference" | "originSystemCode" | "isPrimary">,
): RecordKind {
  if (record.isPrimary) {
    return "supplier";
  }
  const system = booking.originSystemCode;
  return system !== undefined &&
    system !== null &&
    booking.recordLocator !== null &&
    record.reference === booking.recordLocator &&
    record.originSystemCode === system
    ? "supplier"
    : "airline";
}

/** The records an answer lists and its main locator. */
export interface VisibleLocators {
  readonly recordLocator: string | null;
  readonly recordLocators: BookingRecordLocator[];
}

/**
 * The record locators a booking's answer shows (`Booking.recordLocator` and `recordLocators`; see the file header):
 * every record with its kind for the OTA's own source, the airline records only for a Velexis source. `offerIdOf` is
 * the answer for a record's stored offer id (OBE-217: order-recorder.ts `orderOfferIdsOf`, which numbers a Velexis
 * source's offers); without it the stored id is answered, for the callers that read the main locator only.
 */
export function visibleRecordsOf(
  booking: LocatorBooking,
  records: readonly StoredRecord[],
  velexisSource: boolean,
  offerIdOf: (storedOfferId: string) => string | null = (storedOfferId) => storedOfferId,
): VisibleLocators {
  const kinded = records.map((record) => ({ record, kind: recordKindOf(booking, record) }));
  const answerOf = (record: StoredRecord, kind: RecordKind, primary: boolean): BookingRecordLocator => ({
    reference: record.reference,
    originSystemCode: record.originSystemCode,
    flightOfferId: record.flightOfferId === null ? null : offerIdOf(record.flightOfferId),
    creationDate: record.creationDate,
    primary,
    kind,
  });
  if (!velexisSource) {
    return {
      recordLocator: booking.recordLocator,
      recordLocators: kinded.map(({ record, kind }) => answerOf(record, kind, record.isPrimary)),
    };
  }
  const airline = kinded.filter(({ kind }) => kind === "airline").map(({ record }) => record);
  const main = airline[0];
  return {
    recordLocator: main?.reference ?? null,
    recordLocators: airline.map((record) => answerOf(record, "airline", record === main)),
  };
}

/**
 * The main locator of a booking for its e-mails, staff alerts, documents and new events: `bookings.record_locator` for
 * the OTA's own source, the first airline record or `null` for a Velexis source.
 */
export function mainLocatorOf(
  booking: LocatorBooking,
  records: readonly StoredRecord[],
  velexisSource: boolean,
): string | null {
  return visibleRecordsOf(booking, records, velexisSource).recordLocator;
}

/**
 * The stored records of bookings, each booking's in the order the answers list them (the primary first, then by
 * reference), in the caller's transaction.
 */
export async function storedRecordsOf(
  trx: TenantTransaction,
  bookingIds: readonly string[],
): Promise<ReadonlyMap<string, readonly StoredRecord[]>> {
  const byBooking = new Map<string, StoredRecord[]>();
  if (bookingIds.length === 0) {
    return byBooking;
  }
  const rows = await trx
    .selectFrom("booking_associated_records")
    .select([
      "booking_id as bookingId",
      "reference",
      "origin_system_code as originSystemCode",
      "flight_offer_id as flightOfferId",
      "is_primary as isPrimary",
      sql<string | null>`to_char(creation_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS')`.as("creationDate"),
    ])
    .where("booking_id", "in", [...new Set(bookingIds)])
    .orderBy("booking_id")
    .orderBy("is_primary", "desc")
    .orderBy("reference")
    .execute();
  for (const { bookingId, ...record } of rows) {
    byBooking.set(bookingId, [...(byBooking.get(bookingId) ?? []), record]);
  }
  return byBooking;
}

/** A booking's main record and its stored records, as the list answers read them (`storedLocatorsOf`). */
export interface StoredLocators {
  readonly booking: LocatorBooking;
  readonly records: readonly StoredRecord[];
}

/**
 * The main record (`bookings.record_locator`, `origin_system_code`) and the stored records of bookings, in the caller's
 * transaction: what a list answer needs to tell each booking's main locator once its source is known.
 */
export async function storedLocatorsOf(
  trx: TenantTransaction,
  bookingIds: readonly string[],
): Promise<ReadonlyMap<string, StoredLocators>> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) {
    return new Map();
  }
  const bookings = await trx
    .selectFrom("bookings")
    .select(["id", "record_locator as recordLocator", "origin_system_code as originSystemCode"])
    .where("id", "in", ids)
    .execute();
  const records = await storedRecordsOf(trx, ids);
  return new Map(
    bookings.map(({ id, ...booking }) => [id, { booking, records: records.get(id) ?? [] }] as const),
  );
}

/**
 * The main locator a list answer shows of a booking (see the file header): the row's own for the OTA's own source; for
 * a Velexis source the first airline record of its stored locators, or `null`, also when they were not read.
 */
export function summaryLocatorOf(
  row: { readonly recordLocator: string | null },
  velexisSource: boolean,
  locators: StoredLocators | undefined,
): string | null {
  if (!velexisSource) {
    return row.recordLocator;
  }
  return locators === undefined ? null : mainLocatorOf(locators.booking, locators.records, true);
}

/**
 * The main locator of one booking, its records read in the caller's transaction only for a Velexis source. A caller
 * that does not hold the booking's `origin_system_code` gets the booking's main record read with the records, so the
 * kind rule sees both columns.
 */
export async function mainLocatorIn(
  trx: TenantTransaction,
  booking: LocatorBooking & { readonly id: string },
  velexisSource: boolean,
): Promise<string | null> {
  if (!velexisSource) {
    return booking.recordLocator;
  }
  if (booking.originSystemCode === undefined) {
    return summaryLocatorOf(booking, true, (await storedLocatorsOf(trx, [booking.id])).get(booking.id));
  }
  return mainLocatorOf(booking, (await storedRecordsOf(trx, [booking.id])).get(booking.id) ?? [], true);
}

/** A booking row as OBE-148's helper reads it: its supplier, supply id and environment. */
export interface SourcedBooking extends SupplyRow {
  readonly environment: string;
}

/**
 * Whether the booking's source is one Velexis supplies: OBE-148's helper with the row's supplier, in the booking's
 * environment and the given tenant. Called after a tenant transaction, never inside one (supply-label.ts).
 */
export async function velexisSourceOf(
  reads: SupplyIdReads,
  tenantId: string,
  booking: SourcedBooking,
): Promise<boolean> {
  const supply = await velexisSupplyOf(reads, { tenantId, environment: booking.environment }, [booking]);
  return supply.isVelexis(booking);
}

/**
 * `velexisSourceOf` for a booking known by its id: its supplier, supply id and environment read in a short tenant
 * transaction of their own, then OBE-148's helper after it. For the services that read the booking only inside the
 * transaction that writes its e-mail, alert or event; call it before that transaction, never inside it. A booking that
 * is not found is no Velexis source here (the caller's own read answers its absence).
 */
export async function velexisSourceById(
  tx: Pick<TenantTx, "run">,
  reads: SupplyIdReads,
  tenantId: string,
  bookingId: string,
): Promise<boolean> {
  const booking = await tx.run(
    async (trx) =>
      await trx
        .selectFrom("bookings")
        .select(["supplier", "supply_id as supplyId", "environment"])
        .where("id", "=", bookingId)
        .executeTakeFirst(),
  );
  return booking === undefined ? false : await velexisSourceOf(reads, tenantId, booking);
}

/** The sources of several bookings, as `velexisSourcesOf` read them. */
export interface BookingSources {
  /**
   * Whether the booking's source is one Velexis supplies: `false` without a booking and for one the read did not
   * find; `true` for a booking the read was not asked about (fail closed: its main locator is never the supplier's).
   */
  isVelexis(bookingId: string | null): boolean;
}

/**
 * `velexisSourceById` for several bookings at once: their rows read in one short tenant transaction of their own, then
 * OBE-148's helper after it. For a job that alerts about several bookings in one transaction; call it before that
 * transaction, never inside it.
 */
export async function velexisSourcesOf(
  tx: Pick<TenantTx, "run">,
  reads: SupplyIdReads,
  tenantId: string,
  bookingIds: Iterable<string | null>,
): Promise<BookingSources> {
  const asked = new Set<string>();
  for (const id of bookingIds) {
    if (id !== null) {
      asked.add(id);
    }
  }
  const rows =
    asked.size === 0
      ? []
      : await tx.run(
          async (trx) =>
            await trx
              .selectFrom("bookings")
              .select(["id", "supplier", "supply_id as supplyId", "environment"])
              .where("id", "in", [...asked])
              .execute(),
        );
  const velexis = new Set<string>();
  for (const row of rows) {
    if (await velexisSourceOf(reads, tenantId, row)) {
      velexis.add(row.id);
    }
  }
  return {
    isVelexis: (bookingId) => bookingId !== null && (velexis.has(bookingId) || !asked.has(bookingId)),
  };
}
