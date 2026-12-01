# Secure AI Coding & Browser Verification Department — Repository Assessment

**Date:** 2026-12-02 · **Author:** Engineering (Super Admin track) · **Status:** Research + architecture phase; **no deployments, no merges, no production data touched.**
**Scope:** The 12 mandated repositories, plus one directly-relevant discovery (`e2b-dev/runtime`).
**Method:** GitHub REST API (`gh api`) queried 2026-12-02: metadata, license, default branch, latest release, community health, in-repo `SECURITY.md`, last push, archive status. Web pages were **not** fetched; claims about hosted pricing/free tiers are explicitly NOT made. Nothing was cloned, executed, or installed.

---

## 0. Headline findings

1. **RooCodeInc/Roo-Code is ARCHIVED** (archived flag `true`, last push 2026-05-15, last release v3.54.0). **Do not adopt.** Any Cline/Roo-based design must reference Cline (active) instead.
2. **ntegrals/openbrowser** has no releases and last activity 2026-04-02 — weak maintenance signal. **Avoid for now.**
3. **nightona-co/nightona** ("Nightona") is a small community fork of Daytona (v0.190.0 lineage) under **AGPL-3.0** with 27 stars. AGPL network copyleft is incompatible with a closed commercial product's sandbox path without legal review; community size makes it unsuitable as a critical dependency. **Reference only; do not adopt.**
4. **e2b is primarily a hosted service.** The open-source repo contains SDKs; the sandbox runtime moved to **`e2b-dev/runtime`** (Apache-2.0, "The runtime behind every E2B stack: Cloud, Enterprise, and your own machine", pushed 2026-11-30). Self-hosting is possible but heavyweight (microVM stack). **Do not assume any hosted service is free; inference costs are always the operator's.**
5. **Tencent/BrowserSkill** and **browser-use/browser-harness** both automate the user's **real, logged-in browser**. They are useful for local attended QA, **not** for unattended CI/verification of previews — they defeat profile isolation and can leak real session cookies. **Excluded from the department pipeline** (documented as rejected for this role).
6. **`vercel-labs/agent-browser`** (Rust CLI, Apache-2.0, very high velocity, v0.45.0 on 2026-11-25) is a strong candidate for the sandbox browser layer in Phase 2; **microsoft/playwright** (already a dependency of this repo and green in CI) remains the conformance/testing engine; **microsoft/playwright-mcp** (v0.0.86) is the candidate MCP bridge for browser control by coding agents.
7. No repository was adopted by this change. Cycle built only internal code (`src/lib/secure-engineering/*`) on top of the existing Super Admin audited foundation.

---

## 1. Assessment table

