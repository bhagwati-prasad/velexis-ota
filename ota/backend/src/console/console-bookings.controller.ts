// `console.bookings.list` and `console.bookings.get` (consoleListBookings, consoleGetBooking; `x-scope: console`,
// `x-permission: bookings:read`; OBE-061): thin handlers over ConsoleBookingsService. The global guards resolved the
// caller (the OTA admin's service key with a staff token, a secret key with a staff token, or a `console:automation`
// key), the tenant and its environment (`X-Velexis-Environment` for the OTA admin, the key's own otherwise), the staff
// member, the rate limits and the permission (OADR-0011 points 3 to 6); the validation interceptor checked the input
// against the OTA document. Answers are `Cache-Control: private, no-store`, console.bookings.get with
// `ETag: "<version>"` (the If-Match of patch, issue and cancel).
//
// Since OBE-062: console.bookings.retrieve (`bookings:read`), patch, resync and addNote (`bookings:write`) over
// ConsoleBookingActionsService (console-booking-actions.service.ts). retrieve is an audited read (OADR-0011 point 8):
// it opts in with `@AuditedRead`, and its use case writes the `order.retrieve` row with the booking, which the
// interceptor then leaves alone. patch and resync answer the booking's new `ETag`;
// addNote answers `201` with `Location` (the booking, anchored at the note), and its `Idempotency-Key` is the
// idempotency interceptor's.
//
// Since OBE-063: console.bookings.issue (`bookings:issue`) and cancel (`bookings:cancel`), both `If-Match` and
// `Idempotency-Key`, over the same service: each answers the booking with its new `ETag`; a claim that found the booking
// held by another claim or writer answers `503 SERVICE_UNAVAILABLE` with `Retry-After` (`retryAfterOf`, as
// bookings.cancel's), which the idempotency layer does not keep. Their use cases write the `booking.issue` and
// `booking.cancel` staff actions.
//
// Since OBE-064: console.bookings.findByRecordLocator (`bookings:read`) and import (`bookings:write`,
// `Idempotency-Key`) over PnrImportService (pnr-import.service.ts). The lookup is an audited read (`pnr.lookup`,
// OADR-0011 point 8): it opts in with `@AuditedRead`, and its use case writes the row with the record locator as its
// target. The import answers `201` with the console booking, `Location` and `ETag`; the idempotency interceptor stores
// it for the key's replays. Since OBE-106 the import is one of the 15 Amadeus tool operations: AmadeusToolsGuard
// (amadeus-tools.guard.ts) refuses it with `403 FEATURE_DISABLED` to an OTA without an active Amadeus connection of
// its own, after the global guards and before validation and the idempotency interceptor. The lookup is not one of
// them, but since OBE-149 (the lead's ruling S14, the part this task builds; accepted with the owner's go for wave 78
// on 2026-12-01) the same gate refuses it alike: it returns the Amadeus order verbatim (multi-supplier plan §4.7).
//
// Since OBE-099: console.bookings.closeReview (`bookings:cancel`, `If-Match` and `Idempotency-Key`) over
// ReviewClosureService (review-closure.service.ts): it closes a booking in Reconciliation review with the order the
// staff found or as not booked, and answers the booking with its new `ETag`; its use case writes the
// `booking.reconcile_close` staff action, and the idempotency interceptor replays the first answer for the same key.
//
// Nest registers a controller's routes in the order of its methods, and Express tries them in that order: the literal
// `GET by-record-locator` must be declared before `GET :bookingId`, or the get handler answers it (the route-parity
// test reads the router's order and fails then).
import { SupplyLabelInterceptor } from "../supply/registry/supply-label.interceptor";
import { Controller, Get, HttpCode, Patch, Post, Res, UseGuards, UseInterceptors } from "@nestjs/common";
import type { Response } from "express";
import { bookingEtagOf } from "../bookings/bookings.mapper";
import { retryAfterOf } from "../bookings/cancellation.service";
import {
  OpenApiInput,
  OpenApiOperation,
  type ValidatedInput,
} from "../common/http/openapi-operation.decorator";
import { AmadeusToolsGuard } from "./amadeus-tools.guard";
import {
  ConsoleBookingActionsService,
  type ConsoleBookingNote,
  type ConsoleBookingResyncResult,
  type ConsoleFlightOrderRetrieval,
} from "./console-booking-actions.service";
import {
  CONSOLE_BOOKING_CACHE_CONTROL,
  type ConsoleBooking,
  type ConsoleBookingPage,
} from "./console-bookings.mapper";
import { ConsoleBookingsService } from "./console-bookings.service";
import { PnrImportService, type PnrLookupResult } from "./pnr-import.service";
import { ReviewClosureService } from "./review-closure.service";
import { AuditedRead } from "./staff-actions.writer";

/** Runs a use case; its `503` of a booking another claim holds gets `Retry-After` (the same key can come again). */
async function withRetryAfter<T>(res: Response, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const wait = retryAfterOf(error);
    if (wait !== undefined) {
      res.setHeader("Retry-After", String(wait));
    }
    throw error;
  }
}

