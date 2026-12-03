"use client";

import type { components } from "@velexis/api-types/platform";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  saveConnectionSettings,
  type AutomatedProcessValues,
  type ConnectionSettingsState,
  type ConnectionSettingsValues,
  type MonitoredQueueValues,
} from "@/app/(app)/tenants/[tenantId]/actions";
import { useStepUpAction } from "@/components/step-up-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CONNECTION_SETTINGS_STRINGS as S, TENANT_ACTION_STRINGS as A } from "@/lib/strings";

/**
 * The ticketing defaults and the monitored queues of an OTA's Velexis Amadeus connection, on the supply tab of
 * `/tenants/[tenantId]` beside the OTA's Velexis Amadeus source (README §2; PAD-025, the lead's ruling S10; plan A25:
 * for a Velexis source these are staff settings). The fields are the portal's settings form (`settings-form.tsx` of
 * platform/frontend) without the office defaults, which stay those of the office assignment: the ticketing agreement
 * and its delay in days, whether new orders are issued at once, the automated processes (rows to add and remove, at
 * most 31) and the monitored queues (rows to add and remove, at most 20), structured fields and never raw JSON. An
 * office field offers only the connection's offices. `saveConnectionSettings` checks the form and calls
 * `adminUpdateAmadeusConnection` with the connection's version in `If-Match`; a field error of the answer shows at its
 * field, a stale version asks to reload the page, and a save revalidates the page, whose new values and version the
 * form then shows. While the OTA is not `active` the form is read-only, with the reason (PADR-0014 item 5). The props
 * are the values the page computed on the server from the connection, the offices and the version: nothing else of the
 * answer reaches the browser. The read-only state, the focus rules, the reset to the page's values on a new version and
 * the names of this form are Proposed (lead), made after the owner's go for wave 79 and named in the wave's report,
 * where the owner may change it. 2026-12-02: accepted with the owner's go for wave 80.
 */

type TenantStatus = components["schemas"]["TenantStatus"];

/** `AmadeusMonitoredQueue` list of the document: at most 20 queues. */
export const MONITORED_QUEUES_MAX = 20;

/** `AmadeusTicketingDefaults.automatedProcess` of the document: at most 31 entries, Amadeus's own limit. */
export const AUTOMATED_PROCESS_MAX = 31;

/** The agreements whose automatic step waits: only they take a delay (the action sends it for them only). */
const DELAYED_AGREEMENTS: readonly string[] = ["DELAY_TO_QUEUE", "DELAY_TO_CANCEL"];

/** The digits fields of the form: short, numeric, never filled in by the browser. */
const DIGITS_INPUT = { inputMode: "numeric", autoComplete: "off", spellCheck: false, maxLength: 3 } as const;

/** `AmadeusAutomatedProcessDefault.text`: at most 200 characters. */
const TEXT_MAX_LENGTH = 200;

const SELECT_CLASS =
  "h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-50";

/** The fields of the form that are not in a list, in form order. */
type SingleField = "agreementOption" | "agreementDelay" | "issue";

const SINGLE_FIELDS: readonly SingleField[] = ["agreementOption", "agreementDelay", "issue"];

const AUTOMATED_FIELDS: readonly (keyof AutomatedProcessValues)[] = [
  "code",
  "queueNumber",
  "queueCategory",
  "officeId",
  "delay",
  "text",
];

const QUEUE_FIELDS: readonly (keyof MonitoredQueueValues)[] = ["officeId", "queueId", "category"];

/** One row of a list, with a key of its own: removing a row keeps the others' fields and errors where they are. */
interface Row<Values> {
  readonly key: number;
  readonly values: Values;
}

/** What the form edits. */
interface Editor {
  readonly fields: Readonly<Record<SingleField, string>>;
  readonly automated: readonly Row<AutomatedProcessValues>[];
  readonly queues: readonly Row<MonitoredQueueValues>[];
  /** The key of the next row. */
  readonly nextKey: number;
}

/** The editor of `values`, its rows keyed from `firstKey` on (from 0 on the server and at hydration). */
function editorOf(values: ConnectionSettingsValues, firstKey: number): Editor {
  let key = firstKey;
  const automated = values.automatedProcess.map((entry) => ({ key: key++, values: entry }));
  const queues = values.monitoredQueues.map((queue) => ({ key: key++, values: queue }));
  return {
    fields: {
      agreementOption: values.agreementOption,
      agreementDelay: values.agreementDelay,
      issue: values.issue,
    },
    automated,
    queues,
    nextKey: key,
  };
}

