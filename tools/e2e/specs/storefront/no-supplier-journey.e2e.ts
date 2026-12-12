// The storefront, e-mails and PDFs of an OTA on Velexis supply name no supplier (X-063 steps 3 and 4; multi-supplier
// plan §4.7, §4.15 and §9.3, plan key OS-17; ADR-0030 items 3, 6 and 21), in the `storefront` project: the production
// build in `vite preview`, its `/api/*` requests sent to the OTA API as the journey OTA's storefront edge.
//
//   the owner turns self-service cancellation on in the OTA admin → sign up and confirm the e-mail address → search →
//   offer → price, its "Changes and refunds" opened (flights.getFareRules) → checkout → the airline-card page, paid as
//   checkout-airline-card.e2e.ts pays (the stub's test card) → the confirmation with the ticket → the booking page, its
//   fare rules and its documents downloaded → My bookings → the cancellation, with the refund preview → every e-mail
//   of the journey and every PDF (attached or downloaded)
//
// The OTA. A new owner's OTA (`newOwnerWithActiveOta`): its test connection is on an office of the Velexis test pool,
// so Velexis supplies its offers and bookings. No preview serves its host, so the storefront context sends the preview
// pages' `/api/*` requests to the OTA API as that OTA's storefront edge (`serveStorefrontOf` of support/ota.ts), as
// Caddy does in front of the OTA's host; the storefront guards of OFE-008 watch that context (CSP, first-party
// requests, readable cookies, axe) and are checked after every step. The airline card is switched on for its test
// storefront (`switchAirlineCardOn`, the OTA admin's switch, as sso-bookings.e2e.ts does) and self-service
// cancellation by its owner in the OTA admin (Storefront settings, Features): a new OTA has both off, and the demo
// OTA's helpers (`enableAirlineCard`, `enableSelfServiceCancellation`) switch the demo OTA only. The owner's console is
// a context of its own.
//
// What is searched (support/supplier-words.ts): the title and rendered text of every page the journey shows (and of
// each dialog and disclosure it opens), the string values of the body of every OTA API answer the pages receive (never
// the member names, which the contract keeps: plan §9.3), the subject, text and HTML of every e-mail to the journey's
// address in Mailpit, and the text of every PDF attached to them or downloaded from the booking page (support/
// pdf-text.ts). The words are the stack's supplier names, office ids and supplier hosts and, once the OTA has a
// booking, the supplier's order id and own record locators of it (`readSupplierReferences`). Each step checks what it
// collected; the last ones check the e-mails and PDFs and that every answer was read.
//
// A hit is a finding for the lead, never an exception added here (X-063's note of 2026-12-10 and the owner's answer 6
// of 2026-12-10): `FareRuleSet.raw` (the fare rules' notes) in particular, which the price and booking pages show.
//
// The steps are tests in order (`mode: "serial"`), each within Playwright's default 30 s.
import { readFileSync, writeFileSync } from "node:fs";
import { type APIResponse, type BrowserContext, type Locator, type Page, type Route } from "@playwright/test";
import { mailpitApiUrl } from "@velexis/testing/mailpit";
import { addSessionCookies, newAccountContext, uniqueTestIp } from "../../support/fixtures";
import { mailpit, uniqueEmail, waitForEmail, waitForLink, type MailpitMessage } from "../../support/mailpit";
import {
  departureDate,
  dropStorefrontCache,
  newOwnerWithActiveOta,
  openConsoleFromPortal,
  serveStorefrontOf,
  switchAirlineCardOn,
  type OwnedOta,
  type RoutedContext,
} from "../../support/ota";
import { isPdf, pdfText } from "../../support/pdf-text";
import { newPassword, stack } from "../../support/seed";
import { OTA_ADMIN_URL, STOREFRONT_URL } from "../../support/stack";
import { expect, StorefrontGuards, test } from "../../support/storefront-guards";
import {
  formatHits,
  readSupplierReferences,
  supplierHitsIn,
  supplierHitsInBody,
  supplierWords,
  type SupplierHit,
  type SupplierWords,
} from "../../support/supplier-words";

