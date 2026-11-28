import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { handleRouteError } from "@/lib/api-errors"
import { aiSummarize, isAIConfigured } from "@/lib/ai"
import { db } from "@/lib/db"
import { filterMessagesVisibleToUser } from "@/lib/ai-input"
import { canReadConversation } from "@/lib/authz"

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)
    const body = await req.json().catch(() => null)
    const conversationId = typeof body?.conversationId === "string" ? body.conversationId : ""
    if (!conversationId) return errorJson("conversationId required", 400)

    // Verify membership AND block status
    const access = await canReadConversation(me.id, conversationId)
    if (!access.allowed) return errorJson("Not a member", 403)

    if (!isAIConfigured()) {
      return errorJson("AI not configured", 503)
    }

    const now = new Date()
    // Fetch last 50 non-expired messages
    const messages = await db.message.findMany({
      where: {
        conversationId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { sender: { select: { name: true } } },
    })
    const formatted = filterMessagesVisibleToUser<any>(messages, me.id)
      .filter((m) => m.status !== "CANCELLED" && (!m.scheduledFor || new Date(m.scheduledFor) <= now))
      .reverse()
      .map((m) => ({
        sender: m.sender?.name || "User",
        content: m.content,
      }))
    const summary = await aiSummarize(formatted)
    return json({ summary })
  } catch (error) {
    return handleRouteError(error, "POST /api/ai/summarize")
  }
}
