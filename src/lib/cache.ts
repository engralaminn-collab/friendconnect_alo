import crypto from 'node:crypto'
import { logger } from '@/lib/logger'

export interface CacheProvider {
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>
  del(key: string): Promise<void>
  incr(key: string, ttlSeconds?: number): Promise<number>
  /**
   * Atomically set key only if it does not already exist (Redis `SET key val NX EX ttl`).
   * Returns true if acquired, false if already held.
   */
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>
  /**
   * Token-safe lock release: deletes `key` ONLY if its stored value equals `token`.
   * Prevents releasing another instance's lock after expiry.
   */
  releaseLock(key: string, token: string): Promise<boolean>
  /** Release connections. Optional: the in-process cache has nothing to close. */
  close?(): Promise<void>
}

export const MEMORY_CACHE_MAX_ENTRIES = 10_000

export class MemoryCache implements CacheProvider {
  private store = new Map<string, { value: unknown; expires: number | null }>()
  private maxEntries: number

  constructor(maxEntries = MEMORY_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(64, maxEntries)
  }

  private pruneIfNeeded(now = Date.now()): void {
    if (this.store.size < this.maxEntries) return
    // First evict expired entries
    for (const [k, entry] of this.store) {
      if (entry.expires !== null && now > entry.expires) {
        this.store.delete(k)
      }
    }
    // If still at/above cap, evict oldest entries (Map preserves insertion order)
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey === undefined) break
      this.store.delete(oldestKey)
    }
  }

  size(): number {
    return this.store.size
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key)
    if (!entry) return null
    if (entry.expires !== null && Date.now() > entry.expires) {
      this.store.delete(key)
      return null
    }
    return entry.value as T
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const now = Date.now()
    if (!this.store.has(key)) this.pruneIfNeeded(now)
    this.store.set(key, { value, expires: ttlSeconds ? now + ttlSeconds * 1000 : null })
  }

  async del(key: string): Promise<void> {
    this.store.delete(key)
  }

  /**
   * Fixed-window increment matching Redis `INCR` + `EXPIRE` on count === 1:
   * incrementing an active counter preserves its original expiry timestamp
   * instead of sliding the window forever.
   */
  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const now = Date.now()
    const existing = this.store.get(key)
    if (existing && (existing.expires === null || now <= existing.expires)) {
      const next = (typeof existing.value === 'number' ? existing.value : 0) + 1
      existing.value = next
      return next
    }
    if (existing) this.store.delete(key)
    this.pruneIfNeeded(now)
    const expires = ttlSeconds ? now + ttlSeconds * 1000 : null
    this.store.set(key, { value: 1, expires })
    return 1
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now()
    const existing = this.store.get(key)
    if (existing && (existing.expires === null || now <= existing.expires)) {
      return false
    }
    if (existing) this.store.delete(key)
    this.pruneIfNeeded(now)
    this.store.set(key, { value, expires: ttlSeconds > 0 ? now + ttlSeconds * 1000 : null })
    return true
  }

  async releaseLock(key: string, token: string): Promise<boolean> {
    const existing = this.store.get(key)
    if (!existing || existing.value !== token) return false
    this.store.delete(key)
    return true
  }
}

const RELEASE_LOCK_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end'

// Atomic fixed-window INCR + EXPIRE that also self-heals keys missing a TTL (TTL == -1).
const INCR_EXPIRE_LUA =
  'local c = redis.call("INCR", KEYS[1]) if c == 1 or redis.call("TTL", KEYS[1]) == -1 then redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1])) end return c'

class RedisCache implements CacheProvider {
  private client: {
    status?: string
    get: (k: string) => Promise<string | null>
    set: (...args: unknown[]) => Promise<unknown>
    del: (k: string) => Promise<unknown>
    incr: (k: string) => Promise<number>
    expire: (k: string, s: number) => Promise<unknown>
    eval: (script: string, numKeys: number, ...args: unknown[]) => Promise<unknown>
    on: (ev: string, cb: (...args: any[]) => void) => void
    once?: (ev: string, cb: (...args: any[]) => void) => void
    off?: (ev: string, cb: (...args: any[]) => void) => void
  }
  private initialConnectPromise: Promise<void> | null = null

