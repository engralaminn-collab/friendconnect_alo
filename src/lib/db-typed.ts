/**
 * Incremental Typed Database Facade (`typedDb`) for FriendConnect.
 *
 * Replaces ad-hoc `(db as any)` casts with compile-time verified delegates and
 * column names derived from `prisma/schema.prisma` (shared identically across
 * SQLite and MySQL provider variants).
 *
 * Design rules:
 *   - `noImplicitAny: true` preserved; never masks errors with `unknown as any`.
 *   - Every model record & column list in `TYPED_MODEL_COLUMNS` is verified
 *     against `src/lib/schema-metadata.cjs` in `tests/unit/db-typed.test.ts`.
 *   - Single explicit runtime boundary (`asTypedDb(db)`): callers get strict
 *     property checking on `where`, `data`, `select`, and returned rows.
 */

import { db } from './db'

export type FilterValue<T> =
  | T
  | {
      equals?: T
      not?: T | null
      in?: readonly T[]
      notIn?: readonly T[]
      lt?: T
      lte?: T
      gt?: T
      gte?: T
      contains?: string
      startsWith?: string
      endsWith?: string
    }

export type WhereInput<Row> = {
  [K in keyof Row]?: FilterValue<Row[K]>
} & {
  AND?: WhereInput<Row> | ReadonlyArray<WhereInput<Row>>
  OR?: ReadonlyArray<WhereInput<Row>>
  NOT?: WhereInput<Row> | ReadonlyArray<WhereInput<Row>>
}

export type OrderByInput<Row> =
  | { [K in keyof Row]?: 'asc' | 'desc' }
  | ReadonlyArray<{ [K in keyof Row]?: 'asc' | 'desc' }>

export type SelectInput<Row> = { [K in keyof Row]?: boolean }

export interface TypedModelDelegate<
  Row extends object,
  UniqueWhere = { id: string },
> {
  findUnique(args: { where: UniqueWhere; select?: SelectInput<Row>; include?: Record<string, unknown> }): Promise<Row | null>
  findFirst(args?: {
    where?: WhereInput<Row>
    orderBy?: OrderByInput<Row>
    select?: SelectInput<Row>
    include?: Record<string, unknown>
  }): Promise<Row | null>
  findMany(args?: {
    where?: WhereInput<Row>
    orderBy?: OrderByInput<Row>
    take?: number
    skip?: number
    select?: SelectInput<Row>
    include?: Record<string, unknown>
  }): Promise<Row[]>
  count(args?: { where?: WhereInput<Row> }): Promise<number>
  create(args: { data: Partial<Row>; include?: Record<string, unknown> }): Promise<Row>
  update(args: { where: UniqueWhere; data: Partial<Row>; include?: Record<string, unknown> }): Promise<Row>
  updateMany(args: { where?: WhereInput<Row>; data: Partial<Row> }): Promise<{ count: number }>
  upsert(args: {
    where: UniqueWhere
    create: Partial<Row>
    update: Partial<Row>
  }): Promise<Row>
  delete(args: { where: UniqueWhere }): Promise<Row>
  deleteMany(args?: { where?: WhereInput<Row> }): Promise<{ count: number }>
}

// ============================================================
// Canonical Model Row Shapes (verified against schema-metadata.cjs)
// ============================================================

export interface UserRow {
  id: string
  email: string
  username: string
  name: string
  passwordHash: string
  avatarUrl: string | null
  bio: string | null
  status: string | null
  role: string
  emailVerified: boolean
  lastSeenAt: Date | null
  createdAt: Date
  updatedAt: Date
  twoFactorEnabled: boolean
  twoFactorSecret: string | null
  twoFactorConfirmedSecret: string | null
  twoFactorBackup: string | null
  twoFactorBackupUsed: string | null
  twoFactorAttempts: number
  otpCode: string | null
  otpExpiry: Date | null
  otpAttempts: number
  otpSentAt: Date | null
  resetTokenHash: string | null
  resetTokenExpiry: Date | null
  fileUsedBytes: number
  fileQuotaBytes: number
  publicKey: string | null
  profile?: Record<string, unknown> | null
}