/** The ids of one form's elements, from the form's own prefix. */
function idsOf(prefix: string) {
  return {
    field: (name: SingleField) => `${prefix}-${name}`,
    automated: (key: number, name: keyof AutomatedProcessValues) => `${prefix}-automated-${key}-${name}`,
    queue: (key: number, name: keyof MonitoredQueueValues) => `${prefix}-queue-${key}-${name}`,
    automatedList: `${prefix}-automated`,
    queueList: `${prefix}-queues`,
  };
}

type Ids = ReturnType<typeof idsOf>;

/** The problems of an answer: by element id (a field's, or a list's), the first in form order, and those of no place. */
interface Problems {
  readonly byId: Readonly<Record<string, string>>;
  /** The id of the first field with a problem, which takes the focus. */
  readonly first: string | undefined;
  /** Problems the form has no field for: they show in the notice. */
  readonly unplaced: readonly string[];
}

const NO_PROBLEMS: Problems = { byId: {}, first: undefined, unplaced: [] };

/**
 * The problems of `state`, placed on the fields of `editor` (the rows `state` was answered for, in the order sent): each
 * error key (`monitoredQueues.1.queueId`) becomes the id of its field, a list's own problem the id of its list.
 */
function problemsOf(state: ConnectionSettingsState, editor: Editor, ids: Ids): Problems {
  const places: { key: string; id: string }[] = [
    ...SINGLE_FIELDS.map((field) => ({ key: field, id: ids.field(field) })),
    ...editor.automated.flatMap((row, index) =>
      AUTOMATED_FIELDS.map((field) => ({
        key: `automatedProcess.${index}.${field}`,
        id: ids.automated(row.key, field),
      })),
    ),
    { key: "automatedProcess", id: ids.automatedList },
    ...editor.queues.flatMap((row, index) =>
      QUEUE_FIELDS.map((field) => ({
        key: `monitoredQueues.${index}.${field}`,
        id: ids.queue(row.key, field),
      })),
    ),
    { key: "monitoredQueues", id: ids.queueList },
  ];
  const byId: Record<string, string> = {};
  const placed = new Set<string>();
  let first: string | undefined;
  for (const place of places) {
    const message = Object.hasOwn(state.fieldErrors, place.key) ? state.fieldErrors[place.key] : undefined;
    if (message !== undefined) {
      byId[place.id] = message;
      first ??= place.id;
      placed.add(place.key);
    }
  }
  const unplaced = Object.entries(state.fieldErrors)
    .filter(([key]) => !placed.has(key))
    .map(([, message]) => message);
  return { byId, first, unplaced };
}

interface FieldProps {
  readonly id: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly children: (control: {
    readonly id: string;
    readonly "aria-describedby"?: string;
    readonly "aria-invalid"?: true;
  }) => ReactNode;
}

