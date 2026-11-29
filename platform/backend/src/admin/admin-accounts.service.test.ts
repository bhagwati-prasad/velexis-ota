// The pure parts of the platform admin's account support (PBE-032): the status an account shows (KI-015,
// FIX-W68-PLATFORM: the sign-in lockout writes `locked_until` and leaves `status` alone, so a running lockout is shown
// as `locked`) and the mapping of a row to the search and detail answers. The search's filter by the same rule and the
// routes are in test/integration/admin/admin-accounts.int.test.ts. PBE-091 adds the order of the reconciliation role's
// revoke (the OTA cut-off first), with every collaborator replaced by a recorder.
import { describe, expect, it } from "vitest";
import type { AdminAccountRecord } from "../auth/accounts.repository";
import {
  AdminAccountsService,
  adminAccountStatus,
  toAdminAccount,
  toAdminAccountSummary,
  toPlatformAdmin,
} from "./admin-accounts.service";
import { adminRolesOf, mayHoldAdminSession } from "./admin-auth.service";

/** The Clock's time of these tests. */
const NOW = new Date("2026-11-21T10:00:00.000Z");
const MINUTE_MS = 60 * 1000;
const at = (offsetMs: number): Date => new Date(NOW.getTime() + offsetMs);

function row(overrides: Partial<AdminAccountRecord> = {}): AdminAccountRecord {
  return {
    id: "acc_01JATESTRW0000000000000007",
    email: "anna.berg@example.com",
    email_verified_at: new Date("2026-10-01T10:05:00.000Z"),
    full_name: "Anna Berg",
    locale: "en",
    time_zone: "Europe/Oslo",
    status: "active",
    mfa_enabled: false,
    mfa_enabled_at: null,
    is_platform_admin: false,
    failed_login_count: 0,
    locked_until: null,
    last_login_at: null,
    created_at: new Date("2026-10-01T10:02:17.000Z"),
    version: 3,
    deleted_at: null,
    ...overrides,
  };
}

describe("adminAccountStatus", () => {
  it("[FIX-W68-PLATFORM AC1] shows a pending_verification or active account as locked while its lockout runs", () => {
    for (const status of ["active", "pending_verification"]) {
      expect(adminAccountStatus(row({ status, locked_until: at(15 * MINUTE_MS) }), NOW)).toBe("locked");
      expect(adminAccountStatus(row({ status, locked_until: at(1) }), NOW)).toBe("locked");
    }
  });

  it("[FIX-W68-PLATFORM AC1] shows the stored status once the lockout has ended, at its very end, and without one", () => {
    for (const status of ["active", "pending_verification"]) {
      // Sign-in lets the account in again at `locked_until` itself (`locked_until <= now` is not locked out).
      expect(adminAccountStatus(row({ status, locked_until: NOW }), NOW)).toBe(status);
      expect(adminAccountStatus(row({ status, locked_until: at(-MINUTE_MS) }), NOW)).toBe(status);
      expect(adminAccountStatus(row({ status, locked_until: null }), NOW)).toBe(status);
    }
  });

  it("[FIX-W68-PLATFORM AC1] keeps disabled and deleted whatever the lockout, and the reserved stored locked as locked", () => {
    for (const status of ["disabled", "deleted"]) {
      expect(adminAccountStatus(row({ status, locked_until: at(15 * MINUTE_MS) }), NOW)).toBe(status);
    }
    expect(adminAccountStatus(row({ status: "locked", locked_until: null }), NOW)).toBe("locked");
  });
});

describe("the account answers", () => {
  it("[FIX-W68-PLATFORM AC1] carry the status at the given time in the search and the detail, and the lockout's end", () => {
    const lockedOut = row({ failed_login_count: 5, locked_until: at(10 * MINUTE_MS) });

    expect(toAdminAccountSummary(lockedOut, NOW)).toEqual({
      id: lockedOut.id,
      email: "anna.berg@example.com",
      fullName: "Anna Berg",
      status: "locked",
      mfaEnabled: false,
      isPlatformAdmin: false,
      lastLoginAt: null,
      createdAt: "2026-10-01T10:02:17.000Z",
    });
    expect(toAdminAccount(lockedOut, NOW)).toEqual(
      expect.objectContaining({
        status: "locked",
        failedLoginCount: 5,
        lockedUntil: at(10 * MINUTE_MS).toISOString(),
        version: 3,
      }),
    );

    // Eleven minutes later the same row reads active again, with the past lockout's end still shown.
    const later = at(11 * MINUTE_MS);
    expect(toAdminAccountSummary(lockedOut, later).status).toBe("active");
    expect(toAdminAccount(lockedOut, later)).toEqual(
      expect.objectContaining({ status: "active", lockedUntil: at(10 * MINUTE_MS).toISOString() }),
    );
  });
});

