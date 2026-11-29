# Full-Stack Deep Audit Remediation Report (2026-11-28)

This document summarizes the P0–P2 security, database, realtime, frontend, and operations remediation completed on branch `arena/34533ffd-friendconnect-alo`.

## Summary of Remediations

### 1. Authorization, Data Isolation & File-Access Lifecycle (P0)
- **Reply-target IDOR**: Validated `replyToId` scope across REST messaging routes and `socket-server.js` so replies cannot reference messages from unauthorized conversations, DMs, or groups; regenerated SQLite DDL (`src/lib/sqlite-ddl.cjs`) with `ON DELETE SET NULL`.
- **File-grant ownership & revocation**: Enforced file ownership on story/attachment grants and wired live `FileAccess` grant revocation across block, unfriend, group member removal, profile visibility changes, and expired story cleanup (`src/lib/file-access.{cjs,ts}`, `src/lib/story-sweep.cjs`, REST routes).
- **Centralized REST authorization & SSRF protection**: Added `src/lib/authz.ts` and `src/lib/url-safety.ts`; replaced ad-hoc block/friendship checks with authoritative `Block` table checks across 19 REST endpoints, fixed `BroadcastMember.broadcastListId` / `Call.receiverId` schema mismatches, and validated push subscription endpoints against SSRF/hijacking (`src/lib/push.ts`).

### 2. Authentication, Sessions, WebSocket Tokens & Cache Resilience (P0)
- **Short-lived HMAC WS tokens**: Introduced `src/lib/ws-token.cjs` issuing 5-minute HMAC-signed, DB-session-bound tokens (`fcws.<payload>.<sig>`) verified by `socket-server.js` while refusing replay against REST API cookie auth.
- **2FA & OTP hardening**: Added 15-minute 2FA failure lockout (`src/lib/two-factor.ts`), purpose-bound OTPs without account enumeration (`src/lib/one-time-code.ts`), hardened `/api/auth/register` and `/api/setup`, and added IP fallback in `src/lib/write-limit.ts`.
- **Cache safety**: Bounded `MemoryCache` with LRU eviction and added Redis timeouts to `ResilientCache.incr` (`src/lib/cache.ts`).

### 3. Jara AI Governance & Provider Safety (P0)
- **Destination-validated locality**: Hardened `src/lib/ai-gateway.ts` to validate resolved destination hosts instead of trusting provider labels.
- **Rate limits, kill switches & admin lockdown**: Fixed `POST /api/jara/donors` 429 check, enforced kill switches, per-user rate limits, and sanitized error responses in `src/lib/jara-tools.ts` and `/api/jara/tools/run`, locked down `src/lib/jara-admin.ts`, and fixed group fan-out & indexed dedupe in `src/lib/jara-responder.ts`.

### 4. Database Runtime & Prisma 6 Alignment (P0)
- **Unified Prisma 6 client**: Removed incompatible Prisma 7 adapters (`@prisma/adapter-better-sqlite3`, `@prisma/adapter-mariadb`) and aligned `src/lib/db-runtime.js`, `src/lib/db-backend.ts`, and `scripts/mysql-verify.sh` on native Prisma 6 `PrismaClient`.
- **SQLite ORM correctness**: Fixed `loadIncludes`, `pushFilter`, `runFind`, and interactive `$transaction` rollback/isolation staging in `src/lib/db-runtime.js`.

### 5. Operations, Deployment, Backups & Upload Safety (P0/P1)
- **Docker & reverse proxy**: Added `src/lib/ws-token.cjs` to `Dockerfile`, `deploy/Dockerfile.app`, and `scripts/docker-verify.sh`; parameterized upstreams in `docker-compose.yml` and `Caddyfile.production`; added `APP_INTERNAL_URL` and `Permissions-Policy`.
- **Backup & restore hardening**: Rewrote `scripts/backup.sh` and `scripts/restore.sh` for WAL-safe SQLite `.backup`, `MYSQL_PWD` (no CLI password leak), `umask 077` / `chmod 600` archives, opt-in `.env` inclusion, and `--dry-run`.
- **Uploads, scheduled messages & WebRTC health**: Fixed `downloadHeaders()` regex in `src/lib/upload-security.cjs`; excluded `CANCELLED` and future scheduled messages from `/api/messages` and `/api/groups/[id]/messages`; fixed `/api/webrtc/health` to return HTTP 503 when signaling/STUN fail.

