/**
 * Browser-side Mynah realtime transport.
 *
 * This is a deliberately small, vendored client rather than a dependency on
 * Mynah's own SDK bundle: the host page owns presentation, and Jara needs the
 * raw remote MediaStream (to composite and, in Jara-voice mode, to mute while
 * keeping the video). Contract implemented here is Mynah's, not ours:
 *
 *   1. GET  {endpoint}/channel/{slug}/config        (public display config)
 *   2. POST {endpoint}/channel/offer  {sdp,type,slug,token}
 *      → 201 {sdp,type,sessionid}  — or /offer without a channel
 *   3. Data channel "chat": subtitles, user transcripts, state, tool calls
 *   4. POST {endpoint}/human          {text,type:"chat"|"echo",interrupt,sessionid}
 *   5. POST {endpoint}/interrupt_talk {sessionid}
 *
 * Error semantics are mapped from the status codes Mynah returns: 401 token,
 * 403 origin/CIDR, 404 channel, 429 channel capacity, 503 no free worker.
 */

export type JaraMynahState = 'idle' | 'connecting' | 'connected' | 'error'

export interface JaraMynahError {
  kind: 'config' | 'network' | 'offer' | 'mic'
  status?: number
  title: string
  message: string
}

export interface JaraMynahClientOptions {
  endpoint: string
  slug?: string
  token?: string
  /** Ask for the visitor microphone inside the first offer. */
  mic?: boolean
  /** Called every time the remote stream is (re)established. */
  onStream?: (stream: MediaStream) => void
  onState?: (state: JaraMynahState, detail?: { mic: boolean; sessionId: string | null }) => void
  onSubtitle?: (text: string, start: boolean) => void
  onUserTranscript?: (text: string) => void
  onError?: (error: JaraMynahError) => void
}

const OFFER_ERRORS: Record<number, [string, string]> = {
  401: ['Access token required', 'This Mynah channel is token-protected.'],
  403: ['Access restricted', 'Your origin or network is not allowed on this Mynah channel.'],
  404: ['Channel not found', 'The configured Mynah channel does not exist or is offline.'],
  429: ['Channel at capacity', 'Mynah is at its concurrency limit. Try again shortly.'],
  503: ['Avatar busy', 'Every Mynah avatar worker is currently in a session.'],
}

export class JaraMynahClient {
  private opts: JaraMynahClientOptions
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private micStream: MediaStream | null = null
  private state: JaraMynahState = 'idle'
  sessionId: string | null = null
  micOn = false

  constructor(opts: JaraMynahClientOptions) {
    this.opts = opts
  }

  get currentState(): JaraMynahState {
    return this.state
  }

  private setState(next: JaraMynahState, detail?: string) {
    this.state = next
    this.opts.onState?.(next, { mic: this.micOn, sessionId: this.sessionId })
    void detail
  }

  private fail(error: JaraMynahError) {
    this.opts.onError?.(error)
    this.setState('error')
  }

