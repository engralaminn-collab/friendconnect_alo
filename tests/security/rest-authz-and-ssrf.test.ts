import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import {
  canReadGroup,
  canManageGroup,
  canReadStory,
  canReactToStory,
  canReadPost,
  canCommentOnPost,
  canReactToPost,
  canReadConversation,
  canSendMessage,
} from '../../src/lib/authz'
import {
  isPrivateOrReservedIp,
  validateExternalUrl,
  safeOutboundFetch,
} from '../../src/lib/url-safety'

const req = createRequire(import.meta.url)
const repo = resolve(process.cwd())

async function openTempDb(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  process.env.DATABASE_URL = `file:${join(dir, 'test.sqlite')}`
  for (const key of Object.keys(req.cache)) {
    if (key.includes(`${repo}/src/lib/db-runtime.js`) || key.includes(`${repo}/src/lib/db-migrations.cjs`)) {
      delete req.cache[key]
    }
  }
  const { prisma } = req(join(repo, 'src/lib/db-runtime.js'))
  t.after(async () => {
    try {
      await prisma.$disconnect?.()
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true })
  })
  return prisma
}

test('P0.3: shared authz enforces group membership, story visibility/expiry/blocks, post visibility, and conversation blocks', async (t) => {
  const prisma = await openTempDb(t, 'fc-p03-authz-')
  const alice = await prisma.user.create({ data: { email: 'a3@t.i', username: 'alice_p3', name: 'Alice', passwordHash: 'h' } })
  const bob = await prisma.user.create({ data: { email: 'b3@t.i', username: 'bob_p3', name: 'Bob', passwordHash: 'h' } })
  const carol = await prisma.user.create({ data: { email: 'c3@t.i', username: 'carol_p3', name: 'Carol', passwordHash: 'h' } })

  await prisma.friendship.create({ data: { requesterId: alice.id, receiverId: bob.id, status: 'ACCEPTED' } })

  // Groups
  const group = await prisma.group.create({ data: { name: 'Secret Group', createdBy: alice.id, ownerId: alice.id } })
  await prisma.groupMember.create({ data: { groupId: group.id, userId: alice.id, role: 'OWNER' } })
  await prisma.groupMember.create({ data: { groupId: group.id, userId: bob.id, role: 'MEMBER' } })

  assert.equal((await canReadGroup(alice.id, group.id, prisma)).allowed, true)
  assert.equal((await canReadGroup(bob.id, group.id, prisma)).allowed, true)
  assert.equal((await canReadGroup(carol.id, group.id, prisma)).allowed, false, 'non-member cannot read private group')
  assert.equal(await canManageGroup(alice.id, group.id, prisma), true)
  assert.equal(await canManageGroup(bob.id, group.id, prisma), false)

  // Stories
  const liveStory = await prisma.story.create({
    data: { userId: alice.id, type: 'text', content: 'hi', expiresAt: new Date(Date.now() + 3600_000) },
  })
  const expiredStory = await prisma.story.create({
    data: { userId: alice.id, type: 'text', content: 'old', expiresAt: new Date(Date.now() - 1000) },
  })
  const highlightStory = await prisma.story.create({
    data: { userId: alice.id, type: 'text', content: 'pinned', expiresAt: new Date(Date.now() - 1000), isHighlight: true },
  })

  assert.equal(await canReadStory(bob.id, liveStory, prisma), true)
  assert.equal(await canReactToStory(bob.id, liveStory, prisma), true)
  assert.equal(await canReadStory(carol.id, liveStory, prisma), false, 'stranger cannot read story or reactions')
  assert.equal(await canReactToStory(carol.id, liveStory, prisma), false)
  assert.equal(await canReadStory(bob.id, expiredStory, prisma), false, 'expired story cannot be read')
  assert.equal(await canReadStory(bob.id, highlightStory, prisma), true, 'highlight remains viewable')

  // Posts
  const friendsPost = await prisma.post.create({ data: { authorId: alice.id, content: 'Friends only', visibility: 'friends' } })
  const privatePost = await prisma.post.create({ data: { authorId: alice.id, content: 'Private note', visibility: 'private' } })
  const publicPost = await prisma.post.create({ data: { authorId: alice.id, content: 'Public hello', visibility: 'public' } })

  assert.equal(await canReadPost(bob.id, friendsPost, prisma), true)
  assert.equal(await canCommentOnPost(bob.id, friendsPost, prisma), true)
  assert.equal(await canReadPost(carol.id, friendsPost, prisma), false, 'stranger cannot read friends-only post')
  assert.equal(await canReactToPost(carol.id, friendsPost, prisma), false)
  assert.equal(await canReadPost(bob.id, privatePost, prisma), false, 'friend cannot read private post')
  assert.equal(await canReadPost(alice.id, privatePost, prisma), true)
  assert.equal(await canReadPost(carol.id, publicPost, prisma), true)

  // Conversation block
  const conv = await prisma.conversation.create({
    data: { type: 'direct', members: { create: [{ userId: alice.id }, { userId: bob.id }] } },
  })
  assert.equal((await canReadConversation(bob.id, conv.id, prisma)).allowed, true)
  assert.equal((await canSendMessage(bob.id, { conversationId: conv.id }, prisma)).allowed, true)

  // Block Bob -> denies story, posts (even public!), and conversation read/send
  await prisma.block.create({ data: { fromId: alice.id, toId: bob.id } })
  assert.equal(await canReadStory(bob.id, liveStory, prisma), false, 'blocked user cannot access story')
  assert.equal(await canReadPost(bob.id, friendsPost, prisma), false, 'blocked user cannot access friends post')
  assert.equal(await canReadPost(bob.id, publicPost, prisma), false, 'blocked user cannot access public post')
  assert.equal((await canReadConversation(bob.id, conv.id, prisma)).allowed, false, 'blocked user cannot read conversation')
  assert.equal((await canSendMessage(bob.id, { conversationId: conv.id }, prisma)).allowed, false, 'blocked user cannot send/poll/call')

  // Schema column checks fixed in P0.3: BroadcastMember.broadcastListId and Call.receiverId
  const list = await prisma.broadcastList.create({ data: { ownerId: alice.id, name: 'News' } })
  const bm = await prisma.broadcastMember.create({ data: { broadcastListId: list.id, recipientId: carol.id } })
  assert.equal(bm.broadcastListId, list.id)
  const call = await prisma.call.create({ data: { callerId: alice.id, receiverId: alice.id, type: 'video', status: 'started' } })
  assert.equal(call.receiverId, alice.id)
})

