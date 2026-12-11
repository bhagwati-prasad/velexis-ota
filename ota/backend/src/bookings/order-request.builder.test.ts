// The requests the booking orchestration still builds (OBE-042, order-request.builder.ts): the travellers of a
// re-price; plus the booking reference the VELEXIS remark carries. Pure functions, built from test/builders/bookings.ts;
// no service is called. OBE-128 (2026-12-07) moved the tests of Flight Create Orders, unchanged, with their builder to
// the Amadeus adapter (supply/adapters/amadeus/create-order-request.test.ts), and OBE-132 (2026-12-08) the test of
// Flight Order Issue with its builder (supply/adapters/amadeus/issue-request.test.ts); the re-export of the builder is
// still the adapter's function. 2026-12-10 (OBE-141, its step 3): the re-export is gone; the case below proves it.
// 2026-12-09 (OBE-144): `issueAtCreate` with the source's ticketing capability: a source paid from a supplier balance
// never runs `issue_at_booking` (supply/engine/ticketing-policy.ts), one paid by the agency keeps every policy, and the
// call without a capability answers as before.
import { describe, expect, it } from "vitest";
import { buildOrderTraveler, buildStoredPassport } from "../../test/builders/bookings";
import { amadeusOfferIdsOf as adapterOfferIdsOf } from "../supply/adapters/amadeus/create-order-request";
import { buildIssueRequest as adapterIssueRequest } from "../supply/adapters/amadeus/issue-request";
import {
  BOOKING_REFERENCE_ALPHABET,
  BOOKING_REFERENCE_PATTERN,
  isBookingReference,
  newBookingReference,
  velexisRemarkText,
} from "./booking-reference";
import { TICKETING_POLICIES } from "../supply/engine";
import type { TicketingCapability } from "../supply/interface";
import * as builder from "./order-request.builder";
import { issueAtCreate, pricingTravelersOf } from "./order-request.builder";

describe("the booking reference", () => {
  it("is VX and six characters of an alphabet without 0, O, 1 and I", () => {
    const references = Array.from({ length: 200 }, () => newBookingReference());
    for (const reference of references) {
      expect(reference).toMatch(BOOKING_REFERENCE_PATTERN);
      expect(isBookingReference(reference)).toBe(true);
    }
    expect(BOOKING_REFERENCE_ALPHABET).not.toMatch(/[01OI]/);
    expect(new Set(references).size).toBeGreaterThan(190);
  });

  it("takes its characters from the random source it is given", () => {
    const sequence = [0, 1, 2, 31, 30, 29];
    let index = 0;
    const random = (max: number): number => {
      expect(max).toBe(BOOKING_REFERENCE_ALPHABET.length);
      return sequence[index++] ?? 0;
    };
    expect(newBookingReference(random)).toBe("VXABC987");
  });

  it("writes the VELEXIS remark of a reference, and refuses anything else", () => {
    expect(velexisRemarkText("VXK7M2Q9")).toBe("VELEXIS VXK7M2Q9");
    expect(isBookingReference("VXK7M2Q0")).toBe(false);
    expect(isBookingReference("vxk7m2q9")).toBe(false);
    expect(() => velexisRemarkText("ABC123")).toThrow(TypeError);
  });
});

describe("Flight Order Issue and the re-price", () => {
  it("no longer re-exports the adapter's Flight Order Issue builder [OBE-132, OBE-141]", () => {
    // OBE-141 step 3 removed the re-export: the adapter's builder is the only one.
    expect(builder).not.toHaveProperty("buildIssueRequest");
    expect(adapterIssueRequest).toBeTypeOf("function");
    // The offer ids of the moved test came through this file's re-export too (OBE-128), removed with it.
    expect(builder).not.toHaveProperty("amadeusOfferIdsOf");
    expect(adapterOfferIdsOf).toBeTypeOf("function");
  });

  it("prices again with each traveller's id, date of birth and discounts only", () => {
    const plain = buildOrderTraveler({ travelerId: "1", documents: [buildStoredPassport()] });
    const resident = buildOrderTraveler({
      travelerId: "2",
      discounts: [{ subType: "SPANISH_RESIDENT", cityName: "MADRID", travelerType: "SPANISH_CITIZEN" }],
    });

    expect(pricingTravelersOf([plain, resident])).toEqual([
      { id: "1", dateOfBirth: "1988-04-12" },
      {
        id: "2",
        dateOfBirth: "1988-04-12",
        discountEligibility: [
          { subType: "SPANISH_RESIDENT", cityName: "MADRID", travelerType: "SPANISH_CITIZEN" },
        ],
      },
    ]);
  });
});

describe("the issue flag of Create order by the source's ticketing capability (OBE-144)", () => {
  const balance: TicketingCapability = {
    issuance: "later",
    payment: "supplier_balance",
    ticketNumbersMayBeAbsent: false,
  };
  const agency: TicketingCapability = { issuance: "now", payment: "agency", ticketNumbersMayBeAbsent: false };
  const flags = (ticketing: TicketingCapability | undefined) =>
    TICKETING_POLICIES.flatMap((policy) =>
      [false, true].map((instant) => [policy, instant, issueAtCreate(policy, instant, ticketing)]),
    );

  it("creates the order of a source paid from a supplier balance without the issue flag under issue_at_booking [OBE-144 AC2]", () => {
    expect(flags(balance)).toEqual([
      ["issue_at_booking", false, false],
      ["issue_at_booking", true, true],
      ["issue_after_payment", false, false],
      ["issue_after_payment", true, true],
      ["manual_review", false, false],
      ["manual_review", true, true],
    ]);
  });

  it("keeps the flag of every policy for a source paid by the agency, and without a capability, as before [OBE-144 AC3]", () => {
    const before = [
      ["issue_at_booking", false, true],
      ["issue_at_booking", true, true],
      ["issue_after_payment", false, false],
      ["issue_after_payment", true, true],
      ["manual_review", false, false],
      ["manual_review", true, true],
    ];
    expect(flags(agency)).toEqual(before);
    expect(flags(undefined)).toEqual(before);
  });
});
