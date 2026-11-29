/**
 * Local-first embedding generator & cosine similarity scorer for RAG.
 *
 * - Prefers local Ollama `/api/embeddings` when `OLLAMA_URL` is configured and
 *   verified local (`isPrivateEndpoint`), never sending private documents to
 *   cloud embedding APIs.
 * - Falls back deterministically to a pure local 256-dim signed feature-hashing
 *   unigram+bigram L2-normalized vector so retrieval works offline with zero
 *   external secrets or network dependencies.
 */

import { isPrivateEndpoint } from '../ai-gateway'

export const LOCAL_VECTOR_DIM = 256

export interface EmbeddingResult {
  vector: number[]
  provider: 'ollama' | 'local-hash'
}

function fnv1a32(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function tokenizeForRetrieval(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
}

export function computeLocalHashEmbedding(text: string, dim = LOCAL_VECTOR_DIM): number[] {
  const vec = new Array<number>(dim).fill(0)
  const tokens = tokenizeForRetrieval(text)
  if (tokens.length === 0) return vec

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    const h = fnv1a32(tok)
    const idx = h % dim
    const sign = (h & 1) === 0 ? 1 : -1
    vec[idx] += sign
    // Add word bigram feature for stronger phrase discrimination
    if (i + 1 < tokens.length) {
      const bg = `${tok}_${tokens[i + 1]}`
      const bh = fnv1a32(bg)
      vec[bh % dim] += ((bh & 1) === 0 ? 1 : -1) * 0.7
    }
  }

  let norm = 0
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm)
  if (norm > 0) {
    for (let i = 0; i < dim; i++) vec[i] = Number((vec[i] / norm).toFixed(6))
  }
  return vec
}

export async function embedTextLocalFirst(
  text: string,
  opts: { timeoutMs?: number } = {},
): Promise<EmbeddingResult> {
  const ollamaUrl = (process.env.OLLAMA_URL || '').trim()
  const embedModel = (process.env.OLLAMA_EMBED_MODEL || '').trim()
  if (ollamaUrl && embedModel && isPrivateEndpoint(ollamaUrl)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000)
    try {
      const res = await fetch(`${ollamaUrl.replace(/\/$/, '')}/api/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: embedModel, prompt: text.slice(0, 4000) }),
        signal: controller.signal,
      })
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { embedding?: number[] } | null
        if (Array.isArray(body?.embedding) && body.embedding.length > 0) {
          return { vector: body.embedding, provider: 'ollama' }
        }
      }
    } catch {
      // Deterministic local fallback below
    } finally {
      clearTimeout(timer)
    }
  }
  return { vector: computeLocalHashEmbedding(text), provider: 'local-hash' }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 0 ? dot / denom : 0
}
