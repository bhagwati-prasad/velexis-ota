// Unit tests of the two offer steps of SearchesService (OBE-118): `page` reads each stored offer of a page through the
// reader of its row's supplier. Both are private steps; the tests call them directly with fakes of the services they
// use, because no other unit reaches them without a database. 2026-11-29 (OBE-115): `complete` no longer reads an
// Amadeus answer (the Amadeus adapter's search call reads its own answer with its reader, src/supply/adapters/amadeus/
// search-call.ts), so its test of the Amadeus reader's guard gave way to a test of what it does now: it stores the
// engine's merged offers, each under the source that answered it, and one `flight_search_sources` row per source. The
// single-flight hash of a fixed request is pinned too (OBE-115 step 4).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { FAKE_SUPPLIER, fakeOffer } from "../../test/supply/fake-adapter";
import { APP_DIR } from "../config";
import { buildAmadeusSearch } from "../supply/adapters/amadeus/search-request";
import type { SearchAnswer } from "../supply/engine";
import type { SupplySource } from "../supply/registry/supply-registry";
import type { RequestTenant } from "../tenancy/tenant-context";
import { parseSearchDefaults, type FlightSearchCreateRequest, type OfferScope } from "./offers.mapper";
import type { ListedOffer, SearchRow, SearchSourceRecord } from "./searches.repository";
import { SearchesService, singleFlightHashOf } from "./searches.service";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures");

/** The `body` of the stub's recorded Flight Offers Search answer: five one-way offers in EUR. */
const SEARCH_ANSWER = (
  JSON.parse(readFileSync(join(FIXTURES, "flight-offers-search/success.json"), "utf8")) as {
    body: { data: unknown[] };
  }
).body;
const NOW = new Date("2027-01-01T10:00:00.000Z");
/** The platform's reads of a source's owner when no source is known: every owner is `null` (OBE-153). */
const NO_OWNERS = {
  supplySourceOfId: () => Promise.resolve(null),
  supplySource: () => Promise.resolve(null),
};

/** The private steps under test, as the service holds them. */
interface Steps {
  complete(
    tenant: RequestTenant,
    searchId: string,
    prepared: unknown,
    answer: Extract<SearchAnswer, { kind: "searched" }>,
  ): Promise<void>;
  page(trx: unknown, search: SearchRow, scope: OfferScope, options: unknown): Promise<unknown>;
}

function searches(
  fakes: { repository?: object; tx?: object; rules?: object; platform?: object } = {},
): Steps {
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let next = 0;
  const service = new SearchesService(
    (fakes.tx ?? {}) as never,
    {} as never,
    {} as never,
    (fakes.repository ?? {}) as never,
    (fakes.rules ?? {}) as never,
    {} as never,
    { now: () => NOW } as never,
    { newId: (prefix: string) => `${prefix}_${String((next += 1)).padStart(26, "0")}` } as never,
    {} as never,
    logger as never,
    // The owners of the sources (OBE-153): none known unless a test gives the platform's reads.
    (fakes.platform ?? NO_OWNERS) as never,
  );
  return service as unknown as Steps;
}

const TENANT = {
  tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  key: "alpha",
  schemaName: "tenant_alpha",
  environment: "test",
  requestId: "req-1",
} as unknown as RequestTenant;

const SEARCH = {
  id: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
  dictionaries: {},
  highlights: null,
} as unknown as SearchRow;

/** A stored offer of the search: the first recorded Amadeus offer, stored under `supplier`. */
function listed(supplier: string): ListedOffer {
  return {
    id: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A",
    searchId: SEARCH.id,
    supplier,
    source: "GDS",
    payload: SEARCH_ANSWER.data[0],
    currency: "EUR",
    netTotal: "100.00",
    markupAmount: "0.00",
    sellingTotal: "100.00",
    markupRuleId: null,
    markupRuleName: null,
    expiresAt: new Date("2027-01-01T10:20:00.000Z"),
    createdAt: NOW,
    bestScore: null,
    totalDurationMinutes: 120,
    firstDepartureLocal: "2027-01-15T07:15:00",
    lastArrivalLocal: "2027-01-15T09:15:00",
  };
}

