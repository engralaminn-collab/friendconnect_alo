/** Type declarations for the shared CommonJS realtime/REST authorization core.
 * The store is intentionally loose because FriendConnect uses both Prisma and
 * its SQLite compatibility runtime; return values and public inputs are typed. */
// The existing dual-backend database interface is intentionally dynamic.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Store = any
export type InteractionPermission = 'messagePermission' | 'callPermission'
export type ConversationDecision = { allowed: boolean; blockedPeerId: string | null }
export type ContentDecision = { ok: true; content: string } | { ok: false; error: string }
export type ReplyDecision = { ok: true; replyToId: string | null } | { ok: false; status: number; error: string }
export type ReplyOptions = { userId: string; replyToId?: unknown; conversationId?: string | null; receiverId?: string | null; groupId?: string | null }
export function findActiveSession(store: Store, token: unknown, now?: number): Promise<unknown | null>
export function findActiveSessionLean(store: Store, token: unknown, now?: number): Promise<unknown | null>
export function createHandshakeMiddleware(store: Store): (socket: import('socket.io').Socket, next: (error?: Error) => void) => Promise<void>
export function isSessionActive(store: Store, token: unknown, now?: number): Promise<boolean>
export function isMessageParticipant(store: Store, userId: string, message: { groupId?: string | null; senderId?: string | null; receiverId?: string | null } | null): Promise<boolean>
export function canInteract(store: Store, fromId: string, toId: string, permission: InteractionPermission): Promise<boolean>
export function canMessage(store: Store, fromId: string, toId: string): Promise<boolean>
export function canCall(store: Store, fromId: string, toId: string): Promise<boolean>
export function isBlockedBetween(store: Store, a: string, b: string): Promise<boolean>
export function canSendInConversation(store: Store, userId: string, peerIds: string[]): Promise<ConversationDecision>
export function canReadConversation(store: Store, userId: string, peerIds: string[]): Promise<ConversationDecision>
export function normalizeMessageContent(raw: unknown): ContentDecision
export function isMessageDeletedForUser(message: { deletedFor?: unknown } | null | undefined, userId: string): boolean
export function validateReplyTarget(store: Store, options: ReplyOptions): Promise<ReplyDecision>
export const MAX_MESSAGE_LENGTH: number
export function isJaraId(id: unknown): boolean
export const JARA_IDS: { JARA_AI: string; JARA_ALIAS: string }
export function eventRateLimit(event: string): { max: number; windowSeconds: number } | null
