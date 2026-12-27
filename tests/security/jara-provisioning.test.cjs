'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { ensureJaraUser } = require('../../scripts/ensure-jara-user.cjs')
const { spawnSync } = require('node:child_process')
const { join } = require('node:path')

function fakeDb(existing = {}) {
  const users = new Map((existing.users || []).map((u) => [u.id, u]))
  const profiles = new Map((existing.profiles || []).map((p) => [p.userId, p]))
  return {
    users, profiles,
    user: {
      findUnique: async ({ where }) => [...users.values()].find((u) => Object.entries(where).every(([k,v]) => u[k] === v)) || null,
      create: async ({ data }) => { users.set(data.id, data); return data },
    },
    profile: {
      findUnique: async ({ where }) => profiles.get(where.userId) || null,
      create: async ({ data }) => { profiles.set(data.userId, data); return data },
    },
  }
}

test('JARA provisioning is explicit, idempotent, and never creates a second identity', async () => {
  const db = fakeDb()
  assert.deepEqual(await ensureJaraUser(db), { state: 'missing', changed: false })
  assert.equal(db.users.size, 0)
  assert.deepEqual(await ensureJaraUser(db, true), { state: 'ready', changed: true })
  assert.deepEqual(await ensureJaraUser(db, true), { state: 'ready', changed: false })
  assert.equal(db.users.size, 1)
  assert.equal(db.profiles.size, 1)
  assert.equal(db.users.get('jara-ai-system-001').passwordHash, '__JARA_SYSTEM__')
})

test('identity collision or mismatched canonical role fails closed without overwriting user data', async () => {
  const collision = fakeDb({ users: [{ id: 'ordinary-user', email: 'jara@friendconnect.local', username: 'someone', role: 'user' }] })
  await assert.rejects(ensureJaraUser(collision, true), /collision/)
  assert.equal(collision.users.size, 1)
  const spoof = fakeDb({ users: [{ id: 'jara-ai-system-001', email: 'jara@friendconnect.local', username: 'jara', role: 'admin' }] })
  await assert.rejects(ensureJaraUser(spoof, true), /unexpected identity/)
  assert.equal(spoof.users.get('jara-ai-system-001').role, 'admin')
  const loginEnabled = fakeDb({ users: [{ id: 'jara-ai-system-001', email: 'jara@friendconnect.local', username: 'jara', role: 'jara', passwordHash: '$2b$10$valid-looking-hash' }] })
  await assert.rejects(ensureJaraUser(loginEnabled, true), /unexpected identity/)
})

test('read-only check refuses SQLite auto-init rather than creating a database', () => {
  const file = join(require('node:os').tmpdir(), `fc-jara-check-${process.pid}-${Date.now()}.db`)
  const run = spawnSync(process.execPath, [join(__dirname, '../../scripts/ensure-jara-user.cjs'), '--check'], {
    env: { ...process.env, DATABASE_URL: `file:${file}` }, encoding: 'utf8',
  })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /SQLite auto-initializes/)
  assert.equal(require('node:fs').existsSync(file), false)
})
