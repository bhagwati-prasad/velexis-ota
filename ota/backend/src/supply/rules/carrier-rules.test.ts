// The carrier rules (OBE-191 steps 1 to 6) against a fake rules reader, a fake platform cache and the fake adapter:
// every carrier is on until a Velexis rule with the effect "block a carrier" matches an offer; on Search the offers it
// blocks are dropped and counted as dropped for their source, on Price a blocked confirmed offer refuses the action
// with `409 SOLD_OUT`; a Velexis rule touches Velexis sources only (`rule-ownership`), and the handler runs at the
// post-action points of Search and Price alone, never on a money or servicing action. The same against PostgreSQL,
// Redis and the Amadeus stub is in test/integration/supply/rules-carriers.int.test.ts.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../../test/supply/fake-adapter";
import type { Clock } from "../../common/clock";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplySource } from "../../tenancy/platform-read.types";
import { ACTION_POLICIES, BOOKING_ACTIONS, HOOKS } from "../engine/actions";
import { readOnlyCopy } from "../engine/checks";
import {
  checkBindings,
  type HookSource,
  type PricePostActionInput,
  type PriceRequestView,
  type SearchPostActionInput,
} from "../engine/hooks";
import type { SourceDirectory } from "../engine/routing";
import { HOOK_FAILED_EVENT, SupplyEngine } from "../engine/supply-engine";
import { SUPPLY_ACTIONS, type NeutralOffer, type PriceQuery, type SearchQuery } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import { CARRIER_RULES, CarrierRules, offerRuleCodes, PRICED_OFFER_LOADS } from "./carrier-rules";
import type { SupplyConditions, SupplyEffect, SupplyRule } from "./supply-rules.types";
import type { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const OTHER_TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0X";
const NOW = new Date("2026-12-02T10:00:00Z");
const RULE_1 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
const RULE_2 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
/** Velexis's PKFare source (test), its current and an old supply id. */
const VELEXIS_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9A", supplyId: "sup_7K3QX9M2V8TB4N6H" };
const OLD_P = "sup_2M4N6P8R0T2V4X6Z";
/** Velexis's Amadeus source (test). */
const VELEXIS_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9B", supplyId: "sup_9ABCDEFGHJKMNPQR" };
/** The OTA's own Amadeus account (test). */
const OWN_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9C", supplyId: "sup_3HJKMNPQRSTVWXYZ" };
/** Velexis's PKFare source of the live environment. */
const LIVE_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9D", supplyId: "sup_4ABCDEFGHJKMNPQR" };
/** A source of another OTA's own account. */
const OTHER_OWN = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9F", supplyId: "sup_6ABCDEFGHJKMNPQR" };
/** A source with Velexis's credential source but a tenant. */
const ODD = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9G", supplyId: "sup_8ABCDEFGHJKMNPQR" };
/** Words of a rule's content that must never reach a log line or an answer. */
const CONTENT = ["block_carrier", RULE_1, "travelDateFrom"];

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
  [LIVE_P.sourceId]: platformSource(LIVE_P.sourceId, "pkfare", LIVE_P.supplyId, { environment: "live" }),
  [OTHER_OWN.sourceId]: platformSource(OTHER_OWN.sourceId, "pkfare", OTHER_OWN.supplyId, {
    credentialSource: "tenant",
    tenantId: OTHER_TENANT,
  }),
  [ODD.sourceId]: platformSource(ODD.sourceId, "pkfare", ODD.supplyId, { tenantId: TENANT }),
};

/** Which source each supply id names (current or old). */
const IDS: Readonly<Record<string, string>> = {
  [VELEXIS_P.supplyId]: VELEXIS_P.sourceId,
  [OLD_P]: VELEXIS_P.sourceId,
  [VELEXIS_A.supplyId]: VELEXIS_A.sourceId,
  [OWN_A.supplyId]: OWN_A.sourceId,
  [LIVE_P.supplyId]: LIVE_P.sourceId,
  [OTHER_OWN.supplyId]: OTHER_OWN.sourceId,
  [ODD.supplyId]: ODD.sourceId,
};

