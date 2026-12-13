// The console actions of a booking (console-bookings.mapper.ts `consoleActionsOf`, OBE-061; FIX-W30-OTA): canCancel
// follows the departure rule console.bookings.cancel checks (bookings/allowed-actions.ts `cancelDepartureReasonOf`
// without the self-service window), so the OTA admin never offers a cancellation the API then refuses with `flown`.
// Before FIX-W30-OTA it waited for the last flight to land. Bookings are built relative to one `now`; pure function.
//
// The cancellation mode of console.bookings.get (`consoleCancellationModeOf`, lead decision (2a) of 2026-10-30,
// FIX-W35-OTA): what console.bookings.cancel would ask Amadeus for, decided from the stored tickets in the OTA's
// `storefront_settings.time_zone`, the API's own clock, per mode and per zone; `null` where the cancellation refuses
// the booking whoever asks. Instants are built from the OTA's day around `now`, never a fixed calendar date.
//
// canCloseReview (OBE-099): console.bookings.closeReview is offered for a booking in Reconciliation review only, a
// `pending` booking with `reconcile_outcome = manual_review`, to the staff who hold `bookings:cancel`; every other
// booking answers `not_in_review`, and a caller without the permission `no_permission` first.
//
// The staff actions of a booking (`toConsoleStaffAction`, OBE-196): a row of the support interface (actor
// `platform_staff`) shows the role holder's platform account under the name of Velexis support, with no e-mail and no
// role, so the OTA sees who of Velexis acted (PADR-0021 item 4).
//
// The stored order as staff see it (`consoleOrderOf`, OBE-134): the snapshot is read by the snapshot reader of the
// booking's supplier (supply/readers `orderSnapshotReaderOf`); another supplier's snapshot shows no order, and a
// supplier without a reader is refused, never read with the Amadeus reader.
//
// The capabilities of the booking's source (OBE-137, `consoleSourceRefusalOf`): canPatch needs `updateOrder`, canIssue,
// canResync and canRetrieve a known source; a missing one is false with `no_amadeus_order`, after the booking's own
// reasons, and the same rule refuses the operation itself. Since OBE-156 the action list answers the neutral
// `not_supported` there (the two expectations of OBE-137 changed, ruling T class 2), while `consoleSourceRefusalOf`
// keeps `no_amadeus_order` for the operations; for a booking of a source Velexis supplies no reason is
// `no_amadeus_order`.
//
// Console scope for both kinds of source (OBE-152; ADR-0030 Annex A rules 1.1, 1.3 and 3.2): for a booking of a source
// Velexis supplies the list's and the detail's order id, the offices, the sync block's and the events' call-log ids are
// `null`, the supplier's calls and the queue placements empty, the wrapped order `null` and the fare rules without the
// supplier's verbatim rules, the supplier actor is "Supplier", and canRetrieve is false with `not_supported`; the net
// amounts (the OTA's cost price) and the record locator are as for an own source, whose answers are as before. One
// expectation of OBE-156 changed (ruling T, class 2): a Velexis booking with an order and a declaration is offered
// everything but canRetrieve.
import { describe, expect, it } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import { FAKE_CAPABILITIES, FAKE_SUPPLIER, FakeAdapter, fakeOffer } from "../../test/supply/fake-adapter";
import { CANCEL_CUTOFF_MS } from "../bookings/allowed-actions";
import type { BookingRow } from "../bookings/bookings.repository";
import { localDayOf, type ModeTicket } from "../bookings/cancellation-mode";
import type { Booking } from "../bookings/order-recorder";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import type { ServicingCapability } from "../supply/interface";
import {
  consoleActionsOf,
  consoleCancellationModeOf,
  consoleOrderOf,
  consoleSourceRefusalOf,
  reviewClosureRefusalOf,
  staffCancelRefusalOf,
  toConsoleBase,
  toConsoleBooking,
  toConsoleBookingSummary,
  toConsoleEvent,
  toConsoleStaffAction,
  toSupplierSync,
  eventActorOf,
  maskedRecordOf,
  NEUTRAL_SUPPLIER_NAME,
  VELEXIS_SUPPORT_NAME,
  type ConsoleActionsInput,
  type ConsoleBaseInput,
  type ConsoleCancellationModeInput,
  type ConsoleDetailsInput,
} from "./console-bookings.mapper";
import type {
  ConsoleBookingDetailsRow,
  ConsoleBookingListRow,
  ConsoleEventRow,
  ConsoleSupplierRequestRow,
} from "./console-bookings.repository";