test.describe.configure({ mode: "serial" });

/** The departure of the journey's search, days from today: a date of its own. */
const DAYS_AHEAD = 66;
/** The customer and traveller of the journey: synthetic, with a password made for this run. */
const CUSTOMER = Object.freeze({ firstName: "Nora", lastName: "Neutraltest", dateOfBirth: "1988-06-21" });
/** The stub's card that Flight Create Orders accepts (any valid VISA number), as checkout-airline-card.e2e.ts types. */
const CARD = Object.freeze({
  holderName: "Nora Q Neutraltest",
  number: "4111 1111 1111 1111",
  expiryMonth: "11",
  expiryYear: String(new Date().getUTCFullYear() + 3),
  securityCode: "853",
});
/** The Pay button once the airline's card fee is quoted: "Pay €412.30". */
const PAY_BUTTON = /^Pay €[\d,]+\.\d{2}$/;
/** A money amount as the storefront shows it (EUR, the OTA's currency): "€121.20". */
const EURO = /€[\d,]+\.\d{2}/;
/** How long the e-mails of the booking and of the cancellation may take: the outbox, the worker, the itinerary PDF. */
const BOOKING_EMAIL_WAIT_MS = 25_000;
/** How long the booking's documents may take to be ready for download (the worker renders them). */
const DOCUMENTS_WAIT_MS = 20_000;

/** An OTA API answer the journey's pages received: where, and its body (a PDF's text for a PDF; `undefined`: none). */
interface Answer {
  readonly where: string;
  readonly body: string | undefined;
}

let owned: OwnedOta;
let admin: BrowserContext;
let consolePage: Page;
let storefront: BrowserContext;
let shop: Page;
let guards: StorefrontGuards;
const email = uniqueEmail("x063-journey");
const password = newPassword();
/** The texts the journey collected (title and rendered text of each page, dialog and disclosure), by where. */
const texts: { where: string; text: string }[] = [];
/** The OTA API answers of the storefront context, read where the route hands them to the pages (`recordingAnswers`). */
const answers: Promise<Answer>[] = [];
/** The PDFs the journey received: downloaded from the booking page, attached to the e-mails. */
const pdfs: { where: string; bytes: Buffer }[] = [];
/** How many texts and answers the steps have checked already. */
let checkedTexts = 0;
let checkedAnswers = 0;
let bookingId = "";
let reference = "";

/** The stack's supplier words and the supplier's own references of the OTA's bookings so far. */
async function wordsNow(): Promise<SupplierWords> {
  return supplierWords(await readSupplierReferences(owned.schema));
}

/** Keeps the title and rendered text of `page` (or of `scope` on it) for the step's check. */
async function collect(page: Page, where: string, scope?: Locator): Promise<void> {
  const text =
    scope === undefined
      ? `${await page.title()}\n${await page.locator("body").innerText()}`
      : await scope.innerText();
  texts.push({ where, text });
}

/**
 * The storefront context as `serveStorefrontOf` routes it, reading the body of each OTA API answer it hands to the
 * pages (a PDF's text for a PDF). The answer is read where the route fulfils the page's request, from the OTA
 * API's buffered answer: a listener of the context's responses loses the body of an answer the page navigates away
 * from at once (the price, the checkout, the payment and the completion), so it would leave exactly those unread.
 */
function recordingAnswers(context: BrowserContext): RoutedContext {
  return {
    route: async (url, handler, options) =>
      await context.route(
        url,
        async (route, request) => {
          const where = `${request.method()} ${new URL(request.url()).pathname}`;
          const recorded = new Proxy(route, {
            get(target, property) {
              if (property === "fulfill") {
                return async (fulfilled: Parameters<Route["fulfill"]>[0] = {}) => {
                  // Read before the page gets it: the body is the OTA API's, kept until the answer is read.
                  const answer = answerOf(where, fulfilled.response, fulfilled.body);
                  answers.push(answer);
                  await answer.catch(() => undefined);
                  await target.fulfill(fulfilled);
                };
              }
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
            },
          });
          await handler(recorded, request);
        },
        options,
      ),
  };
}

