// No-silent-loss / security hardening: sync identity+ordering, Gmail cursor,
// catalogue preview/rollback, spreadsheet limits, preload, intake recovery.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const XLSX = require('xlsx');
const { RequestSync, FolderBackend, keyOf, matchCandidates, validateEvent, parseEvents, chunkLines } = require('../electron/sync');
const { GmailWatcher, resolveCursor, cursorKey } = require('../electron/mail');
const { Catalog, validateCatalogJSON } = require('../electron/catalog');
const { readSheet, readSheetBuffer, assertSheetLimits, sheetWarnings, parseZipDirectory } = require('../electron/sheet');
const { recoveryRecord, intakeDecision, heuristic } = require('../electron/extract');
const { ignoredMatch, validateSenderLists } = require('../electron/senders');
const { validateCall } = require('../electron/preload');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'avc-hard-'));
const T0 = Date.UTC(2026, 11, 11, 9, 0, 0);

// --------------------------------------------------------------- sync
function computer(name, backend, clock) {
  let state = {};
  const c = { requests: [] };
  c.sync = new RequestSync({
    backend: () => backend, machine: () => name, getRequests: () => c.requests,
    onApplied: () => c.sync.noteChanges(),
    store: { load: () => JSON.parse(JSON.stringify(state)), save: (s) => { state = JSON.parse(JSON.stringify(s)); } },
    now: () => clock.t,
  });
  c.add = (r) => { c.requests.unshift({ status: 'new', history: [], ...r }); c.sync.noteChanges(); return c.requests[0]; };
  c.set = async (id, status, text) => {
    const r = c.requests.find((x) => x.id === id);
    r.status = status; r.history.push({ at: clock.t, text });
    c.sync.noteChanges();
    await c.sync.flush();
  };
  return c;
}
const wa = (id, at, text = 'Bhai folder 3034 no data joie che') => ({
  id, channel: 'whatsapp', externalId: `wa:Ravi Patel:${at}`,
  from: { name: 'Ravi Patel', chat: 'Ravi Patel' }, text, receivedAt: at,
});

test('sync: a later change wins even when that computer clock is an hour behind', async () => {
  const dir = tmp();
  const pcClock = { t: T0 };
  const macClock = { t: T0 - 3600000 }; // skewed behind
  const pc = computer('PC', new FolderBackend(() => dir), pcClock);
  const mac = computer('Mac', new FolderBackend(() => dir), macClock);
  pc.add(wa('p1', T0));
  mac.add(wa('m1', T0 + 2000));
  pcClock.t += 60000;
  await pc.set('p1', 'replied', 'Replied');
  assert.equal(await mac.sync.poll(), 1);
  assert.equal(mac.requests[0].status, 'replied');
  // Mac now closes it, but its wall clock says an hour BEFORE the reply.
  macClock.t = T0 - 3600000;
  await mac.set('m1', 'closed', 'Marked closed');
  assert.equal(await pc.sync.poll(), 1);
  assert.equal(pc.requests[0].status, 'closed', 'causal (Lamport) order beats wall time');
});

test('sync: an update matching two requests equally is held, then resolvable', async () => {
  const dir = tmp();
  const clock = { t: T0 };
  const pc = computer('PC', new FolderBackend(() => dir), clock);
  const mac = computer('Mac', new FolderBackend(() => dir), clock);
  pc.add(wa('p1', T0));
  // Mac caught what looks like the same message twice (duplicate local requests).
  mac.add(wa('m1', T0 + 1000));
  mac.add(wa('m2', T0 + 1000));
  clock.t += 60000;
  await pc.set('p1', 'replied', 'Replied');
  assert.equal(await mac.sync.poll(), 0, 'ambiguous update is not applied to a guess');
  assert.equal(mac.sync.info().ambiguous.length, 1);
  assert.equal(mac.sync.info().waiting, 1);
  const eventId = mac.sync.info().ambiguous[0].eventId;
  assert.ok(mac.sync.resolveAmbiguous(eventId, 'm2'));
  assert.equal(mac.requests.find((r) => r.id === 'm2').status, 'replied');
  assert.equal(mac.requests.find((r) => r.id === 'm1').status, 'new');
  assert.equal(mac.sync.info().waiting, 0);
});

