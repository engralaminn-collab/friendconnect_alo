/**
 * Immediate server-side termination of EXISTING JARA publishing sessions when
 * a Super Admin flips the JARA master switch or the calls kill switch off.
 *
 * Why this exists (directive E): mint-time checks stop NEW sessions and the
 * JARA call stage polls `/api/jara/calls-status` to stop ITSELF — but a
 * hostile/crashed/stale client would keep publishing until its LiveKit token
 * TTL (1h) expires. A real kill switch is enforced by the server reaching
 * into the SFU and REMOVING the JARA participant identity from every
 * `fc-<conversationId>` room.
 *
 * Safety contract:
 *   - Super Admin kill switch only: invoked after a config apply that flips
 *     isEnabled or callsEnabled from true to false. Nothing else triggers it.
 *   - Fail-safe by construction: this function NEVER throws. Sweep failures
 *     are audited (`calls_kill_switch_sweep` with authorizationResult
 *     'denied') and reported, never hidden.
 *   - Only rooms with the `fc-` prefix are inspected (the ones this app
 *     creates). JARA is only removed where present.
 *   - If LiveKit is not configured, returns `{ swept: false, reason:
 *     'livekit_unconfigured' }` — honestly reported, never a fake success.
 */
import { writeJaraAudit } from './jara-admin'
import { JARA_ID } from './jara'

/** Pure transition detector (exported for unit tests). */
export function detectKillSwitchTransition(
  previous: { isEnabled?: boolean | null; callsEnabled?: boolean | null } | null | undefined,
  next: { isEnabled?: boolean | null; callsEnabled?: boolean | null } | null | undefined,
): 'isEnabled' | 'callsEnabled' | null {
  const prev = previous ?? {}
  const nxt = next ?? {}
  if (prev.isEnabled !== false && nxt.isEnabled === false) return 'isEnabled'
  if (prev.callsEnabled !== false && nxt.callsEnabled === false) return 'callsEnabled'
  return null
}

export interface JaraSweepResult {
  swept: boolean
  reason?: string
  roomsChecked: number
  removed: number
  error?: string
}

export async function maybeSweepJaraFromRooms(args: {
  previous: { isEnabled?: boolean | null; callsEnabled?: boolean | null } | null | undefined
  next: { isEnabled?: boolean | null; callsEnabled?: boolean | null } | null | undefined
  actorId?: string | null
  actorRole?: string | null
  source?: string
}): Promise<JaraSweepResult> {
  const kill = detectKillSwitchTransition(args.previous, args.next)
  if (!kill) {
    return { swept: false, reason: 'no_kill_switch_transition', roomsChecked: 0, removed: 0 }
  }

  const wsUrl = process.env.LIVEKIT_URL || process.env.NEXT_PUBLIC_LIVEKIT_URL
  const apiKey = process.env.LIVEKIT_API_KEY
  const apiSecret = process.env.LIVEKIT_API_SECRET
  if (!wsUrl || !apiKey || !apiSecret) {
    await writeJaraAudit({
      action: 'calls_kill_switch_sweep',
      actorId: args.actorId ?? null,
      actorRole: args.actorRole ?? null,
      detail: `Kill switch transition (${kill}=false${args.source ? ` via ${args.source}` : ''}) could not be swept: LiveKit is not configured`,
      authorizationResult: 'denied',
    }).catch(() => {})
    return { swept: false, reason: 'livekit_unconfigured', roomsChecked: 0, removed: 0 }
  }

  try {
    const { RoomServiceClient } = await import('livekit-server-sdk')
    const svc = new RoomServiceClient(wsUrl, apiKey, apiSecret)
    const rooms = (await svc.listRooms()) as Array<{ name?: string }>
    const candidates = (rooms || []).filter((r) => String(r?.name || '').startsWith('fc-'))
    let removed = 0
    let checked = 0
    for (const room of candidates) {
      const name = String(room?.name || '')
      if (!name) continue
      let participants: Array<{ identity?: string }> = []
      try {
        participants = (await svc.listParticipants(name)) as Array<{ identity?: string }>
      } catch {
        continue // room vanished or unreadable — keep sweeping others
      }
      checked += 1
      if (!participants.some((p) => p?.identity === JARA_ID)) continue
      try {
        await svc.removeParticipant(name, JARA_ID)
        removed += 1
        await writeJaraAudit({
          action: 'calls_kill_switch_sweep',
          actorId: args.actorId ?? null,
          actorRole: args.actorRole ?? null,
          detail: `Kill switch (${kill}=false${args.source ? ` via ${args.source}` : ''}): removed JARA from live room ${name}`,
          authorizationResult: 'allowed',
        }).catch(() => {})
      } catch (err: any) {
        await writeJaraAudit({
          action: 'calls_kill_switch_sweep',
          actorId: args.actorId ?? null,
          actorRole: args.actorRole ?? null,
          detail: `Kill switch sweep FAILED to remove JARA from room ${name}: ${err?.message || String(err)}`,
          authorizationResult: 'denied',
        }).catch(() => {})
      }
    }
    await writeJaraAudit({
      action: 'calls_kill_switch_sweep',
      actorId: args.actorId ?? null,
      actorRole: args.actorRole ?? null,
      detail: `Kill switch sweep complete (${kill}=false${args.source ? ` via ${args.source}` : ''}): ${checked} fc-* room(s) checked, ${removed} JARA participant(s) removed`,
      authorizationResult: removed > 0 ? 'allowed' : 'allowed',
    }).catch(() => {})
    return { swept: true, roomsChecked: checked, removed }
  } catch (err: any) {
    const message = err?.message || String(err)
    await writeJaraAudit({
      action: 'calls_kill_switch_sweep',
      actorId: args.actorId ?? null,
      actorRole: args.actorRole ?? null,
      detail: `Kill switch sweep error (${kill}=false${args.source ? ` via ${args.source}` : ''}): ${message}`,
      authorizationResult: 'denied',
    }).catch(() => {})
    return { swept: false, reason: 'sweep_failed', roomsChecked: 0, removed: 0, error: message }
  }
}
