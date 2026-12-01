# ADR 0001 — Private communications architecture (Matrix, Synapse/Dendrite, Nextcloud Talk, LiveKit, Coturn)

**Status:** Accepted (2026-12-01) · **Context owner:** FriendConnect + Jara program · **Branch:** `arena/ab5255d9-friendconnect-alo`

## Context

The product goal is a private, global communications system (personal messaging + voice/video +
Jara AI) that carries **no mandatory paid third-party dependencies**. FriendConnect today is a
custom stack: Next.js app + Socket.IO realtime + WebRTC (mesh, 1:1/small group) + Coturn TURN.
This ADR records the evaluation of the standard self-hosted candidates and the decisions taken,
so the choice is not re-litigated from scratch and nothing is claimed that is not deployed.

## Candidates evaluated

| Option | License | What it is | Fit for FriendConnect |
|---|---|---|---|
| **Matrix** (protocol) + **Synapse** (server) | Apache-2.0 | Federation-capable E2EE messaging protocol; Synapse is the reference (Python, Postgres) homeserver | Federation is compelling for a *global* network, but running Synapse only serves rooms whose members are on Matrix — it does not make our existing app federated. Adopting Matrix means either becoming a Matrix client (UX/scope rewrite) or a permanent dual-stack. |
| **Dendrite** | Apache-2.0 | Go re-implementation of a Matrix homeserver, smaller footprint than Synapse | Same adoption cost as Synapse; also fewer operators/answers in the wilderness. No reason to prefer it over Synapse for a first deployment, and both force protocol lock-in. |
| **Nextcloud Talk** | Apache-2.0 | Chat + calls shipped with Nextcloud server | Requires standing up an entire Nextcloud instance and accounts; duplicates our auth, user model, and file storage. Rejected as a base for FriendConnect. |
| **LiveKit** | Apache-2.0 | Self-hosted SFU for scalable group audio/video, client SDKs | Excellent fit for group calls at scale. Already wired **optionally** in the app (`/api/livekit/token`, `LIVEKIT_URL/API_KEY/API_SECRET`; see `docs/group-calls.md`). Adopted as the *scale path*, not the default path. |
| **Coturn** | BSD-3-Clause | TURN/STUN relay for NAT traversal | **Adopted (already in use)** — compose `turn` service and `coturn/` install for bare hosts. Required for WebRTC to work across restrictive NATs. |

## Decisions

1. **Keep the custom Socket.IO + WebRTC stack as the product path.** Federation and a second
   account/namespace system are out of scope for this remediation effort; rewriting the client
   to Matrix would sacrifice working features (JARA integration, presence, calls) with no user
   benefit today. This is a *reversible* decision: a Matrix **gateway service** (bridge) can be
   added later without rewriting clients.
2. **Coturn is the only mandatory media infrastructure.** It is self-hosted, free, and already
   in `docker-compose.yml` (pinned image + digest) and `coturn/` (systemd install). TURN
   credentials are issued per-call by the app's ICE config endpoint; the relay never sees
   DTLS-SRTP keys. `coturn/credentials.sh` only reads `TURN_SECRET` from the environment.
3. **LiveKit is OPTIONAL / self-hosted, not mandatory.** It unlocks SFU group calls when 1:1 mesh
   outgrows SFU-less operation. Status: code paths exist, group-call UI wiring remains a future
   task, no LiveKit server was run in this environment (unverified). Never reported as deployed.
4. **Matrix/Synapse are not adopted now.** If/when federation or protocol-level E2EE (Megolm) is
   required by users, the recommended path is a sidecar **Synapse homeserver + bridge** between
   Matrix rooms and FriendConnect conversations, behind an explicit owner decision and capacity
   review — not an in-place rewrite. Dendrite is the alternative homeserver if Synapse's resource
   footprint is unacceptable; both need an operator, Postgres, and backups. Nextcloud Talk is
   rejected outright for the reasons above.
5. **E2EE:** message content E2EE is implemented client-side via Web Crypto (ECDH P-256 →
   AES-GCM 256; private keys in IndexedDB; public keys via `/api/me/public-key`; see
   `docs/e2ee-design.md`). Metadata (sender, recipient, timestamps) is visible to the server by
   design. Calls use DTLS-SRTP (media encrypted in transit); there is **no** media E2EE (no
   SFrame/insertable streams) in this release. Matrix's Megolm is *not* present.
6. **No mandatory paid SMS/voice/video vendor.** Twilio remains OPTIONAL/unconfigured; Jara SMS
   works through a generic webhook or the http adapter against the env-configured provider;
   voice calls are WebRTC (free); push uses Web Push (VAPID), not paid push vendors.

## Consequences

- The app keeps a single identity system and one operational footprint (app + socket + MySQL
  optional + Redis optional + Coturn).
- Federation, if ever required, arrives as an additive bridge — a new service, no client rewrite.
- Scale path for groups is LiveKit behind its existing env flags; not exercised in CI/e2e yet.
- Operators must run Coturn correctly (public IP, UDP relay range); `docs/CALL_TEST_PROCEDURE.md`
  documents verification on real networks.

## Explicitly not done / not verified

- No Matrix, Synapse, Dendrite, or Nextcloud instance was deployed or load-tested.
- No SFrame/E2EE for media.
- LiveKit group-call UI wiring is unfinished; LiveKit runtime unverified.
- Cross-network WebRTC call quality is unmeasured here (no devices/networks available).
