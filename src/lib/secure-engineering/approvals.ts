/**
 * Approval workflow for the Permission and Approval Engine.
 *
 * An approval REQUEST is an immutable audit record (`secdept.approval.requested`)
 * with a unique approvalId. A DECISION (`granted` | `denied`) is a second
 * immutable record linked to the approvalId. Recording a grant NEVER executes
 * the gated action — executors in this codebase stop at require_approval and
 * nothing privileged flows through this module. The approval record is the
 * human's auditable decision, consumed (manually or by a future approved
 * executor) as evidence.
 */

import crypto from 'node:crypto'
import { db } from '@/lib/db'
import { isStrictSuperAdmin, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { writeSecDeptAudit } from './audit'
import { APPROVAL_REQUIRED_ACTIONS } from './permissions'

export interface ApprovalRequestInput {
  action: string
  agentId?: string | null
  taskId?: string | null
  summary: string
}

export async function requestApproval(
  actor: EngineeringActor | null | undefined,
  input: ApprovalRequestInput,
  database?: any,
): Promise<{ ok: boolean; approvalId?: string; error?: string }> {
  if (!isStrictSuperAdmin(actor)) return { ok: false, error: 'Forbidden: Super Admin role required' }
  const action = String(input?.action || '').trim()
  if (!(APPROVAL_REQUIRED_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: `action must be one of the approval-required actions: ${APPROVAL_REQUIRED_ACTIONS.join(', ')}` }
  }
  const summary = String(input?.summary || '').trim().slice(0, 1000)
  if (!summary) return { ok: false, error: 'summary is required' }
  const approvalId = `appr-${crypto.randomBytes(12).toString('hex')}`
  const auditId = await writeSecDeptAudit(
    { actorId: actor?.id, action: 'approval.requested', entityId: approvalId, detail: { approvalId, action, agentId: input.agentId ?? null, taskId: input.taskId ?? null, summary, status: 'pending' } },
    database,
  )
  if (!auditId) return { ok: false, error: 'Failed to persist approval request (audit unavailable)' }
  return { ok: true, approvalId }
}

interface ApprovalRow { id: string; entityId: string | null; meta: string | null; createdAt: Date }

async function findPendingRequest(dbClient: any, approvalId: string): Promise<{ request: ApprovalRow | null; decided: boolean }> {
  const reqs: ApprovalRow[] = await dbClient.auditLog.findMany({ where: { action: 'secdept.approval.requested', entityId: approvalId }, take: 1 })
  if (reqs.length === 0) return { request: null, decided: false }
  const decisions = await dbClient.auditLog.findMany({ where: { action: { in: ['secdept.approval.granted', 'secdept.approval.denied'] }, entityId: approvalId }, take: 1 })
  return { request: reqs[0], decided: decisions.length > 0 }
}

export async function listPendingApprovals(
  actor: EngineeringActor | null | undefined,
  database?: any,
  limit = 20,
): Promise<{ ok: boolean; pending: any[]; error?: string }> {
  if (!isStrictSuperAdmin(actor)) return { ok: false, pending: [], error: 'Forbidden: Super Admin role required' }
  const dbClient = database ?? db
  try {
    const take = Math.min(Math.max(limit || 20, 1), 50)
    const reqs: ApprovalRow[] = await dbClient.auditLog.findMany({ where: { action: 'secdept.approval.requested' }, orderBy: { createdAt: 'desc' }, take: 100 })
    const pending: any[] = []
    for (const r of reqs) {
      if (!r.entityId) continue
      const { decided } = await findPendingRequest(dbClient, r.entityId)
      if (decided) continue
      let meta: any = null
      try { meta = r.meta ? JSON.parse(r.meta) : null } catch { meta = r.meta }
      pending.push({ approvalId: r.entityId, requestedAt: r.createdAt, detail: meta })
      if (pending.length >= take) break
    }
    return { ok: true, pending }
  } catch (err: any) {
    return { ok: false, pending: [], error: String(err?.message || err).slice(0, 300) }
  }
}

export async function decideApproval(
  actor: EngineeringActor | null | undefined,
  input: { approvalId: string; decision: 'granted' | 'denied'; reason?: string },
  database?: any,
): Promise<{ ok: boolean; error?: string }> {
  if (!isStrictSuperAdmin(actor)) return { ok: false, error: 'Forbidden: Super Admin role required' }
  const approvalId = String(input?.approvalId || '').trim()
  const decision = input?.decision === 'granted' ? 'granted' : input?.decision === 'denied' ? 'denied' : null
  if (!approvalId || !decision) return { ok: false, error: 'approvalId and decision (granted|denied) are required' }
  const dbClient = database ?? db
  try {
    const { request, decided } = await findPendingRequest(dbClient, approvalId)
    if (!request) return { ok: false, error: `No pending approval request found for ${approvalId}` }
    if (decided) return { ok: false, error: `Approval ${approvalId} was already decided` }
    const auditId = await writeSecDeptAudit(
      { actorId: actor?.id, action: `approval.${decision}`, entityId: approvalId, detail: { approvalId, decision, reason: String(input?.reason || '').slice(0, 500) || null, decidedByRole: actor?.role } },
      database,
    )
    return auditId ? { ok: true } : { ok: false, error: 'Failed to persist decision' }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err).slice(0, 300) }
  }
}
