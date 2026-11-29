/**
 * Super Admin SMS & Chat Command Bridge for the Engineering Coding Agent.
 *
 * Allows an authenticated Super Admin (or a cryptographically verified inbound SMS
 * from an E.164 number explicitly listed in `JARA_SUPER_ADMIN_SMS_NUMBERS`) to run
 * safe, audited, read-only / proposal-only Coding Agent tools to support Jara and
 * inspect/verify the FriendConnect repository.
 *
 * Security invariants:
 *  - Fail-closed: if `JARA_SUPER_ADMIN_SMS_NUMBERS` is unset/empty, NO phone number
 *    is ever authorized via SMS webhook.
 *  - Requires `ENGINEERING_AGENT_ENABLED=true` (kill-switch respected at all times).
 *  - `jara-ai-system-001` and non-superadmin users are ALWAYS rejected.
 *  - Inherits the engineering agent's path/secret sandbox and immutable AuditLog trail.
 *    Direct writes, merges, and deploys are NEVER permitted.
 */

import { typedDb } from '@/lib/db-typed'
import {
  ALLOWED_CHECK_SCRIPTS,
  getKillSwitchState,
  isStrictSuperAdmin,
  redactSecrets,
  type EngineeringActor,
  type EngineeringAgentToolName,
} from './policy'
import { executeEngineeringAgentTool } from './tools'

export type ParsedAgentCommand =
  | { kind: 'help' }
  | { kind: 'tool'; tool: EngineeringAgentToolName; args: Record<string, unknown> }
  | { kind: 'invalid'; error: string }

const AGENT_PREFIX_RE = /^(?:\/agent|agent)(?:\s+(.*))?$/i

export function isAgentSmsCommand(text: string): boolean {
  return AGENT_PREFIX_RE.test(String(text || '').trim())
}

export function normalizeE164Phone(phone: string): string {
  return String(phone || '').trim().replace(/[\s()-]+/g, '')
}

export function isAllowedSuperAdminPhone(phone: string): boolean {
  const raw = (process.env.JARA_SUPER_ADMIN_SMS_NUMBERS || '').trim()
  if (!raw) return false
  const candidate = normalizeE164Phone(phone)
  if (!/^\+[1-9]\d{6,14}$/.test(candidate)) return false
  const allowed = raw
    .split(',')
    .map((p) => normalizeE164Phone(p))
    .filter((p) => /^\+[1-9]\d{6,14}$/.test(p))
  return allowed.includes(candidate)
}

export function parseAgentSmsCommand(text: string): ParsedAgentCommand {
  const trimmed = String(text || '').trim()
  const m = trimmed.match(AGENT_PREFIX_RE)
  if (!m) return { kind: 'invalid', error: 'Not an agent command.' }

  const rest = (m[1] || '').trim()
  if (!rest || /^help$/i.test(rest)) return { kind: 'help' }

  const spaceIdx = rest.indexOf(' ')
  const sub = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase()
  const argStr = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim()

  switch (sub) {
    case 'status':
      return { kind: 'tool', tool: 'repo.git_status', args: {} }
    case 'list':
    case 'ls':
      return { kind: 'tool', tool: 'repo.list_files', args: { dir: argStr || 'src' } }
    case 'inspect':
    case 'read':
      if (!argStr) return { kind: 'invalid', error: 'Usage: /agent inspect <relative/file/path>' }
      return { kind: 'tool', tool: 'repo.read_file', args: { path: argStr } }
    case 'search':
    case 'grep':
      if (!argStr) return { kind: 'invalid', error: 'Usage: /agent search <query>' }
      return { kind: 'tool', tool: 'repo.search_code', args: { query: argStr } }
    case 'check': {
      const checkName = argStr.toLowerCase()
      if (!checkName || !(checkName in ALLOWED_CHECK_SCRIPTS)) {
        return {
          kind: 'invalid',
          error: `Usage: /agent check <${Object.keys(ALLOWED_CHECK_SCRIPTS).join('|')}>`,
        }
      }
      return { kind: 'tool', tool: 'checks.run_allowlisted', args: { check: checkName } }
    }
    case 'propose': {
      const parts = argStr.split('|').map((s) => s.trim())
      const filePath = parts[0] || ''
      const summary = parts[1] || ''
      const unifiedDiff = parts[2] || `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n# Proposal: ${summary}`
      if (!filePath || !summary) {
        return {
          kind: 'invalid',
          error: 'Usage: /agent propose <relative/path> | <summary> [| <unified-diff>]',
        }
      }
      return {
        kind: 'tool',
        tool: 'patch.propose',
        args: { path: filePath, summary, unifiedDiff },
      }
    }
    default:
      return {
        kind: 'invalid',
        error: `Unknown agent command "${sub}". Send "/agent help" for supported commands.`,
      }
  }
}

export function formatAgentHelpText(): string {
  const ks = getKillSwitchState()
  return [
    `🛠️ Super Admin Coding Agent (${ks.enabled && !ks.killSwitched ? 'ACTIVE' : 'DISABLED'})`,
    'Commands (Chat or verified Super Admin SMS):',
    '• /agent status — git branch, status & recent commits',
    '• /agent list <dir> — list files inside repository directory',
    '• /agent inspect <path> — safely inspect a source file (secrets blocked)',
    '• /agent search <query> — search repository source code',
    `• /agent check <${Object.keys(ALLOWED_CHECK_SCRIPTS).join('|')}> — run verification check`,
    '• /agent propose <path> | <summary> — create audited patch proposal',
    'Policy: Super Admin only • Proposal-only • No direct writes/deploys.',
  ].join('\n')
}

