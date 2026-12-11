// Messages to requesters, sent back on the channel the request came from.
//
// Delivery truth: a send is only 'sent' when the route confirms dispatch
// (WhatsApp Web saw the outgoing message, Gmail accepted it, or the phone's
// notification-reply action fired). A chat merely opened on the phone
// ('opened-unconfirmed') or a tap-to-send notification ('tap-to-send-pending')
// is NOT sent, and neither is an outcome we could not confirm ('ambiguous':
// typed/timed out after dispatch). Only 'sent' may mark a request
// delivered/replied or stop reminders. Ambiguous outcomes never fall back to
// another route automatically: that is how the same message goes twice.
//
// Every logical send is a persistent outbox entry (outboxStore), written
// before dispatch, with per-recipient attempts. Callers pass an
// idempotencyKey so replays (job-finished twice, Notify now after an auto
// send, app restart) return the recorded outcome instead of sending again.
const crypto = require('crypto');
const { fmtBytes } = require('./copyqueue');

const TEMPLATES = {
  copyDone: 'Hi {name}, the data you asked for is ready.\n{job}: {files} files, {size}, copied to {dest} and verified.',
  copyFailed: 'Hi {name}, the copy of {job} stopped: {done} of {files} files copied, {failed} failed. I am looking into it.',
  located: 'Hi {name}, here is where it is:\n{rows}',
  notFound: 'Hi {name}, I could not find "{query}" in the archive. Can you send the date, place or drive/tape number?',
  // A request with a checklist: one message once every item is through.
  requestDone: 'Hi {name}, all the data you asked for is ready in {dest}, copied and verified:\n{done}',
  requestPartial: 'Hi {name}, part of the data you asked for is ready in {dest}, copied and verified:\n{done}\n\nNot done:\n{issues}',
};

// The requester's own words, so a reply is clearly about their message: WhatsApp's quote
// format ("> …", shown with a bar beside it) when a real quoted reply is not possible.
const quoteLine = (s) => (String(s || '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').split('\n').map((l) => l.trim()).find(Boolean) || '').slice(0, 200);
const withQuote = (text, quote) => { const q = quoteLine(quote); return q ? `> ${q}\n\n${text}` : String(text); };

const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
const firstName = (n) => String(n || '').replace(/\s*\(.*\)$/, '').split(/\s+/)[0] || 'there';

function jobVars(job, recipient) {
  return {
    name: firstName(recipient.name), job: job.name, files: job.count, done: job.done, failed: job.failed,
    skipped: job.skipped ?? 0, verified: job.verified ?? 0,
    skippedVerified: job.skippedVerified ?? 0, skippedUnverified: job.skippedUnverified ?? 0,
    size: fmtBytes(job.bytesTotal), dest: job.dest,
  };
}

// Truthful verification wording: the default template says "and verified",
// which is only true when every file was verified (copied-and-checked, or
// already there and hash-checked). Queue totals (verified / skippedVerified /
// skippedUnverified from copyqueue._totals) decide; without totals (a preview)
// the template stands as written.
function verifiedWording(job, base) {
  const hasTotals = [job.verified, job.skippedVerified, job.skippedUnverified].some((v) => Number.isFinite(v));
  if (!hasTotals || job.status !== 'done' || !Number.isFinite(job.count)) return base;
  const verified = job.verified || 0;
  const skippedVerified = job.skippedVerified || 0;
  const skippedUnverified = job.skippedUnverified || 0;
  const allVerified = job.count > 0 && verified >= job.count && skippedUnverified === 0;
  let out = base;
  if (!allVerified) out = out.replace(/\s+and verified(?=\.|$)/im, '');
  const lines = [];
  if (skippedVerified) lines.push(`${skippedVerified} file${skippedVerified > 1 ? 's were' : ' was'} already at the destination and verified by hash, so ${skippedVerified > 1 ? 'they were' : 'it was'} skipped.`);
  if (skippedUnverified) lines.push(`${skippedUnverified} file${skippedUnverified > 1 ? 's were' : ' was'} already at the destination and skipped without verification.`);
  if (!allVerified && verified) lines.push(`${verified} of ${job.count} files verified.`);
  if (!allVerified && !verified && !skippedUnverified) lines.push('The files were copied without verification.');
  return lines.length ? `${out}\n${lines.join('\n')}` : out;
}

