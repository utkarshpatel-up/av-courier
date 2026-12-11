#!/usr/bin/env node
// Print the CHANGELOG.md section for a version, for the GitHub release body:
//   node scripts/release-notes.mjs 0.1.9     (defaults to package.json version)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = (process.argv[2] || JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version).replace(/^v/, '');
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const heading = new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\][^\\n]*$`, 'm');
const start = changelog.search(heading);
if (start === -1) {
  console.error(`CHANGELOG.md has no "## [${version}]" section`);
  process.exit(1);
}
const rest = changelog.slice(start);
const next = rest.slice(1).search(/^## \[/m);
const section = (next === -1 ? rest : rest.slice(0, next + 1)).trim();
console.log(section);
console.log('\n---\n');
console.log('Verify any download before installing: `sha256sum -c SHA256SUMS.txt`');
console.log('(on Windows: `Get-FileHash <file> -Algorithm SHA256` and compare).');
console.log('Upgrade the PC app and the Android companion together: the phone protocol');
console.log('is not yet version-negotiated. See README.md "Releases, updates and rollback".');
