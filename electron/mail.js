// Gmail with an App Password: IMAP to watch for requests, SMTP to answer them
// in the same thread they arrived in.
//
// Catch-up hardening (review item 12):
// - The UID cursor is keyed by account + folder + UIDVALIDITY. A bare lastUid
//   from another account/folder, or UIDs from before a UIDVALIDITY change, can
//   no longer make the watcher skip mail. Legacy settings ({ lastUid }) migrate
//   by binding to the current account/folder/validity on first check.
// - With a cursor, checks search by UID range (lastUid+1:*) with no date limit,
//   so mail that arrived while the app was off for weeks is still caught. The
//   date lookback is only for the very first check (or cfg.backfillDays).
// - The cursor advances one message at a time, only after that message was
//   handed to onMessage (or deliberately filtered). A crash or error mid-batch
//   re-reads the rest instead of skipping it; a message that keeps failing is
//   dead-lettered after cfg.maxAttempts (default 3) via cfg.onDeadLetter and
//   this.deadLetters, so one poison message cannot block the mailbox forever.
// - Checks are serialized: overlapping check() calls coalesce into one run plus
//   at most one rerun, so the timer and a manual check cannot duplicate intake.
// - cfg.reserveExternalId(id, meta), when main provides it, is called before
//   analysis; returning false means "already reserved/seen" and the message is
//   skipped. Main must persist reservations (see report) — the watcher only
//   guarantees it asks before delivering.
const nodemailer = require('nodemailer');
const path = require('path');
const { isSheet, sheetWarnings } = require('./sheet');

const MAIL_LIMITS = Object.freeze({
  maxMessageBytes: 25 * 1024 * 1024,
  maxAttachmentBytes: 20 * 1024 * 1024, // total kept per message
  maxImageBytes: 4.5 * 1024 * 1024,
  maxSheetBytes: 10 * 1024 * 1024,
  maxTextChars: 200000,
  batchSize: 100,
  maxAttempts: 3,
});

const validAddress = (v) => /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(String(v || ''));
const headerSafe = (s, max = 500) => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);

// Signs in with an App Password, or with a token from "Sign in with Google" (google-auth.js).
const imapAuth = ({ user, pass, accessToken }) => (accessToken ? { user, accessToken } : { user, pass: String(pass).replace(/\s/g, '') });

function smtp(user, pass, accessToken) {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true,
    auth: accessToken ? { type: 'OAuth2', user, accessToken } : { user, pass: pass.replace(/\s/g, '') },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
    disableFileAccess: true, disableUrlAccess: true,
  });
}

// reply: { messageId, references, subject } of the request email, when there is one.
async function sendEmail({ user, pass, accessToken, to, subject, text, reply }) {
  if (!validAddress(user)) throw new Error('Enter your Gmail address on the Channels page');
  if (!pass && !accessToken) throw new Error('Save a Google App Password, or sign in with Google, on the Channels page');
  if (!validAddress(to)) throw new Error(`Not an email address: ${to}`);
  const t = smtp(user, pass, accessToken);
  try {
    const mail = { from: user, to, subject: headerSafe(subject) || '(no subject)', text: String(text || '').slice(0, MAIL_LIMITS.maxTextChars) };
    if (reply?.messageId) {
      mail.subject = headerSafe(/^re:/i.test(reply.subject || '') ? reply.subject : `Re: ${reply.subject || subject}`);
      mail.inReplyTo = headerSafe(reply.messageId, 300);
      mail.references = [...(Array.isArray(reply.references) ? reply.references : []), reply.messageId]
        .map((r) => headerSafe(r, 300)).filter(Boolean).slice(-20);
    }
    const r = await t.sendMail(mail);
    if (!r.accepted?.length) throw new Error('Gmail did not accept the recipient');
    return r;
  } finally { t.close(); }
}

