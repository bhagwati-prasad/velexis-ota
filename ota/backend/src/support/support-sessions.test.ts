// The store of support handoffs and support tokens (OBE-196; support-sessions.ts): the value the platform writes, the
// one-time take, the binding to one OTA, environment and booking, the account's cut-off and the token's end, against an
// in-memory Redis of the three commands the store sends. The redeem through the API's whole pipeline, with Redis 7 and
// PostgreSQL: test/integration/support/support-caller-route-fence.int.test.ts.
import { sha256Hex } from "@velexis/crypto";
import type { Redis } from "ioredis";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import type { Clock } from "../common/clock";
import { newId } from "../common/ids";
import { redisKeys, SUPPORT_SESSION_TTL_SECONDS } from "../common/redis/redis.keys";
import {
  bindingProblem,
  parseSupportHandoff,
  parseSupportSession,
  SUPPORT_HANDOFF_PATTERN,
  SUPPORT_TOKEN_PATTERN,
  supportCredentialRefused,
  SupportSessions,
  underCutOff,
  type SupportBinding,
} from "./support-sessions";

const TENANT_ID = newId("ten");
const BOOKING_ID = newId("bkg");
const ACCOUNT_ID = newId("acc");
const NOW = new Date("2026-11-28T10:00:00.000Z");
const BINDING: SupportBinding = { tenantId: TENANT_ID, environment: "test", bookingId: BOOKING_ID };

/** A handoff token of the platform's shape, made up per call. */
const handoffToken = (): string => `sho_${sha256Hex(newId("req")).slice(0, 43)}`;

/** The value the platform's createSupportHandoff (PBE-093) writes, with `overrides`. */
const handoffValue = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  tenantId: TENANT_ID,
  environment: "test",
  bookingId: BOOKING_ID,
  accountId: ACCOUNT_ID,
  reason: "Supplier asks about the refund of this order",
  requestId: "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
  issuedAt: "2026-11-28T09:59:30.000Z",
  ...overrides,
});

/** An in-memory Redis of GETDEL, MGET and SET … EX … NX, and the commands it was sent. */
function memoryRedis(entries: Record<string, string> = {}, failing = false) {
  const store = new Map(Object.entries(entries));
  const sent: string[][] = [];
  const fail = (): never => {
    throw new Error("connection refused");
  };
  const redis = {
    getdel: vi.fn((key: string) => {
      sent.push(["GETDEL", key]);
      if (failing) fail();
      const value = store.get(key) ?? null;
      store.delete(key);
      return Promise.resolve(value);
    }),
    mget: vi.fn((...keys: string[]) => {
      sent.push(["MGET", ...keys]);
      if (failing) fail();
      return Promise.resolve(keys.map((key) => store.get(key) ?? null));
    }),
    set: vi.fn((key: string, value: string, ...options: Array<string | number>) => {
      sent.push(["SET", key, ...options.map(String)]);
      if (failing) fail();
      if (options.includes("NX") && store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, value);
      return Promise.resolve("OK");
    }),
  };
  return { redis: redis as unknown as Redis, store, sent };
}

function sessionsOf(redis: Redis, now: Date = NOW) {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const clock = { now: () => new Date(now.getTime()) } as Clock;
  return { sessions: new SupportSessions(redis, clock, logger as unknown as PinoLogger), logger };
}

