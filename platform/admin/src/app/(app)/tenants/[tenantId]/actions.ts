"use server";

import type { components } from "@velexis/api-types/platform";
import type { PlatformErrorCode } from "@velexis/errors";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { platformApi, type ApiError } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
  ASSIGN_OFFICE_STRINGS,
  CONNECTION_SETTINGS_STRINGS,
  CONNECTION_STATUS_STRINGS,
  DAILY_LIMIT_STRINGS,
  LIFECYCLE_STRINGS,
  MIGRATE_STRINGS,
  NOTES_STRINGS,
  REASON_MAX_LENGTH,
  REASON_MIN_LENGTH,
  REASON_STRINGS,
  SUPPLY_DAILY_LIMIT_MAX,
  SUPPLY_ID_STRINGS,
  SUPPLY_STATE_STRINGS,
  SUPPLY_STRINGS,
  TENANT_ACTION_STRINGS,
} from "@/lib/strings";

/**
 * The server actions of `/tenants/[tenantId]` (README §2 tenant key actions, §4; PADR-0014, PF-82): suspend and
 * resume (**reason**), migrate, disable or enable a connection (**reason**), edit the internal notes and the legal
 * name (`If-Match`), and assign an office of the pool to an OTA whose Amadeus connection waits for one. The supply tab
 * (PAD-019) adds the per-tenant switch of a supply source (**reason**), the OTA's daily limit (**reason**), the
 * rotation of a source's supply id and the look-up of any supply id, and the ticketing defaults and monitored queues of
 * an OTA's Velexis Amadeus connection (`If-Match`; PAD-025).
 *
 * Every action checks its form with Zod before it calls the platform API, so an action called with made-up fields
 * sends nothing. A reason is checked as `AdminReason` counts it (5 to 500 code points after trimming), as
 * `ReasonDialog` does in the browser. An ended session goes to `/sign-in` and back to the tenant; `REAUTH_REQUIRED`
 * returns the previous state with `stepUp: true`, so `useStepUpAction` asks for a TOTP code and runs the action again
 * with the same form data. A success revalidates the tenant's page, so the page shows the new status, connection and
 * jobs (Next.js renders it again with the action's answer). The states carry only what the forms show, in the admin's
 * own words: never the API's message, and nothing of the answer the page does not show.
 */

type Schemas = components["schemas"];

/** What the forms show of the job an action created, as the jobs tab shows it. */
export interface JobOutcome {
  readonly id: string;
  readonly kind: Schemas["ProvisioningJobKind"];
  readonly status: Schemas["ProvisioningJobStatus"];
  readonly step: string | null;
}

/** A refused action, in the admin's words. */
export interface ActionFailure {
  readonly status: "failed";
  /** The error code, for tests and the `data-code` of the notice; never shown. */
  readonly code: PlatformErrorCode;
  readonly message: string;
}

/** The action's call answered `REAUTH_REQUIRED`: `useStepUpAction` asks for a TOTP code and runs it again. */
interface StepUpFlag {
  readonly stepUp?: true;
}

/** Nothing ran yet. */
interface Idle {
  readonly status: "idle";
}

/** The state of the suspend form and of the resume form. */
export type LifecycleState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        readonly action: "suspend" | "resume";
        /** The OTA's status after the change (`suspended`, `active`). */
        readonly tenantStatus: Schemas["TenantStatus"];
        /** The `suspend` or `resume` job that carries the OTA worker's part. */
        readonly job: JobOutcome;
      }
    | ActionFailure
  );

/** The state of the migrate form. */
export type MigrateState = StepUpFlag &
  (
    | Idle
    | { readonly status: "done"; readonly job: JobOutcome }
    | (ActionFailure & {
        /** A problem with the target version, shown at its field. */
        readonly fieldError?: string;
      })
  );

/** The connection kinds of `adminSetConnectionStatus`. */
export type ConnectionKind = "amadeus" | "payment";

/** The state of a connection's disable or enable form. */
export type ConnectionStatusState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        readonly kind: "amadeus";
        readonly connectionStatus: Schemas["AmadeusConnection"]["status"];
      }
    | {
        readonly status: "done";
        readonly kind: "payment";
        readonly connectionStatus: Schemas["PaymentConnection"]["status"];
      }
    | ActionFailure
  );

/** The fields of the notes form. */
export type NotesField = "notes" | "legalName";

/** The values of the notes form as typed; an empty field clears the value. */
export type NotesValues = Readonly<Record<NotesField, string>>;

/** The state of the notes form. */
export interface NotesState extends StepUpFlag {
  readonly status: "idle" | "saved" | "failed";
  /** The error code of a failure, for tests and the `data-code` of the notice; never shown. */
  readonly code?: PlatformErrorCode;
  /** The tenant version the next submission sends in `If-Match` (the saved one after a success). */
  readonly version: number;
  /** What the fields show: the saved values after a success, what was sent after a failure. */
  readonly values: NotesValues;
  /** Messages per field, in the admin's own words. */
  readonly fieldErrors: Readonly<Partial<Record<NotesField, string>>>;
  /** A problem that belongs to no field (stale version, rate limit, API unavailable). */
  readonly message?: string;
}

/** The state of the assign-an-office form. */
export type AssignOfficeState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        /** The 9-character Amadeus office id that was assigned. */
        readonly officeId: string;
        /** The status of the OTA's Amadeus connection of the office's environment, now `active`. */
        readonly connectionStatus: Schemas["AmadeusConnection"]["status"];
      }
    | ActionFailure
  );

/** The state of a supply source's per-tenant switch (PAD-019 step 3). */
export type SupplySourceStateState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        /** The per-tenant switch after the change. */
        readonly salesEnabled: boolean;
        /** Whether the source sells for the OTA now, every level considered. */
        readonly sells: boolean;
      }
    | ActionFailure
  );

/** The state of the daily limit form (PAD-019 step 4). */
export type DailyLimitState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        /** The OTA's daily limit after the change, in minor units of the wallet's currency per UTC day. */
        readonly amount: number;
      }
    | (ActionFailure & {
        /** A problem with the amount, shown at its field. */
        readonly fieldError?: string;
      })
  );

/** The state of a source's "Rotate id" (PAD-019 step 5). */
export type RotateSupplyIdState = StepUpFlag &
  (
    | Idle
    | {
        readonly status: "done";
        /** The source's new current supply id. */
        readonly supplyId: string | null;
        /** The id that was current before, which still resolves; `null` when the source had none. */
        readonly previousSupplyId: string | null;
      }
    | ActionFailure
  );

/** What the look-up shows of `adminResolveSupplyId`'s answer: the id's dates and its source, without the history. */
export interface SupplyIdResolution {
  readonly supplyId: string;
  readonly current: boolean;
  readonly issuedAt: string;
  readonly retiredAt: string | null;
  readonly source: {
    readonly id: string;
    readonly supplierId: string;
    readonly environment: Schemas["Environment"];
    readonly credentialSource: Schemas["AdminSupplySource"]["credentialSource"];
    /** The OTA whose own account it is; `null` for one of Velexis's sources. */
    readonly tenant: { readonly id: string; readonly key: string; readonly name: string } | null;
    readonly supplyId: string | null;
  };
}

