// Copy-safety tests: hash-checked skips, duplicate destinations,
// verify-before-replace, unique temp files, preflight, source changes,
// addFiles races, empty folders and corrupt-state recovery.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CopyQueue } = require('../electron/copyqueue');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'avc-safe-'));
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
const read = (p) => fs.readFileSync(p, 'utf8');
const finished = (q) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('job did not finish')), 15000);
  q.once('job-finished', (job) => { clearTimeout(timer); resolve(job); });
});
async function runJob(q, args) {
  const done = finished(q);
  const job = await q.addJob(args);
  return { job, result: await done };
}

test('skip-if-identical hashes: same size and mtime but different bytes is kept both', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'src', 'clip.mov'), 'AAAA');
  const dest = tmp();
  const existing = write(path.join(dest, 'clip.mov'), 'BBBB');
  const when = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(src, when, when);
  fs.utimesSync(existing, when, when);

  const q = new CopyQueue();
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.skipped, 0, 'different bytes must not be skipped as identical');
  assert.equal(result.done, 1);
  assert.equal(read(existing), 'BBBB', 'existing file untouched');
  assert.equal(read(path.join(dest, 'clip (2).mov')), 'AAAA');
});

test('skip-if-identical skips only on a hash match and reports it verified', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'same bytes');
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'same bytes');
  // Even with verification off, calling a file identical requires the hash.
  const q = new CopyQueue({ settings: () => ({ verify: false }) });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.skipped, 1);
  assert.equal(result.skippedVerified, 1);
  assert.equal(result.skippedUnverified, 0);
  assert.equal(result.files[0].verified, true);
  assert.match(result.files[0].note, /hash matched/);
  assert.deepEqual(fs.readdirSync(dest), ['clip.mov']);
});

test('always-skip is reported as unverified, never as verified', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'new');
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'old and different');
  const q = new CopyQueue({ settings: () => ({ conflict: 'skip' }) });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.skipped, 1);
  assert.equal(result.skippedUnverified, 1);
  assert.equal(result.verified, 0);
  assert.equal(result.files[0].verified, false);
  assert.match(result.files[0].note, /without verification/);
  assert.equal(read(path.join(dest, 'clip.mov')), 'old and different');
});

test('overwrite replaces only after the temp copy verifies', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'replacement');
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'previous good copy');
  const q = new CopyQueue({
    settings: () => ({ conflict: 'overwrite' }),
    hooks: { afterCopy: ({ tempPath }) => fs.writeFileSync(tempPath, 'corrupted!!') },
  });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'failed');
  assert.match(result.files[0].error, /Verification failed/);
  assert.equal(read(path.join(dest, 'clip.mov')), 'previous good copy', 'old destination survives a failed verification');
  assert.deepEqual(fs.readdirSync(dest), ['clip.mov'], 'temp file cleaned up');
});

test('a failure just before replace leaves the old destination intact', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'replacement');
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'previous good copy');
  const q = new CopyQueue({
    settings: () => ({ conflict: 'overwrite' }),
    hooks: { beforeReplace: () => { throw new Error('power cut'); } },
  });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'failed');
  assert.equal(read(path.join(dest, 'clip.mov')), 'previous good copy');
  assert.deepEqual(fs.readdirSync(dest), ['clip.mov']);
});

test('overwrite succeeds and verifies when nothing goes wrong', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'new bytes');
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'old bytes!');
  const q = new CopyQueue({ settings: () => ({ conflict: 'overwrite' }) });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.files[0].verified, true);
  assert.equal(read(path.join(dest, 'clip.mov')), 'new bytes');
});

test('verification off copies but does not claim verified', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'data');
  const dest = tmp();
  const q = new CopyQueue({ settings: () => ({ verify: false }) });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.files[0].verified, false);
  assert.match(result.files[0].note, /verification off/);
});

