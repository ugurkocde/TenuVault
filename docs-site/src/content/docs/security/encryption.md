---
title: "Encryption and recovery key"
description: How TenuVault protects backups on your device, in Azure and in Amazon S3, and when you need the recovery key.
---

TenuVault encrypts every backup it keeps on your device. Azure encrypts your JSON backups at rest, and your Azure role assignments decide who can read them. For [secondary copies](#secondary-copies), the destination and copy format determine whether you also need a TenuVault recovery key.

## What is encrypted, and how

| Data | Where it lives | Protection |
| --- | --- | --- |
| Backups on this device | The backup folder you choose | AES-256-GCM, with the TenuVault backup key |
| [Secondary copies](#secondary-copies) | A separate folder, network share or Amazon S3 prefix | TenuVault encrypts folder copies. New S3 destinations use TenuVault encryption before upload by default and S3 encryption at rest. |
| Backups in Azure | The `intune-backups` container in your storage account | Not encrypted by TenuVault. Azure Storage encryption at rest, HTTPS in transit, and your Azure role assignments. See [Backups in Azure](#backups-in-azure). |
| Azure backups made by TenuVault versions before plain Azure backups | The same container | AES-256-GCM with the backup key of the device that made them. See [Older encrypted Azure backups](#older-encrypted-azure-backups). |
| Cloud backups | The `intune-backups` container in your storage account | See [Cloud backups](/backups/cloud/). |
| Cloud backup result notes | `tenuvault-backup-results/cloud-backup-outcomes/` in your storage account | Not encrypted by TenuVault, like other Azure backups. The notification watcher alerts from them without opening any backup. Status, backup folder name, counts, failed type names, run id and time; no policy content. With [change reports](/backups/cloud/#change-reports-by-email) on, also up to five policy names per kind of change and who changed them. See [the result note](/backups/cloud/#the-result-note). |
| Cloud change reports | `tenuvault-backup-results/cloud-change-reports/` in your storage account, until the watcher sends them (7 days at most) | Not encrypted by TenuVault, like other Azure backups, and only written when you turn them on. Policy and setting names, and with **With setting values** their values; never secret values. See [Change reports by email](/backups/cloud/#change-reports-by-email). |
| Audit trail and tenant metadata on this device | The backup folder you choose | AES-256-GCM, with the TenuVault backup key |
| Audit trail and tenant metadata in Azure | The `audit-logs` and `tenant-metadata` containers | Not encrypted by TenuVault. Protected by your storage account's own encryption and access control. |
| Microsoft token cache | Your user profile | Windows DPAPI or the macOS Keychain |
| Tenant profiles, license key, backup keys and settings | Your user profile | Windows DPAPI or the macOS Keychain |
| Backup ZIP exports | Wherever you save them | Not encrypted. See [ZIP exports are not encrypted](#zip-exports-are-not-encrypted). |

<!-- nightly-roles -->

With [Windows service roles](/getting-started/multiple-admins/#give-each-admin-a-role), shared history goes through the service. Restricted readers need no key or file access. Administrators and people with key export permission can save the service key. Raw export is separate. Direct Blob access, account keys and SAS can expose unmasked backups outside the app.

## The backup key

The first time TenuVault needs it, it generates a random 256-bit master key on your machine. The key is stored in TenuVault's encrypted app store, which is protected by your operating system account:

* **Windows:** DPAPI, bound to your Windows user account.
* **macOS:** the Keychain.

Only your user account on this machine can unlock it. Another Windows user, or the same data copied to another machine, cannot read it. That is why you need the recovery key to read backups on this device anywhere else.

Stable and nightly builds use the same backup keys. Updating or reinstalling the app keeps your backups readable as long as your TenuVault profile and operating system credentials remain available. A clean installation without that profile needs the [recovery key](#import-a-recovery-key-on-another-machine) from the original installation. The backup folder alone does not contain the keys.

If the operating system cannot provide this protection, TenuVault refuses to start rather than store keys or tokens in plain text.

## Backups on this device

When you choose **This device, encrypted** as storage:

* Every backup file is encrypted with AES-256-GCM, which also detects any change to the file.
* File names are derived from a keyed hash, so the folder reveals neither policy names nor content.
* New and rewritten backup files are bound to their tenant folder, so a bound file copied into another tenant's folder cannot be decrypted there. Older files stay readable and are bound when TenuVault next rewrites them.
* The default folder is `TenuVault Backups` in your Documents folder. You can change it under **Settings** > **Storage and recovery** with **Change folder**. Changing the folder does not move existing backups.
* Because the files are encrypted, you can keep the folder on a network share.

If local backup files exist or a tenant uses local storage, **Overview** and **Settings** show a persistent notice until you save the current recovery key. Select **Go to Save recovery key** to reach the export action in Settings. Local backups remain available while the notice is shown. The notice disappears after a successful export.

If TenuVault cannot check the backup folder because access is denied or a drive is offline, Settings still shows the folder and key fingerprint. The recovery notice stays visible until you save the current recovery key, even if TenuVault cannot confirm whether the folder contains backups. You can save the key while the backup folder is unavailable.

## Backups in Azure

When you choose **Your Azure storage account** as storage:

* Each backup file is uploaded as plain JSON over HTTPS. TenuVault does not encrypt it.
* Azure Storage encrypts all data at rest with Microsoft-managed keys, or with your own keys if you configure customer-managed keys on the storage account.
* Your Azure role assignments decide who can read, write and delete backups. Direct read access exposes backup contents without a recovery key. Restores also require Microsoft permissions. See [Work with other admins in one tenant](/getting-started/multiple-admins/).
* No recovery key is needed for these backups, and none is asked for when you choose Azure storage.

### Who is trusted

Anyone who can write to the `intune-backups` container is trusted like an Intune admin. TenuVault restores what it finds there, including replacing live policies in place and restoring assignments, so a person who can change a backup file can change what a restore writes to Intune. Treat the blob data roles on the storage account like Intune admin rights:

* Grant **Storage Blob Data Contributor** (or **Storage Blob Data Reader**) only to the security group of your Intune admins. The [storage setup script](/getting-started/create-storage-account/) assigns the roles to one admin group for this reason.
* Keep blob soft delete on, so a deleted or overwritten backup can be recovered. The storage setup script turns on seven days of soft delete for blobs and containers, and blob versioning when you set up the [Backup Reader](/backups/backup-reader/).
* Review the role assignments on the storage account with your other Azure access reviews.

In a storage account several tenants share, each backup's `metadata.json` and ownership marker name its tenant. Each tenant lists, restores and downloads only its own backups. Only a backup that names this tenant can replace live policies, restore assignments, revert or recreate; one that records no tenant can still be restored as an unassigned copy. See [When replace in place is blocked](/restore/modes/#when-replace-in-place-is-blocked).

### Secret OMA-URI values

A backup keeps the plain-text values of secret OMA-URI settings (for example Wi-Fi keys or certificate passwords) that Microsoft Graph returns, so a restore can put them back. In Azure these values are readable by everyone who can read the `intune-backups` container. Limit read access to the storage account accordingly. This keeps restores complete: a backup with masked values (`****`) cannot restore those settings.

:::note
The audit trail and tenant metadata that TenuVault keeps in Azure are not encrypted by TenuVault either. Control access to them with Azure role assignments on the storage account.
:::

### Older encrypted Azure backups

TenuVault versions before plain Azure backups encrypted each Azure backup file with AES-256-GCM on the device before upload, with that device's backup key. Those backups stay where they are and stay readable:

* On a device that has the key, they open as before, side by side with new plain backups. Retention treats them like any other backup.
* On a device without the key, each of them says "This backup was encrypted by an earlier TenuVault version. Import the recovery key of the device that made it to open it." **Backup & Restore** shows a notice with **Import recovery key** when this tenant's storage account holds such backups. Your other backups keep working, and a backup whose metadata cannot be read is never deleted by retention.
* New backups are always plain, also on a device that has the old key. Nothing is re-encrypted or rewritten.

To open older encrypted backups on a new machine, import the recovery key of the device that made them, as described in [Import a recovery key on another machine](#import-a-recovery-key-on-another-machine).

## Secondary copies

<!-- nightly-0.7 -->

New Amazon S3 destinations default to **Encrypted with the TenuVault recovery key**. Existing destinations retain their format. Choosing **Readable JSON** exposes sensitive values such as secret OMA-URI settings to anyone with storage read access. S3 encrypts objects at rest. You can also specify a KMS key for server-side encryption in either format. Recovery then requires permission to use that KMS key.

* **Readable JSON** uses a `.json` catalog and one or more `.json` data files. No TenuVault recovery key is needed. Checksums detect corruption. Someone with write access could replace both the data and the checksums, so only recover copies from a source you trust.
* **Encrypted with the TenuVault recovery key** uses AES-256-GCM before upload. Keep the `.tvc` file, all accompanying `.part` files and the original recovery key. Store the key separately. Folder and network share copies always use this format. For a shared Windows schedule, save the service's key.

Existing S3 configurations without a format stay encrypted. Changing formats leaves earlier copies unchanged. [Save a recovery index](/settings/#monitor-delivery-and-keep-a-recovery-index) before switching. The index identifies the copies and their location. It contains no key. Both formats are encrypted when imported into local backup storage.

## The recovery key

The recovery key is a copy of your backup keys. You need it to:

* Read backups on this device from another machine.
* Read backups on this device after reinstalling without the original TenuVault profile, or after your Windows or macOS user profile is reset.
* Read backups on this device after choosing to start over with empty app data.
* Recover an encrypted secondary copy on a computer that lacks the original key.
* Open Azure backups that an earlier TenuVault version encrypted, on a machine other than the one that made them.

Azure backups made by this version do not need the recovery key.

:::danger
Without the recovery key, backups on this device can only be read on the machine and user account that created them. If that machine or profile is lost, those backups cannot be decrypted by anyone, including TenuVault.
:::

### Save the recovery key

1. Open **Settings** and go to **Storage and recovery**.
2. In **Backups on this device**, under **Encryption key**, click **Save recovery key**.
3. Choose where to save the file. The default name is `TenuVault recovery key <fingerprint>.txt` in your Documents folder.
4. Move the key into your password manager or another secure store, then delete the file.

The file contains the key fingerprint and the recovery key, which starts with `TVK2.`. The saved bundle includes every key this machine has used, so all older backups stay readable. The file itself warns: "Anyone with this key and your backup files can read your Intune configuration."

The **Key fingerprint** shown in Settings is a short, non-secret identifier of the current key. Use it to tell keys apart; it cannot be used to decrypt anything.

<figure class="docs-screenshot" data-focus="41.5 89.4 27 6">
  <a href="/images/screenshots/settings-storage.webp" aria-label="Open full-size screenshot of the Save recovery key and Import a recovery key controls in Storage and recovery">
    <img src="/images/screenshots/settings-storage.webp" alt="The Save recovery key and Import a recovery key controls in Storage and recovery" width="2880" height="1500" loading="lazy" decoding="async" />
  </a>
  <figcaption>Use Save recovery key on the original device and Import a recovery key on the device that needs to read the backups.</figcaption>
</figure>

### Import a recovery key on another machine

1. Open **Settings** and go to **Storage and recovery**.
2. In **Backups on this device**, click **Import a recovery key**.
3. Paste the key (`TVK2.` bundles and older `TVK1.` keys are accepted) and click **Import**.

The imported key becomes the key for new backups on this device. Keys that were already on the machine are kept, so backups made with them stay readable. Older encrypted Azure backups made with the imported key open as well.

You can also import a key from the notice on **Backup & Restore** that lists older Azure backups this device cannot open.

:::caution
After importing keys, click **Save recovery key** again, even if the fingerprint stayed the same. The fingerprint identifies only the key used for new backups. If an earlier version recorded only that fingerprint and your profile contains several keys, TenuVault asks you to save the complete bundle again.
:::

## ZIP exports are not encrypted

The **Download** button on a backup creates a ZIP file with the backup's content in plain JSON, so you can read or archive it outside TenuVault. Protect these files like any other copy of your Intune configuration. Configuration can include sensitive values, such as the plain-text values of secret OMA-URI settings captured in a backup.

## If TenuVault cannot unlock its data

If the operating system refuses access, for example because a macOS Keychain prompt was denied, TenuVault shows **TenuVault cannot unlock its saved data.** and closes. Nothing is changed. Allow access, then start TenuVault again. When TenuVault was started in the background, at sign-in or for a scheduled backup, it closes without this message.

If the operating system gives access but the saved data cannot be decrypted, for example because another Windows or macOS user created it or the macOS Keychain was replaced, the same message offers two choices:

* **Quit:** nothing is changed. Fix the cause, for example by starting TenuVault as the user who created the data, and start again.
* **Delete backup key and start over:** the unreadable data is kept aside as a backup file and TenuVault starts empty. This deletes the backup encryption key from the active app state, along with your sign-ins and license. Backups on this device become unreadable unless you exported their recovery key, and so do Azure backups that an earlier TenuVault version encrypted with it. Azure backups made by this version stay readable. You sign in to your tenants and activate your license again.

To save the key before starting over, choose **Quit**, restore access to the saved data, then use **Settings** > **Storage and recovery** > **Save recovery key**. An unreadable saved-data copy does not replace an exported recovery key. If you already saved the key, use **Import a recovery key** in the same Settings section after starting over. Starting over leaves the backup files in their folder or Azure storage account.

If a stored backup keyring is malformed, TenuVault reports an error and preserves it instead of creating a replacement key or importing over it. Recover the original `app-state.bin` before continuing.

## What encryption does not protect against

* Someone who has both your backup files on this device and your recovery key can read them. Store the key like a password.
* Azure backups are as private as your storage account's access control. Anyone with a blob data role on it can read them, and anyone who can write to the container can change what a restore writes to Intune.
* A storage administrator can still delete backups or deny access to them. Keep soft delete on and keep independent copies of important backups.
* Once a backup is shown in TenuVault, for example in the restore preview, its content is visible to the signed-in admin.

## Related pages

* [Security and privacy](/security/)
* [Work with other admins in one tenant](/getting-started/multiple-admins/)
* [Choose where backups are stored](/getting-started/choose-storage/)
* [Backup storage and retention](/backups/storage/)
* [Disaster recovery](/restore/disaster-recovery/)
