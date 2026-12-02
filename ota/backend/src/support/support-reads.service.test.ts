// The support reads (OBE-197; support-reads.service.ts) with every dependency faked: the token is checked first (401),
// then the booking (404) and its source (404 for an own, unknown or missing source, with no supplier call), then each
// read writes one staff_actions row through StaffActionsWriter.record with the actor platform_staff and the handoff's
// reason; the fresh read changes no booking and is audited failed when it fails; the queue snapshots are those of the
// Velexis offices only. The reads through the API's whole pipeline: test/integration/support/.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import type { Clock } from "../common/clock";
import { newId } from "../common/ids";
import type { QueueSnapshotsRepository } from "../console/queue-snapshots.repository";
import type { StaffActionEntry, StaffActionsWriter } from "../console/staff-actions.writer";
import type { SupplierLogRepository } from "../console/supplier-log.repository";
import type { SupplyEngine } from "../supply/engine/supply-engine";
import type { ReadOrderCallResult } from "../supply/interface";
import type { AmadeusToolCalls } from "../supply/tools/amadeus-tool-calls";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { TenantContext } from "../tenancy/tenant-context";
import type { TenantTx } from "../tenancy/tenant-tx";
import type { SupportBookingRow, SupportReadsRepository } from "./support-reads.repository";
import {
  SUPPORT_READ_ACTIONS,
  SUPPORT_SUPPLIER_READ_OPERATION,
  SupportReadsService,
} from "./support-reads.service";
import type { SupportSession, SupportSessions } from "./support-sessions";

const TENANT_ID = newId("ten");
const BOOKING_ID = newId("bkg");
const ACCOUNT_ID = newId("acc");
const TOKEN = `sst_${"t".repeat(43)}`;
const VELEXIS_SUPPLY = "sup_01JA2Z9W5K7Q3M8N";
const OWN_SUPPLY = "sup_01JA2Z9W5K7Q3M8P";
const OWN_SOURCE_SUPPLY = "sup_01JA2Z9W5K7Q3M8R";
const NAMED_SUPPLY = "sup_01JA2Z9W5K7Q3M8S";
/** The source each made-up supply id names. */
const SUPPLY_SOURCES: Record<string, string> = {
  [VELEXIS_SUPPLY]: "ssr_velexis",
  [OWN_SUPPLY]: "ssr_own",
  [OWN_SOURCE_SUPPLY]: "ssr_own_source",
  [NAMED_SUPPLY]: "ssr_named",
};
const NOW = new Date("2026-12-01T10:00:00.000Z");
const REASON = "Supplier asks about the refund of this order";

const SESSION: SupportSession = {
  tenantId: TENANT_ID,
  environment: "test",
  bookingId: BOOKING_ID,
  accountId: ACCOUNT_ID,
  reason: REASON,
  handoffRequestId: null,
  createdAt: NOW,
  expiresAt: new Date(NOW.getTime() + 900_000),
};

const bookingRow = (overrides: Partial<SupportBookingRow> = {}): SupportBookingRow => ({
  id: BOOKING_ID,
  environment: "test",
  reference: "VX7K2M9P",
  status: "confirmed",
  supplier: "amadeus",
  supplyId: VELEXIS_SUPPLY,
  supplierOrderRef: "ORDER1",
  amadeusOrderId: "ORDER1",
  ownerOfficeId: "MADVX2100",
  queuingOfficeId: "MADVX2100",
  ticketingDeadlineAt: null,
  lastTicketingDate: null,
  ...overrides,
});

interface Options {
  readonly session?: SupportSession | undefined;
  readonly booking?: SupportBookingRow | undefined;
  readonly readOrder?: () => Promise<ReadOrderCallResult>;
  readonly offices?: () => Promise<unknown>;
}

