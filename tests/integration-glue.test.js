// Integration glue between the review workstreams: state-file safety,
// catalogue rollback persistence, renderer/main/preload contract alignment,
// notifier verified wording, and protocol v2 on the phone remote.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readJSONFile, writeJSONFile, quarantineFile, pruneHeld } = require('../electron/statefile');
const { Catalog } = require('../electron/catalog');
const { Notifier } = require('../electron/notifier');
const { Remote, PROTOCOL } = require('../electron/remote');
const { RENDERER_METHODS } = require('../electron/methods');
const preload = require('../electron/preload');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'avc-glue-'));
const read = (f) => fs.readFileSync(f, 'utf8');

test('state files: atomic writes rotate .bak/.bak.2 and corrupt mains recover', () => {
  const dir = tmp();
  const f = path.join(dir, 'requests.json');
  writeJSONFile(f, [{ id: 1 }]);
  writeJSONFile(f, [{ id: 2 }]);
  writeJSONFile(f, [{ id: 3 }]);
  assert.deepEqual(JSON.parse(read(f)), [{ id: 3 }]);
  assert.deepEqual(JSON.parse(read(`${f}.bak`)), [{ id: 2 }], 'previous good state kept');
  assert.deepEqual(JSON.parse(read(`${f}.bak.2`)), [{ id: 1 }], 'the one before that too');
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0, 'no temp files left');

  // Corrupt main: quarantined with bytes kept, recovered from .bak, main restored.
  fs.writeFileSync(f, '[{"id":3},');
  const recoveries = [];
  const value = readJSONFile(f, [], { onRecovery: (r) => recoveries.push(r) });
  assert.deepEqual(value, [{ id: 2 }]);
  assert.equal(recoveries.length, 1);
  assert.ok(recoveries[0].quarantinePath && fs.existsSync(recoveries[0].quarantinePath));
  assert.match(read(recoveries[0].quarantinePath), /\{"id":3\}/, 'damaged bytes preserved');
  assert.equal(recoveries[0].recoveredFrom, `${f}.bak`);
  assert.deepEqual(JSON.parse(read(f)), [{ id: 2 }], 'main file restored from backup');
});

test('state files: wrong shape and invalid contents fall back through both backups', () => {
  const dir = tmp();
  const f = path.join(dir, 'settings.json');
  writeJSONFile(f, { a: 1 });
  writeJSONFile(f, { a: 2 });
  writeJSONFile(f, { a: 3 });
  fs.writeFileSync(f, '["not","an","object"]'); // valid JSON, wrong shape
  fs.writeFileSync(`${f}.bak`, '{broken');
  const recoveries = [];
  const value = readJSONFile(f, {}, { onRecovery: (r) => recoveries.push(r) });
  assert.deepEqual(value, { a: 1 }, 'recovered from .bak.2 after .bak proved corrupt');
  assert.equal(recoveries[0].recoveredFrom, `${f}.bak.2`);
  assert.ok(!fs.existsSync(`${f}.bak`), 'corrupt backup quarantined, not left to shadow recovery');

  // Validate hook (the catalogue path): parseable but unusable is corrupt too.
  const g = path.join(dir, 'catalog.json');
  writeJSONFile(g, { sheets: 'nope' });
  const bad = readJSONFile(g, null, { validate: (c) => { if (c) Catalog.fromJSON(c); }, onRecovery: (r) => recoveries.push(r) });
  assert.equal(bad, null);
  assert.ok(recoveries.at(-1).quarantinePath);

  // Missing main with a backup remaining recovers instead of starting empty;
  // missing with no backup is a first run, silently the default.
  const h = path.join(dir, 'intake-recovery.json');
  writeJSONFile(h, [{ id: 'x' }]);
  writeJSONFile(h, [{ id: 'y' }]);
  fs.unlinkSync(h);
  assert.deepEqual(readJSONFile(h, []), [{ id: 'x' }]);
  assert.deepEqual(readJSONFile(path.join(dir, 'never.json'), []), []);
  assert.equal(quarantineFile(path.join(dir, 'never.json')), null);
});

