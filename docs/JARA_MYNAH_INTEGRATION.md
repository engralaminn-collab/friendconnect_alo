# Mynah + open-source realtime avatars: evaluation and integration

**Reviewed:** 2026-12-02 UTC. Repository facts for Mynah were checked against a
fresh clone of <https://github.com/honwee/mynah>; the peer table records the
licenses and capability claims taken from each project's own README.

**Question this answers:** "Why not use <https://github.com/honwee/mynah> with
this project? Find more open-source projects of this type, and if possible build
our own system."

**Short answer:** Mynah is the right *shape* of missing piece (a transported,
server-rendered, lip-synced avatar) and the wrong *shape* of dependency (a Go
service plus GPU workers, not a library). It is now integrated as an **optional
provider** behind `JARA_AVATAR_PROVIDER=mynah`. Jara's own system — governed
call sessions, consent, STT/LLM/TTS, the Three.js avatar, LiveKit publishing —
remains the default and the fallback. Nothing about a default deployment
changed.

---

## 1. Why Mynah was not embedded

Mynah is not a package you import; it is a deployment:

| Fact (verified in the clone) | Consequence for FriendConnect |
|---|---|
| Go `cored` binary: `--listen`, `--worker`, `--tts`, `--db`, `--admin-listen` flags | Must run as its own process/container. There is no `go get` library seam. |
| Browser talks **WebRTC**: `POST /channel/offer` (or `/offer`), then a `chat` data channel | Integration is a media peer connection, not an HTTP render job. |
| Channel routes exist **only with `--db`** | A channel slug without a database silently 404s — the sidecar compose therefore requires `--db`. |
| Avatar workers are Python + NVIDIA GPU; one worker serves roughly one live session | Adds GPU cost and a second capacity model next to LiveKit. |
| Admin listener defaults to `127.0.0.1:9080`, separate from visitor listeners | We never publish it; the compose file omits it entirely. |
| Mic capture requires a secure origin (`--tls-listen` exists for this) | Production needs HTTPS in front of `cored`. |
| Upstream ships TTS, turn detection and ASR workers | Mynah can own the whole conversation — which is exactly the duplicate-audio trap. |

Embedding any of that inside a Next.js route would mean running a Go media
server and a GPU worker inside the web app's process boundary. That is worse for
ops, worse for blast radius, and impossible to test in this repo's CI. A sidecar
is the only honest shape.

## 2. What was actually built

| Piece | File | Purpose |
|---|---|---|
| Provider config + capability | `src/lib/jara-mynah.ts` | Env parsing, browser-safe projection (never leaks the token), clamping, honest `configured`/`reason`, audio-ownership decision, short-lived ticket mint/verify, session grant. |
| Browser transport | `src/lib/jara-mynah-client.ts` | Vendored ~250-line WebRTC client implementing Mynah's documented contract, plus an independent WebGL chroma keyer. No SDK bundle dependency. |
| Renderer | `src/components/jara/JaraMynahAvatar.tsx` | Mounts the stream, keys out the green screen, plays Mynah audio only in `mynah` mode, reports a labelled fallback. |
| Provider switch | `src/components/jara/JaraHumanAvatar.tsx` | New optional `provider`/`mynah` props. Default `local` = byte-identical behaviour. |
| Hook | `src/hooks/useJaraMynah.ts` | Server-first resolution: status-summary → session ticket → ready. |
| Session API | `src/app/api/jara/mynah/session/route.ts` | Auth + rate limit + audit wrapper over `issueJaraMynahSessionGrant`. |
| UI wiring | `JaraChat.tsx`, `JaraVoiceCall.tsx` | Avatar strip, audio/video call stage, status line, honest fallback label. |
| Duplicate-audio guard | `src/lib/jara-call-session.ts`, `JaraVoiceCall.tsx` | `ttsProvider: 'mynah-realtime'` + client skip so the reply is spoken once. |
| Tests | `tests/jara/mynah.test.ts`, `tests/jara/mynah-routes.test.ts` | 11 cases: defaults, gating, clamping, tickets, fail-closed, no token disclosure. |
| Deployment | `docker-compose.mynah.yml` | Optional `mynah` profile: cored + avatar + tts + turn, loopback-bound, admin port absent. |

