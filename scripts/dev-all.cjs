#!/usr/bin/env node
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const PORT = String(process.env.PORT || '3000')
const NEXT_INTERNAL_PORT = String(process.env.NEXT_INTERNAL_PORT || '3001')
const SOCKET_PORT = String(process.env.SOCKET_PORT || '3003')
const TURN_PORT = String(process.env.TURN_PORT || '3478')
const REDIS_PORT = String(process.env.REDIS_PORT || '6379')

const baseEnv = {
  ...process.env,
  PORT,
  NEXT_INTERNAL_PORT,
  SOCKET_PORT,
  TURN_PORT,
  APP_INTERNAL_URL: process.env.APP_INTERNAL_URL || `http://127.0.0.1:${NEXT_INTERNAL_PORT}`,
  SOCKET_INTERNAL_URL: process.env.SOCKET_INTERNAL_URL || `http://127.0.0.1:${SOCKET_PORT}`,
}

const kids = []
let shuttingDown = false

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const k of kids) {
    try {
      k.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(code), 150).unref()
}

function run(label, cmd, args, extra = {}) {
  const child = spawn(cmd, args, { stdio: 'inherit', env: { ...baseEnv, ...extra } })
  kids.push(child)
  child.on('exit', (code, signal) => {
    if (!shuttingDown && (code || signal)) {
      console.error(`[dev:all] ${label} exited (${signal || `code ${code}`}); stopping remaining services`)
      shutdown(typeof code === 'number' && code !== 0 ? code : 1)
    }
  })
  return child
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

const redisBin = path.resolve(__dirname, '..', 'vendor', 'redis-server')
if (fs.existsSync(redisBin)) {
  const redisDir = path.resolve(__dirname, '..', 'logs', 'redis')
  fs.mkdirSync(redisDir, { recursive: true })
  run('redis', redisBin, [
    '--port',
    REDIS_PORT,
    '--bind',
    '127.0.0.1',
    '--dir',
    redisDir,
    '--save',
    '',
    '--appendonly',
    'no',
  ])
}

run('mail-sink', 'node', ['scripts/mail-sink.cjs'])
run('next', 'npx', ['next', 'dev', '-H', '0.0.0.0', '-p', NEXT_INTERNAL_PORT], { PORT: NEXT_INTERNAL_PORT })
run('socket', 'node', ['socket-server.js'], { SOCKET_PORT })
run('gateway', 'node', ['scripts/gateway.cjs'], { PORT, NEXT_INTERNAL_PORT, SOCKET_PORT })
run('turn', 'node', ['scripts/turn-server.js'], {
  TURN_PORT,
  TURN_USERNAME: process.env.TURN_USERNAME || 'friendconnect',
  TURN_PASSWORD: process.env.TURN_PASSWORD || 'fc-turn-dev-local',
  TURN_REALM: process.env.TURN_REALM || 'friendconnect',
})
