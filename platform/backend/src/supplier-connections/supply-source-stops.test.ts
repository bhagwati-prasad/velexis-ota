// The rules of the one stop function of a Velexis supply source (PBE-081 step 4; PADR-0020 items 9 and 10): which stop
// takes the place of which, who lifts which, and what SupplySourceStops writes for a change (the stop columns, one
// audit row, the `supply_source` invalidation after the commit) and for a request that changes nothing (nothing).
// The repository, the audit service and the publisher are fakes; the database rules are proven through the HTTP
// pipeline in test/integration/supplier-connections/supplier-switches.int.test.ts.
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import type { PlatformTransaction } from "../audit/audit.repository";
import type { AuditEntry, AuditService } from "../audit/audit.service";
import type { Clock } from "../common/clock";
import type { PlatformDb } from "../common/database";
import type { InvalidationPublisher } from "../common/redis/invalidation.publisher";
import type {
  SupplierRegistryRepository,
  SupplySourceRecord,
  SupplyStopKind,
  SupplyStopWrite,
} from "./supplier-registry.repository";
import {
  mayLift,
  stopKindOfActor,
  supplyStopDecision,
  SupplySourceStops,
  type SupplyStopActor,
} from "./supply-source-stops";

const KINDS: readonly SupplyStopKind[] = ["staff", "wallet_watch", "balance_refusal"];
const SOURCE_ID = "ssr_01JATESTRW0000000000000001";
const ADMIN_ID = "acc_01JATESTRW0000000000000002";
const NOW = new Date("2027-04-02T10:05:00.000Z");
const STAFF: SupplyStopActor = { type: "platform_admin", accountId: ADMIN_ID };
const WATCH: SupplyStopActor = { type: "system", kind: "wallet_watch", label: "supplier.wallet_watch" };
const REFUSAL: SupplyStopActor = {
  type: "system",
  kind: "balance_refusal",
  label: "supply.balance_refused",
  requestId: "req_01JATESTRW0000000000000003",
};

describe("supplyStopDecision", () => {
  it("[PBE-081 AC3] sets a stop of the caller's kind on a source without one", () => {
    for (const kind of KINDS) {
      expect([kind, supplyStopDecision(null, true, kind)]).toEqual([kind, { action: "set", kind }]);
    }
  });

  it("[PBE-081 AC3] puts a staff stop or a balance refusal's stop in the place of the wallet watch's, never the other way", () => {
    expect(supplyStopDecision("wallet_watch", true, "staff")).toEqual({ action: "set", kind: "staff" });
    expect(supplyStopDecision("wallet_watch", true, "balance_refusal")).toEqual({
      action: "set",
      kind: "balance_refusal",
    });
    // A weaker or an equal stop keeps the one there: the watch never weakens a staff stop or a refusal's.
    for (const [current, kind] of [
      ["staff", "wallet_watch"],
      ["balance_refusal", "wallet_watch"],
      ["staff", "balance_refusal"],
      ["balance_refusal", "staff"],
      ["staff", "staff"],
      ["wallet_watch", "wallet_watch"],
      ["balance_refusal", "balance_refusal"],
    ] as const) {
      expect([current, kind, supplyStopDecision(current, true, kind)]).toEqual([
        current,
        kind,
        { action: "unchanged" },
      ]);
    }
  });

  it("[PBE-081 AC3] lets staff lift any stop, the wallet watch only its own, and a balance refusal none", () => {
    for (const current of KINDS) {
      expect([current, supplyStopDecision(current, false, "staff")]).toEqual([current, { action: "lift" }]);
      expect([current, mayLift("staff", current)]).toEqual([current, true]);
      expect([current, mayLift("balance_refusal", current)]).toEqual([current, false]);
      expect([current, supplyStopDecision(current, false, "balance_refusal")]).toEqual([
        current,
        { action: "unchanged" },
      ]);
    }
    expect(supplyStopDecision("wallet_watch", false, "wallet_watch")).toEqual({ action: "lift" });
    expect(supplyStopDecision("staff", false, "wallet_watch")).toEqual({ action: "unchanged" });
    expect(supplyStopDecision("balance_refusal", false, "wallet_watch")).toEqual({ action: "unchanged" });
  });

  it("changes nothing when a source without a stop is lifted", () => {
    for (const kind of KINDS) {
      expect([kind, supplyStopDecision(null, false, kind)]).toEqual([kind, { action: "unchanged" }]);
    }
  });

  it("names the stop of each actor: staff for an admin, the system's own kind otherwise", () => {
    expect([STAFF, WATCH, REFUSAL].map(stopKindOfActor)).toEqual([
      "staff",
      "wallet_watch",
      "balance_refusal",
    ]);
  });
});

