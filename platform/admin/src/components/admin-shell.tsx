"use client";

import type { components } from "@velexis/api-types/platform";
import Link from "next/link";
import { redirect, usePathname } from "next/navigation";
import { createContext, useContext, useId, type ReactNode } from "react";

import { toneClasses, type StatusTone } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ENVIRONMENT_LABELS,
  NAV_LABELS,
  NAV_SECTION_LABELS,
  RECONCILIATION_LANDING_STRINGS,
  SHELL_STRINGS,
} from "@/lib/strings";
import { cn } from "@/lib/utils";

/** The milestone switches of PADR-0015, from `adminGetMe`. */
export type MilestoneFeatures = components["schemas"]["MilestoneFeatures"];

/** A role on the platform admin surface, from `adminGetMe` (PBE-091): `platform_admin` or `reconciliation`. */
export type AdminRole = components["schemas"]["AdminRole"];

/**
 * The roles of an `adminGetMe` answer without `roles`. The API always answers them since PBE-091; an answer without
 * them comes from an API before PBE-091, when only a platform admin could sign in here (Proposed (lead), made after the
 * owner's go for wave 75 and named in the wave's report, where the owner may change it; 2026-11-30: accepted with the
 * owner's go for wave 76 ("start the next development wave")).
 */
export const ROLES_BEFORE_PBE_091: readonly AdminRole[] = Object.freeze(["platform_admin"]);

/**
 * `APP_ENV` of the admin process, shown as a badge in the shell. The values of `ADMIN_CONFIG_SCHEMA` (lib/config.ts,
 * which client code never imports, not even for a type); the layout passes `getConfig().APP_ENV`, so the type check
 * fails if the two ever differ.
 */
export type AppEnvironment = keyof typeof ENVIRONMENT_LABELS;

/** One entry of the navigation: an area of README §2. */
export type NavId = keyof typeof NAV_LABELS;
/** One group of entries. */
export type NavSectionId = keyof typeof NAV_SECTION_LABELS;

interface NavRule {
  readonly href: string;
  /**
   * The milestone switches of an M5 area (PADR-0015 item 3): the entry shows when one of them is on, and is hidden
   * while all are off. M1 areas have none and always show.
   */
  readonly features?: readonly (keyof MilestoneFeatures)[];
}

/**
 * Every area of README §2, grouped as the navigation shows them. The section "Reconciliation" has no entry yet:
 * PAD-022 adds "Cases" and PAD-023 its other pages, and whichever of PAD-022, PAD-023 and PAD-024 merged first created
 * it (PAD-024 step 3). A section without an entry is left out of the menu.
 */
const NAV_SECTIONS: readonly { readonly id: NavSectionId; readonly entries: readonly NavId[] }[] = [
  { id: "overview", entries: ["dashboard"] },
  { id: "tenants", entries: ["tenants", "provisioningJobs", "queues"] },
  { id: "billing", entries: ["plans", "subscriptions", "invoices", "stripeEvents"] },
  { id: "amadeus", entries: ["amadeusAccounts", "amadeusOffices"] },
  { id: "payments", entries: ["settlements", "domains"] },
  { id: "people", entries: ["accounts", "admins", "audit"] },
  { id: "reconciliation", entries: [] },
];

/**
 * Who sees a section (PAD-024 step 3, PADR-0021 item 4): the section "Reconciliation" is the reconciliation role's,
 * every other section the platform admin's. A role holder who is no platform admin sees "Reconciliation" only, a
 * platform admin without the role every other section, and a person with both roles all of them. The rule is keyed by
 * section, so a new entry follows its section's role, and a new section (PAD-018's "Suppliers", with PBE-099's
 * "Disclosures") is the platform admin's without a change here. The API decides what each person may do; the menu only
 * shows it.
 */
function sectionRole(id: NavSectionId): AdminRole {
  return id === "reconciliation" ? "reconciliation" : "platform_admin";
}

/** The sections `roles` may see, in display order, whether or not they have an entry yet. */
export function sectionsFor(roles: readonly AdminRole[]): NavSectionId[] {
  return NAV_SECTIONS.filter((section) => roles.includes(sectionRole(section.id))).map(
    (section) => section.id,
  );
}

/**
 * Where each area lives and which switch it needs. Invoices come from Stripe Billing; the Stripe event inbox serves
 * both Stripe Billing and the OTAs' own Stripe accounts (the dashboard counts its failures while either is on).
 */
