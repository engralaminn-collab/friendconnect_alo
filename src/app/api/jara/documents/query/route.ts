import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { queryDocumentsWithRag } from '@/lib/rag/query'

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)

    const body = (await req.json().catch(() => null)) as {
      question?: string
      topK?: number
      documentIds?: string[]
      groupId?: string
    } | null
    const question = typeof body?.question === 'string' ? body.question.trim() : ''
    if (!question) return errorJson('question is required', 400)

    const result = await queryDocumentsWithRag({
      actorUserId: me.id,
      question,
      topK: body?.topK,
      documentIds: Array.isArray(body?.documentIds) ? body.documentIds.map(String) : undefined,
      groupId: typeof body?.groupId === 'string' ? body.groupId : undefined,
    })
    return json(result)
  } catch (err) {
    return handleRouteError(err, '/api/jara/documents/query')
  }
}
