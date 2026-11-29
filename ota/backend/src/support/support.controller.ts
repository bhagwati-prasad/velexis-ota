// The support interface of the OTA backend (OBE-196; the tag Support of the OTA document, `x-scope: support`,
// `x-internal: true`): called only by the platform admin's server with its service key on a direct loopback connection
// (the support caller, OADR-0009 rule 1.2b). Its routes lie under `/internal/`, which Caddy answers with 404 on every
// public host. The caller guard refuses the support caller every other route, and the scope guard every other caller
// these. `Cache-Control: no-store`: the answer carries a token. The path `/internal/support/v1/` is Proposed (lead),
// made after the owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28:
// accepted with the owner's go for wave 73 ("keep the proposals").
import { Controller, HttpCode, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import {
  OpenApiInput,
  OpenApiOperation,
  type ValidatedInput,
} from "../common/http/openapi-operation.decorator";
import { SupportService, type SupportSessionAnswer } from "./support.service";

@Controller("internal/support/v1/tenants/:tenantId/bookings/:bookingId")
export class SupportController {
  constructor(private readonly support: SupportService) {}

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
}
