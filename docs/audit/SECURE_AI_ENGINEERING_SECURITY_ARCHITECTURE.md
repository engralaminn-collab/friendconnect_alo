# Secure AI Coding & Browser Verification Department — Security Architecture

**Date:** 2026-12-02 · **Status:** POC implemented (additive, unmerged) · **Owner sign-off required before Phase 2.**
**Audience:** Super Admin, engineering leadership, security review.
**Relationship to existing systems:** This document describes a new layer *on top of* the existing audited Super Admin Engineering Agent (`src/lib/engineering-agent/*`) and the Jara SMS Super Admin bridge. It does **not** replace, refactor, or weaken any of them.

---

## 1. Design principles (non-negotiable)

1. **Deny by default.** Every action, agent, tool, URL, repo, branch, file glob and approval capability starts at zero authority. Authority is granted explicitly, narrowly, and auditably.
2. **Human approval for irreversible/high-impact actions.** The approval-required set (§5.2) can never be unlocked by an agent's own grants — only an immutable human approval record can authorize them, and recording that decision still never auto-executes the gated operation.
3. **Domain allowlists and AI instructions are NOT a security boundary.** They are approval aids. The real boundaries are: Super Admin authentication → deny-by-default permission engine → isolated execution sandbox → immutable audit → human approval.
4. **Everything is audited.** Every allow, deny, kill-switch hit, command, decision, evidence record and approval writes to the immutable `AuditLog` (`secdept.*` namespace, and the pre-existing `eng_agent.*`). No completion claim is valid without linked evidence.
5. **Fail closed.** Kill switch (runtime or env `ENGINEERING_AGENT_KILL_SWITCH=true`) or missing `ENGINEERING_AGENT_ENABLED=true` halts the entire department surface, including read-only operations.
6. **Additive only.** No application rebuild, no deletions, no production deploys, no PR merges, no `.env` changes, no schema changes in this POC.
7. **Honest limits.** In-process execution is not a microVM; origin allowlists are not sandboxes; screenshots are not proof of security. This document labels every gap (§10).

## 2. Trust boundaries and data flow

```
Inbound SMS (Twilio etc.) ──┐
                            ├──► /api/jara/sms/webhook ─► isDeptSmsCommand? ─► runSuperAdminDeptCommand ─┐
Super Admin chat (Jara)  ───┘        (signature verify + phone allowlist)                               │
                                                             │                                            │
                               /api/jara/chat (session) ─────┴──────────────────────────────────────────┤
                                                             ▼                                            ▼
                                        /api/admin/engineering-department (session + Super Admin gate)   │
                                                             ▼                                            │
                        ┌───────────────────────────────────────────────────────────────────┐            │
                        │              Secure Engineering Department (POC)                     │            │
                        │  registry → permissions → secure-exec → self-assessment → evidence │◄───────────┘
                        │       │            │              │                 │              │  SMS replies ("/dept …")
                        │       ▼            ▼              ▼                 ▼              │
                        │  agent allowlist  deny-only   allowlisted      release_blocked    │
                        │  enforcement       + approvals  checks only     or passed          │
                        └───────┬────────────┬─────────────┬──────────────────┬─────────────┘
                                ▼            ▼             ▼                  ▼
                        immutable AuditLog (`secdept.*`), existing `AuditLog` table, no new schema
```

Untrusted inputs: SMS bodies, chat text, agent-reported facts, model output. Trusted: the permission engine, the allowlists, the audit writer.

## 3. Module architecture (`src/lib/secure-engineering/`)

| Module | Role | Key guarantees |
|---|---|---|
| `registry.ts` | **Coding Agent Manager + Browser Agent Manager** — registration, listing, suspension; repo/branch/file-glob/check/URL allowlists; model connection references | Deny-by-default; exact-origin URL matching; suspensions immediate; raw model keys **rejected** (env-var NAME only); registrations audited |
| `permissions.ts` | **Permission & Approval Engine** — `evaluateEngineeringAction` / `authorizeAndAudit` | Deny-by-default; approval-required set cannot be granted by agents; kill switch ⇒ total denial; unclassified ⇒ deny; all decisions audited with alert flag on denies |
| `secure-exec.ts` | **Secure Execution Manager** — `runSecureCheck` | `execFile` + `shell:false`; argv from fixed `ALLOWED_CHECK_SCRIPTS` catalog only; scrubbed environment; cwd = repo root; 5s–600s timeout; 16 KB output tail; audits allowed/failed/denied |
| `self-assessment.ts` | **Self-Assessment Engine** — mandatory post-change pipeline | Runs typecheck/lint/schema:check/test:unit/test:security; read-only git status/diff-stat; ANY mandatory failure ⇒ `releaseBlocked: true`; browser/preview/integration steps are reported `not_run` with coverage notes — never silently green |
| `self-correction.ts` | **Self-Correction Engine** — bounded retry controller | Default max 3 retries; 5 mandatory human-intervention triggers (same failure repeated, prod-data-affecting migration, privileged-access security fix, unknown root cause, scope excess) — any trigger ⇒ `stop_human_required` |
| `evidence.ts` | **Evidence & Audit Centre** — `recordEvidence` / `queryEvidence` | Immutable `secdept.evidence.*` records with taskId/agentId/repo/branch/SHA/files/commands/URLs/test+security results/approval+rollback refs; secrets redacted; Super Admin only |
| `approvals.ts` | Human approval workflow | Request → pending → immutable grant/deny decision; decisions never auto-execute; double-decide rejected; full audit |
| `sms-commands.ts` | SMS bridge (`/dept …`) | Read-mostly (status/agents/approvals/evidence) + approval decisions only; Super Admin only; non-authorized senders audited |

