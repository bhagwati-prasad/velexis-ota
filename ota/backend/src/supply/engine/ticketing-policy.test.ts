// The ticketing policy by capability (OBE-144; ticketing-policy.ts and supply-engine.ts, "The ticketing policy by
// capability"): the one pure rule, by the declared ticketing capability alone, for the three policies and both payments;
// and the engine's Search over two fake sources (test/supply/fake-adapter.ts), one paid by the agency and one from a
// supplier balance: for an OTA on `manual_review` the balance source is left out at the pre-action point before any
// handler, with no adapter call and the reason `ticketing_policy`; every other policy, and a search without one, calls
// both sources as before.
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import {
  FAKE_BALANCE_TICKETING,
  FakeAdapter,
  fakeCallContext,
  fakeOffer,
} from "../../../test/supply/fake-adapter";
import { TICKET_PAYMENT, type SearchQuery, type TicketingCapability } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import type { HookBinding, SearchPreActionInput } from "./hooks";
import type { SourceDirectory } from "./routing";
import { SupplyEngine, type SearchAnswer } from "./supply-engine";
import {
  paidFromSupplierBalance,
  TICKETING_POLICIES,
  TICKETING_POLICY_SKIP_REASON,
  ticketingPolicyFrom,
  ticketingPolicyOf,
} from "./ticketing-policy";

const BALANCE: TicketingCapability = FAKE_BALANCE_TICKETING;
const AGENCY: TicketingCapability = Object.freeze({
  issuance: "now",
  payment: "agency",
  ticketNumbersMayBeAbsent: false,
});

describe("the ticketing policy by capability [OBE-144]", () => {
  it("keeps every policy for a source paid by the agency [OBE-144 AC3]", () => {
    for (const policy of TICKETING_POLICIES) {
      expect(ticketingPolicyOf(AGENCY, policy)).toBe(policy);
    }
  });

  it("does not offer a source paid from a supplier balance under manual_review, and runs issue_at_booking as issue_after_payment [OBE-144 AC1 AC2]", () => {
    expect(TICKETING_POLICIES.map((policy) => [policy, ticketingPolicyOf(BALANCE, policy)])).toEqual([
      ["issue_at_booking", "issue_after_payment"],
      ["issue_after_payment", "issue_after_payment"],
      ["manual_review", "not_offered"],
    ]);
  });

  it("decides by the payment alone: the issuance and the ticket numbers change nothing, and no supplier is named", () => {
    for (const payment of TICKET_PAYMENT) {
      const answers = new Set<string>();
      for (const issuance of ["now", "later"] as const) {
        for (const ticketNumbersMayBeAbsent of [true, false]) {
          const declaration: TicketingCapability = { issuance, payment, ticketNumbersMayBeAbsent };
          answers.add(
            JSON.stringify(TICKETING_POLICIES.map((policy) => ticketingPolicyOf(declaration, policy))),
          );
        }
      }
      expect(answers.size).toBe(1);
      expect(paidFromSupplierBalance({ payment })).toBe(payment === "supplier_balance");
    }
    // The rule takes the capability and the policy only: two parameters, no supplier.
    expect(ticketingPolicyOf.length).toBe(2);
  });

  it("reads a stored policy, and nothing else", () => {
    for (const policy of TICKETING_POLICIES) {
      expect(ticketingPolicyFrom(policy)).toBe(policy);
    }
    for (const other of ["auto", "", null, undefined, 1]) {
      expect(ticketingPolicyFrom(other)).toBeUndefined();
    }
  });
});

// ---- The engine's Search -------------------------------------------------------------------------------------------

const QUERY: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "LHR",
    destinationLocationCode: "JFK",
    departureDate: "2027-03-01",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
};

const source = (supplier: string): SupplySource =>
  Object.freeze({
    supplier,
    supplyId: `sup_${supplier.toUpperCase().padEnd(16, "X")}`,
    tenantId: "ten_fake",
    environment: "test",
    connectionId: `sc_${supplier}`,
  });

