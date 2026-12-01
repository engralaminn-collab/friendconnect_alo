# Distributed locking audit & adoption — 2026-12-01

**Subject:** `withDistributedLock` (`src/lib/cache.ts`) and every concurrency-sensitive call site in the repository.
**Method:** repository-wide call-site enumeration, then review of each for (a) double-run risk, (b) lock correctness, (c) failure semantics.

## 1. The primitive itself

- Redis mode: `SET key token NX EX ttl` for acquire; Lua compare-and-delete for release (correct — no deleting someone else's expired lock).
- Memory mode (no `REDIS_URL`): per-process `Map` with expiry — correct semantics for a single process, **no** cross-instance exclusion (documented limitation shared with every memory-cache path).
- `releaseLock` reports local release success too (fixed Cycle 1) — no false "released" claims.
- `withDistributedLock` throws `Distributed lock timeout for <key>` on contention once `waitMs` elapses.

## 2. Call sites (all of them — verified by `grep`)

| # | Site | Pattern under contention | Verdict |
|---|---|---|---|
| 1 | `src/lib/friendship.ts` → `withPairLock` | local promise chain + distributed lock `fc:pair-lock:<a>:<b>` (10s TTL) serializes friend-request transitions per pair | **Correct.** Lock + local chain; work is short; timeout surfaces as 500 which the API maps cleanly |
| 2 | `src/lib/jara-jobs.ts` → `claimNextPendingJob` | distributed lock `fc:jara-job-claim:<types>` (5s) + atomic DB `updateMany … where status='pending'` CAS | **Correct.** Lock is an optimization; CAS is the safety net; crash between lock and CAS falls back to CAS alone; on cache failure the code explicitly falls back to plain CAS |
| 3 | `src/lib/exclusive-task.ts` → `runExclusive` *(new, this audit)* | non-blocking lock (`waitMs: 0`), `{ok:false, reason:'in_progress'}` on contention | **Correct**; see §3 |
| 4 | `src/lib/jara-responder.ts` → `replyAsJaraForMessage` *(now uses #3)* | per-source-message single flight across replicas | **Improved this audit** — see §3 |

Non-lock "claim" patterns that are intentionally lock-free (verified sound):

- **Scheduled messages** (`socket-server.js`): two-phase claim via `updateMany … where status='SENT'` → `DELIVERING`, stale claims (>60s) reclaimed to `SENT`; a cancelled `CANCELLED` row can never be delivered. The DB CAS *is* the lock — adding a distributed lock here would be redundant.
- **SMS webhook dedup** (`sms/webhook/route.ts`): `setNx(claim:<providerMessageId>, '1', ttl)` with intentional fail-open on cache error (compliance prefers a possible re-delivery over a dropped opt-out STOP). Never released — correct for dedup (releasing would re-open the window).
- **Session revocation / TOTP replay**: handled via DB state; Redis TOTP replay cache covered by `redis-multi-instance` CI job.
- **File upload dedup**: content-hash keyed; concurrent identical uploads converge on the same object; no double-write hazard at current scale.
- **Rate limiting**: `rateLimit()` shared counters (Redis when configured) — already cluster-safe.

## 3. Gap found and fixed in this audit

**Finding 5.1 — JARA responder double-reply across replicas.** `replyAsJaraForMessage` had an in-process `inFlight` map and a DB `alreadyAnswered()` check, but two different app replicas receiving the REST (`/api/jara/respond`) and socket triggers for the same message could both pass the check and both persist replies (and both pay for LLM inference).

**Fix (minimal, backward compatible):** new `src/lib/exclusive-task.ts` (`runExclusive`) — a non-blocking single-flight wrapper over `withDistributedLock` with `waitMs: 0`. The responder wraps `reply()` with it; a concurrent trigger on another replica folds to `{ replied: false, reason: 'duplicate' }`, identical to re-triggering after success. In-process behavior is unchanged (the `inFlight` map still dedups same-process triggers cheaply; the lock only engages across replicas). Without Redis, behavior is identical to before (documented memory-cache limit).

**Regression tests:** `tests/unit/exclusive-task.test.ts` (4 tests): value passthrough, concurrent-fold without work duplication, lock reuse after release, release-on-throw. Suite: 77/77 pass.

## 4. Residuals / not done

- Single-process deployments (the default `ecosystem.config.cjs` PM2 setup runs one app process) are covered by the existing `inFlight` map; multi-process/multi-host deployments require `REDIS_URL` for the lock to be cross-instance — now also true automatically for the responder fix.
- No locks were added around the LLM call path duration beyond the 60s TTL; a provider call exceeding 60s opens a small re-entry window, still caught by the post-completion `alreadyAnswered()` check before persistence. A longer-lived lock was considered and rejected (would pin the key during legitimate retries).
- `withDistributedLock` remains a *building block*, not a blanket policy; adding it to call sites that already serialize correctly (scheduled messages, dedup) was explicitly rejected as redundancy, not adopted.
