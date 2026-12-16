// Unit tests of the pure parts of flights.upsell (OBE-022; upsell.service.ts): the one-way combinations rebuilt from
// the flights, the feature keys of amenities and the fare-family comparison.
//
// 2026-11-30 (OBE-121): the Amadeus request (`buildUpsellRequest`) moved with its tests into the Amadeus adapter
// (supply/adapters/amadeus/upsell-request.test.ts). The upsell is a capability and goes through the ingestion engine: the
// service is run here with doubles of its collaborators and a real `SupplyEngine` over a directory of fake sources
// (test/supply/fake-adapter.ts) and the Amadeus adapter on a client double. The look-up of src/supply/readers answers
// the fake sources' own offer readers for their suppliers (as in priced-offers.service.test.ts), so a fake source's
// stored offers are read back. Without the capability no adapter is called and the answer has no alternatives; with
// it, the call goes through the engine, and a failing hook of Price fails the upsell closed. The test of OBE-118's guard
// on the upsell's answer now proves that the answer is read only by the adapter of the base offer's source, which
// the engine routes the call to (an expected answer that changes by design, the lead's ruling T).
// 2026-12-16 (OBE-160): a set of offers from two sources is refused with `different_source` before any adapter call;
// the harness takes the offers combined with the base offer (none by default, so the tests above are unchanged).
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeOffer } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import { SupplyEngine, UnknownSourceError, type HookBinding } from "../supply/engine";
import type { NeutralOffer, StoredOfferReader } from "../supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import type * as Readers from "../supply/readers";
import type { FlightOffer, ParsedOffer } from "./offers.mapper";
import type { OfferRow } from "./offers.repository";
import {
  featureKeyOf,
  oneWayUpselledCombinations,
  upsellComparison,
  UpsellService,
  type ComparisonOffer,
} from "./upsell.service";

/** The offer readers of the fake sources a test registers, which the look-up answers for their suppliers. */
const lookUp = vi.hoisted(() => ({ fakeOffers: new Map<string, StoredOfferReader>() }));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  const offerReaderOf = (supplier: string) =>
    lookUp.fakeOffers.get(supplier) ?? actual.offerReaderOf(supplier);
  return {
    ...actual,
    offerReaderOf,
    readStoredOffer: (row: { readonly supplier: string; readonly payload: unknown }) =>
      offerReaderOf(row.supplier).readOffer(row.payload),
  };
});

/** A one-segment Amadeus offer flying `flight` (`IB3436`) at `at`. */
function amadeusOffer(id: string, flight: string, at = "2027-01-15T07:15:00"): unknown {
  return {
    type: "flight-offer",
    id,
    source: "GDS",
    itineraries: [
      {
        duration: "PT2H5M",
        segments: [
          {
            id: "1",
            departure: { iataCode: "MAD", at },
            arrival: { iataCode: "ORY", at: "2027-01-15T09:20:00" },
            carrierCode: flight.slice(0, 2),
            number: flight.slice(2),
            duration: "PT2H5M",
            numberOfStops: 0,
          },
        ],
      },
    ],
    price: { currency: "EUR", total: "98.47", base: "56.00", grandTotal: "98.47" },
    travelerPricings: [{ travelerId: "1", travelerType: "ADULT", fareOption: "STANDARD", price: {} }],
  };
}

function parsed(payload: unknown): ParsedOffer {
  const offer = parseOffer(payload);
  if (offer === undefined) {
    throw new Error("test offer cannot be parsed");
  }
  return offer;
}

describe("oneWayUpselledCombinations", () => {
  it("gives each input offer the upsell offers that fly its segments", () => {
    const inputs = [
      { id: "off_out", offer: parsed(amadeusOffer("1", "IB3436")) },
      { id: "off_back", offer: parsed(amadeusOffer("2", "UX1027", "2027-01-20T18:00:00")) },
    ];
    const upsells = [
      { id: "off_u1", offer: parsed(amadeusOffer("1", "IB3436")) },
      { id: "off_u2", offer: parsed(amadeusOffer("2", "UX1027", "2027-01-20T18:00:00")) },
      { id: "off_u3", offer: parsed(amadeusOffer("3", "IB3436")) },
      // Same flight number, another day: another flight.
      { id: "off_u4", offer: parsed(amadeusOffer("4", "IB3436", "2027-01-16T07:15:00")) },
    ];
    expect(oneWayUpselledCombinations(inputs, upsells)).toEqual([
      { offerId: "off_out", upsellOfferIds: ["off_u1", "off_u3"] },
      { offerId: "off_back", upsellOfferIds: ["off_u2"] },
    ]);
  });
});

