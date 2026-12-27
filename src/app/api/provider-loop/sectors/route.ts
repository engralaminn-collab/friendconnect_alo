import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";
import { SECTORS, Sector } from "@/lib/provider-loop/types";

/**
 * GET /api/provider-loop/sectors
 *
 * Returns a per-sector summary: provider count, active provider, and the
 * token cycle. The single dashboard the agent uses to drive the loop.
 */
export async function GET(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  agent.tick();
  const state = agent.getState();

  return NextResponse.json({
    unifiedEndpoint: "https://api.alolabs.net",
    sectors: SECTORS.map((s: Sector) => {
      const providers = agent.providersForSector(s);
      const active = state.sectors[s]?.active;
      return {
        sector: s,
        totalProviders: providers.length,
        activeProvider: active
          ? {
              id: active.entry.id,
              fullName: active.entry.fullName,
              tokenCycle: active.entry.tokenCycle,
              expiresAt: active.expiresAt,
              rotations: active.rotations,
            }
          : null,
      };
    }),
  });
}
