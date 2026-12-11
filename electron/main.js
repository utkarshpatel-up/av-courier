const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, safeStorage, Notification, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { CopyQueue, fmtBytes } = require('./copyqueue');
const { Catalog } = require('./catalog');
const { analyse, searchRequest, requestAsks, recoveryRecord } = require('./extract');
const { sendEmail, GmailWatcher, cursorKey } = require('./mail');
const { WhatsApp } = require('./whatsapp');
const { Notifier, TEMPLATES, fill, firstName, rowLine } = require('./notifier');
const { DriveIndex, nameMatcher } = require('./locate');
const { Remote } = require('./remote');
const { RequestSync, FolderBackend, GmailBackend, findGoogleDrive } = require('./sync');
const { GoogleAuth, readClientFile } = require('./google-auth');
const { senderKey, ignoredReason, ignoredMatch } = require('./senders');
const { readJSONFile, writeJSONFile, quarantineFile, pruneHeld } = require('./statefile');
const { Ocr } = require('./ocr');
const { readSheet, isSheet } = require('./sheet');
const { LogFile, clip } = require('./logfile');
const os = require('os');
const QRCode = require('qrcode');

// Dev check: AVC_SMOKE=<folder> runs the UI on throwaway data and saves screenshots.
if (process.env.AVC_SMOKE) { const d = path.join(process.env.AVC_SMOKE, 'data'); fs.mkdirSync(d, { recursive: true }); app.setPath('userData', d); }
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const DATA = app.getPath('userData');
const ATTACH = path.join(DATA, 'attachments');
fs.mkdirSync(ATTACH, { recursive: true });
const file = (n) => path.join(DATA, n);
// Local log for looking into problems afterwards (electron/logfile.js).
const logf = new LogFile(path.join(DATA, 'logs'));
logf.info(`AV Courier ${app.getVersion()} started on ${process.platform} ${require('os').release()}`);
process.on('uncaughtException', (e) => logf.error('Uncaught', e));
process.on('unhandledRejection', (e) => logf.error('Unhandled promise', e));
// State files: atomic writes with .bak/.bak.2 rotation; a corrupt file is
// quarantined and recovered from its backups, never silently reset. Every
// recovery is surfaced in Activity and state().stateRecovery.
const stateRecoveries = [];
let _recoveriesAnnounced = 0;
const noteRecovery = (r) => {
  stateRecoveries.unshift(r);
  stateRecoveries.splice(50);
  logf.error(`State file ${r.file}: ${r.error}${r.quarantinePath ? ` (kept as ${path.basename(r.quarantinePath)})` : ''}${r.recoveredFrom ? ` — recovered from ${path.basename(r.recoveredFrom)}` : ' — started from defaults'}`);
};
const readJSON = (n, d, opts) => readJSONFile(file(n), d, { ...opts, onRecovery: noteRecovery });
const writeJSON = (n, v) => writeJSONFile(file(n), v);
// Announce recoveries in Activity once activity()/push exist (startup reads
// happen before both). Safe to call repeatedly: each recovery announced once.
function announceRecoveries() {
  const fresh = stateRecoveries.slice(0, stateRecoveries.length - _recoveriesAnnounced).reverse();
  _recoveriesAnnounced = stateRecoveries.length;
  for (const r of fresh) {
    activity(r.recoveredFrom
      ? `Recovered ${r.file} from its backup after it was damaged${r.quarantinePath ? ` (damaged copy kept as ${path.basename(r.quarantinePath)})` : ''}`
      : `⚠ ${r.file} was damaged and could not be recovered${r.quarantinePath ? ` (kept as ${path.basename(r.quarantinePath)})` : ''}: it was restarted from defaults`);
  }
}

const DEFAULTS = {
  copy: { verify: true, conflict: 'skip-same', bufferMB: 4, hash: 'md5' },
  notify: { autoSend: true, templates: {} },
  email: { user: '', watch: false, folder: 'INBOX', intervalMin: 3, domains: '', lastUid: 0, login: 'password', googleClientId: '' },
  whatsapp: { enabled: false, groupWindowMin: 10, verifiedChats: [] },
  ai: { enabled: false },
  reminders: { afterMin: 60 },
  locate: { includeSystemDrive: false, extraRoots: [], depth: 7 },
  remote: { enabled: false, port: 8765 },
  sync: { enabled: false, mode: 'gmail', folder: '', machine: '' },
  catalog: { files: [] },
  recentDest: [],
  ignoredSenders: [], // [{ key, name, channel, at }]: never data requests
  contacts: [],
};
let settings = readJSON('settings.json', {});
for (const [k, v] of Object.entries(DEFAULTS)) settings[k] = typeof v === 'object' && !Array.isArray(v) ? { ...v, ...(settings[k] || {}) } : (settings[k] ?? v);
const saveSettings = () => writeJSON('settings.json', settings);

// Passwords and keys: encrypted with the Windows account (DPAPI via safeStorage).
let secrets = readJSON('secrets.json', {});
const getSecret = (k) => { try { return secrets[k] ? safeStorage.decryptString(Buffer.from(secrets[k], 'base64')) : ''; } catch { return ''; } };
const setSecret = (k, v) => { if (v) secrets[k] = safeStorage.encryptString(v).toString('base64'); else delete secrets[k]; writeJSON('secrets.json', secrets); };

let requests = readJSON('requests.json', []);
// sync: request status shared with your other computers (electron/sync.js), set up below.
let sync = null;
const saveRequests = () => { sync?.noteChanges(); writeJSON('requests.json', requests); push('requests', requests); updateTray(); };

let log = readJSON('activity.json', []);
function activity(text) {
  logf.info(text);
  log.unshift({ at: Date.now(), text });
  log = log.slice(0, 500);
  writeJSON('activity.json', log);
  push('activity', log);
}

// ---------------------------------------------------------------- intake recovery
// Messages intake suppresses, groups or discards are held here (bounded,
// persisted) so nothing vanishes silently: restore / split / merge / dismiss
// from the Requests page. Records carry attachment names/counts only, so a
// restore is text-only (noted in the restored request's history).
let intakeRecovery = readJSON('intake-recovery.json', []);
if (!Array.isArray(intakeRecovery)) intakeRecovery = [];
function saveIntakeRecovery() {
  const { kept, dropped } = pruneHeld(intakeRecovery, { max: 200, maxAgeMs: 90 * 86400000 });
  intakeRecovery = kept;
  // Also bound total held text, oldest dropped first.
  let chars = intakeRecovery.reduce((a, r) => a + String(r.text || '').length, 0);
  while (chars > 2 * 1024 * 1024 && intakeRecovery.length > 1) chars -= String(intakeRecovery.pop().text || '').length;
  if (dropped) logf.warn(`Intake recovery pruned ${dropped} old held message(s)`);
  writeJSON('intake-recovery.json', intakeRecovery);
  push('intakeRecovery', intakeRecovery);
}
function recordIntake(msg, reason, extra = {}) {
  const rec = recoveryRecord(msg, reason, extra);
  const existing = intakeRecovery.find((r) => r.id === rec.id);
  if (existing) {
    existing.at = rec.at;
    existing.seenCount = (existing.seenCount || 1) + 1;
    if (rec.detail) existing.detail = rec.detail;
    intakeRecovery = [existing, ...intakeRecovery.filter((r) => r !== existing)];
    saveIntakeRecovery();
    return existing;
  }
  rec.seenCount = 1;
  intakeRecovery.unshift(rec);
  saveIntakeRecovery();
  return rec;
}

// ---------------------------------------------------------------- gmail state
// Cursors per account+folder (mail.js), dead letters, and the persisted
// external-id reservation set: an id is reserved before analysis, so a crash
// or re-read cannot create the same request twice.
let gmailState = readJSON('gmail-state.json', { cursors: {}, deadLetters: [], reserved: {} });
if (!gmailState || typeof gmailState !== 'object' || Array.isArray(gmailState)) gmailState = { cursors: {}, deadLetters: [], reserved: {} };
gmailState.cursors = gmailState.cursors && typeof gmailState.cursors === 'object' ? gmailState.cursors : {};
gmailState.deadLetters = Array.isArray(gmailState.deadLetters) ? gmailState.deadLetters : [];
gmailState.reserved = gmailState.reserved && typeof gmailState.reserved === 'object' ? gmailState.reserved : {};
// Ids reserved by the Gmail watcher for the delivery now in flight: incoming()
// must accept those, and suppress any other already-reserved id.
const justReserved = new Set();
function saveGmailState() {
  gmailState.deadLetters = pruneHeld(gmailState.deadLetters, { max: 100, maxAgeMs: 180 * 86400000 }).kept;
  const entries = Object.entries(gmailState.reserved)
    .filter(([, at]) => Number.isFinite(at) && Date.now() - at <= 180 * 86400000)
    .sort((a, b) => b[1] - a[1]).slice(0, 5000);
  gmailState.reserved = Object.fromEntries(entries);
  writeJSON('gmail-state.json', gmailState);
}
function reserveExternalId(id, meta = {}) {
  if (!id) return true;
  if (gmailState.reserved[id]) {
    // Already reserved. If it never became a request or a held intake record
    // (crash between reserving and intake), surface it instead of losing it:
    // the mail itself is still in Gmail.
    const known = requests.some((r) => r.externalId === id) || intakeRecovery.some((r) => r.externalId === id);
    if (!known && !gmailState.deadLetters.some((d) => d.externalId === id)) {
      gmailState.deadLetters.unshift({ at: Date.now(), externalId: id, uid: meta.uid ?? null,
        account: meta.account || '', folder: meta.folder || '',
        reason: 'reserved before intake but never became a request (the app may have stopped mid-read); the mail is still in Gmail', error: '' });
      saveGmailState();
      activity(`⚠ A Gmail message (uid ${meta.uid ?? '?'}) was reserved but never became a request; it is still in Gmail — see dead letters`);
      push('status', channelStatus());
    }
    return false;
  }
  gmailState.reserved[id] = Date.now();
  justReserved.add(id);
  saveGmailState();
  return true;
}

let catalog = new Catalog();
const ocr = new Ocr(DATA);
// A saved catalogue that no longer validates is quarantined and recovered
// from catalog.json.bak/.bak.2 (readJSONFile's validate hook), not silently
// dropped. The rollback copy from the last import is restored too, so
// "Undo last import" survives a restart.
{
  const saved = readJSON('catalog.json', null, { validate: (c) => { if (c) Catalog.fromJSON(c); } });
  if (saved) { try { catalog = Catalog.fromJSON(saved); } catch (e) { noteRecovery({ file: 'catalog.json', at: Date.now(), error: e.message, quarantinePath: quarantineFile(file('catalog.json')), recoveredFrom: null }); } }
  const rollback = readJSON('catalog-rollback.json', null);
  if (rollback) {
    try { catalog.setRollback(rollback); }
    catch (e) { noteRecovery({ file: 'catalog-rollback.json', at: Date.now(), error: e.message, quarantinePath: quarantineFile(file('catalog-rollback.json')), recoveredFrom: null }); writeJSON('catalog-rollback.json', null); }
  }
}
// Persist the live catalogue and its rollback copy together, always.
function persistCatalog() {
  writeJSON('catalog.json', catalog.toJSON());
  writeJSON('catalog-rollback.json', catalog.rollbackSnapshot());
  settings.catalog.files = catalog.files;
  saveSettings();
}
const catalogStats = () => ({ ...catalog.stats(), rollbackAvailable: !!catalog.rollbackInfo() });

let win, tray;
let remote = null; // phone remote, set up below the api
const push = (ch, data) => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data);
  if (['queue', 'requests', 'activity', 'status', 'sends'].includes(ch)) remote?.broadcast(ch, data);
};
announceRecoveries();
const toast = (title, body, onClick) => {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => { showWin(); onClick?.(); });
  n.show();
};

// ---------------------------------------------------------------- copy queue
const queue = new CopyQueue({ statePath: file('queue.json'), settings: () => settings.copy });
queue.on('update', (s) => { push('queue', s); updateTray(s); });
queue.on('error', (e) => activity(`Queue error: ${e.message}`));
// Jobs removed while running vanish without a job-finished event: watch for
// the disappearance so the linked request/item does not stay "copying".
const pendingRemovals = new Map(); // jobId -> { requestId, itemId, name }
queue.on('update', (snap) => {
  for (const [jobId, info] of [...pendingRemovals]) {
    if (snap.jobs.some((j) => j.id === jobId)) continue;
    pendingRemovals.delete(jobId);
    const req = requests.find((r) => r.id === info.requestId);
    if (!req) continue;
    const item = req.checklist?.items.find((i) => i.id === info.itemId);
    if (item && item.status === 'copying') Object.assign(item, { status: 'waiting', note: 'Copy removed' });
    if (!['closed', 'dismissed', 'delivered', 'replied'].includes(req.status)) req.status = 'attention';
    req.history.push({ at: Date.now(), text: `Copy removed: ${info.name}` });
    saveRequests();
  }
});

