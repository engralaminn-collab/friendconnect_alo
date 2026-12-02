'use strict'

/**
 * Integration tests covering:
 *  1. True HTTP streaming downloads (`GET`, `HEAD`, `206 Partial Content`, `416`,
 *     multi-chunk streaming, concurrent range requests, 401/403 before disk read).
 *  2. Safe orphan-file dry-run inventory (`scripts/audit-orphan-files.mjs`) across
 *     active, shared, retained, temporary, orphan_candidate, and missing_on_disk files.
 *  3. Isolated WAL-safe SQLite backup & restore round-trip (`scripts/backup.sh` &
 *     `scripts/restore.sh`), verifying chmod 600, `.env` exclusion by default,
 *     `--dry-run`, and full recovery after DB/upload loss.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const net = require('node:net')
const { spawn, execFileSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '../..')

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolve(addr.port))
    })
    srv.on('error', reject)
  })
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Server did not become healthy at ${baseUrl}`)
}

function collectCookies(res, jar) {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const raw of setCookies) {
    const pair = raw.split(';', 1)[0]
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
}

function cookieHeader(jar) {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

test('streaming file downloads support HEAD, full stream, 206 partial ranges, 416 unsatisfiable, concurrent requests, and authz', async () => {
  const standaloneServer = path.join(ROOT, '.next/standalone/server.js')
  assert.ok(fs.existsSync(standaloneServer), 'standalone build must exist before running integration tests')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-stream-test-'))
  const dbPath = path.join(tmpDir, 'stream.db')
  const uploadPath = path.join(tmpDir, 'uploads')
  fs.mkdirSync(uploadPath, { recursive: true })
  const port = await getFreePort()
  const base = `http://127.0.0.1:${port}`

  const child = spawn(process.execPath, [standaloneServer], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      DATABASE_URL: `file:${dbPath}`,
      UPLOAD_DIR: uploadPath,
      NEXTAUTH_SECRET: 'integration-stream-test-secret-0123456789abcdef',
      NEXTAUTH_URL: base,
      APP_ORIGIN: base,
      REDIS_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    await waitForHealth(base)

    // Register two users (alice uploads; bob is unauthorized)
    const registerUser = async (tag) => {
      const jar = new Map()
      const suffix = `${tag}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
      const res = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: tag,
          username: suffix,
          email: `${suffix}@stream.invalid`,
          password: 'ValidPassw0rd!9',
        }),
      })
      assert.equal(res.status, 201, `register ${tag} failed: ${await res.clone().text()}`)
      collectCookies(res, jar)
      // Sign in via legacy login route to populate fc_session
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieHeader(jar) },
        body: JSON.stringify({ email: `${suffix}@stream.invalid`, password: 'ValidPassw0rd!9' }),
      })
      assert.equal(login.status, 200)
      collectCookies(login, jar)
      return { jar }
    }

    const alice = await registerUser('alice')
    const bob = await registerUser('bob')

    // Build a deterministic 256 KB valid PDF payload (> 4 streaming chunks of 64 KB)
    const header = Buffer.from('%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\n%')
    const bodyFill = crypto.randomBytes(256 * 1024)
    const trailer = Buffer.from('\n%%EOF\n')
    const pdfPayload = Buffer.concat([header, bodyFill, trailer])

    const form = new FormData()
    form.append('file', new Blob([pdfPayload], { type: 'application/pdf' }), 'large-brief.pdf')
    const uploadRes = await fetch(`${base}/api/files/upload`, {
      method: 'POST',
      headers: { cookie: cookieHeader(alice.jar) },
      body: form,
    })
    assert.equal(uploadRes.status, 200)
    const { file } = await uploadRes.json()
    assert.ok(file?.url)

    // Unauthenticated -> 401
    const unauth = await fetch(`${base}${file.url}`)
    assert.equal(unauth.status, 401)

    // Unauthorized stranger -> 403
    const forbidden = await fetch(`${base}${file.url}`, { headers: { cookie: cookieHeader(bob.jar) } })
    assert.equal(forbidden.status, 403)

    // HEAD -> 200 with Accept-Ranges, safe attachment headers, and empty body
    const headRes = await fetch(`${base}${file.url}`, {
      method: 'HEAD',
      headers: { cookie: cookieHeader(alice.jar) },
    })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes')
    assert.equal(headRes.headers.get('content-type'), 'application/pdf')
    assert.equal((await headRes.arrayBuffer()).byteLength, 0)

    // Full streaming GET matches byte-for-byte and streams via chunked transfer (or exact Content-Length)
    const fullRes = await fetch(`${base}${file.url}`, { headers: { cookie: cookieHeader(alice.jar) } })
    assert.equal(fullRes.status, 200)
    const fullCl = fullRes.headers.get('content-length')
    if (fullCl !== null) {
      assert.equal(Number(fullCl), pdfPayload.length)
    } else {
      assert.equal(fullRes.headers.get('transfer-encoding'), 'chunked')
    }
    const fullBytes = Buffer.from(await fullRes.arrayBuffer())
    assert.equal(Buffer.compare(fullBytes, pdfPayload), 0)

    // Concurrent partial range requests across chunk boundaries
    const ranges = [
      [0, 65535],
      [65536, 131071],
      [131072, 200000],
      [pdfPayload.length - 1024, pdfPayload.length - 1],
    ]
    await Promise.all(
      ranges.map(async ([start, end]) => {
        const res = await fetch(`${base}${file.url}`, {
          headers: { cookie: cookieHeader(alice.jar), range: `bytes=${start}-${end}` },
        })
        assert.equal(res.status, 206)
        assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${pdfPayload.length}`)
        const rangeCl = res.headers.get('content-length')
        if (rangeCl !== null) assert.equal(Number(rangeCl), end - start + 1)
        const slice = Buffer.from(await res.arrayBuffer())
        assert.equal(slice.length, end - start + 1)
        assert.equal(Buffer.compare(slice, pdfPayload.subarray(start, end + 1)), 0)
      }),
    )

    // Unsatisfiable range -> 416
    const badRange = await fetch(`${base}${file.url}`, {
      headers: { cookie: cookieHeader(alice.jar), range: `bytes=${pdfPayload.length + 100}-` },
    })
    assert.equal(badRange.status, 416)
    assert.equal(badRange.headers.get('content-range'), `bytes */${pdfPayload.length}`)

    // Revalidation is performed by the real download route, not just upload.
    const diskPath = path.join(uploadPath, `${file.url.split('/').pop()}.pdf`)
    for (const size of [65535, 65536, 65537]) {
      const bytes = Buffer.alloc(size, 0x41)
      Buffer.from('%PDF-1.7').copy(bytes)
      fs.writeFileSync(diskPath, bytes)
      const valid = await fetch(`${base}${file.url}`, { headers: { cookie: cookieHeader(alice.jar) } })
      assert.equal(valid.status, 200, `valid header, ${size} bytes`)
      assert.equal((await valid.arrayBuffer()).byteLength, size)
      // A plausible signature later in the probe is insufficient.
      bytes.fill(0x41, 0, 8)
      Buffer.from('%PDF-').copy(bytes, 1024)
      fs.writeFileSync(diskPath, bytes)
      const bad = await fetch(`${base}${file.url}`, { headers: { cookie: cookieHeader(alice.jar) } })
      assert.equal(bad.status, 415, `tampered header, ${size} bytes`)
    }

  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('orphan-file dry-run audit classifies active, shared, retained, temporary, orphan_candidate, and missing_on_disk without deleting', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-orphan-audit-'))
  const dbPath = path.join(tmpDir, 'audit.db')
  const uploadDir = path.join(tmpDir, 'uploads')
  fs.mkdirSync(uploadDir, { recursive: true })

  const prevDbUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = `file:${dbPath}`
  try {
    const { prisma: db } = require(path.join(ROOT, 'src/lib/db-runtime.js'))

    const user = await db.user.create({
      data: { email: 'auditor@test.invalid', username: 'auditor', name: 'Auditor', passwordHash: 'h' },
    })

    const mkId = (hexChar) => hexChar.repeat(32)
    const idActive = mkId('a')
    const idShared = mkId('b')
    const idRetained = mkId('c')
    const idTemp = mkId('d')
    const idOrphan = mkId('e')
    const idMissing = mkId('f')

    // Write disk files for active, shared, retained, temporary, orphan
    for (const [id, bytes] of [
      [idActive, 'active-file'],
      [idShared, 'shared-file'],
      [idRetained, 'highlight-story-file'],
      [idTemp, 'fresh-temp-upload'],
      [idOrphan, 'stale-orphan-upload'],
    ]) {
      fs.writeFileSync(path.join(uploadDir, `${id}.pdf`), bytes)
    }
    // Backdate the orphan file to 72 hours ago so it crosses min-age-hours=24
    const oldTime = new Date(Date.now() - 72 * 3_600_000)
    fs.utimesSync(path.join(uploadDir, `${idOrphan}.pdf`), oldTime, oldTime)

    // Seed DB rows
    for (const id of [idActive, idShared, idRetained, idMissing]) {
      await db.file.create({
        data: {
          ownerId: user.id,
          name: `${id}.pdf`,
          url: `/api/files/${id}`,
          size: 16,
          mimeType: 'application/pdf',
        },
      })
    }
    await db.message.create({
      data: { senderId: user.id, content: 'doc', fileUrl: `/api/files/${idActive}`, type: 'file', status: 'SENT' },
    })
    await db.fileAccess.create({
      data: { fileUrl: `/api/files/${idShared}`, userId: user.id, source: 'message_recipient' },
    })
    await db.story.create({
      data: {
        userId: user.id,
        mediaUrl: `/api/files/${idRetained}`,
        mediaType: 'image',
        isHighlight: true,
        expiresAt: new Date(Date.now() - 10 * 86_400_000),
      },
    })

    // Run audit CLI in JSON mode
    const rawJson = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts/audit-orphan-files.mjs'), '--json', '--upload-dir', uploadDir, '--min-age-hours', '24'],
      { cwd: ROOT, env: { ...process.env, DATABASE_URL: `file:${dbPath}` }, encoding: 'utf8' },
    )
    const report = JSON.parse(rawJson)
    assert.equal(report.dryRun, true)
    assert.equal(report.deleted, 0)
    assert.equal(report.summary.counts.active, 1)
    assert.equal(report.summary.counts.shared, 1)
    assert.equal(report.summary.counts.retained, 1)
    assert.equal(report.summary.counts.temporary, 1)
    assert.equal(report.summary.counts.orphan_candidate, 1)
    assert.equal(report.summary.counts.missing_on_disk, 1)

    // Verify NOTHING was deleted on disk
    assert.equal(fs.existsSync(path.join(uploadDir, `${idOrphan}.pdf`)), true)

    // Verify destructive --delete flag is refused with exit code 2
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [path.join(ROOT, 'scripts/audit-orphan-files.mjs'), '--delete', '--upload-dir', uploadDir],
          { cwd: ROOT, env: { ...process.env, DATABASE_URL: `file:${dbPath}` }, stdio: 'pipe' },
        ),
      (err) => err.status === 2,
    )
    assert.equal(fs.existsSync(path.join(uploadDir, `${idOrphan}.pdf`)), true)
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDbUrl
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('isolated WAL-safe SQLite backup.sh and restore.sh preserve permissions, exclude .env by default, support dry-run, and recover data', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-backup-restore-'))
  const dbDir = path.join(tmpDir, 'db')
  const uploadDir = path.join(tmpDir, 'upload')
  const backupDir = path.join(tmpDir, 'backups')
  fs.mkdirSync(dbDir, { recursive: true })
  fs.mkdirSync(uploadDir, { recursive: true })

  const dbFile = path.join(dbDir, 'custom.db')
  const envFile = path.join(tmpDir, '.env')
  const sampleUpload = path.join(uploadDir, 'hello.txt')
  fs.writeFileSync(sampleUpload, 'precious-upload-content')
  fs.writeFileSync(
    envFile,
    `DATABASE_URL="file:./db/custom.db"\nUPLOAD_DIR="${uploadDir}"\nNEXTAUTH_SECRET="super-secret-do-not-archive"\n`,
  )

  try {
    // Create a real WAL-mode SQLite DB with uncommitted WAL frames using better-sqlite3
    const Database = require('better-sqlite3')
    const db = new Database(dbFile)
    db.pragma('journal_mode = WAL')
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);')
    db.prepare('INSERT INTO items (label) VALUES (?)').run('row-before-backup')
    // Keep handle open while backing up to prove online WAL safety
    execFileSync('bash', [path.join(ROOT, 'scripts/backup.sh')], {
      cwd: ROOT,
      env: { ...process.env, FRIENDCONNECT_DIR: tmpDir, BACKUP_DIR: backupDir, NODE_PATH: path.join(ROOT, 'node_modules') },
      stdio: 'pipe',
    })
    db.close()

    const archives = fs.readdirSync(backupDir).filter((f) => f.endsWith('.tar.gz'))
    assert.equal(archives.length, 1, 'expected exactly one backup archive')
    const archivePath = path.join(backupDir, archives[0])

    // Verify chmod 600 on archive
    const mode = fs.statSync(archivePath).mode & 0o777
    assert.equal(mode, 0o600, `expected 0600 permissions on backup archive, got ${mode.toString(8)}`)

    // Verify .env was NOT archived by default
    const tarListing = execFileSync('tar', ['tzf', archivePath], { encoding: 'utf8' })
    assert.doesNotMatch(tarListing, /\.env(\s|$)/, '.env must not be archived unless --include-env is passed')
    assert.match(tarListing, /database\.sqlite/)
    assert.match(tarListing, /uploads\.tar\.gz/)

    // Mutate DB and delete upload file
    const db2 = new Database(dbFile)
    db2.exec('DELETE FROM items;')
    db2.prepare('INSERT INTO items (label) VALUES (?)').run('corrupted-after-incident')
    db2.close()
    fs.unlinkSync(sampleUpload)

    // Dry-run restore must NOT modify DB or files
    execFileSync('bash', [path.join(ROOT, 'scripts/restore.sh'), archivePath, '--dry-run'], {
      cwd: ROOT,
      env: { ...process.env, FRIENDCONNECT_DIR: tmpDir },
      stdio: 'pipe',
    })
    assert.equal(fs.existsSync(sampleUpload), false, 'dry-run must not restore files')

    // Real isolated restore recovers original DB row and upload file
    execFileSync('bash', [path.join(ROOT, 'scripts/restore.sh'), archivePath], {
      cwd: ROOT,
      env: { ...process.env, FRIENDCONNECT_DIR: tmpDir },
      input: 'YES\n',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const db3 = new Database(dbFile, { readonly: true })
    const rows = db3.prepare('SELECT label FROM items').all()
    db3.close()
    assert.deepEqual(rows, [{ label: 'row-before-backup' }])
    assert.equal(fs.readFileSync(sampleUpload, 'utf8'), 'precious-upload-content')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
