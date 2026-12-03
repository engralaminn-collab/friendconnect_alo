/**
 * FlashTalk-compatible WebSocket protocol (OmniRT / OpenTalking lineage).
 *
 * WHY THIS EXISTS
 * Jara already owns the conversation: consent, STT, the LLM turn, and TTS. What
 * it lacks is a photoreal face. OmniRT's FlashTalk WebSocket server is exactly
 * that and nothing more — it is *audio-driven*, not conversation-driven. You
 * hand it PCM and it hands back rendered frames. It has no LLM, no ASR and no
 * session authorization.
 *
 * That is a much better fit for our governance model than a conversation-owning
 * avatar server: there is no second voice track to arbitrate, so Jara's TTS
 * stays authoritative and the avatar simply consumes it.
 *
 * THE WIRE PROTOCOL (read from OmniRT's `model_backends/flashtalk/
 * flashtalk_ws_server.py`, not from its README — the README omits the details
 * that actually break clients):
 *
 *   1. →  {"type":"init","ref_image":"<base64 PNG>","prompt":"…","seed":9999}
 *      ←  {"type":"init_ok","frame_num":29,"motion_frames_num":1,
 *          "slice_len":28,"fps":20,"height":704,"width":416}
 *   2. →  b"AUDI" + int16le PCM
 *      ←  b"VIDX" + u32le(n_frames) + [u32le(jpeg_len) + jpeg] * n_frames
 *   3. →  {"type":"close"}      ←  {"type":"close_ok"}
 *
 * THREE TRAPS THIS MODULE DEFENDS AGAINST
 *   a. The audio chunk length is EXACT. The server rejects any payload whose
 *      PCM body is not `slice_len * sample_rate / fps * 2` bytes. A client that
 *      streams arbitrary buffers gets errors instead of frames.
 *   b. `init_ok` does NOT report `sample_rate` (verified). The producer uses
 *      `infer_params["sample_rate"]`; at the shipped defaults that is 16000.
 *      Wrong assumption here silently changes every chunk's duration, so the
 *      rate is configuration and is confirmed from chunk maths, never guessed.
 *   c. Frames arrive as JPEG batches inside one binary message. n_frames and
 *      each jpeg_len are attacker-controlled as far as we know, so every length
 *      is bounds-checked before slicing.
 */

export const FLASHTALK_MAGIC_AUDIO = 'AUDI'
export const FLASHTALK_MAGIC_VIDEO = 'VIDX'

/** Guard rails for untrusted frame payloads. */
export const FLASHTALK_MAX_FRAMES_PER_MESSAGE = 512
export const FLASHTALK_MAX_JPEG_BYTES = 8 * 1024 * 1024

/** Shipped `infer_params` defaults, used only when the server omits them. */
/**
 * Defaults derived from upstream constants, NOT from the README (which states
 * neither fps nor sample rate):
 *
 *   AUDIO_CHUNK_SAMPLES = SLICE_LEN * SAMPLE_RATE // TGT_FPS  # 17920
 *
 * With slice_len 28 and sample_rate 16000, only fps = 25 yields 17920
 * (28 * 16000 / 25). The same file's `AUDIO_END_IDX = CACHED_AUDIO_DURATION *
 * TGT_FPS  # 200` agrees: 8 s * 25 fps = 200. (Its neighbouring `# 167`
 * comment is stale — it implies frame_num 33, which contradicts
 * `FRAME_NUM = infer_params["frame_num"]` being 29 elsewhere.)
 *
 * Treat these as the *expected* shape: the server's `init_ok` overrides every
 * field it reports, and `planFlashTalkAudio` refuses a combination that cannot
 * produce whole samples per chunk.
 */
export const FLASHTALK_DEFAULT_PARAMS = {
  frameNum: 29,
  motionFramesNum: 1,
  fps: 25,
  sampleRate: 16000,
  height: 704,
  width: 416,
} as const

export interface FlashTalkParams {
  /** Frames produced per chunk (includes the motion frames). */
  frameNum: number
  /** Frames of motion context that are not emitted to the client. */
  motionFramesNum: number
  fps: number
  /** PCM rate the model expects. NOT reported by `init_ok`. */
  sampleRate: number
  height: number
  width: number
}

export interface FlashTalkAudioPlan {
  /** Frames emitted per chunk after motion frames are dropped. */
  sliceLen: number
  /** int16 samples the server requires per chunk. */
  chunkSamples: number
  /** Exact byte length of the PCM body (excluding the 4-byte AUDI magic). */
  chunkBytes: number
  /** Wall-clock duration of one chunk, for pacing. */
  chunkMs: number
}

export interface FlashTalkInitOk extends FlashTalkParams {
  type: 'init_ok'
  /** True when the server did not report sample_rate and we used config. */
  sampleRateAssumed: boolean
}

export type FlashTalkEvent =
  | FlashTalkInitOk
  | { type: 'close_ok' }
  | { type: 'error'; message: string }
  | { type: 'unknown'; raw: string }

export class FlashTalkProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlashTalkProtocolError'
  }
}

