/**
 * Security policy, strict Super Admin gate, emergency kill switch,
 * repository allowlist, and secret redaction for the separate
 * Super Admin Engineering Agent.
 *
 * Strictly isolated from regular user-facing Jara assistant flows.
 * Fail-closed by default:
 *   - Requires `ENGINEERING_AGENT_ENABLED=true`.
 *   - Immediately blocked if `ENGINEERING_AGENT_KILL_SWITCH=true` or runtime
 *     emergency kill switch is engaged.
 *   - Strictly limited to `superadmin` / `super_admin` actors (never `user`,
 *     never `moderator`, never regular `admin`, never Jara system accounts).
 */

import fs from 'node:fs'
import path from 'node:path'

export type EngineeringAgentToolName =
  | 'repo.list_files'
  | 'repo.read_file'
  | 'repo.search_code'
  | 'repo.git_status'
  | 'checks.run_allowlisted'
  | 'patch.propose'

export const ALLOWED_TOOLS: readonly EngineeringAgentToolName[] = [
  'repo.list_files',
  'repo.read_file',
  'repo.search_code',
  'repo.git_status',
  'checks.run_allowlisted',
  'patch.propose',
] as const

export const ALLOWED_CHECK_SCRIPTS: Record<string, readonly string[]> = {
  typecheck: ['run', 'typecheck'],
  lint: ['run', 'lint'],
  'schema:check': ['run', 'schema:check'],
  'env:check': ['run', 'env:check'],
  'test:unit': ['run', 'test:unit'],
  'test:security': ['run', 'test:security'],
}

const DENIED_PATH_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)uploads(\/|$)/i,
  /(^|\/)backups(\/|$)/i,
  /\.(pem|key|crt|p12|pfx|jks|db|sqlite|sqlite3|sql|bak)$/i,
  /(^|\/)(id_rsa|id_ed25519|credentials|secrets?\.json|\.npmrc|\.netrc)$/i,
]

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /(sk-[A-Za-z0-9_-]{16,})/g,
  /(gh[pousr]_[A-Za-z0-9_]{20,})/g,
  /(-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/g,
  /((?:PASSWORD|SECRET|TOKEN|API_KEY|DATABASE_URL)\s*[:=]\s*["']?)([^\s"']{6,})/gi,
]

let runtimeKillSwitchEngaged = false
let runtimeKillSwitchReason: string | null = null

export interface EngineeringActor {
  id: string
  role?: string | null
  email?: string | null
  username?: string | null
  isAI?: boolean
}

export function isStrictSuperAdmin(actor: EngineeringActor | null | undefined): boolean {
  if (!actor || !actor.id || actor.isAI) return false
  if (actor.id === 'jara-ai-system-001' || String(actor.username || '').toLowerCase() === 'jara') {
    return false
  }
  const role = String(actor.role || '').toLowerCase().trim()
  if (role !== 'superadmin' && role !== 'super_admin') return false

  const allowIds = (process.env.ENGINEERING_AGENT_SUPERADMIN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (allowIds.length > 0 && !allowIds.includes(actor.id)) return false
  return true
}

export function getKillSwitchState(): {
  enabled: boolean
  killSwitched: boolean
  reason: string | null
} {
  const enabled = process.env.ENGINEERING_AGENT_ENABLED === 'true'
  const envKilled = process.env.ENGINEERING_AGENT_KILL_SWITCH === 'true'
  const killSwitched = envKilled || runtimeKillSwitchEngaged
  const reason = envKilled
    ? 'ENGINEERING_AGENT_KILL_SWITCH=true in environment'
    : runtimeKillSwitchReason
  return { enabled, killSwitched, reason }
}

export function engageEmergencyKillSwitch(reason = 'Engaged by Super Admin'): void {
  runtimeKillSwitchEngaged = true
  runtimeKillSwitchReason = reason.slice(0, 200)
}

export function resetRuntimeKillSwitchForTest(): void {
  runtimeKillSwitchEngaged = false
  runtimeKillSwitchReason = null
}

export function getAllowedRepoRoot(): string {
  const configured = (process.env.ENGINEERING_AGENT_REPO_ROOT || process.cwd()).trim()
  return fs.realpathSync(/*turbopackIgnore: true*/ path.resolve(configured))
}

/**
 * Resolves a relative path inside the allowlisted repository root,
 * rejecting traversal, symlink escapes, and sensitive secret/DB/git files.
 */
export function resolveSafeRepoPath(relPath: string, opts: { mustExist?: boolean } = {}): string {
  if (typeof relPath !== 'string') throw new Error('Path must be a string')
  const trimmed = relPath.trim()
  if (trimmed.includes('\0') || path.isAbsolute(trimmed)) {
    throw new Error('Absolute paths and NUL bytes are forbidden')
  }
  const normalizedPosix = trimmed.replace(/\\/g, '/').replace(/^\/+/, '')
  for (const re of DENIED_PATH_PATTERNS) {
    if (re.test(normalizedPosix)) {
      throw new Error(`Access to restricted path denied: ${normalizedPosix}`)
    }
  }

  const root = getAllowedRepoRoot()
  const candidate = path.resolve(root, trimmed || '.')
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error('Path escapes allowlisted repository root')
  }

  if (opts.mustExist !== false) {
    if (!fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
      throw new Error(`Path not found: ${normalizedPosix}`)
    }
    const real = fs.realpathSync(/*turbopackIgnore: true*/ candidate)
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error('Symlink escapes allowlisted repository root')
    }
    const realRel = path.relative(root, real).replace(/\\/g, '/')
    for (const re of DENIED_PATH_PATTERNS) {
      if (re.test(realRel)) {
        throw new Error(`Resolved path is restricted: ${realRel}`)
      }
    }
    return real
  }

  return candidate
}

export function redactSecrets(text: string): string {
  let out = text
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, (_m, g1, g2) => (typeof g2 === 'string' ? `${g1}[REDACTED]` : '[REDACTED]'))
  }
  return out
}