API surface: `GET/POST /api/admin/engineering-department` (Super Admin only).
SMS surface: `/dept status|agents|approvals|approve|deny|evidence|help` via existing JARA SMS
webhook + chat routes (patched additively; no rewrite).

## 4. Secure execution model — layered, honest

| Layer | State | Protects against | Does NOT protect against |
|---|---|---|---|
| L1 Super Admin auth + kill switch | **Implemented** (existing + reused) | Anonymous/non-privileged invocation; compromised AI session mid-task (manual kill) | A Super Admin account compromise |
| L2 Deny-by-default permission engine | **Implemented** (POC) | Out-of-scope actions; privilege accretion; accidental approval-of-self | Determined caller with code execution inside the process |
| L3 In-process allowlisted executor | **Implemented** (POC) | Shell injection; env/secret leakage into children; accidental arbitrary commands | Malicious native binaries; kernel exploits; resource exhaustion beyond wall-clock |
| L4 Docker per-task isolation | **Partially exists in repo** (`Dockerfile`, `docker-compose.yml`, `scripts/docker-verify.sh`); NOT yet wired to the department | Container escape-lite: filesystem outside mount, network egress policy, CPU/memory limits | Host kernel exploits; Docker socket abuse (must never be mounted) |
| L5 MicroVM per task (e2b-runtime class) | **Not built** — Phase 3, needs approval + infra budget | Strong tenant isolation; untrusted model-generated code | Nothing if misconfigured; cost is real |

Non-negotiables for L4/L5 (Phase 2/3 gate): non-root UID, read-only source mounts where possible, no Docker socket mount, no host credential env, egress allowlist (or`none`), CPU/memory/pids limits, execution-time cap, per-task workspace, guaranteed cleanup (tmp reaper), temporary minimum-permission tokens, no production DB credentials — ever.

**Browser domain restrictions are an approval aid, not a boundary.** A compromised browser process can reach any reachable network peer. Therefore: isolated browser profile per task, empty/throwaway profile, no real-user cookies ever, egress policy at network layer, and Playwright trace+screenshot capture as evidence artifacts (refs only in DB).

## 5. Authorization model

### 5.1 Baseline
- Actor must pass `isStrictSuperAdmin`: role ∈ {`superadmin`, `super_admin`}, not AI, not `jara-ai-system-001`, not `username=jara`, optional `ENGINEERING_AGENT_SUPERADMIN_IDS` allowlist. Fail-closed.
- Optional global enable flag `ENGINEERING_AGENT_ENABLED=true`; emergency kill switch `ENGINEERING_AGENT_KILL_SWITCH=true` or runtime `engageEmergencyKillSwitch()`.

### 5.2 Approval-required actions (human decision mandatory — agent grants NEVER unlock)

| Action | Class | Why |
|---|---|---|
| `deploy.production` | Release | Irreversible, user-facing, possibly data migration |
| `db.modify` | Data | Destructive/irreversible data changes |
| `repo.file_delete` | Destructive | Deletion destroys recoverable state only via git; high blast radius |
| `auth.change` | Security | Could lock out or privilege-escalate users |
| `permissions.change` | Security | Could widen the department's own authority — self-privilege escalation |
| `dns.change` | Infrastructure | Global traffic redirection |
| `financial.operation` | Financial | Payments/billing/irreversible charges |
| `external.communicate` | External comms | Reputation; sends on behalf of the company to third parties |
| `publish.release` | Release | Public artifact publication |
| `secret.access` | Secrets | Credential disclosure |
| `infra.major_change` | Infrastructure | Capacity/topology/SLO impact |

### 5.3 Out-of-scope behaviour (mandated stop)
If an agent attempts any action outside its grants, or one of the above without an approval record, the executor **refuses and stops the task**, writes `secdept.permission.denied` / `secdept.exec.denied`, and flags `alert: true` for Super Admin notification. SMS/chat replies surface the denial. There is intentionally no "retry as a different action" path.

## 6. Self-assessment pipeline (mandatory after every code change)

