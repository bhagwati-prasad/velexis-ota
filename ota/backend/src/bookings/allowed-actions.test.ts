// The self-service actions of a booking (OBE-046, allowed-actions.ts): each action and the reason of each refusal,
// over bookings built relative to one `now` (no calendar date is fixed). Pure function; no service is called.
//
// Since OBE-156 the rules take the capabilities of the booking's source: the bookings of every case before it are
// Amadeus bookings with the Amadeus adapter's declaration (`AMADEUS_CAPABILITIES`), so every case keeps its answer; the
// cases of OBE-156 give the fake source (test/supply/fake-adapter.ts) other declarations, and none at all.
import { describe, expect, it } from "vitest";
import { FAKE_CAPABILITIES, FAKE_SUPPLIER } from "../../test/supply/fake-adapter";
import { AMADEUS_CAPABILITIES } from "../supply/adapters/amadeus/amadeus.adapter";
import {
  allowedActionsOf,
  ANCILLARIES_CUTOFF_MS,
  BOOKING_ACTIONS,
  CANCEL_CUTOFF_MS,
  cancelDepartureReasonOf,
  REFRESH_THROTTLE_MS,
  STAFF_CANCEL_CUTOFF_MS,
  type AllowedActionsInput,
} from "./allowed-actions";
import { cancellationModeOf } from "./cancellation-mode";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const now = new Date();
const at = (offsetMs: number): Date => new Date(now.getTime() + offsetMs);

/** A confirmed round trip 30 days ahead: out on day 30, back on day 37. */
function input(overrides: Partial<AllowedActionsInput> = {}): AllowedActionsInput {
  return {
    status: "confirmed",
    ticketingStatus: "pending",
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: "eJzTd9f3NjIJdgMADeQCtg",
    lastArrivalAt: at(37 * DAY + 3 * HOUR),
    segments: [
      { departureAt: at(30 * DAY), arrivalAt: at(30 * DAY + 2 * HOUR), isFlown: false },
      { departureAt: at(37 * DAY), arrivalAt: at(37 * DAY + 3 * HOUR), isFlown: false },
    ],
    documentsReady: false,
    features: { selfServiceCancellation: true, ancillaries: true },
    lastRefreshAt: null,
    capabilities: AMADEUS_CAPABILITIES,
    now,
    ...overrides,
  };
}