/** A source that serves every after-sales operation by API (OBE-136), as Amadeus does `cancel` and `void`. */
const BY_API: ServicingCapability = Object.freeze({
  cancel: "api",
  void: "api",
  refund: "api",
  change: "api",
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const now = new Date();
const at = (offsetMs: number): Date => new Date(now.getTime() + offsetMs);

/** A confirmed round trip 30 days ahead, with an order, for a caller with every permission. */
function input(overrides: Partial<ConsoleActionsInput> = {}): ConsoleActionsInput {
  return {
    status: "confirmed",
    ticketingStatus: "pending",
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: "eJzTd9f3NjIJdgMADeQCtg",
    ticketingDeadlineAt: at(20 * DAY),
    lastArrivalAt: at(37 * DAY + 3 * HOUR),
    segments: [
      { departureAt: at(30 * DAY), isFlown: false },
      { departureAt: at(37 * DAY), isFlown: false },
    ],
    lastRefreshAt: null,
    now,
    can: () => true,
    capabilities: FAKE_CAPABILITIES,
    ...overrides,
  };
}

describe("consoleActionsOf: canCancel (FIX-W30-OTA)", () => {
  it("[FIX-W30-OTA AC3] refuses a booking whose first flight departed but did not land, as console.bookings.cancel does", () => {
    for (const segments of [
      // Departed an hour ago and lands in an hour; the return is in 5 days.
      [
        { departureAt: at(-HOUR), isFlown: false },
        { departureAt: at(5 * DAY), isFlown: false },
      ],
      // Amadeus says the first flight is flown.
      [
        { departureAt: at(-DAY), isFlown: true },
        { departureAt: at(5 * DAY), isFlown: false },
      ],
    ]) {
      const actions = consoleActionsOf(input({ segments, lastArrivalAt: at(5 * DAY + 3 * HOUR) }));
      expect([actions.canCancel, actions.reasons["canCancel"]]).toEqual([false, "flown"]);
      // Nothing else depends on a departure: a patch and a note are still offered.
      expect(actions).toMatchObject({ canPatch: true, canAddNote: true });
    }
  });

  it("[FIX-W30-OTA AC3] offers it until the first departure: staff have no self-service window", () => {
    const soon = consoleActionsOf(
      input({
        segments: [{ departureAt: at(CANCEL_CUTOFF_MS - HOUR), isFlown: false }],
        lastArrivalAt: at(DAY),
      }),
    );
    expect([soon.canCancel, soon.reasons["canCancel"]]).toEqual([true, undefined]);
    expect(consoleActionsOf(input()).canCancel).toBe(true);
  });

  it("[FIX-W30-OTA AC3] gives the state and the permission first", () => {
    const departed = [{ departureAt: at(-HOUR), isFlown: false }];
    expect(consoleActionsOf(input({ segments: departed, status: "cancelled" })).reasons["canCancel"]).toBe(
      "cancelled",
    );
    expect(consoleActionsOf(input({ segments: departed, amadeusOrderId: null })).reasons["canCancel"]).toBe(
      "no_amadeus_order",
    );
    expect(
      consoleActionsOf(input({ segments: departed, can: (permission) => permission !== "bookings:cancel" }))
        .reasons["canCancel"],
    ).toBe("no_permission");
  });
});

describe("consoleActionsOf: a cancellation in progress (FIX-W33-OTA)", () => {
  it("[FIX-W33-OTA] [OBE-061] refuses canCancel with pending while a cancellation is undecided or another one's DELETE is in flight", () => {
    const pending = consoleActionsOf(input({ cancellationPending: true }));
    expect([pending.canCancel, pending.reasons["canCancel"]]).toEqual([false, "pending"]);
    // Nothing else waits for it: a patch, a note and a resync are still offered.
    expect(pending).toMatchObject({ canPatch: true, canAddNote: true, canRetrieve: true });
    // console.bookings.cancel's order of checks: the state and the permission, then pending, then the departure rule.
    const departed = [{ departureAt: at(-HOUR), isFlown: false }];
    expect(
      consoleActionsOf(input({ cancellationPending: true, segments: departed })).reasons["canCancel"],
    ).toBe("pending");
    expect(
      consoleActionsOf(input({ cancellationPending: true, status: "cancelled" })).reasons["canCancel"],
    ).toBe("cancelled");
    expect(
      consoleActionsOf(
        input({ cancellationPending: true, can: (permission) => permission !== "bookings:cancel" }),
      ).reasons["canCancel"],
    ).toBe("no_permission");
    expect(consoleActionsOf(input({ cancellationPending: false })).canCancel).toBe(true);
  });
});

describe("consoleCancellationModeOf: the API's clock for a same-day void (FIX-W35-OTA)", () => {
  /** The booking of `input()` as the cancellation mode reads it, unticketed, in `timeZone`. */
  function modeInput(overrides: Partial<ConsoleCancellationModeInput> = {}): ConsoleCancellationModeInput {
    return {
      status: "confirmed",
      supplier: "amadeus",
      supplierOrderRef: null,
      amadeusOrderId: "eJzTd9f3NjIJdgMADeQCtg",
      segments: input().segments,
      ticketingStatus: "pending",
      tickets: [],
      timeZone: "UTC",
      now,
      // The source's capability (OBE-136): cancel and void by API, today's rule.
      servicing: BY_API,
      ...overrides,
    };
  }

  /** The booking ticketed at `issuedAt` (one ticket per instant). */
  const ticketed = (...issuedAt: Array<Date | null>): Partial<ConsoleCancellationModeInput> => ({
    status: "ticketed",
    ticketingStatus: "issued",
    tickets: issuedAt.map((date): ModeTicket => ({ status: "ISSUED", issuedAt: date })),
  });

  it("[FIX-W35-OTA AC1] releases a booking without a ticket that holds a seat", () => {
    expect(consoleCancellationModeOf(modeInput())).toEqual({ mode: "release", voidDeadlineAt: null });
    expect(
      consoleCancellationModeOf(
        modeInput({
          ticketingStatus: "failed",
          tickets: [
            { status: "VOID", issuedAt: at(-3 * DAY) },
            { status: "REFUNDED", issuedAt: at(-3 * DAY) },
          ],
        }),
      ),
    ).toEqual({ mode: "release", voidDeadlineAt: null });
  });

  it("[FIX-W35-OTA AC1] voids tickets of today in the storefront's zone, until the next midnight there, in every zone", () => {
    for (const timeZone of [
      "UTC",
      "Europe/Oslo",
      "America/Los_Angeles",
      "Asia/Tokyo",
      "Pacific/Kiritimati",
    ]) {
      const today = localDayOf(now, timeZone);
      expect(consoleCancellationModeOf(modeInput({ ...ticketed(now, today.startsAt), timeZone }))).toEqual({
        mode: "void",
        voidDeadlineAt: today.endsAt.toISOString(),
      });
      // A ticket of the zone's yesterday, even an instant before its midnight, is a request to the airline.
      expect(
        consoleCancellationModeOf(
          modeInput({ ...ticketed(now, new Date(today.startsAt.getTime() - 1)), timeZone }),
        ),
      ).toEqual({ mode: "request_only", voidDeadlineAt: null });
    }
  });

  it("[FIX-W35-OTA AC1] decides by the storefront's zone, not by UTC: one instant is today in one zone and yesterday in another", () => {
    // The first instant of the day in Tokyo (UTC+9, no summer time) is still the previous day in Los Angeles.
    const tokyo = localDayOf(now, "Asia/Tokyo");
    const issuedAt = tokyo.startsAt;
    const inTokyo = consoleCancellationModeOf(modeInput({ ...ticketed(issuedAt), timeZone: "Asia/Tokyo" }));
    expect(inTokyo).toEqual({ mode: "void", voidDeadlineAt: tokyo.endsAt.toISOString() });
    const laDay = localDayOf(now, "America/Los_Angeles");
    const expected =
      issuedAt.getTime() >= laDay.startsAt.getTime() && issuedAt.getTime() < laDay.endsAt.getTime()
        ? { mode: "void", voidDeadlineAt: laDay.endsAt.toISOString() }
        : { mode: "request_only", voidDeadlineAt: null };
    expect(
      consoleCancellationModeOf(modeInput({ ...ticketed(issuedAt), timeZone: "America/Los_Angeles" })),
    ).toEqual(expected);
    // An unknown zone reads the day in UTC, as the cancellation does.
    const utc = localDayOf(now, "UTC");
    expect(
      consoleCancellationModeOf(modeInput({ ...ticketed(utc.startsAt), timeZone: "Mars/Olympus_Mons" })),
    ).toEqual({ mode: "void", voidDeadlineAt: utc.endsAt.toISOString() });
  });

  it("[FIX-W35-OTA AC1] makes a ticket of unknown issue time, or a ticketed state without tickets, a request", () => {
    expect(consoleCancellationModeOf(modeInput(ticketed(now, null)))).toEqual({
      mode: "request_only",
      voidDeadlineAt: null,
    });
    expect(consoleCancellationModeOf(modeInput({ status: "ticketed", ticketingStatus: "issued" }))).toEqual({
      mode: "request_only",
      voidDeadlineAt: null,
    });
  });

  it("[FIX-W35-OTA AC1] is null where console.bookings.cancel refuses the booking, and canCancel's reason agrees", () => {
    const departed = [{ departureAt: at(-HOUR), isFlown: false }];
    for (const refused of [
      { status: "cancelled" },
      { amadeusOrderId: null },
      { status: "pending", amadeusOrderId: null },
      { status: "failed", amadeusOrderId: null },
      { cancellationPending: true },
      { segments: departed },
    ] satisfies Partial<ConsoleCancellationModeInput>[]) {
      expect(consoleCancellationModeOf(modeInput({ ...ticketed(now), ...refused }))).toBeNull();
      expect(consoleActionsOf(input(refused)).canCancel).toBe(false);
    }
    // No self-service window: a booking 2 hours before its departure is still cancelled by the staff.
    const soon = [{ departureAt: at(CANCEL_CUTOFF_MS - HOUR), isFlown: false }];
    expect(consoleCancellationModeOf(modeInput({ segments: soon }))).toEqual({
      mode: "release",
      voidDeadlineAt: null,
    });
  });

  // OBE-136, its step 5: the staff cancellation's step follows the capability of the booking's source, so the mode the
  // OTA admin shows does too. The declarations are the fake's; no supplier's name is tested.
  it("[OBE-136] follows the source's capability: by request or missing, no release and no void, a request", () => {
    const today = localDayOf(now, "UTC");
    const byRequest = new FakeAdapter({
      capabilities: { servicing: { cancel: "request", void: "request", refund: "request", change: "none" } },
    }).capabilities.servicing;
    const missing = { cancel: "none", void: "none", refund: "none", change: "none" } as const;
    for (const servicing of [byRequest, missing, null]) {
      expect(consoleCancellationModeOf(modeInput({ servicing }))).toEqual({
        mode: "request_only",
        voidDeadlineAt: null,
      });
      expect(consoleCancellationModeOf(modeInput({ ...ticketed(today.startsAt), servicing }))).toEqual({
        mode: "request_only",
        voidDeadlineAt: null,
      });
    }
    // By API, today's rule: the fake's default declaration.
    const byApi = new FakeAdapter().capabilities.servicing;
    expect(consoleCancellationModeOf(modeInput({ servicing: byApi }))?.mode).toBe("release");
    expect(consoleCancellationModeOf(modeInput({ ...ticketed(today.startsAt), servicing: byApi }))).toEqual({
      mode: "void",
      voidDeadlineAt: today.endsAt.toISOString(),
    });
    // A refusal stays a refusal whatever the capability.
    expect(consoleCancellationModeOf(modeInput({ status: "cancelled", servicing: byRequest }))).toBeNull();
  });
});

describe("consoleActionsOf: canCloseReview (OBE-099)", () => {
  /** A booking the reconciliation handed to the staff: pending, no order, `reconcile_outcome = manual_review`. */
  const inReview = (overrides: Partial<ConsoleActionsInput> = {}): ConsoleActionsInput =>
    input({
      status: "pending",
      ticketingStatus: "manual_review",
      amadeusOrderId: null,
      ticketingDeadlineAt: null,
      reconcileOutcome: "manual_review",
      ...overrides,
    });

  it("[OBE-099 AC1] offers the closure of a booking in Reconciliation review to a caller with bookings:cancel", () => {
    const actions = consoleActionsOf(inReview());
    expect(actions.canCloseReview).toBe(true);
    expect(actions.reasons).not.toHaveProperty("canCloseReview");
    // The other actions still refuse a pending booking: the closure is its only way out.
    expect(actions).toMatchObject({
      canIssue: false,
      canCancel: false,
      canResync: false,
      reasons: { canIssue: "pending", canCancel: "pending", canResync: "pending" },
    });
    expect(reviewClosureRefusalOf({ status: "pending", reconcileOutcome: "manual_review" })).toBeUndefined();
  });

  it("[OBE-099 AC2] refuses every booking that is not in review with not_in_review, a review already closed included", () => {
    for (const state of [
      // Reconciling: the reconciliation still decides.
      { status: "pending", reconcileOutcome: null },
      // A pending booking without its reconciliation (a claim in flight).
      { status: "pending" },
      // A review closed as found, or as not booked.
      { status: "confirmed", reconcileOutcome: "found", amadeusOrderId: "eJzTd9f3NjIJdgMADeQCtg" },
      { status: "failed", reconcileOutcome: "not_found" },
      // Any other booking, whatever its outcome says.
      { status: "confirmed", reconcileOutcome: null },
      { status: "ticketed", reconcileOutcome: "manual_review" },
      { status: "cancelled", reconcileOutcome: "manual_review" },
    ] satisfies Partial<ConsoleActionsInput>[]) {
      const booking = input({ amadeusOrderId: null, ...state });
      const actions = consoleActionsOf(booking);
      expect([state, actions.canCloseReview, actions.reasons["canCloseReview"]]).toEqual([
        state,
        false,
        "not_in_review",
      ]);
      expect(reviewClosureRefusalOf(booking)).toBe("not_in_review");
    }
  });

  it("[OBE-099 AC2] names no_permission first for a caller without bookings:cancel (finance, viewer, a key without it)", () => {
    for (const booking of [inReview(), input({ status: "confirmed" })]) {
      const actions = consoleActionsOf({
        ...booking,
        can: (permission) => permission !== "bookings:cancel",
      });
      expect([actions.canCloseReview, actions.reasons["canCloseReview"]]).toEqual([false, "no_permission"]);
    }
    // bookings:write or bookings:issue alone do not open it.
    const writer = consoleActionsOf(
      inReview({ can: (permission) => permission === "bookings:write" || permission === "bookings:issue" }),
    );
    expect(writer.reasons["canCloseReview"]).toBe("no_permission");
    expect(writer.canAddNote).toBe(true);
  });
});

describe("toConsoleStaffAction (OBE-196)", () => {
  const row = {
    id: "sact_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    actorType: "platform_staff",
    actorId: "acc_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    staffEmail: null,
    staffRole: null,
    action: "support.handoff_redeemed",
    targetType: "booking",
    targetId: "bkg_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    bookingId: "bkg_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    reason: "Supplier asks about the refund of this order",
    outcome: "succeeded",
    requestId: "req_1",
    createdAt: now,
  };

  it("shows the support interface's actor as Velexis support with the platform account's id [OBE-196 AC4]", () => {
    expect(VELEXIS_SUPPORT_NAME).toBe("Velexis support");
    expect(toConsoleStaffAction(row)).toEqual({
      id: row.id,
      action: "support.handoff_redeemed",
      targetType: "booking",
      targetId: row.targetId,
      bookingId: row.bookingId,
      reason: row.reason,
      outcome: "succeeded",
      actor: { type: "platform_staff", id: row.actorId, name: "Velexis support", email: null, role: null },
      requestId: "req_1",
      createdAt: now.toISOString(),
    });
    // A stray e-mail or role in the row never reaches the OTA for this actor.
    expect(toConsoleStaffAction({ ...row, staffEmail: "x@example.com", staffRole: "owner" }).actor).toEqual({
      type: "platform_staff",
      id: row.actorId,
      name: "Velexis support",
      email: null,
      role: null,
    });
  });

  it("keeps the staff, key and system actors as before", () => {
    const staff = toConsoleStaffAction({
      ...row,
      actorType: "staff",
      actorId: "stf_1",
      staffEmail: "a@example.com",
      staffRole: "agent",
    });
    expect(staff.actor).toEqual({
      type: "staff",
      id: "stf_1",
      name: null,
      email: "a@example.com",
      role: "agent",
    });
    expect(toConsoleStaffAction({ ...row, actorType: "api_key", actorId: "key_1" }).actor).toEqual({
      type: "api_key",
      id: "key_1",
      name: null,
      email: null,
      role: null,
    });
    expect(toConsoleStaffAction({ ...row, actorType: "system", actorId: null }).actor).toEqual({
      type: "system",
      id: null,
      name: "Velexis",
      email: null,
      role: null,
    });
  });
});

describe("consoleOrderOf: the snapshot read by its booking's supplier (OBE-134)", () => {
  const snapshot = buildCreatedOrderBody()["data"] as { id: string };

  it("[OBE-134 AC2] reads an Amadeus booking's snapshot through the Amadeus reader, which names its order", () => {
    expect(consoleOrderOf(snapshot, null, AMADEUS_SUPPLIER)).toMatchObject({ flightOrderId: snapshot.id });
  });

  it("[OBE-134 AC2] shows no order for another supplier's snapshot, and refuses a supplier without a reader", () => {
    const fakeSnapshot = new FakeAdapter().snapshotOf("fake-order-1", [fakeOffer()]);
    expect(consoleOrderOf(fakeSnapshot, null, AMADEUS_SUPPLIER)).toBeNull();
    for (const supplier of [FAKE_SUPPLIER, "", "Amadeus"]) {
      expect(() => consoleOrderOf(snapshot, null, supplier)).toThrow(
        `no order snapshot reader reads the supplier ${JSON.stringify(supplier)}`,
      );
      expect(() => consoleOrderOf(null, null, supplier)).toThrow("no order snapshot reader");
    }
  });
});

describe("toConsoleBookingSummary supply members [OBE-148 AC1, AC2]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const row: ConsoleBookingListRow = {
    id: "bkg_01JTEST000000000000000001",
    reference: "VX9M4TQ7",
    status: "confirmed",
    channel: "storefront",
    environment: "test",
    recordLocator: "ABC123",
    supplier: AMADEUS_SUPPLIER,
    supplierOrderRef: null,
    amadeusOrderId: null,
    customerId: null,
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    leadTravelerName: "TESTA SAMPLE",
    leadLastName: "SAMPLE",
    travelersCount: 1,
    tripType: "one_way",
    originIata: "MAD",
    destinationIata: "ORY",
    firstDepartureLocal: "2030-01-10T07:15:00",
    returnLocal: null,
    validatingCarrier: "IB",
    ticketingStatus: "pending",
    ticketingDeadlineAt: null,
    paymentStatus: "paid",
    currency: "EUR",
    totalAmount: "220.90",
    netAmount: "200.00",
    markupAmount: "20.90",
    lastSyncedAt: null,
    syncError: null,
    hasScheduleChange: false,
    tags: [],
    createdByStaffId: null,
    createdAt: new Date("2029-12-01T10:00:00Z"),
    cancelledAt: null,
    sortKey: null,
    supplyId: SUPPLY_ID,
  };

  it("answers the row's supply id, and leaves the label to the console's interceptor", () => {
    const summary = toConsoleBookingSummary(row, 2, now);
    expect(summary.supplyId).toBe(SUPPLY_ID);
    expect(summary).not.toHaveProperty("supplyLabel");
  });

  it("answers no supply id for a row without one", () => {
    expect(toConsoleBookingSummary({ ...row, supplyId: null }, 2, now)).not.toHaveProperty("supplyId");
  });
});

