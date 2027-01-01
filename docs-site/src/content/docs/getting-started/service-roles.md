---
title: "Assign roles on a shared Windows server"
description: Switch a Windows backup service to roles, give colleagues access, check their permissions and review activity.
---

<!-- nightly-0.7 -->

Use roles to control what each Windows account can do in TenuVault for one tenant on one computer. You need Pro or Enterprise. The Windows host administrator installs the service. A TenuVault **Administrator** manages access inside the app.

* **Setting up the host?** [Switch an existing service](#switch-an-existing-service-to-roles) or [install with roles](#install-with-roles).
* **Adding a colleague?** [Choose a role](#choose-a-role-and-workload) and [assign it](#give-a-colleague-access).
* **Joining the team?** [Connect from your own Windows profile](#join-on-the-same-server).
* **Reviewing access?** [Check independent storage rights](#limit-access-outside-tenuvault) and [review activity](#review-activity).

## Choose a role and workload

Every role can check status and list backup names, dates and results. The table shows what else each role includes.

| Role | Additional access |
| --- | --- |
| Viewer | Read saved settings, compare backups and view reports. Secret values and unsupported fields are hidden. Comparisons skip hidden values. |
| Backup Operator | Run backups and edit the shared schedule. Cannot change scope or retention. |
| Restore Operator | Read saved settings, compare and view reports. Restore, revert and make supported tenant changes. **Can see saved secrets** because restores need them. |
| Auditor | Read activity, the audit trail and compliance evidence. |
| Administrator | Edit the shared schedule, scope, retention, notifications, copies, certificate and connection. Manage access, read the same audit information as an Auditor and export the service recovery key. |

An Administrator needs another assignment to run backups, read saved settings or restore. Administrators can grant themselves access. Check **Activity** for those changes.

Choose **Intune**, **Entra ID** (including Conditional Access), or both. Permissions from all matching user and group assignments add up. If you are a Viewer for Intune and a Restore Operator for Entra ID, you can restore only Entra ID. Reading items, running backups, editing schedules, restoring and exporting raw data depend on workload. A run or schedule change needs every workload in the policy. Actions that cannot be tied to one workload need both. Access management, configuration, audit access and the service key apply to the tenant as a whole.

Microsoft permissions still apply. Microsoft masks encrypted OMA-URI secret values for the read-only Backup Reader. Its backups do not contain those values. No role or export can recover them from that backup.

Review the two **Sensitive permissions** separately.

* **Export recovery key** lets someone save the service key and unlock matching encrypted copies elsewhere. Administrator always includes this permission. You can add it to another role.
* **Export raw files and unredacted values** allows exports of original files and archives for the selected workloads. Someone who can read the items can also see unmasked values. No role includes raw export by default. Give the person read access too if they need to open the items.

## Switch an existing service to roles

### Before you switch

1. Record the service’s operator group and members, storage destinations, schedule and last successful backup. Verify that you can retrieve the recovery key. Review [independent access](#limit-access-outside-tenuvault), including keys and history copied to desktops.
2. Create a separate local group for service Administrators. Add the first Administrator. Have them sign out of Windows and back in. Check the group with `whoami /groups` in their session.
3. Tell colleagues when the service will restart, which workload and role they will receive and who to contact if access is missing. Ask them to finish edits and leave personal schedules paused. Wait for backups and copies to finish. Before removing Administrator access, check **Secondary copies** in the affected Windows profile. If copies still need the primary backup, retention stays paused. Restore Administrator access to that profile to retry or explicitly discard unfinished copies.
4. [Update the all-users app and tenant service](/getting-started/multiple-admins/#upgrade-or-remove) to the same build with roles. Reload **Settings > Storage and recovery > Shared administration**. Check the running version. Updating alone leaves the service in operators mode.

<figure class="docs-screenshot" data-focus="1.88 67.11 20.15 20.39">
  <a href="/images/screenshots/shared-operators.webp" aria-label="Open full-size screenshot of the service notice about full access for operators">
    <img src="/images/screenshots/shared-operators.webp" alt="The service notice about full access for operators" width="1916" height="304" loading="lazy" decoding="async" />
  </a>
  <figcaption>If you see “All operators have full access”, the host administrator still needs to enable roles.</figcaption>
</figure>

### Change the mode

In elevated Windows PowerShell, open the updated installation’s `resources\managed` folder. Enter the tenant ID and the new group name, such as `CONTOSO-PC\Service Admins`. Check that the command prints `operators`. Stop if it shows `none` or `roles`.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'New Windows administrator group'
.\TenuVault.Service.exe mode $tenant
```

Choose how to handle the previous group. By default it loses service access unless its members also belong to the new group. To keep full access during handover, append `-KeepOperatorAccess` to the install command below. This gives the old group **all five roles, both workloads and both sensitive permissions**. Either choice removes the old group's direct read grant on the local Backups folder.

Leave out storage options. Add `-WhatIf` to preview the switch. Check the group and the decision about old operators at the prompt. Answer No to cancel or Yes to restart the service and check its health.

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant -EnableRoles -AdministratorGroup $group
.\TenuVault.Service.exe mode $tenant
```

### After the restart

1. Check for `roles`. As a new Administrator, open **Settings > Storage and recovery > Shared administration**. Connect and check **Status**, **Access**, the schedule and **Activity**. Verify that a former operator has only the intended access.
2. [Assign each team its new rights](#give-a-colleague-access). Keep a separate Administrator assignment for yourself. If you kept the old group, remove all five assignments once the new ones work. A narrower individual role cannot cancel a group grant.
3. Ask colleagues to reconnect and [check their access](#join-on-the-same-server). Verify that a former operator with no assignment is denied and that the next scheduled backup succeeds.

### Going back

Before enabling roles, you can stay in operators mode. If the switch fails, the installer tries to restore the previous registration, file permissions, deployment settings and database. Verify the mode before resuming work. If rollback fails, [preserve the named snapshot](#recover-a-retained-service-snapshot).

After a successful switch there is no in-place command to turn roles off. The old service cannot use the roles registration. An operators service refuses a database with roles. Removing the service keeps its data. Do not downgrade to a build without roles or reinstall in operators mode over it. To restore the old team’s rights, assign the group the permissions it needs in **Access**. If locked out, [recover Administrator access](#recover-administrator-access).

## Install with roles

PowerShell asks once before installing with roles, switching to roles or resetting access. Review the group and the change before answering Yes. Answer No to leave the service unchanged. Add `-WhatIf` to preview the change.

Complete [the prerequisites](/getting-started/multiple-admins/#1-check-prerequisites). Create a dedicated local or domain group for service Administrators. Add the first admin and have them sign out of Windows and back in. In elevated Windows PowerShell, open the installation's `resources\managed` folder. For a new local service run the following command.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'Windows administrator group'
.\Install-TenuVaultService.ps1 -TenantId $tenant -EnableRoles -AdministratorGroup $group
```

For Azure or secondary copies, add the [storage options](/getting-started/multiple-admins/#2-install-the-tenant-service) to this command. Omit `-OperatorGroup`. [Grant storage access](/getting-started/multiple-admins/#3-grant-storage-access) to the service identities.

You can combine two encrypted folders and one S3 prefix. For example, install with the following options after replacing the example paths and account details.

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant -EnableRoles -AdministratorGroup $group `
  -SecondaryFolder 'D:\Copies' -AdditionalFolder '\\fileserver\archive' `
  -S3Bucket 'contoso-archive' -S3Region 'eu-west-1' -S3AccountId '123456789012' -S3Prefix "daily/$tenant"
```

To change destinations, remove the service and reinstall with all the destinations you want to keep. Use `-S3Format json` only if you intend to write readable JSON. After reinstalling, an Administrator must review the destinations under **Configuration**, select the ones to use and save shared settings. If a previously selected destination is missing, Backup Operators cannot edit the schedule until then. Save a separate recovery index for each one. Pending copies stay with their original destination. Restore that destination to finish delivery or confirm discard separately.

If you reinstall with `-EnableRoles` over saved role assignments, the installer adds your named Administrator group, retains the other assignments and records an access reset. Check **Access** and **Activity** after installation.

### Configure the service

In **Settings > Storage and recovery > Shared administration**, select the tenant and connect. Under **Configuration**, set the scope and retention. Save shared settings with the schedule paused. This publishes the connection for colleagues. For Azure, use a profile set up with the service’s storage account. Save the service recovery key in a vault for encrypted backups or copies. Save the public certificate, upload it to the Backup Reader registration, enter its client ID and select **Verify with Microsoft**.

<figure class="docs-screenshot" data-focus="0.84 61.79 24.3 5.46">
  <a href="/images/screenshots/shared-configuration.webp" aria-label="Open full-size screenshot of the Administrator’s Configuration tab with a verified certificate, client ID and retention">
    <img src="/images/screenshots/shared-configuration.webp" alt="The Administrator’s Configuration tab with a verified certificate, client ID and retention" width="1436" height="1612" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the client ID before you verify the service identity. Save any changes to retention or backup scope.</figcaption>
</figure>

### Set the schedule

Pause personal schedules in every profile and check for duplicate Azure Automation runs. Under **Schedule**, choose the time and time zone, select **Run while users are signed out** and save. Check **Last successful backup** in **Status** after the first run.

<figure class="docs-screenshot" data-focus="0.84 46.54 30.92 7.37">
  <a href="/images/screenshots/shared-operator-schedule.webp" aria-label="Open full-size screenshot of the Backup Operator’s Schedule tab with daily backups enabled">
    <img src="/images/screenshots/shared-operator-schedule.webp" alt="The Backup Operator’s Schedule tab with daily backups enabled" width="1436" height="868" loading="lazy" decoding="async" />
  </a>
  <figcaption>A Backup Operator can change the timing. Ask an Administrator to change what the schedule backs up.</figcaption>
</figure>

**Run now** and scheduled runs use the same policy. If the service cannot read that policy, both stop. An Administrator must check the scope, schedule, retention and copy destination and save the policy again.

### Set service notifications

As an Administrator, open **Notifications**. Select **Add channel** for each webhook or Teams workflow. Include every destination you want to keep. The service shows the host and whether a secret is set. Keep full addresses and secrets in a vault. Use **Clear all channels** and confirm to stop all service deliveries.

<figure class="docs-screenshot" data-focus="17.2 88.37 23.26 10.23">
  <a href="/images/screenshots/shared-notifications.webp" aria-label="Open full-size screenshot of the service Notifications tab with a saved webhook and a blank channel form">
    <img src="/images/screenshots/shared-notifications.webp" alt="The service Notifications tab with a saved webhook and a blank channel form" width="1436" height="860" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Replace all channels only when the list is complete. Re-enter the existing webhook if you want to keep it.</figcaption>
</figure>

Shared webhooks and Teams workflows need direct outbound HTTPS. For every attempt, the service checks all resolved addresses and connects to a checked public address. It refuses private, loopback, link-local, metadata and reserved addresses, and follows no redirects. A proxy that resolves names on your behalf is unsupported. Personal alerts retain their usual network settings.

## Give a colleague access

### 1. Check the Windows account

Connect in **Shared administration** as an Administrator. In **Access**, select **Add assignment**. Enter a local name such as `CONTOSO-PC\Backup Team`, a domain name such as `CONTOSO\Backup Team`, or an Entra object ID or SID. Choose **Check account** and verify the security identifier (SID). Broad groups such as Everyone and Domain Users are refused.

<figure class="docs-screenshot" data-focus="0.84 24.84 19.92 5.75">
  <a href="/images/screenshots/shared-administrator.webp" aria-label="Open full-size screenshot of the Access tab with Windows accounts, group assignments and last sign-in times">
    <img src="/images/screenshots/shared-administrator.webp" alt="The Access tab with Windows accounts, group assignments and last sign-in times" width="1436" height="1530" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check for existing group grants before adding an individual assignment.</figcaption>
</figure>

Prefer a local or domain group over an Entra SID. We have not tested domain groups or Entra groups in a Windows sign-in. After changing membership, sign out of Windows and back in. An Entra user or group matches only if Windows includes its enabled SID in the sign-in token. The service never looks up membership in Microsoft Graph. Check when the SID was last seen. If it never appears, use a local or domain group.

### 2. Choose the role and workloads

Select one role and at least one workload. Leave both sensitive permissions off unless needed. Add another assignment for a second role.

<figure class="docs-screenshot" data-focus="0.84 65.58 9.54 5.06">
  <a href="/images/screenshots/shared-add.webp" aria-label="Open full-size screenshot of the assignment editor with Viewer and only Intune selected">
    <img src="/images/screenshots/shared-add.webp" alt="The assignment editor with Viewer and only Intune selected" width="1436" height="1226" loading="lazy" decoding="async" />
  </a>
  <figcaption>For a colleague who only needs to inspect Intune backups, choose Viewer and Intune. Leave raw export off.</figcaption>
</figure>

### 3. Review and confirm

Select **Review**. Check the SID, role, workloads and any sensitive permissions under **Added** or **Removed**. Choose **Confirm** to save. You must retain an Administrator assignment for your own Windows account or one of your enabled groups.

<figure class="docs-screenshot" data-focus="4.46 66.55 37.19 11.03">
  <a href="/images/screenshots/shared-confirm.webp" aria-label="Open full-size screenshot of the confirmation summary for a Viewer with raw export added">
    <img src="/images/screenshots/shared-confirm.webp" alt="The confirmation summary for a Viewer with raw export added" width="1436" height="562" loading="lazy" decoding="async" />
  </a>
  <figcaption>This example grants access to original files and unredacted values. Clear that permission and review again if it was unintended.</figcaption>
</figure>

Send your colleague the server name, tenant ID, expected role and workloads. Tell them to sign in with their own accounts. Keep the service key and storage credentials private.

## Join on the same server

Sign in to Windows on the service host. If this tenant is already connected in your profile, go straight to **Shared administration**. Otherwise choose **Connect your tenant**. On **How do you want to connect?**, expand **Join this computer’s shared setup**, enter the tenant ID and choose **Load setup and continue to sign-in**. Sign in with your own Microsoft account. If setup is missing, ask the Administrator to save shared settings first.

<figure class="docs-screenshot" data-focus="38.83 71.61 22.21 3.82">
  <a href="/images/screenshots/shared-join.webp" aria-label="Open full-size screenshot of the expanded Join this computer’s shared setup option on the Windows Connect step">
    <img src="/images/screenshots/shared-join.webp" alt="The expanded Join this computer’s shared setup option on the Windows Connect step" width="2112" height="1624" loading="lazy" decoding="async" />
  </a>
  <figcaption>In the new admin’s Windows profile, enter the tenant ID and select Load setup and continue to sign-in. The ID shown is an example.</figcaption>
</figure>

### Check your rights

Open **Settings > Storage and recovery > Shared administration**. Select the tenant and connect. In **Status > Your access**, check the Windows account, SID, permissions for both workloads and sensitive permissions. You see the combined rights from every matching assignment.

<figure class="docs-screenshot" data-focus="3.2 67.97 26.88 7.14">
  <a href="/images/screenshots/shared-viewer.webp" aria-label="Open full-size screenshot of the Viewer’s access to both workloads with no sensitive permissions">
    <img src="/images/screenshots/shared-viewer.webp" alt="The Viewer’s access to both workloads with no sensitive permissions" width="1436" height="868" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check Sensitive permissions before opening a backup. This Viewer cannot export the key or raw files.</figcaption>
</figure>

### Check a Viewer’s history

In **Backup & Restore > History**, select a shared backup. Check **Backup Details**. A hidden change summary does not mean nothing changed. Select **View Changes** to inspect what you can read. The service checks each file as you open it. You do not need direct access to storage. **Copy service history** is unavailable with roles.

<figure class="docs-screenshot" data-focus="48.8 18.85 14.71 18.03">
  <a href="/images/screenshots/shared-history.webp" aria-label="Open full-size screenshot of the Backup Details panel showing Hidden · Not compared and disabled Download and Restore buttons">
    <img src="/images/screenshots/shared-history.webp" alt="The Backup Details panel showing Hidden · Not compared and disabled Download and Restore buttons" width="2080" height="488" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select View Changes for visible settings. Point to the disabled Restore from this backup button. Its tooltip says “Requires Restore Operator for the selected workloads.”</figcaption>
</figure>

### Check a Restore Operator’s workload

Remapping or recreating a missing assignment group requires Restore Operator for Entra ID. With Intune access alone, the wizard keeps the original group ID. The assignment cannot reach a deleted group.

Before restoring, check the **Restore** entry for the intended workload and your [Microsoft write permissions](/getting-started/requirements/#admins-who-use-tenuvault). Do not start a restore just to check your access.

<figure class="docs-screenshot" data-focus="3.2 55.07 49.16 7.14">
  <a href="/images/screenshots/shared-restore.webp" aria-label="Open full-size screenshot of the Restore Operator’s access with Restore for Intune and no Entra ID permissions">
    <img src="/images/screenshots/shared-restore.webp" alt="The Restore Operator’s access with Restore for Intune and no Entra ID permissions" width="1436" height="868" loading="lazy" decoding="async" />
  </a>
  <figcaption>This account can restore Intune items. It cannot restore Entra ID or Conditional Access items.</figcaption>
</figure>

With one workload, open **History**, choose a shared backup and select an item from that workload. Compare, drift scans, reports, documentation and Local MCP searches use the same permission boundary. Folders outside your access are omitted from comparisons. A different personal Azure storage account needs both workloads for a whole-backup view because the service cannot filter it.

An Intune Restore Operator can apply supported Intune change sets without a Backup Operator assignment. The desktop must first save and check a safety backup using the signed-in connection. If that connection cannot write to backup storage, the change stops. Choose writable storage and try again. A safety backup grants no separate **Run now** permission.

## Review activity

As an Auditor or Administrator, open **Activity** and select **Refresh**. Check the time, Windows account and SID, action, result and count. Compare the removed and added assignments, including any sensitive permissions. Repeated refusals can appear together. Use **Next** for older entries. See the [audit trail](/audit-log/) for tenant events.

<figure class="docs-screenshot" data-focus="2.79 44.36 49.37 4.48">
  <a href="/images/screenshots/shared-activity.webp" aria-label="Open full-size screenshot of the Auditor’s Activity tab showing a group change from Viewer to Backup Operator and three refused runs">
    <img src="/images/screenshots/shared-activity.webp" alt="The Auditor’s Activity tab showing a group change from Viewer to Backup Operator and three refused runs" width="1436" height="1384" loading="lazy" decoding="async" />
  </a>
  <figcaption>Match the SID under Removed and Added to see which group changed roles. The account above it made the change.</figcaption>
</figure>

## Remove an admin

Remove their direct assignments in **Access** and remove them from every group that still grants access. End old Windows sessions so group changes take effect. For an urgent removal, revoke the group assignment too and reassign the remaining members. The service checks assignments on the next request. The desktop can cache rights for up to 10 seconds. Restores, exports and access edits always ask again. **Disconnect** leaves roles in force.

Check **Activity** for the removal and verify access from a fresh sign-in. Revoke Microsoft roles, app sign-in, Azure roles, SAS, storage keys, S3 permissions, file shares and access on other computers separately. Rotate shared credentials where needed. Retrieve or securely dispose of exported keys and raw files. Removing a role cannot recall a copy or stop an old key from opening matching files.

## Limit access outside TenuVault

:::caution[Anyone with independent storage access can bypass these limits]
A Blob data role with read access, an account key or a shared access signature (SAS) can expose Azure backups directly, including secrets. Azure encrypts them at rest. TenuVault adds no encryption to new Azure backups. File permissions can let someone copy local backups and secondary copies. The matching key can unlock encrypted files.

New S3 destinations use TenuVault encryption by default. Existing formats stay unchanged on update. Anyone with bucket read access can read opt-in S3 JSON copies, including secrets, regardless of TenuVault roles. For restricted users, limit bucket access or use the encrypted format and keep the recovery key separate.
:::

Windows administrators, SYSTEM and anyone who can replace the app or service control the computer. Microsoft admin roles still work in the portal and through Microsoft Graph. Roles here apply only to this tenant on this computer. They cannot control a separate installation elsewhere.

Start with these rights for the person. Give storage access to the service identities as described [in the storage instructions](/getting-started/multiple-admins/#3-grant-storage-access). Keep Windows administration separate.

| Role | Microsoft access for the person | Azure Blob role | Service or copy folder rights | Service recovery key |
| --- | --- | --- | --- | --- |
| Viewer | Sign-in only for saved history. Add read access only for live checks. | None | None | None |
| Backup Operator | Sign-in only for service runs. The service uses its Backup Reader. | None | None | None |
| Restore Operator | Only the [write permissions](/getting-started/requirements/#admins-who-use-tenuvault) for the items to restore | None | None | None |
| Auditor | Sign-in only for saved activity | None | None | None |
| Administrator | Sign-in for service settings. Delegate registration and consent to the setup admin. | None for service management | None | Can export. Keep the saved copy in a protected vault. |

## What stays in each profile

The service shares the schedule, backup scope, retention, approved copy destination, service notifications, connection details, role assignments, activity and backup history. Each Windows profile keeps its own Microsoft sign-in, preferences, personal schedule, local backups and key, personal alerts, change watching and Local MCP setup. A settings export carries no assignments, channel secrets or recovery keys.

If you have a personal secondary destination but no Administrator assignment, TenuVault skips the copy and warns you in the backup job log.

Every role can view, edit and turn off personal alerts and change watching in its Windows profile, manage channels and rules, and review or retry its own deliveries. Alerts from shared history show only the data that role can read. Updating or pausing the Azure watcher requires Administrator access. Copying rules requires Administrator access in each governed tenant. Deploying the watcher also requires Restore Operator access to both workloads.

## History and recovery limits

Very old backups may lack the tenant ID, backup folder or item inventory the service needs to verify them. Open these backups with direct storage access. When neither the manifest nor the ownership marker identifies the tenant, History counts an unreadable backup without showing its date or name.

If a shared backup is unavailable, you can still open intact backups. History uses the backup manifest to list items. Comparisons can skip files with matching fingerprints. The service verifies each file when you open it. If an Azure file fails verification, you can still use the other items. A local backup that the encrypted store has flagged as damaged remains unavailable. An unfinished run can appear in history before it has any readable items. Ask the host administrator to check the original storage. The audit log reports unreadable files alongside the events it could read.

You can cancel a scan and start another one. The desktop retries busy reads and restarts expired reads automatically.

Shared retention applies to the service account. Cleanup waits if the desktop cannot verify the setting.

On a computer governed by roles, entering the source tenant ID without signing in still requires both workloads for raw recovery. In roles mode, an Administrator can approve each service destination, save its recovery index and check desktop bucket settings. To save a desktop recovery index, open an index, verify a copy or import it locally, grant **Export raw files and unredacted values** for both workloads. Importing or exporting a recovery key requires **Export recovery key**.

## Recover Administrator access

If no Administrator can connect, a Windows administrator can add a trusted group. In elevated Windows PowerShell in `resources\managed`, run the following command.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'Windows recovery group'
.\Install-TenuVaultService.ps1 -TenantId $tenant -ResetAccess -AdministratorGroup $group
```

The service keeps existing assignments and records the reset. Sign in as a group member, verify **Access** and **Activity**, restore the regular Administrator assignment and remove any temporary access from a regular Administrator account.

## If the license expires

Save the service recovery key in a secure place before the license expires. You cannot export it after expiry. Roles stay in force. You can still check status, read existing history and activity within your permissions, and remove access. Renew Pro or Enterprise to add rights, change the policy or run shared backups. Check the service expiry after reconnecting a licensed desktop.

## Recover a retained service snapshot

The installer names a `switch-…`, `install-…` or `failed-…` folder under `%ProgramData%\TenuVaultBackup-<tenant ID>`. Treat it as secret. It can contain the protected service key in `service.key`, encrypted state in `state.bin`, the database with queued copies, SQLite sidecars and deployment settings. The folder inherits access from the service data directory. Local Administrators, SYSTEM and the tenant’s service account can read it. A TenuVault role alone gives no file access. Keep it on the original host with those permissions and never attach it to a support request.

- **Failed worker state** — A `failed-…` folder preserves changes made during a startup that was rolled back. Check for new queued copies before removing it. Keep this generation separate from the pre-change snapshot.
- **Cleanup warning after success** — Check the service mode, access and backup history. Once the file lock clears, delete only the snapshot folder named in the warning. Leave the live files in place.
- **New data preserved or incomplete snapshot** — The folder may hold the only copy of a newly created key or database. Keep both sets of files and get help identifying the matching set before restarting. Never combine a key and database from different installations.

### Recover an interrupted switch or installation

A role switch stops and disables the service before writing `rollback.json` or changing permissions, deployment or registration. A new installation creates a disabled service. The installer renames the manifest to `rollback.started.json` when all changes are in place, before enabling startup. If a checked start fails, it disables and stops the service and restores the pending marker before touching any live data. A verified rollback also retires the pending marker before enabling startup.

**If the service is running and healthy, keep the current state.** Check the mode, permissions, history, latest backup and queue. Leave the live database and keys in place. A `rollback.started.json` or `rollback.complete.json` file does not block future changes. If an earlier installer left a stale `rollback.json` beside a verified healthy service, use the actual snapshot path and run only this command block in elevated PowerShell.

```powershell
$snapshot = 'C:\ProgramData\TenuVaultBackup-<tenant ID>\switch-<snapshot ID>'
Rename-Item -LiteralPath "$snapshot\rollback.json" -NewName 'rollback.complete.json' -ErrorAction Stop
```

**If startup is disabled with a started or completed manifest, or a `switch-…` folder without a manifest**, verify the installed configuration, permissions and files before enabling startup. A switch can stop after disabling startup but before publishing `rollback.json`. A leftover `rollback.tmp` is ignored. Compare live files with saved copies and check the original start mode in the matching trusted manifest (`StartMode`) or the host’s configuration records. The installer defaults to automatic. Use `sc.exe config <service-name> start= <mode>` with `auto`, `delayed-auto`, `demand` (manual) or `disabled` as appropriate. Start the service only if it should be running. Do not replace working data with an older snapshot. If the state is unclear, keep all copies and seek help before making changes.

**If the pending manifest is damaged**, restore a trusted copy if available. Otherwise, compare SHA256 hashes of the live deployment, key, state, database and sidecars with the saved copies. Preserve any differences under the same restricted permissions. Only after verifying the entire set and the registration independently, move the damaged manifest aside under those permissions. If you cannot establish which files belong together, seek help before proceeding.

**Only for a confirmed partial installation or rollback with a pending manifest**, follow these steps.

1. Stop and disable the service if present and wait for its worker to exit. For a failed new installation, use `-Remove` to remove its registration. This leaves the snapshot intact. Installation, updates (including automatic updates) and access changes refuse an unfinished recovery when the files or registration differ.
2. Keep the snapshot and any `failed-…` folders. **Set aside differing live files and files marked `Absent` first**, under the same restricted permissions. They may contain the failed worker’s only queue. Recover missing originals from a trusted backup. Older snapshots without a manifest require manual verification of the full set.
3. For each original in `Files`, compare the SHA256 hash at `Path` with `Hash`. Restore missing files from the verified copy at `Saved`. Restore `deployment.json`, `service.key` and `state.bin` before `managed.sqlite` and its saved sidecars. Leave absent sidecars out.
4. Verify the recorded service command line (`Image`), Backups permissions (`BackupsAcl`) and `StartMode` against your original configuration. Use the actual snapshot path in the first line below. Run the block in elevated Windows PowerShell. It verifies files, restores the existing registration and permissions, marks recovery complete and restarts only if `WasRunning` was true. If the registration was removed, reinstall with the original deployment options after recovery.

```powershell
$snapshot = 'C:\ProgramData\TenuVaultBackup-<tenant ID>\switch-<snapshot ID>'
$ErrorActionPreference = 'Stop'
$root = Split-Path $snapshot -Parent
$name = Split-Path $root -Leaf
$r = Get-Content -LiteralPath "$snapshot\rollback.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($r.Files.Count -ne 7) { throw 'Incomplete file list.' }
foreach ($file in $r.Files) {
    if ($file.Absent) {
        if (Test-Path -LiteralPath $file.Path) { throw "Set aside $($file.Path)." }
    } elseif ((Get-FileHash -LiteralPath $file.Path -Algorithm SHA256).Hash -cne $file.Hash) {
        throw "Check $($file.Path)."
    }
}
$service = Get-CimInstance Win32_Service -Filter "Name='$name'"
if ($service) {
    if (!$r.Image -or $service.State -ne 'Stopped' -or $service.StartMode -ne 'Disabled') { throw 'Remove a failed installation or stop and disable the service first.' }
    $result = Invoke-CimMethod -InputObject $service -MethodName Change -Arguments @{PathName=[string]$r.Image}
    if ($result.ReturnValue -ne 0) { throw 'Registration change failed.' }
    $acl = Get-Acl -LiteralPath "$root\Backups"
    $acl.SetSecurityDescriptorSddlForm($r.BackupsAcl)
    Set-Acl -LiteralPath "$root\Backups" -AclObject $acl
    if ((Get-CimInstance Win32_Service -Filter "Name='$name'").PathName -cne $r.Image -or (Get-Acl -LiteralPath "$root\Backups").Sddl -cne $r.BackupsAcl) { throw 'Check registration and permissions.' }
}
Rename-Item -LiteralPath "$snapshot\rollback.json" -NewName 'rollback.complete.json'
if ($service) {
    & sc.exe config $name start= $r.StartMode
    if ($LASTEXITCODE) { throw 'Start mode change failed.' }
    if ($r.WasRunning) { Start-Service -Name $name }
}
```

After recovery, verify the mode, assignments and access to an existing backup. Delete the retained folder and temporary recovery copies once you have verified recovery.

## Troubleshoot by message

**A colleague changed access.** Record what you intended to change. Select **Reload** beside the message. This discards the draft. Check the new assignments before reapplying your change.

<figure class="docs-screenshot" data-focus="69.22 79.17 11.84 18.33">
  <a href="/images/screenshots/shared-stale.webp" aria-label="Open full-size screenshot of the access conflict message with Reload beside the draft warning">
    <img src="/images/screenshots/shared-stale.webp" alt="The access conflict message with Reload beside the draft warning" width="1436" height="480" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Reload beside the message to see your colleague’s changes before editing again.</figcaption>
</figure>

| Message | What to check |
| --- | --- |
| Access denied by the Windows service. | Check your SID, enabled groups, role and workloads. Sign back in after group changes. |
| Choose a valid Windows or Entra principal. | Check the domain and account name or object ID. Avoid broad groups and duplicate assignments. |
| Keep an Administrator assignment for your own Windows account or group. | Add and verify another Administrator grant for yourself before removing the old one. |
| Access changed. Reload before saving. | Select **Reload**, review your colleague's changes and reapply yours. |
| Policy changed. Reload before saving. | Select **Reload shared settings** and check scope and timing again. |
| Cannot verify Windows service access. Check the service and try again. | Check that the tenant service is running and the desktop and service versions are compatible. Retry the connection. |
| The service cannot read the saved policy. Ask an Administrator to save it again. | Have an Administrator review the scope, schedule and retention before saving again. |
| The service could not verify this backup file. | Check the original backup and its integrity before using it. Hidden values cannot be restored. |
