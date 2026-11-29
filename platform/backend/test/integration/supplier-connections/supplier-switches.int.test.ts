// The global supplier switch and the stop of a Velexis source (PBE-081; platform/docs/api-inventory-admin.md §11,
// ADR-0030 item 2, PADR-0020 items 1, 9 and 10, multi-supplier plan §4.4) through the HTTP pipeline (createTestApp) on
// this file's database clone: adminListSuppliers, adminSetSupplierState and adminSetSupplySourceStop, with the reason
// each write needs, its audit row and its invalidation after the commit; the one stop function of SupplySourceStops
// called outside the controller, as the wallet watch (PBE-087) and a balance refusal (X-066) call it; where each
// control takes effect (the rule "a supply source sells in an environment" of supply-selling.ts, read through the
// owner's `getOnboarding` item `supply_test`); and that neither write touches a connection's status, so `disabled`
// stays the emergency stop.
//
// Every test writes suppliers of its own (a random id of the `suppliers_id_ck` pattern, both environments on), so
// it never switches Amadeus or PKFare, and the subscriber on `vx:invalidate` keeps only the events that name this
// file's suppliers and sources (Redis pub/sub is shared with the other test files). Admin and portal tokens come from
// the application's TokenService; every answer is checked against the platform document.
import { randomBytes, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { expectResponseToMatch } from "@velexis/testing";
import { Redis } from "ioredis";
import type { Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TokenService } from "../../../src/auth/token.service";
import { PLATFORM_POOL, type PlatformPool } from "../../../src/common/database";
import { IdGenerator } from "../../../src/common/ids";
import type { OnboardingChecklist } from "../../../src/provisioning/onboarding.service";
import { SupplySourceStops } from "../../../src/supplier-connections/supply-source-stops";
import {
  insertAccount,
  insertAmadeusAccount,
  insertRow,
  insertSupplierConnection,
  PLACEHOLDER_KEK_ID,
  testId,
  type PlatformRow,
} from "../../builders/platform-rows";
import { insertOta } from "../../builders/tenants";
import { createTestApp, type TestApp } from "../../support/app";

/** The database clone, the Nest module graph and the Ajv validators take seconds on a loaded runner. */
const SETUP_TIMEOUT_MS = 60_000;
/** How long a marker may take to come back on `vx:invalidate`. */
const MARKER_WAIT_MS = 3_000;
const ADMIN_IP = "198.51.100.81";
const PERSON_IP = "203.0.113.81";
const REASON = "PKFare sandbox verified; open it for the pilot OTA.";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A placeholder ciphertext of a supplier account: never an envelope, never answered. */
const PARTNER_KEY_CIPHERTEXT = Buffer.from("pbe081-partner-key-ciphertext", "utf8");

let t: TestApp;
let pool: PlatformPool;
let ids: IdGenerator;
let tokens: TokenService;
let admin: PlatformRow<"accounts">;
let subscriber: Redis;
let markerClient: Redis;
/** The supplier ids and source ids of this file: only events that name one are kept. */
const own = new Set<string>();
const received: InvalidationEvent[] = [];
const markers = new Map<string, () => void>();

beforeAll(async () => {
  t = await createTestApp();
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  ids = t.app.get(IdGenerator);
  tokens = t.app.get(TokenService);
  admin = await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true, full_name: "Ines Duarte" });
  subscriber = new Redis(t.redis.url, { lazyConnect: true });
  markerClient = new Redis(t.redis.url, { lazyConnect: true });
  subscriber.on("message", (channel: string, message: string) => {
    if (channel !== INVALIDATION_CHANNEL) {
      return;
    }
    const event = JSON.parse(message) as Record<string, unknown>;
    const marker = typeof event["id"] === "string" ? markers.get(event["id"]) : undefined;
    if (event["type"] === "tenant" && marker !== undefined) {
      marker();
      return;
    }
    const named = [event["supplierId"], event["id"]].some(
      (value) => typeof value === "string" && own.has(value),
    );
    if (named) {
      received.push(event as unknown as InvalidationEvent);
    }
  });
  await subscriber.connect();
  await markerClient.connect();
  await subscriber.subscribe(INVALIDATION_CHANNEL);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await subscriber?.quit();
  await markerClient?.quit();
  await t?.close();
}, SETUP_TIMEOUT_MS);