test('unique exclusive temp files: a pre-existing .avcourier-part is preserved', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'payload');
  const dest = tmp();
  const part = write(path.join(dest, 'clip.mov.avcourier-part'), 'do not touch');
  const seenTemps = [];
  const q = new CopyQueue({ hooks: { afterChunk: ({ tempPath }) => seenTemps.push(tempPath) } });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.equal(read(part), 'do not touch');
  assert.ok(seenTemps.length && seenTemps.every((t) => t !== part && t.includes('.avcourier-part-')));
  assert.deepEqual(fs.readdirSync(dest).sort(), ['clip.mov', 'clip.mov.avcourier-part']);
});

test('duplicate destination basenames fail instead of overwriting each other', async () => {
  const dir = tmp();
  const a = write(path.join(dir, 'a', 'clip.mov'), 'from a');
  const b = write(path.join(dir, 'b', 'clip.mov'), 'from b');
  const other = write(path.join(dir, 'other.txt'), 'other');
  const dest = tmp();
  const q = new CopyQueue();
  const { job, result } = await runJob(q, { sources: [a, b, other], dest });
  assert.equal(result.status, 'failed');
  assert.equal(result.failed, 2);
  assert.equal(result.done, 1, 'unrelated files still copy');
  assert.ok(!fs.existsSync(path.join(dest, 'clip.mov')), 'neither duplicate was copied over the other');
  assert.equal(read(path.join(dest, 'other.txt')), 'other');
  assert.ok(result.files.filter((f) => f.status === 'failed').every((f) => /Duplicate destination/.test(f.error)));
  assert.equal(job.preflight.duplicates.length, 1);
  assert.equal(job.preflight.ok, false);
});

test('duplicate destinations are detected case-insensitively', async () => {
  const dir = tmp();
  const a = write(path.join(dir, 'a', 'Clip.mov'), 'upper');
  const b = write(path.join(dir, 'b', 'clip.MOV'), 'lower');
  const dest = tmp();
  const q = new CopyQueue();
  const summary = await q.preflight({ sources: [a, b], dest });
  assert.equal(summary.duplicates.length, 1);
  const { result } = await runJob(q, { sources: [a, b], dest });
  assert.equal(result.status, 'failed');
  assert.equal(result.failed, 2);
  assert.deepEqual(fs.readdirSync(dest), []);
});

test('the same source listed twice is copied once', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'once');
  const dest = tmp();
  const q = new CopyQueue();
  const { result } = await runJob(q, { sources: [src, src], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.count, 1);
  assert.deepEqual(fs.readdirSync(dest), ['clip.mov']);
});

test('addFiles with a duplicate target does not overwrite the finished copy', async () => {
  const dir = tmp();
  const a = write(path.join(dir, 'a', 'clip.mov'), 'first');
  const b = write(path.join(dir, 'b', 'clip.mov'), 'second');
  const dest = tmp();
  const q = new CopyQueue();
  const { job } = await runJob(q, { sources: [a], dest });
  const done = finished(q);
  await q.addFiles(job.id, [b]);
  const result = await done;
  assert.equal(result.status, 'failed');
  assert.equal(read(path.join(dest, 'clip.mov')), 'first');
  assert.match(result.files[1].error, /Duplicate destination/);
});

test('empty folders are recreated, including nested ones', async () => {
  const dir = tmp();
  const event = path.join(dir, 'Event');
  write(path.join(event, 'clip.mov'), 'x');
  fs.mkdirSync(path.join(event, 'Empty', 'Nested'), { recursive: true });
  fs.mkdirSync(path.join(event, 'AlsoEmpty'), { recursive: true });
  const dest = tmp();
  const q = new CopyQueue();
  const { job, result } = await runJob(q, { sources: [event], dest });
  assert.equal(result.status, 'done');
  assert.ok(fs.statSync(path.join(dest, 'Event', 'Empty', 'Nested')).isDirectory());
  assert.ok(fs.statSync(path.join(dest, 'Event', 'AlsoEmpty')).isDirectory());
  assert.ok(job.preflight.emptyFolders.includes(path.join('Event', 'Empty', 'Nested')));
});

test('a wholly empty source folder is created at the destination', async () => {
  const dir = tmp();
  const event = path.join(dir, 'Event');
  fs.mkdirSync(event, { recursive: true });
  const dest = tmp();
  const q = new CopyQueue();
  const { result } = await runJob(q, { sources: [event], dest });
  assert.equal(result.status, 'done');
  assert.ok(fs.statSync(path.join(dest, 'Event')).isDirectory());
});

