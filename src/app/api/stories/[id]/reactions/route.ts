import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { canReactToStory, canReadStory, isBlockedBetween } from '@/lib/authz'

// GET reactions for a story
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params
    const story = await db.story.findUnique({ where: { id } })
    if (!story || !(await canReadStory(me.id, story))) {
      return errorJson('Story not found', 404)
    }
    const reactions = await db.storyReaction.findMany({
      where: { storyId: id },
      orderBy: { createdAt: 'asc' },
      include: { user: { include: { profile: true } } },
    })
    const visible: any[] = []
    for (const r of reactions) {
      if (r.userId !== me.id && (await isBlockedBetween(db, me.id, r.userId))) continue
      visible.push({
        id: r.id,
        userId: r.userId,
        userName: r.user.name,
        userPhoto: r.user.profile?.photoUrl ?? null,
        emoji: r.emoji,
        createdAt: r.createdAt.toISOString(),
      })
    }
    return json({ reactions: visible })
  } catch (error) {
    return handleRouteError(error, '/api/stories/[id]/reactions')
  }
}

// POST react to a story (upsert — one reaction per user per story)
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params
    const story = await db.story.findUnique({ where: { id } })
    if (!story || !(await canReactToStory(me.id, story))) {
      return errorJson('Story not found', 404)
    }
    const body = await req.json().catch(() => ({}))
    const emoji = String(body.emoji || '').trim().slice(0, 8)
    if (!emoji) return errorJson('emoji required', 400)
    // upsert: delete existing reaction by me, add new one (one reaction per user)
    await db.storyReaction.deleteMany({ where: { storyId: id, userId: me.id } })
    const reaction = await db.storyReaction.create({
      data: { storyId: id, userId: me.id, emoji },
    })
    return json({ ok: true, reaction: { id: reaction.id, emoji } })
  } catch (error) {
    return handleRouteError(error, '/api/stories/[id]/reactions')
  }
}
