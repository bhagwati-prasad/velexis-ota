// The adapter conformance suite, part 1 (OBE-122; multi-supplier plan §4.1, §4.2 "Proof" and §4.15, plan key E2-15;
// ADR-0030 items 1, 4 and 13; OADR-0019 items 1, 2, 8 and 9): one function, `conformancePart1`, that takes a harness
// (harness.ts) and runs the same cases against any adapter. The Amadeus adapter runs it with its stub
// (test/integration/supply/conformance-amadeus.int.test.ts), the fake with its scripts (conformance-fake.int.test.ts),
// and OBE-166 runs it for PKFare; no case is copied. Part 2 (OBE-140) adds Create order, Find order, ticketing, Read
// order, Cancel or release, service requests and notifications beside it.
//
// The cases, one test each (`PART_1_CASES`, in this order):
//   - capabilities: a value of its row's values for every row of the declaration (`CAPABILITY_ROWS`), and nothing done
//     that the declaration says is missing: a query beyond the search limits, that the contract allows, is never
//     prepared (`skipped` with its reason, or a problem of the request) and nothing reaches the supplier;
//   - search: `prepare` is pure (the same query, frozen, at two other clocks, gives the same answer, and nothing reaches
//     the supplier); each scenario answers its outcome of `SEARCH_OUTCOMES`; every offer is a neutral offer with a
//     supplier offer reference, unique in the answer; an unreadable offer is counted and left out;
//   - read: the readers read back what the adapter stored (the offers' payloads, the priced answer, as a jsonb column
//     gives them back) and refuse another supplier's data and garbage;
//   - price: a scenario gives each of `priced`, `sold_out`, `refused` and `unavailable`, and no other outcome;
//   - deadlines: an answer held past the source's deadline gives `timed_out` for Search and `unavailable` for Price, at
//     the deadline, and the supplier never answers the call (it was aborted);
//   - redaction: the scenario's secret, token and contact values are in no call-log row, log line or error, and no key,
//     signature, card number or document number is stored;
//   - no supplier name in neutral output: outside the stored payloads that only the adapter's readers open, outcomes,
//     offers, priced offers and public errors hold no supplier name, no supplier error code or title and no payload.
// Every case runs its own scenarios, so each fails alone; `runCase` runs one against any harness, which the suite's own
// test uses to prove that a broken fake fails the matching case (broken-fakes.ts).
//
// The capability rows: the case checks the rows of `CAPABILITY_ROWS` as the base has them, the five of plan §4.2.
// OBE-121 adds the row `upsell` (a boolean) and merges before this task: `ROW_CHECKS` names every row by type, so the
// merge does not compile until the integrator adds the upsell row's check (`upsell: (value, where) => expect(typeof
// value, where).toBe("boolean")`), and with it the case covers upsell. Proposed (lead), made after the owner's go for
// wave 76 and named in the wave's report, where the owner may change it: the names `conformancePart1`, `runCase`,
// `caseNamed`, `PART_1_CASES`, `ConformanceCase`, `ROW_CHECKS`, `BASE_QUERY` and the case names, the base query of the
// cases (a one-way SIMPLE search Madrid to Paris Orly on 2027-01-15 for one adult, in EUR), the planted traveller of the
// redaction case, and that the capability case has nothing to refuse for a source whose search limits are the
// contract's own (the bound of journeys read from the OTA document). 2026-11-30: accepted with the owner's go for wave
// 77 ("and then start wave 77").
// 2026-11-30, at this task's merge after OBE-121's: `ROW_CHECKS` has the upsell row's check, so the capability case
// checks all six rows of `CAPABILITY_ROWS`.
// 2026-12-01 (OBE-131): the declaration gains a seventh row, `cardFeeQuote` (a boolean), so `ROW_CHECKS` gains its
// check, the same as the upsell's, and the capability case checks all seven rows; the case names do not change.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the row's check (a boolean). 2026-12-02: accepted with the owner's go for wave 79.
// 2026-12-08 (OBE-129): the declaration gains an eighth row, `paymentMethods` (`collected` and `airlineCard`, each a
// boolean), so `ROW_CHECKS` gains its check, as the extras' is (exactly those members, each a boolean), and the
// capability case checks all eight rows; no other check and no case name changes. `part-1.ts` joined OBE-129's Files by
// the owner's yes of 2026-12-08. Proposed (lead), made after the owner's go for wave 82 and named in the wave's report,
// where the owner may change it: the row's check.
// 2026-12-09: accepted with the owner's go for wave 83.
// 2026-12-09 (OBE-137): the declaration gains a ninth row, `updateOrder` (a boolean: the source changes an order's contact
// and traveller details), so `ROW_CHECKS` gains its check, the same as the upsell's, and the capability case checks all
// nine rows; no other check and no case name changes. `part-1.ts` joined OBE-137's Files by the lead's pre-approval of
// 2026-12-09 for a new row. Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where
// the owner may change it: the row's check.
// 2026-12-10: accepted with the owner's go for wave 84.
// 2026-12-09 (OBE-140): part 2 (part-2.ts) reuses four helpers of this file, now exported: `searchedOffers`, `price` with
// its `PriceRun`, and `expectCallLogRow`; no case of part 1 changes.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OTA_OPENAPI_DOCUMENT } from "../../../src/common/http/openapi-validation.interceptor";
import { newId } from "../../../src/common/ids";
import {
  CAPABILITY_ROWS,
  EXTRAS,
  FIND_ORDER_MODES,
  PAYMENT_METHODS,
  PRICE_OUTCOMES,
  SEARCH_OUTCOMES,
  SEARCH_SKIP_REASONS,
  SERVICE_MODES,
  SERVICE_OPERATIONS,
  TICKET_ISSUANCE,
  TICKET_PAYMENT,
  type CapabilityRow,
  type PriceCallResult,
  type PriceOffer,
  type PriceQuery,
  type SearchCallResult,
  type SearchedOffer,
  type SearchQuery,
  type SearchSkipReason,
} from "../../../src/supply/interface";
import { FakeAdapter } from "../fake-adapter";
import {
  expectNeutralOffer,
  expectNoCardNumber,
  expectNoErrorCode,
  expectNoneFound,
  frozenCopy,
  fullErrorText,
  neutralError,
  publicError,
  storedCopy,
  textOf,
  type Hidden,
  type Place,
} from "./checks";
import type { ConformanceHarness, PriceScenario, SearchScenario } from "./harness";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One case of the suite: its name and its run against a harness; it fails with an assertion. */
export interface ConformanceCase {
  readonly name: string;
  run(harness: ConformanceHarness): Promise<void>;
}

