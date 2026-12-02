// The support caller and its fence through the API's whole pipeline (OBE-196; OADR-0009 rule 1.2b and its dated note
// of 2026-11-28, PADR-0021 items 2, 4 and 5; architecture §3.1), against PostgreSQL 16 and Redis 7:
//   - the platform admin's key on a direct loopback connection is the support caller, which reaches every operation of
//     the tag Support (`x-scope: support`) and no other: every other operation of the operations index, the pending
//     ones included, answers `403 SCOPE_NOT_ALLOWED` (`support_only`); the two health endpoints, which take no
//     credential, answer it as they answer none;
//   - no other caller reaches a Support operation (`support_operation`), and a refused call leaves the handoff it
//     carried unused;
//   - with Caddy's forwarded headers, or from another host, the key is no support caller (`401`), logged without it;
//   - redeemSupportHandoff: a handoff of the platform's form (PBE-093) redeems once into a support token bound to the
//     OTA, the environment and the booking; a handoff for another one, or under the account's cut-off, is refused with
//     one `401`; the redeem writes one staff_actions row with the actor `platform_staff`, through tenantTx; no key,
//     handoff or token is logged or stored;
//   - the support reads of OBE-197 (getSupportBooking, readSupportSupplierOrder, listSupportSupplierRequests,
//     listSupportQueueSnapshots): no other caller reaches one, and a support token of another booking, OTA or
//     environment, or none, is refused on each with one `401`; a token of the right binding passes to the booking's
//     source check (the template's bookings have no supply id: `404`).
// Requests reach the API in-process through supertest (a direct connection from 127.0.0.1). Tenants alpha and beta are
// the template's schemas; delta is suspended. Ids, tokens and names are made up per run.
import { randomBytes, randomUUID } from "node:crypto";
import { otaOperations, type ApiOperation, type OtaOperationId } from "@velexis/api-types/operations";
import { generateToken, hashApiKey, sha256Hex } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
  type TenantSchema,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { PENDING_OPERATIONS } from "../../../src/common/http/pending-operations";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { SUPPORT_SCOPE } from "../../../src/common/auth/scope.guard";
import { SUPPORT_REDEEM_ACTION } from "../../../src/support/support.service";
import { SupportSessions } from "../../../src/support/support-sessions";
import { CallerResolver } from "../../../src/tenancy/caller-resolver";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import {
  edgeWriteHeaders,
  newApiKey,
  TEST_STOREFRONT_BASE_DOMAIN,
  testApiCredentials,
} from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

type Operation = ApiOperation<OtaOperationId>;
type Environment = "test" | "live";

/** The budget of the sweeps over every operation of the index: a few hundred requests, a few seconds locally. */
const SWEEP_TIMEOUT_MS = 120_000;
const PLACEHOLDER = "~";
const STOREFRONT_ORIGIN = `https://alpha.${TEST_STOREFRONT_BASE_DOMAIN}`;

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;

interface Tenant {
  readonly key: "alpha" | "beta" | "delta";
  readonly schema: TenantSchema;
  id: string;
  /** A booking of the OTA in each environment. */
  bookings: Record<Environment, string>;
}

const alpha: Tenant = {
  key: "alpha",
  schema: "tenant_alpha" as TenantSchema,
  id: "",
  bookings: { test: "", live: "" },
};
const beta: Tenant = {
  key: "beta",
  schema: "tenant_beta" as TenantSchema,
  id: "",
  bookings: { test: "", live: "" },
};
let deltaId = "";
/** alpha's keys: publishable (its storefront origin), secret scoped storefront, console, and unscoped. */
const keys = { pk: "", skStorefront: "", skConsole: "", sk: "" };

let ipCounter = 0;
const newIp = (): string => {
  ipCounter += 1;
  return `198.51.100.${ipCounter % 250}`;
};

