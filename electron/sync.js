// Request status shared between computers. Each computer records what it did
// ("replied", "copy queued", "delivered", "closed") and reads what the others did,
// so a request handled on one shows as handled on the others. Only request status
// travels: queues, drives and the catalogue stay on their own computer.
//
// Where the records live:
// - GmailBackend: a label ("AV Courier sync") in the Gmail account the app already
//   uses for requests. Records are saved straight into the label with IMAP, never
//   sent, already read, and never in the inbox. Nothing else to set up.
// - FolderBackend: any folder both computers sync (Google Drive for desktop,
//   OneDrive, a network share).
// Either way each computer writes only its own records, so they never collide.
//
// No-silent-loss / security hardening:
// - Identity is scored, not just prefix-matched: email Message-ID, sender, subject,
//   chat, opening words and time all count, and an update that matches two local
//   requests about equally well is held as ambiguous (info().ambiguous,
//   resolveAmbiguous) instead of being applied to whichever came first.
// - Ordering does not trust wall clocks: every event carries a per-request revision
//   and a Lamport clock value; receiving an event advances the local clock, so a
//   change made after seeing another always orders after it even if that computer's
//   clock is hours wrong. Concurrent changes tie-break deterministically by origin.
// - Every incoming event is schema-validated and size-capped; invalid lines are
//   counted (info().rejected), never applied and never kept pending forever.
// - Writes are chunked, reads are capped (a huge or hostile sync file/label cannot
//   exhaust memory), state is pruned to bounded sizes, and compaction preserves
//   lines it cannot parse instead of deleting them.
// - publishSnapshot()/initialBackfill() publish the current status of requests
//   handled before sync was switched on, so a newly joined computer catches up.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KEEP_DAYS = 30;
const MATCH_WINDOW = 20 * 60000; // the same WhatsApp message, caught on two computers
const PENDING_DAYS = 3;          // how long to wait for a request this computer has not seen yet
const STATUSES = new Set(['new', 'maybe', 'todo', 'waiting', 'attention', 'copying', 'copied', 'replied', 'delivered', 'closed', 'dismissed', 'done']);
const LIMITS = Object.freeze({
  maxLineBytes: 16384,
  maxEventsPerFile: 10000,
  maxFileBytes: 10 * 1024 * 1024,     // one computer's folder file read per poll (tail)
  maxRecordBytes: 512 * 1024,         // one Gmail sync message
  maxMessages: 1000,                  // Gmail sync messages considered per poll (newest)
  maxCacheBytes: 16 * 1024 * 1024,
  chunkBytes: 128 * 1024,             // one append / one Gmail message
  maxPending: 1000,
  maxApplied: 5000,
  maxSeen: 10000,
  maxNoteChars: 1000,
});

const norm = (s) => String(s || '').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// What identifies a request on every computer: an email's Message-ID is the same
// everywhere; otherwise sender/chat, subject, opening words and time together.
function keyOf(r) {
  const id = String(r.externalId || '');
  const text = norm(r.text);
  const chat = norm(r.from?.chat || r.from?.name);
  const sender = norm(r.from?.address || (r.channel === 'email' ? '' : chat));
  const subject = norm(r.subject).slice(0, 120);
  return {
    v: 2,
    channel: r.channel,
    messageId: r.channel === 'email' && id && !/^(uid[-:]|phone:|manual:)/.test(id) ? id.slice(0, 300) : '',
    chat: chat.slice(0, 160),
    sender: sender.slice(0, 200),
    subject,
    head: text.slice(0, 120),
    // Digest of the opening: two computers that joined different follow-ups still
    // share the start, so this is over the head, not the whole text.
    digest: sha(`${r.channel}|${chat}|${subject}|${text.slice(0, 200)}`).slice(0, 32),
    len: text.length,
    at: r.receivedAt || 0,
  };
}

