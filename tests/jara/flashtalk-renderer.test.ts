/**
 * FlashTalkRenderer lifecycle: handshake, audio pacing, frame delivery and the
 * refusal to claim readiness without proof.
 *
 * A fake socket stands in for the GPU server so these run with no hardware.
 * The fake mimics the real server's ordering: `init_ok` (text) before any
 * binary video, and strict rejection of wrong-sized AUDI payloads.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { FlashTalkRenderer, getFlashTalkCapability, type WebSocketLike } from '../../src/lib/jara-flashtalk-renderer'
import { FLASHTALK_DEFAULT_PARAMS, planFlashTalkAudio } from '../../src/lib/jara-flashtalk'
import { getRendererCapability, submitAvatarRenderJob } from '../../src/lib/jara-renderer'

/** Indirection so the test reads clearly and the import stays used once. */
function getRendererCapabilityForTest() {
  return getRendererCapability()
}

type Listener = (ev: any) => void

/** Minimal server-faithful fake. */
class FakeSocket implements WebSocketLike {
  sent: Array<string | Uint8Array> = []
  closed = false
  private listeners = new Map<string, Listener[]>()

  constructor(
    private readonly onSend: (data: string | Uint8Array, socket: FakeSocket) => void,
    private readonly autoOpen = true,
  ) {
    if (autoOpen) queueMicrotask(() => this.emit('open', {}))
  }

  addEventListener(type: string, cb: Listener) {
    const list = this.listeners.get(type) || []
    list.push(cb)
    this.listeners.set(type, list)
  }

  emit(type: string, ev: any) {
    for (const cb of this.listeners.get(type) || []) cb(ev)
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (typeof data === 'string') {
      this.sent.push(data)
      this.onSend(data, this)
      return
    }
    const view = data as ArrayBufferView
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    this.sent.push(bytes)
    this.onSend(bytes, this)
  }

  close() {
    this.closed = true
    queueMicrotask(() => this.emit('close', { code: 1000, reason: 'client closed' }))
  }
}

const INIT_OK_25 = JSON.stringify({
  type: 'init_ok',
  frame_num: 29,
  motion_frames_num: 1,
  slice_len: 28,
  fps: 25,
  height: 704,
  width: 416,
})

function buildVideo(frames: Buffer[]): ArrayBuffer {
  const header = Buffer.alloc(8)
  header.write('VIDX', 0, 'ascii')
  header.writeUInt32LE(frames.length, 4)
  const parts: Buffer[] = [header]
  for (const f of frames) {
    const len = Buffer.alloc(4)
    len.writeUInt32LE(f.byteLength, 0)
    parts.push(len, f)
  }
  const buf = Buffer.concat(parts)
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

test('connect completes the init handshake and reports ready only after init_ok', async () => {
  let socket: FakeSocket
  const states: string[] = []
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    onState: (state) => states.push(state),
    socketFactory: () => {
      socket = new FakeSocket((data, self) => {
        if (typeof data === 'string') {
          const msg = JSON.parse(data)
          if (msg.type === 'init') queueMicrotask(() => self.emit('message', { data: INIT_OK_25 }))
        }
      })
      return socket
    },
  })

  const params = await renderer.connect()
  assert.equal(renderer.currentState, 'ready')
  assert.deepEqual(states, ['connecting', 'ready'])
  // Server-reported values win over our defaults.
  assert.equal(params.fps, 25)
  assert.equal(params.frameNum, 29)

  // The first thing sent must be the init frame, carrying the reference image.
  const init = JSON.parse(socket!.sent[0] as string)
  assert.equal(init.type, 'init')
  assert.equal(init.ref_image, 'aGVsbG8=')
  await renderer.close()
})

test('connect re-derives audio framing from init_ok when the server disagrees with config', async () => {
  // Configure a deliberately wrong assumption; the server must correct it.
  const serverInitOk = JSON.stringify({ type: 'init_ok', frame_num: 30, motion_frames_num: 2, fps: 25 })
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    params: { frameNum: 29, motionFramesNum: 1 },
    socketFactory: () =>
      new FakeSocket((data, self) => {
        if (typeof data === 'string') queueMicrotask(() => self.emit('message', { data: serverInitOk }))
      }),
  })
  const params = await renderer.connect()
  assert.equal(params.frameNum, 30)
  assert.equal(params.motionFramesNum, 2)
  // 28 emitted frames at 25 fps / 16 kHz.
  assert.equal(renderer.audioPlan.chunkSamples, 17920)
  assert.equal(renderer.audioPlan.chunkBytes, 35840)
  await renderer.close()
})