/**
 * Derive the exact audio framing from the model parameters.
 *
 * `slice_len = frame_num - motion_frames_num`, and each chunk carries
 * `slice_len / fps` seconds of audio. If that isn't a whole number of samples
 * the deployment is misconfigured and every chunk would be rejected, so we fail
 * loudly here instead of at the socket.
 */
export function planFlashTalkAudio(params: FlashTalkParams): FlashTalkAudioPlan {
  const { frameNum, motionFramesNum, fps, sampleRate } = params
  for (const [name, value] of [['frameNum', frameNum], ['fps', fps], ['sampleRate', sampleRate]] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new FlashTalkProtocolError(`Invalid FlashTalk parameter ${name}: ${value}`)
    }
  }
  if (motionFramesNum < 0 || motionFramesNum >= frameNum) {
    throw new FlashTalkProtocolError(
      `motionFramesNum (${motionFramesNum}) must be >= 0 and < frameNum (${frameNum})`,
    )
  }

  const sliceLen = frameNum - motionFramesNum
  const numerator = sliceLen * sampleRate
  if (numerator % fps !== 0) {
    throw new FlashTalkProtocolError(
      `Audio framing is not sample-aligned: (${sliceLen} * ${sampleRate}) / ${fps} is not an integer. ` +
        'Adjust frame_num, fps or sample_rate so every chunk carries a whole number of samples.',
    )
  }
  const chunkSamples = numerator / fps
  return {
    sliceLen,
    chunkSamples,
    chunkBytes: chunkSamples * 2, // int16
    chunkMs: (sliceLen / fps) * 1000,
  }
}

export function buildFlashTalkInit(input: {
  refImagePngBase64: string
  prompt?: string
  seed?: number
}): string {
  if (!input.refImagePngBase64) {
    throw new FlashTalkProtocolError('init requires a base64 `ref_image`')
  }
  return JSON.stringify({
    type: 'init',
    ref_image: input.refImagePngBase64,
    prompt:
      input.prompt ||
      'A person is talking. Only the foreground characters are moving, the background remains static.',
    seed: Number.isFinite(input.seed) ? Math.trunc(input.seed as number) : 9999,
  })
}

/**
 * Wrap one chunk of int16 PCM with the AUDI magic.
 * Throws when the length is not exactly what the server demands — the server
 * would reject it anyway, and a silent retry loop would look like a hang.
 */
export function encodeFlashTalkAudio(pcm: Buffer | Int16Array, expectedBytes: number): Buffer {
  const body = Buffer.isBuffer(pcm)
    ? pcm
    : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  if (body.byteLength !== expectedBytes) {
    throw new FlashTalkProtocolError(
      `Audio chunk must be exactly ${expectedBytes} bytes of int16 PCM, got ${body.byteLength}`,
    )
  }
  return Buffer.concat([Buffer.from(FLASHTALK_MAGIC_AUDIO, 'ascii'), body])
}

/** Parse an `init_ok`/`close_ok`/`error` control frame. Unknown types are surfaced, not dropped. */
export function parseFlashTalkControl(raw: string, fallback: FlashTalkParams = FLASHTALK_DEFAULT_PARAMS): FlashTalkEvent {
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { type: 'unknown', raw }
  }
  if (!msg || typeof msg !== 'object') return { type: 'unknown', raw }

  const type = typeof msg.type === 'string' ? msg.type : ''
  if (type === 'init_ok') {
    const num = (key: string, dflt: number) => {
      const v = Number(msg[key])
      return Number.isFinite(v) && v > 0 ? v : dflt
    }
    // sample_rate is deliberately absent from the upstream response; anything
    // we "read" here would be invented, so we say so.
    const reportedRate = Number(msg.sample_rate)
    const sampleRateAssumed = !(Number.isFinite(reportedRate) && reportedRate > 0)
    return {
      type: 'init_ok',
      frameNum: num('frame_num', fallback.frameNum),
      motionFramesNum: Number.isFinite(Number(msg.motion_frames_num))
        ? Number(msg.motion_frames_num)
        : fallback.motionFramesNum,
      fps: num('fps', fallback.fps),
      sampleRate: sampleRateAssumed ? fallback.sampleRate : reportedRate,
      height: num('height', fallback.height),
      width: num('width', fallback.width),
      sampleRateAssumed,
    }
  }
  if (type === 'close_ok') return { type: 'close_ok' }
  if (type === 'error') {
    return { type: 'error', message: typeof msg.message === 'string' ? msg.message : 'unknown error' }
  }
  return { type: 'unknown', raw }
}

/**
 * Parse a VIDX binary message into JPEG frames.
 *
 * Accepts both the batched form (default) and the progressive form
 * (`FLASHTALK_PROGRESSIVE_SEND=1`), which sends one frame per message. Every
 * declared length is validated against the remaining buffer before slicing, so
 * a truncated or hostile payload throws instead of reading out of bounds.
 */
