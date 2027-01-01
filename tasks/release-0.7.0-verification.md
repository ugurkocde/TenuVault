# TenuVault Desktop 0.7.0 verification

## Published baseline

[v0.7.0-nightly.20261231205457](https://github.com/ugurkocde/TenuVault/releases/tag/v0.7.0-nightly.20261231205457)
at `dd61b751` predates the fixes below. [CI](https://github.com/ugurkocde/TenuVault/actions/runs/53034820889),
[signing and installed backup upgrades](https://github.com/ugurkocde/TenuVault/actions/runs/53036791015)
and [nightly verification](https://github.com/ugurkocde/TenuVault/actions/runs/53039711237) passed.
All 20 licensing changes since 0.6.6 met the 24-hour requirement.

The separate **App sign-in end to end** check last [failed on December 27](https://github.com/ugurkocde/TenuVault/commit/f860be54e0b893c2bdfee69696d8dad41b3c4023).
It reported the Windows first backup and one more failure. The following 18 nightlies had no
result. On January 1 Azure Arc still showed the dedicated Windows test VM disconnected since
December 27. The private log is needed to identify the original errors.

## Release preparation checks on January 1, 2027

| Area | Evidence |
|---|---|
| Enrollment | The additional tests reproduced nine failures on the baseline. Both MDM and MAM restore paths passed with live lab group lookups and simulated policy replies. Lost replies triggered a read-back without repeating the write. App-only policy reads returned HTTP 401. No enrollment policy was changed. |
| Audit | The additional tests reproduced two failures on the baseline. Desktop IPC and MCP reads passed with encrypted local storage. In a private Azure lab container with 5,012 audit files, two synthetic tenants returned 2,481 and 2,482 events. Another 49 stayed unassigned. Valid rows in a damaged file survived. Both damaged files counted once across pages and exports. JSON, CSV and print matched. A lost create reply was reconciled without a duplicate. Azure denied overwrite and deletion with a read, create and list SAS. The test container was removed and its absence verified. |
| Desktop | All 74 Electron smoke checks passed. The packaged Linux app saved and verified an encrypted backup, restarted and verified the same archive and encrypted files. Local MCP setup used simulated device confirmation. |
| App sign-in | The first backup completed in the built Electron UI from the permissions screen and from Storage with Azure initially selected. These runs used simulated IPC. The controller checks used a local GitHub stand-in. |
| Documentation | Chrome checked 24 routes in each of two 62-page builds. The live wording kept 22 nightly notices. Simulated publication removed all 22. All 13 release-note links resolved in both builds. The release script generated notes and the feature catalog covered 65 Intune and 13 Entra types. |

## Before promoting a nightly

Record results against the exact nightly tag and commit to be promoted. Repeat the checks if the candidate changes.

- [ ] Confirm CI, signed Windows and macOS installers, [backup upgrades](../RELEASING.md#backup-readability-before-publication), [nightly verification](../RELEASING.md#nightly-verification) and the licensing soak on the candidate commit.
- [ ] Check the timer and private log on the computer that runs the [app sign-in test](../scripts/app-sign-in-e2e/README.md#running-it). Use the updated scripts and dedicated test targets. Verify a successful status for the candidate tag.
- [ ] Read the MDM and MAM enrollment policies and included groups as a delegated lab administrator. Leave the existing policies unchanged.
- [ ] Verify [Windows Hello and macOS device confirmation](../RELEASING.md#verify-device-confirmation) on physical devices, including cancellation, approval, sign-out and expiry.
- [ ] Complete [signed macOS recovery](../RELEASING.md#manual-check-for-the-signed-macos-recovery-dialogs) with two disposable accounts and real Keychains.
- [ ] Exercise the [installed Windows service and shared audit trail](../RELEASING.md#verify-the-audit-trail-before-release) with two operator profiles, a denied profile, populated queues, a signed-out schedule and an enrolled Backup Reader with the actual add-only Azure role.

After GitHub publishes stable 0.7.0, follow the [documentation cutover](../RELEASING.md#cutting-a-stable-release).
