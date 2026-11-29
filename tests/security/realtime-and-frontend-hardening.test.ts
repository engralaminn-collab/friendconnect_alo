import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

const ROOT = process.cwd()

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8")
}

test("WebRTCManager fetches runtime ICE/TURN config from /api/webrtc/config with fallback", () => {
  const src = read("src/lib/webrtc.ts")
  assert.match(src, /fetch\(["']\/api\/webrtc\/config["']/)
  assert.match(src, /const iceServers = await fetchIceServers\(\)/)
  assert.match(src, /return DEFAULT_ICE_SERVERS/)
})

test("CallView keeps onEnd in a ref and handles call:answer without tearing down active calls", () => {
  const callView = read("src/components/chat/CallView.tsx")
  assert.match(callView, /onEndRef\s*=\s*useRef\(onEnd\)/)
  assert.match(callView, /socket\.on\(["']call:answer["'],\s*onAnswer\)/)
  assert.match(callView, /const answerSdp = data\.answer \|\| data\.sdp/)
  assert.match(callView, /if \(!answerSdp\) return/)
  // onEnd must NOT be in the WebRTC setup effect dependency array
  const depMatch = callView.match(/\}\s*,\s*\[([^\]]*call\.callId[^\]]*)\]\)/)
  assert.ok(depMatch, "expected WebRTC setup useEffect dependency array")
  assert.doesNotMatch(depMatch[1], /\bonEnd\b/)

  const page = read("src/app/page.tsx")
  assert.match(page, /const handleEndCall = useCallback\(/)
  // Must NOT emit a premature empty call:accepted before CallView creates the SDP answer
  assert.doesNotMatch(page, /socket\.emit\(["']call:accepted["']/)
  // Must disconnect realtime socket when NextAuth reports unauthenticated
  assert.match(page, /status === "unauthenticated"[\s\S]*?disconnectSocket\(\)/)
})

test("Sidebar uses live presence instead of hardcoded online dots and disconnects socket on sign-out", () => {
  const sidebar = read("src/components/chat/Sidebar.tsx")
  assert.match(sidebar, /import \{ disconnectSocket \} from "@\/lib\/socket"/)
  assert.doesNotMatch(sidebar, /<Avatar name=\{f\.name\} src=\{f\.avatarUrl\} size=\{36\} online\s*\/>/)
  assert.match(sidebar, /online=\{Boolean\(onlineIds\?\.has\(f\.id\)\)\}/)
  assert.match(sidebar, /disconnectSocket\(\)[\s\S]*?signOut\(/)
})

test("ChatView supports cursor pagination and in-place reaction updates without full reload", () => {
  const chatView = read("src/components/chat/ChatView.tsx")
  assert.match(chatView, /Load older messages/)
  assert.match(chatView, /cursor=\$\{encodeURIComponent\(anchor\)\}/)
  assert.match(chatView, /body\.nextCursor/)
  // handleReact should update messages locally rather than calling loadMessages()
  const reactFn = chatView.match(/const handleReact = async [\s\S]*?^  \}/m)
  assert.ok(reactFn, "expected handleReact function")
  assert.doesNotMatch(reactFn[0], /loadMessages\(\)/)
})

test("GET /api/presence considers both User.lastSeenAt and Profile.lastSeen", () => {
  const presence = read("src/app/api/presence/route.ts")
  assert.match(presence, /select:\s*\{[^}]*lastSeen:\s*true/)
  assert.match(presence, /Math\.max\(userTs,\s*profTs\)/)
})

test("socket-server.js enforces production CORS, Redis error handlers, presence heartbeat, deduplicated call:reject, and safe scheduled delivery", () => {
  const sock = read("socket-server.js")

  // Strict CORS in production (no wildcard reflection when APP_ORIGIN/NEXTAUTH_URL unset)
  assert.match(sock, /IS_PRODUCTION \? false : true/)

  // Redis error listeners attached on pub, sub, and rateRedis
  assert.match(sock, /attachRedisErrorLogger\(pub,\s*'pub'\)/)
  assert.match(sock, /attachRedisErrorLogger\(sub,\s*'sub'\)/)
  assert.match(sock, /attachRedisErrorLogger\(rateRedis,\s*'rate'\)/)

  // Heartbeat + synchronized User.lastSeenAt & Profile.lastSeen
  assert.match(sock, /socket\.on\('presence:heartbeat'/)
  assert.match(sock, /async function touchPresence\(/)
  assert.match(sock, /prisma\.user\.update\(\{\s*where:\s*\{\s*id:\s*userId\s*\},\s*data:\s*\{\s*lastSeenAt:\s*when\s*\}/)

  // O(F) broadcastPresenceFor must not call sendPresenceSnapshot inside a loop
  const broadcastFn = sock.match(/async function broadcastPresenceFor[\s\S]*?^}/m)
  assert.ok(broadcastFn, "expected broadcastPresenceFor")
  assert.doesNotMatch(broadcastFn[0], /sendPresenceSnapshot\(/)

  // Typing relay checks blocks via canSendInConversation
  const typingFn = sock.match(/async function relayTyping[\s\S]*?^  \}/m)
  assert.ok(typingFn, "expected relayTyping")
  assert.match(typingFn[0], /canSendInConversation\(prisma,\s*me,\s*members\)/)

  // message:edit validates via normalizeMessageContent and rejects deleted messages
  const editFn = sock.match(/socket\.on\('message:edit'[\s\S]*?^  \}\)/m)
  assert.ok(editFn, "expected message:edit handler")
  assert.match(editFn[0], /normalizeMessageContent\(content\)/)
  assert.match(editFn[0], /msg\.deletedFor === 'everyone'/)

  // Exactly ONE socket.on('call:reject', ...) registration
  const rejectMatches = sock.match(/socket\.on\('call:reject'/g) || []
  assert.equal(rejectMatches.length, 1, "call:reject must be registered exactly once")

  // Stale ringing call expiry clears inCall for both caller and receiver
  assert.match(sock, /inCall\.delete\(call\.callerId\)[\s\S]*?inCall\.delete\(call\.receiverId\)/)

  // Scheduled delivery claims rows atomically and supports groupId & conversationId with block checks
  assert.match(sock, /const claimed = await prisma\.message\.updateMany/)
  assert.match(sock, /emitToUser\(m\.userId,\s*'group:message:new',\s*payload\)/)
  assert.match(sock, /if \(!\(await canInteract\(prisma,\s*msg\.senderId,\s*msg\.receiverId,\s*'messagePermission'\)\)\)/)
})
