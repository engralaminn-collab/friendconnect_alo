import { NextResponse } from "next/server"
import { db } from "@/lib/db"
import { getCurrentUser, getCurrentSessionToken } from "@/lib/session"
import { mintWsToken } from "@/lib/ws-token.cjs"

/**
 * GET /api/auth/ws-token
 *
 * Issue a short-lived, HMAC-signed, session-bound WebSocket auth token
 * (`fcws.<base64url(payload)>.<base64url(hmac)>`). Never returns the raw
 * `fc_session` database token.
 */
export async function GET() {
  const me = await getCurrentUser()
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const rawSessionToken = await getCurrentSessionToken()
  if (!rawSessionToken) return NextResponse.json({ error: "Session is no longer active" }, { status: 401 })

  const session = await db.session.findUnique({
    where: { token: rawSessionToken },
    select: { id: true, userId: true, expiresAt: true },
  })
  if (!session || session.userId !== me.id || new Date(session.expiresAt) <= new Date()) {
    return NextResponse.json({ error: "Session is no longer active" }, { status: 401 })
  }

  const minted = mintWsToken({ userId: me.id, sessionId: session.id })
  return NextResponse.json(
    {
      token: minted.token,
      userId: me.id,
      username: me.username,
      expiresAt: minted.expiresAt,
      expiresIn: minted.expiresIn,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  )
}