/** The state of the supply id look-up (PAD-019 step 5). */
export type ResolveSupplyIdState = StepUpFlag &
  (
    | Idle
    | ({ readonly status: "done" } & SupplyIdResolution)
    | (ActionFailure & {
        /** A problem with the id typed, shown at its field. */
        readonly fieldError?: string;
      })
  );

// ---- Form fields ------------------------------------------------------------------------------------------------

/** `AdminTenantId`, `AmadeusOfficeRowId` and `TenantMigrationVersion` of the platform document. */
const TENANT_ID = z.string().regex(/^ten_[0-9A-HJKMNP-TV-Z]{26}$/);
const OFFICE_ROW_ID = z.string().regex(/^amo_[0-9A-HJKMNP-TV-Z]{26}$/);
const TARGET_VERSION = /^[0-9]{4,14}(_[a-z0-9_]+)?$/;
/** The longest `TenantMigrationVersion` the form accepts: a 14-digit number and a name (file names stay short). */
const TARGET_VERSION_MAX_LENGTH = 128;
/** `SuspendTenantRequest.suspensionReason`: `billing` is set by billing sync only (PADR-0014 item 1). */
const SUSPENSION_REASON = z.enum(["abuse", "request", "admin"]);
const CONNECTION_KIND = z.enum(["amadeus", "payment"]);
const ENVIRONMENT = z.enum(["test", "live"]);
/** `SetConnectionStatusRequest.status`. */
const CONNECTION_TARGET = z.enum(["active", "disabled"]);
/** A tenant version as the notes form carries it (`AdminTenant.version`, at least 1). */
const VERSION = /^[1-9][0-9]{0,14}$/;
/** `LegalName` and the notes of `UpdateAdminTenantRequest`. */
const LEGAL_NAME_MAX = 200;
const NOTES_MAX = 4000;
/** `SupplySourceId` and `SupplyId` of the platform document. */
const SUPPLY_SOURCE_ID = z.string().regex(/^ssr_[0-9A-HJKMNP-TV-Z]{26}$/);
const SUPPLY_ID = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;
/** `SetSupplySourceStateRequest.salesEnabled` as the switch's hidden field carries it. */
const SALES_ENABLED = z.enum(["true", "false"]);
/** A daily limit as typed: digits only (`SupplyDailyLimitAmount` is a whole number from 0). */
const DAILY_LIMIT_DIGITS = /^[0-9]+$/;

/** A text field of the submission; a file or a missing field reads as empty. */
function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** The length of a text as the API's JSON Schema counts it: Unicode code points. */
function codePoints(value: string): number {
  return [...value].length;
}

/**
 * What is wrong with `value` as an `AdminReason` (5–500 code points after trimming), or `undefined`. The same rule as
 * `reasonProblem` of `ReasonDialog`, which a server module cannot import (it is a client module).
 */
function reasonProblem(value: string): string | undefined {
  const length = codePoints(value.trim());
  if (length === 0) {
    return REASON_STRINGS.required;
  }
  if (length < REASON_MIN_LENGTH) {
    return REASON_STRINGS.tooShort;
  }
  return length > REASON_MAX_LENGTH ? REASON_STRINGS.tooLong : undefined;
}

/** A form that cannot be sent as it is. */
function invalid(message: string): ActionFailure {
  return { status: "failed", code: "VALIDATION_FAILED", message };
}

// ---- Answers ------------------------------------------------------------------------------------------------------

/** The page of the tenant, which every action revalidates and an ended session returns to. */
function tenantPath(tenantId: string): string {
  return `/tenants/${tenantId}`;
}

/** The admin's message for a `CONFLICT` by its `details.reason`, and for other codes of one action. */
interface FailureMessages {
  readonly conflicts?: Readonly<Record<string, string>>;
  /**
   * The `details.reason` of other codes, worded, as PAD-024's `REASONS` of `/admins` word them (the supply tab's
   * `FORBIDDEN` with `platform_admin_required`, PAD-019).
   */
  readonly reasons?: Readonly<Partial<Record<PlatformErrorCode, Readonly<Record<string, string>>>>>;
  readonly codes?: Readonly<Partial<Record<PlatformErrorCode, string>>>;
}

/** The message for a failed call: the action's own for a known conflict, reason or code, else the catalogue's. */
function messageOf(error: ApiError, messages: FailureMessages): string {
  const reason = error.details["reason"];
  if (error.code === "CONFLICT" && typeof reason === "string" && messages.conflicts !== undefined) {
    const conflict = Object.hasOwn(messages.conflicts, reason) ? messages.conflicts[reason] : undefined;
    if (conflict !== undefined) {
      return conflict;
    }
  }
  const reasons = messages.reasons?.[error.code];
  if (reasons !== undefined && typeof reason === "string" && Object.hasOwn(reasons, reason)) {
    const worded = reasons[reason];
    if (worded !== undefined) {
      return worded;
    }
  }
  if (error.code === "RATE_LIMITED" && error.retryAfterSeconds !== undefined) {
    return TENANT_ACTION_STRINGS.rateLimitedFor(error.retryAfterSeconds);
  }
  return messages.codes?.[error.code] ?? errorMessage(error);
}

/** An ended session signs in again and comes back to the tenant (the middleware renews a token that only expired). */
function signInIfEnded(error: ApiError, tenantId: string): void {
  if (error.code === "UNAUTHENTICATED" || error.code === "TOKEN_EXPIRED") {
    redirect(`/sign-in?${new URLSearchParams({ next: tenantPath(tenantId) }).toString()}`);
  }
}

/**
 * The state after a failed call: sign-in for an ended session, a step-up request (the previous state with
 * `stepUp: true`) for `REAUTH_REQUIRED`, otherwise the failure in the admin's words.
 */
function failed<State extends object>(
  previous: State,
  error: ApiError,
  tenantId: string,
  messages: FailureMessages,
): State | ActionFailure {
  signInIfEnded(error, tenantId);
  if (error.code === "REAUTH_REQUIRED") {
    return { ...previous, stepUp: true };
  }
  return { status: "failed", code: error.code, message: messageOf(error, messages) };
}

/** The job of an answer, with only the fields the forms show. */
function jobOutcome(job: Schemas["AdminProvisioningJob"]): JobOutcome {
  return { id: job.id, kind: job.kind, status: job.status, step: job.step };
}

/** Codes every action of the page words the same way. */
const COMMON_CODES: Readonly<Partial<Record<PlatformErrorCode, string>>> = {
  VALIDATION_FAILED: TENANT_ACTION_STRINGS.formExpired,
};

// ---- Suspend and resume -----------------------------------------------------------------------------------------

const LIFECYCLE_FAILURES: FailureMessages = {
  conflicts: {
    not_active: LIFECYCLE_STRINGS.notActive,
    not_suspended: LIFECYCLE_STRINGS.notSuspended,
    subscription_not_active: LIFECYCLE_STRINGS.subscriptionNotActive,
  },
  codes: { ...COMMON_CODES, NOT_FOUND: TENANT_ACTION_STRINGS.tenantGone },
};

