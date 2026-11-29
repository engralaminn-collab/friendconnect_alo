"use client"

import { io, Socket } from "socket.io-client"

let socket: Socket | null = null
let initialToken: string | undefined
let tokenRefresher: (() => Promise<string | null>) | null = null

async function defaultFetchWsToken(): Promise<string | null> {
  try {
    const res = await fetch("/api/auth/ws-token", { cache: "no-store", credentials: "same-origin" })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    return typeof body?.token === "string" && body.token.length > 0 ? body.token : null
  } catch {
    return null
  }
}

export function getSocket(token?: string, refreshToken?: () => Promise<string | null>): Socket {
  if (token) initialToken = token
  if (refreshToken) tokenRefresher = refreshToken
  if (socket) return socket
  if (!initialToken && !tokenRefresher) throw new Error("token required to init socket")

  const socketUrl =
    process.env.NEXT_PUBLIC_SOCKET_URL ||
    (typeof window !== "undefined" ? window.location.origin : "")

  // Dynamic auth callback: uses the already-fetched token on the very first
  // handshake, then fetches a fresh short-lived WS token before every
  // automatic reconnect so connections survive past the 5-minute token TTL.
  socket = io(socketUrl, {
    path: "/socket.io/",
    transports: ["polling", "websocket"],
    withCredentials: true,
    auth: (cb) => {
      if (initialToken) {
        const tok = initialToken
        initialToken = undefined
        cb({ token: tok })
        return
      }
      const fetcher = tokenRefresher || defaultFetchWsToken
      fetcher()
        .then((fresh) => cb(fresh ? { token: fresh } : {}))
        .catch(() => cb({}))
    },
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    timeout: 10000,
    upgrade: true,
  })
  return socket
}

export function getExistingSocket(): Socket | null {
  return socket
}

export function disconnectSocket() {
  initialToken = undefined
  tokenRefresher = null
  if (socket) {
    socket.removeAllListeners()
    socket.disconnect()
    socket = null
  }
}
