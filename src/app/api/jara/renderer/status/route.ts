import { json, errorJson } from '@/lib/serialize'
import { getRendererCapability, probeRendererHealth } from '@/lib/jara-renderer'
import { requireSuperAdmin } from '@/lib/jara-admin'

export async function GET() {
  // This triggers an outbound renderer probe and exposes renderer configuration.
  // It is an owner diagnostic, not a public status page. Super Admin only.
  try {
    await requireSuperAdmin()
  } catch (e: any) {
    return errorJson(e?.message === 'UNAUTHORIZED' ? 'Unauthorized' : 'Forbidden — Super Admin only', e?.status || 403)
  }
  const renderer = getRendererCapability()
  const health = await probeRendererHealth()
  return json({ renderer, health })
}
