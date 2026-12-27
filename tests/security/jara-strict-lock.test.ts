import test from 'node:test'
import assert from 'node:assert/strict'
import { withDistributedLock } from '../../src/lib/cache'

test('Jara publisher lock fails closed without Redis and never runs token mint callback', async () => {
  const old = process.env.REDIS_URL
  delete process.env.REDIS_URL
  let minted = false
  try {
    await assert.rejects(
      withDistributedLock('fc:jara-publish:test', 15, async () => { minted = true }, { requireRedis: true }),
      /Distributed Redis lock required/,
    )
    assert.equal(minted, false)
  } finally {
    if (old === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = old
  }
})

test('Jara publisher lock cannot downgrade to local cache when configured Redis is unreachable', async () => {
  const old = process.env.REDIS_URL
  process.env.REDIS_URL = 'redis://127.0.0.1:6399'
  let minted = false
  try {
    await assert.rejects(withDistributedLock('fc:jara-publish:outage', 2, async () => {
      minted = true
    }, { requireRedis: true, waitMs: 0 }))
    assert.equal(minted, false)
  } finally {
    if (old === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = old
  }
})