queue.on('job-finished', async (job) => {
  const ok = job.status === 'done';
  // The same finish replayed (restart, duplicate event) must not re-tell
  // anyone or duplicate history: sends are idempotent, and so is this.
  const live0 = queue.get(job.id);
  const finishKey = `${job.status}:${job.finishedAt || ''}:${job.done}/${job.count}:${job.failed || 0}:gen${job.notifyGeneration || 0}`;
  if (live0?.completionHandled === finishKey && job.status !== 'cancelled') return;
  if (live0) { live0.completionHandled = finishKey; queue._changed(true); }
  activity(`${ok ? 'Finished' : job.status === 'cancelled' ? 'Cancelled' : 'Failed'}: ${job.name} (${job.done}/${job.count} files, ${fmtBytes(job.bytesTotal)})`);
  // A report failure (disk full, folder gone) must never block telling the
  // requester or updating the request.
  try { writeReport(job); } catch (e) { activity(`Could not write the copy report for ${job.name}: ${e.message}`); logf.error('Report failed', e); }
  const req = requests.find((r) => r.id === job.requestId);
  if (job.status === 'cancelled') {
    const it = req?.checklist?.items.find((i) => i.id === job.itemId);
    if (req) {
      if (it) Object.assign(it, { status: 'waiting', note: 'Copy cancelled' });
      req.history.push({ at: Date.now(), text: `Copy cancelled: ${job.name}` });
      if (it) await checklistProgress(req);
      else if (!['closed', 'dismissed', 'delivered', 'replied'].includes(req.status)) req.status = 'attention';
      saveRequests();
    }
    tell('Copy cancelled', job.name, false, () => push('go', 'queue'));
    return;
  }
  const totals = queue._totals(queue.get(job.id) || job);
  const summary = `${job.name}: ${totals.done} of ${totals.count} files${totals.failed ? `, ${totals.failed} failed` : ''}${totals.skipped ? `, ${totals.skipped} skipped (${totals.skippedVerified} verified, ${totals.skippedUnverified} unverified)` : ''}, ${totals.verified} verified`;
  logf.info(`Job ${job.status}`, { id: job.id, name: job.name, dest: job.dest, done: job.done, count: job.count, failed: job.failed, notify: (job.notify || []).map((n) => `${n.channel}:${n.chat || n.address || n.name}`), autoSend: job.autoSend });
  // One item of a request's checklist: tick it, and tell the requester once every item is through.
  const item = req?.checklist?.items.find((i) => i.id === job.itemId);
  if (item) {
    Object.assign(item, ok ? { status: 'done', note: '' } : { status: 'failed', note: `${job.failed || job.count - job.done} of ${job.count} files failed` });
    req.history.push({ at: Date.now(), text: `${ok ? '✓' : '✗'} ${item.title}` });
    await checklistProgress(req);
    if (!req.checklist.sentAt && !req.pendingSendIds?.length) tell(ok ? 'Copy finished' : 'Copy finished with errors', summary, ok, () => push('open-request', req.id));
    return saveRequests();
  }
  if (req) { req.status = ok ? 'ready' : 'attention'; req.history.push({ at: Date.now(), text: `Copy ${ok ? 'finished' : 'had errors'}: ${job.name}` }); saveRequests(); }
  if (job.notify?.length && (job.autoSend ?? settings.notify.autoSend) && ok) {
    let results;
    try {
      results = await notifier.jobFinished({ ...job, ...totals }, { context: { kind: 'job', jobId: job.id, requestId: job.requestId || '' } });
    } catch (e) {
      activity(`Could not tell ${job.notify.map((n) => n.name).join(', ')}: ${e.message}`);
      results = job.notify.map((n) => ({ to: n.name, sent: false, pending: false, status: 'failed', error: e.message }));
    }
    const allSent = results.length && results.every((r) => r.sent);
    const anyPending = results.some((r) => r.pending);
    tell(allSent ? 'Copy finished, message delivered'
      : anyPending ? 'Copy finished, message NOT confirmed sent' : 'Copy finished, message NOT sent',
      [summary, ...sendSummaryLines(results)].join('\n'), allSent, () => push('go', 'queue'));
  } else if (ok && job.notify?.length) tell('Copy finished', `${summary}\nNot sent automatically: press Notify now to tell ${job.notify.map((n) => n.name).join(', ')}`, true, () => push('go', 'queue'));
  else tell(ok ? 'Copy finished' : 'Copy finished with errors', `${summary}${ok ? '\nNo one to tell' : ''}`, ok, () => push('go', 'queue'));
  if (req) saveRequests();
});
const ROUTES = { 'whatsapp-web': 'WhatsApp on this PC', email: 'email', 'phone-reply': 'sent from the phone', 'phone-opened': 'opened on the phone', 'phone-tap-to-send': 'tap-to-send on the phone', manual: 'marked sent by hand' };
// An alert here and on the paired phone: the copy is through, and whether the message went.
function tell(title, body, ok, onClick) {
  toast(title, body, onClick);
  remote?.broadcast('notice', { title, body, ok, at: Date.now() });
}

