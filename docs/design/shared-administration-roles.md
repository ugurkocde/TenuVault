# Roles and shared configuration for the Windows Backup Service

Status: accepted design for the release after 0.7.0. It extends [shared administration](shared-administration-and-backup-destinations.md). There is one service per tenant and Windows computer. No settings leave the computer and nobody shares an interactive account.

## Two access modes

| Mode | Who can connect | Rights |
| --- | --- | --- |
| `operators` (0.7.0 behavior) | Members of the one operator group | Everything, including recovery key export |
| `roles` | Principals with at least one assignment | Only what their assignments allow |

An update never changes the mode. An elevated host administrator turns roles on with the installer script. No desktop action can turn them on or off.

The service command line is the only record of the mode. The host requires the exact argument count, so a 0.7.0 host refuses a `roles` command line. `TenuVault.Service.exe mode <tenant>` prints `none`, `operators` or `roles` from the service registration and works for every local user.

## Database compatibility

| Access mode | Single destination (legacy `secondary`) | Multiple destinations (`destinations` array) |
| --- | --- | --- |
| Operators | 2 | 4 |
| Roles | 3 | 5 |

The array selects the queue format even when empty or holding one destination. New installations and explicit redeployments use it. A binary update leaves the deployment and queue format unchanged. A switch keeps the existing queue format and moves 2 to 3 or 4 to 5. Redeployment migrates 2 to 4 or 3 to 5, retaining each queued job, retry state, assignment and activity record. A removed destination's pending jobs stay bound to its ID until it returns or an Administrator confirms discard.

The host and worker use protocol 2. A protocol 1 desktop can connect to an operators service with a matching schema (2 for the original desktop, 4 for the multi-destination desktop). The new desktop accepts both operator versions. Roles always require protocol 2 and caller rights. Version 3 is reserved for roles even though it predates version 4. A single-destination worker refuses 4 and 5, and an operator worker refuses 3 and 5.

## Identity

The host impersonates the pipe caller at identification level and reads the user SID and the **enabled** group SIDs from the Windows token. Deny-only groups do not count. The host passes them to the worker with each request. Neither the desktop nor a request body can supply an identity. Nested domain groups work because Windows expands them at sign-in. A membership change applies at the next Windows sign-in, while an assignment change applies to the next request.

Assignable principals:

- Local and domain users and groups with a relative ID of 1000 or higher, and the built-in Administrators group.
- Entra users and groups (`S-1-12-1-…`, also entered as an object ID). They match only when Windows puts that SID in the token. The service never asks Microsoft Graph for membership and never trusts a name. The UI shows when a SID was last seen in a verified token, or that it has not been seen yet. The dependable alternative is a local or domain group.

Everyone, Authenticated Users, Users, Guests, Domain Users, Domain Guests and other well-known broad principals are refused.

## Roles and permissions

Workloads are `intune` and `entra`. `entra` covers the `entra` and `conditionalAccess` modules. An assignment holds one principal, one role, one or both workloads, and optional sensitive permissions. Rights are the union of all matching assignments. A permission and its workload must come from the same assignment.

| Permission | Viewer | Backup Operator | Restore Operator | Auditor | Administrator |
| --- | --- | --- | --- | --- | --- |
| `status` service status | yes | yes | yes | yes | yes |
| `history.list` backup names, dates, results | yes | yes | yes | yes | yes |
| `history.read` saved settings, compare, reports (workload) | yes | | yes | | |
| `backup.run` run backups (workload) | | yes | | | |
| `schedule.edit` shared schedule only (workload) | | yes | | | yes |
| `restore` restores, reverts and other tenant writes (workload) | | | yes | | |
| `audit.read` activity, audit log, compliance evidence | | | | yes | yes |
| `config.edit` scope, retention, notifications, secondary copies, certificate, connection | | | | | yes |
| `access.manage` assignments | | | | | yes |
| `recovery.key` export the service recovery key | | | | | yes |
| `raw.export` raw backup files, archives and unredacted values (workload) | opt-in | opt-in | opt-in | opt-in | opt-in |

- `recovery.key` can also be added to another assignment. `raw.export` is never implied by a role. Both are shown separately from the role and named in the audit record when they change.
- Administrator does not include restore or backup content. Add another assignment for that. This keeps duties separate, and self-assignment is visible in the audit.
- `backup.run` and `schedule.edit` need every workload that the shared policy covers. An Intune operator cannot run or reschedule a policy that also backs up Entra ID.
- A Backup Operator can change only the schedule. The service compares the whole policy and refuses any other difference without `config.edit`.

## Service rules

The worker authorizes each request before it acts. An unknown action is refused.

