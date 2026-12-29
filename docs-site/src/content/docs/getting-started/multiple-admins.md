---
title: "Work with other admins in one tenant"
description: Share a Windows backup service, assign roles or connect separate computers to the same Azure backups.
---

<!-- nightly-0.7 -->

Use [one Windows service](#share-a-schedule-on-one-windows-computer) for a shared schedule and [individual roles](#give-each-admin-a-role). For separate computers with direct Azure access, start at [What the admins share](#what-the-admins-share). Everyone signs in with their own account.

## Share a schedule on one Windows computer

Pro and Enterprise admins can manage one tenant schedule from separate Windows profiles. The optional service runs while everyone is signed out. Each operator signs in personally for manual actions and restores.

The commands below use the original **operators** mode. Individual roles require a nightly build after 0.7.0. For different permissions, follow [Install with roles](#install-with-roles) instead.

:::caution[Choose a dedicated operator group]
Operators can export the service recovery key and change the schedule. Create a dedicated local or domain group and add only trusted administrators. The installer accepts groups with a relative ID of 1000 or higher and the built-in Administrators group.
:::

### 1. Check prerequisites

Install TenuVault for all users under `Program Files`. Reserve **512 MiB per tenant** for the private app copy and **512 MiB extra per machine** to stage one update at a time. Allow additional space for backups, queued copies and logs.

The release installer script is signed. If your organization enforces AllSigned, trust the publisher for both the installing administrator and SYSTEM. Application control must allow the signed script to run in Full Language mode. Constrained Language Mode blocks the Windows access control and file operations it uses.

### 2. Install the tenant service

In elevated Windows PowerShell, open the installation's `resources\managed` directory. Enter the tenant ID and the name of your dedicated Windows group. Choose one installation command below.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'Windows operator group'
```

**Local storage with an optional secondary folder**

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -SecondaryFolder 'E:\Offsite'
```

Use an existing folder. Omit `-SecondaryFolder` to skip secondary copies.

**Amazon S3 secondary copies**

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -S3Bucket 'contoso-archive' `
  -S3Region 'eu-west-1' -S3AccountId '123456789012' -S3Prefix "daily/$tenant"
```

Replace the example bucket, region, account ID and prefix. The default `-S3Format json` lets anyone with read access to the objects see the backup contents, including sensitive settings. Add `-S3Format encrypted` to encrypt with the service's recovery key. Older deployments with no saved format stay encrypted on update. When reinstalling, pass the format you want for future copies. Existing copies stay as they are.

Use `-S3KmsKey` for optional AWS KMS encryption at rest with either format. To select a service profile or configuration file, use `-AwsProfile` or `-AwsConfigFile`. Use an existing config file under Program Files. Administrators or Windows must control the file and its parent folders.

**Azure primary storage**

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -AzureStorageAccount 'contosostorage'
```

Replace the example account with the same account used in each desktop profile to share live history. You can add the folder or S3 options above.

### 3. Grant storage access

* **Folder**. Grant `NT SERVICE\TenuVaultBackup-<tenant-guid>` read and modify rights to the secondary folder. For a UNC share, grant share and file permissions to the domain computer account. Mapped user drives are unavailable when signed out.
* **S3**. Give the service credentials, such as a workload role, with read and write access to the prefix. An interactive user's AWS profile is separate. See [Secondary copies](/settings/#secondary-copies).
* **Azure**. Provision the containers and grant the application's Backup Reader access to read and create blobs. The service cannot prune Azure backups.

### 4. Enroll the first operator

<figure class="docs-screenshot" data-focus="25.2 72.5 22.6 14.8">
  <a href="/images/screenshots/shared-connect.webp" aria-label="Open full-size screenshot of the Shared administration card on Windows with Contoso selected and Connect to this computer’s service">
    <img src="/images/screenshots/shared-connect.webp" alt="The Shared administration card on Windows with Contoso selected and Connect to this computer’s service" width="2384" height="606" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the tenant name before you connect to the Windows service. Each tenant has its own service on this computer.</figcaption>
</figure>

1. Open **Settings** > **Storage and recovery** > **Shared administration** and connect. Save a paused policy with the intended workloads and scope. This publishes the desktop app registration for other operators. For Azure, use a profile configured for the service’s storage account the first time. Later saves from other profiles keep those storage details. Save again after changing the registration or tenant name.
2. Save the service recovery key separately from the backups if you use local primary storage, a secondary folder or encrypted S3 copies. An Azure primary with readable JSON copies needs no TenuVault recovery key. Save the public certificate, upload it to the read-only Backup Reader registration and verify its client ID with Microsoft. The service keeps its own private key.
3. Pause personal schedules in each profile and check Azure Automation for duplicate runs. Set the time, time zone and retention. Enable the approved destination if desired. Saving with copies enabled writes and reads back a small `.check` file. Enable the shared schedule and save.

<figure class="docs-screenshot" data-focus="3.7 53.9 22.1 4.5">
  <a href="/images/screenshots/shared-schedule.webp" aria-label="Open full-size screenshot of the shared Windows schedule with Run while users are signed out selected and a daily start at 02:00">
    <img src="/images/screenshots/shared-schedule.webp" alt="The shared Windows schedule with Run while users are signed out selected and a daily start at 02:00" width="2048" height="1334" loading="lazy" decoding="async" />
  </a>
  <figcaption>After you verify the service identity and pause personal schedules, select Run while users are signed out. This example uses the Berlin time zone.</figcaption>
</figure>

### 5. Verify the schedule and hand off

Reload shared settings. If another request is keeping the service busy, wait a moment and select **Retry connection**. Check the service licence expiry and, after the first scheduled run, **Last successful backup**. A recent service check alone does not confirm a backup. Open a licensed, connected desktop periodically to renew the licence. In operators mode, review **Recent service operations** for changes by Windows SID. After an interrupted run, check storage before starting a replacement. Later scheduled slots continue automatically.

<figure class="docs-screenshot" data-focus="5.3 55.4 14.5 3.8">
  <a href="/images/screenshots/shared-status.webp" aria-label="Open full-size screenshot of the shared Windows service status with separate times for the last service check and last successful backup">
    <img src="/images/screenshots/shared-status.webp" alt="The shared Windows service status with separate times for the last service check and last successful backup" width="2048" height="1296" loading="lazy" decoding="async" />
  </a>
  <figcaption>Compare Last successful backup with the expected run time. In this example, the service checked in again after the backup finished.</figcaption>
</figure>

The next operator selects **Join this computer’s shared setup**, enters the tenant ID and signs in. Reload shared settings before editing. A stale revision cannot overwrite a colleague's changes.

<figure class="docs-screenshot" data-focus="38.7 71.8 22.5 3.8">
  <a href="/images/screenshots/shared-join.webp" aria-label="Open full-size screenshot of the expanded Join this computer’s shared setup option on the Windows Connect step">
    <img src="/images/screenshots/shared-join.webp" alt="The expanded Join this computer’s shared setup option on the Windows Connect step" width="2112" height="1624" loading="lazy" decoding="async" />
  </a>
  <figcaption>In the next operator’s Windows profile, enter the tenant ID and select Load setup and continue to sign-in. The ID shown is an example.</figcaption>
</figure>

**Local history in operators mode**. Without Azure, service backups live under `%ProgramData%\TenuVaultBackup-<tenant-guid>\Backups`. Operators can read the encrypted files. Save the desktop's own recovery key before importing the service recovery key. Choose **Copy service history** to verify and copy the backups into this profile. Repeat to pick up later runs.

**Retention in operators mode**. Connected desktops keep the longer of the personal and shared Azure retention periods. Either setting can keep all backups. Cleanup waits during a temporary service outage, a run or a pending read from any copy destination. After 24 unsuccessful source reads, automatic retries stop and retention stays paused. Check access, then retry or explicitly discard unfinished copies. Removing the service or losing operator access disconnects this profile on the next check. Use **Disconnect** to stop checking shared retention and schedule conflicts in this profile. The shared schedule keeps running. Align retention separately on desktops that have never connected to the service.

### Keep a recovery index

After a verified copy, choose **Save service recovery index** in **Shared administration** or **Save recovery index** in **Secondary copies** for desktop backups. Save a fresh index after new copies and before changing the format, KMS key or destination or stopping copies. Each index lists the current destination, verified backup IDs, UTC capture dates and exact catalog names. The index is a JSON file for both formats. It contains no recovery key.

If Windows cannot restrict the key or index to your account, select **Choose another location**. Use **Save here anyway** only if you control access to the destination. Anyone with access can read the file.

Store the index off the computer in a protected location separate from the backups and any recovery key. On a replacement computer, import the matching recovery key for encrypted copies. Open [Recover a backup](/settings/#recover-a-backup), select **Import recovery index** and choose the capture you want. S3 recovery uses the desktop user's AWS credentials and needs no bucket listing permission. Use **Verify recoverability** to test access and check the data without importing a backup.

### Upgrade or remove

Windows keeps the service host, app and license verification keys up to date from the machine-wide TenuVault installation. One **TenuVault Backup Service Updates** task runs as SYSTEM at startup and every four hours. The all-users setup installer also requests an immediate check. MSI and background updates can take until the next check. Keep the desktop installed in the same location.

The task installs only newer versions from the same verified publisher. It compares the full version, including the nightly build number. For example, a newer 0.7.0 nightly replaces an older one, and stable 0.7.0 replaces any 0.7.0 nightly. The task skips equal versions and downgrades.

Each tenant service restarts separately. Windows keeps the previous copy until the new worker answers a health check and restores it if startup fails. Open **Shared administration** and reload settings to see the running version and the time, target version and result of the last update attempt.

To retry immediately, run the task in Task Scheduler. With roles, use a version that supports roles. For a manual repair, a deliberate downgrade or a move to a new installation directory, open the trusted installation's `resources\managed` directory in elevated Windows PowerShell and run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Update`. This replaces the tenant's service even when the version is the same or older and registers the task at that location. A later check can upgrade the service again.

Before uninstalling the desktop, run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Remove` for each tenant. Removal keeps encrypted state and backup data. Removing the last service deletes the update task. Finish or explicitly discard outstanding copies before changing destinations. Reinstall with the new options and save the revised policy. A change of primary storage pauses the schedule. Save the service recovery key again before resuming local backups or encrypted secondary copies.

## Give each admin a role

<!-- nightly-roles -->

On one Windows computer, use **roles** to give people different access to a tenant. The service reads shared backups for them. They can open **History** without direct access to storage. **Copy service history** is unavailable with roles.

Very old backups may lack the tenant ID, backup folder or item inventory the service needs to verify them. Open these backups with direct storage access. When neither the manifest nor the ownership marker identifies the tenant, History counts an unreadable backup without showing its date or name.

If a shared backup is unavailable, you can still open intact backups. History uses the backup manifest to list items. Comparisons can skip files with matching fingerprints. The service verifies each file when you open it. If an Azure file fails verification, you can still use the other items. A local backup that the encrypted store has flagged as damaged remains unavailable. An unfinished run can appear in history before it has any readable items. Ask the host administrator to check the original storage. The audit log reports unreadable files alongside the events it could read.

You can cancel a scan and start another one. The desktop retries busy reads and restarts expired reads automatically.

Shared retention applies to the service account. Cleanup waits if the desktop cannot verify the setting.

The service shares the schedule, backup scope, retention, approved copy destination, service notifications, connection details, role assignments, activity and backup history. Each Windows profile keeps its own Microsoft sign-in, preferences, personal schedule, local backups and key, personal alerts, change watching and Local MCP setup. A settings export carries no assignments, channel secrets or recovery keys.

Every role can view, edit and turn off personal alerts and change watching in its Windows profile, manage channels and rules, and review or retry its own deliveries. Alerts from shared history show only the data that role can read. Updating or pausing the Azure watcher requires Administrator access. Copying rules requires Administrator access in each governed tenant. Deploying the watcher also requires Restore Operator access to both workloads.

### Choose a role and workload

Every role can check status and list backup names, dates and results. The table shows what else each role includes.

| Role | Additional access |
| --- | --- |
| Viewer | Read saved settings, compare backups and view reports. Secret values and unsupported fields are hidden. Comparisons skip hidden values. |
| Backup Operator | Run backups and edit the shared schedule. Cannot change scope or retention. |
| Restore Operator | Read saved settings, compare and view reports. Restore, revert and make supported tenant changes. **Can see real secret values** because restores need them. |
| Auditor | Read activity, the audit trail and compliance evidence. |
| Administrator | Edit the shared schedule, scope, retention, notifications, copies, certificate and connection. Manage access, read the same audit information as an Auditor and export the service recovery key. |

An Administrator needs another assignment to run backups, read saved settings or restore. Administrators can grant themselves access. Check **Activity** for those changes.

Choose **Intune**, **Entra ID** (including Conditional Access), or both. Permissions from all matching user and group assignments add up. If you are a Viewer for Intune and a Restore Operator for Entra ID, you can restore only Entra ID. Reading items, running backups, editing schedules, restoring and exporting raw data depend on workload. A run or schedule change needs every workload in the policy. Actions that cannot be tied to one workload need both. Access management, configuration, audit access and the service key apply to the tenant as a whole.

With one workload, open **History**, choose a shared backup and select an item from that workload. Compare, drift scans, reports, documentation and Local MCP searches use the same permission boundary. Folders outside your access are omitted from comparisons. A different personal Azure account needs both workloads for a whole-backup view because the service cannot filter it.

An Intune Restore Operator can apply supported Intune change sets without a Backup Operator assignment. The desktop must first save and check a safety backup using the signed-in connection. If that connection cannot write to backup storage, the change stops. Choose writable storage and try again. A safety backup grants no separate **Run now** permission.

**Run now** and scheduled runs use the same policy. If the service cannot read that policy, both stop. An Administrator must check the scope, schedule, retention and copy destination and save the policy again.

Review the two **Sensitive permissions** separately.

* **Export recovery key** lets someone save the service key and unlock matching encrypted copies elsewhere. Administrator always includes this permission. You can add it to another role.
* **Export raw files and unredacted values** allows exports of original files and archives for the selected workloads. Someone who can read the items can also see unmasked values. No role includes raw export by default. Give the person read access too if they need to open the items.

In roles mode, an Administrator can approve a service destination, save its recovery index and check desktop bucket settings. To save a desktop recovery index, open an index, verify a copy or import it locally, grant **Export raw files and unredacted values** for both workloads. Importing or exporting a recovery key requires **Export recovery key**.

### Limit access outside TenuVault

:::caution[Anyone with independent storage access can bypass these limits]
A Blob data role with read access, an account key or a shared access signature (SAS) can expose Azure backups directly, including secrets. Azure encrypts them at rest. TenuVault adds no encryption to new Azure backups. File permissions can let someone copy local backups and secondary copies. The matching key can unlock encrypted files.

Anyone with bucket read access can read S3 JSON copies, including secrets, regardless of TenuVault roles. For restricted users, limit bucket access or use the encrypted format and keep the recovery key separate.
:::

Windows administrators, SYSTEM and anyone who can replace the app or service control the computer. Microsoft admin roles still work in the portal and through Microsoft Graph. Roles here apply only to this tenant on this computer. They cannot control a separate installation elsewhere.

Start with these rights for the person. Give storage access to the service identities as described [above](#3-grant-storage-access). Keep Windows administration separate.

| Role | Microsoft access for the person | Azure Blob role | Service or copy folder rights | Service recovery key |
| --- | --- | --- | --- | --- |
| Viewer | Sign-in only for saved history. Add read access only for live checks. | None | None | None |
| Backup Operator | Sign-in only for service runs. The service uses its Backup Reader. | None | None | None |
| Restore Operator | Only the [write permissions](/getting-started/requirements/#admins-who-use-tenuvault) for the items to restore | None | None | None |
| Auditor | Sign-in only for saved activity | None | None | None |
| Administrator | Sign-in for service settings. Delegate registration and consent to the setup admin. | None for service management | None | Can export. Keep the saved copy in a protected vault. |

### Install with roles

PowerShell asks once before installing with roles, switching to roles or resetting access. Review the group and the change before answering Yes. Answer No to leave the service unchanged. Add `-WhatIf` to preview the change.

Complete [the prerequisites](#1-check-prerequisites). Create a dedicated local or domain group for service Administrators. Add the first admin and have them sign out of Windows and back in. In elevated Windows PowerShell, open the installation's `resources\managed` folder. For a new local service run the following command.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'Windows administrator group'
.\Install-TenuVaultService.ps1 -TenantId $tenant -EnableRoles -AdministratorGroup $group
```

For Azure or secondary copies, add the [storage options](#2-install-the-tenant-service) to this command. Omit `-OperatorGroup`. Complete steps 3 to 5 as the first Administrator. Use **Configuration** for storage and the certificate, then **Schedule** for run times. In **Notifications**, enter every webhook or Teams workflow you want to keep. **Replace all channels** replaces the entire list. The service shows the host and whether a secret is set. Keep the full addresses and header values in a vault.

If you reinstall with `-EnableRoles` over saved role assignments, the installer adds your named Administrator group, retains the other assignments and records an access reset. Check **Access** and **Activity** after installation.

Shared webhooks and Teams workflows need direct outbound HTTPS. For every attempt, the service checks all resolved addresses and connects to a checked public address. It refuses private, loopback, link-local, metadata and reserved addresses, and follows no redirects. A proxy that resolves names on your behalf is unsupported. Personal alerts retain their usual network settings.

### Switch an existing service to roles

1. Update the all-users app and service to a version with roles. A normal update keeps the existing mode. Wait for any run or copy to finish. Check the last successful backup, schedule and storage. Confirm you have the recovery key.
2. Record the old operator group and its members. Prepare a separate Administrator group as above. Make sure a member can sign in. In elevated Windows PowerShell, open `resources\managed` and check for `operators`.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'New Windows administrator group'
.\TenuVault.Service.exe mode $tenant
```

![The notice for a service that still uses one operator group](/images/shared-administration/operators-light.png)

3. Choose how to handle the previous group. By default it loses service access unless its members also belong to the new group. To keep full access during handover, append `-KeepOperatorAccess` to the install command below. This gives the old group **all five roles, both workloads and both sensitive permissions**. Either choice removes the old group's direct read grant on the local Backups folder.
4. Review the change and confirm. Use no storage options during the switch. The service restarts. If startup fails, the installer restores the previous registration, file permissions, deployment settings and database. If rollback fails, keep the snapshot folder named in the error for recovery.

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant -EnableRoles -AdministratorGroup $group
.\TenuVault.Service.exe mode $tenant
```

5. Check for `roles`. As a new Administrator, open **Settings > Storage and recovery > Shared administration**. Connect and check **Status**, **Access**, the schedule and **Activity**. Verify that a former operator has only the intended access.
6. If you kept access, assign each person or team their new role first. Check that you retain a separate Administrator assignment. Remove every old group assignment, including its sensitive permissions. Have each person reload and verify their rights. A retained group grant adds to individual grants.

![Administrator reviewing Windows groups, roles and workloads in Access](/images/shared-administration/administrator-light.png)

### Recover a retained service snapshot

The installer names a `switch-…` or `install-…` folder under `%ProgramData%\TenuVaultBackup-<tenant ID>`. Treat it as secret. It can contain the service key state in `state.bin`, the database and deployment settings. The folder inherits access from the service data directory. Local Administrators, SYSTEM and the tenant’s service account can read it. A TenuVault role alone gives no file access. Keep it on the original host with those permissions and never attach it to a support request.

- **Cleanup warning after success** — Check the service mode, access and backup history. Once the file lock clears, delete only the snapshot folder named in the warning. Leave the live files in place.
- **Rollback failure** — Stop the tenant’s service and wait for its worker to exit. Preserve the current files separately under the same restricted permissions. For a complete pre-change snapshot, restore `deployment.json`, `state.bin`, `managed.sqlite` and its saved sidecars together to the parent directory. Move aside any live `-wal`, `-shm` or `-journal` files absent from that snapshot. Check the previous service registration and Backups folder permissions separately. The snapshot does not contain them.
- **New data preserved or incomplete snapshot** — The folder may hold the only copy of a newly created key or database. Keep both sets of files and get help identifying the matching set before restarting. Never combine a key and database from different installations.

After recovery, start the service and verify the mode, assignments and access to an existing backup. Delete the retained folder and temporary recovery copies once you have verified recovery.

### Hand over to another admin

1. In **Access**, select **Add assignment**. Enter a local name such as `CONTOSO-PC\Backup Team`, a domain name such as `CONTOSO\Backup Team`, or an Entra object ID or SID. Choose **Check account** and verify the security identifier (SID). Prefer a dedicated Windows group. Broad groups such as Everyone and Domain Users are refused.
2. Windows supplies group membership at sign-in. After changing membership, sign out of Windows and back in. An Entra user or group matches only if Windows includes its enabled SID in the sign-in token. The service never looks up membership in Microsoft Graph. Check when the SID was last seen. If it never appears, use a local or domain group.
3. Choose the role and workloads. Leave sensitive permissions off unless needed. Select **Review**, check the changes and select **Confirm**.
4. Have the other admin choose **Join this computer’s shared setup**, enter the tenant ID and sign in personally. Under **Status**, check the Windows account and permissions. Verify one expected action, such as opening a saved setting as a Viewer. Check that unrelated controls are absent.

![Checking an account and choosing a role, workloads and sensitive permissions](/images/shared-administration/add-light.png)

![Viewer checking restricted access under Status](/images/shared-administration/viewer-light.png)

![Backup Operator editing the shared schedule](/images/shared-administration/schedule-light.png)

### Remove an admin

Remove their direct assignments in **Access** and remove them from every group that still grants access. End old Windows sessions so group changes take effect. For an urgent removal, revoke the group assignment too and reassign the remaining members. The service checks assignments on the next request. The desktop can cache rights for up to 10 seconds. Restores, exports and access edits always ask again. **Disconnect** leaves roles in force.

Check **Activity** for the removal and verify access from a fresh sign-in. Revoke Microsoft roles, app sign-in, Azure roles, SAS, storage keys, file shares and access on other computers separately. Rotate shared credentials where needed. Retrieve or securely dispose of exported keys and raw files. Removing a role cannot recall a copy or stop an old key from opening matching files.

![Activity showing who changed access and which permissions changed](/images/shared-administration/activity-light.png)

### Recover Administrator access

If no Administrator can connect, a Windows administrator can add a trusted group. In elevated Windows PowerShell in `resources\managed`, run the following command.

```powershell
$tenant = Read-Host 'Tenant ID'
$group = Read-Host 'Windows recovery group'
.\Install-TenuVaultService.ps1 -TenantId $tenant -ResetAccess -AdministratorGroup $group
```

The service keeps existing assignments and records the reset. Sign in as a group member, verify **Access** and **Activity**, restore the regular Administrator assignment and remove any temporary access from a regular Administrator account.

### If the license expires

Roles stay in force. You can still check status, read existing history and activity within your permissions, and remove access. Renew Pro or Enterprise to add rights, change the policy or run shared backups. Check the service expiry after reconnecting a licensed desktop.

### Troubleshoot by message

| Message | What to check |
| --- | --- |
| Access denied by the Windows service. | Check your SID, enabled groups, role and workloads. Sign back in after group changes. |
| Choose a valid Windows or Entra principal. | Check the domain and account name or object ID. Avoid broad groups and duplicate assignments. |
| Keep an Administrator assignment for your own Windows account or group. | Add and verify another Administrator grant for yourself before removing the old one. |
| Access changed. Reload before saving. | Reload **Access**, review your colleague's changes and reapply yours. |
| Policy changed. Reload before saving. | Select **Reload shared settings** and check scope and timing again. |
| Cannot verify Windows service access. Check the service and try again. | Check that the tenant service is running and the desktop and service versions are compatible. Retry the connection. |
| The service cannot read the saved policy. Ask an Administrator to save it again. | Have an Administrator review the scope, schedule and retention before saving again. |
| The service could not verify this backup file. | Check the original backup and its integrity before using it. Hidden values cannot be restored. |

## What the admins share

The rest of this page covers separate computers that access Azure directly. Keep restricted service users out of the groups that grant these storage permissions.

| | How |
| --- | --- |
| App registration | One per tenant. Create it once with the [setup script](/getting-started/app-registration/). Every admin signs in through it with their own account, so you share the client ID, never a secret. Changes are attributed to the admin who made them in the Intune and Entra audit logs. |
| Roles | Each admin needs [the roles for the services they use](/getting-started/requirements/#admins-who-use-tenuvault), including write access for supported restores. For Azure storage, each admin also needs **Storage Blob Data Contributor** and read access (for example **Reader**) on the storage account. The [storage setup script](/getting-started/create-storage-account/) grants both to one admin group. |
| License | The key holder shares the license with the tenant, so the other admins need no key of their own. See [Share the license with your tenant's admins](/licensing/manage/#share-the-license-with-your-tenants-admins). Each tenant can be active on up to 5 installations. |
| Backups | Choose the same storage account in **Your Azure storage account** on every computer. Backups made by one admin appear for all of them, for [drift detection](/drift/), [restore](/restore/) and download. |
| Audit trail | Kept in the same storage account. Admins with [audit trail access](/audit-log/) can see who started each action. |

## Set up a second admin

Each admin needs their own access to the Azure Storage account that holds the backups and audit trail. You can hand over settings with a file or set up the second computer by hand.

To share settings yourself, open **Settings** > **Import and export**, select **Export settings**, tick the tenant and **Include connection details**, and send the file. The file holds the tenant ID, the client ID, the storage account and settings such as the services that are on and what is backed up. It holds no secret or sign-in. See [Import and export](/settings/#import-and-export).

1. Make sure the admin is in the admin group with the roles above, and, if sign-in is restricted, in the group that may sign in. See [Restrict who can sign in](/deploy/#restrict-who-can-sign-in).
2. The admin installs TenuVault, selects **Connect your tenant**. On **How do you want to connect?**, the admin selects **Another admin sent you a setup file?**. See [Set up from a file](/getting-started/connect-tenant/#set-up-from-a-file).
3. They sign in with their own account and review **Check**. On **Storage**, TenuVault automatically checks access to the Azure account from the file.
4. They select **Start first backup**. On **First backup**, they can select **Review settings from the file** to apply services and scope to future backups. The backup schedule starts unticked to avoid duplicate scheduled backups.
5. When the first backup completes, they select **Go to dashboard**.

To set up the second admin by hand instead:

1. Make sure the admin is in the admin group with the roles above, and, if sign-in is restricted, in the group that may sign in. See [Restrict who can sign in](/deploy/#restrict-who-can-sign-in).
2. The admin installs TenuVault and selects **Connect your tenant**. See [Start TenuVault for the first time](/getting-started/first-launch/).
3. They choose **Your own app registration**, then select **I already have an app registration**. They enter the tenant ID and the client ID of the existing app registration and sign in with their own account. An admin who can grant admin consent can select **Set up with Microsoft sign-in** instead: TenuVault finds the existing app registration and uses it. See [Sign in to your tenant](/getting-started/connect-tenant/).
4. On the **Storage** step, they select **Your Azure storage account**, choose the same storage account and wait for **Access confirmed**. Then they select **Start first backup**. No recovery key is needed.
5. The existing backups appear in **Backup & Restore** right away.

## Who is trusted

Treat write access to backup containers as privileged. An admin may restore configuration from those files, including replacing live policies and restoring supported assignments. Backups in Azure are not encrypted by TenuVault: Azure encrypts them at rest, and your role assignments decide who can read and change them. They include the plain-text values of secret OMA-URI settings, so a restore is complete.

* Grant the blob data roles on the storage account only to the group of admins who need that storage access.
* Keep soft delete on for blobs and containers, which the storage setup script turns on. See [Backups in Azure](/security/encryption/#backups-in-azure).

## What stays on each computer

These settings apply when desktops access storage directly.

| | What it means |
| --- | --- |
| Settings | Each profile keeps its own settings. To copy them, use [Import and export](/settings/#import-and-export). |
| Schedules | Each computer has its own [schedule](/backups/schedules/). To avoid duplicate backups, enable only one schedule for the tenant or use the [shared Windows service](#share-a-schedule-on-one-windows-computer) and pause personal schedules. |
| Retention | Each computer has its own **Keep backups for** setting. Agree on the same [retention period](/backups/storage/#retention) because a shorter period can remove Azure backups for everyone. |
| Backup Reader | A Backup Reader certificate belongs to one computer. See [Backup Reader for scheduled backups](/backups/backup-reader/). |
| Sign-in | Each admin's sign-in and token cache stay on their computer. |
| Recovery key | Needed to open encrypted local backups, encrypted secondary copies and older encrypted Azure backups on another device. Readable JSON copies and current Azure backups need no TenuVault recovery key. See [Encryption and recovery key](/security/encryption/). |

## Backups from earlier versions

TenuVault versions before plain Azure backups encrypted each Azure backup with the key of the device that made it. Those backups stay readable on that device, and on any computer that imports its recovery key. On other computers, **Backup & Restore** shows a notice with **Import recovery key** for them, while all newer backups work. Make sure every admin runs the current version: an older version treats the new plain backups as unverified, so it can show and compare them, but cannot replace live policies from them. See [Older encrypted Azure backups](/security/encryption/#older-encrypted-azure-backups).

## Related pages

* [Deploy TenuVault in your organization](/deploy/)
* [Choose where backups are stored](/getting-started/choose-storage/)
* [Create a storage account for TenuVault](/getting-started/create-storage-account/)
* [Activate and manage your license](/licensing/manage/)
