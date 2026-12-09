# Agent conventions

## Group backup and restore

- **Format.** Backups with referenced Entra groups use `FormatVersion: 2` (`BACKUP_FORMAT_VERSION`). They add a root file `assigned-groups.json` (`BACKUP_ASSIGNED_GROUPS_FILE`), listed in `metadata.json` as `AssignedGroups: { file, count, sha256 }`. The file is `{ version, capturedAt, groups: { [groupId]: snapshot } }`, one deduplicated snapshot per group. Built-in All users / All devices targets are never captured.
- **Snapshots.** A snapshot holds id, displayName, description, mailNickname, securityEnabled, mailEnabled, groupTypes and onPremisesSyncEnabled. Dynamic groups add `membershipRule` and `membershipRuleProcessingState` and no members. Assigned groups add `members` (`{ id, type }`) and `membersIncomplete` when truncated or unreadable.
- **Backwards compatibility.** Backups without `AssignedGroups` (v1) must keep importing, verifying, applying retention and restoring. Treat the file as optional everywhere; verify its sha256 only when the manifest names it, and report `missing-no-snapshot` instead of failing.
- **Read permission.** Group reads use `GroupMember.Read.All`. If it is missing, backup still succeeds with a warning and restore preview warns. Never fail a backup for a group read.
- **Write permission.** `Group.ReadWrite.All` stays opt-in (`groupRestore`, setup switch `-IncludeGroupRestore`). Without it, remapping to an existing group still works, and recreating names the missing permission.
- **Confirmation and order.** Remap and recreate require `confirmGroupChanges === true` (HTTP 400 otherwise) and only apply to groups assigned to the selected items. Resolve and verify groups before any policy or app write, then feed the old to new mapping to `Restorer.mapGroups`. The dry-run preview only reads.
- **Idempotency.** Group creation goes through the restore write journal with the source group ID. Before `POST groups`, reuse a live group recorded for the same source ID and tenant, then re-add its members. Members use `POST members/$ref` and an "already exists" error counts as added. Fail closed when the read is inconclusive instead of creating a second group.
