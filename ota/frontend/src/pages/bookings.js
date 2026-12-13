// Entry module of My bookings (bookings.html, ota/frontend/docs/pages-account.md §1–§2, flow
// ota/docs/flows/my-bookings-and-guest-lookup.md §3 step 4, SDK guide B3 §3). `/bookings.html?tab=upcoming|past|cancelled`
// lists the signed-in customer's trips of one tab; the tabs are links, so each tab has its own address, history entry
// and reload.
//
// 1. Who: a signed-in customer (boot's `auth.getSession`). Anybody else is sent on with `location.replace`: to sign-in
//    with `next` back to this tab, or, when the OTA has no customer accounts, to the guest lookup (pages-account.md §1;
//    the guest cookie is httpOnly, so the page cannot tell a guest from a visitor).
// 2. `bookings.list({ timeframe: tab, limit: 20, sort })` with the default order of each tab spelt out (upcoming by
//    departure, past and cancelled newest departure first). "Load more" appends `page.next()` and moves the focus to the
//    first new booking. A `401` (the session ended, the SDK's one refresh failed) goes to sign-in with `next`.
// 3. A card per booking (`tpl-booking-row`, partials/templates/booking-row.html): route, dates, travellers, reference,
//    status (a word and a colour), a schedule change, the total; it links to `/booking.html?id=bkg_…`.
//
// 4. A card's state from the API's own fields (OBE-186; OADR-0020 items 11 and 12 in the parts accepted with the owner's
//    go for wave 81). The summary has only `status` and `ticketingStatus`, which cannot tell a ticketless booking from
//    a ticketed one, nor a held-back confirmation ("finalising") from a confirmed booking that waits for its tickets.
//    Once a page of cards is shown with the summary's words, `bookings.get({ bookingId })` is asked for each live card
//    whose summary cannot tell (`needsDetail`: not cancelled, failed or pending, and its tickets `pending` or the
//    booking `ticketed`), at most DETAIL_CONCURRENCY calls in flight for the whole page. A card then shows the words of
//    the booking page (booking.js `statusCodeOf`): "Confirmed, no e-ticket" for `ticketing.ticketless: true`, and
//    "Being finalised" while `ticketing.message` is OBE-143's sentence (FINALISING_MESSAGE); any other answer, and a
//    call that fails, keep the summary's words, with no error shown. No supplier is named. The cost: up to one extra
//    call per card, so up to 20 per page of the list (PAGE_SIZE); a member of the summary that tells the state would
//    save them and is the owner's later option, in another task. Proposed (lead), made after the owner's go for wave 81
//    and named in the wave's report, where the owner may change it: the extra calls (the lead's ruling on step 5), the
//    cards asked for (the ruling's "ticketed" read as the booking status, since the ticketing status has no `ticketed`),
//    the bound of 4 and the cards' notices. 2026-12-08: accepted with the owner's go for wave 82; the open point of a
//    held booking whose summary `ticketingStatus` is `in_progress`, which is not fetched, stays deferred by the owner.
//
// 5. A ticketing problem (OFE-033; multi-supplier plan §4.10), from the API's statuses and line only (no supplier, no
//    `supplyId`): a live card whose ticketing status is `failed` carries a warning, the summary's general sentence
//    ("There is a problem with your tickets.") with the OTA's support address as text (a card is one link, so the
//    address is not a link of its own; the footer has it as one), and never "Tickets are being issued". Its full
//    booking is asked as in step 4 (`needsDetail`), and its `ticketing.message` then replaces the general sentence; a
//    card whose tickets wait for the staff (`manual_review`) is asked too and shows that line alone, which claims
//    nothing about tickets. The warning goes before a schedule change; a manual review's line after one. Proposed
//    (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change it: the
//    extra calls for these cards, the order of the notices and the words (2026-12-13: accepted with the owner's go for
//    wave 85). "failed" as the problem state is the lead's proposal (note of 2026-11-25), accepted with the owner's go
//    for wave 84.
//
// States (pages-account.md §2): empty upcoming ("No upcoming trips", the search and the guest lookup), empty past or
// cancelled (a short message), and the shared states of a failed call with Retry.

