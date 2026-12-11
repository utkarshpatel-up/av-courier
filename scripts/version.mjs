#!/usr/bin/env node
// Single source of truth for the AV Courier version: "version" in package.json.
//
//   node scripts/version.mjs check [vX.Y.Z]   verify every other copy agrees
//   node scripts/version.mjs sync             rewrite package-lock.json to match
//   node scripts/version.mjs set X.Y.Z        bump package.json + package-lock.json
//   node scripts/version.mjs print            print the version (for CI/scripts)
//
// The Android app does not carry its own copy: android/app/build.gradle.kts reads
// package.json at build time and derives versionName and versionCode from it
// (versionCode = major*10000 + minor*100 + patch, so minor/patch must stay < 100).
// CHANGELOG.md must have a "## [X.Y.Z]" heading for the current version; CI also
// passes the git tag to `check` so a tag can never disagree with the build.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const SEMVER = /^\d+\.\d+\.\d+$/;

function packageVersion() {
  const v = JSON.parse(read('package.json')).version;
  if (!SEMVER.test(v || '')) throw new Error(`package.json version "${v}" is not X.Y.Z`);
  const [, minor, patch] = v.split('.').map(Number);
  if (minor >= 100 || patch >= 100) {
    throw new Error(`version ${v}: minor and patch must stay below 100 (Android versionCode derivation)`);
  }
  return v;
}

export function versionCode(v) {
  const [major, minor, patch] = v.split('.').map(Number);
  return major * 10000 + minor * 100 + patch;
}

// Rewrite only the two top-level "version" fields of the lockfile (the root
// package entry), leaving every dependency entry byte-identical.
function syncLockfile(v) {
  const path = join(root, 'package-lock.json');
  let text = readFileSync(path, 'utf8');
  let replaced = 0;
  text = text.replace(/"version": "[^"]*"/g, (m) => (++replaced <= 2 ? `"version": "${v}"` : m));
  if (replaced < 2) throw new Error('package-lock.json: expected two top-level version fields');
  writeFileSync(path, text);
}

function check(tagArg) {
  const v = packageVersion();
  const problems = [];

  const lock = JSON.parse(read('package-lock.json'));
  if (lock.version !== v) problems.push(`package-lock.json version is ${lock.version}, package.json is ${v} (run: npm run version:sync)`);
  const lockRoot = lock.packages?.['']?.version;
  if (lockRoot !== v) problems.push(`package-lock.json packages[""].version is ${lockRoot}, package.json is ${v} (run: npm run version:sync)`);

  const gradle = read('android/app/build.gradle.kts');
  if (/versionName\s*=\s*"/.test(gradle) || /versionCode\s*=\s*\d/.test(gradle)) {
    problems.push('android/app/build.gradle.kts hard-codes versionName/versionCode; it must derive them from package.json');
  }
  if (!gradle.includes('package.json')) {
    problems.push('android/app/build.gradle.kts does not read package.json for its version');
  }

  let changelog = '';
  try { changelog = read('CHANGELOG.md'); } catch { problems.push('CHANGELOG.md is missing'); }
  if (changelog && !new RegExp(`^## \\[${v.replaceAll('.', '\\.')}\\]`, 'm').test(changelog)) {
    problems.push(`CHANGELOG.md has no "## [${v}]" heading for the current version`);
  }

  const tag = tagArg || process.env.AVC_RELEASE_TAG || '';
  if (tag && tag.replace(/^v/, '') !== v) {
    problems.push(`git tag ${tag} does not match package.json version ${v}`);
  }

  if (problems.length) {
    console.error(`Version check FAILED (package.json: ${v}, Android versionCode: ${versionCode(v)}):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`Version OK: ${v} (Android versionCode ${versionCode(v)}${tag ? `, tag ${tag}` : ''})`);
}

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'print':
    console.log(packageVersion());
    break;
  case 'check':
    check(arg);
    break;
  case 'sync': {
    const v = packageVersion();
    syncLockfile(v);
    console.log(`package-lock.json synced to ${v}. Android derives its version from package.json; nothing else to sync.`);
    check();
    break;
  }
  case 'set': {
    if (!SEMVER.test(arg || '')) { console.error('Usage: node scripts/version.mjs set X.Y.Z'); process.exit(2); }
    const path = join(root, 'package.json');
    const text = readFileSync(path, 'utf8').replace(/"version": "[^"]*"/, `"version": "${arg}"`);
    writeFileSync(path, text);
    syncLockfile(arg);
    console.log(`Version set to ${arg} (Android versionCode ${versionCode(arg)}).`);
    console.log(`Next: move the CHANGELOG.md "Unreleased" notes under a "## [${arg}]" heading, commit, then tag v${arg}.`);
    break;
  }
  default:
    console.error('Usage: node scripts/version.mjs check [vX.Y.Z] | sync | set X.Y.Z | print');
    process.exit(2);
}
