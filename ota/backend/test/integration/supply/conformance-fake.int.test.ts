// The adapter conformance suite, part 1, against the fake adapter (OBE-122; test/supply/conformance/): the same cases
// as for the Amadeus adapter, with the fake scripted as an adapter that conforms (fake-harness.ts), and the suite's own
// test: each broken fake of broken-fakes.ts fails the case it breaks with an assertion, so a case that could not fail
// would show here. No service is needed. The foreign data the readers must refuse includes an Amadeus offer
// (test/builders/bookings.ts `pricedFlightOffer`). The capability case also runs against a fake whose search limits are
// narrower than the contract's in all three ways (journeys, travellers, currencies), and against copies of it that each
// prepare a query beyond one of them: the Amadeus adapter and the default fake declare the contract's journeys and any
// currency, so only this test reaches those two checks. Proposed (lead), made after the owner's go for wave 76 and named in the wave's report,
// where the owner may change it: `NARROW_LIMITS` and these tests. 2026-11-30: accepted with the owner's go for wave 77
// ("and then start wave 77").
import { describe, expect, it } from "vitest";
import type { SearchSkipReason } from "../../../src/supply/interface";
import { pricedFlightOffer } from "../../builders/bookings";
import { BROKEN_FAKES } from "../../supply/conformance/broken-fakes";
import { fakeHarness } from "../../supply/conformance/fake-harness";
import type { ConformanceHarness } from "../../supply/conformance/harness";
import { caseNamed, conformancePart1, runCase } from "../../supply/conformance/part-1";

const harness: ConformanceHarness = { ...fakeHarness(), foreignData: { offers: [pricedFlightOffer()] } };

conformancePart1(harness.name, () => harness);

/** Search limits narrower than the contract's: two journeys, four travellers who take a seat, two currencies. */
const NARROW_LIMITS = Object.freeze({
  searchLimits: Object.freeze({
    maxJourneys: 2,
    maxTravellers: 4,
    currencies: Object.freeze(["EUR", "USD"]),
  }),
});

/** The fake with NARROW_LIMITS whose `prepare` prepares the queries it would skip for `reason`. */
function preparingBeyond(reason: SearchSkipReason): ConformanceHarness {
  const harness = fakeHarness({ capabilities: NARROW_LIMITS });
  const { adapter } = harness;
  return {
    ...harness,
    adapter: {
      supplier: adapter.supplier,
      capabilities: adapter.capabilities,
      price: adapter.price,
      search: {
        prepare: (query) => {
          const answer = adapter.search.prepare(query);
          return answer.kind === "skipped" && answer.reason === reason
            ? { kind: "prepared", request: { query } }
            : answer;
        },
        send: adapter.search.send,
      },
    },
  };
}

describe("the capability case with search limits narrower than the contract's [OBE-122 AC2]", () => {
  const missing = caseNamed("capabilities: nothing");

  it("passes for a fake that skips every query beyond them", async () => {
    await runCase(missing, fakeHarness({ capabilities: NARROW_LIMITS }));
  });

  for (const reason of ["journeys", "travellers", "currency"] as const) {
    it(`fails for a fake that prepares a query beyond its ${reason} limit`, async () => {
      await expect(runCase(missing, preparingBeyond(reason))).rejects.toMatchObject({
        name: "AssertionError",
      });
    });
  }
});

describe("the suite's own test: a broken fake fails the matching case [OBE-122 AC2]", () => {
  for (const broken of BROKEN_FAKES) {
    it(`${broken.name} fails "${broken.fails}…"`, async () => {
      await expect(runCase(caseNamed(broken.fails), broken.build())).rejects.toMatchObject({
        name: "AssertionError",
      });
    });
  }
});
