// Unit tests of where PricedOffersService reads a pricing answer (OBE-119; priced-offers.service.ts): every site asks
// the look-up of src/supply/readers for the priced-offer reader of the priced offer's own supplier, never a default
// (the stored answer by the row's supplier; a fresh answer by the supplier of the priced offer it re-prices, or of the
// offers it prices), and the writer still stores version 1 of the pricing snapshot, whatever version the priced offer
// it re-prices holds. The flows themselves, against PostgreSQL and the Amadeus stub, are in test/integration/shopping
// and test/integration/supply/pricing-snapshot.int.test.ts.
//
// The look-up is spied: every ask for a priced-offer reader is recorded, and the made-up supplier `other` is answered
// with the Amadeus readers, so a priced offer of a supplier that is not `amadeus` is read through, and a site that
// asked for `amadeus` instead of the priced offer's supplier shows in the record. The service's collaborators are
// doubles that answer what the flow needs; the insert of a new priced offer is refused, so a test stops there with
// what would have been written.
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../test/builders/bookings";
import type * as Readers from "../supply/readers";
import type { OfferRow } from "./offers.repository";
import { SNAPSHOT_KEY, type PricingSnapshotV1, type PricingSnapshotV2 } from "./priced-offers.mapper";
import type { PricedOfferRow } from "./priced-offers.repository";
import { PricedOffersService } from "./priced-offers.service";

/** The look-up's record: the supplier of every priced-offer reader asked for, in order. */
const lookUp = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  // `other`, a supplier without readers, is read with the Amadeus readers; every other supplier as the look-up reads it.
  const as = (supplier: string): string => (supplier === "other" ? actual.AMADEUS_SUPPLIER : supplier);
  return {
    ...actual,
    pricedOfferReaderOf: (supplier: string) => {
      lookUp.asked.push(supplier);
      return actual.pricedOfferReaderOf(as(supplier));
    },
    offerReaderOf: (supplier: string) => actual.offerReaderOf(as(supplier)),
    readStoredOffer: (row: { readonly supplier: string; readonly payload: unknown }) =>
      actual.readStoredOffer({ ...row, supplier: as(row.supplier) }),
    amadeusOfferReader: (supplier: string) => actual.amadeusOfferReader(as(supplier)),
  };
});

const OTHER = "other";
const NOW = new Date("2027-01-09T10:00:00Z");
const OFFER_ID = "off_01JA4CE5H8K1M4P7R0T3V6Y9B2";
const PRICED_ID = "prc_01JA4CE5H8K1M4P7R0T3V6Y9B2";
const SEARCH_ID = "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2";

/** The stub's Flight Offers Price answer: offer "2", with bags, other services and detailed fare rules. */
const ANSWER = amadeusFixtureBody("flight-offers-price");
const PAYLOAD = (ANSWER["data"] as { flightOffers: Array<Record<string, unknown>> })
  .flightOffers[0] as Record<string, unknown>;

/** The snapshot of the stored priced offer, as version 1 stores it; `include` is the pricing's. */
function snapshotV1(include: readonly string[]): PricingSnapshotV1 {
  return {
    version: 1,
    searchId: SEARCH_ID,
    customerId: null,
    channel: "storefront",
    include: include as PricingSnapshotV1["include"],
    fareRules: include.includes("detailed-fare-rules"),
    forceClass: false,
    minorUnits: 2,
    resultsTotal: "98.47",
    offers: [
      {
        offerId: OFFER_ID,
        amadeusOfferId: String(PAYLOAD["id"]),
        net: "98.47",
        markup: "0.00",
        selling: "98.47",
        markupRuleId: null,
        markupRuleName: null,
        markupLines: [],
      },
    ],
    feeLines: [],
    optionIds: {},
    loads: {},
  };
}

/** The same snapshot as version 2 stores it: the offer named by its supplier offer reference. */
function snapshotV2(include: readonly string[]): PricingSnapshotV2 {
  const v1 = snapshotV1(include);
  return {
    ...v1,
    version: 2,
    offers: v1.offers.map(({ amadeusOfferId, ...entry }) => ({ ...entry, supplierOfferRef: amadeusOfferId })),
  };
}

/** A stored priced offer of `supplier` holding the stub's answer and `snapshot`. */
function pricedRow(supplier: string, snapshot: PricingSnapshotV1 | PricingSnapshotV2): PricedOfferRow {
  return {
    id: PRICED_ID,
    environment: "test",
    supplier,
    offerId: OFFER_ID,
    offerIds: [OFFER_ID],
    forceClass: false,
    response: { ...ANSWER, [SNAPSHOT_KEY]: snapshot },
    priceChanged: false,
    currency: "EUR",
    netTotal: "98.47",
    markupAmount: "0.00",
    feeAmount: "0.00",
    sellingTotal: "98.47",
    markupRuleId: null,
    lastTicketingDate: null,
    expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    createdAt: NOW,
    searchId: SEARCH_ID,
    searchEnvironment: "test",
  };
}

