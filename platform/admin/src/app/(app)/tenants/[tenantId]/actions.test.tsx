// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { components } from "@velexis/api-types/platform";
import Link from "next/link";
import { isValidElement, type ReactElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ---- Mocks: the request scope, navigation and cache of Next.js and the configuration; the real API client talks ----
// ---- to a mocked fetch, so the tests see every call the forms' server actions send -----------------------------------

const nextHeaders = vi.hoisted(() => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/headers", () => nextHeaders);

const navigation = vi.hoisted(() => ({
  pathname: "/",
  searchParams: new URLSearchParams(),
  router: { push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), back: vi.fn() },
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  }),
  notFound: vi.fn((): never => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => navigation.searchParams,
  useRouter: () => navigation.router,
  redirect: navigation.redirect,
  notFound: navigation.notFound,
}));

const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => nextCache);

const settings = vi.hoisted(() => ({
  APP_ENV: "test" as const,
  PLATFORM_API_URL: "http://127.0.0.1:3100",
  PLATFORM_BFF_KEY: "test_bff_key_0123456789abcdef_0123456789",
}));
vi.mock("@/lib/config", () => ({ getConfig: () => settings }));

import {
  assignAmadeusOffice,
  migrateTenant,
  resolveSupplyId,
  resumeTenant,
  rotateSupplyId,
  saveConnectionSettings,
  saveTenantNotes,
  setConnectionStatus,
  setSupplyDailyLimit,
  setSupplySourceState,
  suspendTenant,
  type ConnectionSettingsState,
  type LifecycleState,
  type NotesState,
} from "@/app/(app)/tenants/[tenantId]/actions";
import { AssignOfficeForm } from "@/app/(app)/tenants/[tenantId]/assign-office-form";
import { ConnectionSettingsForm } from "@/app/(app)/tenants/[tenantId]/connection-settings-form";
import { ConnectionStatusForm } from "@/app/(app)/tenants/[tenantId]/connection-status-form";
import { DailyLimitForm, amountProblem } from "@/app/(app)/tenants/[tenantId]/daily-limit-form";
import { NotesForm } from "@/app/(app)/tenants/[tenantId]/notes-form";
import { PayoutAccountPanel } from "@/app/(app)/tenants/[tenantId]/payout-account";
import TenantDetailPage from "@/app/(app)/tenants/[tenantId]/page";
import { RotateSupplyIdForm, SupplyIdLookupForm } from "@/app/(app)/tenants/[tenantId]/supply-id-form";
import { SupplySourceStateForm } from "@/app/(app)/tenants/[tenantId]/supply-source-form";
import { MigrateForm, SuspendResumeForm } from "@/app/(app)/tenants/[tenantId]/suspend-form";
import { TenantTabs } from "@/app/(app)/tenants/[tenantId]/tabs";
import * as tableComponents from "@/components/ui/table";
import { BFF_KEY_HEADER, END_USER_AGENT_HEADER, END_USER_IP_HEADER } from "@/lib/end-user";
import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from "@/lib/session";
import {
  ADMIN_LIST_STRINGS,
  ASSIGN_OFFICE_STRINGS,
  CONNECTION_SETTINGS_STRINGS,
  CONNECTION_STATUS_STRINGS,
  DAILY_LIMIT_STRINGS,
  ERROR_MESSAGES,
  LIFECYCLE_STRINGS,
  MIGRATE_STRINGS,
  NOTES_STRINGS,
  REASON_STRINGS,
  STEP_UP_STRINGS,
  SUPPLY_ID_STRINGS,
  SUPPLY_STATE_STRINGS,
  SUPPLY_STRINGS,
  TENANT_ACTION_STRINGS,
  TENANT_TAB_LABELS,
} from "@/lib/strings";

// ---- Builders (dummy values only: no real token, key or account) ---------------------------------------------------

type Schemas = components["schemas"];

const ACCESS_TOKEN = "pad005-dummy-admin-access-token";
const FORWARDED_FOR = "198.51.100.23, 203.0.113.7";
const USER_AGENT = "Mozilla/5.0 (PAD-005 test)";
const TENANT_ID = "ten_01JA2Z7Q4M9R2T6V0X3Z8B1D5F";
const TENANT_PATH = `/v1/admin/tenants/${TENANT_ID}`;
const PAGE_PATH = `/tenants/${TENANT_ID}`;
const OFFICES_PATH = "/v1/admin/amadeus-offices";
const OFFICE_ROW_1 = "amo_01JC8R6T0W4Y8A2C6E0G4J8M2P";
const OFFICE_ROW_2 = "amo_01JC8R6T0W4Y8A2C6E0G4J8M2Q";
const SUSPEND_JOB_ID = "job_01JB3M0S5V9X3Z7B1D5F9H3K7N";
const RESUME_JOB_ID = "job_01JB3M0S5V9X3Z7B1D5F9H3K7P";
const MIGRATE_JOB_ID = "job_01JC5N3Q7S1V5X9Z3B7D1F5H9K";
const NOTES = "Pilot customer; contact Anna for anything urgent.";
const REASON = "Card testing from the storefront reported by Stripe.";

/**
 * The budget of the warm-up hook: the first render of the page in a fresh worker loads the module graph of the tabs,
 * the dialogs and the forms, and the first dialog and action run React's action queue for the first time. On a loaded
 * runner that takes seconds; the hook only stops one that hangs.
 */
const WARM_UP_TIMEOUT_MS = 30_000;

/**
 * How long a step that runs a server action (a round trip through the real `lib/api.ts`) and re-renders the forms
 * may take. Testing Library's 1 s default is enough on an idle machine, not on a loaded CI runner; each test's own
 * 5 s budget is unchanged.
 */
const UI_WAIT = { timeout: 3_000 } as const;

function tenant(overrides: Partial<Schemas["AdminTenant"]> = {}): Schemas["AdminTenant"] {
  return {
    id: TENANT_ID,
    key: "acme",
    name: "Acme Travel",
    legalName: "Acme Travel AS",
    status: "active",
    suspensionReason: null,
    suspendedAt: null,
    billingNotice: null,
    planCode: "early_access",
    defaultCurrency: "EUR",
    countryCode: "NO",
    timeZone: "Europe/Oslo",
    supportEmail: "support@acme-travel.example.com",
    storefrontEnvironment: "test",
    liveEnabledAt: null,
    primaryHost: "acme.ota.example.com",
    schemaVersion: "0001_baseline",
    notes: NOTES,
    createdAt: "2026-10-14T08:20:11Z",
    activatedAt: "2026-10-14T08:20:16Z",
    version: 3,
    ...overrides,
  };
}

function amadeusConnection(
  overrides: Partial<Schemas["AmadeusConnection"]> = {},
): Schemas["AmadeusConnection"] {
  return {
    id: "sc_01JA2ZB9C3E7G1J5M9Q3S7V1X5",
    environment: "test",
    credentialSource: "velexis",
    status: "active",
    officeIds: ["NCE1A0955"],
    defaultOfficeId: "NCE1A0955",
    queuingOfficeId: "NCE1A0955",
    ownerOfficeId: "NCE1A0955",
    clientId: null,
    ticketingDefaults: {},
    monitoredQueues: [],
    lastVerifiedAt: "2026-10-14T08:20:15Z",
    lastError: null,
    pendingSubmission: null,
    version: 1,
    ...overrides,
  };
}

/** The test connection of an OTA set up while the pool was empty: Velexis credentials, no office yet. */
function pendingAmadeusConnection(): Schemas["AmadeusConnection"] {
  return amadeusConnection({
    status: "pending_verification",
    officeIds: [],
    defaultOfficeId: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    lastVerifiedAt: null,
  });
}

function paymentConnection(
  overrides: Partial<Schemas["PaymentConnection"]> = {},
): Schemas["PaymentConnection"] {
  return {
    id: "ppc_01JA2ZBA4D8F2H6K0N4Q8S2V6X",
    environment: "test",
    provider: "stripe",
    accountMode: "velexis",
    status: "active",
    accountReference: null,
    publishableKey: null,
    statementDescriptorSuffix: "ACME TRAVEL",
    capabilities: {},
    connectedAt: null,
    disconnectedAt: null,
    webhookUrl: null,
    pendingSubmission: null,
    version: 1,
    ...overrides,
  };
}

function detail(overrides: Partial<Schemas["AdminTenantDetail"]> = {}): Schemas["AdminTenantDetail"] {
  return {
    tenant: tenant(),
    members: [],
    invitations: [],
    subscription: null,
    amadeusConnections: [amadeusConnection()],
    paymentConnections: [paymentConnection()],
    domains: [],
    recentJobs: [],
    recentAudit: [],
    ...overrides,
  };
}

function job(
  id: string,
  kind: Schemas["ProvisioningJobKind"],
  status: Schemas["ProvisioningJobStatus"],
  step: string | null,
): Schemas["AdminProvisioningJob"] {
  return {
    id,
    tenantId: TENANT_ID,
    tenantKey: "acme",
    kind,
    status,
    step,
    attempt: step === null ? 0 : 1,
    maxAttempts: 5,
    error: null,
    scheduledAt: "2026-10-20T10:00:00Z",
    startedAt: step === null ? null : "2026-10-20T10:00:00Z",
    finishedAt: null,
  };
}

function office(
  id: string,
  officeId: string,
  overrides: Partial<Schemas["AdminAmadeusOffice"]> = {},
): Schemas["AdminAmadeusOffice"] {
  return {
    id,
    amadeusAccountId: "ama_01JA2Y8K3M7P1R5T9W3Z7C1F5H",
    officeId,
    environment: "test",
    status: "available",
    assignedTenant: null,
    assignedAt: null,
    releaseRequestedAt: null,
    releasedAt: null,
    notes: null,
    createdAt: "2026-10-02T09:20:00Z",
    version: 1,
    ...overrides,
  };
}

// ---- The mocked platform API ---------------------------------------------------------------------------------------

const fetchMock = vi.fn<(input: Request) => Promise<Response>>();

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** An error envelope of the platform API; its `message` must never reach the page. */
function apiError(code: string, status: number, details?: Record<string, unknown>): Response {
  return json(
    {
      error: {
        code,
        message: "The API's own text, never shown",
        status,
        requestId: "req_api_pad005",
        ...(details === undefined ? {} : { details }),
      },
    },
    status,
  );
}

type Route = (request: Request) => Response | Promise<Response>;

/** Answers each call by `METHOD /path`; unexpected calls fail the test. */
function routes(overrides: Record<string, Route> = {}): void {
  const table: Record<string, Route> = {
    [`GET ${TENANT_PATH}`]: () => json(detail(), 200),
    ...overrides,
  };
  fetchMock.mockImplementation(async (input) => {
    const route = table[`${input.method} ${new URL(input.url).pathname}`];
    if (route === undefined) {
      throw new Error(`unexpected call ${input.method} ${input.url}`);
    }
    return route(input);
  });
}

/** The calls of `METHOD /path` so far. */
function calls(method: string, path: string): Request[] {
  return fetchMock.mock.calls
    .map(([input]) => input)
    .filter((input) => input.method === method && new URL(input.url).pathname === path);
}

/** The JSON bodies of the calls of `METHOD /path` so far. */
async function bodies(method: string, path: string): Promise<unknown[]> {
  return Promise.all(calls(method, path).map((request) => request.clone().json() as Promise<unknown>));
}

/** Every mutation carries the admin session and the end-user headers of PADR-0019. */
function expectSessionHeaders(request: Request | undefined): void {
  expect(request?.headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
  expect(request?.headers.get(END_USER_IP_HEADER)).toBe("203.0.113.7");
  expect(request?.headers.get(END_USER_AGENT_HEADER)).toBe(USER_AGENT);
  expect(request?.headers.get(BFF_KEY_HEADER)).toBe(settings.PLATFORM_BFF_KEY);
}

/** The cookie store of the request; `set` records the cookies a step-up writes. */
const cookieStore = {
  get: vi.fn((name: string) => (name === ACCESS_TOKEN_COOKIE ? { name, value: ACCESS_TOKEN } : undefined)),
  has: vi.fn((name: string) => name === ACCESS_TOKEN_COOKIE),
  set: vi.fn(),
};

function resetPlatformApi(): void {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  nextHeaders.cookies.mockReset();
  nextHeaders.headers.mockReset();
  nextHeaders.headers.mockResolvedValue(
    new Headers({
      "x-forwarded-for": FORWARDED_FOR,
      "user-agent": USER_AGENT,
      "x-request-id": "req_pad005_admin",
    }),
  );
  cookieStore.set.mockReset();
  nextHeaders.cookies.mockResolvedValue(cookieStore);
  nextCache.revalidatePath.mockReset();
  navigation.redirect.mockClear();
  navigation.notFound.mockClear();
  navigation.pathname = PAGE_PATH;
  navigation.searchParams = new URLSearchParams();
  routes();
}

// ---- Rendering and interaction --------------------------------------------------------------------------------------

async function page(): Promise<ReactElement> {
  return TenantDetailPage({ params: Promise.resolve({ tenantId: TENANT_ID }) });
}

/** Renders `/tenants/<id>`; `rerender` renders it again as Next.js does after an action revalidated it. */
async function openTenant(): Promise<{ rerender: () => Promise<void> }> {
  const view = render(await page());
  return {
    rerender: async () => {
      view.rerender(await page());
    },
  };
}

/** Opens a tab with the pointer, as Radix's trigger expects (`mousedown` with the main button). */
function openTab(name: string): HTMLElement {
  fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
  return screen.getByRole("tabpanel");
}

/** Submits the form of the button named `name` inside `container`, with that button as the submitter. */
function submit(name: string | RegExp, container: HTMLElement = document.body): void {
  const button = within(container).getByRole("button", { name });
  const form = button.closest("form");
  if (form === null) {
    throw new Error("The button is not in a form.");
  }
  fireEvent.submit(form, { submitter: button });
}

/** The actions section above the tabs. */
function actionsSection(): HTMLElement {
  return screen.getByRole("region", { name: TENANT_ACTION_STRINGS.sectionTitle });
}

/** Opens a reason dialog with the button `trigger` and answers the dialog named `title`. */
async function openReasonDialog(trigger: string | RegExp, title: string): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: trigger }));
  return screen.findByRole("dialog", { name: title }, UI_WAIT);
}

