# Legacy `mini-services/chat-service` — deletion audit (2026-12-01)

**Question:** is it safe to delete `mini-services/chat-service`, and what breaks if it goes?
**Decision:** **NOT deleted.** Nothing in the audit below shows a *hard* dependency, but the
repository convention (`docs/audit/LEGACY_INVENTORY.md`) and the owner's earlier instruction
require **explicit owner approval** before deletion. This document is the audit the owner asked
for; deletion is a one-command follow-up once approved.

## What it is

A 2024-era Socket.IO prototype (`index.ts`) that trusts an HMAC token format that
`/api/auth/ws-token` no longer issues, broadcasts presence/conversation traffic without block or
visibility checks, and hard-fails (`process.exit(1)`) under `NODE_ENV=production` unless
`ALLOW_LEGACY_CHAT_SERVICE=true`. It also pins a stale `bun.lock` workflow. It is **not** the
realtime server used by the app — `socket-server.js` is (authoritative, session-revalidated,
authorization-checked via `src/lib/socket-security.cjs`).

## Dependency / route / deployment / compatibility audit

| Surface | Reference | Breaks if deleted? |
|---|---|---|
| App imports (`src/**`, `tests/**`, `e2e/**`) | **none** | No |
| API routes | **none** | No |
| Root `docker-compose.yml`, Caddyfiles, `ecosystem.config.cjs` (PM2), `.github/workflows/ci.yml` | **none** | No (CI never builds or starts it) |
| `deploy/docker-compose.yml` | comment only — the service was already removed from the deploy stack ("the authoritative server is `socket-server.js`") | No |
| `deploy/Dockerfile.chat-service` | builds a bun image from it (oven/bun:1.3, `bunx prisma generate`) | **Yes — this Dockerfile becomes invalid** and should be deleted in the same change (it is not referenced by any compose service) |
| `scripts/run-chat-and-verify.sh`, `scripts/supervise-chat.sh` | manual dev convenience scripts for running the legacy service | They would fail with "chat-service not found" (safe, loud failure); update or drop them in the same change |
| `.zscripts/mini-services-*.sh` (build/install/start) | generic batch scripts that discover `mini-services/*/package.json` with bun | They would simply skip/no-op; cosmetic |
| `mini-services/chat-service/bun.lock` | stale lockfile referenced by supervise-chat.sh comment | Removed with the directory |
| `src/lib/webrtc.ts` | stale comment claiming signaling uses "the Socket.IO chat-service" — **fixed in this change**; actual clients talk to `socket-server.js` | Already corrected |
| Docs (`REMEDIATION_EXECUTION_REPORT_2026-11-28.md`, `LEGACY_INVENTORY.md`, `index.ts` self-description) | historical + guard text | Docs updated in the deletion change if approved |

Port compatibility: it binds **3003**, the same port as `socket-server.js`; starting both would
collide. Nothing in CI/compose starts it.

## Recommended deletion plan (once you approve)

1. `git rm -r mini-services/chat-service deploy/Dockerfile.chat-service scripts/run-chat-and-verify.sh scripts/supervise-chat.sh`
2. Update `.zscripts/mini-services-*.sh` references (or leave them — they no-op) and scrub
   `LEGACY_INVENTORY.md` / `REMEDIATION_EXECUTION_REPORT_2026-11-28.md` to "deleted in commit <sha>".
3. Re-run the full gates; no behavior can change in the app itself (nothing imports it).

## Risk of keeping it (as-is, fail-closed)

No runtime path starts it; production refuses to boot it; a determined operator could still set
`ALLOW_LEGACY_CHAT_SERVICE=true` — that is the only residual risk, mitigated by the loud refusal
and by this audit.
