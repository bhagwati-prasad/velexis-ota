"use client";

import type { components } from "@velexis/api-types/platform";
import Link from "next/link";
import { useId, useState } from "react";

import {
  grantAdmin,
  grantReconciliationRole,
  revokeAdmin,
  revokeReconciliationRole,
  type AdminActionState,
} from "@/app/(app)/admins/actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DateTime } from "@/components/date-time";
import { ReasonDialog } from "@/components/reason-dialog";
import { useStepUpAction } from "@/components/step-up-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ADMIN_LIST_STRINGS as S, ADMIN_ROLE_LABELS } from "@/lib/strings";

/** A role on the admin surface (PBE-091): `platform_admin` or `reconciliation`. */
export type AdminRole = components["schemas"]["AdminRole"];

/** Whether a row's admin rights can be revoked here: never one's own, never the last admin's (PF-86). */
export type RevokeRule = "allowed" | "self" | "last_admin";

/** One platform admin or holder of the reconciliation role as the list shows it. */
export interface AdminRow {
  readonly accountId: string;
  readonly email: string;
  readonly fullName: string;
  readonly mfaEnabled: boolean;
  readonly lastLoginAt: string | null;
  /** The person's roles in the API's order (PBE-091): the row offers each role's own revoke. */
  readonly roles: readonly AdminRole[];
  /**
   * Whether the admin rights can be revoked here; read only for a platform admin, since a row offers the admin
   * Revoke only to one (PAD-024).
   */
  readonly revoke: RevokeRule;
}

/** What the list's last action was: one of the four of `actions.ts`. */
type ActionKind = Extract<AdminActionState, { status: "done" }>["action"];

const IDLE: AdminActionState = { status: "idle" };

/** The outcome of a done action, in the admin's words. */
const DONE_MESSAGES: Readonly<Record<ActionKind, (name: string) => string>> = {
  grant: S.granted,
  revoke: S.revoked,
  grant_role: S.roleGranted,
  revoke_role: S.roleRevoked,
};

function Outcome({ state }: { readonly state: AdminActionState | undefined }) {
  if (state === undefined || state.status === "idle") {
    return null;
  }
  if (state.status === "failed") {
    return (
      <Alert variant="destructive" data-notice="failed" data-code={state.code}>
        <AlertDescription>{state.message}</AlertDescription>
      </Alert>
    );
  }
  return (
    <p
      role="status"
      data-notice="done"
      data-account={state.accountId}
      className="rounded-lg border px-4 py-3 text-sm font-medium"
    >
      {DONE_MESSAGES[state.action](state.name)}
    </p>
  );
}

/** The e-mail field of the grant dialog; its value travels in the dialog's `FormData` with the reason. */
function EmailField() {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{S.emailLabel}</Label>
      <p id={hintId} className="text-sm text-muted-foreground">
        {S.emailHint}
      </p>
      <Input
        id={id}
        name="email"
        type="email"
        maxLength={254}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={hintId}
      />
    </div>
  );
}

/** The note next to a revoke button that is disabled. */
const REVOKE_NOTES: Readonly<Record<Exclude<RevokeRule, "allowed">, string>> = {
  self: S.selfNote,
  last_admin: S.lastAdminNote,
};

/** A person's roles in words, in the API's order. */
function Roles({ roles }: { readonly roles: readonly AdminRole[] }) {
  return (
    <ul className="grid gap-1">
      {roles.map((role) => (
        <li key={role} data-role={role}>
          {ADMIN_ROLE_LABELS[role]}
        </li>
      ))}
    </ul>
  );
}

export interface AdminListProps {
  /**
   * The platform admins and the holders of the reconciliation role, by name, each with its roles and whether its admin
   * rights can be revoked here.
   */
  readonly admins: readonly AdminRow[];
}

/**
 * The platform admins, the holders of the reconciliation role and their four actions (README §2 `/admins`, PF-86;
 * PAD-024 for the role, PADR-0021 item 4):
 *
 * - **Grant admin rights** and **Grant the reconciliation role** (`ReasonDialog` with the account's e-mail address;
 *   the API asks for the step-up, so `StepUpDialog` follows and the same address and reason go again);
 * - **Revoke** per platform admin (`ConfirmDialog`, then the step-up the API asks for). The button is disabled, with a
 *   note, on the admin's own row and on the last admin's: revoking oneself is not offered;
 * - **Revoke the role** per holder of the role (`ReasonDialog`, which says what a revoke does, then the step-up).
 *
 * A row offers the admin Revoke only to a platform admin, and the role's revoke only to a holder of the role
 * (Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
 * it; 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave")). The outcome of the
 * last action stays above the table while the revalidated page shows the people as they are now.
 */