// ---- Events ----------------------------------------------------------------------------------------------------

/** Resolves once every event published before the call has arrived: a marker published now comes after them. */
async function settle(): Promise<void> {
  const id = ids.new("ten");
  const arrived = new Promise<void>((resolve) => markers.set(id, resolve));
  try {
    await markerClient.publish(INVALIDATION_CHANNEL, JSON.stringify({ v: 1, type: "tenant", id }));
    const outcome = await Promise.race([
      arrived.then(() => "arrived" as const),
      delay(MARKER_WAIT_MS, "late" as const, { ref: false }),
    ]);
    if (outcome === "late") {
      throw new Error(`the marker did not come back within ${MARKER_WAIT_MS} ms`);
    }
  } finally {
    markers.delete(id);
  }
}

/** Runs `send` between two markers and answers its response and the events about this file's rows it published. */
async function observe<T>(send: () => Promise<T>): Promise<{ result: T; published: InvalidationEvent[] }> {
  await settle();
  const from = received.length;
  const result = await send();
  await settle();
  return { result, published: received.slice(from) };
}

// ---- Arrangement -----------------------------------------------------------------------------------------------

/** The headers of an admin token for `accountId` (this file's platform admin unless given). */
async function adminHeaders(accountId: string = admin.id): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "platform_admin",
    sub: accountId,
    sid: ids.new("asn"),
    ev: true,
    amr: ["pwd", "otp"],
    mfa_at: Math.floor(t.clock.now().getTime() / 1000),
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

async function portalHeaders(accountId: string): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "portal",
    sub: accountId,
    sid: ids.new("asn"),
    ev: true,
    amr: ["pwd"],
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(PERSON_IP) };
}

/** A supplier of this test, switched on in both environments. */
async function supplier(): Promise<string> {
  const id = `s${randomBytes(6).toString("hex")}`;
  own.add(id);
  await insertRow(pool, "suppliers", { id, name: `Supplier ${id}` });
  for (const environment of ["test", "live"] as const) {
    await insertRow(pool, "supplier_environments", { supplier_id: id, environment, sales_enabled: true });
  }
  return id;
}

/** A supply id of the `supply_source_ids` pattern. */
function supplyId(): string {
  return `sup_${Array.from({ length: 16 }, () => CROCKFORD[randomInt(32)]).join("")}`;
}

/** A supply source of `supplierId` with its current supply id: a Velexis one, or the own one of `tenantId`. */
async function source(
  supplierId: string,
  options: { readonly environment?: "test" | "live"; readonly tenantId?: string } = {},
): Promise<{ readonly id: string; readonly supplyId: string }> {
  const id = ids.new("ssr");
  own.add(id);
  await insertRow(pool, "supply_sources", {
    id,
    supplier_id: supplierId,
    environment: options.environment ?? "test",
    credential_source: options.tenantId === undefined ? "velexis" : "tenant",
    tenant_id: options.tenantId ?? null,
  });
  const current = supplyId();
  await insertRow(pool, "supply_source_ids", { supply_id: current, supply_source_id: id });
  return { id, supplyId: current };
}

/** An active OTA with its owner and a connection of `supplierId` in `test` on `sourceId` (Velexis's, or its own). */
async function otaOn(
  supplierId: string,
  sourceId: string | "own",
  status: "active" | "disabled" = "active",
): Promise<{ readonly tenantId: string; readonly owner: string; readonly connectionId: string }> {
  const owner = await insertAccount(pool);
  const { tenant } = await insertOta(pool, {
    tenant: { status: "active", activated_at: t.clock.now() },
    members: [[owner, "owner"]],
  });
  const ownSource = sourceId === "own" ? (await source(supplierId, { tenantId: tenant.id })).id : sourceId;
  const connection = await insertSupplierConnection(pool, tenant, {
    id: ids.new("sc"),
    provider: supplierId,
    environment: "test",
    status,
    office_ids: [],
    default_office_id: null,
    supply_source_id: ownSource,
    ...(sourceId === "own"
      ? {}
      : {
          credential_source: "velexis",
          base_url: null,
          client_id: null,
          client_secret_ciphertext: null,
          encryption_key_id: null,
        }),
  });
  return { tenantId: tenant.id, owner: owner.id, connectionId: connection.id };
}

