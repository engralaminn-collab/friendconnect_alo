"use client"

/**
 * useJaraMynah — resolves the *browser* view of the Mynah provider.
 *
 * Two-step resolution, deliberately server-first:
 *   1. Read `/api/jara/status-summary` (authenticated). It carries the
 *      `avatar` capability: provider, whether Mynah is usable, audio ownership
 *      and the chroma settings the browser should compositing with.
 *   2. If enabled, ask `/api/jara/mynah/session` for a short-lived credential.
 *      Until that resolves the hook reports `connecting` and callers keep the
 *      built-in 3D avatar on screen — no blank frame and no premature
 *      microphone prompt.
 *
 * A failed lookup is not an error the user must see: Mynah is optional, so we
 * degrade to `null` (built-in avatar) and remember the reason for diagnostics.
 */

import { useEffect, useRef, useState } from "react"
import type { JaraMynahCapability } from "@/lib/jara-mynah"

export interface JaraMynahSessionConfig {
  endpoint: string
  slug: string
  /** Ticket when the server brokers one, otherwise the deployment's public token. */
  token?: string
  muteRemoteAudio: boolean
  chroma: JaraMynahCapability["chroma"]
  backgroundUrl: string | null
  requestMic: boolean
}

export interface UseJaraMynahResult {
  /** Non-null only when a session can actually be opened. */
  config: JaraMynahSessionConfig | null
  status: "off" | "connecting" | "ready"
  reason: string | null
}

export function useJaraMynah(enabled = true): UseJaraMynahResult {
  const [config, setConfig] = useState<JaraMynahSessionConfig | null>(null)
  const [status, setStatus] = useState<UseJaraMynahResult["status"]>(enabled ? "connecting" : "off")
  const [reason, setReason] = useState<string | null>(null)
  const inflightRef = useRef(false)

  useEffect(() => {
    if (!enabled) {
      setStatus("off")
      return
    }
    if (inflightRef.current) return
    inflightRef.current = true

    let cancelled = false
    void (async () => {
      try {
        const summaryRes = await fetch("/api/jara/status-summary", { method: "GET" })
        if (cancelled) return
        if (!summaryRes.ok) {
          setReason(summaryRes.status === 401 ? "Sign in to use the Mynah avatar" : "Avatar status unavailable")
          setStatus("off")
          return
        }
        const summary = await summaryRes.json().catch(() => null)
        if (cancelled) return
        const avatar = summary?.avatar as JaraMynahCapability | undefined
        if (!avatar || avatar.provider !== "mynah" || avatar.configured !== true) {
          setReason(avatar?.reason ?? "Mynah avatar is not enabled")
          setStatus("off")
          return
        }

        const sessionRes = await fetch("/api/jara/mynah/session", { method: "POST" })
        if (cancelled) return
        const session = await sessionRes.json().catch(() => null)
        if (cancelled) return
        if (!sessionRes.ok || !session?.ok) {
          setReason(session?.error || "Mynah session could not be issued")
          setStatus("off")
          return
        }
        setConfig({
          endpoint: String(session.endpoint || ""),
          slug: String(session.slug || ""),
          token: typeof session.ticket === "string" && session.ticket ? session.ticket : undefined,
          // Mynah owns speech only when the server says Jara's TTS is suppressed
          // for this deployment; in every other case its audio stays muted.
          muteRemoteAudio: avatar.jaraTtsSuppressed !== true,
          chroma: avatar.chroma,
          backgroundUrl: avatar.backgroundUrl ?? null,
          requestMic: avatar.allowVisitorMic === true,
        })
        setReason(null)
        setStatus("ready")
      } catch {
        if (cancelled) return
        setReason("Avatar status request failed")
        setStatus("off")
      }
    })()

    return () => {
      cancelled = true
      // Allow a real remount (Strict Mode double-invoke, route change) to
      // resolve again instead of pinning a stale "connecting" state.
      inflightRef.current = false
    }
  }, [enabled])

  return { config, status, reason }
}
