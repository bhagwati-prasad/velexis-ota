// Velexis's supply rules (PBE-089; platform/docs/api-inventory-admin.md §12, data-model.md §4.15; plan §4.3) through
// the HTTP pipeline (createTestApp) on this file's database clone: adminListSupplyRules, adminCreateSupplyRule,
// adminUpdateSupplyRule and adminSetSupplyRuleState, with the checks of steps 3 and 4 (a refused rule writes nothing:
// no rule, no version, no audit row, no event), the reason each write needs, its one audit row with the values before
// and after, its one `supply_rule` invalidation after the commit, the earlier version kept by a change, the `412` of a
// stale `If-Match`, the sources kept as supply sources (a rotated supply id changes nothing a rule matches, and the
// answer shows the id current now), and the privileges that keep the versions append-only and no rule deleted. The
// refusal of every caller who is no platform admin is the auth matrix's (security/auth-matrix.int.test.ts).
//
// Supply sources are written with X-075's builder (`insertSupplySource` of @velexis/testing; the lead's ruling S18), the
// OTAs with the platform builders. The subscriber on `vx:invalidate` keeps only the events that name this file's rules
// (Redis pub/sub is shared with the other test files); a marker event this file publishes closes each window. Admin
// tokens come from the application's TokenService; every answer is checked against the platform document.
import { setTimeout as delay } from "node:timers/promises";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { expectResponseToMatch, insertSupplySource } from "@velexis/testing";
import { Redis } from "ioredis";
import type { Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TokenService } from "../../../src/auth/token.service";
import { PLATFORM_POOL, type PlatformPool } from "../../../src/common/database";
import { IdGenerator } from "../../../src/common/ids";
import { insertAccount, type PlatformRow } from "../../builders/platform-rows";
import { insertOta } from "../../builders/tenants";
import { createTestApp, type TestApp } from "../../support/app";

const SETUP_TIMEOUT_MS = 60_000;
const MARKER_WAIT_MS = 3_000;
const ADMIN_IP = "198.51.100.89";
const REASON = "Summer fares of the PKFare sandbox, agreed with the pilot OTA.";
const CHANGE_REASON = "Lower the summer mark-up after the pilot's first week.";
const SWITCH_REASON = "Checked against the pilot OTA's test bookings.";

let t: TestApp;
let pool: PlatformPool;
let ids: IdGenerator;
let tokens: TokenService;
let admin: PlatformRow<"accounts">;
let subscriber: Redis;
let markerClient: Redis;
/** The rule ids of this file: `observe` answers only the events that name one. */
const own = new Set<string>();
const received: InvalidationEvent[] = [];
const markers = new Map<string, () => void>();

/** Velexis sources of `pkfare` in `test` and `live`, an OTA with its own `test` source, and a second OTA. */
let velexisTest: { sourceId: string; supplyId: string };
let velexisTestOther: { sourceId: string; supplyId: string };
let velexisLive: { sourceId: string; supplyId: string };
let ownTest: { sourceId: string; supplyId: string };
let otaId: string;
let secondOtaId: string;