test('frames are delivered only after a decode, in order', async () => {
  const received: Array<{ index: number; bytes: number[] }> = []
  const frames = [Buffer.from([1, 2]), Buffer.from([3, 4, 5])]
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    onFrame: (jpeg, index) => received.push({ index, bytes: [...jpeg] }),
    socketFactory: () =>
      new FakeSocket((data, self) => {
        if (typeof data === 'string') {
          queueMicrotask(() => {
            self.emit('message', { data: INIT_OK_25 })
            self.emit('message', { data: buildVideo(frames) })
          })
        }
      }),
  })
  await renderer.connect()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(received.length, 2)
  assert.deepEqual(received[0], { index: 0, bytes: [1, 2] })
  assert.deepEqual(received[1], { index: 1, bytes: [3, 4, 5] })
  await renderer.close()
})

test('pushAudio emits exact chunks only; the tail waits for more audio or flush', async () => {
  let socket: FakeSocket
  const audioMessages: Uint8Array[] = []
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    // Source already at model rate so resampling is a no-op here.
    sourceSampleRate: 16000,
    socketFactory: () => {
      socket = new FakeSocket((data, self) => {
        if (typeof data === 'string') queueMicrotask(() => self.emit('message', { data: INIT_OK_25 }))
        else audioMessages.push(data as Uint8Array)
      })
      return socket
    },
  })
  await renderer.connect()
  const plan = renderer.audioPlan

  // One and a half chunks: exactly one full chunk must go out.
  const half = Math.floor(plan.chunkSamples / 2)
  const emitted = renderer.pushAudio(new Int16Array(plan.chunkSamples + half))
  assert.equal(emitted, 1)
  assert.equal(audioMessages.length, 1)
  // Magic + exact PCM body.
  assert.equal(audioMessages[0].byteLength, plan.chunkBytes + 4)
  assert.equal(Buffer.from(audioMessages[0].subarray(0, 4)).toString('ascii'), 'AUDI')

  // Flush sends the remainder, zero-padded to a full chunk.
  assert.equal(renderer.flush(), true)
  assert.equal(audioMessages.length, 2)
  assert.equal(audioMessages[1].byteLength, plan.chunkBytes + 4)
  // The tail past the real audio is silence.
  const tail = audioMessages[1].subarray(4 + half * 2)
  assert.ok(tail.every((b) => b === 0), 'padding must be silence')
  await renderer.close()
})

test('pushAudio resamples Jara TTS audio to the model rate before chunking', async () => {
  let socket: FakeSocket
  const audioMessages: Uint8Array[] = []
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    // 24 kHz TTS, as many Piper voices emit.
    sourceSampleRate: 24000,
    socketFactory: () => {
      socket = new FakeSocket((data, self) => {
        if (typeof data === 'string') queueMicrotask(() => self.emit('message', { data: INIT_OK_25 }))
        else audioMessages.push(data as Uint8Array)
      })
      return socket
    },
  })
  await renderer.connect()
  const plan = renderer.audioPlan
  // 24 kHz samples that resample to exactly one 16 kHz chunk.
  const sourceSamples = Math.ceil((plan.chunkSamples * 24000) / 16000)
  renderer.pushAudio(new Int16Array(sourceSamples))
  assert.equal(audioMessages.length, 1)
  assert.equal(audioMessages[0].byteLength, plan.chunkBytes + 4)
  await renderer.close()
})

test('pushAudio before ready is refused rather than silently buffered', async () => {
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    socketFactory: () => new FakeSocket(() => {}),
  })
  assert.throws(() => renderer.pushAudio(new Int16Array(100)), /Cannot push audio while the renderer is idle/)
  await renderer.close()
})

test('a server error frame surfaces as an error state, not a hang', async () => {
  const states: string[] = []
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    connectTimeoutMs: 2000,
    onState: (s) => states.push(s),
    socketFactory: () =>
      new FakeSocket((data, self) => {
        if (typeof data === 'string') {
          queueMicrotask(() =>
            self.emit('message', { data: JSON.stringify({ type: 'error', message: 'Init failed: NPU out of memory' }) }),
          )
        }
      }),
  })
  await assert.rejects(() => renderer.connect(), /NPU out of memory/)
  assert.ok(states.includes('error'), 'the failure must be reported as an error state, not left connecting')
})

