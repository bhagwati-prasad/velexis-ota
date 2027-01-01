// The tenant repository of `booking_supplier_orders` (OBE-168; tenant migration 0011, ota/docs/data-model.md §3.15;
// multi-supplier plan §4.10, plan key BM7-01; OADR-0020 items 5 and 9, accepted in part with the owner's go for wave
// 76): one row per supplier order of a booking whose source is paid from a supplier balance, with the state the money
// rules of plan §4.10 need. An Amadeus booking has no row.
//
// Like every tenant repository it takes the `tenantTx` transaction first (TenantTx.run), never opens one and never
// names a tenant schema. Amounts are read as text (`numeric::text`), never as JavaScript numbers.
//
// What it does, and the rules it holds:
//   - `insertOrder` adds a booking's order of one kind. The unique key on the booking and the kind
//     (`booking_supplier_orders_booking_kind_uq`) refuses a second flight order of a booking (money rule 2).
//   - `setOrderWriteAhead` and `setTicketingWriteAhead` are the write-aheads (OADR-0020 item 5): each is one atomic
//     UPDATE that sets the time only where it is still NULL and says whether this caller set it, so of two concurrent
//     callers exactly one gets `true` (the second waits for the first's row lock, then finds the time set). A caller
//     that gets `false` sends no request. The ticketing write-ahead needs the supplier's order number: the CHECK
//     `booking_supplier_orders_ticketing_write_ahead_ck` refuses it on an order without one.
//   - `markOpenCase` is the one writer of the open-case mark (OADR-0020 item 9; its name is Proposed (lead), made after
//     the owner's go for wave 76 and named in the wave's report, where the owner may change it; 2026-11-30: accepted
//     with the owner's go for wave 77 ("and then start wave 77")). It locks the order row, sets the kind and the
//     opening time once and records the last alert each time, in the caller's transaction, and says whether this call
//     opened the case. OBE-171, OBE-172, OBE-173 and OBE-175 call it and never write those columns themselves; OBE-198
//     later inserts its case row here, in the same transaction.
// The other columns (the order number, the hold end, the order pricing, the capture deadline, the debits and the
// supplier's last status) get their writers with the tasks that use them (OBE-169 to OBE-175).
// 2026-12-22 (OBE-169; plan §4.10, money rule 2, plan key BM7-03): the first writers. checkout.complete
// (bookings/booking-orchestrator.service.ts `recordSending`) inserts the booking's flight order and sets its order
// write-ahead (`insertOrder`, `setOrderWriteAhead`) in one transaction under the booking's lock before the order request
// leaves, for a source paid from a supplier balance; once the source answered a created order, `recordOrderRef` writes
// its number (`supplier_order_ref`), once. A lost answer leaves the number NULL. Proposed (lead), made after the owner's
// go for wave 92 and named in the wave's report, where the owner may change it: the name `recordOrderRef` and its
// write once only. 2026-12-23: accepted with the owner's go for wave 93.
// 2027-01-01 (OBE-170 step 4; plan §4.10, money rule 3, plan key BM7-04): the order pricing's writer. When Check payable
// answers `payable` for a source paid from a supplier balance, the record step's transaction of checkout.complete
// (bookings/booking-orchestrator.service.ts) writes on the booking's order of the kind, in one statement, the time of
// the order pricing (`order_priced_at`: the time the completion asked), its amount (`order_priced_amount`), the hold
// end (`hold_ends_at`), the expected debit (`expected_debit_amount`, the re-priced offer's stored one) and their
// currency (`currency`), so a confirmed booking always has them and a failed write rolls the record back
// (`recordOrderPricing`). It writes no other column: the open-case mark stays `markOpenCase`'s. Proposed (lead), made
// after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change it: the name
// `recordOrderPricing`, its members and the write in the record step's transaction.
//
// 2026-12-01 (OBE-175): the reads of the watchdog `supply.paid_unticketed_watch` (paid-unticketed-watch.processor.ts):
// the suppliers of the flight orders whose booking holds captured money without a ticket (`paidUnticketedSuppliers`),
// those orders of the suppliers the watch follows (`paidUnticketedOrders`), and the opening time of the oldest open
// case among them (`oldestOpenCase`). Captured money without a ticket: the booking is not `ticketed`, and one of its
// payments is captured and not refunded in full (`captured_at` set, `amount_captured` above `amount_refunded`); its
// capture time is the earliest such `captured_at`. A ticket (status `ticketed`) or a full refund ends it. They read;
// the watch still marks a case only through `markOpenCase`. Proposed (lead), made after the owner's go for wave 77 and
// named in the wave's report, where the owner may change it: the three methods, their names, and this reading of
// "captured money without a ticket" (a partly ticketed or cancelled booking with captured money counts). 2026-12-01:
// accepted with the owner's go for wave 78.
//
// 2026-12-02 (OBE-176): the read of the console's list of open cases (`openCases`, console.bookings.listOpenCases,
// console/open-cases.service.ts) and the deadline of a case (`openCaseDeadlineOf`). A case is open while its order has
// the open-case mark and, for `paid_unticketed`, while its booking still holds captured money without a ticket (the
// reading of `oldestOpenCase` above: a ticket or a full refund ends it, though the mark stays); an `order_unknown` mark
// is open while it is set, as nothing closes it yet (OBE-173 sets it, OBE-198 adds its case states). The deadline is
// H hours (A32; OPEN_CASE_DEADLINE_MS, 24 hours until the owner sets H, OADR-0020 item 7) after the capture for
// `paid_unticketed`, and after the opening for `order_unknown`. The watchdog's read of the orders to alert now also
// answers the booking's environment, which its `supply.case_opened` message carries (supply-events.producer.ts).
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change
// it: the constant's and the methods' names, the reading of "open" for both kinds, and the order of the list (the
// nearest deadline first, then the booking's id). 2026-12-03: accepted with the owner's go for wave 81.
import { Injectable } from "@nestjs/common";
import { sql } from "@velexis/db";
import { newId } from "../common/ids";
import type { TenantTransaction } from "../tenancy/tenant-tx";