/** The platform admin's server: its key, the role holder's address and user agent, the environment. */
const supportHeaders = (
  environment: Environment = "test",
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => ({
  "X-Api-Key": testApiCredentials().supportKey,
  "X-Velexis-End-User-IP": newIp(),
  "X-Velexis-End-User-Agent": "Mozilla/5.0 (platform admin, support test)",
  "X-Velexis-Environment": environment,
  ...extra,
});

/** The OTA admin's server: the service key on the loopback, a staff member's address, the test environment. */
const serviceHeaders = (): Record<string, string> => ({
  "X-Api-Key": testApiCredentials().serviceKey,
  "X-Velexis-End-User-IP": newIp(),
  "X-Velexis-End-User-Agent": "Mozilla/5.0 (OTA admin, support test)",
  "X-Velexis-Environment": "test",
});

const answer = (res: Response): [number, unknown] => [res.status, res.body?.error?.code];

async function insertTenant(key: string, status: "active" | "suspended"): Promise<string> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id,
      key,
      name: `${key} Travel`,
      status,
      plan_code: "early_access",
      time_zone: "Europe/Madrid",
      storefront_environment: "test",
    })
    .execute();
  return id;
}

async function issueKey(tenantId: string, kind: "pk" | "sk", scopes: string[] = []): Promise<string> {
  const key = newApiKey(kind);
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: `Support fence (${kind} ${scopes.join(" ")})`,
      kind: kind === "pk" ? "publishable" : "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      scopes,
      allowed_origins: kind === "pk" ? [STOREFRONT_ORIGIN] : [],
    })
    .execute();
  return key;
}

async function insertBooking(
  schema: TenantSchema,
  environment: Environment,
  id: string = newId("bkg"),
): Promise<string> {
  const departure = new Date(Date.now() + 30 * 86_400_000);
  await tenantTx(tenantDb, schema, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment,
        reference: newBookingReference(),
        status: "confirmed",
        ticketing_status: "pending",
        trip_type: "one_way",
        origin_iata: "MAD",
        destination_iata: "ORY",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 2 * 3_600_000),
        travelers_count: 1,
        currency: "EUR",
        net_amount: "98.47",
        total_amount: "110.47",
        contact_email: "anna.berg@example.com",
        lead_last_name: "BERG",
      })
      .execute(),
  );
  return id;
}

/** What the platform's createSupportHandoff (PBE-093) writes: the value, for 60 s, under the token's SHA-256. */
interface Handoff {
  readonly token: string;
  readonly accountId: string;
  readonly reason: string;
}

async function storeHandoff(
  tenant: Tenant,
  environment: Environment,
  bookingId: string,
  overrides: Partial<{ accountId: string; issuedAt: Date }> = {},
): Promise<Handoff> {
  const { token, hash } = generateToken("sho", 32);
  const accountId = overrides.accountId ?? newId("acc");
  const reason = `Supplier asks about order ${randomBytes(3).toString("hex")}`;
  const value = JSON.stringify({
    v: 1,
    tenantId: tenant.id,
    environment,
    bookingId,
    accountId,
    reason,
    requestId: `req_${randomUUID()}`,
    issuedAt: (overrides.issuedAt ?? new Date()).toISOString(),
  });
  const key = redisKeys.supportHandoff(hash);
  expect(await redis.client.set(key.key, value, "EX", key.ttlSeconds, "NX")).toBe("OK");
  return { token, accountId, reason };
}

const handoffKey = (handoff: Handoff): string => redisKeys.supportHandoff(sha256Hex(handoff.token)).key;

const redeemPath = (tenantId: string, bookingId: string): string =>
  `/internal/support/v1/tenants/${tenantId}/bookings/${bookingId}/sessions`;

function redeem(
  tenantId: string,
  bookingId: string,
  handoffToken: string,
  headers: Record<string, string> = supportHeaders(),
): Promise<Response> {
  return request(api.server).post(redeemPath(tenantId, bookingId)).set(headers).send({ handoffToken }).then();
}

/** Sends a call of `operation` with `headers`: placeholders for path values, an empty body for writes. */
function call(operation: Operation, headers: Record<string, string>): Promise<Response> {
  const path = operation.path.replace(/\{[^}]+\}/g, PLACEHOLDER);
  const agent = request(api.server);
  const write = { ...headers, "Idempotency-Key": randomUUID(), "If-Match": '"1"' };
  switch (operation.method) {
    case "get":
      return agent.get(path).set(headers).then();
    case "delete":
      return agent.delete(path).set(write).then();
    case "post":
      // The asset upload takes multipart/form-data only (the body parsers refuse anything else before the guards).
      return operation.operationId === "consoleUploadStorefrontAsset"
        ? agent.post(path).set(write).field("kind", PLACEHOLDER).then()
        : agent.post(path).set(write).send({}).then();
    case "put":
      return agent.put(path).set(write).send({}).then();
    case "patch":
      return agent.patch(path).set(write).send({}).then();
    case "head":
    case "options":
    case "trace":
      throw new Error(`no request for ${operation.method}`);
  }
}