test('source/destination overlap blocks the job before anything is created', async () => {
  const dir = tmp();
  const event = path.join(dir, 'Event');
  write(path.join(event, 'clip.mov'), 'x');
  const dest = path.join(event, 'Out');
  const q = new CopyQueue();
  const summary = await q.preflight({ sources: [event], dest });
  assert.equal(summary.ok, false);
  assert.equal(summary.overlaps.length, 1);
  const { result } = await runJob(q, { sources: [event], dest });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /overlaps the source/);
  assert.ok(!fs.existsSync(dest), 'destination inside the source was not created');
});

test('copying a folder onto its own parent is blocked as overlap', async () => {
  const dir = tmp();
  const event = path.join(dir, 'Event');
  write(path.join(event, 'clip.mov'), 'x');
  const q = new CopyQueue();
  const { result } = await runJob(q, { sources: [event], dest: dir });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /overlaps the source/);
});

test('Windows reserved names fail that file and are reported in preflight', async () => {
  const dir = tmp();
  const reserved = write(path.join(dir, 'CON.txt'), 'nope');
  const fine = write(path.join(dir, 'fine.txt'), 'ok');
  const dest = tmp();
  const q = new CopyQueue();
  const summary = await q.preflight({ sources: [reserved, fine], dest });
  assert.equal(summary.reservedNames.length, 1);
  assert.equal(summary.ok, false);
  const { result } = await runJob(q, { sources: [reserved, fine], dest });
  assert.equal(result.status, 'failed');
  assert.equal(result.done, 1);
  assert.ok(!fs.existsSync(path.join(dest, 'CON.txt')));
  assert.equal(read(path.join(dest, 'fine.txt')), 'ok');
});

test('preflight reports size, free space, likely skips, empty folders, recipients', async () => {
  const dir = tmp();
  const event = path.join(dir, 'Event');
  write(path.join(event, 'a.mov'), '12345');
  write(path.join(event, 'b.mov'), '123');
  fs.mkdirSync(path.join(event, 'Empty'), { recursive: true });
  const dest = tmp();
  write(path.join(dest, 'Event', 'a.mov'), 'abcde'); // same size: likely skip pending hash
  const q = new CopyQueue();
  const summary = await q.preflight({
    sources: [event], dest,
    notify: [{ channel: 'whatsapp', name: 'Ravi', chat: 'Ravi' }],
    message: 'Hi {name}',
  });
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.totalBytes, 8);
  assert.equal(summary.likelySkipCount, 1);
  assert.equal(summary.likelySkips[0].verified, true);
  assert.equal(summary.copyBytes, 3);
  assert.equal(typeof summary.freeBytes, 'number');
  assert.equal(summary.enoughSpace, true);
  assert.ok(summary.emptyFolders.includes(path.join('Event', 'Empty')));
  assert.deepEqual(summary.notify, [{ channel: 'whatsapp', name: 'Ravi', chat: 'Ravi', address: null }]);
  assert.equal(summary.message, 'Hi {name}');
  // Preflight alone writes nothing.
  assert.ok(!fs.existsSync(path.join(dest, 'Event', 'b.mov')));
});

test('preflight warns about paths over the classic Windows limit', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'x');
  const dest = path.join(tmp(), 'a'.repeat(120), 'b'.repeat(120));
  const q = new CopyQueue();
  const summary = await q.preflight({ sources: [src], dest });
  assert.equal(summary.longPaths.length, 1);
  assert.ok(summary.issues.some((i) => i.type === 'long-path' && i.severity === 'warning'));
});

test('preflightJob refreshes and stores the summary on the job', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'x');
  const dest = tmp();
  const q = new CopyQueue();
  q.pause();
  const job = await q.addJob({ sources: [src], dest });
  assert.ok(job.preflight);
  const summary = await q.preflightJob(job.id);
  assert.equal(summary.fileCount, 1);
  assert.equal(q.get(job.id).preflight, summary);
  assert.equal(q.snapshot().jobs[0].preflight.fileCount, 1);
});