test('sync: identity needs more than a short shared opening', () => {
  const short = { id: 'a', channel: 'whatsapp', from: { chat: 'Ravi' }, text: 'ok bhai send', receivedAt: T0 };
  const later = { ...short, id: 'b', receivedAt: T0 + 10 * 60000 };
  assert.equal(matchCandidates(keyOf(short), [later]).candidates.length, 0);
  const email = { id: 'e', channel: 'email', externalId: 'uid:1', from: { name: 'Asha', address: 'asha@x.in' }, subject: 'Garba video', text: 'Please send the Garba video from Adalaj', receivedAt: T0 };
  const otherSender = { ...email, id: 'e2', from: { name: 'Asha', address: 'other@x.in' } };
  assert.equal(matchCandidates(keyOf(email), [otherSender]).candidates.length, 0, 'different sender, same words: not the same email');
  assert.equal(matchCandidates(keyOf(email), [{ ...email, id: 'e3', receivedAt: T0 + 86400000 }]).candidates.length, 1, 'same sender+subject next day still matches');
});

test('sync: invalid and oversized events are rejected, never applied', async () => {
  const dir = tmp();
  const clock = { t: T0 };
  const mac = computer('Mac', new FolderBackend(() => dir), clock);
  mac.add(wa('m1', T0));
  const good = { id: 'ev1', at: T0, machine: 'PC', origin: 'aa', lamport: 1, rev: 1, status: 'replied', note: 'Replied', key: keyOf(wa('p1', T0)) };
  const lines = [
    JSON.stringify(good),
    JSON.stringify({ ...good, id: 'ev2', status: 'pwned' }),
    JSON.stringify({ ...good, id: 'ev3', at: T0 + 30 * 86400000 }),
    JSON.stringify({ ...good, id: 'ev4', key: { channel: 'whatsapp', chat: '', head: '' } }),
    'not json at all',
    JSON.stringify({ ...good, id: 'ev5', note: 'x'.repeat(20000) }),
  ];
  fs.writeFileSync(path.join(dir, 'PC-aa.jsonl'), lines.join('\n') + '\n');
  assert.equal(await mac.sync.poll(), 1);
  assert.equal(mac.requests[0].status, 'replied');
  assert.ok(mac.sync.info().rejected >= 5);
  assert.equal(validateEvent({ ...good, lamport: -1 }).ok, false);
  assert.equal(parseEvents(lines.join('\n'), T0).events.length, 1);
});

test('sync: snapshot backfill publishes handled requests once, and never overwrites handled state', async () => {
  const dir = tmp();
  const clock = { t: T0 };
  const pc = computer('PC', new FolderBackend(() => dir), clock);
  const mac = computer('Mac', new FolderBackend(() => dir), clock);
  // Handled before sync was switched on: first sight is already 'delivered'.
  pc.requests.unshift({ ...wa('p1', T0), status: 'delivered', history: [{ at: T0, text: 'Told Ravi' }] });
  pc.sync.noteChanges();
  mac.add(wa('m1', T0 + 1000));
  assert.equal(pc.sync.publishSnapshot(), 1);
  await pc.sync.flush();
  assert.equal(pc.sync.publishSnapshot(), 0, 'deterministic ids: no duplicate snapshot');
  assert.equal(await mac.sync.poll(), 1);
  assert.equal(mac.requests[0].status, 'delivered');

  // A snapshot must not undo a different handled status on the receiver.
  const dir2 = tmp();
  const pc2 = computer('PC', new FolderBackend(() => dir2), clock);
  const mac2 = computer('Mac', new FolderBackend(() => dir2), clock);
  pc2.requests.unshift({ ...wa('p1', T0), status: 'dismissed', history: [] });
  pc2.sync.noteChanges();
  mac2.requests.unshift({ ...wa('m1', T0), status: 'delivered', history: [] });
  mac2.sync.noteChanges();
  pc2.sync.publishSnapshot();
  await pc2.sync.flush();
  await mac2.sync.poll();
  assert.equal(mac2.requests[0].status, 'delivered');
});

test('sync: chunking splits on line boundaries within the cap', () => {
  const text = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(100) })).join('\n') + '\n';
  const chunks = chunkLines(text, 1024);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(Buffer.byteLength(c) <= 1024);
  assert.equal(chunks.join(''), text);
  assert.throws(() => chunkLines('x'.repeat(2000) + '\n', 1024), /too large/);
});