/** Types `reason` into the dialog and confirms with `confirm`. */
function confirmReason(dialog: HTMLElement, reason: string, confirm: string): void {
  fireEvent.change(within(dialog).getByLabelText(REASON_STRINGS.label), { target: { value: reason } });
  submit(confirm, dialog);
}

/** The notice of the action that just answered (`data-notice="done"`), once it shows. */
async function doneNotice(container: HTMLElement = document.body): Promise<HTMLElement> {
  return waitFor(() => {
    const notice = container.querySelector<HTMLElement>('[data-notice="done"]');
    if (notice === null) {
      throw new Error("no outcome yet");
    }
    return notice;
  }, UI_WAIT);
}

/** The failure notice of an action (`data-notice="failed"`), once it shows. */
async function failureNotice(container: HTMLElement = document.body): Promise<HTMLElement> {
  return waitFor(() => {
    const notice = container.querySelector<HTMLElement>('[data-notice="failed"]');
    if (notice === null) {
      throw new Error("no failure yet");
    }
    return notice;
  }, UI_WAIT);
}

function formData(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) {
    data.set(name, value);
  }
  return data;
}

/** The client components the page renders: Next.js sends their props, not their output, to the browser. */
const CLIENT_COMPONENTS: ReadonlySet<unknown> = new Set<unknown>([
  TenantTabs,
  Link,
  ...Object.values(tableComponents),
  SuspendResumeForm,
  MigrateForm,
  NotesForm,
  ConnectionStatusForm,
  AssignOfficeForm,
  // PAD-013: the payout account of the connections tab, which loads the masked account itself.
  PayoutAccountPanel,
  // PAD-019: the forms of the supply tab.
  SupplySourceStateForm,
  DailyLimitForm,
  RotateSupplyIdForm,
  SupplyIdLookupForm,
  // PAD-025: the settings form of a Velexis connection on the supply tab.
  ConnectionSettingsForm,
]);

/** Roughly the React Server Components payload of the page (as in tenants.test.tsx): what reaches the browser. */
function serverPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(serverPayload);
  }
  if (isValidElement(value)) {
    const { type, props } = value as ReactElement<Record<string, unknown>>;
    if (typeof type === "function" && !CLIENT_COMPONENTS.has(type)) {
      return serverPayload((type as (properties: Record<string, unknown>) => unknown)(props));
    }
    return {
      type: typeof type === "string" ? type : CLIENT_COMPONENTS.has(type) ? "client" : "other",
      props: serverPayload(props),
    };
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, serverPayload(entry)]));
  }
  return value;
}

/**
 * Once per file, before any test: the first render of the page with its forms, a reason dialog and a server action
 * through the real API client are the slowest steps in a fresh worker, and on a busy CI runner they would otherwise
 * land in the first test's own five seconds. Nothing of it stays: each test gets a fresh API and an empty document.
 */
beforeAll(async () => {
  resetPlatformApi();
  routes({ [`POST ${TENANT_PATH}/suspend`]: () => apiError("CONFLICT", 409, { reason: "not_active" }) });
  await openTenant();
  const dialog = await openReasonDialog(
    LIFECYCLE_STRINGS.suspend,
    LIFECYCLE_STRINGS.suspendTitle("Acme Travel"),
  );
  confirmReason(dialog, "Warm-up reason", LIFECYCLE_STRINGS.suspendConfirm);
  await screen.findByText(LIFECYCLE_STRINGS.notActive, {}, { timeout: WARM_UP_TIMEOUT_MS });
  for (const label of Object.values(TENANT_TAB_LABELS)) {
    openTab(label);
  }
  cleanup();
  document.body.replaceChildren();
}, WARM_UP_TIMEOUT_MS);

beforeEach(resetPlatformApi);

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

// ---- Suspend and resume ------------------------------------------------------------------------------------------

describe("suspend and resume (PADR-0014, PF-82)", () => {
  it("[PAD-005 AC1] suspending requires a reason and shows the new status and the suspend job [PF-82]", async () => {
    routes({
      [`POST ${TENANT_PATH}/suspend`]: () =>
        json(
          {
            tenant: tenant({
              status: "suspended",
              suspensionReason: "abuse",
              suspendedAt: "2026-10-20T10:00:00Z",
              version: 4,
            }),
            job: job(SUSPEND_JOB_ID, "suspend", "running", "dispatch"),
          },
          202,
        ),
    });
    await openTenant();
    expect(within(actionsSection()).queryByRole("button", { name: LIFECYCLE_STRINGS.resume })).toBeNull();

    const dialog = await openReasonDialog(
      LIFECYCLE_STRINGS.suspend,
      LIFECYCLE_STRINGS.suspendTitle("Acme Travel"),
    );
    expect(within(dialog).getByText(LIFECYCLE_STRINGS.suspendDescription)).toBeTruthy();
    // The admin chooses the kind; billing is not offered (billing sync sets it).
    const kind = within(dialog).getByLabelText(LIFECYCLE_STRINGS.suspensionReasonLabel) as HTMLSelectElement;
    expect([...kind.options].map((option) => option.value)).toEqual(["abuse", "request", "admin"]);
    fireEvent.change(kind, { target: { value: "abuse" } });

    // No reason, then four characters: refused at the field, nothing is sent.
    submit(LIFECYCLE_STRINGS.suspendConfirm, dialog);
    expect(within(dialog).getByText(REASON_STRINGS.required)).toBeTruthy();
    confirmReason(dialog, "Card", LIFECYCLE_STRINGS.suspendConfirm);
    expect(within(dialog).getByText(REASON_STRINGS.tooShort)).toBeTruthy();
    expect(calls("POST", `${TENANT_PATH}/suspend`)).toHaveLength(0);

    confirmReason(dialog, `  ${REASON}  `, LIFECYCLE_STRINGS.suspendConfirm);
    const notice = await doneNotice(actionsSection());

    expect(await bodies("POST", `${TENANT_PATH}/suspend`)).toEqual([
      { suspensionReason: "abuse", reason: REASON },
    ]);
    expectSessionHeaders(calls("POST", `${TENANT_PATH}/suspend`)[0]);
    // The new status and the job, with a link to the job's page.
    expect(notice.getAttribute("role")).toBe("status");
    expect(within(notice).getByText(LIFECYCLE_STRINGS.suspended)).toBeTruthy();
    expect(within(notice).getByText("Suspended")).toBeTruthy();
    expect(within(notice).getByRole("link", { name: SUSPEND_JOB_ID }).getAttribute("href")).toBe(
      `/provisioning-jobs/${SUSPEND_JOB_ID}`,
    );
    expect(within(notice).getByText("Suspension")).toBeTruthy();
    expect(within(notice).getByText("Running")).toBeTruthy();
    expect(within(notice).getByText(TENANT_ACTION_STRINGS.stepOf("dispatch"))).toBeTruthy();
    // The page is revalidated, so its header and its jobs tab follow.
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
  });

  it("[PAD-005 AC1] the Suspend button of an OTA active again is a new element, not the Resume button restyled", () => {
    const props = { tenantId: TENANT_ID, tenantName: "Acme Travel" } as const;
    const { rerender } = render(<SuspendResumeForm {...props} status="suspended" suspensionReason="abuse" />);
    const resume = screen.getByRole("button", { name: LIFECYCLE_STRINGS.resume });
    rerender(<SuspendResumeForm {...props} status="active" suspensionReason={null} />);
    const suspend = screen.getByRole("button", { name: LIFECYCLE_STRINGS.suspend });
    // A restyled <button> would fade from outline to destructive through colours below 4.5:1 (`transition-all`).
    expect(suspend).not.toBe(resume);
    expect(resume.isConnected).toBe(false);
  });

  it("[PAD-005 AC1] resuming requires a reason and shows the new status and the resume job [PF-82]", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(
          detail({
            tenant: tenant({
              status: "suspended",
              suspensionReason: "abuse",
              suspendedAt: "2026-10-19T10:00:00Z",
            }),
          }),
          200,
        ),
      [`POST ${TENANT_PATH}/resume`]: () =>
        json({ tenant: tenant({ version: 5 }), job: job(RESUME_JOB_ID, "resume", "queued", null) }, 202),
    });
    await openTenant();
    expect(within(actionsSection()).queryByRole("button", { name: LIFECYCLE_STRINGS.suspend })).toBeNull();

    const dialog = await openReasonDialog(
      LIFECYCLE_STRINGS.resume,
      LIFECYCLE_STRINGS.resumeTitle("Acme Travel"),
    );
    expect(within(dialog).getByText(LIFECYCLE_STRINGS.resumeDescription)).toBeTruthy();
    submit(LIFECYCLE_STRINGS.resumeConfirm, dialog);
    expect(within(dialog).getByText(REASON_STRINGS.required)).toBeTruthy();
    expect(calls("POST", `${TENANT_PATH}/resume`)).toHaveLength(0);

    confirmReason(dialog, "The OTA removed the test scripts.", LIFECYCLE_STRINGS.resumeConfirm);
    const notice = await doneNotice(actionsSection());

    expect(await bodies("POST", `${TENANT_PATH}/resume`)).toEqual([
      { reason: "The OTA removed the test scripts." },
    ]);
    expectSessionHeaders(calls("POST", `${TENANT_PATH}/resume`)[0]);
    expect(within(notice).getByText(LIFECYCLE_STRINGS.resumed)).toBeTruthy();
    expect(within(notice).getByText("Active")).toBeTruthy();
    expect(within(notice).getByRole("link", { name: RESUME_JOB_ID }).getAttribute("href")).toBe(
      `/provisioning-jobs/${RESUME_JOB_ID}`,
    );
    expect(within(notice).getByText("Resumption")).toBeTruthy();
    expect(within(notice).getByText("Queued")).toBeTruthy();
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
  });

  it("[PAD-005 AC1] the server actions refuse a missing reason, a short one and the billing kind without calling the API", async () => {
    const idle: LifecycleState = { status: "idle" };
    for (const [action, fields] of [
      [suspendTenant, { tenantId: TENANT_ID, suspensionReason: "abuse" }],
      [suspendTenant, { tenantId: TENANT_ID, suspensionReason: "abuse", reason: "  abcd  " }],
      [suspendTenant, { tenantId: TENANT_ID, suspensionReason: "billing", reason: REASON }],
      [suspendTenant, { tenantId: "acme", suspensionReason: "abuse", reason: REASON }],
      [resumeTenant, { tenantId: TENANT_ID }],
      [resumeTenant, { tenantId: TENANT_ID, reason: "x".repeat(501) }],
    ] as const) {
      const state = await action(idle, formData(fields));
      expect(state).toMatchObject({ status: "failed", code: "VALIDATION_FAILED" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await suspendTenant(idle, formData({ tenantId: TENANT_ID, suspensionReason: "abuse" }))).toEqual({
      status: "failed",
      code: "VALIDATION_FAILED",
      message: REASON_STRINGS.required,
    });
    expect(
      await suspendTenant(
        idle,
        formData({ tenantId: TENANT_ID, suspensionReason: "billing", reason: REASON }),
      ),
    ).toMatchObject({ message: LIFECYCLE_STRINGS.suspensionReasonInvalid });
  });

  it("explains a billing suspension, and words the conflicts the API answers, never with its own text", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(detail({ tenant: tenant({ status: "suspended", suspensionReason: "billing" }) }), 200),
      [`POST ${TENANT_PATH}/resume`]: () => apiError("CONFLICT", 409, { reason: "subscription_not_active" }),
      [`POST ${TENANT_PATH}/suspend`]: () => apiError("CONFLICT", 409, { reason: "not_active" }),
    });
    await openTenant();

    const dialog = await openReasonDialog(
      LIFECYCLE_STRINGS.resume,
      LIFECYCLE_STRINGS.resumeTitle("Acme Travel"),
    );
    expect(dialog.textContent).toContain(LIFECYCLE_STRINGS.resumeBillingDescription);
    confirmReason(dialog, "Paid by bank transfer.", LIFECYCLE_STRINGS.resumeConfirm);
    const notice = await failureNotice(actionsSection());
    expect(notice.textContent).toBe(LIFECYCLE_STRINGS.subscriptionNotActive);
    expect(notice.getAttribute("data-code")).toBe("CONFLICT");
    expect(document.body.textContent).not.toContain("The API's own text");
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();

    // A suspension of an OTA that is no longer active, from a stale page.
    expect(
      await suspendTenant(
        { status: "idle" },
        formData({ tenantId: TENANT_ID, suspensionReason: "admin", reason: REASON }),
      ),
    ).toEqual({ status: "failed", code: "CONFLICT", message: LIFECYCLE_STRINGS.notActive });
  });

  it("offers neither action for an OTA in set-up, and sends an ended session to sign-in and back", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(detail({ tenant: tenant({ status: "provisioning", schemaVersion: null }) }), 200),
      [`POST ${TENANT_PATH}/suspend`]: () => apiError("TOKEN_EXPIRED", 401),
    });
    await openTenant();
    const section = actionsSection();
    expect(within(section).getByText(LIFECYCLE_STRINGS.notApplicable)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: LIFECYCLE_STRINGS.suspend })).toBeNull();
    expect(within(section).queryByRole("button", { name: LIFECYCLE_STRINGS.resume })).toBeNull();
    // Without a schema there is nothing to migrate either.
    expect(within(section).getByText(MIGRATE_STRINGS.noSchema)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: MIGRATE_STRINGS.migrate })).toBeNull();

    await expect(
      suspendTenant(
        { status: "idle" },
        formData({ tenantId: TENANT_ID, suspensionReason: "admin", reason: REASON }),
      ),
    ).rejects.toThrow(`NEXT_REDIRECT /sign-in?${new URLSearchParams({ next: PAGE_PATH }).toString()}`);
  });

  it("asks for a step-up on REAUTH_REQUIRED and suspends again with the same reason after the code", async () => {
    let attempts = 0;
    routes({
      [`POST ${TENANT_PATH}/suspend`]: () => {
        attempts += 1;
        return attempts === 1
          ? apiError("REAUTH_REQUIRED", 401)
          : json(
              {
                tenant: tenant({ status: "suspended", suspensionReason: "request", version: 4 }),
                job: job(SUSPEND_JOB_ID, "suspend", "running", "dispatch"),
              },
              202,
            );
      },
      "POST /v1/admin/auth/step-up": () =>
        json(
          {
            accessToken: "pad005-stepped-up-access-token",
            accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
            refreshToken: "pad005-stepped-up-refresh-token",
            refreshTokenExpiresAt: new Date(Date.now() + 7_200_000).toISOString(),
            admin: {
              id: "acc_01JA2YQ3M7R1T5W9Z3C7F1H5K9",
              email: "lena.holm@velexis.example.com",
              fullName: "Lena Holm",
              features: {},
            },
          },
          200,
        ),
    });
    await openTenant();
    const dialog = await openReasonDialog(
      LIFECYCLE_STRINGS.suspend,
      LIFECYCLE_STRINGS.suspendTitle("Acme Travel"),
    );
    fireEvent.change(within(dialog).getByLabelText(LIFECYCLE_STRINGS.suspensionReasonLabel), {
      target: { value: "request" },
    });
    confirmReason(dialog, "The OTA asked to pause its storefront.", LIFECYCLE_STRINGS.suspendConfirm);

    const stepUp = await screen.findByRole("dialog", { name: STEP_UP_STRINGS.title }, UI_WAIT);
    fireEvent.change(within(stepUp).getByLabelText(STEP_UP_STRINGS.codeLabel), {
      target: { value: "492039" },
    });
    submit(STEP_UP_STRINGS.submit, stepUp);
    // The modal dialog hides the rest of the page from the accessibility tree until it closes.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), UI_WAIT);

    const notice = await doneNotice(actionsSection());
    expect(within(notice).getByText(LIFECYCLE_STRINGS.suspended)).toBeTruthy();
    expect(await bodies("POST", "/v1/admin/auth/step-up")).toEqual([{ code: "492039" }]);
    expect(cookieStore.set.mock.calls.map(([name]) => name as string)).toEqual([
      ACCESS_TOKEN_COOKIE,
      REFRESH_TOKEN_COOKIE,
    ]);
    // Both attempts sent the same kind and reason.
    const sent = { suspensionReason: "request", reason: "The OTA asked to pause its storefront." };
    expect(await bodies("POST", `${TENANT_PATH}/suspend`)).toEqual([sent, sent]);
  });
});

