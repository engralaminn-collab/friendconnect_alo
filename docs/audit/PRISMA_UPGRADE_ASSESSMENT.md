# Prisma dependency advisory assessment — 2026-12-01

**Scope:** the 4 high-severity `npm audit --omit=dev` advisories that remain in the tree.
**Branch context:** `arena/ab5255d9-friendconnect-alo` @ `9769257` (and descendants).
**Verdict:** *not fixable in the 6.x line* — a planned Prisma 7 migration is the real fix; a blind major bump was **not** performed.

**Owner decision (2026-12-01): Option B — stay on the Prisma 6.19.3 toolchain for now.** The four advisories are documented in §1–§2 with exploitability and exposure analysis; the Prisma 7.10.1 migration is specified in `docs/audit/PRISMA_7_MIGRATION_PLAN.md` (compatibility, rollback, and CI gates) but is **not executed**. Revisit when the migration branch is cut.

## 1. Exact findings (npm audit --omit=dev, 2026-12-01)

| Advisory | Package | Installed | Severity | Path |
|---|---|---|---|---|
| GHSA-ggr8-5vv4-36mx (stack exhaustion, recursive merge) | `deepmerge-ts` | 7.1.5 | high | `@prisma/config` → `prisma` (CLI) |
| GHSA-7589-6fvf-x4pw (ReDoS in `Schema.TemplateLiteral` compiled regex) | `effect` | 3.21.0 | high | `@prisma/config` → `prisma` (CLI) |
| (both) | `@prisma/config` | 6.19.3 | high | `prisma` (CLI) 6.13.0-dev.1…7.10.0 |
| (both) | `prisma` | 6.19.3 | high | `@prisma/client` peerDependency `prisma: *` |

`6.19.3` is the **last stable 6.x** (checked registry `prisma/versions`); no 6.x patch will ever clear these. The advisories are fixed only in **7.10.1** (latest stable; `8.0.0-rc.36` exists but is a pre-release and is not a target).

## 2. Why the findings arrive in the production *dependency* tree (not only dev)

- `prisma@^6.11.1` (resolved 6.19.3) is a **direct production `dependency`** in `package.json` — not merely an auto-installed peer — because `deploy/Dockerfile.app` ships the CLI so the container can run `npx prisma migrate deploy` at deploy time. It is therefore present in `dependencies`-shaped installs including `npm ci --omit=dev` (used by both Dockerfiles' `prod-deps` stage and the deploy image). (`@prisma/client` additionally declares a `peerDependencies: { "prisma": "*" }` that would pull it in regardless.)
- **Attempted remediation (reverted):** moving `prisma` to `devDependencies`. Result: audit output unchanged — npm keeps the peer in the production tree, and the production image-size/audit gain is zero. The change was reverted to keep a single, honest dependency story rather than a cosmetic one.
- The `prisma` package is **never required by any runtime code path** (`grep` for `require('prisma')` outside of CLI/scripts returns nothing); the production server faults only through `@prisma/client` (MySQL path) or the hand-rolled `better-sqlite3` runtime (SQLite path).
- **Exploitability of the two advisories is CLI-time, not request-time.** `deepmerge-ts` is used by `@prisma/config` when loading `prisma.config.*`/schema-adjacent config; `effect`'s `Schema.TemplateLiteral` regex is used in the same config/schema validation layer. Triggering either requires feeding the *build/deploy-time* toolchain a malicious config/schema object — not HTTP requests against the app. The runtime binary, the DB layer, and the app routes never evaluate it.
- Residual risk rating: **low for runtime; accepted for the tooling chain until the 7.x migration**, on the condition that CI continues to validate all schemas and `migrate deploy` before any deploy (as it does).

## 3. What a real Prisma 7 upgrade involves (why it is not a "blind bump")

Verified locally against the registry and a scratch install in `/tmp` (never in the repo):

1. **Generator replacement.** `prisma-client-js` (6.x) is replaced by the `prisma-client` generator in 7.x with an explicit output path; the generated import changes from `@prisma/client` to the generated module path. This touches `prisma/schema.prisma`, `scripts/generate-schema-variants.mjs` (which copies the generator block into the sqlite/mysql variants), and `src/lib/db-runtime.js` (`require('@prisma/client')`).
2. **Rust-free client by default; driver adapters required.** The MySQL path (`createPrismaClient` in `db-runtime.js`) constructs the native client today. In 7.x it must construct the client **with** `@prisma/adapter-mariadb`; the SQLite path is already engine-free by virtue of the hand-rolled runtime and is unaffected. Adapter constructor APIs changed across majors and must be re-validated by running the actual MySQL test suite (available in CI via the `mysql-runtime` job).
3. **CLI/config.** `prisma.config.*` is the supported configuration format; `.env` is no longer implicitly loaded by the CLI. CI sets `DATABASE_URL`/`NEXTAUTH_SECRET` explicitly, but every `npx prisma *` invocation in scripts/docs/Dockerfiles needs the same audit.
4. **Engine downloads.** Prisma 7 CLI commands fetch the schema engine from `binaries.prisma.sh` (as 6.x does); unreachable from the development sandbox used here (`validate`/`generate`/`migrate diff` all require the GitHub-hosted runner or a network-unrestricted host). The upgrade therefore **cannot be runtime-verified anywhere except CI**, which is why it requires its own reviewed change set.
5. **Version pins.** `PRISMA_INSTALLED_VERSION` in `.github/workflows/ci.yml`, `package.json`/`package-lock.json`, both Dockerfiles (which run `npx prisma generate`), `docker-compose.yml`, and `deploy/*` must move together; partial upgrades produce the "client did not initialize yet" class of failure already hit in this repository's history.

## 4. Recommended path (not executed — awaits approval)

Option A (recommended) — **planned Prisma 7.10.1 migration**
1. Branch off this work; bump `prisma`, `@prisma/client`, `@prisma/adapter-better-sqlite3`, `@prisma/adapter-mariadb` to `7.10.1` (exact).
2. Switch generator to `prisma-client` with an explicit output path; update `generate-schema-variants.mjs`, regenerate variants; switch `db-runtime.js` MySQL path to adapter-instantiated client.
3. Update CI pins; run the **full** suite (`quality` incl. Playwright e2e, `mysql-runtime`, `compose-runtime`, `redis-multi-instance`, `docker-runtime`) — all green required before merge.
4. Add `npm audit --omit=dev` gate (zero highs) to CI to prevent regression.
5. Document in README the `prisma.config` requirement and drop reliance on implicit `.env` loading.

Option B — **stay on 6.19.3, accept the documented risk** (current state)
- Mitigations already in place: no runtime usage; CLI only; CI gate on every change; deploy-time migration backup (`scripts/deploy.sh`); engines fetched at build time from Prisma's CDN over TLS.
- Cost: 4 high advisories remain visible to every consumer/audit of the tree; Prisma 6 will receive no further fixes.

Option C — reject the CLI from the production image only (cosmetic, not done)
- `npm ci --omit=dev` still keeps the peer; no real reduction. Demonstrated by experiment; do not pursue.

**Not done and not to be done without your call:** the actual 6→7 upgrade (Option A). It is a code migration, not a version bump, and cannot be runtime-verified from this sandbox.
