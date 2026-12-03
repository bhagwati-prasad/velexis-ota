import type { PlatformErrorCode } from "@velexis/errors";

/**
 * The platform admin's user-facing text (English). Kept in one module so a translation can be added later
 * (ADR-0014). Messages never contain a value the admin submitted, and never the raw message of an API answer.
 */

/** The message for an error code that the catalogue does not know (it should never be shown). */
export const UNKNOWN_ERROR_MESSAGE =
  "Something went wrong. Try again, and tell the developer if it keeps happening.";

/**
 * One message for every code of the platform API's error catalogue (`x-error-catalogue` of the platform
 * document, generated into `@velexis/errors`). A new code in the document fails `errors.test.ts` (and the type
 * check) until it has a message here. The admin works on the fleet, so the messages speak about OTAs, accounts and
 * jobs, not about "your" OTA.
 */
export const ERROR_MESSAGES: Readonly<Record<PlatformErrorCode, string>> = Object.freeze({
  VALIDATION_FAILED: "Some of the information is missing or not valid. Check the highlighted fields.",
  VERIFICATION_TOKEN_INVALID: "This verification link has expired or was already used.",
  PASSWORD_RESET_TOKEN_INVALID: "This password reset link has expired or was already used.",
  INVITATION_INVALID: "This invitation has expired, was revoked or was already used.",
  CONNECT_STATE_INVALID: "The Stripe connection request expired. Start it again.",
  MFA_SETUP_EXPIRED: "The two-factor set-up expired. Start the set-up again in the portal.",
  WEBHOOK_SIGNATURE_INVALID: "The request could not be verified.",
  UNAUTHENTICATED: "Your admin session has ended. Sign in again.",
  TOKEN_EXPIRED: "Your admin session has ended. Sign in again.",
  INVALID_CREDENTIALS:
    "The e-mail address or password is not correct, or the account is not an active platform admin.",
  REFRESH_TOKEN_INVALID: "Your admin session has ended. Sign in again.",
  REFRESH_TOKEN_REUSED: "For security, your admin session was ended. Sign in again.",
  MFA_CHALLENGE_INVALID: "The two-factor step expired or had too many attempts. Sign in again.",
  MFA_CODE_INVALID: "The code is not correct. Check your authenticator app or recovery code and try again.",
  REAUTH_REQUIRED: "Enter a code from your authenticator app to confirm this action.",
  FORBIDDEN: "You do not have permission to do this.",
  EMAIL_NOT_VERIFIED: "The e-mail address of this account is not verified yet.",
  ACCOUNT_DISABLED: "This account is disabled.",
  MFA_REQUIRED:
    "Platform admins must use two-factor authentication. Turn it on for your account in the portal first, then sign in here again.",
  INVITATION_EMAIL_MISMATCH: "This invitation was sent to another e-mail address.",
  FEATURE_DISABLED: "This feature is not switched on yet.",
  NOT_FOUND: "We could not find what you were looking for. It may have been removed.",
  CONFLICT: "This cannot be done in the current state. Reload the page and try again.",
  IDEMPOTENCY_KEY_REUSED:
    "This request was already submitted with different details. Reload the page and try again.",
  TENANT_KEY_UNAVAILABLE: "This OTA key is not available.",
  TENANT_NOT_ACTIVE: "This OTA is not active. It may still be in set-up, suspended or failed.",
  PROVISIONING_NOT_RETRYABLE: "Only a failed provisioning job can be retried.",
  LAST_OWNER: "An OTA must keep at least one owner.",
  ALREADY_MEMBER: "This person is already a member of this OTA.",
  INVITATION_PENDING: "An invitation for this e-mail address is already waiting to be accepted.",
  DOMAIN_TAKEN: "This domain is already used by another OTA.",
  DOMAIN_NOT_VERIFIED: "This domain is not verified yet.",
  AMADEUS_OFFICE_UNAVAILABLE:
    "No Amadeus office of this environment is available. Add offices to the pool first.",
  STRIPE_ACCOUNT_ALREADY_CONNECTED: "This Stripe account is already connected to another OTA.",
  SETTLEMENT_STATE_INVALID: "This statement does not allow that action in its current status.",
  MFA_ALREADY_ENABLED: "Two-factor authentication is already turned on for this account.",
  KEYS_ALREADY_REVEALED:
    "The initial keys of this OTA were already shown, or the time to show them has passed.",
  PRECONDITION_FAILED: "Someone else changed this in the meantime. Reload the page and try again.",
  PASSWORD_TOO_WEAK:
    "Choose a stronger password: at least 12 characters, with at least one letter and one digit, and not a common or previously leaked password.",
  CURRENT_PASSWORD_INCORRECT: "The current password is not correct.",
  PLAN_NOT_AVAILABLE: "This plan is not available with the chosen billing interval.",
  PLAN_LIMIT_REACHED: "The plan's limit is reached for this OTA.",
  LIVE_MODE_NOT_ENABLED: "This OTA is not live yet.",
  LIVE_PRECONDITIONS_UNMET: "This OTA cannot go live yet: steps of its checklist are still open.",
  DOMAIN_INVALID: "Enter a valid public domain name that does not belong to Velexis.",
  PAYOUT_ACCOUNT_REQUIRED: "This OTA has no verified payout account yet.",
  UNPROCESSABLE: "This request cannot be completed. Check the details and try again.",
  ACCOUNT_LOCKED: "Too many failed sign-in attempts. Wait a few minutes, then try again.",
  RATE_LIMITED: "Too many attempts. Wait a moment, then try again.",
  INTERNAL_ERROR:
    "Something went wrong in the platform API. Try again, and check the logs if it keeps happening.",
  PROVIDER_ERROR: "An external service did not respond as expected. Try again later.",
  SERVICE_UNAVAILABLE: "The platform API is not reachable right now. Try again in a few minutes.",
});

/** Forms: the error summary above a form. */
export const FORM_STRINGS = Object.freeze({
  errorSummaryTitle: "There is a problem",
});

/** Counts in the admin's English: "1 minute", "15 minutes", "1,000 seconds". */
const COUNT_FORMAT = new Intl.NumberFormat("en");

function counted(count: number, one: string, other: string): string {
  return `${COUNT_FORMAT.format(count)} ${count === 1 ? one : other}`;
}

/**
 * A wait of `seconds` in words: whole seconds under a minute, otherwise minutes rounded up ("45 seconds",
 * "1 minute", "15 minutes"), so the admin never tries again too early.
 */
export function waitTime(seconds: number): string {
  const whole = Math.max(1, Math.ceil(seconds));
  return whole < 60
    ? counted(whole, "second", "seconds")
    : counted(Math.ceil(whole / 60), "minute", "minutes");
}

// ---- Sign-in, MFA and sign-out (PAD-002) ----------------------------------------------------------------------

/** `/sign-in`: e-mail and password, the first of the two steps of every admin sign-in (PF-80). */
export const SIGN_IN_STRINGS = Object.freeze({
  eyebrow: "Velexis platform admin",
  title: "Sign in",
  intro:
    "Use the e-mail address and password of your Velexis account. Every admin sign-in also asks for a code from your authenticator app.",
  emailLabel: "E-mail address",
  passwordLabel: "Password",
  submit: "Continue",
  submitting: "Checking…",
  emailRequired: "Enter your e-mail address.",
  emailInvalid: "Enter a valid e-mail address, like name@example.com.",
  passwordRequired: "Enter your password.",
  passwordTooLong: "Enter a password of at most 256 characters.",
  /** `ACCOUNT_LOCKED` with the wait of its `Retry-After` header. */
  lockedFor: (seconds: number) =>
    `Too many failed sign-in attempts. The account is locked: try again in ${waitTime(seconds)}.`,
  rateLimited: "Too many sign-in attempts from your network. Wait a minute, then try again.",
  /** The link next to the `MFA_REQUIRED` message, to the portal's security page. */
  enableMfa: "Turn on two-factor authentication in the portal",
  forgotPassword: "Forgot your password? Reset it in the portal.",
  /**
   * The password rule of every portal account (ADR-0008, revisions of 2026-11-10 and 2026-11-11; PCI DSS 8.3.6), which
   * the portal applies where a platform admin chooses a password: its security page and its reset link. The admin has
   * no password form of its own.
   */
  passwordRule:
    "Platform admins choose their password in the portal, on its security page or with a reset link: at least 12 characters, with at least one letter and one digit, like every Velexis account.",
  signedOut: "You are signed out.",
});

/** `/sign-in/mfa`: the TOTP or recovery code step, required on every admin sign-in (PF-80). */
export const MFA_STRINGS = Object.freeze({
  title: "Two-factor authentication",
  totpIntro: "Enter the 6-digit code your authenticator app shows for Velexis.",
  recoveryIntro:
    "Enter one of the recovery codes you stored when you turned on two-factor authentication. Each code works once.",
  codeLabel: "Authentication code",
  codeHint: "The 6-digit code your authenticator app shows now.",
  codeFormat: "Enter the 6 digits of the code from your authenticator app.",
  recoveryLabel: "Recovery code",
  recoveryHint: "Four groups of four letters and digits, with or without the dashes.",
  recoveryFormat: "Enter a recovery code: four groups of four letters and digits.",
  recoveryInvalid: "This recovery code is not correct or was already used. Check it and try again.",
  useRecoveryCode: "Use a recovery code instead",
  useAuthenticator: "Use your authenticator app instead",
  submit: "Verify and sign in",
  submitting: "Checking…",
  backToSignIn: "Back to sign in",
  lostDevice:
    "Lost your device and your recovery codes? Another platform admin, or the developer on the VM, can reset your two-factor authentication.",
  /** `RATE_LIMITED` of adminVerifyMfa (10 attempts per account per 10 minutes), with the wait of `Retry-After`. */
  rateLimitedFor: (seconds: number) => `Too many codes were tried. Try again in ${waitTime(seconds)}.`,
});

// ---- Console shell and shared components (PAD-003) --------------------------------------------------------------

/** The signed-in shell (`AdminShell`, `(app)/layout.tsx`). */
export const SHELL_STRINGS = Object.freeze({
  productName: "Velexis admin",
  navigationLabel: "Admin",
  environmentLabel: "Environment",
  signedInAs: "Signed in as",
  signOut: "Sign out",
  unavailableTitle: "The admin console could not be loaded",
});

/** The badge of `APP_ENV` in the shell, so nobody mistakes production for a test system. */
export const ENVIRONMENT_LABELS = Object.freeze({
  development: "Development",
  test: "Test",
  production: "Production",
});

/** The groups of the navigation, in display order (README §2). */
export const NAV_SECTION_LABELS = Object.freeze({
  overview: "Overview",
  tenants: "OTAs",
  billing: "Plans and billing",
  amadeus: "Amadeus",
  payments: "Payments",
  people: "People and audit",
  /**
   * The section of the reconciliation role (PAD-022 to PAD-024, PADR-0021 item 4): the only one that a holder who is
   * no platform admin sees. Its place, last, is Proposed (lead), made after the owner's go for wave 75 and named in
   * the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the
   * next development wave").
   */
  reconciliation: "Reconciliation",
});

/** One entry per area of README §2. */
export const NAV_LABELS = Object.freeze({
  dashboard: "Dashboard",
  tenants: "Tenants",
  provisioningJobs: "Provisioning jobs",
  queues: "Queues",
  plans: "Plans",
  subscriptions: "Subscriptions",
  invoices: "Invoices",
  stripeEvents: "Stripe events",
  amadeusAccounts: "Amadeus accounts",
  amadeusOffices: "Office pool",
  settlements: "Settlements",
  domains: "Domains",
  accounts: "Accounts",
  admins: "Platform admins",
  audit: "Audit log",
});

/** `StepUpDialog`: the TOTP prompt of a sensitive action (README §4). */
export const STEP_UP_STRINGS = Object.freeze({
  title: "Confirm with your authenticator app",
  description:
    "This action needs a confirmation with your authenticator app in the last 15 minutes. Enter the 6-digit code it shows now to continue.",
  codeLabel: "Authentication code",
  codeHint: "The 6-digit code your authenticator app shows now.",
  codeFormat: "Enter the 6 digits of the code from your authenticator app.",
  submit: "Confirm",
  submitting: "Checking…",
  cancel: "Cancel",
  /** `RATE_LIMITED` of adminStepUp (10 attempts per account per 10 minutes), with the wait of `Retry-After`. */
  rateLimitedFor: (seconds: number) => `Too many codes were tried. Try again in ${waitTime(seconds)}.`,
});

/** The bounds of `AdminReason` in the platform document (PADR-0006 item 5). */
export const REASON_MIN_LENGTH = 5;
export const REASON_MAX_LENGTH = 500;

/** `ReasonDialog`: the mandatory reason of a **reason** action, stored in the audit log. */
export const REASON_STRINGS = Object.freeze({
  label: "Reason",
  hint: `Between ${REASON_MIN_LENGTH} and ${REASON_MAX_LENGTH} characters. It is stored in the audit log with your name.`,
  required: "Enter a reason.",
  tooShort: `Enter a reason of at least ${REASON_MIN_LENGTH} characters.`,
  tooLong: `Enter a reason of at most ${REASON_MAX_LENGTH} characters.`,
  counter: (count: number) => `${COUNT_FORMAT.format(count)} of ${REASON_MAX_LENGTH} characters`,
  cancel: "Cancel",
});

/** `ConfirmDialog`. */
export const CONFIRM_STRINGS = Object.freeze({
  cancel: "Cancel",
});

/** `DataTable`: the empty table and the cursor paging. */
export const TABLE_STRINGS = Object.freeze({
  empty: "Nothing matches.",
  paginationLabel: "Pages",
  firstPage: "First page",
  nextPage: "Next page",
});

/** `FilterBar`. */
export const FILTER_STRINGS = Object.freeze({
  label: "Filters",
  search: "Search",
  any: "Any",
  clear: "Clear filters",
});

/** `RevealPanel`: details revealed for a short time (the payout account, README §4). */
export const REVEAL_STRINGS = Object.freeze({
  /** How long the details stay, counted down on screen. */
  hidesIn: (seconds: number) => `Hidden again in ${counted(seconds, "second", "seconds")}.`,
  warning:
    "Read the details from the screen. They are not copied anywhere, and they hide again after 60 seconds. Revealing them is in the audit log.",
  hideNow: "Hide now",
  hidden: "The details are hidden again. Reveal them again if you still need them.",
});

/** `MaskedValue`: what a screen reader says for `•••• 7947`. */
export const MASKED_STRINGS = Object.freeze({
  endingIn: (label: string, last4: string) => `${label} ending in ${last4}`,
  hidden: (label: string) => `${label}, hidden`,
});

/** `JsonView`. */
export const JSON_STRINGS = Object.freeze({
  empty: "None",
  unreadable: "This value cannot be shown.",
});

/**
 * The label of every status `StatusBadge` shows, by kind (`status-badge.tsx` checks that every status of the platform
 * document has one).
 */
export const STATUS_LABELS = Object.freeze({
  tenant: { provisioning: "Setting up", active: "Active", suspended: "Suspended", failed: "Set-up failed" },
  job: { queued: "Queued", running: "Running", succeeded: "Done", failed: "Failed", canceled: "Canceled" },
  jobStep: { succeeded: "Done", failed: "Failed", skipped: "Skipped" },
  bullmq: {
    waiting: "Waiting",
    prioritized: "Prioritized",
    "waiting-children": "Waiting for children",
    delayed: "Delayed",
    active: "Active",
    completed: "Completed",
    failed: "Failed",
    unknown: "Unknown",
  },
  amadeusConnection: {
    pending_verification: "Pending",
    active: "Active",
    invalid_credentials: "Invalid credentials",
    disabled: "Disabled",
  },
  amadeusAccount: {
    pending_verification: "Not verified",
    active: "Active",
    invalid_credentials: "Invalid credentials",
    disabled: "Disabled",
  },
  amadeusOffice: { available: "Available", assigned: "Assigned", releasing: "Releasing", retired: "Retired" },
  paymentConnection: { pending: "Pending", active: "Active", disabled: "Disabled", error: "Error" },
  credentialSubmission: {
    pending: "Pending",
    verifying: "Verifying",
    applied: "Applied",
    failed: "Failed",
    superseded: "Superseded",
  },
  domain: { pending: "Pending", verified: "Verified", failed: "Failed" },
  tls: { pending: "Pending", issued: "Issued", failed: "Failed", expired: "Expired" },
  subscription: {
    trialing: "Trial",
    active: "Active",
    past_due: "Past due",
    paused: "Paused",
    canceled: "Canceled",
    incomplete: "Incomplete",
    incomplete_expired: "Expired",
    unpaid: "Unpaid",
  },
  invoice: { draft: "Draft", open: "Open", paid: "Paid", void: "Void", uncollectible: "Uncollectible" },
  stripeEvent: {
    received: "Received",
    processing: "Processing",
    processed: "Processed",
    ignored: "Ignored",
    failed: "Failed",
  },
  membership: { active: "Active", suspended: "Suspended", removed: "Removed" },
  invitation: { pending: "Pending", accepted: "Accepted", revoked: "Revoked", expired: "Expired" },
  account: {
    pending_verification: "Not verified",
    active: "Active",
    locked: "Locked",
    disabled: "Disabled",
    deleted: "Deleted",
  },
  payoutAccount: { pending_review: "Pending review", verified: "Verified", rejected: "Rejected" },
  settlement: {
    draft: "Draft",
    approved: "Approved",
    paid: "Paid",
    carried_forward: "Carried forward",
    void: "Void",
  },
});

// ---- Dashboard, tenant list and tenant detail (PAD-004) ---------------------------------------------------------

