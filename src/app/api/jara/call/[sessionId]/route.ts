import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import {
  getJaraCallSession,
  interruptJaraCall,
  processJaraCallTurn,
  updateJaraCallControl,
} from '@/lib/jara-call-session'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { sessionId } = await params
    const session = getJaraCallSession(sessionId, me.id)
    return json({ session })
  } catch (err: any) {
    if (err?.status === 404 || err?.status === 403) return errorJson(err.message, err.status)
    return handleRouteError(err, '/api/jara/call/[sessionId]')
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { sessionId } = await params
    const ct = req.headers.get('content-type') || ''

    if (ct.includes('multipart/form-data')) {
      const form = await req.formData()
      const audio = form.get('audio')
      const transcript = typeof form.get('transcript') === 'string' ? String(form.get('transcript')) : undefined
      const language = typeof form.get('language') === 'string' ? String(form.get('language')) : undefined
      let audioBytes: Uint8Array | undefined
      let audioMimeType: string | undefined
      if (audio instanceof Blob) {
        audioBytes = new Uint8Array(await audio.arrayBuffer())
        audioMimeType = audio.type || 'audio/webm'
      }
      const result = await processJaraCallTurn({
        sessionId,
        userId: me.id,
        audioBytes,
        audioMimeType,
        transcript,
        language,
      })
      return json(result)
    }

    const body = (await req.json().catch(() => null)) as {
      action?: 'turn' | 'interrupt' | 'mute' | 'unmute' | 'reconnect' | 'silence_timeout' | 'end'
      transcript?: string
      language?: string
    } | null
    if (!body?.action) return errorJson('Missing action', 400)

    if (body.action === 'interrupt') {
      return json({ session: interruptJaraCall(sessionId, me.id) })
    }
    if (body.action === 'turn') {
      const result = await processJaraCallTurn({
        sessionId,
        userId: me.id,
        transcript: body.transcript,
        language: body.language,
      })
      return json(result)
    }
    if (['mute', 'unmute', 'reconnect', 'silence_timeout', 'end'].includes(body.action)) {
      const session = updateJaraCallControl(
        sessionId,
        me.id,
        body.action as 'mute' | 'unmute' | 'reconnect' | 'silence_timeout' | 'end',
      )
      return json({ session })
    }
    return errorJson('Unsupported action', 400)
  } catch (err: any) {
    if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
      return errorJson(err.message, err.status)
    }
    return handleRouteError(err, '/api/jara/call/[sessionId]')
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { sessionId } = await params
    const session = updateJaraCallControl(sessionId, me.id, 'end')
    return json({ session })
  } catch (err: any) {
    if (err?.status === 404 || err?.status === 403) return errorJson(err.message, err.status)
    return handleRouteError(err, '/api/jara/call/[sessionId]')
  }
}