test('a source that changes while copying fails and keeps the old destination', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), Buffer.alloc(2 * 1024 * 1024, 65));
  const dest = tmp();
  write(path.join(dest, 'clip.mov'), 'previous good copy');
  let mutated = false;
  const q = new CopyQueue({
    settings: () => ({ conflict: 'overwrite', bufferMB: 1 }),
    hooks: {
      afterChunk: () => {
        if (!mutated) { mutated = true; fs.appendFileSync(src, 'growth'); }
      },
    },
  });
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'failed');
  assert.match(result.files[0].error, /changed while copying/);
  assert.equal(read(path.join(dest, 'clip.mov')), 'previous good copy');
  assert.deepEqual(fs.readdirSync(dest), ['clip.mov'], 'inconsistent temp copy discarded');
});

test('a source changed since listing is copied as it now is, and noted', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'old version');
  const dest = tmp();
  const q = new CopyQueue();
  q.pause();
  const job = await q.addJob({ sources: [src], dest });
  fs.writeFileSync(src, 'new longer version');
  const done = finished(q);
  q.resume();
  const result = await done;
  assert.equal(result.status, 'done');
  assert.equal(read(path.join(dest, 'clip.mov')), 'new longer version');
  assert.equal(job.files[0].sourceChangedSinceScan, true);
});

test('concurrent addFiles calls do not duplicate files', async () => {
  const dir = tmp();
  for (const n of ['a', 'b', 'c']) write(path.join(dir, n), n);
  const dest = tmp();
  const q = new CopyQueue();
  q.pause();
  const job = await q.addJob({ sources: [path.join(dir, 'a')], dest });
  await Promise.all([
    q.addFiles(job.id, [path.join(dir, 'b'), path.join(dir, 'c')]),
    q.addFiles(job.id, [path.join(dir, 'c'), path.join(dir, 'b')]),
    q.addFiles(job.id, [path.join(dir, 'c')]),
  ]);
  assert.equal(job.files.length, 3);
  const done = finished(q);
  q.resume();
  const result = await done;
  assert.equal(result.status, 'done');
  assert.deepEqual(fs.readdirSync(dest).sort(), ['a', 'b', 'c']);
});

test('files added while a job is running are picked up, not stranded', async () => {
  const dir = tmp();
  const first = write(path.join(dir, 'first.mov'), 'first');
  const second = write(path.join(dir, 'second.mov'), 'second');
  const dest = tmp();
  let q;
  let added = false;
  q = new CopyQueue({
    hooks: {
      beforeReplace: async ({ job }) => {
        if (!added) { added = true; await q.addFiles(job.id, [second]); }
      },
    },
  });
  const { result } = await runJob(q, { sources: [first], dest });
  assert.equal(result.status, 'done');
  assert.equal(result.done, 2);
  assert.equal(read(path.join(dest, 'second.mov')), 'second');
});

test('adding only already-known files to a finished job does not requeue it', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'x');
  const dest = tmp();
  const q = new CopyQueue();
  const { job } = await runJob(q, { sources: [src], dest });
  await q.addFiles(job.id, [src]);
  assert.equal(q.get(job.id).status, 'done');
  assert.equal(q.get(job.id).files.length, 1);
});

test('a folder sitting on the target name is kept and the file renamed', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'payload');
  const dest = tmp();
  fs.mkdirSync(path.join(dest, 'clip.mov'));
  const q = new CopyQueue();
  const { result } = await runJob(q, { sources: [src], dest });
  assert.equal(result.status, 'done');
  assert.ok(fs.statSync(path.join(dest, 'clip.mov')).isDirectory());
  assert.equal(read(path.join(dest, 'clip (2).mov')), 'payload');
});

test('a destination path escaping the folder (tampered state) is refused', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'payload');
  const dest = path.join(dir, 'dest');
  fs.mkdirSync(dest);
  const statePath = path.join(dir, 'queue.json');
  fs.writeFileSync(statePath, JSON.stringify({
    paused: false,
    jobs: [{
      id: 'tampered', name: 'Tampered', sources: [src], dest, notify: [], options: { verify: true, conflict: 'overwrite' },
      status: 'queued', emptyFolders: [], log: [],
      files: [{ src, rel: path.join('..', 'evil.mov'), size: 7, mtimeMs: 0, status: 'pending' }],
    }],
  }));
  const q = new CopyQueue({ statePath });
  const result = await finished(q);
  assert.equal(result.status, 'failed');
  assert.ok(!fs.existsSync(path.join(dir, 'evil.mov')));
});