export function parseFlashTalkVideo(message: Buffer | Uint8Array): Buffer[] {
  const buf = Buffer.isBuffer(message) ? message : Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  if (buf.byteLength < 8) {
    throw new FlashTalkProtocolError(`Video message too short: ${buf.byteLength} bytes`)
  }
  if (buf.subarray(0, 4).toString('ascii') !== FLASHTALK_MAGIC_VIDEO) {
    throw new FlashTalkProtocolError('Video message is missing the VIDX magic')
  }

  const nFrames = buf.readUInt32LE(4)
  if (nFrames === 0) return []
  if (nFrames > FLASHTALK_MAX_FRAMES_PER_MESSAGE) {
    throw new FlashTalkProtocolError(`Refusing ${nFrames} frames in one message (max ${FLASHTALK_MAX_FRAMES_PER_MESSAGE})`)
  }

  const frames: Buffer[] = []
  let offset = 8
  for (let i = 0; i < nFrames; i += 1) {
    if (offset + 4 > buf.byteLength) {
      throw new FlashTalkProtocolError(`Truncated frame header at frame ${i} of ${nFrames}`)
    }
    const len = buf.readUInt32LE(offset)
    offset += 4
    if (len === 0) {
      throw new FlashTalkProtocolError(`Frame ${i} declares zero length`)
    }
    if (len > FLASHTALK_MAX_JPEG_BYTES) {
      throw new FlashTalkProtocolError(`Frame ${i} declares ${len} bytes (max ${FLASHTALK_MAX_JPEG_BYTES})`)
    }
    if (offset + len > buf.byteLength) {
      throw new FlashTalkProtocolError(`Truncated frame body at frame ${i} of ${nFrames}`)
    }
    frames.push(buf.subarray(offset, offset + len))
    offset += len
  }
  return frames
}

// === PCM handling =========================================================

/**
 * Linear-interpolation resampler for int16 mono PCM.
 *
 * Jara's governed TTS does not guarantee the model's rate (Piper commonly
 * emits 22.05 kHz; FlashTalk expects 16 kHz). Feeding the wrong rate does not
 * error — it just makes the avatar mouth move at the wrong speed — so the rate
 * is converted explicitly and the caller keeps the source rate on record.
 */
export function resampleInt16(input: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate <= 0 || toRate <= 0) {
    throw new FlashTalkProtocolError('Sample rates must be positive')
  }
  if (fromRate === toRate || input.length === 0) return Int16Array.from(input)

  const ratio = toRate / fromRate
  const outLength = Math.max(1, Math.floor(input.length * ratio))
  const out = new Int16Array(outLength)
  // Position in source samples for each output sample. Walk it incrementally
  // to avoid a multiply per sample on long buffers.
  let srcPos = 0
  for (let i = 0; i < outLength; i += 1) {
    const idx = Math.floor(srcPos)
    const frac = srcPos - idx
    const a = input[idx] ?? input[input.length - 1]
    const b = input[idx + 1] ?? a
    const value = a + (b - a) * frac
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value)))
    srcPos += fromRate / toRate
  }
  return out
}

/**
 * Re-chunks an arbitrary PCM stream into the exact fixed-size chunks the
 * FlashTalk server requires, carrying the remainder between calls.
 *
 * The server treats every binary message as one complete chunk; a partially
 * filled chunk is an error, not a short chunk. Buffering here keeps TTS output
 * (which arrives in variable-size pieces) compatible with that contract.
 */
export class PcmChunker {
  private pending: Int16Array = new Int16Array(0)

  constructor(readonly chunkSamples: number) {
    if (!Number.isInteger(chunkSamples) || chunkSamples <= 0) {
      throw new FlashTalkProtocolError(`chunkSamples must be a positive integer, got ${chunkSamples}`)
    }
  }

  /** Number of samples currently buffered but not yet emitted. */
  get bufferedSamples(): number {
    return this.pending.length
  }

  /** Append PCM and return every complete chunk now available. */
  push(pcm: Int16Array): Int16Array[] {
    if (pcm.length === 0) return []
    const combined = new Int16Array(this.pending.length + pcm.length)
    combined.set(this.pending, 0)
    combined.set(pcm, this.pending.length)

    const chunks: Int16Array[] = []
    let offset = 0
    while (combined.length - offset >= this.chunkSamples) {
      chunks.push(combined.slice(offset, offset + this.chunkSamples))
      offset += this.chunkSamples
    }
    this.pending = offset === 0 ? combined : combined.slice(offset)
    return chunks
  }

  /** Flush the tail, zero-padded to one full chunk. Used when a turn ends. */
  flushPadded(): Int16Array | null {
    if (this.pending.length === 0) return null
    const out = new Int16Array(this.chunkSamples)
    out.set(this.pending, 0)
    this.pending = new Int16Array(0)
    return out
  }

  reset(): void {
    this.pending = new Int16Array(0)
  }
}

/** Interpret a PCM buffer as int16 regardless of platform endianness assumptions. */
export function toInt16(buffer: Buffer): Int16Array {
  // Node's Buffer is little-endian for readInt16LE; Int16Array uses platform
  // order. Both x86 and ARM64 in our deployment matrix are little-endian, and
  // the protocol is explicitly little-endian, so copy element-wise to be safe.
  const count = Math.floor(buffer.byteLength / 2)
  const out = new Int16Array(count)
  for (let i = 0; i < count; i += 1) out[i] = buffer.readInt16LE(i * 2)
  return out
}