- **Access history** has its own revision, separate from the policy revision. Both use the existing compare-and-insert write, so simultaneous edits cannot overwrite each other.
- **Lockout protection.** An access edit is refused unless the caller remains an Administrator afterwards through their own token. An assignment that needs a SID the service cannot validate is refused.
- **Entitlement.** Roles need Pro or MSP to be edited, run or scheduled. When the entitlement ends, enforcement stays on. Reading status, the audit and existing history and removing access keep working. Expiry never returns the service to `operators`.
- **Status is filtered.** A caller receives only the fields their permissions cover, plus their own effective rights.
- **Activity.** Each change and each refusal records the time, actor SID, action, result and a short structured detail. Access changes list the principals, roles, workloads and sensitive permissions added or removed. Refusals, failures and desktop events are grouped by actor, action, result and minute. Their latest 1,000 rows cannot evict successful service actions. No record holds a token, key, webhook address or saved setting. Activity is paged and also goes to the tenant audit log with source `windows-service`.
- **Shared notifications.** The service owns alerts about its own runs: failed, partial and successful backups, failing copies and an expiring certificate. A channel is a webhook or a Teams workflow. Its address and header secret stay in the encrypted service state and are write-only. Status shows the host and whether a secret is set. Each delivery attempt resolves the destination, rejects any non-public address and pins HTTPS to a checked address without redirects or a proxy. Networks requiring an outbound proxy cannot use shared channels. Personal alerts and change watching keep their existing profile settings.
- **Run now** uses the shared policy and the same claim as the schedule, so there is never more than one run. An unreadable policy blocks both claims until a caller with `config.edit` repairs it.

### Shared history

The service reads backups for authorized users. In `roles` mode a restricted user needs neither file rights on the service folder nor an Azure role nor the recovery key.

- The broker is read-only and serves only this tenant, the service's own primary account and the backup and audit containers. It has no write, delete, lease or container action.
- `metadata.json` and run records need `history.list`, items need `history.read` for the workload of their folder, and the audit container needs `audit.read`. An unknown folder needs both workloads. Traversal, encoded separators and other containers are refused. Listings omit what the caller cannot read, and manifests omit item inventories of other workloads.
- The service verifies a backup file against its manifest before returning it. Without `raw.export` or `restore` for that workload, secret values are replaced and the response is marked as redacted. A comparison shows such a value as not compared, never as changed. A redacted file can never be a restore source.
- Restore Operators receive real values, since a restore needs them.
- For redacted files the service limits public fields by folder, hides opaque settings and replaces original fingerprints with stable tenant-specific HMACs. Listings omit byte lengths and the transfer digest covers the returned bytes. Responses are paged. A stalled client gets a separate 2.5-second deadline for each write and drain, independent of worker processing. The helper opens the single pipe for each request. Requests are serialized. The worker waits up to 450 ms for asynchronous history work per exchange. It returns completed batch files or an opaque continuation while token acquisition, downloads or shard verification continue. The desktop waits 150 ms between polls and allows two active requests per tenant, with a 15-minute limit per file or listing page. Cancelling a read stops polling and sends a best-effort cancellation for the caller's operation. A busy pipe or a full quota delays the next attempt without losing the continuation. An expired or unknown ID restarts the read within the same desktop deadline. IDs from another SID look expired. These results do not record a refusal.
- Operations are bound to the Windows SID, exact request and current rights. Every poll checks rights again. Each worker allows three operations per SID and twelve in total. At capacity the worker can reclaim the caller's least recently polled operation after five seconds of inactivity. Work stops after 30 seconds without a poll, after ten minutes in total or at shutdown. Storage pages contain up to 32 entries. The broker checks up to four manifests or audit files concurrently and returns a page marker after a second of checks, retaining the remaining names privately.
- A damaged manifest or local storage conflict keeps only the folder in discovery. The desktop receives a generic unavailable result without storage paths or recovery filenames. Shared Azure history lists folders and uses the scoped manifest for counts and contents. Reading a manifest validates its structure without downloading items or large index shards. As with direct storage, matching fingerprints can establish that an item is unchanged without a payload read. When a file is requested, the service checks its digest. Missing or damaged files are reported individually and cannot be restored or used to infer changes. A local backup already flagged as damaged by the encrypted store remains unavailable. Batches return completed files in order. The desktop retries the remaining files and reports authentication, throttling or transport failures if the retry makes no progress. A matching ownership marker can identify an unfinished run but cannot authorize a payload. A foreign manifest takes precedence over a marker.
- The shared audit reader omits unreadable events and reports gaps to the existing coverage display. Consumers that cannot report gaps fail closed. Local audit recovery uses a separate inventory so writers and cleanup still require an intact store.
- Each new file read verifies storage again. Later 192 KiB chunks reuse only the verified representation for the same tenant, account, SID, rights, container, name and digest. Transfers expire after 60 seconds of inactivity and hold at most 64 MiB per SID and 192 MiB per worker. For up to 64 verified relationships, the broker retains individual shard digests bound to the verified parent digest, so reading another shard does not require repeating the aggregate scan.
- A desktop can submit audit events of its own actions. The service forces desktop attribution, rewrites desktop Backup Reader jobs to the actor `Desktop Backup Reader`, rejects other reserved actors and service actions, and stamps the verified Windows SID and receipt time. The service accepts up to 120 desktop submissions per Windows SID per minute. Excess submissions fail without acknowledgement so the encrypted desktop outbox can retry. The desktop timestamp may date back to 2000 for offline delivery and may lead the service clock by at most five minutes. The desktop quarantines permanent validation failures in the encrypted store and records a queue gap before removing the entry from retries. Clock skew, throttling and outages remain retryable.

