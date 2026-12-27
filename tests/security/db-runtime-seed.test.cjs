'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

test('SQLite bootstrap supports health reads and completes Jara seed without ReferenceError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-seed-'))
  const previousUrl = process.env.DATABASE_URL
  const runtimePath = require.resolve('../../src/lib/db-runtime.js')
  try {
    process.env.DATABASE_URL = `file:${join(dir, 'isolated.db')}`
    delete require.cache[runtimePath]
    const { db, waitForJaraSeed, getSqlite } = require(runtimePath)
    assert.equal(await db.user.count(), 0, 'database read used by /api/health must work')
    await waitForJaraSeed()
    assert.equal(await db.user.count({ where: { id: 'jara-ai-system-001' } }), 1)
    getSqlite().close()
  } finally {
    delete require.cache[runtimePath]
    if (previousUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousUrl
    rmSync(dir, { recursive: true, force: true })
  }
})
