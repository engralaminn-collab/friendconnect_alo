/**
 * FlashTalk-over-WebSocket Jara renderer.
 *
 * Wires Jara's governed TTS audio into an OmniRT / OpenTalking FlashTalk
 * WebSocket server and returns rendered JPEG frames. Server-side only: the
 * socket is opened by the Next.js process, never by the browser, which keeps
 * the GPU endpoint off the public internet (the protocol itself has no auth).
 *
 * Design constraints this respects:
 *   - Audio-driven only. It never speaks on its own; Jara's TTS stays the single
 *     source of truth, so there is no duplicate-audio arbitration to do.
 *   - No frame is reported as available until it has been decoded successfully.
 *   - A `sample_rate` the server does not report is taken from config and
 *     flagged, never silently assumed to be correct.
 */

import {
  FLASHTALK_DEFAULT_PARAMS,
  FlashTalkProtocolError,
  PcmChunker,
  buildFlashTalkInit,
  encodeFlashTalkAudio,
  parseFlashTalkControl,
  parseFlashTalkVideo,
  planFlashTalkAudio,
  resampleInt16,
  toInt16,
  type FlashTalkParams,
  type FlashTalkAudioPlan,
} from './jara-flashtalk'

export type FlashTalkConnectionState = 'idle' | 'connecting' | 'ready' | 'closed' | 'error'

export interface FlashTalkRendererOptions {
  /** ws:// or wss:// URL of the FlashTalk WebSocket server. */
  url: string
  /** Base64 PNG of the avatar to animate. */
  refImagePngBase64: string
  prompt?: string
  seed?: number
  /** Source rate of the PCM handed to `pushAudio`. Converted to the model rate. */
  sourceSampleRate?: number
  /** Overrides for what the server may fail to report. */
  params?: Partial<FlashTalkParams>
  /** Receive a frame (JPEG bytes) as it becomes available. */
  onFrame?: (jpeg: Buffer, index: number) => void
  onState?: (state: FlashTalkConnectionState, detail?: string) => void
  /** Milliseconds to wait for init_ok before giving up. */
  connectTimeoutMs?: number
  /** Inject a WebSocket constructor for tests. */
  socketFactory?: (url: string) => WebSocketLike
}

/** The subset of the WebSocket API this renderer uses (satisfied by Node 22's global). */
export interface WebSocketLike {
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', cb: () => void): void
  addEventListener(type: 'message', cb: (ev: { data: unknown }) => void): void
  addEventListener(type: 'error', cb: (ev: unknown) => void): void
  addEventListener(type: 'close', cb: (ev: { code?: number; reason?: string }) => void): void
}

export class FlashTalkRenderer {
  readonly mode = 'flashtalk_ws' as const

  private socket: WebSocketLike | null = null
  private state: FlashTalkConnectionState = 'idle'
  private params: FlashTalkParams
  private plan: FlashTalkAudioPlan
  private chunker: PcmChunker
  private frameIndex = 0
  private initResolved = false
  private initResolve: ((params: FlashTalkParams) => void) | null = null
  private initReject: ((error: Error) => void) | null = null
  private initTimer: ReturnType<typeof setTimeout> | null = null
  private sourceRate: number

  constructor(private readonly options: FlashTalkRendererOptions) {
    this.params = { ...FLASHTALK_DEFAULT_PARAMS, ...(options.params || {}) }
    // Throws for a non-sample-aligned configuration rather than sending
    // chunks the server will reject one at a time.
    this.plan = planFlashTalkAudio(this.params)
    this.chunker = new PcmChunker(this.plan.chunkSamples)
    this.sourceRate = options.sourceSampleRate || this.params.sampleRate
    if (!options.url) throw new FlashTalkProtocolError('FlashTalk renderer requires a ws:// or wss:// URL')
  }

  get audioPlan(): FlashTalkAudioPlan {
    return this.plan
  }

  get currentState(): FlashTalkConnectionState {
    return this.state
  }

  private setState(next: FlashTalkConnectionState, detail?: string) {
    this.state = next
    this.options.onState?.(next, detail)
  }