/** Whether the owner of `tenantId` sees `supply_test` done: a supply source of the OTA sells in `test`. */
async function sells(ota: { readonly tenantId: string; readonly owner: string }): Promise<boolean> {
  const res = await t.http.get(`/v1/tenants/${ota.tenantId}/onboarding`).set(await portalHeaders(ota.owner));
  expect(res.status).toBe(200);
  const found = (res.body as OnboardingChecklist).items.find((each) => each.id === "supply_test");
  if (found === undefined) {
    throw new Error("the checklist has no supply_test item");
  }
  return found.done;
}

// ---- Requests --------------------------------------------------------------------------------------------------

async function setState(
  supplierId: string,
  environment: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return t.http
    .post(`/v1/admin/suppliers/${supplierId}/environments/${environment}/state`)
    .set(await adminHeaders())
    .send(body);
}

async function setStop(sourceId: string, body: Record<string, unknown>): Promise<Response> {
  return t.http
    .post(`/v1/admin/supply-sources/${sourceId}/stop`)
    .set(await adminHeaders())
    .send(body);
}

async function listSuppliers(): Promise<Response> {
  return t.http.get("/v1/admin/suppliers").set(await adminHeaders());
}

function errorOf(res: Response): {
  code: string;
  details: Record<string, unknown> | undefined;
  paths: string[];
} {
  const { error } = res.body as {
    error: { code: string; details?: Record<string, unknown>; fieldErrors?: Array<{ path: string }> };
  };
  return {
    code: error.code,
    details: error.details,
    paths: (error.fieldErrors ?? []).map((each) => each.path),
  };
}

/** The supplier `supplierId` of an `adminListSuppliers` answer. */
function listed(res: Response, supplierId: string): Record<string, unknown> & { sources: unknown[] } {
  const found = (
    res.body as { data: Array<Record<string, unknown> & { id: string; sources: unknown[] }> }
  ).data.find((each) => each.id === supplierId);
  if (found === undefined) {
    throw new Error(`adminListSuppliers does not list ${supplierId}`);
  }
  return found;
}

// ---- Reads of the database -------------------------------------------------------------------------------------

async function auditRows(targetId: string): Promise<Array<PlatformRow<"platform_audit_log">>> {
  const { rows } = await pool.query<PlatformRow<"platform_audit_log">>(
    "SELECT * FROM platform.platform_audit_log WHERE target_id = $1 ORDER BY id",
    [targetId],
  );
  return rows;
}

async function stateOf(
  supplierId: string,
  environment: string,
): Promise<{ sales_enabled: boolean; version: number }> {
  const { rows } = await pool.query<{ sales_enabled: boolean; version: number }>(
    "SELECT sales_enabled, version FROM platform.supplier_environments WHERE supplier_id = $1 AND environment = $2",
    [supplierId, environment],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`no state of ${supplierId} in ${environment}`);
  }
  return row;
}

async function stopOf(sourceId: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<Record<string, unknown>>(
    "SELECT sales_stop, sales_stop_at, sales_stop_reason, sales_stop_by_account_id, version FROM platform.supply_sources WHERE id = $1",
    [sourceId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`no source ${sourceId}`);
  }
  return row;
}

async function connectionOf(
  connectionId: string,
): Promise<{ status: string; version: number; sales_enabled: boolean }> {
  const { rows } = await pool.query<{ status: string; version: number; sales_enabled: boolean }>(
    "SELECT status, version, sales_enabled FROM platform.supplier_connections WHERE id = $1",
    [connectionId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`no connection ${connectionId}`);
  }
  return row;
}

// ---- Tests -----------------------------------------------------------------------------------------------------

