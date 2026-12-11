// Phone remote: a small HTTP server on the local network for the AV Courier
// Android app. Every route except /pair needs a per-phone token; a phone gets
// its token once, by typing (or scanning) the one-time code shown on the PC.
// Calls go through the same `api` object the window uses (see main.js), but
// only after per-method argument validation/allowlisting below: a paired
// phone token must not become arbitrary PC control.
//
// Phone sends are a persistent, idempotent outbox: each message id is claimed
// by exactly one phone (lease), never broadcast to all of them. Replays carry
// the same id so the phone can deduplicate. A claimed message with no
// acknowledgement becomes 'ambiguous' (it may have been sent) and is never
// handed to another phone automatically. Only a 'phone-reply' acknowledgement
// proves sending; 'phone-opened'/'phone-tap-to-send' stay pending.
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { rowLine, statusForRoute, cleanRecipient } = require('./notifier');

// What a paired phone may call on `api`. Everything else (settings, secrets,
// file pickers, opening paths on the PC) stays on the PC.
const PHONE_CALLS = new Set([
  'search', 'reanalyse', 'setRequest', 'recipientFor', 'locatedMessage', 'notFoundMessage', 'replyToRequest',
  'addJob', 'pause', 'resume', 'skip', 'holdJob', 'cancelJob', 'retryJob', 'moveJob', 'notifyJob',
  'previewJobMessage', 'scanTape', 'rescanDrives', 'addManualRequest', 'phoneRequest', 'dismissRequests', 'ignoreSenders',
  'draftChecklist', 'itemFromRow', 'saveChecklist', 'setChecklist', 'pickCandidate', 'approveChecklist', 'addChecklistItem', 'checklistItem', 'checklistMessage', 'completeRequest', 'findOnDrives',
  'pendingSends', 'markSendSent', 'retrySend',
]);

// Protocol v2 (android Protocol.kt): the PC announces X-AVC-Protocol: 2 on
// every response and a `protocol` field in /pair and /api/state; phones send
// X-AVC-Protocol / X-AVC-Protocol-Min headers (and body fields). A phone
// whose minimum is newer than this PC is refused with 426 instead of being
// half-understood; a phone announcing nothing is a v1 phone and still works
// (legacy direct 'send' payloads, no claim step).
const PROTOCOL = 2;
const PROTOCOL_MIN = 1;
const CODE_TTL = 10 * 60000;
const CODE_TRIES = 5;
// Calls carry at most a spreadsheet the phone could not read (10 MB, base64).
const MAX_BODY = 16 * 1024 * 1024;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

// Tailscale (and other carrier-grade NAT) addresses, 100.64.0.0/10: a private network
// that only the user's own devices join, so the phone can reach the PC off the office Wi-Fi.
function isTailscale(addr) {
  const m = /^100\.(\d+)\./.exec(String(addr || '').replace(/^::ffff:/i, ''));
  return !!m && +m[1] >= 64 && +m[1] <= 127;
}

// Private, loopback, link-local and Tailscale addresses only: the remote never answers the internet.
function isLan(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '');
  if (a === '::1' || a === '127.0.0.1' || /^127\./.test(a)) return true;
  if (/^(10\.|192\.168\.|169\.254\.)/.test(a)) return true;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  if (isTailscale(a)) return true;
  return /^(fc|fd|fe8|fe9|fea|feb)/i.test(a);
}

// Office addresses first, Tailscale last: the phone tries them in this order.
function lanAddresses() {
  const all = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && isLan(i.address))
    .map((i) => i.address);
  return [...all.filter((a) => !isTailscale(a)), ...all.filter(isTailscale)];
}

const lineFor = (m) => { try { return rowLine(m); } catch { return m.title || m.id || ''; } };

// Requests and jobs trimmed to what the phone shows.
const slimRequest = (r) => ({
  id: r.id, channel: r.channel, from: r.from, subject: r.subject, text: r.text, status: r.status,
  receivedAt: r.receivedAt, lastAt: r.lastAt, summary: r.analysis?.summary || '', score: r.analysis?.score,
  matches: (r.matches || []).slice(0, 15).map((m) => ({ ...m, line: lineFor(m) })), jobIds: r.jobIds, history: (r.history || []).slice(-8),
  pendingSendIds: r.pendingSendIds || [], sendStatus: r.sendStatus || null,
  // Without catalogue rows; the other matches by title only (pickCandidate takes their place).
  checklist: r.checklist && { ...r.checklist, items: r.checklist.items.map(({ row, candidates, ...i }) => ({ ...i, candidates: (candidates || []).map((m) => m.title) })) },
});
const slimJob = (j) => {
  const { files, log, ...rest } = j; // a job can list thousands of files
  return rest;
};
const slimQueue = (q) => ({ paused: q.paused, running: q.running, current: q.current, jobs: q.jobs.map(slimJob) });


