# Secure AI Coding & Browser Verification Department — POC Runbook

**Date:** 2026-12-02 · **Branch:** `arena/ab5255d9-friendconnect-alo` · **Status:** Working proof of concept — **NOT production, NOT deployed, NOT merged.**
**Companion docs:** `SECURE_AI_ENGINEERING_REPOSITORY_ASSESSMENT.md`, `SECURE_AI_ENGINEERING_SECURITY_ARCHITECTURE.md`

---

## 1. What this POC is

A central, Super Admin-only **AI Engineering and Browser Verification Department** built **additively** into the existing JARA Super Admin + SMS system. Every coding/browser agent registered here operates under: deny-by-default permissions, explicit human approval for privileged actions, allowlisted command execution, mandatory self-assessment, bounded self-correction, and immutable evidence.

Non-negotiables honoured: existing systems preserved · no rebuild · nothing deployed · PR #28 untouched and unmerged · additive paths only (`src/lib/secure-engineering/*`, one new API route, two one-line-ish bridge patches, one SMS-panel text addition, one test file, docs).

## 2. What was built (file-by-file)

| File | Purpose |
|---|---|
| `src/lib/secure-engineering/audit.ts` | Shared immutable audit writer (`secdept.*`, redacted, FK-fallback) |
| `src/lib/secure-engineering/registry.ts` | Coding/Browser Agent Manager: registration, suspension, allowlists (repos/branches/file globs/checks/URLs), model env-var-name validation |
| `src/lib/secure-engineering/permissions.ts` | Permission & Approval Engine: deny-by-default, approval-required set (11 actions), kill-switch awareness, audited decisions with alert flags |
| `src/lib/secure-engineering/secure-exec.ts` | Secure Execution Manager: allowlisted checks only, `execFile` shell:false, scrubbed env, cwd=repo root, time/output limits |
| `src/lib/secure-engineering/self-assessment.ts` | Self-Assessment Engine: post-change pipeline; mandatory failure ⇒ `releaseBlocked`; honest `not_run` gaps |
| `src/lib/secure-engineering/self-correction.ts` | Self-Correction Engine: bounded retries (default 3), 5 mandatory human-intervention triggers |
| `src/lib/secure-engineering/evidence.ts` | Evidence & Audit Centre: `secdept.evidence.*` records; queryable per task; redacted; Super Admin only |
| `src/lib/secure-engineering/approvals.ts` | Human approval workflow: request → pending → immutable grant/deny (never auto-executes) |
| `src/lib/secure-engineering/sms-commands.ts` | `/dept …` SMS bridge: status/agents/approvals/approve/deny/evidence/help — read-mostly |
| `src/app/api/admin/engineering-department/route.ts` | Super Admin REST surface for all of the above |
| `src/app/api/jara/sms/webhook/route.ts` | **Patched additively**: routes `/dept …` through the same verified-SMS path as `/agent …` |
| `src/app/api/jara/chat/route.ts` | **Patched additively**: `/dept …` in Super Admin Jara chat (kind: `secure_engineering_dept`) |
| `src/components/jara/JaraConfigCenter.tsx` | **Additive text**: SMS panel now documents the `/dept` commands |
| `tests/security/engineering-department.test.ts` | 8 security tests covering every module |
| `docs/audit/SECURE_AI_ENGINEERING_*.md` | Assessment + architecture + this runbook |

## 3. How to use (Super Admin only)

### REST (`/api/admin/engineering-department`)
- `GET` → policy snapshot (kill switch, approval-required actions), registered agents, pending approvals, recent evidence.
- `POST` actions: `register_coding_agent` · `register_browser_agent` · `suspend_agent` · `evaluate_action` · `run_check` · `run_assessment` · `record_evidence` · `request_approval` · `decide_approval` · `list_approvals` · `correction_verdict`.
- Models store **env-var NAMES** (`credentialEnvVar: "OPENAI_API_KEY"`), never keys. Raw keys are rejected with 400.

### SMS / Jara chat (`/dept`)
```
/dept status        — kill switch, agent counts, pending approvals
/dept agents        — registered agents (POC registry is in-memory)
/dept approvals     — pending human approvals
/dept approve <approvalId> [reason]   — record human approval (never auto-executes)
/dept deny    <approvalId> [reason]   — record human denial
/dept evidence <taskId>               — last evidence records for a task
/dept help
```
Transport = existing verified SMS webhook (signature + `JARA_SUPER_ADMIN_SMS_NUMBERS` allowlist) or authenticated Super Admin Jara chat. Non-Super-Admin senders are denied and audited (`secdept.sms_dept.denied`).

### Self-assessment after every change
`POST {action:"run_assessment", steps:["typecheck","lint"], taskId:"…"}` → evidence-shaped report. Mandatory failure ⇒ `releaseBlocked: true`. Long-running: a full run (lint+typecheck+schema:check+unit+security) can exceed 2–5 minutes; pass `steps` explicitly to bound it. `includeBuild:true` adds the real `npm run build` (heavy — prefer CI).

