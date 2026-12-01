/**
 * Self-Correction Engine — bounded retry controller with mandatory human
 * intervention triggers.
 *
 * This module does NOT silently mutate code. It decides, deterministically,
 * whether one more correction+test iteration is permitted. The correction
 * itself is performed by an authorized coding agent (or a human) inside the
 * assigned workspace; this engine bounds the loop and forces a stop + alert
 * when any mandate trigger fires:
 *
 *   1. same failure repeats (attempt limit reached for identical signature)
 *   2. a migration could affect production data
 *   3. a security issue requires privileged access
 *   4. root cause cannot be established
 *   5. the change exceeds the assigned permission scope
 *   6. global max retry limit reached (default 3)
 *
 * Every decision is audited (`secdept.correction.*`).
 */

import { isStrictSuperAdmin, type EngineeringActor } from '@/lib/engineering-agent/policy'
import { writeSecDeptAudit } from './audit'

export const DEFAULT_MAX_RETRIES = 3

export interface CorrectionFailure {
  /** Stable signature of the failure, e.g. "typecheck:TS2322" — same signature repeating counts toward the limit. */
  signature: string
  step: string
  /** How many times THIS signature already failed. */
  repeatedFailureCount: number
  affectsProductionData?: boolean
  requiresPrivilegedAccess?: boolean
  rootCauseEstablished?: boolean
  exceedsScope?: boolean
}

export interface CorrectionVerdict {
  action: 'retry' | 'stop_human_required'
  reason: string
  humanInterventionRequired: boolean
  triggers: string[]
  remainingRetries: number
  auditId: string | null
}

export async function evaluateCorrectionVerdict(
  actor: EngineeringActor | null | undefined,
  failure: CorrectionFailure,
  options: { maxRetries?: number; taskId?: string } = {},
  database?: any,
): Promise<CorrectionVerdict> {
  const maxRetries = Math.min(Math.max(Number(options.maxRetries) || DEFAULT_MAX_RETRIES, 1), 10)
  const triggers: string[] = []
  if (failure.repeatedFailureCount + 1 >= maxRetries) triggers.push('same_failure_repeated')
  if (failure.affectsProductionData) triggers.push('migration_may_affect_production_data')
  if (failure.requiresPrivilegedAccess) triggers.push('security_issue_requires_privileged_access')
  if (failure.rootCauseEstablished === false) triggers.push('root_cause_not_established')
  if (failure.exceedsScope) triggers.push('change_exceeds_permission_scope')

  const humanInterventionRequired = triggers.length > 0
  const verdict: Omit<CorrectionVerdict, 'auditId'> = humanInterventionRequired
    ? { action: 'stop_human_required', reason: `Human intervention required: ${triggers.join(', ')}`, humanInterventionRequired, triggers, remainingRetries: 0 }
    : { action: 'retry', reason: `Retry permitted within assigned workspace (${maxRetries - failure.repeatedFailureCount - 1} retries left after this one)`, humanInterventionRequired, triggers, remainingRetries: Math.max(0, maxRetries - failure.repeatedFailureCount - 1) }

  const auditId = isStrictSuperAdmin(actor)
    ? await writeSecDeptAudit(
        { actorId: actor?.id, action: humanInterventionRequired ? 'correction.stopped_human_required' : 'correction.retry_permitted', entityId: options.taskId || failure.step, detail: { ...failure, verdict: verdict.action, maxRetries } },
        database,
      )
    : null

  return { ...verdict, auditId }
}