/** The four support reads of OBE-197 on a booking: operation id and path. */
const supportReads = (tenantId: string, bookingId: string): (readonly [OtaOperationId, string])[] => {
  const path = `/internal/support/v1/tenants/${tenantId}/bookings/${bookingId}`;
  return [
    ["getSupportBooking", path],
    ["readSupportSupplierOrder", `${path}/supplier-order`],
    ["listSupportSupplierRequests", `${path}/supplier-requests`],
    ["listSupportQueueSnapshots", `${path}/queue-snapshots`],
  ];
};

const supportOperations = (): Operation[] =>
  otaOperations.filter((operation) => operation.scope === SUPPORT_SCOPE);
const isHealth = (operation: Operation): boolean => operation.path.startsWith("/health/");

/** The staff_actions rows of `schema` whose actor is the platform account `accountId`. */
function supportRows(schema: TenantSchema, accountId: string) {
  return tenantTx(tenantDb, schema, (trx) =>
    trx
      .selectFrom("staff_actions")
      .selectAll()
      .where("actor_id", "=", accountId)
      .orderBy("created_at")
      .execute(),
  );
}

/** Every value Redis holds, as text: the stores of the support interface keep no token. */
async function redisText(): Promise<string> {
  const all = await redis.client.keys("*");
  const values = await Promise.all(
    all.map(async (key) => ((await redis.client.type(key)) === "string" ? await redis.client.get(key) : "")),
  );
  return `${all.join("\n")}\n${values.join("\n")}`;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-reader",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  for (const tenant of [alpha, beta]) {
    tenant.id = await insertTenant(tenant.key, "active");
    tenant.bookings = {
      test: await insertBooking(tenant.schema, "test"),
      live: await insertBooking(tenant.schema, "live"),
    };
  }
  deltaId = await insertTenant("delta", "suspended");
  keys.pk = await issueKey(alpha.id, "pk");
  keys.skStorefront = await issueKey(alpha.id, "sk", ["storefront"]);
  keys.skConsole = await issueKey(alpha.id, "sk", ["console"]);
  keys.sk = await issueKey(alpha.id, "sk");
  api = await createTestApp({ database: db, redis });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await redis?.close();
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
});

