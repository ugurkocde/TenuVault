# TenuVault Desktop 0.7.0 verification

## January 2, 2027 verification

The [January 1 release preparation](https://github.com/ugurkocde/TenuVault/pull/753)
shipped in [v0.7.0-nightly.20270101020118](https://github.com/ugurkocde/TenuVault/releases/tag/v0.7.0-nightly.20270101020118).
Its [signed upgrades](https://github.com/ugurkocde/TenuVault/actions/runs/53072841846)
and [activation and Microsoft sign-in checks](https://github.com/ugurkocde/TenuVault/actions/runs/53075017824) passed.
The [next reviewed nightly](https://github.com/ugurkocde/TenuVault/releases/tag/v0.7.0-nightly.20270101134923)
at `3423ec28` also [passed verification](https://github.com/ugurkocde/TenuVault/actions/runs/53149720091).
It includes the first four changes below. The fifth, [#756](https://github.com/ugurkocde/TenuVault/pull/756),
still needs a signed nightly and its own 24 hours on the nightly channel.

### Changes since the previous review

These results cover `60e737f4` and the follow-up fixes on this branch. The desktop tests used
the running Electron app with an isolated profile, simulated Windows service roles and a test
license issuer. The desktop API, encrypted files, history reader and downloaded archives were real.

| Change | Result |
|---|---|
| [#754](https://github.com/ugurkocde/TenuVault/pull/754) Stopped backups | Shared history hid Browse for stopped runs and kept it available for completed backups. |
| [#749](https://github.com/ugurkocde/TenuVault/pull/749) Tenant access | Unrelated offline tenants did not block authorized jobs. Revoking a participating tenant hid its jobs and the affected cross-tenant restore. |
| [#748](https://github.com/ugurkocde/TenuVault/pull/748) Service roles | Checked the allowed and refused actions for drift, CIS and governed tenant copy against the service permissions. |
| [#755](https://github.com/ugurkocde/TenuVault/pull/755) History paths | Opened seven distinct names including literal and encoded percent and hash characters. Compared seven changes and verified eight snapshots in each ZIP download. |
| [#756](https://github.com/ugurkocde/TenuVault/pull/756) Expired coverage | Browsing, comparing and downloading still worked after expiry and restart. New backups, restore and recovery drills stayed blocked. All 18 encrypted files were unchanged. |

The follow-up fixes prevent the desktop from requesting an Azure token for another tenant's
local store. All four backup read routes returned HTTP 403 without disclosing the other tenant's
ID. Denied local backups now explain the tenant and license checks. The history page recovered
when access returned.

[Main CI](https://github.com/ugurkocde/TenuVault/actions/runs/53210059829) timed out in a service
role test. A rerun exposed a fixed deletion date that had aged past the recycle window.
The updated tests split the same assignment checks by workload and use a relative deletion date.
The 30-day recycle rule is unchanged. The DevTools check now excludes dependencies installed
by the verification scripts, so it only assesses the project's own WebSocket clients.

### Lab and packaged checks

- The Microsoft lab runs used an app-only connection. Manual and scheduled backups retained
  their selected coverage and app assignments. Generated documentation from an encrypted
  backup offline and exported live settings on Community.
- Verified two encrypted local backups and two Azure backups through the desktop routes.
  One local backup correctly returned `INSUFFICIENT_BACKUPS` for drift. Verified the Azure ZIP's
  CRCs, tenant and backup ID, then saved, read and deleted the tenant metadata. All three
  private test containers were removed.
- A recovery drill found that Graph clears the [read-only pause start dates](https://learn.microsoft.com/graph/api/resources/intune-deviceconfig-windowsupdateforbusinessconfiguration?view=graph-rest-1.0#properties)
  when it creates a Windows update ring. The comparison now ignores those two timestamps
  for update rings and still checks the pause flags and expiration dates. On the rerun,
  all 48 unassigned copies matched and were removed. Two profiles with masked OMA-URI
  values were correctly skipped. Source policies were unchanged. A separate inventory
  check confirmed the original sets of IDs in all three collections.
- Exercised 12 CIS scenarios on disposable policies and groups. Verified the changes,
  rollback and removal. Synced two profiles in a disposable Azure container and checked
  refusal of an unauthorized read.
- Collected live lab policy evidence from 653 Graph reads and replayed the responses through
  all ten native framework comparisons. Each generated a PDF. The Entra read suite passed
  81 checks, including checks for unsupported app-only reads.
- All 74 release smoke checks, 71 packaged lab checks and four historical upgrade checks passed. The packaged Linux
  app saved an encrypted backup and reopened it after restart. Local MCP setup and the Codex
  and Claude Code client tests passed with disposable profiles and simulated model responses.
  The managed queue restart and S3 multipart tests used local test services.
- In an offline Windows Sandbox, the signed `3423ec28` MSI passed digest and signature
  checks, role migration, concurrent access edits, Viewer restrictions, revocation, restart
  and audit integrity. Two service identities exercised access. Concurrent ZIP exports,
  populated history and queue retry used `60e737f4` source with synthetic storage.

The separate Backup Reader sign-in test had no result for `3423ec28`. The dedicated Windows
VM was still disconnected on January 2. The scheduler and its private log were unavailable.
MDM and MAM policy reads returned HTTP 401 with app-only access. No delegated administrator
sign-in was available, so neither policy was changed.

## Earlier published baseline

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