// ---- Migrate -----------------------------------------------------------------------------------------------------

describe("migrate", () => {
  it("migrates after a confirmation, to the latest or to a target version, and shows the job", async () => {
    routes({
      [`POST ${TENANT_PATH}/migrate`]: () =>
        json({ job: job(MIGRATE_JOB_ID, "migrate", "running", "dispatch") }, 202),
    });
    await openTenant();
    const section = actionsSection();
    expect(within(section).getByText(MIGRATE_STRINGS.intro("0001_baseline"))).toBeTruthy();

    fireEvent.click(within(section).getByRole("button", { name: MIGRATE_STRINGS.migrate }));
    const confirm = await screen.findByRole(
      "alertdialog",
      { name: MIGRATE_STRINGS.migrateTitle("Acme Travel") },
      UI_WAIT,
    );
    expect(within(confirm).getByText(MIGRATE_STRINGS.migrateAll)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: MIGRATE_STRINGS.migrateConfirm }));

    const notice = await doneNotice(section);
    expect(within(notice).getByText(MIGRATE_STRINGS.started)).toBeTruthy();
    expect(within(notice).getByRole("link", { name: MIGRATE_JOB_ID }).getAttribute("href")).toBe(
      `/provisioning-jobs/${MIGRATE_JOB_ID}`,
    );
    expect(within(notice).getByText("Migration")).toBeTruthy();
    expectSessionHeaders(calls("POST", `${TENANT_PATH}/migrate`)[0]);

    fireEvent.change(within(section).getByLabelText(MIGRATE_STRINGS.targetVersionLabel), {
      target: { value: " 0002_add_ticketing_queue " },
    });
    fireEvent.click(within(section).getByRole("button", { name: MIGRATE_STRINGS.migrate }));
    const second = await screen.findByRole("alertdialog", {}, UI_WAIT);
    expect(within(second).getByText(MIGRATE_STRINGS.migrateTo("0002_add_ticketing_queue"))).toBeTruthy();
    fireEvent.click(within(second).getByRole("button", { name: MIGRATE_STRINGS.migrateConfirm }));
    await waitFor(() => expect(calls("POST", `${TENANT_PATH}/migrate`)).toHaveLength(2), UI_WAIT);

    expect(await bodies("POST", `${TENANT_PATH}/migrate`)).toEqual([
      {},
      { targetVersion: "0002_add_ticketing_queue" },
    ]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
  });

  it("refuses a malformed target version at its field without a call, and words an active migration", async () => {
    routes({
      [`POST ${TENANT_PATH}/migrate`]: () => apiError("CONFLICT", 409, { reason: "migrate_job_active" }),
    });
    await openTenant();
    const section = actionsSection();
    const field = within(section).getByLabelText(MIGRATE_STRINGS.targetVersionLabel);

    fireEvent.change(field, { target: { value: "latest" } });
    fireEvent.click(within(section).getByRole("button", { name: MIGRATE_STRINGS.migrate }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog", {}, UI_WAIT)).getByRole("button", {
        name: MIGRATE_STRINGS.migrateConfirm,
      }),
    );
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"), UI_WAIT);
    // At the field, read with it, and not again in a notice.
    expect(within(section).getAllByText(MIGRATE_STRINGS.targetVersionInvalid)).toHaveLength(1);
    expect(
      field
        .getAttribute("aria-describedby")
        ?.split(" ")
        .map((id) => document.getElementById(id)?.textContent),
    ).toEqual([MIGRATE_STRINGS.targetVersionHint, MIGRATE_STRINGS.targetVersionInvalid]);
    expect(section.querySelector('[data-notice="failed"]')).toBeNull();
    expect(calls("POST", `${TENANT_PATH}/migrate`)).toHaveLength(0);

    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(within(section).getByRole("button", { name: MIGRATE_STRINGS.migrate }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog", {}, UI_WAIT)).getByRole("button", {
        name: MIGRATE_STRINGS.migrateConfirm,
      }),
    );
    await waitFor(
      () =>
        expect(section.querySelector('[data-notice="failed"]')?.textContent).toBe(
          MIGRATE_STRINGS.migrateJobActive,
        ),
      UI_WAIT,
    );
    expect(field.getAttribute("aria-invalid")).toBeNull();
    expect(
      await migrateTenant({ status: "idle" }, formData({ tenantId: "ten_short", targetVersion: "" })),
    ).toMatchObject({ status: "failed", message: TENANT_ACTION_STRINGS.formExpired });
    expect(calls("POST", `${TENANT_PATH}/migrate`)).toHaveLength(1);

    // A target version the API refuses shows at the field too, in the admin's words.
    routes({
      [`POST ${TENANT_PATH}/migrate`]: () =>
        json(
          {
            error: {
              code: "VALIDATION_FAILED",
              message: "The API's own text, never shown",
              status: 400,
              fieldErrors: [
                { path: "/targetVersion", code: "pattern", message: "The API's own text, never shown" },
              ],
            },
          },
          400,
        ),
    });
    expect(
      await migrateTenant({ status: "idle" }, formData({ tenantId: TENANT_ID, targetVersion: "0002_x" })),
    ).toEqual({
      status: "failed",
      code: "VALIDATION_FAILED",
      message: MIGRATE_STRINGS.targetVersionInvalid,
      fieldError: MIGRATE_STRINGS.targetVersionInvalid,
    });
  });
});

// ---- Connections ---------------------------------------------------------------------------------------------------

describe("connection status", () => {
  it("disables a connection with a reason and shows its new status", async () => {
    routes({
      [`POST ${TENANT_PATH}/connections/amadeus/test/status`]: () =>
        json(amadeusConnection({ status: "disabled", version: 2 }), 200),
    });
    await openTenant();
    const connections = openTab(TENANT_TAB_LABELS.connections);
    const card = within(connections).getByRole("region", { name: "Amadeus, Test" });

    const trigger = within(card).getByRole("button", {
      name: `${CONNECTION_STATUS_STRINGS.disable}${CONNECTION_STATUS_STRINGS.of("Amadeus, Test")}`,
    });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole(
      "dialog",
      { name: CONNECTION_STATUS_STRINGS.disableTitle("Amadeus, Test") },
      UI_WAIT,
    );
    expect(within(dialog).getByText(CONNECTION_STATUS_STRINGS.disableAmadeus)).toBeTruthy();
    confirmReason(dialog, "abc", CONNECTION_STATUS_STRINGS.disableConfirm);
    expect(calls("POST", `${TENANT_PATH}/connections/amadeus/test/status`)).toHaveLength(0);
    confirmReason(
      dialog,
      "Stop new searches while the abuse case is reviewed.",
      CONNECTION_STATUS_STRINGS.disableConfirm,
    );

    const notice = await doneNotice(card);
    expect(within(notice).getByText("Disabled")).toBeTruthy();
    expect(await bodies("POST", `${TENANT_PATH}/connections/amadeus/test/status`)).toEqual([
      { status: "disabled", reason: "Stop new searches while the abuse case is reviewed." },
    ]);
    expectSessionHeaders(calls("POST", `${TENANT_PATH}/connections/amadeus/test/status`)[0]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
  });

  it("enables a disabled payment connection, and words the conflicts", async () => {
    let answer: Response = apiError("CONFLICT", 409, { reason: "deauthorized", status: "disabled" });
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(detail({ paymentConnections: [paymentConnection({ status: "disabled" })] }), 200),
      [`POST ${TENANT_PATH}/connections/payment/test/status`]: () => answer,
    });
    await openTenant();
    const card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", { name: "Stripe, Test" });
    const name = `${CONNECTION_STATUS_STRINGS.enable}${CONNECTION_STATUS_STRINGS.of("Stripe, Test")}`;

    fireEvent.click(within(card).getByRole("button", { name }));
    let dialog = await screen.findByRole(
      "dialog",
      { name: CONNECTION_STATUS_STRINGS.enableTitle("Stripe, Test") },
      UI_WAIT,
    );
    confirmReason(dialog, "The abuse case is closed.", CONNECTION_STATUS_STRINGS.enableConfirm);
    expect((await failureNotice(card)).textContent).toBe(CONNECTION_STATUS_STRINGS.deauthorized);
    expect(document.body.textContent).not.toContain("The API's own text");

    answer = json(paymentConnection({ status: "active", version: 3 }), 200);
    fireEvent.click(within(card).getByRole("button", { name }));
    dialog = await screen.findByRole(
      "dialog",
      { name: CONNECTION_STATUS_STRINGS.enableTitle("Stripe, Test") },
      UI_WAIT,
    );
    confirmReason(dialog, "The abuse case is closed.", CONNECTION_STATUS_STRINGS.enableConfirm);
    const notice = await doneNotice(card);
    expect(within(notice).getByText("Active")).toBeTruthy();
    expect(card.querySelector('[data-notice="failed"]')).toBeNull();
    expect(await bodies("POST", `${TENANT_PATH}/connections/payment/test/status`)).toEqual([
      { status: "active", reason: "The abuse case is closed." },
      { status: "active", reason: "The abuse case is closed." },
    ]);

    // Fields the form never sends that way (a made-up kind) are refused before any call.
    expect(
      await setConnectionStatus(
        { status: "idle" },
        formData({
          tenantId: TENANT_ID,
          kind: "domain",
          environment: "test",
          status: "disabled",
          reason: REASON,
        }),
      ),
    ).toMatchObject({ status: "failed", message: TENANT_ACTION_STRINGS.formExpired });
    expect(calls("POST", `${TENANT_PATH}/connections/payment/test/status`)).toHaveLength(2);
  });
});

// ---- Notes and legal name ------------------------------------------------------------------------------------------

