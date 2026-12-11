// Requests that come as a spreadsheet (Excel, CSV, OpenDocument): each row becomes one
// "• " line of the request's words, labelled with its column names, so a sheet of recordings
// is searched row by row and drafts one checklist item per row (extract.js requestItems).
//
// Hardening (review item 15): a spreadsheet arrives from a stranger's email, so limits are
// checked BEFORE SheetJS materializes the workbook where that is possible:
// - file size from stat, before reading;
// - for zip-based formats (xlsx/xlsm/xlsb/ods) the central directory is parsed first:
//   entry count, total expanded size and compression ratio are capped, encrypted and
//   path-traversing entries are refused, and XML parts are scanned (bounded inflate)
//   for DOCTYPE / ENTITY declarations (XXE, entity expansion) before parsing;
// - SheetJS is asked for at most `scanRows` rows per sheet, and row/column/cell/text
//   caps are enforced while walking the dense cell array, never via sheet_to_json on
//   an unbounded sheet.
// Macros are never executed by SheetJS, but a macro-enabled file is still worth a
// warning before anyone opens the original in Excel: readSheet returns `warnings`
// (and `macro: true`) so the UI can say so. Callers that must refuse macros pass
// { allowMacros: false }.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const XLSX = require('xlsx');

const SHEET_EXT = /\.(xlsx|xlsm|xls|xlsb|csv|ods)$/i;
const SHEET_TYPE = /(spreadsheet|excel|csv|opendocument\.spreadsheet)/i;
const isSheet = (name, type = '') => SHEET_EXT.test(String(name || '')) || SHEET_TYPE.test(String(type || ''));

const LIMITS = Object.freeze({
  maxBytes: 25 * 1024 * 1024,          // one request spreadsheet on disk
  maxExpandedBytes: 128 * 1024 * 1024, // zip contents once expanded
  maxZipEntries: 2000,
  maxCompressionRatio: 200,            // expanded/compressed, for large expansions
  maxSheets: 32,
  scanRows: 5000,                      // rows SheetJS is asked to materialize per sheet
  maxColumns: 256,
  maxCellChars: 4000,
  maxTextChars: 512 * 1024,            // the joined "• …" text handed to analysis
  maxRows: 150,                        // rows turned into request lines (as before)
});
const MAX_ROWS = LIMITS.maxRows;
const ZIP_EXT = /\.(xlsx|xlsm|xlsb|ods)$/i;
const MACRO_EXT = /\.(xlsm|xlsb)$/i;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function cellText(v) {
  if (v == null) return '';
  // Excel keeps dates as dates: written the way the catalogue search reads them ("3 Jun 2011").
  if (v instanceof Date && !Number.isNaN(+v)) {
    const d = new Date(v.getTime() + 12 * 3600000); // SheetJS dates sit at local midnight: avoid the day before
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  return String(v).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- zip preflight
// Parse the zip central directory without inflating anything.
function parseZipDirectory(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('Not a spreadsheet file (too small)');
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a spreadsheet file (no zip directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirAt = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) {
    throw new Error('Spreadsheet is too large (zip64 archives are not accepted)');
  }
  if (dirAt + dirSize > buf.length) throw new Error('Spreadsheet file is damaged (zip directory runs past the end)');
  const entries = [];
  let p = dirAt;
  let expanded = 0;
  let compressed = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Spreadsheet file is damaged (bad zip directory)');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const comp = buf.readUInt32LE(p + 20);
    const uncomp = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    if (comp === 0xffffffff || uncomp === 0xffffffff || localAt === 0xffffffff) {
      throw new Error('Spreadsheet is too large (zip64 entries are not accepted)');
    }
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({ name, method, flags, compressedSize: comp, uncompressedSize: uncomp, localAt });
    expanded += uncomp;
    compressed += comp;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, expandedBytes: expanded, compressedBytes: compressed };
}

// Inflate one entry, bounded: never produce more than maxBytes.
function inflateEntry(buf, entry, maxBytes) {
  const p = entry.localAt;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error('Spreadsheet file is damaged (bad zip entry)');
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + entry.compressedSize);
  if (data.length < entry.compressedSize) throw new Error('Spreadsheet file is damaged (truncated zip entry)');
  if (entry.method === 0) {
    if (data.length > maxBytes) throw new Error('Spreadsheet part is too large');
    return Buffer.from(data);
  }
  if (entry.method !== 8) throw new Error(`Spreadsheet uses an unsupported zip compression (${entry.method})`);
  return zlib.inflateRawSync(data, { maxOutputLength: maxBytes });
}

