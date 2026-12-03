import type { components } from "@velexis/api-types/platform";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import type { ConnectionSettingsValues } from "@/app/(app)/tenants/[tenantId]/actions";
import { AssignOfficeForm, type OfficeOption } from "@/app/(app)/tenants/[tenantId]/assign-office-form";
import { ConnectionSettingsForm } from "@/app/(app)/tenants/[tenantId]/connection-settings-form";
import { ConnectionStatusForm } from "@/app/(app)/tenants/[tenantId]/connection-status-form";
import { DailyLimitForm } from "@/app/(app)/tenants/[tenantId]/daily-limit-form";
import { NotesForm } from "@/app/(app)/tenants/[tenantId]/notes-form";
import { PayoutAccountPanel } from "@/app/(app)/tenants/[tenantId]/payout-account";
import { SupplyIdLookupForm, RotateSupplyIdForm } from "@/app/(app)/tenants/[tenantId]/supply-id-form";
import { SupplySourceStateForm } from "@/app/(app)/tenants/[tenantId]/supply-source-form";
import { MigrateForm, SuspendResumeForm } from "@/app/(app)/tenants/[tenantId]/suspend-form";
import { TenantTabs, type TenantTab } from "@/app/(app)/tenants/[tenantId]/tabs";
import { DateTime } from "@/components/date-time";
import { JsonView } from "@/components/json-view";
import { MaskedValue } from "@/components/masked-value";
import { StatusBadge } from "@/components/status-badge";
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
import { platformApi, type PlatformApi } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
  AUDIT_ACTOR_LABELS,
  BILLING_INTERVAL_LABELS,
  BILLING_NOTICE_LABELS,
  BILLING_PROVIDER_LABELS,
  CONNECTION_SETTINGS_STRINGS,
  CREDENTIAL_SOURCE_LABELS,
  DAILY_LIMIT_STRINGS,
  DOMAIN_KIND_LABELS,
  DOMAIN_PURPOSE_LABELS,
  JOB_KIND_LABELS,
  LIFECYCLE_STRINGS,
  MIGRATE_STRINGS,
  PAYMENT_ACCOUNT_MODE_LABELS,
  PAYMENT_PROVIDER_LABELS,
  ROLE_LABELS,
  STATUS_LABELS,
  SUBSCRIPTION_BANNER_LABELS,
  SUPPLIER_ENVIRONMENT_LABELS,
  SUPPLY_ACCOUNT_LABELS,
  SUPPLY_ACCOUNT_SHORT_LABELS,
  SUPPLY_ID_STRINGS,
  SUPPLY_STOP_LABELS,
  SUPPLY_STRINGS,
  SUSPENSION_REASON_LABELS,
  TENANT_ACTION_STRINGS,
  TENANT_DETAIL_STRINGS as S,
  TENANT_TAB_LABELS,
  formatCount,
} from "@/lib/strings";

export const metadata: Metadata = { title: S.title };

type Schemas = components["schemas"];
type TenantDetail = Schemas["AdminTenantDetail"];
type AdminTenant = Schemas["AdminTenant"];
type Member = Schemas["Member"];
type Invitation = Schemas["Invitation"];
type Subscription = Schemas["Subscription"];
type AmadeusConnection = Schemas["AmadeusConnection"];
type PaymentConnection = Schemas["PaymentConnection"];
type PendingSubmission = Schemas["PendingCredentialSubmission"];
type Domain = Schemas["Domain"];
type Job = Schemas["AdminProvisioningJob"];
type AuditEntry = Schemas["AuditEntry"];
type SupplySource = Schemas["AdminTenantSupplySource"];

// Every value of the platform document has a label: a new one fails the type check until it has one.
const ENVIRONMENTS: Readonly<Record<Schemas["Environment"], string>> = SUPPLIER_ENVIRONMENT_LABELS;
const ROLES: Readonly<Record<Schemas["TenantRole"], string>> = ROLE_LABELS;
const SUSPENSION_REASONS: Readonly<Record<NonNullable<Schemas["SuspensionReason"]>, string>> =
  SUSPENSION_REASON_LABELS;
const BILLING_NOTICES: Readonly<Record<NonNullable<Schemas["BillingNotice"]>, string>> =
  BILLING_NOTICE_LABELS;
const BANNERS: Readonly<Record<NonNullable<Subscription["banner"]>, string>> = SUBSCRIPTION_BANNER_LABELS;
const PROVIDERS: Readonly<Record<Subscription["billingProvider"], string>> = BILLING_PROVIDER_LABELS;
const INTERVALS: Readonly<Record<Schemas["BillingInterval"], string>> = BILLING_INTERVAL_LABELS;
const CREDENTIAL_SOURCES: Readonly<Record<AmadeusConnection["credentialSource"], string>> =
  CREDENTIAL_SOURCE_LABELS;
const ACCOUNT_MODES: Readonly<Record<PaymentConnection["accountMode"], string>> = PAYMENT_ACCOUNT_MODE_LABELS;
const PAYMENT_PROVIDERS: Readonly<Record<PaymentConnection["provider"], string>> = PAYMENT_PROVIDER_LABELS;
const DOMAIN_KINDS: Readonly<Record<Domain["kind"], string>> = DOMAIN_KIND_LABELS;
const DOMAIN_PURPOSES: Readonly<Record<Domain["purpose"], string>> = DOMAIN_PURPOSE_LABELS;
const JOB_KINDS: Readonly<Record<Schemas["ProvisioningJobKind"], string>> = JOB_KIND_LABELS;
const ACTORS: Readonly<Record<Schemas["AuditActorType"], string>> = AUDIT_ACTOR_LABELS;
const SUPPLY_ACCOUNTS: Readonly<Record<SupplySource["credentialSource"], string>> = SUPPLY_ACCOUNT_LABELS;
const SUPPLY_ACCOUNTS_SHORT: Readonly<Record<SupplySource["credentialSource"], string>> =
  SUPPLY_ACCOUNT_SHORT_LABELS;
const SUPPLY_STOPS: Readonly<Record<NonNullable<SupplySource["salesStop"]>, string>> = SUPPLY_STOP_LABELS;
const CONNECTION_STATUSES: Readonly<Record<NonNullable<SupplySource["connectionStatus"]>, string>> =
  STATUS_LABELS.amadeusConnection;

/** `AdminTenantId` of the platform document; another value is no tenant, and the API is not asked. */
const TENANT_ID = /^ten_[0-9A-HJKMNP-TV-Z]{26}$/;

