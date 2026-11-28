import { NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/session"
import { db } from "@/lib/db"
import { filterMessagesVisibleToUser } from "@/lib/ai-input"
import { canReadConversation } from "@/lib/authz"

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentUser()
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const conversationId = (await params).id
  const access = await canReadConversation(me.id, conversationId)
  if (!access.allowed) return NextResponse.json({ error: "Not a member" }, { status: 403 })

  const { searchParams } = new URL(req.url)
  const q = (searchParams.get("q") || "").trim()
  if (!q) return NextResponse.json({ messages: [] })

  const now = new Date()
  const messages = await db.message.findMany({
    where: {
      conversationId,
      content: { contains: q },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: "desc" },
    take: 30,
    include: {
      sender: { select: { id: true, username: true, name: true, avatarUrl: true } },
    },
  })
  const visible = filterMessagesVisibleToUser<any>(messages, me.id)
    .filter((m) => m.status !== "CANCELLED" && (!m.scheduledFor || new Date(m.scheduledFor) <= now))
    .reverse()
  return NextResponse.json({ messages: visible })
}
