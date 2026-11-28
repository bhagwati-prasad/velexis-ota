// The staff settings of a Velexis Amadeus connection (PBE-105, the lead's ruling S10; plan A25; platform/docs/
// api-inventory-admin.md §3 `adminUpdateAmadeusConnection`, flows/amadeus-connection.md §E) through the HTTP pipeline
// (createTestApp) on this file's database clone and this worker's Redis database: a platform admin replaces the
// ticketing defaults and the monitored queues of an OTA's `velexis` connection with `If-Match`; the row gets
// `version + 1`, one `amadeus.settings_updated` audit row with the actor `platform_admin`, and `vx:invalidate {type:
// "connection", tenantId}` follows the commit; the answer and adminGetTenant show the new settings and version, with
// the connection's `pendingSubmission`. A body that changes nothing writes, audits and publishes nothing. An office of
// the body outside the connection's `office_ids` answers `400 VALIDATION_FAILED` at its field, a body that breaks the
// schema (the office defaults among them) `400` too, a stale `If-Match` `412` (also when another change commits while
// this one waits for the row), a connection with the OTA's own credentials `409 CONFLICT` (`own_connection`), a
// suspended OTA `409 TENANT_NOT_ACTIVE` (also when the suspension commits while the change waits for the tenant's row),
// an unknown OTA or environment `404`, and a caller who is not a platform admin `401`; none of them writes, audits or
// publishes anything. Every answer is checked against the platform document.
//
// OTAs, accounts, the Velexis test account and the connections are written with the builders; tokens come from the
// application's TokenService. "Nothing was published" is proved without waiting on time: after the request the test
// publishes a marker event of its own, and Redis delivers the channel's messages in the order it received them, so an
// event of the request (sent before its answer) would arrive before the marker.
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { expectResponseToMatch } from "@velexis/testing";
import { Redis } from "ioredis";
import type { Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TokenService } from "../../../src/auth/token.service";
import { PLATFORM_POOL, type PlatformPool } from "../../../src/common/database";
import {
  insertAccount,
  insertAmadeusAccount,
  insertRow,
  insertSupplierConnection,
  testId,
  velexisSource,
  type PlatformRow,
} from "../../builders/platform-rows";
import { insertOta, type OtaOptions } from "../../builders/tenants";
import { createTestApp, type TestApp } from "../../support/app";

/** Starting the API (database clone, Nest module graph, Ajv compilation of the document) takes seconds on CI. */
const SETUP_TIMEOUT_MS = 60_000;
/** How long a test waits for an event on `vx:invalidate` (delivered within milliseconds when it is sent). */
const EVENT_WAIT_MS = 2_000;
/** How long a test waits for a request to queue behind a row lock (it takes milliseconds). */
const LOCK_WAIT_MS = 3_000;
// Documentation addresses (RFC 5737) only.
const ADMIN_IP = "203.0.113.47";
/** The two offices of every Velexis connection of this file, and an office that is none of them. */
const NICE = "NCE1A0955";
const PARIS = "PAR1A0001";
const FOREIGN = "LON1A0777";

let t: TestApp;
let pool: PlatformPool;
let tokens: TokenService;
let subscriber: Redis;
let publisher: Redis;
let admin: PlatformRow<"accounts">;
/** The Velexis shared account of the `test` environment (one per environment). */
let velexisAccount: PlatformRow<"amadeus_accounts">;
const events: InvalidationEvent[] = [];
/** Marker events of this file use tenant ids that no OTA has. */
let markers = 0;

beforeAll(async () => {
  t = await createTestApp();
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  tokens = t.app.get(TokenService);
  admin = await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true });
  velexisAccount = await insertAmadeusAccount(pool);

  subscriber = new Redis(t.redis.url, { lazyConnect: true });
  subscriber.on("message", (_channel: string, message: string) => {
    events.push(JSON.parse(message) as InvalidationEvent);
  });
  await subscriber.connect();
  await subscriber.subscribe(INVALIDATION_CHANNEL);
  publisher = new Redis(t.redis.url, { lazyConnect: true });
  await publisher.connect();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await subscriber?.quit();
  await publisher?.quit();
  await t?.close();
}, SETUP_TIMEOUT_MS);

