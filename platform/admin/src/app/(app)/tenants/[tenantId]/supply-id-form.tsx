"use client";

import Link from "next/link";
import { useId, useState, type FormEvent } from "react";

import {
  resolveSupplyId,
  rotateSupplyId,
  type ResolveSupplyIdState,
  type RotateSupplyIdState,
  type SupplyIdResolution,
} from "@/app/(app)/tenants/[tenantId]/actions";
import { ActionFailureNotice } from "@/app/(app)/tenants/[tenantId]/suspend-form";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DateTime } from "@/components/date-time";
import { useStepUpAction } from "@/components/step-up-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  SUPPLIER_ENVIRONMENT_LABELS,
  SUPPLY_ACCOUNT_LABELS,
  SUPPLY_ID_STRINGS as I,
  SUPPLY_STRINGS as S,
  TENANT_ACTION_STRINGS as A,
} from "@/lib/strings";

/**
 * The supply ids of the supply tab of `/tenants/[tenantId]` (README §2; PAD-019 step 5; PBE-080):
 *
 * - `RotateSupplyIdForm`: "Rotate id" on a source, after a confirmation (`adminRotateSupplyId`, no reason in the
 *   platform document); the form shows the new id and the one it replaced, which still resolves, and the revalidated
 *   page shows the new id on the source;
 * - `SupplyIdLookupForm`: the look-up of any supply id, current or old (`adminResolveSupplyId`); it shows the id's
 *   dates and its source, whichever OTA it belongs to. Each answer writes an audit row, so it runs only when the admin
 *   submits.
 *
 * Both run through `useStepUpAction`, as every action of the page does, so a `REAUTH_REQUIRED` would ask for a code and
 * run the action again. The props are the few fields the forms need: Next.js sends them to the browser.
 */

const IDLE_ROTATE: RotateSupplyIdState = { status: "idle" };
const IDLE_RESOLVE: ResolveSupplyIdState = { status: "idle" };

/** A label of `labels`, or the raw value for one this build does not know yet (a newer API). */
function labelOf(labels: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(labels, value) ? (labels[value] ?? value) : value;
}

export interface RotateSupplyIdFormProps {
  /** The page to revalidate and to return to after a new sign-in. */
  readonly tenantId: string;
  /** The supply source (`ssr_…`). */
  readonly supplySourceId: string;
  /** The source's current supply id as the page shows it. */
  readonly supplyId: string | null;
  /** One of Velexis's sources, which serves every OTA: the dialog says that every OTA it supplies sees the new id. */
  readonly sharedByEveryOta: boolean;
  /** The source's name ("amadeus, Test, Velexis"), so each button and dialog names its source. */
  readonly sourceLabel: string;
}

export function RotateSupplyIdForm({
  tenantId,
  supplySourceId,
  supplyId,
  sharedByEveryOta,
  sourceLabel,
}: RotateSupplyIdFormProps) {
  const { state, dispatch, isPending, stepUpDialog } = useStepUpAction(rotateSupplyId, IDLE_ROTATE);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <ConfirmDialog
          trigger={
            <Button variant="outline" size="sm" disabled={isPending}>
              {I.rotate}
              <span className="sr-only">{I.of(sourceLabel)}</span>
            </Button>
          }
          title={I.rotateTitle(sourceLabel)}
          description={
            sharedByEveryOta
              ? `${I.rotateDescription(supplyId)} ${I.rotateShared}`
              : I.rotateDescription(supplyId)
          }
          confirmLabel={I.rotateConfirm}
          destructive={false}
          onConfirm={() => {
            const formData = new FormData();
            formData.set("tenantId", tenantId);
            formData.set("supplySourceId", supplySourceId);
            dispatch(formData);
          }}
        />
        {isPending ? <span className="text-sm text-muted-foreground">{A.working}</span> : null}
      </div>
      {state.status === "failed" ? <ActionFailureNotice code={state.code} message={state.message} /> : null}
      {state.status === "done" && state.supplyId !== null ? (
        <div role="status" data-notice="done" className="grid gap-1 rounded-lg border px-4 py-3 text-sm">
          <p className="font-medium">{I.rotated(state.supplyId)}</p>
          {state.previousSupplyId === null ? null : <p>{I.oldStillResolves(state.previousSupplyId)}</p>}
        </div>
      ) : null}
      {stepUpDialog}
    </div>
  );
}

