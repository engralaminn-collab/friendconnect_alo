/**
 * GET /api/jara/calls-status — cheap capability probe for live call surfaces.
 *
 * Used by the JARA call stage to detect a mid-session Super Admin kill switch:
 * publishing clients poll this and DISCONNECT existing JARA sessions when calls
 * are disabled (token issuance alone is not enough — already-minted tokens
 * would keep publishing until TTL otherwise).
 *
 * Authenticated; returns only coarse capability booleans, no configuration.
 */
import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { getLiveJaraConfig } from '@/lib/jara-admin'

export async function GET(_req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)
  const cfg = await getLiveJaraConfig()
  const master = cfg?.isEnabled !== false
  const calls = master && cfg?.callsEnabled !== false
  const voice = master && (cfg as any)?.voiceEnabled !== false
  return json({
    calls,
    voice,
    killSwitch: !master,
    callsDisabled: master && cfg?.callsEnabled === false,
  })
}