const PAGE_OPTIONS = {
  filters: {},
  sort: "price",
  view: "full",
  limit: 10,
  after: undefined,
  fingerprint: "fingerprint",
  minorUnits: 2,
};

describe("a page of stored offers", () => {
  it("reads each row through the reader of its supplier, and refuses a row of the fake supplier [OBE-118 AC1]", async () => {
    const page = (supplier: string): Promise<unknown> =>
      searches({ repository: { listOffers: vi.fn(() => Promise.resolve([listed(supplier)])) } }).page(
        {},
        SEARCH,
        "customer",
        PAGE_OPTIONS,
      );
    await expect(page("amadeus")).resolves.toMatchObject({ nextCursor: null });
    // The fake's row holds an Amadeus payload that the Amadeus reader would read: only the dispatch refuses it.
    await expect(page(FAKE_SUPPLIER)).rejects.toThrow('no offer reader reads the supplier "fake"');
  });
});

/** A source of the engine's answer, without a supply id unless `supplyId` names one (OBE-147). */
function source(supplier: string, supplyId: string | null = null): SupplySource {
  return Object.freeze({
    supplier,
    supplyId,
    tenantId: TENANT.tenantId,
    environment: "test",
    connectionId: `sc_${supplier}`,
  });
}

describe("the offers of a search answer", () => {
  it("stores each offer under the source that answered it, and one flight_search_sources row per source [OBE-115]", async () => {
    const a = source(FAKE_SUPPLIER);
    const b = source("fake-b");
    const c = source("fake-c");
    const offerA = fakeOffer();
    const offerB = fakeOffer();
    const call = { supplierRequestId: null, durationMs: 7 };
    const answer: Extract<SearchAnswer, { kind: "searched" }> = {
      kind: "searched",
      sources: [
        {
          source: a,
          outcome: "ok",
          offers: [{ payload: { a: 1 }, offer: offerA, position: 3 }],
          unreadable: 1,
          cityOfAirport: {},
          call,
          dropped: 0,
          elapsedMs: 9,
          dictionaries: { carriers: { ZZ: "Zed Air" } },
          warnings: [{ title: "A" }],
          // Another source's offer is never named by this source's combinations, even by its reference.
          oneWayCombinations: [
            {
              originDestinationId: "1",
              offerRefs: [offerA.supplierOfferRef, offerB.supplierOfferRef, "gone"],
            },
          ],
        },
        {
          source: b,
          outcome: "ok",
          offers: [{ payload: { b: 1 }, offer: offerB }],
          unreadable: 0,
          cityOfAirport: {},
          call: { supplierRequestId: null, durationMs: 11 },
          dropped: 1,
          elapsedMs: 12,
        },
        {
          source: c,
          outcome: "timed_out",
          error: new AppError("SUPPLIER_TIMEOUT"),
          call: null,
          elapsedMs: 30,
        },
      ],
      offers: [
        { payload: { a: 1 }, offer: offerA, position: 3, source: a },
        { payload: { b: 1 }, offer: offerB, source: b },
      ],
    };
    const insertOffers = vi.fn((..._args: unknown[]) => Promise.resolve());
    const insertSearchSources = vi.fn((..._args: unknown[]) => Promise.resolve());
    const completeSearch = vi.fn((..._args: unknown[]) => Promise.resolve());
    const none = () => Promise.resolve([]);
    await searches({
      tx: { run: (work: (trx: unknown) => Promise<unknown>) => work({}) },
      rules: { loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }) },
      repository: {
        airports: none,
        cities: none,
        airlines: none,
        aircraft: none,
        currencies: none,
        insertOffers,
        insertSearchSources,
        completeSearch,
      },
    }).complete(
      TENANT,
      SEARCH.id,
      { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2, channel: "storefront" },
      answer,
    );

    // One insert per source, each with its own supplier: no offer is stored under another source.
    expect(
      insertOffers.mock.calls.map(([, ref, rows]) => [
        ref,
        (rows as Array<{ payload: string }>).map((row) => row.payload),
      ]),
    ).toEqual([
      [{ supplier: FAKE_SUPPLIER, supplyId: null }, [JSON.stringify({ a: 1 })]],
      [{ supplier: "fake-b", supplyId: null }, [JSON.stringify({ b: 1 })]],
    ]);
    const [stored] = (insertOffers.mock.calls[0]?.[2] ?? []) as Array<{
      id: string;
      position: number | null;
    }>;
    expect(stored?.position).toBe(3);
    expect((insertOffers.mock.calls[1]?.[2] as Array<{ position: number | null }>)[0]?.position).toBeNull();
    const records = insertSearchSources.mock.calls[0]?.[2] as SearchSourceRecord[];
    expect(records.map(({ id: _id, ...record }) => record)).toEqual([
      {
        source: { supplier: FAKE_SUPPLIER, supplyId: null },
        outcome: "ok",
        skipReason: null,
        offersReceived: 2,
        offersKept: 1,
        offersDropped: 1,
        durationMs: 9,
      },
      {
        source: { supplier: "fake-b", supplyId: null },
        outcome: "ok",
        skipReason: null,
        offersReceived: 2,
        offersKept: 1,
        offersDropped: 1,
        durationMs: 12,
      },
      {
        source: { supplier: "fake-c", supplyId: null },
        outcome: "timed_out",
        skipReason: null,
        offersReceived: 0,
        offersKept: 0,
        offersDropped: 0,
        durationMs: 30,
      },
    ]);
    expect(completeSearch.mock.calls[0]?.[2]).toMatchObject({
      resultCount: 2,
      dictionaries: { carriers: { ZZ: "Zed Air" } },
      warnings: [{ title: "A" }],
      oneWayCombinations: [{ originDestinationId: "1", offerIds: [stored?.id] }],
      // The longest call of the sources that answered.
      durationMs: 11,
    });
  });
});

