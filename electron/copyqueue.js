// TeraCopy-style queue: one job at a time, one file at a time, hashed while
// copying and verified by re-reading the temporary file *before* it replaces
// the destination. Jobs and their file lists can change while the queue runs;
// state survives a restart, and a corrupt state file is quarantined (with a
// rotating backup to recover from) instead of being silently reset.
//
// Safety rules enforced here, whatever the UI does:
//  - "skip if identical" is decided by hashing both files, never size/mtime.
//  - Two sources landing on the same destination path (compared
//    case-insensitively, as Windows sees them) are failed, never merged.
//  - A destination is only replaced by a fully copied (and, when enabled,
//    verified) unique temp file; a failure leaves the old file untouched.
//  - Temp files are created exclusively with unique names, so a pre-existing
//    "*.avcourier-part" file is never truncated or deleted by us.
//  - Source/destination overlap, Windows reserved/invalid names and paths
//    escaping the destination are blocked; empty folders are recreated.
//  - A source that changes while it is being read fails that file instead of
//    producing a verified copy of inconsistent bytes.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const PART = '.avcourier-part';
const uid = () => crypto.randomBytes(6).toString('hex');
const IGNORED = new Set(['System Volume Information', '$RECYCLE.BIN', '.DS_Store', 'Thumbs.db']);
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_CHARS = /[<>:"|?*\u0000-\u001f]/;
const CONFLICT_POLICIES = new Set(['skip-same', 'skip', 'overwrite', 'rename']);

// Destination-relative identity as Windows would see it: case-insensitive,
// trailing dots/spaces stripped per component, unicode-normalised. Two
// sources with the same target key would collide on a Windows destination
// even when the queue itself runs on a case-sensitive filesystem.
function targetKey(rel) {
  return String(rel || '')
    .split(/[\\/]+/)
    .filter((c) => c && c !== '.')
    .map((c) => c.normalize('NFC').replace(/[. ]+$/, '').toLowerCase())
    .join('/');
}

// Problems with a destination-relative path, as human-readable strings.
// Reserved/invalid names are errors (the copy would fail or be mangled on
// Windows); mere length is reported separately as a warning by preflight.
function relProblems(rel) {
  const problems = [];
  const parts = String(rel || '').split(/[\\/]+/);
  if (!rel || parts.some((c) => !c || c === '.' || c === '..')) problems.push('path escapes the destination folder');
  for (const c of parts) {
    if (!c || c === '.' || c === '..') continue;
    if (RESERVED.test(c)) problems.push(`"${c}" is a reserved Windows name`);
    else if (INVALID_CHARS.test(c)) problems.push(`"${c}" contains characters Windows does not allow`);
    else if (/[. ]$/.test(c)) problems.push(`"${c}" ends with a dot or space, which Windows strips`);
    if (Buffer.byteLength(c) > 255) problems.push(`"${c.slice(0, 40)}…" is longer than 255 bytes`);
  }
  return problems;
}

const resolvePath = (p) => path.resolve(String(p));
const pathKey = (p) => (process.platform === 'win32' ? resolvePath(p).toLowerCase() : resolvePath(p));

function isInside(child, parent) {
  const rel = path.relative(resolvePath(parent), resolvePath(child));
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}
const pathsOverlap = (a, b) => pathKey(a) === pathKey(b) || isInside(a, b) || isInside(b, a);

async function walk(src, base, out, ancestors) {
  const st = await fsp.stat(src);
  const rel = path.relative(base, src);
  if (st.isDirectory()) {
    const id = `${st.dev}:${st.ino}`;
    if (ancestors.has(id)) throw new Error(`Folder loop detected at ${src}`);
    const record = { src, rel, files: 0 };
    out.dirs.push(record);
    ancestors.add(id);
    try {
      for (const name of (await fsp.readdir(src)).sort()) {
        if (IGNORED.has(name) || name.startsWith('._')) continue;
        record.files += await walk(path.join(src, name), base, out, ancestors);
      }
    } finally { ancestors.delete(id); }
    return record.files;
  }
  if (st.isFile()) {
    const key = pathKey(src);
    if (out.seenSources.has(key)) { out.duplicateSources.push(src); return 0; }
    out.seenSources.add(key);
    out.files.push({
      src, rel, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
      dev: st.dev, ino: st.ino, status: 'pending',
    });
    return 1;
  }
  return 0; // sockets, devices, fifos: nothing copyable
}

// Each source keeps its own name at the destination: copying D:\Event\ to E:\Out
// gives E:\Out\Event\..., like Explorer and TeraCopy. Also reports the folders
// that contain no files (they are recreated at the destination, not omitted)
// and any source listed twice.
async function scanDetailed(sources) {
  const out = { files: [], dirs: [], duplicateSources: [], seenSources: new Set() };
  for (const s of sources) {
    await walk(s, path.dirname(resolvePath(s)), out, new Set());
  }
  const emptyByKey = new Map();
  for (const d of out.dirs) {
    if (d.files === 0 && d.rel && !emptyByKey.has(targetKey(d.rel))) {
      emptyByKey.set(targetKey(d.rel), { src: d.src, rel: d.rel });
    }
  }
  return { files: out.files, emptyFolders: [...emptyByKey.values()], duplicateSources: out.duplicateSources };
}

async function scanSources(sources) {
  return (await scanDetailed(sources)).files;
}

// A name nobody in the folder is using, compared case-insensitively so
// "clip (2).mov" is not handed out while "CLIP (2).MOV" already sits there.
async function uniqueName(p) {
  const { dir, name, ext } = path.parse(p);
  let taken = new Set();
  try {
    taken = new Set((await fsp.readdir(dir)).map((n) => n.normalize('NFC').replace(/[. ]+$/, '').toLowerCase()));
  } catch { /* folder does not exist yet */ }
  for (let n = 2; ; n++) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!taken.has(path.basename(candidate).normalize('NFC').toLowerCase())) {
      try { await fsp.lstat(candidate); } catch { return candidate; }
    }
  }
}

async function hashFile(p, algo, chunk, shouldStop) {
  const h = crypto.createHash(algo);
  const fh = await fsp.open(p, 'r');
  const buf = Buffer.allocUnsafe(chunk);
  try {
    for (;;) {
      if (shouldStop && shouldStop()) throw Object.assign(new Error('stopped'), { code: 'STOPPED' });
      const { bytesRead } = await fh.read(buf, 0, chunk, null);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
    }
  } finally { await fh.close(); }
  return h.digest('hex');
}

