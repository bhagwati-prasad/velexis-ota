// The supply of a booking as the console reads it (OAD-025, lib/supply.ts): `supplyId` and `supplyLabel` as the API
// answers them (OBE-148), whether a booking is Velexis-supplied, and nothing for a missing member.
import { describe, expect, it } from "vitest";

import { SUPPLY_STRINGS, VELEXIS_SUPPLY_LABEL, isVelexisSupplied, supplyOf } from "@/lib/supply";

const VELEXIS_ID = "sup_01JC8Z5V2K7N3Q9R";
const OWN_ID = "sup_01JC8Z5V2K7N3Q9S";

describe("supplyOf", () => {
  it("[OAD-025 AC3] reads a Velexis source's label and id", () => {
    expect(supplyOf({ supplyId: VELEXIS_ID, supplyLabel: "Velexis" })).toEqual({
      id: VELEXIS_ID,
      label: "Velexis",
      velexis: true,
    });
    expect(VELEXIS_SUPPLY_LABEL).toBe("Velexis");
    expect(SUPPLY_STRINGS.label).toBe("Supply");
  });

  it("[OAD-025 AC3] shows an own source's label as answered, which is not Velexis", () => {
    // The OTA's own source: the API answers the source row's supplier key, shown as it is.
    expect(supplyOf({ supplyId: OWN_ID, supplyLabel: "own-supplier" })).toEqual({
      id: OWN_ID,
      label: "own-supplier",
      velexis: false,
    });
  });

  it("[OAD-025 AC3] keeps the id when the API could not tell the source, and guesses nothing", () => {
    expect(supplyOf({ supplyId: VELEXIS_ID })).toEqual({ id: VELEXIS_ID, label: undefined, velexis: false });
    expect(supplyOf({ supplyId: VELEXIS_ID, supplyLabel: null })).toEqual({
      id: VELEXIS_ID,
      label: undefined,
      velexis: false,
    });
  });

  it("[OAD-025 AC3] answers nothing for a booking without either member, a blank one or no booking", () => {
    expect(supplyOf({})).toBeUndefined();
    expect(supplyOf({ supplyId: null, supplyLabel: null })).toBeUndefined();
    expect(supplyOf({ supplyId: " ", supplyLabel: "" })).toBeUndefined();
    expect(supplyOf(null)).toBeUndefined();
    expect(supplyOf(undefined)).toBeUndefined();
  });
});

describe("isVelexisSupplied", () => {
  it("[OAD-025 AC3] is true for the label Velexis only", () => {
    expect(isVelexisSupplied({ supplyId: VELEXIS_ID, supplyLabel: "Velexis" })).toBe(true);
    expect(isVelexisSupplied({ supplyLabel: "Velexis" })).toBe(true);
    expect(isVelexisSupplied({ supplyId: OWN_ID, supplyLabel: "own-supplier" })).toBe(false);
    // The id alone says nothing about the source; the label's letter case is the API's.
    expect(isVelexisSupplied({ supplyId: VELEXIS_ID })).toBe(false);
    expect(isVelexisSupplied({ supplyId: VELEXIS_ID, supplyLabel: "velexis" })).toBe(false);
    expect(isVelexisSupplied({})).toBe(false);
    expect(isVelexisSupplied(null)).toBe(false);
  });
});