describe("the supply ids of a search answer (OBE-147)", () => {
  it("[OBE-147 AC3] stores each offer and each flight_search_sources row, a skipped source's included, with the supply id of its source", async () => {
    const a = source(FAKE_SUPPLIER, "sup_7K2M4P6R8T0V2X4Z");
    const b = source("fake-b", "sup_8M3N5Q7S9U1W3Y5A");
    const offer = fakeOffer();
    const answer: Extract<SearchAnswer, { kind: "searched" }> = {
      kind: "searched",
      sources: [
        {
          source: a,
          outcome: "ok",
          offers: [{ payload: { a: 1 }, offer }],
          unreadable: 0,
          cityOfAirport: {},
          call: { supplierRequestId: null, durationMs: 5 },
          dropped: 0,
          elapsedMs: 6,
        },
        { source: b, outcome: "skipped", reason: "currency" },
      ],
      offers: [{ payload: { a: 1 }, offer, source: a }],
    };
    const insertOffers = vi.fn((..._args: unknown[]) => Promise.resolve());
    const insertSearchSources = vi.fn((..._args: unknown[]) => Promise.resolve());
    const none = () => Promise.resolve([]);
    await searches({
      tx: { run: (work: (trx: unknown) => Promise<unknown>) => work({}) },
      rules: { loadActiveRules: () => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] }) },
      repository: {
        airports: none,
        cities: none,
        airlines: none,
        aircraft: none,
        currencies: none,
        insertOffers,
        insertSearchSources,
        completeSearch: vi.fn(() => Promise.resolve()),
      },
    }).complete(
      TENANT,
      SEARCH.id,
      { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2, channel: "storefront" },
      answer,
    );

    expect(insertOffers.mock.calls.map(([, ref]) => ref)).toEqual([
      { supplier: FAKE_SUPPLIER, supplyId: "sup_7K2M4P6R8T0V2X4Z" },
    ]);
    const records = insertSearchSources.mock.calls[0]?.[2] as SearchSourceRecord[];
    expect(records.map(({ source: ref, outcome }) => ({ ref, outcome }))).toEqual([
      { ref: { supplier: FAKE_SUPPLIER, supplyId: "sup_7K2M4P6R8T0V2X4Z" }, outcome: "ok" },
      { ref: { supplier: "fake-b", supplyId: "sup_8M3N5Q7S9U1W3Y5A" }, outcome: "skipped" },
    ]);
  });
});

