import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";

/**
 * POST /api/provider-loop/tick
 *
 * Advances every sector's loop by one tick. Expired tokens are rotated out
 * and the next granting provider is opened automatically. Useful for
 * scheduled heartbeats that drive the loop like a virtual-office team.
 */
export async function POST(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  const results = agent.tick();
  return NextResponse.json({
    unifiedEndpoint: "https://api.alolabs.net",
    tickedAt: Date.now(),
    sectors: results,
  });
}
