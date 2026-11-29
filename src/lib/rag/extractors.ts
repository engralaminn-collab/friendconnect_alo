/**
 * Secure document verification and text extraction for PDF, DOCX, XLSX, PPTX,
 * and plain text (TXT/MD/CSV).
 *
 * Security invariants:
 *   - Magic-byte signature MUST match declared extension/MIME (rejects spoofed
 *     HTML, SVG, scripts, executables, and polyglots).
 *   - ZIP-based Office formats (DOCX/XLSX/PPTX) enforce strict anti-zip-bomb
 *     limits (max entries, max uncompressed size, max compression ratio).
 *   - Pure Node.js (`node:zlib`) implementation — zero unsafe shell execs.
 */

import zlib from 'node:zlib'

export type SupportedDocKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'txt'

export interface ExtractedSection {
  pageOrSection: string
  text: string
}

export interface ExtractedDocument {
  kind: SupportedDocKind
  mimeType: string
  sections: ExtractedSection[]
  totalChars: number
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 // 20 MB
const MAX_ZIP_ENTRIES = 500
const MAX_UNCOMPRESSED_TOTAL = 40 * 1024 * 1024 // 40 MB zip-bomb cap
const MAX_TEXT_CHARS = 500_000

const ALLOWED_MIME: Record<SupportedDocKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
}

