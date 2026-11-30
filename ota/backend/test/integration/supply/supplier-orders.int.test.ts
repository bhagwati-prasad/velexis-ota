// SupplierOrdersRepository against PostgreSQL 16 (OBE-168; tenant migration 0011; multi-supplier plan §4.10, plan key
// BM7-01; OADR-0020 items 5 and 9, accepted in part with the owner's go for wave 76):
//   - the repository's steps on an order of the fake source (test/supply/fake-adapter.ts): insert and read, a second
//     flight order of one booking refused by the unique key, each write-ahead set once (the time only where it is NULL,
//     true for the caller that set it), the ticketing write-ahead refused without an order number, and the open-case
//     mark with its last alert (opened once, the kind and the opening time kept, the last alert moved);
//   - two callers of each write-ahead and of the open-case mark: one held open while the other waits on the row lock,
//     and several racing at once; exactly one sets each;
//   - isolation between two tenants: no row of one tenant is read or changed in the other tenant's transaction;
//   - the table stores a row of the fake source and of an unknown supplier alike, and the booking of the fake source
//     keeps the three columns of bookings_supplier_fence_ck (0010) empty;
//   - the open-case mark has one writer: no file of src/ but the repository writes its columns, and in the repository
//     only markOpenCase does.
// Tenant rows are written and read as velexis_ota_app through tenantTx, the application's path (the repository takes
// the transaction it opens); pg_locks is read as velexis_migrator. No platform row is needed: the repository takes a
// transaction, never a tenant. The file runs on its own clone of the @velexis/testing template.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Insertable,
  type Kysely,
} from "@velexis/db";
import type { PlatformDatabase, TenantDatabase, TenantDb } from "@velexis/db";
import { migrateTenantSchema } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import {
  SupplierOrderNotFoundError,
  SupplierOrdersRepository,
  type SupplierOrderRow,
} from "../../../src/bookings/supplier-orders.repository";
import { newId } from "../../../src/common/ids";
import { APP_DIR } from "../../../src/config";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { FakeAdapter } from "../../supply/fake-adapter";

/** The fake source's supplier: a supplier with an adapter in the tests only. */
const FAKE = new FakeAdapter().supplier;
/** A supplier that no adapter serves: an unknown source. Made up for the test. */
const UNKNOWN = "acme-gds";
const ALPHA = "tenant_so_alpha";
const BETA = "tenant_so_beta";
/** SQLSTATEs: unique_violation, check_violation, foreign_key_violation. */
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";
const NOW = new Date("2027-03-10T12:00:00.000Z");
const DEPARTURE = new Date("2027-04-15T08:15:00.000Z");
const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

const quietPoolLogger = { error: (): void => undefined };
const orders = new SupplierOrdersRepository();

let db: TestDatabase;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx. */
let app: TenantDb;
let migratorPool: ReturnType<typeof createPool>;
/** velexis_migrator: pg_locks only. */
let migrator: Kysely<PlatformDatabase>;

beforeAll(async () => {
  db = await createTestDatabase();
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 8,
  });
  app = createTenantDb(otaPool, { appEnv: "test" });
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 1,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  for (const schema of [ALPHA, BETA]) {
    await migrateTenantSchema({
      schema,
      dir: TENANT_MIGRATIONS_DIR,
      url: db.urlFor("provisioner"),
      create: true,
    });
  }
}, 60_000);

