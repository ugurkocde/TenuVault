# macOS App Backup lab results, 23 December 2026

## Initial read-only checks

Microsoft Graph beta returned Win32, macOS PKG and macOS DMG apps in the same
filtered inventory. For individual apps, a projection with casts to sibling types
failed with HTTP 400. Fetching the app by ID returned the settings needed for
bundle detection and restore review. The observations used an app-only lab
connection. Desktop delegated access still needs an end-to-end check.

Lokka matched the Mac mini's serial number to one managed device in the lab
tenant. Intune reported it as managed and compliant, enrolled on 10 December
2026 and last synced at 13:52:11 UTC on 23 December 2026 at the time of the
check. The local enrollment status was user approved.

IntuneBrewCompanion.pkg had Required assignments to all devices and all
licensed users, with no assignment filters. The app in /Applications had
the expected bundle ID and version 1.0. Intune's Ignore app version setting
was enabled, so the existing bundle meets the detection rule. A sync need
not trigger a fresh download. All ten 010 Editor entries in the macOS
inventory reported isAssigned=false. No assignments were changed.

The Windows helper requests content authorization for the selected version
and the desktop downloads the payload itself. It does not watch an install
directory. These Mac checks did not observe a fresh agent installation and
cannot establish whether it makes an original installer available for backup.

| Sample | App size | Committed file size | Encrypted file size |
| --- | ---: | ---: | ---: |
| PKG | 853088 | 853038 | 853088 |
| DMG | 35541520 | 35541457 | 35541520 |

The app size matched the encrypted size for both samples. Capture must check the
plaintext size against the committed file. Graph file metadata alone supplies
neither the installer payload nor authorization to retrieve it.

