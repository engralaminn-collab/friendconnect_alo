import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { errorJson, json } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { revokeStoryGrants } from '@/lib/file-access'

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params
    const story = await db.story.findUnique({ where: { id } })
    if (!story) return errorJson('Story not found', 404)
    if (story.userId !== me.id) return errorJson('Forbidden', 403)

    await db.story.delete({ where: { id } })
    await revokeStoryGrants(story)
    return json({ ok: true })
  } catch (error) {
    return handleRouteError(error, 'DELETE /api/stories/[id]')
  }
}
