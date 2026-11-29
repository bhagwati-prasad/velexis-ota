// The supply ids of the platform admin end to end (PBE-080; platform/docs/api-inventory-admin.md §10, ADR-0030 items
// 3, 9, 11 and 15, PADR-0020 items 5 and 8, multi-supplier plan §4.4 "Id"): the API (createTestApp) on this file's
// database clone takes `adminCreateAmadeusAccount`, `adminRotateSupplyId` and `adminResolveSupplyId`, and the worker's
// module graph (WorkerModule, as dist/worker.js builds it, with the API's FakeClock) gives the verifier of the OTA's
// own Amadeus credentials (AmadeusCredentialsVerifier), whose `apply` runs here in a transaction of this file, as the
// `credentials.verify` job runs it. The worker also verifies the new account against the Amadeus stub of
// @velexis/testing, started in this process.
//
// The API's SupplyIdGenerator is a scripted one: it answers the ids a test queues, then fresh ones of the real
// generator, so a test can draw an id the table already holds. Every `supply_source` invalidation the API publishes is
// kept, from Redis. Admin and portal tokens come from the application's TokenService, for accounts written with the
// builders.
import { randomUUID } from "node:crypto";
import { Test, type TestingModule } from "@nestjs/testing";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { expectResponseToMatch } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TokenService } from "../../../src/auth/token.service";
import { Clock } from "../../../src/common/clock";
import { PLATFORM_DB, PLATFORM_POOL, type PlatformDb, type PlatformPool } from "../../../src/common/database";
import { SupplyIdGenerator, type SupplyId } from "../../../src/common/ids";
import { JobSchedulerRegistry } from "../../../src/common/queues/scheduler.registry";
import { runInTransaction } from "../../../src/common/redis/invalidation.publisher";
import { createProcessLogger, PLATFORM_PROCESSES } from "../../../src/config";
import { AmadeusCredentialsVerifier } from "../../../src/supplier-connections/amadeus-credentials.verifier";
import { SUPPLY_ID_DRAWS } from "../../../src/supplier-connections/supply-sources.service";
import { WorkerModule } from "../../../src/worker.module";
import {
  insertAccount,
  insertRow,
  insertSupplierConnection,
  insertTenant,
  testId,
  velexisSource,
} from "../../builders/platform-rows";
import { createTestApp, LogSink, type TestApp } from "../../support/app";

const SETUP_TIMEOUT_MS = 60_000;
const FAMILY = testId("asn", 80);
const ADMIN_IP = "203.0.113.80";
const SOURCE_ID = /^ssr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUPPLY_ID = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

/** The API's supply id generator: the queued ids first, then fresh ones of the real generator. */
class ScriptedSupplyIds extends SupplyIdGenerator {
  readonly queued: SupplyId[] = [];
  readonly drawn: SupplyId[] = [];

  override draw(): SupplyId {
    const id = this.queued.shift() ?? super.draw();
    this.drawn.push(id);
    return id;
  }
}

const scripted = new ScriptedSupplyIds();
let t: TestApp;
let pool: PlatformPool;
let stub: AmadeusStub;
let worker: TestingModule;
let subscriber: Redis;
let admin: string;
/** The `supply_source` invalidations received, by source id, in order. */
const published: string[] = [];
const workerLogs = new LogSink();

beforeAll(async () => {
  stub = await startAmadeusStub();
  t = await createTestApp({ overrides: [{ provide: SupplyIdGenerator, useValue: scripted }] });
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  const logger = createProcessLogger(PLATFORM_PROCESSES.worker, t.config, workerLogs);
  worker = await Test.createTestingModule({ imports: [WorkerModule.forRoot(t.config, logger)] })
    .overrideProvider(Clock)
    .useValue(t.clock)
    .overrideProvider(JobSchedulerRegistry)
    .useValue({})
    .compile();
  await worker.init();
  admin = (await insertAccount(pool, { is_platform_admin: true, mfa_enabled: true })).id;

  subscriber = new Redis(t.redis.url, { lazyConnect: true });
  subscriber.on("message", (_channel: string, message: string) => {
    const event = JSON.parse(message) as InvalidationEvent;
    if (event.type === "supply_source") {
      published.push(event.id);
    }
  });
  await subscriber.connect();
  await subscriber.subscribe(INVALIDATION_CHANNEL);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await subscriber?.quit();
  await worker?.close();
  await t?.close();
  await stub?.stop();
}, SETUP_TIMEOUT_MS);

