#!/usr/bin/env node
/**
 * Genuine RFC 5389 / RFC 5766 STUN/TURN runtime verifier for Coturn.
 *
 * Exercises BOTH UDP and TCP listeners with real binary STUN/TURN packets:
 *   1. Unauthenticated Allocate -> expects 401 Unauthorized with REALM + NONCE.
 *   2. Wrong-password Allocate  -> expects 401 Unauthorized.
 *   3. Optional expired HMAC REST credential -> expects 401 Unauthorized.
 *   4. Authenticated Allocate   -> expects 0x0103 Allocate Success with
 *      XOR-RELAYED-ADDRESS inside [minPort, maxPort] and LIFETIME > 0.
 *   5. Authenticated CreatePermission -> expects 0x0108 Success.
 *   6. Authenticated Refresh(LIFETIME=0) -> expects 0x0104 Success (deallocate).
 *
 * Modes:
 *   node scripts/coturn-verify.mjs --host 127.0.0.1 --port 3478 --user fc --pass secret --min-port 49160 --max-port 49200
 *   node scripts/coturn-verify.mjs --self-test   (runs against an embedded loopback RFC 5766 test responder)
 */

import crypto from 'node:crypto'
import dgram from 'node:dgram'
import net from 'node:net'

const MAGIC_COOKIE = 0x2112a442
const MSG_ALLOCATE_REQ = 0x0003
const MSG_ALLOCATE_OK = 0x0103
const MSG_ALLOCATE_ERR = 0x0113
const MSG_REFRESH_REQ = 0x0004
const MSG_REFRESH_OK = 0x0104
const MSG_CREATE_PERM_REQ = 0x0008
const MSG_CREATE_PERM_OK = 0x0108

const ATTR_USERNAME = 0x0006
const ATTR_MESSAGE_INTEGRITY = 0x0008
const ATTR_ERROR_CODE = 0x0009
const ATTR_LIFETIME = 0x000d
const ATTR_XOR_PEER_ADDRESS = 0x0012
const ATTR_REALM = 0x0014
const ATTR_NONCE = 0x0015
const ATTR_XOR_RELAYED_ADDRESS = 0x0016
const ATTR_REQUESTED_TRANSPORT = 0x0019
const ATTR_XOR_MAPPED_ADDRESS = 0x0020

function pad4(n) {
  return (4 - (n % 4)) % 4
}

function encodeAttr(type, valueBuf) {
  const pad = pad4(valueBuf.length)
  const out = Buffer.alloc(4 + valueBuf.length + pad)
  out.writeUInt16BE(type, 0)
  out.writeUInt16BE(valueBuf.length, 2)
  valueBuf.copy(out, 4)
  return out
}

function encodeXorAddress(ipv4, port) {
  const parts = ipv4.split('.').map((p) => Number(p) & 0xff)
  if (parts.length !== 4) throw new Error(`Invalid IPv4: ${ipv4}`)
  const ipNum = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  const buf = Buffer.alloc(8)
  buf[0] = 0
  buf[1] = 1 // IPv4
  buf.writeUInt16BE((port ^ (MAGIC_COOKIE >>> 16)) & 0xffff, 2)
  buf.writeUInt32BE((ipNum ^ MAGIC_COOKIE) >>> 0, 4)
  return buf
}

function decodeXorAddress(buf) {
  if (!buf || buf.length < 8) return null
  const family = buf[1]
  if (family !== 1) return { family, ip: 'ipv6', port: buf.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16) }
  const port = buf.readUInt16BE(2) ^ (MAGIC_COOKIE >>> 16)
  const xip = (buf.readUInt32BE(4) ^ MAGIC_COOKIE) >>> 0
  const ip = [(xip >>> 24) & 0xff, (xip >>> 16) & 0xff, (xip >>> 8) & 0xff, xip & 0xff].join('.')
  return { family: 4, ip, port }
}