/** What a supplier order buys (`booking_supplier_orders.kind`): only `flight` in this release. */
export const SUPPLIER_ORDER_KINDS = ["flight"] as const;
export type SupplierOrderKind = (typeof SUPPLIER_ORDER_KINDS)[number];

/** The kinds of the open-case mark (`booking_supplier_orders.open_case_kind`). */
export const OPEN_CASE_KINDS = ["paid_unticketed", "order_unknown"] as const;
export type OpenCaseKind = (typeof OPEN_CASE_KINDS)[number];

/**
 * H (A32): an open case's deadline, the time by which the traveller gets the tickets or a full refund, is this long
 * after the capture (`paid_unticketed`) or the opening (`order_unknown`). A named constant of 24 hours until the owner
 * sets H (plan §8; OADR-0020 item 7, proposed); `OPEN_CASE_AGE_MAX` of deploy/scripts/healthcheck.sh is the same H for
 * the on-VM check and stays as it is.
 */
export const OPEN_CASE_DEADLINE_MS = 24 * 60 * 60_000;

/** The deadline of an open case of `kind`: H after the capture for `paid_unticketed`, after the opening otherwise. */
export function openCaseDeadlineOf(kind: OpenCaseKind, openedAt: Date, capturedAt: Date | null): Date {
  const from = kind === "paid_unticketed" && capturedAt !== null ? capturedAt : openedAt;
  return new Date(from.getTime() + OPEN_CASE_DEADLINE_MS);
}

/** The supplier's order status as a neutral state (`booking_supplier_orders.supplier_status`). */
export const SUPPLIER_ORDER_STATES = ["in_progress", "issued", "rejected", "cancelled"] as const;
export type SupplierOrderState = (typeof SUPPLIER_ORDER_STATES)[number];

/** A new order of a booking: its source and its kind; every other column starts empty. */
export interface NewSupplierOrder {
  readonly bookingId: string;
  /** The supplier of the source the order is placed with (the adapter's name). */
  readonly supplier: string;
  /** The supply id (`sup_…`) of that source, or null while the caller has none. */
  readonly supplyId: string | null;
  readonly kind: SupplierOrderKind;
  /** The row's creation time, which also stamps its id. */
  readonly now: Date;
}

/** What `recordOrderPricing` writes on an order (OBE-170): the order pricing Check payable answered, and the debit. */
export interface OrderPricingRecord {
  /** When the order was priced: the time the completion asked (`order_priced_at`). */
  readonly pricedAt: Date;
  /** The order pricing's amount, decimal text in `currency` (`order_priced_amount`). */
  readonly amount: string;
  /** The currency of both amounts (`currency`). */
  readonly currency: string;
  /** The end of the order's hold at the supplier (`hold_ends_at`). */
  readonly holdEndsAt: Date;
  /** The expected debit, decimal text in `currency` (`expected_debit_amount`). */
  readonly expectedDebit: string;
}

