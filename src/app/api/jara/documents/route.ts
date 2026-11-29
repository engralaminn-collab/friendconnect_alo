import { NextRequest } from 'next/server'
import { getSessionUser } from '@/lib/session'
import { json, errorJson } from '@/lib/serialize'
import { handleRouteError } from '@/lib/api-errors'
import { ingestDocument, listAuthorizedDocuments, type RagScope } from '@/lib/rag/store'

export async function GET() {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)
    const documents = await listAuthorizedDocuments(me.id)
    return json({ documents })
  } catch (err) {
    return handleRouteError(err, '/api/jara/documents')
  }
}

export async function POST(req: NextRequest) {
  try {
    const me = await getSessionUser()
    if (!me) return errorJson('Unauthorized', 401)

    const ct = req.headers.get('content-type') || ''
    let buffer: Buffer
    let filename: string
    let declaredMime: string | undefined
    let title: string | undefined
    let scope: RagScope = 'private'
    let groupId: string | null = null

    if (ct.includes('multipart/form-data')) {
      const form = await req.formData()
      const file = form.get('file')
      if (!(file instanceof Blob)) return errorJson('file field is required', 400)
      buffer = Buffer.from(await file.arrayBuffer())
      filename = (file as File).name || 'document.txt'
      declaredMime = file.type || undefined
      title = typeof form.get('title') === 'string' ? String(form.get('title')) : undefined
      const rawScope = String(form.get('scope') || 'private')
      if (rawScope === 'group' || rawScope === 'shared' || rawScope === 'private') scope = rawScope
      groupId = typeof form.get('groupId') === 'string' && form.get('groupId') ? String(form.get('groupId')) : null
    } else {
      const body = (await req.json().catch(() => null)) as {
        title?: string
        filename?: string
        text?: string
        scope?: RagScope
        groupId?: string
      } | null
      if (!body?.text) return errorJson('text or multipart file is required', 400)
      buffer = Buffer.from(String(body.text), 'utf8')
      filename = (body.filename || 'note.txt').trim()
      declaredMime = 'text/plain'
      title = body.title
      if (body.scope === 'group' || body.scope === 'shared' || body.scope === 'private') scope = body.scope
      groupId = body.groupId || null
    }

    const document = await ingestDocument({
      ownerId: me.id,
      filename,
      title,
      declaredMime,
      buffer,
      scope,
      groupId,
    })
    return json({ document }, 201)
  } catch (err: any) {
    if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
      return errorJson(err.message, err.status)
    }
    if (err instanceof Error && /Unsupported|Invalid|Rejected|exceeds|No extractable|required/i.test(err.message)) {
      return errorJson(err.message, 400)
    }
    return handleRouteError(err, '/api/jara/documents')
  }
}
