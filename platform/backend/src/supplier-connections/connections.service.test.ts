// ConnectionsService without a database or Redis (PBE-040; platform/docs/api-inventory-resources.md §3
// `updateAmadeusConnection`, flows/amadeus-connection.md §E, scope PF-53): the rules of the settings update (every
// office id of the body within the connection's offices, the changed fields), the order of its refusals, and what a
// valid change writes, audits and publishes. The repository, the audit and the publisher are stand-ins that record
// their calls; the integration test (test/integration/connections/amadeus-settings.int.test.ts) runs the same through
// the HTTP pipeline on PostgreSQL and Redis.
//
// Since PBE-105 the same for the platform admin's staff settings of a Velexis connection (`updateVelexisSettings`,
// `adminUpdateAmadeusConnection`, api-inventory-admin.md §3): the ticketing defaults and monitored queues of the
// `velexis` row only, `409 CONFLICT` (`own_connection`) for an OTA's own connection, the audit row of the platform
// admin. The stand-in repository holds one stored row and answers a lock with a credential source only for a row of
// that source, as the query does; test/integration/admin/admin-amadeus-settings.int.test.ts runs it through HTTP.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "@velexis/errors";
import { FakeClock } from "@velexis/testing";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { AuditService } from "../audit/audit.service";
import type { TenantMembership } from "../common/auth/tenant-role.guard";
import type { PlatformDb } from "../common/database";
import type { InvalidationPublisher } from "../common/redis/invalidation.publisher";
import { APP_DIR } from "../config";
import {
  ConnectionsService,
  NOT_A_CONNECTION_OFFICE,
  officeProblems,
  settingsChanges,
  type AdminUpdateAmadeusConnectionRequest,
  type UpdateAmadeusConnectionRequest,
} from "./connections.service";
import type {
  SupplierConnectionSettings,
  SupplierConnectionsRepository,
  SupplierConnectionView,
} from "./supplier-connections.repository";

const TENANT_ID = "ten_01JATESTRW0000000000000001";
const ACCOUNT_ID = "acc_01JATESTRW0000000000000001";
const CONNECTION_ID = "sc_01JATESTRW0000000000000001";
const ADMIN_ID = "acc_01JATESTRW0000000000000009";
const OWNER: TenantMembership = {
  membershipId: "stf_01JATESTRW0000000000000001",
  tenantId: TENANT_ID,
  accountId: ACCOUNT_ID,
  role: "owner",
};
/** The connection's two offices, and one that is not the connection's. */
const NICE = "NCE1A0955";
const PARIS = "PAR1A0001";
const FOREIGN = "LON1A0777";

/**
 * A stored `velexis` test connection with two offices, Nice as every default, no ticketing defaults or queues, as the
 * service locks it: without the client secret's ciphertext.
 */
function storedConnection(overrides: Partial<SupplierConnectionView> = {}): SupplierConnectionView {
  const at = new Date("2026-10-01T09:00:00.000Z");
  return {
    id: CONNECTION_ID,
    tenant_id: TENANT_ID,
    provider: "amadeus",
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: "ama_01JATESTRW0000000000000001",
    base_url: null,
    client_id: null,
    encryption_key_id: null,
    office_ids: [NICE, PARIS],
    default_office_id: NICE,
    queuing_office_id: NICE,
    owner_office_id: NICE,
    ticketing_defaults: {},
    monitored_queues: [],
    status: "active",
    last_verified_at: at,
    last_error: null,
    created_by_account_id: null,
    version: 3,
    created_at: at,
    updated_at: at,
    ...overrides,
  };
}

/** The OTA's own (`tenant`) test connection on the same two offices: what `updateSettings` changes since PFE-032. */
function ownConnection(overrides: Partial<SupplierConnectionView> = {}): SupplierConnectionView {
  return storedConnection({
    credential_source: "tenant",
    amadeus_account_id: null,
    base_url: "https://test.travel.api.amadeus.com",
    client_id: "ota-own-client",
    encryption_key_id: "local:v1",
    ...overrides,
  });
}

