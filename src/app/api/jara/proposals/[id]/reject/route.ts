import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { db } from '@/lib/db'
import { typedDb } from '@/lib/db-typed'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const me = await getSessionUser()
  if (!me) return errorJson('Unauthorized', 401)
  if (me.role !== 'admin' && me.role !== 'superadmin') return errorJson('Forbidden — Super Admin only', 403)

  const proposal: any = await typedDb.jaraProposal.findUnique({ where: { id } }).catch(() => null)
  if (!proposal) return errorJson('Proposal not found', 404)
  if (proposal.status !== 'pending') return errorJson(`Proposal already ${proposal.status}`, 409)

  const expiresAt = new Date(proposal.expiresAt).getTime()
  if (Date.now() > expiresAt) {
    try { await typedDb.jaraProposal.update({ where: { id }, data: { status: 'expired' } }) } catch {}
    return errorJson('Proposal has expired', 410)
  }

  await typedDb.jaraProposal.update({ where: { id }, data: { status: 'rejected' } })
  await typedDb.jaraAuditLog.create({
    data: {
      proposalId: id,
      version: proposal.version,
      action: 'reject',
      actorId: me.id,
      actorRole: me.role,
      detail: `Rejected v${proposal.version} by ${me.id}`,
      ip: req.headers.get('x-forwarded-for') || 'unknown',
    },
  })

  return json({ ok: true, proposal: { ...proposal, status: 'rejected' } })
}
