// The per-tenant supply switch and the daily limit per OTA (PBE-082; ADR-0030 items 2, 23 and 27, PADR-0020 items 1,
// 9, 17 and 18; multi-supplier plan §4.4 and §4.6; platform/docs/api-inventory-admin.md §3) through the HTTP pipeline
// (createTestApp) on this file's database clone and this worker's Redis database:
//
// - adminGetTenant answers a new OTA's daily limit 0 (the owner's default) and its supply sources: every Velexis
//   source and the OTA's own, each with its supplier, environment, whose account, current supply id, per-tenant state
//   and the levels above it. A Velexis source on which the OTA has no connection is off for it; the OTA's Velexis
//   Amadeus test connection, as provisioning writes it, keeps selling; a disabled connection or a stop on the source
//   keeps a switched-on source from selling.
// - adminSetSupplyDailyLimit stores a limit of 0 to 9007199254740991 with a reason for that OTA alone, writes one audit
//   row with before and after, and publishes one `tenant` event after the commit; an invalid limit or reason answers
//   `400 VALIDATION_FAILED`, an unknown or deleted OTA `404`, and these write and publish nothing; the same value
//   writes and publishes nothing.
// - adminSetSupplySourceState switches one source for one OTA in one environment: the first switch of a Velexis
//   PKFare source creates the OTA's connection on it, other environments and other OTAs stay off; a switch off and on
//   again writes one audit row and one `connection` event per change and nothing for the state the source already has,
//   and leaves the OTA's other environment and another OTA's connection on the same source as they were; switching
//   on a Velexis Amadeus source without the OTA's connection answers `409` (`no_connection`), a source while the OTA's
//   connection is on another one `409` (`other_source`), and switching either off writes nothing; another OTA's own
//   source, an unknown source, an unknown OTA and a deleted OTA answer `404`, a missing reason `400`, and none of these
//   writes or publishes anything. The connection's status never changes.
//
// The registry's rows (supply sources and their ids, the Velexis Amadeus accounts) are written in beforeAll, so every
// OTA of the file sees the same Velexis sources; OTAs, accounts and connections are written with the builders. Tokens
// come from the application's TokenService. "Nothing was published" is proved without waiting on time: after the
// request the test publishes a marker event of its own, and Redis delivers the channel's messages in the order it
// received them, so an event of the request (sent before its answer) would arrive before the marker. Every answer is
// checked against the platform document.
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
  insertTenant,
  testId,
  velexisSource,
  type PlatformRow,
} from "../../builders/platform-rows";
import { insertOta } from "../../builders/tenants";
import { createTestApp, type TestApp } from "../../support/app";

/** Starting the API (database clone, Nest module graph, Ajv compilation of the document) takes seconds on CI. */
const SETUP_TIMEOUT_MS = 60_000;
/** How long a test waits for an event on `vx:invalidate` (delivered within milliseconds when it is sent). */
const EVENT_WAIT_MS = 2_000;
// Documentation addresses (RFC 5737) only.
const ADMIN_IP = "203.0.113.82";
/** An admin's written reason (5–500 characters), sent with white space at either end, which the API trims. */
const REASON = "Pilot of the supply switch (PBE-082).";
/** The largest limit: the largest integer a JSON number holds exactly. */
const MAX_LIMIT = Number.MAX_SAFE_INTEGER;

let t: TestApp;
let pool: PlatformPool;
let tokens: TokenService;
let subscriber: Redis;
let publisher: Redis;
let admin: PlatformRow<"accounts">;
const events: InvalidationEvent[] = [];
/** Marker events of this file use tenant ids that no OTA has. */
let markers = 0;

/** A Velexis supply source of the registry, with its current supply id. */
interface Source {
  readonly id: string;
  readonly supplierId: string;
  readonly environment: "test" | "live";
  readonly supplyId: string;
}

/** The Velexis sources of the file, in the order adminGetTenant lists them. */
let amadeusTest: Source;
let amadeusLive: Source;
let pkfareTest: Source;
/** An older Velexis PKFare test source without an account, beside `pkfareTest`. */
let pkfareTestOld: Source;
let pkfareLive: Source;
let amadeusTestAccount: PlatformRow<"amadeus_accounts">;
let amadeusLiveAccount: PlatformRow<"amadeus_accounts">;