test('P0.3 SSRF: rejects private IPv4/IPv6, cloud metadata, internal hostnames, non-HTTPS, DNS rebinding, and unsafe redirects', async () => {
  // Private/reserved IP matrix
  const badIps = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '64:ff9b::10.0.0.1',
  ]
  for (const ip of badIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} to be rejected as private/reserved`)
  }
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false)
  assert.equal(isPrivateOrReservedIp('142.250.190.10'), false)
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false)

  const fakePublicDns = async () => [{ address: '142.250.190.10', family: 4 }]
  const fakeRebindDns = async () => [
    { address: '142.250.190.10', family: 4 },
    { address: '169.254.169.254', family: 4 },
  ]
  const fakeIpv6LocalDns = async () => [{ address: '::ffff:127.0.0.1', family: 6 }]

  // Rejects non-HTTPS, credentials, localhost, internal single-label hosts, decimal IPs
  for (const badUrl of [
    'http://fcm.googleapis.com/fcm/send/1',
    'file:///etc/passwd',
    'https://user:pass@fcm.googleapis.com/fcm/send/1',
    'https://localhost/push',
    'https://sub.localhost/push',
    'https://127.0.0.1/push',
    'https://[::1]/push',
    'https://[::ffff:127.0.0.1]/push',
    'https://169.254.169.254/latest/meta-data/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://redis:6379/',
    'https://app.internal/admin',
    'https://2130706433/',
  ]) {
    const res = await validateExternalUrl(badUrl, { requireHttps: true, resolveDns: true, lookup: fakePublicDns })
    assert.equal(res.ok, false, `expected ${badUrl} to be rejected`)
  }

  // Rejects DNS rebinding / mixed private record
  const rebind = await validateExternalUrl('https://evil.example.com/push', {
    requireHttps: true,
    resolveDns: true,
    lookup: fakeRebindDns,
  })
  assert.equal(rebind.ok, false, 'mixed DNS response containing metadata IP must be rejected')

  // Rejects IPv6-mapped loopback returned by DNS
  const v6Rebind = await validateExternalUrl('https://evil6.example.com/push', {
    requireHttps: true,
    resolveDns: true,
    lookup: fakeIpv6LocalDns,
  })
  assert.equal(v6Rebind.ok, false)

  // Accepts valid public HTTPS push endpoint
  const good = await validateExternalUrl('https://fcm.googleapis.com/fcm/send/abc123', {
    requireHttps: true,
    resolveDns: true,
    lookup: fakePublicDns,
  })
  assert.equal(good.ok, true)

  // safeOutboundFetch rejects redirects by default AND rejects redirect to private IP even when maxRedirects > 0
  const redirectFetch: typeof fetch = async () =>
    new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } })
  await assert.rejects(
    () =>
      safeOutboundFetch('https://fcm.googleapis.com/push', {}, {
        requireHttps: true,
        resolveDns: true,
        lookup: fakePublicDns,
        maxRedirects: 2,
        fetchImpl: redirectFetch,
      }),
    /Blocked outbound URL/,
  )
})

test('new avatar URLs reject unsafe schemes, credentials and literal internal hosts', async () => {
  const { isAllowedNewAvatarUrl } = await import('../../src/lib/url-safety')
  for (const url of ['/api/files/avatar-1', 'https://example.com/photo.jpg', '', null]) {
    assert.equal(await isAllowedNewAvatarUrl(url), true, String(url))
  }
  for (const url of ['http://example.com/a.jpg', 'javascript:alert(1)', '//example.com/a',
    'https://user:pass@example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a',
    'https://metadata.google.internal/a', '/api/files/id?x=1', '/api/files/../secret']) {
    assert.equal(await isAllowedNewAvatarUrl(url), false, url)
  }
})
