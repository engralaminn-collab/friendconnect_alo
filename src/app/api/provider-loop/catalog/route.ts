import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull, catalog } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";
import { SECTORS, Sector } from "@/lib/provider-loop/types";

/**
 * GET /api/provider-loop/catalog?sector=coding
 *
 * Returns the full ingested provider catalog, optionally filtered by sector.
 * This is the centralized registry of every free capability collected by the
 * discovery agents and the supplied GitHub sources. Gated by the unified key.
 */
export async function GET(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  const sectorParam = req.nextUrl.searchParams.get("sector");
  let providers = agent.getCatalog();
  if (sectorParam) {
    const sector = sectorParam.toLowerCase() as Sector;
    if (!SECTORS.includes(sector)) {
      return NextResponse.json(
        { error: `Unknown sector '${sectorParam}'.` },
        { status: 400 },
      );
    }
    providers = providers.filter((p) => p.sector === sector);
  }

  return NextResponse.json({
    unifiedEndpoint: catalog.unifiedEndpoint,
    total: providers.length,
    sectors: SECTORS,
    providers,
  });
}