  constructor(url: string) {
    const Redis = require('ioredis')
    this.client = new Redis(url, {
      retryStrategy: (times: number) => Math.min(times * 500, 2000),
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      commandTimeout: 2000,
    })
    let lastLoggedAt = 0
    this.client.on('error', (err: Error) => {
      const now = Date.now()
      if (now - lastLoggedAt > 60_000) {
        lastLoggedAt = now
        logger.warn('redis error', { error: err.message })
      }
    })
    this.client.on('connect', () => logger.info('redis connected'))
    this.client.on('end', () => logger.warn('redis connection closed'))

    // Wait briefly for the very first TCP handshake so cold-start callers do not
    // fail with "enableOfflineQueue is false" before Redis is ready, while still
    // rejecting immediately on ECONNREFUSED/error during a real outage.
    this.initialConnectPromise = new Promise<void>((resolve, reject) => {
      if (this.client.status === 'ready') {
        resolve()
        return
      }
      const onReady = () => {
        cleanup()
        resolve()
      }
      const onErr = (err: Error) => {
        cleanup()
        reject(err || new Error('redis initial connect failed'))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('redis initial connect timed out'))
      }, 1500)
      timer.unref?.()
      const cleanup = () => {
        clearTimeout(timer)
        this.client.off?.('ready', onReady)
        this.client.off?.('error', onErr)
      }
      this.client.once?.('ready', onReady)
      this.client.once?.('error', onErr)
    })
    // Prevent unhandled rejection if initial connect fails before first command
    this.initialConnectPromise.catch(() => {})
  }

  private async ensureReady(): Promise<void> {
    if (this.client.status === 'ready') return
    if (this.initialConnectPromise) {
      const p = this.initialConnectPromise
      this.initialConnectPromise = null
      await p
    }
  }

  async get<T>(key: string): Promise<T | null> {
    await this.ensureReady()
    const val = await this.client.get(key)
    return val ? (JSON.parse(val) as T) : null
  }
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.ensureReady()
    const val = JSON.stringify(value)
    if (ttlSeconds) await this.client.set(key, val, 'EX', ttlSeconds)
    else await this.client.set(key, val)
  }
  async del(key: string): Promise<void> {
    await this.ensureReady()
    await this.client.del(key)
  }
  async incr(key: string, ttlSeconds?: number): Promise<number> {
    await this.ensureReady()
    if (ttlSeconds && ttlSeconds > 0) {
      const res = await this.client.eval(INCR_EXPIRE_LUA, 1, key, Math.max(1, Math.ceil(ttlSeconds)))
      return Number(res)
    }
    return this.client.incr(key)
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    await this.ensureReady()
    const res = await this.client.set(key, value, 'EX', Math.max(1, Math.ceil(ttlSeconds)), 'NX')
    return res === 'OK'
  }

  async releaseLock(key: string, token: string): Promise<boolean> {
    await this.ensureReady()
    const res = await this.client.eval(RELEASE_LOCK_LUA, 1, key, token)
    return Number(res) === 1
  }

  async close(): Promise<void> {
    const client = this.client as unknown as { quit?: () => Promise<unknown>; disconnect?: () => void }
    try {
      await client.quit?.()
    } catch {
      client.disconnect?.()
    }
  }
}

/** Upper bound on any single Redis round-trip in the auth/rate-limit path. */
const REDIS_OPERATION_TIMEOUT_MS = 2000

let _cache: CacheProvider | null = null

class ResilientCache implements CacheProvider {
  private primary: RedisCache | null
  private local = new MemoryCache()
  private redisHealthy: boolean
  private lastErrorAt = 0

  constructor(redisUrl: string | null) {
    this.primary = redisUrl ? new RedisCache(redisUrl) : null
    this.redisHealthy = Boolean(this.primary)
  }

