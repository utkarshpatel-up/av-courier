# Changelog

All notable changes to AV Courier (desktop and Android companion, released
together with the same version number) are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

The version in `package.json` is the single source of truth: the Android
`versionName`/`versionCode` are derived from it at build time
(`versionCode = major*10000 + minor*100 + patch`), and
`node scripts/version.mjs check` fails if `package-lock.json`, this file, or a
release tag disagrees. To cut a release, see "Releases, updates and rollback"
in `README.md`.

## [Unreleased]

### Added

- CI (`.github/workflows/ci.yml`): Node tests on Windows and macOS, Android
  unit tests/lint/debug+release builds, dependency audit, version-consistency
  check, packaged desktop artifacts with SHA-256 checksums.
- Tagged releases (`.github/workflows/release.yml`): pushing a `vX.Y.Z` tag
  builds the Windows, macOS and Android artifacts, writes `SHA256SUMS.txt`,
  and publishes a GitHub release with the matching changelog section.
- Android release signing from environment variables / CI secrets
  (`AVC_ANDROID_KEYSTORE`, `AVC_ANDROID_KEYSTORE_PASSWORD`,
  `AVC_ANDROID_KEY_ALIAS`, `AVC_ANDROID_KEY_PASSWORD`) or a git-ignored
  `android/keystore.properties`. With no keystore configured the release build
  still succeeds but is unsigned and says so loudly; see `android/README.md`.
- Desktop signing/notarization hooks via environment (`CSC_LINK`,
  `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
  `APPLE_TEAM_ID`) and GitHub publish metadata for a future auto-updater.
  Updates are still manual; see `README.md`.
- `scripts/version.mjs` (check/sync/set/print), `scripts/checksums.mjs`
  (write/verify `SHA256SUMS.txt`), `scripts/release-notes.mjs`.
- Dependabot for npm, Gradle and GitHub Actions.

### Changed

- `package.json` declares `engines` (Node >= 20, npm >= 10); install with
  `npm ci` so the lockfile is honoured exactly.
- macOS builds now also produce a `.zip` next to the `.dmg` (needed by
  Electron auto-update when it is wired up).

### Fixed

- `package-lock.json` still said 0.1.7 while `package.json` said 0.1.8.
- Documentation: Android picture reading is Tesseract (Gujarati + English)
  plus ML Kit (Hindi), not ML Kit alone; the phone channel is plaintext HTTP
  and must stay on a trusted LAN/Tailscale — see the warnings in both READMEs.

## [0.1.8]

Baseline entry: the version current when this changelog was introduced
(11 Dec 2026). Earlier history is in the git log. Highlights of the app at
this version: verified copy queue, WhatsApp/Gmail/manual request intake,
catalogue matching, checklist drafting, tape handling, Android companion
(notification catching, replies, PC control), cross-computer sync through
Gmail, history and diagnostics.