beforeAll(async () => {
  t = await createTestApp();
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  ids = t.app.get(IdGenerator);
  tokens = t.app.get(TokenService);
  admin = await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true, full_name: "Ines Duarte" });
  velexisTest = await insertSupplySource(pool, {
    supplierId: "pkfare",
    environment: "test",
    credentialSource: "velexis",
  });
  velexisTestOther = await insertSupplySource(pool, {
    supplierId: "amadeus",
    environment: "test",
    credentialSource: "velexis",
  });
  velexisLive = await insertSupplySource(pool, {
    supplierId: "pkfare",
    environment: "live",
    credentialSource: "velexis",
  });
  const owner = await insertAccount(pool);
  const { tenant } = await insertOta(pool, { members: [[owner, "owner"]] });
  otaId = tenant.id;
  ownTest = await insertSupplySource(pool, {
    supplierId: "pkfare",
    environment: "test",
    credentialSource: "tenant",
    tenantId: otaId,
  });
  const secondOwner = await insertAccount(pool);
  secondOtaId = (await insertOta(pool, { members: [[secondOwner, "owner"]] })).tenant.id;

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
    if (event["type"] === "supply_rule") {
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

// ---- Events, requests and rows ---------------------------------------------------------------------------------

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

/**
 * Runs `send` between two markers and answers its response and the `supply_rule` events about this file's rules. The
 * event of a new rule may arrive before its answer names the id, so every `supply_rule` event is kept and filtered
 * once the answer is in.
 */
async function observe(
  send: () => Promise<Response>,
): Promise<{ res: Response; published: InvalidationEvent[] }> {
  await settle();
  const from = received.length;
  const res = await send();
  const id = (res.body as { id?: unknown }).id;
  if (typeof id === "string") {
    own.add(id);
  }
  await settle();
  return {
    res,
    published: received.slice(from).filter((event) => "id" in event && own.has(event.id)),
  };
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { token } = await tokens.sign({
    aud: "platform_admin",
    sub: admin.id,
    sid: ids.new("asn"),
    ev: true,
    amr: ["pwd", "otp"],
    mfa_at: Math.floor(t.clock.now().getTime() / 1000),
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

/** A valid post-action rule of `test` on the Velexis source `velexisTest`, for every OTA. */
function aRule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    environment: "test",
    hook: "post-action",
    conditions: { supplyIds: [velexisTest.supplyId], carriers: ["LX"], travelDateFrom: "2027-05-01" },
    effect: { adjust_price: { percentage: "2.5" } },
    priority: 100,
    activeFrom: "2027-04-01T00:00:00Z",
    activeUntil: null,
    tenantIds: null,
    reason: REASON,
    ...overrides,
  };
}

async function create(body: Record<string, unknown>): Promise<Response> {
  return t.http
    .post("/v1/admin/supply-rules")
    .set(await adminHeaders())
    .send(body);
}

async function update(ruleId: string, ifMatch: string, body: Record<string, unknown>): Promise<Response> {
  const { environment: _environment, ...content } = body;
  return t.http
    .put(`/v1/admin/supply-rules/${ruleId}`)
    .set(await adminHeaders())
    .set("If-Match", ifMatch)
    .send(content);
}

async function switchRule(ruleId: string, body: Record<string, unknown>): Promise<Response> {
  return t.http
    .post(`/v1/admin/supply-rules/${ruleId}/state`)
    .set(await adminHeaders())
    .send(body);
}

function fieldErrorsOf(res: Response): Array<[string, string]> {
  const { error } = res.body as {
    error: { code: string; fieldErrors?: Array<{ path: string; code: string }> };
  };
  expect(error.code).toBe("VALIDATION_FAILED");
  return (error.fieldErrors ?? []).map((each) => [each.path, each.code]);
}

/** Rows of the four tables and the rules' audit rows, to prove that a refused request writes nothing. */
async function counts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<Record<string, number>>(
    "SELECT (SELECT count(*)::int FROM platform.supply_rules) AS rules, " +
      "(SELECT count(*)::int FROM platform.supply_rule_versions) AS versions, " +
      "(SELECT count(*)::int FROM platform.supply_rule_sources) AS sources, " +
      "(SELECT count(*)::int FROM platform.supply_rule_tenants) AS tenants, " +
      "(SELECT count(*)::int FROM platform.platform_audit_log WHERE target_type = 'supply_rule') AS audit",
  );
  return rows[0] ?? {};
}

async function auditRows(ruleId: string): Promise<Array<PlatformRow<"platform_audit_log">>> {
  const { rows } = await pool.query<PlatformRow<"platform_audit_log">>(
    "SELECT * FROM platform.platform_audit_log WHERE target_id = $1 ORDER BY id",
    [ruleId],
  );
  return rows;
}

interface RuleAnswer {
  id: string;
  version: number;
  state: string;
  conditions: Record<string, unknown>;
  effect: Record<string, unknown>;
  tenantIds: string[] | null;
  updatedBy: unknown;
  versions: Array<{ version: number; reason: string; effect: Record<string, unknown>; changedBy: unknown }>;
}

// ---- Tests -----------------------------------------------------------------------------------------------------

describe("adminCreateSupplyRule: the checks of steps 3 and 4 refuse a rule and write nothing", () => {
  const refusals: ReadonlyArray<[string, () => Record<string, unknown>, Array<[string, string]>]> = [
    // Closed schemas (step 3): an unknown field, hook or effect.
    [
      "an unknown condition field",
      () => aRule({ conditions: { minNet: "10" } }),
      [["/conditions/minNet", "additionalProperties"]],
    ],
    [
      "an unknown effect",
      () => aRule({ effect: { raise_price: {} } }),
      [["/effect/raise_price", "additionalProperties"]],
    ],
    ["an unknown hook", () => aRule({ hook: "pre-merge" }), [["/hook", "enum"]]],
    // The service (step 3): one effect that fits its hook, the bounds, the order.
    [
      "a second effect",
      () => aRule({ effect: { adjust_price: { percentage: "2.5" }, block_carrier: {} } }),
      [["/effect", "one_effect"]],
    ],
    ["no effect", () => aRule({ effect: {} }), [["/effect", "one_effect"]]],
    [
      "an effect that does not fit its hook (a price change at post-merge)",
      () => aRule({ hook: "post-merge" }),
      [["/effect/adjust_price", "effect_hook"]],
    ],
    [
      "block_carrier without carriers",
      () => aRule({ conditions: { supplyIds: [velexisTest.supplyId] }, effect: { block_carrier: {} } }),
      [["/conditions/carriers", "carriers_required"]],
    ],
    [
      "a percentage and an amount",
      () => aRule({ effect: { adjust_price: { percentage: "2", amount: "5", currency: "EUR" } } }),
      [["/effect/adjust_price", "percentage_or_amount"]],
    ],
    [
      "a percentage above 1000",
      () => aRule({ effect: { adjust_price: { percentage: "1000.0001" } } }),
      [["/effect/adjust_price/percentage", "out_of_bounds"]],
    ],
    ["a priority above 100000", () => aRule({ priority: 100_001 }), [["/priority", "out_of_bounds"]]],
    [
      "a share above 100",
      () => aRule({ hook: "post-merge", effect: { set_share: { percent: 101 } } }),
      [["/effect/set_share/percent", "out_of_bounds"]],
    ],
    [
      "a deadline under 1000 ms",
      () => aRule({ hook: "pre-action", effect: { set_deadline: { milliseconds: 999 } } }),
      [["/effect/set_deadline/milliseconds", "out_of_bounds"]],
    ],
    [
      "days out of order",
      () =>
        aRule({
          conditions: {
            supplyIds: [velexisTest.supplyId],
            minDaysBeforeDeparture: 30,
            maxDaysBeforeDeparture: 7,
          },
        }),
      [["/conditions/maxDaysBeforeDeparture", "order"]],
    ],
    [
      "a window out of order",
      () => aRule({ activeFrom: "2027-05-01T00:00:00Z", activeUntil: "2027-04-01T00:00:00Z" }),
      [["/activeUntil", "order"]],
    ],
    // Ownership (step 4): every source a Velexis source of the rule's environment, every named OTA one that exists.
    [
      "a source of an OTA's own account",
      () => aRule({ conditions: { supplyIds: [ownTest.supplyId] } }),
      [["/conditions/supplyIds/0", "own_source"]],
    ],
    [
      "a source of the other environment",
      () => aRule({ conditions: { supplyIds: [velexisTest.supplyId, velexisLive.supplyId] } }),
      [["/conditions/supplyIds/1", "other_environment"]],
    ],
    [
      "a preferred source of the other environment",
      () =>
        aRule({
          hook: "post-merge",
          effect: { prefer_source: { supplyId: velexisLive.supplyId, minimumSaving: "10", currency: "EUR" } },
        }),
      [["/effect/prefer_source/supplyId", "other_environment"]],
    ],
    [
      "an unknown supply id",
      () => aRule({ conditions: { supplyIds: ["sup_0000000000000000"] } }),
      [["/conditions/supplyIds/0", "unknown"]],
    ],
    [
      "an unknown OTA",
      () => aRule({ tenantIds: [otaId, "ten_01JA2Z7Q4M9R2T6V0X3Z8B1D5F"] }),
      [["/tenantIds/1", "unknown"]],
    ],
    ["no reason", () => aRule({ reason: undefined }), [["/reason", "required"]]],
  ];

  it.each(refusals)(
    "[PBE-089 AC1] refuses %s with 400 VALIDATION_FAILED and writes nothing",
    async (_name, body, expected) => {
      const before = await counts();
      const { res, published } = await observe(() => create(body()));

      expect(res.status).toBe(400);
      expectResponseToMatch("adminCreateSupplyRule", res, { document: "platform" });
      expect(fieldErrorsOf(res)).toEqual(expected);
      expect(await counts()).toEqual(before);
      expect(published).toEqual([]);
    },
  );

  it("[PBE-089 AC1] refuses a supply id that is no longer current: the API takes current supply ids only", async () => {
    const source = await insertSupplySource(pool, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "velexis",
    });
    const rotated = await t.http
      .post(`/v1/admin/supply-sources/${source.sourceId}/rotate-supply-id`)
      .set(await adminHeaders());
    expect(rotated.status).toBe(200);
    const before = await counts();

    const res = await create(aRule({ conditions: { supplyIds: [source.supplyId] } }));

    expect(res.status).toBe(400);
    expect(fieldErrorsOf(res)).toEqual([["/conditions/supplyIds/0", "not_current"]]);
    expect(await counts()).toEqual(before);
  });
});

