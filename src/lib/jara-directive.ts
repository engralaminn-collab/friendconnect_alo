import { db } from '@/lib/db'
import type { JaraActiveDirective } from '@/lib/jara-prompt'

export const DIRECTIVE_KEY = 'super_admin_active_directive'

export async function getActiveDirective(): Promise<JaraActiveDirective | null> {
  try {
    const row = await db.jaraMemory.findFirst({
      where: { key: DIRECTIVE_KEY },
      orderBy: { updatedAt: 'desc' },
    })
    if (!row?.value) return null
    try {
      return JSON.parse(row.value) as JaraActiveDirective
    } catch {
      return { instructions: row.value }
    }
  } catch {
    return null
  }
}
