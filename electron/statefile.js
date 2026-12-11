// Durable JSON state files for main.js: atomic writes with rotating backups,
// and reads that quarantine a corrupt file and recover from those backups
// instead of silently resetting to defaults (review item 9). The copy queue
// has its own equivalent for queue.json (copyqueue.js); this covers every
// other state file main owns (settings, requests, catalogue, outboxes, ...).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const uid = () => crypto.randomBytes(6).toString('hex');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// Move a damaged file aside, preserving its bytes. Returns the quarantine
// path, or null when it could not be moved/copied.
function quarantineFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const dest = `${filePath}.corrupt-${stamp()}-${uid()}`;
  try { fs.renameSync(filePath, dest); return dest; } catch { /* try copy */ }
  try { fs.copyFileSync(filePath, dest); fs.unlinkSync(filePath); return dest; } catch { return null; }
}

function fsyncDir(dir) {
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* unsupported here */ }
}

// Atomic write: unique temp file in the same folder, fsync, rotate the
// previous good main file into .bak (and .bak into .bak.2), rename over.
// A corrupt existing main file is never rotated into the backups.
function writeJSONFile(filePath, value) {
  const data = JSON.stringify(value);
  if (data === undefined) throw new Error(`Cannot save ${path.basename(filePath)}: not JSON data`);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${uid()}`;
  const fd = fs.openSync(tmp, 'wx');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    try {
      JSON.parse(fs.readFileSync(filePath, 'utf8')); // only back up a readable main file
      try { fs.renameSync(`${filePath}.bak`, `${filePath}.bak.2`); } catch { /* no backup yet */ }
      const bakTmp = `${filePath}.bak.tmp-${process.pid}-${uid()}`;
      fs.copyFileSync(filePath, bakTmp);
      fs.renameSync(bakTmp, `${filePath}.bak`);
    } catch { /* first save, or main already corrupt: nothing worth backing up */ }
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  fsyncDir(dir);
  return true;
}

// Shape check against the caller's default: an array default needs an array,
// a plain-object default needs a plain object, null accepts anything parsed.
function shapeOk(value, fallback) {
  if (fallback == null) return value !== undefined;
  if (Array.isArray(fallback)) return Array.isArray(value);
  if (typeof fallback === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  return typeof value === typeof fallback;
}

function tryParse(filePath, fallback, validate) {
  const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!shapeOk(value, fallback)) throw new Error(`${path.basename(filePath)} has the wrong shape`);
  if (validate) validate(value); // throws when the contents are unusable
  return value;
}

// Read a state file. Missing file with no backup -> fallback (first run).
// Corrupt/wrong-shape/invalid file -> quarantined, then .bak, then .bak.2;
// a recovered value is written back to the main file. Every recovery is
// reported through onRecovery({ file, at, error, quarantinePath, recoveredFrom })
// so main can surface it in Activity/state instead of hiding it.
function readJSONFile(filePath, fallback, { validate, onRecovery, now = Date.now } = {}) {
  const name = path.basename(filePath);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') {
      onRecovery?.({ file: name, at: now(), error: e.message, quarantinePath: null, recoveredFrom: null });
      return fallback;
    }
    // Main file gone but a backup remains (crash mid-rotation, manual delete):
    // recover rather than starting empty.
    for (const bak of [`${filePath}.bak`, `${filePath}.bak.2`]) {
      try {
        const value = tryParse(bak, fallback, validate);
        onRecovery?.({ file: name, at: now(), error: 'main file missing', quarantinePath: null, recoveredFrom: bak });
        try { writeJSONFile(filePath, value); } catch { /* in-memory copy stands */ }
        return value;
      } catch { /* try the older backup */ }
    }
    return fallback;
  }
  try {
    const value = JSON.parse(raw);
    if (!shapeOk(value, fallback)) throw new Error(`${name} has the wrong shape`);
    if (validate) validate(value);
    return value;
  } catch (e) {
    const quarantinePath = quarantineFile(filePath);
    let recoveredFrom = null;
    let value = fallback;
    for (const bak of [`${filePath}.bak`, `${filePath}.bak.2`]) {
      try {
        value = tryParse(bak, fallback, validate);
        recoveredFrom = bak;
        break;
      } catch (bakErr) {
        // A corrupt backup is quarantined too, so it cannot shadow .bak.2
        // (or be rotated back over a good file) on the next save.
        if (fs.existsSync(bak)) quarantineFile(bak);
        void bakErr;
      }
    }
    onRecovery?.({ file: name, at: now(), error: e.message, quarantinePath, recoveredFrom });
    if (recoveredFrom) {
      try { writeJSONFile(filePath, value); } catch { /* in-memory copy stands */ }
    }
    return value;
  }
}

// Bounded list helper for held records (intake recovery, dead letters):
// newest first, capped by count and age. Returns { kept, dropped }.
function pruneHeld(records, { max = 200, maxAgeMs = 90 * 86400000, now = Date.now() } = {}) {
  const list = (Array.isArray(records) ? records : []).filter((r) => r && typeof r === 'object');
  const fresh = list.filter((r) => !Number.isFinite(r.at) || now - r.at <= maxAgeMs);
  const kept = [...fresh].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, max);
  return { kept, dropped: list.length - kept.length };
}

module.exports = { readJSONFile, writeJSONFile, quarantineFile, pruneHeld, shapeOk };
