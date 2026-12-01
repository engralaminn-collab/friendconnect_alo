/**
 * Secure AI Coding & Browser Verification Department — Super Admin API.
 *
 * Strictly Super Admin (isStrictSuperAdmin), kill-switch aware, every action
 * audited. This POC:
 *   - executes ONLY allowlisted checks (never arbitrary shell),
 *   - stores approvals as immutable audit records,
 *   - never deploys, merges, pushes, deletes, or touches the production DB.
 */

import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { getKillSwitchState, isStrictSuperAdmin } from '@/lib/engineering-agent/policy'
import {
  listAgents,
  registerAgent,
  suspendAgent,
} from '@/lib/secure-engineering/registry'
import { APPROVAL_REQUIRED_ACTIONS, authorizeAndAudit } from '@/lib/secure-engineering/permissions'
import { runSecureCheck } from '@/lib/secure-engineering/secure-exec'
import { runSelfAssessment } from '@/lib/secure-engineering/self-assessment'
import { queryEvidence, recordEvidence } from '@/lib/secure-engineering/evidence'
import { decideApproval, listPendingApprovals, requestApproval } from '@/lib/secure-engineering/approvals'
import { evaluateCorrectionVerdict } from '@/lib/secure-engineering/self-correction'

function forbiddenUnlessSuperAdmin(me: any): Response | null {
  if (!me) return errorJson('Unauthorized', 401)
  if (!isStrictSuperAdmin(me)) return errorJson('Forbidden: Super Admin role required', 403)
  return null
}

export async function GET() {
  try {
    const me = await getSessionUser()
    const denied = forbiddenUnlessSuperAdmin(me)
    if (denied) return denied

    const [pending, recentEvidence] = await Promise.all([
      listPendingApprovals(me, undefined, 10).catch(() => ({ ok: false as const, pending: [] })),
      queryEvidence(me, { limit: 20 }).catch(() => ({ ok: false as const, records: [] })),
    ])

    return json({
      policy: {
        ...getKillSwitchState(),
        modules: ['coding-agent-manager', 'browser-agent-manager', 'secure-execution-manager', 'permission-approval-engine', 'self-assessment-engine', 'self-correction-engine', 'evidence-audit-centre'],
        approvalRequiredActions: APPROVAL_REQUIRED_ACTIONS,
        directWritesPermitted: false,
        deployOrMergePermitted: false,
        humanApprovalRequiredForPrivilegedActions: true,
        browserOriginAllowlistIsSecurityBoundary: false,
      },
      agents: listAgents(),
      pendingApprovals: (pending as any).pending ?? [],
      recentEvidence: (recentEvidence as any).records ?? [],
    })
  } catch (err) {
    return handleRouteError(err, '/api/admin/engineering-department')
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    const denied = forbiddenUnlessSuperAdmin(me)
    if (denied) return denied

    const body = (await req.json().catch(() => null)) as any
    if (!body || typeof body !== 'object') return errorJson('Invalid JSON body', 400)
    const action = String(body.action || '')

    switch (action) {
      case 'register_coding_agent':
      case 'register_browser_agent': {
        const kind = action === 'register_coding_agent' ? 'coding' : 'browser'
        const { agent, auditId } = await registerAgent(me, {
          kind,
          name: body.name,
          allowedRepos: body.allowedRepos,
          allowedBranches: body.allowedBranches,
          allowedFileGlobs: body.allowedFileGlobs,
          allowedChecks: body.allowedChecks,
          allowedUrls: body.allowedUrls,
          model: body.model ?? null,
        })
        return json({ ok: true, agent, auditId })
      }
      case 'suspend_agent': {
        const result = await suspendAgent(me, String(body.agentId || ''))
        return result.ok ? json(result) : errorJson('Agent not found', 404)
      }
      case 'evaluate_action': {
        const result = await authorizeAndAudit(me, String(body.permission || body.permissionAction || ''), {
          agentId: body.agentId ?? null,
          scope: body.scope,
        })
        return json(result)
      }
      case 'run_check':
        return json(await runSecureCheck(me, { check: String(body.check || ''), timeoutMs: body.timeoutMs, agentId: body.agentId ?? null }))
      case 'run_assessment':
        return json(await runSelfAssessment(me, { taskId: body.taskId, steps: Array.isArray(body.steps) ? body.steps.map(String) : undefined, includeBuild: Boolean(body.includeBuild) }))
      case 'record_evidence':
        return json(await recordEvidence(me, body.evidence))
      case 'request_approval':
        return json(await requestApproval(me, { action: body.permissionAction || body.permission, agentId: body.agentId ?? null, taskId: body.taskId ?? null, summary: body.summary }))
      case 'decide_approval':
        return json(await decideApproval(me, { approvalId: body.approvalId, decision: body.decision, reason: body.reason }))
      case 'list_approvals':
        return json(await listPendingApprovals(me, undefined, Number(body.limit) || 20))
      case 'correction_verdict':
        return json(await evaluateCorrectionVerdict(me, body.failure, { maxRetries: body.maxRetries, taskId: body.taskId }))
      default:
        return errorJson(`Unknown action "${action}"`, 400)
    }
  } catch (err: any) {
    if (typeof err?.status === 'number') return errorJson(String(err.message || 'Request failed').slice(0, 300), err.status)
    return handleRouteError(err, '/api/admin/engineering-department')
  }
}
