/**
 * Cycle 1 regression: operations endpoints must not leak internals to anonymous
 * callers, and Compose must encode the documented runtime topology.
 *
 * The anonymous contract for /api/health is deliberately minimal: enough for an
 * uptime probe (HTTP status + `status`), not enough to draw the internal
 * topology (which dependencies exist, which are configured, process age).
 * The detailed breakdown requires the metrics credential (METRICS_TOKEN) or an
 * admin/superadmin session.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repo = resolve(process.cwd())

async function withTempDb(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'fc-ops-'))
  process.env.DATABASE_URL = `file:${join(dir, 'test.sqlite')}`
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
}

test('anonymous /api/health exposes liveness only, never the internal checks map', async (t) => {
  const prevPolicy = process.env.METRICS_TOKEN
  delete process.env.METRICS_TOKEN
  delete process.env.SOCKET_INTERNAL_URL
  await withTempDb(t)
  t.after(() => {
    if (prevPolicy === undefined) delete process.env.METRICS_TOKEN
    else process.env.METRICS_TOKEN = prevPolicy
  })
  const { GET } = await import('../../src/app/api/health/route')
  const res = await GET(new Request('http://127.0.0.1:3000/api/health') as never)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(typeof body.status, 'string')
  assert.equal(body.checks, undefined, 'anonymous response must not include the checks map')
  assert.equal(body.version, undefined)
  assert.equal(body.uptime, undefined)
})

test('bearer METRICS_TOKEN unlocks the detailed /api/health breakdown', async (t) => {
  const prevToken = process.env.METRICS_TOKEN
  process.env.METRICS_TOKEN = 'test-metrics-token-for-unit-test-only'
  process.env.SOCKET_INTERNAL_URL = 'http://127.0.0.1:1'
  await withTempDb(t)
  t.after(() => {
    if (prevToken === undefined) delete process.env.METRICS_TOKEN
    else process.env.METRICS_TOKEN = prevToken
    delete process.env.SOCKET_INTERNAL_URL
  })
  const { GET } = await import('../../src/app/api/health/route')
  const res = await GET(
    new Request('http://127.0.0.1:3000/api/health', {
      headers: { authorization: 'Bearer test-metrics-token-for-unit-test-only' },
    }) as never,
  )
  const body = await res.json()
  assert.equal(typeof body.checks, 'object', 'authorized callers see the checks map')
  assert.equal(body.checks.database, 'ok')
  assert.equal(typeof body.checks.realtime, 'string')
})

test('/api/metrics is never anonymously readable; bearer token unlocks it', async (t) => {
  const prevToken = process.env.METRICS_TOKEN
  delete process.env.METRICS_TOKEN
  await withTempDb(t)
  try {
    const { GET } = await import('../../src/app/api/metrics/route')
    const anon = await GET(new Request('http://127.0.0.1:3000/api/metrics') as never)
    assert.equal(anon.status, 401)

    process.env.METRICS_TOKEN = 'metrics-secret-for-test'
    const authed = await GET(
      new Request('http://127.0.0.1:3000/api/metrics', {
        headers: { authorization: 'Bearer metrics-secret-for-test' },
      }) as never,
    )
    assert.equal(authed.status, 200)
    const text = await authed.text()
    assert.match(text, /friendconnect_users_total/)

    const wrong = await GET(
      new Request('http://127.0.0.1:3000/api/metrics', {
        headers: { authorization: 'Bearer metrics-wrong' },
      }) as never,
    )
    assert.equal(wrong.status, 401)
  } finally {
    if (prevToken === undefined) delete process.env.METRICS_TOKEN
    else process.env.METRICS_TOKEN = prevToken
  }
})

test('anonymous probes of JARA owner diagnostics are rejected', async (t) => {
  await withTempDb(t)
  const renderer = await import('../../src/app/api/jara/renderer/status/route')
  const health = await import('../../src/app/api/jara/health/route')
  const emergency = await import('../../src/app/api/jara/emergency/route')
  for (const [name, res] of [
    ['/api/jara/renderer/status', await renderer.GET()],
    ['/api/jara/health', await health.GET()],
    ['/api/jara/emergency', await emergency.GET()],
  ] as const) {
    assert.equal(res.status, 401, `${name} must reject anonymous callers, got ${res.status}`)
  }
})

test('compose topology: mysql primary datastore, loopback-only socket port, migrations before traffic', async () => {
  const compose = await readFile(join(repo, 'docker-compose.yml'), 'utf8')
  assert.match(compose, /mysql:\s*\n\s+image: mysql:8/, 'compose must define a mysql:8 service')
  assert.match(compose, /\$\{SOCKET_BIND_HOST:-127\.0\.0\.1\}:3003:3003/, 'socket port must default to loopback binding')
  assert.match(compose, /condition: service_healthy/, 'app/socket must wait for healthy dependencies')
  assert.match(compose, /mysqladmin", "ping/, 'mysql service must define a healthcheck')
  assert.ok(!/^\s+- "3003:3003"/m.test(compose), 'socket port must not be world-publishable')
})