test('sync: folder compaction preserves unparseable lines', async () => {
  const dir = tmp();
  const backend = new FolderBackend(() => dir);
  const old = JSON.stringify({ id: 'old', at: 1 });
  fs.writeFileSync(path.join(dir, 'PC-aa.jsonl'), `${old}\n{"half-written\n`);
  await backend.compact('PC-aa.jsonl', T0);
  const kept = fs.readFileSync(path.join(dir, 'PC-aa.jsonl'), 'utf8');
  assert.ok(!kept.includes('"old"'));
  assert.ok(kept.includes('half-written'), 'a possibly half-synced line is not deleted');
  await assert.rejects(() => backend.append('../escape.jsonl', 'x\n'), /Bad sync file name/);
});

// --------------------------------------------------------------- gmail
function fakeImap({ validity = '111', messages = [] } = {}) {
  const server = { validity, messages: new Map(messages.map((m) => [m.uid, m])), sessions: 0, searches: [] };
  const connect = () => ({
    mailbox: { get uidValidity() { return server.validity; } },
    async connect() { server.sessions++; },
    async logout() {},
    async getMailboxLock() { return { release() {} }; },
    async search(q) {
      server.searches.push(q);
      const all = [...server.messages.values()];
      if (q.uid) {
        const from = Number(String(q.uid).split(':')[0]);
        const hits = all.filter((m) => m.uid >= from).map((m) => m.uid);
        // IMAP n:* returns the last message even when n is past it.
        if (!hits.length && all.length) return [Math.max(...all.map((m) => m.uid))];
        return hits;
      }
      if (q.since) return all.filter((m) => m.date >= q.since).map((m) => m.uid);
      return all.map((m) => m.uid);
    },
    async *fetch(uids, what) {
      for (const uid of uids) {
        const m = server.messages.get(uid);
        if (!m) continue;
        yield what.source ? { uid, source: Buffer.from(JSON.stringify(m.mail)) } : { uid, size: m.size ?? 1000 };
      }
    },
  });
  return { server, connect };
}
const mailMsg = (uid, date, extra = {}) => ({
  uid, date,
  mail: {
    messageId: `<m${uid}@x.in>`, subject: `Request ${uid}`, text: 'Please send the video',
    date, from: { value: [{ name: 'Asha', address: 'asha@x.in' }] },
    headers: new Map(), attachments: [], references: [], ...extra,
  },
});
function watcher(fake, cfg, onMessage) {
  return new GmailWatcher({
    getConfig: () => cfg, onMessage, log: () => {},
    connect: fake.connect, parseMessage: async (src) => JSON.parse(src.toString()),
    now: () => T0,
  });
}

test('gmail: UID backfill has no date limit once a cursor exists', async () => {
  const old = new Date(T0 - 90 * 86400000);
  const fake = fakeImap({ messages: [mailMsg(5, old), mailMsg(6, old)] });
  let saved = null;
  const got = [];
  const cfg = {
    user: 'me@gmail.com', pass: 'x', folder: 'INBOX',
    cursors: { [cursorKey('me@gmail.com', 'INBOX')]: { account: 'me@gmail.com', folder: 'INBOX', uidValidity: '111', lastUid: 4 } },
    saveCursor: (c) => { saved = c; },
  };
  const w = watcher(fake, cfg, async (m) => got.push(m.externalId));
  assert.equal(await w.check(), 2, 'mail from 90 days ago is caught up by UID, not date');
  assert.deepEqual(fake.server.searches[0], { uid: '5:*' });
  assert.equal(saved.lastUid, 6);
  assert.equal(saved.uidValidity, '111');
  assert.equal(got.length, 2);
});