describe("toConsoleBookingSummary record locator by source [OBE-154]", () => {
  // A list row as its rows hold it: the supplier's record in bookings.record_locator and the supplier's order number in
  // bookings.supplier_order_ref (OBE-125); the airline's own reference is a stored record of its own.
  const SUPPLIER_RECORD = "QX8P4R";
  const AIRLINE_RECORD = "AFX7Y2";
  const SUPPLIER_ORDER_REF = "SORD7731";
  const row: ConsoleBookingListRow = {
    id: "bkg_01JTEST000000000000000003",
    reference: "VX7K2Q9R",
    status: "confirmed",
    channel: "storefront",
    environment: "test",
    recordLocator: SUPPLIER_RECORD,
    supplier: AMADEUS_SUPPLIER,
    supplierOrderRef: SUPPLIER_ORDER_REF,
    amadeusOrderId: null,
    customerId: null,
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    leadTravelerName: "TESTA SAMPLE",
    leadLastName: "SAMPLE",
    travelersCount: 1,
    tripType: "one_way",
    originIata: "MAD",
    destinationIata: "ORY",
    firstDepartureLocal: "2030-01-10T07:15:00",
    returnLocal: null,
    validatingCarrier: "IB",
    ticketingStatus: "pending",
    ticketingDeadlineAt: null,
    paymentStatus: "paid",
    currency: "EUR",
    totalAmount: "220.90",
    netAmount: "200.00",
    markupAmount: "20.90",
    lastSyncedAt: null,
    syncError: null,
    hasScheduleChange: false,
    tags: [],
    createdByStaffId: null,
    createdAt: new Date("2029-12-01T10:00:00Z"),
    cancelledAt: null,
    sortKey: null,
    supplyId: "sup_0123456789ABCDEF",
  };
  const records = (...airline: string[]) => ({
    booking: { recordLocator: SUPPLIER_RECORD, originSystemCode: "1A" },
    records: [
      {
        reference: SUPPLIER_RECORD,
        originSystemCode: "1A",
        creationDate: null,
        flightOfferId: "1",
        isPrimary: true,
      },
      ...airline.map((reference) => ({
        reference,
        originSystemCode: "AF",
        creationDate: null,
        flightOfferId: "1",
        isPrimary: false,
      })),
    ],
  });

  it("an own source answers the row's main locator, with or without its records, as before", () => {
    expect(toConsoleBookingSummary(row, 2, now).recordLocator).toBe(SUPPLIER_RECORD);
    expect(
      toConsoleBookingSummary(row, 2, now, { velexisSource: false, locators: records(AIRLINE_RECORD) })
        .recordLocator,
    ).toBe(SUPPLIER_RECORD);
  });

  it("a Velexis source answers the airline's reference, never the supplier's record or order number", () => {
    const summary = toConsoleBookingSummary(row, 2, now, {
      velexisSource: true,
      locators: records(AIRLINE_RECORD),
    });
    expect(summary.recordLocator).toBe(AIRLINE_RECORD);
    expect(JSON.stringify(summary)).not.toContain(SUPPLIER_RECORD);
    expect(JSON.stringify(summary)).not.toContain(SUPPLIER_ORDER_REF);
  });

  it("a Velexis source without an airline record, or whose records were not read, answers null", () => {
    expect(
      toConsoleBookingSummary(row, 2, now, { velexisSource: true, locators: records() }).recordLocator,
    ).toBeNull();
    expect(
      toConsoleBookingSummary(row, 2, now, { velexisSource: true, locators: undefined }).recordLocator,
    ).toBeNull();
  });
});

