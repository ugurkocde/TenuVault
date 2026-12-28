# TenuVault Desktop 0.7.0 verification

## Evidence from 28 December 2026

The published build was [v0.7.0-nightly.20261228140726](https://github.com/ugurkocde/TenuVault/releases/tag/v0.7.0-nightly.20261228140726) at `0e8f3a134`. It predates the enrollment and audit fixes below. Repeat the release checks against the nightly that contains the fixes.

| Area | Result |
|---|---|
| Published installers | [CI](https://github.com/ugurkocde/TenuVault/actions/runs/52308306531), [signing](https://github.com/ugurkocde/TenuVault/actions/runs/52311496891) and [nightly verification](https://github.com/ugurkocde/TenuVault/actions/runs/52314828306) passed, including paid activation and Microsoft sign-in on both platforms. All 18 licensing changes since 0.6.6 met the 24-hour requirement. |
| Desktop fixes | The full local suite passed with 14,745 tests and 34 skips. All 72 Electron smoke checks passed, including the enrollment warning and saved outcome. Type checking, lint, translations and release bundle isolation passed. |
| Licensing | [HTTPS inspection](https://github.com/ugurkocde/TenuVault/actions/runs/52391263688) passed with trusted interception, untrusted interception and a block page. The production audit and CIS cutoff matched [website PR 358](https://github.com/ugurkocde/TenuVault-Website/pull/358) at `2026-12-27T18:40:00Z`. The deployment serving `www.tenuvault.com` was created after that change. |
| Plan access | The website's activation and refresh handlers at `6cfa2ac` issued entitlements that the desktop verified in 12 cutoff cases for subscriptions, manual licenses, one-time orders, trials and Enterprise. These checks used simulated billing records and a test signer. No customer licenses or purchases were involved. |
| Documentation | Both 61-page builds passed link checks. Chrome checked ten pages before and after a simulated stable publication in a separate copy. Only the simulated build removed the five nightly notices. |
| Enrollment restore | The lab returned group IDs and types for the group-only Graph lookup. Both enrollment services passed with live group lookups and simulated policy responses, including lost responses and delayed confirmation. App-only access to the actual MDM and MAM policy endpoints returned HTTP 401. No enrollment policy was changed. |
| Azure audit | A private lab container held 5,012 test files. Two synthetic tenant IDs returned 2,480 and 2,481 events respectively. The unassigned list contained 49 more. Both damaged files were reported across the listing boundary. Dashboard, MCP route, last page, JSON, CSV and print checks passed. Azure denied overwrite and deletion. A simulated lost response after a real create cleared on read-back without a duplicate. The test used a container SAS with read, create and list permissions. The test container was deleted and its absence verified. |
| App sign-in | The last recorded [success](https://github.com/ugurkocde/TenuVault/commit/d6f324c3da) preceded five failures through [27 December](https://github.com/ugurkocde/TenuVault/commit/f860be54e0). The Windows first backup and one more check failed. Seven newer nightlies had no result. The revised harness passed manual and automatic setup, a transition during the click, backup failure and start failure in Chrome with simulated IPC. The controller log is needed to identify the original errors. |
| macOS | The signed nightly and [0.7.0 verification build](https://github.com/ugurkocde/TenuVault/actions/runs/51597097187) passed signature, notarization, Gatekeeper and packaged MCP checks. Native PKG and DMG tests used simulated delivery. The signed capture policy admitted 0.7.0 and rejected the nightly as below minimum. The enrolled test Mac reported a disallowed capture helper in Login Items. |
| Windows and secondary copies | Signed binaries passed an isolated swap, rollback and retry. [Session 0 CI](https://github.com/ugurkocde/TenuVault/actions/runs/52153696804/job/161270463300) used test-signed fixtures. Local profiles and an S3 emulator passed backup and multipart delivery with projected Intune lab records. |
| Local MCP | The compiled bridge, desktop setup, Codex and Claude Code passed with fixture data. Setup used simulated device confirmation. |

## Remaining checks

- [ ] Check the [controller log and timer](../scripts/app-sign-in-e2e/README.md#running-it). Use the updated harness on the dedicated test computers and record a successful **App sign-in end to end** status on the candidate commit.
- [ ] Check the two enrollment policies and their included groups with a delegated lab administrator. Verify the signed-in read paths without changing an existing enrollment policy.
- [ ] Check the [signed capture and unassigned restore](app-backup-macos-2026-12-23.md#remaining-signed-app-check) on an enrolled lab Mac. Verify helper approval and delivery in the packaged app.
- [ ] Verify [Windows Hello and macOS device confirmation](../RELEASING.md#verify-device-confirmation) on physical devices.
- [ ] Complete the [installed service and shared audit checks](../RELEASING.md#verify-the-audit-trail-before-release) with two operator profiles, a denied profile, signed upgrade, signed-out schedule and an enrolled Backup Reader using the actual add-only Azure role.
- [ ] Verify [AWS owner enforcement, KMS and lifecycle policies](../docs/design/shared-administration-and-backup-destinations.md#reproducible-checks) on a dedicated test bucket.
- [ ] Confirm the candidate SHA matches its successful CI, installer and nightly verification runs. Repeat licensing checks on that SHA. Keep the five documentation notices until [stable publication](../RELEASING.md#cutting-a-stable-release).
