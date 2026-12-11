# Oracle-hosted sync hub for AV Courier — evaluation and design

Status: design only, 11 Dec 2026. Nothing here has been deployed, and no server
has been connected to. This document answers: should PC↔PC sync and
phone↔paired-PC traffic route through Utkarsh's Oracle Cloud Always Free VPS
(Ubuntu, Mumbai), with all devices on Tailscale or ZeroTier?

Short answer: **yes, eventually, as a small store-and-forward event relay for
metadata only — but not now, and never as a media path.** The current design is
better than it looks; the hub's real wins are (a) phone requests/sends surviving
the PC being off, and (b) sub-minute, push-based PC↔PC status instead of
60-second Gmail polling. Both are worth having, neither is urgent, and both
should land *after* the in-flight fix pass (persistent idempotent send outbox,
claim/lease, send states) settles, because the hub must reuse those semantics
rather than invent parallel ones. Recommendation: finish the fix pass, run the
status quo for a few weeks, then build the hub behind a feature flag with
dual-write, keeping Gmail/folder/direct as permanent fallback.

Network choice: **Tailscale for AV Courier devices, even though ZeroTier is
already in use for other apps.** Reasoning in §3.2. The two can coexist; do not
migrate the existing ZeroTier uses.

---

## 1. Current state (as inspected, v0.1.8 + fix pass in flight)

### 1.1 PC↔PC sync — `electron/sync.js`

- Only **request status** travels: each computer appends JSONL events
  (`{id, at, machine, key, status, note}`) to its *own* file
  (`<machine>-<me>.jsonl`), so writers never collide. Copy queue, drives,
  tapes and catalogue stay local — a deliberate, good boundary.
- Two backends behind one informal interface (`ready()`, `where()`,
  `append(name, text)`, `readAll()`, `compact(name, cutoff)`):
  - `GmailBackend`: records are IMAP-appended, already-read, into the
    "AV Courier sync" label of the Gmail account the app already uses. Never
    sent, never in the inbox. UID cache keyed by UIDVALIDITY; own records
    older than 30 days are moved to Trash.
  - `FolderBackend`: the same JSONL files in any synced folder (Drive for
    desktop, OneDrive, network share).
- `RequestSync` is transport-agnostic: persisted `outbox` (offline writes),
  `applied` set (idempotent apply, capped at 5000), `pending` (events for
  requests not yet caught locally, held 3 days), `seen` (echo suppression).
  Poll every 60 s; latest-`at` wins for status; history lines are append-only.
- Request identity across machines is fuzzy by necessity: email by Message-ID,
  WhatsApp by chat + first 60 normalised chars + ±20 min window
  (`keyOf`/`sameRequest`). This works because each PC catches messages
  independently.
- The fix pass is adding event revisions / Lamport-style ordering on top of
  this. (Not in this branch; this doc assumes it lands and designs against it.)

Strengths: zero new infrastructure, zero new accounts, works with the PC off
(Gmail holds the records), already store-and-forward, already idempotent,
already offline-tolerant. Weaknesses: ~1 minute latency (poll), IMAP session
per poll/flush (login churn, App Password / OAuth dependency), status-only
(no request bodies, no catalogue, no queue visibility on the other PC), fuzzy
identity can in principle mismatch, and the Gmail label is a weird place to
debug when something goes wrong.

### 1.2 Phone↔PC — `electron/remote.js` + Android `PcLink.kt`

- Direct HTTP server on the PC (default port 8765), LAN-only by source-address
  check (`isLan`: RFC1918, loopback, link-local, ULA, and already
  100.64.0.0/10 — i.e. Tailscale addresses are explicitly allowed today).
- Pairing: one-time 6-digit code / QR (`avcourier://pair?h=…&p=…&c=…`, 10 min,
  5 tries), then a per-phone 32-byte bearer token, stored encrypted at rest on
  both sides (safeStorage / Android Keystore), revocable per device.
- Routes: `POST /pair`, `GET /api/ping|state|events|catalog|outbox`,
  `POST /api/sent|call`. `PHONE_CALLS` is an allowlist into the same `api`
  object the window uses. Live updates via SSE (`/api/events`), queue events
  throttled to 1/s. Catalogue is a gzipped NDJSON snapshot for offline phone
  search, versioned by import time.
- Send-via-phone: PC pushes a `send` SSE event; phone reports back via
  `/api/sent`. In v0.1.8 this broadcast to every connected phone with a
  memory-only outbox — the review's duplicate-send finding. The fix pass is
  replacing it with a persistent, idempotent outbox, one-phone claim/lease,
  and honest states (`sent` / `opened-unconfirmed` / `tap-to-send-pending` /
  `ambiguous` / `failed`).

