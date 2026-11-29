// The Amadeus tools of the console (OAD-024; ADR-0030 items 6, 18 and 21; multi-supplier plan §4.7 and §9.3, key
// OS-13): whether this OTA may use them, and the state a tool's page shows when it may not.
//
// `console.auth.me` answers `tenant.supplierTools` (OBE-106): `["amadeus"]` while the OTA has an active Amadeus
// connection of its own in the console's environment, else `[]`, decided by the same rule as the API's refusal of the
// 15 Amadeus tool operations (`403 FEATURE_DISABLED`). The member is optional, as an answer an `Idempotency-Key`
// replays from before it has none, so a missing member means no tools: the console never offers a tool the API would
// refuse.
//
// Without the tools the console hides what only an OTA with its own Amadeus account can use:
//
// - the navigation leaves out PNR lookup, Queues, Shopping and Supplier log (components/console-nav.tsx);
// - `/pnr`, `/queues`, `/queues/[queueId]`, `/shopping` and `/supplier-log` render `SupplierToolsUnavailable` before
//   any other API call (the request's `console.auth.me` is the only one): not the permission refusal, and naming no
//   supplier;
// - the booking page renders no Amadeus order tab, no link to it and no raw view of an Amadeus payload, and never
//   calls `console.bookings.retrieve`; `?tab=amadeus-order` shows the overview (bookings/[bookingId]);
// - the dashboard neither reads nor renders the last queue read (`console.queues.listSnapshots`), so its loads write
//   no `denied` staff action (dashboard-tiles.tsx).
//
// The API stays the authority: hiding is for clarity, and the five pages and the booking page check again on the
// server. The words of the state and the place of its link (the dashboard) are Proposed (lead), made after the owner's
// go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's
// go for wave 74 ("keep the proposals").
//
// Plain data, pure functions and a server-renderable component without state or hooks; its SDK import is a type only.
import type { ConsoleStaffProfile } from "@velexis/ota-sdk";
import Link from "next/link";
import { createElement, type ReactElement } from "react";

/** The supplier tool of the Amadeus screens (`ConsoleTenant.supplierTools`). */
export const AMADEUS_TOOLS = "amadeus";

/** What `hasAmadeusTools` reads of a staff profile: the OTA's `supplierTools` of `console.auth.me`. */
export interface SupplierToolsHolder {
  readonly tenant: { readonly supplierTools?: readonly string[] | undefined };
}

/**
 * Whether the OTA of `profile` may use the Amadeus tools in the console's environment: `tenant.supplierTools` lists
 * `amadeus`. A missing member, a missing profile or anything that is not a list means no.
 */
export function hasAmadeusTools(
  profile: SupplierToolsHolder | ConsoleStaffProfile | null | undefined,
): boolean {
  const tools: unknown = profile?.tenant.supplierTools;
  return Array.isArray(tools) && tools.includes(AMADEUS_TOOLS);
}

/** The route the "not available" state links to: the dashboard, which every role opens. */
export const TOOLS_UNAVAILABLE_HREF = "/";

/** The words of the "not available" state: no supplier named, and not the permission refusal's. */
export const TOOLS_UNAVAILABLE_STRINGS = Object.freeze({
  title: "Not available for this OTA",
  message: "This part of the console is not available for this OTA.",
  dashboard: "Go to the dashboard",
});

const HEADING_ID = "tools-unavailable";
const LINK_CLASS = "text-sm font-medium text-primary underline underline-offset-4";

/**
 * The page of an Amadeus tool for an OTA without the tools (`hasAmadeusTools` false): its title, one sentence and a
 * link to the dashboard. The page renders it before any call of its own.
 */
export function SupplierToolsUnavailable(): ReactElement {
  return createElement(
    "section",
    {
      "aria-labelledby": HEADING_ID,
      "data-state": "tools-unavailable",
      className: "grid max-w-xl gap-3",
    },
    createElement(
      "h1",
      { id: HEADING_ID, className: "text-2xl font-semibold tracking-tight" },
      TOOLS_UNAVAILABLE_STRINGS.title,
    ),
    createElement("p", null, TOOLS_UNAVAILABLE_STRINGS.message),
    createElement(
      "p",
      null,
      createElement(
        Link,
        { href: TOOLS_UNAVAILABLE_HREF, className: LINK_CLASS },
        TOOLS_UNAVAILABLE_STRINGS.dashboard,
      ),
    ),
  );
}
