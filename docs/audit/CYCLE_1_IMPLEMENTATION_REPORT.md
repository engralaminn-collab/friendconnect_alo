# Cycle 1 — Audit & Implementation Report (2026-12-01)

**Branch:** `arena/ab5255d9-friendconnect-alo` · **Base (`main`):** `896f24fbfbdc27885d44fedb27796e6753ef7f60` · **Cycle 1 commit:** `1a1bebb` (+ `9d4a930` dependency follow-ups)

## What this cycle was

A fresh implementation pass over the P0/P1 findings from the 2026-12-01 full-stack review (30 findings, P0–P3), verified by re-running every gate available in the sandbox. It is not a re-review from scratch; prior findings were each dispositioned (fixed here, already fixed, accepted, or owner-gated).

## Findings dispositioned in this cycle

| # | Finding (from review) | Disposition |
|---|---|---|
| 1 | Per-IP rate buckets collapse to one shared bucket behind untrusted proxies / spoofable XFF everywhere | **FIXED** — new `src/lib/ip-rate-budget.ts`: untrusted `direct` gets a raised-but-bounded shared ceiling (×20), real proxy hops get the base limit; `write-limit.ts` now ignores `x-forwarded-for` unless `TRUST_PROXY=true` and consumes the right-most hop; `/api/auth/login` and `/api/auth/register` use the shared helpers. `clientIp()` itself is unchanged (pinned by `tests/security/pr27-audit-closures.test.ts`). |
| 2 | Per-account credential stuffing not limited (only per-IP) | **FIXED** — `/api/auth/login` now enforces ≤10 recorded failures / 15 min per account identifier (SHA-256-prefixed key, checked without incrementing before verify, incremented only on failure, cleared on success, so a benign 10th attempt never self-locks). |
| 4 | Per-packet socket revalidation joined user+profile on every inbound packet | **FIXED** — `findActiveSessionLean` (Session-only `select`) in `socket-security.cjs`; handshake path unchanged. |
| 5 | `allowEIO3: true` accepts legacy Engine.IO v3 clients (client is socket.io-client 4.8.4) | **FIXED** — disabled; `tests/security/docker-manifest` + socket suites green. |
| 7 | Metrics/health/JARA-diagnostics disclosure to anonymous callers | **FIXED** — `src/lib/metrics-auth.ts` (timing-safe bearer `METRICS_TOKEN` or admin session). `/api/metrics`: 401 for anonymous. `/api/health`: anonymous gets liveness only (`{status, timestamp}`), breakdown needs the credential/admin session. `/api/jara/health`, `/api/jara/renderer/status`, `/api/jara/emergency` (GET): Super Admin only. Integration test updated to assert anonymous 401 + regular-user 403, admin gets honest capability snapshot. |
| 9 | `releaseLock()` reported success in memory-only mode | **FIXED** — best-effort local release + remote; returns `remote \|\| localReleased`; no lock taken locally is now unreleasable. |
| 14 | `.gitignore` over-broad bare `test` / `prompt` | **FIXED** — both removed with a comment explaining why. |
| 16 | Dockerfile claimed two processes run in the image | **FIXED** — comment now states the real model (one process; socket via compose `socket` service / PM2 `friendconnect-socket`); `session-token.cjs` COPY added to `Dockerfile` and `deploy/Dockerfile.app` (caught by `docker-manifest` checker). |
| 17 | Compose started app+socket on shared SQLite with a world-published socket port and no DB health dependency | **FIXED** — `mysql:8.4` service (healthcheck `mysqladmin ping`), `DATABASE_URL` required (documented local-eval fallback), app+socket wait on `condition: service_healthy`, socket port defaults to `127.0.0.1:${SOCKET_BIND_HOST:-127.0.0.1}:3003`, 20× shared-bucket comment corrected. |
| 21 | README/ARCHITECTURE claimed "bundled node-turn" relay (`node-turn` is not a dependency) | **FIXED** — README, ARCHITECTURE, `.env.example`, `ecosystem.config.cjs` (`friendconnect-turn` now starts only with `TURN_ENABLED=true` **and** `node-turn` installed, else a loud warning; Coturn remains the production relay). |
| 22 | `POST`-style scaffold `src/app/api/route.ts` returned `{message:"Hello, world!"}` | **FIXED** — removed; nothing referenced it. |
| 12 | `agent-ctx/` tracked at repo root with absolute paths | **FIXED** — moved to `docs/archive/agent-ctx/` (git mv, content preserved). |
| 23 | 29 environment variables used by code/tests undocumented | **FIXED** — all 110 used vars now documented in `.env.example` (grouped, required vs optional, semantics verified by reading each call site). |
| – | `check-env.mjs` / `db-backend.ts` allowed/tolerated unsupported DB schemes (e.g. postgresql:// silently routed to SQLite) | **FIXED** — unsupported scheme fails fast with actionable error; `db-runtime.js` error message points at the MySQL setup; `CHAT_SERVICE_PORT` removed from env checks. |
| – | SMTP TLS verification disabled (`rejectUnauthorized: false`) | **FIXED** — enforced by default; `SMTP_ALLOW_INVALID_CERTS=true` honoured only when `NODE_ENV≠production` (ignored + logged in production). See also `docs/audit/CYCLE_3_IMPLEMENTATION_REPORT.md`. |
| – | Raw session credential stored at rest (`Session.token` verbatim) | **FIXED** — see Cycle 2 report (work performed in the Cycle 1 commits, documented separately). |
| 13 | `mini-services/chat-service` legacy realtime server | **OWNER-GATED, NOT DELETED** — `docs/audit/LEGACY_INVENTORY.md` and `docs/REMEDIATION_EXECUTION_REPORT_2026-11-28.md` require owner approval. Left in place fail-closed. |

## Verified gates after this cycle (2026-12-01, local sandbox)

| Gate | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | **PASS** (exit 0) |
| Lint | `npm run lint` | **PASS** (exit 0; 0 errors, 20 pre-existing warnings) |
| Unit | `npm run test:unit` | **PASS 60/60** |
| Security | `npm run test:security` | **PASS 171/171** |
| Schema parity | `npm run schema:check` | **PASS** (schema variants, metadata, DDL, migration, provider parity) |
| Integration | `npm run test:integration` (after `npm run build`) | **PASS 66 pass / 0 fail** (67 tests; 1 skipped by design) |
| Production build | `npm run build` (throwaway build-only `NEXTAUTH_SECRET`) | **PASS** (exit 0) |
| Docker build / compose smoke | `docker version` unavailable | **BLOCKED_EXTERNAL** — no Docker CLI/daemon in sandbox; static manifest checked by `scripts/check-docker-manifest.mjs` + `tests/security/docker-manifest.test.cjs` (PASS) and `docker-verify.sh` updated for the new credential gate (not executed here) |
| E2E (Playwright) | `npm run test:e2e` | **BLOCKED_EXTERNAL** — browser download host (cdn.playwright.dev) unreachable from sandbox; CI installs and runs it |

## Honest limits

- Build and integration runs used a throwaway `NEXTAUTH_SECRET`/`NEXTAUTH_URL` supplied via environment; nothing was written to `.env` or any production system.
- The detailed `/api/health` breakdown intentionally changed shape for anonymous callers — monitoring must use `METRICS_TOKEN` (documented) or an admin session.
- Real-device WebRTC/call verification was not possible in this environment (no browsers/devices/networks); this is marked BLOCKED_EXTERNAL, not passed.
