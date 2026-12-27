import { NextRequest, NextResponse } from "next/server";
import { getAgentOrNull } from "../_lib";
import { unauthorized } from "@/lib/provider-loop/auth";
import { DiscoveryOptions } from "@/lib/provider-loop/discovery";

/**
 * POST /api/provider-loop/discover
 *
 * Triggers the discovery agents to stay online searching for newly-handing-
 * out free API keys/tokens. Newly-discovered providers are merged into the
 * catalog and immediately participate in the loop. Body may include a
 * GitHub token, search query, and limits (all confined to this project).
 */
export async function POST(req: NextRequest) {
  const agent = getAgentOrNull(req);
  if (!agent) return unauthorized();

  let options: DiscoveryOptions = {};
  try {
    const body = await req.json().catch(() => ({}));
    options = {
      githubToken: body.githubToken,
      query: body.query,
      max: typeof body.max === "number" ? body.max : 30,
      sort: body.sort,
      order: body.order,
    };
  } catch {
    // Empty body is fine; use defaults.
  }

  const result = await agent.runDiscoveryAndMerge(options);
  return NextResponse.json({
    discovered: result.discovered.map((d) => ({
      fullName: d.fullName,
      sector: d.sector,
      stars: d.stars,
    })),
    added: result.added.map((a) => ({
      id: a.id,
      fullName: a.fullName,
      sector: a.sector,
      tokenCycle: a.tokenCycle,
    })),
    addedCount: result.added.length,
    error: result.error,
  });
}