/** A `booking_supplier_orders` row. */
export interface SupplierOrderRow {
  readonly id: string;
  readonly bookingId: string;
  readonly supplier: string;
  readonly supplyId: string | null;
  readonly kind: string;
  readonly supplierOrderRef: string | null;
  readonly orderWriteAheadAt: Date | null;
  readonly ticketingWriteAheadAt: Date | null;
  readonly holdEndsAt: Date | null;
  readonly orderPricedAt: Date | null;
  /** Decimal text in `currency`. */
  readonly orderPricedAmount: string | null;
  readonly captureDeadlineAt: Date | null;
  readonly currency: string | null;
  /** Decimal text in `currency`. */
  readonly expectedDebitAmount: string | null;
  /** Decimal text in `currency`. */
  readonly reportedDebitAmount: string | null;
  readonly supplierStatus: string | null;
  readonly supplierStatusReadAt: Date | null;
  readonly openCaseKind: string | null;
  readonly openCaseOpenedAt: Date | null;
  readonly openCaseLastAlertAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The open-case mark after `markOpenCase`. */
export interface OpenCaseMark {
  /** This call opened the case: the order had no mark before it. */
  readonly opened: boolean;
  /** The case's kind: the one it was opened with, which a later call never changes. */
  readonly kind: string;
  readonly openedAt: Date;
  readonly lastAlertAt: Date;
}

/** A flight order whose booking holds captured money without a ticket (OBE-175's watch). */
export interface PaidUnticketedOrder {
  readonly orderId: string;
  readonly bookingId: string;
  /** The booking's reference, for the staff alert. */
  readonly reference: string;
  /** The booking's source (`bookings.supplier`, `bookings.supply_id`). */
  readonly supplier: string;
  readonly supplyId: string | null;
  /** The booking's environment (`bookings.environment`, OBE-176: the `supply.case_opened` message carries it). */
  readonly environment: string;
  /** The earliest capture of the booking's payments that are captured and not refunded in full. */
  readonly capturedAt: Date;
  readonly openCaseOpenedAt: Date | null;
  readonly openCaseLastAlertAt: Date | null;
}

/** An open case of the console's list (OBE-176): the booking and the case's mark, with its deadline. */
export interface OpenCaseRow {
  readonly bookingId: string;
  readonly reference: string;
  readonly kind: OpenCaseKind;
  readonly openedAt: Date;
  readonly deadlineAt: Date;
}

/** Which of the orders `paidUnticketedOrders` answers. */
export interface PaidUnticketedQuery {
  /** The booking suppliers the watch follows (by capability); none answers nothing. */
  readonly suppliers: readonly string[];
  /** Captured at this time or before: N minutes before the watch's run. */
  readonly capturedBy: Date;
  /** Only orders without an alert since this time (the start of the run's UTC day). */
  readonly notAlertedSince: Date;
  /** This one order only (the re-check under the lock), or every order. */
  readonly orderId?: string | undefined;
  readonly limit: number;
}

/**
 * The earliest capture of booking `b`'s payments that are captured and not refunded in full; NULL when it has none.
 * A correlated subquery on `payments`, whose `booking_id` the reference SQL indexes.
 */
const capturedAtOf = sql<Date | null>`(
  SELECT min(p.captured_at) FROM payments p
  WHERE p.booking_id = b.id AND p.captured_at IS NOT NULL AND p.amount_captured > p.amount_refunded
)`;

/** `markOpenCase` got an order id that the tenant's schema does not hold. */
export class SupplierOrderNotFoundError extends Error {
  override readonly name = "SupplierOrderNotFoundError";