test('a truncated VIDX frame fails loudly instead of emitting garbage', async () => {
  const received: Buffer[] = []
  const states: string[] = []
  const corrupt = Buffer.alloc(12)
  corrupt.write('VIDX', 0, 'ascii')
  corrupt.writeUInt32LE(1, 4)
  corrupt.writeUInt32LE(9999, 8) // declares far more than it carries

  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    onFrame: (jpeg) => received.push(jpeg),
    onState: (s) => states.push(s),
    socketFactory: () =>
      new FakeSocket((data, self) => {
        if (typeof data === 'string') {
          queueMicrotask(() => {
            self.emit('message', { data: INIT_OK_25 })
            self.emit('message', { data: corrupt.buffer.slice(corrupt.byteOffset, corrupt.byteOffset + corrupt.byteLength) })
          })
        }
      }),
  })
  await renderer.connect()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(received.length, 0, 'no frame may be emitted from a corrupt payload')
  assert.ok(states.includes('error'))
  await renderer.close()
})

test('a throwing frame consumer does not tear down the session', async () => {
  const states: string[] = []
  let delivered = 0
  const renderer = new FlashTalkRenderer({
    url: 'ws://127.0.0.1:8765',
    refImagePngBase64: 'aGVsbG8=',
    onState: (s) => states.push(s),
    onFrame: () => {
      delivered += 1
      throw new Error('consumer blew up')
    },
    socketFactory: () =>
      new FakeSocket((data, self) => {
        if (typeof data === 'string') {
          queueMicrotask(() => {
            self.emit('message', { data: INIT_OK_25 })
            self.emit('message', { data: buildVideo([Buffer.from([1]), Buffer.from([2])]) })
          })
        }
      }),
  })
  await renderer.connect()
  await new Promise((r) => setTimeout(r, 10))
  // Both frames are still attempted; the socket is not closed by the throw.
  assert.equal(delivered, 2)
  assert.ok(states.includes('error'), 'consumer failure is reported')
  await renderer.close()
})

