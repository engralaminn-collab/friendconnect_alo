/**
 * Coding Agent Manager + Browser Agent Manager — registration registry.
 *
 * Deny-by-default: an agent that is not registered has zero authority. A
 * registered agent has ONLY the repo/branch/file-glob/command/URL allowlists it
 * was granted at registration time (or via an explicit Super Admin update).
 * Empty allowlists mean "no authority", never "unrestricted".
 *
 * Model connections store a reference to the provider profile (provider, model,
 * credentialEnvVar NAME only). Raw API keys are never accepted, never stored,
 * and any value that looks like a secret is stripped by the API layer.
 *
 * Persistence note (POC scope): registrations live in-process and are lost on
 * restart. Every registration/suspension IS persisted to the immutable
 * AuditLog, so the fact that a registration existed is never lost. Durable DB
 * persistence (new Prisma models) is explicitly deferred to the approved
 * Phase-2 schema change; see docs/audit/SECURE_AI_ENGINEERING_SECURITY_ARCHITECTURE.md.
 */

import { writeSecDeptAudit } from './audit'

export type AgentKind = 'coding' | 'browser'
export type AgentStatus = 'registered' | 'suspended'

export interface AgentRegistration {
  id: string
  kind: AgentKind
  name: string
  status: AgentStatus
  /** Repository full names (e.g. "engralaminn-collab/friendconnect_alo") this agent may see. Empty = none. */
  allowedRepos: string[]
  /** Branch name prefixes this agent may operate on. Empty = none. */
  allowedBranches: string[]
  /** POSIX-style file globs for coding agents (e.g. "src/lib/**"). Empty = no file authority. */
  allowedFileGlobs: string[]
  /** Allowlisted check names (keys of ALLOWED_CHECK_SCRIPTS) the agent may trigger. */
  allowedChecks: string[]
  /** Approved origins for browser agents (e.g. "https://staging.example.com"). Empty = no browsing. */
  allowedUrls: string[]
  /** Model connection reference — NEVER a raw key. */
  model: { provider: string; model: string; credentialEnvVar: string } | null
  createdAt: string
  createdBy: string | null
  updatedAt: string
}

const registry = new Map<string, AgentRegistration>()
let seq = 0

// Optional env seed so registrations survive restarts WITHOUT a schema change:
// SECDEPT_AGENTS_JSON='[{kind,name,allowedRepos,allowedBranches,allowedFileGlobs,allowedChecks,allowedUrls,model}]'
// Invalid entries are skipped loudly; raw model keys are still rejected.
function seedFromEnv(): void {
  const raw = (process.env.SECDEPT_AGENTS_JSON || '').trim()
  if (!raw) return
  try {
    const entries = JSON.parse(raw)
    if (!Array.isArray(entries)) return
    for (const e of entries.slice(0, 25)) {
      try {
        const kind = e?.kind === 'browser' ? 'browser' : e?.kind === 'coding' ? 'coding' : null
        const name = String(e?.name || '').trim().slice(0, 120)
        if (!kind || !name) continue
        const now = new Date().toISOString()
        const agent: AgentRegistration = {
          id: `dept-${kind}-seed-${(++seq).toString(36)}-${Date.now().toString(36)}`,
          kind,
          name,
          status: 'registered',
          allowedRepos: sanitizeList(e?.allowedRepos),
          allowedBranches: sanitizeList(e?.allowedBranches),
          allowedFileGlobs: sanitizeList(e?.allowedFileGlobs),
          allowedChecks: sanitizeList(e?.allowedChecks),
          allowedUrls: sanitizeList(e?.allowedUrls),
          model: sanitizeModel(e?.model ?? null),
          createdAt: now,
          createdBy: 'env-seed',
          updatedAt: now,
        }
        registry.set(agent.id, agent)
      } catch {
        console.warn('[secure-engineering] SECDEPT_AGENTS_JSON entry skipped (invalid)')
      }
    }
  } catch {
    console.warn('[secure-engineering] SECDEPT_AGENTS_JSON is not valid JSON — ignoring')
  }
}
seedFromEnv()

export function resetRegistryForTest(): void {
  registry.clear()
  seq = 0
}

export function listAgents(kind?: AgentKind): AgentRegistration[] {
  return [...registry.values()].filter((a) => !kind || a.kind === kind)
}

export function findAgent(id: string): AgentRegistration | undefined {
  return registry.get(id)
}

export interface RegisterAgentInput {
  kind: AgentKind
  name: string
  allowedRepos?: string[]
  allowedBranches?: string[]
  allowedFileGlobs?: string[]
  allowedChecks?: string[]
  allowedUrls?: string[]
  model?: { provider: string; model: string; credentialEnvVar: string } | null
}

function sanitizeList(input: unknown, max = 64): string[] {
  if (!Array.isArray(input)) return []
  return input
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .filter((v) => v.length <= 300 && !/[\r\n]/.test(v))
    .slice(0, max)
}

function sanitizeModel(input: RegisterAgentInput['model']): AgentRegistration['model'] {
  if (!input) return null
  const envName = String(input.credentialEnvVar || '').trim()
  // Refuse anything that looks like a raw credential instead of an env-var NAME.
  if (!/^[A-Z][A-Z0-9_]{2,64}$/.test(envName)) {
    throw Object.assign(new Error('model.credentialEnvVar must be an ENV VAR NAME (e.g. "OPENAI_API_KEY"), never a raw key'), { status: 400 })
  }
  const provider = String(input.provider || '').trim().slice(0, 60)
  const model = String(input.model || '').trim().slice(0, 120)
  if (!provider || !model) {
    throw Object.assign(new Error('model.provider and model.model are required when a model connection is set'), { status: 400 })
  }
  return { provider, model, credentialEnvVar: envName }
}

