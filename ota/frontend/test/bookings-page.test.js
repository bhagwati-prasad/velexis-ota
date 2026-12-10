// My bookings (ota/frontend/docs/pages-account.md §1–§2, flow ota/docs/flows/my-bookings-and-guest-lookup.md §3 step
// 4): bookings.html with its partials expanded by the build's include plugin, run by src/pages/bookings.js against a
// fake SDK. It covers the tabs (`bookings.list` with the tab's timeframe, 20 per page and the tab's order), the cards,
// "Load more" with `page.next()`, the empty states, visitors sent to sign-in (or to the lookup without customer
// accounts), `401` and a failed list with Retry. OBE-186: a card's state from the API's own fields (`bookings.get` for
// the live cards whose summary cannot tell it, at most 4 in flight): a ticketless card, a finalising card, a failed
// call that keeps the summary's words, the cards that are not asked for and the bound.
import { AuthenticationError, ServerError } from "@velexis/ota-sdk";
import { Browser } from "happy-dom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { includePartials } from "../scripts/vite-plugins.js";
import { formatLocalDate, formatMoney } from "../src/lib/format.js";
import { FINALISING_MESSAGE as BOOKING_PAGE_FINALISING_MESSAGE } from "../src/pages/booking.js";
import {
  DETAIL_CONCURRENCY,
  FINALISING_MESSAGE,
  PAGE_SIZE,
  bookingRow,
  detailCode,
  detailRow,
  needsDetail,
  problemNotice,
  start,
  tabOf,
} from "../src/pages/bookings.js";
import { STOREFRONT_ROOT } from "./helpers/storefront.js";

/** The mocked boot() of the page module never resolves here (the static import above). */
vi.mock("../src/boot.js", async (importOriginal) => {
  const actual = /** @type {Record<string, unknown>} */ (await importOriginal());
  return { ...actual, boot: () => new Promise(() => {}) };
});

const PAGE = "bookings.html";

