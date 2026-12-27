/**
 * Discovery agents.
 *
 * Free tokens are not offered indefinitely, so discovery agents stay online
 * searching for newly-handing-out free API keys/tokens and free-open-source
 * capabilities. They ingest from two sources:
 *
 *  1. A live GitHub search for free / open-source repositories (using the
 *     supplied GitHub token), returning newly-created or recently-updated
 *     repos that hand out free API keys, free coding tools, free SMS/email
 *     gateways, etc.
 *  2. A static ingestion hook for "other sources" (URLs, lists) supplied by
 *     the user or by other agents.
 *
 * Discovered providers are normalized and handed to the loop for merging.
 */

import { DiscoveredProvider, ProviderEntry, Sector } from "./types";

export interface DiscoveryOptions {
  /** GitHub token used for authenticated search (never exposed externally). */
  githubToken?: string;
  /** Search query (e.g. "free api key stars:>200"). */
  query?: string;
  /** Maximum results to return per search. */
  max?: number;
  /** Sorting for search results. */
  sort?: "stars" | "updated" | "created";
  order?: "asc" | "desc";
}

const DEFAULT_QUERY =
  "free api key OR free token stars:>200 language:python OR language:javascript OR language:typescript";

/**
 * Map a GitHub repository's topics/description to a sector.
 * The discovery agent infers the sector from signals in the repo metadata.
 */
export function inferSector(
  fullName: string,
  description: string | null,
  topics: string[],
): Sector {
  const hay = `${fullName} ${description ?? ""} ${topics.join(" ")}`.toLowerCase();
  if (/(email|mail|inbox|smtp|imap)/.test(hay)) return "email";
  if (/(sms|message|whatsapp|telegram|twilio|messag)/.test(hay)) return "sms";
  if (/\b(image|video|audio|music|media|design|art|clip|short|photo)/.test(hay))
    return "media";
  if (/\b(coding|ide|editor|compiler|programming|developer|agent-skill)/.test(hay))
    return "coding";
  if (/\b(agent|mcp|harness|skill|rag|llm)/.test(hay)) return "ai-agents";
  if (/\b(api|sdk|client|server|cli|model)/.test(hay)) return "api";
  if (/\b(infra|monitor|runtime|container|firmware|stream)/.test(hay))
    return "infra";
  if (/\b(free|awesome|list|directory|resources)/.test(hay)) return "discovery";
  return "api";
}

/** Map a repo to a token cycle: agent/tooling repos that grant free tokens
 *  are treated as weekly; larger libraries/infra as monthly. */
export function inferTokenCycle(
  sector: Sector,
  stars: number,
): "weekly" | "monthly" {
  if (sector === "ai-agents" || sector === "coding") return "weekly";
  if (stars >= 10000) return "monthly";
  return "weekly";
}

/** A minimal GitHub repo shape returned by the search. */
export interface GitHubRepo {
  full_name: string;
  html_url: string;
  description: string | null;
  language: string | null;
  stargazers_count: number;
  topics?: string[];
  license?: { spdx_id: string | null } | null;
  created_at?: string;
  pushed_at?: string;
}

/**
 * Search GitHub for free-provider candidates.
 *
 * Uses the GitHub REST search API via fetch. The token is confined to this
 * project and is never returned to callers or written to public surfaces.
 */
export async function searchGitHubProviders(
  options: DiscoveryOptions = {},
): Promise<{ repos: GitHubRepo[]; error?: string }> {
  const {
    githubToken,
    query = DEFAULT_QUERY,
    max = 30,
    sort = "stars",
    order = "desc",
  } = options;

  const url =
    `https://api.github.com/search/repositories?q=${encodeURIComponent(
      query,
    )}&sort=${sort}&order=${order}&per_page=${max}`;

  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
      },
    });
    if (!res.ok) {
      return { repos: [], error: `GitHub search failed: ${res.status}` };
    }
    const data = (await res.json()) as { items?: GitHubRepo[] };
    return { repos: data.items ?? [] };
  } catch (err) {
    return { repos: [], error: String(err) };
  }
}

/**
 * Convert a GitHub repo into a DiscoveredProvider normalized for the loop.
 */
export function repoToDiscovered(
  repo: GitHubRepo,
  source: string,
): DiscoveredProvider {
  const sector = inferSector(
    repo.full_name,
    repo.description,
    repo.topics ?? [],
  );
  return {
    fullName: repo.full_name,
    url: repo.html_url,
    sector,
    language: repo.language,
    stars: repo.stargazers_count,
    description: repo.description,
    license: repo.license?.spdx_id ?? null,
    freeTier: true,
    tokenCycle: inferTokenCycle(sector, repo.stargazers_count),
    discoveredAt: Date.now(),
    source,
  };
}

/**
 * A discovery run: search GitHub and normalize the results.
 *
 * This is the "stay online" discovery agent. It can be invoked on a schedule
 * by the bookkeeping agent.
 */
export async function runDiscovery(
  options: DiscoveryOptions = {},
): Promise<{
  discovered: DiscoveredProvider[];
  error?: string;
}> {
  const { repos, error } = await searchGitHubProviders(options);
  const discovered = repos.map((r) => repoToDiscovered(r, "github-search"));
  return { discovered, error };
}

/**
 * Ingest providers from "other sources" — a list of GitHub repo full names,
 * URLs, or raw objects supplied by the user or another agent. Each source is
 * normalized into a DiscoveredProvider and merged into the catalog.
 */
export function ingestFromSources(
  sources: Array<{
    fullName: string;
    url: string;
    description?: string | null;
    language?: string | null;
    stars?: number;
    license?: string | null;
    sector?: Sector;
    tokenCycle?: "weekly" | "monthly";
  }>,
): DiscoveredProvider[] {
  return sources.map((s) => {
    const sector = s.sector ?? inferSector(s.fullName, s.description ?? null, []);
    return {
      fullName: s.fullName,
      url: s.url,
      sector,
      language: s.language ?? null,
      stars: s.stars ?? 0,
      description: s.description ?? null,
      license: s.license ?? null,
      freeTier: true,
      tokenCycle: s.tokenCycle ?? inferTokenCycle(sector, s.stars ?? 0),
      discoveredAt: Date.now(),
      source: "manual-ingest",
    };
  });
}

/**
 * Deduplicate discovered providers against the existing catalog, returning
 * only genuinely new entries.
 */
export function deduplicate(
  discovered: DiscoveredProvider[],
  existing: ProviderEntry[],
): DiscoveredProvider[] {
  const known = new Set(
    existing.map((e) => e.fullName.toLowerCase()),
  );
  return discovered.filter(
    (d) => !known.has(d.fullName.toLowerCase()),
  );
}
