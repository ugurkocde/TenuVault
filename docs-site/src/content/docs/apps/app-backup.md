---
title: "App Backup: Intune installers"
description: Back up Intune installers with encryption, export installers offline and restore to a connected tenant. Learn how Windows capture works and what the macOS PKG and DMG preview requires.
faq:
  - question: "Is TenuVault App Backup free?"
    answer: "Yes. App Backup is free on every plan, Community included: listing apps, details, print, script download, the enrollment and assignment checks, installer capture, export and Restore to tenant into the tenant the installer was captured from. Restoring a captured installer into another tenant needs Pro, Enterprise or a running Pro trial on record for that destination tenant. Microsoft authentication and Intune permissions still apply to tenant reads."
  - question: "Do I need to choose an installer from my computer?"
    answer: "No. App Backup is intended to retrieve installer content from Intune. Selecting an existing local file is not an Intune backup. The manual attachment action has been removed."
  - question: "Can this build retrieve Windows or macOS installers from Intune?"
    answer: "The Windows preview retrieves system-context Win32 installer content on a PC enrolled in the selected tenant. It requires Windows approval and an active Intune Administrator or Global Administrator session. The macOS preview requires a signed build that meets the capture policy's minimum version of 0.7.0. It waits for the Intune agent to deliver the selected file."
  - question: "Can I still export a file saved by an earlier version?"
    answer: "Yes. Earlier administrator-selected files remain available as legacy local archives. You can export them offline with the matching recovery key, but they are not captured Intune backups and cannot be used for restore."
  - question: "Can App Backup restore apps?"
    answer: "Yes. Restore to tenant creates a new, unassigned Win32, macOS PKG or macOS DMG app in a connected tenant using an earlier captured installer and reviewed app settings. Arbitrary local packages and metadata-only backups do not qualify. Apps with dependencies, supersedence or Intune-hosted install scripts are not supported yet."
  - question: "Does the app have to finish installing before I can back it up?"
    answer: "No. Windows capture requests the installer directly from Intune using the enrolled PC's identity. On macOS, start backup before Intune downloads the installer. TenuVault can save a complete download even if installation fails. A Required assignment can independently install the app on either device."
  - question: "Does TenuVault change app assignments for me?"
    answer: "No. TenuVault checks device targeting and explains exclusions, filters and missing information. If a targeting change is needed, the administrator makes it in Intune, syncs the PC and selects Recheck assignments. Use a dedicated device group because Required targeting can install the app automatically."
---

**App Backup is free on every plan**, Community included. Restoring a captured installer into a tenant other than the one it was captured from needs Pro, Enterprise or a Pro trial on record for that destination tenant. Open App Backup below **Backup & Restore** in the desktop sidebar.

App Backup's purpose is to retrieve installer content from Intune and retain an encrypted backup. The **Windows capture preview** retrieves system-context Win32 installers on an enrolled Windows PC. Restore can upload a supported captured installer to the same or another connected tenant. The macOS preview requires a signed build and an enabled macOS capture policy. It waits for the Intune agent to deliver the selected file.

The earlier manual-file workflow has been removed. Files already saved by an earlier build remain available as **Legacy local archive**, with an export action. They are not counted as Intune captures.

## What works now

| Action | Availability |
| --- | --- |
| List and search Win32, macOS PKG and macOS DMG apps | Available using your existing Microsoft session |
| View version, logo, description, installation settings, rules and assignments | Available when Intune returns the information |
| Print app details or download available script content | Available; scripts are never executed |
| Read public Windows enrollment metadata | Available on Windows; does not establish installer access |
| Check this PC's app assignments before capture | Automatic on Windows; group membership needs optional directory-read permissions |
| Browse, reconnect and export legacy archives | Available offline with the matching recovery key |
| Retrieve Windows installer content from Intune | Windows preview, system context, up to 2 GiB |
| Retrieve macOS PKG or DMG installer content from Intune | Preview requires signed macOS policy approval and a fresh delivery on this Mac |
| Restore an app using a captured installer | Create a new, unassigned Win32, macOS PKG or macOS DMG app in a connected tenant; restrictions below. Into the source tenant on every plan; into another tenant with Pro or Enterprise for that tenant |

Open **Details** to review bundle IDs, included apps, version detection, minimum macOS version and assignments. You can also review and save available PKG pre-install and post-install scripts as UTF-8 `.sh` files. TenuVault does not run them. These details alone cannot restore an installer. The Windows enrollment and capture checks only apply to Win32 apps.