// PBE-091: the reconciliation role in the answers of the admins list and in who may hold an admin session.
describe("the roles of a person on the platform admin surface", () => {
  it("[PBE-091] answers platform_admin, then reconciliation, as the person has them", () => {
    expect([
      toPlatformAdmin(row({ is_platform_admin: true }), false).roles,
      toPlatformAdmin(row(), true).roles,
      toPlatformAdmin(row({ is_platform_admin: true }), true).roles,
      adminRolesOf({ is_platform_admin: false }, false),
    ]).toEqual([["platform_admin"], ["reconciliation"], ["platform_admin", "reconciliation"], []]);
  });

  it("[PBE-091 AC2] lets an active account with MFA hold an admin session only as a platform admin or a role holder", () => {
    const account = (overrides: Partial<AdminAccountRecord> = {}) => ({
      ...row({ mfa_enabled: true, ...overrides }),
      mfa_secret_ciphertext: null,
    });

    expect([
      mayHoldAdminSession(account({ is_platform_admin: true }), false),
      mayHoldAdminSession(account(), true),
      mayHoldAdminSession(account(), false),
      mayHoldAdminSession(account({ mfa_enabled: false }), true),
      mayHoldAdminSession(account({ status: "disabled" }), true),
      mayHoldAdminSession(account({ deleted_at: NOW }), true),
      mayHoldAdminSession(undefined, true),
    ]).toEqual([true, true, false, false, false, false, false]);
  });
});

// PBE-091 step 3: the revoke writes the OTA cut-off `staffdeny:acct:<accountId>` first, as adminDisableAccount does, and
// only then ends the role row, revokes the admin sessions and writes the audit row, in one transaction. Every
// collaborator is a recorder, so the test sees the order and what a failed cut-off leaves untouched.
describe("adminRevokeReconciliationRole's order", () => {
  const HOLDER = "acc_01JATESTRW0000000000000009";
  const ADMIN = "acc_01JATESTRW0000000000000001";

  function revokeWith(redisSet: () => Promise<unknown>) {
    const calls: string[] = [];
    const record =
      <T>(name: string, value: T) =>
      (): Promise<T> => {
        calls.push(name);
        return Promise.resolve(value);
      };
    const accounts = {
      holdsStaffRole: record("read the role row", true),
      lockAdminAccount: record("lock the account", row({ id: HOLDER, mfa_enabled: true })),
      lockCurrentStaffRole: record("lock the role row", {
        id: "psr_01JATESTRW0000000000000009",
        granted_at: NOW,
      }),
      endStaffRole: record("end the role row", true),
    };
    const sessions = { revokeAllOfAccountForAudience: record("revoke the admin sessions", 1) };
    const audit = { record: record("write the audit row", undefined) };
    const redis = {
      set: (key: string) => {
        calls.push(`write ${key}`);
        return redisSet();
      },
    };
    const trx = { name: "the transaction" };
    const db = { transaction: () => ({ execute: <T>(work: (t: typeof trx) => Promise<T>) => work(trx) }) };
    const service = new AdminAccountsService(
      accounts as never,
      sessions as never,
      {} as never,
      audit as never,
      {} as never,
      {} as never,
      {} as never,
      { now: () => NOW } as never,
      db as never,
      redis as never,
      {} as never,
    );
    return {
      calls,
      revoke: () => service.revokeReconciliationRole({ sub: ADMIN }, HOLDER, { reason: "Left the team." }),
    };
  }

  it("[PBE-091 AC4] writes staffdeny:acct:<accountId> before the transaction ends the role row", async () => {
    const { calls, revoke } = revokeWith(() => Promise.resolve("OK"));

    await revoke();

    expect(calls).toEqual([
      "read the role row",
      `write staffdeny:acct:${HOLDER}`,
      "lock the account",
      "lock the role row",
      "end the role row",
      "revoke the admin sessions",
      "write the audit row",
    ]);
  });

  it("[PBE-091 AC4] ends nothing, revokes nothing and audits nothing when the cut-off cannot be written", async () => {
    const { calls, revoke } = revokeWith(() => Promise.reject(new Error("Redis is down")));

    await expect(revoke()).rejects.toThrow("Redis is down");

    expect(calls).toEqual(["read the role row", `write staffdeny:acct:${HOLDER}`]);
  });
});
