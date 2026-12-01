# Cycle 8 — Secure AI Engineering + JARA Live-Call Implementation Report

**Date:** 2026-12-02 · **Branch:** `arena/ab5255d9-friendconnect-alo` · **Status:** implemented, locally verified, CI-verified where possible. **PR #28 NOT merged. Production NOT deployed or touched.**
**Directive followed:** build the product, not another report. This document is the evidence record, written after the code.

---

## 0. Verification summary (actual, reproducible)

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | ✅ clean (whole project) |
| `npx eslint` new/changed files | ✅ 0 errors |
| `npm run test:unit` | ✅ **93/93 pass** |
| `npm run test:security` | ✅ **179/179 pass** (incl. 11 new `jara-voice-turn` tests) |
| `npm run build` (CI-equivalent env: `DATABASE_URL=file:./prisma/ci.db`, CI-only NEXTAUTH_SECRET) | ✅ **exit 0** — compiles, types, page-data collection, standalone trace |
| Preview browser verification (`scripts/secdept-preview-verify.mjs` vs dev server :3100) | ✅ `docs/audit/evidence/POC_BROWSER_VERIFICATION_2026-12-02.json` — HTTP checks PASS (status, HTML, title, nosniff, referrer-policy, DENY+frame-ancestors), 1 warning (`/api/health` 503 — no DB in sandbox), browser tier SKIPPED (chromium not installed here) |
| Rollback drill (`scripts/secdept-rollback-verify.sh`) | ✅ HEAD and `ff9847a^..3ee64a4` both revert cleanly in a disposable worktree. **Drill caught a real issue: `ff9847a` alone does NOT revert cleanly (conflict with follow-up docs commit) — documented; revert the pair.** |
| `npm run test:integration` (new jara-voice-turn test) | ✅ 68 pass + 1 pre-existing skip (exit 0) — includes the new `jara-voice-turn.test.cjs`: 401 unauth / 403 non-member / 400 malformed + missing audio / 503 `configured:false` (no fabricated transcript) / 200 calls-status probe |
| `npx tsx --test tests/jara/jara-live-sweep.test.ts` | ✅ 8/8 |
| Production build without env | ❌ fails on missing `NEXTAUTH_SECRET` — pre-existing, expected; CI provides a CI-only value |

## 1. What was implemented (and where)

### 1.1 JARA — hands-free voice turns in group calls (THE headline gap this cycle)
**Before:** "Ask Jara" typed text only; JARA heard nothing; no VAD, no EOT, no barge-in anywhere.
**After (code-complete, provider-dependent at runtime):**

- `src/lib/jara-vad.ts` (NEW): frame energy VAD — onset hysteresis (3 frames), hangover EOT after 800 ms of trailing silence, `minSpeechMs` 250 ms, forced boundary at 30 s so a stuck gate cannot block forever. Pure, unit-tested (idle→onset→speech→EOT, chirp rejection, forced max).
- `src/lib/jara-voice-turn.ts` (NEW): turn controller — barge-in arbitration (≥4 human-speech frames during JARA playback emits `barge_in`), duplicate/short-transcript rejection window (4 s), `normalizeLanguageHint` (bn/bn-BD/en/… → `bn|en`), `splitSentencesForSpeech` (English + Bangla danda `।` splitting, 220-char chunk cap) for incremental synthesis.
- `src/lib/jara-expression.ts` (NEW): deterministic bilingual (Bangla+English) emotion inference (7 classes, intensity-bounded), ARKit-style brow/mouth/cheek offsets, bounded gaze drift. Honest: keyword heuristic, not "emotion understanding".
- `src/components/jara/JaraHumanAvatar.tsx`: emotion face layer + gaze drift wired into the existing WebGL renderer (additive; fallback unchanged).
- `src/components/chat/JaraCallStage.tsx` (MAJOR): "Ears" toggle (Listening/Ears off, `aria-pressed`); builds a **silent** mixdown graph of remote room audio (analyser + `MediaStreamDestination`, never `ctx.destination`); per-frame VAD; MediaRecorder captures each utterance → `POST /api/jara/voice-turn` → transcript injected into the ordinary messages pipeline as `Jara, <text>` (governed responder, mention detection, single-flight lock, socket fan-out — zero duplicate response paths); voice reply synthesis now **sentence-chunked** (first audio sooner; barge-in breaks between chunks); barge-in stops JARA playback immediately; per-device "Ears off" always available; **mid-session Super Admin kill switch polling** (`/api/jara/calls-status`, 10 s) disconnects JARA immediately when calls are disabled — token issuance was never sufficient.
- `src/app/api/jara/calls-status/route.ts` (NEW): authenticated capability probe (calls/voice/kill-switch booleans).
- `src/app/api/jara/voice-turn/route.ts` (NEW): authenticated, membership-gated, kill-switched, rate-limited (40/min), 10 MB turn cap, private data class, in-process metrics. Transcribes only — never fabricates text; 503 `{configured:false}` when no server ASR.
- `src/lib/jara-media-publisher.ts`: `listen` (autoSubscribe) + `onRemoteAudioTrack` hook — remote audio captured silently for ASR, never routed to speakers (no echo).
- `src/lib/livekit-jara-token.ts` + `/api/livekit/jara-participant`: JARA token now carries `canSubscribe` **only** via explicit `canListen: true` — minted by the audited participant route with an immutable audit record (`jara.calls.token_minted`, full grant detail). **Single-publisher TOCTOU race closed**: list+mint now runs inside a Redis-backed distributed lease (`fc:jara-publish:<room>`, 15 s TTL); lock fallback is audited. Audit log records the `canListen` grant — this is the audited mechanism the previous token comment required.
- **Mid-call "Ears" toggle now actually works**: `JaraPublisherHandle.setListen(on)` subscribes/unsubscribes remote audio on the live room without re-creating the publisher; audio published later is auto-subscribed while listening is enabled (local participant excluded); the publish effect no longer re-runs on `earsOn` (publish-time `listen` read from a ref).
- **Kill switch now terminates EXISTING JARA publishing sessions server-side**: `src/lib/jara-live-sweep.ts` — when any config apply flips `isEnabled` or `callsEnabled` true→false (both apply paths: `applyJaraConfigPatch` and the proposal approve route), the server reaches into LiveKit (`fc-*` rooms) and REMOVES the JARA participant immediately (fail-safe: never throws; every outcome audited as `calls_kill_switch_sweep`; `livekit_unconfigured` reported honestly). Pure transition detector exported + 8 unit tests. This closes the 1h-token-TTL window that mint-time checks and client polling cannot close.
- Data-channel publish remains **never** granted.