/** Writes a supply source and its current supply id (`sup_` + 16 digits of `n`). */
async function insertSource(
  n: number,
  supplierId: string,
  environment: "test" | "live",
  owner: { readonly tenantId: string } | "velexis" = "velexis",
): Promise<Source> {
  const id = testId("ssr", n);
  await insertRow(pool, "supply_sources", {
    id,
    supplier_id: supplierId,
    environment,
    credential_source: owner === "velexis" ? "velexis" : "tenant",
    tenant_id: owner === "velexis" ? null : owner.tenantId,
  });
  const supplyId = `sup_${String(n).padStart(16, "0")}`;
  await insertRow(pool, "supply_source_ids", { supply_id: supplyId, supply_source_id: id });
  return { id, supplierId, environment, supplyId };
}

beforeAll(async () => {
  t = await createTestApp();
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  tokens = t.app.get(TokenService);
  admin = await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true });

  // The Velexis Amadeus accounts with their sources, as PBE-078's backfill and PBE-080's writer give them.
  amadeusTest = await insertSource(8201, "amadeus", "test");
  amadeusLive = await insertSource(8202, "amadeus", "live");
  pkfareTest = await insertSource(8203, "pkfare", "test");
  pkfareTestOld = await insertSource(8204, "pkfare", "test");
  pkfareLive = await insertSource(8205, "pkfare", "live");
  amadeusTestAccount = await insertAmadeusAccount(pool, { supply_source_id: amadeusTest.id });
  amadeusLiveAccount = await insertAmadeusAccount(pool, {
    environment: "live",
    base_url: "https://api.amadeus.com",
    supply_source_id: amadeusLive.id,
  });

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

/** An OTA with its Velexis Amadeus test connection on the test account's source, as provisioning writes it. */
async function provisionedOta(): Promise<{
  readonly tenant: PlatformRow<"tenants">;
  readonly connection: PlatformRow<"supplier_connections">;
}> {
  const { tenant } = await insertOta(pool);
  const connection = await insertSupplierConnection(pool, tenant, {
    ...velexisSource(amadeusTestAccount),
    supply_source_id: amadeusTest.id,
    office_ids: ["NCE1A0955"],
    default_office_id: "NCE1A0955",
    status: "active",
  });
  return { tenant, connection };
}

/** The headers of a platform admin's call. */
async function adminHeaders(): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "platform_admin",
    sub: admin.id,
    sid: testId("asn", 8200),
    ev: true,
    amr: ["pwd", "otp"],
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

async function getTenant(tenantId: string): Promise<Response> {
  return t.http.get(`/v1/admin/tenants/${tenantId}`).set(await adminHeaders());
}

async function setState(tenantId: string, sourceId: string, body: unknown): Promise<Response> {
  return t.http
    .post(`/v1/admin/tenants/${tenantId}/supply-sources/${sourceId}/state`)
    .set(await adminHeaders())
    .send(body as object);
}

async function setLimit(tenantId: string, body: unknown): Promise<Response> {
  return t.http
    .post(`/v1/admin/tenants/${tenantId}/supply-daily-limit`)
    .set(await adminHeaders())
    .send(body as object);
}

interface ErrorBody {
  code: string;
  details?: Record<string, unknown>;
  fieldErrors?: Array<{ path: string; code: string }>;
}

function errorOf(res: Response): ErrorBody {
  return (res.body as { error: ErrorBody }).error;
}

async function rowsOf(text: string, values: unknown[]): Promise<Array<Record<string, unknown>>> {
  return (await pool.query(text, values)).rows as Array<Record<string, unknown>>;
}

/** The audit rows of the OTA for `action`, oldest first. */
async function auditRowsOf(tenantId: string, action: string): Promise<Array<Record<string, unknown>>> {
  return rowsOf(
    "SELECT * FROM platform.platform_audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY id",
    [tenantId, action],
  );
}

/** The OTA's supplier connections, by supplier and environment. */
async function connectionsOf(tenantId: string): Promise<Array<Record<string, unknown>>> {
  return rowsOf(
    "SELECT id, provider, environment, credential_source, supply_source_id, sales_enabled, status, version " +
      "FROM platform.supplier_connections WHERE tenant_id = $1 ORDER BY provider, environment DESC",
    [tenantId],
  );
}

