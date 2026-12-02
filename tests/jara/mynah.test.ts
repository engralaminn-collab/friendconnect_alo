import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MYNAH_TICKET_TTL_SECONDS,
  getJaraMynahCapability,
  getJaraMynahConfig,
  getJaraMynahPublicConfig,
  mintJaraMynahTicket,
  normalizeMynahEndpoint,
  shouldSuppressJaraTts,
  verifyJaraMynahTicket,
} from '../../src/lib/jara-mynah'

const MYNAH_ENV_KEYS = [
  'JARA_AVATAR_PROVIDER',
  'JARA_MYNAH_ENDPOINT',
  'JARA_MYNAH_CHANNEL',
  'JARA_MYNAH_TOKEN',
  'JARA_MYNAH_TOKEN_SECRET',
  'JARA_MYNAH_AUDIO',
  'JARA_MYNAH_ALLOW_VISITOR_MIC',
  'JARA_MYNAH_CHROMA_KEY',
  'JARA_MYNAH_CHROMA_SIMILARITY',
  'JARA_MYNAH_CHROMA_SMOOTHNESS',
  'JARA_MYNAH_CHROMA_SPILL',
  'JARA_MYNAH_BACKGROUND_URL',
] as const

function withEnv(t: test.TestContext, values: Partial<Record<(typeof MYNAH_ENV_KEYS)[number], string>>) {
  const previous = new Map<string, string | undefined>()
  for (const key of MYNAH_ENV_KEYS) {
    previous.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value
  }
  t.after(() => {
    for (const key of MYNAH_ENV_KEYS) {
      const prev = previous.get(key)
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  })
}

test('Mynah is off by default and production behaviour is unchanged', (t) => {
  withEnv(t, {})
  const cfg = getJaraMynahConfig()
  assert.equal(cfg.provider, 'local')
  assert.equal(cfg.audio, 'jara')
  assert.equal(cfg.allowVisitorMic, false)
  assert.equal(cfg.chroma.keyColor, '#00b140')
  assert.equal(cfg.chroma.similarity, 0.1)
  assert.equal(cfg.chroma.smoothness, 0.08)
  assert.equal(cfg.chroma.spill, 1)

  const pub = getJaraMynahPublicConfig(cfg)
  assert.equal(pub.enabled, false)
  assert.match(String(pub.reason), /built-in 3D avatar/)

  const cap = getJaraMynahCapability(cfg)
  assert.equal(cap.configured, false)
  assert.equal(cap.jaraTtsSuppressed, false)
  // Local TTS must never be silenced by a disabled provider.
  assert.equal(shouldSuppressJaraTts(cfg), false)
})

test('Mynah enables only with a reachable endpoint, a channel and a credential', (t) => {
  withEnv(t, {
    JARA_AVATAR_PROVIDER: 'mynah',
    JARA_MYNAH_ENDPOINT: 'https://avatar.example.com/',
  })
  const noChannel = getJaraMynahPublicConfig()
  assert.equal(noChannel.enabled, false)
  assert.match(String(noChannel.reason), /JARA_MYNAH_CHANNEL/)

  process.env.JARA_MYNAH_CHANNEL = 'support-desk'
  const noToken = getJaraMynahPublicConfig()
  assert.equal(noToken.enabled, false)
  assert.match(String(noToken.reason), /JARA_MYNAH_TOKEN/)

  process.env.JARA_MYNAH_TOKEN = 'channel-secret-value'
  const ready = getJaraMynahPublicConfig()
  assert.equal(ready.enabled, true)
  assert.equal(ready.endpoint, 'https://avatar.example.com')
  assert.equal(ready.slug, 'support-desk')
  assert.equal(ready.hasToken, true)
  assert.equal(ready.useSessionTicket, false)
  // The token itself is never part of the browser projection.
  assert.equal(JSON.stringify(ready).includes('channel-secret-value'), false)
})

test('audio ownership: mynah mode suppresses Jara TTS, jara mode does not', (t) => {
  withEnv(t, {
    JARA_AVATAR_PROVIDER: 'mynah',
    JARA_MYNAH_ENDPOINT: 'http://127.0.0.1:8443',
    JARA_MYNAH_CHANNEL: 'desk',
    JARA_MYNAH_TOKEN: 'shared-token',
    JARA_MYNAH_AUDIO: 'mynah',
  })
  const cap = getJaraMynahCapability()
  assert.equal(cap.configured, true)
  assert.equal(cap.mynahOwnsSpeech, true)
  assert.equal(shouldSuppressJaraTts(), true)

  process.env.JARA_MYNAH_AUDIO = 'jara'
  const jaraVoice = getJaraMynahCapability()
  assert.equal(jaraVoice.configured, true)
  assert.equal(jaraVoice.mynahOwnsSpeech, false)
  assert.equal(shouldSuppressJaraTts(), false)

  // Turning Mynah off must restore Jara's voice even if audio=mynah is stale.
  process.env.JARA_MYNAH_AUDIO = 'mynah'
  process.env.JARA_AVATAR_PROVIDER = 'local'
  assert.equal(shouldSuppressJaraTts(), false)
})

test('chroma settings are clamped and key colour is validated', (t) => {
  withEnv(t, {
    JARA_MYNAH_CHROMA_KEY: 'not-a-colour',
    JARA_MYNAH_CHROMA_SIMILARITY: '12',
    JARA_MYNAH_CHROMA_SMOOTHNESS: '0',
    JARA_MYNAH_CHROMA_SPILL: '-4',
  })
  const cfg = getJaraMynahConfig()
  assert.equal(cfg.chroma.keyColor, '#00b140')
  assert.equal(cfg.chroma.similarity, 0.9)
  assert.equal(cfg.chroma.smoothness, 0.001)
  assert.equal(cfg.chroma.spill, 0)

  process.env.JARA_MYNAH_CHROMA_KEY = '#0A1B2C'
  assert.equal(getJaraMynahConfig().chroma.keyColor, '#0a1b2c')
})

test('endpoint normalisation rejects non-http(s) and credentials', () => {
  assert.equal(normalizeMynahEndpoint('').reason !== null, true)
  assert.equal(normalizeMynahEndpoint('ftp://example.com').reason !== null, true)
  assert.equal(normalizeMynahEndpoint('https://user:pass@example.com').reason !== null, true)
  assert.equal(normalizeMynahEndpoint('not a url').reason !== null, true)

  const ok = normalizeMynahEndpoint('http://10.0.0.5:8443///')
  assert.equal(ok.reason, null)
  assert.equal(ok.endpoint, 'http://10.0.0.5:8443')
})

test('session tickets are user-bound, expiring and tamper-evident', (t) => {
  withEnv(t, { JARA_MYNAH_TOKEN_SECRET: 'unit-test-ticket-secret' })
  const minted = mintJaraMynahTicket('user-1')
  assert.ok(minted)
  assert.equal(minted.ticket.includes('unit-test-ticket-secret'), false)
  assert.equal(verifyJaraMynahTicket(minted.ticket, 'user-1'), true)

  // A ticket is not transferable between users.
  assert.equal(verifyJaraMynahTicket(minted.ticket, 'user-2'), false)

  // Tampering with the signature or payload is rejected.
  const [body, sig] = minted.ticket.split('.')
  assert.equal(verifyJaraMynahTicket(`${body}.${sig.slice(0, -2)}aa`, 'user-1'), false)
  assert.equal(verifyJaraMynahTicket('garbage', 'user-1'), false)

  // An already-expired ticket is rejected.
  const expiredAt = Math.floor(Date.now() / 1000) - 5
  const expiredPayload = `user-1.${expiredAt}`
  const crypto = require('node:crypto') as typeof import('node:crypto')
  const expiredBody = Buffer.from(expiredPayload, 'utf8').toString('base64url')
  const expiredSig = crypto.createHmac('sha256', 'unit-test-ticket-secret').update(expiredPayload, 'utf8').digest('base64url')
  assert.equal(verifyJaraMynahTicket(`${expiredBody}.${expiredSig}`, 'user-1'), false)

  // No secret configured → no ticket can be minted.
  delete process.env.JARA_MYNAH_TOKEN_SECRET
  delete process.env.NEXTAUTH_SECRET
  assert.equal(mintJaraMynahTicket('user-1'), null)
  assert.equal(verifyJaraMynahTicket(minted.ticket, 'user-1'), false)
})

test('ticket ttl is short by design', () => {
  assert.ok(MYNAH_TICKET_TTL_SECONDS <= 300, 'tickets must be short-lived')
})