test('gmail: cursor is keyed by account/folder/UIDVALIDITY; legacy lastUid migrates', () => {
  const cfg = { user: 'Me@Gmail.com', folder: 'INBOX', lastUid: 42 };
  const migrated = resolveCursor(cfg, '111');
  assert.equal(migrated.lastUid, 42);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.account, 'me@gmail.com');
  // A cursor saved for another folder is not reused for INBOX.
  const other = resolveCursor({
    user: 'me@gmail.com', folder: 'INBOX',
    cursor: { account: 'me@gmail.com', folder: 'Requests', uidValidity: '111', lastUid: 99 },
  }, '111');
  assert.equal(other.lastUid, 0);
  // UIDVALIDITY change: UIDs were renumbered, so the position resets.
  const reset = resolveCursor({
    user: 'me@gmail.com', folder: 'INBOX',
    cursors: { [cursorKey('me@gmail.com', 'INBOX')]: { uidValidity: '111', lastUid: 42 } },
  }, '222');
  assert.equal(reset.lastUid, 0);
  assert.equal(reset.reset, true);
});

test('gmail: cursor advances per message; a failing message retries then dead-letters', async () => {
  const fake = fakeImap({ messages: [mailMsg(1, new Date(T0)), mailMsg(2, new Date(T0)), mailMsg(3, new Date(T0))] });
  let saved = null;
  const dead = [];
  const got = [];
  const cfg = {
    user: 'me@gmail.com', pass: 'x', folder: 'INBOX', lookbackDays: 3, maxAttempts: 2,
    saveCursor: (c) => { saved = JSON.parse(JSON.stringify(c)); cfg.cursors = { [cursorKey(c.account, c.folder)]: c }; },
    onDeadLetter: (d) => dead.push(d),
  };
  const w = watcher(fake, cfg, async (m) => {
    if (m.externalId === '<m2@x.in>') throw new Error('analysis exploded');
    got.push(m.externalId);
  });
  await assert.rejects(() => w.check(), /analysis exploded/);
  assert.equal(saved.lastUid, 1, 'message 1 done, cursor stops before the failing one');
  assert.equal(saved.failures[2], 1);
  assert.equal(await w.check(), 1, 'second failure dead-letters uid 2 and uid 3 still arrives');
  assert.equal(saved.lastUid, 3);
  assert.deepEqual(got, ['<m1@x.in>', '<m3@x.in>']);
  assert.equal(dead.length, 1);
  assert.equal(dead[0].uid, 2);
});

test('gmail: overlapping checks are serialized and reserveExternalId dedupes', async () => {
  const fake = fakeImap({ messages: [mailMsg(1, new Date(T0))] });
  const got = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const cfg = {
    user: 'me@gmail.com', pass: 'x', folder: 'INBOX',
    reserveExternalId: async (id) => id !== '<m1@x.in>', // already reserved elsewhere
  };
  const w = watcher(fake, cfg, async (m) => { await gate; got.push(m); });
  const a = w.check();
  const b = w.check();
  release();
  assert.equal(await a, 0);
  assert.equal(await b, 0);
  assert.equal(got.length, 0, 'reserved message is not delivered twice');
  assert.ok(fake.server.sessions <= 2, 'coalesced: at most one rerun');
});

// --------------------------------------------------------------- catalogue
function workbook(dir, name, rows, sheet = 'Raw') {
  const p = path.join(dir, name);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheet);
  XLSX.writeFile(wb, p);
  return p;
}
const CAT_ROWS = [
  ['Raw Video Id', 'Folder No.', 'Topic', 'City', 'HDD Backup'],
  ['DD-F-HD-3050-E', 3050, 'Live Garba', 'Adalaj', 'HDD-0123'],
  ['DD-F-HD-1260-E1', 1260, 'Gnanvidhi', 'Los Angeles', 'HDD-0456'],
];