/** The stored limit and version of the OTA. */
async function limitRow(tenantId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await rowsOf("SELECT supply_daily_limit_minor, version FROM platform.tenants WHERE id = $1", [
    tenantId,
  ]);
  return row;
}

/** True when `event` is about the OTA `tenantId`: a `tenant` event of its id, or an event that names it. */
function isAbout(event: InvalidationEvent, tenantId: string): boolean {
  return (
    (event.type === "tenant" && event.id === tenantId) || ("tenantId" in event && event.tenantId === tenantId)
  );
}

/**
 * The events of `vx:invalidate` about `tenantId` that arrived before a marker this function publishes now: every
 * event the API sent before this call, since Redis delivers a channel's messages in the order it received them.
 */
async function eventsSoFarAbout(tenantId: string): Promise<InvalidationEvent[]> {
  markers += 1;
  const marker: InvalidationEvent = { v: 1, type: "connection", tenantId: testId("ten", 82_000 + markers) };
  await publisher.publish(INVALIDATION_CHANNEL, JSON.stringify(marker));
  let seen: InvalidationEvent[] = [];
  await vi.waitFor(
    () => {
      const at = events.findIndex((event) => JSON.stringify(event) === JSON.stringify(marker));
      expect(at).toBeGreaterThanOrEqual(0);
      seen = events.slice(0, at).filter((event) => isAbout(event, tenantId));
    },
    { timeout: EVENT_WAIT_MS },
  );
  return seen;
}

/** A source as adminGetTenant lists it for an OTA without a connection on it. */
function offSource(source: Source, supplierSalesEnabled: boolean): Record<string, unknown> {
  return {
    id: source.id,
    supplierId: source.supplierId,
    environment: source.environment,
    credentialSource: "velexis",
    supplyId: source.supplyId,
    salesEnabled: false,
    connectionId: null,
    connectionStatus: null,
    supplierSalesEnabled,
    salesStop: null,
    sells: false,
  };
}

/** The OTA's Velexis Amadeus test connection as adminGetTenant lists it. */
function amadeusTestSource(connectionId: string, salesEnabled: boolean): Record<string, unknown> {
  return {
    ...offSource(amadeusTest, true),
    salesEnabled,
    connectionId,
    connectionStatus: "active",
    sells: salesEnabled,
  };
}

