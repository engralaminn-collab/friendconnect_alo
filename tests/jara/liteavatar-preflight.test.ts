import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

test('LiteAvatar CPU preflight refuses missing licensed source and weights rather than reporting benchmark success', () => {
  const result = spawnSync('python3', [join(process.cwd(), 'scripts/jara-liteavatar-cpu-check.py'), '--repo', '/no-reviewed-liteavatar', '--avatar', '/no-licensed-avatar', '--audio', '/no-consented-audio.wav'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  const outcome = JSON.parse(result.stderr.trim())
  assert.equal(outcome.status, 'BLOCKED_EXTERNAL')
  assert.match(outcome.reason, /reviewed LiteAvatar source checkout/)
  assert.doesNotMatch(result.stdout, /"fps":\s*\d/)
})
