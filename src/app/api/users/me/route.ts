import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { ensureProfile, errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { extractInternalFileUrl, revokeProfilePublicGrants } from '@/lib/file-access'

const RESERVED_USERNAMES = new Set(['jara', 'jara_ai', 'system', 'admin', 'support'])
const ALLOWED_VISIBILITY = new Set(['PUBLIC', 'FRIENDS', 'PRIVATE'])
const ALLOWED_PERMISSIONS = new Set(['EVERYONE', 'PUBLIC', 'FRIENDS', 'NOBODY'])
const USERNAME_RE = /^[a-z0-9_]{3,32}$/

function isSafePhotoUrl(val: string | null): boolean {
  if (val === null || val === '') return true
  if (val.startsWith('/api/files/')) return extractInternalFileUrl(val) !== null
  try {
    const u = new URL(val)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

export async function PUT(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') return errorJson('Invalid JSON body', 400)
    await ensureProfile(me.id)

    const existingProfile = await db.profile.findUnique({ where: { userId: me.id } })

    const name = body.name !== undefined ? String(body.name).trim() : undefined
    if (name !== undefined && (name.length < 2 || name.length > 60)) {
      return errorJson('Name must be between 2 and 60 characters', 400)
    }

    const username = body.username !== undefined ? String(body.username).trim().toLowerCase() : undefined
    if (username !== undefined && username !== me.username) {
      if (!USERNAME_RE.test(username)) {
        return errorJson('Username must be 3–32 lowercase letters, numbers, or underscores', 400)
      }
      if (RESERVED_USERNAMES.has(username)) {
        return errorJson('That username is reserved', 403)
      }
      const clash = await db.user.findUnique({ where: { username } })
      if (clash) return errorJson('Username already taken', 409)
    }

    const profileData: Record<string, string | boolean | null> = {}

    if (body.photoUrl !== undefined) {
      const photoUrl = body.photoUrl === null || body.photoUrl === '' ? null : String(body.photoUrl).trim()
      if (photoUrl !== null && (photoUrl.length > 500 || !isSafePhotoUrl(photoUrl))) {
        return errorJson('Invalid photoUrl', 400)
      }
      if (photoUrl && photoUrl.startsWith('/api/files/')) {
        const canonical = extractInternalFileUrl(photoUrl)
        const owned = canonical
          ? await db.file.findFirst({ where: { url: canonical, ownerId: me.id }, select: { id: true, url: true } })
          : null
        if (!owned) {
          return errorJson('Photo file not found or not owned by user', 403)
        }
        profileData.photoUrl = owned.url
      } else {
        profileData.photoUrl = photoUrl
      }
    }

    if (body.profileVisibility !== undefined) {
      const vis = String(body.profileVisibility).trim().toUpperCase()
      if (!ALLOWED_VISIBILITY.has(vis)) {
        return errorJson('profileVisibility must be PUBLIC, FRIENDS, or PRIVATE', 400)
      }
      profileData.profileVisibility = vis
    }

    if (body.messagePermission !== undefined) {
      const perm = String(body.messagePermission).trim().toUpperCase()
      if (!ALLOWED_PERMISSIONS.has(perm)) {
        return errorJson('Invalid messagePermission', 400)
      }
      profileData.messagePermission = perm
    }

    if (body.callPermission !== undefined) {
      const perm = String(body.callPermission).trim().toUpperCase()
      if (!ALLOWED_PERMISSIONS.has(perm)) {
        return errorJson('Invalid callPermission', 400)
      }
      profileData.callPermission = perm
    }

    const textLimits: Record<string, number> = {
      bio: 200,
      phone: 40,
      location: 120,
      birthday: 40,
      education: 160,
      work: 160,
      photoFilter: 40,
    }
    for (const [key, maxLen] of Object.entries(textLimits)) {
      if (body[key] !== undefined) {
        const val = body[key] === null || body[key] === '' ? null : String(body[key]).trim()
        if (val !== null && val.length > maxLen) {
          return errorJson(`${key} must be at most ${maxLen} characters`, 400)
        }
        profileData[key] = val
      }
    }

    if (typeof body.readReceipts === 'boolean') {
      profileData.readReceipts = body.readReceipts
    }

    const userUpdate: Record<string, unknown> = {}
    if (name !== undefined) userUpdate.name = name
    if (username !== undefined && username !== me.username) userUpdate.username = username
    if (profileData.photoUrl !== undefined) userUpdate.avatarUrl = profileData.photoUrl
    if (Object.keys(userUpdate).length > 0) {
      await db.user.update({ where: { id: me.id }, data: userUpdate })
    }

    if (Object.keys(profileData).length > 0) {
      await db.profile.update({ where: { userId: me.id }, data: profileData })
    }

    const prevPhoto = existingProfile?.photoUrl ?? null
    const nextPhoto = profileData.photoUrl !== undefined ? (profileData.photoUrl as string | null) : prevPhoto
    const visibilityRestricted =
      profileData.profileVisibility !== undefined && profileData.profileVisibility !== 'PUBLIC'
    const photoChanged = prevPhoto && nextPhoto !== prevPhoto
    if (visibilityRestricted || photoChanged) {
      await revokeProfilePublicGrants(me.id, db, prevPhoto ? [prevPhoto] : [])
    }

    const updated = await db.user.findUnique({ where: { id: me.id }, include: { profile: true } })
    return json({
      user: {
        id: updated!.id,
        email: updated!.email,
        username: updated!.username,
        name: updated!.name,
        profile: updated!.profile
          ? {
              photoUrl: updated!.profile.photoUrl,
              bio: updated!.profile.bio,
              phone: updated!.profile.phone,
              location: updated!.profile.location,
              birthday: updated!.profile.birthday,
              education: updated!.profile.education,
              work: updated!.profile.work,
              profileVisibility: updated!.profile.profileVisibility,
              messagePermission: updated!.profile.messagePermission,
              callPermission: updated!.profile.callPermission,
              readReceipts: updated!.profile.readReceipts,
              photoFilter: updated!.profile.photoFilter,
              verified: updated!.profile.verified,
              lastSeen: updated!.profile.lastSeen?.toISOString(),
            }
          : null,
      },
    })
  } catch (error) {
    return handleRouteError(error, '/api/users/me')
  }
}
