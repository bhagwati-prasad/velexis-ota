import type { components } from "@velexis/api-types/platform";
import type { PlatformErrorCode } from "@velexis/errors";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import { LiveAccessForm } from "@/app/(app)/otas/[tenantId]/suppliers/live-access-form";
import { OwnCredentialsForm } from "@/app/(app)/otas/[tenantId]/suppliers/own-credentials-form";
import { AmadeusSettingsForm } from "@/app/(app)/otas/[tenantId]/suppliers/settings-form";
import { byEnvironment, ConnectionCard, type AmadeusConnection } from "@/components/connection-card";
import { NotAllowed } from "@/components/not-allowed";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { createPlatformApi, platformApi, type ApiResult } from "@/lib/api";
import { getConfig } from "@/lib/config";
import { errorMessage } from "@/lib/errors";
import { can, otaPath, type MilestoneFeatures } from "@/lib/roles";
import { AMADEUS_SETTINGS_STRINGS, AMADEUS_STRINGS, SUPPLIERS_STRINGS } from "@/lib/strings";
import { requireTenant, type Tenant } from "@/lib/tenant";

export const metadata: Metadata = { title: SUPPLIERS_STRINGS.title };

type AmadeusConnectionList = components["schemas"]["AmadeusConnectionList"];
type SuppliersPage = components["schemas"]["SuppliersPage"];
type VelexisSupply = components["schemas"]["VelexisSupply"];
type OwnSupplierAccount = components["schemas"]["OwnSupplierAccount"];
type LiveAccess = VelexisSupply["liveAccess"];
type AutomatedProcess = components["schemas"]["AmadeusAutomatedProcessDefault"];
type Environment = components["schemas"]["Environment"];

const SETTINGS = AMADEUS_SETTINGS_STRINGS;

/**
 * `listAmadeusConnections` (owners, admins and finance members). An ended session goes to sign-in and back to this
 * page, an unverified account to `/verify-pending`, an OTA the caller is no member of (any more) to the not-found
 * page; other failures (a role changed in the meantime, a rate limit, the API down) are returned for the page to show
 * the portal's message.
 */
async function loadConnections(tenantId: string): Promise<ApiResult<AmadeusConnectionList>> {
  const api = await platformApi();
  const result = await api.GET("/v1/tenants/{tenantId}/amadeus-connections", {
    params: { path: { tenantId } },
  });
  if (result.error !== undefined) {
    const { code } = result.error;
    if (code === "UNAUTHENTICATED" || code === "TOKEN_EXPIRED") {
      redirect(`/sign-in?${new URLSearchParams({ next: otaPath(tenantId, "/suppliers") }).toString()}`);
    }
    if (code === "EMAIL_NOT_VERIFIED") {
      redirect("/verify-pending");
    }
    if (code === "NOT_FOUND") {
      notFound();
    }
  }
  return result;
}

/**
 * `getSuppliersPage` (PBE-085; the roles of `listAmadeusConnections`): the OTA's Velexis supply, one state per
 * environment with the supply ids, and the live access, never a supplier name, an office id or a host; and the
 * descriptors of the own-account sections (`ownAccounts`: the Amadeus entry while `FEATURE_OWN_AMADEUS` is on). The
 * failures are those of `loadConnections`.
 */
async function loadSuppliers(tenantId: string): Promise<ApiResult<SuppliersPage>> {
  const api = await platformApi();
  const result = await api.GET("/v1/tenants/{tenantId}/suppliers", { params: { path: { tenantId } } });
  if (result.error !== undefined) {
    const { code } = result.error;
    if (code === "UNAUTHENTICATED" || code === "TOKEN_EXPIRED") {
      redirect(`/sign-in?${new URLSearchParams({ next: otaPath(tenantId, "/suppliers") }).toString()}`);
    }
    if (code === "EMAIL_NOT_VERIFIED") {
      redirect("/verify-pending");
    }
    if (code === "NOT_FOUND") {
      notFound();
    }
  }
  return result;
}

/**
 * The section "Velexis" (PFE-032 step 3; PADR-0020 item 11; multi-supplier plan §4.5): the state of each environment
 * and its supply ids, from `getSuppliersPage`'s answer alone, so it names no supplier, office id or host. The live
 * access request (`children`, PFE-032 step 4) sits in it. A failed read shows the portal's message.
 */
