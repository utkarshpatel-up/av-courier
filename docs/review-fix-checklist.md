# Review fix checklist — branch `fix/all-review-issues`

Base `ef14160` (v0.1.8). Merged to `main` without GitHub workflow files (token lacks `workflow` scope). Node tests: 144/144 pass (was 55).
Android: 47 JUnit tests passed via manual kotlinc compile in the Android workstream;
Gradle/lint/assemble need a machine with JDK+SDK+network.

| # | Item | Status | Commit(s) |
|---|------|--------|-----------|
| 1 | Hash-checked skip-if-identical + truthful wording | Done | 25d6ab9, 86a4d84 |
| 2 | Duplicate destination detection | Done | 25d6ab9 |
| 3 | Verify-before-replace / rollback / crash recovery | Done | 25d6ab9 |
| 4 | Unique exclusive temp files | Done | 25d6ab9 |
| 5 | Queue preflight (API + New-copy UI) | Done | 25d6ab9, d8f8f23 |
| 6 | Phone opened/tap-to-send ≠ delivered; pending states + actions | Done | 10a4192, 0f7afd5, d8f8f23 |
| 7 | Duplicate phone sends: claim/lease, persistent dedupe id+attempt | Done | 10a4192, 0f7afd5, 994dad3 |
| 8 | Request/job lifecycle + completion outbox | Done | 10a4192 |
| 9 | Corrupt state quarantine/backups/flush (desktop+Android) | Done | 25d6ab9, 0f7afd5, 60b78af |
| 10 | Phone pending requests kept until explicit ack | Done | 0f7afd5, 86a4d84 |
| 11 | Intake recovery view restore/split/merge/dismiss | Done (restore text-only) | 6118f04, 86a4d84, d8f8f23 |
| 12 | Gmail UID cursor/backfill/serialize/reserve/dead-letter | Done | 6118f04, 86a4d84 |
| 13 | Pairing confirmation + host validation | Done | 0f7afd5 |
| 14 | Phone channel: argument schemas/audit done; HTTPS/pinned cert + token rotation NOT done (plaintext LAN HTTP, documented; hub phase) | Partial | 10a4192, 923533e |
| 15 | Spreadsheet hardening desktop+Android, macro warnings | Done (no worker process; preflight limits) | 6118f04, 0f7afd5 |
| 16 | Re-renders preserve input/selections/focus/scroll | Done | 5e6c5d0 |
| 17 | Dialog preservation + recipient validation | Done | 5e6c5d0 |
| 18 | Honest/actionable search, confidence, provenance, filters | Done | 5e6c5d0 |
| 19 | Catalogue import preview/rollback (mapping editor UI not built; API supports overrides) | Done* | 6118f04, 86a4d84, d8f8f23 |
| 20 | Triage + accessibility | Done | 5e6c5d0, d8f8f23 |
| 21 | Android signing | Personal-use decision: debug/self-signed APK; no store signing | 923533e |
| 22 | Reproducible local builds + checksums | Done; workflow files omitted from main | 923533e |
| 23 | Protocol v2 negotiation + host failover | Done | 0f7afd5, 994dad3 |
| + | Message sending hit-and-miss (WhatsApp confirmation, no ambiguous fallback, persistent idempotent outbox, retries) | Done | 10a4192 |
| + | Drive labels checklist + Find readable + screenshots | Done | 5e6c5d0, d8f8f23 |
| + | Sync identity/conflicts/validation/backfill/ambiguity UI | Done | 6118f04, 86a4d84 |
| + | Oracle hub | Approved: build from docs/oracle-sync-hub.md | 0308b00 |

## External blockers / user actions
- No signing certificates/keystore custody required for personal use (Windows unsigned; Android debug/self-signed).
- Gradle lockfile/verification metadata/wrapper checksum generation on JDK machine.
- Real-device Android upgrade test with same-key APK.
- Checklist completion template still says "copied and verified" without per-item totals.
