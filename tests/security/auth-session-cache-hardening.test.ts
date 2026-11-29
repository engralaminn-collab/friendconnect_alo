import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { NextRequest } from 'next/server'
import { hashCode, verifyHash } from '../../src/lib/one-time-code'
import { MemoryCache } from '../../src/lib/cache'
import {
  isTwoFactorLocked,
  recordTwoFactorFailure,
  clearTwoFactorAttempts,
  MAX_TOTP_ATTEMPTS,
} from '../../src/lib/two-factor'
import { proxy } from '../../src/proxy'
import { MAX_DISTINCT_COOKIES_PER_IP, WRITE_LIMIT_MAX } from '../../src/lib/write-limit'

const req = createRequire(import.meta.url)
const repo = resolve(process.cwd())
const { mintWsToken, verifyWsToken } = req(join(repo, 'src/lib/ws-token.cjs'))
const { findActiveSession } = req(join(repo, 'src/lib/socket-security.cjs'))

async function openTempDb(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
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

test('P0.4 OTP isolation: email_verify code cannot be redeemed for password_reset and vice versa', async () => {
  const emailHash = await hashCode('123456', 'email_verify')
  const resetHash = await hashCode('654321', 'password_reset')

  assert.equal(await verifyHash('123456', emailHash, 'email_verify'), true)
  assert.equal(await verifyHash('123456', emailHash, 'password_reset'), false, 'email OTP must fail password_reset')
  assert.equal(await verifyHash('123456', emailHash), false, 'purpose-bound OTP must require matching purpose')

  assert.equal(await verifyHash('654321', resetHash, 'password_reset'), true)
  assert.equal(await verifyHash('654321', resetHash, 'email_verify'), false, 'reset OTP must fail email_verify')
})

test('P0.4 2FA lockout: time-bounded cooldown expires automatically and clears on recovery', async () => {
  const userId = `u-2fa-${Date.now()}`
  assert.equal(await isTwoFactorLocked(userId), false)

  // Trigger lockout with a 1-second window so we verify automatic expiry deterministically
  for (let i = 0; i < MAX_TOTP_ATTEMPTS; i++) {
    await recordTwoFactorFailure(userId, 1)
  }
  assert.equal(await isTwoFactorLocked(userId), true, 'user should be locked after MAX_TOTP_ATTEMPTS')

  // Wait for window expiry (> 1.05s) — lockout must lift automatically (not permanent!)
  await new Promise((r) => setTimeout(r, 1100))
  assert.equal(await isTwoFactorLocked(userId), false, 'lockout must automatically expire after cooldown')

  // Explicit clear (e.g. password reset or valid login) also lifts lockout immediately
  for (let i = 0; i < MAX_TOTP_ATTEMPTS; i++) {
    await recordTwoFactorFailure(userId, 900)
  }
  assert.equal(await isTwoFactorLocked(userId), true)
  await clearTwoFactorAttempts(userId)
  assert.equal(await isTwoFactorLocked(userId), false)
})

test('P0.4 scoped WS tokens: short-lived HMAC token binds to DB session and revokes immediately', async (t) => {
  const prisma = await openTempDb(t, 'fc-p04-ws-')
  const user = await prisma.user.create({
    data: { email: 'ws@test.invalid', username: 'ws_user', name: 'WS User', passwordHash: 'h' },
  })
  const rawCookieToken = 'a'.repeat(64)
  const session = await prisma.session.create({
    data: {
      userId: user.id,
      token: rawCookieToken,
      sessionToken: rawCookieToken,
      expiresAt: new Date(Date.now() + 86400_000),
    },
  })

  const minted = mintWsToken({ userId: user.id, sessionId: session.id, ttlSeconds: 300 })
  assert.match(minted.token, /^fcws\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.notEqual(minted.token, rawCookieToken, 'WS token must never expose raw fc_session token')

  // Valid token resolves active session
  const verified = verifyWsToken(minted.token)
  assert.equal(verified?.userId, user.id)
  assert.equal(verified?.sessionId, session.id)
  const resolved = await findActiveSession(prisma, minted.token)
  assert.equal(resolved?.id, session.id)

  // Tampered token rejected
  assert.equal(verifyWsToken(`${minted.token}tamper`), null)
  assert.equal(await findActiveSession(prisma, `${minted.token}tamper`), null)

  // Expired token rejected
  const expired = mintWsToken({ userId: user.id, sessionId: session.id, ttlSeconds: 30, nowMs: Date.now() - 60_000 })
  assert.equal(verifyWsToken(expired.token), null)
  assert.equal(await findActiveSession(prisma, expired.token), null)

  // Revoking DB session immediately invalidates an otherwise-unexpired WS token
  await prisma.session.delete({ where: { id: session.id } })
  assert.equal(await findActiveSession(prisma, minted.token), null, 'revoked session must reject WS token')
})

test('P0.4 MemoryCache: strictly bounded entry count and fixed-window incr TTL', async () => {
  const cache = new MemoryCache(64)
  for (let i = 0; i < 200; i++) {
    await cache.set(`k:${i}`, i, 60)
  }
  assert.ok(cache.size() <= 64, `cache size ${cache.size()} exceeded max bound 64`)

  // Fixed-window incr: incrementing repeatedly must NOT reset TTL forever
  const k = 'fixed-win'
  assert.equal(await cache.incr(k, 1), 1)
  await new Promise((r) => setTimeout(r, 600))
  assert.equal(await cache.incr(k, 1), 2)
  await new Promise((r) => setTimeout(r, 500))
  // Total elapsed > 1.1s since first incr -> fixed 1s window must have expired!
  assert.equal(await cache.incr(k, 1), 1, 'fixed window must expire even after intermediate increments')
})

test('P0.4 write limiter: rotating random bogus fc_session cookies from one IP cannot bypass 429', async () => {
  const attackerIp = '198.51.100.222'
  let saw429 = false
  const totalAttempts = MAX_DISTINCT_COOKIES_PER_IP + WRITE_LIMIT_MAX + 5
  for (let i = 0; i < totalAttempts; i++) {
    const r = new NextRequest('http://localhost/api/friends', {
      method: 'POST',
      headers: {
        'x-forwarded-for': attackerIp,
        cookie: `fc_session=bogus-rotated-cookie-${i}`,
      },
    })
    const res = await proxy(r)
    if (res.status === 429) {
      saw429 = true
      break
    }
  }
  assert.equal(saw429, true, 'cookie rotation from one IP must eventually hit 429')
})
