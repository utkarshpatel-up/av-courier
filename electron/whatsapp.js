// WhatsApp Web inside the app, linked once with a QR code like any browser.
// Incoming: WhatsApp Web's own desktop notifications are captured (sender +
// text), plus a sweep of unread chats in the chat list as a fallback.
// Outgoing: the chat is opened through the search box and the message typed
// with real keystrokes, so it is sent exactly as if you had typed it.
// WhatsApp changes its page from time to time; the selectors live here only.
const { withQuote, quoteLine } = require('./notifier');
// Tolerated outside Electron so the pure helpers below stay unit-testable.
let BrowserWindow, session;
try { ({ BrowserWindow, session } = require('electron')); } catch { /* tests */ }

const URL = 'https://web.whatsapp.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const TAG = '__AVCOURIER__';
// Starts a real WhatsApp reply to their message: hover it, open its menu, choose Reply.
// Only on an incoming message that contains their words; false when that is not possible.
const REPLY_TO = (want) => `(async () => {
  const norm = (s) => String(s || '').replace(/[\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]/g, '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const w = norm(${JSON.stringify(want)}).slice(0, 60);
  if (w.length < 4) return false;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (el) => { for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true })); };
  const hit = [...document.querySelectorAll('#main .message-in')].reverse().find((m) => norm(m.innerText).includes(w));
  if (!hit) return false;
  hit.scrollIntoView({ block: 'center' });
  for (const t of ['mouseover', 'mouseenter', 'mousemove']) hit.dispatchEvent(new MouseEvent(t, { bubbles: true }));
  await pause(350);
  const arrow = hit.querySelector('[data-icon*="down-context"], [data-icon*="chevron-down"], [aria-label="Context menu" i], [aria-label*="message options" i]');
  if (!arrow) return false;
  press(arrow.closest('[role="button"], button') || arrow);
  await pause(450);
  const item = [...document.querySelectorAll('[role="application"] li, [role="menu"] [role="menuitem"], li[role="button"], div[role="button"]')]
    .find((e) => /^reply$/i.test((e.innerText || '').trim()) || /^reply$/i.test(e.getAttribute('aria-label') || ''));
  if (!item) { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return false; }
  press(item);
  await pause(400);
  return true;
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs in the WhatsApp page. Wraps Notification so each popup is also reported.
const HOOK = `(() => {
  if (window.${TAG}) return; window.${TAG} = true;
  const report = (title, opts) => console.log('${TAG}' + JSON.stringify({ kind: 'notification', title: String(title || ''), body: String(opts && opts.body || ''), tag: String(opts && opts.tag || ''), at: Date.now() }));
  const N = window.Notification;
  function Wrapped(title, opts) { report(title, opts); return new N(title, opts); }
  Wrapped.prototype = N.prototype;
  Object.defineProperty(Wrapped, 'permission', { get: () => N.permission });
  Wrapped.requestPermission = N.requestPermission.bind(N);
  window.Notification = Wrapped;
  if (window.ServiceWorkerRegistration) {
    const show = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = function (title, opts) { report(title, opts); return show.call(this, title, opts); };
  }
})();`;

const STATE = `(() => {
  if (document.querySelector('canvas[aria-label*="QR" i], div[data-ref] canvas')) return 'qr';
  if (document.querySelector('#pane-side')) return 'ready';
  return 'loading';
})()`;

// Chats with an unread badge: title + last-message preview.
const UNREAD = `(() => {
  const rows = [...document.querySelectorAll('#pane-side [role="listitem"], #pane-side [role="row"]')];
  return rows.map((row) => {
    const badge = row.querySelector('[aria-label*="unread" i]');
    if (!badge) return null;
    const titles = [...row.querySelectorAll('span[title]')].map((s) => s.getAttribute('title')).filter(Boolean);
    return { chat: titles[0] || '', preview: titles[titles.length - 1] || row.innerText.split('\\n').slice(-2, -1)[0] || '' };
  }).filter((r) => r && r.chat);
})()`;

// Every chat's latest preview, scrolling the chat list top to bottom. Reads text only;
// no chat is opened, so nothing is marked as read. "mine" = the preview is a message
// you sent (it has a tick icon); "self" = your own "Message yourself" chat.
const SWEEP = `(async () => {
  const pane = document.querySelector('#pane-side');
  if (!pane) return null;
  const seen = new Map();
  const grab = () => {
    for (const row of pane.querySelectorAll('[role="listitem"], [role="row"]')) {
      const lines = row.innerText.split('\\n').map((s) => s.trim()).filter(Boolean);
      const titled = [...row.querySelectorAll('span[title]')].map((s) => s.getAttribute('title')).filter(Boolean);
      const chat = titled[0] || lines[0] || '';
      if (!chat || seen.has(chat)) continue;
      const badge = row.querySelector('[aria-label*="unread" i]');
      const unread = badge ? +((badge.getAttribute('aria-label') || '').match(/\\d+/) || [1])[0] : 0;
      const preview = titled.length > 1 ? titled[titled.length - 1] : lines.slice(2).filter((l) => l !== String(unread)).join(' ');
      const mine = !!row.querySelector('[data-icon^="status-"], [data-icon*="check"], [data-icon="msg-time"]') || /^you:/i.test(preview);
      // "Message yourself" shows as "Your Name (You)", on one line or two.
      const self = /\\(you\\)/i.test(row.innerText) || /\\(you\\)/i.test(chat);
      // Today's messages show a clock time, yesterday's say "Yesterday".
      const recent = lines.some((l) => /^\\d{1,2}:\\d{2}(\\s?[ap]m)?$/i.test(l) || /^yesterday$/i.test(l));
      // Verified businesses carry a badge by their name (icon or label saying "verified").
      const verified = !!row.querySelector('[data-icon*="verified" i], [aria-label*="verified" i]');
      // Groups show a group picture placeholder, or "Name: text" previews from members.
      const group = !!row.querySelector('[data-icon*="group" i]') || (/^[^:]{1,40}:\\s/.test(preview) && !/^you:/i.test(preview));
      seen.set(chat, { chat, preview, unread, mine, self, today: recent, verified, group });
    }
  };
  const top = pane.scrollTop;
  pane.scrollTop = 0; await new Promise((r) => setTimeout(r, 500)); grab();
  for (let i = 0; i < 60 && seen.size < 300; i++) {
    const before = pane.scrollTop;
    pane.scrollTop += pane.clientHeight * 0.8;
    await new Promise((r) => setTimeout(r, 400));
    grab();
    if (pane.scrollTop === before) break;
  }
  pane.scrollTop = top;
  return [...seen.values()];
})()`;

// Chat titles in the search results for what was typed into the search box.
const SEARCHED = `(() => [...new Set([...document.querySelectorAll('#pane-side span[title]')].map((s) => s.getAttribute('title')).filter(Boolean))])()`;
const CLEAR_SEARCH = `(() => {
  const box = document.querySelector('#side div[contenteditable="true"], #side input[type="text"], div[contenteditable="true"][data-tab="3"]');
  if (!box) return false; box.focus(); document.execCommand('selectAll'); document.execCommand('delete'); box.blur(); return true;
})()`;
const norm = (s) => String(s || '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const normChat = norm;
// A chat named by phone number, however it is spaced/punctuated.
const phoneDigits = (s) => {
  const t = String(s || '').trim();
  if (!/^\+?[\d\s()-]+$/.test(t)) return '';
  const d = t.replace(/\D/g, '').replace(/^00/, '');
  return d.length >= 7 ? d : '';
};
function sameChat(a, b) {
  if (normChat(a) && normChat(a) === normChat(b)) return true;
  const da = phoneDigits(a), db = phoneDigits(b);
  if (!da || !db) return false;
  if (da === db) return true;
  // +91 98765 43210 vs 9876543210: same number with/without country code.
  const [short, long] = da.length < db.length ? [da, db] : [db, da];
  return short.length >= 10 && long.length <= 15 && long.endsWith(short);
}
// The one search result that is this chat, or why not. Never guesses between
// two chats that differ only by case/spacing/number format.
function pickChatTitle(titles, chat) {
  const distinct = [...new Set((titles || []).filter(Boolean))];
  const exact = distinct.filter((t) => t === chat);
  if (exact.length === 1) return { title: exact[0], ambiguous: [] };
  const matches = distinct.filter((t) => sameChat(t, chat));
  if (matches.length === 1) return { title: matches[0], ambiguous: [] };
  if (matches.length > 1) return { title: null, ambiguous: matches };
  return { title: null, ambiguous: [] };
}
// A distinctive piece of our message to look for among outgoing messages.
function messageSnippet(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('> '));
  const line = lines.sort((a, b) => b.length - a.length)[0] || '';
  return norm(line).slice(0, 60);
}
// Confirmed only by a NEW outgoing message (past the baseline count taken
// before typing) in the same chat. An old identical message proves nothing.
function isConfirmed({ baseline = 0, outs = [], composer = '', text = '', header = '', chat = '' } = {}) {
  if (chat && header && !sameChat(header, chat)) return false;
  const fresh = outs.length >= baseline ? outs.slice(baseline) : outs;
  if (!fresh.length) return false;
  const snip = messageSnippet(text);
  if (snip && fresh.some((o) => norm(o).includes(snip.slice(0, 40)))) return true;
  // Quoted replies and link previews can reword the bubble; a new outgoing
  // bubble plus an empty composer right after Enter is still our send.
  return !norm(composer);
}
// Errors carry whether the message definitely did not go out. The notifier
// only falls back to the phone when safeToFallback is true.
function waError(message, { outcome = 'failed', safeToFallback = true, retryLater = false, code = '' } = {}) {
  const e = new Error(message);
  e.outcome = outcome; e.safeToFallback = safeToFallback; e.retryLater = retryLater; e.code = code;
  if (outcome === 'ambiguous') e.ambiguous = true;
  return e;
}

// The last N messages of the open chat, with images as data URLs.
const OPEN_CHAT = (n) => `(async () => {
  const header = document.querySelector('#main header span[title], #main header [dir="auto"]');
  const chat = header ? (header.getAttribute('title') || header.textContent) : '';
  const nodes = [...document.querySelectorAll('#main [data-pre-plain-text], #main div[role="row"]')];
  const msgs = [];
  for (const row of nodes.slice(-${n})) {
    const pre = row.closest('[data-pre-plain-text]') || row.querySelector('[data-pre-plain-text]');
    const meta = pre ? pre.getAttribute('data-pre-plain-text') : '';
    const text = [...row.querySelectorAll('span.selectable-text, .copyable-text span')].map((s) => s.innerText).join('\\n').trim();
    const out = !!row.closest('.message-out') || !!row.querySelector('.message-out');
    const images = [];
    for (const img of row.querySelectorAll('img[src^="blob:"]')) {
      if (img.naturalWidth < 120) continue;
      try {
        const blob = await (await fetch(img.src)).blob();
        images.push(await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); }));
      } catch {}
    }
    if (text || images.length) msgs.push({ meta, text, out, images });
  }
  const seen = new Set();
  return { chat, messages: msgs.filter((m) => { const k = m.meta + m.text + m.images.length; if (seen.has(k)) return false; seen.add(k); return true; }) };
})()`;

class WhatsApp {
  // store: { load() -> { chat: lastPreview }, save(map) } remembers what the chat list
  // showed last time, so messages that came while the PC was off are still caught.
  // onVerified(chats): chats shown with a verified-business badge.
  // chatStore: { load() -> [{ chat, group }], save(list) } the chat list, for picking who to tell.
  constructor({ onMessage, onStatus, onVerified, log, store, chatStore, sweepEveryMin = 2 }) {
    this.onMessage = onMessage;
    this.onVerified = onVerified;
    this.onStatus = onStatus;
    this.log = log;
    this.store = store;
    this.sweepEveryMin = sweepEveryMin;
    this.win = null;
    this.status = 'off';
    this.sending = Promise.resolve();
    this._seen = new Map();
    this._last = (store && store.load()) || null; // null = never swept on this PC
    this._sweptAt = 0;
    this.chatStore = chatStore;
    this.chats = (chatStore && chatStore.load()) || [];
  }

  // Compare every chat's latest preview with last time; new ones from others (or
  // anything in your own "Message yourself" chat) go through as incoming messages.
  async sweep() {
    const rows = await this._js(SWEEP);
    if (!rows) return 0;
    const first = this._last === null;
    const last = this._last || {};
    let n = 0;
    const list = rows.filter((r) => !r.self).map((r) => ({ chat: r.chat, group: !!r.group }));
    if (list.length) { this.chats = list; this.chatStore?.save(list); }
    const verified = rows.filter((r) => r.verified).map((r) => r.chat);
    if (verified.length) this.onVerified?.(verified);
    for (const r of rows) {
      const changed = last[r.chat] !== r.preview;
      last[r.chat] = r.preview;
      if (!changed || !r.preview) continue;
      if (r.mine && !r.self) continue; // your own replies to others
      if (first && !(r.today || r.unread)) continue; // first run: only today's and yesterday's messages
      n++;
      this._incoming({ kind: r.self ? 'self' : 'sweep', title: r.chat, body: r.preview, at: Date.now() });
    }
    this._last = last;
    this._sweptAt = Date.now();
    this.store?.save(last);
    if (n) this.log?.(`WhatsApp chat list: ${n} new message${n > 1 ? 's' : ''} checked`);
    return n;
  }

  start() {
    if (this.win && !this.win.isDestroyed()) return;
    const ses = session.fromPartition('persist:whatsapp');
    ses.setUserAgent(UA);
    ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'notifications'));
    ses.setPermissionCheckHandler((_wc, perm) => perm === 'notifications');
    this.win = new BrowserWindow({
      width: 1100, height: 800, show: false, title: 'WhatsApp (AV Courier)',
      webPreferences: { partition: 'persist:whatsapp', backgroundThrottling: false, contextIsolation: true, sandbox: true },
    });
    this.win.on('close', (e) => { if (!this.quitting) { e.preventDefault(); this.win.hide(); } });
    const wc = this.win.webContents;
    wc.setWindowOpenHandler(({ url }) => { require('electron').shell.openExternal(url); return { action: 'deny' }; });
    wc.on('dom-ready', () => wc.executeJavaScript(HOOK).catch(() => {}));
    wc.on('console-message', (_e, _level, message) => {
      if (!message.startsWith(TAG)) return;
      try { this._incoming(JSON.parse(message.slice(TAG.length))); } catch {}
    });
    wc.loadURL(URL, { userAgent: UA });
    this._setStatus('loading');
    this.poll = setInterval(() => this._tick(), 15000);
    setTimeout(() => this._tick(), 5000);
  }

  stop() {
    clearInterval(this.poll);
    if (this.win && !this.win.isDestroyed()) { this.quitting = true; this.win.destroy(); }
    this.win = null;
    this._setStatus('off');
  }

  show() { this.start(); this.win.show(); this.win.focus(); }

  _setStatus(s) { if (s !== this.status) { this.status = s; this.onStatus?.(s); } }

  async _js(code) { return this.win.webContents.executeJavaScript(code, true); }

  async _tick() {
    if (!this.win || this.win.isDestroyed() || this._busy) return;
    try {
      const s = await this._js(STATE);
      this._setStatus(s);
      if (s === 'qr' && !this.win.isVisible()) this.show();
      if (s === 'ready') {
        await this._js(HOOK);
        for (const u of await this._js(UNREAD)) this._incoming({ kind: 'unread', title: u.chat, body: u.preview, at: Date.now() });
        if (Date.now() - this._sweptAt > this.sweepEveryMin * 60000) await this.sweep();
      }
    } catch { /* page navigating */ }
  }

  _incoming({ title, body, at, kind }) {
    // Previews come wrapped in invisible direction marks (U+202A … U+202C).
    const strip = (s) => String(s || '').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').trim();
    title = strip(title); body = strip(body);
    // WhatsApp's own announcements are never requests.
    if (!title || !body || /^whatsapp$/i.test(title)) return;
    // The same message can arrive by notification and by the unread sweep.
    const key = `${title}\u0000${body}`;
    if (this._seen.has(key) && at - this._seen.get(key) < 6 * 3600000) return;
    this._seen.set(key, at);
    if (this._seen.size > 2000) this._seen = new Map([...this._seen].slice(-1000));
    // Group popups read "Sender: text"; direct chats have the contact as title.
    let sender = title, text = body;
    const m = /^([^:]{1,60}):\s([\s\S]+)$/.exec(body);
    if (m && (kind === 'notification' || kind === 'sweep') && !/^https?$/i.test(m[1])) { sender = `${m[1]} (${title})`; text = m[2]; }
    // Your own chat is an inbox: forward or paste a request there to add it.
    if (kind === 'self') sender = `${title} (forwarded to yourself)`;
    this.onMessage({
      channel: 'whatsapp',
      externalId: `wa:${title}:${at}`,
      from: { name: sender, chat: title },
      text,
      images: [],
      receivedAt: at,
      hasMedia: /📷|photo|image|📄|document/i.test(body) && body.length < 40,
    });
  }

  // Grab the open chat's recent messages (with pictures) as one request.
  async importOpenChat(n = 12) {
    if (this.status !== 'ready') throw new Error('Open WhatsApp and link it first');
    const r = await this._js(OPEN_CHAT(n));
    if (!r.chat) throw new Error('Open the chat in the WhatsApp window first');
    const incoming = r.messages.filter((m) => !m.out);
    return { chat: r.chat, text: incoming.map((m) => `${m.meta}${m.text}`.trim()).join('\n'), images: incoming.flatMap((m) => m.images).slice(0, 5) };
  }

  // Is there a chat with exactly this name? Typed into the search box and cleared again:
  // no chat is opened and nothing is sent. Resolves { found, matchedTitle, ambiguous, similar },
  // or { found: null, why } when WhatsApp Web is not linked on this PC.
  checkChat(chat) {
    const run = this.sending.then(() => this._checkChat(String(chat || '').trim()));
    this.sending = run.catch(() => {});
    return run;
  }

  async _searchTitles(term) {
    const focused = await this._js(`(() => {
      const box = document.querySelector('#side div[contenteditable="true"], #side input[type="text"], div[contenteditable="true"][data-tab="3"]');
      if (!box) return false; box.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return true;
    })()`);
    if (!focused) throw waError('WhatsApp search box not found', { retryLater: true, code: 'no-search-box' });
    await this.win.webContents.insertText(term);
    let titles = [], stable = 0, lastKey = '';
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      titles = await this._js(SEARCHED).catch(() => titles);
      if (pickChatTitle(titles, term).title || pickChatTitle(titles, term).ambiguous.length) break;
      const key = titles.join('\u0000');
      stable = key === lastKey ? stable + 1 : 0;
      lastKey = key;
      if (i >= 5 && stable >= 4) break; // results settled, no match
    }
    return titles;
  }

  async _checkChat(chat) {
    if (!chat) return { found: false, similar: [] };
    if (this.status !== 'ready') return { found: null, similar: [], why: this.status === 'qr' ? 'WhatsApp Web needs to be linked: scan the QR code' : 'WhatsApp Web is not open on this PC' };
    this._busy = true;
    try {
      const terms = [chat, phoneDigits(chat)].filter((t, i, a) => t && a.indexOf(t) === i);
      let titles = [];
      for (const term of terms) {
        titles = await this._searchTitles(term);
        const pick = pickChatTitle(titles, chat);
        if (pick.title) return { found: true, matchedTitle: pick.title, similar: [] };
        if (pick.ambiguous.length) return { found: false, ambiguous: pick.ambiguous, similar: pick.ambiguous };
      }
      const similar = titles.filter((t) => norm(t).includes(norm(chat)) || norm(chat).includes(norm(t))).slice(0, 6);
      return { found: false, similar };
    } finally {
      this._busy = false;
      await this._js(CLEAR_SEARCH).catch(() => {});
    }
  }

  // opts.quote: the message being answered. Sent as a WhatsApp reply to it when possible,
  // otherwise with their words quoted on top ("> …"). Resolves { quoted: 'reply' | 'text' | '' }.
  send(chat, text, opts = {}) {
    // One at a time: each send drives the same page.
    const run = this.sending.then(() => this._send(chat, text, opts));
    this.sending = run.catch(() => {});
    return run;
  }

  async _key(code, modifiers = []) {
    const wc = this.win.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: code, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode: code, modifiers });
    await sleep(80);
  }

  // Page script with a deadline. A hung page must not hang the send queue;
  // whether a timeout is safe depends on how far the send had got.
  async _jsT(code, ms, phase) {
    let timer;
    try {
      return await Promise.race([
        this._js(code),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('WhatsApp Web did not answer')), ms); }),
      ]);
    } catch (e) {
      if (/did not answer/.test(e.message)) {
        const entered = phase === 'entered' || phase === 'typing';
        throw waError(entered
          ? 'Message typed but not confirmed as sent: check the WhatsApp window before trying again'
          : 'WhatsApp Web did not answer before the message was typed',
        entered ? { outcome: 'ambiguous', safeToFallback: false, code: 'timeout-after-typing' }
          : { retryLater: true, code: 'page-timeout' });
      }
      throw e;
    } finally { clearTimeout(timer); }
  }

  async _composerState() {
    return this._jsT(`(() => {
      const h = document.querySelector('#main header span[title], #main header [dir="auto"]');
      const box = document.querySelector('#main footer div[contenteditable="true"]');
      const outs = [...document.querySelectorAll('#main .message-out')].map((m) => m.innerText || '');
      return { header: h ? (h.getAttribute('title') || h.textContent || '') : '',
        composer: box ? (box.innerText || '') : null, outs, outCount: outs.length };
    })()`, 8000, 'reading');
  }

  async _clearComposer() {
    await this._js(`(() => { const b = document.querySelector('#main footer div[contenteditable="true"]');
      if (!b) return false; b.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return true; })()`).catch(() => {});
    await sleep(200);
    const st = await this._composerState().catch(() => null);
    return !!st && !norm(st.composer);
  }

  // Open the exact chat (never a similarly-named one) and prove it by the
  // header. Nothing is typed until the header matches.
  async _openChat(chat) {
    const terms = [chat, phoneDigits(chat)].filter((t, i, a) => t && a.indexOf(t) === i);
    let lastTitles = [];
    for (const term of terms) {
      const titles = await this._searchTitles(term);
      lastTitles = titles;
      const pick = pickChatTitle(titles, chat);
      if (pick.ambiguous.length) {
        await this._js(CLEAR_SEARCH).catch(() => {});
        throw waError(`More than one WhatsApp chat matches “${chat}” (${pick.ambiguous.join(', ')}): pick the exact chat name first`,
          { code: 'ambiguous-recipient' });
      }
      if (!pick.title) continue;
      const q = JSON.stringify(pick.title);
      const clicked = await this._jsT(`(() => {
        const hit = [...document.querySelectorAll('#pane-side span[title]')].find((s) => s.getAttribute('title') === ${q});
        if (!hit) return false;
        const row = hit.closest('[role="listitem"], [role="row"], [tabindex]') || hit;
        for (const t of ['mousedown', 'mouseup', 'click']) row.dispatchEvent(new MouseEvent(t, { bubbles: true }));
        return true;
      })()`, 8000, 'opening');
      if (!clicked) continue;
      for (let i = 0; i < 24; i++) {
        await sleep(250);
        const st = await this._composerState().catch(() => null);
        if (st && st.composer !== null && sameChat(st.header, pick.title)) {
          await this._js(CLEAR_SEARCH).catch(() => {}); // unfilter the chat list for sweeps
          return pick.title;
        }
      }
      // Clicked, but a different chat (or none) opened: nothing typed, safe.
      await this._js(CLEAR_SEARCH).catch(() => {});
      throw waError(`Could not open the chat with ${chat}`, { retryLater: true, code: 'open-failed' });
    }
    await this._js(CLEAR_SEARCH).catch(() => {});
    const similar = lastTitles.filter((t) => norm(t).includes(norm(chat))).slice(0, 4);
    throw waError(`WhatsApp chat not found: ${chat}${similar.length ? ` (similar: ${similar.join(', ')})` : ''}`,
      { retryLater: true, code: 'chat-not-found' });
  }

  async _send(chat, text, opts = {}) {
    chat = String(chat || '').replace(/\s+/g, ' ').trim();
    text = String(text || '');
    if (!chat) throw waError('WhatsApp recipient is missing', { code: 'no-recipient' });
    if (!text.trim()) throw waError('Message is empty', { code: 'empty-message' });
    this._busy = true;
    try {
      this.start();
      for (let i = 0; i < 40 && this.status !== 'ready'; i++) { await sleep(1000); this._busy = false; await this._tick(); this._busy = true; }
      if (this.status !== 'ready') {
        throw waError(this.status === 'qr' ? 'WhatsApp needs to be linked: scan the QR code' : 'WhatsApp Web did not load',
          { retryLater: true, code: 'not-ready' });
      }
      const wc = this.win.webContents;
      const title = await this._openChat(chat);

      const before = await this._composerState();
      const baseline = before.outCount;
      const draft = norm(before.composer);
      let alreadyTyped = false;
      if (draft) {
        if (draft === norm(text) || draft.includes(messageSnippet(text))) alreadyTyped = true;
        else throw waError(`The WhatsApp chat with ${title} already has an unsent draft: send or clear it in WhatsApp first, so it is not sent with this message`,
          { code: 'existing-draft' });
      }

      let quoted = '';
      const want = quoteLine(opts.quote);
      if (want && !alreadyTyped) {
        quoted = (await this._js(REPLY_TO(want)).catch(() => false)) ? 'reply' : 'text';
        if (quoted === 'text') text = withQuote(text, want);
        await this._js(`(() => { const b = document.querySelector('#main footer div[contenteditable="true"]'); if (b) b.focus(); return !!b; })()`).catch(() => {});
        await sleep(150);
      }

      if (!alreadyTyped) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          await this._js(`(() => { const b = document.querySelector('#main footer div[contenteditable="true"]'); if (b) b.focus(); return !!b; })()`).catch(() => {});
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]) await wc.insertText(lines[i]);
            if (i < lines.length - 1) await this._key('Enter', ['shift']);
          }
          await sleep(250);
          const st = await this._composerState().catch(() => null);
          if (st && norm(st.composer).includes(messageSnippet(text).slice(0, 40))) break;
          if (attempt === 2) {
            const cleared = await this._clearComposer();
            throw waError(cleared
              ? 'The message could not be typed into WhatsApp Web'
              : 'Message typed but not confirmed as sent: check the WhatsApp window before trying again',
            cleared ? { retryLater: true, code: 'typing-failed' }
              : { outcome: 'ambiguous', safeToFallback: false, code: 'typing-unconfirmed' });
          }
          await this._clearComposer();
        }
      }

      // The chat must still be the right one at the moment Enter is pressed.
      const preEnter = await this._composerState();
      if (!sameChat(preEnter.header, title)) {
        const cleared = await this._clearComposer();
        throw waError(cleared
          ? `The WhatsApp chat changed before sending, so nothing was sent to ${title}`
          : 'Message typed but not confirmed as sent: check the WhatsApp window before trying again',
        cleared ? { retryLater: true, code: 'chat-changed' }
          : { outcome: 'ambiguous', safeToFallback: false, code: 'chat-changed-draft' });
      }

      await this._key('Enter');
      // Confirm by polling: one check at 1.2s used to miss slow sends, and
      // the phone fallback then sent a second copy.
      let clickedSend = false;
      for (let i = 0; i < 24; i++) {
        await sleep(i === 0 ? 600 : 350);
        const st = await this._jsT(`(() => {
          const main = document.querySelector('#main');
          const scroller = main && [...main.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight && d.querySelector('.message-out'));
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
          const h = document.querySelector('#main header span[title], #main header [dir="auto"]');
          const box = document.querySelector('#main footer div[contenteditable="true"]');
          const outs = [...document.querySelectorAll('#main .message-out')].map((m) => m.innerText || '');
          return { header: h ? (h.getAttribute('title') || h.textContent || '') : '',
            composer: box ? (box.innerText || '') : null, outs };
        })()`, 8000, 'entered').catch(() => null);
        if (!st) continue;
        if (isConfirmed({ baseline, outs: st.outs, composer: st.composer, text, header: st.header, chat: title })) {
          return { status: 'sent', route: 'whatsapp-web', quoted, chat: title, confirmedBy: 'outgoing-message' };
        }
        // Enter did not take (focus lost): one click on the Send button.
        if (!clickedSend && i >= 6 && norm(st.composer) && sameChat(st.header, title)) {
          clickedSend = true;
          await this._js(`(() => {
            const btn = document.querySelector('#main footer button[aria-label*="send" i], #main footer [data-icon="send"], #main footer [data-testid="send"]');
            const el = btn && (btn.closest('button, [role="button"]') || btn);
            if (!el) return false;
            for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true }));
            return true;
          })()`).catch(() => {});
        }
      }
      throw waError('Message typed but not confirmed as sent: check the WhatsApp window before trying again',
        { outcome: 'ambiguous', safeToFallback: false, code: 'unconfirmed' });
    } finally {
      this._busy = false;
    }
  }
}

module.exports = { WhatsApp, normChat, sameChat, pickChatTitle, messageSnippet, isConfirmed, waError, phoneDigits };