On a Mac, select **Check this Mac** in the app list to check local MDM enrollment and verify the Microsoft signature on the Intune agent. This check does not need a keychain password. It cannot confirm which tenant manages the Mac or grant access to installers. The button appears when the list includes a PKG or DMG app.

For macOS apps, **Details** shows the committed content version and installer size when Intune reports one matching, fully uploaded file. If the file cannot be verified, those fields stay unavailable. You can still review the other app settings.

## Browse your tenant's apps

1. Select a configured tenant and open **App Backup → Intune apps**.
2. The app table uses the Microsoft session already connected to that tenant. Use **Reconnect Microsoft** only if it is missing or expired.
3. Search by name, publisher, version or installer type, then open **Details**.
4. Review the app's overview, installation settings, scripts, detection and requirement rules, and assignments. Values that Intune does not return stay unspecified.

**Download** appears only when a script's actual content can be retrieved and decoded. A command line referring to a script inside the installer does not make that file available for download. Downloading a script does not execute it or back up the installer payload. Print uses the operating system's printer dialog.

<figure class="docs-screenshot">
  <a href="/images/screenshots/app-backup-apps.webp" aria-label="Open full-size screenshot: app backup apps">
    <img src="/images/screenshots/app-backup-apps.webp" alt="App Backup lists the selected tenant&#x27;s Win32 apps separately from its stored installers" width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>App Backup lists the selected tenant&#x27;s Win32 apps separately from its stored installers. Fictional inventory; capture requires an enrolled Windows PC. Select the image to view it full size.</figcaption>
</figure>

## Back up a macOS installer

