---
title: "Restore configuration from a backup"
description: "Restore supported Entra ID and Intune configuration from a TenuVault backup."
faq:
  - question: "How do I restore an Intune policy?"
    answer: "Open Backup & Restore in TenuVault and start the restore wizard, or pick a backup in Backup History and click Restore from this backup. Choose the policies, choose Create copies or Replace in place, review what will happen to each policy, then confirm."
  - question: "Can I restore a deleted Intune policy?"
    answer: "Yes, if a backup from before the deletion exists. Choose Replace in place in the restore wizard and the deleted policy is recreated under its original name. Without a backup, a deleted Intune policy cannot be recovered, because Intune has no recycle bin for policies."
  - question: "What is the difference between Create copies and Replace in place?"
    answer: "Create copies adds separate copies and never changes existing policies. With Restore assignments turned off the copies are unassigned and reach no device, which makes them safe for testing a restore. With Restore assignments on (Pro and Enterprise), copies get the backed-up groups and filters and do reach devices at their next check-in. Replace in place overwrites the current version with the backed-up version and recreates deleted policies. Replace in place and restoring several policies at once need Pro or Enterprise."
  - question: "Are assignments restored with an Intune policy?"
    answer: "Only when you turn on Restore assignments, which needs Pro or Enterprise. With it on, the policies you restore get the assignments recorded in the backup, where assignment replacement is supported. Windows Autopilot profiles, Apple user enrollment profiles, terms and conditions and Intune roles do not support assignment replacement in place: restore them in a separate selection with assignments off. Copies with assignments off and cross-tenant restores arrive unassigned."
  - question: "Can I restore Intune configuration to another tenant?"
    answer: "Yes, with the Enterprise plan. Copies keep their original names, get the Default scope tag and are never assigned, so you recreate groups, exclusions and filters in the target tenant and then assign the copies."
---

<!-- nightly-roles -->

