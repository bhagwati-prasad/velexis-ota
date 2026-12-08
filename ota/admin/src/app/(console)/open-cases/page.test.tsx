// The open-cases list as Next.js renders it on the server (OAD-027): the real page, `getConsoleRequest` and the SDK
// against the fake OTA API (the SDK's `fetch`), rendered to HTML and queried in a detached happy-dom document (a
// server-mode SDK client refuses to run in a browser-like test environment, rightly), as the bookings list's test
// does. It covers the rows and their order, an overdue case, the empty list, an API error and a user without
// `bookings:read`, and that the page shows only what the API answered (no supplier details).
import type { ConsoleStaffProfile } from "@velexis/ota-sdk";
import { within } from "@testing-library/dom";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CookieJar,
  TENANT_ID,
  TEST_CONFIG,
  TEST_PORTAL_URL,
  apiError,
  fakeOtaApi,
  rateLimited,
  redirectOf,
  staffAccessToken,
  staffProfile,
  type FakeOtaApi,
} from "@/test/fake-ota-api";

// ---- Mocks: the request scope and navigation of Next.js and the configuration ------------------------------------

const nextHeaders = vi.hoisted(() => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("@/config", () => ({ getConfig: () => TEST_CONFIG }));
vi.mock("next/headers", () => nextHeaders);
vi.mock("next/navigation", async () => {
  const { fakeRedirect } = await import("@/test/fake-ota-api");
  return {
    usePathname: () => "/open-cases",
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
    redirect: fakeRedirect,
  };
});

import { formatInstant } from "@/app/(console)/bookings/views";
import {
  ENVIRONMENT_COOKIE,
  STAFF_ACCESS_TOKEN_COOKIE,
  STAFF_REFRESH_TOKEN_COOKIE,
  TENANT_COOKIE,
} from "@/lib/session";

import OpenCasesPage from "./page";

const LIST = "GET /v1/console/open-cases";
/** The OTA's time zone in the fake profile. */
const TIME_ZONE = "Europe/Oslo";
const NOW = Date.parse("2026-12-07T12:00:00Z");

/** One case of `console.bookings.listOpenCases` (dummy data). */
type FakeCase = {
  bookingId: string;
  reference: string;
  kind: string;
  state: string;
  openedAt: string;
  deadlineAt: string;
};

let api: FakeOtaApi;
let sequence = 0;

/** The cookies of a signed-in staff member, in `environment`. */
function signedIn(environment: "test" | "live" = "test"): void {
  sequence += 1;
  nextHeaders.cookies.mockResolvedValue(
    new CookieJar({
      [STAFF_ACCESS_TOKEN_COOKIE]: staffAccessToken(`open-cases-${sequence}`, Date.now(), 900),
      [STAFF_REFRESH_TOKEN_COOKIE]: `staff-refresh-token-open-cases-${sequence}`,
      [ENVIRONMENT_COOKIE]: environment,
      [TENANT_COOKIE]: TENANT_ID,
    }),
  );
}

function openCase(overrides: Partial<FakeCase> = {}): FakeCase {
  return {
    bookingId: "bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6W",
    reference: "VX3L8R",
    kind: "paid_unticketed",
    state: "open",
    openedAt: "2026-12-07T08:00:00Z",
    deadlineAt: "2026-12-08T08:00:00Z",
    ...overrides,
  };
}

/** `console.bookings.listOpenCases` answers `data` (and, for the leak check, any extra member of the answer). */
function listAnswers(data: readonly Record<string, unknown>[]): void {
  api.on(LIST, () => Response.json({ data }, { headers: { "X-Request-Id": "req_open_cases" } }));
}

/** The page rendered to HTML on the "server" and parsed into a document. */
async function renderPage(): Promise<HTMLElement> {
  const element = await OpenCasesPage();
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document.body as unknown as HTMLElement;
}

/** The text of every cell of the table's body rows. */
function bodyRows(page: HTMLElement): string[][] {
  const table = within(page).getByRole("table", { name: "Open cases" });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent ?? ""),
    );
}

// Once per file: the first server render of the page and the SDK's first calls are the slowest in a fresh worker; on
// a busy CI runner they would otherwise land in the first test's own five seconds.
beforeAll(async () => {
  api = fakeOtaApi();
  vi.stubGlobal("fetch", api.fetch);
  nextHeaders.headers.mockResolvedValue(new Headers());
  signedIn();
  listAnswers([openCase()]);
  await renderPage();
  vi.unstubAllGlobals();
}, 30_000); // A hook budget for the cold start above, never a test's own timeout.

