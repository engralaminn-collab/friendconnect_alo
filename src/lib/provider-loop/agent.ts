/**
 * The internal agent (bookkeeping / virtual-office team).
 *
 * A single agent holds the bookkeeping for the entire provider loop:
 *
 *  - It owns the in-memory runtime state (which provider is active in each
 *    sector, when its token expires, how many times it has rotated).
 *  - It drives the rotation: on each tick it calls `tickLoop`, which advances
 *    every sector's cycle and automatically opens the next provider when the
 *    current token expires.
 *  - It schedules and runs the discovery agents, merging newly-discovered
 *    providers into the catalog so the loop never runs dry.
 *  - It computes weekly vs monthly token cycles for every provider.
 *  - It exposes everything through the unified endpoint (api.alolabs.net);
 *    internal provider keys/tokens are never surfaced outside this project.
 *
 * This is the "2000 AI employees" brain: every capability the rest of the
 * project needs goes through the agent, which routes to the active provider
 * for the requested sector.
 */

import { CatalogData } from "./types";
import {
  DiscoveredProvider,
  ProviderEntry,
  ProviderLoopState,
  ProviderRuntime,
  Sector,
  SectorLoopResult,
} from "./types";
import {
  cycleDurationMs,
  isTokenValid,
  mergeDiscovered,
  tickLoop,
} from "./rotation";
import {
  deduplicate,
  DiscoveryOptions,
  runDiscovery,
} from "./discovery";

const UNIFED_ENDPOINT = "https://api.alolabs.net";

/**
 * The bookkeeping agent. It holds the loop state and drives rotation and
 * discovery.
 */
export class ProviderLoopAgent {
  private runtimes: Record<string, ProviderRuntime> = {};
  private catalog: ProviderEntry[] = [];
  private lastDiscoveryAt: number | null = null;
  private discoveryInFlight = false;

  constructor(private readonly catalogData: CatalogData) {
    this.loadCatalog(catalogData.providers);
  }

  /** Load (or reload) the catalog, seeding runtime state. */
  loadCatalog(providers: ProviderEntry[]): void {
    this.catalog = [...providers];
    const now = Date.now();
    this.runtimes = {};
    for (const entry of providers) {
      // Seed every provider as active-eligible but not yet granted.
      this.runtimes[entry.id] = {
        entry,
        active: false,
        grantedAt: null,
        expiresAt: null,
        rotations: 0,
        lastEvaluatedAt: null,
      };
    }
    // Perform one immediate tick so every sector has an active provider.
    this.tick(now);
  }

  /** Get the full catalog (provider entries). */
  getCatalog(): ProviderEntry[] {
    return [...this.catalog];
  }

  /** Get all providers in a sector. */
  providersForSector(sector: Sector): ProviderEntry[] {
    return this.catalog.filter((p) => p.sector === sector);
  }

  /** Snapshot the full loop state (safe to expose via the unified endpoint). */
  getState(): ProviderLoopState {
    const results = this.computeSectorResults();
    return {
      unifiedEndpoint: UNIFED_ENDPOINT,
      updatedAt: Date.now(),
      sectors: results,
    };
  }

  /** Compute per-sector loop results from the current runtime state. */
  private computeSectorResults(): Record<Sector, SectorLoopResult> {
    const sectors: Sector[] = [
      "coding",
      "api",
      "sms",
      "email",
      "ai-agents",
      "media",
      "infra",
      "discovery",
    ];
    const results: Record<Sector, SectorLoopResult> = {} as Record<
      Sector,
      SectorLoopResult
    >;
    for (const sector of sectors) {
      const runtimes = Object.values(this.runtimes).filter(
        (r) => r.entry.sector === sector,
      );
      const active = runtimes.find((r) => r.active && isTokenValid(r, Date.now()));
      results[sector] = {
        sector,
        active: active ? { ...active } : null,
        rotatedIn: [],
        expired: [],
        healthy: active ? [{ ...active }] : [],
      };
    }
    return results;
  }

