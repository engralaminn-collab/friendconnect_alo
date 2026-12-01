# Cycle 3 — Audit & Implementation Report (2026-12-01)

**Branch:** `arena/ab5255d9-friendconnect-alo` · **Base:** `896f24fbfbdc27885d44fedb27796e6753ef7f60` · **Commit:** `9d4a930`

## Theme: packaging, dependency hygiene, configuration integrity

### Findings & fixes

1. **High-severity advisories in the production dependency tree** — `sharp` (libvips/libheif CVEs, fixed in 0.35.6), `nodemailer` (SMTP injection / DoS / addressparser advisories; no patched 7.x exists), `next-auth` (4.24.15 pulls the `^7` peer for nodemailer only in its optional email provider; credentials provider unaffected).
   - **Fix:** `sharp ^0.35.6`, `nodemailer ^10.6.2`, `next-auth ^4.24.15` in `dependencies`; `overrides.nodemailer = $nodemailer` so the intentional major bump is explicit and survives `npm ci`. `npm ci --ignore-scripts --dry-run` exits 0. Relevant API surfaces (`sharp().metadata()/.rotate()/.toFormat()`, `nodemailer.createTransport().sendMail()`) are stable across these majors; image-thumbnail behavior is covered by the existing security suite (`upload-security.cjs` runs through `sharp` in tests).
   - `npm audit --omit=dev`: **7 → 4 high**. Remaining four are inside the Prisma 6 chain (`deepmerge-ts <8.0.0`, `effect <=3.22.0` via `@prisma/config`) and are not fixable in-range — clearing them requires a Prisma major upgrade (7.x), which changes the client/runtime and is **not** a blind bump. Recorded as a known residual (see Cycle 4 report, "Remaining external blockers").

2. **SMTP TLS certificate verification disabled** (`src/lib/email.ts`: `tls: { rejectUnauthorized: false }`) — any path MITM could present a forged certificate and read OTP/password-reset codes.
   - **Fix:** verification enforced by default. `SMTP_ALLOW_INVALID_CERTS=true` is honoured only outside production and only with a loud log; in production it is ignored with an error log (fail-secure), mirroring the `DB_ALLOW_SQLITE_FALLBACK` pattern.

3. **`.gitignore` over-broad bare `test`/`prompt` entries** removed — they silently hid any top-level file named `test` or `prompt`.

4. **`agent-ctx/` tracked at repository root** (16 agent transcripts, absolute paths) — moved to `docs/archive/agent-ctx/` with `git mv`; content preserved, nothing deleted.

5. **False runtime claims** — README/ARCHITECTURE/`.env.example` advertised a "bundled node-turn" TURN relay and `ecosystem.config.cjs` would start a zombie PM2 process that relays nothing.
   - **Fix:** docs now state Coturn is the production relay (compose `turn` service or `coturn/install.sh`); `ecosystem.config.cjs` starts `friendconnect-turn` only with `TURN_ENABLED=true` **and** `node-turn` installed, otherwise prints a warning pointing at Coturn.

6. **`.env.example` completeness** — 29 used-but-undocumented variables (`WS_TOKEN_SECRET`, `TRUST_PROXY`, `STORY_RETENTION_DAYS`, `REDIS_OUTAGE_POLICY`, `WEBRTC_REQUIRE_TURN`, `JARA_OWNER_ACCOUNT_ID`, `WHISPER_*`, `PIPER_*`, `LITELLM_VISION_MODEL`, `OLLAMA_EMBED_MODEL`, `ZAI_MODEL`, `ENGINEERING_AGENT_*`, `STUN_SERVER`, `TURN_HOST/TURN_DEBUG`, `PUBLIC_IP`, `NEXT_INTERNAL_PORT`, `GITHUB_WORKSPACE`, `AI_EVAL_LIVE`, `BASE`, `AI_ALLOW_EXTERNAL_PRIVATE_CONTENT`, …) added in a labeled advanced section; every variable used in code/tests is now documented.

7. **`check-env.mjs` accepted `postgresql://` URLs silently** (then `db-backend.ts`/`db-runtime.js` either threw or mis-routed to the SQLite runtime).
   - **Fix:** only `file:`/`mysql:`/`mariadb:` accepted; unsupported schemes fail fast with actionable messages in both layers; `CHAT_SERVICE_PORT` removed (unused).

8. **Compose shared-SQLite with world-published socket port** — addressed in Cycle 1 (`127.0.0.1` bind default, `mysql:8.4` service, health-gated dependencies).

9. **Stale `.next` standalone vs tracked sources** — the root-level `src/app/api/route.ts` scaffold (`{"message":"Hello, world!"}`) was removed; build re-verified end-to-end.

### Fresh audit sweeps performed this cycle

- Secret scan across tracked files: only synthetic fixtures in tests and documented dev-only fallbacks (`friendconnect-dev-secret-change-in-production`) found.
- Large tracked files: largest is `public/friendconnect-logo.png` (1.3 MB, intentional). `download/` PNGs are design references; left in place.
- `coturn/credentials.sh` — issue: none (reads `TURN_SECRET` from env, no secret in repo).
- Dockerfile change audit: manifest check passes with the new `session-token.cjs` copy (it was the only module added to the runtime graph).

### Verified gates (2026-12-01, local sandbox)

| Gate | Result |
|---|---|
| Typecheck | PASS (exit 0) |
| Lint | PASS (0 errors; 20 pre-existing warnings unchanged) |
| Unit | PASS 60/60 |
| Security | PASS 171/171 |
| Integration | PASS 66 pass / 0 fail |
| Production build | PASS (exit 0) |
| Schema parity | PASS |
| Docker build | **BLOCKED_EXTERNAL** — no Docker CLI/daemon in sandbox |
| E2E (Playwright) | **BLOCKED_EXTERNAL** — browser CDN unreachable from sandbox; runs in CI |

### Honest limits

- Dependency upgrades were not runtime-verified against live SMTP/image pipelines (no SMTP server / real images in sandbox); the security suite exercises `sharp` via `upload-security.cjs` static paths only.
- `npm audit fix` (non-force) applies nothing further; Prisma-chain advisories remain (see Cycle 4 report).
- Nothing in this cycle touched production data or production environment files.
