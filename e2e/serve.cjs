#!/usr/bin/env node
'use strict'

/**
 * Boot the production build + realtime Socket.IO server behind a lightweight
 * single-origin HTTP + WebSocket proxy for the Playwright E2E suite.
 *
 * Mirrors Caddy in production:
 *   - `/socket.io*` (HTTP polling + WebSocket upgrade) -> `socket-server.js` (SOCKET_PORT)
 *   - everything else                                  -> Next.js standalone (WEB_PORT)
 *
 * Both servers share the throwaway temp SQLite DATABASE_URL supplied by
 * `playwright.config.ts` so E2E never touches development data.
 */

const http = require('node:http')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { join, dirname } = require('node:path')

const repoRoot = join(__dirname, '..')
const standalone = join(repoRoot, '.next', 'standalone', 'server.js')

if (!existsSync(standalone)) {
  console.error(
    [
      'E2E: no production build found.',
      '',
      'Run `npm run build` first (CI does this before `npm run test:e2e`).',
      `Expected: ${standalone}`,
    ].join('\n'),
  )
  process.exit(1)
}

const publicPort = Number(process.env.PORT || 3005)
const socketPort = Number(process.env.SOCKET_PORT || publicPort + 1)
const webPort = Number(process.env.E2E_WEB_PORT || publicPort + 2)
const host = process.env.HOSTNAME || '127.0.0.1'

const children = []

function start(name, command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.stdout.on('data', (data) => process.stdout.write(`[${name}] ${data}`))
  child.stderr.on('data', (data) => process.stderr.write(`[${name}] ${data}`))
  child.on('exit', (code, signal) => {
    if (signal) return
    console.error(`[${name}] exited with code ${code}`)
    shutdown(code ?? 1)
  })
  children.push(child)
  return child
}

let proxyServer = null
let shuttingDown = false
function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  if (proxyServer) {
    try { proxyServer.close() } catch {}
  }
  for (const child of children) child.kill('SIGTERM')
  setTimeout(() => process.exit(code), 1500).unref()
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

if (existsSync(join(repoRoot, 'socket-server.js'))) {
  start('socket', process.execPath, [join(repoRoot, 'socket-server.js')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SOCKET_PORT: String(socketPort),
      SOCKET_HOST: host,
      APP_INTERNAL_URL: `http://${host}:${webPort}`,
    },
  })
}

start('web', process.execPath, ['server.js'], {
  cwd: dirname(standalone),
  env: {
    ...process.env,
    PORT: String(webPort),
    HOSTNAME: host,
    SOCKET_INTERNAL_URL: `http://${host}:${socketPort}`,
  },
})

function targetPortFor(urlPath) {
  return typeof urlPath === 'string' && urlPath.startsWith('/socket.io') ? socketPort : webPort
}

proxyServer = http.createServer((req, res) => {
  const upstreamPort = targetPortFor(req.url)
  const upstream = http.request(
    {
      hostname: host,
      port: upstreamPort,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        'x-forwarded-host': req.headers.host || `${host}:${publicPort}`,
        'x-forwarded-proto': 'http',
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers)
      upRes.pipe(res)
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502)
    res.end('Upstream not ready')
  })
  req.pipe(upstream)
})

proxyServer.on('upgrade', (req, clientSocket, head) => {
  const upstreamPort = targetPortFor(req.url)
  const upstreamSocket = net.connect(upstreamPort, host, () => {
    const rawHeaders = []
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawHeaders.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    }
    const reqHead = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders.join('\r\n')}\r\n\r\n`
    upstreamSocket.write(reqHead)
    if (head && head.length) upstreamSocket.write(head)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })
  upstreamSocket.on('error', () => clientSocket.destroy())
  clientSocket.on('error', () => upstreamSocket.destroy())
})

proxyServer.listen(publicPort, host, () => {
  console.log(`[proxy] E2E gateway listening on http://${host}:${publicPort} (web:${webPort}, socket:${socketPort})`)
})
