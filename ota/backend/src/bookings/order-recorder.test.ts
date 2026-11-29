// The record step's write of the order (OBE-125; order-recorder.ts `OrderRecorder.record`, supplier-order.ts): the
// booking row it updates holds the Flight Order id in `amadeus_order_id` and in `supplier_order_ref`, so a booking of
// this release has its order by `hasSupplierOrder` without the fallback that OBE-215 removes. Everything around the
// update is a stand-in: the repository records the update, the outbox and the document requests accept everything, and
// the order has no tickets and no travellers, so no document is sealed and no e-ticket e-mail is queued. The whole
// record step against PostgreSQL is test/integration/bookings.
import type { ConfigService } from "@nestjs/config";
import type { TenantSchema } from "@velexis/db";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import type { IdGenerator } from "../common/ids";
import type { SharedConfig } from "../config";
import type { DocumentRequests } from "../documents/documents.processor";
import type { OutboxService } from "../notifications/outbox.service";
import type { TenantContext } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type { BookingRow, BookingSettingsRow, BookingsRepository } from "./bookings.repository";
import { OrderRecorder, readCreatedOrder, type BookingTravelerDocuments } from "./order-recorder";
import { AMADEUS_SUPPLIER, hasSupplierOrder, supplierOrderRefOf } from "./supplier-order";

const NOW = new Date("2026-11-28T10:00:00.000Z");
const TRX = {} as TenantTransaction;

/** A collaborator the record step of an order without travellers or tickets never reaches. */
const unreached = new Proxy(
  {},
  {
    get: (_target, name) => {
      throw new Error(`not reached in this case: ${String(name)}`);
    },
  },
) as never;

/** The pending booking the record step completes (the columns it reads). */
const PENDING = {
  id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  reference: "VXAAAAAA",
  status: "pending",
  supplier: AMADEUS_SUPPLIER,
  supplierOrderRef: null,
  amadeusOrderId: null,
  customerId: null,
  contactEmail: "traveller@example.com",
  totalAmount: "440.00",
  currency: "EUR",
  queuingOfficeId: "NCE1A0950",
  ownerOfficeId: "NCE1A0950",
  validatingCarrier: null,
} as unknown as BookingRow;

const SETTINGS: BookingSettingsRow = {
  ticketingPolicy: "issue_after_payment",
  paymentTiming: "pay_now",
  timeZone: "Europe/Paris",
  bookingQueueNumber: null,
  bookingQueueCategory: 0,
  defaultLocale: "en",
};

function harness() {
  const updateBooking = vi.fn((_trx: TenantTransaction, _id: string, _values: Record<string, unknown>) =>
    Promise.resolve(),
  );
  const repository = {
    airportTimeZones: vi.fn(() => Promise.resolve(new Map<string, string>())),
    instants: vi.fn((_trx: TenantTransaction, locals: readonly unknown[]) =>
      Promise.resolve(locals.map(() => NOW)),
    ),
    insertChildren: vi.fn(() => Promise.resolve()),
    insertEvent: vi.fn(() => Promise.resolve()),
    updateBooking,
  };
  let sequence = 0;
  const recorder = new OrderRecorder(
    repository as unknown as BookingsRepository,
    unreached as BookingTravelerDocuments, // no traveller to seal
    { enqueue: vi.fn(() => Promise.resolve()) } as unknown as OutboxService,
    {
      newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}`,
    } as unknown as IdGenerator,
    { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    { get: () => "example.test" } as unknown as ConfigService<SharedConfig, true>,
    { afterBookingEvent: vi.fn(() => Promise.resolve()) } as unknown as DocumentRequests,
    unreached as TenantContext, // no e-ticket e-mail
  );
  return { recorder, updateBooking };
}

describe("the record step's write of the order (OBE-125)", () => {
  it("[OBE-125] writes the Flight Order id in amadeus_order_id and in supplier_order_ref", async () => {
    const order = readCreatedOrder(buildCreatedOrderBody());
    if (order === undefined) {
      throw new Error("the fixture's order does not read");
    }
    const h = harness();

    await h.recorder.record(TRX, {
      schema: "tenant_alpha" as TenantSchema,
      tenantKey: "alpha",
      booking: PENDING,
      order,
      travelers: [],
      contacts: [],
      remarks: [],
      settings: SETTINGS,
      policy: "issue_after_payment",
      issueRequested: false,
      locale: "en",
      actor: { type: "system", id: null },
      requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      supplierRequestId: null,
      now: NOW,
    });

    expect(h.updateBooking).toHaveBeenCalledOnce();
    const [, id, values] = h.updateBooking.mock.calls[0] ?? [];
    expect(id).toBe(PENDING.id);
    expect(values).toMatchObject({ amadeus_order_id: order.id, supplier_order_ref: order.id });
    // The booking as written has its order by the rule, without the fallback to amadeus_order_id.
    const written = {
      supplier: PENDING.supplier,
      supplierOrderRef: values?.["supplier_order_ref"] as string | null,
      amadeusOrderId: null,
    };
    expect(hasSupplierOrder(written)).toBe(true);
    expect(supplierOrderRefOf(written)).toBe(order.id);
  });
});