/** The answer a route fulfils a page's request with: its body as text, a PDF's text for a PDF. */
async function answerOf(
  where: string,
  response: APIResponse | undefined,
  body: string | Buffer | undefined,
): Promise<Answer> {
  if (body !== undefined) {
    return { where, body: typeof body === "string" ? body : body.toString("utf8") };
  }
  if (response === undefined) {
    return { where, body: undefined };
  }
  if ((response.headers()["content-type"] ?? "").includes("application/pdf")) {
    return { where: `${where} (PDF)`, body: pdfText(await response.body()) };
  }
  return { where, body: await response.text() };
}

/** The supplier words in what the steps collected since the last check: page texts and API answers. */
async function newHits(): Promise<SupplierHit[]> {
  const words = await wordsNow();
  const newTexts = texts.slice(checkedTexts);
  checkedTexts = texts.length;
  const newAnswers = await Promise.all(answers.slice(checkedAnswers));
  checkedAnswers = newAnswers.length + checkedAnswers;
  return [
    ...newTexts.flatMap(({ where, text }) => supplierHitsIn(text, where, words)),
    ...newAnswers.flatMap(({ where, body }) =>
      body === undefined ? [] : supplierHitsInBody(body, where, words),
    ),
  ];
}

/** The results page address of a one-way search from Madrid to Paris (docs/pages.md §3). */
function searchAddress(): string {
  const query = new URLSearchParams({
    trip: "oneway",
    from: "MAD",
    to: "PAR",
    depart: departureDate(DAYS_AHEAD),
    adults: "1",
    children: "0",
    infants: "0",
    cabin: "ECONOMY",
  });
  return `/search.html?${query.toString()}`;
}

/** Opens the "Changes and refunds" disclosure of the page (and the airline's full fare rules in it, when shown). */
async function openFareRules(page: Page, where: string): Promise<void> {
  const disclosure = page.locator("details[data-fare-rules]");
  await disclosure.locator("summary").first().click();
  await expect(disclosure).toHaveAttribute("open", "");
  await expect(disclosure.locator("[data-rules-loading]")).toBeHidden();
  const notes = disclosure.locator("details[data-rules-notes]");
  if (await notes.isVisible()) {
    await notes.locator("summary").click();
    await expect(notes).toHaveAttribute("open", "");
  }
  await collect(page, `${where} "Changes and refunds"`, disclosure);
}

/** The five card inputs of the airline-card page, by their labels. */
function cardInputs(page: Page) {
  const form = page.getByRole("form", { name: "Your card", exact: true });
  return [
    form.getByRole("textbox", { name: "Name on the card" }),
    form.getByRole("textbox", { name: "Card number" }),
    form.getByRole("textbox", { name: "Month (MM)" }),
    form.getByRole("textbox", { name: "Year (YYYY)" }),
    form.getByRole("textbox", { name: "Security code" }),
  ] as const;
}

/** A Mailpit part (an attachment) of message `id`, as its bytes. */
async function mailpitPart(id: string, partId: string): Promise<Buffer> {
  const configured = new URL(mailpitApiUrl());
  const headers: Record<string, string> = {};
  if (configured.username !== "") {
    const user = decodeURIComponent(configured.username);
    const secret = decodeURIComponent(configured.password);
    headers["authorization"] = `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`;
  }
  const url = new URL(
    `api/v1/message/${encodeURIComponent(id)}/part/${encodeURIComponent(partId)}`,
    `${mailpit().apiUrl}/`,
  );
  const answer = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  expect(answer.status, `the part ${partId} of the e-mail ${id}`).toBe(200);
  return Buffer.from(await answer.arrayBuffer());
}