/** A source row as the repository answers it. */
function sourceRow(overrides: Partial<SupplySourceRecord> = {}): SupplySourceRecord {
  return {
    id: SOURCE_ID,
    supplier_id: "pkfare",
    environment: "test",
    credential_source: "velexis",
    tenant_id: null,
    sales_stop: null,
    sales_stop_at: null,
    sales_stop_reason: null,
    sales_stop_by_account_id: null,
    sales_stop_by_full_name: null,
    supply_id: "sup_3HQ8V1C6ZT9M2K5R",
    account_id: "sac_01JATESTRW0000000000000004",
    version: 1,
    ...overrides,
  };
}

/** SupplySourceStops over fakes that record what it writes. */
function harness(row: SupplySourceRecord | undefined) {
  let stored = row;
  const writes: Array<SupplyStopWrite | null> = [];
  const audits: AuditEntry[] = [];
  const published: unknown[] = [];
  const trx = {} as PlatformTransaction;
  const registry = {
    lockSource: (_trx: PlatformTransaction, id: string) =>
      Promise.resolve(stored?.id === id ? stored : undefined),
    findSource: (_trx: PlatformTransaction, id: string) =>
      Promise.resolve(stored?.id === id ? stored : undefined),
    setStop: (_trx: PlatformTransaction, _id: string, stop: SupplyStopWrite | null) => {
      writes.push(stop);
      if (stored !== undefined) {
        stored = {
          ...stored,
          sales_stop: stop?.kind ?? null,
          sales_stop_at: stop?.at ?? null,
          sales_stop_reason: stop?.reason ?? null,
          sales_stop_by_account_id: stop?.byAccountId ?? null,
          version: stored.version + 1,
        };
      }
      return Promise.resolve();
    },
  } as unknown as SupplierRegistryRepository;
  const audit = {
    record: (_trx: PlatformTransaction, entry: AuditEntry) => {
      audits.push(entry);
      return Promise.resolve();
    },
  } as unknown as AuditService;
  const invalidations = {
    publishAfterCommit: (_trx: PlatformTransaction, event: unknown) => published.push(event),
  } as unknown as InvalidationPublisher;
  const clock = { now: () => NOW } as Clock;
  const stops = new SupplySourceStops(registry, audit, invalidations, clock, {} as PlatformDb);
  return { stops, trx, writes, audits, published };
}

