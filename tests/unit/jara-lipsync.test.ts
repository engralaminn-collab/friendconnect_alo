import test from 'node:test'
import assert from 'node:assert/strict'
import {
  blinkAmount,
  computeVisemes,
  nextBlinkDelayMs,
  smoothLevel,
  VISEME_KEYS,
  VISME_TO_MORPH_NAME,
} from '../../src/lib/jara-lipsync'

test('computeVisemes: silence relaxes the mouth but keeps a soft smile', () => {
  const v = computeVisemes(3.2, 0)
  assert.equal(v.jawOpen, 0)
  assert.equal(v.mouthClose, 0)
  assert.ok(v.mouthSmileL >= 0 && v.mouthSmileL <= 0.25, 'baseline smile stays subtle')
  assert.equal(v.mouthSmileL, v.mouthSmileR)
})

test('computeVisemes: full level opens the jaw and is clamped', () => {
  const v = computeVisemes(1.7, 1)
  assert.ok(v.jawOpen > 0.2, `jaw should open with amplitude, got ${v.jawOpen}`)
  for (const key of VISEME_KEYS) {
    assert.ok(v[key] >= 0 && v[key] <= 1, `${key} out of range: ${v[key]}`)
  }
})

test('computeVisemes: deterministic in (t, level)', () => {
  const a = computeVisemes(9.31, 0.66)
  const b = computeVisemes(9.31, 0.66)
  assert.deepEqual(a, b)
})

test('computeVisemes: non-finite input does not produce NaN', () => {
  const v = computeVisemes(Number.NaN, Number.POSITIVE_INFINITY)
  for (const key of VISEME_KEYS) {
    assert.ok(Number.isFinite(v[key]) && v[key] >= 0 && v[key] <= 1, `${key} invalid: ${v[key]}`)
  }
})

test('computeVisemes: every viseme key maps to a facecap morph name', () => {
  for (const key of VISEME_KEYS) {
    const name = VISME_TO_MORPH_NAME[key]
    assert.ok(typeof name === 'string' && name.length > 0, `missing morph name for ${key}`)
  }
})

test('smoothLevel: attack is faster than decay and clamps', () => {
  const up = smoothLevel(0, 1, 0.5, 0.1)
  const down = smoothLevel(1, 0, 0.5, 0.1)
  assert.equal(up, 0.5)
  assert.equal(down, 0.9)
  assert.equal(smoothLevel(0, 5), 0.45)
  assert.equal(smoothLevel(0, -3), 0)
})

test('blinkAmount: triangle envelope over the blink window only', () => {
  assert.equal(blinkAmount(-1), 0)
  assert.equal(blinkAmount(0), 0)
  assert.ok(Math.abs(blinkAmount(110) - 1) < 1e-9, 'peak at mid-blink')
  assert.equal(blinkAmount(220), 0)
  assert.equal(blinkAmount(5000), 0)
})

test('nextBlinkDelayMs: stays within the human cadence window and uses fallback rng', () => {
  assert.equal(nextBlinkDelayMs(() => 0), 2400)
  assert.ok(nextBlinkDelayMs(() => 0.999999) < 6200)
  assert.ok(nextBlinkDelayMs(() => Number.NaN) >= 2400)
})
