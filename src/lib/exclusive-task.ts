/**
 * Cross-instance single-flight primitive built on the shared cache.
 *
 * Why this exists separately from `withDistributedLock`: callers of a
 * single-flight often want "run at most once concurrently" semantics, not a
 * blocking wait — a second caller arriving while the first holds the lock
 * should fold to "already in progress" immediately instead of queueing behind
 * a 45–60s LLM call.
 *
 * Guarantees, per call:
 * - at most one caller (per cache backend) runs `work` for a given key;
 * - concurrent callers get `{ ok: false, reason: 'in_progress' }` without
 *   running `work`;
 * - the lock is always released (best effort) after `work` settles;
 * - non-timeout cache errors propagate to the caller.
 *
 * Multi-instance: with Redis configured, exclusion is cluster-wide. Without
 * Redis the lock is per-process (same semantics as the rest of the codebase's
 * memory-cache fallback paths).
 */
import { withDistributedLock } from '@/lib/cache'

export type ExclusiveTaskResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'in_progress' }

const LOCK_TIMEOUT_MARKER = 'Distributed lock timeout'

export async function runExclusive<T>(
  key: string,
  ttlSeconds: number,
  work: () => Promise<T>,
): Promise<ExclusiveTaskResult<T>> {
  try {
    const value = await withDistributedLock(key, ttlSeconds, work, {
      waitMs: 0,
      retryDelayMs: 10,
    })
    return { ok: true, value }
  } catch (err) {
    if (err instanceof Error && err.message.includes(LOCK_TIMEOUT_MARKER)) {
      return { ok: false, reason: 'in_progress' }
    }
    throw err
  }
}
