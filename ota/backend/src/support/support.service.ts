// redeemSupportHandoff (OBE-196; PADR-0021 items 2, 4 and 5; the tag Support of the OTA document): the platform admin's
// server exchanges the one-time handoff that the platform issued to a holder of the reconciliation role for one
// booking for a support token bound to the OTA, the environment and the booking. The global guards resolved the
// support caller (the platform admin's key on a direct loopback connection), the role holder's IP and user agent, the
// tenant of the path (active only) and `X-Velexis-Environment`; the validation interceptor checked the input.
//
// 1. Take the handoff (`GETDEL`, support-sessions.ts): it works once, whatever happens next.
// 2. Refuse, with one answer (`401 UNAUTHENTICATED`) and the reason in the log only: an unknown, used, expired or
//    unreadable handoff; one of another tenant, environment or booking; one issued at or before the account's cut-off
//    `staffdeny:acct:<accountId>`.
// 3. In one transaction of the tenant (`tenantTx`): the booking must be the tenant's in that environment
//    (`404 NOT_FOUND`); the support token is written to Redis (its end goes into the row), then one `staff_actions` row
//    `support.handoff_redeemed` with the actor `platform_staff` (the platform account by value), the booking as target
//    and the handoff's reason. No token is answered unless the row commits (a token whose row rolls back stays unknown
//    to everyone and ends with its TTL), and a token that Redis refuses leaves no row.
//
// No key, handoff or token is ever logged or stored: Redis holds the SHA-256 of each, and the row holds neither.
import { Injectable } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { StaffActionsWriter } from "../console/staff-actions.writer";
import { TenantContext } from "../tenancy/tenant-context";
import { TenantTx } from "../tenancy/tenant-tx";
import {
  bindingProblem,
  supportCredentialRefused,
  SupportSessions,
  underCutOff,
  type SupportRefusal,
} from "./support-sessions";

/** The `staff_actions.action` of a redeemed handoff. */
export const SUPPORT_REDEEM_ACTION = "support.handoff_redeemed";

/** The answer of redeemSupportHandoff (`SupportSession` of the document). */
export interface SupportSessionAnswer {
  readonly token: string;
  readonly expiresAt: string;
  readonly tenantId: string;
  readonly environment: "test" | "live";
  readonly bookingId: string;
}

@Injectable()
export class SupportService {
  constructor(
    private readonly sessions: SupportSessions,
    private readonly tenants: TenantContext,
    private readonly tx: TenantTx,
    private readonly writer: StaffActionsWriter,
    @InjectPinoLogger(SupportService.name) private readonly logger: PinoLogger,
  ) {}

  /** Redeems `handoffToken` for `bookingId` of the request's tenant and environment (see the file header). */
  async redeem(bookingId: string, handoffToken: string): Promise<SupportSessionAnswer> {
    const tenant = this.tenants.require();
    const request = { tenantId: tenant.tenantId, environment: tenant.environment, bookingId };
    const handoff = await this.sessions.takeHandoff(handoffToken);
    if (handoff === undefined) {
      throw this.refused("unknown");
    }
    const problem = bindingProblem(handoff, request);
    if (problem !== undefined) {
      throw this.refused(problem);
    }
    if (underCutOff(handoff.issuedAt, await this.sessions.accountCutOff(handoff.accountId))) {
      throw this.refused("account_cut_off");
    }
    const issued = await this.tx.run(async (trx) => {
      const booking = await trx
        .selectFrom("bookings")
        .select("id")
        .where("id", "=", bookingId)
        .where("environment", "=", tenant.environment)
        .executeTakeFirst();
      if (booking === undefined) {
        throw new AppError("NOT_FOUND");
      }
      const opened = await this.sessions.open(handoff);
      await this.writer.record(trx, {
        action: SUPPORT_REDEEM_ACTION,
        targetType: "booking",
        targetId: bookingId,
        bookingId,
        reason: handoff.reason,
        after: {
          sessionExpiresAt: opened.session.expiresAt.toISOString(),
          handoffRequestId: handoff.requestId,
        },
        actor: { type: "platform_staff", accountId: handoff.accountId },
      });
      return opened;
    });
    this.logger.info({ bookingId, accountId: handoff.accountId }, "support.handoff_redeemed");
    return {
      token: issued.token,
      expiresAt: issued.session.expiresAt.toISOString(),
      tenantId: issued.session.tenantId,
      environment: issued.session.environment,
      bookingId: issued.session.bookingId,
    };
  }

  private refused(reason: SupportRefusal): AppError {
    this.logger.info({ reason }, "support.handoff_refused");
    return supportCredentialRefused();
  }
}
