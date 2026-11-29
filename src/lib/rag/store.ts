/**
 * Privacy-aware, permission-enforced RAG document store.
 *
 * Persists document metadata & indexed chunks in `JaraKnowledgeSource`
 * (using `sourceType: 'rag_doc'` and structured JSON in `content`) and logs
 * ingestion/revocation actions in `AuditLog`.
 *
 * Authorization guarantees (checked live on EVERY retrieval):
 *   - `scope === 'private'`: ONLY `ownerId === actorUserId`.
 *   - `scope === 'group'`: requires active `GroupMember` row for `actorUserId`
 *     AND no active `Block` in either direction between `actorUserId` and `ownerId`.
 *   - `scope === 'shared'`: requires `ownerId === actorUserId` OR active
 *     `FileAccess` grant for `actorUserId` AND no active `Block`.
 *   - Deleting a document immediately removes its `JaraKnowledgeSource` row
 *     and evicts its chunks from the index.
 */

import { db } from '../db'
import { extractDocumentText, type SupportedDocKind } from './extractors'
import { chunkSections, type DocumentChunk } from './chunker'
import { cosineSimilarity, embedTextLocalFirst, tokenizeForRetrieval } from './embeddings'

export type RagScope = 'private' | 'group' | 'shared'

export interface IndexedChunk extends DocumentChunk {
  vector: number[]
}

export interface StoredRagDocument {
  id: string
  title: string
  filename: string
  kind: SupportedDocKind
  mimeType: string
  ownerId: string
  scope: RagScope
  groupId: string | null
  fileUrl: string | null
  embeddingProvider: 'ollama' | 'local-hash'
  chunkCount: number
  injectionChunks: number
  createdAt: string
  chunks: IndexedChunk[]
}

export interface RagDocumentSummary {
  id: string
  title: string
  filename: string
  kind: SupportedDocKind
  scope: RagScope
  groupId: string | null
  ownerId: string
  chunkCount: number
  injectionChunks: number
  embeddingProvider: 'ollama' | 'local-hash'
  createdAt: string
}

export interface RetrievedChunkMatch {
  documentId: string
  documentTitle: string
  filename: string
  scope: RagScope
  pageOrSection: string
  chunkIndex: number
  content: string
  score: number
  injectionFlagged: boolean
}

const RAG_SOURCE_TYPE = 'rag_doc'

function parseStoredPayload(row: any): StoredRagDocument | null {
  if (!row?.content) return null
  try {
    const parsed = JSON.parse(row.content)
    if (parsed && parsed.v === 1 && Array.isArray(parsed.chunks)) {
      return {
        id: row.id,
        title: row.title,
        filename: parsed.filename || row.title,
        kind: parsed.kind || 'txt',
        mimeType: parsed.mimeType || 'text/plain',
        ownerId: parsed.ownerId || row.createdBy || '',
        scope: parsed.scope || 'private',
        groupId: parsed.groupId || null,
        fileUrl: row.sourceUrl || null,
        embeddingProvider: parsed.embeddingProvider || 'local-hash',
        chunkCount: parsed.chunks.length,
        injectionChunks: parsed.chunks.filter((c: IndexedChunk) => c.injectionFlagged).length,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
        chunks: parsed.chunks,
      }
    }
  } catch {}
  return null
}

async function isBlockedBetween(database: any, userA: string, userB: string): Promise<boolean> {
  if (!userA || !userB || userA === userB) return false
  const block = await database.block
    .findFirst({
      where: {
        OR: [
          { fromId: userA, toId: userB },
          { fromId: userB, toId: userA },
        ],
      },
      select: { id: true },
    })
    .catch(() => null)
  return Boolean(block)
}

/**
 * Live per-request retrieval authorization.
 * Never trusts stale tags or client hints — checks current DB membership & blocks.
 */