function Resolution({ resolution }: { readonly resolution: SupplyIdResolution }) {
  const { source } = resolution;
  const environment = labelOf(SUPPLIER_ENVIRONMENT_LABELS, source.environment);
  return (
    <div role="status" data-notice="done" className="grid gap-3 rounded-lg border px-4 py-3 text-sm">
      <p className="font-medium">
        {resolution.current ? I.currentId(resolution.supplyId) : I.oldId(resolution.supplyId)}
      </p>
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">{I.issued}</dt>
        <dd>
          <DateTime value={resolution.issuedAt} />
        </dd>
        {resolution.retiredAt === null ? null : (
          <>
            <dt className="text-muted-foreground">{I.retired}</dt>
            <dd>
              <DateTime value={resolution.retiredAt} />
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">{I.source}</dt>
        <dd>
          <span className="font-mono text-xs">{source.supplierId}</span>, {environment}
        </dd>
        <dt className="text-muted-foreground">{I.account}</dt>
        <dd>
          {source.tenant === null ? (
            labelOf(SUPPLY_ACCOUNT_LABELS, source.credentialSource)
          ) : (
            <>
              {I.ownedBy}{" "}
              <Link
                href={`/tenants/${encodeURIComponent(source.tenant.id)}`}
                className="font-medium underline underline-offset-4"
              >
                {source.tenant.name}
              </Link>{" "}
              <span className="font-mono text-xs">{source.tenant.key}</span>
            </>
          )}
        </dd>
        <dt className="text-muted-foreground">{I.sourceId}</dt>
        <dd className="font-mono text-xs break-all">{source.id}</dd>
        <dt className="text-muted-foreground">{I.sourceSupplyId}</dt>
        <dd className="font-mono text-xs break-all">{source.supplyId ?? S.noSupplyId}</dd>
      </dl>
    </div>
  );
}

export interface SupplyIdLookupFormProps {
  /** The page to return to after a new sign-in. */
  readonly tenantId: string;
}

export function SupplyIdLookupForm({ tenantId }: SupplyIdLookupFormProps) {
  const { state, dispatch, isPending, stepUpDialog } = useStepUpAction(resolveSupplyId, IDLE_RESOLVE);
  const [value, setValue] = useState("");
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const fieldError = state.status === "failed" ? state.fieldError : undefined;

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    dispatch(new FormData(event.currentTarget));
  }

  return (
    <div className="grid gap-3">
      <form noValidate onSubmit={submit} className="grid gap-3">
        <input type="hidden" name="tenantId" value={tenantId} />
        <div className="grid max-w-md gap-2">
          <Label htmlFor={id}>{I.lookupLabel}</Label>
          <p id={hintId} className="text-sm text-muted-foreground">
            {I.lookupHint}
          </p>
          <Input
            id={id}
            name="supplyId"
            value={value}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            aria-describedby={fieldError === undefined ? hintId : `${hintId} ${errorId}`}
            {...(fieldError === undefined ? {} : { "aria-invalid": true })}
            onChange={(event) => setValue(event.currentTarget.value)}
          />
          {fieldError === undefined ? null : (
            <p id={errorId} className="text-sm font-medium text-destructive">
              {fieldError}
            </p>
          )}
        </div>
        <div>
          <Button type="submit" variant="outline" disabled={isPending}>
            {isPending ? I.lookingUp : I.lookup}
          </Button>
        </div>
      </form>
      {/* A problem with the id shows at its field only. */}
      {state.status === "failed" && fieldError === undefined ? (
        <ActionFailureNotice code={state.code} message={state.message} />
      ) : null}
      {state.status === "done" ? <Resolution resolution={state} /> : null}
      {stepUpDialog}
    </div>
  );
}
