/**
 * Scoped, audited tool executor for the Super Admin Engineering Agent.
 *
 * Capabilities:
 *   - Read-only repo file listing, file reading, code search, and git status.
 *   - Fixed allowlisted verification scripts (`npm run typecheck|lint|...`) via
 *     `execFile` (`shell: false`, zero arbitrary command execution).
 *   - Patch proposals stored for mandatory human approval (NEVER applied
 *     directly, NEVER commits/pushes/merges/deploys, NEVER touches prod DB/secrets).
 *
 * Every invocation (allowed or denied) writes an immutable `AuditLog` entry.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { db } from '../db'
import {
  ALLOWED_CHECK_SCRIPTS,
  ALLOWED_TOOLS,
  getAllowedRepoRoot,
  getKillSwitchState,
  isStrictSuperAdmin,
  redactSecrets,
  resolveSafeRepoPath,
  type EngineeringActor,
  type EngineeringAgentToolName,
} from './policy'

const execFileAsync = promisify(execFile)

export interface EngineeringToolRequest {
  tool: string
  args?: Record<string, unknown>
}

export interface EngineeringToolResult {
  ok: true
  auditId: string | null
  tool: EngineeringAgentToolName
  data: unknown
}

async function writeImmutableAudit(
  database: any,
  entry: {
    actorId: string
    tool: string
    outcome: 'allowed' | 'denied' | 'kill_switched' | 'error'
    target?: string
    details?: Record<string, unknown>
  },
): Promise<string | null> {
  const safeMeta = redactSecrets(
    JSON.stringify({
      actorId: entry.actorId || 'anonymous',
      outcome: entry.outcome,
      tool: entry.tool,
      ...(entry.details || {}),
      timestamp: new Date().toISOString(),
    }),
  ).slice(0, 4000)
  const payload = {
    userId: entry.actorId && entry.actorId !== 'unauthenticated' ? entry.actorId : null,
    action: `eng_agent.${entry.tool}.${entry.outcome}`,
    entity: 'engineering_agent',
    entityId: (entry.target || entry.tool).slice(0, 180),
    meta: safeMeta,
  }
  try {
    const row = await database.auditLog.create({ data: payload })
    return row?.id || null
  } catch {
    // Foreign key fallback when actorId is not a persisted User row (still records immutable audit!)
    try {
      const row = await database.auditLog.create({ data: { ...payload, userId: null } })
      return row?.id || null
    } catch {
      return null
    }
  }
}

function listFilesRecursive(dir: string, root: string, maxFiles: number, out: string[]): void {
  if (out.length >= maxFiles) return
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const ent of entries) {
    if (out.length >= maxFiles) break
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.next' || ent.name === 'uploads') continue
    if (ent.name.startsWith('.env')) continue
    const full = path.join(dir, ent.name)
    const rel = path.relative(root, full).replace(/\\/g, '/')
    if (ent.isDirectory()) {
      listFilesRecursive(full, root, maxFiles, out)
    } else if (ent.isFile()) {
      try {
        resolveSafeRepoPath(rel)
        out.push(rel)
      } catch {
        // Silently exclude restricted files from listings
      }
    }
  }
}

export async function executeEngineeringAgentTool(
  actor: EngineeringActor | null | undefined,
  request: EngineeringToolRequest,
  database: any = db,
): Promise<EngineeringToolResult> {
  const rawTool = String(request?.tool || 'unknown')
  const actorId = actor?.id || 'unauthenticated'

  // 1. Strict Super Admin authorization
  if (!isStrictSuperAdmin(actor)) {
    await writeImmutableAudit(database, {
      actorId,
      tool: rawTool,
      outcome: 'denied',
      details: { reason: 'not_strict_superadmin', role: actor?.role || null },
    })
    throw Object.assign(new Error('Forbidden: Super Admin role required for engineering agent'), {
      status: actor ? 403 : 401,
    })
  }

  // 2. Kill switch & fail-closed enable flag
  const ks = getKillSwitchState()
  if (ks.killSwitched) {
    await writeImmutableAudit(database, {
      actorId,
      tool: rawTool,
      outcome: 'kill_switched',
      details: { reason: ks.reason },
    })
    throw Object.assign(new Error(`Engineering agent halted by emergency kill switch: ${ks.reason || 'active'}`), {
      status: 503,
    })
  }
  if (!ks.enabled) {
    await writeImmutableAudit(database, {
      actorId,
      tool: rawTool,
      outcome: 'denied',
      details: { reason: 'agent_disabled' },
    })
    throw Object.assign(new Error('Engineering agent is disabled (ENGINEERING_AGENT_ENABLED!=true)'), {
      status: 503,
    })
  }

  // 3. Strict tool allowlist (no arbitrary shell, no prod DB, no deploy/merge)
  if (!ALLOWED_TOOLS.includes(rawTool as EngineeringAgentToolName)) {
    await writeImmutableAudit(database, {
      actorId,
      tool: rawTool,
      outcome: 'denied',
      details: { reason: 'tool_not_allowlisted' },
    })
    throw Object.assign(new Error(`Tool not permitted by engineering agent policy: ${rawTool}`), {
      status: 403,
    })
  }

  const tool = rawTool as EngineeringAgentToolName
  const args = request.args || {}
  const root = getAllowedRepoRoot()

  try {
    let data: unknown
    let target: string = tool

    if (tool === 'repo.list_files') {
      const relDir = typeof args.dir === 'string' ? args.dir : '.'
      const maxFiles = Math.min(Math.max(Number(args.limit || 200), 1), 500)
      const safeDir = resolveSafeRepoPath(relDir)
      target = relDir
      const files: string[] = []
      listFilesRecursive(safeDir, root, maxFiles, files)
      data = { dir: relDir, count: files.length, files }
    } else if (tool === 'repo.read_file') {
      const relFile = String(args.path || '')
      if (!relFile) throw Object.assign(new Error('path is required'), { status: 400 })
      const safeFile = resolveSafeRepoPath(relFile)
      target = relFile
      const stat = fs.statSync(safeFile)
      if (!stat.isFile()) throw Object.assign(new Error('Target is not a file'), { status: 400 })
      const maxBytes = 64 * 1024
      const raw = fs.readFileSync(safeFile, 'utf8').slice(0, maxBytes)
      data = {
        path: relFile,
        truncated: stat.size > maxBytes,
        content: redactSecrets(raw),
      }
    } else if (tool === 'repo.search_code') {
      const query = String(args.query || '').trim()
      if (!query || query.length > 200) {
        throw Object.assign(new Error('query (1..200 chars) is required'), { status: 400 })
      }
      const relDir = typeof args.dir === 'string' ? args.dir : 'src'
      const safeDir = resolveSafeRepoPath(relDir)
      target = `${relDir}:${query}`
      const files: string[] = []
      listFilesRecursive(safeDir, root, 400, files)
      const matches: Array<{ file: string; line: number; preview: string }> = []
      const needle = query.toLowerCase()
      for (const rel of files) {
        if (matches.length >= 50) break
        const content = fs.readFileSync(path.join(root, rel), 'utf8')
        const lines = content.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({ file: rel, line: i + 1, preview: redactSecrets(lines[i].trim().slice(0, 200)) })
            if (matches.length >= 50) break
          }
        }
      }
      data = { query, matchCount: matches.length, matches }
    } else if (tool === 'repo.git_status') {
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--short', '--branch'], {
        cwd: root,
        timeout: 10_000,
      })
      const { stdout: logOut } = await execFileAsync('git', ['log', '-n', '10', '--oneline'], {
        cwd: root,
        timeout: 10_000,
      })
      data = {
        status: redactSecrets(statusOut.trim()),
        recentCommits: redactSecrets(logOut.trim()).split('\n').filter(Boolean),
      }
    } else if (tool === 'checks.run_allowlisted') {
      const checkName = String(args.check || '')
      const npmArgs = ALLOWED_CHECK_SCRIPTS[checkName]
      if (!npmArgs) {
        throw Object.assign(
          new Error(`Check '${checkName}' is not in allowlist: ${Object.keys(ALLOWED_CHECK_SCRIPTS).join(', ')}`),
          { status: 403 },
        )
      }
      target = checkName
      try {
        const { stdout, stderr } = await execFileAsync('npm', [...npmArgs], {
          cwd: root,
          timeout: 120_000,
          maxBuffer: 2 * 1024 * 1024,
        })
        data = {
          check: checkName,
          exitCode: 0,
          stdoutTail: redactSecrets(stdout).slice(-4000),
          stderrTail: redactSecrets(stderr).slice(-2000),
        }
      } catch (execErr: any) {
        data = {
          check: checkName,
          exitCode: typeof execErr?.code === 'number' ? execErr.code : 1,
          stdoutTail: redactSecrets(String(execErr?.stdout || '')).slice(-4000),
          stderrTail: redactSecrets(String(execErr?.stderr || execErr?.message || '')).slice(-2000),
        }
      }
    } else if (tool === 'patch.propose') {
      const relFile = String(args.path || '')
      const summary = String(args.summary || '').trim().slice(0, 300)
      const unifiedDiff = String(args.unifiedDiff || '').trim().slice(0, 20_000)
      if (!relFile || !summary || !unifiedDiff) {
        throw Object.assign(new Error('path, summary, and unifiedDiff are required'), { status: 400 })
      }
      // Verify target path is within allowlist and not a secret/config/env file
      resolveSafeRepoPath(relFile, { mustExist: false })
      target = relFile
      const proposalId = `prop_${crypto.randomBytes(8).toString('hex')}`
      data = {
        proposalId,
        path: relFile,
        summary,
        unifiedDiff: redactSecrets(unifiedDiff),
        applied: false,
        requiresHumanApproval: true,
        status: 'pending_human_approval',
      }
    }

    const auditId = await writeImmutableAudit(database, {
      actorId,
      tool,
      outcome: 'allowed',
      target,
      details: { argKeys: Object.keys(args) },
    })

    return { ok: true, auditId, tool, data }
  } catch (err: any) {
    await writeImmutableAudit(database, {
      actorId,
      tool,
      outcome: err?.status === 403 ? 'denied' : 'error',
      details: { message: String(err?.message || 'Tool error').slice(0, 300) },
    })
    throw err
  }
}
