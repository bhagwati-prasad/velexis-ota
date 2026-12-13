// What staff may still refund of a payment (action-rules.ts `refundableOf`; FIX-W32-OTA, lead decision (1h) of
// 2026-10-28): captured less refunded less the refunds still on their way to Stripe, as the API counts it, on the
// booking page and on the payment's own page alike.
//
// The cancel dialog's Amadeus step (`cancelPlanOf`, lead decision (2a) of 2026-10-30, FIX-W35-OTA): the API's own
// `cancellationMode`, whatever the tickets' issue times look like in another zone, and no step without one. Since OAD-026
// the plan also says whether a Velexis source supplies the booking (`velexisSupplied`, the supply helper of OAD-025).
//
// "Close the review" (OAD-022): offered only for a booking in Reconciliation review and to staff with `bookings:cancel`
// (`closeReviewOffered`), and what follows each outcome by the payment the review held (`reviewClosurePlanOf`).
import type { ConsoleBooking, ConsolePayment, StaffRole } from "@velexis/ota-sdk";
import { describe, expect, it } from "vitest";

import { ROLE_PERMISSIONS } from "@/lib/permissions";
import { VELEXIS_SUPPLY_LABEL } from "@/lib/supply";

import {
  CLOSE_REVIEW_PERMISSION,
  RECORD_LOCATOR_PATTERN,
  cancelPlanOf,
  closeReviewOffered,
  issuePlanOf,
  normalizeRecordLocator,
  refundableOf,
  refundsInFlightOf,
  reviewClosurePlanOf,
} from "./action-rules";

const eur = (amount: string) => ({ amount, currency: "EUR" });

type Refund = ConsolePayment["refunds"][number];

/** A refund of the payment in `status` (the fields the rules read; the rest as the API writes them). */
function refund(amount: string, status: Refund["status"], currency = "EUR"): Refund {
  return {
    id: "rfd_01JA6B2C4D6E8F0G2H4J6K8M0N",
    paymentId: "pay_01JA4CF2R7V0Y3B6D9G2K5N8Q1",
    bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    amount: { amount, currency },
    penalty: null,
    reason: "goodwill",
    status,
    createdAt: "2026-10-12T08:00:00Z",
    processedAt: null,
    reasonNote: null,
    requestedBy: { type: "staff", id: "stf_01JA2X7Q9M3K5N8P1R4T6V0W2Y" },
    providerRefundId: null,
    failureReason: null,
    updatedAt: "2026-10-12T08:00:00Z",
  } as Refund;
}

/** A captured Stripe payment of 1,414.06 EUR with 100.00 refunded, and `refunds`. */
function payment(refunds: readonly Refund[], overrides: Partial<ConsolePayment> = {}): ConsolePayment {
  return {
    id: "pay_01JA4CF2R7V0Y3B6D9G2K5N8Q1",
    provider: "stripe",
    method: "card",
    status: "partially_refunded",
    amount: eur("1414.06"),
    amountAuthorized: eur("1414.06"),
    amountCaptured: eur("1414.06"),
    amountRefunded: eur("100.00"),
    refunds: [...refunds],
    ...overrides,
  } as unknown as ConsolePayment;
}

describe("refundableOf", () => {
  it("[FIX-W32-OTA AC7] subtracts the refunds still pending or processing, never the succeeded or failed ones", () => {
    const refunds = [
      refund("100.00", "succeeded"),
      refund("300.00", "pending"),
      refund("14.06", "processing"),
      refund("50.00", "failed"),
    ];
    expect(refundsInFlightOf(payment(refunds))).toEqual(eur("314.06"));
    expect(refundableOf(payment(refunds))).toEqual(eur("1000.00"));
    // Without a refund in flight: captured less refunded, as before.
    expect(refundableOf(payment([refund("100.00", "succeeded")]))).toEqual(eur("1314.06"));
  });

  it("[FIX-W32-OTA AC7] offers nothing once the refunds in flight take what is left", () => {
    expect(refundableOf(payment([refund("1314.06", "pending")]))).toBeUndefined();
    expect(refundableOf(payment([refund("1400.00", "processing")]))).toBeUndefined();
  });

  it("[FIX-W32-OTA AC7] shows captured less refunded when a refund in flight cannot be counted (the API decides)", () => {
    expect(refundableOf(payment([refund("12.5x", "pending")]))).toEqual(eur("1314.06"));
    expect(refundableOf(payment([refund("10.00", "pending", "USD")]))).toEqual(eur("1314.06"));
  });

  it("never offers an airline-card payment or one that captured nothing", () => {
    expect(
      refundableOf(payment([], { provider: "airline", method: "airline_card" } as never)),
    ).toBeUndefined();
    expect(refundableOf(payment([], { status: "authorized" }))).toBeUndefined();
  });
});