describe("toConsoleBooking supply members [OBE-148 AC1, AC2]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const booking = {
    id: "bkg_01JTEST000000000000000002",
    environment: "test",
    status: "confirmed",
    amadeusOrderId: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    checkoutId: null,
    pricedOfferId: null,
    customerId: null,
    contactEmail: "traveller@example.com",
    issueRequested: false,
    currency: "EUR",
    pricingMode: "markup",
    netAmount: "200.00",
    netBaseAmount: "180.00",
    netFeesAmount: "0.00",
    taxesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    totalAmount: "220.90",
  } as unknown as BookingRow;
  const details: ConsoleBookingDetailsRow = {
    environment: "test",
    createdByStaffId: null,
    netServicesAmount: null,
    markupRuleId: null,
    markupRuleName: null,
    ticketingAgreement: null,
    automatedProcess: null,
    formOfPayments: null,
    commissions: null,
    formOfIdentifications: null,
    failureCode: null,
    failureMessage: null,
    tags: [],
    paymentStatus: "paid",
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    reconcileOutcome: null,
  };
  const input: ConsoleDetailsInput = {
    booking,
    details,
    minorUnits: 2,
    supplierSync: {
      status: "synced",
      lastSyncedAt: null,
      lastAttemptAt: null,
      lastError: null,
      lastSupplierRequestId: null,
      nextScheduledSyncAt: null,
      differences: [],
    } as unknown as ConsoleDetailsInput["supplierSync"],
    events: [],
    notes: [],
    supplierRequests: [],
    staffActions: [],
    consoleActions: {} as ConsoleDetailsInput["consoleActions"],
    cancellationMode: null,
  };
  /** The customer-shaped booking it is built on (toCustomerBooking, unit-tested with bookings.mapper.ts). */
  const base = (supplyId?: string): Booking =>
    ({ id: booking.id, ...(supplyId === undefined ? {} : { supplyId }) }) as unknown as Booking;

  it("keeps the base's supply id, and leaves the label to the console's interceptor", () => {
    const answer = toConsoleBooking(base(SUPPLY_ID), input);
    expect(answer.supplyId).toBe(SUPPLY_ID);
    expect(answer).not.toHaveProperty("supplyLabel");
  });

  it("answers no supply id when the base has none", () => {
    const answer = toConsoleBooking(base(), input);
    expect(answer.id).toBe(booking.id);
    expect(answer).not.toHaveProperty("supplyId");
  });
});

describe("consoleActionsOf: the capabilities of the booking's source (OBE-137)", () => {
  it("offers a patch to a source that declares Update order only, and refuses it with not_supported otherwise", () => {
    const without = consoleActionsOf(input({ capabilities: { ...FAKE_CAPABILITIES, updateOrder: false } }));

    expect(consoleActionsOf(input()).canPatch).toBe(true);
    // OBE-156: the neutral reason where OBE-137 answered `no_amadeus_order` (ruling T, class 2).
    expect([without.canPatch, without.reasons["canPatch"]]).toEqual([false, "not_supported"]);
    // The other operations need a known source only.
    expect([without.canIssue, without.canResync, without.canRetrieve]).toEqual([true, true, true]);
  });

  it("refuses the patch, issue, resync and retrieve of a booking whose supplier declares nothing", () => {
    const actions = consoleActionsOf(input({ capabilities: null }));

    for (const action of ["canPatch", "canIssue", "canResync", "canRetrieve"] as const) {
      // OBE-156: the neutral reason where OBE-137 answered `no_amadeus_order` (ruling T, class 2).
      expect([action, actions[action], actions.reasons[action]]).toEqual([action, false, "not_supported"]);
    }
    // A cancellation keeps its own rule (cancellationMode): a missing declaration never refuses it.
    expect(actions.canCancel).toBe(true);
  });

  it("gives the booking's own reasons first", () => {
    const cancelled = consoleActionsOf(input({ status: "cancelled", capabilities: null }));

    expect(cancelled.reasons["canPatch"]).not.toBe("no_amadeus_order");
    expect(cancelled.reasons["canIssue"]).not.toBe("no_amadeus_order");
    expect([cancelled.reasons["canPatch"], cancelled.reasons["canIssue"]]).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });

  it("is the one rule the console operations ask before any call", () => {
    expect(consoleSourceRefusalOf("patch", { ...FAKE_CAPABILITIES, updateOrder: false })).toBe(
      "no_amadeus_order",
    );
    expect(consoleSourceRefusalOf("patch", FAKE_CAPABILITIES)).toBeUndefined();
    for (const operation of ["patch", "issue", "resync", "retrieve"] as const) {
      expect(consoleSourceRefusalOf(operation, null)).toBe("no_amadeus_order");
    }
    for (const operation of ["issue", "resync", "retrieve"] as const) {
      expect(consoleSourceRefusalOf(operation, { ...FAKE_CAPABILITIES, updateOrder: false })).toBeUndefined();
    }
  });
});