const NAV_RULES: Readonly<Record<NavId, NavRule>> = {
  dashboard: { href: "/" },
  tenants: { href: "/tenants" },
  provisioningJobs: { href: "/provisioning-jobs" },
  queues: { href: "/queues" },
  plans: { href: "/plans" },
  subscriptions: { href: "/subscriptions" },
  invoices: { href: "/invoices", features: ["stripeBilling"] },
  stripeEvents: { href: "/stripe-events", features: ["stripeBilling", "ownStripe"] },
  amadeusAccounts: { href: "/amadeus/accounts" },
  amadeusOffices: { href: "/amadeus/offices" },
  settlements: { href: "/settlements", features: ["settlements"] },
  domains: { href: "/domains", features: ["customDomains"] },
  accounts: { href: "/accounts" },
  admins: { href: "/admins" },
  audit: { href: "/audit" },
};

/** A navigation entry to render. */
export interface NavEntry {
  readonly id: NavId;
  readonly href: string;
}

/** A group of entries to render; a group whose areas are all switched off is left out. */
export interface NavSection {
  readonly id: NavSectionId;
  readonly entries: readonly NavEntry[];
}

function isVisible(rule: NavRule, features: MilestoneFeatures): boolean {
  return rule.features === undefined || rule.features.some((feature) => features[feature]);
}

/**
 * The navigation of a person with `roles` (PAD-024: the sections of `sectionsFor`), with the milestone switches of
 * `features` applied (PADR-0015 item 3).
 */
export function adminNavigation(
  features: MilestoneFeatures,
  roles: readonly AdminRole[] = ROLES_BEFORE_PBE_091,
): NavSection[] {
  const shown = new Set(sectionsFor(roles));
  return NAV_SECTIONS.filter((section) => shown.has(section.id))
    .map((section) => ({
      id: section.id,
      entries: section.entries
        .filter((id) => isVisible(NAV_RULES[id], features))
        .map((id) => ({ id, href: NAV_RULES[id].href })),
    }))
    .filter((section) => section.entries.length > 0);
}

/** The first entry of the section "Reconciliation" of `sections`, where a role holder lands (PAD-024 step 4). */
export function reconciliationLanding(sections: readonly NavSection[]): NavEntry | undefined {
  return sections.find((section) => section.id === "reconciliation")?.entries[0];
}

/**
 * The navigation of the signed-in person, as `AdminShell` shows it, for the client components inside the shell
 * (`ReconciliationLanding`). Outside the shell it is empty.
 */
export const NavigationContext = createContext<readonly NavSection[]>([]);

/**
 * `/` for a holder of the reconciliation role who is no platform admin (PAD-024 step 4; the dashboard renders it when
 * `adminGetDashboard` answers `403 platform_admin_required`): it sends them on to the first entry of the section
 * "Reconciliation" of their menu, or, while the section has no entry yet, says that the area is not built yet. The
 * words of that page are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where
 * the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
 */
export function ReconciliationLanding() {
  const landing = reconciliationLanding(useContext(NavigationContext));
  if (landing !== undefined) {
    redirect(landing.href);
  }
  return (
    <div className="mx-auto grid max-w-6xl gap-2" data-landing="reconciliation">
      <h1 className="text-3xl font-semibold tracking-tight">{RECONCILIATION_LANDING_STRINGS.title}</h1>
      <p className="text-muted-foreground">{RECONCILIATION_LANDING_STRINGS.notBuilt}</p>
    </div>
  );
}

