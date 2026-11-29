import { NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/session"
import { db } from "@/lib/db"

export async function GET(req: Request) {
  const me = await getCurrentUser()
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const requested = new URL(req.url).searchParams.get("ids")
  const ids = Array.from(new Set((requested || "").split(",").map((id) => id.trim()).filter(Boolean))).slice(0, 100)
  if (ids.length === 0) return NextResponse.json({ presence: {} })

  const [friendships, blocks] = await Promise.all([
    db.friendship.findMany({
      where: {
        status: "ACCEPTED",
        OR: [{ requesterId: me.id }, { receiverId: me.id }],
      },
    }),
    db.block.findMany({
      where: { OR: [{ fromId: me.id }, { toId: me.id }] },
    }),
  ])
  const friendIds = new Set(friendships.map((f: any) => f.requesterId === me.id ? f.receiverId : f.requesterId))
  const blockedIds = new Set(blocks.map((b: any) => b.fromId === me.id ? b.toId : b.fromId))
  const authorizedIds = ids.filter((id) => id === me.id || (friendIds.has(id) && !blockedIds.has(id)))
  if (authorizedIds.length === 0) return NextResponse.json({ presence: {} })

  const users = await db.user.findMany({
    where: { id: { in: authorizedIds } },
    select: { id: true, lastSeenAt: true, status: true },
  })
  const profiles = await db.profile.findMany({
    where: { userId: { in: authorizedIds } },
    select: { userId: true, profileVisibility: true, lastSeen: true },
  })
  const profileByUser = new Map<string, { profileVisibility?: string | null; lastSeen?: Date | null }>(
    profiles.map((p: any) => [p.userId, p]),
  )
  const now = Date.now()
  const presence: Record<string, { online: boolean; lastSeenAt: string; status: string }> = {}
  for (const user of users) {
    const isSelf = user.id === me.id
    const prof = profileByUser.get(user.id)
    if (!isSelf && prof?.profileVisibility === "PRIVATE") continue
    const userTs = user.lastSeenAt ? new Date(user.lastSeenAt).getTime() : 0
    const profTs = prof?.lastSeen ? new Date(prof.lastSeen).getTime() : 0
    const latestTs = Math.max(userTs, profTs)
    const latestDate = latestTs > 0 ? new Date(latestTs) : user.lastSeenAt
    presence[user.id] = {
      online: latestTs > 0 && now - latestTs < 60_000,
      lastSeenAt: latestDate.toISOString(),
      status: user.status,
    }
  }
  return NextResponse.json({ presence }, { headers: { "Cache-Control": "private, no-store" } })
}
