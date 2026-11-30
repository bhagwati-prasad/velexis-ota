import { redirect } from "next/navigation";

import { otaPath } from "@/lib/roles";

/**
 * `/otas/[tenantId]/amadeus` (PFE-032 step 2): the portal's Amadeus page became the Suppliers page
 * (`/otas/[tenantId]/suppliers`), so an old link or bookmark goes there. The forms and actions of today's own-account
 * parts stay in this folder until PFE-033.
 */
export default async function AmadeusPage({ params }: Readonly<{ params: Promise<{ tenantId: string }> }>) {
  const { tenantId } = await params;
  redirect(otaPath(tenantId, "/suppliers"));
}