describe("notes and legal name", () => {
  async function openEditor(): Promise<HTMLElement> {
    await openTenant();
    fireEvent.click(screen.getByRole("button", { name: NOTES_STRINGS.edit }));
    return screen.getByRole("form", { name: NOTES_STRINGS.formTitle });
  }

  it("[PAD-005 AC2] a stale notes edit shows the reload message (412) and keeps what was typed", async () => {
    routes({ [`PATCH ${TENANT_PATH}`]: () => apiError("PRECONDITION_FAILED", 412) });
    const form = await openEditor();
    const notes = within(form).getByLabelText(NOTES_STRINGS.notesLabel) as HTMLTextAreaElement;
    expect(notes.value).toBe(NOTES);
    expect((within(form).getByLabelText(NOTES_STRINGS.legalNameLabel) as HTMLInputElement).value).toBe(
      "Acme Travel AS",
    );

    fireEvent.change(notes, { target: { value: "Moved to the Growth plan in November." } });
    submit(NOTES_STRINGS.save, form);
    const notice = await failureNotice(form);

    // The edit was sent against the version the page showed.
    const [patch] = calls("PATCH", TENANT_PATH);
    expect(patch?.headers.get("if-match")).toBe('"3"');
    expectSessionHeaders(patch);
    expect(await bodies("PATCH", TENANT_PATH)).toEqual([
      { notes: "Moved to the Growth plan in November.", legalName: "Acme Travel AS" },
    ]);
    // The reload message, with a full reload of the page, and the typed text still there.
    expect(notice.getAttribute("data-code")).toBe("PRECONDITION_FAILED");
    expect(within(notice).getByText(NOTES_STRINGS.stale)).toBeTruthy();
    expect(
      within(notice).getByRole("link", { name: TENANT_ACTION_STRINGS.reload }).getAttribute("href"),
    ).toBe(PAGE_PATH);
    expect(notes.value).toBe("Moved to the Growth plan in November.");
    expect(document.body.textContent).not.toContain("The API's own text");
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();
  });

  it("saves with If-Match, clears an emptied field, and sends the saved version next time", async () => {
    let version = 3;
    routes({
      [`PATCH ${TENANT_PATH}`]: async (request) => {
        const body = (await request.clone().json()) as { notes: string | null; legalName: string | null };
        version += 1;
        return json(tenant({ notes: body.notes, legalName: body.legalName, version }), 200);
      },
    });
    const form = await openEditor();
    fireEvent.change(within(form).getByLabelText(NOTES_STRINGS.legalNameLabel), { target: { value: "  " } });
    fireEvent.change(within(form).getByLabelText(NOTES_STRINGS.notesLabel), {
      target: { value: "  Pilot customer.  " },
    });
    submit(NOTES_STRINGS.save, form);

    expect(await screen.findByText(NOTES_STRINGS.saved, {}, UI_WAIT)).toBeTruthy();
    expect(screen.queryByRole("form", { name: NOTES_STRINGS.formTitle })).toBeNull();
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);

    // Edited again before the revalidated page arrived: the form starts from what was saved, with its version.
    fireEvent.click(screen.getByRole("button", { name: NOTES_STRINGS.edit }));
    const again = screen.getByRole("form", { name: NOTES_STRINGS.formTitle });
    expect((within(again).getByLabelText(NOTES_STRINGS.notesLabel) as HTMLTextAreaElement).value).toBe(
      "Pilot customer.",
    );
    submit(NOTES_STRINGS.save, again);
    await waitFor(() => expect(calls("PATCH", TENANT_PATH)).toHaveLength(2), UI_WAIT);

    expect(calls("PATCH", TENANT_PATH).map((request) => request.headers.get("if-match"))).toEqual([
      '"3"',
      '"4"',
    ]);
    expect(await bodies("PATCH", TENANT_PATH)).toEqual([
      { notes: "Pilot customer.", legalName: null },
      { notes: "Pilot customer.", legalName: null },
    ]);
  });

  it("refuses notes or a legal name that are too long at their field, and a form without its version", async () => {
    const previous: NotesState = {
      status: "idle",
      version: 3,
      values: { notes: NOTES, legalName: "Acme Travel AS" },
      fieldErrors: {},
    };
    const tooLong = await saveTenantNotes(
      previous,
      formData({ tenantId: TENANT_ID, version: "3", notes: "😀".repeat(4001), legalName: "x".repeat(201) }),
    );
    expect(tooLong).toMatchObject({
      status: "failed",
      code: "VALIDATION_FAILED",
      version: 3,
      fieldErrors: { notes: NOTES_STRINGS.notesTooLong, legalName: NOTES_STRINGS.legalNameTooLong },
    });
    expect(
      await saveTenantNotes(previous, formData({ tenantId: TENANT_ID, notes: "x", legalName: "" })),
    ).toMatchObject({ status: "failed", message: TENANT_ACTION_STRINGS.formExpired });
    // Exactly 4,000 code points pass the check.
    routes({ [`PATCH ${TENANT_PATH}`]: () => json(tenant({ notes: "😀".repeat(4000), version: 4 }), 200) });
    expect(
      await saveTenantNotes(
        previous,
        formData({
          tenantId: TENANT_ID,
          version: "3",
          notes: "😀".repeat(4000),
          legalName: "Acme Travel AS",
        }),
      ),
    ).toMatchObject({ status: "saved", version: 4 });
    expect(calls("PATCH", TENANT_PATH)).toHaveLength(1);
  });

  it("words a rate limit with its wait and puts the API's field errors at their fields, keeping what was typed", async () => {
    const previous: NotesState = {
      status: "idle",
      version: 3,
      values: { notes: NOTES, legalName: "Acme Travel AS" },
      fieldErrors: {},
    };
    const typed = { tenantId: TENANT_ID, version: "3", notes: "Typed notes.", legalName: "Typed AS" };
    let answer: Response = new Response(
      JSON.stringify({
        error: { code: "RATE_LIMITED", message: "The API's own text, never shown", status: 429 },
      }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "90" } },
    );
    routes({ [`PATCH ${TENANT_PATH}`]: () => answer });

    expect(await saveTenantNotes(previous, formData(typed))).toEqual({
      status: "failed",
      code: "RATE_LIMITED",
      version: 3,
      values: { notes: "Typed notes.", legalName: "Typed AS" },
      fieldErrors: {},
      message: TENANT_ACTION_STRINGS.rateLimitedFor(90),
    });
    expect(TENANT_ACTION_STRINGS.rateLimitedFor(90)).toContain("2 minutes");

    answer = json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: "The API's own text, never shown",
          status: 400,
          fieldErrors: [
            { path: "/legalName", code: "maxLength", message: "The API's own text, never shown" },
          ],
        },
      },
      400,
    );
    expect(await saveTenantNotes(previous, formData(typed))).toEqual({
      status: "failed",
      code: "VALIDATION_FAILED",
      version: 3,
      values: { notes: "Typed notes.", legalName: "Typed AS" },
      fieldErrors: { legalName: NOTES_STRINGS.legalNameTooLong },
    });
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();
  });
});

// ---- Assign an office ---------------------------------------------------------------------------------------------

describe("assign an office", () => {
  /** An OTA whose test connection waits for an office, and the pool's available offices of test. */
  function pendingRoutes(overrides: Record<string, Route> = {}): void {
    routes({
      [`GET ${TENANT_PATH}`]: () => json(detail({ amadeusConnections: [pendingAmadeusConnection()] }), 200),
      [`GET ${OFFICES_PATH}`]: () =>
        json(
          {
            data: [
              office(OFFICE_ROW_1, "PAR1A0001", { notes: "PAD005-SENTINEL-OFFICE-NOTES" }),
              office(OFFICE_ROW_2, "PAR1A0002"),
            ],
            page: { nextCursor: null, limit: 200 },
          },
          200,
        ),
      ...overrides,
    });
  }

  it("[PAD-005 AC3] assigning an office turns the connection active on the page", async () => {
    pendingRoutes({
      [`POST ${OFFICES_PATH}/${OFFICE_ROW_2}/assign`]: () =>
        json(
          {
            office: office(OFFICE_ROW_2, "PAR1A0002", {
              status: "assigned",
              assignedTenant: { id: TENANT_ID, key: "acme" },
              assignedAt: "2026-10-20T10:12:30Z",
              version: 2,
            }),
            connection: amadeusConnection({
              officeIds: ["PAR1A0002"],
              defaultOfficeId: "PAR1A0002",
              queuingOfficeId: "PAR1A0002",
              ownerOfficeId: "PAR1A0002",
              lastVerifiedAt: null,
              version: 2,
            }),
          },
          200,
        ),
    });
    const view = await openTenant();
    // The page asks the pool for the available offices of the connection's environment.
    const [list] = calls("GET", OFFICES_PATH);
    expect([...new URL(list?.url ?? "").searchParams.entries()].sort()).toEqual([
      ["environment", "test"],
      ["limit", "200"],
      ["status", "available"],
    ]);
    expectSessionHeaders(list);

    let card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", { name: "Amadeus, Test" });
    expect(within(card).getByText("Pending")).toBeTruthy();
    const assign = within(card).getByRole("region", { name: ASSIGN_OFFICE_STRINGS.title });
    const select = within(assign).getByLabelText(ASSIGN_OFFICE_STRINGS.officeLabel) as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(["PAR1A0001", "PAR1A0002"]);
    fireEvent.change(select, { target: { value: OFFICE_ROW_2 } });
    submit(ASSIGN_OFFICE_STRINGS.assign, assign);

    const notice = await doneNotice(card);
    expect(await bodies("POST", `${OFFICES_PATH}/${OFFICE_ROW_2}/assign`)).toEqual([{ tenantId: TENANT_ID }]);
    expectSessionHeaders(calls("POST", `${OFFICES_PATH}/${OFFICE_ROW_2}/assign`)[0]);
    expect(within(notice).getByText(ASSIGN_OFFICE_STRINGS.assigned("PAR1A0002"))).toBeTruthy();
    expect(within(notice).getByText("Active")).toBeTruthy();
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);

    // Next.js renders the revalidated page with the action's answer: the card shows the active connection and its
    // office, the picker is gone (no office list is loaded), and the outcome stays.
    fetchMock.mockClear();
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(
          detail({
            amadeusConnections: [
              amadeusConnection({
                officeIds: ["PAR1A0002"],
                defaultOfficeId: "PAR1A0002",
                queuingOfficeId: "PAR1A0002",
                ownerOfficeId: "PAR1A0002",
                version: 2,
              }),
            ],
          }),
          200,
        ),
    });
    await view.rerender();
    expect(calls("GET", OFFICES_PATH)).toHaveLength(0);
    card = within(screen.getByRole("tabpanel")).getByRole("region", { name: "Amadeus, Test" });
    const status = within(card).getByText("Status").nextElementSibling as HTMLElement;
    expect(within(status).getByText("Active")).toBeTruthy();
    expect(within(card).getAllByText("PAR1A0002").length).toBeGreaterThan(0);
    expect(within(card).queryByRole("region", { name: ASSIGN_OFFICE_STRINGS.title })).toBeNull();
    expect(within(card).getByText(ASSIGN_OFFICE_STRINGS.assigned("PAR1A0002"))).toBeTruthy();
  });

  it("says when no office is available or the list cannot be loaded, and words an office another OTA got", async () => {
    pendingRoutes({
      [`GET ${OFFICES_PATH}`]: () => json({ data: [], page: { nextCursor: null, limit: 200 } }, 200),
    });
    await openTenant();
    let card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", { name: "Amadeus, Test" });
    expect(within(card).getByText(ASSIGN_OFFICE_STRINGS.noneAvailable, { exact: false })).toBeTruthy();
    expect(
      within(card).getByRole("link", { name: ASSIGN_OFFICE_STRINGS.poolLink }).getAttribute("href"),
    ).toBe("/amadeus/offices?environment=test&status=available");
    expect(within(card).queryByRole("button", { name: ASSIGN_OFFICE_STRINGS.assign })).toBeNull();
    cleanup();

    // The tenant still shows when the pool cannot be listed.
    pendingRoutes({ [`GET ${OFFICES_PATH}`]: () => apiError("INTERNAL_ERROR", 500) });
    await openTenant();
    card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", { name: "Amadeus, Test" });
    expect(within(card).getByText(ASSIGN_OFFICE_STRINGS.unavailable, { exact: false })).toBeTruthy();
    cleanup();

    pendingRoutes({
      [`POST ${OFFICES_PATH}/${OFFICE_ROW_1}/assign`]: () => apiError("AMADEUS_OFFICE_UNAVAILABLE", 409),
    });
    await openTenant();
    card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", { name: "Amadeus, Test" });
    submit(ASSIGN_OFFICE_STRINGS.assign, card);
    expect((await failureNotice(card)).textContent).toBe(ASSIGN_OFFICE_STRINGS.officeUnavailable);
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();

    // A made-up pool entry is refused before any call.
    expect(
      await assignAmadeusOffice(
        { status: "idle" },
        formData({ tenantId: TENANT_ID, officeRowId: "NCE1A0955" }),
      ),
    ).toMatchObject({ status: "failed", message: ASSIGN_OFFICE_STRINGS.officeInvalid });
    expect(calls("POST", `${OFFICES_PATH}/NCE1A0955/assign`)).toHaveLength(0);
  });

  it("offers no office for an active connection or the OTA's own credentials, and hands the forms only ids and statuses", async () => {
    pendingRoutes();
    const tree = await page();
    // What Next.js would send to the browser: the forms' props hold the office ids, never other fields of the pool.
    const payload = JSON.stringify(serverPayload(tree));
    expect(payload).toContain(OFFICE_ROW_1);
    expect(payload).toContain("PAR1A0001");
    expect(payload).not.toContain("PAD005-SENTINEL-OFFICE-NOTES");
    expect(payload).not.toContain("ama_01JA2Y8K3M7P1R5T9W3Z7C1F5H");

    // An active connection and one with the OTA's own credentials need no office: the pool is not asked.
    fetchMock.mockClear();
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(
          detail({
            amadeusConnections: [
              amadeusConnection(),
              amadeusConnection({
                id: "sc_01JA2ZB9C3E7G1J5M9Q3S7V1X6",
                environment: "live",
                credentialSource: "tenant",
                status: "pending_verification",
                officeIds: [],
              }),
            ],
          }),
          200,
        ),
    });
    await openTenant();
    expect(calls("GET", OFFICES_PATH)).toHaveLength(0);
    openTab(TENANT_TAB_LABELS.connections);
    expect(screen.queryByRole("region", { name: ASSIGN_OFFICE_STRINGS.title })).toBeNull();
  });
});

// ---- Supply sources, the daily limit and supply ids (PAD-019) -------------------------------------------------------

const SOURCE_ID = "ssr_01JC9T2W6Y0A4C8E2G6J0M4P8R";
const OWN_SOURCE_ID = "ssr_01JC9T4M8Q2S6V0X4Z8B2D6F0H";
const SUPPLY_ID_OLD = "sup_3HQ8V1C6ZT9M2K5R";
const SUPPLY_ID_NEW = "sup_7K2M9Q4W8X3T6P1N";
const STATE_PATH = `${TENANT_PATH}/supply-sources/${SOURCE_ID}/state`;
const LIMIT_PATH = `${TENANT_PATH}/supply-daily-limit`;
const ROTATE_PATH = `/v1/admin/supply-sources/${SOURCE_ID}/rotate-supply-id`;
const SOURCE_TITLE = "amadeus, Test, Velexis";
const SWITCH_REASON = "First OTA on the test wallet after the pilot sign-off.";

function supplySource(
  overrides: Partial<Schemas["AdminTenantSupplySource"]> = {},
): Schemas["AdminTenantSupplySource"] {
  return {
    id: SOURCE_ID,
    supplierId: "amadeus",
    environment: "test",
    credentialSource: "velexis",
    supplyId: SUPPLY_ID_OLD,
    salesEnabled: true,
    connectionId: "sc_01JA2ZB9C3E7G1J5M9Q3S7V1X5",
    connectionStatus: "active",
    supplierSalesEnabled: true,
    salesStop: null,
    sells: true,
    ...overrides,
  };
}

/** The OTA's detail with its supply sources and daily limit. */
function supplyDetail(
  sources: Schemas["AdminTenantSupplySource"][] = [supplySource()],
  amount = 0,
): Schemas["AdminTenantDetail"] {
  return detail({ supplySources: sources, supplyDailyLimit: { amount } });
}

/** `adminRotateSupplyId`'s and `adminResolveSupplyId`'s source: the new id current, the old one retired. */
function rotatedSource(overrides: Partial<Schemas["AdminSupplySource"]> = {}): Schemas["AdminSupplySource"] {
  return {
    id: SOURCE_ID,
    supplierId: "amadeus",
    environment: "test",
    credentialSource: "velexis",
    tenant: null,
    supplyId: SUPPLY_ID_NEW,
    supplyIds: [
      { supplyId: SUPPLY_ID_NEW, issuedAt: "2027-04-02T09:15:00Z", retiredAt: null },
      { supplyId: SUPPLY_ID_OLD, issuedAt: "2026-11-27T07:00:00Z", retiredAt: "2027-04-02T09:15:00Z" },
    ],
    ...overrides,
  };
}