describe("consoleActionsOf: the neutral reason not_supported (OBE-156)", () => {
  const ACTIONS = ["canIssue", "canPatch", "canCancel", "canResync", "canRetrieve"] as const;

  it("[OBE-156 AC2] answers not_supported for every missing capability, the booking's own reasons first", () => {
    const actions = consoleActionsOf(input({ capabilities: null }));
    for (const action of ["canPatch", "canIssue", "canResync", "canRetrieve"] as const) {
      expect([action, actions.reasons[action]]).toEqual([action, "not_supported"]);
    }
    expect(Object.values(actions.reasons)).not.toContain("no_amadeus_order");
    // The permission still comes first.
    const denied = consoleActionsOf(input({ capabilities: null, can: () => false }));
    expect(denied.reasons["canPatch"]).toBe("no_permission");
  });

  it("[OBE-156 AC2] never answers no_amadeus_order for a source Velexis supplies: not_supported in its place", () => {
    const withoutOrder = consoleActionsOf(input({ velexisSource: true, amadeusOrderId: null }));
    for (const action of ACTIONS) {
      expect([action, withoutOrder[action], withoutOrder.reasons[action]]).toEqual([
        action,
        false,
        "not_supported",
      ]);
    }
    const missing = consoleActionsOf(input({ velexisSource: true, capabilities: null }));
    expect(Object.values(missing.reasons)).not.toContain("no_amadeus_order");
    // Its other reasons are as for any source, and a booking with an order and a declaration is offered everything
    // but the verbatim order's retrieve (OBE-152, ruling T class 2: this expectation was `canRetrieve: true`).
    expect(consoleActionsOf(input({ velexisSource: true, status: "cancelled" })).reasons["canPatch"]).toBe(
      "cancelled",
    );
    expect(consoleActionsOf(input({ velexisSource: true }))).toMatchObject({
      canIssue: true,
      canPatch: true,
      canCancel: true,
      canResync: true,
      canRetrieve: false,
      reasons: { canRetrieve: "not_supported" },
    });
  });

  it("[OBE-156 AC3] keeps no_amadeus_order for a booking of an own source without an order, as before", () => {
    for (const velexisSource of [false, undefined]) {
      const actions = consoleActionsOf(
        input({ amadeusOrderId: null, ...(velexisSource === undefined ? {} : { velexisSource }) }),
      );
      for (const action of ACTIONS) {
        expect([action, actions.reasons[action]]).toEqual([action, "no_amadeus_order"]);
      }
    }
  });

  it("refuses the cancellation of a Velexis booking without an order by the same neutral rule", () => {
    const refusal = staffCancelRefusalOf({
      status: "confirmed",
      supplier: FAKE_SUPPLIER,
      supplierOrderRef: null,
      amadeusOrderId: null,
      segments: [],
      now: new Date(),
      velexisSource: true,
    });
    expect(refusal).toBe("not_supported");
    expect(
      staffCancelRefusalOf({
        status: "confirmed",
        supplier: AMADEUS_SUPPLIER,
        supplierOrderRef: null,
        amadeusOrderId: null,
        segments: [],
        now: new Date(),
      }),
    ).toBe("no_amadeus_order");
  });
});

describe("console scope of a booking for both kinds of source [OBE-152]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const ORDER_ID = "eJzTd9f3NjIJdgMADeQCtg";
  const OFFICE = "NCE1A0950";
  const CALL = "sreq_01JTEST00000000000000001";
  const listRow: ConsoleBookingListRow = {
    id: "bkg_01JTEST000000000000000152",
    reference: "VX1K5Q2R",
    status: "confirmed",
    channel: "storefront",
    environment: "test",
    recordLocator: "QX8P4R",
    supplier: AMADEUS_SUPPLIER,
    supplierOrderRef: null,
    amadeusOrderId: ORDER_ID,
    customerId: null,
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    leadTravelerName: "TESTA SAMPLE",
    leadLastName: "SAMPLE",
    travelersCount: 1,
    tripType: "one_way",
    originIata: "MAD",
    destinationIata: "ORY",
    firstDepartureLocal: "2030-01-10T07:15:00",
    returnLocal: null,
    validatingCarrier: "IB",
    ticketingStatus: "pending",
    ticketingDeadlineAt: null,
    paymentStatus: "paid",
    currency: "EUR",
    totalAmount: "220.90",
    netAmount: "200.00",
    markupAmount: "20.90",
    lastSyncedAt: null,
    syncError: null,
    hasScheduleChange: false,
    tags: [],
    createdByStaffId: null,
    createdAt: new Date("2029-12-01T10:00:00Z"),
    cancelledAt: null,
    sortKey: null,
    supplyId: SUPPLY_ID,
  };
  const supplierEvent: ConsoleEventRow = {
    id: "evt_01JTEST00000000000000001",
    type: "booking.synced",
    actorType: "supplier",
    actorId: null,
    actorName: null,
    statusFrom: "confirmed",
    statusTo: "confirmed",
    summary: "The order was read again.",
    data: {},
    visibleToCustomer: false,
    supplierRequestId: CALL,
    createdAt: new Date("2029-12-01T10:05:00Z"),
  };
  const call: ConsoleSupplierRequestRow = {
    id: CALL,
    environment: "test",
    operation: "bookings.sync",
    amadeusApi: "FlightOrderManagement",
    amadeusOperationId: "getFlightOrder",
    httpMethod: "GET",
    path: `/v1/booking/flight-orders/${ORDER_ID}`,
    officeId: OFFICE,
    httpStatus: 200,
    outcome: "succeeded",
    errorCodes: [],
    durationMs: 120,
    correlationId: null,
    requestId: "req_1",
    bookingId: listRow.id,
    searchId: null,
    staffId: null,
    redacted: true,
    truncated: false,
    createdAt: new Date("2029-12-01T10:05:00Z"),
  };
  const booking = {
    id: listRow.id,
    environment: "test",
    status: "confirmed",
    amadeusOrderId: ORDER_ID,
    queuingOfficeId: OFFICE,
    ownerOfficeId: OFFICE,
    checkoutId: null,
    pricedOfferId: null,
    customerId: null,
    contactEmail: "traveller@example.com",
    issueRequested: false,
    currency: "EUR",
    pricingMode: "markup",
    netAmount: "200.00",
    netBaseAmount: "180.00",
    netFeesAmount: "0.00",
    taxesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    totalAmount: "220.90",
  } as unknown as BookingRow;
  const details: ConsoleBookingDetailsRow = {
    environment: "test",
    createdByStaffId: null,
    netServicesAmount: null,
    markupRuleId: null,
    markupRuleName: null,
    ticketingAgreement: null,
    automatedProcess: [{ code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: OFFICE }],
    formOfPayments: null,
    commissions: null,
    formOfIdentifications: null,
    failureCode: null,
    failureMessage: null,
    tags: [],
    paymentStatus: "paid",
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    reconcileOutcome: null,
  };
  const snapshot = buildCreatedOrderBody()["data"] as { id: string };
  const syncInput = {
    status: "fresh" as const,
    lastSyncedAt: null,
    lastAttemptAt: null,
    syncError: null,
    lastSupplierRequestId: CALL,
    nextScheduledSyncAt: null,
    differences: [],
  };
  /** The detail's input for a source of the kind `velexisSource` tells (absent: an own source, as before). */
  const detailsInput = (velexisSource?: boolean): ConsoleDetailsInput => ({
    booking,
    details,
    minorUnits: 2,
    supplierSync: toSupplierSync({ ...syncInput, ...(velexisSource === undefined ? {} : { velexisSource }) }),
    events: [supplierEvent],
    notes: [],
    supplierRequests: [call],
    staffActions: [],
    consoleActions: {} as ConsoleDetailsInput["consoleActions"],
    cancellationMode: null,
    ...(velexisSource === undefined ? {} : { velexisSource }),
  });
  /** The customer-shaped base with the wrapped order and fare rules that carry the supplier's verbatim rules. */
  const base = (): Booking =>
    ({
      id: booking.id,
      amadeus: consoleOrderOf(snapshot, null, AMADEUS_SUPPLIER),
      fareRules: {
        bookingId: booking.id,
        currency: "EUR",
        available: true,
        types: ["refunds"],
        rules: [],
        amadeus: [{ flightOfferId: "1", fareRules: { currency: "EUR", rules: [] } }],
        loadedAt: "2029-12-01T10:00:00.000Z",
      },
      recordLocator: "QX8P4R",
    }) as unknown as Booking;

  it("[OBE-152 AC1] the list row of a Velexis source answers no order id; its locator and net amounts are as before", () => {
    const velexis = toConsoleBookingSummary(listRow, 2, now, undefined, true);
    const own = toConsoleBookingSummary(listRow, 2, now);

    expect(velexis.amadeusOrderId).toBeNull();
    expect({ ...velexis, amadeusOrderId: ORDER_ID }).toEqual(own);
    expect(velexis.net).toEqual({ amount: "200.00", currency: "EUR" });
    expect(velexis.recordLocator).toBe(listRow.recordLocator);
  });

  it("[OBE-152 AC3] the list row of an own source answers its order id as before", () => {
    expect(toConsoleBookingSummary(listRow, 2, now, undefined, false).amadeusOrderId).toBe(ORDER_ID);
  });

  it("[OBE-152 AC1] the detail of a Velexis source has no order, office, call-log id, queue placement or verbatim rules", () => {
    const answer = toConsoleBooking(base(), detailsInput(true));

    expect(answer).toMatchObject({
      amadeus: null,
      amadeusOrderId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      automatedProcess: [],
      recentSupplierRequests: [],
      supplierSync: { lastSupplierRequestId: null },
    });
    expect(answer.fareRules).not.toHaveProperty("amadeus");
    expect(answer.fareRules).toMatchObject({ bookingId: booking.id, available: true });
    expect(answer.events).toEqual([
      expect.objectContaining({
        actor: { type: "supplier", id: null, name: NEUTRAL_SUPPLIER_NAME, email: null, role: null },
        supplierRequestId: null,
      }),
    ]);
    const text = JSON.stringify(answer);
    for (const word of ["Amadeus", OFFICE, ORDER_ID, CALL]) {
      expect([word, text.includes(word)]).toEqual([word, false]);
    }
    // The net amounts are the OTA's cost price, the stored amounts, as for an own source.
    expect(answer.pricing).toEqual(toConsoleBooking(base(), detailsInput()).pricing);
    expect(answer.recordLocator).toBe("QX8P4R");
  });

  it("[OBE-152 AC3] the detail of an own source keeps the order, the offices, the calls and the supplier's name", () => {
    for (const answer of [
      toConsoleBooking(base(), detailsInput()),
      toConsoleBooking(base(), detailsInput(false)),
    ]) {
      expect(answer).toMatchObject({
        amadeus: { flightOrderId: snapshot.id },
        amadeusOrderId: ORDER_ID,
        queuingOfficeId: OFFICE,
        ownerOfficeId: OFFICE,
        automatedProcess: [expect.objectContaining({ officeId: OFFICE })],
        recentSupplierRequests: [expect.objectContaining({ id: CALL, officeId: OFFICE })],
        supplierSync: { lastSupplierRequestId: CALL },
        events: [
          expect.objectContaining({
            actor: expect.objectContaining({ name: "Amadeus" }),
            supplierRequestId: CALL,
          }),
        ],
      });
      expect(answer.fareRules?.amadeus).toHaveLength(1);
    }
  });

  it("[OBE-152 AC1] names the supplier actor neutrally and drops the call-log id for a Velexis source only", () => {
    expect(eventActorOf(supplierEvent, true).name).toBe("Supplier");
    expect(eventActorOf(supplierEvent).name).toBe("Amadeus");
    expect(eventActorOf({ ...supplierEvent, actorType: "system" }, true).name).toBe("Velexis");
    expect(toConsoleEvent(supplierEvent, true).supplierRequestId).toBeNull();
    expect(toConsoleEvent(supplierEvent).supplierRequestId).toBe(CALL);
    expect(toSupplierSync({ ...syncInput, velexisSource: true }).lastSupplierRequestId).toBeNull();
    expect(toSupplierSync(syncInput).lastSupplierRequestId).toBe(CALL);
  });

  it("[OBE-152 AC1] shows no wrapped order for a Velexis source, and the order for an own source", () => {
    expect(consoleOrderOf(snapshot, null, AMADEUS_SUPPLIER, true)).toBeNull();
    expect(consoleOrderOf(snapshot, null, AMADEUS_SUPPLIER, false)).toMatchObject({
      flightOrderId: snapshot.id,
    });
  });

  it("[OBE-152 AC2] refuses canRetrieve with not_supported for a Velexis source, after the booking's own reasons", () => {
    const velexis = consoleActionsOf(input({ velexisSource: true }));
    expect([velexis.canRetrieve, velexis.reasons["canRetrieve"]]).toEqual([false, "not_supported"]);
    // The other actions are as for an own source.
    expect(velexis).toMatchObject({ canIssue: true, canPatch: true, canResync: true, canAddNote: true });
    expect(consoleActionsOf(input({ velexisSource: true, status: "pending" })).reasons["canRetrieve"]).toBe(
      "pending",
    );
    expect(consoleActionsOf(input({ velexisSource: true, can: () => false })).reasons["canRetrieve"]).toBe(
      "no_permission",
    );
  });

  it("[OBE-152 AC3] offers canRetrieve for an own source as before", () => {
    for (const actions of [consoleActionsOf(input()), consoleActionsOf(input({ velexisSource: false }))]) {
      expect([actions.canRetrieve, actions.reasons["canRetrieve"]]).toEqual([true, undefined]);
    }
  });
});