/**
 * Suspends an active OTA (`adminSuspendTenant`, PADR-0014) from the fields `tenantId`, `suspensionReason` (`abuse`,
 * `request` or `admin`) and `reason` (5–500 characters, kept in the audit log). The answer is the OTA's new status and
 * the `suspend` job; the storefront and the OTA API answer `TENANT_SUSPENDED` within 60 seconds.
 */
export async function suspendTenant(previous: LifecycleState, formData: FormData): Promise<LifecycleState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const suspensionReason = SUSPENSION_REASON.safeParse(text(formData, "suspensionReason"));
  if (!suspensionReason.success) {
    return invalid(LIFECYCLE_STRINGS.suspensionReasonInvalid);
  }
  const reason = text(formData, "reason");
  const problem = reasonProblem(reason);
  if (problem !== undefined) {
    return invalid(problem);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/suspend", {
    params: { path: { tenantId: tenantId.data } },
    body: { suspensionReason: suspensionReason.data, reason: reason.trim() },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, LIFECYCLE_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return {
    status: "done",
    action: "suspend",
    tenantStatus: result.data.tenant.status,
    job: jobOutcome(result.data.job),
  };
}

/**
 * Resumes a suspended OTA (`adminResumeTenant`, PADR-0014 item 4) from the fields `tenantId` and `reason`. A billing
 * suspension resumes only while the subscription is `trialing` or `active` (`CONFLICT`, worded for the admin).
 */
export async function resumeTenant(previous: LifecycleState, formData: FormData): Promise<LifecycleState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const reason = text(formData, "reason");
  const problem = reasonProblem(reason);
  if (problem !== undefined) {
    return invalid(problem);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/resume", {
    params: { path: { tenantId: tenantId.data } },
    body: { reason: reason.trim() },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, LIFECYCLE_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return {
    status: "done",
    action: "resume",
    tenantStatus: result.data.tenant.status,
    job: jobOutcome(result.data.job),
  };
}

// ---- Migrate ------------------------------------------------------------------------------------------------------

const MIGRATE_FAILURES: FailureMessages = {
  conflicts: {
    migrate_job_active: MIGRATE_STRINGS.migrateJobActive,
    schema_missing: MIGRATE_STRINGS.schemaMissing,
  },
  codes: { ...COMMON_CODES, NOT_FOUND: TENANT_ACTION_STRINGS.tenantGone },
};

/**
 * Re-runs the tenant migrations of one OTA (`adminMigrateTenant`) from the fields `tenantId` and the optional
 * `targetVersion` (empty: every pending migration). The answer is the `migrate` job.
 */