// Score how well a sync key matches a local request. 0 = not the same request.
// Exact Message-ID is decisive; fuzzy matches need several signals to agree.
function matchScore(k, r) {
  if (!k || !r || k.channel !== r.channel) return 0;
  const o = keyOf(r);
  if (k.messageId && o.messageId) return k.messageId === o.messageId ? 100 : 0;
  if (!k.chat || k.chat !== o.chat) return 0;
  // Email: a different sender address is a different request, whatever the words.
  if (k.channel === 'email' && k.sender && o.sender && k.sender !== o.sender) return 0;
  const n = Math.min((k.head || '').length, o.head.length);
  if (n < 8 || k.head.slice(0, n) !== o.head.slice(0, n)) return 0;
  const dt = Math.abs((k.at || 0) - o.at);
  const subjectSame = !!(k.subject && o.subject && k.subject === o.subject);
  if (k.channel === 'email' && k.subject && o.subject && !subjectSame && n < 40) return 0;
  // Short openings ("ok bhai", "please send") are common: they need a close time
  // or the same subject before they identify anything.
  if (n < 20 && dt >= 2 * 60000 && !subjectSame) return 0;
  const window = k.channel === 'email' && subjectSame && k.sender && k.sender === o.sender
    ? 2 * 86400000 : MATCH_WINDOW;
  if (dt >= window) return 0;
  let score = 40 + Math.min(30, n);                    // shared opening words
  if (subjectSame) score += 15;
  if (k.sender && k.sender === o.sender) score += 10;
  if (k.digest && k.digest === o.digest) score += 15;
  if (dt < 60000) score += 10; else if (dt < 5 * 60000) score += 5;
  if (k.messageId || o.messageId) score -= 10;         // one side lacks the strong id
  return Math.min(99, score);
}

const MATCH_THRESHOLD = 55;
function sameRequest(k, r) { return matchScore(k, r) >= MATCH_THRESHOLD; }

// All plausible local matches, best first. Ambiguous when the runner-up is also
// plausible and close: applying to the wrong one is silent corruption, so the
// caller holds the event instead.
function matchCandidates(k, requests) {
  const scored = (requests || [])
    .map((r) => ({ request: r, score: matchScore(k, r) }))
    .filter((x) => x.score >= MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score);
  const ambiguous = scored.length > 1 && scored[0].score < 100 && scored[0].score - scored[1].score < 15;
  return { candidates: scored, ambiguous, best: ambiguous ? null : scored[0]?.request || null };
}

// ---------------------------------------------------------------- event schema
function validateEvent(e, now = Date.now()) {
  const bad = (why) => ({ ok: false, why });
  if (!e || typeof e !== 'object' || Array.isArray(e)) return bad('not an object');
  if (typeof e.id !== 'string' || !/^[\w:.-]{1,80}$/.test(e.id)) return bad('bad id');
  if (!Number.isFinite(e.at) || e.at < 0 || e.at > now + 2 * 86400000) return bad('bad time');
  if (!STATUSES.has(e.status)) return bad('bad status');
  if (e.kind != null && !['status', 'snapshot'].includes(e.kind)) return bad('bad kind');
  const k = e.key;
  if (!k || typeof k !== 'object' || Array.isArray(k)) return bad('bad key');
  if (!['whatsapp', 'email', 'manual'].includes(k.channel)) return bad('bad channel');
  for (const f of ['messageId', 'chat', 'sender', 'subject', 'head', 'digest']) {
    if (k[f] != null && (typeof k[f] !== 'string' || k[f].length > 400)) return bad(`bad key.${f}`);
  }
  if (!k.messageId && !(k.chat && (k.head || '').length >= 8)) return bad('key identifies nothing');
  if (k.at != null && (!Number.isFinite(k.at) || k.at < 0 || k.at > now + 2 * 86400000)) return bad('bad key time');
  const int = (v) => (v == null ? 0 : Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : null);
  const lamport = int(e.lamport);
  const rev = int(e.rev);
  if (lamport === null || rev === null) return bad('bad revision');
  return {
    ok: true,
    event: {
      id: e.id,
      at: Math.floor(e.at),
      machine: String(e.machine || 'another computer').replace(/[\r\n]/g, ' ').slice(0, 80),
      origin: typeof e.origin === 'string' ? e.origin.slice(0, 64) : '',
      kind: e.kind || 'status',
      lamport, rev,
      status: e.status,
      note: String(e.note || `Marked ${e.status}`).replace(/\s+/g, ' ').slice(0, LIMITS.maxNoteChars),
      key: {
        v: 2, channel: k.channel, messageId: k.messageId || '', chat: k.chat || '',
        sender: k.sender || '', subject: k.subject || '', head: k.head || '',
        digest: k.digest || '', len: Number.isFinite(k.len) ? k.len : 0, at: k.at || 0,
      },
    },
  };
}