describe("featureKeyOf", () => {
  it.each([
    ["CHECKED BAG 1PC OF 23KG", "BAGGAGE", "checked_bags"],
    ["CABIN BAGGAGE 10KG 1PC", "BAGGAGE", "cabin_bag"],
    ["CARRY-ON BAG", null, "cabin_bag"],
    ["2ND BAG", null, "checked_bags"],
    ["REFUNDABLE TICKET", "BRANDED_FARES", "refund"],
    ["NON REFUNDABLE TICKET", "BRANDED_FARES", "refund"],
    ["CHANGEABLE TICKET", "BRANDED_FARES", "change"],
    ["REBOOKING", null, "change"],
    ["CHOICE OF STANDARD SEAT", "PRE_RESERVED_SEAT", "seat_selection"],
    ["SNACK", null, "meal"],
    ["MEAL", "MEAL", "meal"],
    ["LOUNGE ACCESS", "LOUNGE", "lounge"],
    ["PRIORITY BOARDING", "TRAVEL_SERVICES", "priority_boarding"],
    ["MILEAGE ACCRUAL", "FREQUENT_FLYER", "miles"],
    ["WIFI", "WIFI", undefined],
  ] as const)("%s (%s) → %s", (description, amenityType, key) => {
    expect(featureKeyOf(description, amenityType)).toBe(key);
  });
});

/** An offer of the comparison with only the fields it reads. */
function column(
  id: string,
  total: string,
  options: {
    readonly brand?: string;
    readonly checked?: {
      quantity?: number | null;
      weight?: number | null;
      weightUnit?: string | null;
    } | null;
    readonly refundable?: boolean | null;
    readonly amenities?: ReadonlyArray<{
      code?: string | null;
      description: string;
      amenityType?: string | null;
      status: "included" | "chargeable";
    }>;
  } = {},
): ComparisonOffer {
  const offer = {
    id,
    price: { total: { amount: total, currency: "EUR" } },
    summary: {
      brandedFares:
        options.brand === undefined ? [] : [{ itineraryIndex: 0, code: options.brand, label: options.brand }],
      includedCheckedBags: options.checked ?? null,
      includedCabinBags: null,
      refundable: options.refundable ?? null,
      changeable: null,
    },
    travelerPricings: [
      {
        travelerId: "1",
        travelerType: "ADULT",
        fareOption: "STANDARD",
        segments: [{ segmentId: "1", amenities: options.amenities ?? [] }],
      },
    ],
  };
  return { offer: offer as unknown as FlightOffer, mainCabin: "ECONOMY" };
}

