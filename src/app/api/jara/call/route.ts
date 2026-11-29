import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { inviteJaraToCall, listUserJaraCallSessions } from '@/lib/jara-call-session'
import { probeVoiceProviders } from '@/lib/jara-voice-providers'

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    return json({
      sessions: listUserJaraCallSessions(me.id),
      providers: probeVoiceProviders(),
    })
  } catch (err) {
    return handleRouteError(err, '/api/jara/call')
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = (await req.json().catch(() => null)) as {
      conversationId?: string
      callType?: 'audio' | 'video'
      consent?: { transcription?: boolean; recording?: boolean; retainTranscript?: boolean }
      silenceTimeoutSec?: number
    } | null
    if (!body) return errorJson('Invalid request body', 400)

    const callType = body.callType === 'video' ? 'video' : 'audio'
    if (body.consent?.transcription !== true) {
      return errorJson('Explicit transcription consent is required before inviting Jara to a call', 400)
    }

    const session = await inviteJaraToCall({
      userId: me.id,
      userName: me.name || me.username || 'Caller',
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
      callType,
      consent: {
        transcription: true,
        recording: body.consent.recording === true,
        retainTranscript: body.consent.retainTranscript === true,
      },
      silenceTimeoutSec: body.silenceTimeoutSec,
    })
    return json({ session }, 201)
  } catch (err) {
    return handleRouteError(err, '/api/jara/call')
  }
}
