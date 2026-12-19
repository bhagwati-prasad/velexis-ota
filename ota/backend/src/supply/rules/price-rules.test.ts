// The price rules (OBE-192 steps 1, 2 and 4) against a fake rules reader, a fake platform cache and the fake adapter:
// no price changes until a Velexis rule with the effect "adjust the price" matches an offer of a Velexis source; then
// the first matching rule by priority, then id, that applies to the offer adjusts its fare (no stacking), as a
// percentage of `price.total` or a fixed amount in the offer's currency, rounded half-up to the minor unit and floored,
// added to `base`, `total` and `grandTotal` alone; the result names the rule, which the engine answers beside the offer
// with the source's own `grandTotal`. A Velexis rule touches Velexis sources only (`rule-ownership`), the handler runs at
// the post-action points of Search and Price alone (so for flights.price, the re-price, the upsell and the extras
// catalogue, and not for the two loads), never on a money or servicing action, and the expected debit a source paid from
// a supplier balance answers passes through unchanged. The same against PostgreSQL, Redis and the stubs is in
// test/integration/supply/supply-net-leak.int.test.ts.
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import {
  FAKE_BALANCE_TICKETING,
  FakeAdapter,
  fakeCallContext,
  fakeOffer,
} from "../../../test/supply/fake-adapter";
import type { Clock } from "../../common/clock";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplySource } from "../../tenancy/platform-read.types";
import { ACTION_POLICIES, BOOKING_ACTIONS, HOOKS } from "../engine/actions";
import { checkPricePostAction, checkSearchPostAction, readOnlyCopy } from "../engine/checks";
import {
  checkBindings,
  type HookBinding,
  type HookSource,
  type PricePostActionInput,
  type PriceRequestView,
  type SearchPostActionInput,
} from "../engine/hooks";
import type { SourceDirectory } from "../engine/routing";
import { HOOK_FAILED_EVENT, SupplyEngine } from "../engine/supply-engine";
import {
  SUPPLY_ACTIONS,
  type NeutralOffer,
  type NeutralPrice,
  type PriceQuery,
  type SearchQuery,
  type UpsellQuery,
} from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import { CarrierRules, PRICED_OFFER_LOADS } from "./carrier-rules";
import { PRICE_RULES, PriceRules, priceAdjustmentOf } from "./price-rules";
import type { SupplyConditions, SupplyEffect, SupplyRule } from "./supply-rules.types";
import type { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const NOW = new Date("2026-12-19T10:00:00Z");
const RULE_1 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
const RULE_2 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
const RULE_3 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N3";
/** Velexis's PKFare source (test), its current and an old supply id. */
const VELEXIS_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9A", supplyId: "sup_7K3QX9M2V8TB4N6H" };
const OLD_P = "sup_2M4N6P8R0T2V4X6Z";
/** Velexis's Amadeus source (test). */
const VELEXIS_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9B", supplyId: "sup_9ABCDEFGHJKMNPQR" };
/** The OTA's own Amadeus account (test). */
const OWN_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9C", supplyId: "sup_3HJKMNPQRSTVWXYZ" };
/** Words of a rule's content that must never reach a log line or an answer. */
const CONTENT = ["adjust_price", RULE_1, "percentage"];

const platformSource = (
  id: string,
  supplier: string,
  supplyId: string | null,
  overrides: Partial<PlatformSupplySource> = {},
): PlatformSupplySource =>
  Object.freeze({
    id,
    supplier,
    environment: "test" as const,
    credentialSource: "velexis" as const,
    tenantId: null,
    salesStop: null,
    supplyId,
    supplierAccountId: null,
    ...overrides,
  });

const SOURCES: Readonly<Record<string, PlatformSupplySource>> = {
  [VELEXIS_P.sourceId]: platformSource(VELEXIS_P.sourceId, "pkfare", VELEXIS_P.supplyId),
  [VELEXIS_A.sourceId]: platformSource(VELEXIS_A.sourceId, "amadeus", VELEXIS_A.supplyId),
  [OWN_A.sourceId]: platformSource(OWN_A.sourceId, "amadeus", OWN_A.supplyId, {
    credentialSource: "tenant",
    tenantId: TENANT,
  }),
};

/** Which source each supply id names (current or old). */
const IDS: Readonly<Record<string, string>> = {
  [VELEXIS_P.supplyId]: VELEXIS_P.sourceId,
  [OLD_P]: VELEXIS_P.sourceId,
  [VELEXIS_A.supplyId]: VELEXIS_A.sourceId,
  [OWN_A.supplyId]: OWN_A.sourceId,
};

const hookSource = (supplier: string, supplyId: string | null): HookSource =>
  Object.freeze({ supplier, supplyId });

const P = hookSource("pkfare", VELEXIS_P.supplyId);
const A = hookSource("amadeus", VELEXIS_A.supplyId);
const OWN = hookSource("amadeus", OWN_A.supplyId);

/** A parsed post-action rule that adjusts the price by `percentage` (or by `amount` in `currency`). */
const adjust = (
  id: string,
  conditions: SupplyConditions,
  value: string | { readonly amount: string; readonly currency: string },
  overrides: Partial<Omit<SupplyRule, "id" | "conditions" | "effect">> = {},
): SupplyRule =>
  Object.freeze({
    id,
    version: 1,
    hook: "post-action",
    conditions,
    effect: (typeof value === "string"
      ? { kind: "adjust_price", percentage: value, amount: null }
      : { kind: "adjust_price", percentage: null, amount: value }) as SupplyEffect,
    priority: 10,
    activeFrom: null,
    activeUntil: null,
    ...overrides,
  });

/**
 * An offer validated and marketed by `carrier`, MAD to ORY on 2027-01-15, with the net price `price` (EUR by default:
 * total 98.47 of which base 56.00, no fee, grandTotal 98.47).
 */
function flight(carrier: string, price: Partial<NeutralPrice> = {}): NeutralOffer {
  const base = fakeOffer();
  const [itinerary] = base.itineraries;
  const [segment] = itinerary?.segments ?? [];
  if (itinerary === undefined || segment === undefined) {
    throw new Error("fakeOffer has a segment");
  }
  return {
    ...base,
    validatingAirlineCodes: [carrier],
    itineraries: [
      {
        ...itinerary,
        segments: [
          {
            ...segment,
            carrierCode: carrier,
            departure: { ...segment.departure, iataCode: "MAD", at: "2027-01-15T07:00:00" },
            arrival: { ...segment.arrival, iataCode: "ORY", at: "2027-01-15T09:00:00" },
          },
        ],
      },
    ],
    price: { currency: "EUR", total: "98.47", base: "56.00", grandTotal: "98.47", fees: [], ...price },
  };
}

const SIMPLE: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: "2027-01-15",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
  minorUnits: 2,
};