// "• Live Garba (Navratri,Garba), Adalaj, 17 Oct 2026 · Folder 3050 · DD-F-HD-3050-E
//    Vatsalya Backup: DD MASTER SSD - 123 · Amba Video Backup: DD MASTER - 112"
function rowLine(r) {
  const what = [r.title, r.event && r.event !== r.title ? `(${r.event})` : ''].filter(Boolean).join(' ') || r.cells.filter(Boolean).slice(0, 2).join(' ');
  const head = [r.kind === 'episode' ? `Episode ${r.series} ${r.episodeNo}: ${what}` : what, r.place, r.date].filter(Boolean).join(', ');
  // "Episode DD Vitraag 2350: General, Los Angeles, 3 Jun 2011 · from DD-F-DV-1260-E1"
  const ref = r.kind === 'episode' ? (r.rawId ? `from ${r.rawId}` : '') : [r.folder && `Folder ${r.folder}`, r.id].filter(Boolean).join(' · ');
  const where = (r.locations || []).map((l) => `${l.label.replace(/\s*backup$/i, '')}: ${l.value}`).join(' · ')
    || (r.locations ? 'not on any backup yet' : [r.drive && `Drive ${r.drive}`, r.tape && `Tape ${r.tape}`, r.path].filter(Boolean).join(' · '));
  return `• ${head}${ref ? ` · ${ref}` : ''}${where ? `\n   ${where}` : ''}`;
}


// ---------------------------------------------------------------- send states
const SEND_STATUSES = ['queued', 'sending', 'sent', 'opened-unconfirmed', 'tap-to-send-pending', 'ambiguous', 'failed', 'cancelled'];
// Still possibly going to be sent by a human tap, or unknown: needs a person.
const PENDING_STATUSES = ['queued', 'sending', 'opened-unconfirmed', 'tap-to-send-pending', 'ambiguous'];
const isPendingStatus = (s) => PENDING_STATUSES.includes(s);

// What a phone route actually proves. Unknown routes prove nothing.
function statusForRoute(route) {
  if (route === 'phone-reply' || route === 'whatsapp-web' || route === 'email') return 'sent';
  if (route === 'phone-opened') return 'opened-unconfirmed';
  if (route === 'phone-tap-to-send') return 'tap-to-send-pending';
  return 'opened-unconfirmed';
}

const SAFE_PATTERNS = [
  /chat not found/i, /search box not found/i, /needs to be linked/i, /did not load/i,
  /no phone connected/i, /not an email address/i, /no channel/i, /could not open the chat/i,
  /whatsapp web is not open/i, /not installed/i, /no email app/i, /no reply action/i,
  /recipient.*(missing|empty|invalid)/i, /message is empty/i, /unknown message/i,
  /did not accept the recipient/i, /invalid credentials/i, /authenticationfailed/i,
  /enter your gmail/i, /save a google app password/i, /gmail refused/i,
];
const AMBIGUOUS_PATTERNS = [
  /typed but not confirmed/i, /did not confirm/i, /not confirmed as sent/i,
  /timed? ?out/i, /socket hang up/i, /connection (closed|reset|lost)/i,
];

