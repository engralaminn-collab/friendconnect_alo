# Cycle 7 — Open-Source Digital Human & Real-Time Video/Audio Research

**Date:** 2026-12-02 · **Branch:** `arena/ab5255d9-friendconnect-alo` (PR #28 open, not merged) · **Base:** `main` `896f24f` · **Tip investigated:** `b878af3` (code tip `57ec41b`, CI-green; PR #28 head)
**Mode:** research + comparison only. No code was replaced, no service removed, no production/`.env`/database/deploy change, PR #28 untouched (not merged). `mini-services/chat-service` preserved. All Cycle 1–6 work intact.

**Method:** every mandatory URL was opened via the GitHub API on 2026-12-02 (metadata, source tree, README, license files, source-file search). Where a mandatory entry turned out to be a fork/copy of a larger canonical project, the canonical project was investigated too and is listed separately. Additional candidates were found via topic searches (`digital-human`, `musetalk`, `talking-head`). Nothing below is based on screenshots or marketing alone; performance numbers are labeled as upstream-reported, our own measurement, or unverified.

---

## 0. Executive summary

1. **JARA today (Cycle 6) is a browser-rendered 3D avatar published as a real track into a LiveKit room.** It is real (not a mock), CI-verified on a single host with fake media, and **not device-verified**. Its weakest links: (a) the avatar is a low-fidelity blendshape-driven GLB, not photoreal; (b) Bangla/English naturalness was never run against real ASR/LLM/TTS providers; (c) 1:1 P2P calls cannot carry Jara's track at all.
2. **No open-source project today gives a photoreal, sub-second, full-duplex digital human for free on modest hardware.** The realistic best-of-breed is an assembly of proven parts: **LiveKit (transport, keep) + a streaming avatar engine (audio→face) + Pipecat/LiveKit-Agents turn-taking + the existing governed responder/kill-switch/authz.**
3. **Recommended near-term path (Track 1, zero server GPU):** keep the Cycle 6 pipeline (`canvas.captureStream` → LiveKit publish) but swap the head mesh for a **LAM-generated Gaussian-splat head rendered in-browser** (`LAM` + `LAM_WebRender` (MIT) + `LAM_Audio2Expression` (MIT)) — photoreal, browser/PWA-friendly, per-user GPU cost on the user's device, Bangla/English agnostic (lip sync from audio). Same publisher, same authz, fully rollback-able behind a flag.
4. **Recommended premium path (Track 2, server GPU):** a **FlashHead-Lite** worker (Apache-2.0; ~6.4–6.6 GB VRAM, ~96 FPS Lite on one 4090, upstream-reported) or **MuseTalk 1.5** (MIT; ~7.7 GB; 42–72 FPS upstream) emitting frames into the same room via a small publisher process. This is the outright strongest *verified* quality/performance combination with a commercial-clean license, and it is what Mynah (Apache-2.0, Go core + Python workers) ships as its default.
5. **Do NOT** adopt: Wav2Lip (no license), SoulX-LiveAct (no license), GPL-3.0 projects into FriendConnect's private codebase without legal review (Janus, CyberVerse family), TEN framework without legal review (Apache-2.0 + Agora conditions; arguably competes with Agora's RTC business), LiveKit semantic-turn models (LiveKit Model License — not standalone), SadTalker/LivePortrait/SadTalker-class weights (custom licenses, unverifiable offline).
6. **Acceptance remains unclaimed.** Two humans + JARA on separate devices/networks on separate ISPs has not been run; no number of green CI jobs changes that. Section 9 is the exact protocol to close it.

## 1. Repository-by-repository source inspection

### 1.0 Maintenance snapshot (releases checked 2026-12-02)

| Repo | Latest release | Released | Last push | Open issues | Read |
|---|---|---|---|---|---|
| honwee/mynah | v0.1.0 | 2026-10-11 | 2026-10-24 | 2 | young project, tight issue tracker |
| datascale-ai/opentalking | v0.1.0 | 2026-06-15 | 2026-09-04 | 26 | slower cadence — watch |
| HumanAIGC-Engineering/OpenAvatarChat | 0.6.0 | 2026-04-17 | 2026-07-31 | 165 | heaviest issue tracker; needs triage care |
| vladimirvalcourt/cyberverse | — | — | 2026-06-20 | 0 | 2★ copy — ignore |
| RRUmRR/CyberVerse2 | — | — | 2026-04-29 | 0 | 0★ copy — ignore |
| dsd2077/CyberVerse (canonical) | v0.1.0 | 2026-05-16 | 2026-11-30 | 6 | active |
| anthony-rm/livetalking | none | — | 2026-11-19 | 0 | course fork — not canonical |
| lipku/LiveTalking (canonical) | v2.0.5 | 2026-11-26 | 2026-11-30 | 241 | most actively maintained LiveTalking lineage |
| PunithVT/ai-avatar-system | none | — | 2026-11-13 | 0 | active commits, no tags |
| Soul-AILab/SoulX-FlashHead | none (weights on HF) | — | 2026-11-30 | 34 | hot, releases via HF weights |
| Soul-AILab/SoulX-LiveAct | none | — | 2026-06-15 | 24 | excluded (no license) |
| aigc3d/LAM | none | — | 2026-06-10 | 81 | code mature; slow cadence |
| aigc3d/LAM_Audio2Expression | none | — | 2025-10-24 | 20 | dormant-ish — acceptable for stable model |
| ath92/realtime-avatar | none | — | 2026-10-30 | 0 | spike-quality reference, not a dependency |
| ZoreAnuj/nosi | none | — | 2026-03-20 | 0 | unmaintained-looking |
| pipecat-ai/pipecat | v1.17.0 | 2026-11-22 | 2026-12-01 | 600 | very active |
| livekit/agents | livekit-agents@1.9.0 | 2026-11-25 | 2026-12-01 | 1044 | very active |
| versatica/mediasoup | rust-0.33.2 | 2026-11-04 | 2026-11-30 | 36 | stable, mature |
| meetecho/janus-gateway | tag-based, no “latest” | — | 2026-11-30 | 19 | mature; GPL-3 excludes |
| pion/webrtc | v5.0.0-rc.5 | 2026-11-27 | 2026-12-01 | 106 | RC line active |
| jitsi/jitsi-meet | stable/11509 | 2026-11-16 | 2026-12-01 | 282 | mature |
| TMElyralab/MuseTalk | none | — | 2026-11-30 | n/d | active commits, tagless |
| TEN-framework/ten-framework | 0.11.77 | 2026-11-24 | 2026-11-30 | n/d | frequent releases; license-gated for us |
| antgroup/echomimic_v2 | none | — | 2026-11-17 | n/d | active commits |

Release tags above were fetched from the GitHub API on 2026-12-02; “none” = no releases published (weights/models distributed via HF/ModelScope where applicable).

### 1.1 Complete digital-human platforms

#### `honwee/mynah` — Apache-2.0 · Go core + Python gRPC workers · 336★ · pushed 2026-10-24 · active

