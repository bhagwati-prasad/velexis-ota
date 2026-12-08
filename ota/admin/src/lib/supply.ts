// The supply of a booking as the console shows it (OAD-025; multi-supplier plan §4.7, plan key OS-14; ADR-0030 items
// 3, 14 and 15; OBE-148).
//
// Console-scope answers carry two optional members on a booking and on a row of the bookings list: `supplyId`, the id
// of the supply source the booking was ordered from (`sup_` and 16 characters), and `supplyLabel`, who supplies that
// source: `Velexis` for a Velexis source, and for the OTA's own source the supplier as its source row names it (its
// key, such as the one of the OTA's own connection), since the OTA's API reads no display name of a supplier (OBE-148's
// note of 2026-12-02, accepted with the owner's go for wave 80). The API leaves `supplyLabel` out when it cannot tell
// the source, and both out for a row stored without a supply id: nothing is guessed here either, and a missing member
// shows nothing.
//
// Whether a booking is Velexis-supplied is read from the label alone (`VELEXIS_SUPPLY_LABEL`): no condition here or
// elsewhere in the console compares a supplier's name (OAD-025, step 3). The label is shown as answered: for an own
// source it is that OTA's own supplier, which its staff already know.
//
// Plain data and pure functions without imports: server and client components may use it.

/** `supplyLabel` of a Velexis source (OBE-148: `VELEXIS_SUPPLY_LABEL` of the OTA backend). */
export const VELEXIS_SUPPLY_LABEL = "Velexis";

/** The console's words for the supply. */
export const SUPPLY_STRINGS = Object.freeze({
  /** The bookings list's column and the booking overview's row. */
  label: "Supply",
});

/** What `supplyOf` reads of an answer: a booking (`ConsoleBooking`) or a row of the list (`ConsoleBookingSummary`). */
export interface SupplyHolder {
  readonly supplyId?: string | null | undefined;
  readonly supplyLabel?: string | null | undefined;
}

/** The supply of a booking as answered: either member may be missing, never both. */
export interface Supply {
  /** `supplyId`, when answered. */
  readonly id: string | undefined;
  /** `supplyLabel`, when answered. */
  readonly label: string | undefined;
  /** The label is `Velexis`: a Velexis source supplies the booking. */
  readonly velexis: boolean;
}

/** A member's value when it is a non-blank string, else `undefined`. */
function present(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The supply of `holder`, or `undefined` when it has neither `supplyId` nor `supplyLabel`. */
export function supplyOf(holder: SupplyHolder | null | undefined): Supply | undefined {
  const id = present(holder?.supplyId);
  const label = present(holder?.supplyLabel);
  if (id === undefined && label === undefined) {
    return undefined;
  }
  return { id, label, velexis: label === VELEXIS_SUPPLY_LABEL };
}

/** Whether a Velexis source supplies the booking of `holder`: its `supplyLabel` is `Velexis`. Without a label, no. */
export function isVelexisSupplied(holder: SupplyHolder | null | undefined): boolean {
  return supplyOf(holder)?.velexis === true;
}
