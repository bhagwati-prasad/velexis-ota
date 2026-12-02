import { redirect } from "next/navigation";

import { otaPath } from "@/lib/roles";

/**
 * `/otas/[tenantId]/amadeus` (PFE-032 step 2): the portal's Amadeus page became the Suppliers page
 * (`/otas/[tenantId]/suppliers`), so an old link or bookmark goes there. The forms and actions of today's own-account
 * parts stay in this folder until PFE-033.
 *
 * 2026-12-02 (wave-79 records): PFE-033 moved them to `suppliers/` (the section "Amadeus" of the Suppliers page); this
 * folder now holds this redirect only.
 */
export default async function AmadeusPage({ params }: Readonly<{ params: Promise<{ tenantId: string }> }>) {
  const { tenantId } = await params;
  redirect(otaPath(tenantId, "/suppliers"));
}