describe("issuePlanOf", () => {
  /** A booking of one flight offer with `payments` (the fields the plan reads). */
  const booking = (payments: readonly Partial<ConsoleBooking["payments"][number]>[]): ConsoleBooking =>
    ({
      itineraries: [{ segments: [{ flightOfferId: "1" }] }],
      recordLocators: [],
      formOfPayments: [],
      paymentStatus: "unpaid",
      payments,
    }) as unknown as ConsoleBooking;

  it("[OAD-016 AC1] counts an airline card the airline did not charge as unpaid, as the API does", () => {
    // No ticket came back: the payment stays `processing` (backend settleAirlineCardOrder), and only an owner or an
    // admin may issue the booking, with allowUnpaid and the OTA's settlement (console-operations.md §2 step 8).
    expect(
      issuePlanOf(booking([{ method: "airline_card", provider: "airline", status: "processing" }])),
    ).toEqual({
      kind: "airline_card",
      flightOfferIds: ["1"],
      charged: false,
    });
    expect(
      issuePlanOf(booking([{ method: "airline_card", provider: "airline", status: "captured" }])),
    ).toEqual({
      kind: "airline_card",
      flightOfferIds: ["1"],
      charged: true,
    });
  });
});

describe("cancelPlanOf: the API's cancellation mode (FIX-W35-OTA)", () => {
  const DAY = 24 * 60 * 60_000;
  /** A ticketed booking without payment whose one ticket was issued at `issuedAt`, with the API's `cancellationMode`. */
  function ticketedBooking(
    issuedAt: string,
    cancellationMode: ConsoleBooking["cancellationMode"],
  ): ConsoleBooking {
    return {
      tickets: [{ status: "ISSUED", issuedAt }],
      payments: [],
      totals: { currency: "EUR" },
      ...(cancellationMode === undefined ? {} : { cancellationMode }),
    } as unknown as ConsoleBooking;
  }

  it("[FIX-W35-OTA AC2] shows the step the API decided, not one computed from the tickets' issue times", () => {
    const twoDaysAgo = new Date(Date.now() - 2 * DAY).toISOString();
    const deadline = new Date(Date.now() + DAY).toISOString();
    // The API's day (the storefront's zone) still has these tickets as today's: void, as the API says.
    expect(
      cancelPlanOf(ticketedBooking(twoDaysAgo, { mode: "void", voidDeadlineAt: deadline })).supplier,
    ).toBe("void");
    // And the other way round: tickets issued a moment ago that the API finds outside its void window.
    const justNow = new Date().toISOString();
    expect(
      cancelPlanOf(ticketedBooking(justNow, { mode: "request_only", voidDeadlineAt: null })).supplier,
    ).toBe("request_only");
    expect(cancelPlanOf(ticketedBooking(justNow, { mode: "release", voidDeadlineAt: null })).supplier).toBe(
      "release",
    );
  });

  it("[FIX-W35-OTA AC2] names no step when the answer has no mode (null, or an answer from before the field)", () => {
    const justNow = new Date().toISOString();
    expect(cancelPlanOf(ticketedBooking(justNow, null))).toEqual({
      supplier: null,
      money: { kind: "none" },
      modes: ["none"],
      currency: "EUR",
      // OAD-026: the plan's supply (ruling T: the whole plan gains the member); the OTA's own source.
      velexisSupplied: false,
    });
    expect(cancelPlanOf(ticketedBooking(justNow, undefined)).supplier).toBeNull();
  });

  it("[FIX-W37-OTA AC1] offers a request to the airline no refund, whatever the payment, and every mode to a void", () => {
    const justNow = new Date().toISOString();
    const captured = (cancellationMode: ConsoleBooking["cancellationMode"]): ConsoleBooking =>
      ({
        ...ticketedBooking(justNow, cancellationMode),
        payments: [
          {
            provider: "stripe",
            method: "card",
            status: "captured",
            amountCaptured: { amount: "125.47", currency: "EUR" },
            amountRefunded: { amount: "0.00", currency: "EUR" },
          },
        ],
      }) as unknown as ConsoleBooking;
    // Lead decision (2b) of 2026-10-31: the airline is asked first; the refund follows from the payment.
    expect(cancelPlanOf(captured({ mode: "request_only", voidDeadlineAt: null }))).toEqual({
      supplier: "request_only",
      money: { kind: "captured", refundable: { amount: "125.47", currency: "EUR" } },
      modes: ["none"],
      currency: "EUR",
      // OAD-026: the plan's supply (ruling T: the whole plan gains the member); the OTA's own source.
      velexisSupplied: false,
    });
    const tonight = new Date(Date.now() + 60 * 60_000).toISOString();
    expect(cancelPlanOf(captured({ mode: "void", voidDeadlineAt: tonight })).modes).toEqual([
      "none",
      "full",
      "amount",
    ]);
  });
});