- **What it is:** self-hosted realtime digital human. `cored` (Go) receives a WebRTC offer, opens a bidirectional gRPC session to a pluggable **avatar engine** (audio in → VP8/H.264+Opus frames out), feeds TTS/LLM turns, paces frames to the browser. Optional ASR worker (VAD + transcript) and a **Smart Turn v3.2** (BSD-2, bundled) end-of-turn detector. Admin console with config hot-apply, KB/RAG, publishable visitor "channels" (token/domain/CIDR ACL).
- **Realtime path (verified in source/API docs):** browser ↔ WebRTC ↔ cored ↔ gRPC AvatarEngine contract (`Session(stream ClientFrame) → stream ServerFrame`, plus `Interrupt`/`Ready`/`Stats`). HTTP surface: `/offer` (SDP), `/human` (speak text, `chat` = via LLM or `echo` = verbatim), `/interrupt_talk` (barge-in), `/is_speaking`.
- **Engines:** FlashHead (default, Apache-2.0), MuseTalk 1.5 (MIT), wav2lipLS (self-trained checkpoint; **original Rudrabha Wav2Lip removed** for licensing). TTS: EdgeTTS default (free, CPU) or Qwen3-TTS (~3 GB) voice cloning.
- **Hardware (upstream, measured on RTX 4090):** turn-end → first lip-synced frame 0.86–1.15 s (FlashHead) / 0.40–0.72 s (MuseTalk); ~2 live sessions max on 24 GB; **one avatar worker = one live session** (second offer gets "engine busy"); VRAM 6.4 GB (FlashHead) / 7.6 GB (MuseTalk); idle cost ≈ 0 (baked loop).
- **License discipline (best-in-class):** ships a `LICENSING.md` inventory of every third-party weight with commercial-use verdicts; defaults commercially usable; flags LTX-Video VAE (Lightricks) in the Lite FlashHead variant for legal check.
- **Weaknesses:** Go HTTP/REST + its own session model, no LiveKit/mediasoup; embedding = run as a sidecar service or copy its worker contract; single-session per worker; hot-path Node absent (Go fine); Chinese-mirror defaults (HF_ENDPOINT) need flipping outside CN.
- **Verdict for JARA:** **adopt patterns + optionally the FlashHead worker path.** Best-engineered, license-clean reference and the fastest way to a genuinely photoreal JARA on one GPU. `pipecat-ai-mynah` exists, so a Pipecat pipeline can front it if desired.

#### `datascale-ai/opentalking` — Apache-2.0 · Python/FastAPI + React · 3,442★ · pushed 2026-09-04 · active (last push ~3 months ago)

- Source tree verified: `apps/{api,cli,homepage,unified,web}`, `opentalking/{agent,avatar,core,events,media,models,persona,pipeline,providers,runtime,streaming,voice}`, `configs/*.yaml` (profiles for flashtalk/streaming/synthesis), `scripts/start_unified.sh`, `docker-compose{,.gpu}.yml`, `mkdocs.yml`.
- Interruption handling confirmed **in source**: `opentalking/pipeline/session/runner.py`, `opentalking/pipeline/speak/synthesis_runner.py`, `apps/api/services/session_service.py`, `apps/api/routes/sessions.py` (search hit).
- Model backends: `mock` (static frame), `quicktalk`/`wav2lip` (RTX 3050+, ~8 GB), `musetalk` (≥12 GB), `soulx-flashtalk-14b` / `soulx-flashhead-1.3b` / `fasterliveportrait` via remote **OmniRT** inference service (multi-GPU/Ascend NPU). STT: SenseVoice; TTS: CosyVoice/F5/IndexTTS/Qwen3 via sidecars; LLM: any OpenAI-compatible.
- Consumer-GPU reference (upstream): quicktalk 720×900 @ ~35 FPS on RTX 3090, ~3.8 GiB.
- **Verdict for JARA:** strongest **orchestration-layer reference** (providers, sessions, personas, KB, memory, Docker). Heavy as a wholesale dependency; use its `pipeline`/`providers` ideas; not embeddable as a library.

#### `HumanAIGC-Engineering/OpenAvatarChat` — Apache-2.0 · Python + Gradio-WebRTC · 3,917★ · pushed 2026-07-31 · active, 165 open issues

- v0.6.0 (2026-04): frontend/backend split (Vue WebUI repo, 94★, Apache-2.0); **manual and full-duplex interruption for all avatars**; FlashHead integrated; ~2.2 s average response (upstream).
- Avatar options: LiteAvatar (MIT), LAM, MuseTalk, FlashHead; ASR SenseVoice; TTS CosyVoice; VAD Silero; RTC via gradio-webrtc; Qwen-Omni native multimodal mode.
- Preset configs incl. `flashhead_duplex` and `flashhead_duplex_agent` (Beta, OpenClaw agent w/ camera-perception — directly relevant to JARA "see with permission" goal, but Beta).
- Handler source confirmed: `src/handlers/avatar/{flashhead,musetalk,liteavatar}/*`.
- **Verdict for JARA:** best **reference for wiring VAD→ASR→LLM→TTS→avatar duplex loop** and for the "agent + camera perception" pattern; the gradio-webrtc stack is not embeddable in FriendConnect's Next/React client (different RTC stack), but handler architecture is directly applicable.

#### `vladimirvalcourt/cyberverse` — GPL-3.0 · *(mandatory entry)* · 2★
#### `RRUmRR/CyberVerse2` — GPL-3.0 · *(mandatory entry)* · 0★
#### Canonical: `dsd2077/CyberVerse` — GPL-3.0 · Go `server/` + Python `inference/` + Vue frontend · 2,110★ · pushed 2026-11-30 · active

- The two mandatory `cyberverse` URLs are low-star copies of the same README family; the live project is `dsd2077/CyberVerse`; search results show the same project rehosted under other orgs (e.g. `Lynpoint/CyberVerse`, same description); treat all as one project family.
- Full-duplex video calls (~1.5 s first frame, upstream), P2P WebRTC + embedded TURN, PersonaAgent foreground + SubAgent background tasks, per-character memory + RAG, plugin stack (brain/voice/hearing/tools/memory/face), local **FlashHead** and **LiveAct** engines, plus cloud APIs (Baidu Xiling, Xunfei, Vidu S1 — Chinese vendors). Hardware table (upstream): FlashHead 512×512 @ 25+ FPS on 1×RTX 5090; LiveAct 18B @ 20 FPS on 2×RTX PRO 6000.
- **License: GPL-3.0 — copyleft.** FriendConnect is a private codebase (`private: true`). Linking/embedding GPL code into the app would obligate GPL distribution of the combined work; running it strictly as a separate network service avoids derivative-work questions for FriendConnect itself, but legal review is mandatory before any adoption, and the cloud-vendor integrations are not self-hosted-friendly.
- Ethics flag: marketing targets "someone you lost" replicas — the same capability FriendConnect exposes only behind consent gates; the project's demos are not usable as consent evidence.
- **Verdict for JARA:** **study, do not embed.** Best feature checklist for "what JARA should eventually feel like"; architecture insights (foreground persona + background subagents) carry over; GPL-3.0 blocks in-process adoption.

#### `anthony-rm/livetalking` — Apache-2.0 · Python · 1★ · pushed 2026-11-19 · **fork/course project, not canonical**

- README states it plainly: a school group project "built on the open-source LiveTalking engine"; adds base-video preprocessing (RVM matting, GFPGAN face restore, 9:16 recompose), an Avatar Studio page, model lifecycle management, Apple-Silicon MPS routing. Not a production system; not affiliated with upstream.
- **Canonical upstream `lipku/LiveTalking`** — Apache-2.0 · Python · 11,545★ · pushed 2026-11-30 · active: real-time streaming digital human; wav2lip (120 FPS on 3080Ti), MuseTalk (42 FPS 3080Ti / 45 FPS 3090 / 72 FPS 4090 upstream), ER-NeRF, ultralight; RTC (WebRTC), RTMP, virtual camera output; interruption mid-sentence (source: `server/routes.py`); multi-concurrency (idle concurrency CPU-bound, speaking concurrency GPU-bound); voice cloning; custom avatars from a base video.
- **Verdict for JARA:** the mandatory fork is inadmissible as a dependency (course code); upstream LiveTalking is a **viable Track-2 reference implementation** (virtual cam → ingest, or WebRTC signaling integration) but ships no auth, membership, or multi-tenant isolation — it would sit behind our governed edge.

#### `PunithVT/ai-avatar-system` — MIT · Next.js 16 + FastAPI + PostgreSQL/Redis · 591★ · pushed 2026-11-13 · active, 0 issues

- Pipeline (source-verified): `mic → faster-whisper → Claude/GPT-4o/Ollama (streaming) → Chatterbox/Supertonic/edge-tts → MuseTalk 1.5 worker (30 FPS GPU) → WebSocket video chunks → canvas`. ~2–4 s to first video chunk (upstream, AWS g5.xlarge). One-command AWS deploy; claimed "production-ready" (self-description, **not** independently verified).
- **It is not WebRTC** — video arrives as WS chunks; not directly attachable to a LiveKit room or a group-call UI; single-user design; heavyweight stack (Postgres+Redis) for what it does.
- **Verdict for JARA:** good reference for "MuseTalk worker + sentence-streaming TTS→video" chunking; **do not adopt wholesale** (wrong transport, wrong shape, self-claimed maturity).