describe("adminCreateSupplyRule, adminUpdateSupplyRule and adminSetSupplyRuleState", () => {
  it("[PBE-089 AC2] creates a rule switched off at version 1, with one audit row and exactly one event after the commit", async () => {
    const { res, published } = await observe(() => create(aRule({ tenantIds: [otaId] })));

    expect(res.status).toBe(201);
    expectResponseToMatch("adminCreateSupplyRule", res, { document: "platform" });
    const rule = res.body as RuleAnswer;
    expect(rule.id).toMatch(/^rul_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(res.headers["etag"]).toBe('"1"');
    expect([rule.state, rule.version, rule.tenantIds]).toEqual(["off", 1, [otaId]]);
    expect(rule.conditions).toEqual({
      supplyIds: [velexisTest.supplyId],
      carriers: ["LX"],
      travelDateFrom: "2027-05-01",
    });
    expect(rule.versions.map((version) => [version.version, version.reason])).toEqual([[1, REASON]]);
    expect(published).toEqual([{ v: 1, type: "supply_rule", id: rule.id }]);

    const audit = await auditRows(rule.id);
    expect(audit.map((row) => [row.action, row.target_type, row.actor_type, row.actor_account_id])).toEqual([
      ["supply_rule.created", "supply_rule", "platform_admin", admin.id],
    ]);
    expect(audit[0]?.details).toMatchObject({
      environment: "test",
      reason: REASON,
      after: { state: "off", version: 1, hook: "post-action", tenantIds: [otaId] },
    });
    expect((audit[0]?.details as Record<string, unknown>)["before"]).toBeUndefined();

    // The rule keeps its source as a supply_sources row, and the OTA as a row of its version.
    const { rows: sources } = await pool.query(
      "SELECT version, role, supply_source_id FROM platform.supply_rule_sources WHERE supply_rule_id = $1",
      [rule.id],
    );
    expect(sources).toEqual([{ version: 1, role: "condition", supply_source_id: velexisTest.sourceId }]);
    const { rows: stored } = await pool.query(
      "SELECT environment, state, all_tenants, conditions FROM platform.supply_rules WHERE id = $1",
      [rule.id],
    );
    expect(stored).toEqual([
      {
        environment: "test",
        state: "off",
        all_tenants: false,
        conditions: { carriers: ["LX"], travelDateFrom: "2027-05-01" },
      },
    ]);
  });

  it("[PBE-089 AC2] changes a rule with If-Match: the next version, the earlier one kept, one audit row with before and after, one event; a stale version answers 412 and writes nothing", async () => {
    const created = (await create(aRule())).body as RuleAnswer;
    own.add(created.id);
    const changed = aRule({
      effect: { adjust_price: { percentage: "1.5" } },
      tenantIds: [otaId, secondOtaId],
      reason: CHANGE_REASON,
    });

    const { res, published } = await observe(() => update(created.id, '"1"', changed));

    expect(res.status).toBe(200);
    expectResponseToMatch("adminUpdateSupplyRule", res, { document: "platform" });
    expect(res.headers["etag"]).toBe('"2"');
    const rule = res.body as RuleAnswer;
    expect([rule.version, rule.state, rule.effect]).toEqual([
      2,
      "off",
      { adjust_price: { percentage: "1.5" } },
    ]);
    expect([...(rule.tenantIds ?? [])].sort()).toEqual([otaId, secondOtaId].sort());
    // The earlier version is kept as it was, newest first.
    expect(rule.versions.map((version) => [version.version, version.reason, version.effect])).toEqual([
      [2, CHANGE_REASON, { adjust_price: { percentage: "1.5" } }],
      [1, REASON, { adjust_price: { percentage: "2.5" } }],
    ]);
    expect(published).toEqual([{ v: 1, type: "supply_rule", id: created.id }]);
    const audit = await auditRows(created.id);
    expect(audit.map((row) => row.action)).toEqual(["supply_rule.created", "supply_rule.updated"]);
    expect(audit[1]?.details).toMatchObject({
      environment: "test",
      reason: CHANGE_REASON,
      before: { version: 1, effect: { adjust_price: { percentage: "2.5" } }, tenantIds: null },
      after: { version: 2, effect: { adjust_price: { percentage: "1.5" } } },
    });

    // A stale version: 412, nothing written, no event.
    const before = await counts();
    const stale = await observe(() => update(created.id, '"1"', aRule({ priority: 5 })));
    expect(stale.res.status).toBe(412);
    expectResponseToMatch("adminUpdateSupplyRule", stale.res, { document: "platform" });
    expect(await counts()).toEqual(before);
    expect(stale.published).toEqual([]);

    // A change is checked as a create is, for the rule's own environment.
    const otherEnvironment = await update(
      created.id,
      '"2"',
      aRule({ conditions: { supplyIds: [velexisLive.supplyId] } }),
    );
    expect(otherEnvironment.status).toBe(400);
    expect(fieldErrorsOf(otherEnvironment)).toEqual([["/conditions/supplyIds/0", "other_environment"]]);
    expect(await counts()).toEqual(before);

    // A change needs its own reason.
    const noReason = await observe(() => update(created.id, '"2"', aRule({ reason: undefined })));
    expect(noReason.res.status).toBe(400);
    expect(fieldErrorsOf(noReason.res)).toEqual([["/reason", "required"]]);
    expect(noReason.published).toEqual([]);
    expect(await counts()).toEqual(before);

    const missing = await update(ids.new("rul"), '"1"', aRule());
    expect(missing.status).toBe(404);
  });

  it("[PBE-089 AC2] switches a rule on and off with a reason: no new version, one audit row and one event each; the current state writes nothing", async () => {
    const created = (await create(aRule())).body as RuleAnswer;
    own.add(created.id);

    const on = await observe(() => switchRule(created.id, { state: "on", reason: SWITCH_REASON }));
    expect(on.res.status).toBe(200);
    expectResponseToMatch("adminSetSupplyRuleState", on.res, { document: "platform" });
    expect([(on.res.body as RuleAnswer).state, (on.res.body as RuleAnswer).version]).toEqual(["on", 1]);
    expect(on.published).toEqual([{ v: 1, type: "supply_rule", id: created.id }]);
    const audit = await auditRows(created.id);
    expect(audit.map((row) => row.action)).toEqual(["supply_rule.created", "supply_rule.state_changed"]);
    expect(audit[1]?.details).toEqual({
      environment: "test",
      reason: SWITCH_REASON,
      before: { state: "off" },
      after: { state: "on" },
    });

    const again = await observe(() => switchRule(created.id, { state: "on", reason: SWITCH_REASON }));
    expect(again.res.status).toBe(200);
    expect(again.published).toEqual([]);
    expect(await auditRows(created.id)).toHaveLength(2);

    const noReason = await observe(() => switchRule(created.id, { state: "off" }));
    expect(noReason.res.status).toBe(400);
    expect(fieldErrorsOf(noReason.res)).toEqual([["/reason", "required"]]);
    expect(noReason.published).toEqual([]);
    expect(await auditRows(created.id)).toHaveLength(2);

    const missing = await switchRule(ids.new("rul"), { state: "off", reason: SWITCH_REASON });
    expect(missing.status).toBe(404);
  });

  it("[PBE-089 AC2] lists every rule with its versions, and keeps a rule's sources: a rotated supply id changes nothing it matches, and the answer shows the current id", async () => {
    const preferring = (
      await create(
        aRule({
          hook: "post-merge",
          conditions: { supplyIds: [velexisTest.supplyId, velexisTestOther.supplyId] },
          effect: {
            prefer_source: { supplyId: velexisTestOther.supplyId, minimumSaving: "10", currency: "EUR" },
          },
        }),
      )
    ).body as RuleAnswer;
    own.add(preferring.id);
    expect(preferring.effect).toEqual({
      prefer_source: { supplyId: velexisTestOther.supplyId, minimumSaving: "10", currency: "EUR" },
    });

    const rotated = await t.http
      .post(`/v1/admin/supply-sources/${velexisTestOther.sourceId}/rotate-supply-id`)
      .set(await adminHeaders());
    expect(rotated.status).toBe(200);
    const newId = (rotated.body as { supplyId: string }).supplyId;
    expect(newId).not.toBe(velexisTestOther.supplyId);

    const list = await t.http.get("/v1/admin/supply-rules").set(await adminHeaders());
    expect(list.status).toBe(200);
    expectResponseToMatch("adminListSupplyRules", list, { document: "platform" });
    const listed = (list.body as { data: RuleAnswer[] }).data.find((rule) => rule.id === preferring.id);
    expect(listed?.conditions["supplyIds"]).toEqual([velexisTest.supplyId, newId].sort());
    expect(listed?.effect).toEqual({
      prefer_source: { supplyId: newId, minimumSaving: "10", currency: "EUR" },
    });
    const { rows } = await pool.query(
      "SELECT role, supply_source_id FROM platform.supply_rule_sources WHERE supply_rule_id = $1 ORDER BY role, supply_source_id",
      [preferring.id],
    );
    expect(rows).toEqual(
      [
        { role: "condition", supply_source_id: velexisTest.sourceId },
        { role: "condition", supply_source_id: velexisTestOther.sourceId },
        { role: "preferred", supply_source_id: velexisTestOther.sourceId },
      ].sort((a, b) => (a.role + a.supply_source_id).localeCompare(b.role + b.supply_source_id)),
    );
    // Ordered by id, each with every version.
    const listedIds = (list.body as { data: RuleAnswer[] }).data.map((rule) => rule.id);
    expect(listedIds).toEqual([...listedIds].sort());
  });

  it("[PBE-089 AC2] deletes no rule and changes no version: the platform role may not", async () => {
    const created = (await create(aRule())).body as RuleAnswer;
    own.add(created.id);
    await expect(
      pool.query("DELETE FROM platform.supply_rules WHERE id = $1", [created.id]),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      pool.query("UPDATE platform.supply_rule_versions SET priority = 1 WHERE supply_rule_id = $1", [
        created.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      pool.query("DELETE FROM platform.supply_rule_sources WHERE supply_rule_id = $1", [created.id]),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
