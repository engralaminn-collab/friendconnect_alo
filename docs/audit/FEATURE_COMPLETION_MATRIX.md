# Feature completion matrix — 2026-12-27

Status vocabulary: VERIFIED_PASS, IMPLEMENTED_NOT_VERIFIED, PARTIAL, MISSING, FAILED, BLOCKED_EXTERNAL. Verification refers to this checkout and the noted tests, not a production deployment. This is a phase-one inventory, **not** a claim that every individual UI control has been exercised. See `PERSONAL_COMMUNICATION_FULL_AUDIT.md` for all route paths and models.

| Feature | Frontend component | Backend API | Database model | Authorization | Realtime event | Automated test | Current status | Missing work |
|---|---|---|---|---|---|---|---|---|
| SQLite bootstrap / health DB check | none | `/api/health` | User, JaraConfig | public summary, detailed auth | none | `tests/security/db-runtime-seed.test.cjs` | VERIFIED_PASS | Production MySQL/live health not checked |
| Credentials login | AuthScreen | `/api/auth/[...nextauth]`, `/api/auth/login` | User, Session | two distinct auth flows | auth socket session | second-factor, session tests | PARTIAL | Compare/merge policy, rate limits and audit behavior |
| Direct conversation | ChatView, Sidebar | `/api/conversations/[id]/messages` | Conversation, ConversationMember, Message | `authz.ts` | message:new, message:read | integration and browser tests | PARTIAL | Unified visibility, idempotency, offline reconciliation |
| Edit message | MessageItem, ChatView | `/api/messages/[id]/edit`, `/api/messages/[id]` | Message | owner/time/membership checks | message:edit | handler-presence test only | PARTIAL | Behavioral socket edit regression; align edit time policy |
| Failed send draft retention | ChatView, Composer | conversation messages POST | Message, File | send authorization | message:new | security suite, not UI failure case | IMPLEMENTED_NOT_VERIFIED | Browser test for failed POST and attachment retry; idempotency |
| Legacy group messaging | ChatView / group views | `/api/groups/*` | Group, GroupMember, Message | group membership | group:message:send | security tests | PARTIAL | Migrate safely to Conversation; reconcile group file visibility |
| Self-chat / scheduled / broadcast | ChatView, Sidebar | `/api/conversations/self`, scheduled/broadcast routes | Conversation, Message | route-specific | message:new | partial tests | PARTIAL | End-to-end history placement and duplicate prevention |
| Calls | CallView, GroupCallView | `/api/calls/*`, `/api/livekit/*` | Call | member permissions | call:invite/accept/end etc. | fake-media E2E, integration | PARTIAL | Atomic busy reservation, multi-instance/real-device TURN tests |
| Stories and posts | no complete verified navigation | `/api/stories/*`, `/api/posts/*` | Story, Post | audience/block rules | none established | story-access tests | PARTIAL | UI workflows and audience/blocked-user E2E |
| JARA required system user (AI interaction optional) | JaraChat, JaraCallStage | `/api/jara/*` | JaraConfig and Jara* | consent and membership | message:new | unit/security/integration | PARTIAL | Participant-level consent and publisher reservation, configured AI test |
| E2EE messages and calls | none verified | public-key routes only | key fields | not established | none | none sufficient | MISSING | Independent protocol review and device lifecycle; do not advertise E2EE |
| PWA | PWAInstallPrompt | `/api/push/*` | PushSubscription | session | push | limited | PARTIAL | Real-device/browser install, push, offline, cache review |
| Production deployment | none | health/metrics | MySQL target | operations approval | Redis/LiveKit | CI jobs skipped at baseline | BLOCKED_EXTERNAL | Owner approval, actual host access, backups, release/rollback |

UI audit backlog: manually exercise every navigation item and visible control on mobile/desktop with authenticated users. Do not infer wiring from these rows. Priority: failed send/retry, auth recovery and device management, story/post access, group admin, voice/video permission and call controls, settings pages. A failed-send control now displays a retry state, but no browser proof is claimed.