// ------------------------------------------------------------ phone argument validation
// Every phone call is checked against a schema and rebuilt from allowlisted
// fields only. Unknown fields are dropped, wrong types/lengths refused.
const badArg = (msg) => { const e = new Error(`Bad phone call: ${msg}`); e.statusCode = 400; return e; };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function vStr(v, max, what, required = false) {
  if (v == null || v === '') { if (required) throw badArg(`${what} is required`); return undefined; }
  if (typeof v !== 'string') throw badArg(`${what} must be text`);
  if (v.length > max) throw badArg(`${what} is too long`);
  return v;
}
const vId = (v, what = 'id') => { const s = vStr(v, 80, what, true); if (!/^[A-Za-z0-9_-]+$/.test(s)) throw badArg(`${what} is not a valid id`); return s; };
const vBool = (v, what) => { if (v == null) return undefined; if (typeof v !== 'boolean') throw badArg(`${what} must be true or false`); return v; };
function vArr(v, max, what) { if (v == null) return undefined; if (!Array.isArray(v) || v.length > max) throw badArg(`${what} must be a list of at most ${max}`); return v; }
const vPaths = (v, what = 'paths') => (vArr(v, 200, what) || []).map((x) => vStr(x, 2000, what, true));
function vRecipient(v) {
  if (!isObj(v)) throw badArg('recipient must be an object');
  if (!['whatsapp', 'email', 'phone'].includes(v.channel)) throw badArg('recipient channel is not allowed');
  return cleanRecipient({ channel: v.channel, name: vStr(v.name, 300, 'recipient name') || '',
    chat: vStr(v.chat, 300, 'recipient chat'), address: vStr(v.address, 300, 'recipient address'),
    via: v.via && ['whatsapp', 'email'].includes(v.via) ? v.via : undefined,
    quote: vStr(v.quote, 1000, 'quote'),
    reply: isObj(v.reply) ? { messageId: vStr(v.reply.messageId, 300, 'reply id'), subject: vStr(v.reply.subject, 300, 'reply subject'),
      references: (vArr(v.reply.references, 20, 'references') || []).map((x) => vStr(x, 300, 'reference')) } : undefined });
}
const vRecipients = (v) => (vArr(v, 10, 'notify') || []).map(vRecipient);
function vRow(v) {
  if (!isObj(v)) throw badArg('catalogue row must be an object');
  const out = {};
  for (const k of ['title', 'event', 'place', 'date', 'kind', 'series', 'episodeNo', 'rawId', 'folder', 'id', 'drive', 'tape', 'path']) {
    const x = vStr(v[k] == null ? v[k] : String(v[k]), 500, `row ${k}`); if (x !== undefined) out[k] = x;
  }
  if (v.cells != null) out.cells = (vArr(v.cells, 30, 'row cells') || []).map((x) => String(x ?? '').slice(0, 500));
  if (v.locations != null) out.locations = (vArr(v.locations, 10, 'row locations') || []).map((l) => ({ label: vStr(l?.label, 200, 'location label') || '', value: vStr(l?.value, 500, 'location value') || '' }));
  return out;
}
function vChecklist(v) {
  if (!isObj(v)) throw badArg('checklist must be an object');
  const items = (vArr(v.items, 200, 'checklist items') || []).map((i) => {
    if (!isObj(i)) throw badArg('checklist item must be an object');
    const out = { id: i.id ? vId(i.id, 'item id') : undefined, title: vStr(i.title, 500, 'item title') || '',
      kind: ['copy', 'todo'].includes(i.kind) ? i.kind : 'copy', ask: vStr(i.ask, 1000, 'item ask') || '',
      sources: vPaths(i.sources, 'item sources'), where: vStr(i.where, 500, 'item where') || '',
      note: vStr(i.note, 1000, 'item note') || '', status: vStr(i.status, 30, 'item status') || 'draft',
      manual: !!i.manual };
    if (i.row) out.row = vRow(i.row);
    return out;
  });
  return { items, dest: vStr(v.dest, 2000, 'destination') || '', notify: vRecipients(v.notify), autoSend: !!v.autoSend };
}
function vFiles(v) {
  return (vArr(v, 5, 'files') || []).map((f) => {
    if (!isObj(f)) throw badArg('file must be an object');
    return { name: vStr(f.name, 300, 'file name', true), data: vStr(f.data, 14 * 1024 * 1024, 'file data', true) };
  });
}
const REQUEST_STATUSES = ['new', 'maybe', 'attention', 'copying', 'ready', 'replied', 'delivered', 'closed', 'dismissed'];
// Returns sanitized args, or throws (statusCode 400).
function validatePhoneCall(method, args) {
  if (!Array.isArray(args) || args.length > 6) throw badArg('args must be a short list');
  const [a, b, c, d] = args;
  switch (method) {
    case 'pause': case 'resume': case 'skip': case 'rescanDrives': case 'pendingSends': return [];
    case 'search': return [vStr(a, 500, 'search') || ''];
    case 'reanalyse': case 'recipientFor': case 'notFoundMessage': case 'checklistMessage':
    case 'draftChecklist': case 'cancelJob': case 'retryJob': case 'markSendSent':
      return [vId(a)];
    case 'locatedMessage': return [vId(a), (vArr(b, 50, 'rows') || []).map(vRow)];
    case 'setRequest': {
      if (!isObj(b) || !REQUEST_STATUSES.includes(b.status)) throw badArg('only a request status may be set from the phone');
      return [vId(a), { status: b.status }];
    }
    case 'replyToRequest': return [vId(a), vStr(b, 20000, 'message', true), c ? vRecipient(c) : undefined];
    case 'completeRequest': return [vId(a), vStr(b, 20000, 'message')];
    case 'retrySend': return [vId(a), { force: !!(isObj(b) && b.force) }];
    case 'notifyJob': return [vId(a), { force: !!(isObj(b) && b.force) }];
    case 'holdJob': return [vId(a), !!vBool(b, 'hold')];
    case 'moveJob': { const n = Number(b); if (!Number.isInteger(n) || Math.abs(n) > 100) throw badArg('move must be a small whole number'); return [vId(a), n]; }
    case 'addJob': {
      if (!isObj(a)) throw badArg('job must be an object');
      return [{ sources: vPaths(a.sources, 'sources'), dest: vStr(a.dest, 2000, 'destination', true),
        name: vStr(a.name, 300, 'job name'), notify: vRecipients(a.notify),
        requestId: a.requestId ? vId(a.requestId, 'request id') : undefined,
        itemId: a.itemId ? vId(a.itemId, 'item id') : undefined,
        message: vStr(a.message, 5000, 'message'), autoSend: vBool(a.autoSend, 'autoSend') }];
    }
    case 'previewJobMessage': {
      if (!isObj(a)) throw badArg('preview must be an object');
      return [{ name: vStr(a.name, 300, 'name'), dest: vStr(a.dest, 2000, 'destination'),
        message: vStr(a.message, 5000, 'message'), recipient: a.recipient ? vRecipient(a.recipient) : undefined }];
    }
    case 'scanTape': return [vStr(a, 2000, 'tape folder', true)];
    case 'addManualRequest': {
      if (!isObj(a)) throw badArg('request must be an object');
      const from = isObj(a.from) ? a.from : {};
      return [{ text: vStr(a.text, 20000, 'text') || '', files: vFiles(a.files),
        images: (vArr(a.images, 5, 'images') || []).map((x) => vStr(x, 8 * 1024 * 1024, 'image', true)),
        from: { channel: ['whatsapp', 'email', 'manual'].includes(from.channel) ? from.channel : 'manual',
          name: vStr(from.name, 300, 'name'), chat: vStr(from.chat, 300, 'chat'), address: vStr(from.address, 300, 'address') } }];
    }
    case 'phoneRequest': {
      if (!isObj(a)) throw badArg('request must be an object');
      const from = isObj(a.from) ? a.from : {};
      return [{ channel: a.channel === 'email' ? 'email' : 'whatsapp',
        externalId: vStr(a.externalId, 300, 'external id') || '',
        from: { name: vStr(from.name, 300, 'name'), chat: vStr(from.chat, 300, 'chat'), address: vStr(from.address, 300, 'address') },
        subject: vStr(a.subject, 500, 'subject') || '', text: vStr(a.text, 20000, 'text') || '',
        receivedAt: Number.isFinite(a.receivedAt) ? a.receivedAt : undefined, scanned: !!a.scanned, files: vFiles(a.files) }];
    }
    case 'dismissRequests': return [(Array.isArray(a) ? vArr(a, 500, 'requests') : [a]).map((x) => vId(x, 'request id'))];
    case 'ignoreSenders': return [(vArr(a, 100, 'senders') || []).map((x) => {
      if (typeof x === 'string') return vId(x, 'request id');
      if (!isObj(x)) throw badArg('sender must be an id or an object');
      const from = isObj(x.from) ? x.from : {};
      return { channel: x.channel === 'email' ? 'email' : 'whatsapp',
        from: { name: vStr(from.name, 300, 'name'), chat: vStr(from.chat, 300, 'chat'), address: vStr(from.address, 300, 'address') } };
    })];
    case 'saveChecklist': return [vId(a), vChecklist(b)];
    case 'approveChecklist': return b ? [vId(a), vChecklist(b)] : [vId(a)];
    case 'setChecklist': {
      if (!isObj(b)) throw badArg('checklist patch must be an object');
      const out = {}; if ('dest' in b) out.dest = vStr(b.dest, 2000, 'destination') || '';
      if ('autoSend' in b) out.autoSend = !!b.autoSend;
      return [vId(a), out];
    }
    case 'pickCandidate': { const k = Number(c); if (!Number.isInteger(k) || k < 0 || k > 100) throw badArg('candidate must be a small whole number'); return [vId(a), vId(b, 'item id'), k]; }
    case 'addChecklistItem': {
      if (!isObj(b)) throw badArg('item must be an object');
      return [vId(a), { title: vStr(b.title, 500, 'title'), ask: vStr(b.ask, 1000, 'ask'),
        sources: b.sources ? vPaths(b.sources, 'sources') : undefined, row: b.row ? vRow(b.row) : undefined }];
    }
    case 'checklistItem': {
      if (!['copy', 'done', 'unavailable', 'reopen', 'remove', 'link'].includes(c)) throw badArg('unknown checklist action');
      const note = Array.isArray(d) ? vPaths(d, 'linked paths') : vStr(d, 2000, 'note') || '';
      return [vId(a), vId(b, 'item id'), c, note];
    }
    case 'itemFromRow': return [vRow(a), vStr(b, 1000, 'ask') || ''];
    case 'findOnDrives': return [vId(a), b ? vId(b, 'item id') : undefined, vStr(c, 2000, 'where')];
    default: throw badArg(`not allowed from the phone: ${method}`);
  }
}
// Calls worth an audit line in Activity.
const AUDIT_CALLS = new Set(['addJob', 'replyToRequest', 'completeRequest', 'notifyJob', 'setRequest',
  'dismissRequests', 'ignoreSenders', 'markSendSent', 'retrySend', 'cancelJob', 'approveChecklist']);

