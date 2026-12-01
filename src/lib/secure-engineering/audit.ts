/**
 * Shared immutable audit writer for the Secure AI Coding & Browser Verification
 * Department. Every decision, command, evidence record and approval — allowed,
 * denied or kill-switched — is persisted to the existing immutable `AuditLog`
 * table under the `secdept.*` action namespace. No new tables are required and
 * nothing here can bypass the Super Admin gate upstream.
 *
 * Security invariants:
 *  - Secrets are redacted before persistence (reuses the engineering-agent
 *    redaction patterns).
 *  - Best-effort FK fallback: if the actor id is not a persisted User row the
 *    record is still written with `userId: null` rather than dropped.
 *  - Audit failures never throw to the caller — but every caller treats a
 *    missing audit id as suspicious and surfaces it in results.
 */

import { db as typedDbClient } from '@/lib/db'
import { redactSecrets } from '@/lib/engineering-agent/policy'

export interface SecDeptAuditEvent {
  actorId?: string | null
  /** Dotted action suffix; stored as `secdept.<action>`. */
  action: string
  entityId?: string | null
  detail?: Record<string, unknown>
}

export async function writeSecDeptAudit(
  event: SecDeptAuditEvent,
  database: any = typedDbClient,
): Promise<string | null> {
  const actorId = event.actorId && event.actorId !== 'unauthenticated' ? event.actorId : null
  const meta = redactSecrets(
    JSON.stringify({
      actorId: actorId || 'unauthenticated',
      ...(event.detail || {}),
      timestamp: new Date().toISOString(),
    }),
  ).slice(0, 4000)
  const payload = {
    userId: actorId,
    action: `secdept.${event.action}`,
    entity: 'secure_engineering_dept',
    entityId: (event.entityId || event.action).slice(0, 180),
    meta,
  }
  try {
    const row = await database.auditLog.create({ data: payload })
    return row?.id || null
  } catch {
    try {
      const row = await database.auditLog.create({ data: { ...payload, userId: null } })
      return row?.id || null
    } catch {
      return null
    }
  }
}
