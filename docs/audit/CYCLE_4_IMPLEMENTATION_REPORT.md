# Cycle 4 — Audit & Implementation Report (2026-12-01)

**Branch:** `arena/ab5255d9-friendconnect-alo` · **Base:** `896f24fbfbdc27885d44fedb27796e6753ef7f60` · **Commit:** `c029edf` (+ `e8cf051` test/ADR additions)

## Theme: close the remaining directive gaps — real avatar renderer, authz consistency, ADR coverage, test gaps

### Findings & fixes (all implemented this cycle — Cycle 4 repairs as directed)

1. **Jara avatar was a placeholder-quality 2D SVG presented as the avatar.** The prior
   `JARA_LIVE_AVATAR.md` truthfully admitted the "full-body office" avatar was not a real
   render. Directive (D) forbids reporting placeholder/SVG as a done avatar.
   - **Fix (implemented):** new `JaraHumanAvatar` — a real-time WebGL 3D renderer
     (`three@^0.187`): loads the photoscanned human head `public/avatar/facecap.glb`
     (52 ARKit-style blendshapes; KTX2 skin transcoded same-origin from
     `public/avatar/basis_transcoder.{js,wasm}`, Apache-2.0 Basis Universal).
     Per frame: amplitude-driven pseudo-phoneme lip sync, human-cadence blinks,
     breathing sway, mood-aware brows/eyes. `prefers-reduced-motion` and a `lowResource`
     static-frame mode are honored. The face is labeled "Jara · AI Assistant" on-canvas
     and never presented as a human.
   - The lip-sync math is a pure, deterministic module (`src/lib/jara-lipsync.ts`) with
     8 unit tests.
   - Wired into `JaraVoiceCall` (default; the SVG office avatar remains only as an
     explicitly labeled fallback when WebGL/model load fails) and into the WebRTC call
     view (`CallView.tsx`), replacing the canvas-SVG avatar there.
   - **Honestly not done:** publishing the 3D avatar as an outgoing WebRTC *video track*
     (needs a GPU render worker or managed avatar service — neither available nor
     verified here; see findings in `docs/JARA_LIVE_AVATAR.md`), and machine verification
     of actual pixels (browser CDN unreachable — e2e blocked; HTTP-level checks done:
     correct MIME types and byte sizes served by the standalone production build).
   - SVG fallback is labeled in-UI and is not reported as the 3D avatar anywhere.
2. **`/api/jara/proposals/[id]/approve` used a role-name-only check** (`admin`/`superadmin`)
   instead of the shared owner test, ignoring `JARA_OWNER_ACCOUNT_ID` and duplicating logic.
   - **Fix:** authorizes via `isOwner()` / `isJaraSystemActor()` from `@/lib/jara-admin`
     (configured owner id honored; Jara system actors rejected first). Integrity/hash/
     replay/expiry checks unchanged.
3. **No ADR for the Matrix/Synapse/Dendrite/Nextcloud Talk/LiveKit/Coturn decision.**
   - **Fix:** `docs/adr/0001-private-communications-architecture.md` records evaluations
     and decisions (Coturn mandatory self-hosted; LiveKit optional self-hosted scale path;
     Matrix/Synapse not adopted — additive bridge later; Nextcloud Talk rejected; no
     mandatory paid vendor; current E2EE scope stated precisely).
4. **Directive regression-test gaps for the Cycle 1 rate-limit work.**
   - **Fix:** `tests/unit/rate-limit-budget.test.ts` — 5 tests (untrusted-shared raised
     ceiling, per-real-IP buckets, non-reversible per-identifier keys, login route checks
     the per-account limiter before password verification and clears on success, register
     route uses the shared bucket helper). Unit suite now **73/73**.

### Carried-over conscious decisions (unchanged this cycle, restated)

- `mini-services/chat-service` (legacy) left in place, fail-closed — deletion requires
  explicit owner approval (`docs/audit/LEGACY_INVENTORY.md`).
- Remaining `npm audit --omit=dev` highs (4) are entirely inside the Prisma 6 toolchain
  (`deepmerge-ts <8.0.0`, `effect ≤3.22.0` via `@prisma/config`). Clearing them needs a
  Prisma major upgrade, which changes the client/runtime contract; not done without a
  planned migration. Pinned in CI at `PRISMA_INSTALLED_VERSION=6.19.3`.
- No DB migrations were added or modified; session-token migration is a lazy in-place
  digest rewrite on first authenticated use (no bulk rewrite, no downtime, no data loss).
- `npm run test:e2e` (Playwright) — **BLOCKED_EXTERNAL**: browser CDN unreachable from
  this sandbox (curl → SSL exit 35). CI installs Chromium and runs it.
- Docker build / compose startup — **BLOCKED_EXTERNAL**: no Docker CLI/daemon here;
  static manifest + topology tests pass (`tests/security/docker-manifest.test.cjs`,
  `compose-coturn.test.cjs`, `ops-disclosure.test.ts`).

### Verified gates (2026-12-01, local sandbox, after all Cycle 4 changes)

| Gate | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | **PASS** (exit 0) |
| Lint | `npm run lint` | **PASS** (exit 0; 0 errors, 20 pre-existing warnings) |
| Unit | `npm run test:unit` | **PASS 73/73** |
| Security | `npm run test:security` | **PASS 171/171** |
| Integration | `npm run test:integration` | **PASS 66 pass / 0 fail** (1 by-design skip) |
| Schema parity | `npm run schema:check` | **PASS** (exit 0) |
| Production build | `npm run build` | **PASS** (exit 0) |
| Standalone smoke | `node .next/standalone/server.js` + curl | **PASS** — `/` 200 (10.5 KB), `/avatar/facecap.glb` 200 `model/gltf-binary` 332,808 B, `/avatar/basis_transcoder.wasm` 200 `application/wasm` |
| Docker build / e2e | — | **BLOCKED_EXTERNAL** (see above) |

### Honest limits

- The 3D avatar was not pixel-verified on a real GPU/browser here; load errors degrade to
  the labeled SVG fallback rather than breaking the call UI.
- `speakingLevel` for browser `SpeechSynthesis` is a simulated envelope (browsers expose
  no analyser for speech synthesis); with Piper/server TTS the envelope comes from a real
  `AnalyserNode`. Both paths drive the same renderer.
- Face Cap sample asset licensing basis is documented (`public/avatar/NOTICE.md`); owners
  who object can substitute any ARKit-blendshape human GLB via
  `NEXT_PUBLIC_JARA_AVATAR_GLB_URL` with zero code change.
