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
//
// Part 2 (OBE-140): the file runs part 2 beside part 1, against the same fake and against a fake that tickets later
// (fake-adapter.ts FAKE_BALANCE_TICKETING), so both answers of ticketing are proven (step 4); and the suite's own test of
// part 2: each broken fake of `BROKEN_FAKES_PART_2` fails the case of part 2 it breaks with an assertion (step 7).
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the second fake's run of the whole of part 2 and these tests.
// 2026-12-10: accepted with the owner's go for wave 84.
import { describe, expect, it } from "vitest";
import type { SearchSkipReason } from "../../../src/supply/interface";
import { pricedFlightOffer } from "../../builders/bookings";
import { FAKE_BALANCE_TICKETING } from "../../supply/fake-adapter";
import { BROKEN_FAKES, BROKEN_FAKES_PART_2 } from "../../supply/conformance/broken-fakes";
import { fakeHarness } from "../../supply/conformance/fake-harness";
import type { ConformanceHarness, ConformanceHarnessPart2 } from "../../supply/conformance/harness";
import { caseNamed, conformancePart1, runCase } from "../../supply/conformance/part-1";
import { conformancePart2, part2CaseNamed, runPart2Case } from "../../supply/conformance/part-2";

const harness: ConformanceHarnessPart2 = { ...fakeHarness(), foreignData: { offers: [pricedFlightOffer()] } };

/** The fake that tickets later, from a supplier balance (FAKE_BALANCE_TICKETING). */
const ticketsLater: ConformanceHarnessPart2 = {
  ...fakeHarness({ capabilities: { ticketing: FAKE_BALANCE_TICKETING } }),
  name: "the fake that tickets later",
};

conformancePart1(harness.name, () => harness);

conformancePart2(harness.name, () => harness);

conformancePart2(ticketsLater.name, () => ticketsLater);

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

describe("the suite's own test of part 2: a broken fake fails the matching case [OBE-140 AC2]", () => {
  for (const broken of BROKEN_FAKES_PART_2) {
    it(`${broken.name} fails "${broken.fails}…"`, async () => {
      await expect(runPart2Case(part2CaseNamed(broken.fails), broken.build())).rejects.toMatchObject({
        name: "AssertionError",
      });
    });
  }
});