/** A count in the admin's English: "1,042". */
export function formatCount(count: number): string {
  return COUNT_FORMAT.format(count);
}

/** The environments of the office pool and of the Amadeus and payment connections (`Environment`). */
export const SUPPLIER_ENVIRONMENT_LABELS = Object.freeze({ test: "Test", live: "Live" });

/** `/`: the counters of `adminGetDashboard`, each linking to the list behind it (README §2). */
export const DASHBOARD_STRINGS = Object.freeze({
  title: "Dashboard",
  intro: "The state of the fleet right now. Every count opens the list behind it.",
  unavailableTitle: "The dashboard could not be loaded",
  tenantsTitle: "OTAs by status",
  provisioningTitle: "Failed provisioning",
  provisioningFailed: (count: number) =>
    count === 1 ? "tenant job failed in the last 24 hours" : "tenant jobs failed in the last 24 hours",
  provisioningHint: "The list shows every failed tenant job, newest first.",
  queuesTitle: "Failed jobs per queue",
  queuesIntro: "Failed BullMQ jobs of each platform queue.",
  failedJobs: (count: number) => (count === 1 ? "failed job" : "failed jobs"),
  officePoolTitle: "Amadeus office pool",
  officePoolIntro: "The offices of the Velexis Amadeus account of each environment.",
  officePoolEmpty: "There is no Velexis Amadeus account yet, so the office pool is empty.",
  officePoolAccountsLink: "Set up the Amadeus accounts",
  available: "available",
  assigned: "assigned",
  /** Below 3 available offices (PADR-0012): new OTAs would wait for one. */
  poolLow: (environment: string, count: number) =>
    `Only ${counted(count, "office is", "offices are")} available in ${environment}. Add offices to the pool before new OTAs have to wait for one.`,
  // Live office requests (PAD-014, flows/amadeus-connection.md §C)
  liveRequestsTitle: "Live office requests",
  liveRequestsIntro:
    "OTAs whose owner requested live access and whose live Velexis connection still waits for an office. Assign a live office once the commercial onboarding is done; the owners get an e-mail.",
  liveRequestsEmpty: "No OTA waits for a live office.",
  liveRequestsCaption: "OTAs waiting for a live office, oldest request first",
  liveRequestOta: "OTA",
  liveRequestRequested: "Requested",
  liveRequestAction: "Action",
  /** The link to the OTA's connections, where "Assign office" is; the OTA's name follows for screen readers. */
  assignOffice: "Assign office",
  assignOfficeFor: (name: string) => ` to ${name}`,
  /** The API answers at most this many requests, the oldest ones (FIX-W41-PLATFORM). */
  liveRequestsOldest: (limit: number) =>
    `The ${counted(limit, "oldest request is", "oldest requests are")} shown. Assign their offices to see the next ones.`,
  // The M5 counters (PAD-014), each shown while its milestone switch is on
  m5Title: "To review",
  m5Intro: "Work that waits for Velexis staff. Each count opens the list behind it.",
  domainsPending: (count: number) =>
    count === 1 ? "custom domain waits for its DNS records" : "custom domains wait for their DNS records",
  settlementsToReview: (count: number) =>
    count === 1 ? "draft settlement to review" : "draft settlements to review",
  stripeEventsFailed: (count: number) => (count === 1 ? "failed Stripe event" : "failed Stripe events"),
  subscriptionsPastDue: (count: number) => (count === 1 ? "subscription past due" : "subscriptions past due"),
});

/** `/tenants`: the search of `adminListTenants` (PF-81). */
export const TENANT_LIST_STRINGS = Object.freeze({
  title: "Tenants",
  intro:
    "Every OTA in any status, newest first. Search by key, name or the e-mail address of an owner; the address of this page keeps the filters, so a search can be shared.",
  filtersLabel: "Tenant filters",
  searchLabel: "Search",
  searchPlaceholder: "Key, name or owner e-mail",
  statusLabel: "Status",
  planLabel: "Plan",
  retiredPlan: (name: string) => `${name} (retired)`,
  caption: "Tenants",
  empty: "No OTA matches these filters.",
  columnOta: "OTA",
  columnStatus: "Status",
  columnPlan: "Plan",
  columnOwner: "Owner e-mail",
  columnCreated: "Created",
  columnActivated: "Set up",
  noOwner: "No active owner",
  notYet: "Not yet",
  invalidFilters: "The filters in this address are not valid. Clear them and search again.",
  showAll: "Show every tenant",
  unavailableTitle: "The tenants could not be loaded",
});

/**
 * The tabs of `/tenants/[tenantId]`, in display order (README §2). "Supply" is PAD-019's tab (step 2); its place, after
 * the connections, is Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the
 * owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
 */
export const TENANT_TAB_LABELS = Object.freeze({
  overview: "Overview",
  members: "Members and invitations",
  subscription: "Subscription and invoices",
  connections: "Connections",
  supply: "Supply",
  domains: "Domains",
  jobs: "Provisioning jobs",
  audit: "Audit",
});

/** `/tenants/[tenantId]`: the control-plane view of `adminGetTenant` (PF-81). */
export const TENANT_DETAIL_STRINGS = Object.freeze({
  title: "Tenant",
  backToList: "All tenants",
  unavailableTitle: "This tenant could not be loaded",
  tabsLabel: "Tenant details",
  none: "None",
  notSet: "Not set",
  notYet: "Not yet",
  yes: "Yes",
  no: "No",
  // Overview
  id: "Tenant id",
  key: "Key",
  name: "Name",
  legalName: "Legal name",
  status: "Status",
  suspendedAt: "Suspended",
  suspensionReason: "Suspension reason",
  billingNotice: "Billing notice",
  plan: "Plan",
  defaultCurrency: "Default currency",
  country: "Country",
  timeZone: "Time zone",
  supportEmail: "Support e-mail",
  storefrontEnvironment: "Storefront environment",
  primaryHost: "Primary host",
  schemaVersion: "Schema version",
  created: "Created",
  activated: "Set up",
  liveSince: "Live since",
  version: "Version",
  notesTitle: "Internal notes",
  notesHint: "Only Velexis staff see these notes; the OTA never does.",
  noNotes: "No notes.",
  // Members and invitations
  membersTitle: "Members",
  membersCaption: "Active members, oldest first",
  membersEmpty: "This OTA has no active member.",
  memberName: "Name",
  memberEmail: "E-mail",
  memberRole: "Role",
  memberStatus: "Status",
  memberMfa: "Two-factor",
  memberJoined: "Joined",
  mfaOn: "On",
  mfaOff: "Off",
  invitationsTitle: "Pending invitations",
  invitationsCaption: "Pending invitations, newest first",
  invitationsEmpty: "No invitation is waiting.",
  invitationEmail: "E-mail",
  invitationRole: "Role",
  invitationStatus: "Status",
  invitedBy: "Invited by",
  inviterRemoved: "An account that no longer exists",
  invitationExpires: "Expires",
  invitationSent: "Sent",
  // Subscription and invoices
  subscriptionTitle: "Subscription",
  noSubscription: "This OTA has no subscription.",
  subscriptionId: "Subscription id",
  subscriptionPlan: "Plan",
  subscriptionStatus: "Status",
  billingProvider: "Billing",
  billingInterval: "Interval",
  trialEnds: "Trial ends",
  periodEnds: "Current period ends",
  cancelAtPeriodEnd: "Cancels at period end",
  banner: "Portal banner",
  invoicesTitle: "Invoices",
  invoicesIntro:
    "The invoices and Stripe events of the subscription are on its page. A manual trial has none; Stripe Billing adds them from M5.",
  invoicesLink: "Invoices and Stripe events of this subscription",
  // Connections
  connectionsIntro:
    "The connections are masked as the portal shows them: no secret, ciphertext or token is ever part of this page.",
  amadeusTitle: "Amadeus",
  amadeusEmpty: "This OTA has no Amadeus connection.",
  paymentsTitle: "Payments",
  paymentsEmpty: "This OTA has no payment connection.",
  connectionTitle: (provider: string, environment: string) => `${provider}, ${environment}`,
  connectionId: "Connection id",
  environment: "Environment",
  connectionStatus: "Status",
  credentialSource: "Credentials",
  offices: "Offices",
  defaultOffice: "Default office",
  queuingOffice: "Queuing office",
  ownerOffice: "Owner office",
  clientId: "Client id",
  lastVerified: "Last verified",
  lastError: "Last error",
  pendingSubmission: "Credential submission",
  accountMode: "Account",
  accountReference: "Stripe account",
  publishableKey: "Publishable key",
  statementDescriptor: "Statement descriptor suffix",
  chargesEnabled: "Charges enabled",
  payoutsEnabled: "Payouts enabled",
  detailsSubmitted: "Details submitted",
  connectedAt: "Connected",
  disconnectedAt: "Disconnected",
  // Domains
  domainsCaption: "Storefront hosts",
  domainsEmpty: "This OTA has no domain.",
  hostname: "Host name",
  domainKind: "Kind",
  domainPurpose: "Purpose",
  primary: "Primary",
  verification: "Verification",
  tls: "TLS",
  tlsExpires: "TLS expires",
  lastChecked: "Last checked",
  lastCheckError: "Last check",
  // Provisioning jobs
  jobsCaption: "The last 20 tenant jobs, newest first",
  jobsEmpty: "This OTA has no tenant job yet.",
  job: "Job",
  jobKind: "Kind",
  jobStatus: "Status",
  jobStep: "Step",
  jobAttempts: "Attempts",
  attemptsOf: (attempt: number, maxAttempts: number) =>
    `${COUNT_FORMAT.format(attempt)} of ${COUNT_FORMAT.format(maxAttempts)}`,
  jobError: "Last error",
  jobScheduled: "Scheduled",
  jobStarted: "Started",
  jobFinished: "Finished",
  allJobs: "All jobs of this OTA",
  // Audit
  auditCaption: "The last 50 audit rows of this OTA, newest first",
  auditEmpty: "This OTA has no audit row yet.",
  auditWhen: "When",
  auditActor: "Actor",
  auditAction: "Action",
  auditTarget: "Target",
  auditRequest: "Request id",
  auditIp: "IP address",
  auditDetails: "Details",
  auditDetailsOf: (id: string) => `Details of audit row ${id}`,
  fullAudit: "Full audit log of this OTA",
});

// ---- Provisioning jobs and queues (PAD-006) ---------------------------------------------------------------------

/**
 * How long something has waited, in words: whole seconds under a minute, then minutes, then hours and minutes, then
 * days and hours ("45 seconds", "4 minutes", "2 hours 5 minutes", "3 days 2 hours").
 */
export function formatAge(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  if (whole < 60) {
    return counted(whole, "second", "seconds");
  }
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) {
    return counted(minutes, "minute", "minutes");
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0
      ? counted(hours, "hour", "hours")
      : `${counted(hours, "hour", "hours")} ${counted(rest, "minute", "minutes")}`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0
    ? counted(days, "day", "days")
    : `${counted(days, "day", "days")} ${counted(rest, "hour", "hours")}`;
}

/** `/provisioning-jobs`: the tenant jobs of `adminListProvisioningJobs` (PF-83). */
export const JOB_LIST_STRINGS = Object.freeze({
  title: "Provisioning jobs",
  intro:
    "The tenant jobs of every OTA (set-up, migration, suspension, resumption), newest first. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Job filters",
  statusLabel: "Status",
  kindLabel: "Kind",
  caption: "Provisioning jobs, newest first",
  empty: "No job matches these filters.",
  columnJob: "Job",
  columnOta: "OTA",
  columnKind: "Kind",
  columnStatus: "Status",
  columnStep: "Step",
  columnAttempts: "Attempts",
  columnError: "Last error",
  columnScheduled: "Scheduled",
  columnStarted: "Started",
  columnFinished: "Finished",
  attemptsOf: TENANT_DETAIL_STRINGS.attemptsOf,
  notYet: "Not yet",
  none: "None",
  /** The list is limited to one OTA (`tenantId` in the address, from the jobs tab of a tenant). */
  oneTenant: "Only the jobs of one OTA are shown.",
  openTenant: "Open the OTA",
  everyTenant: "Show the jobs of every OTA",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every job",
  unavailableTitle: "The provisioning jobs could not be loaded",
});

/** `/provisioning-jobs/[jobId]`: one job of `adminGetProvisioningJob` with its step log (PF-83). */
export const JOB_DETAIL_STRINGS = Object.freeze({
  title: "Provisioning job",
  backToList: "All provisioning jobs",
  unavailableTitle: "This job could not be loaded",
  none: "None",
  notYet: "Not yet",
  summaryTitle: "Job",
  id: "Job id",
  ota: "OTA",
  kind: "Kind",
  status: "Status",
  step: "Current or last step",
  attempts: "Attempts",
  attemptsOf: TENANT_DETAIL_STRINGS.attemptsOf,
  error: "Last error",
  scheduled: "Scheduled",
  scheduledHint: "The earliest start of the next attempt (the retry backoff).",
  started: "First dispatch",
  finished: "Finished",
  lease: "Lease",
  leaseUntil: "Held until",
  noLease: "None: only a running job holds one.",
  bullmqState: "BullMQ state",
  notDispatched: "Not dispatched yet",
  bullmqJob: "BullMQ job",
  bullmqJobOn: "on",
  stepsTitle: "Step log",
  stepsIntro: "The finished steps of the OTA worker, then the platform's own steps after it, in order.",
  stepsCaption: "Finished steps, in order",
  stepsEmpty: "No step has finished yet.",
  stepName: "Step",
  stepStatus: "Status",
  stepStarted: "Started",
  stepFinished: "Finished",
  stepError: "Error",
  payloadTitle: "Input",
  payloadIntro: "The job's input: ids and options only.",
  payloadLabel: (jobId: string) => `Input of job ${jobId}`,
  resultTitle: "Result",
  resultIntro:
    "The job's output, for example the ids of the API keys issued at set-up; none until the job ends. Keys that are shown once are never part of it.",
  resultLabel: (jobId: string) => `Result of job ${jobId}`,
});