// The customer-shaped base of console.bookings.get (`toConsoleBase`, FIX-W84-CONSOLE; the owner's answer 7 of
// 2026-12-11): for a booking of a source Velexis supplies it is toCustomerBooking in console scope with the source, so
// it answers the airline records only, the airline's main locator or `null` (record-locators.ts, OBE-154's rule) and
// OBE-217's neutral offer ids in the segments, the records and the fare rules; an OTA's own source answers its stored
// records and offer ids, as before. The booking's stored offer ids are the supplier's ("7" and "9"); one airline record
// names an offer outside the order, and one stored fare rule an offer no segment names.
describe("toConsoleBase: the records and offer ids of a booking by its source [FIX-W84-CONSOLE]", () => {
  const SUPPLIER_RECORD = "QX8P4T";
  const AIRLINE_RECORD = "AFX7Y2";
  const OTHER_AIRLINE_RECORD = "KLM9Q1";
  const OUTBOUND_OFFER = "7";
  const RETURN_OFFER = "9";
  const booking = {
    id: "bkg_01JTEST0000000000000FIX84",
    environment: "test",
    reference: "VXK7M2Q9",
    channel: "storefront",
    customerId: null,
    status: "ticketed",
    supplier: AMADEUS_SUPPLIER,
    supplyId: "sup_0123456789ABCDEF",
    recordLocator: SUPPLIER_RECORD,
    originSystemCode: "1A",
    tripType: "round_trip",
    currency: "EUR",
    pricingMode: "markup",
    netAmount: "200.00",
    netBaseAmount: "180.00",
    netFeesAmount: "0.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "220.90",
    amountPaid: "220.90",
    amountRefunded: "0.00",
    ticketingStatus: "issued",
    ticketingDeadlineAt: null,
    lastTicketingDate: null,
    issuedAt: null,
    confirmationHeld: false,
    lastSyncedAt: null,
    lastArrivalAt: new Date("2030-02-10T12:00:00Z"),
    metadata: {},
    version: 4,
    createdAt: new Date("2029-12-01T10:00:00Z"),
    updatedAt: new Date("2029-12-01T10:00:00Z"),
    cancelledAt: null,
  } as unknown as BookingRow;
  const segment = (offerId: string, itineraryIndex: number, departure: string) => ({
    id: `seg_${offerId}`,
    amadeusFlightOfferId: offerId,
    amadeusSegmentId: String(itineraryIndex + 1),
    itineraryIndex,
    segmentIndex: 0,
    carrierCode: "AF",
    flightNumber: "6",
    operatingCarrierCode: null,
    aircraftCode: null,
    departureIata: itineraryIndex === 0 ? "CDG" : "JFK",
    departureTerminal: null,
    departureLocal: `${departure}T10:00:00`,
    departureAt: new Date(`${departure}T10:00:00Z`),
    arrivalIata: itineraryIndex === 0 ? "JFK" : "CDG",
    arrivalTerminal: null,
    arrivalLocal: `${departure}T12:35:00`,
    arrivalAt: new Date(`${departure}T18:35:00Z`),
    durationMinutes: 515,
    numberOfStops: 0,
    cabin: "ECONOMY",
    bookingClass: "Y",
    fareBasis: null,
    brandedFare: null,
    includedCheckedBags: null,
    status: "HK",
    isFlown: false,
  });
  const record = (reference: string, originSystemCode: string, flightOfferId: string, isPrimary = false) => ({
    reference,
    originSystemCode,
    creationDate: null,
    flightOfferId,
    isPrimary,
  });
  const rule = { category: "REFUND", notApplicable: false };
  const input = (airline: boolean): ConsoleBaseInput =>
    ({
      booking,
      children: {
        travelers: [],
        contacts: [],
        segments: [segment(OUTBOUND_OFFER, 0, "2030-02-01"), segment(RETURN_OFFER, 1, "2030-02-10")],
        tickets: [],
        remarks: [],
        associatedRecords: [
          record(SUPPLIER_RECORD, "1A", OUTBOUND_OFFER, true),
          ...(airline
            ? [record(AIRLINE_RECORD, "AF", RETURN_OFFER), record(OTHER_AIRLINE_RECORD, "KL", "42")]
            : []),
        ],
      },
      travelers: [],
      payments: [],
      policy: "issue_after_payment",
      minorUnits: 2,
      now: new Date("2029-12-02T10:00:00Z"),
      allowedActions: {},
      ancillaries: [],
      refunds: [],
      documents: [],
      cancelledBy: null,
      cancelReason: null,
      cancellationFacts: {
        cancelled: undefined,
        state: { kind: "none" },
        claimPending: false,
        payments: new Map(),
      },
      amadeus: null,
      fareConditions: null,
      fareRules: {
        booking,
        stored: {
          loadedAt: "2029-12-01T10:00:00.000Z",
          types: ["refunds"],
          offers: [
            { flightOfferId: RETURN_OFFER, fareRules: { currency: "EUR", rules: [rule] } },
            { flightOfferId: "11", fareRules: { currency: "EUR", rules: [rule] } },
          ],
        },
        offers: [],
        minorUnits: 2,
      },
      syncStatus: "fresh",
      warnings: [],
    }) as unknown as ConsoleBaseInput;

  it("answers a Velexis source's airline records only, the first as the main locator, with neutral offer ids", () => {
    const base = toConsoleBase(input(true), true);

    expect(base.recordLocator).toBe(AIRLINE_RECORD);
    expect(
      base.recordLocators.map((entry) => [entry.reference, entry.kind, entry.primary, entry.flightOfferId]),
    ).toEqual([
      [AIRLINE_RECORD, "airline", true, "2"],
      // A record that names an offer outside the order answers no offer id.
      [OTHER_AIRLINE_RECORD, "airline", false, null],
    ]);
    expect(base.itineraries.map((itinerary) => itinerary.segments[0]?.flightOfferId)).toEqual(["1", "2"]);
    // The fare rules are numbered with the segments; an offer no segment names after them.
    expect(base.fareRules?.rules.map((entry) => entry.flightOfferId)).toEqual(["2", "3"]);
    expect(base.fareRules).not.toHaveProperty("amadeus");
    expect(JSON.stringify(base)).not.toContain(SUPPLIER_RECORD);
  });

  it("answers null as a Velexis source's main locator while the airline has given no record", () => {
    const base = toConsoleBase(input(false), true);

    expect(base.recordLocator).toBeNull();
    expect(base.recordLocators).toEqual([]);
    expect(JSON.stringify(base)).not.toContain(SUPPLIER_RECORD);
  });

  it("keeps the base's records and offer ids in the console booking of a Velexis source", () => {
    const base = toConsoleBase(input(true), true);
    const details = {
      environment: "test",
      createdByStaffId: null,
      netServicesAmount: null,
      markupRuleId: null,
      markupRuleName: null,
      ticketingAgreement: null,
      automatedProcess: null,
      formOfPayments: null,
      commissions: null,
      formOfIdentifications: null,
      failureCode: null,
      failureMessage: null,
      tags: [],
      paymentStatus: "paid",
      customerEmail: null,
      customerFirstName: null,
      customerLastName: null,
      customerStatus: null,
      reconcileOutcome: null,
    } satisfies ConsoleBookingDetailsRow;

    const answer = toConsoleBooking(base, {
      booking,
      details,
      minorUnits: 2,
      supplierSync: toSupplierSync({
        status: "fresh",
        lastSyncedAt: null,
        lastAttemptAt: null,
        syncError: null,
        lastSupplierRequestId: null,
        nextScheduledSyncAt: null,
        differences: [],
        velexisSource: true,
      }),
      events: [],
      notes: [],
      supplierRequests: [],
      staffActions: [],
      consoleActions: {} as ConsoleDetailsInput["consoleActions"],
      cancellationMode: null,
      velexisSource: true,
    });

    expect([answer.recordLocator, answer.recordLocators, answer.itineraries, answer.fareRules]).toEqual([
      base.recordLocator,
      base.recordLocators,
      base.itineraries,
      base.fareRules,
    ]);
    expect(JSON.stringify(answer)).not.toContain(SUPPLIER_RECORD);
  });

  it("answers an own source's stored records and offer ids, as before", () => {
    const base = toConsoleBase(input(true), false);

    expect(base.recordLocator).toBe(SUPPLIER_RECORD);
    expect(
      base.recordLocators.map((entry) => [entry.reference, entry.kind, entry.primary, entry.flightOfferId]),
    ).toEqual([
      [SUPPLIER_RECORD, "supplier", true, OUTBOUND_OFFER],
      [AIRLINE_RECORD, "airline", false, RETURN_OFFER],
      [OTHER_AIRLINE_RECORD, "airline", false, "42"],
    ]);
    expect(base.itineraries.map((itinerary) => itinerary.segments[0]?.flightOfferId)).toEqual([
      OUTBOUND_OFFER,
      RETURN_OFFER,
    ]);
    expect(base.fareRules?.rules.map((entry) => entry.flightOfferId)).toEqual([RETURN_OFFER, "11"]);
    expect(base.fareRules?.amadeus?.map((entry) => entry.flightOfferId)).toEqual([RETURN_OFFER, "11"]);
  });
});

