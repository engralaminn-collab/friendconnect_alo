# Legacy Code, Secondary Surfaces & Engineering Hygiene Inventory

**Repository:** `engralaminn-collab/friendconnect_alo`
**Branch:** `arena/34533ffd-friendconnect-alo` (PR #27 targeting `main` at `33762e2`)
**Date:** 2026-11-28 UTC

---

## 1. Removed Legacy UI & Unused Helpers (Commit `5220d57`)

PR #27 commit `5220d57` removed **25 unmounted files (-14,460 lines)**. Independent verification against base commit `33762e2` (`git grep` across `src/app/`, `src/components/chat/`, `src/components/jara/`, and `tests/`) confirmed **zero live imports** existed anywhere in the mounted application or test suites.

| Category | Removed Files | Verification on `main` (`33762e2`) | Product Impact & Notes |
|---|---|---|---|
| Legacy `fc/` UI shell (19 files) | `src/components/fc/{admin/AdminView,ai/AIPanel,auth/AuthFlow,broadcasts/BroadcastsView,calls/CallOverlay,calls/CallsView,calls/GroupCallView,chat/ChatView,friends/FriendsView,groups/GroupsView,home/HomeView,notifications/NotificationsView,profile/ProfileView,settings/SettingsView,shell/nav,stories/StoriesBar,stories/StoryViewer,ui,use-socket}.tsx` | 0 imports in `src/app/`, `src/components/chat/`, `src/components/jara/`, or `tests/`. `tests/e2e/02-chat.spec.ts:27` and `tests/e2e/support.ts:131` already noted `AuthFlow.tsx` was never mounted. | Active UI is `src/app/page.tsx` + `src/components/chat/*` + `src/components/jara/*`. **Group calling note:** Backend routes `/api/calls/group` (`src/app/api/calls/group/route.ts`) and `/api/livekit/token` (`src/app/api/livekit/token/route.ts`) remain **present, active, and hardened** with centralized `canSendMessage()` authz. Only the unmounted legacy `src/components/fc/calls/GroupCallView.tsx` (139 lines) was removed; wiring a group-call component into the active `src/components/chat/` shell remains a future UI task once LiveKit credentials are provisioned (historical reference remains at `33762e2`). |
| Legacy hooks (4 files) | `src/hooks/{use-auth,use-notifications,use-socket}.tsx`, `src/hooks/useE2EE.ts` | 0 imports outside `src/components/fc/`. | Replaced by NextAuth `useSession()`, `src/lib/socket.ts`, and state inside `src/app/page.tsx`. |
| Unused client libraries (2 files) | `src/lib/store.ts`, `src/lib/e2ee.ts` | 0 imports outside `src/components/fc/`. | E2EE was never wired into message delivery (`docs/e2ee-design.md`). Key-exchange endpoints `/api/me/public-key` and `/api/users/[id]/public-key` remain intact in `src/app/api/` for future E2EE work, with no false E2EE claim in the UI or README. |

---

## 2. Remaining Legacy / Secondary Surfaces (Intentionally Retained Pending Owner Decision)

| Path | Role / Status | Risk & Recommendation |
|---|---|---|
| `mini-services/chat-service/index.ts` | Legacy secondary realtime prototype; fails closed in production and refuses missing/default `NEXTAUTH_SECRET` (`lines 33–51`). | Keep fail-closed guard until owner approves deletion; authoritative server is `socket-server.js`. |
| `docs/archive/arena-backend-candidate/` | Archived historical Express candidate backend (not deployed, not imported). | Historical archive only; retain for provenance or remove only with owner sign-off. |
| `src/app/api/me/public-key/route.ts` & `src/app/api/users/[id]/public-key/route.ts` | Public-key storage/lookup API routes for planned E2EE (`docs/e2ee-design.md`). | Authenticated endpoints; harmless to keep while E2EE remains planned, provided no UI claims active E2EE. |
| `src/app/api/calls/group/route.ts` & `src/app/api/livekit/token/route.ts` | Active LiveKit group-calling backend APIs (`canSendMessage` authz enforced; conditional on `LIVEKIT_URL` / `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`). | Active backend capability; no LiveKit server was provisioned or exercised in CI. |
| `src/lib/db.ts` / `db as any` casts (162 occurrences across `src/`) | Dynamic Prisma/SQLite dual-runtime facade casts remain across route handlers and libraries. | Honest TypeScript hygiene debt; do not silence with `ignoreBuildErrors`. Replace incrementally with typed model delegates once MySQL/SQLite delegate types are unified. |
| `Caddyfile` vs `Caddyfile.production` | `Caddyfile` is local/preview `:81`; `Caddyfile.production` is TLS production template (`{$APP_DOMAIN:panel.alolabs.net}`). Both had `XTransformPort` removed in PR #27 audit closure. | Live production reverse-proxy configuration on any host is `NOT_INDEPENDENTLY_VERIFIED` and requires explicit owner approval before any change. Do **not** route FriendConnect into `learn.alolabs.net` (ALO Learning Journey). |
| `docker-compose.yml` vs `deploy/docker-compose.yml` | Root compose runs SQLite + Redis + Socket + Coturn + Caddy; `deploy/docker-compose.yml` runs MySQL 8 + Redis + Coturn + Mailpit + Socket + App. | App image & MySQL 8 migrations verified in CI; Coturn container runtime and full multi-service compose stack remain `NOT_INDEPENDENTLY_VERIFIED`. |

---

## 3. Toolchain, Lint & Dependency Alignment

| Dimension | Verified State | Notes |
|---|---|---|
| Node.js | `.nvmrc` = `22.23.4`; `.github/workflows/ci.yml` = `22.23.4`; local sandbox = `v22.22.3` | `.nvmrc` added in PR #27 audit closure so local developers and CI share the same Node 22 pin. |
| Package manager | `npm@10.9.9` (`package.json` `packageManager`, `package-lock.json` only) | No Bun/Yarn/pnpm lockfile conflicts. |
| Core runtime pins | `next@16.4.6`, `react@19.3.1`, `react-dom@19.3.1`, `socket.io@4.8.4`, `prisma@6.19.3`, `@prisma/client@6.19.3` | Preserved intact; incompatible Prisma 7 adapters (`@prisma/adapter-better-sqlite3`, `@prisma/adapter-mariadb`) and 17 unused packages removed earlier in PR #27. |
| ESLint (`eslint.config.mjs`) | ESLint 9 flat config; `socket-server.js` **removed from `ignores`** and actively linted (0 errors). | `scripts/**/*.mjs` also linted; CJS test/helper scripts (`*.cjs`) remain in `ignores` alongside generated/build directories. |
| TypeScript (`tsconfig.json`) | `strict: true`, `noImplicitAny: true`, `next.config.ts` build-time typecheck enabled (`0` errors). | 162 `db as any` casts remain in `src/` and are tracked explicitly above rather than hidden. |
| Orphan-file audit | `npm run files:audit` (`scripts/audit-orphan-files.mjs`) | Strictly read-only dry-run across all 15 URL/file-bearing schema models; refuses `--delete` / `--prune` with exit code `2`. |
