# Cycle 6 — JARA as a real LiveKit participant (implementation + CI evidence)

**Date:** 2026-12-02 (Asia/Dhaka) · **Branch:** `arena/ab5255d9-friendconnect-alo` · **Base:** `main` `896f24f`
**Scope decision:** PR #28 remains open, not merged. No production deploy, no `.env` change, no data change. Prisma stays at 6 (owner decision, Option B). `mini-services/chat-service` preserved (owner decision).

## What was implemented (this cycle)

Jara can now join a **group call as an actual publishing AI participant** instead of rendering only on the local screen:

| Piece | File | Purpose |
|---|---|---|
| Rendered-frame capture + publish | `src/lib/jara-media-publisher.ts` | Publishes the live WebGL avatar canvas (`captureStream`, `preserveDrawingBuffer`) as the `jara-video` track and the shared voice bus as the `jara-voice` track into the room. Publish-only grants, explicit no auto-reconnect policy (a duplicate identity must not fight; spectator mode is the designed fallback). |
| Shared voice bus | `src/lib/jara-audio-bus.ts` | One Web Audio graph: Piper/OpenAI server TTS → speakers (with user-gesture resume) AND the outgoing room track; the same analyser drives lip sync. Browser `speechSynthesis` is never published (uncapturable) — it only ever ran locally. |
| Token mint (publish grant) | `src/lib/livekit-jara-token.ts` + `POST /api/livekit/jara-participant` | JWT for Jara's identity (`jara-ai-system-001`, name `Jara · AI Assistant`, `isAI` metadata), minted **only** when: requester authenticated + can send in the conversation + Super-Admin calls kill switch is on + Jara is an explicitly added member + Jara is not already in the room. A second requester gets **409 `alreadyInCall`** (spectator) — duplicate identities kick each other in LiveKit. Single-publisher grant. |
| Governed server TTS | `POST /api/jara/tts` | Auth + kill switch + rate limit; voices a bounded text as base64 audio. **503 honest** when no TTS provider is configured — never fakes audio. |
| In-call stage | `src/components/chat/JaraCallStage.tsx` | Mounted in the group-call overlay. Asks the server for the grant, publishes, renders the avatar, "Ask Jara" sends an ordinary governed message; Jara's replies stream in over `message:new` and are voiced via `/api/jara/tts` through the bus (publisher only — spectators receive the room track and get no local synthesis, so audio never doubles). Spectator devices get a static honest badge. |
| Group call client rewrite | `src/components/chat/GroupCallView.tsx` | Previously it requested a token and rendered a "Room Token Ready" placeholder — it never connected, and POSTed to an endpoint/shape that did not match the backend. Now a real LiveKit client: joins `/api/calls/group`, publishes mic/camera, renders remote tiles with AI labels for `isAI` participants, hidden audio attach (autoplay + explicit play()), leave/cleanup. |
| 1:1 call honesty copy | `src/components/chat/CallView.tsx` | Explicitly labels the 1:1 situation: private human-only P2P calls cannot carry Jara's track (no media relay); 1:1 calls *with* Jara render her locally; LiveKit group calls publish her. |
| Avatar renderer preservation | `src/components/jara/JaraHumanAvatar.tsx` | `preserveDrawingBuffer` + canvas handoff for `captureStream`. Lip-sync code untouched. |

## Verification