function setup(options: Options = {}) {
  const recorded: StaffActionEntry[] = [];
  const sessions = {
    verify: vi.fn(() => Promise.resolve("session" in options ? options.session : SESSION)),
  };
  const trx = { trx: true };
  const tx = { run: vi.fn(<T>(work: (t: unknown) => Promise<T>) => work(trx)) };
  const writer = {
    record: vi.fn((_trx: unknown, entry: StaffActionEntry) => {
      recorded.push(entry);
      return Promise.resolve("sact_x");
    }),
  };
  const repository = {
    booking: vi.fn(() => Promise.resolve("booking" in options ? options.booking : bookingRow())),
    segments: vi.fn(() => Promise.resolve([])),
    travelerNames: vi.fn(() => Promise.resolve([{ firstName: "ANNA", middleName: null, lastName: "BERG" }])),
    tickets: vi.fn(() => Promise.resolve([])),
    payments: vi.fn(() => Promise.resolve([])),
  };
  const supplierLog = { bookingPage: vi.fn(() => Promise.resolve([])) };
  const snapshots = {
    list: vi.fn((_trx: unknown, query: { officeId: string }) =>
      Promise.resolve([
        {
          id: `qsn_${query.officeId}0000000000`,
          environment: "test",
          officeId: query.officeId,
          queueId: 12,
          category: 0,
          maxRequested: null,
          itemCount: 0,
          fetchedByStaffId: null,
          supplierRequestId: null,
          fetchedVia: "queues.poll",
          fetchedAt: NOW,
          sortKey: "2026-12-01T10:00:00.000000",
          warnings: null,
          response: { data: [] },
        },
      ]),
    ),
    bookingLinks: vi.fn(() => Promise.resolve(new Map())),
  };
  const sources: Record<string, { credentialSource: string; tenantId: string | null }> = {
    ssr_velexis: { credentialSource: "velexis", tenantId: null },
    ssr_own: { credentialSource: "tenant", tenantId: TENANT_ID },
    // Each half of the rule alone: an own credential source, and a source that names an OTA.
    ssr_own_source: { credentialSource: "tenant", tenantId: null },
    ssr_named: { credentialSource: "velexis", tenantId: TENANT_ID },
  };
  const platform = {
    supplySourceOfId: vi.fn((supplyId: string) => {
      const sourceId = SUPPLY_SOURCES[supplyId];
      return Promise.resolve(
        sourceId === undefined ? null : { supplyId, supplySourceId: sourceId, current: true },
      );
    }),
    supplySource: vi.fn((id: string) =>
      Promise.resolve(
        sources[id] === undefined
          ? null
          : { id, supplier: "amadeus", environment: "test", salesStop: null, ...sources[id] },
      ),
    ),
  };
  const engine = {
    readOrder: vi.fn(
      options.readOrder ??
        (() =>
          Promise.resolve<ReadOrderCallResult>({
            outcome: "not_found",
            error: new AppError("NOT_FOUND"),
            call: null,
          })),
    ),
  };
  const tools = {
    tenantOffices: vi.fn(
      options.offices ??
        (() =>
          Promise.resolve({
            connection: { credentialSource: "velexis", officeIds: ["MADVX2100"] },
            orderOfficeIds: ["MADVX2100", "MADVX2200"],
          })),
    ),
  };
  const tenants = {
    require: () => ({
      tenantId: TENANT_ID,
      environment: "test",
      schemaName: "tenant_alpha",
      requestId: "req_1",
    }),
  };
  const clock = { now: () => NOW };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new SupportReadsService(
    sessions as unknown as SupportSessions,
    tenants as unknown as TenantContext,
    tx as unknown as TenantTx,
    writer as unknown as StaffActionsWriter,
    repository as unknown as SupportReadsRepository,
    supplierLog as unknown as SupplierLogRepository,
    snapshots as unknown as QueueSnapshotsRepository,
    platform as unknown as PlatformCache,
    engine as unknown as SupplyEngine,
    tools as unknown as AmadeusToolCalls,
    clock as unknown as Clock,
    logger as unknown as PinoLogger,
  );
  return { service, recorded, sessions, repository, engine, tools, snapshots, supplierLog, logger };
}

const reads = (service: SupportReadsService, token: string | undefined) => ({
  view: () => service.view(BOOKING_ID, token),
  supplierRead: () => service.supplierRead(BOOKING_ID, token),
  supplierRequests: () => service.supplierRequests(BOOKING_ID, token, {}),
  queueSnapshots: () => service.queueSnapshots(BOOKING_ID, token),
});

describe("the support token", () => {
  it("[OBE-197 AC4] refuses a missing or refused token with 401 on each read, before reading the booking", async () => {
    for (const [token, session] of [
      [undefined, SESSION],
      [TOKEN, undefined],
    ] as const) {
      const { service, repository, engine, recorded, sessions } = setup({ session });
      for (const [name, read] of Object.entries(reads(service, token))) {
        await expect(read(), name).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      }
      expect(repository.booking).not.toHaveBeenCalled();
      expect(engine.readOrder).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
      if (token !== undefined) {
        expect(sessions.verify).toHaveBeenCalledWith(TOKEN, {
          tenantId: TENANT_ID,
          environment: "test",
          bookingId: BOOKING_ID,
        });
      }
    }
  });
});