describe("adminGetTenant: the OTA's supply sources and daily limit", () => {
  it("[PBE-082 AC3] answers a new OTA's daily limit 0 and every Velexis source: off until staff switch it on, while the provisioned Amadeus test connection keeps selling", async () => {
    const { tenant, connection } = await provisionedOta();
    expect((await limitRow(tenant.id))?.["supply_daily_limit_minor"]).toBe("0");

    const res = await getTenant(tenant.id);

    expect(res.status).toBe(200);
    expectResponseToMatch("adminGetTenant", res, { document: "platform" });
    const body = res.body as Record<string, unknown>;
    expect(body["supplyDailyLimit"]).toEqual({ amount: 0 });
    // Supplier, then environment (`test` first), then Velexis's before the OTA's own, then id. PKFare is switched off
    // in both environments by 0005 (supplier_environments), so it sells for no OTA.
    expect(body["supplySources"]).toEqual([
      amadeusTestSource(connection.id, true),
      offSource(amadeusLive, true),
      offSource(pkfareTest, false),
      offSource(pkfareTestOld, false),
      offSource(pkfareLive, false),
    ]);
  });

  it("[PBE-082 AC3] lists the OTA's own source with its connection after the Velexis ones, and never another OTA's own source", async () => {
    const { tenant: own } = await insertOta(pool);
    const { tenant: other } = await insertOta(pool);
    const ownSource = await insertSource(8210, "amadeus", "test", { tenantId: own.id });
    const ownConnection = await insertSupplierConnection(pool, own, {
      supply_source_id: ownSource.id,
      status: "active",
    });

    const [ownRes, otherRes] = [await getTenant(own.id), await getTenant(other.id)];

    expectResponseToMatch("adminGetTenant", ownRes, { document: "platform" });
    expect((ownRes.body as Record<string, unknown>)["supplySources"]).toEqual([
      offSource(amadeusTest, true),
      {
        ...offSource(ownSource, true),
        credentialSource: "tenant",
        salesEnabled: true,
        connectionId: ownConnection.id,
        connectionStatus: "active",
        sells: true,
      },
      offSource(amadeusLive, true),
      offSource(pkfareTest, false),
      offSource(pkfareTestOld, false),
      offSource(pkfareLive, false),
    ]);
    const otherIds = (
      (otherRes.body as Record<string, unknown>)["supplySources"] as Array<{ id: string }>
    ).map((source) => source.id);
    expect(otherIds).toEqual([
      amadeusTest.id,
      amadeusLive.id,
      pkfareTest.id,
      pkfareTestOld.id,
      pkfareLive.id,
    ]);
  });

  it("[PBE-082 AC3] answers the levels above the per-tenant switch: a disabled connection and a stop on the source each keep a switched-on source from selling", async () => {
    // Plan §4.4: a source sells only when every level allows it. The connection's status `disabled` (the emergency
    // stop of adminSetConnectionStatus) and a stop on the source (staff, the wallet watch or a balance refusal) are
    // answered as they are, and `sells` is false while either holds.
    const { tenant: disabledOta, connection: disabledConnection } = await provisionedOta();
    await pool.query("UPDATE platform.supplier_connections SET status = 'disabled' WHERE id = $1", [
      disabledConnection.id,
    ]);
    const { tenant: stoppedOta, connection: stoppedConnection } = await provisionedOta();

    const disabledRes = await getTenant(disabledOta.id);
    expectResponseToMatch("adminGetTenant", disabledRes, { document: "platform" });
    expect((disabledRes.body as { supplySources: unknown[] }).supplySources[0]).toEqual({
      ...amadeusTestSource(disabledConnection.id, true),
      connectionStatus: "disabled",
      sells: false,
    });

    // A stop covers the source for every OTA; it is lifted again before the next test.
    await pool.query(
      "UPDATE platform.supply_sources SET sales_stop = 'staff', sales_stop_at = now(), " +
        "sales_stop_reason = 'Stopped for the levels test (PBE-082).', sales_stop_by_account_id = $2 WHERE id = $1",
      [amadeusTest.id, admin.id],
    );
    try {
      const stoppedRes = await getTenant(stoppedOta.id);
      expectResponseToMatch("adminGetTenant", stoppedRes, { document: "platform" });
      expect((stoppedRes.body as { supplySources: unknown[] }).supplySources[0]).toEqual({
        ...amadeusTestSource(stoppedConnection.id, true),
        salesStop: "staff",
        sells: false,
      });
    } finally {
      await pool.query(
        "UPDATE platform.supply_sources SET sales_stop = NULL, sales_stop_at = NULL, sales_stop_reason = NULL, " +
          "sales_stop_by_account_id = NULL WHERE id = $1",
        [amadeusTest.id],
      );
    }
    expect(((await getTenant(stoppedOta.id)).body as { supplySources: unknown[] }).supplySources[0]).toEqual(
      amadeusTestSource(stoppedConnection.id, true),
    );
  });
});