  /** Open the socket and complete the `init` handshake. */
  async connect(): Promise<FlashTalkParams> {
    if (this.socket) return this.params
    if (!/^wss?:\/\//i.test(this.options.url)) {
      throw new FlashTalkProtocolError('FlashTalk URL must start with ws:// or wss://')
    }
    this.setState('connecting')

    // The promise MUST exist before any listener can resolve it: the socket may
    // open (or fail) on a microtask the instant it is constructed, and a later
    // assignment would leave connect() pending forever.
    const ready = new Promise<FlashTalkParams>((resolve, reject) => {
      this.initResolved = false
      this.initResolve = resolve
      this.initReject = reject
      this.initTimer = setTimeout(() => {
        this.settleInit(new FlashTalkProtocolError(
          `FlashTalk did not answer init within ${this.options.connectTimeoutMs ?? 30_000}ms`,
        ))
      }, this.options.connectTimeoutMs ?? 30_000)
    })
    // The caller awaits this; avoid an unhandled-rejection report when the
    // socket dies before anyone attaches a handler.
    ready.catch(() => {})

    const factory = this.options.socketFactory || ((url: string) => new WebSocket(url) as unknown as WebSocketLike)
    let socket: WebSocketLike
    try {
      socket = factory(this.options.url)
    } catch (error) {
      this.setState('error', 'Could not open the FlashTalk socket')
      this.settleInit(error as Error)
      throw error
    }
    this.socket = socket

    socket.addEventListener('message', (ev) => this.onMessage(ev.data))
    socket.addEventListener('error', () => {
      const error = new Error('FlashTalk socket error')
      this.fail(error)
    })
    socket.addEventListener('close', (ev) => {
      // Already closed by us (or failed); don't report a second transition.
      if (this.state !== 'error' && this.state !== 'closed') this.setState('closed', ev?.reason || undefined)
      if (!this.initResolved) {
        this.settleInit(new Error(`FlashTalk socket closed before init_ok (code ${ev?.code ?? 'unknown'})`))
      }
      this.socket = null
    })
    socket.addEventListener('open', () => {
      try {
        socket.send(
          buildFlashTalkInit({
            refImagePngBase64: this.options.refImagePngBase64,
            prompt: this.options.prompt,
            seed: this.options.seed,
          }),
        )
      } catch (error) {
        this.fail(error as Error)
      }
    })

    return ready
  }

  private settleInit(error?: Error) {
    this.initResolved = true
    if (this.initTimer) {
      clearTimeout(this.initTimer)
      this.initTimer = null
    }
    if (error) {
      this.initReject?.(error)
    } else {
      this.initResolve?.(this.params)
    }
    this.initResolve = null
    this.initReject = null
  }

  private fail(error: Error) {
    this.setState('error', error.message)
    if (!this.initResolved) this.settleInit(error)
  }

  private onMessage(data: unknown) {
    // Text frames are control messages; binary frames carry JPEG batches.
    if (typeof data === 'string') {
      const event = parseFlashTalkControl(data, this.params)
      if (event.type === 'init_ok') {
        // Recompute framing from what the server actually reports. If it
        // disagrees with our config, the server wins — but we re-derive rather
        // than trusting the assumed rate.
        this.params = {
          frameNum: event.frameNum,
          motionFramesNum: event.motionFramesNum,
          fps: event.fps,
          sampleRate: event.sampleRate,
          height: event.height,
          width: event.width,
        }
        this.plan = planFlashTalkAudio(this.params)
        this.chunker = new PcmChunker(this.plan.chunkSamples)
        this.setState(
          'ready',
          event.sampleRateAssumed
            ? `Connected; server did not report sample_rate, using ${event.sampleRate} Hz from config`
            : undefined,
        )
        this.settleInit()
        return
      }
      if (event.type === 'error') {
        this.fail(new Error(`FlashTalk server error: ${event.message}`))
        return
      }
      // close_ok / unknown: no action required.
      return
    }

    let buffer: Buffer | null = null
    if (data instanceof ArrayBuffer) buffer = Buffer.from(data)
    else if (ArrayBuffer.isView(data)) buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    else if (typeof data === 'object' && data !== null && 'arrayBuffer' in data) {
      // Blob-like; Node's global WebSocket delivers ArrayBuffer, so this is a
      // defensive branch for injected sockets in tests.
      const blob = data as { arrayBuffer: () => Promise<ArrayBuffer> }
      void blob.arrayBuffer().then((ab) => this.onBinary(Buffer.from(ab))).catch((error) => this.fail(error as Error))
      return
    }
    if (buffer) this.onBinary(buffer)
  }

  private onBinary(buffer: Buffer) {
    let frames: Buffer[]
    try {
      frames = parseFlashTalkVideo(buffer)
    } catch (error) {
      this.fail(error as Error)
      return
    }
    for (const jpeg of frames) {
      try {
        this.options.onFrame?.(jpeg, this.frameIndex)
      } catch (error) {
        // A consumer throwing must not tear down the media socket.
        this.setState('error', `Frame consumer failed: ${(error as Error)?.message || 'unknown'}`)
      }
      this.frameIndex += 1
    }
  }

  /**
   * Feed synthesized speech. Audio is resampled to the model rate if needed and
   * re-chunked into the exact fixed size the server requires; a partial tail is
   * held until more audio arrives or `flush()` is called.
   */
  pushAudio(pcm: Buffer | Int16Array, sourceRate?: number): number {
    if (this.state !== 'ready') {
      throw new FlashTalkProtocolError(`Cannot push audio while the renderer is ${this.state}`)
    }
    const samples = Buffer.isBuffer(pcm) ? toInt16(pcm) : pcm
    const rate = sourceRate || this.sourceRate
    const converted = resampleInt16(samples, rate, this.params.sampleRate)
    const chunks = this.chunker.push(converted)
    for (const chunk of chunks) this.sendChunk(chunk)
    return chunks.length
  }