test('flush writes state immediately and backups rotate', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'x');
  const statePath = path.join(dir, 'queue.json');
  const q = new CopyQueue({ statePath });
  q.pause();
  const job = await q.addJob({ sources: [src], dest: tmp(), name: 'First' });
  assert.equal(q.flush(), true);
  let saved = JSON.parse(read(statePath));
  assert.equal(saved.jobs[0].name, 'First');
  q.update(job.id, { name: 'Renamed' });
  assert.equal(q.flush(), true);
  saved = JSON.parse(read(statePath));
  assert.equal(saved.jobs[0].name, 'Renamed');
  const backup = JSON.parse(read(`${statePath}.bak`));
  assert.equal(backup.jobs[0].name, 'First', 'previous state kept as backup');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [], 'no state temp files left behind');
});

test('corrupt queue state is quarantined, not silently reset', async () => {
  const dir = tmp();
  const statePath = path.join(dir, 'queue.json');
  fs.writeFileSync(statePath, '{"jobs":[{"id":"x","files":[{"src":"/a"'); // truncated
  const q = new CopyQueue({ statePath });
  assert.deepEqual(q.jobs, []);
  assert.ok(q.stateRecovery);
  assert.ok(q.stateRecovery.quarantinePath);
  assert.match(read(q.stateRecovery.quarantinePath), /"jobs"/, 'original bytes preserved in quarantine');
  assert.equal(q.snapshot().stateRecovery.quarantinePath, q.stateRecovery.quarantinePath);
  // The queue still works and saving does not destroy the quarantined file.
  const src = write(path.join(dir, 'clip.mov'), 'x');
  q.pause();
  await q.addJob({ sources: [src], dest: tmp() });
  q.flush();
  assert.equal(JSON.parse(read(statePath)).jobs.length, 1);
  assert.ok(fs.existsSync(q.stateRecovery.quarantinePath));
});

test('corrupt main state recovers jobs from the rotating backup', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'clip.mov'), 'x');
  const statePath = path.join(dir, 'queue.json');
  const q = new CopyQueue({ statePath });
  q.pause();
  await q.addJob({ sources: [src], dest: tmp(), name: 'Kept' });
  q.flush();
  await q.addJob({ sources: [src], dest: tmp(), name: 'Later' });
  q.flush(); // backup now holds the one-job state
  fs.writeFileSync(statePath, 'not json at all');
  const q2 = new CopyQueue({ statePath });
  assert.deepEqual(q2.jobs.map((j) => j.name), ['Kept']);
  assert.equal(q2.stateRecovery.recoveredFrom, `${statePath}.bak`);
  assert.ok(fs.existsSync(q2.stateRecovery.quarantinePath));
  q2.flush();
  assert.deepEqual(JSON.parse(read(statePath)).jobs.map((j) => j.name), ['Kept'], 'main state restored from backup');
});

test('malformed state shape is treated as corrupt too', async () => {
  const dir = tmp();
  const statePath = path.join(dir, 'queue.json');
  fs.writeFileSync(statePath, JSON.stringify({ jobs: [{ id: 42 }] }));
  const q = new CopyQueue({ statePath });
  assert.deepEqual(q.jobs, []);
  assert.ok(q.stateRecovery.quarantinePath);
});

function craftedState(dir, { file, paused = true }) {
  const statePath = path.join(dir, 'queue.json');
  fs.writeFileSync(statePath, JSON.stringify({
    paused,
    jobs: [{
      id: 'crafted', name: 'Crafted', sources: [file.src], dest: file.dest, notify: [],
      options: { verify: true, conflict: 'skip-same' }, status: 'queued', emptyFolders: [], log: [],
      files: [file.entry],
    }],
  }));
  return statePath;
}

