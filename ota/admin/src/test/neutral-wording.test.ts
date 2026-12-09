// @vitest-environment node
// Neutral wording in the OTA admin (OAD-025; multi-supplier plan §4.7, plan key OS-14; ADR-0030 items 3, 6 and 21).
//
// The rule: a text that every OTA can see names no supplier. The supplier's name stays only inside the screens and
// views that need the Amadeus tools (`supplierTools`, OAD-024): PNR lookup, Queues, Shopping, Supplier log and the
// booking's Amadeus order tab with its raw view, which the console hides from an OTA on Velexis supply. Code comments
// are not texts. Two checks prove it:
//
// 1. The sources. Every module of `src/` but the tests and this folder's test support is parsed with the TypeScript
//    compiler, and none outside the short list of tool files (`TOOL_FILES`) holds a supplier's name in a string: a
//    string or template literal, a JSX text or a JSX attribute. Comments are not read. A staff permission's id
//    (`amadeus:read`, `amadeus:write` of `STAFF_PERMISSIONS`) is the API's identifier, not a text, so it is no hit. A new
//    text that names the supplier fails here, in a client component or a dialog that a server render never opens too.
// 2. The pages. Every console page and the shell are rendered on the "server" for a staff member of an OTA without
//    the tools (`tenant.supplierTools: []`, the owner's role so that every permission's part shows) through the fake
//    OTA API (`fake-ota-api.ts`), as each page's own test does, and no rendered HTML (its texts, labels, links and
//    attributes) names a supplier. The API's answers here are neutral dummy data: what the API sends is the backend's
//    to keep neutral (OBE-150 to OBE-158), not this test's. Every error message of `lib/errors.ts` is checked too.
//
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the names looked for are those of the suppliers the platform knows today (Amadeus and PKFare, in any letter case),
// and the tool files are the four tool screens' folders, the order tab's words (`bookings/[bookingId]/order-tab.ts`),
// `lib/permissions.ts` and `lib/supplier-tools.ts`.
// 2026-12-08: accepted with the owner's go for wave 82.
import type {
  ConsoleBooking,
  ConsoleBookingSummary,
  ConsoleStaffProfile,
  StorefrontSettings,
} from "@velexis/ota-sdk";
import { Window } from "happy-dom";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CookieJar,
  TENANT_ID,
  TEST_CONFIG,
  fakeOtaApi,
  staffAccessToken,
  staffProfile,
  type FakeOtaApi,
} from "@/test/fake-ota-api";

// ---- Mocks: the request scope and navigation of Next.js and the configuration ------------------------------------

const nextHeaders = vi.hoisted(() => ({ cookies: vi.fn(), headers: vi.fn() }));
const navigation = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("@/config", () => ({ getConfig: () => TEST_CONFIG }));
vi.mock("next/headers", () => nextHeaders);
vi.mock("next/navigation", async () => {
  const { fakeRedirect } = await import("@/test/fake-ota-api");
  return {
    usePathname: () => navigation.pathname,
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
    redirect: fakeRedirect,
    notFound: () => {
      throw new Error("NEXT_NOT_FOUND");
    },
  };
});
vi.mock("@/app/(console)/env-actions", () => ({ switchEnvironment: vi.fn(), resetEnvironment: vi.fn() }));

import ConsoleError from "@/app/(console)/error";
import ConsoleLayout from "@/app/(console)/layout";
import DashboardPage from "@/app/(console)/page";
import BookingPage from "@/app/(console)/bookings/[bookingId]/page";
import BookingsPage from "@/app/(console)/bookings/page";
import CustomerPage from "@/app/(console)/customers/[customerId]/page";
import CustomersPage from "@/app/(console)/customers/page";
import OpenCasesPage from "@/app/(console)/open-cases/page";
import PaymentPage from "@/app/(console)/payments/[paymentId]/page";
import PaymentsPage from "@/app/(console)/payments/page";
import PnrPage from "@/app/(console)/pnr/page";
import PortalPage from "@/app/(console)/portal/page";
import QueuePage from "@/app/(console)/queues/[queueId]/page";
import QueuesPage from "@/app/(console)/queues/page";
import AssetsPage from "@/app/(console)/settings/assets/page";
import FeeRulePage from "@/app/(console)/settings/fees/[id]/page";
import NewFeeRulePage from "@/app/(console)/settings/fees/new/page";
import FeeRulesPage from "@/app/(console)/settings/fees/page";
import MarkupRulePage from "@/app/(console)/settings/markups/[id]/page";
import NewMarkupRulePage from "@/app/(console)/settings/markups/new/page";
import MarkupRulesPage from "@/app/(console)/settings/markups/page";
import ContentPagePage from "@/app/(console)/settings/pages/[pageId]/page";
import ContentPagesPage from "@/app/(console)/settings/pages/page";
import StorefrontSettingsPage from "@/app/(console)/settings/storefront/page";
import TemplatePage from "@/app/(console)/settings/templates/[key]/[channel]/[locale]/page";
import TemplatesPage from "@/app/(console)/settings/templates/page";
import ShoppingPage from "@/app/(console)/shopping/page";
import SupplierLogPage from "@/app/(console)/supplier-log/page";
import { ERROR_MESSAGES, GENERIC_ERROR_MESSAGE, errorMessage } from "@/lib/errors";
import { STAFF_PERMISSIONS } from "@/lib/permissions";
import {
  ENVIRONMENT_COOKIE,
  STAFF_ACCESS_TOKEN_COOKIE,
  STAFF_REFRESH_TOKEN_COOKIE,
  TENANT_COOKIE,
} from "@/lib/session";

