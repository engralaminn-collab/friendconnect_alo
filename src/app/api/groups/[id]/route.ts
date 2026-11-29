import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { canReadGroup } from '@/lib/authz'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params
    const access = await canReadGroup(me.id, id)
    if (!access.allowed) return errorJson('Forbidden', 403)

    const group = await db.group.findUnique({
      where: { id },
      include: { members: { include: { user: { include: { profile: true } } } } },
    })
    if (!group) return errorJson('Group not found', 404)
    return json({
      group: {
        id: group.id,
        name: group.name,
        description: group.description,
        photoUrl: group.photoUrl,
        createdAt: group.createdAt.toISOString(),
        isMember: true,
        members: group.members.map((m: any) => ({
          id: m.user.id,
          username: m.user.username,
          name: m.user.name,
          photoUrl: m.user.profile?.photoUrl ?? null,
          role: m.role,
        })),
      },
    })
  } catch (error) {
    return handleRouteError(error, '/api/groups/[id]')
  }
}