describe("the content type of a search's offers (OBE-153)", () => {
  const VELEXIS_ID = "sup_7K2M4P6R8T0V2X4Z";
  const OWN_ID = "sup_8M3N5Q7S9U1W3Y5A";
  /** The platform's reads: one Velexis source and one source of the OTA's own, both of the fake supplier. */
  const platform = (calls: string[] = []) => ({
    supplySourceOfId: (supplyId: string) => {
      calls.push(supplyId);
      const sourceId = { [VELEXIS_ID]: "src_velexis", [OWN_ID]: "src_own" }[supplyId];
      return Promise.resolve(
        sourceId === undefined ? null : { supplyId, supplySourceId: sourceId, current: true },
      );
    },
    supplySource: (sourceId: string) =>
      Promise.resolve({
        id: sourceId,
        supplier: FAKE_SUPPLIER,
        environment: "test",
        credentialSource: sourceId === "src_velexis" ? "velexis" : "tenant",
        tenantId: sourceId === "src_velexis" ? null : TENANT.tenantId,
        salesStop: null,
        supplyId: null,
        supplierAccountId: null,
      }),
  });
  /** A markup rule as the rules repository loads it. */
  const rule = (id: string, scope: object, priority: number, isDefault = false) => ({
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
    isDefault,
    isActive: true,
    activeFrom: null,
    activeUntil: null,
  });
  const VALUES = ["GDS", "NDC", "LTC", "PYTON", "EAC"] as const;

  /** Completes a search whose two sources answer one offer of each of Amadeus's five values; answers the inserts. */
  function complete(reads: object) {
    const velexis = source(FAKE_SUPPLIER, VELEXIS_ID);
    const own = source(FAKE_SUPPLIER, OWN_ID);
    const answered = (from: SupplySource) =>
      VALUES.map((value) => ({ payload: { value }, offer: fakeOffer({ source: value }), source: from }));
    const offers = [...answered(velexis), ...answered(own)];
    const answer: Extract<SearchAnswer, { kind: "searched" }> = {
      kind: "searched",
      sources: [velexis, own].map((from) => ({
        source: from,
        outcome: "ok" as const,
        offers: offers.filter((offer) => offer.source === from),
        unreadable: 0,
        cityOfAirport: {},
        call: { supplierRequestId: null, durationMs: 5 },
        dropped: 0,
        elapsedMs: 6,
      })),
      offers,
    };
    const insertOffers = vi.fn((..._args: unknown[]) => Promise.resolve());
    const run = vi.fn((work: (trx: unknown) => Promise<unknown>) => work({}));
    const none = () => Promise.resolve([]);
    const completed = searches({
      tx: { run },
      rules: {
        loadActiveRules: () =>
          Promise.resolve({
            markupRules: [
              rule("mkp_other", { sources: ["OTHER"] }, 10),
              rule("mkp_ltc", { sources: ["LTC"] }, 20),
              rule("mkp_default", {}, 1000, true),
            ],
            feeRules: [],
            invalidRules: [],
          }),
      },
      repository: {
        airports: none,
        cities: none,
        airlines: none,
        aircraft: none,
        currencies: none,
        insertOffers,
        insertSearchSources: vi.fn(() => Promise.resolve()),
        completeSearch: vi.fn(() => Promise.resolve()),
      },
      platform: reads,
    }).complete(
      TENANT,
      SEARCH.id,
      { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2, channel: "storefront" },
      answer,
    );
    return { completed, insertOffers, run };
  }

  it("[OBE-153 AC2] stores and prices a Velexis source's offers as GDS, NDC or OTHER, and an own source's as its supplier's value", async () => {
    const calls: string[] = [];
    const { completed, insertOffers } = complete(platform(calls));
    await completed;

    const stored = insertOffers.mock.calls.map(([, ref, rows]) => [
      (ref as { supplyId: string }).supplyId,
      (rows as Array<{ payload: string; source: string; markup_rule_id: string | null }>).map((row) => [
        (JSON.parse(row.payload) as { value: string }).value,
        row.source,
        row.markup_rule_id,
      ]),
    ]);
    expect(stored).toEqual([
      [
        VELEXIS_ID,
        [
          ["GDS", "GDS", "mkp_default"],
          ["NDC", "NDC", "mkp_default"],
          // Amadeus's own names are never stored for a Velexis source, and the matcher sees the stored value.
          ["LTC", "OTHER", "mkp_other"],
          ["PYTON", "OTHER", "mkp_other"],
          ["EAC", "OTHER", "mkp_other"],
        ],
      ],
      [
        OWN_ID,
        [
          ["GDS", "GDS", "mkp_default"],
          ["NDC", "NDC", "mkp_default"],
          ["LTC", "LTC", "mkp_ltc"],
          ["PYTON", "PYTON", "mkp_default"],
          ["EAC", "EAC", "mkp_default"],
        ],
      ],
    ]);
    // Each source's owner is read once, through its supply id (OBE-148's helper).
    expect(calls).toEqual([VELEXIS_ID, OWN_ID]);
  });

  it("[OBE-153] reads the owners before the offers' transaction, and stores nothing when a read fails", async () => {
    const failing = {
      supplySourceOfId: () => Promise.reject(new AppError("SERVICE_UNAVAILABLE")),
      supplySource: () => Promise.resolve(null),
    };
    const { completed, insertOffers, run } = complete(failing);
    await expect(completed).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(run).not.toHaveBeenCalled();
    expect(insertOffers).not.toHaveBeenCalled();
  });

  it("[OBE-153] gives the offers of a source whose owner cannot be told the Velexis mapping", async () => {
    const { completed, insertOffers } = complete(NO_OWNERS);
    await completed;
    const sources = insertOffers.mock.calls.flatMap(([, , rows]) =>
      (rows as Array<{ source: string }>).map((row) => row.source),
    );
    expect(sources).toEqual([
      "GDS",
      "NDC",
      "OTHER",
      "OTHER",
      "OTHER",
      "GDS",
      "NDC",
      "OTHER",
      "OTHER",
      "OTHER",
    ]);
  });
});

