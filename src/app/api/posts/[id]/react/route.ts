import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { handleRouteError } from "@/lib/api-errors"
import { db } from "@/lib/db"
import { canReactToPost } from "@/lib/authz"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)
    const postId = (await params).id
    const post = await db.post.findUnique({ where: { id: postId } })
    if (!post) return errorJson("Post not found", 404)
    if (!(await canReactToPost(me.id, post))) {
      return errorJson("Post not found", 404)
    }

    const body = await req.json().catch(() => null)
    const emoji = typeof body?.emoji === "string" ? body.emoji.trim().slice(0, 16) : ""
    if (!emoji) return errorJson("emoji required", 400)

    const existing = await db.postReaction.findUnique({
      where: { postId_userId_emoji: { postId, userId: me.id, emoji } },
    })
    if (existing) {
      await db.postReaction.delete({ where: { id: existing.id } })
      return json({ ok: true, action: "removed" })
    }
    await db.postReaction.create({
      data: { postId, userId: me.id, emoji },
    })
    return json({ ok: true, action: "added" })
  } catch (error) {
    return handleRouteError(error, "POST /api/posts/[id]/react")
  }
}