/** The actions of `/provisioning-jobs/[jobId]`: retry a failed job, cancel a queued one (PF-83). */
export const JOB_ACTION_STRINGS = Object.freeze({
  sectionTitle: "Actions",
  noAction:
    "Nothing to do here: only a failed job can be retried and only a queued job can be canceled. A running job ends on its own.",
  working: "Working…",
  retry: "Retry",
  retryTitle: "Retry this job?",
  retryDescription:
    "A new job of the same kind starts for this OTA with the same input. This failed job stays as it is, as history.",
  retryProvisionDescription:
    "A new set-up job starts with the same input, and the OTA goes back to “Setting up”. When its schema already exists, only the platform's own steps run again. This failed job stays as it is, as history.",
  retryConfirm: "Retry job",
  retried: "A new job was started.",
  cancel: "Cancel job",
  cancelTitle: "Cancel this queued job?",
  cancelDescription:
    "The job is canceled and nothing more is sent to the OTA worker. The OTA's status does not change.",
  cancelConfirm: "Cancel job",
  keepJob: "Keep the job",
  canceled: "The job is canceled.",
  job: "Job",
  stepOf: (step: string) => `step ${step}`,
  /** A form field the admin cannot change (the hidden job id) is missing or invalid. */
  formExpired: "This form is out of date. Reload the page and try again.",
  jobGone: "This job no longer exists. Go back to the list of jobs.",
  /** `PROVISIONING_NOT_RETRYABLE` by its `details.reason`. */
  notFailed: "This job is no longer failed. Reload the page to see its status.",
  tenantNotFailed:
    "The OTA of this set-up job is no longer in the “Set-up failed” status, so its set-up cannot run again.",
  jobActive:
    "A job of this kind is already queued or running for this OTA. Wait for it to end, and retry only if it fails.",
  /** `CONFLICT` (`not_queued`) of a cancel. */
  notQueued:
    "Only a queued job can be canceled. This one was dispatched or ended in the meantime: reload the page.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** `/queues`: the BullMQ counts of `adminListQueues` (PF-84). */
export const QUEUE_LIST_STRINGS = Object.freeze({
  title: "Queues",
  intro:
    "The BullMQ queues of both backends right now: jobs waiting, running, delayed and failed, and how long the oldest waiting job has waited. Each queue opens its failed jobs.",
  platformTitle: "Platform queues",
  platformIntro: "Consumed by the platform worker. Their failed jobs can be retried here.",
  otaTitle: "OTA queues",
  otaIntro:
    "Consumed by the OTA worker, ota-tenant-ops included. View only: their failed jobs are retried in the OTA admin or by the developer.",
  columnQueue: "Queue",
  columnWaiting: "Waiting",
  columnActive: "Active",
  columnDelayed: "Delayed",
  columnFailed: "Failed",
  columnOldest: "Oldest waiting",
  noneWaiting: "None waiting",
  empty: "No queue.",
  unavailableTitle: "The queues could not be read",
  /** `SERVICE_UNAVAILABLE`: the API is unreachable, or it cannot reach Redis. */
  unavailable:
    "The queues cannot be read right now: the platform API or its Redis does not answer. Try again in a few minutes.",
});

/** `/queues/[queue]`: the failed jobs of `adminListFailedQueueJobs` and the retry of platform jobs (PF-84). */
export const QUEUE_DETAIL_STRINGS = Object.freeze({
  backToList: "All queues",
  platformOwner: "Platform queue",
  otaOwner: "OTA queue, view only",
  platformIntro:
    "A retry moves the job back to waiting with a new attempt budget, and the platform worker runs it again. Every retry is in the audit log.",
  otaNotice:
    "This queue belongs to the OTA backend. Its failed jobs are shown here, but they are retried in the OTA admin or by the developer, not here.",
  failedTitle: "Failed jobs",
  failedIntro: "The most recent failures first, at most 50. A job's data holds ids only.",
  caption: "Failed jobs, most recent failure first",
  empty: "No failed job in this queue.",
  columnId: "Job id",
  columnName: "Name",
  columnReason: "Failure reason",
  columnAttempts: "Attempts made",
  columnFailedAt: "Failed",
  columnData: "Data",
  columnAction: "Action",
  noReason: "No reason recorded",
  unknownTime: "Unknown",
  dataLabel: (jobId: string) => `Data of job ${jobId}`,
  /** A failed `ota-tenant-ops` job (`<jobId>-<attempt>`) links to its provisioning job, which can be retried. */
  provisioningJob: "Provisioning job",
  retry: "Retry",
  /** The rest of the retry button's accessible name, after "Retry", for screen readers. */
  retryJobSuffix: (jobId: string) => ` job ${jobId}`,
  retryTitle: (jobId: string) => `Retry job ${jobId}?`,
  retryDescription:
    "The job goes back to waiting with a new attempt budget, and the platform worker runs it again. The retry is in the audit log.",
  retryConfirm: "Retry job",
  retried: (jobId: string) => `Job ${jobId} waits for the platform worker again.`,
  working: "Working…",
  formExpired: "This form is out of date. Reload the page and try again.",
  /** `FORBIDDEN` (`ota_queue`). */
  otaQueue: "OTA queues are view only here: their jobs are retried in the OTA admin or by the developer.",
  /** `NOT_FOUND` of a retry: retried by someone else, or removed by BullMQ. */
  jobGone:
    "This job is no longer failed in this queue: it was retried or removed in the meantime. Reload the page.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
  unavailableTitle: "The failed jobs could not be read",
  unavailable: QUEUE_LIST_STRINGS.unavailable,
});

// ---- Plans and subscriptions (PAD-008) ----------------------------------------------------------------------------

/** A fee in basis points as a percentage with two decimals, in integer arithmetic: 150 → "1.50 %". */
export function formatBasisPoints(bps: number): string {
  const whole = Number.isSafeInteger(bps) ? Math.max(0, bps) : 0;
  return `${COUNT_FORMAT.format(Math.floor(whole / 100))}.${String(whole % 100).padStart(2, "0")} %`;
}

/** The quotas of a plan (`PlanLimits`). */
export interface PlanLimitsText {
  readonly staffSeats: number;
  readonly apiKeys: number;
  readonly customDomains: number;
  readonly liveMode: boolean;
}

/** What every plan page says about a plan: its state, the pricing page, its limits and its Stripe link. */
export const PLAN_STRINGS = Object.freeze({
  active: "Active",
  retired: "Retired",
  /** Public and active: the portal's pricing page and the create-OTA wizard offer it (PF-70). */
  onPricingPage: "On the pricing page",
  notPublic: "Not public",
  retiredHidden: "Retired, not offered",
  trialDays: (days: number) => (days === 0 ? "No trial" : counted(days, "day", "days")),
  limits: (limits: PlanLimitsText) =>
    [
      counted(limits.staffSeats, "staff seat", "staff seats"),
      counted(limits.apiKeys, "API key", "API keys"),
      counted(limits.customDomains, "custom domain", "custom domains"),
      limits.liveMode ? "may go live" : "test mode only",
    ].join(", "),
  tenantCount: (count: number) => counted(count, "OTA", "OTAs"),
  noAnnual: "No yearly option",
  stripeNotLinked: "Not linked",
  stripeLinked: "Linked",
  priceWarnings: (count: number) => counted(count, "price warning", "price warnings"),
  featureOn: "On",
  featureOff: "Off",
  noFeatures: "None",
});

/** `/plans`: every plan of `adminListPlans` and the new-plan form (README §2). */
export const PLAN_LIST_STRINGS = Object.freeze({
  title: "Plans",
  intro:
    "Every plan, public or not and active or retired, in the order of the pricing page. The portal's pricing page and its create-OTA wizard offer the plans that are public and active.",
  pricingPageLink: "Open the portal's pricing page",
  caption: "Plans, in the order of the pricing page",
  empty: "There is no plan yet.",
  columnPlan: "Plan",
  columnStatus: "Status",
  columnPricing: "Pricing page",
  columnMonthly: "Monthly",
  columnAnnual: "Yearly",
  columnTrial: "Free trial",
  columnLimits: "Limits",
  columnTenants: "OTAs",
  columnStripe: "Stripe",
  tenantsOf: (name: string) => `OTAs on ${name}`,
  unavailableTitle: "The plans could not be loaded",
});

/** The create and edit forms of a plan (`adminCreatePlan`, `adminUpdatePlan`): structured fields, never raw JSON. */
export const PLAN_FORM_STRINGS = Object.freeze({
  newPlan: "New plan",
  createTitle: "New plan",
  createIntro:
    "A new plan is active at once. Its code and its currency never change afterwards. The Stripe product and prices are linked on the plan's page once the plan exists.",
  editTitle: "Edit the plan",
  editIntro:
    "The code and the currency never change. New limits and features reach both backends within 60 seconds; existing OTAs on the plan get them too.",
  codeLabel: "Code",
  codeHint:
    "The plan's permanent key: 2 to 40 lower-case letters, digits and underscores, starting with a letter (growth, early_access).",
  codeInvalid:
    "Enter a code of 2 to 40 lower-case letters, digits and underscores that starts with a letter.",
  codeTaken: "A plan with this code exists already. Choose another code.",
  nameLabel: "Name",
  nameHint: "Shown on the pricing page, in the portal and here.",
  nameRequired: "Enter a name.",
  nameTooLong: "Enter a name of at most 100 characters.",
  descriptionLabel: "Description (optional)",
  descriptionHint: "One or two sentences for the pricing page. Leave it empty for none.",
  descriptionTooLong: "Enter a description of at most 2,000 characters.",
  currencyLabel: "Currency",
  currencyHint: "The ISO 4217 code of both prices, such as EUR.",
  currencyInvalid: "Enter the three capital letters of a currency code, such as EUR.",
  currencyUnknown: "Velexis does not know this currency. Enter an ISO 4217 code such as EUR.",
  pricesTitle: "Prices",
  /** The currency of the price labels while a new plan's currency field is empty. */
  noCurrency: "the plan's currency",
  pricesIntro: (currency: string) =>
    `Without tax, in ${currency}. Stripe charges the linked Stripe prices; these are what the pricing page shows.`,
  monthlyPriceLabel: (currency: string) => `Monthly price (${currency})`,
  monthlyPriceHint: "For example 149.00; 0.00 for a free plan.",
  annualPriceLabel: (currency: string) => `Yearly price (${currency}, optional)`,
  annualPriceHint: "For example 1490.00. Leave it empty for no yearly option.",
  priceRequired: "Enter the monthly price, such as 149.00 (0.00 for a free plan).",
  priceInvalid: "Enter an amount such as 149.00: up to 10 digits, with at most two decimals.",
  priceCurrency: "The price must be in the plan's currency.",
  trialDaysLabel: "Free trial (days)",
  trialDaysHint: "The free days of an OTA's first subscription; 0 for none.",
  trialDaysInvalid: "Enter a whole number of days from 0 to 365.",
  limitsTitle: "Limits",
  limitsIntro: "The quotas both backends enforce for every OTA on the plan.",
  staffSeatsLabel: "Staff seats",
  staffSeatsHint: "Active members plus pending invitations.",
  apiKeysLabel: "API keys",
  apiKeysHint: "Keys that are neither revoked nor expired.",
  customDomainsLabel: "Custom domains",
  customDomainsHint: "Custom storefront domains; 0 for none.",
  countInvalid: "Enter a whole number, 0 or more.",
  liveModeLabel: "OTAs on this plan may go live",
  liveModeHint: "Without it, the OTAs on the plan stay in test mode.",
  featuresTitle: "Features",
  featuresIntro:
    "The feature flags the plan unlocks, by name, each on or off. Remove a flag to leave it unset; empty rows are ignored.",
  featuresEmpty: "No feature flag.",
  featureName: (position: number) => `Name of feature ${position}`,
  featureOn: (position: number) => `Feature ${position} is on`,
  featureOnShort: "On",
  addFeature: "Add a feature",
  removeFeature: "Remove",
  removeFeatureOf: (position: number) => ` feature ${position}`,
  featureNameInvalid:
    "Feature names start with a lower-case letter, followed by up to 63 letters and digits (queues, customReports).",
  featureDuplicate: "Each feature can be listed only once.",
  featuresTooMany: "A plan has at most 50 features.",
  offerTitle: "Offer",
  isPublicLabel: "Public: offer the plan on the pricing page and in the create-OTA wizard",
  isPublicHint:
    "The portal offers public plans while they are active. A plan that is not public can still be given to an OTA here.",
  sortOrderLabel: "Order on the pricing page",
  sortOrderHint: "Lowest first, from 0 to 10,000.",
  sortOrderInvalid: "Enter a whole number from 0 to 10,000.",
  settlementFeeLabel: "Settlement fee (basis points)",
  settlementFeeHint:
    "The Velexis fee on the net captured volume of payments on the Velexis Stripe account (M5): 150 is 1.50 %. From 0 to 10,000.",
  settlementFeeInvalid: "Enter a whole number of basis points from 0 to 10,000.",
  create: "Create plan",
  creating: "Creating…",
  save: "Save changes",
  saving: "Saving…",
  cancel: "Cancel",
  created: (name: string) => `The plan ${name} is created and active.`,
  createdPublic: "It is public, so the portal's pricing page and its create-OTA wizard offer it now.",
  createdHidden:
    "It is not public, so the pricing page does not show it. It can still be given to an OTA here.",
  openPlan: "Open the plan",
  saved: "The plan is saved.",
  /** `412 PRECONDITION_FAILED`: the plan changed since the page was loaded. */
  stale:
    "Someone changed this plan since the page was loaded, so your changes were not saved. Reload the page to see the plan as it is now, then make your changes again.",
  reload: "Reload the page",
  planGone: "This plan no longer exists. Go back to the list of plans.",
  formExpired: "This form is out of date. Reload the page and try again.",
  /**
   * `502 PROVIDER_ERROR` of an edit (PAD-012): a new price of a plan with a linked Stripe price is compared with Stripe
   * before the save, and Stripe did not answer.
   */
  providerError:
    "Stripe could not be reached to compare the linked prices with the new price, so nothing was saved. Try again in a few minutes.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** `/plans/[planCode]`: one plan of `adminListPlans`, its edit form and its retirement (README §2). */
export const PLAN_DETAIL_STRINGS = Object.freeze({
  title: "Plan",
  backToList: "All plans",
  unavailableTitle: "This plan could not be loaded",
  summaryTitle: "Plan",
  code: "Code",
  currency: "Currency",
  status: "Status",
  pricingPage: "Pricing page",
  monthlyPrice: "Monthly price",
  annualPrice: "Yearly price",
  trial: "Free trial",
  limits: "Limits",
  features: "Features",
  settlementFee: "Settlement fee",
  sortOrder: "Order on the pricing page",
  tenants: "OTAs on the plan",
  created: "Created",
  updated: "Last changed",
  version: "Version",
  stripeTitle: "Stripe",
  stripeIntro:
    "The Stripe product and the monthly and yearly prices linked to the plan, whether Stripe Checkout can start for each interval, and how many differences the last comparison with Stripe found. An interval without a linked price cannot check out with Stripe. Each difference shows in words next to its price under “Link Stripe prices”.",
  stripeProduct: "Stripe product",
  stripePriceMonth: "Monthly Stripe price",
  stripePriceYear: "Yearly Stripe price",
  notLinked: "Not linked",
  checkoutTitle: "Stripe Checkout",
  checkoutMonth: "Monthly",
  checkoutYear: "Yearly",
  checkoutOpen: "Available",
  checkoutClosed: "Not available",
  /**
   * The number of warnings of the last comparison; the warnings themselves show only in words next to their price in
   * "Link Stripe prices" (lead decision (5k) of 2026-11-05 dropped PAD-008's raw table of them here).
   */
  warnings: "Price warnings",
  warningsNone: "No price warning",
  // Retire and reactivate (`isActive` of `adminUpdatePlan`)
  lifecycleTitle: "Offer the plan",
  retiredNotice:
    "This plan is retired: the pricing page, the create-OTA wizard and manual subscriptions no longer offer it. The OTAs on it keep it.",
  retire: "Retire plan",
  retireTitle: (name: string) => `Retire ${name}?`,
  retireDescription:
    "The plan leaves the pricing page and the create-OTA wizard at once, and no manual subscription can be moved to it. The OTAs and subscriptions on the plan keep it.",
  retireConfirm: "Retire plan",
  retiredDone: "The plan is retired. The pricing page no longer shows it.",
  reactivate: "Make the plan active again",
  reactivateTitle: (name: string) => `Make ${name} active again?`,
  reactivateDescription:
    "The plan can be chosen again: when it is public, the pricing page and the create-OTA wizard offer it again at once.",
  reactivateConfirm: "Make active",
  reactivatedDone: "The plan is active again.",
  working: "Working…",
});

/** `/subscriptions`: every subscription row of `adminListSubscriptions`. */
export const SUBSCRIPTION_LIST_STRINGS = Object.freeze({
  title: "Subscriptions",
  intro:
    "Every subscription of every OTA, current or ended, newest first. Before Stripe Billing (M5) every OTA has a manual trial. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Subscription filters",
  statusLabel: "Status",
  providerLabel: "Billing",
  planLabel: "Plan",
  retiredPlan: (name: string) => `${name} (retired)`,
  caption: "Subscriptions, newest first",
  empty: "No subscription matches these filters.",
  columnSubscription: "Subscription",
  columnOta: "OTA",
  columnPlan: "Plan",
  columnStatus: "Status",
  columnBilling: "Billing",
  columnTrialEnds: "Trial ends",
  columnPeriodEnds: "Period ends",
  columnCreated: "Created",
  none: "None",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every subscription",
  unavailableTitle: "The subscriptions could not be loaded",
});

/** `/subscriptions/[subscriptionId]`: one subscription of `adminGetSubscription` with its invoices and Stripe events. */
export const SUBSCRIPTION_DETAIL_STRINGS = Object.freeze({
  title: "Subscription",
  backToList: "All subscriptions",
  unavailableTitle: "This subscription could not be loaded",
  summaryTitle: "Subscription",
  id: "Subscription id",
  ota: "OTA",
  plan: "Plan",
  status: "Status",
  billing: "Billing",
  interval: "Interval",
  trialEnds: "Trial ends",
  periodStart: "Current period started",
  periodEnd: "Current period ends",
  cancelAtPeriodEnd: "Cancels at period end",
  canceledAt: "Canceled",
  stripeCustomer: "Stripe customer",
  stripeSubscription: "Stripe subscription",
  created: "Created",
  version: "Version",
  none: "None",
  notYet: "Not yet",
  yes: "Yes",
  no: "No",
  stripeBilledTitle: "Billed by Stripe",
  stripeBilled:
    "Stripe bills this subscription, so it cannot be edited here: the owners change it in the Stripe Customer Portal, and Stripe's webhooks keep this page up to date. When a webhook was missed or the row drifted, resync it from Stripe.",
  invoicesTitle: "Invoices",
  invoicesIntro: "The invoices of the subscription, newest first (at most 50). A manual trial has none.",
  /** Links from the subscription to the lists of its OTA (PAD-012). */
  allInvoicesOfOta: "All invoices of this OTA",
  allEventsOfOta: "All Stripe events of this OTA",
  eventsReprocessHint:
    "A failed or ignored event can be reprocessed on the Stripe events page once its cause is fixed.",
  invoicesCaption: "Invoices, newest first",
  invoicesEmpty: "No invoice.",
  invoiceNumber: "Number",
  invoiceStatus: "Status",
  invoicePeriod: "Period",
  invoiceTotal: "Total",
  invoiceDue: "Amount due",
  invoiceIssued: "Issued",
  invoicePaid: "Paid",
  invoiceLinks: "Stripe",
  invoicePage: "Invoice page",
  invoicePdf: "PDF",
  invoicePageOf: (number: string) => ` of invoice ${number}`,
  /** Between the two days of an invoice period: "Mar 1, 2027 to Apr 1, 2027". */
  periodTo: "to",
  eventsTitle: "Stripe events",
  eventsIntro:
    "The Stripe webhook events of the subscription's OTA, newest first (at most 50). A manual trial has none.",
  eventsCaption: "Stripe events, newest first",
  eventsEmpty: "No Stripe event.",
  eventId: "Event",
  eventType: "Type",
  eventStatus: "Status",
  eventAttempts: "Attempts",
  eventError: "Last error",
  eventReceived: "Received",
  eventProcessed: "Processed",
});

/** "Edit manual subscription" (`adminUpdateManualSubscription`, **reason**, `If-Match`; PF-75). */
export const MANUAL_SUBSCRIPTION_STRINGS = Object.freeze({
  title: "Edit the manual subscription",
  intro:
    "A manual subscription is the trial of an OTA before Stripe Billing (M5), or the subscription of an OTA you bill outside Stripe. Change its plan, the end of its trial or its status; the reason is kept in the audit log with your name.",
  planLabel: "Plan",
  planHint:
    "Active plans only; plans that are not public can be chosen too. A new plan applies to the OTA at once.",
  currentPlan: (name: string) => `${name} (current)`,
  retiredPlan: (name: string) => `${name} (current, retired)`,
  trialEndLabel: "Trial ends on",
  trialEndHint: (time: string) => `The date in UTC; the trial ends at ${time} UTC of that day, as now.`,
  trialEndHintMidnight: "The date in UTC; the trial ends at the start of that day (00:00 UTC).",
  trialEndInvalid: "Enter a valid date for the end of the trial.",
  statusLabel: "Status",
  statusHint:
    "“Active” means the OTA pays outside Stripe, so it can go live and gets no trial reminders; “Trial” makes it a trial again; “Canceled” ends it.",
  statusUnchanged: (label: string) => `${label} (current)`,
  noChange: "Change the plan, the end of the trial or the status first.",
  save: "Save changes…",
  confirmTitle: "Save the changes to this subscription?",
  confirmDescription: "These changes are saved, and the reason is kept in the audit log:",
  changePlan: (from: string, to: string) => `Plan: ${from} → ${to}`,
  changeTrialEnd: (from: string, to: string) => `Trial ends: ${from} → ${to}`,
  changeStatus: (from: string, to: string) => `Status: ${from} → ${to}`,
  confirm: "Save changes",
  working: "Saving…",
  saved: "The subscription is saved.",
  savedTrialEnd: "The trial now ends:",
  savedStatus: "Status now:",
  savedPlan: "Plan now:",
  /** `409 CONFLICT` by `details.reason`. */
  stripeBilled:
    "Stripe bills this subscription now, so it can no longer be edited here. Reload the page to see it.",
  currentExists: "This OTA already has another current subscription, so this one cannot be reopened.",
  /** `422 UNPROCESSABLE` (`plan_not_active`). */
  planNotActive: "This plan is retired or no longer exists. Choose an active plan.",
  /** `412 PRECONDITION_FAILED`. */
  stale:
    "Someone changed this subscription since the page was loaded, so your changes were not saved. Reload the page to see it as it is now, then make your changes again.",
  reload: "Reload the page",
  subscriptionGone: "This subscription no longer exists. Go back to the list of subscriptions.",
  formExpired: "This form is out of date. Reload the page and try again.",
  plansUnavailable:
    "The plans could not be loaded, so only the current plan can be kept. Reload the page to change it.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

// ---- Accounts, platform admins and the audit log (PAD-009) ------------------------------------------------------

/** `/accounts`: the search of `adminListAccounts` (PF-87). */
export const ACCOUNT_LIST_STRINGS = Object.freeze({
  title: "Accounts",
  intro:
    "Every account of the portal and of this admin, newest first. Search by part of the e-mail address or the name; the address of this page keeps the filters, so a search can be shared.",
  filtersLabel: "Account filters",
  searchLabel: "Search",
  searchPlaceholder: "E-mail address or name",
  statusLabel: "Status",
  caption: "Accounts, newest first",
  empty: "No account matches these filters.",
  columnAccount: "Account",
  columnStatus: "Status",
  columnMfa: "Two-factor",
  columnAdmin: "Platform admin",
  columnLastLogin: "Last sign-in",
  columnCreated: "Created",
  mfaOn: "On",
  mfaOff: "Off",
  yes: "Yes",
  no: "No",
  never: "Never",
  invalidFilters: "The filters in this address are not valid. Clear them and search again.",
  showAll: "Show every account",
  unavailableTitle: "The accounts could not be loaded",
});

/** `/accounts/[accountId]`: one account of `adminGetAccount` (PF-87). */
export const ACCOUNT_DETAIL_STRINGS = Object.freeze({
  title: "Account",
  backToList: "All accounts",
  unavailableTitle: "This account could not be loaded",
  none: "None",
  never: "Never",
  yes: "Yes",
  no: "No",
  accountTitle: "Account",
  id: "Account id",
  email: "E-mail address",
  emailVerified: "E-mail address verified",
  name: "Name",
  locale: "Language",
  timeZone: "Time zone",
  status: "Status",
  mfa: "Two-factor authentication",
  mfaOnSince: "On since",
  mfaOn: "On",
  mfaOff: "Off",
  platformAdmin: "Platform admin",
  failedLogins: "Failed sign-ins in a row",
  lockedUntil: "Locked until",
  notLocked: "Not locked",
  /** Beside the "Locked" badge while the sign-in lockout runs: "Locked until 21 Nov 2026, 10:15". */
  lockedNowUntil: "until",
  lastLogin: "Last sign-in",
  created: "Created",
  version: "Version",
  sessionsTitle: "Sessions",
  activeSessions: (count: number) =>
    count === 0 ? "No active session" : counted(count, "active session", "active sessions"),
  sessionsHint:
    "Sign-ins to the portal and to this admin that are neither signed out nor expired. Disabling the account or resetting its two-factor authentication ends all of them.",
  membershipsTitle: "Memberships",
  membershipsCaption: "Active memberships, one per OTA",
  membershipsEmpty: "This account is a member of no OTA.",
  membershipOta: "OTA",
  membershipName: "Name",
  membershipStatus: "OTA status",
  membershipRole: "Role",
  auditTitle: "Recent audit",
  auditIntro: "The last 50 rows this account acted in or that are about it, newest first.",
  actorAudit: "Everything this account did",
  targetAudit: "Everything done to this account",
});

/** The actions of `/accounts/[accountId]` (`adminUnlockAccount`, `adminDisableAccount`, …; PF-87). */
export const ACCOUNT_ACTION_STRINGS = Object.freeze({
  sectionTitle: "Actions",
  sectionIntro:
    "Every action is in the audit log with your name; disabling, enabling and resetting two-factor authentication also keep your reason there.",
  working: "Working…",
  noAction: "Nothing to do here: this account is deleted.",
  statusNow: "Status now:",
  unlock: "Unlock",
  unlockTitle: (name: string) => `Unlock ${name}?`,
  unlockDescription:
    "This clears the failed sign-in count and the lockout, so the next sign-in with the right password works. It needs no reason; the audit log keeps the counts before and after.",
  unlockConfirm: "Unlock account",
  unlocked: "The account is unlocked.",
  disable: "Disable",
  disableTitle: (name: string) => `Disable ${name}?`,
  disableDescription:
    "The person can no longer sign in to the portal, to this admin or to any OTA admin, and every session ends at once. Nothing is deleted, and the account can be enabled again.",
  disableConfirm: "Disable account",
  disabled: "The account is disabled.",
  enable: "Enable",
  enableTitle: (name: string) => `Enable ${name}?`,
  enableDescription:
    "The person can sign in again. The sessions that ended when the account was disabled stay ended.",
  enableConfirm: "Enable account",
  enabled: "The account is enabled again.",
  resetMfa: "Reset two-factor",
  resetMfaTitle: (name: string) => `Reset the two-factor authentication of ${name}?`,
  resetMfaDescription:
    "Only after you have checked the person's identity outside Velexis; write in the reason how. Two-factor authentication is turned off, the recovery codes are deleted, every session ends and the person gets an e-mail. You confirm with a code from your authenticator app.",
  resetMfaConfirm: "Reset two-factor authentication",
  mfaReset: "Two-factor authentication is turned off for this account, and the person got an e-mail.",
  /** Why an action is not offered. */
  selfNote: "This is your own account: it cannot be disabled here.",
  adminResetNote:
    "This account is a platform admin, so its two-factor authentication cannot be reset here. Another admin revokes the admin rights first, or the developer runs admin:reset-mfa on the VM.",
  /** A form field the admin cannot change (the hidden account id) is missing or invalid. */
  formExpired: "This form is out of date. Reload the page and try again.",
  accountGone: "This account no longer exists. Go back to the list of accounts.",
  /** `FORBIDDEN` by its `details.reason`. */
  self: "You cannot do this to your own account.",
  lastAdmin: "This is the last active platform admin, so it cannot be disabled.",
  platformAdmin:
    "This account is a platform admin, so its two-factor authentication cannot be reset here. Revoke the admin rights first.",
  /** `CONFLICT` by its `details.reason`. */
  notEnabled: "This account is already disabled or deleted. Reload the page to see its status.",
  notDisabled: "Only a disabled account can be enabled. Reload the page to see its status.",
  mfaNotEnabled: "This account has no two-factor authentication to reset. Reload the page.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** The roles of `AdminRole` (PBE-091), as the Admins page names them. */
export const ADMIN_ROLE_LABELS = Object.freeze({
  platform_admin: "Platform admin",
  reconciliation: "Reconciliation role",
});

/**
 * `/admins`: the platform admins and the holders of the reconciliation role of `adminListAdmins`, granted and revoked
 * here (PF-86; PAD-024 for the role). The words of the role's dialogs and their refusals, the column "Roles" and the
 * new caption are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the
 * owner may change it; "Grant the reconciliation role" and "Revoke the role" are the block's own. 2026-11-30: accepted
 * with the owner's go for wave 76 ("start the next development wave").
 */
export const ADMIN_LIST_STRINGS = Object.freeze({
  title: "Platform admins",
  intro:
    "The accounts that can sign in to this admin, by name. Every admin uses two-factor authentication on every sign-in; granting and revoking ask for a code from your authenticator app.",
  caption: "Platform admins and holders of the reconciliation role, by name",
  empty: "No platform admin.",
  columnName: "Name",
  columnEmail: "E-mail address",
  columnRoles: "Roles",
  columnMfa: "Two-factor",
  columnLastLogin: "Last sign-in",
  columnAction: "Action",
  mfaOn: "On",
  mfaOff: "Off",
  never: "Never",
  you: "You",
  unavailableTitle: "The platform admins could not be loaded",
  working: "Working…",
  grant: "Grant admin rights",
  grantTitle: "Grant platform admin rights",
  grantDescription:
    "The account must already exist, be active, have a verified e-mail address and use two-factor authentication. The new admin signs in on this admin's own address; their portal sessions stay as they are. You confirm with a code from your authenticator app.",
  emailLabel: "E-mail address of the account",
  emailHint: "The address the person signs in to the portal with.",
  grantConfirm: "Grant admin rights",
  granted: (name: string) => `${name} is now a platform admin.`,
  emailInvalid: "Enter the e-mail address of an existing account, like name@example.com.",
  revoke: "Revoke",
  /** The rest of the revoke button's accessible name, after "Revoke", for screen readers. */
  revokeSuffix: (name: string) => ` the admin rights of ${name}`,
  revokeTitle: (name: string) => `Revoke the admin rights of ${name}?`,
  revokeDescription:
    "Their admin sessions end at once and they can no longer sign in here. Their portal account and its sessions stay as they are. You confirm with a code from your authenticator app.",
  /** The revoke of a platform admin who also holds the reconciliation role, which stays (PBE-091). */
  revokeDescriptionHolder:
    "Their admin sessions end at once. They keep the reconciliation role, so they can sign in here again for its area only. Their portal account and its sessions stay as they are. You confirm with a code from your authenticator app.",
  revokeConfirm: "Revoke admin rights",
  revoked: (name: string) => `${name} is no longer a platform admin.`,
  // The reconciliation role (PAD-024; adminGrantReconciliationRole and adminRevokeReconciliationRole of PBE-091)
  grantRole: "Grant the reconciliation role",
  grantRoleTitle: "Grant the reconciliation role",
  grantRoleDescription:
    "The account must already exist, be active, have a verified e-mail address and use two-factor authentication. The holder signs in on this admin's own address and sees the Reconciliation area only, unless they are a platform admin too. Their portal sessions stay as they are. You confirm with a code from your authenticator app.",
  grantRoleConfirm: "Grant the reconciliation role",
  roleGranted: (name: string) => `${name} now holds the reconciliation role.`,
  revokeRole: "Revoke the role",
  /** The rest of the role's revoke button's accessible name, after "Revoke the role", for screen readers. */
  revokeRoleSuffix: (name: string) => ` of ${name}`,
  revokeRoleTitle: (name: string) => `Revoke the reconciliation role of ${name}?`,
  /** What a revoke does (PAD-024 step 2): the area goes with the next request, an open handoff stops working. */
  revokeRoleDescription:
    "They lose the Reconciliation area with their next request, and a booking they opened through a handoff that is still open stops working. A person who is no platform admin is signed out of this admin; a platform admin keeps their admin rights and sessions. You confirm with a code from your authenticator app.",
  revokeRoleConfirm: "Revoke the role",
  roleRevoked: (name: string) => `${name} no longer holds the reconciliation role.`,
  /** `NOT_FOUND` of the role's revoke: the account holds no current role. */
  notHolder: "This account no longer holds the reconciliation role. Reload the page.",
  /** `CONFLICT` (`already_holds_role`). */
  alreadyHoldsRole: "This account holds the reconciliation role already.",
  /** Why the revoke button is disabled. */
  selfNote: "You cannot revoke your own admin rights.",
  lastAdminNote: "The last platform admin cannot be revoked.",
  formExpired: "This form is out of date. Reload the page and try again.",
  /** `NOT_FOUND` of a grant: no account has the address. */
  noAccount: "No account has this e-mail address. The person signs up in the portal first.",
  /** `NOT_FOUND` of a revoke. */
  notAdmin: "This account is no longer a platform admin. Reload the page.",
  /** `CONFLICT` (`already_admin`). */
  alreadyAdmin: "This account is already a platform admin.",
  /** `UNPROCESSABLE` by its `details.reason`. */
  accountNotActive: "This account is not active: it is locked, disabled or deleted.",
  emailNotVerified: "This account has not verified its e-mail address yet.",
  mfaNotEnabled:
    "This account does not use two-factor authentication. The person turns it on in the portal first.",
  /** `FORBIDDEN` by its `details.reason`. */
  self: "You cannot revoke your own admin rights.",
  lastAdmin: "This is the last active platform admin, so the rights cannot be revoked.",
  /** `platform_admin_required` (PBE-091): the caller holds the reconciliation role but is no platform admin. */
  platformAdminRequired:
    "Only a platform admin can grant or revoke admin rights and the reconciliation role.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/**
 * `/` for a holder of the reconciliation role who is no platform admin (PAD-024 step 4), while the section
 * "Reconciliation" has no entry yet. Proposed (lead), made after the owner's go for wave 75 and named in the wave's
 * report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next
 * development wave").
 */
export const RECONCILIATION_LANDING_STRINGS = Object.freeze({
  title: "Reconciliation",
  notBuilt:
    "The Reconciliation area is not built yet. Its pages come with a later version of this admin; until then there is nothing to work on here.",
});

/** `/audit`: the search of `adminListAudit` and the CSV export (PF-85). */
export const AUDIT_STRINGS = Object.freeze({
  title: "Audit log",
  intro:
    "Every change of the platform and every sensitive read, newest first. The address of this page keeps the filters, so a search can be shared. Times and the period are in UTC.",
  filtersLabel: "Audit filters",
  tenantLabel: "OTA (tenant id)",
  tenantPlaceholder: "ten_…",
  actorAccountLabel: "Acting account (account id)",
  actorAccountPlaceholder: "acc_…",
  actorTypeLabel: "Actor",
  actionLabel: "Action",
  targetTypeLabel: "Target kind",
  targetIdLabel: "Target id",
  fromLabel: "From (UTC)",
  toLabel: "To (UTC, included)",
  caption: "Audit rows, newest first",
  empty: "No audit row matches these filters.",
  columnWhen: "When",
  columnOta: "OTA",
  columnActor: "Actor",
  columnAction: "Action",
  columnTarget: "Target",
  columnRequest: "Request",
  columnClient: "IP and browser",
  columnDetails: "Details",
  none: "None",
  detailsOf: (id: string) => `Details of audit row ${id}`,
  invalidFilters: "The filters in this address are not valid. Clear them and search again.",
  periodOrder: "The first day of the period is after its last day. Choose the period again.",
  showAll: "Show the whole audit log",
  unavailableTitle: "The audit log could not be loaded",
  exportTitle: "Export CSV",
  exportIntro:
    "The rows of these filters as a CSV file, newest first, at most 100,000 rows. The export is itself written to the audit log, and the file holds e-mail and IP addresses: keep it safe.",
  exportLink: "Download CSV",
  exportNeedsPeriod: "Choose a period (from and to) to export: at most one year.",
  exportTooLong: "The period is longer than one year. Choose at most one year to export.",
  /** The plain-text answers of `/audit/export.csv` when there is no file. */
  exportInvalid: "The filters of this export are not valid. Go back to the audit log and choose them again.",
  exportFailed: (message: string) => `The audit log could not be exported. ${message}`,
});

/** The roles of the members and invitations of an OTA (`TenantRole`). */
export const ROLE_LABELS = Object.freeze({
  owner: "Owner",
  admin: "Admin",
  agent: "Agent",
  finance: "Finance",
  viewer: "Viewer",
});

/** Why an OTA is suspended (`SuspensionReason`, PADR-0014). */
export const SUSPENSION_REASON_LABELS = Object.freeze({
  billing: "Billing: the subscription is unpaid",
  abuse: "Abuse",
  request: "The OTA asked for it",
  admin: "Velexis decision",
});

/** The billing banner of the tenant row (`BillingNotice`). */
export const BILLING_NOTICE_LABELS = Object.freeze({
  past_due: "A payment failed",
  trial_ending: "The trial ends soon",
});

/** The billing banner of the portal for a subscription (`Subscription.banner`). */
export const SUBSCRIPTION_BANNER_LABELS = Object.freeze({
  past_due: "A payment failed",
  trial_ending: "The trial ends soon",
  canceled: "Canceled",
});

/** Who bills a subscription (`Subscription.billingProvider`). */
export const BILLING_PROVIDER_LABELS = Object.freeze({
  manual: "Manual (no Stripe)",
  stripe: "Stripe Billing",
});

/** `BillingInterval`. */
export const BILLING_INTERVAL_LABELS = Object.freeze({ month: "Monthly", year: "Yearly" });

/** Whose Amadeus credentials a connection uses (`AmadeusConnection.credentialSource`). */
export const CREDENTIAL_SOURCE_LABELS = Object.freeze({
  velexis: "Velexis account, office from the pool",
  tenant: "The OTA's own credentials",
});

/** Which Stripe account a payment connection charges on (`PaymentConnection.accountMode`). */
export const PAYMENT_ACCOUNT_MODE_LABELS = Object.freeze({
  velexis: "Velexis Stripe account",
  connect_standard: "The OTA's account through Stripe Connect",
  api_keys: "The OTA's account through its own API keys",
});

/** The payment providers of a payment connection (`PaymentConnection.provider`). */
export const PAYMENT_PROVIDER_LABELS = Object.freeze({ stripe: "Stripe" });

/** `Domain.kind`. */
export const DOMAIN_KIND_LABELS = Object.freeze({ subdomain: "Sub-domain", custom: "Custom domain" });

/** `Domain.purpose`. */
export const DOMAIN_PURPOSE_LABELS = Object.freeze({
  storefront: "Storefront",
  api: "API",
  console: "Console",
});

/** `ProvisioningJobKind` (PADR-0001 item 8). */
export const JOB_KIND_LABELS = Object.freeze({
  provision: "Set-up",
  migrate: "Migration",
  suspend: "Suspension",
  resume: "Resumption",
});

/** `AuditActorType`. */
export const AUDIT_ACTOR_LABELS = Object.freeze({
  account: "Portal user",
  platform_admin: "Platform admin",
  api_key: "API key",
  system: "System",
});

// ---- Tenant actions (PAD-005) -------------------------------------------------------------------------------------

/** What every action form of `/tenants/[tenantId]` says (README §2 tenant key actions). */
export const TENANT_ACTION_STRINGS = Object.freeze({
  sectionTitle: "Actions",
  sectionIntro:
    "Every action is in the audit log with your name; suspending, resuming and changing a connection also keep your reason there.",
  working: "Working…",
  /** A form field the admin cannot change (a hidden id) is missing or invalid: the page is older than the form. */
  formExpired: "This form is out of date. Reload the page and try again.",
  reload: "Reload the page",
  tenantGone: "This OTA no longer exists. Go back to the tenant list.",
  /** `RATE_LIMITED` with the wait of `Retry-After`. */
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
  job: "Job",
  stepOf: (step: string) => `step ${step}`,
});

/** Suspend and resume (`adminSuspendTenant`, `adminResumeTenant`; PADR-0014, PF-82). */
export const LIFECYCLE_STRINGS = Object.freeze({
  title: "Suspension",
  suspend: "Suspend",
  suspendTitle: (name: string) => `Suspend ${name}?`,
  suspendDescription:
    "The storefront and the OTA API answer that the OTA is suspended within 60 seconds, the OTA worker expires its open checkouts, and the owners get an e-mail. Paid bookings are still ticketed, and nothing is deleted.",
  suspendConfirm: "Suspend OTA",
  suspensionReasonLabel: "Kind of suspension",
  suspensionReasonHint:
    "Stored on the OTA and shown to its owners. Billing suspensions are set by billing sync only.",
  suspensionReasonInvalid:
    "Choose the kind of suspension: abuse, a request of the OTA, or a Velexis decision.",
  resume: "Resume",
  resumeTitle: (name: string) => `Resume ${name}?`,
  resumeDescription:
    "The storefront and the OTA API serve the OTA again within 60 seconds, and the owners get an e-mail.",
  resumeBillingDescription:
    "This OTA is suspended for billing: it can be resumed only while its subscription is in trial or active. Billing sync also resumes it on its own when the payment arrives.",
  resumeConfirm: "Resume OTA",
  /** Neither action applies to an OTA in set-up or whose set-up failed. */
  notApplicable: "Only an active OTA can be suspended, and only a suspended one resumed.",
  suspended: "The OTA is suspended.",
  resumed: "The OTA is active again.",
  newStatus: "Status now:",
  notActive: "Only an active OTA can be suspended. Reload the page to see its current status.",
  notSuspended: "Only a suspended OTA can be resumed. Reload the page to see its current status.",
  subscriptionNotActive:
    "This OTA is suspended for billing and its subscription is neither in trial nor active, so it cannot be resumed yet.",
});

/** Re-run the tenant migrations (`adminMigrateTenant`). */
export const MIGRATE_STRINGS = Object.freeze({
  title: "Tenant migrations",
  intro: (schemaVersion: string) => `The OTA's schema is at ${schemaVersion}.`,
  noSchema: "This OTA has no schema yet, so there is nothing to migrate.",
  targetVersionLabel: "Target version (optional)",
  targetVersionHint: "For example 0002_add_ticketing_queue. Leave it empty to apply every pending migration.",
  targetVersionInvalid:
    "Enter a migration version such as 0002_add_ticketing_queue, or leave the field empty.",
  migrate: "Migrate",
  migrateTitle: (name: string) => `Run the tenant migrations of ${name}?`,
  migrateAll:
    "A migrate job applies every pending tenant migration to the OTA's schema. Its result shows on the job; a failure never changes the OTA's status.",
  migrateTo: (version: string) =>
    `A migrate job applies the pending tenant migrations up to ${version} to the OTA's schema. Its result shows on the job; a failure never changes the OTA's status.`,
  migrateConfirm: "Start migration",
  started: "The migrate job is on its way to the OTA worker.",
  migrateJobActive: "A migrate job of this OTA is already queued or running. Wait until it ends.",
  schemaMissing: "This OTA has no schema yet, so there is nothing to migrate.",
});

/** Disable or enable a connection (`adminSetConnectionStatus`, **reason**). */
export const CONNECTION_STATUS_STRINGS = Object.freeze({
  disable: "Disable connection",
  enable: "Enable connection",
  /** Read after the button's text, so each button names its connection. */
  of: (connection: string) => ` (${connection})`,
  disableTitle: (connection: string) => `Disable the connection ${connection}?`,
  enableTitle: (connection: string) => `Enable the connection ${connection}?`,
  /**
   * The emergency stop (plan §4.4, PADR-0020 item 10; PAD-019 step 6): `disabled` serves nothing, existing bookings
   * included. The words are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report,
   * where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
   */
  disableAmadeus:
    "This is the emergency stop. Every Amadeus call of the OTA in this environment stops until the connection is enabled again: new searches and bookings, and also the servicing of existing bookings, the ticketing of paid bookings included. For a source that tickets later, it also stops the ticketing request and the polling of bookings whose payment is captured. To stop only new sales and keep existing bookings serviced, switch the source off for this OTA on the Supply tab instead.",
  disablePayment: "The OTA can take no payment in this environment until the connection is enabled again.",
  enableDescription: "The OTA can use the connection again within 60 seconds.",
  disableConfirm: "Disable connection",
  enableConfirm: "Enable connection",
  statusNow: "The connection is now:",
  notDisabled: "This connection is not disabled, so it cannot be enabled. Reload the page to see its status.",
  /** `no_office`: a disabled Velexis connection without an office; this page offers "Assign office" only while pending. */
  noOffice:
    "This Amadeus connection has no office, so it cannot work again. Assign it an available office on the office pool page: that activates it.",
  deauthorized:
    "The OTA disconnected this Stripe account in Stripe, so the connection cannot work again until the OTA connects it in the portal.",
  connectionGone: "This OTA has no such connection any more. Reload the page.",
});

/** The internal notes and the legal name (`adminUpdateTenant`, `If-Match`). */
export const NOTES_STRINGS = Object.freeze({
  edit: "Edit notes and legal name",
  formTitle: "Edit notes and legal name",
  legalNameLabel: "Legal name",
  legalNameHint: "The legal entity of the OTA, used on invoices. Leave it empty to clear it.",
  legalNameTooLong: "Enter a legal name of at most 200 characters.",
  notesLabel: "Internal notes",
  notesHint: "Only Velexis staff see these notes. Leave the field empty to clear them.",
  notesTooLong: "Enter notes of at most 4,000 characters.",
  save: "Save",
  saving: "Saving…",
  cancel: "Cancel",
  saved: "The notes and the legal name are saved.",
  /** `412 PRECONDITION_FAILED`: the OTA changed since the page was loaded (flows/platform-admin-operations.md, "Stale page"). */
  stale:
    "Someone else changed this OTA since the page was loaded, so your edit was not saved. Reload the page to see the current notes and legal name, then edit them again. Copy your text first if you need it.",
});

/** Assign an office of the pool to an OTA whose Amadeus connection waits for one (`adminAssignAmadeusOffice`). */
export const ASSIGN_OFFICE_STRINGS = Object.freeze({
  title: "Assign an office",
  intro: (environment: string) =>
    `This connection waits for an office: the pool of ${environment} was empty when the OTA was set up. Assign an available office to activate it; the owners get an e-mail.`,
  /** The live connection an owner requested (PAD-014, flows/amadeus-connection.md §C). */
  liveIntro:
    "An owner requested live access. Once Velexis has finished the commercial onboarding (contract and ticketing agreement, recorded in the office's notes), assign an available live office to activate the connection; the owners get an e-mail.",
  officeLabel: "Office",
  officeHint: "An available office of the Velexis Amadeus account of this environment.",
  assign: "Assign office",
  assigning: "Assigning…",
  noneAvailable: "No office of this environment is available.",
  poolLink: "Add offices to the pool",
  unavailable: "The available offices could not be loaded. Reload the page, or open the office pool.",
  poolPage: "Open the office pool",
  assigned: (officeId: string) => `Office ${officeId} is assigned to the OTA.`,
  statusNow: "The connection is now:",
  officeInvalid: "Choose an office of the list.",
  officeUnavailable:
    "This office is no longer available: another OTA got it, or it was retired. Reload the page and choose another one.",
  tenantCredentials:
    "This OTA uses its own Amadeus credentials in this environment, so it needs no office of the pool.",
  officeAlreadyAssigned: "This OTA already has an office of this environment. Reload the page to see it.",
  notFound: "The office or the OTA no longer exists. Reload the page.",
});

// ---- The supply tab of a tenant (PAD-019) -------------------------------------------------------------------------
//
// The words of the supply tab, its dialogs, outcomes and refusals are Proposed (lead), made after the owner's go for
// wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for
// wave 77 ("and then start wave 77"). The block's own words are "Supply", "Rotate id", the unit of the limit (minor
// units of the wallet's currency per UTC day, PBE-082) and what 0 means (the owner's answer to (44a), ADR-0030 item
// 27). The text at the limit field promises nothing on ADR-0030 questions 14 and 15 ((45a), (45b)), which stay open.

/** Whose account a supply source uses (`AdminTenantSupplySource.credentialSource`). */
export const SUPPLY_ACCOUNT_LABELS = Object.freeze({
  velexis: "Velexis's account, which serves every OTA",
  tenant: "The OTA's own account",
});

/** The same, short, in a source's title ("amadeus, Test, Velexis"). */
export const SUPPLY_ACCOUNT_SHORT_LABELS = Object.freeze({
  velexis: "Velexis",
  tenant: "own account",
});

/** Who stopped a source for every OTA (`AdminTenantSupplySource.salesStop`). */
export const SUPPLY_STOP_LABELS = Object.freeze({
  staff: "by staff",
  wallet_watch: "by the wallet watch: the balance fell under the floor",
  balance_refusal: "after the supplier refused a ticket for the balance",
});

/** The supply tab of `/tenants/[tenantId]` (PAD-019 step 2; `adminGetTenant`'s `supplySources`). */
export const SUPPLY_STRINGS = Object.freeze({
  intro:
    "The supply sources this OTA can sell from: each of Velexis's sources and the OTA's own. A source sells for the OTA only while every level allows it: the supplier's switch in the environment, the switch for this OTA, an active connection and no stop on the source. Every change here, and every look-up that finds a source, is in the audit log with your name; the switch and the limit also keep your reason.",
  sourcesTitle: "Supply sources",
  empty: "This OTA has no supply source.",
  /** `adminGetTenant` answered without `supplySources` (an older platform API): nothing to show or change. */
  sourcesUnavailable:
    "The platform API did not answer this OTA's supply sources, so they cannot be shown or changed here, and no supply id can be looked up. Reload the page; if this stays, the platform API is older than this admin.",
  sourceTitle: (supplierId: string, environment: string, account: string) =>
    `${supplierId}, ${environment}, ${account}`,
  supplier: "Supplier",
  environment: "Environment",
  account: "Account",
  supplyId: "Supply id",
  noSupplyId: "None",
  sourceId: "Source id",
  tenantState: "For this OTA",
  on: "On",
  off: "Off",
  connection: "The OTA's connection",
  noConnection: "None",
  supplierState: "Supplier in this environment",
  stop: "Stop for every OTA",
  noStop: "None",
  stoppedBy: (who: string) => `Stopped ${who}`,
  sells: "Sells for this OTA now",
  yes: "Yes",
  no: "No",
  stoppingLevels: "What stops it",
  nothingStops: "Nothing: it sells.",
  levelSupplierOff: "The supplier is switched off in this environment, for every OTA.",
  levelTenantOff: "The source is switched off for this OTA.",
  levelStop: (who: string) => `The source is stopped for every OTA, ${who}.`,
  levelNoConnection: "The OTA has no connection on this source.",
  levelConnection: (status: string) => `The OTA's connection is not active: ${status}.`,
  /** The API says the source does not sell, and none of the levels this page knows stops it. */
  levelOther: "Another level stops it: the platform API says it does not sell.",
  /**
   * `403 FORBIDDEN` with `details.reason` `platform_admin_required` (PBE-091) of the tab's actions: the caller holds the
   * reconciliation role but is no platform admin. The tab's own text (PAD-019's note of 2026-11-30), not the Admins
   * page's.
   */
  platformAdminRequired:
    "Only a platform admin can change an OTA's supply sources or daily limit, give a source a new supply id or look one up.",
});

/** The per-tenant switch of a source (`adminSetSupplySourceState`, **reason**; PAD-019 step 3). */
export const SUPPLY_STATE_STRINGS = Object.freeze({
  switchOff: "Switch off for this OTA",
  switchOn: "Switch on for this OTA",
  /** Read after the button's text, so each button names its source. */
  of: (source: string) => ` (${source})`,
  offTitle: (source: string, tenant: string) => `Switch ${source} off for ${tenant}?`,
  onTitle: (source: string, tenant: string) => `Switch ${source} on for ${tenant}?`,
  /** What off stops, and that existing bookings stay serviced (plan §4.4). */
  offDescription:
    "The source leaves this OTA's new searches, and its offers are refused at pricing and checkout. The OTA's existing bookings on it are still ticketed, polled, synced and serviced. The connection's status does not change: its disable on the Connections tab stays the emergency stop.",
  onDescription:
    "The source can sell for this OTA again once every other level allows it too: the supplier's switch in the environment, an active connection and no stop on the source.",
  offConfirm: "Switch off",
  onConfirm: "Switch on",
  switchedOff: "The source is switched off for this OTA.",
  switchedOn: "The source is switched on for this OTA.",
  sellsNow: "Sells for this OTA now:",
  /** `409 CONFLICT` by its `details.reason`. */
  noConnection:
    "This OTA has no connection on this source yet, and this source's connections come with an office of the pool: when the OTA is set up, when it asks for live access, or when an office is assigned to its waiting connection on the Connections tab.",
  otherSource:
    "This OTA's connection of this supplier and environment is on another source, so this one cannot be switched on. Reload the page to see the sources.",
  sourceGone: "This OTA has no such supply source any more. Reload the page.",
});

/** The largest daily limit (`SupplyDailyLimitAmount.maximum`, the largest integer a JSON number holds exactly). */
export const SUPPLY_DAILY_LIMIT_MAX = 9_007_199_254_740_991;

/** The OTA's daily limit (`adminSetSupplyDailyLimit`, **reason**; PAD-019 step 4, PBE-082). */
export const DAILY_LIMIT_STRINGS = Object.freeze({
  title: "Daily limit",
  current: "Daily limit now",
  /** The current amount and its unit. */
  amount: (amount: string) => `${amount} minor units per UTC day`,
  /** `adminGetTenant` answered without `supplyDailyLimit` (an older platform API). */
  unavailable:
    "The platform API did not answer this OTA's daily limit, so it cannot be shown or changed here. Reload the page.",
  label: "New daily limit",
  /** The text at the field: the unit (PBE-082) and what 0 means (the owner's answer to (44a)), nothing more. */
  hint: "An amount in minor units of the currency of Velexis's PKFare wallet, per UTC calendar day: in a currency with two decimals, 250000 is 2,500.00. With 0, no ticket is paid from Velexis's wallet for this OTA until staff set a limit above 0.",
  invalid: "Enter the limit as a whole number of minor units, with digits only.",
  tooLarge: `Enter a limit of at most ${formatCount(SUPPLY_DAILY_LIMIT_MAX)}.`,
  set: "Set the daily limit",
  setTitle: (tenant: string, amount: string) => `Set the daily limit of ${tenant} to ${amount}?`,
  setDescription: (amount: string) =>
    `The OTA's daily limit becomes ${amount} minor units of the wallet's currency per UTC day.`,
  zeroDescription:
    "With 0, no ticket is paid from Velexis's wallet for this OTA until staff set a limit above 0.",
  setConfirm: "Set the limit",
  saved: (amount: string) => `The daily limit is now ${amount}.`,
});

/** Supply ids (`adminRotateSupplyId`, `adminResolveSupplyId`; PAD-019 step 5, PBE-080). */
export const SUPPLY_ID_STRINGS = Object.freeze({
  rotate: "Rotate id",
  /** Read after the button's text, so each button names its source. */
  of: (source: string) => ` (${source})`,
  rotateTitle: (source: string) => `Give ${source} a new supply id?`,
  rotateDescription: (supplyId: string | null) =>
    supplyId === null
      ? "The source gets a new random supply id at once. Only a platform admin can do this."
      : `The source gets a new random supply id at once. Its current id ${supplyId} is kept with its dates and still finds this source. Only a platform admin can do this.`,
  /** A Velexis source serves every OTA it supplies, so the new id is not this OTA's alone. */
  rotateShared: "This is one of Velexis's sources: every OTA it supplies sees the new id.",
  rotateConfirm: "Rotate id",
  rotated: (supplyId: string) => `The source's new supply id is ${supplyId}.`,
  oldStillResolves: (supplyId: string) => `The old id ${supplyId} still finds this source.`,
  sourceGone: "This supply source no longer exists. Reload the page.",
  // The look-up
  lookupTitle: "Find a supply id",
  lookupIntro:
    "Shows the source of any supply id, current or old, whichever OTA it belongs to. Each look-up that finds a source is in the audit log.",
  lookupLabel: "Supply id",
  lookupHint: "For example sup_7K2M9Q4W8X3T6P1N: sup_ and 16 capital letters or digits.",
  lookup: "Look up",
  lookingUp: "Looking up…",
  idInvalid: "Enter a supply id such as sup_7K2M9Q4W8X3T6P1N.",
  unknownId: "No supply source ever had this supply id.",
  currentId: (supplyId: string) => `${supplyId} is the current id of its source.`,
  oldId: (supplyId: string) => `${supplyId} is an old id of its source.`,
  issued: "Current from",
  retired: "Replaced",
  source: "Source",
  account: "Account",
  ownedBy: "The OTA's own account:",
  sourceId: "Source id",
  sourceSupplyId: "Its current supply id",
});

// ---- The staff settings of a Velexis connection on the supply tab (PAD-025) ---------------------------------------
//
// The ticketing defaults and the monitored queues of an OTA's Velexis Amadeus connection, which staff set
// (`adminUpdateAmadeusConnection`, PBE-105; plan A25, the lead's ruling S10). The fields, their rules and most words
// are those of the portal's settings form (`AMADEUS_SETTINGS_STRINGS` of platform/frontend, PFE-018), without the office
// defaults. The panel's title and intro, the notes without an office and while the OTA is not active, the outcome and
// the refusals are Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the
// owner may change it. 2026-12-02: accepted with the owner's go for wave 80.

/** The settings form of one Velexis Amadeus connection on `/tenants/[tenantId]` (README §2; PAD-025). */
export const CONNECTION_SETTINGS_STRINGS = Object.freeze({
  /** The panel's title: "Ticketing defaults and monitored queues, Test". */
  title: (environment: string) => `Ticketing defaults and monitored queues, ${environment}`,
  intro:
    "Staff settings of the OTA's connection on Velexis's Amadeus account in this environment: what Amadeus does with the OTA's new flight orders, and which of its queues the OTA backend reads. The office defaults stay those of the office assignment. Every change is in the audit log with your name.",
  /** A connection that waits for an office: no office for a queue or a process yet. */
  noOffices:
    "This connection has no office yet, so its settings cannot be changed. Assign it an office on the Connections tab first.",
  readOnlyTitle: "The settings cannot be changed right now",
  /** Why the settings are read-only, for each OTA status but `active` (PADR-0014 item 5). */
  readOnly: Object.freeze({
    provisioning: "The OTA is still being set up, so its connections cannot be changed yet.",
    suspended: "The OTA is suspended, so its connections are read-only until it is resumed.",
    failed: "The set-up of this OTA failed, so its connections cannot be changed.",
  }),
  // Ticketing defaults.
  ticketingLegend: "Ticketing defaults of new flight orders",
  ticketingIntro:
    "What Amadeus does with a new flight order of this OTA that is not issued at once. Orders made before a change keep their own settings.",
  agreementLabel: "Ticketing agreement",
  /** The ticketing agreement options, and "Not set" for none. */
  agreementOptions: Object.freeze({
    "": "Not set",
    CONFIRM: "Confirm the order",
    DELAY_TO_QUEUE: "Place the order on a queue after a delay",
    DELAY_TO_CANCEL: "Cancel the order after a delay",
  }) as Readonly<Record<string, string>>,
  delayLabel: "Days before the automatic step",
  delayHint: "0 to 999. Only the delayed agreements use it.",
  issueLabel: "Issue tickets when the order is created",
  /** The `issue` options, and "Not set" for none. */
  issueOptions: Object.freeze({ "": "Not set", true: "Yes", false: "No" }) as Readonly<
    Record<string, string>
  >,
  automatedTitle: "Automated processes",
  automatedIntro:
    "The automatic steps Amadeus applies to new orders, each with the queue and office it uses, at most 31.",
  automatedNone: "No automated process is set.",
  /** The legend of one automated process row: "Automated process 1". */
  automatedRow: (position: number) => `Automated process ${position}`,
  automatedCodeLabel: "When",
  /** The `automatedProcess` codes. */
  automatedCodes: Object.freeze({
    IMMEDIATE: "At once",
    DELAYED: "After a delay",
    ERROR: "On an error",
  }) as Readonly<Record<string, string>>,
  queueNumberLabel: "Queue number",
  queueCategoryLabel: "Queue category",
  officeLabel: "Office",
  /** The first option of an automated process's office select: the process names no office. */
  officeNone: "No office",
  /** The first option of a queue's office select while none of the connection's offices is chosen. */
  officePlaceholder: "Choose an office",
  automatedDelayLabel: "Delay in days",
  textLabel: "Remark",
  addAutomated: "Add an automated process",
  /** The visible text of a row's remove button; its name for screen readers names the row. */
  remove: "Remove",
  /** The name of a row's remove button: "Remove automated process 2". */
  removeAutomated: (position: number) => `Remove automated process ${position}`,
  automatedFull: "An order takes at most 31 automated processes. Remove one to add another.",
  // Monitored queues.
  queuesTitle: "Monitored queues",
  queuesIntro:
    "The Amadeus queues the OTA backend reads for this OTA and keeps as queue snapshots, at most 20. Each queue is listed once.",
  queuesNone: "No queue is monitored.",
  /** The legend of one monitored queue row: "Queue 1". */
  queueRow: (position: number) => `Queue ${position}`,
  queueIdLabel: "Queue number",
  queueIdHint: "0 to 99",
  categoryLabel: "Category",
  categoryHint: "0 to 254",
  addQueue: "Add a queue",
  /** The name of a row's remove button: "Remove queue 2". */
  removeQueue: (position: number) => `Remove queue ${position}`,
  queuesFull: "A connection monitors at most 20 queues. Remove one to add another.",
  /** One message per rule a value breaks (the server action's checks and the API's field errors). */
  problems: Object.freeze({
    office: "Choose one of this connection's offices.",
    agreementOption: "Choose a ticketing agreement from the list.",
    delay: "Enter a number of days from 0 to 999.",
    issue: "Choose yes, no or not set.",
    automatedCode: "Choose when the process runs.",
    queueNumber: "Enter a queue number from 0 to 999, or leave it empty.",
    queueCategory: "Enter a queue category from 0 to 999, or leave it empty.",
    text: "Use at most 200 characters.",
    monitoredQueueId: "Enter a queue number from 0 to 99.",
    monitoredCategory: "Enter a category from 0 to 254.",
    duplicate: "This queue is already in the list. Remove one of them.",
    tooManyQueues: "Monitor at most 20 queues.",
    /** Amadeus's own limit of `automatedProcess` (31), the platform document's `maxItems`. */
    tooManyAutomated: "Set at most 31 automated processes.",
    /** The API refused a value by a rule the admin has no own words for. */
    rules: "Check this value: it does not follow the rules of the setting.",
  }),
  save: "Save the settings",
  saving: "Saving…",
  saved:
    "The settings are saved. The OTA backend uses them within a minute, for new flight orders and the next queue reads.",
  /** `412 PRECONDITION_FAILED`: the connection changed since the page was loaded. */
  stale:
    "Someone else changed this connection since the page was loaded, so your change was not saved. Reload the page to see the current settings, then make your change again.",
  /** `409 CONFLICT` with `details.reason` `own_connection`: the connection uses the OTA's own credentials now. */
  ownConnection:
    "This connection uses the OTA's own Amadeus credentials now, so its settings are the OTA's. Reload the page.",
  /** `409 TENANT_NOT_ACTIVE`. */
  notActive: "This OTA is not active any more, so its connections are read-only. Reload the page to see why.",
  connectionGone: "This OTA has no Amadeus connection in this environment any more. Reload the page.",
  /** `403 FORBIDDEN` with `details.reason` `platform_admin_required` (PBE-091). */
  platformAdminRequired:
    "Only a platform admin can change a connection's ticketing defaults and monitored queues.",
});

// ---- Amadeus accounts and office pool (PAD-007) -------------------------------------------------------------------

/** `/amadeus/accounts`: the Velexis Amadeus account of each environment (`adminListAmadeusAccounts`, PF-90). */
export const AMADEUS_ACCOUNT_STRINGS = Object.freeze({
  title: "Amadeus accounts",
  intro:
    "The Velexis Amadeus account of each environment. OTAs without their own Amadeus credentials search, book and ticket through it, each with an office of the pool. Entering or rotating credentials asks for a code from your authenticator app.",
  unavailableTitle: "The Amadeus accounts could not be loaded",
  environmentTitle: (environment: string) => `${environment} environment`,
  noAccount: (environment: string) => `There is no Velexis Amadeus account for ${environment} yet.`,
  noAccountTest: "New OTAs get a test office of its pool when they are set up.",
  noAccountLive: "It is needed before the first OTA goes live.",
  name: "Name",
  status: "Verification",
  baseUrl: "Amadeus host",
  clientId: "Client id",
  clientSecret: "Client secret",
  /** The secret is never answered by the API, so the page only says that one is stored. */
  secretStored: "Stored encrypted, never shown",
  lastVerified: "Last verified",
  lastError: "Last error",
  never: "Never",
  none: "None",
  offices: "Offices of the pool",
  officesCaption: (environment: string) => `Offices of the ${environment} pool by status`,
  created: "Created",
  accountId: "Account id",
  /** The account is waiting for the verification job: the page asks the API again on its own. */
  verifying:
    "The credentials are being verified with an Amadeus token request. This page updates on its own when the result is in.",
});

/** The forms of `/amadeus/accounts`: create, edit, rotate the secret, verify, disable (README §2; PADR-0006 item 4). */
export const AMADEUS_ACCOUNT_FORM_STRINGS = Object.freeze({
  working: "Working…",
  cancel: "Cancel",
  // Create
  create: (environment: string) => `Set up the ${environment} account`,
  createTitle: (environment: string) => `New ${environment} account`,
  createIntro:
    "Enter the credentials Amadeus issued to Velexis for this environment. Saving asks for a code from your authenticator app; the credentials are then verified with an Amadeus token request.",
  nameLabel: "Name",
  nameHint: "The label of the account in this console, for example “Velexis test”.",
  baseUrlLabel: "Amadeus host",
  baseUrlHint:
    "The official Amadeus host of this environment: https://test.travel.api.amadeus.com for test, https://travel.api.amadeus.com for live; production takes no other, development another https address too. The local Amadeus stub (http://127.0.0.1:4900) works in development only.",
  clientIdLabel: "Client id",
  clientIdHint: "The API key of the Velexis application in Amadeus.",
  clientSecretLabel: "Client secret",
  clientSecretHint:
    "The API secret of the Velexis application. It is stored encrypted and never shown again, not even here.",
  save: "Save and verify",
  saving: "Saving…",
  created: (environment: string) =>
    `The ${environment} account is saved. Its credentials are being verified with an Amadeus token request.`,
  // Field problems
  nameRequired: "Enter a name.",
  nameTooLong: "Enter a name of at most 100 characters.",
  baseUrlInvalid:
    "Enter an https address of at most 300 characters, such as https://test.travel.api.amadeus.com.",
  /**
   * `VALIDATION_FAILED` at `/baseUrl` with the code `official_host` (PBE-074): with APP_ENV=production the API takes the
   * official Amadeus host of the account's environment only.
   */
  baseUrlNotOfficial:
    "In production, enter the official Amadeus host of this environment: https://test.travel.api.amadeus.com for test, https://travel.api.amadeus.com for live.",
  clientIdRequired: "Enter the client id.",
  clientIdInvalid: "Enter a client id of at most 200 characters, without spaces.",
  clientSecretRequired: "Enter the client secret.",
  clientSecretTooLong: "Enter a client secret of at most 512 characters.",
  /** `CONFLICT` (`environment_exists`) of a create. */
  environmentExists:
    "This environment already has a Velexis Amadeus account. Reload the page to see it, and rotate its secret there instead.",
  // Edit details
  edit: "Edit details",
  editTitle: "Edit the account details",
  editIntro:
    "A new host or client id asks for a code from your authenticator app, and the account is verified again with it. A new name changes nothing else.",
  clientIdKeepHint: (last4: string) =>
    `Leave it empty to keep the current client id (ending in ${last4}). A new one is verified before the account is used again.`,
  clientIdKeepHintUnknown: "Leave it empty to keep the current client id.",
  saveDetails: "Save details",
  edited: "The account details are saved.",
  // Rotate the secret
  rotate: "Rotate secret",
  rotateTitle: "Rotate the client secret",
  rotateIntro:
    "Enter the new secret Amadeus issued. Saving asks for a code from your authenticator app; the account is then verified again with it. OTAs keep their offices.",
  newSecretLabel: "New client secret",
  newSecretHint: "It is stored encrypted and never shown again, not even here.",
  saveSecret: "Save the new secret",
  rotated: "The new secret is stored. The account is being verified with it.",
  // Verify
  verify: "Verify now",
  verifyAndEnable: "Verify and enable",
  verifyHint:
    "Requests an Amadeus token with the stored credentials. A disabled account becomes active again when Amadeus accepts them.",
  verifyQueued: "The verification is queued. This page updates when it has run.",
  /** `SERVICE_UNAVAILABLE` of a verification: the job is its whole effect, and Redis did not take it. */
  verifyUnavailable:
    "The verification could not be queued: the platform API or its Redis does not answer. Try again in a few minutes.",
  // Disable
  disable: "Disable account",
  disableTitle: (environment: string) => `Disable the ${environment} account?`,
  disableDescription:
    "Every OTA that uses the shared Velexis account in this environment loses Amadeus access until the account is verified again: searches, bookings and the ticketing of paid bookings stop. Office assignments stay as they are.",
  disableConfirm: "Disable account",
  disabled:
    "The account is disabled. “Verify and enable” makes it active again once Amadeus accepts its credentials.",
  // Failures
  stale:
    "Someone else changed this account since the page was loaded, so nothing was saved. Reload the page and try again.",
  reload: "Reload the page",
  accountGone: "This account no longer exists. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** `/amadeus/offices`: the office pool of `adminListAmadeusOffices` (PF-90). */
export const AMADEUS_OFFICE_STRINGS = Object.freeze({
  title: "Office pool",
  intro:
    "The Amadeus offices of the Velexis accounts, oldest first. A new OTA gets an available test office when it is set up; an OTA whose set-up found the pool empty gets one here, or on its page, and so does an OTA whose live request waits for a live office. An office an OTA no longer uses (releasing) goes back to the pool with “Release” once the OTA confirmed that no booking with future travel remains on it. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Office filters",
  environmentLabel: "Environment",
  statusLabel: "Status",
  listTitle: "Offices",
  caption: "Offices of the pool, oldest first",
  empty: "No office matches these filters.",
  columnOffice: "Office",
  columnEnvironment: "Environment",
  columnStatus: "Status",
  columnOta: "OTA",
  columnAssigned: "Assigned",
  columnNotes: "Notes",
  columnAdded: "Added",
  columnActions: "Actions",
  noOta: "None",
  noNotes: "No notes",
  releasingSince: "Releasing since",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every office",
  unavailableTitle: "The office pool could not be loaded",
});

/** Add offices to the pool in bulk (`adminAddAmadeusOffices`). */
export const ADD_OFFICES_STRINGS = Object.freeze({
  title: "Add offices",
  intro:
    "Paste the office ids Amadeus issued, one per line. They are available at once. Ids the pool already holds, and ids repeated in the list, are skipped.",
  accountLabel: "Account",
  accountHint: "The Velexis Amadeus account whose pool gets the offices.",
  accountOption: (name: string, environment: string) => `${name} (${environment})`,
  officeIdsLabel: "Office ids",
  officeIdsHint:
    "One per line, 9 letters or digits each, such as NCE1A0955; up to 500 at a time. Lower case is upper-cased.",
  notesLabel: "Notes (optional)",
  notesHint: "Saved on every new office, for example the order reference.",
  add: "Add offices",
  adding: "Adding…",
  noAccount: "There is no Velexis Amadeus account yet, so there is no pool to add offices to.",
  accountsLink: "Set up the Amadeus accounts",
  accountsUnavailable: "The Amadeus accounts could not be loaded, so offices cannot be added right now.",
  officeIdsRequired: "Enter at least one office id.",
  /** The line numbers (never the text) of the lines that are no office id. */
  officeIdsInvalid: (lines: readonly number[]) =>
    `${lines.length === 1 ? "Line" : "Lines"} ${lines.map((line) => COUNT_FORMAT.format(line)).join(", ")} ${lines.length === 1 ? "is" : "are"} not an office id of 9 letters or digits.`,
  tooMany: "Enter at most 500 office ids at a time.",
  notesTooLong: "Enter notes of at most 2,000 characters.",
  accountInvalid: "Choose an account of the list.",
  accountGone: "This account no longer exists. Reload the page.",
  createdTitle: (count: number) =>
    count === 0 ? "No office was added." : `${counted(count, "office was", "offices were")} added:`,
  skippedTitle: (count: number) =>
    `${counted(count, "id was", "ids were")} skipped (already in the pool, or repeated in the list):`,
  createdCaption: "Added offices",
  skippedCaption: "Skipped ids",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** The actions on one office of the pool: assign to an OTA, retire (**reason**), notes (`If-Match`). */
export const OFFICE_ACTION_STRINGS = Object.freeze({
  working: "Working…",
  cancel: "Cancel",
  /** The rest of a row button's accessible name, after its text, so each button names its office. */
  officeSuffix: (officeId: string) => ` office ${officeId}`,
  /** The same for "Edit notes": "Edit notes of office NCE1A0955". */
  notesSuffix: (officeId: string) => ` of office ${officeId}`,
  // Assign
  assign: "Assign",
  assignTitle: (officeId: string) => `Assign office ${officeId}`,
  assignIntro:
    "The OTA's Velexis Amadeus connection of this environment gets this office as its only office and becomes active; its owners get an e-mail.",
  tenantLabel: "OTA",
  tenantHint: "The OTA's key, such as acme, or its tenant id (ten_…).",
  tenantRequired: "Enter the key or the tenant id of an OTA.",
  tenantInvalid: "Enter an OTA key (lower-case letters and digits) or a tenant id (ten_ and 26 characters).",
  tenantUnknown: "No OTA has this key. Check it on the tenant list.",
  /** More than 1,000 OTAs contain the key in their key, name or owner's e-mail address (five lookup pages). */
  tenantTooManyMatches:
    "Too many OTAs contain this key to look it up here. Enter the OTA's tenant id (ten_…) from its page instead.",
  assignConfirm: "Assign office",
  assigning: "Assigning…",
  assigned: (officeId: string, tenantKey: string) => `Office ${officeId} is assigned to ${tenantKey}.`,
  connectionNow: "Its Amadeus connection is now:",
  openTenant: "Open the OTA",
  // Retire
  retire: "Retire",
  retireTitle: (officeId: string) => `Retire office ${officeId}?`,
  retireDescription:
    "The office leaves the pool for good and is never assigned again. Only an available office can be retired.",
  retireConfirm: "Retire office",
  retired: (officeId: string) => `Office ${officeId} is retired.`,
  /** `CONFLICT` (`not_available`) of a retirement. */
  notAvailable:
    "Only an available office can be retired. This one was assigned or retired in the meantime: reload the page.",
  // Release (PAD-014, PADR-0012 item 5)
  release: "Release",
  releaseTitle: (officeId: string) => `Release office ${officeId}?`,
  /** A `releasing` office: the OTA moved to its own Amadeus credentials. */
  releaseDescriptionReleasing: (tenantKey: string) =>
    `${tenantKey} now uses its own Amadeus credentials and keeps this office only for the orders created through it. Released, the office is available again and can go to another OTA. Release it only once ${tenantKey} confirmed, from its bookings console filtered by this office, that no booking with future travel remains on it.`,
  /** An `assigned` office: released only when the OTA's connection that holds it is not active (PADR-0012 item 8). */
  releaseDescriptionAssigned: (tenantKey: string) =>
    `This office is still assigned to ${tenantKey}. It is released only when the Velexis connection of ${tenantKey} that holds it is not active (for example disabled for abuse), and it then leaves that connection. Release it only once ${tenantKey} confirmed that no booking with future travel remains on it.`,
  confirmLabel: (tenantKey: string, officeId: string) =>
    `${tenantKey} confirmed that no booking with future travel remains on office ${officeId}.`,
  confirmRequired: "Confirm that no booking with future travel remains on the office.",
  releaseConfirm: "Release office",
  released: (officeId: string) => `Office ${officeId} is released and available again.`,
  /** `CONFLICT` (`connection_active`) of a release. */
  connectionActive:
    "This office backs the active Velexis connection of its OTA, so it was not released. Disable that connection on the OTA's page first, or wait until the OTA moves to its own credentials.",
  /** `CONFLICT` (`not_assigned`) of a release. */
  notAssigned:
    "This office is not assigned to an OTA any more (another admin released or retired it). Reload the page.",
  // Notes
  editNotes: "Edit notes",
  notesTitle: (officeId: string) => `Notes of office ${officeId}`,
  notesLabel: "Notes",
  notesHint:
    "Only Velexis staff see these notes, for example the commercial onboarding or the ticketing agreement. Leave the field empty to clear them.",
  notesTooLong: "Enter notes of at most 2,000 characters.",
  saveNotes: "Save notes",
  saving: "Saving…",
  notesSaved: (officeId: string) => `The notes of office ${officeId} are saved.`,
  /** `412 PRECONDITION_FAILED`: the office changed since the page was loaded. */
  stale:
    "Someone else changed this office since the page was loaded, so your notes were not saved. Reload the page to see the current notes, then edit them again. Copy your text first if you need it.",
  reload: "Reload the page",
  officeGone: "This office no longer exists. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

// ---- Settlements and payout accounts (PAD-013) ------------------------------------------------------------------

/** The month a statement covers, from its `periodStart` (the first instant of the month, UTC): "February 2027". */
export function formatMonth(periodStart: string): string {
  const instant = Date.parse(periodStart);
  if (!Number.isFinite(instant)) {
    return periodStart;
  }
  return new Intl.DateTimeFormat("en", { year: "numeric", month: "long", timeZone: "UTC" }).format(instant);
}

/** The kinds of a statement line (`SettlementLineType`). */
export const SETTLEMENT_LINE_TYPE_LABELS = Object.freeze({
  charge: "Payment",
  refund: "Refund",
  dispute: "Dispute",
  dispute_reversal: "Dispute won",
  adjustment: "Adjustment",
  carry_forward: "Carried balance",
});

/** The kinds of a payout account (`PayoutScheme`). */
export const PAYOUT_SCHEME_LABELS = Object.freeze({ iban: "IBAN", local: "Local account" });

/** `/settlements`: every statement, its filters and the drafts' generation (PF-91). */
export const SETTLEMENT_LIST_STRINGS = Object.freeze({
  title: "Settlements",
  intro:
    "The monthly statements of the payments Velexis collected for each OTA, newest month first. Review the drafts, approve them, pay the approved ones by bank transfer and mark them paid.",
  filtersLabel: "Filter the statements",
  statusLabel: "Status",
  periodLabel: "Month",
  caption: "Statements",
  columnStatement: "Statement",
  columnOta: "OTA",
  columnMonth: "Month",
  columnCurrency: "Currency",
  columnStatus: "Status",
  columnNet: "Net amount",
  columnLines: "Lines",
  columnGenerated: "Generated",
  columnApproved: "Approved",
  columnPaid: "Paid",
  /** The environment of a test statement (development only), next to its currency. */
  testEnvironment: "Test",
  none: "Not yet",
  empty: "No statement matches these filters.",
  invalidFilters:
    "These filters cannot be used: a status, a month or an OTA is not valid, or the page of the list is out of date.",
  showAll: "Show every statement",
  unavailableTitle: "The statements could not be loaded",
  /** The list is limited to one OTA (`tenantId`, as the payout account of a tenant links it). */
  oneTenant: "Showing the statements of one OTA.",
  openTenant: "Open the OTA",
  everyTenant: "Show every OTA",
});

/** The "Generate drafts" form of `/settlements` (`adminGenerateSettlements`). */
export const GENERATE_SETTLEMENTS_STRINGS = Object.freeze({
  title: "Generate drafts",
  intro:
    "Builds the drafts of a month that has ended from the Stripe balance transactions of the Velexis account, as the monthly run does on day 3. Existing drafts of the month are rebuilt from scratch and lose their adjustments; approved, paid and carried-forward statements are never touched.",
  monthLabel: "Month",
  monthHint: "A calendar month (UTC) that has ended.",
  onlyTenantLabel: "Only the OTA of this list",
  onlyTenantHint: (tenantId: string) => `Rebuild the drafts of ${tenantId} only, not those of every OTA.`,
  submit: "Generate drafts",
  confirmTitle: (month: string) => `Generate the drafts of ${month}?`,
  confirmEveryTenant: (month: string) =>
    `The drafts of every OTA for ${month} are rebuilt from scratch: adjustments added to them are dropped. Approved, paid and carried-forward statements stay as they are.`,
  confirmOneTenant: (month: string) =>
    `The drafts of this OTA for ${month} are rebuilt from scratch: adjustments added to them are dropped. Approved, paid and carried-forward statements stay as they are.`,
  confirm: "Generate drafts",
  working: "Queuing the generation…",
  queued: (month: string) =>
    `The drafts of ${month} are being generated. They show in the list once the job has run: reload it in a moment.`,
  showDrafts: "Show the drafts of this month",
  monthInvalid: "Choose a month from the list.",
  /** `400 VALIDATION_FAILED`, `period_not_closed` on `/periodStart`. */
  periodNotClosed: "Choose a month that has ended.",
  tenantGone: "This OTA no longer exists. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** `/settlements/[settlementId]`: one statement, its totals, lines and payout account status. */
export const SETTLEMENT_DETAIL_STRINGS = Object.freeze({
  title: "Statement",
  heading: (tenantName: string, month: string) => `${tenantName}, ${month}`,
  backToList: "All statements",
  unavailableTitle: "The statement could not be loaded",
  // Totals
  totalsTitle: "Totals",
  totalsIntro: "Net amount = payments − refunds − disputes − Stripe fees − Velexis fee + adjustments.",
  gross: "Payments",
  refunds: "Refunds",
  disputes: "Disputes",
  stripeFees: "Stripe fees",
  velexisFees: (rate: string) => `Velexis fee (${rate})`,
  adjustments: "Adjustments and carried balances",
  net: "Net amount",
  netPositive: "Owed to the OTA, to be paid by bank transfer.",
  netNotPositive: "Zero or less: approving carries it forward to the next month's draft.",
  // The statement
  detailsTitle: "Statement",
  status: "Status",
  ota: "OTA",
  environment: "Environment",
  currency: "Currency",
  month: "Month",
  lines: "Lines",
  generated: "Generated",
  approved: "Approved",
  approvedBy: "Approved by",
  paid: "Transfer date",
  paidBy: "Marked paid by",
  payoutReference: "Bank reference",
  carriedTo: "Carried to",
  voided: "Voided",
  voidReason: "Reason for voiding",
  notes: "Notes",
  version: "Version",
  id: "Statement id",
  notYet: "Not yet",
  none: "None",
  // Payout account
  payoutTitle: "Payout account",
  payoutStatus: "Review",
  noPayoutAccount: "This OTA has not entered a payout account yet.",
  payoutNeeded: "Approving a positive net amount, and marking it paid, needs a verified payout account.",
  openPayout: (tenantName: string) => `Open the payout account of ${tenantName}`,
  // Lines
  linesTitle: "Lines",
  linesIntro: (currency: string) =>
    `One line per Stripe balance transaction, the balances carried from earlier statements and the manual adjustments, in date order. Amounts are in ${currency}; refunds and disputes are negative.`,
  linesCaption: "Lines of the statement",
  columnDate: "Date",
  columnType: "Kind",
  columnDescription: "Description",
  columnAmount: "Amount",
  columnStripeFee: "Stripe fee",
  columnOriginal: "Original amount",
  columnReferences: "References",
  columnAddedBy: "Added by",
  linesEmpty: "This statement has no lines.",
  voidLines: "A voided draft keeps no lines.",
  linesInvalid: "This page of lines is no longer available.",
  linesUnavailable: "The lines could not be loaded.",
  firstLines: "Show the first lines",
  downloadCsv: "Download the lines as CSV",
  downloadHint: "Every line as a spreadsheet file; it holds the OTA's payment records.",
});

/** The review actions of a statement (`settlement-actions.tsx`, `[settlementId]/actions.ts`). */
export const SETTLEMENT_ACTION_STRINGS = Object.freeze({
  sectionTitle: "Review",
  intro: {
    draft: "Check the totals and the lines, add adjustments where needed, then approve the draft or void it.",
    approved:
      "Pay the net amount by bank transfer to the OTA's verified payout account, then record the transfer here.",
    paid: "This statement is paid. It can no longer change.",
    carried_forward:
      "This statement is carried forward: the next month's draft takes its balance. It can no longer change.",
    void: "This draft is voided. Generate the month again to build a new draft.",
  },
  working: "Working…",
  statusNow: "Status now:",
  // Adjustment
  adjustmentTitle: "Add an adjustment",
  amountLabel: (currency: string) => `Amount (${currency})`,
  amountHint: (currency: string, decimals: number) =>
    decimals === 0
      ? `A whole amount in ${currency}, without decimals. Positive is owed to the OTA; negative, with a minus sign, is owed to Velexis.`
      : `An amount in ${currency} with at most ${decimals === 1 ? "1 decimal" : `${decimals} decimals`}, such as 100.00 or -25.50. Positive is owed to the OTA; negative is owed to Velexis.`,
  amountRequired: "Enter the amount.",
  amountFormat:
    "Enter an amount with digits and a point, such as 100.00 or -25.50, with at most 10 digits before the point.",
  amountZero: "Enter an amount other than zero.",
  amountDecimals: (currency: string, decimals: number) =>
    decimals === 0
      ? `An amount in ${currency} has no decimals.`
      : `An amount in ${currency} has at most ${decimals === 1 ? "1 decimal" : `${decimals} decimals`}.`,
  descriptionLabel: "Description",
  descriptionHint: "The text of the line, which the OTA sees on its statement. At most 500 characters.",
  descriptionRequired: "Enter the text of the line.",
  descriptionTooLong: "Enter a description of at most 500 characters.",
  addAdjustment: "Add adjustment",
  adding: "Adding…",
  added: "The adjustment is added. The totals and the lines show it.",
  // Approve
  approve: "Approve",
  approveTitle: (tenantName: string, month: string) => `Approve the statement of ${tenantName} for ${month}?`,
  approvePositive: (net: string) =>
    `The net amount of ${net} becomes approved, to be paid by bank transfer, and the statement can no longer change. You confirm with a code from your authenticator app.`,
  approveNotPositive:
    "The net amount is zero or less, so the statement is carried forward: next month's draft takes its balance, and the statement can no longer change. You confirm with a code from your authenticator app.",
  approveConfirm: "Approve statement",
  payoutWarning:
    "The net amount is positive and the OTA's payout account is not verified: the approval is refused until it is.",
  approved: "The statement is approved, to be paid by bank transfer.",
  carriedForward: "The statement is carried forward to the next month's draft.",
  // Mark paid
  markPaidTitle: "Record the bank transfer",
  paidOnLabel: "Date of the transfer",
  paidOnHint: "The day the bank transfer was made, in UTC; not in the future.",
  paidOnRequired: "Enter the date of the transfer.",
  paidOnInvalid: "Enter the date of the transfer as a calendar date.",
  paidOnFuture: "The date of the transfer cannot be in the future.",
  referenceLabel: "Bank reference",
  referenceHint: "The reference as the bank statement shows it. At most 200 characters.",
  referenceRequired: "Enter the bank reference.",
  referenceTooLong: "Enter a reference of at most 200 characters.",
  markPaid: "Mark paid",
  marking: "Saving…",
  paid: "The statement is marked paid. The OTA's owners and finance members get an e-mail.",
  revealToPay: "The bank details are on the OTA's page:",
  // Void
  void: "Void draft",
  voidTitle: (tenantName: string, month: string) => `Void the draft of ${tenantName} for ${month}?`,
  voidDescription:
    "The draft becomes void and loses its lines, so a new draft can settle them again: generate the month again afterwards. The reason is kept on the statement.",
  voidConfirm: "Void draft",
  voided: "The draft is voided.",
  // Refusals
  stale:
    "Someone else changed this statement since the page was loaded, so nothing was saved. Reload the page to see it as it is now, then try again.",
  reload: "Reload the page",
  notDraft: "This statement is no longer a draft. Reload the page to see its status.",
  notApproved: "Only an approved statement can be marked paid. Reload the page to see its status.",
  carryForwardChanged:
    "The balance carried from earlier statements changed since this draft was generated. Generate the month again, then approve the new draft.",
  payoutRequired: "The OTA has no verified payout account. Verify it on the OTA's page first.",
  statementGone: "This statement no longer exists. Go back to the list.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** The payout account of an OTA on its page (`payout-account.tsx`, `payout-actions.ts`; PF-64 AC2). */
export const PAYOUT_ACCOUNT_STRINGS = Object.freeze({
  title: "Payout account",
  intro:
    "The bank account where Velexis pays this OTA's settlements, shown masked. Revealing the full details needs a reason and a code from your authenticator app, and is in the audit log.",
  loading: "Loading the payout account…",
  none: "This OTA has not entered a payout account yet. Its owner enters it in the portal.",
  unavailable: "The payout account could not be loaded.",
  tryAgain: "Try again",
  holder: "Account holder",
  country: "Bank country",
  currency: "Currency",
  scheme: "Kind",
  account: "Account",
  status: "Review",
  reviewNote: "Review note",
  updated: "Last changed",
  /** The masked number, read by a screen reader as "IBAN ending in 7947". */
  maskedLabel: { iban: "IBAN", local: "Account number" },
  pendingNote: "Check the account against the OTA's legal name, then verify it before the first payout.",
  statements: "Statements of this OTA",
  // Reveal
  reveal: "Reveal bank details",
  revealTitle: (tenantName: string) => `Reveal the bank details of ${tenantName}?`,
  revealDescription:
    "The full bank details show on this page for 60 seconds. You confirm with a code from your authenticator app.",
  revealConfirm: "Reveal",
  revealedTitle: (tenantName: string) => `Bank details of ${tenantName}`,
  iban: "IBAN",
  bic: "BIC",
  accountNumber: "Account number",
  routingNumber: "Routing number",
  // Verify
  verify: "Verify",
  verifyTitle: (tenantName: string) => `Verify the payout account of ${tenantName}?`,
  verifyDescription:
    "Statements with a positive net amount can then be approved and paid to this account. The owners get an e-mail.",
  verifyConfirm: "Verify account",
  verified: "The payout account is verified.",
  // Reject
  reject: "Reject",
  rejectTitle: (tenantName: string) => `Reject the payout account of ${tenantName}`,
  rejectDescription:
    "Nothing is paid to a rejected account. The owners get an e-mail with your note and can enter the account again.",
  noteLabel: "Note for the owner",
  noteHint:
    "Why the account is rejected, as the owner sees it in the portal. Never write a bank number here. At most 1,000 characters.",
  noteRequired: "Write why the account is rejected.",
  noteTooLong: "Enter a note of at most 1,000 characters.",
  rejectConfirm: "Reject account",
  rejected: "The payout account is rejected. The owners get an e-mail with your note.",
  cancel: "Cancel",
  statusNow: "Review now:",
  working: "Working…",
  // Refusals
  stale:
    "The owner or another admin changed this payout account since it was loaded, so nothing was saved. Reload the page to see it as it is now.",
  reload: "Reload the page",
  gone: "This OTA has no payout account any more. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

// ---- Domains (PAD-014) ----------------------------------------------------------------------------------------------

/**
 * What the last DNS check of a host found missing (`lastCheckError` of `AdminDomain`, PADR-0004 item 2; note of
 * 2026-11-02), in words: the API answers a code, never a sentence.
 */
export const DOMAIN_CHECK_ERRORS = Object.freeze({
  txt_missing: "No TXT record at _velexis.<host>",
  txt_mismatch: "TXT records found, none with the verification token",
  cname_missing: "No CNAME and no address record at the host",
  cname_wrong_target: "The CNAME does not point to the OTA's sub-domain",
  a_wrong_address: "An A or AAAA record points outside the storefront addresses",
  dns_timeout: "A DNS lookup did not complete; the next check asks again",
});

/** `/domains`: the storefront hosts of every OTA (`adminListDomains`, PF-92). */
export const DOMAIN_LIST_STRINGS = Object.freeze({
  title: "Domains",
  intro:
    "The storefront hosts of every OTA, newest first: the custom domains with their DNS verification and their certificate, and the Velexis sub-domains. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Domain filters",
  kindLabel: "Kind",
  verificationLabel: "DNS verification",
  tlsLabel: "TLS",
  caption: "Storefront hosts, newest first",
  empty: "No host matches these filters.",
  columnHost: "Host",
  columnOta: "OTA",
  columnKind: "Kind",
  columnVerification: "DNS verification",
  columnLastCheck: "Last DNS check",
  columnTls: "TLS",
  columnAdded: "Added",
  columnActions: "Actions",
  primary: "Primary",
  verifiedOn: "Verified",
  deadline: "Window ends",
  neverChecked: "Not checked yet",
  checkPassed: "Passed",
  /** A code the admin's list does not know yet; it is shown as the API answers it. */
  otherCheckError: "Another problem:",
  /** Consecutive failed daily re-checks of a verified domain; the third fails it. */
  checkFailures: (count: number) => `${COUNT_FORMAT.format(count)} of 3 failed daily re-checks`,
  tlsExpires: "Expires",
  tlsChecked: "Probed",
  tlsNeverChecked: "Not probed yet",
  noTls: "No certificate yet",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every host",
  unavailableTitle: "The domains could not be loaded",
});

/** The actions on one host of `/domains`: re-check now, remove an abusive custom domain (**reason**). */
export const DOMAIN_ACTION_STRINGS = Object.freeze({
  working: "Working…",
  /** The rest of a row button's accessible name, after its text, so each button names its host. */
  hostSuffix: (hostname: string) => ` ${hostname}`,
  // Re-check
  recheck: "Re-check",
  recheckTitle: (hostname: string) => `Check ${hostname} now?`,
  recheckPending:
    "The DNS records of this pending custom domain are checked now, as in its verification window, and its certificate is probed.",
  recheckVerified:
    "The DNS records of this verified custom domain are checked now and its certificate is probed. A failed check counts as the day's daily re-check (at most one a day); three failed days in a row fail the domain.",
  recheckFailed:
    "This custom domain has failed and has no verification window: only its certificate is probed. Its owners restart the verification in the portal.",
  recheckSubdomain: "A sub-domain has no DNS records to check: only its certificate is probed.",
  recheckConfirm: "Check now",
  rechecked: (hostname: string) =>
    `The checks of ${hostname} are queued. Reload the page in a minute to see their result.`,
  /** `SERVICE_UNAVAILABLE`: the jobs are the whole effect, and Redis did not take them. */
  recheckUnavailable:
    "The checks could not be queued: the platform API or its Redis does not answer. Try again in a few minutes.",
  // Remove
  remove: "Remove",
  removeTitle: (hostname: string) => `Remove ${hostname}?`,
  removeDescription: (tenantKey: string) =>
    `The custom domain is deleted from ${tenantKey} at once and its storefront stops answering on it; if it was the primary host, the sub-domain becomes primary again. The owners get an e-mail (without your reason). Use it for an abusive domain, such as one used for phishing.`,
  removeConfirm: "Remove domain",
  removed: (hostname: string) => `${hostname} is removed. The owners get an e-mail.`,
  /** `CONFLICT` (`subdomain`) of a removal. */
  subdomain: "An OTA's sub-domain cannot be removed.",
  // Refusals
  domainGone: "This host no longer exists: its owners or another admin removed it. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

// ---- Stripe Billing in the admin: plan prices, resync, invoices, Stripe events (PAD-012) ---------------------------

/** The attribute of a price warning (`PlanPriceWarning.field` is `<link>.<attribute>`), in words. */
export const PRICE_WARNING_ATTRIBUTES = Object.freeze({
  amount: "Amount",
  currency: "Currency",
  interval: "Billing interval",
  active: "Active in Stripe",
});

/** A billing interval of a Stripe price as a warning names it (`month`, `year`, `3 month`). */
export const PRICE_INTERVAL_LABELS = Object.freeze({
  day: "Daily",
  week: "Weekly",
  month: "Monthly",
  year: "Yearly",
});

/**
 * "Link Stripe prices" on `/plans/[planCode]` (`adminUpdatePlan` with the Stripe ids, `adminCheckPlanPrices`; PF-88,
 * subscription-billing flow §A): the product and the two recurring prices, each price with the warnings of the last
 * comparison next to it. Warnings never block saving.
 */
export const STRIPE_PRICES_STRINGS = Object.freeze({
  title: "Link Stripe prices",
  intro:
    "Link the Stripe product and the recurring prices that were created in Stripe for this plan. A saved link is compared with the plan in Stripe at once: differences show next to the price as warnings, and they never block saving. An interval without a linked price cannot start Stripe Checkout.",
  productLabel: "Stripe product",
  productHint: "The product id, such as prod_QxGrowth01. Leave it empty to unlink the product.",
  productInvalid: "Enter a Stripe product id: prod_ followed by letters and digits.",
  monthLabel: "Monthly Stripe price",
  monthHint: (currency: string) =>
    `A recurring monthly price in ${currency}, such as price_1QxGrowthMonthEur. Leave it empty to unlink it: monthly Checkout then stops.`,
  yearLabel: "Yearly Stripe price",
  yearHint: (currency: string) =>
    `A recurring yearly price in ${currency}. Leave it empty to unlink it: yearly Checkout then stops.`,
  yearHintNoAnnual:
    "The plan has no yearly price, so a linked yearly price shows an amount warning. Leave it empty for no yearly Checkout.",
  priceInvalid: "Enter a Stripe price id: price_ followed by letters and digits.",
  /** `400 VALIDATION_FAILED` `same_price`, and the same check before the call. */
  samePrice:
    "One price cannot be both the monthly and the yearly price: billing could not tell its interval. Link a yearly price of its own.",
  /** `409 CONFLICT` `stripe_price_taken`. */
  priceTaken:
    "Another plan links one of these prices already. A Stripe price links one plan only: unlink it on the other plan first, or link another price.",
  /** `502 PROVIDER_ERROR` of a save. */
  saveProviderError:
    "Stripe could not be reached to compare the prices, so nothing was saved. Try again in a few minutes.",
  save: "Save the links",
  saving: "Saving…",
  saved: "The Stripe links are saved, and the linked prices agree with the plan.",
  savedNoPrice: "The Stripe links are saved. No price is linked, so there is nothing to compare.",
  savedWithWarnings: (count: number) =>
    `The Stripe links are saved, with ${counted(count, "price warning", "price warnings")}: see next to each price. Correct the price in Stripe or the plan here, then check the prices again.`,
  // Check prices
  checkTitle: "Compare with Stripe",
  check: "Check prices",
  checking: "Checking…",
  checkHint:
    "Compares the saved prices with Stripe now, for example after a price was changed or archived in the Stripe dashboard. Unsaved changes above are not compared, and the plan's version does not change.",
  checkNothingLinked: "No price is linked yet, so there is nothing to compare.",
  checkedNone: "Checked just now: the linked prices agree with the plan.",
  checkedSome: (count: number) =>
    `Checked just now: ${counted(count, "price warning", "price warnings")}, shown next to each price.`,
  /** `502 PROVIDER_ERROR` of a check: the stored warnings stay as they were. */
  checkProviderError:
    "Stripe could not be reached, so the prices were not compared. The warnings shown are those of the last comparison. Try again in a few minutes.",
  // Warnings next to a price
  warningCount: (count: number) => counted(count, "price warning", "price warnings"),
  noWarning: "No price warning.",
  planSays: "The plan:",
  stripeSays: "Stripe:",
  noAnnualPrice: "No yearly price",
  noUnitAmount: "No fixed amount",
  oneTime: "A one-time price",
  everyN: (count: string, unit: string) => `Every ${count} ${unit}s`,
  active: "Active",
  archived: "Archived",
  unknownPrice: "Not found in Stripe (deleted, or of the other mode)",
  none: "None",
  // Refusals
  stale:
    "Someone changed this plan since the page was loaded, so the links were not saved. Reload the page to see the plan as it is now, then link the prices again.",
  reload: "Reload the page",
  planGone: "This plan no longer exists. Go back to the list of plans.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** "Resync from Stripe" on `/subscriptions/[subscriptionId]` (`adminResyncSubscription`; PF-89). */
export const RESYNC_STRINGS = Object.freeze({
  resync: "Resync from Stripe",
  confirmTitle: "Resync this subscription from Stripe?",
  confirmDescription:
    "Velexis fetches the subscription from Stripe now and applies it as a webhook would: status, periods, cancellation, price and plan. The billing rules then run: they may set or clear the OTA's billing notice, suspend the OTA for billing or resume it. The audit log records the resync with your name, also when nothing differed.",
  confirm: "Resync now",
  working: "Resyncing…",
  done: "The subscription is resynced from Stripe.",
  doneStatus: "Status now:",
  donePeriodEnd: "Current period ends:",
  notLinked:
    "Stripe Checkout of this subscription has not completed, so there is no Stripe subscription to fetch yet.",
  /** `409 CONFLICT` by `details.reason` (billing sync's failure codes in lower case, subscription-billing flow §D). */
  conflicts: {
    manual: "This is a manual subscription: there is nothing to fetch from Stripe. Reload the page.",
    not_linked:
      "Stripe Checkout of this subscription has not completed, so there is no Stripe subscription to fetch yet.",
    unknown_price:
      "Stripe bills a price that is linked to no plan, or to several. Link the price on its plan, then resync again.",
    unsupported_subscription:
      "Stripe's subscription has more than one item, which Velexis does not bill. Fix it in Stripe, then resync again.",
    invalid_customer:
      "Stripe's customer of this subscription does not belong to a Velexis OTA. Check the customer in Stripe.",
    subscription_conflict:
      "The OTA has another current subscription in Stripe. Resolve it in Stripe, then resync again.",
    customer_conflict:
      "This Stripe customer belongs to another OTA. Resolve it in Stripe, then resync again.",
    tenant_mismatch:
      "Stripe's subscription names another OTA than this row. Resolve it in Stripe, then resync again.",
    tenant_not_billable: "The OTA is deleted or being deleted, so nothing is synchronised any more.",
    subscription_busy:
      "A Stripe event of this subscription is being processed right now. Try again in a minute.",
    subscription_lock_lost:
      "A Stripe event of this subscription was processed at the same time. Try again in a minute.",
    subscription_moved:
      "A Stripe event of this subscription was processed at the same time. Try again in a minute.",
  } as Readonly<Record<string, string>>,
  /** A `409 CONFLICT` reason this list does not know yet. */
  otherConflict:
    "Billing sync could not apply Stripe's subscription, so nothing changed. Reload the page and try again.",
  providerError: "Stripe could not be reached, so nothing changed. Try again in a few minutes.",
  subscriptionGone: "This subscription no longer exists. Go back to the list of subscriptions.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});

/** `/invoices`: the invoices of every OTA (`adminListInvoices`; PF-89). */
export const INVOICE_LIST_STRINGS = Object.freeze({
  title: "Invoices",
  intro:
    "The Velexis invoices of every OTA, synchronised from Stripe, newest first. Amounts are in the invoice's currency; the links open the Stripe-hosted page and PDF. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Invoice filters",
  statusLabel: "Status",
  tenantLabel: "OTA id",
  tenantPlaceholder: "ten_…",
  caption: "Invoices, newest first",
  empty: "No invoice matches these filters.",
  columnNumber: "Number",
  columnOta: "OTA",
  columnSubscription: "Subscription",
  columnStatus: "Status",
  columnPeriod: "Period",
  columnTotal: "Total",
  columnPaid: "Amount paid",
  columnDue: "Amount due",
  columnIssued: "Issued",
  columnPaidAt: "Paid",
  columnLinks: "Stripe",
  openTenant: "Open the OTA",
  noSubscription: "None",
  none: "None",
  notYet: "Not yet",
  periodTo: "to",
  invoicePage: "Invoice page",
  invoicePdf: "PDF",
  invoiceOf: (number: string) => ` of invoice ${number}`,
  oneTenant: "Invoices of one OTA.",
  everyTenant: "Show the invoices of every OTA",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every invoice",
  unavailableTitle: "The invoices could not be loaded",
});

/** The receiver of a Stripe event (`AdminStripeEvent.endpoint`). */
export const STRIPE_EVENT_ENDPOINT_LABELS = Object.freeze({
  billing: "Billing",
  connect_accounts: "Connect accounts",
});

/** `/stripe-events`: the Stripe webhook inbox (`adminListStripeEvents`, `adminReprocessStripeEvent`; PF-89). */
export const STRIPE_EVENT_LIST_STRINGS = Object.freeze({
  title: "Stripe events",
  intro:
    "The Stripe webhook inbox of both receivers: failed and ignored events first, each group newest first, then the others. The last error says why an event failed or was ignored. Once its cause is fixed (for example a price linked to its plan), reprocess it. The address of this page keeps the filters, so a list can be shared.",
  filtersLabel: "Stripe event filters",
  statusLabel: "Status",
  typeLabel: "Event type",
  typePlaceholder: "invoice.payment_failed",
  tenantLabel: "OTA id",
  tenantPlaceholder: "ten_…",
  caption: "Stripe events, failed and ignored first",
  empty: "No Stripe event matches these filters.",
  columnEvent: "Event",
  columnType: "Type",
  columnStatus: "Status",
  columnAttempts: "Attempts",
  columnError: "Last error",
  columnOta: "OTA",
  columnReceived: "Received",
  columnProcessed: "Processed",
  columnActions: "Actions",
  noTenant: "Not resolved",
  none: "None",
  notYet: "Not yet",
  invalidFilters: "The filters in this address are not valid. Clear them and try again.",
  showAll: "Show every Stripe event",
  unavailableTitle: "The Stripe events could not be loaded",
});

/** "Reprocess" on `/stripe-events` (`adminReprocessStripeEvent`): a failed or ignored event only. */
export const STRIPE_EVENT_ACTION_STRINGS = Object.freeze({
  reprocess: "Reprocess",
  /** The rest of a row button's accessible name, after its text, so each button names its event. */
  eventSuffix: (eventId: string) => ` ${eventId}`,
  confirmTitle: (eventId: string) => `Reprocess ${eventId}?`,
  confirmDescription: (type: string) =>
    `The ${type} event goes back to “Received” with its attempts and last error kept, and the worker processes it again within minutes: it fetches the object from Stripe and applies it. Fix the cause first, or it fails again. The audit log records it.`,
  confirm: "Reprocess event",
  working: "Working…",
  done: (eventId: string) =>
    `${eventId} is queued again. Reload the page in a minute to see whether it was processed.`,
  /** `409 CONFLICT` by `details.reason` (the event's status). */
  conflicts: {
    processing: "The worker is processing this event right now. Reload the page in a minute.",
    received: "This event is queued for processing already. Reload the page in a minute.",
    processed: "This event is processed already, so there is nothing to run again. Reload the page.",
  } as Readonly<Record<string, string>>,
  otherConflict: "This event cannot be reprocessed in its current state. Reload the page.",
  eventGone: "This event no longer exists. Reload the page.",
  formExpired: "This form is out of date. Reload the page and try again.",
  rateLimitedFor: (seconds: number) => `Too many attempts. Try again in ${waitTime(seconds)}.`,
});