### 1.2 Private 1:1 JARA call path — investigated & documented reality
Findings: private calls use raw WebRTC signaling; calls **to JARA** are already routed (by the existing UI) into `JaraVoiceCall` — a full-duplex governed voice session (`/api/jara/call`, SSE streaming tokens, `interrupt`, vision, server-STT push-to-talk + browser interim, metrics). This cycle did not duplicate that path. Server STT/TTS for it now flow through the SAME canonical adapters as everything else.

### 1.2b Voice engine consolidation (was: two overlapping modules)
`src/lib/jara-voice-providers.ts` is now the canonical engine (endpoint alias resolution, privacy gate, HTTP behaviour, plain-text whisper.cpp tolerance). `src/lib/jara-voice.ts` is a thin non-throwing compatibility facade preserving the legacy `{ ok, httpStatus }` contract used by the health/status routes and existing tests — all audio flows share ONE privacy gate: external endpoints require `AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true`; the managed OpenAI audio API requires `JARA_VOICE_USE_OPENAI=true` + `OPENAI_API_KEY` + NO custom endpoint. `.env.example` documents the resolution order. `sttModel`/`ttsModel` remain informational. Resolved: the previous duplication is gone; both call sites agree.

### 1.3 Secure AI Engineering Department — hardened for real work
- `scripts/secdept-preview-verify.mjs` (NEW) + `npm run secdept:preview-verify`: two-tier verification — Tier 1 HTTP (status, HTML, `<title>`, `x-content-type-options`, `referrer-policy`, `DENY` + `frame-ancestors`, health as visible warning) and Tier 2 real Playwright chromium (desktop 1440×900 + mobile 390×844, console errors, failed/4xx/5xx requests, horizontal-overflow guard, screenshots) — **or an explicit SKIP with reason, never a silent pass**. Emits evidence JSON (`docs/audit/evidence/POC_BROWSER_VERIFICATION_2026-12-02.json`). Exit 1 blocks release on any failing check.
- `scripts/secdept-rollback-verify.sh` (NEW) + `npm run secdept:rollback-verify`: proves a revert applies cleanly **in a disposable worktree** before anyone relies on it (it already caught that `ff9847a` alone conflicts; the feature pair reverts cleanly — 17 files, exact reverse diff). Working tree, branch, remotes untouched.
- Registry env seed (`SECDEPT_AGENTS_JSON`): registrations survive restarts without a schema change; invalid entries skipped loudly; raw keys still rejected. (Full Prisma-backed durability remains a Phase-2 item requiring approved schema change.)
- Real captured evidence committed at `docs/audit/evidence/`.

