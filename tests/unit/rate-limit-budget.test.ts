/**
 * Regression tests for the shared IP/identifier rate-limit budgeting added in
 * Cycle 1 (finding 1): untrusted-proxy shared bucket is raised, trusted-proxy
 * per-IP buckets keep the base limit, and per-account identifier buckets are
 * stable, non-reversible keys.
 *
 * These lock in the behavior of src/lib/ip-rate-budget.ts and the login /
 * register usage of it. A source-level pin on the login route asserts the
 * per-account credential-stuffing check exists and is checked BEFORE password
 * verification (otherwise the limiter is decorative).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DIRECT_BUCKET_MULTIPLIER,
  DIRECT_SHARED_IP,
  perIdentifierKey,
  scopedIpLimit,
} from '../../src/lib/ip-rate-budget'

test('untrusted (direct) callers share one raised ceiling, not the base limit', () => {
  const b = scopedIpLimit(DIRECT_SHARED_IP, 10, 60)
  assert.equal(b.isSharedFallback, true)
  assert.equal(b.limit, 10 * DIRECT_BUCKET_MULTIPLIER)
  assert.ok(b.limit > 10, 'shared bucket must not equal the per-IP limit (lockout risk)')
  assert.equal(b.bucket, 'untrusted-shared')

  const missing = scopedIpLimit(undefined, 10, 60)
  assert.equal(missing.isSharedFallback, true)
  assert.equal(missing.limit, 10 * DIRECT_BUCKET_MULTIPLIER)
})

test('trusted-proxy callers get the base limit keyed by their real IP', () => {
  const a = scopedIpLimit('203.0.113.10', 10, 60)
  const b = scopedIpLimit('203.0.113.11', 10, 60)
  assert.equal(a.isSharedFallback, false)
  assert.equal(a.limit, 10)
  assert.equal(a.bucket, '203.0.113.10')
  assert.notEqual(a.bucket, b.bucket, 'distinct real IPs must not share a bucket')
})

test('perIdentifierKey normalises and never exposes the raw identifier', () => {
  const a = perIdentifierKey('login:ident', '  Alice@Example.COM  ')
  const b = perIdentifierKey('login:ident', 'alice@example.com')
  assert.equal(a, b, 'case/whitespace-normalised identifiers must share a bucket')
  assert.ok(a && a.startsWith('login:ident:'))
  assert.ok(!a!.includes('alice'), 'bucket key must not contain the raw identifier')
  assert.equal(perIdentifierKey('login:ident', '   '), null)
  assert.equal(perIdentifierKey('login:ident', null), null)
  assert.match(perIdentifierKey('login:ident', 'a@b.c') || '', /^login:ident:[0-9a-f]{24}$/)
})

test('login route checks the per-account limiter before password verification and clears on success', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'src', 'app', 'api', 'auth', 'login', 'route.ts'), 'utf8')
  const checkIdx = src.indexOf('if (identAttempts >= MAX_IDENT_FAILURES)')
  const verifyIdx = src.indexOf('verifyPassword(')
  assert.ok(checkIdx > 0, 'per-account limiter missing from login route')
  assert.ok(verifyIdx > 0, 'password verification not found')
  assert.ok(checkIdx < verifyIdx, 'account limiter must gate BEFORE password verification')
  assert.match(src, /getCache\(\)\.del\(identKey\)/, 'successful login should clear the account failure counter')
})

test('register route uses the shared raised-ceiling bucket helper', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'src', 'app', 'api', 'auth', 'register', 'route.ts'), 'utf8')
  assert.match(src, /scopedIpLimit\(/)
})