Strengths: no third party sees anything; phone gets full live state; works
today over LAN and already over Tailscale IPs. Weaknesses: **the PC must be on
and reachable** — phone-caught requests wait in the phone inbox until the PC
returns, and a send queued while the phone is away has nowhere to sit except
the PC; plaintext HTTP (acceptable-ish on a trusted LAN, not great anywhere
else — review item 14); host discovery is a list of IPs baked into the pairing
QR, so an address change means re-pairing or manual fixing (review item 23);
no protocol version negotiation.

### 1.3 What actually hurts today

Ranked by user-visible pain, not architectural elegance:

1. PC off / asleep / at another location ⇒ phone requests and phone sends
   stall. This is the one structural gap a hub genuinely fixes.
2. Plaintext phone channel + powerful token (review 13/14). A mesh VPN fixes
   the transport half of this for free.
3. ~1 min PC↔PC status latency and Gmail-as-database fragility (IMAP quotas,
   App Password policy, label archaeology). Annoying, not broken.
4. Address churn for the phone (DHCP, different Wi-Fi). MagicDNS-style stable
   names fix this without any hub at all.

Note what is *not* a problem: bandwidth, scale, number of devices, cost. This
is one user, a handful of devices, kilobytes of events. Any design that adds
moving parts must justify itself against that.

---

## 2. Recommendation

**Adopt the hub as a follow-on, not now. Adopt Tailscale sooner — it is useful
with or without the hub.**

Phasing (§9): (0) finish fix pass; (1) put PC, Mac, phone and the Oracle VPS
on Tailscale and point the existing direct phone remote at the MagicDNS name —
this alone fixes pain 2 and 4 and most of "phone can't reach PC from outside
the office"; (2) build the hub as an optional third sync backend + phone
store-and-forward, behind a flag, dual-writing with Gmail; (3) cut over reads
to the hub once it has proven itself, keeping Gmail/folder/direct as fallback
indefinitely.

Do **not** make the hub load-bearing for anything that currently works without
it. The Oracle free tier can reclaim idle instances, change quotas (the A1
allowance was halved in June 2026), or lose the account; AV Courier must
degrade to today's behaviour, not stop. That constraint drives most of the
design below: the hub is a relay and a mailbox, never the source of truth.

---

## 3. Hub vs status quo; Tailscale vs ZeroTier

### 3.1 Hub vs status quo

| | Status quo (Gmail/folder + direct) | With Oracle hub |
|---|---|---|
| PC↔PC latency | ~60 s poll | seconds (push/long-poll) |
| PC off | status sync fine (Gmail holds it); phone stalls | phone requests/sends queue on hub, delivered on PC return |
| Phone reachability | LAN, or mesh VPN if installed | anywhere the phone has data, PC on or off |
| New infra to run | none | 1 small service + DB on the VPS |
| New failure modes | Gmail/IMAP policy, folder-sync conflicts | VPS down/reclaimed, hub bugs, cert/token ops |
| Privacy | request metadata in own Gmail / own folder | request metadata on own VPS (see §6) |
| Cost | ₹0 | ₹0 while Always Free lasts; small paid fallback exists |

The hub is a latency + availability improvement, not a correctness one. The
fix pass is the correctness work; it must not wait for, or be entangled with,
the hub.

### 3.2 Tailscale vs ZeroTier for this user

Utkarsh already runs ZeroTier for other apps (e.g. the ZT Remote Desktop
agent binds to the ZeroTier interface). That is a real argument for ZeroTier:
one less agent, one less account, known behaviour. It is outweighed here:

- **Code already leans Tailscale.** `remote.js` explicitly allows
  100.64.0.0/10 and sorts Tailscale addresses last in the pairing host list;
  the review's own suggestion for host failover is "preferably mDNS or a
  stable Tailscale hostname". ZeroTier's address ranges (typically
  10.x/172.x/192.168.x managed pools, or fd80::/…-style IPv6) would pass
  `isLan` only by accident of overlapping RFC1918 — and worse, a ZeroTier
  pool overlapping the office LAN range invites exactly the routing confusion
  that is miserable to debug.
- **MagicDNS.** `office-pc`, `macbook`, `oracle-hub` as stable names kill the
  pairing-QR host-list problem and DHCP churn. ZeroTier has no equivalent
  built-in DNS naming on the free plan; you'd hand out raw IPs again.