function harness(rules: readonly SupplyRule[]) {
  const reader = { rules: vi.fn(() => Promise.resolve(Object.freeze({ rules, refused: [] }))) };
  const cache = {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        IDS[supplyId] === undefined
          ? null
          : { supplyId, supplySourceId: IDS[supplyId], current: supplyId !== OLD_P },
      ),
    ),
    supplySource: vi.fn((id: string) => Promise.resolve(SOURCES[id] ?? null)),
  };
  const clock = { now: vi.fn(() => new Date(NOW)) };
  const prices = new PriceRules(
    reader as unknown as VelexisSupplyRulesReader,
    cache as unknown as PlatformCache,
    clock as unknown as Clock,
  );
  return { prices, reader, cache, clock };
}

const call = (operation: string) =>
  Object.freeze({ tenantId: TENANT, environment: "test" as const, operation, requestId: "req_rules" });

/** Search's post-action input as the engine builds it: frozen, the offers read-only copies. */
function searchInput(
  source: HookSource,
  offers: readonly NeutralOffer[],
  query: SearchQuery = SIMPLE,
): SearchPostActionInput {
  return Object.freeze({
    call: call("flights.search"),
    query: readOnlyCopy(query),
    source,
    offers: Object.freeze(offers.map((offer) => readOnlyCopy(offer))),
  });
}

/** Price's post-action input as the engine builds it, its request in EUR with 2 minor units unless said otherwise. */
function priceInput(
  source: HookSource,
  offers: readonly NeutralOffer[],
  operation = "flights.price",
  minorUnits: number | undefined = 2,
): PricePostActionInput {
  return Object.freeze({
    call: call(operation),
    source,
    query: readOnlyCopy({
      offers: offers.map((offer, index) => ({
        id: `off_${index}`,
        supplierOfferRef: offer.supplierOfferRef,
        travelerIds: ["1"],
        currency: offer.price.currency,
      })),
      body: {},
      include: [],
      forceClass: false,
      ...(minorUnits === undefined ? {} : { minorUnits }),
    }) as PriceRequestView,
    offers: Object.freeze(offers.map((offer) => readOnlyCopy(offer))),
  });
}