### 6. Active Frontend UX & Realtime Server Hardening (P1)
- **WebRTC & Calls**: Wired `WebRTCManager.start()` (`src/lib/webrtc.ts`) to fetch runtime ICE/TURN config from `/api/webrtc/config` with STUN fallback; moved `onEnd` to a ref in `CallView.tsx` and memoized `handleEndCall` in `src/app/page.tsx` so re-renders never tear down calls; removed premature empty `call:accepted` emit and handled `call:answer` SDP cleanly on both client and `socket-server.js`.
- **Presence, Chat & Sign-out**: Wired live socket `onlineIds` into `Sidebar.tsx` (removing hardcoded `online` dots), called `disconnectSocket()` on sign-out and unauthenticated state, added cursor pagination (`?before=<id>`) and in-place reaction toggles to `ChatView.tsx`, and synced `User.lastSeenAt` + `Profile.lastSeen` across `/api/presence` and `socket-server.js`.
- **`socket-server.js` reliability**: Denied production wildcard CORS reflection when `APP_ORIGIN`/`NEXTAUTH_URL` are unset, attached Redis error handlers to `pub`/`sub`/`rateRedis`, replaced O(F²) presence rebuilds with O(F) batched deltas, implemented `presence:heartbeat`, validated `message:edit`, enforced block checks on typing relays and scheduled delivery, deduplicated `call:reject`, cleared `inCall` on call expiry, and made `runJobs()` atomically claim scheduled messages across 1:1, conversation, and group targets.

### 7. Codebase Hygiene, Toolchain & Dependencies (P1/P2)
- Removed the unmounted legacy `src/components/fc/` tree, dead hooks (`use-auth`, `use-notifications`, `use-socket`, `useE2EE`), and unused `store.ts`/`e2ee.ts` (-14,460 lines).
- Removed 19 unused production packages (including incompatible Prisma 7 adapters) while preserving all CI-locked runtime versions (`next@16.4.6`, `react@19.3.1`, `socket.io@4.8.4`, `prisma@6.19.3`), moved `@types/bcryptjs` to `devDependencies`, and renamed the package to `friendconnect`.
- Re-enabled core JS/TS/React safety rules in `eslint.config.mjs` (0 errors), aligned `deploy/.env.example`, and hardened `scripts/dev-all.cjs`.

### 8. Independent PR #27 Audit Closures (2026-11-28)
- **Archive #30 Caddy proxy bypass**: Removed `localhost:{query.XTransformPort}` arbitrary-port proxying from root `Caddyfile` and removed the dead `@realtime query XTransformPort=3003` matcher from `Caddyfile.production`, leaving explicit `/socket.io*` as the sole external Socket.IO route.
- **Web Push DNS-rebinding TOCTOU**: Added `createPinnedHttpsAgent()` in `src/lib/url-safety.ts` and passed `{ agent: pinnedAgent, timeout: 10_000, TTL: 60 }` with `finally { pinnedAgent?.destroy() }` in `src/lib/push.ts`.
- **True streaming file downloads (Matrix #27)**: Added bounded 64 KB `validateUploadHeader()` in `src/lib/upload-security.cjs` and refactored `src/app/api/files/[id]/route.ts` to authorize (`401`/`403`) before disk I/O, stream via `fs.createReadStream()` + backpressure-aware Web `ReadableStream` with client-abort FD cleanup (`req.signal` / `cancel()`), and serve `HEAD`, `GET`, `206 Partial Content`, and `416`.
- **Dry-run orphan-file lifecycle audit (Matrix #26)**: Created read-only `scripts/audit-orphan-files.mjs` (`npm run files:audit`) auditing all 15 URL/file-bearing schema models across `active`, `shared`, `retained`, `temporary`, `orphan_candidate`, and `missing_on_disk`, refusing destructive flags (`--delete`/`--prune`) with exit code 2.
- **Live Jara gateway & identity integration (Phases A & B)**: Wired `src/lib/ai-gateway.ts` into `src/lib/ai.ts` (`aiChat` / `aiChatWithMetadata`) and wired `src/lib/ai-identity.ts` (`authorize`, `publicAIIdentity`, `MODE_DEFAULT_SCOPES`, `db.block`) into `src/lib/jara-responder.ts`.
- **Crosswalk, legacy inventory & hygiene**: Added `docs/audit/FINDINGS_CROSSWALK.md` (preserving both 30-item lists verbatim, incl. Archive #22 & #30), `docs/audit/LEGACY_INVENTORY.md`, `.nvmrc` (`22.23.4`), enabled ESLint coverage on `socket-server.js`, and added regression + live integration tests (`tests/security/pr27-audit-closures.test.ts`, `tests/integration/streaming-orphan-backup.test.cjs`).

## Local Verification Summary

| Check | Result |
| --- | --- |
| `npm run env:check` | PASS |
| `npm run schema:check` | PASS (53 models, 599 columns, 0 drift, parity PASS) |
| `node --check socket-server.js` | PASS |
| `node scripts/check-docker-manifest.mjs` | PASS (2 Dockerfiles) |
| `npm run lint` | PASS (0 errors, incl. `socket-server.js`) |
| `npm run typecheck` | PASS (0 errors) |
| `npm run test:unit` | PASS (51/51) |
| `npm run test:security` | PASS (151/151) |
| `npm run build` | PASS (standalone build) |
| `npm run test:integration` | PASS (63/63) |