export function AdminList({ admins }: AdminListProps) {
  const grant = useStepUpAction(grantAdmin, IDLE);
  const revoke = useStepUpAction(revokeAdmin, IDLE);
  const grantRole = useStepUpAction(grantReconciliationRole, IDLE);
  const revokeRole = useStepUpAction(revokeReconciliationRole, IDLE);
  const actions = { grant, revoke, grant_role: grantRole, revoke_role: revokeRole } as const;
  const [latest, setLatest] = useState<ActionKind | undefined>(undefined);
  const pending = Object.values(actions).some((action) => action.isPending);
  const outcome = latest === undefined ? undefined : actions[latest].state;

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <ReasonDialog
          trigger={<Button disabled={pending}>{S.grant}</Button>}
          title={S.grantTitle}
          description={S.grantDescription}
          confirmLabel={S.grantConfirm}
          destructive={false}
          onConfirm={(formData) => {
            setLatest("grant");
            grant.dispatch(formData);
          }}
        >
          <EmailField />
        </ReasonDialog>
        <ReasonDialog
          trigger={
            <Button variant="outline" disabled={pending}>
              {S.grantRole}
            </Button>
          }
          title={S.grantRoleTitle}
          description={S.grantRoleDescription}
          confirmLabel={S.grantRoleConfirm}
          destructive={false}
          onConfirm={(formData) => {
            setLatest("grant_role");
            grantRole.dispatch(formData);
          }}
        >
          <EmailField />
        </ReasonDialog>
        {pending ? <span className="text-sm text-muted-foreground">{S.working}</span> : null}
      </div>
      <Outcome state={outcome} />
      {admins.length === 0 ? (
        <p className="text-sm text-muted-foreground">{S.empty}</p>
      ) : (
        <Table>
          <TableCaption className="sr-only">{S.caption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{S.columnName}</TableHead>
              <TableHead scope="col">{S.columnEmail}</TableHead>
              <TableHead scope="col">{S.columnRoles}</TableHead>
              <TableHead scope="col">{S.columnMfa}</TableHead>
              <TableHead scope="col">{S.columnLastLogin}</TableHead>
              <TableHead scope="col">{S.columnAction}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {admins.map((admin) => {
              const noteId = `revoke-note-${admin.accountId}`;
              const platformAdmin = admin.roles.includes("platform_admin");
              const holder = admin.roles.includes("reconciliation");
              return (
                <TableRow key={admin.accountId} className="align-top" data-admin={admin.accountId}>
                  <TableCell>
                    <span className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/accounts/${encodeURIComponent(admin.accountId)}`}
                        className="font-medium underline-offset-4 hover:underline focus-visible:underline"
                      >
                        {admin.fullName}
                      </Link>
                      {admin.revoke === "self" ? <Badge variant="secondary">{S.you}</Badge> : null}
                    </span>
                  </TableCell>
                  <TableCell className="break-all">{admin.email}</TableCell>
                  <TableCell>
                    <Roles roles={admin.roles} />
                  </TableCell>
                  <TableCell>
                    {admin.mfaEnabled ? S.mfaOn : <span className="text-muted-foreground">{S.mfaOff}</span>}
                  </TableCell>
                  <TableCell>
                    {admin.lastLoginAt === null ? (
                      <span className="text-muted-foreground">{S.never}</span>
                    ) : (
                      <DateTime value={admin.lastLoginAt} />
                    )}
                  </TableCell>
                  <TableCell>
                    <span className="grid justify-items-start gap-2">
                      {!platformAdmin ? null : admin.revoke === "allowed" ? (
                        <ConfirmDialog
                          trigger={
                            <Button variant="outline" size="sm" disabled={pending}>
                              {S.revoke}
                              <span className="sr-only">{S.revokeSuffix(admin.fullName)}</span>
                            </Button>
                          }
                          title={S.revokeTitle(admin.fullName)}
                          description={holder ? S.revokeDescriptionHolder : S.revokeDescription}
                          confirmLabel={S.revokeConfirm}
                          onConfirm={() => {
                            const formData = new FormData();
                            formData.set("accountId", admin.accountId);
                            formData.set("name", admin.fullName);
                            setLatest("revoke");
                            revoke.dispatch(formData);
                          }}
                        />
                      ) : (
                        <span className="grid gap-1">
                          <Button variant="outline" size="sm" disabled aria-describedby={noteId}>
                            {S.revoke}
                            <span className="sr-only">{S.revokeSuffix(admin.fullName)}</span>
                          </Button>
                          <span
                            id={noteId}
                            className="max-w-48 text-xs whitespace-normal text-muted-foreground"
                          >
                            {REVOKE_NOTES[admin.revoke]}
                          </span>
                        </span>
                      )}
                      {holder ? (
                        <ReasonDialog
                          trigger={
                            <Button variant="outline" size="sm" disabled={pending}>
                              {S.revokeRole}
                              <span className="sr-only">{S.revokeRoleSuffix(admin.fullName)}</span>
                            </Button>
                          }
                          title={S.revokeRoleTitle(admin.fullName)}
                          description={S.revokeRoleDescription}
                          confirmLabel={S.revokeRoleConfirm}
                          onConfirm={(formData) => {
                            setLatest("revoke_role");
                            revokeRole.dispatch(formData);
                          }}
                        >
                          <input type="hidden" name="accountId" value={admin.accountId} />
                          <input type="hidden" name="name" value={admin.fullName} />
                        </ReasonDialog>
                      ) : null}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {grant.stepUpDialog}
      {revoke.stepUpDialog}
      {grantRole.stepUpDialog}
      {revokeRole.stepUpDialog}
    </div>
  );
}