beforeEach(() => {
  api = fakeOtaApi();
  vi.stubGlobal("fetch", api.fetch);
  nextHeaders.headers.mockResolvedValue(new Headers({ "User-Agent": "Mozilla/5.0 Test" }));
  signedIn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/open-cases", () => {
  it("[OAD-027 AC1] lists every open case of the environment with kind, state, opening time and deadline, the most urgent first, each linking its booking", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    // The API answers the nearest deadline first; the page sorts again whatever order it gets.
    listAnswers([
      openCase({
        bookingId: "bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6Y",
        reference: "VX7K4M",
        kind: "order_unknown",
        openedAt: "2026-12-07T10:30:00Z",
        deadlineAt: "2026-12-08T10:30:00Z",
      }),
      openCase(),
      openCase({
        bookingId: "bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6X",
        reference: "VX9P2Q",
        openedAt: "2026-12-07T09:00:00Z",
        deadlineAt: "2026-12-08T09:00:00Z",
      }),
    ]);

    const page = await renderPage();

    const sent = api.sent(LIST);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url.search).toBe("");
    expect(sent[0]?.headers.get("X-Velexis-Environment")).toBe("test");
    expect(sent[0]?.headers.get("Authorization")).toMatch(/^Bearer /);

    expect(within(page).getByRole("heading", { level: 1 }).textContent).toBe("Open cases");
    expect(page.textContent).toContain(
      "Bookings of this OTA in the test environment that wait for an outcome",
    );
    const table = within(page).getByRole("table", { name: "Open cases" });
    expect(
      within(within(table).getAllByRole("row")[0] as HTMLElement)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Booking", "Case", "State", "Opened", "Deadline"]);

    expect(bodyRows(page)).toEqual([
      [
        "VX3L8R",
        "Paid, no ticket yet",
        "Open",
        formatInstant("2026-12-07T08:00:00Z", TIME_ZONE),
        formatInstant("2026-12-08T08:00:00Z", TIME_ZONE),
      ],
      [
        "VX9P2Q",
        "Paid, no ticket yet",
        "Open",
        formatInstant("2026-12-07T09:00:00Z", TIME_ZONE),
        formatInstant("2026-12-08T09:00:00Z", TIME_ZONE),
      ],
      [
        "VX7K4M",
        "Booking outcome not known yet",
        "Open",
        formatInstant("2026-12-07T10:30:00Z", TIME_ZONE),
        formatInstant("2026-12-08T10:30:00Z", TIME_ZONE),
      ],
    ]);
    // Times in the OTA's time zone, with the API's instant for assistive technology.
    expect(formatInstant("2026-12-08T08:00:00Z", TIME_ZONE)).toContain("09:00");
    expect(
      [...table.querySelectorAll("time")].map((time) => time.getAttribute("datetime")).slice(0, 2),
    ).toEqual(["2026-12-07T08:00:00Z", "2026-12-08T08:00:00Z"]);
    // Each reference links its booking's page.
    expect(
      within(table)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["VX3L8R", "/bookings/bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6W"],
      ["VX9P2Q", "/bookings/bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6X"],
      ["VX7K4M", "/bookings/bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6Y"],
    ]);
    // Nothing is overdue yet.
    expect(within(page).queryByText("Overdue")).toBeNull();
  });

  it("[OAD-027 AC2] shows only what the API answers: no supplier name, order number or code, and sends staff to Velexis support", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    // Members a newer or a misbehaving API might add are never shown (the SDK passes them through).
    listAnswers([
      {
        ...openCase(),
        supplier: "PKFare",
        supplierOrderNumber: "PKF-ORDER-778812",
        supplierCode: "SUPPLIER-CODE-42",
      },
    ]);

    const page = await renderPage();

    expect(bodyRows(page)).toHaveLength(1);
    for (const hidden of ["PKFare", "PKF-ORDER-778812", "SUPPLIER-CODE-42", "Amadeus"]) {
      expect(page.innerHTML).not.toContain(hidden);
    }
    // The links are the booking's page and nothing else: no supplier tool.
    expect(
      within(page)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/bookings/bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6W"]);
    expect(page.textContent).toContain(
      "Velexis support works these cases. To ask about one, write to Velexis support with the booking reference.",
    );
  });

  it("[OAD-027 AC1] marks an overdue deadline with text, not with colour alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    listAnswers([
      openCase({
        bookingId: "bkg_01JA4D9X2Z5C8F1H4K7N0Q3T6V",
        reference: "VX2D6H",
        openedAt: "2026-12-06T09:00:00Z",
        deadlineAt: "2026-12-07T09:00:00Z",
      }),
      openCase(),
    ]);

    const page = await renderPage();

    const [overdue, onTime] = bodyRows(page);
    expect(overdue?.[0]).toBe("VX2D6H");
    expect(overdue?.[4]).toBe(`${formatInstant("2026-12-07T09:00:00Z", TIME_ZONE)}Overdue`);
    expect(onTime?.[0]).toBe("VX3L8R");
    expect(onTime?.[4]).toBe(formatInstant("2026-12-08T08:00:00Z", TIME_ZONE));
    expect(within(page).getAllByText("Overdue")).toHaveLength(1);

    // A deadline that is now is overdue too.
    vi.setSystemTime(Date.parse("2026-12-08T08:00:00Z"));
    listAnswers([openCase()]);
    expect(bodyRows(await renderPage())[0]?.[4]).toBe(
      `${formatInstant("2026-12-08T08:00:00Z", TIME_ZONE)}Overdue`,
    );
  });

  it("[OAD-027 AC1] breaks a tie of deadlines by the earlier opening, then the booking id, and sorts a deadline that does not parse last, never overdue", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const deadlineAt = "2026-12-08T08:00:00Z";
    listAnswers([
      openCase({ bookingId: "bkg_04", reference: "VXBAD4", deadlineAt: "not-a-time" }),
      openCase({ bookingId: "bkg_03", reference: "VXTIE3", openedAt: "2026-12-07T09:00:00Z", deadlineAt }),
      openCase({ bookingId: "bkg_02", reference: "VXTIE2", openedAt: "2026-12-07T08:00:00Z", deadlineAt }),
      openCase({ bookingId: "bkg_01", reference: "VXTIE1", openedAt: "2026-12-07T09:00:00Z", deadlineAt }),
    ]);

    const page = await renderPage();

    const rows = bodyRows(page);
    expect(rows.map((row) => row[0])).toEqual(["VXTIE2", "VXTIE1", "VXTIE3", "VXBAD4"]);
    // The API's own value, as answered, and no "Overdue" beside it.
    expect(rows[3]?.[4]).toBe("not-a-time");
    expect(within(page).queryByText("Overdue")).toBeNull();
  });

  it("shows the API's own value for a kind or a state the admin does not know yet", async () => {
    listAnswers([openCase({ kind: "newer_kind", state: "newer_state" })]);

    const page = await renderPage();

    expect(bodyRows(page)[0]?.slice(1, 3)).toEqual(["newer_kind", "newer_state"]);
  });

  it("[OAD-027 AC1] says so when the environment has no open case", async () => {
    listAnswers([]);

    const page = await renderPage();

    expect(api.sent(LIST)).toHaveLength(1);
    expect(bodyRows(page)).toEqual([["No open cases in this environment."]]);
    expect(within(page).queryByRole("link")).toBeNull();
    expect(within(page).queryByRole("alert")).toBeNull();
  });

  it("reads the cases in the environment of the switch", async () => {
    signedIn("live");
    const live: ConsoleStaffProfile = { ...staffProfile({ role: "owner" }) };
    api.on("GET /v1/console/auth/me", () => Response.json(live));
    listAnswers([]);

    const page = await renderPage();

    expect(api.sent(LIST)[0]?.headers.get("X-Velexis-Environment")).toBe("live");
    expect(page.textContent).toContain("in the live environment");
  });

  it("renders the API's refusals on the server, in the console's words with the request id", async () => {
    api.on(LIST, () => apiError("INTERNAL_ERROR", 500));
    let page = await renderPage();
    const alert = within(page).getByRole("alert");
    expect(alert.textContent).toContain("The open cases could not be loaded");
    expect(alert.textContent).toContain("req_fake_1");
    expect(within(alert).getByRole("link", { name: "Try again" }).getAttribute("href")).toBe("/open-cases");
    expect(page.textContent).not.toContain("The API refused the request");
    // The heading stays above the error.
    expect(within(page).getByRole("heading", { level: 1 }).textContent).toBe("Open cases");
    expect(within(page).queryByRole("table")).toBeNull();

    api.on(LIST, () => apiError("FORBIDDEN", 403, { details: { requiredPermission: "bookings:read" } }));
    page = await renderPage();
    expect(within(page).getByRole("alert").textContent).toContain(
      "You do not have permission to do this (bookings:read).",
    );

    api.on(LIST, () => rateLimited());
    page = await renderPage();
    expect(within(page).getByRole("alert").textContent).toContain("Too many requests, retry in 60 s.");
  });

  it("redirects an expired session to /auth/refresh back to this page, and an ended one to the portal", async () => {
    api.on(LIST, () => apiError("TOKEN_EXPIRED", 401));
    const next = new URLSearchParams({ next: "/open-cases" }).toString();
    expect(await redirectOf(() => renderPage())).toBe(`/auth/refresh?${next}`);

    api.on(LIST, () => apiError("STAFF_MEMBERSHIP_INACTIVE", 403));
    expect(await redirectOf(() => renderPage())).toBe(`${TEST_PORTAL_URL}/console?tenant=${TENANT_ID}`);
  });

  it("[OAD-027 AC3] renders a role without bookings:read and a failed staff profile as states, without listing", async () => {
    const profile: ConsoleStaffProfile = {
      ...staffProfile({ role: "viewer" }),
      permissions: ["customers:read"],
    };
    api.on("GET /v1/console/auth/me", () => Response.json(profile));
    listAnswers([openCase()]);
    let page = await renderPage();
    const alert = within(page).getByRole("alert");
    expect(alert.textContent).toContain("You cannot open the open cases");
    expect(alert.textContent).toContain("You do not have permission to do this (bookings:read).");
    expect(within(page).queryByRole("table")).toBeNull();
    expect(page.innerHTML).not.toContain("VX3L8R");
    expect(api.sent(LIST)).toHaveLength(0);

    api.on("GET /v1/console/auth/me", () =>
      apiError("SERVICE_UNAVAILABLE", 503, {}, { "Retry-After": "60" }),
    );
    page = await renderPage();
    expect(within(page).getByRole("alert").textContent).toContain(
      "The OTA API is unavailable right now. Try again in a moment.",
    );
    expect(api.sent(LIST)).toHaveLength(0);
  });
});