### 1.2 Avatar generation and rendering

#### `Soul-AILab/SoulX-FlashHead` — Apache-2.0 · Python · 1,261★ · pushed **2026-11-30** (actively maintained) · 34 issues

- arXiv 2602.07449; SIGGRAPH-class diffusion talking-head; one portrait + audio → infinite-length streaming head. **Model_Lite: 96 FPS or 3 concurrent real-time streams on one RTX 4090**; **Model_Pro: 10.8 FPS single 4090 → 25+ FPS on 2×RTX 5090 → (2026-11-30) real-time on a single 5090 at reduced quality**. Built on Wan 2.1 (Apache-2.0); Lite VAE = LTX-Video (**Lightricks license — must be verified before shipping Lite commercially**; Mynah's LICENSING.md reaches the same conclusion). HF weights `Soul-AILab/SoulX-FlashHead-1_3B` (Model_Lite / Model_Pro); VividHead dataset CC-BY-4.0.
- Interrupt/barge-in: via the host pipeline (audio stops → generation stops), not engine-internal VAD.
- **Verdict: default Track-2 engine.** Best documented FPS/VRAM of any diffusion option; Apache-2.0; one-GPU Story.

#### `Soul-AILab/SoulX-LiveAct` — **NO LICENSE FILE** · Python · 1,257★ · pushed 2026-06-15

- arXiv 2603.11746; hour-scale AR-diffusion human animation; 20 FPS on 2×H100/H200 (720×416/512×512, FP8, sequence-parallel); 6 FPS on single RTX 5090 (18B model); FP4 path for B-series/RTX 5090/RTX PRO 6000.
- **No LICENSE file exists in the repository (404) — default all-rights-reserved.** The HF weights (`Soul-AILab/LiveAct`) carry their own terms (unreachable from this environment; must be checked). Unusable in FriendConnect without written permission.
- **Verdict: exclude on licensing.** Document and revisit only if Soul-AILab publishes a license.

#### `aigc3d/LAM` — Apache-2.0 · Python · 1,107★ · SIGGRAPH 2025 · pushed 2026-06-10

- Alibaba Tongyi; **one image → animatable 3D Gaussian head in seconds**; 52-blendshape ARKit-compatible animation; official **WebGL renderer** (`aigc3d/LAM_WebRender`, MIT, `gaussian-splat-renderer-for-lam` NPM package); avatar export into OpenAvatarChat; HF weights `3DAIGC/LAM*`.
- **Verdict: Track-1 keystone.** Photoreal, seconds to create from a single consented portrait, renders at interactive rates on any WebGL2 device, and composes with the existing `captureStream` publisher unchanged.

#### `aigc3d/LAM_Audio2Expression` — Apache-2.0 · Python · 235★ · pushed 2025-10-24

- Real-time **audio → ARKit blendshape coefficients** (Wav2Vec2 encoder + style decoder); runs server-side per session (or potentially in/near the browser); drives LAM heads.
- **Verdict: pairs 1:1 with LAM for Track 1** (audio in → blendshapes out → WebGL splat head animates in the tab).

#### `ath92/realtime-avatar` — MIT · JavaScript (zero-dependency) · 2★ · pushed 2026-10-30

- Browser-tab photoreal-*ish* Gaussian head; server never renders — **client-side WebGL2 splatting**; server streams ~50 floats/frame blendshape coefficients over SSE; ~6.25 MB static asset; brings-your-own LLM/TTS (ElevenLabs/DeepSeek/OpenAI) or canned-reply demo mode.
- **Verdict: the architectural template for Track 1** (validates "server computes blendshapes, browser renders photoreal splat head"); too small/young to depend on, perfect to learn from.

#### `ZoreAnuj/nosi` — MIT · Python (RunPod/Celery) · 0★ · pushed 2026-03-20

- Batch lip-sync toolkit (EchoMimic/LivePortrait/MuseTalk) for async video jobs on RunPod; Whisper ASR; GFPGAN restore. **Not a real-time call participant.** 0★ — unproven.
- **Verdict: exclude** (wrong shape; a useful pool of MIT inference code for offline batch work only).

### 1.3 Voice and agent frameworks

#### `pipecat-ai/pipecat` — BSD-2-Clause · Python · 17,549★ · pushed **2026-12-01** · very active (600 issues — heavy use)

- Orchestration for voice agents: VAD (Silero), Krisp Viva / Koala / ai-coustics noise filtering + AEC, **Smart Turn v3.2 (BSD-2) semantic end-of-turn** (bundled in Mynah too), interruptions (barge-in stops TTS+downstream), streaming LLM/TTS, multimodal frames; transports incl. **LiveKit, Daily, local WebRTC**; plugins for vision (base64 frames mid-call), "pipecat-ai-mynah" exists.
- **Verdict: the turn-taking/interruption brain to adopt** (or copy wholesale via LiveKit Agents' equivalent) — it cleanly fixes today's weakest link: knowing when the user actually stopped speaking, in Bangla too, without Whisper-word-end guessing.

#### `livekit/agents` — Apache-2.0 · Python · 15,423★ · pushed **2026-12-01** · very active
- Agent framework: semantic turn detection, barge-in, function tools, telephony, **avatar examples are cloud-only (Tavus/Bithuman/LemonSlice)**. Turn-detection **models are under the LiveKit Model License** (usable only with LiveKit Agents, not stand-alone — verified in `MODEL_LICENSE`).
- **Verdict: adopt for agent loop if using LiveKit** (it is our SFU); note the bundled turn models are not OSS. Pipecat's Smart Turn (BSD-2) is the license-clean alternative.

### 1.4 Media transport and conferencing

| Repo | License | Lang | Stars | Fit for JARA |
|---|---|---|---|---|
| `versatica/mediasoup` | **ISC** | C++/Node | 7,430 | Proven SFU; great, but we already run LiveKit; media-server swap not justified — it also has no AI-participant concept |
| `meetecho/janus-gateway` | **GPL-3.0** | C | 9,214 | Excellent transport; copyleft + C plugin model; not embeddable in a private Next app; unnecessary detour |
| `pion/webrtc` | **MIT** | Go | 16,935 | Best Go WebRTC stack — **use it only if a Go publisher sidecar is built for Track 2** (e.g., re-implement Mynah's publisher); not needed today (LiveKit SDKs exist) |
| `jitsi/jitsi-meet` | **Apache-2.0** | TS/Java | 30,334 | Full conferencing product (JVB SFU); embedding Jitsi into FriendConnect = second product surface, not a component; reject |
| `livekit/livekit` | **Apache-2.0** | Go | 22,462 | **Already our transport; keep.** Best-in-class AI-participant story (Agents framework, metadata, track typing) |

**Transport verdict: stay on LiveKit.** No researched project provides a transport reason to migrate; mediasoup/Janus are server-side swaps with zero avatar benefit; Jitsi is a product, not a library.

## 2. Discovered (non-mandatory) projects that matter

| Repo | License | Stars | Why it matters |
|---|---|---|---|
| `lipku/LiveTalking` | Apache-2.0 | 11,545 | Canonical LiveTalking (wav2lip/MuseTalk), real-time WebRTC/RTMP output |
| `dsd2077/CyberVerse` | GPL-3.0 | 2,110 | Canonical CyberVerse (FlashHead/LiveAct local + persona agents) |
| `TMElyralab/MuseTalk` | **MIT** | 7,094 | The commercial-clean lip-region inpainting model; 30–72 FPS upstream |
| `KwaiVGI/LivePortrait` | **custom (NOASSERTION)** | 19,641 | Excellent quality/speed but **license is not OSS-clear** — do not ship |
| `OpenTalker/SadTalker` | **custom (NOASSERTION)** | 14,232 | Same license problem; stale (2024-06) |
| `Rudrabha/Wav2Lip` | **none** | 13,299 | Not usable (why Mynah removed it) |
| `met4citizen/TalkingHead` | **MIT** | 1,727 | **Browser full-body 3D avatars**: visemes, blinking, gaze, dynamic-bones hair physics, HeadAudio; used with fully in-browser LFM3-Omni stacks; **the strongest zero-server-GPU expressive avatar library found** |
| `HumanAIGC/lite-avatar` | MIT | 495 | OpenAvatarChat's default LiteAvatar (fast, but face quality below LAM/FlashHead) |
| `aigc3d/LAM_WebRender` | MIT | 65 | WebGL splat renderer + NPM package `gaussian-splat-renderer-for-lam` |
| `antgroup/ditto-talkinghead` | Apache-2.0 | 942 | HuBERT motion-space streaming; promising, pre-1.0, PyTorch weight via HF |
| `antgroup/echomimic_v2` | Apache-2.0 (code) | 4,689 | CVPR 2025 semi-body; diffusion — high quality, multi-GPU-ish |
| `GVCLab/PersonaLive` | Apache-2.0 (code) | 4,268 | CVPR 2026 streaming portrait diffusion; weights build on `sd-image-variations` / `sd-vae-ft-mse` (**Stability terms — verify**); streaming strategy on 12 GB VRAM (upstream) |
| `TEN-framework/ten-framework` | **Apache-2.0 + Agora conditions** | 11,250 | Full conv-AI framework (11.2k★); **cannot run on end-user devices, cannot compete with Agora RTC** — legal review before any use; overlaps LiveKit Agents |
| `kyutai-labs/moshi` | Apache-2.0 | 11,625 | Full-duplex speech-text foundation model; genuine 200 ms-class duplex — **watchlist**, not 2026-shippable inside JARA's governed responder |
| `duixcom/Duix-Mobile` | **DUIX Community License (custom)** | 8,366 | Impressive on-device avatar (<1.5 s, C++) but custom community license — do not embed without counsel |
| `Tianbuyu-wwx/LiveAvatar` | AGPL-3.0-or-later/MIT mix | ~new | Epoch-based barge-in pool design is excellent reading; AGPL — study only |
| `Henry-23/VideoChat` | MIT | 1,333 | GPT-SoVITS+MuseTalk Chinese kiosk system; unmaintained-ish, low value |
| `OpenAvatarChat-WebUI` | Apache-2.0 | 94 | Vue frontend for OpenAvatarChat; reference only |
| `antgroup/echomimic` | Apache-2.0 | 4,341 | AAAI 2025 sibling of EchoMimicV2 |
| `HumanAIGC-Engineering/gradio-webrtc` | MIT | 83★ | RTC base of OpenAvatarChat (Gradio); incompatible with our React/Next client |

## 3. Capability comparison matrix

Legend: ✅ = yes/usable · ⚠️ = partial/conditional · ❌ = no · **claims printed in italics are upstream self-reports, not independently verified by us.**

### A. Full-stack interactive platforms

| Platform | Realtime duplex voice | Outgoing track attachable to LiveKit room | Avatar tech | License (code) | GPU / session | Browser PWA | Group call (multi-human + JARA) |
|---|---|---|---|---|---|---|---|
| **Cycle 6 baseline (ours)** | ⚠️ text-turn today (STT via /api/jara/voice) | ✅ canvas→LiveKit publish (verified in CI) | blendshape GLB (low fidelity) | private (ours) | **0 server GPU** | ✅ | ✅ SFU-verified e2e (single host) |
| Mynah | ✅ barge-in + Smart Turn | ⚠️ as sidecar service (REST/WS, not LiveKit-native) | FlashHead/MuseTalk/wav2lipLS | Apache-2.0 | 1 worker/session (6.4–7.7 GB) | ✅ via WebRTC | ⚠️ single-session workers only |
| OpenTalking | ✅ interruption control | ⚠️ OmniRT remote inference, WebRTC playback | quicktalk/musetalk/flashhead | Apache-2.0 | 3.8–12+ GB | ✅ React web | ⚠️ session model, not SFU-native |
| OpenAvatarChat | ✅ full-duplex (all avatars) | ⚠️ gradio-webrtc stack | FlashHead/LAM/MuseTalk/LiteAvatar | Apache-2.0 | 1 session/GPU-ish | ✅ WebUI | ⚠️ not group-call-native |
| CyberVerse (dsd2077) | ✅ full-duplex | ✅ WebRTC (P2P+TURN) | FlashHead/LiveAct | **GPL-3.0** | 1×5090/Session (FlashHead 512² @25fps) | ✅ | ⚠️ 1:1 product shape |
| LiveTalking (lipku) | ✅ interrupt | ✅ WebRTC/RTMP/vcam out | wav2lip/MuseTalk/ER-NeRF | Apache-2.0 | 1 speaking session/GPU | ✅ | ⚠️ 1:1, no auth/membership |
| ai-avatar-system | ✅ WS streaming | ❌ WS chunks, not WebRTC | MuseTalk 1.5 | MIT | 1 × g5.xlarge | ✅ | ❌ single-user |
| TEN framework | ✅ full duplex | ✅ (Agora-based RTC) | external (Avatar plugins) | **ALv2 + Agora conditions** | small | ✅ | ⚠️ license-gated |
| Pipecat / LiveKit Agents | ✅ interruption, semantic turn | ✅ native LiveKit | Tavus/Bithuman/LemonSlice (cloud) | BSD-2 / ALv2 | n/a (no local avatar) | ✅ | ✅ |

### B. Avatar engines / renderers (the face itself)

| Engine | Output fidelity | Browser-render? | Server GPU/session | Lip-sync driver | Lang-agnostic (Bangla) | Commercial license | Verdict |
|---|---|---|---|---|---|---|---|
| **Current 3D GLB (Cycle 4/6)** | stylized, not photoreal | ✅ three.js | 0 | analyser→ARKit blends | ✅ | ours | keep as fallback |
| **TalkingHead (met4citizen)** | stylized human-like, full-body, physics hair | ✅ JS/three.js, MIT | 0 | visemes from audio lib | ✅ | **MIT** | Track-1 strong alternative; Expressive (blink/gaze/emo) out of the box |
| **LAM + LAM_WebRender + LAM_A2E** | **photoreal Gaussian head** | ✅ WebGL2 splat | 0 (user device) | audio→ARKit (Wav2Vec2) | ✅ | **Apache-2.0/MIT** | **Track-1 recommendation** |
| ath92/realtime-avatar | photoreal-ish Gaussian | ✅ WebGL2, ~6.25 MB asset | 0; server streams ~50 floats/frame | audio→blends | ✅ | MIT | architecture reference |
| SoulX-FlashHead | **photoreal diffusion head** | ❌ server | Lite ≈ 3.5–6.6 GB / 96 FPS (4090); Pro 5090-class | audio-driven | ✅ | Apache-2.0 (LTX VAE caveat) | **Track-2 recommendation** |
| MuseTalk 1.5 | photoreal lip region | ❌ server | ~7.7 GB, 42–72 FPS (upstream) | Whisper-feature audio | ✅ | **MIT** | Track-2 alternative |
| quicktalk (OpenTalking) | template video remix | ❌ server | ~3.8 GB, ~35 FPS 720×900 (3090) | audio | ✅ | Apache-2.0 (repo); weights via docs | viable budget option |
| LivePortrait | high | ❌ | RTX 3060-class | audio | ✅ | **custom — reject** | rejected (license) |
| SadTalker | good | ❌ | 3090-class | audio | ✅ | **custom — reject** | rejected (license) |
| Wav2Lip | lip-only | ❌ | 2–4 GB | audio | ✅ | **none — reject** | rejected (no license) |
| SoulX-LiveAct | highest (hour-scale) | ❌ | 2×H100/H200 or 5090 (6 FPS) | audio | ✅ | **none — reject** | rejected (no license) |
| EchomiMIC / -V2 | high (semi-body) | ❌ | multi-GPU-ish | audio | ✅ | Apache-2.0 code; HF weight terms TBD | watchlist |
| PersonaLive | high, streaming | ❌ | ≥12 GB | audio/driving | ✅ | ALv2 code; SD-vae terms TBD | watchlist |
| ditto-talkinghead | high, motion space | ❌ | GPU TBD | HuBERT audio | ✅ | Apache-2.0 | watchlist |
| Duix-Mobile | high, on-device | n/a (device) | on-device | audio | ✅ | **DUIX Community — reject** | rejected (custom license) |
| LAM full-body | **not body-capable** | ✅ | 0 | audio→ARKit | ✅ | Apache-2.0 | head-only limitation |
| TalkingHead full-body | medium (stylized) | ✅ | 0 | viseme | ✅ | MIT | best body movement today |

### C. Cross-cutting capability matrix (what JARA acceptance actually asks)

| Capability | Today (Cycle 6) | Best researched option | Gap |
|---|---|---|---|
| Photorealistic appearance | ❌ stylized GLB | LAM (Track 1) / FlashHead (Track 2) | renderer swap |
| Full-body vs head-only | head-only (local avatar has no body animation) | TalkingHead (full-body, stylized); no photoreal full-body OSS realtime | body remains open problem |
| Natural Bangla **and** English speech | ⚠️ pipeline supports both; never tested with real providers | Whisper (ASR) + Piper/CosyVoice (TTS) multilingual; Smart Turn language-general | provider access + testing |
| Natural lip-sync & expressions | ⚠️ amplitude→blendshapes, convincing motion, low-fidelity face | LAM_A2E / FlashHead / MuseTalk | quality swap |
| Eye contact, blinking, gaze, head motion | ⚠️ blinks + mood brows (GLB path) | TalkingHead (gaze targets, blinks, dynamics) / LAM (limited head motion) | renderer swap |
| Real-time camera perception ("see with permission") | ⚠️ 1:1 `/api/jara/voice` vision path only; consent-gated | OpenAvatarChat "PerceptionAgent" pattern; Pipecat vision frames | group-call vision undesigned |
| Voice interruption & turn-taking | ⚠️ barge-in state exists (1:1); group stage is text-turn | Pipecat Smart Turn v3.2 / LiveKit semantic turn (model license) | group-stage VAD/EOT |
| Continuous outgoing A+V tracks | ✅ | any Track-1/2 engine publishes | keep |
| LiveKit compatibility | ✅ native | LiveKit Agents, mynah sidecar | keep |
| mediasoup/Janus/Pion compatibility | ⚠️ Pion only if Go sidecar; mediasoup/Janus: rejected | transport fixed: LiveKit | n/a |
| Multi-person group call | ✅ SFU media-verified in CI | same, with Track-1 renderer | scale to N sessions |
| Mobile browser / PWA | ✅ WebGL works on mobile; captureStream publishes | Track 1 fully mobile-friendly; Track 2 server-side | measure on Android/iOS |
| Self-hosting & GPU | 0 GPU (Track 1) / 1 GPU (Track 2) | documented VRAM/session | procurement |
| Commercial license compatibility | ✅ (our code) | Track 1/2 all Apache-2.0/MIT selections + LTX caveat | legal sign-off on LTX |

## 4. Architecture — current vs recommended

### 4.1 Current (Cycle 6) — real, CI-verified, low-fidelity

```
┌─ Browser (each authorized participant) ──────────────────────────┐
│  Chat → Group call overlay (GroupCallView, real LiveKit client) │
│    ├─ publishes local mic/camera                                │
│    └─ JaraCallStage (only one device wins publish grant)        │
│         ├─ JaraHumanAvatar (WebGL GLB, blendshape lip sync)     │
│         │     preserveDrawingBuffer → canvas.captureStream()    │
│         │        └─► jara-video  ─┐                             │
│         ├─ jara-audio-bus ◄── /api/jara/tts (governed, 503 if   │
│         │   same stream → lip-sync analyser                     │
│         │        └─► jara-voice  ─┤                             │
│         └─ "Ask Jara" → message:new → governed responder        │
└───────────────────────────────────────┬─────────────────────────┘
                                        │  LiveKit SFU (Apache-2.0)
                       jara-video / jara-voice  +  human tracks
                                        │
              /api/livekit/jara-participant  (auth + membership +
              kill switch + Jara-is-member + single-publisher grant)
```
Limitations: low-fidelity face; 1:1 P2P calls carry no Jara track; no semantic turn-taking in the group stage (text turns); server TTS required for voice (else text-only).

### 4.2 Track 1 (recommended near-term) — browser-native photoreal, zero server GPU

```
Consented portrait (upload in Jara settings)
      │  one-time, seconds (GPU of the avatar build worker, or user's BYO key)
      ▼
LAM  ·  image → 3D Gaussian head  (Apache-2.0, ~one-shot, HF weights)
      │
      ▼
Browser tab  (mobile OK)
  GaussianSplatRenderer (MIT, npm: gaussian-splat-renderer-for-lam)
      │  ▲ blendshapes (52 ARKit) per frame
      ▼  │
  audio ─► server: LAM_Audio2Expression (Apache-2.0)
          Wav2Vec2 + style decoder → coefficients (~50 floats/frame)
          ▲
  /api/jara/tts (governed: auth + kill switch + rate limit)
      │
  captureStream → jara-video ─► LiveKit ─► all authorized participants
  same audio    → jara-voice ─► LiveKit ─► all authorized participants
  lip-sync      = same coefficients drive splat rig in-tab
```
- Same publisher, same authz/membership/kill-switch, same room, same AI label. Rollback = keep GLB path behind `NEXT_PUBLIC_JARA_RENDERER=glb|lam`.
- Additive work: LAM asset pipeline (build per-JARA-profile heads), `gaussian-splat-renderer-for-lam` integration, blendshape stream endpoint, perf budget on mid-tier Android (<2 GB free RAM).
- Risks: HF weight terms (Apache-2.0 stated for code; **weight card must be checked at integration time**), shader compile on weak GPUs, Bangla STT quality unchanged (server-side Whisper, governed).

### 4.3 Track 2 (premium/quality option) — server-GPU photoreal head

```
GPU worker (1 session/worker; container alongside LiveKit)
  FlashHead-Lite (Apache-2.0)   or   MuseTalk 1.5 (MIT)
  audio (PCM 16 kHz/24 kHz chunk) → H.264 frames 720×1280 / 512×512
      │
      ▼  RTP/publish via LiveKit server SDK (Node/Go) — or Mynah cored sidecar
LiveKit room "fc-<conversationId>" as participant identity jara-ai-system-001
  jara-video / jara-voice with isAI metadata, AI-labelled tiles
      │
FriendConnect web  ← identical to today, tiles just look photoreal
```
- Single-publisher grant, spectator mode, `isAI` metadata, tile labels — all reused unchanged.
- Mynah can be adopted almost verbatim as the worker host (`/offer`↔ room join glue via a small adapter), or a thin publisher built on `livekit/agents` (BSD-2/ALv2) for Python + FlashHead.
- Risks: GPU procurement (~6.5–8 GB VRAM × concurrent JARA sessions), LTX-Video VAE terms for FlashHead **Lite** (Pro avoids it), weight-download supply chain (pin hashes, mirror policy), one-session-per-worker scaling = N GPUs or queue.

### 4.4 Turn-taking (both tracks)

```
mic → VAD (Silero, MIT) → ASR (Whisper/faster-whisper, MIT)
     → Smart Turn v3.2 (BSD-2, end-of-turn model, multilingual)
     → governed responder (existing kill switch, membership, audit)
     → TTS stream → avatar driver → tracks
interrupt: VAD speech onset during JARA speech → cancel TTS+avatar mid-sentence → verbatim barge-in
```

## 5. Hardware & concurrency comparison (upstream-reported unless noted)

| Option | VRAM / session | Concurrent on 24 GB | FPS | Notes |
|---|---|---|---|---|
| Cycle 6 GLB renderer | 0 | n/a (user device) | 30–60 (browser) | weak GPUs fall back to labeled static frame |
| Track 1 (LAM, user device) | 0 server; ~1–2 GB client GPU | unlimited server-side | 30–60 | cost shifts to user's device; Android test required |
| wav2lipLS (mynah 256) | ~2 GB (+1.4 ASR) | 2–3 + LLM | ~full-rate | lowest floor |
| quicktalk | ~3.8 GB | 2–3 | ~35 @ 720×900 (3090) | template-video constraint |
| **FlashHead Lite** | ~6.4–6.6 GB | 2–3 (+ASR) | **96 FPS / 3× real-time (4090)** | LTX-VAE legal check |
| MuseTalk 1.5 | ~7.6–7.7 GB | 2 (+ASR) | 42–72 (3080Ti→4090) | MIT; easiest compliance |
| FlashHead Pro | ~8–12 GB (5090-class) | 1–2 | 25+ real-time | single-5090 real-time since 2026-11-30 |
| PersonaLive | ≥12 GB | 1 | 25 target, streaming | weight-license open items |
| SoulX-LiveAct | 2×H100/H200 (or 5090 @6 FPS) | 1 | 20 | **no code license — excluded** |
| LAM build worker (one-shot) | ~8 GB briefly | n/a | build <60 s | build-time only |

## 6. Security & privacy assessment

**Cycle 6 control plane (keep, do not weaken):** session-credential digests, per-account credential-stuffing limits, metrics/health bearer auth, socket per-packet revalidation, kill switch (`jara_disabled`), conversation-membership + `canSendInConversation` checks before any token mint, single-publisher grant (prevents duplicate-identity kick), no secrets in git, CI-only throwaway SFU credentials, AI labelling + `isAI` metadata on Jara's token, spectator fallback.

**New risks from adopting external engines:**

1. **Deepfake / consent misuse.** One-photo head generation (LAM) and FlashHead make impersonation one step easier. FriendConnect must (and already should) require: portrait-consent record (who built the avatar, license of the source photo), visible persistent "Jara · AI Assistant" disclosure (already rendered), and the existing Super-Admin kill switch. CyberVerse-style "recreate deceased person" demos are explicitly out of scope; the consent ledger must cover avatar builds exactly as it covers voice clones.
2. **Weight supply chain.** HF/ModelScope downloads at provision time: pin SHA-256, mirror policy (HF_ENDPOINT configurable — note mynah defaults to hf-mirror.com / ModelScope for CN), no runtime `latest`, hashes verified in CI (already the repo's pattern for `npm ci` — extend to weights).
3. **Data residency & third parties.** Current defaults keep all media on FriendConnect infra/LiveKit. **Do not** adopt: cloud avatars (Baidu Xiling, Xunfei, Vidu S1, Tavus, Bithuman, LemonSlice), browser-visible embeds, or any engine that phones home with audio/frames. All shortlisted tracks are fully self-hosted.
4. **GPL & custom licenses.** Janus (GPL-3), CyberVerse (GPL-3), LiveAvatar (AGPL), Duix (custom), LivePortrait/SadTalker weights (custom), Ten-Framework (ALv2+Agora conditions incl. non-compete vs Agora RTC), LiveKit turn models (LiveKit Model License — only within Agents). Any of these in-process = distribution obligations we do not want for a private product. Service-boundary use may be defensible case-by-case but **none are required** — shortlist avoids them all.
5. **Multi-tenant isolation.** Mynah: one worker = one session (good); LiveTalking: pool-per-avatar; OpenAvatarChat: context-per-handler. If running Track 2, run **one worker process per session** (container or port) rather than a shared worker with tenant state; avatar assets per session in tmpfs; wipe on teardown. Rate-limit avatar builds (LAM one-shot) like other expensive endpoints; audit-log every build.
6. **Cameraframes.** Group-call vision is undesigned; 1:1 vision path exists (`/api/jara/voice`, consent-gated, frames not persisted — verified in Cycle 2). Track 1 keeps vision server-side in `/api/jara/voice` only; never pipe call camera frames to third-party vision APIs by default.
7. **Prompt-injection via room chat.** Jara reads messages as prompt context; existing responder already scopes to governed system prompts + membership. No change required, but any "agentic subagent" adoption (OpenAvatarChat Beta / CyberVerse pattern) must keep tools off by default and Super-Admin-gated — **not proposed in this cycle.**

## 7. Recommended best-of-breed architecture

**Keep transport: LiveKit (Apache-2.0). Do not replace.**
**Keep control plane: existing auth + membership + kill switch + rate limits + single-publisher grant (Cycles 1–6). Do not rewind.**
**Swap the face, keep the skeleton:**

1. **Renderer (P1):** Track 1 — LAM one-shot head + LAM_WebRender (MIT) + LAM_Audio2Expression (Apache-2.0), rendered in-browser, published via **unchanged** `jara-media-publisher.ts` (encrypted frame path proven in Cycle 6 CI). Target: photoreal, mobile-capable, zero server GPU, Bangla/English by construction.
2. **Renderer (P2, parallel option):** Track 2 — FlashHead-Lite worker (Apache-2.0) or MuseTalk 1.5 (MIT) publishing `jara-video` into the same room; engage only if Track-1 quality disappoints on device or an "HQ mode" is offered to managed deployments.
3. **Turn-taking (P3):** Pipecat Smart Turn v3.2 (BSD-2) EOT model as a small service (or inline) feeding the group-stage responder; Silero VAD; verbatim barge-in that cancels TTS+avatar frames.
4. **Agent loop:** stay on the governed responder; optionally re-host it behind `livekit/agents` for tool use later (Super-Admin gated) — **not in P0–P3**.
5. **Body language:** remain honest — head/shoulders only in photoreal tracks; TalkingHead-style full-body remains a separate stylized mode (already effectively what GLB gives, at higher quality); no OSS realtime photoreal full-body exists today.

## 8. Integration feasibility vs Cycle 6 code

### 8.0 Cycle 6 — file-by-file source inspection (the baseline every comparison uses)

Opened at `b878af3` on 2026-12-02 (after the sandbox re-provisioned git metadata to `main` — the working tree was verified byte-identical to the remote tip before `git reset --hard` restored the branch; see Section 14). Line counts are physical lines.

| File | LOC | Role | What is verified | Honest limits |
|---|---|---|---|---|
| `src/lib/jara-media-publisher.ts` | 137 | Connects to `fc-<conversationId>` as Jara; publishes `canvas.captureStream()` (video) and `jaraOutgoingAudioTrack()` (audio); `reconnectPolicy: () => null` | CI `livekit-media-e2e` (run #46619061378): Bob received tile | Real devices/Safari/iOS captureStream behavior untested; canvas must stay visible/unpaused |
| `src/lib/jara-audio-bus.ts` | 83 | One Web Audio graph: TTS element → speakers + outgoing track + lip-sync analyser | CI media e2e (audio track published); analyser wired to GLB mouth | Browser speechSynthesis can never be captured (documented); no acoustic echo path for published voice |
| `src/lib/livekit-jara-token.ts` | 52 | `AccessToken`: `identity=JARA_ID`, `name='Jara · AI Assistant'`, `metadata={isAI:true,participantKind:'jara-ai'}`, **grants roomJoin+canPublish only**, `canSubscribe:false`, `canPublishData:false`, TTL 1h | 81/81 unit tests incl. tampered-secret rejection, `exp−nbf = TTL` (no `iat` claim in SDK) | TTL 1h — long-running calls rely on the SFU keeping the joined connection alive past token expiry (standard LiveKit behavior); no re-mint flow in the client |
| `src/app/api/livekit/jara-participant/route.ts` | 113 | The only path to a Jara publish token. Order of checks: 401 auth → 400 malformed (conversationId ≤191) → 403 not member/blocked → 403/503 kill switch → 409 Jara-not-a-member → 503 SFU unconfigured → **single-publisher listParticipants guard → 409 alreadyInCall** → mint | Integration tests (401/403/409 Jara-not-member/400) local+CI; single-publisher guard untested at integration level (needs live SFU with Jara present — exercised only in media e2e) | TOCTOU race: two devices can both list “Jara absent” and both mint before either joins — SFU duplicate-identity kick is the backstop; client surfaces failed join honestly, no corruption. `listParticipants` failure ⇒ proceed without check (documented) |
| `src/app/api/jara/tts/route.ts` | 58 | Governed TTS: 401 → kill switch (`calls`) → `rateLimit('jara-tts:<id>', 30/60s)` → 413 >1200 chars → 503 `{configured:false}` when no provider | Route build-time registered; governed gates unit-reviewed; **no provider-backed synthesis test exists anywhere** | One-shot base64 (no streaming) — long replies add latency; Bangla quality unmeasured (provider-dependent); 30 req/min per user is also the voice-call budget |
| `src/components/chat/JaraCallStage.tsx` | 378 | In-call stage: publish grant flow, spectator mode (“Spectating · Jara presents from another device” static badge, `isPublisherRef=false` blocks local synth ⇒ no double audio), “Ask Jara” via `message:new`, replies TTS'd via bus | CI e2e (Bob saw spectator state); type/lint/unit green | Text-turn only in group mode — **no VAD, no end-of-turn model, no mid-sentence barge-in for published replies** (1:1 `JaraVoiceCall` has barge-in; group does not); reply voice requires server TTS |
| `src/components/chat/GroupCallView.tsx` | 387 | Real LiveKit client (rewritten in Cycle 6; was a never-connected placeholder): joins, publishes mic/cam, subscribes/renders tiles, hidden audio `<audio play()>`, AI-labelled tiles via `isAI`, leave/cleanup | CI media e2e end-to-end | Jara's published tracks carry no simulcast; `adaptiveStream/dynacast` enabled for humans but Jara publisher uses neither |
| `src/components/jara/JaraHumanAvatar.tsx` | 380 | three.js GLB head, 52 ARKit-style blendshapes, blinks/breathing/mood, reduced-motion & low-resource modes, labeled SVG fallback, `preserveDrawingBuffer` + canvas handoff | Unit-tested lipsync math (`jara-lipsync`); build compiles; **pixel output never machine-verified** | Low-fidelity facemesh — the single largest perceptual gap vs researched alternatives |
| `src/components/chat/CallView.tsx` | 373 | Private 1:1 P2P WebRTC view; `isJaraPeer` renders local avatar, honest label (“private 1:1 calls cannot carry it as a track”) | Build/lint/type green | No Jara track possible in P2P (no relay) — by design; label is the mitigation |
| `socket-server.js` (relay region ~lines 960–1080) | unchanged this cycle | Signaling relay `call:*` events; `inCall` set; per-event block/permission re-check (`canInteract`); server-side call state transitions | Integration `socket-authz` | P2P-only signaling; group path does not use it |
| Control plane (Cycle 1–5, unchanged) | — | Session digests at rest, per-account stuffing limits, `canSendInConversation` block checks (all `isJaraId` peers pass), `assertJaraEnabled`, `rateLimit` budget, metrics/health bearer, CI throwaway SFU creds, `METRICS_TOKEN` | `test:security` 171/171; CI integration | Kill switch mid-call takes effect on TTS/responder requests; the *connection* Jara already published is not forcibly dropped (no SFU admin revoke wiring) — removal from conversation revokes on next token issue only |

Cross-cutting honest limits: (1) spectator grant is first-come-first-served with a TOCTOU window; (2) Jara hears nobody in group calls today (no STT/VAD in stage) — she responds to explicit “Ask Jara” messages only; (3) room JWTs are not re-validated mid-call at the application layer (SFU enforces); (4) no acoustic echo cancellation reference for Jara's own published voice returning via participants' speakers; (5) none of the above is observable as “human” until devices are tested.

| Cycle 6 asset | Track 1 | Track 2 |
|---|---|---|
| `JaraCallStage.tsx` (publish orchestration, spectator mode) | unchanged | unchanged |
| `jara-media-publisher.ts` (canvas→track, publish) | unchanged (canvas = splat renderer's canvas) | replaced by server-side publisher; **client code untouched** |
| `jara-audio-bus.ts` (one stream: TTS→speakers+bus+analyser) | unchanged | **deleted client-side path for JARA only if server owns voice; otherwise unchanged** |
| `jara-lipsync.ts` (amplitude→ARKit) | replaced by LAM_A2E coefficients in-tab (kept as fallback for GLB path) | obsolete for JARA |
| `JaraHumanAvatar.tsx` (GLB) | kept as `NEXT_PUBLIC_JARA_RENDERER=glb` fallback | kept |
| `POST /api/livekit/jara-participant` | unchanged | unchanged (same grant; worker joins as Jara) |
| `POST /api/jara/tts` | unchanged | unchanged (Triton audio → worker if Track 2) |
| Tiles/AI label, `isAI` metadata, 409 spectator | unchanged | unchanged |
| Kill switch / authz / rate limits | unchanged | unchanged |
| Rollback | flag flip → Cycle 6 | remove worker → Cycle 6 |

Estimated incremental work (engineering days, not calendar): Track-1 spike 3–5 (LAM build for one test portrait + renderer drop-in + coefficient wire), hardening + Android/iOS pass 3–5, Turn-taking service 2–4, Track-2 worker 5–8 + GPU procurement lead time.

## 9. Tests required to close the two-human acceptance (the real gate)

Run on **two physical devices on separate networks** (e.g., home Wi-Fi + mobile carrier), against a staging deployment with real TURN (coturn) and real providers. Never on a single host.

**Setup:** two real accounts (A=speaker, B=listener) + Jara in a group conversation; same for a private 1:1 conversation. Use the existing `scripts/livekit-verify.mjs` target env and the standalone staging server. Bangla test script + English test script prepared in advance; a moderator
 observer logs timestamps.

| # | Test | Pass criteria | What it proves / does not |
|---|---|---|---|
| 1 | A opens group call; B joins; Jara enters via stage | Both see Jara's tile labelled "Jara · AI Assistant" within 15 s of B joining | Track subscription across real NAT; AI labelling |
| 2 | A speaks Bangla sentence; B watches Jara lip-sync | Mouth motion tracks speech; skew < 150 ms (count frames vs audio) | TTS+A2E sync on real RTT |
| 3 | Same in English | same | i18n audio path |
| 4 | Interruption: A talks over Jara mid-reply | Jara stops within ~1 s; room hears no overlap | Barge-in end-to-end |
| 5 | Network switch mid-call (Wi-Fi→LTE on A) | Rejoin ≤ 10 s; no duplicate Jara identity (spectator holds or re-grant works) | Reconnect semantics, single-publisher grant |
| 6 | A toggles "mute Jara publish" mid-call | B loses Jara video/audio in ≤ 2 s; badge flips | Revocation of publish grant |
| 7 | B (spectator device, A published) refreshes | B never double-plays Jara; spectator badge appears | Double-audio suppression (Cycle 6 fix) |
| 8 | Document share during call (PDF) | File appears in thread for both; download works same conversation | Milestone's document-sharing criterion |
| 9 | Camera vision (1:1 private, experimental mode) | Jara comments only on consented frame; no persistence (check audit log) | "See with permission" gate |
| 10 | Calls-disabled kill switch mid-call | Jara stops responding to mention; UI shows disabled state within one poll interval | Super-Admin control works under load |
| 11 | 30-minute soak, 2 humans + Jara | No drift > 400 ms A/V; memory flat ±10 %; zero disconnects | Leak/stability |
| 12 | Poor network (throttled 1 Mbps / 2 % loss) | Degradation honest (low-fps or static fallback + label), never fake connect | Failure honesty |
| 13 | Private 1:1 call **with** Jara | Jara local render visible/audible; documented as local-only | 1:1 documented boundary |
| 14 | Private human 1:1 call | No fake Jara tile; P2P works; UI shows the honest note | Boundary preserved |
| 15 | Kill authority: Super-Admin removes Jara from conversation mid-call | Jara's tile disappears; room audio drops | Membership enforcement |

Evidence to collect per test: screen recording from both devices, `test-results/` Playwright traces for scripted variants, coturn/LiveKit server logs (ports, candidate types: relay vs srflx vs host), browser console dumps, and the audit table from `/api/jara/emergency` toggling.

## 10. Verified vs unverified vs blocked vs upstream-claimed

| Claim / capability | Status |
|---|---|
| LiveKit SFU boots, tokens validate, room lifecycle | ✅ verified in CI (`coturn-livekit-runtime`, `livekit-media-e2e`, run #46599290850) |
| Jara publishes `jara-video` + `jara-voice`; Bob receives tile + AI disclosure | ✅ verified in CI single-host fake media (NOT devices) |
| `/api/livekit/jara-participant` authz (401/403/409/400) | ✅ integration tests, local + CI |
| Unit tests (claims, grants, lip-sync math, rate budget) | ✅ 81/81 |
| Group call e2e honest-unconfigured disclosure (spec 04) | ✅ CI quality job |
| **Two devices / two networks / real TURN traversal** | ❌ **BLOCKED_EXTERNAL** — devices required |
| **Bangla speech recognition/synthesis quality with real providers** | ❌ **BLOCKED_EXTERNAL** — no Whisper/Piper access in sandbox |
| **Bangla & English full duplex conversation flow** | ❌ blocked (as above) |
| **Camera vision consented round-trip in production** | ❌ blocked (no vision provider configured) |
| **Track-1 (LAM) build & in-browser render** | ❌ blocked this cycle (research only; needs a LAM build environment + portrait consent fixture) |
| **Track-2 (FlashHead/MuseTalk) on GPU** | ❌ blocked — no GPU in sandbox; numbers above are upstream-reported (FlashHead Lite = 96 FPS/4090; MuseTalk = 42–72 FPS) |
| Hand/full-body photoreal real-time | ❌ does not exist upstream today |
| "Conversational latency ~200 ms" (Mynah marketing) | ⚠️ upstream-reported; not reproduced |
| "Production-ready" (ai-avatar-system) | ⚠️ self-claimed; treat as unproven |
| PersonaLive / LiveAct streaming quality | ⚠️ upstream demos; code Apache-2.0/none — LiveAct excluded (no license) |
| LAM weight license on HF | ⚠️ code Apache-2.0; **weight model-card must be verified at integration** (cannot reach huggingface.co from this environment) |
| FlashHead Lite usable commercially | ⚠️ code Apache-2.0; LTX-Video VAE under Lightricks terms — legal check required |
| LiveKit semantic-turn models | ❌ not open source (LiveKit Model License) — Pipecat Smart Turn (BSD-2) chosen |
| CI green ⇒ milestone complete | ❌ false; acceptance criteria require devices (Section 9) |

## 11. Mandatory-repository coverage statement

| # | Mandatory repo | Investigated | Outcome |
|---|---|---|---|
| 1 | honwee/mynah | ✅ full source/API/licensing | Track-2 host reference; adopt licensing practice |
| 2 | datascale-ai/opentalking | ✅ tree + interrupt source | orchestration reference; too heavy to embed |
| 3 | HumanAIGC-Engineering/OpenAvatarChat | ✅ tree + handlers + WebUI | duplex loop + camera-agent reference |
| 4 | vladimirvalcourt/cyberverse | ✅ | low-star GPL-3 copy → canonical = dsd2077/CyberVerse; rejected (license/ethics) |
| 5 | RRUmRR/CyberVerse2 | ✅ | empty-star GPL-3 copy; rejected |
| 6 | anthony-rm/livetalking | ✅ | course fork; canonical = lipku/LiveTalking; reference only |
| 7 | PunithVT/ai-avatar-system | ✅ | WS-chunk transport, MIT; reference only |
| 8 | Soul-AILab/SoulX-FlashHead | ✅ | **Track-2 engine candidate** (Apache-2.0) |
| 9 | Soul-AILab/SoulX-LiveAct | ✅ | excluded — **no LICENSE** |
| 10 | aigc3d/LAM | ✅ | **Track-1 engine** (Apache-2.0) |
| 11 | aigc3d/LAM_Audio2Expression | ✅ | **Track-1 audio→ARKit driver** (Apache-2.0) |
| 12 | ath92/realtime-avatar | ✅ | Track-1 architectural proof (MIT, 2★) |
| 13 | ZoreAnuj/nosi | ✅ | excluded — batch, not realtime, unproven (0★) |
| 14 | pipecat-ai/pipecat | ✅ | **turn-taking/barge-in brain** (BSD-2-Clause) |
| 15 | livekit/agents | ✅ | agent loop candidate; note bundled turn models non-OSS |
| 16 | versatica/mediasoup | ✅ | transport rejected — LiveKit chosen, ISC license |
| 17 | meetecho/janus-gateway | ✅ | transport rejected — **GPL-3.0** |
| 18 | pion/webrtc | ✅ | keep in pocket for Go sidecar publishing (MIT) |
| 19 | jitsi/jitsi-meet | ✅ | product, not component; rejected |

Exclusions with reasons: #9 (no license), #13 (not real-time, 0★), #16–19 (transport already settled: LiveKit Apache-2.0), #4–6 (GPL copies / forks of canonical projects; canonical analyzed, licenses incompatible or shape wrong).

## 12. Prioritized implementation roadmap

| Priority | Item | Depends on | Rollback |
|---|---|---|---|
| **P0** | Two-device/two-network acceptance run of **Cycle 6 as-is** (Section 9, tests 1–8, 13–15) | devices + staging + TURN + provider keys | n/a (verification) |
| **P1** | Track-1 spike behind `NEXT_PUBLIC_JARA_RENDERER=lam`: LAM build for the shipped Jara persona + WebRender drop-in + LAM_A2E stream; keep GLB default | P0 or parallel; consent artifact for Jara's portrait | unset flag → Cycle 6 |
| **P1** | Legal review: FlashHead Lite LTX-Video VAE, LAM/FlashHead HF weight cards, Smart Turn BSD-2 attribution | — | n/a |
| **P2** | Smart Turn v3.2 EOT endpoint + Silero VAD; verbatim barge-in in group stage; Bangla/English script tests | P0 | disable flag → current behavior |
| **P2** | Android/iOS Safari soak of splat renderer (Track 1) + captureStream publishing | P1 | GLB fallback |
| **P3** | Track-2 option: FlashHead-Lite worker container publishing into `fc-<id>` room (pin weight hashes; one worker per session); offer "HQ" to managed tenants only | P1 legal + GPU | delete worker → Track 1/Cycle 6 |
| **P3** | Group-call vision (consented, spectator-safe) in 1:1 path first, then group; never default-on | P0, legal | remove route usage |
| **P4** | Optional: re-host governed responder inside `livekit/agents` for tool use; Super-Admin gated | P2 | revert to message responder |
| **P4** | PWA/device matrix run incl. low-end Android + iOS 17+; measure fps/VRAM/battery | P1–P3 | — |
| **P5** | Update `docs/JARA_LIVE_AVATAR.md` + ADRs; PR #28 body evidence; only then acceptance claim | P0–P4 | — |

## 14. Addendum — provenance of this investigation (2026-12-02)

- The sandbox re-provisioned between turns and reset `.git` to `main` (`896f24f`) with all Cycle 1–7 work appearing as uncommitted changes. The working tree was verified **byte-identical** to remote tip `b878af3` by hashing every file the diff named (55 files, 0 mismatches; the 43 tracked modifications also diffed empty). The branch was restored with `git reset --hard b878af3`; nothing was lost, re-created, or force-pushed.
- All repository facts (stars, licenses, push dates, issues, releases) were queried live from `api.github.com` on 2026-12-02. GPU/FPS figures labeled “upstream” were taken from READMEs and were **not** reproduced in this environment (no GPU). Model-weight licenses hosted on Hugging Face/ModelScope could not be reached from this sandbox and are marked UNVERIFIED where load-bearing (LAM, FlashHead Lite/LTX, PersonaLive's SD-vae base, EchomiMIC weights).
- Claims tied to FriendConnect runtime were verified against the working tree and CI runs cited inline; claims that would require devices, networks, GPUs, or provider accounts are listed as BLOCKED in Section 10, not asserted.

## 13. Honest closing statement

- JARA is **not** today a "human-realistic digital human". It is a disclosed AI avatar with real-time WebGL rendering that CI proves can enter a LiveKit call and be seen/heard by other authorized participants.
- The fastest credible path to "genuinely expressive, human-like, real-time participant" is **Track 1** (LAM) for quality-per-cost, with **Track 2** (FlashHead/MuseTalk) as the HQ option, and **Smart Turn** closing the turn-taking gap — all on the existing Cycle 6 skeleton, none of it merged, nothing deployed.
- Nothing in this document authorizes merge, deploy, production config, or deletion of anything. Owner decisions recorded in Cycles 1–6 (Prisma Option B, chat-service preservation, ci.yml branch entry pending merge) all still stand.
- PR #28 remains open. Acceptance remains unclaimed until Section 9 passes on real devices and networks.
