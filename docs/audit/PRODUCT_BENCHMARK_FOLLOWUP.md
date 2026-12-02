# Product comparison and verification limits

Snapshot: current Arena follow-up on main `058085d62d656090af87853f35c1529e800276d0`.
The public production page showed the sign-in form only. No authenticated browser
session was available. This is not evidence of runtime functionality in production.

## Competitor reference points

* [WhatsApp linked devices](https://faq.whatsapp.com/378279804439436/?helpref=faq_content&cms_platform=web): documents linked devices, device logout and E2EE for personal content and calls. Not independently tested here.
* [Telegram FAQ](https://telegram.org/faq): documents cloud chats, device-specific Secret Chats, calls and groups; ordinary cloud chats and Secret Chats do not have the same E2EE model. Not independently tested here.
* [Signal safety numbers](https://support.signal.org/hc/en-us/articles/360007060632-What-is-a-safety-number-and-why-do-I-see-that-it-changed) and [privacy](https://support.signal.org/hc/en-us/articles/360007320391-Is-it-private-Can-I-trust-it): document E2EE and key-change verification. Not independently tested here.
* Alolo Chat: no authoritative official documentation or authorized app session was identified; comparison is externally blocked, not inferred from Google Allo.

## FriendConnect evidence, not feature-equivalence claims

| Capability | Assessment | Representative evidence / limitation |
|---|---|---|
| Direct and conversation messaging, REST/socket fanout | Local integration verified | `tests/integration/rest-fallback-and-2fa.test.cjs`; production unverified |
| Edit/delete/reaction, search, forwarding, voice/media | Source present; production behavior not verified | `src/app/api/messages/`, `src/components/chat/`; attachment route tested locally, not all interactions |
| Delivery/read states | Partial, source present | `socket-server.js`, message status/read APIs; no independent multi-device delivery proof |
| Scheduled messages/reminders | Partial | Stale-claim and blocked-conversation behavior locally tested; emit-before-finalize can duplicate; deterministic durable reminders recover from a failed notification write, but real Redis multi-instance coverage remains incomplete |
| Offline reconnect and synchronization | Partial | Socket.IO/client paths exist; no full multi-device/offline recovery verification |
| Direct and group calls | Source present; external verification required | `src/lib/webrtc.ts`, `src/components/chat/CallView.tsx`, LiveKit routes; not independently exercised against production |
| Screen sharing/device switching/reconnect and TURN | Source present, not fully verified | Existing call client/config and TURN code; multi-network and real-device operation remains blocked |
| Sessions and 2FA | Local integration verified in part | `src/app/api/sessions`, `src/app/api/2fa`, existing backup-code atomicity tests; no live production validation |
| Message/media E2EE and identity key lifecycle | Not verified; do not claim E2EE | Current server paths handle plaintext; key registration alone does not establish E2EE or safe device key management |
| File grants and revocation | Local integration/security coverage | `src/lib/file-access.cjs`; tests do not prove every real-world sharing lifecycle |
| Block/report | Source present | `src/app/api/blocks`, `src/app/api/reports`; production workflows untested |
| AI conversation identity/consent and memory | Source present; partial verification | `src/lib/jara-responder.ts`, `src/lib/ai-identity.ts`, Jara consent routes; provider and production behavior not independently verified |
| Bangla/English ASR, VAD and TTS | Adapters/source present; real providers blocked | `jara-voice-providers.ts`, `jara-vad.ts`, `jara-voice-turn.ts`; no inference/model quality or latency verification |
| Barge-in, LiveKit audio/video and avatar | Source present; real-device verification blocked | `jara-media-publisher.ts`, `JaraCallStage`, `JaraHumanAvatar`; local tests cannot establish real room synchronization |
| Jara owner controls and kill switch | Source present; partial integration tests | `jara-admin.ts`, `jara-live-sweep.ts`; real LiveKit removal and operator flows require authorized infrastructure |

## Other referenced projects

The following are architectural references only; no code, design or assets were
imported, and their README claims are not independent product verification.
[Ruflo](https://github.com/ruvnet/ruflo) describes agent orchestration;
[Zavu Inbox](https://github.com/zavudev/zavu-inbox) describes a shared business
inbox; [OpenTalking](https://github.com/datascale-ai/opentalking) and
[Mynah](https://github.com/honwee/mynah) describe digital-human pipelines. Their
provider, hardware, license and operational assumptions must be assessed before
any future integration.
