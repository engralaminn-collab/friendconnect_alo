import { NextRequest } from 'next/server'
import { errorJson, json } from '@/lib/serialize'
import { getSessionUser } from '@/lib/session'
import { assertJaraEnabled } from '@/lib/jara-admin'
import { rateLimit } from '@/lib/cache'
import { listTools, runTool } from '@/lib/jara-tools'

export async function POST(req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)

  // Respect Super Admin Jara kill switch before executing any tool
  try {
    await assertJaraEnabled('chat')
  } catch (e: any) {
    return errorJson('Jara AI is currently disabled by administrator', e?.status || 503)
  }

  let body: any
  try { body = await req.json() } catch { return errorJson('Invalid JSON', 400) }

  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  if (!name) return errorJson('Tool name is required', 400)

  // Per-user tool execution rate limits (stricter for outbound network egress tools)
  const overallRl = await rateLimit(`jara-tool:${me.id}`, 30, 60)
  if (!overallRl.allowed) return errorJson('Tool rate limit exceeded. Please wait a minute.', 429)

  const descriptor = listTools().find((t) => t.name === name)
  if (descriptor?.egress) {
    const egressRl = await rateLimit(`jara-tool-egress:${me.id}`, 10, 60)
    if (!egressRl.allowed) return errorJson('External tool rate limit exceeded. Please try again shortly.', 429)
  }

  const result = await runTool(name, body?.args, { userId: me.id, actorRole: (me as any).role || null })
  if (!result.ok) {
    return errorJson(result.error || 'Tool failed', result.httpStatus || 400)
  }
  return json(result)
}
