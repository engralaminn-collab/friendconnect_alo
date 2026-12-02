/**
 * Integration test for the voice-turn + calls-status endpoints.
 *
 * Boots the real standalone Next server against a throwaway SQLite database.
 * No ASR provider is configured in this environment, so the transcription
 * paths must report `configured: false` (503) honestly — never a fabricated
 * transcript, never a panic. Authorization contract is pinned:
 *   401 unauthenticated · 403 non-member · 400 malformed · 503 unconfigured ASR
 *   200 + capability booleans for the authenticated probe.
 * Actual audio transcription is covered by unit tests against a mock provider
 * and requires real ASR infrastructure to verify end-to-end (external dep).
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
  const rand = Math.random().toString(16).slice(2, 6)
  const suffix = `${name.slice(0, 4).toLowerCase()}${Date.now().toString(36)}_${rand}`
  const credentials = { name, username: suffix, email: `${suffix}@voice-turn.invalid`, password: 'ValidPassw0rd!' }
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

test('voice-turn enforces auth/membership and reports ASR-unconfigured honestly; calls-status is authenticated', { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'friendconnect-voice-turn-'))
  const dbFile = join(root, 'isolated.sqlite')
  const uploadPath = join(root, 'uploads')
  const appPort = await freePort()
  const base = `http://127.0.0.1:${appPort}`

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: `file:${dbFile}`,
    NEXTAUTH_SECRET: 'integration-voice-turn-secret-001',
    NEXTAUTH_URL: base,
    APP_ORIGIN: base,
    APP_DIR: repo,
    UPLOAD_DIR: uploadPath,
    PORT: String(appPort),
    HOSTNAME: '127.0.0.1',
    REDIS_URL: '',
    // ASR deliberately NOT configured — the route must say so (503 configured:false).
  }
  for (const key of ['JARA_ASR_URL', 'WHISPER_URL', 'FASTER_WHISPER_URL', 'WHISPER_STT_URL', 'OPENAI_API_KEY', 'JARA_VOICE_USE_OPENAI']) {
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

  const audioBlob = new Blob([Buffer.from('RIFF-fake-voice-turn')], { type: 'audio/wav' })

  function voiceTurnForm(conversationId) {
    const form = new FormData()
    form.append('audio', audioBlob, 'turn.wav')
    if (conversationId !== undefined) form.append('conversationId', conversationId)
    return form
  }

  // 1) Unauthenticated -> 401
  const unauth = await fetch(`${base}/api/jara/voice-turn`, { method: 'POST', body: voiceTurnForm('conv-any') })
  assert.equal(unauth.status, 401)

  // 2) Unauthenticated calls-status probe -> 401
  const unauthStatus = await fetch(`${base}/api/jara/calls-status`)
  assert.equal(unauthStatus.status, 401)

  const alice = await registerAndLogin(base, 'VoiceAlice')
  const bob = await registerAndLogin(base, 'VoiceBob')
  const carol = await registerAndLogin(base, 'VoiceCarol')

  // Befriend Alice <-> Bob and open their direct conversation.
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

  // 3) Non-member -> 403
  const stranger = await fetch(`${base}/api/jara/voice-turn`, {
    method: 'POST',
    headers: { cookie: cookieHeader(carol.jar) },
    body: voiceTurnForm(conv.id),
  })
  assert.equal(stranger.status, 403)

  // A member cannot send audio to Jara for a conversation she has not joined.
  const notInvited = await fetch(`${base}/api/jara/voice-turn`, {
    method: 'POST', headers: { cookie: cookieHeader(alice.jar) }, body: voiceTurnForm(conv.id),
  })
  assert.equal(notInvited.status, 409)

  // Create a real direct conversation with the permanent Jara identity.
  const jaraConvRes = await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieHeader(alice.jar) },
    body: JSON.stringify({ type: 'direct', memberIds: ['jara-ai-system-001'] }),
  })
  const jaraConvText = await jaraConvRes.text()
  assert.ok([200, 201].includes(jaraConvRes.status), jaraConvText)
  const jaraConv = JSON.parse(jaraConvText).conversation
  assert.ok(jaraConv?.id)

  // 4) Member and Jara invited, no ASR configured -> 503, never fabricated text.
  const member = await fetch(`${base}/api/jara/voice-turn`, {
    method: 'POST',
    headers: { cookie: cookieHeader(alice.jar) },
    body: voiceTurnForm(jaraConv.id),
  })
  const memberText = await member.text()
  assert.equal(member.status, 503, memberText)
  const memberJson = JSON.parse(memberText)
  assert.equal(memberJson.configured, false)
  assert.ok(!memberJson.text, 'must not fabricate a transcript')

  // 5) Malformed: missing conversationId -> 400
  const malformed = await fetch(`${base}/api/jara/voice-turn`, {
    method: 'POST',
    headers: { cookie: cookieHeader(alice.jar) },
    body: voiceTurnForm(undefined),
  })
  assert.equal(malformed.status, 400)

  // 6) Missing audio file -> 400
  const noAudio = new FormData()
  noAudio.append('conversationId', jaraConv.id)
  const missingAudio = await fetch(`${base}/api/jara/voice-turn`, {
    method: 'POST',
    headers: { cookie: cookieHeader(alice.jar) },
    body: noAudio,
  })
  assert.equal(missingAudio.status, 400)

  // 7) Authenticated calls-status probe -> 200 with coarse booleans (default config: enabled)
  const probe = await fetch(`${base}/api/jara/calls-status`, { headers: { cookie: cookieHeader(alice.jar) } })
  assert.equal(probe.status, 200)
  const probeJson = await probe.json()
  assert.equal(typeof probeJson.calls, 'boolean')
  assert.equal(typeof probeJson.voice, 'boolean')
  assert.equal(typeof probeJson.killSwitch, 'boolean')
  assert.equal(typeof probeJson.callsDisabled, 'boolean')
})