describe("SupplySourceStops.changeInTransaction", () => {
  it("[PBE-081 AC2] writes a staff stop with the admin, one audit row with the reason, and the supply_source event", async () => {
    const h = harness(sourceRow());

    const outcome = await h.stops.changeInTransaction(
      h.trx,
      SOURCE_ID,
      { stopped: true, reason: "Hold sales: fare-filing fault." },
      STAFF,
    );

    expect(h.writes).toEqual([
      { kind: "staff", at: NOW, reason: "Hold sales: fare-filing fault.", byAccountId: ADMIN_ID },
    ]);
    expect(h.audits).toEqual([
      {
        actorType: "platform_admin",
        actorAccountId: ADMIN_ID,
        action: "supply_source.stop_changed",
        targetType: "supply_source",
        targetId: SOURCE_ID,
        before: { stop: null },
        after: { stop: "staff" },
        details: { supplierId: "pkfare", environment: "test", reason: "Hold sales: fare-filing fault." },
      },
    ]);
    expect(h.published).toEqual([{ v: 1, type: "supply_source", id: SOURCE_ID }]);
    expect([outcome.changed, outcome.source.sales_stop]).toEqual([true, "staff"]);
  });

  it("[PBE-081 AC3] records a system stop with the system's label and request id and no account", async () => {
    const h = harness(
      sourceRow({ sales_stop: "wallet_watch", sales_stop_at: NOW, sales_stop_reason: "Floor." }),
    );

    await h.stops.changeInTransaction(
      h.trx,
      SOURCE_ID,
      { stopped: true, reason: "Balance refused." },
      REFUSAL,
    );

    expect(h.writes).toEqual([
      { kind: "balance_refusal", at: NOW, reason: "Balance refused.", byAccountId: null },
    ]);
    expect(h.audits).toEqual([
      expect.objectContaining({
        actorType: "system",
        actorLabel: "supply.balance_refused",
        requestId: "req_01JATESTRW0000000000000003",
        before: { stop: "wallet_watch" },
        after: { stop: "balance_refusal" },
      }),
    ]);
    expect(h.audits[0]).not.toHaveProperty("actorAccountId");
  });

  it("[PBE-081 AC3] lifts a stop with an audit row and the event; the lift writes no stop", async () => {
    const h = harness(
      sourceRow({ sales_stop: "wallet_watch", sales_stop_at: NOW, sales_stop_reason: "Floor." }),
    );

    const outcome = await h.stops.changeInTransaction(
      h.trx,
      SOURCE_ID,
      { stopped: false, reason: "Topped up." },
      STAFF,
    );

    expect(h.writes).toEqual([null]);
    expect(h.audits.map((entry) => [entry.before, entry.after])).toEqual([
      [{ stop: "wallet_watch" }, { stop: null }],
    ]);
    expect(h.published).toEqual([{ v: 1, type: "supply_source", id: SOURCE_ID }]);
    expect([outcome.changed, outcome.source.sales_stop]).toEqual([true, null]);
  });

  it("writes, audits and publishes nothing for a request that changes nothing", async () => {
    for (const [row, change, actor] of [
      [sourceRow(), { stopped: false, reason: "Nothing to lift." }, STAFF],
      [
        sourceRow({ sales_stop: "staff", sales_stop_at: NOW, sales_stop_reason: "Held." }),
        { stopped: true, reason: "Again." },
        STAFF,
      ],
      [
        sourceRow({ sales_stop: "staff", sales_stop_at: NOW, sales_stop_reason: "Held." }),
        { stopped: false, reason: "Above the floor." },
        WATCH,
      ],
    ] as const) {
      const h = harness(row);

      const outcome = await h.stops.changeInTransaction(h.trx, SOURCE_ID, change, actor);

      expect([outcome.changed, h.writes, h.audits, h.published]).toEqual([false, [], [], []]);
    }
  });

  it("answers 404 for an unknown source and 409 own_source for an OTA's own, writing nothing", async () => {
    const unknown = harness(undefined);
    await expect(
      unknown.stops.changeInTransaction(unknown.trx, SOURCE_ID, { stopped: true, reason: "Stop it." }, STAFF),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const own = harness(
      sourceRow({ credential_source: "tenant", tenant_id: "ten_01JATESTRW0000000000000005" }),
    );
    const refusal = await own.stops
      .changeInTransaction(own.trx, SOURCE_ID, { stopped: true, reason: "Stop it." }, STAFF)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({ code: "CONFLICT", details: { reason: "own_source" } });
    expect([unknown.writes, own.writes, own.audits, own.published]).toEqual([[], [], [], []]);
  });
});
