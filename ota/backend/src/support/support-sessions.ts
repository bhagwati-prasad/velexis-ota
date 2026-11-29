// The support handoffs and support tokens of the reconciliation role (OBE-196; PADR-0021 items 2, 4 and 5, the lead's
// ruling S17; ota/docs/architecture.md §3.1 and §7). Everything here lives in Redis; no tenant or platform table.
//
// - The handoff. The platform API (createSupportHandoff, PBE-093) stores `support:handoff:<sha256(token)>` =
//   `{v: 1, tenantId, environment, bookingId, accountId, reason, requestId, issuedAt}` for 60 s (`SET … EX 60 NX`);
//   `takeHandoff` takes it with `GETDEL`, so a handoff works once, whatever the outcome of the redeem. The token is
//   `sho_` and 43 base64url characters (256 random bits); only its SHA-256 is ever used as a key.
// - The support token. A redeemed handoff opens `support:session:<sha256(token)>` = `{v: 1, tenantId, environment,
//   bookingId, accountId, reason, handoffRequestId, createdAt, expiresAt}` for 15 minutes (`SET … EX 900 NX`); the
//   token is `sst_` and 43 base64url characters and is answered once, to the platform admin's server.
// - Every support call names the tenant, the environment and the booking (its path and `X-Velexis-Environment`):
//   `verify` refuses a token bound to other ones, an ended token, and a token created at or before the account's
//   cut-off `staffdeny:acct:<accountId>` (the platform's sign out everywhere, a password change or reset, an MFA reset
//   or a disabled account; PADR-0007); the redeem refuses a handoff issued at or before it.
//
// The handoff key is the lead's ruling S17 (Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28,
// ADR-0030 item 26). The two token formats, the handoff's value, the session key and its 15 minutes and the one
// `401` for every refusal are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report,
// where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals").
//
// A Redis that cannot answer refuses with `503 SERVICE_UNAVAILABLE`: a revocation that cannot be checked is never
// skipped. No token, handoff or reason is ever logged; the refusals log their reason only.
import { Inject, Injectable } from "@nestjs/common";
import { generateToken, sha256Hex } from "@velexis/crypto";
import { AppError } from "@velexis/errors";
import type { Redis } from "ioredis";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { REDIS_CLIENT } from "../common/redis/redis.module";
import { redisKeys, SUPPORT_SESSION_TTL_SECONDS } from "../common/redis/redis.keys";
import { cutOffOf } from "../identity/staff/staff-sessions";
import type { TenantEnvironment } from "../tenancy/tenant-context";

/** The handoff token as the platform issues it (`generateToken("sho", 32)`). */
export const SUPPORT_HANDOFF_PATTERN = /^sho_[A-Za-z0-9_-]{43}$/;
/** The support token as the redeem answers it (`generateToken("sst", 32)`). */
export const SUPPORT_TOKEN_PATTERN = /^sst_[A-Za-z0-9_-]{43}$/;
const SUPPORT_TOKEN_PREFIX = "sst";

const ULID = "[0-9A-HJKMNP-TV-Z]{26}";
const TENANT_ID = new RegExp(`^ten_${ULID}$`);
const BOOKING_ID = new RegExp(`^bkg_${ULID}$`);
const ACCOUNT_ID = new RegExp(`^acc_${ULID}$`);
/** The reason the platform accepts (PBE-093: 5 to 500 characters). */
const MAX_REASON = 500;

/** What one booking, one environment and one OTA a handoff or a token is bound to. */
export interface SupportBinding {
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
  readonly bookingId: string;
}

/** A handoff as the platform wrote it (the value of `support:handoff:<sha256>`). */
export interface SupportHandoff extends SupportBinding {
  readonly accountId: string;
  readonly reason: string;
  readonly requestId: string | null;
  readonly issuedAt: Date;
}

/** An open support token (the value of `support:session:<sha256>`). */
export interface SupportSession extends SupportBinding {
  readonly accountId: string;
  readonly reason: string;
  readonly handoffRequestId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** A support token just opened: the token itself (answered once) and its session. */
export interface IssuedSupportSession {
  readonly token: string;
  readonly session: SupportSession;
}

/** Why a handoff or a support token is refused (logged, never answered). */
export type SupportRefusal =
  | "unknown"
  | "unreadable"
  | "other_tenant"
  | "other_environment"
  | "other_booking"
  | "account_cut_off"
  | "expired";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const instantOf = (value: unknown): Date | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time);
};

const isEnvironment = (value: unknown): value is TenantEnvironment => value === "test" || value === "live";

const isReason = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_REASON;

/** The value of a `support:handoff:` key, or `undefined` when it is not one the platform writes. */
export function parseSupportHandoff(raw: string | null): SupportHandoff | undefined {
  if (raw === null) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value["v"] !== 1) {
    return undefined;
  }
  const { tenantId, environment, bookingId, accountId, reason, requestId } = value;
  const issuedAt = instantOf(value["issuedAt"]);
  if (
    typeof tenantId !== "string" ||
    !TENANT_ID.test(tenantId) ||
    !isEnvironment(environment) ||
    typeof bookingId !== "string" ||
    !BOOKING_ID.test(bookingId) ||
    typeof accountId !== "string" ||
    !ACCOUNT_ID.test(accountId) ||
    !isReason(reason) ||
    !(requestId === undefined || requestId === null || typeof requestId === "string") ||
    issuedAt === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    tenantId,
    environment,
    bookingId,
    accountId,
    reason,
    requestId: typeof requestId === "string" ? requestId : null,
    issuedAt,
  });
}