/** An OTA with an owner and its `velexis` test connection on NICE and PARIS, every office default NICE. */
interface Fixture {
  readonly tenant: PlatformRow<"tenants">;
  readonly owner: PlatformRow<"accounts">;
  readonly connection: PlatformRow<"supplier_connections">;
}

async function fixture(
  tenant: OtaOptions["tenant"] = {},
  connection: Partial<PlatformRow<"supplier_connections">> = {},
): Promise<Fixture> {
  const owner = await insertAccount(pool, { mfa_enabled: true });
  const ota = await insertOta(pool, { tenant, members: [[owner, "owner"]] });
  const row = await insertSupplierConnection(pool, ota.tenant, {
    ...velexisSource(velexisAccount),
    office_ids: [NICE, PARIS],
    default_office_id: NICE,
    queuing_office_id: NICE,
    owner_office_id: NICE,
    status: "active",
    last_verified_at: new Date("2026-10-14T08:20:15.000Z"),
    ...connection,
  });
  return { tenant: ota.tenant, owner, connection: row };
}

/** The headers of a platform admin's call. */
async function adminHeaders(): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "platform_admin",
    sub: admin.id,
    sid: testId("asn", 105),
    ev: true,
    amr: ["pwd", "otp"],
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

/** The headers of a portal call by `accountId` (verified, MFA): not a platform admin's token. */
async function portalHeaders(accountId: string): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "portal",
    sub: accountId,
    sid: testId("asn", 106),
    ev: true,
    amr: ["pwd", "otp"],
    mfa_at: Math.floor(t.clock.now().getTime() / 1000),
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

/** `PATCH /v1/admin/tenants/{tenantId}/amadeus-connections/{environment}` with `If-Match: ifMatch` and `body`. */
async function update(
  tenantId: string,
  ifMatch: string,
  body: unknown,
  { environment = "test", headers }: { environment?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  return t.http
    .patch(`/v1/admin/tenants/${tenantId}/amadeus-connections/${environment}`)
    .set(headers ?? (await adminHeaders()))
    .set("If-Match", ifMatch)
    .send(body as object);
}

interface ErrorBody {
  code: string;
  details?: Record<string, unknown>;
  fieldErrors?: Array<{ path: string; code: string; message?: string }>;
}

function errorOf(res: Response): ErrorBody {
  return (res.body as { error: ErrorBody }).error;
}

async function connectionRow(id: string): Promise<PlatformRow<"supplier_connections">> {
  const { rows } = await pool.query("SELECT * FROM platform.supplier_connections WHERE id = $1", [id]);
  return rows[0] as PlatformRow<"supplier_connections">;
}

async function auditRowsOf(tenantId: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await pool.query(
    "SELECT * FROM platform.platform_audit_log WHERE tenant_id = $1 AND action = 'amadeus.settings_updated' ORDER BY id",
    [tenantId],
  );
  return rows as Array<Record<string, unknown>>;
}

const connectionEvent = (tenantId: string): InvalidationEvent => ({ v: 1, type: "connection", tenantId });

/**
 * The events of `vx:invalidate` about `tenantId` that arrived before a marker this function publishes now: every
 * event the API sent before this call, since Redis delivers a channel's messages in the order it received them.
 */
async function eventsSoFarAbout(tenantId: string): Promise<InvalidationEvent[]> {
  markers += 1;
  const marker = connectionEvent(testId("ten", 10_500 + markers));
  await publisher.publish(INVALIDATION_CHANNEL, JSON.stringify(marker));
  let seen: InvalidationEvent[] = [];
  await vi.waitFor(
    () => {
      const at = events.findIndex((event) => JSON.stringify(event) === JSON.stringify(marker));
      expect(at).toBeGreaterThanOrEqual(0);
      seen = events.slice(0, at).filter((event) => "tenantId" in event && event.tenantId === tenantId);
    },
    { timeout: EVENT_WAIT_MS },
  );
  return seen;
}

/** How many sessions of this file's database wait for a lock. */
async function waitingOnLocks(): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(DISTINCT l.pid)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a USING (pid) " +
      "WHERE NOT l.granted AND a.datname = current_database()",
  );
  return (rows[0] as { waiting: number }).waiting;
}

