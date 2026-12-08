// `/open-cases` (README §5, routes.md §3.3, OAD-027; OADR-0020 item 9 in the part the owner's go for wave 81
// accepted): the open cases of the OTA in the environment of the switch, as `console.bookings.listOpenCases` (OBE-176)
// answers them: each case's booking (its reference, a link to its page), its kind in neutral words, its state, when it
// opened and its deadline (by when the traveller gets the tickets or a full refund), the most urgent first. A deadline
// that has passed says "Overdue" in words, not by colour alone. The page shows only what the API answers: no supplier,
// supplier order, code or link to a supplier tool, and its help text sends staff to Velexis support. It is not an
// Amadeus tool (OAD-024): it does not depend on `supplierTools`, only on `bookings:read`.
//
// Next.js hides a server component's error from `error.tsx` in production, so the codes the console can answer are
// handled here, on the server (routes.md §1, OAD-004): an expired access token goes to `/auth/refresh?next=` this
// page, an ended session to the portal (`redirectOnSessionError`), and every other API error renders the console's
// message for its code with the request id and "Try again".
import type { ConsoleApi } from "@velexis/ota-sdk";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { formatInstant } from "@/app/(console)/bookings/views";
import { ErrorState } from "@/components/error-state";
import { toneClasses } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { errorMessage, isVelexisErrorLike, type VelexisErrorLike } from "@/lib/errors";
import { can } from "@/lib/permissions";
import { redirectOnSessionError } from "@/lib/session";
import { getConsoleRequest, type ConsoleRequest } from "@/lib/velexis";

export const metadata: Metadata = { title: "Open cases" };

/** The answer of `console.bookings.listOpenCases` (`ConsoleOpenCaseList`). */
type OpenCaseList = Awaited<ReturnType<ConsoleApi["bookings"]["listOpenCases"]>>;
/** One case of the answer (`ConsoleOpenCase`). */
type OpenCase = OpenCaseList["data"][number];

/** The route of the page. */
const OPEN_CASES_PATH = "/open-cases";

const OPEN_CASES_STRINGS = Object.freeze({
  title: "Open cases",
  intro: (environment: string) =>
    `Bookings of this OTA in the ${environment} environment that wait for an outcome: by the deadline the traveller ` +
    "gets the tickets or a full refund. The most urgent case comes first.",
  help: "Velexis support works these cases. To ask about one, write to Velexis support with the booking reference.",
  caption: "Open cases",
  reference: "Booking",
  kind: "Case",
  state: "State",
  opened: "Opened",
  deadline: "Deadline",
  overdue: "Overdue",
  empty: "No open cases in this environment.",
  unavailableTitle: "The open cases could not be loaded",
  forbiddenTitle: "You cannot open the open cases",
  retry: "Try again",
});

/** The kinds of the API in neutral words: no supplier, order number or code (OADR-0020 item 9). */
const OPEN_CASE_KIND_LABELS: Readonly<Record<OpenCase["kind"], string>> = Object.freeze({
  paid_unticketed: "Paid, no ticket yet",
  order_unknown: "Booking outcome not known yet",
});

/** The states of the API in words. */
const OPEN_CASE_STATE_LABELS: Readonly<Record<OpenCase["state"], string>> = Object.freeze({
  open: "Open",
});

const LINK_CLASS = "text-sm font-medium text-primary underline underline-offset-4";

/** The permission of the list (OBE-176: `bookings:read`, every role). */
const READ_PERMISSION = "bookings:read";

/** A label of `labels`, or the API's own value for one the admin does not know yet (a newer API). */
function labelOf(labels: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(labels, value) ? (labels[value] ?? value) : value;
}

/** The instant of an ISO time, or `+∞` for one that does not parse, so it sorts last and is never overdue. */
function instantOf(value: string): number {
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : Number.POSITIVE_INFINITY;
}

/** A time as the table shows it, with the value for `<time dateTime>`. */
interface ShownTime {
  readonly label: string;
  readonly dateTime: string;
}

/** One row of the table, formatted on the server: only what the API answered, nothing added. */
interface OpenCaseRow {
  readonly bookingId: string;
  readonly reference: string;
  readonly kind: string;
  readonly state: string;
  readonly opened: ShownTime;
  readonly deadline: ShownTime;
  readonly overdue: boolean;
}

/**
 * The rows of the cases, the most urgent first: the nearest deadline, then the earliest opening, then the booking id
 * (the API answers the nearest deadline first, then the booking id; the page sorts again whatever the answer's order,
 * and puts the earlier opening first between equal deadlines). Times in the OTA's time zone.
 */
