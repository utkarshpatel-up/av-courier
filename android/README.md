# AV Courier for Android

The phone companion to the AV Courier desktop app. It:

1. **Catches data requests on the phone.** It reads WhatsApp, WhatsApp Business and Gmail notifications
   (sender or chat, message, time) and decides whether each one is a data request with the same rules as
   the desktop app (`Heuristic.kt` is a port of `heuristic()` in `electron/extract.js`). Gujarati/Hindi wording
   such as “joie che”, “mokalo”, “bhejo” and “chahiye” is understood, and bank, bill and promo messages are ignored.
2. **Hands each request to the PC** when it is reachable, so it lands in the PC's Requests inbox. When the PC
   is off, requests stay in the phone's own inbox, which reminds you of unanswered ones (every 60 min by default),
   and they are handed over once the PC is back.
3. **Replies from the phone.** When the PC is off, or WhatsApp Web on the PC is not linked or fails, the
   “data is ready” and “here is where it is” messages go out through the phone's WhatsApp:
   - with the notification's own **Reply** action for that chat (sent at once, nothing to tap), or
   - if there is none, WhatsApp opens with the text filled in (the `wa.me` link when the phone number is
     known, otherwise WhatsApp's chat picker) and you tap **Send**. When the app is in the background, Android
     only allows this from a notification: tap **Tap to send to …**. The text is also copied.
4. **Controls the PC.** Open requests with their catalogue matches, replying, **Copy selected to…** (added
   to the PC's queue with the requester set to be told), queue progress, **Pause / Resume / Skip file**,
   **Tape ready — start** for held copies and **Tape ready — scan** for LTO tapes. Both always ask
   “is the drive light steady?” first.

## Scan a picture

Find tab → **Scan a picture**: take a photo (of a monitor, a poster, a list) or pick a screenshot,
or share a picture to AV Courier from WhatsApp or Gallery. Two offline readers split the work on
the phone: **Tesseract** reads Gujarati and English (the same engine and language files as the PC;
`assets/tessdata`), and **Google ML Kit** reads Hindi (its Devanagari recognizer; it also reads
English). Correct any misread words, then **Search catalogue** or **Add as request** (with the
WhatsApp chat name of who asked, so replies reach them). The PC reads pictures with Tesseract
alone (English, Gujarati and Hindi), so the same picture can read slightly differently there.

## Known limits

- **Muted chats raise no notification**, so the app cannot see them. Unmute chats that send requests.
- **Photos usually come through only as “📷 Photo”.** Ask for the details in words, or open the chat in
  the PC's WhatsApp window and use *From open WhatsApp chat*.
- **The APK is sideloaded**, not installed from the Play Store (steps below). Only install an APK
  from this repo's GitHub releases (check its SHA-256 against `SHA256SUMS.txt`) or your own build.
- **The PC link is plaintext HTTP** (see "Pair with the PC"): trusted LAN or Tailscale only,
  never a port-forward or public Wi-Fi.
- **Phone and PC versions are not negotiated.** Upgrade both together; a much older phone app
  against a newer PC (or vice versa) can fail in confusing ways instead of saying "please update".
- Reply actions live in memory. After the phone restarts or the app is killed, a chat needs one new
  message before replies can be sent without a tap. Until then the chat opens with the text filled in.
- Gmail notifications carry the sender's name but not the address. Replies to an email caught only on the
  phone open Gmail with the text filled in, and you pick the person. Emails the PC caught itself are answered by the PC.
- Some phones (Xiaomi, Oppo, Vivo, Samsung) stop background apps. Set AV Courier's battery use to
  *Unrestricted* so it keeps catching requests and stays linked to the PC.

## Build the APK

Built and tested on this PC with Android Studio's own Java (25) and SDK, Gradle 9.8.2 and the
Android Gradle plugin 9.4.1, which compiles the Kotlin itself (Kotlin 2.4.21). CI uses JDK 25
(Temurin) and SDK platform 36. The version is **not** set here: `app/build.gradle.kts` reads
`../package.json` and derives `versionName` and
`versionCode = major*10000 + minor*100 + patch` (0.1.8 → 108, above the old hand-set 7), so the
phone and PC always carry the same version. Bump it with
`node scripts/version.mjs set X.Y.Z` from the repo root.

**Android Studio:** *File → Open* → this `android` folder → *Build → Build App Bundle(s) / APK(s) → Build APK(s)*.

**Command line** (Git Bash, from this folder):
```
export JAVA_HOME="/c/Program Files/Android/Android Studio/jbr"
./gradlew assembleDebug
./gradlew testDebugUnitTest
./gradlew lintDebug lintRelease
```
The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. `local.properties` (not shared) points at the SDK in
`%LOCALAPPDATA%\Android\Sdk`; Android Studio writes it for you when it opens the project.

`HeuristicTest` mirrors the desktop tests *Gujarati and Hindi requests are recognised* and *bank, bill and
promo messages are not data requests*, plus a table of results printed by the JS version. If
`electron/extract.js` changes, regenerate that table.

## Signed release build (do this once, properly)

A debug APK is signed with the build machine's debug key: a debug APK from another machine, or a
release APK, **cannot upgrade** an installed build signed with a different key. Android then
refuses the install, and the only way through is uninstalling — which loses the phone inbox and
pairing. So releases use **one permanent keystore**, created once and backed up outside this repo:

```
keytool -genkeypair -v -keystore av-courier-release.jks -alias av-courier \
  -keyalg RSA -keysize 4096 -validity 9125
```

- Store `av-courier-release.jks` and its passwords in a password manager and one more offline
  place. **Never commit the keystore or passwords** (`.gitignore` blocks `*.jks`/`*.keystore`/
  `keystore.properties`, but check `git status` anyway). Losing this key means every phone must
  uninstall to accept future builds.
- Local release build: either set environment variables
  `AVC_ANDROID_KEYSTORE` (path), `AVC_ANDROID_KEYSTORE_PASSWORD`, `AVC_ANDROID_KEY_ALIAS`,
  `AVC_ANDROID_KEY_PASSWORD`, or create git-ignored `android/keystore.properties`:
  ```
  keystore=C:/path/outside/the/repo/av-courier-release.jks
  keystorePassword=…
  keyAlias=av-courier
  keyPassword=…
  ```
  Then `./gradlew assembleRelease` writes a signed
  `app/build/outputs/apk/release/app-release.apk`. Verify with
  `apksigner verify --verbose app-release.apk` (in the SDK `build-tools` folder).
- CI/release builds get the same values from GitHub Actions secrets
  (`ANDROID_KEYSTORE_BASE64` is the base64 of the `.jks` file, plus
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`); see
  `.github/workflows/release.yml`.
- **Unsigned fallback:** with none of the four values set, `assembleRelease` still succeeds but
  prints a warning and produces `app-release-unsigned.apk`. That is only for quick tests — it
  cannot upgrade any installed build. With only *some* values set the build fails on purpose, so
  a typo can never silently ship an unsigned release.
- Before calling a release done, install the signed APK **over** the previous signed build on a
  real phone and confirm the inbox/pairing survive (upgrade test), and check the version shown
  in the app matches the PC.

## Install on the phone (sideload)

1. Copy the APK to the phone (USB, Quick Share, or Google Drive) and open it. Prefer the signed
   release APK from the GitHub release; verify its SHA-256 against the release `SHA256SUMS.txt`.
2. Allow *Install unknown apps* for the app you opened it with when Android asks.
3. Open **AV Courier** → allow notifications → **Open notification access** → turn AV Courier on.

Upgrading: install the newer signed APK over the old one (same key, higher `versionCode`) and
data/pairing are kept. Downgrading is refused by Android; a rollback means uninstall + install
the old APK, losing phone data — see "Releases, updates and rollback" in the top-level README.

## Pair with the PC

1. On the PC: **AV Courier → Settings → Phone** → turn **Phone remote on** → **Pair a phone…**
   A QR code and a 6-digit code appear (valid once, for 10 minutes).
2. On the phone (same trusted Wi-Fi, or Tailscale): **PC** tab → **Scan pairing code**, or **Type the code** with the PC address shown.
3. Allow AV Courier through the Windows firewall on *Private* networks when Windows asks (port 8765 by default).

The phone gets its own key, kept encrypted on both sides (Android Keystore / Windows account). The PC
answers only paired phones and only from private/LAN, link-local or Tailscale addresses. **Unpair** on either side withdraws the key.

> **⚠️ Plaintext HTTP warning.** The phone↔PC traffic itself is **not encrypted** and the phone's
> key is powerful (queue copies, change requests, approve checklists, send replies). Anyone able
> to observe the network could read it and capture the key. Pair and use it only on a trusted
> office/home network, or over **Tailscale** (use the PC's `100.x` address/hostname so traffic
> rides Tailscale's encrypted tunnel). Never port-forward the PC port, never pair on public
> Wi-Fi, and only scan a pairing code shown on your own PC — a pairing link from someone else
> would point the phone at their machine. If the phone is lost, Unpair it on the PC at once.

If the PC's IP address changes, the phone may keep trying the old address (ordinary calls do not
yet fail over through every stored address): give the PC a fixed LAN IP or a stable Tailscale
address, and re-pair if the link does not come back. Upgrade the phone app and PC app together —
protocol versions are not negotiated yet.

## Privacy

Notification access lets the app read WhatsApp/Gmail notifications on this phone; matching
requests are handed to the paired PC over the local network, and replies go out through the
phone's WhatsApp/Gmail. Picture reading (Tesseract/ML Kit) is on-device and offline. The pairing
key is stored encrypted with the Android Keystore; Android backup of the app's data is off, so
uninstalling loses its inbox and pairing.

## Troubleshooting

- **`INSTALL_FAILED_UPDATE_INCOMPATIBLE` / "App not installed":** different signing key than the
  installed build (debug vs release vs unsigned). Install a same-key build, or uninstall first
  (loses phone data). See "Signed release build".
- **Cannot reach the PC:** same trusted Wi-Fi (guest Wi-Fi/client isolation blocks it)? Tailscale
  up on both? Phone remote on, firewall allowed on *Private*, PC IP unchanged? Re-pair after an
  address change.
- **Requests not caught:** muted chats raise no notification; check notification access is still
  on after OS updates; set battery use to *Unrestricted* (Xiaomi/Oppo/Vivo/Samsung).
- **Replies open WhatsApp instead of sending:** the chat's notification Reply action is gone
  (restart/app killed); one new message in that chat restores it. Tap **Send** meanwhile.
- **Gradle version complaint:** the app version comes from `../package.json`; do not edit
  `versionName`/`versionCode` in `app/build.gradle.kts` — `scripts/version.mjs check` rejects that.

## How the pieces fit

| File | |
|---|---|
| `CatchService.kt` | Notification listener: reads WhatsApp/Gmail notifications and keeps each chat's reply action. |
| `NotificationParser.kt` | Turns a notification into messages (MessagingStyle, group chats, Gmail subject + snippet). |
| `Heuristic.kt` | Is it a data request? Port of `electron/extract.js` and the `ids()`/`dates()` helpers. |
| `Inbox.kt` | The phone's inbox, joining a chat's messages within 10 minutes like the PC does. |
| `PcLink.kt` | Pairing, calls on the PC's `api`, and the event stream (queue, requests, messages to send). |
| `Sender.kt` | Sends from the phone: reply action, or the chat opened with the text filled in. |
| `ReminderWorker.kt` | Every 15 min: reconnect, hand over requests, remind about unanswered ones. |
| `MainActivity.kt` / `RequestActivity.kt` | The screens. |

On the PC the other half is `electron/remote.js`, plus the phone channel in `electron/notifier.js`.
