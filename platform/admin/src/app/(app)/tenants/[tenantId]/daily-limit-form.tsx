"use client";

import { useId, useState } from "react";

import { setSupplyDailyLimit, type DailyLimitState } from "@/app/(app)/tenants/[tenantId]/actions";
import { ActionFailureNotice } from "@/app/(app)/tenants/[tenantId]/suspend-form";
import { ReasonDialog } from "@/components/reason-dialog";
import { useStepUpAction } from "@/components/step-up-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DAILY_LIMIT_STRINGS as L,
  SUPPLY_DAILY_LIMIT_MAX,
  TENANT_ACTION_STRINGS as A,
  formatCount,
} from "@/lib/strings";

/**
 * "Set the daily limit" on the supply tab of `/tenants/[tenantId]` (README §2; PAD-019 step 4;
 * `adminSetSupplyDailyLimit`, **reason**): the OTA's daily limit of tickets paid from Velexis's wallet, one value per
 * OTA (PBE-082). The text at the field names the unit (minor units of the wallet's currency per UTC day) and says what
 * 0 means, as the owner answered (44a); it promises nothing on ADR-0030 questions 14 and 15. The field refuses
 * anything but a whole number from 0 to 9,007,199,254,740,991 before the dialog opens, and `ReasonDialog` asks for
 * the mandatory reason; the server action checks both again. The page is revalidated after a change, so it shows the
 * saved limit; the outcome stays below the form.
 */

const IDLE: DailyLimitState = { status: "idle" };

/** A daily limit as typed: digits only. */
const DIGITS = /^[0-9]+$/;
/** A limit of 0, however many zeros were typed. */
const ZERO = /^0+$/;

/**
 * What is wrong with `value` as a daily limit (`SupplyDailyLimitAmount`), or `undefined`. The same rule as
 * `dailyLimitOf` of `actions.ts`; an empty field is no problem yet, only nothing to send.
 */
export function amountProblem(value: string): string | undefined {
  const digits = value.trim();
  if (digits === "") {
    return undefined;
  }
  if (!DIGITS.test(digits)) {
    return L.invalid;
  }
  // Compared as a big integer: a longer number loses digits as a JSON number.
  return BigInt(digits) > BigInt(SUPPLY_DAILY_LIMIT_MAX) ? L.tooLarge : undefined;
}

export interface DailyLimitFormProps {
  readonly tenantId: string;
  /** The OTA's name, for the dialog's question. */
  readonly tenantName: string;
}

export function DailyLimitForm({ tenantId, tenantName }: DailyLimitFormProps) {
  const { state, dispatch, isPending, stepUpDialog } = useStepUpAction(setSupplyDailyLimit, IDLE);
  const [value, setValue] = useState("");
  // The amount of the last submission: the server's answer about it shows only while the field still holds it.
  const [submitted, setSubmitted] = useState<string | undefined>(undefined);
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  const digits = value.trim();
  // What the admin typed is checked as they type; the server's answer about the amount shows until the next change.
  const typedProblem = amountProblem(value);
  const serverProblem = state.status === "failed" && submitted === digits ? state.fieldError : undefined;
  const fieldError = typedProblem ?? serverProblem;
  const ready = digits !== "" && typedProblem === undefined;
  const amount = ready ? formatCount(Number(digits)) : "";
  return (
    <div className="grid gap-3">
      <div className="grid max-w-md gap-2">
        <Label htmlFor={id}>{L.label}</Label>
        <p id={hintId} className="text-sm text-muted-foreground">
          {L.hint}
        </p>
        <Input
          id={id}
          value={value}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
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
      <div className="flex flex-wrap items-center gap-3">
        <ReasonDialog
          trigger={
            <Button variant="outline" disabled={isPending || !ready}>
              {L.set}
            </Button>
          }
          title={L.setTitle(tenantName, amount)}
          description={
            ZERO.test(digits) ? `${L.setDescription(amount)} ${L.zeroDescription}` : L.setDescription(amount)
          }
          confirmLabel={L.setConfirm}
          destructive={false}
          onConfirm={(formData) => {
            setSubmitted(digits);
            dispatch(formData);
          }}
        >
          <input type="hidden" name="tenantId" value={tenantId} />
          <input type="hidden" name="amount" value={digits} />
        </ReasonDialog>
        {isPending ? <span className="text-sm text-muted-foreground">{A.working}</span> : null}
      </div>
      {/* A problem with the amount shows at its field only. */}
      {state.status === "failed" && state.fieldError === undefined ? (
        <ActionFailureNotice code={state.code} message={state.message} />
      ) : null}
      {state.status === "done" ? (
        <p role="status" data-notice="done" className="rounded-lg border px-4 py-3 text-sm font-medium">
          {L.saved(formatCount(state.amount))}
        </p>
      ) : null}
      {stepUpDialog}
    </div>
  );
}