export interface GroupRow {
  id: string
  name: string
  description: string | null
  photoUrl: string | null
  createdBy: string
  ownerId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface MessageRow {
  id: string
  senderId: string
  receiverId: string | null
  groupId: string | null
  conversationId: string | null
  content: string | null
  type: string
  fileUrl: string | null
  fileName: string | null
  fileSize: number | null
  mimeType: string | null
  replyToId: string | null
  forwardedFrom: string | null
  status: string
  deletedFor: string | null
  edited: boolean
  editedAt: Date | null
  pinnedBy: string | null
  seenAt: Date | null
  scheduledFor: Date | null
  expiresAt: Date | null
  metadata: string | null
  createdAt: Date
  updatedAt: Date
}

export interface BlockRow {
  id: string
  fromId: string
  toId: string
  createdAt: Date
}

export interface GroupMemberRow {
  id: string
  groupId: string
  userId: string
  role: string
  joinedAt: Date
}

export interface FileAccessRow {
  id: string
  fileUrl: string
  userId: string
  source: string
  messageId: string | null
  createdAt: Date
  expiresAt: Date | null
}

export interface AuditLogRow {
  id: string
  userId: string | null
  action: string
  entity: string | null
  entityId: string | null
  resource: string | null
  ip: string | null
  userAgent: string | null
  detail: string | null
  meta: string | null
  createdAt: Date
}

export interface JaraConfigRow {
  id: string
  version: number
  displayName: string
  aiDisclosure: string
  isEnabled: boolean
  face: string
  avatar: string
  avatarUrl: string | null
  background: string
  backgroundUrl: string | null
  theme: string
  colors: string | null
  animation: string
  clothing: string
  defaultAppearanceProfileId: string | null
  voiceModel: string
  voiceLanguage: string
  voiceAccent: string | null
  speakingSpeed: number
  pitch: number
  personality: string
  responseLength: string
  communicationStyle: string
  llmProvider: string
  llmModel: string
  sttModel: string
  ttsModel: string
  memoryEnabled: boolean
  smsEnabled: boolean
  callsEnabled: boolean
  meetingsEnabled: boolean
  allowGroupListening: boolean
  humanHandoffEnabled: boolean
  recordingConsentRequired: boolean
  approvedKnowledgeMode: string
  isLive: boolean
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraProposalRow {
  id: string
  version: number
  previousVersion: number | null
  configJson: string
  configHash: string
  status: string
  createdBy: string | null
  createdAt: Date
  expiresAt: Date | null
  approvedBy: string | null
  approvedAt: Date | null
  appliedAt: Date | null
  changeSummary: string | null
}

export interface JaraAuditLogRow {
  id: string
  proposalId: string | null
  version: number | null
  action: string
  actorId: string | null
  actorRole: string | null
  detail: string | null
  previousValue: string | null
  newValue: string | null
  authorizationResult: string | null
  changeReason: string | null
  requestId: string | null
  sessionId: string | null
  ip: string | null
  userAgent: string | null
  createdAt: Date
}

export interface JaraMemoryRow {
  id: string
  userId: string
  key: string
  value: string
  createdAt: Date
  updatedAt: Date
}

export interface JaraGroupConsentRow {
  id: string
  groupId: string
  enabled: boolean
  listenEnabled: boolean
  consentedBy: string | null
  consentedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraAppearanceProfileRow {
  id: string
  name: string
  description: string | null
  profileType: string
  isDefault: boolean
  isTemporary: boolean
  expiresAt: Date | null
  face: string
  avatar: string
  avatarUrl: string | null
  background: string
  backgroundUrl: string | null
  theme: string
  colors: string | null
  clothing: string | null
  animation: string | null
  voiceModel: string
  voiceLanguage: string
  speakingSpeed: number
  pitch: number
  personality: string
  communicationStyle: string
  createdBy: string | null
  updatedBy: string | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
}

export interface JaraCallPresentationRow {
  id: string
  sessionType: string
  sessionId: string | null
  roomId: string | null
  profileId: string | null
  profileSnapshot: string | null
  isTemporary: boolean
  expiresAt: Date | null
  status: string
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
  profile?: JaraAppearanceProfileRow | null
}

export interface JaraSmsConfigRow {
  id: string
  enabled: boolean
  provider: string
  senderId: string | null
  webhookSecret: string | null
  inboundEnabled: boolean
  outboundEnabled: boolean
  requireHumanApproval: boolean
  allowedCountries: string | null
  rateLimitPerHour: number
  optOutKeywords: string | null
  createdBy: string | null
  updatedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraSmsContactRow {
  id: string
  phoneNumber: string
  name: string | null
  email: string | null
  consentStatus: string
  consentAt: Date | null
  consentSource: string | null
  optedOutAt: Date | null
  notes: string | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraSmsMessageRow {
  id: string
  contactId: string | null
  direction: string
  fromNumber: string | null
  toNumber: string | null
  body: string
  language: string | null
  status: string
  provider: string | null
  providerMessageId: string | null
  errorMessage: string | null
  requiresApproval: boolean
  approvedBy: string | null
  approvedAt: Date | null
  consentChecked: boolean
  metadata: string | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraConsentRecordRow {
  id: string
  subjectType: string
  subjectId: string | null
  subjectLabel: string | null
  consentType: string
  status: string
  source: string | null
  details: string | null
  grantedAt: Date | null
  revokedAt: Date | null
  recordedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraKnowledgeSourceRow {
  id: string
  title: string
  sourceType: string
  content: string | null
  sourceUrl: string | null
  language: string | null
  tags: string | null
  isApproved: boolean
  approvedBy: string | null
  approvedAt: Date | null
  status: string
  createdBy: string | null
  updatedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraAssetRow {
  id: string
  kind: string
  name: string
  description: string | null
  fileUrl: string | null
  storageKey: string | null
  mimeType: string | null
  fileSize: number | null
  width: number | null
  height: number | null
  sha256: string | null
  isApproved: boolean
  approvedBy: string | null
  approvedAt: Date | null
  status: string
  source: string | null
  ownerId: string | null
  metadata: string | null
  createdBy: string | null
  updatedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraDonorContributionRow {
  id: string
  fullName: string
  email: string | null
  country: string | null
  contributionType: string
  amount: string | null
  currency: string | null
  message: string | null
  consentToContact: boolean
  privacyAccepted: boolean
  status: string
  verifiedBy: string | null
  verifiedAt: Date | null
  acknowledgementSentAt: Date | null
  isPublic: boolean
  adminNotes: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraMeetingIntegrationRow {
  id: string
  platform: string
  displayName: string
  enabled: boolean
  config: string | null
  authStatus: string
  lastCheckedAt: Date | null
  createdBy: string | null
  updatedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraMeetingProfileRow {
  id: string
  title: string
  purpose: string | null
  meetingType: string
  scheduledAt: Date | null
  durationMinutes: number | null
  platform: string | null
  participants: string | null
  appearanceProfileId: string | null
  clothing: string | null
  background: string | null
  backgroundUrl: string | null
  avatarStyle: string | null
  presentationStyle: string | null
  voiceLanguage: string | null
  voiceProfile: string | null
  speakingStyle: string | null
  script: string | null
  talkingPoints: string | null
  instructions: string | null
  referenceImageAssetId: string | null
  referenceVideoAssetId: string | null
  voiceSampleAssetId: string | null
  referenceImageUrl: string | null
  referenceVideoUrl: string | null
  voiceSampleUrl: string | null
  status: string
  scope: string
  approvedBy: string | null
  approvedAt: Date | null
  cancelledAt: Date | null
  startedAt: Date | null
  endedAt: Date | null
  configVersion: number | null
  configSnapshot: string | null
  rendererStatus: string | null
  createdBy: string | null
  updatedBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface JaraJobRow {
  id: string
  type: string
  status: string
  payload: string | null
  result: string | null
  error: string | null
  attempts: number
  maxAttempts: number
  idempotencyKey: string | null
  runAfter: Date | null
  startedAt: Date | null
  completedAt: Date | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
}

export interface TypedDbClient {
  user: TypedModelDelegate<UserRow, { id: string } | { email: string } | { username: string }>
  group: TypedModelDelegate<GroupRow, { id: string }>
  message: TypedModelDelegate<MessageRow, { id: string }>
  block: TypedModelDelegate<BlockRow, { id: string } | { fromId_toId: { fromId: string; toId: string } }>
  groupMember: TypedModelDelegate<GroupMemberRow, { id: string } | { groupId_userId: { groupId: string; userId: string } }>
  fileAccess: TypedModelDelegate<FileAccessRow, { id: string } | { fileUrl_userId: { fileUrl: string; userId: string } }>
  auditLog: TypedModelDelegate<AuditLogRow, { id: string }>
  jaraConfig: TypedModelDelegate<JaraConfigRow, { id: string } | { version: number }>
  jaraProposal: TypedModelDelegate<JaraProposalRow, { id: string }>
  jaraAuditLog: TypedModelDelegate<JaraAuditLogRow, { id: string }>
  jaraMemory: TypedModelDelegate<JaraMemoryRow, { id: string } | { userId_key: { userId: string; key: string } }>
  jaraGroupConsent: TypedModelDelegate<JaraGroupConsentRow, { id: string } | { groupId: string }>
  jaraAppearanceProfile: TypedModelDelegate<JaraAppearanceProfileRow, { id: string }>
  jaraCallPresentation: TypedModelDelegate<JaraCallPresentationRow, { id: string }>
  jaraSmsConfig: TypedModelDelegate<JaraSmsConfigRow, { id: string }>
  jaraSmsContact: TypedModelDelegate<JaraSmsContactRow, { id: string } | { phoneNumber: string }>
  jaraSmsMessage: TypedModelDelegate<JaraSmsMessageRow, { id: string }>
  jaraDonorContribution: TypedModelDelegate<JaraDonorContributionRow, { id: string }>
  jaraConsentRecord: TypedModelDelegate<JaraConsentRecordRow, { id: string }>
  jaraMeetingIntegration: TypedModelDelegate<JaraMeetingIntegrationRow, { id: string }>
  jaraKnowledgeSource: TypedModelDelegate<JaraKnowledgeSourceRow, { id: string }>
  jaraAsset: TypedModelDelegate<JaraAssetRow, { id: string }>
  jaraMeetingProfile: TypedModelDelegate<JaraMeetingProfileRow, { id: string }>
  jaraJob: TypedModelDelegate<JaraJobRow, { id: string } | { idempotencyKey: string }>
  $transaction<T>(fn: (tx: TypedDbClient) => Promise<T>): Promise<T>
}

/**
 * Runtime column manifest verified against `src/lib/schema-metadata.cjs`
 * in `tests/unit/db-typed.test.ts` to guarantee zero drift with SQLite & MySQL schemas.
 */
export const TYPED_MODEL_COLUMNS: Record<Exclude<keyof TypedDbClient, '$transaction'>, readonly string[]> = {
  user: [
    'id', 'email', 'username', 'name', 'passwordHash', 'avatarUrl', 'bio', 'status', 'role',
    'emailVerified', 'lastSeenAt', 'createdAt', 'updatedAt', 'twoFactorEnabled', 'twoFactorSecret',
    'twoFactorConfirmedSecret', 'twoFactorBackup', 'twoFactorBackupUsed', 'twoFactorAttempts',
    'otpCode', 'otpExpiry', 'otpAttempts', 'otpSentAt', 'resetTokenHash', 'resetTokenExpiry',
    'fileUsedBytes', 'fileQuotaBytes', 'publicKey',
  ],
  group: ['id', 'name', 'description', 'photoUrl', 'createdBy', 'ownerId', 'createdAt', 'updatedAt'],
  message: [
    'id', 'senderId', 'receiverId', 'groupId', 'conversationId', 'content', 'type', 'fileUrl',
    'fileName', 'fileSize', 'mimeType', 'replyToId', 'forwardedFrom', 'status', 'deletedFor',
    'edited', 'editedAt', 'pinnedBy', 'seenAt', 'scheduledFor', 'expiresAt', 'metadata',
    'createdAt', 'updatedAt',
  ],
  block: ['id', 'fromId', 'toId', 'createdAt'],
  groupMember: ['id', 'groupId', 'userId', 'role', 'joinedAt'],
  fileAccess: ['id', 'fileUrl', 'userId', 'source', 'messageId', 'createdAt', 'expiresAt'],
  auditLog: ['id', 'userId', 'action', 'entity', 'entityId', 'resource', 'ip', 'userAgent', 'detail', 'meta', 'createdAt'],
  jaraConfig: [
    'id', 'version', 'displayName', 'aiDisclosure', 'isEnabled', 'face', 'avatar', 'avatarUrl',
    'background', 'backgroundUrl', 'theme', 'colors', 'animation', 'clothing',
    'defaultAppearanceProfileId', 'voiceModel', 'voiceLanguage', 'voiceAccent', 'speakingSpeed',
    'pitch', 'personality', 'responseLength', 'communicationStyle', 'llmProvider', 'llmModel',
    'sttModel', 'ttsModel', 'memoryEnabled', 'smsEnabled', 'callsEnabled', 'meetingsEnabled',
    'allowGroupListening', 'humanHandoffEnabled', 'recordingConsentRequired',
    'approvedKnowledgeMode', 'isLive', 'createdBy', 'createdAt', 'updatedAt',
  ],
  jaraProposal: [
    'id', 'version', 'previousVersion', 'configJson', 'configHash', 'status', 'createdBy',
    'createdAt', 'expiresAt', 'approvedBy', 'approvedAt', 'appliedAt', 'changeSummary',
  ],
  jaraAuditLog: [
    'id', 'proposalId', 'version', 'action', 'actorId', 'actorRole', 'detail', 'previousValue',
    'newValue', 'authorizationResult', 'changeReason', 'requestId', 'sessionId', 'ip',
    'userAgent', 'createdAt',
  ],
  jaraMemory: ['id', 'userId', 'key', 'value', 'createdAt', 'updatedAt'],
  jaraGroupConsent: ['id', 'groupId', 'enabled', 'listenEnabled', 'consentedBy', 'consentedAt', 'createdAt', 'updatedAt'],
  jaraAppearanceProfile: [
    'id', 'name', 'description', 'profileType', 'isDefault', 'isTemporary', 'expiresAt', 'face',
    'avatar', 'avatarUrl', 'background', 'backgroundUrl', 'theme', 'colors', 'clothing',
    'animation', 'voiceModel', 'voiceLanguage', 'speakingSpeed', 'pitch', 'personality',
    'communicationStyle', 'createdBy', 'updatedBy', 'isActive', 'createdAt', 'updatedAt',
  ],
  jaraCallPresentation: [
    'id', 'sessionType', 'sessionId', 'roomId', 'profileId', 'profileSnapshot', 'isTemporary',
    'expiresAt', 'status', 'createdBy', 'createdAt', 'updatedAt',
  ],
  jaraSmsConfig: [
    'id', 'enabled', 'provider', 'senderId', 'webhookSecret', 'inboundEnabled', 'outboundEnabled',
    'requireHumanApproval', 'allowedCountries', 'rateLimitPerHour', 'optOutKeywords', 'createdBy',
    'updatedBy', 'createdAt', 'updatedAt',
  ],
  jaraSmsContact: [
    'id', 'phoneNumber', 'name', 'email', 'consentStatus', 'consentAt', 'consentSource',
    'optedOutAt', 'notes', 'createdBy', 'createdAt', 'updatedAt',
  ],
  jaraSmsMessage: [
    'id', 'contactId', 'direction', 'fromNumber', 'toNumber', 'body', 'language', 'status',
    'provider', 'providerMessageId', 'errorMessage', 'requiresApproval', 'approvedBy',
    'approvedAt', 'consentChecked', 'metadata', 'createdBy', 'createdAt', 'updatedAt',
  ],
  jaraDonorContribution: [
    'id', 'fullName', 'email', 'country', 'contributionType', 'amount', 'currency', 'message',
    'consentToContact', 'privacyAccepted', 'status', 'verifiedBy', 'verifiedAt',
    'acknowledgementSentAt', 'isPublic', 'adminNotes', 'createdAt', 'updatedAt',
  ],
  jaraConsentRecord: [
    'id', 'subjectType', 'subjectId', 'subjectLabel', 'consentType', 'status', 'source',
    'details', 'grantedAt', 'revokedAt', 'recordedBy', 'createdAt', 'updatedAt',
  ],
  jaraMeetingIntegration: [
    'id', 'platform', 'displayName', 'enabled', 'config', 'authStatus', 'lastCheckedAt',
    'createdBy', 'updatedBy', 'createdAt', 'updatedAt',
  ],
  jaraKnowledgeSource: [
    'id', 'title', 'sourceType', 'content', 'sourceUrl', 'language', 'tags', 'isApproved',
    'approvedBy', 'approvedAt', 'status', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt',
  ],
  jaraAsset: [
    'id', 'kind', 'name', 'description', 'fileUrl', 'storageKey', 'mimeType', 'fileSize',
    'width', 'height', 'sha256', 'isApproved', 'approvedBy', 'approvedAt', 'status', 'source',
    'ownerId', 'metadata', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt',
  ],
  jaraMeetingProfile: [
    'id', 'title', 'purpose', 'meetingType', 'scheduledAt', 'durationMinutes', 'platform',
    'participants', 'appearanceProfileId', 'clothing', 'background', 'backgroundUrl',
    'avatarStyle', 'presentationStyle', 'voiceLanguage', 'voiceProfile', 'speakingStyle',
    'script', 'talkingPoints', 'instructions', 'referenceImageAssetId', 'referenceVideoAssetId',
    'voiceSampleAssetId', 'referenceImageUrl', 'referenceVideoUrl', 'voiceSampleUrl', 'status',
    'scope', 'approvedBy', 'approvedAt', 'cancelledAt', 'startedAt', 'endedAt', 'configVersion',
    'configSnapshot', 'rendererStatus', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt',
  ],
  jaraJob: [
    'id', 'type', 'status', 'payload', 'result', 'error', 'attempts', 'maxAttempts',
    'idempotencyKey', 'runAfter', 'startedAt', 'completedAt', 'createdBy', 'createdAt', 'updatedAt',
  ],
}

export function asTypedDb(client: unknown): TypedDbClient {
  return client as TypedDbClient
}

/** Primary strongly-typed database facade over the active SQLite/MySQL runtime. */
export const typedDb: TypedDbClient = asTypedDb(db)
