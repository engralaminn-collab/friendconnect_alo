import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { typedDb } from '@/lib/db-typed'
import { getLiveJaraConfig } from '@/lib/jara-admin'
import { getRendererCapability } from '@/lib/jara-renderer'
import { getVoiceCapability } from '@/lib/jara-voice'
import { getJaraMynahCapability } from '@/lib/jara-mynah'
import { getFlashTalkCapability } from '@/lib/jara-flashtalk-renderer'

export async function GET(_req: NextRequest) {
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)
  const cfg = await getLiveJaraConfig()
  const [activeTemp, pendingTemp] = await Promise.all([
    typedDb.jaraCallPresentation.findFirst({ where: { status: 'applied', isTemporary: true }, orderBy: { createdAt: 'desc' }, include: { profile: true } }).catch(() => null),
    typedDb.jaraCallPresentation.findFirst({ where: { status: 'active', isTemporary: true, sessionId: null }, orderBy: { createdAt: 'desc' }, include: { profile: true } }).catch(() => null),
  ])
  return json({
    config: {
      version: cfg?.version,
      isEnabled: cfg?.isEnabled !== false,
      displayName: cfg?.displayName || 'Jara AI',
      background: cfg?.background,
      clothing: cfg?.clothing,
      voiceLanguage: cfg?.voiceLanguage,
      voiceModel: cfg?.voiceModel,
      personality: cfg?.personality,
      communicationStyle: cfg?.communicationStyle,
    },
    temporary: {
      pendingNextCall: pendingTemp ? { id: pendingTemp.id, profileId: pendingTemp.profileId, expiresAt: pendingTemp.expiresAt, profile: pendingTemp.profile } : null,
      active: activeTemp ? { id: activeTemp.id, sessionId: activeTemp.sessionId, profileId: activeTemp.profileId, profile: activeTemp.profile } : null,
    },
    renderer: getRendererCapability(),
    avatar: getJaraMynahCapability(),
    // Audio-driven server renderer (OmniRT / OpenTalking FlashTalk). Reports
    // configuration only; a live handshake is the sole proof it works.
    flashTalk: getFlashTalkCapability(),
    voice: getVoiceCapability(),
  })
}