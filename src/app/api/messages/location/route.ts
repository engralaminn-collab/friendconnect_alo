import { NextRequest } from "next/server"
import { getSessionUser } from "@/lib/session"
import { errorJson, json } from "@/lib/serialize"
import { handleRouteError } from "@/lib/api-errors"
import { db } from "@/lib/db"
import { canSendMessage } from "@/lib/authz"

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson("Unauthorized", 401)
    const body = await req.json().catch(() => null)
    const { conversationId, lat, lng, label } = body || {}
    if (
      typeof conversationId !== "string" ||
      !conversationId ||
      typeof lat !== "number" ||
      typeof lng !== "number" ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return errorJson("Valid conversationId, lat (-90..90), lng (-180..180) required", 400)
    }

    const sendCheck = await canSendMessage(me.id, { conversationId })
    if (!sendCheck.allowed) {
      return errorJson(sendCheck.reason === "blocked" ? "You cannot send messages in this conversation" : "Not a member", 403)
    }

    const cleanLabel = typeof label === "string" ? label.trim().slice(0, 200) : null
    const message = await db.message.create({
      data: {
        conversationId,
        senderId: me.id,
        content: cleanLabel || `Location: ${lat.toFixed(4)}, ${lng.toFixed(4)}`,
        type: "location",
        metadata: JSON.stringify({ lat, lng, label: cleanLabel }),
      },
    })
    return json({ ok: true, message }, 201)
  } catch (error) {
    return handleRouteError(error, "POST /api/messages/location")
  }
}
