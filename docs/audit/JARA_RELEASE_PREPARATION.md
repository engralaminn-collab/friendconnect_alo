# JARA review and release preparation — 2026-12-27

Branch `arena/a0050f7a-friendconnect-alo` from `caa32309bf16d62925a1cac3699dfa128c9d7016`. At inspection, `git ls-remote origin refs/heads/main` matched that exact SHA. A review commit on this branch must not be confused with a tested or deployed release. No production access, restart, data migration or deployment authorized.

## Configuration inventory (names only; never put secrets in review)

Required for production JARA media: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `REDIS_URL` (a healthy real Redis instance is mandatory for strict publisher mint lock), existing app/database/session secrets. Optional private providers: `OLLAMA_URL`, `OLLAMA_MODEL`, `WHISPER_STT_URL` or `JARA_ASR_URL`, `PIPER_TTS_URL` or `JARA_TTS_URL`. Keep all AI/voice endpoints private and authenticate their network access; URL configuration alone is not a health probe. Do not set `JARA_VOICE_USE_OPENAI` or `AI_ALLOW_EXTERNAL_PRIVATE_CONTENT` for private self-hosted-only deployments. JARA voice/audio subscription for groups remains disabled regardless of group-admin approval until individual consent, revocation and SFU enforcement are tested. A healthy Redis lock alone does not reserve the publisher through SFU join; full room-lifecycle reservation remains open.

Current browser avatar uses `public/avatar/facecap.glb` with provenance notes in `public/avatar/NOTICE.md`. An independent production asset-rights review is still required; substitute only a legally cleared ARKit-compatible model via `NEXT_PUBLIC_JARA_AVATAR_GLB_URL`. The original procedural SVG fallback has no external avatar/model assets. Do not ship LiteAvatar or Avatarz sample model/face weights without separate production rights and benchmark proof.

## Acceptance and rollback checklist

1. Stage with isolated database and explicitly approved model/asset licenses; record measured CPU/RAM, sustained FPS, latencies, sync error, browser devices and 30-minute calls. Test Bengali/English, interruptions, consent withdrawal, reconnect and failure fallback. Document that no extra cloud inference is invoked.
2. Run `npm ci`, `npm run schema:check`, `npm run lint`, `npm run typecheck`, `npm run test:unit`, `npm run test:security`, `npm run build`, `npm run test:integration`, `npm run test:e2e`, `node --check socket-server.js` on the exact review SHA in CI. Run MySQL/Redis/LiveKit/Coturn jobs separately; do not count skipped jobs as passed.
3. Owner verifies target host, Nginx/PM2 topology and current deployed SHA. Snapshot database and uploads; test restore in isolation; record rollback SHA and migration compatibility. This branch does not alter schema, but historical parity/migration state must still be checked on production-shaped data.
4. Only after owner approval and all gates, deploy the exact SHA; confirm health, real calls and revocation, and monitor errors. If degraded, stop new release, restore prior app revision and, only if migration compatibility requires it, execute the pretested database restore plan. No live rollback was tested here.

Local evidence: `schema:check` PASS (53 models, 599 columns), lint/typecheck/build PASS; unit 148/148, security 186/186, integration 77 PASS / 1 SKIP (78 total); E2E 15 browser launch failures (Chromium binary absent), 1 PASS, 1 SKIP. `node --check socket-server.js` PASS. CPU model inference and production acceptance NOT PERFORMED. See `JARA_REALTIME_AVATAR_EVALUATION.md` and `JARA_LIVE_ACCEPTANCE_REPORT.md`.