import { boot, renderState } from "../boot.js";
import { supportEmail } from "../components/footer.js";
import { mount as mountLiveRegion } from "../components/live-region.js";
import { clone, fill } from "../lib/dom.js";
import { isAborted, pageStateFor } from "../lib/errors.js";
import { formatLocalDate, formatMoney } from "../lib/format.js";
import { t } from "../lib/i18n.js";
import { signInHref } from "../lib/session.js";
import { withQuery } from "../lib/url.js";

/** @typedef {import("@velexis/ota-sdk").VelexisClient} VelexisClient */
/** @typedef {import("@velexis/ota-sdk").Schemas["BookingSummary"]} BookingSummary */
/** @typedef {import("@velexis/ota-sdk").Schemas["Booking"]} Booking */
/** @typedef {import("@velexis/ota-sdk").Page<BookingSummary>} BookingsPage */
/** @typedef {import("../lib/config.js").StorefrontConfig} StorefrontConfig */
/** @typedef {import("@velexis/ota-sdk").Schemas["StorefrontSupport"]} StorefrontSupport */
/** @typedef {import("../lib/session.js").SessionInfo} SessionInfo */
/** @typedef {Pick<VelexisClient, "bookings">} PageClient */
/** @typedef {"upcoming" | "past" | "cancelled"} BookingsTab */

/** The tabs of My bookings, in their order. */
export const TABS = /** @type {const} */ (["upcoming", "past", "cancelled"]);
/** Bookings per page of the list. */
export const PAGE_SIZE = 20;
/** The order of each tab (the API's defaults, spelt out). */
export const TAB_SORT = Object.freeze({ upcoming: "departure", past: "-departure", cancelled: "-departure" });
/** Where a visitor goes when the OTA has no customer accounts. */
export const LOOKUP_PATH = "/lookup.html";
/** Ticketing states of a booking whose tickets are still to come. */
const TICKETS_OPEN = new Set(["pending", "in_progress"]);
/** Ticketing states whose card shows the API's line, read from the full booking (OFE-033, step 5). */
const TICKETS_LINE = new Set(["failed", "manual_review"]);
/** Booking states in which the traveller can act (booking.js `LIVE`). */
const LIVE = new Set(["confirmed", "ticketed", "partially_ticketed"]);
/**
 * The API's ticketing line of a recorded booking whose confirmation is held back (OBE-143's sentence of
 * `ticketingMessageOf`; booking.js FINALISING_MESSAGE): the one field that tells the "finalising" state (OBE-186).
 */
export const FINALISING_MESSAGE = "We are finalising your booking.";
/** At most this many `bookings.get` calls of the cards' states are in flight (OBE-186). */
export const DETAIL_CONCURRENCY = 4;
/** The date of a card: "Fri 20 Nov 2026". */
const CARD_DATE = /** @type {const} */ ({
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});
/** Failures of the list without Retry. */
const FINAL_STATES = new Set(["suspended", "unknown-host", "forbidden", "feature-disabled", "validation"]);

/**
 * Reports an error of the page (the browser's console and `error` event) without breaking it.
 * @param {unknown} error
 */
function report(error) {
  try {
    globalThis.reportError?.(error);
  } catch {
    // Nothing else to do.
  }
}

/**
 * The tab of a `tab` parameter: one of TABS, else `upcoming`.
 * @param {string | null} value
 * @returns {BookingsTab}
 */
export const tabOf = (value) =>
  TABS.includes(/** @type {BookingsTab} */ (value)) ? /** @type {BookingsTab} */ (value) : "upcoming";

/**
 * The address of a tab.
 * @param {BookingsTab} tab
 */
export const tabHref = (tab) => withQuery("/bookings.html", { tab });

/**
 * The booking page of a booking.
 * @param {string} bookingId
 */
export const bookingPageHref = (bookingId) => withQuery("/booking.html", { id: bookingId });