/** The engine over the agency source `agency` and the balance source `balance` (in this order), with `bindings`. */
function engineOf(bindings: readonly HookBinding[] = []) {
  const agency = new FakeAdapter({ supplier: "agency", capabilities: { ticketing: AGENCY } });
  const balance = new FakeAdapter({ supplier: "balance", capabilities: { ticketing: BALANCE } });
  const directory: SourceDirectory = {
    sources: vi.fn(() => Promise.resolve({ sources: [source("agency"), source("balance")], notOn: [] })),
    adapter: (supplier: string) => (supplier === "agency" ? agency : balance),
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return {
    agency,
    balance,
    engine: new SupplyEngine(directory, bindings, logger as unknown as PinoLogger),
    logger,
  };
}

function searched(answer: SearchAnswer): Extract<SearchAnswer, { kind: "searched" }> {
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

const outcomes = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  answer.sources.map((entry) => [
    entry.source.supplier,
    entry.outcome,
    entry.outcome === "skipped" ? entry.reason : null,
  ]);

const sends = (adapter: FakeAdapter) => adapter.calls.filter((call) => call.action === "search.send").length;

describe("Search under the ticketing policy [OBE-144]", () => {
  it("leaves a source paid from a supplier balance out for manual_review: skipped with its own reason, no adapter call [OBE-144 AC1]", async () => {
    const h = engineOf();
    h.agency.scriptSearch({ outcome: "ok", offers: [fakeOffer({ supplierOfferRef: "agency-1" })] });
    h.balance.scriptSearch({ outcome: "ok", offers: [fakeOffer({ supplierOfferRef: "balance-1" })] });

    const answer = searched(
      await h.engine.search(fakeCallContext(), QUERY, undefined, Number.POSITIVE_INFINITY, {
        ticketingPolicy: "manual_review",
      }),
    );

    expect(TICKETING_POLICY_SKIP_REASON).toBe("ticketing_policy");
    expect(outcomes(answer)).toEqual([
      ["agency", "ok", null],
      ["balance", "skipped", "ticketing_policy"],
    ]);
    expect([sends(h.agency), sends(h.balance)]).toEqual([1, 0]);
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(["agency-1"]);
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("leaves it out before the handlers: the pre-action handlers never see it [OBE-144 AC1]", async () => {
    const seen: string[][] = [];
    const observe: HookBinding = {
      name: "observe",
      hook: "pre-action",
      action: "search",
      run: (input: SearchPreActionInput) => {
        seen.push(input.sources.map(({ supplier }) => supplier));
        return undefined;
      },
    };
    const h = engineOf([observe]);
    h.agency.scriptSearch({ outcome: "empty" });

    const answer = searched(
      await h.engine.search(fakeCallContext(), QUERY, undefined, Number.POSITIVE_INFINITY, {
        ticketingPolicy: "manual_review",
      }),
    );

    expect(seen).toEqual([["agency"]]);
    expect(outcomes(answer)).toEqual([
      ["agency", "empty", null],
      ["balance", "skipped", "ticketing_policy"],
    ]);
    expect(sends(h.balance)).toBe(0);
  });

  it("calls both sources for issue_at_booking, issue_after_payment and a search without a policy [OBE-144 AC2 AC3]", async () => {
    for (const options of [
      { ticketingPolicy: "issue_at_booking" as const },
      { ticketingPolicy: "issue_after_payment" as const },
      {},
      undefined,
    ]) {
      const h = engineOf();
      h.agency.scriptSearch({ outcome: "ok", offers: [fakeOffer({ supplierOfferRef: "agency-1" })] });
      h.balance.scriptSearch({ outcome: "ok", offers: [fakeOffer({ supplierOfferRef: "balance-1" })] });

      const answer = searched(
        await h.engine.search(fakeCallContext(), QUERY, undefined, Number.POSITIVE_INFINITY, options),
      );

      expect(outcomes(answer)).toEqual([
        ["agency", "ok", null],
        ["balance", "ok", null],
      ]);
      expect([sends(h.agency), sends(h.balance)]).toEqual([1, 1]);
    }
  });

  it("keeps a source paid by the agency under manual_review [OBE-144 AC3]", async () => {
    const h = engineOf();
    h.agency.scriptSearch({ outcome: "ok", offers: [fakeOffer({ supplierOfferRef: "agency-1" })] });

    const answer = searched(
      await h.engine.search(fakeCallContext(), QUERY, undefined, Number.POSITIVE_INFINITY, {
        ticketingPolicy: "manual_review",
      }),
    );

    expect(answer.sources[0]?.outcome).toBe("ok");
    expect(sends(h.agency)).toBe(1);
  });
});
