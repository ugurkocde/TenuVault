---
title: "Work with other admins in one tenant"
description: Share a Windows backup service, assign roles or connect separate computers to the same Azure backups.
---

<!-- nightly-0.7 -->

Everyone signs in with their own account. Choose how you want to share backups.

| Choose | When to use it |
| --- | --- |
| [Desktop only](#what-the-admins-share) | Admins on separate computers can access the same Azure storage directly. Agree on one schedule. |
| [Windows service in operators mode](#share-a-schedule-on-one-windows-computer) | Everyone in one trusted Windows group can manage the service and export its recovery key. Backups run even when everyone signs out. |
| [Windows service with roles](#give-each-admin-a-role) | People on one host need different rights to view, run, restore or audit backups. The service can read storage for them. |

## Sync backup choices between computers

**Azure settings sync** shares enabled services, optional areas and the saved backup scope across independent Windows and macOS installations. Each profile opts in separately. No shared login or Windows service is required. Sync grants no Windows operator rights and leaves [Windows service](#share-a-schedule-on-one-windows-computer) and [Azure Automation](/backups/cloud/) schedules unchanged.

In [roles mode](#give-each-admin-a-role), only a Windows service Administrator with `config.edit` can read or update the sync document through TenuVault on that computer. The app checks this permission before each storage request. Pause the publisher’s desktop schedule before removing its Administrator role. Without that role, the profile can no longer detect a replacement publisher. Keep restricted operators out of direct storage roles. The sync file cannot change the Windows service policy, access rules or credentials.

1. On each computer, [connect the same tenant](#set-up-a-second-admin) and choose the **same Azure storage account** for backups. Each admin needs Pro or Enterprise for the tenant, a personal Microsoft sign-in and the [storage roles below](#what-the-admins-share).
2. Choose the profile that will manage the personal desktop schedule and automatic Azure cleanup. Check its time zone and retention. In **Settings** > **Storage and recovery** > **Azure settings sync**, select the tenant and **Compare with Azure**. Expand **Included** and review the types. If no file exists, choose **Publish and start sync**.
3. On the other computer, [pause the personal schedule](/backups/schedules/) for this tenant. Open **Azure settings sync**, choose **Compare with Azure**, review both lists and select **Use Azure settings**. Check **Settings** > **Services and permissions** for any missing access.

<figure class="docs-screenshot" data-focus="5 49 90 12">
  <a href="/images/screenshots/azure-sync-compare.webp" aria-label="Open full-size screenshot of the local and Azure backup choices for Contoso with both Included lists open">
    <img src="/images/screenshots/azure-sync-compare.webp" alt="The local and Azure backup choices for Contoso with both Included lists open" width="1666" height="1750" loading="lazy" decoding="async" />
  </a>
  <figcaption>Expand both lists before joining. In this example Azure includes Conditional Access and four more types.</figcaption>
</figure>

The profile that first publishes the file owns the desktop schedule and automatic cleanup. Other profiles display its saved schedule and retention and can run manual backups. They never take over automatically, even if the publisher goes offline.

<figure class="docs-screenshot" data-focus="4 57 92 27">
  <a href="/images/screenshots/azure-sync-publisher.webp" aria-label="Open full-size screenshot of the publishing desktop profile with its schedule and retention">
    <img src="/images/screenshots/azure-sync-publisher.webp" alt="The publishing desktop profile with its schedule and retention" width="1666" height="962" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the publishing profile’s personal schedule and cleanup period.</figcaption>
</figure>

The displayed schedule and cleanup settings belong to the publisher’s desktop profile. The Windows service has its own schedule and retention. Check **Shared administration** and Azure Automation separately. Those jobs and any independent desktop can still run or remove expired backups.

<figure class="docs-screenshot" data-focus="4 55 92 30">
  <a href="/images/screenshots/azure-sync-follower.webp" aria-label="Open full-size screenshot of the joined profile showing the publisher’s desktop schedule and retention">
    <img src="/images/screenshots/azure-sync-follower.webp" alt="The joined profile showing the publisher’s desktop schedule and retention" width="1666" height="1002" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check which profile manages cleanup before starting a manual backup.</figcaption>
</figure>

<figure class="docs-screenshot" data-focus="4 24 92 16">
  <a href="/images/screenshots/azure-sync-schedule.webp" aria-label="Open full-size screenshot of the Schedule page with automatic desktop backups disabled for a follower">
    <img src="/images/screenshots/azure-sync-schedule.webp" alt="The Schedule page with automatic desktop backups disabled for a follower" width="1484" height="1584" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Azure settings sync to review the publisher’s settings.</figcaption>
</figure>

### Closed-app backups

Before a closed-app run, TenuVault checks the publisher in Azure for due schedules. The checks share a five-second limit. A different publisher blocks the old profile’s scheduled backup. If ownership cannot be confirmed for any reason, the saved publisher can still run its backup, but TenuVault skips automatic Azure cleanup for that run. This includes a missing file, a timeout or a sign-in without read access. Other profiles stay blocked. A Backup Reader alone cannot check the settings file or delete backups. To resume cleanup, open TenuVault, sign in personally, verify the publisher and run a complete backup with the admin’s sign-in.

### If the publisher is unavailable

An offline publisher keeps ownership. Run manual backups or bring the original profile back online. To run independently, first retire the old schedule, check local retention and disconnect the replacement profile. It can then enable a personal schedule. Disconnecting alone leaves ownership unchanged.

**To replace a lost publisher**, coordinate with everyone who writes to the storage account. There is no automatic failover or transfer button.

1. Pause the old schedule and stop any running backups. If that computer is lost, revoke its storage access and verify that it cannot run again. A missing file alone does not stop the old publisher.
2. Pause other desktop runs. On the replacement computer, verify coverage, time zone and retention. Disconnect that profile from sync. It can now delete expired backups, so wait before running a backup.
3. Have a storage administrator save a copy of the old settings file and remove only `tenant-metadata/<tenant-id>/backup-settings.json` if it still exists. Do not remove the container. On the replacement computer, compare and choose **Publish and start sync**. Confirm that this profile manages the schedule, then enable it.
4. Refresh each remaining desktop and review the new publisher’s choices. A valid document with a different owner pauses personal scheduling and cleanup on previously joined profiles. Pause any saved personal schedule, compare and select **Use Azure settings**. Keep the old computer offline until its schedule has been disabled or its profile retired. Verify the next run in History.

### Recover from a changed or missing file

A different publisher ID triggers a warning. A container writer can change that ID. If you did not expect this, check who changed the file before accepting anything. Stop scheduled runs, review storage access and verify the intended publisher and coverage with the other admins. Ask a storage administrator to restore a trusted copy if necessary. Even after restoring the original file, each profile that detected a different publisher must choose **Compare with Azure**, verify both lists and select **Use Azure settings**. Pause any saved personal schedule before joining another publisher.

A missing file leaves the original publisher’s schedule active. Comparing cannot recreate it while the profile is joined. Ask the storage administrator to restore the file or follow the replacement steps above. Restoring an identical copy changes its Azure ETag. TenuVault accepts that copy automatically unless it already detected a different publisher.

For the same publisher, TenuVault refuses an older revision or different contents with the same revision number. Verify the file with the publisher and check who restored it. If the restored version is the one you intend to use, pause schedules, check local retention and disconnect sync on each affected profile. Choose **Compare with Azure**, verify the coverage and select **Use Azure settings** to rejoin. Resume only the publisher’s schedule.

### Recover from a retired type

If a desktop cannot recognize a service, area or excluded type, sync pauses without rewriting the file. The publisher’s existing schedule continues and followers stay protected. Update all computers first. If only the local copy contains an obsolete identifier, choose **Compare with Azure**, check the current lists and select **Use Azure settings**.

If the shared file still contains a retired identifier, use this procedure.

1. Pause schedules and backup runs. Agree on the current coverage, including any renamed replacement type, and check retention on the publisher.
2. On the publisher, disconnect sync. In **Services and permissions** and **What to back up**, save the intended services, areas and exclusions using the current app.
3. Have the storage administrator archive and remove only `tenant-metadata/<tenant-id>/backup-settings.json`. On the same publisher, choose **Compare with Azure**, verify the included types and select **Publish and start sync**.
4. Refresh every other profile, verify the new publisher and select **Compare with Azure** and **Use Azure settings**. Resume only the chosen publisher’s schedule.

### Recover from a damaged local sync record

TenuVault blocks scheduled runs and automatic Azure cleanup when the local sync record is damaged. Pause the desktop schedule, check local retention, disconnect sync, then compare and rejoin before running backups.

If this profile was the publisher, check that it still manages the schedule. A lost profile ID can make it rejoin as a follower of its old ID. In that case, leave the schedule paused and [replace the lost publisher](#if-the-publisher-is-unavailable).

A missing record looks like a profile that never joined. After a reset or reinstall, check sync before scheduling backups or starting cleanup.

<figure class="docs-screenshot" data-focus="4 46 92 16">
  <a href="/images/screenshots/azure-sync-damaged.webp" aria-label="Open full-size screenshot of the damaged sync record warning and Disconnect button">
    <img src="/images/screenshots/azure-sync-damaged.webp" alt="The damaged sync record warning and Disconnect button" width="1666" height="794" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check local retention before disconnecting. Rejoin before running another backup.</figcaption>
</figure>

### Verify with a Windows PC and a Mac

Use a test tenant with Intune enabled and **Everything except apps** selected on both computers.

1. On the publishing PC, open **Backup & Restore** > **Schedule** > **What to back up**. Select **Edit**, choose **Everything** and save.
2. In **Azure settings sync**, select **Refresh** on the PC, then on the Mac. Check that both show the same new revision.
3. Reopen **Schedule** on the Mac. Confirm **Everything** is selected and the personal schedule is disabled. Restore the original scope on the PC and refresh both profiles. On the Mac, compare the new Apps exclusion and choose **Use Azure settings**.

This checks settings without starting a backup. Check **Backup History** for completed runs.

### Review changes and disconnect

Any synced profile can update the shared choices. TenuVault checks at startup, after sleep and every minute while running. Removing exclusions can expand coverage automatically. On every receiving computer, review changes to services, optional areas or new exclusions before applying them. Anyone who can write to the container can change the file. Verify unexpected changes with the publishing admin. If both sides changed, compare them before choosing **Use Azure settings** to replace local choices or **Replace shared scope with mine** to update Azure. TenuVault rechecks the revision and Azure ETag. If the file changed during review, compare again. A failed read leaves local choices intact.

Check local retention before selecting **Disconnect**. This profile can resume automatic cleanup and delete shared Azure backups earlier than the publisher would. Disconnect keeps local choices, the Azure file and other profiles’ connections. It neither transfers ownership nor pauses the publisher’s schedule. If you switch admin accounts or app registrations, disconnect and join again.

## Share a schedule on one Windows computer

An all-users installation keeps settings and sign-ins in separate Windows profiles. Give each operator an individual Windows account. No shared local login is required. Pro and Enterprise operators can manage one tenant schedule from those profiles. The optional service runs while everyone is signed out. Each operator signs in personally for manual actions and restores.

The commands below use the original **operators** mode. Individual roles require a nightly build after 0.7.0. For different permissions, follow [Install with roles](/getting-started/service-roles/#install-with-roles) instead.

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

Use an existing folder. Add `-AdditionalFolder` for a second encrypted copy. Each folder must support hard links and be separate from the primary backup folder and the other copy, including through junctions. Omit both folder options to skip folder copies.

**Amazon S3 secondary copies**

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -S3Bucket 'contoso-archive' `
  -S3Region 'eu-west-1' -S3AccountId '123456789012' -S3Prefix "daily/$tenant"
```

Replace the example bucket, region, account ID and prefix. New installations default to `-S3Format encrypted` with the service’s recovery key. Opting into `-S3Format json` lets readers see sensitive settings. Either or both folder copies can run alongside S3. Updates preserve existing JSON destinations. Older deployments with no saved format stay encrypted on update. When reinstalling, pass the format you want for future copies. Existing copies stay as they are.

Use `-S3KmsKey` for optional AWS KMS encryption at rest with either format. To select a service profile or configuration file, use `-AwsProfile` or `-AwsConfigFile`. Use an existing config file under Program Files. Administrators or Windows must control the file and its parent folders.

**Azure primary storage**

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -AzureStorageAccount 'contosostorage'
```

Replace the example account with the same account used in each desktop profile to share live history. To keep copies on a local disk, a network share and Amazon S3 alongside the primary in Azure, use all three options together.

```powershell
.\Install-TenuVaultService.ps1 -TenantId $tenant `
  -OperatorGroup $group -AzureStorageAccount 'examplestorage' `
  -SecondaryFolder 'E:\Offsite' -AdditionalFolder '\\fileserver\backups\tenant' `
  -S3Bucket 'example-archive' -S3Region 'eu-west-1' `
  -S3AccountId '123456789012' -S3Prefix "daily/$tenant"
```

Each destination has its own queue and recovery index. If the share is offline, the service can still send the local and S3 copies. Review the status of each destination before retiring any of them.

### 3. Grant storage access

* **Folder**. Grant `NT SERVICE\TenuVaultBackup-<tenant-guid>` read and modify rights to each local copy folder. For a UNC share, grant share and file permissions to the domain computer account. Mapped user drives are unavailable when signed out.
* **S3**. Give the service credentials, such as a workload role, with read and write access to the prefix. An interactive user's AWS profile is separate. See [Secondary copies](/settings/#secondary-copies).
* **Azure**. Provision the containers and grant the application's Backup Reader access to read and create blobs. The service cannot prune Azure backups.

### 4. Enroll the first operator

<figure class="docs-screenshot" data-focus="25.42 74.3 21.9 13.62">
  <a href="/images/screenshots/shared-connect.webp" aria-label="Open full-size screenshot of the Shared administration card on Windows with Contoso selected and Connect to this computer’s service">
    <img src="/images/screenshots/shared-connect.webp" alt="The Shared administration card on Windows with Contoso selected and Connect to this computer’s service" width="2384" height="646" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the tenant name before you connect to the Windows service. Each tenant has its own service on this computer.</figcaption>
</figure>

1. Open **Settings** > **Storage and recovery** > **Shared administration** and connect. Save a paused policy with the intended workloads and scope. This publishes the desktop app registration for other operators. For Azure, use a profile configured for the service’s storage account the first time. Later saves from other profiles keep those storage details. Save again after changing the registration or tenant name.
2. Save the service recovery key separately from the backups if you use local primary storage, a secondary folder or encrypted S3 copies. An Azure primary with readable JSON copies needs no TenuVault recovery key. Save the public certificate, upload it to the read-only Backup Reader registration and verify its client ID with Microsoft. The service keeps its own private key.
3. Pause personal schedules in each profile and check Azure Automation for duplicate runs. Set the time, time zone and retention. Select each approved destination you want to use. Saving writes and reads back a small `.check` file for each newly enabled destination. Check delivery status, retry or discard pending copies separately for each destination. Enable the shared schedule and save.

<figure class="docs-screenshot" data-focus="3.81 65.18 21.68 4.2">
  <a href="/images/screenshots/shared-schedule.webp" aria-label="Open full-size screenshot of the shared Windows schedule with Run while users are signed out selected and a daily start at 02:00">
    <img src="/images/screenshots/shared-schedule.webp" alt="The shared Windows schedule with Run while users are signed out selected and a daily start at 02:00" width="2048" height="1522" loading="lazy" decoding="async" />
  </a>
  <figcaption>After you verify the service identity and pause personal schedules, select Run while users are signed out. This example uses the Berlin time zone.</figcaption>
</figure>

### 5. Verify the schedule and hand off

Reload shared settings. If another request is keeping the service busy, wait a moment and select **Retry connection**. Check the service licence expiry and, after the first scheduled run, **Last successful backup**. A recent service check alone does not confirm a backup. Open a licensed, connected desktop periodically to renew the licence. In operators mode, review **Recent service operations** for changes by Windows SID. After an interrupted run, check storage before starting a replacement. Later scheduled slots continue automatically.

<figure class="docs-screenshot" data-focus="5.37 50.82 14.7 3.61">
  <a href="/images/screenshots/shared-status.webp" aria-label="Open full-size screenshot of the shared Windows service status with separate times for the last service check and last successful backup">
    <img src="/images/screenshots/shared-status.webp" alt="The shared Windows service status with separate times for the last service check and last successful backup" width="2048" height="1716" loading="lazy" decoding="async" />
  </a>
  <figcaption>Compare Last successful backup with the expected run time. In this example, the service checked in again after the backup finished.</figcaption>
</figure>

### Join as another operator

The next operator selects **Join this computer’s shared setup**, enters the tenant ID and signs in. Reload shared settings before editing. A stale revision cannot overwrite a colleague's changes.

<figure class="docs-screenshot" data-focus="38.83 71.61 22.21 3.82">
  <a href="/images/screenshots/shared-join.webp" aria-label="Open full-size screenshot of the expanded Join this computer’s shared setup option on the Windows Connect step">
    <img src="/images/screenshots/shared-join.webp" alt="The expanded Join this computer’s shared setup option on the Windows Connect step" width="2112" height="1624" loading="lazy" decoding="async" />
  </a>
  <figcaption>In the next operator’s Windows profile, enter the tenant ID and select Load setup and continue to sign-in. The ID shown is an example.</figcaption>
</figure>

**Local history in operators mode**. Without Azure, service backups live under `%ProgramData%\TenuVaultBackup-<tenant-guid>\Backups`. Operators can read the encrypted files. Save the desktop's own recovery key before importing the service recovery key. Choose **Copy service history** to verify and copy the backups into this profile. Repeat to pick up later runs.

**Retention in operators mode**. Connected desktops keep the longer of the personal and shared Azure retention periods. Either setting can keep all backups. Cleanup waits during a temporary service outage, a run or a pending read from any copy destination. After 24 unsuccessful source reads, automatic retries stop and retention stays paused. Check access, then retry or explicitly discard unfinished copies. Removing the service or losing operator access disconnects this profile on the next check. Use **Disconnect** to stop checking shared retention and schedule conflicts in this profile. The shared schedule keeps running. Align retention separately on desktops that have never connected to the service.

### Keep a recovery index

For each destination with a verified copy, choose **Save service recovery index** in **Shared administration** or **Save recovery index** in **Secondary copies** for desktop backups. Save a fresh index after new copies and before changing the format, KMS key or destination or stopping copies. Each index lists the current destination, verified backup IDs, UTC capture dates and exact catalog names. The index is a JSON file for both formats. It contains no recovery key.

If Windows cannot restrict the key or index to your account, select **Choose another location**. Use **Save here anyway** only if you control access to the destination. Anyone with access can read the file.

Store the index off the computer in a protected location separate from the backups and any recovery key. On a replacement computer, import the matching recovery key for encrypted copies. Open [Recover a backup](/settings/#recover-a-backup), select **Import recovery index** and choose the capture you want. S3 recovery uses the desktop user's AWS credentials and needs no bucket listing permission. Use **Verify recoverability** to test access and check the data without importing a backup.

### Upgrade or remove

Windows keeps the service host, app and license verification keys up to date from the machine-wide TenuVault installation. One **TenuVault Backup Service Updates** task runs as SYSTEM at startup and every four hours. The all-users setup installer also requests an immediate check. MSI and background updates can take until the next check. Keep the desktop installed in the same location.

The task installs only newer versions from the same verified publisher. It compares the full version, including the nightly build number. For example, a newer 0.7.0 nightly replaces an older one, and stable 0.7.0 replaces any 0.7.0 nightly. The task skips equal versions and downgrades.

Each tenant service restarts separately. Windows keeps the previous copy until the new worker answers a health check and restores it if startup fails. A binary update preserves the existing single-destination database format so the previous worker can resume pending transfers after rollback. Reinstall with the new destination options to enable multiple copies. Open **Shared administration** and reload settings to see the running version and the time, target version and result of the last update attempt.

To retry immediately, run the task in Task Scheduler. With roles, use a version that supports roles. Before switching to roles, read [Going back](/getting-started/service-roles/#going-back). For a manual repair, a downgrade within a compatible mode or a move to a new installation directory, open the trusted installation's `resources\managed` directory in elevated Windows PowerShell and run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Update`. This replaces the tenant's service even when the version is the same or older and registers the task at that location. A later check can upgrade the service again.

Before uninstalling the desktop, run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Remove` for each tenant. Removal keeps encrypted state and backup data. Removing the last service deletes the update task. Finish or explicitly discard outstanding copies before changing destinations. Reinstall with the new options and save the revised policy. A change of primary storage pauses the schedule. Save the service recovery key again before resuming local backups or encrypted secondary copies.

## Give each admin a role

<!-- nightly-roles -->

A Windows host administrator can [switch a 0.7.0 service to roles](/getting-started/service-roles/#switch-an-existing-service-to-roles) or [install a new service with roles](/getting-started/service-roles/#install-with-roles). A normal update keeps the existing mode.

Already using roles? [Assign access](/getting-started/service-roles/#give-a-colleague-access) or [join from another Windows profile](/getting-started/service-roles/#join-on-the-same-server). Check [what roles cannot protect](/getting-started/service-roles/#limit-access-outside-tenuvault) before granting storage access.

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

The settings file is readable JSON at `tenant-metadata/<tenant-id>/backup-settings.json`. Its writers can change future backup coverage. Limit write access to trusted administrators.

Treat write access to backup containers as privileged. An admin may restore configuration from those files, including replacing live policies and restoring supported assignments. Backups in Azure are not encrypted by TenuVault: Azure encrypts them at rest, and your role assignments decide who can read and change them. They can include plain-text secrets. Microsoft masks encrypted OMA-URI values for the read-only Backup Reader. Backups it makes lack those values, even in Azure.

* Grant the blob data roles on the storage account only to the group of admins who need that storage access.
* Keep soft delete on for blobs and containers, which the storage setup script turns on. See [Backups in Azure](/security/encryption/#backups-in-azure).

## What stays on each computer

These settings apply when desktops access storage directly.

| | What it means |
| --- | --- |
| Settings | [Azure settings sync](#sync-backup-choices-between-computers) applies backup choices only. Service access levels, notification destinations and secondary copy locations stay local. For a one-time transfer, use [Import and export](/settings/#import-and-export). |
| Schedules | Only the publisher can enable a [personal schedule](/backups/schedules/) among synced profiles. Check other profiles, the Windows service and Azure Automation for duplicate runs. |
| Retention | Each profile keeps its own **Keep backups for** setting. Joined profiles skip automatic cleanup. Coordinate [retention](/backups/storage/#retention) with any profiles outside sync. |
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
