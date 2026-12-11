#!/usr/bin/env node
// Write (or verify) a SHA256SUMS.txt for release artifacts, the same format
// `sha256sum -c` understands, so anyone can check a download before installing:
//
//   node scripts/checksums.mjs dist            # hash every file in dist/
//   node scripts/checksums.mjs a.exe b.dmg     # hash the named files
//   node scripts/checksums.mjs --verify dist/SHA256SUMS.txt
//
// With a directory argument the sums file is written into that directory and
// lists bare file names; with file arguments it is written next to the first
// file. SHA256SUMS.txt itself is never included.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const SUMS = 'SHA256SUMS.txt';
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const args = process.argv.slice(2);
if (args[0] === '--verify') {
  const sumsPath = args[1] || SUMS;
  const dir = dirname(sumsPath);
  let failed = 0;
  for (const line of readFileSync(sumsPath, 'utf8').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (!m) continue;
    let actual = null;
    try { actual = sha256(join(dir, m[2])); } catch { /* missing file */ }
    const ok = actual === m[1];
    if (!ok) failed++;
    console.log(`${m[2]}: ${ok ? 'OK' : actual ? 'FAILED (checksum mismatch)' : 'FAILED (missing)'}`);
  }
  process.exit(failed ? 1 : 0);
}

if (!args.length) {
  console.error('Usage: node scripts/checksums.mjs <directory|file...> | --verify [SHA256SUMS.txt]');
  process.exit(2);
}

let files;
let outDir;
if (args.length === 1 && statSync(args[0]).isDirectory()) {
  outDir = args[0];
  files = readdirSync(outDir)
    .filter((name) => name !== SUMS && statSync(join(outDir, name)).isFile())
    .sort()
    .map((name) => join(outDir, name));
} else {
  files = args;
  outDir = dirname(args[0]);
}
if (!files.length) { console.error('No files to hash.'); process.exit(1); }

const lines = files.map((f) => `${sha256(f)}  ${basename(f)}`);
const out = join(outDir, SUMS);
writeFileSync(out, lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log(`Wrote ${out}`);
