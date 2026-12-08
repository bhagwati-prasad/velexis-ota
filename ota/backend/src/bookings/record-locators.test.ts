// Unit tests of the record locators an OTA may see of a booking (OBE-154, record-locators.ts): the kind rule, the
// records and main locator by source, the list answers' main locator and the sources read before a transaction.
// OBE-217: a Velexis source's records name their offer by its position in the order (`offerIdOf`, order-recorder.ts
// `orderOfferIdsOf`), or `null` for an offer outside the order; an own source's as stored.
import { describe, expect, it, vi } from "vitest";
import type { PlatformSupplyIdSource, PlatformSupplySource } from "../tenancy/platform-read.types";
import type { TenantTransaction, TenantTx } from "../tenancy/tenant-tx";
import {
  mainLocatorIn,
  mainLocatorOf,
  recordKindOf,
  summaryLocatorOf,
  velexisSourceById,
  velexisSourceOf,
  velexisSourcesOf,
  visibleRecordsOf,
  type StoredRecord,
} from "./record-locators";
import { orderOfferIdsOf } from "./order-recorder";

const TENANT_ID = "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2";
const VELEXIS_ID = "sup_0123456789ABCDEF";
const OWN_ID = "sup_FEDCBA9876543210";
// A neutral supplier value: the helper compares the row's supplier with its source's, never with a name.
const SUPPLIER = "supplier-a";

/** The registry reads: a Velexis source and the tenant's own source of the same supplier, by supply id. */
function reads() {
  const sources: Record<string, PlatformSupplySource> = {
    src_velexis: {
      id: "src_velexis",
      supplier: SUPPLIER,
      environment: "test",
      credentialSource: "velexis",
      tenantId: null,
    } as unknown as PlatformSupplySource,
    src_own: {
      id: "src_own",
      supplier: SUPPLIER,
      environment: "test",
      credentialSource: "tenant",
      tenantId: TENANT_ID,
    } as unknown as PlatformSupplySource,
  };
  const ids: Record<string, string> = { [VELEXIS_ID]: "src_velexis", [OWN_ID]: "src_own" };
  return {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        ids[supplyId] === undefined
          ? null
          : ({ supplyId, supplySourceId: ids[supplyId] } as unknown as PlatformSupplyIdSource),
      ),
    ),
    supplySource: vi.fn((sourceId: string) => Promise.resolve(sources[sourceId] ?? null)),
  };
}

/** A tenant transaction runner whose reads answer the given rows (and count its transactions). */
function txAnswering(rows: readonly Record<string, unknown>[]) {
  const query = {
    select: () => query,
    where: () => query,
    orderBy: () => query,
    execute: () => Promise.resolve(rows),
    executeTakeFirst: () => Promise.resolve(rows[0]),
  };
  const trx = { selectFrom: vi.fn(() => query) };
  const run = vi.fn(<T>(work: (t: TenantTransaction) => Promise<T>) =>
    work(trx as unknown as TenantTransaction),
  );
  return { run, trx, tx: { run } as unknown as Pick<TenantTx, "run"> };
}

// The booking's main record (the supplier's, copied into bookings.record_locator) and an airline's own reference.
const BOOKING = { recordLocator: "QX8P4R", originSystemCode: "1A" };
const record = (reference: string, originSystemCode: string, isPrimary: boolean): StoredRecord => ({
  reference,
  originSystemCode,
  creationDate: null,
  flightOfferId: "1",
  isPrimary,
});
const SUPPLIER_RECORD = record("QX8P4R", "1A", true);
const AIRLINE_RECORD = record("AFX7Y2", "AF", false);
const SECOND_AIRLINE_RECORD = record("KLM9Z1", "KL", false);

describe("recordKindOf [OBE-154]", () => {
  it("is supplier for the record the booking copied: the primary one", () => {
    expect(recordKindOf(BOOKING, SUPPLIER_RECORD)).toBe("supplier");
    // Primary decides alone, whatever its reference and system.
    expect(recordKindOf(BOOKING, record("OTHER1", "ZZ", true))).toBe("supplier");
  });

  it("is supplier for a record with the booking's main reference and system, primary or not", () => {
    expect(recordKindOf(BOOKING, record("QX8P4R", "1A", false))).toBe("supplier");
  });

  it("is airline for every other record, the system code compared with the booking's only", () => {
    expect(recordKindOf(BOOKING, AIRLINE_RECORD)).toBe("airline");
    // The same reference under another system, or another reference under the same system, is not the copied one.
    expect(recordKindOf(BOOKING, record("QX8P4R", "AF", false))).toBe("airline");
    expect(recordKindOf(BOOKING, record("ZZ1234", "1A", false))).toBe("airline");
  });

  it("lets is_primary decide alone when the booking's system or main locator is not known", () => {
    expect(recordKindOf({ recordLocator: "QX8P4R" }, record("QX8P4R", "1A", false))).toBe("airline");
    expect(
      recordKindOf({ recordLocator: "QX8P4R", originSystemCode: null }, record("QX8P4R", "1A", false)),
    ).toBe("airline");
    expect(recordKindOf({ recordLocator: null, originSystemCode: "1A" }, record("QX8P4R", "1A", false))).toBe(
      "airline",
    );
    expect(recordKindOf({ recordLocator: null }, SUPPLIER_RECORD)).toBe("supplier");
  });
});

