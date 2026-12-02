import { lastValueFrom, of } from "rxjs";
import { describe, expect, it } from "vitest";
import type { RequestContext } from "../../common/http/request-context";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { TenantContext } from "../../tenancy/tenant-context";
import { SupplyLabelInterceptor } from "./supply-label.interceptor";

const SUPPLY_ID = "sup_0123456789ABCDEF";

function interceptor(console: boolean): {
  readonly run: (answer: unknown) => Promise<unknown>;
  readonly reads: string[];
} {
  const reads: string[] = [];
  const platform = {
    supplySourceOfId: (supplyId: string) => {
      reads.push(supplyId);
      return Promise.resolve({ supplyId, supplySourceId: "ssr_1", current: true });
    },
    supplySource: () =>
      Promise.resolve({
        id: "ssr_1",
        supplier: "amadeus",
        environment: "test",
        credentialSource: "velexis",
        tenantId: null,
        salesStop: null,
        supplyId: SUPPLY_ID,
        supplierAccountId: null,
      }),
  } as unknown as PlatformCache;
  const subject = new SupplyLabelInterceptor(
    { isConsoleScope: () => console } as unknown as RequestContext,
    { require: () => ({ tenantId: "ten_1", environment: "test" }) } as unknown as TenantContext,
    platform,
  );
  return {
    reads,
    run: (answer) => lastValueFrom(subject.intercept({} as never, { handle: () => of(answer) })),
  };
}

describe("SupplyLabelInterceptor [OBE-148 AC2]", () => {
  it("adds the label in console scope", async () => {
    const { run } = interceptor(true);
    expect(await run({ offers: [{ id: "off_1", supplyId: SUPPLY_ID }] })).toEqual({
      offers: [{ id: "off_1", supplyId: SUPPLY_ID, supplyLabel: "Velexis" }],
    });
  });

  it("leaves a customer-scope answer as it is and reads nothing", async () => {
    const { run, reads } = interceptor(false);
    const answer = { offers: [{ id: "off_1", supplyId: SUPPLY_ID }] };
    expect(await run(answer)).toBe(answer);
    expect(reads).toEqual([]);
  });
});