/** A label of `labels`, or the raw value for one this build does not know yet (a newer API). */
function labelOf(labels: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(labels, value) ? (labels[value] ?? value) : value;
}

// ---- Masking ------------------------------------------------------------------------------------------------------

/** Values shorter than this show no characters at all when masked. */
const MASK_MIN_LENGTH = 8;

/** The visible prefixes of Stripe identifiers (`pk_test_`, `acct_`); the rest of the value stays masked. */
const STRIPE_PREFIX = /^(?:pk_(?:test|live)_|acct_)/;

/**
 * The masked shape of an identifier for `MaskedValue`: its Stripe prefix and its last four characters, computed here
 * on the server so the whole value never reaches the page (README §2: connections are masked).
 */
function masked(value: string): { prefix: string | undefined; last4: string | undefined } {
  const prefix = STRIPE_PREFIX.exec(value)?.[0];
  const rest = prefix === undefined ? value : value.slice(prefix.length);
  return { prefix, last4: rest.length >= MASK_MIN_LENGTH ? rest.slice(-4) : undefined };
}

function Masked({ label, value }: { readonly label: string; readonly value: string | null }) {
  if (value === null) {
    return <Muted>{S.none}</Muted>;
  }
  const { prefix, last4 } = masked(value);
  return <MaskedValue label={label} prefix={prefix} last4={last4} />;
}

// ---- Small building blocks ----------------------------------------------------------------------------------------

