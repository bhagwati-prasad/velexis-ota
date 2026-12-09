// The engine's action table equals the plan (OBE-114): the column "Hooks" of the action table of §4.1, the hooks of the
// hook table of §4.3 and its last bullet (which actions a failing hook fails closed). The first tests read the plan
// itself, so a change on either side fails here until both agree. Update order (OBE-137) is no row of the plan's table:
// an optional member beyond it, whose row observes as the servicing rows do; its own test says so.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../config";
import { ACTION_OUTCOMES, SUPPLY_ACTIONS, type SupplyAction } from "../interface";
import {
  ACTION_POLICIES,
  BOOKING_ACTIONS,
  HOOK_POWERS,
  HOOKS,
  isOutcomeOf,
  type Hook,
  type HookPower,
} from "./actions";

const PLAN = join(APP_DIR, "..", "..", "docs", "mvp", "plans", "multi-supplier-plan.md");
const plan = (): string => readFileSync(PLAN, "utf8");

/** The plan's column "Hooks", per action, and the powers it means in the table. */
const PLAN_HOOKS: ReadonlyArray<{
  action: SupplyAction;
  cell: string;
  powers: Readonly<Record<Hook, HookPower>>;
}> = [
  {
    action: "search",
    cell: "pre, post, post-merge",
    powers: { "pre-action": "change", "post-action": "change", "post-merge": "change" },
  },
  {
    action: "price",
    cell: "pre, post",
    powers: { "pre-action": "change", "post-action": "change", "post-merge": "none" },
  },
  {
    action: "createOrder",
    cell: "pre may refuse",
    powers: { "pre-action": "refuse", "post-action": "none", "post-merge": "none" },
  },
  {
    action: "findOrder",
    cell: "none",
    powers: { "pre-action": "none", "post-action": "none", "post-merge": "none" },
  },
  ...(["checkPayable", "requestTicketing", "readOrder", "cancelOrRelease", "serviceRequest"] as const).map(
    (action) => ({
      action,
      cell: "observe only",
      powers: { "pre-action": "observe", "post-action": "observe", "post-merge": "none" } as const,
    }),
  ),
];

/** The rows of the first table under `heading` in the plan, as trimmed cells (header and separator left out). */
function planTable(heading: string): string[][] {
  const lines = plan().split("\n");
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

describe("the action table (plan §4.1 and §4.3)", () => {
  it("the plan's column Hooks is the one this test copies", () => {
    const cells = planTable("### 4.1 The ingestion engine").map((row) => row[2]);
    expect(cells).toEqual(PLAN_HOOKS.map(({ cell }) => cell));
  });

  it("the plan's hook table has the three hooks of the table, in its order", () => {
    const hooks = planTable("### 4.3 Hooks and rules").map((row) => row[0]);
    expect(hooks).toEqual([...HOOKS]);
  });

  it.each(PLAN_HOOKS)("$action: the hook powers of the column ($cell)", ({ action, powers }) => {
    expect(ACTION_POLICIES[action].hooks).toEqual(powers);
  });

  it("fails closed exactly where the last bullet of §4.3 says, and lets the six others (and Update order) go on", () => {
    const bullet = plan()
      .split("\n")
      .find((line) => line.includes("`hook-failure-fails-closed`"));
    expect(bullet).toContain(
      "A failing hook fails closed only where a hook may refuse: Search, Price and Create order",
    );
    expect(bullet).toContain(
      "On Find order, Read order, Check payable, Request ticketing, Cancel or release and Service request no rule applies",
    );
    const closed = SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].onHookFailure === "fail_closed");
    expect(closed).toEqual(["search", "price", "createOrder"]);
    expect(SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].onHookFailure === "go_on")).toEqual([
      "findOrder",
      "checkPayable",
      "requestTicketing",
      "readOrder",
      "cancelOrRelease",
      "serviceRequest",
      // Beyond the plan's table (OBE-137): an optional member, observed.
      "updateOrder",
    ]);
  });

  it("gives Update order, beyond the plan's table, the observing row of the servicing actions (OBE-137)", () => {
    expect(planTable("### 4.1 The ingestion engine").some((row) => /update order/i.test(row[0] ?? ""))).toBe(
      false,
    );
    expect(ACTION_POLICIES.updateOrder.hooks).toEqual(ACTION_POLICIES.readOrder.hooks);
    expect(ACTION_POLICIES.updateOrder.hooks).toEqual({
      "pre-action": "observe",
      "post-action": "observe",
      "post-merge": "none",
    });
    expect(ACTION_POLICIES.updateOrder.onHookFailure).toBe("go_on");
    expect(BOOKING_ACTIONS).toContain("updateOrder");
  });

  it("a hook may refuse an action exactly where a failing hook fails it closed", () => {
    for (const action of SUPPLY_ACTIONS) {
      const { hooks, onHookFailure } = ACTION_POLICIES[action];
      const mayRefuse = hooks["pre-action"] === "refuse" || hooks["pre-action"] === "change";
      expect(mayRefuse, action).toBe(onHookFailure === "fail_closed");
    }
  });

  it("has one row per action, with the action's outcome set", () => {
    expect(Object.keys(ACTION_POLICIES)).toEqual([...SUPPLY_ACTIONS]);
    for (const action of SUPPLY_ACTIONS) {
      expect(ACTION_POLICIES[action].outcomes, action).toBe(ACTION_OUTCOMES[action]);
    }
  });

  it("routes Search to every source and every other action to its row's", () => {
    for (const action of SUPPLY_ACTIONS) {
      expect(ACTION_POLICIES[action].routing, action).toBe(
        action === "search" ? "every_source" : "row_source",
      );
    }
  });

  it("gives post-merge to Search only: a booking action has none (OADR-0019 item 16)", () => {
    for (const action of SUPPLY_ACTIONS) {
      expect(ACTION_POLICIES[action].hooks["post-merge"] !== "none", action).toBe(action === "search");
    }
  });

  it("makes every action but Search and Price a money or servicing action, whose hooks change nothing", () => {
    expect(SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].money)).toEqual([...BOOKING_ACTIONS]);
    for (const action of BOOKING_ACTIONS) {
      expect(Object.values(ACTION_POLICIES[action].hooks), action).not.toContain("change");
    }
  });

  it("closes an action only where a failing hook fails it closed, with outcomes of its own set", () => {
    for (const action of SUPPLY_ACTIONS) {
      const { closedAs, onHookFailure } = ACTION_POLICIES[action];
      expect(closedAs === null, action).toBe(onHookFailure === "go_on");
      if (closedAs !== null) {
        expect(isOutcomeOf(action, closedAs.refused), action).toBe(true);
        expect(isOutcomeOf(action, closedAs.failed), action).toBe(true);
      }
    }
    expect(ACTION_POLICIES.search.closedAs).toEqual({ refused: "failed", failed: "failed" });
    expect(ACTION_POLICIES.price.closedAs).toEqual({ refused: "refused", failed: "unavailable" });
    expect(ACTION_POLICIES.createOrder.closedAs).toEqual({ refused: "not_sent", failed: "not_sent" });
  });

  it("uses only the four powers, and freezes the table", () => {
    expect(HOOK_POWERS).toEqual(["none", "observe", "refuse", "change"]);
    expect(Object.isFrozen(ACTION_POLICIES)).toBe(true);
    for (const action of SUPPLY_ACTIONS) {
      const policy = ACTION_POLICIES[action];
      expect(Object.isFrozen(policy) && Object.isFrozen(policy.hooks), action).toBe(true);
      for (const power of Object.values(policy.hooks)) {
        expect(HOOK_POWERS).toContain(power);
      }
    }
  });
});
