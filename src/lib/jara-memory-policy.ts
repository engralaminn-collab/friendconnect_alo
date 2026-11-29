/**
 * Explicit consent-gated JaraMemory policy manager.
 *
 * Design invariants:
 *   - Persistent private memory is NEVER silently enabled.
 *   - Every user must explicitly grant `consentType: 'jara_memory'` in
 *     `JaraConsentRecord` before any memory can be saved or retrieved.
 *   - Every stored memory records purpose, retention window (default 30d, max 365d),
 *     and expiry timestamp; expired entries are ignored and purged on read.
 *   - Users can inspect all their memories, delete any single memory, or revoke
 *     consent (optionally purging all memories immediately).
 */

import { db } from './db'

const MEMORY_CONSENT_TYPE = 'jara_memory'
const DEFAULT_RETENTION_DAYS = 30
const MAX_RETENTION_DAYS = 365

export interface ConsentedMemoryEntry {
  id: string
  key: string
  value: string
  purpose: string
  retentionDays: number
  expiresAt: string
  createdAt: string
  updatedAt: string
}

export interface MemoryConsentState {
  granted: boolean
  grantedAt: string | null
  revokedAt: string | null
  retentionDays: number
}

function parseEnvelope(raw: string): { value: string; purpose: string; retentionDays: number; expiresAt: string } {
  try {
    const obj = JSON.parse(raw)
    if (obj && obj.v === 1 && typeof obj.value === 'string') {
      return {
        value: obj.value,
        purpose: String(obj.purpose || 'user-preference'),
        retentionDays: Number(obj.retentionDays || DEFAULT_RETENTION_DAYS),
        expiresAt: String(obj.expiresAt || new Date(Date.now() + DEFAULT_RETENTION_DAYS * 86_400_000).toISOString()),
      }
    }
  } catch {}
  return {
    value: raw,
    purpose: 'legacy',
    retentionDays: DEFAULT_RETENTION_DAYS,
    expiresAt: new Date(Date.now() + DEFAULT_RETENTION_DAYS * 86_400_000).toISOString(),
  }
}

export async function getMemoryConsentState(userId: string, database: any = db): Promise<MemoryConsentState> {
  const latest = await database.jaraConsentRecord.findFirst({
    where: { subjectType: 'user', subjectId: userId, consentType: MEMORY_CONSENT_TYPE },
    orderBy: { createdAt: 'desc' },
  })
  if (!latest || latest.status !== 'granted') {
    return {
      granted: false,
      grantedAt: latest?.grantedAt ? new Date(latest.grantedAt).toISOString() : null,
      revokedAt: latest?.revokedAt ? new Date(latest.revokedAt).toISOString() : null,
      retentionDays: DEFAULT_RETENTION_DAYS,
    }
  }
  let retentionDays = DEFAULT_RETENTION_DAYS
  try {
    const details = latest.details ? JSON.parse(latest.details) : {}
    if (Number.isFinite(details.retentionDays)) {
      retentionDays = Math.min(Math.max(Number(details.retentionDays), 1), MAX_RETENTION_DAYS)
    }
  } catch {}
  return {
    granted: true,
    grantedAt: latest.grantedAt ? new Date(latest.grantedAt).toISOString() : null,
    revokedAt: null,
    retentionDays,
  }
}

export async function setMemoryConsent(
  params: { userId: string; granted: boolean; retentionDays?: number; purgeOnRevoke?: boolean },
  database: any = db,
): Promise<{ consent: MemoryConsentState; purgedCount: number }> {
  const retentionDays = Math.min(Math.max(Number(params.retentionDays || DEFAULT_RETENTION_DAYS), 1), MAX_RETENTION_DAYS)
  const now = new Date()
  await database.jaraConsentRecord.create({
    data: {
      subjectType: 'user',
      subjectId: params.userId,
      consentType: MEMORY_CONSENT_TYPE,
      status: params.granted ? 'granted' : 'revoked',
      source: 'api',
      details: JSON.stringify({ retentionDays }),
      grantedAt: params.granted ? now : null,
      revokedAt: params.granted ? null : now,
      recordedBy: params.userId,
    },
  })

  let purgedCount = 0
  if (!params.granted && params.purgeOnRevoke) {
    const res = await database.jaraMemory.deleteMany({ where: { userId: params.userId } })
    purgedCount = res?.count || 0
  }

  return {
    consent: await getMemoryConsentState(params.userId, database),
    purgedCount,
  }
}

export async function saveConsentedMemory(
  params: { userId: string; key: string; value: string; purpose: string; retentionDays?: number },
  database: any = db,
): Promise<ConsentedMemoryEntry> {
  const consent = await getMemoryConsentState(params.userId, database)
  if (!consent.granted) {
    throw Object.assign(
      new Error('Jara private memory is disabled until you explicitly grant memory consent'),
      { status: 403 },
    )
  }

  const key = params.key.trim().slice(0, 120)
  const value = params.value.trim().slice(0, 2000)
  const purpose = (params.purpose || 'user-preference').trim().slice(0, 120)
  if (!key || !value) throw Object.assign(new Error('key and value are required'), { status: 400 })

  const retentionDays = Math.min(Math.max(Number(params.retentionDays || consent.retentionDays), 1), MAX_RETENTION_DAYS)
  const expiresAt = new Date(Date.now() + retentionDays * 86_400_000).toISOString()
  const serialized = JSON.stringify({ v: 1, value, purpose, retentionDays, expiresAt })

  const existing = await database.jaraMemory.findUnique({
    where: { userId_key: { userId: params.userId, key } },
  })
  const row = existing
    ? await database.jaraMemory.update({
        where: { id: existing.id },
        data: { value: serialized },
      })
    : await database.jaraMemory.create({
        data: { userId: params.userId, key, value: serialized },
      })

  return {
    id: row.id,
    key: row.key,
    value,
    purpose,
    retentionDays,
    expiresAt,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}

export async function listUserMemories(
  userId: string,
  database: any = db,
): Promise<{ consent: MemoryConsentState; memories: ConsentedMemoryEntry[] }> {
  const consent = await getMemoryConsentState(userId, database)
  if (!consent.granted) {
    return { consent, memories: [] }
  }
  const rows = await database.jaraMemory.findMany({
    where: { userId },
    orderBy: { updatedAt: 'desc' },
    take: 200,
  })
  const now = Date.now()
  const active: ConsentedMemoryEntry[] = []
  const expiredIds: string[] = []
  for (const row of rows) {
    const env = parseEnvelope(row.value)
    if (new Date(env.expiresAt).getTime() <= now) {
      expiredIds.push(row.id)
      continue
    }
    active.push({
      id: row.id,
      key: row.key,
      value: env.value,
      purpose: env.purpose,
      retentionDays: env.retentionDays,
      expiresAt: env.expiresAt,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    })
  }
  if (expiredIds.length > 0) {
    await database.jaraMemory.deleteMany({ where: { id: { in: expiredIds } } }).catch(() => {})
  }
  return { consent, memories: active }
}

export async function deleteUserMemory(
  userId: string,
  keyOrId: string,
  database: any = db,
): Promise<{ deleted: number }> {
  const res = await database.jaraMemory.deleteMany({
    where: {
      userId,
      OR: [{ id: keyOrId }, { key: keyOrId }],
    },
  })
  return { deleted: res?.count || 0 }
}
