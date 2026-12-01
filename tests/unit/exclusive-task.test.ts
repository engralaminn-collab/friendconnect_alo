import test from 'node:test'
import assert from 'node:assert/strict'
import { runExclusive } from '../../src/lib/exclusive-task'

test('runExclusive: runs the work and returns its value', async () => {
  const result = await runExclusive('fc:test:exclusive:basic', 5, async () => 42)
  assert.deepEqual(result, { ok: true, value: 42 })
})

test('runExclusive: concurrent caller folds to in_progress without running work twice', async () => {
  let workRuns = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const key = 'fc:test:exclusive:concurrent'

  const first = runExclusive(key, 10, async () => {
    workRuns += 1
    await gate
    return 'first'
  })

  // Give the first caller a tick to acquire the lock, then start the second.
  await new Promise((resolve) => setImmediate(resolve))
  const second = await runExclusive(key, 10, async () => {
    workRuns += 1
    return 'second'
  })
  assert.deepEqual(second, { ok: false, reason: 'in_progress' })

  release()
  const firstResult = await first
  assert.deepEqual(firstResult, { ok: true, value: 'first' })
  assert.equal(workRuns, 1, 'work must run exactly once')
})

test('runExclusive: lock is released after settlement, so the next call can run', async () => {
  const key = 'fc:test:exclusive:reuse'
  const first = await runExclusive(key, 10, async () => 'first')
  const second = await runExclusive(key, 10, async () => 'second')
  assert.deepEqual(first, { ok: true, value: 'first' })
  assert.deepEqual(second, { ok: true, value: 'second' })
})

test('runExclusive: lock is released when work throws', async () => {
  const key = 'fc:test:exclusive:throw'
  await assert.rejects(() =>
    runExclusive(key, 10, async () => {
      throw new Error('boom')
    }),
  )
  const after = await runExclusive(key, 10, async () => 'after')
  assert.deepEqual(after, { ok: true, value: 'after' })
})