// ---- The rule ---------------------------------------------------------------------------------------------------------

/** A supplier's name, in any letter case: the suppliers the platform knows today. */
const SUPPLIER_NAME = /amadeus|pkfare/i;

/** `src/` of the OTA admin. */
const SRC = fileURLToPath(new URL("..", import.meta.url));

/**
 * The tool files: the modules that may name the supplier in a string, as paths under `src/` (a path ending in `/` is a
 * folder and everything in it). Only an OTA with the Amadeus tools sees what they render.
 */
const TOOL_FILES: readonly string[] = [
  "app/(console)/pnr/",
  "app/(console)/queues/",
  "app/(console)/shopping/",
  "app/(console)/supplier-log/",
  // The booking page's Amadeus order tab and its raw view (OAD-024): its words only.
  "app/(console)/bookings/[bookingId]/order-tab.ts",
  // The API's permission ids and the console's view of `tenant.supplierTools`.
  "lib/permissions.ts",
  "lib/supplier-tools.ts",
];

/** The staff permissions' ids: identifiers of the API, never shown as a text. */
const IDENTIFIERS: ReadonlySet<string> = new Set(STAFF_PERMISSIONS);

/** A module path under `src/` with `/` separators. */
function srcPath(file: string): string {
  return relative(SRC, file).split(sep).join("/");
}

/** Whether `path` (under `src/`) is a tool file. */
function isToolFile(path: string): boolean {
  return TOOL_FILES.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

/** Every module of `src/` the check reads: `.ts` and `.tsx`, without the tests and the test support of `src/test/`. */
function sourceFiles(directory: string = SRC): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (srcPath(path) !== "test") {
        files.push(...sourceFiles(path));
      }
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
      files.push(path);
    }
  }
  return files;
}

/** One text of a module that names a supplier: its line and the text. */
interface Hit {
  readonly line: number;
  readonly text: string;
}

/** Whether `node` is the module name of an import or export (`from "…"`, `import("…")`), which is no text. */
function isModuleName(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) ||
    (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword)
  );
}

