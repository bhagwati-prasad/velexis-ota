// The capability declaration has the rows and values of the capability table of the multi-supplier plan §4.2
// (OBE-110). The table below is the plan's, copied cell for cell, with the code of each value beside it; the first
// test reads the plan itself, so a change on either side fails here until both agree.
//
// 2026-11-30 (OBE-121): the declaration gains a sixth row, `upsell`, after the plan's five, from the plan's key E2-14
// ("Upsell as a capability ..., skipped when missing", Annex B), which the plan's capability table does not hold. The
// first test still reads the plan's table and compares it with the five rows below unchanged; the row of the upsell is
// pinned against the plan's line of E2-14 instead, and the declaration's rows are the plan's five, then it. The
// expected value of CAPABILITY_ROWS and WHEN_CAPABILITY_MISSING changes by design (an added row).
//
// 2026-12-01 (OBE-131): a seventh row, `cardFeeQuote`, after the upsell, from the plan's key E3-08 ("Card-fee quote as
// a capability ...", Annex B), pinned against that line as the upsell's is. Ruling T: the expected value of
// CAPABILITY_ROWS and WHEN_CAPABILITY_MISSING changes by design again (an added row).
//
// 2026-12-08 (OBE-129): an eighth row, `paymentMethods`, after the card-fee quote, from the plan's key E3-06 ("... the
// airline-card completion (refused for a source without that payment method)", Annex B), pinned against that line as
// the upsell's is. Ruling T: the expected value of CAPABILITY_ROWS and WHEN_CAPABILITY_MISSING changes by design again
// (an added row), and the declaration below gains the row.
//
// 2026-12-09 (OBE-137): a ninth row, `updateOrder`, after the payment methods, from the plan's key E3-14 ("... the
// console action list reads the capabilities", Annex B), pinned against that line as the upsell's is. Ruling T: the
// expected value of CAPABILITY_ROWS and WHEN_CAPABILITY_MISSING changes by design again (an added row), and the
// declaration below gains the row.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { APP_DIR } from "../../config";
import {
  CAPABILITY_ROWS,
  EXTRAS,
  FIND_ORDER_MODES,
  PAYMENT_METHODS,
  SERVICE_MODES,
  SERVICE_OPERATIONS,
  TICKET_ISSUANCE,
  TICKET_PAYMENT,
  WHEN_CAPABILITY_MISSING,
  type CapabilityRow,
  type SupplierCapabilities,
} from "./index";

const PLAN = join(APP_DIR, "..", "..", "docs", "mvp", "plans", "multi-supplier-plan.md");

/** The plan's capability table, cell for cell, and the row of the declaration each line maps to. */
const PLAN_CAPABILITIES: ReadonlyArray<{
  label: string;
  values: string;
  whenMissing: string;
  row: CapabilityRow;
  missing: (typeof WHEN_CAPABILITY_MISSING)[CapabilityRow];
}> = [
  {
    label: "Search limits",
    values: "journeys, travellers, currencies",
    whenMissing: "the source is skipped for that query",
    row: "searchLimits",
    missing: "skip_source",
  },
  {
    label: "Extras",
    values: "bags, seats, after booking",
    whenMissing: "the step is skipped for that booking (owner)",
    row: "extras",
    missing: "skip_step",
  },
  {
    label: "Find order",
    values: "by queue and remark, by our reference, none",
    whenMissing: "a lost answer goes to staff (4.10)",
    row: "findOrder",
    missing: "to_staff",
  },
  {
    label: "Ticketing",
    values: "now or later; paid by the agency or from a supplier balance; ticket numbers may be absent",
    whenMissing: "required",
    row: "ticketing",
    missing: "required",
  },
  {
    label: "Cancel, void, refund, change",
    values: "by API, by request, none",
    whenMissing: 'today\'s "request only" path',
    row: "servicing",
    missing: "request_only",
  },
];

/** The rows beyond the plan's capability table: each with the plan's line that names it (OBE-121). */
const ROWS_BEYOND_THE_TABLE: ReadonlyArray<{
  planKey: string;
  planLine: string;
  row: CapabilityRow;
  missing: (typeof WHEN_CAPABILITY_MISSING)[CapabilityRow];
}> = [
  {
    planKey: "E2-14",
    planLine: "Upsell as a capability (`upsell.service.ts`), skipped when missing",
    row: "upsell",
    missing: "skip_step",
  },
  {
    planKey: "E3-08",
    planLine: "Card-fee quote as a capability (`card-fees.ts:373` and its reader)",
    row: "cardFeeQuote",
    missing: "skip_step",
  },
  {
    planKey: "E3-06",
    planLine:
      "The other completion entries dispatch by source: the idempotency replay hook and the airline-card completion (refused for a source without that payment method)",
    row: "paymentMethods",
    missing: "refuse_method",
  },
  {
    planKey: "E3-14",
    planLine:
      "Contact change and console booking actions through the engine (`booking-changes.service.ts:663`; `console-booking-actions.service.ts`, 5 call lines); the console action list reads the capabilities",
    row: "updateOrder",
    missing: "refuse_change",
  },
];

