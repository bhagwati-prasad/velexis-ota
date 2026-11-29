// The answers of the suppliers routes (PBE-081 step 2): a source's stop with who set it, when and why, the staff
// member only for a staff stop, the environments in order, and only the supplier's own Velexis sources. And the global
// switch (step 3) over fakes: one audit row with the reason in the transaction, the `supplier` event only after the
// commit (never when the transaction fails), nothing for the current state, `404` for an unknown supplier. The database
// rules are proven through the HTTP pipeline in test/integration/supplier-connections/supplier-switches.int.test.ts.
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import type { PlatformTransaction } from "../audit/audit.repository";
import type { AuditEntry, AuditService } from "../audit/audit.service";
import type { Clock } from "../common/clock";
import type { PlatformDb } from "../common/database";
import { afterCommit, type InvalidationPublisher } from "../common/redis/invalidation.publisher";
import type {
  RegistryEnvironment,
  SupplierEnvironmentRecord,
  SupplierRegistryRepository,
  SupplySourceRecord,
} from "./supplier-registry.repository";
import { SupplierSwitchesService, toAdminSupplier, toAdminSupplierSource } from "./supplier-switches.service";
import type { SupplySourceStops } from "./supply-source-stops";

const AT = new Date("2027-04-02T10:05:00.000Z");
const ADMIN_ID = "acc_01JATESTRW0000000000000002";

