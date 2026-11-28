'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const repo = resolve(__dirname, '../..')

async function openTempRuntime(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const prevUrl = process.env.DATABASE_URL
  const prevEngine = process.env.DB_ENGINE
  process.env.DATABASE_URL = `file:${join(dir, 'test.sqlite')}`
  delete process.env.DB_ENGINE
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${repo}/src/lib/db-runtime.js`) || key.includes(`${repo}/src/lib/db-migrations.cjs`)) {
      delete require.cache[key]
    }
  }
  const runtime = require(join(repo, 'src/lib/db-runtime.js'))
  t.after(async () => {
    try {
      await runtime.prisma.$disconnect?.()
    } catch {}
    if (prevUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevUrl
    if (prevEngine === undefined) delete process.env.DB_ENGINE
    else process.env.DB_ENGINE = prevEngine
    await rm(dir, { recursive: true, force: true })
  })
  return runtime
}

test('Phase 5: loadIncludes honors nested orderBy, take, and skip (conversation lastMessage)', async (t) => {
  const { prisma } = await openTempRuntime(t, 'fc-p5-inc-')
  const u = await prisma.user.create({
    data: { email: 'inc@t.i', username: 'inc_u', name: 'Inc', passwordHash: 'h' },
  })
  const conv = await prisma.conversation.create({
    data: { type: 'self', members: { create: [{ userId: u.id }] } },
  })
  const base = Date.now() - 10_000
  await prisma.message.create({ data: { conversationId: conv.id, senderId: u.id, content: 'oldest', createdAt: new Date(base) } })
  await prisma.message.create({ data: { conversationId: conv.id, senderId: u.id, content: 'middle', createdAt: new Date(base + 1000) } })
  await prisma.message.create({ data: { conversationId: conv.id, senderId: u.id, content: 'newest', createdAt: new Date(base + 2000) } })

  const [withLatest] = await prisma.conversation.findMany({
    where: { id: conv.id },
    include: { messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
  })
  assert.equal(withLatest.messages.length, 1, 'nested take: 1 must return only 1 message')
  assert.equal(withLatest.messages[0].content, 'newest', 'nested orderBy desc must return newest message')

  const [withSkip] = await prisma.conversation.findMany({
    where: { id: conv.id },
    include: { messages: { orderBy: { createdAt: 'desc' }, skip: 1, take: 1 } },
  })
  assert.equal(withSkip.messages.length, 1)
  assert.equal(withSkip.messages[0].content, 'middle', 'nested skip: 1 must return middle message')
})

test('Phase 5: pushFilter supports startsWith, endsWith, nested not:{in}, and take:0 / skip-only', async (t) => {
  const { prisma } = await openTempRuntime(t, 'fc-p5-flt-')
  const u = await prisma.user.create({ data: { email: 'flt@t.i', username: 'flt_u', name: 'F', passwordHash: 'h' } })
  await prisma.jaraMemory.create({ data: { userId: u.id, key: 'tool:alpha_note', value: 'v1' } })
  await prisma.jaraMemory.create({ data: { userId: u.id, key: 'tool:beta_note', value: 'v2' } })
  await prisma.jaraMemory.create({ data: { userId: u.id, key: 'other:gamma', value: 'v3' } })

  const starts = await prisma.jaraMemory.findMany({ where: { userId: u.id, key: { startsWith: 'tool:' } } })
  assert.equal(starts.length, 2, 'startsWith must match only tool:* rows')

  const ends = await prisma.jaraMemory.findMany({ where: { userId: u.id, key: { endsWith: '_note' } } })
  assert.equal(ends.length, 2, 'endsWith must match only *_note rows')

  const notIn = await prisma.jaraMemory.findMany({
    where: { userId: u.id, key: { not: { in: ['tool:alpha_note', 'other:gamma'] } } },
  })
  assert.equal(notIn.length, 1)
  assert.equal(notIn[0].key, 'tool:beta_note')

  const zero = await prisma.jaraMemory.findMany({ where: { userId: u.id }, take: 0 })
  assert.equal(zero.length, 0, 'take: 0 must return 0 rows, not unlimited')

  const skipped = await prisma.jaraMemory.findMany({ where: { userId: u.id }, orderBy: { key: 'asc' }, skip: 1 })
  assert.equal(skipped.length, 2, 'skip without take must skip first row in SQLite')
})

test('Phase 5: staging $transaction sees staged creates, returns accurate updateMany/deleteMany counts, and rolls back on throw', async (t) => {
  const { prisma } = await openTempRuntime(t, 'fc-p5-tx-')
  const u = await prisma.user.create({ data: { email: 'tx@t.i', username: 'tx_u', name: 'TX', passwordHash: 'h' } })
  await prisma.jaraMemory.create({ data: { userId: u.id, key: 'k1', value: 'old' } })
  await prisma.jaraMemory.create({ data: { userId: u.id, key: 'k2', value: 'old' } })

  const txOut = await prisma.$transaction(async (tx) => {
    const created = await tx.jaraMemory.create({ data: { userId: u.id, key: 'k3', value: 'new' } })
    const readStaged = await tx.jaraMemory.findUnique({ where: { id: created.id } })
    assert.ok(readStaged, 'findUnique inside $transaction must see newly staged row')
    const upd = await tx.jaraMemory.updateMany({ where: { userId: u.id, value: 'old' }, data: { value: 'updated' } })
    assert.equal(upd.count, 2, 'updateMany inside $transaction must return accurate count, not 0')
    return { created }
  })
  assert.equal(txOut.created.key, 'k3')

  // Rollback on throw
  await assert.rejects(
    () =>
      prisma.$transaction(async (tx) => {
        await tx.jaraMemory.create({ data: { userId: u.id, key: 'k_abort', value: 'nope' } })
        await tx.jaraMemory.deleteMany({ where: { userId: u.id } })
        throw new Error('intentional rollback')
      }),
    /intentional rollback/,
  )
  const remaining = await prisma.jaraMemory.findMany({ where: { userId: u.id } })
  assert.equal(remaining.length, 3, 'failed $transaction must roll back all staged writes')
})