describe("visibleRecordsOf and mainLocatorOf [OBE-154]", () => {
  const records = [SUPPLIER_RECORD, AIRLINE_RECORD, SECOND_AIRLINE_RECORD];

  it("the OTA's own source: every record with its kind, and the booking's own main locator", () => {
    const visible = visibleRecordsOf(BOOKING, records, false);
    expect(visible.recordLocator).toBe("QX8P4R");
    expect(
      visible.recordLocators.map(({ reference, kind, primary }) => ({ reference, kind, primary })),
    ).toEqual([
      { reference: "QX8P4R", kind: "supplier", primary: true },
      { reference: "AFX7Y2", kind: "airline", primary: false },
      { reference: "KLM9Z1", kind: "airline", primary: false },
    ]);
    expect(mainLocatorOf(BOOKING, records, false)).toBe("QX8P4R");
  });

  it("a Velexis source: the airline records only, the first of them the main locator and primary", () => {
    const visible = visibleRecordsOf(BOOKING, records, true);
    expect(visible.recordLocator).toBe("AFX7Y2");
    expect(visible.recordLocators).toEqual([
      {
        reference: "AFX7Y2",
        originSystemCode: "AF",
        flightOfferId: "1",
        creationDate: null,
        primary: true,
        kind: "airline",
      },
      {
        reference: "KLM9Z1",
        originSystemCode: "KL",
        flightOfferId: "1",
        creationDate: null,
        primary: false,
        kind: "airline",
      },
    ]);
    expect(mainLocatorOf(BOOKING, records, true)).toBe("AFX7Y2");
  });

  it("a Velexis source without an airline record: no main locator and no record, never the supplier's", () => {
    expect(visibleRecordsOf(BOOKING, [SUPPLIER_RECORD], true)).toEqual({
      recordLocator: null,
      recordLocators: [],
    });
    expect(mainLocatorOf(BOOKING, [SUPPLIER_RECORD], true)).toBeNull();
    expect(mainLocatorOf(BOOKING, [], true)).toBeNull();
    // A record that repeats the booking's main record is the supplier's too.
    expect(mainLocatorOf(BOOKING, [record("QX8P4R", "1A", false)], true)).toBeNull();
  });
});

describe("the offer ids of the records (OBE-217)", () => {
  // The supplier's own offer references, as the record step stores them; the order's one segment names the first.
  const OFFER_REF = "stub-offer-7f3a9c";
  const withOffer = (stored: StoredRecord, flightOfferId: string | null): StoredRecord => ({
    ...stored,
    flightOfferId,
  });
  const records = [
    withOffer(SUPPLIER_RECORD, OFFER_REF),
    withOffer(AIRLINE_RECORD, OFFER_REF),
    withOffer(SECOND_AIRLINE_RECORD, "stub-offer-elsewhere"),
    withOffer(record("IBN0NE", "IB", false), null),
  ];
  const segments = [{ amadeusFlightOfferId: OFFER_REF }];

  it("[OBE-217 AC1] a Velexis source: the offer's position in the order, null for an offer outside it or none", () => {
    const visible = visibleRecordsOf(BOOKING, records, true, orderOfferIdsOf(segments, true).of);
    expect(visible.recordLocators.map(({ reference, flightOfferId }) => [reference, flightOfferId])).toEqual([
      ["AFX7Y2", "1"],
      ["KLM9Z1", null],
      ["IBN0NE", null],
    ]);
    expect(JSON.stringify(visible)).not.toContain("stub-offer");
  });

  it("[OBE-217 AC1] the OTA's own source: the stored offer ids, with or without the order's numbering", () => {
    for (const visible of [
      visibleRecordsOf(BOOKING, records, false, orderOfferIdsOf(segments, false).of),
      visibleRecordsOf(BOOKING, records, false),
    ]) {
      expect(
        visible.recordLocators.map(({ reference, flightOfferId }) => [reference, flightOfferId]),
      ).toEqual([
        ["QX8P4R", OFFER_REF],
        ["AFX7Y2", OFFER_REF],
        ["KLM9Z1", "stub-offer-elsewhere"],
        ["IBN0NE", null],
      ]);
    }
  });
});

