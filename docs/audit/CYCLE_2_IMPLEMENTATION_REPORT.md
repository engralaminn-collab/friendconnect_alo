# Cycle 2 — Audit & Implementation Report (2026-12-01)

**Branch:** `arena/ab5255d9-friendconnect-alo` · **Base:** `896f24fbfbdc27885d44fedb27796e6753ef7f60` · **Commits:** Cycle 2 work landed in `1a1bebb`.

## Theme: credential-at-rest integrity + fresh JARA/authz sweep

### Findings & fixes

1. **Session bearer tokens were stored verbatim** (`Session.token`), so a read of the database exposed every live 30-day session.
   - **Fix:** new shared module `src/lib/session-token.cjs` — `findSessionByToken()` (digest-first lookup; legacy plaintext fallback with lazy in-place migration that rewrites `token`/`sessionToken` to the SHA-256 digest; idempotent, race-safe, never stores the raw credential again) and `digestSessionToken()`.
   - `createSession` and `ensureSessionRow` (`auth.ts`) now write digests; raw is returned to the caller only for the cookie/JWT.
   - `findCurrentSession` (session-registry.cjs) and both `socket-security.cjs` lookup paths use the helper. The socket handshake now binds `authenticatedSessionToken` to the *presented* credential (not the stored value) so per-packet revalidation re-derives the digest consistently; the fcws path is unchanged.
   - Behavior for pre-existing production rows: first successful authentication migrates the row to the digest in place — sessions survive the deploy, nothing is invalidated wholesale.
   - Regression tests: `tests/security/session-token-digest.test.cjs` (digest write path, legacy migration in place, digest-only lookup). `tests/security/socket-security.test.cjs` and `session-registry.test.cjs` (mocked-prisma suites) now exercise the digest path; migration failure degrades gracefully (locked-out user cannot result from a read-only writer).
   - `tests/integration/socket-authz.test.cjs` revocation step now deletes by session **id** (exactly what `DELETE /api/sessions/[id]` does), because raw-token `deleteMany` no longer matches digest rows.

2. **Anonymous probes of JARA owner diagnostics** (`/api/jara/health`, `/api/jara/renderer/status`, `/api/jara/emergency` GET) exposed provider/model/SMS/renderer configuration and triggered an outbound renderer probe.
   - **Fix:** all three require Super Admin (`requireSuperAdmin`). The integration suite now asserts anonymous → 401, regular user → 403, and that the Super Admin sees the honest `browser_fallback`/`unconfigured` snapshot. A new unit-level regression (`tests/security/ops-disclosure.test.ts`) pins the same.

3. **Compose topology was not encoded as a test** and the socket port was bound to all interfaces.
   - **Fix:** `docker-compose.yml` binds the socket to `${SOCKET_BIND_HOST:-127.0.0.1}:3003`; new static topology regression in `tests/security/ops-disclosure.test.ts` asserts the mysql service, its healthcheck, healthy-dependency conditions, and the loopback-only socket binding.

### Fresh audit sweeps performed this cycle (no defects found)

- **File download authorization** — `/api/files/[id]`: id shape allowlist, `canDownloadFile` grant check, magic-byte revalidation from a bounded leading window, `no-store`; uploads capped and path-joined from server config only. No changes needed.
- **JARA per-user memory isolation** — `jara-memory-policy.ts`: every read/write scoped by `userId` (`where: { userId }`), consent-gated (`JaraConsentRecord`, explicit grant, default-30d/max-365d retention, purge-on-revoke), expired entries ignored/purged. No cross-user path found.
- **JARA chat history scoping** — history built strictly from the `(me.id ↔ JARA_ID)` direct thread; identical messages for other users are never included.
- **JARA tools (`jara-tools.ts`)** — allow-listed registry only; network tools hit fixed env-configured hosts with URL-encoded input (no arbitrary-URL SSRF); egress tools fail closed (`searxng`/`brave` unconfigured → explicit 503); every invocation written to the audit log; unknown tool → 404.
- **JARA kill switch** — respected by chat (`assertJaraEnabled`), group, voice, tools/run, and the async responder (`jara_disabled`); SMS webhook dedup claim is `'1'`-valued (never `releaseLock`-ed) and intentionally fail-open on cache error to avoid dropping opt-outs (noted; compliance-preferred).
- **CI workflow** — does not mutate `.env`; e2e runs against a throwaway DB; integration isolated per test; docker build explicitly deferred to host (documented).

### Verified gates (2026-12-01, local sandbox)

| Gate | Result |
|---|---|
| Typecheck | PASS (exit 0) |
| Lint | PASS (0 errors) |
| Unit | PASS 60/60 |
| Security | PASS 171/171 |
| Integration | PASS 66 pass / 0 fail |
| Production build | PASS (exit 0) |

### Honest limits / residual risks

- The lazy plaintext→digest migration means a legacy database keeps *one last window* until each session has authenticated once; there is no bulk rewrite (avoids breaking live sessions).
- `Session.sessionToken` remains a NOT NULL UNIQUE column populated with the digest; NextAuth JWT still carries the raw value (as before — required for lookup, encrypted NextAuth cookie).
- No DB migration was added; the change is read/write-compatible both directions through the fallback path.
- SMS-webhook dedup is per-process when Redis is absent (documented; multi-instance requires `REDIS_URL`).
