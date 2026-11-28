import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getCurrentUser } from '@/lib/session'
import { relationshipView } from '@/lib/friendship'
import { handleRouteError } from '@/lib/api-errors'
import { errorJson, json } from '@/lib/serialize'

/**
 * GET /api/users/[id]
 *
 * Public profile plus the viewer's relationship, using the shared state machine
 * so `relation` cannot disagree with `/api/friends`.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getCurrentUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params

    const user = await db.user.findUnique({ where: { id }, include: { profile: true } })
    if (!user) return errorJson('User not found', 404)

    const relation = await relationshipView(me.id, id)
    const isSelf = id === me.id
    const visibility = user.profile?.profileVisibility || 'PUBLIC'

    // Blocked users cannot see profile details or photo; PRIVATE profiles hide
    // details from everyone except the owner; FRIENDS profiles show details only
    // to accepted unblocked friends. Sensitive fields (phone, birthday) are only
    // shown to self or accepted unblocked friends.
    const canViewProfile =
      isSelf ||
      (!relation.isBlocked &&
        (visibility === 'PUBLIC' || (visibility === 'FRIENDS' && relation.isFriend)))
    const canViewSensitive = isSelf || (!relation.isBlocked && relation.isFriend && visibility !== 'PRIVATE')

    const profile = user.profile
    return json({
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        photoUrl: canViewProfile ? (profile?.photoUrl ?? user.avatarUrl ?? null) : null,
        photoFilter: canViewProfile ? (profile?.photoFilter ?? null) : null,
        verified: profile?.verified ?? 'unverified',
        bio: canViewProfile ? (profile?.bio ?? null) : null,
        phone: canViewSensitive ? (profile?.phone ?? null) : null,
        location: canViewProfile ? (profile?.location ?? null) : null,
        birthday: canViewSensitive ? (profile?.birthday ?? null) : null,
        education: canViewProfile ? (profile?.education ?? null) : null,
        work: canViewProfile ? (profile?.work ?? null) : null,
      },
      relation,
      canMessage:
        !relation.isBlocked &&
        (relation.isFriend ||
          profile?.messagePermission === 'EVERYONE' ||
          profile?.messagePermission === 'PUBLIC'),
      canCall:
        !relation.isBlocked &&
        (relation.isFriend ||
          profile?.callPermission === 'EVERYONE' ||
          profile?.callPermission === 'PUBLIC'),
    })
  } catch (error) {
    return handleRouteError(error, 'GET /api/users/[id]')
  }
}