/** The rows of the first table under `heading` in the plan, as trimmed cells (header and separator left out). */
function planTable(heading: string): string[][] {
  const lines = readFileSync(PLAN, "utf8").split("\n");
  const start = lines.indexOf(heading);
  expect(start, `${heading} in ${PLAN}`).toBeGreaterThanOrEqual(0);
  const first = lines.findIndex((line, index) => index > start && line.startsWith("|"));
  const rows: string[][] = [];
  for (let index = first + 2; index < lines.length && lines[index]?.startsWith("|"); index += 1) {
    rows.push(
      (lines[index] as string)
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
  }
  return rows;
}

/** A declaration with a value in every row: it compiles only while the type has exactly these members. */
const DECLARATION = {
  searchLimits: { maxJourneys: 2, maxTravellers: 9, currencies: ["EUR", "USD"] },
  extras: { bags: true, seats: false, afterBooking: false },
  findOrder: "none",
  ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: true },
  servicing: { cancel: "api", void: "request", refund: "request", change: "none" },
  upsell: false,
  cardFeeQuote: false,
  paymentMethods: { collected: true, airlineCard: false },
  updateOrder: false,
} as const satisfies SupplierCapabilities;

describe("the capability declaration (plan §4.2)", () => {
  it("the plan's capability table is the one this test copies", () => {
    expect(planTable("### 4.2 The supplier interface and the adapters")).toEqual(
      PLAN_CAPABILITIES.map(({ label, values, whenMissing }) => [label, values, whenMissing]),
    );
  });

  it("has one row per line of the table, in its order, then the rows beyond it, each with the flow's answer when missing", () => {
    const rows = [...PLAN_CAPABILITIES, ...ROWS_BEYOND_THE_TABLE];
    expect(CAPABILITY_ROWS).toEqual(rows.map(({ row }) => row));
    expect(CAPABILITY_ROWS.slice(0, PLAN_CAPABILITIES.length)).toEqual(
      PLAN_CAPABILITIES.map(({ row }) => row),
    );
    expect(Object.keys(DECLARATION)).toEqual([...CAPABILITY_ROWS]);
    expect(WHEN_CAPABILITY_MISSING).toEqual(
      Object.fromEntries(rows.map(({ row, missing }) => [row, missing])),
    );
    expectTypeOf<keyof SupplierCapabilities>().toEqualTypeOf<CapabilityRow>();
  });

  it("upsell (OBE-121): the plan's line of E2-14, skipped when missing, true or false", () => {
    const lines = readFileSync(PLAN, "utf8").split("\n");
    for (const { planKey, planLine } of ROWS_BEYOND_THE_TABLE) {
      const line = lines.find((candidate) => candidate.startsWith(`| ${planKey} |`));
      expect(line?.split("|")[2]?.trim(), planKey).toBe(planLine);
    }
    // The step is skipped, as the extras' step is for a booking without extras: the same answer of the flow.
    expect(WHEN_CAPABILITY_MISSING.upsell).toBe(WHEN_CAPABILITY_MISSING.extras);
    expectTypeOf<SupplierCapabilities["upsell"]>().toEqualTypeOf<boolean>();
  });

  it("card-fee quote (OBE-131): the plan's line of E3-08, skipped when missing, true or false", () => {
    const lines = readFileSync(PLAN, "utf8").split("\n");
    const line = lines.find((candidate) => candidate.startsWith("| E3-08 |"));
    expect(line?.split("|")[2]?.trim()).toBe(
      "Card-fee quote as a capability (`card-fees.ts:373` and its reader)",
    );
    // The step is skipped, as the extras' step and the upsell are: the same answer of the flow.
    expect(WHEN_CAPABILITY_MISSING.cardFeeQuote).toBe(WHEN_CAPABILITY_MISSING.extras);
    expect(CAPABILITY_ROWS.indexOf("cardFeeQuote")).toBe(CAPABILITY_ROWS.indexOf("upsell") + 1);
    expectTypeOf<SupplierCapabilities["cardFeeQuote"]>().toEqualTypeOf<boolean>();
  });

  it("payment methods (OBE-129): the plan's line of E3-06, the method refused when missing, collected and airline card", () => {
    const lines = readFileSync(PLAN, "utf8").split("\n");
    const line = lines.find((candidate) => candidate.startsWith("| E3-06 |"));
    expect(line?.split("|")[2]?.trim()).toContain(
      "the airline-card completion (refused for a source without that payment method)",
    );
    expect(WHEN_CAPABILITY_MISSING.paymentMethods).toBe("refuse_method");
    expect(CAPABILITY_ROWS.indexOf("paymentMethods")).toBe(CAPABILITY_ROWS.indexOf("cardFeeQuote") + 1);
    expect(PAYMENT_METHODS).toEqual(["collected", "airlineCard"]);
    expect(Object.keys(DECLARATION.paymentMethods)).toEqual([...PAYMENT_METHODS]);
    expectTypeOf<SupplierCapabilities["paymentMethods"]>().toEqualTypeOf<{
      readonly collected: boolean;
      readonly airlineCard: boolean;
    }>();
  });

  it("[OBE-137 AC2] update order (OBE-137): the plan's line of E3-14, the change refused when missing, true or false", () => {
    const lines = readFileSync(PLAN, "utf8").split("\n");
    const line = lines.find((candidate) => candidate.startsWith("| E3-14 |"));
    expect(line?.split("|")[2]?.trim()).toContain("the console action list reads the capabilities");
    expect(WHEN_CAPABILITY_MISSING.updateOrder).toBe("refuse_change");
    expect(CAPABILITY_ROWS.indexOf("updateOrder")).toBe(CAPABILITY_ROWS.indexOf("paymentMethods") + 1);
    expectTypeOf<SupplierCapabilities["updateOrder"]>().toEqualTypeOf<boolean>();
  });

  it("search limits: journeys, travellers, currencies", () => {
    expect(Object.keys(DECLARATION.searchLimits)).toEqual(["maxJourneys", "maxTravellers", "currencies"]);
    expectTypeOf<SupplierCapabilities["searchLimits"]>().toEqualTypeOf<{
      readonly maxJourneys: number;
      readonly maxTravellers: number;
      readonly currencies: "any" | readonly string[];
    }>();
  });

  it("extras: bags, seats, after booking", () => {
    expect(EXTRAS).toEqual(["bags", "seats", "afterBooking"]);
    expectTypeOf<SupplierCapabilities["extras"]>().toEqualTypeOf<{
      readonly bags: boolean;
      readonly seats: boolean;
      readonly afterBooking: boolean;
    }>();
  });

  it("find order: by queue and remark, by our reference, none", () => {
    expect(FIND_ORDER_MODES).toEqual(["queue_and_remark", "our_reference", "none"]);
    expectTypeOf<SupplierCapabilities["findOrder"]>().toEqualTypeOf<
      "queue_and_remark" | "our_reference" | "none"
    >();
  });

  it("ticketing: now or later; paid by the agency or from a supplier balance; ticket numbers may be absent", () => {
    expect(TICKET_ISSUANCE).toEqual(["now", "later"]);
    expect(TICKET_PAYMENT).toEqual(["agency", "supplier_balance"]);
    expect(Object.keys(DECLARATION.ticketing)).toEqual(["issuance", "payment", "ticketNumbersMayBeAbsent"]);
    expectTypeOf<SupplierCapabilities["ticketing"]>().toEqualTypeOf<{
      readonly issuance: "now" | "later";
      readonly payment: "agency" | "supplier_balance";
      readonly ticketNumbersMayBeAbsent: boolean;
    }>();
  });

  it("cancel, void, refund, change: by API, by request, none", () => {
    expect(SERVICE_OPERATIONS).toEqual(["cancel", "void", "refund", "change"]);
    expect(SERVICE_MODES).toEqual(["api", "request", "none"]);
    expectTypeOf<SupplierCapabilities["servicing"]>().toEqualTypeOf<{
      readonly cancel: "api" | "request" | "none";
      readonly void: "api" | "request" | "none";
      readonly refund: "api" | "request" | "none";
      readonly change: "api" | "request" | "none";
    }>();
  });

  it("freezes every list", () => {
    for (const list of [
      CAPABILITY_ROWS,
      WHEN_CAPABILITY_MISSING,
      EXTRAS,
      FIND_ORDER_MODES,
      TICKET_ISSUANCE,
      TICKET_PAYMENT,
      SERVICE_OPERATIONS,
      SERVICE_MODES,
      PAYMENT_METHODS,
    ]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
  });
});
