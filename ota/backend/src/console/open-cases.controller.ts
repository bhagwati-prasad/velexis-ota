// `console.bookings.listOpenCases` (consoleListOpenCases, `x-scope: console`, `x-permission: bookings:read`, OBE-176):
// a thin handler over OpenCasesService (open-cases.service.ts). The global guards resolved the caller, the tenant and
// its environment, the staff member, the rate limits and the permission (OADR-0011 points 3 to 6); the validation
// interceptor checked the request against the OTA document. The answer is `Cache-Control: private, no-store`, as the
// console bookings' are. The controller has no supply-label interceptor: its items carry no `supplyId`.
import { Controller, Get, Res } from "@nestjs/common";
import type { Response } from "express";
import { OpenApiOperation } from "../common/http/openapi-operation.decorator";
import { CONSOLE_BOOKING_CACHE_CONTROL } from "./console-bookings.mapper";
import { OpenCasesService, type ConsoleOpenCaseList } from "./open-cases.service";

@Controller("v1/console/open-cases")
export class OpenCasesController {
  constructor(private readonly cases: OpenCasesService) {}

  @Get()
  @OpenApiOperation("consoleListOpenCases")
  async list(@Res({ passthrough: true }) res: Response): Promise<ConsoleOpenCaseList> {
    res.setHeader("Cache-Control", CONSOLE_BOOKING_CACHE_CONTROL);
    return await this.cases.list();
  }
}