test('pruneHeld bounds held records by count and age, newest first', () => {
  const now = 100 * 86400000;
  const records = [
    { id: 'old', at: now - 91 * 86400000 },
    { id: 'a', at: now - 1000 },
    { id: 'b', at: now },
    { id: 'c', at: now - 2000 },
    null, 'junk',
  ];
  const { kept, dropped } = pruneHeld(records, { max: 2, maxAgeMs: 90 * 86400000, now });
  assert.deepEqual(kept.map((r) => r.id), ['b', 'a']);
  assert.equal(dropped, 2, 'one aged out, one over the cap (junk rows ignored)');
});

test('catalogue rollback snapshot persists and restores across instances', () => {
  const dir = tmp();
  const csv = (name, rows) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, ['Folder No.,Topic,City', ...rows].join('\n'));
    return f;
  };
  const cat = new Catalog();
  cat.load([csv('one.csv', ['1,First,Adalaj', '2,Second,Adalaj'])]);
  assert.equal(cat.rollbackSnapshot(), null, 'nothing to roll back to after the first import');
  const preview = cat.previewImport([csv('two.csv', ['3,Third,Adalaj'])]);
  assert.equal(preview.rows, 1);
  assert.equal(preview.diff.suspiciousShrink, true, 'halving the catalogue is flagged');
  cat.commitPreview(preview.id);
  const snapshot = cat.rollbackSnapshot();
  assert.ok(snapshot && snapshot.sheets.length === 1);

  // A fresh instance (app restart) with the persisted snapshot can roll back.
  const revived = Catalog.fromJSON(cat.toJSON());
  assert.equal(revived.rollbackInfo(), null);
  revived.setRollback(snapshot);
  assert.equal(revived.rollbackInfo().rows, 2);
  const stats = revived.rollback();
  assert.equal(stats.rows, 2);
  assert.ok(revived.rollbackInfo(), 'rollback is itself undoable');
});