function buildStunMessage(msgType, attrs, integrityKey = null, txId = crypto.randomBytes(12)) {
  const bodyParts = attrs.map(([t, v]) => encodeAttr(t, v))
  const body = Buffer.concat(bodyParts)
  if (!integrityKey) {
    const hdr = Buffer.alloc(20)
    hdr.writeUInt16BE(msgType, 0)
    hdr.writeUInt16BE(body.length, 2)
    hdr.writeUInt32BE(MAGIC_COOKIE, 4)
    txId.copy(hdr, 8)
    return { packet: Buffer.concat([hdr, body]), txId }
  }
  // RFC 5389 §15.4: length in header includes the 24-byte MESSAGE-INTEGRITY attribute
  const hdr = Buffer.alloc(20)
  hdr.writeUInt16BE(msgType, 0)
  hdr.writeUInt16BE(body.length + 24, 2)
  hdr.writeUInt32BE(MAGIC_COOKIE, 4)
  txId.copy(hdr, 8)
  const toSign = Buffer.concat([hdr, body])
  const hmac = crypto.createHmac('sha1', integrityKey).update(toSign).digest()
  return { packet: Buffer.concat([toSign, encodeAttr(ATTR_MESSAGE_INTEGRITY, hmac)]), txId }
}

function parseStunMessage(buf) {
  if (!buf || buf.length < 20) throw new Error('STUN packet too short')
  const msgType = buf.readUInt16BE(0)
  const msgLen = buf.readUInt16BE(2)
  const cookie = buf.readUInt32BE(4)
  if (cookie !== MAGIC_COOKIE) throw new Error(`Invalid STUN magic cookie: 0x${cookie.toString(16)}`)
  const txId = buf.subarray(8, 20)
  const attrs = new Map()
  let offset = 20
  const end = Math.min(buf.length, 20 + msgLen)
  while (offset + 4 <= end) {
    const type = buf.readUInt16BE(offset)
    const len = buf.readUInt16BE(offset + 2)
    const val = buf.subarray(offset + 4, offset + 4 + len)
    attrs.set(type, val)
    offset += 4 + len + pad4(len)
  }
  let errorCode = null
  if (attrs.has(ATTR_ERROR_CODE)) {
    const e = attrs.get(ATTR_ERROR_CODE)
    if (e.length >= 4) errorCode = (e[2] & 0x07) * 100 + e[3]
  }
  return {
    msgType,
    txId,
    attrs,
    errorCode,
    realm: attrs.has(ATTR_REALM) ? attrs.get(ATTR_REALM).toString('utf8') : null,
    nonce: attrs.has(ATTR_NONCE) ? attrs.get(ATTR_NONCE).toString('utf8') : null,
    lifetime: attrs.has(ATTR_LIFETIME) ? attrs.get(ATTR_LIFETIME).readUInt32BE(0) : null,
    relayedAddress: attrs.has(ATTR_XOR_RELAYED_ADDRESS) ? decodeXorAddress(attrs.get(ATTR_XOR_RELAYED_ADDRESS)) : null,
    mappedAddress: attrs.has(ATTR_XOR_MAPPED_ADDRESS) ? decodeXorAddress(attrs.get(ATTR_XOR_MAPPED_ADDRESS)) : null,
  }
}

function longTermKey(username, realm, password) {
  return crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest()
}

function hmacTurnCredential(secret, ttlSeconds = 600, label = 'verify') {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds
  const username = `${expiry}:${label}`
  const password = crypto.createHmac('sha1', secret).update(username).digest('base64')
  return { username, password }
}

function sendUdpExchange(sock, host, port, packet, label = 'req', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off('message', onMsg)
      reject(new Error(`UDP TURN timeout during ${label} waiting for response from ${host}:${port}`))
    }, timeoutMs)
    function onMsg(msg) {
      clearTimeout(timer)
      sock.off('message', onMsg)
      resolve(msg)
    }
    sock.on('message', onMsg)
    sock.send(packet, port, host, (err) => {
      if (err) {
        clearTimeout(timer)
        sock.off('message', onMsg)
        reject(err)
      }
    })
  })
}

function sendTcpExchange(conn, packet, label = 'req', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0)
    const timer = setTimeout(() => {
      conn.off('data', onData)
      reject(new Error(`TCP TURN timeout during ${label} waiting for response`))
    }, timeoutMs)
    function onData(chunk) {
      acc = Buffer.concat([acc, chunk])
      if (acc.length >= 20) {
        const expected = 20 + acc.readUInt16BE(2)
        if (acc.length >= expected) {
          clearTimeout(timer)
          conn.off('data', onData)
          resolve(acc.subarray(0, expected))
        }
      }
    }
    conn.on('data', onData)
    conn.write(packet, (err) => {
      if (err) {
        clearTimeout(timer)
        conn.off('data', onData)
        reject(err)
      }
    })
  })
}

