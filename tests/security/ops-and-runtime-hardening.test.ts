import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const req = createRequire(import.meta.url)
const repo = resolve(process.cwd())
const { downloadHeaders } = req(join(repo, 'src/lib/upload-security.cjs'))

test('Phase 6 upload-security: downloadHeaders preserves normal ASCII filenames instead of mangling to underscores', () => {
  const headers = downloadHeaders('vacation-photo.jpg', 'jpg', 'image/jpeg')
  assert.match(headers['content-disposition'], /filename="vacation-photo\.jpg"/, `got ${headers['content-disposition']}`)
  assert.match(headers['content-disposition'], /filename\*=UTF-8''vacation-photo\.jpg/)

  const unicodeHeaders = downloadHeaders('ছবি-report 2026.pdf', 'pdf', 'application/pdf')
  assert.match(unicodeHeaders['content-disposition'], /filename="___-report 2026\.pdf"/)
  assert.match(unicodeHeaders['content-disposition'], /filename\*=UTF-8''/)
})

test('Phase 6 webrtc/health: returns HTTP 503 unhealthy when signaling is unreachable even if TURN is unconfigured', async () => {
  const prevSocketUrl = process.env.SOCKET_INTERNAL_URL
  const prevTurn = process.env.TURN_SERVERS
  const prevTurnSecret = process.env.TURN_SECRET
  try {
    // Point at a guaranteed-closed port / unroutable test URL
    process.env.SOCKET_INTERNAL_URL = 'http://127.0.0.1:1'
    delete process.env.TURN_SERVERS
    delete process.env.TURN_SECRET
    const { GET } = await import('../../src/app/api/webrtc/health/route')
    const res = await GET()
    assert.equal(res.status, 503, 'unhealthy signaling must return HTTP 503, not 200 degraded')
    const body = await res.json()
    assert.equal(body.status, 'unhealthy')
    assert.equal(body.checks.signaling, 'error')
  } finally {
    if (prevSocketUrl === undefined) delete process.env.SOCKET_INTERNAL_URL
    else process.env.SOCKET_INTERNAL_URL = prevSocketUrl
    if (prevTurn === undefined) delete process.env.TURN_SERVERS
    else process.env.TURN_SERVERS = prevTurn
    if (prevTurnSecret === undefined) delete process.env.TURN_SECRET
    else process.env.TURN_SECRET = prevTurnSecret
  }
})

test('Phase 6 Docker & Caddy config: parameterized upstreams, APP_INTERNAL_URL on socket, and aligned Permissions-Policy', async () => {
  const compose = await readFile(join(repo, 'docker-compose.yml'), 'utf8')
  const caddy = await readFile(join(repo, 'Caddyfile.production'), 'utf8')

  assert.match(compose, /APP_INTERNAL_URL:\s*http:\/\/app:3000/)
  assert.match(compose, /APP_UPSTREAM:\s*app:3000/)
  assert.match(compose, /SOCKET_UPSTREAM:\s*socket:3003/)

  assert.ok(!caddy.includes('reverse_proxy localhost:3000'), 'Caddy must not hardcode localhost:3000')
  assert.ok(!caddy.includes('reverse_proxy localhost:3003'), 'Caddy must not hardcode localhost:3003')
  assert.match(caddy, /\$APP_UPSTREAM/)
  assert.match(caddy, /\$SOCKET_UPSTREAM/)
  assert.match(caddy, /display-capture=\(self\)/)
  assert.match(caddy, /geolocation=\(self\)/)
})

test('Phase 6 backup/restore scripts: WAL-consistent SQLite backup, chmod 600 archive, no plaintext .env by default', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'fc-p6-backup-'))
  t.after(async () => rm(work, { recursive: true, force: true }))

  await mkdir(join(work, 'db'), { recursive: true })
  await mkdir(join(work, 'upload'), { recursive: true })
  await mkdir(join(work, 'backups'), { recursive: true })

  // Create a live WAL-mode SQLite DB using better-sqlite3
  const Database = req('better-sqlite3')
  const dbPath = join(work, 'db', 'custom.db')
  const liveDb = new Database(dbPath)
  liveDb.pragma('journal_mode = WAL')
  liveDb.exec('CREATE TABLE ping (id INTEGER PRIMARY KEY, msg TEXT); INSERT INTO ping (msg) VALUES (\'wal-ok\');')

  await writeFile(join(work, 'upload', 'sample.txt'), 'hello backup')
  await writeFile(
    join(work, '.env'),
    `DATABASE_URL="file:./db/custom.db"\nNEXTAUTH_SECRET="super-secret-do-not-archive"\n`,
  )

  // Syntax check both scripts
  execFileSync('bash', ['-n', join(repo, 'scripts/backup.sh')])
  execFileSync('bash', ['-n', join(repo, 'scripts/restore.sh')])

  // Execute backup.sh with NODE_PATH pointing to repo node_modules for better-sqlite3 fallback
  execFileSync('bash', [join(repo, 'scripts/backup.sh')], {
    cwd: work,
    env: {
      ...process.env,
      FRIENDCONNECT_DIR: work,
      BACKUP_DIR: join(work, 'backups'),
      NODE_PATH: join(repo, 'node_modules'),
    },
    encoding: 'utf8',
  })
  liveDb.close()

  const files = execFileSync('ls', ['-1', join(work, 'backups')], { encoding: 'utf8' }).trim().split('\n')
  assert.equal(files.length, 1)
  const archive = join(work, 'backups', files[0])

  // Verify restricted file permissions (no group/other access)
  const st = await stat(archive)
  assert.equal(st.mode & 0o077, 0, 'backup archive must be mode 600 (no group/world read)')

  // Verify archive contents: contains database.sqlite + uploads.tar.gz, does NOT contain .env.backup
  const listing = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
  assert.match(listing, /database\.sqlite/)
  assert.match(listing, /uploads\.tar\.gz/)
  assert.ok(!listing.includes('.env.backup'), 'plaintext .env must NOT be archived by default')

  // Verify dry-run restore succeeds cleanly
  const dryOut = execFileSync('bash', [join(repo, 'scripts/restore.sh'), archive, '--dry-run'], {
    cwd: work,
    env: { ...process.env, FRIENDCONNECT_DIR: work },
    encoding: 'utf8',
  })
  assert.match(dryOut, /DRY RUN complete/)
})