describe("cancelPlanOf: the booking's supply (OAD-026)", () => {
  /** A booking in `request_only` without payment, with the console's supply members `supply` (OAD-025, OBE-148). */
  const supplied = (supply: { readonly supplyId?: string; readonly supplyLabel?: string }): ConsoleBooking =>
    ({
      tickets: [{ status: "ISSUED", issuedAt: new Date().toISOString() }],
      payments: [],
      totals: { currency: "EUR" },
      cancellationMode: { mode: "request_only", voidDeadlineAt: null },
      ...supply,
    }) as unknown as ConsoleBooking;

  it("[OAD-026 AC1] marks a booking a Velexis source supplies, by the supply helper's label", () => {
    const plan = cancelPlanOf(
      supplied({ supplyId: "sup_0123456789abcdef", supplyLabel: VELEXIS_SUPPLY_LABEL }),
    );
    expect(plan.velexisSupplied).toBe(true);
    // The rest of the plan is the request's, as for every source.
    expect(plan.supplier).toBe("request_only");
    expect(plan.modes).toEqual(["none"]);
  });

  it("[OAD-026 AC2] does not mark the OTA's own source, nor a booking whose supply the API did not tell", () => {
    expect(
      cancelPlanOf(supplied({ supplyId: "sup_0123456789abcdef", supplyLabel: "own_key" })).velexisSupplied,
    ).toBe(false);
    expect(cancelPlanOf(supplied({ supplyId: "sup_0123456789abcdef" })).velexisSupplied).toBe(false);
    expect(cancelPlanOf(supplied({})).velexisSupplied).toBe(false);
  });
});