describe("upsellComparison", () => {
  const base = column("off_base", "108.32", { brand: "BASIC", checked: { quantity: 0 } });
  const flexible = column("off_flex", "208.42", {
    brand: "FLEXIBLE",
    checked: { quantity: 1, weight: 23, weightUnit: "KG" },
    amenities: [
      { code: "06B", description: "REFUNDABLE TICKET", amenityType: "BRANDED_FARES", status: "included" },
      { code: "059", description: "CHANGEABLE TICKET", amenityType: "BRANDED_FARES", status: "included" },
      { code: "0B5", description: "WIFI ACCESS", amenityType: "WIFI", status: "chargeable" },
    ],
  });
  const classic = column("off_classic", "139.12", {
    brand: "CLASSIC",
    checked: { quantity: 1 },
    amenities: [
      { code: "0C3", description: "CHECKED BAG 1PC OF 23KG", amenityType: "BAGGAGE", status: "included" },
      { code: "059", description: "CHANGES NOT PERMITTED", amenityType: "BRANDED_FARES", status: "included" },
    ],
  });
  const basicAgain = column("off_basic", "108.32", {
    brand: "BASIC",
    checked: { quantity: 0 },
    amenities: [
      { code: "0C3", description: "CHECKED BAG 1PC OF 23KG", amenityType: "BAGGAGE", status: "chargeable" },
    ],
  });

  it("puts the base first, then the upsell offers by ascending price, with the differences to the base", () => {
    const comparison = upsellComparison(base, [flexible, classic, basicAgain], 2);
    expect(
      comparison.columns.map((entry) => [
        entry.offerId,
        entry.isBaseOffer,
        entry.brandedFare,
        entry.price.amount,
        entry.priceDifference.amount,
      ]),
    ).toEqual([
      ["off_base", true, "BASIC", "108.32", "0.00"],
      ["off_basic", false, "BASIC", "108.32", "0.00"],
      ["off_classic", false, "CLASSIC", "139.12", "30.80"],
      ["off_flex", false, "FLEXIBLE", "208.42", "100.10"],
    ]);
    expect(comparison.columns[0]).toMatchObject({ cabin: "ECONOMY", includedCheckedBags: { quantity: 0 } });
  });

  it("marks each feature included, chargeable, not offered or unknown per column", () => {
    const comparison = upsellComparison(base, [flexible, classic, basicAgain], 2);
    const cells = (key: string) =>
      comparison.rows
        .find((row) => row.key === key)
        ?.values.map((cell) => [cell.status, cell.detail ?? null]);
    // Columns: base (no amenities), BASIC, CLASSIC, FLEXIBLE.
    expect(comparison.rows.map((row) => row.key)).toEqual(["checked_bags", "refund", "change", "0B5"]);
    expect(cells("checked_bags")).toEqual([
      ["not_offered", null],
      ["chargeable", null],
      ["included", "1 piece"],
      ["included", "1 × 23 kg"],
    ]);
    expect(cells("refund")).toEqual([
      ["unknown", null],
      ["not_offered", null],
      ["not_offered", null],
      ["included", null],
    ]);
    // "CHANGES NOT PERMITTED" negates the change.
    expect(cells("change")).toEqual([
      ["unknown", null],
      ["not_offered", null],
      ["not_offered", null],
      ["included", null],
    ]);
    const wifi = comparison.rows.find((row) => row.key === "0B5");
    expect(wifi).toMatchObject({ label: "WIFI ACCESS", amenityType: "WIFI" });
    expect(wifi?.values.map((cell) => cell.status)).toEqual([
      "unknown",
      "not_offered",
      "not_offered",
      "chargeable",
    ]);
    expect(comparison.rows.find((row) => row.key === "checked_bags")).toMatchObject({
      label: "Checked bags",
      amenityType: "BAGGAGE",
    });
  });

  it("uses the known refundability when no amenity names it, and reads a negated amenity as not offered", () => {
    const comparison = upsellComparison(
      column("off_base", "100.00", { refundable: false }),
      [
        column("off_up", "120.00", { refundable: true }),
        column("off_non", "110.00", {
          amenities: [
            { description: "NONREFUNDABLE TICKET", amenityType: "BRANDED_FARES", status: "included" },
          ],
        }),
      ],
      2,
    );
    expect(comparison.rows.find((row) => row.key === "refund")?.values.map((cell) => cell.status)).toEqual([
      "not_offered",
      "not_offered",
      "included",
    ]);
  });
});

const NOW = new Date("2027-01-09T10:00:00.000Z");
const SEARCH_ID = "srch_01JA4C8Q2H6K9M3P5S8U1W4Y7A";
const BASE_ID = "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A";

/**
 * The stored offer `id` of `supplier` with `payload` and its reference `ref`: a search result of SEARCH_ID in EUR,
 * stored without a supply id unless `supplyId` names one (OBE-147).
 */
function storedOffer(
  supplier: string,
  payload: unknown,
  ref: string,
  id = BASE_ID,
  supplyId: string | null = null,
): OfferRow {
  return {
    id,
    searchId: SEARCH_ID,
    supplier,
    supplyId,
    source: "GDS",
    payload,
    currency: "EUR",
    netTotal: "400.00",
    markupAmount: "0.00",
    sellingTotal: "400.00",
    markupRuleId: null,
    markupRuleName: null,
    expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    createdAt: NOW,
    environment: "test",
    origin: "search",
    amadeusOfferId: ref,
    position: 0,
    upsellId: null,
    baseOfferId: null,
    searchCustomerId: null,
    searchEnvironment: "test",
    searchChannel: "storefront",
    searchExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
    searchDictionaries: null,
    upsellDictionaries: null,
    searchHighlights: null,
  };
}

/** The platform's reads of a source's owner when no source is known: the owner is `null` (OBE-153). */
const NO_OWNERS = {
  supplySourceOfId: () => Promise.resolve(null),
  supplySource: () => Promise.resolve(null),
};