test.beforeAll(async ({ browser }) => {
  if (!stack().settings.E2E_WITH_OTA) {
    throw new Error(
      "no-supplier-journey.e2e.ts needs the OTA backend, the OTA admin and the storefront previews: run it with " +
        "E2E_WITH_OTA=1 (the Amadeus stub, the OTA worker, API and admin)",
    );
  }
  // Budget: a sign-up with its verification e-mail (up to 15 s) and the OTA's set-up on the OTA worker (about 2 s
  // locally; PF-11 allows a minute).
  test.setTimeout(120_000);
  owned = await newOwnerWithActiveOta("Jana Journey", "nsj");
  await switchAirlineCardOn(owned.schema);
  await dropStorefrontCache(owned.ota.id);

  admin = await newAccountContext(browser, owned.owner.account, OTA_ADMIN_URL);
  await addSessionCookies(admin, "portal", owned.session);
  consolePage = await admin.newPage();

  // A traveller's browser on the OTA's storefront: an end-user IP of its own, the guards before its first page.
  storefront = await browser.newContext({
    baseURL: STOREFRONT_URL,
    extraHTTPHeaders: { "X-Forwarded-For": uniqueTestIp() },
  });
  guards = await StorefrontGuards.install(storefront);
  await serveStorefrontOf(recordingAnswers(storefront), owned.storefrontHost);
  shop = await storefront.newPage();
});

test.afterEach(async () => {
  // The storefront guards of every step: CSP, first-party requests, readable cookies, axe on the page it ended on.
  await guards.finish(shop);
  // What the step collected names no supplier.
  const hits = await newHits();
  expect(hits, formatHits(hits)).toEqual([]);
});

test.afterAll(async () => {
  await admin?.close();
  await storefront?.close();
});

test("the owner turns self-service cancellation on in the OTA admin [X-063 AC1]", async () => {
  await openConsoleFromPortal(consolePage, owned.ota.id);
  await consolePage.goto("/settings/storefront?tab=features");
  await expect(consolePage.getByRole("tab", { name: "Features and search", selected: true })).toBeVisible();
  const features = consolePage.getByRole("main").getByRole("form", { name: "Features", exact: true });
  const selfService = features.getByRole("checkbox", { name: /^Self-service cancellation/ });
  await expect(selfService).not.toBeChecked();
  await selfService.check();
  await features.getByRole("button", { name: "Save features" }).click();
  await expect(features.getByRole("status")).toContainText("Saved.");
  await expect(selfService).toBeChecked();
});

test("signs up on the storefront and confirms the e-mail address through Mailpit [X-063 AC1]", async () => {
  await shop.goto("/account/sign-up.html");
  await expect(shop.getByRole("heading", { level: 1, name: "Create an account" })).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/account/sign-up.html");
  const form = shop.getByRole("main").locator("form");
  await form.getByRole("textbox", { name: "First name" }).fill(CUSTOMER.firstName);
  await form.getByRole("textbox", { name: "Last name" }).fill(CUSTOMER.lastName);
  await form.getByRole("textbox", { name: "E-mail address" }).fill(email);
  await form.getByLabel("Password", { exact: true }).fill(password);
  await form.getByRole("checkbox", { name: /^I accept the terms and conditions/ }).check();
  await form.getByRole("button", { name: "Create account" }).click();
  await shop.waitForURL(/\/account\/$/);
  await expect(shop.getByRole("navigation", { name: "Main" })).toContainText(`Hi, ${CUSTOMER.firstName}`);
  await collect(shop, "/account/");

  // The link names the OTA's storefront host, which the preview stands in for: its path and query open here.
  const link = await waitForLink({ to: email, path: "/account/verify.html" });
  await shop.goto(`${link.pathname}${link.search}`);
  await expect(shop.getByRole("heading", { level: 2, name: `${email} is confirmed` })).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/account/verify.html");
});