/** The base query of the cases: a one-way SIMPLE search Madrid → Paris Orly for one adult, in EUR. */
export const BASE_QUERY: SearchQuery = Object.freeze({
  request: Object.freeze({
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: "2027-01-15",
    adults: 1,
  }) as SearchQuery["request"],
  currency: "EUR",
  defaults: Object.freeze({ maxResults: 50 }),
  scope: "customer",
});

// ---- Calls, as the engine makes them ------------------------------------------------------------------------------

interface SearchRun {
  readonly query: SearchQuery;
  readonly requestId: string;
  readonly result: SearchCallResult;
  readonly elapsedMs: number;
}

export interface PriceRun {
  readonly query: PriceQuery;
  readonly requestId: string;
  readonly result: PriceCallResult;
  readonly elapsedMs: number;
}

/** A Search of `scenario`, prepared and sent; the signal aborts at the source's deadline, as the engine's does. */
async function search(harness: ConformanceHarness, scenario: SearchScenario): Promise<SearchRun> {
  const query = await harness.searchScenario(scenario, BASE_QUERY);
  const prepared = harness.adapter.search.prepare(query);
  expect(prepared.kind, `prepare of the ${scenario} query`).toBe("prepared");
  if (prepared.kind !== "prepared") {
    throw new Error("unreachable");
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), harness.searchDeadlineMs);
  const context = harness.context("flights.search", deadline.signal);
  const started = performance.now();
  try {
    const result = await harness.run(() => harness.adapter.search.send(context, prepared.request));
    return { query, requestId: context.requestId, result, elapsedMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** The offers of an `ok` Search (at least one). */
export async function searchedOffers(harness: ConformanceHarness): Promise<readonly SearchedOffer[]> {
  const { result } = await search(harness, "ok");
  expect(result.outcome, "the ok search").toBe("ok");
  return result.outcome === "ok" ? result.offers : [];
}

/** A searched offer as Price takes it: a stored offer's id, its reference, its stored payload, travellers, currency. */
function priceOffer(searched: SearchedOffer): PriceOffer {
  return {
    id: newId("off"),
    supplierOfferRef: searched.offer.supplierOfferRef,
    payload: storedCopy(searched.payload),
    travelerIds: searched.offer.travelerPricings.map((pricing) => pricing.travelerId),
    currency: searched.offer.price.currency,
  };
}

/** A Price of `scenario` for `offers`; the signal aborts at the deadline only where the harness says it does. */
export async function price(
  harness: ConformanceHarness,
  scenario: PriceScenario,
  offers: readonly SearchedOffer[],
  body: PriceQuery["body"] = {},
): Promise<PriceRun> {
  const query = await harness.priceScenario(scenario, {
    offers: offers.map(priceOffer),
    body,
    include: [],
    forceClass: false,
  });
  const deadline = new AbortController();
  const timer = harness.priceDeadline.abortsSignal
    ? setTimeout(() => deadline.abort(), harness.priceDeadline.ms)
    : undefined;
  const context = harness.context("flights.price", deadline.signal);
  const started = performance.now();
  try {
    const result = await harness.run(() => harness.adapter.price.send(context, query));
    return { query, requestId: context.requestId, result, elapsedMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** For an adapter that writes the call log: the row of the answer's call is among the rows of its request id. */
export async function expectCallLogRow(
  harness: ConformanceHarness,
  run: {
    readonly requestId: string;
    readonly result: { readonly call: { supplierRequestId: string | null } | null };
  },
  where: string,
): Promise<void> {
  if (!harness.writesCallLog) {
    return;
  }
  const id = run.result.call?.supplierRequestId;
  expect(typeof id, `${where}: the call names its call-log row`).toBe("string");
  const rows = await harness.callLog(run.requestId);
  expect(
    rows.map((row) => row["id"]),
    `${where}: the call-log rows of the call`,
  ).toContain(id);
}

// ---- Capabilities -------------------------------------------------------------------------------------------------

const CURRENCY = /^[A-Z]{3}$/;

/** `value` is an object with exactly the members `members`. */
function exactMembers(
  value: unknown,
  members: readonly string[],
  where: string,
): asserts value is JsonObject {
  expect(isRecord(value), `${where} is an object`).toBe(true);
  expect(Object.keys(value as JsonObject).sort(), `${where}: its members`).toEqual([...members].sort());
}

/**
 * The check of each row's value, one per row of `CAPABILITY_ROWS`: the mapped type names every row, so a row added to
 * the declaration does not compile until its check is here (see the file header for the rows `upsell`,
 * `cardFeeQuote`, `paymentMethods` and `updateOrder`).
 */
export const ROW_CHECKS: { readonly [R in CapabilityRow]: (value: unknown, where: string) => void } = {
  searchLimits: (value, where) => {
    exactMembers(value, ["maxJourneys", "maxTravellers", "currencies"], where);
    for (const limit of ["maxJourneys", "maxTravellers"] as const) {
      const n = value[limit];
      expect(
        typeof n === "number" && Number.isInteger(n) && n >= 1,
        `${where}.${limit}: a whole number of 1 or more`,
      ).toBe(true);
    }
    const currencies = value["currencies"];
    expect(
      currencies === "any" ||
        (Array.isArray(currencies) &&
          currencies.length > 0 &&
          currencies.every((code) => typeof code === "string" && CURRENCY.test(code))),
      `${where}.currencies: "any" or ISO 4217 codes`,
    ).toBe(true);
  },
  extras: (value, where) => {
    exactMembers(value, EXTRAS, where);
    for (const extra of EXTRAS) {
      expect(typeof value[extra], `${where}.${extra}`).toBe("boolean");
    }
  },
  findOrder: (value, where) => {
    expect(FIND_ORDER_MODES, where).toContain(value);
  },
  ticketing: (value, where) => {
    exactMembers(value, ["issuance", "payment", "ticketNumbersMayBeAbsent"], where);
    expect(TICKET_ISSUANCE, `${where}.issuance`).toContain(value["issuance"]);
    expect(TICKET_PAYMENT, `${where}.payment`).toContain(value["payment"]);
    expect(typeof value["ticketNumbersMayBeAbsent"], `${where}.ticketNumbersMayBeAbsent`).toBe("boolean");
  },
  servicing: (value, where) => {
    exactMembers(value, SERVICE_OPERATIONS, where);
    for (const operation of SERVICE_OPERATIONS) {
      expect(SERVICE_MODES, `${where}.${operation}`).toContain(value[operation]);
    }
  },
  upsell: (value, where) => expect(typeof value, where).toBe("boolean"),
  cardFeeQuote: (value, where) => expect(typeof value, where).toBe("boolean"),
  paymentMethods: (value, where) => {
    exactMembers(value, PAYMENT_METHODS, where);
    for (const method of PAYMENT_METHODS) {
      expect(typeof value[method], `${where}.${method}`).toBe("boolean");
    }
  },
  updateOrder: (value, where) => expect(typeof value, where).toBe("boolean"),
};

/**
 * The most journeys of an ADVANCED search the contract allows: `maxItems` of `FlightSearchAdvancedQuery.
 * originDestinations` in the OTA document, which the request validation enforces before any adapter sees a query.
 * Read from the document, so the case follows the contract.
 */
function contractMaxJourneys(): number {
  const document = parse(readFileSync(OTA_OPENAPI_DOCUMENT, "utf8")) as {
    components?: { schemas?: Record<string, { properties?: Record<string, { maxItems?: unknown }> }> };
  };
  const bound =
    document.components?.schemas?.["FlightSearchAdvancedQuery"]?.properties?.["originDestinations"]?.maxItems;
  expect(Number.isInteger(bound), "the contract's maxItems of originDestinations").toBe(true);
  return bound as number;
}

/** A SIMPLE query of the base route for `seated` travellers who take a seat (adults, then children). */
function seatedQuery(seated: number): SearchQuery {
  const adults = Math.min(9, seated);
  return {
    ...BASE_QUERY,
    request: { ...BASE_QUERY.request, adults, ...(seated > adults ? { children: seated - adults } : {}) },
  } as SearchQuery;
}

/** An ADVANCED query of `journeys` journeys there and back between Madrid and Paris Orly, for one adult. */
function journeysQuery(journeys: number): SearchQuery {
  const originDestinations = Array.from({ length: journeys }, (_, index) => ({
    id: String(index + 1),
    originLocationCode: index % 2 === 0 ? "MAD" : "ORY",
    destinationLocationCode: index % 2 === 0 ? "ORY" : "MAD",
    departureDateTimeRange: { date: `2027-01-${String(15 + index).padStart(2, "0")}` },
  }));
  return {
    ...BASE_QUERY,
    request: {
      mode: "advanced",
      query: { originDestinations, travelers: [{ id: "1", travelerType: "ADULT" }], sources: ["GDS"] },
    },
  } as unknown as SearchQuery;
}

const capabilityValues: ConformanceCase = {
  name: "capabilities: a value of its row for every capability of the declaration",
  run(harness) {
    const declaration: unknown = harness.adapter.capabilities;
    exactMembers(declaration, CAPABILITY_ROWS, "the declaration");
    for (const row of CAPABILITY_ROWS) {
      ROW_CHECKS[row](declaration[row], `capabilities.${row}`);
    }
    return Promise.resolve();
  },
};

const capabilityMissing: ConformanceCase = {
  name: "capabilities: nothing that the declaration says is missing is done",
  async run(harness) {
    const limits = harness.adapter.capabilities.searchLimits;
    const beyond: Array<{ readonly reason: SearchSkipReason; readonly query: SearchQuery }> = [];
    // Travellers: the contract's SIMPLE mode seats up to 17 (9 adults, 8 children).
    if (limits.maxTravellers < 17) {
      beyond.push({ reason: "travellers", query: seatedQuery(limits.maxTravellers + 1) });
    }
    // Journeys: SIMPLE gives 2 with a return date, ADVANCED up to the contract's bound, which no query exceeds.
    if (limits.maxJourneys < 2) {
      beyond.push({
        reason: "journeys",
        query: { ...BASE_QUERY, request: { ...BASE_QUERY.request, returnDate: "2027-01-22" } } as SearchQuery,
      });
    } else if (limits.maxJourneys < contractMaxJourneys()) {
      beyond.push({ reason: "journeys", query: journeysQuery(limits.maxJourneys + 1) });
    }
    // Currencies: a search in a currency the source does not quote.
    if (limits.currencies !== "any") {
      const other = ["EUR", "USD", "GBP", "JPY", "CHF", "SEK"].find(
        (code) => !limits.currencies.includes(code),
      );
      beyond.push({ reason: "currency", query: { ...BASE_QUERY, currency: other ?? "XTS" } });
    }
    // A source whose limits are the contract's own declares nothing missing here: no query the contract allows is
    // beyond them, so there is nothing to refuse.
    if (beyond.length === 0) {
      return;
    }
    await harness.searchScenario("ok", BASE_QUERY);
    for (const { reason, query } of beyond) {
      const answer = harness.adapter.search.prepare(query);
      expect(answer.kind, `a query beyond the ${reason} limit is not prepared`).not.toBe("prepared");
      if (answer.kind === "skipped") {
        expect(SEARCH_SKIP_REASONS).toContain(answer.reason);
        expect(answer.reason, "the skip reason").toBe(reason);
      } else if (answer.kind === "problem") {
        expect(typeof answer.problem.path === "string" && typeof answer.problem.code === "string").toBe(true);
      }
    }
    expect(await harness.supplierCalls(), "requests that reached the supplier").toEqual([]);
  },
};

// ---- Search and read ----------------------------------------------------------------------------------------------

/** What an answer of Search holds beside its outcome, checked against the interface. */
function expectSearchResult(result: SearchCallResult, where: string): void {
  expect(SEARCH_OUTCOMES, `${where}: an outcome of the set`).toContain(result.outcome);
  if (result.outcome === "ok") {
    expect(result.offers.length, `${where}: offers`).toBeGreaterThan(0);
    result.offers.forEach((searched, index) =>
      expectNeutralOffer(searched.offer, `${where}.offers[${index}]`),
    );
    const refs = result.offers.map((searched) => searched.offer.supplierOfferRef);
    expect(new Set(refs).size, `${where}: supplier offer references are unique`).toBe(refs.length);
    expect(Number.isInteger(result.unreadable) && result.unreadable >= 0, `${where}.unreadable`).toBe(true);
    expect(
      isRecord(result.cityOfAirport) &&
        Object.values(result.cityOfAirport).every((code) => typeof code === "string"),
      `${where}.cityOfAirport`,
    ).toBe(true);
  } else if (result.outcome === "empty") {
    expect(Number.isInteger(result.unreadable) && result.unreadable >= 0, `${where}.unreadable`).toBe(true);
  } else {
    expect(result.error, `${where}: the public error`).toBeInstanceOf(AppError);
  }
}

const searchPure: ConformanceCase = {
  name: "search: prepare is pure",
  async run(harness) {
    const query = await harness.searchScenario("ok", BASE_QUERY);
    const answers: unknown[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const at of ["2027-01-01T00:00:00Z", "2031-06-30T12:00:00Z"]) {
        vi.setSystemTime(new Date(at));
        answers.push(harness.adapter.search.prepare(frozenCopy(query)));
      }
    } finally {
      vi.useRealTimers();
    }
    answers.push(harness.adapter.search.prepare(storedCopy(query)));
    expect((answers[0] as { kind: string }).kind, "the base query is prepared").toBe("prepared");
    expect(answers[1], "the same query at another clock").toEqual(answers[0]);
    expect(answers[2], "the same query again").toEqual(answers[0]);
    expect(await harness.supplierCalls(), "requests that reached the supplier").toEqual([]);
  },
};

const searchOutcomes: ConformanceCase = {
  name: "search: each scenario answers its outcome of the set, with neutral offers",
  async run(harness) {
    for (const scenario of ["ok", "empty", "failed"] as const) {
      const run = await search(harness, scenario);
      expectSearchResult(run.result, scenario);
      expect(run.result.outcome, `the outcome of ${scenario}`).toBe(scenario);
      if (run.result.outcome !== "failed") {
        await expectCallLogRow(harness, run, scenario);
      }
    }
  },
};

const searchUnreadable: ConformanceCase = {
  name: "search: an unreadable offer is counted and left out",
  async run(harness) {
    const ok = await searchedOffers(harness);
    const { result } = await search(harness, "unreadable");
    expectSearchResult(result, "unreadable");
    expect(result.outcome, "an answer with readable offers").toBe("ok");
    if (result.outcome !== "ok") {
      return;
    }
    expect(result.unreadable, "the unreadable offers").toBe(1);
    expect(
      result.offers.map((searched) => searched.offer.supplierOfferRef),
      "the readable offers, in order",
    ).toEqual(ok.slice(1).map((searched) => searched.offer.supplierOfferRef));
  },
};

/** Another supplier's stored data: a payload and a pricing answer of a fake of another name, and the harness's own. */
function foreignData(harness: ConformanceHarness, offers: readonly SearchedOffer[]) {
  const other = new FakeAdapter({ supplier: `${harness.adapter.supplier}-other` });
  const payloads = offers.map((searched) => other.payloadOf(searched.offer));
  return {
    offers: [...payloads, ...(harness.foreignData?.offers ?? [])],
    pricingAnswers: [
      { supplier: other.supplier, data: {}, flightOffers: payloads, warnings: undefined },
      ...(harness.foreignData?.pricingAnswers ?? []),
    ],
  };
}

const GARBAGE: readonly unknown[] = [null, undefined, 42, "offer", [], {}, { data: { flightOffers: [] } }];

const readBack: ConformanceCase = {
  name: "read: the readers read back what the adapter stored and refuse another supplier's data",
  async run(harness) {
    const { readers } = harness;
    expect(readers.supplier, "the readers' supplier").toBe(harness.adapter.supplier);
    const offers = await searchedOffers(harness);
    offers.forEach((searched, index) => {
      expect(readers.offer.readOffer(storedCopy(searched.payload)), `stored offer ${index}`).toEqual(
        storedCopy(searched.offer),
      );
    });
    const { query, result } = await price(harness, "priced", offers.slice(0, 1));
    expect(result.outcome, "the priced scenario").toBe("priced");
    if (result.outcome !== "priced") {
      return;
    }
    const requested = query.offers.map(({ id, supplierOfferRef, currency }) => ({
      id,
      supplierOfferRef,
      currency,
    }));
    const confirmed = readers.pricedOffer.confirmedOffers(
      requested,
      readers.pricedOffer.readPricingReply(storedCopy(result.response)),
    );
    expect(storedCopy(confirmed), "the stored priced answer, read back").toEqual(
      storedCopy(result.pricedOffer.offers),
    );

    const foreign = foreignData(harness, offers);
    foreign.offers.forEach((payload, index) => {
      expect(
        readers.offer.readOffer(storedCopy(payload)),
        `another supplier's offer ${index}`,
      ).toBeUndefined();
    });
    foreign.pricingAnswers.forEach((answer, index) => {
      expect(
        readers.pricedOffer.confirmedOffers(
          requested,
          readers.pricedOffer.readPricingReply(storedCopy(answer)),
        ),
        `another supplier's pricing answer ${index}`,
      ).toBeUndefined();
    });
    GARBAGE.forEach((value, index) => {
      expect(readers.offer.readOffer(value), `garbage ${index} as an offer`).toBeUndefined();
      expect(
        readers.pricedOffer.confirmedOffers(requested, readers.pricedOffer.readPricingReply(value)),
        `garbage ${index} as a pricing answer`,
      ).toBeUndefined();
    });
  },
};

// ---- Price --------------------------------------------------------------------------------------------------------

/** What an answer of Price holds beside its outcome, checked against the query and the interface. */
function expectPriceResult(run: PriceRun, where: string): void {
  const { query, result } = run;
  expect(PRICE_OUTCOMES, `${where}: an outcome of the set`).toContain(result.outcome);
  if (result.outcome === "priced") {
    const offers = result.pricedOffer.offers;
    expect(
      offers.map((offer) => offer.offerId),
      `${where}: the offers of the query, in its order`,
    ).toEqual(query.offers.map((offer) => offer.id));
    expect(
      offers.map((offer) => offer.supplierOfferRef),
      `${where}: their references`,
    ).toEqual(query.offers.map((offer) => offer.supplierOfferRef));
    offers.forEach((offer, index) => {
      expectNeutralOffer(offer.parsed, `${where}.offers[${index}].parsed`);
      expect(offer.parsed.price.currency, `${where}.offers[${index}]: the currency asked`).toBe(
        query.offers[index]?.currency,
      );
    });
    expect(result.response, `${where}: the answer to store`).toBeDefined();
  } else {
    expect(result.error, `${where}: the public error`).toBeInstanceOf(AppError);
  }
}

const priceOutcomes: ConformanceCase = {
  name: "price: a scenario gives each of priced, sold_out, refused and unavailable",
  async run(harness) {
    const offers = (await searchedOffers(harness)).slice(0, 1);
    for (const scenario of ["priced", "sold_out", "refused", "unavailable"] as const) {
      const run = await price(harness, scenario, offers);
      expectPriceResult(run, scenario);
      expect(run.result.outcome, `the outcome of ${scenario}`).toBe(scenario);
      if (run.result.outcome === "priced") {
        await expectCallLogRow(harness, run, scenario);
      }
    }
  },
};

// ---- Deadlines ----------------------------------------------------------------------------------------------------

/** The call ended at its deadline, before the held answer, and the supplier never answered it. */
async function expectAbortedAtDeadline(
  harness: ConformanceHarness,
  elapsedMs: number,
  deadlineMs: number,
  where: string,
): Promise<void> {
  expect(elapsedMs, `${where}: not before the deadline`).toBeGreaterThanOrEqual(deadlineMs * 0.9);
  expect(elapsedMs, `${where}: before the held answer`).toBeLessThan(harness.heldMs);
  const calls = await harness.supplierCalls();
  expect(calls.length, `${where}: the call reached the supplier`).toBeGreaterThan(0);
  expect(
    calls.filter((call) => call.answered),
    `${where}: calls the supplier answered, which the deadline should have aborted`,
  ).toEqual([]);
}

const searchDeadline: ConformanceCase = {
  name: "deadlines: an answer held past the source's deadline gives timed_out for Search, and the call is aborted",
  async run(harness) {
    const run = await search(harness, "held");
    expectSearchResult(run.result, "held");
    expect(run.result.outcome, "a held Search").toBe("timed_out");
    await expectAbortedAtDeadline(harness, run.elapsedMs, harness.searchDeadlineMs, "Search");
  },
};

const priceDeadline: ConformanceCase = {
  name: "deadlines: an answer held past the source's deadline gives unavailable for Price, and the call is aborted",
  async run(harness) {
    const offers = (await searchedOffers(harness)).slice(0, 1);
    const run = await price(harness, "held", offers);
    expectPriceResult(run, "held");
    expect(run.result.outcome, "a held Price").toBe("unavailable");
    await expectAbortedAtDeadline(harness, run.elapsedMs, harness.priceDeadline.ms, "Price");
  },
};

// ---- Redaction ----------------------------------------------------------------------------------------------------

/** The planted traveller of the redaction case: a contact and a passport the supplier gets with the Price request. */
function plantedTraveller(travelerId: string) {
  const hex = randomBytes(4).toString("hex");
  const email = `conformance.${hex}@example.com`;
  // A number of Ofcom's range for drama (+44 7700 900000 to 900999), which reaches no one.
  const phone = `7700900${String(randomBytes(2).readUInt16BE() % 1000).padStart(3, "0")}`;
  const document = `C${hex.toUpperCase()}${randomBytes(1).toString("hex").toUpperCase()}`;
  const traveler = {
    id: travelerId,
    dateOfBirth: "1990-02-15",
    gender: "FEMALE",
    name: { firstName: "TESTA", lastName: "SAMPLE" },
    contact: {
      emailAddress: email,
      phones: [{ deviceType: "MOBILE", countryCallingCode: "44", number: phone }],
    },
    documents: [
      {
        documentType: "PASSPORT",
        number: document,
        expiryDate: "2031-05-01",
        issuanceCountry: "ES",
        nationality: "ES",
        holder: true,
      },
    ],
  };
  return { traveler, email, phone, document };
}

const redaction: ConformanceCase = {
  name: "redaction: no secret, token or contact value in a call-log row, log line or error; nothing stored holds a key, signature, card or document number",
  async run(harness) {
    const mark = harness.logLines().length;
    const ok = await search(harness, "ok");
    const failed = await search(harness, "failed");
    expect(ok.result.outcome, "the ok search").toBe("ok");
    const offers = ok.result.outcome === "ok" ? ok.result.offers.slice(0, 1) : [];
    const travelerId = offers[0]?.offer.travelerPricings[0]?.travelerId ?? "1";
    const planted = plantedTraveller(travelerId);
    const body = { travelers: [planted.traveler] } as unknown as PriceQuery["body"];
    const priced = await price(harness, "priced", offers, body);
    const notPriced = [
      await price(harness, "sold_out", offers, body),
      await price(harness, "unavailable", offers, body),
    ];
    expect(priced.result.outcome, "the priced scenario").toBe("priced");
    const values = await harness.planted();

    const runs: Array<SearchRun | PriceRun> = [ok, failed, priced, ...notPriced];
    const rows = (await Promise.all(runs.map(async (run) => await harness.callLog(run.requestId)))).flat();
    if (harness.writesCallLog) {
      await expectCallLogRow(harness, priced, "the priced call");
    }
    const callLog: Place[] = rows.map((row, index) => ({
      where: `call-log row ${index}`,
      text: textOf(row),
    }));
    const logs: Place[] = harness
      .logLines()
      .slice(mark)
      .map((line, index) => ({ where: `log line ${mark + index}`, text: line }));
    const errors: Place[] = runs.flatMap((run, index) =>
      "error" in run.result
        ? [{ where: `the error of call ${index}`, text: fullErrorText(run.result.error) }]
        : [],
    );
    const stored: Place[] = [
      ...callLog,
      ...(ok.result.outcome === "ok"
        ? ok.result.offers.map((searched, index) => ({
            where: `stored offer ${index}`,
            text: textOf(searched.payload),
          }))
        : []),
      ...(priced.result.outcome === "priced"
        ? [
            { where: "the stored pricing answer", text: textOf(priced.result.response) },
            ...priced.result.pricedOffer.offers.map((offer, index) => ({
              where: `confirmed offer ${index}`,
              text: textOf(offer.payload),
            })),
          ]
        : []),
    ];
    const credentials: Hidden[] = [
      ...values.secrets.map((value) => ({ what: "the secret", value })),
      ...values.tokens.map((value) => ({ what: "a token", value })),
    ];
    expectNoneFound(
      [...callLog, ...logs, ...errors],
      [
        ...credentials,
        { what: "the contact e-mail address", value: planted.email },
        { what: "the contact phone number", value: planted.phone },
      ],
    );
    expectNoneFound(
      [...stored, ...logs],
      [
        ...credentials,
        ...values.keys.map((value) => ({ what: "a key", value })),
        ...values.signatures.map((value) => ({ what: "a signature", value })),
        { what: "the document number", value: planted.document },
      ],
    );
    expectNoCardNumber([...stored, ...logs, ...errors]);
  },
};

// ---- No supplier name in neutral output ---------------------------------------------------------------------------

/** The neutral part of a Search answer: what business code reads of it, never the stored payload. */
function neutralSearch(result: SearchCallResult): unknown {
  switch (result.outcome) {
    case "ok":
      return {
        outcome: result.outcome,
        offers: result.offers.map((searched) => searched.offer),
        unreadable: result.unreadable,
        cityOfAirport: result.cityOfAirport,
      };
    case "empty":
      return { outcome: result.outcome, unreadable: result.unreadable };
    case "failed":
    case "timed_out":
      return { outcome: result.outcome, error: neutralError(result.error) };
  }
}

/** The neutral part of a Price answer: the confirmed offers' ids, references and readings, or the public error. */
function neutralPrice(result: PriceCallResult): unknown {
  return result.outcome === "priced"
    ? {
        outcome: result.outcome,
        offers: result.pricedOffer.offers.map(({ offerId, supplierOfferRef, parsed }) => ({
          offerId,
          supplierOfferRef,
          parsed,
        })),
      }
    : { outcome: result.outcome, error: neutralError(result.error) };
}

/** The stored payloads of an answer: what only the adapter's readers open. */
function payloadsOf(result: SearchCallResult | PriceCallResult): unknown[] {
  if (result.outcome === "ok") {
    return result.offers.map((searched) => searched.payload);
  }
  if (result.outcome === "priced") {
    return [result.response, ...result.pricedOffer.offers.map((offer) => offer.payload)];
  }
  return [];
}

const neutralOutput: ConformanceCase = {
  name: "no supplier name in neutral output: outcomes, offers, priced offers and errors",
  async run(harness) {
    const searches = [];
    for (const scenario of ["ok", "empty", "unreadable", "failed", "held"] as const) {
      searches.push({ scenario, run: await search(harness, scenario) });
    }
    const first = searches[0]?.run.result;
    const offers = first?.outcome === "ok" ? first.offers.slice(0, 1) : [];
    const prices = [];
    for (const scenario of ["priced", "sold_out", "refused", "unavailable"] as const) {
      prices.push({ scenario, run: await price(harness, scenario, offers) });
    }
    const results = [
      ...searches.map(({ scenario, run }) => ({
        where: `Search ${scenario}`,
        result: run.result as SearchCallResult | PriceCallResult,
        neutral: neutralSearch(run.result),
      })),
      ...prices.map(({ scenario, run }) => ({
        where: `Price ${scenario}`,
        result: run.result as SearchCallResult | PriceCallResult,
        neutral: neutralPrice(run.result),
      })),
    ];
    const neutral: Place[] = results.map(({ where, neutral: value }) => ({ where, text: textOf(value) }));
    expectNoneFound(
      neutral,
      [harness.adapter.supplier, ...harness.supplierTexts].map((value) => ({
        what: `the supplier's "${value}"`,
        value,
      })),
      { caseless: true },
    );
    expectNoErrorCode(
      results.flatMap(({ where, result }) =>
        "error" in result ? [{ where, text: textOf(publicError(result.error)) }] : [],
      ),
      harness.supplierErrorCodes,
    );
    const payloads: Hidden[] = results
      .flatMap(({ where, result }) =>
        payloadsOf(result).map((payload) => ({ what: `a payload of ${where}`, value: textOf(payload) })),
      )
      .filter(({ value }) => value.length >= 16);
    expectNoneFound(neutral, payloads);
  },
};

/** The cases of part 1, in the order the suite runs them. */
export const PART_1_CASES: readonly ConformanceCase[] = Object.freeze([
  capabilityValues,
  capabilityMissing,
  searchPure,
  searchOutcomes,
  searchUnreadable,
  readBack,
  priceOutcomes,
  searchDeadline,
  priceDeadline,
  redaction,
  neutralOutput,
]);

/** The case named `name`. */
export function caseNamed(name: string): ConformanceCase {
  const found = PART_1_CASES.find((entry) => entry.name.startsWith(name));
  if (found === undefined) {
    throw new Error(`no case of part 1 starts with ${JSON.stringify(name)}`);
  }
  return found;
}

/** Runs one case against `harness`: it fails with an assertion when the adapter does not conform. */
export async function runCase(entry: ConformanceCase, harness: ConformanceHarness): Promise<void> {
  await entry.run(harness);
}

/** The suite, part 1: one test per case against the harness `harness()` gives once the file's set-up ran. */
export function conformancePart1(name: string, harness: () => ConformanceHarness): void {
  describe(`adapter conformance, part 1: ${name}`, () => {
    for (const entry of PART_1_CASES) {
      it(`${entry.name} [OBE-122 AC1]`, async () => {
        await runCase(entry, harness());
      });
    }
  });
}