// Parse JSONL with caps. Invalid lines are counted, not silently swallowed.
function parseEvents(text, now = Date.now()) {
  const events = [];
  let invalid = 0;
  let truncated = false;
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    if (events.length >= LIMITS.maxEventsPerFile) { truncated = true; break; }
    if (Buffer.byteLength(line) > LIMITS.maxLineBytes) { invalid++; continue; }
    let raw;
    try { raw = JSON.parse(line); } catch { invalid++; continue; }
    const v = validateEvent(raw, now);
    if (v.ok) events.push(v.event); else invalid++;
  }
  return { events, invalid, truncated };
}
const parseLines = (text) => parseEvents(text).events;

// Split JSONL text into chunks on line boundaries, each at most maxBytes.
function chunkLines(text, maxBytes = LIMITS.chunkBytes) {
  const chunks = [];
  let cur = '';
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    const piece = line + '\n';
    if (Buffer.byteLength(piece) > maxBytes) throw new Error('One sync record is too large to write');
    if (cur && Buffer.byteLength(cur) + Buffer.byteLength(piece) > maxBytes) { chunks.push(cur); cur = ''; }
    cur += piece;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

const safeFileName = (name) => {
  const base = path.basename(String(name || ''));
  if (base !== String(name || '') || !/^[\w.-]+\.jsonl$/.test(base) || base.includes('..')) throw new Error(`Bad sync file name: ${name}`);
  return base;
};

// ---------------------------------------------------------------- shared folder
class FolderBackend {
  constructor(dir, opts = {}) { this.dir = dir; this.opts = { ...LIMITS, ...opts }; } // dir(): the folder, '' when not set
  ready() { return !!this.dir(); }
  where() { return this.dir(); }

  async _d() { const d = this.dir(); await fs.promises.mkdir(d, { recursive: true }); return d; }

  async append(name, text) {
    const p = path.join(await this._d(), safeFileName(name));
    const fh = await fs.promises.open(p, 'a');
    try {
      for (const chunk of chunkLines(text, this.opts.chunkBytes)) await fh.write(chunk);
      await fh.sync().catch(() => {}); // best effort: some shares refuse fsync
    } finally { await fh.close(); }
  }

  async readAll() {
    const d = await this._d();
    const out = [];
    for (const f of await fs.promises.readdir(d)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(d, f);
      try {
        const st = await fs.promises.lstat(p);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (st.size <= this.opts.maxFileBytes) {
          out.push({ name: f, text: await fs.promises.readFile(p, 'utf8'), bytes: st.size });
        } else {
          // Read the tail (newest records) and say so, rather than loading it all.
          const fh = await fs.promises.open(p, 'r');
          try {
            const buf = Buffer.alloc(this.opts.maxFileBytes);
            await fh.read(buf, 0, buf.length, st.size - buf.length);
            const text = buf.toString('utf8');
            out.push({ name: f, text: text.slice(text.indexOf('\n') + 1), bytes: st.size, truncated: true });
          } finally { await fh.close(); }
        }
      } catch { /* still syncing */ }
    }
    return out;
  }

  async compact(name, cutoff) {
    const p = path.join(await this._d(), safeFileName(name));
    let text;
    try {
      const st = await fs.promises.stat(p);
      if (st.size > this.opts.maxFileBytes * 4) return; // leave a huge file alone rather than rewrite it blind
      text = await fs.promises.readFile(p, 'utf8');
    } catch { return; }
    const keep = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e = null;
      try { e = JSON.parse(line); } catch { /* preserved below */ }
      // Lines we cannot parse may be a half-synced write: keep them (bounded)
      // instead of deleting what might be the only copy.
      if (!e || !Number.isFinite(e.at)) { if (line.length <= LIMITS.maxLineBytes) keep.push(line); continue; }
      if (e.at >= cutoff) keep.push(line);
    }
    const tmp = `${p}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fh = await fs.promises.open(tmp, 'w');
    try { await fh.write(keep.length ? keep.join('\n') + '\n' : ''); await fh.sync().catch(() => {}); }
    finally { await fh.close(); }
    await fs.promises.rename(tmp, p);
  }
}

// ---------------------------------------------------------------- Gmail label
const b64lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
const headerSafe = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

function parseRecord(source, maxBytes = LIMITS.maxRecordBytes) {
  if (source && source.length > maxBytes * 2) return null; // base64 inflates by ~4/3
  const raw = Buffer.isBuffer(source) ? source.toString('latin1') : String(source || '');
  const split = raw.indexOf('\r\n\r\n') >= 0 ? raw.indexOf('\r\n\r\n') : raw.indexOf('\n\n');
  if (split < 0) return null;
  const head = raw.slice(0, split);
  const name = /^X-AVC-File:\s*(.+)$/im.exec(head)?.[1]?.trim();
  if (!name || !/^[\w.-]+\.jsonl$/.test(name) || name.includes('..')) return null;
  const chunk = /^X-AVC-Chunk:\s*([\w-]+):(\d+)\/(\d+)$/im.exec(head);
  const body = raw.slice(split).trim();
  let text;
  if (/^Content-Transfer-Encoding:\s*base64/im.test(head)) {
    const compact = body.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]*$/.test(compact)) return null;
    text = Buffer.from(compact, 'base64').toString('utf8');
  } else {
    text = Buffer.from(body, 'latin1').toString('utf8');
  }
  if (Buffer.byteLength(text) > maxBytes) return null;
  return { name, text, chunk: chunk ? { batch: chunk[1], index: +chunk[2], count: +chunk[3] } : null };
}

class GmailBackend {
  constructor({ config, auth, isReady, mailbox = 'AV Courier sync', connect, ...opts }) {
    this.config = config;
    this.auth = auth;
    this.isReady = isReady;
    this.mailbox = mailbox;
    this.opts = { ...LIMITS, ...opts };
    this.connect = connect || ((cfg) => {
      const { ImapFlow } = require('imapflow');
      return new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: require('./mail').imapAuth(cfg), logger: false });
    });
    this.cache = new Map(); // uid -> { name, text }
    this.cacheBytes = 0;
    this.uidValidity = null;
    this.created = false;
    this.truncated = false;
  }

  ready() { if (this.isReady) return this.isReady(); const c = this.config(); return !!(c.user && c.pass); }
  where() { return `Gmail label “${this.mailbox}” in ${this.config().user}`; }

  async _session(fn) {
    const cfg = { ...this.config(), ...(this.auth ? await this.auth() : {}) };
    let client;
    try {
      client = this.connect(cfg);
      await client.connect();
    } catch (e) {
      throw require('./mail').imapError(e);
    }
    try {
      if (!this.created) {
        try { await client.mailboxCreate(this.mailbox); } catch (e) { if (!/exist/i.test(`${e.message} ${e.responseText || ''} ${e.serverResponseCode || ''}`)) throw e; }
        this.created = true;
      }
      return await fn(client);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  // Records are saved into the label, already read: never sent to anyone.
  // Large batches become several chunk messages, each within the size cap.
  async append(name, text) {
    const user = headerSafe(this.config().user);
    const file = safeFileName(name);
    const chunks = chunkLines(text, this.opts.chunkBytes);
    const batch = crypto.randomBytes(6).toString('hex');
    await this._session(async (c) => {
      for (let i = 0; i < chunks.length; i++) {
        const raw = [
          `From: AV Courier <${user}>`, `To: ${user}`, `Subject: AV Courier sync: ${file}`, `X-AVC-File: ${file}`,
          `X-AVC-Chunk: ${batch}:${i + 1}/${chunks.length}`,
          `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomBytes(12).toString('hex')}@avcourier>`,
          'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(chunks[i]),
        ].join('\r\n');
        await c.append(this.mailbox, raw, ['\\Seen']);
      }
    });
  }

  _cacheSet(uid, rec) {
    const old = this.cache.get(uid);
    if (old) this.cacheBytes -= Buffer.byteLength(old.text || '');
    this.cache.set(uid, rec);
    this.cacheBytes += Buffer.byteLength(rec.text || '');
    while (this.cacheBytes > this.opts.maxCacheBytes && this.cache.size > 1) {
      const [oldUid, oldRec] = this.cache.entries().next().value;
      this.cacheBytes -= Buffer.byteLength(oldRec.text || '');
      this.cache.delete(oldUid);
      this.truncated = true;
    }
  }

  async readAll() {
    return this._session(async (c) => {
      const lock = await c.getMailboxLock(this.mailbox);
      try {
        const validity = String(c.mailbox?.uidValidity ?? '');
        if (validity !== this.uidValidity) { this.cache.clear(); this.cacheBytes = 0; this.uidValidity = validity; }
        let uids = ((await c.search({ all: true }, { uid: true })) || [])
          .filter((u) => Number.isInteger(u) && u > 0).sort((a, b) => a - b);
        this.truncated = uids.length > this.opts.maxMessages;
        if (this.truncated) uids = uids.slice(-this.opts.maxMessages); // newest records win
        const live = new Set(uids);
        for (const u of [...this.cache.keys()]) {
          if (!live.has(u)) { this.cacheBytes -= Buffer.byteLength(this.cache.get(u).text || ''); this.cache.delete(u); }
        }
        const fresh = uids.filter((u) => !this.cache.has(u));
        for (let i = 0; i < fresh.length; i += 100) {
          for await (const m of c.fetch(fresh.slice(i, i + 100), { uid: true, source: true }, { uid: true })) {
            this._cacheSet(m.uid, parseRecord(m.source, this.opts.maxRecordBytes) || { name: '', text: '' });
          }
        }
        const files = new Map();
        for (const [, r] of [...this.cache.entries()].sort((a, b) => a[0] - b[0])) {
          if (r.name) files.set(r.name, (files.get(r.name) || '') + r.text);
        }
        return [...files].map(([name, text]) => ({ name, text, truncated: this.truncated }));
      } finally {
        lock.release();
      }
    });
  }

  // This computer's records older than a month go to the Gmail bin. The header
  // must match exactly — a substring match could bin another computer's records.
  async compact(name, cutoff) {
    const file = safeFileName(name);
    await this._session(async (c) => {
      const lock = await c.getMailboxLock(this.mailbox);
      try {
        const old = ((await c.search({ before: new Date(cutoff) }, { uid: true })) || [])
          .filter((u) => Number.isInteger(u) && u > 0);
        if (!old.length) return;
        const mine = [];
        for (let i = 0; i < old.length; i += 200) {
          for await (const m of c.fetch(old.slice(i, i + 200), { uid: true, headers: ['x-avc-file'] }, { uid: true })) {
            const head = String(m.headers || '');
            const value = /^X-AVC-File:\s*(.+)$/im.exec(head)?.[1]?.trim();
            if (value === file) mine.push(m.uid);
          }
        }
        if (!mine.length) return;
        const trash = (await c.list()).find((b) => b.specialUse === '\\Trash');
        for (let i = 0; i < mine.length; i += 200) {
          const batch = mine.slice(i, i + 200);
          if (trash) await c.messageMove(batch, trash.path, { uid: true });
          else await c.messageDelete(batch, { uid: true });
        }
      } finally {
        lock.release();
      }
    });
  }
}

// Google Drive for desktop's "My Drive" folder, if it is on this computer.
function findGoogleDrive() {
  const home = os.homedir();
  const out = [];
  if (process.platform === 'win32') {
    for (const l of 'GHIJKLMNOPQRSTUVWXYZ') out.push(`${l}:\\My Drive`);
    out.push(path.join(home, 'Google Drive', 'My Drive'), path.join(home, 'My Drive'), path.join(home, 'Google Drive'));
  } else {
    const cloud = path.join(home, 'Library', 'CloudStorage');
    try { for (const d of fs.readdirSync(cloud)) if (d.startsWith('GoogleDrive-')) out.push(path.join(cloud, d, 'My Drive')); } catch { /* no Drive */ }
    out.push(path.join(home, 'Google Drive', 'My Drive'), path.join(home, 'Google Drive'));
  }
  const found = out.find((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
  return found ? path.join(found, 'AV Courier sync') : '';
}

// Ordering tuple: Lamport clock first (causality, clock-skew-proof), then the
// per-request revision, then origin for a deterministic concurrent tie-break,
// then wall time only as a last resort for legacy events.
const orderOf = (e) => [e.lamport || 0, e.rev || 0, e.origin || e.machine || '', e.at || 0];
function compareOrder(a, b) {
  const x = orderOf(a);
  const y = orderOf(b);
  for (let i = 0; i < x.length; i++) {
    if (x[i] < y[i]) return -1;
    if (x[i] > y[i]) return 1;
  }
  return 0;
}

// ---------------------------------------------------------------- the sync itself
class RequestSync {
  constructor({ backend, machine, getRequests, onApplied, store, log, now = Date.now }) {
    Object.assign(this, { backend, machine, getRequests, onApplied, store, log: log || (() => {}), now });
    let s = {};
    try { s = store?.load() || {}; } catch { s = {}; }
    if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
    this.me = typeof s.me === 'string' && /^[\w-]{1,64}$/.test(s.me) ? s.me : crypto.randomBytes(3).toString('hex');
    this.seen = s.seen && typeof s.seen === 'object' && !Array.isArray(s.seen) ? s.seen : {};
    this.seenRev = s.seenRev && typeof s.seenRev === 'object' ? s.seenRev : {};
    this.appliedOrder = s.appliedOrder && typeof s.appliedOrder === 'object' ? s.appliedOrder : {};
    this.clock = Number.isInteger(s.clock) && s.clock >= 0 ? s.clock : 0; // Lamport clock
    this.applied = new Set(Array.isArray(s.applied) ? s.applied.filter((x) => typeof x === 'string').slice(-LIMITS.maxApplied) : []);
    this.pending = (Array.isArray(s.pending) ? s.pending : [])
      .map((e) => validateEvent(e, this.now())).filter((v) => v.ok).map((v) => v.event).slice(-LIMITS.maxPending);
    this.outbox = (Array.isArray(s.outbox) ? s.outbox : [])
      .map((e) => validateEvent(e, this.now())).filter((v) => v.ok).map((v) => v.event);
    this.publishedSnapshots = new Set(Array.isArray(s.publishedSnapshots) ? s.publishedSnapshots.slice(-LIMITS.maxApplied) : []);
    this.rejected = Number.isInteger(s.rejected) ? s.rejected : 0;
    this.droppedPending = Number.isInteger(s.droppedPending) ? s.droppedPending : 0;
    this.ambiguous = []; // [{ eventId, status, machine, candidates: [{id, score}] }] from the last poll
    this.warnings = [];
    this.lastPoll = 0;
    this.lastError = '';
    this.others = [];
    this.timer = null;
    this.compacted = false;
    this.writing = Promise.resolve();
    this.polling = null;
  }

  _prune() {
    while (this.applied.size > LIMITS.maxApplied) this.applied.delete(this.applied.values().next().value);
    while (this.publishedSnapshots.size > LIMITS.maxApplied) this.publishedSnapshots.delete(this.publishedSnapshots.values().next().value);
    const seenIds = Object.keys(this.seen);
    if (seenIds.length > LIMITS.maxSeen) {
      const live = new Set((this.getRequests() || []).map((r) => r.id));
      for (const id of seenIds) {
        if (Object.keys(this.seen).length <= LIMITS.maxSeen) break;
        if (!live.has(id)) { delete this.seen[id]; delete this.seenRev[id]; delete this.appliedOrder[id]; }
      }
    }
    if (this.pending.length > LIMITS.maxPending) {
      const dropped = this.pending.length - LIMITS.maxPending;
      this.pending = this.pending.slice(-LIMITS.maxPending);
      this.droppedPending += dropped;
      this.log(`Sync: ${dropped} waiting update(s) were dropped because too many were waiting for requests this computer has not seen`);
    }
  }

  _save() {
    this._prune();
    this.store?.save({
      v: 2, me: this.me, clock: this.clock, seen: this.seen, seenRev: this.seenRev,
      appliedOrder: this.appliedOrder, applied: [...this.applied],
      pending: this.pending, outbox: this.outbox,
      publishedSnapshots: [...this.publishedSnapshots],
      rejected: this.rejected, droppedPending: this.droppedPending,
    });
  }

  _file() {
    const name = String(this.machine() || os.hostname()).replace(/[^\w.-]+/g, '_').slice(0, 40);
    return `${name}-${this.me}.jsonl`;
  }

  _ready() { const b = this.backend(); return b && b.ready() ? b : null; }

  _event(r, kind = 'status', id) {
    this.clock += 1;
    this.seenRev[r.id] = (this.seenRev[r.id] || 0) + 1;
    const last = (r.history || []).at(-1);
    const e = {
      id: id || crypto.randomBytes(8).toString('hex'),
      at: this.now(), machine: String(this.machine() || '').slice(0, 80), origin: this.me,
      kind, lamport: this.clock, rev: this.seenRev[r.id],
      key: keyOf(r), status: r.status,
      note: String(last?.text || `Marked ${r.status}`).slice(0, LIMITS.maxNoteChars),
    };
    this.appliedOrder[r.id] = { lamport: e.lamport, rev: e.rev, origin: e.origin, at: e.at };
    return e;
  }

  // Call after any change to the requests: records status changes made here.
  noteChanges() {
    let added = 0;
    for (const r of this.getRequests()) {
      if (!r || !r.id || !STATUSES.has(r.status)) continue;
      const before = this.seen[r.id];
      if (before === undefined) { this.seen[r.id] = r.status; continue; } // just arrived: "new" is not news
      if (before === r.status) continue;
      this.seen[r.id] = r.status;
      r.statusAt = this.now();
      this.outbox.push(this._event(r));
      added++;
    }
    if (!added) return 0;
    this._save();
    this.flush();
    return added;
  }

  // Initial backfill: publish the current status of requests handled before sync
  // was on (or before this computer joined), so the others can catch up. IDs are
  // deterministic, so re-running publishes nothing twice. Snapshots never
  // overwrite a different handled status on the receiving computer (see _apply).
  publishSnapshot({ includeNew = false } = {}) {
    let added = 0;
    for (const r of this.getRequests()) {
      if (!r || !r.id || !STATUSES.has(r.status)) continue;
      if (!includeNew && ['new', 'maybe'].includes(r.status)) continue;
      this.seen[r.id] = r.status;
      const key = keyOf(r);
      const id = `snap-${sha(`${this.me}|${key.messageId || key.digest}|${r.status}|${r.statusAt || r.receivedAt || 0}`).slice(0, 24)}`;
      if (this.publishedSnapshots.has(id) || this.outbox.some((e) => e.id === id)) continue;
      this.publishedSnapshots.add(id);
      this.outbox.push(this._event(r, 'snapshot', id));
      added++;
    }
    if (added) { this._save(); this.flush(); }
    return added;
  }

  async initialBackfill() {
    const published = this.publishSnapshot();
    await this.flush();
    const changed = await this.poll({ backfill: true });
    return { published, changed };
  }

  // Writes waiting updates; one write at a time, in bounded chunks. A chunk that
  // was written is removed even if a later chunk fails (kept for later offline).
  flush() {
    this.writing = this.writing.then(async () => {
      const b = this._ready();
      if (!b || !this.outbox.length) return;
      const batch = [...this.outbox];
      const lines = batch.map((e) => JSON.stringify(e));
      let done = 0;
      try {
        let chunk = [];
        let bytes = 0;
        const writeChunk = async () => {
          if (!chunk.length) return;
          await b.append(this._file(), chunk.join('\n') + '\n');
          done += chunk.length;
          chunk = []; bytes = 0;
        };
        for (const line of lines) {
          if (chunk.length && bytes + line.length > LIMITS.chunkBytes) await writeChunk();
          chunk.push(line);
          bytes += line.length + 1;
        }
        await writeChunk();
        this.lastError = '';
      } catch (e) {
        this.lastError = e.message;
      } finally {
        if (done) {
          const written = new Set(batch.slice(0, done));
          this.outbox = this.outbox.filter((e) => !written.has(e));
          this._save();
        }
      }
    });
    return this.writing;
  }

  poll(opts = {}) {
    if (!this.polling) this.polling = this._poll(opts).finally(() => { this.polling = null; });
    return this.polling;
  }

  // Apply one validated event to a chosen local request. Returns true when the
  // request visibly changed (status or history).
  _apply(e, r) {
    this.clock = Math.max(this.clock, e.lamport || 0);
    this.applied.add(e.id);
    const prev = this.appliedOrder[r.id];
    const newer = !prev || compareOrder(e, prev) > 0;
    // A backfill snapshot only fills in unhandled requests; it never undoes a
    // different handled status, however it orders.
    const snapshotBlocked = e.kind === 'snapshot'
      && !['new', 'maybe'].includes(r.status) && r.status !== e.status;
    if (e.kind === 'snapshot' && r.status === e.status) {
      this.seen[r.id] = r.status;
      return false; // already in that state: no duplicate history
    }
    r.history = r.history || [];
    const stale = !newer || snapshotBlocked;
    r.history.push({
      at: e.at,
      text: `${e.note} — on ${e.machine}${stale ? ' (kept the newer status here)' : ''}`,
      syncId: e.id,
    });
    if (!stale) {
      r.status = e.status;
      r.statusAt = e.at;
      this.appliedOrder[r.id] = { lamport: e.lamport || 0, rev: e.rev || 0, origin: e.origin || e.machine, at: e.at };
    }
    this.seen[r.id] = r.status;
    return true;
  }

  // A human picked which request an ambiguous update belongs to.
  resolveAmbiguous(eventId, requestId) {
    const i = this.pending.findIndex((e) => e.id === eventId);
    const r = (this.getRequests() || []).find((x) => x.id === requestId);
    if (i < 0 || !r) return false;
    const [e] = this.pending.splice(i, 1);
    this.ambiguous = this.ambiguous.filter((a) => a.eventId !== eventId);
    const changed = this._apply(e, r);
    this._save();
    if (changed) this.onApplied?.();
    return true;
  }

  async _poll({ backfill = false, keepDays } = {}) {
    const b = this._ready();
    if (!b) return 0;
    await this.flush();
    const mine = this._file();
    const days = keepDays || (backfill ? KEEP_DAYS * 3 : KEEP_DAYS);
    const cutoff = this.now() - days * 86400000;
    let files;
    try {
      if (!this.compacted) { await b.compact(mine, this.now() - KEEP_DAYS * 86400000); this.compacted = true; }
      files = await b.readAll();
      this.lastError = '';
    } catch (e) {
      this.lastError = e.message;
      return 0;
    }
    const events = [];
    const others = new Set();
    this.warnings = [];
    for (const f of files) {
      if (f.truncated) this.warnings.push(`Sync records from ${f.name} were too many to read in full; the newest were used`);
      if (f.name === mine) continue;
      const { events: parsed, invalid, truncated } = parseEvents(f.text, this.now());
      if (invalid) this.rejected += invalid;
      if (truncated) this.warnings.push(`Sync file ${f.name} has more records than one poll reads`);
      for (const e of parsed) {
        others.add(e.machine);
        if (e.at >= cutoff && !this.applied.has(e.id)) events.push(e);
      }
    }
    this.others = [...others];
    this.lastPoll = this.now();

    const keep = this.now() - PENDING_DAYS * 86400000;
    const ambiguousIds = new Set(this.ambiguous.map((a) => a.eventId));
    const byId = new Map();
    // Ambiguous updates wait for a human, not for the pending expiry.
    for (const e of [...this.pending.filter((p) => (backfill || p.at >= keep || ambiguousIds.has(p.id)) && !this.applied.has(p.id)), ...events]) byId.set(e.id, e);
    // Causal order, not wall-clock order: a skewed clock cannot jump the queue.
    const todo = [...byId.values()].sort(compareOrder);
    this.pending = [];
    this.ambiguous = [];
    const from = new Set();
    let changed = 0;
    const reqs = this.getRequests();
    for (const e of todo) {
      const { candidates, ambiguous, best } = matchCandidates(e.key, reqs);
      if (!best) {
        this.pending.push(e);
        if (ambiguous) {
          this.ambiguous.push({
            eventId: e.id, status: e.status, machine: e.machine, note: e.note, at: e.at,
            candidates: candidates.map((c) => ({ id: c.request.id, score: c.score })),
          });
        }
        continue;
      }
      if (this._apply(e, best)) { from.add(e.machine); changed++; }
    }
    if (this.ambiguous.length) {
      this.log(`${this.ambiguous.length} sync update(s) match more than one request and were held for you to choose`);
    }
    this._save();
    if (changed) {
      this.log(`${changed} request update${changed > 1 ? 's' : ''} from ${[...from].join(', ')}`);
      this.onApplied?.();
    }
    return changed;
  }

  start(everyMs = 60000) {
    this.stop();
    this.poll();
    this.timer = setInterval(() => this.poll(), everyMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  info() {
    const b = this.backend();
    return {
      where: b ? b.where() : '', ready: !!b?.ready(), machine: this.machine(), file: this._file(),
      lastPoll: this.lastPoll, error: this.lastError, others: this.others,
      waiting: this.pending.length, unsent: this.outbox.length,
      ambiguous: this.ambiguous, rejected: this.rejected,
      droppedPending: this.droppedPending, warnings: this.warnings, clock: this.clock,
    };
  }
}

module.exports = {
  RequestSync, FolderBackend, GmailBackend, keyOf, sameRequest, matchScore, matchCandidates,
  validateEvent, parseEvents, chunkLines, compareOrder, findGoogleDrive, parseRecord,
  SYNC_LIMITS: LIMITS, SYNC_STATUSES: [...STATUSES],
};
