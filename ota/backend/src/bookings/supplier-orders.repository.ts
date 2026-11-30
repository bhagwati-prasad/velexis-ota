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
//     the owner's go for wave 76 and named in the wave's report, where the owner may change it). It locks the order
//     row, sets the kind and the opening time once and records the last alert each time, in the caller's transaction,
//     and says whether this call opened the case. OBE-171, OBE-172, OBE-173 and OBE-175 call it and never write those
//     columns themselves; OBE-198 later inserts its case row here, in the same transaction.
// The other columns (the order number, the hold end, the order pricing, the capture deadline, the debits and the
// supplier's last status) get their writers with the tasks that use them (OBE-169 to OBE-175).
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
