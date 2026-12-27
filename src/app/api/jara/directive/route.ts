import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'

const DIRECTIVE_KEY = 'super_admin_active_directive'

function isSuperAdmin(user: any): boolean {
  const superAdminId = process.env.SUPER_ADMIN_ID || ''
  const superAdminEmail = (process.env.SUPER_ADMIN_EMAIL || '').toLowerCase()
  if (!user) return false
  if (superAdminId && user.id === superAdminId) return true
  if (superAdminEmail && String(user.email || '').toLowerCase() === superAdminEmail) return true
  return user.role === 'SUPER_ADMIN' || user.role === 'super_admin'
}

export async function GET() {
  const user = await getSessionUser().catch(() => null)
  if (!user) return errorJson('Unauthorized', 401)
  if (!isSuperAdmin(user)) return errorJson('Forbidden', 403)

  const row = await db.jaraMemory.findFirst({
    where: { key: DIRECTIVE_KEY },
    orderBy: { updatedAt: 'desc' },
  }).catch(() => null)

  let directive: Record<string, any> | null = null
  if (row?.value) {
    try { directive = JSON.parse(row.value) } catch { directive = { instructions: row.value } }
  }
  return json({ ok: true, directive })
}

export async function POST(req: NextRequest) {
  const user = await getSessionUser().catch(() => null)
  if (!user) return errorJson('Unauthorized', 401)
  if (!isSuperAdmin(user)) return errorJson('Forbidden — only Super Admin can update Jara directives.', 403)

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return errorJson('Invalid JSON payload', 400)

  const directive = {
    environment: String(body.environment || '').trim() || null,
    background: String(body.background || '').trim() || null,
    dressUp: String(body.dressUp || '').trim() || null,
    tone: String(body.tone || '').trim() || null,
    rolePlay: String(body.rolePlay || '').trim() || null,
    instructions: String(body.instructions || '').trim() || null,
    updatedBy: user.id,
    updatedAt: new Date().toISOString(),
  }

  const existing = await db.jaraMemory.findFirst({ where: { key: DIRECTIVE_KEY } }).catch(() => null)
  if (existing) {
    await db.jaraMemory.update({
      where: { id: existing.id },
      data: { value: JSON.stringify(directive) },
    })
  } else {
    await db.jaraMemory.create({
      data: { userId: user.id, key: DIRECTIVE_KEY, value: JSON.stringify(directive) },
    })
  }

  return json({ ok: true, directive })
}