describe("the single-flight key [OBE-115]", () => {
  it("covers the same value as before the engine for a fixed request, so the Redis key does not change", () => {
    const simple = {
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: "2027-01-15",
      adults: 1,
    } as FlightSearchCreateRequest;
    const advanced = {
      mode: "advanced",
      query: {
        originDestinations: [
          {
            id: "1",
            originLocationCode: "MAD",
            destinationLocationCode: "PAR",
            departureDateTimeRange: { date: "2027-01-15" },
          },
        ],
        travelers: [{ id: "1", travelerType: "ADULT" }],
        sources: ["GDS"],
      },
    } as FlightSearchCreateRequest;
    const prepared = (request: FlightSearchCreateRequest, scope: OfferScope) => [
      {
        kind: "prepared" as const,
        request: buildAmadeusSearch(request, "EUR", parseSearchDefaults({}), scope),
      },
    ];
    // The hashes of the code before OBE-115 (sha256 of `canonicalJson({ amadeus, channel, customerId })`).
    expect(singleFlightHashOf(prepared(simple, "customer"), "storefront", null)).toBe(
      "bf27dfa14a87617bf5ed4cc8f7375c43bb30261929b63b2bbc2adc32c68fa622",
    );
    expect(
      singleFlightHashOf(prepared(advanced, "console"), "console", "cus_01JA4C8Q0D5N7R2T6V9X3Z1B4F"),
    ).toBe("abb050c397ffadc60d2978422dbe1541e58bf167c2f908318c7fb2483c0de089");
    // Two sources, one of them skipped: another value, which covers both.
    const two = [...prepared(simple, "customer"), { kind: "skipped" as const, reason: "currency" as const }];
    expect(singleFlightHashOf(two, "storefront", null)).not.toBe(
      "bf27dfa14a87617bf5ed4cc8f7375c43bb30261929b63b2bbc2adc32c68fa622",
    );
  });
});