describe("a reason of 5 to 500 characters, or nothing is written", () => {
  it("[PBE-081 AC1] refuses a state change without a valid reason with 400 VALIDATION_FAILED and writes nothing", async () => {
    const supplierId = await supplier();

    for (const body of [
      { salesEnabled: false },
      { salesEnabled: false, reason: "four" },
      { salesEnabled: false, reason: "     \t  " },
      { salesEnabled: false, reason: "x".repeat(501) },
    ]) {
      const { result: res, published } = await observe(() => setState(supplierId, "test", body));

      expect(res.status).toBe(400);
      expectResponseToMatch("adminSetSupplierState", res, { document: "platform" });
      expect([errorOf(res).code, errorOf(res).paths]).toEqual(["VALIDATION_FAILED", ["/reason"]]);
      expect(published).toEqual([]);
    }
    expect(await stateOf(supplierId, "test")).toEqual({ sales_enabled: true, version: 1 });
    expect(await auditRows(supplierId)).toEqual([]);
  });

  it("[PBE-081 AC1] refuses a stop without a valid reason with 400 VALIDATION_FAILED and writes nothing", async () => {
    const velexis = await source(await supplier());
    const before = await stopOf(velexis.id);

    for (const body of [
      { stopped: true },
      { stopped: true, reason: "four" },
      { stopped: true, reason: "      " },
      { stopped: true, reason: "x".repeat(501) },
    ]) {
      const { result: res, published } = await observe(() => setStop(velexis.id, body));

      expect(res.status).toBe(400);
      expectResponseToMatch("adminSetSupplySourceStop", res, { document: "platform" });
      expect([errorOf(res).code, errorOf(res).paths]).toEqual(["VALIDATION_FAILED", ["/reason"]]);
      expect(published).toEqual([]);
    }
    expect(await stopOf(velexis.id)).toEqual(before);
    expect(await auditRows(velexis.id)).toEqual([]);
  });
});

describe("adminSetSupplierState: the global switch of a supplier in one environment", () => {
  it("[PBE-081 AC2] switches one environment, with one audit row holding the trimmed reason and one supplier event after the commit", async () => {
    const supplierId = await supplier();

    const { result: res, published } = await observe(() =>
      setState(supplierId, "test", { salesEnabled: false, reason: `  ${REASON}  ` }),
    );

    expect(res.status).toBe(200);
    expectResponseToMatch("adminSetSupplierState", res, { document: "platform" });
    const body = res.body as {
      id: string;
      environments: Array<{ environment: string; salesEnabled: boolean }>;
    };
    expect([body.id, body.environments.map((each) => [each.environment, each.salesEnabled])]).toEqual([
      supplierId,
      [
        ["test", false],
        ["live", true],
      ],
    ]);
    expect(published).toEqual([{ v: 1, type: "supplier", supplierId, environment: "test" }]);
    expect(await stateOf(supplierId, "test")).toEqual({ sales_enabled: false, version: 2 });
    expect(await stateOf(supplierId, "live")).toEqual({ sales_enabled: true, version: 1 });
    const rows = await auditRows(supplierId);
    expect(rows.map((row) => [row.action, row.target_type, row.actor_type, row.actor_account_id])).toEqual([
      ["supplier.state_changed", "supplier", "platform_admin", admin.id],
    ]);
    expect(rows[0]?.details).toEqual({
      environment: "test",
      reason: REASON,
      before: { salesEnabled: true },
      after: { salesEnabled: false },
    });

    // On again: a second row and a second event.
    const again = await observe(() => setState(supplierId, "test", { salesEnabled: true, reason: REASON }));
    expect(again.result.status).toBe(200);
    expect(again.published).toEqual([{ v: 1, type: "supplier", supplierId, environment: "test" }]);
    expect((await auditRows(supplierId)).map((row) => row.details)).toEqual([
      expect.objectContaining({ after: { salesEnabled: false } }),
      expect.objectContaining({ after: { salesEnabled: true } }),
    ]);
  });

  it("writes and publishes nothing for the state the supplier already has", async () => {
    const supplierId = await supplier();

    const { result: res, published } = await observe(() =>
      setState(supplierId, "live", { salesEnabled: true, reason: REASON }),
    );

    expect(res.status).toBe(200);
    expectResponseToMatch("adminSetSupplierState", res, { document: "platform" });
    expect(published).toEqual([]);
    expect(await stateOf(supplierId, "live")).toEqual({ sales_enabled: true, version: 1 });
    expect(await auditRows(supplierId)).toEqual([]);
  });

  it("answers 404 for a supplier the platform does not know and 400 for a value that is no supplier id", async () => {
    const unknown = await setState(`s${randomBytes(6).toString("hex")}`, "test", {
      salesEnabled: false,
      reason: REASON,
    });
    const invalid = await setState("Not-A-Supplier", "test", { salesEnabled: false, reason: REASON });
    const environment = await setState(await supplier(), "staging", { salesEnabled: false, reason: REASON });

    expect([unknown.status, errorOf(unknown).code]).toEqual([404, "NOT_FOUND"]);
    expect([invalid.status, errorOf(invalid).code]).toEqual([400, "VALIDATION_FAILED"]);
    expect([environment.status, errorOf(environment).code]).toEqual([400, "VALIDATION_FAILED"]);
    expectResponseToMatch("adminSetSupplierState", unknown, { document: "platform" });
  });

  it("[PBE-081 AC2] switched off, a supplier stops selling in that environment for every OTA, their own accounts included, and on again sells", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);
    const onVelexis = await otaOn(supplierId, velexis.id);
    const ownAccount = await otaOn(supplierId, "own");
    const otherSupplier = await otaOn(await supplier(), "own");
    expect([await sells(onVelexis), await sells(ownAccount), await sells(otherSupplier)]).toEqual([
      true,
      true,
      true,
    ]);

    expect((await setState(supplierId, "test", { salesEnabled: false, reason: REASON })).status).toBe(200);
    expect([await sells(onVelexis), await sells(ownAccount), await sells(otherSupplier)]).toEqual([
      false,
      false,
      true,
    ]);

    // Live is another environment: switching it off leaves test alone.
    expect((await setState(supplierId, "test", { salesEnabled: true, reason: REASON })).status).toBe(200);
    expect((await setState(supplierId, "live", { salesEnabled: false, reason: REASON })).status).toBe(200);
    expect([await sells(onVelexis), await sells(ownAccount), await sells(otherSupplier)]).toEqual([
      true,
      true,
      true,
    ]);
  });
});