export interface AgentCommandOutcome {
  ok: boolean
  authorized: boolean
  reply: string
  tool?: EngineeringAgentToolName
  result?: unknown
}

export async function runSuperAdminAgentCommand(
  actor: EngineeringActor | null | undefined,
  text: string,
  source: 'chat' | 'sms_webhook' = 'chat',
  sourceRef?: string,
): Promise<AgentCommandOutcome> {
  if (!isStrictSuperAdmin(actor)) {
    try {
      await typedDb.auditLog.create({
        data: {
          userId: null,
          action: `eng_agent.${source}.denied`,
          entity: 'engineering_agent',
          entityId: (sourceRef || actor?.id || 'anonymous').slice(0, 120),
          meta: redactSecrets(
            JSON.stringify({
              source,
              actorId: actor?.id || null,
              role: actor?.role || null,
              isAI: Boolean(actor?.isAI),
              reason: 'not_strict_superadmin',
            }),
          ).slice(0, 1000),
        },
      })
    } catch {
      // Non-fatal in DB-less test environments
    }
    return {
      ok: false,
      authorized: false,
      reply:
        '⛔ Coding Agent access denied. Only an authenticated Super Admin can invoke Coding Agent commands.',
    }
  }

  const parsed = parseAgentSmsCommand(text)
  if (parsed.kind === 'help') {
    return { ok: true, authorized: true, reply: formatAgentHelpText() }
  }
  if (parsed.kind === 'invalid') {
    return { ok: false, authorized: true, reply: `⚠️ ${redactSecrets(parsed.error)}` }
  }

  try {
    const res = await executeEngineeringAgentTool(actor, {
      tool: parsed.tool,
      args: parsed.args,
    })

    if (source === 'sms_webhook') {
      try {
        await typedDb.auditLog.create({
          data: {
            userId: actor!.id,
            action: `eng_agent.sms_bridge.${parsed.tool}`,
            entity: 'engineering_agent',
            entityId: (sourceRef || 'sms').slice(0, 120),
            meta: redactSecrets(
              JSON.stringify({
                source,
                from: sourceRef ? sourceRef.slice(0, 24) : null,
                tool: parsed.tool,
                ok: res.ok,
              }),
            ).slice(0, 1000),
          },
        })
      } catch {
        // Non-fatal in DB-less test environments
      }
    }

    const preview = redactSecrets(formatToolResultForSms(parsed.tool, res.data))
    return {
      ok: true,
      authorized: true,
      tool: parsed.tool,
      result: res.data,
      reply: redactSecrets(
        `✅ Coding Agent [${parsed.tool}] (${res.auditId ? `audit ${res.auditId.slice(0, 8)}` : 'audited'}):\n${preview}`,
      ),
    }
  } catch (err: any) {
    const safeError = redactSecrets(String(err?.message || 'Error')).slice(0, 300)
    return {
      ok: false,
      authorized: true,
      tool: parsed.tool,
      reply: `⚠️ Coding Agent [${parsed.tool}] blocked/failed: ${safeError}`,
    }
  }
}

function formatToolResultForSms(tool: EngineeringAgentToolName, data: any): string {
  if (!data) return '(empty result)'
  if (tool === 'repo.git_status') {
    const status = String(data.status || '').trim()
    const commits: string[] = Array.isArray(data.recentCommits) ? data.recentCommits : []
    return `${status || 'Working tree clean.'}${commits.length ? `\nRecent:\n${commits.slice(0, 5).join('\n')}` : ''}`
  }
  if (tool === 'repo.list_files') {
    const files: string[] = Array.isArray(data.files) ? data.files : []
    return `${data.dir || '.'} (${data.count ?? files.length} files):\n${files.slice(0, 25).join('\n')}`
  }
  if (tool === 'repo.read_file') {
    const snippet = String(data.content || '').slice(0, 1200)
    return `${data.path}:\n${snippet}${String(data.content || '').length > 1200 ? '\n…(truncated)' : ''}`
  }
  if (tool === 'repo.search_code') {
    const matches: any[] = Array.isArray(data.matches) ? data.matches : []
    if (matches.length === 0) return `No matches for "${data.query}".`
    return `${data.matchCount ?? matches.length} match(es) for "${data.query}":\n${matches
      .slice(0, 12)
      .map((m) => `${m.file}:${m.line} ${String(m.preview || '').trim().slice(0, 90)}`)
      .join('\n')}`
  }
  if (tool === 'checks.run_allowlisted') {
    return `Check "${data.check}" exited ${data.exitCode} (${data.exitCode === 0 ? 'PASS' : 'FAIL'}).\n${String(data.stdoutTail || data.stderrTail || '').slice(-800)}`
  }
  if (tool === 'patch.propose') {
    return `Proposal saved [${data.proposalId}] for ${data.path}: "${data.summary}" — requires human approval before any patch is applied.`
  }
  return JSON.stringify(data).slice(0, 1000)
}