// Classify a thrown route error. safeToFallback means the message definitely
// did not go out on this route, so trying another route cannot duplicate it.
function classifyError(e, route = '') {
  const message = String(e?.message || e || 'Send failed');
  const explicit = e?.outcome || e?.status;
  if (explicit === 'ambiguous' || e?.ambiguous) {
    return { status: 'ambiguous', safeToFallback: false, retryable: false, retryLater: false, message };
  }
  if (explicit === 'failed' || e?.safeToFallback === true) {
    return { status: 'failed', safeToFallback: true, retryable: !!e?.retryable, retryLater: e?.retryLater ?? !!e?.retryable, message };
  }
  if (e?.safeToFallback === false) {
    return { status: 'ambiguous', safeToFallback: false, retryable: false, retryLater: false, message };
  }
  const code = e?.code || '';
  if (route === 'email') {
    if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) return { status: 'failed', safeToFallback: true, retryable: true, retryLater: true, message };
    if (['ETIMEDOUT', 'ECONNRESET', 'ESOCKET', 'ECONNECTION'].includes(code)) return { status: 'ambiguous', safeToFallback: false, retryable: false, retryLater: false, message };
    const rc = Number(e?.responseCode || 0);
    if (rc >= 400 && rc < 500) return { status: 'failed', safeToFallback: true, retryable: true, retryLater: true, message };
    if (rc >= 500) return { status: 'failed', safeToFallback: true, retryable: false, retryLater: false, message };
  }
  if (SAFE_PATTERNS.some((re) => re.test(message))) {
    const later = /chat not found|search box|linked|did not load|no phone|not open/i.test(message);
    return { status: 'failed', safeToFallback: true, retryable: false, retryLater: later, message };
  }
  if (AMBIGUOUS_PATTERNS.some((re) => re.test(message))) {
    return { status: 'ambiguous', safeToFallback: false, retryable: false, retryLater: false, message };
  }
  // Unknown WhatsApp/phone failure: it may have gone out. Never guess "failed"
  // and fall back; a person checks, then marks sent or tries again.
  if (route === 'whatsapp-web' || route.startsWith('phone')) {
    return { status: 'ambiguous', safeToFallback: false, retryable: false, retryLater: false, message };
  }
  return { status: 'failed', safeToFallback: true, retryable: false, retryLater: true, message };
}

