// @vitest-environment happy-dom
// The sections of the storefront settings (OAD-014: sections.tsx) in a DOM (README §12), rendered as the page renders
// them, with the settings as the API answers them. OBE-144: the ticketing policy field carries one static, neutral note
// under its legend, linked to the choices (`aria-describedby`), that says what Manual review and Issue at booking mean
// for content ticketed from a supplier's balance; it names no supplier, and it is there whatever policy is saved and
// whether or not the staff member may save. The forms' actions are not involved (storefront/actions.test.ts covers the
// save).
import type { StorefrontSettings } from "@velexis/ota-sdk";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
}));
// The booking page's field components come with that page's server actions, which these tests never call.
vi.mock("@/app/(console)/bookings/[bookingId]/actions", () => ({}));
// The settings' server actions, which these tests never call.
vi.mock("./actions", () => {
  const unused = vi.fn();
  return {
    saveAirlineCard: unused,
    saveBrand: unused,
    saveBranding: unused,
    saveConsent: unused,
    saveCurrencies: unused,
    saveFeatures: unused,
    saveLegal: unused,
    saveLocales: unused,
    saveMarkets: unused,
    saveOperations: unused,
    savePolicies: unused,
    saveSearch: unused,
    saveSeo: unused,
    saveSupport: unused,
  };
});

import { SECTION_STRINGS, StorefrontSettingsSections } from "./sections";

/** The note's words, as the page shows them (the block's step 6; its words are this task's proposal). */
const NOTE =
  "Some content is ticketed from a supplier's balance. For that content, Manual review is not offered: it is left out of searches and its checkouts cannot be completed. Issue at booking works as Issue after payment: its tickets are issued once the payment is captured.";

/** The storefront settings as `console.settings.storefront.get` answers them, with `policy` saved. */
function settings(policy: StorefrontSettings["policies"]["ticketingPolicy"]): StorefrontSettings {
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
      ticketingPolicy: policy,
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
    updatedAt: "2026-12-09T10:00:00Z",
  };
}

/** The page's sections on the Policies tab. */
function renderSections(
  policy: StorefrontSettings["policies"]["ticketingPolicy"] = "issue_after_payment",
  canWrite = true,
): void {
  render(
    <StorefrontSettingsSections
      settings={settings(policy)}
      assets={{}}
      assetsUnavailable={false}
      timeZones={["Europe/Oslo"]}
      canWrite={canWrite}
      initialTab="policies"
    />,
  );
}

/** The ticketing policy's field: the group of its choices, named by its legend. */
function ticketingField(): HTMLElement {
  return screen.getByRole("group", { name: SECTION_STRINGS.ticketingPolicy });
}

// Once per file: the first render of a fresh worker (React, the field components) is the slowest.
beforeAll(() => {
  renderSections();
  cleanup();
}, 30_000); // A hook budget for the cold start above, never a test's own timeout.

afterEach(() => {
  cleanup();
});

describe("the ticketing policy's note (OBE-144)", () => {
  it("[OBE-144 AC2] shows the note under the field's legend, linked to its choices", () => {
    renderSections();

    const field = ticketingField();
    const note = within(field).getByText(NOTE);
    expect(SECTION_STRINGS.ticketingPolicyBalanceNote).toBe(NOTE);
    expect(note.id).not.toBe("");
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(note.id);
    // The three choices stay as they were.
    expect(
      within(field)
        .getAllByRole("radio")
        .map((radio) => (radio as HTMLInputElement).value),
    ).toEqual(["issue_after_payment", "issue_at_booking", "manual_review"]);
  });

  it("[OBE-144 AC2] says what Manual review and Issue at booking mean for that content, and names no supplier", () => {
    renderSections();

    const text = within(ticketingField()).getByText(NOTE).textContent ?? "";
    expect(text).toContain("Manual review is not offered");
    expect(text).toContain("left out of searches");
    expect(text).toContain("Issue at booking works as Issue after payment");
    expect(text).toContain("once the payment is captured");
    expect(text).not.toMatch(/amadeus|pkfare/i);
  });

  it("[OBE-144 AC2] is static: the same note whatever policy is saved, for staff who may save or not", () => {
    for (const policy of ["issue_after_payment", "issue_at_booking", "manual_review"] as const) {
      for (const canWrite of [true, false]) {
        renderSections(policy, canWrite);
        expect(within(ticketingField()).getAllByText(NOTE)).toHaveLength(1);
        cleanup();
      }
    }
  });
});
