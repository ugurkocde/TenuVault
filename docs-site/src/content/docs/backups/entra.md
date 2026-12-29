---
title: Entra ID backups
description: Back up Microsoft Entra device and access settings, with optional groups and device inventory.
---

Turn on **Also back up Entra ID device and access settings** on the **Check** step to include these settings and Conditional Access during setup. To change coverage for an existing tenant, open **Settings > Services and permissions**. Conditional Access has its own switch there.

## Coverage

Of the 13 Entra ID types in TenuVault 0.7, 2 are fully restorable, 4 are partly covered and 7 are record only. The two fully restorable types are named locations and authentication strengths.

| Area | Types |
| --- | --- |
| Device settings | Device registration policy, including Windows LAPS, and MDM and MAM enrollment policies |
| Authentication | Authentication methods policy and authentication contexts |
| Terms of use | Agreement settings and file metadata |
| [Conditional Access](/backups/conditional-access/) | Conditional Access policies, named locations and authentication strengths |

Terms of use PDFs and individual acceptances are excluded. MDM and MAM enrollment policies require a signed-in admin. Review the required [permissions](/security/permissions/) or the [Backup Reader coverage](/backups/backup-reader/) for unattended runs.

## Opt-in directory inventories

Open **Settings** > **Services and permissions** and choose the tenant. Under **Backup services**, turn on **Entra ID** and expand **Areas and access** on that row. Under **Optional areas**, turn on **Groups** or **Devices**. Both are off by default.

<figure class="docs-screenshot" data-focus="75.83 3.83 12.08 3.83">
  <a href="/images/screenshots/backup-entra.webp" aria-label="Open full-size screenshot of the Entra ID inventory controls">
    <img src="/images/screenshots/backup-entra.webp" alt="The Entra ID row is expanded, with Groups and Devices switched off under Optional areas." width="2880" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Review the personal data listed under Groups and Devices before turning on either switch.</figcaption>
</figure>

Groups include group properties (name, description, mail alias, group type, visibility, dynamic membership rule and its processing state, role-assignable and on-premises sync flags, assigned licenses), member and owner IDs, group-specific settings, group lifecycle policies and the ownerless group policy. When a read of the unsaved ownerless group policy returns 404, TenuVault records it as unconfigured and leaves it out of the failed read count.

Device inventory includes device names and IDs, operating system details, trust type, ownership, registration and enrollment details, and management and compliance status. The **Devices** switch is the `UsersAndDevices` area of the setup script. Users, organization contacts, app registrations and enterprise apps are not backed up in this release. These snapshots can contain personal data, such as device names and the IDs of group members. Inventory counts appear separately from policy counts. Large directory types are saved in pages of up to 1,000 objects per type. The restore wizard lists the inventory page by page.

### Groups assigned in Intune

This is separate from the **Groups** area. When an Intune backup includes policies or apps assigned to Entra groups, TenuVault also saves one snapshot of each referenced group in `assigned-groups.json` and lists that file under `AssignedGroups` in `metadata.json`. **All users** and **All devices** targets are skipped. The **Groups** area does not need to be on, but the app registration needs a delegated group read permission such as `GroupMember.Read.All`. Without it, the backup succeeds, skips the snapshots and logs a warning.

Each snapshot holds the group's name, description, alias, type flags and, for dynamic groups, the membership rule. Static groups also list member IDs with their type (user, device, group or other), capped at 10,000. A larger or partly unreadable membership is marked incomplete. Groups that no longer exist or cannot be read are skipped and logged. Backups saved to large backup storage do not include the file. [Restore assignments](/restore/modes/#missing-assigned-groups) uses these snapshots.

TenuVault reports changes only when it can compare complete reads for the type in both backups. A permission or role refusal leaves the affected type out and records the coverage gap.

## Restore

[Conditional Access](/backups/conditional-access/#how-restores-stay-safe) has its own restore options. Eligible cloud security groups from the **Groups** area support [individually reviewed restores](/restore/identity/#groups). Missing groups that Intune assignments target can be remapped or recreated in the [restore wizard](/restore/modes/#missing-assigned-groups). A signed-in admin can [restore MDM and MAM automatic enrollment scopes](/restore/identity/#automatic-enrollment) in place with an extra permission. Other device and access settings, group lifecycle policies, the ownerless group policy and Entra devices are available for backup and comparison.