class Remote extends EventEmitter {
  // store: { load() -> devices[], save(devices) }; encrypt/decrypt: string <-> base64 (safeStorage in the app).
  constructor({ api, store, encrypt, decrypt, log, now = Date.now, sendTimeoutMs = 120000,
    outboxStore, leaseMs = 90000, claimWaitMs = 15000, onSendOutcome }) {
    super();
    this.api = api;
    this.store = store;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.log = log || (() => {});
    this.now = now;
    this.sendTimeoutMs = sendTimeoutMs;
    this.server = null;
    this.port = 0;
    this.pairing = null; // { code, expiresAt, tries }
    this.clients = new Set(); // { res, device, caps:Set }
    this.outboxStore = outboxStore;
    this.leaseMs = leaseMs;
    this.claimWaitMs = claimWaitMs;
    this.onSendOutcome = onSendOutcome;
    this.outbox = new Map(); // id -> persistent send record (see sendViaPhone)
    this._waiters = new Map(); // id -> [{ resolve, reject, timer }]
    this._lastDispatchDevice = null;
    this._loadOutbox();
    this._devices = [];
    this._hashes = new Map(); // device id -> sha256(token)
    this._loaded = false;
  }

  // Loaded on first use: safeStorage only works once Electron is ready.
  _load() {
    if (this._loaded) return;
    this._loaded = true;
    this._devices = (this.store?.load() || []).filter((d) => d && d.id && d.token);
    for (const d of this._devices) {
      try { this._hashes.set(d.id, sha(this.decrypt(d.token))); } catch { /* unreadable on this account: pair again */ }
    }
  }

