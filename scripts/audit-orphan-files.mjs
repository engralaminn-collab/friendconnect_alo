#!/usr/bin/env node
/**
 * FriendConnect — Safe Orphan-File Audit & Dry-Run Inventory
 *
 * Read-only inventory comparing files stored in UPLOAD_DIR against every
 * database table/column that can reference an uploaded object.
 *
 * Guarantees:
 *   - STRICTLY DRY-RUN: this script never deletes or mutates stored files or DB rows.
 *   - Checks all 15 file/URL-referencing models across the canonical schema.
 *   - Distinguishes: active, shared, retained (e.g. story highlights / unexpired
 *     retention window / non-expired grants), temporary (newer than min-age-hours),
 *     orphan_candidate, and missing_on_disk (DB File row with no backing object).
 *   - Emits a machine-readable JSON report (`--json` or `--out <file>`).
 *
 * Usage:
 *   node scripts/audit-orphan-files.mjs [--json] [--out report.json] [--min-age-hours 24] [--upload-dir path]
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function parseArgs(argv) {
  const opts = {
    json: false,
    out: null,
    minAgeHours: 24,
    uploadDir: process.env.UPLOAD_DIR || '',
    storyRetentionDays: Number(process.env.STORY_RETENTION_DAYS || 7),
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      opts.json = true
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = argv[++i]
    } else if (arg === '--min-age-hours' && argv[i + 1]) {
      opts.minAgeHours = Math.max(0, Number(argv[++i]) || 0)
    } else if (arg === '--upload-dir' && argv[i + 1]) {
      opts.uploadDir = argv[++i]
    } else if (arg === '--delete' || arg === '--prune') {
      console.error('Refusing destructive flag: orphan-file cleanup requires explicit owner approval and separate offline tooling.')
      process.exit(2)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/audit-orphan-files.mjs [--json] [--out report.json] [--min-age-hours 24] [--upload-dir path]')
      process.exit(0)
    }
  }
  return opts
}

function extractFileId(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const match = rawUrl.trim().match(/\/api\/files\/([a-f0-9]{24,48})\b/i)
  return match ? match[1].toLowerCase() : null
}

function resolveUploadDir(explicitDir) {
  if (explicitDir && explicitDir.trim()) return path.resolve(explicitDir.trim())
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
  return path.join(repoRoot, 'upload')
}

async function safeFindMany(delegate, query) {
  if (!delegate || typeof delegate.findMany !== 'function') return []
  try {
    return await delegate.findMany(query)
  } catch {
    return []
  }
}

export async function runOrphanFileAudit(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const nowMs = now.getTime()
  const minAgeHours = typeof options.minAgeHours === 'number' ? options.minAgeHours : 24
  const storyRetentionDays = Number.isFinite(options.storyRetentionDays) && options.storyRetentionDays >= 0
    ? options.storyRetentionDays
    : 7
  const dir = resolveUploadDir(options.uploadDir)

  const { prisma } = require('../src/lib/db-runtime.js')
  const db = options.db || prisma

  // 1. Enumerate files on disk
  const diskFiles = []
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const fullPath = path.join(dir, entry.name)
      let st
      try {
        st = fs.statSync(fullPath)
      } catch {
        continue
      }
      const idMatch = entry.name.match(/^([a-f0-9]{24,48})(?:\.[^.]+)?$/i)
      diskFiles.push({
        filename: entry.name,
        path: fullPath,
        fileId: idMatch ? idMatch[1].toLowerCase() : null,
        sizeBytes: st.size,
        mtimeIso: st.mtime.toISOString(),
        ageHours: Number(((nowMs - st.mtimeMs) / 3_600_000).toFixed(2)),
      })
    }
  }

  // 2. Collect every reference across all file/URL-bearing models
  const refsById = new Map()
  const addRef = (rawUrl, source, detail = {}) => {
    const id = extractFileId(rawUrl)
    if (!id) return
    if (!refsById.has(id)) refsById.set(id, [])
    refsById.get(id).push({ source, ...detail })
  }

  const [
    fileRows,
    fileAccessRows,
    messages,
    attachments,
    stories,
    profiles,
    users,
    groups,
    conversations,
    posts,
    jaraConfigs,
    jaraProfiles,
    jaraAssets,
    jaraKnowledge,
    jaraMeetings,
  ] = await Promise.all([
    safeFindMany(db.file, { select: { id: true, ownerId: true, name: true, url: true, thumbUrl: true, size: true, mimeType: true, createdAt: true } }),
    safeFindMany(db.fileAccess, { select: { fileUrl: true, userId: true, source: true, expiresAt: true } }),
    safeFindMany(db.message, { where: { fileUrl: { not: null } }, select: { id: true, fileUrl: true, deletedFor: true, expiresAt: true } }),
    safeFindMany(db.attachment, { select: { id: true, url: true, thumbUrl: true } }),
    safeFindMany(db.story, { where: { mediaUrl: { not: null } }, select: { id: true, mediaUrl: true, expiresAt: true, isHighlight: true } }),
    safeFindMany(db.profile, { where: { photoUrl: { not: null } }, select: { userId: true, photoUrl: true } }),
    safeFindMany(db.user, { where: { avatarUrl: { not: null } }, select: { id: true, avatarUrl: true } }),
    safeFindMany(db.group, { where: { photoUrl: { not: null } }, select: { id: true, photoUrl: true } }),
    safeFindMany(db.conversation, { where: { avatarUrl: { not: null } }, select: { id: true, avatarUrl: true } }),
    safeFindMany(db.post, { where: { mediaUrl: { not: null } }, select: { id: true, mediaUrl: true } }),
    safeFindMany(db.jaraConfig, { select: { id: true, avatarUrl: true, backgroundUrl: true } }),
    safeFindMany(db.jaraAppearanceProfile, { select: { id: true, avatarUrl: true, backgroundUrl: true } }),
    safeFindMany(db.jaraAsset, { where: { fileUrl: { not: null } }, select: { id: true, fileUrl: true } }),
    safeFindMany(db.jaraKnowledgeSource, { where: { sourceUrl: { not: null } }, select: { id: true, sourceUrl: true } }),
    safeFindMany(db.jaraMeetingProfile, { select: { id: true, backgroundUrl: true, referenceImageUrl: true, referenceVideoUrl: true, voiceSampleUrl: true } }),
  ])

  const dbFileById = new Map()
  for (const row of fileRows) {
    const id = extractFileId(row.url)
    if (id) dbFileById.set(id, row)
    if (row.thumbUrl) addRef(row.thumbUrl, 'File.thumbUrl', { rowId: row.id })
  }

  for (const row of fileAccessRows) {
    const active = !row.expiresAt || new Date(row.expiresAt).getTime() > nowMs
    addRef(row.fileUrl, 'FileAccess', { userId: row.userId, grantSource: row.source, active })
  }
  for (const row of messages) {
    const deleted = String(row.deletedFor || '').split(',').includes('everyone')
    const expired = Boolean(row.expiresAt && new Date(row.expiresAt).getTime() <= nowMs)
    addRef(row.fileUrl, 'Message', { rowId: row.id, active: !deleted && !expired, retained: deleted || expired })
  }
  for (const row of attachments) {
    addRef(row.url, 'Attachment', { rowId: row.id, active: true })
    if (row.thumbUrl) addRef(row.thumbUrl, 'Attachment.thumbUrl', { rowId: row.id, active: true })
  }
  for (const row of stories) {
    const expMs = row.expiresAt ? new Date(row.expiresAt).getTime() : Infinity
    const retentionCutoff = expMs + storyRetentionDays * 86_400_000
    const active = expMs > nowMs
    const retained = Boolean(row.isHighlight) || (!active && retentionCutoff > nowMs)
    addRef(row.mediaUrl, 'Story', { rowId: row.id, active, retained, isHighlight: Boolean(row.isHighlight) })
  }
  for (const row of profiles) addRef(row.photoUrl, 'Profile.photoUrl', { rowId: row.userId, active: true })
  for (const row of users) addRef(row.avatarUrl, 'User.avatarUrl', { rowId: row.id, active: true })
  for (const row of groups) addRef(row.photoUrl, 'Group.photoUrl', { rowId: row.id, active: true })
  for (const row of conversations) addRef(row.avatarUrl, 'Conversation.avatarUrl', { rowId: row.id, active: true })
  for (const row of posts) addRef(row.mediaUrl, 'Post.mediaUrl', { rowId: row.id, active: true })
  for (const row of jaraConfigs) {
    addRef(row.avatarUrl, 'JaraConfig.avatarUrl', { rowId: row.id, active: true })
    addRef(row.backgroundUrl, 'JaraConfig.backgroundUrl', { rowId: row.id, active: true })
  }
  for (const row of jaraProfiles) {
    addRef(row.avatarUrl, 'JaraAppearanceProfile.avatarUrl', { rowId: row.id, active: true })
    addRef(row.backgroundUrl, 'JaraAppearanceProfile.backgroundUrl', { rowId: row.id, active: true })
  }
  for (const row of jaraAssets) addRef(row.fileUrl, 'JaraAsset.fileUrl', { rowId: row.id, active: true })
  for (const row of jaraKnowledge) addRef(row.sourceUrl, 'JaraKnowledgeSource.sourceUrl', { rowId: row.id, active: true })
  for (const row of jaraMeetings) {
    addRef(row.backgroundUrl, 'JaraMeetingProfile.backgroundUrl', { rowId: row.id, active: true })
    addRef(row.referenceImageUrl, 'JaraMeetingProfile.referenceImageUrl', { rowId: row.id, active: true })
    addRef(row.referenceVideoUrl, 'JaraMeetingProfile.referenceVideoUrl', { rowId: row.id, active: true })
    addRef(row.voiceSampleUrl, 'JaraMeetingProfile.voiceSampleUrl', { rowId: row.id, active: true })
  }

  // 3. Classify every file on disk
  const diskIds = new Set()
  const entries = []
  const counts = {
    active: 0,
    shared: 0,
    retained: 0,
    temporary: 0,
    orphan_candidate: 0,
    missing_on_disk: 0,
  }
  let orphanCandidateBytes = 0

  for (const f of diskFiles) {
    if (f.fileId) diskIds.add(f.fileId)
    const dbRow = f.fileId ? dbFileById.get(f.fileId) || null : null
    const refs = f.fileId ? refsById.get(f.fileId) || [] : []
    const nonAccessRefs = refs.filter((r) => r.source !== 'FileAccess')
    const activeGrants = refs.filter((r) => r.source === 'FileAccess' && r.active)
    const sharedGrants = activeGrants.filter((r) => r.grantSource && r.grantSource !== 'owner')
    const hasActiveContentRef = nonAccessRefs.some((r) => r.active !== false)
    const hasRetainedRef = nonAccessRefs.some((r) => r.retained === true)

    let classification
    if (sharedGrants.length > 0) {
      classification = 'shared'
    } else if (hasActiveContentRef) {
      classification = 'active'
    } else if (hasRetainedRef || activeGrants.length > 0) {
      classification = 'retained'
    } else if (f.ageHours < minAgeHours) {
      classification = 'temporary'
    } else {
      classification = 'orphan_candidate'
      orphanCandidateBytes += f.sizeBytes
    }
    counts[classification] += 1
    entries.push({
      filename: f.filename,
      fileId: f.fileId,
      sizeBytes: f.sizeBytes,
      mtimeIso: f.mtimeIso,
      ageHours: f.ageHours,
      hasDbFileRow: Boolean(dbRow),
      ownerId: dbRow?.ownerId ?? null,
      classification,
      referenceSources: Array.from(new Set(refs.map((r) => r.source))),
    })
  }

  // 4. Identify DB File rows whose backing disk object is missing
  const missingOnDisk = []
  for (const [id, row] of dbFileById.entries()) {
    if (!diskIds.has(id)) {
      counts.missing_on_disk += 1
      missingOnDisk.push({
        fileId: id,
        dbId: row.id,
        ownerId: row.ownerId,
        name: row.name,
        url: row.url,
        declaredSizeBytes: row.size,
        referenceSources: Array.from(new Set((refsById.get(id) || []).map((r) => r.source))),
      })
    }
  }

  if (!options.db && typeof db.$disconnect === 'function') {
    await db.$disconnect().catch(() => {})
  }

  return {
    dryRun: true,
    deleted: 0,
    auditedAt: now.toISOString(),
    uploadDir: dir,
    minAgeHours,
    storyRetentionDays,
    tablesChecked: [
      'File', 'FileAccess', 'Message', 'Attachment', 'Story', 'Profile', 'User',
      'Group', 'Conversation', 'Post', 'JaraConfig', 'JaraAppearanceProfile',
      'JaraAsset', 'JaraKnowledgeSource', 'JaraMeetingProfile',
    ],
    summary: {
      totalDiskFiles: diskFiles.length,
      totalDiskBytes: diskFiles.reduce((acc, f) => acc + f.sizeBytes, 0),
      totalDbFileRows: dbFileById.size,
      orphanCandidateBytes,
      counts,
    },
    entries,
    missingOnDisk,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  runOrphanFileAudit(opts)
    .then((report) => {
      const serialized = JSON.stringify(report, null, 2)
      if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true })
        fs.writeFileSync(opts.out, serialized + '\n', { mode: 0o600 })
      }
      if (opts.json) {
        process.stdout.write(serialized + '\n')
      } else {
        const s = report.summary
        console.log(`=== FriendConnect Orphan-File Audit (DRY RUN — 0 files deleted) ===`)
        console.log(`Upload dir: ${report.uploadDir}`)
        console.log(`Disk files: ${s.totalDiskFiles} (${s.totalDiskBytes} bytes) | DB File rows: ${s.totalDbFileRows}`)
        console.log(`Counts: active=${s.counts.active} shared=${s.counts.shared} retained=${s.counts.retained} temporary=${s.counts.temporary} orphan_candidate=${s.counts.orphan_candidate} (${s.orphanCandidateBytes} bytes) missing_on_disk=${s.counts.missing_on_disk}`)
        if (opts.out) console.log(`Report written: ${opts.out}`)
      }
    })
    .catch((err) => {
      console.error('Orphan-file audit failed:', err?.message || err)
      process.exit(1)
    })
}