describe("the booking and its source", () => {
  it("[OBE-197 AC2] answers 404 for an unknown booking, an own source, an unknown or a missing supply id, with no supplier call and no row", async () => {
    for (const booking of [
      undefined,
      bookingRow({ supplyId: OWN_SUPPLY }),
      bookingRow({ supplyId: OWN_SOURCE_SUPPLY }),
      bookingRow({ supplyId: NAMED_SUPPLY }),
      bookingRow({ supplyId: "sup_01JA2Z9W5K7Q3M8Q" }),
      bookingRow({ supplyId: null }),
      bookingRow({ environment: "live" }),
      bookingRow({ supplier: "pkfare" }),
    ]) {
      const { service, engine, tools, recorded, snapshots, supplierLog } = setup({ booking });
      for (const [name, read] of Object.entries(reads(service, TOKEN))) {
        await expect(read(), name).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      expect(engine.readOrder).not.toHaveBeenCalled();
      expect(tools.tenantOffices).not.toHaveBeenCalled();
      expect(snapshots.list).not.toHaveBeenCalled();
      expect(supplierLog.bookingPage).not.toHaveBeenCalled();
      expect(recorded).toEqual([]);
    }
  });
});

describe("the audit row of each read", () => {
  it("[OBE-197 AC3] writes exactly one staff_actions row per read, with the actor platform_staff, the booking and the handoff's reason", async () => {
    const { service, recorded } = setup({
      readOrder: () =>
        Promise.resolve({
          outcome: "order",
          order: {
            supplierOrderRef: "ORDER1",
            recordLocator: null,
            offers: [],
            travelerIds: [],
            tickets: [],
            payBy: null,
            snapshot: {},
            warnings: [],
          },
          cancelled: false,
          call: { supplierRequestId: "sreq_1", durationMs: 1 },
        }),
    });
    const expected = [
      SUPPORT_READ_ACTIONS.view,
      SUPPORT_READ_ACTIONS.supplierRead,
      SUPPORT_READ_ACTIONS.supplierRequests,
      SUPPORT_READ_ACTIONS.queueSnapshots,
    ];
    for (const [index, read] of Object.values(reads(service, TOKEN)).entries()) {
      await read();
      expect(recorded).toHaveLength(index + 1);
      expect(recorded[index]).toMatchObject({
        action: expected[index],
        outcome: "succeeded",
        targetType: "booking",
        targetId: BOOKING_ID,
        bookingId: BOOKING_ID,
        reason: REASON,
        actor: { type: "platform_staff", accountId: ACCOUNT_ID },
      });
    }
  });
});

describe("readSupportSupplierOrder", () => {
  it("[OBE-197 AC3] reads the order through the engine with the booking's source and order, and writes the row failed for a failed read", async () => {
    const { service, engine, recorded } = setup({
      readOrder: () =>
        Promise.resolve({ outcome: "unavailable", error: new AppError("SUPPLIER_UNAVAILABLE"), call: null }),
    });

    const read = await service.supplierRead(BOOKING_ID, TOKEN);

    expect(read).toMatchObject({ outcome: "unavailable", errorCode: "SUPPLIER_UNAVAILABLE", order: null });
    expect(engine.readOrder).toHaveBeenCalledTimes(1);
    expect(engine.readOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        environment: "test",
        bookingId: BOOKING_ID,
        operation: SUPPORT_SUPPLIER_READ_OPERATION,
      }),
      { supplier: "amadeus" },
      expect.objectContaining({ supplierOrderRef: "ORDER1", ownerOfficeId: "MADVX2100" }),
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ action: SUPPORT_READ_ACTIONS.supplierRead, outcome: "failed" });
  });

  it("[OBE-197] reads an AppError the engine throws as unavailable, and a defect writes the failed row and is thrown", async () => {
    const thrown = setup({ readOrder: () => Promise.reject(new AppError("SUPPLIER_NOT_CONFIGURED")) });
    await expect(thrown.service.supplierRead(BOOKING_ID, TOKEN)).resolves.toMatchObject({
      outcome: "unavailable",
      errorCode: "SUPPLIER_NOT_CONFIGURED",
    });
    expect(thrown.recorded.map((row) => row.outcome)).toEqual(["failed"]);

    const defect = setup({ readOrder: () => Promise.reject(new TypeError("bug")) });
    await expect(defect.service.supplierRead(BOOKING_ID, TOKEN)).rejects.toThrow("bug");
    expect(defect.recorded.map((row) => row.outcome)).toEqual(["failed"]);
  });

  it("[OBE-197] makes no call for a booking without a supplier order: no_order, the row failed", async () => {
    const { service, engine, recorded } = setup({
      booking: bookingRow({ supplierOrderRef: null, amadeusOrderId: null }),
    });

    await expect(service.supplierRead(BOOKING_ID, TOKEN)).resolves.toMatchObject({ outcome: "no_order" });
    expect(engine.readOrder).not.toHaveBeenCalled();
    expect(recorded.map((row) => row.outcome)).toEqual(["failed"]);
  });
});

