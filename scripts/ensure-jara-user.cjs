'use strict'

/** Explicit, non-destructive JARA provisioning for the selected DB backend.
 * Run `--check` first on the authorized host; `--apply` requires owner approval.
 * Never prints private database URLs, password hashes or user records.
 */
const JARA_ID = 'jara-ai-system-001'
const EMAIL = 'jara@friendconnect.local'
const USERNAME = 'jara'

async function ensureJaraUser(db, apply = false) {
  const [byId, byEmail, byUsername] = await Promise.all([
    db.user.findUnique({ where: { id: JARA_ID } }),
    db.user.findUnique({ where: { email: EMAIL } }),
    db.user.findUnique({ where: { username: USERNAME } }),
  ])
  if ((byEmail && byEmail.id !== JARA_ID) || (byUsername && byUsername.id !== JARA_ID)) {
    throw new Error('Canonical JARA identity collision; manual investigation required')
  }
  if (byId && (byId.email !== EMAIL || byId.username !== USERNAME || byId.role !== 'jara' || byId.passwordHash !== '__JARA_SYSTEM__')) {
    throw new Error('Canonical JARA account has unexpected identity fields; refusing automatic repair')
  }
  if (!byId && !apply) return { state: 'missing', changed: false }
  if (!byId) {
    try {
      await db.user.create({ data: {
        id: JARA_ID, email: EMAIL, username: USERNAME, name: 'Jara',
        role: 'jara', passwordHash: '__JARA_SYSTEM__', emailVerified: true,
        avatarUrl: '/jara-avatar.svg', status: 'AI Assistant',
      } })
    } catch (error) {
      // Concurrent provisioning may have won the unique key race. A failed
      // write is safe only when the canonical identity now exists unchanged.
      const current = await db.user.findUnique({ where: { id: JARA_ID } })
      if (!current || current.email !== EMAIL || current.username !== USERNAME || current.role !== 'jara') throw error
    }
  }
  const profile = await db.profile.findUnique({ where: { userId: JARA_ID } })
  if (!profile && apply) {
    try {
      await db.profile.create({ data: { userId: JARA_ID, bio: 'Jara is an AI assistant, not a real person.', profileVisibility: 'PUBLIC', messagePermission: 'EVERYONE', callPermission: 'EVERYONE' } })
    } catch (error) {
      if (!await db.profile.findUnique({ where: { userId: JARA_ID } })) throw error
    }
  }
  return { state: profile || apply ? 'ready' : 'missing_profile', changed: Boolean(apply && (!byId || !profile)) }
}

if (require.main === module) {
  const apply = process.argv.length === 3 && process.argv[2] === '--apply'
  const check = process.argv.length === 3 && process.argv[2] === '--check'
  if (!apply && !check) {
    console.error('Usage: node scripts/ensure-jara-user.cjs --check|--apply')
    process.exitCode = 2
  } else if (check && (!process.env.DATABASE_URL || process.env.DATABASE_URL.startsWith('file:'))) {
    // The SQLite runtime applies additive migrations and auto-seeds on first
    // read. A --check must never pretend to be read-only on that backend.
    console.error('SQLite auto-initializes on read; use an isolated copy for --apply, not --check')
    process.exitCode = 2
  } else {
    const runtime = require('../src/lib/db-runtime.js')
    // The SQLite runtime bootstraps JARA asynchronously; wait before checking.
    runtime.prisma.user.count().then(() => runtime.waitForJaraSeed())
      .then(() => ensureJaraUser(runtime.prisma, apply))
      .then((result) => { console.log(JSON.stringify(result)); if (result.state !== 'ready') process.exitCode = 2 })
      .catch(() => { console.error('JARA provisioning check failed; inspect DB connectivity and identity collisions securely'); process.exitCode = 2 })
      .finally(async () => { await runtime.prisma.$disconnect?.() })
  }
}

module.exports = { ensureJaraUser }
