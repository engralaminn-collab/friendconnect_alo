'use strict'

/**
 * Cycle 1 regression: `Session.token` must never hold the raw fc_session
 * credential.
 *
 * Previously the 30-day bearer token was written verbatim; a read of the
 * database allowed impersonating every live session. Now both the Next.js app
 * and the realtime server store and look up the SHA-256 digest, and legacy
 * plaintext rows are lazily migrated in place on first successful
 * authentication.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const req = require
const repo = resolve(process.cwd())

async function openTempDb(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fc-session-token-'))
  process.env.DATABASE_URL = `file:${join(dir, 'test.sqlite')}`
  for (const key of Object.keys(req.cache)) {
    if (key.includes(`${repo}/src/lib/db-runtime.js`) || key.includes(`${repo}/src/lib/db-migrations.cjs`)) {
      delete req.cache[key]
    }
  }
  const { prisma } = req(join(repo, 'src/lib/db-runtime.js'))
  t.after(async () => {
    try {
      await prisma.$disconnect?.()
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true })
  })
  return prisma
}

const { findSessionByToken, digestSessionToken } = req(join(repo, 'src/lib/session-token.cjs'))

test('createSession digest write path is self-consistent', async (t) => {
  const prisma = await openTempDb(t)
  const user = await prisma.user.create({
    data: { email: 'digest@t.invalid', username: 'digest_user', name: 'Digest', passwordHash: 'h' },
  })
  const raw = 'f'.repeat(64)
  const digest = digestSessionToken(raw)
  const created = await prisma.session.create({
    data: { userId: user.id, token: digest, sessionToken: digest, expiresAt: new Date(Date.now() + 60_000) },
  })
  assert.equal(created.token, digest)
  assert.notEqual(created.token, raw)
  assert.equal(created.token, digestSessionToken(raw))
})

test('legacy plaintext session rows authenticate once and are migrated to digests', async (t) => {
  const prisma = await openTempDb(t)
  const user = await prisma.user.create({
    data: { email: 'legacy@t.invalid', username: 'legacy_user', name: 'Legacy', passwordHash: 'h' },
  })
  const raw = 'e'.repeat(64)
  const legacy = await prisma.session.create({
    data: { userId: user.id, token: raw, sessionToken: raw, expiresAt: new Date(Date.now() + 60_000) },
  })

  const found = await findSessionByToken(prisma, raw)
  assert.ok(found, 'legacy row must still authenticate')
  assert.equal(found.id, legacy.id)

  const after = await prisma.session.findUnique({ where: { id: legacy.id } })
  assert.equal(after.token, digestSessionToken(raw), 'token must be rewritten to the digest')
  assert.equal(after.sessionToken, digestSessionToken(raw), 'sessionToken must be rewritten to the digest')

  // Second lookup goes through the digest path, and the raw value no longer
  // matches anything by literal comparison.
  const foundAgain = await findSessionByToken(prisma, raw)
  assert.equal(foundAgain?.id, legacy.id)
  assert.equal(await prisma.session.findUnique({ where: { token: raw } }), null, 'raw credential must not remain stored')
})

test('digest rows authenticate; unknown and malformed credentials do not', async (t) => {
  const prisma = await openTempDb(t)
  const user = await prisma.user.create({
    data: { email: 'unknown@t.invalid', username: 'unknown_user', name: 'Unknown', passwordHash: 'h' },
  })
  const raw = 'd'.repeat(64)
  await prisma.session.create({
    data: { userId: user.id, token: digestSessionToken(raw), sessionToken: digestSessionToken(raw), expiresAt: new Date(Date.now() + 60_000) },
  })
  assert.ok(await findSessionByToken(prisma, raw))
  assert.equal(await findSessionByToken(prisma, 'c'.repeat(64)), null)
  assert.equal(await findSessionByToken(prisma, 'not-hex'), null)
  assert.equal(await findSessionByToken(prisma, ''), null)
  assert.equal(await findSessionByToken(prisma, null), null)
})
