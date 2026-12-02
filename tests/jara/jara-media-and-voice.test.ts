import test from 'node:test'
import assert from 'node:assert/strict'
import {
  _resetJaraMediaSessionsForTest,
  getJaraCallSession,
  interruptJaraCall,
  inviteJaraToCall,
  processJaraCallTurn,
  updateJaraCallControl,
} from '../../src/lib/jara-call-session'
import { probeVoiceProviders, synthesizeSpeech, transcribeAudio } from '../../src/lib/jara-voice-providers'

const ENV_KEYS = [
  'WHISPER_STT_URL',
  'PIPER_TTS_URL',
  'OLLAMA_URL',
  'AI_ALLOW_EXTERNAL_PRIVATE_CONTENT',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
]

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    _resetJaraMediaSessionsForTest()
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('voice providers report unconfigured state honestly and block external private audio without opt-in', async () => {
  await withEnv({}, async () => {
    const probe = probeVoiceProviders()
    assert.equal(probe.stt.configured, false)
    assert.equal(probe.stt.provider, 'browser-fallback')
    assert.equal(probe.tts.configured, false)
    assert.equal(probe.tts.provider, 'browser-fallback')
    assert.equal(probe.livekit.configured, false)

    const fallbackTts = await synthesizeSpeech('Hello there')
    assert.equal(fallbackTts.audio, null)
    assert.equal(fallbackTts.configured, false)
    assert.equal(fallbackTts.provider, 'browser-fallback')
  })

  await withEnv({ WHISPER_STT_URL: 'https://api.openai.com/v1/audio/transcriptions' }, async () => {
    await assert.rejects(
      transcribeAudio(new Uint8Array([1, 2, 3]), { dataClass: 'private' }),
      /external host/i,
    )
  })
})

test('Jara media call enforces explicit transcription consent, clear AI identity, owner isolation, turn-taking with local STT/TTS/LLM, barge-in interrupt, and clean teardown', async () => {
  await withEnv(
    {
      WHISPER_STT_URL: 'http://127.0.0.1:9001',
      PIPER_TTS_URL: 'http://127.0.0.1:9002/tts',
      OLLAMA_URL: 'http://127.0.0.1:11434',
      LIVEKIT_URL: 'ws://127.0.0.1:7880',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'secret_dev_key_at_least_32_characters_long',
    },
    async () => {
      // Missing explicit transcription consent must be rejected
      await assert.rejects(
        inviteJaraToCall({ userId: 'u1', callType: 'video', consent: { transcription: false } }),
        /transcription consent/i,
      )

      const session = await inviteJaraToCall({
        userId: 'u1',
        userName: 'Alice',
        callType: 'video',
        consent: { transcription: true, recording: false },
      })
      assert.equal(session.aiIdentity.isAI, true)
      assert.equal(session.aiIdentity.displayName, 'Jara')
      assert.equal(session.consent.recording, false)
      assert.equal(session.livekit.configured, true)
      assert.ok(session.livekit.userToken)

      // Owner isolation: another user cannot inspect or interrupt Alice's call
      assert.throws(() => getJaraCallSession(session.sessionId, 'u2'), /Forbidden/)

      // Mock local Whisper STT + local Ollama + local Piper TTS
      const originalFetch = globalThis.fetch
      globalThis.fetch = (async (input: any) => {
        const u = String(input)
        if (u.includes('9001')) {
          return new Response(JSON.stringify({ text: 'Schedule a quick check-in tomorrow', language: 'en' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (u.includes('11434')) {
          return new Response(JSON.stringify({ message: { content: 'Sure, what time tomorrow works best?' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (u.includes('9002')) {
          return new Response(Buffer.from('RIFFfakewav'), {
            status: 200,
            headers: { 'Content-Type': 'audio/wav' },
          })
        }
        throw new Error(`Unexpected fetch URL: ${u}`)
      }) as typeof fetch

      try {
        const turn = await processJaraCallTurn({
          sessionId: session.sessionId,
          userId: 'u1',
          audioBytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
          audioMimeType: 'audio/webm',
        })
        assert.equal(turn.userText, 'Schedule a quick check-in tomorrow')
        assert.equal(turn.replyText, 'Sure, what time tomorrow works best?')
        assert.equal(turn.ttsProvider, 'piper')
        assert.equal(Buffer.from(turn.audioBase64!, 'base64').toString('utf8'), 'RIFFfakewav')
        assert.equal(turn.turnMetrics.sttProvider, 'whisper')
        assert.equal(turn.turnMetrics.provider, 'ollama')
        assert.equal(turn.session.turnCount, 1)

        // Barge-in interruption increments counter and keeps session listening
        const afterInt = interruptJaraCall(session.sessionId, 'u1')
        assert.equal(afterInt.interruptions, 1)
        assert.equal(afterInt.state, 'listening')

        // Mute & end controls
        const muted = updateJaraCallControl(session.sessionId, 'u1', 'mute')
        assert.equal(muted.muted, true)
        const ended = updateJaraCallControl(session.sessionId, 'u1', 'end')
        assert.equal(ended.state, 'ended')

        // Turning after session end is rejected
        await assert.rejects(
          processJaraCallTurn({ sessionId: session.sessionId, userId: 'u1', transcript: 'hello' }),
          /already ended/i,
        )
      } finally {
        globalThis.fetch = originalFetch
      }
    },
  )
})

test('speech adapters refuse redirects and honor already-aborted requests', async () => {
  const { createServer } = await import('node:http')
  let redirectedRequests = 0
  let initialRequests = 0
  const target = createServer((_req, res) => { redirectedRequests++; res.end('unexpected') })
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
  const targetAddress = target.address()
  assert.ok(targetAddress && typeof targetAddress !== 'string')
  const redirect = createServer((_req, res) => {
    initialRequests++
    res.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/received` })
    res.end()
  })
  await new Promise<void>(resolve => redirect.listen(0, '127.0.0.1', resolve))
  const address = redirect.address()
  assert.ok(address && typeof address !== 'string')
  try {
    const url = `http://127.0.0.1:${address.port}`
    await withEnv({ WHISPER_STT_URL: `${url}/asr`, PIPER_TTS_URL: `${url}/tts` }, async () => {
      await assert.rejects(transcribeAudio(new Uint8Array([1, 2, 3])))
      await assert.rejects(synthesizeSpeech('private text'))
      assert.equal(initialRequests, 2)
      assert.equal(redirectedRequests, 0)
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(transcribeAudio(new Uint8Array([1]), { signal: controller.signal }))
      await assert.rejects(synthesizeSpeech('private text', { signal: controller.signal }))
      assert.equal(initialRequests, 2)
    })
  } finally {
    await Promise.all([new Promise<void>(r => redirect.close(() => r())), new Promise<void>(r => target.close(() => r()))])
  }
})