## Desktop enforcement

In `roles` mode the main process checks each request for that tenant before it starts work, for interactive, scheduled, tray and MCP actions. The renderer hides or disables what is not allowed, but never decides.

- A single table maps every IPC channel, API route and action to a permission and workload. An unmapped entry is refused for a governed tenant, and a test fails when a new channel or route has no mapping.
- A request that names several tenants must be allowed for each governed tenant.
- Rights come from the service and are cached for at most 15 seconds. Restores, exports and access edits always ask again. If the service is unavailable, governed actions stop with a clear message. **Disconnect does not lift enforcement.**
- Existing Microsoft permission checks, restore safeguards, license gates and tenant isolation run as before. A role only ever removes rights.
- Backup reads for the service's account go through the service. One readable workload is sufficient for brokered history. The service omits other folders from inventory and comparison coverage. Personal local backups of the profile stay available beside shared history with the same workload filtering. A different Azure account still needs both workloads for whole-backup reads because it bypasses the broker. The shared retention value applies to the service's account, and no cleanup runs while it is unknown.
- `operators` and `none` keep the 0.7.0 behavior. macOS, lab builds and standalone profiles never call the service.

The main process binds a change set’s mandatory safety backup to the authorized tenant and workloads. It checks restore rights again at engine start, limits the selected services and disables retention cleanup for that backup. A storage write failure stops the change. Neither the renderer nor manual backup requests can grant this permission.

A temporary outage disables open shared settings forms while keeping their drafts. Reconnecting with the same revision preserves the schedule. An explicit access denial clears the view.

## Setup, upgrade and recovery

| Command (elevated, plus `-TenantId`) | Effect |
| --- | --- |
| `-EnableRoles -AdministratorGroup <group>` with install options | New installation in `roles` mode. Reinstallation over saved roles adds the named Administrator group as an audited reset and retains existing assignments |
| `-EnableRoles -AdministratorGroup <group>` on an existing service | Shows the change, asks for confirmation, then switches |
| add `-KeepOperatorAccess` | Also gives the previous operator group all five roles, both workloads and both sensitive permissions, which equals its 0.7.0 rights |
| `-ResetAccess -AdministratorGroup <group>` | Break glass: adds the group as Administrator, keeps other assignments and records the reset |

Without `-KeepOperatorAccess` the previous group loses access until an Administrator assigns roles. The switch removes the group's read right on the local backup folder. It stops the service, changes the registration, starts it and runs the health check. A failure restores the previous registration, access rules and database. Before a switch or reinstall, the installer verifies copies of the deployment, service key, encrypted state and SQLite database including its sidecars. It checks the restored files again on rollback. A worker started in `operators` mode refuses a database that has roles.

## Boundary

Roles control what TenuVault and its service do. They do not control independent access:

- Host administrators, SYSTEM and anyone who can change the service, its folder or the installed app can bypass roles.
- A user with an Azure Blob data role, a storage key, a SAS or file rights can read backups outside TenuVault. Backups in Azure are not encrypted by TenuVault.
- New S3 destinations use TenuVault encryption by default. Existing formats stay unchanged on update. Anyone with bucket read access can read opt-in S3 JSON copies, including secrets, regardless of TenuVault roles. For restricted users, limit bucket access or use the encrypted format and keep the recovery key separate.
- A user with Microsoft admin rights can change the tenant in the portal, with Graph or with a TenuVault copy on another computer.
- Someone who exported a recovery key or raw backup keeps it after their role is removed.

For restricted users, assign the least Microsoft role, give no Azure Blob data role and no file rights to service or copy folders, and do not hand out the recovery key. Shared history then reaches them only through the service.

## What is shared

| Shared, owned by the service | Per Windows profile |
| --- | --- |
| Schedule, blackout windows, backup scope, retention | Microsoft sign-in and tokens |
| Secondary copy approval | Desktop preferences, language and theme |
| Service notifications | Personal alerts and change watching |
| App registration and storage details for onboarding | Personal schedules, local backups and their recovery key |
| Role assignments, activity, run status, history | MCP client setup |

Settings files never contain role assignments, channel addresses or keys.
