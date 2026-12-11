# AV Courier

Copy · Find · Tell. A TeraCopy-style copy queue that also catches data requests
from WhatsApp and Gmail, looks them up in the drive/tape catalogue, and tells
each person on the channel they asked on when their copy is ready.

## Pages

| Page | |
|---|---|
| **Copy Queue** | Jobs run one after another, one file at a time, MD5-verified. Pause/resume, skip file, cancel, hold, reorder, retry failed. **+ Files** adds to a job even while it runs; ✕ on a file removes it. Drop files on the window (or on a job to add to it), or Explorer → Send to → AV Courier. Each finished job writes a CSV report. The queue survives a restart. |
| **Requests** | Everything that looks like a data request, from WhatsApp, Gmail, or pasted by hand (text or a screenshot, Ctrl+V). Each is read for drive/tape numbers, dates and keywords and matched against the catalogue straight away. Reply with the location, reply "not found", or **Copy selected…** to queue the copy with the requester already set to be told. Unanswered requests remind you every hour. |
| **Find Data** | Search the imported Excel catalogue: `HDD 123`, `lto 45`, `janmashtami ahmedabad 16 aug`. Drive/tape numbers match however they are written (HDD-0123 = drive 123 = hdd no 123). |
| **Channels** | WhatsApp Web (linked by QR inside the app), Gmail (App Password; replies stay in the thread), optional Claude API key for loosely written requests and pictures. |
| **Settings** | Conflict rule, verify, buffer, message templates, auto-send, reminder time, Send to menu., phone remote. |

## Catalogue
Export the archive database to Excel every quarter or half-year and **Find Data →
Import catalogue**. Columns are detected from their headers (Drive, Tape, Event/Title,
Date, Place, Folder/Path); every column is searched either way. If the path column
points at a connected drive, **Copy selected…** fills in the source for you.

## Run
Needs Node.js 20 or newer and npm 10 or newer (`engines` in `package.json`).
Install with `npm ci`, not `npm install`: it installs exactly what
`package-lock.json` pins, so every machine and CI build the same tree. Only use
`npm install <pkg>` when deliberately changing a dependency, and commit the
updated lockfile with it.
```
npm ci
npm start
npm test
npm run version:check   # package.json / lockfile / CHANGELOG / Android agree
npm run dist:win        # Windows installer + portable .zip into dist/
npm run dist:mac        # macOS .dmg + .zip into dist/ — on a Mac only
npm run checksums       # dist/SHA256SUMS.txt for whatever is in dist/
```
Settings, queue, requests, reports and encrypted passwords live in
`%APPDATA%\AV Courier` (Settings → Open data folder); on a Mac in
`~/Library/Application Support/AV Courier`.