describe("support-caller-route-fence", () => {
  it(
    "[OBE-196 AC1] lets the support caller reach every operation of the tag Support: the guards pass it to the request validation",
    async () => {
      const operations = supportOperations();
      expect(operations.map(({ operationId }) => operationId)).toContain("redeemSupportHandoff");
      for (const operation of operations) {
        const res = await call(operation, supportHeaders());
        // Placeholders that no path schema takes: the validation's refusal, after every guard let the call in.
        expect([operation.operationId, ...answer(res)]).toEqual([
          operation.operationId,
          400,
          "VALIDATION_FAILED",
        ]);
        expectResponseToMatch(operation.operationId, res);
      }
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "[OBE-196 AC1] refuses the support caller every other operation of the index, the pending ones included: 403 support_only",
    async () => {
      const others = otaOperations.filter(
        (operation) => operation.scope !== SUPPORT_SCOPE && !isHealth(operation),
      );
      expect(others.length).toBe(otaOperations.length - supportOperations().length - 2);
      expect(
        others.filter((operation) => Object.hasOwn(PENDING_OPERATIONS, operation.operationId)).length,
      ).toBeGreaterThan(0);
      const wrong: string[] = [];
      for (const operation of others) {
        const res = await call(operation, supportHeaders());
        const details = res.body?.error?.details as { reason?: string } | undefined;
        if (
          res.status !== 403 ||
          res.body?.error?.code !== "SCOPE_NOT_ALLOWED" ||
          details?.reason !== "support_only"
        ) {
          wrong.push(
            `${operation.operationId}: ${res.status} ${String(res.body?.error?.code)} ${JSON.stringify(details)}`,
          );
        } else {
          expectResponseToMatch(operation.operationId, res);
        }
      }
      expect(wrong).toEqual([]);
      // The two health endpoints bind no operation and take no credential: they answer the key as they answer none.
      for (const path of ["/health/live", "/health/ready"]) {
        const withKey = await request(api.server).get(path).set(supportHeaders());
        const without = await request(api.server).get(path);
        expect([path, withKey.status]).toEqual([path, without.status]);
      }
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "[OBE-196 AC1] lets no other caller reach a Support operation, and a refused call leaves its handoff unused",
    async () => {
      const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
      const path = redeemPath(alpha.id, alpha.bookings.test);
      const others: Record<string, Record<string, string>> = {
        edge: { ...edgeWriteHeaders(`alpha.${TEST_STOREFRONT_BASE_DOMAIN}`) },
        pk: { "X-Api-Key": keys.pk, Origin: STOREFRONT_ORIGIN },
        skStorefront: { "X-Api-Key": keys.skStorefront },
        skConsole: { "X-Api-Key": keys.skConsole, "X-Velexis-Scope": "console" },
        sk: { "X-Api-Key": keys.sk, "X-Velexis-End-User-IP": newIp() },
        service: serviceHeaders(),
      };
      for (const [name, headers] of Object.entries(others)) {
        const res = await request(api.server).post(path).set(headers).send({ handoffToken: handoff.token });
        expect([name, ...answer(res), res.body?.error?.details]).toEqual([
          name,
          403,
          "SCOPE_NOT_ALLOWED",
          { reason: "support_operation" },
        ]);
        expectResponseToMatch("redeemSupportHandoff", res);
      }
      // No credential at all, and the OTA admin's or another key's value in the platform admin's place.
      const none = await request(api.server).post(path).send({ handoffToken: handoff.token });
      expect(answer(none)).toEqual([401, "INVALID_API_KEY"]);
      // Not one of them took the handoff: the support caller redeems it now.
      expect(await redis.client.exists(handoffKey(handoff))).toBe(1);
      expect((await redeem(alpha.id, alpha.bookings.test, handoff.token)).status).toBe(200);
    },
    SWEEP_TIMEOUT_MS,
  );

  it("[OBE-196 AC2] is no support caller with Caddy's forwarded headers or from another host: 401, logged without the key", async () => {
    const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
    const forwarded = [
      await redeem(
        alpha.id,
        alpha.bookings.test,
        handoff.token,
        supportHeaders("test", { "X-Forwarded-For": newIp() }),
      ),
      await redeem(
        alpha.id,
        alpha.bookings.test,
        handoff.token,
        supportHeaders("test", { "X-Forwarded-Host": `api.${TEST_STOREFRONT_BASE_DOMAIN}` }),
      ),
    ];
    // Through a storefront's /api/*, Caddy adds its edge credential too: an ambiguous request.
    const throughStorefront = await redeem(alpha.id, alpha.bookings.test, handoff.token, {
      ...supportHeaders("test", { "X-Forwarded-For": newIp() }),
      ...edgeWriteHeaders(`alpha.${TEST_STOREFRONT_BASE_DOMAIN}`),
    });

    for (const res of forwarded) {
      expect(answer(res)).toEqual([401, "INVALID_API_KEY"]);
      expectResponseToMatch("redeemSupportHandoff", res);
    }
    expect(answer(throughStorefront)).toEqual([400, "INVALID_REQUEST"]);
    const resolver = api.app.get(CallerResolver);
    const headers = { "x-api-key": testApiCredentials().supportKey };
    await expect(
      resolver.resolve({ headers, remoteAddress: "::ffff:127.0.0.1" }, "authenticated"),
    ).resolves.toEqual({
      type: "support",
      id: "support",
    });
    for (const remoteAddress of ["192.0.2.10", "2001:db8::10", undefined]) {
      await expect(resolver.resolve({ headers, remoteAddress }, "authenticated")).rejects.toMatchObject({
        code: "INVALID_API_KEY",
      });
    }
    const events = api.sink
      .records()
      .filter((line) => line["securityEvent"] === "caller.support_key_not_direct");
    expect(events.filter((line) => line["reason"] === "forwarded").length).toBeGreaterThanOrEqual(2);
    expect(events.filter((line) => line["reason"] === "not_loopback").length).toBeGreaterThanOrEqual(3);
    expect(api.sink.text()).not.toContain(testApiCredentials().supportKey);
    // The handoff was never taken.
    expect(await redis.client.exists(handoffKey(handoff))).toBe(1);
  });

  it("[OBE-196 AC3] redeems a handoff once into a token bound to the OTA, the environment and the booking", async () => {
    const handoff = await storeHandoff(alpha, "live", alpha.bookings.live);

    const first = await redeem(alpha.id, alpha.bookings.live, handoff.token, supportHeaders("live"));
    const second = await redeem(alpha.id, alpha.bookings.live, handoff.token, supportHeaders("live"));

    expect(first.status).toBe(200);
    expectResponseToMatch("redeemSupportHandoff", first);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.body).toMatchObject({
      tenantId: alpha.id,
      environment: "live",
      bookingId: alpha.bookings.live,
    });
    expect(await redis.client.exists(handoffKey(handoff))).toBe(0);
    expect(answer(second)).toEqual([401, "UNAUTHENTICATED"]);
    expectResponseToMatch("redeemSupportHandoff", second);
    // The token is bound to the three and to nothing else (the support reads of OBE-197 check each call with it).
    const sessions = api.app.get(SupportSessions);
    const token = String(first.body.token);
    const bound = { tenantId: alpha.id, environment: "live", bookingId: alpha.bookings.live } as const;
    expect(await sessions.verify(token, bound)).toMatchObject({ ...bound, accountId: handoff.accountId });
    for (const other of [
      { ...bound, tenantId: beta.id },
      { ...bound, environment: "test" as const },
      { ...bound, bookingId: alpha.bookings.test },
    ]) {
      expect(await sessions.verify(token, other)).toBeUndefined();
    }
    const ttl = await redis.client.ttl(redisKeys.supportSession(sha256Hex(token)).key);
    expect(ttl).toBeGreaterThan(880);
    expect(ttl).toBeLessThanOrEqual(900);
  });

  it("[OBE-196 AC3] refuses a handoff used for another OTA, environment or booking with one 401, and uses it up", async () => {
    // Where only the binding can refuse: beta holds a booking with the id of alpha's test booking, and alpha a second
    // test booking, so the booking read of the redeem would find both.
    await insertBooking(beta.schema, "test", alpha.bookings.test);
    const secondTest = await insertBooking(alpha.schema, "test");
    const cases = [
      // Issued for alpha's test booking, presented for beta's OTA, for the live environment, for another booking.
      { tenantId: beta.id, bookingId: beta.bookings.test, environment: "test" as const },
      { tenantId: alpha.id, bookingId: alpha.bookings.test, environment: "live" as const },
      { tenantId: alpha.id, bookingId: alpha.bookings.live, environment: "test" as const },
      // The same booking id at another OTA that has one, and another booking of the same OTA and environment.
      { tenantId: beta.id, bookingId: alpha.bookings.test, environment: "test" as const },
      { tenantId: alpha.id, bookingId: secondTest, environment: "test" as const },
    ];
    for (const presented of cases) {
      const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
      const refused = await redeem(
        presented.tenantId,
        presented.bookingId,
        handoff.token,
        supportHeaders(presented.environment),
      );
      expect([JSON.stringify(presented), ...answer(refused)]).toEqual([
        JSON.stringify(presented),
        401,
        "UNAUTHENTICATED",
      ]);
      // A handoff works once whatever the outcome: the right call after the wrong one is refused too.
      expect(answer(await redeem(alpha.id, alpha.bookings.test, handoff.token))).toEqual([
        401,
        "UNAUTHENTICATED",
      ]);
      expect(await supportRows(alpha.schema, handoff.accountId)).toEqual([]);
      expect(await supportRows(beta.schema, handoff.accountId)).toEqual([]);
    }
    const reasons = api.sink
      .records()
      .filter((line) => line["msg"] === "support.handoff_refused")
      .map((line) => line["reason"]);
    expect(reasons).toEqual(
      expect.arrayContaining(["other_tenant", "other_environment", "other_booking", "unknown"]),
    );
  });

  it("[OBE-196 AC3] refuses a handoff issued at or before the account's cut-off staffdeny:acct:<accountId>", async () => {
    const accountId = newId("acc");
    const handoff = await storeHandoff(alpha, "test", alpha.bookings.test, {
      accountId,
      issuedAt: new Date(Date.now() - 1_000),
    });
    await redis.client.set(redisKeys.staffDenyAccount(accountId).key, String(Date.now()), "EX", 60);

    expect(answer(await redeem(alpha.id, alpha.bookings.test, handoff.token))).toEqual([
      401,
      "UNAUTHENTICATED",
    ]);
    expect(await supportRows(alpha.schema, accountId)).toEqual([]);
  });

  it("[OBE-196 AC4] writes one staff_actions row with the actor platform_staff, the reason and the role holder's address; no key or token is logged or stored", async () => {
    const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
    const headers = supportHeaders("test", { "X-Velexis-End-User-IP": "203.0.113.77" });

    const res = await redeem(alpha.id, alpha.bookings.test, handoff.token, headers);

    expect(res.status).toBe(200);
    const rows = await supportRows(alpha.schema, handoff.accountId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_type: "platform_staff",
      actor_id: handoff.accountId,
      account_id: handoff.accountId,
      staff_id: null,
      staff_email: null,
      staff_role: null,
      action: SUPPORT_REDEEM_ACTION,
      target_type: "booking",
      target_id: alpha.bookings.test,
      booking_id: alpha.bookings.test,
      reason: handoff.reason,
      outcome: "succeeded",
      ip_address: "203.0.113.77",
      user_agent: headers["X-Velexis-End-User-Agent"],
    });
    expect(String(rows[0]?.request_id ?? "")).not.toBe("");
    expect(await supportRows(beta.schema, handoff.accountId)).toEqual([]);
    // Nothing holds a key, the handoff or the support token: not the row, not a log line, not Redis.
    const token = String(res.body.token);
    const secrets = [testApiCredentials().supportKey, handoff.token, token];
    const stored = JSON.stringify(rows) + (await redisText());
    for (const secret of secrets) {
      expect(api.sink.text()).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    expect(await redis.client.exists(redisKeys.supportSession(sha256Hex(token)).key)).toBe(1);
  });

  it(
    "[OBE-197] lets no other caller reach a support read: 403 support_operation, and no credential 401",
    async () => {
      const others: Record<string, Record<string, string>> = {
        edge: { ...edgeWriteHeaders(`alpha.${TEST_STOREFRONT_BASE_DOMAIN}`) },
        pk: { "X-Api-Key": keys.pk, Origin: STOREFRONT_ORIGIN },
        skStorefront: { "X-Api-Key": keys.skStorefront },
        skConsole: { "X-Api-Key": keys.skConsole, "X-Velexis-Scope": "console" },
        sk: { "X-Api-Key": keys.sk, "X-Velexis-End-User-IP": newIp() },
        service: serviceHeaders(),
      };
      for (const [operationId, path] of supportReads(alpha.id, alpha.bookings.test)) {
        for (const [name, headers] of Object.entries(others)) {
          const res = await request(api.server).get(path).set(headers);
          expect([operationId, name, ...answer(res), res.body?.error?.details]).toEqual([
            operationId,
            name,
            403,
            "SCOPE_NOT_ALLOWED",
            { reason: "support_operation" },
          ]);
          expectResponseToMatch(operationId, res);
        }
        const none = await request(api.server).get(path);
        expect([operationId, ...answer(none)]).toEqual([operationId, 401, "INVALID_API_KEY"]);
      }
    },
    SWEEP_TIMEOUT_MS,
  );

  it("[OBE-197 AC4] refuses a support token of another booking, OTA or environment, or none, on each support read with one 401", async () => {
    const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
    const redeemed = await redeem(alpha.id, alpha.bookings.test, handoff.token);
    expect(redeemed.status).toBe(200);
    const token = String(redeemed.body.token);
    const bearer = { Authorization: `Bearer ${token}` };
    const secondTest = await insertBooking(alpha.schema, "test");
    // beta holds a booking with the id of alpha's test booking (an earlier test of the file may have written it).
    const betaHasIt = await tenantTx(tenantDb, beta.schema, (trx) =>
      trx.selectFrom("bookings").select("id").where("id", "=", alpha.bookings.test).executeTakeFirst(),
    );
    if (betaHasIt === undefined) {
      await insertBooking(beta.schema, "test", alpha.bookings.test);
    }
    const wrong = [
      // Another booking of the OTA and environment, the OTA's booking of the other environment, the same booking at
      // another OTA that has one, and the token's booking with the other environment's header.
      { tenantId: alpha.id, bookingId: secondTest, environment: "test" as const },
      { tenantId: alpha.id, bookingId: alpha.bookings.live, environment: "live" as const },
      { tenantId: beta.id, bookingId: alpha.bookings.test, environment: "test" as const },
      { tenantId: alpha.id, bookingId: alpha.bookings.test, environment: "live" as const },
    ];
    for (const presented of wrong) {
      for (const [operationId, path] of supportReads(presented.tenantId, presented.bookingId)) {
        const res = await request(api.server)
          .get(path)
          .set({ ...supportHeaders(presented.environment), ...bearer });
        expect([JSON.stringify(presented), operationId, ...answer(res)]).toEqual([
          JSON.stringify(presented),
          operationId,
          401,
          "UNAUTHENTICATED",
        ]);
        expectResponseToMatch(operationId, res);
      }
    }
    for (const [operationId, path] of supportReads(alpha.id, alpha.bookings.test)) {
      // No token, and a token that is no support token.
      for (const extra of [{}, { Authorization: `Bearer sst_${"x".repeat(43)}` }, { Authorization: token }]) {
        const res = await request(api.server)
          .get(path)
          .set({ ...supportHeaders(), ...extra });
        expect([operationId, ...answer(res)]).toEqual([operationId, 401, "UNAUTHENTICATED"]);
      }
      // The right binding passes the token check: the booking has no supply id, so it is no Velexis booking.
      const res = await request(api.server)
        .get(path)
        .set({ ...supportHeaders(), ...bearer });
      expect([operationId, ...answer(res)]).toEqual([operationId, 404, "NOT_FOUND"]);
    }
    expect(api.sink.text()).not.toContain(token);
    expect(await supportRows(alpha.schema, handoff.accountId)).toHaveLength(1);
    expect(await supportRows(beta.schema, handoff.accountId)).toEqual([]);
  });

  it("[OBE-196] resolves the OTA of the path: a suspended one 403, an unknown one 401, a booking it lacks in that environment 404, and requires the environment and the role holder's address", async () => {
    const handoff = await storeHandoff(alpha, "test", alpha.bookings.test);
    const suspended = await redeem(deltaId, alpha.bookings.test, handoff.token);
    const unknown = await redeem(newId("ten"), alpha.bookings.test, handoff.token);
    const { "X-Velexis-Environment": _environment, ...withoutEnvironment } = supportHeaders();
    const { "X-Velexis-End-User-IP": _ip, ...withoutIp } = supportHeaders();
    const noEnvironment = await redeem(alpha.id, alpha.bookings.test, handoff.token, withoutEnvironment);
    const noIp = await redeem(alpha.id, alpha.bookings.test, handoff.token, withoutIp);

    expect(answer(suspended)).toEqual([403, "TENANT_SUSPENDED"]);
    expect(answer(unknown)).toEqual([401, "UNAUTHENTICATED"]);
    expect(answer(noEnvironment)).toEqual([400, "VALIDATION_FAILED"]);
    expect(answer(noIp)).toEqual([400, "VALIDATION_FAILED"]);
    for (const res of [suspended, unknown, noEnvironment, noIp]) {
      expectResponseToMatch("redeemSupportHandoff", res);
    }
    // None of them took the handoff; a booking of beta, presented with a handoff for it at alpha, is unknown there.
    expect(await redis.client.exists(handoffKey(handoff))).toBe(1);
    const elsewhere = await storeHandoff(alpha, "test", beta.bookings.test);
    const missing = await redeem(alpha.id, beta.bookings.test, elsewhere.token);
    expect(answer(missing)).toEqual([404, "NOT_FOUND"]);
    expectResponseToMatch("redeemSupportHandoff", missing);
    expect(await supportRows(alpha.schema, elsewhere.accountId)).toEqual([]);
  });
});