const nowSeconds = (): number => Math.floor(t.clock.now().getTime() / 1000);

/** The headers of an admin call: a `platform_admin` token with a TOTP step-up now. */
async function adminHeaders(): Promise<Record<string, string>> {
  const { token } = await t.app.get(TokenService).sign({
    aud: "platform_admin",
    sub: admin,
    sid: FAMILY,
    ev: true,
    amr: ["pwd", "otp"],
    mfa_at: nowSeconds(),
  });
  return { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) };
}

const rotate = async (sourceId: string) =>
  t.http.post(`/v1/admin/supply-sources/${sourceId}/rotate-supply-id`).set(await adminHeaders());
const resolveId = async (supplyId: string) =>
  t.http.get(`/v1/admin/supply-ids/${supplyId}`).set(await adminHeaders());

const errorCode = (res: { body: unknown }): string | undefined =>
  (res.body as { error?: { code?: string } }).error?.code;

type Row = Record<string, unknown>;
const rowsOf = async (text: string, values: unknown[] = []): Promise<Row[]> =>
  (await pool.query(text, values)).rows as Row[];

/** The audit rows of `action` on the source `sourceId`, oldest first. */
const auditRows = (action: string, sourceId: string): Promise<Row[]> =>
  rowsOf(
    "SELECT actor_type, actor_account_id, action, target_type, target_id, tenant_id, details " +
      "FROM platform.platform_audit_log WHERE action = $1 AND target_id = $2 ORDER BY created_at, id",
    [action, sourceId],
  );

/** Every supply id of the source, newest first, as stored. */
const idsOf = (sourceId: string): Promise<Row[]> =>
  rowsOf(
    "SELECT supply_id, issued_at, retired_at FROM platform.supply_source_ids WHERE supply_source_id = $1 " +
      "ORDER BY issued_at DESC, retired_at IS NULL DESC, supply_id DESC",
    [sourceId],
  );