function writeReport(job) {
  const dir = path.join(DATA, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const csv = ['Source,Destination,Size,Status,MD5,Verified,Note']
    .concat(job.files.filter((f) => f.status !== 'removed').map((f) => [f.src, f.target || '', f.size, f.status, f.hash || '', f.verified ? 'yes' : '', f.error || f.note || ''].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')));
  const name = `${new Date(job.finishedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')} ${job.name.replace(/[\\/:*?"<>|]/g, '_')}.csv`;
  fs.writeFileSync(path.join(dir, name), csv.join('\r\n'));
  const live = queue.get(job.id);
  if (live) live.report = path.join(dir, name);
}

// ---------------------------------------------------------------- channels
// Gmail login: an App Password, or "Sign in with Google" (electron/google-auth.js).
const google = new GoogleAuth({
  client: () => ({ id: settings.email.googleClientId, secret: getSecret('googleClient') }),
  tokens: { load: () => { try { return JSON.parse(getSecret('googleTokens') || 'null'); } catch { return null; } }, save: (t) => setSecret('googleTokens', t ? JSON.stringify(t) : '') },
  openUrl: (u) => shell.openExternal(u),
});
const useGoogle = () => settings.email.login === 'google';
const mailAuth = async () => (useGoogle() ? { accessToken: await google.token() } : { pass: getSecret('gmail') });
// Signed in with Google, the mailbox is always that account's.
const mailUser = () => (useGoogle() && google.email) || settings.email.user;
const mailReady = () => !!mailUser() && (useGoogle() ? google.signedIn : !!getSecret('gmail'));
const mailCfg = () => ({
  ...settings.email, user: mailUser(),
  cursors: gmailState.cursors,
  saveCursor: (cursor) => {
    gmailState.cursors[cursorKey(cursor.account, cursor.folder)] = cursor;
    saveGmailState();
    if (settings.email.lastUid !== cursor.lastUid) { settings.email.lastUid = cursor.lastUid; saveSettings(); }
  },
  // Legacy hook the watcher still calls after saveCursor: memory only, the
  // cursor above is the persisted truth.
  saveLastUid: (u) => { settings.email.lastUid = u; },
  onDeadLetter: (info) => {
    gmailState.deadLetters.unshift({ at: info.at || Date.now(), uid: info.uid, account: info.account,
      folder: info.folder, uidValidity: info.uidValidity, reason: info.reason, error: info.error || '' });
    saveGmailState();
    push('status', channelStatus());
  },
  reserveExternalId,
});
const sendMail = async (o) => sendEmail({ user: mailUser(), ...(await mailAuth()), ...o });
const gmail = new GmailWatcher({ getConfig: mailCfg, getAuth: mailAuth, onMessage: (m) => incoming(m), log: activity });
const whatsapp = new WhatsApp({
  onMessage: (m) => incoming(m),
  onStatus: (s) => { logf.info(`WhatsApp Web: ${s}`); push('status', channelStatus()); if (s === 'ready') activity('WhatsApp connected'); },
  // Chats with a verified-business badge: their messages are never data requests.
  onVerified: (chats) => {
    const known = new Set(settings.whatsapp.verifiedChats);
    const fresh = chats.filter((c) => !known.has(c));
    if (!fresh.length) return;
    settings.whatsapp.verifiedChats = [...known, ...fresh].slice(-500);
    saveSettings();
    activity(`Verified business${fresh.length > 1 ? 'es' : ''} on WhatsApp, never treated as requests: ${fresh.join(', ')}`);
    const lists = senderLists();
    const hit = requests.filter((r) => !['dismissed', 'replied', 'delivered', 'closed'].includes(r.status) && ignoredReason(r, lists));
    for (const r of hit) { r.status = 'dismissed'; r.history.push({ at: Date.now(), text: 'Verified business: never a request' }); }
    if (hit.length) saveRequests();
    ignoredChanged();
  },
  log: activity,
  // Last preview seen per chat, so messages that came while the PC was off are caught too.
  store: { load: () => readJSON('whatsapp-seen.json', null), save: (m) => writeJSON('whatsapp-seen.json', m) },
  // Every chat's name, for picking who to tell when a copy finishes.
  chatStore: { load: () => readJSON('whatsapp-chats.json', []), save: (l) => writeJSON('whatsapp-chats.json', l) },
});
// Day folders ("3034 Dt-15 Sep 2026") on whatever drives are plugged in.
const drives = new DriveIndex({
  getConfig: () => settings.locate, log: activity,
  // What each LTO tape holds, remembered after its one manual scan.
  store: { load: () => readJSON('tapes.json', {}), save: (t) => writeJSON('tapes.json', t) },
});
// The tape (if any) a path is on.
const tapeFor = (p) => [...drives.drives.values()].find((d) => d.tape && path.resolve(p).toUpperCase().startsWith(path.resolve(d.root).toUpperCase()));
const withDisk = (rows) => rows.map((r) => ({ ...r, found: drives.find(r) }));
const findRows = (q, limit) => withDisk(catalog.search(q, limit));

// A request's matches (a list of recordings item by item: extract.js searchRequest).
const matchRequest = (text, a) => withDisk(searchRequest(catalog, text, a));
// The request's words plus the words read from its pictures.
// The request's words, the words read from its pictures, and the rows of its spreadsheets.
const requestText = (r) => [r.text, ...Object.values(r.ocr || {}), ...Object.values(r.sheets || {}).map((s) => s.text)].filter(Boolean).join('\n\n');
function refreshFound() {
  for (const r of requests) if (r.matches?.length && !['closed', 'dismissed'].includes(r.status)) r.matches = withDisk(r.matches);
  saveRequests();
  push('status', channelStatus());
}

const notifier = new Notifier({
  getTemplates: () => settings.notify.templates, sendEmail: sendMail, whatsapp, log: activity, trace: logf,
  // Persistent send outbox: a completion message survives restarts, is never
  // sent twice for the same job/recipient, and pending sends stay visible
  // until a person confirms them.
  outboxStore: { load: () => readJSON('send-outbox.json', []), save: (rows) => writeJSON('send-outbox.json', rows) },
  onChange: (snap) => { push('sends', notifier.pendingSends()); reconcileSend(snap); },
});

const SEND_WORDS = {
  sent: 'sent', 'opened-unconfirmed': 'opened on the phone, not confirmed sent (tap Send there, then mark it sent)',
  'tap-to-send-pending': 'waiting for a tap on the phone to send', ambiguous: 'not confirmed: check whether it went',
  failed: 'not sent', queued: 'queued to send', sending: 'sending', cancelled: 'cancelled',
};
const hashText = (t) => crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 16);
// One history line per send outcome, however often reconciliation runs.
function noteOnce(req, key, text) {
  req.sendNotes = req.sendNotes || [];
  if (req.sendNotes.includes(key)) return false;
  req.sendNotes = [...req.sendNotes, key].slice(-80);
  req.history.push({ at: Date.now(), text });
  return true;
}
function refreshPendingSends(req) {
  const mine = notifier.pendingSends().filter((x) => x.context?.requestId === req.id);
  req.pendingSendIds = mine.map((x) => x.id);
  req.sendStatus = mine.length ? mine[0].status : null;
  return mine;
}
// The one place send outcomes touch request/job state. Only a confirmed
// 'sent' marks delivered/replied or sets checklist.sentAt; opened,
// tap-to-send, ambiguous and failed keep the request open (and reminding).
let _reconciling = false;
function reconcileSend(snap) {
  if (!snap || _reconciling) return;
  const ctx = snap.context || {};
  const req = ctx.requestId ? requests.find((r) => r.id === ctx.requestId) : null;
  _reconciling = true;
  try {
    let dirty = false;
    if (ctx.kind === 'job' && ctx.jobId) {
      const live = queue.get(ctx.jobId);
      if (live) {
        const rk = `${snap.recipient?.channel}:${snap.recipient?.chat || snap.recipient?.address || snap.to}`;
        const entry = { to: snap.to, recipientKey: rk, ok: snap.sent, sent: snap.sent, pending: snap.pending, status: snap.status,
          route: snap.route, sendId: snap.id, error: snap.error, attempts: snap.attempts, actions: snap.actions };
        const list = Array.isArray(live.notified) ? live.notified.filter((n) => n.sendId !== snap.id && n.recipientKey !== rk) : [];
        live.notified = [...list, entry];
        queue._changed(true);
      }
    }
    if (!req) return;
    const before = JSON.stringify([req.status, req.pendingSendIds, req.checklist?.sentAt]);
    refreshPendingSends(req);
    if (snap.status === 'sent') {
      noteOnce(req, `${snap.id}:sent`, `✓ Told ${snap.to}${snap.route ? ` (${ROUTES[snap.route] || snap.route})` : ''}`);
      if (ctx.kind === 'checklist' && req.checklist) {
        const siblings = notifier.listOutbox({ limit: 500 }).filter((x) => x.context?.completionKey === ctx.completionKey);
        if (new Set(siblings.filter((x) => x.sent).map((x) => `${x.recipient?.channel}:${x.recipient?.chat || x.recipient?.address || x.to}`)).size >= (ctx.recipientCount || 1) && !req.checklist.sentAt) {
          req.checklist.sentAt = Date.now();
          req.checklist.pendingSendIds = [];
          if (!['closed', 'dismissed'].includes(req.status)) req.status = ctx.allDone ? 'delivered' : 'replied';
        }
      } else if (ctx.kind === 'job') {
        const live = queue.get(ctx.jobId);
        const recipients = new Set((live?.notify || []).map((n) => `${n.channel}:${n.chat || n.address || n.name}`));
        const told = new Set((live?.notified || []).filter((n) => n.sent).map((n) => n.recipientKey));
        if (live?.status === 'done' && recipients.size && [...recipients].every((n) => told.has(n))
          && !['closed', 'dismissed'].includes(req.status)) req.status = 'delivered';
      } else if (ctx.kind === 'reply' && !['closed', 'dismissed', 'delivered'].includes(req.status)) {
        req.status = 'replied';
      }
    } else if (['opened-unconfirmed', 'tap-to-send-pending', 'ambiguous', 'failed'].includes(snap.status)) {
      noteOnce(req, `${snap.id}:${snap.status}`,
        `${snap.status === 'failed' ? '✗' : '…'} Message to ${snap.to} ${SEND_WORDS[snap.status]}${snap.error ? `: ${snap.error}` : ''}`);
      if (ctx.kind === 'checklist' && req.checklist) {
        req.checklist.pendingSendIds = notifier.pendingSends()
          .filter((x) => x.context?.completionKey === ctx.completionKey).map((x) => x.id);
      }
      // Never delivered/replied on an unconfirmed send; keep it in front of
      // the user (attention) unless a copy is still running for it.
      if (!['closed', 'dismissed', 'delivered', 'replied', 'copying'].includes(req.status)) req.status = 'attention';
      else if (['delivered', 'replied'].includes(req.status) && ctx.kind !== 'reply') req.status = 'attention';
    }
    refreshPendingSends(req);
    dirty = JSON.stringify([req.status, req.pendingSendIds, req.checklist?.sentAt]) !== before;
    if (dirty) saveRequests();
  } finally { _reconciling = false; }
}
function sendSummaryLines(results) {
  return results.map((r) => (r.sent
    ? `✓ Told ${r.to}${r.route ? ` (${ROUTES[r.route] || r.route})` : ''}`
    : `${r.pending ? '…' : '✗'} ${r.to}: ${SEND_WORDS[r.status] || r.status}${r.error ? ` — ${r.error}` : ''}`));
}

function channelStatus() {
  return {
    whatsapp: whatsapp.status,
    gmail: { status: gmail.status, error: gmail.lastError, lastCheck: gmail.lastCheck, deadLetters: gmailState.deadLetters.slice(0, 20), deadLetterCount: gmailState.deadLetters.length, hasPassword: !!getSecret('gmail'), login: settings.email.login, google: { signedIn: google.signedIn, email: google.email, hasClient: !!(settings.email.googleClientId && getSecret('googleClient')) } },
    ai: { hasKey: !!getSecret('anthropic') },
    drives: drives.status(),
    sync: sync && settings.sync.enabled ? sync.info() : null,
    phone: { on: !!remote?.server, online: remote?.devices().filter((d) => d.online).length || 0, paired: remote?.devices().length || 0 },
  };
}

// ---------------------------------------------------------------- requests
function saveImages(images) {
  return images.map((d) => {
    const m = /^data:image\/(\w+);base64,(.+)$/.exec(d);
    if (!m) return null;
    const p = path.join(ATTACH, `${crypto.randomBytes(8).toString('hex')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    fs.writeFileSync(p, Buffer.from(m[2], 'base64'));
    return p;
  }).filter(Boolean);
}

// Spreadsheets sent with a request: kept beside the pictures, under their own names.
// files: [{ name, data (base64) }] from a mail, or paths picked or dropped on this computer.
function saveFiles(files) {
  return (files || []).map((f) => {
    const name = path.basename(typeof f === 'string' ? f : f.name || 'request.xlsx').replace(/[\\/:*?"<>|]/g, '_');
    if (!isSheet(name)) return null;
    const p = path.join(ATTACH, `${crypto.randomBytes(4).toString('hex')} ${name}`);
    if (typeof f === 'string') fs.copyFileSync(f, p); else fs.writeFileSync(p, Buffer.from(f.data, 'base64'));
    return p;
  }).filter(Boolean);
}
const fileName = (p) => path.basename(p).replace(/^[0-9a-f]{8} /, '');

const imageData = (p) => `data:image/${path.extname(p).slice(1).replace('jpg', 'jpeg')};base64,${fs.readFileSync(p).toString('base64')}`;

async function analyseRequest(req) {
  const apiKey = settings.ai.enabled ? getSecret('anthropic') : '';
  const files = req.images.filter(fs.existsSync);
  const images = files.map(imageData);
  // The words in its pictures, read on this computer (once per picture), so a screenshot or
  // a photo of a monitor is understood without Claude too.
  req.ocr = req.ocr || {};
  for (const f of files.slice(0, 5)) {
    if (req.ocr[f] != null) continue;
    try { req.ocr[f] = await ocr.read(f); } catch (e) { req.ocr[f] = ''; activity(`Could not read the picture from ${req.from.name}: ${e.message}`); }
  }
  // The rows of its spreadsheets, read once per file.
  req.sheets = req.sheets || {};
  for (const f of (req.files || []).filter(fs.existsSync)) {
    if (req.sheets[f] != null) continue;
    try { req.sheets[f] = readSheet(f); } catch (e) { req.sheets[f] = { text: '', rows: 0, sheets: [], error: e.message }; activity(`Could not read the spreadsheet ${fileName(f)} from ${req.from.name}: ${e.message}`); }
  }
  const text = requestText(req);
  req.analysis = await analyse({ text, images, apiKey });
  const a = req.analysis;
  req.matches = matchRequest(text, a);
  redraft(req);
  if (a.aiError) activity(`Claude could not read the request from ${req.from.name}: ${a.aiError}`);
}

const senderLists = () => ({ verified: settings.whatsapp.verifiedChats, ignored: settings.ignoredSenders });
// The lists went to the phone too, so it filters its own notifications the same way.
function ignoredChanged() { remote?.broadcast('ignored', senderLists()); push('status', channelStatus()); }

// Build (and analyse) a request object without inserting it, so intake can
// still discard it as small talk and restore can force it in.
async function buildRequest(msg, historyText) {
  const now = Date.now();
  const req = {
    id: crypto.randomBytes(6).toString('hex'),
    channel: msg.channel, externalId: msg.externalId, from: msg.from, subject: msg.subject || '',
    text: msg.text, images: saveImages(msg.images || []), files: saveFiles(msg.files), hasMedia: !!msg.hasMedia,
    receivedAt: msg.receivedAt || now, lastAt: now, reply: msg.reply || null,
    status: 'new', jobIds: [], history: [{ at: now, text: historyText || `Received on ${msg.channel}` }],
  };
  await analyseRequest(req);
  return req;
}
async function insertRequest(req, { announceIt = true } = {}) {
  requests.unshift(req);
  requests = requests.slice(0, 2000);
  saveRequests();
  // Already dealt with on another computer? Then it arrives marked, without an alert.
  if (sync?.pending.length) await sync.poll();
  if (announceIt && req.status === 'new' && req.channel !== 'manual') announce(req);
  return req;
}

// Every suppression path records a held intake-recovery record first (see
// recordIntake): duplicate, ignored/verified sender, 7-day repeat, grouped
// follow-up, low-score discard. opts.onSuppressed({ reason, intakeId,
// relatedRequestId }) lets the phone path acknowledge definitively.
async function incoming(msg, opts = {}) {
  const reservedHere = !!(msg.externalId && justReserved.has(msg.externalId));
  try {
    return await incomingInner(msg, opts);
  } catch (e) {
    // Analysis failed after the Gmail watcher reserved this id: release the
    // reservation so the watcher's retry (and eventual dead-letter) can run
    // instead of the message being skipped as already-seen.
    if (reservedHere && msg.externalId) { delete gmailState.reserved[msg.externalId]; saveGmailState(); }
    recordIntake(msg, 'analysis-failed', { detail: e.message });
    throw e;
  } finally {
    if (msg.externalId) justReserved.delete(msg.externalId);
  }
}

async function incomingInner(msg, opts = {}) {
  const suppress = (reason, extra = {}) => {
    const rec = recordIntake(msg, reason, extra);
    opts.onSuppressed?.({ reason, intakeId: rec.id, relatedRequestId: extra.relatedRequestId || null });
    return null;
  };
  // Persisted reservation set, checked before any analysis: an id reserved by
  // an earlier delivery (not the one in flight) is a duplicate.
  if (msg.externalId && gmailState.reserved[msg.externalId] && !justReserved.has(msg.externalId)) {
    return suppress('duplicate-suppressed', {
      relatedRequestId: requests.find((r) => r.externalId === msg.externalId)?.id || null,
      detail: 'external id already reserved',
    });
  }
  const dupReq = msg.externalId ? requests.find((r) => r.externalId === msg.externalId) : null;
  if (dupReq) return suppress('duplicate-suppressed', { relatedRequestId: dupReq.id, detail: 'same external id as an existing request' });
  // Verified businesses and ignored senders: never data requests.
  const ignored = ignoredMatch(msg, senderLists());
  if (ignored.reason) {
    return suppress(ignored.reason === 'verified business' ? 'verified-business' : 'ignored-sender',
      { detail: ignored.strength === 'name-only' ? 'matched by sender name only' : ignored.reason });
  }
  const now = Date.now();
  // Already have it (same chat, same words): a re-read of the chat list must not add it again.
  const same = (s) => String(s || '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  // A spreadsheet sent on its own (from the phone) is always a request of its own.
  const sheetOnly = !!msg.files?.length && !String(msg.text || '').trim();
  if (msg.channel === 'whatsapp' && !sheetOnly) {
    const repeat = requests.find((r) => r.channel === 'whatsapp' && r.from.chat === msg.from.chat && same(msg.text) && same(r.text).includes(same(msg.text)) && now - r.receivedAt < 7 * 86400000);
    if (repeat) return suppress('duplicate-suppressed', { relatedRequestId: repeat.id, detail: 'same words from this chat within 7 days' });
  }

  // People send a request over several WhatsApp messages: join them. The
  // follow-up is also held for recovery, so it can be split back out.
  if (msg.channel === 'whatsapp' && !sheetOnly) {
    const open = requests.find((r) => r.channel === 'whatsapp' && r.from.chat === msg.from.chat && ['new', 'maybe'].includes(r.status) && now - r.lastAt < settings.whatsapp.groupWindowMin * 60000);
    // The same message can come twice (notification, then chat list): keep it once.
    const dup = open && msg.text && open.text.replace(/\s+/g, ' ').includes(msg.text.replace(/\s+/g, ' ').slice(0, 80));
    if (dup) return suppress('duplicate-suppressed', { relatedRequestId: open.id, detail: 'already part of the grouped request' });
    if (open) {
      const rec = recordIntake(msg, 'grouped-follow-up', { relatedRequestId: open.id, detail: `grouped into the open request from ${open.from.name}` });
      opts.onSuppressed?.({ reason: 'grouped-follow-up', intakeId: rec.id, relatedRequestId: open.id });
      open.text += '\n' + msg.text;
      open.lastAt = now;
      open.hasMedia = open.hasMedia || msg.hasMedia;
      if (msg.externalId && !gmailState.reserved[msg.externalId]) { gmailState.reserved[msg.externalId] = now; saveGmailState(); }
      await analyseRequest(open);
      if (open.status === 'maybe' && open.analysis.isRequest) { open.status = 'new'; announce(open); }
      saveRequests();
      return open;
    }
  }

  const req = await buildRequest(msg);
  if (!req.analysis.isRequest) {
    // forced: read from a picture on the phone, so someone chose to add it.
    const chosen = msg.channel === 'manual' || msg.forced;
    if (chosen || req.images.length || req.files.length || req.analysis.score >= 15) req.status = chosen ? 'new' : 'maybe';
    else {
      // Small talk: "ok", "thanks" — held for recovery, attachments not kept.
      const held = suppress('low-score', { score: req.analysis.score, summary: req.analysis.summary, detail: 'read as small talk, not a data request' });
      for (const f of [...req.images, ...req.files]) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
      return held;
    }
  }
  if (msg.externalId && msg.channel !== 'manual' && !gmailState.reserved[msg.externalId]) {
    gmailState.reserved[msg.externalId] = now;
    saveGmailState();
  }
  return insertRequest(req);
}

// Restore a held intake record as its own request, forced in whatever its
// score or sender. Text-only: records keep attachment names/counts, not the
// attachments themselves.
async function requestFromIntake(rec, historyText) {
  const clash = rec.externalId && requests.some((r) => r.externalId === rec.externalId);
  const req = await buildRequest({
    channel: rec.channel, externalId: clash ? `${rec.externalId}#restored-${Date.now()}` : rec.externalId,
    from: { name: rec.from.name, chat: rec.from.chat || undefined, address: rec.from.address || undefined },
    subject: rec.subject, text: rec.text, images: [], files: [], hasMedia: rec.hasMedia,
    receivedAt: rec.receivedAt, forced: true,
  }, historyText);
  const missing = [
    rec.imageCount ? `${rec.imageCount} picture(s) were not kept` : '',
    rec.fileNames?.length ? `spreadsheet(s) ${rec.fileNames.join(', ')} were not kept` : '',
  ].filter(Boolean);
  if (missing.length) req.history.push({ at: Date.now(), text: `Restored from held intake text only: ${missing.join('; ')} — ask the sender to send them again if needed` });
  req.status = 'new';
  return insertRequest(req, { announceIt: false });
}
const intakeById = (id) => {
  const rec = intakeRecovery.find((r) => r.id === id);
  if (!rec) throw new Error('Held message not found (it may already have been restored or dismissed)');
  return rec;
};
const dropIntake = (rec) => { intakeRecovery = intakeRecovery.filter((r) => r !== rec); saveIntakeRecovery(); };

function announce(req) {
  activity(`Request from ${req.from.name} (${req.channel}): ${req.analysis.summary}`);
  toast(`Data request: ${req.from.name}`, `${req.analysis.summary}${req.matches.length ? `\nBest match: ${rowLine(req.matches[0]).slice(2, 120)}` : ''}`, () => push('open-request', req.id));
}

// Search the catalogue again with what was read from the request.
const rematch = (r) => { if (r.analysis) { r.matches = matchRequest(requestText(r), r.analysis); redraft(r); } };
// The draft follows the request's words until you change it; an approved list is yours.
function redraft(r) { if (!r.checklist || (r.checklist.state === 'draft' && !r.checklist.edited)) r.checklist = draftChecklist(r); }

const reqById = (id) => { const r = requests.find((x) => x.id === id); if (!r) throw new Error('Request not found'); return r; };
const openRequests = () => requests.filter((r) => ['new', 'attention'].includes(r.status));

// Anything left unanswered keeps coming back until it is dealt with.
setInterval(() => {
  // Unanswered requests, plus any request whose message is still unconfirmed
  // or failed: only a confirmed send stops the reminders.
  const waiting = requests.filter((r) => ['new', 'attention'].includes(r.status)
    || (r.pendingSendIds?.length && !['closed', 'dismissed', 'delivered', 'replied'].includes(r.status)));
  const due = waiting.filter((r) => Date.now() - r.receivedAt > settings.reminders.afterMin * 60000 && Date.now() - (r.remindedAt || 0) > settings.reminders.afterMin * 60000);
  if (!due.length) return;
  due.forEach((r) => { r.remindedAt = Date.now(); });
  writeJSON('requests.json', requests);
  const oldest = Math.max(...due.map((r) => Date.now() - r.receivedAt));
  toast(`${due.length} data request${due.length > 1 ? 's' : ''} waiting`, `${due.map((r) => r.pendingSendIds?.length ? `${r.from.name} (message not confirmed sent)` : r.from.name).slice(0, 4).join(', ')}. Oldest: ${Math.round(oldest / 3600000)} h`, () => push('go', 'requests'));
}, 5 * 60000);

function recipientFor(req) {
  if (req.channel === 'email') return { channel: 'email', name: req.from.name, address: req.from.address, reply: req.reply };
  // quote: their message, so the reply shows which request it answers.
  if (req.channel === 'whatsapp') return { channel: 'whatsapp', name: req.from.name, chat: req.from.chat, quote: req.text };
  return null;
}

// ---------------------------------------------------------------- checklist
// A request becomes a checklist: drafted from its words (each item asked for, with its best
// catalogue row and the drive it is on), changed and approved by you, then one copy per item.
// Items tick off as their copies finish; the requester hears once, when every item is done,
// or when you complete it and say what could not be done.
const itemId = () => crypto.randomBytes(4).toString('hex');
const slimRow = ({ found, ...row }) => row;
// "Live Garba (Navratri,Garba), Adalaj, 17 Oct 2026"; a row with no topic starts at its event.
const itemTitle = (row) => rowLine(row).split('\n')[0].replace(/^•\s*/, '').replace(/^\((.+?)\)/, '$1');
const rootName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');
const isDone = (i) => i.status === 'done';
// The disk a path is on, by its volume label when the drive list knows it
// ("HD 2026 (E:\\)"), else "E:\\", or the volume's name on a Mac
// ("/Volumes/Nasshare02/…" -> "Nasshare02"). The label is what you physically
// look for, so it leads wherever a location is shown.
function driveForPath(p) {
  const v = String(p || '');
  let best = null;
  for (const d of drives.drives.values()) {
    const root = String(d.root || '');
    if (root && v.toLowerCase().startsWith(root.toLowerCase()) && (!best || root.length > String(best.root).length)) best = d;
  }
  return best;
}
const volumeOf = (p) => {
  const d = driveForPath(p);
  if (d?.label) return d.tape ? `Tape ${d.label}` : `${d.label} (${String(d.root).replace(/[\\/]+$/, '')})`;
  const m = /^\/Volumes\/([^/]+)/.exec(String(p));
  return m ? m[1] : path.parse(String(p)).root || String(p);
};

// Where an item's data is now: a folder on a connected drive, or why it cannot be copied yet.
function sourceFor(row) {
  const backups = (row.locations || []).map((l) => `${l.label.replace(/\s*backup$/i, '')}: ${l.value}`).join(' · ');
  const f = drives.find(row)[0];
  if (f?.offline) return { sources: [], where: `Tape ${f.tape}`, note: `Load tape ${f.tape}, then Copy again`, backups };
  if (f) return { sources: [f.session || f.path], where: f.tape ? `Tape ${f.tape}` : (f.label ? `${f.label} (${String(f.root).replace(/[\\/]+$/, '')})` : volumeOf(f.path)), label: f.label || '', root: f.root || '', note: f.exact ? '' : 'Date on disk differs: check it', backups };
  if (row.path && fs.existsSync(row.path)) return { sources: [row.path], where: volumeOf(row.path), note: '', backups };
  return { sources: [], where: '', note: 'Not on a connected drive', backups };
}

function itemFromRow(row, ask = '') {
  return { id: itemId(), ask, title: itemTitle(row), row: slimRow(row), kind: 'copy', ...sourceFor(row), status: 'draft' };
}

function draftChecklist(req) {
  const asks = req.analysis ? requestAsks(catalog, requestText(req), req.analysis) : [];
  const items = asks.map(({ ask, matches }) => (matches.length
    ? { ...itemFromRow(matches[0], ask), candidates: matches.map((m) => ({ ...slimRow(m), title: itemTitle(m) })) }
    : { id: itemId(), ask, title: ask, kind: 'copy', sources: [], where: '', backups: '', note: 'Nothing in the catalogue matches: add a folder, or make it a to-do', status: 'draft', candidates: [] }));
  return { state: 'draft', items, dest: settings.recentDest[0] || '', notify: [recipientFor(req)].filter(Boolean), autoSend: settings.notify.autoSend, edited: false };
}

// One copy for one item, from wherever its data is now (a drive may have been plugged in since).
async function queueItem(req, item) {
  if (item.kind === 'todo') { item.status = 'todo'; return; }
  const liveJob = item.jobId && queue.get(item.jobId);
  if (item.status === 'copying' && liveJob && !['done', 'failed', 'cancelled'].includes(liveJob.status)) return;
  if (item.row && !item.manual) Object.assign(item, sourceFor(item.row));
  if (!item.sources?.length) { item.status = 'waiting'; item.note = item.note || 'Nothing to copy yet'; return; }
  const id = await api.addJob({ sources: item.sources, dest: req.checklist.dest, name: item.title.slice(0, 80), notify: [], requestId: req.id, itemId: item.id, autoSend: false });
  const job = queue.get(id);
  Object.assign(item, { jobId: id, status: 'copying', note: job?.holdReason || item.note || '' });
}

// Items with nothing to copy yet: newly plugged-in drives looked at, then the hard drives
// searched by name (folder number + date, or episode series + number). NAS shares only when
// you choose: where = 'disks' (default) | 'all' | one drive's root. Each place found is kept
// on the item as a choice (item.hits): the same recording may be on several drives.
// An approved item the index can now place is queued straight away.
async function findOnDrives(req, ids, where = 'disks') {
  const c = req.checklist;
  const open = (i) => i.kind === 'copy' && !['done', 'copying', 'unavailable'].includes(i.status) && (!ids || ids.includes(i.id));
  if (!c || !c.items.some(open)) return 0;
  c.searching = true; saveRequests();
  try {
    await drives.refresh();
    for (const i of c.items.filter(open)) {
      if (i.manual || !i.row) continue;
      if (c.state === 'approved') await queueItem(req, i); else Object.assign(i, sourceFor(i.row));
    }
    const look = c.items.filter((i) => open(i) && (ids || !i.sources?.length));
    const wants = look.map((i) => ({ key: i.id, test: nameMatcher(i.row) })).filter((w) => w.test);
    const { hits, timedOut } = wants.length ? await drives.searchNames(wants, { where }) : { hits: {}, timedOut: false };
    const place = where === 'disks' ? 'the hard drives' : where === 'all' ? 'the connected drives' : volumeOf(where);
    let n = 0;
    for (const i of look) {
      const found = (hits[i.id] || []).map((h) => ({ ...h, label: h.label || driveForPath(h.path)?.label || '', where: volumeOf(h.path) }));
      i.hits = found;
      i.searchedAt = Date.now();
      i.searchedIn = place;
      if (found.length) n++;
      if (!i.sources?.length) i.note = found.length ? `Found by name in ${found.length} place${found.length > 1 ? 's' : ''} on ${place}: pick one` : wants.some((w) => w.key === i.id) ? `Not found on ${place}: search a NAS, or link the file by hand` : 'Nothing to search by: link the file by hand';
    }
    logf.info(`Drive search for ${req.from.name} on ${place}`, { roots: drives.diskRoots(where), items: look.length, found: n, timedOut });
    if (timedOut) activity(`${req.from.name}: the search of ${place} stopped after 2 minutes; some folders were not looked at`);
    return n;
  } finally { c.searching = false; refreshFound(); }
}

function checklistMessage(req) {
  const c = req.checklist;
  // Your own to-dos are for you: the requester hears only about their data.
  const theirs = c.items.filter((i) => i.kind !== 'todo');
  const done = theirs.filter(isDone), rest = theirs.filter((i) => !isDone(i));
  const key = rest.length ? 'requestPartial' : 'requestDone';
  return fill(settings.notify.templates[key] || TEMPLATES[key], {
    name: firstName(req.from.name), dest: c.dest, count: theirs.length,
    done: done.map((i) => `• ${i.title}`).join('\n') || '• nothing yet',
    issues: rest.map((i) => `• ${i.title}${i.note ? ` — ${i.note}` : ''}`).join('\n'),
  });
}

// Send the completion message to every recipient. Idempotent per recipient
// for the same message text: completing twice, or auto-send plus a manual
// Complete, never tells anyone twice. Only confirmed sends set sentAt and
// delivered/replied (reconcileSend); pending sends stay on the request.
// Resolves { status: 'sent'|'pending'|'failed'|'partial', results }.
// Throws only when nobody was sent to and nothing is pending.
async function sendChecklist(req, text, opts = {}) {
  const c = req.checklist;
  const to = c.notify?.length ? c.notify : [recipientFor(req)].filter(Boolean);
  if (!to.length) throw new Error('This request was added by hand: no one to tell. Use Write reply… instead.');
  const completionKey = `checklist:${req.id}:${hashText(text)}`;
  const n = c.items.filter(isDone).length;
  const allDone = n === c.items.length;
  const results = [];
  const seen = new Set();
  const uniqueTo = to.filter((r) => { const rk = `${r.channel}:${r.chat || r.address || r.name}`; if (seen.has(rk)) return false; seen.add(rk); return true; });
  seen.clear();
  for (const r of uniqueTo) {
    const rk = `${r.channel}:${r.chat || r.address || r.name}`;
    const result = await notifier.send(r, text, req.subject || 'Your data request', {
      idempotencyKey: `${completionKey}:${rk}`,
      retryFailed: !!opts.retryFailed, force: !!opts.force,
      context: { kind: 'checklist', requestId: req.id, completionKey, recipientCount: uniqueTo.length, allDone },
    });
    results.push({ to: r.name, ok: result.sent, sent: result.sent, pending: result.pending, status: result.status,
      route: result.route, sendId: result.id, error: result.error, actions: result.actions, duplicate: !!result.duplicate });
  }
  const allSent = results.length && results.every((r) => r.sent);
  const anySent = results.some((r) => r.sent);
  const anyPending = results.some((r) => r.pending);
  if (allSent) {
    if (!c.sentAt) c.sentAt = Date.now();
    c.pendingSendIds = [];
    req.status = allDone ? 'delivered' : 'replied';
    tell(`${req.from.name}: message delivered`, `✓ Told ${results.map((r) => r.to).join(', ')}: ${n} of ${c.items.length} ready in ${c.dest}`, true, () => push('open-request', req.id));
  } else {
    c.sentAt = null;
    c.pendingSendIds = results.filter((r) => r.pending).map((r) => r.sendId);
    if (!['closed', 'dismissed'].includes(req.status)) req.status = 'attention';
    tell(`${req.from.name}: message ${anyPending ? 'NOT confirmed sent' : 'NOT sent'}`,
      sendSummaryLines(results).join('\n'), false, () => push('open-request', req.id));
  }
  refreshPendingSends(req);
  saveRequests();
  const status = allSent ? 'sent' : anyPending ? 'pending' : anySent ? 'partial' : 'failed';
  if (status === 'failed') {
    const e = new Error(`The message could not be sent: ${results.map((r) => r.error).filter(Boolean).join('; ') || 'see Activity'}`);
    e.results = results; e.status = status;
    throw e;
  }
  return { status, results, sentAt: c.sentAt || null };
}

// After any item changes: still copying, all done (send, if allowed), or waiting for you.
async function checklistProgress(req) {
  const c = req.checklist;
  if (c?.state !== 'approved' || c.sentAt) return;
  if (c.items.some((i) => i.status === 'copying')) { req.status = 'copying'; return; }
  // A completion message is already opened/tap-to-send/unconfirmed: sending
  // another one now could duplicate it. Wait for a person to resolve it.
  const pending = notifier.pendingSends().filter((x) => x.pending && x.context?.kind === 'checklist' && x.context?.requestId === req.id);
  if (pending.length) {
    req.status = 'attention';
    c.pendingSendIds = pending.map((x) => x.id);
    return;
  }
  const n = c.items.filter(isDone).length;
  if (n === c.items.length && c.autoSend) {
    try { return await sendChecklist(req, checklistMessage(req)); } catch (e) { activity(`${req.from.name}: ${e.message}`); }
  }
  req.status = 'attention';
  toast(`${req.from.name}: ${n} of ${c.items.length} ready`, n === c.items.length ? 'Everything is copied. Complete it to send the message.' : 'Some items need you: copy them again, mark them, or complete it with what is done.', () => push('open-request', req.id));
}

// ---------------------------------------------------------------- IPC
const api = {
  state: () => ({
    settings: { ...settings }, queue: queue.snapshot(), requests, activity: log,
    catalog: catalogStats(), status: channelStatus(), templates: { ...TEMPLATES, ...settings.notify.templates },
    sends: notifier.pendingSends(),
    stateRecovery: stateRecoveries,
    intakeRecovery,
    gmailDeadLetters: gmailState.deadLetters,
    sync: sync && settings.sync.enabled ? sync.info() : null,
    queueRecovery: queue.stateRecovery || null,
    version: app.getVersion(),
  }),
  setSettings: (patch) => {
    for (const [k, v] of Object.entries(patch)) settings[k] = typeof v === 'object' && !Array.isArray(v) ? { ...settings[k], ...v } : v;
    saveSettings();
    if ('email' in patch) settings.email.watch ? gmail.start() : gmail.stop();
    if ('whatsapp' in patch) settings.whatsapp.enabled ? whatsapp.start() : whatsapp.stop();
    if ('sync' in patch) applySync();
    if ('remote' in patch) { if (remote.server && remote.port !== settings.remote.port) remote.stop().then(applyRemote); else applyRemote(); }
    push('status', channelStatus());
    return settings;
  },
  setSecret: (k, v) => { if (!['gmail', 'anthropic', 'googleClient'].includes(k)) throw new Error('unknown secret'); setSecret(k, v); push('status', channelStatus()); },

  pick: async (kind) => {
    const props = kind === 'dest' || kind === 'folder' ? ['openDirectory', 'createDirectory'] : kind === 'excel' ? ['openFile', 'multiSelections'] : ['openFile', 'multiSelections'];
    const filters = kind === 'excel' ? [{ name: 'Excel / CSV', extensions: ['xlsx', 'xls', 'xlsm', 'csv'] }]
      : kind === 'sheet' ? [{ name: 'Spreadsheet', extensions: ['xlsx', 'xlsm', 'xls', 'xlsb', 'csv', 'ods'] }] : undefined;
    const r = await dialog.showOpenDialog(win, { properties: kind === 'folder' ? [...props, 'multiSelections'] : props, filters });
    return r.canceled ? [] : r.filePaths;
  },
  addJob: async (o) => {
    for (const c of o.notify || []) {
      if (!['whatsapp', 'email', 'phone'].includes(c.channel)) throw new Error(`Who to tell: unknown channel ${c.channel || '(blank)'}`);
      if (c.channel === 'whatsapp' && !(c.chat || c.name)) throw new Error('Who to tell: a WhatsApp chat name is needed');
      if (c.channel === 'email' && !c.address && !c.name) throw new Error('Who to tell: an email address is needed');
      if (c.channel === 'email' && c.address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.address)) throw new Error(`Who to tell: not an email address: ${c.address}`);
    }
    // Copies from an LTO tape wait for you: start them once the drive light is steady.
    const tape = (o.sources || []).map(tapeFor).find(Boolean);
    const job = await queue.addJob({ ...o, held: tape ? `Waiting for tape ${tape.label || tape.root}. Start when the drive light is steady.` : '' });
    job.autoSend = o.autoSend ?? settings.notify.autoSend;
    settings.recentDest = [o.dest, ...settings.recentDest.filter((d) => d !== o.dest)].slice(0, 8);
    saveSettings();
    for (const c of o.notify || []) rememberContact(c);
    const req = requests.find((r) => r.id === o.requestId);
    if (req) {
      const wasTold = ['delivered', 'replied'].includes(req.status);
      req.status = 'copying';
      if (!req.jobIds.includes(job.id)) req.jobIds.push(job.id);
      req.history.push({ at: Date.now(), text: `Copy queued to ${o.dest}${wasTold ? ' (already told once: another message will be sent when this finishes)' : ''}` });
      saveRequests();
    }
    activity(`Queued: ${job.name} → ${o.dest} (${job.files.length} files)`);
    return job.id;
  },
  addFiles: async (id, paths) => {
    const job = queue.get(id);
    if (!job) throw new Error('Job not found');
    if (!Array.isArray(paths) || !paths.length) throw new Error('Add at least one file or folder');
    const wasFinished = ['done', 'failed', 'cancelled'].includes(job.status);
    const beforeCount = queue._totals(job).count;
    const beforeSources = (job.sources || []).length;
    await queue.addFiles(id, paths);
    const added = queue._totals(job).count > beforeCount || (job.sources || []).length > beforeSources;
    if (wasFinished && added) {
      // A finished job with new files will finish again and must tell its
      // recipients again: a new notify generation, stale badges cleared.
      job.notifyGeneration = (job.notifyGeneration || 0) + 1;
      job.notified = null;
      job.completionHandled = null;
      queue._changed(true);
      const req = requests.find((r) => r.id === job.requestId);
      if (req) {
        const item = req.checklist?.items.find((i) => i.id === job.itemId);
        if (item) { item.status = 'copying'; item.note = ''; if (req.checklist) req.checklist.sentAt = null; }
        const wasTold = ['delivered', 'replied'].includes(req.status);
        req.status = 'copying';
        req.history.push({ at: Date.now(), text: `Files added to ${job.name}: copying again${wasTold ? ' (another message will be sent when it finishes)' : ''}` });
        saveRequests();
      }
    } else if (wasFinished && !added) {
      activity(`No new files added to ${job.name}: it already has them, so no new message will be sent`);
    }
    return true;
  },
  removeFile: (id, i) => {
    const job = queue.get(id);
    queue.removeFile(id, i);
    if (job && ['done', 'failed'].includes(job.status) && job.notified) {
      job.notifiedStale = true; // the message already sent described other files
      queue._changed(true);
    }
  },
  removeJob: (id) => {
    const job = queue.get(id);
    if (!job) return;
    if (job.status === 'running') {
      // Vanishes after cancelling, with no job-finished event (see watcher).
      pendingRemovals.set(id, { requestId: job.requestId, itemId: job.itemId, name: job.name });
      queue.removeJob(id);
      return;
    }
    const { requestId, itemId, name } = job;
    queue.removeJob(id);
    const req = requests.find((r) => r.id === requestId);
    if (req) {
      const item = req.checklist?.items.find((i) => i.id === itemId);
      if (item && item.status === 'copying') Object.assign(item, { status: 'waiting', note: 'Copy removed' });
      if (!['closed', 'dismissed', 'delivered', 'replied'].includes(req.status)) req.status = 'attention';
      req.history.push({ at: Date.now(), text: `Copy removed: ${name}` });
      saveRequests();
    }
  },
  cancelJob: async (id) => {
    const job = queue.get(id);
    if (!job) return;
    const immediate = ['queued', 'held'].includes(job.status);
    queue.cancelJob(id);
    if (immediate) {
      // No job-finished event for a job that never ran: reconcile here.
      const req = requests.find((r) => r.id === job.requestId);
      if (req) {
        const item = req.checklist?.items.find((i) => i.id === job.itemId);
        if (item) Object.assign(item, { status: 'waiting', note: 'Copy cancelled' });
        req.history.push({ at: Date.now(), text: `Copy cancelled: ${job.name}` });
        if (item) await checklistProgress(req);
        else if (!['closed', 'dismissed', 'delivered', 'replied'].includes(req.status)) req.status = 'attention';
        saveRequests();
      }
    }
    // Running: the job-finished handler reconciles when it stops.
  },
  retryJob: (id) => {
    const job = queue.get(id);
    if (!job) return;
    job.notifyGeneration = (job.notifyGeneration || 0) + 1;
    job.notified = null;
    job.completionHandled = null;
    queue.retryFailed(id);
    const req = requests.find((r) => r.id === job.requestId);
    if (req) {
      const item = req.checklist?.items.find((i) => i.id === job.itemId);
      if (item) { item.status = 'copying'; item.note = ''; if (req.checklist) req.checklist.sentAt = null; }
      req.status = 'copying';
      req.history.push({ at: Date.now(), text: `Copying again: ${job.name}` });
      saveRequests();
    }
  },
  holdJob: (id, on) => queue.hold(id, on),
  moveJob: (id, d) => queue.move(id, d),
  updateJob: (id, patch) => { queue.update(id, patch); const j = queue.get(id); if (j && 'autoSend' in patch) j.autoSend = patch.autoSend; },
  pause: () => queue.pause(),
  resume: () => queue.resume(),
  skip: () => queue.skipCurrent(),
  clearFinished: () => {
    const gone = queue.jobs.filter((j) => ['done', 'cancelled'].includes(j.status));
    queue.clearFinished();
    for (const job of gone) {
      const req = requests.find((r) => r.id === job.requestId);
      if (req && req.status === 'copying') { req.status = 'attention'; req.history.push({ at: Date.now(), text: `Finished copy cleared: ${job.name}` }); }
    }
    saveRequests();
  },
  // Manual "Notify now". Idempotent: recipients already confirmed sent for
  // this job generation are not told again unless opts.force ("tell again",
  // after a warning). Failed sends are retried; pending sends are returned
  // as pending, never resent blindly.
  notifyJob: async (id, opts = {}) => {
    const j = queue.get(id);
    if (!j) throw new Error('Job not found');
    if (!['done', 'failed'].includes(j.status)) throw new Error(`This copy is ${j.status}: wait until it finishes before telling anyone`);
    if (!j.notify?.length) throw new Error('No one to tell for this copy');
    const results = await notifier.jobFinished({ ...j, ...queue._totals(j) },
      { force: !!opts.force, retryFailed: true, context: { kind: 'job', jobId: j.id, requestId: j.requestId || '' } });
    const live = queue.get(id);
    if (live) { live.notified = results; queue._changed(true); }
    return results;
  },
  // Pending/failed sends and the actions a person can take on them.
  pendingSends: () => notifier.pendingSends(),
  markSendSent: (id) => notifier.markSent(id),
  markSendFailed: (id) => notifier.markFailed(id),
  retrySend: (id, opts = {}) => notifier.retrySend(id, { force: !!opts.force }),
  cancelSend: (id) => notifier.cancelSend(id),
  preflightJob: (o) => (typeof o === 'string' ? queue.preflightJob(o) : queue.preflight(o || {})),
  previewJobMessage: (o) => notifier.messageForJob({ name: o.name || 'your data', status: 'done', count: '…', done: '…', failed: 0, bytesTotal: 0, dest: o.dest, message: o.message }, o.recipient || { name: '' }),
  reveal: (p) => shell.showItemInFolder(p),
  openPath: (p) => shell.openPath(p),
  exists: (p) => fs.existsSync(p),

  // Catalogue import: preview -> commit (or discard), with rollback to the
  // previous catalogue. Every path that changes the live catalogue persists
  // it + its rollback copy, tells the phones, and re-matches open requests.
  previewCatalogImport: (files) => ({ ...catalog.previewImport(files), rollbackAvailable: !!catalog.rollbackInfo() }),
  commitCatalogImport: (id, roleOverrides) => {
    const stats = catalog.commitPreview(id, roleOverrides);
    persistCatalog();
    activity(`Catalogue imported: ${stats.rows} rows from ${catalog.files.map((f) => path.basename(f)).join(', ')}`);
    remote?.broadcast('catalog', { version: catalog.importedAt });
    for (const r of openRequests()) rematch(r);
    saveRequests();
    return catalogStats();
  },
  discardCatalogPreview: (id) => catalog.discardPreview(id),
  rollbackCatalog: () => {
    const stats = catalog.rollback();
    persistCatalog();
    activity(`Catalogue rolled back: ${stats.rows} rows from ${catalog.files.map((f) => path.basename(f)).join(', ') || 'the previous import'}`);
    remote?.broadcast('catalog', { version: catalog.importedAt });
    for (const r of openRequests()) rematch(r);
    saveRequests();
    return catalogStats();
  },
  catalogRollbackInfo: () => {
    const info = catalog.rollbackInfo();
    return info ? { ...info, available: true } : null;
  },
  rollbackCatalogImport: () => api.rollbackCatalog(),
  importCatalog: (files) => {
    catalog.load(files);
    persistCatalog();
    const stats = catalogStats();
    activity(`Catalogue imported: ${stats.rows} rows from ${files.map((f) => path.basename(f)).join(', ')}`);
    remote?.broadcast('catalog', { version: catalog.importedAt }); // phones fetch the new copy
    for (const r of openRequests()) rematch(r);
    saveRequests();
    return stats;
  },
  search: (q) => findRows(q, 200),
  // For the phone's offline search (served by remote.js at /api/catalog, not callable as a method).
  phoneCatalog: () => catalog.phoneExport(),
  rescanDrives: async () => { await drives.scan(); refreshFound(); return drives.items.length; },
  scanTape: async (root) => { const n = await drives.scanTape(root); refreshFound(); return n; },
  forgetTape: (label) => { drives.forgetTape(label); refreshFound(); },
  addDriveRoot: async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (r.canceled) return;
    settings.locate.extraRoots = [...new Set([...settings.locate.extraRoots, ...r.filePaths])];
    saveSettings();
    return api.rescanDrives();
  },
  removeDriveRoot: (p) => { settings.locate.extraRoots = settings.locate.extraRoots.filter((x) => x !== p); saveSettings(); return api.rescanDrives(); },

  addManualRequest: async ({ text, images = [], files = [], from }) => incoming({ channel: from?.channel || 'manual', externalId: `manual:${Date.now()}`, from: { name: from?.name || 'Manual', chat: from?.chat, address: from?.address }, text, images, files, receivedAt: Date.now() }),
  // A spreadsheet that belongs to a request already here: read into it.
  attachToRequest: async (id, paths) => {
    const r = reqById(id);
    const added = saveFiles(paths);
    if (!added.length) throw new Error('Only spreadsheets can be added here (Excel, CSV, OpenDocument)');
    r.files = [...(r.files || []), ...added];
    r.history.push({ at: Date.now(), text: `Spreadsheet added: ${added.map(fileName).join(', ')}` });
    await analyseRequest(r);
    saveRequests();
    return r;
  },
  reanalyse: async (id) => { const r = requests.find((x) => x.id === id); await analyseRequest(r); saveRequests(); return r; },
  setRequest: (id, patch = {}) => {
    const r = reqById(id);
    // Only these fields may be patched this way; history, sender, checklist
    // and send state change through their own paths.
    const allowed = {};
    if ('status' in patch) {
      if (!['new', 'maybe', 'attention', 'copying', 'ready', 'replied', 'delivered', 'closed', 'dismissed'].includes(patch.status)) throw new Error(`Unknown status ${patch.status}`);
      allowed.status = patch.status;
    }
    if ('matches' in patch) allowed.matches = patch.matches;
    Object.assign(r, allowed);
    if (allowed.status) r.history.push({ at: Date.now(), text: `Marked ${allowed.status}` });
    saveRequests();
  },
  // "Never a request from this sender": senders [{ channel, from }] or request ids.
  // Their open requests are dismissed too.
  ignoreSenders: (list) => {
    const add = [];
    for (const x of [].concat(list || [])) {
      const r = typeof x === 'string' ? requests.find((q) => q.id === x) : null;
      const channel = r ? (r.channel === 'email' ? 'email' : 'whatsapp') : x.channel === 'email' ? 'email' : 'whatsapp';
      const from = r ? r.from : x.from || {};
      const key = senderKey(channel, from);
      if (key.endsWith(':') || settings.ignoredSenders.some((i) => i.key === key) || add.some((i) => i.key === key)) continue;
      // display: an email sender's name, which is all a phone notification shows.
      add.push({ key, channel, name: (channel === 'email' ? from.address || from.name : from.chat || from.name) || key, display: channel === 'email' ? from.name || '' : '', at: Date.now() });
    }
    if (!add.length) return 0;
    settings.ignoredSenders = [...settings.ignoredSenders, ...add];
    saveSettings();
    const lists = senderLists();
    const hit = requests.filter((r) => !['dismissed', 'replied', 'delivered', 'closed'].includes(r.status) && ignoredReason(r, lists));
    for (const r of hit) { r.status = 'dismissed'; r.history.push({ at: Date.now(), text: 'Sender ignored: never a request' }); }
    if (hit.length) saveRequests();
    activity(`Ignoring ${add.map((a) => a.name).join(', ')}: never data requests`);
    ignoredChanged();
    return add.length;
  },
  unignoreSender: (key) => {
    settings.ignoredSenders = settings.ignoredSenders.filter((i) => i.key !== key);
    saveSettings(); ignoredChanged();
  },
  // A chat wrongly seen as a verified business.
  forgetVerified: (chat) => {
    settings.whatsapp.verifiedChats = settings.whatsapp.verifiedChats.filter((c) => c !== chat);
    saveSettings(); ignoredChanged();
  },
  // False alarms, several at once: kept (under All) but out of every list and reminder.
  dismissRequests: (ids) => {
    const set = new Set([].concat(ids || []));
    const hit = requests.filter((r) => set.has(r.id) && r.status !== 'dismissed');
    for (const r of hit) { r.status = 'dismissed'; r.history.push({ at: Date.now(), text: 'Marked not a request' }); }
    if (hit.length) { saveRequests(); activity(`Marked ${hit.length} message${hit.length > 1 ? 's' : ''} as not a request`); }
    return hit.length;
  },
  deleteRequest: (id) => { requests = requests.filter((r) => r.id !== id); saveRequests(); },
  // Held intake (suppressed/grouped/discarded messages): see recordIntake.
  listIntakeRecovery: () => intakeRecovery,
  restoreIntake: async (id) => {
    const rec = intakeById(id);
    const req = await requestFromIntake(rec, `Restored from held intake (${rec.reason})`);
    dropIntake(rec);
    activity(`Restored a held message from ${rec.from.name || 'unknown sender'} as a request`);
    return req;
  },
  splitIntake: async (id) => {
    const rec = intakeById(id);
    const related = rec.relatedRequestId ? requests.find((r) => r.id === rec.relatedRequestId) : null;
    const req = await requestFromIntake(rec, `Split out of the grouped request${related ? ` from ${related.from.name}` : ''}`);
    // Take the follow-up back out of the request it was grouped into.
    if (related && rec.text && related.text.includes('\n' + rec.text)) {
      related.text = related.text.replace('\n' + rec.text, '');
      related.history.push({ at: Date.now(), text: 'A grouped follow-up was split out as its own request' });
      await analyseRequest(related);
      saveRequests();
    }
    dropIntake(rec);
    activity(`Split a grouped follow-up from ${rec.from.name || 'unknown sender'} into its own request`);
    return req;
  },
  mergeIntake: async (id, requestId) => {
    const rec = intakeById(id);
    const target = requests.find((r) => r.id === (requestId || rec.relatedRequestId));
    if (!target) throw new Error('Choose which request to merge this message into');
    if (!target.text.includes(rec.text)) target.text += '\n' + rec.text;
    target.lastAt = Date.now();
    target.history.push({ at: Date.now(), text: `Held message merged in (${rec.reason})` });
    await analyseRequest(target);
    dropIntake(rec);
    saveRequests();
    return target;
  },
  dismissIntake: (id) => { dropIntake(intakeById(id)); return true; },
  recipientFor: (id) => recipientFor(requests.find((r) => r.id === id)),
  locatedMessage: (id, rows) => {
    const r = requests.find((x) => x.id === id);
    const tpl = settings.notify.templates.located || TEMPLATES.located;
    return fill(tpl, { name: firstName(r.from.name), rows: rows.map(rowLine).join('\n') });
  },
  notFoundMessage: (id) => {
    const r = requests.find((x) => x.id === id);
    return fill(settings.notify.templates.notFound || TEMPLATES.notFound, { name: firstName(r.from.name), query: r.analysis.summary });
  },
  // Resolves the send result: { status: 'sent'|'opened-unconfirmed'|... }.
  // Only 'sent' marks the request replied (reconcileSend). Throws on a
  // definite failure so the UI shows the error; pending resolves so the UI
  // can show "tap Send, then mark sent".
  replyToRequest: async (id, text, recipient, opts = {}) => {
    const r = reqById(id);
    const to = recipient || recipientFor(r);
    if (!to) throw new Error('This request was added by hand: choose who to send it to');
    const result = await notifier.send(to, text, r.subject || 'Your data request', {
      idempotencyKey: opts.idempotencyKey || `reply:${r.id}:${hashText(text)}:${to.channel}:${to.chat || to.address || to.name}`,
      retryFailed: true, force: !!opts.force,
      context: { kind: 'reply', requestId: r.id },
    });
    if (result.sent) {
      noteOnce(r, `${result.id}:reply-text`, `Replied on ${to.channel}${result.route && result.route !== to.channel ? ` (${result.route})` : ''}: ${String(text).split('\n')[0].slice(0, 80)}`);
    }
    refreshPendingSends(r);
    saveRequests();
    if (result.status === 'failed') {
      const e = new Error(result.error || 'The message could not be sent');
      e.result = result;
      throw e;
    }
    return result;
  },
  sendTo: (recipient, text, opts = {}) => notifier.send(recipient, text, 'Your data request', opts),

  // Checklist (see draftChecklist): draft from the message, change, approve, then tick off.
  draftChecklist: (id) => { const r = reqById(id); r.checklist = draftChecklist(r); saveRequests(); return r.checklist; },
  itemFromRow: (row, ask) => itemFromRow(row, ask),
  saveChecklist: (id, c) => {
    const r = reqById(id);
    if (r.checklist?.state === 'approved') throw new Error('This list is already approved');
    r.checklist = { state: 'draft', items: c.items || [], dest: c.dest || '', notify: c.notify || [], autoSend: !!c.autoSend, edited: true };
    saveRequests();
  },
  approveChecklist: async (id, c) => {
    const r = reqById(id);
    if (r.checklist?.state === 'approved' && !c) throw new Error('This list is already approved and copying');
    if (c) api.saveChecklist(id, c);
    const cl = r.checklist;
    if (!cl?.items.length) throw new Error('The list is empty: add at least one item');
    if (cl.items.some((i) => i.kind === 'copy') && !cl.dest) throw new Error('Choose the folder to copy to');
    Object.assign(cl, { state: 'approved', approvedAt: Date.now() });
    for (const i of cl.items) delete i.candidates;
    r.history.push({ at: Date.now(), text: `Checklist approved: ${cl.items.length} item${cl.items.length > 1 ? 's' : ''}` });
    for (const i of cl.items) await queueItem(r, i);
    await checklistProgress(r);
    saveRequests();
    activity(`${r.from.name}: checklist of ${cl.items.length} approved`);
    // Anything with nothing to copy yet: look for it on every connected disk, in the background.
    if (cl.items.some((i) => i.status === 'waiting' && i.kind === 'copy')) findOnDrives(r).then(() => saveRequests()).catch((e) => activity(`Drive search: ${e.message}`));
  },
  // Your own item: a catalogue row, files or folders you picked, or a to-do with nothing to copy.
  addChecklistItem: async (id, o = {}) => {
    const r = reqById(id);
    r.checklist = r.checklist || { state: 'draft', items: [], dest: settings.recentDest[0] || '', notify: [recipientFor(r)].filter(Boolean), autoSend: settings.notify.autoSend };
    const c = r.checklist;
    const item = o.row ? itemFromRow(o.row, o.ask || '')
      : o.sources?.length ? { id: itemId(), ask: '', title: String(o.title || '').trim() || o.sources.map((s) => path.basename(s)).join(', '), kind: 'copy', manual: true, sources: o.sources, where: volumeOf(o.sources[0]), backups: '', note: '', status: 'draft' }
      : { id: itemId(), ask: '', title: String(o.title || '').trim(), kind: 'todo', sources: [], where: '', backups: '', note: '', status: 'draft' };
    if (!item.title) throw new Error('Write what is to be done');
    c.items.push(item);
    if (c.state === 'approved') { c.sentAt = null; await queueItem(r, item); await checklistProgress(r); }
    else c.edited = true;
    saveRequests();
    return item;
  },
  // Look for one item (iid) or every item still waiting (no iid) on the connected disks.
  // where: 'disks' (hard drives, the default) | 'all' | one NAS share's root.
  findOnDrives: async (id, iid, where) => { const n = await findOnDrives(reqById(id), iid ? [iid] : null, where || 'disks'); saveRequests(); return n; },
  // action: copy (again) | done | unavailable (note: why) | reopen | remove | link (note: the paths to copy from)
  checklistItem: async (id, iid, action, note = '') => {
    const r = reqById(id);
    const c = r.checklist;
    const item = c?.items.find((i) => i.id === iid);
    if (!item) throw new Error('Item not found');
    const live = item.jobId && queue.get(item.jobId);
    const busy = item.status === 'copying' && live && !['done', 'failed', 'cancelled'].includes(live.status);
    if (busy && ['copy', 'remove', 'link'].includes(action)) throw new Error('It is still copying: cancel its copy in the queue first');
    if (action === 'remove') c.items = c.items.filter((i) => i !== item);
    else if (action === 'link') {
      // A file or folder picked by hand, or one of the places the drive search found.
      const sources = [].concat(note || []).map(String).filter((p) => fs.existsSync(p));
      if (!sources.length) throw new Error('That file is not reachable from this computer now');
      Object.assign(item, { sources, manual: true, where: volumeOf(sources[0]), note: '', hits: undefined });
      r.history.push({ at: Date.now(), text: `Linked ${sources.map((p) => path.basename(p)).join(', ')} to “${item.title.slice(0, 60)}”` });
      if (c.state === 'approved') { c.sentAt = null; await queueItem(r, item); }
    }
    else if (action === 'copy') await queueItem(r, item);
    else if (action === 'done') Object.assign(item, { status: 'done', note: String(note) });
    else if (action === 'unavailable') Object.assign(item, { status: 'unavailable', note: String(note).trim() || 'Not available' });
    else if (action === 'reopen') Object.assign(item, { status: item.kind === 'todo' ? 'todo' : 'waiting', note: '' });
    else throw new Error(`Unknown action ${action}`);
    if (c.state === 'approved') {
      if (c.sentAt && ['reopen', 'copy', 'done', 'unavailable', 'remove', 'link'].includes(action)) {
        c.sentAt = null;
        r.history.push({ at: Date.now(), text: 'Checklist changed after the message was sent: complete it again to tell them' });
      }
      await checklistProgress(r);
    }
    else c.edited = true;
    saveRequests();
  },
  // Small changes to a draft, for the phone (it has the list without its catalogue rows).
  setChecklist: (id, patch = {}) => {
    const c = reqById(id).checklist;
    if (c?.state !== 'draft') throw new Error('Only a draft can be changed this way');
    if ('dest' in patch) c.dest = String(patch.dest || '').trim();
    if ('autoSend' in patch) c.autoSend = !!patch.autoSend;
    c.edited = true;
    saveRequests();
  },
  // Another of an item's catalogue rows (k: its place among the candidates).
  pickCandidate: (id, iid, k) => {
    const c = reqById(id).checklist;
    const item = c?.state === 'draft' && c.items.find((i) => i.id === iid);
    const row = item?.candidates?.[k];
    if (!row) throw new Error('No such match');
    Object.assign(item, { ...itemFromRow(row, item.ask), id: item.id, candidates: item.candidates });
    c.edited = true;
    saveRequests();
  },
  checklistMessage: (id) => checklistMessage(reqById(id)),
  // Send now, with what is done and why the rest is not.
  completeRequest: async (id, text, opts = {}) => { const r = reqById(id); const out = await sendChecklist(r, String(text || '').trim() || checklistMessage(r), { retryFailed: true, force: !!opts.force }); saveRequests(); return out; },
  imageData: (p) => imageData(p),
  pasteImage: () => { const img = clipboard.readImage(); return img.isEmpty() ? null : img.toDataURL(); },

  showWhatsApp: () => whatsapp.show(),
  importWhatsAppChat: async () => {
    const r = await whatsapp.importOpenChat();
    return incoming({ channel: 'whatsapp', externalId: `wa-import:${r.chat}:${Date.now()}`, from: { name: r.chat, chat: r.chat }, text: r.text, images: r.images, receivedAt: Date.now() });
  },
  testWhatsApp: async (chat) => { const r = await whatsapp.send(chat, 'Test from AV Courier ✓'); return { status: 'sent', route: 'whatsapp-web', chat: r.chat || chat }; },
  // Who to tell: the chats seen in WhatsApp's chat list.
  whatsappChats: () => ({ status: whatsapp.status, chats: whatsapp.chats }),
  // Finds the chat without opening it or sending anything.
  checkChat: async (chat) => { const r = await whatsapp.checkChat(chat); logf.info(`Chat check “${chat}”`, r); return r; },
  // Recent logs, settings (no secrets) and state in one text file to send for a diagnosis.
  saveDiagnostics: async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Save diagnostics', defaultPath: path.join(app.getPath('desktop'), `AV Courier diagnostics ${new Date().toISOString().slice(0, 10)}.txt`), filters: [{ name: 'Text', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return null;
    const jobs = queue.snapshot().jobs.map((j) => ({ name: j.name, status: j.status, dest: j.dest, count: j.count, done: j.done, failed: j.failed, error: j.error, notify: j.notify, autoSend: j.autoSend, notified: j.notified }));
    const reqs = requests.slice(0, 30).map((x) => ({ id: x.id, channel: x.channel, from: x.from, status: x.status, text: clip(x.text, 200), history: x.history.slice(-10),
      checklist: x.checklist && { state: x.checklist.state, dest: x.checklist.dest, notify: x.checklist.notify, sentAt: x.checklist.sentAt, items: x.checklist.items.map((i) => ({ title: i.title, status: i.status, kind: i.kind, sources: i.sources, note: i.note, hits: i.hits?.length })) } }));
    const text = [
      `AV Courier ${app.getVersion()} · ${process.platform} ${os.release()} · ${new Date().toString()}`,
      '', '----- status', JSON.stringify(channelStatus(), null, 1),
      '', '----- settings', JSON.stringify({ ...settings, email: { ...settings.email, googleClientId: settings.email.googleClientId ? 'set' : '' } }, null, 1),
      '', '----- queue', JSON.stringify(jobs, null, 1),
      '', '----- requests (latest 30)', JSON.stringify(reqs, null, 1),
      '', '----- pending/failed sends', JSON.stringify(notifier.pendingSends().map((x) => ({ ...x, text: clip(x.text, 200) })), null, 1),
      '', '----- log (7 days)', logf.recent(7),
    ].join('\n');
    fs.writeFileSync(r.filePath, text);
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  },
  checkGmail: () => gmail.check(),
  // Sign in with Google: opens Google's page in the browser; the account becomes the Gmail address.
  googleSignIn: async () => {
    const email = await google.signIn();
    if (email) settings.email.user = email;
    settings.email.login = 'google';
    saveSettings();
    activity(`Signed in to Google as ${email || 'your account'} for Gmail`);
    if (settings.email.watch) gmail.start();
    push('status', channelStatus());
    return email;
  },
  // The client JSON downloaded from Google Cloud: read here, so the ID and secret are never typed or pasted.
  googleLoadClient: async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Google OAuth client file', properties: ['openFile'], filters: [{ name: 'Google client JSON', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const c = readClientFile(fs.readFileSync(r.filePaths[0], 'utf8'));
    settings.email.googleClientId = c.id;
    settings.email.login = 'google';
    saveSettings();
    setSecret('googleClient', c.secret);
    push('status', channelStatus());
    return c.id;
  },
  googleSignOut: async () => {
    await google.signOut();
    settings.email.login = 'password';
    saveSettings();
    gmail.stop();
    activity('Signed out of Google for Gmail');
    push('status', channelStatus());
  },
  testEmail: (to) => sendMail({ to: to || mailUser(), subject: 'AV Courier test', text: 'Email from AV Courier works.' }),
  testClaude: async () => (await analyse({ text: 'Please send the Janmashtami sabha recording from Ahmedabad, 16 Aug, I think it was on drive 123', apiKey: getSecret('anthropic') })),

  // Phone remote (electron/remote.js). The phone itself may only call the
  // methods listed in remote.js PHONE_CALLS.
  syncInfo: () => ({ ...sync.info(), enabled: !!settings.sync.enabled, suggested: findGoogleDrive(), hostname: os.hostname() }),
  resolveSyncAmbiguity: (eventId, requestId) => {
    if (!sync.resolveAmbiguous(eventId, requestId)) throw new Error('That sync update is no longer waiting, or the request was not found');
    activity('Sync update matched to a request by hand');
    push('status', channelStatus());
    return sync.info();
  },
  syncBackfill: async () => {
    if (!settings.sync.enabled) throw new Error('Switch sync on first');
    const out = await sync.initialBackfill();
    activity(`Sync backfill: published ${out.published} request status(es), applied ${out.changed} update(s) from other computers`);
    push('status', channelStatus());
    if (sync.lastError) throw new Error(sync.lastError);
    return { ...out, info: sync.info() };
  },
  publishSyncSnapshot: () => {
    if (!settings.sync.enabled) throw new Error('Switch sync on first');
    const published = sync.publishSnapshot();
    activity(published ? `Published ${published} request status(es) for other computers` : 'Sync snapshot: nothing new to publish');
    push('status', channelStatus());
    return { published, info: sync.info() };
  },
  syncNow: async () => { const n = await sync.poll(); push('status', channelStatus()); if (sync.lastError) throw new Error(sync.lastError); return n; },
  remoteInfo: () => remote.info(),
  startPairing: async () => { const p = remote.startPairing(); return { ...p, qr: await QRCode.toDataURL(p.url, { margin: 1, width: 240 }) }; },
  revokePhone: (id) => { remote.revoke(id); activity('Phone unpaired'); push('status', channelStatus()); },
  // A request caught on the phone from WhatsApp or Gmail notifications.
  phoneRequest: async (msg) => {
    const text = String(msg.text || '').trim();
    const chat = msg.from?.chat || msg.from?.name;
    // WhatsApp Web on this PC may have seen the same message already.
    const dup = requests.find((r) => r.channel === msg.channel && (r.from.chat || r.from.name) === chat && text && r.text.includes(text) && Math.abs((msg.receivedAt || Date.now()) - r.lastAt) < 30 * 60000);
    if (dup) { dup.phoneSeen = true; return { id: dup.id, duplicate: true }; }
    // files: a spreadsheet the phone could not read itself (.xls, .ods), read here.
    const files = (Array.isArray(msg.files) ? msg.files : []).filter((f) => f && typeof f.name === 'string' && typeof f.data === 'string').slice(0, 5);
    let suppressed = null;
    const req = await incoming({ channel: msg.channel === 'email' ? 'email' : 'whatsapp', externalId: `phone:${msg.externalId}`, from: { name: msg.from?.name || chat, chat, address: msg.from?.address, phone: true }, subject: msg.subject || '', text, files, receivedAt: msg.receivedAt || Date.now(), forced: !!msg.scanned },
      { onSuppressed: (info) => { suppressed = info; } });
    if (req) return { id: req.id, status: req.status, accepted: true, ...(suppressed?.reason === 'grouped-follow-up' ? { grouped: true } : {}) };
    // Suppressed here (duplicate, ignored sender, small talk): the message is
    // held in intake recovery, so acknowledge definitively — the phone must
    // not keep retrying a message the PC has taken responsibility for.
    if (suppressed) {
      return { id: suppressed.relatedRequestId || null, status: 'ignored', ignored: true,
        duplicate: suppressed.reason === 'duplicate-suppressed', reason: suppressed.reason, intakeId: suppressed.intakeId };
    }
    const r = text ? requests.find((x) => x.channel === msg.channel && (x.from.chat || x.from.name) === chat && x.text.includes(text)) : null;
    return { id: r?.id || null, status: r?.status || 'ignored', ...(r ? { duplicate: true } : { ignored: true }) };
  },

  installSendTo: () => installSendTo(),
  openData: () => shell.openPath(DATA),
};

