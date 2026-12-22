# Agent conventions

## Group backup and restore

- **Format.** Backups with referenced Entra groups use `FormatVersion: 2` (`BACKUP_FORMAT_VERSION`). They add a root file `assigned-groups.json` (`BACKUP_ASSIGNED_GROUPS_FILE`), listed in `metadata.json` as `AssignedGroups: { file, count, sha256 }`. The file is `{ version, capturedAt, groups: { [groupId]: snapshot } }`, one deduplicated snapshot per group. Built-in All users / All devices targets are never captured.
- **Snapshots.** A snapshot holds id, displayName, description, mailNickname, securityEnabled, mailEnabled, groupTypes and onPremisesSyncEnabled. Dynamic groups add `membershipRule` and `membershipRuleProcessingState` and no members. Assigned groups add `members` (`{ id, type }`) and `membersIncomplete` when truncated or unreadable.
- **Backwards compatibility.** Backups without `AssignedGroups` (v1) must keep importing, verifying, applying retention and restoring. Treat the file as optional everywhere; verify its sha256 only when the manifest names it, and report `missing-no-snapshot` instead of failing.
- **Read permission.** Group reads use `GroupMember.Read.All`. If it is missing, backup still succeeds with a warning and restore preview warns. Never fail a backup for a group read.
- **Write permission.** `Group.ReadWrite.All` stays opt-in (`groupRestore`, setup switch `-IncludeGroupRestore`). Without it, remapping to an existing group still works, and recreating names the missing permission.
- **Confirmation and order.** Remap and recreate require `confirmGroupChanges === true` (HTTP 400 otherwise) and only apply to groups assigned to the selected items. Resolve and verify groups before any policy or app write, then feed the old to new mapping to `Restorer.mapGroups`. The dry-run preview only reads.
- **Idempotency.** Group creation goes through the restore write journal with the source group ID. Before `POST groups`, reuse a live group recorded for the same source ID and tenant, then re-add its members. Members use `POST members/$ref` and an "already exists" error counts as added. Fail closed when the read is inconclusive instead of creating a second group.

## Identity restore

- **Lab flag.** User and device restore is built only with `__TV_LAB_EXPANDED_ENTRA__` (`expandedEntraScope`). Release builds must not reach it. Docs call it lab builds only and never describe it as generally available.
- **Evidence.** Never add a restore-matrix `evidence` row without a real lab run. Writes that wait for lab evidence (profile, device membership) stay blocked until then. Recycle bin restore is admitted after a lab round trip through an app-only connection, not yet by an app delegated run.
- **Fail closed.** An unverified, refused or incomplete read blocks the step: directory role check, UPN conflict, device lookup, Conditional Access targeting, `getByIds`. Never fall back to the saved ID.
- **Password.** A recreated user is disabled. The random password exists only in the final transport body, never in a step, preview, journal or log.
- **Devices.** Match by Autopilot ZTDID, then a unique serial + manufacturer + model. A display name is a suggestion only, with per-device confirmation. Confirming writes only the local mapping. Never write a device object.
- **Conditional Access parity.** Device and user changes use the same Conditional Access exclusion guards. Referenced groups need `ca-referenced-group` approval. Excluded groups stay blocked.
- **Object ID map.** `resolveObjectIds` (`src/main/restore/object-id-map.ts`) is the single source for old to new IDs. It is read-only: same ID, saved mapping or write journal, each verified live.
- **Ordering.** Identity first: `identityRestoreBlocker` stops group and policy writes while user or device restores are unfinished, and a failed check counts as blocked.

## Setup and docs videos

- **Local only.** Videos are recorded and published only when asked, on the local machine, with `tools/setup-videos/local.mjs`. Never record or publish them in GitHub Actions, and never add a workflow for it.
- **Linux in OrbStack.** The engine needs Linux, so it runs in the container from `tools/setup-videos/docker/` under OrbStack on macOS. The container is native arm64 on Apple silicon: Rosetta lacks Landlock, and the x64-only pinned FFmpeg runs through Rosetta inside the arm64 image. Don't force `linux/amd64`.
- **Flow.** `record`, then review the run in `.video-runs/`, then `publish`, then a normal pull request with `walkthroughs.json`. Run `check` after installer, setup or video tooling changes. The `setup-videos` skill (`.claude/skills/setup-videos/SKILL.md`) has the details.
- **Secrets.** Credentials live in the macOS keychain service `tenuvault-setup-videos`. Never print them or pass them as command arguments.
