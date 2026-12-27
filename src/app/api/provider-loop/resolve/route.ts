import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";
import { SECTORS, Sector } from "@/lib/provider-loop/types";

/**
 * GET /api/provider-loop/resolve?sector=coding
 *
 * Resolves a capability request to the currently-active provider in the
 * requested sector. This is the single entry point the rest of the project
 * uses; it returns only the active provider's public metadata and the
 * unified endpoint handle — never raw provider keys/tokens.
 */
export async function GET(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  const sectorParam = req.nextUrl.searchParams.get("sector");
  if (!sectorParam) {
    return NextResponse.json(
      { error: "Missing 'sector' query parameter." },
      { status: 400 },
    );
  }
  const sector = sectorParam.toLowerCase() as Sector;
  if (!SECTORS.includes(sector)) {
    return NextResponse.json(
      { error: `Unknown sector '${sectorParam}'. Valid: ${SECTORS.join(", ")}` },
      { status: 400 },
    );
  }

  // Ensure the loop is current.
  agent.tick();
  return NextResponse.json(agent.resolve(sector));
}