/** The supply tab and the card of the Velexis test source. */
function supplyCard(title = SOURCE_TITLE): HTMLElement {
  return within(openTab(TENANT_TAB_LABELS.supply)).getByRole("region", { name: title });
}

/** The daily limit's panel of the open supply tab. */
function limitPanel(): HTMLElement {
  return within(screen.getByRole("tabpanel")).getByRole("region", { name: DAILY_LIMIT_STRINGS.title });
}

/** The look-up's panel of the open supply tab. */
function lookupPanel(): HTMLElement {
  return within(screen.getByRole("tabpanel")).getByRole("region", { name: SUPPLY_ID_STRINGS.lookupTitle });
}

describe("the supply tab (PAD-019)", () => {
  it("[PAD-019 AC2] switching a source off asks for a reason, says what off stops, and shows the new state", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () => json(supplyDetail(), 200),
      [`POST ${STATE_PATH}`]: () => json(supplySource({ salesEnabled: false, sells: false }), 200),
    });
    await openTenant();
    const card = supplyCard();

    const dialog = await openReasonDialog(
      `${SUPPLY_STATE_STRINGS.switchOff}${SUPPLY_STATE_STRINGS.of(SOURCE_TITLE)}`,
      SUPPLY_STATE_STRINGS.offTitle(SOURCE_TITLE, "Acme Travel"),
    );
    // What off stops, and that the OTA's existing bookings stay serviced (step 3).
    const description = within(dialog).getByText(SUPPLY_STATE_STRINGS.offDescription).textContent ?? "";
    expect(description).toMatch(/leaves this OTA's new searches/);
    expect(description).toMatch(/refused at pricing and checkout/);
    expect(description).toMatch(/existing bookings on it are still ticketed, polled, synced and serviced/);

    // No reason, then four characters: refused at the field, nothing is sent.
    submit(SUPPLY_STATE_STRINGS.offConfirm, dialog);
    expect(within(dialog).getByText(REASON_STRINGS.required)).toBeTruthy();
    confirmReason(dialog, "Stop", SUPPLY_STATE_STRINGS.offConfirm);
    expect(within(dialog).getByText(REASON_STRINGS.tooShort)).toBeTruthy();
    expect(calls("POST", STATE_PATH)).toHaveLength(0);

    confirmReason(dialog, ` ${SWITCH_REASON} `, SUPPLY_STATE_STRINGS.offConfirm);
    const notice = await doneNotice(card);
    expect(within(notice).getByText(SUPPLY_STATE_STRINGS.switchedOff)).toBeTruthy();
    expect(notice.textContent).toContain(`${SUPPLY_STATE_STRINGS.sellsNow} ${SUPPLY_STRINGS.no}`);
    expect(await bodies("POST", STATE_PATH)).toEqual([{ salesEnabled: false, reason: SWITCH_REASON }]);
    expectSessionHeaders(calls("POST", STATE_PATH)[0]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
  });

  it("switches a source on, and words its conflicts and the refusal of a role holder with the tab's own text", async () => {
    let answer: Response = apiError("CONFLICT", 409, { reason: "no_connection" });
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(supplyDetail([supplySource({ salesEnabled: false, sells: false })]), 200),
      [`POST ${STATE_PATH}`]: () => answer,
    });
    await openTenant();
    const card = supplyCard();
    const name = `${SUPPLY_STATE_STRINGS.switchOn}${SUPPLY_STATE_STRINGS.of(SOURCE_TITLE)}`;
    const title = SUPPLY_STATE_STRINGS.onTitle(SOURCE_TITLE, "Acme Travel");
    expect(within(card).queryByRole("button", { name: /Switch off/ })).toBeNull();

    /** Switches on with a reason and waits until the card's refusal reads `expected`. */
    const attempt = async (expected: string): Promise<void> => {
      const dialog = await openReasonDialog(name, title);
      expect(within(dialog).getByText(SUPPLY_STATE_STRINGS.onDescription)).toBeTruthy();
      confirmReason(dialog, SWITCH_REASON, SUPPLY_STATE_STRINGS.onConfirm);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), UI_WAIT);
      await waitFor(
        () => expect(card.querySelector('[data-notice="failed"]')?.textContent).toBe(expected),
        UI_WAIT,
      );
    };
    await attempt(SUPPLY_STATE_STRINGS.noConnection);
    answer = apiError("CONFLICT", 409, { reason: "other_source" });
    await attempt(SUPPLY_STATE_STRINGS.otherSource);
    answer = apiError("FORBIDDEN", 403, { reason: "platform_admin_required" });
    await attempt(SUPPLY_STRINGS.platformAdminRequired);
    expect(card.textContent).not.toContain(ADMIN_LIST_STRINGS.platformAdminRequired);
    expect(document.body.textContent).not.toContain("The API's own text");
    expect(await bodies("POST", STATE_PATH)).toEqual([
      { salesEnabled: true, reason: SWITCH_REASON },
      { salesEnabled: true, reason: SWITCH_REASON },
      { salesEnabled: true, reason: SWITCH_REASON },
    ]);
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();

    // A FORBIDDEN without that reason keeps the catalogue's words; a source gone is worded for the tab.
    answer = apiError("FORBIDDEN", 403);
    const valid = { tenantId: TENANT_ID, supplySourceId: SOURCE_ID, salesEnabled: "true", reason: REASON };
    expect(await setSupplySourceState({ status: "idle" }, formData(valid))).toEqual({
      status: "failed",
      code: "FORBIDDEN",
      message: ERROR_MESSAGES.FORBIDDEN,
    });
    answer = apiError("NOT_FOUND", 404);
    expect(await setSupplySourceState({ status: "idle" }, formData(valid))).toMatchObject({
      message: SUPPLY_STATE_STRINGS.sourceGone,
    });

    // Fields the form never sends that way, and a missing reason, are refused before any call.
    const sent = calls("POST", STATE_PATH).length;
    for (const fields of [
      { ...valid, salesEnabled: "yes" },
      { ...valid, supplySourceId: SUPPLY_ID_OLD },
      { ...valid, tenantId: "ten_short" },
    ]) {
      expect(await setSupplySourceState({ status: "idle" }, formData(fields))).toEqual({
        status: "failed",
        code: "VALIDATION_FAILED",
        message: TENANT_ACTION_STRINGS.formExpired,
      });
    }
    expect(
      await setSupplySourceState({ status: "idle" }, formData({ ...valid, reason: "   " })),
    ).toMatchObject({ message: REASON_STRINGS.required });
    expect(calls("POST", STATE_PATH)).toHaveLength(sent);

    // The server action itself sends the reason trimmed, as `AdminReason` counts it (the dialog trims it too).
    answer = json(supplySource({ salesEnabled: true, sells: true }), 200);
    expect(
      await setSupplySourceState({ status: "idle" }, formData({ ...valid, reason: `  ${REASON}  ` })),
    ).toEqual({ status: "done", salesEnabled: true, sells: true });
    expect((await bodies("POST", STATE_PATH)).at(-1)).toEqual({ salesEnabled: true, reason: REASON });
  });

  it("asks for a step-up on REAUTH_REQUIRED and switches again with the same reason after the code", async () => {
    let attempts = 0;
    routes({
      [`GET ${TENANT_PATH}`]: () => json(supplyDetail(), 200),
      [`POST ${STATE_PATH}`]: () => {
        attempts += 1;
        return attempts === 1
          ? apiError("REAUTH_REQUIRED", 401)
          : json(supplySource({ salesEnabled: false, sells: false }), 200);
      },
      "POST /v1/admin/auth/step-up": () =>
        json(
          {
            accessToken: "pad019-stepped-up-access-token",
            accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
            refreshToken: "pad019-stepped-up-refresh-token",
            refreshTokenExpiresAt: new Date(Date.now() + 7_200_000).toISOString(),
            admin: {
              id: "acc_01JA2YQ3M7R1T5W9Z3C7F1H5K9",
              email: "lena.holm@velexis.example.com",
              fullName: "Lena Holm",
              features: {},
            },
          },
          200,
        ),
    });
    await openTenant();
    const card = supplyCard();
    const dialog = await openReasonDialog(
      `${SUPPLY_STATE_STRINGS.switchOff}${SUPPLY_STATE_STRINGS.of(SOURCE_TITLE)}`,
      SUPPLY_STATE_STRINGS.offTitle(SOURCE_TITLE, "Acme Travel"),
    );
    confirmReason(dialog, SWITCH_REASON, SUPPLY_STATE_STRINGS.offConfirm);

    const stepUp = await screen.findByRole("dialog", { name: STEP_UP_STRINGS.title }, UI_WAIT);
    fireEvent.change(within(stepUp).getByLabelText(STEP_UP_STRINGS.codeLabel), {
      target: { value: "492039" },
    });
    submit(STEP_UP_STRINGS.submit, stepUp);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), UI_WAIT);

    const notice = await doneNotice(card);
    expect(within(notice).getByText(SUPPLY_STATE_STRINGS.switchedOff)).toBeTruthy();
    const sent = { salesEnabled: false, reason: SWITCH_REASON };
    expect(await bodies("POST", STATE_PATH)).toEqual([sent, sent]);
  });

  it("[PAD-019 AC2] the limit form names the unit and what 0 means, refuses a bad amount or a missing reason before any call, and the saved limit shows after the reload", async () => {
    let saved = 0;
    routes({
      [`GET ${TENANT_PATH}`]: () => json(supplyDetail([supplySource()], saved), 200),
      [`POST ${LIMIT_PATH}`]: () => {
        saved = 250_000;
        return json({ amount: saved }, 200);
      },
    });
    const view = await openTenant();
    openTab(TENANT_TAB_LABELS.supply);
    let panel = limitPanel();
    expect(within(panel).getByText(DAILY_LIMIT_STRINGS.amount("0"))).toBeTruthy();

    // The text at the field: the unit and what 0 means, read with the field; nothing on (45a) or (45b).
    const field = within(panel).getByLabelText(DAILY_LIMIT_STRINGS.label);
    const hint = field
      .getAttribute("aria-describedby")
      ?.split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(hint).toEqual([DAILY_LIMIT_STRINGS.hint]);
    expect(DAILY_LIMIT_STRINGS.hint).toMatch(/minor units of the currency of Velexis's PKFare wallet/);
    expect(DAILY_LIMIT_STRINGS.hint).toMatch(/per UTC calendar day/);
    expect(DAILY_LIMIT_STRINGS.hint).toMatch(
      /With 0, no ticket is paid from Velexis's wallet for this OTA until staff set a limit above 0\./,
    );
    expect(DAILY_LIMIT_STRINGS.hint).not.toMatch(/test|live|search|pric|offer/i);

    // A value that is no amount is refused at the field, and the dialog cannot open.
    const button = within(panel).getByRole("button", { name: DAILY_LIMIT_STRINGS.set });
    expect(button.hasAttribute("disabled")).toBe(true);
    for (const [value, problem] of [
      ["abc", DAILY_LIMIT_STRINGS.invalid],
      ["-1", DAILY_LIMIT_STRINGS.invalid],
      ["1.5", DAILY_LIMIT_STRINGS.invalid],
      ["2,500", DAILY_LIMIT_STRINGS.invalid],
      ["1e3", DAILY_LIMIT_STRINGS.invalid],
      ["9007199254740992", DAILY_LIMIT_STRINGS.tooLarge],
    ] as const) {
      fireEvent.change(field, { target: { value } });
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(within(panel).getByText(problem)).toBeTruthy();
      expect(button.hasAttribute("disabled")).toBe(true);
    }
    fireEvent.change(field, { target: { value: "9007199254740991" } });
    expect(field.getAttribute("aria-invalid")).toBeNull();
    expect(button.hasAttribute("disabled")).toBe(false);

    // 0 says what it means in the dialog too.
    fireEvent.change(field, { target: { value: "0" } });
    let dialog = await openReasonDialog(
      DAILY_LIMIT_STRINGS.set,
      DAILY_LIMIT_STRINGS.setTitle("Acme Travel", "0"),
    );
    expect(
      within(dialog).getByText(
        `${DAILY_LIMIT_STRINGS.setDescription("0")} ${DAILY_LIMIT_STRINGS.zeroDescription}`,
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: REASON_STRINGS.cancel }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), UI_WAIT);

    fireEvent.change(field, { target: { value: " 250000 " } });
    dialog = await openReasonDialog(
      DAILY_LIMIT_STRINGS.set,
      DAILY_LIMIT_STRINGS.setTitle("Acme Travel", "250,000"),
    );
    expect(within(dialog).getByText(DAILY_LIMIT_STRINGS.setDescription("250,000"))).toBeTruthy();
    submit(DAILY_LIMIT_STRINGS.setConfirm, dialog);
    expect(within(dialog).getByText(REASON_STRINGS.required)).toBeTruthy();
    expect(calls("POST", LIMIT_PATH)).toHaveLength(0);
    confirmReason(
      dialog,
      "Pilot limit agreed with the OTA for the first live week.",
      DAILY_LIMIT_STRINGS.setConfirm,
    );

    const notice = await doneNotice(panel);
    expect(notice.textContent).toBe(DAILY_LIMIT_STRINGS.saved("250,000"));
    expect(await bodies("POST", LIMIT_PATH)).toEqual([
      { amount: 250_000, reason: "Pilot limit agreed with the OTA for the first live week." },
    ]);
    expectSessionHeaders(calls("POST", LIMIT_PATH)[0]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);

    // The page Next.js renders again after the revalidation shows the saved limit.
    await view.rerender();
    openTab(TENANT_TAB_LABELS.supply);
    panel = limitPanel();
    expect(within(panel).getByText(DAILY_LIMIT_STRINGS.amount("250,000"))).toBeTruthy();
    expect(calls("GET", TENANT_PATH)).toHaveLength(2);
  });

  it("the limit's server action checks the amount and the reason again, and words the API's refusals", async () => {
    let answer: Response = apiError("FORBIDDEN", 403, { reason: "platform_admin_required" });
    routes({ [`POST ${LIMIT_PATH}`]: () => answer });
    const valid = { tenantId: TENANT_ID, amount: "250000", reason: REASON };

    for (const [amount, problem] of [
      ["", DAILY_LIMIT_STRINGS.invalid],
      ["12x", DAILY_LIMIT_STRINGS.invalid],
      ["-5", DAILY_LIMIT_STRINGS.invalid],
      ["99999999999999999999", DAILY_LIMIT_STRINGS.tooLarge],
      ["9007199254740992", DAILY_LIMIT_STRINGS.tooLarge],
    ] as const) {
      expect(await setSupplyDailyLimit({ status: "idle" }, formData({ ...valid, amount }))).toEqual({
        status: "failed",
        code: "VALIDATION_FAILED",
        message: problem,
        fieldError: problem,
      });
    }
    expect(
      await setSupplyDailyLimit({ status: "idle" }, formData({ ...valid, reason: "abc" })),
    ).toMatchObject({
      message: REASON_STRINGS.tooShort,
    });
    expect(
      await setSupplyDailyLimit({ status: "idle" }, formData({ ...valid, tenantId: "acme" })),
    ).toMatchObject({ message: TENANT_ACTION_STRINGS.formExpired });
    expect(calls("POST", LIMIT_PATH)).toHaveLength(0);

    expect(await setSupplyDailyLimit({ status: "idle" }, formData(valid))).toEqual({
      status: "failed",
      code: "FORBIDDEN",
      message: SUPPLY_STRINGS.platformAdminRequired,
    });
    answer = json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: "The API's own text, never shown",
          status: 400,
          fieldErrors: [{ path: "/amount", code: "maximum", message: "The API's own text, never shown" }],
        },
      },
      400,
    );
    expect(await setSupplyDailyLimit({ status: "idle" }, formData(valid))).toEqual({
      status: "failed",
      code: "VALIDATION_FAILED",
      message: DAILY_LIMIT_STRINGS.invalid,
      fieldError: DAILY_LIMIT_STRINGS.invalid,
    });
    answer = apiError("NOT_FOUND", 404);
    expect(await setSupplyDailyLimit({ status: "idle" }, formData(valid))).toMatchObject({
      message: TENANT_ACTION_STRINGS.tenantGone,
    });
    // The largest amount a JSON number holds exactly is sent as it is.
    answer = json({ amount: 9_007_199_254_740_991 }, 200);
    expect(
      await setSupplyDailyLimit({ status: "idle" }, formData({ ...valid, amount: "9007199254740991" })),
    ).toEqual({ status: "done", amount: 9_007_199_254_740_991 });
    expect((await bodies("POST", LIMIT_PATH)).at(-1)).toEqual({
      amount: 9_007_199_254_740_991,
      reason: REASON,
    });
    // The server action itself trims the amount and the reason (the dialog trims the reason too).
    answer = json({ amount: 0 }, 200);
    expect(
      await setSupplyDailyLimit(
        { status: "idle" },
        formData({ ...valid, amount: " 0 ", reason: `  ${REASON}  ` }),
      ),
    ).toEqual({ status: "done", amount: 0 });
    expect((await bodies("POST", LIMIT_PATH)).at(-1)).toEqual({ amount: 0, reason: REASON });

    // The browser's own check is the same rule.
    expect(amountProblem("")).toBeUndefined();
    expect(amountProblem(" 0 ")).toBeUndefined();
    expect(amountProblem("007")).toBeUndefined();
    expect(amountProblem("0x10")).toBe(DAILY_LIMIT_STRINGS.invalid);
    expect(amountProblem("9007199254740991")).toBeUndefined();
    expect(amountProblem("9007199254740992")).toBe(DAILY_LIMIT_STRINGS.tooLarge);
  });

  it("shows the API's refusal of the amount at the limit field, until the amount changes", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () => json(supplyDetail(), 200),
      [`POST ${LIMIT_PATH}`]: () =>
        json(
          {
            error: {
              code: "VALIDATION_FAILED",
              message: "The API's own text, never shown",
              status: 400,
              fieldErrors: [{ path: "/amount", code: "maximum", message: "The API's own text, never shown" }],
            },
          },
          400,
        ),
    });
    await openTenant();
    openTab(TENANT_TAB_LABELS.supply);
    const panel = limitPanel();
    const field = within(panel).getByLabelText(DAILY_LIMIT_STRINGS.label);
    fireEvent.change(field, { target: { value: "250000" } });
    const dialog = await openReasonDialog(
      DAILY_LIMIT_STRINGS.set,
      DAILY_LIMIT_STRINGS.setTitle("Acme Travel", "250,000"),
    );
    confirmReason(dialog, SWITCH_REASON, DAILY_LIMIT_STRINGS.setConfirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), UI_WAIT);

    // At the field, read with it, and not again in a notice; never the API's own text.
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"), UI_WAIT);
    expect(within(panel).getAllByText(DAILY_LIMIT_STRINGS.invalid)).toHaveLength(1);
    expect(field.getAttribute("aria-describedby")?.split(" ")).toHaveLength(2);
    expect(panel.querySelector('[data-notice="failed"]')).toBeNull();
    expect(document.body.textContent).not.toContain("The API's own text");
    expect(await bodies("POST", LIMIT_PATH)).toEqual([{ amount: 250_000, reason: SWITCH_REASON }]);

    // A new amount is checked afresh: the answer about the old one goes.
    fireEvent.change(field, { target: { value: "250001" } });
    expect(field.getAttribute("aria-invalid")).toBeNull();
    expect(within(panel).queryByText(DAILY_LIMIT_STRINGS.invalid)).toBeNull();
  });

  it("[PAD-019 AC3] after a rotation the page shows the new id, and the look-up still finds the old one", async () => {
    let rotated = false;
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(supplyDetail([supplySource({ supplyId: rotated ? SUPPLY_ID_NEW : SUPPLY_ID_OLD })]), 200),
      [`POST ${ROTATE_PATH}`]: () => {
        rotated = true;
        return json(rotatedSource(), 200);
      },
      [`GET /v1/admin/supply-ids/${SUPPLY_ID_OLD}`]: () =>
        json(
          {
            supplyId: SUPPLY_ID_OLD,
            current: false,
            issuedAt: "2026-11-27T07:00:00Z",
            retiredAt: "2027-04-02T09:15:00Z",
            source: rotatedSource(),
          },
          200,
        ),
    });
    const view = await openTenant();
    let card = supplyCard();
    expect(within(card).getByText(SUPPLY_ID_OLD)).toBeTruthy();

    fireEvent.click(
      within(card).getByRole("button", {
        name: `${SUPPLY_ID_STRINGS.rotate}${SUPPLY_ID_STRINGS.of(SOURCE_TITLE)}`,
      }),
    );
    const confirm = await screen.findByRole(
      "alertdialog",
      { name: SUPPLY_ID_STRINGS.rotateTitle(SOURCE_TITLE) },
      UI_WAIT,
    );
    // A Velexis source serves every OTA: the dialog says so, and that the old id keeps finding the source.
    expect(
      within(confirm).getByText(
        `${SUPPLY_ID_STRINGS.rotateDescription(SUPPLY_ID_OLD)} ${SUPPLY_ID_STRINGS.rotateShared}`,
      ),
    ).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: SUPPLY_ID_STRINGS.rotateConfirm }));

    const notice = await doneNotice(card);
    expect(within(notice).getByText(SUPPLY_ID_STRINGS.rotated(SUPPLY_ID_NEW))).toBeTruthy();
    expect(within(notice).getByText(SUPPLY_ID_STRINGS.oldStillResolves(SUPPLY_ID_OLD))).toBeTruthy();
    expect(calls("POST", ROTATE_PATH)).toHaveLength(1);
    expect(await calls("POST", ROTATE_PATH)[0]?.clone().text()).toBe("");
    expectSessionHeaders(calls("POST", ROTATE_PATH)[0]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);

    // The page after the revalidation shows the new id on the source.
    await view.rerender();
    card = supplyCard();
    expect(within(card).getByText(SUPPLY_ID_NEW)).toBeTruthy();
    expect(within(card).queryByText(SUPPLY_ID_OLD)).toBeNull();

    // The look-up still finds the old id, with its dates and its source.
    const lookup = lookupPanel();
    fireEvent.change(within(lookup).getByLabelText(SUPPLY_ID_STRINGS.lookupLabel), {
      target: { value: ` ${SUPPLY_ID_OLD} ` },
    });
    submit(SUPPLY_ID_STRINGS.lookup, lookup);
    const found = await doneNotice(lookup);
    expect(within(found).getByText(SUPPLY_ID_STRINGS.oldId(SUPPLY_ID_OLD))).toBeTruthy();
    expect(within(found).getByText(SUPPLY_ID_STRINGS.retired)).toBeTruthy();
    expect(within(found).getByText(SOURCE_ID)).toBeTruthy();
    expect(within(found).getByText(SUPPLY_ID_NEW)).toBeTruthy();
    expect(within(found).getByText("Velexis's account, which serves every OTA")).toBeTruthy();
    expect(calls("GET", `/v1/admin/supply-ids/${SUPPLY_ID_OLD}`)).toHaveLength(1);
    expectSessionHeaders(calls("GET", `/v1/admin/supply-ids/${SUPPLY_ID_OLD}`)[0]);
  });

  it("the look-up refuses a malformed id at its field without a call, words an unknown id, and names the OTA of an own source", async () => {
    let answer: Response = apiError("NOT_FOUND", 404);
    routes({
      [`GET ${TENANT_PATH}`]: () => json(supplyDetail(), 200),
      [`GET /v1/admin/supply-ids/${SUPPLY_ID_NEW}`]: () => answer,
    });
    await openTenant();
    openTab(TENANT_TAB_LABELS.supply);
    const lookup = lookupPanel();
    const field = within(lookup).getByLabelText(SUPPLY_ID_STRINGS.lookupLabel);

    /** Submits the look-up once the previous one has answered (the button reads "Look up" again). */
    const lookUp = async (): Promise<void> => {
      await within(lookup).findByRole("button", { name: SUPPLY_ID_STRINGS.lookup }, UI_WAIT);
      submit(SUPPLY_ID_STRINGS.lookup, lookup);
      await within(lookup).findByRole("button", { name: SUPPLY_ID_STRINGS.lookup }, UI_WAIT);
    };

    for (const value of ["sup_short", SUPPLY_ID_NEW.toLowerCase(), SOURCE_ID]) {
      fireEvent.change(field, { target: { value } });
      await lookUp();
      await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"), UI_WAIT);
      // At the field, read with it, and not again in a notice.
      expect(within(lookup).getAllByText(SUPPLY_ID_STRINGS.idInvalid)).toHaveLength(1);
      expect(lookup.querySelector('[data-notice="failed"]')).toBeNull();
    }
    expect(fetchMock.mock.calls.filter(([request]) => request.url.includes("/supply-ids/"))).toHaveLength(0);

    fireEvent.change(field, { target: { value: SUPPLY_ID_NEW } });
    await lookUp();
    await waitFor(
      () =>
        expect(lookup.querySelector('[data-notice="failed"]')?.textContent).toBe(SUPPLY_ID_STRINGS.unknownId),
      UI_WAIT,
    );
    expect(field.getAttribute("aria-invalid")).toBeNull();

    // An OTA's own source names that OTA, with a link to its page; the history of ids is not shown.
    answer = json(
      {
        supplyId: SUPPLY_ID_NEW,
        current: true,
        issuedAt: "2027-04-02T09:15:00Z",
        retiredAt: null,
        source: rotatedSource({
          id: OWN_SOURCE_ID,
          credentialSource: "tenant",
          tenant: { id: "ten_01JB3K4M8P2R6T0W4Y8A2C6E0G", key: "nordic", name: "Nordic Fares" },
        }),
      },
      200,
    );
    await lookUp();
    const found = await doneNotice(lookup);
    expect(within(found).getByText(SUPPLY_ID_STRINGS.currentId(SUPPLY_ID_NEW))).toBeTruthy();
    expect(within(found).queryByText(SUPPLY_ID_STRINGS.retired)).toBeNull();
    expect(within(found).getByRole("link", { name: "Nordic Fares" }).getAttribute("href")).toBe(
      "/tenants/ten_01JB3K4M8P2R6T0W4Y8A2C6E0G",
    );
    expect(found.textContent).not.toContain(SUPPLY_ID_OLD);
    // A look-up revalidates nothing: the page is not rendered again for it.
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();

    // The server actions word a role holder's refusal with the tab's text, and check their fields again.
    answer = apiError("FORBIDDEN", 403, { reason: "platform_admin_required" });
    expect(
      await resolveSupplyId({ status: "idle" }, formData({ tenantId: TENANT_ID, supplyId: SUPPLY_ID_NEW })),
    ).toEqual({ status: "failed", code: "FORBIDDEN", message: SUPPLY_STRINGS.platformAdminRequired });
    answer = apiError("VALIDATION_FAILED", 400);
    expect(
      await resolveSupplyId({ status: "idle" }, formData({ tenantId: TENANT_ID, supplyId: SUPPLY_ID_NEW })),
    ).toMatchObject({ fieldError: SUPPLY_ID_STRINGS.idInvalid });
    expect(
      await resolveSupplyId({ status: "idle" }, formData({ tenantId: "acme", supplyId: SUPPLY_ID_NEW })),
    ).toMatchObject({ message: TENANT_ACTION_STRINGS.formExpired });
  });

  it("the rotation's server action checks its fields and words the API's refusals", async () => {
    let answer: Response = apiError("FORBIDDEN", 403, { reason: "platform_admin_required" });
    routes({ [`POST ${ROTATE_PATH}`]: () => answer });
    const valid = { tenantId: TENANT_ID, supplySourceId: SOURCE_ID };

    for (const fields of [
      { ...valid, supplySourceId: "ssr_short" },
      { ...valid, supplySourceId: SUPPLY_ID_OLD },
      { ...valid, tenantId: "" },
    ]) {
      expect(await rotateSupplyId({ status: "idle" }, formData(fields))).toMatchObject({
        message: TENANT_ACTION_STRINGS.formExpired,
      });
    }
    expect(calls("POST", ROTATE_PATH)).toHaveLength(0);

    expect(await rotateSupplyId({ status: "idle" }, formData(valid))).toEqual({
      status: "failed",
      code: "FORBIDDEN",
      message: SUPPLY_STRINGS.platformAdminRequired,
    });
    answer = apiError("NOT_FOUND", 404);
    expect(await rotateSupplyId({ status: "idle" }, formData(valid))).toMatchObject({
      message: SUPPLY_ID_STRINGS.sourceGone,
    });
    answer = apiError("UNAUTHENTICATED", 401);
    await expect(rotateSupplyId({ status: "idle" }, formData(valid))).rejects.toThrow(
      `NEXT_REDIRECT /sign-in?next=%2Ftenants%2F${TENANT_ID}`,
    );
    answer = json(rotatedSource(), 200);
    expect(await rotateSupplyId({ status: "idle" }, formData(valid))).toEqual({
      status: "done",
      supplyId: SUPPLY_ID_NEW,
      previousSupplyId: SUPPLY_ID_OLD,
    });
    expect(nextCache.revalidatePath).toHaveBeenCalledTimes(1);
  });

  it("[PAD-019 AC4] the disable dialog of a connection stays the emergency stop and warns what it stops", async () => {
    await openTenant();
    const card = within(openTab(TENANT_TAB_LABELS.connections)).getByRole("region", {
      name: "Amadeus, Test",
    });
    fireEvent.click(
      within(card).getByRole("button", {
        name: `${CONNECTION_STATUS_STRINGS.disable}${CONNECTION_STATUS_STRINGS.of("Amadeus, Test")}`,
      }),
    );
    const dialog = await screen.findByRole(
      "dialog",
      { name: CONNECTION_STATUS_STRINGS.disableTitle("Amadeus, Test") },
      UI_WAIT,
    );
    const warning = within(dialog).getByText(CONNECTION_STATUS_STRINGS.disableAmadeus).textContent ?? "";
    expect(warning).toMatch(/emergency stop/);
    expect(warning).toMatch(/servicing of existing bookings/);
    expect(warning).toMatch(
      /For a source that tickets later, it also stops the ticketing request and the polling of bookings whose payment is captured\./,
    );
  });
});

