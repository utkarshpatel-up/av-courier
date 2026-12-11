// The archive catalogue: Excel (or CSV) exports of the database, re-imported
// every few months. Columns are recognised from their headers, so a changed
// export layout still loads; every column except record-keeping ones is searched.
//
// Built around the Raw Video Data export: Raw Video Id, Folder No., Day/Month/Year,
// Event Type, Topic/Description, City, and one column per backup set (Vatsalya,
// Amba Video, HDD, Disaster Recovery) that names the drive, SSD, LTO or NAS.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const XLSX = require('xlsx');
const { assertSheetLimits, denseRows } = require('./sheet');

// Catalogue workbooks are the operator's own exports, so limits are roomier than for
// request spreadsheets (sheet.js) — but still bounded, and checked before SheetJS
// materializes a sheet. A catalogue import never silently truncates: over a limit
// is an error the preview can show, not a smaller catalogue.
const CATALOG_LIMITS = Object.freeze({
  maxBytes: 100 * 1024 * 1024,
  maxExpandedBytes: 512 * 1024 * 1024,
  maxZipEntries: 5000,
  maxSheets: 64,
  scanRows: 300000,     // rows per sheet SheetJS may materialize
  maxRowsTotal: 500000,
  maxColumns: 128,
  maxCellChars: 10000,
  maxFiles: 20,
});

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_WORDS = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*$/;

// First matching header wins each single role.
const ROLE_PATTERNS = {
  id: /\b(raw ?video ?id|video ?id|id|code|ref(erence)? ?(no)?)\b/i,
  folder: /\bfolder ?(no|number|#)\.?/i,
  title: /\b(topic|description|title|subject|program(me)?)\b/i,
  event: /\bevent\b/i,
  date: /\b(date|recorded on|dt)\b/i,
  day: /^\s*day\s*$/i,
  month: /^\s*month\s*$/i,
  year: /^\s*year\s*$/i,
  place: /\b(city|place|venue|location)\b/i,
  session: /^\s*session\s*$/i,
  path: /\b(path|directory)\b|^\s*folder\s*$/i,
  // Episode export: "DD Vitraag" episode 2350, made from raw recording "DD-F-HD-0582-E1".
  rawId: /^\s*raw ?(video ?)?id\s*$/i,
  series: /^\s*series\s*$/i,
  episodeNo: /\bepisode ?(no|number|#)\.?/i,
};
// Every column naming where a copy lives ("Episode Drive Language" describes, it does not locate).
const LOCATION = /\b(backup|drive|hdd|ssd|tape|lto|nas|disk|storage|archive|media)\b/i;
const NOT_LOCATION = /\b(language|event|album|type|format|count)\b/i;

// Raw Video Id = Author-Type-Format-Folder-Session: "DD-F-DV-0302-E2", "NM-I-DV-0249-6", "NM, DD-F-DV-0010-E".
// Folder numbers run in separate series: per author in the DV years, and restarted for
// HD (4K shares HD's numbers) in 2013. Author + F/I + era + folder names one recording day.
function parseRawId(id) {
  const m = /^\s*([A-Z]{2,4}(?:\s*,\s*[A-Z]{2,4})*)-([FI])-(DV|HD|4K)-0*(\d{1,5})(?:-(\w+))?\s*$/i.exec(String(id || ''));
  if (!m) return null;
  const authors = m[1].toUpperCase().split(/\s*,\s*/);
  const format = m[3].toUpperCase();
  return { authors, author: authors[0], type: m[2].toUpperCase(), format, era: format === 'DV' ? 'DV' : 'HD', number: String(+m[4]), session: m[5] || '' };
}
const seriesLabel = (s) => s && `${s.authors.join('/')} ${s.type === 'F' ? 'Formal' : 'Informal'} ${s.era === 'DV' ? 'DV' : 'HD/4K'}`;
// Record keeping, not content: no dates, ids or words taken from these.
const META = /\b(created|creation|modified|updated|entered|assigned)\b/i;

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 1 || /\d/.test(t));
const compact = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Media names: "DD MASTER SSD - 123", "HDD-0123", "LTO 002", "drive no 7".
// Each also gets a family form ("ssd123", "hdd123", "drive123" all add "d:123")
// so "drive 123" finds "HDD-0123". Month names are never a prefix ("oct 2026").
const FAMILY = { hdd: 'd', hd: 'd', drive: 'd', disk: 'd', disc: 'd', ssd: 'd', d: 'd', master: 'd', tape: 't', t: 't', tp: 't', lto: 't', bt: 't', nas: 'n', card: 'c', sd: 'c' };
function ids(text) {
  text = String(text ?? '').slice(0, 20000);
  const out = new Set();
  const re = /\b([a-z]{1,8})[\s\-_#./:]*(?:no\.?\s*|number\s*)?0*(\d{1,6})\b/gi;
  let m;
  while ((m = re.exec(String(text ?? '')))) {
    const p = m[1].toLowerCase();
    if (MONTH_WORDS.test(p)) continue;
    out.add(p + m[2]);
    if (FAMILY[p]) out.add(`${FAMILY[p]}:${m[2]}`);
  }
  return [...out];
}

function pad(n) { return String(n).padStart(2, '0'); }
function isoDate(y, mo, d) {
  if (y < 100) y += 2000;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y > 1950 && y < 2100)) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}
