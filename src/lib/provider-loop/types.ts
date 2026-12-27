/**
 * Provider-loop core types.
 *
 * The loop system keeps every free provider (coding, API, SMS, email, media,
 * infra, agents, discovery) in its own sector. Within a sector, providers are
 * rotated by token cycle: when the active provider's free token expires, the
 * loop automatically opens the next provider that is granting a token.
 *
 * Nothing about the internal providers is exposed outside this project. The
 * only public surface is the unified endpoint (api.alolabs.net), which routes
 * a request to the currently-active provider for the requested sector.
 */

export type Sector =
  | "coding"
  | "api"
  | "sms"
  | "email"
  | "ai-agents"
  | "media"
  | "infra"
  | "discovery";

export const SECTORS: Sector[] = [
  "coding",
  "api",
  "sms",
  "email",
  "ai-agents",
  "media",
  "infra",
  "discovery",
] as const;

export type TokenCycle = "weekly" | "monthly";

/** A single provider entry ingested into the catalog. */
export interface ProviderEntry {
  id: string;
  name: string;
  fullName: string;
  url: string;
  source: string;
  sector: Sector;
  language: string | null;
  stars: number;
  description: string | null;
  license: string | null;
  freeTier: boolean;
  tokenCycle: TokenCycle;
}

/** Runtime state of a provider in the loop. */
export interface ProviderRuntime {
  entry: ProviderEntry;
  /** Whether this provider currently holds a valid free token. */
  active: boolean;
  /** Epoch ms when the current token grant was issued. */
  grantedAt: number | null;
  /** Epoch ms when the current token grant expires. */
  expiresAt: number | null;
  /** Number of times this provider has been rotated in (loop counter). */
  rotations: number;
  /** Last time the loop evaluated this provider. */
  lastEvaluatedAt: number | null;
}

/** Result of a loop tick for a single sector. */
export interface SectorLoopResult {
  sector: Sector;
  active: ProviderRuntime | null;
  /** Providers that were rotated in during this tick. */
  rotatedIn: { provider: ProviderRuntime; previous: string | null }[];
  /** Providers whose token expired during this tick. */
  expired: { provider: ProviderRuntime }[];
  /** Providers still holding a valid token. */
  healthy: ProviderRuntime[];
}

/** The full loop state. */
export interface ProviderLoopState {
  unifiedEndpoint: string;
  updatedAt: number;
  sectors: Record<Sector, SectorLoopResult>;
}

/** A candidate provider discovered by a discovery agent. */
export interface DiscoveredProvider {
  fullName: string;
  url: string;
  sector: Sector;
  language: string | null;
  stars: number;
  description: string | null;
  license: string | null;
  freeTier: boolean;
  tokenCycle: TokenCycle;
  discoveredAt: number;
  source: string;
}

/** Input for seeding the loop from the catalog. */
export interface CatalogData {
  schemaVersion: number;
  generatedAt: string;
  unifiedEndpoint: string;
  note: string;
  sectors: Sector[];
  providers: ProviderEntry[];
}
