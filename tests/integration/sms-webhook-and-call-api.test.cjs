'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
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
    if (i > 0) {
      const name = pair.slice(0, i)
      const value = pair.slice(i + 1)
      if (value) jar.set(name, value)
      else jar.delete(name)
    }
  }
}

function cookieHeader(jar) {
  return Array.from(jar, ([name, value]) => `${name}=${value}`).join('; ')
}

async function waitHealthy(url, child, output) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Next server exited early (${child.exitCode})\n${output()}`)
    try {
      const res = await fetch(`${url}/api/health`)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Next server did not become healthy\n${output()}`)
}

function signTwilio(publicUrl, authToken, params) {
  const canonical = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], publicUrl)
  return crypto.createHmac('sha1', authToken).update(canonical, 'utf8').digest('base64')
}

test('Live HTTP: SMS webhook signature + duplicate replay dedup + unallowed sender audit, Engineering Agent RBAC, and Jara Call session lifecycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-sms-call-int-'))
  const dbPath = join(dir, 'test.db')
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const publicWebhookUrl = 'https://app.friendconnect.test/api/jara/sms/webhook'
  const twilioSecret = 'twilio-test-auth-token-001'
  const superAdminPhone = '+8801712345678'

  // Seed isolated SQLite DB with a Super Admin user and enabled Twilio inbound SMS config
  const prevDbUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = `file:${dbPath}`
  const runtimePath = resolve(repo, 'src/lib/db-runtime.js')
  delete require.cache[runtimePath]
  const { prisma } = require(runtimePath)

  const superAdmin = await prisma.user.create({
    data: {
      email: 'superadmin-sms@test.invalid',
      username: 'superadminsms',
      name: 'Super Admin SMS',
      passwordHash: 'not-used-directly',
      role: 'superadmin',
    },
  })
  await prisma.jaraSmsConfig.create({
    data: {
      enabled: true,
      inboundEnabled: true,
      outboundEnabled: false,
      provider: 'twilio',
      senderId: '+15550001111',
      webhookSecret: twilioSecret,
      updatedBy: superAdmin.id,
    },
  })

  if (prevDbUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = prevDbUrl

  const logs = []
  const child = spawn(process.execPath, [resolve(repo, '.next/standalone/server.js')], {
    cwd: resolve(repo, '.next/standalone'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      DATABASE_URL: `file:${dbPath}`,
      NEXTAUTH_URL: baseUrl,
      NEXTAUTH_SECRET: 'integration-test-secret-do-not-use-in-prod-000001',
      ENGINEERING_AGENT_ENABLED: 'true',
      ENGINEERING_AGENT_REPO_ROOT: repo,
      JARA_SUPER_ADMIN_SMS_NUMBERS: superAdminPhone,
      JARA_SMS_PUBLIC_WEBHOOK_URL: publicWebhookUrl,
      TWILIO_AUTH_TOKEN: twilioSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => logs.push(d.toString()))
  child.stderr.on('data', (d) => logs.push(d.toString()))

  try {
    await waitHealthy(baseUrl, child, () => logs.join(''))

    // 1. SMS webhook rejects forged Twilio signature (401)
    const badParams = { From: superAdminPhone, To: '+15550001111', Body: 'AGENT status', MessageSid: 'SM_BAD_SIG' }
    const badSigRes = await fetch(`${baseUrl}/api/jara/sms/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': 'invalid-signature',
      },
      body: new URLSearchParams(badParams).toString(),
    })
    assert.equal(badSigRes.status, 401)

    // 2. Valid signature from non-allowlisted phone attempting AGENT command -> NOT handled + audited denial
    const forgedSenderParams = {
      From: '+8801999999999',
      To: '+15550001111',
      Body: 'AGENT status',
      MessageSid: 'SM_FORGED_SENDER_001',
    }
    const forgedRes = await fetch(`${baseUrl}/api/jara/sms/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': signTwilio(publicWebhookUrl, twilioSecret, forgedSenderParams),
      },
      body: new URLSearchParams(forgedSenderParams).toString(),
    })
    assert.equal(forgedRes.status, 200)
    const forgedBody = await forgedRes.json()
    assert.equal(forgedBody.ok, true)
    assert.equal(forgedBody.agentHandled, false)

    // 3. Valid signature from allowlisted Super Admin phone -> executes ONCE, duplicate delivery is deduplicated!
    const validAgentParams = {
      From: superAdminPhone,
      To: '+15550001111',
      Body: 'AGENT propose src/app/page.tsx | Live webhook dedup test',
      MessageSid: 'SM_REPLAY_DEDUP_001',
    }
    const validSig = signTwilio(publicWebhookUrl, twilioSecret, validAgentParams)

    const firstRes = await fetch(`${baseUrl}/api/jara/sms/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': validSig,
      },
      body: new URLSearchParams(validAgentParams).toString(),
    })
    assert.equal(firstRes.status, 200)
    const firstBody = await firstRes.json()
    assert.equal(firstBody.ok, true)
    assert.equal(firstBody.agentHandled, true)
    assert.equal(firstBody.duplicate, false)

    // Replay the EXACT same webhook delivery (simulating Twilio retry)
    const replayRes = await fetch(`${baseUrl}/api/jara/sms/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': validSig,
      },
      body: new URLSearchParams(validAgentParams).toString(),
    })
    assert.equal(replayRes.status, 200)
    const replayBody = await replayRes.json()
    assert.equal(replayBody.ok, true)
    assert.equal(replayBody.duplicate, true)
    assert.equal(replayBody.agentHandled, false)

    // Verify DB state directly: exactly 1 outbound reply for SM_REPLAY_DEDUP_001 + 1 denied audit for forged sender
    const outboundReplies = await prisma.jaraSmsMessage.findMany({
      where: { direction: 'outbound', toNumber: superAdminPhone },
    })
    assert.equal(outboundReplies.length, 1, 'Duplicate webhook delivery must NEVER create a second Coding Agent reply')
    const deniedAudits = await prisma.auditLog.findMany({
      where: { action: 'eng_agent.sms_bridge.denied' },
    })
    assert.ok(deniedAudits.length >= 1, 'Forged/unallowed sender AGENT command must be recorded in AuditLog')

    // 4. Unauthenticated requests to Engineering Agent & Jara Call MUST return 401
    const unauthAgent = await fetch(`${baseUrl}/api/admin/engineering-agent`)
    assert.equal(unauthAgent.status, 401)
    const unauthCall = await fetch(`${baseUrl}/api/jara/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callType: 'video', consent: { transcription: true } }),
    })
    assert.equal(unauthCall.status, 401)

    // 5. Register & login a regular user -> Engineering Agent 403, Jara Call consent gate 400 -> create 201 -> interrupt -> DELETE
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Regular Caller',
        username: 'regcaller01',
        email: 'regcaller01@test.invalid',
        password: 'StrongPassword#2026',
      }),
    })
    assert.equal(reg.status, 201)

    const jar = new Map()
    const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`)
    collectCookies(csrfRes, jar)
    const { csrfToken } = await csrfRes.json()

    const loginRes = await fetch(`${baseUrl}/api/auth/callback/credentials`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        csrfToken,
        identifier: 'regcaller01@test.invalid',
        password: 'StrongPassword#2026',
        json: 'true',
      }).toString(),
    })
    collectCookies(loginRes, jar)

    // Regular user CANNOT access Engineering Agent
    const userAgentGet = await fetch(`${baseUrl}/api/admin/engineering-agent`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    assert.equal(userAgentGet.status, 403)

    const userAgentPost = await fetch(`${baseUrl}/api/admin/engineering-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ tool: 'repo.git_status', args: {} }),
    })
    assert.equal(userAgentPost.status, 403)

    // Jara Call rejects missing transcription consent (400)
    const noConsentCall = await fetch(`${baseUrl}/api/jara/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ callType: 'video', consent: { transcription: false } }),
    })
    assert.equal(noConsentCall.status, 400)

    // Jara Call succeeds with explicit transcription consent (201), discloses AI identity, interrupts, and ends cleanly
    const startCall = await fetch(`${baseUrl}/api/jara/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ callType: 'video', consent: { transcription: true, recording: false, retainTranscript: false } }),
    })
    assert.equal(startCall.status, 201)
    const started = await startCall.json()
    assert.equal(started.session.aiIdentity.isAI, true)
    assert.equal(started.session.callType, 'video')
    assert.equal(started.session.vision.permitted, false)

    const sid = started.session.sessionId
    const interruptRes = await fetch(`${baseUrl}/api/jara/call/${encodeURIComponent(sid)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar) },
      body: JSON.stringify({ action: 'interrupt' }),
    })
    assert.equal(interruptRes.status, 200)
    const interrupted = await interruptRes.json()
    assert.equal(interrupted.session.interruptions, 1)

    const endRes = await fetch(`${baseUrl}/api/jara/call/${encodeURIComponent(sid)}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader(jar) },
    })
    assert.equal(endRes.status, 200)
    const ended = await endRes.json()
    assert.equal(ended.session.state, 'ended')
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
