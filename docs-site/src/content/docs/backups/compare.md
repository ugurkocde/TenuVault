---
title: "Compare backups"
description: See what changed across Entra ID and Intune between two configuration backups.
---

Every backup records a fingerprint of each item it saved. TenuVault compares these fingerprints with the previous backup, so you can see what was added, changed and deleted in the tenant between two backups, down to the individual setting.

TenuVault offers two views of changes:

| | Changes in a backup | Drift detection |
| --- | --- | --- |
| Where | **Backup & Restore**, **Backup History** tab | **Drift Detection** page |
| Compares | Any backup with the backup before it | The two newest complete backups |
| Shows | Added, changed and deleted items, with the changed settings | The same changes, with impact, severity, export and one-click actions |
| Use it to | Review the history of the tenant | Act on recent changes. See [Drift detection](/drift/). |

This page covers the first view. For a walkthrough of how to [detect configuration drift in Intune](https://www.tenuvault.com/guides/detect-intune-configuration-drift), see the guide on the product site.

## See the number of changes

Open **Backup & Restore** and stay on the **Backup History** tab. In the **Backup Timeline**, the **Changes** column of each backup shows:

| Value | Meaning |
| --- | --- |
| **N added** (green) | N items added since the previous backup |
| **N modified** (amber) | N items changed |
| **N removed** (red) | N items deleted |
| **None** | Nothing changed |
| **First backup** | There is no older backup to compare with |
| **Not compared** | The backup did not finish or was made by an older version, or no earlier backup can be compared with it for the same reason |

The same numbers appear in **Backup Details** as **Changes since the previous backup**.

<figure class="docs-screenshot" data-focus="68.3 68.3 12 6.3">
  <a href="/images/screenshots/backup-history.webp" aria-label="Open full-size screenshot of the Changes column in Backup Timeline">
    <img src="/images/screenshots/backup-history.webp" alt="The second backup in the timeline shows one item added and three modified." width="2880" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Read each count against the previous backup. In this example the second entry has one addition and three modifications.</figcaption>
</figure>

## See what changed

1. In the **Backup Timeline**, click the backup you want to look at.
2. In **Backup Details**, click **View Changes**.

The **Changes in this backup** dialog names the two backups it compares. It lists every item that changed, with its name and type:

* **Deleted**: the item existed in the previous backup and is gone
* **Changed**: the item's configuration is different
* **Added**: the item is new

Deleted items are listed first, then changed and added items, sorted by type and name.

Click a changed item to expand it. TenuVault lists each changed setting with its path, the old value in red and the new value in green. A setting that was added or removed shows "not set" on the side where it did not exist.

<figure class="docs-screenshot" data-focus="6.7 44 21 11.6">
  <a href="/images/screenshots/backup-comparison.webp" aria-label="Open full-size screenshot of the expanded Windows password policy">
    <img src="/images/screenshots/backup-comparison.webp" alt="The minimum password length changes from 8 to 12 and the expiration period from 90 to 120 days." width="1632" height="783" loading="lazy" decoding="async" />
  </a>
  <figcaption>Expand a changed policy to read its old and new values. In this example the minimum password length increased from 8 to 12 characters.</figcaption>
</figure>

**View Changes** is unavailable when there is no earlier backup to compare with, or when the backup was made by an older version.

## How the comparison works

* **Which backup it compares with.** Each backup is compared with the newest older backup that finished and records fingerprints. Failed backups and incomplete backups are skipped. Backups that completed with warnings are included.
* **Only shared types.** An excluded type or unconfirmed read appears under **Types not compared** and is left out of all change counts.
* **What does not count as a change.** Values the service changes on every read or write, such as modification times, version counters and the reference IDs of encrypted values, are ignored. Earlier versions saved Settings Catalog policies (including endpoint security and Settings Catalog compliance policies) without their assignments, so against a backup from such a version their assignments are not compared.
* **Setting details.** The setting-by-setting view is shown for the first 100 changed items, with up to 50 settings each. Long values are shortened. Some properties, such as the description, are not listed in the setting details, so an item can show as **Changed** without a list of settings.

:::note
To compare the tenant as it is right now with your last backup, run a new backup first, then view its changes.
:::

### Examples by service

For backups that record per-type outcomes, only complete reads are compared. TenuVault needs every page of a policy list to confirm what was present. A complete list with zero policies can confirm a deletion. For older backups, TenuVault uses the recorded scope and excludes types with known failures. If an older backup recorded a read failure without naming the type, the comparison shows a coverage warning. Some reported additions or deletions may be policies that backup failed to read.

When comparing Intune roles from older Azure backups, TenuVault treats empty and single-value assignment lists the same as their current backup format. Changes to the members, scopes or scope tags still appear in drift and change reports.

| Service | Example of coverage shown as unknown |
| --- | --- |
| Entra ID | One backup could not read named locations. |
| Intune | One backup left apps out of its scope. |

## Large inventory comparisons

Large directory inventories, such as groups and Entra devices, use a separate paged comparison under **Directory objects** in **Drift Detection**. Each change shows the name and the object ID. With more than one inventory, choose the type first. Use **Next page** to inspect the next window. Each window compares at most 1,000 identities, returns at most 200 changes and replaces the rows already shown. Matching fingerprints avoid reading the snapshots. Both backups must completely cover the selected type. An unread index is an error, never an empty collection interpreted as deletions.

Backup History and the policy drift totals exclude this separately paged inventory and say that it is compared on demand. To look through the saved objects of one backup, select **Browse** next to the type under **Contents** in Backup Details. Conditional Access comparisons are part of Entra ID coverage. See [Large tenants](/backups/storage/#large-tenants) for limits and the reproducible synthetic check.

## Act on a change

* To put an item back as it was, open **Restore from this backup** on the older backup. See [Restore supported configuration](/restore/).
* To revert a recent change in place, or restore a copy, use [Drift detection](/drift/).

## Related pages

* [Change reports](/reports/): the same changes as a document with who made them, saved as PDF or Markdown or sent by email
* [Intune drift detection](https://www.tenuvault.com/intune-drift-detection): compare and revert changes, on the product site

Policy comparisons continue to include compliance policies stored by older versions under `DeviceCompliancePolicies`, including when either backup also contains a large inventory.
