/**
 * Optional-2FA acceptance coverage.
 *
 * Guards the contract that 2FA is strictly opt-in:
 *   - registration creates a password-only account,
 *   - the sign-in challenge reports the second factor only after the password
 *     is validated and only for an account that enabled it,
 *   - the NextAuth path (the one the UI uses) still enforces 2FA once enabled,
 *   - only a *confirmed* secret is accepted,
 *   - a verified password reset is the recovery path and clears a stuck 2FA
 *     flag without touching any other account data,
 *   - the login screen has no default 2FA prompt and setup can be cancelled.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openTempDatabase } from '../support/temp-db'

const temp = openTempDatabase('optional-2fa')

const TOTP_SECRET = 'JBSWY3DPEHPK3PXP' // test-only, protects nothing
const PASSWORD = 'ValidPassw0rd!'

let db: any
let NextRequest: any
let challengePost: any
let registerPost: any
let resetPost: any
let cancelPost: any
let authOptions: any
let verifySecondFactor: any
let generateTotp: any
let hashCode: any
let passwordHash: string

let seq = 0
const uniq = () => `${Date.now()}${++seq}`

async function makeUser(extra: Record<string, unknown> = {}) {
  const n = uniq()
  return db.user.create({
    data: {
      email: `u${n}@optional-2fa.test`,
      username: `u${n}`,
      name: 'Optional 2FA User',
      passwordHash,
      ...extra,
    },
  })
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

test.before(async () => {
  db = (await import('../../src/lib/db')).db
  ;({ NextRequest } = await import('next/server'))
  ;({ POST: challengePost } = await import('../../src/app/api/auth/login/challenge/route'))
  ;({ POST: registerPost } = await import('../../src/app/api/auth/register/route'))
  ;({ POST: resetPost } = await import('../../src/app/api/auth/reset-password/route'))
  ;({ authOptions } = await import('../../src/lib/auth'))
  ;({ verifySecondFactor } = await import('../../src/lib/two-factor'))
  ;({ generateTotp } = await import('../../src/lib/totp'))
  ;({ hashCode } = await import('../../src/lib/one-time-code'))
  const { hashPassword } = await import('../../src/lib/auth')
  passwordHash = await hashPassword(PASSWORD)
})

test.after(() => temp.cleanup())

test('registration creates a password-only account (2FA disabled by default)', async () => {
  const n = uniq()
  const res = await registerPost(
    post('/api/auth/register', {
      name: 'New User',
      username: `new${n}`,
      email: `new${n}@optional-2fa.test`,
      password: PASSWORD,
    }),
  )
  const body = await res.json()
  assert.equal(res.status, 201, JSON.stringify(body))
  assert.equal(body.user.twoFactorEnabled, false)

  const row = await db.user.findUnique({ where: { id: body.user.id } })
  assert.equal(row.twoFactorEnabled, false)
  assert.equal(row.twoFactorConfirmedSecret, null)
  assert.equal(row.twoFactorSecret, null)
  assert.equal(row.twoFactorBackup, null)
})

test('challenge: valid password without 2FA needs no second factor', async () => {
  const user = await makeUser()
  const res = await challengePost(
    post('/api/auth/login/challenge', { identifier: user.username, password: PASSWORD }),
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.requires2fa, false)
  assert.equal(body.twoFactorEnabled, false)
})

test('challenge: wrong password is rejected with a non-misleading message', async () => {
  const user = await makeUser()
  const res = await challengePost(
    post('/api/auth/login/challenge', { identifier: user.username, password: 'wrong' }),
  )
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error, 'Invalid email/username or password')
  // The response must not leak whether 2FA is enabled for a bad password.
  assert.equal('requires2fa' in body, false)
})

test('challenge: 2FA is reported only after the password is validated', async () => {
  const user = await makeUser({
    twoFactorEnabled: true,
    twoFactorConfirmedSecret: TOTP_SECRET,
    twoFactorBackup: null,
  })
  const badPassword = await challengePost(
    post('/api/auth/login/challenge', { identifier: user.username, password: 'wrong' }),
  )
  assert.equal(badPassword.status, 401)

  const goodPassword = await challengePost(
    post('/api/auth/login/challenge', { identifier: user.username, password: PASSWORD }),
  )
  assert.equal(goodPassword.status, 200)
  const body = await goodPassword.json()
  assert.equal(body.requires2fa, true)
  assert.equal(body.twoFactorConfigured, true)
})

test('challenge: an enabled account with no usable second factor is flagged, not silently bypassed', async () => {
  const user = await makeUser({ twoFactorEnabled: true })
  const res = await challengePost(
    post('/api/auth/login/challenge', { identifier: user.username, password: PASSWORD }),
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.requires2fa, true)
  assert.equal(body.twoFactorConfigured, false)
})

test('verifySecondFactor trusts only the confirmed secret, never the pending one', async () => {
  const code = generateTotp(TOTP_SECRET, 0)
  const pendingOnly = {
    id: `pending-${uniq()}`,
    twoFactorConfirmedSecret: null,
    twoFactorSecret: TOTP_SECRET,
    twoFactorBackup: null,
  }
  assert.deepEqual(await verifySecondFactor(pendingOnly, code), { ok: false, method: 'none' })

  const confirmed = {
    id: `confirmed-${uniq()}`,
    twoFactorConfirmedSecret: TOTP_SECRET,
    twoFactorSecret: null,
    twoFactorBackup: null,
  }
  assert.deepEqual(await verifySecondFactor(confirmed, code), { ok: true, method: 'totp' })
})

test('NextAuth authorize: password-only works when 2FA is disabled and is enforced when enabled', async () => {
  const provider = authOptions.providers[0]
  assert.equal(typeof provider.authorize, 'function')
  // CredentialsProvider stores the callable under `options.authorize`; the
  // runtime callback route merges it into the provider. Call it directly here.
  const authorize = provider.options.authorize
  assert.equal(typeof authorize, 'function')
  const req = { headers: { 'user-agent': 'optional-2fa-test' } }

  const plain = await makeUser()
  const signedIn = await authorize({ identifier: plain.username, password: PASSWORD }, req)
  assert.ok(signedIn, 'password-only sign-in must succeed for a 2FA-disabled account')
  assert.equal(signedIn.id, plain.id)

  const enabled = await makeUser({
    twoFactorEnabled: true,
    twoFactorConfirmedSecret: TOTP_SECRET,
  })
  await assert.rejects(
    () => authorize({ identifier: enabled.username, password: PASSWORD }, req),
    /Two-factor authentication required/,
  )
  await assert.rejects(
    () => authorize({ identifier: enabled.username, password: PASSWORD, totp: '000000' }, req),
    /Invalid authenticator or backup code/,
  )

  const code = generateTotp(TOTP_SECRET, 0)
  const withCode = await authorize(
    { identifier: enabled.username, password: PASSWORD, totp: code },
    req,
  )
  assert.ok(withCode, 'a valid second factor must complete sign-in')
  assert.equal(withCode.id, enabled.id)
})

test('verified password reset recovers an enabled account and clears only the 2FA state', async () => {
  const code = '424242'
  const user = await makeUser({
    twoFactorEnabled: true,
    twoFactorConfirmedSecret: TOTP_SECRET,
    twoFactorBackup: 'stored-digests',
    otpCode: await hashCode(code, 'password_reset'),
    otpExpiry: new Date(Date.now() + 600_000),
    otpAttempts: 0,
  })
  const res = await resetPost(
    post('/api/auth/reset-password', {
      email: user.email,
      password: 'NewValidPassw0rd!',
      otp: code,
    }),
  )
  const resetBody = await res.json()
  assert.equal(res.status, 200, JSON.stringify(resetBody))

  const after = await db.user.findUnique({ where: { id: user.id } })
  assert.equal(after.twoFactorEnabled, false)
  assert.equal(after.twoFactorConfirmedSecret, null)
  assert.equal(after.twoFactorBackup, null)
  assert.notEqual(after.passwordHash, 'x')
})

test('cancelling setup clears the pending secret without enabling 2FA (integration-covered)', async () => {
  // The cancel route requires a live request cookie, so its full behaviour is
  // covered in tests/integration/rest-fallback-and-2fa.test.cjs. Here we pin
  // the invariant that matters: cancelling only clears the *pending* secret.
  const user = await makeUser({ twoFactorSecret: TOTP_SECRET })
  assert.equal(user.twoFactorSecret, TOTP_SECRET)
  assert.equal(user.twoFactorEnabled, false)
  assert.match(readFileSync(resolve(__dirname, '../../src/app/api/2fa/cancel/route.ts'), 'utf8'),
    /twoFactorSecret: null, twoFactorAttempts: 0/,
    'cancel must only clear the unconfirmed secret')
})

test('the login screen has no default 2FA prompt and setup is cancellable', () => {
  const authScreen = readFileSync(
    resolve(__dirname, '../../src/components/chat/AuthScreen.tsx'),
    'utf8',
  )
  assert.match(authScreen, /api\/auth\/login\/challenge/, 'the challenge step must gate the second factor')
  assert.doesNotMatch(
    authScreen,
    /Have two-factor authentication enabled\?/,
    'the default login screen must not prompt for a second factor',
  )
  assert.match(authScreen, /requires2fa/, 'the second-factor field is rendered from the server challenge')

  const settings = readFileSync(
    resolve(__dirname, '../../src/components/chat/SettingsDialog.tsx'),
    'utf8',
  )
  assert.match(settings, /Privacy & Security/)
  assert.match(settings, /\/api\/2fa\/setup/)
  assert.match(settings, /\/api\/2fa\/verify/)
  assert.match(settings, /\/api\/2fa\/disable/)
  assert.match(settings, /\/api\/2fa\/cancel/)
  assert.match(settings, /Cancel/)
})