/**
 * The status a card or the booking page shows: the booking's own, or `cancellation_requested` for a live booking whose
 * cancellation waits for the staff or the airline. Always a word (`bookingStatus.<status>` of lib/i18n.js) with its
 * colour.
 * @param {string} status
 * @param {{ status?: string } | null | undefined} [cancellation]
 */
export function statusCode(status, cancellation = null) {
  return status !== "cancelled" && cancellation?.status === "pending" ? "cancellation_requested" : status;
}

/**
 * The warning of a card whose ticketing failed (OFE-033): the API's line (`message`), else the general sentence, then
 * the OTA's support address as text, else "Please contact us."
 * @param {string | null | undefined} message
 * @param {Partial<StorefrontSupport> | null | undefined} support
 */
export function problemNotice(message, support) {
  const email = supportEmail(support);
  return t("bookings.problemNotice", {
    message:
      typeof message === "string" && message.trim() !== "" ? message.trim() : t("bookings.ticketingProblem"),
    support: email === null ? t("bookings.supportNone") : t("bookings.support", { email }),
  });
}

/**
 * The fields of one booking card (`tpl-booking-row`).
 * @param {BookingSummary} booking
 * @param {string | undefined} locale
 * @param {Partial<StorefrontSupport> | null} [support] the OTA's support contact, for a ticketing problem (OFE-033)
 */
export function bookingRow(booking, locale, support = null) {
  const destination =
    typeof booking.destinationCityName === "string" && booking.destinationCityName.trim() !== ""
      ? t("bookings.place", { name: booking.destinationCityName.trim(), code: booking.destinationCode })
      : booking.destinationCode;
  const depart = formatLocalDate(booking.departureAt, locale, CARD_DATE);
  const returnAt = typeof booking.returnAt === "string" ? booking.returnAt : null;
  const status = statusCode(booking.status);
  const notice =
    LIVE.has(booking.status) && booking.ticketingStatus === "failed"
      ? problemNotice(null, support)
      : booking.hasScheduleChange
        ? t("bookings.scheduleChanged")
        : booking.status !== "cancelled" && TICKETS_OPEN.has(String(booking.ticketingStatus))
          ? t("bookings.ticketsPending")
          : null;
  return {
    id: booking.id,
    href: bookingPageHref(booking.id),
    route: t("bookings.route", { from: booking.originCode, to: destination }),
    status: t(`bookingStatus.${status}`),
    statusCode: status,
    dates: returnAt
      ? t("bookings.dates", { depart, return: formatLocalDate(returnAt, locale, CARD_DATE) })
      : depart,
    travellers: t("bookings.travellers", {
      count: booking.travelersCount,
      name: booking.leadTravelerName,
    }),
    reference: booking.reference,
    notice,
    noNotice: notice === null,
    total: formatMoney(booking.total, locale),
  };
}

/**
 * Whether a card's state needs the full booking (OBE-186, step 4 at the top of this file): a live booking whose tickets
 * are `pending` (it may be finalising) or that is `ticketed` (it may be ticketless), and (OFE-033, step 5) one whose
 * ticketing `failed` or waits for the staff (its line). A cancelled, failed or pending booking and any other ticketing
 * state are told by the summary.
 * @param {BookingSummary} booking
 */
export function needsDetail(booking) {
  return (
    LIVE.has(booking.status) &&
    (booking.ticketingStatus === "pending" ||
      booking.status === "ticketed" ||
      TICKETS_LINE.has(String(booking.ticketingStatus)))
  );
}

/**
 * The state the full booking tells and its summary cannot, by the booking page's rules (booking.js `statusCodeOf`):
 * `finalising` for a live booking whose ticketing line is FINALISING_MESSAGE, `ticketless` for a ticketed booking whose
 * `ticketing.ticketless` is true, else `null` (the card keeps the summary's words; a pending cancellation goes first on
 * the booking page, so it keeps them too).
 * @param {Booking} booking
 * @returns {"finalising" | "ticketless" | null}
 */