interface Harness {
  readonly service: ConnectionsService;
  readonly clock: FakeClock;
  /** The settings written, with the connection id. */
  readonly written: Array<{ id: string; settings: SupplierConnectionSettings; now: Date }>;
  readonly audited: unknown[];
  readonly published: unknown[];
  /**
   * The repository reads in order: `tenant` (FOR SHARE), `connection` (FOR UPDATE; `connection:velexis` with the
   * credential source), `find` (the unlocked read of any row).
   */
  readonly reads: string[];
}

function harness(
  options: {
    readonly tenantStatus?: string | undefined;
    readonly connection?: SupplierConnectionView | undefined;
  } = {},
): Harness {
  const clock = new FakeClock("2026-10-29T12:00:00.000Z");
  const written: Harness["written"] = [];
  const audited: unknown[] = [];
  const published: unknown[] = [];
  const reads: string[] = [];
  const tenantStatus = "tenantStatus" in options ? options.tenantStatus : "active";
  const connection = "connection" in options ? options.connection : storedConnection();
  const db = {
    transaction: () => ({ execute: (fn: (trx: object) => Promise<unknown>) => fn({}) }),
  } as unknown as PlatformDb;
  const repository = {
    tenantStatusForShare: () => {
      reads.push("tenant");
      return Promise.resolve(tenantStatus);
    },
    lockViewForTenant: (_trx: unknown, _tenantId: string, _environment: string, source?: string) => {
      reads.push(source === undefined ? "connection" : `connection:${source}`);
      // The query's filter: a lock with a credential source finds only a row of that source.
      return Promise.resolve(
        source === undefined || connection?.credential_source === source ? connection : undefined,
      );
    },
    findViewForTenant: () => {
      reads.push("find");
      return Promise.resolve(connection);
    },
    updateSettings: (_trx: unknown, id: string, settings: SupplierConnectionSettings, now: Date) => {
      written.push({ id, settings, now });
      const stored = connection ?? storedConnection();
      return Promise.resolve({ ...stored, ...settings, version: stored.version + 1, updated_at: now });
    },
  } as unknown as SupplierConnectionsRepository;
  const service = new ConnectionsService(
    repository,
    {
      record: (_trx: unknown, entry: unknown) => Promise.resolve(void audited.push(entry)),
    } as unknown as AuditService,
    {
      publishAfterCommit: (_trx: unknown, event: unknown) => void published.push(event),
    } as unknown as InvalidationPublisher,
    clock,
    db,
  );
  return { service, clock, written, audited, published, reads };
}

/** The refusal of a call, or `undefined` when it resolved. */
async function refusalOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("officeProblems", () => {
  it("[PBE-040 AC1] names each office of the body outside the connection's offices, at its field, without the value", () => {
    const request: UpdateAmadeusConnectionRequest = {
      defaultOfficeId: FOREIGN,
      queuingOfficeId: PARIS,
      ownerOfficeId: FOREIGN,
      ticketingDefaults: {
        automatedProcess: [
          { code: "IMMEDIATE", officeId: NICE },
          { code: "DELAYED", delay: "2D" },
          { code: "ERROR", officeId: FOREIGN },
        ],
      },
      monitoredQueues: [
        { officeId: FOREIGN, queueId: 8, category: 0 },
        { officeId: PARIS, queueId: 1, category: 0 },
      ],
    };

    const problems = officeProblems(request, [NICE, PARIS]);

    expect(problems).toEqual(
      [
        "/defaultOfficeId",
        "/ownerOfficeId",
        "/ticketingDefaults/automatedProcess/2/officeId",
        "/monitoredQueues/0/officeId",
      ].map((path) => ({ path, code: "unknown", message: NOT_A_CONNECTION_OFFICE })),
    );
    expect(JSON.stringify(problems)).not.toContain(FOREIGN);
  });

  it("finds nothing when every office of the body is the connection's, or the body names none", () => {
    expect(
      officeProblems(
        {
          defaultOfficeId: PARIS,
          queuingOfficeId: NICE,
          ownerOfficeId: PARIS,
          ticketingDefaults: { automatedProcess: [{ code: "IMMEDIATE", officeId: PARIS }] },
          monitoredQueues: [{ officeId: NICE, queueId: 8, category: 0 }],
        },
        [NICE, PARIS],
      ),
    ).toEqual([]);
    expect(officeProblems({ ticketingDefaults: { issue: true }, monitoredQueues: [] }, [])).toEqual([]);
  });

  it("refuses every office of a connection that has none yet", () => {
    expect(officeProblems({ defaultOfficeId: NICE }, []).map(({ path }) => path)).toEqual([
      "/defaultOfficeId",
    ]);
  });
});