/** The stored offer of the priced offer, of `supplier`. */
function offerRow(supplier: string): OfferRow {
  return {
    id: OFFER_ID,
    searchId: SEARCH_ID,
    supplier,
    source: "GDS",
    payload: PAYLOAD,
    currency: "EUR",
    netTotal: "98.47",
    markupAmount: "0.00",
    sellingTotal: "98.47",
    markupRuleId: null,
    markupRuleName: null,
    expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    createdAt: NOW,
    environment: "test",
    origin: "search",
    amadeusOfferId: String(PAYLOAD["id"]),
    position: 1,
    upsellId: null,
    baseOfferId: null,
    searchCustomerId: null,
    searchEnvironment: "test",
    searchChannel: "storefront",
    searchExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
    searchDictionaries: ANSWER["dictionaries"],
    upsellDictionaries: null,
    searchHighlights: null,
  };
}

class StopAtInsert extends Error {}

/** The service with doubles of its collaborators, reading `row` and its offer; the insert of a new one stops. */
function harness(row: PricedOfferRow, quoted: unknown = ANSWER) {
  lookUp.asked.length = 0;
  const insert = vi.fn((_trx: unknown, _source: unknown, _values: Record<string, unknown>) =>
    Promise.reject(new StopAtInsert("stop at the insert")),
  );
  const storeLoad = vi.fn(() => Promise.resolve(true));
  const quoteAirOffers = vi.fn(() => Promise.resolve({ body: quoted, call: { durationMs: 1 } }));
  const offer = offerRow(row.supplier);
  let sequence = 0;
  const service = new PricedOffersService(
    { run: (work: (trx: unknown) => unknown) => Promise.resolve(work({})) } as never,
    {
      require: () => ({
        tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
        environment: "test",
        actor: { type: "staff", id: "stf_01JA4CE5H8K1M4P7R0T3V6Y9B2" },
        requestId: "req-1",
      }),
      requestId: () => "req-1",
    } as never,
    {
      scope: () => "console",
      readable: () => Promise.resolve([offer]),
      minorUnits: () => Promise.resolve(2),
    } as never,
    {
      offersByIds: () => Promise.resolve([offer]),
      searchOfferIds: () => Promise.resolve(new Map<string, string>()),
    } as never,
    {
      byId: (_trx: unknown, id: string) => Promise.resolve(id === row.id ? row : undefined),
      settings: () => Promise.resolve({ offerTtlMinutes: 30, features: {} }),
      insert,
      storeLoad,
    } as never,
    {
      names: () =>
        Promise.resolve({
          names: { location: () => undefined, carrierName: () => null, aircraftName: () => null },
          dictionaries: { locations: {}, carriers: {}, aircraft: {}, currencies: {} },
        }),
    } as never,
    { loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }) } as never,
    { quoteAirOffers } as never,
    { now: () => NOW } as never,
    { newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}` } as never,
    { setContext: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
  );
  return { service, insert, storeLoad, quoteAirOffers };
}

/** The pricing snapshot of the values the refused insert would have written. */
function writtenSnapshot(insert: ReturnType<typeof harness>["insert"]): unknown {
  const [, source, values] = insert.mock.calls[0] ?? [];
  expect(source).toEqual({ supplier: "amadeus", supplyId: null });
  return (JSON.parse(String(values?.["response"])) as Record<string, unknown>)[SNAPSHOT_KEY];
}

describe("the reads of a stored priced offer", () => {
  it("reads it with the priced-offer reader of its supplier, in either snapshot version [OBE-119 AC1]", async () => {
    for (const snapshot of [snapshotV1([]), snapshotV2([])]) {
      const { service } = harness(pricedRow(OTHER, snapshot));

      const answer = await service.get(PRICED_ID);

      expect(answer.offerIds).toEqual([OFFER_ID]);
      expect(answer.price.total.amount).toBe("98.47");
      expect(lookUp.asked, `version ${snapshot.version}`).toEqual([OTHER]);
    }
  });

  it("refuses a priced offer whose supplier has no priced-offer reader [OBE-119 AC1]", async () => {
    const { service } = harness(pricedRow("fake", snapshotV1([])));

    await expect(service.get(PRICED_ID)).rejects.toThrow('no priced-offer reader reads the supplier "fake"');
  });

  it("reads the warnings of the catalogue embedded at pricing by the priced offer's supplier [OBE-119 AC1]", async () => {
    const { service, quoteAirOffers } = harness(pricedRow(OTHER, snapshotV2(["bags", "other-services"])));

    const catalogue = await service.ancillaries(PRICED_ID);

    expect(catalogue.pricedOfferId).toBe(PRICED_ID);
    expect(quoteAirOffers).not.toHaveBeenCalled();
    // The stored answer once for its offers, once for the catalogue's warnings.
    expect(lookUp.asked).toEqual([OTHER, OTHER]);
  });

  it("reads a later ancillary load's answer by the priced offer's supplier [OBE-119 AC1]", async () => {
    const { service, quoteAirOffers, storeLoad } = harness(pricedRow(OTHER, snapshotV2([])));

    const catalogue = await service.ancillaries(PRICED_ID);

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(storeLoad).toHaveBeenCalledOnce();
    expect(catalogue.checkedBags.length).toBeGreaterThan(0);
    expect(lookUp.asked).toEqual([OTHER, OTHER]);
  });

  it("reads a later fare-rules load's answer by the priced offer's supplier, keyed by the offer's reference [OBE-119 AC1]", async () => {
    const fareRules = { rules: [{ category: "REFUND", notApplicable: true }] };
    const quoted = {
      ...ANSWER,
      data: { ...(ANSWER["data"] as object), flightOffers: [{ ...PAYLOAD, fareRules }] },
    };
    const { service, quoteAirOffers, storeLoad } = harness(pricedRow(OTHER, snapshotV2([])), quoted);

    const rules = await service.fareRules(PRICED_ID);

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(rules.pricedOfferId).toBe(PRICED_ID);
    expect(lookUp.asked).toEqual([OTHER, OTHER]);
    const [, , kind, load] = (storeLoad.mock.calls[0] ?? []) as unknown as [unknown, unknown, string, string];
    expect(kind).toBe("fareRules");
    expect((JSON.parse(load) as { fareRules: object }).fareRules).toEqual({
      [String(PAYLOAD["id"])]: fareRules,
    });
    // The stored load is read back by the part's reference: its rules are the priced offer's offer's.
    expect(rules.summary.refundable).toBe(false);
    expect(rules.raw.fareRules).toEqual([{ offerId: OFFER_ID, fareRules }]);
  });
});

describe("the writes of a new priced offer", () => {
  it("reads flights.price's answer by the supplier of the offers it prices, and writes version 1 [OBE-119 AC1, AC2]", async () => {
    const { service, insert } = harness(pricedRow(OTHER, snapshotV1([])));

    await expect(service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(StopAtInsert);

    expect(lookUp.asked).toEqual([OTHER]);
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 1,
      offers: [{ offerId: OFFER_ID, amadeusOfferId: String(PAYLOAD["id"]) }],
    });
    expect((writtenSnapshot(insert) as { offers: object[] }).offers[0]).not.toHaveProperty(
      "supplierOfferRef",
    );
  });

  it("reads a re-price's answer and warnings by the priced offer's supplier, and writes version 1 [OBE-119 AC1, AC2]", async () => {
    const { service, insert } = harness(pricedRow(OTHER, snapshotV2([])));

    await expect(
      service.repriceForCheckout({ pricedOfferId: PRICED_ID, bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2" }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    // The stored priced offer, the answer's warnings, then the answer the new priced offer is stored from.
    expect(lookUp.asked).toEqual([OTHER, OTHER, OTHER]);
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 1,
      offers: [{ offerId: OFFER_ID, amadeusOfferId: String(PAYLOAD["id"]) }],
    });
  });

  it("reads checkout.setAncillaries' answer by the base's supplier, and writes the child in version 1 [OBE-119 AC1, AC2]", async () => {
    const base = pricedRow(OTHER, snapshotV2([]));
    const { service, insert } = harness(base);

    await expect(
      service.storeServicesPricing({} as never, {
        base,
        request: {
          data: {
            type: "flight-offers-pricing",
            flightOffers: [PAYLOAD],
            additionalInformation: { fareRules: false },
          },
        },
        include: ["bags", "other-services"],
        reply: { body: ANSWER, call: { durationMs: 1 } } as never,
        extras: [],
      }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    // The base's stored answer, then the answer the child is stored from.
    expect(lookUp.asked).toEqual([OTHER, OTHER]);
    // The base's version 2 entries are written back in version 1.
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 1,
      offers: [{ offerId: OFFER_ID, amadeusOfferId: String(PAYLOAD["id"]) }],
      extras: { extras: [], feeLines: [] },
    });
  });
});