function openCaseRows(cases: readonly OpenCase[], now: number, timeZone: string): OpenCaseRow[] {
  return [...cases]
    .sort(
      (left, right) =>
        instantOf(left.deadlineAt) - instantOf(right.deadlineAt) ||
        instantOf(left.openedAt) - instantOf(right.openedAt) ||
        left.bookingId.localeCompare(right.bookingId),
    )
    .map((item) => ({
      bookingId: item.bookingId,
      reference: item.reference,
      kind: labelOf(OPEN_CASE_KIND_LABELS, item.kind),
      state: labelOf(OPEN_CASE_STATE_LABELS, item.state),
      opened: { label: formatInstant(item.openedAt, timeZone), dateTime: item.openedAt },
      deadline: { label: formatInstant(item.deadlineAt, timeZone), dateTime: item.deadlineAt },
      overdue: instantOf(item.deadlineAt) <= now,
    }));
}

/** The detail page of a booking (OAD-007). */
function bookingHref(bookingId: string): string {
  return `/bookings/${encodeURIComponent(bookingId)}`;
}

/**
 * An error of the OTA API as the page's state: `TOKEN_EXPIRED` and an ended session redirect (Next.js's redirect is
 * thrown on), anything that is not an API error is thrown for the error boundary, and an API error is returned.
 */
async function apiFailure(error: unknown): Promise<VelexisErrorLike> {
  if (!isVelexisErrorLike(error)) {
    throw error;
  }
  try {
    await redirectOnSessionError(error, OPEN_CASES_PATH);
  } catch (thrown) {
    // `redirectOnSessionError` throws the same error back when it is not about the session.
    if (thrown !== error) {
      throw thrown;
    }
  }
  return error;
}

/** The heading, the introduction and the help text, above whatever the page shows. */
function PageShell({
  environment,
  children,
}: {
  readonly environment: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-6">
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">{OPEN_CASES_STRINGS.title}</h1>
        <p className="text-muted-foreground">{OPEN_CASES_STRINGS.intro(environment)}</p>
        <p className="text-muted-foreground">{OPEN_CASES_STRINGS.help}</p>
      </div>
      {children}
    </div>
  );
}

function Time({ value }: { readonly value: ShownTime }) {
  return <time dateTime={value.dateTime}>{value.label}</time>;
}

/** The table of the cases, or its empty text. */
function OpenCasesTable({ rows }: { readonly rows: readonly OpenCaseRow[] }) {
  const headers = [
    OPEN_CASES_STRINGS.reference,
    OPEN_CASES_STRINGS.kind,
    OPEN_CASES_STRINGS.state,
    OPEN_CASES_STRINGS.opened,
    OPEN_CASES_STRINGS.deadline,
  ];
  return (
    <Table>
      <TableCaption className="sr-only">{OPEN_CASES_STRINGS.caption}</TableCaption>
      <TableHeader>
        <TableRow>
          {headers.map((header) => (
            <TableHead key={header} scope="col">
              {header}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={headers.length} className="h-20 text-center text-muted-foreground">
              {OPEN_CASES_STRINGS.empty}
            </TableCell>
          </TableRow>
        ) : (
          rows.map((row) => (
            <TableRow key={row.bookingId}>
              <TableCell>
                <Link
                  href={bookingHref(row.bookingId)}
                  className="font-mono font-medium underline-offset-4 hover:underline focus-visible:underline"
                >
                  {row.reference}
                </Link>
              </TableCell>
              <TableCell>{row.kind}</TableCell>
              <TableCell>{row.state}</TableCell>
              <TableCell>
                <Time value={row.opened} />
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-2">
                  <Time value={row.deadline} />
                  {row.overdue ? (
                    <Badge variant="outline" className={toneClasses("danger")}>
                      {OPEN_CASES_STRINGS.overdue}
                    </Badge>
                  ) : null}
                </div>
              </TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  );
}

export default async function OpenCasesPage() {
  let request: ConsoleRequest;
  try {
    request = await getConsoleRequest();
  } catch (error) {
    // The shell renders the same failure of `console.auth.me` in its own words; the page never throws it.
    const failure = await apiFailure(error);
    return <ErrorState title={OPEN_CASES_STRINGS.unavailableTitle} error={failure} />;
  }
  const { staff, environment } = request;

  if (!can(staff, READ_PERMISSION)) {
    return (
      <ErrorState
        title={OPEN_CASES_STRINGS.forbiddenTitle}
        description={{
          message: errorMessage({
            code: "FORBIDDEN",
            status: 403,
            requestId: null,
            fieldErrors: [],
            retryable: false,
            details: { requiredPermission: READ_PERMISSION },
          }),
        }}
      />
    );
  }

  let result: OpenCaseList;
  try {
    result = await request.console.bookings.listOpenCases();
  } catch (error) {
    const failure = await apiFailure(error);
    return (
      <PageShell environment={environment}>
        <ErrorState title={OPEN_CASES_STRINGS.unavailableTitle} error={failure}>
          {/* The same page again: the list is read anew. */}
          <a href={OPEN_CASES_PATH} className={LINK_CLASS}>
            {OPEN_CASES_STRINGS.retry}
          </a>
        </ErrorState>
      </PageShell>
    );
  }

  return (
    <PageShell environment={environment}>
      <OpenCasesTable rows={openCaseRows(result.data, Date.now(), staff.tenant.timeZone)} />
    </PageShell>
  );
}