/** A labelled field with its hint and its message; the control gets the matching `aria-*` attributes. */
function Field({ id, label, hint, error, children }: FieldProps) {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint === undefined ? undefined : hintId, error === undefined ? undefined : errorId]
    .filter((value) => value !== undefined)
    .join(" ");
  return (
    <div className="grid min-w-0 content-start gap-2">
      <Label htmlFor={id}>{label}</Label>
      {hint === undefined ? null : (
        <p id={hintId} className="text-sm text-muted-foreground">
          {hint}
        </p>
      )}
      {children({
        id,
        ...(describedBy === "" ? {} : { "aria-describedby": describedBy }),
        ...(error === undefined ? {} : { "aria-invalid": true }),
      })}
      {error === undefined ? null : (
        <p id={errorId} className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** The `<option>`s of the connection's offices. */
function officeOptions(officeIds: readonly string[]): ReactNode[] {
  return officeIds.map((officeId) => (
    <option key={officeId} value={officeId}>
      {officeId}
    </option>
  ));
}

/** The `<option>`s of a record of labels, in its order. */
function labelOptions(labels: Readonly<Record<string, string>>): ReactNode[] {
  return Object.entries(labels).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
}

export interface ConnectionSettingsFormProps {
  readonly tenantId: string;
  readonly environment: components["schemas"]["Environment"];
  /** The id of the heading that names the form (the panel's title). */
  readonly labelledBy: string;
  /** The connection's offices: the only ones an office field offers. */
  readonly officeIds: readonly string[];
  /** The connection's version the page was rendered with (`AmadeusConnection.version`). */
  readonly version: number;
  /** The connection's stored settings as the form's values, computed by the page on the server. */
  readonly values: ConnectionSettingsValues;
  /** The OTA's status: only an `active` OTA's connections change. */
  readonly tenantStatus: TenantStatus;
}

/**
 * The form. The fields are controlled; after a refused save they keep what was typed, and when the page brings a new
 * version of the connection (the revalidation after a save, or a reload) they show its stored values.
 */
export function ConnectionSettingsForm({
  tenantId,
  environment,
  labelledBy,
  officeIds,
  version,
  values,
  tenantStatus,
}: ConnectionSettingsFormProps) {
  const { state, dispatch, isPending, stepUpDialog } = useStepUpAction<ConnectionSettingsState, FormData>(
    saveConnectionSettings,
    { status: "idle", version, fieldErrors: {} },
  );
  const ids = idsOf(useId());
  const [editor, setEditor] = useState<Editor>(() => editorOf(values, 0));
  const [problems, setProblems] = useState<Problems>(NO_PROBLEMS);
  const writable = tenantStatus === "active";
  const addAutomatedButton = useRef<HTMLButtonElement>(null);
  const addQueueButton = useRef<HTMLButtonElement>(null);
  /** The list whose row was just removed: its "Add" button takes the focus once the row is gone. */
  const focusAfterRemove = useRef<"automated" | "queues" | null>(null);
  /** The rows of the last submission: the answer's row indexes are positions in them. */
  const [submitted, setSubmitted] = useState<Editor | null>(null);
  /** The field to focus after an answer with problems, once. */
  const [focusTarget, setFocusTarget] = useState<string | undefined>(undefined);

  // A new version of the connection from the page (after a save, or someone else's change on a reload): its values.
  const [shownVersion, setShownVersion] = useState(version);
  if (shownVersion !== version) {
    setShownVersion(version);
    setEditor((previous) => editorOf(values, previous.nextKey));
    setProblems(NO_PROBLEMS);
  }

  // Each answer of the action places its problems on the rows it was answered for, in the render that shows it.
  const [answered, setAnswered] = useState(state);
  if (answered !== state) {
    setAnswered(state);
    const next = problemsOf(state, submitted ?? editor, ids);
    setProblems(next);
    setFocusTarget(next.first);
  }

  // The version the next save sends: the saved one until the page brings it (or a newer one).
  const ifMatchVersion = Math.max(version, state.version);

  const setField = (field: SingleField, value: string): void => {
    setEditor((previous) => ({ ...previous, fields: { ...previous.fields, [field]: value } }));
  };
  const setAutomated = (key: number, field: keyof AutomatedProcessValues, value: string): void => {
    setEditor((previous) => ({
      ...previous,
      automated: previous.automated.map((row) =>
        row.key === key ? { key, values: { ...row.values, [field]: value } } : row,
      ),
    }));
  };
  const setQueue = (key: number, field: keyof MonitoredQueueValues, value: string): void => {
    setEditor((previous) => ({
      ...previous,
      queues: previous.queues.map((row) =>
        row.key === key ? { key, values: { ...row.values, [field]: value } } : row,
      ),
    }));
  };
  const addAutomated = (): void => {
    setEditor((previous) =>
      previous.automated.length >= AUTOMATED_PROCESS_MAX
        ? previous
        : {
            ...previous,
            automated: [
              ...previous.automated,
              {
                key: previous.nextKey,
                values: {
                  code: "IMMEDIATE",
                  queueNumber: "",
                  queueCategory: "",
                  officeId: "",
                  delay: "",
                  text: "",
                },
              },
            ],
            nextKey: previous.nextKey + 1,
          },
    );
  };
  const addQueue = (): void => {
    setEditor((previous) =>
      previous.queues.length >= MONITORED_QUEUES_MAX
        ? previous
        : {
            ...previous,
            // A new queue's office: the connection's first.
            queues: [
              ...previous.queues,
              { key: previous.nextKey, values: { officeId: officeIds[0] ?? "", queueId: "", category: "0" } },
            ],
            nextKey: previous.nextKey + 1,
          },
    );
  };
  const removeAutomated = (key: number): void => {
    setEditor((previous) => ({
      ...previous,
      automated: previous.automated.filter((row) => row.key !== key),
    }));
    focusAfterRemove.current = "automated";
  };
  const removeQueue = (key: number): void => {
    setEditor((previous) => ({ ...previous, queues: previous.queues.filter((row) => row.key !== key) }));
    focusAfterRemove.current = "queues";
  };
  // A "Remove" button goes with its row, which would leave the focus nowhere: once the row is gone, the focus moves to
  // the "Add" button of its list. After an answer with problems, the first field with one takes the focus (a list's
  // own problem, its list, which is focusable by script for that).
  useEffect(() => {
    const list = focusAfterRemove.current;
    if (list !== null) {
      focusAfterRemove.current = null;
      (list === "automated" ? addAutomatedButton : addQueueButton).current?.focus();
    }
  });
  useEffect(() => {
    if (focusTarget !== undefined) {
      document.getElementById(focusTarget)?.focus();
      setFocusTarget(undefined);
    }
  }, [focusTarget]);

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!writable || isPending) {
      // A second save while one is on its way would carry the same version and be refused as stale.
      return;
    }
    setSubmitted(editor);
    dispatch(new FormData(event.currentTarget));
  }

  const { fields } = editor;
  const delayed = DELAYED_AGREEMENTS.includes(fields.agreementOption);
  const automatedFull = editor.automated.length >= AUTOMATED_PROCESS_MAX;
  const queuesFull = editor.queues.length >= MONITORED_QUEUES_MAX;
  const automatedListError = problems.byId[ids.automatedList];
  const queueListError = problems.byId[ids.queueList];
  const failure =
    state.status === "failed" && (state.message !== undefined || problems.unplaced.length > 0)
      ? state
      : undefined;

  return (
    <>
      <form
        onSubmit={onSubmit}
        noValidate
        aria-labelledby={labelledBy}
        className="grid gap-6"
        data-connection-settings-form={environment}
      >
        <input type="hidden" name="tenantId" value={tenantId} />
        <input type="hidden" name="environment" value={environment} />
        <input type="hidden" name="version" value={String(ifMatchVersion)} />

        {tenantStatus === "active" ? null : (
          <Alert role="status" data-settings-read-only="">
            <AlertTitle>{S.readOnlyTitle}</AlertTitle>
            <AlertDescription>{S.readOnly[tenantStatus]}</AlertDescription>
          </Alert>
        )}
        {failure === undefined ? null : (
          <Alert variant="destructive" data-notice="failed" data-code={failure.code}>
            <AlertDescription>
              {failure.message === undefined ? null : <p>{failure.message}</p>}
              {problems.unplaced.map((message) => (
                <p key={message}>{message}</p>
              ))}
              {failure.code === "PRECONDITION_FAILED" ? (
                // A full reload, so the page shows the connection as it is now, with its new version.
                <a
                  href={`/tenants/${encodeURIComponent(tenantId)}?tab=supply`}
                  className="font-medium text-foreground underline underline-offset-4"
                >
                  {A.reload}
                </a>
              ) : null}
            </AlertDescription>
          </Alert>
        )}
        {state.status === "saved" ? (
          <p role="status" data-notice="saved" className="rounded-lg border px-4 py-3 text-sm font-medium">
            {S.saved}
          </p>
        ) : null}

        <fieldset disabled={!writable} className="grid min-w-0 gap-6">
          <fieldset className="grid min-w-0 gap-4" data-group="ticketing">
            <legend className="mb-1 font-semibold tracking-tight">{S.ticketingLegend}</legend>
            <p className="text-sm text-muted-foreground">{S.ticketingIntro}</p>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field
                id={ids.field("agreementOption")}
                label={S.agreementLabel}
                error={problems.byId[ids.field("agreementOption")]}
              >
                {(control) => (
                  <select
                    {...control}
                    name="agreementOption"
                    value={fields.agreementOption}
                    onChange={(event) => setField("agreementOption", event.currentTarget.value)}
                    className={SELECT_CLASS}
                  >
                    {labelOptions(S.agreementOptions)}
                  </select>
                )}
              </Field>
              <Field
                id={ids.field("agreementDelay")}
                label={S.delayLabel}
                hint={S.delayHint}
                error={problems.byId[ids.field("agreementDelay")]}
              >
                {(control) => (
                  <Input
                    {...control}
                    name="agreementDelay"
                    value={fields.agreementDelay}
                    // Only a delayed agreement takes a delay: a disabled field is not sent.
                    disabled={!delayed}
                    onChange={(event) => setField("agreementDelay", event.currentTarget.value)}
                    {...DIGITS_INPUT}
                  />
                )}
              </Field>
              <Field id={ids.field("issue")} label={S.issueLabel} error={problems.byId[ids.field("issue")]}>
                {(control) => (
                  <select
                    {...control}
                    name="issue"
                    value={fields.issue}
                    onChange={(event) => setField("issue", event.currentTarget.value)}
                    className={SELECT_CLASS}
                  >
                    {labelOptions(S.issueOptions)}
                  </select>
                )}
              </Field>
            </div>

            <fieldset
              id={ids.automatedList}
              // Focusable by script only: a problem of the whole list takes the focus here, with its message.
              tabIndex={-1}
              className="grid min-w-0 gap-3"
              data-list="automatedProcess"
              {...(automatedListError === undefined
                ? {}
                : { "aria-describedby": `${ids.automatedList}-error` })}
            >
              <legend className="mb-1 text-sm font-semibold">{S.automatedTitle}</legend>
              <p className="text-sm text-muted-foreground">{S.automatedIntro}</p>
              {automatedListError === undefined ? null : (
                <p id={`${ids.automatedList}-error`} className="text-sm font-medium text-destructive">
                  {automatedListError}
                </p>
              )}
              {editor.automated.length === 0 ? (
                <p className="text-sm text-muted-foreground">{S.automatedNone}</p>
              ) : null}
              {editor.automated.map((row, index) => {
                const id = (field: keyof AutomatedProcessValues) => ids.automated(row.key, field);
                const error = (field: keyof AutomatedProcessValues) => problems.byId[id(field)];
                return (
                  <fieldset
                    key={row.key}
                    className="grid min-w-0 gap-3 rounded-lg border p-4"
                    data-automated-row=""
                  >
                    <legend className="px-1 text-sm font-medium">{S.automatedRow(index + 1)}</legend>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <Field id={id("code")} label={S.automatedCodeLabel} error={error("code")}>
                        {(control) => (
                          <select
                            {...control}
                            name="automatedCode"
                            value={row.values.code}
                            onChange={(event) => setAutomated(row.key, "code", event.currentTarget.value)}
                            className={SELECT_CLASS}
                          >
                            {labelOptions(S.automatedCodes)}
                          </select>
                        )}
                      </Field>
                      <Field id={id("queueNumber")} label={S.queueNumberLabel} error={error("queueNumber")}>
                        {(control) => (
                          <Input
                            {...control}
                            name="automatedQueueNumber"
                            value={row.values.queueNumber}
                            onChange={(event) =>
                              setAutomated(row.key, "queueNumber", event.currentTarget.value)
                            }
                            {...DIGITS_INPUT}
                          />
                        )}
                      </Field>
                      <Field
                        id={id("queueCategory")}
                        label={S.queueCategoryLabel}
                        error={error("queueCategory")}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            name="automatedQueueCategory"
                            value={row.values.queueCategory}
                            onChange={(event) =>
                              setAutomated(row.key, "queueCategory", event.currentTarget.value)
                            }
                            {...DIGITS_INPUT}
                          />
                        )}
                      </Field>
                      <Field id={id("officeId")} label={S.officeLabel} error={error("officeId")}>
                        {(control) => (
                          <select
                            {...control}
                            name="automatedOfficeId"
                            value={row.values.officeId}
                            onChange={(event) => setAutomated(row.key, "officeId", event.currentTarget.value)}
                            className={`${SELECT_CLASS} font-mono`}
                          >
                            <option value="">{S.officeNone}</option>
                            {officeOptions(officeIds)}
                          </select>
                        )}
                      </Field>
                      <Field id={id("delay")} label={S.automatedDelayLabel} error={error("delay")}>
                        {(control) => (
                          <Input
                            {...control}
                            name="automatedDelay"
                            value={row.values.delay}
                            onChange={(event) => setAutomated(row.key, "delay", event.currentTarget.value)}
                            {...DIGITS_INPUT}
                          />
                        )}
                      </Field>
                    </div>
                    <Field id={id("text")} label={S.textLabel} error={error("text")}>
                      {(control) => (
                        <Input
                          {...control}
                          name="automatedText"
                          value={row.values.text}
                          autoComplete="off"
                          maxLength={TEXT_MAX_LENGTH}
                          onChange={(event) => setAutomated(row.key, "text", event.currentTarget.value)}
                        />
                      )}
                    </Field>
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={S.removeAutomated(index + 1)}
                        onClick={() => removeAutomated(row.key)}
                      >
                        {S.remove}
                      </Button>
                    </div>
                  </fieldset>
                );
              })}
              <div className="grid gap-2">
                <div>
                  <Button
                    ref={addAutomatedButton}
                    type="button"
                    variant="outline"
                    onClick={addAutomated}
                    disabled={automatedFull}
                  >
                    {S.addAutomated}
                  </Button>
                </div>
                {automatedFull ? <p className="text-sm text-muted-foreground">{S.automatedFull}</p> : null}
              </div>
            </fieldset>
          </fieldset>

          <fieldset
            id={ids.queueList}
            // Focusable by script only: a problem of the whole list takes the focus here, with its message.
            tabIndex={-1}
            className="grid min-w-0 gap-3"
            data-list="monitoredQueues"
            {...(queueListError === undefined ? {} : { "aria-describedby": `${ids.queueList}-error` })}
          >
            <legend className="mb-1 font-semibold tracking-tight">{S.queuesTitle}</legend>
            <p className="text-sm text-muted-foreground">{S.queuesIntro}</p>
            {queueListError === undefined ? null : (
              <p id={`${ids.queueList}-error`} className="text-sm font-medium text-destructive">
                {queueListError}
              </p>
            )}
            {editor.queues.length === 0 ? (
              <p className="text-sm text-muted-foreground">{S.queuesNone}</p>
            ) : null}
            {editor.queues.map((row, index) => {
              const id = (field: keyof MonitoredQueueValues) => ids.queue(row.key, field);
              const error = (field: keyof MonitoredQueueValues) => problems.byId[id(field)];
              return (
                <fieldset
                  key={row.key}
                  className="grid min-w-0 gap-3 rounded-lg border p-4"
                  data-queue-row=""
                >
                  <legend className="px-1 text-sm font-medium">{S.queueRow(index + 1)}</legend>
                  <div className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
                    <Field id={id("officeId")} label={S.officeLabel} error={error("officeId")}>
                      {(control) => (
                        <select
                          {...control}
                          name="queueOfficeId"
                          value={row.values.officeId}
                          onChange={(event) => setQueue(row.key, "officeId", event.currentTarget.value)}
                          className={`${SELECT_CLASS} font-mono`}
                        >
                          {row.values.officeId === "" ? (
                            <option value="">{S.officePlaceholder}</option>
                          ) : null}
                          {officeOptions(officeIds)}
                        </select>
                      )}
                    </Field>
                    <Field
                      id={id("queueId")}
                      label={S.queueIdLabel}
                      hint={S.queueIdHint}
                      error={error("queueId")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="queueId"
                          value={row.values.queueId}
                          onChange={(event) => setQueue(row.key, "queueId", event.currentTarget.value)}
                          {...DIGITS_INPUT}
                        />
                      )}
                    </Field>
                    <Field
                      id={id("category")}
                      label={S.categoryLabel}
                      hint={S.categoryHint}
                      error={error("category")}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          name="queueCategory"
                          value={row.values.category}
                          onChange={(event) => setQueue(row.key, "category", event.currentTarget.value)}
                          {...DIGITS_INPUT}
                        />
                      )}
                    </Field>
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={S.removeQueue(index + 1)}
                        onClick={() => removeQueue(row.key)}
                      >
                        {S.remove}
                      </Button>
                    </div>
                  </div>
                </fieldset>
              );
            })}
            <div className="grid gap-2">
              <div>
                <Button
                  ref={addQueueButton}
                  type="button"
                  variant="outline"
                  onClick={addQueue}
                  disabled={queuesFull}
                >
                  {S.addQueue}
                </Button>
              </div>
              {queuesFull ? <p className="text-sm text-muted-foreground">{S.queuesFull}</p> : null}
            </div>
          </fieldset>
        </fieldset>

        <div>
          <Button type="submit" disabled={!writable || isPending}>
            {isPending ? S.saving : S.save}
          </Button>
        </div>
      </form>
      {stepUpDialog}
    </>
  );
}
