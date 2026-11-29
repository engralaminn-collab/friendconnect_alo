# Owner Decisions Required Before Open-Source / Public Production Release

> **Notice:** Per project governance policy, this document **does not invent** a software license, security contact email, vulnerability disclosure address, or legal terms. Each item below lists concrete options for the repository owner (`engralaminn-collab`) to explicitly approve and commit.

---

## 1. Repository Software License (`LICENSE` + `package.json`)

Currently the repository has **no `LICENSE` file** and `package.json` does not declare a license (defaulting legally to "All Rights Reserved").

| Option | SPDX Identifier | Summary & Tradeoffs |
|---|---|---|
| **A. Proprietary / Private** | `UNLICENSED` (with `"private": true` in `package.json`) | Recommended if FriendConnect is operated strictly as a private internal/commercial service (`panel.alolabs.net`) and source redistribution is not intended. |
| **B. AGPL-3.0-only** | `AGPL-3.0-only` | Strong network-copyleft open source: anyone running a modified version over a network must share their modifications. Common for self-hostable messaging/AI platforms. |
| **C. Apache-2.0** | `Apache-2.0` | Permissive open source with explicit patent grant; allows commercial and closed-source derivative use. |
| **D. MIT** | `MIT` | Minimal permissive open source; minimal legal friction, no explicit patent clause. |

**Action needed from Owner:** Choose Option A, B, C, or D (or supply custom license text) before adding `LICENSE` and setting `"license"` in `package.json`.

---

## 2. Security Vulnerability Disclosure Contact (`SECURITY.md` + `/.well-known/security.txt`)

Currently no verified security reporting inbox or PGP key has been authorized by the owner.

| Decision Field | Required Owner Input |
|---|---|
| Primary Security Contact | Owner-approved email address (e.g., dedicated security mailbox on an owner-controlled domain) OR GitHub Private Vulnerability Reporting (`https://github.com/engralaminn-collab/friendconnect_alo/security/advisories/new`). |
| PGP Public Key (optional) | Fingerprint & URL if encrypted disclosure is desired. |
| Disclosure SLA | Target acknowledgement window (e.g., 72 hours) and coordinated disclosure window (e.g., 90 days). |
| Scope Boundary | Explicit statement confirming `panel.alolabs.net` (FriendConnect) is in scope and strictly separate from `learn.alolabs.net` (ALO Learning Journey). |

**Action needed from Owner:** Confirm whether to enable GitHub Private Vulnerability Reporting and/or supply an owner-verified security contact address so `SECURITY.md` and `public/.well-known/security.txt` can be finalized accurately.

---

## 3. Runtime Feature Activation Gates (All Fail-Closed by Default)

The following capabilities shipped on branch `arena/34533ffd-friendconnect-alo` are **intentionally fail-closed** until explicitly approved and configured by the owner:

1. **PR #27 Merge & Production Deployment**: `AUTO_DEPLOY_MAIN` remains `false`; no automatic migrations, PM2 reloads, Caddy edits, or DNS/firewall changes are performed.
2. **External Cloud AI for Private Data**: `AI_ALLOW_EXTERNAL_PRIVATE_CONTENT` defaults to `false`; private chats, Jara calls, and private RAG queries refuse external cloud APIs unless explicitly enabled or routed to local Ollama/Whisper/Piper.
3. **Paid / Third-Party Avatar Providers**: Not activated; local SVG/Canvas `JaraOfficeAvatar` is used by default with low-resource and reduced-motion fallbacks.
4. **Persistent `JaraMemory`**: Never silently enabled; requires explicit per-user opt-in (`POST /api/jara/memory` with `action: "consent", granted: true`).
5. **Super Admin Engineering Agent**: `ENGINEERING_AGENT_ENABLED` defaults to `false` (fail-closed) and includes an immediate `ENGINEERING_AGENT_KILL_SWITCH` + strict `superadmin`-only role gate + human approval requirement for all patch proposals.
6. **Multi-Instance Horizontal Scaling**: When `MULTI_INSTANCE=true` (or `APP_INSTANCES > 1`), `scripts/check-env.mjs` requires `REDIS_URL` and rejects SQLite (`file:`) `DATABASE_URL`.
