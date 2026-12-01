/**
 * Integration test for POST /api/livekit/jara-participant.
 *
 * Boots the real standalone Next server against a throwaway SQLite database.
 * LiveKit SFU is NOT configured in this environment, so these assertions pin
 * down the authorization contract and the honest ordering of checks:
 *   401 unauthenticated · 403 non-member · 400 malformed · 409 Jara-not-a-
 *   participant-in-this-conversation (deterministic: default Jara config has
 *   calls enabled, and the DM created here never includes Jara).
 * The 200/token path is covered by unit tests (JWT claims) and by the
 * coturn-livekit-runtime CI job (SFU reachability/token validation). What is
 * NOT covered anywhere yet — actual Jara media flowing to other participants —
 * is reported as an external/device blocker, not as passing.
 */
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('fs/promises')
const { tmpdir } = require('os')
const { join, resolve } = require('path')
const { spawn } = require('child_process')
const net = require('net')

const repo = resolve(__dirname, '../..')

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

function collectCookies(response, jar) {
  const headers = response.headers.getSetCookie?.() || [response.headers.get('set-cookie')].filter(Boolean)
  for (const header of headers) {
    const pair = header.split(';', 1)[0]
    const i = pair.indexOf('=')
    if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1))
  }
}

function cookieHeader(jar) {
  return Array.from(jar, ([k, v]) => `${k}=${v}`).join('; ')
}

async function waitHealthy(url, child, output) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Next server exited early (${child.exitCode})\n${output()}`)
    try {
      const response = await fetch(`${url}/api/health`)
      if (response.status < 500) return
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Next server health timeout\n${output()}`)
}

async function registerAndLogin(base, name) {
  const jar = new Map()
  const suffix = `${name}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`.toLowerCase()
  const credentials = { name, username: suffix, email: `${suffix}@livekit-jara.invalid`, password: 'ValidPassw0rd!' }
  const register = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  })
  const regText = await register.text()
  assert.equal(register.status, 201, regText)
  const regJson = JSON.parse(regText)

  const csrfResponse = await fetch(`${base}/api/auth/csrf`)
  collectCookies(csrfResponse, jar)
  const { csrfToken } = await csrfResponse.json()
  const form = new URLSearchParams({
    csrfToken,
    identifier: credentials.username,
    password: credentials.password,
    callbackUrl: `${base}/`,
    json: 'true',
  })
  const login = await fetch(`${base}/api/auth/callback/credentials`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
    body: form,
  })
  collectCookies(login, jar)
  assert.ok([200, 302].includes(login.status), `login status ${login.status}`)
  return { jar, credentials, user: regJson.user }
}

test('jara-participant token endpoint enforces auth, membership and Jara participation', { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'friendconnect-livekit-jara-'))
  const dbFile = join(root, 'isolated.sqlite')
  const uploadPath = join(root, 'uploads')
  const appPort = await freePort()
  const base = `http://127.0.0.1:${appPort}`

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: `file:${dbFile}`,
    NEXTAUTH_SECRET: 'integration-livekit-jara-secret-001',
    NEXTAUTH_URL: base,
    APP_ORIGIN: base,
    APP_DIR: repo,
    UPLOAD_DIR: uploadPath,
    PORT: String(appPort),
    HOSTNAME: '127.0.0.1',
    REDIS_URL: '',
    // LiveKit deliberately NOT configured — the 409 Jara-participation check
    // must fire before any token mint, so results stay deterministic.
  }
  for (const key of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'NEXT_PUBLIC_LIVEKIT_URL']) {
    delete env[key]
  }

  const app = spawn(process.execPath, [join(repo, '.next/standalone/server.js')], {
    cwd: join(repo, '.next/standalone'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let appLogs = ''
  app.stdout.on('data', (d) => { appLogs += d.toString() })
  app.stderr.on('data', (d) => { appLogs += d.toString() })

  t.after(async () => {
    app.kill('SIGTERM')
    await new Promise((r) => app.once('exit', r))
    await rm(root, { recursive: true, force: true })
  })

  await waitHealthy(base, app, () => appLogs)

  // 1) Unauthenticated -> 401
  const unauth = await fetch(`${base}/api/livekit/jara-participant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: 'conv-any' }),
  })
  assert.equal(unauth.status, 401)

  const alice = await registerAndLogin(base, 'JaAlice')
  const bob = await registerAndLogin(base, 'JaBob')
  const carol = await registerAndLogin(base, 'JaCarol')

  // Befriend Alice <-> Bob, then open their direct conversation.
  const frRes = await fetch(`${base}/api/friends`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(alice.jar) },
    body: JSON.stringify({ action: 'request', targetId: bob.user.id }),
  })
  assert.equal(frRes.status, 200, await frRes.text())
  const acceptRes = await fetch(`${base}/api/friends/request/${alice.user.id}/accept`, {
    method: 'POST',
    headers: { cookie: cookieHeader(bob.jar) },
  })
  assert.equal(acceptRes.status, 200, await acceptRes.text())

  const convRes = await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(alice.jar) },
    body: JSON.stringify({ type: 'direct', memberIds: [bob.user.id] }),
  })
  const convText = await convRes.text()
  assert.ok([200, 201].includes(convRes.status), convText)
  const conv = JSON.parse(convText).conversation
  assert.ok(conv?.id, 'conversation id expected')

  // 2) Non-member -> 403
  const stranger = await fetch(`${base}/api/livekit/jara-participant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(carol.jar) },
    body: JSON.stringify({ conversationId: conv.id }),
  })
  assert.equal(stranger.status, 403)

  // 3) Member, but Jara is not a participant of this conversation -> 409
  const member = await fetch(`${base}/api/livekit/jara-participant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(alice.jar) },
    body: JSON.stringify({ conversationId: conv.id }),
  })
  const memberText = await member.text()
  assert.equal(member.status, 409, memberText)
  assert.match(memberText, /Jara is not a participant/i)

  // 4) Malformed body -> 400 (authenticated)
  const malformed = await fetch(`${base}/api/livekit/jara-participant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(alice.jar) },
    body: JSON.stringify({ conversationId: '' }),
  })
  assert.equal(malformed.status, 400)
})
