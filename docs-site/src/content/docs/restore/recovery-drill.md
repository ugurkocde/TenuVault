---
title: "Run a recovery drill"
description: "Rehearse an Intune recovery: a drill restores chosen policies as unassigned copies, times the restore, checks each copy against the backup and saves a PDF log."
faq:
  - question: "Does a recovery drill change my production policies?"
    answer: "No. A drill only creates new copies named [Drill] followed by the policy name. Copies are never assigned, so they reach no users or devices, and the policies in the backup are not touched. Delete drill copies removes the copies when you are done."
  - question: "Which plan includes recovery drills?"
    answer: "Pro and Enterprise. Pro runs drills in the same tenant. Enterprise can also run a drill into another connected tenant, such as a lab tenant. Community shows a preview of the drill tab."
  - question: "What does a recovery drill prove?"
    answer: "That TenuVault can recreate the chosen Intune policies from that backup, how long the restore and the check took, and which copies match the backup. It does not test assignments, Entra ID dependencies, external artifacts such as certificates or installers, or the time it takes to decide on a recovery. The PDF log lists these limits."
  - question: "What happens to drill copies after a downgrade?"
    answer: "They can still be deleted. Delete drill copies works on every plan, so copies are never stranded in a tenant. Earlier drills and their PDF logs stay readable. Starting a new drill needs Pro, or Enterprise for another tenant."
---

A recovery drill rehearses an Intune recovery and keeps the evidence a disaster recovery plan asks for. It restores the policies you choose from a backup as unassigned copies, times the restore, reads every copy back and compares it with the backup, and saves the result as a PDF log.

Recovery drills are included in Pro and Enterprise. A Pro drill runs in the same tenant. With Enterprise you can also drill into another connected tenant, for example a lab tenant. See [Plans and features](/licensing/).

## What a drill does

* **Copies only.** Every policy is restored as a new copy named `[Drill]` followed by its original name, also in another tenant. Existing policies are never changed or replaced.
* **No assignments.** Copies are never assigned, so they reach no users or devices.
* **The normal restore.** The drill uses the same restore as **Restore from this backup**. The disclaimer, the restore checks, Multi Admin Approval, the restore write history and the audit trail all apply.
* **Intune configuration only.** Conditional Access, other Entra ID types, tenant-wide settings and inventory are left out. So are Multi Admin Approval policies and device cleanup rules, because a copy of those acts on the tenant even without assignments.

A drill restores up to 50 policies at a time.

## Run a drill

1. Go to **Backup & Restore** > **Recovery drill**.
2. On **Backup and target**, choose a complete backup or one that completed with warnings. Under **Restore into**, keep your tenant, or with Enterprise choose another connected tenant. Click **Choose items**.
   A backup that completed with warnings may be missing items. When you choose one, the drill says "This backup completed with warnings. Some items may be missing." Items the backup lacks are not offered, and the PDF log records that the source backup completed with warnings. Cancelled, failed, running and incomplete backups cannot be used.
3. On **Items**, select up to 50 policies. Types that cannot be drilled are greyed out with the reason. If the tenant the copies go to lacks restore access for a service, a notice shows what to add.
4. Click **Start timed drill**. A timer and a progress bar run while the copies are created. Then each copy is read back and compared with the backup.
5. Review the result:
   * **Restore time**, **Check time** and **Total**, measured in this drill, with the number of copies per minute.
   * **Backup age**: how old the backup was when the drill started, the recovery point the drill used.
   * Each policy with its copy ID, the restore outcome and whether the copy **Matches backup** or **Differs**. Select a row to see the settings that differ. Secret values are never shown; a copy whose only difference is in secret values shows a redacted **Secret values** difference.
   * **Scope**: the number of policies, the backup and the tenant the copies went to.
6. Click **Save PDF log** to keep the evidence.
7. Click **Delete drill copies** when you are done. See [Delete the drill copies](#delete-the-drill-copies).

<figure class="docs-screenshot" data-focus="52.5 25.4 20.97 4.6">
  <a href="/images/screenshots/recovery-drill-items.webp" aria-label="Open full-size screenshot. Recovery drill lists eight selected policies and two items that cannot be drilled.">
    <img src="/images/screenshots/recovery-drill-items.webp" alt="Recovery drill lists eight selected policies and two items that cannot be drilled." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the count before starting the drill. In this example, TenuVault will create eight unassigned copies in Contoso.</figcaption>
</figure>

<figure class="docs-screenshot" data-focus="25 23 29.44 4.2">
  <a href="/images/screenshots/recovery-drill-result.webp" aria-label="Open full-size screenshot. The drill summary reports six matching copies, one difference and one item that could not be restored.">
    <img src="/images/screenshots/recovery-drill-result.webp" alt="The drill summary reports six matching copies, one difference and one item that could not be restored." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>In this simulated drill, the Wi-Fi policy differs and the update ring failed to restore. Expand the Wi-Fi row to inspect the mismatch.</figcaption>
</figure>

The measured times come from this drill in this tenant. They are not a guarantee for a real incident, where Microsoft Graph load, the number of policies and decisions before the restore all add time.

## The PDF log

The PDF log is built from the stored drill and can be saved again at any time from **Drill history**. It contains:

* When the drill ran, when the restore started and finished and when the check finished, to the second, and the measured times
* The backup, the source and target tenants, the app version, the plan and the admin who ran the drill
* For each policy: the backup ID, the copy ID, when its restore finished, the restore and check outcome and the differences found
* The cleanup state of each copy
* **What this drill does not prove**: assignments, Entra ID dependencies, external artifacts such as certificates, app content and enrollment tokens, and the time it takes to decide on a recovery

## Delete the drill copies

**Delete drill copies** removes the copies a drill created, after a confirmation that lists every copy with its ID.

* Only the object IDs the drill recorded are deleted, and only in the tenant the drill restored into.
* A copy whose name no longer starts with `[Drill]`, for example because someone renamed it to keep it, is kept and reported as **Kept**.
* A copy that is already gone counts as **Already gone**.
* A copy that Multi Admin Approval protects stays listed with **Needs approval**. Delete it in the Intune admin center after approval.

Each cleanup is recorded as one entry in the [audit trail](/audit-log/) of the tenant the copies were deleted from, with the outcome of every copy.

Deleting drill copies works on every plan, also after a downgrade, so copies are never stranded in a tenant. When TenuVault cannot sign in to the tenant the drill restored into, or that tenant has no active license, nothing is deleted. The message says so, and the copy IDs in the PDF log let you delete the copies in Intune.

## Drill history

**Drill history** lists every drill with its time, the number of policies and matches, the measured times and the copies left. Open a drill to see its full result, save its PDF log or delete its remaining copies. A drill that did not finish, for example because the app closed, is shown as **Did not finish**, and the copies it created before that can still be deleted.

## Related pages

* [Disaster recovery for tenant configuration](/restore/disaster-recovery/)
* [Restore Intune configuration](/restore/intune/)
* [Restore to another tenant](/restore/cross-tenant/)
* [Multi Admin Approval and TenuVault](/restore/multi-admin-approval/)
* [Plans and features](/licensing/)