Lokka MCP used the app-only lab connection to read each committed version and
its individual file record. Both files reported `commitFileSuccess` and included
a manifest and an `azureStorageUri`. The PKG upload URI expired on 31 May 2025
and the DMG upload URI expired on 18 February 2026. Neither URI was used or
renewed. Microsoft documents [mobileAppContentFile](https://learn.microsoft.com/graph/api/resources/intune-apps-mobileappcontentfile?view=graph-rest-beta)
as a metadata resource. Its `renewUpload` action renews upload access. There is
no documented installer download action on this resource.

The earlier device test received an authorization refusal. A separate attempt
prompted for local administrator access to the System keychain and failed during
TLS. Neither result proves which credential is required or whether a standalone
helper can retrieve content. These initial checks did not download an installer
or perform a live restore.
Do not grant the test binary persistent keychain access.

## Mac helper checks

The main-process helper uses the macOS profiles and codesign utilities. On the
arm64 Mac running macOS 27.2.1 the check reported MDM enrollment and a valid
Microsoft signature on the Intune agent. It did not open the System keychain.
Neither check confirms the tenant. Both PKG and DMG metadata responses fetched
through Lokka passed the helper's file checks when replayed locally.

The capture tests built a flat PKG with pkgbuild and a compressed UDIF image
with hdiutil. Both contained only a test text file. With the actual local
device checks enabled, both installers survived simulated delivery, encrypted
storage and byte-for-byte export. After deleting the original and exported
files, the tests reopened each encrypted backup and restored it to simulated
source and destination tenants. Each restore published one unassigned app
with the expected type and bundle ID. The decrypted upload matched the
original bytes. Retrying performed only reads and returned the same app.
The policy response, file service, operator authorization and Graph requests
in this automated test were simulated. No live app was created, installed
or assigned.

To repeat on an enrolled test Mac, run
`TV_TEST_ENROLLED_MAC=1 node_modules/.bin/vitest run test/app-backup-capture.test.ts -t "macOS capture helper"`.
Without that variable the automated tests simulate enrollment as well.

## Live Required PKG deployment on the Mac mini

Lokka MCP verified a single Entra device for the managed Mac and a temporary
security group with only that device as a direct member. The lab used a new
text-only app bundle with no executable, plus a test-only package postinstall
script. TenuVault's upload encryption and block upload functions prepared the
content. Lokka created the app, committed the file and published it in Intune.
Only the temporary group received a Required assignment. Company Portal's
Check status action requested an agent check-in.

The agent logged a successful download at 14:53:11 UTC and installation at
14:53:21 UTC. The macOS package receipt showed version 1.0, and the installed
text matched the fixture. The package's own postinstall script verified its
unique payload marker and hashed the flat PKG supplied by Apple Installer.
The SHA-256 matched the 3,720-byte upload exactly:

`b8f4b6ba1253b8483b1aa81d69eeceb0a21ecb6f5d24a4fd93cd77f77e8da8c7`

During that same installation, a separate process running as the signed-in
user tried to open only this fixture after the digest matched. macOS returned
`EACCES` (13). This establishes that the original bytes reached Installer and
that a normal desktop process could not read them in this test. The test did
not use an enrollment key or modify the management agent.

For version 1.1 the test package archived its own flat PKG during postinstall.
Intune committed a second content version on the first app record, but
readback still showed version 1.0. After removing the first assignment,
the lab published 1.1 as a separate app record with the same bundle ID and
targeted only the same Mac. The agent reported successful installation at
15:04:50 UTC. The receipt and installed bundle both showed version 1.1.

An ordinary user process retrieved the copy made by the test package.
The uploaded PKG, the copy made by Installer and the retrieved file had
distinct inodes, identical bytes and the same SHA-256 over 3,810 bytes.
The postinstall script extracted from the retrieved file also matched.

`94a4bfdb6c31e89f895b64ad6b4676c46976385bbeb70313fe37ebe8d57bf4fb`

Both test app records were left unassigned, and the temporary group was
removed. The text-only bundle remained on the Mac. This was a cooperative
test package, not an independent TenuVault capture. No production backup,
live restore or DMG deployment was performed. No existing app was changed.

## Existing Brave assignment, approved local administrator test

The existing Required Brave app had a committed file named
`Brave-Browser-arm64.dmg` under `#microsoft.graph.macOSPkgApp`. Lokka
confirmed the same content version and file ID before and after the test.
No app settings, assignments or installer scripts were changed.

An administrator-approved, temporary native helper checked for the one
expected public Brave release during normal delivery. The earlier attempts
missed the file. The final attempt focused on recent delivery folders and
saved the installer only after its size, DMG format and SHA-256 matched.
The helper exited after the match. The DMG was neither mounted nor run.

| Observation | Result |
| --- | --- |
| Agent reported download complete | 15:41:02.143 UTC |
| Agent reported PKG install error -2016214713 | 15:41:02.319 UTC |
| Graph plaintext size and saved file size | 131,150,463 bytes |
| SHA-256 | `6ee662df9a133910a68c71c36b56ec4c932575200318c615f7c3de1d561f8703` |
| Independent verification | [Brave 1.77.101 arm64 checksum](https://github.com/brave/brave-browser/releases/download/v1.77.101/Brave-Browser-arm64.dmg.sha256) matched and `hdiutil verify` passed |

This confirms that a complete installer can be captured independently of
installation success for this specific deployment. The 176 ms interval is
the gap between log events, not a measured file lifetime. The PKG app type
conflicts with the DMG payload. Preserve that distinction during review.
This lab copy is not an encrypted TenuVault backup or live restore evidence.

## Desktop integration and remaining checks

The desktop now has a native broker and an on-demand Service Management
daemon. The broker and daemon require matching signed code. The ordinary
desktop process verifies the Microsoft operator and device before and after
delivery. The native stream goes directly to encrypted staging. Its receipt
records the Graph file ID and actual container separately from the Intune
app type. A mismatch allows export and blocks restore.

Replayed the verified Brave file through the native descriptor reader,
desktop stream parser and temporary encrypted store. After removing the
input fixture, reopening the store and exporting reproduced the published
SHA-256. Restore refused the DMG under the PKG app type. This replay used
simulated Graph, policy and elevation. It did not create a user backup.

On 23 December the live policy endpoint returned HTTP 400 for `platform=darwin`.
The 28 December check below supersedes that result. The desktop refuses a
Windows claim.

Still outstanding are Developer ID signed registration, administrator
approval and XPC delivery in a packaged release, followed by a delegated
capture and an unassigned live restore of a correctly classified installer.
The earlier live Brave test used a temporary standalone helper.

A follow-up read via Lokka confirmed that the desktop's file projection
and relationship queries succeeded for IntuneBrewCompanion, Brave DMG
and the Brave 1.77.101 PKG record. The single-app responses reported
`isAssigned=false` even for apps with Required targets in `/assignments`.
Use the assignment collection when checking targeting.

The native test fixture also confirmed that the waiting broker exits when
its parent terminates. The service schedules shutdown after 15 seconds
without clients. Signed service lifecycle testing is still pending.

## Signed macOS capture policy, 28 December 2026

The public capture endpoint returned HTTP 200 with a verified `darwin` claim,
`enabled: true` and `minimumVersion: "0.7.0"`. The app's `requireCaptureEnabled`
accepted 0.7.0 and required an update for 0.7.0-nightly.20261228140726. The
nightly stops before enrollment checks, Microsoft requests and helper approval.
These results cover the version check only.

Run both checks from the repository root with Node.js 26. Each uses a fresh
nonce and the release build's public key pin. Neither requires credentials.

```sh
node scripts/app-backup-macos-policy.ts 0.7.0
node scripts/app-backup-macos-policy.ts v0.7.0-nightly.20261228140726 --expect-update
```

Both should exit zero while this policy is active. The second command fails
if capture is allowed, paused or unavailable, or if the signature is invalid.

### Remaining signed app check

1. In GitHub Actions, choose **CI** on the reviewed candidate ref with
   `package.json` version `0.7.0` and enable **signed_macos**. Check the run's
   commit against the candidate. This workflow builds without publishing.
2. Download `tenuvault-desktop-macOS-signed` from the successful run. On a
   dedicated enrolled lab Mac, install the matching DMG in Applications.
   Confirm the running app shows **0.7.0**. Verify the app and
   `Contents/MacOS/tenuvault-capture` have Developer ID team `D259ULY2B4`.
3. Follow the [macOS capture procedure](../docs-site/src/content/docs/apps/app-backup.md#back-up-a-macos-installer)
   using the lab tenant, a delegated admin and a correctly classified test
   installer named `e2e-tenuvault-mac-capture`. Target only the test Mac.
   Cancel approval first and check no backup appears. Retry, approve the
   helper and trigger a fresh Intune delivery once the app is waiting.
4. Restart the app, export the encrypted backup's installer and compare its
   SHA-256 with the original. Check the helper stops when idle. Restore as
   `e2e-tenuvault-mac-restore` in the lab. Read the new app and its
   `/assignments` collection back with Lokka-Microsoft. Confirm the type,
   bundle ID, version, published state and empty assignments.
5. Record the CI run, commit, architecture, installer type and results.
   Remove only the test objects and files created for this check.