describe("adminSetSupplyDailyLimit", () => {
  it("[PBE-082 AC1] sets the OTA's limit with a reason: one audit row with before and after, one tenant event after the commit, the version kept, every other OTA's limit untouched; the same value writes nothing", async () => {
    const { tenant } = await provisionedOta();
    const { tenant: other } = await provisionedOta();

    const res = await setLimit(tenant.id, { amount: 250_000, reason: `  ${REASON}  ` });

    expect([res.status, res.body]).toEqual([200, { amount: 250_000 }]);
    expectResponseToMatch("adminSetSupplyDailyLimit", res, { document: "platform" });
    expect(await limitRow(tenant.id)).toEqual({
      supply_daily_limit_minor: "250000",
      version: tenant.version,
    });
    // One value per OTA: the other OTA keeps the owner's default 0, with no audit row and no event of its own.
    expect(await limitRow(other.id)).toEqual({ supply_daily_limit_minor: "0", version: other.version });
    expect((await getTenant(other.id)).body).toMatchObject({ supplyDailyLimit: { amount: 0 } });
    const audit = await auditRowsOf(tenant.id, "tenant.supply_daily_limit_changed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_type: "platform_admin",
      actor_account_id: admin.id,
      target_type: "tenant",
      target_id: tenant.id,
      tenant_key: tenant.key,
      ip_address: ADMIN_IP,
      details: { before: { supplyDailyLimit: 0 }, after: { supplyDailyLimit: 250_000 }, reason: REASON },
    });
    expect(await eventsSoFarAbout(tenant.id)).toEqual([{ v: 1, type: "tenant", id: tenant.id }]);
    // A saved limit shows when the page reads the OTA again.
    expect((await getTenant(tenant.id)).body).toMatchObject({ supplyDailyLimit: { amount: 250_000 } });

    // The same value again: nothing is written or published.
    const again = await setLimit(tenant.id, { amount: 250_000, reason: REASON });
    expect([again.status, again.body]).toEqual([200, { amount: 250_000 }]);
    expect(await auditRowsOf(tenant.id, "tenant.supply_daily_limit_changed")).toHaveLength(1);
    expect(await eventsSoFarAbout(tenant.id)).toEqual([{ v: 1, type: "tenant", id: tenant.id }]);

    // Back to 0, the owner's default, and to the largest limit: each a change of its own.
    for (const amount of [0, MAX_LIMIT]) {
      const next = await setLimit(tenant.id, { amount, reason: REASON });
      expect([next.status, next.body]).toEqual([200, { amount }]);
    }
    expect((await limitRow(tenant.id))?.["supply_daily_limit_minor"]).toBe(String(MAX_LIMIT));
    expect(
      (await auditRowsOf(tenant.id, "tenant.supply_daily_limit_changed")).map((row) => row["details"]),
    ).toEqual([
      { before: { supplyDailyLimit: 0 }, after: { supplyDailyLimit: 250_000 }, reason: REASON },
      { before: { supplyDailyLimit: 250_000 }, after: { supplyDailyLimit: 0 }, reason: REASON },
      { before: { supplyDailyLimit: 0 }, after: { supplyDailyLimit: MAX_LIMIT }, reason: REASON },
    ]);
    expect(await eventsSoFarAbout(tenant.id)).toHaveLength(3);
    expect(await limitRow(other.id)).toEqual({ supply_daily_limit_minor: "0", version: other.version });
    expect(await auditRowsOf(other.id, "tenant.supply_daily_limit_changed")).toEqual([]);
    expect(await eventsSoFarAbout(other.id)).toEqual([]);
  });

  it.each([
    ["a negative amount", { amount: -1, reason: REASON }, "/amount"],
    ["an amount past the largest exact integer", { amount: MAX_LIMIT + 1, reason: REASON }, "/amount"],
    ["an amount with a fraction", { amount: 1.5, reason: REASON }, "/amount"],
    ["an amount as a string", { amount: "100", reason: REASON }, "/amount"],
    ["a null amount", { amount: null, reason: REASON }, "/amount"],
    ["no amount", { reason: REASON }, "/amount"],
    ["no reason", { amount: 100 }, "/reason"],
    ["a reason of only spaces", { amount: 100, reason: "        " }, "/reason"],
    ["a reason of four characters", { amount: 100, reason: "abcd" }, "/reason"],
    ["a member the request does not take", { amount: 100, reason: REASON, currency: "USD" }, "/currency"],
  ])(
    "[PBE-082 AC1] refuses %s with 400 VALIDATION_FAILED and writes and publishes nothing",
    async (_case, body, at) => {
      const { tenant } = await provisionedOta();

      const res = await setLimit(tenant.id, body);

      expect([res.status, errorOf(res).code]).toEqual([400, "VALIDATION_FAILED"]);
      expectResponseToMatch("adminSetSupplyDailyLimit", res, { document: "platform" });
      expect(errorOf(res).fieldErrors?.some((error) => error.path === at)).toBe(true);
      expect(await limitRow(tenant.id)).toEqual({ supply_daily_limit_minor: "0", version: tenant.version });
      expect(await auditRowsOf(tenant.id, "tenant.supply_daily_limit_changed")).toEqual([]);
      expect(await eventsSoFarAbout(tenant.id)).toEqual([]);
    },
  );

  it("[PBE-082 AC1] answers 404 for an OTA that does not exist or that the admin does not see (deleted), writing nothing", async () => {
    const unknown = testId("ten", 82_999);
    const deleted = await insertTenant(pool, {
      status: "deleted",
      deleted_at: new Date("2026-11-20T09:00:00Z"),
    });

    for (const id of [unknown, deleted.id]) {
      const res = await setLimit(id, { amount: 100, reason: REASON });

      expect([res.status, errorOf(res).code], id).toEqual([404, "NOT_FOUND"]);
      expectResponseToMatch("adminSetSupplyDailyLimit", res, { document: "platform" });
      expect(await auditRowsOf(id, "tenant.supply_daily_limit_changed")).toEqual([]);
      expect(await eventsSoFarAbout(id)).toEqual([]);
    }
    expect(await limitRow(deleted.id)).toEqual({ supply_daily_limit_minor: "0", version: deleted.version });
  });
});

