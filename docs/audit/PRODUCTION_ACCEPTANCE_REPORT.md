# Production acceptance — NOT APPROVED (2026-12-27)

Initial remote `main` SHA: `caa32309bf16d62925a1cac3699dfa128c9d7016`; worktree final SHA: same (changes uncommitted). Actual live SHA at `panel.alolabs.net`: **unknown**. Deployment status: **not attempted**. No access to the authorized server, production database, DNS, reverse proxy, TLS, PM2, Redis, TURN, LiveKit, resource metrics or backups was supplied. No changes to live configuration/data.

## Local isolated acceptance evidence

| Gate | Actual result |
|---|---|
| `npm ci --include=dev --no-audit --no-fund` | PASS with `npm_config_nodedir=/usr/local --prefer-offline` (first attempt failed to fetch Node headers from inaccessible host; system headers used) |
| `npm run schema:check` | PASS; provider parity 53 models/599 columns |
| `npm run lint` / `npm run typecheck` | PASS / PASS after draft fixes |
| `npm run test:unit` | PASS 146/146 (before draft fixes) |
| `npm run test:security` | PASS 184/184 after draft fixes (includes new seed test) |
| `NEXTAUTH_SECRET=<throwaway CI value> DATABASE_URL=file:./prisma/ci.db npm run build` | PASS (build with no secret initially failed as intended) |
| `NEXTAUTH_SECRET=<throwaway CI value> DATABASE_URL=file:./prisma/ci.db npm run test:integration` | PASS 77, skipped 1 / 78; prior run before build failed 16 due missing standalone build |
| `npm run test:e2e` | FAILED to launch 15 Chromium tests: Playwright browser binary not installed; 1 passed, 1 skipped; not reported as green |
| `node --check socket-server.js` | PASS |
| MySQL/Redis/Docker/Coturn/LiveKit workflow jobs | NOT RUN locally; baseline GitHub Actions run 47558254436 SKIPPED these after quality failure |
| Real mobile devices, TURN-relayed call, live push | NOT TESTED |

Do not use a production database to run tests. GitHub CI has **not** run on this worktree. Local integration tests exercise throwaway databases; the 1 skip is not a pass. No backups, restoration or rollback were performed against production. Existing isolated backup/restore integration test passed, which is not evidence that a live backup exists.

## Before release (owner decision and evidence required)

1. Approve target server/tenant and provide authorized infrastructure inspection; confirm `panel.alolabs.net` does not route to an unrelated ALO service.
2. Record deployed SHA, runtime configuration, health/metrics and capacity without printing secrets or private messages.
3. Obtain a verified live backup and perform restoration rehearsal in an isolated environment; document retention and operator.
4. Test additive MySQL migrations against a sanitized production-shaped copy; decide legacy conversation backfill only after data-preservation verification.
5. Run full CI (including browser and service jobs) on an exact immutable release SHA; complete device/call and authz acceptance.
6. Approve deployment explicitly, then verify post-release health and rollback to previous exact SHA with tested database compatibility.

Open blockers: browser binary installation in this sandbox, authorized server access, real devices and owner production approval. No DNS, secrets, production data or deployment were changed.
