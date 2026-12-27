/**
 * Sector-loop rotation engine.
 *
 * The loop assigns each sector an ordered rotation of providers. A provider
 * hands out a free token on a weekly or monthly cycle. When the active
 * provider's token expires, the loop automatically opens the next provider in
 * the rotation that is handing out tokens. This keeps every sector
 * continuously supplied without any single provider's token being needed
 * forever.
 *
 * Token lifetimes are computed from the declared cycle:
 *   weekly   -> 7 days
 *   monthly  -> 30 days
 */

import {
  DiscoveredProvider,
  ProviderEntry,
  ProviderRuntime,
  Sector,
  SectorLoopResult,
} from "./types";

const WEEKLY_MS = 7 * 24 * 60 * 60 * 1000;
const MONTHLY_MS = 30 * 24 * 60 * 60 * 1000;

/** Human-readable cycle length in milliseconds for a token cycle. */
export function cycleDurationMs(cycle: ProviderEntry["tokenCycle"]): number {
  return cycle === "weekly" ? WEEKLY_MS : MONTHLY_MS;
}

/** Build runtime state for a freshly-granted provider. */
function grantProvider(entry: ProviderEntry, now: number): ProviderRuntime {
  const grantedAt = now;
  return {
    entry,
    active: true,
    grantedAt,
    expiresAt: grantedAt + cycleDurationMs(entry.tokenCycle),
    rotations: 0,
    lastEvaluatedAt: now,
  };
}

/** Order providers in a sector: weekly-cycle providers first (they rotate
 * more often, so they are placed early in the rotation), then monthly, each
 * sorted by stars descending so well-maintained providers are activated first. */
export function orderSectorProviders(entries: ProviderEntry[]): ProviderEntry[] {
  return [...entries]
    .filter((e) => e.sector === "coding" || true)
    .sort((a, b) => {
      const cycleRank =
        a.tokenCycle === "weekly" ? 0 : 1;
      const cycleRankB = b.tokenCycle === "weekly" ? 0 : 1;
      if (cycleRank !== cycleRankB) return cycleRank - cycleRankB;
      return b.stars - a.stars;
    });
}

/** Determine whether a provider's current token grant is still valid. */
export function isTokenValid(rt: ProviderRuntime, now: number): boolean {
  return rt.active && rt.expiresAt !== null && rt.expiresAt > now;
}

/**
 * Advance one sector's loop by one tick at `now`.
 *
 * Behavior:
 *  - If no provider is active, grant the first provider in the rotation.
 *  - If the active provider's token has expired, rotate to the next provider
 *    in the rotation that is still granting tokens (freeTier=true). The expired
 *    provider is marked inactive and placed at the end of the rotation so it
 *    is not immediately re-activated.
 *  - If the active provider is still valid, leave it alone.
 *  - Rotation only ever moves forward; a provider re-enters rotation after
 *    the rest of the sector has been exhausted.
 */
export function tickSector(
  sector: Sector,
  providers: ProviderRuntime[],
  now: number,
): SectorLoopResult {
  // Order providers by rotation order (weekly first, then stars).
  const ordered = orderSectorProviders(providers.map((p) => p.entry)).map(
    (entry) => providers.find((p) => p.entry.id === entry.id)!,
  );

  let rotatedIn: SectorLoopResult["rotatedIn"] = [];
  let expired: SectorLoopResult["expired"] = [];
  let active: ProviderRuntime | null = null;
  const healthy: ProviderRuntime[] = [];

  // Find the current active provider.
  const activeIndex = ordered.findIndex((p) => p.active);

  if (activeIndex === -1 || !isTokenValid(ordered[activeIndex], now)) {
    // Need a rotation: move expired/stale active to the tail and grant next.
    let previousId: string | null = null;
    if (activeIndex !== -1) {
      const stale = ordered[activeIndex];
      previousId = stale.entry.id;
      stale.active = false;
      stale.lastEvaluatedAt = now;
      expired.push({ provider: { ...stale } });
    }
    // Find the next provider (after the stale one) that is freeTier.
    for (let i = 0; i < ordered.length; i += 1) {
      const candidate = ordered[(activeIndex + 1 + i) % ordered.length];
      if (candidate.entry.freeTier) {
        candidate.active = true;
        candidate.grantedAt = now;
        candidate.expiresAt = now + cycleDurationMs(candidate.entry.tokenCycle);
        candidate.rotations += 1;
        candidate.lastEvaluatedAt = now;
        active = candidate;
        rotatedIn.push({
          provider: { ...candidate },
          previous: previousId,
        });
        break;
      }
    }
  } else {
    active = ordered[activeIndex];
    healthy.push({ ...active });
  }

  // Mark any other active providers (not the chosen one) as inactive to keep
  // exactly one active provider per sector.
  for (const p of ordered) {
    if (p !== active && p.active) {
      p.active = false;
      p.lastEvaluatedAt = now;
    }
  }

  return { sector, active, rotatedIn, expired, healthy };
}

/**
 * Advance the entire loop state by one tick.
 *
 * `runtimes` is keyed by provider id; the catalog supplies the entries. The
 * function returns the updated runtime map and the per-sector results.
 */
export function tickLoop(
  runtimes: Record<string, ProviderRuntime>,
  sectors: Sector[],
  now: number,
): { runtimes: Record<string, ProviderRuntime>; results: Record<Sector, SectorLoopResult> } {
  const next: Record<string, ProviderRuntime> = {};
  const results: Record<Sector, SectorLoopResult> = {} as Record<
    Sector,
    SectorLoopResult
  >;

  for (const sector of sectors) {
    const sectorRuntimes = Object.values(runtimes).filter(
      (r) => r.entry.sector === sector,
    );
    const result = tickSector(sector, sectorRuntimes, now);
    results[sector] = result;

    // Persist the (possibly mutated) runtimes for this sector.
    for (const r of sectorRuntimes) {
      next[r.entry.id] = { ...r };
    }
  }

  return { runtimes: next, results };
}

/**
 * Merge a discovered provider into the catalog.
 *
 * Returns the new entry with a derived id and whether it is a duplicate.
 */
export function mergeDiscovered(
  discovered: DiscoveredProvider,
  existing: { id: string; fullName: string }[],
): { entry: ProviderEntry; duplicate: boolean } {
  const duplicate = existing.some(
    (e) => e.fullName.toLowerCase() === discovered.fullName.toLowerCase(),
  );
  const entry: ProviderEntry = {
    id: discovered.fullName.toLowerCase().replace(/\//g, "-"),
    name: discovered.fullName.split("/").pop() ?? discovered.fullName,
    fullName: discovered.fullName,
    url: discovered.url,
    source: discovered.source,
    sector: discovered.sector,
    language: discovered.language,
    stars: discovered.stars,
    description: discovered.description,
    license: discovered.license,
    freeTier: discovered.freeTier,
    tokenCycle: discovered.tokenCycle,
  };
  return { entry, duplicate };
}
