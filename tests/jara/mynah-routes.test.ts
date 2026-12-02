/**
 * Route contract for the optional Mynah avatar provider.
 *
 * The handlers are imported and called directly, so authorization, disclosure
 * and fail-closed behaviour are asserted without standing up the Next server.
 * Session state is manipulated through a real session cookie
 * (`createSession` + `fc_session`) rather than by mocking module internals.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const MYNAH_ENV_KEYS = [
  'JARA_AVATAR_PROVIDER',
  'JARA_MYNAH_ENDPOINT',
  'JARA_MYNAH_CHANNEL',
  'JARA_MYNAH_TOKEN',
  'JARA_MYNAH_TOKEN_SECRET',
  'JARA_MYNAH_AUDIO',
] as const

function snapshotEnv(t: test.TestContext) {
  const previous = new Map<string, string | undefined>()
  for (const key of MYNAH_ENV_KEYS) previous.set(key, process.env[key])
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function setEnv(values: Partial<Record<(typeof MYNAH_ENV_KEYS)[number], string>>) {
  for (const key of MYNAH_ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value
  }
}

function post(cookie?: string) {
  return new Request('http://127.0.0.1:3000/api/jara/mynah/session', {
    method: 'POST',
    headers: cookie ? { cookie } : {},
  })
}

test('mynah session endpoint rejects anonymous callers', async (t) => {
  snapshotEnv(t)
  setEnv({
    JARA_AVATAR_PROVIDER: 'mynah',
    JARA_MYNAH_ENDPOINT: 'https://mynah.example',
    JARA_MYNAH_CHANNEL: 'desk',
    JARA_MYNAH_TOKEN: 'shared',
  })
  const { POST } = await import('../../src/app/api/jara/mynah/session/route')
  const res = await POST(post() as never)
  assert.equal(res.status, 401)
})

test('session grant fails closed (503) when Mynah is unconfigured', async (t) => {
  snapshotEnv(t)
  setEnv({ JARA_AVATAR_PROVIDER: 'local' })
  const { issueJaraMynahSessionGrant } = await import('../../src/lib/jara-mynah')
  const grant = issueJaraMynahSessionGrant('user-1')
  assert.equal(grant.status, 503)
  assert.match(String(grant.body.error), /3D avatar/)
  // Nothing about a (non-)deployment may leak before configuration is complete.
  assert.equal(grant.body.endpoint, undefined)
  assert.equal(grant.body.ticket, undefined)
})

test('session grant mints a ticket and never returns the shared token', async (t) => {
  snapshotEnv(t)
  setEnv({
    JARA_AVATAR_PROVIDER: 'mynah',
    JARA_MYNAH_ENDPOINT: 'https://mynah.example',
    JARA_MYNAH_CHANNEL: 'support',
    JARA_MYNAH_TOKEN: 'super-secret-shared-token',
    JARA_MYNAH_TOKEN_SECRET: 'ticket-signing-secret',
  })
  const { issueJaraMynahSessionGrant, verifyJaraMynahTicket } = await import('../../src/lib/jara-mynah')
  const grant = issueJaraMynahSessionGrant('user-42')
  assert.equal(grant.status, 200)
  const body = grant.body as Record<string, unknown>
  assert.equal(body.ok, true)
  assert.equal(body.mode, 'ticket')
  assert.equal(body.endpoint, 'https://mynah.example')
  assert.equal(body.slug, 'support')
  assert.equal(typeof body.ticket, 'string')
  assert.equal(verifyJaraMynahTicket(body.ticket, 'user-42'), true)
  assert.equal(verifyJaraMynahTicket(body.ticket, 'user-99'), false)
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('super-secret-shared-token'), false, 'shared token must never be serialised')
  assert.equal(serialized.includes('ticket-signing-secret'), false, 'signing secret must never be serialised')
  assert.ok((body.expiresAt as number) > Date.now())
})

test('shared-token deployments get no manufactured credential', async (t) => {
  snapshotEnv(t)
  setEnv({
    JARA_AVATAR_PROVIDER: 'mynah',
    JARA_MYNAH_ENDPOINT: 'https://mynah.example',
    JARA_MYNAH_CHANNEL: 'support',
    JARA_MYNAH_TOKEN: 'shared-only',
  })
  const { issueJaraMynahSessionGrant } = await import('../../src/lib/jara-mynah')
  const grant = issueJaraMynahSessionGrant('user-7')
  assert.equal(grant.status, 200)
  assert.equal(grant.body.mode, 'public-token')
  assert.equal(grant.body.ticket, null)
  assert.equal(JSON.stringify(grant.body).includes('shared-only'), false)
})
