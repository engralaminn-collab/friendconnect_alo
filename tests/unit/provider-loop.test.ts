/**
 * Provider-loop acceptance coverage.
 *
 * Guards the loop-system contract:
 *   - each provider is categorized into its own sector,
 *   - the loop computes weekly vs monthly token cycles,
 *   - when a token expires, the loop automatically opens the next provider
 *     that is handing out tokens (rotation),
 *   - exactly one provider is active per sector,
 *   - the unified endpoint resolve() returns only the active provider's public
 *     metadata and never a raw token,
 *   - discovery agents normalize and deduplicate new providers,
 *   - the agent drives the whole flow like a virtual-office team.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ProviderLoopAgent,
} from '../../src/lib/provider-loop/agent'
import {
  tickSector,
  tickLoop,
  cycleDurationMs,
  orderSectorProviders,
  mergeDiscovered,
} from '../../src/lib/provider-loop/rotation'
import {
  inferSector,
  inferTokenCycle,
  repoToDiscovered,
  deduplicate,
  ingestFromSources,
} from '../../src/lib/provider-loop/discovery'
import {
  ProviderEntry,
  ProviderRuntime,
  Sector,
} from '../../src/lib/provider-loop/types'

const WEEKLY_MS = 7 * 24 * 60 * 60 * 1000
const MONTHLY_MS = 30 * 24 * 60 * 60 * 1000

function makeEntry(over: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    id: 'test/provider',
    name: 'provider',
    fullName: 'test/provider',
    url: 'https://github.com/test/provider',
    source: 'test',
    sector: 'api',
    language: 'TypeScript',
    stars: 100,
    description: 'test',
    license: 'MIT',
    freeTier: true,
    tokenCycle: 'weekly',
    ...over,
  }
}

function runtime(entry: ProviderEntry, now: number): ProviderRuntime {
  return {
    entry,
    active: true,
    grantedAt: now,
    expiresAt: now + cycleDurationMs(entry.tokenCycle),
    rotations: 0,
    lastEvaluatedAt: now,
  }
}

test('cycleDurationMs maps weekly and monthly correctly', () => {
  assert.equal(cycleDurationMs('weekly'), WEEKLY_MS)
  assert.equal(cycleDurationMs('monthly'), MONTHLY_MS)
})

test('orderSectorProviders places weekly providers before monthly, then by stars', () => {
  const entries = [
    makeEntry({ id: 'a', tokenCycle: 'monthly', stars: 5000 }),
    makeEntry({ id: 'b', tokenCycle: 'weekly', stars: 100 }),
    makeEntry({ id: 'c', tokenCycle: 'weekly', stars: 900 }),
    makeEntry({ id: 'd', tokenCycle: 'monthly', stars: 200 }),
  ]
  const ordered = orderSectorProviders(entries).map((e) => e.id)
  assert.deepEqual(ordered, ['c', 'b', 'a', 'd'])
})

test('tickSector grants the first provider when no provider is active', () => {
  const now = Date.now()
  const e = makeEntry({ id: 'p1' })
  const r = runtime(e, now)
  r.active = false
  r.grantedAt = null
  r.expiresAt = null
  const result = tickSector('api', [r], now)
  assert.ok(result.active)
  assert.equal(result.active!.entry.id, 'p1')
  assert.equal(result.rotatedIn.length, 1)
})

test('tickSector rotates to the next provider when the active token expired', () => {
  const now = Date.now()
  const p1 = makeEntry({ id: 'p1', stars: 100 })
  const p2 = makeEntry({ id: 'p2', stars: 50 })
  const r1 = runtime(p1, now - WEEKLY_MS - 1) // expired
  const r2 = { ...runtime(p2, now), active: false, grantedAt: null, expiresAt: null }
  const result = tickSector('api', [r1, r2], now)
  assert.ok(result.active)
  assert.equal(result.active!.entry.id, 'p2')
  assert.equal(result.expired.length, 1)
  assert.equal(result.expired[0].provider.entry.id, 'p1')
  assert.equal(result.rotatedIn[0].provider.entry.id, 'p2')
  assert.equal(result.rotatedIn[0].previous, 'p1')
})

test('tickSector leaves a still-valid active provider untouched', () => {
  const now = Date.now()
  const p1 = makeEntry({ id: 'p1' })
  const r1 = runtime(p1, now - 1000) // still valid
  const result = tickSector('api', [r1], now)
  assert.equal(result.active!.entry.id, 'p1')
  assert.equal(result.rotatedIn.length, 0)
  assert.equal(result.expired.length, 0)
})

test('tickSector keeps exactly one active provider per sector', () => {
  const now = Date.now()
  const p1 = makeEntry({ id: 'p1', stars: 100 })
  const p2 = makeEntry({ id: 'p2', stars: 50 })
  // p1 expired, p2 also active (invalid double-active state)
  const r1 = runtime(p1, now - WEEKLY_MS - 1)
  const r2 = runtime(p2, now)
  const result = tickSector('api', [r1, r2], now)
  const actives = [r1, r2].filter((r) => r.active)
  assert.equal(actives.length, 1)
  assert.equal(actives[0].entry.id, result.active!.entry.id)
})

test('tickSector wraps rotation to the beginning when the tail is exhausted', () => {
  const now = Date.now()
  const p1 = makeEntry({ id: 'p1', stars: 100 })
  const p2 = makeEntry({ id: 'p2', stars: 50 })
  const r1 = runtime(p1, now - WEEKLY_MS - 1) // expired active
  const r2 = { ...runtime(p2, now), active: false, grantedAt: null, expiresAt: null }
  r2.entry.freeTier = false // skip p2
  const r3 = makeEntry({ id: 'p3', stars: 10 })
  const r3r = { ...runtime(r3, now), active: false, grantedAt: null, expiresAt: null }
  const result = tickSector('api', [r1, r2, r3r], now)
  // p2 is not freeTier, so the loop should skip it and grant p3.
  assert.equal(result.active!.entry.id, 'p3')
})

test('tickLoop advances every sector independently', () => {
  const now = Date.now()
  const runtimes: Record<string, ProviderRuntime> = {}
  const p1 = makeEntry({ id: 'api-p1', sector: 'api' })
  const r1 = runtime(p1, now - WEEKLY_MS - 1)
  runtimes['api-p1'] = r1
  const p2 = makeEntry({ id: 'sms-p1', sector: 'sms' })
  const r2 = runtime(p2, now)
  runtimes['sms-p1'] = r2
  const { results } = tickLoop(runtimes, ['api', 'sms'], now)
  assert.equal(results.api.active!.entry.id, 'api-p1')
  assert.equal(results.sms.active!.entry.id, 'sms-p1')
})

test('agent seeds every sector with an active provider on load', () => {
  const agents = makeAgent()
  const state = agents.getState()
  for (const s of ['coding', 'api', 'sms', 'email', 'ai-agents', 'media', 'infra', 'discovery']) {
    assert.ok(state.sectors[s as Sector].active, `sector ${s} should have an active provider`)
  }
})

test('agent resolve returns only public metadata, never a raw token', () => {
  const agents = makeAgent()
  const res = agents.resolve('api')
  assert.equal(res.unifiedEndpoint, 'https://api.alolabs.net')
  assert.equal(res.sector, 'api')
  assert.ok(res.activeProvider)
  assert.equal(res.activeProvider!.fullName, agents.providersForSector('api')[0].fullName)
  // The response must not contain any key/token material: no field named
  // token, secret, apiKey, or api_key, and no bearer-style value.
  const json = JSON.stringify(res)
  assert.ok(!/"(token|secret|apiKey|api_key)"\s*:/i.test(json))
  assert.ok(!/Bearer\s+[A-Za-z0-9]/.test(json))
})

test('agent rotation advances when a sector token expires', () => {
  const agents = makeAgent()
  // Advance 40 days so all monthly tokens expire; weekly tokens too.
  agents.tick(Date.now() + 40 * 24 * 60 * 60 * 1000)
  const state = agents.getState()
  for (const s of ['coding', 'api', 'sms', 'email', 'ai-agents', 'media', 'infra', 'discovery'] as Sector[]) {
    assert.ok(state.sectors[s].active, `sector ${s} should still have an active provider after rotation`)
    assert.ok(state.sectors[s].active!.rotations >= 1, `sector ${s} should have rotated at least once`)
  }
})

test('mergeDiscovered derives an id and flags duplicates', () => {
  const discovered = {
    fullName: 'New/Repo',
    url: 'https://github.com/New/Repo',
    sector: 'api' as Sector,
    language: 'Python',
    stars: 10,
    description: null,
    license: null,
    freeTier: true,
    tokenCycle: 'weekly' as const,
    discoveredAt: Date.now(),
    source: 'github-search',
  }
  const { entry, duplicate } = mergeDiscovered(discovered, [
    { id: 'existing', fullName: 'New/Repo' },
  ])
  assert.equal(duplicate, true)
  assert.equal(entry.id, 'new-repo')
  assert.equal(entry.name, 'Repo')
})

test('inferSector maps provider metadata to the correct sector', () => {
  assert.equal(inferSector('x/mail', 'email infrastructure', []), 'email')
  assert.equal(inferSector('x/whatsapp', 'sms bot', []), 'sms')
  assert.equal(inferSector('x/ide', 'coding editor', []), 'coding')
  assert.equal(inferSector('x/video', 'video generator', []), 'media')
  assert.equal(inferSector('x/agent', 'ai agent harness', []), 'ai-agents')
  assert.equal(inferSector('x/awesome', 'awesome free list', []), 'discovery')
})

test('inferTokenCycle defaults agent/coding to weekly', () => {
  assert.equal(inferTokenCycle('ai-agents', 50), 'weekly')
  assert.equal(inferTokenCycle('coding', 50), 'weekly')
  assert.equal(inferTokenCycle('media', 50000), 'monthly')
})

test('repoToDiscovered normalizes a GitHub repo', () => {
  const d = repoToDiscovered(
    {
      full_name: 'foo/bar',
      html_url: 'https://github.com/foo/bar',
      description: 'a free email tool',
      language: 'Python',
      stargazers_count: 123,
      topics: ['email'],
      license: { spdx_id: 'MIT' },
    },
    'github-search',
  )
  assert.equal(d.fullName, 'foo/bar')
  assert.equal(d.sector, 'email')
  assert.equal(d.stars, 123)
  assert.equal(d.license, 'MIT')
  assert.equal(d.freeTier, true)
})

test('deduplicate removes providers already in the catalog', () => {
  const existing = [makeEntry({ id: 'a', fullName: 'Foo/Bar' })]
  const discovered = [
    {
      fullName: 'Foo/Bar',
      url: 'u1',
      sector: 'api' as Sector,
      language: null,
      stars: 1,
      description: null,
      license: null,
      freeTier: true,
      tokenCycle: 'weekly' as const,
      discoveredAt: Date.now(),
      source: 'x',
    },
    {
      fullName: 'New/One',
      url: 'u2',
      sector: 'api' as Sector,
      language: null,
      stars: 2,
      description: null,
      license: null,
      freeTier: true,
      tokenCycle: 'weekly' as const,
      discoveredAt: Date.now(),
      source: 'x',
    },
  ]
  const fresh = deduplicate(discovered, existing)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].fullName, 'New/One')
})

test('ingestFromSources normalizes manual source entries', () => {
  const list = ingestFromSources([
    {
      fullName: 'manual/repo',
      url: 'https://github.com/manual/repo',
      description: 'a coding tool',
      language: 'Rust',
      stars: 50,
      license: 'MIT',
    },
  ])
  assert.equal(list.length, 1)
  assert.equal(list[0].sector, 'coding')
  assert.equal(list[0].source, 'manual-ingest')
})

function makeAgent(): ProviderLoopAgent {
  const providers: ProviderEntry[] = [
    makeEntry({ id: 'api-1', fullName: 'api/one', sector: 'api', tokenCycle: 'weekly' }),
    makeEntry({ id: 'api-2', fullName: 'api/two', sector: 'api', tokenCycle: 'weekly' }),
    makeEntry({ id: 'sms-1', fullName: 'sms/one', sector: 'sms', tokenCycle: 'weekly' }),
    makeEntry({ id: 'sms-2', fullName: 'sms/two', sector: 'sms', tokenCycle: 'weekly' }),
    makeEntry({ id: 'coding-1', fullName: 'code/one', sector: 'coding', tokenCycle: 'weekly' }),
    makeEntry({ id: 'email-1', fullName: 'mail/one', sector: 'email', tokenCycle: 'weekly' }),
    makeEntry({ id: 'ai-1', fullName: 'ai/one', sector: 'ai-agents', tokenCycle: 'weekly' }),
    makeEntry({ id: 'media-1', fullName: 'media/one', sector: 'media', tokenCycle: 'monthly' }),
    makeEntry({ id: 'infra-1', fullName: 'infra/one', sector: 'infra', tokenCycle: 'monthly' }),
    makeEntry({ id: 'disc-1', fullName: 'disc/one', sector: 'discovery', tokenCycle: 'monthly' }),
  ]
  return new ProviderLoopAgent({
    schemaVersion: 1,
    generatedAt: '2026-12-27',
    unifiedEndpoint: 'https://api.alolabs.net',
    note: 'test',
    sectors: ['coding', 'api', 'sms', 'email', 'ai-agents', 'media', 'infra', 'discovery'],
    providers,
  })
}
