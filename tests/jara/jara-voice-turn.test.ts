import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createVadState,
  updateVad,
  frameRms,
  byteTimeDomainToRms,
  DEFAULT_VAD_CONFIG,
} from '../../src/lib/jara-vad'
import {
  createTurnController,
  pushFrame,
  setJaraSpeaking,
  shouldRejectTranscript,
  noteAcceptedTranscript,
  normalizeLanguageHint,
  splitSentencesForSpeech,
} from '../../src/lib/jara-voice-turn'
import { inferEmotion, expressionWeights, gazeTarget } from '../../src/lib/jara-expression'

const FRAME = 30
const LOUD = 0.2
const QUIET = 0.001

function feed(update: (rms: number) => string | null, frames: Array<[number, number]>): string[] {
  const out: string[] = []
  for (const [rms, count] of frames) {
    for (let i = 0; i < count; i++) {
      const ev = update(rms)
      if (ev) out.push(ev)
    }
  }
  return out
}

test('frameRms and byteTimeDomainToRms compute normalized energy', () => {
  assert.equal(frameRms(new Float32Array(0)), 0)
  assert.ok(frameRms(new Float32Array([0.5, -0.5, 0.5, -0.5])) > 0.49)
  assert.equal(byteTimeDomainToRms(new Uint8Array(0)), 0)
  const silence = byteTimeDomainToRms(new Uint8Array(1024).fill(128))
  assert.equal(silence, 0)
  const loud = byteTimeDomainToRms(new Uint8Array(1024).fill(255))
  assert.ok(loud > 0.5)
})

test('VAD: onset -> speech -> end-of-turn after trailing silence (EOT)', () => {
  const st = createVadState()
  let start: string | null = null
  let end: string | null = null
  for (let i = 0; i < 10; i++) {
    const ev = updateVad(st, LOUD, FRAME, DEFAULT_VAD_CONFIG)
    if (ev?.type === 'speech_start') start = 'started'
  }
  assert.equal(start, 'started')
  for (let i = 0; i < Math.ceil(DEFAULT_VAD_CONFIG.endOfTurnSilenceMs / FRAME) + 2; i++) {
    const ev = updateVad(st, QUIET, FRAME, DEFAULT_VAD_CONFIG)
    if (ev?.type === 'speech_end') end = 'ended'
  }
  assert.equal(end, 'ended')
})

test('VAD: short chirp does not produce speech_start (onset hysteresis)', () => {
  const st = createVadState()
  const events: string[] = []
  // 2 loud frames < onsetFrames=3, then silence — should never fire speech_start
  const update = (rms: number) => updateVad(st, rms, FRAME, DEFAULT_VAD_CONFIG)?.type ?? null
  events.push(...feed(update, [[LOUD, 2], [QUIET, 5]]))
  assert.ok(!events.includes('speech_start'))
})

test('VAD: max utterance forces a boundary (monologue cannot block forever)', () => {
  const st = createVadState()
  const cfg = { ...DEFAULT_VAD_CONFIG, maxUtteranceMs: 900 }
  let forced = false
  for (let i = 0; i < 200; i++) {
    const ev = updateVad(st, LOUD, FRAME, cfg)
    if (ev?.type === 'speech_end' && ev.forced) forced = true
  }
  assert.equal(forced, true)
})

test('normalizeLanguageHint maps Bangla/English variants, rejects others', () => {
  for (const v of ['bn', 'bn-BD', 'bn-IN', 'bangla', 'bengali', 'BN_bd']) {
    assert.equal(normalizeLanguageHint(v), 'bn', v)
  }
  for (const v of ['en', 'en-US', 'en_GB', 'english']) {
    assert.equal(normalizeLanguageHint(v), 'en', v)
  }
  assert.equal(normalizeLanguageHint('fr-FR'), undefined)
  assert.equal(normalizeLanguageHint(undefined), undefined)
  assert.equal(normalizeLanguageHint(''), undefined)
})