function hashAlgo(settings) {
  const algo = settings.hash || 'md5';
  try { crypto.createHash(algo); return algo; } catch { return 'md5'; }
}

const snapshotOf = (st) => ({ size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, dev: st.dev, ino: st.ino });
// ctime is deliberately excluded: reading a file can update its atime, which
// bumps ctime on some filesystems and would look like a source change.
const sameSnapshot = (a, b) => a && b
  && a.size === b.size && a.mtimeMs === b.mtimeMs
  && a.dev === b.dev && a.ino === b.ino;

async function syncDir(dir) {
  // Best effort: directory fsync is unsupported on some platforms/shares.
  let fh;
  try { fh = await fsp.open(dir, 'r'); await fh.sync(); } catch { /* ignore */ } finally { await fh?.close().catch(() => {}); }
}

function validateSaved(saved) {
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.jobs)) throw new Error('queue state has no jobs list');
  for (const j of saved.jobs) {
    if (!j || typeof j !== 'object' || typeof j.id !== 'string' || !Array.isArray(j.files)
      || typeof j.dest !== 'string' || !Array.isArray(j.sources)) throw new Error('queue state contains a malformed job');
    for (const f of j.files) {
      if (!f || typeof f !== 'object' || typeof f.src !== 'string' || typeof f.rel !== 'string'
        || typeof f.size !== 'number') throw new Error('queue state contains a malformed file entry');
    }
  }
  return saved;
}

class CopyQueue extends EventEmitter {
  // hooks (optional, for tests/diagnostics): afterChunk({job,file,bytesCopied}),
  // afterCopy({job,file,target,tempPath}), beforeReplace({job,file,target,tempPath}).
  // Throwing from a hook fails that file and leaves the destination untouched.
  constructor({ statePath, settings = () => ({}), hooks = {} } = {}) {
    super();
    this.statePath = statePath;
    this.settings = settings;
    this.hooks = hooks;
    this.jobs = [];
    this.paused = false;
    this.running = false;
    this.current = null; // { jobId, fileIndex, phase, fileDone, speed }
    this.stateRecovery = null; // set when corrupt state was quarantined/recovered
    this.lastSaveError = null;
    this._skip = false;
    this._cancelJob = null;
    this._waiters = [];
    this._mutation = Promise.resolve();
    this._dirty = false;
    this._writeBlocked = null;
    this._load();
    this._recoveryPromise = this._recover().catch((e) => { this.lastSaveError = e.message; });
    // Jobs left queued by a previous run resume on their own.
    this._recoveryPromise.then(() => { if (!this.paused && this.jobs.some((j) => j.status === 'queued')) this._kick(); });
  }

  // Resolves once any crash recovery from the loaded state has finished.
  ready() { return this._recoveryPromise.then(() => this.snapshot()); }

  _adopt(saved) {
    this.jobs = saved.jobs.map((j) => {
      j.options = { verify: true, conflict: 'skip-same', ...(j.options || {}) };
      j.emptyFolders = Array.isArray(j.emptyFolders) ? j.emptyFolders : [];
      j.log = Array.isArray(j.log) ? j.log : [];
      j.notify = Array.isArray(j.notify) ? j.notify : [];
      if (j.status === 'running') j.status = 'queued';
      if (!['queued', 'held', 'done', 'failed', 'cancelled'].includes(j.status)) j.status = 'queued';
      for (const f of j.files) {
        if (f.status === 'copying' || f.status === 'verifying' || f.tempPath) {
          // Remember enough to finish or clean up the interrupted file.
          f._recovery = { phase: f.phase || f.status, tempPath: f.tempPath || null, target: f.target || null, hash: f.hash || null, hashAlgo: f.hashAlgo || null };
          f.status = 'pending';
        }
        if (!['pending', 'done', 'failed', 'skipped', 'removed'].includes(f.status)) f.status = 'pending';
      }
      return j;
    });
    this.paused = !!saved.paused;
  }