/** The validated body of an operation; the validation interceptor refuses a request without one, never reached. */
function bodyOf<B>(operationId: string, body: B | undefined): B {
  if (body === undefined) {
    throw new Error(`${operationId} without a validated body`);
  }
  return body;
}

@Controller("v1/console/bookings")
@UseInterceptors(SupplyLabelInterceptor)
export class ConsoleBookingsController {
  constructor(
    private readonly bookings: ConsoleBookingsService,
    private readonly actions: ConsoleBookingActionsService,
    private readonly pnr: PnrImportService,
    private readonly reviews: ReviewClosureService,
  ) {}

  @Get()
  @OpenApiOperation("consoleListBookings")
  async list(
    @OpenApiInput() input: ValidatedInput<"consoleListBookings">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBookingPage> {
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return await this.bookings.list(input.query ?? {});
  }

  // Before `GET :bookingId` (see the file header).
  @Get("by-record-locator")
  @OpenApiOperation("consoleFindBookingByRecordLocator")
  @AuditedRead({ action: "pnr.lookup" })
  @UseGuards(AmadeusToolsGuard)
  async findByRecordLocator(
    @OpenApiInput() input: ValidatedInput<"consoleFindBookingByRecordLocator">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PnrLookupResult> {
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return await this.pnr.findByRecordLocator(input.query);
  }

  @Post("imports")
  @OpenApiOperation("consoleImportBooking")
  @UseGuards(AmadeusToolsGuard)
  async import(
    @OpenApiInput() input: ValidatedInput<"consoleImportBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await this.pnr.import(bodyOf("consoleImportBooking", input.body));
    res.setHeader("Location", `/v1/console/bookings/${booking.id}`);
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Get(":bookingId")
  @OpenApiOperation("consoleGetBooking")
  async get(
    @OpenApiInput() input: ValidatedInput<"consoleGetBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await this.bookings.get(input.path.bookingId, {
      refresh: input.query?.refresh === true,
      include: input.query?.include,
      fareRules: input.query?.fareRules,
    });
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Patch(":bookingId")
  @OpenApiOperation("consolePatchBooking")
  async patch(
    @OpenApiInput() input: ValidatedInput<"consolePatchBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await this.actions.patch(
      input.path.bookingId,
      input.headers["If-Match"],
      bodyOf("consolePatchBooking", input.body),
    );
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Post(":bookingId/issuance")
  @HttpCode(200)
  @OpenApiOperation("consoleIssueBooking")
  async issue(
    @OpenApiInput() input: ValidatedInput<"consoleIssueBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await withRetryAfter(res, () =>
      this.actions.issue(input.path.bookingId, input.headers["If-Match"], input.body ?? {}),
    );
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Post(":bookingId/cancellation")
  @HttpCode(200)
  @OpenApiOperation("consoleCancelBooking")
  async cancel(
    @OpenApiInput() input: ValidatedInput<"consoleCancelBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await withRetryAfter(res, () =>
      this.actions.cancel(
        input.path.bookingId,
        input.headers["If-Match"],
        bodyOf("consoleCancelBooking", input.body),
      ),
    );
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Post(":bookingId/review-closure")
  @HttpCode(200)
  @OpenApiOperation("consoleCloseBookingReview")
  async closeReview(
    @OpenApiInput() input: ValidatedInput<"consoleCloseBookingReview">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBooking> {
    const booking = await this.reviews.close(
      input.path.bookingId,
      input.headers["If-Match"],
      bodyOf("consoleCloseBookingReview", input.body),
    );
    res.setHeader("ETag", bookingEtagOf(booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return booking;
  }

  @Post(":bookingId/resync")
  @HttpCode(200)
  @OpenApiOperation("consoleResyncBooking")
  async resync(
    @OpenApiInput() input: ValidatedInput<"consoleResyncBooking">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBookingResyncResult> {
    const result = await this.actions.resync(input.path.bookingId, input.body ?? {});
    res.setHeader("ETag", bookingEtagOf(result.booking.version));
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return result;
  }

  @Post(":bookingId/notes")
  @OpenApiOperation("consoleAddBookingNote")
  async addNote(
    @OpenApiInput() input: ValidatedInput<"consoleAddBookingNote">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleBookingNote> {
    const note = await this.actions.addNote(
      input.path.bookingId,
      bodyOf("consoleAddBookingNote", input.body),
    );
    res.setHeader("Location", `/v1/console/bookings/${note.bookingId}#${note.id}`);
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return note;
  }

  @Get(":bookingId/amadeus-order")
  @OpenApiOperation("consoleRetrieveFlightOrder")
  @AuditedRead({ action: "order.retrieve" })
  async retrieve(
    @OpenApiInput() input: ValidatedInput<"consoleRetrieveFlightOrder">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleFlightOrderRetrieval> {
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return await this.actions.retrieve(input.path.bookingId, input.query ?? {});
  }
}
