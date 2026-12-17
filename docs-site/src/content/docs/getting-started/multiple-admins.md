---
title: "Work with other admins in one tenant"
description: Let several Microsoft tenant admins share one TenuVault setup for a tenant, with one app registration, one Azure storage account and the same backups, policies and restores for everyone.
---

Several admins can use TenuVault for the same tenant, each on their own computer and with their own sign-in. When the tenant's backups are in an Azure storage account, every admin sees, compares and restores the same backups, with no key to hand over. This page lists what the admins share and what stays on each computer.

## Share a schedule on one Windows computer

In 0.7.0, Pro and MSP operators can manage one tenant schedule from separate Windows profiles. The optional service runs while everyone is signed out. Each operator still signs in personally for manual actions and restores. Limit the operator group to people trusted to change the schedule and export the service recovery key.

### Install the tenant service

Install TenuVault for all users under `Program Files`. Reserve **512 MiB per tenant** for the private app copy and **512 MiB extra per machine** to stage one update at a time. Allow additional space for backups, queued copies and logs.

The release installer script is signed. If your organization enforces AllSigned, trust the publisher for both the installing administrator and SYSTEM. Application control must allow the signed script to run in Full Language mode. Constrained Language Mode blocks the Windows access control and file operations it uses.

In elevated Windows PowerShell, open the installation's `resources\managed` directory. Supply the actual tenant ID and trusted Windows group. The following example uses local encrypted primary storage and an existing secondary folder.

```powershell
$tenant = Read-Host 'Tenant ID'
.\Install-TenuVaultService.ps1 -TenantId $tenant -OperatorGroup 'CONTOSO\Backup Operators' -SecondaryFolder 'E:\Offsite'
```

* Omit `-SecondaryFolder` to run without secondary copies. For S3, replace that argument with `-S3Bucket`, `-S3Region`, `-S3AccountId` and `-S3Prefix`. Optionally supply `-S3KmsKey`, `-AwsProfile` and `-AwsConfigFile`. Use an administrator-controlled config under Program Files and credentials available to the service, such as a workload role. An interactive user's AWS profile is separate. See [Secondary copies](/settings/#secondary-copies).
* Grant the virtual account `NT SERVICE\TenuVaultBackup-<tenant-guid>` read and modify rights to the secondary folder. For a UNC share, grant share and file permissions to the domain computer account. Mapped user drives are unavailable when signed out.
* To share live history, use `-AzureStorageAccount` with the same storage account in each profile. Provision the containers and grant the application's Backup Reader access to read and create blobs. The service cannot prune Azure backups. Connected desktops keep the longer of the personal and shared retention periods. Either setting can keep all backups. Cleanup waits during a temporary service outage, a run or a pending read from any copy destination. Removing the service or losing operator access disconnects this profile on the next check. Use **Disconnect** to stop checking shared retention and schedule conflicts in this profile. The shared schedule keeps running. Align retention separately on desktops that have never connected to the service.
* Without Azure, service backups live in the protected `Backups` directory under `%ProgramData%\TenuVaultBackup-<tenant-guid>`. Operators can read the encrypted files. For a local copy, import the service recovery key and use **Copy service history**. This verifies the copied files. Repeat to pick up later runs. Keep the desktop's own recovery key before importing another key.

### Enroll and hand off

1. Open **Settings** > **Storage and recovery** > **Shared administration**. Connect to the service. Save a paused policy with the intended workloads and scope. This publishes the desktop app registration for other operators.
2. Save the service recovery key separately from the backups. Save the public certificate, upload it to the read-only Backup Reader registration and verify its client ID with Microsoft. The service keeps its own private key.
3. Pause personal schedules in each profile and check Azure Automation for duplicate runs. Set the time, time zone and retention. Enable the approved destination if desired. Saving with copies enabled writes and reads back a small `.check` file. Enable the shared schedule and save.
4. The next operator selects **Join this computer’s shared setup**, enters the tenant ID and signs in. Reload shared settings before editing. A stale revision cannot overwrite a colleague's changes.

The service needs a valid signed entitlement. Open a licensed, connected desktop periodically to renew it. Review the displayed expiry and last result. After an interrupted run, check storage before starting a replacement. Later scheduled slots continue automatically.

### Upgrade or remove

Windows keeps the service host, app and license verification keys up to date from the machine-wide TenuVault installation. One **TenuVault Backup Service Updates** task runs as SYSTEM at startup and every four hours. The all-users setup installer also requests an immediate check. MSI and background updates can take until the next check. Keep the desktop installed in the same location.

