import type { components } from "@velexis/api-types/platform";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { AdminList, type AdminRole, type AdminRow, type RevokeRule } from "@/app/(app)/admins/admin-list";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { platformApi } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { ADMIN_LIST_STRINGS as S } from "@/lib/strings";

export const metadata: Metadata = { title: S.title };

type PlatformAdmin = components["schemas"]["PlatformAdmin"];

/**
 * The roles of a row (PBE-091). The API always answers `roles`; a row without them comes from an API before PBE-091,
 * whose list held platform admins only (Proposed (lead), made after the owner's go for wave 75 and named in the wave's
 * report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 76 ("start the next
 * development wave")).
 */
function rolesOf(admin: PlatformAdmin): readonly AdminRole[] {
  return admin.roles ?? ["platform_admin"];
}

/**
 * Whether the admin rights of `admin` can be revoked by the signed-in admin `selfId`: never one's own rights, and never
 * the last admin's (the API refuses both with `FORBIDDEN`). Since PBE-091 the list holds the holders of the
 * reconciliation role too, so "last" counts the platform admins of the list only. The list has no status; when another
 * admin is disabled, the API still refuses the last active one (`last_admin`), and the action words it.
 */
function revokeRule(admin: PlatformAdmin, admins: readonly PlatformAdmin[], selfId: string): RevokeRule {
  if (admin.accountId === selfId) {
    return "self";
  }
  const platformAdmins = admins.filter((row) => rolesOf(row).includes("platform_admin"));
  return platformAdmins.length <= 1 ? "last_admin" : "allowed";
}

/**
 * `/admins` (README §2, PF-86; PAD-024): every platform admin and every holder of the reconciliation role
 * (`adminListAdmins`, by name, not paginated), each with its roles, with **Grant admin rights** and **Grant the
 * reconciliation role** (an existing account's e-mail address and a reason, with the step-up), **Revoke** on each
 * platform admin's row (the step-up) and **Revoke the role** on each holder's row (a reason and the step-up). The page
 * asks `adminGetMe` for the signed-in admin, so its own row (and the last admin's) has the admin revoke button disabled
 * with a note: revoking oneself is not offered. When either call fails, the page shows the failure instead of the list,
 * since it could not tell which row is the admin's own; a holder of the role who is no platform admin gets the API's
 * `403` and its "not allowed" text (the page is not in their menu). The client component gets the fields the table
 * shows, each row's roles and its rule.
 */
export default async function AdminsPage() {
  const api = await platformApi();
  const [admins, me] = await Promise.all([api.GET("/v1/admin/admins"), api.GET("/v1/admin/me")]);
  const ended = [admins.error?.code, me.error?.code].some(
    (code) => code === "UNAUTHENTICATED" || code === "TOKEN_EXPIRED",
  );
  if (ended) {
    redirect("/sign-in");
  }
  const failure = admins.error ?? me.error;
  const list = admins.data?.data;
  const selfId = me.data?.id;

  return (
    <div className="mx-auto grid max-w-6xl gap-6">
      <div className="grid gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">{S.title}</h1>
        <p className="text-muted-foreground">{S.intro}</p>
      </div>
      {failure !== undefined || list === undefined || selfId === undefined ? (
        <Alert variant="destructive">
          <AlertTitle>{S.unavailableTitle}</AlertTitle>
          <AlertDescription>{errorMessage(failure ?? "INTERNAL_ERROR")}</AlertDescription>
        </Alert>
      ) : (
        <AdminList
          admins={list.map((admin): AdminRow => ({
            accountId: admin.accountId,
            email: admin.email,
            fullName: admin.fullName,
            mfaEnabled: admin.mfaEnabled,
            lastLoginAt: admin.lastLoginAt,
            roles: rolesOf(admin),
            revoke: revokeRule(admin, list, selfId),
          }))}
        />
      )}
    </div>
  );
}