/** The platform's reads that know one source, `supplyId` of `supplier`, as Velexis's or as the OTA's own (OBE-153). */
function ownerReads(supplyId: string, supplier: string, velexis: boolean) {
  return {
    supplySourceOfId: (id: string) =>
      Promise.resolve(id === supplyId ? { supplyId, supplySourceId: "src_1", current: true } : null),
    supplySource: () =>
      Promise.resolve({
        id: "src_1",
        supplier,
        environment: "test",
        credentialSource: velexis ? "velexis" : "tenant",
        tenantId: velexis ? null : "ten_01JA4C8Q2H6K9M3P5S8U1W4Y7A",
        salesStop: null,
        supplyId,
        supplierAccountId: null,
      }),
  };
}

/** A fake source of the supplier `supplier`, whose stored offers the look-up reads with its own reader. */
function fakeSource(supplier: string): FakeAdapter {
  const fake = new FakeAdapter({ supplier });
  lookUp.fakeOffers.set(supplier, fake.readers.offer);
  return fake;
}

/** The base offer `offer` of `fake`, as stored by a search (with `supplyId`, OBE-147). */
function fakeBase(
  fake: FakeAdapter,
  offer: NeutralOffer = fakeOffer(),
  supplyId: string | null = null,
): OfferRow {
  return storedOffer(fake.supplier, fake.payloadOf(offer), offer.supplierOfferRef, BASE_ID, supplyId);
}

/**
 * UpsellService with doubles of its collaborators, upselling `base`, and a real engine over the registered `adapters`
 * (`UnknownSupplierError` for any other supplier) with the `bindings` given. The inserts are recorded; the stored
 * upsell offers are read back from them. The request is in `supply.scope` (customer by default), and OBE-148's helper
 * answers a row Velexis's when its supply id is `supply.velexisSupplyId` (none by default); the rows it was asked
 * about are recorded. The owner of the base offer's source is read through `platform`, the platform's reads (OBE-153):
 * no source is known by default (`NO_OWNERS`). The offers of `combined` are named in `combineWithOfferIds` and read
 * after the base offer (OBE-160); none by default.
 */