/** The `price` of each offer of a result, or `undefined` for no change. */
function pricesOf(result: Awaited<ReturnType<PriceRules["onSearch"]>>): NeutralPrice[] | undefined {
  return result?.offers.map(({ price }) => price as NeutralPrice);
}

describe("the amount of a rule (priceAdjustmentOf)", () => {
  const price: NeutralPrice = {
    currency: "EUR",
    total: "98.47",
    base: "56.00",
    grandTotal: "120.47",
    fees: [],
  };
  const rule = (value: string | { amount: string; currency: string }) => adjust(RULE_1, {}, value);

  it("[OBE-192 AC2] a percentage of the fare's total (not of grandTotal, which holds the extras), half-up to the minor unit", () => {
    // 987.6543 % of 98.47 is 972.5432... → 972.54 (the prep's trial).
    expect(priceAdjustmentOf(rule("987.6543"), price, 2)?.toFixed()).toBe("972.54");
    // 10 % of 98.47 is 9.847 → 9.85; with no minor unit, 10.
    expect(priceAdjustmentOf(rule("10"), price, 2)?.toFixed()).toBe("9.85");
    expect(priceAdjustmentOf(rule("10"), price, 0)?.toFixed()).toBe("10");
    // A tie rounds away from zero, either sign: 0.5 % of 98.47 is 0.49235 → 0.49; 5 % of 0.1 is 0.005 → 0.01.
    expect(priceAdjustmentOf(rule("0.5"), price, 2)?.toFixed()).toBe("0.49");
    const tenCents = { ...price, total: "0.10", base: "0.10", grandTotal: "0.10" };
    expect(priceAdjustmentOf(rule("5"), tenCents, 2)?.toFixed()).toBe("0.01");
    expect(priceAdjustmentOf(rule("-5"), tenCents, 2)?.toFixed()).toBe("-0.01");
  });

  it("[OBE-192 AC2] a fixed amount in the price's currency, rounded to the minor unit; in another currency the rule does not apply", () => {
    expect(priceAdjustmentOf(rule({ amount: "12.3456", currency: "EUR" }), price, 2)?.toFixed()).toBe(
      "12.35",
    );
    expect(priceAdjustmentOf(rule({ amount: "-7", currency: "EUR" }), price, 2)?.toFixed()).toBe("-7");
    expect(priceAdjustmentOf(rule({ amount: "12", currency: "USD" }), price, 2)).toBeUndefined();
  });

  it("[OBE-192 AC2] is floored so that no amount of the price goes below 0: never below minus the smallest of base, total and grandTotal", () => {
    expect(priceAdjustmentOf(rule("-100"), price, 2)?.toFixed()).toBe("-56");
    expect(priceAdjustmentOf(rule({ amount: "-1000", currency: "EUR" }), price, 2)?.toFixed()).toBe("-56");
    expect(priceAdjustmentOf(rule({ amount: "-55.99", currency: "EUR" }), price, 2)?.toFixed()).toBe(
      "-55.99",
    );
  });

  it("another effect is no adjustment", () => {
    const block = { ...rule("5"), effect: { kind: "block_carrier" } as SupplyEffect };
    expect(priceAdjustmentOf(block, price, 2)).toBeUndefined();
  });
});