const monthOf = (w) => MONTHS[String(w).toLowerCase().slice(0, 4)] || MONTHS[String(w).toLowerCase().slice(0, 3)];

// Dates the way people write them: 16-08-26, 16/8/2026, 16 Aug 26, Dt-16-Aug-26, Aug 16 2026, 2026-08-16.
// Partial dates come back as "2026-08" (Aug 2026) and, with years: true, "2019".
function dates(text, opts = {}) {
  const s = String(text ?? '').slice(0, 20000);
  const out = new Set();
  let m;
  const ymd = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g;
  while ((m = ymd.exec(s))) { const d = isoDate(+m[1], +m[2], +m[3]); d && out.add(d); }
  const dmy = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/g;
  while ((m = dmy.exec(s))) { const d = isoDate(+m[3], +m[2], +m[1]); d && out.add(d); }
  const dMonY = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*([a-z]{3,9})[\s\-/.,]*(\d{2,4})\b/gi;
  while ((m = dMonY.exec(s))) { const mo = monthOf(m[2]); const d = mo && isoDate(+m[3], mo, +m[1]); d && out.add(d); }
  const monDY = /\b([a-z]{3,9})[\s\-/.]*(\d{1,2})(?:st|nd|rd|th)?[\s,\-/.]+(\d{4})\b/gi;
  while ((m = monDY.exec(s))) { const mo = monthOf(m[1]); const d = mo && isoDate(+m[3], mo, +m[2]); d && out.add(d); }
  const covered = [...out].map((d) => d.slice(0, 7));
  const monY = /\b([a-z]{3,9})[\s\-/.,']*(\d{4})\b/gi;
  while ((m = monY.exec(s))) { const mo = monthOf(m[1]); if (mo && +m[2] > 1950 && +m[2] < 2100) { const ym = `${m[2]}-${pad(mo)}`; if (!covered.includes(ym)) out.add(ym); } }
  // "16 Aug" with no year: the most recent 16 Aug.
  if (opts.noYear !== false) {
    const dMon = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b(?![\s\-/.,']*\d)/gi;
    const now = new Date();
    while ((m = dMon.exec(s))) {
      const mo = MONTHS[m[2].toLowerCase()];
      let y = now.getFullYear();
      if (new Date(y, mo - 1, +m[1]) > now) y--;
      const d = isoDate(y, mo, +m[1]); d && out.add(d);
    }
  }
  if (opts.years) for (const y of s.match(/\b(19[5-9]\d|20\d\d)\b/g) || []) if (![...out].some((d) => d.startsWith(y))) out.add(y);
  return [...out];
}

function cellText(v) {
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  return v == null ? '' : String(v).trim();
}

// Header row = first of the top 15 rows with at least two text cells and no number-only majority.
function findHeader(rows) {
  for (let i = 0; i < Math.min(15, rows.length); i++) {
    const cells = rows[i].map(cellText);
    const text = cells.filter((c) => c && !/^[\d\s.\-/:]+$/.test(c));
    if (text.length >= 2 && text.length >= cells.filter(Boolean).length * 0.6) return i;
  }
  return 0;
}

function detectRoles(headers) {
  const roles = { locations: [], meta: [] };
  headers.forEach((h, i) => {
    if (META.test(h)) roles.meta.push(i);
    else if (LOCATION.test(h) && !NOT_LOCATION.test(h)) roles.locations.push(i);
  });
  const taken = new Set([...roles.meta, ...roles.locations]);
  for (const [role, re] of Object.entries(ROLE_PATTERNS)) {
    const idx = headers.findIndex((h, i) => re.test(h) && !taken.has(i));
    if (idx >= 0) { roles[role] = idx; taken.add(idx); }
  }
  return roles;
}

// One workbook, bounded: stat size first, zip/XML preflight (sheet.js), then the
// sheet range is checked before rows are walked. Throws — never truncates silently.
function readWorkbookDetailed(file, opts = {}) {
  const lim = { ...CATALOG_LIMITS, ...opts };
  const base = path.basename(String(file));
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`${base} is not a file`);
  if (st.size > lim.maxBytes) throw new Error(`${base} is too large for a catalogue (${Math.ceil(st.size / 1048576)} MB, limit ${Math.floor(lim.maxBytes / 1048576)} MB)`);
  const buf = fs.readFileSync(file);
  const { warnings, macro } = assertSheetLimits(buf, base, lim);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const wb = XLSX.read(buf, { cellDates: true, dense: true, sheetRows: lim.scanRows });
  if (wb.SheetNames.length > lim.maxSheets) throw new Error(`${base} has ${wb.SheetNames.length} sheets, over the ${lim.maxSheets} limit`);
  const sheets = [];
  for (const sheetName of wb.SheetNames) {
    const { rows, totalRows, totalCols } = denseRows(wb.Sheets[sheetName], lim);
    if (totalRows > lim.scanRows) throw new Error(`${base} sheet “${sheetName}” has ${totalRows} rows, over the ${lim.scanRows} limit — split the export or raise CATALOG_LIMITS`);
    if (totalCols > lim.maxColumns) throw new Error(`${base} sheet “${sheetName}” has ${totalCols} columns, over the ${lim.maxColumns} limit`);
    if (!rows.length) continue;
    const h = findHeader(rows);
    const headers = (rows[h] || []).map((c, i) => cellText(c).slice(0, 200) || `Column ${i + 1}`);
    const roles = detectRoles(headers);
    const data = [];
    for (let r = h + 1; r < rows.length; r++) {
      const cells = headers.map((_, i) => cellText(rows[r][i]).slice(0, lim.maxCellChars));
      if (cells.every((c) => !c)) continue;
      data.push({ cells, row: r + 1 });
    }
    sheets.push({ sheetName, headers, roles, kind: sheetKind(roles), rows: data });
  }
  return { sheets, file: base, filePath: String(file), size: st.size, mtimeMs: st.mtimeMs, sha256, warnings, macro };
}

function readWorkbook(file, opts) {
  return readWorkbookDetailed(file, opts).sheets;
}

const sheetKind = (roles) => (roles.episodeNo != null || (roles.series != null && roles.rawId != null) ? 'episode' : 'raw');

// What a request says about the series: "NM", "niruma", "informal", "mini dv", "HD", "episode"...
function seriesHints(text) {
  const t = String(text || '');
  const h = {};
  if (/\b(nm|niruma)\b/i.test(t)) h.author = 'NM';
  else if (/\b(dd|deepakbhai|pujyashree)\b/i.test(t)) h.author = 'DD';
  if (/\binformal\b|\bmini ?dv\b/i.test(t)) h.type = 'I';
  else if (/\bformal\b|\bmaster\b/i.test(t)) h.type = 'F';
  if (/\b(dv|dvcam|mini ?dv)\b/i.test(t)) h.era = 'DV';
  else if (/\b(hd|4k)\b/i.test(t)) h.era = 'HD';
  if (/\bepisodes?\b|\bep\.?\s*\d/i.test(t)) h.kind = 'episode';
  else if (/\braw\b/i.test(t)) h.kind = 'raw';
  return h;
}
const SERIES_OPTIONAL = new Set(['dd', 'satsang']);
const seriesAsked = (tok, said) => {
  const need = [...tok].filter((t) => !SERIES_OPTIONAL.has(t));
  return need.length ? need.every((t) => said.has(t)) : [...tok].every((t) => t === 'dd' || said.has(t));
};
const HINT_WORDS = new Set(['nm', 'niruma', 'dd', 'deepakbhai', 'pujyashree', 'informal', 'formal', 'master', 'mini', 'dv', 'dvcam', 'hd', '4k', 'episode', 'episodes', 'ep', 'raw']);

// The recording date of a row: a date column, or Day/Month/Year columns (year 1900 = unknown).
function rowDate(roles, cells) {
  if (roles.year != null) {
    const y = +cells[roles.year], mo = +cells[roles.month], d = +cells[roles.day];
    if (!(y > 1950)) return '';
    return isoDate(y, mo, d) || (mo >= 1 && mo <= 12 ? `${y}-${pad(mo)}` : String(y));
  }
  if (roles.date != null) return dates(cells[roles.date], { noYear: false })[0] || '';
  return '';
}

function displayDate(iso) {
  const [y, m, d] = String(iso).split('-');
  const mon = m && Object.keys(MONTHS).find((k) => MONTHS[k] === +m && k.length === 3);
  return d ? `${+d} ${mon[0].toUpperCase() + mon.slice(1)} ${y}` : m ? `${mon[0].toUpperCase() + mon.slice(1)} ${y}` : y || '';
}

const ROLE_NAMES = [...Object.keys(ROLE_PATTERNS), 'locations', 'meta'];
const clone = (v) => JSON.parse(JSON.stringify(v));

// Validate a saved catalogue before trusting it: whitelisted fields only (no
// Object.assign of arbitrary keys), bounded shapes, string cells. Throws with a
// plain message so main can quarantine the file instead of silently re-importing
// over it (review item 9 — main owns the quarantine, this owns the check).
function validateCatalogJSON(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('Saved catalogue is not an object');
  if (!Array.isArray(o.sheets) || o.sheets.length > CATALOG_LIMITS.maxSheets * CATALOG_LIMITS.maxFiles) throw new Error('Saved catalogue has no valid sheets list');
  let totalRows = 0;
  const sheets = o.sheets.map((sh, si) => {
    if (!sh || typeof sh !== 'object') throw new Error(`Saved catalogue sheet ${si + 1} is damaged`);
    if (!Array.isArray(sh.headers) || !sh.headers.length || sh.headers.length > CATALOG_LIMITS.maxColumns) throw new Error(`Saved catalogue sheet ${si + 1} has damaged headers`);
    if (!Array.isArray(sh.rows)) throw new Error(`Saved catalogue sheet ${si + 1} has damaged rows`);
    totalRows += sh.rows.length;
    if (totalRows > CATALOG_LIMITS.maxRowsTotal) throw new Error('Saved catalogue has too many rows');
    const headers = sh.headers.map((h) => String(h ?? '').slice(0, 200));
    const rows = sh.rows.map((r) => {
      if (!r || !Array.isArray(r.cells)) throw new Error(`Saved catalogue sheet ${si + 1} has a damaged row`);
      return { cells: headers.map((_, i) => String(r.cells[i] ?? '').slice(0, CATALOG_LIMITS.maxCellChars)), row: Number.isFinite(r.row) ? r.row : 0 };
    });
    const roles = {};
    if (sh.roles && typeof sh.roles === 'object') {
      for (const k of ROLE_NAMES) {
        const v = sh.roles[k];
        if (k === 'locations' || k === 'meta') {
          if (Array.isArray(v)) roles[k] = [...new Set(v.filter((i) => Number.isInteger(i) && i >= 0 && i < headers.length))];
        } else if (Number.isInteger(v) && v >= 0 && v < headers.length) roles[k] = v;
      }
    }
    roles.locations = roles.locations || [];
    roles.meta = roles.meta || [];
    return {
      sheetName: String(sh.sheetName || `Sheet ${si + 1}`).slice(0, 200),
      file: String(sh.file || '').slice(0, 300),
      filePath: String(sh.filePath || '').slice(0, 2000),
      headers, roles, kind: sh.kind === 'episode' ? 'episode' : 'raw', rows,
      ...(Array.isArray(sh.warnings) ? { warnings: sh.warnings.slice(0, 20) } : {}),
    };
  });
  return {
    v: 4,
    sheets,
    files: Array.isArray(o.files) ? o.files.filter((f) => typeof f === 'string').slice(0, CATALOG_LIMITS.maxFiles) : [],
    importedAt: Number.isFinite(o.importedAt) ? o.importedAt : null,
  };
}

class Catalog {
  constructor() {
    this.sheets = []; this.files = []; this.importedAt = null;
    this._index = []; this._byId = new Map();
    this._preview = null;   // { id, candidate, detail } awaiting commit/discard
    this._rollback = null;  // snapshot() of the catalogue before the last import
  }

  // Parse files into a candidate WITHOUT touching the live catalogue.
  _candidate(files, opts = {}) {
    const list = [...(files || [])];
    if (!list.length) throw new Error('No catalogue files chosen');
    if (list.length > CATALOG_LIMITS.maxFiles) throw new Error(`Too many catalogue files (${list.length}, limit ${CATALOG_LIMITS.maxFiles})`);
    const sheets = [];
    const detail = [];
    let totalRows = 0;
    for (const file of list) {
      const d = readWorkbookDetailed(file, opts);
      detail.push({ file: d.file, filePath: d.filePath, size: d.size, mtimeMs: d.mtimeMs, sha256: d.sha256, warnings: d.warnings, macro: d.macro, sheets: d.sheets.map((sh) => ({ sheet: sh.sheetName, rows: sh.rows.length })) });
      for (const sh of d.sheets) {
        totalRows += sh.rows.length;
        if (totalRows > CATALOG_LIMITS.maxRowsTotal) throw new Error(`Catalogue would have over ${CATALOG_LIMITS.maxRowsTotal} rows`);
        sheets.push({ ...sh, file: d.file, filePath: d.filePath, warnings: d.warnings });
      }
    }
    if (!sheets.length || !totalRows) throw new Error('No catalogue rows found in those files — the current catalogue was left unchanged');
    const candidate = new Catalog();
    candidate.sheets = sheets;
    candidate.files = list.map(String);
    candidate.importedAt = Date.now();
    candidate._build(); // build before swapping: a bad candidate never goes live
    return { candidate, detail };
  }

  _adopt(candidate) {
    this._rollback = this.sheets.length ? this.snapshot() : this._rollback;
    this.sheets = candidate.sheets;
    this.files = candidate.files;
    this.importedAt = candidate.importedAt;
    this._index = candidate._index;
    this._byId = candidate._byId;
    this._preview = null;
    return this.stats();
  }

  // Import immediately (as before), but atomically and keeping a rollback copy.
  load(files, opts) {
    const { candidate } = this._candidate(files, opts);
    return this._adopt(candidate);
  }

  // Review item 19: preview first. Returns everything the UI needs to show —
  // workbook/sheet/row counts, column mapping, sample rows, warnings, and how it
  // compares with the live catalogue — without changing the live catalogue.
  previewImport(files, opts) {
    const { candidate, detail } = this._candidate(files, opts);
    const id = crypto.randomBytes(8).toString('hex');
    this._preview = { id, candidate, detail, at: Date.now() };
    const cur = this.stats();
    const next = candidate.stats();
    const sheetKeys = (st) => new Set(st.sheets.map((x) => `${x.file}::${x.sheet}`));
    const before = sheetKeys(cur);
    const after = sheetKeys(next);
    return {
      id,
      files: detail,
      rows: next.rows,
      sheets: candidate.sheets.map((sh, i) => ({
        index: i, file: sh.file, sheet: sh.sheetName, kind: sh.kind, rows: sh.rows.length,
        headers: sh.headers, roles: clone(sh.roles),
        // Column mapping in words, for correction in the UI.
        mapping: Object.fromEntries(Object.entries(sh.roles).map(([role, v]) => [role, Array.isArray(v) ? v.map((c) => sh.headers[c]) : sh.headers[v]])),
        sample: sh.rows.slice(0, 3).map((r) => r.cells),
        warnings: sh.warnings || [],
      })),
      warnings: detail.flatMap((d) => d.warnings.map((w) => ({ ...w, file: d.file }))),
      macro: detail.some((d) => d.macro),
      current: { files: cur.files, rows: cur.rows, sheets: cur.sheets.length, importedAt: cur.importedAt },
      diff: {
        rowsDelta: next.rows - cur.rows,
        sheetsAdded: [...after].filter((k) => !before.has(k)),
        sheetsRemoved: [...before].filter((k) => !after.has(k)),
        // A big shrink usually means the wrong file was picked.
        suspiciousShrink: cur.rows > 0 && next.rows * 2 <= cur.rows,
      },
    };
  }

  // Commit a preview, optionally with corrected column mapping:
  // roleOverrides: { [sheetIndex]: { title: 2, locations: [5, 6], date: null } }
  commitPreview(id, roleOverrides) {
    if (!this._preview || this._preview.id !== id) throw new Error('That catalogue preview is no longer available — preview the files again');
    const { candidate } = this._preview;
    if (roleOverrides && typeof roleOverrides === 'object') {
      for (const [idx, patch] of Object.entries(roleOverrides)) {
        const sh = candidate.sheets[Number(idx)];
        if (!sh || !patch || typeof patch !== 'object') throw new Error(`Bad column mapping for sheet ${idx}`);
        for (const [role, v] of Object.entries(patch)) {
          if (!ROLE_NAMES.includes(role)) throw new Error(`Unknown column role “${role}”`);
          if (v == null) { delete sh.roles[role]; continue; }
          const ok = (i) => Number.isInteger(i) && i >= 0 && i < sh.headers.length;
          if (role === 'locations' || role === 'meta') {
            if (!Array.isArray(v) || !v.every(ok)) throw new Error(`Bad column mapping for ${role}`);
            sh.roles[role] = [...new Set(v)];
          } else {
            if (!ok(v)) throw new Error(`Bad column mapping for ${role}`);
            sh.roles[role] = v;
          }
        }
        sh.roles.locations = sh.roles.locations || [];
        sh.roles.meta = sh.roles.meta || [];
        sh.kind = sheetKind(sh.roles);
      }
      candidate._build();
    }
    return this._adopt(candidate);
  }

  discardPreview(id) {
    if (this._preview && (!id || this._preview.id === id)) this._preview = null;
    return true;
  }

  // Rollback: snapshot() is plain JSON main can persist beside catalog.json;
  // rollback() swaps back and keeps the replaced catalogue as the new rollback
  // (so rollback is itself undoable).
  snapshot() { return clone(this.toJSON()); }
  restoreSnapshot(o) {
    const c = Catalog.fromJSON(validateCatalogJSON(o));
    return this._adopt(c);
  }
  rollbackInfo() {
    if (!this._rollback) return null;
    const rows = this._rollback.sheets.reduce((a, s) => a + s.rows.length, 0);
    return { files: (this._rollback.files || []).map((f) => path.basename(f)), rows, importedAt: this._rollback.importedAt };
  }
  rollback() {
    if (!this._rollback) throw new Error('There is no earlier catalogue to roll back to');
    const prev = this._rollback;
    this._rollback = this.snapshot();
    const c = Catalog.fromJSON(prev);
    this.sheets = c.sheets; this.files = c.files; this.importedAt = c.importedAt;
    this._index = c._index; this._byId = c._byId; this._preview = null;
    return this.stats();
  }
  // Main can hand back a persisted rollback copy at startup.
  setRollback(o) { this._rollback = o ? validateCatalogJSON(o) : null; return this.rollbackInfo(); }
  // The rollback copy as plain JSON for main to persist (null when none).
  rollbackSnapshot() { return this._rollback ? clone(this._rollback) : null; }

  toJSON() { return { v: 4, sheets: this.sheets, files: this.files, importedAt: this.importedAt }; }
  static fromJSON(o) {
    const clean = validateCatalogJSON(o);
    const c = new Catalog();
    c.sheets = clean.sheets;
    c.files = clean.files;
    c.importedAt = clean.importedAt;
    // Older saved catalogues: recognise the columns again with today's rules.
    if (o.v !== 4) for (const s of c.sheets) { s.roles = detectRoles(s.headers); s.kind = sheetKind(s.roles); }
    c._build();
    return c;
  }

  _build() {
    this._index = [];
    this._byId = new Map();
    const addId = (k, e) => { if (!this._byId.has(k)) this._byId.set(k, []); this._byId.get(k).push(e); };
    this.sheets.forEach((s, si) => {
      const R = s.roles;
      const meta = new Set(R.meta || []);
      const skipIds = new Set([...meta, R.id, R.rawId, R.folder, R.day, R.month, R.year, R.episodeNo, R.series].filter((x) => x != null));
      s.rows.forEach((r, ri) => {
        const content = r.cells.filter((_, i) => !meta.has(i)).join(' | ');
        // Media numbers come from the backup columns when there are any; otherwise
        // from every column except ids ("DD-I-HD-2616-1" is not hard disk 2616).
        const idSource = R.locations?.length ? R.locations.map((i) => r.cells[i]) : r.cells.filter((_, i) => !skipIds.has(i));
        const idSet = new Set(idSource.flatMap(ids));
        for (const v of idSource) for (const id of ids(v)) { const n = id.match(/(\d+)$/); n && idSet.add(`#${+n[1]}`); }
        const date = rowDate(R, r.cells);
        const dateSet = new Set();
        if (date) { dateSet.add(date); dateSet.add(date.slice(0, 7)); dateSet.add(date.slice(0, 4)); }
        const e = {
          si, ri,
          tok: new Set(tokens(content)),
          // Words of the event and topic: what people usually ask by.
          what: new Set(tokens([R.event, R.title].filter((x) => x != null).map((i) => r.cells[i]).join(' '))),
          ids: idSet,
          dates: dateSet,
          folder: R.folder != null ? String(+r.cells[R.folder] || r.cells[R.folder]) : '',
          text: norm(content),
          kind: s.kind || 'raw',
          ser: parseRawId(r.cells[R.rawId ?? R.id]),
          epNo: R.episodeNo != null ? String(+r.cells[R.episodeNo] || '') : '',
          seriesTok: R.series != null ? new Set(tokens(r.cells[R.series])) : null,
        };
        this._index.push(e);
        if (R.id != null && r.cells[R.id]) addId(compact(r.cells[R.id]), e);
        // An episode is also found by the raw recording it was cut from.
        if (R.rawId != null && r.cells[R.rawId]) addId(compact(r.cells[R.rawId]), e);
      });
    });
  }

  // The search index for the Android app, which searches it offline (android/…/Catalog.kt
  // ports search()). Each row carries what the search needs, ready made, and what is shown.
  phoneExport() {
    const keys = new Map(); // row -> its exact-id keys
    for (const [k, list] of this._byId) for (const e of list) { if (!keys.has(e)) keys.set(e, []); keys.get(e).push(k); }
    return {
      version: this.importedAt || 0,
      sheets: this.sheets.map((s) => ({ name: s.sheetName, file: s.file, kind: s.kind || 'raw', backups: (s.roles.locations || []).map((i) => s.headers[i]) })),
      rows: this._index.map((e) => {
        const s = this.sheets[e.si];
        const R = s.roles;
        const r = s.rows[e.ri];
        const pick = (role) => (R[role] != null ? String(r.cells[R[role]] ?? '') : '');
        const iso = rowDate(R, r.cells);
        return {
          s: e.si, t: e.text, w: [...e.what].join(' '), i: [...e.ids], k: keys.get(e) || [],
          f: e.folder, n: e.epNo, st: e.seriesTok ? [...e.seriesTok].join(' ') : null,
          ser: e.ser ? [e.ser.authors.join(','), e.ser.type, e.ser.era] : null,
          d: iso,
          // Shown on the phone.
          id: pick('id'), raw: pick('rawId') || (e.kind === 'raw' ? pick('id') : ''), title: pick('title'), event: pick('event'),
          place: pick('place'), date: iso ? displayDate(iso) : pick('date'), series: pick('series'), sl: seriesLabel(e.ser) || '',
          loc: (R.locations || []).map((i) => String(r.cells[i] ?? '')), row: r.row,
        };
      }),
    };
  }

  stats() {
    return {
      files: this.files.map((f) => path.basename(f)),
      importedAt: this.importedAt,
      rows: this.sheets.reduce((a, s) => a + s.rows.length, 0),
      sheets: this.sheets.map((s) => ({ file: s.file, sheet: s.sheetName, kind: s.kind || 'raw', rows: s.rows.length, headers: s.headers, roles: s.roles, warnings: s.warnings || [] })),
      warnings: this.sheets.flatMap((s) => (s.warnings || []).map((w) => ({ ...w, file: s.file }))),
      rollback: this.rollbackInfo(),
    };
  }

  // query: free text, or { text, ids, numbers, dates, keywords } from the request reader.
  search(query, limit = 50) {
    limit = Math.max(1, Math.min(500, Math.floor(limit) || 50));
    const q = typeof query === 'string' ? { text: query } : query || {};
    const text = [q.text, ...(Array.isArray(q.keywords) ? q.keywords.slice(0, 50) : [])].filter(Boolean).join(' ').slice(0, 20000);

    // Exact Raw Video Ids ("DD-F-4K-3049-E", "dd f 4k 3049 e").
    const exact = new Set();
    // Any run of 3-6 short parts inside the text ("please send DD-F-4K-3049-E").
    const parts = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      for (let k = Math.min(6, parts.length - i); k >= 3; k--) {
        const hit = this._byId.get(compact(parts.slice(i, i + k).join('')));
        if (hit) { hit.forEach((e) => exact.add(e)); i += k - 1; break; }
      }
    }

    // "folder 3049", "fld 3049", "f no 3049", "#3049", and bare 3-4 digit numbers that are not years.
    const folders = new Set((text.match(/\b(?:folder|fld|f)\s*(?:no\.?|number|#)?\s*0*(\d{1,5})\b/gi) || []).map((s) => String(+s.match(/(\d+)$/)[1])));
    // The request names a recording outright ("folder 3046", "DD-F-4K-3046-E").
    const namesRecording = folders.size > 0 || /\b[A-Z]{2,4}-[FI]-(?:HD|4K|DV)-\d{3,5}\b/i.test(text);
    // "hdd 123" is a drive, not folder 123. "DD Master 418" stays a folder: DV-era Master folders
    // are numbered that way, and people ask by them far more than by Amba drive names.
    const mediaNumbers = new Set(ids(text).filter((x) => x.includes(':') && !/^master\d/.test(ids(text).find((y) => y.endsWith(x.split(':')[1]) && !y.includes(':')) || '')).map((x) => x.split(':')[1]));
    for (const n of text.matchAll(/(?:^|[\s#])0*(\d{3,4})\b/g)) if (!(+n[1] >= 1950 && +n[1] < 2100) && !mediaNumbers.has(String(+n[1]))) folders.add(String(+n[1]));

    const qIds = new Set([...(Array.isArray(q.ids) ? q.ids.slice(0, 100) : []).flatMap((x) => (ids(x).length ? ids(x) : [x])), ...ids(text)]);
    for (const n of (Array.isArray(q.numbers) ? q.numbers.slice(0, 100) : [])) qIds.add(`#${+n}`);
    for (const f of folders) { qIds.delete(`folder${f}`); qIds.delete(`fld${f}`); qIds.delete(`f${f}`); }
    const qDates = new Set([...(Array.isArray(q.dates) ? q.dates.slice(0, 50) : []), ...dates(text, { years: true })].filter((d) => /^\d{4}(-\d{2}){0,2}$/.test(d)));
    const stop = new Set(['the', 'and', 'for', 'please', 'send', 'need', 'data', 'copy', 'from', 'with', 'of', 'to', 'me', 'pls', 'plz', 'kindly', 'can', 'you', 'give', 'want', 'footage', 'video', 'videos', 'all', 'that', 'this', 'on', 'in', 'at', 'is', 'it', 'hi', 'hello', 'bhai', 'ji', 'folder', 'fld', 'no', 'number', 'drive', 'tape', 'raw', 'files', 'file', 'recording', 'i', 'think', 'was', 'which', 'where', 'is']);
    const hints = seriesHints(text);
    const allWords = [...new Set(tokens(text))].filter((t) => !stop.has(t) && !/^\d+$/.test(t) && !MONTH_WORDS.test(t));
    const words = allWords.filter((t) => !HINT_WORDS.has(t));
    // Episode numbers come right after the series name ("vitraag 2350", "DD Hindi ep 12",
    // "Aptavani-14-B2 episode 14"): each number keeps the few words before it.
    const tl = norm(text).split(' ').filter(Boolean);
    const epWindow = new Map();
    tl.forEach((t, i) => { if (/^\d{1,5}$/.test(t) && !(+t >= 1950 && +t < 2100)) epWindow.set(String(+t), new Set([...(epWindow.get(String(+t)) || []), ...tl.slice(Math.max(0, i - 5), i)])); });
    const nums = new Set(epWindow.keys());
    if (!exact.size && !folders.size && !qIds.size && !qDates.size && !words.length && !nums.size) return [];

    const results = [];
    for (const e of this._index) {
      let score = 0;
      const why = [];
      if (exact.has(e)) { score += e.kind === 'episode' && e.ser && !e.epNo ? 120 : 200; why.push('id'); }
      if (e.folder && folders.has(e.folder)) { score += 70; why.push(`folder ${e.folder}`); }
      // Every word of the series name must be asked for: "aptavani 14" is not episode 14 of Aptavani-10(P).
      // "DD" and "Satsang" may be left out: "Sevarthi episode 98" is DD Sevarthi Satsang 98.
      if (e.epNo && nums.has(e.epNo) && e.seriesTok && seriesAsked(e.seriesTok, epWindow.get(e.epNo))) { score += 150; why.push(`episode ${e.epNo}`); }
      // The same folder number exists in several series: what the request says decides.
      if (e.ser) {
        for (const k of ['author', 'type', 'era']) {
          if (!hints[k]) continue;
          const ok = k === 'author' ? e.ser.authors.includes(hints[k]) : e.ser[k] === hints[k];
          if (ok) { score += 15; why.push(hints[k]); } else score -= 25;
        }
      }
      // One message often asks for both ("master 418 and Vitraag episode 2350"): favour, never punish.
      if (hints.kind === e.kind) score += 10;
      for (const id of qIds) if (e.ids.has(id)) { score += id.startsWith('#') ? 20 : id.includes(':') ? 30 : 40; why.push(id); }
      for (const d of qDates) if (e.dates.has(d)) { score += d.length === 10 ? 40 : d.length === 7 ? 25 : 20; why.push(d); }
      let hits = 0;
      for (const w of words) {
        if (e.tok.has(w)) { hits++; score += e.what.has(w) ? 16 : 10; }
        else if (w.length >= 4 && e.text.includes(w)) { hits++; score += 6; }
        else if (w.length >= 5) for (const t of e.tok) if (Math.abs(t.length - w.length) <= 1 && near(t, w)) { hits++; score += 4; break; }
      }
      if (words.length > 1 && hits === words.length) score += 10;
      // A date or number that was asked for and is missing counts against the row.
      if (qDates.size && ![...qDates].some((d) => e.dates.has(d))) score -= 8;
      if (score > 0 && why.length + hits > 0) results.push({ score, why, e });
    }
    results.sort((a, b) => b.score - a.score);
    // When the request names the recording, rows sharing only a word with it ("making",
    // "video") are noise: keep rows matched by id, folder, episode, media number or date.
    const named = (r) => r.why.some((w) => w === 'id' || /^(folder|episode) /.test(w));
    const kept = namesRecording || results.some(named) ? results.filter((r) => r.why.length) : results;
    return kept.slice(0, limit).map(({ score, why, e }) => this._row(e, score, why));
  }

  _row(e, score, why) {
    const s = this.sheets[e.si];
    const r = s.rows[e.ri];
    const R = s.roles;
    const pick = (role) => (R[role] != null ? r.cells[R[role]] : '');
    const iso = rowDate(R, r.cells);
    const locations = (R.locations || []).map((i) => ({ label: s.headers[i], value: r.cells[i] })).filter((l) => l.value);
    return {
      score, why,
      file: s.file, sheet: s.sheetName, row: r.row,
      headers: s.headers, cells: r.cells,
      id: pick('id'), folder: pick('folder'), title: pick('title'), event: pick('event'),
      date: iso ? displayDate(iso) : pick('date'), iso: iso.length === 10 ? iso : '', session: pick('session'),
      place: pick('place'), path: pick('path'),
      locations,
      // Every backup column of the sheet, filled or not: an empty one means "not backed up there yet".
      backups: (R.locations || []).map((i) => s.headers[i]),
      kind: e.kind || 'raw',
      rawId: pick('rawId') || (e.kind === 'raw' ? pick('id') : ''),
      series: pick('series'), episodeNo: e.epNo || '',
      ser: e.ser, seriesLabel: seriesLabel(e.ser) || '',
    };
  }
}

// One edit apart (typo tolerance for names).
function near(a, b) {
  if (a === b) return true;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

module.exports = { Catalog, ids, dates, tokens, norm, readWorkbook, readWorkbookDetailed, detectRoles, parseRawId, seriesHints, validateCatalogJSON, CATALOG_LIMITS, ROLE_NAMES };