  /**
   * Advance the entire loop by one tick at the given time (default now).
   *
   * This is the heartbeat of the virtual-office team: every sector's cycle
   * is evaluated, expired tokens are rotated out, and the next granting
   * provider is opened automatically.
   */
  tick(now: number = Date.now()): Record<Sector, SectorLoopResult> {
    const { runtimes, results } = tickLoop(
      this.runtimes,
      [
        "coding",
        "api",
        "sms",
        "email",
        "ai-agents",
        "media",
        "infra",
        "discovery",
      ],
      now,
    );
    this.runtimes = runtimes;
    return results;
  }

  /**
   * Run the discovery agents and merge any newly-found providers into the
   * catalog. The discovery agents stay online searching for who is newly
   * handing out free API keys or tokens.
   */
  async runDiscoveryAndMerge(
    options: DiscoveryOptions = {},
  ): Promise<{
    discovered: DiscoveredProvider[];
    added: ProviderEntry[];
    error?: string;
  }> {
    if (this.discoveryInFlight) {
      return { discovered: [], added: [], error: "discovery already running" };
    }
    this.discoveryInFlight = true;
    try {
      const { discovered, error } = await runDiscovery(options);
      const fresh = deduplicate(discovered, this.catalog);
      const added: ProviderEntry[] = [];
      for (const d of fresh) {
        const { entry, duplicate } = mergeDiscovered(d, this.catalog);
        if (!duplicate) {
          this.catalog.push(entry);
          this.runtimes[entry.id] = {
            entry,
            active: false,
            grantedAt: null,
            expiresAt: null,
            rotations: 0,
            lastEvaluatedAt: null,
          };
          added.push(entry);
        }
      }
      this.lastDiscoveryAt = Date.now();
      // Re-tick so newly-discovered providers participate immediately.
      this.tick(Date.now());
      return { discovered: fresh, added, error };
    } finally {
      this.discoveryInFlight = false;
    }
  }

  /**
   * Route a capability request to the active provider for the requested
   * sector. This is the single entry point the rest of the project uses:
   * it never sees raw provider keys, only the unified endpoint's handle.
   */
  resolve(
    sector: Sector,
  ): {
    unifiedEndpoint: string;
    sector: Sector;
    activeProvider: ProviderEntry | null;
    cycle: "weekly" | "monthly" | null;
    refreshAt: number | null;
    message: string;
  } {
    const state = this.computeSectorResults()[sector];
    const active = state.active;
    if (!active) {
      return {
        unifiedEndpoint: UNIFED_ENDPOINT,
        sector,
        activeProvider: null,
        cycle: null,
        refreshAt: null,
        message: `No active provider in sector "${sector}". The loop will open one on the next tick.`,
      };
    }
    return {
      unifiedEndpoint: UNIFED_ENDPOINT,
      sector,
      activeProvider: active.entry,
      cycle: active.entry.tokenCycle,
      refreshAt: active.expiresAt,
      message:
        active.entry.tokenCycle === "weekly"
          ? `Weekly token active via ${active.entry.fullName}. Will rotate on expiry.`
          : `Monthly token active via ${active.entry.fullName}. Will rotate on expiry.`,
    };
  }

  /** Get the last discovery timestamp. */
  getLastDiscoveryAt(): number | null {
    return this.lastDiscoveryAt;
  }

  /** Expose the cycle duration for a provider (weekly vs monthly). */
  cycleDurationFor(entry: ProviderEntry): number {
    return cycleDurationMs(entry.tokenCycle);
  }
}

/** A lazily-initialized singleton agent. */
let singleton: ProviderLoopAgent | null = null;

/** Get (or initialize) the global provider-loop agent. */
export function getProviderLoopAgent(
  catalogData?: CatalogData,
): ProviderLoopAgent {
  if (singleton) return singleton;
  if (!catalogData) {
    throw new Error(
      "Provider loop agent not initialized; call getProviderLoopAgent(catalog) first.",
    );
  }
  singleton = new ProviderLoopAgent(catalogData);
  return singleton;
}
