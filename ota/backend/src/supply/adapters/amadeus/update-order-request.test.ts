// The Amadeus adapter's pure step of Update order (update-order-request.ts; OBE-137, its step 2): the builders of
// bookings.update's PATCH body, moved here with their tests from bookings/booking-changes.service.test.ts (the contacts
// without the OTA's `isPrimary`, the remarks element with the new special requests and the Velexis remark, the order's
// flight offers by id), and the body of each kind of change, in the order the golden baseline compares.
import { describe, expect, it } from "vitest";
import type { UpdateOrderQuery } from "../../interface";
import {
  amadeusContactsOf,
  flightOfferRefsOf,
  patchRemarksOf,
  updateOrderBodyOf,
} from "./update-order-request";

describe("the contacts of the PATCH (moved from booking-changes.service.test.ts)", () => {
  it("sends each contact with the fields Amadeus knows, STANDARD by default and without the OTA's isPrimary", () => {
    expect(
      amadeusContactsOf([
        { isPrimary: true, emailAddress: "new@example.com", language: "sv" },
        { purpose: "INVOICE", companyName: "ACME AB", address: { countryCode: "SE", cityName: "Stockholm" } },
      ]),
    ).toEqual([
      { purpose: "STANDARD", emailAddress: "new@example.com", language: "sv" },
      { purpose: "INVOICE", companyName: "ACME AB", address: { countryCode: "SE", cityName: "Stockholm" } },
    ]);
  });
});

describe("the remarks of the PATCH (moved from booking-changes.service.test.ts)", () => {
  const stored = {
    general: [
      { subType: "GENERAL_MISCELLANEOUS", text: "VEGETARIAN MEAL PLEASE", travelerIds: ["1"] },
      { subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" },
    ],
    airline: [{ subType: "OTHER_SERVICE_INFORMATION", text: "VIP", airlineCode: "IB" }],
  };

  it("resends the stored general and airline remarks with the new ones, and the Velexis remark when it was lost", () => {
    const added = [{ text: "WHEELCHAIR AT ARRIVAL", travelerIds: [] }];
    expect(patchRemarksOf(stored, added, "VXK7M2Q9")).toEqual({
      general: [...stored.general, { subType: "GENERAL_MISCELLANEOUS", text: "WHEELCHAIR AT ARRIVAL" }],
      airline: stored.airline,
    });
    expect(patchRemarksOf({ general: [stored.general[0]] }, added, "VXK7M2Q9")).toEqual({
      general: [
        stored.general[0],
        { subType: "GENERAL_MISCELLANEOUS", text: "WHEELCHAIR AT ARRIVAL" },
        { subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" },
      ],
    });
  });

  it("names the order's flight offers by id: the snapshot's, else the segments'", () => {
    expect(flightOfferRefsOf({ flightOffers: [{ id: "2" }, { id: "3" }] }, [])).toEqual([
      { type: "flight-offer", id: "2" },
      { type: "flight-offer", id: "3" },
    ]);
    expect(flightOfferRefsOf({}, ["4", "4"])).toEqual([{ type: "flight-offer", id: "4" }]);
    expect(flightOfferRefsOf(undefined, [])).toEqual([{ type: "flight-offer", id: "1" }]);
  });
});

describe("the body of a change [OBE-137]", () => {
  const base: Omit<UpdateOrderQuery, "change"> = {
    supplierOrderRef: "eJzTd9f",
    ownerOfficeId: "NCE1A0950",
    queuingOfficeId: null,
    reference: "VXK7M2Q9",
    snapshot: {
      flightOffers: [{ id: "2" }],
      remarks: { general: [{ subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" }] },
    },
    segmentOfferRefs: ["9"],
  };

  it("bookings.update: type, id, the offers, the contacts and the remarks, in that order", () => {
    const data = updateOrderBodyOf({
      ...base,
      change: {
        kind: "contacts_and_requests",
        contacts: [{ isPrimary: true, emailAddress: "new@example.com" }],
        specialRequests: {
          stored: { general: [{ subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" }] },
          added: [{ text: "WHEELCHAIR AT ARRIVAL", travelerIds: ["1"] }],
        },
      },
    });
    expect(JSON.stringify(data)).toBe(
      JSON.stringify({
        type: "flight-order",
        id: "eJzTd9f",
        flightOffers: [{ type: "flight-offer", id: "2" }],
        contacts: [{ purpose: "STANDARD", emailAddress: "new@example.com" }],
        remarks: {
          general: [
            { subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" },
            { subType: "GENERAL_MISCELLANEOUS", text: "WHEELCHAIR AT ARRIVAL", travelerIds: ["1"] },
          ],
        },
      }),
    );
  });

  it("bookings.update: no remarks element without a special request to add, no contacts without contacts", () => {
    expect(
      updateOrderBodyOf({
        ...base,
        snapshot: null,
        change: { kind: "contacts_and_requests", specialRequests: { stored: {}, added: [] } },
      }),
    ).toEqual({ type: "flight-order", id: "eJzTd9f", flightOffers: [{ type: "flight-offer", id: "9" }] });
  });

  it("console.bookings.patch: each element as given, in the order given, after the envelope", () => {
    const travelers = [{ id: "1", name: { firstName: "TESTA" } }];
    const data = updateOrderBodyOf({
      ...base,
      change: { kind: "elements", elements: { ownerOfficeId: "NCE1A0951", travelers, contacts: [] } },
    });
    expect(Object.keys(data)).toEqual([
      "type",
      "id",
      "flightOffers",
      "ownerOfficeId",
      "travelers",
      "contacts",
    ]);
    expect(data["travelers"]).toBe(travelers);
  });
});
