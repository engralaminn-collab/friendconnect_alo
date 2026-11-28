import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { extractInternalFileUrl, grantStoryFileAccess } from '@/lib/file-access'

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const now = new Date()
    const [friendships, blocks] = await Promise.all([
      db.friendship.findMany({
        where: { status: 'ACCEPTED', OR: [{ requesterId: me.id }, { receiverId: me.id }] },
      }),
      db.block.findMany({
        where: { OR: [{ fromId: me.id }, { toId: me.id }] },
        select: { fromId: true, toId: true },
      }),
    ])
    const blockedIds = new Set<string>(
      blocks.map((b: { fromId: string; toId: string }) => (b.fromId === me.id ? b.toId : b.fromId)),
    )
    const friendIds = new Set<string>(
      friendships
        .map((f: any) => (f.requesterId === me.id ? f.receiverId : f.requesterId))
        .filter((id: string) => !blockedIds.has(id)),
    )
    friendIds.add(me.id)

    const mutedIds = new Set<string>()
    for (const f of friendships) {
      const other = f.requesterId === me.id ? f.receiverId : f.requesterId
      if (f.storiesMuted) mutedIds.add(other)
    }

    const stories = await db.story.findMany({
      where: {
        userId: { in: Array.from(friendIds) },
        OR: [{ expiresAt: { gt: now } }, { isHighlight: true }],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { include: { profile: true } },
        views: true,
        reactions: { include: { user: { select: { id: true, name: true } } } },
      },
    })

    const byUser = new Map<string, any>()
    for (const s of stories) {
      const u = s.user
      if (blockedIds.has(u.id)) continue
      if (mutedIds.has(u.id) && !s.isHighlight) continue
      if (!byUser.has(u.id)) {
        byUser.set(u.id, {
          userId: u.id, name: u.name, username: u.username,
          photoUrl: u.profile?.photoUrl ?? null,
          isMe: u.id === me.id,
          storiesMuted: mutedIds.has(u.id),
          stories: [], highlights: [],
        })
      }
      const entry = byUser.get(u.id)
      const data = {
        id: s.id, type: s.type, content: s.content, bg: s.bg,
        createdAt: s.createdAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        isHighlight: s.isHighlight,
        viewedByMe: s.views.some((v: any) => v.userId === me.id),
        viewCount: s.views.length,
        reactionCount: s.reactions.length,
        myReaction: s.reactions.find((r: any) => r.userId === me.id)?.emoji || null,
      }
      if (s.isHighlight) entry.highlights.push(data)
      else entry.stories.push(data)
    }
    return json({ stories: Array.from(byUser.values()) })
  } catch (error) {
    return handleRouteError(error, '/api/stories')
  }
}

// POST /api/stories — text | image | video
export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = await req.json().catch(() => ({}))
    const validTypes = ['text', 'image', 'video']
    const type = validTypes.includes(body.type) ? body.type : 'text'
    const rawContent = String(body.content || '').trim()
    const bg = body.bg ? String(body.bg).slice(0, 100) : null

    if (!rawContent) return errorJson('content required (text/URL)', 400)
    if (rawContent.length > 5000) return errorJson('content too long', 400)

    let content = rawContent
    const internalFileUrl = extractInternalFileUrl(rawContent)
    if (internalFileUrl || rawContent.includes('/api/files/')) {
      if (!internalFileUrl) {
        return errorJson('Invalid file attachment reference', 400)
      }
      const owned = await db.file.findFirst({
        where: { url: internalFileUrl, ownerId: me.id },
        select: { id: true, url: true, mimeType: true },
      })
      if (!owned) {
        return errorJson('Attachment not found or not owned by user', 403)
      }
      if (type === 'image' && !String(owned.mimeType || '').startsWith('image/')) {
        return errorJson('Image story requires an image file', 400)
      }
      if (type === 'video' && !String(owned.mimeType || '').startsWith('video/')) {
        return errorJson('Video story requires a video file', 400)
      }
      if (type === 'text') {
        const mime = String(owned.mimeType || '')
        if (!mime.startsWith('image/') && !mime.startsWith('video/')) {
          return errorJson('Story attachment must be an image or video', 400)
        }
      }
      content = owned.url
    } else if (type === 'image' || type === 'video') {
      // External media URLs must be strictly https:
      let validHttps = false
      try {
        const parsed = new URL(rawContent)
        validHttps = parsed.protocol === 'https:'
      } catch {
        validHttps = false
      }
      if (!validHttps) {
        return errorJson('Story media must be an owned /api/files/ upload or an https:// URL', 400)
      }
    }

    const story = await db.story.create({
      data: {
        userId: me.id, type, content, bg,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    })

    // Finding #10: materialise the story's audience as file grants now, instead
    // of resolving "is this URL in a story I can see?" on every download.
    await grantStoryFileAccess(story).catch((error: unknown) => {
      console.warn('[stories] could not record media grants', (error as Error)?.message)
    })

    return json({ story: { id: story.id, type: story.type } })
  } catch (error) {
    return handleRouteError(error, '/api/stories')
  }
}