/** Waits until `count` `supply_source` invalidations of `sourceId` arrived, then a little more for a late extra one. */
async function publishedFor(sourceId: string, count: number): Promise<number> {
  await vi.waitFor(
    () => expect(published.filter((id) => id === sourceId).length).toBeGreaterThanOrEqual(count),
    {
      timeout: 5_000,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  return published.filter((id) => id === sourceId).length;
}

/** The Velexis test account the first test creates through the admin operation, and its source. */
let velexis: { accountId: string; sourceId: string; firstSupplyId: string };

describe("a new Velexis Amadeus account", () => {
  it("[PBE-080 AC3] gets its velexis source of amadeus and the source's first supply id in the transaction that inserts it", async () => {
    const res = await t.http
      .post("/v1/admin/amadeus-accounts")
      .set(await adminHeaders())
      .send({
        name: "Velexis test",
        environment: "test",
        baseUrl: stub.url,
        clientId: "velexis-test-client",
        clientSecret: `stub-secret-${randomUUID()}`,
      });
    expect(res.status).toBe(201);
    const accountId = (res.body as { id: string }).id;
    const [row] = await rowsOf(
      "SELECT a.supply_source_id, a.created_at, a.xmin::text AS account_xid, s.supplier_id, s.environment, " +
        "s.credential_source, s.tenant_id, s.created_at AS source_created_at, s.xmin::text AS source_xid, " +
        "i.supply_id, i.issued_at, i.retired_at, i.xmin::text AS id_xid " +
        "FROM platform.amadeus_accounts a JOIN platform.supply_sources s ON s.id = a.supply_source_id " +
        "JOIN platform.supply_source_ids i ON i.supply_source_id = s.id WHERE a.id = $1",
      [accountId],
    );
    expect(row).toMatchObject({
      supply_source_id: expect.stringMatching(SOURCE_ID),
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
      supply_id: expect.stringMatching(SUPPLY_ID),
      retired_at: null,
    });
    // One transaction wrote the account, its source and the id (the account's update to its source included).
    expect(row?.["source_xid"]).toBe(row?.["account_xid"]);
    expect(row?.["id_xid"]).toBe(row?.["account_xid"]);
    expect(row?.["issued_at"]).toEqual(row?.["created_at"]);
    expect(row?.["source_created_at"]).toEqual(row?.["created_at"]);
    expect(await idsOf(row?.["supply_source_id"] as string)).toHaveLength(1);
    velexis = {
      accountId,
      sourceId: row?.["supply_source_id"] as string,
      firstSupplyId: row?.["supply_id"] as string,
    };
  });
});

describe("adminRotateSupplyId and adminResolveSupplyId", () => {
  it("[PBE-080 AC2] gives the source a new current id and keeps the old one with its dates, with one audit row and one supply_source event", async () => {
    const rotatedAt = t.clock.advance(60_000);
    const res = await rotate(velexis.sourceId);
    expect(res.status).toBe(200);
    expectResponseToMatch("adminRotateSupplyId", res, { document: "platform" });
    const body = res.body as {
      id: string;
      supplyId: string;
      tenant: unknown;
      supplyIds: Array<{ supplyId: string; issuedAt: string; retiredAt: string | null }>;
    };
    expect(body.supplyId).toMatch(SUPPLY_ID);
    expect(body.supplyId).not.toBe(velexis.firstSupplyId);
    expect(body).toMatchObject({
      id: velexis.sourceId,
      supplierId: "amadeus",
      environment: "test",
      credentialSource: "velexis",
      tenant: null,
    });
    expect(body.supplyIds).toEqual([
      { supplyId: body.supplyId, issuedAt: rotatedAt.toISOString(), retiredAt: null },
      { supplyId: velexis.firstSupplyId, issuedAt: expect.any(String), retiredAt: rotatedAt.toISOString() },
    ]);
    expect(await idsOf(velexis.sourceId)).toEqual([
      { supply_id: body.supplyId, issued_at: rotatedAt, retired_at: null },
      { supply_id: velexis.firstSupplyId, issued_at: expect.any(Date), retired_at: rotatedAt },
    ]);
    expect(await auditRows("supply_source.supply_id_rotated", velexis.sourceId)).toEqual([
      {
        actor_type: "platform_admin",
        actor_account_id: admin,
        action: "supply_source.supply_id_rotated",
        target_type: "supply_source",
        target_id: velexis.sourceId,
        tenant_id: null,
        details: {
          supplierId: "amadeus",
          environment: "test",
          credentialSource: "velexis",
          before: { supplyId: velexis.firstSupplyId },
          after: { supplyId: body.supplyId },
        },
      },
    ]);
    expect(await publishedFor(velexis.sourceId, 1)).toBe(1);
  });

  it("[PBE-080 AC2] resolves both ids to the same source after a rotation, and audits every answer", async () => {
    const [current] = await idsOf(velexis.sourceId);
    const currentId = current?.["supply_id"] as string;
    const before = await auditRows("supply_source.supply_id_resolved", velexis.sourceId);
    const old = await resolveId(velexis.firstSupplyId);
    const now = await resolveId(currentId);
    for (const res of [old, now]) {
      expect(res.status).toBe(200);
      expectResponseToMatch("adminResolveSupplyId", res, { document: "platform" });
    }
    expect(old.body).toMatchObject({
      supplyId: velexis.firstSupplyId,
      current: false,
      retiredAt: expect.any(String),
      source: { id: velexis.sourceId, supplyId: currentId, credentialSource: "velexis", tenant: null },
    });
    expect(now.body).toMatchObject({
      supplyId: currentId,
      current: true,
      retiredAt: null,
      source: { id: velexis.sourceId, supplyId: currentId },
    });
    const after = await auditRows("supply_source.supply_id_resolved", velexis.sourceId);
    expect(after.slice(before.length)).toEqual(
      [
        [velexis.firstSupplyId, false],
        [currentId, true],
      ].map(([supplyId, isCurrent]) => ({
        actor_type: "platform_admin",
        actor_account_id: admin,
        action: "supply_source.supply_id_resolved",
        target_type: "supply_source",
        target_id: velexis.sourceId,
        tenant_id: null,
        details: {
          supplyId,
          current: isCurrent,
          supplierId: "amadeus",
          environment: "test",
          credentialSource: "velexis",
        },
      })),
    );
    // A look-up publishes nothing.
    expect(await publishedFor(velexis.sourceId, 1)).toBe(1);
  });

  it("[PBE-080 AC1, AC2] draws again an id the table holds, a retired one included, so the old id is never issued again", async () => {
    const [current] = await idsOf(velexis.sourceId);
    const currentId = current?.["supply_id"] as string;
    // Another source's id too: an id is unique across sources.
    const other = await insertRow(pool, "supply_sources", {
      id: testId("ssr", 8090),
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
    });
    const otherId = "sup_0000000000008090";
    await insertRow(pool, "supply_source_ids", { supply_id: otherId, supply_source_id: other.id });
    const fresh = "sup_7K2M9Q4W8X3T6P1N" as SupplyId;
    scripted.queued.push(
      velexis.firstSupplyId as SupplyId,
      currentId as SupplyId,
      otherId as SupplyId,
      fresh,
    );
    const drawnBefore = scripted.drawn.length;
    t.clock.advance(60_000);
    const res = await rotate(velexis.sourceId);
    expect(res.status).toBe(200);
    expect((res.body as { supplyId: string }).supplyId).toBe(fresh);
    expect(scripted.drawn.slice(drawnBefore)).toEqual([velexis.firstSupplyId, currentId, otherId, fresh]);
    // Each id once, in the whole table, and the source has its three.
    expect(
      await rowsOf(
        "SELECT supply_id, count(*)::int AS n FROM platform.supply_source_ids GROUP BY supply_id HAVING count(*) > 1",
      ),
    ).toEqual([]);
    expect((await idsOf(velexis.sourceId)).map((entry) => entry["supply_id"])).toEqual([
      fresh,
      currentId,
      velexis.firstSupplyId,
    ]);
    expect(
      await rowsOf("SELECT supply_source_id FROM platform.supply_source_ids WHERE supply_id = $1", [otherId]),
    ).toEqual([{ supply_source_id: other.id }]);
    expect(await publishedFor(velexis.sourceId, 2)).toBe(2);
  });

  it("[PBE-080 AC1] gives up after SUPPLY_ID_DRAWS ids in use, and then changes, audits and publishes nothing", async () => {
    const ids = await idsOf(velexis.sourceId);
    const audited = await auditRows("supply_source.supply_id_rotated", velexis.sourceId);
    for (let draw = 0; draw < SUPPLY_ID_DRAWS; draw += 1) {
      scripted.queued.push(velexis.firstSupplyId as SupplyId);
    }
    t.clock.advance(60_000);
    const res = await rotate(velexis.sourceId);
    expect([res.status, errorCode(res)]).toEqual([500, "INTERNAL_ERROR"]);
    expect(scripted.queued).toEqual([]);
    expect(await idsOf(velexis.sourceId)).toEqual(ids);
    expect(await auditRows("supply_source.supply_id_rotated", velexis.sourceId)).toEqual(audited);
    expect(await publishedFor(velexis.sourceId, 2)).toBe(2);
  });

  it("[PBE-080] answers 404 for a source or an id that does not exist, and writes no audit row", async () => {
    const unknownSource = testId("ssr", 8099);
    const unknownId = "sup_ZZZZZZZZZZZZZZZZ";
    const rotated = await rotate(unknownSource);
    const resolved = await resolveId(unknownId);
    expect([rotated.status, errorCode(rotated)]).toEqual([404, "NOT_FOUND"]);
    expect([resolved.status, errorCode(resolved)]).toEqual([404, "NOT_FOUND"]);
    expect(
      await rowsOf(
        "SELECT count(*)::int AS rows FROM platform.platform_audit_log WHERE target_id = $1 " +
          "OR details->>'supplyId' = $2",
        [unknownSource, unknownId],
      ),
    ).toEqual([{ rows: 0 }]);
  });

  it("[PBE-080] answers 400 for a value that is not a source id or not a supply id", async () => {
    for (const res of [
      await rotate(velexis.firstSupplyId),
      await rotate(velexis.sourceId.toLowerCase()),
      await resolveId(velexis.sourceId),
      await resolveId("sup_7k2m9q4w8x3t6p1n"),
      await resolveId("sup_7K2M9Q4W8X3T6P1"),
    ]) {
      expect([res.status, errorCode(res)]).toEqual([400, "VALIDATION_FAILED"]);
    }
  });

  it("[PBE-080 AC4] refuses a caller who is not a platform admin", async () => {
    const portalAccount = (await insertAccount(pool, { mfa_enabled: true })).id;
    const { token } = await t.app.get(TokenService).sign({
      aud: "portal",
      sub: portalAccount,
      sid: FAMILY,
      ev: true,
      amr: ["pwd", "otp"],
      mfa_at: nowSeconds(),
    });
    const ids = await idsOf(velexis.sourceId);
    for (const headers of [
      { Authorization: `Bearer ${token}`, ...t.bffHeaders(ADMIN_IP) },
      t.bffHeaders(ADMIN_IP),
    ]) {
      const rotated = await t.http
        .post(`/v1/admin/supply-sources/${velexis.sourceId}/rotate-supply-id`)
        .set(headers);
      const resolved = await t.http.get(`/v1/admin/supply-ids/${velexis.firstSupplyId}`).set(headers);
      expect([rotated.status, errorCode(rotated)]).toEqual([401, "UNAUTHENTICATED"]);
      expect([resolved.status, errorCode(resolved)]).toEqual([401, "UNAUTHENTICATED"]);
    }
    expect(await idsOf(velexis.sourceId)).toEqual(ids);
  });
});

describe("an own connection that the verifier applies", () => {
  /** The verifier's apply of own test credentials for `tenantId`, in a transaction of this file. */
  let submissions = 0;
  async function applyOwn(tenantId: string, clientId: string): Promise<void> {
    const verifier = worker.get(AmadeusCredentialsVerifier, { strict: false });
    const db = worker.get<PlatformDb>(PLATFORM_DB, { strict: false });
    await runInTransaction(db, (trx) =>
      verifier.apply(trx, {
        submissionId: testId("crs", 8000 + (submissions += 1)),
        tenantId,
        kind: "amadeus",
        environment: "test",
        publicData: {
          clientId,
          officeIds: ["NCE1B0801"],
          defaultOfficeId: "NCE1B0801",
          queuingOfficeId: "NCE1B0801",
          ownerOfficeId: "NCE1B0801",
        },
        secrets: { secret: `own-secret-${randomUUID()}` },
        attempt: 1,
        lastAttempt: false,
        result: { baseUrl: stub.url },
        submittedByAccountId: null,
        now: t.clock.now(),
      }),
    );
  }

  /** The tenant's test connection with its source and the source's ids, and the transactions that wrote them. */
  const ownOf = async (tenantId: string): Promise<Row[]> =>
    rowsOf(
      "SELECT c.id, c.credential_source, c.amadeus_account_id, c.supply_source_id, c.xmin::text AS connection_xid, " +
        "s.supplier_id, s.environment, s.credential_source AS source_credential_source, s.tenant_id, " +
        "s.xmin::text AS source_xid, i.supply_id, i.retired_at, i.xmin::text AS id_xid " +
        "FROM platform.supplier_connections c JOIN platform.supply_sources s ON s.id = c.supply_source_id " +
        "JOIN platform.supply_source_ids i ON i.supply_source_id = s.id " +
        "WHERE c.tenant_id = $1 AND c.environment = 'test'",
      [tenantId],
    );

  it("[PBE-080 AC3] gives a velexis connection switched to own credentials its OTA's own source and first id, in the apply's transaction", async () => {
    const tenant = await insertTenant(pool, { status: "active" });
    const connection = await insertSupplierConnection(pool, tenant, {
      ...velexisSource({ id: velexis.accountId, environment: "test" }),
      supply_source_id: velexis.sourceId,
      status: "active",
    });
    await applyOwn(tenant.id, "ota-own-client-1");
    const rows = await ownOf(tenant.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: connection.id,
      credential_source: "tenant",
      amadeus_account_id: null,
      supply_source_id: expect.stringMatching(SOURCE_ID),
      supplier_id: "amadeus",
      environment: "test",
      source_credential_source: "tenant",
      tenant_id: tenant.id,
      supply_id: expect.stringMatching(SUPPLY_ID),
      retired_at: null,
    });
    expect(rows[0]?.["supply_source_id"]).not.toBe(velexis.sourceId);
    expect(rows[0]?.["source_xid"]).toBe(rows[0]?.["connection_xid"]);
    expect(rows[0]?.["id_xid"]).toBe(rows[0]?.["connection_xid"]);

    // New credentials of the same OTA keep its own source and id.
    await applyOwn(tenant.id, "ota-own-client-2");
    const again = await ownOf(tenant.id);
    expect(again).toEqual([
      expect.objectContaining({
        supply_source_id: rows[0]?.["supply_source_id"],
        supply_id: rows[0]?.["supply_id"],
      }),
    ]);
    expect(
      await rowsOf("SELECT count(*)::int AS sources FROM platform.supply_sources WHERE tenant_id = $1", [
        tenant.id,
      ]),
    ).toEqual([{ sources: 1 }]);

    // Its own source resolves with the OTA, and the look-up is audited under it.
    const res = await resolveId(rows[0]?.["supply_id"] as string);
    expect(res.status).toBe(200);
    expectResponseToMatch("adminResolveSupplyId", res, { document: "platform" });
    expect(res.body).toMatchObject({
      current: true,
      source: {
        id: rows[0]?.["supply_source_id"],
        credentialSource: "tenant",
        tenant: { id: tenant.id, key: tenant.key, name: tenant.name },
      },
    });
    expect(
      await auditRows("supply_source.supply_id_resolved", rows[0]?.["supply_source_id"] as string),
    ).toEqual([expect.objectContaining({ tenant_id: tenant.id })]);
  });

  it("[PBE-080 AC3] gives an own connection the verifier inserts its source and first id, in the apply's transaction", async () => {
    const tenant = await insertTenant(pool, { status: "active" });
    await applyOwn(tenant.id, "ota-own-client-3");
    const rows = await ownOf(tenant.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      credential_source: "tenant",
      source_credential_source: "tenant",
      tenant_id: tenant.id,
      supply_id: expect.stringMatching(SUPPLY_ID),
    });
    expect(rows[0]?.["source_xid"]).toBe(rows[0]?.["connection_xid"]);
    expect(rows[0]?.["id_xid"]).toBe(rows[0]?.["connection_xid"]);
  });
});
