// The PKFare adapter (OBE-160 steps 2 and 8; pkfare.adapter.ts): its declaration, one value for every row of plan
// §4.2, its members (the search call and, until OBE-162, a price call that answers `unavailable` and sends nothing),
// and how the engine reads the declaration: a search in a currency the source does not quote is skipped `currency`
// before its `prepare` runs (supply-engine.ts `quotesCurrency`), and a search within the limits is prepared. The search
// call (search-call.test.ts), its pure step (search-request.test.ts) and the reader (offer-reader.test.ts) have their
// own tests; the scan of the adapters' imports (amadeus.adapter.test.ts) covers this folder too.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { parseSearchDefaults } from "../../../shopping/offers.mapper";
import { SupplyEngine } from "../../engine/supply-engine";
import { ticketingPolicyOf } from "../../engine/ticketing-policy";
import { CAPABILITY_ROWS, type SearchQuery } from "../../interface";
import type { SupplySource } from "../../registry/supply-registry";
import { DEFAULT_PKFARE_LIMITS } from "./limits";
import { PKFARE_CAPABILITIES, PKFARE_SUPPLIER, PkfareAdapter } from "./pkfare.adapter";
import type { PkfareClient } from "./pkfare.client";
import { PkfarePriceCall } from "./price-call";
import { PkfareSearchCall } from "./search-call";
import type { PkfareTargets } from "./targets";

/** The adapter on a client and targets that fail if anything is sent. */
function adapter(): { adapter: PkfareAdapter; client: { call: ReturnType<typeof vi.fn> } } {
  const client = {
    call: vi.fn(() => Promise.reject(new Error("nothing is sent"))),
    timeoutMsOf: (name: keyof typeof DEFAULT_PKFARE_LIMITS.timeoutMs) =>
      DEFAULT_PKFARE_LIMITS.timeoutMs[name],
  };
  const targets: PkfareTargets = { target: () => Promise.reject(new Error("no target is read")) };
  return { adapter: new PkfareAdapter(client as unknown as PkfareClient, targets), client };
}

const SOURCE: SupplySource = Object.freeze({
  supplier: PKFARE_SUPPLIER,
  supplyId: "sup_0000000000000001",
  tenantId: "ten_fake",
  environment: "test",
  connectionId: "sc_pkfare",
});

const query = (currency: string): SearchQuery => ({
  request: {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: "2027-02-16",
    adults: 1,
  },
  currency,
  defaults: parseSearchDefaults({}),
  scope: "customer",
});

describe("the PKFare adapter's declaration [OBE-160]", () => {
  it("serves the supplier pkfare with a value for every row of plan §4.2", () => {
    const { adapter: pkfare } = adapter();
    expect(pkfare.supplier).toBe("pkfare");
    expect(pkfare.capabilities).toBe(PKFARE_CAPABILITIES);
    expect(Object.keys(PKFARE_CAPABILITIES).sort()).toEqual([...CAPABILITY_ROWS].sort());
    expect(PKFARE_CAPABILITIES).toEqual({
      // PKF-015 and the sandbox's one currency (PKF-016; PKF-017 assumed, Q17).
      searchLimits: { maxJourneys: 2, maxTravellers: 9, currencies: ["USD"] },
      extras: { bags: false, seats: false, afterBooking: false },
      // OrderDetail by PKFare's order number only (PKF-047; PKF-048 assumed): a lost answer goes to staff.
      findOrder: "none",
      // Ticketing deducts PKFare's credit and the ticket numbers come later (PKF-055; OADR-0020).
      ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
      servicing: { cancel: "request", void: "request", refund: "request", change: "request" },
      upsell: false,
      cardFeeQuote: false,
      paymentMethods: { collected: true, airlineCard: false },
      updateOrder: false,
    });
    expect(Object.isFrozen(PKFARE_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(PKFARE_CAPABILITIES.searchLimits)).toBe(true);
  });

  it("has its search call and its price call, and no member of a step its declaration skips", () => {
    const { adapter: pkfare } = adapter();
    expect(pkfare.search).toBeInstanceOf(PkfareSearchCall);
    expect(pkfare.price).toBeInstanceOf(PkfarePriceCall);
    for (const member of ["upsell", "findOrder", "extras", "cardFeeQuote", "updateOrder"]) {
      expect(pkfare).not.toHaveProperty(member);
    }
  });

  it("is a source paid from a supplier balance: an OTA on manual_review does not get it (OBE-144)", () => {
    expect(ticketingPolicyOf(PKFARE_CAPABILITIES.ticketing, "manual_review")).toBe("not_offered");
    expect(ticketingPolicyOf(PKFARE_CAPABILITIES.ticketing, "issue_at_booking")).toBe("issue_after_payment");
  });
});

describe("the PKFare price call until OBE-162 [OBE-160]", () => {
  it("answers unavailable with 503 SUPPLIER_UNAVAILABLE, sends nothing and writes no call log row", async () => {
    const { adapter: pkfare, client } = adapter();
    const answer = await pkfare.price.send();
    expect(answer).toEqual({
      outcome: "unavailable",
      error: new AppError("SUPPLIER_UNAVAILABLE"),
      call: null,
    });
    expect(client.call).not.toHaveBeenCalled();
  });
});

describe("the engine and the PKFare declaration [OBE-160]", () => {
  /** An engine over the PKFare adapter alone, whose source is on. */
  function engine(pkfare: PkfareAdapter): SupplyEngine {
    return new SupplyEngine(
      {
        sources: () => Promise.resolve({ sources: [SOURCE], notOn: [] }),
        adapter: (supplier: string) => {
          if (supplier !== PKFARE_SUPPLIER) {
            throw new Error(`no adapter for ${supplier}`);
          }
          return pkfare;
        },
      },
      [],
      { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
  }

  it("skips a search in a currency the source does not quote with `currency`, before prepare and with no call [OBE-160 AC1]", async () => {
    const { adapter: pkfare, client } = adapter();
    const prepare = vi.spyOn(pkfare.search, "prepare");
    const supply = engine(pkfare);

    const plan = await supply.prepareSearch(fakeCallContext(), query("EUR"));
    expect(plan).toEqual({
      kind: "planned",
      sources: [{ source: SOURCE, preparation: { kind: "skipped", reason: "currency" } }],
      preparations: [{ kind: "skipped", reason: "currency" }],
    });
    expect(prepare).not.toHaveBeenCalled();
    const answer = await supply.search(
      fakeCallContext(),
      query("EUR"),
      plan.kind === "planned" ? plan : undefined,
    );
    expect(answer).toMatchObject({ kind: "searched", sources: [{ outcome: "skipped", reason: "currency" }] });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("prepares a search in USD with the limit the search asks for", async () => {
    const { adapter: pkfare } = adapter();
    const plan = await engine(pkfare).prepareSearch(fakeCallContext(), query("USD"));
    expect(plan).toMatchObject({
      kind: "planned",
      sources: [
        { source: SOURCE, preparation: { kind: "prepared", request: { search: { solutions: 150 } } } },
      ],
    });
  });
});
