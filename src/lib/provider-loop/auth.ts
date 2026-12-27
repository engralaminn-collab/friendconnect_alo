/**
 * Unified endpoint API-key gate.
 *
 * Every capability the rest of the project consumes goes through the single
 * unified endpoint (https://api.alolabs.net) and is authorized by a single
 * project-internal API key. Provider API keys/tokens stay confined to this
 * project: they are never surfaced here, never written to other projects,
 * and never included in responses.
 */

import { NextRequest, NextResponse } from "next/server";

/** Environment variable holding the project-internal unified API key. */
export const UNIFED_API_KEY_ENV = "PROVIDER_LOOP_API_KEY";

/** Default dev key when none is configured (never use in production). */
const DEV_FALLBACK_KEY = "dev-only-provider-loop-key";

/** Extract the API key from the request (Authorization header or ?key=). */
export function extractApiKey(req: NextRequest): string | null {
  const header = req.headers.get("authorization");
  if (header) {
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (m) return m[1].trim();
  }
  const q = req.nextUrl.searchParams.get("key");
  if (q) return q.trim();
  return null;
}

/** Verify the unified API key. */
export function isAuthorized(req: NextRequest): boolean {
  const expected = process.env[UNIFED_API_KEY_ENV] || DEV_FALLBACK_KEY;
  const provided = extractApiKey(req);
  if (!provided) return false;
  // Constant-time-ish comparison.
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/** Standard 401 response for an unauthorized request. */
export function unauthorized(): NextResponse {
  return NextResponse.json(
    { error: "Unauthorized: valid api.alolabs.net API key required." },
    { status: 401 },
  );
}