export async function canRetrieveDocument(
  database: any,
  doc: Pick<StoredRagDocument, 'ownerId' | 'scope' | 'groupId' | 'fileUrl'>,
  actorUserId: string,
): Promise<boolean> {
  if (!actorUserId) return false
  if (doc.ownerId === actorUserId) return true
  if (doc.scope === 'private') return false

  // Blocks always override shared/group document access between owner and requester
  if (await isBlockedBetween(database, actorUserId, doc.ownerId)) return false

  if (doc.scope === 'group') {
    if (!doc.groupId) return false
    const membership = await database.groupMember
      .findUnique({
        where: { groupId_userId: { groupId: doc.groupId, userId: actorUserId } },
        select: { id: true },
      })
      .catch(() => null)
    return Boolean(membership)
  }

  if (doc.scope === 'shared' && doc.fileUrl) {
    const grant = await database.fileAccess
      .findUnique({
        where: { fileUrl_userId: { fileUrl: doc.fileUrl, userId: actorUserId } },
        select: { id: true, expiresAt: true, source: true },
      })
      .catch(() => null)
    if (!grant) return false
    if (grant.expiresAt && new Date(grant.expiresAt).getTime() <= Date.now()) return false

    // Peer-shared documents (e.g. friend/story/message grants) also require an
    // active ACCEPTED friendship so unfriending immediately revokes RAG retrieval.
    const source = String(grant.source || '').toLowerCase()
    if (source !== 'group' && source !== 'profile_public' && source !== 'explicit') {
      const friendship = await database.friendship
        .findFirst({
          where: {
            status: 'ACCEPTED',
            OR: [
              { requesterId: actorUserId, receiverId: doc.ownerId },
              { requesterId: doc.ownerId, receiverId: actorUserId },
            ],
          },
          select: { id: true },
        })
        .catch(() => null)
      if (!friendship) return false
    }
    return true
  }

  return false
}

export async function ingestDocument(
  params: {
    ownerId: string
    filename: string
    title?: string
    declaredMime?: string
    buffer: Buffer
    scope?: RagScope
    groupId?: string | null
    fileUrl?: string | null
  },
  database: any = db,
): Promise<RagDocumentSummary> {
  const scope: RagScope = params.scope || 'private'
  if (scope === 'group') {
    if (!params.groupId) throw new Error('groupId is required for group-scoped documents')
    const member = await database.groupMember
      .findUnique({
        where: { groupId_userId: { groupId: params.groupId, userId: params.ownerId } },
        select: { id: true },
      })
      .catch(() => null)
    if (!member) throw Object.assign(new Error('Forbidden: not a member of the target group'), { status: 403 })
  }

  const extracted = extractDocumentText(params.buffer, params.filename, params.declaredMime)
  const rawChunks = chunkSections(extracted.sections)
  const chunks: IndexedChunk[] = []
  let embeddingProvider: 'ollama' | 'local-hash' = 'local-hash'

  for (const ch of rawChunks) {
    const emb = await embedTextLocalFirst(ch.content)
    embeddingProvider = emb.provider
    chunks.push({ ...ch, vector: emb.vector })
  }

  const title = (params.title || params.filename).trim().slice(0, 180)
  const payload = {
    v: 1,
    filename: params.filename,
    kind: extracted.kind,
    mimeType: extracted.mimeType,
    ownerId: params.ownerId,
    scope,
    groupId: scope === 'group' ? params.groupId : null,
    embeddingProvider,
    chunks,
  }

  const created = await database.jaraKnowledgeSource.create({
    data: {
      title,
      sourceType: RAG_SOURCE_TYPE,
      content: JSON.stringify(payload),
      sourceUrl: params.fileUrl || null,
      tags: JSON.stringify([`scope:${scope}`, `owner:${params.ownerId}`, ...(params.groupId ? [`group:${params.groupId}`] : [])]),
      isApproved: true,
      approvedBy: params.ownerId,
      approvedAt: new Date(),
      status: 'approved',
      createdBy: params.ownerId,
      updatedBy: params.ownerId,
    },
  })

  await database.auditLog
    ?.create({
      data: {
        userId: params.ownerId,
        action: 'rag.document.ingested',
        entity: 'rag_document',
        entityId: created.id,
        meta: JSON.stringify({ filename: params.filename, kind: extracted.kind, scope, groupId: params.groupId || null, chunks: chunks.length }),
      },
    })
    .catch(() => {})

  return {
    id: created.id,
    title,
    filename: params.filename,
    kind: extracted.kind,
    scope,
    groupId: scope === 'group' ? (params.groupId ?? null) : null,
    ownerId: params.ownerId,
    chunkCount: chunks.length,
    injectionChunks: chunks.filter((c) => c.injectionFlagged).length,
    embeddingProvider,
    createdAt: created.createdAt ? new Date(created.createdAt).toISOString() : new Date().toISOString(),
  }
}