// The console-only offer ids of a booking by its source (`toConsoleBooking` with the booking's `segments`,
// FIX-W84-CONSOLE): for a source Velexis supplies, `formOfPayments[].flightOfferIds` and
// `formOfIdentifications[].flightOfferIds` answer the neutral ids, numbered as the base's segments number them; an id
// outside the order is left out, and a form of identification left with none answers no `flightOfferIds`. An OTA's own
// source answers the stored ids, as before.
describe("toConsoleBooking: the offer ids of the forms of payment and of identification by source [FIX-W84-CONSOLE]", () => {
  const booking = {
    id: "bkg_01JTEST0000000000000FIX85",
    environment: "test",
    status: "confirmed",
    amadeusOrderId: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    checkoutId: null,
    pricedOfferId: null,
    customerId: null,
    contactEmail: "traveller@example.com",
    issueRequested: false,
    currency: "EUR",
    pricingMode: "markup",
    netAmount: "200.00",
    netBaseAmount: "180.00",
    netFeesAmount: "0.00",
    taxesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    totalAmount: "220.90",
  } as unknown as BookingRow;
  const details: ConsoleBookingDetailsRow = {
    environment: "test",
    createdByStaffId: null,
    netServicesAmount: null,
    markupRuleId: null,
    markupRuleName: null,
    ticketingAgreement: null,
    automatedProcess: null,
    formOfPayments: [
      { other: { method: "ACCOUNT", flightOfferIds: ["9", "7"] } },
      { other: { method: "CASH", flightOfferIds: ["42"] } },
    ],
    commissions: null,
    formOfIdentifications: [
      {
        identificationType: "PASSPORT",
        number: "123456789",
        travelerIds: ["1"],
        flightOfferIds: ["7", "42"],
      },
      { identificationType: "PASSPORT", number: "987654321", travelerIds: ["2"], flightOfferIds: ["42"] },
    ],
    failureCode: null,
    failureMessage: null,
    tags: [],
    paymentStatus: "paid",
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    reconcileOutcome: null,
  };
  /** The booking's segments: offer "7" outbound, then "9". */
  const segments = [{ amadeusFlightOfferId: "7" }, { amadeusFlightOfferId: "9" }];
  const detailsInput = (velexisSource: boolean): ConsoleDetailsInput => ({
    booking,
    details,
    minorUnits: 2,
    supplierSync: {} as ConsoleDetailsInput["supplierSync"],
    events: [],
    notes: [],
    supplierRequests: [],
    staffActions: [],
    consoleActions: {} as ConsoleDetailsInput["consoleActions"],
    cancellationMode: null,
    velexisSource,
    segments,
  });
  const base = { id: booking.id } as unknown as Booking;

  it("answers a Velexis source's neutral ids, leaving out an offer outside the order", () => {
    const answer = toConsoleBooking(base, detailsInput(true));

    expect(answer.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([["2", "1"], []]);
    expect(answer.formOfIdentifications.map((entry) => entry.flightOfferIds)).toEqual([["1"], undefined]);
    expect(answer.formOfIdentifications[1]).not.toHaveProperty("flightOfferIds");
    // The numbers are cut as before.
    expect(answer.formOfIdentifications.map((entry) => entry.number)).toEqual(["6789", "4321"]);
  });

  it("answers no offer id of those members for a Velexis source whose segments were not given", () => {
    const answer = toConsoleBooking(base, { ...detailsInput(true), segments: undefined });

    expect(answer.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([[], []]);
    expect(answer.formOfIdentifications.every((entry) => !("flightOfferIds" in entry))).toBe(true);
  });

  it("answers an own source's stored ids, as before", () => {
    const answer = toConsoleBooking(base, detailsInput(false));

    expect(answer.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([["9", "7"], ["42"]]);
    expect(answer.formOfIdentifications.map((entry) => entry.flightOfferIds)).toEqual([["7", "42"], ["42"]]);
    expect(toConsoleBooking(base, { ...detailsInput(false), segments: undefined }).formOfPayments).toEqual(
      answer.formOfPayments,
    );
  });
});

// The stored events of a booking (`toConsoleBooking`'s `events`, FIX-W85-CONSOLE; the owner's answer 2 of 2026-12-13):
// for a booking of a source Velexis supplies a stored `booking.created`, `booking.reconcile_closed` or
// `booking.reconciled` that names the supplier's record (the booking's stored main record, when the answer's records do
// not list it) answers `data.recordLocator: null` and its summary without " (record locator X)"; an event that names an
// airline record keeps it, a staff note is answered verbatim in the events and the notes, and an own source's events
// are as stored. The rows are made up on the spot.
describe("toConsoleBooking: the stored events of a booking by its source [FIX-W85-CONSOLE]", () => {
  const SUPPLIER_RECORD = "L2P9XC";
  const AIRLINE_RECORD = "AFX7Y2";
  const REFERENCE = "VX7K2Q9M";
  const booking = {
    id: "bkg_01JTEST0000000000000FIX85",
    environment: "test",
    status: "confirmed",
    recordLocator: SUPPLIER_RECORD,
    amadeusOrderId: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    checkoutId: null,
    pricedOfferId: null,
    customerId: null,
    contactEmail: "traveller@example.com",
    issueRequested: false,
    currency: "EUR",
    pricingMode: "markup",
    netAmount: "200.00",
    netBaseAmount: "180.00",
    netFeesAmount: "0.00",
    taxesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    totalAmount: "220.90",
  } as unknown as BookingRow;
  const details = {
    environment: "test",
    createdByStaffId: null,
    netServicesAmount: null,
    markupRuleId: null,
    markupRuleName: null,
    ticketingAgreement: null,
    automatedProcess: null,
    formOfPayments: null,
    commissions: null,
    formOfIdentifications: null,
    failureCode: null,
    failureMessage: null,
    tags: [],
    paymentStatus: "paid",
    customerEmail: null,
    customerFirstName: null,
    customerLastName: null,
    customerStatus: null,
    reconcileOutcome: "found",
  } satisfies ConsoleBookingDetailsRow;
  const event = (id: string, type: string, summary: string, data: unknown): ConsoleEventRow => ({
    id: `evt_01JTEST0000000000000FIX8${id}`,
    type,
    actorType: "system",
    actorId: null,
    actorName: null,
    statusFrom: "pending",
    statusTo: "confirmed",
    summary,
    data,
    visibleToCustomer: type === "booking.created",
    supplierRequestId: null,
    createdAt: new Date("2029-12-01T10:05:00Z"),
  });
  const created = event(
    "1",
    "booking.created",
    `Booking ${REFERENCE} confirmed by the airline (record locator ${SUPPLIER_RECORD}).`,
    { recordLocator: SUPPLIER_RECORD, issueRequested: false },
  );
  const closed = event(
    "2",
    "booking.reconcile_closed",
    `Reconciliation review closed by the travel agency: the order of booking ${REFERENCE} was found (record locator ${SUPPLIER_RECORD}) and recorded.`,
    { outcome: "order_found", recordLocator: SUPPLIER_RECORD },
  );
  const reconciled = event(
    "3",
    "booking.reconciled",
    `The order of booking ${REFERENCE} was found at the airline after a timeout and recorded.`,
    { outcome: "found", attempt: 2, recordLocator: SUPPLIER_RECORD },
  );
  const airline = event(
    "4",
    "booking.created",
    `Booking ${REFERENCE} confirmed by the airline (record locator ${AIRLINE_RECORD}).`,
    { recordLocator: AIRLINE_RECORD, issueRequested: false },
  );
  const note = event("5", "staff.note", `Found ${SUPPLIER_RECORD} (record locator ${SUPPLIER_RECORD}).`, {
    text: `Found ${SUPPLIER_RECORD} (record locator ${SUPPLIER_RECORD}).`,
  });
  const events = [created, closed, reconciled, airline, note];
  const detailsInput = (velexisSource: boolean): ConsoleDetailsInput => ({
    booking,
    details,
    minorUnits: 2,
    supplierSync: {} as ConsoleDetailsInput["supplierSync"],
    events,
    notes: [note],
    supplierRequests: [],
    staffActions: [],
    consoleActions: {} as ConsoleDetailsInput["consoleActions"],
    cancellationMode: null,
    velexisSource,
    segments: [],
  });
  /** The customer-shaped base: a Velexis source's lists the airline record only (`toConsoleBase`). */
  const base = (records: readonly string[]): Booking =>
    ({
      id: booking.id,
      recordLocator: records[0] ?? null,
      recordLocators: records.map((reference) => ({ reference, originSystemCode: "AF", kind: "airline" })),
    }) as unknown as Booking;
  const summaries = (answer: { readonly events: readonly { readonly summary: string }[] }) =>
    answer.events.map((entry) => entry.summary);
  const locators = (answer: { readonly events: readonly { readonly data?: Record<string, unknown> }[] }) =>
    answer.events.map((entry) => entry.data?.["recordLocator"]);

  it("[FIX-W85-CONSOLE] stored events of a Velexis source answer without the supplier's record; an airline record and a note stay", () => {
    const answer = toConsoleBooking(base([AIRLINE_RECORD]), detailsInput(true));

    expect(summaries(answer)).toEqual([
      `Booking ${REFERENCE} confirmed by the airline.`,
      `Reconciliation review closed by the travel agency: the order of booking ${REFERENCE} was found and recorded.`,
      reconciled.summary,
      airline.summary,
      note.summary,
    ]);
    expect(locators(answer)).toEqual([null, null, null, AIRLINE_RECORD, undefined]);
    expect(answer.events.map((entry) => entry.data)).toEqual([
      { recordLocator: null, issueRequested: false },
      { outcome: "order_found", recordLocator: null },
      { outcome: "found", attempt: 2, recordLocator: null },
      { recordLocator: AIRLINE_RECORD, issueRequested: false },
      note.data,
    ]);
    // A staff note is the staff's own words, in the events and in the notes.
    expect(answer.notes.map((entry) => entry.text)).toEqual([(note.data as { text: string }).text]);
    // Hidden when answered, never rewritten: the rows are as stored.
    expect(created.data).toEqual({ recordLocator: SUPPLIER_RECORD, issueRequested: false });
  });

  it("[FIX-W85-CONSOLE] stored events of a Velexis source without an airline record hide the supplier's record too", () => {
    const answer = toConsoleBooking(base([]), detailsInput(true));

    expect(locators(answer)).toEqual([null, null, null, AIRLINE_RECORD, undefined]);
    expect(JSON.stringify(answer.events.slice(0, 4))).not.toContain(SUPPLIER_RECORD);
  });

  it("[FIX-W85-CONSOLE] stored events of an own source are answered as stored", () => {
    const answer = toConsoleBooking(base([SUPPLIER_RECORD, AIRLINE_RECORD]), detailsInput(false));

    expect(summaries(answer)).toEqual(events.map((entry) => entry.summary));
    expect(answer.events.map((entry) => entry.data)).toEqual(events.map((entry) => entry.data));
    expect(toConsoleEvent(created)).toEqual(toConsoleEvent(created, false, SUPPLIER_RECORD));
  });

  it("[FIX-W85-CONSOLE] masks the stored main record only when the answer does not list it as an airline record", () => {
    expect(maskedRecordOf(SUPPLIER_RECORD, [{ reference: AIRLINE_RECORD }])).toBe(SUPPLIER_RECORD);
    expect(maskedRecordOf(SUPPLIER_RECORD, [])).toBe(SUPPLIER_RECORD);
    expect(maskedRecordOf(AIRLINE_RECORD, [{ reference: AIRLINE_RECORD }])).toBeNull();
    expect(maskedRecordOf(null, [])).toBeNull();
    // A Velexis source's booking whose main record is an airline record the answer lists hides nothing.
    const answer = toConsoleBooking(base([SUPPLIER_RECORD]), detailsInput(true));
    expect(summaries(answer)).toEqual(events.map((entry) => entry.summary));
  });
});