describe("the allowed actions of a live booking", () => {
  it("allows cancelling, contacts, remarks and a refresh, and gives a reason for every action it refuses", () => {
    const actions = allowedActionsOf(input());

    expect(actions).toMatchObject({
      canCancel: true,
      canModifyContacts: true,
      canAddRemarks: true,
      canRefresh: true,
      canModifyTravelerDocuments: false,
      canModifyLoyaltyPrograms: false,
      canDownloadDocuments: false,
      canAddAncillaries: false,
    });
    // Traveller changes and post-booking extras are not offered in the MVP; nothing is ticketed yet.
    expect(actions.reasons).toEqual({
      canModifyTravelerDocuments: "disabled_by_ota",
      canModifyLoyaltyPrograms: "disabled_by_ota",
      canDownloadDocuments: "not_ticketed",
      canAddAncillaries: "disabled_by_ota",
    });
    for (const action of BOOKING_ACTIONS) {
      expect(action in actions.reasons).toBe(actions[action] === false);
    }
  });

  it("[FIX-W28-CANCEL AC3] refuses cancellation while one is undecided or waits for the staff, and without an Amadeus order", () => {
    const pending = allowedActionsOf(input({ cancellationPending: true }));
    expect(pending.canCancel).toBe(false);
    expect(pending.reasons["canCancel"]).toBe("pending");
    // The other actions do not depend on it.
    expect(pending).toMatchObject({ canModifyContacts: true, canAddRemarks: true, canRefresh: true });
    expect(allowedActionsOf(input({ cancellationPending: false })).canCancel).toBe(true);

    const withoutOrder = allowedActionsOf(input({ amadeusOrderId: null }));
    expect(withoutOrder.canCancel).toBe(false);
    expect(withoutOrder.reasons["canCancel"]).toBe("pending");
    // The quote's order of reasons: the OTA's switch comes before a pending cancellation.
    expect(
      allowedActionsOf(
        input({ cancellationPending: true, features: { selfServiceCancellation: false, ancillaries: true } }),
      ).reasons["canCancel"],
    ).toBe("disabled_by_ota");
  });

  it("refuses cancellation when the OTA has not turned self-service cancellation on", () => {
    const actions = allowedActionsOf(
      input({ features: { selfServiceCancellation: false, ancillaries: true } }),
    );

    expect(actions.canCancel).toBe(false);
    expect(actions.reasons["canCancel"]).toBe("disabled_by_ota");
  });

  it("refuses cancellation within 3 hours of the first departure and extra bags within 24 hours", () => {
    const soon = (offsetMs: number) =>
      input({
        segments: [{ departureAt: at(offsetMs), arrivalAt: at(offsetMs + 2 * HOUR), isFlown: false }],
        lastArrivalAt: at(offsetMs + 2 * HOUR),
      });

    expect(allowedActionsOf(soon(CANCEL_CUTOFF_MS - 60_000)).reasons["canCancel"]).toBe(
      "too_close_to_departure",
    );
    expect(allowedActionsOf(soon(CANCEL_CUTOFF_MS + 60_000)).canCancel).toBe(true);
    expect(allowedActionsOf(soon(ANCILLARIES_CUTOFF_MS - 60_000)).reasons["canAddAncillaries"]).toBe(
      "too_close_to_departure",
    );
    // Further away, the extras are refused for the MVP's reason only.
    expect(allowedActionsOf(soon(ANCILLARIES_CUTOFF_MS + 60_000)).reasons["canAddAncillaries"]).toBe(
      "disabled_by_ota",
    );
  });

  it("refuses cancellation once a flight has departed, but keeps contacts and remarks until the last one landed", () => {
    const outboundFlown = input({
      segments: [
        { departureAt: at(-2 * DAY), arrivalAt: at(-2 * DAY + 2 * HOUR), isFlown: true },
        { departureAt: at(5 * DAY), arrivalAt: at(5 * DAY + 3 * HOUR), isFlown: false },
      ],
      lastArrivalAt: at(5 * DAY + 3 * HOUR),
    });

    const actions = allowedActionsOf(outboundFlown);

    expect(actions.reasons["canCancel"]).toBe("flown");
    expect(actions.reasons["canAddAncillaries"]).toBe("flown");
    expect(actions).toMatchObject({ canModifyContacts: true, canAddRemarks: true, canRefresh: true });
  });

  it("refuses every change of a trip whose last flight has landed, and still allows a refresh", () => {
    const flown = input({
      status: "ticketed",
      ticketingStatus: "issued",
      segments: [{ departureAt: at(-3 * DAY), arrivalAt: at(-3 * DAY + 2 * HOUR), isFlown: false }],
      lastArrivalAt: at(-3 * DAY + 2 * HOUR),
    });

    const actions = allowedActionsOf(flown);

    for (const action of ["canCancel", "canModifyContacts", "canAddRemarks", "canModifyTravelerDocuments"]) {
      expect(actions.reasons[action]).toBe("flown");
    }
    expect(actions.canRefresh).toBe(true);
    // Ticketed but no document generated yet.
    expect(actions.reasons["canDownloadDocuments"]).toBe("pending");
  });

  it("allows downloading once a document is ready", () => {
    expect(
      allowedActionsOf(input({ status: "ticketed", ticketingStatus: "issued", documentsReady: true })),
    ).toMatchObject({
      canDownloadDocuments: true,
    });
  });

  it("throttles a refresh for 60 s after the last one", () => {
    const recent = allowedActionsOf(input({ lastRefreshAt: at(-(REFRESH_THROTTLE_MS - 1000)) }));
    const older = allowedActionsOf(input({ lastRefreshAt: at(-REFRESH_THROTTLE_MS) }));

    expect(recent.canRefresh).toBe(false);
    expect(recent.reasons["canRefresh"]).toBe("throttled");
    expect(older.canRefresh).toBe(true);
  });
});