export async function migrateTenant(previous: MigrateState, formData: FormData): Promise<MigrateState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const targetVersion = text(formData, "targetVersion").trim();
  if (
    targetVersion !== "" &&
    (targetVersion.length > TARGET_VERSION_MAX_LENGTH || !TARGET_VERSION.test(targetVersion))
  ) {
    return {
      ...invalid(MIGRATE_STRINGS.targetVersionInvalid),
      fieldError: MIGRATE_STRINGS.targetVersionInvalid,
    };
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/migrate", {
    params: { path: { tenantId: tenantId.data } },
    body: targetVersion === "" ? {} : { targetVersion },
  });
  if (result.error !== undefined) {
    const { error } = result;
    if (
      error.code === "VALIDATION_FAILED" &&
      error.fieldErrors.some((field) => field.path === "/targetVersion")
    ) {
      return {
        status: "failed",
        code: error.code,
        message: MIGRATE_STRINGS.targetVersionInvalid,
        fieldError: MIGRATE_STRINGS.targetVersionInvalid,
      };
    }
    return failed(previous, error, tenantId.data, MIGRATE_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return { status: "done", job: jobOutcome(result.data.job) };
}

// ---- Connection status --------------------------------------------------------------------------------------------

const CONNECTION_FAILURES: FailureMessages = {
  conflicts: {
    not_disabled: CONNECTION_STATUS_STRINGS.notDisabled,
    no_office: CONNECTION_STATUS_STRINGS.noOffice,
    deauthorized: CONNECTION_STATUS_STRINGS.deauthorized,
  },
  codes: { ...COMMON_CODES, NOT_FOUND: CONNECTION_STATUS_STRINGS.connectionGone },
};

/**
 * Disables, or enables again, the Amadeus or payment connection of one environment (`adminSetConnectionStatus`) from
 * the fields `tenantId`, `kind` (`amadeus`, `payment`), `environment` (`test`, `live`), `status` (`disabled`,
 * `active`) and `reason`. The answer is the connection's new status; the OTA backend reloads the connection.
 */
export async function setConnectionStatus(
  previous: ConnectionStatusState,
  formData: FormData,
): Promise<ConnectionStatusState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  const kind = CONNECTION_KIND.safeParse(text(formData, "kind"));
  const environment = ENVIRONMENT.safeParse(text(formData, "environment"));
  const status = CONNECTION_TARGET.safeParse(text(formData, "status"));
  if (!tenantId.success || !kind.success || !environment.success || !status.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const reason = text(formData, "reason");
  const problem = reasonProblem(reason);
  if (problem !== undefined) {
    return invalid(problem);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/connections/{kind}/{environment}/status", {
    params: { path: { tenantId: tenantId.data, kind: kind.data, environment: environment.data } },
    body: { status: status.data, reason: reason.trim() },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, CONNECTION_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  const connection = result.data;
  // `AdminConnection` is one of the two masked shapes; only the Amadeus one has a credential source.
  return "credentialSource" in connection
    ? { status: "done", kind: "amadeus", connectionStatus: connection.status }
    : { status: "done", kind: "payment", connectionStatus: connection.status };
}

// ---- Notes and legal name -----------------------------------------------------------------------------------------

/** The form fields of the API's field errors (`path` is a JSON pointer into the request body). */
function apiFieldErrors(error: ApiError): Partial<Record<NotesField, string>> {
  const fieldErrors: Partial<Record<NotesField, string>> = {};
  for (const { path } of error.fieldErrors) {
    if (path === "/notes") {
      fieldErrors.notes ??= NOTES_STRINGS.notesTooLong;
    } else if (path === "/legalName") {
      fieldErrors.legalName ??= NOTES_STRINGS.legalNameTooLong;
    }
  }
  return fieldErrors;
}

/** Messages of a failed `adminUpdateTenant` that belong to no field. */
const NOTES_FAILURES: FailureMessages = {
  codes: {
    ...COMMON_CODES,
    PRECONDITION_FAILED: NOTES_STRINGS.stale,
    NOT_FOUND: TENANT_ACTION_STRINGS.tenantGone,
  },
};

/**
 * Saves the internal notes and the legal name (`adminUpdateTenant`) from the fields `notes` and `legalName`, with the
 * hidden fields `tenantId` and `version`: the version the page was rendered with goes into `If-Match` (`"<version>"`),
 * so a change made in the meantime answers `412 PRECONDITION_FAILED` and the form asks to reload the page instead of
 * overwriting it. An empty field sends `null`, which clears the value. The answer is the saved values and the new
 * version.
 */
export async function saveTenantNotes(previous: NotesState, formData: FormData): Promise<NotesState> {
  const values: NotesValues = { notes: text(formData, "notes"), legalName: text(formData, "legalName") };
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  const version = text(formData, "version");
  const refused = (
    code: PlatformErrorCode,
    problems: { fieldErrors?: Partial<Record<NotesField, string>>; message?: string },
  ): NotesState => ({
    status: "failed",
    code,
    // A refused save changes nothing: the next one is checked against the same version.
    version: VERSION.test(version) ? Number(version) : previous.version,
    values,
    fieldErrors: problems.fieldErrors ?? {},
    ...(problems.message === undefined ? {} : { message: problems.message }),
  });

  if (!tenantId.success || !VERSION.test(version)) {
    // The form always carries both; without them a save could not be checked against the version shown.
    return refused("VALIDATION_FAILED", { message: TENANT_ACTION_STRINGS.formExpired });
  }
  const notes = values.notes.trim();
  const legalName = values.legalName.trim();
  const fieldErrors: Partial<Record<NotesField, string>> = {};
  if (codePoints(legalName) > LEGAL_NAME_MAX) {
    fieldErrors.legalName = NOTES_STRINGS.legalNameTooLong;
  }
  if (codePoints(notes) > NOTES_MAX) {
    fieldErrors.notes = NOTES_STRINGS.notesTooLong;
  }
  if (Object.keys(fieldErrors).length > 0) {
    return refused("VALIDATION_FAILED", { fieldErrors });
  }

  const api = await platformApi();
  const result = await api.PATCH("/v1/admin/tenants/{tenantId}", {
    params: { path: { tenantId: tenantId.data }, header: { "If-Match": `"${version}"` } },
    body: { notes: notes === "" ? null : notes, legalName: legalName === "" ? null : legalName },
  });
  if (result.error !== undefined) {
    const { error } = result;
    signInIfEnded(error, tenantId.data);
    if (error.code === "REAUTH_REQUIRED") {
      // The fields keep what was typed while the step-up dialog asks for a code.
      return { ...previous, values, stepUp: true };
    }
    const apiFields = error.code === "VALIDATION_FAILED" ? apiFieldErrors(error) : {};
    return Object.keys(apiFields).length > 0
      ? refused(error.code, { fieldErrors: apiFields })
      : refused(error.code, { message: messageOf(error, NOTES_FAILURES) });
  }
  revalidatePath(tenantPath(tenantId.data));
  return {
    status: "saved",
    version: result.data.version,
    values: { notes: result.data.notes ?? "", legalName: result.data.legalName ?? "" },
    fieldErrors: {},
  };
}

// ---- Assign an office -------------------------------------------------------------------------------------------

const ASSIGN_FAILURES: FailureMessages = {
  conflicts: {
    tenant_credentials: ASSIGN_OFFICE_STRINGS.tenantCredentials,
    office_already_assigned: ASSIGN_OFFICE_STRINGS.officeAlreadyAssigned,
  },
  codes: {
    ...COMMON_CODES,
    AMADEUS_OFFICE_UNAVAILABLE: ASSIGN_OFFICE_STRINGS.officeUnavailable,
    NOT_FOUND: ASSIGN_OFFICE_STRINGS.notFound,
  },
};

/**
 * Assigns an available office of the pool to the OTA (`adminAssignAmadeusOffice`, PADR-0012) from the fields
 * `tenantId` and `officeRowId` (the pool entry `amo_…`). The API creates or completes the OTA's `velexis` Amadeus
 * connection of the office's environment and makes it `active`; the answer is the office id and that status.
 */
export async function assignAmadeusOffice(
  previous: AssignOfficeState,
  formData: FormData,
): Promise<AssignOfficeState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const officeRowId = OFFICE_ROW_ID.safeParse(text(formData, "officeRowId"));
  if (!officeRowId.success) {
    return invalid(ASSIGN_OFFICE_STRINGS.officeInvalid);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/amadeus-offices/{officeRowId}/assign", {
    params: { path: { officeRowId: officeRowId.data } },
    body: { tenantId: tenantId.data },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, ASSIGN_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return {
    status: "done",
    officeId: result.data.office.officeId,
    connectionStatus: result.data.connection.status,
  };
}

// ---- Supply sources, the daily limit and supply ids (PAD-019) ---------------------------------------------------

/**
 * `403 FORBIDDEN` with `details.reason` `platform_admin_required` (PBE-091): the caller holds the reconciliation role
 * but is no platform admin. Worded as a refusal, as PAD-024's actions of `/admins` word it, with the tab's own text.
 * Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it.
 * 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
 */
const SUPPLY_REASONS: FailureMessages["reasons"] = {
  FORBIDDEN: { platform_admin_required: SUPPLY_STRINGS.platformAdminRequired },
};

const SUPPLY_STATE_FAILURES: FailureMessages = {
  conflicts: {
    no_connection: SUPPLY_STATE_STRINGS.noConnection,
    other_source: SUPPLY_STATE_STRINGS.otherSource,
  },
  reasons: SUPPLY_REASONS,
  codes: { ...COMMON_CODES, NOT_FOUND: SUPPLY_STATE_STRINGS.sourceGone },
};

/**
 * Switches one supply source on or off for one OTA (`adminSetSupplySourceState`, PBE-082; plan §4.4) from the fields
 * `tenantId`, `supplySourceId` (`ssr_…`), `salesEnabled` (`true` or `false`) and `reason` (5–500 characters, kept in
 * the audit log). Off leaves the source out of the OTA's new searches and refuses its offers at pricing and checkout;
 * existing bookings stay serviced. The answer is the per-tenant state and whether the source sells now.
 */
export async function setSupplySourceState(
  previous: SupplySourceStateState,
  formData: FormData,
): Promise<SupplySourceStateState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  const supplySourceId = SUPPLY_SOURCE_ID.safeParse(text(formData, "supplySourceId"));
  const salesEnabled = SALES_ENABLED.safeParse(text(formData, "salesEnabled"));
  if (!tenantId.success || !supplySourceId.success || !salesEnabled.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const reason = text(formData, "reason");
  const problem = reasonProblem(reason);
  if (problem !== undefined) {
    return invalid(problem);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/supply-sources/{supplySourceId}/state", {
    params: { path: { tenantId: tenantId.data, supplySourceId: supplySourceId.data } },
    body: { salesEnabled: salesEnabled.data === "true", reason: reason.trim() },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, SUPPLY_STATE_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return { status: "done", salesEnabled: result.data.salesEnabled, sells: result.data.sells };
}

/**
 * What is wrong with `value` as a daily limit (`SupplyDailyLimitAmount`: a whole number from 0 to
 * 9007199254740991), or its amount. The same rule as `amountProblem` of `daily-limit-form.tsx`, which a server module
 * cannot import (it is a client module).
 */
function dailyLimitOf(value: string): { readonly amount: number } | { readonly problem: string } {
  const digits = value.trim();
  if (!DAILY_LIMIT_DIGITS.test(digits)) {
    return { problem: DAILY_LIMIT_STRINGS.invalid };
  }
  // Compared as a big integer: a longer number loses digits as a JSON number.
  if (BigInt(digits) > BigInt(SUPPLY_DAILY_LIMIT_MAX)) {
    return { problem: DAILY_LIMIT_STRINGS.tooLarge };
  }
  return { amount: Number(digits) };
}

const DAILY_LIMIT_FAILURES: FailureMessages = {
  reasons: SUPPLY_REASONS,
  codes: { ...COMMON_CODES, NOT_FOUND: TENANT_ACTION_STRINGS.tenantGone },
};

/**
 * Sets the OTA's daily limit of tickets paid from Velexis's wallet (`adminSetSupplyDailyLimit`, PBE-082) from the
 * fields `tenantId`, `amount` (digits only, minor units of the wallet's currency per UTC day) and `reason`. The answer
 * is the saved amount; the page is revalidated, so it shows the limit after a reload too.
 */
export async function setSupplyDailyLimit(
  previous: DailyLimitState,
  formData: FormData,
): Promise<DailyLimitState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const limit = dailyLimitOf(text(formData, "amount"));
  if ("problem" in limit) {
    return { ...invalid(limit.problem), fieldError: limit.problem };
  }
  const reason = text(formData, "reason");
  const problem = reasonProblem(reason);
  if (problem !== undefined) {
    return invalid(problem);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/tenants/{tenantId}/supply-daily-limit", {
    params: { path: { tenantId: tenantId.data } },
    body: { amount: limit.amount, reason: reason.trim() },
  });
  if (result.error !== undefined) {
    const { error } = result;
    if (error.code === "VALIDATION_FAILED" && error.fieldErrors.some((field) => field.path === "/amount")) {
      return {
        status: "failed",
        code: error.code,
        message: DAILY_LIMIT_STRINGS.invalid,
        fieldError: DAILY_LIMIT_STRINGS.invalid,
      };
    }
    return failed(previous, error, tenantId.data, DAILY_LIMIT_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  return { status: "done", amount: result.data.amount };
}

const ROTATE_FAILURES: FailureMessages = {
  reasons: SUPPLY_REASONS,
  codes: { ...COMMON_CODES, NOT_FOUND: SUPPLY_ID_STRINGS.sourceGone },
};

/**
 * Gives one supply source a new supply id (`adminRotateSupplyId`, PBE-080) from the fields `supplySourceId` and
 * `tenantId` (the page to revalidate and to return to after a new sign-in). The old id keeps its dates and still
 * resolves. The answer is the new id and the one it replaced.
 */
export async function rotateSupplyId(
  previous: RotateSupplyIdState,
  formData: FormData,
): Promise<RotateSupplyIdState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  const supplySourceId = SUPPLY_SOURCE_ID.safeParse(text(formData, "supplySourceId"));
  if (!tenantId.success || !supplySourceId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }

  const api = await platformApi();
  const result = await api.POST("/v1/admin/supply-sources/{supplySourceId}/rotate-supply-id", {
    params: { path: { supplySourceId: supplySourceId.data } },
  });
  if (result.error !== undefined) {
    return failed(previous, result.error, tenantId.data, ROTATE_FAILURES);
  }
  revalidatePath(tenantPath(tenantId.data));
  const { supplyId, supplyIds } = result.data;
  // The history is newest first: the entry after the current id is the one the rotation retired.
  const previousSupplyId = supplyIds.find((entry) => entry.supplyId !== supplyId)?.supplyId ?? null;
  return { status: "done", supplyId, previousSupplyId };
}

const RESOLVE_FAILURES: FailureMessages = {
  reasons: SUPPLY_REASONS,
  codes: { ...COMMON_CODES, NOT_FOUND: SUPPLY_ID_STRINGS.unknownId },
};

/**
 * Finds the source of a supply id, current or old (`adminResolveSupplyId`, PBE-080), from the fields `supplyId`
 * (`sup_` and 16 characters; spaces around it are dropped) and `tenantId` (the page to return to after a new
 * sign-in). Each answer writes an audit row, so the look-up runs only on the admin's submission and revalidates
 * nothing. The state carries the id's dates and its source, not the source's whole id history.
 */
export async function resolveSupplyId(
  previous: ResolveSupplyIdState,
  formData: FormData,
): Promise<ResolveSupplyIdState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  if (!tenantId.success) {
    return invalid(TENANT_ACTION_STRINGS.formExpired);
  }
  const supplyId = text(formData, "supplyId").trim();
  if (!SUPPLY_ID.test(supplyId)) {
    return { ...invalid(SUPPLY_ID_STRINGS.idInvalid), fieldError: SUPPLY_ID_STRINGS.idInvalid };
  }

  const api = await platformApi();
  const result = await api.GET("/v1/admin/supply-ids/{supplyId}", {
    params: { path: { supplyId } },
  });
  if (result.error !== undefined) {
    const { error } = result;
    if (error.code === "VALIDATION_FAILED") {
      // The id is the request's only input, so the API's refusal is about what the admin typed.
      return {
        status: "failed",
        code: error.code,
        message: SUPPLY_ID_STRINGS.idInvalid,
        fieldError: SUPPLY_ID_STRINGS.idInvalid,
      };
    }
    return failed(previous, error, tenantId.data, RESOLVE_FAILURES);
  }
  const { source } = result.data;
  return {
    status: "done",
    supplyId: result.data.supplyId,
    current: result.data.current,
    issuedAt: result.data.issuedAt,
    retiredAt: result.data.retiredAt,
    source: {
      id: source.id,
      supplierId: source.supplierId,
      environment: source.environment,
      credentialSource: source.credentialSource,
      tenant:
        source.tenant === null
          ? null
          : { id: source.tenant.id, key: source.tenant.key, name: source.tenant.name },
      supplyId: source.supplyId,
    },
  };
}

// ---- Ticketing defaults and monitored queues of a Velexis connection (PAD-025) ------------------------------------

type TicketingDefaults = Schemas["AmadeusTicketingDefaults"];
type AutomatedProcess = Schemas["AmadeusAutomatedProcessDefault"];
type MonitoredQueue = Schemas["AmadeusMonitoredQueue"];
type AgreementOption = NonNullable<TicketingDefaults["ticketingAgreement"]>["option"];
type AutomatedCode = AutomatedProcess["code"];

/** One automated process of the settings form, as typed (`AmadeusAutomatedProcessDefault`; the delay in days, no `D`). */
export interface AutomatedProcessValues {
  readonly code: string;
  readonly queueNumber: string;
  readonly queueCategory: string;
  /** Empty: the process names no office. */
  readonly officeId: string;
  /** Days, without the `D` of the API. */
  readonly delay: string;
  readonly text: string;
}

/** One monitored queue of the settings form, as typed (`AmadeusMonitoredQueue`). */
export interface MonitoredQueueValues {
  readonly officeId: string;
  readonly queueId: string;
  readonly category: string;
}

/**
 * The values of the settings form of a Velexis connection, as typed: the fields of `AdminUpdateAmadeusConnectionRequest`
 * (the portal's settings form without the office defaults, which stay those of the office assignment).
 */
export interface ConnectionSettingsValues {
  /** A `ticketingAgreement.option`, or empty for none. */
  readonly agreementOption: string;
  /** The `ticketingAgreement.delay` in days, without the `D`; only the delayed options send it. */
  readonly agreementDelay: string;
  /** `"true"`, `"false"`, or empty for not set. */
  readonly issue: string;
  readonly automatedProcess: readonly AutomatedProcessValues[];
  readonly monitoredQueues: readonly MonitoredQueueValues[];
}

/**
 * Where a problem of the settings form shows: a field (`agreementDelay`, …), a field of a row
 * (`automatedProcess.<index>.<field>`, `monitoredQueues.<index>.<field>`, the index in the order sent) or a whole list
 * (`automatedProcess`, `monitoredQueues`).
 */
export type ConnectionSettingsErrorKey = string;

/** The state of the settings form of a Velexis connection. */
export interface ConnectionSettingsState extends StepUpFlag {
  readonly status: "idle" | "saved" | "failed";
  /** The error code of a failure, for tests and the `data-code` of the notice; never shown. */
  readonly code?: PlatformErrorCode;
  /** The connection version the next submission sends in `If-Match` (the saved one after a success). */
  readonly version: number;
  /** Messages per field, row field or list, in the admin's own words. */
  readonly fieldErrors: Readonly<Record<ConnectionSettingsErrorKey, string>>;
  /** A problem that belongs to no field (stale version, own connection, OTA not active, rate limit, API unavailable). */
  readonly message?: string;
}

const SETTINGS_PROBLEMS = CONNECTION_SETTINGS_STRINGS.problems;

/** `AmadeusOfficeId` of the platform document. */
const OFFICE_ID = /^[A-Z0-9]{9}$/;
/** A count of days or a queue number or category of an automated process (`^[0-9]{1,3}$`, `^[0-9]{1,3}D$`). */
const UP_TO_THREE_DIGITS = /^[0-9]{1,3}$/;
/** `AmadeusMonitoredQueue`: `queueId` 0–99, `category` 0–254; `monitoredQueues` at most 20. */
const QUEUE_ID_MAX = 99;
const CATEGORY_MAX = 254;
const MONITORED_QUEUES_MAX = 20;
/** `AmadeusTicketingDefaults.automatedProcess`: at most 31 entries, the `maxItems` of the document and Amadeus's own. */
const AUTOMATED_PROCESS_MAX = 31;
/** `AmadeusAutomatedProcessDefault.text`: at most 200 characters (code points, as JSON Schema counts them). */
const PROCESS_TEXT_MAX = 200;

const AGREEMENT_OPTIONS: readonly AgreementOption[] = ["CONFIRM", "DELAY_TO_QUEUE", "DELAY_TO_CANCEL"];
/** The agreements whose automatic step waits: only they send a delay (the form enables the field for them). */
const DELAYED_AGREEMENTS: readonly string[] = ["DELAY_TO_QUEUE", "DELAY_TO_CANCEL"];
const AUTOMATED_CODES: readonly AutomatedCode[] = ["IMMEDIATE", "DELAYED", "ERROR"];

function isAgreementOption(value: string): value is AgreementOption {
  return (AGREEMENT_OPTIONS as readonly string[]).includes(value);
}

function isAutomatedCode(value: string): value is AutomatedCode {
  return (AUTOMATED_CODES as readonly string[]).includes(value);
}

/** A count written with up to three digits, without its leading zeros (`"007"` → `"7"`). */
function withoutLeadingZeros(value: string): string {
  return String(Number(value));
}

/** An office of a process's select: empty (none chosen) or an office id. */
const OPTIONAL_OFFICE = z
  .string()
  .refine((value) => value === "" || OFFICE_ID.test(value), SETTINGS_PROBLEMS.office);

/** Up to three digits, or empty. */
const optionalDigits = (message: string) =>
  z
    .string()
    .trim()
    .refine((value) => value === "" || UP_TO_THREE_DIGITS.test(value), message);

/** A whole number from 0 to `max`, written with up to three digits. */
const boundedNumber = (max: number, message: string) =>
  z
    .string()
    .trim()
    .refine((value) => UP_TO_THREE_DIGITS.test(value) && Number(value) <= max, message);

const AUTOMATED_PROCESS = z.object({
  code: z.string().refine(isAutomatedCode, SETTINGS_PROBLEMS.automatedCode),
  queueNumber: optionalDigits(SETTINGS_PROBLEMS.queueNumber),
  queueCategory: optionalDigits(SETTINGS_PROBLEMS.queueCategory),
  officeId: OPTIONAL_OFFICE,
  delay: optionalDigits(SETTINGS_PROBLEMS.delay),
  text: z
    .string()
    .trim()
    .refine((value) => codePoints(value) <= PROCESS_TEXT_MAX, SETTINGS_PROBLEMS.text),
});

const MONITORED_QUEUE = z.object({
  officeId: z.string().refine((value) => OFFICE_ID.test(value), SETTINGS_PROBLEMS.office),
  queueId: boundedNumber(QUEUE_ID_MAX, SETTINGS_PROBLEMS.monitoredQueueId),
  category: boundedNumber(CATEGORY_MAX, SETTINGS_PROBLEMS.monitoredCategory),
});

/**
 * The settings form, checked as the portal's `saveAmadeusSettings` checks it (the shapes and limits of the platform
 * document); the problems' paths are the error keys (`monitoredQueues.1.queueId`). Whether an office is one of the
 * connection's is the API's check (the form offers no other): its `400` lands at the field.
 */
const CONNECTION_SETTINGS_FORM = z
  .object({
    agreementOption: z
      .string()
      .refine((value) => value === "" || isAgreementOption(value), SETTINGS_PROBLEMS.agreementOption),
    agreementDelay: z.string().trim(),
    issue: z
      .string()
      .refine((value) => value === "" || value === "true" || value === "false", SETTINGS_PROBLEMS.issue),
    // `maxItems: 31` of the document. Zod checks the bound before any row, so an oversized list is refused with this
    // one message: its rows and the rules below (`superRefine`) are not checked then.
    automatedProcess: z
      .array(AUTOMATED_PROCESS)
      .max(AUTOMATED_PROCESS_MAX, SETTINGS_PROBLEMS.tooManyAutomated),
    // `maxItems: 20` of the document, with the same order of checks.
    monitoredQueues: z.array(MONITORED_QUEUE).max(MONITORED_QUEUES_MAX, SETTINGS_PROBLEMS.tooManyQueues),
  })
  .superRefine((form, context) => {
    if (
      DELAYED_AGREEMENTS.includes(form.agreementOption) &&
      !(form.agreementDelay === "" || UP_TO_THREE_DIGITS.test(form.agreementDelay))
    ) {
      context.addIssue({ code: "custom", path: ["agreementDelay"], message: SETTINGS_PROBLEMS.delay });
    }
    // Each queue at most once (`uniqueItems`): the same office, number and category twice is refused at the later one.
    const seen = new Set<string>();
    form.monitoredQueues.forEach((queue, index) => {
      if (
        !OFFICE_ID.test(queue.officeId) ||
        !UP_TO_THREE_DIGITS.test(queue.queueId) ||
        !UP_TO_THREE_DIGITS.test(queue.category)
      ) {
        return;
      }
      const identity = `${queue.officeId}:${Number(queue.queueId)}:${Number(queue.category)}`;
      if (seen.has(identity)) {
        context.addIssue({
          code: "custom",
          path: ["monitoredQueues", index, "queueId"],
          message: SETTINGS_PROBLEMS.duplicate,
        });
      }
      seen.add(identity);
    });
  });

type ConnectionSettingsForm = z.infer<typeof CONNECTION_SETTINGS_FORM>;

/** Every value of a repeated field, in form order; a file reads as empty. */
function texts(formData: FormData, name: string): string[] {
  return formData.getAll(name).map((value) => (typeof value === "string" ? value : ""));
}

/**
 * The rows of repeated fields: one row per position, each field from the list of its name. `undefined` when the lists
 * differ in length (a forged or broken form: the rows cannot be told apart).
 */
function rowsOf<Field extends string>(
  formData: FormData,
  names: Readonly<Record<Field, string>>,
): Record<Field, string>[] | undefined {
  const fields = Object.keys(names) as Field[];
  const columns = fields.map((field) => texts(formData, names[field]));
  const length = columns[0]?.length ?? 0;
  if (columns.some((column) => column.length !== length)) {
    return undefined;
  }
  return Array.from({ length }, (_, index) => {
    const row = {} as Record<Field, string>;
    fields.forEach((field, position) => {
      row[field] = columns[position]?.[index] ?? "";
    });
    return row;
  });
}

/**
 * The names of the settings form's row fields (`connection-settings-form.tsx`), the portal's names; each row repeats
 * them once.
 */
const AUTOMATED_FIELD_NAMES = {
  code: "automatedCode",
  queueNumber: "automatedQueueNumber",
  queueCategory: "automatedQueueCategory",
  officeId: "automatedOfficeId",
  delay: "automatedDelay",
  text: "automatedText",
} as const;

const QUEUE_FIELD_NAMES = {
  officeId: "queueOfficeId",
  queueId: "queueId",
  category: "queueCategory",
} as const;

/** The settings form's values as sent, or `undefined` when its rows cannot be read. Other fields are never read. */
function settingsValuesFrom(formData: FormData): ConnectionSettingsValues | undefined {
  const automatedProcess = rowsOf(formData, AUTOMATED_FIELD_NAMES);
  const monitoredQueues = rowsOf(formData, QUEUE_FIELD_NAMES);
  if (automatedProcess === undefined || monitoredQueues === undefined) {
    return undefined;
  }
  return {
    agreementOption: text(formData, "agreementOption"),
    agreementDelay: text(formData, "agreementDelay"),
    issue: text(formData, "issue"),
    automatedProcess,
    monitoredQueues,
  };
}

/** One automated process of the checked form, as the API takes it: empty fields left out. */
function automatedProcessOf(row: ConnectionSettingsForm["automatedProcess"][number]): AutomatedProcess {
  const queue = {
    ...(row.queueNumber === "" ? {} : { number: withoutLeadingZeros(row.queueNumber) }),
    ...(row.queueCategory === "" ? {} : { category: withoutLeadingZeros(row.queueCategory) }),
  };
  return {
    code: row.code as AutomatedCode,
    ...(Object.keys(queue).length === 0 ? {} : { queue }),
    ...(row.officeId === "" ? {} : { officeId: row.officeId }),
    ...(row.delay === "" ? {} : { delay: `${withoutLeadingZeros(row.delay)}D` }),
    ...(row.text === "" ? {} : { text: row.text }),
  };
}

/**
 * The request of the checked form: the ticketing defaults as a whole object (`{}` when nothing is set) and the
 * monitored queues as a whole list, as `adminUpdateAmadeusConnection` replaces them; the API writes only what differs.
 */
function connectionSettingsRequestOf(
  form: ConnectionSettingsForm,
): Schemas["AdminUpdateAmadeusConnectionRequest"] {
  const option = form.agreementOption;
  const delayed = DELAYED_AGREEMENTS.includes(option) && form.agreementDelay !== "";
  const ticketingDefaults: TicketingDefaults = {
    ...(isAgreementOption(option)
      ? {
          ticketingAgreement: {
            option,
            ...(delayed ? { delay: `${withoutLeadingZeros(form.agreementDelay)}D` } : {}),
          },
        }
      : {}),
    ...(form.automatedProcess.length === 0
      ? {}
      : { automatedProcess: form.automatedProcess.map(automatedProcessOf) }),
    ...(form.issue === "" ? {} : { issue: form.issue === "true" }),
  };
  const monitoredQueues: MonitoredQueue[] = form.monitoredQueues.map((queue) => ({
    officeId: queue.officeId,
    queueId: Number(queue.queueId),
    category: Number(queue.category),
  }));
  return { ticketingDefaults, monitoredQueues };
}

/** The first message for each key of the form's problems. */
function settingsProblemsOf(error: z.ZodError): Record<ConnectionSettingsErrorKey, string> {
  const problems: Record<ConnectionSettingsErrorKey, string> = {};
  for (const issue of error.issues) {
    problems[issue.path.join(".")] ??= issue.message;
  }
  return problems;
}

/** The field of a form row each field of an automated process in the API's body maps to. */
const API_AUTOMATED_FIELDS: Readonly<Record<string, keyof AutomatedProcessValues>> = {
  code: "code",
  "queue/number": "queueNumber",
  "queue/category": "queueCategory",
  officeId: "officeId",
  delay: "delay",
  text: "text",
};

/** The admin's message for each field of an automated process. */
const AUTOMATED_MESSAGES: Readonly<Record<keyof AutomatedProcessValues, string>> = {
  code: SETTINGS_PROBLEMS.automatedCode,
  queueNumber: SETTINGS_PROBLEMS.queueNumber,
  queueCategory: SETTINGS_PROBLEMS.queueCategory,
  officeId: SETTINGS_PROBLEMS.office,
  delay: SETTINGS_PROBLEMS.delay,
  text: SETTINGS_PROBLEMS.text,
};

const QUEUE_MESSAGES: Readonly<Record<keyof MonitoredQueueValues, string>> = {
  officeId: SETTINGS_PROBLEMS.office,
  queueId: SETTINGS_PROBLEMS.monitoredQueueId,
  category: SETTINGS_PROBLEMS.monitoredCategory,
};

/** The form field and message of each JSON pointer of the API that is not inside a list. */
const API_SETTINGS_FIELDS: Readonly<Record<string, readonly [ConnectionSettingsErrorKey, string]>> = {
  "/ticketingDefaults/ticketingAgreement": ["agreementOption", SETTINGS_PROBLEMS.agreementOption],
  "/ticketingDefaults/ticketingAgreement/option": ["agreementOption", SETTINGS_PROBLEMS.agreementOption],
  "/ticketingDefaults/ticketingAgreement/delay": ["agreementDelay", SETTINGS_PROBLEMS.delay],
  "/ticketingDefaults/issue": ["issue", SETTINGS_PROBLEMS.issue],
};

const AUTOMATED_POINTER = /^\/ticketingDefaults\/automatedProcess\/(0|[1-9][0-9]*)\/(.+)$/;
const QUEUE_POINTER = /^\/monitoredQueues\/(0|[1-9][0-9]*)\/(officeId|queueId|category)$/;

/**
 * The form's key and message of one API field error, or `undefined` for a path the form has no field for (the
 * `If-Match` header, the path, a row the form did not send): the form is out of date then. The office rule of the
 * service (`unknown`: an office outside the connection's) and the request validation's keywords get the field's own
 * message.
 */
function apiSettingsProblem(
  path: string,
  code: string,
  values: ConnectionSettingsValues,
): readonly [ConnectionSettingsErrorKey, string] | undefined {
  const field = Object.hasOwn(API_SETTINGS_FIELDS, path) ? API_SETTINGS_FIELDS[path] : undefined;
  if (field !== undefined) {
    return field;
  }
  if (path === "/ticketingDefaults/automatedProcess") {
    return [
      "automatedProcess",
      code === "maxItems" ? SETTINGS_PROBLEMS.tooManyAutomated : SETTINGS_PROBLEMS.rules,
    ];
  }
  if (path === "/monitoredQueues") {
    return [
      "monitoredQueues",
      code === "maxItems"
        ? SETTINGS_PROBLEMS.tooManyQueues
        : code === "uniqueItems"
          ? SETTINGS_PROBLEMS.duplicate
          : SETTINGS_PROBLEMS.rules,
    ];
  }
  const automated = AUTOMATED_POINTER.exec(path);
  if (automated !== null) {
    const [, index = "", pointer = ""] = automated;
    const rowField = Object.hasOwn(API_AUTOMATED_FIELDS, pointer) ? API_AUTOMATED_FIELDS[pointer] : undefined;
    if (rowField === undefined || Number(index) >= values.automatedProcess.length) {
      return undefined;
    }
    return [`automatedProcess.${index}.${rowField}`, AUTOMATED_MESSAGES[rowField]];
  }
  const queue = QUEUE_POINTER.exec(path);
  if (queue !== null) {
    const [, index = "", rowField = ""] = queue;
    if (Number(index) >= values.monitoredQueues.length) {
      return undefined;
    }
    return [`monitoredQueues.${index}.${rowField}`, QUEUE_MESSAGES[rowField as keyof MonitoredQueueValues]];
  }
  return undefined;
}

/** The API's field errors on the form's fields, by key (the first per key); empty when none is about the form. */
function apiSettingsErrors(
  error: ApiError,
  values: ConnectionSettingsValues,
): Record<ConnectionSettingsErrorKey, string> {
  const problems: Record<ConnectionSettingsErrorKey, string> = {};
  for (const fieldError of error.fieldErrors) {
    const problem = apiSettingsProblem(fieldError.path, fieldError.code, values);
    if (problem !== undefined) {
      problems[problem[0]] ??= problem[1];
    }
  }
  return problems;
}

/**
 * Messages of a failed `adminUpdateAmadeusConnection` that belong to no field. `VALIDATION_FAILED` without an error on
 * a field of the form is a problem the admin cannot fix (the `If-Match` header, the path): the form is out of date.
 */
const CONNECTION_SETTINGS_FAILURES: FailureMessages = {
  conflicts: { own_connection: CONNECTION_SETTINGS_STRINGS.ownConnection },
  reasons: { FORBIDDEN: { platform_admin_required: CONNECTION_SETTINGS_STRINGS.platformAdminRequired } },
  codes: {
    ...COMMON_CODES,
    PRECONDITION_FAILED: CONNECTION_SETTINGS_STRINGS.stale,
    TENANT_NOT_ACTIVE: CONNECTION_SETTINGS_STRINGS.notActive,
    NOT_FOUND: CONNECTION_SETTINGS_STRINGS.connectionGone,
  },
};

/**
 * Saves the ticketing defaults and the monitored queues of an OTA's Velexis Amadeus connection
 * (`adminUpdateAmadeusConnection`, PBE-105; plan A25) from the settings form: the hidden fields `tenantId`,
 * `environment` and `version` (the connection version the page was rendered with, sent in `If-Match` as
 * `"<version>"`), the ticketing agreement, its delay and `issue`, and the rows of the automated processes and of the
 * monitored queues. The form is checked with Zod first, so a form with made-up or broken fields sends nothing, and no
 * other field of the submission is read. The body is always the two settings, as whole values. A field error of the
 * answer lands at its field (an office outside the connection's offices among them); `412` asks to reload the page.
 * A success revalidates the tenant's page, which then shows the stored values, and answers the new version; the state
 * holds nothing else of the answer. The state's shape, the types' names and the wording of the refusals are Proposed
 * (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it.
 * 2026-12-02: accepted with the owner's go for wave 80.
 */
export async function saveConnectionSettings(
  previous: ConnectionSettingsState,
  formData: FormData,
): Promise<ConnectionSettingsState> {
  const tenantId = TENANT_ID.safeParse(text(formData, "tenantId"));
  const environment = ENVIRONMENT.safeParse(text(formData, "environment"));
  const version = text(formData, "version");
  const values = settingsValuesFrom(formData);
  const refused = (
    code: PlatformErrorCode,
    problems: { fieldErrors?: Record<ConnectionSettingsErrorKey, string>; message?: string },
  ): ConnectionSettingsState => ({
    status: "failed",
    code,
    // A refused save changes nothing: the next one is checked against the same version.
    version: VERSION.test(version) ? Number(version) : previous.version,
    fieldErrors: problems.fieldErrors ?? {},
    ...(problems.message === undefined ? {} : { message: problems.message }),
  });

  if (!tenantId.success || !environment.success || !VERSION.test(version) || values === undefined) {
    // The form always carries all three and whole rows; without them a save could not name its connection, its
    // version or its queues.
    return refused("VALIDATION_FAILED", { message: TENANT_ACTION_STRINGS.formExpired });
  }
  const parsed = CONNECTION_SETTINGS_FORM.safeParse(values);
  if (!parsed.success) {
    return refused("VALIDATION_FAILED", { fieldErrors: settingsProblemsOf(parsed.error) });
  }

  const api = await platformApi();
  const result = await api.PATCH("/v1/admin/tenants/{tenantId}/amadeus-connections/{environment}", {
    params: {
      path: { tenantId: tenantId.data, environment: environment.data },
      header: { "If-Match": `"${version}"` },
    },
    body: connectionSettingsRequestOf(parsed.data),
  });
  if (result.error !== undefined) {
    const { error } = result;
    signInIfEnded(error, tenantId.data);
    if (error.code === "REAUTH_REQUIRED") {
      return { ...previous, stepUp: true };
    }
    const fieldErrors = error.code === "VALIDATION_FAILED" ? apiSettingsErrors(error, values) : {};
    return Object.keys(fieldErrors).length > 0
      ? refused(error.code, { fieldErrors })
      : refused(error.code, { message: messageOf(error, CONNECTION_SETTINGS_FAILURES) });
  }
  revalidatePath(tenantPath(tenantId.data));
  return { status: "saved", version: result.data.version, fieldErrors: {} };
}
