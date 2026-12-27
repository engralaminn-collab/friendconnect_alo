# JARA provider evaluation — 2026-12-27

Latest GitHub release tags were queried using `gh api repos/<owner>/<repo>/releases/latest`; these are repository metadata, **not** installed versions, audited compatibility or license approvals. No candidate was installed or benchmarked. License and asset redistribution rights require review against the exact chosen release/model before deployment.

| Candidate | Latest release tag observed | Decision for this 2-CPU/3.8-GiB sandbox |
|---|---|---|
| Ollama | v0.40.26 | Existing gateway adapter; candidate for private CPU inference, not installed |
| llama.cpp | v1.2.0 | Alternative, do not install alongside Ollama without benchmark |
| LocalAI | not checked (documentation outside allowed GitHub registry) | Alternative, protocol/license unverified |
| Open WebUI | v0.14.3 | Optional management UI only; never replace FriendConnect UI |
| PocketPal AI | v1.25.1 | Device-side option, not a production server requirement |
| whisper.cpp | v1.9.6 | Candidate STT; HTTP `/inference` protocol must be matched |
| Silero VAD | v6.3 | Candidate VAD, not yet integrated |
| Pocket TTS | v4.0.1 | English candidate only; no Bangla claim |
| Piper GPL fork | v1.9.2 | Bangla candidate, GPL impact and voice license not cleared |
| TalkingHead | v1.8.2 | Browser avatar candidate, asset/model rights pending |
| HeadAudio | v1.1.0 | Browser animation candidate, protocol pending |
| three-vrm | v3.7.0 | Browser VRM alternative, asset rights pending |
| LiveKit Agents | livekit-agents@1.9.7 | Optional worker design; local STT/LLM/TTS adapters not deployed |
| Pipecat | v1.19.0 | Alternative pipeline, no install |
| SearXNG | GitHub latest-release endpoint 404 | Optional self-hosted search; version/license not verified |

Qwen3.5 2B/4B/9B exact model artifacts, quantization, license, memory and tokens/s **not verified**; do not select a 9B model for this host by guesswork. Piper `bn_BD-google-medium` and Indic Tiny TTS Bengali voice artifacts, license and CPU latency **not verified** (Hugging Face not reachable from this sandbox). No provider was selected for production. Existing pinned application library versions are in `package-lock.json`; none of the above service tags was installed by this phase.

Selection gate: obtain exact artifact hashes/licensing, verify private-interface binding and authenticated proxy, measure actual CPU peak/throughput/first-audio latency, test data isolation and prompt injection, then compare Bangla intelligibility with consented listeners. No external paid fallback or hidden remote routing.