describe("adminSetSupplySourceStop: the stop of one Velexis source for every OTA", () => {
  it("[PBE-081 AC2] sets a staff stop with one audit row holding the reason and one supply_source event, and lifts it the same way", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);

    const stop = await observe(() => setStop(velexis.id, { stopped: true, reason: `  ${REASON}` }));

    expect(stop.result.status).toBe(200);
    expectResponseToMatch("adminSetSupplySourceStop", stop.result, { document: "platform" });
    expect(stop.result.body).toEqual({
      id: velexis.id,
      environment: "test",
      accountId: null,
      supplyId: velexis.supplyId,
      stop: {
        setBy: "staff",
        setByAccount: { accountId: admin.id, fullName: "Ines Duarte" },
        setAt: t.clock.now().toISOString(),
        reason: REASON,
      },
    });
    expect(stop.published).toEqual([{ v: 1, type: "supply_source", id: velexis.id }]);
    expect(await stopOf(velexis.id)).toMatchObject({
      sales_stop: "staff",
      sales_stop_reason: REASON,
      sales_stop_by_account_id: admin.id,
      version: 2,
    });

    const lift = await observe(() =>
      setStop(velexis.id, { stopped: false, reason: "Fault fixed; resume the sales." }),
    );

    expect([lift.result.status, (lift.result.body as { stop: unknown }).stop]).toEqual([200, null]);
    expect(lift.published).toEqual([{ v: 1, type: "supply_source", id: velexis.id }]);
    const rows = await auditRows(velexis.id);
    expect(rows.map((row) => [row.action, row.target_type, row.actor_type, row.actor_account_id])).toEqual([
      ["supply_source.stop_changed", "supply_source", "platform_admin", admin.id],
      ["supply_source.stop_changed", "supply_source", "platform_admin", admin.id],
    ]);
    expect(rows.map((row) => row.details)).toEqual([
      { supplierId, environment: "test", reason: REASON, before: { stop: null }, after: { stop: "staff" } },
      {
        supplierId,
        environment: "test",
        reason: "Fault fixed; resume the sales.",
        before: { stop: "staff" },
        after: { stop: null },
      },
    ]);
  });

  it("writes and publishes nothing for a lift without a stop or a second staff stop", async () => {
    const velexis = await source(await supplier());

    const lift = await observe(() => setStop(velexis.id, { stopped: false, reason: REASON }));
    expect([lift.result.status, lift.published]).toEqual([200, []]);
    expect((await setStop(velexis.id, { stopped: true, reason: REASON })).status).toBe(200);
    const again = await observe(() =>
      setStop(velexis.id, { stopped: true, reason: "Another reason, same stop." }),
    );

    expect([again.result.status, again.published]).toEqual([200, []]);
    expect((again.result.body as { stop: { reason: string } }).stop.reason).toBe(REASON);
    expect(await auditRows(velexis.id)).toHaveLength(1);
  });

  it("[PBE-081 AC2] a stopped source stops selling for every OTA it supplies, and only for them; lifted, it sells again", async () => {
    const supplierId = await supplier();
    const stopped = await source(supplierId);
    const other = await source(supplierId);
    const first = await otaOn(supplierId, stopped.id);
    const second = await otaOn(supplierId, stopped.id);
    const onOther = await otaOn(supplierId, other.id);
    const ownAccount = await otaOn(supplierId, "own");

    expect((await setStop(stopped.id, { stopped: true, reason: REASON })).status).toBe(200);
    expect([await sells(first), await sells(second), await sells(onOther), await sells(ownAccount)]).toEqual([
      false,
      false,
      true,
      true,
    ]);

    expect((await setStop(stopped.id, { stopped: false, reason: REASON })).status).toBe(200);
    expect([await sells(first), await sells(second), await sells(onOther), await sells(ownAccount)]).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("answers 404 for an unknown source and 409 own_source for an OTA's own, writing nothing", async () => {
    const supplierId = await supplier();
    const ownAccount = await otaOn(supplierId, "own");
    const { rows } = await pool.query<{ supply_source_id: string }>(
      "SELECT supply_source_id FROM platform.supplier_connections WHERE id = $1",
      [ownAccount.connectionId],
    );
    const ownSource = rows[0]?.supply_source_id ?? "";

    const unknown = await setStop(ids.new("ssr"), { stopped: true, reason: REASON });
    const refused = await observe(() => setStop(ownSource, { stopped: true, reason: REASON }));

    expect([unknown.status, errorOf(unknown).code]).toEqual([404, "NOT_FOUND"]);
    expect([refused.result.status, errorOf(refused.result).code, errorOf(refused.result).details]).toEqual([
      409,
      "CONFLICT",
      { reason: "own_source" },
    ]);
    expectResponseToMatch("adminSetSupplySourceStop", refused.result, { document: "platform" });
    expect(refused.published).toEqual([]);
    expect((await stopOf(ownSource))["sales_stop"]).toBeNull();
    expect(await auditRows(ownSource)).toEqual([]);
  });
});