test("searches, opens an offer and prices it, with the fare rules opened [X-063 AC1]", async () => {
  await shop.goto(searchAddress());
  await shop.waitForURL(/[?&]search=srch_/);
  const select = shop.getByRole("link", { name: /^Select this flight for / });
  await expect(select.first()).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/search.html");

  await select.first().click();
  await shop.waitForURL(/\/offer\.html\?offer=off_/);
  const keepFare = shop.getByRole("button", { name: "Continue with this fare" });
  await expect(keepFare).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/offer.html");

  await keepFare.click();
  await shop.waitForURL(/\/price\.html\?priced=prc_/);
  await expect(shop.getByRole("heading", { level: 1, name: "Your price" })).toBeVisible();
  await expect(shop.getByRole("button", { name: "Continue to checkout" })).toBeEnabled();
  // flights.getFareRules: the airline's rules in "Changes and refunds", its full fare rules (FareRuleSet.raw's notes)
  // in the disclosure inside it.
  await openFareRules(shop, "/price.html");
  await guards.checkA11y(shop);
  await collect(shop, "/price.html");
});

test("checks out as the signed-in customer and opens the airline-card page [X-063 AC1]", async () => {
  await shop.getByRole("button", { name: "Continue to checkout" }).click();
  await shop.waitForURL(/\/checkout\.html\?id=chk_/);
  const travellers = shop.getByRole("region", { name: "Travellers" });
  const traveller = travellers.getByRole("group", { name: "Traveller 1: Adult" });
  await expect(traveller).toBeVisible();
  await guards.checkA11y(shop);
  await traveller.getByRole("textbox", { name: "First and middle names" }).fill(CUSTOMER.firstName);
  await traveller.getByRole("textbox", { name: "Last name" }).fill(CUSTOMER.lastName);
  await traveller.getByRole("textbox", { name: "Date of birth" }).fill(CUSTOMER.dateOfBirth);
  await traveller.getByRole("combobox", { name: "Gender, as in the travel document" }).selectOption("FEMALE");
  await collect(shop, "/checkout.html travellers");
  await travellers.getByRole("button", { name: "Continue", exact: true }).click();

  const contacts = shop.getByRole("region", { name: "Contact details" });
  await expect(contacts.getByRole("textbox", { name: "First name" })).toHaveValue(CUSTOMER.firstName);
  await contacts.getByRole("textbox", { name: "E-mail address" }).fill(email);
  await contacts.getByRole("textbox", { name: "Country calling code" }).fill("34");
  await contacts.getByRole("textbox", { name: "Mobile phone number" }).fill("600000000");
  await collect(shop, "/checkout.html contacts");
  await contacts.getByRole("button", { name: "Continue", exact: true }).click();

  const extras = shop.getByRole("region", { name: "Extras and special requests" });
  await expect(extras.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
  await collect(shop, "/checkout.html extras");
  await extras.getByRole("button", { name: "Continue", exact: true }).click();

  // The payment step lists the card the airline charges alone on this stack (no Stripe), with the airline's notice.
  const payment = shop.getByRole("region", { name: "Payment", exact: true });
  await expect(payment.getByRole("heading", { level: 2, name: "Payment" })).toBeVisible();
  await expect(payment.getByRole("group", { name: "How do you want to pay?" })).toContainText(
    "Card, charged by the airline",
  );
  await guards.checkA11y(shop);
  await collect(shop, "/checkout.html payment");
  await payment.getByRole("checkbox", { name: /^I accept the terms and conditions/ }).check();
  await payment.getByRole("button", { name: "Continue to payment" }).click();

  await shop.waitForURL(/\/checkout\/pay-airline\.html\?id=chk_[^&]+&payment=pay_/);
  await expect(shop.getByRole("heading", { level: 1, name: "Pay with your card" })).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/checkout/pay-airline.html");
});

test("pays with the stub's test card and sees the confirmation with the ticket [X-063 AC1]", async () => {
  const [holder, number, month, year, securityCode] = cardInputs(shop);
  await holder.fill(CARD.holderName);
  await number.fill(CARD.number);
  await month.fill(CARD.expiryMonth);
  await year.fill(CARD.expiryYear);
  await securityCode.fill(CARD.securityCode);
  // The airline's card fee of the typed card, quoted before the Pay button pays the airline's total.
  const pay = shop.getByRole("button", { name: PAY_BUTTON });
  await expect(pay).toBeVisible();
  await collect(
    shop,
    "/checkout/pay-airline.html with the fee",
    shop.getByRole("region", { name: "Your final total" }),
  );
  await pay.click();

  await shop.waitForURL(/\/confirmation\.html\?booking=bkg_[^&]+$/);
  await expect(shop.getByRole("heading", { level: 1, name: "Your tickets are issued" })).toBeVisible();
  bookingId = new URL(shop.url()).searchParams.get("booking") ?? "";
  expect(bookingId).toMatch(/^bkg_[0-9A-HJKMNP-TV-Z]{26}$/);
  const main = shop.getByRole("main");
  reference = /VX[A-HJ-NP-Z2-9]{6}/.exec(await main.innerText())?.[0] ?? "";
  expect(reference).not.toBe("");
  await guards.checkA11y(shop);
  await collect(shop, "/confirmation.html");
  // From here on the supplier's own order id and record locator of the booking are words too.
  expect((await readSupplierReferences(owned.schema)).length).toBeGreaterThan(0);
  // The card's values are on no page the journey keeps.
  for (const entry of texts) {
    expect(entry.text.replace(/\s/g, "").includes(CARD.number.replace(/\s/g, ""))).toBe(false);
  }
});

test("the booking page, its fare rules and its documents downloaded [X-063 AC1]", async () => {
  await shop.goto(`/booking.html?id=${bookingId}`);
  await expect(shop.getByRole("heading", { level: 1, name: `Booking ${reference}` })).toBeVisible();
  await openFareRules(shop, "/booking.html");
  await guards.checkA11y(shop);

  // The documents: the worker renders them after the ticket, so the page is read again until one is ready.
  const downloads = shop.locator('section#documents [data-action="download"]');
  await expect
    .poll(
      async () => {
        if ((await downloads.count()) === 0) {
          await shop.reload();
          await expect(shop.getByRole("heading", { level: 1, name: `Booking ${reference}` })).toBeVisible();
        }
        return await downloads.count();
      },
      { timeout: DOCUMENTS_WAIT_MS },
    )
    .toBeGreaterThan(0);
  await collect(shop, "/booking.html");
  for (let index = 0; index < (await downloads.count()); index += 1) {
    const control = downloads.nth(index);
    const name = (await control.getAttribute("aria-label")) ?? (await control.innerText());
    const download = shop.waitForEvent("download");
    await control.click();
    const file = await (await download).path();
    const bytes = readFileSync(file);
    expect(isPdf(bytes), name).toBe(true);
    pdfs.push({ where: `the download "${name}"`, bytes });
  }
  expect(pdfs.length).toBeGreaterThan(0);
  const words = await wordsNow();
  const hits = pdfs.flatMap(({ where, bytes }) => supplierHitsIn(pdfText(bytes), where, words));
  expect(hits, formatHits(hits)).toEqual([]);
});

test("My bookings lists the booking [X-063 AC1]", async () => {
  await shop.goto("/bookings.html");
  await expect(shop.getByRole("heading", { level: 1, name: "My bookings" })).toBeVisible();
  await expect(shop.getByRole("main").getByText(reference)).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/bookings.html");
});

test("cancels the booking from its page, with the refund preview [X-063 AC1]", async () => {
  await shop
    .getByRole("main")
    .getByRole("link", { name: new RegExp(reference) })
    .click();
  await shop.waitForURL(new RegExp(`/booking\\.html\\?id=${bookingId}$`));
  await shop.getByRole("button", { name: "Cancel booking" }).click();
  const dialog = shop.getByRole("dialog", { name: "Cancel your booking" });
  await expect(dialog).toBeVisible();
  const refund = dialog.getByText(/^If you cancel now, you get back /);
  await expect(refund).toContainText(EURO);
  await guards.checkA11y(shop);
  await collect(shop, "/booking.html cancel dialog", dialog);
  const back = EURO.exec((await refund.textContent()) ?? "")?.[0] ?? "";
  await dialog.getByRole("combobox", { name: "Why do you cancel?" }).selectOption("change_of_plans");
  await dialog.getByRole("button", { name: `Cancel and get ${back} back`, exact: true }).click();
  await expect(dialog.getByText("Your booking is cancelled", { exact: true })).toBeVisible();
  await collect(shop, "/booking.html cancelled dialog", dialog);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(shop.getByRole("heading", { level: 2, name: "This booking is cancelled" })).toBeVisible();
  await guards.checkA11y(shop);
  await collect(shop, "/booking.html cancelled");
});

test("every e-mail of the journey and every PDF attached to them name no supplier [X-063 AC1]", async () => {
  // The three e-mails the journey waits for: the address confirmation, the booking's and the cancellation's.
  await Promise.all([
    waitForEmail({ to: email, subject: /^Confirm your e-mail address for / }),
    waitForEmail({
      to: email,
      subject: `Your booking ${reference} is cancelled`,
      timeoutMs: BOOKING_EMAIL_WAIT_MS,
    }),
    waitForEmail({ to: email, subject: /^Your booking .* is confirmed$/, timeoutMs: BOOKING_EMAIL_WAIT_MS }),
  ]);
  // Every e-mail to the journey's address, whatever its subject.
  const summaries = await mailpit().search({ to: email });
  expect(summaries.length).toBeGreaterThanOrEqual(3);
  const messages: MailpitMessage[] = [];
  for (const summary of summaries) {
    messages.push(await mailpit().get(summary.ID));
  }
  const words = await wordsNow();
  const hits: SupplierHit[] = [];
  let attached = 0;
  for (const message of messages) {
    const where = `the e-mail "${message.Subject}"`;
    hits.push(
      ...supplierHitsIn(message.Subject, `${where} subject`, words),
      ...supplierHitsIn(message.Text, `${where} text`, words),
      ...supplierHitsIn(message.HTML, `${where} HTML`, words),
    );
    for (const part of message.Attachments) {
      hits.push(...supplierHitsIn(part.FileName, `${where} attachment name`, words));
      if (part.ContentType === "application/pdf") {
        const bytes = await mailpitPart(message.ID, part.PartID);
        expect(isPdf(bytes), part.FileName).toBe(true);
        pdfs.push({ where: `${where} attachment ${part.FileName}`, bytes });
        hits.push(...supplierHitsIn(pdfText(bytes), `${where} attachment ${part.FileName}`, words));
        attached += 1;
      }
    }
  }
  // The booking's confirmation carries its itinerary as a PDF.
  expect(attached).toBeGreaterThan(0);
  expect(hits, formatHits(hits)).toEqual([]);
});

test("the journey read every API answer its pages received [X-063 AC1]", async () => {
  const all = await Promise.all(answers);
  // flights.getFareRules among them: the fare rules' answer was searched in its string values, notes included.
  expect(all.map((answer) => answer.where)).toEqual(
    expect.arrayContaining([expect.stringMatching(/^GET \/api\/v1\/priced-offers\/prc_[^/]+\/fare-rules$/)]),
  );
  const unread = all.filter((answer) => answer.body === undefined).map((answer) => answer.where);
  test.info().annotations.push({
    type: "answers",
    description: `${all.length} answers read, ${unread.length} without a body: ${unread.join(", ") || "none"}`,
  });
  // Each answer is read where the route hands it to the page, so none is left without its body.
  expect(unread).toEqual([]);
  expect(all.length).toBeGreaterThan(20);
  // What the journey searched, kept with the test's results (test-results/…/journey.json): where each text, answer and
  // PDF came from, never their content.
  writeFileSync(
    test.info().outputPath("journey.json"),
    JSON.stringify(
      {
        texts: texts.map((entry) => entry.where),
        answers: all.map((answer) => `${answer.where}${answer.body === undefined ? " (no body)" : ""}`),
        pdfs: pdfs.map((entry) => entry.where),
      },
      null,
      2,
    ),
  );
});