The task installs only newer versions from the same verified publisher. It compares the full version, including the nightly build number. For example, a newer 0.7.0 nightly replaces an older one, and stable 0.7.0 replaces any 0.7.0 nightly. The task skips equal versions and downgrades.

Each tenant service restarts separately. Windows keeps the previous copy until the new worker answers a health check and restores it if startup fails. Open **Shared administration** and reload settings to see the running version and the time, target version and result of the last update attempt.

To retry immediately, run the task in Task Scheduler. For a manual repair, a deliberate downgrade or a move to a new installation directory, open the trusted installation's `resources\managed` directory in elevated Windows PowerShell and run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Update`. This replaces the tenant's service even when the version is the same or older and registers the task at that location. A later check can upgrade the service again.

Before uninstalling the desktop, run `.\Install-TenuVaultService.ps1 -TenantId $tenant -Remove` for each tenant. Removal keeps encrypted state and backup data. Removing the last service deletes the update task. Finish or explicitly discard outstanding copies before changing destinations. Reinstall with the new options and save the revised policy. A change of primary storage pauses the schedule. Save the service recovery key again before resuming local backups or secondary copies.

## What the admins share

| | How |
| --- | --- |
| App registration | One per tenant. Create it once with the [setup script](/getting-started/app-registration/). Every admin signs in through it with their own account, so you share the client ID, never a secret. Changes are attributed to the admin who made them in the Intune and Entra audit logs. |
| Roles | Each admin needs [the roles for the services they use](/getting-started/requirements/#admins-who-use-tenuvault), including write access for supported restores. For Azure storage, each admin also needs **Storage Blob Data Contributor** and read access (for example **Reader**) on the storage account. The [storage setup script](/getting-started/create-storage-account/) grants both to one admin group. |
| License | The key holder shares the license with the tenant, so the other admins need no key of their own. See [Share the license with your tenant's admins](/licensing/manage/#share-the-license-with-your-tenants-admins). Each tenant can be active on up to 5 installations. |
| Backups | Choose the same storage account in **Your Azure storage account** on every computer. Backups made by one admin appear for all of them, for [drift detection](/drift/), [restore](/restore/) and download. |
| Audit log | Kept in the same storage account, so every admin sees who started each action. See [Audit log](/audit-log/). |

## Set up a second admin

[Hosted settings sync](/settings/#hosted-settings-sync) is **optional and off by default for each tenant**. Once an eligible admin turns it on, admins with an active **Global Administrator** or **Intune Administrator** role who sign in to the same tenant receive the shared settings automatically, including on a new device, unless their profile opts out. The app registration must [include directory roles in the ID token](/getting-started/app-registration/#enable-directory-roles-for-hosted-settings). Each admin still needs their own Azure access.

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

| | What it means |
| --- | --- |
| Settings | Profiles can use their own settings, receive [hosted settings](/settings/#hosted-settings-sync), or review and apply a file from [Import and export](/settings/#import-and-export). |
| Schedules | One participating installation runs the synced desktop schedule. Independent [schedules](/backups/schedules/) can still run when admins configure them separately. |
| Retention | **Keep backups for** is shared by hosted sync. Independently configured profiles may apply different retention to the same Azure backups. See [Retention](/backups/storage/#retention). |
| Backup Reader | A Backup Reader certificate belongs to one computer. See [Backup Reader for scheduled backups](/backups/backup-reader/). |
| Sign-in | Each admin's sign-in and token cache stay on their computer. |
| Recovery key | Only for backups kept on that computer, and for older Azure backups that an earlier TenuVault version encrypted. Azure backups made by this version do not need it. See [Encryption and recovery key](/security/encryption/). |

## Backups from earlier versions

TenuVault versions before plain Azure backups encrypted each Azure backup with the key of the device that made it. Those backups stay readable on that device, and on any computer that imports its recovery key. On other computers, **Backup & Restore** shows a notice with **Import recovery key** for them, while all newer backups work. Make sure every admin runs the current version: an older version treats the new plain backups as unverified, so it can show and compare them, but cannot replace live policies from them. See [Older encrypted Azure backups](/security/encryption/#older-encrypted-azure-backups).

## Related pages

* [Deploy TenuVault in your organization](/deploy/)
* [Choose where backups are stored](/getting-started/choose-storage/)
* [Create a storage account for TenuVault](/getting-started/create-storage-account/)
* [Activate and manage your license](/licensing/manage/)
