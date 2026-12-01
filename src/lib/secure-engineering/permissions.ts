/**
 * Permission and Approval Engine — deny-by-default.
 *
 * Decision model:
 *   allow             — explicitly granted to this agent AND not on the approval-required list.
 *   require_approval  — action is destructive/irreversible/high-impact: a human Super Admin must
 *                       record an approval BEFORE the action may proceed. The department executor
 *                       STOPS and waits. Approving never auto-executes anything.
 *   deny              — everything else. Denied actions are logged AND raise an alert flag that
 *                       callers (API/SMS) surface to the Super Admin immediately.
 *
 * APPROVAL-REQUIRED actions (mandatory, per department mandate — cannot be overridden by agent
 * grants; only a human approval record can authorize them, and even then the actual privileged
 * operation executes through its own existing gated path, never from here):
 *   production deployment • database modification • file deletion • auth/permission changes •
 *   DNS • financial operations • external communications • publishing • secret access •
 *   major infrastructure changes.
 *
 * Kill switch: when the engineering-agent emergency kill switch is engaged, EVERYTHING is denied.
 * Domain allowlists, AI instructions and Super Admin role are NOT a complete security boundary —
 * this engine is one layer; the sandbox and the human approval gate are the others.
 */

import { getKillSwitchState, isStrictSuperAdmin, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { writeSecDeptAudit } from './audit'
import { findAgent, type AgentRegistration } from './registry'

export const APPROVAL_REQUIRED_ACTIONS = [
  'deploy.production',
  'db.modify',
  'repo.file_delete',
  'auth.change',
  'permissions.change',
  'dns.change',
  'financial.operation',
  'external.communicate',
  'publish.release',
  'secret.access',
  'infra.major_change',
] as const
export type ApprovalRequiredAction = (typeof APPROVAL_REQUIRED_ACTIONS)[number]

export type DeptPermissionAction =
  | 'repo.read'
  | 'repo.write'
  | 'repo.file_delete'
  | 'terminal.run'
  | 'check.run'
  | 'build.run'
  | 'browser.navigate'
  | 'evidence.record'
  | 'approval.grant'
  | ApprovalRequiredAction

export interface PermissionDecision {
  decision: 'allow' | 'deny' | 'require_approval'
  action: DeptPermissionAction | string
  reason: string
  /** True when a human must be paged/alerted (all denies of privileged attempts, all approvals). */
  alert: boolean
  approvalRequired: boolean
  killSwitched: boolean
}

export interface PermissionContext {
  /** Registered agent attempting the action (null = unscoped/manual tooling path). */
  agentId?: string | null
  /** Extra scope facts the caller asserts (used only for logging here — scope MUST also be
   *  enforced by assertCodingAgentScope/assertBrowserAgentScope in registry.ts). */
  scope?: Record<string, unknown>
}

const APPROVAL_SET: ReadonlySet<string> = new Set(APPROVAL_REQUIRED_ACTIONS)

/** Agent grant flags derived from its registration (deny-by-default). */
function grantFor(agent: AgentRegistration | null | undefined, action: string): boolean {
  if (!agent || agent.status !== 'registered') return false
  switch (action) {
    case 'repo.read':
      return agent.allowedRepos.length > 0
    case 'repo.write':
      // POC: file-writing stays proposal-only for coding agents until the
      // isolated workspace executor lands. Grant exists only if the agent has
      // explicit file globs; APPLYING a write still never happens here.
      return agent.allowedFileGlobs.length > 0
    case 'browser.navigate':
      return agent.allowedUrls.length > 0
    case 'check.run':
      return agent.allowedChecks.length > 0
    case 'build.run':
      return agent.allowedChecks.includes('typecheck') // build depends on it
    case 'evidence.record':
      return true // auditing itself is always permitted (deny-by-default does not apply to logging)
    default:
      return false
  }
}

export function evaluateEngineeringAction(
  actor: EngineeringActor | null | undefined,
  action: string,
  ctx: PermissionContext = {},
): PermissionDecision {
  // The Super Admin gate is upstream; this engine still refuses AI/anonymous actors.
  if (!isStrictSuperAdmin(actor)) {
    return { decision: 'deny', action, reason: 'not_strict_superadmin', alert: true, approvalRequired: false, killSwitched: false }
  }
  const ks = getKillSwitchState()
  if (ks.killSwitched) {
    return { decision: 'deny', action, reason: `kill_switch: ${ks.reason || 'active'}`, alert: true, approvalRequired: false, killSwitched: true }
  }
  if (!ks.enabled) {
    // Fail closed, mirroring the existing engineering agent invariant.
    // Audit infrastructure itself stays available; execution does not.
    return { decision: 'deny', action, reason: 'department_disabled (ENGINEERING_AGENT_ENABLED is not true)', alert: true, approvalRequired: false, killSwitched: false }
  }
  const agent = ctx.agentId ? findAgent(ctx.agentId) ?? null : null

  if (APPROVAL_SET.has(action)) {
    // Approval-required actions can ONLY proceed via a human approval record.
    // Agent grants NEVER unlock them. Executors stop at require_approval.
    return { decision: 'require_approval', action, reason: 'action_requires_human_approval', alert: true, approvalRequired: true, killSwitched: false }
  }
  if (ctx.agentId && !agent) {
    return { decision: 'deny', action, reason: 'agent_not_registered', alert: true, approvalRequired: false, killSwitched: false }
  }
  if (agent && !grantFor(agent, action)) {
    return { decision: 'deny', action, reason: 'agent_grant_not_present', alert: true, approvalRequired: false, killSwitched: false }
  }
  if (!APPROVAL_SET.has(action) && ['repo.read', 'repo.write', 'browser.navigate', 'check.run', 'build.run', 'evidence.record'].includes(action)) {
    return { decision: 'allow', action, reason: 'grant_present', alert: false, approvalRequired: false, killSwitched: false }
  }
  // Unknown / unclassified actions: deny-by-default.
  return { decision: 'deny', action, reason: 'unknown_action_deny_by_default', alert: true, approvalRequired: false, killSwitched: false }
}

/** Evaluate AND audit. Denied/out-of-scope actions are logged and flagged for alerting. */
export async function authorizeAndAudit(
  actor: EngineeringActor | null | undefined,
  action: string,
  ctx: PermissionContext = {},
  database?: any,
): Promise<PermissionDecision & { auditId: string | null }> {
  const decision = evaluateEngineeringAction(actor, action, ctx)
  const outcome = decision.decision === 'allow' ? 'granted' : decision.decision === 'require_approval' ? 'require_approval' : 'denied'
  const auditId = await writeSecDeptAudit(
    {
      actorId: actor?.id,
      action: `permission.${outcome}`,
      entityId: ctx.agentId || action,
      detail: { action, reason: decision.reason, scope: ctx.scope ?? null, approvalRequired: decision.approvalRequired },
    },
    database,
  )
  return { ...decision, auditId }
}