/** The settings columns, source and version of a connection row. */
function settingsOf(row: PlatformRow<"supplier_connections">): Record<string, unknown> {
  return {
    credentialSource: row.credential_source,
    officeIds: row.office_ids,
    defaultOfficeId: row.default_office_id,
    queuingOfficeId: row.queuing_office_id,
    ownerOfficeId: row.owner_office_id,
    ticketingDefaults: row.ticketing_defaults,
    monitoredQueues: row.monitored_queues,
    status: row.status,
    version: row.version,
  };
}

/** Asserts that the connection, its audit rows and the invalidations are as `f` wrote them. */
async function expectNothingWritten(f: Fixture): Promise<void> {
  expect(settingsOf(await connectionRow(f.connection.id))).toEqual(settingsOf(f.connection));
  expect(await auditRowsOf(f.tenant.id)).toEqual([]);
  expect(await eventsSoFarAbout(f.tenant.id)).toEqual([]);
}

/** Ticketing defaults with every field of `AmadeusTicketingDefaults`, on the connection's offices. */
const TICKETING_DEFAULTS = {
  ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D" },
  automatedProcess: [
    { code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: PARIS },
    { code: "DELAYED", delay: "1D", text: "Review before ticketing" },
  ],
  issue: false,
};
const MONITORED_QUEUES = [
  { officeId: PARIS, queueId: 8, category: 0 },
  { officeId: NICE, queueId: 99, category: 254 },
];