## 4. Verification performed (actual results, this sandbox)

| Check | Result |
|---|---|
| `npx tsc --noEmit` (whole project) | ✅ clean |
| `npx eslint` on all new/changed files | ✅ 0 errors (3 pre-existing warnings in `JaraConfigCenter.tsx`, untouched) |
| `tsx --test tests/security/engineering-department.test.ts` | ✅ **8/8 pass** (deny-by-default, approval set, kill switch, registry allowlists/suspension/env-name rejection, browser origin exact-match + scheme rejection, allowlisted-only execution incl. injected-executor check, approval request→decision lifecycle + double-decide rejection, bounded correction + 5 human triggers, evidence persistence/query/redaction/Super-Admin-only, SMS bridge auth/denial) |
| Existing `tests/security/engineering-agent.test.ts` | ✅ 3/3 pass (no regressions) |
| Existing `tests/unit/pwa-jara-and-agent-bridge.test.ts` | ✅ 5/5 pass (no regressions) |
| Dev server smoke (`next dev -p 3100`) | ✅ route compiles; anonymous `GET` and `POST /api/admin/engineering-department` both return **401** (gate holds before any logic) |
| Authenticated browser acceptance | ⛔ **Not possible here** — no database is provisioned in this sandbox (better-sqlite3 native build is blocked by TLS reset to nodejs.org) and **no Super Admin credentials exist**; seeding users would touch a database, which is unauthorized. Two-device/browser proof remains an owner-environment task. |
| CI on `ff9847a` (push run 46652293635) | ✅ **All 7 jobs success** (Install/Lint/Typecheck/Build, MySQL 8, LiveKit media e2e, Docker build, Coturn, Redis 7, Compose topology) — 2026-12-02; sibling PR run 46652305644 was still in progress at write time (expected success/duplicate-cancel) |

Unit-test execution via `npm ci` required `--ignore-scripts` (native header download blocked); pure-TS/tsx tests run fine.

## 5. Acceptance criteria — honest status

| Mandate requirement | Status |
|---|---|
| Coding agents can inspect authorized repos (read-only, secrets-blocked) | ✅ via existing engineering-agent tools + new registry scoping |
| Coding agents can modify repos | ⛔ By design: **proposal-only**; direct writes disabled (human-gated patch proposals inherited) |
| Browser agents can test the resulting preview | ⛔ **Phase 2** — no isolated preview exists yet; reported `not_run`, never faked green |
| Agents identify & correct approved problems | ⚠️ Self-Correction bounded controller implemented; corrections themselves executed by authorized agent inside workspace (manual/agentic path) |
| Browser tests verify corrections | ⛔ Phase 2 |
| Unauthorized commands blocked | ✅ Enforced + tested (allowlist, deny-by-default, kill switch) |
| Production protected | ✅ Structurally: no deploy/merge/push/prod-DB path exists in this code; approval-required set enforced; human gate |
| Human approval works | ✅ Request→pending→immutable decision flow, API + SMS, tested; never auto-executes |
| Audit records complete | ✅ Every module writes immutable `AuditLog` entries; evidence queryable per task; redaction tested |
| Rollback procedures tested | ⛔ Not yet — needs Phase 4 (approval-gated deploy executor + rehearsed revert drill) |

**Conclusion: POC criteria met; full feature acceptance NOT met.** Missing: real browser verification against an isolated preview, durable registry, correction execution loop in a real workspace, and tested rollback — all gated on owner approvals listed in the assessment doc §3 and architecture doc §11.

## 6. Explicit non-goals / things NOT done (as instructed)
- No merge, no deploy, no restart, no `.env` edits, no production DB changes, no PR #28 action.
- No new npm dependencies; no repository clone/execution of the 12 assessed repos.
- No chat-service deletion; no Prisma 7 migration; no LiveKit/JARA changes.
- No claim that browser verification works — it is wired as a visible `not_run` gap.

## 7. Operational notes
- Registry resets on restart (POC). Re-register after deploys, or wait for Phase 2 durable store.
- `ENGINEERING_AGENT_ENABLED=true` is required for department **execution** paths; read paths remain Super-Admin-gated regardless. Kill switch halts everything.
- Audit volume is low (Super Admin only); ship `secdept.*` to SIEM in Phase 4.
- SMS replies are terse; use REST for anything richer.

> **Cycle 8 addendum (2026-12-02):** rollback + preview tooling landed — see `CYCLE_8_IMPLEMENTATION_REPORT.md`. Department registrations can now survive restarts without a schema change via `SECDEPT_AGENTS_JSON` (env seed, documented in `registry.ts`). `npm run secdept:preview-verify` and `npm run secdept:rollback-verify` are available; both emit machine-readable evidence. `ff9847a` alone does not revert cleanly — revert the pair `ff9847a^..HEAD`.
