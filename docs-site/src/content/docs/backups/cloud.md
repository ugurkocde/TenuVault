---
title: "Cloud backups in Azure"
description: Scheduled Intune backups that run in an Azure Automation runbook in your own subscription, with a managed identity, so no admin computer has to be on or signed in.
---

Scheduled backups normally run in the TenuVault app on an admin's computer. That computer has to be on, signed in, and still hold a valid Microsoft session. **Cloud backups** move the schedule into your own Azure subscription: a PowerShell runbook in an Azure Automation account reads Intune with a managed identity and writes the backup to the same storage account as your other backups. Nothing runs in a TenuVault tenant and no backup reaches a TenuVault server.

To include Cloud PKI authority records, run the PowerShell cloud setup with `-IncludeCloudPki`. The managed identity needs `DeviceManagementCloudCA.Read.All`. Omit the switch to keep the current choice or pass `-IncludeCloudPki:$false` to stop these reads. Only desktop backups send authority expiry alerts.

With TenuVault 0.7 or later, include Windows 365 in cloud backups by running the PowerShell cloud setup with `-IncludeWindows365`. It grants the cloud identity `CloudPC.Read.All` and enables backup of provisioning policies, user settings and Azure network connections in the scheduled runbook. Back up alert rules with a signed-in admin using a manual desktop backup. To turn the area off, rerun with `-IncludeWindows365:$false`.

## Computer, Backup Reader or cloud: which runner when

|  | On this computer (your sign-in) | On this computer (Backup Reader) | In Azure (cloud backups) |
| --- | --- | --- | --- |
| Runs while the computer is off | No | No | Yes |
| Survives Conditional Access sign-in frequency | No | Yes | Yes |
| Identity that reads Intune | You, delegated | Read-only app registration, certificate on the computer | Automation managed identity, read-only app roles |
| Storage | This device or your Azure account | Same | Your Azure account only |
| Encrypted OMA-URI values | In plain text | In plain text; masked (`****`) if Microsoft refuses the read | Same as the Backup Reader |
| Deletes old backups (retention) | Yes | No, the next sign-in backup does | No, same |
| Extra moving parts | Tray or closed-app checks | Yearly certificate renewal per computer | Automation account, failure alert |
| Plans | All (weekly on Community) | Pro and Enterprise | Pro and Enterprise |

Use cloud backups when several admins share one tenant's backups, when no computer is reliably on at backup time, or when sign-in frequency would otherwise need an exception. Keep computer backups when try-out local backups are enough. Both runners can be on at once; each makes its own backups into the same storage.

## What gets created

Setup creates or reuses, in your subscription:

