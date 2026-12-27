import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull, catalog } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";
import { Sector, SECTORS } from "@/lib/provider-loop/types";

/**
 * GET /api/provider-loop/state
 *
 * Returns the full loop state: for each sector, the active provider, the
 * token cycle (weekly/monthly), rotation history and expiry. This is the
 * single dashboard view of the provider loop, gated by the unified API key.
 */
export async function GET(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  // Advance the loop so the response reflects the current state.
  agent.tick();
  return NextResponse.json({
    unifiedEndpoint: catalog.unifiedEndpoint,
    sectors: SECTORS.map((s: Sector) => {
      const state = agent.getState().sectors[s];
      return {
        sector: s,
        active: state.active,
        rotatedIn: state.rotatedIn,
        expired: state.expired,
        healthy: state.healthy,
      };
    }),
    lastDiscoveryAt: agent.getLastDiscoveryAt(),
  });
}