describe("the handoff the platform writes (PBE-093's value)", () => {
  it("is read with every field, the request id optional", () => {
    expect(parseSupportHandoff(JSON.stringify(handoffValue()))).toEqual({
      tenantId: TENANT_ID,
      environment: "test",
      bookingId: BOOKING_ID,
      accountId: ACCOUNT_ID,
      reason: "Supplier asks about the refund of this order",
      requestId: "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      issuedAt: new Date("2026-11-28T09:59:30.000Z"),
    });
    expect(parseSupportHandoff(JSON.stringify(handoffValue({ requestId: null })))?.requestId).toBeNull();
    expect(parseSupportHandoff(JSON.stringify(handoffValue({ requestId: undefined })))?.requestId).toBeNull();
  });

  it("is refused when it is not one: another version, a field missing or of another shape, not JSON", () => {
    for (const value of [
      handoffValue({ v: 2 }),
      handoffValue({ tenantId: "tenant_alpha" }),
      handoffValue({ environment: "staging" }),
      handoffValue({ bookingId: "bkg_x" }),
      handoffValue({ accountId: newId("stf") }),
      handoffValue({ reason: " " }),
      handoffValue({ reason: "x".repeat(501) }),
      handoffValue({ requestId: 7 }),
      handoffValue({ issuedAt: "yesterday" }),
      [handoffValue()],
    ]) {
      expect(parseSupportHandoff(JSON.stringify(value))).toBeUndefined();
    }
    expect(parseSupportHandoff("{not json")).toBeUndefined();
    expect(parseSupportHandoff(null)).toBeUndefined();
  });
});

describe("bindings, cut-offs and the one refusal", () => {
  it("names the first of tenant, environment and booking that differs [OBE-196 AC3]", () => {
    expect(bindingProblem(BINDING, { ...BINDING })).toBeUndefined();
    expect(bindingProblem(BINDING, { ...BINDING, tenantId: newId("ten") })).toBe("other_tenant");
    expect(bindingProblem(BINDING, { ...BINDING, environment: "live" })).toBe("other_environment");
    expect(bindingProblem(BINDING, { ...BINDING, bookingId: newId("bkg") })).toBe("other_booking");
    expect(
      bindingProblem(BINDING, { tenantId: newId("ten"), environment: "live", bookingId: BOOKING_ID }),
    ).toBe("other_tenant");
  });

  it("refuses an instant at or before the account's cut-off, and nothing without one", () => {
    expect(underCutOff(NOW, undefined)).toBe(false);
    expect(underCutOff(NOW, NOW.getTime() - 1)).toBe(false);
    expect(underCutOff(NOW, NOW.getTime())).toBe(true);
    expect(underCutOff(NOW, Number.POSITIVE_INFINITY)).toBe(true);
  });

  it("answers every refusal with 401 UNAUTHENTICATED, whatever the reason", () => {
    expect(supportCredentialRefused()).toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
  });

  it("knows the token shapes: sho_ and sst_ with 43 base64url characters", () => {
    expect(SUPPORT_HANDOFF_PATTERN.test(handoffToken())).toBe(true);
    expect(SUPPORT_HANDOFF_PATTERN.test(`sst_${"a".repeat(43)}`)).toBe(false);
    expect(SUPPORT_TOKEN_PATTERN.test(`sst_${"a".repeat(43)}`)).toBe(true);
    expect(SUPPORT_TOKEN_PATTERN.test(`sst_${"a".repeat(42)}`)).toBe(false);
  });
});

