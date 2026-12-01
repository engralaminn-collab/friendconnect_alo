/**
 * Department SMS command bridge (`/dept ...`).
 *
 * Lands the Secure AI Coding & Browser Verification Department on top of the
 * SAME Super Admin SMS path the Coding Agent uses: verified Super Admin phone
 * allowlist (`JARA_SUPER_ADMIN_SMS_NUMBERS`) or an authenticated Super Admin
 * chat session. Strictly Super Admin — everyone else is denied and audited.
 *
 * SMS surface is deliberately minimal and read-mostly. No code is executed,
 * nothing is deployed, no file is written from an SMS command. The only
 * mutating operations are human APPROVAL decisions on already-pending
 * approval requests (`approve` / `deny`), which are recorded as immutable
 * audit records and never auto-execute anything.
 */

import { redactSecrets, isStrictSuperAdmin, getKillSwitchState, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { listAgents } from './registry'
import { listPendingApprovals, decideApproval } from './approvals'
import { queryEvidence } from './evidence'
import { writeSecDeptAudit } from './audit'

const DEPT_PREFIX_RE = /^(?:\/dept|dept)(?:\s+(.*))?$/i

export function isDeptSmsCommand(text: string): boolean {
  return DEPT_PREFIX_RE.test(String(text || '').trim())
}

export function formatDeptHelp(): string {
  const ks = getKillSwitchState()
  return [
    `🏛️ Secure Agent Department (${ks.enabled && !ks.killSwitched ? 'ACTIVE' : 'DISABLED'})`,
    '• /dept status — kill switch + registered agents + pending approvals',
    '• /dept agents — list registered coding/browser agents',
    '• /dept approvals — list pending human approvals',
    '• /dept approve <approvalId> [reason] — record HUMAN approval (never auto-executes)',
    '• /dept deny <approvalId> [reason] — record HUMAN denial',
    '• /dept evidence <taskId> — last evidence records for a task',
    'Policy: Super Admin only • execution via web/API only • SMS never deploys/writes.',
  ].join('\n')
}

export interface DeptCommandOutcome {
  ok: boolean
  authorized: boolean
  reply: string
}

export async function runSuperAdminDeptCommand(
  actor: EngineeringActor | null | undefined,
  text: string,
  source: 'chat' | 'sms_webhook' = 'chat',
  sourceRef?: string,
): Promise<DeptCommandOutcome> {
  if (!isStrictSuperAdmin(actor)) {
    await writeSecDeptAudit({
      actorId: actor?.id ?? null,
      action: `sms_dept.denied`,
      entityId: (sourceRef || actor?.id || 'anonymous').slice(0, 120),
      detail: { source, reason: 'not_strict_superadmin', role: actor?.role ?? null, text: String(text || '').slice(0, 200) },
    })
    return {
      ok: false,
      authorized: false,
      reply: '⛔ Department access denied. Only an authenticated Super Admin can invoke Department commands.',
    }
  }

  const trimmed = String(text || '').trim()
  const m = trimmed.match(DEPT_PREFIX_RE)
  const rest = (m?.[1] || '').trim()
  if (!rest || /^help$/i.test(rest)) {
    return { ok: true, authorized: true, reply: formatDeptHelp() }
  }
  const spaceIdx = rest.indexOf(' ')
  const sub = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase()
  const argStr = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim()

  try {
    switch (sub) {
      case 'status': {
        const ks = getKillSwitchState()
        const agents = listAgents()
        const pending = await listPendingApprovals(actor, undefined, 5)
        return {
          ok: true, authorized: true,
          reply: redactSecrets([
            `🏛️ Department status`,
            `Kill switch: ${ks.killSwitched ? `ENGAGED (${ks.reason})` : 'clear'} • Enabled: ${ks.enabled}`,
            `Agents registered: ${agents.length} (coding ${agents.filter(a => a.kind === 'coding').length}, browser ${agents.filter(a => a.kind === 'browser').length}, suspended ${agents.filter(a => a.status === 'suspended').length})`,
            `Pending approvals: ${pending.ok ? pending.pending.length : 'unknown'}`,
          ].join('\n')),
        }
      }
      case 'agents': {
        const agents = listAgents()
        if (agents.length === 0) return { ok: true, authorized: true, reply: 'No agents registered yet (POC registry is in-memory).' }
        return {
          ok: true, authorized: true,
          reply: redactSecrets(agents.slice(0, 12).map((a) => `${a.id} ${a.kind} "${a.name}" [${a.status}] repos:${a.allowedRepos.length} urls:${a.allowedUrls.length}`).join('\n')),
        }
      }
      case 'approvals': {
        const pending = await listPendingApprovals(actor, undefined, 10)
        if (!pending.ok) return { ok: false, authorized: true, reply: `⚠️ ${pending.error}` }
        if (pending.pending.length === 0) return { ok: true, authorized: true, reply: 'No pending approvals.' }
        return {
          ok: true, authorized: true,
          reply: redactSecrets(pending.pending.map((p: any) => `${p.approvalId} — ${p.detail?.action || '?'} — ${String(p.detail?.summary || '').slice(0, 80)}`).join('\n')),
        }
      }
      case 'approve':
      case 'deny': {
        const parts = argStr.split(/\s+/)
        const approvalId = parts[0]
        const reason = parts.slice(1).join(' ').slice(0, 300)
        if (!approvalId) return { ok: false, authorized: true, reply: `Usage: /dept ${sub} <approvalId> [reason]` }
        const decision = sub === 'approve' ? 'granted' : 'denied'
        const res = await decideApproval(actor, { approvalId, decision, reason })
        if (!res.ok) return { ok: false, authorized: true, reply: `⚠️ ${res.error}` }
        return {
          ok: true, authorized: true,
          reply: `✅ Approval ${approvalId} recorded as ${decision.toUpperCase()}. Reminder: recording a decision never executes the gated action by itself.`,
        }
      }
      case 'evidence': {
        if (!argStr) return { ok: false, authorized: true, reply: 'Usage: /dept evidence <taskId>' }
        const res = await queryEvidence(actor, { taskId: argStr, limit: 5 })
        if (!res.ok) return { ok: false, authorized: true, reply: `⚠️ ${res.error}` }
        if (res.records.length === 0) return { ok: true, authorized: true, reply: `No evidence records for task "${argStr}".` }
        return {
          ok: true, authorized: true,
          reply: redactSecrets(res.records.map((r: any) => `${String(r.createdAt).slice(0, 16)} ${r.action} (audit ${String(r.id).slice(0, 8)})`).join('\n')),
        }
      }
      default:
        return { ok: false, authorized: true, reply: `Unknown dept command "${sub}". Send "/dept help".` }
    }
  } catch (err: any) {
    return { ok: false, authorized: true, reply: `⚠️ Department command failed: ${redactSecrets(String(err?.message || 'Error')).slice(0, 300)}` }
  }
}