describe("summaryLocatorOf [OBE-154]", () => {
  const row = { recordLocator: "QX8P4R" };
  const locators = { booking: BOOKING, records: [SUPPLIER_RECORD, AIRLINE_RECORD] };

  it("answers the row's own main locator for the OTA's own source, with or without its records", () => {
    expect(summaryLocatorOf(row, false, locators)).toBe("QX8P4R");
    expect(summaryLocatorOf(row, false, undefined)).toBe("QX8P4R");
  });

  it("answers the first airline record for a Velexis source, or null without one or without its records", () => {
    expect(summaryLocatorOf(row, true, locators)).toBe("AFX7Y2");
    expect(summaryLocatorOf(row, true, { booking: BOOKING, records: [SUPPLIER_RECORD] })).toBeNull();
    expect(summaryLocatorOf(row, true, undefined)).toBeNull();
  });
});

describe("mainLocatorIn [OBE-154]", () => {
  it("reads nothing for the OTA's own source", async () => {
    const tx = txAnswering([]);
    await expect(mainLocatorIn(tx.trx as never, { id: "bkg_1", ...BOOKING }, false)).resolves.toBe("QX8P4R");
    expect(tx.trx.selectFrom).not.toHaveBeenCalled();
  });

  it("reads the records of a Velexis source and answers the first airline record", async () => {
    const tx = txAnswering([
      { bookingId: "bkg_1", ...SUPPLIER_RECORD },
      { bookingId: "bkg_1", ...AIRLINE_RECORD },
    ]);
    await expect(mainLocatorIn(tx.trx as never, { id: "bkg_1", ...BOOKING }, true)).resolves.toBe("AFX7Y2");
    expect(tx.trx.selectFrom).toHaveBeenCalledWith("booking_associated_records");
  });
});

describe("the booking's source [OBE-154]", () => {
  it("velexisSourceOf asks OBE-148's helper with the row's supplier", async () => {
    const row = { supplier: SUPPLIER, environment: "test" };
    await expect(velexisSourceOf(reads(), TENANT_ID, { ...row, supplyId: VELEXIS_ID })).resolves.toBe(true);
    await expect(velexisSourceOf(reads(), TENANT_ID, { ...row, supplyId: OWN_ID })).resolves.toBe(false);
    await expect(velexisSourceOf(reads(), TENANT_ID, { ...row, supplyId: null })).resolves.toBe(false);
  });

  it("velexisSourceById reads the row in a transaction of its own; a booking not found is no Velexis source", async () => {
    const found = txAnswering([{ supplier: SUPPLIER, supplyId: VELEXIS_ID, environment: "test" }]);
    await expect(velexisSourceById(found.tx, reads(), TENANT_ID, "bkg_1")).resolves.toBe(true);
    expect(found.run).toHaveBeenCalledTimes(1);
    expect(found.trx.selectFrom).toHaveBeenCalledWith("bookings");
    await expect(velexisSourceById(txAnswering([]).tx, reads(), TENANT_ID, "bkg_1")).resolves.toBe(false);
  });

  it("velexisSourcesOf tells each asked booking's source in one transaction, and fails closed for the others", async () => {
    const tx = txAnswering([
      { id: "bkg_velexis", supplier: SUPPLIER, supplyId: VELEXIS_ID, environment: "test" },
      { id: "bkg_own", supplier: SUPPLIER, supplyId: OWN_ID, environment: "test" },
    ]);
    const sources = await velexisSourcesOf(tx.tx, reads(), TENANT_ID, [
      "bkg_velexis",
      "bkg_own",
      "bkg_missing",
      null,
      "bkg_velexis",
    ]);
    expect(tx.run).toHaveBeenCalledTimes(1);
    expect(sources.isVelexis("bkg_velexis")).toBe(true);
    expect(sources.isVelexis("bkg_own")).toBe(false);
    // Asked but not found: no Velexis source (the caller's own read answers its absence).
    expect(sources.isVelexis("bkg_missing")).toBe(false);
    // Never asked: treated as a Velexis source, so its main locator is never the supplier's.
    expect(sources.isVelexis("bkg_other")).toBe(true);
    expect(sources.isVelexis(null)).toBe(false);
  });

  it("velexisSourcesOf opens no transaction without a booking", async () => {
    const tx = txAnswering([]);
    const sources = await velexisSourcesOf(tx.tx, reads(), TENANT_ID, [null]);
    expect(tx.run).not.toHaveBeenCalled();
    expect(sources.isVelexis(null)).toBe(false);
  });
});