async function openClient(transport, host, port) {
  if (transport === 'udp') {
    const sock = dgram.createSocket('udp4')
    await new Promise((r) => (host === '127.0.0.1' ? sock.bind(0, '127.0.0.1', r) : sock.bind(0, r)))
    return {
      exchange: (pkt, label) => sendUdpExchange(sock, host, port, pkt, label),
      close: () => { try { sock.close() } catch {} },
    }
  }
  const conn = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port }, () => resolve(s))
    s.once('error', reject)
  })
  return {
    exchange: (pkt, label) => sendTcpExchange(conn, pkt, label),
    close: () => { try { conn.destroy() } catch {} },
  }
}

async function verifyTransport(transport, opts) {
  const { host, port, username, password, minPort, maxPort, authSecret } = opts
  const udpTransportAttr = Buffer.from([17, 0, 0, 0]) // UDP

  // Negative auth probes run on their own isolated socket/connection so that
  // Coturn closing a failed-auth session never poisons the valid allocation 5-tuple.
  const negClient = await openClient(transport, host, port)
  let challengeRealm = null
  let challengeNonce = null
  try {
    // 1. Unauthenticated Allocate -> 401 + REALM + NONCE
    const req1 = buildStunMessage(MSG_ALLOCATE_REQ, [[ATTR_REQUESTED_TRANSPORT, udpTransportAttr]])
    const res1 = parseStunMessage(await negClient.exchange(req1.packet, 'step1-unauth-challenge'))
    if (res1.msgType !== MSG_ALLOCATE_ERR || res1.errorCode !== 401 || !res1.realm || !res1.nonce) {
      throw new Error(`[${transport}] Expected 401 challenge with realm+nonce, got type=0x${res1.msgType.toString(16)} err=${res1.errorCode}`)
    }
    challengeRealm = res1.realm
    challengeNonce = res1.nonce

    // 2. Wrong password -> must still be rejected with 401
    const badKey = longTermKey(username, challengeRealm, 'definitely-wrong-password')
    const reqBad = buildStunMessage(
      MSG_ALLOCATE_REQ,
      [
        [ATTR_REQUESTED_TRANSPORT, udpTransportAttr],
        [ATTR_USERNAME, Buffer.from(username)],
        [ATTR_REALM, Buffer.from(challengeRealm)],
        [ATTR_NONCE, Buffer.from(challengeNonce)],
      ],
      badKey,
    )
    const resBad = parseStunMessage(await negClient.exchange(reqBad.packet, 'step2-wrong-password'))
    if (resBad.msgType !== MSG_ALLOCATE_ERR || resBad.errorCode !== 401) {
      throw new Error(`[${transport}] Wrong password was not rejected with 401 (got type=0x${resBad.msgType.toString(16)} err=${resBad.errorCode})`)
    }
  } finally {
    negClient.close()
  }

  // 3. Expired time-limited HMAC credential (isolated socket) -> must be rejected with 401
  if (authSecret) {
    const expClient = await openClient(transport, host, port)
    try {
      const reqC = buildStunMessage(MSG_ALLOCATE_REQ, [[ATTR_REQUESTED_TRANSPORT, udpTransportAttr]])
      const resC = parseStunMessage(await expClient.exchange(reqC.packet, 'step3-challenge'))
      const expCred = hmacTurnCredential(authSecret, -300, 'expired')
      const expKey = longTermKey(expCred.username, resC.realm || challengeRealm, expCred.password)
      const reqExp = buildStunMessage(
        MSG_ALLOCATE_REQ,
        [
          [ATTR_REQUESTED_TRANSPORT, udpTransportAttr],
          [ATTR_USERNAME, Buffer.from(expCred.username)],
          [ATTR_REALM, Buffer.from(resC.realm || challengeRealm)],
          [ATTR_NONCE, Buffer.from(resC.nonce || challengeNonce)],
        ],
        expKey,
      )
      const resExp = parseStunMessage(await expClient.exchange(reqExp.packet, 'step3-expired-hmac'))
      if (resExp.msgType !== MSG_ALLOCATE_ERR || resExp.errorCode !== 401) {
        throw new Error(`[${transport}] Expired HMAC credential was not rejected with 401`)
      }
    } finally {
      expClient.close()
    }
  }

  // 4-6. Fresh clean socket/connection for authenticated Allocate -> CreatePermission -> Refresh(0)
  const client = await openClient(transport, host, port)
  try {
    const reqC2 = buildStunMessage(MSG_ALLOCATE_REQ, [[ATTR_REQUESTED_TRANSPORT, udpTransportAttr]])
    const resC2 = parseStunMessage(await client.exchange(reqC2.packet, 'step4-fresh-challenge'))
    if (resC2.msgType !== MSG_ALLOCATE_ERR || resC2.errorCode !== 401 || !resC2.realm || !resC2.nonce) {
      throw new Error(`[${transport}] Expected fresh 401 challenge, got type=0x${resC2.msgType.toString(16)} err=${resC2.errorCode}`)
    }

    const activeCred = authSecret ? hmacTurnCredential(authSecret, 600, 'coturn-verify') : { username, password }
    const goodKey = longTermKey(activeCred.username, resC2.realm, activeCred.password)
    let activeNonce = resC2.nonce
    const doAuthRequest = async (msgType, baseAttrs, label) => {
      const mk = (nonce) =>
        buildStunMessage(
          msgType,
          [
            ...baseAttrs,
            [ATTR_USERNAME, Buffer.from(activeCred.username)],
            [ATTR_REALM, Buffer.from(resC2.realm)],
            [ATTR_NONCE, Buffer.from(nonce)],
          ],
          goodKey,
        )
      let res = parseStunMessage(await client.exchange(mk(activeNonce).packet, label))
      if (res.errorCode === 438 && res.nonce) {
        activeNonce = res.nonce
        res = parseStunMessage(await client.exchange(mk(activeNonce).packet, `${label}-retry438`))
      }
      if (res.nonce) activeNonce = res.nonce
      return res
    }
    const resOk = await doAuthRequest(MSG_ALLOCATE_REQ, [[ATTR_REQUESTED_TRANSPORT, udpTransportAttr]], 'step4-allocate')
    if (resOk.msgType !== MSG_ALLOCATE_OK || !resOk.relayedAddress) {
      throw new Error(`[${transport}] Authenticated Allocate failed: type=0x${resOk.msgType.toString(16)} err=${resOk.errorCode}`)
    }
    const { ip: relayIp, port: relayPort } = resOk.relayedAddress
    if (relayPort < minPort || relayPort > maxPort) {
      throw new Error(`[${transport}] Relayed port ${relayPort} outside expected range ${minPort}-${maxPort}`)
    }
    if (!resOk.lifetime || resOk.lifetime <= 0) {
      throw new Error(`[${transport}] Allocation lifetime invalid: ${resOk.lifetime}`)
    }

    // 5. CreatePermission for RFC 5737 TEST-NET-3 public peer IPv4 (avoids Coturn's RFC1918/loopback SSRF filter)
    const peerIp = host === '127.0.0.1' ? '127.0.0.1' : '203.0.113.10'
    const resPerm = await doAuthRequest(
      MSG_CREATE_PERM_REQ,
      [[ATTR_XOR_PEER_ADDRESS, encodeXorAddress(peerIp, 50000)]],
      'step5-create-permission',
    )
    if (resPerm.msgType !== MSG_CREATE_PERM_OK) {
      throw new Error(`[${transport}] CreatePermission failed: type=0x${resPerm.msgType.toString(16)} err=${resPerm.errorCode}`)
    }

    // 6. Refresh LIFETIME=0 -> clean deallocation
    const zeroLife = Buffer.alloc(4)
    const resRef = await doAuthRequest(MSG_REFRESH_REQ, [[ATTR_LIFETIME, zeroLife]], 'step6-refresh-zero')
    if (resRef.msgType !== MSG_REFRESH_OK) {
      throw new Error(`[${transport}] Refresh(0) deallocation failed: type=0x${resRef.msgType.toString(16)} err=${resRef.errorCode}`)
    }

    return { transport, realm: resC2.realm, relayIp, relayPort, lifetime: resOk.lifetime, mappedAddress: resOk.mappedAddress }
  } finally {
    client.close()
  }
}

