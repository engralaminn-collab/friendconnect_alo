/**
 * Shared helper for provider-loop routes: load the catalog and return the
 * authenticated agent.
 */

import { NextRequest } from "next/server";
import { getProviderLoopAgent } from "@/lib/provider-loop/agent";
import { CatalogData } from "@/lib/provider-loop/types";
import { isAuthorized } from "@/lib/provider-loop/auth";
import catalogData from "@/data/provider-catalog.json";

/** The catalog data (bundled JSON). */
export const catalog: CatalogData = catalogData as CatalogData;

/** Get the authenticated agent, returning null if unauthorized. */
export function getAgentOrNull(req: NextRequest) {
  if (!isAuthorized(req)) return null;
  return getProviderLoopAgent(catalog);
}
