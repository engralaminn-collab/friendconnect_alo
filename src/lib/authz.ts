/**
 * Centralized server-side authorization primitives for FriendConnect REST routes.
 *
 * All social, group, story, post, conversation, and messaging access decisions
 * live here (backed by `socket-security.cjs`, `story-access.ts`, and
 * `file-access.ts`) so REST and Socket.IO never drift apart.
 */

import { db } from '@/lib/db'
import {
  canInteract,
  canMessage,
  canCall,
  isBlockedBetween,
  canReadConversation as coreCanReadConversation,
  canSendInConversation as coreCanSendInConversation,
  isMessageParticipant,
  isMessageDeletedForUser,
  validateReplyTarget,
  isJaraId,
} from '@/lib/socket-security.cjs'
import { decideStoryView } from '@/lib/story-access'
import { canDownloadFile } from '@/lib/file-access'

export {
  canInteract,
  canMessage,
  canCall,
  isBlockedBetween,
  isMessageParticipant,
  isMessageDeletedForUser,
  validateReplyTarget,
  isJaraId,
  canDownloadFile as canAccessFile,
}

export async function conversationMemberIds(conversationId: string, store: any = db): Promise<string[]> {
  const rows = await store.conversationMember.findMany({
    where: { conversationId },
    select: { userId: true },
  })
  return rows.map((r: { userId: string }) => r.userId)
}

export async function canReadConversation(
  userId: string,
  conversationId: string,
  store: any = db,
): Promise<{ allowed: boolean; memberIds: string[]; reason?: string }> {
  if (!userId || !conversationId) return { allowed: false, memberIds: [], reason: 'invalid' }
  const membership = await store.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    select: { id: true },
  })
  if (!membership) return { allowed: false, memberIds: [], reason: 'not_member' }
  const memberIds = await conversationMemberIds(conversationId, store)
  const check = await coreCanReadConversation(store, userId, memberIds)
  return { allowed: check.allowed, memberIds, reason: check.allowed ? undefined : 'blocked' }
}

export async function canSendMessage(
  userId: string,
  target: { conversationId?: string | null; groupId?: string | null; receiverId?: string | null },
  store: any = db,
): Promise<{ allowed: boolean; memberIds?: string[]; reason?: string }> {
  if (!userId) return { allowed: false, reason: 'unauthorized' }
  if (target.conversationId) {
    const membership = await store.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId: target.conversationId, userId } },
      select: { id: true },
    })
    if (!membership) return { allowed: false, reason: 'not_member' }
    const memberIds = await conversationMemberIds(target.conversationId, store)
    const check = await coreCanSendInConversation(store, userId, memberIds)
    return { allowed: check.allowed, memberIds, reason: check.allowed ? undefined : 'blocked' }
  }
  if (target.groupId) {
    const grp = await canReadGroup(userId, target.groupId, store)
    return { allowed: grp.allowed, reason: grp.allowed ? undefined : 'not_member' }
  }
  if (target.receiverId) {
    const allowed = await canInteract(store, userId, target.receiverId, 'messagePermission')
    return { allowed, reason: allowed ? undefined : 'forbidden' }
  }
  return { allowed: false, reason: 'invalid_target' }
}

export async function canReadGroup(
  userId: string,
  groupId: string,
  store: any = db,
): Promise<{ allowed: boolean; role: string | null }> {
  if (!userId || !groupId) return { allowed: false, role: null }
  const membership = await store.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId } },
    select: { id: true, role: true },
  })
  if (!membership) return { allowed: false, role: null }
  return { allowed: true, role: membership.role ?? 'MEMBER' }
}

export async function canManageGroup(
  userId: string,
  groupId: string,
  store: any = db,
): Promise<boolean> {
  const { allowed, role } = await canReadGroup(userId, groupId, store)
  if (!allowed || !role) return false
  const upper = role.toUpperCase()
  return upper === 'OWNER' || upper === 'ADMIN'
}

async function isAcceptedFriend(userA: string, userB: string, store: any = db): Promise<boolean> {
  if (!userA || !userB || userA === userB) return false
  const rel = await store.friendship.findFirst({
    where: {
      status: 'ACCEPTED',
      OR: [
        { requesterId: userA, receiverId: userB },
        { requesterId: userB, receiverId: userA },
      ],
    },
    select: { id: true },
  })
  return Boolean(rel)
}

export async function canReadStory(
  viewerId: string,
  story: { userId: string; expiresAt: Date | string; isHighlight?: boolean | null } | null | undefined,
  store: any = db,
  now: Date = new Date(),
): Promise<boolean> {
  if (!viewerId || !story) return false
  const expiresAt = story.expiresAt instanceof Date ? story.expiresAt : new Date(story.expiresAt)
  if (Number.isNaN(expiresAt.getTime())) return false

  const isOwner = viewerId === story.userId
  const blocked = isOwner ? false : await isBlockedBetween(store, viewerId, story.userId)
  const friendshipAccepted = isOwner || blocked ? false : await isAcceptedFriend(viewerId, story.userId, store)

  const decision = decideStoryView({
    viewerId,
    storyOwnerId: story.userId,
    expiresAt,
    isHighlight: Boolean(story.isHighlight),
    friendshipAccepted,
    blocked,
    now,
  })
  return decision.allowed
}

export async function canReactToStory(
  viewerId: string,
  story: { userId: string; expiresAt: Date | string; isHighlight?: boolean | null } | null | undefined,
  store: any = db,
  now: Date = new Date(),
): Promise<boolean> {
  return canReadStory(viewerId, story, store, now)
}

export async function canReadPost(
  viewerId: string,
  post: { authorId: string; visibility?: string | null } | null | undefined,
  store: any = db,
): Promise<boolean> {
  if (!viewerId || !post) return false
  if (post.authorId === viewerId) return true
  if (await isBlockedBetween(store, viewerId, post.authorId)) return false
  const vis = String(post.visibility || 'friends').toLowerCase()
  if (vis === 'public') return true
  if (vis === 'friends') return isAcceptedFriend(viewerId, post.authorId, store)
  return false
}

export async function canCommentOnPost(
  viewerId: string,
  post: { authorId: string; visibility?: string | null } | null | undefined,
  store: any = db,
): Promise<boolean> {
  return canReadPost(viewerId, post, store)
}

export async function canReactToPost(
  viewerId: string,
  post: { authorId: string; visibility?: string | null } | null | undefined,
  store: any = db,
): Promise<boolean> {
  return canReadPost(viewerId, post, store)
}