- **ACLs that can express the actual policy.** The policy we want is narrow:
  phone → hub:443 and phone → PC:8765; PCs → hub:443; hub → nothing inbound
  except replies; nobody → hub SSH except Utkarsh's own devices. Tailscale's
  policy file (grants/ACLs, tags) expresses this directly and is included on
  the free Personal plan (3 ACL groups is plenty: `group:avc-pcs`,
  `group:avc-phones`, `tag:avc-hub`). On ZeroTier's current free plan, flow
  rules are effectively unavailable in the new dashboard — all members can
  reach each other on all ports, which for a VPS + phone + office PC mesh is
  broader than we want, and the rules-engine language is one more thing to
  learn and get subtly wrong.
- **Free-plan shape.** As of late 2026: Tailscale Personal = up to 6 users,
  unlimited user devices, 50 tagged resources, non-commercial. ZeroTier
  Personal = 10 devices, 1 network, non-commercial. Utkarsh's device count
  (office PC, Mac, phone, VPS, plus whatever else joins later) fits both
  today, but Tailscale's cap is on users, not devices, so it won't bite as
  devices accumulate. (Both plans' terms change; re-check before relying on
  either, and note the non-commercial condition against how AV Courier is
  used — if that ever becomes an issue, Tailscale Standard is per-user and
  ZeroTier Essential is per-device; either is small money, but it should be a
  conscious choice.)
- **Android behaviour.** Both have Android apps; Tailscale's is generally the
  lower-friction one (per-app VPN exclusion, battery behaviour, always-on
  support). The phone already needs unrestricted battery for AV Courier;
  adding a second always-on VPN is not possible on Android (one VPN slot) —
  check what, if anything, currently occupies it on Utkarsh's phone before
  committing. This is the one item that could flip the answer: if the phone's
  VPN slot is taken by something ZeroTier-based that must stay, use ZeroTier
  for AV Courier too rather than fight over the slot.
- **Coexistence is fine.** Nothing requires removing ZeroTier. Keep it for the
  apps already on it; run Tailscale for AV Courier devices + hub. On the VPS
  both agents can run; ACLs keep the AV Courier mesh from becoming a bridge
  into the ZeroTier network (do not enable subnet routing / exit node on the
  hub, and do not route between the two overlays).

Decision: **Tailscale for AV Courier; ZeroTier stays where it is.** Revisit
only if the Android VPN slot or the non-commercial term blocks it.

---

## 4. Target architecture

The hub is a **dumb, durable mailbox**: an append-only event store with
per-device cursors, plus a claim table for sends. All intelligence (matching,
status resolution, copy logic, message composition) stays on the PCs and
phone, exactly as today.

```
                 ┌──────────────────────── Oracle VPS (Mumbai) ───────────────────────┐
                 │  avc-hub (single small service, HTTPS on Tailscale interface only) │
                 │   ├─ event log      (append-only, per-account sequence)            │
                 │   ├─ device registry (public keys / token hashes, roles, ACLs)     │
                 │   ├─ send claims     (lease table, see §7)                         │
                 │   └─ blob shelf      (catalogue snapshot, size-capped, optional)   │
                 └───────▲──────────────────▲───────────────────────▲─────────────────┘
                         │ push/pull        │ push/pull             │ push/pull
                  ┌──────┴─────┐     ┌──────┴─────┐          ┌──────┴─────┐
                  │ Office PC  │     │  MacBook   │          │   Phone    │
                  │ (Electron) │     │ (Electron) │          │ (Android)  │
                  └──────┬─────┘     └────────────┘          └──────▲─────┘
                         │   direct LAN/Tailscale HTTP+SSE (existing remote.js) │
                         └──────────────────────────────────────────────────────┘
```

Key properties:

- **Hub reachable only over Tailscale.** No public listener at all: bind to
  the Tailscale interface (or use `tailscale serve`), Oracle security list
  keeps every inbound port closed except as needed for Tailscale itself
  (which needs none inbound). The VPS's public IP then offers an attacker
  nothing. This is the single biggest security decision and it is free.
- **One service, one file database.** Node (same language as the app, no new
  runtime to learn) + SQLite in WAL mode. Event volume is kilobytes/day; this
  is deliberately boring. No Redis, no Postgres, no containers required
  (a systemd unit is enough; containerise only if it simplifies updates).
- **Pull with long-poll, not websockets.** `GET /events?after=<seq>&wait=25`
  gives near-push latency, survives NAT/proxies, and reuses the existing
  poll-shaped client logic. SSE is also fine and already used phone-side;
  either beats maintaining two push mechanisms — pick long-poll for hub↔PC
  and hub↔phone, keep SSE for direct PC↔phone.