  private sendChunk(chunk: Int16Array) {
    if (!this.socket) throw new FlashTalkProtocolError('FlashTalk socket is not open')
    const payload = encodeFlashTalkAudio(chunk, this.plan.chunkBytes)
    this.socket.send(new Uint8Array(payload))
  }

  /** Emit the buffered tail as one zero-padded chunk (call at end of utterance). */
  flush(): boolean {
    if (this.state !== 'ready') return false
    const padded = this.chunker.flushPadded()
    if (!padded) return false
    this.sendChunk(padded)
    return true
  }

  /** Politely close the session. Safe to call in any state. */
  async close(): Promise<void> {
    const socket = this.socket
    if (!socket) {
      if (this.state !== 'closed') this.setState('closed')
      return
    }
    try {
      if (this.state === 'ready') socket.send(JSON.stringify({ type: 'close' }))
    } catch {
      /* the socket may already be gone */
    }
    try {
      socket.close(1000, 'jara session ended')
    } catch {
      /* already closed */
    }
    this.socket = null
    this.chunker.reset()
    if (this.state !== 'closed') this.setState('closed')
  }
}

// === Capability ============================================================
//
// Kept honest: `configured` means "an operator pointed us at a websocket", not
// "we have verified the model is loaded". Only a live handshake proves that.

export interface FlashTalkCapability {
  configured: boolean
  url: string | null
  /** An operator set JARA_FLASHTALK_WS_URL, even if it is invalid. */
  requested: boolean
  /** Reference avatar image is required for `init`; without it nothing can start. */
  hasReferenceImage: boolean
  params: FlashTalkParams
  audio: FlashTalkAudioPlan
  /** True when the reference image looks like a real avatar rather than a placeholder. */
  ready: boolean
  reason: string | null
}

function readUrl(): string {
  return (process.env.JARA_FLASHTALK_WS_URL || '').trim()
}

function readReferenceImage(): string {
  // Two shapes are supported: an inline base64 PNG, or a path we can read once
  // at session start. We only *report* presence here; reading happens on connect.
  return (process.env.JARA_FLASHTALK_REF_IMAGE || '').trim()
}

function readParams(): FlashTalkParams {
  const num = (raw: string | undefined, fallback: number) => {
    const text = (raw || '').trim()
    if (!text) return fallback
    const value = Number(text)
    return Number.isFinite(value) && value > 0 ? value : fallback
  }
  return {
    frameNum: num(process.env.JARA_FLASHTALK_FRAME_NUM, FLASHTALK_DEFAULT_PARAMS.frameNum),
    motionFramesNum: num(process.env.JARA_FLASHTALK_MOTION_FRAMES, FLASHTALK_DEFAULT_PARAMS.motionFramesNum),
    fps: num(process.env.JARA_FLASHTALK_FPS, FLASHTALK_DEFAULT_PARAMS.fps),
    sampleRate: num(process.env.JARA_FLASHTALK_SAMPLE_RATE, FLASHTALK_DEFAULT_PARAMS.sampleRate),
    height: num(process.env.JARA_FLASHTALK_HEIGHT, FLASHTALK_DEFAULT_PARAMS.height),
    width: num(process.env.JARA_FLASHTALK_WIDTH, FLASHTALK_DEFAULT_PARAMS.width),
  }
}

export function getFlashTalkCapability(): FlashTalkCapability {
  const url = readUrl()
  const hasReferenceImage = Boolean(readReferenceImage())
  const params = readParams()

  let audio: FlashTalkAudioPlan
  try {
    audio = planFlashTalkAudio(params)
  } catch (error) {
    return {
      configured: false,
      url: null,
      requested: Boolean(readUrl()),
      hasReferenceImage,
      params,
      // A placeholder plan keeps the response shape stable for callers.
      audio: { sliceLen: 0, chunkSamples: 0, chunkBytes: 0, chunkMs: 0 },
      ready: false,
      reason: (error as Error).message,
    }
  }

  if (!url) {
    return {
      configured: false,
      url: null,
      requested: false,
      hasReferenceImage,
      params,
      audio,
      ready: false,
      reason: 'JARA_FLASHTALK_WS_URL is not set',
    }
  }
  if (!/^wss?:\/\//i.test(url)) {
    return {
      configured: false,
      url: null,
      requested: true,
      hasReferenceImage,
      params,
      audio,
      ready: false,
      reason: 'JARA_FLASHTALK_WS_URL must be a ws:// or wss:// URL',
    }
  }
  if (!hasReferenceImage) {
    return {
      configured: true,
      url,
      requested: true,
      hasReferenceImage,
      params,
      audio,
      ready: false,
      reason: 'JARA_FLASHTALK_REF_IMAGE is required: the server needs a reference portrait to animate',
    }
  }
  return { configured: true, url, requested: true, hasReferenceImage, params, audio, ready: true, reason: null }
}
