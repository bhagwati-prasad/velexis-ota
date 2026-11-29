// The Amadeus tools of the console (OAD-024): the one helper that reads `tenant.supplierTools` of `console.auth.me`
// (OBE-106), a missing member meaning no, and the "not available" state the five tool pages render without the tools.
import { within } from "@testing-library/dom";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { staffProfile } from "@/test/fake-ota-api";

import {
  AMADEUS_TOOLS,
  SupplierToolsUnavailable,
  TOOLS_UNAVAILABLE_HREF,
  TOOLS_UNAVAILABLE_STRINGS,
  hasAmadeusTools,
} from "./supplier-tools";

/** A profile whose tenant answers `supplierTools` as given (left out for `undefined`). */
function profileWith(supplierTools: unknown): ReturnType<typeof staffProfile> {
  const profile = staffProfile({ role: "owner" });
  const tenant = { ...profile.tenant } as Record<string, unknown>;
  if (supplierTools === undefined) {
    delete tenant["supplierTools"];
  } else {
    tenant["supplierTools"] = supplierTools;
  }
  return { ...profile, tenant } as ReturnType<typeof staffProfile>;
}

/** The state rendered to HTML on the "server" and parsed into a document to query. */
function renderUnavailable(): HTMLElement {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(SupplierToolsUnavailable());
  return document.body as unknown as HTMLElement;
}

describe("hasAmadeusTools", () => {
  it("[OAD-024 AC1] is true exactly when the OTA's supplierTools lists amadeus", () => {
    expect(AMADEUS_TOOLS).toBe("amadeus");
    expect(hasAmadeusTools(profileWith(["amadeus"]))).toBe(true);
    // The response enumeration may grow: another tool beside it changes nothing.
    expect(hasAmadeusTools(profileWith(["pkfare", "amadeus"]))).toBe(true);
    expect(hasAmadeusTools({ tenant: { supplierTools: ["amadeus"] } })).toBe(true);
  });

  it("[OAD-024 AC1] is false for an empty list, a missing member, no profile and anything that is not a list", () => {
    expect(hasAmadeusTools(profileWith([]))).toBe(false);
    // A missing member means no (an answer from before OBE-106, or one an Idempotency-Key replays).
    expect(hasAmadeusTools(profileWith(undefined))).toBe(false);
    expect(hasAmadeusTools(staffProfile())).toBe(false);
    expect(hasAmadeusTools(null)).toBe(false);
    expect(hasAmadeusTools(undefined)).toBe(false);
    expect(hasAmadeusTools(profileWith(["pkfare"]))).toBe(false);
    expect(hasAmadeusTools(profileWith(["Amadeus"]))).toBe(false);
    expect(hasAmadeusTools(profileWith("amadeus"))).toBe(false);
    expect(hasAmadeusTools(profileWith({ amadeus: true }))).toBe(false);
    expect(hasAmadeusTools(profileWith(null))).toBe(false);
  });
});

describe("SupplierToolsUnavailable", () => {
  it("[OAD-024 AC2] says the screen is not available for this OTA and links the dashboard", () => {
    const page = renderUnavailable();

    const state = within(page).getByRole("region", { name: TOOLS_UNAVAILABLE_STRINGS.title });
    expect(state.getAttribute("data-state")).toBe("tools-unavailable");
    expect(within(state).getByRole("heading", { level: 1 }).textContent).toBe("Not available for this OTA");
    expect(state.textContent).toContain("This part of the console is not available for this OTA.");
    const link = within(state).getByRole("link", { name: "Go to the dashboard" });
    expect(TOOLS_UNAVAILABLE_HREF).toBe("/");
    expect(link.getAttribute("href")).toBe("/");
  });

  it("[OAD-024 AC2] is not the permission refusal, and names no supplier", () => {
    const page = renderUnavailable();

    // The permission refusal is an alert naming the permission (components/error-state.tsx); this is neither.
    expect(within(page).queryByRole("alert")).toBeNull();
    expect(page.textContent).not.toMatch(/permission|forbidden|not allowed/i);
    expect(page.textContent).not.toMatch(/amadeus|pkfare|supplier/i);
    // Nothing to submit, and no request id: it is not an error.
    expect(page.querySelectorAll("form, button")).toHaveLength(0);
    expect(page.textContent).not.toContain("Request id");
  });
});
