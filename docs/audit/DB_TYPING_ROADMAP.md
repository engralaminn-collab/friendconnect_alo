# Typed Database Facade & `db as any` Elimination Roadmap

## Summary of Stage 8 Execution

- **Baseline `db as any` casts across `src/`**: **162** (across 35 files, predominantly Jara Command Center routes and admin/presentation libraries).
- **Post-Stage-8 `db as any` casts across `src/`**: **0** (100% of `(db as any)` casts eliminated!).
- **Strict TypeScript settings preserved**: `noImplicitAny: true` maintained; zero `unknown as any` masking introduced.

## Architecture (`src/lib/db-typed.ts`)

Because FriendConnect supports both SQLite (`src/lib/db-runtime.js`) and MySQL (`@prisma/client` via `src/lib/db-backend.ts`) through a lazy runtime client in `src/lib/db.ts`, ad-hoc `(db as any)` casts previously bypassed column-name and nullability checking across 35+ files.

`src/lib/db-typed.ts` establishes a single narrow runtime-to-typed boundary (`typedDb: TypedDbClient` and `asTypedDb(client)`) covering **24 core models** (`user`, `group`, `message`, `block`, `groupMember`, `fileAccess`, `auditLog`, and all 17 `jara*` Command Center & RAG/memory models).

### Real Bugs Caught by Compile-Time Typing

Migrating the 162 casts onto `typedDb` surfaced and fixed genuine schema bugs that were previously hidden behind `(db as any)`:

1. `src/app/api/jara/sms/send/route.ts`: wrote non-existent `metadata` column to `jaraSmsContact.create` (corrected to schema column `createdBy`).
2. `src/app/api/jara/rollback/route.ts`: attempted `delete` on required fields (`id`, `createdAt`, `updatedAt`) instead of clean immutable destructuring.
3. `src/app/api/jara/chat/route.ts`, `health/route.ts`, `proposals/route.ts`: nullable fallback narrowing on `live` `JaraConfig` lookups.

### SQLite / MySQL Schema Parity Verification

`tests/unit/db-typed.test.ts` programmatically verifies:
1. Every model and column in `TYPED_MODEL_COLUMNS` matches `src/lib/schema-metadata.cjs` (generated from canonical `prisma/schema.prisma`, which generates both `schema.sqlite.prisma` and `schema.mysql.prisma`).
2. Negative compile-time `@ts-expect-error` assertions guarantee wrong column names (e.g. `actorId` on `AuditLog` or `blockerId` on `Block`) fail `tsc --noEmit`.

## Remaining Phased Expansion (Post-Stage-8)

While all `(db as any)` casts in `src/` are now **0**, `src/lib/db.ts` itself still exports `db = createLazyClient() as any` for the remaining 29 legacy models (`profile`, `friendship`, `conversation`, `conversationMember`, `call`, `story`, `post`, `poll`, etc.). Future phases should:

1. **Phase B**: Add the remaining 29 model row interfaces from `src/lib/schema-metadata.cjs` into `src/lib/db-typed.ts` (automated via `scripts/generate-sqlite-ddl.mjs` or a companion generator).
2. **Phase C**: Re-type `src/lib/db.ts` directly as `TypedDbClient` (removing the single remaining `as any` on the export in `src/lib/db.ts`).