describe("closeReviewOffered and reviewClosurePlanOf (OAD-022)", () => {
  type Actions = ConsoleBooking["consoleActions"];
  /** A booking of `status` whose console actions say `canCloseReview` (absent: an answer from before OBE-099). */
  const booking = (status: ConsoleBooking["status"], canCloseReview?: boolean): ConsoleBooking =>
    ({
      status,
      consoleActions: {
        canIssue: false,
        canPatch: false,
        canCancel: false,
        canResync: false,
        canRetrieve: false,
        canAddNote: true,
        ...(canCloseReview === undefined ? {} : { canCloseReview }),
        reasons: canCloseReview === true ? {} : { canCloseReview: "not_in_review" },
      } satisfies Actions,
    }) as unknown as ConsoleBooking;
  const roles: readonly StaffRole[] = ["owner", "admin", "agent", "finance", "viewer"];
  const permitted = (role: StaffRole): boolean => ROLE_PERMISSIONS[role].includes(CLOSE_REVIEW_PERMISSION);

  it("[OAD-022 AC1] offers the action only in review and only to the roles with bookings:cancel", () => {
    const inReview = booking("pending", true);
    expect(roles.filter((role) => closeReviewOffered(inReview, permitted(role)))).toEqual([
      "owner",
      "admin",
      "agent",
    ]);
    // Not in review (the API's `not_in_review`), or an answer from before the field: nobody sees it.
    for (const other of [
      booking("pending", false),
      booking("pending"),
      booking("confirmed", false),
      booking("failed", false),
    ]) {
      expect(
        roles.filter((role) => closeReviewOffered(other, permitted(role))),
        other.status,
      ).toEqual([]);
    }
    // A booking that is no longer pending is never offered, whatever an outdated flag says.
    expect(closeReviewOffered(booking("confirmed", true), true)).toBe(false);
  });

  it("[OAD-022 AC1] names the payment each outcome settles: an authorisation, an airline card, a capture or none", () => {
    const withPayments = (payments: readonly Record<string, unknown>[]): ConsoleBooking =>
      ({ payments }) as unknown as ConsoleBooking;
    const authorized = { amount: "412.30", currency: "EUR" };
    expect(
      reviewClosurePlanOf(
        withPayments([
          { provider: "stripe", method: "card", status: "authorized", amountAuthorized: authorized },
        ]),
      ),
    ).toEqual({ money: { kind: "authorized", authorized } });
    // The airline card first: Velexis never charged it, whatever its status.
    expect(
      reviewClosurePlanOf(
        withPayments([{ provider: "airline", method: "airline_card", status: "processing" }]),
      ),
    ).toEqual({ money: { kind: "airline" } });
    expect(
      reviewClosurePlanOf(withPayments([{ provider: "stripe", method: "card", status: "captured" }])),
    ).toEqual({ money: { kind: "captured" } });
    expect(reviewClosurePlanOf(withPayments([]))).toEqual({ money: { kind: "none" } });
  });

  // FIX-W85-CONSOLE (the owner's answer 11 of 2026-12-13, option (a)): the plan says whether a Velexis source supplies
  // the booking, so the dialog asks for the airline's booking code; an own source's plan is as before.
  it("[FIX-W85-CONSOLE] reviewClosurePlanOf sets velexisSupplied from the supply label, and leaves it out for an own source", () => {
    const supplied = (supply: Record<string, unknown>, payments: readonly Record<string, unknown>[] = []) =>
      ({ payments, ...supply }) as unknown as ConsoleBooking;
    const airline = [{ provider: "airline", method: "airline_card", status: "processing" }];

    expect(
      reviewClosurePlanOf(supplied({ supplyId: "sup_0123456789abcdef", supplyLabel: VELEXIS_SUPPLY_LABEL })),
    ).toEqual({ money: { kind: "none" }, velexisSupplied: true });
    expect(reviewClosurePlanOf(supplied({ supplyLabel: VELEXIS_SUPPLY_LABEL }, airline))).toEqual({
      money: { kind: "airline" },
      velexisSupplied: true,
    });
    for (const own of [
      { supplyId: "sup_0123456789abcdef", supplyLabel: "own_key" },
      { supplyId: "sup_1" },
      {},
    ]) {
      expect(reviewClosurePlanOf(supplied(own))).toEqual({ money: { kind: "none" } });
    }
  });

  it("[OAD-022 AC1] takes a record locator as staff type it, as the API takes it", () => {
    expect(normalizeRecordLocator("  l2p9xc ")).toBe("L2P9XC");
    expect(RECORD_LOCATOR_PATTERN.test(normalizeRecordLocator("l2p9xc"))).toBe(true);
    for (const wrong of ["L2P9", "L2P9XC123", "L2-P9X", ""]) {
      expect(RECORD_LOCATOR_PATTERN.test(normalizeRecordLocator(wrong)), wrong).toBe(false);
    }
  });
});