export async function listAuthorizedDocuments(
  actorUserId: string,
  database: any = db,
): Promise<RagDocumentSummary[]> {
  const rows = await database.jaraKnowledgeSource.findMany({
    where: { sourceType: RAG_SOURCE_TYPE, status: 'approved' },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  const out: RagDocumentSummary[] = []
  for (const row of rows) {
    const doc = parseStoredPayload(row)
    if (!doc) continue
    if (!(await canRetrieveDocument(database, doc, actorUserId))) continue
    out.push({
      id: doc.id,
      title: doc.title,
      filename: doc.filename,
      kind: doc.kind,
      scope: doc.scope,
      groupId: doc.groupId,
      ownerId: doc.ownerId,
      chunkCount: doc.chunkCount,
      injectionChunks: doc.injectionChunks,
      embeddingProvider: doc.embeddingProvider,
      createdAt: doc.createdAt,
    })
  }
  return out
}

export async function deleteIndexedDocument(
  documentId: string,
  actorUserId: string,
  database: any = db,
): Promise<{ deleted: boolean }> {
  const row = await database.jaraKnowledgeSource.findUnique({ where: { id: documentId } })
  if (!row || row.sourceType !== RAG_SOURCE_TYPE) {
    throw Object.assign(new Error('Document not found'), { status: 404 })
  }
  const doc = parseStoredPayload(row)
  if (!doc || doc.ownerId !== actorUserId) {
    throw Object.assign(new Error('Forbidden: only the document owner can delete it'), { status: 403 })
  }

  await database.jaraKnowledgeSource.delete({ where: { id: documentId } })
  await database.auditLog
    ?.create({
      data: {
        userId: actorUserId,
        action: 'rag.document.deleted',
        entity: 'rag_document',
        entityId: documentId,
        meta: JSON.stringify({ filename: doc.filename, scope: doc.scope }),
      },
    })
    .catch(() => {})
  return { deleted: true }
}

export async function retrieveAuthorizedChunks(
  params: {
    actorUserId: string
    query: string
    topK?: number
    documentIds?: string[]
    groupId?: string
  },
  database: any = db,
): Promise<RetrievedChunkMatch[]> {
  const topK = Math.min(Math.max(params.topK ?? 5, 1), 12)
  const queryText = params.query.trim()
  if (!queryText) return []

  const where: any = { sourceType: RAG_SOURCE_TYPE, status: 'approved' }
  if (params.documentIds && params.documentIds.length > 0) {
    where.id = { in: params.documentIds }
  }
  const rows = await database.jaraKnowledgeSource.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200,
  })

  const queryEmb = await embedTextLocalFirst(queryText)
  const queryTokens = new Set(tokenizeForRetrieval(queryText))
  const scored: RetrievedChunkMatch[] = []

  for (const row of rows) {
    const doc = parseStoredPayload(row)
    if (!doc) continue
    if (params.groupId && doc.groupId !== params.groupId) continue
    // Enforce live authorization BEFORE reading or scoring any chunks
    if (!(await canRetrieveDocument(database, doc, params.actorUserId))) continue

    for (const chunk of doc.chunks) {
      const vecScore =
        chunk.vector.length === queryEmb.vector.length
          ? cosineSimilarity(queryEmb.vector, chunk.vector)
          : 0
      // Combine vector similarity with normalized lexical overlap for precision
      let overlap = 0
      if (queryTokens.size > 0) {
        const chunkTokens = new Set(tokenizeForRetrieval(chunk.content))
        for (const t of queryTokens) {
          if (chunkTokens.has(t)) overlap += 1
        }
        overlap = overlap / queryTokens.size
      }
      const score = Number((vecScore * 0.65 + overlap * 0.35).toFixed(4))
      if ((overlap > 0 && score > 0.08) || vecScore >= 0.3) {
        scored.push({
          documentId: doc.id,
          documentTitle: doc.title,
          filename: doc.filename,
          scope: doc.scope,
          pageOrSection: chunk.pageOrSection,
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          score,
          injectionFlagged: chunk.injectionFlagged,
        })
      }
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, topK)
}
