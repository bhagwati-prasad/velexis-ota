// The support interface of the OTA backend (OBE-196; the tag Support of the OTA document, `x-scope: support`,
// `x-internal: true`): called only by the platform admin's server with its service key on a direct loopback connection
// (the support caller, OADR-0009 rule 1.2b). Its routes lie under `/internal/`, which Caddy answers with 404 on every
// public host. The caller guard refuses the support caller every other route, and the scope guard every other caller
// these. `Cache-Control: no-store`: the answers carry a token or a booking's details. The path `/internal/support/v1/`
// is Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change
// it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals").
//
// The support reads (OBE-197; support-reads.service.ts): the booking view, the fresh supplier read, the booking's call
// log and the queue snapshots, each with the support token of the booking in `Authorization: Bearer` (security
// `supportToken`), which the handler hands to the service as it came (the service checks it; never logged: pino
// censors `req.headers.authorization`). Proposed (lead), made after the owner's go for wave 78 and named in the wave's
// report, where the owner may change it: the four paths under the booking and the token's header. 2026-12-02: accepted
// with the owner's go for wave 79.
import { Controller, Get, HttpCode, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import {
  OpenApiInput,
  OpenApiOperation,
  type ValidatedInput,
} from "../common/http/openapi-operation.decorator";
import type {
  SupportBookingView,
  SupportQueueSnapshotList,
  SupportSupplierRead,
  SupportSupplierRequestPage,
} from "./support-reads.mapper";
import { SupportReadsService } from "./support-reads.service";
import { SupportService, type SupportSessionAnswer } from "./support.service";

/** `Authorization: Bearer <token>`: the token, or `undefined` without one (the service refuses it with 401). */
const BEARER = /^Bearer ([A-Za-z0-9_-]{1,128})$/;

/** The support token of a request's `Authorization` header, as sent; `undefined` when there is none of that form. */
export function supportTokenOf(req: Pick<Request, "headers">): string | undefined {
  const value = req.headers.authorization;
  return typeof value === "string" ? BEARER.exec(value)?.[1] : undefined;
}

@Controller("internal/support/v1/tenants/:tenantId/bookings/:bookingId")
export class SupportController {
  constructor(
    private readonly support: SupportService,
    private readonly reads: SupportReadsService,
  ) {}

  @Post("sessions")
  @HttpCode(200)
  @OpenApiOperation("redeemSupportHandoff")
  async redeem(
    @OpenApiInput() input: ValidatedInput<"redeemSupportHandoff">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupportSessionAnswer> {
    res.setHeader("Cache-Control", "no-store");
    const { handoffToken } = input.body ?? { handoffToken: "" };
    return this.support.redeem(input.path.bookingId, handoffToken);
  }

  @Get()
  @OpenApiOperation("getSupportBooking")
  async view(
    @OpenApiInput() input: ValidatedInput<"getSupportBooking">,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupportBookingView> {
    res.setHeader("Cache-Control", "no-store");
    return this.reads.view(input.path.bookingId, supportTokenOf(req));
  }

  @Get("supplier-order")
  @OpenApiOperation("readSupportSupplierOrder")
  async supplierRead(
    @OpenApiInput() input: ValidatedInput<"readSupportSupplierOrder">,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupportSupplierRead> {
    res.setHeader("Cache-Control", "no-store");
    return this.reads.supplierRead(input.path.bookingId, supportTokenOf(req));
  }

  @Get("supplier-requests")
  @OpenApiOperation("listSupportSupplierRequests")
  async supplierRequests(
    @OpenApiInput() input: ValidatedInput<"listSupportSupplierRequests">,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupportSupplierRequestPage> {
    res.setHeader("Cache-Control", "no-store");
    return this.reads.supplierRequests(input.path.bookingId, supportTokenOf(req), {
      limit: input.query?.limit,
      cursor: input.query?.cursor,
    });
  }

  @Get("queue-snapshots")
  @OpenApiOperation("listSupportQueueSnapshots")
  async queueSnapshots(
    @OpenApiInput() input: ValidatedInput<"listSupportQueueSnapshots">,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SupportQueueSnapshotList> {
    res.setHeader("Cache-Control", "no-store");
    return this.reads.queueSnapshots(input.path.bookingId, supportTokenOf(req));
  }
}