const hookSource = (supplier: string, supplyId: string | null): HookSource =>
  Object.freeze({ supplier, supplyId });

const P = hookSource("pkfare", VELEXIS_P.supplyId);
const OWN = hookSource("amadeus", OWN_A.supplyId);

/** A parsed post-action rule that blocks `carriers`, as the reader answers it. */
const block = (
  id: string,
  conditions: SupplyConditions,
  overrides: Partial<Omit<SupplyRule, "id" | "conditions">> = {},
): SupplyRule =>
  Object.freeze({
    id,
    version: 1,
    hook: "post-action",
    conditions,
    effect: { kind: "block_carrier" } as SupplyEffect,
    priority: 10,
    activeFrom: null,
    activeUntil: null,
    ...overrides,
  });

/** An offer of `validating`, MAD to ORY on 2027-01-15, its one segment marketed by `marketing`. */
function flight(
  validating: string,
  marketing: string = validating,
  at = "2027-01-15T07:00:00",
): NeutralOffer {
  const base = fakeOffer();
  const [itinerary] = base.itineraries;
  const [segment] = itinerary?.segments ?? [];
  if (itinerary === undefined || segment === undefined) {
    throw new Error("fakeOffer has a segment");
  }
  return {
    ...base,
    validatingAirlineCodes: [validating],
    itineraries: [
      {
        ...itinerary,
        segments: [
          {
            ...segment,
            carrierCode: marketing,
            departure: { ...segment.departure, iataCode: "MAD", at },
            arrival: { ...segment.arrival, iataCode: "ORY", at: at.replace("T07", "T09") },
          },
        ],
      },
    ],
  };
}

