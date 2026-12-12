// The OTA admin of an OTA on Velexis supply names no supplier (X-063 step 2; multi-supplier plan §4.7, §4.15 and §9.3,
// plan key OS-17; ADR-0030 items 3, 6 and 21): a crawl of the whole console, in the `ota-admin` project, so the
// journey needs `E2E_WITH_OTA=1` (the e2e workflow sets it).
//
//   the owner opens the console from the portal → every menu entry, then every link inside the console, each page once
//   and at most CRAWL_PAGE_LIMIT pages → on each booking's page every dialog opened and closed again → each page's
//   title and rendered text, and each dialog's, hold no supplier word (support/supplier-words.ts) and show no error
//
// The OTA. A new owner's OTA (`newOwnerWithActiveOta`): its test connection is on an office of the Velexis test pool,
// so Velexis supplies it, the console hides the Amadeus tools (OAD-024) and answers in neutral words (OBE-152, OBE-158,
// FIX-W84-CONSOLE). Three bookings through the OTA API as its storefront edge (`EdgeApi`, the airline card switched on
// first; no Stripe): one ticketed, one the airline left without tickets (the stub's `ticketing-failed`: manual review,
// so the page offers "Issue tickets"), and one whose answer was lost (the stub's `server-error`: pending, reconciling).
// Their payments carry the airline's card fee events, whose payloads the booking's Payments tab shows as JSON text,
// member names included (OBE-219 made those names neutral), each in a closed disclosure (`JsonView`) that the crawl
// opens before it reads the page.
//
// The words. The stack's supplier names, office ids and supplier hosts (`supplierWords`), and the run's own: the
// supplier's order ids and its own record locators of the OTA's bookings (`readSupplierReferences`), which an OTA on
// Velexis supply never sees (it sees the airline's records only, OBE-154's rule). The rendered text is what the page
// shows (`innerText` of the body, with the title): never the page's scripts, whose payloads carry the contract's
// Amadeus-named members (plan §9.3).
//
// The crawl. Links are followed inside the OTA admin only (never to the portal, the storefront or a sign-out), each
// address (path and query) once, the menu entries first. A page shows an error when its answer is not 2xx or when an
// alert is in its main area (the console's error state, routes.md §1: a heading, the message and the request id); a
// dialog when an alert is in it. Every crawl step stops taking new pages after STEP_PAGES_BUDGET_MS, so each keeps
// Playwright's default 30 s, and the last step checks that the crawl ended: every menu entry visited, every page found
// visited (or the page limit reached), and the dialogs of every booking opened.
//
// Positive control (step 5). The same check on the fixture OTA with its own Amadeus test connection (X-055,
// `newOwnerWithOwnTestConnection`, which this task leaves as it is) finds supplier words on the pages of its menu: the
// check can fail. pnr-import.e2e.ts runs on that OTA unchanged.
//
// A hit, on this OTA, is a finding for the lead, never an exception added here (X-063's note of 2026-12-10 and the
// owner's answer 6 of 2026-12-10).
import { writeFileSync } from "node:fs";
import { type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { addSessionCookies, expect, newAccountContext, test, uniqueTestIp } from "../../support/fixtures";
import { uniqueEmail } from "../../support/mailpit";
import {
  bookAirlineCardTrip,
  bookLostAirlineCardTrip,
  EdgeApi,
  newOwnerWithActiveOta,
  newOwnerWithOwnTestConnection,
  openConsoleFromPortal,
  switchAirlineCardOn,
  type OwnedOta,
  type SeededBooking,
} from "../../support/ota";
import { stack } from "../../support/seed";
import { OTA_ADMIN_URL } from "../../support/stack";
import {
  formatHits,
  readSupplierReferences,
  supplierHitsIn,
  supplierWords,
  type SupplierHit,
  type SupplierWords,
} from "../../support/supplier-words";

/** The most pages one crawl visits (the fixed count of step 2): every page of this OTA's console fits well within. */
const CRAWL_PAGE_LIMIT = 150;
/** The crawl's steps: each takes pages from the queue until its budget is spent, so the crawl has room to end. */
const CRAWL_STEPS = 12;
/** After this long a step takes no new page: one more page with its dialogs still ends within the step's 30 s. */
const STEP_PAGES_BUDGET_MS = 15_000;

/** The OTA admin's title of a page ends so (`%s · Velexis OTA admin`, src/app/layout.tsx). */
const ADMIN_TITLE = /· Velexis OTA admin$/;

/** Paths the crawl never follows: the session's routes, the sign-in hand-off, the signed-out page, health. */
const NOT_FOLLOWED = /^\/(?:auth|sso|signed-out|health)(?:\/|$)/;

/** A booking's page: `/bookings/bkg_…`, whatever its tab. */
const BOOKING_PAGE = /^\/bookings\/(bkg_[0-9A-HJKMNP-TV-Z]{26})$/;

/** What the crawl saw of one page or one dialog. */
interface Seen {
  /** The address (path and query), or the booking page's address and the dialog's trigger. */
  readonly where: string;
  readonly title: string;
  readonly status: number;
  readonly hits: readonly SupplierHit[];
  /** Why the page or dialog shows an error; `undefined` when it does not. */
  readonly error: string | undefined;
}

/** One crawl of an OTA's console: its queue, what it saw, and the dialogs it opened, per booking. */
class Crawl {
  readonly queue: string[] = [];
  readonly queued = new Set<string>();
  readonly pages: Seen[] = [];
  readonly dialogs: Seen[] = [];
  readonly openedDialogs = new Map<string, Set<string>>();
  /** The closed disclosures (`<details>`) the crawl opened to read them, by address. */
  readonly openedDisclosures = new Map<string, number>();

  /** `followLinks: false` visits the queued pages only (the positive control's menu). */
  constructor(
    private readonly page: Page,
    private readonly words: SupplierWords,
    private readonly followLinks = true,
  ) {}

  /** Queues `href` when it is an address of the OTA admin the crawl follows and has not queued yet. */
  enqueue(href: string): void {
    let url: URL;
    try {
      url = new URL(href, OTA_ADMIN_URL);
    } catch {
      return;
    }
    if (url.origin !== OTA_ADMIN_URL || NOT_FOLLOWED.test(url.pathname)) {
      return;
    }
    const address = `${url.pathname}${url.search}`;
    if (!this.queued.has(address)) {
      this.queued.add(address);
      this.queue.push(address);
    }
  }

  /**
   * Visits queued pages until the queue is empty, the page limit is reached or `budgetMs` is spent (at least one page,
   * when one is queued).
   */
  async step(budgetMs: number): Promise<Seen[]> {
    const started = Date.now();
    const seen: Seen[] = [];
    for (
      let visits = 0;
      this.queue.length > 0 &&
      this.pages.length < CRAWL_PAGE_LIMIT &&
      (visits === 0 || Date.now() - started < budgetMs);
      visits += 1
    ) {
      const address = this.queue.shift() ?? "";
      const page = await this.visit(address);
      seen.push(page, ...(await this.openDialogs(address)));
    }
    return seen;
  }

  /**
   * Opens `address`, reads its title and rendered text with every disclosure open, and queues its links. A closed
   * `<details>` hides its content from the rendered text (a payment event's payload, which the booking's Payments tab
   * shows as JSON with its member names, `JsonView`; a filter's menu), so each is opened first and closed again after
   * the reading: opening one sends nothing.
   */
  private async visit(address: string): Promise<Seen> {
    const response = await this.page.goto(address);
    await this.page.waitForLoadState("networkidle");
    await expect(this.page).toHaveTitle(ADMIN_TITLE);
    const status = response?.status() ?? 0;
    const title = await this.page.title();
    const disclosures = await this.page.locator("body details:not([open])").evaluateAll((all) =>
      all.map((details) => {
        (details as HTMLDetailsElement).open = true;
        details.setAttribute("data-x063-opened", "");
        return true;
      }),
    );
    this.openedDisclosures.set(address, disclosures.length);
    const text = await this.page.locator("body").innerText();
    const alerts = await alertTexts(this.page.getByRole("main"));
    const seen: Seen = {
      where: address,
      title,
      status,
      hits: supplierHitsIn(`${title}\n${text}`, address, this.words),
      error:
        status < 200 || status >= 300
          ? `answered ${status}`
          : alerts.length > 0
            ? `shows the alert "${alerts.join(" / ")}"`
            : undefined,
    };
    this.pages.push(seen);
    // A redirect lands elsewhere: that address counts as visited too.
    const landed = new URL(this.page.url());
    this.queued.add(`${landed.pathname}${landed.search}`);
    if (!this.followLinks) {
      await this.closeDisclosures();
      return seen;
    }
    const links = await this.page
      .locator("a[href]")
      .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
    for (const href of links) {
      this.enqueue(href);
    }
    await this.closeDisclosures();
    return seen;
  }

  /** Closes the disclosures `visit` opened, so the page is as it was for its dialogs. */
  private async closeDisclosures(): Promise<void> {
    await this.page.locator("[data-x063-opened]").evaluateAll((all) => {
      for (const details of all) {
        (details as HTMLDetailsElement).open = false;
        details.removeAttribute("data-x063-opened");
      }
    });
  }

  /**
   * On a booking's page, opens each dialog of its main area that this booking's pages have not opened yet (by its
   * trigger's name), reads its rendered text, and closes it again with Escape: nothing is sent.
   */
  private async openDialogs(address: string): Promise<Seen[]> {
    const bookingId = BOOKING_PAGE.exec(new URL(address, OTA_ADMIN_URL).pathname)?.[1];
    if (bookingId === undefined) {
      return [];
    }
    const opened = this.openedDialogs.get(bookingId) ?? new Set<string>();
    this.openedDialogs.set(bookingId, opened);
    const triggers = this.page.getByRole("main").locator('[aria-haspopup="dialog"]');
    const seen: Seen[] = [];
    for (let index = 0; index < (await triggers.count()); index += 1) {
      const trigger = triggers.nth(index);
      const name = ((await trigger.innerText()) || ((await trigger.getAttribute("aria-label")) ?? "")).trim();
      if (opened.has(name) || !(await trigger.isVisible()) || !(await trigger.isEnabled())) {
        continue;
      }
      opened.add(name);
      await trigger.click();
      const dialog = this.page.getByRole("dialog").or(this.page.getByRole("alertdialog"));
      await expect(dialog).toBeVisible();
      await this.page.waitForLoadState("networkidle");
      const text = await dialog.innerText();
      const alerts = await alertTexts(dialog);
      const where = `${address} dialog "${name}"`;
      const dialogSeen: Seen = {
        where,
        title: name,
        status: 200,
        hits: supplierHitsIn(text, where, this.words),
        error: alerts.length > 0 ? `shows the alert "${alerts.join(" / ")}"` : undefined,
      };
      this.dialogs.push(dialogSeen);
      seen.push(dialogSeen);
      await this.page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    return seen;
  }
}

/** The texts of the visible alerts in `scope` (the console's error state, a dialog's refusal). */
async function alertTexts(scope: Locator): Promise<string[]> {
  const alerts = scope.getByRole("alert");
  const texts: string[] = [];
  for (let index = 0; index < (await alerts.count()); index += 1) {
    const alert = alerts.nth(index);
    const text = (await alert.innerText()).replace(/\s+/g, " ").trim();
    if ((await alert.isVisible()) && text !== "") {
      texts.push(text);
    }
  }
  return texts;
}

/** The hits and the errors of `seen`, as one message for a failed assertion. */
function findingsOf(seen: readonly Seen[]): { hits: SupplierHit[]; errors: string[] } {
  return {
    hits: seen.flatMap((entry) => entry.hits),
    errors: seen.flatMap((entry) => (entry.error === undefined ? [] : [`${entry.where} ${entry.error}`])),
  };
}

/** The menu entries of the console's navigation on the page it is on (components/console-nav.tsx). */
async function menuEntries(page: Page): Promise<string[]> {
  const menu = page.getByRole("navigation", { name: "Console" });
  await expect(menu.getByRole("link").first()).toBeVisible();
  return await menu
    .getByRole("link")
    .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
}

/** The owner's browser on the OTA admin of `owned`, signed in to the portal (its console opened by the first step). */
async function ownerContext(
  browser: Browser,
  owned: OwnedOta,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newAccountContext(browser, owned.owner.account, OTA_ADMIN_URL);
  await addSessionCookies(context, "portal", owned.session);
  return { context, page: await context.newPage() };
}

/** Fails at once, naming the reason, when the stack runs without the OTA (E2E_WITH_OTA=1). */
function requireOtaStack(): void {
  if (!stack().settings.E2E_WITH_OTA) {
    throw new Error(
      "no-supplier-crawl.e2e.ts needs the OTA backend and the OTA admin: run it with E2E_WITH_OTA=1 (the Amadeus " +
        "stub, the OTA worker, API and admin)",
    );
  }
}

test.describe("the OTA admin of an OTA on Velexis supply names no supplier", () => {
  test.describe.configure({ mode: "serial" });

  let owned: OwnedOta;
  let bookings: SeededBooking[] = [];
  let lostBookingId = "";
  let context: BrowserContext;
  let page: Page;
  let crawl: Crawl;
  let menu: string[] = [];

  test.beforeAll(async ({ browser }) => {
    requireOtaStack();
    // Budget: a sign-up with its verification e-mail (up to 15 s), the OTA's set-up on the OTA worker (about 2 s
    // locally; PF-11 allows a minute) and three bookings through the OTA API and the stub (a second or two each).
    test.setTimeout(120_000);
    owned = await newOwnerWithActiveOta("Vera Velexis", "nsc");
    await switchAirlineCardOn(owned.schema);
    const edge = new EdgeApi(owned.storefrontHost, uniqueTestIp());
    bookings = [
      await bookAirlineCardTrip(edge, {
        daysAhead: 63,
        traveller: { firstName: "Tess", lastName: "Ticketed", dateOfBirth: "1984-03-14", gender: "FEMALE" },
        email: uniqueEmail("x063-ticketed"),
      }),
      await bookAirlineCardTrip(edge, {
        daysAhead: 64,
        traveller: { firstName: "Mats", lastName: "Review", dateOfBirth: "1977-08-02", gender: "MALE" },
        email: uniqueEmail("x063-review"),
        completionScenario: "ticketing-failed",
      }),
    ];
    lostBookingId = (
      await bookLostAirlineCardTrip(edge, {
        daysAhead: 65,
        traveller: { firstName: "Lena", lastName: "Lost", dateOfBirth: "1990-11-30", gender: "FEMALE" },
        email: uniqueEmail("x063-lost"),
      })
    ).bookingId;
    ({ context, page } = await ownerContext(browser, owned));
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("the owner opens the console of the OTA on Velexis supply from the portal [X-063 AC1]", async () => {
    await openConsoleFromPortal(page, owned.ota.id);
    // The supplier's own references of the bookings are words too: the console shows the airline's only.
    const references = await readSupplierReferences(owned.schema);
    expect(references.length).toBeGreaterThan(0);
    crawl = new Crawl(page, supplierWords(references));
    await page.goto("/");
    await expect(page).toHaveTitle(ADMIN_TITLE);
    menu = await menuEntries(page);
    // The console's areas without the Amadeus tools (OAD-024): an OTA on Velexis supply has none of them.
    expect(menu.length).toBeGreaterThanOrEqual(10);
    for (const tool of ["/pnr", "/queues", "/shopping", "/supplier-log"]) {
      expect(menu.map((href) => new URL(href).pathname)).not.toContain(tool);
    }
    for (const href of menu) {
      crawl.enqueue(href);
    }
  });

  for (let step = 1; step <= CRAWL_STEPS; step += 1) {
    test(`crawl step ${step} of ${CRAWL_STEPS}: the next pages and their dialogs name no supplier and show no error [X-063 AC1]`, async () => {
      const seen = await crawl.step(STEP_PAGES_BUDGET_MS);
      const { hits, errors } = findingsOf(seen);
      expect(hits, formatHits(hits)).toEqual([]);
      expect(errors).toEqual([]);
    });
  }

  test("the crawl ended: every menu entry, every page found and the dialogs of every booking [X-063 AC1]", async () => {
    const visited = new Set(crawl.pages.map((entry) => entry.where));
    for (const href of menu) {
      const url = new URL(href);
      expect(visited, `the menu entry ${url.pathname}`).toContain(`${url.pathname}${url.search}`);
    }
    // Every page the crawl found was visited, unless the fixed count stopped it first.
    if (crawl.pages.length < CRAWL_PAGE_LIMIT) {
      expect(crawl.queue).toEqual([]);
    }
    test.info().annotations.push({
      type: "crawl",
      description:
        `${crawl.pages.length} pages and ${crawl.dialogs.length} dialogs; ` +
        `${[...crawl.openedDisclosures.values()].reduce((sum, count) => sum + count, 0)} disclosures opened; ` +
        `${crawl.queue.length} left`,
    });
    // Every booking's page was crawled, and its dialogs opened: the ticketed booking's and the one in manual review
    // offer at least one each (cancel, issue); the pending one may offer none.
    for (const booking of bookings) {
      expect([...visited].some((where) => where.startsWith(`/bookings/${booking.bookingId}`))).toBe(true);
      expect(crawl.openedDialogs.get(booking.bookingId)?.size ?? 0, booking.reference).toBeGreaterThan(0);
    }
    expect([...visited].some((where) => where.startsWith(`/bookings/${lostBookingId}`))).toBe(true);
    // The payloads of the payment events (JSON text with its member names, in closed disclosures) were read: the
    // ticketed booking's Payments tab opened at least one disclosure.
    const ticketed = bookings[0]?.bookingId ?? "";
    expect(
      [...crawl.openedDisclosures].some(
        ([where, count]) =>
          where.startsWith(`/bookings/${ticketed}`) && where.includes("tab=payments") && count > 0,
      ),
      "the ticketed booking's Payments tab with its payloads opened",
    ).toBe(true);
    // What the crawl saw, kept with the test's results (test-results/…/crawl.json): each page's address, title and
    // status, each dialog, and what was left.
    const summary = test.info().outputPath("crawl.json");
    writeFileSync(
      summary,
      JSON.stringify(
        {
          pages: crawl.pages.map(({ where, title, status }) => ({ where, title, status })),
          dialogs: crawl.dialogs.map(({ where }) => where),
          disclosures: Object.fromEntries(crawl.openedDisclosures),
          left: crawl.queue,
        },
        null,
        2,
      ),
    );
    await test.info().attach("crawl.json", { contentType: "application/json", path: summary });
  });
});

test.describe("positive control: the crawl of the fixture OTA with its own Amadeus connection finds the supplier", () => {
  test.describe.configure({ mode: "serial" });

  let owned: OwnedOta;
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    requireOtaStack();
    // Budget: as above, and the own credentials applied as the platform worker applies them (X-055).
    test.setTimeout(120_000);
    owned = await newOwnerWithOwnTestConnection("Otto Own", "nsp");
    ({ context, page } = await ownerContext(browser, owned));
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("the pages of its menu name the supplier, so the check can fail [X-063 AC2]", async () => {
    await openConsoleFromPortal(page, owned.ota.id);
    const crawl = new Crawl(page, supplierWords([owned.connection.officeId]), false);
    await page.goto("/");
    await expect(page).toHaveTitle(ADMIN_TITLE);
    const menu = await menuEntries(page);
    // An OTA with its own Amadeus connection has the Amadeus tools (OAD-024).
    expect(menu.map((href) => new URL(href).pathname)).toEqual(
      expect.arrayContaining(["/pnr", "/supplier-log"]),
    );
    for (const href of menu) {
      crawl.enqueue(href);
    }
    // The menu's pages only (no link followed further), until the check has found the supplier.
    const seen: Seen[] = [];
    while (crawl.queue.length > 0 && findingsOf(seen).hits.length === 0) {
      seen.push(...(await crawl.step(0)));
    }
    const { hits } = findingsOf(seen);
    test.info().annotations.push({ type: "positive control", description: formatHits(hits) });
    writeFileSync(test.info().outputPath("positive-control.txt"), `${formatHits(hits)}\n`);
    expect(hits.length).toBeGreaterThan(0);
  });
});
