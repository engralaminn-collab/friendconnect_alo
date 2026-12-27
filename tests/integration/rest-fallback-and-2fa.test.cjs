'use strict'

// End-to-end route coverage with a disposable SQLite database, real standalone
// Next server and real Socket.IO server. Run `npm run build` first.
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const crypto = require('node:crypto')
const bcrypt = require('bcryptjs')
const { io } = require('socket.io-client')

const repo = resolve(__dirname, '../..')
const appDir = join(repo, '.next/standalone')
const secret = 'integration-only-not-a-production-secret-123'

async function port() {
  const s = createServer()
  await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve) })
  const p = s.address().port
  await new Promise((resolve, reject) => s.close(e => e ? reject(e) : resolve()))
  return p
}
async function healthy(url, child, logs) {
  const until = Date.now() + 30000
  while (Date.now() < until) {
    if (child.exitCode !== null || child.spawnError) throw new Error(`server stopped: ${child.spawnError || child.exitCode}\n${logs()}`)
    try { if ((await fetch(url)).ok) return } catch {}
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`health timeout: ${url}\n${logs()}`)
}
function code(secret32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0, value = 0
  const bytes = []
  for (const char of secret32) {
    value = (value << 5) | alphabet.indexOf(char)
    bits += 5
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const hmac = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest()
  const offset = hmac[19] & 15
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0')
}
function event(socket, name) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off(name, listener); reject(new Error(`No ${name} event`)) }, 5000)
    function listener(payload) { clearTimeout(timeout); resolve(payload) }
    socket.once(name, listener)
  })
}

