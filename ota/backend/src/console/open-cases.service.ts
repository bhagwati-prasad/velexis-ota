// console.bookings.listOpenCases (consoleListOpenCases, OBE-176; OADR-0020 item 9, the part this task builds, accepted
// with the owner's go for wave 80 on 2026-12-02 under ADR-0030 item 26; multi-supplier plan §4.10 and §4.12, plan key
// BM7-10): the open cases of the request's environment, read through `tenantTx` from the open-case marks of
// `booking_supplier_orders` (OBE-168) with SupplierOrdersRepository.openCases. An item holds the booking's id and
// reference and the case's kind, state, opening time and deadline, nothing else: no supplier, supply source, supplier
// order or code, and no `supplyId` (OBE-148's follow-up (c)), so the console's supply-label interceptor has nothing to
// label and the list makes no platform read and has no `503` of one (OBE-148's follow-up (b)). The state is `open` for
// every item: the mark holds no state; OBE-198 moves this read to its case table and adds the states and the kinds of
// plan §4.12. Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may
// change it: the file's and the class's names, the value `open`, and the list in one answer without pagination.
// 2026-12-03: accepted with the owner's go for wave 81.
import { Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import { SupplierOrdersRepository, type OpenCaseRow } from "../bookings/supplier-orders.repository";
import { TenantContext } from "../tenancy/tenant-context";
import { TenantTx } from "../tenancy/tenant-tx";

type Schemas = components["schemas"];
export type ConsoleOpenCase = Schemas["ConsoleOpenCase"];
export type ConsoleOpenCaseList = Schemas["ConsoleOpenCaseList"];

/** The state of every listed case: the open-case mark holds no state of its own (OBE-198 adds the states). */
export const OPEN_CASE_STATE = "open" satisfies ConsoleOpenCase["state"];

/** An open case as the console answers it: the booking and the case, never the supplier or its order. */
export function toConsoleOpenCase(row: OpenCaseRow): ConsoleOpenCase {
  return {
    bookingId: row.bookingId,
    reference: row.reference,
    kind: row.kind,
    state: OPEN_CASE_STATE,
    openedAt: row.openedAt.toISOString(),
    deadlineAt: row.deadlineAt.toISOString(),
  };
}

@Injectable()
export class OpenCasesService {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly orders: SupplierOrdersRepository,
  ) {}

  /** The open cases of the request's environment, the nearest deadline first. */
  async list(): Promise<ConsoleOpenCaseList> {
    const { environment } = this.tenants.require();
    const rows = await this.tx.run((trx) => this.orders.openCases(trx, environment));
    return { data: rows.map(toConsoleOpenCase) };
  }
}