export function detailCode(booking) {
  if (booking.status !== "cancelled" && booking.cancellation?.status === "pending") {
    return null;
  }
  if (LIVE.has(booking.status) && booking.ticketing?.message === FINALISING_MESSAGE) {
    return "finalising";
  }
  return booking.status === "ticketed" && booking.ticketing?.ticketless === true ? "ticketless" : null;
}

/**
 * The fields of a card that change once the full booking is known (OBE-186), or `null` when they stay the summary's:
 * the booking page's status word and a notice (a schedule change still goes first). OFE-033: a live booking whose
 * ticketing `failed` gets the warning with the API's line and the support address (before a schedule change), and one
 * whose tickets wait for the staff the API's line (after one); the status word stays the summary's.
 * @param {BookingSummary} summary
 * @param {Booking} booking
 * @param {Partial<StorefrontSupport> | null} [support] the OTA's support contact
 */
export function detailRow(summary, booking, support = null) {
  const code = detailCode(booking);
  const ticketing = booking.ticketing?.status;
  const line = typeof booking.ticketing?.message === "string" ? booking.ticketing.message.trim() : "";
  // A ticketing that failed is never shown as a success, a ticketless booking included (as on the booking page).
  if (code !== "finalising" && LIVE.has(booking.status) && ticketing === "failed") {
    return { notice: problemNotice(line, support), noNotice: false };
  }
  if (code === null) {
    if (
      LIVE.has(booking.status) &&
      ticketing === "manual_review" &&
      line !== "" &&
      !summary.hasScheduleChange
    ) {
      return { notice: line, noNotice: false };
    }
    if (summary.ticketingStatus === "failed" && ticketing !== "failed") {
      // The summary's warning is no longer true: the card's notice as the summary's other fields give it.
      const notice = bookingRow(
        { ...summary, ticketingStatus: ticketing ?? summary.ticketingStatus },
        undefined,
      ).notice;
      return { notice, noNotice: notice === null };
    }
    return null;
  }
  const notice = summary.hasScheduleChange
    ? t("bookings.scheduleChanged")
    : t(code === "ticketless" ? "booking.noTicket" : "booking.finalising");
  return { status: t(`bookingStatus.${code}`), statusCode: code, notice, noNotice: false };
}

/**
 * Runs My bookings (see the top of this file) in `doc`, with what boot() returned. Returns `null` when the page has no
 * bookings area, else `{ done, details, destroy }`: `done` settles once the first page (or a state) is shown, or the
 * visitor was sent on; `details()` settles once no card's `bookings.get` is waiting or running (step 4).
 * @param {{ config: StorefrontConfig, client: PageClient, session?: SessionInfo | null }} context
 * @param {{ doc?: Document, location?: Location, replace?: (url: string) => void }} [env] for tests
 */