### Audio ownership (the bug this design exists to prevent)

Mynah speaks on its own RTP track. If Jara also synthesises the same reply the
caller hears it twice, slightly out of phase.

| `JARA_MYNAH_AUDIO` | Mynah audio | Jara TTS | Use when |
|---|---|---|---|
| `jara` (default) | muted | authoritative, published as `jara-voice` | Jara's voice/personality/language must stay in control |
| `mynah` | played | skipped (`ttsProvider: 'mynah-realtime'`) | Mynah's voice is the product |

`shouldSuppressJaraTts()` requires the provider to be **enabled**, not just the
env value to be set, so a stale `audio=mynah` can never silence a working Jara.

## 3. Configuration

```bash
JARA_AVATAR_PROVIDER=mynah
JARA_MYNAH_ENDPOINT=https://avatar.example.com    # browser-reachable cored origin
JARA_MYNAH_CHANNEL=support-desk                   # requires cored --db
JARA_MYNAH_TOKEN=…                                # optional shared channel token
JARA_MYNAH_TOKEN_SECRET=…                         # enables per-user 120 s tickets
JARA_MYNAH_AUDIO=jara                             # jara | mynah
JARA_MYNAH_ALLOW_VISITOR_MIC=false
JARA_MYNAH_BACKGROUND_URL=                        # optional composite background
JARA_MYNAH_CHROMA_KEY=#00b140
```

Unset `JARA_AVATAR_PROVIDER` (or set `local`) and the entire feature is inert:
no request leaves the app, no component mounts Mynah, and the tests that pin
`getRendererCapability()` to `browser_fallback` still pass.

## 4. Security decisions

1. **Shared tokens never reach the browser from this app.** Channel tokens are
   long-lived and shared; embedding one in a page lets every visitor extract it.
   With `JARA_MYNAH_TOKEN_SECRET` set, the app mints a 120-second, user-bound,
   HMAC-signed ticket instead. Without it, the API answers
   `mode: "public-token"` and manufactures nothing.
2. **Channel-less `/offer` is refused.** Upstream `/offer` has no token check, so
   exposing it would let anyone consume the GPU on our bill.
3. **Anonymous callers are rejected** (401) and the endpoint is rate-limited to
   10/min/user; ticket issuance is audited via `writeJaraAudit`.
4. **The admin listener is not published** in the compose file.
5. **Capability is honest.** When Mynah is unreachable or at capacity (429/503),
   the UI says so and renders the built-in 3D avatar. It never shows a blank
   frame or claims to be connected.
6. **Known limitation (documented, not hidden):** the ticket is only as strong as
   the upstream check. `cored`'s channel token comparison is a shared-secret
   equality check, so the ticket is *our* short-lived credential unless the
   deployment also puts a ticket-aware proxy in front of `/channel/offer`. Treat
   tickets as a large reduction in exposure, not authentication of the visitor.

## 5. Deployment shape

`docker-compose.mynah.yml` (profile `mynah`) runs cored, the avatar worker, the
TTS worker and the turn detector. Requirements:

- An NVIDIA GPU host with `nvidia-container-toolkit` for the avatar worker.
- HTTPS termination in front of `cored` (mic + camera permissions require a
  secure origin), with `JARA_MYNAH_ENDPOINT` pointing at it.
- A reachable UDP path to browsers, or `--ice-tcp` on a forwarded port for
  NAT'd GPU-rental hosts.
- `--db` enabled, because channel tokens are enforced by channel routes.

Capacity is one avatar worker per live session. Budget it separately from
LiveKit, and set `JARA_MYNAH_CHANNEL` capacity upstream.

## 6. Comparable open-source projects