test('renderer, preload and main agree on the callable methods', () => {
  assert.deepEqual([...preload.METHODS].sort(), [...RENDERER_METHODS].sort(),
    'preload allowlist mirrors electron/methods.js');
  const app = read(path.join(__dirname, '..', 'renderer', 'app.js'));
  const called = [...new Set([...app.matchAll(/call\('([A-Za-z]+)'/g)].map((m) => m[1]))];
  for (const m of called) assert.ok(RENDERER_METHODS.has(m), `renderer calls ${m}, which must be allowlisted`);
  const main = read(path.join(__dirname, '..', 'electron', 'main.js'));
  const apiBlock = main.slice(main.indexOf('const api = {'), main.indexOf('// ---------------------------------------------------------------- other computers'));
  const apiKeys = new Set([...apiBlock.matchAll(/\n  ([A-Za-z]+):/g)].map((m) => m[1]));
  for (const m of RENDERER_METHODS) assert.ok(apiKeys.has(m), `${m} is allowlisted but not implemented in main`);
  // The glue hooks main must keep: IPC frame check, quit flush, intake and
  // gmail wiring, catalogue/sync/preflight API.
  for (const needle of [
    'event.senderFrame?.url !== expected', 'queue.flush()', "app.on('before-quit'",
    'recordIntake(msg,', "'grouped-follow-up'", 'reserveExternalId,', 'onDeadLetter:',
    'previewCatalogImport:', 'commitCatalogImport:', 'rollbackCatalogImport:',
    'resolveSyncAmbiguity:', 'syncBackfill:', 'publishSyncSnapshot:',
    'preflightJob:', 'intakeRecovery,', 'gmailDeadLetters:', 'stateRecovery:',
    "catalog.setRollback(rollback)", "'catalog-rollback.json'",
  ]) assert.ok(main.includes(needle), `main.js keeps ${needle}`);
  // Renderer pending-send adaptation: state.sends + actions, honest toasts.
  for (const needle of ['S.sends', 'needsAction', 'data-send-act', "'markSendSent'", "'retrySend'",
    'toastSendResults', 'commitCatalogImport', 'discardCatalogPreview', 'preflightJob',
    'resolveSyncAmbiguity', 'syncBackfill', 'publishSyncSnapshot']) {
    assert.ok(app.includes(needle), `renderer keeps ${needle}`);
  }
  assert.doesNotMatch(app, /completeRequest', r\.id, text\), 'Sent'\)/, 'complete never toasts Sent blindly');
  assert.doesNotMatch(app, /replyToRequest'[^)]*\), 'Sent'\)/, 'reply never toasts Sent blindly');
});

test('notifier wording: verified only when the totals prove it', () => {
  const n = new Notifier({ getTemplates: () => ({}) });
  const job = (extra) => ({ name: 'Garba', status: 'done', count: 10, done: 10, failed: 0, bytesTotal: 2048, dest: 'E:\\Out', ...extra });
  const all = n.messageForJob(job({ verified: 10, skippedVerified: 0, skippedUnverified: 0 }), { name: 'Asha' });
  assert.match(all, /and verified\./);
  const mixed = n.messageForJob(job({ done: 8, skipped: 2, verified: 9, skippedVerified: 1, skippedUnverified: 1 }), { name: 'Asha' });
  assert.doesNotMatch(mixed, /copied to .* and verified/, 'template claim removed');
  assert.match(mixed, /1 file was already at the destination and verified by hash/);
  assert.match(mixed, /1 file was already at the destination and skipped without verification/);
  assert.match(mixed, /9 of 10 files verified/);
  const none = n.messageForJob(job({ verified: 0, skippedVerified: 0, skippedUnverified: 0 }), { name: 'Asha' });
  assert.match(none, /copied without verification/);
  const preview = n.messageForJob({ name: 'X', status: 'done', count: '…', done: '…', bytesTotal: 0, dest: 'E:' }, { name: 'Asha' });
  assert.match(preview, /and verified/, 'no totals (preview): template stands');
  const custom = n.messageForJob(job({ message: 'Done {verified}/{files}', verified: 3, skippedVerified: 0, skippedUnverified: 2 }), { name: 'Asha' });
  assert.equal(custom, 'Done 3/10', 'custom message untouched, totals available as vars');
});

test('protocol v2: PC announces, reads phone headers, refuses too-new phones', async (t) => {
  const encrypt = (s) => Buffer.from(s.split('').reverse().join('')).toString('base64');
  const decrypt = (b) => Buffer.from(b, 'base64').toString().split('').reverse().join('');
  let saved = [];
  const store = { load: () => JSON.parse(JSON.stringify(saved)), save: (d) => { saved = JSON.parse(JSON.stringify(d)); } };
  const api = {
    state: () => ({ version: '0.1.8', queue: { paused: false, running: false, current: null, jobs: [] }, requests: [], status: {}, templates: {}, catalog: { importedAt: 0 }, sends: [], settings: {} }),
    pause: () => true,
  };
  const r = new Remote({ api, store, encrypt, decrypt });
  await r.start(0, '127.0.0.1');
  t.after(() => r.stop());
  const base = `http://127.0.0.1:${r.port}`;
  const phoneHeaders = { 'Content-Type': 'application/json', 'X-AVC-Protocol': '2', 'X-AVC-Protocol-Min': '1' };

  // A phone whose minimum is newer than this PC is refused before pairing.
  const { code } = r.startPairing();
  const tooNew = await fetch(`${base}/pair`, { method: 'POST', headers: { ...phoneHeaders, 'X-AVC-Protocol': '3', 'X-AVC-Protocol-Min': '3' }, body: JSON.stringify({ code, name: 'Future' }) });
  assert.equal(tooNew.status, 426);
  assert.equal(tooNew.headers.get('x-avc-protocol'), String(PROTOCOL));

  const paired = await fetch(`${base}/pair`, { method: 'POST', headers: phoneHeaders, body: JSON.stringify({ code, name: 'Pixel', protocol: 2, protocolMin: 1 }) });
  assert.equal(paired.status, 200);
  assert.equal(paired.headers.get('x-avc-protocol'), '2');
  const pairBody = await paired.json();
  assert.equal(pairBody.protocol, 2, 'protocol field in /pair');
  assert.equal(r.devices()[0].protocol, 2, 'phone protocol read and stored');

  const stateRes = await fetch(`${base}/api/state`, { headers: { ...phoneHeaders, Authorization: `Bearer ${pairBody.token}` } });
  assert.equal(stateRes.headers.get('x-avc-protocol'), '2');
  assert.equal((await stateRes.json()).protocol, 2, 'protocol field in /api/state');

  const callRes = await fetch(`${base}/api/call`, { method: 'POST', headers: { ...phoneHeaders, Authorization: `Bearer ${pairBody.token}` }, body: JSON.stringify({ method: 'pause', args: [], protocol: 2 }) });
  assert.equal((await callRes.json()).protocol, 2);
});

test('protocol v2 ack: explicit state wins over legacy ok, attempt is checked', () => {
  const encrypt = (s) => s;
  const decrypt = (s) => s;
  const r = new Remote({ api: { state: () => ({}) }, store: { load: () => [], save: () => {} }, encrypt, decrypt, log: () => {} });
  const device = { id: 'd1', name: 'Pixel' };
  r.outbox.set('s1', { id: 's1', status: 'claimed', claimedBy: 'd1', claimedByName: 'Pixel', attempts: [{ outcome: 'claimed' }], to: {}, text: 'hi', createdAt: 1, updatedAt: 1 });
  // Opened-unconfirmed arrives with ok:false; it must not become 'failed'.
  const ack = r._sent({ id: 's1', attempt: 1, ok: false, state: 'opened-unconfirmed', route: 'phone-opened' }, device);
  assert.equal(ack.status, 'opened-unconfirmed');
  assert.equal(r.outbox.get('s1').status, 'opened-unconfirmed');

  // A forced second attempt in flight is not resolved by attempt 1's ack.
  r.outbox.set('s2', { id: 's2', status: 'claimed', claimedBy: 'd1', claimedByName: 'Pixel', attempts: [{ outcome: 'opened-unconfirmed' }, { outcome: 'claimed' }], to: {}, text: 'hi', createdAt: 1, updatedAt: 1 });
  const stale = r._sent({ id: 's2', attempt: 1, ok: true, state: 'sent', route: 'phone-reply' }, device);
  assert.equal(stale.ok, false);
  assert.equal(r.outbox.get('s2').status, 'claimed', 'newer attempt still in flight');
  const fresh = r._sent({ id: 's2', attempt: 2, ok: true, state: 'sent', route: 'phone-reply' }, device);
  assert.equal(fresh.status, 'sent');
  assert.equal(fresh.attempt, 2);
});

test('android claim flow shapes match the PC (static, no JDK in VM)', () => {
  const pcLink = read(path.join(__dirname, '..', 'android/app/src/main/java/com/house/avcourier/companion/PcLink.kt'));
  const ledger = read(path.join(__dirname, '..', 'android/app/src/main/java/com/house/avcourier/companion/SendLedger.kt'));
  for (const needle of ['/api/events?caps=claim', '"send-available"', '"/api/claim"',
    '.put("attempt", e.attempt)', 'ledger.claim(id, attempt)', 'noteSentElsewhere(id, attempt)']) {
    assert.ok(pcLink.includes(needle), `PcLink keeps ${needle}`);
  }
  assert.match(ledger, /key\(id: String, attempt: Int\)/, 'ledger dedupe key is id+attempt');
  assert.match(ledger, /val attempt: Int = 1/);
});