/** A return trip validated by AF whose way back is marketed by `back`. */
function returnTrip(back: string): NeutralOffer {
  const out = flight("AF");
  const [outbound] = out.itineraries;
  const [segment] = outbound?.segments ?? [];
  if (outbound === undefined || segment === undefined) {
    throw new Error("flight has a segment");
  }
  return {
    ...out,
    itineraries: [
      outbound,
      {
        ...outbound,
        segments: [
          {
            ...segment,
            id: "2",
            carrierCode: back,
            departure: { ...segment.arrival, at: "2027-01-22T10:00:00" },
            arrival: { ...segment.departure, at: "2027-01-22T12:00:00" },
          },
        ],
      },
    ],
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
  const carriers = new CarrierRules(
    reader as unknown as VelexisSupplyRulesReader,
    cache as unknown as PlatformCache,
    clock as unknown as Clock,
  );
  return { carriers, reader, cache, clock };
}

const call = (operation: string, environment: "test" | "live" = "test") =>
  Object.freeze({ tenantId: TENANT, environment, operation, requestId: "req_rules" });

/** Search's post-action input as the engine builds it: frozen, the offers read-only copies. */
function searchInput(
  source: HookSource,
  offers: readonly NeutralOffer[],
  environment: "test" | "live" = "test",
): SearchPostActionInput {
  return Object.freeze({
    call: call("flights.search", environment),
    query: readOnlyCopy(SIMPLE),
    source,
    offers: Object.freeze(offers.map((offer) => readOnlyCopy(offer))),
  });
}

/** Price's post-action input as the engine builds it. */
function priceInput(
  source: HookSource,
  offers: readonly NeutralOffer[],
  operation = "flights.price",
): PricePostActionInput {
  return Object.freeze({
    call: call(operation),
    source,
    query: readOnlyCopy({ offers: [], body: {}, include: [], forceClass: false }) as PriceRequestView,
    offers: Object.freeze(offers.map((offer) => readOnlyCopy(offer))),
  });
}

/** The supplier offer references of a Search result's kept offers, or `undefined` for no change. */
function keptRefs(result: Awaited<ReturnType<CarrierRules["onSearch"]>>): string[] | undefined {
  return result?.offers.map(({ supplierOfferRef }) => supplierOfferRef);
}

describe("the facts of an offer at post-action (offerRuleCodes)", () => {
  it("reads the validating and marketing carriers of every itinerary, the first itinerary's route and its first departure date", () => {
    expect(offerRuleCodes(readOnlyCopy(returnTrip("IB")))).toEqual({
      codes: { origins: ["MAD"], destinations: ["ORY"], carriers: ["AF", "AF", "IB"] },
      departureDate: "2027-01-15",
    });
  });

  // 2026-12-03 (review of OBE-191): a connection that departs again on the next day keeps the first departure's date.
  it("with a connection, reads the first segment's departure airport and date and the last segment's arrival airport", () => {
    const out = flight("UX", "UX", "2027-01-15T22:00:00");
    const [itinerary] = out.itineraries;
    const [segment] = itinerary?.segments ?? [];
    if (itinerary === undefined || segment === undefined) {
      throw new Error("flight has a segment");
    }
    const connection: NeutralOffer = {
      ...out,
      itineraries: [
        {
          ...itinerary,
          segments: [
            { ...segment, arrival: { ...segment.arrival, iataCode: "LHR", at: "2027-01-15T23:30:00" } },
            {
              ...segment,
              id: "2",
              carrierCode: "BA",
              departure: { ...segment.departure, iataCode: "LHR", at: "2027-01-16T06:00:00" },
              arrival: { ...segment.arrival, iataCode: "CDG", at: "2027-01-16T08:00:00" },
            },
          ],
        },
      ],
    };
    expect(offerRuleCodes(readOnlyCopy(connection))).toEqual({
      codes: { origins: ["MAD"], destinations: ["CDG"], carriers: ["UX", "UX", "BA"] },
      departureDate: "2027-01-15",
    });
  });

  it("a departure that is no calendar date, or an offer with no segment, gives no fact and throws nothing", () => {
    expect(offerRuleCodes(readOnlyCopy(flight("IB", "IB", "2027-02-30T07:00:00"))).departureDate).toBeNull();
    const empty = { ...flight("IB"), itineraries: [] };
    expect(offerRuleCodes(readOnlyCopy(empty))).toEqual({
      codes: { origins: [null], destinations: [null], carriers: ["IB"] },
      departureDate: null,
    });
  });
});

describe("on Search, a rule that blocks a carrier drops its offers (OBE-191 step 2)", () => {
  it("[OBE-191 AC2] drops the offers of a Velexis source whose validating or marketing carrier a rule blocks, and keeps the rest in their order", async () => {
    const offers = [flight("AF"), flight("IB"), flight("UX", "IB"), returnTrip("IB"), flight("TP")];
    const { carriers, reader } = harness([block(RULE_1, { carriers: ["IB"] })]);
    const given = searchInput(P, offers);
    const result = await carriers.onSearch(given);
    expect(keptRefs(result)).toEqual([offers[0]?.supplierOfferRef, offers[4]?.supplierOfferRef]);
    // The same objects the engine gave: the engine keeps its own offers by them.
    expect(result?.offers[0]).toBe(given.offers[0]);
    expect(result?.offers[1]).toBe(given.offers[4]);
    expect(reader.rules).toHaveBeenCalledExactlyOnceWith(TENANT, "test");
  });

  it("every carrier is on without a rule: nothing changes and no owner is read", async () => {
    const { carriers, cache } = harness([]);
    expect(await carriers.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("only the post-action rules with the effect block_carrier apply", async () => {
    const { carriers, cache } = harness([
      block(RULE_1, { carriers: ["IB"] }, { hook: "pre-action", effect: { kind: "exclude_source" } }),
      block(
        RULE_2,
        { carriers: ["IB"] },
        {
          effect: { kind: "adjust_price", percentage: "5", amount: null } as SupplyEffect,
        },
      ),
    ]);
    expect(await carriers.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("a search answer with no offer reads nothing", async () => {
    const { carriers, reader } = harness([block(RULE_1, { carriers: ["IB"] })]);
    expect(await carriers.onSearch(searchInput(P, []))).toBeUndefined();
    expect(reader.rules).not.toHaveBeenCalled();
  });

  it("a rule that names sources blocks the offers of those sources only, by their current supply id", async () => {
    const offers = [flight("IB")];
    const other = harness([block(RULE_1, { carriers: ["IB"], supplyIds: [VELEXIS_A.supplyId] })]);
    expect(await other.carriers.onSearch(searchInput(P, offers))).toBeUndefined();
    const named = harness([block(RULE_1, { carriers: ["IB"], supplyIds: [VELEXIS_P.supplyId] })]);
    expect(keptRefs(await named.carriers.onSearch(searchInput(P, offers)))).toEqual([]);
    // An offer that carries the source's old supply id is blocked by its current one.
    const rotated = harness([block(RULE_1, { carriers: ["IB"], supplyIds: [VELEXIS_P.supplyId] })]);
    expect(
      keptRefs(await rotated.carriers.onSearch(searchInput(hookSource("pkfare", OLD_P), offers))),
    ).toEqual([]);
  });

  it.each([
    { name: "origin", conditions: { origins: ["MAD"] }, other: { origins: ["BCN"] } },
    { name: "destination", conditions: { destinations: ["ORY"] }, other: { destinations: ["CDG"] } },
    {
      name: "travel dates",
      conditions: { travelDateFrom: "2027-01-01", travelDateTo: "2027-01-15" },
      other: { travelDateFrom: "2027-01-16", travelDateTo: "2027-01-31" },
    },
    {
      name: "days before departure",
      conditions: { minDaysBeforeDeparture: 44, maxDaysBeforeDeparture: 44 },
      other: { maxDaysBeforeDeparture: 43 },
    },
  ])("matches the offer's $name with the carrier", async ({ conditions, other }) => {
    const offers = [flight("IB")];
    const matching = harness([block(RULE_1, { carriers: ["IB"], ...conditions })]);
    expect(keptRefs(await matching.carriers.onSearch(searchInput(P, offers)))).toEqual([]);
    const missing = harness([block(RULE_1, { carriers: ["IB"], ...other })]);
    expect(await missing.carriers.onSearch(searchInput(P, offers))).toBeUndefined();
  });

  it.each([
    { name: "cabins", conditions: { cabins: ["ECONOMY"] } },
    { name: "countries", conditions: { originCountries: ["ES"] } },
    { name: "traveller types", conditions: { travelerTypes: ["ADULT"] } },
    { name: "trip types", conditions: { tripTypes: ["ONE_WAY"] } },
    { name: "content types", conditions: { sources: ["GDS"] } },
    { name: "channels", conditions: { channels: ["STOREFRONT"] } },
  ])("a rule with $name, which post-action cannot read, matches no offer", async ({ conditions }) => {
    const { carriers } = harness([block(RULE_1, { carriers: ["IB"], ...conditions })]);
    expect(await carriers.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
  });

  it("a rule outside its window blocks nothing; the window is checked at the clock's instant", async () => {
    const hour = 3_600_000;
    const { carriers, clock } = harness([
      block(RULE_1, { carriers: ["IB"] }, { activeFrom: new Date(NOW.getTime() + hour) }),
    ]);
    expect(await carriers.onSearch(searchInput(P, [flight("IB")]))).toBeUndefined();
    clock.now.mockReturnValue(new Date(NOW.getTime() + 2 * hour));
    expect(keptRefs(await carriers.onSearch(searchInput(P, [flight("IB")])))).toEqual([]);
  });

  it("codes are compared as the matcher compares them: case and spaces do not count", async () => {
    const { carriers } = harness([block(RULE_1, { carriers: ["IB"] })]);
    expect(keptRefs(await carriers.onSearch(searchInput(P, [flight(" ib ")])))).toEqual([]);
  });
});

describe("a Velexis rule applies to Velexis sources only (OBE-191 step 5, rule-ownership)", () => {
  const rules = [block(RULE_1, { carriers: ["IB"] })];

  it("[OBE-191 AC2] never touches the offers of the OTA's own account, even with a rule that names no source", async () => {
    const { carriers, cache } = harness(rules);
    expect(await carriers.onSearch(searchInput(OWN, [flight("IB")]))).toBeUndefined();
    expect(await carriers.onPrice(priceInput(OWN, [flight("IB")]))).toBeUndefined();
    expect(cache.supplySource).toHaveBeenCalledWith(OWN_A.sourceId);
  });

  it.each([
    { name: "a source without a supply id", source: hookSource("pkfare", null), environment: "test" },
    {
      name: "an id that names no source",
      source: hookSource("pkfare", "sup_ZZZZZZZZZZZZZZZZ"),
      environment: "test",
    },
    { name: "a malformed id", source: hookSource("pkfare", "not-an-id"), environment: "test" },
    {
      name: "a source of the other environment",
      source: hookSource("pkfare", LIVE_P.supplyId),
      environment: "test",
    },
    {
      name: "another OTA's own source",
      source: hookSource("pkfare", OTHER_OWN.supplyId),
      environment: "test",
    },
    {
      name: "a Velexis-credential source with a tenant",
      source: hookSource("pkfare", ODD.supplyId),
      environment: "test",
    },
    {
      name: "another supplier than the source's",
      source: hookSource("amadeus", VELEXIS_P.supplyId),
      environment: "test",
    },
    { name: "the call's other environment", source: P, environment: "live" },
  ] as const)("never touches $name", async ({ source, environment }) => {
    const { carriers } = harness(rules);
    expect(await carriers.onSearch(searchInput(source, [flight("IB")], environment))).toBeUndefined();
  });
});

describe("on Price, a blocked confirmed offer refuses the action with 409 SOLD_OUT (OBE-191 step 3)", () => {
  const rules = [block(RULE_1, { carriers: ["IB"], travelDateFrom: "2027-01-01" })];

  it("[OBE-191 AC2] refuses with 409 SOLD_OUT when a rule blocks one of the confirmed offers, naming no rule", async () => {
    const { carriers } = harness(rules);
    const result = await carriers.onPrice(priceInput(P, [flight("AF"), flight("UX", "IB")]));
    expect(result).toEqual({ refuse: expect.any(AppError) });
    const error = result !== undefined && "refuse" in result ? result.refuse : undefined;
    expect([error?.code, error?.status]).toEqual(["SOLD_OUT", 409]);
    const answered = JSON.stringify({ message: error?.message, details: error?.details });
    for (const word of [...CONTENT, "IB", "2027-01-01"]) {
      expect(answered).not.toContain(word);
    }
  });

  it("changes nothing when no confirmed offer is blocked", async () => {
    const { carriers } = harness(rules);
    expect(await carriers.onPrice(priceInput(P, [flight("AF")]))).toBeUndefined();
  });

  it.each(["flights.price", "checkout.complete", "flights.upsell", "checkout.setAncillaries"])(
    "refuses %s, which lists 409 SOLD_OUT",
    async (operation) => {
      const { carriers } = harness(rules);
      expect(await carriers.onPrice(priceInput(P, [flight("IB")], operation))).toEqual({
        refuse: expect.any(AppError),
      });
    },
  );

  it.each([...PRICED_OFFER_LOADS])("leaves the load %s as it is and reads no rule", async (operation) => {
    const { carriers, reader } = harness(rules);
    expect(await carriers.onPrice(priceInput(P, [flight("IB")], operation))).toBeUndefined();
    expect(reader.rules).not.toHaveBeenCalled();
  });

  it("the loads are flights.getAncillaries and flights.getFareRules alone", () => {
    expect([...PRICED_OFFER_LOADS].sort()).toEqual(["flights.getAncillaries", "flights.getFareRules"]);
  });
});

describe("a read that fails fails the hook (hook-failure-fails-closed)", () => {
  it("throws when the rules cannot be read, before any owner is read", async () => {
    const { carriers, reader, cache } = harness([]);
    reader.rules.mockRejectedValueOnce(new Error("platform read failed"));
    await expect(carriers.onSearch(searchInput(P, [flight("IB")]))).rejects.toThrow("platform read failed");
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("throws when the source's owner cannot be read", async () => {
    for (const failing of ["supplySourceOfId", "supplySource"] as const) {
      const { carriers, cache } = harness([block(RULE_1, { carriers: ["IB"] })]);
      cache[failing].mockRejectedValueOnce(new Error("platform read failed"));
      await expect(carriers.onPrice(priceInput(P, [flight("IB")]))).rejects.toThrow("platform read failed");
    }
  });
});

describe("through the engine with the fake adapter (OBE-191 steps 1 to 4)", () => {
  const supplySource = (supplier: string, supplyId: string): SupplySource =>
    Object.freeze({
      supplier,
      supplyId,
      tenantId: TENANT,
      environment: "test",
      connectionId: `sc_${supplier}`,
    });

  function engineOf(rules: readonly SupplyRule[]) {
    const pkfare = new FakeAdapter({ supplier: "pkfare" });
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
    const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const engine = new SupplyEngine(directory, h.carriers.bindings, logger as unknown as PinoLogger);
    return { ...h, engine, pkfare, amadeus, logger };
  }

  const context = (operation = "flights.search") =>
    fakeCallContext({ tenantId: TENANT, environment: "test", operation });

  function priceQuery(adapter: FakeAdapter, offers: readonly NeutralOffer[]): PriceQuery {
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
    };
  }

  it("[OBE-191 AC2] Search: the Velexis source loses its blocked offers, counted as dropped; the own source keeps all", async () => {
    const { engine, pkfare, amadeus } = engineOf([block(RULE_1, { carriers: ["IB"] })]);
    const velexis = [flight("IB"), flight("AF")];
    const own = [flight("IB"), flight("AF")];
    pkfare.scriptSearch({ outcome: "ok", offers: velexis });
    amadeus.scriptSearch({ outcome: "ok", offers: own });
    const answer = await engine.search(context(), SIMPLE);
    if (answer.kind !== "searched") {
      throw new Error("searched");
    }
    expect(answer.sources.map((source) => [source.source.supplier, source.outcome])).toEqual([
      ["amadeus", "ok"],
      ["pkfare", "ok"],
    ]);
    expect(answer.sources[0]).toMatchObject({ dropped: 0 });
    expect(answer.sources[1]).toMatchObject({ dropped: 1 });
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual([
      own[0]?.supplierOfferRef,
      own[1]?.supplierOfferRef,
      velexis[1]?.supplierOfferRef,
    ]);
  });

  it("Search: a source whose every offer is blocked answers empty, its offers counted as dropped", async () => {
    const { engine, pkfare, amadeus } = engineOf([
      block(RULE_1, { carriers: ["IB"], supplyIds: [VELEXIS_P.supplyId] }),
    ]);
    pkfare.scriptSearch({ outcome: "ok", offers: [flight("IB"), flight("IB")] });
    amadeus.scriptSearch({ outcome: "ok", offers: [flight("AF")] });
    const answer = await engine.search(context(), SIMPLE);
    expect(answer.kind === "searched" && answer.sources[1]).toMatchObject({ outcome: "empty", dropped: 2 });
  });

  it("[OBE-191 AC2] Price: a blocked offer answers refused with 409 SOLD_OUT; another is priced as the adapter answered", async () => {
    const { engine, pkfare } = engineOf([block(RULE_1, { carriers: ["IB"] })]);
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const refused = await engine.price(context("flights.price"), row, priceQuery(pkfare, [flight("IB")]));
    expect(refused.outcome).toBe("refused");
    expect(refused.outcome !== "priced" && [refused.error.code, refused.error.status]).toEqual([
      "SOLD_OUT",
      409,
    ]);
    // The call was made: its record stays with the refusal.
    expect(refused.outcome !== "priced" && refused.call).not.toBeNull();
    const sent = vi.spyOn(pkfare.price, "send");
    const priced = await engine.price(context("flights.price"), row, priceQuery(pkfare, [flight("AF")]));
    expect(priced).toBe(await sent.mock.results[0]?.value);
    expect(priced.outcome).toBe("priced");
  });

  it("a read that fails closes Search and Price (503), and the log names the handler, never a rule", async () => {
    const { engine, pkfare, amadeus, reader, logger } = engineOf([block(RULE_1, { carriers: ["IB"] })]);
    pkfare.scriptSearch({ outcome: "ok", offers: [flight("IB")] });
    amadeus.scriptSearch({ outcome: "ok", offers: [flight("IB")] });
    reader.rules.mockRejectedValue(new Error(`rule ${CONTENT.join(" ")}`));
    const closed = await engine.search(context(), SIMPLE);
    expect(
      closed.kind === "searched" &&
        closed.sources.map((answer) => (answer.outcome === "failed" ? answer.error.code : answer.outcome)),
    ).toEqual(["SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE"]);
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    const price = await engine.price(context("flights.price"), row, priceQuery(pkfare, [flight("AF")]));
    expect(price.outcome !== "priced" && [price.outcome, price.error.code]).toEqual([
      "unavailable",
      "SERVICE_UNAVAILABLE",
    ]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ hook: "post-action", action: "price", handler: CARRIER_RULES, closed: true }),
      HOOK_FAILED_EVENT,
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        hook: "post-action",
        action: "search",
        handler: CARRIER_RULES,
        closed: true,
      }),
      HOOK_FAILED_EVENT,
    );
    const logged = JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls, logger.info.mock.calls]);
    for (const word of CONTENT) {
      expect(logged).not.toContain(word);
    }
  });

  it("[OBE-191 AC3] runs at the post-action points of Search and Price only, and on no money or servicing action", async () => {
    const { carriers, engine, pkfare, reader } = engineOf([block(RULE_1, { carriers: ["IB"] })]);
    expect(carriers.bindings.map(({ name, hook, action }) => ({ name, hook, action }))).toEqual([
      { name: CARRIER_RULES, hook: "post-action", action: "search" },
      { name: CARRIER_RULES, hook: "post-action", action: "price" },
    ]);
    expect(Object.isFrozen(carriers.bindings)).toBe(true);
    expect(() => checkBindings(carriers.bindings)).not.toThrow();
    // The hook policy lets those two points change their result, and neither is a money action.
    for (const { hook, action } of carriers.bindings) {
      expect([ACTION_POLICIES[action].hooks[hook], ACTION_POLICIES[action].money]).toEqual(["change", false]);
    }
    for (const action of SUPPLY_ACTIONS) {
      for (const hook of HOOKS) {
        const names = engine.handlersAt(action, hook).map(({ name }) => name);
        const bound = hook === "post-action" && (action === "search" || action === "price");
        expect(names, `${action} ${hook}`).toEqual(bound ? [CARRIER_RULES] : []);
      }
    }
    // A booking of a blocked carrier is still ticketed and serviced: no booking action reads a rule.
    const row = { supplier: "pkfare", supplyId: VELEXIS_P.supplyId };
    for (const action of BOOKING_ACTIONS) {
      const answer = await engine.run(action, context(`run.${action}`), row, {
        bookingId: "bkg_1",
        carrier: "IB",
      });
      expect(answer.outcome, action).toBe(pkfare.callsOf(`${action}.send`).at(-1)?.outcome);
    }
    expect(reader.rules).not.toHaveBeenCalled();
  });

  it("runs the bound function of each point", async () => {
    const { carriers } = harness([]);
    const onSearch = vi.spyOn(carriers, "onSearch");
    const onPrice = vi.spyOn(carriers, "onPrice");
    const [search, price] = carriers.bindings;
    const searched = searchInput(P, [flight("IB")]);
    const priced = priceInput(P, [flight("IB")]);
    await (search?.run as (value: SearchPostActionInput) => unknown)(searched);
    await (price?.run as (value: PricePostActionInput) => unknown)(priced);
    expect(onSearch).toHaveBeenCalledExactlyOnceWith(searched);
    expect(onPrice).toHaveBeenCalledExactlyOnceWith(priced);
  });
});