// ---------------------------------------------------------------- other computers
// Each computer records what it did and reads the others' records, in a label of
// the Gmail account the app already uses (or a shared folder), so a request
// handled on one computer shows as handled on all.
const syncBackends = {
  gmail: new GmailBackend({ config: () => ({ user: mailUser() }), auth: mailAuth, isReady: mailReady }),
  folder: new FolderBackend(() => settings.sync.folder),
};
sync = new RequestSync({
  backend: () => (settings.sync.enabled ? syncBackends[settings.sync.mode] || syncBackends.gmail : null),
  machine: () => settings.sync.machine || os.hostname(),
  getRequests: () => requests,
  onApplied: () => saveRequests(),
  store: { load: () => readJSON('sync-state.json', {}), save: (s) => writeJSON('sync-state.json', s) },
  log: activity,
});
let syncWasEnabled = false;
function applySync() {
  const b = settings.sync.enabled ? syncBackends[settings.sync.mode] : null;
  if (b) {
    const firstEnable = !syncWasEnabled;
    syncWasEnabled = true;
    if (b.ready()) {
      activity(`Sharing request status through ${b.where()}`);
      if (firstEnable) {
        // Safe automatic backfill: publish handled statuses (deterministic
        // ids, snapshots never undo a handled status elsewhere), then poll
        // with the wider backfill window.
        const published = sync.publishSnapshot();
        activity(published
          ? `Sync backfill: published ${published} earlier request status(es) so other computers can catch up`
          : 'Sync backfill: no earlier handled requests to publish');
        sync.poll({ backfill: true }).then(() => push('status', channelStatus())).catch(() => {});
      }
    } else if (firstEnable) {
      activity('Sync is on but not ready yet: backfill will publish earlier request statuses once it can connect (or use Sync backfill in Settings)');
    }
    sync.start(60000);
  } else { syncWasEnabled = false; sync.stop(); }
  push('status', channelStatus());
}