function upsellHarness(
  base: OfferRow,
  adapters: readonly RegisteredAdapter[],
  bindings: readonly HookBinding[] = [],
  supply: { readonly scope?: "customer" | "console"; readonly velexisSupplyId?: string } = {},
  platform: object = NO_OWNERS,
  combined: readonly OfferRow[] = [],
) {
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const insertUpsell = vi.fn((_trx: unknown, _row: Record<string, unknown>) => Promise.resolve());
  const inserted: OfferRow[] = [];
  const insertOffers = vi.fn(
    (_trx: unknown, source: { supplier: string }, rows: ReadonlyArray<Record<string, unknown>>) => {
      for (const row of rows) {
        inserted.push({
          ...storedOffer(
            source.supplier,
            JSON.parse(String(row["payload"])),
            String(row["amadeus_offer_id"]),
            String(row["id"]),
          ),
          origin: "upsell",
          netTotal: String(row["net_total"]),
          sellingTotal: String(row["selling_total"]),
          upsellId: String(row["upsell_id"]),
          baseOfferId: base.id,
          position: Number(row["position"]),
        });
      }
      return Promise.resolve();
    },
  );
  const reusableUpsell = vi.fn(() => Promise.resolve(undefined));
  const asked: OfferRow[] = [];
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("an upsell reads no sources")),
      adapter: (supplier: string) => {
        const adapter = adapters.find((registered) => registered.supplier === supplier);
        if (adapter === undefined) {
          throw new UnknownSupplierError(supplier);
        }
        return adapter;
      },
    },
    bindings,
    logger as never,
  );
  let sequence = 0;
  const service = new UpsellService(
    { run: (work: (trx: unknown) => unknown) => Promise.resolve(work({})) } as never,
    {
      require: () => ({
        tenantId: "ten_01JA4C8Q2H6K9M3P5S8U1W4Y7A",
        environment: "test",
        requestId: "req-1",
      }),
      requestId: () => "req-1",
    } as never,
    {
      scope: () => supply.scope ?? "customer",
      readable: () => Promise.resolve([base, ...combined]),
      minorUnits: () => Promise.resolve(2),
    } as never,
    {
      features: () => Promise.resolve({}),
      reusableUpsell,
      insertUpsell,
      insertOffers,
      upsellOffers: () => Promise.resolve([...inserted]),
    } as never,
    {
      names: () =>
        Promise.resolve({
          names: { location: () => undefined, carrierName: () => null, aircraftName: () => null },
          dictionaries: { locations: {}, carriers: {}, aircraft: {}, currencies: {} },
        }),
      // OBE-150: a row's source is the OTA's own unless its supply id is `supply.velexisSupplyId`.
      finish: (draft: { finish: (supply: unknown) => unknown }) =>
        Promise.resolve(
          draft.finish({
            isVelexis: (row: OfferRow) => {
              asked.push(row);
              return supply.velexisSupplyId !== undefined && row.supplyId === supply.velexisSupplyId;
            },
          }),
        ),
    } as never,
    { loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }) } as never,
    engine,
    { now: () => NOW } as never,
    { newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}` } as never,
    logger as never,
    // The owner of the base offer's source (OBE-153): none known unless a test gives the platform's reads.
    platform as never,
  );
  const upsell = () =>
    service.upsell({
      offerId: base.id,
      ...(combined.length === 0 ? {} : { body: { combineWithOfferIds: combined.map(({ id }) => id) } }),
    });
  return { service, upsell, insertUpsell, insertOffers, reusableUpsell, logger, asked };
}

/** A failing handler at `hook` of Price, which an upsell runs. */
const failingPriceHook = (hook: "pre-action" | "post-action"): HookBinding =>
  ({
    name: "failing handler",
    hook,
    action: "price",
    run: () => {
      throw new Error("a rule failed");
    },
  }) as unknown as HookBinding;

describe("the upsell capability (OBE-121)", () => {
  it("skips the upsell of a source without it: no adapter call, a no_upsell row without a request, no alternatives [OBE-121 AC1]", async () => {
    const fake = fakeSource("fake-no-upsell");
    fake.scriptCapabilities({ upsell: false }).scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
    const base = fakeBase(fake);
    const h = upsellHarness(base, [fake]);

    const result = await h.upsell();

    // No adapter call at all: neither the upsell's pure step nor its call, so no supplier_requests row is written.
    expect(fake.calls).toEqual([]);
    expect(h.reusableUpsell).not.toHaveBeenCalled();
    expect(h.insertOffers).not.toHaveBeenCalled();
    expect(h.insertUpsell).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({
        base_offer_id: base.id,
        amadeus_request: null,
        status: "no_upsell",
        result_count: 0,
        warnings: "[]",
        dictionaries: "{}",
        expires_at: base.searchExpiresAt,
      }),
    );
    // Today's no_upsell answer: an UpsellResult without alternatives, the base offer alone in the comparison.
    expect(result).toMatchObject({ baseOfferId: base.id, offerIds: [base.id], offers: [], cached: false });
    expect(result.comparison.columns.map(({ offerId }) => offerId)).toEqual([base.id]);
    expect(h.logger.info).toHaveBeenCalledWith(
      { upsellId: result.id, baseOfferId: base.id },
      "upsell.skipped",
    );
  });

  it("asks the declaration, never the supplier's name: the same source upsells once it declares upsell", async () => {
    const fake = fakeSource("fake-upsell");
    const alternatives = [fakeOffer(), fakeOffer()];
    fake.scriptUpsell({ outcome: "priced", offers: alternatives, warnings: [{ code: 1 }] });
    const base = fakeBase(fake);
    const h = upsellHarness(base, [fake]);

    const result = await h.upsell();

    const [prepared] = fake.callsOf("upsell.prepare");
    expect(prepared?.query.offers.map(({ id, supplierOfferRef }) => ({ id, supplierOfferRef }))).toEqual([
      { id: base.id, supplierOfferRef: base.amadeusOfferId },
    ]);
    const [sent] = fake.callsOf("upsell.send");
    expect(sent?.context).toMatchObject({ operation: "flights.upsell", searchId: SEARCH_ID });
    expect(h.insertUpsell).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({
        amadeus_request: JSON.stringify(sent?.request),
        status: "completed",
        result_count: 2,
        warnings: JSON.stringify([{ code: 1 }]),
      }),
    );
    // Stored under the base offer's source, each with the fake's payload and its rank.
    const [, source, rows] = h.insertOffers.mock.calls[0] ?? [];
    expect(source).toEqual({ supplier: fake.supplier, supplyId: null });
    expect(rows?.map((row) => [row["amadeus_offer_id"], row["position"], row["net_total"]])).toEqual(
      alternatives.map((offer, position) => [offer.supplierOfferRef, position, "400.00"]),
    );
    expect(result.offers).toHaveLength(2);
    expect(h.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ resultCount: 2 }),
      "upsell.completed",
    );
  });

  it("stores the upsold offers with the base offer's supply id [OBE-147 AC3]", async () => {
    const fake = fakeSource("fake-upsell-supply");
    fake.scriptUpsell({ outcome: "priced", offers: [fakeOffer(), fakeOffer()] });
    const supplyId = "sup_7K2M4P6R8T0V2X4Z";
    const h = upsellHarness(fakeBase(fake, fakeOffer(), supplyId), [fake]);

    await h.upsell();

    // The base offer's source, its supply id included: the id the search stored with it.
    expect(h.insertOffers).toHaveBeenCalledOnce();
    expect(h.insertOffers.mock.calls[0]?.[1]).toEqual({ supplier: fake.supplier, supplyId });
  });

  it("[OBE-153 AC2] stores the upsold offers of a Velexis source with their content type, an own source's as given", async () => {
    const supplyId = "sup_7K2M4P6R8T0V2X4Z";
    const sources = async (velexis: boolean) => {
      const fake = fakeSource(velexis ? "fake-upsell-velexis" : "fake-upsell-own");
      fake.scriptUpsell({
        outcome: "priced",
        offers: [fakeOffer({ source: "LTC" }), fakeOffer({ source: "NDC" }), fakeOffer({ source: "EAC" })],
      });
      const h = upsellHarness(
        fakeBase(fake, fakeOffer(), supplyId),
        [fake],
        [],
        {},
        ownerReads(supplyId, fake.supplier, velexis),
      );
      await h.upsell();
      return (h.insertOffers.mock.calls[0]?.[2] ?? []).map((row) => row["source"]);
    };
    expect(await sources(true)).toEqual(["OTHER", "NDC", "OTHER"]);
    expect(await sources(false)).toEqual(["LTC", "NDC", "EAC"]);
  });

  it("stores the price a post-action hook of Price left, with the source's payload [OBE-121 AC2]", async () => {
    const fake = fakeSource("fake-upsell-priced");
    const alternative = fakeOffer();
    fake.scriptUpsell({ outcome: "priced", offers: [alternative] });
    const adjust: HookBinding = {
      name: "adjust",
      hook: "post-action",
      action: "price",
      run: (input) => ({
        offers: input.offers.map((offer) => ({
          ...offer,
          price: { ...offer.price, total: "450.00", grandTotal: "450.00" },
        })),
      }),
    };
    const h = upsellHarness(fakeBase(fake), [fake], [adjust]);

    await h.upsell();

    const [, , rows] = h.insertOffers.mock.calls[0] ?? [];
    expect(rows?.map((row) => [row["net_total"], JSON.parse(String(row["payload"]))])).toEqual([
      ["450.00", fake.payloadOf(alternative)],
    ]);
  });

  it.each(["pre-action", "post-action"] as const)(
    "fails the upsell closed when a %s hook of Price fails, as Price does: 503 and nothing stored [OBE-121 AC2]",
    async (hook) => {
      const fake = fakeSource(`fake-closed-${hook}`);
      fake.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
      const h = upsellHarness(fakeBase(fake), [fake], [failingPriceHook(hook)]);

      await expect(h.upsell()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

      expect(fake.callsOf("upsell.send")).toHaveLength(hook === "pre-action" ? 0 : 1);
      expect(h.insertUpsell).not.toHaveBeenCalled();
      expect(h.insertOffers).not.toHaveBeenCalled();
    },
  );

  it("answers the source's error of an outcome other than priced, and stores nothing", async () => {
    const fake = fakeSource("fake-sold-out");
    const soldOut = new AppError("SOLD_OUT");
    fake.scriptUpsell({ outcome: "sold_out", error: soldOut });
    const h = upsellHarness(fakeBase(fake), [fake]);

    await expect(h.upsell()).rejects.toBe(soldOut);
    expect(h.insertUpsell).not.toHaveBeenCalled();
  });

  it("answers the problem of the source's request as before: 422 for offers it cannot combine, 400 at the field", async () => {
    const fake = fakeSource("fake-problem");
    fake.scriptUpsellPrepare({ kind: "problem", problem: { kind: "combination", message: "one at a time" } });
    const h = upsellHarness(fakeBase(fake), [fake]);
    await expect(h.upsell()).rejects.toMatchObject({
      code: "OFFER_COMBINATION_INVALID",
      message: "one at a time",
    });
    fake.scriptUpsellPrepare({
      kind: "problem",
      problem: { kind: "validation", path: "/payments/0/offerIds/0", code: "not_in_request", message: "no" },
    });
    await expect(h.upsell()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fieldErrors: [{ path: "/payments/0/offerIds/0", code: "not_in_request", message: "no" }],
    });
    expect(fake.callsOf("upsell.send")).toEqual([]);
    expect(h.insertUpsell).not.toHaveBeenCalled();
  });
});

describe("an upsell of offers of two supply sources (OBE-160)", () => {
  const OTHER_ID = "off_01JA4C8Q2H6K9M3P5S8U1W4Y7B";

  it("refuses a set of offers from two sources with 422 OFFER_COMBINATION_INVALID, different_source, before any adapter call [OBE-160]", async () => {
    // The base offer's source upsells (as Amadeus does); the offer combined with it is another source's, of the same
    // search and currency (a search holds the offers of both sources since OBE-160).
    const upselling = fakeSource("fake-upsell-base");
    upselling.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
    const other = fakeSource("fake-other-source");
    const otherOffer = fakeOffer();
    const combined = storedOffer(
      other.supplier,
      other.payloadOf(otherOffer),
      otherOffer.supplierOfferRef,
      OTHER_ID,
    );
    const base = fakeBase(upselling);
    const h = upsellHarness(base, [upselling, other], [], {}, NO_OWNERS, [combined]);

    const refused = await h.upsell().catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AppError);
    expect(refused).toMatchObject({
      code: "OFFER_COMBINATION_INVALID",
      message: "Only offers of the same supply source can be upsold together.",
      details: { offerIds: [base.id, OTHER_ID], reason: "different_source" },
    });
    // No adapter is called, neither the upsell's pure step nor its call, and nothing is stored or reused.
    expect(upselling.calls).toEqual([]);
    expect(other.calls).toEqual([]);
    expect(h.reusableUpsell).not.toHaveBeenCalled();
    expect(h.insertUpsell).not.toHaveBeenCalled();
    expect(h.insertOffers).not.toHaveBeenCalled();
  });

  it("refuses it before the capability is asked: a base offer of a source without upsell does not answer no_upsell [OBE-160]", async () => {
    const without = fakeSource("fake-no-upsell-base");
    without.scriptCapabilities({ upsell: false });
    const other = fakeSource("fake-upsell-other");
    const otherOffer = fakeOffer();
    const combined = storedOffer(
      other.supplier,
      other.payloadOf(otherOffer),
      otherOffer.supplierOfferRef,
      OTHER_ID,
    );
    const h = upsellHarness(fakeBase(without), [without, other], [], {}, NO_OWNERS, [combined]);

    await expect(h.upsell()).rejects.toMatchObject({
      code: "OFFER_COMBINATION_INVALID",
      details: { reason: "different_source" },
    });
    expect(without.calls).toEqual([]);
    expect(other.calls).toEqual([]);
    expect(h.insertUpsell).not.toHaveBeenCalled();
  });

  it("refuses offers of two searches first, as before: the same-search check comes before the source's", async () => {
    const upselling = fakeSource("fake-upsell-search");
    const other = fakeSource("fake-other-search");
    const otherOffer = fakeOffer();
    const combined = {
      ...storedOffer(other.supplier, other.payloadOf(otherOffer), otherOffer.supplierOfferRef, OTHER_ID),
      searchId: "srch_01JA4C8Q2H6K9M3P5S8U1W4Y7B",
    };
    const h = upsellHarness(fakeBase(upselling), [upselling, other], [], {}, NO_OWNERS, [combined]);

    await expect(h.upsell()).rejects.toMatchObject({
      code: "OFFER_COMBINATION_INVALID",
      message: "Only offers of the same search can be upsold together.",
    });
    expect(upselling.calls).toEqual([]);
  });

  it("upsells a set of one source's offers as before", async () => {
    const upselling = fakeSource("fake-upsell-same");
    upselling.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });
    const otherOffer = fakeOffer();
    const combined = storedOffer(
      upselling.supplier,
      upselling.payloadOf(otherOffer),
      otherOffer.supplierOfferRef,
      OTHER_ID,
    );
    const h = upsellHarness(fakeBase(upselling), [upselling], [], {}, NO_OWNERS, [combined]);

    const result = await h.upsell();

    expect(result.offers).toHaveLength(1);
    const [prepared] = upselling.callsOf("upsell.prepare");
    expect(prepared?.query.offers.map(({ id }) => id)).toEqual([BASE_ID, OTHER_ID]);
  });
});

describe("the warnings of an upsell answer (OBE-150)", () => {
  const SUPPLY_ID = "sup_01JA4CG3S8W1Z4C7F0H3M6P9T2";
  const warning = { title: "FARES UPDATED", code: 4926, detail: "The fares were read again." };

  /** Upsells a base offer stored with SUPPLY_ID, the source answering `warning`, in `scope`. */
  async function upsellWithWarning(supply: {
    readonly scope?: "customer" | "console";
    readonly velexis: boolean;
  }) {
    const fake = fakeSource("fake-upsell-warnings");
    fake.scriptUpsell({ outcome: "priced", offers: [fakeOffer(), fakeOffer()], warnings: [warning] });
    const h = upsellHarness(fakeBase(fake, fakeOffer(), SUPPLY_ID), [fake], [], {
      ...(supply.scope === undefined ? {} : { scope: supply.scope }),
      ...(supply.velexis ? { velexisSupplyId: SUPPLY_ID } : {}),
    });
    const result = await h.upsell();
    // The upsell still stores the supplier's warnings as they came: only the answer leaves them out.
    expect(h.insertUpsell).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({ warnings: JSON.stringify([warning]) }),
    );
    return { result, asked: h.asked };
  }

  it("answers none of the supplier's warnings in customer scope when the base offer's source is one Velexis supplies [OBE-150 AC1]", async () => {
    const { result, asked } = await upsellWithWarning({ velexis: true });

    expect(result.warnings).toEqual([]);
    // Decided by the base offer's source, the source the upsell went to (OBE-121).
    expect(asked).toContainEqual(expect.objectContaining({ id: BASE_ID, supplyId: SUPPLY_ID }));
  });

  // OBE-152 (ruling T, class 2): the second expectation was the console scope's `[warning]` for a Velexis base offer
  // ("and in console scope (OBE-152's)"); since OBE-152 console scope answers none either.
  it("answers the supplier's warnings as before for an own source, and none in console scope either since OBE-152 [OBE-150 AC3] [OBE-152 AC1]", async () => {
    expect((await upsellWithWarning({ velexis: false })).result.warnings).toEqual([warning]);
    expect((await upsellWithWarning({ scope: "console", velexis: true })).result.warnings).toEqual([]);
  });

  it("[OBE-152 AC3] answers an own source's warnings in console scope as before", async () => {
    expect((await upsellWithWarning({ scope: "console", velexis: false })).result.warnings).toEqual([
      warning,
    ]);
  });
});

describe("the offers of an upsell answer", () => {
  /** The Amadeus adapter on a client double whose Branded Fares Upsell answers one offer, and its call. */
  function amadeusSource() {
    const upsellAirOffers = vi.fn(() =>
      Promise.resolve({
        body: { data: [amadeusOffer("1", "IB3436")] },
        call: { supplierRequestId: null, durationMs: 1 },
      }),
    );
    return { adapter: new AmadeusAdapter({ upsellAirOffers } as never), upsellAirOffers };
  }

  it("reads an upsell answer only with the adapter of the base offer's source, and refuses a source without one [OBE-118 AC1]", async () => {
    const amadeus = amadeusSource();
    const fake = fakeSource("fake-reader");
    fake.scriptUpsell({ outcome: "priced", offers: [fakeOffer()] });

    // An Amadeus base offer: the Amadeus adapter reads the Amadeus answer, and the fake is never asked.
    const amadeusBase = storedOffer("amadeus", amadeusOffer("2", "IB3436"), "2");
    const fromAmadeus = await upsellHarness(amadeusBase, [amadeus.adapter, fake]).upsell();
    expect(amadeus.upsellAirOffers).toHaveBeenCalledOnce();
    expect(fake.calls).toEqual([]);
    expect(fromAmadeus.offers).toHaveLength(1);

    // The fake supplier's base offer: its own adapter answers, and no Amadeus answer is read for it.
    const fromFake = await upsellHarness(fakeBase(fake), [amadeus.adapter, fake]).upsell();
    expect(amadeus.upsellAirOffers).toHaveBeenCalledOnce();
    expect(fake.callsOf("upsell.send")).toHaveLength(1);
    expect(fromFake.offers).toHaveLength(1);

    // A source without an adapter is refused before any call, and nothing is stored (unknown-source-refused).
    const h = upsellHarness(fakeBase(fake), [amadeus.adapter]);
    await expect(h.upsell()).rejects.toBeInstanceOf(UnknownSourceError);
    expect(amadeus.upsellAirOffers).toHaveBeenCalledOnce();
    expect(fake.callsOf("upsell.send")).toHaveLength(1);
    expect(h.insertUpsell).not.toHaveBeenCalled();
  });
});