describe("the allowed actions of a booking that is not live", () => {
  it.each(["pending", "failed", "cancelled"] as const)(
    "allows nothing for a %s booking, with its state as the reason",
    (status) => {
      const actions = allowedActionsOf(
        input({ status, ticketingStatus: status === "pending" ? "pending" : "not_applicable" }),
      );

      for (const action of BOOKING_ACTIONS) {
        expect(actions[action]).toBe(false);
        expect(actions.reasons[action]).toBe(status);
      }
    },
  );

  it("allows nothing to refresh without an Amadeus order", () => {
    const actions = allowedActionsOf(input({ amadeusOrderId: null }));

    expect(actions.reasons["canRefresh"]).toBe("pending");
  });

  it("keeps the documents of a cancelled booking downloadable", () => {
    const actions = allowedActionsOf(
      input({ status: "cancelled", ticketingStatus: "not_applicable", documentsReady: true }),
    );

    expect(actions.canDownloadDocuments).toBe(true);
    expect(actions.reasons["canCancel"]).toBe("cancelled");
  });
});

describe("the one departure rule of a cancellation (FIX-W30-OTA)", () => {
  /** Segments of a trip whose first flight left `departedMsAgo` ago and lands 2 hours after it left. */
  const departedNotLanded = (departedMsAgo: number, isFlown = false) => [
    { departureAt: at(-departedMsAgo), arrivalAt: at(2 * HOUR - departedMsAgo), isFlown },
    { departureAt: at(5 * DAY), arrivalAt: at(5 * DAY + 3 * HOUR), isFlown: false },
  ];
  /** The trips the rule is checked on, and what it says of each with and without the self-service window. */
  const trips = [
    {
      name: "first flight departed, not landed",
      segments: departedNotLanded(HOUR),
      selfService: "flown",
      staff: "flown",
    },
    {
      name: "first flight flown (Amadeus)",
      segments: departedNotLanded(-DAY, true),
      selfService: "flown",
      staff: "flown",
    },
    { name: "leaves at this instant", segments: departedNotLanded(0), selfService: "flown", staff: "flown" },
    {
      name: "leaves within 3 hours",
      segments: departedNotLanded(-(CANCEL_CUTOFF_MS - 60_000)),
      selfService: "too_close_to_departure",
      staff: undefined,
    },
    {
      name: "leaves in exactly 3 hours",
      segments: departedNotLanded(-CANCEL_CUTOFF_MS),
      selfService: "too_close_to_departure",
      staff: undefined,
    },
    {
      name: "leaves in more than 3 hours",
      segments: departedNotLanded(-(CANCEL_CUTOFF_MS + 60_000)),
      selfService: undefined,
      staff: undefined,
    },
    { name: "no segment", segments: [], selfService: "too_close_to_departure", staff: undefined },
  ] as const;

  it("[FIX-W30-OTA AC3] refuses once anything departed, landed or not, and within 3 hours of the first departure for self-service", () => {
    for (const trip of trips) {
      expect([trip.name, cancelDepartureReasonOf(trip.segments, now)]).toEqual([trip.name, trip.selfService]);
      expect([trip.name, cancelDepartureReasonOf(trip.segments, now, CANCEL_CUTOFF_MS)]).toEqual([
        trip.name,
        trip.selfService,
      ]);
      expect([trip.name, cancelDepartureReasonOf(trip.segments, now, STAFF_CANCEL_CUTOFF_MS)]).toEqual([
        trip.name,
        trip.staff,
      ]);
    }
  });

  it("[FIX-W30-OTA AC3] gives canCancel and the cancellation mode the same answer: never offered, then refused", () => {
    for (const trip of trips) {
      const lastArrivalAt = at(5 * DAY + 3 * HOUR);
      const actions = allowedActionsOf(input({ segments: trip.segments, lastArrivalAt }));
      const mode = cancellationModeOf({
        status: "confirmed",
        ticketingStatus: "pending",
        supplier: "amadeus",
        supplierOrderRef: null,
        amadeusOrderId: "eJzTd9f3NjIJdgMADeQCtg",
        lastArrivalAt,
        segments: trip.segments,
        tickets: [],
        selfServiceCancellation: true,
        timeZone: "UTC",
        now,
      });
      expect([trip.name, actions.canCancel, actions.reasons["canCancel"]]).toEqual([
        trip.name,
        trip.selfService === undefined,
        trip.selfService,
      ]);
      expect([trip.name, mode.mode !== "not_allowed", mode.notAllowedReason]).toEqual([
        trip.name,
        actions.canCancel,
        actions.reasons["canCancel"] ?? null,
      ]);
    }
    // A trip whose first flight departed but did not land keeps contacts and remarks, never the cancellation.
    const departed = allowedActionsOf(
      input({ segments: departedNotLanded(HOUR), lastArrivalAt: at(5 * DAY) }),
    );
    expect(departed).toMatchObject({ canCancel: false, canModifyContacts: true, canAddRemarks: true });
  });
});