// ---------------------------------------------------------------- phone remote
// Phone tokens are encrypted with the Windows account, like the passwords.
remote = new Remote({
  api, log: activity,
  store: { load: () => readJSON('phones.json', []), save: (d) => writeJSON('phones.json', d) },
  outboxStore: { load: () => readJSON('phone-outbox.json', []), save: (rows) => writeJSON('phone-outbox.json', rows) },
  // A phone acknowledgement that arrives after a timeout resolves the
  // notifier entry (and, through it, the request) truthfully.
  onSendOutcome: (o) => { if (o.sendId) notifier.applyOutcome(o.sendId, o); },
  encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
  decrypt: (b) => safeStorage.decryptString(Buffer.from(b, 'base64')),
});
remote.on('devices', () => push('status', channelStatus()));
notifier.phone = remote;
function applyRemote() {
  if (settings.remote.enabled) remote.start(settings.remote.port).catch((e) => activity(`Phone remote could not start on port ${settings.remote.port}: ${e.message}`)).finally(() => push('status', channelStatus()));
  else remote.stop().then(() => push('status', channelStatus()));
}

function rememberContact(c) {
  const key = (x) => `${x.channel}:${x.chat || x.address}`;
  settings.contacts = [c, ...settings.contacts.filter((x) => key(x) !== key(c))].slice(0, 200);
  saveSettings();
}