export function start(context, env = {}) {
  const doc = env.doc ?? document;
  const main = /** @type {HTMLElement | null} */ (doc.querySelector("[data-bookings-page]"));
  if (!main) {
    return null;
  }
  const view = doc.defaultView ?? globalThis;
  const location = env.location ?? view.location;
  const replace = env.replace ?? ((/** @type {string} */ url) => location.replace(url));
  const { config, client, session = null } = context;
  const locale = config?.defaultLocale;
  const support = config?.support ?? null;
  const live = mountLiveRegion(doc.body);

  const find = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (main.querySelector(selector));
  const el = {
    title: find("h1"),
    state: find("[data-bookings-state]"),
    loading: find("[data-bookings-loading]"),
    content: find("[data-bookings-content]"),
    list: find("[data-bookings-list]"),
    empty: find("[data-bookings-empty]"),
    emptyTitle: find("[data-bookings-empty-title]"),
    emptyUpcoming: find("[data-bookings-empty-upcoming]"),
    loadMore: find("[data-load-more]"),
    loadMoreButton: /** @type {HTMLButtonElement} */ (main.querySelector('button[data-action="load-more"]')),
    loadMoreState: find("[data-load-more-state]"),
  };

  const tab = tabOf(new URLSearchParams(location.search).get("tab"));
  /** The last page the list shows. @type {BookingsPage | null} */
  let current = null;
  /** Bookings on the screen. */
  let shown = 0;
  let busy = false;
  let destroyed = false;
  /** Running calls, aborted by destroy. @type {Set<AbortController>} */
  const controllers = new Set();

  /** Cards whose full booking is still to be asked for (step 4). @type {Array<{ summary: BookingSummary, row: Element }>} */
  const detailQueue = [];
  /** The running askers of `detailQueue`, at most DETAIL_CONCURRENCY. @type {Set<Promise<void>>} */
  const detailWorkers = new Set();

  const track = () => {
    const controller = new AbortController();
    controllers.add(controller);
    return { signal: controller.signal, done: () => controllers.delete(controller) };
  };

  /** @param {unknown} error */
  const requestIdOf = (error) =>
    error instanceof Error && "requestId" in error
      ? String(/** @type {{ requestId: unknown }} */ (error).requestId ?? "") || null
      : null;

  const tabName = t(`bookings.tab.${tab}`);
  doc.title = t("bookings.pageTitle", { tab: tabName });
  for (const link of /** @type {HTMLAnchorElement[]} */ (Array.from(main.querySelectorAll("a[data-tab]")))) {
    const own = link.dataset.tab === tab;
    link.href = tabHref(/** @type {BookingsTab} */ (link.dataset.tab));
    if (own) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }

  /** Who may not see the list goes on: sign-in with `next`, or the lookup without customer accounts. */
  const sendOn = () => {
    replace(config?.features?.customerAccounts === false ? LOOKUP_PATH : signInHref(location));
  };

  /**
   * The cards of `bookings`, appended to the list. Returns the first new card's link and the cards with their bookings.
   * @param {ReadonlyArray<BookingSummary>} bookings
   */
  const append = (bookings) => {
    const rows = bookings.map((booking) =>
      fill(clone("tpl-booking-row", doc), bookingRow(booking, locale, support)),
    );
    el.list.append(...rows);
    shown += rows.length;
    return {
      first: /** @type {HTMLAnchorElement | null} */ (rows[0]?.querySelector("a") ?? null),
      cards: bookings.map((summary, index) => ({ summary, row: /** @type {Element} */ (rows[index]) })),
    };
  };

  /** Asks for the full bookings of `detailQueue`, one at a time, until it is empty or the page is destroyed. */
  const askDetails = async () => {
    for (let card = detailQueue.shift(); card !== undefined && !destroyed; card = detailQueue.shift()) {
      const call = track();
      try {
        const booking = await client.bookings.get({ bookingId: card.summary.id }, { signal: call.signal });
        const fields = destroyed ? null : detailRow(card.summary, booking, support);
        if (fields !== null) {
          fill(card.row, fields);
        }
      } catch {
        // The card keeps the summary's words (step 4): no error is shown.
      } finally {
        call.done();
      }
    }
  };

  /**
   * Step 4: queues the shown cards whose summary cannot tell their state and starts askers up to DETAIL_CONCURRENCY.
   * @param {ReadonlyArray<{ summary: BookingSummary, row: Element }>} cards
   */
  const showDetails = (cards) => {
    detailQueue.push(...cards.filter((card) => needsDetail(card.summary)));
    while (!destroyed && detailQueue.length > 0 && detailWorkers.size < DETAIL_CONCURRENCY) {
      const worker = askDetails().finally(() => {
        detailWorkers.delete(worker);
      });
      detailWorkers.add(worker);
    }
  };

  /** Shows the list (or the tab's empty state) and "Load more" while more pages exist. */
  const showList = () => {
    el.loading.hidden = true;
    el.content.hidden = false;
    el.empty.hidden = shown > 0;
    el.emptyTitle.textContent = t(`bookings.empty.${tab}`);
    el.emptyUpcoming.hidden = tab !== "upcoming";
    el.loadMore.hidden = current === null || current.page.nextCursor === null;
  };

  /**
   * The first page of the tab.
   * @param {{ focus?: boolean }} [options]
   */
  const load = async ({ focus = false } = {}) => {
    el.state.replaceChildren();
    el.content.hidden = true;
    el.loading.hidden = false;
    live.announce(t("bookings.loading"));
    const call = track();
    try {
      current = await client.bookings.list(
        { timeframe: tab, limit: PAGE_SIZE, sort: TAB_SORT[tab] },
        { signal: call.signal },
      );
    } catch (error) {
      if (destroyed || isAborted(error)) {
        return;
      }
      const state = pageStateFor(error);
      if (state.name === "signed-out") {
        sendOn();
        return;
      }
      el.loading.hidden = true;
      const unexpected = state.name === "unexpected" || state.name === "validation";
      renderState(el.state, unexpected ? { ...state, message: t("state.unexpected") } : state, {
        support,
        focus,
        requestId: unexpected ? requestIdOf(error) : null,
        ...(FINAL_STATES.has(state.name) ? {} : { onRetry: () => load({ focus: true }).catch(report) }),
      });
      live.announce(state.message);
      return;
    } finally {
      call.done();
    }
    if (destroyed) {
      return;
    }
    el.list.replaceChildren();
    detailQueue.length = 0;
    shown = 0;
    const { cards } = append(current.data);
    showList();
    live.announce(shown > 0 ? t("bookings.loaded", { count: shown }) : t(`bookings.empty.${tab}`));
    showDetails(cards);
  };

  /** "Load more": the next page, appended; the focus moves to its first booking. */
  const onLoadMore = async () => {
    if (busy || current === null || current.page.nextCursor === null) {
      return;
    }
    busy = true;
    el.loadMoreState.replaceChildren();
    el.loadMoreButton.setAttribute("aria-disabled", "true");
    el.loadMoreButton.textContent = t("bookings.loadingMore");
    live.announce(t("bookings.loadingMore"));
    try {
      const next = await current.next();
      if (destroyed) {
        return;
      }
      if (next) {
        current = next;
        const { first, cards } = append(next.data);
        showList();
        live.announce(t("bookings.loadedMore", { count: next.data.length }));
        first?.focus();
        showDetails(cards);
      } else {
        el.loadMore.hidden = true;
      }
    } catch (error) {
      if (destroyed || isAborted(error)) {
        return;
      }
      const state = pageStateFor(error);
      if (state.name === "signed-out") {
        sendOn();
        return;
      }
      renderState(el.loadMoreState, state, {
        support,
        requestId: state.name === "unexpected" ? requestIdOf(error) : null,
      });
      live.announce(state.message);
    } finally {
      busy = false;
      el.loadMoreButton.removeAttribute("aria-disabled");
      el.loadMoreButton.textContent = t("bookings.loadMore");
    }
  };
  const onLoadMoreClick = () => {
    onLoadMore().catch(report);
  };
  el.loadMoreButton.textContent = t("bookings.loadMore");
  el.loadMoreButton.addEventListener("click", onLoadMoreClick);

  const done = (async () => {
    if (!session || config?.features?.customerAccounts === false) {
      sendOn();
      return;
    }
    await load();
  })().catch(report);

  return {
    done,
    async details() {
      while (detailWorkers.size > 0) {
        await Promise.all(Array.from(detailWorkers));
      }
    },
    destroy() {
      destroyed = true;
      detailQueue.length = 0;
      for (const controller of controllers) {
        controller.abort();
      }
      controllers.clear();
      el.loadMoreButton.removeEventListener("click", onLoadMoreClick);
      live.clear();
    },
  };
}

document.documentElement.dataset.js = "on";

boot().then((context) => {
  try {
    start(
      /** @type {{ config: StorefrontConfig, client: PageClient, session: SessionInfo | null }} */ (
        /** @type {unknown} */ (context)
      ),
    );
  } catch (error) {
    report(error);
  }
});