describe("on Search, a price rule adjusts the fare of a Velexis source's offers (OBE-192 steps 1 and 2)", () => {
  it("[OBE-192 AC2] adds the adjustment to base, total and grandTotal of each matching offer, names the rule, and leaves every other member and offer as it was", async () => {
    const offers = [flight("IB"), flight("UX"), flight("IB", { grandTotal: "110.47" })];
    const { prices, reader } = harness([adjust(RULE_1, { carriers: ["IB"] }, "987.6543", { version: 3 })]);
    const given = searchInput(P, offers);
    const result = await prices.onSearch(given);

    expect(pricesOf(result)).toEqual([
      { currency: "EUR", total: "1071.01", base: "1028.54", grandTotal: "1071.01", fees: [] },
      offers[1]?.price,
      { currency: "EUR", total: "1071.01", base: "1028.54", grandTotal: "1083.01", fees: [] },
    ]);
    // The offer no rule adjusts is the same object the engine gave; the others are the same but for their price.
    expect(result?.offers[1]).toBe(given.offers[1]);
    expect({ ...result?.offers[0], price: null }).toEqual({ ...given.offers[0], price: null });
    expect(result?.offers[0]?.travelerPricings).toEqual(offers[0]?.travelerPricings);
    expect(result?.rules).toEqual([
      { supplierOfferRef: offers[0]?.supplierOfferRef, rule: `rule:${RULE_1}@3` },
      { supplierOfferRef: offers[2]?.supplierOfferRef, rule: `rule:${RULE_1}@3` },
    ]);
    // The engine's check keeps the result: inside Search's row.
    const checked = checkSearchPostAction(given.offers, result);
    expect(checked.kind).toBe("changed");
    expect(reader.rules).toHaveBeenCalledExactlyOnceWith(TENANT, "test");
  });

  it("[OBE-192 AC5] no price changes without a rule: nothing is answered and no owner is read", async () => {
    const { prices, cache } = harness([]);
    expect(await prices.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("only the post-action rules with the effect adjust_price apply", async () => {
    const { prices, cache } = harness([
      {
        ...adjust(RULE_1, { carriers: ["IB"] }, "5"),
        hook: "pre-action",
        effect: { kind: "exclude_source" },
      },
      { ...adjust(RULE_2, { carriers: ["IB"] }, "5"), effect: { kind: "block_carrier" } },
    ]);
    expect(await prices.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("[OBE-192 AC2] price rules do not stack: the first matching rule by priority, then id, is the offer's one rule", async () => {
    const { prices } = harness([
      adjust(RULE_3, {}, "50", { priority: 5 }),
      adjust(RULE_2, { carriers: ["IB"] }, "10", { priority: 1 }),
      adjust(RULE_1, { carriers: ["IB"] }, "20", { priority: 1 }),
    ]);
    const result = await prices.onSearch(searchInput(P, [flight("IB"), flight("UX")]));
    // IB: RULE_1 (priority 1, the lower id) alone, 20 % of 98.47 = 19.69; UX: RULE_3 alone, 49.235 → 49.24.
    expect(pricesOf(result)?.map(({ total }) => total)).toEqual(["118.16", "147.71"]);
    expect(result?.rules?.map(({ rule }) => rule)).toEqual([`rule:${RULE_1}@1`, `rule:${RULE_3}@1`]);
  });

  it("[OBE-192 AC2] a rule whose fixed amount is in another currency does not apply to the offer: the next matching rule does", async () => {
    const { prices } = harness([
      adjust(RULE_1, {}, { amount: "25", currency: "USD" }, { priority: 1 }),
      adjust(RULE_2, {}, { amount: "7.5", currency: "EUR" }, { priority: 2 }),
    ]);
    const result = await prices.onSearch(searchInput(P, [flight("IB")]));
    expect(pricesOf(result)?.[0]).toMatchObject({ base: "63.50", total: "105.97", grandTotal: "105.97" });
    expect(result?.rules?.map(({ rule }) => rule)).toEqual([`rule:${RULE_2}@1`]);
  });

  it("a rule that names no source adjusts every Velexis source; one that names sources, those sources only, by their current supply id", async () => {
    const all = harness([adjust(RULE_1, {}, "10")]);
    expect(await all.prices.onSearch(searchInput(P, [flight("IB")]))).toBeDefined();
    expect(await all.prices.onSearch(searchInput(A, [flight("IB")]))).toBeDefined();

    const named = harness([adjust(RULE_1, { supplyIds: [VELEXIS_P.supplyId] }, "10")]);
    expect(await named.prices.onSearch(searchInput(A, [flight("IB")]))).toBeUndefined();
    expect(await named.prices.onSearch(searchInput(P, [flight("IB")]))).toBeDefined();
    // An offer stored under the source's old supply id is matched by the source's current one.
    const old = hookSource("pkfare", OLD_P);
    expect(await named.prices.onSearch(searchInput(old, [flight("IB")]))).toBeDefined();
    // A rule that names only the old id matches nothing: the reader answers current ids.
    const stale = harness([adjust(RULE_1, { supplyIds: [OLD_P] }, "10")]);
    expect(await stale.prices.onSearch(searchInput(old, [flight("IB")]))).toBeUndefined();
  });

  it("[OBE-192 AC5] never adjusts the offers of the OTA's own account, a source without a supply id or an unknown one", async () => {
    const { prices, reader } = harness([adjust(RULE_1, {}, "10")]);
    for (const source of [OWN, hookSource("amadeus", null), hookSource("pkfare", "sup_0000000000000000")]) {
      expect(
        await prices.onSearch(searchInput(source, [flight("IB")])),
        JSON.stringify(source),
      ).toBeUndefined();
    }
    // The rules are read before the owner: each call read them.
    expect(reader.rules).toHaveBeenCalledTimes(3);
  });

  it("an offer in another currency than the search's, and an adjustment of 0, change nothing and name no rule", async () => {
    const { prices } = harness([adjust(RULE_1, {}, "0.001")]);
    // 0.001 % of 98.47 rounds to 0.00.
    expect(await prices.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    const usd = harness([adjust(RULE_1, {}, "10")]);
    expect(await usd.prices.onSearch(searchInput(P, [flight("IB", { currency: "USD" })]))).toBeUndefined();
  });

  it("keeps the supplier's precision of each amount, never rounding it, with at least the minor units", async () => {
    const { prices } = harness([adjust(RULE_1, {}, { amount: "1", currency: "EUR" })]);
    const fine = flight("IB", { total: "98.475", base: "56.1", grandTotal: "98.475" });
    expect(pricesOf(await prices.onSearch(searchInput(P, [fine])))?.[0]).toMatchObject({
      total: "99.475",
      base: "57.10",
      grandTotal: "99.475",
    });
  });

  it("a rule that applies to an offer whose request names no minor units is a programming error: the hook fails", async () => {
    const { prices } = harness([adjust(RULE_1, {}, "10")]);
    const { minorUnits: _minorUnits, ...withoutMinorUnits } = SIMPLE;
    await expect(prices.onSearch(searchInput(P, [flight("IB")], withoutMinorUnits))).rejects.toThrow(
      "minor units",
    );
    // Without a matching rule nothing is asked of the request.
    const none = harness([adjust(RULE_1, { carriers: ["XX"] }, "10")]);
    expect(await none.prices.onSearch(searchInput(P, [flight("IB")], withoutMinorUnits))).toBeUndefined();
  });

  it("names an offer once by its reference, as the engine keeps the rules", async () => {
    const twice = flight("IB");
    const { prices } = harness([adjust(RULE_1, {}, "10")]);
    const given = searchInput(P, [twice, twice]);
    const result = await prices.onSearch(given);
    expect(result?.rules).toEqual([{ supplierOfferRef: twice.supplierOfferRef, rule: `rule:${RULE_1}@1` }]);
    expect(checkSearchPostAction(given.offers, result).kind).toBe("changed");
  });
});

describe("on Price, a price rule adjusts the confirmed offers (OBE-192 steps 1, 2 and 4)", () => {
  it("[OBE-192 AC2] adjusts each matching confirmed offer and names its rule, for flights.price, the re-price, the upsell and the catalogue", async () => {
    for (const operation of [
      "flights.price",
      "checkout.complete",
      "flights.upsell",
      "checkout.setAncillaries",
    ]) {
      const { prices } = harness([adjust(RULE_1, { carriers: ["IB"] }, "987.6543", { version: 2 })]);
      const offers = [flight("UX"), flight("IB")];
      const given = priceInput(P, offers, operation);
      const result = await prices.onPrice(given);
      expect(
        result !== undefined && "offers" in result && result.offers.map(({ price }) => price.total),
      ).toEqual(["98.47", "1071.01"]);
      expect(result !== undefined && "rules" in result && result.rules).toEqual([
        { supplierOfferRef: offers[1]?.supplierOfferRef, rule: `rule:${RULE_1}@2` },
      ]);
      expect(checkPricePostAction(given.offers, result).kind, operation).toBe("changed");
    }
  });

  it("[OBE-192 AC4] leaves the two loads of a priced offer as they are: no rule is read for them", async () => {
    const { prices, reader } = harness([adjust(RULE_1, {}, "10")]);
    for (const operation of PRICED_OFFER_LOADS) {
      expect(await prices.onPrice(priceInput(P, [flight("IB")], operation, undefined))).toBeUndefined();
    }
    expect(reader.rules).not.toHaveBeenCalled();
  });

  it("changes nothing without a matching rule, and for the OTA's own source", async () => {
    const { prices } = harness([adjust(RULE_1, { carriers: ["IB"] }, "10")]);
    expect(await prices.onPrice(priceInput(P, [flight("UX")]))).toBeUndefined();
    expect(await prices.onPrice(priceInput(OWN, [flight("IB")]))).toBeUndefined();
  });
});

describe("a read that fails fails the hook (hook-failure-fails-closed)", () => {
  it("throws when the rules cannot be read, before any owner is read", async () => {
    const { prices, reader, cache } = harness([]);
    reader.rules.mockRejectedValue(new Error("redis down"));
    await expect(prices.onSearch(searchInput(P, [flight("IB")]))).rejects.toThrow("redis down");
    await expect(prices.onPrice(priceInput(P, [flight("IB")]))).rejects.toThrow("redis down");
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("throws when the source's owner cannot be read", async () => {
    const { prices, cache } = harness([adjust(RULE_1, {}, "10")]);
    cache.supplySource.mockRejectedValue(new Error("platform down"));
    await expect(prices.onSearch(searchInput(P, [flight("IB")]))).rejects.toThrow("platform down");
  });
});

describe("through the engine with the fake adapter (OBE-192 steps 1 to 4)", () => {
  const supplySource = (supplier: string, supplyId: string): SupplySource =>
    Object.freeze({
      supplier,
      supplyId,
      tenantId: TENANT,
      environment: "test",
      connectionId: `sc_${supplier}`,
    });

  /** The engine with the carrier rules and the price rules bound, as the API binds them. */
  function engineOf(rules: readonly SupplyRule[]) {
    const pkfare = new FakeAdapter({
      supplier: "pkfare",
      capabilities: { ticketing: FAKE_BALANCE_TICKETING },
    });
    const amadeus = new FakeAdapter({ supplier: "amadeus" });
    const directory: SourceDirectory = {
      sources: vi.fn(() =>
        Promise.resolve({
          sources: [supplySource("amadeus", OWN_A.supplyId), supplySource("pkfare", VELEXIS_P.supplyId)],
          notOn: [],
        }),
      ),
      adapter: (supplier: string) => (supplier === "pkfare" ? pkfare : amadeus),
    };
    const h = harness(rules);
    const carriers = new CarrierRules(
      h.reader as unknown as VelexisSupplyRulesReader,
      h.cache as unknown as PlatformCache,
      h.clock as unknown as Clock,
    );
    const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const bindings: readonly HookBinding[] = [...carriers.bindings, ...h.prices.bindings];
    const engine = new SupplyEngine(directory, bindings, logger as unknown as PinoLogger);
    return { ...h, engine, pkfare, amadeus, logger };
  }

  const context = (operation = "flights.search") =>
    fakeCallContext({ tenantId: TENANT, environment: "test", operation });

  function priceQuery(adapter: FakeAdapter, offers: readonly NeutralOffer[], askedAt?: Date): PriceQuery {
    return {
      offers: offers.map((offer, index) => ({
        id: `off_${index}`,
        supplierOfferRef: offer.supplierOfferRef,
        payload: adapter.payloadOf(offer),
        travelerIds: offer.travelerPricings.map((pricing) => pricing.travelerId),
        currency: offer.price.currency,
      })),
      body: {},
      include: [],
      forceClass: false,
      minorUnits: 2,
      ...(askedAt === undefined ? {} : { askedAt }),
    };
  }

  it("[OBE-192 AC2] Search: a Velexis source's adjusted offer comes with its rule and the source's own grandTotal, its payload the supplier's; the own source's as it came", async () => {
    const { engine, pkfare, amadeus } = engineOf([adjust(RULE_1, { carriers: ["IB"] }, "987.6543")]);
    const velexis = [flight("IB"), flight("AF")];
    const own = [flight("IB")];
    pkfare.scriptSearch({ outcome: "ok", offers: velexis });
    amadeus.scriptSearch({ outcome: "ok", offers: own });
    const searched = await engine.search(context(), SIMPLE);
    if (searched.kind !== "searched") {
      throw new Error("expected a search answer");
    }
    const byRef = new Map(searched.offers.map((offer) => [offer.offer.supplierOfferRef, offer]));
    const adjusted = byRef.get(velexis[0]?.supplierOfferRef ?? "");
    expect(adjusted?.offer.price).toMatchObject({ total: "1071.01", grandTotal: "1071.01", base: "1028.54" });
    expect(adjusted?.priceRule).toEqual({ rule: `rule:${RULE_1}@1`, sourceGrandTotal: "98.47" });
    // The stored payload stays the supplier's (the block's note of 2026-11-29).
    expect(adjusted?.payload).toEqual(pkfare.payloadOf(velexis[0] as NeutralOffer));
    expect(byRef.get(velexis[1]?.supplierOfferRef ?? "")).not.toHaveProperty("priceRule");
    const ownOffer = byRef.get(own[0]?.supplierOfferRef ?? "");
    expect(ownOffer?.offer).toBe(own[0]);
    expect(ownOffer).not.toHaveProperty("priceRule");
  });

  it("[OBE-192 AC2] Price: each adjusted confirmed offer comes with its rule; the expected debit of a source paid from a supplier balance stays the supplier's", async () => {
    const { engine, pkfare } = engineOf([adjust(RULE_1, { carriers: ["IB"] }, "987.6543")]);
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const offers = [flight("IB"), flight("AF")];
    const priced = await engine.price(context("flights.price"), row, priceQuery(pkfare, offers, NOW));
    if (priced.outcome !== "priced") {
      throw new Error("expected a priced answer");
    }
    const [ib, af] = priced.pricedOffer.offers;
    expect(ib?.parsed.price.grandTotal).toBe("1071.01");
    expect(ib?.priceRule).toEqual({ rule: `rule:${RULE_1}@1`, sourceGrandTotal: "98.47" });
    expect(af?.parsed.price.grandTotal).toBe("98.47");
    expect(af).not.toHaveProperty("priceRule");
    // The debit the source computed before the post-action point: the supplier's two grandTotals, not the cost price.
    expect(priced.expectedDebit).toEqual({ amount: "196.94", currency: "EUR", fee: "0" });
    // The stored answer stays the supplier's.
    expect(JSON.stringify(priced.response)).not.toContain("1071.01");
  });

  it("[OBE-192 AC4] Upsell: the upsold offers of a Velexis source are adjusted as a search result's, each with its rule", async () => {
    const { engine, pkfare } = engineOf([adjust(RULE_1, { carriers: ["IB"] }, "10")]);
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const upsold = [flight("IB"), flight("UX")];
    pkfare.scriptUpsell({ outcome: "priced", offers: upsold });
    const query: UpsellQuery = { offers: priceQuery(pkfare, [flight("IB")]).offers, minorUnits: 2 };
    const preparation = engine.prepareUpsell(row, query);
    if (preparation.kind !== "prepared") {
      throw new Error("expected a prepared upsell");
    }
    const answer = await engine.upsell(context("flights.upsell"), row, query, preparation.request);
    if (answer.outcome !== "priced") {
      throw new Error("expected a priced upsell");
    }
    expect(answer.offers.map(({ offer }) => offer.price.total)).toEqual(["108.32", "98.47"]);
    expect(answer.offers[0]?.priceRule).toEqual({ rule: `rule:${RULE_1}@1`, sourceGrandTotal: "98.47" });
    expect(answer.offers[1]).not.toHaveProperty("priceRule");
  });

  it("[OBE-192 AC5] without a rule no offer is touched and none carries a rule", async () => {
    const { engine, pkfare, cache } = engineOf([]);
    const offers = [flight("IB")];
    pkfare.scriptSearch({ outcome: "ok", offers });
    const searched = await engine.search(context(), SIMPLE);
    expect(searched.kind === "searched" && searched.offers.map(({ offer }) => offer)).toEqual(offers);
    expect(searched.kind === "searched" && searched.offers.every((offer) => !("priceRule" in offer))).toBe(
      true,
    );
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const priced = await engine.price(context("flights.price"), row, priceQuery(pkfare, offers));
    expect(priced.outcome === "priced" && priced.pricedOffer.offers[0]).not.toHaveProperty("priceRule");
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("a read that fails closes Search, Price and the upsell (503), and the log names the handler, never a rule", async () => {
    const { engine, pkfare, cache, logger } = engineOf([adjust(RULE_1, {}, "10")]);
    pkfare.scriptSearch({ outcome: "ok", offers: [flight("IB")] });
    cache.supplySource.mockRejectedValue(new Error(`rule ${CONTENT.join(" ")}`));
    const closed = await engine.search(context(), SIMPLE);
    expect(
      closed.kind === "searched" &&
        closed.sources.map((answer) => (answer.outcome === "failed" ? answer.error.code : answer.outcome)),
    ).toContain("SERVICE_UNAVAILABLE");
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const price = await engine.price(context("flights.price"), row, priceQuery(pkfare, [flight("AF")]));
    expect(price.outcome !== "priced" && [price.outcome, price.error.code]).toEqual([
      "unavailable",
      "SERVICE_UNAVAILABLE",
    ]);
    // 2026-12-19 (OBE-192 review): the upsell runs the hooks of the Price row and fails closed as Price does (the
    // lead's ruling S14).
    pkfare.scriptUpsell({ outcome: "priced", offers: [flight("AF")] });
    const query: UpsellQuery = { offers: priceQuery(pkfare, [flight("AF")]).offers, minorUnits: 2 };
    const preparation = engine.prepareUpsell(row, query);
    if (preparation.kind !== "prepared") {
      throw new Error("expected a prepared upsell");
    }
    const upsold = await engine.upsell(context("flights.upsell"), row, query, preparation.request);
    expect(upsold.outcome !== "priced" && [upsold.outcome, upsold.error.code]).toEqual([
      "unavailable",
      "SERVICE_UNAVAILABLE",
    ]);
    expect(
      logger.error.mock.calls.filter(
        ([fields]) =>
          (fields as { handler?: unknown; action?: unknown; closed?: unknown }).handler === PRICE_RULES &&
          (fields as { action?: unknown }).action === "price" &&
          (fields as { closed?: unknown }).closed === true,
      ),
    ).toHaveLength(2);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ hook: "post-action", action: "price", handler: PRICE_RULES, closed: true }),
      HOOK_FAILED_EVENT,
    );
    const logged = JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls, logger.info.mock.calls]);
    for (const word of CONTENT) {
      expect(logged).not.toContain(word);
    }
  });

  it("[OBE-192 AC4] runs at the post-action points of Search and Price only, and on no money or servicing action", async () => {
    const { prices, engine, pkfare, reader } = engineOf([adjust(RULE_1, {}, "10")]);
    expect(prices.bindings.map(({ name, hook, action }) => ({ name, hook, action }))).toEqual([
      { name: PRICE_RULES, hook: "post-action", action: "search" },
      { name: PRICE_RULES, hook: "post-action", action: "price" },
    ]);
    expect(Object.isFrozen(prices.bindings)).toBe(true);
    expect(() => checkBindings(prices.bindings)).not.toThrow();
    for (const { hook, action } of prices.bindings) {
      expect([ACTION_POLICIES[action].hooks[hook], ACTION_POLICIES[action].money]).toEqual(["change", false]);
    }
    for (const action of SUPPLY_ACTIONS) {
      for (const hook of HOOKS) {
        const names = engine.handlersAt(action, hook).map(({ name }) => name);
        const bound = hook === "post-action" && (action === "search" || action === "price");
        expect(names.includes(PRICE_RULES), `${action} ${hook}`).toBe(bound);
      }
    }
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    for (const action of BOOKING_ACTIONS) {
      const answer = await engine.run(action, context(`run.${action}`), row, { bookingId: "bkg_1" });
      expect(answer.outcome, action).toBe(pkfare.callsOf(`${action}.send`).at(-1)?.outcome);
    }
    expect(reader.rules).not.toHaveBeenCalled();
  });

  it("an engine's check refuses a result that names a rule for an offer whose price it did not change", () => {
    const offers = [readOnlyCopy(flight("IB"))];
    const unchanged = {
      offers,
      rules: [{ supplierOfferRef: offers[0]?.supplierOfferRef, rule: `rule:${RULE_1}@1` }],
    };
    expect(checkSearchPostAction(offers, unchanged).kind).toBe("outside_row");
    expect(checkPricePostAction(offers, unchanged).kind).toBe("outside_row");
    const changed = [
      { ...offers[0], price: { ...offers[0]?.price, total: "99.47", base: "57.00", grandTotal: "99.47" } },
    ];
    for (const rule of ["adjust_price", `rule:${RULE_1}`, `rule:${RULE_1}@0`]) {
      const result = { offers: changed, rules: [{ supplierOfferRef: offers[0]?.supplierOfferRef, rule }] };
      expect(checkSearchPostAction(offers, result).kind, rule).toBe("outside_row");
    }
    const twice = {
      offers: changed,
      rules: [
        { supplierOfferRef: offers[0]?.supplierOfferRef, rule: `rule:${RULE_1}@1` },
        { supplierOfferRef: offers[0]?.supplierOfferRef, rule: `rule:${RULE_1}@1` },
      ],
    };
    expect(checkPricePostAction(offers, twice).kind).toBe("outside_row");
    const kept = checkPricePostAction(offers, {
      offers: changed,
      rules: [{ supplierOfferRef: offers[0]?.supplierOfferRef, rule: `rule:${RULE_1}@1` }],
    });
    expect(kept.kind === "changed" && [...kept.value.rules]).toEqual([
      [offers[0]?.supplierOfferRef, `rule:${RULE_1}@1`],
    ]);
  });
});
