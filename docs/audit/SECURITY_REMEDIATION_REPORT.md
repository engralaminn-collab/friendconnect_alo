# Security and reliability remediation — phase one (2026-12-27)

Baseline: `caa32309bf16d62925a1cac3699dfa128c9d7016`; current branch: `arena/a0050f7a-friendconnect-alo`. Final SHA remains the baseline until changes are committed; worktree contains uncommitted fixes. No production actions.

| Defect / evidence | Root cause | Change | Regression / verification |
|---|---|---|---|
| `src/lib/db-runtime.js:79,179`: `_seedPromise` declared, `seedPromise` assigned; SQLite init threw ReferenceError, so `/api/health` DB count failed and correctly returned 503 | JavaScript rename mismatch invisible to TS typecheck | Consistent declaration and assignment; JARA marked seeded only after success, failure logged without silently marking success; exported seed wait for test | `tests/security/db-runtime-seed.test.cjs`: isolated SQLite health read then seed presence PASS; security suite 184/184 PASS |
| `socket-server.js` message:edit handler around baseline line 906 | `normalizeMessageContent` returns `{ok,content,error}` but code called `.trim()` on the object | Validate result and store `.content` only | `node --check socket-server.js` PASS; behavioral socket edit test still REQUIRED |
| `socket-server.js` group:message:send around baseline line 626 | Duplicated length-only validation permitted whitespace-only group messages | Reuse normalized content and reject invalid messages | Security suite PASS; group socket negative integration test REQUIRED |
| `src/components/chat/ChatView.tsx` send/edit and `Composer.tsx` handleSend | Catch returned `undefined`; Composer cleared draft and attachments after resolved promise even on failed HTTP response | Explicit boolean success, retain draft/attachments on failure, disable duplicate click in-flight, display retry alert | lint/typecheck PASS; failing-POST browser regression REQUIRED |

`/api/health` must not be changed to report 200 on an unhealthy required database; this patch repairs its underlying DB access. Realtime degradation is separately reported in the existing health response. Do not infer production health from local tests.

Other high-priority open risks (not remediated here): credentials auth policy split (`src/lib/auth.ts` vs `/api/auth/login`), shared message visibility across preview/search/export/AI/files (`src/lib/message-page.ts`, `src/lib/ai-input.ts`), durable client-generated message IDs/outbox, atomic call participant reservation, per-participant JARA audio consent, legacy chat service and legacy Group migration, complete E2EE protocol review. No claim these are fixed. Database schema parity **does** pass locally: `npm run schema:check` reports 53 models/599 canonical columns; older reports describing parity as failing are stale for this checkout.

Identifier-rename audit: the confirmed `_seedPromise`/`seedPromise` mismatch was found in untyped JS. Full project-wide dynamic-path audit is pending; lint, TS and test passes cannot establish absence of runtime-only reference errors.
