'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { resolve } = require('node:path')

test('health remains 503 when required database is unavailable (never mask outage as healthy)', () => {
  const repo = resolve(__dirname, '../..')
  const code = `
    import { GET } from './src/app/api/health/route.ts'
    void (async () => {
      const res = await GET(new Request('http://127.0.0.1:3000/api/health'))
      const body = await res.json()
      console.log(JSON.stringify({ code: res.status, status: body.status, checks: body.checks }))
    })().catch((error) => { console.error(error); process.exitCode = 1 })
  `
  const run = spawnSync(process.execPath, [resolve(repo, 'node_modules/tsx/dist/cli.mjs'), '-e', code], {
    cwd: repo, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, DATABASE_URL: 'postgresql://invalid-local-only', SOCKET_INTERNAL_URL: 'http://127.0.0.1:1', REDIS_URL: '', METRICS_TOKEN: '' },
  })
  assert.equal(run.status, 0, `subprocess failed: ${run.stderr}`)
  const line = run.stdout.split('\n').find((entry) => entry.startsWith('{"code"'))
  assert.ok(line, run.stdout)
  assert.deepEqual(JSON.parse(line), { code: 503, status: 'unhealthy' })
})
