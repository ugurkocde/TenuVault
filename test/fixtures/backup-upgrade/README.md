# Backup upgrade fixture

`app-state.bin` and the local blobs were written by `SecureStore`, `BackupKeys` and
`LocalBlobStore` from origin/main at `86e83d31`. The fixture uses a pass-through
cipher at the OS boundary so it can be opened on any OS without a real account's
credential store. All keys, tenant IDs and policy contents are synthetic.

The November 1 snapshot uses TVB1 and the older key. The November 2 snapshot
uses the 0.5.x default TVB2 and the current key. Both contain a manifest, an
ownership marker and two policies. `legacy-azure.bin` was written by the last
sealed Azure writer (`sealAzure` at `2faa1e62`) using the older key, the same
tenant, and the November 1 compliance policy's Azure blob URL in the test.
Azure writes on origin/main already used plain JSON.

The Windows packaged smoke run wraps the frozen state in Electron safeStorage
using the runner's DPAPI account and the synchronous method that released versions used,
as long as Electron has it. It copies the encrypted blobs unchanged, asks
the app to list and export both snapshots, compares every exported policy and
manifest with the original, and uses the same OS account to verify the stored
keyring after exit. The Linux smoke exercises the same payload comparisons.
Both platforms run the fixture tests, including the clean profile and recovery key imports.

Before each stable or nightly publication, `scripts/backup-continuity.mjs` also drives the
signed Windows and macOS apps through upgrades and restarts. Each app creates its own
encrypted backups with a synthetic tenant and all object types excluded. The original
DPAPI account or macOS Keychain stays in place. This lets the signed apps exercise their
own key storage without sharing a macOS Keychain item with the development fixture helper.