function VelexisSection({
  supply,
  error,
  children,
}: {
  readonly supply: VelexisSupply | undefined;
  readonly error: ReactNode;
  readonly children: ReactNode;
}) {
  const STRINGS = SUPPLIERS_STRINGS;
  return (
    <section
      aria-labelledby="velexis-supply-title"
      data-velexis-supply=""
      className="grid content-start gap-4 rounded-xl border bg-card p-5 text-card-foreground shadow-xs"
    >
      <div className="grid gap-1">
        <h2 id="velexis-supply-title" className="text-lg font-semibold tracking-tight">
          {STRINGS.velexisTitle}
        </h2>
        <p className="text-sm text-muted-foreground">{STRINGS.velexisIntro}</p>
      </div>
      {supply === undefined ? (
        error
      ) : (
        <dl className="grid gap-4 sm:grid-cols-2">
          {supply.environments.map((entry) => (
            <div key={entry.environment} className="grid gap-1" data-velexis-environment={entry.environment}>
              <dt className="font-medium">{STRINGS.environmentTitle(entry.environment)}</dt>
              <dd className="text-sm" data-velexis-state={entry.state}>
                {labelOf(STRINGS.states, entry.state)}
              </dd>
              <dd className="text-sm text-muted-foreground">
                {entry.supplyIds.length === 0 ? (
                  STRINGS.noSupplyIds
                ) : (
                  <>
                    <span>{STRINGS.supplyIdsLabel(entry.supplyIds.length)} </span>
                    {entry.supplyIds.map((supplyId, index) => (
                      <span key={supplyId}>
                        {index > 0 ? ", " : ""}
                        <code className="font-mono" data-supply-id="">
                          {supplyId}
                        </code>
                      </span>
                    ))}
                  </>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {children}
    </section>
  );
}

/** Answers of `getMe` that mean the session is over: sign in again. */
const SESSION_ENDED: ReadonlySet<PlatformErrorCode> = new Set<PlatformErrorCode>([
  "UNAUTHENTICATED",
  "TOKEN_EXPIRED",
]);

/** Every M5 switch off: what the page assumes when `getMe` fails. */
const NO_FEATURES: MilestoneFeatures = {
  stripeBilling: false,
  ownStripe: false,
  settlements: false,
  ownAmadeus: false,
  customDomains: false,
  liveSwitch: false,
};

/**
 * The milestone switches of PADR-0015 from `getMe` (`features.liveSwitch` for live access, `features.ownAmadeus` for
 * the OTA's own credentials; PFE-023). An ended session goes to sign-in and back to this page, an unverified account to
 * `/verify-pending`; any other failure hides the M5 parts, as a switch that is off does, and the rest of the page stays.
 */
async function loadFeatures(tenantId: string): Promise<MilestoneFeatures> {
  const api = await platformApi();
  const me = await api.GET("/v1/me");
  if (me.error === undefined) {
    return me.data.features;
  }
  if (SESSION_ENDED.has(me.error.code)) {
    redirect(`/sign-in?${new URLSearchParams({ next: otaPath(tenantId, "/suppliers") }).toString()}`);
  }
  if (me.error.code === "EMAIL_NOT_VERIFIED") {
    redirect("/verify-pending");
  }
  return NO_FEATURES;
}

/**
 * Whether `listPlans` says the OTA's plan has no live mode (`limits.liveMode` false), so live access is not offered.
 * `listPlans` is public: the call carries no access token, only the end-user headers of PADR-0019. A plan it does not
 * list (not public) or a failed call leaves the decision to the API, which answers `FEATURE_DISABLED` then.
 */
async function planWithoutLiveMode(planCode: string): Promise<boolean> {
  const settings = getConfig();
  const api = createPlatformApi({
    baseUrl: settings.PLATFORM_API_URL,
    bffKey: settings.PLATFORM_BFF_KEY,
    requestHeaders: await headers(),
  });
  const plans = await api.GET("/v1/plans");
  const plan = plans.data?.data.find((candidate) => candidate.code === planCode);
  return plan !== undefined && !plan.limits.liveMode;
}

/** The environments of the OTA's own credentials, in the page's order. */
const ENVIRONMENTS: readonly Environment[] = ["test", "live"];

/** A label of `labels`, or the raw value of a newer API the portal has no words for. */
function labelOf(labels: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(labels, value) ? (labels[value] ?? value) : value;
}

function notSet(): ReactNode {
  return <span className="text-muted-foreground">{SETTINGS.notSet}</span>;
}

/** An automated process in words: "At once, queue 8, category 0, office NCE1A0955, after 2 days, remark “…”". */
function automatedProcessWords(entry: AutomatedProcess): string {
  return SETTINGS.joined([
    labelOf(SETTINGS.automatedCodes, entry.code),
    ...(entry.queue?.number === undefined ? [] : [SETTINGS.viewQueue(entry.queue.number)]),
    ...(entry.queue?.category === undefined ? [] : [SETTINGS.viewCategory(entry.queue.category)]),
    ...(entry.officeId === undefined ? [] : [SETTINGS.viewOffice(entry.officeId)]),
    ...(entry.delay === undefined ? [] : [SETTINGS.viewDelay(entry.delay)]),
    ...(entry.text === undefined || entry.text === "" ? [] : [SETTINGS.viewText(entry.text)]),
  ]);
}

/**
 * The settings of a connection as text, for finance members (PFE-018 step 2): the same values the form edits, without
 * a field or a button. A server component.
 */
function SettingsView({ connection }: { readonly connection: AmadeusConnection }) {
  const { ticketingDefaults: defaults, monitoredQueues } = connection;
  const agreement = defaults.ticketingAgreement;
  const automated = defaults.automatedProcess ?? [];
  const details: { id: string; term: string; value: ReactNode }[] = [
    { id: "defaultOffice", term: SETTINGS.defaultOfficeLabel, value: connection.defaultOfficeId ?? notSet() },
    { id: "queuingOffice", term: SETTINGS.queuingOfficeLabel, value: connection.queuingOfficeId ?? notSet() },
    { id: "ownerOffice", term: SETTINGS.ownerOfficeLabel, value: connection.ownerOfficeId ?? notSet() },
    {
      id: "agreement",
      term: SETTINGS.agreementLabel,
      value:
        agreement === undefined
          ? notSet()
          : SETTINGS.joined([
              labelOf(SETTINGS.agreementOptions, agreement.option),
              ...(agreement.delay === undefined ? [] : [SETTINGS.viewDelay(agreement.delay)]),
            ]),
    },
    {
      id: "issue",
      term: SETTINGS.issueLabel,
      value: defaults.issue === undefined ? notSet() : labelOf(SETTINGS.issueOptions, String(defaults.issue)),
    },
    {
      id: "automatedProcess",
      term: SETTINGS.automatedTitle,
      value:
        automated.length === 0 ? (
          <span className="text-muted-foreground">{SETTINGS.automatedNone}</span>
        ) : (
          <ul className="grid gap-1">
            {automated.map((entry, index) => (
              // The entries have no id of their own; their order is the order Amadeus gets them in, and the list is
              // rendered once on the server.
              <li key={index}>{automatedProcessWords(entry)}</li>
            ))}
          </ul>
        ),
    },
  ];
  return (
    <div className="grid gap-4" data-settings-view="">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-sm">
        {details.map((detail) => (
          <div key={detail.id} className="contents" data-setting={detail.id}>
            <dt className="text-muted-foreground">{detail.term}</dt>
            <dd className="min-w-0 break-words">{detail.value}</dd>
          </div>
        ))}
      </dl>
      {monitoredQueues.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-setting="monitoredQueues">
          {SETTINGS.queuesNone}
        </p>
      ) : (
        <Table data-setting="monitoredQueues">
          <TableCaption className="sr-only">{SETTINGS.monitoredCaption(connection.environment)}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{SETTINGS.officeLabel}</TableHead>
              <TableHead scope="col">{SETTINGS.queueIdLabel}</TableHead>
              <TableHead scope="col">{SETTINGS.categoryLabel}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {monitoredQueues.map((queue) => (
              <TableRow key={`${queue.officeId}:${queue.queueId}:${queue.category}`}>
                <TableCell>{queue.officeId}</TableCell>
                <TableCell>{queue.queueId}</TableCell>
                <TableCell>{queue.category}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/**
 * The settings of one connection (PFE-018; flows/amadeus-connection.md §E; PF-53): owners and admins get the form
 * (`AmadeusSettingsForm`), finance members the same values as text with a note that only owners and admins change them.
 * A connection without an office (still waiting for one) has nothing to choose yet. Since PFE-033 it sits in the
 * section "Amadeus", so its heading is a level-3 one.
 */
function SettingsSection({
  tenant,
  connection,
}: {
  readonly tenant: Tenant;
  readonly connection: AmadeusConnection;
}) {
  const titleId = `amadeus-settings-${connection.environment}-title`;
  const manage = can(tenant.myRole, "manageConnections");
  let content: ReactNode;
  if (connection.officeIds.length === 0) {
    content = <p className="text-sm text-muted-foreground">{SETTINGS.noOffices}</p>;
  } else if (manage) {
    content = (
      <AmadeusSettingsForm
        tenantId={tenant.id}
        labelledBy={titleId}
        connection={connection}
        tenantStatus={tenant.status}
      />
    );
  } else {
    content = (
      <>
        <SettingsView connection={connection} />
        <p className="text-sm text-muted-foreground" data-settings-role-note="">
          {SETTINGS.roleNote}
        </p>
      </>
    );
  }
  return (
    <section
      aria-labelledby={titleId}
      data-amadeus-settings={connection.environment}
      className="grid content-start gap-4 rounded-xl border bg-card p-5 text-card-foreground shadow-xs"
    >
      <div className="grid gap-1">
        <h3 id={titleId} className="text-lg font-semibold tracking-tight">
          {SETTINGS.title(connection.environment)}
        </h3>
        <p className="text-sm text-muted-foreground">{SETTINGS.intro}</p>
      </div>
      {content}
    </section>
  );
}

/**
 * The live access request in the section "Velexis" (PFE-023; PFE-032 step 4), behind `features.liveSwitch`: while the
 * live access is not `granted` (`getSuppliersPage`'s `liveAccess`) and the OTA has no live connection of its own, or
 * the request was made. Owners get the request (unless `listPlans` says the plan has no live mode), the other roles
 * read that an owner requests it. Since PFE-032 `listAmadeusConnections` lists the OTA's own connections only, so a
 * live one there means the OTA brought its own live credentials; the request itself is `liveAccess` (PFE-033 removed
 * the branch that read it from a Velexis connection of the list, which the API no longer answers).
 */
async function liveAccessSection(
  tenant: Tenant,
  connections: readonly AmadeusConnection[],
  features: MilestoneFeatures,
  liveAccess: LiveAccess | undefined,
): Promise<ReactNode> {
  const live = connections.find((connection) => connection.environment === "live");
  const liveRequested = liveAccess === "requested";
  if (!features.liveSwitch || liveAccess === "granted" || (live !== undefined && !liveRequested)) {
    return null;
  }
  const isOwner = tenant.myRole === "owner";
  // The plan is asked only when the request would be offered.
  const withoutLive =
    isOwner && !liveRequested && live === undefined && tenant.status === "active"
      ? await planWithoutLiveMode(tenant.planCode)
      : false;
  return (
    <LiveAccessForm
      tenantId={tenant.id}
      tenantStatus={tenant.status}
      isOwner={isOwner}
      requested={liveRequested}
      planWithoutLive={withoutLive}
    />
  );
}

/** What an own-account section is rendered from (PFE-033 step 1). */
interface OwnAccountSectionProps {
  /** The supplier's entry of `getSuppliersPage`'s `ownAccounts`: its id and its name, the section's title. */
  readonly account: OwnSupplierAccount;
  readonly tenant: Tenant;
  readonly features: MilestoneFeatures;
  /** `listAmadeusConnections`: the OTA's own connections, or the failure the section shows. */
  readonly connections: ApiResult<AmadeusConnectionList>;
}

/**
 * The section "Amadeus" (PFE-033 step 2; PADR-0020 item 11; multi-supplier plan §4.5): today's parts for an OTA's own
 * Amadeus account, with the behaviour they had below the section "Velexis" (PFE-032 step 5), titled with the
 * descriptor's name:
 *
 * - the cards of the OTA's own connections (`listAmadeusConnections`, own connections only since PFE-032), test first,
 *   with their offices; a failed read shows the portal's message in their place;
 * - **own credentials** (owners and admins): one form per environment, test then live, each with the submission being
 *   verified and the form behind "Use my own Amadeus credentials" (`submitAmadeusCredentials`, with the step-up). An
 *   environment without a connection of its own has one too: applied own credentials create it, or replace the
 *   Velexis connection of that environment (PADR-0012 item 4). The live form also needs `features.liveSwitch` (the API
 *   answers `FEATURE_DISABLED` without it; FIX-W40-PLATFORM, lead decision (2g) of 2026-11-03);
 * - the settings of each connection: owners and admins change the default, queuing and owner offices, the ticketing
 *   defaults and the monitored queues (`updateAmadeusConnection`, PFE-018), finance members read them.
 *
 * Nothing new is built for own accounts (step 4): no selection, no second connection beside Velexis supply and no
 * PKFare form (milestone M8: PBE-103, PBE-104, PFE-034). Its heading is the section's one level-2 heading; the cards,
 * forms and settings below it have level-3 headings. The intro's words, `data-own-account` and the heading levels are
 * Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it.
 * 2026-12-02: accepted with the owner's go for wave 80.
 */
function AmadeusSection({ account, tenant, features, connections }: OwnAccountSectionProps) {
  const titleId = `own-account-${account.supplierId}-title`;
  const ordered = connections.error === undefined ? byEnvironment(connections.data.data) : [];
  // Without the connections the section cannot tell what the OTA has: the forms wait for a page that has them.
  const ownCredentials =
    connections.error === undefined && features.ownAmadeus && can(tenant.myRole, "manageConnections")
      ? ENVIRONMENTS.filter((environment) => environment === "test" || features.liveSwitch).map(
          (environment) => (
            <OwnCredentialsForm
              key={environment}
              tenantId={tenant.id}
              environment={environment}
              tenantStatus={tenant.status}
              connection={ordered.find((connection) => connection.environment === environment) ?? null}
            />
          ),
        )
      : null;
  return (
    <section
      aria-labelledby={titleId}
      data-own-account={account.supplierId}
      className="grid content-start gap-4"
    >
      <div className="grid gap-1">
        <h2 id={titleId} className="text-xl font-semibold tracking-tight">
          {account.name}
        </h2>
        <p className="text-sm text-muted-foreground">{AMADEUS_STRINGS.intro}</p>
      </div>
      {connections.error !== undefined ? (
        <Alert variant="destructive">
          <AlertTitle>{AMADEUS_STRINGS.unavailableTitle}</AlertTitle>
          <AlertDescription>{errorMessage(connections.error)}</AlertDescription>
        </Alert>
      ) : ordered.length === 0 ? null : (
        <div className="grid gap-4 md:grid-cols-2">
          {ordered.map((connection) => (
            <ConnectionCard
              key={connection.id}
              kind="amadeus"
              connection={connection}
              timeZone={tenant.timeZone}
              headingLevel={3}
            />
          ))}
        </div>
      )}
      {ownCredentials}
      {ordered.map((connection) => (
        <SettingsSection key={connection.id} tenant={tenant} connection={connection} />
      ))}
    </section>
  );
}

/** How the page renders the descriptor of one supplier of `ownAccounts`. */
interface OwnAccountSection {
  /** The milestone switch of `getMe` that opens the section (PADR-0015), the one the descriptor mirrors. */
  readonly feature: keyof MilestoneFeatures;
  readonly Section: (props: OwnAccountSectionProps) => ReactNode;
}

/**
 * The own-account sections of the page, by supplier (PFE-033 step 1): the descriptor `amadeus` renders the section
 * "Amadeus" while `features.ownAmadeus` is on. A lookup per supplier, as the platform backend's `OWN_ACCOUNT_SWITCHES`
 * (`suppliers-page.service.ts`) maps a supplier to its switch; the owner's go for wave 76 accepted that one as the
 * lead's reading that it is no flow branch of the kind plan §4.2 forbids (the owner may still object). A descriptor of a
 * supplier without an entry here (a newer API's) renders nothing, so no PKFare text or form appears before PFE-034
 * (milestone M8). Both the descriptor and the switch must say so: a failed `getMe` (every switch off) or a failed
 * `getSuppliersPage` (no descriptor) shows no own-account part. The lookup is Proposed (lead), made after the owner's
 * go for wave 79 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's
 * go for wave 80.
 */
const OWN_ACCOUNT_SECTIONS: ReadonlyMap<string, OwnAccountSection> = new Map<string, OwnAccountSection>([
  ["amadeus", { feature: "ownAmadeus", Section: AmadeusSection }],
]);

/**
 * `/otas/[tenantId]/suppliers` (PFE-032 and PFE-033; PADR-0020 item 11; multi-supplier plan §4.5 and §4.7, SP-13 and
 * SP-14; README §2 Signed in; flows/amadeus-connection.md §B to §E; PF-50 to PF-53): the Suppliers page for owners,
 * admins and finance members. First the section "Velexis" from `getSuppliersPage` (one state per environment and the
 * supply ids, never a supplier name, office id or host) with the live access request in it (`liveAccessSection`), then
 * one section per descriptor of `getSuppliersPage`'s `ownAccounts`, titled with the supplier's name
 * (`OWN_ACCOUNT_SECTIONS`). At launch that is the section "Amadeus" at most, and only while `FEATURE_OWN_AMADEUS` is on
 * (`features.ownAmadeus`, which the descriptor mirrors); the switch is off at launch, and while it is off no own-account
 * part renders, so an existing own connection has no view in the portal (PFE-033's note of 2026-11-25). `/amadeus`
 * redirects here. The tenant comes from the layout's `getTenant` (the same request's cached answer); another role gets
 * the not-allowed page without a call. The suppliers, the connections (`listAmadeusConnections`) and the M5 switches
 * (`getMe`) are read side by side. The page's words are Proposed (lead), made after the owner's go for wave 76 and named
 * in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then
 * start wave 77").
 */
export default async function SuppliersPage({ params }: Readonly<{ params: Promise<{ tenantId: string }> }>) {
  const { tenantId } = await params;
  const loaded = await requireTenant(tenantId);
  if (loaded.error !== undefined) {
    // The layout renders the portal's message for this failure in place of the page.
    return null;
  }
  const { tenant } = loaded;
  if (!can(tenant.myRole, "viewConnections")) {
    return <NotAllowed tenantId={tenant.id} role={tenant.myRole} />;
  }
  const [suppliers, connections, features] = await Promise.all([
    loadSuppliers(tenant.id),
    loadConnections(tenant.id),
    loadFeatures(tenant.id),
  ]);
  const supply = suppliers.error === undefined ? suppliers.data.velexis : undefined;
  // Without the connections the page cannot tell whether the OTA has a live connection of its own: the live access
  // request waits for a page that has them.
  const live =
    connections.error === undefined
      ? await liveAccessSection(tenant, connections.data.data, features, supply?.liveAccess)
      : null;
  const ownAccounts = suppliers.error === undefined ? suppliers.data.ownAccounts : [];
  const sections = ownAccounts.flatMap((account) => {
    const section = OWN_ACCOUNT_SECTIONS.get(account.supplierId);
    return section !== undefined && features[section.feature] ? [{ account, Section: section.Section }] : [];
  });

  return (
    <div className="mx-auto grid max-w-4xl gap-8">
      <div className="grid gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">{SUPPLIERS_STRINGS.title}</h1>
        <p className="text-muted-foreground">{SUPPLIERS_STRINGS.intro}</p>
      </div>
      <VelexisSection
        supply={supply}
        error={
          suppliers.error === undefined ? null : (
            <Alert variant="destructive">
              <AlertTitle>{SUPPLIERS_STRINGS.unavailableTitle}</AlertTitle>
              <AlertDescription>{errorMessage(suppliers.error)}</AlertDescription>
            </Alert>
          )
        }
      >
        {live}
      </VelexisSection>
      {sections.map(({ account, Section }) => (
        <Section
          key={account.supplierId}
          account={account}
          tenant={tenant}
          features={features}
          connections={connections}
        />
      ))}
    </div>
  );
}