export async function registerAgent(
  actor: { id: string } | null | undefined,
  input: RegisterAgentInput,
  database?: any,
): Promise<{ agent: AgentRegistration; auditId: string | null }> {
  const name = String(input?.name || '').trim()
  if (!name || name.length > 120) {
    throw Object.assign(new Error('Agent name is required (max 120 chars)'), { status: 400 })
  }
  if (input.kind !== 'coding' && input.kind !== 'browser') {
    throw Object.assign(new Error('kind must be "coding" or "browser"'), { status: 400 })
  }
  const now = new Date().toISOString()
  const agent: AgentRegistration = {
    id: `dept-${input.kind}-${(++seq).toString(36)}-${Date.now().toString(36)}`,
    kind: input.kind,
    name,
    status: 'registered',
    allowedRepos: sanitizeList(input.allowedRepos),
    allowedBranches: sanitizeList(input.allowedBranches),
    allowedFileGlobs: sanitizeList(input.allowedFileGlobs),
    allowedChecks: sanitizeList(input.allowedChecks),
    allowedUrls: sanitizeList(input.allowedUrls),
    model: sanitizeModel(input.model ?? null),
    createdAt: now,
    createdBy: actor?.id || null,
    updatedAt: now,
  }
  registry.set(agent.id, agent)
  const auditId = await writeSecDeptAudit(
    {
      actorId: actor?.id,
      action: `agent.registered`,
      entityId: agent.id,
      detail: { kind: agent.kind, name: agent.name, allowlists: { repos: agent.allowedRepos.length, branches: agent.allowedBranches.length, globs: agent.allowedFileGlobs.length, checks: agent.allowedChecks.length, urls: agent.allowedUrls.length }, modelProvider: agent.model?.provider ?? null },
    },
    database,
  )
  return { agent, auditId }
}

export async function suspendAgent(
  actor: { id: string } | null | undefined,
  id: string,
  database?: any,
): Promise<{ ok: boolean; auditId: string | null }> {
  const agent = registry.get(String(id || ''))
  if (!agent) return { ok: false, auditId: null }
  agent.status = 'suspended'
  agent.updatedAt = new Date().toISOString()
  const auditId = await writeSecDeptAudit(
    { actorId: actor?.id, action: 'agent.suspended', entityId: agent.id, detail: { name: agent.name } },
    database,
  )
  return { ok: true, auditId }
}

function globMatches(glob: string, target: string): boolean {
  // Minimal safe glob: ** = any path segment sequence, * = any run of non-slash chars.
  const escaped = glob
    .split('**')
    .map((seg) => seg.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*')
  return new RegExp(`^${escaped}$`).test(target)
}

/** Deny-by-default repo/branch/file authorization for coding agents. */
export function assertCodingAgentScope(
  agent: AgentRegistration | null | undefined,
  target: { repo: string; branch?: string; filePath?: string },
): { ok: true } | { ok: false; reason: string } {
  if (!agent) return { ok: false, reason: 'agent_not_registered' }
  if (agent.status !== 'registered') return { ok: false, reason: 'agent_suspended' }
  if (agent.kind !== 'coding') return { ok: false, reason: 'agent_kind_mismatch' }
  const repo = String(target.repo || '').trim().toLowerCase()
  if (!agent.allowedRepos.map((r) => r.toLowerCase()).includes(repo)) {
    return { ok: false, reason: 'repo_not_in_allowlist' }
  }
  if (target.branch) {
    const b = target.branch.trim().toLowerCase()
    if (!agent.allowedBranches.some((p) => b.startsWith(p.trim().toLowerCase()))) {
      return { ok: false, reason: 'branch_not_in_allowlist' }
    }
  }
  if (target.filePath) {
    const rel = target.filePath.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!agent.allowedFileGlobs.some((g) => globMatches(g, rel))) {
      return { ok: false, reason: 'file_not_in_allowlist' }
    }
  }
  return { ok: true }
}

/** Deny-by-default URL authorization for browser agents. Origin must match exactly. */
export function assertBrowserAgentScope(
  agent: AgentRegistration | null | undefined,
  targetUrl: string,
): { ok: true; origin: string } | { ok: false; reason: string } {
  if (!agent) return { ok: false, reason: 'agent_not_registered' }
  if (agent.status !== 'registered') return { ok: false, reason: 'agent_suspended' }
  if (agent.kind !== 'browser') return { ok: false, reason: 'agent_kind_mismatch' }
  let origin: string
  try {
    const u = new URL(String(targetUrl || ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { ok: false, reason: 'url_scheme_not_allowed' }
    }
    origin = u.origin.toLowerCase()
  } catch {
    return { ok: false, reason: 'url_invalid' }
  }
  // NOTE: an origin allowlist is an APPROVAL AID, not a security boundary.
  // The real boundary is the isolated execution sandbox; see architecture doc §4.
  const allowed = agent.allowedUrls.map((u) => u.trim().toLowerCase().replace(/\/+$/, ''))
  if (!allowed.includes(origin)) return { ok: false, reason: 'origin_not_in_allowlist' }
  return { ok: true, origin }
}