Executed in-process (POC): `typecheck`, `lint`, `schema:check`, `test:unit`, `test:security` + read-only `git diff --stat` + optional real `npm run build` (`includeBuild: true`).
**Any mandatory step failing ⇒ `releaseBlocked: true` in the returned report and in the audit trail. No exceptions, no override flag.**
Reported `not_run` (visible gaps, never green): `integration-tests` (CI job), `isolated-preview` (Phase 2), `browser-verification` (Phase 2: Playwright desktop+mobile layouts, console errors, failed network requests, workflow click-throughs), with `coveredBy` annotations.

## 7. Self-correction protocol
`evaluateCorrectionVerdict` bounds every fix-test loop: max retries (default 3), and five hard human triggers (§1 principle). The correction is applied by an authorized agent **inside its assigned workspace only**; the engine cannot and does not widen scope. Repeated identical failure signatures stop the loop automatically.

## 8. Evidence & audit model
Every record: `id (cuid)`, `userId`, `action (`secdept.…`)`, `entity=secure_engineering_dept`, `entityId` (taskId/approvalId/…), `meta (redacted JSON ≤4KB)`, `createdAt`. Retention = existing AuditLog retention (unchanged). Query API Super Admin only. **No completion claim without a linked evidence record** — e.g. "Preview verified" must reference `secdept.evidence.test_result` + screenshot refs + browser URLs.

Approvals: `secdept.approval.requested → granted|denied`. Deployments/rollbacks: `secdept.evidence.deployment` / `secdept.evidence.rollback` (Phase 4 when deployment is approved). Rollback procedure = standard git revert on the working branch + redeploy of the last known-good artifact **only after owner approval** — no automated rollback of production exists yet by design.

## 9. Threat model (top entries)

| # | Threat | Mitigation | Residual |
|---|---|---|---|
| T1 | Super Admin credential theft → SMS/web abuse | Phone allowlist + signature verification (existing); kill switch; all actions audited; anomaly alerting (Phase 4) | Full compromise still grants Super Admin powers — MFA/hardware keys recommended |
| T2 | Model prompt-injection steering an agent into out-of-scope ops | Deny-by-default engine; allowlisted executor; agent cannot widen own grants; task stops on first out-of-scope attempt | Injection may still cause in-scope damage (e.g. bad-but-allowed edit inside workspace) — caught by self-assessment gate |
| T3 | Secret exfiltration via tool output | Secret redaction (`redactSecrets`) on all audit + SMS/chat output; env scrub in executor; file denylist (.env, keys, DBs) | Redaction is pattern-based, not proofs-complete; defense in depth via L3/L4 |
| T4 | Audit tampering / deletion | AuditLog is append-only at app layer; no delete path in codebase; ship logs off-box in Phase 4 (SIEM) | DB superuser can theoretically DELETE rows — off-box shipping recommended |
| T5 | Registry loss on restart (POC in-memory) | Every register/suspend audited; re-registration is manual and cheap | Operational annoyance; Phase 2 = durable store (schema change + approval) |
| T6 | Dependency supply-chain (agent frameworks) | None added this cycle; Phase-2 shortlist must pin + lockfile + CVE-gate + `SECURITY.md` or written review | Medium until Phase 2 completes |
| T7 | Browser profile/session leakage | No real-user profiles ever; throwaway contexts; profile per task; discard after | Requires L4 to be fully effective — Phase 2/3 |
| T8 | Preview environment confused for production | Explicit environment tag, read-only prod URL blocklist in browser origin allowlist, deployment only via approval + existing deploy scripts | Human error remains |

## 10. Honest limitations of this POC
1. Registry is **in-memory**; restart loses registrations (audit trail persists).
2. Secure execution is **in-process**, not container/microVM — no syscall/egress confinement yet.
3. **No browser agent executed** — no isolated preview exists; Playwright runner wiring is Phase 2.
4. Approvals are **records, not executors** — nothing privileged auto-runs on grant.
5. Self-assessment `not_run` gaps are visible but unmet: integration tests, isolated preview, browser verification.
6. **No production anything** — by design and by approval status.
7. SMS approval UX is deliberately minimal (text replies ≤1500 chars).

## 11. Phase gates (each requires explicit owner approval)
- **Phase 2 — Isolated preview & browser verification:** durable registry (Prisma models), per-task Docker workspace, Playwright-driven browser agent against a preview URL (desktop+mobile, console/network capture, workflow checks), evidence screenshots, allowlist-enforced navigation.
- **Phase 3 — MicroVM isolation evaluation:** e2b-runtime self-host assessment (capacity, cost, Click-to-try PoC) OR hardened Docker gVisor profile; CVE gating in CI; off-box audit log shipping.
- **Phase 4 — Controlled deployment automation:** approval-gated deploy executor reusing existing `scripts/deploy.sh`; rollback drills documented & rehearsed; SIEM alerting on denies/kill-switch hits.
- **All phases:** PR #28 remains unmerged without separate owner authorization; every phase ships additively and behind the Super Admin gate.