function startLoopbackMockTurn({ realm, username, password, minPort }) {
  const nonce = 'loopback-nonce-12345'
  const expectedKey = longTermKey(username, realm, password)

  const handlePacket = (buf) => {
    const parsed = parseStunMessage(buf)
    const err401 = () => {
      const errVal = Buffer.alloc(4)
      errVal[2] = 4
      errVal[3] = 1
      return buildStunMessage(
        MSG_ALLOCATE_ERR,
        [
          [ATTR_ERROR_CODE, errVal],
          [ATTR_REALM, Buffer.from(realm)],
          [ATTR_NONCE, Buffer.from(nonce)],
        ],
        null,
        parsed.txId,
      ).packet
    }
    if (!parsed.attrs.has(ATTR_MESSAGE_INTEGRITY)) return err401()
    // Verify HMAC-SHA1 MESSAGE-INTEGRITY over the message up to the attribute
    const miOffset = buf.length - 24
    const receivedHmac = buf.subarray(miOffset + 4, miOffset + 24)
    const expectedHmac = crypto.createHmac('sha1', expectedKey).update(buf.subarray(0, miOffset)).digest()
    if (!crypto.timingSafeEqual(receivedHmac, expectedHmac)) return err401()

    if (parsed.msgType === MSG_ALLOCATE_REQ) {
      const life = Buffer.alloc(4)
      life.writeUInt32BE(600, 0)
      return buildStunMessage(
        MSG_ALLOCATE_OK,
        [
          [ATTR_XOR_RELAYED_ADDRESS, encodeXorAddress('127.0.0.1', minPort + 5)],
          [ATTR_XOR_MAPPED_ADDRESS, encodeXorAddress('127.0.0.1', 55555)],
          [ATTR_LIFETIME, life],
        ],
        expectedKey,
        parsed.txId,
      ).packet
    }
    if (parsed.msgType === MSG_CREATE_PERM_REQ) {
      return buildStunMessage(MSG_CREATE_PERM_OK, [], expectedKey, parsed.txId).packet
    }
    if (parsed.msgType === MSG_REFRESH_REQ) {
      const life = Buffer.alloc(4)
      return buildStunMessage(MSG_REFRESH_OK, [[ATTR_LIFETIME, life]], expectedKey, parsed.txId).packet
    }
    return err401()
  }

  return new Promise((resolve, reject) => {
    const tcp = net.createServer((socket) => {
      socket.on('data', (chunk) => socket.write(handlePacket(chunk)))
    })
    tcp.on('error', reject)
    tcp.listen(0, '127.0.0.1', () => {
      const port = tcp.address().port
      const udp = dgram.createSocket('udp4')
      udp.on('message', (msg, rinfo) => {
        const reply = handlePacket(msg)
        udp.send(reply, rinfo.port, rinfo.address)
      })
      udp.bind(port, '127.0.0.1', () => {
        resolve({
          port,
          close: () => {
            tcp.close()
            udp.close()
          },
        })
      })
    })
  })
}

