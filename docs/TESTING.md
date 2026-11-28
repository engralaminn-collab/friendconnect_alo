# Testing

What each suite covers, how to run it, and what it does **not** prove. Numbers
below are from the last full local run on this branch; see
[Current results](#current-results).

- [Quick reference](#quick-reference)
- [Suites](#suites)
- [What is deliberately not covered](#what-is-deliberately-not-covered)
- [Current results](#current-results)
- [Environment contract](#environment-contract)
- [Adding a test](#adding-a-test)

## Quick reference

```bash
# everything except E2E (needs browsers, see below)
npm run typecheck
npm run lint
npm run schema:check
npm run test:unit        # tests/ai, tests/jara
npm run test:security    # tests/security
NEXTAUTH_SECRET='local-only' NEXTAUTH_URL='http://127.0.0.1:3000' \
  DATABASE_URL='file:./db/build.db' npm run build
npm run test:integration # tests/integration — needs the build above
npm run test:e2e         # Playwright — needs `npx playwright install chromium`
```

`npm test` chains all of the above in that order. Integration tests spawn the
**standalone build** (`node .next/standalone/server.js`), so a stale build is the
most common cause of a confusing integration failure: rebuild first.

## Suites

### `tests/ai/*.test.ts`, `tests/jara/*.test.ts` — unit

Prompt construction, input validation, the Jara governance rules and the
evaluation scenario schema. Pure functions over fixtures; no server, no database.
Run with `tsx --test` because they import TypeScript modules directly.

### `tests/security/*.test.ts`, `tests/security/*.test.cjs` — security regression

One file per finding class, written to fail if the vulnerability returns:

| File | Proves |
| --- | --- |
| `socket-security.test.cjs` | `canInteract`/`isMessageParticipant` matrix: block beats friendship, stale `BLOCKED` rows still deny, default `FRIENDS` refuses strangers, missing profile denies, Jara stays reachable |
| `redis-failure.test.cjs` | the cache/rate-limit layer degrades to memory when Redis is configured but unreachable, and never throws into a request |
| `session-registry.test.cjs` | revoked/expired/ambiguous sessions resolve to `null` rather than inheriting another device's row |
| `upload-security.test.cjs` | magic-byte detection, allow-list enforcement, SVG/script payloads rejected, download headers |
| `file-access.test.ts` | grant model: owner/participant/group/story/profile resolution, expiry, idempotency, public-decision caching, and that the `.cjs` core used by the socket server issues the same grants as the app facade |
| `reply-idor-and-file-grants.test.ts` | `replyToId` IDOR prevention across REST and Socket.IO, SQLite `ON DELETE SET NULL` DDL, file-grant ownership, live revocation on block/unfriend/member-removal/profile-privacy/story-expiry |
| `rest-authz-and-ssrf.test.ts` | centralized REST authorization (`src/lib/authz.ts`), authoritative `Block` table enforcement, schema alignment (`BroadcastMember.broadcastListId`, `Call.receiverId`), SSRF/push-endpoint validation (`src/lib/url-safety.ts`) |
| `auth-session-cache-hardening.test.ts` | 2FA lockout, purpose-bound OTPs without enumeration, `/api/auth/register` & `/api/setup` hardening, short-lived HMAC DB-session-bound WS tokens (`src/lib/ws-token.cjs`), bounded `MemoryCache` & timed-out `ResilientCache.incr`, IP fallback in `write-limit.ts` |
| `jara-governance-hardening.test.ts` | destination-validated AI locality, donor rate-limit 429 enforcement, tool kill-switch & sanitization, Jara admin lockdown, group responder fan-out |
| `ops-and-runtime-hardening.test.ts` | Dockerfiles (`ws-token.cjs`), Caddy/Compose upstream parameterization, WAL-safe chmod-600 backup/restore scripts, upload filename sanitization, scheduled message filtering, WebRTC health 503 reporting |
| `realtime-and-frontend-hardening.test.ts` | WebRTC `/api/webrtc/config` ICE/TURN fetch, `CallView` `onEnd` ref & `call:answer`, `Sidebar` real presence & sign-out disconnect, `ChatView` cursor pagination & in-place reactions, `/api/presence` dual timestamp sync, `socket-server.js` CORS/Redis/presence/call/scheduled-delivery hardening |
| `pr27-audit-closures.test.ts` | Archive #30 (`XTransformPort` absent from both Caddyfiles), Web Push DNS-rebinding pinned `https.Agent` (`createPinnedHttpsAgent`), true streaming file download (`createReadStream` + bounded `validateUploadHeader`, no `readFile()`), live `ai-gateway.ts` private-data locality & opt-in fallback via `aiChat()`, live `ai-identity.ts` authorization & disclosure in `jara-responder.ts` |
| `schema-variants.test.cjs` | the generated MySQL schema stays valid without needing Prisma's engine: no TEXT column is indexed or unique, indexed strings stay bounded, every variant keeps the canonical models and relation names, the migration indexes only bounded columns, and the generator refuses to emit a wide-text indexed column |

### `tests/integration/*.test.cjs` — integration

Each file starts its own server on a free port with its own throwaway SQLite file
and upload directory, then talks to it over HTTP and Socket.IO. Nothing here
touches `DATABASE_URL`, a real mailbox or a real AI provider.

| File | Proves |
| --- | --- |
| `session-api.test.cjs` | NextAuth and legacy login, `/api/me`, session listing/revocation, private upload then download (403 for a stranger, 200 for a message recipient), socket disconnect after revocation, logout; Jara history injection refused; group per-user delete visibility; AI provider isolation |
| `authz-drift.test.cjs` | REST routes import the shared authorization helper instead of re-deriving it, and the helper's answers match the expected matrix for every relationship state |
| `db-runtime.test.cjs` | the SQLite runtime: `Date`/`Boolean` coercion, `$transaction` (callback + array, rollback on throw), `groupBy`/`aggregate`, the full `include` matrix, nested writes with rollback and nested ids surviving a transaction, boot refusal on a half-migrated database, metadata coverage of all 53 models, and relation filters in `where` (`some`/`none`/nested `every`, unknown fields rejected instead of ignored) |
| `db-runtime-correctness.test.cjs` | SQLite ORM relation filter/include correctness, staged interactive `$transaction` isolation, and Prisma 6 native MySQL runtime contract |
| `polls.test.cjs` | poll creation validation (blank/duplicate/too many options, past expiry, non-member), participant-only voting and reads, option-range checks, concurrent votes collapsing to one, expiry closing a poll while preserving its tally |
| `socket-authz.test.cjs` | handshake rejects missing/expired/revoked tokens, event authorization, scoped presence |
| `socket-conversation.test.cjs` | the conversation protocol the chat UI speaks: `message:send` with a `conversationId` is stored **with** that id and delivered to every member, a non-member is refused, `message:react` toggles and broadcasts, `typing:start`/`typing:stop` reach the peer, `message:read` advances `lastReadAt`, and `message:delete` reaches all members |
| `streaming-orphan-backup.test.cjs` | live HTTP streaming downloads (`HEAD`, chunked `GET`, concurrent `206` byte ranges, `416`, `401`/`403` authz), dry-run orphan-file audit (`scripts/audit-orphan-files.mjs`) across all 6 classifications + `--delete` refusal, and isolated WAL-safe SQLite `scripts/backup.sh` + `scripts/restore.sh` round-trip (`chmod 600`, `.env` exclusion, `--dry-run`, full recovery) |
| `friends.test.cjs`, `security.test.cjs` | friend request/accept contract, blocked and unauthorized access paths |

### `tests/e2e/*.spec.ts` — Playwright

Browser-level flows against the standalone build, driven by
`playwright.config.ts` → `e2e/serve.cjs` (which allocates the ports, a temp
SQLite file, a temp upload directory and a non-production secret). The chat spec
registers two users and exchanges a message through the real UI, which is the
only place the client and server halves are exercised together.

## What is deliberately not covered

Stated plainly, because a green suite that overstates itself is worse than a
small honest one:

- **E2E has not been executed in this development environment** (it has passed in
  CI — see the results table). Playwright's
  browser CDN (`cdn.playwright.dev`, `playwright.azureedge.net`), the
  Chrome-for-Testing host and puppeteer's download host are all unreachable here
  and there is no system browser, so `npx playwright install chromium` fails. The
  spec and config are real and CI runs them (`.github/workflows/ci.yml`), but the
  claim "E2E passes" can only be made from CI output. Because a browser-level
  assertion cannot be checked locally, the chat spec asserts against the real UI
  contract (sidebar `new-chat` dialog, `chat-composer-input`, `chat-send`) and
  never against deep links — the app has no URL routing, which is what made the
  first rewrite of that spec unusable.
- **The MySQL path is not exercised by automated tests.** CI validates the
  generated MySQL schema and migration (`prisma validate`,
  `prisma migrate diff --from-empty`) and the drift check, but no test runs the
  app against a live MySQL server. Verification there is a deploy-time activity
  (see [`DEPLOYMENT_AND_RECOVERY.md`](DEPLOYMENT_AND_RECOVERY.md)).
- **WebRTC media is not tested end to end.** Signaling is relayed by the socket
  server and authorization is covered; actual peer-to-peer audio/video across
  NATs depends on TURN and on two real browsers/networks.
- **Real external services are stubbed.** SMTP, S3, web push and AI providers are
  mocked in tests (the session test runs a local mock provider). Provider
  behaviour in production is a configuration task, not a test result.
- **Load and concurrency limits beyond the SQLite writer are untested.** The
  poll test covers concurrent writes on one process; multi-process behaviour
  needs Redis and is documented as a deployment constraint instead.

## Current results

Last full local run on this branch:

| Command | Result |
| --- | --- |
| `npm run env:check` | PASS |
| `npm run typecheck` | 0 errors |
| `npm run lint` | 0 errors (core JS/TS/React safety rules enabled, including `socket-server.js`) |
| `npm run schema:check` | PASS (53 canonical models, 599 columns, variants, metadata, DDL, MySQL migration, drift, parity) |
| `node --check socket-server.js` | PASS |
| `node scripts/check-docker-manifest.mjs` | PASS (2 Dockerfiles verified) |
| `npm run test:unit` | 51/51 pass |
| `npm run test:security` | 151/151 pass |
| `npm run build` | clean standalone build |
| `npm run test:integration` | 63/63 pass |
| `npm run test:e2e` | **not run locally** (no Chromium in sandbox); executed in CI (`.github/workflows/ci.yml`) |

Integration tests need a fresh standalone build; each run logs the additive
migrations it applied, which is expected on a new database file.

## Environment contract

Tests must never point at production. The suites assume:

- `DATABASE_URL=file:…` into a temporary directory (integration tests override it
  per test; they do not read the ambient value);
- `NEXTAUTH_SECRET` set to any non-production value;
- `REDIS_URL=''` (empty, not unset) so the memory path is used deterministically —
  `redis-failure.test.cjs` is the only place a Redis URL is set, and it is an
  unreachable one;
- AI provider variables cleared so no test can reach a real provider;
- `UPLOAD_DIR` inside the temporary directory, removed on teardown.

CI mirrors this in `.github/workflows/ci.yml` with localhost URLs only.

## Adding a test

- Prefer an integration test when the behaviour crosses a boundary (route ↔
  database ↔ socket). It is the only kind here that can catch a broken `include:`
  or an authorization drift.
- Give the test its own database file, port and upload directory; the suites run
  in parallel and share no state.
- Assert the failure mode, not just the happy path: a test for a 403 must also
  show the 200 path for an authorized caller, otherwise a route that always
  denies would pass.
- If a finding is fixed in two places (REST and socket), assert both. Several
  findings in this project were "fixed" on one side only.
- Never reopen a hole to make a test simple. If real authorization gets in the
  way of a fixture (for example direct messages require an accepted friendship),
  make the fixture befriend the users rather than weakening the check.