  _load() {
    if (!this.statePath) return;
    let raw;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Unreadable for a reason other than "not there yet": do not let a
        // later save overwrite whatever is actually in that file.
        this._writeBlocked = `Queue state could not be read (${e.message}); saving is disabled to protect it`;
        this.stateRecovery = { at: Date.now(), error: e.message, quarantinePath: null, recoveredFrom: null };
      }
      return;
    }
    try {
      this._adopt(validateSaved(JSON.parse(raw)));
      return;
    } catch (e) {
      // Quarantine the corrupt file, then fall back to the rotating backup.
      // The original bytes are preserved either way; nothing is reset silently.
      const quarantinePath = `${this.statePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${uid()}`;
      let quarantined = null;
      try { fs.renameSync(this.statePath, quarantinePath); quarantined = quarantinePath; } catch {
        try { fs.copyFileSync(this.statePath, quarantinePath); quarantined = quarantinePath; } catch { /* handled below */ }
      }
      if (!quarantined) this._writeBlocked = 'Corrupt queue state could not be quarantined; saving is disabled to protect it';
      let recoveredFrom = null;
      for (const bak of [`${this.statePath}.bak`, `${this.statePath}.bak.2`]) {
        try {
          this._adopt(validateSaved(JSON.parse(fs.readFileSync(bak, 'utf8'))));
          recoveredFrom = bak;
          break;
        } catch { /* try the older backup */ }
      }
      if (!recoveredFrom) { this.jobs = []; this.paused = false; }
      this.stateRecovery = { at: Date.now(), error: e.message, quarantinePath: quarantined, recoveredFrom };
      if (recoveredFrom && !this._writeBlocked) this._save(); // restore the main file from the backup
    }
  }

  // Finish or clean up files that were mid-copy when the app last stopped.
  // Only the exact temp path recorded in state is ever touched, and only
  // after checking it is one of ours inside the job's destination.
  async _recover() {
    let changed = false;
    for (const job of this.jobs) {
      for (const f of job.files) {
        const r = f._recovery;
        if (!r) continue;
        delete f._recovery;
        changed = true;
        const algo = r.hashAlgo && (() => { try { crypto.createHash(r.hashAlgo); return true; } catch { return false; } })() ? r.hashAlgo : 'md5';
        const targetOk = r.target && isInside(r.target, job.dest) && !relProblems(f.rel).length;
        const tempOk = r.tempPath && targetOk
          && path.dirname(resolvePath(r.tempPath)) === path.dirname(resolvePath(r.target))
          && path.basename(r.tempPath).includes(PART);
        try {
          if (r.hash && targetOk && (r.phase === 'replacing' || r.phase === 'verifying')
            && await hashFile(r.target, algo, 1024 * 1024).catch(() => null) === r.hash) {
            // The replace had already happened; the destination is the verified bytes.
            f.status = 'done'; f.target = r.target; f.note = 'recovered after restart: destination already verified';
            if (tempOk) await fsp.unlink(r.tempPath).catch(() => {});
          } else if (r.hash && tempOk && r.phase === 'replacing'
            && await hashFile(r.tempPath, algo, 1024 * 1024).catch(() => null) === r.hash) {
            // A complete, verified temp file was waiting to replace: finish it.
            let target = r.target;
            const existing = await fsp.lstat(target).catch(() => null);
            if (existing && job.options.conflict !== 'overwrite') target = await uniqueName(target);
            await fsp.rename(r.tempPath, target);
            await syncDir(path.dirname(target));
            f.status = 'done'; f.target = target; f.note = 'recovered after restart: verified copy completed';
          } else {
            if (tempOk) await fsp.unlink(r.tempPath).catch(() => {});
            f.status = 'pending';
          }
        } catch {
          f.status = 'pending';
        }
        delete f.tempPath;
        delete f.phase;
      }
    }
    if (changed) { this._changed(true); this._kick(); }
  }

  _save() {
    if (!this.statePath) return;
    this._dirty = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try { this._saveNow(); } catch (e) { this._saveFailed(e); }
    }, 300);
  }

  _saveFailed(e) {
    this.lastSaveError = e.message;
    this.emit('save-error', e);
  }

  // Synchronous, durable save: unique temp file, fsync, rotate the previous
  // state into .bak/.bak.2, then rename over the main file. Throws on failure
  // (the debounced path catches and records it instead).
  _saveNow() {
    if (!this.statePath) return false;
    if (this._writeBlocked) throw new Error(this._writeBlocked);
    clearTimeout(this._saveTimer);
    const data = JSON.stringify({ jobs: this.jobs, paused: this.paused });
    const dir = path.dirname(this.statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}-${uid()}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try {
      // Keep the last two good states so a corrupt main file is recoverable.
      try {
        validateSaved(JSON.parse(fs.readFileSync(this.statePath, 'utf8')));
        try { fs.renameSync(`${this.statePath}.bak`, `${this.statePath}.bak.2`); } catch { /* no backup yet */ }
        const bakTmp = `${this.statePath}.bak.tmp-${process.pid}-${uid()}`;
        fs.copyFileSync(this.statePath, bakTmp);
        fs.renameSync(bakTmp, `${this.statePath}.bak`);
      } catch { /* first save, or main already corrupt: nothing worth backing up */ }
      fs.renameSync(tmp, this.statePath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      throw e;
    }
    // Directory fsync, best effort (unsupported on some platforms).
    try { const dfd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch { /* ignore */ }
    this._dirty = false;
    this.lastSaveError = null;
    return true;
  }

  // Flush pending state to disk now (call on quit). Returns true if saved.
  flush() {
    clearTimeout(this._saveTimer);
    if (!this.statePath || !this._dirty) return false;
    return this._saveNow();
  }

  close() { try { return this.flush(); } finally { clearTimeout(this._saveTimer); } }

  _changed(now = false) {
    this._save();
    const t = Date.now();
    if (now || !this._lastEmit || t - this._lastEmit > 250) {
      this._lastEmit = t;
      this.emit('update', this.snapshot());
    }
  }

  snapshot() {
    return {
      paused: this.paused,
      running: this.running,
      current: this.current,
      stateRecovery: this.stateRecovery,
      lastSaveError: this.lastSaveError,
      jobs: this.jobs.map((j) => ({ ...j, ...this._totals(j) })),
    };
  }

  _totals(j) {
    let bytesTotal = 0, bytesDone = 0, count = 0, done = 0, failed = 0, skipped = 0;
    let verified = 0, skippedVerified = 0, skippedUnverified = 0;
    for (const f of j.files) {
      if (f.status === 'removed') continue;
      count++; bytesTotal += f.size;
      if (f.status === 'done') { done++; bytesDone += f.size; if (f.verified) verified++; }
      else if (f.status === 'failed') failed++;
      else if (f.status === 'skipped') {
        skipped++; bytesDone += f.size;
        if (f.verified) { skippedVerified++; verified++; } else skippedUnverified++;
      }
    }
    if (this.current && this.current.jobId === j.id) bytesDone += this.current.fileDone || 0;
    return {
      bytesTotal, bytesDone: Math.min(bytesDone, bytesTotal), count, done, failed, skipped,
      verified, skippedVerified, skippedUnverified,
    };
  }

  get(id) { return this.jobs.find((j) => j.id === id); }

  _serialize(fn) {
    const run = this._mutation.then(fn, fn);
    this._mutation = run.catch(() => {});
    return run;
  }

  _jobOptions(options = {}) {
    const s = this.settings();
    const merged = { verify: s.verify ?? true, conflict: s.conflict || 'skip-same', ...options };
    if (!CONFLICT_POLICIES.has(merged.conflict)) merged.conflict = 'skip-same';
    return merged;
  }

  // Preflight for a prospective job (nothing is queued or written) or, via
  // preflightJob, for a job already in the queue. The same summary is stored
  // on each job as job.preflight so the UI can show it without new plumbing.
  async preflight({ sources = [], dest, options = {}, notify = [], message = '' } = {}) {
    if (!dest) throw new Error('Choose a destination folder');
    const opts = this._jobOptions(options);
    let scanned = { files: [], emptyFolders: [], duplicateSources: [] };
    let scanError = null;
    try { scanned = await scanDetailed(sources); } catch (e) { scanError = e; }
    return this._buildPreflight({
      sources, dest, files: scanned.files, emptyFolders: scanned.emptyFolders,
      duplicateSources: scanned.duplicateSources, options: opts, notify, message, scanError,
    });
  }

  async preflightJob(jobId) {
    const job = this.get(jobId);
    if (!job) throw new Error('Job not found');
    const summary = await this._buildPreflight({
      sources: job.sources, dest: job.dest, files: job.files, emptyFolders: job.emptyFolders || [],
      options: job.options, notify: job.notify, message: job.message, needsScan: job.needsScan,
    });
    job.preflight = summary;
    return summary;
  }

  async _buildPreflight({ sources = [], dest, files = [], emptyFolders = [], duplicateSources = [], options, notify = [], message = '', needsScan = false, scanError = null }) {
    const issues = [];
    const issue = (type, severity, scope, text, extra = {}) => issues.push({ type, severity, scope, message: text, ...extra });
    const active = files.filter((f) => f.status !== 'removed');
    const pending = active.filter((f) => ['pending', 'copying', 'verifying'].includes(f.status));

    if (scanError) issue('source-unreadable', 'error', 'job', `Could not read the source: ${scanError.message}`);
    if (needsScan) issue('not-scanned', 'warning', 'job', 'Files are listed when the job is released, so sizes and conflicts are not known yet');
    for (const src of duplicateSources) issue('duplicate-source', 'warning', 'file', `Source listed more than once, copied once: ${src}`, { src });

    // Source/destination overlap: copying a folder into itself, or onto
    // itself, can never produce the requested copy.
    const overlaps = [];
    for (const src of sources) {
      if (pathsOverlap(src, dest)) {
        overlaps.push({ src, dest });
        issue('overlap', 'error', 'job', `Destination overlaps the source (${src} → ${dest}); choose a destination outside the source`, { src, dest });
      }
    }

    // Duplicate destination paths, including case variants and a file
    // colliding with an empty folder of the same name.
    const byTarget = new Map();
    const addTarget = (rel, entry) => {
      const key = targetKey(rel);
      if (!byTarget.has(key)) byTarget.set(key, []);
      byTarget.get(key).push(entry);
    };
    for (const f of active) addTarget(f.rel, { kind: 'file', src: f.src, rel: f.rel, status: f.status });
    for (const d of emptyFolders) addTarget(d.rel, { kind: 'folder', src: d.src, rel: d.rel, status: 'pending' });
    const duplicates = [];
    for (const [key, group] of byTarget) {
      if (group.length < 2) continue;
      const fileGroup = group.filter((g) => g.kind === 'file');
      // Two already-finished files with one target are history; anything
      // still to copy into a shared target is a collision to stop.
      const actionable = group.some((g) => ['pending', 'copying', 'verifying', 'failed'].includes(g.status));
      if (!actionable) continue;
      duplicates.push({ target: path.join(dest, group[0].rel), key, entries: group });
      issue('duplicate-target', 'error', 'file',
        `${group.length} items would land on the same destination path (${group.map((g) => g.rel).join(', ')}); rename one or copy them separately`,
        { rels: group.map((g) => g.rel), sources: fileGroup.map((g) => g.src) });
    }

    const sortedKeys = [...byTarget.keys()].sort();
    for (let i = 0; i < sortedKeys.length; i++) {
      for (let k = i + 1; k < sortedKeys.length && sortedKeys[k].startsWith(sortedKeys[i] + '/'); k++) {
        const ancestor = byTarget.get(sortedKeys[i]).find((g) => g.kind === 'file');
        const nested = byTarget.get(sortedKeys[k])[0];
        if (!ancestor) continue;
        duplicates.push({ target: path.join(dest, ancestor.rel), key: sortedKeys[i], entries: [ancestor, nested] });
        issue('duplicate-target', 'error', 'file',
          `${ancestor.rel} is a file, but ${nested.rel} needs it to be a folder at the destination; the file will not be copied`,
          { rels: [ancestor.rel, nested.rel], sources: [ancestor.src] });
      }
    }

    // Reserved/invalid names and long paths.
    const reservedNames = [];
    const longPaths = [];
    for (const f of active) {
      const problems = relProblems(f.rel);
      if (problems.length) {
        reservedNames.push({ rel: f.rel, problems });
        issue('reserved-name', 'error', 'file', `Cannot copy ${f.rel}: ${problems.join('; ')}`, { rel: f.rel });
      }
      const target = path.join(dest, f.rel);
      if (target.length > 259) {
        longPaths.push({ rel: f.rel, target, length: target.length });
        issue('long-path', 'warning', 'file', `Destination path is ${target.length} characters, over the classic Windows 260 limit: ${target}`, { rel: f.rel });
      }
    }
    for (const d of emptyFolders) {
      const problems = relProblems(d.rel);
      if (problems.length) issue('reserved-name', 'error', 'file', `Cannot create folder ${d.rel}: ${problems.join('; ')}`, { rel: d.rel });
    }

    // Destination state, free space, and files likely to be skipped.
    let destExists = false;
    try {
      const st = await fsp.stat(dest);
      destExists = true;
      if (!st.isDirectory()) issue('dest-not-folder', 'error', 'job', `Destination exists and is not a folder: ${dest}`);
    } catch { /* will be created */ }

    const likelySkips = [];
    let likelySkipBytes = 0;
    let likelySkipCount = 0;
    const checkSkip = async (f) => {
      if (relProblems(f.rel).length) return null;
      const target = path.join(dest, f.rel);
      const existing = await fsp.lstat(target).catch(() => null);
      if (!existing || !existing.isFile() || existing.isSymbolicLink()) return null;
      if (options.conflict === 'skip') return { rel: f.rel, target, size: f.size, reason: 'already at destination; will be skipped without verification', verified: false };
      if (options.conflict === 'skip-same' && existing.size === f.size) return { rel: f.rel, target, size: f.size, reason: 'same size at destination; will be skipped only if the hash matches', verified: true };
      return null;
    };
    for (let i = 0; i < pending.length; i += 32) {
      for (const hit of await Promise.all(pending.slice(i, i + 32).map(checkSkip))) {
        if (!hit) continue;
        likelySkipCount++;
        likelySkipBytes += hit.size;
        if (likelySkips.length < 100) likelySkips.push(hit);
      }
    }
    if (likelySkipCount) {
      issue('likely-skip', 'info', 'file',
        `${likelySkipCount} file(s) already at the destination are likely to be skipped (${fmtBytes(likelySkipBytes)})`);
    }

    const totalBytes = active.reduce((a, f) => a + f.size, 0);
    const pendingBytes = pending.reduce((a, f) => a + f.size, 0);
    const copyBytes = Math.max(0, pendingBytes - likelySkipBytes);
    let freeBytes = null;
    for (let dir = resolvePath(dest); ; dir = path.dirname(dir)) {
      try {
        const st = await fsp.statfs(dir);
        freeBytes = Number(st.bavail) * Number(st.bsize);
        break;
      } catch {
        if (path.dirname(dir) === dir) break;
      }
    }
    const enoughSpace = freeBytes === null ? null : copyBytes <= freeBytes;
    if (enoughSpace === false) {
      issue('insufficient-space', 'error', 'job',
        `Not enough space: needs ${fmtBytes(copyBytes)} to copy, ${fmtBytes(freeBytes)} free at the destination`);
    }
    if (!needsScan && !scanError && active.length === 0 && emptyFolders.length === 0) {
      issue('empty', 'warning', 'job', 'Nothing to copy: the source contains no files or folders');
    }
    if (emptyFolders.length) {
      issue('empty-folders', 'info', 'file',
        `${emptyFolders.length} empty folder(s) will be created at the destination: ${emptyFolders.slice(0, 10).map((d) => d.rel).join(', ')}${emptyFolders.length > 10 ? ', …' : ''}`);
    }

    return {
      at: Date.now(),
      ok: !issues.some((i) => i.severity === 'error'),
      issues,
      fileCount: active.length,
      pendingCount: pending.length,
      totalBytes,
      pendingBytes,
      copyBytes,
      likelySkipBytes,
      likelySkipCount,
      likelySkips,
      freeBytes,
      enoughSpace,
      destExists,
      duplicates,
      overlaps,
      emptyFolders: emptyFolders.map((d) => d.rel),
      reservedNames,
      longPaths,
      notify: (notify || []).map((n) => ({ channel: n.channel, name: n.name, chat: n.chat || null, address: n.address || null })),
      message: message || '',
      options: { verify: !!options.verify, conflict: options.conflict },
    };
  }

  // held: start on hold with a reason (e.g. waiting for a tape to be ready); you release it.
  addJob(args) { return this._serialize(() => this._addJob(args)); }

  async _addJob({ sources, dest, name, notify = [], requestId = null, itemId = null, message = '', options = {}, held = '' }) {
    if (!sources?.length) throw new Error('Add at least one file or folder');
    if (!dest) throw new Error('Choose a destination folder');
    // A held job (tape not ready) lists its files only when released: listing reads the source.
    const scanned = held ? { files: [], emptyFolders: [], duplicateSources: [] } : await scanDetailed(sources);
    const job = {
      id: uid(),
      name: name || (sources.length === 1 ? path.basename(sources[0]) : `${path.basename(sources[0])} + ${sources.length - 1} more`),
      sources, dest, files: scanned.files, emptyFolders: scanned.emptyFolders,
      notify, requestId, itemId, message,
      options: this._jobOptions(options),
      status: held ? 'held' : 'queued', holdReason: held || '', needsScan: !!held, createdAt: Date.now(), startedAt: null, finishedAt: null, log: [],
    };
    job.preflight = await this._buildPreflight({
      sources, dest, files: job.files, emptyFolders: job.emptyFolders,
      duplicateSources: scanned.duplicateSources, options: job.options, notify, message, needsScan: !!held,
    });
    this.jobs.push(job);
    this._changed(true);
    this._kick();
    return job;
  }

  addFiles(jobId, sources) { return this._serialize(() => this._addFiles(jobId, sources)); }

  async _addFiles(jobId, sources) {
    const job = this.get(jobId);
    if (!job) throw new Error('Job not found');
    if (job.needsScan) { // still waiting for its tape: list these files later too
      job.sources.push(...sources.filter((x) => !job.sources.includes(x)));
      this._changed(true);
      return job;
    }
    const scanned = await scanDetailed(sources);
    const known = new Set(job.files.filter((f) => f.status !== 'removed').map((f) => pathKey(f.src)));
    const fresh = scanned.files.filter((f) => !known.has(pathKey(f.src)));
    const knownFolders = new Set((job.emptyFolders || []).map((d) => targetKey(d.rel)));
    const freshFolders = scanned.emptyFolders.filter((d) => !knownFolders.has(targetKey(d.rel)));
    job.files.push(...fresh);
    job.emptyFolders = [...(job.emptyFolders || []), ...freshFolders];
    job.sources.push(...sources.filter((s) => !job.sources.includes(s)));
    // Re-check the status after scanning: the job may have finished while we
    // listed the new files, in which case it must be queued again or the new
    // files would sit pending forever. Nothing new means no requeue.
    if ((fresh.length || freshFolders.length) && ['done', 'failed', 'cancelled'].includes(job.status)) {
      job.status = 'queued';
      job.finishedAt = null;
      job.notified = false;
      delete job.error;
    }
    job.preflight = await this._buildPreflight({
      sources: job.sources, dest: job.dest, files: job.files, emptyFolders: job.emptyFolders,
      options: job.options, notify: job.notify, message: job.message,
    });
    this._changed(true);
    this._kick();
    return job;
  }

  removeFile(jobId, index) {
    const job = this.get(jobId);
    const f = job?.files[index];
    if (!f) return;
    if (this.current && this.current.jobId === jobId && this.current.fileIndex === index) { f.removeRequested = true; this._skip = true; this._wake(); }
    else if (f.status === 'pending' || f.status === 'failed' || f.status === 'skipped') f.status = 'removed';
    this._changed(true);
  }

  removeJob(jobId) {
    const job = this.get(jobId);
    if (!job) return;
    if (job.status === 'running') { this._cancelJob = jobId; job.removeAfterCancel = true; this._wake(); return; }
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
    this._changed(true);
  }

  cancelJob(jobId) {
    const job = this.get(jobId);
    if (!job) return;
    if (job.status === 'running') { this._cancelJob = jobId; this._wake(); }
    else if (job.status === 'queued' || job.status === 'held') { job.status = 'cancelled'; this._changed(true); }
  }

  retryFailed(jobId) {
    const job = this.get(jobId);
    if (!job) return;
    for (const f of job.files) if (f.status === 'failed') { f.status = 'pending'; delete f.error; }
    job.emptyFolderErrors = [];
    job.status = 'queued'; job.finishedAt = null; job.notified = false;
    delete job.error;
    this._changed(true);
    this._kick();
  }

  hold(jobId, on) {
    const job = this.get(jobId);
    if (!job || job.status === 'running') return;
    if (on && job.status === 'queued') job.status = 'held';
    if (!on && job.status === 'held') { job.status = 'queued'; job.holdReason = ''; }
    this._changed(true);
    this._kick();
  }

  move(jobId, delta) {
    const i = this.jobs.findIndex((j) => j.id === jobId);
    const k = i + delta;
    if (i < 0 || k < 0 || k >= this.jobs.length) return;
    [this.jobs[i], this.jobs[k]] = [this.jobs[k], this.jobs[i]];
    this._changed(true);
  }

  update(jobId, patch) {
    const job = this.get(jobId);
    if (!job) return;
    for (const key of ['name', 'notify', 'message', 'requestId']) if (key in patch) job[key] = patch[key];
    this._changed(true);
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => !['done', 'cancelled'].includes(j.status));
    this._changed(true);
  }

  pause() { this.paused = true; this._changed(true); }
  resume() { this.paused = false; this._wake(); this._changed(true); this._kick(); }
  skipCurrent() { this._skip = true; this._wake(); }

  _wake() { const w = this._waiters; this._waiters = []; w.forEach((r) => r()); }
  async _gate() { while (this.paused && !this._skip && !this._cancelJob) await new Promise((r) => this._waiters.push(r)); }

  _kick() { if (!this.running) this._run().catch((e) => this.emit('error', e)); }

  async _run() {
    this.running = true;
    try {
      await this._recoveryPromise;
      for (;;) {
        await this._gate();
        const job = this.jobs.find((j) => j.status === 'queued');
        if (!job) break;
        try { await this._runJob(job); }
        catch (e) { this._finish(job, 'failed', e.message); }
      }
    } finally {
      this.running = false;
      this.current = null;
      this._changed(true);
      this.emit('idle');
      // Files added (or a job requeued) in the gap between the loop's last
      // check and here must not be stranded.
      if (this.jobs.some((j) => j.status === 'queued')) this._kick();
    }
  }

  _log(job, text) {
    job.log = [...(job.log || []), { at: Date.now(), text }].slice(-200);
  }

  // Fail pending files that can never copy safely: duplicate destination
  // paths (including against files already done/skipped in this job) and
  // reserved/invalid destination names. The rest of the job still copies.
  _failUnsafePending(job) {
    const byTarget = new Map();
    for (const f of job.files) {
      if (f.status === 'removed') continue;
      const key = targetKey(f.rel);
      if (!byTarget.has(key)) byTarget.set(key, []);
      byTarget.get(key).push(f);
    }
    for (const group of byTarget.values()) {
      if (group.length < 2) continue;
      const settled = group.filter((f) => f.status === 'done' || f.status === 'skipped');
      for (const f of group) {
        if (f.status !== 'pending') continue;
        f.status = 'failed';
        f.error = settled.length
          ? `Duplicate destination: ${f.rel} was already copied in this job from ${settled[0].src}; this source (${f.src}) was not copied over it`
          : `Duplicate destination: ${group.map((g) => g.src).join(' and ')} would both land on ${path.join(job.dest, f.rel)}; none of them was copied`;
        this._log(job, f.error);
      }
    }
    const allKeys = job.files.filter((f) => f.status !== 'removed').map((f) => targetKey(f.rel));
    for (const f of job.files) {
      if (f.status !== 'pending') continue;
      const key = targetKey(f.rel);
      if (allKeys.some((k) => k.startsWith(key + '/'))) {
        f.status = 'failed';
        f.error = `Duplicate destination: ${f.rel} is a file, but another file in this job needs it to be a folder at the destination; it was not copied`;
        this._log(job, f.error);
        continue;
      }
      const problems = relProblems(f.rel);
      if (problems.length) {
        f.status = 'failed';
        f.error = `Cannot copy ${f.rel}: ${problems.join('; ')}`;
        this._log(job, f.error);
      }
    }
  }

  async _runJob(job) {
    job.status = 'running';
    job.startedAt = job.startedAt || Date.now();
    delete job.error;
    this._changed(true);
    if (job.needsScan) {
      try {
        const scanned = await scanDetailed(job.sources);
        job.files = scanned.files;
        job.emptyFolders = scanned.emptyFolders;
        job.needsScan = false;
        this._changed(true);
      } catch (e) { return this._finish(job, 'failed', `Could not read the source: ${e.message}`); }
    }
    // Preflight before creating anything: an overlapping or impossible
    // destination must not even be created inside the source.
    job.preflight = await this._buildPreflight({
      sources: job.sources, dest: job.dest, files: job.files, emptyFolders: job.emptyFolders || [],
      options: job.options, notify: job.notify, message: job.message,
    });
    const blockers = job.preflight.issues.filter((i) => i.severity === 'error' && i.scope === 'job');
    if (blockers.length) return this._finish(job, 'failed', blockers.map((i) => i.message).join('; '));
    try { await fsp.mkdir(job.dest, { recursive: true }); } catch (e) { return this._finish(job, 'failed', `Destination unavailable: ${e.message}`); }

    this._failUnsafePending(job);

    // Recreate empty folders so the destination mirrors the source structure.
    job.emptyFolderErrors = [];
    for (const d of job.emptyFolders || []) {
      if (this._cancelJob === job.id) break;
      if (relProblems(d.rel).length) { job.emptyFolderErrors.push(`${d.rel}: ${relProblems(d.rel).join('; ')}`); continue; }
      try { await fsp.mkdir(path.join(job.dest, d.rel), { recursive: true }); }
      catch (e) { job.emptyFolderErrors.push(`${d.rel}: ${e.message}`); }
    }
    for (const text of job.emptyFolderErrors) this._log(job, `Empty folder not created: ${text}`);
    this._changed(true);

    // Index loop, re-reading the array: files added while running are picked
    // up, including any appended after the last index check but before the
    // job would have finished.
    let checkedCount = job.files.length;
    for (;;) {
      for (let i = 0; i < job.files.length; i++) {
        await this._gate();
        if (this._cancelJob === job.id) break;
        const f = job.files[i];
        if (f.status !== 'pending') continue;
        // Files added mid-run get the same duplicate/name checks.
        if (job.files.length !== checkedCount) {
          checkedCount = job.files.length;
          this._failUnsafePending(job);
          if (f.status !== 'pending') continue;
        }
        await this._copyOne(job, f, i);
        if (this._cancelJob === job.id) break;
      }
      if (this._cancelJob === job.id) break;
      if (!job.files.some((f) => f.status === 'pending')) break;
    }

    if (this._cancelJob === job.id) {
      this._cancelJob = null;
      if (job.removeAfterCancel) { this.jobs = this.jobs.filter((j) => j !== job); this._changed(true); return; }
      return this._finish(job, 'cancelled');
    }
    const t = this._totals(job);
    if (t.failed) return this._finish(job, 'failed');
    if (job.emptyFolderErrors?.length) {
      return this._finish(job, 'failed', `Some empty folders could not be created: ${job.emptyFolderErrors.join('; ')}`);
    }
    this._finish(job, 'done');
  }

  _finish(job, status, error) {
    job.status = status;
    job.finishedAt = Date.now();
    if (error) job.error = error;
    this.current = null;
    this._changed(true);
    // Make the finished state durable promptly; a crash must not resurrect
    // a completed job as queued. Best effort: the debounced save follows.
    try { this.flush(); } catch (e) { this._saveFailed(e); }
    this.emit('job-finished', { ...job, ...this._totals(job) });
  }

  async _hashChecked(p, snapshot, algo, chunk, stop, what) {
    const digest = await hashFile(p, algo, chunk, stop);
    const after = await fsp.stat(p).catch(() => null);
    if (!after || !sameSnapshot(snapshot, snapshotOf(after))) {
      throw Object.assign(new Error(`${what} changed while it was being checked: ${p}`), { code: 'SOURCE_CHANGED' });
    }
    return digest;
  }

  async _copyOne(job, f, index) {
    const s = this.settings();
    const chunk = Math.max(1, s.bufferMB || 4) * 1024 * 1024;
    const algo = hashAlgo(s);
    const policy = CONFLICT_POLICIES.has(job.options.conflict) ? job.options.conflict : 'skip-same';
    let target = path.join(job.dest, f.rel);
    let tempPath = null;
    let tempCreated = false;
    let replaced = false;
    this._skip = false;
    this.current = { jobId: job.id, fileIndex: index, file: f.rel, size: f.size, fileDone: 0, phase: 'checking', speed: 0 };
    f.status = 'copying';
    f.phase = 'checking';
    delete f.error;
    this._changed(true);
    const stop = () => this._skip || this._cancelJob === job.id;
    const stopped = () => Object.assign(new Error('stopped'), { code: 'STOPPED' });

    try {
      const problems = relProblems(f.rel);
      if (problems.length) throw new Error(`Cannot copy ${f.rel}: ${problems.join('; ')}`);
      if (!isInside(target, job.dest)) throw new Error(`Destination escapes the destination folder: ${f.rel}`);

      // Fresh source snapshot. A source that changed since the scan is copied
      // as it now is (and the change is recorded); a source that changes
      // *while* being read fails below.
      const srcStat = await fsp.stat(f.src);
      if (!srcStat.isFile()) throw new Error(`Source is not a file: ${f.src}`);
      const snapshot = snapshotOf(srcStat);
      if (snapshot.size !== f.size || snapshot.mtimeMs !== f.mtimeMs) {
        f.sourceChangedSinceScan = true;
        this._log(job, `Source changed since it was listed, copying its current version: ${f.src}`);
      }
      f.size = snapshot.size;
      f.mtimeMs = snapshot.mtimeMs;
      f.ctimeMs = snapshot.ctimeMs;
      f.dev = snapshot.dev;
      f.ino = snapshot.ino;
      this.current.size = f.size;

      await fsp.mkdir(path.dirname(target), { recursive: true });
      const existing = await fsp.lstat(target).catch(() => null);
      let allowReplace = false;
      if (existing) {
        if (existing.isFile() && !existing.isSymbolicLink()) {
          if (policy === 'skip') {
            f.target = target;
            f.verified = false;
            f.status = 'skipped';
            f.phase = 'skipped';
            f.note = 'already at destination (skipped without verification)';
            return;
          }
          if (policy === 'skip-same' && existing.size === snapshot.size) {
            // Identical means identical bytes: hash both sides.
            const [srcHash, destHash] = [
              await this._hashChecked(f.src, snapshot, algo, chunk, stop, 'Source'),
              await this._hashChecked(target, snapshotOf(existing), algo, chunk, stop, 'Destination'),
            ];
            if (srcHash === destHash) {
              f.target = target;
              f.hash = srcHash;
              f.hashAlgo = algo;
              f.verified = true;
              f.status = 'skipped';
              f.phase = 'skipped';
              f.note = 'already at destination (hash matched)';
              return;
            }
            target = await uniqueName(target); // same size, different bytes: keep both
          } else if (policy === 'rename' || policy === 'skip-same') {
            target = await uniqueName(target);
          } else { // overwrite
            allowReplace = true;
          }
        } else if (policy === 'rename' || policy === 'skip-same') {
          target = await uniqueName(target); // a folder/link sits on the name: keep both
        } else {
          throw new Error(`Destination exists and is not a regular file: ${target}`);
        }
      }
      f.target = target;
      f.verified = false;

      // Unique temp file in the destination folder, created exclusively: a
      // pre-existing "*.avcourier-part" file is never truncated or removed.
      this.current.phase = 'copying';
      f.phase = 'copying';
      let out = null;
      for (let attempt = 0; attempt < 20 && !out; attempt++) {
        const candidate = target.length > 220
          ? path.join(path.dirname(target), `${PART}-${uid()}`)
          : `${target}${PART}-${uid()}`;
        try {
          out = await fsp.open(candidate, 'wx');
          tempPath = candidate;
          tempCreated = true;
        } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      if (!out) throw new Error(`Could not create a temporary file beside ${target}`);
      f.tempPath = tempPath;
      this._changed(true);

      const hash = crypto.createHash(algo);
      const src = await fsp.open(f.src, 'r');
      const buf = Buffer.allocUnsafe(chunk);
      let bytesCopied = 0;
      let windowStart = Date.now(), windowBytes = 0;
      try {
        const opened = snapshotOf(await src.stat());
        if (!sameSnapshot(snapshot, opened)) {
          throw Object.assign(new Error(`Source changed before copying started: ${f.src}`), { code: 'SOURCE_CHANGED' });
        }
        for (;;) {
          await this._gate();
          if (stop()) throw stopped();
          const { bytesRead } = await src.read(buf, 0, chunk, null);
          if (!bytesRead) break;
          const slice = buf.subarray(0, bytesRead);
          hash.update(slice);
          let written = 0;
          while (written < bytesRead) {
            const { bytesWritten } = await out.write(slice, written, bytesRead - written, null);
            if (!bytesWritten) throw new Error(`Could not write to ${tempPath}`);
            written += bytesWritten;
          }
          bytesCopied += bytesRead;
          this.current.fileDone = bytesCopied;
          windowBytes += bytesRead;
          const dt = Date.now() - windowStart;
          if (dt > 1000) { this.current.speed = windowBytes / (dt / 1000); windowStart = Date.now(); windowBytes = 0; }
          await this.hooks.afterChunk?.({ job, file: f, target, tempPath, bytesCopied });
          this._changed();
        }
        // The bytes read must be one consistent version of the source.
        const after = snapshotOf(await src.stat());
        const afterPath = await fsp.stat(f.src).catch(() => null);
        if (bytesCopied !== snapshot.size || !sameSnapshot(snapshot, after)
          || !afterPath || !sameSnapshot(snapshot, snapshotOf(afterPath))) {
          throw Object.assign(new Error(`Source changed while copying, so the copy was discarded: ${f.src}`), { code: 'SOURCE_CHANGED' });
        }
        await out.sync();
      } finally { await src.close().catch(() => {}); await out.close().catch(() => {}); }

      const tempStat = await fsp.stat(tempPath);
      if (tempStat.size !== bytesCopied) throw new Error('Temporary copy is incomplete; destination left untouched');
      await fsp.utimes(tempPath, new Date(), new Date(snapshot.mtimeMs)).catch(() => {});
      f.hash = hash.digest('hex');
      f.hashAlgo = algo;

      await this.hooks.afterCopy?.({ job, file: f, target, tempPath });

      // Verify the temp file before it replaces anything. On failure the
      // previous destination (if any) is still exactly as it was.
      if (job.options.verify) {
        this.current.phase = 'verifying';
        f.status = 'verifying';
        f.phase = 'verifying';
        this._changed(true);
        const check = await hashFile(tempPath, algo, chunk, stop);
        if (check !== f.hash) throw new Error('Verification failed: copied data differs from the source; destination left untouched');
        f.verified = true;
      }
      if (stop()) throw stopped();

      this.current.phase = 'replacing';
      f.phase = 'replacing';
      f.target = target;
      this._changed(true);
      // Persist phase/hash/temp before the replace so a crash here is
      // recoverable. Skipped only for very large state files, where the
      // debounced save still follows within 300 ms.
      try {
        if (JSON.stringify({ jobs: this.jobs, paused: this.paused }).length < 4_000_000) this._saveNow();
      } catch (e) { this._saveFailed(e); }
      await this.hooks.beforeReplace?.({ job, file: f, target, tempPath });
      if (stop()) throw stopped();

      // Replace. Overwrite uses an atomic rename over the old file; every
      // other policy must not overwrite anything, so it links the temp file
      // into place exclusively (falling back to a checked rename where
      // hardlinks are unavailable) and steps aside if a file appeared
      // meanwhile.
      for (;;) {
        if (allowReplace) {
          await fsp.rename(tempPath, target);
          replaced = true;
          break;
        }
        try {
          await fsp.link(tempPath, target);
          replaced = true;
          await fsp.unlink(tempPath).catch(() => {});
          break;
        } catch (e) {
          if (e.code === 'EEXIST') {
            const now = await fsp.lstat(target).catch(() => null);
            if (now?.isFile() && !now.isSymbolicLink() && now.size === snapshot.size
              && await hashFile(target, algo, chunk, stop).catch(() => null) === f.hash) {
              await fsp.unlink(tempPath).catch(() => {});
              tempCreated = false;
              f.target = target;
              f.verified = true;
              f.status = 'skipped';
              f.phase = 'skipped';
              f.note = 'already at destination (hash matched)';
              delete f.tempPath;
              return;
            }
            target = await uniqueName(target);
            f.target = target;
            continue;
          }
          if (['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes(e.code)) {
            if (await fsp.lstat(target).catch(() => null)) { target = await uniqueName(target); f.target = target; continue; }
            await fsp.rename(tempPath, target);
            replaced = true;
            break;
          }
          throw e;
        }
      }
      tempCreated = false;
      await syncDir(path.dirname(target));
      f.target = target;
      f.status = 'done';
      f.phase = 'done';
      delete f.tempPath;
      f.note = f.verified ? 'copied and verified' : 'copied (verification off)';
      if (target !== path.join(job.dest, f.rel)) f.note += `; kept both, saved as ${path.basename(target)}`;
    } catch (e) {
      if (tempCreated && tempPath && !replaced) await fsp.unlink(tempPath).catch(() => {});
      delete f.tempPath;
      if (e.code === 'STOPPED') {
        if (this._cancelJob === job.id) { f.status = 'pending'; f.phase = 'pending'; }
        else if (f.removeRequested) { f.status = 'removed'; f.phase = 'removed'; }
        else { f.status = 'skipped'; f.phase = 'skipped'; f.verified = false; f.note = 'skipped by you'; }
      } else {
        f.status = 'failed';
        f.phase = 'failed';
        f.error = e.message;
        this._log(job, `Failed ${f.rel}: ${e.message}`);
      }
    } finally {
      this._skip = false;
      if (this.current && this.current.jobId === job.id && this.current.fileIndex === index) this.current.fileDone = 0;
      this._changed(true);
    }
  }
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

module.exports = { CopyQueue, scanSources, scanDetailed, hashFile, fmtBytes, targetKey, relProblems };