describe("adminSetSupplySourceState", () => {
  it("[PBE-082 AC2] switches a Velexis PKFare source on for one OTA in one environment: the first switch creates the OTA's connection, while the other environment and the other OTAs stay off", async () => {
    const { tenant } = await provisionedOta();
    const { tenant: other } = await provisionedOta();

    const res = await setState(tenant.id, pkfareTest.id, { salesEnabled: true, reason: `  ${REASON}  ` });

    expect(res.status).toBe(200);
    expectResponseToMatch("adminSetSupplySourceState", res, { document: "platform" });
    const answer = res.body as Record<string, unknown>;
    expect(answer).toEqual({
      ...offSource(pkfareTest, false),
      salesEnabled: true,
      connectionId: expect.stringMatching(/^sc_[0-9A-HJKMNP-TV-Z]{26}$/),
      connectionStatus: "active",
      // PKFare's global switch is off in `test` (0005), so the source does not sell yet.
      sells: false,
    });
    const pkfareRows = (await connectionsOf(tenant.id)).filter((row) => row["provider"] === "pkfare");
    expect(pkfareRows).toEqual([
      {
        id: answer["connectionId"],
        provider: "pkfare",
        environment: "test",
        credential_source: "velexis",
        supply_source_id: pkfareTest.id,
        sales_enabled: true,
        status: "active",
        version: 1,
      },
    ]);
    expect((await connectionsOf(other.id)).filter((row) => row["provider"] === "pkfare")).toEqual([]);

    const sources = (await getTenant(tenant.id)).body as { supplySources: Array<Record<string, unknown>> };
    expect(sources.supplySources.find((source) => source["id"] === pkfareTest.id)).toEqual(answer);
    expect(sources.supplySources.find((source) => source["id"] === pkfareLive.id)).toEqual(
      offSource(pkfareLive, false),
    );
    expect(
      (
        (await getTenant(other.id)).body as { supplySources: Array<Record<string, unknown>> }
      ).supplySources.find((source) => source["id"] === pkfareTest.id),
    ).toEqual(offSource(pkfareTest, false));

    const audit = await auditRowsOf(tenant.id, "supply_source.tenant_state_changed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_type: "platform_admin",
      actor_account_id: admin.id,
      target_type: "supply_source",
      target_id: pkfareTest.id,
      tenant_key: tenant.key,
      ip_address: ADMIN_IP,
      details: {
        before: { salesEnabled: false },
        after: { salesEnabled: true },
        supplierId: "pkfare",
        environment: "test",
        credentialSource: "velexis",
        connectionId: answer["connectionId"],
        reason: REASON,
      },
    });
    expect(await eventsSoFarAbout(tenant.id)).toEqual([{ v: 1, type: "connection", tenantId: tenant.id }]);
    expect(await auditRowsOf(other.id, "supply_source.tenant_state_changed")).toEqual([]);
    expect(await eventsSoFarAbout(other.id)).toEqual([]);
  });

  it("[PBE-082 AC2] switches the OTA's Amadeus test source off and on again: one audit row and one connection event per change, nothing for the state it already has, and the connection's status and version stay", async () => {
    const { tenant, connection } = await provisionedOta();
    // The same OTA's live connection, and another OTA's test connection on the same Velexis source: the switch is one
    // source of one OTA, so neither changes.
    const live = await insertSupplierConnection(pool, tenant, {
      ...velexisSource(amadeusLiveAccount),
      supply_source_id: amadeusLive.id,
      office_ids: ["NCE1A0956"],
      default_office_id: "NCE1A0956",
      status: "active",
    });
    const { tenant: other, connection: otherConnection } = await provisionedOta();
    const untouched = async (): Promise<void> => {
      expect(await connectionsOf(other.id)).toEqual([
        expect.objectContaining({
          id: otherConnection.id,
          sales_enabled: true,
          status: "active",
          version: 1,
        }),
      ]);
      expect(((await getTenant(other.id)).body as { supplySources: unknown[] }).supplySources[0]).toEqual(
        amadeusTestSource(otherConnection.id, true),
      );
      expect(await auditRowsOf(other.id, "supply_source.tenant_state_changed")).toEqual([]);
      expect(await eventsSoFarAbout(other.id)).toEqual([]);
    };

    const off = await setState(tenant.id, amadeusTest.id, { salesEnabled: false, reason: REASON });

    expect([off.status, off.body]).toEqual([200, amadeusTestSource(connection.id, false)]);
    expectResponseToMatch("adminSetSupplySourceState", off, { document: "platform" });
    expect(await connectionsOf(tenant.id)).toEqual([
      expect.objectContaining({ id: connection.id, sales_enabled: false, status: "active", version: 1 }),
      expect.objectContaining({ id: live.id, sales_enabled: true, status: "active", version: 1 }),
    ]);
    expect(
      (
        (await getTenant(tenant.id)).body as { supplySources: Array<Record<string, unknown>> }
      ).supplySources.find((source) => source["id"] === amadeusLive.id),
    ).toEqual({
      ...offSource(amadeusLive, true),
      salesEnabled: true,
      connectionId: live.id,
      connectionStatus: "active",
      sells: true,
    });
    await untouched();
    expect(await eventsSoFarAbout(tenant.id)).toEqual([{ v: 1, type: "connection", tenantId: tenant.id }]);

    // Off again: nothing is written or published.
    const again = await setState(tenant.id, amadeusTest.id, { salesEnabled: false, reason: REASON });
    expect([again.status, again.body]).toEqual([200, amadeusTestSource(connection.id, false)]);
    expect(await auditRowsOf(tenant.id, "supply_source.tenant_state_changed")).toHaveLength(1);
    expect(await eventsSoFarAbout(tenant.id)).toHaveLength(1);

    const on = await setState(tenant.id, amadeusTest.id, { salesEnabled: true, reason: REASON });
    expect([on.status, on.body]).toEqual([200, amadeusTestSource(connection.id, true)]);
    expect(
      (await auditRowsOf(tenant.id, "supply_source.tenant_state_changed")).map((row) => [
        row["target_id"],
        (row["details"] as Record<string, unknown>)["before"],
        (row["details"] as Record<string, unknown>)["after"],
      ]),
    ).toEqual([
      [amadeusTest.id, { salesEnabled: true }, { salesEnabled: false }],
      [amadeusTest.id, { salesEnabled: false }, { salesEnabled: true }],
    ]);
    expect(await eventsSoFarAbout(tenant.id)).toEqual([
      { v: 1, type: "connection", tenantId: tenant.id },
      { v: 1, type: "connection", tenantId: tenant.id },
    ]);
    expect(await connectionsOf(tenant.id)).toEqual([
      expect.objectContaining({ id: connection.id, sales_enabled: true, status: "active", version: 1 }),
      expect.objectContaining({ id: live.id, sales_enabled: true, status: "active", version: 1 }),
    ]);
    await untouched();
  });

  it("[PBE-082 AC2] keeps a Velexis Amadeus source without the OTA's connection as it is: 409 no_connection to switch it on, nothing to switch it off", async () => {
    const { tenant } = await provisionedOta();

    const on = await setState(tenant.id, amadeusLive.id, { salesEnabled: true, reason: REASON });
    expect([on.status, errorOf(on).code, errorOf(on).details]).toEqual([
      409,
      "CONFLICT",
      { reason: "no_connection" },
    ]);
    expectResponseToMatch("adminSetSupplySourceState", on, { document: "platform" });

    const off = await setState(tenant.id, amadeusLive.id, { salesEnabled: false, reason: REASON });
    expect([off.status, off.body]).toEqual([200, offSource(amadeusLive, true)]);

    expect((await connectionsOf(tenant.id)).map((row) => row["environment"])).toEqual(["test"]);
    expect(await auditRowsOf(tenant.id, "supply_source.tenant_state_changed")).toEqual([]);
    expect(await eventsSoFarAbout(tenant.id)).toEqual([]);
  });

  it("[PBE-082 AC2] answers 409 other_source to switch on a source when the OTA's connection of the supplier and environment is on another source, and nothing to switch it off, writing nothing", async () => {
    const { tenant } = await provisionedOta();
    expect((await setState(tenant.id, pkfareTest.id, { salesEnabled: true, reason: REASON })).status).toBe(
      200,
    );
    const before = await connectionsOf(tenant.id);
    const eventsBefore = await eventsSoFarAbout(tenant.id);

    const res = await setState(tenant.id, pkfareTestOld.id, { salesEnabled: true, reason: REASON });

    expect([res.status, errorOf(res).code, errorOf(res).details]).toEqual([
      409,
      "CONFLICT",
      { reason: "other_source" },
    ]);
    expectResponseToMatch("adminSetSupplySourceState", res, { document: "platform" });
    // The source is already off for the OTA: switching it off is the state it has, so nothing is written, and the
    // OTA's connection on the other source keeps selling.
    const off = await setState(tenant.id, pkfareTestOld.id, { salesEnabled: false, reason: REASON });
    expect([off.status, off.body]).toEqual([200, offSource(pkfareTestOld, false)]);
    expectResponseToMatch("adminSetSupplySourceState", off, { document: "platform" });
    expect(await connectionsOf(tenant.id)).toEqual(before);
    expect(await auditRowsOf(tenant.id, "supply_source.tenant_state_changed")).toHaveLength(1);
    expect(await eventsSoFarAbout(tenant.id)).toEqual(eventsBefore);
  });

  it("[PBE-082 AC2] answers 404 for another OTA's own source, an unknown source, an unknown OTA and an OTA the admin does not see, and 400 for a missing reason, writing and publishing nothing", async () => {
    const { tenant, connection } = await provisionedOta();
    const { tenant: other } = await insertOta(pool);
    const othersOwn = await insertSource(8220, "amadeus", "live", { tenantId: other.id });
    const unknownOta = testId("ten", 82_998);
    const deleted = await insertTenant(pool, {
      status: "deleted",
      deleted_at: new Date("2026-11-20T09:00:00Z"),
    });

    const cases: Array<[Response, number, string]> = [
      [await setState(tenant.id, othersOwn.id, { salesEnabled: true, reason: REASON }), 404, "NOT_FOUND"],
      [
        await setState(tenant.id, testId("ssr", 8299), { salesEnabled: true, reason: REASON }),
        404,
        "NOT_FOUND",
      ],
      [await setState(unknownOta, pkfareTest.id, { salesEnabled: true, reason: REASON }), 404, "NOT_FOUND"],
      [await setState(deleted.id, pkfareTest.id, { salesEnabled: true, reason: REASON }), 404, "NOT_FOUND"],
      [await setState(tenant.id, amadeusTest.id, { salesEnabled: false }), 400, "VALIDATION_FAILED"],
      [
        await setState(tenant.id, amadeusTest.id, { salesEnabled: false, reason: "   " }),
        400,
        "VALIDATION_FAILED",
      ],
      [await setState(tenant.id, amadeusTest.id, { reason: REASON }), 400, "VALIDATION_FAILED"],
      [
        await setState(tenant.id, "sup_0000000000008201", { salesEnabled: false, reason: REASON }),
        400,
        "VALIDATION_FAILED",
      ],
    ];

    for (const [res, status, code] of cases) {
      expect([res.status, errorOf(res).code]).toEqual([status, code]);
      expectResponseToMatch("adminSetSupplySourceState", res, { document: "platform" });
    }
    expect(await connectionsOf(tenant.id)).toEqual([
      expect.objectContaining({ id: connection.id, sales_enabled: true, status: "active", version: 1 }),
    ]);
    expect(await connectionsOf(deleted.id)).toEqual([]);
    for (const id of [tenant.id, other.id, unknownOta, deleted.id]) {
      expect(await auditRowsOf(id, "supply_source.tenant_state_changed")).toEqual([]);
      expect(await eventsSoFarAbout(id)).toEqual([]);
    }
  });
});
