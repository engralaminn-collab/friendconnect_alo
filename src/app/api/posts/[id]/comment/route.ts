import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { handleRouteError } from "@/lib/api-errors"
import { db } from "@/lib/db"
import { canCommentOnPost } from "@/lib/authz"

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)
    const postId = (await params).id
    const post = await db.post.findUnique({ where: { id: postId } })
    if (!post) return errorJson("Post not found", 404)
    if (!(await canCommentOnPost(me.id, post))) {
      return errorJson("Post not found", 404)
    }

    const body = await req.json().catch(() => null)
    const content = typeof body?.content === "string" ? body.content.trim() : ""
    if (!content) return errorJson("Content required", 400)
    if (content.length > 2000) return errorJson("Comment too long", 400)

    const comment = await db.postComment.create({
      data: {
        postId,
        authorId: me.id,
        content,
      },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
      },
    })
    return json({ comment }, 201)
  } catch (error) {
    return handleRouteError(error, "POST /api/posts/[id]/comment")
  }
}
