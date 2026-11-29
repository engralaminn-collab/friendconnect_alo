import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { typedDb } from '@/lib/db-typed'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import {
  ALLOWED_CHECK_SCRIPTS,
  ALLOWED_TOOLS,
  engageEmergencyKillSwitch,
  getKillSwitchState,
  isStrictSuperAdmin,
} from '@/lib/engineering-agent/policy'
import { executeEngineeringAgentTool } from '@/lib/engineering-agent/tools'

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    if (!isStrictSuperAdmin(me)) return errorJson('Forbidden: Super Admin role required', 403)

    const recentAudit = await typedDb.auditLog
      .findMany({
        where: { action: { startsWith: 'eng_agent.' } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      })
      .catch(() => [])

    return json({
      policy: {
        ...getKillSwitchState(),
        allowedTools: ALLOWED_TOOLS,
        allowedChecks: Object.keys(ALLOWED_CHECK_SCRIPTS),
        directWritesPermitted: false,
        deployOrMergePermitted: false,
        humanApprovalRequiredForPatches: true,
      },
      recentAudit,
    })
  } catch (err) {
    return handleRouteError(err, '/api/admin/engineering-agent')
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    if (!isStrictSuperAdmin(me)) return errorJson('Forbidden: Super Admin role required', 403)

    const body = (await req.json().catch(() => null)) as {
      action?: 'kill_switch' | 'tool'
      reason?: string
      tool?: string
      args?: Record<string, unknown>
    } | null
    if (!body) return errorJson('Invalid JSON body', 400)

    if (body.action === 'kill_switch') {
      engageEmergencyKillSwitch(body.reason || `Triggered by ${me.id}`)
      await typedDb.auditLog
        .create({
          data: {
            userId: me.id,
            action: 'eng_agent.kill_switch.engaged',
            entity: 'engineering_agent',
            entityId: 'kill_switch',
            meta: JSON.stringify({ reason: body.reason || 'manual', timestamp: new Date().toISOString() }),
          },
        })
        .catch(() => {})
      return json({ ok: true, killSwitch: getKillSwitchState() })
    }

    const result = await executeEngineeringAgentTool(me, {
      tool: String(body.tool || ''),
      args: body.args || {},
    })
    return json(result)
  } catch (err: any) {
    if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) {
      return errorJson(err.message, err.status)
    }
    if (err instanceof Error && /denied|escapes|forbidden|restricted/i.test(err.message)) {
      return errorJson(err.message, 403)
    }
    return handleRouteError(err, '/api/admin/engineering-agent')
  }
}
