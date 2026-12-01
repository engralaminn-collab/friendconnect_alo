/**
 * Kill-switch transition detection — the trigger BOTH config-apply paths use
 * to decide whether to reach into LiveKit and remove the JARA participant.
 * (The network sweep itself is not unit-tested here; it never throws by
 * construction and is exercised only when LiveKit is configured.)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectKillSwitchTransition } from '../../src/lib/jara-live-sweep'

test('master switch flip true->false is detected', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: true, callsEnabled: true }, { isEnabled: false }), 'isEnabled')
})

test('calls kill switch flip true->false is detected', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: true, callsEnabled: true }, { callsEnabled: false }), 'callsEnabled')
})

test('master switch takes precedence when both flip', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: true, callsEnabled: true }, { isEnabled: false, callsEnabled: false }), 'isEnabled')
})

test('re-enabling never triggers the sweep', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: false, callsEnabled: false }, { isEnabled: true, callsEnabled: true }), null)
})

test('already-disabled stays quiet (no repeat sweep)', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: false }, { isEnabled: false }), null)
  assert.equal(detectKillSwitchTransition({ callsEnabled: false }, { callsEnabled: false }), null)
})

test('undefined next keys do not trigger', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: true, callsEnabled: true }, { ttsModel: 'piper' } as any), null)
})

test('missing previous (default-enabled semantics) treats false as a transition', () => {
  assert.equal(detectKillSwitchTransition(undefined, { isEnabled: false }), 'isEnabled')
  assert.equal(detectKillSwitchTransition(null, { callsEnabled: false }), 'callsEnabled')
})

test('previous false stays false — no transition', () => {
  assert.equal(detectKillSwitchTransition({ isEnabled: false }, { isEnabled: false }), null)
})