- **Direct path stays.** When phone and PC are both up, today's direct
  remote (state, queue control, catalogue, live SSE) is richer and faster
  than anything routed through the hub. The hub carries what must survive a
  device being off; the direct path carries live interaction. The phone
  tries direct first, hub second — mirroring today's host-list failover.
- **PCs remain peers.** No PC is "the server". The hub does not decide status;
  each PC applies events with the same rules as today (latest revision wins,
  append-only history).

### 4.1 API sketch (all HTTPS over Tailscale, device-authenticated)

```
POST /v1/events            append events (idempotent by event id) → {seq}
GET  /v1/events?after=N&wait=S   events after cursor (long-poll)
POST /v1/ack               {device, seq}  — advances retention watermark
POST /v1/claims            claim a send (see §7) → lease or 409
POST /v1/claims/:id/report send outcome state
PUT  /v1/blobs/catalog     catalogue snapshot (capped, versioned)   [phase 3+]
GET  /v1/blobs/catalog
GET  /v1/health            unauthenticated-ish liveness for monitoring
```

Events are the existing sync event shape, generalised with a `kind`:
`request-status` (today's event), `phone-request` (a request caught on the
phone, addressed to PCs), `send-request` (PC asking a phone to send),
`send-report` (phone reporting the outcome state), `presence` (optional,
ephemeral, never stored long). One log, one cursor, one idempotency rule for
everything — that uniformity is the point.

---

## 5. What should / should not transit Oracle

**Should transit (metadata, kilobytes):**

- Request status events (exactly today's sync events, including the `key`
  used for cross-machine matching and the history `note`).
- Phone-caught requests: sender/chat, text, timestamps, channel — i.e. what
  `phoneRequest` already hands the PC, so they survive the PC being off.
- Send requests and send reports/claims (§7): recipient, message text,
  outcome state. This is the store-and-forward that fixes "PC queued a send,
  phone was away".
- Catalogue *metadata* snapshot (the gzipped NDJSON the phone already
  downloads), optionally, so a phone can refresh offline search without the
  PC. It is derived from an Excel export; size-capped (say 25 MB), versioned,
  replace-only. Phase 3+, not day one.
- Presence/heartbeat (device name, app version, last-seen) for diagnostics
  and for the "which computer is on" display. Ephemeral; do not retain.

**Should never transit:**

- **Media files.** No video, no audio, no copy payloads, in either direction,
  ever. Reasons: size (terabytes vs a free-tier VPS), bandwidth/egress terms,
  copyright/account risk (see §6.4 — this account has already had one
  close call with a torrent downloader; do not put media bytes on it),
  and no need: copies happen where the drives are. The hub must enforce this
  with hard size caps per event/blob, not just convention.
- Screenshots/photos attached to requests and spreadsheet attachments, at
  least initially. They are the largest, most sensitive payloads in the
  system; today they move phone→PC directly or arrive via Gmail. If
  phone-caught screenshot requests while the PC is off become a real need,
  revisit with strict caps and E2E encryption (§6.2) — do not sneak them in.
- Credentials of any kind: Gmail App Passwords, OAuth tokens, WhatsApp
  session data, Claude API key, pairing tokens for other devices. The hub
  holds only its own device registry (public keys / token hashes).
- Copy-queue internals beyond coarse status. Queue control stays on the
  direct path; the hub is not a remote-control channel for a PC. (A
  `queue-summary` presence field — "copying, 3 jobs" — is fine; commands
  are not.)

Rule of thumb: if losing the hub's entire database would lose anything other
than *recent metadata that also exists on a PC or phone*, too much is on the
hub.

---

## 6. Security and privacy

### 6.1 Threat model, honestly

Assets: requesters' names/chats, request texts, message texts, catalogue
contents (what recordings exist and where), device tokens. Adversaries, in
order of realism: (1) someone who gets a device token or an unlocked phone;
(2) a compromised VPS (unpatched service, leaked SSH key); (3) Oracle itself
or anyone who gains the Oracle account; (4) network observers — largely
neutralised by Tailscale/WireGuard. The hub concentrates metadata that today
is spread across Gmail and two PCs, so it must be at least as well protected
as the best of those, not the worst.

### 6.2 Encryption

