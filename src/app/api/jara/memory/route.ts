import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import {
  deleteUserMemory,
  listUserMemories,
  saveConsentedMemory,
  setMemoryConsent,
} from '@/lib/jara-memory-policy'

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const data = await listUserMemories(me.id)
    return json(data)
  } catch (err) {
    return handleRouteError(err, '/api/jara/memory')
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = (await req.json().catch(() => null)) as {
      action?: 'consent' | 'save'
      granted?: boolean
      retentionDays?: number
      purgeOnRevoke?: boolean
      key?: string
      value?: string
      purpose?: string
    } | null
    if (!body?.action) return errorJson('action (consent | save) is required', 400)

    if (body.action === 'consent') {
      const result = await setMemoryConsent({
        userId: me.id,
        granted: body.granted === true,
        retentionDays: body.retentionDays,
        purgeOnRevoke: body.purgeOnRevoke === true,
      })
      return json(result)
    }

    if (body.action === 'save') {
      const entry = await saveConsentedMemory({
        userId: me.id,
        key: String(body.key || ''),
        value: String(body.value || ''),
        purpose: String(body.purpose || 'user-preference'),
        retentionDays: body.retentionDays,
      })
      return json({ memory: entry }, 201)
    }

    return errorJson('Unsupported action', 400)
  } catch (err: any) {
    if (err?.status === 400 || err?.status === 403) return errorJson(err.message, err.status)
    return handleRouteError(err, '/api/jara/memory')
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { searchParams } = new URL(req.url)
    const key = searchParams.get('key')
    if (!key) return errorJson('key query parameter is required', 400)
    const res = await deleteUserMemory(me.id, key)
    return json(res)
  } catch (err) {
    return handleRouteError(err, '/api/jara/memory')
  }
}
