import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createPinnedHttpsAgent } from '../../src/lib/url-safety'
import { aiChat, aiChatWithMetadata, AIProviderError } from '../../src/lib/ai'
import { buildJaraRuntimeIdentity } from '../../src/lib/jara-responder'
import { publicAIIdentity } from '../../src/lib/ai-identity'
import { validateUploadHeader } from '../../src/lib/upload-security.cjs'

const ROOT = process.cwd()
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const AI_ENV_KEYS = [
  'OLLAMA_URL', 'OLLAMA_MODEL', 'LITELLM_URL', 'LITELLM_API_KEY', 'LITELLM_MODEL',
  'ZAI_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_MODEL',
  'HUGGINGFACE_API_KEY', 'HF_MODEL', 'OPENAI_API_KEY', 'AI_API_KEY',
  'OPENAI_BASE_URL', 'AI_MODEL', 'AI_ALLOW_EXTERNAL_PRIVATE_CONTENT',
]

async function withCleanAiEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map(AI_ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of AI_ENV_KEYS) delete process.env[k]
  try {
    return await fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('Archive #30: no Caddyfile proxies attacker-controlled XTransformPort query parameters', () => {
  for (const file of ['Caddyfile', 'Caddyfile.production']) {
    const src = read(file)
    assert.doesNotMatch(src, /XTransformPort/i, `${file} must not contain XTransformPort`)
    assert.doesNotMatch(src, /reverse_proxy\s+[^#\n]*\{query\./i, `${file} must not proxy dynamic query parameters`)
    assert.match(src, /\/socket\.io\*/, `${file} must route /socket.io* explicitly`)
  }
})

test('Web Push SSRF / DNS-rebinding: createPinnedHttpsAgent pins validated public IPs and rejects mismatches/private IPs', async () => {
  assert.throws(
    () => createPinnedHttpsAgent('push.example.com', ['127.0.0.1', '169.254.169.254', '::1']),
    /Cannot create pinned HTTPS agent/,
  )

  const agent = createPinnedHttpsAgent('push.example.com', ['93.184.216.34'])
  try {
    const lookup = (agent.options as { lookup?: (...args: any[]) => void }).lookup
    assert.equal(typeof lookup, 'function')

    // Matching hostname returns the pinned public IP
    const okResult = await new Promise<{ addr: string; fam: number }>((resolve, reject) => {
      lookup!('push.example.com', {}, (err: Error | null, addr: string, fam: number) => {
        if (err) reject(err)
        else resolve({ addr, fam })
      })
    })
    assert.equal(okResult.addr, '93.184.216.34')
    assert.equal(okResult.fam, 4)

    // Unexpected hostname is refused (blocks redirect/rebinding to another host)
    await assert.rejects(
      new Promise((resolve, reject) => {
        lookup!('metadata.google.internal', {}, (err: Error | null, addr: string) => {
          if (err) reject(err)
          else resolve(addr)
        })
      }),
      /unexpected host/i,
    )
  } finally {
    agent.destroy()
  }

  // Verify src/lib/push.ts uses the pinned agent and destroys it in finally
  const pushSrc = read('src/lib/push.ts')
  assert.match(pushSrc, /createPinnedHttpsAgent\(check\.url\.hostname,\s*check\.resolvedAddresses\)/)
  assert.match(pushSrc, /agent:\s*pinnedAgent/)
  assert.match(pushSrc, /pinnedAgent\?\.destroy\(\)/)
})

test('File downloads stream from disk via createReadStream + validateUploadHeader without full-file readFile()', () => {
  const routeSrc = read('src/app/api/files/[id]/route.ts')
  assert.match(routeSrc, /createReadStream\(/)
  assert.match(routeSrc, /validateUploadHeader\(/)
  assert.match(routeSrc, /export async function HEAD\(/)
  assert.match(routeSrc, /export async function GET\(/)
  assert.doesNotMatch(routeSrc, /\breadFile\s*\(/, 'download route must not buffer entire files via readFile()')
  assert.match(routeSrc, /req\.signal/, 'stream must abort cleanly when client disconnects')

  // Unit check validateUploadHeader with bounded header + total size bounds
  const pdfHead = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n')
  const ok = validateUploadHeader(pdfHead, 'report.pdf', 'application/pdf', 10 * 1024 * 1024)
  assert.equal(ok.ok, true)
  const tooBig = validateUploadHeader(pdfHead, 'report.pdf', 'application/pdf', 60 * 1024 * 1024)
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.status, 413)
  const spoofed = validateUploadHeader(Buffer.from('<html>alert</html>'), 'report.pdf', 'application/pdf', 100)
  assert.equal(spoofed.ok, false)
  assert.equal(spoofed.status, 415)
})

test('Phase A: aiChat routes through ai-gateway, blocks cloud endpoints for private data unless opted in, and supports explicit fallback only', async () => {
  await withCleanAiEnv(async () => {
    process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1'
    process.env.OPENAI_API_KEY = 'sk-test-only'
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud-ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      // Private dataClass must NOT hit external https://api.openai.com/v1 without opt-in
      await assert.rejects(
        aiChat([{ role: 'user', content: 'private note' }]),
        (e: unknown) => e instanceof AIProviderError,
      )
      assert.equal(calls, 0, 'external cloud provider must not be called for private content without opt-in')

      // Opt-in enables external routing and reports localFirst: false
      process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT = 'true'
      const res = await aiChatWithMetadata([{ role: 'user', content: 'private note' }])
      assert.equal(res.content, 'cloud-ok')
      assert.equal(res.provider, 'openai-compatible')
      assert.equal(res.localFirst, false)
      assert.equal(calls, 1)

      // Local-first preference with explicit fallback when local fails
      delete process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT
      process.env.OLLAMA_URL = 'http://127.0.0.1:11434'
      process.env.LITELLM_URL = 'http://127.0.0.1:4000'
      const hitUrls: string[] = []
      globalThis.fetch = (async (input: any) => {
        const u = String(input)
        hitUrls.push(u)
        if (u.includes('11434')) return new Response('down', { status: 503 })
        return new Response(JSON.stringify({ choices: [{ message: { content: 'litellm-fallback' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch

      const fb = await aiChatWithMetadata([{ role: 'user', content: 'hi' }], undefined, {
        allowedProviderIds: ['ollama', 'litellm'],
        allowFallback: true,
      })
      assert.equal(fb.content, 'litellm-fallback')
      assert.equal(fb.provider, 'litellm')
      assert.equal(hitUrls.length, 2)
      assert.ok(hitUrls[0].includes('11434'))
      assert.ok(hitUrls[1].includes('4000'))
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

test('Phase B: jara-responder enforces ai-identity authorization and embeds explicit AI disclosure', () => {
  const responderSrc = read('src/lib/jara-responder.ts')
  assert.match(responderSrc, /from '@\/lib\/ai-identity'/)
  assert.match(responderSrc, /authorizeAI\(readScope,\s*actionCtx\)/)
  assert.match(responderSrc, /authorizeAI\('send-messages',\s*actionCtx\)/)
  assert.match(responderSrc, /aiChatWithMetadata\(/)

  const identity = buildJaraRuntimeIdentity('personal', 'active', 'ollama', 'llama3.2')
  const pub = publicAIIdentity(identity)
  assert.equal(pub.isAI, true)
  assert.equal(pub.displayName, 'Jara')
  assert.match(pub.disclosure, /AI/i)
})

test('PR #27 review closures: Caddyfile port alignment, WS token reconnect refresh, recoverable scheduled claims, TRUST_PROXY clientIp, SQLite quiesce guard', async () => {
  // 1. Caddyfile.production default APP_UPSTREAM matches ecosystem.config.cjs / .env.example (:3000)
  const caddyProd = read('Caddyfile.production')
  assert.match(caddyProd, /\{\$APP_UPSTREAM:127\.0\.0\.1:3000\}/)
  assert.doesNotMatch(caddyProd, /127\.0\.0\.1:3012/)

  // 2. Socket.IO client refreshes short-lived WS token dynamically on reconnect
  const socketClient = read('src/lib/socket.ts')
  assert.match(socketClient, /auth:\s*\(cb\)\s*=>/)
  assert.match(socketClient, /\/api\/auth\/ws-token/)

  // 3. Scheduled-message claims transition through crash-recoverable DELIVERING state
  const socketServer = read('socket-server.js')
  assert.match(socketServer, /status:\s*'DELIVERING'/)
  assert.match(socketServer, /staleClaimCutoff/)

  // 4. clientIp ignores spoofed X-Forwarded-For unless TRUST_PROXY=true
  const { clientIp } = await import('../../src/lib/auth')
  const prevTrust = process.env.TRUST_PROXY
  try {
    delete process.env.TRUST_PROXY
    const spoofedReq = new Request('http://localhost/api/auth/register', {
      headers: { 'x-forwarded-for': '203.0.113.1, 198.51.100.9' },
    })
    assert.equal(clientIp(spoofedReq), 'direct')

    process.env.TRUST_PROXY = 'true'
    assert.equal(clientIp(spoofedReq), '198.51.100.9', 'when trusted, use right-most proxy-appended IP, not left-most client header')
    const realIpReq = new Request('http://localhost/api/auth/register', {
      headers: { 'x-real-ip': '192.0.2.55', 'x-forwarded-for': '203.0.113.1' },
    })
    assert.equal(clientIp(realIpReq), '192.0.2.55')
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY
    else process.env.TRUST_PROXY = prevTrust
  }

  // 5. restore.sh guards against overwriting a live open SQLite DB
  const restoreSh = read('scripts/restore.sh')
  assert.match(restoreSh, /fuser|lsof/)
  assert.match(restoreSh, /SQLite database is currently open/)
})

