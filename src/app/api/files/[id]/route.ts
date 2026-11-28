import { createReadStream } from 'fs'
import { open, stat } from 'fs/promises'
import { join } from 'path'
import { db } from '@/lib/db'
import { getSessionUser } from '@/lib/session'
import { uploadDir } from '@/lib/paths'
import { canDownloadFile } from '@/lib/file-access'
import { validateUploadHeader, downloadHeaders } from '@/lib/upload-security.cjs'
import { parseRange } from '@/lib/http-range.cjs'

const MAX_FILE_BYTES = 50 * 1024 * 1024
const HEADER_PROBE_BYTES = 64 * 1024
const STREAM_CHUNK_BYTES = 64 * 1024

const EXT_FOR_MIME: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'application/pdf': 'pdf', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg',
}

type AuthorizedFile =
  | { ok: false; response: Response }
  | {
      ok: true
      filePath: string
      fileSize: number
      headers: Record<string, string>
    }

/**
 * Authorize first, then stat and inspect ONLY the leading magic-byte header
 * without buffering the entire file into Node heap memory.
 */
async function resolveAuthorizedFile(id: string): Promise<AuthorizedFile> {
  const me = await getSessionUser()
  if (!me) return { ok: false, response: new Response('Unauthorized', { status: 401 }) }

  // Current upload IDs are 192-bit hex; allow the old 96-bit IDs during rollout.
  if (!/^[a-f0-9]{24,48}$/i.test(id)) return { ok: false, response: new Response('Not found', { status: 404 }) }

  const file = await db.file.findFirst({ where: { url: `/api/files/${id}` } })
  if (!file) return { ok: false, response: new Response('Not found', { status: 404 }) }
  if (!(await canDownloadFile(me.id, file))) {
    return { ok: false, response: new Response('Forbidden', { status: 403 }) }
  }

  const ext = EXT_FOR_MIME[file.mimeType]
  if (!ext) return { ok: false, response: new Response('Unsupported stored file', { status: 415 }) }

  const filePath = /*turbopackIgnore: true*/ join(/*turbopackIgnore: true*/ uploadDir(), `${id}.${ext}`)
  let fileSize = 0
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { ok: false, response: new Response('File missing', { status: 404 }) }
    fileSize = info.size
  } catch {
    return { ok: false, response: new Response('File missing', { status: 404 }) }
  }

  if (fileSize <= 0 || fileSize > MAX_FILE_BYTES) {
    return { ok: false, response: new Response('Invalid stored file', { status: fileSize > MAX_FILE_BYTES ? 413 : 415 }) }
  }

  // Revalidate magic bytes from a bounded leading window so large media files
  // never have to be buffered into memory while still blocking spoofed objects.
  const probeLen = Math.min(fileSize, HEADER_PROBE_BYTES)
  const headerBuf = Buffer.allocUnsafe(probeLen)
  let bytesRead = 0
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
    const res = await handle.read(headerBuf, 0, probeLen, 0)
    bytesRead = res.bytesRead
  } catch {
    return { ok: false, response: new Response('File missing', { status: 404 }) }
  } finally {
    await handle?.close().catch(() => {})
  }

  const validation = validateUploadHeader(
    headerBuf.subarray(0, bytesRead),
    file.name,
    file.mimeType,
    fileSize,
    MAX_FILE_BYTES,
  )
  if (!validation.ok || validation.safeMime !== file.mimeType) {
    return { ok: false, response: new Response('Invalid stored file', { status: 415 }) }
  }

  const headers = {
    ...downloadHeaders(file.name, ext, file.mimeType),
    'cache-control': 'private, no-store, no-transform',
    'accept-ranges': 'bytes',
  }
  return { ok: true, filePath, fileSize, headers }
}

/**
 * Wrap a Node `fs.ReadStream` in a backpressure-aware Web `ReadableStream`
 * that destroys the underlying file descriptor on consumer cancel or request abort.
 */
function streamFileRange(filePath: string, start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> {
  const nodeStream = createReadStream(filePath, {
    start,
    end,
    highWaterMark: STREAM_CHUNK_BYTES,
  })
  let closed = false

  const cleanup = () => {
    if (closed) return
    closed = true
    if (signal) signal.removeEventListener('abort', onAbort)
    if (!nodeStream.destroyed) nodeStream.destroy()
  }

  const onAbort = () => {
    cleanup()
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        cleanup()
        controller.close()
        return
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      nodeStream.on('data', (chunk: string | Buffer) => {
        if (closed) return
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          nodeStream.pause()
        }
      })
      nodeStream.once('end', () => {
        if (!closed) {
          closed = true
          if (signal) signal.removeEventListener('abort', onAbort)
          controller.close()
        }
      })
      nodeStream.once('error', (err) => {
        if (!closed) {
          closed = true
          if (signal) signal.removeEventListener('abort', onAbort)
          controller.error(err)
        }
      })
    },
    pull() {
      if (!closed && nodeStream.isPaused()) {
        nodeStream.resume()
      }
    },
    cancel() {
      cleanup()
    },
  })
}

export async function HEAD(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const resolved = await resolveAuthorizedFile(id)
  if (!resolved.ok) return resolved.response

  const { fileSize, headers } = resolved
  const range = parseRange(req.headers.get('range'), fileSize)
  if (range.type === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${fileSize}`, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' },
    })
  }
  if (range.type === 'partial') {
    const length = range.end - range.start + 1
    return new Response(null, {
      status: 206,
      headers: {
        ...headers,
        'content-length': String(length),
        'content-range': `bytes ${range.start}-${range.end}/${fileSize}`,
      },
    })
  }
  return new Response(null, {
    status: 200,
    headers: { ...headers, 'content-length': String(fileSize) },
  })
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const resolved = await resolveAuthorizedFile(id)
  if (!resolved.ok) return resolved.response

  const { filePath, fileSize, headers } = resolved
  const range = parseRange(req.headers.get('range'), fileSize)
  if (range.type === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${fileSize}`, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' },
    })
  }
  if (range.type === 'partial') {
    const length = range.end - range.start + 1
    const body = streamFileRange(filePath, range.start, range.end, req.signal)
    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        'content-length': String(length),
        'content-range': `bytes ${range.start}-${range.end}/${fileSize}`,
      },
    })
  }
  const body = streamFileRange(filePath, 0, fileSize - 1, req.signal)
  return new Response(body, {
    status: 200,
    headers: { ...headers, 'content-length': String(fileSize) },
  })
}