/** The value of a `support:session:` key, or `undefined` when it is not one this file writes. */
export function parseSupportSession(raw: string | null): SupportSession | undefined {
  if (raw === null) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value["v"] !== 1) {
    return undefined;
  }
  const { tenantId, environment, bookingId, accountId, reason, handoffRequestId } = value;
  const createdAt = instantOf(value["createdAt"]);
  const expiresAt = instantOf(value["expiresAt"]);
  if (
    typeof tenantId !== "string" ||
    !TENANT_ID.test(tenantId) ||
    !isEnvironment(environment) ||
    typeof bookingId !== "string" ||
    !BOOKING_ID.test(bookingId) ||
    typeof accountId !== "string" ||
    !ACCOUNT_ID.test(accountId) ||
    !isReason(reason) ||
    !(handoffRequestId === null || typeof handoffRequestId === "string") ||
    createdAt === undefined ||
    expiresAt === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    tenantId,
    environment,
    bookingId,
    accountId,
    reason,
    handoffRequestId,
    createdAt,
    expiresAt,
  });
}

/** Why `bound` is not bound to `request`, or `undefined` when it is (the three, in this order). */
export function bindingProblem(bound: SupportBinding, request: SupportBinding): SupportRefusal | undefined {
  if (bound.tenantId !== request.tenantId) {
    return "other_tenant";
  }
  if (bound.environment !== request.environment) {
    return "other_environment";
  }
  return bound.bookingId === request.bookingId ? undefined : "other_booking";
}

/** True when an instant falls under the account's cut-off (epoch ms): at or before it. */
export const underCutOff = (at: Date, cutOff: number | undefined): boolean =>
  cutOff !== undefined && at.getTime() <= cutOff;

/** The one answer of every refused handoff or support token (see the file header): `401 UNAUTHENTICATED`. */
export function supportCredentialRefused(): AppError {
  return new AppError("UNAUTHENTICATED", {
    message:
      "The support handoff or token is unknown, expired, already used, revoked, or was issued for another OTA, environment or booking.",
  });
}

@Injectable()
export class SupportSessions {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly clock: Clock,
    @InjectPinoLogger(SupportSessions.name) private readonly logger: PinoLogger,
  ) {}

  /** Takes the handoff (`GETDEL`): its value, or `undefined` when it is unknown, used, expired or unreadable. */
  async takeHandoff(token: string): Promise<SupportHandoff | undefined> {
    if (!SUPPORT_HANDOFF_PATTERN.test(token)) {
      return undefined;
    }
    const raw = await this.command(() => this.redis.getdel(redisKeys.supportHandoff(sha256Hex(token)).key));
    const handoff = parseSupportHandoff(raw);
    if (raw !== null && handoff === undefined) {
      // Not a value the platform writes (another version?): the handoff is used up either way.
      this.logger.warn({ reason: "unreadable" }, "support.handoff_refused");
    }
    return handoff;
  }

  /**
   * The account's cut-off `staffdeny:acct:<accountId>` (epoch ms; `Infinity` when unreadable, which refuses), or
   * `undefined` without one.
   */
  async accountCutOff(accountId: string): Promise<number | undefined> {
    const [raw] = await this.command(() => this.redis.mget(redisKeys.staffDenyAccount(accountId).key));
    return cutOffOf(raw ?? null);
  }

  /** Opens a support token bound to the handoff's tenant, environment and booking (`SET … EX 900 NX`). */
  async open(handoff: SupportHandoff): Promise<IssuedSupportSession> {
    const createdAt = this.clock.now();
    const session: SupportSession = Object.freeze({
      tenantId: handoff.tenantId,
      environment: handoff.environment,
      bookingId: handoff.bookingId,
      accountId: handoff.accountId,
      reason: handoff.reason,
      handoffRequestId: handoff.requestId,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + SUPPORT_SESSION_TTL_SECONDS * 1000),
    });
    const { token, hash } = generateToken(SUPPORT_TOKEN_PREFIX, 32);
    const key = redisKeys.supportSession(hash);
    const value = JSON.stringify({
      v: 1,
      ...session,
      createdAt: session.createdAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
    });
    const written = await this.command(() => this.redis.set(key.key, value, "EX", key.ttlSeconds, "NX"));
    if (written !== "OK") {
      // 256 random bits never collide; a key that exists is a broken random source, never reused.
      throw new AppError("SERVICE_UNAVAILABLE");
    }
    return Object.freeze({ token, session });
  }

  /**
   * The session of a support token for a call on `request`, or `undefined` with the reason logged (an unknown, ended
   * or revoked token, or one bound to another tenant, environment or booking; see the file header). The support
   * operations of OBE-197 and after check every call with it.
   */
  async verify(token: string, request: SupportBinding): Promise<SupportSession | undefined> {
    if (!SUPPORT_TOKEN_PATTERN.test(token)) {
      return this.refuse("unknown");
    }
    const [raw] = await this.command(() => this.redis.mget(redisKeys.supportSession(sha256Hex(token)).key));
    const session = parseSupportSession(raw ?? null);
    if (session === undefined) {
      return this.refuse(raw === null || raw === undefined ? "unknown" : "unreadable");
    }
    const problem = bindingProblem(session, request);
    if (problem !== undefined) {
      return this.refuse(problem);
    }
    if (session.expiresAt.getTime() <= this.clock.now().getTime()) {
      return this.refuse("expired");
    }
    if (underCutOff(session.createdAt, await this.accountCutOff(session.accountId))) {
      return this.refuse("account_cut_off");
    }
    return session;
  }

  private refuse(reason: SupportRefusal): undefined {
    this.logger.info({ reason }, "support.token_refused");
    return undefined;
  }

  /** A Redis command; a failure is `503 SERVICE_UNAVAILABLE` (a revocation is never skipped). */
  private async command<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw new AppError("SERVICE_UNAVAILABLE", { cause: error });
    }
  }
}