  private noteFailure(operation: string, error: unknown) {
    this.redisHealthy = false
    const now = Date.now()
    if (now - this.lastErrorAt > 30_000) {
      this.lastErrorAt = now
      logger.error('redis unavailable; using in-process cache', {
        operation,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private noteSuccess() {
    if (!this.redisHealthy && this.primary) {
      this.redisHealthy = true
      logger.info('redis recovered')
    }
  }

  private async attempt<T>(
    operation: string,
    run: (cache: RedisCache) => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    if (!this.primary) return fallback()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        run(this.primary),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('redis operation timed out')), REDIS_OPERATION_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      this.noteSuccess()
      return result
    } catch (error) {
      this.noteFailure(operation, error)
      return fallback()
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async get<T>(key: string): Promise<T | null> {
    return this.attempt('get', (cache) => cache.get<T>(key), () => this.local.get<T>(key))
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.local.set(key, value, ttlSeconds)
    return this.attempt('set', (cache) => cache.set(key, value, ttlSeconds), async () => undefined)
  }

  async del(key: string): Promise<void> {
    await this.local.del(key)
    return this.attempt('del', (cache) => cache.del(key), async () => undefined)
  }

  async close(): Promise<void> {
    await this.primary?.close()
    this.primary = null
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const localCount = await this.local.incr(key, ttlSeconds)
    if (!this.primary) return localCount
    return this.attempt(
      'incr',
      async (cache) => {
        const remote = await cache.incr(key, ttlSeconds)
        return Math.max(remote, localCount)
      },
      async () => localCount,
    )
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (!this.primary) return this.local.setNx(key, value, ttlSeconds)
    return this.attempt(
      'setNx',
      (cache) => cache.setNx(key, value, ttlSeconds),
      async () => {
        if (process.env.REDIS_OUTAGE_POLICY === 'fail-closed') {
          throw new Error('Redis unavailable under REDIS_OUTAGE_POLICY=fail-closed')
        }
        return this.local.setNx(key, value, ttlSeconds)
      },
    )
  }

  async releaseLock(key: string, token: string): Promise<boolean> {
    if (!this.primary) return this.local.releaseLock(key, token)
    // Best-effort local bookkeeping as well: a lock may have been taken via the
    // local fallback while Redis was down and Redis may be back by release time.
    const localReleased = await this.local.releaseLock(key, token)
    const remote = await this.attempt(
      'releaseLock',
      (cache) => cache.releaseLock(key, token),
      async () => false,
    )
    return remote || localReleased
  }

  isRedisHealthy(): boolean {
    return this.redisHealthy
  }
}

export function getRedisHealth(): {
  configured: boolean
  healthy: boolean
  mode: 'redis' | 'memory-fallback' | 'memory-only'
  outagePolicy: 'fallback-local' | 'fail-closed'
} {
  const configured = Boolean(process.env.REDIS_URL)
  const outagePolicy = process.env.REDIS_OUTAGE_POLICY === 'fail-closed' ? 'fail-closed' : 'fallback-local'
  if (!configured) return { configured: false, healthy: false, mode: 'memory-only', outagePolicy }
  const cache = getCache()
  const healthy = cache instanceof ResilientCache ? cache.isRedisHealthy() : false
  return { configured: true, healthy, mode: healthy ? 'redis' : 'memory-fallback', outagePolicy }
}

/**
 * Cross-instance distributed mutex backed by Redis `SET NX EX` + Lua token release
 * (falls back to atomic in-process MemoryCache lock in single-node deployments).
 */
export async function withDistributedLock<T>(
  key: string,
  ttlSeconds: number,
  work: () => Promise<T>,
  opts: { waitMs?: number; retryDelayMs?: number; requireRedis?: boolean } = {},
): Promise<T> {
  // An in-process fallback is fine for rate limiting, but never for a lease
  // protecting a cross-instance media publisher. Use a dedicated Redis client
  // so ResilientCache cannot silently downgrade a security-critical lock.
  if (opts.requireRedis && !process.env.REDIS_URL) throw new Error('Distributed Redis lock required')
  const cache = opts.requireRedis ? new RedisCache(process.env.REDIS_URL!) : getCache()
  try {
    return await runLocked(cache, key, ttlSeconds, work, opts)
  } finally {
    if (opts.requireRedis) await cache.close?.()
  }
}

async function runLocked<T>(
  cache: CacheProvider,
  key: string,
  ttlSeconds: number,
  work: () => Promise<T>,
  opts: { waitMs?: number; retryDelayMs?: number },
): Promise<T> {
  const token = crypto.randomBytes(12).toString('hex')
  const waitMs = Math.max(0, opts.waitMs ?? 5000)
  const retryDelayMs = Math.max(10, opts.retryDelayMs ?? 25)
  const deadline = Date.now() + waitMs

  let acquired = false
  while (!acquired) {
    acquired = await cache.setNx(key, token, ttlSeconds)
    if (acquired) break
    if (Date.now() >= deadline) {
      throw new Error(`Distributed lock timeout for ${key}`)
    }
    await new Promise((r) => setTimeout(r, retryDelayMs))
  }

  try {
    return await work()
  } finally {
    await cache.releaseLock(key, token).catch(() => {})
  }
}

export function getCache(): CacheProvider {
  if (_cache) return _cache
  const redisUrl = process.env.REDIS_URL
  if (redisUrl) {
    try {
      _cache = new ResilientCache(redisUrl)
      logger.info('cache provider: redis (in-process fallback armed)')
    } catch (e: unknown) {
      const err = e as Error
      logger.warn('redis init failed, using in-process cache', { error: err?.message })
      _cache = new MemoryCache()
    }
  } else {
    _cache = new MemoryCache()
    logger.info('cache provider: memory (single-process)')
  }
  return _cache
}

export function isRedisAvailable(): boolean {
  return !!process.env.REDIS_URL
}

export async function closeCache(): Promise<void> {
  const cache = _cache
  _cache = null
  await cache?.close?.()
}

export async function rateLimit(
  key: string,
  maxRequests: number,
  windowSeconds: number
): Promise<{ allowed: boolean; remaining: number }> {
  const cache = getCache()
  const count = await cache.incr(key, windowSeconds)
  return { allowed: count <= maxRequests, remaining: Math.max(0, maxRequests - count) }
}