describe("settingsChanges", () => {
  it("keeps only the sent fields that differ, with the stored and the requested values", () => {
    const current = storedConnection({
      ticketing_defaults: { issue: false },
      monitored_queues: [{ officeId: NICE, queueId: 8, category: 0 }],
    });

    const changes = settingsChanges(current, {
      defaultOfficeId: NICE,
      queuingOfficeId: PARIS,
      ticketingDefaults: { issue: true },
      monitoredQueues: [{ officeId: NICE, queueId: 8, category: 0 }],
    });

    expect(changes).toEqual({
      columns: { queuing_office_id: PARIS, ticketing_defaults: { issue: true } },
      before: { queuingOfficeId: NICE, ticketingDefaults: { issue: false } },
      after: { queuingOfficeId: PARIS, ticketingDefaults: { issue: true } },
    });
  });

  it("compares the jsonb settings by value: an object's keys in any order, a list in its order", () => {
    const current = storedConnection({
      // PostgreSQL's jsonb answers an object's keys in its own order.
      ticketing_defaults: { issue: true, ticketingAgreement: { delay: "2D", option: "DELAY_TO_CANCEL" } },
      monitored_queues: [
        { category: 0, officeId: NICE, queueId: 8 },
        { category: 1, officeId: PARIS, queueId: 2 },
      ],
    });
    const same = {
      ticketingDefaults: { ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D" }, issue: true },
      monitoredQueues: [
        { officeId: NICE, queueId: 8, category: 0 },
        { officeId: PARIS, queueId: 2, category: 1 },
      ],
    } satisfies UpdateAmadeusConnectionRequest;

    expect(settingsChanges(current, same).columns).toEqual({});
    const reordered = settingsChanges(current, { monitoredQueues: [...same.monitoredQueues].reverse() });
    expect(Object.keys(reordered.columns)).toEqual(["monitored_queues"]);
    // Clearing is a change: `{}` and `[]` replace what is stored.
    expect(settingsChanges(current, { ticketingDefaults: {}, monitoredQueues: [] }).columns).toEqual({
      ticketing_defaults: {},
      monitored_queues: [],
    });
  });
});

describe("ConnectionsService.updateSettings", () => {
  it("[PFE-032 AC2] answers NOT_FOUND for a Velexis connection, as if there were none, and writes nothing", async () => {
    // The default stored connection is a `velexis` one: the portal's change never reaches it (PADR-0016 item 1, note
    // of 2026-11-30); staff set its ticketing defaults and queues (updateVelexisSettings).
    const h = harness();

    const refusal = await refusalOf(h.service.updateSettings(OWNER, "test", 3, { monitoredQueues: [] }));

    expect(refusal).toMatchObject({ code: "NOT_FOUND" });
    expect(h.reads).toEqual(["tenant", "connection:tenant"]);
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });

  it("[PBE-040 AC1] writes a valid change with version + 1, audits it once and publishes the connection invalidation", async () => {
    const h = harness({ connection: ownConnection() });
    const request: UpdateAmadeusConnectionRequest = {
      defaultOfficeId: PARIS,
      ticketingDefaults: {
        ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D" },
        automatedProcess: [{ code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: NICE }],
        issue: false,
      },
      monitoredQueues: [{ officeId: PARIS, queueId: 8, category: 0 }],
    };

    const row = await h.service.updateSettings(OWNER, "test", 3, request);

    expect(h.reads).toEqual(["tenant", "connection:tenant"]);
    expect(h.written).toEqual([
      {
        id: CONNECTION_ID,
        settings: {
          default_office_id: PARIS,
          ticketing_defaults: request.ticketingDefaults,
          monitored_queues: request.monitoredQueues,
        },
        now: h.clock.now(),
      },
    ]);
    expect(row.version).toBe(4);
    expect(h.audited).toEqual([
      {
        actorType: "account",
        actorAccountId: ACCOUNT_ID,
        action: "amadeus.settings_updated",
        targetType: "supplier_connection",
        targetId: CONNECTION_ID,
        tenantId: TENANT_ID,
        before: { defaultOfficeId: NICE, ticketingDefaults: {}, monitoredQueues: [] },
        after: {
          defaultOfficeId: PARIS,
          ticketingDefaults: request.ticketingDefaults,
          monitoredQueues: request.monitoredQueues,
        },
        details: { environment: "test" },
      },
    ]);
    expect(h.published).toEqual([{ v: 1, type: "connection", tenantId: TENANT_ID }]);
  });

  it("[PBE-040 AC1] answers VALIDATION_FAILED for a default office outside office_ids, and writes nothing", async () => {
    const h = harness({ connection: ownConnection() });

    const refusal = await refusalOf(h.service.updateSettings(OWNER, "test", 3, { defaultOfficeId: FOREIGN }));

    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({
      code: "VALIDATION_FAILED",
      fieldErrors: [{ path: "/defaultOfficeId", code: "unknown", message: NOT_A_CONNECTION_OFFICE }],
    });
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });

  it("[PBE-040 AC1] answers PRECONDITION_FAILED for a stale version, and writes nothing", async () => {
    const h = harness({ connection: ownConnection() });

    for (const version of [2, 4]) {
      const refusal = await refusalOf(
        h.service.updateSettings(OWNER, "test", version, { ownerOfficeId: PARIS }),
      );
      expect([version, refusal]).toEqual([version, expect.objectContaining({ code: "PRECONDITION_FAILED" })]);
    }
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });

  it("refuses in the order 404 (tenant, then connection), 412, 409 TENANT_NOT_ACTIVE, 400", async () => {
    const outcome = async (h: Harness, version: number, request: UpdateAmadeusConnectionRequest) => {
      const refusal = (await refusalOf(h.service.updateSettings(OWNER, "test", version, request))) as
        AppError | undefined;
      return [refusal?.code, refusal?.details];
    };
    const foreign = { defaultOfficeId: FOREIGN };

    // A tenant that is gone or that members no longer see, and an environment without a connection.
    expect(
      await outcome(harness({ connection: ownConnection(), tenantStatus: undefined }), 3, foreign),
    ).toEqual(["NOT_FOUND", undefined]);
    expect(
      await outcome(harness({ connection: ownConnection(), tenantStatus: "deprovisioning" }), 3, foreign),
    ).toEqual(["NOT_FOUND", undefined]);
    expect(await outcome(harness({ connection: undefined }), 2, foreign)).toEqual(["NOT_FOUND", undefined]);
    // A stale version before the tenant's status, the status before the offices.
    const suspended = harness({ connection: ownConnection(), tenantStatus: "suspended" });
    expect(await outcome(suspended, 2, foreign)).toEqual(["PRECONDITION_FAILED", undefined]);
    expect(await outcome(suspended, 3, foreign)).toEqual(["TENANT_NOT_ACTIVE", { status: "suspended" }]);
    expect(await outcome(harness({ connection: ownConnection() }), 3, foreign)).toEqual([
      "VALIDATION_FAILED",
      undefined,
    ]);
    expect([suspended.written, suspended.audited, suspended.published]).toEqual([[], [], []]);
  });

  it("answers the connection as it is for settings it already has: no write, no audit row, no invalidation", async () => {
    const stored = ownConnection({
      ticketing_defaults: { issue: true, ticketingAgreement: { option: "CONFIRM" } },
    });
    const h = harness({ connection: stored });

    const row = await h.service.updateSettings(OWNER, "test", 3, {
      defaultOfficeId: NICE,
      ticketingDefaults: { ticketingAgreement: { option: "CONFIRM" }, issue: true },
      monitoredQueues: [],
    });

    expect(row).toBe(stored);
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });
});

describe("ConnectionsService.updateVelexisSettings", () => {
  const TICKETING: AdminUpdateAmadeusConnectionRequest["ticketingDefaults"] = {
    ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D" },
    automatedProcess: [{ code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: PARIS }],
    issue: false,
  };
  const QUEUES: AdminUpdateAmadeusConnectionRequest["monitoredQueues"] = [
    { officeId: PARIS, queueId: 8, category: 0 },
    { officeId: NICE, queueId: 99, category: 254 },
  ];

  it("[PBE-105 AC1] replaces the ticketing defaults and monitored queues of the velexis connection with version + 1, audits it once as the platform admin and publishes the connection invalidation", async () => {
    const h = harness();

    const row = await h.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "test", 3, {
      ticketingDefaults: TICKETING,
      monitoredQueues: QUEUES,
    });

    // The tenant FOR SHARE, then the `velexis` row FOR UPDATE: never an own connection's row.
    expect(h.reads).toEqual(["tenant", "connection:velexis"]);
    expect(h.written).toEqual([
      {
        id: CONNECTION_ID,
        settings: { ticketing_defaults: TICKETING, monitored_queues: QUEUES },
        now: h.clock.now(),
      },
    ]);
    expect([row.version, row.ticketing_defaults, row.monitored_queues]).toEqual([4, TICKETING, QUEUES]);
    // The office defaults stay those of the office assignment.
    expect([row.default_office_id, row.queuing_office_id, row.owner_office_id]).toEqual([NICE, NICE, NICE]);
    expect(h.audited).toEqual([
      {
        actorType: "platform_admin",
        actorAccountId: ADMIN_ID,
        action: "amadeus.settings_updated",
        targetType: "supplier_connection",
        targetId: CONNECTION_ID,
        tenantId: TENANT_ID,
        before: { ticketingDefaults: {}, monitoredQueues: [] },
        after: { ticketingDefaults: TICKETING, monitoredQueues: QUEUES },
        details: { environment: "test" },
      },
    ]);
    expect(h.published).toEqual([{ v: 1, type: "connection", tenantId: TENANT_ID }]);
  });

  it("[PBE-105 AC2] writes, audits and publishes nothing for a body that changes nothing, and answers the connection as it is", async () => {
    const stored = storedConnection({
      ticketing_defaults: { issue: true, ticketingAgreement: { option: "CONFIRM" } },
      monitored_queues: [{ officeId: NICE, queueId: 8, category: 0 }],
    });
    const h = harness({ connection: stored });

    const row = await h.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "test", 3, {
      ticketingDefaults: { ticketingAgreement: { option: "CONFIRM" }, issue: true },
      monitoredQueues: [{ officeId: NICE, queueId: 8, category: 0 }],
    });

    expect(row).toBe(stored);
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });

  it("[PBE-105 AC3] answers VALIDATION_FAILED at the field for an office outside the connection's offices, and writes nothing", async () => {
    const h = harness();

    const refusal = await refusalOf(
      h.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "test", 3, {
        ticketingDefaults: { automatedProcess: [{ code: "ERROR", officeId: FOREIGN }] },
        monitoredQueues: [
          { officeId: NICE, queueId: 1, category: 0 },
          { officeId: FOREIGN, queueId: 8, category: 0 },
        ],
      }),
    );

    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({
      code: "VALIDATION_FAILED",
      fieldErrors: [
        {
          path: "/ticketingDefaults/automatedProcess/0/officeId",
          code: "unknown",
          message: NOT_A_CONNECTION_OFFICE,
        },
        { path: "/monitoredQueues/1/officeId", code: "unknown", message: NOT_A_CONNECTION_OFFICE },
      ],
    });
    expect([h.written, h.audited, h.published]).toEqual([[], [], []]);
  });

  it("[PBE-105 AC3] answers 409 CONFLICT own_connection for a connection with the OTA's own credentials, and 404 without any connection", async () => {
    const own = harness({
      connection: storedConnection({
        credential_source: "tenant",
        amadeus_account_id: null,
        client_id: "ota",
      }),
    });
    const refusal = await refusalOf(
      own.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "test", 3, { monitoredQueues: [] }),
    );
    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({ code: "CONFLICT", details: { reason: "own_connection" } });
    // The own row is read only to tell it from none; it is never locked or written.
    expect(own.reads).toEqual(["tenant", "connection:velexis", "find"]);
    expect([own.written, own.audited, own.published]).toEqual([[], [], []]);

    const none = harness({ connection: undefined });
    expect(
      await refusalOf(
        none.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "live", 1, { monitoredQueues: [] }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses in the order 404 (tenant), 409 own_connection or 404 (connection), 412, 409 TENANT_NOT_ACTIVE, 400", async () => {
    const outcome = async (h: Harness, version: number, request: AdminUpdateAmadeusConnectionRequest) => {
      const refusal = (await refusalOf(
        h.service.updateVelexisSettings(ADMIN_ID, TENANT_ID, "test", version, request),
      )) as AppError | undefined;
      return [refusal?.code, refusal?.details];
    };
    const foreign = { monitoredQueues: [{ officeId: FOREIGN, queueId: 8, category: 0 }] };
    const ownRow = storedConnection({ credential_source: "tenant", amadeus_account_id: null });

    // A tenant that is gone or that the admin no longer sees comes first, even before an own connection.
    expect(await outcome(harness({ tenantStatus: undefined, connection: ownRow }), 3, foreign)).toEqual([
      "NOT_FOUND",
      undefined,
    ]);
    expect(await outcome(harness({ tenantStatus: "deleted" }), 3, foreign)).toEqual(["NOT_FOUND", undefined]);
    // An own connection before the version, the tenant's status and the offices.
    expect(await outcome(harness({ tenantStatus: "suspended", connection: ownRow }), 2, foreign)).toEqual([
      "CONFLICT",
      { reason: "own_connection" },
    ]);
    const suspended = harness({ tenantStatus: "suspended" });
    expect(await outcome(suspended, 2, foreign)).toEqual(["PRECONDITION_FAILED", undefined]);
    expect(await outcome(suspended, 3, foreign)).toEqual(["TENANT_NOT_ACTIVE", { status: "suspended" }]);
    expect(await outcome(harness(), 3, foreign)).toEqual(["VALIDATION_FAILED", undefined]);
    expect([suspended.written, suspended.audited, suspended.published]).toEqual([[], [], []]);
  });

  it("[PBE-105] takes only the ticketing defaults and monitored queues, with the schemas and limits of the portal's request", () => {
    // The admin request repeats the two fields of UpdateAmadeusConnectionRequest instead of pointing at them, so a
    // limit changed in one of the two schemas and not in the other fails here.
    const document = parse(
      readFileSync(join(APP_DIR, "openapi", "velexis-platform-api.openapi.yaml"), "utf8"),
    ) as { components: { schemas: Record<string, Record<string, unknown>> } };
    const { schemas } = document.components;
    const admin = schemas["AdminUpdateAmadeusConnectionRequest"] as Record<string, unknown>;
    const portal = schemas["UpdateAmadeusConnectionRequest"] as { properties: Record<string, unknown> };

    expect([admin["type"], admin["additionalProperties"], admin["minProperties"]]).toEqual([
      "object",
      false,
      1,
    ]);
    // No office defaults: they stay those of the office assignment.
    expect(admin["properties"]).toEqual({
      ticketingDefaults: portal.properties["ticketingDefaults"],
      monitoredQueues: portal.properties["monitoredQueues"],
    });
  });

  it("leaves the portal's change as it was: the account as actor, the own row of the environment (since PFE-032)", async () => {
    const h = harness({
      connection: storedConnection({ credential_source: "tenant", amadeus_account_id: null }),
    });

    await h.service.updateSettings(OWNER, "test", 3, { monitoredQueues: QUEUES });

    // PFE-032: the portal's change locks the OTA's own (`tenant`) row only; a Velexis one is the staff's.
    expect(h.reads).toEqual(["tenant", "connection:tenant"]);
    expect(h.audited).toEqual([
      expect.objectContaining({ actorType: "account", actorAccountId: ACCOUNT_ID }),
    ]);
  });
});