**macOS build.** A `.dmg` can only be made on a Mac. There, with Node.js 20+ and the Xcode
command-line tools (`xcode-select --install`), run `bash scripts/build-mac.sh` (this Mac's chip),
or add `universal` / `arm64` / `x64`. It installs the packages with `npm ci`, runs the tests and
writes `dist/AV-Courier-<version>-mac-<arch>.dmg` (plus a `.zip` and `SHA256SUMS.txt`). Unless a
Developer ID certificate is supplied through the environment (see "Releases, updates and
rollback"), the app is not signed with an Apple Developer ID (only "ad hoc", which Apple silicon
needs), so open it the first time with right-click → Open; if macOS says it is damaged, run
`xattr -dr com.apple.quarantine "/Applications/AV Courier.app"`.
On a Mac, "Send to" and drive/tape names are Windows-only; drives appear under `/Volumes`.

## Sign in with Google (instead of an App Password)
Work Google accounts (Google Workspace) often do not allow App Passwords. Then use **Channels → Gmail →
Log in with: Sign in with Google**. It needs an OAuth client, made once in your organisation's Google Cloud
(about 10 minutes; if your account may not create projects, ask IT to do steps 1–5):

1. Open **console.cloud.google.com** signed in with the work account (e.g. you@dadabhagwan.org) and create a
   project, e.g. *AV Courier*.
2. **APIs & Services → Library** → enable **Gmail API**.
3. **Google Auth Platform → Branding**: app name *AV Courier*, your email as support and developer contact.
4. **Audience**: choose **Internal**. Only accounts of your organisation can then use it, and Google does not
   need to review it.
5. **Data Access → Add or remove scopes** → add `https://mail.google.com/` → Save.
6. **Clients → Create client** → type **Desktop app**, name *AV Courier* → copy the **Client ID** and
   **Client secret**.
7. In AV Courier → **Channels → Gmail**: choose *Sign in with Google*, paste the ID and secret, press
   **Sign in with Google**, and allow access on Google's page in the browser. The Gmail address fills itself in.

The app keeps only the lasting sign-in token, encrypted with the Windows account; it never sees the password.
Mail checks, replies and the Gmail sync between computers all use it. Withdraw it any time with **Sign out**, or
in your Google Account → Security → *Third-party connections*. Each computer signs in once with the same client.
The code is `electron/google-auth.js`.

## More than one computer
Run AV Courier on, say, the office PC and a MacBook. On each, **Settings → Other computers**: name the
computer, leave **Through** on *the Gmail account*, and turn on **Share request status**. That is all: it uses
the Gmail address and App Password already saved on the Channels page (the same account on every computer).
A request you reply to, copy, mark not found or close on one computer then shows as done on the others within
about a minute, with a line such as “Replied on whatsapp: … — on Office PC” in its history. A computer that was
off catches up when it starts; one that is offline writes its updates once it is back.

The updates are kept as small notes in a Gmail label, **AV Courier sync**: saved straight into the label over
IMAP, already read, never in the inbox, and never sent to anyone. Each computer only adds its own notes, and moves
its notes older than a month to the bin, so it stays at a few KB. Instead of Gmail you can choose *a shared folder*
that every computer syncs (Google Drive for desktop, OneDrive, a network share).

Emails are matched by their Message-ID; WhatsApp messages by chat, opening words and time (within 20 minutes),
because each computer catches them separately. Only request status is shared: the copy queue, drives, tapes and
catalogue stay with their own computer. Keep **Send the “ready” message automatically** on for one computer only.
The code is `electron/sync.js`.

## Pictures (screenshots, photos of a monitor)

The words in a request's pictures are read on this computer with Tesseract: offline, free, in
English, Gujarati and Hindi (Gujarati less reliably). On the phone the split is different —
Tesseract reads Gujarati and English, Google ML Kit reads Hindi — so the same picture can read
slightly differently on the two (see `android/README.md`). They go through the same pattern reader as
typed text, and are shown under **Words read from the picture** on the request. It reads letters
only: a poster with a picture and a styled title needs the optional Claude key. Photos of a
monitor read best taken straight on, close, sharp and without glare.

## Phone (Android companion)
The Android app in `android/` catches requests from the phone's own WhatsApp and Gmail notifications, hands
them to this PC, and lets you reply, queue copies, pause/resume and start tapes from the phone. Turn it on
in **Settings → Phone** and pair with the one-time code or QR. When WhatsApp Web here is not linked or a send
fails, "data is ready" messages are handed to the paired phone to send; the Activity log says which route
was used. Build and install steps, and the limits (muted chats, "📷 Photo", sideloaded APK), are in
`android/README.md`.

> **⚠️ The phone channel is plaintext HTTP — treat the pairing token like a password.**
> The server (`electron/remote.js`) only answers paired phones and only from private/LAN,
> link-local or Tailscale addresses, but the traffic itself is **not encrypted**: anyone who can
> observe the network (a compromised router, a shared/public Wi-Fi, another device sniffing the
> LAN) can read requests and replies and can capture the per-phone token, which is powerful — it
> can queue copies, change requests, approve checklists and send replies as you. Therefore:
>
> - Pair and use the phone only on a network you trust (office/home Wi-Fi). **Never** port-forward
>   port 8765, never expose it through a tunnel/reverse proxy, and do not pair on public Wi-Fi.
> - Away from the office, use **Tailscale** (the PC's `100.x` address is accepted) with a stable
>   Tailscale hostname/IP, so the traffic rides Tailscale's encrypted tunnel instead of the open
>   LAN. Tailscale encrypts the path; the app itself still speaks HTTP inside it.
> - Only scan/type a pairing code you just generated on your own PC screen. A pairing link
>   (`avcourier://pair?…`) from anyone else would point the phone at their machine.
> - If a phone is lost or a token may have leaked, **Unpair** it on the PC (Settings → Phone)
>   immediately; that withdraws its key. Re-pair to issue a fresh one.
>
> Encrypting this channel (HTTPS with a pinned certificate) is a known, planned fix — until it
> lands, the network you run it on is the security boundary.
>
> **Protocol versions are not negotiated yet.** The phone and PC do not check each other's
> protocol/app version, and ordinary phone calls do not fail over through every stored PC address
> when the PC's IP changes. Upgrade the PC app and the Android companion **together**, keep the
> PC on a fixed LAN IP or a stable Tailscale address, and re-pair if the phone can no longer
> reach the PC after an address change.

## WhatsApp notes
WhatsApp Web runs in a hidden window of the app. Turn **Watch WhatsApp** on, click
**Open WhatsApp window** and scan the QR code once. Messages are picked up from
WhatsApp's notifications (muted chats raise none) and from unread chats. Pictures:
open the chat in that window and press **From open WhatsApp chat**. Sending types
into the chat found by its exact name. WhatsApp changes its page now and then; all
selectors are in `electron/whatsapp.js`.

## Releases, updates and rollback

Desktop and Android ship together with **one version number**. `package.json`
is the single source of truth: the Android `versionName`/`versionCode` are
derived from it at build time (`versionCode = major*10000 + minor*100 +
patch`, so the first derived code, 108 for 0.1.8, is safely above the old
hand-set 7), and `node scripts/version.mjs check` fails if
`package-lock.json`, `CHANGELOG.md` or a release tag disagrees.

**Cutting a release**

1. `node scripts/version.mjs set X.Y.Z` (updates `package.json` + lockfile).
2. Move the `CHANGELOG.md` "Unreleased" notes under a `## [X.Y.Z]` heading.
3. Commit, then `git tag vX.Y.Z && git push origin vX.Y.Z`.
4. `.github/workflows/release.yml` re-runs the full CI (Node tests on Windows
   and macOS, Android unit tests/lint/builds, dependency audit, version
   check), builds the Windows installer + portable zip, the macOS dmg + zip
   and the Android APK, writes `SHA256SUMS.txt` over all of them, and
   publishes a GitHub release with the changelog section as its notes.
   Every push/PR also runs `.github/workflows/ci.yml` with the same checks
   plus packaged artifacts (unsigned) for inspection.

**Signing (all optional, all via secrets — never commit a key)**

| Artifact | GitHub Actions secrets | Without them |
|---|---|---|
| Android APK | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` | Unsigned APK, named `…-Android-unsigned.apk`; cannot upgrade an installed build |
| Windows | `WINDOWS_CSC_LINK` (base64 `.pfx` or URL), `WINDOWS_CSC_KEY_PASSWORD` | Unsigned; SmartScreen warns on first run |
| macOS | `MAC_CSC_LINK` (base64 Developer ID `.p12`), `MAC_CSC_KEY_PASSWORD`, plus `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` to notarize | Ad-hoc signed only; right-click → Open on first launch |

Locally the same values are read from the environment (`CSC_LINK`,
`CSC_KEY_PASSWORD`, `APPLE_*` for desktop; `AVC_ANDROID_KEYSTORE`,
`AVC_ANDROID_KEYSTORE_PASSWORD`, `AVC_ANDROID_KEY_ALIAS`,
`AVC_ANDROID_KEY_PASSWORD` or a git-ignored `android/keystore.properties` for
Android). See `android/README.md` for creating the one permanent Android
keystore and backing it up — losing it means every phone must uninstall
(losing its data) to accept a differently-signed build.

**Updates.** There is no auto-updater wired into the app yet: updating means
downloading the new release and installing it over the old one. The build is
prepared for it (`build.publish` points at this repo's GitHub releases and
the macOS `.zip` + `latest*.yml` metadata are produced), but until
`electron-updater` is added to the app itself, do not promise users automatic
updates. Always upgrade the PC and the phone together (the phone protocol is
not version-negotiated yet).

**Verify before installing.** Every release carries `SHA256SUMS.txt`:
`sha256sum -c SHA256SUMS.txt` on macOS/Linux, or on Windows
`Get-FileHash <file> -Algorithm SHA256` and compare. Only install artifacts
from this repo's releases (or your own build) whose checksum matches.

**Rollback.** Keep the previous release's installer/APK. Desktop: install the
older version over the newer one (settings/queue/requests live outside the
app folder and survive), or delete the app and reinstall the old build.
Android: Android refuses to install an older `versionCode` over a newer one,
so a phone rollback means uninstall + install the old APK, which **loses the
phone app's data** (its inbox and pairing) — re-pair afterwards. If a release
is bad, also mark/delete it on GitHub so nobody else downloads it, and ship a
fixed higher version rather than re-tagging the same number.

**Dependency reproducibility.** `npm ci` + the committed lockfile for Node;
exact versions in the Gradle build files; Dependabot PRs for npm/Gradle/
Actions (review major bumps by hand; the vendored `vendor/xlsx-*.tgz` is
updated manually). Gradle dependency locking/verification are hooked but not
yet enforced: generate `android/app/gradle.lockfile`
(`./gradlew :app:dependencies --write-locks -PavcLockDependencies=true`) and
`gradle/verification-metadata.xml`
(`./gradlew --write-verification-metadata sha256`) on a machine with the SDK,
commit both, then make locking unconditional. Likewise pin
`distributionSha256Sum` in `gradle-wrapper.properties` (see the TODO there).
CI already validates the Gradle wrapper and fails on critical production
`npm audit` findings (full report uploaded as an artifact; tighten the gate
to `--audit-level=high` once it is clean).

## Backup

Back up these, separately from the app itself:

- **Desktop data folder** — `%APPDATA%\AV Courier` on Windows,
  `~/Library/Application Support/AV Courier` on a Mac (Settings → Open data
  folder): settings, queue, requests, history, reports, catalogue, and the
  encrypted passwords/tokens. Copy it while the app is closed. Encrypted
  secrets are tied to the OS user account, so on a new PC/account expect to
  re-enter the Gmail App Password / Claude key and re-pair phones.
- **Android signing keystore** (+ its passwords in a password manager): one
  permanent key, backed up outside this repo, ideally in two places. This is
  the single most important backup; see `android/README.md`.
- **Desktop signing certificates** (`.pfx`/`.p12`) if/when they exist, same
  treatment.
- The catalogue spreadsheet source, if it is not already kept elsewhere.

The phone app's own data (inbox, pairing) is not backed up by Android
(`allowBackup` is off) and does not survive uninstall — requests already
handed to the PC are safe there; un-handed-over phone requests are not.

## Privacy

- Request text, pictures and catalogue data stay on the PC/phone except where
  a channel you configured carries them: WhatsApp Web and Gmail are the
  services you already use; cross-computer sync writes small status notes
  into a Gmail label (**AV Courier sync**) or a shared folder you chose.
- The optional Claude API key sends the request text/picture it is asked to
  read to Anthropic. Leave it unset to keep everything local; OCR
  (Tesseract/ML Kit) is on-device either way.
- The Android companion needs notification access and reads WhatsApp/Gmail
  notifications on the phone; it hands matching requests to the paired PC
  over the local network (plaintext HTTP — see the warning under "Phone").
- Passwords, tokens and phone keys are stored encrypted with the OS account
  (Windows/macOS) or Android Keystore. Never paste them into issues, logs or
  this repo; `.gitignore` blocks keystores/certs/`.env` files, but check
  `git status` before committing anyway.

## Troubleshooting

- **Phone cannot reach the PC.** Same trusted Wi-Fi (or Tailscale up on both)?
  Phone remote on in Settings → Phone? Windows firewall allowed AV Courier on
  *Private* networks (port 8765)? PC IP changed — set a fixed LAN IP / stable
  Tailscale address and re-pair. Guest Wi-Fi and AP/client isolation block
  phone↔PC traffic even on the "same" network.
- **Pairing code rejected.** Codes are single-use and last 10 minutes;
  generate a fresh one on the PC and scan/type that. Only ever pair with a
  code from your own PC screen.
- **"App not installed" / `INSTALL_FAILED_UPDATE_INCOMPATIBLE` on Android.**
  The new APK is signed with a different key than the installed one (debug vs
  release vs unsigned). Install a build signed with the same key, or
  uninstall first — knowing that loses the phone app's data. This is why
  releases must use the one permanent keystore.
- **Windows SmartScreen / macOS Gatekeeper warnings.** Expected for unsigned
  builds; verify the SHA-256 first, then "More info → Run anyway" (Windows)
  or right-click → Open (macOS). Signed/notarized releases remove this.
- **Requests stopped arriving from the phone.** Muted chats raise no
  notification; notification access may have been revoked by an OS update;
  set the app's battery use to *Unrestricted* on Xiaomi/Oppo/Vivo/Samsung.
- **Version check fails in CI.** `package.json`, `package-lock.json` and
  `CHANGELOG.md` disagree, or the tag does not match: run
  `npm run version:check` locally and fix what it names
  (`npm run version:sync` repairs the lockfile).
- **`npm ci` fails after pulling.** Your Node/npm is older than `engines`
  (Node 20+, npm 10+), or `node_modules` is stale: delete it and re-run
  `npm ci`. Do not "fix" it with `npm install`, which rewrites the lockfile.