## 1b. CI status of this branch — reported precisely
- **`682c2ed` (kill-switch sweep + ears toggle + voice consolidation): push run 46673140711 and PR run 46673157936 — BOTH SUCCESS, 7/7 jobs each** (2026-12-02).
- **Push run 46671099065 on `210080cd`: SUCCESS. PR run 46671112642 on the same SHA: FAILURE** at the `npm run schema:check` step (`.github:138`) — NOT reproducible: `npm run schema:check` passes locally and passed on the sibling push run of the identical commit; raw logs unreachable (EOF). One more data point in the PR-run flake below.
- **Push run 46669314327 and PR run 46669330008 (`a2fa3db`): BOTH SUCCESS, 7/7 jobs each.**
- **Push run 46667043077 (`f26dd29`): SUCCESS 7/7. PR run 46667056876 (same SHA): FAILURE** at the standalone-verify step (`.github:187`) — clean-room reproduction passes (`.next/standalone/server.js` exists, exit 0).
- Pattern honestly reported: PR-triggered runs for `f26dd29`, `210080c` and (green) `a2fa3db`, `682c2ed` — two non-deterministic PR-run failures at random steps, both green on the identical push SHA and locally; no “workflow file may be broken” error this time. The `f26dd29`/`210080c` PR failures are NOT claimed fixed or green — latest head `682c2ed` dual-green is the current truth.

### Historical: CI of `f26dd29` (2026-12-02)
- **Push run 46667043077: SUCCESS — all 7 jobs green** (Install/Lint/Typecheck/Build, MySQL 8, LiveKit media e2e, Docker build, Coturn, Redis 7, Compose topology).
- **PR run 46667056876: FAILURE** — `Install, Prisma, Lint, Typecheck and Build` stopped at the “Verify standalone build output” step (`.github:187`, exit 1) while the sibling push run on the SAME commit passed that step; all other jobs were skipped by fan-out. Local clean-room reproduction (`rm -rf .next` + the exact CI build env) produces `.next/standalone/server.js` and `.next/standalone/.next` successfully (exit 0), so this is NOT reproducible from the commit. `gh run rerun 46667056876 --failed` was refused by GitHub with the same “workflow file may be broken” message seen for the earlier sibling flake. This remains an unexplained, non-deterministic runner-side failure — visible, unmerged, and to be confirmed on the next push. It is not claimed as green.
- **Latest head `a2fa3db` (docs-only): BOTH runs GREEN, 7/7 jobs each — push run 46669314327, PR run 46669330008 (2026-12-02).** The f26dd29 PR failure did not reproduce; no “workflow file may be broken” error on retry. It is recorded above only because it happened, not because it persists.

## 2. What is real vs what is still environment-dependent
Real at code level: VAD/EOT/barge-in, capture pipeline, voice-turn endpoint, chunked TTS playback, emotion faces, gaze, kill-switch polling, single-publisher lease, **server-side SFU participant sweep on kill switch**, audit trail, preview/rollback tooling.
External dependencies (NOT constructed here, NOT faked):
- `JARA_ASR_URL`/`JARA_TTS_URL`/`OPENAI_API_KEY` (or Piper/faster-whisper/Orpheus servers) — without them ASR/TTS honestly 503; nothing is fabricated.
- LiveKit SFU + two human accounts on separate devices/networks for end-to-end call acceptance (still not performed; unchanged open gate).
- Playwright chromium binaries in this sandbox (download blocked); Tier 2 runs in CI (`npx playwright install --with-deps chromium` exists in the workflow).
- Database for `/api/health` (nothing provisioned here; warning shown in evidence).

## 3. Explicitly unchanged / approvals honoured
PR #28 NOT merged. No deploys, restarts, env, or production data touched. No chat-service deletion. Prisma stays on 6. No LiveKit replacement. No force-push. CI branch entry untouched.

## 4. Honest remainder (not implemented this cycle — why)
- True streaming ASR/TTS end-to-end (providers that support it can plug into the same canonical adapters; the chunked-TTS path cuts first-audio latency but is not sample streaming; `realtime.streamingAsr/streamingTts/bargeIn` are honestly `false` in capabilities).
- Durable DB-backed task/registry store for the department (needs approved Prisma schema change + migration).
- LiveKit e2e on two devices with real humans (acceptance gate — cannot be faked; report remains open).
- Browser-connection proof of the new stage in a live group call (requires the same two-device + SFU setup).
- The kill-switch sweep is exercised only when LiveKit is configured: the `fc-*` removal path is code-reviewed + transition-unit-tested, but has NOT removed a live participant in this sandbox (no SFU here) — CI's LiveKit-media job covers token/SFU reachability, not the sweep branch. Report stays open on that point.