describe("listSupportQueueSnapshots", () => {
  it("[OBE-197] reads the Velexis offices of a velexis connection, its releasing ones included", async () => {
    const { service, snapshots } = setup();

    const list = await service.queueSnapshots(BOOKING_ID, TOKEN);

    expect(snapshots.list.mock.calls.map(([, query]) => query)).toEqual([
      expect.objectContaining({ officeId: "MADVX2100", latest: true, environment: "test" }),
      expect.objectContaining({ officeId: "MADVX2200", latest: true, environment: "test" }),
    ]);
    expect(list.data.map((snapshot) => snapshot.officeId).sort()).toEqual(["MADVX2100", "MADVX2200"]);
  });

  it("[OBE-197] never reads the OTA's own office, and reads none without an Amadeus connection", async () => {
    const own = setup({
      offices: () =>
        Promise.resolve({
          connection: { credentialSource: "tenant", officeIds: ["OWNOFF100"] },
          orderOfficeIds: ["OWNOFF100", "MADVX2200"],
        }),
    });
    await own.service.queueSnapshots(BOOKING_ID, TOKEN);
    expect(own.snapshots.list.mock.calls.map(([, query]) => query.officeId)).toEqual(["MADVX2200"]);

    const none = setup({ offices: () => Promise.reject(new AppError("SUPPLIER_NOT_CONFIGURED")) });
    await expect(none.service.queueSnapshots(BOOKING_ID, TOKEN)).resolves.toEqual({ data: [] });
    expect(none.snapshots.list).not.toHaveBeenCalled();
    expect(none.recorded).toHaveLength(1);
  });
  it("[OBE-197] looks up the OTA's bookings one snapshot at a time, so many full queues stay within the look-up's bound", async () => {
    const { service, snapshots } = setup();
    // 30 full snapshots in each of the two offices: 30,000 PNRs, three times what one look-up takes (10,000).
    const full = (_trx: unknown, query: { officeId: string }) =>
      Promise.resolve(
        Array.from({ length: 30 }, (_, queue) => ({
          id: `qsn_${query.officeId}${String(queue).padStart(10, "0")}`,
          environment: "test",
          officeId: query.officeId,
          queueId: queue,
          category: 0,
          maxRequested: 500,
          itemCount: 500,
          fetchedByStaffId: null,
          supplierRequestId: null,
          fetchedVia: "queues.poll",
          fetchedAt: NOW,
          sortKey: "2026-12-01T10:00:00.000000",
          warnings: null,
          response: {
            data: Array.from({ length: 500 }, (_, entry) => ({
              id: `${query.officeId.slice(-2)}${String(queue).padStart(2, "0")}${String(entry).padStart(3, "0")}-2026-12-01`,
            })),
          },
        })),
      );
    snapshots.list.mockImplementation(full as never);

    const list = await service.queueSnapshots(BOOKING_ID, TOKEN);

    expect(list.data).toHaveLength(60);
    expect(snapshots.bookingLinks).toHaveBeenCalledTimes(60);
    for (const [, , locators] of snapshots.bookingLinks.mock.calls as unknown as [
      unknown,
      unknown,
      string[],
    ][]) {
      expect(locators).toHaveLength(500);
    }
  });
});

describe("listSupportSupplierRequests", () => {
  it("[OBE-197] reads one page of the booking's rows by its id, the page size plus one", async () => {
    const { service, supplierLog } = setup();

    await expect(service.supplierRequests(BOOKING_ID, TOKEN, { limit: 5 })).resolves.toEqual({
      data: [],
      page: { nextCursor: null, limit: 5 },
    });
    expect(supplierLog.bookingPage).toHaveBeenCalledWith(expect.anything(), {
      environment: "test",
      bookingId: BOOKING_ID,
      after: undefined,
      limit: 6,
    });
    await expect(
      service.supplierRequests(BOOKING_ID, TOKEN, { cursor: "bm90LWEtY3Vyc29y" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});
