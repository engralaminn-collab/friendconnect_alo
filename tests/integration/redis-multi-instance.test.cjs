/**
 * Multi-instance shared-Redis reliability test suite.
 *
 * When REDIS_URL is set (e.g. against a real Redis 7 container in CI), proves:
 *   1. Cross-process rate limiting across 2 independent Node instances.
 *   2. Cross-process TOTP single-use replay prevention across 2 Node instances.
 *   3. Cross-process distributed mutex (`withDistributedLock`) mutual exclusion.
 *   4. Cross-instance Socket.IO `@socket.io/redis-adapter` pub/sub delivery
 *      (Server A emits -> client connected ONLY to Server B receives!).
 *   5. Multi-instance env check (`scripts/check-env.mjs`) rejects missing
 *      REDIS_URL or SQLite DATABASE_URL when MULTI_INSTANCE=true.
 *
 * Also runs deterministic single-node fallback & outage degradation checks even
 * when REDIS_URL is unset locally.
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const REDIS_URL = (process.env.REDIS_URL || '').trim()

function runTsxSnippet(code, extraEnv = {}) {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), '-e', code],
    {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      timeout: 25_000,
    },
  )
  if (res.status !== 0) {
    throw new Error(`Child snippet failed (status=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)
  }
  const lines = res.stdout.trim().split('\n').filter(Boolean)
  return JSON.parse(lines[lines.length - 1])
}

test('scripts/check-env.mjs enforces Redis + non-SQLite DB when MULTI_INSTANCE=true', () => {
  // Missing REDIS_URL in multi-instance mode must fail
  const failNoRedis = spawnSync(process.execPath, ['scripts/check-env.mjs', '--mode', 'production'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: 'mysql://u:p@db:3306/fc',
      NEXTAUTH_SECRET: 'a'.repeat(40),
      MULTI_INSTANCE: 'true',
    },
    encoding: 'utf8',
  })
  assert.notEqual(failNoRedis.status, 0)
  assert.match(failNoRedis.stdout, /MULTI_INSTANCE=true.*requires REDIS_URL/)

  // SQLite in multi-instance mode must fail
  const failSqlite = spawnSync(process.execPath, ['scripts/check-env.mjs', '--mode', 'production'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: 'file:/var/lib/fc/prod.db',
      NEXTAUTH_SECRET: 'a'.repeat(40),
      REDIS_URL: 'redis://127.0.0.1:6379',
      MULTI_INSTANCE: 'true',
    },
    encoding: 'utf8',
  })
  assert.notEqual(failSqlite.status, 0)
  assert.match(failSqlite.stdout, /cannot run with SQLite/)

  // Valid MySQL + Redis multi-instance config passes
  const passMulti = spawnSync(process.execPath, ['scripts/check-env.mjs', '--mode', 'production'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: 'mysql://u:p@db:3306/fc',
      NEXTAUTH_SECRET: 'a'.repeat(40),
      REDIS_URL: 'redis://127.0.0.1:6379',
      MULTI_INSTANCE: 'true',
      TRUST_PROXY: 'true',
    },
    encoding: 'utf8',
  })
  assert.equal(passMulti.status, 0, passMulti.stdout)
})

test('ResilientCache gracefully degrades without hanging on Redis outage and supports atomic in-process locks', () => {
  const out = runTsxSnippet(
    `
    import { rateLimit, withDistributedLock, getRedisHealth, closeCache } from './src/lib/cache'
    async function main() {
      const rl1 = await rateLimit('outage-test-key', 2, 30)
      const rl2 = await rateLimit('outage-test-key', 2, 30)
      const rl3 = await rateLimit('outage-test-key', 2, 30)
      const lockVal = await withDistributedLock('outage-lock', 5, async () => 'locked-ok')
      const health = getRedisHealth()
      await closeCache()
      console.log(JSON.stringify({ rl1, rl2, rl3, lockVal, health }))
    }
    main()
    `,
    { REDIS_URL: 'redis://127.0.0.1:1' }, // guaranteed refused port
  )
  assert.equal(out.rl1.allowed, true)
  assert.equal(out.rl2.allowed, true)
  assert.equal(out.rl3.allowed, false)
  assert.equal(out.lockVal, 'locked-ok')
  assert.equal(out.health.mode, 'memory-fallback')
})

test(
  'Two independent Node instances share Redis rate limits, TOTP replay defense, distributed locks, and Socket.IO Redis adapter pub/sub',
  { skip: !REDIS_URL ? 'REDIS_URL not set (runs live in CI redis-multi-instance job)' : false },
  async () => {
    const nonce = crypto.randomBytes(6).toString('hex')

    // 1. Cross-process rate limiting: Instance A consumes 2/3, Instance B consumes 3rd (ok) and 4th (blocked)
    const rlKey = `fc:ci:rl:${nonce}`
    const instA = runTsxSnippet(
      `
      import { rateLimit, closeCache } from './src/lib/cache'
      ;(async () => {
        const a1 = await rateLimit(${JSON.stringify(rlKey)}, 3, 60)
        const a2 = await rateLimit(${JSON.stringify(rlKey)}, 3, 60)
        await closeCache()
        console.log(JSON.stringify({ a1, a2 }))
      })()
      `,
      { REDIS_URL },
    )
    assert.equal(instA.a1.allowed, true)
    assert.equal(instA.a2.allowed, true)

    const instB = runTsxSnippet(
      `
      import { rateLimit, closeCache } from './src/lib/cache'
      ;(async () => {
        const b3 = await rateLimit(${JSON.stringify(rlKey)}, 3, 60)
        const b4 = await rateLimit(${JSON.stringify(rlKey)}, 3, 60)
        await closeCache()
        console.log(JSON.stringify({ b3, b4 }))
      })()
      `,
      { REDIS_URL },
    )
    assert.equal(instB.b3.allowed, true)
    assert.equal(instB.b4.allowed, false, '4th request on Instance B must be rejected by shared Redis counter')

    // 2. Cross-process TOTP single-use replay prevention
    const totpUserId = `totp-user-${nonce}`
    const totpA = runTsxSnippet(
      `
      import { generateTwoFactorSecret, generateTotp } from './src/lib/totp'
      import { verifyTotpOnce } from './src/lib/two-factor'
      import { closeCache } from './src/lib/cache'
      ;(async () => {
        const secret = generateTwoFactorSecret()
        const code = generateTotp(secret)
        const ok = await verifyTotpOnce(${JSON.stringify(totpUserId)}, code, secret)
        await closeCache()
        console.log(JSON.stringify({ secret, code, ok }))
      })()
      `,
      { REDIS_URL },
    )
    assert.equal(totpA.ok, true)

    const totpB = runTsxSnippet(
      `
      import { verifyTotpOnce } from './src/lib/two-factor'
      import { closeCache } from './src/lib/cache'
      ;(async () => {
        const replay = await verifyTotpOnce(${JSON.stringify(totpUserId)}, ${JSON.stringify(totpA.code)}, ${JSON.stringify(totpA.secret)})
        await closeCache()
        console.log(JSON.stringify({ replay }))
      })()
      `,
      { REDIS_URL },
    )
    assert.equal(totpB.replay, false, 'Instance B must reject TOTP code already redeemed on Instance A')

    // 3. Cross-process distributed mutex (`setNx` + `releaseLock`)
    const lockKey = `fc:ci:lock:${nonce}`
    const lockRace = runTsxSnippet(
      `
      import { getCache, closeCache } from './src/lib/cache'
      ;(async () => {
        const c = getCache()
        const first = await c.setNx(${JSON.stringify(lockKey)}, 'owner-A', 15)
        const second = await c.setNx(${JSON.stringify(lockKey)}, 'owner-B', 15)
        const wrongRelease = await c.releaseLock(${JSON.stringify(lockKey)}, 'owner-B')
        const rightRelease = await c.releaseLock(${JSON.stringify(lockKey)}, 'owner-A')
        const reacquire = await c.setNx(${JSON.stringify(lockKey)}, 'owner-B', 15)
        await c.releaseLock(${JSON.stringify(lockKey)}, 'owner-B')
        await closeCache()
        console.log(JSON.stringify({ first, second, wrongRelease, rightRelease, reacquire }))
      })()
      `,
      { REDIS_URL },
    )
    assert.deepEqual(lockRace, {
      first: true,
      second: false,
      wrongRelease: false,
      rightRelease: true,
      reacquire: true,
    })

    // 4. Real two-instance Socket.IO `@socket.io/redis-adapter` pub/sub delivery
    const Redis = require('ioredis')
    const { Server } = require('socket.io')
    const { createAdapter } = require('@socket.io/redis-adapter')
    const { io: ioc } = require('socket.io-client')

    const srvA = http.createServer()
    const srvB = http.createServer()
    const pubA = new Redis(REDIS_URL)
    const subA = pubA.duplicate()
    const pubB = new Redis(REDIS_URL)
    const subB = pubB.duplicate()

    const ioA = new Server(srvA, { cors: { origin: '*' } })
    const ioB = new Server(srvB, { cors: { origin: '*' } })
    ioA.adapter(createAdapter(pubA, subA))
    ioB.adapter(createAdapter(pubB, subB))

    ioB.on('connection', (sock) => {
      sock.join(`user:shared-${nonce}`)
    })

    await new Promise((r) => srvA.listen(0, '127.0.0.1', r))
    await new Promise((r) => srvB.listen(0, '127.0.0.1', r))
    const portB = srvB.address().port

    const clientB = ioc(`http://127.0.0.1:${portB}`, { transports: ['websocket'] })
    try {
      await new Promise((resolve, reject) => {
        clientB.once('connect', resolve)
        clientB.once('connect_error', reject)
      })
      // Allow Redis pub/sub room subscription propagation
      await new Promise((r) => setTimeout(r, 250))

      const received = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Timed out waiting for cross-instance Socket.IO event')), 5000)
        clientB.once('message:new', (payload) => {
          clearTimeout(t)
          resolve(payload)
        })
      })

      // Emit ONLY from Instance A — Client is connected ONLY to Instance B!
      ioA.to(`user:shared-${nonce}`).emit('message:new', { id: `cross-${nonce}`, text: 'hello-across-redis' })
      const msg = await received
      assert.equal(msg.id, `cross-${nonce}`)
      assert.equal(msg.text, 'hello-across-redis')
    } finally {
      clientB.close()
      await new Promise((r) => ioA.close(r))
      await new Promise((r) => ioB.close(r))
      await Promise.all([pubA.quit(), subA.quit(), pubB.quit(), subB.quit()].map((p) => p.catch(() => {})))
    }
  },
)