async function main() {
  const args = process.argv.slice(2)
  const getFlag = (name, def = '') => {
    const i = args.indexOf(name)
    return i >= 0 && args[i + 1] ? args[i + 1] : def
  }

  if (args.includes('--self-test')) {
    const srv = await startLoopbackMockTurn({
      realm: 'friendconnect',
      username: 'friendconnect',
      password: 'self-test-password',
      minPort: 49160,
    })
    try {
      const udpRes = await verifyTransport('udp', {
        host: '127.0.0.1',
        port: srv.port,
        username: 'friendconnect',
        password: 'self-test-password',
        minPort: 49160,
        maxPort: 49200,
      })
      const tcpRes = await verifyTransport('tcp', {
        host: '127.0.0.1',
        port: srv.port,
        username: 'friendconnect',
        password: 'self-test-password',
        minPort: 49160,
        maxPort: 49200,
      })
      console.log(JSON.stringify({ ok: true, mode: 'self-test', udp: udpRes, tcp: tcpRes }))
      return
    } finally {
      srv.close()
    }
  }

  const host = getFlag('--host', process.env.TURN_HOST || '127.0.0.1')
  const port = Number(getFlag('--port', process.env.TURN_PORT || '3478'))
  const username = getFlag('--user', process.env.TURN_USERNAME || 'friendconnect')
  const password = getFlag('--pass', process.env.TURN_PASSWORD || '')
  const authSecret = getFlag('--secret', process.env.TURN_SECRET || '')
  const minPort = Number(getFlag('--min-port', '49160'))
  const maxPort = Number(getFlag('--max-port', '49200'))

  if (!password && !authSecret) {
    console.error('ERROR: provide --pass / TURN_PASSWORD or --secret / TURN_SECRET')
    process.exit(2)
  }

  const udp = await verifyTransport('udp', { host, port, username, password, authSecret, minPort, maxPort })
  const tcp = await verifyTransport('tcp', { host, port, username, password, authSecret, minPort, maxPort })
  console.log(JSON.stringify({ ok: true, mode: 'live', host, port, udp, tcp }, null, 2))
}

main().catch((err) => {
  console.error('COTURN VERIFY FAILED:', err?.message || err)
  process.exit(1)
})