The [signed capture policy](/security/data-flows/#capture-check) requires **TenuVault 0.7.0 or later** for the macOS preview. A `0.7.0-nightly` build is earlier than 0.7.0. On those builds, **Start backup** asks you to update before it checks the Mac or requests administrator approval. You can still browse apps, download scripts and export existing backups.

Use a signed TenuVault build on macOS 13 or later with the Microsoft Intune agent installed. Connect your own app registration with delegated `DeviceManagementApps.ReadWrite.All`, `DeviceManagementManagedDevices.Read.All` and `User.Read`. Sign in as an active Intune Administrator or Global Administrator. TenuVault checks the local enrollment and matches the Mac to one managed device in the selected tenant.

1. Choose a PKG or DMG app with one committed installer up to 2 GiB. Start backup **before** the next download.
2. Review the selected app and tenant. Allow TenuVault to register its signed helper on first use. If macOS requests approval, enable TenuVault in **System Settings → General → Login Items & Extensions** and retry. Each job requires local administrator authorization.
3. Once TenuVault is waiting, use **Check status** in Company Portal for a Required app or choose **Install** for an available app. Intune can skip an app it already detects. TenuVault neither assigns nor installs software. Intune can install it independently.
4. Keep App Backup open. The helper waits up to 15 minutes. A complete delivery can be saved even if installation fails. If the file never arrives, check targeting before retrying.

TenuVault verifies the delivery against the committed file ID, size and container type, compares the SHA-256 calculated on each side of the local stream and checks the app settings again. Graph does not supply an independent publisher checksum. A DMG uploaded under a PKG app, or the reverse, is export-only. **Restore to tenant** would recreate the incorrect deployment settings.

## Back up a Windows installer

### Before you start

- Use the current signed TenuVault build on a **Windows PC enrolled in the tenant you are backing up**. The Microsoft Intune Management Extension must be installed and able to contact Intune. A dedicated test PC is useful if you need to change app targeting.
- Connect that tenant using your own app registration. Its existing Microsoft session is reused; a routine backup does not require a separate sign-in. The Microsoft account must have an active **Intune Administrator** or **Global Administrator** role. Custom Intune roles are not supported by this preview.
- The **Windows account running TenuVault must also be a local administrator** so it can approve the helper. This is separate from the Microsoft account's Intune role. Approving elevation with a different Windows account is not supported.
- Choose a **system-context Win32 app** with one committed installer payload, up to **2 GiB**. Internet access is required for a new capture. No local `.intunewin` file is needed.

TenuVault uses **Documents → TenuVault App Sources** by default. To choose another location, open **App Backup → Backups → Choose installer folder** before starting. This chooses where encrypted backups are kept; it does not ask you to supply an installer.

### The admin's steps

1. Select the tenant and click **App Backup** in the sidebar. The **Intune apps** tab loads its Win32 apps using the existing Microsoft session. Choose **Reconnect Microsoft** only if the session is missing or expired.
2. Find the app and click **Backup** on its row. **Details** is optional; use it to inspect the version, installation commands, rules, scripts and assignments first. Clicking Backup opens the panel for that app and starts the assignment check, not the capture itself.
3. Review **Assignment check for this PC**. If a device assignment already includes the PC and no review is needed, leave the assignments as they are. If the check identifies missing targeting, an exclusion, a filter or conflicting intents, follow the guidance below. TenuVault does not make those changes for you.
4. If you intentionally changed targeting in Intune, sync the PC, allow membership changes to propagate and click **Recheck assignments**. You do not have to wait for an installation-completed event in TenuVault. Intune must allow the device's content request when capture starts.
5. Click **Start backup**, then approve the Windows permission prompt for **TenuVault.Capture.exe** on the PC running TenuVault. When working remotely, approve it on that PC's Windows desktop. A check older than a minute refreshes first: review its updated result, then click **Start backup** again. Each new capture needs its own Windows approval.
6. Wait for download and verification to finish. Leave App Backup open; you can switch between its **Intune apps** and **Backups** tabs. Leaving App Backup or changing tenant cancels an unfinished capture. A completed backup appears only after its encrypted files and app settings have been saved successfully.
7. Click **View this backup** in the completion message to open that exact version. **Open local folder** opens the encrypted files in Explorer; **Export installer** creates a usable source ZIP. Keep both the backup folder and its [recovery key](/security/encryption/). To recreate the app later, use **Restore to tenant…** on this backup.

If the app record has no committed installer content, Backup explains this before asking for Windows approval. Choose an app whose installer has been uploaded to Intune.

New captures also require an online check of TenuVault's signed capture control. Capture can
be paused if the preview's Intune integration needs a fix, or an app update may be required.
This check is free and sends no Microsoft token, tenant ID or license key. An unavailable
control service prevents a new capture; existing backups remain available to export offline.

For every address that App Backup contacts, what is sent to it and what to allow through a firewall or proxy, see [Network connections and data flows](/security/data-flows/#app-backup).

Backup does not change assignments or start an installation. **Changing an app to Required can cause Intune to install it independently of TenuVault.** There is no background watcher waiting for that installation, and TenuVault does not reconstruct an installer from Program Files or an installed app. A successful enrollment check or an already-installed app alone does not prove that Intune will grant installer access.

The helper reads the Intune agent's recently discovered service address. If it cannot find that address, sync the PC with Intune and retry. This preview requires your Windows account to be a local administrator. Approval with a different Windows account is not supported. Cancelling approval or the capture leaves no completed backup. If a Windows approval prompt remains after cancellation, dismiss it; its expired request cannot continue.

Microsoft permissions remain separate from product licensing. The configured registration needs delegated `DeviceManagementApps.ReadWrite.All`, `DeviceManagementServiceConfig.Read.All` (or its read/write equivalent), and `User.Read`. TenuVault's standard setup includes these capabilities. No paid TenuVault license is required.

### Understand the assignment check

The check reads app assignments and matches this PC's local Entra identity and Intune enrollment to the selected tenant. It uses the device's reported transitive group memberships, including nested groups. Device identifiers stay in the main process; the app does not use the administrator's user membership as a substitute for the capture PC.

| Result | What to do |
| --- | --- |
| A device assignment includes this PC | No device-targeting change is indicated. Start backup; Intune still decides whether content access is allowed. |
| No assignments, or no device assignment found for this PC | Review the named targets. Add the PC to the intended device group or create a Required assignment to a dedicated device group containing it. |
| This PC matches an app exclusion | Review the named exclusion and its intent. Another include assignment of that intent does not override a matching exclusion. Change scope only if the PC should receive the app. |
| Only user targeting found | TenuVault checks the signed-in Windows user, or the device's Intune user when the Windows user cannot be identified or no longer exists in the tenant. The result names the user it checked. To target the capture PC explicitly, use a dedicated device-group assignment; existing user assignments can remain. |
| Filter needs review | Check the displayed filter name, mode and rule in Intune. For an include filter the PC must match; for an exclude filter it must not match. TenuVault does not reproduce Intune's filter evaluation. |
| Install and uninstall targeting | Review the competing intents in Intune before changing targeting. The check does not predict a final install outcome. |
| Check unavailable or membership unknown | Resolve the displayed enrollment, connectivity or permission issue and recheck. Incomplete results are never treated as an empty assignment list. |

No assignment or group membership is changed automatically. Required assignments can cause Intune to install software; keep intended changes limited to a dedicated test-device group. After changing targeting, sync the PC and allow membership changes to propagate before rechecking. An assignment check is guidance, not proof of installer authorization, so an uncertain check still allows a deliberate Backup attempt.

Device-group checks need optional delegated **`Device.Read.All`**. Reading names and visibility of referenced groups needs **`GroupMember.Read.All`** or an existing broader group-read permission. Filter details use **`DeviceManagementConfiguration.Read.All`** or its read/write equivalent, already included in the standard setup. New registrations already include `GroupMember.Read.All`. For an existing registration, add the needed read permissions in Entra, grant admin consent, then select **Check again** in **Settings > Services and permissions** before checking assignments. All-devices and user-only targeting can be described without device-group reads.

### If a Required device assignment is needed

Use this route only when the intended capture PC is not already covered and it is appropriate for that PC to receive the app:

1. Use **View app in Intune** to open the selected app. Review its existing assignments first.
2. Use a dedicated device group containing the capture PC. Add that group as a **Required** assignment in Intune. Do not expand targeting to all users or all devices just to obtain a backup.
3. Check whether an exclusion or assignment filter prevents that PC from receiving the app. Review competing Uninstall targeting as well. Adding another include assignment does not resolve a matching exclusion of the same intent.
4. Save the intended change, sync the PC with Intune and allow group membership to propagate. Return to TenuVault and choose **Recheck assignments**, then **Start backup**.
5. If the targeting was temporary, review and remove only that temporary change after the backup succeeds. Removing a Required assignment does not itself uninstall the Win32 app; see [Microsoft's assignment-scope guidance](https://learn.microsoft.com/en-us/intune/app-management/deployment/configure-assignment-scope). TenuVault does not undo assignment changes or uninstall the app.

The check cannot promise an exact fix when membership is unreadable, targeting is user-based or a filter needs Intune's evaluation. It displays that uncertainty and still permits a deliberate capture attempt. An HTTP 403 during capture means Intune refused the device's request; Windows approval alone cannot override it.

## What happens behind the Backup button

The Microsoft sign-in and the PC's enrollment have different jobs:

1. **Read the tenant and selected app.** TenuVault uses your delegated Microsoft session and Microsoft Graph beta to read the app, its committed content version, app settings and assignment information. This is also how the app table is populated.
2. **Authorize one capture.** After Windows approval, the signed helper verifies the requester and supported admin role, then matches the PC's current enrollment certificate to the selected tenant and Intune account. It uses that enrollment key for this request without exporting the key.
3. **Ask Intune for device-authorized content.** The helper uses the Intune agent's discovered service address and the PC's certificate to request the selected app version. This device-content request is separate from the Microsoft Graph calls that list apps. If Intune allows it, the response provides the content download address and encrypted decryption information, which the helper unwraps with the enrollment key.
4. **Download and verify the installer.** The non-elevated desktop app downloads the encrypted content, decrypts it as a stream and checks its size, HMAC and plaintext SHA-256. It also checks that the selected app settings and content version did not change during authorization.
5. **Publish the encrypted backup.** Installer bytes are encrypted into TenuVault's local store without a plaintext staging file. Only a fully verified capture is published alongside its encrypted app settings and capture receipt. The completion actions then point to that backup.

The stored Windows payload is the **source ZIP contained in the Intune package**, not an exact copy of the outer `.intunewin` upload. It contains the packaged installer files and any files bundled with them. It does not contain the installed program's current state, user data or a copy of the whole PC. Capture is an explicit action for the selected app, not a scheduled sweep of every app in the tenant.

This Windows preview depends on Intune's device-content integration, not a general Microsoft Graph installer-download API. It therefore requires an enrolled Windows PC and can be paused through the signed capture control if the integration needs updating. A Mac can browse Windows app details and export existing backups, but it cannot run Windows capture.

## Backups and legacy archives

Open **Backups** to view the encrypted folder for the selected tenant. Intune captures and earlier local archives have distinct provenance labels. A legacy archive cannot gain capture provenance by changing its name or matching an app's display name.

Each stored item also offers **Open local folder**. This folder contains encrypted backup files; use **Export installer** in TenuVault to produce a usable installer payload. When viewing one completed backup, **View all backups** returns to the full catalog.

A Windows installer capture must match the requested tenant, live app and committed version, then pass HMAC, size and plaintext SHA-256 checks before publication. Its receipt retains a hash of the opaque device content service identifier; that fingerprint is not a Microsoft Graph file ID. Interrupted or failed staging is not listed as a backup. The Windows payload is a source ZIP, not a byte-identical copy of the outer `.intunewin` originally uploaded to Intune. New captures also retain encrypted app settings. Restore verifies the captured installer, encrypts it with fresh upload keys, uploads it to the Azure Storage address that Intune returns through Microsoft Graph beta and checks Intune’s content commit and app publication before reporting success.

<figure class="docs-screenshot">
  <a href="/images/screenshots/app-backup-installers.webp" aria-label="Open full-size screenshot: app backup installers">
    <img src="/images/screenshots/app-backup-installers.webp" alt="Backups identifies a captured installer and offers export and restore actions" width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Backups identifies a captured installer and offers export and restore actions. Fictional encrypted-backup catalog. Select the image to view it full size.</figcaption>
</figure>

## Export a backup or legacy archive

1. Open **Backups** and find the captured installer.
2. Choose **Export installer**, then select a new destination filename. For an older **Legacy local archive**, use **Export archive**.
3. Wait for **Installer exported**.

Export preserves existing destination files and checks the encrypted chunks and full file hash before publishing. The destination filesystem must support hard links. On macOS and Linux, exported files initially have owner-only permissions.

Export remains available while signed out, provided the tenant is configured and the matching recovery key is available. Switching between App Backup's tabs keeps the operation running. Leaving App Backup or switching tenants cancels an unfinished capture or export.

## Restore to the same or another tenant

1. Connect the destination tenant in TenuVault. Restoring into the tenant the installer was captured from is free on every plan. Restoring into another tenant needs Pro, Enterprise or a running Pro trial on record for that destination tenant on this computer; the source tenant's plan does not matter. TenuVault checks only the plan it already has on record and sends nothing to tenuvault.com for the restore. If the destination has no plan on record yet, use the plan prompt in the restore dialog to start that tenant's Pro trial or buy Pro, or add its license on the **License** page, then return to the restore.
2. In the source tenant, open **App Backup → Backups**, then **Restore to tenant…** on a captured installer.
3. Review the app settings. For a backup created before settings snapshots were available, choose **Load current app settings**. This reads the source tenant and accepts settings only when the committed content version still matches the captured installer. These are labeled as current settings, not settings from the original backup date. If the source session has expired, use **Reconnect source and load settings**; destination sign-in stays separate. If the source app changed version or is unavailable, make a new backup instead.
4. Choose the destination tenant and enter the new app name. The source tenant is selected by default and marked **(source tenant)**. Another tenant without Pro, Enterprise or a Pro trial on record is marked **(Pro)**. Selecting it shows a note with the plan prompt for that destination tenant, and the restore cannot start until a plan is on record for it. TenuVault reuses its existing Microsoft session. Sign in only if that destination has no active session. The account needs Intune permission to create apps, and the configured registration needs delegated `DeviceManagementApps.ReadWrite.All`.
5. Confirm the destination and choose **Restore unassigned app**. Before the first change to that tenant, review and accept the tenant disclaimer. Cancelling it makes no changes. The installer is verified, encrypted with fresh keys and uploaded without plaintext staging files.
6. Wait for Intune to confirm the content and publish the app. Choose **Open restored app** to inspect it in the destination tenant before assigning it.

If you are operating TenuVault remotely, choose **Use a device code** in the destination sign-in section. Open the displayed Microsoft address on another device, enter the short code and sign in to the destination tenant. TenuVault keeps the resulting session on the computer running the restore. Closing the dialog or choosing **Cancel device sign-in** stops the pending request. Microsoft MFA and Conditional Access still apply; use browser sign-in on the TenuVault computer if your organization does not allow device-code authentication.

Device-code authentication requires **Allow public client flows** to be enabled under the destination app registration's **Authentication** settings in Entra. TenuVault does not change that setting automatically. If Microsoft accepts the user sign-in but TenuVault reports `invalid_client`, check that setting or use browser sign-in. See [Microsoft's public-client configuration guidance](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-configuration).

Mac restore preserves the included apps, bundle versions, version detection, minimum OS and supported inline PKG scripts. Review these settings before assigning the app.

Restore creates a new app; it does not overwrite an existing destination app or install anything. It copies supported app metadata, the logo, install/uninstall commands, detection and requirement rules (including inline scripts), installation settings, return codes and MSI information. Review tenant-specific URLs, commands and script contents before deployment.

Assignments, group IDs, assignment filters, categories and custom scope tags are not copied. The new app uses the destination's default scope tag. Apps with dependencies, supersedence or Intune-hosted install/uninstall script references require additional mapping or script-upload support and are blocked before creation. This is a deliberate restore operation, not continuous synchronization.

Windows capture requires an enrolled Windows PC. Mac capture requires an enrolled Mac. Restoring an existing supported backup uses Microsoft Graph and the Azure Storage upload address that Intune returns. It does not require enrollment in the destination or Windows elevation. The source tenant can be offline when the backup already contains its settings; destination access is always required.

### Verify a restored app before deploying broadly

**Restore completed** means Intune accepted the installer content and published the new app. It does not mean the app has been installed on a device. Restore leaves the app unassigned and preserves supported source settings; it does not automatically repair invalid detection rules or installer commands.

Review those settings before adding a Required assignment to a small test-device group. For example, an MSI detection rule that compares versions needs a version value to compare against. A missing value in the source rule can be carried into the restored app: installation may succeed while detection reports an error. Confirm both the actual installed version on the test device and Intune's **Installed** status. Cloud reporting can lag behind the local installation result.

### Interrupted restores

Leaving App Backup or switching the source tenant stops an unfinished restore. An unassigned draft app may remain in Intune; TenuVault does not delete it automatically. Retry with the **same backup, destination and app name** to continue that app. The encrypted backup folder keeps its restore journal, including the destination binding and upload encryption material, so keep the matching recovery key safe.

Only one process or computer can restore a particular backup to a particular destination at a time. The backup folder keeps an encrypted ownership record throughout the operation. After a crash, the same TenuVault installation can recover its stopped process’s lock. A lock from another computer or an unknown owner remains blocked; return to the owning installation to recover it, or review the interrupted operation before manually removing its lock. Do not remove a lock while another restore could still be running.

If Intune reports a permanent upload-storage failure, the draft is retained for review. Intune may refuse renewal in this state; TenuVault does not delete the draft or create a replacement automatically.

If a creation response was lost, TenuVault searches for its unique restore marker and refuses to create a second app when the outcome cannot be confirmed. If someone assigns or changes an unfinished destination app, restore stops for review. A successful repeat returns the existing restored app. Creating another copy from the same backup in the same destination is not currently supported.

Legacy local archives are export-only and cannot be selected for restore.

<figure class="docs-screenshot">
  <a href="/images/screenshots/app-backup-restore.webp" aria-label="Open full-size screenshot: app backup restore">
    <img src="/images/screenshots/app-backup-restore.webp" alt="Review saved app settings and choose the destination before restoring an unassigned app" width="1440" height="1522" loading="lazy" decoding="async" />
  </a>
  <figcaption>Review saved app settings and choose the destination before restoring an unassigned app. Example settings; no upload or restore was performed. Select the image to view it full size.</figcaption>
</figure>

## Reconnect a retained folder

Keep both the encrypted folder and its [recovery key](/security/encryption/). The key alone does not contain the installers.

On another installation, configure the same tenant, import the matching key in **Settings → Storage and recovery**, then use **Choose installer folder** to select the retained folder's root, which contains the tenant folders. Reconnecting does not move or delete any existing files. Earlier archive manifests remain readable.

If a folder cannot be read, check its location and import the matching key. After an interrupted export, resolve any destination file locks and refresh to retry cleanup. A published export remains successful even if temporary-file cleanup needs another attempt.

## Related pages

- [Connect your tenant](/getting-started/connect-tenant/)
- [What gets backed up](/backups/coverage/): app settings and installer content are separate.
- [Encryption and recovery key](/security/encryption/)
- [Network connections and data flows](/security/data-flows/#app-backup): the addresses App Backup contacts and what is sent to each.

### Audit history for app restores

The destination tenant’s [Audit trail](/audit-log/) records App Backup restore metadata and installer publication. If only the source tenant has backup storage, its Audit trail holds the event and **Job details** identifies the destination tenant. **Job details** also shows whether TenuVault verified each step, and links attempts for the same restored app by operation ID. An incomplete restore can show an unassigned app draft with publication still unverified. A successful retry that finishes publishing the draft records the app as created by the original restore. A retry that fails during its reads records a failed attempt.
