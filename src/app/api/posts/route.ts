import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { handleRouteError } from "@/lib/api-errors"
import { db } from "@/lib/db"
import { friendIds } from "@/lib/friendship"
import { extractInternalFileUrl } from "@/lib/file-access"

const ALLOWED_VISIBILITY = new Set(["public", "friends", "private"])

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)

    const [friends, blocks] = await Promise.all([
      friendIds(me.id),
      db.block.findMany({
        where: { OR: [{ fromId: me.id }, { toId: me.id }] },
        select: { fromId: true, toId: true },
      }),
    ])
    const blockedIds = new Set<string>(
      blocks.map((b: { fromId: string; toId: string }) => (b.fromId === me.id ? b.toId : b.fromId)),
    )
    const allowedFriends = Array.from(new Set([me.id, ...friends.filter((id) => !blockedIds.has(id))]))

    const posts = await db.post.findMany({
      where: {
        OR: [
          { authorId: me.id },
          { visibility: "public" },
          { visibility: "friends", authorId: { in: allowedFriends } },
        ],
      },
      include: {
        author: { select: { id: true, name: true, username: true, avatarUrl: true } },
        comments: { include: { author: { select: { id: true, name: true, avatarUrl: true } } }, orderBy: { createdAt: "asc" } },
        reactions: { select: { emoji: true, userId: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    })

    const visible = posts
      .filter((p: any) => !blockedIds.has(p.authorId))
      .map((p: any) => ({
        ...p,
        comments: Array.isArray(p.comments)
          ? p.comments.filter((c: any) => !blockedIds.has(c.authorId))
          : [],
      }))

    return json({ posts: visible })
  } catch (error) {
    return handleRouteError(error, "GET /api/posts")
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== "object") return errorJson("Invalid JSON body", 400)
    const content = typeof body.content === "string" ? body.content.trim() : ""
    if (!content) return errorJson("Content required", 400)
    if (content.length > 10_000) return errorJson("Content too long", 400)

    const rawVis = body.visibility === undefined ? "friends" : typeof body.visibility === "string" ? body.visibility.trim().toLowerCase() : ""
    if (!ALLOWED_VISIBILITY.has(rawVis)) return errorJson("Invalid visibility", 400)
    const visibility = rawVis

    let mediaUrl: string | null = null
    if (body.mediaUrl !== undefined && body.mediaUrl !== null && body.mediaUrl !== "") {
      const rawMedia = String(body.mediaUrl).trim()
      const internal = extractInternalFileUrl(rawMedia)
      if (internal || rawMedia.includes("/api/files/")) {
        if (!internal) return errorJson("Invalid media URL", 400)
        const owned = await db.file.findFirst({ where: { url: internal, ownerId: me.id }, select: { url: true } })
        if (!owned) return errorJson("Media file not found or not owned by user", 403)
        mediaUrl = owned.url
      } else {
        try {
          const parsed = new URL(rawMedia)
          if (parsed.protocol !== "https:") return errorJson("External mediaUrl must use https://", 400)
          mediaUrl = parsed.toString()
        } catch {
          return errorJson("Invalid mediaUrl", 400)
        }
      }
    }

    const post = await db.post.create({
      data: {
        authorId: me.id,
        content,
        mediaUrl,
        visibility,
      },
      include: {
        author: { select: { id: true, name: true, username: true, avatarUrl: true } },
      },
    })
    return json({ post }, 201)
  } catch (error) {
    return handleRouteError(error, "POST /api/posts")
  }
}
