# Prisma 7.10.1 migration plan (NOT executed) — compatibility & rollback gates

**Status (2026-12-01): prepared, awaiting owner approval to cut the migration branch. Owner decision of 2026-12-01: Option B (stay on 6.19.3) until this plan is executed.** Nothing in this document has been applied. This is a code migration, not a version bump.
**Target:** `prisma@7.10.1`, `@prisma/client@7.10.1`, driving/adapter packages at the same exact version. `8.x` is a pre-release and is out of scope.

## 0. Why not `npm install prisma@latest`

Prisma 7 changed the client generation and engine model. A bump produces a tree that fails at `prisma generate`, at runtime ("client did not initialize"), or silently loses engine availability in the deploy image. Every step below is verified by CI on real runners; none of it is verifiable from the development sandbox (Prisma's engine/CDN endpoints are unreachable there), which is why each gate is a CI job, not a local command.

## 1. Preconditions and inventory

1. Cut branch `arena/<id>-prisma-7` off the merged `main` (not off this PR branch).
2. Pin exact versions everywhere they move together:
   - `package.json` / `package-lock.json`: `prisma`, `@prisma/client` → `7.10.1`; add `@prisma/adapter-mariadb` (MySQL runtime) and `@prisma/adapter-better-sqlite3` (tests/eval only if needed) at `7.10.1`.
   - `.github/workflows/ci.yml`: `PRISMA_INSTALLED_VERSION` → `7.10.1` and the lockfile assertion.
   - `Dockerfile`, `deploy/Dockerfile.app`, `deploy/Dockerfile.chat-service` (if still present and used; do not delete — owner gate): `npx prisma generate` invocations.
   - `scripts/deploy.sh`: `prisma generate` + `prisma migrate deploy` invocations; `scripts/check-schema-drift.mjs`, `scripts/generate-schema-variants.mjs`.
3. No schema-model changes are planned. If any are discovered, they stop the migration and become their own reviewed change.

## 2. Code changes (expected, to be confirmed against the 7.x upgrade guide at migration time)

1. **Generator:** replace `prisma-client-js` with the `prisma-client` generator, explicit `output` path in all three schemas (`prisma/schema.prisma`, `schema.sqlite.prisma`, `schema.mysql.prisma`); update `generate-schema-variants.mjs` so the variant generator block matches.
2. **MySQL runtime:** `src/lib/db-runtime.js` `createPrismaClient()` must instantiate via `@prisma/adapter-mariadb` (exact constructor/options to be taken from the shipped adapter's README/types at migration time — do not hand-guess the API). The SQLite path stays on the hand-rolled `better-sqlite3` runtime and is untouched.
3. **Imports:** `@prisma/client` import sites move to the generated module path (only `db-runtime.js` per `grep` at assessment time; re-grep at execution time).
4. **Config:** introduce/validate `prisma.config.ts` if 7.x requires it; audit every `npx prisma …` for `.env` assumptions (7.x does not implicitly load `.env`); CI already sets env explicitly — keep it that way.
5. **`node_modules/.prisma` copy paths** in both Dockerfiles must match the new generator output location.

## 3. Compatibility test plan (all must pass before merge)

| # | Check | Where |
|---|---|---|
| C1 | `node scripts/generate-schema-variants.mjs --check` | CI + local |
| C2 | `prisma validate` × 3 schemas | CI |
| C3 | `prisma generate` × 3 schemas; standalone build `npm run build` | CI |
| C4 | `prisma migrate diff` drift check (as in ci.yml) | CI |
| C5 | `npm run test:unit`, `npm run test:security` (full suites) | CI |
| C6 | Integration suite incl. `tests/integration/db-runtime*.test.cjs` on MySQL service | CI (`mysql-runtime`) |
| C7 | `npm run test:e2e` (Playwright) | CI (quality job, hard fail gate) |
| C8 | `scripts/compose-verify.sh` full topology: empty-MySQL `migrate deploy` → app/socket health → register/login → persistence across restart | CI (`compose-runtime`) |
| C9 | Docker image build + boot + health probes | CI (`docker-runtime`) |
| C10 | `npm audit --omit=dev` → expect **0 high**; add CI gate to keep it 0 | CI |
| C11 | `scripts/schema:check` and provider parity | CI |
| C12 | Redis-backed suites unaffected (`redis-multi-instance`) | CI |

## 4. Rollback plan (tested, not just documented)

1. Keep the 6.19.3 lockfile + generated clients reproducible: tag `pre-prisma-7` at the merge base before the migration merges.
2. Rollback = `git revert <migration merge>` **or** redeploy the previous image. Because no migrations are added/changed and the client output path change is code-only, rollback restores the exact previous runtime with `npm ci && npx prisma generate`.
3. **Rollback itself is tested:** after the migration branch is green (C1–C12), revert the branch in a scratch branch, re-run C2–C9 on the reverted tree, and record results in the migration PR. Rollback is only accepted with C8/C9 green on the reverted tree (proves the revert restores a bootable image — the failure class this repository already hit once with a client/image mismatch).
4. Deploy rollback: `scripts/deploy.sh` already snapshots/backs up before `migrate deploy`; no data rollback is required because the schema is unchanged. If any data incident is observed, stop deploys and restore from the pre-deploy DB backup taken by `deploy.sh`.
5. `.env`/production are never modified by this plan.

## 5. Exposure reduction available today (no upgrade)

- Run `prisma migrate deploy` only from CI/operator shells with trusted env; never from untrusted input.
- The app runtime does not load `@prisma/config`/`deepmerge-ts`/`effect`; request-path exploitability remains nil.
- Optional hardening (needs owner call): drop the CLI from the final production image and run migrations only from CI — removes the advisory packages from the shipped tree entirely; costs: no on-box `migrate deploy`.

## 6. Decision record

- 2026-12-01: owner chose **Option B** (documented acceptance; CLI-time risk only; exposure in §Per assessment §2). This migration plan exists so the acceptance is reversible on demand. Re-open when (a) Prisma 6 blocks any required feature/fix, (b) CI can run C1–C12 end to end, and (c) the owner approves the migration branch.