afterAll(async () => {
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

// ---- Helpers ----------------------------------------------------------------------------------------------------

type BookingInsert = Insertable<TenantDatabase["bookings"]>;

/**
 * A pending booking of `supplier`. A booking of any supplier but Amadeus writes none of the three columns of
 * bookings_supplier_fence_ck: no amadeus_order_id, no ticketing_next_attempt_at and no reconcile_until.
 */
function booking(supplier: string): BookingInsert {
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "pending",
    ticketing_status: "pending",
    supplier,
    first_departure_at: DEPARTURE,
    last_arrival_at: new Date(DEPARTURE.getTime() + 3 * 60 * 60_000),
    currency: "EUR",
    net_amount: "400.00",
    total_amount: "440.00",
    contact_email: "traveller@example.com",
    lead_last_name: "SAMPLE",
  };
}

const inTenant = <T>(schema: string, fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(app, schema, fn);

/** A booking of `supplier` in `schema` with its flight order; the order as inserted. */
async function bookingWithOrder(schema: string, supplier = FAKE): Promise<SupplierOrderRow> {
  const row = booking(supplier);
  return inTenant(schema, async (trx) => {
    await trx.insertInto("bookings").values(row).execute();
    return orders.insertOrder(trx, { bookingId: row.id, supplier, supplyId: null, kind: "flight", now: NOW });
  });
}

/** Records the supplier's order number, as the order step of a later task does (test arrangement). */
const recordOrderRef = (schema: string, orderId: string, ref: string) =>
  inTenant(schema, (trx) =>
    trx
      .updateTable("booking_supplier_orders")
      .set({ supplier_order_ref: ref })
      .where("id", "=", orderId)
      .execute(),
  );

const orderIn = (schema: string, orderId: string) => inTenant(schema, (trx) => orders.order(trx, orderId));

/** The SQLSTATE and constraint of the error that `promise` fails with. */
async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string | undefined; constraint: string | undefined }> {
  const error = (await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as { code?: string; constraint?: string } | undefined;
  expect(error, "the write was expected to fail").toBeInstanceOf(Error);
  return { code: error?.code, constraint: error?.constraint };
}

/**
 * Resolves once a backend of this test's database waits for a lock that another holds: an ungranted lock in pg_locks of
 * a session of this database (pg_stat_activity's pid and database are readable by every role).
 */
async function aLockWaiter(): Promise<void> {
  const deadline = Date.now() + 4_000;
  for (;;) {
    const { rows } = await sql<{ waiting: number }>`
      SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks l
      JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`.execute(migrator);
    if ((rows[0]?.waiting ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("no transaction waited for the held row lock within 4 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Two callers of `step`: the first runs it in a transaction that stays open until the second waits for the row lock,
 * then commits; the second runs it in its own transaction meanwhile. Their answers, first then second.
 */
async function heldAndWaiting<T>(
  schema: string,
  step: (trx: TenantTransaction, caller: 1 | 2) => Promise<T>,
): Promise<[T, T]> {
  let firstDone!: (value: T) => void;
  const firstAnswer = new Promise<T>((resolve) => (firstDone = resolve));
  const first = inTenant(schema, async (trx) => {
    const answer = await step(trx, 1);
    firstDone(answer);
    await aLockWaiter();
    return answer;
  });
  await firstAnswer;
  const second = inTenant(schema, (trx) => step(trx, 2));
  return Promise.all([first, second]);
}

/** The repository, relative to the package: the one file of src/ that may write the open-case mark. */
const REPOSITORY_FILE = "src/bookings/supplier-orders.repository.ts";

/**
 * A write of a column of the open-case mark: its key in a Kysely `set` or `values` object, or its assignment after
 * `SET` in an SQL template. A read (`select`, `where`, a returned alias) matches neither.
 */
const OPEN_CASE_WRITE =
  /\bopen_case_(?:kind|opened_at|last_alert_at)\s*:|\bSET\b[^`]*?\bopen_case_(?:kind|opened_at|last_alert_at)\s*=(?!=)/gi;

/** Every TypeScript file of src/ but the tests, relative to the package. */
function sourceFiles(directory = join(APP_DIR, "src")): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [relative(APP_DIR, path)] : [];
  });
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("SupplierOrdersRepository on PostgreSQL (OBE-168)", () => {
  it("[OBE-168 AC4] inserts a booking's flight order of the fake source and reads it back by id and by booking", async () => {
    const inserted = await bookingWithOrder(ALPHA);

    expect(inserted).toEqual({
      id: expect.stringMatching(/^bso_[0-9A-HJKMNP-TV-Z]{26}$/) as string,
      bookingId: expect.stringMatching(/^bkg_/) as string,
      supplier: FAKE,
      supplyId: null,
      kind: "flight",
      supplierOrderRef: null,
      orderWriteAheadAt: null,
      ticketingWriteAheadAt: null,
      holdEndsAt: null,
      orderPricedAt: null,
      orderPricedAmount: null,
      captureDeadlineAt: null,
      currency: null,
      expectedDebitAmount: null,
      reportedDebitAmount: null,
      supplierStatus: null,
      supplierStatusReadAt: null,
      openCaseKind: null,
      openCaseOpenedAt: null,
      openCaseLastAlertAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(await orderIn(ALPHA, inserted.id)).toEqual(inserted);
    expect(await inTenant(ALPHA, (trx) => orders.orderOfBooking(trx, inserted.bookingId, "flight"))).toEqual(
      inserted,
    );
  });

  it("[OBE-168 AC3] refuses a second flight order of one booking on the unique key, and keeps the first", async () => {
    const first = await bookingWithOrder(ALPHA);

    expect(
      await refusal(
        inTenant(ALPHA, (trx) =>
          orders.insertOrder(trx, {
            bookingId: first.bookingId,
            supplier: FAKE,
            supplyId: null,
            kind: "flight",
            now: later(1),
          }),
        ),
      ),
    ).toEqual({ code: UNIQUE_VIOLATION, constraint: "booking_supplier_orders_booking_kind_uq" });
    const kept = await inTenant(ALPHA, (trx) =>
      trx
        .selectFrom("booking_supplier_orders")
        .select("id")
        .where("booking_id", "=", first.bookingId)
        .execute(),
    );
    expect(kept).toEqual([{ id: first.id }]);
  });

  describe("the order write-ahead", () => {
    it("[OBE-168 AC4] sets the time once: the first caller gets true, a later one false, and the time stays", async () => {
      const { id } = await bookingWithOrder(ALPHA);

      expect(await inTenant(ALPHA, (trx) => orders.setOrderWriteAhead(trx, id, later(10)))).toBe(true);
      expect(await inTenant(ALPHA, (trx) => orders.setOrderWriteAhead(trx, id, later(20)))).toBe(false);
      expect(await orderIn(ALPHA, id)).toMatchObject({ orderWriteAheadAt: later(10), updatedAt: later(10) });
    });

    it("[OBE-168 AC3] of two concurrent callers exactly one sets it: the second waits for the first's commit and gets false", async () => {
      const { id } = await bookingWithOrder(ALPHA);

      const answers = await heldAndWaiting(ALPHA, (trx, caller) =>
        orders.setOrderWriteAhead(trx, id, later(caller)),
      );

      expect(answers).toEqual([true, false]);
      expect((await orderIn(ALPHA, id))?.orderWriteAheadAt).toEqual(later(1));
    });

    it("[OBE-168 AC3] of eight callers racing at once exactly one sets it, and the time is the winner's", async () => {
      const { id } = await bookingWithOrder(ALPHA);
      const times = Array.from({ length: 8 }, (_, index) => later(100 + index));

      const answers = await Promise.all(
        times.map((at) => inTenant(ALPHA, (trx) => orders.setOrderWriteAhead(trx, id, at))),
      );

      expect(answers.filter(Boolean)).toHaveLength(1);
      expect((await orderIn(ALPHA, id))?.orderWriteAheadAt).toEqual(times[answers.indexOf(true)]);
    });
  });

  describe("the ticketing write-ahead", () => {
    it("[OBE-168 AC4] is refused without the supplier's order number (the CHECK), and sets the time once with one", async () => {
      const { id } = await bookingWithOrder(ALPHA);

      expect(
        await refusal(inTenant(ALPHA, (trx) => orders.setTicketingWriteAhead(trx, id, later(5)))),
      ).toEqual({
        code: CHECK_VIOLATION,
        constraint: "booking_supplier_orders_ticketing_write_ahead_ck",
      });
      expect((await orderIn(ALPHA, id))?.ticketingWriteAheadAt).toBeNull();

      await recordOrderRef(ALPHA, id, "fake-order-42");
      expect(await inTenant(ALPHA, (trx) => orders.setTicketingWriteAhead(trx, id, later(10)))).toBe(true);
      expect(await inTenant(ALPHA, (trx) => orders.setTicketingWriteAhead(trx, id, later(20)))).toBe(false);
      expect(await orderIn(ALPHA, id)).toMatchObject({
        supplierOrderRef: "fake-order-42",
        ticketingWriteAheadAt: later(10),
        orderWriteAheadAt: null,
      });
    });

    it("[OBE-168 AC3] of two concurrent callers exactly one sets it: the second waits for the first's commit and gets false", async () => {
      const { id } = await bookingWithOrder(ALPHA);
      await recordOrderRef(ALPHA, id, "fake-order-43");

      const answers = await heldAndWaiting(ALPHA, (trx, caller) =>
        orders.setTicketingWriteAhead(trx, id, later(caller)),
      );

      expect(answers).toEqual([true, false]);
      expect((await orderIn(ALPHA, id))?.ticketingWriteAheadAt).toEqual(later(1));
    });

    it("[OBE-168 AC3] of eight callers racing at once exactly one sets it, and the time is the winner's", async () => {
      const { id } = await bookingWithOrder(ALPHA);
      await recordOrderRef(ALPHA, id, "fake-order-44");
      const times = Array.from({ length: 8 }, (_, index) => later(200 + index));

      const answers = await Promise.all(
        times.map((at) => inTenant(ALPHA, (trx) => orders.setTicketingWriteAhead(trx, id, at))),
      );

      expect(answers.filter(Boolean)).toHaveLength(1);
      expect((await orderIn(ALPHA, id))?.ticketingWriteAheadAt).toEqual(times[answers.indexOf(true)]);
    });
  });

  describe("the open-case mark", () => {
    it("[OBE-168 AC4] opens the case once with its kind and time, and each later call records only the last alert", async () => {
      const { id } = await bookingWithOrder(ALPHA);

      const opened = await inTenant(ALPHA, (trx) =>
        orders.markOpenCase(trx, id, { kind: "order_unknown", at: later(30) }),
      );
      expect(opened).toEqual({
        opened: true,
        kind: "order_unknown",
        openedAt: later(30),
        lastAlertAt: later(30),
      });

      // A later alert, even one that names another kind, keeps the case as it was opened.
      const again = await inTenant(ALPHA, (trx) =>
        orders.markOpenCase(trx, id, { kind: "paid_unticketed", at: later(90) }),
      );
      expect(again).toEqual({
        opened: false,
        kind: "order_unknown",
        openedAt: later(30),
        lastAlertAt: later(90),
      });
      expect(await orderIn(ALPHA, id)).toMatchObject({
        openCaseKind: "order_unknown",
        openCaseOpenedAt: later(30),
        openCaseLastAlertAt: later(90),
        updatedAt: later(90),
        orderWriteAheadAt: null,
        ticketingWriteAheadAt: null,
      });
    });

    it("[OBE-168 AC4] of two concurrent callers exactly one opens the case; the second records its alert after the first's commit", async () => {
      const { id } = await bookingWithOrder(ALPHA);

      const marks = await heldAndWaiting(ALPHA, (trx, caller) =>
        orders.markOpenCase(trx, id, { kind: "paid_unticketed", at: later(caller * 60) }),
      );

      expect(marks).toEqual([
        { opened: true, kind: "paid_unticketed", openedAt: later(60), lastAlertAt: later(60) },
        { opened: false, kind: "paid_unticketed", openedAt: later(60), lastAlertAt: later(120) },
      ]);
    });

    it("[OBE-168 AC4] refuses an order that the tenant's schema does not hold", async () => {
      const missing = newId("bso", NOW);
      await expect(
        inTenant(ALPHA, (trx) => orders.markOpenCase(trx, missing, { kind: "order_unknown", at: NOW })),
      ).rejects.toThrow(SupplierOrderNotFoundError);
    });
  });

  it("[OBE-168 AC2] isolates two tenants: no row of one tenant is read or changed in the other tenant's transaction", async () => {
    const alphaOrder = await bookingWithOrder(ALPHA);
    await recordOrderRef(ALPHA, alphaOrder.id, "fake-order-alpha");
    const betaOrder = await bookingWithOrder(BETA);
    const alphaBefore = await orderIn(ALPHA, alphaOrder.id);

    await inTenant(BETA, async (trx) => {
      // Reads: neither by id nor by booking.
      expect(await orders.order(trx, alphaOrder.id)).toBeUndefined();
      expect(await orders.orderOfBooking(trx, alphaOrder.bookingId, "flight")).toBeUndefined();
      // Changes: no write-ahead reaches alpha's order, and no mark.
      expect(await orders.setOrderWriteAhead(trx, alphaOrder.id, later(5))).toBe(false);
      expect(await orders.setTicketingWriteAhead(trx, alphaOrder.id, later(5))).toBe(false);
      await expect(
        orders.markOpenCase(trx, alphaOrder.id, { kind: "order_unknown", at: later(5) }),
      ).rejects.toThrow(SupplierOrderNotFoundError);
      // Beta's own order is there.
      expect((await orders.order(trx, betaOrder.id))?.bookingId).toBe(betaOrder.bookingId);
    });
    // Nor can beta give alpha's booking an order: the booking is not in beta's schema.
    expect(
      await refusal(
        inTenant(BETA, (trx) =>
          orders.insertOrder(trx, {
            bookingId: alphaOrder.bookingId,
            supplier: FAKE,
            supplyId: null,
            kind: "flight",
            now: later(5),
          }),
        ),
      ),
    ).toEqual({ code: FOREIGN_KEY_VIOLATION, constraint: "booking_supplier_orders_booking_id_fkey" });

    // Alpha's order is as it was, and alpha does not see beta's.
    expect(await orderIn(ALPHA, alphaOrder.id)).toEqual(alphaBefore);
    expect(await orderIn(ALPHA, betaOrder.id)).toBeUndefined();
    // The same steps in alpha's own transaction do change it.
    expect(await inTenant(ALPHA, (trx) => orders.setOrderWriteAhead(trx, alphaOrder.id, later(6)))).toBe(
      true,
    );
  });

  it("[OBE-168 AC4] stores an order of an unknown supplier as one of the fake source, and the fake booking keeps the fenced columns empty", async () => {
    const fakeOrder = await bookingWithOrder(ALPHA, FAKE);
    const unknownOrder = await bookingWithOrder(ALPHA, UNKNOWN);

    for (const { id } of [fakeOrder, unknownOrder]) {
      await recordOrderRef(ALPHA, id, `ref-${id}`);
      await inTenant(ALPHA, async (trx) => {
        expect(await orders.setOrderWriteAhead(trx, id, later(1))).toBe(true);
        expect(await orders.setTicketingWriteAhead(trx, id, later(2))).toBe(true);
        expect((await orders.markOpenCase(trx, id, { kind: "paid_unticketed", at: later(3) })).opened).toBe(
          true,
        );
      });
    }
    const [fakeAfter, unknownAfter] = await Promise.all([
      orderIn(ALPHA, fakeOrder.id),
      orderIn(ALPHA, unknownOrder.id),
    ]);
    const steps = (row: SupplierOrderRow | undefined) => ({
      orderWriteAheadAt: row?.orderWriteAheadAt,
      ticketingWriteAheadAt: row?.ticketingWriteAheadAt,
      openCaseKind: row?.openCaseKind,
      openCaseOpenedAt: row?.openCaseOpenedAt,
    });
    expect(fakeAfter?.supplier).toBe(FAKE);
    expect(unknownAfter?.supplier).toBe(UNKNOWN);
    expect(steps(fakeAfter)).toEqual(steps(unknownAfter));

    // The order state lives on the order row: the booking of the fake source holds none of the fenced columns.
    const fenced = await inTenant(ALPHA, (trx) =>
      trx
        .selectFrom("bookings")
        .select(["amadeus_order_id", "ticketing_next_attempt_at", "reconcile_until"])
        .where("id", "=", fakeOrder.bookingId)
        .executeTakeFirstOrThrow(),
    );
    expect(fenced).toEqual({
      amadeus_order_id: null,
      ticketing_next_attempt_at: null,
      reconcile_until: null,
    });
  });

  it("[OBE-168 AC4] has one writer of the open-case mark: markOpenCase, and no other file or method of src/", () => {
    const writers = sourceFiles().filter(
      (file) => [...readFileSync(join(APP_DIR, file), "utf8").matchAll(OPEN_CASE_WRITE)].length > 0,
    );
    expect(writers).toEqual([REPOSITORY_FILE]);

    // In the repository, every write of the three columns lies in the body of markOpenCase, and it writes all three.
    const source = readFileSync(join(APP_DIR, REPOSITORY_FILE), "utf8");
    const start = source.indexOf("  async markOpenCase(");
    const next = source.slice(start + 1).search(/\n {2}(?:async |private |\/\*\*)/);
    expect(start).toBeGreaterThan(0);
    expect(next).toBeGreaterThan(0);
    const end = start + 1 + next;
    const writes = [...source.matchAll(OPEN_CASE_WRITE)];
    expect(writes.map(({ index = -1 }) => index >= start && index < end)).toEqual([true, true, true]);
    expect(writes.map((write) => /open_case_\w+/.exec(write[0])?.[0])).toEqual([
      "open_case_kind",
      "open_case_opened_at",
      "open_case_last_alert_at",
    ]);
  });
});
