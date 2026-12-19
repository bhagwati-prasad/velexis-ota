// Unit tests of where PricedOffersService reads a pricing answer (OBE-119; priced-offers.service.ts): every site asks
// the look-up of src/supply/readers for the priced-offer reader of the priced offer's own supplier, never a default
// (the stored answer by the row's supplier; a fresh answer by the supplier of the priced offer it re-prices, or of the
// offers it prices), and the writer still stores version 1 of the pricing snapshot, whatever version the priced offer
// it re-prices holds. The flows themselves, against PostgreSQL and the Amadeus stub, are in test/integration/shopping
// and test/integration/supply/pricing-snapshot.int.test.ts. 2026-12-17 (OBE-162 step 1; the owner's "Yes, all of them"
// of 2026-12-17 puts this file in its Files for updated expectations): the writer stores version 2, each offer named by
// its supplier offer reference, whatever version the priced offer it re-prices holds, so the three cases of the writes
// expect version 2; both fixtures of a stored snapshot (one per version) stay, as the reader still reads both.
//
// The look-up is spied: every ask for a priced-offer reader is recorded, and the made-up supplier `other` is answered
// with the Amadeus readers, so a priced offer of a supplier that is not `amadeus` is read through, and a site that
// asked for `amadeus` instead of the priced offer's supplier shows in the record. The service's collaborators are
// doubles that answer what the flow needs; the insert of a new priced offer is refused, so a test stops there with
// what would have been written.
//
// 2026-11-29 (OBE-120): the three calls of Flight Offers Price go through the ingestion engine, a real `SupplyEngine`
// here with no hook bound, over a directory double that records the supplier of every adapter it is asked for (the
// source the engine routes the call to) and answers the Amadeus adapter on a client double. A fresh answer
// (flights.price, the re-price, a later load) is then read by the adapter of the source the engine routes to, not
// through the look-up: where a test recorded that read in the look-up, it now records the routing to the same supplier
// (an expected answer that changes by design, the lead's ruling T), and the reads of the stored answer stay as they
// were. Offers of two fake sources (test/supply/fake-adapter.ts, read through the look-up with their own readers) are
// refused before any adapter call (OBE-120 step 6).
//
// 2026-12-01 (OBE-147): a new priced offer names the source of the offers it prices, their supplier and supply id,
// where it named `amadeus` without a supply id: the stored offers here are of `other` with the supply id `SUPPLY_ID`,
// so the source the three writes expect is that one (an expected answer that changes by design, the lead's ruling T),
// and the cases of offers without a supply id and of two supply ids prove that nothing is guessed.
//
// 2026-12-01 (OBE-130, its step 4): the catalogue asks the capability of the priced offer's source first
// (`SupplyEngine.capabilitiesOf`), which routes by the row, so the two catalogue reads below expect one more routing:
// `[OTHER]` where an embedded catalogue routed nothing, `[OTHER, OTHER]` where a later load routed once (expected answers
// that change by design, the lead's ruling T). Neither makes another adapter call.
//
// 2026-12-18 (OBE-165 step 5; the owner's yes of 2026-12-18 puts this file in its Files, gap A): `store` asks the
// capability of the priced offer's source (`SupplyEngine.capabilitiesOf`, routed by the row) before its insert, so that
// the repository can refuse a priced offer of a source paid from a supplier balance without its expected debit; so
// flights.price and the re-price below expect one more routing, `[OTHER, OTHER]` where the pricing alone routed (expected
// answers that change by design), and the insert gets a fourth argument. No adapter call is added. The cases of the
// expected debit (the columns written, the payment passed, an answer that cannot be stored) are at the end.
//
// 2026-12-19 (OBE-192 steps 2 to 4): the harness may bind hook handlers (`world.bindings`; none by default, so every
// case above runs as before) and answer the pins of a stored priced offer (`world.pins`). The cases of Velexis's price
// rules, with the real handler on doubles of its reader and cache, are at the end: what flights.price, the re-price and
// the child of checkout.setAncillaries write (the cost price, the adjustment and the pins, nothing without a rule) and
// what the reads of an adjusted priced offer answer (the stored amounts folded, no rule read).
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../test/builders/bookings";
import { FAKE_BALANCE_TICKETING, FakeAdapter, fakeOffer } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import { NO_HOOK_BINDINGS, SupplyEngine, UnknownSourceError, type HookBinding } from "../supply/engine";
import { PriceRules } from "../supply/rules/price-rules";
import type { SupplyRule } from "../supply/rules/supply-rules.types";
import type { StoredOfferReader } from "../supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import type * as Readers from "../supply/readers";
import { sourceOfRows, type OfferRow } from "./offers.repository";
import { SNAPSHOT_KEY, type PricingSnapshotV1, type PricingSnapshotV2 } from "./priced-offers.mapper";
import type { PricedOfferRow } from "./priced-offers.repository";
import { PricedOffersService } from "./priced-offers.service";
import { amadeusToolsRefusal, type AmadeusTools } from "../console/amadeus-tools.guard";

/**
 * The look-up's record: the supplier of every priced-offer reader asked for, in order; and the offer readers of the
 * fake sources a test registers (OBE-120), which the look-up answers for their suppliers.
 */
const lookUp = vi.hoisted(() => ({
  asked: [] as string[],
  fakeOffers: new Map<string, StoredOfferReader>(),
}));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  // `other`, a supplier without readers, is read with the Amadeus readers; every other supplier as the look-up reads it.
  const as = (supplier: string): string => (supplier === "other" ? actual.AMADEUS_SUPPLIER : supplier);
  const offerReaderOf = (supplier: string) =>
    lookUp.fakeOffers.get(supplier) ?? actual.offerReaderOf(as(supplier));
  return {
    ...actual,
    pricedOfferReaderOf: (supplier: string) => {
      lookUp.asked.push(supplier);
      return actual.pricedOfferReaderOf(as(supplier));
    },
    offerReaderOf,
    readStoredOffer: (row: { readonly supplier: string; readonly payload: unknown }) =>
      offerReaderOf(row.supplier).readOffer(row.payload),
    amadeusOfferReader: (supplier: string) => actual.amadeusOfferReader(as(supplier)),
  };
});

