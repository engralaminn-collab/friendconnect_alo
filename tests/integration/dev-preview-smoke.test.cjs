'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const repo = resolve(__dirname, '../..')
async function freePort() {
  const s = net.createServer()
  await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve) })
  const port = s.address().port
  await new Promise((resolve, reject) => s.close(e => e ? reject(e) : resolve()))
  return port
}

test('dev:all serves health and socket polling through the preview gateway', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'friendconnect-preview-'))
  const [gateway, next, socket, smtp, turn] = await Promise.all(Array.from({ length: 5 }, freePort))
  const host = `${gateway}-preview.example.test`
  const origin = `https://${host}`
  const env = { ...process.env, NODE_ENV: 'development', DATABASE_URL: `file:${join(root, 'test.db')}`,
    DB_ENGINE: '', REDIS_URL: '', NEXTAUTH_SECRET: 'test-only-not-a-production-secret',
    PORT: String(gateway), NEXT_INTERNAL_PORT: String(next), SOCKET_PORT: String(socket), SMTP_PORT: String(smtp), TURN_PORT: String(turn),
    APP_INTERNAL_URL: `http://127.0.0.1:${next}`, SOCKET_INTERNAL_URL: `http://127.0.0.1:${socket}` }
  delete env.APP_ORIGIN
  delete env.NEXTAUTH_URL
  const child = spawn(process.execPath, ['scripts/dev-all.cjs'], { cwd: repo, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = '', spawnError
  child.stdout.on('data', d => { logs += d })
  child.stderr.on('data', d => { logs += d })
  child.on('error', e => { spawnError = e })
  t.after(async () => {
    if (child.exitCode === null && !spawnError) {
      const exit = new Promise(resolve => child.once('exit', resolve))
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM') } catch {}
      await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 3000))])
    }
    await rm(root, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${gateway}`
  const headers = { host, origin }
  const deadline = Date.now() + 75000
  let health
  while (Date.now() < deadline) {
    if (child.exitCode !== null || spawnError) throw new Error(`dev:all exited: ${spawnError || child.exitCode}\n${logs}`)
    try { health = await fetch(`${url}/api/health`, { headers, signal: AbortSignal.timeout(5000) }); if (health.ok) break } catch {}
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.equal(health?.status, 200, logs)
  const polling = await fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers, signal: AbortSignal.timeout(5000) })
  assert.equal(polling.status, 200, logs)
  assert.match(await polling.text(), /^0\{.*"sid":/)
})
