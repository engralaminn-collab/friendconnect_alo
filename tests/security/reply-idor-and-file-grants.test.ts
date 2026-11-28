import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const req = createRequire(import.meta.url)
const repo = resolve(process.cwd())

async function openTempDb(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const dbPath = join(dir, 'test.sqlite')
  process.env.DATABASE_URL = `file:${dbPath}`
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

test('P0.1: validateReplyTarget blocks cross-conversation, cross-group, cross-DM, deleted, and blocked reply IDOR', async (t) => {
  const prisma = await openTempDb(t, 'fc-p01-reply-')
  const { validateReplyTarget } = req(join(repo, 'src/lib/socket-security.cjs'))

  const alice = await prisma.user.create({ data: { email: 'a@t.i', username: 'alice_r', name: 'Alice', passwordHash: 'h' } })
  const bob = await prisma.user.create({ data: { email: 'b@t.i', username: 'bob_r', name: 'Bob', passwordHash: 'h' } })
  const eve = await prisma.user.create({ data: { email: 'e@t.i', username: 'eve_r', name: 'Eve', passwordHash: 'h' } })

  // Conversation 1: Alice + Bob (private)
  const convAB = await prisma.conversation.create({
    data: {
      type: 'direct',
      members: { create: [{ userId: alice.id }, { userId: bob.id }] },
    },
  })
  // Conversation 2: Eve's own self-chat
  const convEve = await prisma.conversation.create({
    data: {
      type: 'self',
      members: { create: [{ userId: eve.id }] },
    },
  })

  const secretMsg = await prisma.message.create({
    data: { conversationId: convAB.id, senderId: alice.id, receiverId: bob.id, content: 'TOP SECRET PIN 9999' },
  })
  const eveOwnMsg = await prisma.message.create({
    data: { conversationId: convEve.id, senderId: eve.id, content: 'Eve note' },
  })

  // Cross-conversation IDOR attempt: Eve tries to reference Alice/Bob's private message from her conversation
  const crossConv = await validateReplyTarget(prisma, {
    replyToId: secretMsg.id,
    userId: eve.id,
    conversationId: convEve.id,
  })
  assert.equal(crossConv.ok, false)
  assert.equal(crossConv.status, 403)

  // Same-conversation valid reply succeeds
  const validSameConv = await validateReplyTarget(prisma, {
    replyToId: secretMsg.id,
    userId: bob.id,
    conversationId: convAB.id,
  })
  assert.equal(validSameConv.ok, true)
  assert.equal(validSameConv.replyToId, secretMsg.id)

  // Non-member cannot reply inside convAB
  const nonMember = await validateReplyTarget(prisma, {
    replyToId: secretMsg.id,
    userId: eve.id,
    conversationId: convAB.id,
  })
  assert.equal(nonMember.ok, false)
  assert.equal(nonMember.status, 403)

  // Cross-group attempt
  const g1 = await prisma.group.create({ data: { name: 'Private G1', createdBy: alice.id, ownerId: alice.id } })
  const g2 = await prisma.group.create({ data: { name: 'Private G2', createdBy: eve.id, ownerId: eve.id } })
  await prisma.groupMember.create({ data: { groupId: g1.id, userId: alice.id, role: 'OWNER' } })
  await prisma.groupMember.create({ data: { groupId: g2.id, userId: eve.id, role: 'OWNER' } })
  const g1Msg = await prisma.message.create({ data: { groupId: g1.id, senderId: alice.id, content: 'G1 confidential' } })

  const crossGroup = await validateReplyTarget(prisma, {
    replyToId: g1Msg.id,
    userId: eve.id,
    groupId: g2.id,
  })
  assert.equal(crossGroup.ok, false)
  assert.equal(crossGroup.status, 403)

  // Cross-DM attempt
  const crossDm = await validateReplyTarget(prisma, {
    replyToId: secretMsg.id,
    userId: eve.id,
    receiverId: alice.id,
  })
  assert.equal(crossDm.ok, false)
  assert.equal(crossDm.status, 403)

  // Blocked DM attempt
  await prisma.block.create({ data: { fromId: alice.id, toId: bob.id } })
  const blockedDm = await validateReplyTarget(prisma, {
    replyToId: secretMsg.id,
    userId: bob.id,
    receiverId: alice.id,
  })
  assert.equal(blockedDm.ok, false)
  assert.equal(blockedDm.status, 403)

  // Deleted-for-everyone message cannot be replied to
  await prisma.message.update({ where: { id: eveOwnMsg.id }, data: { deletedFor: 'everyone' } })
  const deletedReply = await validateReplyTarget(prisma, {
    replyToId: eveOwnMsg.id,
    userId: eve.id,
    conversationId: convEve.id,
  })
  assert.equal(deletedReply.ok, false)
  assert.equal(deletedReply.status, 403)
})

test('P0.1: deleting a parent message uses ON DELETE SET NULL and preserves reply threads in SQLite', async (t) => {
  const prisma = await openTempDb(t, 'fc-p01-setnull-')
  const alice = await prisma.user.create({ data: { email: 'sn@t.i', username: 'alice_sn', name: 'Alice', passwordHash: 'h' } })
  const conv = await prisma.conversation.create({
    data: { type: 'self', members: { create: [{ userId: alice.id }] } },
  })
  const parent = await prisma.message.create({
    data: { conversationId: conv.id, senderId: alice.id, content: 'Original parent message' },
  })
  const reply = await prisma.message.create({
    data: { conversationId: conv.id, senderId: alice.id, content: 'Reply that must survive', replyToId: parent.id },
  })

  await prisma.message.delete({ where: { id: parent.id } })

  const surviving = await prisma.message.findUnique({ where: { id: reply.id } })
  assert.ok(surviving, 'child reply must survive parent deletion')
  assert.equal(surviving.content, 'Reply that must survive')
  assert.equal(surviving.replyToId, null, 'replyToId must be set to NULL instead of cascading delete')
})

test('P0.2: file access grants are revoked on block, unfriend, group removal, private profile transition, and story expiry/deletion', async (t) => {
  const prisma = await openTempDb(t, 'fc-p02-grants-')
  const fileAccess = req(join(repo, 'src/lib/file-access.cjs'))
  const { deleteExpiredStories } = req(join(repo, 'src/lib/story-sweep.cjs'))

  const alice = await prisma.user.create({ data: { email: 'fa@t.i', username: 'alice_fa', name: 'Alice', passwordHash: 'h' } })
  const bob = await prisma.user.create({ data: { email: 'fb@t.i', username: 'bob_fa', name: 'Bob', passwordHash: 'h' } })
  const carol = await prisma.user.create({ data: { email: 'fc@t.i', username: 'carol_fa', name: 'Carol', passwordHash: 'h' } })

  await prisma.friendship.create({ data: { requesterId: alice.id, receiverId: bob.id, status: 'ACCEPTED' } })
  await prisma.friendship.create({ data: { requesterId: alice.id, receiverId: carol.id, status: 'ACCEPTED' } })

  // 1. Story grant + unfriend revocation + story deletion/expiry revocation
  const storyFile = await prisma.file.create({
    data: { ownerId: alice.id, name: 'story.jpg', mimeType: 'image/jpeg', size: 123, url: '/api/files/storyimg1' },
  })
  const story = await prisma.story.create({
    data: { userId: alice.id, type: 'image', content: storyFile.url, expiresAt: new Date(Date.now() + 3600_000) },
  })
  await fileAccess.grantStoryFileAccess(story, prisma)
  assert.equal(await fileAccess.canDownloadFile(bob.id, storyFile, prisma), true)
  assert.equal(await fileAccess.canDownloadFile(carol.id, storyFile, prisma), true)

  // Unfriend Bob -> revoke story/profile grants between Alice & Bob
  await prisma.friendship.deleteMany({ where: { requesterId: alice.id, receiverId: bob.id } })
  await fileAccess.revokeGrantsBetweenUsers(alice.id, bob.id, { includeMessages: false }, prisma)
  assert.equal(await fileAccess.canDownloadFile(bob.id, storyFile, prisma), false, 'unfriended user loses story media access')
  assert.equal(await fileAccess.canDownloadFile(carol.id, storyFile, prisma), true, 'remaining friend keeps access')

  // Story deletion revokes remaining viewers
  await prisma.story.delete({ where: { id: story.id } })
  await fileAccess.revokeStoryGrants(story, prisma)
  assert.equal(await fileAccess.canDownloadFile(carol.id, storyFile, prisma), false, 'deleted story revokes viewer grants')

  // Story expiry sweep revokes grants
  const expFile = await prisma.file.create({
    data: { ownerId: alice.id, name: 'exp.jpg', mimeType: 'image/jpeg', size: 123, url: '/api/files/storyexp1' },
  })
  const expStory = await prisma.story.create({
    data: { userId: alice.id, type: 'image', content: expFile.url, expiresAt: new Date(Date.now() - 10 * 86400_000) },
  })
  await fileAccess.grantFileAccess(expFile.url, carol.id, 'story_viewer', {}, prisma)
  await deleteExpiredStories(prisma, new Date(), 7)
  assert.equal(await fileAccess.canDownloadFile(carol.id, expFile, prisma), false, 'expired story sweep revokes grants')

  // 2. Group member removal revokes group_member grant
  const group = await prisma.group.create({ data: { name: 'Team', createdBy: alice.id, ownerId: alice.id } })
  await prisma.groupMember.create({ data: { groupId: group.id, userId: alice.id, role: 'OWNER' } })
  await prisma.groupMember.create({ data: { groupId: group.id, userId: carol.id, role: 'MEMBER' } })
  const groupFile = await prisma.file.create({
    data: { ownerId: alice.id, name: 'doc.pdf', mimeType: 'application/pdf', size: 100, url: '/api/files/groupdoc1' },
  })
  const gMsg = await prisma.message.create({
    data: { senderId: alice.id, groupId: group.id, content: 'spec', fileUrl: groupFile.url },
  })
  await fileAccess.grantMessageFileAccess(gMsg, prisma)
  assert.equal(await fileAccess.canDownloadFile(carol.id, groupFile, prisma), true)

  await prisma.groupMember.deleteMany({ where: { groupId: group.id, userId: carol.id } })
  await fileAccess.revokeGroupMemberGrants(group.id, carol.id, prisma)
  assert.equal(await fileAccess.canDownloadFile(carol.id, groupFile, prisma), false, 'removed group member loses file access')

  // 3. Private profile transition revokes cached profile_public grant
  const avatarFile = await prisma.file.create({
    data: { ownerId: alice.id, name: 'avatar.jpg', mimeType: 'image/jpeg', size: 100, url: '/api/files/avatar1' },
  })
  await prisma.profile.create({ data: { userId: alice.id, photoUrl: avatarFile.url, profileVisibility: 'PUBLIC' } })
  assert.equal(await fileAccess.canDownloadFile(bob.id, avatarFile, prisma), true, 'public profile photo downloadable')

  await prisma.profile.update({ where: { userId: alice.id }, data: { profileVisibility: 'PRIVATE' } })
  await fileAccess.revokeProfilePublicGrants(alice.id, prisma)
  assert.equal(await fileAccess.canDownloadFile(bob.id, avatarFile, prisma), false, 'switching profile to PRIVATE revokes cached public grant')

  // 4. Blocking revokes DM/message grants AND blocks download immediately
  const dmFile = await prisma.file.create({
    data: { ownerId: alice.id, name: 'dm.png', mimeType: 'image/png', size: 50, url: '/api/files/dmfile1' },
  })
  const dmMsg = await prisma.message.create({
    data: { senderId: alice.id, receiverId: carol.id, content: 'hi', fileUrl: dmFile.url },
  })
  await fileAccess.grantMessageFileAccess(dmMsg, prisma)
  assert.equal(await fileAccess.canDownloadFile(carol.id, dmFile, prisma), true)

  await prisma.block.create({ data: { fromId: alice.id, toId: carol.id } })
  await fileAccess.revokeGrantsBetweenUsers(alice.id, carol.id, { includeMessages: true }, prisma)
  assert.equal(await fileAccess.canDownloadFile(carol.id, dmFile, prisma), false, 'blocking revokes message file access')
})

test('P0.2: extractInternalFileUrl normalizes relative, query-string, and absolute internal file references', () => {
  const { extractInternalFileUrl } = req(join(repo, 'src/lib/file-access.cjs'))
  assert.equal(extractInternalFileUrl('/api/files/abc123def456'), '/api/files/abc123def456')
  assert.equal(extractInternalFileUrl('/api/files/abc123def456?download=1'), '/api/files/abc123def456')
  assert.equal(extractInternalFileUrl('https://panel.alolabs.net/api/files/abc123def456#hash'), '/api/files/abc123def456')
  assert.equal(extractInternalFileUrl('/api/files/../../etc/passwd'), null)
  assert.equal(extractInternalFileUrl('hello world story text'), null)
})
