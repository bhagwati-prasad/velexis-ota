// Unit tests of the two offer readers of SearchesService (OBE-118): `page` reads each stored offer of a page through
// the reader of its row's supplier, and `complete` reads an Amadeus answer through the Amadeus reader behind its guard,
// which checks the source the answer is stored under. Both are private steps; the tests call them directly with fakes
// of the services they use, because no other unit reaches them without a database.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FAKE_SUPPLIER } from "../../test/supply/fake-adapter";
import { APP_DIR } from "../config";
import type { RequestTenant } from "../tenancy/tenant-context";
import type { OfferScope } from "./offers.mapper";
import { AMADEUS_SOURCE, type SupplySourceRef } from "./offers.repository";
import type { ListedOffer, SearchRow } from "./searches.repository";
import { SearchesService } from "./searches.service";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "amadeus-stub", "fixtures");

/** The `body` of the stub's recorded Flight Offers Search answer: five one-way offers in EUR. */
const SEARCH_ANSWER = (
  JSON.parse(readFileSync(join(FIXTURES, "flight-offers-search/success.json"), "utf8")) as {
    body: { data: unknown[] };
  }
).body;
const NOW = new Date("2027-01-01T10:00:00.000Z");

/** The private steps under test, as the service holds them. */
interface Steps {
  complete(
    tenant: RequestTenant,
    searchId: string,
    prepared: unknown,
    reply: unknown,
    source: SupplySourceRef,
  ): Promise<void>;
  page(trx: unknown, search: SearchRow, scope: OfferScope, options: unknown): Promise<unknown>;
}

function searches(fakes: { repository?: object; tx?: object } = {}): Steps {
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new SearchesService(
    (fakes.tx ?? {}) as never,
    {} as never,
    {} as never,
    (fakes.repository ?? {}) as never,
    {} as never,
    {} as never,
    { now: () => NOW } as never,
    {} as never,
    {} as never,
    logger as never,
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

describe("the offers of a search answer", () => {
  it("reads an Amadeus answer only for an Amadeus source, and refuses the fake supplier's [OBE-118 AC1]", async () => {
    const complete = (source: SupplySourceRef): Promise<void> =>
      searches({ tx: { run: vi.fn(() => Promise.reject(new Error("the transaction"))) } }).complete(
        TENANT,
        SEARCH.id,
        { currency: "EUR", offerTtlMinutes: 20, minorUnits: 2 },
        { body: SEARCH_ANSWER, call: { durationMs: 1 } },
        source,
      );
    // An Amadeus source reads the answer and goes on to store its offers.
    await expect(complete(AMADEUS_SOURCE)).rejects.toThrow("the transaction");
    await expect(complete({ supplier: FAKE_SUPPLIER, supplyId: null })).rejects.toThrow(
      'the data of the supplier "fake" is not read as Amadeus data',
    );
  });
});