test('splitSentencesForSpeech: English + Bangla danda splitting and length caps', () => {
  const en = splitSentencesForSpeech('Hello there. How are you doing today? I am fine!')
  assert.deepEqual(en, ['Hello there.', 'How are you doing today?', 'I am fine!'])

  const bn = splitSentencesForSpeech('আমি ঠিক আছি। আপনি কেমন আছেন?')
  assert.deepEqual(bn, ['আমি ঠিক আছি।', 'আপনি কেমন আছেন?'])

  const long = splitSentencesForSpeech('word '.repeat(200).trim(), 100)
  for (const chunk of long) assert.ok(chunk.length <= 100, `chunk too long: ${chunk.length}`)

  assert.deepEqual(splitSentencesForSpeech('   '), [])
})

test('turn controller: barge-in fires only after sustained human speech during JARA playback', () => {
  const c = createTurnController()
  setJaraSpeaking(c, true)
  const events: string[] = []
  for (let i = 0; i < 10; i++) {
    for (const ev of pushFrame(c, LOUD, FRAME)) events.push(ev.type)
  }
  assert.ok(events.includes('barge_in'))
  // JARA stops speaking -> no more barge-in events, VAD still segments turns
  setJaraSpeaking(c, false)
  const evs: string[] = []
  for (let i = 0; i < 8; i++) for (const ev of pushFrame(c, LOUD, FRAME)) evs.push(ev.type)
  assert.ok(!evs.includes('barge_in'))
})

test('transcript gate: rejects short and duplicate transcripts, accepts fresh ones', () => {
  const c = createTurnController()
  assert.equal(shouldRejectTranscript(c, 'a', 1000).reject, true)
  noteAcceptedTranscript(c, 'Hello Jara', 1000)
  assert.equal(shouldRejectTranscript(c, 'Hello Jara', 1100).reason, 'duplicate_transcript')
  assert.equal(shouldRejectTranscript(c, 'Hello Jara', 1000 + 10_000).reject, false)
  assert.equal(shouldRejectTranscript(c, 'Something else', 1100).reject, false)
})

test('inferEmotion: English and Bangla keyword inference with intensity bounds', () => {
  assert.equal(inferEmotion('That is absolutely amazing, great job!').emotion, 'happy')
  assert.equal(inferEmotion('I am so sorry for your loss').emotion, 'sad')
  assert.equal(inferEmotion('This is a security risk, please be careful').emotion, 'concerned')
  assert.equal(inferEmotion('আমি খুব দুঃখিত').emotion, 'sad')
  assert.equal(inferEmotion('অভিনন্দন! চমৎকার হয়েছে').emotion, 'happy')
  assert.equal(inferEmotion('hmm, let me think about this').emotion, 'thinking')
  assert.equal(inferEmotion('').emotion, 'neutral')
  const em = inferEmotion('EXCELLENT!!! WONDERFUL!!!')
  assert.ok(em.intensity > 0 && em.intensity <= 1)
})

test('expressionWeights: bounded, emotion-appropriate, neutral fallback', () => {
  const happy = expressionWeights('happy', 1)
  assert.ok(happy.mouthSmileBoost_L > 0)
  assert.equal(happy.mouthFrown_L, 0)
  const angry = expressionWeights('angry', 1)
  assert.ok(angry.browDown_L > angry.mouthSmileBoost_L)
  const neutral = expressionWeights('neutral', 1)
  const allZero = Object.values(neutral).every((v) => v === 0)
  assert.equal(allZero, true)
  const outOfRange = expressionWeights('sad', 42)
  for (const v of Object.values(outOfRange)) {
    assert.ok(v >= 0 && v <= 1)
  }
})

test('gazeTarget: bounded drift, deterministic', () => {
  for (const t of [0, 1.5, 100, 9999]) {
    const g = gazeTarget(t)
    assert.ok(Math.abs(g.x) <= 0.3 && Math.abs(g.y) <= 0.2, `gaze out of bounds at t=${t}`)
  }
  assert.deepEqual(gazeTarget(3.3), gazeTarget(3.3))
})