// Warnings a human should see before opening the original file. Pure metadata:
// safe to call on an attachment that will never be parsed.
function sheetWarnings(name, buf) {
  const warnings = [];
  const base = path.basename(String(name || ''));
  if (MACRO_EXT.test(base)) {
    warnings.push({ code: 'macro-enabled', severity: 'warn', message: `${base} is a macro-enabled spreadsheet. AV Courier never runs macros, but do not open the original in Excel unless you trust the sender.` });
  }
  if (buf && ZIP_EXT.test(base)) {
    try {
      const { entries } = parseZipDirectory(buf);
      const macroPart = entries.find((e) => /(^|\/)(vbaProject\.bin|macros\/|basic\/)/i.test(e.name));
      if (macroPart && !warnings.length) {
        warnings.push({ code: 'contains-macros', severity: 'warn', message: `${base} contains macros (${macroPart.name}). AV Courier never runs them, but do not open the original in Excel unless you trust the sender.` });
      }
      if (entries.some((e) => /externalLinks\//i.test(e.name))) {
        warnings.push({ code: 'external-links', severity: 'info', message: `${base} links to other workbooks; linked values may be missing or stale.` });
      }
    } catch { /* warnings only: the real check happens in assertSheetLimits */ }
  }
  return warnings;
}

// Enforce byte/expanded/entity limits on a buffer before SheetJS sees it.
function assertSheetLimits(buf, name, opts = {}) {
  const lim = { ...LIMITS, ...opts };
  const base = path.basename(String(name || 'spreadsheet'));
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error(`${base} is empty`);
  if (buf.length > lim.maxBytes) throw new Error(`${base} is too large to read safely (${Math.ceil(buf.length / 1048576)} MB, limit ${Math.floor(lim.maxBytes / 1048576)} MB)`);
  const warnings = sheetWarnings(base, buf);
  const macro = warnings.some((w) => w.code === 'macro-enabled' || w.code === 'contains-macros');
  if (macro && opts.allowMacros === false) throw new Error(`${base} contains macros and was not read`);
  let expandedBytes;
  if (ZIP_EXT.test(base)) {
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error(`${base} is not really a ${path.extname(base)} file`);
    const zip = parseZipDirectory(buf);
    expandedBytes = zip.expandedBytes;
    if (zip.entries.length > lim.maxZipEntries) throw new Error(`${base} has too many parts (${zip.entries.length}) to read safely`);
    if (zip.expandedBytes > lim.maxExpandedBytes) throw new Error(`${base} expands to ${Math.ceil(zip.expandedBytes / 1048576)} MB, over the ${Math.floor(lim.maxExpandedBytes / 1048576)} MB safety limit`);
    if (zip.expandedBytes > 10 * 1024 * 1024 && zip.compressedBytes > 0 && zip.expandedBytes / zip.compressedBytes > lim.maxCompressionRatio) {
      throw new Error(`${base} looks like a zip bomb (expands ${Math.round(zip.expandedBytes / zip.compressedBytes)}×) and was not read`);
    }
    for (const e of zip.entries) {
      if (e.flags & 0x1) throw new Error(`${base} is password-protected and cannot be read`);
      if (/(^|\/)\.\.(\/|$)/.test(e.name) || e.name.startsWith('/') || /^[a-z]:/i.test(e.name)) {
        throw new Error(`${base} contains an unsafe part name (${e.name.slice(0, 80)}) and was not read`);
      }
      if (e.uncompressedSize > lim.maxExpandedBytes) throw new Error(`${base} has a part that expands past the safety limit`);
    }
    // XML parts: refuse DOCTYPE/ENTITY (XXE, entity expansion) before any XML parser runs.
    let scanned = 0;
    for (const e of zip.entries) {
      if (!/\.(xml|rels)$/i.test(e.name)) continue;
      scanned += e.uncompressedSize;
      if (scanned > lim.maxExpandedBytes) throw new Error(`${base} has too much XML to read safely`);
      const xml = inflateEntry(buf, e, Math.min(e.uncompressedSize + 1, lim.maxExpandedBytes)).toString('utf8');
      if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
        throw new Error(`${base} contains XML declarations (DOCTYPE/ENTITY) that are not accepted`);
      }
    }
  } else if (/\.csv$/i.test(base)) {
    let lines = 0;
    let longest = 0;
    let cur = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) { lines++; longest = Math.max(longest, cur); cur = 0; } else cur++;
    }
    if (lines > lim.scanRows * 4) warnings.push({ code: 'many-rows', severity: 'info', message: `${base} has about ${lines} lines; only the first rows are read.` });
    if (longest > 1024 * 1024) throw new Error(`${base} has a line over 1 MB and was not read`);
    if (buf.includes(0)) throw new Error(`${base} is not really a CSV file`);
  }
  return { warnings, macro, expandedBytes };
}

