/**
 * FlashTalk WebSocket protocol contract.
 *
 * These tests pin the wire format to what OmniRT's server actually implements
 * (`model_backends/flashtalk/flashtalk_ws_server.py`), including the details its
 * README omits: the exact AUDI chunk length, the missing `sample_rate` in
 * `init_ok`, and the VIDX framing. Getting any of these wrong produces a
 * server that answers with errors or, worse, an avatar whose mouth moves at the
 * wrong speed with no visible failure.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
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
} from '../../src/lib/jara-flashtalk'

/** Build a VIDX message the way the server does. */
function buildVideo(frames: Buffer[], nFramesOverride?: number): Buffer {
  const header = Buffer.alloc(8)
  header.write('VIDX', 0, 'ascii')
  header.writeUInt32LE(nFramesOverride ?? frames.length, 4)
  const parts: Buffer[] = [header]
  for (const frame of frames) {
    const len = Buffer.alloc(4)
    len.writeUInt32LE(frame.byteLength, 0)
    parts.push(len, frame)
  }
  return Buffer.concat(parts)
}

test('audio framing matches the shipped defaults: 28 emitted frames, 17920 samples', () => {
  const plan = planFlashTalkAudio(FLASHTALK_DEFAULT_PARAMS)
  assert.equal(plan.sliceLen, 28, 'slice_len = frame_num - motion_frames_num')
  // Upstream: AUDIO_CHUNK_SAMPLES = SLICE_LEN * SAMPLE_RATE // TGT_FPS  # 17920
  assert.equal(plan.chunkSamples, 17920)
  assert.equal(plan.chunkBytes, 35840)
  // 28 frames at 25 fps is 1.12 s of audio per chunk.
  assert.equal(plan.chunkMs, 1120)
})

test('framing rejects a configuration whose chunks are not sample-aligned', () => {
  // 28 emitted frames at 30 fps over 16 kHz is not an integer number of samples.
  const bad: FlashTalkParams = { ...FLASHTALK_DEFAULT_PARAMS, fps: 30 }
  assert.throws(() => planFlashTalkAudio(bad), FlashTalkProtocolError)
  try {
    planFlashTalkAudio(bad)
  } catch (error) {
    assert.match((error as Error).message, /not sample-aligned/)
  }
})

test('framing rejects impossible motion-frame counts', () => {
  assert.throws(
    () => planFlashTalkAudio({ ...FLASHTALK_DEFAULT_PARAMS, motionFramesNum: 29 }),
    /must be >= 0 and < frameNum/,
  )
  assert.throws(() => planFlashTalkAudio({ ...FLASHTALK_DEFAULT_PARAMS, fps: 0 }), /Invalid FlashTalk parameter/)
})

test('AUDI payload is magic + exactly chunkBytes of PCM', () => {
  const plan = planFlashTalkAudio(FLASHTALK_DEFAULT_PARAMS)
  const pcm = Buffer.alloc(plan.chunkBytes)
  const payload = encodeFlashTalkAudio(pcm, plan.chunkBytes)
  assert.equal(payload.byteLength, plan.chunkBytes + 4)
  assert.equal(payload.subarray(0, 4).toString('ascii'), 'AUDI')
})

test('AUDI payload refuses a partial chunk instead of letting the server reject it', () => {
  const plan = planFlashTalkAudio(FLASHTALK_DEFAULT_PARAMS)
  assert.throws(
    () => encodeFlashTalkAudio(Buffer.alloc(plan.chunkBytes - 2), plan.chunkBytes),
    /must be exactly 35840 bytes/,
  )
})

test('init payload carries the reference image and documented defaults', () => {
  const raw = JSON.parse(buildFlashTalkInit({ refImagePngBase64: 'aGVsbG8=' }))
  assert.equal(raw.type, 'init')
  assert.equal(raw.ref_image, 'aGVsbG8=')
  assert.equal(raw.seed, 9999)
  assert.match(raw.prompt, /A person is talking/)
  assert.throws(() => buildFlashTalkInit({ refImagePngBase64: '' }), /requires a base64/)
})

test('init_ok is parsed and the absent sample_rate is reported as assumed, not invented', () => {
  // Exactly what the server sends — note there is no sample_rate field.
  const event = parseFlashTalkControl(
    JSON.stringify({
      type: 'init_ok',
      frame_num: 29,
      motion_frames_num: 1,
      slice_len: 28,
      fps: 20,
      height: 704,
      width: 416,
    }),
  )
  assert.equal(event.type, 'init_ok')
  if (event.type !== 'init_ok') return
  assert.equal(event.sampleRateAssumed, true, 'the server never reports sample_rate')
  assert.equal(event.sampleRate, 16000, 'falls back to the documented default')
  assert.equal(event.frameNum, 29)
  assert.equal(event.motionFramesNum, 1)
  assert.equal(event.height, 704)
  assert.equal(event.width, 416)
})

test('init_ok honours a reported sample_rate when a deployment does send one', () => {
  const event = parseFlashTalkControl(
    JSON.stringify({ type: 'init_ok', frame_num: 29, motion_frames_num: 1, fps: 20, sample_rate: 24000 }),
  )
  assert.equal(event.type, 'init_ok')
  if (event.type !== 'init_ok') return
  assert.equal(event.sampleRateAssumed, false)
  assert.equal(event.sampleRate, 24000)
})