test('catalogue: preview does not replace, commit does, rollback restores', () => {
  const dir = tmp();
  const a = workbook(dir, 'a.xlsx', CAT_ROWS);
  const b = workbook(dir, 'b.xlsx', [CAT_ROWS[0], ['NM-I-DV-0418-E2', 418, 'Sevarthi Shibir', 'Mumbai', 'LTO 002']]);
  const cat = new Catalog();
  cat.load([a]);
  assert.equal(cat.stats().rows, 2);
  const preview = cat.previewImport([b]);
  assert.equal(preview.rows, 1);
  assert.equal(preview.diff.rowsDelta, -1);
  assert.equal(preview.sheets[0].mapping.title, 'Topic');
  assert.equal(preview.sheets[0].sample.length, 1);
  assert.match(preview.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(cat.stats().rows, 2, 'live catalogue untouched by preview');
  cat.commitPreview(preview.id);
  assert.equal(cat.stats().rows, 1);
  assert.equal(cat.rollbackInfo().rows, 2);
  cat.rollback();
  assert.equal(cat.stats().rows, 2);
  assert.equal(cat.search('folder 3050')[0].id, 'DD-F-HD-3050-E');
  assert.throws(() => cat.commitPreview(preview.id), /no longer available/);
});

test('catalogue: role overrides in commit, atomic failure, suspicious shrink flag', () => {
  const dir = tmp();
  const cat = new Catalog();
  cat.load([workbook(dir, 'a.xlsx', CAT_ROWS)]);
  const weird = workbook(dir, 'w.xlsx', [
    ['Code', 'No.', 'What', 'Where', 'Store'],
    ['DD-F-HD-9999-E', 9999, 'Navratri', 'Adalaj', 'HDD-0001'],
  ]);
  const preview = cat.previewImport([weird]);
  assert.equal(preview.diff.suspiciousShrink, true);
  cat.commitPreview(preview.id, { 0: { title: 2, place: 3, locations: [4] } });
  assert.equal(cat.search('Navratri')[0].title, 'Navratri');
  assert.throws(() => cat.previewImport([path.join(dir, 'missing.xlsx')]), /ENOENT|no such/);
  assert.equal(cat.stats().rows, 1, 'failed preview leaves the live catalogue alone');
  const bad = cat.previewImport([weird]);
  assert.throws(() => cat.commitPreview(bad.id, { 0: { title: 99 } }), /Bad column mapping/);
  assert.throws(() => cat.commitPreview(bad.id, { 0: { nope: 1 } }), /Unknown column role/);
});

test('catalogue: saved JSON is validated and cannot pollute prototypes', () => {
  assert.throws(() => validateCatalogJSON({ sheets: 'nope' }), /sheets/);
  assert.throws(() => validateCatalogJSON({ sheets: [{ headers: ['A'], rows: [{ cells: 'x' }] }] }), /damaged row/);
  const evil = JSON.parse('{"v":4,"sheets":[],"files":[],"__proto__":{"polluted":true}}');
  const clean = validateCatalogJSON(evil);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(clean).sort(), ['files', 'importedAt', 'sheets', 'v']);
  const cat = Catalog.fromJSON({ v: 3, sheets: [{ sheetName: 'S', headers: ['Topic'], roles: { title: 0, locations: [], meta: [] }, rows: [{ cells: ['Garba'], row: 2 }] }], files: [], importedAt: 1 });
  assert.equal(cat.search('Garba').length, 1);
});