- **In transit:** WireGuard (Tailscale) underneath, HTTPS on top. HTTPS even
  inside the tailnet: it gives per-service identity (the hub's cert), protects
  against a rogue tailnet device sniffing, and means the same client code
  works if the hub ever moves. Use Tailscale-issued certs for the MagicDNS
  name (`tailscale cert`) — real Let's Encrypt certs, no pinning hacks, no
  self-signed UX. This also finally fixes the review's plaintext-HTTP finding
  for the hub path; the direct PC path should get the same treatment or rely
  explicitly on Tailscale-only binding (bind `remote.js` to the Tailscale
  interface when available, keep LAN as an explicit opt-in).
- **At rest on the VPS:** full-disk encryption is Oracle's layer; add
  application-level protection where it is cheap: SQLite file permissions
  `0600`, service runs as its own user, no other tenants on the box.
- **End-to-end (hub cannot read payloads):** possible and worth designing
  for, but not day one. Options:
  - *Shared symmetric key* (XSalsa20-Poly1305 / AES-GCM) generated on the
    first PC, transferred to other devices during pairing (QR), payloads
    encrypted before upload; hub stores ciphertext + routing metadata
    (kind, seq, timestamps, sizes). Simple, works for a single-user fleet,
    key rotation = re-pair. Losing all devices loses the key — acceptable,
    because the hub is not the source of truth (§5 rule).
  - *Per-device keypairs* (X25519) with payloads encrypted to each recipient:
    cleaner revocation, more moving parts (recipient sets change as devices
    join; group-key ratcheting is overkill here).
  Recommendation: ship phase 2 with TLS + at-rest hygiene and payloads
  readable by the hub (it is Utkarsh's own VPS, comparable to his own Gmail
  label today), but **design the event envelope now** (`{id, kind, at,
  device, rev, payload}` where `payload` is an opaque string) so phase 4 can
  turn payloads into ciphertext without a protocol break. Decide E2E before
  any attachment/catalogue-blob expansion, since those raise sensitivity.
  Note E2E does not hide metadata (timing, sizes, device activity) from
  Oracle; only payload content.

### 6.3 Device identity and authorisation

- Each device gets its own credential for the hub, issued during an explicit
  pairing flow on a PC (same UX pattern as phone pairing today: short-lived
  code/QR shown on a trusted device). Prefer **Ed25519 keypair per device**
  (private key never leaves the device; hub stores public keys; requests
  signed or used in a TLS client-cert / challenge-response) over bearer
  tokens — a leaked hub database then contains nothing replayable. If that
  proves heavy in Android/Electron, bearer tokens hashed at rest (SHA-256,
  as `remote.js` already does for phone tokens) are the acceptable fallback.
- Roles: `pc` (append/read all event kinds, claim nothing), `phone`
  (append `phone-request`/`send-report`, read `send-request` + status,
  claim sends), `admin` (Utkarsh's PC; manage device registry). Enforce
  server-side per kind; a phone token must not be able to forge a
  `request-status` event or read another phone's sends.
- Revocation: one action on any PC (or SSH) removes a device; hub rejects it
  immediately; other devices learn via a `device-revoked` event. Token/key
  expiry: long-lived but rotatable; re-pairing must be painless or it will
  never happen.
- Tailscale ACLs as the outer wall (§3.2): only tagged AV Courier devices can
  reach hub:443; only Utkarsh's own devices can SSH to the VPS; hub initiates
  no tailnet connections. Defence in depth: even a stolen hub credential is
  useless off-tailnet.

### 6.4 Oracle account risk

- **Idle reclamation:** Always Free instances deemed idle over 7 days (CPU
  p95, network, and on A1 memory all <20%) may be reclaimed. A metadata relay
  is exactly the kind of low-utilisation workload this targets. Mitigations,
  in order: size the instance so the hub + OS genuinely use >20% of memory
  (a smaller shape helps); keep real traffic flowing (long-polls/heartbeats
  are real, if small); monitor and alert (§8); and above all **design for
  disappearance** — fallback paths (§8/§9) mean reclamation is an
  inconvenience, not data loss. Do not run artificial CPU-burning keepalives:
  grey-area under the terms, and this account's risk budget has already been
  spent once (the cloud-torrent episode, deleted precisely because the
  account risk wasn't worth it).
- **Quota/terms changes:** the A1 allowance was halved in 2026 with little
  notice. Assume it can change again; keep the hub small enough to run on
  the smallest shape or move to a cheap paid VPS (the design is portable:
  one Node service + one SQLite file).
- **Account suspension/termination:** keep the workload unambiguously within
  terms — no media transit (§5), no public file serving, no open relay, no
  scraping. A private metadata mailbox for one's own devices is about as
  benign as it gets; keep it that way.
- **Region/home-region lock-in:** Always Free compute lives in the home
  region (Mumbai here — good latency for Utkarsh). If the account ever has
  to be recreated, the hub rebuilds from the repo + a database restore (§8).

### 6.5 Data retention

- Events: retain until all registered devices have acked past them **and**
  a floor period has passed (suggest 30 days, matching today's `KEEP_DAYS`),
  then delete. Hard cap total store (e.g. 200 MB) with oldest-first eviction
  beyond the floor — metadata should never approach this; hitting it means
  a bug or abuse.
- Send payloads (message texts) are the most sensitive retained item: delete
  the text once the send reaches a terminal state + 7 days, keeping only the
  outcome record. Request texts follow the event retention above.
- Logs: hub logs device, kind, size, result — never payload text. Rotate
  weekly, keep 4.
- Backups inherit retention: an encrypted backup of a pruned database, not an
  ever-growing archive (§8).

---

## 7. Offline behaviour, duplicates, idempotency, claims

This is where the hub must *reuse* the fix pass semantics, not fork them.

### 7.1 Event identity and ordering

- Every event keeps a client-generated unique `id` (today:
  `crypto.randomBytes(8)` hex; keep, or move to UUIDv4 — either is fine,
  uniqueness is what matters). Hub append is **idempotent by id**: re-posting
  the same event returns the original `seq`, never a duplicate. Clients can
  therefore retry blindly after timeouts — the exact property the current
  Gmail/folder backends get from `applied` sets, now enforced at write too.
- Hub assigns a monotonic `seq` per account. `seq` is a *delivery* order
  (cursor arithmetic, retention watermarks), **not** a truth order. Truth
  ordering stays client-side: the fix pass's per-request revision/Lamport
  clock decides which status wins, exactly as `at`-comparison does today,
  so events arriving via hub, Gmail and folder in any mixture converge.
  This is what makes dual-write and fallback safe (§9).
- Each device persists its cursor + `applied` set locally (today's
  `sync-state.json` pattern). Applying an event twice is a no-op; applying
  out of order is handled by revision comparison + append-only history.
- Clock skew: `at` remains the originating device's wall clock for display;
  ordering decisions use revision/Lamport, never raw `at` alone (today's
  latest-`at`-wins is the known-weak point the fix pass addresses — the hub
  must not reintroduce wall-clock truth via `seq`).

### 7.2 Offline / store-and-forward matrix

| Situation | Behaviour |
|---|---|
| PC off, phone catches request | Phone appends `phone-request` to hub (or queues locally if hub unreachable, retrying with backoff — today's phone inbox behaviour, unchanged). PC pulls on next start; fuzzy-match/dedupe against WhatsApp-Web-caught copy as today. |
| PC queues send, phone away | PC appends `send-request`; hub holds it; phone pulls on reconnect and claims (§7.3). PC shows `tap-to-send-pending`/queued, not delivered. |
| Hub down, everything else up | Direct phone↔PC path unaffected. PC↔PC falls back to Gmail/folder if dual-write still on, else queues in local outbox (today's behaviour) and flushes on hub return. UI shows "hub unreachable since …" — visible, not silent. |
| Phone offline for days | Events wait on hub within retention (§6.5); sends older than a threshold (suggest 24 h) are marked `ambiguous`/expired for human review rather than fired late without asking — a "data is ready" message three days late, unprompted, is worse than a prompt. |
| PC replaced / reinstalled | New device pairs, pulls retained events, rebuilds status view; requests themselves re-arrive via Gmail/WhatsApp intake as today. Hub is not a backup of the request database and must not be mistaken for one. |

### 7.3 Send claims (one phone, exactly-once-ish)

Mirror the fix pass's direct-path claim/lease on the hub, so a send has one
claim protocol regardless of route:

1. `send-request` event carries the persistent send `id` from the PC outbox.
2. A phone claims via `POST /v1/claims {sendId, device}` → hub grants a
   lease (suggest 5 min, renewable once) to the first claimant; others get
   409 with the holder's name. Claim is a compare-and-swap in SQLite —
   trivially atomic at this scale.
3. Phone performs the send, reports outcome state
   (`sent`/`opened-unconfirmed`/`tap-to-send-pending`/`failed`) against the
   claim. Report is idempotent by send id; a duplicate report returns the
   recorded state.
4. Lease expiry without report ⇒ state becomes `ambiguous` (the phone may or
   may not have sent) — surfaced to the user, never auto-retried blindly.
   This preserves the fix pass's honesty rule end-to-end: only `sent` stops
   reminders.
5. If the direct path and hub path race (phone reachable both ways), the
   send id + claim decide: whichever route claims first wins, the other
   sees the recorded outcome. The PC outbox remains the single writer of
   send intent; the hub is its mailbox, not a second outbox.

---

## 8. Operations: updates, backups, monitoring, cost

- **Updates:** hub lives in the repo (`hub/` folder, own `package.json`,
  Node ≥20, no build step). Deploy = `git pull` + `npm ci` + `systemctl
  restart avc-hub`, or a tarball if the VPS shouldn't hold repo credentials
  (prefer tarball/rsync from Utkarsh's PC — the VPS needs no GitHub token).
  Version the API (`/v1/`); clients send app+protocol version; hub tolerates
  N-1 clients. Schema migrations: numbered SQL files applied at startup,
  each backward-compatible for one release.
- **Backups:** nightly `sqlite3 .backup` → encrypt (age/gpg with a key kept
  off-VPS) → copy off-box (to a PC via Tailscale, or object storage).
  Keep 7 daily + 4 weekly. Test restore once before relying on it.
  Remember §5: backup loss must be survivable — it protects convenience
  (cursors, unacked events), not irreplaceable data.
- **Monitoring:** `/v1/health` + a dead-man's switch: hub pings an external
  checker (or a PC checks the hub on startup and in `channelStatus()`),
  alert via the channels Utkarsh actually reads. Watch: process up, disk,
  DB size, oldest unacked event age, failed auth attempts, Oracle idle
  metrics (§6.4). The desktop app should show hub state next to sync state
  in Settings — "Hub: connected, last event 2 min ago / unreachable since
  Tue" — because silent sync failure is the failure mode this whole design
  exists to avoid.
- **OS hygiene:** Ubuntu LTS, unattended security updates, SSH key-only on
  the tailnet interface, fail2ban unnecessary if nothing is public, reboot
  when the kernel asks (clients reconnect; long-polls resume by cursor).
- **Cost:** ₹0 on Always Free (compute + the small disk are within
  allowance; egress is metadata-sized). Budget the fallback honestly: if
  free tier ends or the account is lost, an equivalent tiny VPS is a few
  hundred rupees/month — the design must stay portable enough that this is
  a DNS/name change, not a rewrite. Tailscale Personal is ₹0 within its
  terms (§3.2). Total new recurring cost today: zero; total new *attention*
  cost: roughly an hour a month if monitoring is set up, much more if not.

---

## 9. Migration, fallback, phased plan, effort

Feature-flag everything: `settings.sync.mode` gains `'hub'` alongside
`'gmail'`/`'folder'`; phone gets `hub: {enabled, url}`. Default off until
proven. No flag day, no forced migration, old app versions keep working via
Gmail/direct throughout.

- **Phase 0 — fix pass (in flight).** Persistent idempotent outbox, claim/
  lease, send states, event revisions. *Gate for everything below:* the hub
  reuses these; building it first would fork the semantics.
- **Phase 1 — Tailscale only (½ day, mostly clicking).** Install on PC, Mac,
  phone, VPS; MagicDNS names; ACLs per §6.3; point phone pairing at the PC's
  MagicDNS name; confirm direct remote works off-LAN; check Android VPN-slot
  conflict (§3.2). Immediate payoff with zero code. *Do this regardless of
  the hub decision.*
- **Phase 2 — hub MVP (2–4 days).** `hub/` service (events + claims +
  device registry + health), `HubBackend` in `sync.js` implementing the
  existing backend interface (§10), phone hub client for `phone-request`
  upload + `send-request` pull/claim/report. Dual-write: PCs append to hub
  **and** Gmail; read from hub, fall back to Gmail poll if hub unreachable
  for >10 min. Idempotent event ids + revision ordering make double-apply
  harmless. Run 2–4 weeks; compare event counts hub vs Gmail in diagnostics.
- **Phase 3 — cutover + catalogue blob (1–2 days).** Reads default to hub;
  Gmail dual-write becomes optional (keep the code path; it is the fallback
  and costs nothing). Catalogue snapshot via hub for phone offline search.
  Direct path remains primary for live phone control.
- **Phase 4 — hardening (1–3 days, as appetite allows).** E2E payload
  encryption (§6.2), per-device keys if phase 2 shipped bearer tokens,
  retention automation, backup/restore drill, hub status in Settings UI,
  protocol-version negotiation (review item 23) across direct + hub paths.

Rollback at any phase: flip the flag back to `gmail`/direct. Events already
on the hub are also in Gmail (dual-write) or in local outboxes; nothing is
stranded. Decommissioning the hub entirely = stop the service; clients
degrade to today.

**Implement now vs follow-on:** implement *none* of the hub now. Phase 1
(Tailscale) is worth doing as soon as convenient — it is configuration, not
code, and it de-risks the phone channel today. Phases 2+ wait until the fix
pass has shipped and run clean for a few weeks; the pain the hub fixes
(PC-off phone stalls, 1-minute status latency) is real but tolerable, and
building the hub against pre-fix-pass semantics would create exactly the
duplicate-send class of bug the fix pass is eliminating.

---

## 10. Code audit: lock-in and abstraction points

Good news: the codebase is already hub-ready in the places that matter. No
code change is made alongside this document — the fix pass is actively
touching `remote.js`/sync semantics, and any "small safe change" in those
files now risks merge friction for zero user benefit. The seams below are
where the hub plugs in when phase 2 starts.

### 10.1 PC↔PC sync transport — clean seam, keep it

- `electron/sync.js`: backends are duck-typed
  (`ready/where/append/readAll/compact`). A `HubBackend` is a third
  implementation: `append` → `POST /v1/events`, `readAll` → cursor pull
  adapted to the `[{name, text}]` shape (or, cleaner, phase 2 refactors
  `RequestSync._poll` to consume an event stream directly and keeps
  Gmail/folder as adapters onto it), `compact` → ack/watermark call.
- `electron/main.js`: `syncBackends` map + `settings.sync.mode` selection is
  the single wiring point; adding `'hub'` is a one-line map entry plus
  settings UI. `RequestSync` construction (machine, getRequests, store,
  onApplied) is already injected — no globals to untangle.
- Watch-outs: `readAll()` returning whole files suits Gmail/folder but not a
  cursor API — expect the small refactor above. `parseLines` silently drops
  malformed lines; hub events should be schema-validated on apply (a
  compromised hub must not be able to inject arbitrary status objects —
  validate `kind`, `status` enum, key shape, size caps client-side).
  `applied` cap (5000) and `pending` 3-day window assume 30-day retention;
  keep hub retention ≥ that (§6.5) or revisit both together.

### 10.2 Phone transport — two seams, one gap

- `electron/remote.js`: `Remote` depends on `api` + injected `store`/
  `encrypt`/`decrypt` — the hub client on PC side can sit beside it and
  share the outbox (fix pass) without touching route handling. `PHONE_CALLS`
  allowlist is the right idea; hub-delivered phone intents must go through
  the same allowlist + argument validation, never a broader path.
- Android `PcLink.kt` (per `android/README.md`): pairing, `api` calls and
  the SSE stream are already concentrated in one class — the hub client
  (upload requests, pull/claim/report sends) belongs next to it, sharing
  the phone's pending-request store so direct and hub delivery dedupe by
  the same ids. The review's item 10 (don't discard unacked phone requests)
  is a prerequisite: hub upload must follow the same ack discipline.
- Gap: no protocol version anywhere (pairing QR, `/api/*`, sync events).
  Phase 2 should add `v: 1` to the event envelope and a version field to
  pairing/state responses — cheap now, painful later. This is the one
  change that is arguably worth making early, but it belongs in the fix
  pass's hands if anywhere, not in a parallel design branch.

### 10.3 Identity and matching

- `keyOf`/`sameRequest` fuzzy matching exists because PCs catch messages
  independently. With a hub, phone-caught requests arrive with a stable id,
  but WhatsApp-Web/Gmail intake on each PC still duplicates — keep fuzzy
  matching; do not let the hub tempt a rewrite of request identity. If a
  future phase syncs request *bodies* PC↔PC (not proposed here), that is
  the moment to revisit identity, with eyes open.

### 10.4 Things not to build

- No media/blob transit beyond the capped catalogue snapshot (§5).
- No hub-side business logic (matching, status resolution, message
  composition) — dumb mailbox, smart endpoints.
- No public-internet listener, no port-forwarding, no Funnel — tailnet only.
- No second account system: device pairing *is* the account system.
- No replacing Gmail/folder/direct paths — fallback is a feature (§9).

---

## 11. Open questions for Utkarsh

1. Android VPN slot: is anything (ZeroTier or other) currently the phone's
   always-on VPN? This can flip §3.2.
2. How often is the office PC actually off when phone requests/sends matter?
   If "rarely", phase 2 can wait indefinitely and phase 1 alone may suffice.
3. Catalogue-on-hub (phase 3): is phone offline search without the PC worth
   putting catalogue metadata on the VPS, or keep it direct-only?
4. E2E payload encryption (phase 4): worth the key-management overhead given
   it is his own VPS, or is TLS + tailnet-only + retention enough?
5. Non-commercial terms of Tailscale Personal / ZeroTier Personal vs how AV
   Courier is used day-to-day — confirm, or budget the small paid tier.