// ---- The ticketing defaults and monitored queues of a Velexis connection (PAD-025) --------------------------------

describe("the settings of a Velexis connection on the supply tab (PAD-025)", () => {
  const S = CONNECTION_SETTINGS_STRINGS;
  const P = CONNECTION_SETTINGS_STRINGS.problems;
  const SETTINGS_PATH = `${TENANT_PATH}/amadeus-connections/test`;
  const TITLE = S.title("Test");
  const IDLE_SETTINGS: ConnectionSettingsState = { status: "idle", version: 1, fieldErrors: {} };
  /** The platform document's limits: `maxItems` of `automatedProcess` (Amadeus's own) and of `monitoredQueues`. */
  const AUTOMATED_PROCESS_MAX = 31;
  const MONITORED_QUEUES_MAX = 20;

  /** The OTA's test connection on Velexis's account, with two offices and settings already stored. */
  function settingsConnection(
    overrides: Partial<Schemas["AmadeusConnection"]> = {},
  ): Schemas["AmadeusConnection"] {
    return amadeusConnection({
      officeIds: ["NCE1A0955", "NCE1A0956"],
      ticketingDefaults: {
        ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D" },
        automatedProcess: [
          { code: "IMMEDIATE", queue: { number: "8", category: "0" }, officeId: "NCE1A0955" },
        ],
        issue: false,
      },
      monitoredQueues: [{ officeId: "NCE1A0955", queueId: 8, category: 0 }],
      ...overrides,
    });
  }

  /** Opens the supply tab of the tenant: the settings panel of the test connection, and its form. */
  async function openSettings(): Promise<{ form: HTMLElement; rerender: () => Promise<void> }> {
    const view = await openTenant();
    const panel = within(openTab(TENANT_TAB_LABELS.supply)).getByRole("region", { name: TITLE });
    return { form: within(panel).getByRole("form", { name: TITLE }), rerender: view.rerender };
  }

  /** A row of the form (`fieldset` named by its legend). */
  function group(container: HTMLElement, name: string): HTMLElement {
    return within(container).getByRole("group", { name });
  }

  /** The control of the field labelled `label` inside `container`. */
  function control(container: HTMLElement, label: string): HTMLInputElement & HTMLSelectElement {
    return within(container).getByLabelText(label) as HTMLInputElement & HTMLSelectElement;
  }

  /** The texts of the elements that describe `element` (`aria-describedby`). */
  function descriptions(element: HTMLElement): (string | null | undefined)[] {
    return (element.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
  }

  /** A field error answer of the platform API (`400 VALIDATION_FAILED`). */
  function fieldErrorsAnswer(fieldErrors: readonly { path: string; code: string }[]): Response {
    return json(
      {
        error: {
          code: "VALIDATION_FAILED",
          message: "The API's own text, never shown",
          status: 400,
          fieldErrors: fieldErrors.map((error) => ({ ...error, message: "The API's own text, never shown" })),
        },
      },
      400,
    );
  }

  /**
   * A settings form as the page posts it, with one automated process and one queue; an array is a repeated field (one
   * value per row), and `overrides` replaces whole fields.
   */
  function settingsForm(overrides: Record<string, string | readonly string[]> = {}): FormData {
    const values: Record<string, string | readonly string[]> = {
      tenantId: TENANT_ID,
      environment: "test",
      version: "1",
      agreementOption: "DELAY_TO_CANCEL",
      agreementDelay: "2",
      issue: "false",
      automatedCode: ["IMMEDIATE"],
      automatedQueueNumber: ["8"],
      automatedQueueCategory: ["0"],
      automatedOfficeId: ["NCE1A0955"],
      automatedDelay: [""],
      automatedText: [""],
      queueOfficeId: ["NCE1A0955"],
      queueId: ["8"],
      queueCategory: ["0"],
      ...overrides,
    };
    const data = new FormData();
    for (const [name, value] of Object.entries(values)) {
      for (const entry of typeof value === "string" ? [value] : value) {
        data.append(name, entry);
      }
    }
    return data;
  }

  /** `count` automated process rows of the form, all valid. */
  function processRows(count: number): Record<string, readonly string[]> {
    const rows = (value: string) => Array.from({ length: count }, () => value);
    return {
      automatedCode: rows("IMMEDIATE"),
      automatedQueueNumber: rows("8"),
      automatedQueueCategory: rows("0"),
      automatedOfficeId: rows(""),
      automatedDelay: rows(""),
      automatedText: rows(""),
    };
  }

  /** `count` monitored queue rows of the form, all valid and different. */
  function queueRows(count: number): Record<string, readonly string[]> {
    return {
      queueOfficeId: Array.from({ length: count }, () => "NCE1A0955"),
      queueId: Array.from({ length: count }, (_, index) => String(index)),
      queueCategory: Array.from({ length: count }, () => "0"),
    };
  }

  it("[PAD-025 AC1] saves the ticketing defaults and monitored queues with If-Match, and the tab shows the stored values after the page follows", async () => {
    let stored = settingsConnection();
    routes({
      [`GET ${TENANT_PATH}`]: () => json(detail({ amadeusConnections: [stored] }), 200),
      [`PATCH ${SETTINGS_PATH}`]: async (request) => {
        const body = (await request.clone().json()) as Schemas["AdminUpdateAmadeusConnectionRequest"];
        stored = settingsConnection({
          ticketingDefaults: body.ticketingDefaults ?? {},
          monitoredQueues: body.monitoredQueues ?? [],
          version: stored.version + 1,
        });
        return json(stored, 200);
      },
    });
    const { form, rerender } = await openSettings();

    // The stored settings, in structured fields.
    expect(control(form, S.agreementLabel).value).toBe("DELAY_TO_CANCEL");
    expect(control(form, S.delayLabel).value).toBe("2");
    expect(control(form, S.issueLabel).value).toBe("false");
    const process = group(form, S.automatedRow(1));
    expect(control(process, S.automatedCodeLabel).value).toBe("IMMEDIATE");
    expect(control(process, S.queueNumberLabel).value).toBe("8");
    expect(control(process, S.queueCategoryLabel).value).toBe("0");
    expect(control(process, S.officeLabel).value).toBe("NCE1A0955");
    const queue = group(form, S.queueRow(1));
    expect(control(queue, S.officeLabel).value).toBe("NCE1A0955");
    expect(control(queue, S.queueIdLabel).value).toBe("8");
    expect(control(queue, S.categoryLabel).value).toBe("0");
    // An office field offers only the connection's offices (a process may name none).
    expect([...control(process, S.officeLabel).options].map((option) => option.value)).toEqual([
      "",
      "NCE1A0955",
      "NCE1A0956",
    ]);
    expect([...control(queue, S.officeLabel).options].map((option) => option.value)).toEqual([
      "NCE1A0955",
      "NCE1A0956",
    ]);

    // Every kind of change: the agreement and its delay, issue, a process added and one removed, a queue added.
    fireEvent.change(control(form, S.agreementLabel), { target: { value: "DELAY_TO_QUEUE" } });
    fireEvent.change(control(form, S.delayLabel), { target: { value: "007" } });
    fireEvent.change(control(form, S.issueLabel), { target: { value: "true" } });
    fireEvent.click(within(form).getByRole("button", { name: S.addAutomated }));
    const added = group(form, S.automatedRow(2));
    fireEvent.change(control(added, S.automatedCodeLabel), { target: { value: "DELAYED" } });
    fireEvent.change(control(added, S.queueNumberLabel), { target: { value: "08" } });
    fireEvent.change(control(added, S.queueCategoryLabel), { target: { value: "1" } });
    fireEvent.change(control(added, S.officeLabel), { target: { value: "NCE1A0956" } });
    fireEvent.change(control(added, S.automatedDelayLabel), { target: { value: "2" } });
    fireEvent.change(control(added, S.textLabel), { target: { value: "  Check the fare  " } });
    fireEvent.click(within(form).getByRole("button", { name: S.removeAutomated(1) }));
    fireEvent.click(within(form).getByRole("button", { name: S.addQueue }));
    const second = group(form, S.queueRow(2));
    // A new queue starts on the connection's first office.
    expect(control(second, S.officeLabel).value).toBe("NCE1A0955");
    fireEvent.change(control(second, S.officeLabel), { target: { value: "NCE1A0956" } });
    fireEvent.change(control(second, S.queueIdLabel), { target: { value: "12" } });
    fireEvent.change(control(second, S.categoryLabel), { target: { value: "3" } });
    submit(S.save, form);

    expect(await within(form).findByText(S.saved, {}, UI_WAIT)).toBeTruthy();
    // The next save sends the saved version, even before the page follows.
    expect(form.querySelector<HTMLInputElement>('input[name="version"]')?.value).toBe("2");
    const [patch] = calls("PATCH", SETTINGS_PATH);
    expect(patch?.headers.get("if-match")).toBe('"1"');
    expectSessionHeaders(patch);
    expect(await bodies("PATCH", SETTINGS_PATH)).toEqual([
      {
        ticketingDefaults: {
          ticketingAgreement: { option: "DELAY_TO_QUEUE", delay: "7D" },
          automatedProcess: [
            {
              code: "DELAYED",
              queue: { number: "8", category: "1" },
              officeId: "NCE1A0956",
              delay: "2D",
              text: "Check the fare",
            },
          ],
          issue: true,
        },
        monitoredQueues: [
          { officeId: "NCE1A0955", queueId: 8, category: 0 },
          { officeId: "NCE1A0956", queueId: 12, category: 3 },
        ],
      },
    ]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);
    expect(document.body.textContent).not.toContain("The API's own text");

    // Next.js renders the revalidated page: the tab shows the stored values, and the next save sends their version.
    await rerender();
    const again = within(screen.getByRole("tabpanel")).getByRole("form", { name: TITLE });
    expect(control(again, S.agreementLabel).value).toBe("DELAY_TO_QUEUE");
    expect(control(again, S.delayLabel).value).toBe("7");
    expect(control(again, S.issueLabel).value).toBe("true");
    expect(control(group(again, S.automatedRow(1)), S.textLabel).value).toBe("Check the fare");
    expect(control(group(again, S.automatedRow(1)), S.queueNumberLabel).value).toBe("8");
    expect(within(again).queryByRole("group", { name: S.automatedRow(2) })).toBeNull();
    expect(control(group(again, S.queueRow(2)), S.queueIdLabel).value).toBe("12");
    expect(again.querySelector<HTMLInputElement>('input[name="version"]')?.value).toBe("2");
    submit(S.save, again);
    await waitFor(() => expect(calls("PATCH", SETTINGS_PATH)).toHaveLength(2), UI_WAIT);
    expect(calls("PATCH", SETTINGS_PATH)[1]?.headers.get("if-match")).toBe('"2"');
  });

  it("[PAD-025 AC2] a stale version shows the reload message, keeps what was typed and saves nothing", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(detail({ amadeusConnections: [settingsConnection({ version: 4 })] }), 200),
      [`PATCH ${SETTINGS_PATH}`]: () => apiError("PRECONDITION_FAILED", 412),
    });
    const { form } = await openSettings();
    fireEvent.change(control(group(form, S.queueRow(1)), S.queueIdLabel), { target: { value: "15" } });
    submit(S.save, form);

    const notice = await failureNotice(form);
    expect(calls("PATCH", SETTINGS_PATH)[0]?.headers.get("if-match")).toBe('"4"');
    expect(notice.getAttribute("data-code")).toBe("PRECONDITION_FAILED");
    expect(within(notice).getByText(S.stale)).toBeTruthy();
    // A full reload of the supply tab, which loads the connection as it is now, with its version.
    expect(
      within(notice).getByRole("link", { name: TENANT_ACTION_STRINGS.reload }).getAttribute("href"),
    ).toBe(`${PAGE_PATH}?tab=supply`);
    expect(control(group(form, S.queueRow(1)), S.queueIdLabel).value).toBe("15");
    expect(form.querySelector<HTMLInputElement>('input[name="version"]')?.value).toBe("4");
    expect(within(form).queryByText(S.saved)).toBeNull();
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("The API's own text");
  });

  it("[PAD-025 AC2] an office outside the connection's offices shows the refusal at its field, and nothing is saved", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () => json(detail({ amadeusConnections: [settingsConnection()] }), 200),
      // The service's office rule (`officeProblems`, PBE-105): an office the connection no longer has.
      [`PATCH ${SETTINGS_PATH}`]: () =>
        fieldErrorsAnswer([
          { path: "/monitoredQueues/0/officeId", code: "unknown" },
          { path: "/ticketingDefaults/automatedProcess/0/officeId", code: "unknown" },
        ]),
    });
    const { form } = await openSettings();
    submit(S.save, form);

    const queueOffice = control(group(form, S.queueRow(1)), S.officeLabel);
    await waitFor(() => expect(queueOffice.getAttribute("aria-invalid")).toBe("true"), UI_WAIT);
    expect(descriptions(queueOffice)).toContain(P.office);
    const processOffice = control(group(form, S.automatedRow(1)), S.officeLabel);
    expect(processOffice.getAttribute("aria-invalid")).toBe("true");
    expect(descriptions(processOffice)).toContain(P.office);
    // The fields without a problem are not marked, and the first field with one, in form order, takes the focus.
    expect(control(group(form, S.queueRow(1)), S.queueIdLabel).getAttribute("aria-invalid")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(processOffice), UI_WAIT);
    // A problem at a field needs no notice of its own.
    expect(form.querySelector('[data-notice="failed"]')).toBeNull();
    expect(within(form).queryByText(S.saved)).toBeNull();
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();
  });

  it("[PAD-025] rows to add and remove, at most 31 processes and 20 queues, and a delay only for an agreement that waits", async () => {
    routes({
      [`GET ${TENANT_PATH}`]: () =>
        json(
          detail({
            amadeusConnections: [settingsConnection({ ticketingDefaults: {}, monitoredQueues: [] })],
          }),
          200,
        ),
    });
    const { form } = await openSettings();
    expect(within(form).getByText(S.automatedNone)).toBeTruthy();
    expect(within(form).getByText(S.queuesNone)).toBeTruthy();
    expect(control(form, S.agreementLabel).value).toBe("");
    expect(control(form, S.issueLabel).value).toBe("");

    const delay = control(form, S.delayLabel);
    expect(delay.disabled).toBe(true);
    fireEvent.change(control(form, S.agreementLabel), { target: { value: "CONFIRM" } });
    expect(delay.disabled).toBe(true);
    fireEvent.change(control(form, S.agreementLabel), { target: { value: "DELAY_TO_CANCEL" } });
    expect(delay.disabled).toBe(false);

    const addProcess = within(form).getByRole("button", { name: S.addAutomated }) as HTMLButtonElement;
    for (let row = 0; row <= AUTOMATED_PROCESS_MAX; row += 1) {
      fireEvent.click(addProcess);
    }
    expect(form.querySelectorAll("[data-automated-row]")).toHaveLength(AUTOMATED_PROCESS_MAX);
    expect(addProcess.disabled).toBe(true);
    expect(within(form).getByText(S.automatedFull)).toBeTruthy();
    expect(control(group(form, S.automatedRow(1)), S.automatedCodeLabel).value).toBe("IMMEDIATE");
    expect(control(group(form, S.automatedRow(1)), S.officeLabel).value).toBe("");
    fireEvent.click(within(form).getByRole("button", { name: S.removeAutomated(AUTOMATED_PROCESS_MAX) }));
    expect(form.querySelectorAll("[data-automated-row]")).toHaveLength(AUTOMATED_PROCESS_MAX - 1);
    expect(addProcess.disabled).toBe(false);
    // The removed row's button went with it: the focus moves to the list's "Add" button.
    await waitFor(() => expect(document.activeElement).toBe(addProcess), UI_WAIT);

    const addQueue = within(form).getByRole("button", { name: S.addQueue }) as HTMLButtonElement;
    for (let row = 0; row <= MONITORED_QUEUES_MAX; row += 1) {
      fireEvent.click(addQueue);
    }
    expect(form.querySelectorAll("[data-queue-row]")).toHaveLength(MONITORED_QUEUES_MAX);
    expect(addQueue.disabled).toBe(true);
    expect(within(form).getByText(S.queuesFull)).toBeTruthy();
    expect(control(group(form, S.queueRow(MONITORED_QUEUES_MAX)), S.categoryLabel).value).toBe("0");
    // Each row's "Remove" button names its own row: "Remove queue 1" removes the first row, and the second moves up.
    fireEvent.change(control(group(form, S.queueRow(1)), S.queueIdLabel), { target: { value: "5" } });
    fireEvent.change(control(group(form, S.queueRow(2)), S.queueIdLabel), { target: { value: "6" } });
    fireEvent.click(within(form).getByRole("button", { name: S.removeQueue(1) }));
    expect(form.querySelectorAll("[data-queue-row]")).toHaveLength(MONITORED_QUEUES_MAX - 1);
    expect(control(group(form, S.queueRow(1)), S.queueIdLabel).value).toBe("6");
    await waitFor(() => expect(document.activeElement).toBe(addQueue), UI_WAIT);
    expect(calls("PATCH", SETTINGS_PATH)).toHaveLength(0);
  });

  it("the server action checks the form before any call: broken or made-up fields send nothing, and nothing else is ever sent", async () => {
    routes({ [`PATCH ${SETTINGS_PATH}`]: () => json(settingsConnection({ version: 2 }), 200) });

    // Fields the admin cannot change (a hidden id, the version, whole rows): the form is out of date.
    for (const broken of [
      { tenantId: "acme" },
      { environment: "production" },
      { version: "0" },
      { version: "1.5" },
      { version: "" },
      { queueId: ["8", "9"] },
      { automatedText: [] },
    ]) {
      expect(await saveConnectionSettings(IDLE_SETTINGS, settingsForm(broken))).toEqual({
        status: "failed",
        code: "VALIDATION_FAILED",
        version: 1,
        fieldErrors: {},
        message: TENANT_ACTION_STRINGS.formExpired,
      });
    }

    // Values that break a rule of the platform document: the problem at its field.
    for (const [overrides, key, message] of [
      [{ agreementOption: "LATER" }, "agreementOption", P.agreementOption],
      [{ agreementDelay: "1000" }, "agreementDelay", P.delay],
      [{ agreementDelay: "2D" }, "agreementDelay", P.delay],
      [{ issue: "maybe" }, "issue", P.issue],
      [{ automatedCode: ["SOMETIMES"] }, "automatedProcess.0.code", P.automatedCode],
      [{ automatedQueueNumber: ["1000"] }, "automatedProcess.0.queueNumber", P.queueNumber],
      [{ automatedQueueCategory: ["x"] }, "automatedProcess.0.queueCategory", P.queueCategory],
      [{ automatedOfficeId: ["nce1a0955"] }, "automatedProcess.0.officeId", P.office],
      [{ automatedDelay: ["1D"] }, "automatedProcess.0.delay", P.delay],
      [{ automatedText: ["😀".repeat(201)] }, "automatedProcess.0.text", P.text],
      [{ queueOfficeId: [""] }, "monitoredQueues.0.officeId", P.office],
      [{ queueId: ["100"] }, "monitoredQueues.0.queueId", P.monitoredQueueId],
      [{ queueCategory: ["255"] }, "monitoredQueues.0.category", P.monitoredCategory],
      [
        { queueOfficeId: ["NCE1A0955", "NCE1A0955"], queueId: ["8", "08"], queueCategory: ["0", "0"] },
        "monitoredQueues.1.queueId",
        P.duplicate,
      ],
      [queueRows(MONITORED_QUEUES_MAX + 1), "monitoredQueues", P.tooManyQueues],
      [processRows(AUTOMATED_PROCESS_MAX + 1), "automatedProcess", P.tooManyAutomated],
    ] as const) {
      expect(await saveConnectionSettings(IDLE_SETTINGS, settingsForm(overrides))).toEqual({
        status: "failed",
        code: "VALIDATION_FAILED",
        version: 1,
        fieldErrors: { [key]: message },
      });
    }
    expect(calls("PATCH", SETTINGS_PATH)).toHaveLength(0);

    // A valid form with fields the action does not know (the office defaults, a status, an account): only the two
    // settings are sent, as the API takes them, and the answer is the new version only.
    expect(
      await saveConnectionSettings(
        IDLE_SETTINGS,
        settingsForm({
          defaultOfficeId: "NCE1A0956",
          ownerOfficeId: "NCE1A0956",
          queuingOfficeId: "NCE1A0956",
          status: "disabled",
          credentialSource: "tenant",
          clientSecret: "PAD025-SENTINEL-SECRET",
          agreementOption: "CONFIRM",
          // Not sent: only an agreement that waits takes a delay.
          agreementDelay: "abc",
          automatedQueueNumber: ["007"],
          automatedQueueCategory: [""],
          automatedOfficeId: [""],
          automatedDelay: ["03"],
          automatedText: ["  Note  "],
          queueId: ["09"],
          queueCategory: ["254"],
        }),
      ),
    ).toEqual({ status: "saved", version: 2, fieldErrors: {} });
    const [patch] = calls("PATCH", SETTINGS_PATH);
    expect(patch?.headers.get("if-match")).toBe('"1"');
    expectSessionHeaders(patch);
    expect(await bodies("PATCH", SETTINGS_PATH)).toEqual([
      {
        ticketingDefaults: {
          ticketingAgreement: { option: "CONFIRM" },
          automatedProcess: [{ code: "IMMEDIATE", queue: { number: "7" }, delay: "3D", text: "Note" }],
          issue: false,
        },
        monitoredQueues: [{ officeId: "NCE1A0955", queueId: 9, category: 254 }],
      },
    ]);
    expect(nextCache.revalidatePath).toHaveBeenCalledWith(PAGE_PATH);

    // Nothing set clears both settings; the limits themselves pass.
    await saveConnectionSettings(
      IDLE_SETTINGS,
      settingsForm({
        agreementOption: "",
        agreementDelay: "",
        issue: "",
        ...processRows(0),
        ...queueRows(0),
      }),
    );
    await saveConnectionSettings(
      IDLE_SETTINGS,
      settingsForm({ ...processRows(AUTOMATED_PROCESS_MAX), ...queueRows(MONITORED_QUEUES_MAX) }),
    );
    const [, cleared, full] = (await bodies(
      "PATCH",
      SETTINGS_PATH,
    )) as Schemas["AdminUpdateAmadeusConnectionRequest"][];
    expect(cleared).toEqual({ ticketingDefaults: {}, monitoredQueues: [] });
    expect(full?.ticketingDefaults?.automatedProcess).toHaveLength(AUTOMATED_PROCESS_MAX);
    expect(full?.monitoredQueues).toHaveLength(MONITORED_QUEUES_MAX);
  });

  it("words the API's refusals in the admin's words, puts its field errors at their fields, and asks for sign-in or a step-up", async () => {
    let answer: Response = apiError("CONFLICT", 409, { reason: "own_connection" });
    routes({ [`PATCH ${SETTINGS_PATH}`]: () => answer });
    const save = () => saveConnectionSettings(IDLE_SETTINGS, settingsForm());
    const refusal = (code: string, message: string): ConnectionSettingsState =>
      ({ status: "failed", code, version: 1, fieldErrors: {}, message }) as ConnectionSettingsState;

    expect(await save()).toEqual(refusal("CONFLICT", S.ownConnection));
    answer = apiError("TENANT_NOT_ACTIVE", 409, { status: "suspended" });
    expect(await save()).toEqual(refusal("TENANT_NOT_ACTIVE", S.notActive));
    answer = apiError("NOT_FOUND", 404);
    expect(await save()).toEqual(refusal("NOT_FOUND", S.connectionGone));
    answer = apiError("FORBIDDEN", 403, { reason: "platform_admin_required" });
    expect(await save()).toEqual(refusal("FORBIDDEN", S.platformAdminRequired));
    answer = new Response(
      JSON.stringify({
        error: { code: "RATE_LIMITED", message: "The API's own text, never shown", status: 429 },
      }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "90" } },
    );
    expect(await save()).toEqual(refusal("RATE_LIMITED", TENANT_ACTION_STRINGS.rateLimitedFor(90)));

    // The API's field errors, each at the form's field or list.
    answer = fieldErrorsAnswer([
      { path: "/ticketingDefaults/ticketingAgreement/delay", code: "pattern" },
      { path: "/ticketingDefaults/automatedProcess/0/queue/number", code: "pattern" },
      { path: "/monitoredQueues/0/category", code: "maximum" },
      { path: "/ticketingDefaults/automatedProcess", code: "maxItems" },
      { path: "/monitoredQueues", code: "uniqueItems" },
    ]);
    expect(await save()).toEqual({
      status: "failed",
      code: "VALIDATION_FAILED",
      version: 1,
      fieldErrors: {
        agreementDelay: P.delay,
        "automatedProcess.0.queueNumber": P.queueNumber,
        "monitoredQueues.0.category": P.monitoredCategory,
        automatedProcess: P.tooManyAutomated,
        monitoredQueues: P.duplicate,
      },
    });
    answer = fieldErrorsAnswer([{ path: "/monitoredQueues", code: "maxItems" }]);
    expect((await save()).fieldErrors).toEqual({ monitoredQueues: P.tooManyQueues });
    // A field error the form has no field for (the header, a row it did not send): the form is out of date.
    answer = fieldErrorsAnswer([
      { path: "/If-Match", code: "pattern" },
      { path: "/monitoredQueues/3/officeId", code: "unknown" },
    ]);
    expect(await save()).toEqual(refusal("VALIDATION_FAILED", TENANT_ACTION_STRINGS.formExpired));
    expect(nextCache.revalidatePath).not.toHaveBeenCalled();
    expect(calls("PATCH", SETTINGS_PATH)).toHaveLength(8);

    // A step-up keeps the previous state and asks for the code; an ended session signs in and comes back.
    answer = apiError("REAUTH_REQUIRED", 401);
    const saved: ConnectionSettingsState = { status: "saved", version: 2, fieldErrors: {} };
    expect(await saveConnectionSettings(saved, settingsForm({ version: "2" }))).toEqual({
      ...saved,
      stepUp: true,
    });
    answer = apiError("UNAUTHENTICATED", 401);
    await expect(save()).rejects.toThrow(
      `NEXT_REDIRECT /sign-in?${new URLSearchParams({ next: PAGE_PATH }).toString()}`,
    );
  });
});
