# Pre-PR Validation Report — FriendConnect + Jara (2026-12-01)

**Branch:** `arena/ab5255d9-friendconnect-alo` (active, not merged, not deleted) · **Base/`main` SHA:** `896f24fbfbdc27885d44fedb27796e6753ef7f60` · **Branch tip at report time:** `eb5397d6ba74fc94b60fae82d7de49afb401b595` · **Commits ahead of main:** 11.
> Note on tip SHAs: docs-only commits after this report add one or two commits above `f559630…` (this report and a SHA-recording fix). The **CI-verified code tip is `f559630249a23f16f5419c9fbfa12b92555bb9ae`** (run [#46587873606](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46587873606), all 6 jobs green). Docs-only pushes re-trigger the same workflow; they do not change app behavior.

**PR status: NOT OPENED.** Per the standing directive this report stops before PR creation. No merge, deploy, restart of any live service, production data change, or force-push was performed. Nothing here is deployed anywhere.

---

## 1. Git state (verified, not assumed)

- `git rev-parse origin/main` → `896f24fbfbdc27885d44fedb27796e6753ef7f60` (matches the supplied base note).
- `git rev-parse HEAD` → `eb5397df…` (this report; the code tip under test was `f559630249a23f16f5419c9fbfa12b92555bb9ae`).
- `git rev-list --count origin/main..HEAD` → `11` (the code tip `f559630` was 10 ahead; this report adds one docs commit).
- `git status --porcelain` → clean at `f559630` before this report's docs commit; this report adds `eb5397df…`.
- The work claimed as "5 commits" in earlier notes is stale; the branch now carries 10 commits. Full list in §8.

## 2. GitHub Actions CI — full suite, all six jobs, all green on the final tip

**Final run:** [FriendConnect CI #46587873606](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46587873606) (push event, branch tip `f559630`) — **all 6 jobs `completed success`:**

| Job | Result | What it actually proves |
|---|---|---|
| Install, Prisma, Lint, Typecheck and Build | ✅ success | frozen lockfile install; prisma validate/generate; lint (0 errors, 20 pre-existing warnings); `tsc`; `next build`; integration tests; **Playwright e2e (see §3)**; workflow contains an explicit "Fail the job if end-to-end tests failed" step (`exit 1`) |
| MySQL 8 migration and CRUD | ✅ success | real MySQL 8 service; migration history applied; CRUD/round-trip checks |
| Coturn TURN and LiveKit SFU runtime | ✅ success | Coturn relays; LiveKit SFU boots |
| Redis 7 multi-instance reliability | ✅ success | Socket.IO Redis adapter / rate-limit behavior across two app instances |
| Docker build and container runtime | ✅ success | `docker build` of the repository image; container boots; probes pass |
| Docker Compose topology (MySQL + Redis + app + socket) | ✅ success | see §4 — built from repo Dockerfile, real MySQL 8.4 + Redis 7, migrations applied to an *empty* database, app+socket healthy, anonymous vs bearer health, real register/login, **MySQL persistence across an app restart**, full `down -v` teardown |

### Failures found and fixed in this pass (evidence, not hindsight)

| Run | Job | Root cause | Fix (commit) |
|---|---|---|---|
| [46583730445](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46583730445) | compose-runtime | `docker compose build` aborts: `services.turn.command` requires `TURN_EXTERNAL_IP` (eager interpolation) | throwaway verify `.env` now supplies `TURN_REALM`/`TURN_EXTERNAL_IP` placeholder (`d798e5d`) |
| [46584744988](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46584744988) | compose-runtime | App boot: Prisma Client generated from **sqlite** schema; every MySQL boot died with "URL must start with protocol `file:`" | Dockerfile now generates the **mysql** client in both builder and prod-deps; placeholder `DATABASE_URL` never reaches the build/runtime (`9fadead`) |
| [46586176174](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46586176174) | compose-runtime | `compose-verify.sh` step 4 **exported** `DATABASE_URL=127.0.0.1:3306`; Compose shell-env precedence over `.env` leaked loopback into the app container ("Can't reach database server at `127.0.0.1:3306`") | loopback URL now passed per-command via `env(1)`, never exported (`f559630`) |

After each fix the branch was pushed and CI re-run; the final tip is green. No failure was dismissed as flake. Prior to this pass the branch had never completed a CI run (the push trigger existed only because the session token cannot dispatch workflows; the trigger is temporary and documented in the workflow).

## 3. Playwright E2E — what is and isn't verified

- The suite (`tests/e2e/*.spec.ts`: registration/login, chat send+persist+authorization, contract/Jara-reserved-identity, two-Chromium WebRTC call with fake media devices) **runs inside the quality CI job** (`npx playwright install --with-deps chromium` → `npm run test:e2e`).
- The job **succeeded** on the final tip, and the workflow turns an e2e failure into `exit 1` via the "Fail the job if end-to-end tests failed" step — so e2e cannot have failed in this run. No failure annotations were published and no `playwright-report` artifact was uploaded (upload koşul is `if: failure()`), which is consistent with a pass.
- **Not independently verified:** the raw e2e log and exact pass count. Job logs/artifacts are not downloadable from this sandbox (storage endpoint returns EOF). Claim is therefore limited to: *e2e executed in CI on the final tip and did not fail the job (which hard-fails on e2e failure).*
- E2E uses Chromium fake devices on one host (CI runner), not physical devices or distinct networks; see §6.

## 4. Docker / Compose evidence (requirement: real topology, health, restart, persistence)

`compose-runtime` (job in run #46587873606, green) executes `scripts/compose-verify.sh`, which on a Docker-capable host proves, in order: daemon+compose v2 reachable → throwaway `.env` (never persisted, restored on exit) → `docker compose build app socket` from the repository Dockerfile → mysql 8.4 and redis 7 report **healthy** → `prisma migrate deploy` applies the full migration history to the **empty** MySQL database → `docker compose up -d app socket` → app answers `/api/health`; **anonymous** health is liveness-only, **bearer** health reports `database: ok` and `realtime: ok` → Socket.IO HTTP probe responds → real **registration (201)** and **login** through the HTTP API into MySQL → `docker compose restart app` → app healthy again → **the same user can log in again** (persistence across restart) → `compose down -v` teardown.

This satisfies: MySQL readiness gating, app startup, socket connectivity/health, persistent storage across restart, and real health checks, in the real Compose topology — **inside CI, not in this sandbox** (no Docker daemon available locally). Restart policy (`unless-stopped`) is declared in `docker-compose.yml`; the `restart` behavior above is a manual container restart, not a kill -9/host-reboot drill.

## 5. Gates run in this sandbox

| Gate | Result |
|---|---|
| `npm run typecheck` | PASS (exit 0) |
| `npm run test:security` | PASS **171/171** |
| `npm run test:unit` | PASS **77/77** (incl. 4 new `exclusive-task` tests) |
| `npm run test:e2e` | not runnable here (browser CDN blocked); executed in CI (§3) |
| Docker/compose | not available here; executed in CI (§4) |

**No test was counted as passed merely because it was skipped or unexecuted.** Lint/integration/build evidence comes from the CI quality job (§2), not from a local run.

## 6. Explicitly NOT verified (external blockers)

1. **Two-account tests on separate physical devices and networks** (messaging, auth, session revocation, WebRTC A/V, TURN relay across NATs, reconnects, media permissions): **BLOCKED** — this environment has no devices, no camera/microphone hardware, and no second network path. Closest automated coverage is CI: two-isolated-Chromium WebRTC spec (fake media), e2e chat/authorization specs, Coturn runtime job, Redis multi-instance job. TURN over real symmetric NATs and media quality were not measured.
2. **JARA voice loop live** (Bangla + English ASR/TTS, real LLM inference, 3D avatar render/lip-sync on screen): **BLOCKED** — no Ollama/Whisper/Piper providers, no keys, no camera, no GPU, no display. Covered: integration tests of the provider plumbing with doubles, kill-switch honored on every JARA surface, governance propose/approve authz, Jara identity isolation, honest `browser_fallback`/`unconfigured` reporting rather than fake success; avatar implemented (`JaraHumanAvatar.tsx`, WebGL + ARKit blendshapes + amplitude lip-sync) and unit-tested at the envelope level — **never pixel-verified**.
3. **JARA outgoing avatar video track: NOT implemented.** The UI does not claim one; the avatar is local-render only with labeled fallback. If a remote party must *see* Jara's avatar over WebRTC, that is new work (e.g. `canvas.captureStream()` → `addTrack`), not a fix.
4. **Prisma advisory remediation:** not applied — see §7.
5. **`mini-services/chat-service` deletion:** NOT performed — see §9.
6. **Deployment:** nothing was deployed; production untouched; `.env` untouched; no production data read or modified.

## 7. Prisma dependency vulnerabilities — assessment only (no blind upgrade)

- `npm audit --omit=dev` reports **4 high** advisories, all inside the pinned **Prisma 6.19.3** toolchain (`@prisma/config` → `deepmerge-ts <8.0.0` GHSA-ggr8-5vv4-36mx; `effect ≤3.22.0` GHSA-7589-6fvf-x4pw). Prisma 6.x is capped at 6.19.3, so no 6.x bump clears them; upstream fixes land at **Prisma ≥7.10.1**.
- Risk class: **CLI/config-time** (migrate/deploy/generate paths), not a runtime request-path exploit in the app.
- Prisma 7 is a **major**: driver adapters required, generator switch, client output change, CI re-validation of every schema variant — a migration, not a bump. It was **not** executed. Options are written up in `docs/audit/PRISMA_UPGRADE_ASSESSMENT.md` (Option A = Prisma 7.10.1 migration, approval-gated; Option B = documented acceptance at CLI-time risk; Option C = rejected overrides). **Decision belongs to the owner.**
- The earlier attempt to move `prisma`/`@prisma/client` to `devDependencies` was **reverted**: it broke `npm ci --omit=dev && npx prisma generate` in both Dockerfiles and `scripts/deploy.sh` (`npx prisma migrate deploy`), and `npm audit --omit=dev` reported the same 4 advisories anyway.

## 8. Distributed locking — audit and the one fix that shipped

Full audit: `docs/audit/DISTRIBUTED_LOCKING_AUDIT.md`. Summary:

- `src/lib/friendship.ts` — pair transitions already serialized (`fc:pair-lock:*`) — correct.
- `src/lib/jara-jobs.ts` — claim path uses Redis lock + DB compare-and-swap — correct.
- Scheduled messages use a DB CAS — correct standalone.
- SMS webhook dedup is `setNx`-based, intentionally fail-open — documented, unchanged.
- **Gap found & fixed:** the JARA responder (`src/lib/jara-responder.ts`) had only an in-process `inFlight` map; two replicas could double-reply and double-spend LLM inference. Now the responder single-flights across instances via new `src/lib/exclusive-task.ts` (`runExclusive`, non-blocking `withDistributedLock`) and folds concurrent triggers to `{ replied: false, reason: 'duplicate' }`. Covered by `tests/unit/exclusive-task.test.ts` (4 tests; suite 77/77).
- No other call sites needed changes; no unsafe "improvements" were forced in.

## 9. `mini-services/chat-service` — NOT deleted (owner approval required)

Audit: `docs/audit/CHAT_SERVICE_DELETION_AUDIT.md`. It is a fail-closed legacy prototype (refuses to boot under `NODE_ENV=production`), nothing imports it, CI/compose/PM2/Caddy never build or start it, and port 3003 collides with `socket-server.js`. Deletion **would** orphan `deploy/Dockerfile.chat-service`, `scripts/run-chat-and-verify.sh`, `scripts/supervise-chat.sh`. Per the owner's gate, deletion awaits explicit approval; nothing was removed. One stale comment in `src/lib/webrtc.ts` (signaling "the Socket.IO chat-service") was corrected in this pass — signaling is `socket-server.js`.

## 10. Commits on this branch vs `main` (`896f24f`)

```
eb5397d6b  Pre-PR validation report (this document) + reference fix — docs only
f559630  compose-verify: keep loopback DATABASE_URL out of compose interpolation
9fadead  Dockerfile: generate the MySQL Prisma Client, not SQLite
d798e5d  Cycle 5: CI gate evidence, compose verification, JARA cross-replica single-flight, audits
9769257  CI: run suite on pushes to the PR-candidate branch (no PR required)
f74afa7  CI: workflow_dispatch trigger + compose-runtime job
82aa9ea  Docs: Cycle 3/4 and final delivery reports; JARA avatar status update
e8cf051  ADR 0001 …; rate-limit budget unit tests
c029edf  Cycle 3-4: real-time 3D human avatar renderer; approve-route authz consistency
9d4a930  Security: SMTP TLS verification enforced; sharp/nodemailer/next-auth upgrades
```

(Commit order: oldest → newest from `896f24f`. Cycle numbers in earlier notes were approximate.)

## 11. Implemented vs tested vs deployed vs externally blocked

| Area | Implemented | Tested | Deployed | Blocked externally |
|---|---|---|---|---|
| Session digests, authz, rate limits, JARA governance | ✅ | ✅ unit/integration/security (171/171) + CI | ❌ | — |
| 3D human avatar (local render) | ✅ | ✅ envelope unit tests | ❌ | pixel/GPU verification |
| Outgoing avatar WebRTC video track | ❌ not implemented (UI does not claim it) | — | — | new feature work |
| Cross-replica JARA responder single-flight | ✅ | ✅ unit 77/77 | ❌ | — |
| Docker/Compose topology, migrations, restart persistence | ✅ | ✅ CI #46587873606 compose-runtime + docker-build jobs | ❌ | Docker daemon absent locally (CI is the verifier) |
| Playwright e2e (auth/chat/WebRTC/contract) | ✅ | ✅ via CI quality job (log not downloadable; raw pass count unverified) | ❌ | browsers blocked locally |
| Real-device/network WebRTC + TURN | partial (code shipped) | CI fake-device only | ❌ | devices + separate networks |
| Real JARA LLM/ASR/TTS (Bangla+English) | plumbing ✅ | doubles/integration only | ❌ | provider servers/keys |
| Prisma 7.10.1 upgrade | ❌ intentionally not done | — | — | owner decision |
| `mini-services/chat-service` deletion | ❌ not done | audit done | ❌ | owner approval |

## 12. Remaining blockers / decisions for the owner

1. **Approve or reject Prisma 7.10.1 migration** (Option A) vs documented acceptance of the 4 CLI-time advisories (Option B). No code changed.
2. **Approve or reject `mini-services/chat-service` deletion** (one-command follow-up per the audit; would also remove the orphaned Dockerfile/scripts).
3. **Real-device two-account validation** (separate devices/networks, WebRTC + TURN, media permissions, Bangla voice loop with real providers) — requires hardware and provider keys; I cannot produce this evidence from here.
4. **Temporary CI trigger:** `.github/workflows/ci.yml` runs this suite on pushes to the PR branch (session token cannot dispatch). Remove that branch entry after merge.
5. **Prisma e2e raw log** not retrievable from this sandbox (storage EOF); if byte-level e2e evidence is required, re-run CI from a host with artifact access.
6. **PR not opened.** Awaiting owner approval after this report. On approval: open PR from `arena/ab5255d9-friendconnect-alo`, do not merge until owner or reviewer merges.

**Bottom line:** the branch is CI-green end to end on the final tip (all six jobs), defects found in this pass were root-caused and fixed with regression gates, and the remaining gaps are either owner decisions or hard external blockers — none are hidden by this report.