describe("SupportSessions", () => {
  it("takes a handoff once with GETDEL under support:handoff:<sha256 of the token> [OBE-196 AC3]", async () => {
    const token = handoffToken();
    const key = redisKeys.supportHandoff(sha256Hex(token)).key;
    const { redis, sent, store } = memoryRedis({ [key]: JSON.stringify(handoffValue()) });
    const { sessions } = sessionsOf(redis);

    expect((await sessions.takeHandoff(token))?.accountId).toBe(ACCOUNT_ID);
    expect(await sessions.takeHandoff(token)).toBeUndefined();
    expect(sent).toEqual([
      ["GETDEL", key],
      ["GETDEL", key],
    ]);
    expect(key).toBe(`support:handoff:${sha256Hex(token)}`);
    expect(store.size).toBe(0);
  });

  it("uses up an unreadable handoff and logs only the reason; a token of another shape reads nothing", async () => {
    const token = handoffToken();
    const key = redisKeys.supportHandoff(sha256Hex(token)).key;
    const { redis, sent, store } = memoryRedis({ [key]: JSON.stringify(handoffValue({ v: 9 })) });
    const { sessions, logger } = sessionsOf(redis);

    expect(await sessions.takeHandoff(token)).toBeUndefined();
    expect(store.has(key)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith({ reason: "unreadable" }, "support.handoff_refused");
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(token);
    expect(await sessions.takeHandoff("sho_short")).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("opens a token bound to the handoff for 15 minutes, keeping only its SHA-256, and verifies it for the same three", async () => {
    const { redis, store, sent } = memoryRedis();
    const { sessions } = sessionsOf(redis);
    const handoff = parseSupportHandoff(JSON.stringify(handoffValue()));
    if (handoff === undefined) {
      throw new Error("the sample handoff is not readable");
    }

    const { token, session } = await sessions.open(handoff);

    expect(SUPPORT_TOKEN_PATTERN.test(token)).toBe(true);
    expect(session).toMatchObject({ ...BINDING, accountId: ACCOUNT_ID, createdAt: NOW });
    expect(session.expiresAt.getTime() - NOW.getTime()).toBe(SUPPORT_SESSION_TTL_SECONDS * 1000);
    const key = redisKeys.supportSession(sha256Hex(token)).key;
    expect(sent).toEqual([["SET", key, "EX", "900", "NX"]]);
    expect([...store.keys()]).toEqual([key]);
    expect(JSON.stringify([...store.entries()])).not.toContain(token);
    expect(parseSupportSession(store.get(key) ?? null)).toEqual(session);
    expect(await sessions.verify(token, BINDING)).toEqual(session);
  });

  it("refuses a token for another tenant, environment or booking, an ended token and one under the account's cut-off [OBE-196 AC3]", async () => {
    const { redis, store } = memoryRedis();
    const handoff = parseSupportHandoff(JSON.stringify(handoffValue()));
    if (handoff === undefined) {
      throw new Error("the sample handoff is not readable");
    }
    const { token } = await sessionsOf(redis).sessions.open(handoff);
    const { sessions, logger } = sessionsOf(redis);

    for (const [request, reason] of [
      [{ ...BINDING, tenantId: newId("ten") }, "other_tenant"],
      [{ ...BINDING, environment: "live" }, "other_environment"],
      [{ ...BINDING, bookingId: newId("bkg") }, "other_booking"],
    ] as const) {
      expect(await sessions.verify(token, request)).toBeUndefined();
      expect(logger.info).toHaveBeenLastCalledWith({ reason }, "support.token_refused");
    }
    const later = sessionsOf(redis, new Date(NOW.getTime() + SUPPORT_SESSION_TTL_SECONDS * 1000));
    expect(await later.sessions.verify(token, BINDING)).toBeUndefined();
    expect(later.logger.info).toHaveBeenLastCalledWith({ reason: "expired" }, "support.token_refused");

    store.set(redisKeys.staffDenyAccount(ACCOUNT_ID).key, String(NOW.getTime()));
    expect(await sessions.verify(token, BINDING)).toBeUndefined();
    expect(logger.info).toHaveBeenLastCalledWith({ reason: "account_cut_off" }, "support.token_refused");
    store.set(redisKeys.staffDenyAccount(ACCOUNT_ID).key, String(NOW.getTime() - 1));
    expect(await sessions.verify(token, BINDING)).toBeDefined();

    expect(await sessions.verify(`sst_${"b".repeat(43)}`, BINDING)).toBeUndefined();
    expect(logger.info).toHaveBeenLastCalledWith({ reason: "unknown" }, "support.token_refused");
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(token);
  });

  it("answers 503 SERVICE_UNAVAILABLE when Redis cannot answer: no revocation is skipped", async () => {
    const { redis } = memoryRedis({}, true);
    const { sessions } = sessionsOf(redis);

    await expect(sessions.takeHandoff(handoffToken())).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(sessions.accountCutOff(ACCOUNT_ID)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(sessions.verify(`sst_${"c".repeat(43)}`, BINDING)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
  });
});