| Resource | Purpose |
| --- | --- |
| Resource group `rg-tenuvault-backups` | Holds the cloud backup resources. Reuse the storage account's group. |
| Automation account `aa-tenuvault` with a system assigned managed identity | Runs the runbook. One account serves one Entra tenant: a managed identity belongs to its own tenant and cannot read Intune in another, so an MSP sets up an account in each customer tenant's subscription. |
| Runbook `Invoke-TenuVaultBackup` (PowerShell 7.2) | Reads Intune and writes one backup per run, in the desktop backup format. 7.2 is required: the default 5.1 runtime lacks the .NET JSON parser the runbook uses. |
| Automation variables with a per-tenant suffix | Tenant id, storage account, scope. No secrets in variables. Set `TenuVaultIncludeConditionalAccess` to `true` (and grant the managed identity `Policy.Read.All`) to include [Conditional Access](/backups/conditional-access/). |
| Custom role **TenuVault Backup Writer** on the `intune-backups` container | Read and write blobs, no delete. The runbook cannot remove backups. |
| Custom role **TenuVault Copy Writer** on the secondary container, only with [a second copy](#copy-future-backups-to-a-second-storage-account) | Read and create blobs, no overwrite and no delete. |
| Schedule `TenuVaultBackup-<tenant>` and its runbook link | Daily or weekly, in the timezone you choose. |
| Optional Azure Monitor action group and metric alert | Emails you when Automation jobs fail. Setup refuses to finish without an explicit choice. |

Microsoft Graph application roles are the one part Azure role assignments and ARM templates cannot grant. A Global Administrator assigns the read-only roles below to the managed identity. They are the same set as the [Backup Reader](/backups/backup-reader/#permissions):

`DeviceManagementConfiguration.Read.All`, `DeviceManagementApps.Read.All`, `DeviceManagementServiceConfig.Read.All`, `DeviceManagementScripts.Read.All`, `DeviceManagementRBAC.Read.All`, and optionally `DeviceManagementManagedDevices.Read.All`.

Without the optional device inventory role, cloud backups leave out device categories and device clean-up rules and record that in the backup, exactly like Backup Reader backups. Manual and desktop backups include them.

## How cloud backups are protected

The runbook writes every backup file, `metadata.json` and the status file as plain JSON, the same format the app writes to Azure. TenuVault does not encrypt backups in your storage account: Azure encrypts the account at rest, and your Azure role assignments decide who can read and write the `intune-backups` container. Anyone who can write there is trusted like an Intune admin, and anyone who can read there can read every backup, including the values of encrypted OMA-URI settings, which backups hold in plain text so restores stay complete. Grant blob data roles on the storage account only to your Intune admin group, keep soft delete on (the storage setup script turns it on) and consider blob versioning.

Cloud backups need no recovery key and no Key Vault. Backups on a device are still encrypted with the device's key; the recovery key is only about those, and about Azure backups made before this change.

## Upgrade from an earlier setup

Setups made with a runbook before 1.2.0 created a Key Vault `kv-tenuvault-<suffix>`, stored the recovery key in it, and sealed every cloud backup with that key. To move to plain backups, run the setup script again with the same values. That also works for a setup made with the template: pass its resource group and Automation account, plus `-GraphRolesGranted` when the Graph roles are already assigned. The script republishes the runbook, rewrites the tenant's Automation variables in place, removes the old `TenuVaultKeyVault-<tenant>` variable and names the old vault at the end. It removes that variable only after it reads the published runbook back from Azure and finds version 1.2.0 or later. When the import or publish did not take effect, for example because a `-Confirm` prompt was declined, the older runbook keeps its variable, and the script says why and asks you to run it again. Roles and backups stay as they are, and the schedule is set again from the values you pass. While the last run still reports an older runbook, the Schedule tab says so.

Run cloud backup setup again with the same values to deploy runbook 1.8.0. It adds imported ADMX files, Windows S mode supplemental policies, corporate device identifiers and built-in Intune role assignments to scheduled backups. It also includes the coverage added in 1.7.0 for Windows Information Protection (WIP) policies for enrolled devices, iOS app provisioning profiles, derived credential settings, and Intune connectors and tokens. The **Schedule** tab shows the update notice until a run reports version 1.8.0 or later.

* **The old Key Vault**: this setup no longer needs it once the upgrade finished. Delete it once no TenuVault setup in this or any other Automation account still has a `TenuVaultKeyVault` variable. The script checks its own Automation account first: while another tenant there still has a `TenuVaultKeyVault-<tenant>` variable, or when the variables cannot be read, it names the vault as one to keep (with the tenants that still have the variable), and you run the setup for those tenants too. Other Automation accounts you check yourself. Deleting the vault also removes its role assignments. `-Remove` reports the same way.
* **Backups made before the upgrade** stay sealed with the recovery key that was in the vault and keep opening in TenuVault on a computer that has that key. Keep the exported key; on a new computer, use **Import recovery key** in the notice on **Backup & Restore**, or **Settings** > **Storage and recovery** > **Import a recovery key**, to open those older backups. New backups need no key. See [Older encrypted Azure backups](/security/encryption/#older-encrypted-azure-backups).

## Set it up

You need: the tenant on Pro or Enterprise with backups in your Azure storage account (Schedule tab, step 1), and an Azure administrator who can create Automation accounts and role assignments (Owner, or Contributor plus User Access Administrator, on the Automation resource group and, when it differs, on the storage account's resource group). In the storage resource group, setup also needs `Microsoft.Authorization/roleAssignments/write` and, when it creates the Backup Writer role or adds that group to its assignable scopes, `Microsoft.Authorization/roleDefinitions/write`; it checks those before creating Azure resources. The administrator also holds a blob data role such as Storage Blob Data Contributor on the storage account, because setup checks and creates the backup container with that signed-in account (management roles alone do not include data access). Creating the resource group itself needs a subscription level role such as Contributor on the subscription; without one, pass an existing group with `-ResourceGroupName`, and a Global Administrator for the Graph roles. One person can hold all of these.

### In the app: choose the time, hand off, paste the result

1. Open **Backup & Restore**, then **Schedule**. In step 1 confirm the tenant's backups go to your Azure storage account.
2. In step 3 choose **In Azure, no computer needed** (marked **Pro** on Community, where it explains what it needs). Pick the frequency, day and time. The calendar shows the coming runs. What is backed up follows step 2.
3. Create the resources with **Deploy to Azure** or with the copied setup command and scripts. Add `-AlertEmail you@contoso.com` to the command (or `-NoFailureAlert`).
4. Paste the block printed at the end of setup (or the template's `pasteIntoTenuVault` output) into the app. The Schedule tab then shows the Azure schedule, its next runs, and how the last cloud backup ended.

<figure class="docs-screenshot" data-focus="46.4 46.3 23.8 10.1">
  <a href="/images/screenshots/backup-cloud.webp" aria-label="Open full-size screenshot of the Azure schedule controls">
    <img src="/images/screenshots/backup-cloud.webp" alt="Fabrikam Inc uses the In Azure, no computer needed option under Automatic backups." width="2880" height="2376" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose “In Azure, no computer needed” to see the setup methods. This example uses a daily schedule and the Deploy to Azure template.</figcaption>
</figure>

### The setup script

Download [`New-TenuVaultCloudBackup.ps1`](/downloads/New-TenuVaultCloudBackup.ps1) and [`Invoke-TenuVaultBackup.ps1`](/downloads/Invoke-TenuVaultBackup.ps1), keep the runbook in a `runbooks` folder next to the script, and run for example:

```powershell
./New-TenuVaultCloudBackup.ps1 -TenantId 11111111-1111-1111-1111-111111111111 -ResourceGroupName rg-tenuvault-backups -Location westeurope -StorageAccountName tvbkp1234567890ab -Frequency Daily -Time 02:00 -TimeZone Europe/Berlin -Scope policies -GrantGraphRoles -AlertEmail ops@contoso.com
```

Choose the schedule with the script's frequency and time parameters:

| Frequency | Schedule parameters |
| --- | --- |
| Hourly | `-Frequency Hourly -IntervalHours 6 -Time 02:00` runs every six hours on a grid anchored at 02:00. Choose 1, 2, 3, 4, 6, 8 or 12 hours. |
| Daily | `-Frequency Daily -Times 02:00,14:00` runs twice a day. |
| Weekly | `-Frequency Weekly -WeekDays Monday,Friday -Times 02:00,14:00` runs at each chosen time on both days. `-WeekDay` still works for one day. |
| Monthly | `-Frequency Monthly -MonthDay -1 -Time 03:00` runs on the last day of each month. Choose 1 through 28 for a fixed day. |

Use `-Time` for one time, or `-Times` for up to four times on a daily, weekly or monthly schedule. `-TimeZone` defaults to UTC. Azure Automation starts cloud backups using the schedule created in Azure. The blackout setting applies to backups on this computer.

<figure class="docs-screenshot" data-focus="24 48.8 15 4.7">
  <a href="/images/screenshots/backup-cloud-script.webp" aria-label="Open full-size screenshot of the PowerShell setup controls">
    <img src="/images/screenshots/backup-cloud-script.webp" alt="The setup command, script and runbook each have a Copy button above the box for the setup output." width="2880" height="1956" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select PowerShell setup script under Setup method. Copy the command for your own tenant, then paste the output from the administrator into the box below.</figcaption>
</figure>

Send a colleague this request if Azure and Entra are not yours:

> Please set up TenuVault cloud backups for our Intune tenant. Run `New-TenuVaultCloudBackup.ps1` with the command above (as Global Administrator, it assigns five read-only Graph application roles to the Automation account's managed identity and prints a consent receipt). Afterwards please send me the output block between the "paste into TenuVault" markers. Details and the permission list: https://docs.tenuvault.com/backups/cloud/

Running the script again with new values updates the variables and republishes the runbook. To preserve a custom scope, pass the same `-Scope`, `-ExcludedFolders` and `-IncludeDeviceCategories` choices when you rerun setup. Each omitted scope argument uses its default. For example, `-Scope everything` with no `-ExcludedFolders` clears earlier custom exclusions. For schedule replacement, pass `-GrantGraphRoles` or `-GraphRolesGranted` with the intended schedule settings. A replacement creates a schedule and link for each chosen time and removes schedules and links for any extra times from the previous setup. If the runbook is already linked, omitting those switches keeps the existing schedules and links.

The script tries to create the audit container and grant access. If Azure denies audit provisioning, setup prints a warning with the manual steps and continues publishing and scheduling the runbook. See [Audit events and replay](#audit-events-and-replay).

### Copy future backups to a second storage account

This option copies Azure Automation backups between Azure storage accounts. For a desktop or shared Windows schedule, see [Secondary copies to a folder or Amazon S3](/settings/#secondary-copies).

A separate account keeps a recovery copy if the primary account is deleted or compromised by ransomware. Choose another region to keep copies available during a regional outage, and limit who can administer the secondary account. [Versioning and immutability](/backups/storage/#immutable-storage) help protect the copy from changes or deletion. Azure bills for the added storage and blob operations, and may charge for transfers between regions.

1. Prepare a separate storage account in the same Microsoft Entra tenant. It can be in another subscription. Neither account may have the hierarchical namespace (Data Lake Storage) turned on. To protect the secondary copy with immutability, run `New-TenuVaultStorage.ps1 -Immutable` for the secondary account before running cloud backup setup. The storage script enables version-level immutability when it creates the default `intune-backups` container. For a custom container, enable it when creating the container in Azure. An existing container requires a migration. [Azure version-level immutability](https://learn.microsoft.com/en-us/azure/storage/blobs/immutable-policy-configure-version-scope)
2. In the secondary account's Azure portal **Properties**, copy its resource ID. Run the [setup script](#the-setup-script) with your usual parameters and append `-SecondaryStorageAccountId '<resource-id>'`. The destination container defaults to `intune-backups`. To use a different one, also pass `-SecondaryContainerName '<name>'`.
3. The setup operator needs access to both subscriptions and permission to read and create the secondary container through Azure Resource Manager. Setup creates the custom role **TenuVault Copy Writer** in the secondary resource group and assigns it to the backup identity on the secondary container only. The role reads and creates blobs. It cannot overwrite or delete one, so a compromised backup identity cannot change copies that are already there. Setup checks for `Microsoft.Authorization/roleAssignments/write` in the secondary resource group and, when the role does not exist yet, for `Microsoft.Authorization/roleDefinitions/write`. If either is missing, ask an administrator to grant it before rerunning setup. If Azure still refuses the custom role, `-AllowSecondaryDeleteRole` opts into the weaker **Storage Blob Data Contributor** role on the secondary container, which lets the backup identity overwrite and delete copies. Once the custom role is available, rerun without the switch and use the removal command printed by setup. Setup stops when the secondary container allows anonymous access.
4. Paste the new setup output into **Backup & Restore** > **Schedule**. Wait a few minutes for Azure role assignments to propagate, then [run a test backup](#test-it-now). Under **Secondary copy**, check the target and that the last copy was verified. Azure must allow the runbook's storage requests and permit server-side copies from the primary account. [Azure copy scope settings](https://learn.microsoft.com/en-us/azure/storage/common/security-restrict-copy-operations)

Runbook 1.12.0 copies each successful new backup, also those of [backup profiles](#scoped-backup-profiles), including its ownership marker and manifest. It checks the copied blob names and sizes before publishing the manifest. The copy runs before the job writes its backup status and can roughly double the run time for large tenants. Azure Automation stops a cloud job after three hours, so the copy ends with a warning when the whole run takes longer than 2.5 hours. The limit also applies on a Hybrid Runbook Worker. Earlier backups stay in the primary account. If the copy cannot be verified, the primary backup is still usable and the existing **Backup completed with warnings** alert fires when the notification watcher is configured. Update the watcher to runbook 1.8.0 to see the specific copy failure in the alert. The Automation job output records the reason. A later run makes its own copy and does not retry the failed copy for an earlier backup.

The target applies to every backup of the tenant, so set it in a setup run without `-Profile`. If the tenant uses only backup profiles, leave out `-GrantGraphRoles` and `-GraphRolesGranted` in that run: setup then saves the target without creating a schedule for a full backup. Rerunning setup without the secondary parameter keeps the saved target. Pass `-SecondaryStorageAccountId ''` to stop making future copies, then paste the updated setup output. Review old container role assignments when switching or turning off the target. Copies already made stay in the secondary account. Plan retention there separately because desktop retention runs in the selected storage account.

To recover, [switch the app to the secondary account](/backups/storage/#restore-from-a-secondary-cloud-copy) and restore from Backup History.

### Deploy to Azure

The **Deploy to Azure** button in the app opens the template `resources/cloud-backup/azuredeploy.json` from the TenuVault repository in the Azure portal. The link cannot carry the choices made in the app with it: fill in tenant, storage account, frequency, day, timezone, scope and the first run time in the template as well, including the `excludedFolders` parameter when step 2 is a custom choice, since scope alone does not carry custom exclusions (its defaults are daily and everything except apps, and the first run's time of day becomes the schedule), and deploy it into the storage account's resource group. One scope difference applies to both setup paths: even the **Everything** scope leaves out device categories and device clean-up rules unless the device inventory role above is granted, through the template's `includeDeviceCategories` parameter or the script's `-IncludeDeviceCategories`. Cloud backups record that as a permission exclusion, never silently. The outputs name the managed identity and list the Graph roles a Global Administrator still has to assign: until then every run fails with access denied, on purpose, and the failure alert is up to you. The setup script remains the fuller path.

The template supports one time of day through `scheduleStartTime`. Set `frequency` to `Hour`, `Day`, `Week` or `Month`. For `Hour`, set `intervalHours`. For `Week`, set `weekDays` to the chosen day names, or use `weekDay` for one day. For `Month`, set `monthDay` to a number from `1` through `28`, or `-1` for the last day. Use the script to set up several times per day.

If the first run time is in the past or less than 15 minutes away, the template moves it forward in 24-hour increments, so the local time can shift by one hour across a daylight saving change. Every full deployment rewrites the schedule's start time, even with `linkSchedule` set to `false`, so redeploy at least 15 minutes before the next run to avoid moving it to a later day. When linking is enabled, a fresh `baseTime` gives the schedule link a new ID and avoids `A jobSchedule with same id already exists`. The portal's **Redeploy** action reuses the earlier deployment's `baseTime` and reference time. Changing the worker group creates a new link ID even with the same `baseTime`. To deploy again, start from **Deploy to Azure** and leave `baseTime` at its default so `utcNow()` is evaluated again. To update a backup whose schedule is already linked, set `linkSchedule` to `false` in an incremental deployment. The deployment leaves the existing link in place and omits the paste block. TenuVault keeps the setup you previously pasted. After redeploying, open **Schedules** in the Automation account, select `TenuVaultBackup-<id>`, and check that `Invoke-TenuVaultBackup` appears under linked runbooks. The setup script replaces the link for you when you pass `-GrantGraphRoles` or `-GraphRolesGranted`.

If Azure Policy denies the `audit-logs` container, its custom role, or its role assignment, set `enableAudit` to `false` and `auditOnly` to `false` in an incremental deployment. Also set `linkSchedule` to `false` if the earlier attempt already linked the schedule. The template skips those audit resources and their outputs. It still deploys the backup runbook, its storage grants, and the schedule. Until the managed identity has access to `audit-logs`, the runbook reports audit delivery problems in the Automation job output and continues saving backups. To add audit access later, use the audit-only upgrade below with `enableAudit` set to `true`.

### Archive the Intune audit log

With [audit trail access](/audit-log/#plan-requirements), run the app's copied setup command to enable Intune audit archiving with `-ArchiveIntuneAudit`. It needs runbook 1.14.0 or later; setup says so and leaves the setting as it was when it cannot confirm that version. Archiving is off by default. To turn it off again, rerun setup with `-ArchiveIntuneAudit:$false`. The app includes that setting in the copied command for Community and when the plan is unknown.

The first archive looks back up to 365 days. Later backups resume from the most recent readable checkpoint, reread the preceding 30 minutes for late arrivals, and skip events already saved in that overlap. When a backup reaches the archive's time or size limit after making progress, Backup Details shows the date archived through and the next backup continues from there. Microsoft also limits how often the audit log can be read in a short time. Runbooks before 1.16.0 read at most one day per request. When Microsoft applies its limit, each backup then covers only about a month, and a monthly schedule may never catch up. Run the setup script again to update the runbook. The archive lives in `AuditEvents/auditEvents.json` and follows backup retention. Checkpoints are per storage location. Switching to a store with no archive starts a new 365-day window.

### Test it now

Do not wait for the first night. In the portal, open the Automation account, **Runbooks > Invoke-TenuVaultBackup > Start**, set `TENANTKEY` to the value from the setup output and `TRIGGER` to `Manual`, and watch the job. A successful run prints one "Found" and one "Backed up" line per type and ends with "Backup completed". If Microsoft Graph omits a collection such as assignments from a policy response, the runbook reads it separately where Graph supports it. A failed policy read names the policy type in the job output and records its coverage as incomplete. When Microsoft Graph returns an HTTP error for a policy list or detail read, the diagnostic uses the HTTP status and omits the response body. The backup then appears in **Backup History** in TenuVault, marked **Manual**, with `Source: TenuVault Cloud Backup` in its details. Without `TRIGGER` it is marked **Scheduled**, like the runs the schedule starts.

### Manual and scheduled runs

From runbook 1.4.0 on, the runbook has an optional `TRIGGER` parameter, and Backup History shows each cloud backup as **Manual** or **Scheduled**. An older runbook has no `TRIGGER` field in the Start pane; run the setup script again to update it.

* To record a run you start by hand as **Manual**, start it with `TENANTKEY` and `TRIGGER` set to `Manual` (any case). Its change report then leaves out "after a scheduled backup".
* A run without `TRIGGER`, or with it empty, is recorded as **Scheduled**. Schedule links omit `TRIGGER`, including links for backup profiles. A run started by hand without `TRIGGER` also shows as **Scheduled**.
* Any other value is recorded as **Scheduled**, and the job output names the value in a warning. The backup itself is not affected.
* The setup script's "Test it now" hint says to set `TRIGGER` only when it read the published runbook back as 1.4.0 or later. Otherwise it says the run will show as **Scheduled** and to run the script again so the runbook is published.

Azure Automation does not tell a runbook whether its schedule or a person started it, so the parameter is how a run started by hand says so. Backups made before keep the trigger they recorded.

## Scoped backup profiles

Use one runbook and give each profile its own category list and schedule. For example, back up compliance policies every day and the remaining categories on the last day of every month. Choose different start times so the runs do not claim the same timestamped folder.

Run these commands from the setup script directory. Set `$tenantId`, `$storageAccount` and `$alertAddress` for your setup. This example assumes the Automation identity already has the required Graph roles.

```powershell
$setup = @{
    TenantId = $tenantId
    StorageAccountName = $storageAccount
    AlertEmail = $alertAddress
    GraphRolesGranted = $true
}
./New-TenuVaultCloudBackup.ps1 @setup -Profile daily-compliance -ProfileFolders CompliancePolicies -Frequency Daily -Time 02:00

. ./runbooks/Invoke-TenuVaultBackup.ps1 -LibraryOnly
$monthlyFolders = (Get-TvTypes).Folder | Where-Object { $_ -ne "CompliancePolicies" }
./New-TenuVaultCloudBackup.ps1 @setup -Profile monthly-other -ProfileFolders $monthlyFolders -Frequency Monthly -MonthDay -1 -Time 04:00
```

For a category that needs more frequent backups, this example runs every six hours, starting at 01:15 UTC.

```powershell
./New-TenuVaultCloudBackup.ps1 @setup -Profile frequent-config -ProfileFolders DeviceConfigurations -Frequency Hourly -IntervalHours 6 -Time 01:15
```

Profile names use lowercase letters, digits and hyphens, start with a letter or digit, and contain at most 24 characters. The names `2`, `3` and `4` and the endings `-2`, `-3` and `-4` are reserved for additional schedule times. The first schedule is named `TenuVaultBackup-<TenantKey>-<profile>`. Additional times append `-2`, `-3` and `-4`. Every link passes `TenantKey` and `BackupProfile` to the runbook. In a manual test set **BACKUPPROFILE** to the same name. An existing schedule that passes only `TenantKey` uses the tenant's normal backup scope.

* `TenuVaultProfileFolders-<TenantKey>-<profile>` holds the comma-separated registry folders to include. Tenant exclusions, app-only exclusions and the Conditional Access opt-in still apply. The job fails if the profile's list is missing or it has no readable categories left.
* `TenuVaultProfileMaxGapHours-<TenantKey>-<profile>` holds the expected gap for the watcher. The script uses the hourly interval, the longest gap in the daily or weekly cycle rounded up to whole hours, or 744 hours for monthly schedules. The ARM template uses the hourly interval, 24 hours for daily, 168 hours for weekly even with several weekdays, or 744 hours for monthly.
* The runbook records the profile and category scope in each backup's `metadata.json`. Profiles are configured in Azure and have no setup block to paste into the desktop app. The Schedule tab's last-run status covers all runs for the tenant.

With Deploy to Azure, set `profileName` and `profileFolders` on each deployment. To change one profile with PowerShell, rerun setup with that name and its new settings. To remove it, run:

```powershell
./New-TenuVaultCloudBackup.ps1 -TenantId $tenantId -StorageAccountName $storageAccount -RemoveProfile daily-compliance
```

Use the same resource group, Automation account and storage account as the original setup. The script removes the profile's schedules, links, two variables and status blob. Tenant-wide `-Remove` also removes the tenant’s profile schedules, links and variables. Backups and their profile labels remain in history. If blob deletion fails, the script prints its exact name. Ask a storage administrator to delete that blob from `intune-backups` to stop late alerts for the profile.

## Hybrid Runbook Worker

To move an existing profile to or from a Hybrid Runbook Worker, rerun `New-TenuVaultCloudBackup.ps1` with `-HybridWorkerGroup` (it replaces the links), or remove the old link in the portal after the redeploy; otherwise both links run. Pass an empty string for the group to move the profile back to the Azure sandbox.

For storage behind a firewall or reachable only via a private endpoint, link the runbook to an existing Windows Hybrid Runbook Worker group in the Automation account. Pass `-HybridWorkerGroup` to the cloud backup setup, or set `hybridWorkerGroup` in the ARM template. For a manual test, choose the same group under **Run on**.

* The backup runbook uses the PowerShell 7.2 runtime. The watcher uses Windows PowerShell 5.1. Install the runtime for each job on its worker.
* The worker needs network access and DNS resolution for the Blob private endpoint and outbound HTTPS to `login.microsoftonline.com` and `graph.microsoft.com`.
* Grant the Graph application roles and container-scoped storage roles to the identity that supplies the token. The runbook uses `IDENTITY_ENDPOINT` when available and falls back to the Azure VM's IMDS endpoint when it is absent. An Automation account identity can take precedence over the machine identity on an Azure VM or Arc-enabled worker. When the machine identity supplies the token, pass its object ID with `-GrantToPrincipalId` to grant it storage access and, with `-GrantGraphRoles`, the Graph roles alongside the Automation account identity. [Azure Automation identity guidance](https://learn.microsoft.com/en-us/azure/automation/automation-hrw-run-runbooks)

Run the setup scripts from a network that can reach the storage account. For a watcher that reads the same private storage, also pass `-HybridWorkerGroup` to `New-TenuVaultNotificationWatcher.ps1`. Its group belongs to the watcher's Automation account.

## How cloud backups show up in TenuVault

* **Backup History** lists them like any backup: same folders, same files, same compare, drift and restore. A profile whose encrypted OMA-URI value Microsoft refused to return is stored masked and marked not restorable from that backup, as in Backup Reader backups.
* The **Schedule** tab status shows the Azure schedule and the last cloud run the runbook recorded. The runbook writes `cloud-backup-status-<tenant>.json` into the backup container as each run ends, including runs that stop before or while reading or claiming their folder. Runs with [a second copy](#copy-future-backups-to-a-second-storage-account), also those of backup profiles, record its result in `cloud-backup-copy-status-<tenant>.json`. The app uses the run status to find the matching audit delivery record. Writing that file is best effort: a run cannot record anything when it gets no storage token, when the identity's blob role on the container was removed, when the storage firewall rejects the Automation account, or when the storage account is unavailable. The run then logs why and the tab keeps showing the previous result. So when the Schedule tab shows an older result than you expect, check the Automation account's job history and the failure alert; they are the record for those runs, and job output and errors stay in the Automation account.
* The **Audit trail** records cloud backup outcomes starting with runbook 1.5.0. For earlier runs, check the Automation job list and the Entra managed identity sign-in log.
* **Notifications**: with the [Azure watcher](/notifications/#alerts-while-this-computer-is-off-the-azure-watcher) set up in the same storage account, every cloud run is reported through your Teams, webhook and email channels as **Backup failed**, **Backup completed with warnings** or **Backup succeeded**, with no computer on. The alert's **Trigger** reads **Cloud backup schedule**, or **Cloud backup, started by hand** for a run started with `TRIGGER` set to `Manual` (backup runbook 1.4.0 and watcher runbook 1.5.0 or later; an older watcher shows every run as the schedule). Failed jobs are also reported by the Azure Monitor alert from setup.

### The result note

The watcher leaves backup snapshots unopened and has no recovery key. Each run writes one small note to `tenuvault-backup-results/cloud-backup-outcomes/` in your storage account with the status, the backup folder name, the number of policies saved, the number of failures, the names of the types that could not be read (for example `Apps`), whether the run was started by hand, the run id and the time. It never contains policy content, tenant names or error messages. This is the same information a Teams card for the result shows. With [change reports](#change-reports-by-email) on, the note of a complete backup also has the number of deleted, updated and created policies and up to five names of each, with who changed them, for the [mass change alert](/notifications/#mass-intune-policy-change). When a run has already taken two hours, the note goes out before the report and without these numbers, because Azure Automation ends a cloud job after three hours. The watcher validates the note, sends the alert and deletes the note. Notes older than 7 days are deleted without an alert, so a watcher set up long after your first cloud backups does not send weeks of history. A failed backup among them still counts as failed for **No recent backup**. Notes that are not valid for the tenant, or larger than 4 KB, are deleted without being sent or downloaded.

Setup creates the `tenuvault-backup-results` container when it is missing and gives the cloud backup identity the same **TenuVault Backup Writer** role there: it can add notes, not delete anything. It is a container of its own on purpose: the identity gets no write access to the watcher's state. The watcher's setup gives the watcher read and delete access to it; a watcher set up before this version needs its setup run once more. Without the watcher, notes stay in that container unread; they are small and harmless, and the watcher picks them up when you set it up. A run that cannot write its note (no container, no role) logs why and finishes normally; the note never changes the backup's result. Runs set up before this version leave no note until you run the cloud backup setup again (or redeploy the template with `linkSchedule` set to `false`) to grant the role.
* **Retention** does not run in Azure, because the identity cannot delete. The next backup a desktop makes with an admin's sign-in applies retention to every backup of the tenant, cloud ones included. If a tenant backs up only from the cloud, run a desktop backup now and then. Do not substitute an age-based storage lifecycle rule: it has none of the desktop protections (newest backup kept, failed runs never counted, a hold for unlicensed runs) and deletes every backup once cloud runs have been stopped longer than its threshold, which is exactly when the backups matter.

## Audit events and replay

Runbook 1.5.0 records one terminal audit event per cloud run. The audit event records the managed identity, trigger, run ID, result and counts. Check **Schedule** for the producer version and the latest run's audit delivery health. The **Audit trail** also shows pending deliveries. If audit delivery fails, Azure Automation records an error in the job output. The backup keeps its own result and any configured change report still runs. The runbook publishes audit delivery status separately under `tenuvault-backup-results/audit-status/<tenant ID>/<run ID>.json` after it publishes the backup result and any change report. If that status is unavailable, check the Automation job output.

For a PowerShell upgrade, rerun setup with the existing Automation account, storage account and tenant. Pass `-AlertEmail` or `-NoFailureAlert` and repeat any custom scope choices. If setup cannot provision audit access, ask an Azure administrator to run the script with `-AuditRoleOnly` and the same account settings, or complete these steps manually.

1. Create a private container named `audit-logs` in the backup storage account.
2. Create or reuse the **TenuVault Audit Writer** custom role. Set its assignable scope to the storage account's resource group. The role's only permissions are the data actions `Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read` and `Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action`.
3. Assign that role to the Automation account's managed identity at the `audit-logs` container scope. Review any broader or inherited roles on the identity. In a shared account, every producer with the audit role can read the entire audit container.
4. Wait for the Azure role grant to propagate and check the next normal run in **Schedule** and **Audit trail**.

For an ARM upgrade, deploy incrementally to the storage account's resource group with `auditOnly` set to true and the existing Automation account and storage account names. Supply a future `scheduleStartTime` to satisfy the required template input. The audit-only deployment leaves the existing schedule in place. Publish the updated runbook and check a normal run after the grant propagates. Use PowerShell setup if the result container or its writer grant also needs provisioning. Full ARM deployments schedule and publish the runbook independently of the audit grant. If an audit resource fails, check its deployment operation and complete the audit steps above.

The managed identity can overwrite existing backup blobs with the **TenuVault Backup Writer** role. The storage owner chooses blob versioning or immutability.

Receipts live under `tenuvault-backup-results/audit-receipts/`. Automatic runs retry the latest 14 UTC dates within a request and time budget and save a cursor for the next run. They also check one page of run checkpoints to recreate missing receipts and flag interrupted attempts. **Schedule** shows known pending counts and flags older receipts that still need checking. Open **Details** in the runner notices for storage, runbook, managed identity and audit diagnostics. Known undelivered receipts continue to count after they age out of automatic replay. To check and replay older receipts, start the runbook with `REPLAYOLDERAUDIT` enabled and repeat while the job output shows unchecked older receipts. Replay keeps the original event ID and UTC day. The storage owner manages expiry for receipts and their start and terminal checkpoints separately from backup retention. Expire those records together so replay does not recreate expired receipts. The storage owner can expire the separate audit status records under `audit-status/` after the corresponding runs are no longer needed in Schedule.

If Azure Automation restarts the same job, it runs a new backup with its own run ID. If the previous attempt saved a start checkpoint but has no terminal audit event, the Audit trail can show that attempt as **Uncertain**. Each attempt reports its own result to Schedule and the notification watcher. If both attempts saved backups, both can appear in Backup History.

A backup with masked OMA-URI values and no capture failures shows **Success** in Backup History, Schedule and watcher backup notifications. It remains eligible for change reports, default drift comparisons and full restore, subject to the existing per-policy restrictions on restoring masked values. The Audit trail records the masked values as a warning.

## Change reports by email

A cloud backup can also produce a [change report](/reports/): what changed since each category was last backed up in full, setting by setting, with who made each change from the Intune audit log. The [Azure watcher](/notifications/#alerts-while-this-computer-is-off-the-azure-watcher) emails it, so the report arrives with no computer on. It is off unless you turn it on.

1. In the app, under **Change report by email** next to the schedule, choose **Which settings changed** or **With setting values**, and tick **Leave out who made each change** if you want user names out. The setup command then carries `-ChangeReport Names` or `-ChangeReport Full`, `-ChangeReportWithoutActors` (or `-ChangeReportWithoutActors:$false`), and `-TenantName` with the tenant's name as reports show it. In the template, set `changeReport` to `names` or `full`, `changeReportActors`, and `tenantName`.
2. Run the setup script (or redeploy the template with `linkSchedule` set to `false`) so the runbook (1.3.0 or later, 1.4.0 for the email wording below) and its settings are updated.
3. Set up the Azure watcher with verified mail, if you have not, or run its setup again so it has the version that sends reports (watcher runbook 1.4.0 or later). Reports go to the watcher's `-ReportRecipients` (template: `reportRecipients`), or to its `-MailRecipients` when you set none. Any address works, inside or outside your organization.

The setup script keeps an earlier choice: a rerun without `-ChangeReport` leaves the report level as it was, a rerun without `-ChangeReportWithoutActors` leaves the actors as they were, and a rerun without `-TenantName` keeps the saved name (`-TenantName ''` names the tenant by its id again). The name is kept to 200 characters, and very long policy or tenant names are shortened in the email so the report is still sent. The app's command carries them only when you pick a level in that hand-off (**Keep the current choice** is the default), so pasting a newer command to upgrade the runbook never turns a report off. To turn reports off, choose **Off** (`-ChangeReport Off`). The template always writes both settings, so a template redeploy sets them to its parameters, off by default.

After every cloud backup that completes without warnings, the runbook compares each category with the newest earlier complete backup of the same tenant that read that category. It can use cloud or desktop backups from the same storage account. Categories without a readable baseline appear under **Types not compared**. Complete means recorded as succeeded with no failures. It only compares with a backup whose `metadata.json` or ownership marker names this tenant, the same rule restore uses. A storage account shared by several tenants is fine: folders whose ownership marker names another tenant are skipped without reading their manifest. The runbook looks at up to 500 earlier folders and reads at most 30 manifests, and reads no backup file larger than 32 MiB, the limit the app uses, or one that does not arrive within 90 seconds: such a manifest is skipped with a line in the job output, and such a policy file is listed under **Not compared** in the report. It reads both backups as plain JSON, reads the readable setting names from Microsoft Graph and the Intune audit events covering the comparison periods (with the permissions it already has), and writes the report to `tenuvault-backup-results/cloud-change-reports/<backup folder>.json`. The watcher sends it on its next run from its verified mailbox, with the report attached as an HTML file (opens in any browser and prints to PDF) and as Markdown, then deletes it.

What to know before you turn it on:

* **The report is plain JSON**, like the backups it compares, and Azure encrypts it at rest. It holds policy and setting names and, with **With setting values**, their values. Secret values (passwords, keys, encrypted OMA-URI values) are never included. It stays until the watcher sends it, or 7 days at most. Anyone your role assignments let read `tenuvault-backup-results` can read it, and so can everyone who receives the email.
* **Older sealed backups are skipped.** Backups made before runbook 1.2.0, and Azure backups made by desktop versions before plain Azure backups, are sealed with a key the runbook does not have. The runbook never opens them: it compares with the newest earlier complete plain backup instead. When there is none, the run makes no report and its output says how many sealed backups it skipped. Right after an upgrade, the first report therefore arrives with the second plain backup.
* **Who made each change** is included by default. To leave user names out, add `-ChangeReportWithoutActors` to the setup command (template: `changeReportActors` false). Conditional Access changes have no actors in cloud reports: the Entra audit log needs a permission the cloud identity does not have.
* A backup that completed with warnings gets no report, and neither does the first plain backup of a tenant. The runbook output says why ("No change report: the backup completed with warnings"). A report that cannot be made never changes the backup's own result.
* Reports wait while the watcher's mail is not verified, and are deleted unsent after 7 days. If the watcher sent a report but could not delete it, it records the report in its state, never sends it again, retries the delete on later runs and shows the failure as its last error. Once 200 sent reports wait for their delete, new reports wait too, and the heartbeat says so, until the watcher can delete again (run its setup once more to restore its access). Waiting reports keep their original 7 day expiry: one that expires while it waits is deleted unsent, and the heartbeat says how many. A report the watcher refuses (larger than 4 MB, not valid JSON, for another tenant, or with a field it does not accept) is deleted unsent too, and the job output and heartbeat say how many and why. Delivery is at least once: in the rare case that the watcher can neither record nor delete a sent report, the next run may send it once more.
* The report HTML uses the TenuVault design; [PDF branding](/settings/#pdf-branding) applies to desktop reports only.
* Each report adds a few Graph reads per changed Settings Catalog setting and a few seconds to the run.
* When the Intune audit log cannot be read, the report is still sent and names no one. The email and the attached report say why in words that fit an email, for example "Who made them is unknown. Microsoft Graph throttled the Intune audit log request." There is nothing to generate again: the next cloud backup's report covers the following period as usual.

## License note

Cloud backups only exist where a tenant's backups already go to Azure storage, which needs Pro or Enterprise, and setup is guided from the app under that licence. The runbook itself runs in your subscription and cannot check your TenuVault licence at 02:00. Keep the tenant licensed: without an active Pro or Enterprise license for the tenant you are not entitled to keep using the cloud runner, and desktop features such as restore stay gated as usual.

## Change or remove

Change the time, scope or storage by running the setup script again with the new values, then paste its new output block into the app (**Update from setup output**). There is no schedule editor in the app for Azure, because the Automation schedule is the one place that decides when a run starts; the portal link on the Schedule tab opens it.

To stop cloud backups for a tenant, run the setup script with `-Remove`: it deletes that tenant's schedule link, schedule and variables, and lists what stays (Automation account, roles, all backups) and which Graph roles to revoke when the account is no longer used. It then reads back what is left of the tenant's setup. Only a confirmed "not found" counts as gone, and variables count as gone only when a complete list of the Automation account's variables no longer shows them, because Az.Automation reports a refused or failed read of a single variable as "not found". When a lookup or the list fails (for example sign-in, network or a service error), it says the removal could not be verified and what it could not check. Only when the schedule link, the schedule and the variables are all confirmed gone, and no other tenant in the Automation account still has a `TenuVaultKeyVault` variable, does it advise deleting a Key Vault left by an earlier setup, once no TenuVault setup in this or any other Automation account still has a `TenuVaultKeyVault` variable; otherwise it says what is left and to keep the vault. **Forget on this computer** on the Schedule tab only removes this app's record; the Azure schedule keeps running, which the button says.

## Troubleshooting

| Symptom | First checks |
| --- | --- |
| Every job fails with access denied | The managed identity is missing a Graph role or the storage role, or a new assignment is still propagating. The job output names the type or the container. |
| Job fails reading the Key Vault secret | The Automation account still runs a runbook older than 1.2.0. Run the setup script again to update it; plain backups need no vault. |
| An older cloud backup does not open | It was made before runbook 1.2.0 and is sealed with the recovery key from the old Key Vault. Import that recovery key in TenuVault. Backups made after the upgrade open without a key. |
| Two backups in the same second, one fails | The folder claim refused the second writer, by design. It writes nothing and the next slot runs normally. |
| The app shows no cloud run | The pasted setup points at another storage account than the tenant uses in the app, or no run finished yet. Check the Automation job list first. |
| The Schedule tab shows an older cloud run than expected | The latest runs could not write their status: no storage token, the identity's role on `intune-backups` removed, the storage firewall rejecting the Automation account, or the storage account unavailable. Open the Automation account's job history and the failure alert: the job output names the storage error ("Could not record the cloud backup status"). Restore the role or use a Hybrid Runbook Worker with access to the Blob endpoint, then start the runbook once. |
| A profiled run says its scope is missing or empty | Check the `BackupProfile` and `TenantKey` link parameters and the matching `TenuVaultProfileFolders` variable. Use registry folder names. |
| A job cannot reach private storage | Check that its schedule links to the intended Hybrid Runbook Worker group. From the worker, verify Blob endpoint DNS and connectivity and check the token identity's storage grant. |
| No change report arrives | Check the runbook output of the backup: it says when there was no earlier complete plain backup of the tenant (and how many sealed ones it skipped) or the backup completed with warnings. Then check the watcher: reports wait while its mail is not verified, and the heartbeat's last error names a failed send. |
| Costs | Automation job minutes for one short run per slot and the storage you already pay for. Retention does not run in Azure, so watch container growth. |

## Related pages

* [Schedule backups](/backups/schedules/)
* [Intune backup without a server](https://www.tenuvault.com/guides/intune-backup-without-a-server)
* [Backup storage and retention](/backups/storage/)
* [Backup Reader for scheduled backups](/backups/backup-reader/)
* [Conditional Access and TenuVault](/security/conditional-access/)
