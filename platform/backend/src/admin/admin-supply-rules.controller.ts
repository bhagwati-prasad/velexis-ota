// The supply rules routes of the platform admin (platform/docs/api-inventory-admin.md §12, PBE-089): list the rules
// with their versions, create one, change one (`If-Match`) and switch one on or off. Every operation is `x-scope:
// platform_admin` without `x-also-scopes`, so AdminAuthGuard checks the admin token and re-reads the account first,
// and a reconciliation role holder who is no platform admin gets `403 FORBIDDEN` (PBE-091). The reasons of the three
// writes (`x-reason-required`) were trimmed and checked by the validation interceptor. Thin: each handler binds its
// operation, reads the validated request and makes one call of SupplyRulesModule's SupplyRulesService, which owns the
// checks, the transactions, the audit rows and the invalidations.
import { Controller, Get, HttpCode, Post, Put, Res } from "@nestjs/common";
import type { AccessTokenClaims } from "../auth/token.service";
import { AccessToken } from "../common/auth/decorators";
import { etagOf, versionOfIfMatch } from "../common/http/if-match";
import { OpenApiOperation, Validated } from "../common/http/openapi-operation.decorator";
import {
  SupplyRulesService,
  type AdminSupplyRule,
  type AdminSupplyRuleList,
  type CreateSupplyRuleRequest,
  type SetSupplyRuleStateRequest,
  type UpdateSupplyRuleRequest,
} from "../supply-rules/supply-rules.service";

type RequestParameters = Readonly<Record<string, unknown>>;

/** The part of the response the handlers use: the `ETag` header. */
interface HeaderTarget {
  setHeader(name: string, value: string): void;
}

@Controller("v1/admin")
export class AdminSupplyRulesController {
  constructor(private readonly rules: SupplyRulesService) {}

  @Get("supply-rules")
  @OpenApiOperation("adminListSupplyRules")
  adminListSupplyRules(): Promise<AdminSupplyRuleList> {
    return this.rules.list();
  }

  @Post("supply-rules")
  @OpenApiOperation("adminCreateSupplyRule")
  async adminCreateSupplyRule(
    @AccessToken() token: AccessTokenClaims,
    @Validated("body") body: CreateSupplyRuleRequest,
    @Res({ passthrough: true }) res: HeaderTarget,
  ): Promise<AdminSupplyRule> {
    const rule = await this.rules.create(token.sub, body);
    res.setHeader("ETag", etagOf(rule.version));
    return rule;
  }

  @Put("supply-rules/:supplyRuleId")
  @OpenApiOperation("adminUpdateSupplyRule")
  async adminUpdateSupplyRule(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("header") header: RequestParameters,
    @Validated("body") body: UpdateSupplyRuleRequest,
    @Res({ passthrough: true }) res: HeaderTarget,
  ): Promise<AdminSupplyRule> {
    const rule = await this.rules.update(
      token.sub,
      path["supplyRuleId"] as string,
      versionOfIfMatch(header["if-match"] as string),
      body,
    );
    res.setHeader("ETag", etagOf(rule.version));
    return rule;
  }

  @Post("supply-rules/:supplyRuleId/state")
  @HttpCode(200)
  @OpenApiOperation("adminSetSupplyRuleState")
  async adminSetSupplyRuleState(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("body") body: SetSupplyRuleStateRequest,
    @Res({ passthrough: true }) res: HeaderTarget,
  ): Promise<AdminSupplyRule> {
    const rule = await this.rules.setState(token.sub, path["supplyRuleId"] as string, body);
    res.setHeader("ETag", etagOf(rule.version));
    return rule;
  }
}