// Walk a dense worksheet without materializing an unbounded array of rows.
// `totalRows`/`totalCols` come from the sheet range, before any row is built.
function denseRows(ws, lim) {
  const ref = ws['!ref'];
  let totalRows = 0;
  let totalCols = 0;
  if (ref) {
    const range = XLSX.utils.decode_range(ref);
    totalRows = range.e.r - range.s.r + 1;
    totalCols = range.e.c - range.s.c + 1;
  }
  const data = Array.isArray(ws['!data']) ? ws['!data'] : null;
  const rows = [];
  if (data) {
    const n = Math.min(data.length, lim.scanRows);
    for (let r = 0; r < n; r++) {
      const row = data[r] || [];
      const cells = [];
      const width = Math.min(row.length, lim.maxColumns);
      for (let c = 0; c < width; c++) {
        const cell = row[c];
        let v = cell ? cell.v : null;
        if (typeof v === 'string' && v.length > lim.maxCellChars) v = v.slice(0, lim.maxCellChars);
        cells.push(v ?? null);
      }
      rows.push(cells);
    }
  }
  return { rows, totalRows: Math.max(totalRows, data ? data.length : 0), totalCols };
}

const isHeader = (row) => row.filter((c) => cellText(c)).length >= 2 && row.every((c) => c == null || c === '' || (typeof c === 'string' && !/\d/.test(c)));

// { text, rows, sheets, warnings, macro, truncated }
function readSheetBuffer(buf, name, opts = {}) {
  const lim = { ...LIMITS, ...opts };
  const base = path.basename(String(name || 'request.xlsx'));
  const { warnings, macro } = assertSheetLimits(buf, base, opts);
  const wb = XLSX.read(buf, { cellDates: true, dense: true, sheetRows: lim.scanRows });
  if (wb.SheetNames.length > lim.maxSheets) throw new Error(`${base} has ${wb.SheetNames.length} sheets, over the ${lim.maxSheets} safety limit`);
  const lines = [];
  let rows = 0;
  let truncated = false;
  let textChars = 0;
  const sheets = [];
  for (const sheetName of wb.SheetNames) {
    const { rows: scanned, totalRows, totalCols } = denseRows(wb.Sheets[sheetName], lim);
    if (totalCols > lim.maxColumns) warnings.push({ code: 'many-columns', severity: 'info', message: `Sheet “${sheetName}” has ${totalCols} columns; only the first ${lim.maxColumns} are read.` });
    const all = scanned.filter((r) => r.some((c) => cellText(c)));
    if (!all.length) continue;
    const head = isHeader(all[0]) ? all[0].map(cellText) : null;
    const body = head ? all.slice(1) : all;
    const unscanned = Math.max(0, totalRows - scanned.length);
    sheets.push({ name: sheetName, rows: body.length + unscanned });
    if (unscanned) truncated = true;
    for (const r of body) {
      if (rows >= lim.maxRows) { truncated = true; break; }
      const cells = r.map((c, i) => [head?.[i], cellText(c).slice(0, lim.maxCellChars)]).filter(([, v]) => v);
      if (!cells.length) continue;
      const line = `• ${cells.map(([h, v]) => (h ? `${h}: ${v}` : v)).join(' · ')}`;
      if (textChars + line.length > lim.maxTextChars) { truncated = true; break; }
      lines.push(line);
      textChars += line.length + 1;
      rows++;
    }
  }
  const more = sheets.reduce((n, s) => n + s.rows, 0) - rows;
  if (more > 0) truncated = true;
  return {
    text: lines.join('\n') + (more > 0 ? `\n\n(${more} more rows not read)` : ''),
    rows, sheets, name: base, warnings, macro, truncated,
  };
}

function readSheet(file, opts = {}) {
  const lim = { ...LIMITS, ...opts };
  const st = fs.statSync(file); // size first: never read an unbounded file into memory
  if (!st.isFile()) throw new Error(`${path.basename(String(file))} is not a file`);
  if (st.size > lim.maxBytes) throw new Error(`${path.basename(String(file))} is too large to read safely (${Math.ceil(st.size / 1048576)} MB, limit ${Math.floor(lim.maxBytes / 1048576)} MB)`);
  return readSheetBuffer(fs.readFileSync(file), path.basename(String(file)), opts);
}

module.exports = { readSheet, readSheetBuffer, isSheet, cellText, sheetWarnings, assertSheetLimits, parseZipDirectory, denseRows, LIMITS, MAX_ROWS };