describe("adminUpdateAmadeusConnection", () => {
  it("[PBE-105 AC1] replaces the ticketing defaults and monitored queues of a Velexis connection; the answer and adminGetTenant show them with the new version", async () => {
    const f = await fixture();

    const res = await update(f.tenant.id, `"${f.connection.version}"`, {
      ticketingDefaults: TICKETING_DEFAULTS,
      monitoredQueues: MONITORED_QUEUES,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    expect(res.headers["etag"]).toBe(`"${f.connection.version + 1}"`);
    const expected = {
      id: f.connection.id,
      environment: "test",
      credentialSource: "velexis",
      status: "active",
      officeIds: [NICE, PARIS],
      // The office defaults stay those of the office assignment.
      defaultOfficeId: NICE,
      queuingOfficeId: NICE,
      ownerOfficeId: NICE,
      clientId: null,
      ticketingDefaults: TICKETING_DEFAULTS,
      monitoredQueues: MONITORED_QUEUES,
      lastVerifiedAt: "2026-10-14T08:20:15.000Z",
      lastError: null,
      pendingSubmission: null,
      version: f.connection.version + 1,
    };
    expect(res.body).toEqual(expected);
    const row = await connectionRow(f.connection.id);
    expect(settingsOf(row)).toEqual({
      ...settingsOf(f.connection),
      ticketingDefaults: TICKETING_DEFAULTS,
      monitoredQueues: MONITORED_QUEUES,
      version: f.connection.version + 1,
    });
    // Account and supply source stay as they were.
    expect([row.amadeus_account_id, row.supply_source_id]).toEqual([
      velexisAccount.id,
      f.connection.supply_source_id,
    ]);
    expect(row.updated_at.toISOString()).toBe(t.clock.now().toISOString());

    // adminGetTenant shows the same connection, with the new version.
    const detail = await t.http.get(`/v1/admin/tenants/${f.tenant.id}`).set(await adminHeaders());
    expect(detail.status).toBe(200);
    expect((detail.body as { amadeusConnections: unknown[] }).amadeusConnections).toEqual([expected]);

    // The new ETag works for the next change; `[]` stops polling and the ticketing defaults stay.
    const next = await update(f.tenant.id, res.headers["etag"] as string, { monitoredQueues: [] });
    expect([next.status, next.headers["etag"]]).toEqual([200, `"${f.connection.version + 2}"`]);
    expectResponseToMatch("adminUpdateAmadeusConnection", next, { document: "platform" });
    expect(settingsOf(await connectionRow(f.connection.id))).toMatchObject({
      ticketingDefaults: TICKETING_DEFAULTS,
      monitoredQueues: [],
      version: f.connection.version + 2,
    });
  });

  it("[PBE-105 AC1] answers the connection with its pendingSubmission, as adminGetTenant shows it", async () => {
    const f = await fixture();
    // The OTA's own credentials for the environment failed their verification: the Velexis connection stays, and
    // adminGetTenant shows the failed submission on it (FIX-W39-PLATFORM).
    const failed = await insertRow(pool, "credential_submissions", {
      id: testId("crs", 10_501),
      tenant_id: f.tenant.id,
      kind: "amadeus",
      environment: "test",
      status: "failed",
      error_code: "AMADEUS_CREDENTIALS_INVALID",
      submitted_by_account_id: f.owner.id,
      finished_at: t.clock.now(),
    });

    const res = await update(f.tenant.id, `"${f.connection.version}"`, { monitoredQueues: MONITORED_QUEUES });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    expect(res.body).toMatchObject({
      id: f.connection.id,
      monitoredQueues: MONITORED_QUEUES,
      pendingSubmission: { id: failed.id, status: "failed", errorCode: "AMADEUS_CREDENTIALS_INVALID" },
      version: f.connection.version + 1,
    });
    const detail = await t.http.get(`/v1/admin/tenants/${f.tenant.id}`).set(await adminHeaders());
    expect(detail.status).toBe(200);
    expect((detail.body as { amadeusConnections: unknown[] }).amadeusConnections).toEqual([res.body]);
  });

  it("[PBE-105 AC2] writes one audit row of the platform admin and publishes one connection event per change", async () => {
    const f = await fixture();

    const res = await update(f.tenant.id, `"${f.connection.version}"`, {
      ticketingDefaults: TICKETING_DEFAULTS,
      monitoredQueues: MONITORED_QUEUES,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const audit = await auditRowsOf(f.tenant.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_type: "platform_admin",
      actor_account_id: admin.id,
      target_type: "supplier_connection",
      target_id: f.connection.id,
      tenant_key: f.tenant.key,
      ip_address: ADMIN_IP,
      details: {
        environment: "test",
        before: { ticketingDefaults: {}, monitoredQueues: [] },
        after: { ticketingDefaults: TICKETING_DEFAULTS, monitoredQueues: MONITORED_QUEUES },
      },
    });
    // Exactly one event about the tenant, the connection invalidation.
    expect(await eventsSoFarAbout(f.tenant.id)).toEqual([connectionEvent(f.tenant.id)]);
  });

  it("[PBE-105 AC2] writes, audits and publishes nothing for a body that changes nothing", async () => {
    const f = await fixture(
      {},
      { ticketing_defaults: TICKETING_DEFAULTS, monitored_queues: MONITORED_QUEUES },
    );

    // The same values, an object's keys in another order: no change.
    const res = await update(f.tenant.id, `"${f.connection.version}"`, {
      ticketingDefaults: {
        issue: false,
        automatedProcess: TICKETING_DEFAULTS.automatedProcess,
        ticketingAgreement: { delay: "2D", option: "DELAY_TO_CANCEL" },
      },
      monitoredQueues: MONITORED_QUEUES,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    expect([res.headers["etag"], (res.body as { version: number }).version]).toEqual([
      `"${f.connection.version}"`,
      f.connection.version,
    ]);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] answers VALIDATION_FAILED at its field for an office outside the connection's offices, and writes nothing", async () => {
    const f = await fixture();

    const res = await update(f.tenant.id, `"${f.connection.version}"`, {
      ticketingDefaults: {
        automatedProcess: [
          { code: "IMMEDIATE", officeId: PARIS },
          { code: "ERROR", officeId: FOREIGN },
        ],
      },
      monitoredQueues: [
        { officeId: NICE, queueId: 1, category: 0 },
        { officeId: FOREIGN, queueId: 8, category: 0 },
      ],
    });

    expect([res.status, errorOf(res).code]).toEqual([400, "VALIDATION_FAILED"]);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    expect(errorOf(res).fieldErrors?.map(({ path, code }) => [path, code])).toEqual([
      ["/ticketingDefaults/automatedProcess/1/officeId", "unknown"],
      ["/monitoredQueues/1/officeId", "unknown"],
    ]);
    // The answer never echoes the value.
    expect(res.text).not.toContain(FOREIGN);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] refuses a body that breaks the schema, the office defaults among it, with VALIDATION_FAILED at the field", async () => {
    const f = await fixture();
    const queue = { officeId: NICE, queueId: 8, category: 0 };
    const entry = { code: "IMMEDIATE", officeId: PARIS };
    const refused: ReadonlyArray<readonly [unknown, string]> = [
      [{}, ""],
      // The office defaults stay those of the office assignment: not part of this body.
      [{ defaultOfficeId: PARIS }, "/defaultOfficeId"],
      [{ queuingOfficeId: PARIS, monitoredQueues: [] }, "/queuingOfficeId"],
      [{ ownerOfficeId: PARIS }, "/ownerOfficeId"],
      [{ officeIds: [NICE] }, "/officeIds"],
      [{ status: "disabled" }, "/status"],
      [
        { ticketingDefaults: { ticketingAgreement: { option: "LATER" } } },
        "/ticketingDefaults/ticketingAgreement/option",
      ],
      [
        { ticketingDefaults: { automatedProcess: Array.from({ length: 32 }, () => entry) } },
        "/ticketingDefaults/automatedProcess",
      ],
      [{ monitoredQueues: [{ ...queue, queueId: 100 }] }, "/monitoredQueues/0/queueId"],
      [{ monitoredQueues: [queue, queue] }, "/monitoredQueues"],
      [
        { monitoredQueues: Array.from({ length: 21 }, (_, queueId) => ({ ...queue, queueId })) },
        "/monitoredQueues",
      ],
    ];
    for (const [body, path] of refused) {
      const res = await update(f.tenant.id, `"${f.connection.version}"`, body);
      expect([body, res.status, errorOf(res).code]).toEqual([body, 400, "VALIDATION_FAILED"]);
      expect([body, errorOf(res).fieldErrors?.map((error) => error.path)]).toEqual([
        body,
        expect.arrayContaining([path]),
      ]);
      expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    }
    // An If-Match that is no quoted version, and an environment that is none.
    const unquoted = await update(f.tenant.id, String(f.connection.version), { monitoredQueues: [] });
    expect([unquoted.status, errorOf(unquoted).fieldErrors]).toEqual([
      400,
      [expect.objectContaining({ path: "/header/If-Match" })],
    ]);
    const staging = await update(f.tenant.id, '"1"', { monitoredQueues: [] }, { environment: "staging" });
    expect([staging.status, errorOf(staging).code]).toEqual([400, "VALIDATION_FAILED"]);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] answers 412 PRECONDITION_FAILED for a stale If-Match, before the offices are checked, and writes nothing", async () => {
    const f = await fixture();
    for (const ifMatch of [`"${f.connection.version + 1}"`, '"0"']) {
      const res = await update(f.tenant.id, ifMatch, { monitoredQueues: MONITORED_QUEUES });
      expect([ifMatch, res.status, errorOf(res).code]).toEqual([ifMatch, 412, "PRECONDITION_FAILED"]);
      expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    }
    const staleForeign = await update(f.tenant.id, `"${f.connection.version + 1}"`, {
      monitoredQueues: [{ officeId: FOREIGN, queueId: 8, category: 0 }],
    });
    expect([staleForeign.status, errorOf(staleForeign).code]).toEqual([412, "PRECONDITION_FAILED"]);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] answers 412 PRECONDITION_FAILED when another change commits while it waits for the connection's row", async () => {
    const f = await fixture();
    // Another change of the connection in progress: the row locked and moved to the next version by a transaction of
    // the test, not yet committed.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "UPDATE platform.supplier_connections SET monitored_queues = $2::jsonb, version = version + 1 WHERE id = $1",
        [f.connection.id, JSON.stringify([{ officeId: NICE, queueId: 1, category: 0 }])],
      );
      const answer = update(f.tenant.id, `"${f.connection.version}"`, { monitoredQueues: MONITORED_QUEUES });
      // Awaited below; a failure before then must not count as unhandled.
      void answer.catch(() => undefined);
      // The request waits for the row; a read without `FOR UPDATE` would see the committed version, pass the check and
      // overwrite the other change (a lost update) instead of answering 412.
      await expect.poll(waitingOnLocks, { timeout: LOCK_WAIT_MS, interval: 20 }).toBe(1);
      await holder.query("COMMIT");

      const res = await answer;
      expect([res.status, errorOf(res).code]).toEqual([412, "PRECONDITION_FAILED"]);
      expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    } catch (error) {
      await holder.query("ROLLBACK");
      throw error;
    } finally {
      holder.release();
    }
    // Only the other change is stored; the refused one wrote, audited and published nothing.
    expect(settingsOf(await connectionRow(f.connection.id))).toEqual({
      ...settingsOf(f.connection),
      monitoredQueues: [{ officeId: NICE, queueId: 1, category: 0 }],
      version: f.connection.version + 1,
    });
    expect(await auditRowsOf(f.tenant.id)).toEqual([]);
    expect(await eventsSoFarAbout(f.tenant.id)).toEqual([]);
  });

  it("[PBE-105 AC3] answers 409 CONFLICT own_connection for a connection with the OTA's own credentials, and leaves the OTA's settings alone", async () => {
    // The builder's default row: the OTA's own credentials (`credential_source = 'tenant'`).
    const owner = await insertAccount(pool, { mfa_enabled: true });
    const ota = await insertOta(pool, { members: [[owner, "owner"]] });
    const own = await insertSupplierConnection(pool, ota.tenant, {
      monitored_queues: [{ officeId: "NCE1B0001", queueId: 1, category: 0 }],
      status: "active",
    });
    const f: Fixture = { tenant: ota.tenant, owner, connection: own };

    const res = await update(f.tenant.id, `"${own.version}"`, { monitoredQueues: [] });

    expect([res.status, errorOf(res).code, errorOf(res).details]).toEqual([
      409,
      "CONFLICT",
      { reason: "own_connection" },
    ]);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    // Also with a stale version: the source is answered first.
    const stale = await update(f.tenant.id, `"${own.version + 3}"`, { monitoredQueues: [] });
    expect([stale.status, errorOf(stale).details]).toEqual([409, { reason: "own_connection" }]);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] answers 409 TENANT_NOT_ACTIVE for a suspended OTA, after a stale If-Match, and writes nothing", async () => {
    const f = await fixture({
      status: "suspended",
      suspension_reason: "abuse",
      suspended_at: new Date("2026-01-14T09:00:00Z"),
    });

    const res = await update(f.tenant.id, `"${f.connection.version}"`, { monitoredQueues: MONITORED_QUEUES });

    expect([res.status, errorOf(res).code, errorOf(res).details]).toEqual([
      409,
      "TENANT_NOT_ACTIVE",
      { status: "suspended" },
    ]);
    expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    const stale = await update(f.tenant.id, `"${f.connection.version + 1}"`, { monitoredQueues: [] });
    expect([stale.status, errorOf(stale).code]).toEqual([412, "PRECONDITION_FAILED"]);
    await expectNothingWritten(f);
  });

  it("[PBE-105 AC3] waits for a suspension in progress and then answers 409 TENANT_NOT_ACTIVE: the tenant's row is read FOR SHARE", async () => {
    const f = await fixture();
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "UPDATE platform.tenants SET status = 'suspended', suspension_reason = 'abuse', suspended_at = now() " +
          "WHERE id = $1",
        [f.tenant.id],
      );
      const answer = update(f.tenant.id, `"${f.connection.version}"`, { monitoredQueues: MONITORED_QUEUES });
      void answer.catch(() => undefined);
      // The request waits for the tenant's row; a read without the lock would see `active` and write the settings.
      await expect.poll(waitingOnLocks, { timeout: LOCK_WAIT_MS, interval: 20 }).toBe(1);
      await holder.query("COMMIT");

      const res = await answer;
      expect([res.status, errorOf(res).code, errorOf(res).details]).toEqual([
        409,
        "TENANT_NOT_ACTIVE",
        { status: "suspended" },
      ]);
    } catch (error) {
      await holder.query("ROLLBACK");
      throw error;
    } finally {
      holder.release();
    }
    await expectNothingWritten(f);
  });

  it("answers 404 for an unknown OTA, an OTA being deprovisioned and an environment without a connection", async () => {
    const f = await fixture();
    const unknown = await update(testId("ten", 10_499), '"1"', { monitoredQueues: [] });
    expect([unknown.status, errorOf(unknown).code]).toEqual([404, "NOT_FOUND"]);
    expectResponseToMatch("adminUpdateAmadeusConnection", unknown, { document: "platform" });
    const live = await update(f.tenant.id, '"1"', { monitoredQueues: [] }, { environment: "live" });
    expect([live.status, errorOf(live).code]).toEqual([404, "NOT_FOUND"]);
    await expectNothingWritten(f);

    const leaving = await fixture({ status: "deprovisioning" });
    const res = await update(leaving.tenant.id, `"${leaving.connection.version}"`, { monitoredQueues: [] });
    expect([res.status, errorOf(res).code]).toEqual([404, "NOT_FOUND"]);
    await expectNothingWritten(leaving);
  });

  it("[PBE-105 AC3] refuses a caller who is not a platform admin with 401 UNAUTHENTICATED, the OTA's own owner included", async () => {
    const f = await fixture();
    const stranger = await insertAccount(pool, { mfa_enabled: true });
    // A platform admin's flag removed after the token was signed: AdminAuthGuard re-reads it.
    const former = await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true });
    const { token: formerToken } = await tokens.sign({
      aud: "platform_admin",
      sub: former.id,
      sid: testId("asn", 107),
      ev: true,
      amr: ["pwd", "otp"],
    });
    await pool.query("UPDATE platform.accounts SET is_platform_admin = false WHERE id = $1", [former.id]);
    const callers: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ["owner", await portalHeaders(f.owner.id)],
      ["stranger", await portalHeaders(stranger.id)],
      ["former admin", { Authorization: `Bearer ${formerToken}`, ...t.bffHeaders(ADMIN_IP) }],
      ["no token", t.bffHeaders(ADMIN_IP)],
    ];
    for (const [who, headers] of callers) {
      const res = await update(
        f.tenant.id,
        `"${f.connection.version}"`,
        { monitoredQueues: MONITORED_QUEUES },
        {
          headers,
        },
      );
      expect([who, res.status, errorOf(res).code]).toEqual([who, 401, "UNAUTHENTICATED"]);
      expectResponseToMatch("adminUpdateAmadeusConnection", res, { document: "platform" });
    }
    await expectNothingWritten(f);
  });

  it("leaves the portal's updateAmadeusConnection of an own connection as it was: the OTA still sets its own settings", async () => {
    const owner = await insertAccount(pool, { mfa_enabled: true });
    const ota = await insertOta(pool, { members: [[owner, "owner"]] });
    const own = await insertSupplierConnection(pool, ota.tenant, { status: "active" });

    const res = await t.http
      .patch(`/v1/tenants/${ota.tenant.id}/amadeus-connections/test`)
      .set(await portalHeaders(owner.id))
      .set("If-Match", `"${own.version}"`)
      .send({ monitoredQueues: [{ officeId: own.office_ids[0], queueId: 3, category: 0 }] });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await connectionRow(own.id)).monitored_queues).toEqual([
      { officeId: own.office_ids[0], queueId: 3, category: 0 },
    ]);
    const audit = await auditRowsOf(ota.tenant.id);
    expect(audit.map((row) => [row["actor_type"], row["actor_account_id"]])).toEqual([["account", owner.id]]);
  });
});