  constructor(readonly orderId: string) {
    super(`booking_supplier_orders has no order ${orderId}`);
  }
}

@Injectable()
export class SupplierOrdersRepository {
  /**
   * Inserts the booking's order of `order.kind` and returns it. A second order of the same booking and kind fails on
   * the unique key `booking_supplier_orders_booking_kind_uq` (SQLSTATE 23505), and the caller's transaction with it.
   */
  async insertOrder(trx: TenantTransaction, order: NewSupplierOrder): Promise<SupplierOrderRow> {
    const id = newId("bso", order.now);
    await trx
      .insertInto("booking_supplier_orders")
      .values({
        id,
        booking_id: order.bookingId,
        supplier: order.supplier,
        supply_id: order.supplyId,
        kind: order.kind,
        created_at: order.now,
        updated_at: order.now,
      })
      .execute();
    const row = await this.order(trx, id);
    if (row === undefined) {
      throw new SupplierOrderNotFoundError(id);
    }
    return row;
  }

  /** The order `orderId`, or undefined when the tenant's schema holds none. */
  async order(trx: TenantTransaction, orderId: string): Promise<SupplierOrderRow | undefined> {
    return this.select(trx).where("id", "=", orderId).executeTakeFirst();
  }

  /** The booking's order of `kind`, or undefined when it has none. */
  async orderOfBooking(
    trx: TenantTransaction,
    bookingId: string,
    kind: SupplierOrderKind,
  ): Promise<SupplierOrderRow | undefined> {
    return this.select(trx).where("booking_id", "=", bookingId).where("kind", "=", kind).executeTakeFirst();
  }