test('crash recovery completes a verified temp file that was about to replace', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'src', 'clip.mov'), 'verified bytes');
  const dest = tmp();
  const target = path.join(dest, 'clip.mov');
  const tempPath = `${target}.avcourier-part-deadbeef`;
  write(tempPath, 'verified bytes');
  const hash = crypto.createHash('md5').update('verified bytes').digest('hex');
  const statePath = craftedState(dir, {
    file: {
      src, dest,
      entry: { src, rel: 'clip.mov', size: 14, mtimeMs: 0, status: 'verifying', phase: 'replacing', target, tempPath, hash, hashAlgo: 'md5', verified: true },
    },
  });
  const q = new CopyQueue({ statePath });
  await q.ready();
  const job = q.get('crafted');
  assert.equal(job.files[0].status, 'done');
  assert.equal(read(target), 'verified bytes');
  assert.ok(!fs.existsSync(tempPath));
});

test('crash recovery recognises a replace that already happened', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'src', 'clip.mov'), 'verified bytes');
  const dest = tmp();
  const target = write(path.join(dest, 'clip.mov'), 'verified bytes');
  const tempPath = `${target}.avcourier-part-deadbeef`;
  write(tempPath, 'leftover');
  const hash = crypto.createHash('md5').update('verified bytes').digest('hex');
  const statePath = craftedState(dir, {
    file: {
      src, dest,
      entry: { src, rel: 'clip.mov', size: 14, mtimeMs: 0, status: 'verifying', phase: 'replacing', target, tempPath, hash, hashAlgo: 'md5', verified: true },
    },
  });
  const q = new CopyQueue({ statePath });
  await q.ready();
  assert.equal(q.get('crafted').files[0].status, 'done');
  assert.ok(!fs.existsSync(tempPath), 'recorded temp cleaned up');
});

test('crash recovery discards an incomplete temp and keeps the old destination', async () => {
  const dir = tmp();
  const src = write(path.join(dir, 'src', 'clip.mov'), 'full source bytes');
  const dest = tmp();
  const target = write(path.join(dest, 'clip.mov'), 'previous good copy');
  const tempPath = `${target}.avcourier-part-deadbeef`;
  write(tempPath, 'partial');
  const statePath = craftedState(dir, {
    file: {
      src, dest,
      entry: { src, rel: 'clip.mov', size: 17, mtimeMs: 0, status: 'copying', phase: 'copying', target, tempPath },
    },
  });
  const q = new CopyQueue({ statePath });
  await q.ready();
  assert.equal(q.get('crafted').files[0].status, 'pending', 'file will be copied again');
  assert.equal(read(target), 'previous good copy');
  assert.ok(!fs.existsSync(tempPath));
});

test('retrying a duplicate still fails until one copy is removed', async () => {
  const dir = tmp();
  const a = write(path.join(dir, 'a', 'clip.mov'), 'from a');
  const b = write(path.join(dir, 'b', 'clip.mov'), 'from b');
  const dest = tmp();
  const q = new CopyQueue();
  const { job, result } = await runJob(q, { sources: [a, b], dest });
  assert.equal(result.failed, 2);
  q.removeFile(job.id, 1);
  const done = finished(q);
  q.retryFailed(job.id);
  const retried = await done;
  assert.equal(retried.status, 'done');
  assert.equal(read(path.join(dest, 'clip.mov')), 'from a');
});

test('a file that would have to be a folder for another file is not copied', async () => {
  const dir = tmp();
  const asFile = write(path.join(dir, 'a', 'Event'), 'i am a file');
  const nested = write(path.join(dir, 'b', 'Event', 'clip.mov'), 'nested');
  const dest = tmp();
  const q = new CopyQueue();
  const summary = await q.preflight({ sources: [asFile, path.dirname(nested)], dest });
  assert.ok(summary.issues.some((i) => i.type === 'duplicate-target'));
  const { result } = await runJob(q, { sources: [asFile, path.dirname(nested)], dest });
  assert.equal(result.status, 'failed');
  assert.equal(result.done, 1);
  assert.equal(read(path.join(dest, 'Event', 'clip.mov')), 'nested');
});