// Renderer method allowlist, mirrored in preload.js (sandboxed preload cannot
// require this file; tests pin the two lists together).
const { RENDERER_METHODS } = require('./methods');
ipcMain.handle('call', async (event, method, ...args) => {
  // Only the app window's own frame may call: a navigated-away or embedded
  // frame gets nothing, whatever it asks for.
  const expected = win && !win.isDestroyed() ? win.webContents.getURL() : '';
  if (!win || win.isDestroyed() || event.sender !== win.webContents
    || !expected || event.senderFrame?.url !== expected) {
    logf.warn(`Refused IPC call ${String(method).slice(0, 80)} from an unexpected frame`);
    throw new Error('Refused: not the app window');
  }
  if (!RENDERER_METHODS.has(method) || !Object.hasOwn(api, method)) throw new Error(`Unknown call ${method}`);
  try { return await api[method](...args); }
  catch (e) { logf.warn(`${method} failed: ${e.message}`, e.stack); throw e; }
});

// Explorer: right-click → Send to → AV Courier.
function installSendTo() {
  const sendTo = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'SendTo', 'AV Courier.lnk');
  const target = process.execPath;
  const args = app.isPackaged ? '' : `"${path.resolve(__dirname, '..')}"`;
  const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${sendTo.replace(/'/g, "''")}');$s.TargetPath='${target.replace(/'/g, "''")}';$s.Arguments='${args.replace(/'/g, "''")}';$s.Save()`;
  return new Promise((res, rej) => execFile('powershell.exe', ['-NoProfile', '-Command', ps], (e) => (e ? rej(e) : (activity('Added AV Courier to Explorer’s Send to menu'), res(sendTo)))));
}

const filesFromArgv = (argv) => argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-') && fs.existsSync(a) && path.resolve(a) !== path.resolve(__dirname, '..'));

app.on('second-instance', (_e, argv) => {
  showWin();
  const files = filesFromArgv(argv);
  if (files.length) push('add-files', files);
});

// ---------------------------------------------------------------- windows
function showWin() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 980, minHeight: 640, backgroundColor: '#16181d', title: 'AV Courier',
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); win.hide(); } });
  const startFiles = filesFromArgv(process.argv);
  if (startFiles.length) win.webContents.once('did-finish-load', () => push('add-files', startFiles));
}

function updateTray(s = queue.snapshot()) {
  if (!tray) return;
  const run = s.jobs.find((j) => j.status === 'running');
  const pct = run && run.bytesTotal ? Math.floor((run.bytesDone / run.bytesTotal) * 100) : null;
  const n = openRequests().length;
  tray.setToolTip(`AV Courier${run ? ` — copying ${run.name} ${pct}%` : ''}${n ? ` — ${n} request${n > 1 ? 's' : ''} waiting` : ''}`);
  if (win && !win.isDestroyed()) win.setProgressBar(pct == null ? -1 : pct / 100, { mode: s.paused ? 'paused' : 'normal' });
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.house.avcourier');
  createWindow();
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'icon.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open AV Courier', click: showWin },
    { label: 'Pause queue', click: () => queue.pause() },
    { label: 'Resume queue', click: () => queue.resume() },
    { label: 'WhatsApp window', click: () => whatsapp.show() },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.isQuitting = true; whatsapp.quitting = true; app.quit(); } },
  ]));
  tray.on('click', showWin);
  updateTray();
  announceRecoveries();
  if (queue.stateRecovery) {
    activity(queue.stateRecovery.recoveredFrom
      ? 'Recovered the copy queue from its backup after queue.json was damaged'
      : '⚠ queue.json was damaged and could not be recovered: the queue was restarted empty (damaged copy kept beside it)');
  }
  if (settings.whatsapp.enabled) whatsapp.start();
  if (settings.email.watch) gmail.start();
  if (settings.remote.enabled) applyRemote();
  if (settings.sync.enabled) applySync();
  // Matches saved by an older version lack newer details (such as empty backup columns): find them again.
  for (const r of openRequests()) if (r.matches?.some((m) => !m.backups)) rematch(r);
  drives.scan().then(refreshFound);
  drives.watch(refreshFound);
  if (queue.jobs.some((j) => j.status === 'queued') && !queue.paused) queue._kick();
  // Pending sends survive restarts: re-attach them to their requests, tell
  // the UI/phone, and retry safe failures whose backoff has elapsed.
  for (const r of requests) refreshPendingSends(r);
  push('sends', notifier.pendingSends());
  const retrySends = () => notifier.retryDue((snap) => {
    const ctx = snap.context || {};
    const req = ctx.requestId ? requests.find((r) => r.id === ctx.requestId) : null;
    if (req && ['closed', 'dismissed'].includes(req.status)) return false;
    if (ctx.kind === 'job') { const j = queue.get(ctx.jobId); return !!j && ['done', 'failed'].includes(j.status); }
    if (ctx.kind === 'checklist') return !!req?.checklist && !req.checklist.sentAt;
    return true;
  }).then((rs) => {
    for (const r of rs) activity(`Retried message to ${r.to}: ${SEND_WORDS[r.status] || r.status}`);
  }).catch((e) => logf.error('Send retry failed', e));
  setTimeout(retrySends, 20000);
  setInterval(retrySends, 60000);
  if (process.env.AVC_SMOKE) require('./smoke')({ win, api, queue, out: process.env.AVC_SMOKE });
});

app.on('before-quit', () => {
  app.isQuitting = true;
  whatsapp.quitting = true;
  // Flush everything durable before going: the copy queue's debounced save
  // and every state file main owns, so a quit mid-debounce loses nothing.
  try { queue.flush(); } catch (e) { logf.error('Queue flush on quit failed', e); }
  const flushes = [
    () => saveSettings(),
    () => writeJSON('requests.json', requests),
    () => writeJSON('activity.json', log),
    () => writeJSON('intake-recovery.json', intakeRecovery),
    () => writeJSON('gmail-state.json', gmailState),
    () => { if (catalog.sheets.length) persistCatalog(); },
  ];
  for (const f of flushes) { try { f(); } catch (e) { logf.error('State flush on quit failed', e); } }
  ocr.close();
});
app.on('window-all-closed', () => {});
