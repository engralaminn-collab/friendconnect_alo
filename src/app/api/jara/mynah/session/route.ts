import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { rateLimit } from '@/lib/cache'
import { requestMeta, writeJaraAudit } from '@/lib/jara-admin'
import { getJaraMynahConfig, issueJaraMynahSessionGrant } from '@/lib/jara-mynah'

/**
 * POST /api/jara/mynah/session
 *
 * Issues the browser credential for one Mynah session. Authenticated only: an
 * anonymous visitor must never be handed a paid GPU session by this app.
 *
 * The shared channel token is NEVER returned. When the deployment has a ticket
 * secret, a short-lived, user-bound ticket is minted instead; when it does not,
 * the response says `mode: "public-token"` and the client falls back to the
 * deployment's own (already public) channel token.
 */
export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)

  const limited = await rateLimit(`jara-mynah-session:${me.id}`, 10, 60).catch(() => null)
  if (limited === null) return errorJson('Session protection is temporarily unavailable', 503)
  if (!limited.allowed) return errorJson('Rate limit exceeded', 429)

  const cfg = getJaraMynahConfig()
  const grant = issueJaraMynahSessionGrant(me.id, cfg)

  if (grant.status === 200 && grant.body.mode === 'ticket') {
    void writeJaraAudit({
      action: 'jara.mynah.session_ticket',
      actorId: me.id,
      actorRole: me.role,
      detail: 'Issued short-lived Mynah session ticket',
      ...requestMeta(req),
    })
  }

  return json(grant.body, grant.status)
}