const clipStr = (v, n) => (v == null ? undefined : String(v).slice(0, n));
function cleanRecipient(r = {}) {
  const out = {
    channel: clipStr(r.channel, 20), name: clipStr(r.name, 300) || '',
    chat: clipStr(r.chat, 300), address: clipStr(r.address, 300),
    via: clipStr(r.via, 20), quote: clipStr(r.quote, 1000),
  };
  if (r.reply && typeof r.reply === 'object') {
    out.reply = { messageId: clipStr(r.reply.messageId, 300), subject: clipStr(r.reply.subject, 300),
      references: Array.isArray(r.reply.references) ? r.reply.references.slice(0, 20).map((x) => clipStr(x, 300)) : undefined };
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}
const recipientKey = (r) => `${r.channel || ''}:${String(r.chat || r.address || r.name || '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()}`;
function cleanContext(c) {
  if (!c || typeof c !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(c).slice(0, 12)) {
    if (['string', 'number', 'boolean'].includes(typeof v)) out[String(k).slice(0, 40)] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

class Notifier {
  // phone: the paired Android phone ({ available(), sendViaPhone(to, text, subject, opts) }), optional.
  // outboxStore: { load() -> entries[], save(entries) } persistent send outbox.
  // onChange(snapshot): called on every outbox transition (main reconciles
  // request/job state from it, so a later manual "mark sent" also lands).
  constructor({ getTemplates, sendEmail, whatsapp, phone, log, trace, outboxStore, onChange,
    now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    maxImmediateAttempts = 3, maxTotalAttempts = 8, baseRetryMs = 1000 } = {}) {
    this.getTemplates = getTemplates || (() => ({}));
    this.sendEmail = sendEmail;
    this.whatsapp = whatsapp;
    this.phone = phone;
    this.log = log;
    this.trace = trace;
    this.outboxStore = outboxStore;
    this.onChange = onChange;
    this.now = now;
    this.sleep = sleep;
    this.maxImmediateAttempts = maxImmediateAttempts;
    this.maxTotalAttempts = maxTotalAttempts;
    this.baseRetryMs = baseRetryMs;
    this._inflight = new Map(); // entry id -> promise of the running attempt
    this.outbox = [];
    try { const loaded = outboxStore?.load(); this.outbox = Array.isArray(loaded) ? loaded : []; } catch { this.outbox = []; }
    // A crash/quit mid-dispatch: the message may or may not have gone out.
    // Record that honestly; never auto-resend it.
    let recovered = false;
    for (const e of this.outbox) {
      if (e.status === 'sending') {
        e.status = 'ambiguous';
        e.error = e.error || 'The app stopped while this was sending: check whether it went, then mark it sent or try again';
        e.updatedAt = this.now();
        const a = e.attempts?.[e.attempts.length - 1];
        if (a && !a.finishedAt) { a.finishedAt = e.updatedAt; a.status = 'ambiguous'; a.error = e.error; }
        recovered = true;
      }
    }
    if (recovered) this._save();
  }

  template(key) { return (this.getTemplates() || {})[key] || TEMPLATES[key]; }

  // ------------------------------------------------------------ outbox core
  _save() {
    if (!this.outboxStore) return;
    // Keep everything needing attention, plus recent history.
    const pending = this.outbox.filter((e) => isPendingStatus(e.status));
    const rest = this.outbox.filter((e) => !isPendingStatus(e.status))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 300);
    const keep = new Set([...pending, ...rest]);
    this.outbox = this.outbox.filter((e) => keep.has(e));
    try { this.outboxStore.save(JSON.parse(JSON.stringify(this.outbox.map(({ _forcePhone, ...e }) => e)))); }
    catch (e) { this.trace?.error(`Could not save the send outbox: ${e.message}`); }
  }

  _changed(entry) {
    entry.updatedAt = this.now();
    this._save();
    try { this.onChange?.(this.snapshot(entry)); } catch (e) { this.trace?.error(`Send outbox listener failed: ${e.message}`); }
  }

  snapshot(e) {
    if (!e) return null;
    return {
      id: e.id, sendId: e.id, idempotencyKey: e.idempotencyKey || null,
      status: e.status, ok: e.status === 'sent', sent: e.status === 'sent',
      pending: isPendingStatus(e.status), needsAction: isPendingStatus(e.status) || e.status === 'failed',
      route: e.route || null, error: e.error || null,
      to: e.recipient?.name || '', recipient: e.recipient, text: e.text, subject: e.subject,
      context: e.context || null, attempts: (e.attempts || []).length,
      attemptHistory: JSON.parse(JSON.stringify(e.attempts || [])),
      createdAt: e.createdAt, updatedAt: e.updatedAt, sentAt: e.sentAt || null,
      nextRetryAt: e.nextRetryAt || null, manual: !!e.manual,
      actions: e.status === 'sent' ? []
        : e.status === 'failed' || e.status === 'cancelled' ? ['retry']
        : e.status === 'queued' ? ['retry', 'cancel']
        : e.status === 'sending' ? []
        : ['mark-sent', 'mark-failed', 'retry-force'],
    };
  }

  getSend(id) { const e = this.outbox.find((x) => x.id === id); return e ? this.snapshot(e) : null; }
  listOutbox({ pendingOnly = false, limit = 100 } = {}) {
    return [...this.outbox].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .filter((e) => !pendingOnly || isPendingStatus(e.status) || e.status === 'failed')
      .slice(0, limit).map((e) => this.snapshot(e));
  }
  // Everything a person may still need to act on: pending + failed.
  pendingSends() { return this.listOutbox({ pendingOnly: true, limit: 200 }); }

  _newEntry(recipient, text, subject, opts) {
    const e = {
      id: opts.id || crypto.randomBytes(9).toString('hex'),
      idempotencyKey: opts.idempotencyKey ? String(opts.idempotencyKey).slice(0, 300) : undefined,
      status: 'queued', recipient: cleanRecipient(recipient),
      text: String(text ?? '').slice(0, 20000), subject: String(subject || 'Your data request').slice(0, 300),
      context: cleanContext(opts.context), route: null, error: null,
      attempts: [], createdAt: this.now(), updatedAt: this.now(), sentAt: null, nextRetryAt: null,
    };
    this.outbox.push(e);
    this._changed(e);
    return e;
  }

  // Send one message. Always resolves a result snapshot (never throws for a
  // send outcome): check result.status. Only 'sent' is delivered.
  // opts: { idempotencyKey, context, retryFailed, force }
  //  - same idempotencyKey + already sent/pending/ambiguous: returns the
  //    recorded outcome, sends nothing again.
  //  - same key + failed: returns it, unless retryFailed (manual Notify now).
  //  - force: a brand-new send even if the key was already sent ("tell again").
  async send(recipient, text, subject = 'Your data request', opts = {}) {
    let entry = null;
    if (opts.idempotencyKey && !opts.force) {
      entry = this.outbox.find((e) => e.idempotencyKey === String(opts.idempotencyKey).slice(0, 300));
    }
    if (entry) {
      if (this._inflight.has(entry.id)) return this._inflight.get(entry.id);
      if (entry.status === 'failed' && opts.retryFailed) return this._attempt(entry);
      if (entry.status === 'queued') return this._attempt(entry);
      return { ...this.snapshot(entry), duplicate: true };
    }
    const key = opts.force && opts.idempotencyKey
      ? `${String(opts.idempotencyKey).slice(0, 260)}:force:${this.now()}:${crypto.randomBytes(3).toString('hex')}`
      : opts.idempotencyKey;
    entry = this._newEntry(recipient, text, subject, { ...opts, idempotencyKey: key });
    return this._attempt(entry);
  }

  _attempt(entry) {
    if (this._inflight.has(entry.id)) return this._inflight.get(entry.id);
    const run = this._runAttempt(entry).finally(() => this._inflight.delete(entry.id));
    this._inflight.set(entry.id, run);
    return run;
  }

  _validate(entry) {
    const r = entry.recipient;
    if (!entry.text.trim()) return 'Message is empty';
    if (!['whatsapp', 'email', 'phone'].includes(r.channel)) return `No channel for ${r.name || 'this recipient'}`;
    if (r.channel === 'whatsapp' && !(r.chat || r.name)) return 'WhatsApp recipient is missing';
    if (r.channel === 'phone' && !(r.chat || r.address || r.name)) return 'Phone recipient is missing';
    if (r.channel === 'email' && !r.address && !this.phone?.available()) return `Not an email address: ${r.address || '(none known)'}`;
    if (r.channel === 'email' && r.address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.address)) return `Not an email address: ${r.address}`;
    return '';
  }

  // Ordered routes to try. A later route is only used when the earlier one
  // definitely did not send (see classifyError).
  _plan(entry) {
    const r = entry.recipient;
    const phoneUp = !!this.phone?.available();
    if (r.channel === 'phone') return phoneUp ? ['phone'] : [];
    if (r.channel === 'email') return (!r.address && phoneUp) ? ['phone'] : ['email'];
    // whatsapp
    const waStatus = this.whatsapp?.status;
    const linked = waStatus === 'ready' || waStatus === 'loading';
    if (!linked && phoneUp) return ['phone'];
    if (!linked && !phoneUp) return [];
    return phoneUp ? ['whatsapp-web', 'phone'] : ['whatsapp-web'];
  }

  async _runAttempt(entry) {
    const to = `${entry.recipient.channel}:${entry.recipient.chat || entry.recipient.address || entry.recipient.name}`;
    entry.status = 'sending';
    entry.error = null;
    entry.nextRetryAt = null;
    this._changed(entry); // persisted before anything is dispatched
    this.trace?.info(`Sending to ${to}`, { sendId: entry.id, whatsappWeb: this.whatsapp?.status, phone: !!this.phone?.available(), text: entry.text.slice(0, 120) });

    const invalid = this._validate(entry);
    if (invalid) return this._finish(entry, { status: 'failed', error: invalid, retryLater: false });
    const plan = this._plan(entry);
    if (!plan.length) {
      const why = entry.recipient.channel === 'phone' ? 'No phone connected'
        : `WhatsApp Web on the PC is ${this.whatsapp?.status || 'off'} and no phone is connected`;
      this._recordAttempt(entry, plan[0] || entry.recipient.channel, { status: 'failed', error: why });
      return this._finish(entry, { status: 'failed', error: why, retryLater: true });
    }

    let lastFailure = null;
    for (const route of plan) {
      for (let immediate = 1; immediate <= this.maxImmediateAttempts; immediate++) {
        const attempt = this._recordAttempt(entry, route, { status: 'sending' });
        this._changed(entry);
        try {
          const outcome = await this._dispatch(entry, route);
          attempt.finishedAt = this.now();
          attempt.status = outcome.status;
          attempt.route = outcome.route || route;
          if (outcome.deviceId) attempt.deviceId = outcome.deviceId;
          if (outcome.device) attempt.device = outcome.device;
          if (outcome.quoted) attempt.quoted = outcome.quoted;
          if (outcome.error) attempt.error = outcome.error;
          if (outcome.status === 'sent') {
            this.log?.(`Sent to ${entry.recipient.name} on ${entry.recipient.channel} (${outcome.route || route})`);
          } else {
            this.log?.(`Message to ${entry.recipient.name} is ${outcome.status} (${outcome.route || route}): not confirmed sent`);
          }
          return this._finish(entry, outcome);
        } catch (e) {
          const c = classifyError(e, route);
          attempt.finishedAt = this.now();
          attempt.status = c.status;
          attempt.error = c.message;
          attempt.safeToFallback = c.safeToFallback;
          this._changed(entry);
          if (c.status === 'ambiguous') {
            // May have gone out: stop. No fallback, no auto-retry.
            return this._finish(entry, { status: 'ambiguous', route, error: c.message });
          }
          lastFailure = c;
          if (c.retryable && immediate < this.maxImmediateAttempts) {
            await this.sleep(Math.min(30000, this.baseRetryMs * 2 ** (immediate - 1)));
            continue;
          }
          break; // safe failure: fall through to the next route, if any
        }
      }
    }
    return this._finish(entry, { status: 'failed', error: lastFailure?.message || 'Could not send', retryLater: !!lastFailure?.retryLater });
  }

  _recordAttempt(entry, route, fields) {
    const a = { n: entry.attempts.length + 1, route, channel: entry.recipient.channel,
      recipient: recipientKey(entry.recipient), startedAt: this.now(), ...fields };
    entry.attempts.push(a);
    return a;
  }

  async _dispatch(entry, route) {
    const r = entry.recipient;
    if (route === 'phone') {
      const to = r.channel === 'phone' ? { ...r, channel: r.via || 'whatsapp' } : r;
      // The outbox id travels with the message: the phone deduplicates on it,
      // and a replay after reconnect carries the same id, never a new send.
      const res = await this.phone.sendViaPhone(to, entry.text, entry.subject, { id: entry.id, force: entry._forcePhone === true });
      entry._forcePhone = false;
      if (res && res.ok === false) {
        const e = new Error(res.error || 'The phone could not send it');
        e.outcome = 'failed'; e.safeToFallback = true;
        throw e;
      }
      const status = SEND_STATUSES.includes(res?.status) && res.status !== 'queued' && res.status !== 'sending'
        ? res.status : statusForRoute(res?.route);
      return { status, route: res?.route || 'phone', deviceId: res?.deviceId, device: res?.device, error: res?.error || null };
    }
    if (route === 'whatsapp-web') {
      const res = await this.whatsapp.send(r.chat || r.name, entry.text, { quote: r.quote, sendId: entry.id });
      const status = SEND_STATUSES.includes(res?.status) ? res.status : 'sent';
      return { status, route: 'whatsapp-web', quoted: res?.quoted || '' };
    }
    // email
    await this.sendEmail({ to: r.address, subject: entry.subject, text: entry.text, reply: r.reply });
    return { status: 'sent', route: 'email' };
  }

  _finish(entry, outcome) {
    entry.status = outcome.status;
    entry.route = outcome.route || entry.route || null;
    entry.error = outcome.error || null;
    if (outcome.status === 'sent') { entry.sentAt = this.now(); entry.nextRetryAt = null; }
    else if (outcome.status === 'failed' && outcome.retryLater && entry.attempts.length < this.maxTotalAttempts) {
      // Safe failure that may work later (chat appears, phone reconnects,
      // Gmail reachable again): retryDue() picks it up with backoff.
      const backoff = Math.min(3600000, 60000 * 2 ** Math.max(0, entry.attempts.length - 1));
      entry.nextRetryAt = this.now() + backoff;
    } else entry.nextRetryAt = null;
    this._changed(entry);
    const snap = this.snapshot(entry);
    this.trace?.info(`Send to ${entry.recipient.name}: ${snap.status}${snap.route ? ` via ${snap.route}` : ''}${snap.error ? ` — ${snap.error}` : ''}`, { sendId: entry.id });
    return snap;
  }

  // ------------------------------------------------------------ manual actions
  // The person confirms it did go (they tapped Send on the phone, or checked
  // WhatsApp). Only now may the request be marked delivered/replied.
  markSent(id, { note = '' } = {}) {
    const e = this._mustFind(id);
    if (e.status === 'sent') return this.snapshot(e);
    if (e.status === 'sending') throw new Error('That message is sending right now');
    e.attempts.push({ n: e.attempts.length + 1, route: 'manual', channel: e.recipient.channel,
      recipient: recipientKey(e.recipient), startedAt: this.now(), finishedAt: this.now(),
      status: 'sent', error: note || 'Marked sent by hand' });
    e.manual = true;
    try { this.phone?.markSendSent?.(id); } catch { /* phone record is secondary */ }
    return this._finish(e, { status: 'sent', route: e.route || 'manual' });
  }

  // The person confirms it did NOT go: now a retry cannot duplicate it.
  markFailed(id, { note = '' } = {}) {
    const e = this._mustFind(id);
    if (e.status === 'sent') throw new Error('That message was already confirmed sent');
    if (e.status === 'sending') throw new Error('That message is sending right now');
    e.attempts.push({ n: e.attempts.length + 1, route: 'manual', channel: e.recipient.channel,
      recipient: recipientKey(e.recipient), startedAt: this.now(), finishedAt: this.now(),
      status: 'failed', error: note || 'Marked not sent by hand' });
    try { this.phone?.markSendFailed?.(id); } catch { /* secondary */ }
    return this._finish(e, { status: 'failed', error: note || 'Marked not sent by hand', retryLater: false });
  }

  cancelSend(id) {
    const e = this._mustFind(id);
    if (e.status === 'sent') throw new Error('That message was already sent');
    if (!['queued', 'failed'].includes(e.status)) {
      throw new Error(`A message that is ${e.status} cannot be cancelled: check whether it went, then mark it sent or not sent`);
    }
    try { this.phone?.cancelQueued?.(id); } catch { /* secondary */ }
    return this._finish(e, { status: 'cancelled', error: 'Cancelled by hand' });
  }

  // Try again. Failed/queued/cancelled are safe. Opened/tap-to-send/ambiguous
  // may already have been sent by a tap, so they need force: true, which the
  // UI should only pass after warning it may duplicate.
  async retrySend(id, { force = false } = {}) {
    const e = this._mustFind(id);
    if (e.status === 'sent') return { ...this.snapshot(e), duplicate: true };
    if (this._inflight.has(e.id)) return this._inflight.get(e.id);
    if (isPendingStatus(e.status) && e.status !== 'queued' && !force) {
      throw new Error(`That message is ${e.status}: it may already have been sent. Mark it sent, mark it not sent, or try again with force to send another copy`);
    }
    if (force) e._forcePhone = true;
    return this._attempt(e);
  }

  // Automatic retries of safe failures whose backoff has elapsed, and queued
  // sends that never got dispatched. Never touches pending/ambiguous sends.
  async retryDue(filter) {
    if (this._retrying) return [];
    this._retrying = true;
    try {
      const due = this.outbox.filter((e) => !this._inflight.has(e.id) && (!filter || filter(this.snapshot(e)))
        && ((e.status === 'failed' && e.nextRetryAt && e.nextRetryAt <= this.now() && e.attempts.length < this.maxTotalAttempts)
          || e.status === 'queued'));
      const results = [];
      for (const e of due) results.push(await this._attempt(e));
      return results;
    } finally { this._retrying = false; }
  }

  // A late outcome from the phone (ack arrived after we timed out and marked
  // it ambiguous) resolves the entry truthfully. Never downgrades 'sent'.
  applyOutcome(id, outcome = {}) {
    const e = this.outbox.find((x) => x.id === id);
    if (!e || e.status === 'sent' || e.status === 'cancelled') return e ? this.snapshot(e) : null;
    if (!['sent', 'opened-unconfirmed', 'tap-to-send-pending', 'failed'].includes(outcome.status)) return this.snapshot(e);
    if (e.status === outcome.status) return this.snapshot(e);
    e.attempts.push({ n: e.attempts.length + 1, route: outcome.route || 'phone', channel: e.recipient.channel,
      recipient: recipientKey(e.recipient), startedAt: this.now(), finishedAt: this.now(),
      status: outcome.status, error: outcome.error || 'Confirmed by the phone', deviceId: outcome.deviceId, device: outcome.device });
    return this._finish(e, { status: outcome.status, route: outcome.route || e.route,
      error: outcome.status === 'failed' ? (outcome.error || 'The phone could not send it') : null,
      retryLater: outcome.status === 'failed' });
  }

  _mustFind(id) {
    const e = this.outbox.find((x) => x.id === id);
    if (!e) throw new Error('Message not found in the send outbox');
    return e;
  }

  messageForJob(job, recipient) {
    const key = job.status === 'done' ? 'copyDone' : 'copyFailed';
    const base = fill(job.message && job.status === 'done' ? job.message : this.template(key), jobVars(job, recipient));
    // A custom message is the user's own words: only the template gets the
    // verified/skipped correction appended.
    return job.message && job.status === 'done' ? base : verifiedWording(job, base);
  }

  // Tell every recipient of a finished job. Per-recipient idempotent: the
  // same job generation + totals + recipient never sends twice, however
  // often this is called. opts: { force, retryFailed, idempotencyKey, context }
  async jobFinished(job, opts = {}) {
    const results = [];
    const seen = new Map();
    for (const r of job.notify || []) {
      const rk = recipientKey(cleanRecipient(r));
      if (seen.has(rk)) { results.push({ ...seen.get(rk), duplicate: true }); continue; }
      const baseKey = opts.idempotencyKey
        || (job.id ? `job:${job.id}:gen${job.notifyGeneration || 0}:${job.status}:${job.done ?? ''}/${job.count ?? ''}:${job.failed || 0}` : null);
      const result = await this.send(r, this.messageForJob(job, r), `Ready: ${job.name}`, {
        idempotencyKey: baseKey ? `${baseKey}:${rk}` : undefined,
        retryFailed: !!opts.retryFailed, force: !!opts.force,
        context: opts.context || (job.id ? { kind: 'job', jobId: job.id, requestId: job.requestId || '' } : undefined),
      });
      const out = { to: r.name, ok: result.sent, sent: result.sent, pending: result.pending,
        status: result.status, route: result.route, sendId: result.id, error: result.error,
        attempts: result.attempts, nextRetryAt: result.nextRetryAt, actions: result.actions,
        duplicate: !!result.duplicate };
      seen.set(rk, out);
      results.push(out);
      if (!result.sent) this.log?.(`Could not confirm the message to ${r.name} (${result.status})${result.error ? `: ${result.error}` : ''}`);
    }
    return results;
  }
}

module.exports = { Notifier, TEMPLATES, fill, firstName, rowLine, jobVars, verifiedWording, withQuote, quoteLine,
  SEND_STATUSES, PENDING_STATUSES, isPendingStatus, statusForRoute, classifyError, recipientKey, cleanRecipient };