describe("the allowed actions by the capabilities of the booking's source (OBE-156)", () => {
  /** A live booking of the fake source, its order named by `supplier_order_ref`, with the declaration `capabilities`. */
  const fake = (overrides: Partial<AllowedActionsInput> = {}): AllowedActionsInput =>
    input({
      supplier: FAKE_SUPPLIER,
      supplierOrderRef: "FAKE-ORDER-1",
      amadeusOrderId: null,
      capabilities: FAKE_CAPABILITIES,
      ...overrides,
    });
  const without = { ...FAKE_CAPABILITIES, extras: { bags: true, seats: true, afterBooking: false } };

  it("[OBE-156 AC3] answers an Amadeus booking with the Amadeus declaration as before, action by action", () => {
    const actions = allowedActionsOf(input());
    expect(actions.reasons).toEqual({
      canModifyTravelerDocuments: "disabled_by_ota",
      canModifyLoyaltyPrograms: "disabled_by_ota",
      canDownloadDocuments: "not_ticketed",
      canAddAncillaries: "disabled_by_ota",
    });
    expect(actions).toMatchObject({ canCancel: true, canRefresh: true, canAddAncillaries: false });
  });

  it("[OBE-156 AC1] refuses a refresh of a source that cannot read its orders with not_supported, never pending", () => {
    const actions = allowedActionsOf(fake({ capabilities: null }));
    expect([actions.canRefresh, actions.reasons["canRefresh"]]).toEqual([false, "not_supported"]);
    // A known source refreshes; the throttle still comes after the capability.
    expect(allowedActionsOf(fake()).canRefresh).toBe(true);
    expect(
      allowedActionsOf(fake({ capabilities: null, lastRefreshAt: at(-1000) })).reasons["canRefresh"],
    ).toBe("not_supported");
    expect(allowedActionsOf(fake({ lastRefreshAt: at(-1000) })).reasons["canRefresh"]).toBe("throttled");
    // The booking's own state still comes first.
    expect(allowedActionsOf(fake({ capabilities: null, status: "pending" })).reasons["canRefresh"]).toBe(
      "pending",
    );
  });

  it("[OBE-156 AC1] refuses extras after booking of a source that sells none, with a reason that is not pending", () => {
    for (const capabilities of [without, null]) {
      const actions = allowedActionsOf(fake({ capabilities }));
      expect(actions.canAddAncillaries).toBe(false);
      expect(actions.reasons["canAddAncillaries"]).not.toBe("pending");
      // Post-booking sales are off in the MVP: that rule, true for every source, comes first.
      expect(actions.reasons["canAddAncillaries"]).toBe("disabled_by_ota");
    }
    // The departure rules still answer first.
    const soon = fake({
      capabilities: without,
      segments: [{ departureAt: at(HOUR * 5), arrivalAt: at(HOUR * 7), isFlown: false }],
      lastArrivalAt: at(HOUR * 7),
    });
    expect(allowedActionsOf(soon).reasons["canAddAncillaries"]).toBe("too_close_to_departure");
  });

  it("[OBE-156 AC1] gives no reason pending to a live booking of a source without a declaration", () => {
    const actions = allowedActionsOf(fake({ capabilities: null }));
    for (const action of BOOKING_ACTIONS) {
      expect([action, actions.reasons[action]]).not.toEqual([action, "pending"]);
    }
    // The contacts and remarks rules read no capability.
    expect(actions).toMatchObject({ canModifyContacts: true, canAddRemarks: true });
  });

  it("[OBE-156] refuses cancelling while a ticketing request is in flight, with pending, and the quote by the same rule", () => {
    const inFlight = allowedActionsOf(fake({ ticketingInFlight: true }));
    expect([inFlight.canCancel, inFlight.reasons["canCancel"]]).toEqual([false, "pending"]);
    // Nothing else depends on it.
    expect(inFlight).toMatchObject({ canModifyContacts: true, canAddRemarks: true, canRefresh: true });
    expect(allowedActionsOf(fake({ ticketingInFlight: false })).canCancel).toBe(true);
    // The rules of before still come first.
    expect(
      allowedActionsOf(fake({ ticketingInFlight: true, status: "cancelled" })).reasons["canCancel"],
    ).toBe("cancelled");
    const quote = (ticketingInFlight: boolean) =>
      cancellationModeOf({
        status: "confirmed",
        ticketingStatus: "pending",
        supplier: FAKE_SUPPLIER,
        supplierOrderRef: "FAKE-ORDER-1",
        amadeusOrderId: null,
        lastArrivalAt: at(37 * DAY + 3 * HOUR),
        segments: input().segments,
        tickets: [],
        selfServiceCancellation: true,
        timeZone: "UTC",
        now,
        servicing: FAKE_CAPABILITIES.servicing,
        ticketingInFlight,
      });
    expect(quote(true)).toEqual({ mode: "not_allowed", notAllowedReason: "pending", voidDeadlineAt: null });
    expect(quote(false).mode).toBe("release");
  });

  it("[OBE-156] keeps cancelling offered for a source that cancels by request or declares nothing: the request-only path", () => {
    // The owner's answer of 2026-12-10: a request-only cancel still counts as cancellable (OBE-136's rule, plan §4.2,
    // OADR-0019 item 9), so a missing cancel capability never makes canCancel false.
    const byRequest = {
      ...FAKE_CAPABILITIES,
      servicing: { cancel: "request", void: "request", refund: "request", change: "request" },
    } as const;
    for (const capabilities of [byRequest, null]) {
      const actions = allowedActionsOf(fake({ capabilities }));
      expect([actions.canCancel, actions.reasons["canCancel"]]).toEqual([true, undefined]);
      const quote = cancellationModeOf({
        status: "confirmed",
        ticketingStatus: "pending",
        supplier: FAKE_SUPPLIER,
        supplierOrderRef: "FAKE-ORDER-1",
        amadeusOrderId: null,
        lastArrivalAt: at(37 * DAY + 3 * HOUR),
        segments: input().segments,
        tickets: [],
        selfServiceCancellation: true,
        timeZone: "UTC",
        now,
        servicing: capabilities?.servicing ?? null,
      });
      expect(quote).toEqual({ mode: "request_only", notAllowedReason: null, voidDeadlineAt: null });
    }
  });
});
