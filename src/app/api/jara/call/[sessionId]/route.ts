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

function sseResponse(
  run: (emit: (event: string, data: unknown) => void) => Promise<void>,
): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch {
          // Client closed connection
        }
      }
      try {
        await run(emit)
      } catch (err: any) {
        emit('error', {
          error: err?.message || 'Call turn failed',
          status: typeof err?.status === 'number' ? err.status : 500,
        })
      } finally {
        try {
          controller.close()
        } catch {}
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
    },
  })
}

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
    const url = new URL(req.url)
    const wantsStream =
      url.searchParams.get('stream') === '1' ||
      (req.headers.get('accept') || '').toLowerCase().includes('text/event-stream')

    if (ct.includes('multipart/form-data')) {
      const form = await req.formData()
      const audio = form.get('audio')
      const transcript = typeof form.get('transcript') === 'string' ? String(form.get('transcript')) : undefined
      const language = typeof form.get('language') === 'string' ? String(form.get('language')) : undefined
      const imageDataUrl =
        typeof form.get('imageDataUrl') === 'string' && String(form.get('imageDataUrl')).trim()
          ? String(form.get('imageDataUrl')).trim()
          : undefined
      const presentationMode = form.get('presentationMode') === 'true'
      const formStream = wantsStream || form.get('stream') === 'true'
      let audioBytes: Uint8Array | undefined
      let audioMimeType: string | undefined
      if (audio instanceof Blob) {
        audioBytes = new Uint8Array(await audio.arrayBuffer())
        audioMimeType = audio.type || 'audio/webm'
      }

      if (formStream) {
        return sseResponse(async (emit) => {
          const result = await processJaraCallTurn({
            sessionId,
            userId: me.id,
            audioBytes,
            audioMimeType,
            transcript,
            language,
            imageDataUrl,
            presentationMode,
            onStt: (text, sttProvider, sttMs) => emit('stt', { text, sttProvider, sttMs }),
            onToken: (delta) => emit('token', { delta }),
          })
          emit('done', result)
        })
      }

      const result = await processJaraCallTurn({
        sessionId,
        userId: me.id,
        audioBytes,
        audioMimeType,
        transcript,
        language,
        imageDataUrl,
        presentationMode,
      })
      return json(result)
    }

    const body = (await req.json().catch(() => null)) as {
      action?: 'turn' | 'interrupt' | 'mute' | 'unmute' | 'reconnect' | 'silence_timeout' | 'end'
      transcript?: string
      language?: string
      imageDataUrl?: string
      presentationMode?: boolean
      stream?: boolean
    } | null
    if (!body?.action) return errorJson('Missing action', 400)

    if (body.action === 'interrupt') {
      return json({ session: interruptJaraCall(sessionId, me.id) })
    }
    if (body.action === 'turn') {
      const turnInput = {
        sessionId,
        userId: me.id,
        transcript: body.transcript,
        language: body.language,
        imageDataUrl: typeof body.imageDataUrl === 'string' ? body.imageDataUrl : undefined,
        presentationMode: Boolean(body.presentationMode),
      }
      if (wantsStream || body.stream === true) {
        return sseResponse(async (emit) => {
          const result = await processJaraCallTurn({
            ...turnInput,
            onStt: (text, sttProvider, sttMs) => emit('stt', { text, sttProvider, sttMs }),
            onToken: (delta) => emit('token', { delta }),
          })
          emit('done', result)
        })
      }
      const result = await processJaraCallTurn(turnInput)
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
