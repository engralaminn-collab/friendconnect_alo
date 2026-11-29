import test from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { openTempDatabase } from '../support/temp-db'

const temp = openTempDatabase('jara-gov')

let routeRequest: typeof import('../../src/lib/ai-gateway').routeRequest
let isProviderLocal: typeof import('../../src/lib/ai-gateway').isProviderLocal
let PROVIDERS: typeof import('../../src/lib/ai-gateway').PROVIDERS
let canPerformOwnerOnlyOperation: typeof import('../../src/lib/jara-admin').canPerformOwnerOnlyOperation
let isOwner: typeof import('../../src/lib/jara-admin').isOwner
let applyJaraConfigPatch: typeof import('../../src/lib/jara-admin').applyJaraConfigPatch
let audienceFor: typeof import('../../src/lib/jara-responder').audienceFor
let donorPOST: typeof import('../../src/app/api/jara/donors/route').POST
let runTool: typeof import('../../src/lib/jara-tools').runTool
let db: any

test.before(async () => {
  ;({ routeRequest, isProviderLocal, PROVIDERS } = await import('../../src/lib/ai-gateway'))
  ;({ canPerformOwnerOnlyOperation, isOwner, applyJaraConfigPatch } = await import('../../src/lib/jara-admin'))
  ;({ audienceFor } = await import('../../src/lib/jara-responder'))
  ;({ POST: donorPOST } = await import('../../src/app/api/jara/donors/route'))
  ;({ runTool } = await import('../../src/lib/jara-tools'))
  db = (await import('../../src/lib/db')).db
})

test.after(() => temp.cleanup())

test('Phase 4 AI gateway: cloud OPENAI_BASE_URL is blocked for private dataClass despite local-capable adapter kind', () => {
  const prevBase = process.env.OPENAI_BASE_URL
  const prevAllow = process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT
  try {
    process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1'
    delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT

    const provider = PROVIDERS.find((p) => p.id === 'openai-compatible')!
    assert.equal(isProviderLocal(provider), false, 'api.openai.com must NOT be treated as local')

    const denied = routeRequest({
      capability: 'text',
      allowedProviderIds: ['openai-compatible'],
      dataClass: 'private',
    })
    assert.equal(denied, null, 'private content must not route to cloud OPENAI_BASE_URL without opt-in')

    // With explicit opt-in, routing succeeds with localFirst=false
    process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT = 'true'
    const allowed = routeRequest({
      capability: 'text',
      allowedProviderIds: ['openai-compatible'],
      dataClass: 'private',
    })
    assert.ok(allowed)
    assert.equal(allowed.provider.id, 'openai-compatible')
    assert.equal(allowed.localFirst, false, 'cloud OPENAI_BASE_URL must never claim localFirst=true')

    // Local endpoint is allowed for private data without opt-in and IS localFirst
    delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:8080/v1'
    const localDecision = routeRequest({
      capability: 'text',
      allowedProviderIds: ['openai-compatible'],
      dataClass: 'private',
    })
    assert.ok(localDecision)
    assert.equal(localDecision.localFirst, true)
  } finally {
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = prevBase
    if (prevAllow === undefined) delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT
    else process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT = prevAllow
  }
})

test('Phase 4 donors: POST /api/jara/donors enforces 429 rate limit after 5 submissions', async () => {
  const ip = `203.0.113.199`
  const payload = {
    fullName: 'Test Donor',
    email: 'donor@example.com',
    contributionType: 'support',
    privacyAccepted: true,
  }
  for (let i = 0; i < 5; i++) {
    const r = await donorPOST(
      new NextRequest('http://localhost/api/jara/donors', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify(payload),
      }),
    )
    assert.equal(r.status, 201, `submission ${i + 1} should succeed`)
  }
  const sixth = await donorPOST(
    new NextRequest('http://localhost/api/jara/donors', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(payload),
    }),
  )
  assert.equal(sixth.status, 429, '6th donor submission must be rate limited with 429')
})

test('Phase 4 jara-admin: Jara system actor cannot perform Owner-only operations and config patches stay single-live', async () => {
  assert.equal(canPerformOwnerOnlyOperation({ id: 'jara-ai-system-001', role: 'jara' }), false)
  assert.equal(canPerformOwnerOnlyOperation({ id: 'random-user', role: 'jara' }), false)
  assert.equal(canPerformOwnerOnlyOperation({ id: 'regular-user', role: 'user' }), false)
  assert.equal(isOwner({ id: 'jara-ai-system-001', role: 'admin' }), false, 'Jara actor ID never qualifies as Owner')
  assert.equal(canPerformOwnerOnlyOperation({ id: 'real-admin-1', role: 'admin' }), true)

  await assert.rejects(
    () => applyJaraConfigPatch({ actor: { id: 'jara-ai-system-001', role: 'jara' }, patch: { theme: 'dark' } }),
    /FORBIDDEN/,
  )

  const v1 = await applyJaraConfigPatch({ actor: { id: 'real-admin-1', role: 'admin' }, patch: { theme: 'dark' } })
  const v2 = await applyJaraConfigPatch({ actor: { id: 'real-admin-1', role: 'admin' }, patch: { theme: 'light' } })
  assert.ok(v2.version > v1.version)
  const liveRows = await db.jaraConfig.findMany({ where: { isLive: true } })
  assert.equal(liveRows.length, 1, 'exactly one JaraConfig row must remain live after updates')
  assert.equal(liveRows[0].version, v2.version)
})

test('Phase 4 jara-responder: group audienceFor returns all human group members', async () => {
  const alice = await db.user.create({ data: { email: 'ga@t.i', username: 'ga_p4', name: 'Alice', passwordHash: 'h' } })
  const bob = await db.user.create({ data: { email: 'gb@t.i', username: 'gb_p4', name: 'Bob', passwordHash: 'h' } })
  const grp = await db.group.create({ data: { name: 'Study Group', createdBy: alice.id, ownerId: alice.id } })
  await db.groupMember.create({ data: { groupId: grp.id, userId: alice.id, role: 'OWNER' } })
  await db.groupMember.create({ data: { groupId: grp.id, userId: bob.id, role: 'MEMBER' } })

  const recipients = await audienceFor({
    id: 'msg-1',
    senderId: alice.id,
    receiverId: null,
    groupId: grp.id,
    conversationId: null,
    content: '@jara hello',
    deletedFor: null,
    metadata: null,
  })
  assert.deepEqual(new Set(recipients), new Set([alice.id, bob.id]))
})

test('Phase 4 jara-tools: external tool failures do not leak internal endpoint URLs/exceptions', async () => {
  const prevSearch = process.env.JARA_SEARCH_URL
  const origFetch = globalThis.fetch
  try {
    process.env.JARA_SEARCH_URL = 'http://internal-secret-searxng.corp:8888'
    globalThis.fetch = (async () => {
      throw new Error('connect ECONNREFUSED 10.99.88.77:8888 internal-secret-searxng.corp')
    }) as typeof fetch

    const res = await runTool('web_search', { query: 'test' }, { userId: 'u1', actorRole: 'user' })
    assert.equal(res.ok, false)
    assert.equal(res.httpStatus, 502)
    assert.ok(!String(res.error).includes('10.99.88.77'), 'internal IP must not leak')
    assert.ok(!String(res.error).includes('internal-secret-searxng'), 'internal hostname must not leak')
  } finally {
    globalThis.fetch = origFetch
    if (prevSearch === undefined) delete process.env.JARA_SEARCH_URL
    else process.env.JARA_SEARCH_URL = prevSearch
  }
})
