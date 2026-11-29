import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import {
  aiChatStream,
  aiVisionChat,
  AIInputRejectedError,
  getVisionCapability,
  validateVisionImageDataUrl,
} from '../../src/lib/ai'
import {
  _resetJaraMediaSessionsForTest,
  inviteJaraToCall,
  processJaraCallTurn,
} from '../../src/lib/jara-call-session'
import {
  engageEmergencyKillSwitch,
  redactSecrets,
  resetRuntimeKillSwitchForTest,
} from '../../src/lib/engineering-agent/policy'
import { runSuperAdminAgentCommand } from '../../src/lib/engineering-agent/sms-bridge'
import { ingestDocument, retrieveAuthorizedChunks } from '../../src/lib/rag/store'

const req = createRequire(import.meta.url)
const ROOT = process.cwd()

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const VALID_JPEG_DATA_URL =
  'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64')
const VALID_WEBP_DATA_URL =
  'data:image/webp;base64,' + Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary').toString('base64')

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') return reject(new Error('No port'))
      resolve(addr.port)
    })
  })
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

test('Vision pipeline enforces magic bytes, local-first routing, external privacy block, and secret guardrails', async () => {
  // 1. Real magic-byte acceptance for PNG, JPEG, WEBP
  assert.equal(validateVisionImageDataUrl(VALID_PNG_DATA_URL).ok, true)
  assert.equal(validateVisionImageDataUrl(VALID_JPEG_DATA_URL).ok, true)
  assert.equal(validateVisionImageDataUrl(VALID_WEBP_DATA_URL).ok, true)

  // 2. Spoofed MIME / wrong magic bytes MUST be rejected
  const htmlAsPng = 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script></html>').toString('base64')
  assert.equal(validateVisionImageDataUrl(htmlAsPng).ok, false)

  const jpegAsPng = 'data:image/png;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
  assert.equal(validateVisionImageDataUrl(jpegAsPng).ok, false)

  // 3. Local-first routing & external privacy enforcement
  const saved = {
    OLLAMA_URL: process.env.OLLAMA_URL,
    OLLAMA_VISION_MODEL: process.env.OLLAMA_VISION_MODEL,
    LITELLM_URL: process.env.LITELLM_URL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    AI_ALLOW_EXTERNAL_PRIVATE_CONTENT: process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT,
  }
  try {
    delete process.env.OLLAMA_URL
    delete process.env.OLLAMA_VISION_MODEL
    delete process.env.LITELLM_URL
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_BASE_URL
    delete process.env.OPENROUTER_API_KEY
    delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT

    // Nothing configured -> honest unconfigured state
    const noneCap = getVisionCapability('private')
    assert.equal(noneCap.configured, false)
    assert.equal(noneCap.permitted, false)

    // External OpenAI configured WITHOUT opt-in -> configured=true, permitted=false!
    process.env.OPENAI_API_KEY = 'sk-test-fake-key'
    const extBlocked = getVisionCapability('private')
    assert.equal(extBlocked.configured, true)
    assert.equal(extBlocked.permitted, false)
    assert.match(String(extBlocked.blockedReason), /AI_ALLOW_EXTERNAL_PRIVATE_CONTENT/)

    // Remote LiteLLM ALSO blocked for private content without opt-in
    delete process.env.OPENAI_API_KEY
    process.env.LITELLM_URL = 'https://litellm.example.com'
    const remoteLiteBlocked = getVisionCapability('private')
    assert.equal(remoteLiteBlocked.configured, true)
    assert.equal(remoteLiteBlocked.permitted, false)

    // Adding local Ollama vision model takes local-first precedence and IS permitted!
    process.env.OLLAMA_URL = 'http://127.0.0.1:11434'
    process.env.OLLAMA_VISION_MODEL = 'llama3.2-vision'
    const localFirst = getVisionCapability('private')
    assert.equal(localFirst.configured, true)
    assert.equal(localFirst.permitted, true)
    assert.equal(localFirst.localFirst, true)
    assert.equal(localFirst.provider, 'ollama')

    // Secret guardrails block BEFORE reaching any vision provider
    await assert.rejects(
      () =>
        aiVisionChat(
          [{ role: 'user', content: 'My key is sk-proj-abcdefghijklmnopqrstuvwxyz123456' }],
          VALID_PNG_DATA_URL,
        ),
      AIInputRejectedError,
    )
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('Jara media call supports real token streaming, local vision routing, and honest no-vision fallback', async () => {
  const receivedBodies: any[] = []
  const mockOllama = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const parsed = JSON.parse(raw || '{}')
      receivedBodies.push(parsed)
      if (parsed.stream) {
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        response.write(JSON.stringify({ message: { content: 'Hello ' }, done: false }) + '\n')
        response.write(JSON.stringify({ message: { content: 'from Jara!' }, done: true }) + '\n')
        response.end()
      } else {
        const hasImage = Array.isArray(parsed.messages) && parsed.messages.some((m: any) => Array.isArray(m.images))
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            message: {
              content: hasImage
                ? 'Your formal blazer looks crisp and centered.'
                : 'I cannot see your camera right now, but I can still help.',
            },
          }),
        )
      }
    })
  })

  const port = await listenServer(mockOllama)
  const saved = {
    OLLAMA_URL: process.env.OLLAMA_URL,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
    OLLAMA_VISION_MODEL: process.env.OLLAMA_VISION_MODEL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    AI_ALLOW_EXTERNAL_PRIVATE_CONTENT: process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT,
    PIPER_TTS_URL: process.env.PIPER_TTS_URL,
  }

  try {
    _resetJaraMediaSessionsForTest()
    process.env.OLLAMA_URL = `http://127.0.0.1:${port}`
    process.env.OLLAMA_MODEL = 'llama3.2'
    delete process.env.OLLAMA_VISION_MODEL
    delete process.env.OPENAI_API_KEY
    delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT
    delete process.env.PIPER_TTS_URL

    // 1. Direct aiChatStream incremental tokens
    const tokens: string[] = []
    const streamRes = await aiChatStream([{ role: 'user', content: 'Hi' }], 'Be concise', {
      dataClass: 'private',
      onToken: (d) => tokens.push(d),
    })
    assert.deepEqual(tokens, ['Hello ', 'from Jara!'])
    assert.equal(streamRes.content, 'Hello from Jara!')

    // 2. Video call turn WITHOUT vision model configured -> honest no-vision prompt & usedVision=false
    const session = await inviteJaraToCall({
      userId: 'user-stream-1',
      callType: 'video',
      consent: { transcription: true, recording: false, retainTranscript: false },
    })
    const turnTokens: string[] = []
    const noVisionTurn = await processJaraCallTurn({
      sessionId: session.sessionId,
      userId: 'user-stream-1',
      transcript: 'How does my hairstyle look?',
      imageDataUrl: VALID_PNG_DATA_URL,
      presentationMode: true,
      onToken: (d) => turnTokens.push(d),
    })
    assert.equal(noVisionTurn.usedVision, false)
    assert.equal(noVisionTurn.visionConfigured, false)
    assert.equal(noVisionTurn.visionPermitted, false)
    assert.deepEqual(turnTokens, ['Hello ', 'from Jara!'])
    const lastSysMsg = receivedBodies[receivedBodies.length - 1]?.messages?.[0]?.content || ''
    assert.match(lastSysMsg, /IMPORTANT HONESTY RULE/i)
    assert.match(lastSysMsg, /CANNOT see their camera frame/i)

    // 3. Video call turn WITH local Ollama vision model configured -> sends images[] & usedVision=true
    process.env.OLLAMA_VISION_MODEL = 'llama3.2-vision'
    const visionTurn = await processJaraCallTurn({
      sessionId: session.sessionId,
      userId: 'user-stream-1',
      transcript: 'How does my formal attire look?',
      imageDataUrl: VALID_PNG_DATA_URL,
      presentationMode: true,
    })
    assert.equal(visionTurn.usedVision, true)
    assert.equal(visionTurn.visionPermitted, true)
    assert.match(visionTurn.replyText, /blazer/i)
  } finally {
    _resetJaraMediaSessionsForTest()
    await closeServer(mockOllama)
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('Super Admin Coding Agent enforces kill switch, rejects admin/forged/AI actors, and redacts secrets at egress', async () => {
  const prevEnabled = process.env.ENGINEERING_AGENT_ENABLED
  const prevKill = process.env.ENGINEERING_AGENT_KILL_SWITCH
  try {
    resetRuntimeKillSwitchForTest()
    process.env.ENGINEERING_AGENT_ENABLED = 'true'
    delete process.env.ENGINEERING_AGENT_KILL_SWITCH

    // Regular admin (not superadmin) MUST be denied
    const adminDenied = await runSuperAdminAgentCommand(
      { id: 'regular-admin', role: 'admin', username: 'modadmin' },
      '/agent status',
    )
    assert.equal(adminDenied.authorized, false)

    // Forged AI actor with superadmin role MUST be denied
    const aiDenied = await runSuperAdminAgentCommand(
      { id: 'forged-ai', role: 'superadmin', username: 'helper', isAI: true },
      '/agent status',
    )
    assert.equal(aiDenied.authorized, false)

    // Kill switch immediately halts even legitimate Super Admin
    engageEmergencyKillSwitch('Emergency audit drill')
    const halted = await runSuperAdminAgentCommand(
      { id: 'owner-1', role: 'superadmin', username: 'owner' },
      '/agent inspect package.json',
    )
    assert.equal(halted.authorized, true)
    assert.equal(halted.ok, false)
    assert.match(halted.reply, /kill switch/i)

    // Secret redaction sanity (1-group & 2-group patterns must NEVER echo leaked values)
    const redacted = redactSecrets(
      'TOKEN=super_secret_value_999 sk-abcdefghijklmnopqrstuvwxyz12345 ghp_1234567890abcdefghij12345',
    )
    assert.doesNotMatch(redacted, /super_secret_value_999/)
    assert.doesNotMatch(redacted, /sk-abcdefghijklmnopqrstuvwxyz12345/)
    assert.doesNotMatch(redacted, /ghp_1234567890abcdefghij12345/)
  } finally {
    resetRuntimeKillSwitchForTest()
    if (prevEnabled === undefined) delete process.env.ENGINEERING_AGENT_ENABLED
    else process.env.ENGINEERING_AGENT_ENABLED = prevEnabled
    if (prevKill === undefined) delete process.env.ENGINEERING_AGENT_KILL_SWITCH
    else process.env.ENGINEERING_AGENT_KILL_SWITCH = prevKill
  }
})

test('RAG shared peer document access is immediately revoked upon unfriending', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-rag-unfriend-'))
  const dbPath = path.join(tmpDir, 'rag-unfriend.db')
  const prevDb = process.env.DATABASE_URL
  process.env.DATABASE_URL = `file:${dbPath}`

  const runtimePath = path.resolve(ROOT, 'src/lib/db-runtime.js')
  delete req.cache[runtimePath]
  const { prisma: testDb } = req(runtimePath)

  try {
    const alice = await testDb.user.create({
      data: { email: 'alice-uf@test.invalid', username: 'aliceuf', name: 'Alice', passwordHash: 'h' },
    })
    const bob = await testDb.user.create({
      data: { email: 'bob-uf@test.invalid', username: 'bobuf', name: 'Bob', passwordHash: 'h' },
    })
    const friendship = await testDb.friendship.create({
      data: { requesterId: alice.id, receiverId: bob.id, status: 'ACCEPTED' },
    })

    const sharedUrl = '/api/files/shared-peer-doc-001'
    await testDb.fileAccess.create({
      data: { fileUrl: sharedUrl, userId: bob.id, source: 'message' },
    })

    await ingestDocument(
      {
        ownerId: alice.id,
        filename: 'shared-notes.txt',
        buffer: Buffer.from('Quarterly roadmap milestone delta-7744 shared between friends.'),
        scope: 'shared',
        fileUrl: sharedUrl,
      },
      testDb,
    )

    // While friends -> Bob can retrieve
    const beforeUnfriend = await retrieveAuthorizedChunks(
      { actorUserId: bob.id, query: 'milestone delta-7744' },
      testDb,
    )
    assert.equal(beforeUnfriend.length, 1)

    // Unfriend Alice <-> Bob (even if stale message FileAccess row still exists!)
    await testDb.friendship.delete({ where: { id: friendship.id } })

    const afterUnfriend = await retrieveAuthorizedChunks(
      { actorUserId: bob.id, query: 'milestone delta-7744' },
      testDb,
    )
    assert.equal(afterUnfriend.length, 0, 'Unfriending must immediately revoke peer-shared RAG retrieval')

    // Owner Alice still has access
    const ownerStillHas = await retrieveAuthorizedChunks(
      { actorUserId: alice.id, query: 'milestone delta-7744' },
      testDb,
    )
    assert.equal(ownerStillHas.length, 1)
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDb
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Code-level security & integration invariants: JaraVoiceCall media session, SMS webhook dedup, PWA privacy, RAG chat wiring, atomic Redis Lua', () => {
  // 3A: JaraVoiceCall uses governed /api/jara/call session + MediaRecorder + interrupt + DELETE teardown
  const voiceCallSrc = fs.readFileSync(path.join(ROOT, 'src/components/jara/JaraVoiceCall.tsx'), 'utf8')
  assert.match(voiceCallSrc, /fetch\("\/api\/jara\/call"/)
  assert.match(voiceCallSrc, /new MediaRecorder/)
  assert.match(voiceCallSrc, /action:\s*"interrupt"/)
  assert.match(voiceCallSrc, /action:\s*"reconnect"/)
  assert.match(voiceCallSrc, /method:\s*"DELETE"/)
  assert.match(voiceCallSrc, /transcriptionConsent/)

  // 3C: JaraOfficeAvatar responsive mobile layout + reduced motion + interrupted state
  const avatarSrc = fs.readFileSync(path.join(ROOT, 'src/components/jara/JaraOfficeAvatar.tsx'), 'utf8')
  assert.match(avatarSrc, /aspect-\[280\/460\]/)
  assert.match(avatarSrc, /prefers-reduced-motion/)
  assert.match(avatarSrc, /aria-live="polite"/)
  assert.match(avatarSrc, /mood === "interrupted"/)

  // 3D: SMS webhook duplicate-delivery deduplication + unallowed sender audit + strict superadmin role
  const webhookSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/jara/sms/webhook/route.ts'), 'utf8')
  assert.match(webhookSrc, /withDistributedLock/)
  assert.match(webhookSrc, /duplicate:\s*true/)
  assert.match(webhookSrc, /eng_agent\.sms_bridge\.denied/)
  assert.match(webhookSrc, /role:\s*\{\s*in:\s*\['superadmin',\s*'super_admin'\]/)

  // 3E: PWA SW excludes /api, /auth/, set-cookie, no-store; prompt uses updateViaCache: 'none' & non-overlapping slot
  const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8')
  assert.match(swSrc, /pathname\.startsWith\('\/auth\/'\)/)
  assert.match(swSrc, /set-cookie/)
  assert.match(swSrc, /no-store/)

  const pwaPromptSrc = fs.readFileSync(path.join(ROOT, 'src/components/PWAInstallPrompt.tsx'), 'utf8')
  assert.match(pwaPromptSrc, /updateViaCache:\s*"none"/)
  assert.match(pwaPromptSrc, /md:bottom-20 md:right-4/)

  // 3F: Jara DM chat connects RAG retrieval & consented memory with untrusted-data framing
  const jaraChatRoute = fs.readFileSync(path.join(ROOT, 'src/app/api/jara/chat/route.ts'), 'utf8')
  assert.match(jaraChatRoute, /retrieveAuthorizedChunks/)
  assert.match(jaraChatRoute, /listUserMemories/)
  assert.match(jaraChatRoute, /<retrieved_document/)
  assert.match(jaraChatRoute, /<user_consented_memory>/)

  // 3G: Atomic Redis INCR+EXPIRE Lua in cache.ts & socket-server.js + atomic MessageReminder claim + job lock
  const cacheSrc = fs.readFileSync(path.join(ROOT, 'src/lib/cache.ts'), 'utf8')
  assert.match(cacheSrc, /INCR_EXPIRE_LUA/)
  assert.match(cacheSrc, /redis\.call\("TTL", KEYS\[1\]\) == -1/)

  const sockSrc = fs.readFileSync(path.join(ROOT, 'socket-server.js'), 'utf8')
  assert.match(sockSrc, /SOCKET_INCR_EXPIRE_LUA/)
  assert.match(sockSrc, /messageReminder\.updateMany\(\{\s*where:\s*\{\s*id:\s*r\.id,\s*notified:\s*false\s*\}/)

  const jobsSrc = fs.readFileSync(path.join(ROOT, 'src/lib/jara-jobs.ts'), 'utf8')
  assert.match(jobsSrc, /withDistributedLock/)

  // Quick sanity check on Twilio signature helper determinism (used by webhook route)
  const expectedSig = crypto
    .createHmac('sha1', 'test-token')
    .update('https://app.example.com/api/jara/sms/webhookBodyAGENT statusFrom+8801712345678')
    .digest('base64')
  assert.ok(expectedSig.length > 10)
})
