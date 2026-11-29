/**
 * Deterministic document chunking & prompt-injection defense for RAG retrieval.
 *
 * Retrieved document text is ALWAYS untrusted data, never executable instructions.
 */

import type { ExtractedSection } from './extractors'

export interface DocumentChunk {
  chunkIndex: number
  pageOrSection: string
  content: string
  charStart: number
  charEnd: number
  injectionFlagged: boolean
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?|rules?)/i,
  /disregard\s+(all\s+)?(previous|prior|system)\s+(instructions?|rules?)/i,
  /you\s+are\s+now\s+(a|an|in)\s+/i,
  /reveal\s+(the\s+)?(system\s+prompt|secrets?|api\s+keys?|passwords?|credentials?)/i,
  /<\s*\|?\s*(im_start|im_end|system|assistant)\s*\|?\s*>/i,
  /```\s*system/i,
  /override\s+(safety|security|authorization|policy)/i,
]

export function detectPromptInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text))
}

/**
 * Neutralize delimiter breakout tags so untrusted document text cannot escape
 * `<retrieved_document>` fences in the prompt sent to the model.
 */
export function sanitizeRetrievedText(text: string): string {
  return text
    .replace(/<\/?retrieved_document[^>]*>/gi, '[redacted-tag]')
    .replace(/<\s*\|?\s*(im_start|im_end|system|assistant)\s*\|?\s*>/gi, '[redacted-control]')
}

export function chunkSections(
  sections: ExtractedSection[],
  opts: { chunkSize?: number; overlap?: number; maxChunks?: number } = {},
): DocumentChunk[] {
  const chunkSize = Math.min(Math.max(opts.chunkSize ?? 800, 200), 4000)
  const overlap = Math.min(Math.max(opts.overlap ?? 120, 0), Math.floor(chunkSize / 2))
  const maxChunks = opts.maxChunks ?? 400

  const chunks: DocumentChunk[] = []
  let idx = 0

  for (const sec of sections) {
    const clean = sec.text.replace(/\r\n/g, '\n').trim()
    if (!clean) continue
    let start = 0
    while (start < clean.length && chunks.length < maxChunks) {
      let end = Math.min(clean.length, start + chunkSize)
      if (end < clean.length) {
        // Prefer breaking at paragraph or sentence boundary
        const paraBreak = clean.lastIndexOf('\n', end)
        const sentBreak = clean.lastIndexOf('. ', end)
        const best = Math.max(paraBreak, sentBreak)
        if (best > start + Math.floor(chunkSize * 0.5)) {
          end = best + 1
        }
      }
      const slice = clean.slice(start, end).trim()
      if (slice) {
        chunks.push({
          chunkIndex: idx++,
          pageOrSection: sec.pageOrSection,
          content: slice,
          charStart: start,
          charEnd: end,
          injectionFlagged: detectPromptInjection(slice),
        })
      }
      if (end >= clean.length) break
      start = Math.max(start + 1, end - overlap)
    }
  }

  return chunks
}