// IMAP errors say only "Command failed"; Gmail's own reply is in the details.
function imapError(e) {
  if (['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(e.code)) {
    return new Error(`Could not reach Gmail: no internet, or the network did not answer (${e.code}). It tries again at the next check.`);
  }
  const said = [e.responseText, e.serverResponseCode && `[${e.serverResponseCode}]`].filter(Boolean).join(' ').trim();
  const all = `${said} ${e.message}`;
  if (e.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|Username and Password not accepted/i.test(all)) {
    return new Error(`Gmail refused the login${said ? ` (${said})` : ''}. Check the address, and make a new App Password for that same account. On a work (Google Workspace) account the administrator must allow App Passwords.`);
  }
  if (/IMAP.*(disabled|not enabled)|enable IMAP|WEBALERT|Web login required/i.test(all)) {
    return new Error(`Gmail: ${said || e.message}. On a work (Google Workspace) account the administrator must allow IMAP for your account.`);
  }
  if (/NONEXISTENT|Unknown Mailbox|doesn.t exist/i.test(all)) return new Error(`Gmail has no folder or label by that name${said ? ` (${said})` : ''}. Use INBOX.`);
  return new Error(said ? `Gmail: ${said}` : e.message);
}

// ---------------------------------------------------------------- cursor
const cursorKey = (account, folder) => `${String(account || '').toLowerCase()}|${folder || 'INBOX'}`;

// Work out the cursor for this account/folder/validity from whatever config
// main persisted: cfg.cursors (map by cursorKey), cfg.cursor (single), or the
// legacy cfg.lastUid. A validity change resets lastUid to 0 (UIDs were
// renumbered; the date lookback then bounds the re-scan — set backfillDays to
// widen it). A cursor for a different account/folder is ignored, never reused.
function resolveCursor(cfg, uidValidity) {
  const account = String(cfg.user || '').toLowerCase();
  const folder = cfg.folder || 'INBOX';
  const validity = uidValidity == null || uidValidity === '' ? null : String(uidValidity);
  let stored = null;
  let migrated = false;
  if (cfg.cursors && typeof cfg.cursors === 'object' && cfg.cursors[cursorKey(account, folder)]) {
    stored = cfg.cursors[cursorKey(account, folder)];
  } else if (cfg.cursor && typeof cfg.cursor === 'object'
    && (!cfg.cursor.account || String(cfg.cursor.account).toLowerCase() === account)
    && (!cfg.cursor.folder || cfg.cursor.folder === folder)) {
    stored = cfg.cursor;
  } else if (Number.isFinite(cfg.lastUid) && cfg.lastUid > 0) {
    stored = { lastUid: cfg.lastUid, uidValidity: null };
    migrated = true;
  }
  const base = { account, folder, uidValidity: validity, lastUid: 0, failures: {}, migrated, reset: false };
  if (!stored) return base;
  const storedValidity = stored.uidValidity == null || stored.uidValidity === '' ? null : String(stored.uidValidity);
  if (storedValidity && validity && storedValidity !== validity) {
    return { ...base, reset: true, previousUidValidity: storedValidity };
  }
  return {
    ...base,
    uidValidity: validity ?? storedValidity,
    lastUid: Number.isInteger(stored.lastUid) && stored.lastUid > 0 ? stored.lastUid : 0,
    failures: stored.failures && typeof stored.failures === 'object' ? { ...stored.failures } : {},
  };
}

const IMAGE_MAGIC = [
  [/^image\/png$/, (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  [/^image\/jpeg$/, (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  [/^image\/gif$/, (b) => b.toString('latin1', 0, 4) === 'GIF8'],
  [/^image\/webp$/, (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
];
const imageOk = (a) => Buffer.isBuffer(a.content)
  && IMAGE_MAGIC.some(([re, test]) => re.test(a.contentType || '') && test(a.content));

class GmailWatcher {
  // getAuth(): optional, async — { pass } or { accessToken } for this check.
  // connect(cfg) / parseMessage(source): injectable for tests.
  constructor({ getConfig, getAuth, onMessage, log, connect, parseMessage, now = Date.now }) {
    this.getConfig = getConfig;
    this.getAuth = getAuth;
    this.onMessage = onMessage;
    this.log = log;
    this.now = now;
    this.connect = connect || ((cfg) => {
      const { ImapFlow } = require('imapflow');
      return new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: imapAuth(cfg), logger: false });
    });
    this.parseMessage = parseMessage || ((source) => require('mailparser').simpleParser(source));
    this.timer = null;
    this.status = 'off';
    this.lastError = '';
    this.checking = null;
    this.rerun = false;
    this.deadLetters = [];
    this.lastCursor = null;
  }

  start() {
    this.stop();
    const { intervalMin = 3 } = this.getConfig();
    this.status = 'watching';
    const tick = () => this.check().catch((e) => { this.status = 'error'; this.lastError = e.message; this.log?.(`Gmail: ${e.message}`); });
    tick();
    this.timer = setInterval(tick, Math.max(1, intervalMin) * 60000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; this.status = 'off'; }

  // Serialized: a second call while one is running asks for one rerun and
  // returns the same promise, instead of racing the first check.
  check() {
    if (this.checking) { this.rerun = true; return this.checking; }
    this.checking = (async () => {
      let found = 0;
      do {
        this.rerun = false;
        found += await this._checkOnce();
      } while (this.rerun);
      return found;
    })().finally(() => { this.checking = null; this.rerun = false; });
    return this.checking;
  }

  async _checkOnce() {
    const cfg = { ...this.getConfig(), ...(this.getAuth ? await this.getAuth() : {}) };
    if (!cfg.user || !(cfg.pass || cfg.accessToken)) throw new Error('Gmail address, App Password or Google sign-in missing');
    if (!validAddress(cfg.user)) throw new Error('Gmail address in settings is not an email address');
    const folder = cfg.folder || 'INBOX';
    const lim = { ...MAIL_LIMITS, ...(cfg.limits || {}) };
    const maxAttempts = Math.max(1, cfg.maxAttempts || lim.maxAttempts);
    const client = this.connect(cfg);
    let lock;
    try {
      await client.connect();
      lock = await client.getMailboxLock(folder);
    } catch (e) {
      await client.logout().catch(() => {});
      throw imapError(e);
    }
    let found = 0;
    try {
      const cursor = resolveCursor(cfg, client.mailbox?.uidValidity);
      this.lastCursor = cursor;
      const save = () => {
        const out = { ...cursor, updatedAt: this.now() };
        cfg.saveCursor?.(out);
        cfg.saveLastUid?.(cursor.lastUid); // legacy settings keep working
        this.lastCursor = out;
      };
      if (cursor.reset) this.log?.(`Gmail: ${folder} was renumbered by the server (UIDVALIDITY changed); re-scanning instead of trusting the old position`);
      save(); // bind account/folder/validity even when there is nothing new

      let uids;
      if (cursor.lastUid > 0) {
        // UID-range backfill, no date limit: however long the app was off.
        uids = await client.search({ uid: `${cursor.lastUid + 1}:*` }, { uid: true });
      } else {
        const days = cfg.backfillDays ?? cfg.lookbackDays ?? 3;
        const since = new Date(this.now() - Math.max(0, days) * 86400000);
        uids = await client.search({ since }, { uid: true });
      }
      // IMAP "n:*" always returns the last message even when n is past it.
      const fresh = [...new Set((uids || []).filter((u) => Number.isInteger(u) && u > cursor.lastUid))]
        .sort((a, b) => a - b);

      const advance = (uid) => { cursor.lastUid = Math.max(cursor.lastUid, uid); delete cursor.failures[uid]; save(); };
      const deadLetter = (uid, reason, error) => {
        const info = { uid, account: cursor.account, folder, uidValidity: cursor.uidValidity, reason, error: error?.message || '', at: this.now() };
        this.deadLetters = [...this.deadLetters.slice(-99), info];
        this.log?.(`Gmail: message ${uid} in ${folder} could not be read (${reason}) and was set aside — it is still in Gmail`);
        try { cfg.onDeadLetter?.(info); } catch { /* main's storage must not block mail */ }
        advance(uid);
      };

      for (let i = 0; i < fresh.length; i += lim.batchSize) {
        const batch = fresh.slice(i, i + lim.batchSize);
        // Sizes first, so one huge message is set aside without downloading it.
        const sizes = new Map();
        try {
          for await (const m of client.fetch(batch, { uid: true, size: true }, { uid: true })) sizes.set(m.uid, m.size);
        } catch { /* size is an optimisation; the source cap below still applies */ }
        for (const uid of batch) {
          if (sizes.get(uid) > lim.maxMessageBytes) { deadLetter(uid, `too large (${Math.ceil(sizes.get(uid) / 1048576)} MB)`); continue; }
          try {
            let source = null;
            for await (const msg of client.fetch([uid], { uid: true, source: true }, { uid: true })) source = msg.source;
            if (!source) { advance(uid); continue; } // deleted between search and fetch
            if (source.length > lim.maxMessageBytes) { deadLetter(uid, 'too large'); continue; }
            const delivered = await this._deliver(cfg, cursor, uid, source, lim);
            if (delivered) found++;
            advance(uid);
          } catch (e) {
            cursor.failures[uid] = (cursor.failures[uid] || 0) + 1;
            if (cursor.failures[uid] >= maxAttempts) {
              deadLetter(uid, `failed ${cursor.failures[uid]} times`, e);
              continue;
            }
            save(); // remember the failure count; cursor stays before this message
            throw e;
          }
        }
      }
    } finally {
      lock.release();
      await client.logout().catch(() => {});
    }
    this.status = 'watching';
    this.lastError = '';
    this.lastCheck = this.now();
    return found;
  }

  // Returns true when onMessage was called. Filtered/duplicate mail returns
  // false and still advances the cursor (it was deliberately not a request).
  async _deliver(cfg, cursor, uid, source, lim) {
    const mail = await this.parseMessage(source);
    const from = mail.from?.value?.[0] || {};
    if (!from.address || from.address.toLowerCase() === cfg.user.toLowerCase()) return false;
    if (mail.headers?.has?.('list-unsubscribe') || mail.headers?.has?.('list-id')) return false; // newsletters
    const domains = String(cfg.domains || '').split(/[,\s]+/).filter(Boolean).map((d) => d.toLowerCase().replace(/^@/, ''));
    if (domains.length && !domains.some((d) => from.address.toLowerCase().endsWith('@' + d) || from.address.toLowerCase().endsWith('.' + d))) return false;

    const attachments = Array.isArray(mail.attachments) ? mail.attachments : [];
    let keptBytes = 0;
    const keep = (a, max) => {
      const size = a.size ?? a.content?.length ?? 0;
      if (!Buffer.isBuffer(a.content) || size >= max || keptBytes + size > lim.maxAttachmentBytes) return false;
      keptBytes += size;
      return true;
    };
    const images = attachments
      .filter((a) => imageOk(a) && keep(a, lim.maxImageBytes))
      .slice(0, 5)
      .map((a) => `data:${a.contentType};base64,${a.content.toString('base64')}`);
    // A list of recordings sent as a spreadsheet: read row by row (sheet.js).
    // Macro warnings travel with the file so the UI can warn before opening it.
    const files = attachments
      .filter((a) => isSheet(a.filename, a.contentType) && keep(a, lim.maxSheetBytes))
      .slice(0, 5)
      .map((a) => {
        const name = path.basename(String(a.filename || 'request.xlsx')).slice(0, 200);
        const warnings = sheetWarnings(name, a.content);
        return { name, data: a.content.toString('base64'), warnings, macro: warnings.some((w) => w.code.includes('macro')) };
      });
    // Keep only the new text, not the quoted thread under it.
    const body = String(mail.text || '').slice(0, lim.maxTextChars)
      .split(/\n(?:On .+wrote:|-{2,}\s*Original Message|From: .+)\n/)[0].trim();
    const subject = headerSafe(mail.subject, 500);
    const externalId = mail.messageId
      ? headerSafe(mail.messageId, 300)
      : `uid:${cursor.account}:${cursor.folder}:${cursor.uidValidity ?? ''}:${uid}`;
    if (cfg.reserveExternalId) {
      const reserved = await cfg.reserveExternalId(externalId, { uid, account: cursor.account, folder: cursor.folder, uidValidity: cursor.uidValidity });
      if (reserved === false) return false; // already seen/reserved: do not deliver twice
    }
    const receivedAt = mail.date && Number.isFinite(+mail.date) && +mail.date <= this.now() + 2 * 86400000
      ? +mail.date : this.now();
    await this.onMessage({
      channel: 'email',
      externalId,
      from: { name: headerSafe(from.name, 200) || from.address, address: from.address },
      subject,
      text: [subject, body].filter(Boolean).join('\n\n').slice(0, lim.maxTextChars),
      images,
      files,
      receivedAt,
      reply: {
        messageId: mail.messageId ? headerSafe(mail.messageId, 300) : undefined,
        references: [].concat(mail.references || []).map((r) => headerSafe(r, 300)).filter(Boolean).slice(-20),
        subject,
      },
      mailbox: { account: cursor.account, folder: cursor.folder, uidValidity: cursor.uidValidity, uid },
    });
    return true;
  }
}

module.exports = { sendEmail, GmailWatcher, validAddress, imapError, imapAuth, cursorKey, resolveCursor, MAIL_LIMITS };