  /** Open the WebRTC session. Resolves once the answer is applied. */
  async connect(): Promise<void> {
    if (this.pc) return
    if (typeof window === 'undefined' || typeof RTCPeerConnection === 'undefined') {
      this.fail({ kind: 'config', title: 'WebRTC unavailable', message: 'This browser cannot open a Mynah session.' })
      throw new Error('WebRTC unavailable')
    }
    const endpoint = (this.opts.endpoint || '').replace(/\/+$/, '')
    const slug = (this.opts.slug || '').trim()
    const token = this.opts.token || ''
    if (!endpoint) {
      this.fail({ kind: 'config', title: 'Not configured', message: 'No Mynah endpoint was provided.' })
      throw new Error('Missing Mynah endpoint')
    }

    this.setState('connecting')
    const pc = new RTCPeerConnection({ iceServers: [] })
    this.pc = pc

    const dc = pc.createDataChannel('chat', { ordered: true })
    this.dc = dc
    dc.onmessage = (ev) => this.onDataMessage(ev.data)

    pc.addTransceiver('video', { direction: 'recvonly' })

    // Mynah binds the visitor microphone to the session created by the FIRST
    // offer; a later renegotiation would be a different avatar.
    let mic = false
    if (this.opts.mic && typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
        })
        this.micStream = stream
        stream.getTracks().forEach((track) => pc.addTrack(track, stream))
        mic = true
      } catch (cause) {
        this.opts.onError?.({
          kind: 'mic',
          title: 'Microphone unavailable',
          message: 'Continuing without microphone; subtitles only.',
        })
        void cause
      }
    }
    if (!mic) pc.addTransceiver('audio', { direction: 'recvonly' })
    this.micOn = mic

    pc.ontrack = (ev) => {
      const stream = ev.streams && ev.streams[0]
      if (stream) this.opts.onStream?.(stream)
    }
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState
      if (st === 'connected') this.setState('connected')
      else if (st === 'failed' || st === 'closed' || st === 'disconnected') this.disconnect()
    }

    await pc.setLocalDescription(await pc.createOffer())
    await waitForIce(pc)

    const url = slug ? `${endpoint}/channel/offer` : `${endpoint}/offer`
    const body: Record<string, unknown> = { sdp: pc.localDescription?.sdp, type: 'offer' }
    if (slug) {
      body.slug = slug
      body.token = token
    }

    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    } catch {
      this.fail({
        kind: 'network',
        title: 'Mynah unreachable',
        message: 'Could not reach the Mynah signaling server. Falling back to the built-in avatar.',
      })
      this.disconnect()
      throw new Error('Mynah unreachable')
    }

    if (!res.ok) {
      const [title, message] = OFFER_ERRORS[res.status] || ['Session failed', `Mynah returned HTTP ${res.status}.`]
      this.fail({ kind: 'offer', status: res.status, title, message })
      this.disconnect()
      throw new Error(message)
    }

    const answer = await res.json().catch(() => null)
    if (!answer?.sdp) {
      this.fail({ kind: 'offer', title: 'Invalid answer', message: 'Mynah returned no SDP answer.' })
      this.disconnect()
      throw new Error('Invalid Mynah answer')
    }
    this.sessionId = typeof answer.sessionid === 'string' ? answer.sessionid : null
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
    this.setState('connected')
  }

  /** Mute/unmute the visitor microphone (track level, no renegotiation). */
  setMic(on: boolean): boolean {
    if (!this.micStream) return false
    this.micStream.getAudioTracks().forEach((track) => {
      track.enabled = on
    })
    this.micOn = on
    return on
  }

  /** Ask Mynah's LLM. Used only when Mynah owns the conversation. */
  ask(text: string): Promise<Response | null> {
    return this.human(text, 'chat')
  }

  /** Make Mynah speak the text verbatim (no LLM round trip). */
  say(text: string): Promise<Response | null> {
    return this.human(text, 'echo')
  }

  private human(text: string, type: 'chat' | 'echo'): Promise<Response | null> {
    if (!this.sessionId || !text) return Promise.resolve(null)
    return fetch(`${this.opts.endpoint.replace(/\/+$/, '')}/human`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, type, interrupt: true, sessionid: this.sessionId }),
    }).catch(() => null)
  }

  interrupt(): Promise<Response | null> {
    if (!this.sessionId) return Promise.resolve(null)
    return fetch(`${this.opts.endpoint.replace(/\/+$/, '')}/interrupt_talk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionid: this.sessionId }),
    }).catch(() => null)
  }

  disconnect(): void {
    const wasOpen = Boolean(this.pc)
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => track.stop())
      this.micStream = null
    }
    try {
      this.pc?.close()
    } catch {
      /* already closed */
    }
    this.pc = null
    this.dc = null
    this.sessionId = null
    this.micOn = false
    if (wasOpen && this.state !== 'error') this.setState('idle')
  }

  private onDataMessage(raw: unknown): void {
    if (typeof raw !== 'string' || raw === 'pong') return
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'event') return
    // Subtitle protocol: status "start" begins a new turn, "ing" is a sentence,
    // "user" is the recognized visitor question.
    if (msg.status === 'start') this.opts.onSubtitle?.('', true)
    else if (msg.status === 'ing' && typeof msg.text === 'string') this.opts.onSubtitle?.(msg.text, false)
    else if (msg.status === 'user' && typeof msg.text === 'string') this.opts.onUserTranscript?.(msg.text)
  }
}

function waitForIce(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    // Non-trickle offer, but never let a slow host stall the call forever.
    const timer = setTimeout(resolve, 2000)
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer)
        resolve()
      }
    }
  })
}

// === Chroma keying =========================================================
//
// Mynah's avatar workers render onto a green screen. Its own SDK composites the
// remote video through a WebGL keyer — an iframe cannot do this, because the
// keyer needs the video texture itself. The shader below is an independent
// implementation of the same published contract (key colour, chroma-distance
// threshold with soft edge, greenness guard, despill, cover-fitted background).

export interface JaraChromaSettings {
  /** '#rrggbb' */
  keyColor: string
  similarity: number
  smoothness: number
  spill: number
}

export interface JaraChromaHandle {
  stop: () => void
}

const CHROMA_VERTEX = 'attribute vec2 p;varying vec2 uv;void main(){uv=vec2((p.x+1.)/2.,1.-(p.y+1.)/2.);gl_Position=vec4(p,0.,1.);}'

const CHROMA_FRAGMENT = `
  precision mediump float; varying vec2 uv; uniform sampler2D tex, bgTex;
  uniform vec3 keyRGB; uniform float similarity, smoothness, spill, hasBg;
  uniform vec2 bgScale, bgOffset;
  vec2 rgb2uv(vec3 c){ return vec2(c.r*-.169+c.g*-.331+c.b*.5+.5, c.r*.5+c.g*-.419+c.b*-.081+.5); }
  void main(){
    vec4 c = texture2D(tex, uv);
    float d = distance(rgb2uv(c.rgb), rgb2uv(keyRGB));
    float alpha = smoothstep(similarity, similarity + smoothness, d);
    float greenness = c.g - max(c.r, c.b);
    alpha = mix(1., alpha, smoothstep(0., .08, greenness));
    vec3 fg = vec3(c.r, mix(c.g, min(c.g, max(c.r, c.b)), spill), c.b);
    vec3 bg = texture2D(bgTex, uv * bgScale + bgOffset).rgb;
    gl_FragColor = mix(vec4(fg, 1.) * alpha, vec4(mix(bg, fg, alpha), 1.), hasBg);
  }`

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '')
  if (!m) return [0, 177, 64]
  return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)]
}

/**
 * Draw `video` into `canvas` with the green screen keyed out. Returns a handle,
 * or null when WebGL is unavailable (caller should then show the raw video).
 */
export function createJaraChromaKey(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  backgroundUrl: string | null,
  settings: JaraChromaSettings,
): JaraChromaHandle | null {
  const gl = canvas.getContext('webgl', { premultipliedAlpha: false, alpha: true }) as WebGLRenderingContext | null
  if (!gl) return null

  const compile = (type: number, src: string) => {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    return shader
  }
  const program = gl.createProgram()
  const vs = compile(gl.VERTEX_SHADER, CHROMA_VERTEX)
  const fs = compile(gl.FRAGMENT_SHADER, CHROMA_FRAGMENT)
  if (!program || !vs || !fs) return null
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.useProgram(program)

  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(program, 'p')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

  const makeTexture = (unit: number) => {
    const tex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  makeTexture(0)
  makeTexture(1)
  gl.activeTexture(gl.TEXTURE1)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))
  gl.uniform1i(gl.getUniformLocation(program, 'tex'), 0)
  gl.uniform1i(gl.getUniformLocation(program, 'bgTex'), 1)

  const [kr, kg, kb] = hexToRgb(settings.keyColor)
  gl.uniform3f(gl.getUniformLocation(program, 'keyRGB'), kr / 255, kg / 255, kb / 255)
  const uSimilarity = gl.getUniformLocation(program, 'similarity')
  const uSmoothness = gl.getUniformLocation(program, 'smoothness')
  const uSpill = gl.getUniformLocation(program, 'spill')
  gl.uniform1f(uSimilarity, settings.similarity)
  gl.uniform1f(uSmoothness, settings.smoothness)
  gl.uniform1f(uSpill, settings.spill)
  const uHasBg = gl.getUniformLocation(program, 'hasBg')
  const uBgScale = gl.getUniformLocation(program, 'bgScale')
  const uBgOffset = gl.getUniformLocation(program, 'bgOffset')
  gl.uniform1f(uHasBg, 0)
  gl.uniform2f(uBgScale, 1, 1)
  gl.uniform2f(uBgOffset, 0, 0)

  let bgW = 0
  let bgH = 0
  if (backgroundUrl) {
    const img = new Image()
    // Only a same-origin or CORS-open image can be a texture; otherwise we
    // silently keep transparent keying rather than fail the whole avatar.
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        gl.activeTexture(gl.TEXTURE1)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
        bgW = img.naturalWidth
        bgH = img.naturalHeight
        gl.uniform1f(uHasBg, 1)
      } catch {
        /* keep transparent keying */
      }
    }
    img.src = backgroundUrl
  }

  const fitBackground = () => {
    if (!bgW || !canvas.width) return
    const scale = Math.max(canvas.width / bgW, canvas.height / bgH)
    const sx = canvas.width / (bgW * scale)
    const sy = canvas.height / (bgH * scale)
    gl.uniform2f(uBgScale, sx, sy)
    gl.uniform2f(uBgOffset, (1 - sx) / 2, (1 - sy) / 2)
  }

  let raf = 0
  const draw = () => {
    if (video.readyState >= 2 && video.videoWidth) {
      if (canvas.width !== video.videoWidth) {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
      }
      gl.viewport(0, 0, canvas.width, canvas.height)
      fitBackground()
      gl.activeTexture(gl.TEXTURE0)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
    raf = requestAnimationFrame(draw)
  }
  raf = requestAnimationFrame(draw)

  return {
    stop() {
      cancelAnimationFrame(raf)
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext()
      } catch {
        /* context already gone */
      }
    },
  }
}
