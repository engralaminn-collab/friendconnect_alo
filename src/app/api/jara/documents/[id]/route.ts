import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { deleteIndexedDocument } from '@/lib/rag/store'

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const { id } = await params
    const result = await deleteIndexedDocument(id, me.id)
    return json(result)
  } catch (err: any) {
    if (err?.status === 403 || err?.status === 404) return errorJson(err.message, err.status)
    return handleRouteError(err, '/api/jara/documents/[id]')
  }
}