Every row is a real repository; licenses and capability claims come from the
project's own README. "Fit" is my assessment for *this* codebase, not their
quality.

| Project | License | What it is | Realtime transport | Fit for FriendConnect |
|---|---|---|---|---|
| [honwee/mynah](https://github.com/honwee/mynah) | Apache-2.0 | Go realtime core + GPU workers, admin console, channels, RAG, voice cloning | WebRTC (`/channel/offer`) | **Implemented here** (this document). Best match: browser SDK, channel access control, chroma output. |
| [datascale-ai/opentalking](https://github.com/datascale-ai/opentalking) | **Apache-2.0** (verified in `LICENSE`) | Orchestration for realtime digital humans; pluggable Wav2Lip/MuseTalk/QuickTalk/FlashHead, mock + CPU mode | WebRTC | **Correction to the first draft:** this is not a peer of OmniRT but its *front end*. It duplicates Jara's session/consent/KB layer, so we adopt neither it nor its UI — but its **FlashTalk WebSocket backend contract** is adopted (`jara-flashtalk.ts`). |
| [datascale-ai/omnirt](https://github.com/datascale-ai/omnirt) | **MIT** (verified in `LICENSE`) | Model runtime: TTS → audio-driven avatar → realtime serving; CUDA and Ascend 910B | **WebSocket** (FlashTalk-compatible `init`/`AUDI`/`VIDX`) | **Implemented here.** The better fit of the two: audio-driven only, so Jara keeps the conversation and there is no duplicate-voice problem (see §7). |
| [Lynpoint/CyberVerse](https://github.com/Lynpoint/CyberVerse) | see repo | WebRTC digital-human agent framework: persona memory, tools, RAG, local + cloud avatar backends | WebRTC | Closest to a "whole assistant"; would duplicate Jara's session/consent layer. |
| [PunithVT/ai-avatar-system](https://github.com/PunithVT/ai-avatar-system) | see repo | Pipeline: Whisper → Claude/GPT/Ollama → Chatterbox TTS → MuseTalk, Docker/AWS | async pipeline | Good batch/render recipe, not a live session server. |
| [birhantprkc/ai-avatar-system](https://github.com/birhantprkc/ai-avatar-system) | see repo | Avatar platform with barge-in, local/Ollama, multilingual cloning | app-level | Interesting barge-in patterns; no channel/tenant model. |
| [OpenTalker/SadTalker](https://github.com/OpenTalker/SadTalker) | Apache-2.0 | Single-image + audio talking head | offline | Fine for recorded clips; not low-latency conversation. |
| [TMElyralab/MuseTalk](https://github.com/TMElyralab/MuseTalk) | MIT | Real-time lip-sync (latent inpainting) | model | The usual worker choice behind a realtime server. |
| [bytedance/LatentSync](https://github.com/bytedance/LatentSync) | Apache-2.0 | Audio-conditioned lip-sync | model | Higher fidelity, not the lowest latency. |
| [MeiGen-AI/InfiniteTalk](https://github.com/MeiGen-AI/InfiniteTalk) | Apache-2.0 | Long-form audio-driven talking video | model / worker | Already referenced by `JARA_GPU_WORKER_URL` docs. |
| [MeiGen-AI/EchoMimicV3](https://github.com/MeiGen-AI/EchoMimicV3) | Apache-2.0 | Unified audio+pose-driven human animation | model | Heavier; good for produced video, not per-turn chat. |
| [antgroup/ditto-talkinghead](https://github.com/antgroup/ditto-talkinghead) | see repo | Streaming talking head, ONNX/TensorRT | model | Very fast; needs its own serving layer. |
| [Rudrabha/Wav2Lip](https://github.com/Rudrabha/Wav2Lip) | **non-commercial** | Classic lip-sync | model | **Do not ship.** License is research-only. |

**Conclusion on "build our own":** we already have it at the application layer —
consent-gated sessions, barge-in, latency telemetry, an ARKit-blendshape 3D
avatar, amplitude-driven lip-sync and canvas→LiveKit publishing. Rewriting
Mynah's Go/Python/GPU stack in Next.js would be a multi-month project with a
worse result. The valuable addition was the *seam*, and that is what this change
delivers: one switch, one honest fallback, no duplicate audio.

## 7. What is verified vs. not

**Verified in this repo:** typecheck, 11 new unit/route tests, the existing
`tests/jara/*` suite (63 tests) still passing, and that the default provider
path is unchanged.

**Not verified here:** an actual Mynah deployment. This sandbox has no GPU, no
`cored` binary and no reachable avatar worker, so the WebRTC path is covered by
contract-level tests only. Before enabling in production: deploy the sidecar,
confirm `/channel/{slug}/config` returns `access_mode`, confirm 429/503 handling
under load, and check the chroma key against the specific avatar worker's green
screen colour (Mynah's default is RGB `0,177,64`).

---

## 7. FlashTalk WebSocket renderer (OmniRT / OpenTalking)

Added after the Mynah work, from a request to evaluate
[datascale-ai/opentalking](https://github.com/datascale-ai/opentalking) and
[datascale-ai/omnirt](https://github.com/datascale-ai/omnirt).

### 7.1 They are one stack, not two alternatives

OmniRT's own README states the relationship: *"OpenTalking is one important
validation client. Persona packages, knowledge bases, customer pages, and
business workflows belong in upper-layer systems."* OpenTalking is the
orchestration/UI layer; OmniRT is the model runtime beneath it.

FriendConnect **already is** OpenTalking's layer — governed sessions, consent,
STT/LLM/TTS, UI. Adopting OpenTalking would duplicate exactly the parts we
govern. What we lacked was a photoreal face, which is OmniRT's job.

### 7.2 Why this fits our governance model better than Mynah

The FlashTalk server is **audio-driven, not conversation-driven**: no LLM, no
ASR, no session auth. It is a face that animates from PCM you hand it.

| | Mynah | FlashTalk / OmniRT |
|---|---|---|
| Transport | WebRTC (`/channel/offer`) | WebSocket (`ws://…:8765`) |
| Owns the conversation | Yes | **No** |
| Duplicate-audio arbitration | Required (`JARA_MYNAH_AUDIO`) | **Not applicable** — Jara owns the only voice |
| Access control upstream | Channels, token/domain/CIDR | **None** — must be network-isolated |
| Hardware | CUDA | CUDA or Ascend NPU |
| Jara integration | Browser-side provider | **Server-side renderer mode** |

### 7.3 What was implemented

| Piece | File | Purpose |
|---|---|---|
| Protocol | `src/lib/jara-flashtalk.ts` | `init`/`AUDI`/`VIDX` codec, framing maths, bounds-checked frame parser, PCM re-chunking, resampling. |
| Renderer | `src/lib/jara-flashtalk-renderer.ts` | Socket lifecycle, handshake, audio pacing, frame delivery, honest capability. |
| Wiring | `src/lib/jara-renderer.ts` | New `flashtalk_ws` mode inside the existing `JaraAvatarRenderer` boundary. |
| Status | `/api/jara/status-summary` | Exposes `flashTalk` capability next to `renderer`/`avatar`/`voice`. |
| Tests | `tests/jara/flashtalk-protocol.test.ts`, `tests/jara/flashtalk-renderer.test.ts` | 31 cases covering framing, hostile payloads, pacing, lifecycle. |

No Python, no Go, no vendored app layer: the whole integration is a ~600-line
TypeScript client against a socket.

### 7.4 Protocol details the README omits

Read from `model_backends/flashtalk/flashtalk_ws_server.py`:

```
1. →  {"type":"init","ref_image":"<base64 PNG>","prompt":"…","seed":9999}
   ←  {"type":"init_ok","frame_num":29,"motion_frames_num":1,"slice_len":28,
       "fps":25,"height":704,"width":416}

2. →  b"AUDI" + int16le PCM       # EXACT byte length required
   ←  b"VIDX" + u32le(n) + [u32le(jpeg_len) + jpeg] × n

3. →  {"type":"close"}   ←  {"type":"close_ok"}
```

Four traps, all defended against in code and pinned by tests:

1. **`AUDI` length is exact.** The server rejects any payload whose PCM body is
   not `slice_len × sample_rate ÷ fps × 2` bytes. TTS buffers must be
   re-chunked, never sent as-is (`PcmChunker`).
2. **`init_ok` does not report `sample_rate`.** The producer uses
   `infer_params["sample_rate"]`. The renderer takes it from config, flags that
   it was assumed, and re-derives all framing from whatever the server *does*
   report.
3. **The shipped `fps` is 25, not 20.** Two upstream constants agree:
   `AUDIO_CHUNK_SAMPLES = SLICE_LEN * SAMPLE_RATE // TGT_FPS  # 17920` is only
   true for 28 × 16000 ÷ **25**, and `AUDIO_END_IDX = 8 s × 25 fps = 200`
   matches its own comment. An arithmetic check in `planFlashTalkAudio` is what
   caught this; a wrong `fps` does not error, it makes the mouth move at the
   wrong speed.
4. **Frames are JPEG batches, not a video track.** `n_frames` and each
   `jpeg_len` are validated against the buffer before slicing, so a truncated
   or hostile message throws instead of reading out of bounds.

### 7.5 Configuration

```bash
JARA_FLASHTALK_WS_URL=ws://127.0.0.1:8765   # server-side only
JARA_FLASHTALK_REF_IMAGE=<base64 PNG>       # portrait to animate (required)
JARA_FLASHTALK_FPS=25                       # must match the deployment
JARA_FLASHTALK_SAMPLE_RATE=16000
```

Unset `JARA_FLASHTALK_WS_URL` and nothing changes: `getRendererCapability()`
still reports `browser_fallback`, and the existing tests that pin that default
still pass. An explicitly configured GPU worker or LiveKit avatar agent still
takes precedence, so existing deployments are unaffected.

A configuration whose framing cannot produce whole samples per chunk (e.g.
`FPS=30` with the default frame counts) is reported as **not ready** with the
reason, rather than starting and failing one chunk at a time.

### 7.6 Security

- **The protocol has no authentication.** Bind the socket to a private network
  and never expose port `8765`. Only the Next.js server dials it; the browser
  never sees the URL.
- Frame payloads are treated as untrusted: magic bytes, frame count, per-frame
  length and total size are all bounded before allocation.
- `probeRendererHealth()` deliberately reports `reachable: false` for this mode
  with an explanatory detail. The only HTTP-ish surface is the control socket,
  and "TCP connected" is not evidence a 14B model is loaded — claiming
  otherwise would be exactly the dishonesty the rest of this boundary avoids.

### 7.7 Weights are a separate licensing question

OmniRT is MIT and OpenTalking is Apache-2.0, but the checkpoints
(`SoulX-FlashTalk-14B`, `soulx-flashhead-1.3b`, …) ship separately under their
own terms — the same trap as OpenTalking's `wav2lip` backend, which this repo's
own `docs/audit/CYCLE_7_DIGITAL_HUMAN_RESEARCH.md` already flags as
non-commercial. **Review the weight licence before production**, independently
of the code licence.

### 7.8 Verified vs. not

**Verified here:** typecheck, 31 new tests (framing maths, hostile VIDX
payloads, exact-chunk pacing, resampling, handshake lifecycle, honest
capability), the 127-test `jara` + `unit` suites, and that the default
capability remains `browser_fallback`.

**Not verified here:** a real OmniRT deployment. There is no GPU and no model
weights in this sandbox, so no frame has ever been rendered. Before enabling:
confirm the deployed `fps`/`sample_rate` from its `init_ok`, and check the first
second of speech — the server conditions each chunk on a rolling
`cached_audio_duration` window, so priming/pacing behaviour should be measured
rather than assumed.