/** @param {string} amount */
const eur = (amount) => ({ amount, currency: "EUR" });
/** A card's date as the page formats it (the runtime's own Intl data). */
const cardDate = (/** @type {string} */ at) =>
  formatLocalDate(at, "en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

const CONFIG = Object.freeze({
  name: "Demo Travel",
  defaultLocale: "en-GB",
  timeZone: "Europe/London",
  support: { email: "help@demo-travel.example", phone: null, hours: null, helpCenterUrl: null },
  features: { ancillaries: true, guestCheckout: true, customerAccounts: true },
});
/** A signed-in customer. */
const SESSION = Object.freeze({ customer: { id: "cus_01JBOOKINGSCUSTOMER", firstName: "Ada" } });

/**
 * A booking card of the API.
 * @param {number} n
 * @param {Record<string, unknown>} [overrides]
 */
function summary(n, overrides = {}) {
  return {
    id: `bkg_01JBOOKINGSLIST${String(n).padStart(5, "0")}`,
    reference: `VX${String(n).padStart(4, "0")}`,
    status: "ticketed",
    timeframe: "upcoming",
    recordLocator: "ABC123",
    tripType: "round_trip",
    originCode: "CDG",
    destinationCode: "JFK",
    destinationCityName: "New York",
    departureAt: "2026-12-01T10:00:00",
    returnAt: "2026-12-08T18:30:00",
    legs: [],
    travelersCount: 2,
    leadTravelerName: "ADA LOVELACE",
    total: eur("1414.06"),
    ticketingStatus: "issued",
    hasScheduleChange: false,
    createdAt: "2026-10-10T09:20:41Z",
    cancelledAt: null,
    ...overrides,
  };
}

/**
 * A `Page` of the SDK: `data`, `page.nextCursor` and `next()` (the following pages in turn).
 * @param {unknown[][]} pages
 */
function pageOf(pages, index = 0) {
  const data = pages[index] ?? [];
  const last = index >= pages.length - 1;
  return {
    data,
    page: { nextCursor: last ? null : `cur_${index + 1}`, limit: PAGE_SIZE },
    next: vi.fn(async () => (last ? null : pageOf(pages, index + 1))),
  };
}

/** @param {Function} ErrorClass @param {string} code @param {number} status */
const apiError = (ErrorClass, code, status) =>
  new ErrorClass({ code, message: `${code} from the fake API`, status, requestId: "req_bookings" });

/**
 * A full booking of `bookings.get` for a card (OBE-186): only the members the cards read.
 * @param {{ bookingId: string }} params
 * @param {Record<string, unknown>} [overrides]
 */
const fullBooking = ({ bookingId }, overrides = {}) => ({
  id: bookingId,
  status: "ticketed",
  cancellation: null,
  ticketing: { status: "issued", message: "Your tickets are issued." },
  ...overrides,
});

/**
 * A fake API whose `bookings.list` answers its list in turn (the last one again; an Error is thrown), and whose
 * `bookings.get` answers `get` (by default a booking whose state the summary already tells).
 * @param {unknown[]} answers
 * @param {{ get?: (params: { bookingId: string }, options?: { signal?: AbortSignal }) => Promise<unknown> }} [options]
 */
function fakeApi(answers, { get = async (params) => fullBooking(params) } = {}) {
  let calls = 0;
  const list = vi.fn(async () => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  return { client: { bookings: { list, get: vi.fn(get) } } };
}

/** @type {Browser | undefined} */
let browser;
/** @type {Document | undefined} */
let pageDocument;
const original = { address: "", title: "" };
const views = /** @type {Array<{ destroy: () => void }>} */ ([]);

beforeAll(async () => {
  // Expands the page with the build's include plugin and parses it once in a happy-dom browser; each test imports a
  // fresh copy of its body into the test document.
  const plugin = includePartials({ root: STOREFRONT_ROOT });
  const transform = /** @type {{ handler: (html: string, ctx: { path: string }) => string }} */ (
    plugin.transformIndexHtml
  );
  const html = await transform.handler(readFileSync(join(STOREFRONT_ROOT, PAGE), "utf8"), {
    path: `/${PAGE}`,
  });
  browser = new Browser({
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  const page = browser.newPage();
  page.url = `${location.origin}/${PAGE}`;
  page.content = html;
  pageDocument = /** @type {Document} */ (/** @type {unknown} */ (page.mainFrame.document));
}, 15_000); // a file read, the include plugin and one happy-dom browser page; generous for a cold CI machine

afterAll(async () => {
  await browser?.close();
});

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
  vi.useRealTimers();
  document.body.replaceChildren();
  if (original.title !== "") {
    document.title = original.title;
  }
  if (original.address !== "") {
    history.replaceState(null, "", original.address);
  }
});

/** @param {string} path */
function showPage(path) {
  original.address ||= `${location.pathname}${location.search}`;
  original.title ||= document.title;
  const source = /** @type {Document} */ (pageDocument);
  document.body.replaceChildren(
    ...Array.from(source.body.childNodes, (node) => document.importNode(node, true)),
  );
  document.title = source.title;
  history.replaceState(null, "", path);
}

const text = (/** @type {Element | null | undefined} */ element) =>
  element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
const $ = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (document.querySelector(selector));
const cards = () => Array.from(document.querySelectorAll("[data-booking-row]"));
const stateTitle = () => text($('[data-bookings-state] [data-field="title"]'));

/**
 * Opens My bookings at `/bookings.html?<query>` with a fake SDK and lets the first load settle.
 * @param {{ query?: string, fake?: ReturnType<typeof fakeApi>, config?: object, session?: object | null }} [options]
 */
async function openBookings({
  query = "tab=upcoming",
  fake = fakeApi([pageOf([[summary(1)]])]),
  config = CONFIG,
  session = SESSION,
} = {}) {
  showPage(`/bookings.html?${query}`);
  const replace = vi.fn();
  const view = start(
    {
      config: /** @type {never} */ (config),
      client: /** @type {never} */ (fake.client),
      session: /** @type {never} */ (session),
    },
    { replace },
  );
  if (!view) {
    throw new Error("My bookings did not start");
  }
  views.push(view);
  await view.done;
  return { view, replace, ...fake };
}

describe("my bookings: tabs and cards", () => {
  it("[OFE-015] lists the upcoming trips 20 at a time by departure, with the tab marked current", async () => {
    const { client } = await openBookings();

    expect(client.bookings.list).toHaveBeenCalledTimes(1);
    expect(client.bookings.list).toHaveBeenCalledWith(
      { timeframe: "upcoming", limit: 20, sort: "departure" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(document.title).toBe("Upcoming trips – My bookings");
    expect($('a[data-tab="upcoming"]').getAttribute("aria-current")).toBe("page");
    expect($('a[data-tab="past"]').hasAttribute("aria-current")).toBe(false);
    expect($('a[data-tab="past"]').getAttribute("href")).toBe("/bookings.html?tab=past");
    expect($('a[data-tab="cancelled"]').getAttribute("href")).toBe("/bookings.html?tab=cancelled");

    const [card] = cards();
    expect(card?.querySelector("a")?.getAttribute("href")).toBe("/booking.html?id=bkg_01JBOOKINGSLIST00001");
    expect(text(card?.querySelector('[data-field="route"]'))).toBe("CDG → New York (JFK)");
    expect(text(card?.querySelector('[data-field="dates"]'))).toBe(
      `${cardDate("2026-12-01T10:00:00")} – ${cardDate("2026-12-08T18:30:00")}`,
    );
    expect(text(card?.querySelector('[data-field="travellers"]'))).toBe(
      "2 travellers: ADA LOVELACE and others",
    );
    expect(text(card?.querySelector('[data-field="reference"]'))).toBe("VX0001");
    expect(text(card?.querySelector('[data-field="total"]'))).toBe(formatMoney(eur("1414.06"), "en-GB"));
    const badge = /** @type {HTMLElement} */ (card?.querySelector("[data-booking-status]"));
    expect(text(badge)).toBe("Ticketed");
    expect(badge.dataset["status"]).toBe("ticketed");
    expect($("[data-bookings-empty]").hidden).toBe(true);
    expect($("[data-load-more]").hidden).toBe(true);
  });

  it("[OFE-015] past and cancelled trips come newest first; an unknown tab is upcoming", async () => {
    for (const [tab, sort] of /** @type {const} */ ([
      ["past", "-departure"],
      ["cancelled", "-departure"],
    ])) {
      const { client, view } = await openBookings({ query: `tab=${tab}` });
      expect(client.bookings.list).toHaveBeenCalledWith(
        { timeframe: tab, limit: 20, sort },
        expect.anything(),
      );
      expect($(`a[data-tab="${tab}"]`).getAttribute("aria-current")).toBe("page");
      view.destroy();
    }
    expect(tabOf("all")).toBe("upcoming");
    expect(tabOf(null)).toBe("upcoming");
  });

  it("[OFE-015] the status says confirmed, ticketed, pending or cancelled in words; schedule changes and open tickets are noted", () => {
    const row = (/** @type {Record<string, unknown>} */ overrides) =>
      bookingRow(/** @type {never} */ (summary(1, overrides)), "en-GB");
    expect(row({ status: "pending", ticketingStatus: "pending" })).toMatchObject({
      status: "Being confirmed",
      statusCode: "pending",
      notice: "Tickets are being issued",
    });
    expect(row({ status: "confirmed", ticketingStatus: "in_progress" }).status).toBe("Confirmed");
    expect(row({ status: "cancelled", ticketingStatus: "not_applicable" })).toMatchObject({
      status: "Cancelled",
      notice: null,
      noNotice: true,
    });
    expect(row({ status: "partially_ticketed" }).status).toBe("Partly ticketed");
    expect(row({ hasScheduleChange: true }).notice).toBe("The airline changed the flight times");
    expect(row({ returnAt: null, destinationCityName: null })).toMatchObject({
      dates: cardDate("2026-12-01T10:00:00"),
      route: "CDG → JFK",
    });
    expect(row({ travelersCount: 1 }).travellers).toBe("1 traveller: ADA LOVELACE");
  });
});

describe("my bookings: load more and empty tabs", () => {
  it("[OFE-015] 'Load more' appends the next page and moves the focus to its first booking", async () => {
    const first = Array.from({ length: 20 }, (_, i) => summary(i + 1));
    const second = [summary(21), summary(22)];
    const page = pageOf([first, second]);
    const { client } = await openBookings({ fake: fakeApi([page]) });

    expect(cards()).toHaveLength(20);
    expect($("[data-load-more]").hidden).toBe(false);
    $('button[data-action="load-more"]').click();
    await vi.waitFor(() => expect(cards()).toHaveLength(22), { timeout: 2000 }); // the next page's promise
    expect(page.next).toHaveBeenCalledTimes(1);
    expect(client.bookings.list).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(cards()[20]?.querySelector("a"));
    expect($("[data-load-more]").hidden).toBe(true);
  });

  it("[OFE-015] an empty upcoming tab offers the search and the guest lookup; past and cancelled say so briefly", async () => {
    const upcoming = await openBookings({ fake: fakeApi([pageOf([[]])]) });
    expect(text($("[data-bookings-empty-title]"))).toBe("No upcoming trips");
    expect($("[data-bookings-empty]").hidden).toBe(false);
    expect($("[data-bookings-empty-upcoming]").hidden).toBe(false);
    expect($("a[data-lookup-link]").getAttribute("href")).toBe("/lookup.html");
    expect(text($("[data-bookings-empty-upcoming]"))).toContain("Search flights");
    upcoming.view.destroy();

    await openBookings({ query: "tab=past", fake: fakeApi([pageOf([[]])]) });
    expect(text($("[data-bookings-empty-title]"))).toBe("No past trips");
    expect($("[data-bookings-empty-upcoming]").hidden).toBe(true);
  });
});

describe("my bookings: access and failures", () => {
  it("[OFE-015] a visitor goes to sign-in with next back to the tab; without customer accounts to the lookup", async () => {
    const visitor = await openBookings({ query: "tab=past", session: null });
    expect(visitor.client.bookings.list).not.toHaveBeenCalled();
    expect(visitor.replace).toHaveBeenCalledWith(
      `/account/sign-in.html?next=${encodeURIComponent("/bookings.html?tab=past")}`,
    );
    visitor.view.destroy();

    const noAccounts = await openBookings({
      session: null,
      config: { ...CONFIG, features: { ...CONFIG.features, customerAccounts: false } },
    });
    expect(noAccounts.replace).toHaveBeenCalledWith("/lookup.html");
    expect(noAccounts.client.bookings.list).not.toHaveBeenCalled();
  });

  it("[OFE-015] a session that ended (401 after the SDK's refresh) goes to sign-in", async () => {
    const { replace } = await openBookings({
      fake: fakeApi([apiError(AuthenticationError, "TOKEN_EXPIRED", 401)]),
    });
    expect(replace).toHaveBeenCalledWith(
      `/account/sign-in.html?next=${encodeURIComponent("/bookings.html?tab=upcoming")}`,
    );
  });

  it("[OFE-015] a failed 'Load more' keeps the list and says why; a session that ended goes to sign-in", async () => {
    const first = Array.from({ length: 20 }, (_, i) => summary(i + 1));
    const failing = {
      ...pageOf([first, [summary(21)]]),
      next: vi
        .fn()
        .mockRejectedValueOnce(apiError(ServerError, "SERVICE_UNAVAILABLE", 503))
        .mockRejectedValueOnce(apiError(AuthenticationError, "TOKEN_EXPIRED", 401)),
    };
    const { replace } = await openBookings({ fake: fakeApi([failing]) });

    $('button[data-action="load-more"]').click();
    await vi.waitFor(() => expect(text($("[data-load-more-state]"))).not.toBe(""), { timeout: 2000 }); // the failing page
    expect(text($('[data-load-more-state] [data-field="title"]'))).toBe(
      "The service is not available right now. Nothing is lost: try again in a moment.",
    );
    expect(cards()).toHaveLength(20);
    expect($("[data-load-more]").hidden).toBe(false);
    expect(replace).not.toHaveBeenCalled();

    $('button[data-action="load-more"]').click();
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1), { timeout: 2000 }); // the second failing page
    expect(replace).toHaveBeenCalledWith(
      `/account/sign-in.html?next=${encodeURIComponent("/bookings.html?tab=upcoming")}`,
    );
  });

  it("[OFE-015] a list that cannot be loaded offers Retry", async () => {
    const { client } = await openBookings({
      fake: fakeApi([apiError(ServerError, "SERVICE_UNAVAILABLE", 503), pageOf([[summary(1)]])]),
    });
    expect(stateTitle()).toBe(
      "The service is not available right now. Nothing is lost: try again in a moment.",
    );
    expect($("[data-bookings-content]").hidden).toBe(true);

    $('[data-bookings-state] [data-action="retry"]').click();
    await vi.waitFor(() => expect(cards()).toHaveLength(1), { timeout: 2000 }); // the retried list's promise
    expect(client.bookings.list).toHaveBeenCalledTimes(2);
    expect($("[data-bookings-state]").children).toHaveLength(0);
  });
});

describe("my bookings: a card's state from the API's own fields (OBE-186)", () => {
  const badgeOf = (/** @type {Element | undefined} */ card) =>
    /** @type {HTMLElement} */ (card?.querySelector("[data-booking-status]"));
  const noticeOf = (/** @type {Element | undefined} */ card) =>
    /** @type {HTMLElement} */ (card?.querySelector('[data-field="notice"]'));

  it("[OBE-186 AC3] a ticketless card: the summary's words first, then 'Confirmed, no e-ticket' from ticketless: true", async () => {
    /** @type {(value: unknown) => void} */
    let answer = () => {};
    const get = vi.fn(
      (/** @type {{ bookingId: string }} */ params) =>
        new Promise((resolve) => {
          answer = () =>
            resolve(
              fullBooking(params, {
                ticketing: {
                  status: "issued",
                  ticketless: true,
                  message: "Your booking is confirmed. Use the airline's reference ABC123 with the airline.",
                },
              }),
            );
        }),
    );
    const { view, client } = await openBookings({ fake: fakeApi([pageOf([[summary(1)]])], { get }) });

    // The list is shown with the summary's words before the full booking answers.
    const [card] = cards();
    expect(text(badgeOf(card))).toBe("Ticketed");
    expect(noticeOf(card).hidden).toBe(true);
    expect(client.bookings.get).toHaveBeenCalledTimes(1);
    expect(client.bookings.get).toHaveBeenCalledWith(
      { bookingId: "bkg_01JBOOKINGSLIST00001" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    answer(undefined);
    await view.details();
    expect(text(badgeOf(card))).toBe("Confirmed, no e-ticket");
    expect(badgeOf(card).dataset["status"]).toBe("ticketless");
    expect(noticeOf(card).hidden).toBe(false);
    expect(text(noticeOf(card))).toBe("No e-ticket: check in with the airline's booking reference");
    expect(text(card)).not.toMatch(/PKFare|Amadeus|supplier/i);
  });

  it("[OBE-186 AC3] a finalising card: 'Being finalised' while the API's ticketing line is OBE-143's sentence", async () => {
    const get = async (/** @type {{ bookingId: string }} */ params) =>
      fullBooking(params, {
        status: "confirmed",
        ticketing: { status: "pending", message: FINALISING_MESSAGE },
      });
    const { view } = await openBookings({
      fake: fakeApi([pageOf([[summary(1, { status: "confirmed", ticketingStatus: "pending" })]])], { get }),
    });
    const [card] = cards();
    await view.details();

    expect(text(badgeOf(card))).toBe("Being finalised");
    expect(badgeOf(card).dataset["status"]).toBe("finalising");
    expect(text(noticeOf(card))).toBe(
      "We are finalising your booking. We will e-mail you as soon as it is confirmed.",
    );
    // The same sentence as the booking page's rule.
    expect(FINALISING_MESSAGE).toBe(BOOKING_PAGE_FINALISING_MESSAGE);
  });

  it("[OBE-186 AC3] a card whose full booking cannot be fetched keeps the summary's words, with no error shown", async () => {
    const get = async () => {
      throw apiError(ServerError, "SERVICE_UNAVAILABLE", 503);
    };
    const { view, client, replace } = await openBookings({
      fake: fakeApi(
        [pageOf([[summary(1, { status: "confirmed", ticketingStatus: "pending" }), summary(2)]])],
        { get },
      ),
    });
    await view.details();

    expect(client.bookings.get).toHaveBeenCalledTimes(2);
    const [pending, ticketed] = cards();
    expect(text(badgeOf(pending))).toBe("Confirmed");
    expect(badgeOf(pending).dataset["status"]).toBe("confirmed");
    expect(text(noticeOf(pending))).toBe("Tickets are being issued");
    expect(text(badgeOf(ticketed))).toBe("Ticketed");
    expect(noticeOf(ticketed).hidden).toBe(true);
    expect($("[data-bookings-state]").children).toHaveLength(0);
    expect(text($("[data-load-more-state]"))).toBe("");
    expect($("[data-bookings-content]").hidden).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  it("[OBE-186 AC3] cancelled, failed and pending cards and those the summary tells are not fetched", async () => {
    const told = [
      summary(1, { status: "cancelled", ticketingStatus: "not_applicable" }),
      summary(2, { status: "cancelled", ticketingStatus: "pending" }),
      summary(3, { status: "failed", ticketingStatus: "not_applicable" }),
      summary(4, { status: "failed", ticketingStatus: "pending" }),
      summary(5, { status: "pending", ticketingStatus: "pending" }),
      summary(6, { status: "confirmed", ticketingStatus: "in_progress" }),
      summary(7, { status: "partially_ticketed", ticketingStatus: "partially_issued" }),
    ];
    const { view, client } = await openBookings({ fake: fakeApi([pageOf([told])]) });
    await view.details();
    expect(client.bookings.get).not.toHaveBeenCalled();
    expect(cards().map((card) => badgeOf(card).dataset["status"])).toEqual([
      "cancelled",
      "cancelled",
      "failed",
      "failed",
      "pending",
      "confirmed",
      "partially_ticketed",
    ]);

    for (const booking of told) {
      expect(needsDetail(/** @type {never} */ (booking))).toBe(false);
    }
    expect(needsDetail(/** @type {never} */ (summary(8)))).toBe(true);
    expect(
      needsDetail(/** @type {never} */ (summary(9, { status: "confirmed", ticketingStatus: "pending" }))),
    ).toBe(true);
    expect(
      needsDetail(
        /** @type {never} */ (summary(10, { status: "partially_ticketed", ticketingStatus: "pending" })),
      ),
    ).toBe(true);
  });

  it("[OBE-186 AC3] the booking page's rules: a pending cancellation and other answers keep the summary's words", () => {
    const params = { bookingId: "bkg_01JBOOKINGSLIST00001" };
    const ticketless = { status: "issued", ticketless: true, message: "Your booking is confirmed." };
    expect(detailCode(/** @type {never} */ (fullBooking(params, { ticketing: ticketless })))).toBe(
      "ticketless",
    );
    expect(
      detailCode(
        /** @type {never} */ (
          fullBooking(params, { ticketing: ticketless, cancellation: { status: "pending" } })
        ),
      ),
    ).toBeNull();
    // ticketless counts on a ticketed booking only.
    expect(
      detailCode(/** @type {never} */ (fullBooking(params, { status: "confirmed", ticketing: ticketless }))),
    ).toBeNull();
    expect(
      detailCode(
        /** @type {never} */ (
          fullBooking(params, {
            status: "cancelled",
            ticketing: { status: "pending", message: FINALISING_MESSAGE },
          })
        ),
      ),
    ).toBeNull();
    expect(detailCode(/** @type {never} */ (fullBooking(params)))).toBeNull();
    expect(
      detailRow(/** @type {never} */ (summary(1)), /** @type {never} */ (fullBooking(params))),
    ).toBeNull();
    // A schedule change still goes first.
    expect(
      detailRow(
        /** @type {never} */ (summary(1, { hasScheduleChange: true })),
        /** @type {never} */ (fullBooking(params, { ticketing: ticketless })),
      ),
    ).toEqual({
      status: "Confirmed, no e-ticket",
      statusCode: "ticketless",
      notice: "The airline changed the flight times",
      noNotice: false,
    });
  });

  it("[OBE-186 AC3] at most 4 calls are in flight for the whole page, 'Load more' included", async () => {
    let inFlight = 0;
    let most = 0;
    /** @type {Array<() => void>} */
    const waiting = [];
    const get = vi.fn(
      (/** @type {{ bookingId: string }} */ params) =>
        new Promise((resolve) => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          waiting.push(() => {
            inFlight -= 1;
            resolve(
              fullBooking(params, {
                ticketing: { status: "issued", ticketless: true, message: "Confirmed." },
              }),
            );
          });
        }),
    );
    const first = Array.from({ length: 20 }, (_, i) => summary(i + 1));
    const page = pageOf([first, [summary(21), summary(22)]]);
    const { view, client } = await openBookings({ fake: fakeApi([page], { get }) });

    expect(DETAIL_CONCURRENCY).toBe(4);
    expect(client.bookings.get).toHaveBeenCalledTimes(4);
    $('button[data-action="load-more"]').click();
    await vi.waitFor(() => expect(cards()).toHaveLength(22), { timeout: 2000 }); // the next page's promise
    expect(client.bookings.get).toHaveBeenCalledTimes(4);

    while (waiting.length > 0) {
      for (const release of waiting.splice(0)) {
        release();
      }
      await vi.waitFor(() => expect(inFlight === 0 || waiting.length > 0).toBe(true), { timeout: 2000 }); // the next calls
      expect(inFlight).toBeLessThanOrEqual(DETAIL_CONCURRENCY);
    }
    await view.details();

    expect(most).toBe(DETAIL_CONCURRENCY);
    expect(client.bookings.get).toHaveBeenCalledTimes(22);
    expect(new Set(client.bookings.get.mock.calls.map(([params]) => params.bookingId)).size).toBe(22);
    expect(cards().every((card) => badgeOf(card).dataset["status"] === "ticketless")).toBe(true);
  });

  it("[OBE-186] destroying the page aborts the cards' calls and asks for no more", async () => {
    /** @type {AbortSignal[]} */
    const signals = [];
    const get = vi.fn(
      (/** @type {{ bookingId: string }} */ _params, /** @type {{ signal: AbortSignal }} */ options) =>
        new Promise((_resolve, reject) => {
          signals.push(options.signal);
          options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    const first = Array.from({ length: 6 }, (_, i) => summary(i + 1));
    const { view, client } = await openBookings({ fake: fakeApi([pageOf([first])], { get }) });
    expect(client.bookings.get).toHaveBeenCalledTimes(4);

    view.destroy();
    await view.details();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(client.bookings.get).toHaveBeenCalledTimes(4);
    expect(cards().every((card) => badgeOf(card).dataset["status"] === "ticketed")).toBe(true);
  });

  it("[OBE-186] an answer that arrives after the page is destroyed changes no card", async () => {
    /** @type {Array<() => void>} */
    const waiting = [];
    // A call that does not listen to its signal: it answers a ticketless booking all the same.
    const get = vi.fn(
      (/** @type {{ bookingId: string }} */ params) =>
        new Promise((resolve) => {
          waiting.push(() =>
            resolve(
              fullBooking(params, {
                ticketing: { status: "issued", ticketless: true, message: "Confirmed." },
              }),
            ),
          );
        }),
    );
    const { view, client } = await openBookings({
      fake: fakeApi([pageOf([[summary(1), summary(2)]])], { get }),
    });
    expect(client.bookings.get).toHaveBeenCalledTimes(2);

    view.destroy();
    for (const release of waiting.splice(0)) {
      release();
    }
    await view.details();
    expect(cards().map((card) => text(badgeOf(card)))).toEqual(["Ticketed", "Ticketed"]);
    expect(cards().every((card) => badgeOf(card).dataset["status"] === "ticketed")).toBe(true);
  });
});

// OFE-033: a card whose ticketing failed carries the warning with the support address (the summary's general sentence,
// then the API's line from the full booking), never "Tickets are being issued"; a card whose tickets wait for the staff
// shows the API's line. From the API's statuses and line only.
describe("my bookings: ticketing problems (OFE-033)", () => {
  const FAILED_LINE = "Your e-tickets are not issued. The travel agency's team is working on your booking.";
  const REVIEW_LINE = "Your booking is confirmed. Our team will issue your e-tickets.";
  const SUPPORT = "Please contact us at help@demo-travel.example.";
  const badgeOf = (/** @type {Element | undefined} */ card) =>
    /** @type {HTMLElement} */ (card?.querySelector("[data-booking-status]"));
  const noticeOf = (/** @type {Element | undefined} */ card) =>
    /** @type {HTMLElement} */ (card?.querySelector('[data-field="notice"]'));

  it("[OFE-033 AC1] a card whose ticketing failed: the summary's warning first, then the API's line, with the support address", async () => {
    /** @type {(value: unknown) => void} */
    let answer = () => {};
    const get = vi.fn(
      (/** @type {{ bookingId: string }} */ params) =>
        new Promise((resolve) => {
          answer = () =>
            resolve(
              fullBooking(params, {
                status: "confirmed",
                ticketing: { status: "failed", message: FAILED_LINE },
              }),
            );
        }),
    );
    const { view, client } = await openBookings({
      fake: fakeApi([pageOf([[summary(1, { status: "confirmed", ticketingStatus: "failed" })]])], { get }),
    });
    const [card] = cards();
    expect(text(badgeOf(card))).toBe("Confirmed");
    expect(noticeOf(card).hidden).toBe(false);
    expect(text(noticeOf(card))).toBe(`There is a problem with your tickets. ${SUPPORT}`);
    expect(client.bookings.get).toHaveBeenCalledTimes(1);

    answer(undefined);
    await view.details();
    expect(text(badgeOf(card))).toBe("Confirmed");
    expect(text(noticeOf(card))).toBe(`${FAILED_LINE} ${SUPPORT}`);
    expect(text(card)).not.toMatch(/tickets are (issued|being issued)/i);
    expect(text(card)).not.toMatch(/PKFare|Amadeus|supplier/i);
  });

  it("[OFE-033 AC1] a card whose tickets wait for the staff shows the API's line, which claims nothing about tickets", async () => {
    const get = async (/** @type {{ bookingId: string }} */ params) =>
      fullBooking(params, {
        status: "confirmed",
        ticketing: { status: "manual_review", message: REVIEW_LINE },
      });
    const { view } = await openBookings({
      fake: fakeApi([pageOf([[summary(1, { status: "confirmed", ticketingStatus: "manual_review" })]])], {
        get,
      }),
    });
    const [card] = cards();
    // The summary alone says nothing about the tickets (bookingRow, next test); the full booking gives the line.
    await view.details();
    expect(noticeOf(card).hidden).toBe(false);
    expect(text(noticeOf(card))).toBe(REVIEW_LINE);
  });

  it("[OFE-033] the warning goes before a schedule change; a manual review's line after one; a card whose full booking fails keeps the warning", async () => {
    const row = (
      /** @type {Record<string, unknown>} */ overrides,
      /** @type {object | null} */ support = CONFIG.support,
    ) => bookingRow(/** @type {never} */ (summary(1, overrides)), "en-GB", /** @type {never} */ (support));
    expect(row({ status: "confirmed", ticketingStatus: "failed", hasScheduleChange: true })).toMatchObject({
      notice: `There is a problem with your tickets. ${SUPPORT}`,
      noNotice: false,
    });
    expect(row({ status: "partially_ticketed", ticketingStatus: "failed" }).notice).toBe(
      `There is a problem with your tickets. ${SUPPORT}`,
    );
    // Without a real support address: "Please contact us."
    expect(
      row({ status: "confirmed", ticketingStatus: "failed" }, { email: "support@demo.invalid" }).notice,
    ).toBe("There is a problem with your tickets. Please contact us.");
    // A cancelled or failed booking is not a ticketing problem.
    expect(row({ status: "cancelled", ticketingStatus: "failed" }).notice).toBeNull();
    expect(row({ status: "failed", ticketingStatus: "failed" }).notice).toBeNull();
    expect(row({ status: "confirmed", ticketingStatus: "manual_review" }).notice).toBeNull();

    const params = { bookingId: "bkg_01JBOOKINGSLIST00001" };
    const review = fullBooking(params, {
      status: "confirmed",
      ticketing: { status: "manual_review", message: REVIEW_LINE },
    });
    expect(
      detailRow(
        /** @type {never} */ (
          summary(1, { status: "confirmed", ticketingStatus: "manual_review", hasScheduleChange: true })
        ),
        /** @type {never} */ (review),
      ),
    ).toBeNull();
    const failed = fullBooking(params, {
      status: "confirmed",
      ticketing: { status: "failed", message: FAILED_LINE },
    });
    expect(
      detailRow(
        /** @type {never} */ (
          summary(1, { status: "confirmed", ticketingStatus: "failed", hasScheduleChange: true })
        ),
        /** @type {never} */ (failed),
        /** @type {never} */ (CONFIG.support),
      ),
    ).toEqual({ notice: `${FAILED_LINE} ${SUPPORT}`, noNotice: false });
    expect(problemNotice("  ", CONFIG.support)).toBe(`There is a problem with your tickets. ${SUPPORT}`);
    // A failed ticketing is never a success, a ticketless booking included (as on the booking page).
    const ticketlessFailed = fullBooking(params, {
      status: "ticketed",
      ticketing: { status: "failed", ticketless: true, message: FAILED_LINE },
    });
    expect(detailCode(/** @type {never} */ (ticketlessFailed))).toBe("ticketless");
    expect(
      detailRow(
        /** @type {never} */ (summary(1, { status: "ticketed", ticketingStatus: "failed" })),
        /** @type {never} */ (ticketlessFailed),
        /** @type {never} */ (CONFIG.support),
      ),
    ).toEqual({ notice: `${FAILED_LINE} ${SUPPORT}`, noNotice: false });

    const get = async () => {
      throw apiError(ServerError, "SERVICE_UNAVAILABLE", 503);
    };
    const { view } = await openBookings({
      fake: fakeApi([pageOf([[summary(1, { status: "confirmed", ticketingStatus: "failed" })]])], { get }),
    });
    await view.details();
    expect(text(noticeOf(cards()[0]))).toBe(`There is a problem with your tickets. ${SUPPORT}`);
  });

  it("[OFE-033] a card whose full booking is no longer failed drops the warning", async () => {
    const get = async (/** @type {{ bookingId: string }} */ params) =>
      fullBooking(params, { status: "confirmed", ticketing: { status: "in_progress", message: null } });
    const { view } = await openBookings({
      fake: fakeApi([pageOf([[summary(1, { status: "confirmed", ticketingStatus: "failed" })]])], { get }),
    });
    await view.details();
    expect(text(noticeOf(cards()[0]))).toBe("Tickets are being issued");
  });

  it("[OFE-033] live cards whose ticketing failed or waits for the staff are fetched; others as before", () => {
    for (const ticketingStatus of ["failed", "manual_review"]) {
      for (const status of ["confirmed", "partially_ticketed"]) {
        expect(
          needsDetail(/** @type {never} */ (summary(1, { status, ticketingStatus }))),
          `${status} ${ticketingStatus}`,
        ).toBe(true);
      }
      for (const status of ["cancelled", "failed", "pending"]) {
        expect(
          needsDetail(/** @type {never} */ (summary(1, { status, ticketingStatus }))),
          `${status} ${ticketingStatus}`,
        ).toBe(false);
      }
    }
  });
});