test('control frames: close_ok, error and unknown are distinguished', () => {
  assert.equal(parseFlashTalkControl('{"type":"close_ok"}').type, 'close_ok')
  const err = parseFlashTalkControl('{"type":"error","message":"Init failed: OOM"}')
  assert.equal(err.type, 'error')
  if (err.type === 'error') assert.match(err.message, /OOM/)
  assert.equal(parseFlashTalkControl('{"type":"something_new"}').type, 'unknown')
  assert.equal(parseFlashTalkControl('not json at all').type, 'unknown')
})

test('VIDX batch framing decodes every frame in order', () => {
  const frames = [Buffer.from([0xff, 0xd8, 1]), Buffer.from([0xff, 0xd8, 2, 3]), Buffer.from([0xff, 0xd8, 4])]
  const decoded = parseFlashTalkVideo(buildVideo(frames))
  assert.equal(decoded.length, 3)
  decoded.forEach((frame, i) => assert.deepEqual([...frame], [...frames[i]]))
})

test('VIDX progressive framing (one frame per message) also decodes', () => {
  const frame = Buffer.from([0xff, 0xd8, 9, 9])
  const decoded = parseFlashTalkVideo(buildVideo([frame]))
  assert.equal(decoded.length, 1)
  assert.deepEqual([...decoded[0]], [...frame])
})

test('VIDX rejects hostile or truncated lengths instead of reading out of bounds', () => {
  // Declares 5 frames but carries none.
  assert.throws(() => parseFlashTalkVideo(buildVideo([], 5)), /Truncated frame header/)

  // Declares a frame longer than the buffer.
  const lying = Buffer.alloc(12)
  lying.write('VIDX', 0, 'ascii')
  lying.writeUInt32LE(1, 4)
  lying.writeUInt32LE(9999, 8)
  assert.throws(() => parseFlashTalkVideo(lying), /Truncated frame body/)

  // Missing magic.
  assert.throws(() => parseFlashTalkVideo(Buffer.from('NOPE0000')), /missing the VIDX magic/)

  // Too short to even contain a header.
  assert.throws(() => parseFlashTalkVideo(Buffer.alloc(4)), /too short/)

  // Frame count is bounded.
  const many = Buffer.alloc(8)
  many.write('VIDX', 0, 'ascii')
  many.writeUInt32LE(10_000, 4)
  assert.throws(() => parseFlashTalkVideo(many), /Refusing 10000 frames/)
})

test('PCM chunker emits only complete fixed-size chunks and buffers the remainder', () => {
  const chunker = new PcmChunker(4)
  assert.deepEqual(chunker.push(new Int16Array([1, 2, 3])), [], 'a partial chunk is held, never sent')
  assert.equal(chunker.bufferedSamples, 3)

  const chunks = chunker.push(new Int16Array([4, 5, 6, 7, 8]))
  assert.equal(chunks.length, 2, '3+5 = 8 samples = two 4-sample chunks')
  assert.deepEqual([...chunks[0]], [1, 2, 3, 4])
  assert.deepEqual([...chunks[1]], [5, 6, 7, 8])
  assert.equal(chunker.bufferedSamples, 0)
})

test('PCM chunker flush zero-pads the tail to one full chunk', () => {
  const chunker = new PcmChunker(4)
  chunker.push(new Int16Array([7, 8]))
  const tail = chunker.flushPadded()
  assert.ok(tail)
  assert.deepEqual([...tail], [7, 8, 0, 0])
  assert.equal(chunker.flushPadded(), null, 'flushing twice does not resend')
})

test('PCM chunker rejects a nonsensical chunk size', () => {
  assert.throws(() => new PcmChunker(0), /positive integer/)
  assert.throws(() => new PcmChunker(1.5), /positive integer/)
})

test('resampling converts Jara TTS rates to the model rate without changing pitch semantics', () => {
  // 22.05 kHz -> 16 kHz, the common Piper case.
  const source = new Int16Array(2205).fill(1000)
  const out = resampleInt16(source, 22050, 16000)
  assert.equal(out.length, 1600)
  // A DC signal stays DC: no attenuation or clipping introduced.
  assert.ok(out.every((v) => Math.abs(v - 1000) <= 1))

  // Same rate is a pass-through.
  const same = resampleInt16(source, 16000, 16000)
  assert.deepEqual([...same], [...source])

  assert.throws(() => resampleInt16(source, 0, 16000), /must be positive/)
})

test('resampling is clamped to the int16 range', () => {
  // Alternating extremes would overshoot linear interpolation without clamping.
  const harsh = new Int16Array([32767, -32768, 32767, -32768])
  const out = resampleInt16(harsh, 8000, 16000)
  assert.ok(out.every((v) => v >= -32768 && v <= 32767))
})

test('toInt16 reads little-endian regardless of platform', () => {
  const buf = Buffer.alloc(4)
  buf.writeInt16LE(1234, 0)
  buf.writeInt16LE(-4321, 2)
  const out = toInt16(buf)
  assert.deepEqual([...out], [1234, -4321])
})