test('a non-websocket URL and a bad URL are refused before any socket work', async () => {
  assert.throws(
    () => new FlashTalkRenderer({ url: '', refImagePngBase64: 'x' }),
    /requires a ws:\/\/ or wss:\/\/ URL/,
  )
  const renderer = new FlashTalkRenderer({
    url: 'http://127.0.0.1:8765',
    refImagePngBase64: 'x',
    socketFactory: () => new FakeSocket(() => {}),
  })
  await assert.rejects(() => renderer.connect(), /must start with ws:\/\/ or wss:\/\//)
})

test('capability is honest: configured is not the same as ready', (t) => {
  const prevUrl = process.env.JARA_FLASHTALK_WS_URL
  const prevRef = process.env.JARA_FLASHTALK_REF_IMAGE
  t.after(() => {
    if (prevUrl === undefined) delete process.env.JARA_FLASHTALK_WS_URL
    else process.env.JARA_FLASHTALK_WS_URL = prevUrl
    if (prevRef === undefined) delete process.env.JARA_FLASHTALK_REF_IMAGE
    else process.env.JARA_FLASHTALK_REF_IMAGE = prevRef
  })

  delete process.env.JARA_FLASHTALK_WS_URL
  delete process.env.JARA_FLASHTALK_REF_IMAGE
  const off = getFlashTalkCapability()
  assert.equal(off.configured, false)
  assert.equal(off.ready, false)
  assert.match(String(off.reason), /JARA_FLASHTALK_WS_URL is not set/)

  process.env.JARA_FLASHTALK_WS_URL = 'ws://127.0.0.1:8765'
  const noRef = getFlashTalkCapability()
  assert.equal(noRef.configured, true)
  assert.equal(noRef.ready, false, 'an endpoint without a reference portrait cannot start a session')
  assert.match(String(noRef.reason), /JARA_FLASHTALK_REF_IMAGE is required/)

  process.env.JARA_FLASHTALK_REF_IMAGE = 'aGVsbG8='
  const ready = getFlashTalkCapability()
  assert.equal(ready.ready, true)
  assert.equal(ready.reason, null)
  assert.equal(ready.audio.chunkSamples, 17920)

  process.env.JARA_FLASHTALK_WS_URL = 'http://not-a-socket'
  const badScheme = getFlashTalkCapability()
  assert.equal(badScheme.configured, false)
  assert.match(String(badScheme.reason), /ws:\/\/ or wss:\/\//)
})

test('a misconfigured frame rate is reported as not ready, not as a working renderer', (t) => {
  const prev = { url: process.env.JARA_FLASHTALK_WS_URL, ref: process.env.JARA_FLASHTALK_REF_IMAGE, fps: process.env.JARA_FLASHTALK_FPS }
  t.after(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restore('JARA_FLASHTALK_WS_URL', prev.url)
    restore('JARA_FLASHTALK_REF_IMAGE', prev.ref)
    restore('JARA_FLASHTALK_FPS', prev.fps)
  })
  process.env.JARA_FLASHTALK_WS_URL = 'ws://127.0.0.1:8765'
  process.env.JARA_FLASHTALK_REF_IMAGE = 'aGVsbG8='
  process.env.JARA_FLASHTALK_FPS = '30'
  const cap = getFlashTalkCapability()
  assert.equal(cap.ready, false)
  assert.match(String(cap.reason), /not sample-aligned/)
})

test('defaults are self-consistent with the documented upstream chunk size', () => {
  const plan = planFlashTalkAudio(FLASHTALK_DEFAULT_PARAMS)
  assert.equal(plan.chunkSamples, 17920, 'must match upstream AUDIO_CHUNK_SAMPLES comment')
})

test('the renderer boundary surfaces a misconfiguration instead of silently falling back', (t) => {
  const keys = ['JARA_FLASHTALK_WS_URL', 'JARA_FLASHTALK_REF_IMAGE', 'JARA_FLASHTALK_FPS', 'JARA_GPU_WORKER_URL', 'LIVEKIT_URL']
  const prev = new Map<string, string | undefined>()
  for (const k of keys) {
    prev.set(k, process.env[k])
    delete process.env[k]
  }
  t.after(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // Unset: the default contract is untouched.
  const fallback = getRendererCapabilityForTest()
  assert.equal(fallback.mode, 'browser_fallback')
  assert.equal(fallback.flashTalkWsMisconfigured, false)

  // Endpoint set but framing impossible: reported, not swallowed.
  process.env.JARA_FLASHTALK_WS_URL = 'ws://127.0.0.1:8765'
  process.env.JARA_FLASHTALK_REF_IMAGE = 'aGVsbG8='
  process.env.JARA_FLASHTALK_FPS = '30'
  const broken = getRendererCapabilityForTest()
  assert.equal(broken.mode, 'flashtalk_ws', 'a broken config must not masquerade as browser fallback')
  assert.equal(broken.flashTalkWsMisconfigured, true)
  assert.match(broken.label, /misconfigured/)
  assert.match(broken.label, /not sample-aligned/)

  // Invalid scheme is likewise reported.
  process.env.JARA_FLASHTALK_WS_URL = 'http://127.0.0.1:8765'
  delete process.env.JARA_FLASHTALK_FPS
  const badScheme = getRendererCapabilityForTest()
  assert.equal(badScheme.mode, 'flashtalk_ws')
  assert.equal(badScheme.flashTalkWsMisconfigured, true)
  assert.match(badScheme.label, /ws:\/\/ or wss:\/\//)
})

test('a batch render request names FlashTalk instead of pretending to be browser fallback', async (t) => {
  const keys = ['JARA_FLASHTALK_WS_URL', 'JARA_FLASHTALK_REF_IMAGE', 'JARA_GPU_WORKER_URL', 'COMFYUI_API_URL', 'RUNNINGHUB_API_KEY', 'RUNNINGHUB_WORKFLOW_ID']
  const prev = new Map<string, string | undefined>()
  for (const k of keys) {
    prev.set(k, process.env[k])
    delete process.env[k]
  }
  t.after(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // Nothing configured: unchanged legacy message.
  const none = await submitAvatarRenderJob({ script: 'hello' })
  assert.equal(none.ok, false)
  assert.equal(none.backend, 'browser_fallback')
  assert.equal(none.httpStatus, 503)

  // FlashTalk selected: the failure must not claim browser_fallback.
  process.env.JARA_FLASHTALK_WS_URL = 'ws://127.0.0.1:8765'
  process.env.JARA_FLASHTALK_REF_IMAGE = 'aGVsbG8='
  const ft = await submitAvatarRenderJob({ script: 'hello' })
  assert.equal(ft.ok, false)
  assert.equal(ft.backend, 'flashtalk_ws')
  assert.equal(ft.httpStatus, 503)
  assert.match(String(ft.error), /realtime renderer/)
  assert.doesNotMatch(String(ft.error), /No GPU avatar/, 'must not report the browser_fallback message')
})