test('REST, socket and 2FA routes with real services', { timeout: 120000 }, async t => {
  assert.ok(existsSync(join(appDir, 'server.js')), 'Standalone build missing; run npm run build with a test NEXTAUTH_SECRET')
  const root = await mkdtemp(join(tmpdir(), 'friendconnect-rest-2fa-'))
  const dbFile = join(root, 'test.db')
  process.env.DATABASE_URL = `file:${dbFile}`
  process.env.DB_ENGINE = ''
  process.env.NODE_ENV = 'test'
  const { prisma } = require('../../src/lib/db-runtime.js')
  const appPort = await port(), socketPort = await port()
  const base = `http://127.0.0.1:${appPort}`
  const env = { ...process.env, NODE_ENV: 'production', DATABASE_URL: `file:${dbFile}`,
    NEXTAUTH_SECRET: 'different-nextauth-secret-only-for-this-test', SOCKET_INTERNAL_SECRET: secret, NEXTAUTH_URL: base, APP_ORIGIN: base,
    PORT: String(appPort), HOSTNAME: '127.0.0.1', SOCKET_PORT: String(socketPort), SOCKET_HOST: '127.0.0.1',
    SOCKET_INTERNAL_URL: `http://127.0.0.1:${socketPort}`, APP_DIR: repo, REDIS_URL: '', UPLOAD_DIR: join(root, 'uploads') }
  let logs = ''
  const children = []
  const sockets = []
  t.after(async () => {
    sockets.forEach(s => s.close())
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.spawnError) return
      await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve() }); child.kill('SIGTERM') })
    }))
    await prisma.$disconnect?.()
    await rm(root, { recursive: true, force: true })
  })
  const start = (args, cwd) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    child.on('error', e => { child.spawnError = e })
    child.stdout.on('data', d => { logs += d })
    child.stderr.on('data', d => { logs += d })
    return child
  }
  const app = start([join(appDir, 'server.js')], appDir)
  const realtime = start(['socket-server.js'], repo)
  await Promise.all([healthy(`${base}/api/health`, app, () => logs), healthy(`http://127.0.0.1:${socketPort}/health`, realtime, () => logs)])

  const accounts = {}
  for (const name of ['alice', 'bob', 'eve', 'limit']) {
    const token = crypto.randomBytes(32).toString('hex')
    const digest = crypto.createHash('sha256').update(token).digest('hex')
    const user = await prisma.user.create({ data: { email: `${name}@example.invalid`, username: name, name,
      passwordHash: await bcrypt.hash('ValidPassw0rd!', 10) } })
    await prisma.profile.create({ data: { userId: user.id, messagePermission: 'FRIENDS' } })
    await prisma.session.create({ data: { userId: user.id, token: digest, sessionToken: digest, expiresAt: new Date(Date.now() + 3600000) } })
    accounts[name] = { id: user.id, token }
  }
  await prisma.friendship.create({ data: { requesterId: accounts.alice.id, receiverId: accounts.bob.id, status: 'ACCEPTED' } })
  const request = async (who, path, body) => {
    const r = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(who ? { cookie: `fc_session=${accounts[who].token}` } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null }
  }
  const bobSocket = io(`http://127.0.0.1:${socketPort}`, { transports: ['websocket'], auth: { token: accounts.bob.token }, reconnection: false })
  sockets.push(bobSocket)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket authentication timeout')), 5000)
    bobSocket.once('auth:ok', () => { clearTimeout(timer); resolve() })
    bobSocket.once('connect_error', e => { clearTimeout(timer); reject(e) })
  })

  await t.test('REST direct and conversation messages reach a real socket and persist', async () => {
    const directEvent = event(bobSocket, 'message:new')
    const direct = await request('alice', '/api/messages', { receiverId: accounts.bob.id, content: 'REST direct' })
    assert.equal(direct.status, 200, JSON.stringify(direct.body))
    assert.equal((await directEvent).id, direct.body.message.id)
    assert.equal((await prisma.message.findUnique({ where: { id: direct.body.message.id } })).content, 'REST direct')

    const conversation = await prisma.conversation.create({ data: { type: 'direct', members: { create: [{ userId: accounts.alice.id }, { userId: accounts.bob.id }] } } })
    const url = `/api/conversations/${conversation.id}/messages`
    const convEvent = event(bobSocket, 'message:new')
    const result = await request('alice', url, { content: 'REST conversation' })
    assert.equal(result.status, 201, JSON.stringify(result.body))
    assert.equal((await convEvent).id, result.body.message.id)
    assert.equal((await prisma.message.findUnique({ where: { id: result.body.message.id } })).conversationId, conversation.id)
    const aliceSocket = io(`http://127.0.0.1:${socketPort}`, { transports: ['websocket'], auth: { token: accounts.alice.token }, reconnection: false })
    sockets.push(aliceSocket)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket authentication timeout')), 5000)
      aliceSocket.once('auth:ok', () => { clearTimeout(timer); resolve() })
      aliceSocket.once('connect_error', e => { clearTimeout(timer); reject(e) })
    })
    const socketEvent = event(bobSocket, 'message:new')
    const ack = await new Promise((resolve, reject) => aliceSocket.timeout(5000).emit('message:send', { conversationId: conversation.id, content: 'socket conversation' }, (error, response) => error ? reject(error) : resolve(response)))
    assert.equal(ack.ok, true, JSON.stringify(ack))
    const pushed = await socketEvent
    const socketRow = await prisma.message.findUnique({ where: { id: pushed.id } })
    assert.equal(socketRow.conversationId, conversation.id)
    assert.equal(socketRow.receiverId, result.body.message.receiverId)
    assert.equal(socketRow.senderId, result.body.message.senderId)
    assert.equal(pushed.content, 'socket conversation')
    assert.equal((await request('eve', url, { content: 'not a member' })).status, 403)
    assert.equal((await request(null, '/api/messages', { receiverId: accounts.bob.id, content: 'anonymous' })).status, 401)
  })

  await t.test('avatar policy is consistent across both profile routes and preserves legacy values', async () => {
    const put = async (path, method, body) => fetch(base + path, { method, headers: { cookie: `fc_session=${accounts.alice.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    for (const [path, method, field] of [['/api/me', 'PATCH', 'avatarUrl'], ['/api/users/me', 'PUT', 'photoUrl']]) {
      for (const bad of ['http://example.com/a', 'https://127.0.0.1/a', 'https://u:p@example.com/a', 'javascript:alert(1)']) {
        assert.equal((await put(path, method, { [field]: bad })).status, 400, `${path} ${bad}`)
      }
      assert.equal((await put(path, method, { [field]: 'https://example.com/photo.png' })).status, 200)
    }
    const legacy = 'http://old.example.com/avatar.png'
    await prisma.user.update({ where: { id: accounts.alice.id }, data: { avatarUrl: legacy } })
    await prisma.profile.update({ where: { userId: accounts.alice.id }, data: { photoUrl: legacy } })
    assert.equal((await put('/api/me', 'PATCH', { avatarUrl: legacy })).status, 200)
    assert.equal((await put('/api/users/me', 'PUT', { photoUrl: legacy })).status, 200)
    assert.equal((await put('/api/me', 'PATCH', { avatarUrl: '/api/files/not-owned' })).status, 403)
    assert.equal((await put('/api/users/me', 'PUT', { photoUrl: '/api/files/not-owned' })).status, 403)
  })

  await t.test('2FA enrollment, backup code, disable and authorization', async () => {
    for (const path of ['/api/2fa/setup', '/api/2fa/verify', '/api/2fa/disable']) assert.equal((await request(null, path, {})).status, 401)
    const setup = await request('alice', '/api/2fa/setup', {})
    assert.equal(setup.status, 200, JSON.stringify(setup.body))
    assert.match(setup.body.uri, /^otpauth:\/\//)
    assert.equal(setup.body.backupCodes, undefined)
    assert.notEqual((await request('alice', '/api/2fa/verify', { code: 'not-a-code' })).status, 200)
    const verified = await request('alice', '/api/2fa/verify', { code: code(setup.body.secret) })
    assert.equal(verified.status, 200, JSON.stringify(verified.body))
    assert.equal(verified.body.backupCodes.length, 10)
    const backup = verified.body.backupCodes[0]
    const stored = await prisma.user.findUnique({ where: { id: accounts.alice.id } })
    assert.equal(stored.twoFactorEnabled, true)
    assert.ok(!stored.twoFactorBackup.includes(backup))
    assert.notEqual((await request('alice', '/api/2fa/disable', { password: 'WrongPass!', code: backup })).status, 200)
    assert.notEqual((await request('alice', '/api/2fa/disable', { password: 'ValidPassw0rd!', code: 'invalid' })).status, 200)
    const disabled = await request('alice', '/api/2fa/disable', { password: 'ValidPassw0rd!', code: backup })
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body))
    assert.equal(disabled.body.enabled, false)
    const after = await prisma.user.findUnique({ where: { id: accounts.alice.id } })
    assert.equal(after.twoFactorEnabled, false)
    assert.equal(after.twoFactorBackup, null)
  })
  await t.test('login challenge is optional: no 2FA prompt for password-only accounts', async () => {
    // Password-only account: the challenge needs no second factor.
    const plain = await request(null, '/api/auth/login/challenge', { identifier: 'bob', password: 'ValidPassw0rd!' })
    assert.equal(plain.status, 200, JSON.stringify(plain.body))
    assert.equal(plain.body.requires2fa, false)
    assert.equal(plain.body.twoFactorEnabled, false)
    // A wrong password is rejected before any second factor is revealed.
    const bad = await request(null, '/api/auth/login/challenge', { identifier: 'bob', password: 'WrongPass!' })
    assert.equal(bad.status, 401)
    assert.equal(bad.body.error, 'Invalid email/username or password')
    assert.equal('requires2fa' in bad.body, false)
  })
  await t.test('cancelling 2FA setup is safe and does not restrict access', async () => {
    // Cancel is refused with no pending setup.
    const noSetup = await request('bob', '/api/2fa/cancel', {})
    assert.notEqual(noSetup.status, 200)

    // Start enrollment, then cancel the pending setup.
    const setup = await request('bob', '/api/2fa/setup', {})
    assert.equal(setup.status, 200, JSON.stringify(setup.body))
    const cancel = await request('bob', '/api/2fa/cancel', {})
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body))
    const row = await prisma.user.findUnique({ where: { id: accounts.bob.id } })
    assert.equal(row.twoFactorSecret, null)
    // A cancelled setup never enables the flag.
    assert.equal(row.twoFactorEnabled, false)
    // The account still signs in with the password alone.
    const plain = await request(null, '/api/auth/login/challenge', { identifier: 'bob', password: 'ValidPassw0rd!' })
    assert.equal(plain.status, 200, JSON.stringify(plain.body))
    assert.equal(plain.body.requires2fa, false)

    // Re-enroll and confirm for a real setup.
    const setup2 = await request('bob', '/api/2fa/setup', {})
    assert.equal(setup2.status, 200, JSON.stringify(setup2.body))
    const enable = await request('bob', '/api/2fa/verify', { code: code(setup2.body.secret) })
    assert.equal(enable.status, 200, JSON.stringify(enable.body))

    // Cancel is refused once 2FA is actually enabled.
    const enabledCancel = await request('bob', '/api/2fa/cancel', {})
    assert.notEqual(enabledCancel.status, 200)

    // Clean up so later subtests see bob without 2FA.
    const disable = await request('bob', '/api/2fa/disable', { password: 'ValidPassw0rd!', code: enable.body.backupCodes[0] })
    assert.equal(disable.status, 200, JSON.stringify(disable.body))
  })
  await t.test('registration creates a password-only account', async () => {
    const created = await request(null, '/api/auth/register', {
      name: 'Carol', username: 'carol2fa', email: 'carol2fa@example.invalid', password: 'ValidPassw0rd!',
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    assert.equal(created.body.user.twoFactorEnabled, false)
    const row = await prisma.user.findUnique({ where: { id: created.body.user.id } })
    assert.equal(row.twoFactorEnabled, false)
    assert.equal(row.twoFactorConfirmedSecret, null)
    assert.equal(row.twoFactorBackup, null)
  })
  await t.test('broadcast reports sent and denied members', async () => {
    const created = await request('alice', '/api/broadcasts', { action: 'create', name: 'test', memberIds: [accounts.bob.id, accounts.eve.id] })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const sent = await request('alice', '/api/broadcasts', { action: 'send', listId: created.body.list.id, content: 'broadcast' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    assert.equal(sent.body.ok, false)
    assert.deepEqual(sent.body.failures, [{ recipientId: accounts.eve.id, reason: 'not_permitted' }])
    assert.equal((await request('bob', '/api/broadcasts', { action: 'send', listId: created.body.list.id, content: 'intruder' })).status, 404)
    assert.deepEqual({ sent: sent.body.sent, denied: sent.body.denied, failed: sent.body.failed, total: sent.body.total, partial: sent.body.partial }, { sent: 1, denied: 1, failed: 0, total: 2, partial: true })
    assert.equal((await prisma.message.findMany({ where: { senderId: accounts.alice.id, content: 'broadcast' } })).length, 1)
    const empty = await prisma.broadcastList.create({ data: { ownerId: accounts.alice.id, name: 'empty legacy list' } })
    assert.equal((await request('alice', '/api/broadcasts', { action: 'send', listId: empty.id, content: 'empty' })).status, 400)
    const oversized = await prisma.broadcastList.create({ data: { ownerId: accounts.alice.id, name: 'oversized legacy list' } })
    for (let i = 0; i < 101; i++) await prisma.broadcastMember.create({ data: { broadcastListId: oversized.id, recipientId: accounts.bob.id } })
    assert.equal((await request('alice', '/api/broadcasts', { action: 'send', listId: oversized.id, content: 'oversized' })).status, 400)
    assert.equal((await prisma.message.findMany({ where: { senderId: accounts.alice.id, content: 'oversized' } })).length, 0)
  })
  await t.test('internal Jara callback rejects mismatched secret', async () => {
    for (const [provided, expected] of [['wrong-secret', 401], ['different-nextauth-secret-only-for-this-test', 401], [secret, 400]]) {
      const response = await fetch(`${base}/api/jara/respond`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': provided }, body: '{}' })
      assert.equal(response.status, expected)
    }
  })
  await t.test('scheduled sweep recovers stale claims and retries failed reminders', { timeout: 80000 }, async () => {
    const conversation = await prisma.conversation.create({ data: { type: 'direct', members: { create: [{ userId: accounts.alice.id }, { userId: accounts.bob.id }] } } })
    await prisma.block.create({ data: { fromId: accounts.bob.id, toId: accounts.alice.id } })
    const past = new Date(Date.now() - 120000)
    const stale = await prisma.message.create({ data: { senderId: accounts.alice.id, receiverId: accounts.limit.id, content: 'stale claim', status: 'DELIVERING', scheduledFor: past, updatedAt: past } })
    await prisma.message.update({ where: { id: stale.id }, data: { updatedAt: past } })
    // Make this unrelated pair permitted, so it is delivered after recovery.
    await prisma.friendship.create({ data: { requesterId: accounts.alice.id, receiverId: accounts.limit.id, status: 'ACCEPTED' } })
    const blocked = await prisma.message.create({ data: { senderId: accounts.alice.id, receiverId: accounts.bob.id, conversationId: conversation.id, content: 'blocked scheduled', status: 'SENT', scheduledFor: past } })
    const reminderMessage = await prisma.message.create({ data: { senderId: accounts.alice.id, receiverId: accounts.bob.id, content: 'remind me', status: 'SENT' } })
    const failedReminder = await prisma.messageReminder.create({ data: { messageId: reminderMessage.id, userId: accounts.bob.id, remindAt: past } })
    const goodReminder = await prisma.messageReminder.create({ data: { messageId: reminderMessage.id, userId: accounts.alice.id, remindAt: past } })
    const resumed = await prisma.messageReminder.create({ data: { messageId: reminderMessage.id, userId: accounts.limit.id, remindAt: past } })
    const resumedId = 'reminder-' + crypto.createHash('sha256').update(resumed.id).digest('hex')
    await prisma.notification.create({ data: { id: resumedId, userId: accounts.limit.id, type: 'reminder', title: 'Message reminder', body: 'remind me' } })
    const sqlite = new (require('better-sqlite3'))(dbFile)
    try {
      sqlite.exec(`CREATE TRIGGER test_fail_reminder BEFORE INSERT ON Notification WHEN NEW.userId = '${accounts.bob.id}' AND NEW.type = 'reminder' BEGIN SELECT RAISE(ABORT, 'injected reminder failure'); END`)
    const until = Date.now() + 40000
    let a, b
    do {
      await new Promise(r => setTimeout(r, 250))
      a = await prisma.message.findUnique({ where: { id: stale.id } })
      b = await prisma.message.findUnique({ where: { id: blocked.id } })
    } while (Date.now() < until && (a.scheduledFor || b.status !== 'CANCELLED'))
    assert.equal(a.status, 'SENT', logs)
    assert.equal(a.scheduledFor, null, logs)
    assert.equal(b.status, 'CANCELLED', logs)
    assert.equal(b.scheduledFor, null)
    const summaryDeadline = Date.now() + 2000
    while (!logs.includes('\"component\":\"socket-jobs\"') && Date.now() < summaryDeadline) await new Promise(r => setTimeout(r, 20))
    assert.match(logs, /\"component\":\"socket-jobs\".*\"scheduled\":\"ok\"/)
    assert.equal((await prisma.messageReminder.findUnique({ where: { id: failedReminder.id } })).notified, false)
    assert.equal((await prisma.messageReminder.findUnique({ where: { id: goodReminder.id } })).notified, true)
    assert.equal((await prisma.messageReminder.findUnique({ where: { id: resumed.id } })).notified, true)
    assert.equal((await prisma.notification.findMany({ where: { userId: accounts.limit.id, type: 'reminder' } })).length, 1)
    assert.match(logs, /injected reminder failure/)
    sqlite.exec('DROP TRIGGER test_fail_reminder')
    const retryDeadline = Date.now() + 40000
    let retried
    do {
      await new Promise(r => setTimeout(r, 250))
      retried = await prisma.messageReminder.findUnique({ where: { id: failedReminder.id } })
    } while (!retried.notified && Date.now() < retryDeadline)
    assert.equal(retried.notified, true, logs)
    assert.equal((await prisma.notification.findMany({ where: { userId: accounts.bob.id, type: 'reminder' } })).length, 1)
    assert.equal((await prisma.notification.findMany({ where: { userId: accounts.alice.id, type: 'reminder' } })).length, 1)
    } finally { sqlite.close() }
  })
  await t.test('2FA verification rate limiting', async () => {
    assert.equal((await request('limit', '/api/2fa/setup', {})).status, 200)
    for (let i = 0; i < 10; i++) assert.equal((await request('limit', '/api/2fa/verify', { code: 'invalid' })).status, 400)
    assert.equal((await request('limit', '/api/2fa/verify', { code: 'invalid' })).status, 429)
  })
})