| Gate | Result |
|---|---|
| `npm run typecheck` | PASS, 0 errors |
| `npm run lint` | PASS, 0 errors (20 pre-existing warnings) |
| `npm run test:unit` | **81/81 PASS** (incl. new `livekit-jara-token` claim tests: grants, `exp−nbf = TTL`, wrong-secret rejection) |
| `npm run build` (production) | PASS — `/api/livekit/jara-participant`, `/api/jara/tts` registered as dynamic routes |
| Integration contract | `tests/integration/livekit-jara-participant.test.cjs` — 401 / 403 non-member / 409 Jara-not-a-member (deterministic) / 400 malformed — **PASS locally and in CI quality job** (after fixing a double body read in the spec) |
| Playwright `04-group-call.spec.ts` | SFU-unconfigured honest disclosure path (runs in quality job; env-absent in that job by design) |
| Playwright `05-livekit-media.spec.ts` | Two accounts → group with Jara member → Alice publishes → Bob receives the avatar tile labelled "Jara · AI Assistant" + sees the spectator state. **Runs against a real LiveKit SFU in the new `livekit-media-e2e` CI job — job conclusion: success** (runs for tips `e7b637b` and `57ec41b`) |
| Full branch CI | Tip `57ec41b` — [run 46599290850](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46599290850): **all 7 jobs success** (quality, Docker build/runtime, Coturn+LiveKit SFU, Redis multi-instance, MySQL 8, Compose topology, LiveKit media e2e). Prior tip `e7b637b` — [run 46598506217](https://github.com/engralaminn-collab/friendconnect_alo/actions/runs/46598506217): also all 7 jobs success. |

## Honest boundaries (not claimed)

- **Two-device / separate-network verification: BLOCKED_EXTERNAL.** CI is single-host Chromium with fake media; it proves the pipeline (canvas → WebRTC track → SFU → remote `<video>`), not device-level media quality, TURN traversal on real networks, or audio on real speakers. Physical devices on separate networks are required before any "done" claim for this milestone.
- **Private 1:1 human-to-human calls carry no Jara track** (no media relay; the P2P path is two peers). Jara in a direct conversation = the authorized 1:1 experience in `JaraVoiceCall` (local avatar + server-TTS/STT when configured). This is labeled in the UI; it is not presented as remote participation.
- **Bangla & English speech round-trip with real Whisper/Piper providers has not been run** — no providers in this environment. The paths exist (governed `/api/jara/voice`, `/api/jara/tts`) but were not exercised by any test here.
- **Server TTS missing ⇒ replies are text-only**, labeled as such; browser TTS is never published.
- CI SFU evidence uses self-signed dev keys on localhost, per the repository's existing `coturn-livekit-runtime` pattern.
- Spectator mode resolves duplicate publishers by "first join wins, everyone else spectates"; a publisher leaving frees the grant for the next request (LiveKit identity leaves; next `POST /api/livekit/jara-participant` re-mints). There is no distributed election — two simultaneous first-requests race on the SFU's duplicate-identity handling, which the client reports as a failed join rather than corrupting the room.

## Acceptance status (explicit owner criteria)

| Criterion | Status |
|---|---|
| Preserve WebGL avatar renderer | ✅ preserved + reused as the publisher source |
| Actual rendered-frame capture & outgoing WebRTC/LiveKit video-track publication | ✅ implemented (`jara-media-publisher.ts`); CI media-e2e green |
| Synchronize Jara audio + avatar lip movements | ✅ same shared bus/analyser feeds lip sync, speakers and the room track |
| Jara visible AND audible in private **and** group calls | Group: visible/audible via SFU (CI-verified, devices pending). Private: 1:1 Jara call is local-render (authorized path); private human P2P carries no Jara track (by design, labeled) |
| Two real human accounts, separate devices and networks | ❌ not possible here — BLOCKED_EXTERNAL |
| Bangla & English voice interaction, interruptions, reconnects, camera/vision | Interruption handling + reconnect policy implemented (no auto-reconnect into duplicate-identity fights; stage surfaces disconnect); **real-provider and device testing pending** |
| Document sharing in the same conversation | ✅ existing composer attachment flow (`/api/files/upload` + `attachmentIds`) unaffected by calls; device verification pending |
| No completion claim on mocks/screenshots/unit tests/single-host | Honored — this report's claims are CI conclusions + code inspection, and the two-device criterion stays open |

## Rollback

Revert commits `63654e5..57ec41b`. No schema change was made in this cycle (SQLite/MySQL untouched). The new API routes are additive; removing them reverts to the pre-Cycle-6 behavior (group calls unavailable/local-only). The CI `livekit-media-e2e` job is additive and self-contained.