function source(overrides: Partial<SupplySourceRecord> = {}): SupplySourceRecord {
  return {
    id: "ssr_01JATESTRW0000000000000001",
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

function state(supplierId: string, environment: string, salesEnabled: boolean): SupplierEnvironmentRecord {
  return { supplier_id: supplierId, environment, sales_enabled: salesEnabled, version: 1, updated_at: AT };
}

describe("toAdminSupplierSource", () => {
  it("[PBE-081 AC3] shows a staff stop with the admin who set it, when and why", () => {
    expect(
      toAdminSupplierSource(
        source({
          sales_stop: "staff",
          sales_stop_at: AT,
          sales_stop_reason: "Hold sales.",
          sales_stop_by_account_id: ADMIN_ID,
          sales_stop_by_full_name: "Ines Duarte",
        }),
      ),
    ).toEqual({
      id: "ssr_01JATESTRW0000000000000001",
      environment: "test",
      accountId: "sac_01JATESTRW0000000000000004",
      supplyId: "sup_3HQ8V1C6ZT9M2K5R",
      stop: {
        setBy: "staff",
        setByAccount: { accountId: ADMIN_ID, fullName: "Ines Duarte" },
        setAt: "2027-04-02T10:05:00.000Z",
        reason: "Hold sales.",
      },
    });
  });

  it("[PBE-081 AC3] shows a stop of the wallet watch, or of a staff member whose account is gone, without an account", () => {
    expect(
      toAdminSupplierSource(
        source({ sales_stop: "wallet_watch", sales_stop_at: AT, sales_stop_reason: "Floor." }),
      ).stop,
    ).toEqual({
      setBy: "wallet_watch",
      setByAccount: null,
      setAt: "2027-04-02T10:05:00.000Z",
      reason: "Floor.",
    });
    expect(
      toAdminSupplierSource(source({ sales_stop: "staff", sales_stop_at: AT, sales_stop_reason: "Held." }))
        .stop?.setByAccount,
    ).toBeNull();
  });

  it("answers no stop for a source that sells", () => {
    expect(toAdminSupplierSource(source()).stop).toBeNull();
  });
});

describe("toAdminSupplier", () => {
  it("lists test then live, and only the supplier's own sources", () => {
    const supplier = toAdminSupplier(
      { id: "pkfare", name: "PKFare" },
      [state("amadeus", "test", true), state("pkfare", "live", false), state("pkfare", "test", true)],
      [source(), source({ id: "ssr_01JATESTRW0000000000000009", supplier_id: "amadeus" })],
    );

    expect(supplier.environments).toEqual([
      { environment: "test", salesEnabled: true, updatedAt: "2027-04-02T10:05:00.000Z" },
      { environment: "live", salesEnabled: false, updatedAt: "2027-04-02T10:05:00.000Z" },
    ]);
    expect(supplier.sources.map((each) => each.id)).toEqual(["ssr_01JATESTRW0000000000000001"]);
    expect(Object.keys(supplier).sort()).toEqual(["environments", "id", "name", "sources"]);
  });
});

/**
 * SupplierSwitchesService over fakes that record, in order, what `setState` does: the write, the audit row, the commit
 * of the transaction that `runInTransaction` opened, and each event the publisher sends (after that commit only, as
 * the real publisher does through `afterCommit`). `failAfterWrite` makes the read of the answer throw inside the
 * transaction, so it rolls back.
 */
function switches(options: {
  readonly salesEnabled?: boolean;
  readonly known?: boolean;
  readonly failAfterWrite?: boolean;
}) {
  const steps: string[] = [];
  const audits: AuditEntry[] = [];
  const published: unknown[] = [];
  let current = state("pkfare", "test", options.salesEnabled ?? true);
  const registry = {
    findSupplier: (_trx: PlatformTransaction, id: string) =>
      Promise.resolve(options.known === false || id !== "pkfare" ? undefined : { id, name: "PKFare" }),
    lockEnvironment: (_trx: PlatformTransaction, id: string, environment: RegistryEnvironment) =>
      Promise.resolve(id === "pkfare" && environment === "test" ? current : undefined),
    setEnvironmentSales: (
      _trx: PlatformTransaction,
      _id: string,
      environment: RegistryEnvironment,
      salesEnabled: boolean,
    ) => {
      steps.push(`write ${environment} ${String(salesEnabled)}`);
      current = { ...current, sales_enabled: salesEnabled, version: current.version + 1 };
      return Promise.resolve();
    },
    listEnvironments: () => Promise.resolve([current, state("pkfare", "live", true)]),
    listVelexisSources: () =>
      options.failAfterWrite === true
        ? Promise.reject(new Error("read failed"))
        : Promise.resolve([source()]),
  } as unknown as SupplierRegistryRepository;
  const audit = {
    record: (_trx: PlatformTransaction, entry: AuditEntry) => {
      steps.push("audit");
      audits.push(entry);
      return Promise.resolve();
    },
  } as unknown as AuditService;
  const invalidations = {
    publishAfterCommit: (trx: PlatformTransaction, event: unknown) =>
      afterCommit(trx, () => {
        steps.push("publish");
        published.push(event);
      }),
  } as unknown as InvalidationPublisher;
  const trx = {} as PlatformTransaction;
  const db = {
    transaction: () => ({
      execute: async (work: (trx: PlatformTransaction) => Promise<unknown>) => {
        const result = await work(trx);
        steps.push("commit");
        return result;
      },
    }),
  } as unknown as PlatformDb;
  const clock = { now: () => AT } as Clock;
  const service = new SupplierSwitchesService(
    registry,
    {} as SupplySourceStops,
    audit,
    invalidations,
    clock,
    db,
  );
  return { service, steps, audits, published };
}

describe("SupplierSwitchesService.setState", () => {
  const REASON = "PKFare sandbox verified; open it for the pilot OTA.";

  it("[PBE-081 AC2] writes the switch and one audit row with the reason in the transaction, and publishes the supplier event only after the commit", async () => {
    const h = switches({});

    const answer = await h.service.setState(ADMIN_ID, "pkfare", "test", {
      salesEnabled: false,
      reason: REASON,
    });

    expect(h.steps).toEqual(["write test false", "audit", "commit", "publish"]);
    expect(h.audits).toEqual([
      {
        actorType: "platform_admin",
        actorAccountId: ADMIN_ID,
        action: "supplier.state_changed",
        targetType: "supplier",
        targetId: "pkfare",
        before: { salesEnabled: true },
        after: { salesEnabled: false },
        details: { environment: "test", reason: REASON },
      },
    ]);
    expect(h.published).toEqual([{ v: 1, type: "supplier", supplierId: "pkfare", environment: "test" }]);
    expect(answer.environments.map((each) => [each.environment, each.salesEnabled])).toEqual([
      ["test", false],
      ["live", true],
    ]);
  });

  it("[PBE-081 AC2] publishes nothing when the transaction fails after the write", async () => {
    const h = switches({ failAfterWrite: true });

    await expect(
      h.service.setState(ADMIN_ID, "pkfare", "test", { salesEnabled: false, reason: REASON }),
    ).rejects.toThrow("read failed");

    expect([h.steps, h.published]).toEqual([["write test false", "audit"], []]);
  });

  it("writes, audits and publishes nothing for the state the supplier already has", async () => {
    const h = switches({ salesEnabled: true });

    await h.service.setState(ADMIN_ID, "pkfare", "test", { salesEnabled: true, reason: REASON });

    expect([h.steps, h.audits, h.published]).toEqual([["commit"], [], []]);
  });

  it("answers 404 for a supplier the platform does not know, or one without a row in the environment, writing nothing", async () => {
    for (const [known, environment] of [
      [false, "test"],
      [true, "live"],
    ] as const) {
      const h = switches({ known });

      const refusal = await h.service
        .setState(ADMIN_ID, "pkfare", environment, { salesEnabled: false, reason: REASON })
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(AppError);
      expect([refusal, h.steps, h.audits, h.published]).toEqual([
        expect.objectContaining({ code: "NOT_FOUND" }),
        [],
        [],
        [],
      ]);
    }
  });
});