  _save() { this.store?.save(this._devices); }

  _loadOutbox() {
    let saved = [];
    try { saved = this.outboxStore?.load() || []; } catch { saved = []; }
    for (const r of Array.isArray(saved) ? saved : []) {
      if (!r || !r.id) continue;
      // Claimed before the app stopped, never acknowledged: it may have been
      // sent. Ambiguous forever until the phone acks or a person decides;
      // never re-handed to another phone.
      if (r.status === 'claimed') { r.status = 'ambiguous'; r.error = r.error || 'The app stopped after the phone took this message and before it confirmed: check whether it went'; }
      this.outbox.set(r.id, r);
    }
  }

  _saveOutbox() {
    if (!this.outboxStore) return;
    const all = [...this.outbox.values()];
    const pending = all.filter((r) => ['queued', 'claimed', 'ambiguous', 'opened-unconfirmed', 'tap-to-send-pending'].includes(r.status));
    const rest = all.filter((r) => !pending.includes(r))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 500);
    const keep = new Set([...pending, ...rest]);
    const rows = all.filter((r) => keep.has(r));
    this.outbox = new Map(rows.map((r) => [r.id, r]));
    try { this.outboxStore.save(JSON.parse(JSON.stringify(rows.map(({ _leaseTimer, _claimTimer, ...r }) => r)))); } catch { /* in-memory copy stands */ }
  }

  outboxSnapshot() {
    return [...this.outbox.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((r) => ({ id: r.id, status: r.status, route: r.route || null, error: r.error || null,
        to: r.to, subject: r.subject, claimedBy: r.claimedBy || null, claimedByName: r.claimedByName || null,
        attempts: (r.attempts || []).length, createdAt: r.createdAt, updatedAt: r.updatedAt }));
  }

  devices() {
    this._load();
    const online = new Set([...this.clients].map((c) => c.device.id));
    return this._devices.map(({ token, ...d }) => ({ ...d, online: online.has(d.id) }));
  }

  revoke(id) {
    this._load();
    for (const r of this.outbox.values()) {
      if (r.claimedBy === id && r.status === 'claimed') {
        r.status = 'ambiguous'; r.error = 'The phone that took this message was unpaired before confirming: check whether it went';
        r.updatedAt = this.now(); this._settleWaiters(r);
      }
    }
    this._saveOutbox();
    this._devices = this._devices.filter((d) => d.id !== id);
    this._hashes.delete(id);
    for (const c of [...this.clients]) if (c.device.id === id) { c.res.end(); this.clients.delete(c); }
    this._save();
  }

  // ------------------------------------------------------------ server
  start(port = 8765, host = '0.0.0.0') {
    if (this.server) return Promise.resolve(this.info());
    this._load();
    this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._json(res, 500, { error: e.message })));
    return new Promise((resolve, reject) => {
      this.server.once('error', (e) => { this.server = null; reject(e); });
      this.server.listen(port, host, () => {
        this.port = this.server.address().port;
        this.log(`Phone remote listening on port ${this.port}`);
        resolve(this.info());
      });
    });
  }

  stop() {
    for (const c of this.clients) c.res.end();
    this.clients.clear();
    for (const r of this.outbox.values()) { clearTimeout(r._leaseTimer); this._settleWaiters(r, true); }
    this._saveOutbox();
    const s = this.server;
    this.server = null;
    this.pairing = null;
    return new Promise((r) => (s ? s.close(() => r()) : r()));
  }

  info() {
    return { on: !!this.server, port: this.port, addresses: lanAddresses(), devices: this.devices(), pairing: this.pairing && this.now() < this.pairing.expiresAt ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt } : null };
  }

  // A fresh six-digit code, valid once for ten minutes.
  startPairing() {
    if (!this.server) throw new Error('Switch the phone remote on first');
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    this.pairing = { code, expiresAt: this.now() + CODE_TTL, tries: 0 };
    const hosts = lanAddresses();
    // What the QR code holds; the Android app reads it with its scanner.
    const url = `avcourier://pair?h=${encodeURIComponent(hosts.join(','))}&p=${this.port}&c=${code}`;
    return { code, expiresAt: this.pairing.expiresAt, addresses: hosts, port: this.port, url };
  }

  _pair(body) {
    const p = this.pairing;
    if (!p || this.now() > p.expiresAt) { this.pairing = null; return null; }
    const given = String(body.code || '').replace(/\D/g, '');
    if (given.length !== 6 || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(p.code))) {
      if (++p.tries >= CODE_TRIES) this.pairing = null; // too many guesses: show a new code
      return null;
    }
    this.pairing = null; // one-time
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id: crypto.randomBytes(6).toString('hex'), name: String(body.name || 'Phone').slice(0, 60), token: this.encrypt(token), pairedAt: this.now(), lastSeen: this.now() };
    this._devices.push(device);
    this._hashes.set(device.id, sha(token));
    this._save();
    this.log(`Phone paired: ${device.name}`);
    this.emit('devices');
    return { token, deviceId: device.id };
  }

  _auth(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    const h = sha(m[1]);
    for (const d of this._devices) {
      const k = this._hashes.get(d.id);
      if (k && crypto.timingSafeEqual(k, h)) return d;
    }
    return null;
  }

  _json(res, code, body) {
    if (res.headersSent) return res.end();
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-AVC-Protocol': String(PROTOCOL), 'X-AVC-Protocol-Min': String(PROTOCOL_MIN) });
    res.end(JSON.stringify(body ?? null));
  }

  // The phone's announced protocol (headers win, body fields as fallback).
  _phoneProtocol(req, body) {
    const num = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
    return {
      protocol: num(req.headers['x-avc-protocol']) ?? num(body?.protocol),
      protocolMin: num(req.headers['x-avc-protocol-min']) ?? num(body?.protocolMin),
    };
  }
  _protocolTooNew(phone) { return phone.protocolMin != null && phone.protocolMin > PROTOCOL; }

  _body(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const parts = [];
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('Too large')); req.destroy(); } else parts.push(c); });
      req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Error('Bad JSON')); } });
      req.on('error', reject);
    });
  }

  async _handle(req, res) {
    if (!isLan(req.socket.remoteAddress)) return this._json(res, 403, { error: 'Local network only' });
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'POST /pair') {
      const body = await this._body(req);
      const phone = this._phoneProtocol(req, body);
      if (this._protocolTooNew(phone)) {
        return this._json(res, 426, { error: 'This phone needs a newer AV Courier on the PC. Update AV Courier on the PC, then pair again.', protocol: PROTOCOL, protocolMin: PROTOCOL_MIN });
      }
      const r = this._pair(body);
      if (r) { const d = this._devices.find((x) => x.id === r.deviceId); if (d) { d.protocol = phone.protocol; d.protocolMin = phone.protocolMin; this._save(); } }
      return r ? this._json(res, 200, { ...r, protocol: PROTOCOL, protocolMin: PROTOCOL_MIN })
        : this._json(res, 403, { error: 'Wrong or expired code. Show a new code on the PC.', protocol: PROTOCOL, protocolMin: PROTOCOL_MIN });
    }

    const device = this._auth(req);
    if (!device) return this._json(res, 401, { error: 'Not paired', protocol: PROTOCOL, protocolMin: PROTOCOL_MIN });
    device.lastSeen = this.now();
    const phone = this._phoneProtocol(req);
    if (phone.protocol != null) device.protocol = phone.protocol;
    if (phone.protocolMin != null) device.protocolMin = phone.protocolMin;
    if (this._protocolTooNew(phone)) {
      return this._json(res, 426, { error: 'This phone needs a newer AV Courier on the PC. Update AV Courier on the PC.', protocol: PROTOCOL, protocolMin: PROTOCOL_MIN });
    }

    switch (route) {
      case 'GET /api/ping': return this._json(res, 200, { app: 'AV Courier', device: device.name, protocol: PROTOCOL, protocolMin: PROTOCOL_MIN });
      case 'GET /api/state': return this._json(res, 200, this.state());
      case 'GET /api/events': return this._stream(req, res, device, url);
      case 'GET /api/catalog': return this._catalog(req, res);
      case 'GET /api/outbox': return this._json(res, 200, this._outboxFor(device));
      case 'POST /api/sent': return this._json(res, 200, this._sent(await this._body(req), device));
      case 'POST /api/claim': {
        const r = this._claim(await this._body(req), device);
        return this._json(res, r.statusCode || 200, r.body);
      }
      case 'POST /api/call': {
        const body = await this._body(req);
        if (!isObj(body) || typeof body.method !== 'string') return this._json(res, 400, { error: 'Bad phone call' });
        const { method } = body;
        if (!PHONE_CALLS.has(method) || typeof this.api[method] !== 'function') return this._json(res, 403, { error: `Not allowed from the phone: ${method}` });
        let args;
        try { args = validatePhoneCall(method, body.args == null ? [] : body.args); }
        catch (e) { return this._json(res, 400, { error: e.message }); }
        if (AUDIT_CALLS.has(method)) this.log(`Phone (${device.name}): ${method}`);
        try { return this._json(res, 200, { result: (await this.api[method](...args)) ?? null, protocol: PROTOCOL, protocolMin: PROTOCOL_MIN }); }
        catch (e) { return this._json(res, 400, { error: e.message }); }
      }
      default: return this._json(res, 404, { error: 'No such route' });
    }
  }

  // The catalogue for offline search on the phone: a header line, then one line per row, gzipped.
  // Made once per import and kept until the next one.
  _catalog(req, res) {
    const version = this.api.state().catalog?.importedAt || 0;
    if (!this._cat || this._cat.version !== version) {
      const x = this.api.phoneCatalog();
      const lines = [JSON.stringify({ version: x.version, sheets: x.sheets, rows: x.rows.length }), ...x.rows.map((r) => JSON.stringify(r))];
      this._cat = { version, gz: zlib.gzipSync(lines.join('\n') + '\n') };
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': this._cat.gz.length, 'X-Catalog-Version': String(version), 'Cache-Control': 'no-store', 'X-AVC-Protocol': String(PROTOCOL), 'X-AVC-Protocol-Min': String(PROTOCOL_MIN) });
    res.end(this._cat.gz);
  }

  state() {
    const s = this.api.state();
    // The newest 200, whatever their state: the phone sorts them into Open, Maybe, In progress, Done, All.
    const open = s.requests.slice(0, 200);
    return { version: s.version, protocol: PROTOCOL, protocolMin: PROTOCOL_MIN, queue: slimQueue(s.queue), requests: open.map(slimRequest), status: s.status, templates: s.templates, recentDest: s.settings?.recentDest || [], catalogVersion: s.catalog?.importedAt || 0,
      sends: (s.sends || []).map((x) => ({ id: x.id, status: x.status, to: x.to, route: x.route, error: x.error, context: x.context, actions: x.actions, updatedAt: x.updatedAt, nextRetryAt: x.nextRetryAt })),
      ignored: { verified: s.settings?.whatsapp?.verifiedChats || [], ignored: s.settings?.ignoredSenders || [] } };
  }

  // ------------------------------------------------------------ server-sent events
  _stream(req, res, device, url) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-AVC-Protocol': String(PROTOCOL), 'X-AVC-Protocol-Min': String(PROTOCOL_MIN) });
    res.write(`event: hello\ndata: ${JSON.stringify({ protocol: PROTOCOL, protocolMin: PROTOCOL_MIN })}\n\n`);
    // Newer phones connect with ?caps=claim: they are told a message is
    // available and claim it (POST /api/claim) before seeing its text, so
    // exactly one phone ever holds it. Older phones get the payload directly,
    // but still only ever one chosen phone, never all of them.
    const caps = new Set(String(url?.searchParams.get('caps') || '').split(',').filter(Boolean));
    const client = { res, device, caps };
    this.clients.add(client);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    res.on('close', () => { clearInterval(ping); this.clients.delete(client); this.emit('devices'); });
    this.emit('devices');
    // Replay safety: this phone is re-offered only what it already claimed
    // (same id: it must ack, not resend) plus queued messages nobody holds.
    for (const r of this.outbox.values()) {
      if (r.claimedBy === device.id && ['claimed', 'ambiguous'].includes(r.status)) {
        this._write(client, 'send', { id: r.id, to: r.to, text: r.text, subject: r.subject, attempt: (r.attempts || []).length || 1, replay: true, protocol: PROTOCOL });
      } else if (r.status === 'queued') {
        this._dispatch(r);
      }
    }
  }

  _write(client, event, data) { try { client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ } }

  broadcast(event, data) {
    if (!this.clients.size) return;
    // Copy progress arrives four times a second: once a second is plenty for a phone.
    if (event === 'queue') {
      this._queueLatest = data;
      if (this._queueTimer) return;
      const since = this.now() - (this._queueAt || 0);
      if (since < 1000) { this._queueTimer = setTimeout(() => { this._queueTimer = null; this.broadcast('queue', this._queueLatest); }, 1000 - since); return; }
      this._queueAt = this.now();
      data = slimQueue(data);
    }
    if (event === 'requests') data = data.slice(0, 200).map(slimRequest);
    if (event === 'sends') data = (data || []).map((x) => ({ id: x.id, status: x.status, to: x.to, route: x.route, error: x.error, context: x.context, actions: x.actions, updatedAt: x.updatedAt, nextRetryAt: x.nextRetryAt }));
    for (const c of this.clients) this._write(c, event, data);
  }

  // ------------------------------------------------------------ phone channel
  available() { return this.clients.size > 0; }

  // Hands a message to exactly one paired phone, which sends it through its
  // own WhatsApp (notification reply action, or chat opened with text filled
  // in). Resolves { status, route, device, deviceId } where status is 'sent'
  // only for a confirmed dispatch; opened/tap-to-send stay pending.
  // opts.id: the caller's idempotency id (the notifier outbox id). Calling
  // again with the same id returns/awaits the same record, never a second
  // dispatch, unless it definitely failed or opts.force is set by a person.
  sendViaPhone(to, text, subject, opts = {}) {
    const id = opts.id ? String(opts.id).slice(0, 80) : crypto.randomBytes(9).toString('hex');
    let r = this.outbox.get(id);
    if (r && !opts.force && r.status !== 'failed' && r.status !== 'cancelled') {
      if (['sent', 'opened-unconfirmed', 'tap-to-send-pending'].includes(r.status)) {
        return Promise.resolve(this._outcome(r));
      }
      // queued/claimed/ambiguous: wait for the existing record's outcome.
      return this._wait(r);
    }
    if (!r) {
      r = { id, to: cleanRecipient(to), text: String(text ?? '').slice(0, 20000),
        subject: String(subject || '').slice(0, 300), status: 'queued', route: null, error: null,
        claimedBy: null, claimedByName: null, leaseExpiresAt: null, attempts: [],
        createdAt: this.now(), updatedAt: this.now() };
      this.outbox.set(id, r);
    } else {
      // Definite failure (or a person forcing another copy): a fresh attempt
      // on the same id, so the phone's deduplication still applies per attempt
      // via the attempt number it is handed.
      r.to = cleanRecipient(to); r.text = String(text ?? '').slice(0, 20000);
      r.subject = String(subject || '').slice(0, 300);
      r.status = 'queued'; r.route = null; r.error = null;
      r.claimedBy = null; r.claimedByName = null; r.leaseExpiresAt = null; r.offeredAt = null;
      r.updatedAt = this.now();
    }
    this._saveOutbox();
    const waiting = this._wait(r);
    this._dispatch(r);
    return waiting;
  }

  _outcome(r) {
    return { status: r.status, route: r.route || 'phone', device: r.claimedByName || undefined,
      deviceId: r.claimedBy || undefined, error: r.error || null, sendId: r.id, attempt: (r.attempts || []).length };
  }

  _wait(r) {
    if (['sent', 'opened-unconfirmed', 'tap-to-send-pending'].includes(r.status)) return Promise.resolve(this._outcome(r));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        this._removeWaiter(r.id, w);
        if (r.status === 'queued') {
          // Never handed to a phone: definitely not sent, safe to retry later.
          const e = new Error(this.available() ? 'No phone claimed the message' : 'No phone connected');
          e.outcome = 'failed'; e.safeToFallback = true; e.retryLater = true;
          reject(e);
        } else {
          // A phone holds it and has not confirmed: it may have been sent.
          if (r.status === 'claimed') { r.status = 'ambiguous'; r.updatedAt = this.now(); this._saveOutbox(); this._notifyOutcome(r); }
          const e = new Error('The phone did not confirm the message: check whether it went before trying again');
          e.outcome = 'ambiguous'; e.ambiguous = true; e.safeToFallback = false;
          reject(e);
        }
      }, this.sendTimeoutMs);
      if (w.timer.unref) w.timer.unref();
      if (!this._waiters.has(r.id)) this._waiters.set(r.id, []);
      this._waiters.get(r.id).push(w);
    });
  }

  _removeWaiter(id, w) {
    const list = this._waiters.get(id) || [];
    this._waiters.set(id, list.filter((x) => x !== w));
  }

  _settleWaiters(r, stopping = false) {
    const list = this._waiters.get(r.id) || [];
    this._waiters.delete(r.id);
    for (const w of list) {
      clearTimeout(w.timer);
      if (['sent', 'opened-unconfirmed', 'tap-to-send-pending'].includes(r.status)) w.resolve(this._outcome(r));
      else if (r.status === 'failed' || r.status === 'cancelled') {
        const e = new Error(r.error || 'The phone could not send it');
        e.outcome = 'failed'; e.safeToFallback = true; e.retryLater = r.status === 'failed';
        w.reject(e);
      } else {
        const e = new Error(stopping ? 'Phone remote switched off after the phone took the message: check whether it went'
          : (r.error || 'The phone did not confirm the message'));
        e.outcome = r.status === 'queued' ? 'failed' : 'ambiguous';
        e.ambiguous = r.status !== 'queued';
        e.safeToFallback = r.status === 'queued';
        e.retryLater = r.status === 'queued';
        w.reject(e);
      }
    }
  }

  _notifyOutcome(r) {
    try { this.onSendOutcome?.(this._outcome(r)); } catch { /* listener errors stay there */ }
    this.emit('send-outcome', this._outcome(r));
  }

  // Offer a queued record to one phone. Claim-capable phones race to claim;
  // legacy phones: the PC picks one (rotating) and unicasts the payload.
  _dispatch(r) {
    if (r.status !== 'queued' || !this.clients.size) return false;
    const claimers = [...this.clients].filter((c) => c.caps.has('claim'));
    const legacy = [...this.clients].filter((c) => !c.caps.has('claim'));
    // Claim-capable phones get first chance; they only saw the id, so if none
    // claims in time a legacy phone may still take it safely (no duplicate).
    const offeredLongEnough = r.offeredAt && this.now() - r.offeredAt >= this.claimWaitMs;
    if (claimers.length && !(legacy.length && offeredLongEnough)) {
      r.offeredAt = r.offeredAt || this.now();
      for (const c of claimers) this._write(c, 'send-available', { id: r.id, attempt: (r.attempts || []).length + 1, protocol: PROTOCOL });
      clearTimeout(r._claimTimer);
      if (legacy.length) {
        r._claimTimer = setTimeout(() => this._dispatch(r), this.claimWaitMs);
        if (r._claimTimer.unref) r._claimTimer.unref();
      }
      return true;
    }
    const pick = legacy.find((c) => c.device.id !== this._lastDispatchDevice) || legacy[0] || [...this.clients][0];
    this._lease(r, pick.device);
    this._lastDispatchDevice = pick.device.id;
    this._write(pick, 'send', { id: r.id, to: r.to, text: r.text, subject: r.subject, attempt: r.attempts.length, protocol: PROTOCOL });
    return true;
  }

  _lease(r, device) {
    r.status = 'claimed';
    r.claimedBy = device.id;
    r.claimedByName = device.name;
    r.leaseExpiresAt = this.now() + this.leaseMs;
    r.updatedAt = this.now();
    r.attempts.push({ deviceId: device.id, device: device.name, at: this.now(), outcome: 'claimed' });
    this._saveOutbox();
    clearTimeout(r._leaseTimer);
    r._leaseTimer = setTimeout(() => {
      if (r.status !== 'claimed') return;
      // Lease ran out with no acknowledgement: ambiguous, never re-handed out.
      r.status = 'ambiguous';
      r.error = 'The phone took this message but did not confirm it: check whether it went';
      r.updatedAt = this.now();
      this._saveOutbox();
      this._settleWaiters(r);
      this._notifyOutcome(r);
    }, this.leaseMs);
    if (r._leaseTimer.unref) r._leaseTimer.unref();
  }

  // POST /api/claim { id }: first claimer wins the lease and gets the payload.
  _claim(body, device) {
    const id = isObj(body) ? String(body.id || '') : '';
    const r = this.outbox.get(id);
    if (!r) return { statusCode: 404, body: { ok: false, error: 'Unknown message' } };
    if (r.status === 'queued') {
      this._lease(r, device);
      return { body: { ok: true, id: r.id, to: r.to, text: r.text, subject: r.subject, attempt: r.attempts.length, protocol: PROTOCOL } };
    }
    if (r.claimedBy === device.id && ['claimed', 'ambiguous'].includes(r.status)) {
      // Same phone again (reconnect): same payload, same id. It must
      // deduplicate on id+attempt and ack, not send a second copy.
      return { body: { ok: true, id: r.id, to: r.to, text: r.text, subject: r.subject, attempt: r.attempts.length, replay: true, protocol: PROTOCOL } };
    }
    if (['sent', 'opened-unconfirmed', 'tap-to-send-pending', 'failed', 'cancelled'].includes(r.status)) {
      return { body: { ok: true, id: r.id, status: r.status, attempt: (r.attempts || []).length, alreadyHandled: true, protocol: PROTOCOL } };
    }
    return { statusCode: 409, body: { ok: false, error: 'Another phone already took this message', status: r.status } };
  }

  // What one phone may see of the outbox: its own claimed messages in full,
  // queued ones by id only (claim to get the text), other phones' not at all.
  _outboxFor(device) {
    return [...this.outbox.values()]
      .filter((r) => r.claimedBy === device.id || r.status === 'queued')
      .map((r) => (r.claimedBy === device.id
        ? { id: r.id, status: r.status, to: r.to, text: r.text, subject: r.subject, at: r.createdAt, attempt: (r.attempts || []).length }
        : { id: r.id, status: r.status, at: r.createdAt }));
  }

  // POST /api/sent: the claimed phone reports what actually happened.
  // Idempotent: the same ack twice is fine; a conflicting later ack is
  // reported but never rewrites the first outcome (except an ambiguous
  // record, which a late ack resolves — that is the point of waiting).
  _sent(body, device) {
    if (!isObj(body) || typeof body.id !== 'string') return { ok: false, error: 'Bad acknowledgement' };
    const r = this.outbox.get(body.id);
    if (!r) return { ok: false, error: 'Unknown message' };
    if (r.claimedBy && r.claimedBy !== device.id) {
      return { ok: false, error: 'This message was claimed by another phone', status: r.status };
    }
    const route = typeof body.route === 'string' ? body.route.slice(0, 40) : 'phone';
    // Protocol v2 phones report a distinct state ('state', also accepted as
    // 'status'); it wins over the legacy ok flag, under which opened /
    // tap-to-send (ok: false) used to be misread as a definite failure.
    const reported = ['sent', 'opened-unconfirmed', 'tap-to-send-pending', 'failed'].includes(body.status) ? body.status
      : ['sent', 'opened-unconfirmed', 'tap-to-send-pending', 'failed'].includes(body.state) ? body.state : null;
    const status = reported || (body.ok === false ? 'failed' : statusForRoute(route));
    if (['sent', 'opened-unconfirmed', 'tap-to-send-pending', 'failed', 'cancelled'].includes(r.status)) {
      return { ok: r.status === status, duplicate: true, status: r.status, attempt: (r.attempts || []).length, protocol: PROTOCOL,
        ...(r.status === status ? {} : { error: `Already recorded as ${r.status}` }) };
    }
    // An acknowledgement for an earlier attempt must not resolve a newer
    // (forced) attempt that is still in flight.
    const ackAttempt = Number.isInteger(body.attempt) ? body.attempt : null;
    if (ackAttempt != null && r.attempts.length && ackAttempt !== r.attempts.length) {
      this.log(`Phone acknowledgement for ${r.id} attempt ${ackAttempt} ignored: attempt ${r.attempts.length} is current`);
      return { ok: false, error: 'Acknowledgement for an earlier attempt', status: r.status, attempt: r.attempts.length, protocol: PROTOCOL };
    }
    clearTimeout(r._leaseTimer);
    r.status = status;
    r.route = route;
    r.error = status === 'failed' ? String(body.error || 'The phone could not send it').slice(0, 500) : null;
    r.claimedBy = r.claimedBy || device.id;
    r.claimedByName = r.claimedByName || device.name;
    r.updatedAt = this.now();
    const a = r.attempts[r.attempts.length - 1];
    if (a && a.outcome === 'claimed') { a.outcome = status; a.route = route; a.ackedAt = this.now(); }
    this._saveOutbox();
    // Tell other phones only that it is handled (no text): they can drop it.
    for (const c of this.clients) if (c.device.id !== device.id) this._write(c, 'sent', { id: r.id, status, attempt: r.attempts.length, protocol: PROTOCOL });
    this._settleWaiters(r);
    this._notifyOutcome(r);
    return { ok: true, status, attempt: r.attempts.length, protocol: PROTOCOL };
  }

  // Manual decisions from the PC (notifier mark-sent / mark-failed / cancel)
  // keep the phone record in step, so a late ack cannot resurrect it wrongly.
  markSendSent(id) { return this._manual(id, 'sent'); }
  markSendFailed(id) { return this._manual(id, 'failed'); }
  cancelQueued(id) {
    const r = this.outbox.get(id);
    if (!r || r.status !== 'queued') return false;
    r.status = 'cancelled'; r.error = 'Cancelled by hand'; r.updatedAt = this.now();
    this._saveOutbox(); this._settleWaiters(r); this._notifyOutcome(r);
    return true;
  }
  _manual(id, status) {
    const r = this.outbox.get(id);
    if (!r || r.status === 'sent') return false;
    clearTimeout(r._leaseTimer);
    r.status = status; r.updatedAt = this.now();
    if (status === 'failed' && !r.error) r.error = 'Marked not sent by hand';
    this._saveOutbox(); this._settleWaiters(r);
    return true;
  }
}

module.exports = { Remote, isLan, isTailscale, lanAddresses, PHONE_CALLS, validatePhoneCall, PROTOCOL, PROTOCOL_MIN };
