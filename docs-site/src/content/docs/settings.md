---
title: "Settings reference"
description: Every control on the Settings page, what it does and when to use it.
---

**Settings** holds sign-in, backup storage, encryption, background backups, notifications, PDF branding, import and export, and updates for this computer. Open it from the bottom of the sidebar.

Choose a section in the list on the left to open it: **Sign-in**, **Services and permissions**, **Storage and recovery**, **Background backups**, **Notifications**, **PDF branding**, **Import and export**, **Updates**, **Appearance** and **About**. One section shows at a time, starting with **Sign-in**. When no tenant on this computer is on Pro or Enterprise, **Notifications** and **PDF branding** carry a **Pro** badge in the list; both sections still open. **Notifications** links to the [Alerts](/notifications/) page in the sidebar, where alerts, channels, change watching and deliveries are set up. On a narrow window the list becomes a row above the section.

Personal settings apply to this profile. Use [Import and export](#import-and-export) to give another admin a settings file or keep a copy. Admins who choose the same Azure Storage account share backups. They can also read the shared audit history if their tenant has [audit trail access](/audit-log/). Each profile keeps its own settings by default.

<!-- nightly-0.7 -->

To share backup choices across computers, open **Storage and recovery > Azure settings sync**. Each profile [opts in separately](/getting-started/multiple-admins/#sync-backup-choices-between-computers). The profile that first publishes the settings manages the desktop schedule and automatic cleanup.

Under **Storage and recovery > Shared administration**, [Windows service roles](/getting-started/multiple-admins/#give-each-admin-a-role) determine which tabs appear. **Access** manages assignments. **Notifications** replaces the service channel list and leaves personal alerts alone. Settings files omit assignments, webhook addresses and service keys.

## Appearance

The **Appearance** section sets the color theme, sidebar density and language.

Under **Sidebar density**, choose **Compact** to fit more pages, **Balanced** for the default spacing or **Roomy** for larger text and more space between pages. The sidebar updates immediately and remembers your choice on this computer.

| Option | Effect |
| --- | --- |
| **Use system setting** | Follows the light or dark mode of Windows or macOS, and switches when it changes. Default. |
| **Light** | Always light. |
| **Dark** | Always dark. |

**Language** offers English, German, French, Spanish, Dutch and Turkish. **Use system language** follows the language of Windows or macOS and is the default; other system languages show English. A change applies at once and only on this computer. Translations are included in the app, so no text is sent to a translation service.

The choice covers the window, dialogs, notifications, the tray menu, PDF reports and the help text at the top of the PowerShell setup scripts. CIS certification statements and benchmark content, official requirement texts, CSV and JSON exports, the script code, and messages sent by email, Teams or webhook stay in English in every language.

## Sign-in

The **Tenants** card shows, for each connected tenant, who you are signed in as and where its backups are stored, for example **Signed in as admin@contoso.com · Backups: This device (encrypted)** or the name of the Azure storage account. **Not signed in** means TenuVault has no valid sign-in for the tenant.

If no tenant is connected, the card shows **No tenants yet.** with a link to **Set up your first tenant**.

| Control | What it does |
| --- | --- |
| **Sign in** / **Sign in again** | Opens a Microsoft sign-in for the tenant, pre-filled with the account last used. You must sign in to the same tenant; otherwise TenuVault shows **You signed in to a different tenant. Sign in with an account from this tenant.** Signing in again also rechecks the tenant's license. |
| **Change storage** | Opens **Backup storage for &lt;tenant&gt;**, where you choose between **This device, encrypted** and **Your Azure storage account**. For Azure, **Save** is available once **Check access** shows **Access confirmed**. |

### Change storage

1. Select **Change storage** for the tenant.
2. Choose the new location. For Azure, choose the **Storage account** and select **Check access** until it shows **Access confirmed**.
3. Select **Save**. TenuVault confirms with **Backups for &lt;tenant&gt; now go to &lt;location&gt;.**

New backups go to the location you choose. Existing backups stay where they are and are only listed while that location is selected. Azure storage needs the Pro or Enterprise plan. For the options and errors, see [Choose where backups are stored](/getting-started/choose-storage/).

To add or remove tenants, use **Tenants**. See [Manage tenants](/tenants/).

<figure class="docs-screenshot" data-focus="75.3 28.1 19.8 5.8">
  <a href="/images/screenshots/settings-signin.webp" aria-label="Open full-size screenshot of the sign-in and storage controls">
    <img src="/images/screenshots/settings-signin.webp" alt="Sign-in settings with Sign in again and Change storage beside each connected tenant" width="2800" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose Change storage on the row for the tenant you want to move. The example uses local storage for Contoso and Azure for Fabrikam.</figcaption>
</figure>

## Services and permissions

Choose a tenant, then turn on the services you want to back up under **Backup services**. **Conditional Access** has its own row below **Entra ID** and can stay on when **Entra ID** is off.

The sidebar also lists **Entra ID** and **Intune** under **Protect** > **Backup & Restore**. An enabled service with access opens backup contents filtered to that service. **Needs access** opens this Settings section for a service you chose that the current sign-in cannot read. It stays enabled. Open **Details** on the service notice to see the areas that need access and guidance for your sign-in method. **Off** also opens this Settings section. Badges follow the selected tenant. While service status is loading or unavailable, links open filtered backup contents without a badge. The backup page's **Service** filter only changes the view; use the switches here to change future backup coverage.

<figure class="docs-screenshot" data-focus="64.5 47.4 30 6.7">
  <a href="/images/screenshots/settings-services.webp" aria-label="Open full-size screenshot of the three backup service switches">
    <img src="/images/screenshots/settings-services.webp" alt="Backup services with Entra ID off and both Conditional Access and Intune on" width="1640" height="1250" loading="lazy" decoding="async" />
  </a>
  <figcaption>Use the switch on the Conditional Access row to include it in backups. In this example, it stays on while Entra ID is off.</figcaption>
</figure>

Expand **Areas and access** on a service to review its permissions and the last backup result.

| Control | What it does |
| --- | --- |
| Service switch | Changes what new manual and scheduled backups cover. Turning Intune off asks for confirmation and names what will stop being backed up. Existing backups keep their contents. Backup history and Schedule show **Intune is off** when it is off. |
| **Optional areas** | Turn the service on first. Review the personal data stored for areas such as Groups and Devices before switching them on. **Standard areas** follow the optional ones. Both tables show backup and restore permissions for enabled areas. |
| **Access to request** | Choose **Backup** or **Backup and restore**. Changing the level grants no permissions and never blocks a restore your token allows. |
| Missing permissions | For your own registration, select **Add in the app** to review additions before approving them. Expand **More options** for Azure CLI commands, the Entra registration link or text for your administrator. For the TenuVault app, select **Review TenuVault app permission packs**. |
| **Check again** | Rechecks current access after a permission, consent or registration change. Run a backup afterwards to verify reads. |

**Permissions present** means the token carries the permissions. **Verified by the last backup** means the selected types were actually read, with the date and whether it used your sign-in or the Backup Reader. A Backup Reader loss remains visible even when your own backup verifies the same area. A refusal with the permission present may involve an admin role or license; TenuVault says when it cannot tell which. A type the reader leaves out by design needs no fix.

If a row says **Restore permissions missing**, expand **Areas and access** to see the write permissions requested. Choose **Backup** if you only need read access.

When a backup could not read selected types, the report says **The backup on [date] with your sign-in could not read: [types]**. This describes those types, not the result of the whole backup. Reopening Services refreshes the report, and a changed connection clears verification from the previous sign-in while the current report loads.

Below the services, expand **Connection health** to check **Microsoft Graph sign-in**, **Backup Reader** and **Backup storage** separately. This section opens automatically when a connection needs attention. Expand **Feature permissions** to check access for features such as Conditional Access change watching.

Opening **Services and permissions** requests a fresh token or reuses a check from the last minute. This never opens a sign-in window or blocks a backup. **Check again** requests a fresh check, including for the Backup Reader.

A storage token does not verify the storage account's write access, data role or firewall. A backup proves files can be written. Local storage needs no token. Run a backup to verify writes to the selected folder.

Intune's confirmation is enforced when the setting is saved. With Intune off, All tenants, the dashboard's Next Backup tile, tenant summaries in grid and list view, backup history and schedules say that new backups leave out Intune. The schedule and existing backups stay available.

<figure class="docs-screenshot" data-focus="76.7 46.7 20 19.1">
  <a href="/images/screenshots/settings-intune-off.webp" aria-label="Open full-size screenshot of the Intune coverage notice">
    <img src="/images/screenshots/settings-intune-off.webp" alt="The Next Backup tile shows an active schedule and a warning that Intune is off for new backups" width="2170" height="1060" loading="lazy" decoding="async" />
  </a>
  <figcaption>A schedule can still be active while Intune is off. Choose Turn on Intune from this notice to review coverage.</figcaption>
</figure>

Changes since the previous snapshot appear above **Backup services**. Replaced registrations name the previous client ID and the permissions the replacement lacks. Changes found under an earlier sign-in say when they were found without naming the account. Displaying the changes acknowledges exactly that report. Later observations stay unacknowledged.

<figure class="docs-screenshot" data-focus="6.1 50.4 40.6 4.4">
  <a href="/images/screenshots/missing-permission.webp" aria-label="Open full-size screenshot of the missing permission options">
    <img src="/images/screenshots/missing-permission.webp" alt="The expanded Intune row lists DeviceManagementConfiguration.ReadWrite.All above Add in the app and More options" width="1620" height="1328" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the permission name under Areas and access. Select Add in the app to preview the change or expand More options for manual steps.</figcaption>
</figure>

See [App registration and delegated permissions](/security/permissions/) and [Conditional Access backups](/backups/conditional-access/).

A completed backup with unread types keeps its result open so you can read the coverage warning and the reason for each type. Close it when you have reviewed the result.

## Storage and recovery

### Backups on this device

This card applies to tenants that keep backups on this device. Every backup file is encrypted with AES-256-GCM; file names reveal nothing about your policies.

| Control | What it does |
| --- | --- |
| **Import backup ZIP** | Imports a backup exported as a ZIP file. TenuVault shows the source tenant, backup ID and SHA-256 hash, and asks you to confirm with **Import locally**. The snapshots are encrypted on this device. Import never changes Intune. See [Backup storage and retention](/backups/storage/). |
| **Folder** | Shows the current backup folder. Default: `Documents/TenuVault Backups`. |
| **Change folder** | Chooses another folder, including a network share. Changing the folder does not move existing backups; move the folder's contents yourself to keep them visible. |
| **Open folder** | Opens the backup folder in Explorer or Finder, creating it if needed. |

After an import, TenuVault shows **Imported &lt;backup&gt;. Select this device as storage for tenant &lt;tenant id&gt; to preview and restore it.** The archive must be smaller than 128 MiB, and your license must cover the source tenant.

### Encryption key

The backup encryption key is protected by your Windows account or macOS Keychain. It encrypts backups on this device. Backups in Azure storage are not encrypted by TenuVault and do not need it, except Azure backups that an earlier TenuVault version encrypted with it.

| Control | What it does |
| --- | --- |
| **Key fingerprint** | Identifies the current key. The recovery key file name includes it. |
| **Save recovery key** | Saves the recovery key to a text file, by default `Documents/TenuVault recovery key <fingerprint>.txt`. The saved bundle includes all previous keys on this device. |
| **Import a recovery key** | Opens a field where you paste a recovery key (`TVK2.` bundle, or a legacy `TVK1.` key) and select **Import**. |

After you import a key, the imported key encrypts new backups on this device, and backups made with the previous key stay readable. Save a new bundle after importing keys, so your saved recovery key covers every key on this device.

TenuVault reads the backup inventory of each tenant connected on this device that keeps its backups in the folder, exactly as a backup would. When that inventory holds backups this device cannot read, because another installation made them with a different key or the files are damaged, the card and **All tenants** show **This folder has backups this device cannot read**, with **Import recovery key** and **Choose another folder** under **Details**. Backups to an affected tenant fail until one of the two is done. See [A folder with backups this device cannot read](/backups/storage/#a-folder-with-backups-this-device-cannot-read).

When local backup files exist or a tenant uses local storage, **Settings** and **Overview** show a recovery key notice if no export is recorded for the current key. Select **Go to Save recovery key** to reach the export action. The notice disappears after you save the key. It does not block local backups. Starting over deletes the backup encryption key from the active app state. Backups on this device become unreadable unless you exported their recovery key, and so do Azure backups that an earlier TenuVault version encrypted with it. Azure backups made by this version stay readable.

:::caution
Without the recovery key, backups on this device can only be read on this computer by this user account. Save it in your password manager and delete the file. See [Encryption and recovery key](/security/encryption/).
:::

<figure class="docs-screenshot" data-focus="41.4 89.2 27.1 6.7">
  <a href="/images/screenshots/settings-storage.webp" aria-label="Open full-size screenshot of the recovery key controls">
    <img src="/images/screenshots/settings-storage.webp" alt="Save recovery key and Import a recovery key under Encryption key for local backups" width="2880" height="1500" loading="lazy" decoding="async" />
  </a>
  <figcaption>Use Save recovery key on the original computer. On the other computer, choose Import a recovery key.</figcaption>
</figure>

### Restore write history

When a restore write ends without a clear answer (for example a timeout or a dropped connection), TenuVault records it and blocks an identical write until you confirm what happened. This history is where you do that.

| Control | What it does |
| --- | --- |
| **Restore history tenant** | Chooses the tenant whose history is shown. Viewing it needs a current sign-in to that tenant, a license that covers it and management access to a service the tenant backs up: Intune, or Entra Conditional Access when Intune is off for the tenant. |
| **Refresh history** | Reloads the list. If it fails, the previous records stay visible with an error. |

Each entry shows the object name, time, state, tenant and the request (method and path). Request payloads and tokens are not stored. Interrupted writes stay blocked across restarts.

| State | Buttons | Use them when |
| --- | --- | --- |
| `uncertain` | **Confirm applied** | You checked the target tenant in the admin center for the affected service and the change was made. Enter the object ID in the inline form and choose **Save applied ID**; a retry reuses it instead of repeating the write. |
| `uncertain` | **Confirm not applied** | You checked in the admin center for the affected service and the change was not made. The next attempt sends the write again. |
| `reconciled` | **Correct applied ID** | You entered the wrong object ID earlier. Edit the recorded ID in the inline form and choose **Save applied ID**. The next retry reads and verifies the object before any follow-up writes. |
| `reconciled` | **Allow a new operation** | You deliberately want to send the same request again, which may create another object. Do not use it while resuming a repair. |

The object ID must be a GUID. Invalid IDs and failed requests show an error in the form. After a failed save, focus returns to the input. **Cancel** or **Escape** closes the form without saving while no save is in progress. Closing the form returns focus to the record's recovery button or, if the entry is gone, to **Refresh history**, including after a successful save.

Use the admin center named in the confirmation to check the target tenant before you resolve an entry. See [What cannot be restored and restore write history](/restore/limitations/).

### Secondary copies

<!-- nightly-0.7 -->

With Pro or Enterprise, keep a local or Azure primary and send each successful backup to one Amazon S3 prefix and up to two separate folders or network shares. To keep four copies, choose Azure as the primary, then add S3, a local folder and a network share. Each destination is optional. Choose separate paths outside the primary folder and outside one another. In **Storage and recovery** > **Secondary copies**, select a tenant, add each destination and confirm it separately. TenuVault writes a small `.check` file to each destination and reads it back. The file stays there.

* **Folder or network share** always uses TenuVault encryption. Save your recovery key separately first. Use NTFS or a compatible share that supports atomic hard links and allows removal of temporary files. Use a separate device or share to survive loss of the primary disk.
* **Amazon S3** defaults to **Encrypted with the TenuVault recovery key** for new destinations. Save the key first. Existing destinations retain their format, including **Readable JSON**. Older entries without a format remain encrypted. JSON exposes sensitive settings to anyone who can read the objects. Changing the format affects future copies only. See [How secondary copies are protected](/security/encryption/#secondary-copies).

Desktop copies cover new, successful backups made in that profile. For both desktop and shared Windows schedules, types the Backup Reader skips because it lacks an optional permission stay listed as unread. Those exclusions alone do not make the service report **Partial** or prevent a copy, and neither does Windows 365 (available in TenuVault 0.7 or later) without a license or, for the Backup Reader, without its permission. A failed or incomplete read or any other skipped type prevents a copy. TenuVault also excludes item retries, old backups and Azure Automation runs. [Shared Windows schedules](/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer) have their own destinations and recovery key.

#### Set up Amazon S3

1. Enter an existing bucket, its region, the 12-digit bucket owner account ID and a dedicated prefix such as `tenuvault/production`. Use letters, digits, underscores, hyphens and single slashes between path components.
2. Block public access. Restrict the writer to `s3:PutObject`, `s3:GetObject` and `s3:AbortMultipartUpload` on objects under that prefix, for example `arn:aws:s3:::example-archive/tenuvault/production/*`. A separate recovery role needs only `s3:GetObject` on those objects. Neither role needs bucket listing or object deletion. Make sure the recovery role can sign in independently of Microsoft Entra ID.
3. For SSE-KMS, allow the writer `kms:GenerateDataKey` and `kms:Decrypt` and the recovery role `kms:Decrypt` on the key, including access through its key policy. This also applies when the bucket uses a customer managed key by default. To specify a key, enter its ARN from the bucket’s region. Keep old keys enabled for the life of their backups. AWS encryption at rest and TenuVault encryption before upload are separate protections.
4. Check **Copy format**, select **Review S3 destination** and confirm **Enable copies**. Use **Check bucket settings** to inspect versioning, Object Lock, the latest catalog’s retention date and its lifecycle expiration when available. Optional permissions include `s3:GetBucketVersioning` and `s3:GetBucketObjectLockConfiguration` on the bucket and `s3:GetObjectRetention` on objects. **Unavailable** can indicate missing permissions.

For protection against deletion, enable versioning and Object Lock and configure default retention in S3 before uploading. TenuVault does not set retention on individual objects. Object Lock alone gives no retention period. Governance mode permits authorized bypass. Compliance mode prevents shortening the retention period, even by the root user. The catalog’s dates say nothing about its parts. Keep every part at least as long as its catalog and allow for the interval between uploads. Deletion markers and lifecycle transitions to archive storage can still prevent immediate access. Test recovery using the recovery role.

The AWS SDK uses credentials available to the operating system account running the app. Creating an IAM user or configuring GitHub Actions does not sign in the desktop app. On macOS, apps opened from Finder do not inherit credentials exported in Terminal. If you use the default AWS profile, check it with `aws sts get-caller-identity --profile default`, then quit and reopen TenuVault after updating the profile.

If AWS rejects the credentials, check the profile or renew the session. For a region mismatch, check the bucket's actual region. S3 can return **Access denied** for both an incorrect owner account ID and missing permissions. Check the owner, the exact prefix and any KMS permissions. If a recovery file is missing, check the catalog name, its parts and the bucket lifecycle.

#### Monitor delivery and keep a recovery index

For each destination, check the latest verified backup, upload time, size, data segment count and, for encrypted copies, the key fingerprint. During a transfer you can also see progress and speed. A successful destination check alone does not mean a backup has arrived.

A failed delivery leaves the primary intact and the other destination continues independently. Reserve local disk space for a separate encrypted queue for each destination. Primary cleanup pauses while any copy still needs data from the primary. Once staged, a copy can retry delivery even without primary access. TenuVault retries automatically while running. After 24 failed reads from the primary, automatic retries stop. Retention stays paused until you retry successfully or discard the unfinished copies. **Retry now** retries without another Microsoft backup if the primary still exists. If access is permanently lost, **Discard pending and stop** clears undelivered work for the selected destination after confirmation. It leaves the primary and any remote files in place. Manage secondary retention at the destination. Retain all matching parts for as long as their catalogs and configure cleanup of abandoned multipart uploads.

After a verified copy, select **Save recovery index** for each destination. TenuVault reads the saved file back, compares the bytes and validates the index. Store each index off the computer, separately from any recovery key. It contains the tenant ID, location, capture dates and catalog names. Protect it against disclosure or replacement. The index is a guide to locating backups. Use **Verify recoverability** to check the backup itself. Refresh it after new copies and before changing destinations or stopping copies. Only currently configured destinations can export an index. Selecting the same destination keeps its index. Changing the format or KMS key starts a new index even for the same bucket and prefix. Keep `kms:Decrypt` on the previous key to read copies made with it.

#### Recover a backup

1. On a new computer, choose **Recover without Microsoft sign-in** on the welcome screen or under **Settings** > **Storage and recovery** > **Secondary copies**. Enter the original tenant ID from your recovery records. For an encrypted copy, [import the original recovery key](/security/encryption/#import-a-recovery-key-on-another-machine). Readable JSON needs no TenuVault recovery key. Use only a trusted source because a writer can replace both the JSON data and its checksums.
2. If the tenant is already connected, you can instead select it and open **Recover a backup** under the desired destination. TenuVault fills in the latest verified copy when available. Choose an earlier capture by date or select **Import recovery index** to load another set of copies. This leaves future deliveries unchanged. For a folder index, choose the folder when prompted.
3. Without an index, you can enter another S3 destination and the exact catalog name or choose **File on disk** for a downloaded catalog. Keep the original `.tvc` and any `.part` files together, or the `.json` catalog and all its `.json` data files together. S3 recovery only needs `s3:GetObject` for those objects and `kms:Decrypt` if applicable. It writes no check file.
4. Choose **Verify recoverability** to read the entire backup without importing it. To recover it, choose **Review and import locally**, confirm the tenant, capture date and backup ID, then choose **Import locally**. Large imports read the data twice. Both verification and import can incur transfer fees.

TenuVault checks the source tenant against the index and backup, then imports only to that tenant’s encrypted local storage after confirmation and the usual license check. An existing backup with the same ID is preserved. No Microsoft sign-in is needed to verify or import. Once Microsoft sign-in is available, connect the original tenant, select local storage and open **Backup History** to preview a restore. Verification and import leave Microsoft settings unchanged.

### Shared administration on Windows

<!-- nightly-0.7 -->

On Windows, Pro and Enterprise operators can [share a schedule on one computer](/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer). Install the service for the tenant first. In **Storage and recovery**, select **Connect to this computer’s service** to load its schedule, Backup Reader and retention settings.

<figure class="docs-screenshot" data-control="shared-heading" data-focus="25.42 12.07 19.63 12.07">
  <a href="/images/screenshots/shared-connect.webp" aria-label="Open full-size screenshot of the Shared administration section in Storage and recovery on Windows">
    <img src="/images/screenshots/shared-connect.webp" alt="The Shared administration section in Storage and recovery on Windows" width="2384" height="646" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select the tenant whose service you want to manage. Connecting this profile leaves the shared schedule unchanged.</figcaption>
</figure>

## Background backups

**Run scheduled backups when TenuVault is closed** is on by default. On an installed Windows or macOS build, enabling a tenant’s automatic schedule activates a per-user Windows Task Scheduler task or macOS LaunchAgent. It checks for due backups at sign-in and every 15 minutes. When TenuVault is closed, a check runs the due backups without opening a window and exits when they finish.

The computer must be awake and you must be signed in to Windows or macOS. Locking the screen is fine. A missed backup runs at the next check after the computer wakes or you sign in. To run backups with nobody signed in, use [Cloud backups in Azure](/backups/cloud/).

Clear the checkbox to stop closed-app backups. If Settings reports an error, select **Retry** to update the operating system scheduler again.

### Backup Reader

Below the Background backups card, the **Backup Reader** card sets up the optional read-only identity that keeps scheduled backups running when a Conditional Access sign-in frequency policy ends your Microsoft session. It is available on Pro and Enterprise in the installed Windows and macOS apps, per tenant and per computer. When several tenants are connected, a **Tenant** selector appears at the top of the card.

Setup cannot be finished in the app alone: an Entra administrator creates the app registration with a script, and for Azure backups an Azure administrator grants the storage role. The card walks through your half in order (**Set up the Backup Reader**, **Save certificate**, copy or save the setup script and the request for your administrator, enter the application ID, **Verify**) and afterwards shows the application ID, the certificate with the thumbprint Entra ID shows, its expiry, the verified permissions and confidence checks (last read test, storage check and last run), with **Test now**, **Renew certificate**, **Verify again** and **Remove**. The **Setup guide** link at the top of the card opens the full guide in every state. From 30 days before the certificate expires, the card shows a warning. When the reader's permissions in Entra ID differ from the ones you verified, the card says what was added or removed and asks you to verify again; scheduled backups keep running with the verified permissions meanwhile.

See [Backup Reader for scheduled backups](/backups/backup-reader/) for who has to do what, the exact permissions, and how these backups differ. For the options that need no application permissions, see [Conditional Access and TenuVault](/security/conditional-access/).

### Menu bar and tray options

On macOS, these Settings labels say **menu bar**. On Windows, they say **tray**.

| Option | Default | Effect |
| --- | --- | --- |
| **Start TenuVault in the menu bar/tray when I sign in to this computer** | Off | Starts TenuVault hidden in the menu bar or tray when you sign in. |
| **Keep running in the menu bar/tray when I close the window** | On | Closing the window hides TenuVault instead of quitting, so schedules keep running. The first time, a notification says **TenuVault is still running**. When off, closing the window quits TenuVault on Windows; on macOS, TenuVault keeps running until you quit it. |

The menu bar or tray icon menu has **Open TenuVault**, **Back up all tenants now**, the next scheduled backup (or **No scheduled backups**) and **Quit TenuVault**. When background backups are active, a row above Quit says **Backups also run when TenuVault is closed**.

### Keep backups for

Sets how long backups are kept: **7 days**, **14 days**, **30 days**, **60 days**, **90 days**, **180 days**, **365 days** or **Forever**. Default: **30 days**. The setting applies to every tenant on this computer.

* On Pro and Enterprise, **Monthly copies** and **Yearly copies** keep one complete backup per month or year after this period. **0** turns them off. The copies stay when a plan ends; changing the numbers needs Pro or Enterprise. See [Monthly and yearly copies](/backups/storage/#monthly-and-yearly-copies).
* Expired backups are deleted after each successful backup. The newest backup is always kept.
* If a backup is incomplete, no older backups are deleted.
* A backup that is the newest copy of a type that later backups left out is kept.
* Community tenants keep all backups for up to 30 days, even if you choose a longer period or **Forever**. Pro and Enterprise tenants keep what you choose.
* When every connected tenant is on Community, periods longer than 30 days and **Forever** are marked Pro and cannot be chosen. If a longer period was saved earlier, Settings shows the saved choice and the 30 days that take effect on Community.

See [Backup storage and retention](/backups/storage/) and [Schedule backups](/backups/schedules/).

<figure class="docs-screenshot" data-focus="41.2 31.4 18.4 3.9">
  <a href="/images/screenshots/settings-background.webp" aria-label="Open full-size screenshot of the backup retention setting">
    <img src="/images/screenshots/settings-background.webp" alt="Background backups on Windows with Keep backups for set to 90 days and monthly and yearly copies set to zero" width="2880" height="3280" loading="lazy" decoding="async" />
  </a>
  <figcaption>Keep backups for controls the retention period. This example keeps backups for 90 days with no monthly or yearly copies.</figcaption>
</figure>

## PDF branding

**PDF branding** puts your company name, logo and colors on every PDF report TenuVault exports: framework comparisons, policy pack assessments, CIS readiness reports and the OpenIntuneBaseline Existing Deployment comparison and Policy Validation reports. A preview of the report cover beside the fields shows the result as you edit.

| Control | What it does |
| --- | --- |
| **Company name** | Required. Replaces TenuVault on the cover and in the running footer, and in the document properties of framework, policy pack and CIS reports. Up to 120 characters. |
| **Upload logo** / **Replace logo** | Adds a PNG or JPEG of up to 1 MB and at most 2048 by 2048 pixels, shown top left on the cover instead of the TenuVault mark. TenuVault checks the file, removes embedded color profiles, text, EXIF and similar data (keeping only basic color and resolution hints), and stores the logo as a PNG scaled to at most 1200 pixels on its longest side. A wide logo on a transparent background works best. Without a logo the cover shows the company name. |
| **Remove logo** | Removes the logo; the cover shows the company name. |
| **Primary color** | The cover band and headings, as `#RRGGBB`. Choose it with the color picker or type it. Headings use a darker shade when the color is too light to read on white. |
| **Accent color** | The accent bar, eyebrows and chart highlights, as `#RRGGBB`. |
| **Prepared by** | Added to **Document control** on the cover. Optional. |
| **Classification** | Added to **Document control** on the cover, for example **Confidential**. Optional. |
| **Footer text** | Replaces the footer on every page. Defaults to the company name. Optional. |
| **Save branding** | Saves the branding on this computer, encrypted with the rest of the app state. New PDF exports use it. |
| **Reset to TenuVault design** | Deletes the saved branding. Reports use the TenuVault design again. Always available, also after a plan ends. |

The OpenIntuneBaseline reports print through the app's built-in Chromium engine, so tenant and policy names in any script, such as Japanese or Cyrillic, print as recorded. Framework, policy pack and CIS reports use a built-in PDF font that prints Western European characters only.

PDF branding needs the Pro or Enterprise plan. It applies to the reports of tenants on Pro or Enterprise: TenuVault checks the plan of the report's tenant every time it generates a PDF, so a report of a Community tenant keeps the TenuVault design even when branding is saved. When no tenant on this computer is on Pro or Enterprise, the section shows a **Pro** badge and the fields are disabled; branding saved under an earlier plan is kept but not applied until a tenant is on Pro or Enterprise again.

Branded reports are fully white label: they carry no TenuVault name or logo. What stays as published is license and attribution text, such as the Elastic License 2.0 notice of the framework mappings, publisher terms (CC BY 4.0, Open Government Licence, NIST) and the OpenIntuneBaseline GPL-3.0 attribution. Tenant data is always printed exactly as recorded: a policy, group or setting value that contains the word TenuVault keeps it. Report notices that name the tool, such as **Independent TenuVault configuration comparison**, name your company instead, and the OpenIntuneBaseline reports leave out the **Generated by** row.

<figure class="docs-screenshot" data-focus="42.4 49.6 35.1 8.7">
  <a href="/images/screenshots/settings-branding.webp" aria-label="Open full-size screenshot of the PDF branding colors">
    <img src="/images/screenshots/settings-branding.webp" alt="PDF branding with primary and accent color fields beside the sample cover" width="2800" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Change the primary and accent colors, then check the sample cover before saving your branding.</figcaption>
</figure>

## Import and export

**Import and export** saves the settings of this computer and of your tenants in a readable JSON file, and applies such a file on another computer, or on this one again later. Use it to set up another admin's TenuVault the same way, or to keep a backup of your configuration. Import and export is available on every plan.

<figure class="docs-screenshot" data-focus="42.5 61.2 13.4 6.1">
  <a href="/images/screenshots/settings-transfer.webp" aria-label="Open full-size screenshot of the settings transfer controls">
    <img src="/images/screenshots/settings-transfer.webp" alt="The Import and export page has separate controls to save a file and to review a file" width="2800" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>On the receiving computer, choose Import settings to review the file before applying any changes.</figcaption>
</figure>

### What the file holds

| Part | Settings |
| --- | --- |
| **This computer** | **Keep backups for**, **Keep running in the menu bar/tray when I close the window**, **Start TenuVault in the menu bar/tray when I sign in to this computer**, **Download and install updates automatically**, **Get nightly builds**, the appearance and the PDF branding with its logo. Only the preferences you changed are written, so defaults stay defaults. |
| Each tenant you choose | Which services are on in **Services and permissions** (Entra ID including its independent Conditional Access switch, and Intune), what is backed up, the backup schedule (on or off, daily or weekly, time and weekday) and the [cloud backup](/backups/cloud/) setup record. |
| **Include connection details** | Optional. For each tenant, the client ID of its app registration and where its backups are stored (this device, or the Azure storage account with its subscription, resource group and region). Another admin can then connect the tenant from the file. Both are identifiers, not secrets. |

A file never holds sign-ins or tokens, license keys, the recovery key or encryption keys, Backup Reader certificates, proxy passwords, client secrets, logs, journals or history. Permissions are not part of the file either: they belong to the app registration in Entra, and every admin signs in with their own account. The access level of each service (**Backup only** or **Backup and restore**) and its opt-in areas, such as Groups, are not in the file either; choose them in **Services and permissions** on the other computer.

### Export settings

1. Select **Export settings**.
2. Tick **This computer** and the tenants to include. Every tenant connected on this computer is ticked at first.
3. Tick **Include connection details** if the file is for an admin who has not connected the tenant yet.
4. Select **Save file**. The default name is `tenuvault-settings-<date>.json`.

<figure class="docs-screenshot" data-focus="9.1 73.1 34.8 3.2">
  <a href="/images/screenshots/settings-transfer-export.webp" aria-label="Open full-size screenshot of the optional connection details">
    <img src="/images/screenshots/settings-transfer-export.webp" alt="Export settings with example tenants selected and Include connection details cleared" width="1248" height="1793" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Include connection details if another admin needs to connect these tenants. Each admin still signs in with their own account.</figcaption>
</figure>

### Import settings

1. Select **Import settings** and open the file.
2. **Review settings from the file** lists each setting with its current value and the value in the file, under **This computer** and one heading per tenant in the file. Nothing changes yet.
3. Tick the settings to apply and select **Apply**. The button counts the ticked settings, for example **Apply 4 settings**.
4. TenuVault shows what was applied and what was not. If you turned on services for a tenant, it checks your sign-in and lists any permissions those services still need, with a link to **Services and permissions**. Restore permissions are listed only for a service set to **Backup and restore**.

Settings that would change are ticked at first. These start unticked and carry a warning, because they change how this computer runs: **Start TenuVault in the menu bar/tray when I sign in to this computer**, **Get nightly builds** and **Backup schedule**. When two computers run the same schedule, the tenant is backed up twice. **What is backed up** names each type it starts or stops backing up, and starts unticked when it stops backing up a type. **Download and install updates automatically** starts unticked when it would turn updates back on while this computer is set to get nightly builds. Turning off a service that is on starts unticked as well, because its settings are no longer backed up for that tenant. A shorter **Keep backups for** starts unticked too: it applies to every tenant on this computer, also those not in the file, and the next complete backup of a tenant deletes its backups older than the new period. When a cloud backup setup or PDF branding reads the same on both sides, the row names the fields that change with their old and new values, for example **Changes the logo (replaced)**. A value the file sets that only matches this computer's default is offered as well, so it stays your choice when a later version changes the default. Settings that change on this computer after the review are not applied; import the file again to review them.

Settings that are already the same are hidden; tick **Show settings that are already the same** to see them. Select **Save current settings first** to export your current settings before you apply anything. Importing that file later brings back the values it holds. Settings still at their default and a tenant without a schedule are not in it, so turn those back by hand if an import changed them.

<figure class="docs-screenshot" data-focus="7.1 60.3 20.8 5.2">
  <a href="/images/screenshots/settings-transfer-review.webp" aria-label="Open full-size screenshot of the settings import review">
    <img src="/images/screenshots/settings-transfer-review.webp" alt="Contoso’s proposed daily 02:00 schedule is unchecked in the import review" width="1632" height="1897" loading="lazy" decoding="async" />
  </a>
  <figcaption>Leave Backup schedule unticked if another computer already runs it. This example would keep the schedule off on the receiving computer.</figcaption>
</figure>

### Which tenant a setting applies to

Settings for a tenant apply only to the tenant with the same tenant ID on this computer. A tenant in the file that is not connected here is listed with **This tenant is not connected on this computer, so its settings are skipped.** If the file has its connection details, **Connect this tenant** opens the guided setup with them filled in. See [Set up from a file](/getting-started/connect-tenant/#set-up-from-a-file). An import never adds, removes or signs in to a tenant.

Where the backups of a connected tenant are stored is shown for information only. To change it, use **Change storage** in [Sign-in](#change-storage), which checks your access first. When the file was exported with a different app registration than the one this computer uses for the tenant, the review says so, because the permissions can differ.

### What is not applied

| The review shows | Why |
| --- | --- |
| A **Pro** badge on PDF branding | No tenant on this computer is on Pro or Enterprise. |
| A **Pro** badge on a daily schedule | The tenant is on Community, which runs weekly schedules. A tenant that already has a daily schedule keeps it. |
| **The plan of this tenant is not known yet** | TenuVault has not checked the tenant's license yet, so it does not turn on a new daily schedule. Import the file again later. |
| **Updates on this computer are managed by your organization.** | An administrator set automatic updates by policy, so neither **Download and install updates automatically** nor **Get nightly builds** is changed. See [Deploy TenuVault in your organization](/deploy/#control-automatic-updates). |
| **The value in the file is not valid.** | That one setting is broken, for example a time that does not exist. The other settings still apply. Connection details that are not valid show as their own row, and that tenant cannot be connected from the file. |
| **Not known to this version, so skipped** | The file comes from a newer TenuVault and holds settings, services or fields this version does not know. Nothing from them is applied; the settings this version knows still are. |

**Keep backups for** is saved as chosen on every plan; on Community, TenuVault keeps at most 30 days, and the review says so.

The whole file is refused, and nothing changes, when it is not a TenuVault settings file, was made by a newer TenuVault that changed the format (**Update TenuVault to import it.**), is larger than 5 MB, or lists a tenant twice or a tenant ID that is not valid. An opened file stays ready to apply for up to one hour, and TenuVault keeps at most five opened files; opening a sixth closes the oldest. When a file is no longer open, import it again.

## Updates

For screenshots and a walkthrough of switching from stable to nightly, see [Try nightly builds from stable](/getting-started/install/#try-nightly-builds-from-stable).

| Control | What it does |
| --- | --- |
| **Download and install updates automatically** | On by default. TenuVault checks 15 seconds after start and every 6 hours, downloads updates in the background and installs them when you quit or choose **Restart and update**. Turning it off prevents installation of a pending update. |
| **Get nightly builds** | Opt into previews between stable releases. A stable release newer than the latest nightly is offered too. Turn it off to return to the current stable release, even if it is older than the installed nightly. |
| **Check now** | Checks immediately. Disabled while automatic updates are off. |
| **Restart and update** | Appears when an update has downloaded. Closes TenuVault, installs the update and reopens the app automatically. |

In the sidebar, **Restart after download** schedules a restart for the build being downloaded. Once ready, **Restart and update** installs it now. To install and leave TenuVault closed, choose **Quit** from the tray or menu bar. Closing the window to the tray keeps the current build running.

The status line shows the current state:

| Status | Meaning |
| --- | --- |
| **Checking for updates...** | A check is running. |
| **TenuVault is up to date.** | No newer version on your channel. |
| **Downloading version &lt;version&gt; (&lt;n&gt;%)...** | An update is downloading. |
| **Version &lt;version&gt; is ready.** | Select **Restart and update**, or it installs when you next quit. |
| **Installing &lt;version&gt;.** | Wait for the installer to finish and TenuVault to reopen. |
| **Review update in Settings** | Check the installer error or compare the running and requested versions. If the old version stays open, check for updates and try **Restart and update** again. |
| **Could not install the update.** | Review the installer or signature error and use **Check now** to retry. |
| **Could not download the update.** | Check your connection and free space, then select **Check now**. |
| **Could not check for updates: &lt;reason&gt;** | The check failed, for example because GitHub is blocked. TenuVault keeps working. |
| **Automatic updates are off.** | You turned automatic updates off. |
| **Your organization manages updates for TenuVault.** | An administrator turned updates off by policy. The checkbox is locked. See [Deploy TenuVault in your organization](/deploy/#control-automatic-updates). |

Stable installs follow stable by default. Enable **Get nightly builds** to receive previews between stable releases, plus any stable release that is newer than the latest nightly. Turn it off to download the current stable release, even if it is older than your installed nightly. Changing channels replaces a pending update and checks the selected channel immediately. See [Install and update TenuVault](/getting-started/install/#updates).

## About

| Item | Shows |
| --- | --- |
| Version | **TenuVault Desktop &lt;version&gt;** |
| Network summary | Which services TenuVault talks to: Microsoft for sign-in, Graph and Azure, GitHub for the Open Intune Baseline catalog and updates, and tenuvault.com for license checks, the [capture check](/security/data-flows/#capture-check), feedback you choose to send and [setup diagnostics](/security/data-flows/#setup-diagnostics) on new installs that share them. |
| **License** | Opens the License page. See [Activate and manage your license](/licensing/manage/). |
| **Website and support** | Opens [tenuvault.com/desktop](https://tenuvault.com/desktop) in your browser. |

The Intune settings catalog ships with TenuVault and needs no download.

## Review scan persistence

Hygiene scan findings and health review finding reconciliation are saved together before returning, reducing repeated encryption and disk writes. A failed batch leaves the previous records intact.



### Backup audit access

The **Backup Reader** card shows a separate audit storage access test and pending audit deliveries. Use the same Azure storage setup values when upgrading its role. Cloud schedule status shows whether its runbook records audit events and whether delivery needs attention. See [Audit trail](/audit-log/) for plan access and storage details.