// --------------------------------------------------------------- spreadsheets
// Minimal zip builder (stored entries; CRCs are not checked by the preflight).
function zipOf(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = e.data || Buffer.alloc(0);
    const comp = e.method === 8 ? zlib.deflateRawSync(data) : data;
    const uncomp = e.uncompressedSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(e.method || 0, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(uncomp, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.method || 0, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(uncomp, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + comp.length;
  }
  const dirBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(dirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, eocd]);
}

test('sheet: zip bombs, XXE and traversal entries are refused before parsing', () => {
  const bomb = zipOf([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<x/>'), uncompressedSize: 500 * 1024 * 1024 }]);
  assert.throws(() => assertSheetLimits(bomb, 'evil.xlsx'), /expands|zip bomb/);
  const xxe = zipOf([{ name: 'xl/workbook.xml', method: 8, data: Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x/>') }]);
  assert.throws(() => assertSheetLimits(xxe, 'evil.xlsx'), /DOCTYPE\/ENTITY/);
  const traversal = zipOf([{ name: '../evil.xml', data: Buffer.from('<x/>') }]);
  assert.throws(() => assertSheetLimits(traversal, 'evil.xlsx'), /unsafe part name/);
  assert.equal(parseZipDirectory(xxe).entries[0].name, 'xl/workbook.xml');
  assert.throws(() => readSheetBuffer(Buffer.from('not a zip'), 'fake.xlsx'), /not really/);
  assert.throws(() => readSheetBuffer(Buffer.alloc(1024), 'big.csv', { maxBytes: 100 }), /too large/);
});

test('sheet: macro warning data travels with the result', () => {
  const dir = tmp();
  const p = path.join(dir, 'list.xlsm');
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Folder No.', 'Topic'], [3050, 'Garba']]), 'Needed');
  XLSX.writeFile(wb, p, { bookType: 'xlsm' });
  const s = readSheet(p);
  assert.equal(s.macro, true);
  assert.ok(s.warnings.some((w) => w.code.includes('macro')));
  assert.throws(() => readSheet(p, { allowMacros: false }), /contains macros/);
  const withVba = zipOf([{ name: 'xl/vbaProject.bin', data: Buffer.from('MZ') }]);
  assert.ok(sheetWarnings('list.xlsx', withVba).some((w) => w.code === 'contains-macros'));
});

test('sheet: row/column caps truncate with a flag, not silently', () => {
  const rows = [['Folder No.', 'Topic'], ...Array.from({ length: 300 }, (_, i) => [1000 + i, `Topic ${i}`])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Needed');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const s = readSheetBuffer(buf, 'many.xlsx');
  assert.equal(s.rows, 150);
  assert.equal(s.truncated, true);
  assert.match(s.text, /150 more rows not read/);
});

// --------------------------------------------------------------- preload / intake / senders
test('preload: allowlist and argument validation', () => {
  assert.ok(validateCall('search', ['garba']));
  assert.ok(validateCall('setSecret', ['gmail', 'abcd']));
  assert.throws(() => validateCall('phoneCatalog', []), /Unknown call/);
  assert.throws(() => validateCall('setSecret', ['evil', 'x']), /Bad arguments/);
  assert.throws(() => validateCall('importCatalog', ['not-an-array']), /Bad arguments/);
  assert.throws(() => validateCall('state', [JSON.parse('{"__proto__":{"x":1}}')]), /not allowed/);
  assert.throws(() => validateCall('state', [() => {}]), /not allowed/);
  let deep = {};
  let cur = deep;
  for (let i = 0; i < 15; i++) { cur.next = {}; cur = cur.next; }
  assert.throws(() => validateCall('state', [deep]), /nested too deeply/);
});

test('intake recovery records are bounded, deterministic and actionable', () => {
  const msg = {
    channel: 'whatsapp', externalId: 'wa:Ravi:1', text: 'folder 3034 joie che',
    from: { name: 'Ravi', chat: 'Ravi' }, receivedAt: T0, files: [{ name: 'C:\\x\\list.xlsx' }],
  };
  const a = recoveryRecord(msg, 'duplicate-suppressed', { relatedRequestId: 'r1' }, T0);
  const b = recoveryRecord(msg, 'duplicate-suppressed', {}, T0 + 1000);
  assert.equal(a.id, b.id);
  assert.deepEqual(a.actions, ['restore', 'merge', 'dismiss']);
  assert.deepEqual(a.fileNames, ['list.xlsx']);
  assert.throws(() => recoveryRecord(msg, 'whatever'), /Unknown intake/);
  assert.deepEqual(intakeDecision({ ...msg, files: [] }, heuristic('ok thanks')), { action: 'recover', reason: 'low-score', status: null });
  assert.equal(intakeDecision(msg, heuristic('Bhai folder 3034 no data joie che')).action, 'accept');
});

test('senders: name-only email match is flagged weak; lists are sanitized', () => {
  const lists = { verified: ['Urban Company', 42, 'Urban Company'], ignored: [{ key: 'email:alerts@bank.in', channel: 'email', name: 'alerts@bank.in', display: 'Bank Alerts' }, { key: 'bogus' }, null] };
  const clean = validateSenderLists(lists);
  assert.deepEqual(clean.verified, ['Urban Company']);
  assert.equal(clean.ignored.length, 1);
  assert.deepEqual(
    ignoredMatch({ channel: 'email', from: { name: 'Bank Alerts' } }, lists),
    { reason: 'ignored sender', strength: 'name-only' },
  );
  assert.deepEqual(
    ignoredMatch({ channel: 'email', from: { name: 'Bank', address: 'alerts@bank.in' } }, lists),
    { reason: 'ignored sender', strength: 'exact' },
  );
  assert.equal(ignoredMatch({ channel: 'whatsapp', from: { chat: 'Ravi' } }, lists).reason, '');
});