/** The texts of a module's source that name a supplier: strings, templates and JSX texts; never its comments. */
export function supplierTexts(fileName: string, source: string): Hit[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const hits: Hit[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      const text = node.text;
      if (SUPPLIER_NAME.test(text) && !IDENTIFIERS.has(text) && !isModuleName(node)) {
        hits.push({
          line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
          text: text.trim(),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

// ---- The fake OTA API's answers: neutral dummy data -----------------------------------------------------------------

let api: FakeOtaApi;
let sequence = 0;

const BOOKING_ID = "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2";
const PENDING_ID = "bkg_01JA6C3D5F7H9K1M3P5R7T9V1X";
const PAYMENT_ID = "pay_01JA4CF2R7V0Y3B6D9G2K5N8Q1";
const SUPPLY_ID = "sup_01JC8Z5V2K7N3Q9R";
const eur = (amount: string) => ({ amount, currency: "EUR" });

/** A staff member of an OTA on Velexis supply: no Amadeus tools, every permission (the owner). */
function velexisSupplied(): ConsoleStaffProfile {
  return staffProfile({ role: "owner", supplierTools: [] });
}

/** The cookies of a signed-in staff member. */
function signedIn(): void {
  sequence += 1;
  nextHeaders.cookies.mockResolvedValue(
    new CookieJar({
      [STAFF_ACCESS_TOKEN_COOKIE]: staffAccessToken(`neutral-${sequence}`, Date.now(), 900),
      [STAFF_REFRESH_TOKEN_COOKIE]: `staff-refresh-token-neutral-${sequence}`,
      [ENVIRONMENT_COOKIE]: "test",
      [TENANT_COOKIE]: TENANT_ID,
    }),
  );
}

/** A Velexis-supplied booking that fills every section of the page: ticketed, with a failure, warnings and a lost sync. */
function booking(overrides: Partial<ConsoleBooking> = {}): ConsoleBooking {
  const staff = {
    type: "staff" as const,
    id: "stf_01JA2X7Q9M3K5N8P1R4T6V0W2Y",
    name: "Maria Lopez",
    email: "maria.lopez@example.com",
    role: "agent" as const,
  };
  return {
    id: BOOKING_ID,
    reference: "VX7K2Q",
    status: "confirmed",
    channel: "storefront",
    customerId: "cus_8f3K2mQ9xT4vB7nL",
    isGuest: false,
    recordLocator: "QX8P4L",
    recordLocators: [{ reference: "QX8P4L", originSystemCode: "AF", flightOfferId: "1", primary: true }],
    tripType: "one_way",
    itineraries: [
      {
        index: 0,
        originCode: "CDG",
        destinationCode: "JFK",
        departureAt: "2026-11-20T10:25:00",
        arrivalAt: "2026-11-20T12:45:00",
        durationMinutes: 500,
        stops: 0,
        segments: [
          {
            id: "1",
            flightOfferId: "1",
            departure: { iataCode: "CDG", terminal: "2E", at: "2026-11-20T10:25:00" },
            arrival: { iataCode: "JFK", terminal: "1", at: "2026-11-20T12:45:00" },
            carrierCode: "AF",
            carrierName: "Air France",
            number: "6",
            flightNumber: "AF6",
            operatingCarrierCode: null,
            aircraftCode: "359",
            durationMinutes: 500,
            cabin: "ECONOMY",
            bookingClass: "V",
            fareBasis: "VS50BALA",
            brandedFare: "STANDARD",
            brandedFareLabel: "ECONOMY STANDARD",
            includedCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" },
            status: "CONFIRMED",
            isFlown: false,
            scheduleChanged: true,
          },
        ],
      },
    ],
    travelers: [
      {
        id: "btr_01JA4CG3T9X2A5D8G1J4M7Q0U3",
        travelerId: "1",
        travelerType: "ADULT",
        associatedAdultId: null,
        savedTravelerId: null,
        name: { firstName: "ANNA", lastName: "BERG" },
        dateOfBirth: "1988-04-12",
        gender: "FEMALE",
        contact: { emailAddress: "anna.berg@example.com", phones: [] },
        documents: [
          {
            documentType: "PASSPORT",
            numberMasked: "•••••4821",
            expiryDate: "2031-05-14",
            issuanceCountry: "SE",
            nationality: "SE",
            holder: true,
          },
        ],
        loyaltyPrograms: [],
        discountEligibility: [],
        emergencyContact: null,
        complete: true,
        ticketNumbers: [],
      },
    ],
    contacts: [
      {
        id: "bco_01JA4CG4W1Z4C7F0J3M6Q9T2X5",
        purpose: "STANDARD",
        isPrimary: true,
        addresseeName: { firstName: "ANNA", lastName: "BERG" },
        companyName: null,
        emailAddress: "anna.berg@example.com",
        phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "701234567" }],
        address: null,
        language: "en",
      },
    ],
    ancillaries: [],
    tickets: [],
    payments: [
      {
        id: PAYMENT_ID,
        checkoutId: "chk_01JA4CE5H8K1M4P7R0T3V6Y9B2",
        bookingId: BOOKING_ID,
        provider: "stripe",
        method: "card",
        status: "authorized",
        captureMethod: "manual",
        amount: eur("814.06"),
        cardFee: eur("12.50"),
        amountAuthorized: eur("814.06"),
        amountCaptured: eur("0.00"),
        amountRefunded: eur("0.00"),
        clientSecret: null,
        providerPublicKey: null,
        providerPaymentId: "pi_3Q9xK2LkdIwHu7ix1aBcDeFg",
        redirectUrl: null,
        nextAction: null,
        card: { brand: "VISA", last4: "4242", bin: "424242", expMonth: 8, expYear: 2029 },
        threeDSecure: { required: true, status: "authenticated", version: "2.2.0" },
        failure: null,
        createdAt: "2026-10-10T09:17:40Z",
        updatedAt: "2026-10-10T09:18:21Z",
        authorizedAt: "2026-10-10T09:18:21Z",
        capturedAt: null,
        cancelledAt: null,
      },
    ],
    refunds: [],
    remarks: [
      {
        id: "rmk_01JA4CG5Y3B6E9H2L5P8S1W4Z7",
        kind: "general",
        subType: "BACKOFFICE",
        text: "VELEXIS VX7K2Q",
        travelerIds: [],
        source: "system",
        createdAt: "2026-10-10T09:20:41Z",
      },
    ],
    documents: [],
    totals: {
      currency: "EUR",
      base: eur("400.00"),
      taxes: eur("381.56"),
      fees: eur("32.50"),
      ancillaries: eur("0.00"),
      total: eur("814.06"),
      paid: eur("0.00"),
      refunded: eur("0.00"),
    },
    ticketing: {
      status: "manual_review",
      policy: "issue_after_payment",
      deadlineAt: "2026-10-13T21:59:00Z",
      lastTicketingDate: "2026-10-13",
      issuedAt: null,
      message: "Our team will issue your e-tickets.",
    },
    fareConditions: {
      refundable: false,
      changeable: true,
      refundPenalty: null,
      changePenalty: eur("80.00"),
      source: "fare_rules",
    },
    fareRules: null,
    allowedActions: {
      canCancel: true,
      canModifyContacts: true,
      canModifyTravelerDocuments: true,
      canModifyLoyaltyPrograms: true,
      canAddRemarks: true,
      canDownloadDocuments: true,
      canRefresh: true,
      reasons: {},
    },
    cancellation: {
      bookingId: BOOKING_ID,
      status: "pending",
      requestedAt: "2026-10-15T09:00:00Z",
      cancelledAt: null,
      cancelledBy: "staff",
      reasonCode: "customer_request",
      comment: "Traveller called to cancel",
      ticketsVoided: false,
      estimatedRefund: eur("714.06"),
      refund: null,
      refundStatus: "pending",
    },
    lastSyncedAt: "2026-10-10T09:20:52Z",
    syncStatus: "failed",
    amadeus: null,
    metadata: {},
    warnings: [{ code: 4000, title: "CHECK THE ORDER", detail: "A segment changed." }],
    version: 3,
    createdAt: "2026-10-10T09:20:41Z",
    updatedAt: "2026-10-10T09:21:03Z",
    cancelledAt: null,
    environment: "test",
    amadeusOrderId: "ord_0001",
    queuingOfficeId: null,
    ownerOfficeId: null,
    createdByStaffId: null,
    checkoutId: "chk_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    pricedOfferId: "prc_01JA4CD1X4Z7C0F3H6K9M2P5S8",
    customer: {
      id: "cus_8f3K2mQ9xT4vB7nL",
      email: "anna.berg@example.com",
      firstName: "Anna",
      lastName: "Berg",
    },
    contactEmail: "anna.berg@example.com",
    pricing: {
      currency: "EUR",
      net: eur("700.00"),
      netBase: eur("318.44"),
      netTaxes: eur("381.56"),
      netFees: eur("0.00"),
      netServices: eur("0.00"),
      markup: eur("81.56"),
      serviceFees: eur("20.00"),
      cardFees: eur("12.50"),
      selling: eur("814.06"),
      margin: eur("114.06"),
      marginPercent: "14.01",
      pricingMode: "markup_rules",
      markupRuleId: "mkr_01J9ZA2B4C6D8E0F2G4H6J8K0M",
      markupRuleName: "Long-haul economy 8%",
    },
    paymentStatus: "authorized",
    supplierSync: {
      status: "failed",
      lastSyncedAt: "2026-10-10T09:20:52Z",
      lastAttemptAt: "2026-10-10T10:20:52Z",
      lastError: "The sync timed out.",
      lastSupplierRequestId: "sreq_01JA4CG7Y3B6E9H2L5P8S1W4Z7",
      nextScheduledSyncAt: "2026-10-10T15:20:52Z",
      differences: [{ path: "/segments/1/departure", label: "Departure", before: "10:00", after: "10:25" }],
    },
    ticketingAgreement: { option: "DELAY_TO_CANCEL", delay: "2D", dateTime: "2026-10-12T21:59:00" },
    automatedProcess: [{ code: "IMMEDIATE", queue: { number: "50", category: "0" }, officeId: "OFFICE1" }],
    formOfPayments: [
      {
        kind: "other",
        brand: null,
        last4: null,
        holder: null,
        expiryDate: null,
        method: "ACCOUNT",
        cardFriendlyName: null,
        flightOfferIds: ["1"],
      },
    ],
    commissions: [],
    formOfIdentifications: [],
    issueRequested: false,
    notes: [
      {
        id: "evt_01JA4F7H2K5N8Q1T4W7Z0C3F6J",
        bookingId: BOOKING_ID,
        text: "Called the traveller about the new time.",
        visibleToCustomer: false,
        author: staff,
        createdAt: "2026-10-10T10:05:12Z",
      },
    ],
    events: [
      {
        id: "evt_01JA4CG7Z5D8G1K4N7R0V3Y6B9",
        type: "booking.ticketing_manual_review",
        actor: { type: "system", id: null, name: "Velexis", email: null, role: null },
        summary: "Ticketing waits for the staff.",
        statusFrom: null,
        statusTo: null,
        visibleToCustomer: false,
        supplierRequestId: null,
        data: {},
        createdAt: "2026-10-10T09:20:52Z",
      },
    ],
    recentSupplierRequests: [
      {
        id: "sreq_01JA4CG7Y3B6E9H2L5P8S1W4Z7",
        environment: "test",
        operation: "booking.refresh",
        amadeusApi: "FlightOrderManagement",
        amadeusOperationId: "getFlightOrder",
        httpMethod: "GET",
        path: "/orders/ord_0001",
        officeId: "OFFICE1",
        httpStatus: 504,
        outcome: "timeout",
        errorCodes: [],
        durationMs: 30000,
        correlationId: "corr_1",
        requestId: "req_01JA4CG3R7V0Y3B6D9G2K5N8Q1",
        bookingId: BOOKING_ID,
        searchId: null,
        staffId: null,
        redacted: true,
        truncated: false,
        createdAt: "2026-10-10T10:20:22Z",
      },
    ],
    recentStaffActions: [
      {
        id: "sact_01JA4F7H3L6P9S2V5Y8B1E4H7K",
        action: "booking.note",
        targetType: "booking",
        targetId: BOOKING_ID,
        bookingId: BOOKING_ID,
        reason: null,
        outcome: "succeeded",
        actor: staff,
        requestId: "req_01JA4F7H1J4M7P0S3V6Y9B2E5H",
        createdAt: "2026-10-10T10:05:12Z",
      },
    ],
    consoleActions: {
      canIssue: true,
      canPatch: true,
      canCancel: false,
      canResync: true,
      canRetrieve: false,
      canAddNote: true,
      canCloseReview: false,
      reasons: {
        canCancel: "no_amadeus_order",
        canRetrieve: "no_amadeus_order",
        canCloseReview: "not_in_review",
      },
    },
    failure: { code: "SUPPLIER_ERROR", message: "The order could not be changed.", supplier: null },
    tags: ["vip"],
    supplyId: SUPPLY_ID,
    supplyLabel: "Velexis",
    ...overrides,
  };
}

/** A booking whose outcome is unknown, in Reconciliation review (OAD-022's dialog is offered). */
function pendingBooking(): ConsoleBooking {
  return booking({
    id: PENDING_ID,
    status: "pending",
    recordLocator: null,
    amadeusOrderId: null,
    cancellation: null,
    ticketing: { status: "pending", policy: "issue_after_payment", deadlineAt: null },
    events: [
      {
        id: "evt_01JA6C3D5F7H9K1M3P5R7T9V1Y",
        type: "booking.reconcile_manual_review",
        actor: { type: "system", id: null, name: "Velexis", email: null, role: null },
        summary: "The reconciliation could not decide.",
        statusFrom: "pending",
        statusTo: "pending",
        visibleToCustomer: false,
        supplierRequestId: null,
        data: {},
        createdAt: "2026-10-10T10:15:00Z",
      },
    ],
    consoleActions: {
      canIssue: false,
      canPatch: false,
      canCancel: false,
      canResync: false,
      canRetrieve: false,
      canAddNote: true,
      canCloseReview: true,
      reasons: { canIssue: "pending", canPatch: "pending", canCancel: "pending", canResync: "pending" },
    },
  });
}

/** A row of the bookings list. */
function summary(): ConsoleBookingSummary {
  return {
    id: BOOKING_ID,
    reference: "VX7K2Q",
    status: "confirmed",
    channel: "storefront",
    environment: "test",
    recordLocator: "QX8P4L",
    amadeusOrderId: "ord_0001",
    customer: {
      id: "cus_8f3K2mQ9xT4vB7nL",
      email: "anna.berg@example.com",
      firstName: "Anna",
      lastName: "Berg",
    },
    isGuest: false,
    leadTravelerName: "ANNA BERG",
    travelersCount: 1,
    tripType: "one_way",
    originCode: "CDG",
    destinationCode: "JFK",
    departureAt: "2026-11-20T10:25:00",
    returnAt: null,
    validatingCarrier: "AF",
    ticketingStatus: "manual_review",
    ticketingDeadlineAt: "2026-10-13T21:59:00Z",
    paymentStatus: "authorized",
    total: eur("814.06"),
    net: eur("700.00"),
    markup: eur("81.56"),
    syncStatus: "failed",
    lastSyncedAt: "2026-10-10T09:20:52Z",
    hasScheduleChange: true,
    tags: [],
    createdByStaffId: null,
    createdAt: "2026-10-10T09:20:41Z",
    cancelledAt: null,
    supplyId: SUPPLY_ID,
    supplyLabel: "Velexis",
  } as ConsoleBookingSummary;
}

/** The storefront settings (the settings page's sections, the search and the booking queue among them). */
function storefrontSettings(): StorefrontSettings {
  return {
    brand: { name: "Demo Travel", legalName: "Demo Travel AS", timeZone: "Europe/Oslo" },
    branding: {
      logoAssetId: null,
      logoDarkAssetId: null,
      logoSquareAssetId: null,
      faviconAssetId: null,
      colors: {
        primary: "#0B5FFF",
        secondary: "#0F172A",
        accent: "#B45309",
        background: "#FFFFFF",
        text: "#111827",
      },
      fonts: { heading: "Montserrat", body: "Inter" },
      cornerRadius: "medium",
    },
    locales: { default: "en", supported: ["en"] },
    currencies: { default: "EUR", supported: ["EUR"] },
    markets: { default: "NO", list: [{ countryCode: "NO", name: "Norway", currency: "EUR", locale: "en" }] },
    features: {
      guestCheckout: true,
      customerAccounts: true,
      ancillaries: false,
      brandedFareUpsell: true,
      selfServiceCancellation: false,
    },
    policies: {
      ticketingPolicy: "issue_after_payment",
      paymentTiming: "authorize_before_booking",
      require3ds: true,
      acceptedCardBrands: ["VISA"],
      requireEmailVerification: false,
      offerTtlMinutes: 30,
      checkoutTtlMinutes: 60,
    },
    airlineCard: { enabledTest: true, enabledLive: false },
    legal: { termsVersion: "2026-10", privacyVersion: null, links: [] },
    support: {
      email: "support@demo.example.com",
      phone: null,
      hours: null,
      helpCenterUrl: null,
      emergencyPhone: null,
    },
    seo: {
      titleTemplate: "%s | Demo Travel",
      defaultTitle: "Demo Travel",
      defaultDescription: "Flights from Oslo.",
      ogImageAssetId: null,
      robots: { index: true, follow: true },
    },
    consent: { regime: "gdpr", bannerRequired: true, policyVersion: "1", categories: [] },
    operations: { opsAlertEmail: "ops@demo.example.com", bookingQueue: { number: 50, category: 0 } },
    search: { maxResults: 40 },
    version: 12,
    updatedAt: "2026-10-29T10:00:00Z",
  };
}

/** An empty page of a list operation. */
const emptyList = () => Response.json({ data: [], page: { nextCursor: null, limit: 25 } });

/** The fake OTA API's answers for every page: a list of one booking, the bookings, an open case and empty lists. */
function serveAnswers(): void {
  api.on("GET /v1/console/bookings", () =>
    Response.json({ data: [summary()], page: { nextCursor: null, limit: 25 } }),
  );
  for (const item of [booking(), pendingBooking()]) {
    api.on(`GET /v1/console/bookings/${item.id}`, () =>
      Response.json(item, { headers: { ETag: `"${item.version}"` } }),
    );
  }
  api.on("GET /v1/console/open-cases", () =>
    Response.json({
      data: [
        {
          bookingId: BOOKING_ID,
          reference: "VX7K2Q",
          kind: "paid_unticketed",
          state: "open",
          openedAt: "2026-12-07T08:00:00Z",
          deadlineAt: "2026-12-08T08:00:00Z",
        },
      ],
    }),
  );
  for (const route of [
    "GET /v1/console/payments",
    "GET /v1/console/customers",
    "GET /v1/console/settings/assets",
    "GET /v1/console/settings/fee-rules",
    "GET /v1/console/settings/markup-rules",
    "GET /v1/console/settings/pages",
    "GET /v1/console/settings/notification-templates",
  ]) {
    api.on(route, emptyList);
  }
  api.on("GET /v1/console/settings/storefront", () =>
    Response.json(storefrontSettings(), { headers: { ETag: '"12"' } }),
  );
}

// ---- Rendering ----------------------------------------------------------------------------------------------------------

/** Any page of the console: Next.js gives it its route's `params` and the URL's `searchParams`. */
type AnyPage = (props: {
  params: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactNode> | ReactNode;

/** One console page: its path (for the navigation's `usePathname`), the page, its params and query. */
interface PageCase {
  readonly path: string;
  readonly page: unknown;
  readonly params?: Record<string, string>;
  readonly query?: Record<string, string>;
}

const PAGES: readonly PageCase[] = [
  { path: "/", page: DashboardPage },
  { path: "/bookings", page: BookingsPage },
  ...["overview", "travellers", "amadeus-order", "tickets", "payments", "timeline", "staff-actions"].map(
    (tab): PageCase => ({
      path: `/bookings/${BOOKING_ID}`,
      page: BookingPage,
      params: { bookingId: BOOKING_ID },
      query: { tab },
    }),
  ),
  {
    path: `/bookings/${BOOKING_ID}`,
    page: BookingPage,
    params: { bookingId: BOOKING_ID },
    query: { refresh: "1" },
  },
  { path: `/bookings/${PENDING_ID}`, page: BookingPage, params: { bookingId: PENDING_ID } },
  { path: "/open-cases", page: OpenCasesPage },
  { path: "/pnr", page: PnrPage },
  { path: "/queues", page: QueuesPage },
  { path: "/queues/1", page: QueuePage, params: { queueId: "1" } },
  { path: "/shopping", page: ShoppingPage },
  { path: "/supplier-log", page: SupplierLogPage },
  { path: "/payments", page: PaymentsPage },
  { path: `/payments/${PAYMENT_ID}`, page: PaymentPage, params: { paymentId: PAYMENT_ID } },
  { path: "/customers", page: CustomersPage },
  {
    path: "/customers/cus_8f3K2mQ9xT4vB7nL",
    page: CustomerPage,
    params: { customerId: "cus_8f3K2mQ9xT4vB7nL" },
  },
  { path: "/portal", page: PortalPage },
  { path: "/settings/storefront", page: StorefrontSettingsPage },
  { path: "/settings/assets", page: AssetsPage },
  { path: "/settings/markups", page: MarkupRulesPage },
  { path: "/settings/markups/new", page: NewMarkupRulePage },
  {
    path: "/settings/markups/mkr_01J9ZA2B4C6D8E0F2G4H6J8K0M",
    page: MarkupRulePage,
    params: { id: "mkr_01J9ZA2B4C6D8E0F2G4H6J8K0M" },
  },
  { path: "/settings/fees", page: FeeRulesPage },
  { path: "/settings/fees/new", page: NewFeeRulePage },
  {
    path: "/settings/fees/fee_01J9ZA2B4C6D8E0F2G4H6J8K0M",
    page: FeeRulePage,
    params: { id: "fee_01J9ZA2B4C6D8E0F2G4H6J8K0M" },
  },
  { path: "/settings/pages", page: ContentPagesPage },
  {
    path: "/settings/pages/pg_01J9ZA2B4C6D8E0F2G4H6J8K0M",
    page: ContentPagePage,
    params: { pageId: "pg_01J9ZA2B4C6D8E0F2G4H6J8K0M" },
  },
  { path: "/settings/templates", page: TemplatesPage },
  {
    path: "/settings/templates/booking.confirmed_ticketless/email/en",
    page: TemplatePage,
    params: { key: "booking.confirmed_ticketless", channel: "email", locale: "en" },
  },
];

/** A page rendered on the "server" inside the console's shell, as HTML. */
async function renderPage(entry: PageCase): Promise<string> {
  navigation.pathname = entry.path;
  const page = entry.page as AnyPage;
  const content = await page({
    params: Promise.resolve(entry.params ?? {}),
    searchParams: Promise.resolve(entry.query ?? {}),
  });
  const shell = await ConsoleLayout({ children: content });
  return renderToStaticMarkup(shell);
}

/** The text and the markup of `html`, parsed in a detached document. */
function parsed(html: string): { readonly text: string; readonly markup: string } {
  const { document } = new Window();
  document.body.innerHTML = html;
  return { text: document.body.textContent ?? "", markup: document.body.innerHTML };
}

// Once per file: the first server render and the SDK's first calls are the slowest in a fresh worker.
beforeAll(async () => {
  api = fakeOtaApi({ profile: velexisSupplied() });
  vi.stubGlobal("fetch", api.fetch);
  nextHeaders.headers.mockResolvedValue(new Headers());
  signedIn();
  serveAnswers();
  await renderPage({ path: `/bookings/${BOOKING_ID}`, page: BookingPage, params: { bookingId: BOOKING_ID } });
  vi.unstubAllGlobals();
}, 30_000); // A hook budget for the cold start above, never a test's own timeout.

beforeEach(() => {
  api = fakeOtaApi({ profile: velexisSupplied() });
  vi.stubGlobal("fetch", api.fetch);
  nextHeaders.headers.mockResolvedValue(new Headers({ "User-Agent": "Mozilla/5.0 Test" }));
  signedIn();
  serveAnswers();
});

afterEach(() => {
  navigation.pathname = "/";
});

// ---- The checks ---------------------------------------------------------------------------------------------------------

describe("neutral wording: the sources (OAD-025)", () => {
  it("[OAD-025 AC1] finds a supplier's name in strings and JSX texts, never in comments, module names or permission ids", () => {
    const source = [
      "// The Amadeus order, in a comment.",
      "/* PKFare in a block comment. */",
      'import { x } from "@/lib/supplier-tools";',
      'const permission = "amadeus:read";',
      'const text = "Sync from Amadeus";',
      "const template = `Read ${x} from PKFare`;",
      'export const view = <p title="amadeus">Amadeus order</p>;',
    ].join("\n");
    expect(supplierTexts("sample.tsx", source)).toEqual([
      { line: 5, text: "Sync from Amadeus" },
      { line: 6, text: "from PKFare" },
      { line: 7, text: "amadeus" },
      { line: 7, text: "Amadeus order" },
    ]);
  });

  it("[OAD-025 AC1] no module outside the tool files names a supplier in a text", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(50);
    const offenders: Record<string, Hit[]> = {};
    for (const file of files) {
      const path = srcPath(file);
      if (isToolFile(path)) {
        continue;
      }
      const hits = supplierTexts(file, readFileSync(file, "utf8"));
      if (hits.length > 0) {
        offenders[path] = hits;
      }
    }
    expect(offenders).toEqual({});
  });

  it("[OAD-025 AC2] keeps a short list of tool files that exist, and the tool screens keep the supplier's name", () => {
    for (const entry of TOOL_FILES) {
      expect(existsSync(join(SRC, entry)), entry).toBe(true);
    }
    // The check reads them like the others: the tool screens and the order tab still name the supplier in their texts.
    const named = sourceFiles()
      .filter((file) => isToolFile(srcPath(file)))
      .filter((file) => supplierTexts(file, readFileSync(file, "utf8")).length > 0)
      .map(srcPath);
    for (const tool of ["app/(console)/pnr/", "app/(console)/shopping/", "app/(console)/supplier-log/"]) {
      expect(
        named.some((path) => path.startsWith(tool)),
        tool,
      ).toBe(true);
    }
    expect(named).toContain("app/(console)/bookings/[bookingId]/order-tab.ts");
  });

  it("[OAD-025 AC1] gives every error code a message that names no supplier", () => {
    const messages = [
      GENERIC_ERROR_MESSAGE,
      ...Object.keys(ERROR_MESSAGES).map((code) => errorMessage(code)),
      ...[400, 401, 403, 404, 409, 410, 412, 429, 500, 502, 503, 504].map((status) =>
        errorMessage({ code: "SOMETHING_NEW", status, requestId: null, fieldErrors: [], retryable: false }),
      ),
    ];
    for (const message of messages) {
      expect(message).not.toMatch(SUPPLIER_NAME);
    }
    expect(errorMessage("SUPPLIER_UNAVAILABLE")).toBe(
      "The supplier is unavailable right now. Try again in a moment.",
    );
  });
});

describe("neutral wording: every console page for an OTA without the tools (OAD-025)", () => {
  it.each(
    PAGES.map((entry) => [
      `${entry.path}${entry.query === undefined ? "" : `?${new URLSearchParams(entry.query)}`}`,
      entry,
    ]),
  )("[OAD-025 AC1] %s names no supplier", async (_name, entry) => {
    const { text, markup } = parsed(await renderPage(entry));
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(SUPPLIER_NAME);
    expect(markup).not.toMatch(SUPPLIER_NAME);
  });

  it("[OAD-025 AC1] renders what the pages are about, not only their error states", async () => {
    const list = parsed(await renderPage({ path: "/bookings", page: BookingsPage }));
    expect(list.text).toContain("Supply");
    expect(list.text).toContain(`Velexis${SUPPLY_ID}`);
    const detail = parsed(
      await renderPage({
        path: `/bookings/${BOOKING_ID}`,
        page: BookingPage,
        params: { bookingId: BOOKING_ID },
      }),
    );
    for (const words of [
      "Sync from the supplier",
      "The last sync with the supplier failed",
      "Recent supplier calls",
      "Supplier warnings",
      `Velexis${SUPPLY_ID}`,
    ]) {
      expect(detail.text).toContain(words);
    }
    const pending = parsed(
      await renderPage({
        path: `/bookings/${PENDING_ID}`,
        page: BookingPage,
        params: { bookingId: PENDING_ID },
      }),
    );
    expect(pending.text).toContain("Reconciliation needs staff review");
    const storefront = parsed(
      await renderPage({ path: "/settings/storefront", page: StorefrontSettingsPage }),
    );
    expect(storefront.text).toContain("asks the supplier for");
    const portal = parsed(await renderPage({ path: "/portal", page: PortalPage }));
    expect(portal.text).toContain("Suppliers");
    const tool = parsed(await renderPage({ path: "/shopping", page: ShoppingPage }));
    expect(tool.text).toContain("Not available for this OTA");
  });

  it("[OAD-025 AC1] the console's error boundary names no supplier for a supplier's error", () => {
    const html = renderToStaticMarkup(
      createElement(ConsoleError, {
        error: Object.assign(new Error("The API refused the request."), {
          code: "SUPPLIER_UNAVAILABLE",
          status: 503,
          requestId: "req_1",
          fieldErrors: [],
          retryable: true,
          digest: "d1",
        }),
        reset: () => undefined,
      }),
    );
    const { text } = parsed(html);
    expect(text).toContain("The supplier is unavailable right now.");
    expect(text).not.toMatch(SUPPLIER_NAME);
  });
});