/** `href` is the page of `pathname` or one of its parents; the dashboard `/` only matches itself. */
function matches(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** The entry that is the current page: the most specific `href` that is the page or one of its parents. */
export function currentNavEntry(sections: readonly NavSection[], pathname: string): NavEntry | undefined {
  return sections
    .flatMap((section) => section.entries)
    .filter((entry) => matches(pathname, entry.href))
    .sort((left, right) => right.href.length - left.href.length)[0];
}

const ENVIRONMENT_TONES: Readonly<Record<AppEnvironment, StatusTone>> = {
  development: "info",
  test: "warning",
  production: "danger",
};

/** The `APP_ENV` badge: production stands out, so nobody takes it for a test system. */
export function EnvironmentBadge({
  environment,
  className,
}: {
  readonly environment: AppEnvironment;
  readonly className?: string;
}) {
  return (
    <Badge
      variant="outline"
      data-environment={environment}
      className={cn(toneClasses(ENVIRONMENT_TONES[environment]), className)}
    >
      <span className="sr-only">{SHELL_STRINGS.environmentLabel}: </span>
      {ENVIRONMENT_LABELS[environment]}
    </Badge>
  );
}

function SideNav({ sections }: { readonly sections: readonly NavSection[] }) {
  const pathname = usePathname() ?? "";
  const idPrefix = useId();
  const current = currentNavEntry(sections, pathname)?.href;
  return (
    <nav aria-label={SHELL_STRINGS.navigationLabel} className="grid gap-5">
      {sections.map((section) => {
        const headingId = `${idPrefix}-${section.id}`;
        return (
          <section key={section.id} aria-labelledby={headingId} className="grid gap-1">
            <h2
              id={headingId}
              className="px-3 text-xs font-medium tracking-wide text-muted-foreground uppercase"
            >
              {NAV_SECTION_LABELS[section.id]}
            </h2>
            <ul className="grid gap-0.5">
              {section.entries.map((entry) => {
                const isCurrent = entry.href === current;
                return (
                  <li key={entry.id}>
                    <Link
                      href={entry.href}
                      aria-current={isCurrent ? "page" : undefined}
                      className={cn(
                        "block rounded-md px-3 py-2 text-sm text-sidebar-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/50",
                        isCurrent && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                      )}
                    >
                      {NAV_LABELS[entry.id]}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </nav>
  );
}

export interface AdminShellProps {
  /** The signed-in admin, from `adminGetMe`. */
  readonly admin: { readonly fullName: string; readonly email: string };
  /** The milestone switches of `adminGetMe` (PADR-0015): the M5 areas are hidden while theirs are off. */
  readonly features: MilestoneFeatures;
  /**
   * The roles of `adminGetMe` (PBE-091): the menu shows the sections of each (PAD-024). Without them, the roles of an
   * answer before PBE-091 (`ROLES_BEFORE_PBE_091`).
   */
  readonly roles?: readonly AdminRole[] | undefined;
  /** `APP_ENV` of this process. */
  readonly environment: AppEnvironment;
  readonly children: ReactNode;
}

/**
 * The signed-in layout of the platform admin (README §3): the sidebar with the product name and the navigation of
 * every area of README §2 that the person's roles show (PAD-024; M5 areas only with their switch on), a header with
 * the environment badge, the signed-in admin and "Sign out", and the page as `<main id="main-content">`, the target of
 * the root layout's skip link (pages inside the shell render no `<main>` of their own). The page's client components
 * read the same navigation from `NavigationContext`. It holds no token or secret: the name, the e-mail address, the
 * roles, the switches and `APP_ENV` are all it gets.
 */
export function AdminShell({ admin, features, roles, environment, children }: AdminShellProps) {
  const sections = adminNavigation(features, roles ?? ROLES_BEFORE_PBE_091);
  return (
    <NavigationContext.Provider value={sections}>
      <div className="min-h-dvh md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
        <div className="border-b border-sidebar-border bg-sidebar text-sidebar-foreground md:border-r md:border-b-0">
          <div className="flex flex-col gap-4 p-4 md:sticky md:top-0 md:max-h-dvh md:overflow-y-auto">
            <Link href="/" className="px-3 text-lg font-semibold tracking-tight">
              {SHELL_STRINGS.productName}
            </Link>
            <SideNav sections={sections} />
          </div>
        </div>
        <div className="flex min-w-0 flex-col">
          <header className="flex items-center justify-between gap-4 border-b px-6 py-3">
            <EnvironmentBadge environment={environment} />
            <div className="flex min-w-0 items-center gap-4">
              <div className="min-w-0 text-right text-sm">
                <p className="truncate font-medium">
                  <span className="sr-only">{SHELL_STRINGS.signedInAs} </span>
                  {admin.fullName}
                </p>
                <p className="truncate text-muted-foreground">{admin.email}</p>
              </div>
              {/* A plain POST to the sign-out route handler (README §4), which checks Origin and clears the cookies. */}
              <form action="/sign-out" method="post">
                <Button type="submit" variant="outline" size="sm">
                  {SHELL_STRINGS.signOut}
                </Button>
              </form>
            </div>
          </header>
          <main id="main-content" tabIndex={-1} className="flex-1 px-6 py-8 focus:outline-none">
            {children}
          </main>
        </div>
      </div>
    </NavigationContext.Provider>
  );
}