describe("the one stop function, outside the controller (the wallet watch and a balance refusal)", () => {
  const watch = { type: "system", kind: "wallet_watch", label: "supplier.wallet_watch" } as const;
  const refusal = { type: "system", kind: "balance_refusal", label: "supply.balance_refused" } as const;

  it("[PBE-081 AC3] adminListSuppliers shows a wallet watch's stop with who set it, and staff lift it", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);
    const stops = t.app.get(SupplySourceStops);

    const set = await observe(() =>
      stops.change(velexis.id, { stopped: true, reason: "The wallet's balance is under the floor." }, watch),
    );
    expect([set.result.changed, set.published]).toEqual([
      true,
      [{ v: 1, type: "supply_source", id: velexis.id }],
    ]);

    const list = await listSuppliers();
    expect(list.status).toBe(200);
    expectResponseToMatch("adminListSuppliers", list, { document: "platform" });
    expect(listed(list, supplierId).sources).toEqual([
      {
        id: velexis.id,
        environment: "test",
        accountId: null,
        supplyId: velexis.supplyId,
        stop: {
          setBy: "wallet_watch",
          setByAccount: null,
          setAt: t.clock.now().toISOString(),
          reason: "The wallet's balance is under the floor.",
        },
      },
    ]);

    const lift = await observe(() =>
      setStop(velexis.id, { stopped: false, reason: "Topped up; checked the balance." }),
    );
    expect([lift.result.status, (lift.result.body as { stop: unknown }).stop, lift.published]).toEqual([
      200,
      null,
      [{ v: 1, type: "supply_source", id: velexis.id }],
    ]);
    const rows = await auditRows(velexis.id);
    expect(rows.map((row) => [row.actor_type, row.actor_account_id, row.actor_label, row.details])).toEqual([
      [
        "system",
        null,
        "supplier.wallet_watch",
        {
          supplierId,
          environment: "test",
          reason: "The wallet's balance is under the floor.",
          before: { stop: null },
          after: { stop: "wallet_watch" },
        },
      ],
      [
        "platform_admin",
        admin.id,
        expect.any(String),
        {
          supplierId,
          environment: "test",
          reason: "Topped up; checked the balance.",
          before: { stop: "wallet_watch" },
          after: { stop: null },
        },
      ],
    ]);
  });

  it("[PBE-081 AC3] a staff stop takes the place of the watch's, and the watch then lifts nothing; a balance refusal's stop waits for staff", async () => {
    const stops = t.app.get(SupplySourceStops);
    const watched = await source(await supplier());
    const refused = await source(await supplier());

    expect(
      (await stops.change(watched.id, { stopped: true, reason: "Under the floor." }, watch)).changed,
    ).toBe(true);
    expect((await setStop(watched.id, { stopped: true, reason: REASON })).body).toMatchObject({
      stop: { setBy: "staff", reason: REASON },
    });
    const watchLift = await observe(() =>
      stops.change(watched.id, { stopped: false, reason: "Above the floor." }, watch),
    );
    expect([watchLift.result.changed, watchLift.result.source.sales_stop, watchLift.published]).toEqual([
      false,
      "staff",
      [],
    ]);

    expect(
      (await stops.change(refused.id, { stopped: true, reason: "Ticketing refused: balance." }, refusal))
        .changed,
    ).toBe(true);
    const second = await stops.change(refused.id, { stopped: true, reason: "Refused again." }, refusal);
    const notByWatch = await stops.change(refused.id, { stopped: false, reason: "Above the floor." }, watch);
    expect([second.changed, notByWatch.changed, notByWatch.source.sales_stop]).toEqual([
      false,
      false,
      "balance_refusal",
    ]);
    const lift = await setStop(refused.id, { stopped: false, reason: "Balance restored with PKFare." });
    expect([lift.status, (lift.body as { stop: unknown }).stop]).toEqual([200, null]);
    expect((await auditRows(refused.id)).map((row) => row.actor_type)).toEqual(["system", "platform_admin"]);
  });
});

