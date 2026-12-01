/**
 * Evidence and Audit Centre — every completion claim must link to real evidence.
 *
 * Evidence records are immutable AuditLog entries in the `secdept.evidence.*`
 * namespace carrying: taskId, agentId, repo, branch, commitSha, modified files,
 * commands executed, browser URLs visited, screenshots (paths/refs only — binary
 * blobs stay out of the DB), test results, security findings, approvals,
 * deployments and rollback references.
 *
 * This module never fabricates records. If the caller cannot supply a fact it
 * is omitted, never invented.
 */

import { db } from '@/lib/db'
import { isStrictSuperAdmin, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { writeSecDeptAudit } from './audit'

export type EvidenceKind =
  | 'task_created'
  | 'task_completed'
  | 'command_executed'
  | 'browser_visit'
  | 'screenshot_ref'
  | 'test_result'
  | 'security_finding'
  | 'patch_proposed'
  | 'approval_granted'
  | 'approval_denied'
  | 'deployment'
  | 'rollback'

export interface EvidenceInput {
  kind: EvidenceKind
  taskId: string
  agentId?: string | null
  repo?: string | null
  branch?: string | null
  commitSha?: string | null
  modifiedFiles?: string[]
  commands?: string[]
  browserUrls?: string[]
  screenshotRefs?: string[]
  testResults?: Array<{ name: string; status: 'pass' | 'fail' | 'not_run'; detail?: string }>
  securityFindings?: Array<{ severity: 'low' | 'medium' | 'high' | 'critical'; summary: string }>
  approvalRef?: string | null
  rollbackRef?: string | null
  summary: string
}

const MAX_LIST = 100

function str(v: unknown, max = 500): string | null {
  if (v == null) return null
  const s = String(v).trim().slice(0, max)
  return s || null
}
function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.map((x) => String(x || '').slice(0, 300)).filter(Boolean).slice(0, MAX_LIST)
}

export async function recordEvidence(
  actor: EngineeringActor | null | undefined,
  input: EvidenceInput,
  database?: any,
): Promise<{ ok: boolean; evidenceId: string | null; error?: string }> {
  if (!isStrictSuperAdmin(actor)) {
    return { ok: false, evidenceId: null, error: 'Forbidden: Super Admin role required' }
  }
  if (!input || !str(input.taskId, 120) || !str(input.summary, 1000) || !input.kind) {
    return { ok: false, evidenceId: null, error: 'kind, taskId and summary are required' }
  }
  const record = {
    kind: input.kind,
    taskId: str(input.taskId, 120),
    agentId: str(input.agentId, 120),
    repo: str(input.repo, 200),
    branch: str(input.branch, 200),
    commitSha: str(input.commitSha, 40),
    modifiedFiles: strList(input.modifiedFiles),
    commands: strList(input.commands),
    browserUrls: strList(input.browserUrls),
    screenshotRefs: strList(input.screenshotRefs),
    testResults: Array.isArray(input.testResults) ? input.testResults.slice(0, MAX_LIST).map((t) => ({ name: str(t?.name, 120), status: t?.status, detail: str(t?.detail, 300) })) : [],
    securityFindings: Array.isArray(input.securityFindings) ? input.securityFindings.slice(0, MAX_LIST).map((f) => ({ severity: f?.severity, summary: str(f?.summary, 300) })) : [],
    approvalRef: str(input.approvalRef, 200),
    rollbackRef: str(input.rollbackRef, 200),
    summary: str(input.summary, 1000),
  }
  const evidenceId = await writeSecDeptAudit(
    { actorId: actor?.id, action: `evidence.${input.kind}`, entityId: record.taskId!, detail: record },
    database,
  )
  return { ok: Boolean(evidenceId), evidenceId }
}

export interface EvidenceQuery {
  taskId?: string
  kind?: EvidenceKind | string
  limit?: number
}

export async function queryEvidence(
  actor: EngineeringActor | null | undefined,
  query: EvidenceQuery = {},
  database?: any,
): Promise<{ ok: boolean; records: any[]; error?: string }> {
  if (!isStrictSuperAdmin(actor)) {
    return { ok: false, records: [], error: 'Forbidden: Super Admin role required' }
  }
  const take = Math.min(Math.max(Number(query.limit) || 25, 1), 100)
  const dbClient = database ?? db
  try {
    const kindFilter = query.kind
      ? query.kind.startsWith('secdept.')
        ? { equals: query.kind }
        : { startsWith: `secdept.evidence.${query.kind}` }
      : { startsWith: 'secdept.evidence.' }
    const rows = await dbClient.auditLog.findMany({
      where: {
        action: kindFilter,
        ...(query.taskId ? { entityId: String(query.taskId).slice(0, 180) } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
    })
    return {
      ok: true,
      records: rows.map((r: any) => {
        let meta: any = null
        try { meta = r.meta ? JSON.parse(r.meta) : null } catch { meta = r.meta }
        return { id: r.id, action: r.action, taskId: r.entityId, createdAt: r.createdAt, detail: meta }
      }),
    }
  } catch (err: any) {
    return { ok: false, records: [], error: String(err?.message || err).slice(0, 300) }
  }
}