const OTHER = "other";
const NOW = new Date("2027-01-09T10:00:00Z");
const OFFER_ID = "off_01JA4CE5H8K1M4P7R0T3V6Y9B2";
const PRICED_ID = "prc_01JA4CE5H8K1M4P7R0T3V6Y9B2";
const SEARCH_ID = "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2";
/** The supply id the search stored with the offers (made up; OBE-147). */
const SUPPLY_ID = "sup_7K2M4P6R8T0V2X4Z";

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

/** The stored offer of the priced offer, of `supplier`, with the supply id the search stored (OBE-147). */
function offerRow(supplier: string, supplyId: string | null = SUPPLY_ID): OfferRow {
  return {
    id: OFFER_ID,
    searchId: SEARCH_ID,
    supplier,
    supplyId,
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

/**
 * The service with doubles of its collaborators, reading `row` and its offer (or `world.offers`); the insert of a new
 * one stops. The engine is a real one over a directory double that records every supplier it is asked an adapter for
 * (`routed`) and answers the Amadeus adapter on a client double whose Flight Offers Price answers `quoted`; with
 * `world.adapters`, the adapter of those that serves the supplier, and no adapter (`UnknownSupplierError`) for any
 * other.
 */
function harness(
  row: PricedOfferRow,
  quoted: unknown = ANSWER,
  world: {
    readonly offers?: readonly OfferRow[];
    readonly adapters?: readonly RegisteredAdapter[];
    /** The request's scope (console by default). */
    readonly scope?: "console" | "customer";
    /** Whether the Amadeus tools are open for the tenant (OBE-149; open by default). */
    readonly toolsOpen?: boolean;
    /** The tenant's markup rules (none by default). */
    readonly markupRules?: readonly unknown[];
    /** The engine's bound hook handlers (OBE-192; none by default). */
    readonly bindings?: readonly HookBinding[];
    /** The pins the repository answers for a stored priced offer (OBE-192; none by default). */
    readonly pins?: unknown;
  } = {},
) {
  lookUp.asked.length = 0;
  const insert = vi.fn(
    (_trx: unknown, _source: unknown, _values: Record<string, unknown>, _payment: unknown) =>
      Promise.reject(new StopAtInsert("stop at the insert")),
  );
  const storeLoad = vi.fn(() => Promise.resolve(true));
  const quoteAirOffers = vi.fn(() =>
    Promise.resolve({ body: quoted, call: { supplierRequestId: null, durationMs: 1 } }),
  );
  const amadeus = new AmadeusAdapter({ quoteAirOffers } as never);
  const routed: string[] = [];
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("Price reads no sources")),
      adapter: (supplier: string) => {
        routed.push(supplier);
        if (world.adapters === undefined) {
          return amadeus;
        }
        const adapter = world.adapters.find((registered) => registered.supplier === supplier);
        if (adapter === undefined) {
          throw new UnknownSupplierError(supplier);
        }
        return adapter;
      },
    },
    world.bindings ?? NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn() } as never,
  );
  const offers = world.offers ?? [offerRow(row.supplier)];
  // The Amadeus tools' gate (OBE-149): `assertOpen` throws its refusal while they are closed.
  const assertOpen = vi.fn((_target: { tenantId: string; environment: string }) =>
    world.toolsOpen === false ? Promise.reject(amadeusToolsRefusal()) : Promise.resolve(),
  );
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
      scope: () => world.scope ?? "console",
      readable: () => Promise.resolve([...offers]),
      minorUnits: () => Promise.resolve(2),
    } as never,
    {
      offersByIds: () => Promise.resolve([...offers]),
      searchOfferIds: () => Promise.resolve(new Map<string, string>()),
    } as never,
    {
      byId: (_trx: unknown, id: string) => Promise.resolve(id === row.id ? row : undefined),
      settings: () => Promise.resolve({ offerTtlMinutes: 30, features: {} }),
      insert,
      storeLoad,
      priceRuleVersions: vi.fn(() => Promise.resolve(world.pins ?? null)),
    } as never,
    {
      names: () =>
        Promise.resolve({
          names: { location: () => undefined, carrierName: () => null, aircraftName: () => null },
          dictionaries: { locations: {}, carriers: {}, aircraft: {}, currencies: {} },
        }),
      // OBE-150: every row's source is the OTA's own here, so the answers are built as before.
      finish: (draft: { finish: (supply: unknown) => unknown }) =>
        Promise.resolve(draft.finish({ isVelexis: () => false })),
      // OBE-185: flights.getAncillaries asks the source of every catalogue it answers; the OTA's own here, so today's
      // lists keep their options.
      supplyOf: () => Promise.resolve({ isVelexis: () => false }),
    } as never,
    {
      loadActiveRules: () =>
        Promise.resolve({ markupRules: world.markupRules ?? [], feeRules: [], invalidRules: [] }),
    } as never,
    engine,
    { now: () => NOW } as never,
    { newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}` } as never,
    { setContext: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
    { assertOpen } as unknown as AmadeusTools,
  );
  return { service, insert, storeLoad, quoteAirOffers, routed, assertOpen };
}

/**
 * The pricing snapshot of the values the refused insert would have written, whose source is the offers' own: their
 * supplier and supply id (OBE-147).
 */
function writtenSnapshot(insert: ReturnType<typeof harness>["insert"]): unknown {
  const [, source, values] = insert.mock.calls[0] ?? [];
  expect(source).toEqual({ supplier: OTHER, supplyId: SUPPLY_ID });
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
    const { service, quoteAirOffers, routed } = harness(
      pricedRow(OTHER, snapshotV2(["bags", "other-services"])),
    );

    const catalogue = await service.ancillaries(PRICED_ID);

    expect(catalogue.pricedOfferId).toBe(PRICED_ID);
    expect(quoteAirOffers).not.toHaveBeenCalled();
    // Ruling T (OBE-130, its step 4): the catalogue asks the capability of the priced offer's source first, which routes
    // by its row once; before OBE-130 an embedded catalogue asked the engine nothing (`[]`). No adapter call still.
    expect(routed).toEqual([OTHER]);
    // The stored answer once for its offers, once for the catalogue's warnings.
    expect(lookUp.asked).toEqual([OTHER, OTHER]);
  });

  it("reads a later ancillary load's answer by the priced offer's supplier [OBE-119 AC1, OBE-120 AC1]", async () => {
    const { service, quoteAirOffers, storeLoad, routed } = harness(pricedRow(OTHER, snapshotV2([])));

    const catalogue = await service.ancillaries(PRICED_ID);

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(storeLoad).toHaveBeenCalledOnce();
    expect(catalogue.checkedBags.length).toBeGreaterThan(0);
    // The stored answer through the look-up; the load's answer by the adapter of the priced offer's source (OBE-120).
    expect(lookUp.asked).toEqual([OTHER]);
    // Ruling T (OBE-130, its step 4): the capability first, then the engine's extras catalogue, each routed by the row;
    // before OBE-130 the load alone routed (`[OTHER]`).
    expect(routed).toEqual([OTHER, OTHER]);
  });

  it("reads a later fare-rules load's answer by the priced offer's supplier, keyed by the offer's reference [OBE-119 AC1, OBE-120 AC1]", async () => {
    const fareRules = { rules: [{ category: "REFUND", notApplicable: true }] };
    const quoted = {
      ...ANSWER,
      data: { ...(ANSWER["data"] as object), flightOffers: [{ ...PAYLOAD, fareRules }] },
    };
    const { service, quoteAirOffers, storeLoad, routed } = harness(pricedRow(OTHER, snapshotV2([])), quoted);

    const rules = await service.fareRules(PRICED_ID);

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(rules.pricedOfferId).toBe(PRICED_ID);
    // The stored answer through the look-up; the load's answer by the adapter of the priced offer's source (OBE-120).
    expect(lookUp.asked).toEqual([OTHER]);
    expect(routed).toEqual([OTHER]);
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
  it("reads flights.price's answer by the supplier of the offers it prices, and writes version 2 [OBE-119 AC1, AC2, OBE-120 AC1, OBE-162 AC2]", async () => {
    const { service, insert, quoteAirOffers, routed } = harness(pricedRow(OTHER, snapshotV1([])));

    await expect(service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(StopAtInsert);

    // The answer is read by the adapter of the offers' source, the engine's routing (OBE-120), not through the look-up.
    // OBE-165 (an expected answer that changes by design): then the capability of that source, routed by the row once
    // more, for the repository's refusal of a priced offer of a source paid from a balance without its debit.
    expect(routed).toEqual([OTHER, OTHER]);
    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(lookUp.asked).toEqual([]);
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 2,
      offers: [{ offerId: OFFER_ID, supplierOfferRef: String(PAYLOAD["id"]) }],
    });
    expect((writtenSnapshot(insert) as { offers: object[] }).offers[0]).not.toHaveProperty("amadeusOfferId");
    // OBE-162: the Amadeus adapter names no validity of its reference, so the row has none (never consumed).
    expect(insert.mock.calls[0]?.[2]).toMatchObject({ supplier_valid_until: null });
  });

  it("reads a re-price's answer and warnings by the priced offer's supplier, and writes version 2 [OBE-119 AC1, AC2, OBE-120 AC1, OBE-162 AC2]", async () => {
    const { service, insert, quoteAirOffers, routed } = harness(pricedRow(OTHER, snapshotV2([])));

    await expect(
      service.repriceForCheckout({ pricedOfferId: PRICED_ID, bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2" }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    // The stored priced offer through the look-up; the answer, its warnings and what the new priced offer is stored
    // from by the adapter of the priced offer's source, the engine's routing (OBE-120).
    expect(lookUp.asked).toEqual([OTHER]);
    // OBE-165 (an expected answer that changes by design): the capability of the source once more, before the insert.
    expect(routed).toEqual([OTHER, OTHER]);
    // The call log row of the re-price names the booking, as before the engine.
    expect(quoteAirOffers).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "checkout.complete",
        bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
      }),
      expect.anything(),
    );
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 2,
      offers: [{ offerId: OFFER_ID, supplierOfferRef: String(PAYLOAD["id"]) }],
    });
    expect((writtenSnapshot(insert) as { offers: object[] }).offers[0]).not.toHaveProperty("amadeusOfferId");
  });

  it("reads checkout.setAncillaries' answer by the base's supplier, and writes the child in version 2 [OBE-119 AC1, AC2, OBE-162 AC2]", async () => {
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
    // The base's version 2 entries are written again in version 2.
    expect(writtenSnapshot(insert)).toMatchObject({
      version: 2,
      offers: [{ offerId: OFFER_ID, supplierOfferRef: String(PAYLOAD["id"]) }],
      extras: { extras: [], feeLines: [] },
    });
    expect((writtenSnapshot(insert) as { offers: object[] }).offers[0]).not.toHaveProperty("amadeusOfferId");
  });
});

describe("the content type a pricing matches (OBE-153)", () => {
  /** A markup rule as the rules repository loads it. */
  const rule = (id: string, scope: object, priority: number) => ({
    id,
    name: id,
    scope,
    calculation: "percentage",
    percentage: "1",
    fixedAmount: null,
    fixedCurrency: null,
    appliesPer: "booking",
    minAmount: null,
    maxAmount: null,
    priority,
    stackable: false,
    isDefault: false,
    isActive: true,
    activeFrom: null,
    activeUntil: null,
  });
  const markupRules = [
    rule("mkp_other", { sources: ["OTHER"] }, 10),
    rule("mkp_gds", { sources: ["GDS"] }, 20),
  ];
  const pricedWith = async (stored: string): Promise<unknown> => {
    const { service, insert } = harness(pricedRow(OTHER, snapshotV1([])), ANSWER, {
      offers: [{ ...offerRow(OTHER), source: stored }],
      markupRules,
    });
    await expect(service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(StopAtInsert);
    return (writtenSnapshot(insert) as { offers: Array<{ markupRuleId: string | null }> }).offers[0]
      ?.markupRuleId;
  };

  it("[OBE-153 AC2] matches the rules with the content type the offer's row stores, not the supplier's value of the pricing answer", async () => {
    // The supplier's answer holds Amadeus's own value (the recorded offer is GDS); the row of a Velexis source's offer
    // stores the mapped value, which the rules see.
    expect(PAYLOAD["source"]).toBe("GDS");
    expect(await pricedWith("OTHER")).toBe("mkp_other");
    expect(await pricedWith("GDS")).toBe("mkp_gds");
  });
});

describe("the supply id of a new priced offer (OBE-147)", () => {
  it("names the source its offers name: their supplier, and their supply id when they share one [OBE-147 AC3]", () => {
    const row = (supplier: string, supplyId: string | null) => ({ supplier, supplyId });

    expect(sourceOfRows([row(OTHER, SUPPLY_ID)])).toEqual({ supplier: OTHER, supplyId: SUPPLY_ID });
    expect(sourceOfRows([row(OTHER, SUPPLY_ID), row(OTHER, SUPPLY_ID)])).toEqual({
      supplier: OTHER,
      supplyId: SUPPLY_ID,
    });
    // Nothing is guessed: rows stored without one, or naming two, give none.
    expect(sourceOfRows([row(OTHER, null)])).toEqual({ supplier: OTHER, supplyId: null });
    expect(sourceOfRows([row(OTHER, SUPPLY_ID), row(OTHER, "sup_8M3N5Q7S9U1W3Y5A")])).toEqual({
      supplier: OTHER,
      supplyId: null,
    });
    expect(sourceOfRows([row(OTHER, SUPPLY_ID), row(OTHER, null)])).toEqual({
      supplier: OTHER,
      supplyId: null,
    });
    expect(() => sourceOfRows([])).toThrow("needs at least one");
  });

  it("writes no supply id when its offers were stored without one, on flights.price and a re-price [OBE-147 AC3]", async () => {
    for (const call of ["price", "reprice"] as const) {
      const { service, insert } = harness(pricedRow(OTHER, snapshotV2([])), ANSWER, {
        offers: [offerRow(OTHER, null)],
      });

      const asked =
        call === "price"
          ? service.price({ body: { offerIds: [OFFER_ID] } })
          : service.repriceForCheckout({
              pricedOfferId: PRICED_ID,
              bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
            });

      await expect(asked, call).rejects.toBeInstanceOf(StopAtInsert);
      expect(insert.mock.calls[0]?.[1], call).toEqual({ supplier: OTHER, supplyId: null });
    }
  });
});

describe("offers of more than one supply source", () => {
  it("refuses offers of two fake sources with 422 OFFER_COMBINATION_INVALID, different_source, before any adapter call [OBE-120 AC3]", async () => {
    const a = new FakeAdapter({ supplier: "fake-a" });
    const b = new FakeAdapter({ supplier: "fake-b" });
    lookUp.fakeOffers.set(a.supplier, a.readers.offer);
    lookUp.fakeOffers.set(b.supplier, b.readers.offer);
    try {
      const rowOf = (adapter: FakeAdapter, id: string): OfferRow => {
        const offer = fakeOffer();
        return {
          ...offerRow(adapter.supplier),
          id,
          payload: adapter.payloadOf(offer),
          amadeusOfferId: offer.supplierOfferRef,
        };
      };
      const first = rowOf(a, OFFER_ID);
      const second = rowOf(b, "off_01JA4CE5H8K1M4P7R0T3V6Y9C3");
      const { service, quoteAirOffers, routed, insert } = harness(pricedRow(OTHER, snapshotV1([])), ANSWER, {
        offers: [first, second],
        adapters: [a, b],
      });

      await expect(service.price({ body: { offerIds: [first.id, second.id] } })).rejects.toMatchObject({
        code: "OFFER_COMBINATION_INVALID",
        status: 422,
        details: { offerIds: [first.id, second.id], reason: "different_source" },
      });

      // Refused in step 1: the engine was asked for no adapter, and no adapter got a call.
      expect(routed).toEqual([]);
      expect(a.calls).toEqual([]);
      expect(b.calls).toEqual([]);
      expect(quoteAirOffers).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    } finally {
      lookUp.fakeOffers.clear();
    }
  });

  it("prices offers of one fake source through that source's adapter, the source of their rows [OBE-120 AC1]", async () => {
    const a = new FakeAdapter({ supplier: "fake-a" });
    lookUp.fakeOffers.set(a.supplier, a.readers.offer);
    try {
      const offer = fakeOffer();
      const row: OfferRow = {
        ...offerRow(a.supplier),
        payload: a.payloadOf(offer),
        amadeusOfferId: offer.supplierOfferRef,
      };
      a.scriptPrice({ outcome: "sold_out" });
      const { service, quoteAirOffers, routed } = harness(pricedRow(OTHER, snapshotV1([])), ANSWER, {
        offers: [row],
        adapters: [a],
      });

      // The fake's outcome answers its error, as an outcome of the Amadeus adapter answers today's.
      await expect(service.price({ body: { offerIds: [row.id] } })).rejects.toMatchObject({
        code: "SOLD_OUT",
      });

      expect(routed).toEqual([a.supplier]);
      expect(a.calls).toMatchObject([
        { action: "price.send", outcome: "sold_out", query: { offers: [{ id: row.id }] } },
      ]);
      expect(quoteAirOffers).not.toHaveBeenCalled();
    } finally {
      lookUp.fakeOffers.clear();
    }
  });

  it("refuses a source without an adapter before any call: the engine's unknown-source-refused [OBE-120 AC1]", async () => {
    // The offers' and the priced offer's supplier `other` is read through the look-up, but no adapter serves it.
    for (const call of ["price", "reprice", "load"] as const) {
      const { service, quoteAirOffers, routed, insert } = harness(pricedRow(OTHER, snapshotV2([])), ANSWER, {
        adapters: [],
      });
      const asked =
        call === "price"
          ? service.price({ body: { offerIds: [OFFER_ID] } })
          : call === "reprice"
            ? service.repriceForCheckout({
                pricedOfferId: PRICED_ID,
                bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
              })
            : service.ancillaries(PRICED_ID);

      await expect(asked, call).rejects.toBeInstanceOf(UnknownSourceError);
      expect(routed, call).toEqual([OTHER]);
      expect(quoteAirOffers, call).not.toHaveBeenCalled();
      expect(insert, call).not.toHaveBeenCalled();
    }
  });
});

describe("raw Amadeus offers in flights.price (OBE-149 step 3)", () => {
  const RAW = { amadeusFlightOffers: [{ id: "1" }] } as never;
  const TENANT_TARGET = { tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2", environment: "test" };

  const refusalOf = (promise: Promise<unknown>) =>
    promise.then(
      () => "no refusal",
      (error: unknown) =>
        error instanceof AppError ? [error.status, error.code, error.details] : (error as Error).message,
    );

  it("[OBE-149 AC1] refuses them in console scope without the Amadeus tools, before any other check or supplier call", async () => {
    const { service, assertOpen, quoteAirOffers, routed } = harness(
      pricedRow(OTHER, snapshotV2([])),
      ANSWER,
      {
        toolsOpen: false,
      },
    );

    expect(await refusalOf(service.price({ body: RAW }))).toEqual([
      403,
      "FEATURE_DISABLED",
      { feature: "console.rawAmadeus" },
    ]);
    // Both members given: the refusal still comes first.
    expect(
      await refusalOf(service.price({ body: { ...(RAW as object), offerIds: [OFFER_ID] } as never })),
    ).toEqual([403, "FEATURE_DISABLED", { feature: "console.rawAmadeus" }]);
    expect(assertOpen.mock.calls).toEqual([[TENANT_TARGET], [TENANT_TARGET]]);
    expect([quoteAirOffers.mock.calls.length, routed]).toEqual([0, []]);
  });

  it("[OBE-149 AC3] keeps today's answers with the Amadeus tools: 422 for raw offers, 400 for both members", async () => {
    const { service, assertOpen } = harness(pricedRow(OTHER, snapshotV2([])));

    expect(await refusalOf(service.price({ body: RAW }))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "raw_offers_not_supported" },
    ]);
    expect(
      (await refusalOf(service.price({ body: { ...(RAW as object), offerIds: [OFFER_ID] } as never })))[1],
    ).toBe("VALIDATION_FAILED");
    expect(assertOpen).toHaveBeenCalledTimes(2);
  });

  it("[OBE-149 AC1] keeps the customer's 403 SCOPE_NOT_ALLOWED, without asking the tools' rule", async () => {
    const { service, assertOpen } = harness(pricedRow(OTHER, snapshotV2([])), ANSWER, {
      scope: "customer",
      toolsOpen: false,
    });

    expect(await refusalOf(service.price({ body: RAW }))).toEqual([
      403,
      "SCOPE_NOT_ALLOWED",
      { reason: "console_only" },
    ]);
    expect(assertOpen).not.toHaveBeenCalled();
  });

  it("[OBE-149 AC1] leaves a body of offerIds alone in console scope without the Amadeus tools", async () => {
    const { service, assertOpen } = harness(pricedRow(OTHER, snapshotV2([])), ANSWER, { toolsOpen: false });

    await expect(service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(StopAtInsert);
    expect(assertOpen).not.toHaveBeenCalled();
  });
});

describe("the expected debit of a new priced offer (OBE-165)", () => {
  /** The values and the payment the refused insert would have written. */
  const written = (insert: ReturnType<typeof harness>["insert"]) => {
    const [, , values, payment] = insert.mock.calls[0] ?? [];
    return {
      columns: {
        expected_debit_amount: values?.["expected_debit_amount"],
        expected_debit_currency: values?.["expected_debit_currency"],
        supplier_fee_amount: values?.["supplier_fee_amount"],
      },
      payment,
    };
  };
  const NONE = { expected_debit_amount: null, expected_debit_currency: null, supplier_fee_amount: null };

  /** A source paid from a supplier balance (FAKE_BALANCE_TICKETING) and its stored offer, the fake's 400.00 EUR. */
  function balanceSource() {
    const adapter = new FakeAdapter({
      supplier: "fake-a",
      capabilities: { ticketing: FAKE_BALANCE_TICKETING },
    });
    const offer = fakeOffer();
    const row: OfferRow = {
      ...offerRow(adapter.supplier),
      payload: adapter.payloadOf(offer),
      amadeusOfferId: offer.supplierOfferRef,
    };
    return { adapter, row };
  }

  /** flights.price of the balance source's offer, stopped at the insert or refused before it. */
  async function priceOnBalanceSource(step?: Parameters<FakeAdapter["scriptPrice"]>[0]) {
    const { adapter, row } = balanceSource();
    lookUp.fakeOffers.set(adapter.supplier, adapter.readers.offer);
    try {
      if (step !== undefined) {
        adapter.scriptPrice(step);
      }
      const h = harness(pricedRow(OTHER, snapshotV1([])), ANSWER, { offers: [row], adapters: [adapter] });
      const outcome = await h.service.price({ body: { offerIds: [row.id] } }).then(
        () => "stored",
        (error: unknown) => error,
      );
      return { ...h, adapter, outcome };
    } finally {
      lookUp.fakeOffers.clear();
    }
  }

  it("[OBE-165 AC1] writes the source's debit, its currency and the fee in the currency's minor units, and says the source is paid from a balance", async () => {
    const { insert, outcome, adapter, routed } = await priceOnBalanceSource();

    expect(outcome).toBeInstanceOf(StopAtInsert);
    // The fake answered the confirmed offer's total with a fee of 0 to the query with the time asked.
    expect(adapter.calls).toMatchObject([
      { action: "price.send", outcome: "priced", query: { askedAt: NOW } },
    ]);
    expect(written(insert)).toEqual({
      columns: {
        expected_debit_amount: "400.00",
        expected_debit_currency: "EUR",
        supplier_fee_amount: "0.00",
      },
      payment: { paidFromSupplierBalance: true },
    });
    // The pricing, then the capability before the insert: both routed by the offers' source.
    expect(routed).toEqual([adapter.supplier, adapter.supplier]);
  });

  it("[OBE-165 AC1] writes a scripted debit and fee exactly, at the currency's minor units", async () => {
    const { insert, outcome } = await priceOnBalanceSource({
      outcome: "priced",
      expectedDebit: { amount: "402.5", currency: "EUR", fee: "2.5" },
    });

    expect(outcome).toBeInstanceOf(StopAtInsert);
    expect(written(insert).columns).toEqual({
      expected_debit_amount: "402.50",
      expected_debit_currency: "EUR",
      supplier_fee_amount: "2.50",
    });
  });

  it("[OBE-165] answers 502 SUPPLIER_ERROR and stores nothing for a debit it cannot store: finer than the minor units, negative, too large, not a decimal, or in another currency", async () => {
    for (const expectedDebit of [
      { amount: "400.005", currency: "EUR", fee: "0" },
      { amount: "400.00", currency: "EUR", fee: "0.001" },
      { amount: "-1", currency: "EUR", fee: "0" },
      { amount: "10000000000", currency: "EUR", fee: "0" },
      { amount: "four hundred", currency: "EUR", fee: "0" },
      { amount: "Infinity", currency: "EUR", fee: "0" },
      { amount: "400.00", currency: "USD", fee: "0" },
    ]) {
      const { insert, outcome } = await priceOnBalanceSource({ outcome: "priced", expectedDebit });

      expect(outcome, JSON.stringify(expectedDebit)).toMatchObject({ code: "SUPPLIER_ERROR", status: 502 });
      expect(insert, JSON.stringify(expectedDebit)).not.toHaveBeenCalled();
    }
  });

  it("[OBE-165 AC3] passes the repository a balance source's answer without a debit as it is, so the repository refuses it", async () => {
    const { insert, outcome } = await priceOnBalanceSource({ outcome: "priced", expectedDebit: null });

    expect(outcome).toBeInstanceOf(StopAtInsert);
    expect(written(insert)).toEqual({ columns: NONE, payment: { paidFromSupplierBalance: true } });
  });

  it("[OBE-165] writes no debit for a source the agency pays, on flights.price, a re-price and the child of checkout.setAncillaries", async () => {
    const base = pricedRow(OTHER, snapshotV2([]));
    for (const call of ["price", "reprice", "services"] as const) {
      const { service, insert } = harness(base);
      const asked =
        call === "price"
          ? service.price({ body: { offerIds: [OFFER_ID] } })
          : call === "reprice"
            ? service.repriceForCheckout({
                pricedOfferId: PRICED_ID,
                bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
              })
            : service.storeServicesPricing({} as never, {
                base,
                request: { data: { type: "flight-offers-pricing", flightOffers: [PAYLOAD] } },
                include: [],
                reply: { body: ANSWER, call: { durationMs: 1 } } as never,
                extras: [],
              });

      await expect(asked, call).rejects.toBeInstanceOf(StopAtInsert);
      expect(written(insert), call).toEqual({ columns: NONE, payment: { paidFromSupplierBalance: false } });
    }
  });

  it("[OBE-165] passes the base's balance source and no debit for the child of checkout.setAncillaries, which the repository refuses until OBE-180", async () => {
    // The base's source `other` declares that it is paid from a supplier balance; the child's answer is the stub's
    // (read with the Amadeus readers, as above). The child is priced by its caller, so the engine is asked the
    // capability alone.
    const balance = new FakeAdapter({ supplier: OTHER, capabilities: { ticketing: FAKE_BALANCE_TICKETING } });
    const base = pricedRow(OTHER, snapshotV2([]));
    const { service, insert, routed } = harness(base, ANSWER, { adapters: [balance] });

    await expect(
      service.storeServicesPricing({} as never, {
        base,
        request: { data: { type: "flight-offers-pricing", flightOffers: [PAYLOAD] } },
        include: [],
        reply: { body: ANSWER, call: { durationMs: 1 } } as never,
        extras: [],
      }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    expect(written(insert)).toEqual({ columns: NONE, payment: { paidFromSupplierBalance: true } });
    expect(routed).toEqual([OTHER]);
    expect(balance.calls).toEqual([]);
  });
});

describe("Velexis's price rules on a priced offer (OBE-192)", () => {
  const RULE_ID = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
  /** The supply source of the stored offers (`other`, SUPPLY_ID), Velexis's own. */
  const VELEXIS_SOURCE = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9A";

  /** The rules read by the handlers of `priceRules` (OBE-192). */
  const ruleReads = vi.fn();

  /** The API's price rules, on doubles: one rule (version 3) that adds 987.6543 % to IB's fares of Velexis's source. */
  function priceRules(): readonly HookBinding[] {
    const rule: SupplyRule = {
      id: RULE_ID,
      version: 3,
      hook: "post-action",
      conditions: { carriers: ["IB"] },
      effect: { kind: "adjust_price", percentage: "987.6543", amount: null },
      priority: 1,
      activeFrom: null,
      activeUntil: null,
    };
    ruleReads.mockReset();
    const reader = {
      rules: vi.fn(() => {
        ruleReads();
        return Promise.resolve({ rules: [rule], refused: [] });
      }),
    };
    const cache = {
      supplySourceOfId: vi.fn(() =>
        Promise.resolve({ supplyId: SUPPLY_ID, supplySourceId: VELEXIS_SOURCE, current: true }),
      ),
      supplySource: vi.fn(() =>
        Promise.resolve({
          id: VELEXIS_SOURCE,
          supplier: OTHER,
          environment: "test",
          credentialSource: "velexis",
          tenantId: null,
          salesStop: null,
          supplyId: SUPPLY_ID,
          supplierAccountId: null,
        }),
      ),
    };
    return new PriceRules(reader as never, cache as never, { now: () => NOW } as never).bindings;
  }

  /** The stored priced offer the rule adjusted: the stub's 98.47 at a cost price of 1071.01, no markup. */
  function adjustedRow(): PricedOfferRow {
    const snapshot = snapshotV2([]);
    return {
      ...pricedRow(OTHER, {
        ...snapshot,
        resultsTotal: "1071.01",
        offers: snapshot.offers.map((entry) => ({ ...entry, net: "1071.01", selling: "1071.01" })),
      }),
      supplyId: SUPPLY_ID,
      netTotal: "1071.01",
      sellingTotal: "1071.01",
      priceAdjustment: "972.54",
    };
  }

  /** The stored offer the rule adjusted at Search: the stub's 98.47 at a cost price of 1071.01, no markup. */
  const adjustedOffer = (): OfferRow => ({
    ...offerRow(OTHER),
    netTotal: "1071.01",
    sellingTotal: "1071.01",
    priceAdjustment: "972.54",
  });

  /** The columns of Velexis's price rules and the amounts the refused insert would have written. */
  const written = (insert: ReturnType<typeof harness>["insert"]) => {
    const [, , values] = insert.mock.calls[0] ?? [];
    return {
      net_total: values?.["net_total"],
      selling_total: values?.["selling_total"],
      price_changed: values?.["price_changed"],
      price_adjustment: values?.["price_adjustment"],
      price_rule_versions:
        typeof values?.["price_rule_versions"] === "string"
          ? JSON.parse(values["price_rule_versions"])
          : values?.["price_rule_versions"],
    };
  };

  it("[OBE-192 AC2] [OBE-192 AC3] flights.price stores the cost price as net_total, the adjustment as its own amount and pins the rule; the snapshot gains no member", async () => {
    const { service, insert } = harness(pricedRow(OTHER, snapshotV1([])), ANSWER, {
      bindings: priceRules(),
      offers: [adjustedOffer()],
    });

    await expect(service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(StopAtInsert);

    expect(written(insert)).toEqual({
      net_total: "1071.01",
      selling_total: "1071.01",
      price_changed: false,
      price_adjustment: "972.54",
      price_rule_versions: [{ id: RULE_ID, version: 3 }],
    });
    const snapshot = writtenSnapshot(insert) as { offers: Array<Record<string, unknown>> };
    expect(snapshot).toMatchObject({ version: 2, offers: [{ offerId: OFFER_ID, net: "1071.01" }] });
    expect(Object.keys(snapshot.offers[0] ?? {}).sort()).toEqual(
      Object.keys(snapshotV2([]).offers[0] ?? {}).sort(),
    );
    // 2026-12-19 (OBE-192 review): the same pricing without a rule writes a snapshot of the same members, at its top
    // level and in each entry, and the snapshot holds neither the adjustment nor the rule.
    const plain = harness(pricedRow(OTHER, snapshotV1([])));
    await expect(plain.service.price({ body: { offerIds: [OFFER_ID] } })).rejects.toBeInstanceOf(
      StopAtInsert,
    );
    const unadjusted = writtenSnapshot(plain.insert) as { offers: Array<Record<string, unknown>> };
    expect(Object.keys(snapshot).sort()).toEqual(Object.keys(unadjusted).sort());
    expect(snapshot.offers.map((entry) => Object.keys(entry).sort())).toEqual(
      unadjusted.offers.map((entry) => Object.keys(entry).sort()),
    );
    expect(JSON.stringify(snapshot)).not.toContain("972.54");
    expect(JSON.stringify(snapshot)).not.toContain(RULE_ID);
    // The stored answer stays the supplier's: its offer's grandTotal is 98.47.
    const response = JSON.parse(String(insert.mock.calls[0]?.[2]?.["response"])) as {
      data: { flightOffers: Array<{ price: { grandTotal: string } }> };
    };
    expect(response.data.flightOffers[0]?.price.grandTotal).toBe("98.47");
  });

  it("[OBE-192 AC5] without a rule, flights.price, the re-price and the child of checkout.setAncillaries write no adjustment and pin nothing", async () => {
    const base = pricedRow(OTHER, snapshotV2([]));
    for (const call of ["price", "reprice", "services"] as const) {
      const { service, insert } = harness(base);
      const asked =
        call === "price"
          ? service.price({ body: { offerIds: [OFFER_ID] } })
          : call === "reprice"
            ? service.repriceForCheckout({
                pricedOfferId: PRICED_ID,
                bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2",
              })
            : service.storeServicesPricing({} as never, {
                base,
                request: { data: { type: "flight-offers-pricing", flightOffers: [PAYLOAD] } },
                include: [],
                reply: { body: ANSWER, call: { durationMs: 1 } } as never,
                extras: [],
              });

      await expect(asked, call).rejects.toBeInstanceOf(StopAtInsert);
      expect(written(insert), call).toMatchObject({
        net_total: "98.47",
        price_adjustment: null,
        price_rule_versions: null,
      });
    }
  });

  it("[OBE-192 AC3] the re-price of checkout.complete is a new pricing with the rules of that moment, named with the minor units", async () => {
    const { service, insert, quoteAirOffers } = harness(adjustedRow(), ANSWER, {
      bindings: priceRules(),
      offers: [adjustedOffer()],
    });

    await expect(
      service.repriceForCheckout({ pricedOfferId: PRICED_ID, bookingId: "bkg_01JA4CE5H8K1M4P7R0T3V6Y9B2" }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(written(insert)).toEqual({
      net_total: "1071.01",
      selling_total: "1071.01",
      price_changed: false,
      price_adjustment: "972.54",
      price_rule_versions: [{ id: RULE_ID, version: 3 }],
    });
  });

  it("[OBE-192 AC3] the child of checkout.setAncillaries keeps its base's adjustment and pins, reads no rule, and keeps the fare when the supplier's is unchanged", async () => {
    const base = adjustedRow();
    const pins = [{ id: RULE_ID, version: 3 }];
    const { service, insert } = harness(base, ANSWER, { pins, offers: [adjustedOffer()] });

    await expect(
      service.storeServicesPricing({} as never, {
        base,
        request: { data: { type: "flight-offers-pricing", flightOffers: [PAYLOAD] } },
        include: [],
        reply: { body: ANSWER, call: { durationMs: 1 } } as never,
        extras: [],
      }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    // The supplier's fare (98.47) plus the base's adjustment is the base's cost price: the fare is kept.
    expect(written(insert)).toEqual({
      net_total: "1071.01",
      selling_total: "1071.01",
      price_changed: false,
      price_adjustment: "972.54",
      price_rule_versions: pins,
    });
    expect(writtenSnapshot(insert)).toMatchObject({ offers: [{ net: "1071.01", selling: "1071.01" }] });
  });

  it("[OBE-192 AC3] the child of an adjusted base whose supplier's fare moved is priced at the new fare plus the base's adjustment", async () => {
    const base = adjustedRow();
    const pins = [{ id: RULE_ID, version: 3 }];
    const moved = structuredClone(ANSWER) as {
      data: { flightOffers: Array<{ price: Record<string, unknown> }> };
    };
    const price = moved.data.flightOffers[0]?.price as Record<string, unknown>;
    Object.assign(price, { total: "100.47", base: "58.00", grandTotal: "100.47" });
    const { service, insert } = harness(base, ANSWER, { pins, offers: [adjustedOffer()] });

    await expect(
      service.storeServicesPricing({} as never, {
        base,
        request: { data: { type: "flight-offers-pricing", flightOffers: [PAYLOAD] } },
        include: [],
        reply: { body: moved, call: { durationMs: 1 } } as never,
        extras: [],
      }),
    ).rejects.toBeInstanceOf(StopAtInsert);

    expect(written(insert)).toEqual({
      net_total: "1073.01",
      selling_total: "1073.01",
      price_changed: true,
      price_adjustment: "972.54",
      price_rule_versions: pins,
    });
  });

  it("[OBE-192 AC1] [OBE-192 AC3] a read of an adjusted priced offer folds the stored adjustment with the markup: its amounts add up to the selling total, none is the supplier's own, and no rule is read", async () => {
    const bindings = priceRules();
    const { service } = harness(adjustedRow(), ANSWER, { bindings, offers: [adjustedOffer()] });

    const priced = await service.forCheckout({} as never, PRICED_ID);

    const price = priced?.pricedOffer.price;
    expect(price).toMatchObject({
      total: { amount: "1071.01", currency: "EUR" },
      base: { amount: "1028.54", currency: "EUR" },
      taxes: { amount: "42.47", currency: "EUR" },
      perAdult: { amount: "1071.01", currency: "EUR" },
    });
    expect(price?.breakdown?.travelers.map((traveler) => traveler.total.amount)).toEqual(["1071.01"]);
    const [offer] = priced?.pricedOffer.offers ?? [];
    expect(offer?.price).toMatchObject({
      total: { amount: "1071.01", currency: "EUR" },
      base: { amount: "1028.54", currency: "EUR" },
      perAdult: { amount: "1071.01", currency: "EUR" },
    });
    for (const member of [price, offer?.price]) {
      expect(JSON.stringify(member)).not.toContain("98.47");
      expect(JSON.stringify(member)).not.toContain("972.54");
    }
    expect(ruleReads).not.toHaveBeenCalled();
  });
});