function Muted({ children }: { readonly children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>;
}

function Mono({ children }: { readonly children: ReactNode }) {
  return <span className="font-mono text-xs break-all">{children}</span>;
}

/** A text value, or "Not set" for `null`. */
function Text({ value, empty = S.notSet }: { readonly value: string | null; readonly empty?: string }) {
  return value === null || value === "" ? <Muted>{empty}</Muted> : <>{value}</>;
}

/** An instant, or `empty` ("Not yet" by default) for `null`. */
function When({ value, empty = S.notYet }: { readonly value: string | null; readonly empty?: string }) {
  return value === null ? <Muted>{empty}</Muted> : <DateTime value={value} />;
}

function YesNo({ value }: { readonly value: boolean }) {
  return <>{value ? S.yes : S.no}</>;
}

/** A description list of label and value pairs. */
function Fields({ children }: { readonly children: ReactNode }) {
  return <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">{children}</dl>;
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Panel({
  id,
  title,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="grid content-start gap-4 rounded-xl border bg-card p-5 text-card-foreground shadow-xs"
    >
      <h2 id={id} className="text-lg font-semibold tracking-tight">
        {title}
      </h2>
      {children}
    </section>
  );
}

const LINK_CLASS = "font-medium underline underline-offset-4";

// ---- Overview -----------------------------------------------------------------------------------------------------

function OverviewPanel({ tenant }: { readonly tenant: AdminTenant }) {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel id="tenant-overview" title={TENANT_TAB_LABELS.overview}>
        <Fields>
          <Field label={S.name}>{tenant.name}</Field>
          <Field label={S.key}>
            <Mono>{tenant.key}</Mono>
          </Field>
          <Field label={S.id}>
            <Mono>{tenant.id}</Mono>
          </Field>
          <Field label={S.legalName}>
            <Text value={tenant.legalName} />
          </Field>
          <Field label={S.status}>
            <StatusBadge kind="tenant" status={tenant.status} />
          </Field>
          {tenant.suspensionReason === null ? null : (
            <Field label={S.suspensionReason}>{labelOf(SUSPENSION_REASONS, tenant.suspensionReason)}</Field>
          )}
          {tenant.suspendedAt === null ? null : (
            <Field label={S.suspendedAt}>
              <DateTime value={tenant.suspendedAt} />
            </Field>
          )}
          {tenant.billingNotice === null ? null : (
            <Field label={S.billingNotice}>{labelOf(BILLING_NOTICES, tenant.billingNotice)}</Field>
          )}
          <Field label={S.plan}>
            <Mono>{tenant.planCode}</Mono>
          </Field>
          <Field label={S.defaultCurrency}>{tenant.defaultCurrency}</Field>
          <Field label={S.country}>
            <Text value={tenant.countryCode} />
          </Field>
          <Field label={S.timeZone}>{tenant.timeZone}</Field>
          <Field label={S.supportEmail}>
            <Text value={tenant.supportEmail} />
          </Field>
          <Field label={S.storefrontEnvironment}>{labelOf(ENVIRONMENTS, tenant.storefrontEnvironment)}</Field>
          <Field label={S.primaryHost}>
            <Mono>{tenant.primaryHost}</Mono>
          </Field>
          <Field label={S.schemaVersion}>
            {tenant.schemaVersion === null ? <Muted>{S.notYet}</Muted> : <Mono>{tenant.schemaVersion}</Mono>}
          </Field>
          <Field label={S.created}>
            <DateTime value={tenant.createdAt} />
          </Field>
          <Field label={S.activated}>
            <When value={tenant.activatedAt} />
          </Field>
          <Field label={S.liveSince}>
            <When value={tenant.liveEnabledAt} />
          </Field>
          <Field label={S.version}>{tenant.version}</Field>
        </Fields>
      </Panel>
      <Panel id="tenant-notes" title={S.notesTitle}>
        <p className="text-sm text-muted-foreground">{S.notesHint}</p>
        {tenant.notes === null || tenant.notes === "" ? (
          <p className="text-sm text-muted-foreground">{S.noNotes}</p>
        ) : (
          <p className="text-sm whitespace-pre-wrap">{tenant.notes}</p>
        )}
        <NotesForm
          tenantId={tenant.id}
          version={tenant.version}
          notes={tenant.notes}
          legalName={tenant.legalName}
        />
      </Panel>
    </div>
  );
}

// ---- Members and invitations --------------------------------------------------------------------------------------

function MembersPanel({
  members,
  invitations,
}: {
  readonly members: readonly Member[];
  readonly invitations: readonly Invitation[];
}) {
  return (
    <div className="grid gap-6">
      <Panel id="tenant-members" title={S.membersTitle}>
        {members.length === 0 ? (
          <p className="text-sm text-muted-foreground">{S.membersEmpty}</p>
        ) : (
          <Table>
            <TableCaption className="sr-only">{S.membersCaption}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{S.memberName}</TableHead>
                <TableHead scope="col">{S.memberEmail}</TableHead>
                <TableHead scope="col">{S.memberRole}</TableHead>
                <TableHead scope="col">{S.memberStatus}</TableHead>
                <TableHead scope="col">{S.memberMfa}</TableHead>
                <TableHead scope="col">{S.memberJoined}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {members.map((member) => (
                <TableRow key={member.id}>
                  <TableCell>
                    <Link href={`/accounts/${encodeURIComponent(member.accountId)}`} className={LINK_CLASS}>
                      {member.fullName}
                    </Link>
                  </TableCell>
                  <TableCell className="break-all">{member.email}</TableCell>
                  <TableCell>{labelOf(ROLES, member.role)}</TableCell>
                  <TableCell>
                    <StatusBadge kind="membership" status={member.status} />
                  </TableCell>
                  <TableCell>{member.mfaEnabled ? S.mfaOn : S.mfaOff}</TableCell>
                  <TableCell>
                    <DateTime value={member.createdAt} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
      <Panel id="tenant-invitations" title={S.invitationsTitle}>
        {invitations.length === 0 ? (
          <p className="text-sm text-muted-foreground">{S.invitationsEmpty}</p>
        ) : (
          <Table>
            <TableCaption className="sr-only">{S.invitationsCaption}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{S.invitationEmail}</TableHead>
                <TableHead scope="col">{S.invitationRole}</TableHead>
                <TableHead scope="col">{S.invitationStatus}</TableHead>
                <TableHead scope="col">{S.invitedBy}</TableHead>
                <TableHead scope="col">{S.invitationSent}</TableHead>
                <TableHead scope="col">{S.invitationExpires}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invitations.map((invitation) => (
                <TableRow key={invitation.id}>
                  <TableCell className="break-all">{invitation.email}</TableCell>
                  <TableCell>{labelOf(ROLES, invitation.role)}</TableCell>
                  <TableCell>
                    <StatusBadge kind="invitation" status={invitation.status} />
                  </TableCell>
                  <TableCell>
                    {invitation.invitedBy === null ? (
                      <Muted>{S.inviterRemoved}</Muted>
                    ) : (
                      <Link
                        href={`/accounts/${encodeURIComponent(invitation.invitedBy.accountId)}`}
                        className={LINK_CLASS}
                      >
                        {invitation.invitedBy.fullName}
                      </Link>
                    )}
                  </TableCell>
                  <TableCell>
                    <DateTime value={invitation.createdAt} />
                  </TableCell>
                  <TableCell>
                    <DateTime value={invitation.expiresAt} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </div>
  );
}

// ---- Subscription and invoices ------------------------------------------------------------------------------------

function SubscriptionPanel({ subscription }: { readonly subscription: Subscription | null }) {
  if (subscription === null) {
    return (
      <Panel id="tenant-subscription" title={S.subscriptionTitle}>
        <p className="text-sm text-muted-foreground">{S.noSubscription}</p>
      </Panel>
    );
  }
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Panel id="tenant-subscription" title={S.subscriptionTitle}>
        <Fields>
          <Field label={S.subscriptionPlan}>
            {subscription.planName} <Mono>{subscription.planCode}</Mono>
          </Field>
          <Field label={S.subscriptionStatus}>
            <StatusBadge kind="subscription" status={subscription.status} />
          </Field>
          <Field label={S.billingProvider}>{labelOf(PROVIDERS, subscription.billingProvider)}</Field>
          <Field label={S.billingInterval}>{labelOf(INTERVALS, subscription.billingInterval)}</Field>
          <Field label={S.trialEnds}>
            <When value={subscription.trialEndsAt} empty={S.none} />
          </Field>
          <Field label={S.periodEnds}>
            <When value={subscription.currentPeriodEnd} empty={S.none} />
          </Field>
          <Field label={S.cancelAtPeriodEnd}>
            <YesNo value={subscription.cancelAtPeriodEnd} />
          </Field>
          <Field label={S.banner}>
            {subscription.banner === null ? <Muted>{S.none}</Muted> : labelOf(BANNERS, subscription.banner)}
          </Field>
          <Field label={S.subscriptionId}>
            <Mono>{subscription.id}</Mono>
          </Field>
        </Fields>
      </Panel>
      <Panel id="tenant-invoices" title={S.invoicesTitle}>
        <p className="text-sm text-muted-foreground">{S.invoicesIntro}</p>
        <p className="text-sm">
          <Link href={`/subscriptions/${encodeURIComponent(subscription.id)}`} className={LINK_CLASS}>
            {S.invoicesLink}
          </Link>
        </p>
      </Panel>
    </div>
  );
}

// ---- Connections (masked) -----------------------------------------------------------------------------------------

function Submission({ submission }: { readonly submission: PendingSubmission | null }) {
  if (submission === null) {
    return <Muted>{S.none}</Muted>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <StatusBadge kind="credentialSubmission" status={submission.status} />
      {submission.errorCode === null ? null : <Mono>{submission.errorCode}</Mono>}
    </span>
  );
}

function OfficeId({ value }: { readonly value: string | null }) {
  return value === null ? <Muted>{S.notSet}</Muted> : <Mono>{value}</Mono>;
}

/**
 * The connection waits for an office of the pool: a `velexis` connection that provisioning (or a live request) left
 * `pending_verification` without an office, because the pool was empty (flows/amadeus-connection.md).
 */
function needsOffice(connection: AmadeusConnection): boolean {
  return (
    connection.credentialSource === "velexis" &&
    connection.status === "pending_verification" &&
    connection.officeIds.length === 0
  );
}

/** The available offices of the pool per environment, for the connections that wait for one. */
type AvailableOffices = Readonly<Partial<Record<Schemas["Environment"], readonly OfficeOption[] | null>>>;

/** The most offices one call lists (`limit` of `adminListAmadeusOffices`); the oldest come first. */
const OFFICE_LIST_LIMIT = 200;

/**
 * `adminListAmadeusOffices` for the available offices of each environment whose Amadeus connection waits for an
 * office (none for the others, so most pages make no such call). An environment whose list could not be loaded maps to
 * `null`: the page still renders, and the form says so. Only the ids reach the form.
 */
async function availableOffices(
  api: PlatformApi,
  connections: readonly AmadeusConnection[],
): Promise<AvailableOffices> {
  const environments = [
    ...new Set(connections.filter(needsOffice).map((connection) => connection.environment)),
  ];
  const lists = await Promise.all(
    environments.map(async (environment) => {
      const result = await api.GET("/v1/admin/amadeus-offices", {
        params: { query: { environment, status: "available", limit: OFFICE_LIST_LIMIT } },
      });
      const offices: readonly OfficeOption[] | null =
        result.error === undefined
          ? result.data.data.map((office) => ({ id: office.id, officeId: office.officeId }))
          : null;
      return [environment, offices] as const;
    }),
  );
  return Object.fromEntries(lists);
}

function AmadeusConnectionCard({
  tenantId,
  connection,
  offices,
}: {
  readonly tenantId: string;
  readonly connection: AmadeusConnection;
  readonly offices: AvailableOffices;
}) {
  const environment = labelOf(ENVIRONMENTS, connection.environment);
  const title = S.connectionTitle(S.amadeusTitle, environment);
  return (
    <Panel id={`connection-${connection.id}`} title={title}>
      <Fields>
        <Field label={S.connectionStatus}>
          <StatusBadge kind="amadeusConnection" status={connection.status} />
        </Field>
        <Field label={S.credentialSource}>{labelOf(CREDENTIAL_SOURCES, connection.credentialSource)}</Field>
        <Field label={S.offices}>
          {connection.officeIds.length === 0 ? (
            <Muted>{S.none}</Muted>
          ) : (
            <Mono>{connection.officeIds.join(", ")}</Mono>
          )}
        </Field>
        <Field label={S.defaultOffice}>
          <OfficeId value={connection.defaultOfficeId} />
        </Field>
        <Field label={S.queuingOffice}>
          <OfficeId value={connection.queuingOfficeId} />
        </Field>
        <Field label={S.ownerOffice}>
          <OfficeId value={connection.ownerOfficeId} />
        </Field>
        <Field label={S.clientId}>
          <Masked label={S.clientId} value={connection.clientId} />
        </Field>
        <Field label={S.lastVerified}>
          <When value={connection.lastVerifiedAt} />
        </Field>
        <Field label={S.lastError}>
          <Text value={connection.lastError} empty={S.none} />
        </Field>
        <Field label={S.pendingSubmission}>
          <Submission submission={connection.pendingSubmission} />
        </Field>
        <Field label={S.connectionId}>
          <Mono>{connection.id}</Mono>
        </Field>
      </Fields>
      <ConnectionStatusForm
        tenantId={tenantId}
        kind="amadeus"
        environment={connection.environment}
        status={connection.status}
        connectionLabel={title}
      />
      {connection.credentialSource === "velexis" ? (
        // Rendered for every Velexis connection, so the outcome of an assignment stays when the page follows it.
        <AssignOfficeForm
          tenantId={tenantId}
          environment={connection.environment}
          environmentLabel={environment}
          needsOffice={needsOffice(connection)}
          offices={offices[connection.environment] ?? null}
        />
      ) : null}
    </Panel>
  );
}

function PaymentConnectionCard({
  tenantId,
  connection,
}: {
  readonly tenantId: string;
  readonly connection: PaymentConnection;
}) {
  const environment = labelOf(ENVIRONMENTS, connection.environment);
  const provider = labelOf(PAYMENT_PROVIDERS, connection.provider);
  const title = S.connectionTitle(provider, environment);
  const { chargesEnabled, payoutsEnabled, detailsSubmitted } = connection.capabilities;
  return (
    <Panel id={`connection-${connection.id}`} title={title}>
      <Fields>
        <Field label={S.connectionStatus}>
          <StatusBadge kind="paymentConnection" status={connection.status} />
        </Field>
        <Field label={S.accountMode}>{labelOf(ACCOUNT_MODES, connection.accountMode)}</Field>
        <Field label={S.accountReference}>
          <Masked label={S.accountReference} value={connection.accountReference} />
        </Field>
        <Field label={S.publishableKey}>
          <Masked label={S.publishableKey} value={connection.publishableKey} />
        </Field>
        <Field label={S.statementDescriptor}>
          <Text value={connection.statementDescriptorSuffix} />
        </Field>
        {chargesEnabled === undefined ? null : (
          <Field label={S.chargesEnabled}>
            <YesNo value={chargesEnabled} />
          </Field>
        )}
        {payoutsEnabled === undefined ? null : (
          <Field label={S.payoutsEnabled}>
            <YesNo value={payoutsEnabled} />
          </Field>
        )}
        {detailsSubmitted === undefined ? null : (
          <Field label={S.detailsSubmitted}>
            <YesNo value={detailsSubmitted} />
          </Field>
        )}
        {connection.connectedAt === null ? null : (
          <Field label={S.connectedAt}>
            <DateTime value={connection.connectedAt} />
          </Field>
        )}
        {connection.disconnectedAt === null ? null : (
          <Field label={S.disconnectedAt}>
            <DateTime value={connection.disconnectedAt} />
          </Field>
        )}
        <Field label={S.pendingSubmission}>
          <Submission submission={connection.pendingSubmission} />
        </Field>
        <Field label={S.connectionId}>
          <Mono>{connection.id}</Mono>
        </Field>
      </Fields>
      <ConnectionStatusForm
        tenantId={tenantId}
        kind="payment"
        environment={connection.environment}
        status={connection.status}
        connectionLabel={title}
      />
    </Panel>
  );
}

function ConnectionsPanel({
  tenantId,
  tenantName,
  amadeus,
  payments,
  offices,
}: {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly amadeus: readonly AmadeusConnection[];
  readonly payments: readonly PaymentConnection[];
  readonly offices: AvailableOffices;
}) {
  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground">{S.connectionsIntro}</p>
      <div className="grid gap-6 lg:grid-cols-2">
        {amadeus.length === 0 ? (
          <Panel id="tenant-amadeus" title={S.amadeusTitle}>
            <p className="text-sm text-muted-foreground">{S.amadeusEmpty}</p>
          </Panel>
        ) : (
          amadeus.map((connection) => (
            <AmadeusConnectionCard
              key={connection.id}
              tenantId={tenantId}
              connection={connection}
              offices={offices}
            />
          ))
        )}
        {payments.length === 0 ? (
          <Panel id="tenant-payments" title={S.paymentsTitle}>
            <p className="text-sm text-muted-foreground">{S.paymentsEmpty}</p>
          </Panel>
        ) : (
          payments.map((connection) => (
            <PaymentConnectionCard key={connection.id} tenantId={tenantId} connection={connection} />
          ))
        )}
      </div>
      {/* PAD-013: loads the masked payout account itself when the tab is shown (the page stays one call). */}
      <PayoutAccountPanel tenantId={tenantId} tenantName={tenantName} />
    </div>
  );
}

// ---- Supply (PAD-019) ---------------------------------------------------------------------------------------------

/**
 * The levels that keep a source from selling for the OTA, in words, in the order of plan §4.4 (the supplier's switch
 * in the environment, the switch for this OTA, a stop on the source) and then the OTA's connection. Empty when none
 * stops it; a source the API says does not sell for a reason none of these names gets one line that says so.
 */
function stoppingLevels(source: SupplySource): string[] {
  const levels: string[] = [];
  if (!source.supplierSalesEnabled) {
    levels.push(SUPPLY_STRINGS.levelSupplierOff);
  }
  if (!source.salesEnabled) {
    levels.push(SUPPLY_STRINGS.levelTenantOff);
  }
  if (source.salesStop !== null) {
    levels.push(SUPPLY_STRINGS.levelStop(labelOf(SUPPLY_STOPS, source.salesStop)));
  }
  if (source.connectionStatus === null) {
    levels.push(SUPPLY_STRINGS.levelNoConnection);
  } else if (source.connectionStatus !== "active") {
    levels.push(SUPPLY_STRINGS.levelConnection(labelOf(CONNECTION_STATUSES, source.connectionStatus)));
  }
  if (levels.length === 0 && !source.sells) {
    levels.push(SUPPLY_STRINGS.levelOther);
  }
  return levels;
}

function OnOff({ value }: { readonly value: boolean }) {
  return <>{value ? SUPPLY_STRINGS.on : SUPPLY_STRINGS.off}</>;
}

/**
 * One supply source of the OTA: supplier, environment, whose account, the current supply id, the per-tenant state and
 * the levels above it, whether it sells now and what stops it (PAD-019 step 2); the per-tenant switch (step 3) and
 * "Rotate id" (step 5). The supplier is shown by its id, as `adminGetTenant` answers it.
 */
function SupplySourceCard({
  tenant,
  source,
}: {
  readonly tenant: AdminTenant;
  readonly source: SupplySource;
}) {
  const environment = labelOf(ENVIRONMENTS, source.environment);
  const title = SUPPLY_STRINGS.sourceTitle(
    source.supplierId,
    environment,
    labelOf(SUPPLY_ACCOUNTS_SHORT, source.credentialSource),
  );
  const levels = stoppingLevels(source);
  return (
    <Panel id={`supply-source-${source.id}`} title={title}>
      <Fields>
        <Field label={SUPPLY_STRINGS.supplier}>
          <Mono>{source.supplierId}</Mono>
        </Field>
        <Field label={SUPPLY_STRINGS.environment}>{environment}</Field>
        <Field label={SUPPLY_STRINGS.account}>{labelOf(SUPPLY_ACCOUNTS, source.credentialSource)}</Field>
        <Field label={SUPPLY_STRINGS.supplyId}>
          {source.supplyId === null ? (
            <Muted>{SUPPLY_STRINGS.noSupplyId}</Muted>
          ) : (
            <Mono>{source.supplyId}</Mono>
          )}
        </Field>
        <Field label={SUPPLY_STRINGS.tenantState}>
          <OnOff value={source.salesEnabled} />
        </Field>
        <Field label={SUPPLY_STRINGS.connection}>
          {source.connectionStatus === null ? (
            <Muted>{SUPPLY_STRINGS.noConnection}</Muted>
          ) : (
            <StatusBadge kind="amadeusConnection" status={source.connectionStatus} />
          )}
        </Field>
        <Field label={SUPPLY_STRINGS.supplierState}>
          <OnOff value={source.supplierSalesEnabled} />
        </Field>
        <Field label={SUPPLY_STRINGS.stop}>
          {source.salesStop === null ? (
            <Muted>{SUPPLY_STRINGS.noStop}</Muted>
          ) : (
            SUPPLY_STRINGS.stoppedBy(labelOf(SUPPLY_STOPS, source.salesStop))
          )}
        </Field>
        <Field label={SUPPLY_STRINGS.sells}>{source.sells ? SUPPLY_STRINGS.yes : SUPPLY_STRINGS.no}</Field>
        <Field label={SUPPLY_STRINGS.stoppingLevels}>
          {levels.length === 0 ? (
            SUPPLY_STRINGS.nothingStops
          ) : (
            <ul className="grid gap-1" data-levels={source.id}>
              {levels.map((level) => (
                <li key={level}>{level}</li>
              ))}
            </ul>
          )}
        </Field>
        <Field label={SUPPLY_STRINGS.sourceId}>
          <Mono>{source.id}</Mono>
        </Field>
      </Fields>
      <SupplySourceStateForm
        tenantId={tenant.id}
        tenantName={tenant.name}
        supplySourceId={source.id}
        salesEnabled={source.salesEnabled}
        sourceLabel={title}
      />
      <RotateSupplyIdForm
        tenantId={tenant.id}
        supplySourceId={source.id}
        supplyId={source.supplyId}
        sharedByEveryOta={source.credentialSource === "velexis"}
        sourceLabel={title}
      />
    </Panel>
  );
}

// ---- The staff settings of a Velexis connection (PAD-025) ---------------------------------------------------------

/** `ticketingAgreement.delay` and an automated process's `delay` as the API stores them: days and a `D`. */
const DAYS = /^([0-9]{1,3})D$/;

/** The days of a stored delay (`"2D"` → `"2"`); a value of another shape as it is, for the admin to fix. */
function daysOf(delay: string | undefined): string {
  return delay === undefined ? "" : (DAYS.exec(delay)?.[1] ?? delay);
}

/** `officeId` when it is one of the connection's offices, else empty: an office field offers no other office. */
function connectionOffice(officeId: string | undefined, officeIds: readonly string[]): string {
  return officeId !== undefined && officeIds.includes(officeId) ? officeId : "";
}

/**
 * The settings form's values of a connection's stored ticketing defaults and monitored queues, as the portal's settings
 * form reads them (`valuesOf` of platform/frontend). Computed here on the server, so only these named fields reach the
 * browser, whatever else the answer holds.
 */
function settingsValuesOf(connection: AmadeusConnection): ConnectionSettingsValues {
  const { officeIds, ticketingDefaults } = connection;
  const { issue } = ticketingDefaults;
  return {
    agreementOption: ticketingDefaults.ticketingAgreement?.option ?? "",
    agreementDelay: daysOf(ticketingDefaults.ticketingAgreement?.delay),
    issue: issue === undefined ? "" : String(issue),
    automatedProcess: (ticketingDefaults.automatedProcess ?? []).map((entry) => ({
      code: entry.code,
      queueNumber: entry.queue?.number ?? "",
      queueCategory: entry.queue?.category ?? "",
      officeId: connectionOffice(entry.officeId, officeIds),
      delay: daysOf(entry.delay),
      text: entry.text ?? "",
    })),
    monitoredQueues: connection.monitoredQueues.map((queue) => ({
      officeId: connectionOffice(queue.officeId, officeIds),
      queueId: String(queue.queueId),
      category: String(queue.category),
    })),
  };
}

/**
 * The ticketing defaults and the monitored queues of one of the OTA's Velexis Amadeus connections, the staff settings
 * of plan A25 (PAD-025, the lead's ruling S10): the form of `adminUpdateAmadeusConnection`, or, while the connection
 * has no office yet, a note that it needs one first (a queue and a process name one of its offices).
 */
function ConnectionSettingsPanel({
  tenant,
  connection,
}: {
  readonly tenant: AdminTenant;
  readonly connection: AmadeusConnection;
}) {
  const titleId = `connection-settings-${connection.id}`;
  return (
    <Panel
      id={titleId}
      title={CONNECTION_SETTINGS_STRINGS.title(labelOf(ENVIRONMENTS, connection.environment))}
    >
      <p className="text-sm text-muted-foreground">{CONNECTION_SETTINGS_STRINGS.intro}</p>
      {connection.officeIds.length === 0 ? (
        <p className="text-sm" data-settings-no-office="">
          {CONNECTION_SETTINGS_STRINGS.noOffices}
        </p>
      ) : (
        <ConnectionSettingsForm
          tenantId={tenant.id}
          environment={connection.environment}
          labelledBy={titleId}
          officeIds={connection.officeIds}
          version={connection.version}
          values={settingsValuesOf(connection)}
          tenantStatus={tenant.status}
        />
      )}
    </Panel>
  );
}

/**
 * The supply tab (PAD-019): the OTA's supply sources of `adminGetTenant` (an empty state without one), the OTA's daily
 * limit with its form, and the look-up of any supply id. Both values are optional in the platform document, so that a
 * client written before them keeps working; when the API answers without them, the tab says so and offers no change
 * for that value (it is read-only), instead of showing an empty list or a limit of 0 that the API never answered. An
 * answer without the sources comes from an API older than PBE-082, and the supply id operations (PBE-080) came in the
 * same wave, so the look-up is offered only with the sources.
 *
 * PAD-025 adds the settings of each of the OTA's Velexis Amadeus connections (`velexisConnections`, one per environment
 * that has one; none for a connection with the OTA's own credentials, whose settings are the OTA's): each panel follows
 * the card of the source that connection is on (by its `connectionId`), and a connection on no source shown here (an
 * answer without sources, for one) gets its panel after the sources. This place is Proposed (lead), made after the
 * owner's go for wave 79 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the
 * owner's go for wave 80.
 */
function SupplyPanel({
  tenant,
  sources,
  limit,
  velexisConnections,
}: {
  readonly tenant: AdminTenant;
  readonly sources: readonly SupplySource[] | undefined;
  readonly limit: Schemas["AdminSupplyDailyLimit"] | undefined;
  readonly velexisConnections: readonly AmadeusConnection[];
}) {
  const besideSource = new Set<string>();
  const sourceCards = (sources ?? []).flatMap((source) => {
    const card = <SupplySourceCard key={source.id} tenant={tenant} source={source} />;
    const connection = velexisConnections.find(
      (candidate) => candidate.id === source.connectionId && !besideSource.has(candidate.id),
    );
    if (connection === undefined) {
      return [card];
    }
    besideSource.add(connection.id);
    return [card, <ConnectionSettingsPanel key={connection.id} tenant={tenant} connection={connection} />];
  });
  const otherSettings = velexisConnections.filter((connection) => !besideSource.has(connection.id));
  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground">{SUPPLY_STRINGS.intro}</p>
      {sources === undefined ? (
        <Panel id="tenant-supply-sources" title={SUPPLY_STRINGS.sourcesTitle}>
          <p className="text-sm text-muted-foreground" data-read-only="supply-sources">
            {SUPPLY_STRINGS.sourcesUnavailable}
          </p>
        </Panel>
      ) : sources.length === 0 ? (
        <Panel id="tenant-supply-sources" title={SUPPLY_STRINGS.sourcesTitle}>
          <p className="text-sm text-muted-foreground">{SUPPLY_STRINGS.empty}</p>
        </Panel>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">{sourceCards}</div>
      )}
      {otherSettings.length === 0 ? null : (
        <div className="grid gap-6 lg:grid-cols-2">
          {otherSettings.map((connection) => (
            <ConnectionSettingsPanel key={connection.id} tenant={tenant} connection={connection} />
          ))}
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <Panel id="tenant-supply-daily-limit" title={DAILY_LIMIT_STRINGS.title}>
          {limit === undefined ? (
            <p className="text-sm text-muted-foreground" data-read-only="supply-daily-limit">
              {DAILY_LIMIT_STRINGS.unavailable}
            </p>
          ) : (
            <>
              <Fields>
                <Field label={DAILY_LIMIT_STRINGS.current}>
                  <span className="tabular-nums" data-daily-limit={limit.amount}>
                    {DAILY_LIMIT_STRINGS.amount(formatCount(limit.amount))}
                  </span>
                </Field>
              </Fields>
              <DailyLimitForm tenantId={tenant.id} tenantName={tenant.name} />
            </>
          )}
        </Panel>
        {sources === undefined ? null : (
          <Panel id="tenant-supply-lookup" title={SUPPLY_ID_STRINGS.lookupTitle}>
            <p className="text-sm text-muted-foreground">{SUPPLY_ID_STRINGS.lookupIntro}</p>
            <SupplyIdLookupForm tenantId={tenant.id} />
          </Panel>
        )}
      </div>
    </div>
  );
}

// ---- Domains ------------------------------------------------------------------------------------------------------

function DomainsPanel({ domains }: { readonly domains: readonly Domain[] }) {
  if (domains.length === 0) {
    return <p className="text-sm text-muted-foreground">{S.domainsEmpty}</p>;
  }
  return (
    <Table>
      <TableCaption className="sr-only">{S.domainsCaption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{S.hostname}</TableHead>
          <TableHead scope="col">{S.domainKind}</TableHead>
          <TableHead scope="col">{S.domainPurpose}</TableHead>
          <TableHead scope="col">{S.primary}</TableHead>
          <TableHead scope="col">{S.verification}</TableHead>
          <TableHead scope="col">{S.tls}</TableHead>
          <TableHead scope="col">{S.tlsExpires}</TableHead>
          <TableHead scope="col">{S.lastChecked}</TableHead>
          <TableHead scope="col">{S.lastCheckError}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {domains.map((domain) => (
          <TableRow key={domain.id}>
            <TableCell>
              <Mono>{domain.hostname}</Mono>
            </TableCell>
            <TableCell>{labelOf(DOMAIN_KINDS, domain.kind)}</TableCell>
            <TableCell>{labelOf(DOMAIN_PURPOSES, domain.purpose)}</TableCell>
            <TableCell>
              <YesNo value={domain.isPrimary} />
            </TableCell>
            <TableCell>
              <StatusBadge kind="domain" status={domain.verificationStatus} />
            </TableCell>
            <TableCell>
              <StatusBadge kind="tls" status={domain.tlsStatus} />
            </TableCell>
            <TableCell>
              <When value={domain.tlsExpiresAt} empty={S.none} />
            </TableCell>
            <TableCell>
              <When value={domain.lastCheckedAt} />
            </TableCell>
            <TableCell className="whitespace-normal">
              <Text value={domain.lastCheckError} empty={S.none} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

// ---- Provisioning jobs --------------------------------------------------------------------------------------------

function JobsPanel({ tenantId, jobs }: { readonly tenantId: string; readonly jobs: readonly Job[] }) {
  return (
    <div className="grid gap-4">
      {jobs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{S.jobsEmpty}</p>
      ) : (
        <Table>
          <TableCaption className="sr-only">{S.jobsCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{S.job}</TableHead>
              <TableHead scope="col">{S.jobKind}</TableHead>
              <TableHead scope="col">{S.jobStatus}</TableHead>
              <TableHead scope="col">{S.jobStep}</TableHead>
              <TableHead scope="col">{S.jobAttempts}</TableHead>
              <TableHead scope="col">{S.jobError}</TableHead>
              <TableHead scope="col">{S.jobScheduled}</TableHead>
              <TableHead scope="col">{S.jobStarted}</TableHead>
              <TableHead scope="col">{S.jobFinished}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {jobs.map((job) => (
              <TableRow key={job.id}>
                <TableCell>
                  <Link href={`/provisioning-jobs/${encodeURIComponent(job.id)}`} className={LINK_CLASS}>
                    <Mono>{job.id}</Mono>
                  </Link>
                </TableCell>
                <TableCell>{labelOf(JOB_KINDS, job.kind)}</TableCell>
                <TableCell>
                  <StatusBadge kind="job" status={job.status} />
                </TableCell>
                <TableCell>
                  {job.step === null ? <Muted>{S.notYet}</Muted> : <Mono>{job.step}</Mono>}
                </TableCell>
                <TableCell className="tabular-nums">{S.attemptsOf(job.attempt, job.maxAttempts)}</TableCell>
                <TableCell className="whitespace-normal">
                  <Text value={job.error} empty={S.none} />
                </TableCell>
                <TableCell>
                  <DateTime value={job.scheduledAt} />
                </TableCell>
                <TableCell>
                  <When value={job.startedAt} />
                </TableCell>
                <TableCell>
                  <When value={job.finishedAt} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <p className="text-sm">
        <Link
          href={`/provisioning-jobs?${new URLSearchParams({ tenantId }).toString()}`}
          className={LINK_CLASS}
        >
          {S.allJobs}
        </Link>
      </p>
    </div>
  );
}

// ---- Audit --------------------------------------------------------------------------------------------------------

function AuditPanel({ tenantId, rows }: { readonly tenantId: string; readonly rows: readonly AuditEntry[] }) {
  return (
    <div className="grid gap-4">
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{S.auditEmpty}</p>
      ) : (
        <Table>
          <TableCaption className="sr-only">{S.auditCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{S.auditWhen}</TableHead>
              <TableHead scope="col">{S.auditActor}</TableHead>
              <TableHead scope="col">{S.auditAction}</TableHead>
              <TableHead scope="col">{S.auditTarget}</TableHead>
              <TableHead scope="col">{S.auditRequest}</TableHead>
              <TableHead scope="col">{S.auditIp}</TableHead>
              <TableHead scope="col">{S.auditDetails}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id} className="align-top">
                <TableCell>
                  <DateTime value={row.createdAt} />
                </TableCell>
                <TableCell>
                  <span className="grid gap-0.5">
                    <span>{labelOf(ACTORS, row.actorType)}</span>
                    {row.actorLabel === null ? null : (
                      <span className="text-xs break-all text-muted-foreground">{row.actorLabel}</span>
                    )}
                  </span>
                </TableCell>
                <TableCell>
                  <Mono>{row.action}</Mono>
                </TableCell>
                <TableCell>
                  {row.targetType === null && row.targetId === null ? (
                    <Muted>{S.none}</Muted>
                  ) : (
                    <Mono>{[row.targetType, row.targetId].filter((part) => part !== null).join(" ")}</Mono>
                  )}
                </TableCell>
                <TableCell>
                  {row.requestId === null ? <Muted>{S.none}</Muted> : <Mono>{row.requestId}</Mono>}
                </TableCell>
                <TableCell>
                  {row.ipAddress === null ? <Muted>{S.none}</Muted> : <Mono>{row.ipAddress}</Mono>}
                </TableCell>
                <TableCell className="min-w-64 whitespace-normal">
                  <JsonView value={row.details} label={S.auditDetailsOf(row.id)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <p className="text-sm">
        <Link href={`/audit?${new URLSearchParams({ tenantId }).toString()}`} className={LINK_CLASS}>
          {S.fullAudit}
        </Link>
      </p>
    </div>
  );
}

// ---- The page -----------------------------------------------------------------------------------------------------

/**
 * The tabs of the detail page, each panel rendered here on the server from the fields it shows. Only that rendered
 * output goes to the client component of the tabs, never the API answer, so a property the page does not show
 * (whatever the API might answer one day) never reaches the browser.
 */
function tabsOf(detail: TenantDetail, offices: AvailableOffices): TenantTab[] {
  const { tenant } = detail;
  return [
    { id: "overview", content: <OverviewPanel tenant={tenant} /> },
    { id: "members", content: <MembersPanel members={detail.members} invitations={detail.invitations} /> },
    { id: "subscription", content: <SubscriptionPanel subscription={detail.subscription} /> },
    {
      id: "connections",
      content: (
        <ConnectionsPanel
          tenantId={tenant.id}
          tenantName={tenant.name}
          amadeus={detail.amadeusConnections}
          payments={detail.paymentConnections}
          offices={offices}
        />
      ),
    },
    {
      id: "supply",
      content: (
        <SupplyPanel
          tenant={tenant}
          sources={detail.supplySources}
          limit={detail.supplyDailyLimit}
          velexisConnections={detail.amadeusConnections.filter(
            (connection) => connection.credentialSource === "velexis",
          )}
        />
      ),
    },
    { id: "domains", content: <DomainsPanel domains={detail.domains} /> },
    { id: "jobs", content: <JobsPanel tenantId={tenant.id} jobs={detail.recentJobs} /> },
    { id: "audit", content: <AuditPanel tenantId={tenant.id} rows={detail.recentAudit} /> },
  ];
}

/**
 * The lifecycle actions above the tabs, so they are at hand on every tab (README §2 tenant key actions): suspend or
 * resume (PADR-0014, PF-82) and migrate. Notes, connections and offices have their forms in their tabs.
 */
function ActionsPanel({ tenant }: { readonly tenant: AdminTenant }) {
  return (
    <section
      aria-labelledby="tenant-actions"
      className="grid gap-4 rounded-xl border bg-card p-5 text-card-foreground shadow-xs"
    >
      <div className="grid gap-1">
        <h2 id="tenant-actions" className="text-lg font-semibold tracking-tight">
          {TENANT_ACTION_STRINGS.sectionTitle}
        </h2>
        <p className="text-sm text-muted-foreground">{TENANT_ACTION_STRINGS.sectionIntro}</p>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="tenant-suspension" className="grid content-start gap-3">
          <h3 id="tenant-suspension" className="text-base font-semibold">
            {LIFECYCLE_STRINGS.title}
          </h3>
          <SuspendResumeForm
            tenantId={tenant.id}
            tenantName={tenant.name}
            status={tenant.status}
            suspensionReason={tenant.suspensionReason}
          />
        </section>
        <section aria-labelledby="tenant-migrations" className="grid content-start gap-3">
          <h3 id="tenant-migrations" className="text-base font-semibold">
            {MIGRATE_STRINGS.title}
          </h3>
          <MigrateForm tenantId={tenant.id} tenantName={tenant.name} schemaVersion={tenant.schemaVersion} />
        </section>
      </div>
    </section>
  );
}

function BackLink() {
  return (
    <Link href="/tenants" className="text-sm font-medium underline underline-offset-4">
      {S.backToList}
    </Link>
  );
}

/**
 * `/tenants/[tenantId]` (README §2, PF-81): the control-plane view of one OTA from `adminGetTenant`, in tabs:
 * overview (with the internal notes), members and invitations, subscription and invoices, connections (masked:
 * Stripe account, publishable key and client id show their prefix and last four characters only), supply (PAD-019),
 * domains, the last 20 tenant jobs and the last 50 audit rows. The API answers no secret, ciphertext, hash or token,
 * and the page renders only the fields it names. An id that is no tenant id, and an unknown one, render the not-found
 * page.
 *
 * The actions (PAD-005, PF-82) are client forms with server actions (`actions.ts`): suspend or resume with a reason
 * and migrate above the tabs, notes and legal name (`If-Match`) in the overview, disable or enable each connection
 * with a reason, and, on an Amadeus connection that waits for an office, assign an available office of the pool,
 * whose list this page loads only then. Each form gets only the fields it needs, and every success revalidates this
 * page, so it shows the new status, connection and jobs.
 *
 * The connections tab also holds the OTA's payout account (PAD-013, `payout-account.tsx`): masked, with "Reveal bank
 * details" (reason and step-up, 60 seconds in `RevealPanel`) and its review (verify, reject with a note). The panel
 * loads the account when the tab is shown, so this page itself makes no second call.
 *
 * The supply tab (PAD-019) shows the OTA's supply sources and daily limit of the same `adminGetTenant` answer, each
 * source with its per-tenant switch (reason) and "Rotate id", the limit with its form (reason), and the look-up of any
 * supply id; its forms are in `supply-source-form.tsx`, `daily-limit-form.tsx` and `supply-id-form.tsx`. Beside the
 * OTA's Velexis Amadeus source it holds the ticketing defaults and monitored queues of each Velexis Amadeus connection
 * (PAD-025, `connection-settings-form.tsx`, `If-Match`), whose values this page computes from the same answer.
 */
export default async function TenantDetailPage({
  params,
}: Readonly<{ params: Promise<{ tenantId: string }> }>) {
  const { tenantId } = await params;
  if (!TENANT_ID.test(tenantId)) {
    notFound();
  }
  const api = await platformApi();
  const result = await api.GET("/v1/admin/tenants/{tenantId}", { params: { path: { tenantId } } });
  if (result.error !== undefined) {
    const { code } = result.error;
    if (code === "UNAUTHENTICATED" || code === "TOKEN_EXPIRED") {
      redirect("/sign-in");
    }
    if (code === "NOT_FOUND" || code === "VALIDATION_FAILED") {
      notFound();
    }
    return (
      <div className="mx-auto grid max-w-6xl gap-6">
        <BackLink />
        <Alert variant="destructive">
          <AlertTitle>{S.unavailableTitle}</AlertTitle>
          <AlertDescription>{errorMessage(result.error)}</AlertDescription>
        </Alert>
      </div>
    );
  }
  const detail = result.data;
  const { tenant } = detail;
  const offices = await availableOffices(api, detail.amadeusConnections);
  return (
    <div className="mx-auto grid max-w-6xl gap-6">
      <BackLink />
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">{tenant.name}</h1>
          <StatusBadge kind="tenant" status={tenant.status} />
        </div>
        <p className="text-sm text-muted-foreground">
          <span className="font-mono">{tenant.key}</span> ·{" "}
          <span className="font-mono">{tenant.primaryHost}</span>
        </p>
      </div>
      <ActionsPanel tenant={tenant} />
      <TenantTabs tabs={tabsOf(detail, offices)} />
    </div>
  );
}
