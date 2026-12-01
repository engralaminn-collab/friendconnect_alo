import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { typedDb } from '@/lib/db-typed'
import { isAIConfigured, getAIProvider, getAvailableModels } from '@/lib/ai'
import { JARA_ID } from '@/lib/jara'
import { getVoiceCapability } from '@/lib/jara-voice'
import { getRendererCapability, probeRendererHealth } from '@/lib/jara-renderer'
import { getSmsCapability } from '@/lib/jara-sms'
import { listTools } from '@/lib/jara-tools'
import { guardrailsEnabled } from '@/lib/jara-guardrails'
import { requireSuperAdmin } from '@/lib/jara-admin'

export async function GET() {
  // This payload exposes internal provider/model/SMS/renderer configuration and
  // triggers an outbound renderer probe — owner diagnostics, not a public
  // status page. Super Admin only.
  try {
    await requireSuperAdmin()
  } catch (e: any) {
    return errorJson(e?.message === 'UNAUTHORIZED' ? 'Unauthorized' : 'Forbidden — Super Admin only', e?.status || 403)
  }
  try {
    const liveRow = await typedDb.jaraConfig.findFirst({ where: { isLive: true }, orderBy: { version: 'desc' } }).catch(() => null)
    const live = liveRow || { version: 1, face: 'friendly', background: 'gradient-emerald', theme: 'light', voiceLanguage: 'bn', personality: 'friendly', llmProvider: 'ollama', llmModel: 'llama3.2', isLive: true }

    const [jaraUser, proposalCount, smsConfig] = await Promise.all([
      typedDb.user.findUnique({ where: { id: JARA_ID } }).catch(() => null),
      typedDb.jaraProposal.count({ where: { status: 'pending' } }).catch(() => 0),
      typedDb.jaraSmsConfig.findFirst({ orderBy: { updatedAt: 'desc' } }).catch(() => null),
    ])

    const voice = getVoiceCapability()
    const renderer = getRendererCapability()
    const rendererHealth = await probeRendererHealth()
    const sms = getSmsCapability(smsConfig)

    return json({
      status: jaraUser ? 'healthy' : 'degraded',
      jara: {
        exists: !!jaraUser,
        id: JARA_ID,
        name: jaraUser?.name || 'Jara',
        config: {
          version: live.version,
          face: live.face,
          background: live.background,
          theme: live.theme,
          voiceLanguage: live.voiceLanguage,
          personality: live.personality,
          llmProvider: live.llmProvider,
          llmModel: live.llmModel,
        },
        pendingProposals: proposalCount,
      },
      ai: {
        configured: isAIConfigured(),
        provider: getAIProvider(),
        models: getAvailableModels(),
      },
      voice,
      renderer: { ...renderer, health: rendererHealth },
      sms,
      tools: (() => {
        const tools = listTools()
        return {
          registered: tools.length,
          configured: tools.filter((t) => t.configured).length,
          egress: tools.filter((t) => t.egress).map((t) => t.name),
          consequential: [],
        }
      })(),
      guardrails: { enabled: guardrailsEnabled() },
    })
  } catch (error) {
    // Finding 15: this returned the raw exception message, which is exactly the
    // SQLite/Prisma internals leak `@/lib/api-errors` exists to prevent.
    // `handleRouteError` logs the detail server-side with a requestId and returns
    // a generic body.
    return handleRouteError(error, 'GET /api/jara/health')
  }
}
