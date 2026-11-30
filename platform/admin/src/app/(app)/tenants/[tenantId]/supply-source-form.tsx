"use client";

import { setSupplySourceState, type SupplySourceStateState } from "@/app/(app)/tenants/[tenantId]/actions";
import { ActionFailureNotice } from "@/app/(app)/tenants/[tenantId]/suspend-form";
import { ReasonDialog } from "@/components/reason-dialog";
import { useStepUpAction } from "@/components/step-up-dialog";
import { Button } from "@/components/ui/button";
import { SUPPLY_STATE_STRINGS as T, SUPPLY_STRINGS as S, TENANT_ACTION_STRINGS as A } from "@/lib/strings";

/**
 * "Switch off for this OTA" and "Switch on for this OTA" on a supply source of the supply tab of `/tenants/[tenantId]`
 * (README §2; PAD-019 step 3; `adminSetSupplySourceState`, **reason**). Off leaves the source out of the OTA's new
 * searches and refuses its offers at pricing and checkout, while the OTA's existing bookings stay serviced (plan §4.4);
 * the connection's status `disabled` stays the emergency stop and this switch never changes it. The button follows
 * the state the page was rendered with (the page is revalidated after a change); the new state the API answered stays
 * below it. The props are the few fields the form needs: Next.js sends them to the browser.
 */

const IDLE: SupplySourceStateState = { status: "idle" };

export interface SupplySourceStateFormProps {
  readonly tenantId: string;
  /** The OTA's name, for the dialog's question. */
  readonly tenantName: string;
  /** The supply source (`ssr_…`). */
  readonly supplySourceId: string;
  /** The per-tenant switch as the page shows it. */
  readonly salesEnabled: boolean;
  /** The source's name ("amadeus, Test, Velexis"), so each button and dialog names its source. */
  readonly sourceLabel: string;
}

function Outcome({ state }: { readonly state: SupplySourceStateState }) {
  if (state.status === "idle") {
    return null;
  }
  if (state.status === "failed") {
    return <ActionFailureNotice code={state.code} message={state.message} />;
  }
  return (
    <div role="status" data-notice="done" className="grid gap-1 rounded-lg border px-4 py-3 text-sm">
      <p className="font-medium">{state.salesEnabled ? T.switchedOn : T.switchedOff}</p>
      <p>
        <span className="text-muted-foreground">{T.sellsNow}</span> {state.sells ? S.yes : S.no}
      </p>
    </div>
  );
}

export function SupplySourceStateForm({
  tenantId,
  tenantName,
  supplySourceId,
  salesEnabled,
  sourceLabel,
}: SupplySourceStateFormProps) {
  const { state, dispatch, isPending, stepUpDialog } = useStepUpAction(setSupplySourceState, IDLE);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        {/* Each direction has its own key, so React never restyles the one button into the other (suspend-form.tsx). */}
        <ReasonDialog
          key={salesEnabled ? "off" : "on"}
          trigger={
            <Button variant={salesEnabled ? "destructive" : "outline"} size="sm" disabled={isPending}>
              {salesEnabled ? T.switchOff : T.switchOn}
              <span className="sr-only">{T.of(sourceLabel)}</span>
            </Button>
          }
          title={salesEnabled ? T.offTitle(sourceLabel, tenantName) : T.onTitle(sourceLabel, tenantName)}
          description={salesEnabled ? T.offDescription : T.onDescription}
          confirmLabel={salesEnabled ? T.offConfirm : T.onConfirm}
          destructive={salesEnabled}
          onConfirm={dispatch}
        >
          <input type="hidden" name="tenantId" value={tenantId} />
          <input type="hidden" name="supplySourceId" value={supplySourceId} />
          <input type="hidden" name="salesEnabled" value={salesEnabled ? "false" : "true"} />
        </ReasonDialog>
        {isPending ? <span className="text-sm text-muted-foreground">{A.working}</span> : null}
      </div>
      <Outcome state={state} />
      {stepUpDialog}
    </div>
  );
}
