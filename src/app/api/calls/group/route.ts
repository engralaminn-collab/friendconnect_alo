import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { db } from "@/lib/db"
import { canSendMessage } from "@/lib/authz"
import { AccessToken, RoomServiceClient } from "livekit-server-sdk"

export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson("Unauthorized", 401)

  const { conversationId, action } = await req.json().catch(() => ({}))

  if (action === "start" || action === "join") {
    if (!conversationId || typeof conversationId !== "string") return errorJson("conversationId required", 400)

    // Verify membership AND block status
    const access = await canSendMessage(me.id, { conversationId })
    if (!access.allowed) {
      return errorJson(access.reason === "blocked" ? "Call not permitted in this conversation" : "Not a member", 403)
    }

    const livekitUrl = process.env.LIVEKIT_URL || process.env.NEXT_PUBLIC_LIVEKIT_URL
    const livekitApiKey = process.env.LIVEKIT_API_KEY
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET

    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return errorJson("LiveKit not configured — set LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET", 503)
    }

    // Room name = conversation ID (stable per conversation)
    const roomName = `fc-${conversationId}`
    const participantName = me.username || me.name || me.id

    // Create the room if it doesn't exist
    try {
      const roomService = new RoomServiceClient(livekitUrl, livekitApiKey, livekitApiSecret)
      await roomService.createRoom({ name: roomName, emptyTimeout: 10 * 60 })
    } catch {
      // Room might already exist — that's fine
    }

    // Generate access token
    const token = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: me.id,
      name: participantName,
      ttl: 60 * 60, // 1 hour
    })
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true })

    const jwt = await token.toJwt()

    // Record the call (uses canonical `receiverId` column on `Call`)
    if (action === "start") {
      await db.call.create({
        data: {
          callerId: me.id,
          receiverId: me.id,
          type: "video",
          status: "started",
          startedAt: new Date(),
        },
      }).catch(() => {})
    }

    return json({
      token: jwt,
      url: livekitUrl,
      roomName,
      identity: me.id,
    })
  }

  if (action === "end") {
    if (!conversationId || typeof conversationId !== "string") return errorJson("conversationId required", 400)
    const membership = await db.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: me.id } },
    })
    if (!membership) return errorJson("Not a member", 403)

    // Leaving a call must not destroy the shared room for every other member.
    // Participant disconnect is handled by LiveKit; its empty-room timeout reaps the room.
    return json({ ok: true, left: true })
  }

  return errorJson("Invalid action — use 'start', 'join', or 'end'", 400)
}