| # | Repository | Stars | Language | License | Last push | Latest release | In-repo SECURITY.md | Self-host path | Maintenance verdict |
|---|------------|-------|----------|---------|-----------|----------------|---------------------|----------------|---------------------|
| 1 | [cline/cline](https://github.com/cline/cline) | 72,027 | TypeScript | Apache-2.0 | 2026-11-30 | v4.1.28 (2026-11-26) | ✅ root | SDK/IDE ext/CLI, BYO keys | **Active; adopt as design reference; optional future integration (not embedded yet)** |
| 2 | [All-Hands-AI/OpenHands](https://github.com/All-Hands-AI/OpenHands) (now `OpenHands/OpenHands`) | 94,677 | TypeScript | MIT (core) | 2026-12-01 | v1.47.0 (2026-11-29) | ❌ | Docker self-host supported; enterprise edition separately licensed | **Very active; design reference for agent loop + sandboxing; not embedded** |
| 3 | [RooCodeInc/Roo-Code](https://github.com/RooCodeInc/Roo-Code) | 24,234 | TypeScript | Apache-2.0 | **2026-05-15** | v3.54.0 (2026-05-15) | ✅ root | IDE ext | **ARCHIVED — DO NOT ADOPT** |
| 4 | [browser-use/browser-use](https://github.com/browser-use/browser-use) | 122,477 | Python | MIT | 2026-11-30 | 1.0.10 (2026-11-30) | ✅ .github/ | Python lib, self-host, BYO LLM keys | **Active; design reference for DOM-first browser control** |
| 5 | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | 54,907 | Rust | Apache-2.0 | 2026-12-01 | v0.45.0 (2026-11-25) | ❌ | Rust CLI, runs headless everywhere | **Active; Phase-2 candidate sandbox browser CLI; pin & audit before use** |
| 6 | [Tencent/BrowserSkill](https://github.com/Tencent/BrowserSkill) | 10,850 | TypeScript | MIT | 2026-12-01 | cli-v0.6.0 (2026-11-30) | ❌ | CLI + extension, real browser | **Active but WRONG SHAPE for unattended verification (real logged-in browser); excluded from CI pipeline** |
| 7 | [ntegrals/openbrowser](https://github.com/ntegrals/openbrowser) | 9,600 | TypeScript | MIT | 2026-04-02 | none (no releases) | ❌ | Library | **Stale, no releases; avoid** |
| 8 | [microsoft/playwright](https://github.com/microsoft/playwright) | 101,485 | TypeScript | Apache-2.0 | 2026-12-01 | v1.65.1 (2026-11-13) | ✅ root | Test runner, downloads browsers, fully self-contained | **Adopt (already in repo; test:e2e CI job green)** |
| 9 | [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | 40,377 | TypeScript | Apache-2.0 | 2026-11-30 | v0.0.86 (2026-11-18) | ✅ root | MCP server, stdio/SSE | **Candidate for browser-agent tool layer in Phase 2; evaluate before pin** |
| 10 | [browser-use/browser-harness](https://github.com/browser-use/browser-harness) | 19,320 | Python | MIT | 2026-11-30 | v0.1.15 (2026-11-25) | ❌ | Drives real Chrome logged-in as user | **Wrong shape for unattended verification; excluded (same class as BrowserSkill)** |
| 11 | [e2b-dev/e2b](https://github.com/e2b-dev/e2b) | 15,089 | Python | Apache-2.0 | 2026-11-30 | @e2b/code-interpreter-python@2.11.14 (2026-11-30) | ❌ | Hosted service primarily; self-host via `e2b-dev/runtime` (Apache-2.0) — heavy microVM stack | **Architecture reference for per-task microVM isolation; NOT adopted; hosted tier NOT assumed free** |
| 12 | [nightona-co/nightona](https://github.com/nightona-co/nightona) | 27 | TypeScript | **AGPL-3.0** | 2026-09-28 | v0.191.0 (2026-07-02) | ✅ root | Fork of Daytona OSS; self-hostable | **Do not adopt: AGPL copyleft + 27-star community; Daytona concepts only** |
| + | [e2b-dev/runtime](https://github.com/e2b-dev/runtime) (renamed from `e2b-dev/infra`) | — | Go/microVM | Apache-2.0 | 2026-11-30 | — | — | "Cloud, Enterprise, and your own machine" | **Phase-3 self-host candidate; requires infra capacity + review** |

### Security-policy posture summary
In-repo `SECURITY.md` present: cline, Roo-Code, browser-use, playwright, playwright-mcp, nightona. Missing: OpenHands, agent-browser, BrowserSkill, openbrowser, browser-harness, e2b. Absence of a disclosure policy raises adoption cost — none of the missing six can be on a critical path without a written security review and a pinned, vendored, audited version.

### Dependency & cost reality (do not assume free)
- **LLM inference is never free.** Cline, OpenHands, browser-use all require operator-provided model keys; operating cost scales with tokens and is external to this repo.
- Hosted sandboxes (e2b cloud, Daytona/Nightona hosting, Browser Use cloud) are commercial; self-hosting shifts cost to infra + maintenance, it does not remove it.
- Playwright browser binaries download on first run (~100–300 MB per browser); cached in CI already.
- GitHub Actions minutes, LiveKit Cloud (used by this project), Twilio (SMS) all bill separately — unchanged by this work.

---

## 2. Adoption decision (POC)

| Capability | Decision now | Rationale |
|---|---|---|
| Coding-agent framework (Cline/OpenHands) | **Reference only; not embedded** | Both are excellent but embedding either into a Next.js super-admin path would import a large dependency surface this cycle cannot audit. Our audited `engineering-agent` foundation already implements the required fail-closed pattern. |
| Browser testing engine | **Playwright (already in repo) — adopted** | Zero new dependencies; CI-green; evidence-grade artifacts (screenshots/traces/videos). |
| Browser automation for agents (agent-browser / playwright-mcp / browser-use) | **Phase 2 evaluation; not installed** | Needs sandboxed preview environment + approval; security review pending. |
| Per-task isolated execution | **Layered: (a) in-process hardened runner (this POC), (b) Docker-based isolation (repo already has docker-compose + Dockerfile), (c) e2b/self-hosted microVM (Phase 3)** | Matches existing repo conventions; no unapproved deploys. |
| Real-browser skills (BrowserSkill, browser-harness) | **Rejected for unattended verification** | Real logged-in sessions ≠ isolation; profile leakage risk. |
| Roo-Code | **Rejected** | Archived upstream. |
| openbrowser | **Rejected** | Stale, releaseless. |
| Nightona | **Rejected** | AGPL + tiny community. |

## 3. Required owner approvals before Phase 2
1. Approve Phase-2 scope: isolated Docker preview environment + Playwright browser-agent runner wired to the department API (no production).
2. Decide self-host vs hosted evaluation for e2b-runtime (budget + infra) — or explicitly defer.
3. Legal review if AGPL-licensed code is ever to be vendored (Nightona) — currently rejected outright.
4. Approve shortlist for Phase-2 browser-agent driver (agent-browser vs playwright-mcp) with pinned versions + lockfile + CVE scan gate.
5. Approve any LLM vendor for agent execution and its budget cap (inference is NOT free).
6. PR #28 merge remains **unapproved**; nothing in this assessment changes that.