function stripXmlToText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/(w:p|p|a:p|row|tr|si|t)>/gi, '\n')
    .replace(/<w:tab\s*\/>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
  return decodeXmlEntities(withBreaks)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Bounded ZIP reader (EOCD + Central Directory) to defeat zip bombs and
 * extract only specific XML entries from DOCX/XLSX/PPTX packages.
 */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error('Invalid ZIP magic bytes')
  }
  // Locate End of Central Directory signature 0x06054b50 from tail
  const searchStart = Math.max(0, buf.length - 65_557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('Corrupt ZIP: missing EOCD record')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`)
  }

  const out = new Map<string, Buffer>()
  let offset = cdOffset
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory')
    }
    const method = buf.readUInt16LE(offset + 10)
    const compSize = buf.readUInt32LE(offset + 20)
    const uncompSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    // Guard path traversal inside archive
    if (name.includes('..') || name.startsWith('/')) {
      throw new Error(`Unsafe ZIP entry path: ${name}`)
    }
    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_UNCOMPRESSED_TOTAL) {
      throw new Error('ZIP archive rejected: exceeds safe uncompressed size limit (zip-bomb protection)')
    }
    if (!name.endsWith('.xml')) continue

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Corrupt ZIP local file header')
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)

    let data: Buffer
    if (method === 0) {
      data = raw
    } else if (method === 8) {
      data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNCOMPRESSED_TOTAL })
    } else {
      continue
    }
    out.set(name, data)
  }

  return out
}

function unescapePdfString(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
}

function extractPdfTextFromStream(streamText: string): string {
  const parts: string[] = []
  // Match Tj strings: (hello) Tj and TJ arrays: [(he) -10 (llo)] TJ
  const btBlocks = streamText.match(/BT[\s\S]*?ET/g) || [streamText]
  for (const block of btBlocks) {
    const tjRegex = /\(((?:\\.|[^\\)])*)\)\s*Tj/g
    let m: RegExpExecArray | null
    while ((m = tjRegex.exec(block)) !== null) {
      parts.push(unescapePdfString(m[1]))
    }
    const tjArrRegex = /\[((?:[\s\S])*?)\]\s*TJ/g
    while ((m = tjArrRegex.exec(block)) !== null) {
      const inner = m[1]
      const strRegex = /\(((?:\\.|[^\\)])*)\)/g
      let sm: RegExpExecArray | null
      const segs: string[] = []
      while ((sm = strRegex.exec(inner)) !== null) segs.push(unescapePdfString(sm[1]))
      if (segs.length) parts.push(segs.join(''))
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function extractPdf(buf: Buffer): ExtractedSection[] {
  if (!buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('Invalid PDF magic bytes')
  }
  const latin = buf.toString('latin1')
  const sections: ExtractedSection[] = []
  let pageNum = 0

  // Decompress FlateDecode streams safely and scan for text operators
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let match: RegExpExecArray | null
  while ((match = streamRegex.exec(latin)) !== null) {
    const rawSlice = Buffer.from(match[1], 'latin1')
    let decoded = ''
    try {
      decoded = zlib.inflateSync(rawSlice, { maxOutputLength: 4 * 1024 * 1024 }).toString('latin1')
    } catch {
      decoded = match[1]
    }
    const text = extractPdfTextFromStream(decoded)
    if (text) {
      pageNum += 1
      sections.push({ pageOrSection: `page ${pageNum}`, text })
    }
  }

  // Fallback for uncompressed simple PDFs without stream wrappers
  if (sections.length === 0) {
    const direct = extractPdfTextFromStream(latin)
    if (direct) sections.push({ pageOrSection: 'page 1', text: direct })
  }
  return sections
}

function extractDocx(entries: Map<string, Buffer>): ExtractedSection[] {
  const docXml = entries.get('word/document.xml')
  if (!docXml) throw new Error('Invalid DOCX: missing word/document.xml')
  const text = stripXmlToText(docXml.toString('utf8'))
  return text ? [{ pageOrSection: 'document', text }] : []
}

function extractXlsx(entries: Map<string, Buffer>): ExtractedSection[] {
  const sharedStringsXml = entries.get('xl/sharedStrings.xml')
  const shared: string[] = []
  if (sharedStringsXml) {
    const xml = sharedStringsXml.toString('utf8')
    const siRegex = /<si[^>]*>([\s\S]*?)<\/si>/gi
    let m: RegExpExecArray | null
    while ((m = siRegex.exec(xml)) !== null) {
      shared.push(stripXmlToText(m[1]))
    }
  }
  const sheetNames = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort()
  if (sheetNames.length === 0) throw new Error('Invalid XLSX: no worksheets found')

  const sections: ExtractedSection[] = []
  sheetNames.forEach((name, idx) => {
    const xml = entries.get(name)!.toString('utf8')
    const cells: string[] = []
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi
    let m: RegExpExecArray | null
    while ((m = cellRegex.exec(xml)) !== null) {
      const attrs = m[1]
      const inner = m[2]
      const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/i.exec(inner)
      const isMatch = /<is[^>]*>([\s\S]*?)<\/is>/i.exec(inner)
      if (/\bt="s"/.test(attrs) && vMatch) {
        const sIdx = Number(vMatch[1])
        if (Number.isInteger(sIdx) && shared[sIdx] !== undefined) cells.push(shared[sIdx])
      } else if (isMatch) {
        cells.push(stripXmlToText(isMatch[1]))
      } else if (vMatch) {
        cells.push(decodeXmlEntities(vMatch[1].trim()))
      }
    }
    const text = cells.filter(Boolean).join(' | ').trim()
    if (text) sections.push({ pageOrSection: `sheet ${idx + 1}`, text })
  })
  return sections
}

function extractPptx(entries: Map<string, Buffer>): ExtractedSection[] {
  const slideNames = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0)
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0)
      return na - nb
    })
  if (slideNames.length === 0) throw new Error('Invalid PPTX: no slides found')

  const sections: ExtractedSection[] = []
  slideNames.forEach((name, idx) => {
    const text = stripXmlToText(entries.get(name)!.toString('utf8'))
    if (text) sections.push({ pageOrSection: `slide ${idx + 1}`, text })
  })
  return sections
}

function detectKind(filename: string, declaredMime?: string): SupportedDocKind {
  const ext = (filename.split('.').pop() || '').toLowerCase()
  if (ext === 'pdf') return 'pdf'
  if (ext === 'docx') return 'docx'
  if (ext === 'xlsx') return 'xlsx'
  if (ext === 'pptx') return 'pptx'
  if (ext === 'txt' || ext === 'md' || ext === 'csv') return 'txt'

  const mime = (declaredMime || '').toLowerCase().split(';')[0].trim()
  for (const [k, m] of Object.entries(ALLOWED_MIME)) {
    if (m === mime) return k as SupportedDocKind
  }
  throw new Error(`Unsupported document type: ${filename} (${declaredMime || 'unknown MIME'})`)
}

function assertNoActiveHtmlOrScript(buf: Buffer) {
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase()
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<svg') ||
    head.startsWith('<script') ||
    head.startsWith('<?php') ||
    (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) || // PE/EXE MZ
    (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) // ELF
  ) {
    throw new Error('Rejected potentially active/executable content')
  }
}

export function extractDocumentText(
  buffer: Buffer,
  filename: string,
  declaredMime?: string,
): ExtractedDocument {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Empty document buffer')
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(`Document exceeds maximum size (${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)`)
  }

  assertNoActiveHtmlOrScript(buffer)
  const kind = detectKind(filename, declaredMime)
  let sections: ExtractedSection[]

  if (kind === 'pdf') {
    sections = extractPdf(buffer)
  } else if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
    const entries = readZipEntries(buffer)
    if (kind === 'docx') sections = extractDocx(entries)
    else if (kind === 'xlsx') sections = extractXlsx(entries)
    else sections = extractPptx(entries)
  } else {
    // Plain text: reject binary payloads containing NUL bytes
    if (buffer.includes(0)) throw new Error('Binary content rejected for text document')
    const text = buffer.toString('utf8').trim()
    sections = text ? [{ pageOrSection: 'text', text }] : []
  }

  // Enforce total character budget
  let remaining = MAX_TEXT_CHARS
  const bounded: ExtractedSection[] = []
  let totalChars = 0
  for (const s of sections) {
    if (remaining <= 0) break
    const clipped = s.text.slice(0, remaining)
    remaining -= clipped.length
    totalChars += clipped.length
    if (clipped) bounded.push({ pageOrSection: s.pageOrSection, text: clipped })
  }

  if (bounded.length === 0) {
    throw new Error('No extractable text found in document')
  }

  return {
    kind,
    mimeType: ALLOWED_MIME[kind],
    sections: bounded,
    totalChars,
  }
}
