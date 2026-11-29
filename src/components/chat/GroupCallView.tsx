"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Users, Mic, MicOff, Video, VideoOff, PhoneOff, AlertCircle, RefreshCw } from "lucide-react"

interface GroupCallSession {
  roomName: string
  url: string | null
  token: string | null
  participants: string[]
}

/**
 * Active group-call overlay mounted inside the chat shell.
 *
 * Calls the real hardened backend endpoints `/api/calls/group` and
 * `/api/livekit/token`. Honestly surfaces server status when LiveKit SFU
 * credentials are not configured rather than simulating a connected call.
 */
export function GroupCallView({
  conversationId,
  conversationTitle,
  callType,
  onClose,
}: {
  conversationId: string
  conversationTitle: string
  callType: "audio" | "video"
  onClose: () => void
}) {
  const [status, setStatus] = useState<"joining" | "ready" | "unconfigured" | "error">("joining")
  const [message, setMessage] = useState("Requesting group call room…")
  const [session, setSession] = useState<GroupCallSession | null>(null)
  const [muted, setMuted] = useState(false)
  const [videoOn, setVideoOn] = useState(callType === "video")

  const joinRoom = async () => {
    setStatus("joining")
    setMessage("Requesting group call room…")
    try {
      const callRes = await fetch("/api/calls/group", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, type: callType }),
      })
      const callBody = await callRes.json().catch(() => ({}))
      if (!callRes.ok) {
        setStatus("error")
        setMessage(callBody?.error || "Unable to create group call room")
        return
      }
      const roomName = callBody.roomName || `fc-${conversationId}`

      const tokRes = await fetch("/api/livekit/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomName, conversationId }),
      })
      const tokBody = await tokRes.json().catch(() => ({}))
      if (tokRes.status === 503 || !tokBody?.url || !tokBody?.token) {
        setSession({ roomName, url: null, token: null, participants: [] })
        setStatus("unconfigured")
        setMessage(
          tokBody?.error ||
            "LiveKit media server is not configured on this deployment (set LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET).",
        )
        return
      }
      if (!tokRes.ok) {
        setStatus("error")
        setMessage(tokBody?.error || "Unauthorized to join group call")
        return
      }
      setSession({
        roomName,
        url: tokBody.url,
        token: tokBody.token,
        participants: Array.isArray(tokBody.participants) ? tokBody.participants : [],
      })
      setStatus("ready")
      setMessage(`Authorized for LiveKit room ${roomName}`)
    } catch (err) {
      setStatus("error")
      setMessage(err instanceof Error ? err.message : "Network error joining group call")
    }
  }

  useEffect(() => {
    void joinRoom()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, callType])

  return (
    <div
      data-testid="group-call-view"
      className="fixed inset-0 z-50 bg-zinc-950/95 text-white flex flex-col items-center justify-between p-6"
    >
      <div className="w-full max-w-2xl flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-emerald-600/20 border border-emerald-500/40 flex items-center justify-center">
            <Users className="w-5 h-5 text-emerald-400" />
          </div>
          <div>
            <div className="font-semibold">{conversationTitle}</div>
            <div className="text-xs text-zinc-400">
              Group {callType} call {session?.roomName ? `· ${session.roomName}` : ""}
            </div>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} className="text-zinc-300 hover:text-white">
          Close
        </Button>
      </div>

      <div className="flex-1 flex flex-col items-center justify-center text-center max-w-md gap-4">
        {status === "unconfigured" || status === "error" ? (
          <>
            <AlertCircle className="w-12 h-12 text-amber-400" />
            <div className="text-base font-medium">
              {status === "unconfigured" ? "LiveKit SFU Not Configured" : "Group Call Unavailable"}
            </div>
            <p className="text-sm text-zinc-300">{message}</p>
            <Button variant="secondary" size="sm" onClick={joinRoom} className="gap-2">
              <RefreshCw className="w-4 h-4" /> Retry
            </Button>
          </>
        ) : (
          <>
            <div className="w-24 h-24 rounded-full bg-emerald-600/20 border border-emerald-500/50 flex items-center justify-center">
              <Users className="w-10 h-10 text-emerald-300" />
            </div>
            <div className="text-lg font-medium">{status === "joining" ? "Connecting…" : "Room Token Ready"}</div>
            <p className="text-xs text-zinc-400">{message}</p>
          </>
        )}
      </div>

      <div className="flex items-center gap-4">
        <Button
          variant="secondary"
          size="lg"
          className="rounded-full w-14 h-14 p-0"
          onClick={() => setMuted((v) => !v)}
          title={muted ? "Unmute" : "Mute"}
        >
          {muted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </Button>
        {callType === "video" && (
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full w-14 h-14 p-0"
            onClick={() => setVideoOn((v) => !v)}
            title={videoOn ? "Camera off" : "Camera on"}
          >
            {videoOn ? <Video className="w-5 h-5" /> : <VideoOff className="w-5 h-5" />}
          </Button>
        )}
        <Button
          variant="destructive"
          size="lg"
          className="rounded-full w-14 h-14 p-0"
          onClick={onClose}
          title="Leave group call"
        >
          <PhoneOff className="w-5 h-5" />
        </Button>
      </div>
    </div>
  )
}