describe("disabled stays the emergency stop (PADR-0020 item 10)", () => {
  it("[PBE-081 AC2] neither write changes a connection's status, and a disabled connection serves nothing whatever they say", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);
    const disabled = await otaOn(supplierId, velexis.id, "disabled");
    const active = await otaOn(supplierId, velexis.id);
    const before = [await connectionOf(disabled.connectionId), await connectionOf(active.connectionId)];
    expect([await sells(disabled), await sells(active)]).toEqual([false, true]);

    for (const [send, sold] of [
      [() => setState(supplierId, "test", { salesEnabled: false, reason: REASON }), false],
      [() => setState(supplierId, "test", { salesEnabled: true, reason: REASON }), true],
      [() => setStop(velexis.id, { stopped: true, reason: REASON }), false],
      [() => setStop(velexis.id, { stopped: false, reason: REASON }), true],
    ] as const) {
      expect((await send()).status).toBe(200);
      expect([await sells(disabled), await sells(active)]).toEqual([false, sold]);
      expect([await connectionOf(disabled.connectionId), await connectionOf(active.connectionId)]).toEqual(
        before,
      );
    }
    expect(before[0]).toMatchObject({ status: "disabled", sales_enabled: true });
  });
});

describe("adminListSuppliers", () => {
  it("[PBE-081 AC3] lists every supplier with its state and its Velexis sources, never its own sources, a key or a balance", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);
    const live = await source(supplierId, { environment: "live" });
    const account = await insertRow(pool, "supplier_accounts", {
      id: ids.new("sac"),
      supplier_id: supplierId,
      environment: "test",
      host: "http://127.0.0.1:4910",
      partner_id: `partner-${randomBytes(4).toString("hex")}`,
      partner_key_ciphertext: PARTNER_KEY_CIPHERTEXT,
      encryption_key_id: PLACEHOLDER_KEK_ID,
      status: "active",
      wallet_currency: "USD",
      wallet_floor: "1234.56",
      wallet_warning_level: "6543.21",
      supply_source_id: velexis.id,
    });
    await otaOn(supplierId, "own");
    expect((await setState(supplierId, "live", { salesEnabled: false, reason: REASON })).status).toBe(200);
    const amadeus = await insertAmadeusAccount(pool, { id: testId("ama", randomInt(1_000_000)) });

    const res = await listSuppliers();

    expect(res.status).toBe(200);
    expectResponseToMatch("adminListSuppliers", res, { document: "platform" });
    const entry = listed(res, supplierId);
    expect(entry).toEqual({
      id: supplierId,
      name: `Supplier ${supplierId}`,
      environments: [
        { environment: "test", salesEnabled: true, updatedAt: expect.any(String) },
        { environment: "live", salesEnabled: false, updatedAt: t.clock.now().toISOString() },
      ],
      sources: [
        {
          id: velexis.id,
          environment: "test",
          accountId: account.id,
          supplyId: velexis.supplyId,
          stop: null,
        },
        { id: live.id, environment: "live", accountId: null, supplyId: live.supplyId, stop: null },
      ],
    });
    const ids_ = (res.body as { data: Array<{ id: string }> }).data.map((each) => each.id);
    expect(ids_).toEqual([...ids_].sort());
    expect(ids_).toEqual(expect.arrayContaining(["amadeus", "pkfare", supplierId]));
    const text = JSON.stringify(res.body);
    for (const secret of [
      account.partner_id,
      PARTNER_KEY_CIPHERTEXT.toString("utf8"),
      PARTNER_KEY_CIPHERTEXT.toString("base64"),
      "1234.56",
      "6543.21",
      amadeus.client_id,
    ]) {
      expect([secret, text.includes(String(secret))]).toEqual([secret, false]);
    }
  });

  it("[PBE-081 AC4] refuses a portal caller, and an admin token of an account that is no platform admin, on all three operations", async () => {
    const supplierId = await supplier();
    const velexis = await source(supplierId);
    const owner = await insertAccount(pool);
    // An admin-audience token of an account that is not (or no longer) a platform admin: the guard re-reads the account.
    const notAdmin = await insertAccount(pool, { is_platform_admin: false, mfa_enabled: true });

    for (const headers of [await portalHeaders(owner.id), await adminHeaders(notAdmin.id)]) {
      const answers = await Promise.all([
        t.http.get("/v1/admin/suppliers").set(headers),
        t.http
          .post(`/v1/admin/suppliers/${supplierId}/environments/test/state`)
          .set(headers)
          .send({ salesEnabled: false, reason: REASON }),
        t.http
          .post(`/v1/admin/supply-sources/${velexis.id}/stop`)
          .set(headers)
          .send({ stopped: true, reason: REASON }),
      ]);

      expect(answers.map((res) => [res.status, errorOf(res).code])).toEqual([
        [401, "UNAUTHENTICATED"],
        [401, "UNAUTHENTICATED"],
        [401, "UNAUTHENTICATED"],
      ]);
    }
    expect(await stateOf(supplierId, "test")).toEqual({ sales_enabled: true, version: 1 });
    expect((await stopOf(velexis.id))["sales_stop"]).toBeNull();
    expect([...(await auditRows(supplierId)), ...(await auditRows(velexis.id))]).toEqual([]);
  });
});