  /**
   * The order write-ahead (money rule 2), committed with the caller's transaction before the order request leaves:
   * sets `order_write_ahead_at` to `at` only where it is still NULL, in one statement. True when this caller set it;
   * false when it was set already (by an earlier or a concurrent caller) or the order is not in the tenant's schema.
   * Only a caller that gets true sends the order request.
   */
  async setOrderWriteAhead(trx: TenantTransaction, orderId: string, at: Date): Promise<boolean> {
    const set = await trx
      .updateTable("booking_supplier_orders")
      .set({ order_write_ahead_at: at, updated_at: at })
      .where("id", "=", orderId)
      .where("order_write_ahead_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    return set !== undefined;
  }

  /**
   * The supplier's order number of the booking's order of `kind` (OBE-169): sets `supplier_order_ref` to `ref` only
   * where it is still NULL, in one statement. True when this caller set it; false when it was set already or the
   * booking has no such order.
   */
  async recordOrderRef(
    trx: TenantTransaction,
    bookingId: string,
    kind: SupplierOrderKind,
    ref: string,
    at: Date,
  ): Promise<boolean> {
    const set = await trx
      .updateTable("booking_supplier_orders")
      .set({ supplier_order_ref: ref, updated_at: at })
      .where("booking_id", "=", bookingId)
      .where("kind", "=", kind)
      .where("supplier_order_ref", "is", null)
      .returning("id")
      .executeTakeFirst();
    return set !== undefined;
  }

  /**
   * The order pricing of the booking's order of `kind` (OBE-170, see the file header): its time, amount, currency, the
   * hold end and the expected debit, in one statement in the caller's transaction. True when the booking has such an
   * order; false when it has none.
   */
  async recordOrderPricing(
    trx: TenantTransaction,
    bookingId: string,
    kind: SupplierOrderKind,
    pricing: OrderPricingRecord,
  ): Promise<boolean> {
    const set = await trx
      .updateTable("booking_supplier_orders")
      .set({
        order_priced_at: pricing.pricedAt,
        order_priced_amount: pricing.amount,
        hold_ends_at: pricing.holdEndsAt,
        expected_debit_amount: pricing.expectedDebit,
        currency: pricing.currency,
        updated_at: pricing.pricedAt,
      })
      .where("booking_id", "=", bookingId)
      .where("kind", "=", kind)
      .returning("id")
      .executeTakeFirst();
    return set !== undefined;
  }

  /**
   * The ticketing write-ahead (money rule 5), committed with the caller's transaction before the ticketing request
   * leaves: sets `ticketing_write_ahead_at` to `at` only where it is still NULL, in one statement. True when this
   * caller set it; false when it was set already or the order is not in the tenant's schema. On an order without the
   * supplier's order number it fails on the CHECK `booking_supplier_orders_ticketing_write_ahead_ck` (SQLSTATE 23514).
   */
  async setTicketingWriteAhead(trx: TenantTransaction, orderId: string, at: Date): Promise<boolean> {
    const set = await trx
      .updateTable("booking_supplier_orders")
      .set({ ticketing_write_ahead_at: at, updated_at: at })
      .where("id", "=", orderId)
      .where("ticketing_write_ahead_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    return set !== undefined;
  }

  /**
   * The one writer of the open-case mark (OADR-0020 item 9). Locks the order row (`FOR UPDATE`, so two callers take
   * turns), then sets `open_case_kind` and `open_case_opened_at` once, where no case is open, and `open_case_last_alert_at`
   * to `at` on every call: the caller sends its staff alert with it. A case already open keeps its kind and its
   * opening time. Says whether this call opened the case. Throws `SupplierOrderNotFoundError` for an order that the
   * tenant's schema does not hold. Runs in the caller's transaction, so the mark commits with the caller's other
   * writes (OBE-198 adds its case row here).
   */
  async markOpenCase(
    trx: TenantTransaction,
    orderId: string,
    mark: { readonly kind: OpenCaseKind; readonly at: Date },
  ): Promise<OpenCaseMark> {
    const before = await trx
      .selectFrom("booking_supplier_orders")
      .select(["open_case_kind as kind"])
      .where("id", "=", orderId)
      .forUpdate()
      .executeTakeFirst();
    if (before === undefined) {
      throw new SupplierOrderNotFoundError(orderId);
    }
    const after = await trx
      .updateTable("booking_supplier_orders")
      .set({
        open_case_kind: sql<string>`coalesce(open_case_kind, ${mark.kind})`,
        open_case_opened_at: sql<Date>`coalesce(open_case_opened_at, ${mark.at})`,
        open_case_last_alert_at: mark.at,
        updated_at: mark.at,
      })
      .where("id", "=", orderId)
      .returning([
        "open_case_kind as kind",
        "open_case_opened_at as openedAt",
        "open_case_last_alert_at as lastAlertAt",
      ])
      .executeTakeFirstOrThrow();
    return {
      opened: before.kind === null,
      kind: after.kind ?? mark.kind,
      openedAt: after.openedAt ?? mark.at,
      lastAlertAt: after.lastAlertAt ?? mark.at,
    };
  }

  /**
   * The suppliers (`bookings.supplier`) of the flight orders whose booking holds captured money without a ticket,
   * captured at `capturedBy` or before (see the file header), in order; the watch keeps those it follows by capability.
   */
  async paidUnticketedSuppliers(trx: TenantTransaction, capturedBy: Date): Promise<string[]> {
    const rows = await this.paidUnticketed(trx, capturedBy)
      .select("b.supplier as supplier")
      .distinct()
      .orderBy("b.supplier")
      .execute();
    return rows.map((row) => row.supplier);
  }

  /**
   * At most `query.limit` flight orders whose booking of one of `query.suppliers` holds captured money without a
   * ticket, captured at `query.capturedBy` or before, and not alerted since `query.notAlertedSince`: the oldest capture
   * first. Read without a lock; the watch locks and asks again for one order (`query.orderId`) before it marks it.
   */
  async paidUnticketedOrders(
    trx: TenantTransaction,
    query: PaidUnticketedQuery,
  ): Promise<PaidUnticketedOrder[]> {
    if (query.suppliers.length === 0) {
      return [];
    }
    let select = this.paidUnticketed(trx, query.capturedBy)
      .where("b.supplier", "in", [...query.suppliers])
      .where((eb) =>
        eb.or([
          eb("o.open_case_last_alert_at", "is", null),
          eb("o.open_case_last_alert_at", "<", query.notAlertedSince),
        ]),
      );
    if (query.orderId !== undefined) {
      select = select.where("o.id", "=", query.orderId);
    }
    const rows = await select
      .select([
        "o.id as orderId",
        "b.id as bookingId",
        "b.reference as reference",
        "b.supplier as supplier",
        "b.supply_id as supplyId",
        "b.environment as environment",
        capturedAtOf.as("capturedAt"),
        "o.open_case_opened_at as openCaseOpenedAt",
        "o.open_case_last_alert_at as openCaseLastAlertAt",
      ])
      .orderBy(capturedAtOf)
      .orderBy("o.id")
      .limit(query.limit)
      .execute();
    return rows.map((row) => ({ ...row, capturedAt: row.capturedAt ?? query.capturedBy }));
  }

  /**
   * The opening time of the oldest open case among the flight orders whose booking of one of `suppliers` still holds
   * captured money without a ticket; null when there is none. A case whose booking got its ticket or a full refund is
   * left out: it is no longer open, though its mark stays (no function clears it yet).
   */
  async oldestOpenCase(trx: TenantTransaction, suppliers: readonly string[]): Promise<Date | null> {
    if (suppliers.length === 0) {
      return null;
    }
    const row = await trx
      .selectFrom("booking_supplier_orders as o")
      .innerJoin("bookings as b", "b.id", "o.booking_id")
      .where("o.kind", "=", "flight")
      .where("b.status", "<>", "ticketed")
      .where("b.supplier", "in", [...suppliers])
      .where("o.open_case_opened_at", "is not", null)
      .where(sql<boolean>`${capturedAtOf} IS NOT NULL`)
      .select(sql<Date | null>`min(o.open_case_opened_at)`.as("oldest"))
      .executeTakeFirst();
    return row?.oldest ?? null;
  }

  /**
   * The open cases of the bookings of `environment` (OBE-176; see the file header): the orders with an open-case mark
   * of a known kind, a `paid_unticketed` one only while its booking holds captured money without a ticket, each with
   * its booking's id and reference, the mark's kind and opening time and its deadline; the nearest deadline first, then
   * the booking's id. The deadline is computed here, so the order is the deadline's.
   */
  async openCases(trx: TenantTransaction, environment: string): Promise<OpenCaseRow[]> {
    const deadline = sql<Date>`(CASE WHEN o.open_case_kind = 'paid_unticketed' THEN ${capturedAtOf}
      ELSE o.open_case_opened_at END) + ${OPEN_CASE_DEADLINE_MS}::bigint * interval '1 millisecond'`;
    const rows = await trx
      .selectFrom("booking_supplier_orders as o")
      .innerJoin("bookings as b", "b.id", "o.booking_id")
      .where("b.environment", "=", environment)
      .where("o.open_case_kind", "in", [...OPEN_CASE_KINDS])
      .where("o.open_case_opened_at", "is not", null)
      .where((eb) =>
        eb.or([
          eb("o.open_case_kind", "=", "order_unknown"),
          eb.and([eb("b.status", "<>", "ticketed"), sql<boolean>`${capturedAtOf} IS NOT NULL`]),
        ]),
      )
      .select([
        "b.id as bookingId",
        "b.reference as reference",
        "o.open_case_kind as kind",
        "o.open_case_opened_at as openedAt",
        deadline.as("deadlineAt"),
      ])
      .orderBy(deadline)
      .orderBy("b.id")
      .execute();
    return rows.map((row) => ({
      bookingId: row.bookingId,
      reference: row.reference,
      kind: row.kind as OpenCaseKind,
      openedAt: row.openedAt as Date,
      deadlineAt: row.deadlineAt,
    }));
  }

  /** The flight orders whose booking holds captured money without a ticket, captured at `capturedBy` or before. */
  private paidUnticketed(trx: TenantTransaction, capturedBy: Date) {
    return trx
      .selectFrom("booking_supplier_orders as o")
      .innerJoin("bookings as b", "b.id", "o.booking_id")
      .where("o.kind", "=", "flight")
      .where("b.status", "<>", "ticketed")
      .where(sql<boolean>`${capturedAtOf} <= ${capturedBy}`);
  }

  private select(trx: TenantTransaction) {
    return trx
      .selectFrom("booking_supplier_orders")
      .select([
        "id",
        "booking_id as bookingId",
        "supplier",
        "supply_id as supplyId",
        "kind",
        "supplier_order_ref as supplierOrderRef",
        "order_write_ahead_at as orderWriteAheadAt",
        "ticketing_write_ahead_at as ticketingWriteAheadAt",
        "hold_ends_at as holdEndsAt",
        "order_priced_at as orderPricedAt",
        sql<string | null>`order_priced_amount::text`.as("orderPricedAmount"),
        "capture_deadline_at as captureDeadlineAt",
        sql<string | null>`currency::text`.as("currency"),
        sql<string | null>`expected_debit_amount::text`.as("expectedDebitAmount"),
        sql<string | null>`reported_debit_amount::text`.as("reportedDebitAmount"),
        "supplier_status as supplierStatus",
        "supplier_status_read_at as supplierStatusReadAt",
        "open_case_kind as openCaseKind",
        "open_case_opened_at as openCaseOpenedAt",
        "open_case_last_alert_at as openCaseLastAlertAt",
        "created_at as createdAt",
        "updated_at as updatedAt",
      ]);
  }
}