With [Windows service roles](/getting-started/multiple-admins/#give-each-admin-a-role), assign Restore Operator for each affected workload. The operator sees real values, including secrets. A Viewer’s hidden values cannot be restored. An Administrator needs a separate Restore Operator assignment. Microsoft permissions and restore checks still apply.

Restore supported configuration from a saved tenant backup. The available actions depend on the service, type, backup contents and the signed-in admin’s access.

| Service | Restore availability |
| --- | --- |
| Entra ID | Restore supported Conditional Access policies and individually review eligible configuration and directory changes. See [Restore Entra ID configuration](/restore/identity/). |
| Intune | Recreate supported policies, replace them in place or create copies. See [Restore Intune configuration](/restore/intune/). |

## Before you start

* The tenant is signed in and its license is active. If not, TenuVault shows a notice with **Open sign-in settings** and **Open license** above the page. See [Sign in to your tenant](/getting-started/connect-tenant/) and [Activate and manage your license](/licensing/manage/).
* The tenant has backup storage chosen, and at least one backup with items in it. See [Run a backup](/backups/).
* Your admin account has a role and delegated permissions that allow the selected type to be restored. TenuVault uses delegated permissions, so it can never do more than your account can.
* If the backup is in a folder from another device, import that device's recovery key first. Azure backups need no key, except older Azure backups that an earlier TenuVault version encrypted. See [Encryption and recovery key](/security/encryption/).

## What your plan includes

| Capability | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| Restore one item at a time as an unassigned **[Restored]** copy | Yes | Yes | Yes |
| Restore several items at once | No | Yes | Yes |
| **Replace in place** | No | Yes | Yes |
| **Restore assignments** | No | Yes | Yes |
| **Directory restore** (Entra ID groups) | No | Yes | Yes |
| Copy into the other tenant of your Pro license | No | Yes | Yes |
| **Copy to other tenants instead**, any number of tenants | No | No | Yes |

Features your plan does not include show a plan badge in the wizard. If you send a request your plan does not cover, TenuVault answers with a message such as "Restoring several items at once: included in TenuVault Pro and Enterprise. Upgrade on the License page."

## Open the wizard

You can start a restore in two ways:

* Go to **Backup & Restore**, select the tenant, and open the **Restore** tab. The wizard starts at step 1.
* Go to **Backup & Restore** > **Backup History**, select a backup in the timeline, and click **Restore from this backup** in **Backup Details**. The wizard opens with that backup already chosen, at step 2. The button is unavailable while the backup is still running or when it holds no items.

The steps across the top are **Backup**, **Items**, **Options**, **Review** and **Restore**. You can click an earlier step to go back to it. Once a restore starts, the other steps are locked. When it finishes, use **Restore more items** to make a new selection.

The **Service** filter is disabled while a restore runs. Changing the service through the sidebar or page address keeps the original restore, its progress, results and retry details. Before a restore starts, changing the service clears the selection with a notice and returns you to **Items**. After a restore, use **Restore more items** to select policies for the current service.

## Step 1: Choose a backup

**Choose a backup** lists every backup for the selected tenant that holds at least one item and is not still running. Each entry shows the date and time, the number of items, the size and the backup status (**Complete**, **Completed with warnings**, **Failed**, **Cancelled**, **Incomplete** or **Status unknown**). A backup that left some types out also shows its scope.

A scoped cloud backup shows its profile name in the list and in **Backup History**. Expand **Newest backup per category** to see the date and profile of the latest backup that read each category in full. Select the date to open that backup when it has items to restore.

Backups that stopped early are listed too, because they still hold complete snapshots of the items they saved. When you choose one, step 2 shows: "This backup did not complete fully, so some items may be missing from it." For a backup you cancelled, it shows in grey: "Cancelled: this backup was cancelled before it finished, so some items may be missing from it." For a backup whose status is unknown, step 2 shows why its details could not be read and that some items may be missing.

If no backup qualifies, the wizard shows **No backups to restore from** and asks you to run a backup first.

Click a backup to continue.

<figure class="docs-screenshot" data-focus="24.03 48.6 13.75 5.8">
  <a href="/images/screenshots/restore-backup.webp" aria-label="Open full-size screenshot. Restore tab with the dates, item counts and sizes of six Contoso backups.">
    <img src="/images/screenshots/restore-backup.webp" alt="Restore tab with the dates, item counts and sizes of six Contoso backups." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose a backup from before the change. The first entry in this example contains four items.</figcaption>
</figure>

## Step 2: Choose what to restore

If the selected backup contains supported policies that need restore access, TenuVault shows the next action:

* **TenuVault app.** Approve the restore permission pack for the service when prompted, then select **Check again**.
* **Your own app registration.** Open **Details** on the restore access notice to review the missing permissions and use the in-app update, CLI commands or manual instructions for that registration. Select **Check again** after the permissions are granted.

TenuVault reads the backup (**Reading the backup...**) and lists its items grouped by area (for example **Device configuration**, **Compliance**, **Apps**) and then by type.

1. Use **Search by name or type** to filter the list. Matching types expand automatically.
2. Expand a type and select individual items, or use the checkbox next to a type to select all of its restorable items.
3. On Pro and Enterprise, **Select all** (or **Select all shown** while searching) selects every restorable item in view, and **Clear** clears the selection.
4. On Pro and Enterprise, the **Restore method** list lets you pick **Create copies** or **Replace in place** now, because some items can only be restored one way. You confirm the method again in step 3.

The counter shows how many items are selected, for example "3 of 120 selected".

Items that cannot be restored with the current method are greyed out and show the reason under their name. For example, an app that needs an installer file shows "Intune does not let apps download installer files. Upload the installer again to restore this app." For a supported Win32 installer captured earlier, use [App Backup’s separate restore flow](/apps/app-backup/#restore-to-the-same-or-another-tenant). An item that can only be updated in place, such as a tenant default, shows "Replace only: this object cannot be copied." when you create copies. See [What cannot be restored](/restore/limitations/) for the full list.

Settings Catalog policies are also checked against the current Settings Catalog. A policy containing settings Microsoft now lists as deprecated shows a warning under its name naming those settings, and a banner above the list counts the affected policies with the catalog check date. The same warning appears again for the selected items in step 4. The check never blocks a restore: deprecated settings restore exactly as backed up, and deprecated does not prove a setting no longer applies. Review them in Intune after restoring. When the catalog cannot be read, the wizard says deprecated settings were not checked instead of showing the backup as clean. The check reads the catalog in the tenant you restore from; for copies to other tenants, their catalogs may differ.

:::note
Community restores one item at a time. Selecting a second item replaces the first, and the **Restore method** list and the checkbox next to each type are not shown. **Select all** is shown with a **Pro** badge: selecting it explains that restoring several items at once is included in Pro and Enterprise, and the selection stays as it is.
:::

### Recovery readiness

Above the list, **Recovery readiness for N objects** expands into a read-only report for every item in the backup. For each item it shows:

* **Automatic configuration restore available** or **Review required**
* **External artifacts**: things TenuVault cannot recreate, such as installers or Apple tokens
* **Missing mappings**: references to other tenant objects that would need a target in another tenant
* **Manual actions**: steps you complete in Intune yourself

The report is conservative because it assumes a copy into another tenant. Nothing changes in your tenant while you read it. See [Disaster recovery](/restore/disaster-recovery/) for how to act on it.

Click **Next** when your selection is ready, or **Other backup** to go back.

<figure class="docs-screenshot" data-focus="25.14 74.4 21.67 9.8">
  <a href="/images/screenshots/restore-selection.webp" aria-label="Open full-size screenshot. The Defender Antivirus policy is selected. BitLocker and Windows Hello for Business are unchecked.">
    <img src="/images/screenshots/restore-selection.webp" alt="The Defender Antivirus policy is selected. BitLocker and Windows Hello for Business are unchecked." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Expand a policy type to select individual items. Only the Defender policy is selected here.</figcaption>
</figure>

## Step 3: How to restore

The standard wizard below handles supported Intune and Conditional Access policies. For eligible Entra ID configuration or directory objects, follow the individual review described in [Restore Entra ID configuration](/restore/identity/).

**How to restore** shows how many items are selected and offers the restore options:

* **Create copies**: "Each item is created next to the current one, with a prefix in front of its name. Nothing existing changes." **Copy name prefix** sets that prefix; it starts as `[Restored]`.
* **Replace in place**: "Items that still exist are put back to the backed-up version. Deleted items are recreated with their original name. Items that already match are left alone."
* **Restore assignments**: "Assign restored items to the same groups and filters as in the backup."
* **Where**: on Pro, **Copy to** *the other tenant of your license* sends unassigned copies there. On Enterprise, **Copy to other tenants instead** sends copies to any connected tenants. Leave every tenant unchecked to restore to the selected tenant.

The details of each option, including which types support assignment restore, are in [Restore modes and assignments](/restore/modes/). Copying to other tenants is covered in [Restore to another tenant](/restore/cross-tenant/).

If you are recovering one missing policy, follow the guide to [restore a deleted Intune policy](https://www.tenuvault.com/guides/restore-deleted-intune-policy) for a worked recovery scenario.

Click **Review** to continue, or **Items** to go back.

## Step 4: Review

**Review** shows what restoring each selected item will do. What TenuVault checks depends on the method:

* **Create copies** and copies to other tenants do not read the existing items, because nothing existing changes. The wizard only checks the selected items (**Checking the selected items...**).
* **Replace in place** reads every selected item from the tenant as it is now (**Comparing with *tenant*...**) and compares it with the backup.

A row of counters summarizes the plan, and the list below shows one label per item:

| Label | Meaning |
| --- | --- |
| **Create a copy** | A new copy is created next to the current item. |
| **Copy to the chosen tenants** | A copy is created in each selected target tenant. |
| **Recreate: deleted from the tenant** | The item no longer exists and is recreated under its original name. |
| **Overwrite the current version** | The item exists but differs from the backup, and is put back to the backed-up version. |
| **Skip: already matches the backup** | The item already matches, so nothing is sent. With **Restore assignments** off, an item whose only difference is its assignments is also skipped. |
| **Cannot be restored** | The item cannot be restored with this method. The reason is shown under the item name. |
| **Restore: the current version could not be checked** | TenuVault could not read the current item. It will still be restored, and the read error is shown under the item name. |

If an item was renamed since the backup, the row shows its current name, for example `now named "Contoso Baseline v2"`.

Each row also has **Review snapshot content (may contain secrets)**, which expands the exact JSON TenuVault restores from the backup. Use it to check the settings before you write them.

### Confirm changes to existing items

If any item will be overwritten, recreated or restored without a check, TenuVault asks you to confirm with a checkbox that spells out the effect, for example:

> I understand that 4 items in Contoso will be overwritten, including assignments and 1 item deleted from Contoso will be recreated. Changes reach devices at their next check-in. Run a backup first if you may want the current versions back.

The restore button stays disabled until you tick it. If every selected item already matches or cannot be restored, the wizard shows "Nothing to restore: every selected item already matches the backup or cannot be restored."

Click **Restore N items** to start. Only items that will actually change are sent; skipped and blocked items are left out of the count.

### Validate the backup without restoring

Next to the restore button, **Validate backup (no changes)** runs a dry run over the whole backup. It reads every file back from backup storage and checks each item:

* **Manifest completeness**: the backup finished, and every file recorded in its manifest is present.
* **Readable and decryptable**: the file can be read back and decrypted with the keys on this device.
* **Recorded fingerprint**: the content still matches the fingerprint recorded when the backup ran.
* **Policy payload**: the payload parses and a restore plan can be built from it.
* **Assignment references**: recorded assignments point at valid targets.

The result lists, per policy type, how many items passed and failed, and names every failing item with the check that failed. A valid backup reports that all items passed. Nothing is written to your tenant, to Microsoft Graph or to a change set, and no restore starts. Run it when you want to prove a backup is restorable before you need it, or to find the exact item that is missing or corrupt. Validating a whole backup is included in TenuVault Pro and Enterprise, like restoring several items at once.

<figure class="docs-screenshot" data-focus="66.39 74 18.47 6.4">
  <a href="/images/screenshots/restore-review.webp" aria-label="Open full-size screenshot. Review shows Validate backup (no changes) beside Restore 1 item.">
    <img src="/images/screenshots/restore-review.webp" alt="Review shows Validate backup (no changes) beside Restore 1 item." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Validate backup (no changes) to check the backup before you decide whether to restore it.</figcaption>
</figure>

## Step 5: Restore

The **Restoring...** screen shows the item being restored and a progress bar. TenuVault restores items that others depend on first (scope tags, assignment filters, Intune roles, app categories, device categories, notification templates and reusable settings) and policy sets last. When an item is recreated with a new ID, later items in the same restore that reference it are pointed to the new ID.

When the restore ends, the heading changes to **Restore finished** and a summary such as "12 items completed; 1 failed." appears. It names failed and skipped items only when there are some, so a clean run reads "1 item completed." Each item shows its outcome:

| Outcome | Meaning |
| --- | --- |
| **Created a [Restored] copy** | A copy was created in this tenant. The outcome names the prefix you chose. |
| **Recreated** | A deleted item was created again under its original name. |
| **Put back to the backed-up version** | An existing item was updated in place. |
| **Copied** | A copy was created in the target tenant shown before the item name. |
| **Already matched the backup** | Nothing needed to change. |
| An error message | The item failed. The message comes from Microsoft Graph or TenuVault. |

Some results carry extra notes:

* **Incomplete object: *ID*.** The item was created or updated, but a follow-up step (such as settings, categories or assignments) failed. If TenuVault can safely resume, the note says "Retry repairs the remaining steps without creating another object. Repair is available for one hour in this app session." Otherwise it says "Check and repair it in Intune."
* When the result asks you to check the object before retrying, open the admin center it names for the affected service. The response was lost and the write may already have completed. It does not retry this item automatically. See [Restore write history](/restore/limitations/#restore-write-history).
* Warnings in amber describe partial problems, for example "Assignments could not be restored: ..." followed by the Graph error.

### Open a restored item

Each item that is now in the tenant has a button next to it that opens it in the admin center, in the tenant it was restored to:

* **Open in Intune** opens the item itself: settings catalog and endpoint security policies, device configuration profiles (including update rings), compliance policies, apps, app protection policies, PowerShell and shell scripts, remediations, Windows Autopilot profiles and feature update profiles.
* **Open in Entra** opens a Conditional Access policy.
* **Open list in Intune** or **Open list in Entra** opens the list the item is in, for types whose page the admin centers do not let TenuVault open directly, such as administrative templates, app configuration policies, enrollment restrictions, assignment filters, scope tags, named locations and authentication strengths. Find the item there by its name.

Skipped items, and failed items that left nothing behind, have no button. An incomplete object has one, so you can check and finish it in the admin center.

### After the restore

* **Retry failed items** appears when some failures are safe to retry. It retries only confirmed failures, in their original target tenant, and repairs incomplete objects instead of creating new ones. Successful items are never sent again.
* **Restore more items** returns to step 2 with the same backup so you can make another selection.
* Restores are recorded in the tenant's [audit trail](/audit-log/).
* Restored or overwritten items reach devices at their next check-in. Unassigned copies do not reach any device until you assign them in Intune.

## Related pages

* [Intune restore](https://www.tenuvault.com/intune-restore): restore modes, plans and limits, on the product site
* [How to restore a deleted Intune policy](https://www.tenuvault.com/guides/restore-deleted-intune-policy)
* [Your own Intune export script or a backup app](https://www.tenuvault.com/compare/intune-export-script-vs-backup-app): where restore gets hard in a script, on the product site
* [Restore modes and assignments](/restore/modes/)
* [Restore to another tenant](/restore/cross-tenant/)
* [What cannot be restored and restore write history](/restore/limitations/)
* [Disaster recovery](/restore/disaster-recovery/)
* [Drift detection](/drift/), for reverting a single changed policy

<a id="restore-history-in-audit-log"></a>

### Restore history in Audit trail

Open **Job details** in the destination tenant’s [Audit trail](/audit-log/) for item outcomes, applied field names and the operation and run IDs. Audit delivery is independent of the restore result.
