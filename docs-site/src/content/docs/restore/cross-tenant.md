---
title: "Restore to another tenant"
description: Copy items from one tenant's backup into the other tenant of your Pro license, or into any number of connected tenants with Enterprise.
---

This workflow applies to supported [Intune policies](/restore/intune/) and [Conditional Access policies](/backups/conditional-access/). Other [Entra ID types](/restore/identity/) are unavailable for cross-tenant copy.

You can copy items from a backup of one tenant into another tenant you have connected. Use it to build a representative test tenant from a production backup, to rebuild configuration in a replacement tenant, or, with Enterprise, to roll a known good configuration out to customer tenants.

For the planning steps around the copy itself, see the [Intune tenant to tenant migration](https://www.tenuvault.com/guides/intune-tenant-to-tenant-migration) guide.


## What your plan includes

| | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| Restore a backup into another tenant | | Into the other tenant of your Pro license, one target per run | Into any number of tenants |

* **Pro** restores a backup into the other tenant of the same license: both tenants are Pro tenants licensed by the same key, or both run a Pro trial on this computer. A Pro license covers two tenants, for example production and a dev or test tenant, so a production backup can be copied into the test tenant and the other way round. A tenant licensed by another key, a third tenant, and a Pro tenant paired with a trial tenant cannot be chosen.
* **Enterprise** copies into any number of connected tenants with Enterprise in one run.
* **Community** restores into the same tenant only.

On every plan the copies are created unassigned, with the Default scope tag, as described below. TenuVault checks the plan of the source tenant and of every target tenant before anything is written, and stops with an upgrade message if a target is not covered. **Replace in place**, **Restore assignments** and copies to more than one tenant at once are not available for copies to another tenant on Pro.

This rule is stricter than [Copy to Tenants](/copy-to-tenants/#what-your-plan-includes), which on Pro accepts any two tenants with Pro, a Pro trial or Enterprise, each with its own license.

## Requirements

* **A plan that includes the copy** on the source tenant and on the target, see above.
* **Every target tenant is connected and signed in.** Targets are the other tenants listed in TenuVault. Each target is written with its own sign-in and its own app registration. See [Manage tenants](/tenants/).
* **An Intune role in each target tenant** that can create the item types you copy.

On Pro, **Where** offers **Copy to** the other tenant of your license, by name, with the line "The copies are created unassigned, with the Default scope tag." Every other connected tenant is listed under **Other tenants** with an **Enterprise** badge and cannot be chosen. When the other tenant of your license is not connected yet, the wizard shows "Connect the other tenant of your Pro license to restore this backup into it."

On Community, **Copy to other tenants instead** is greyed out with a plan badge. On Enterprise, if you have no other connected tenants, the wizard shows "Connect another tenant to copy items to it."

## How copies to other tenants work

Items copied to another tenant are handled differently from restores in the same tenant, because group, filter and scope tag IDs only exist in the source tenant:

* Copies always use **Create copies**. **Replace in place** and **Restore assignments** are turned off and cannot be selected.
* Copies keep their **original names**, without the `[Restored]` prefix.
* Copies get the **Default** scope tag.
* Copies are **never assigned**. Recreate group targeting, exclusions and filters in the target tenant after you review the copies.
* **Windows Autopilot devices** are not copied. A device is registered with its hardware hash, which backups cannot include, so the review shows them as **Cannot be restored**.
* **Compliance policy settings** are not copied. They are a tenant-wide setting, not a policy, so the review shows them as **Cannot be restored**. Set them in the target tenant's Intune admin center if it needs the same values.
* The source tenant does not change. The review step says "Copies go to *N* tenants; *source tenant* does not change."

## Copy items step by step

1. Go to **Backup & Restore**, select the source tenant and open the **Restore** tab.
2. **Choose a backup**, then select the items to copy on **Choose what to restore**.
3. Click **Next**. On **How to restore**, under **Where**:
   * On **Pro**, tick **Copy to** *the other tenant of your license*.
   * On **Enterprise**, tick each target tenant under **Copy to other tenants instead**. Each tenant shows its name and domain.
4. Optional, for one target tenant only: go back to **Items** to enter reviewed dependency mappings. See [Map dependencies](#map-dependencies).
5. Click **Review**. Each item is labelled **Copy to the chosen tenants**, or **Cannot be restored** with a reason.
6. Click **Restore N items**. The progress bar counts one step per item per target tenant.
7. Check the results. Each outcome starts with the target tenant's name, for example `Fabrikam: Contoso Defender Antivirus`, and shows **Copied** or the error.

**Retry failed items** retries each failed item only in the tenant where it failed. If a target tenant was removed from TenuVault in the meantime, the retry stops with "The original target tenant is no longer connected."

<figure class="docs-screenshot" data-focus="24.44 71 26.81 9.2">
  <a href="/images/screenshots/restore-destination.webp" aria-label="Open full-size screenshot. The Enterprise destination list has Fabrikam selected and the other connected tenants unchecked.">
    <img src="/images/screenshots/restore-destination.webp" alt="The Enterprise destination list has Fabrikam selected and the other connected tenants unchecked." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the destination name and domain under Where. In this Enterprise example, only Fabrikam will receive copies.</figcaption>
</figure>

## Dependencies between items

Many Intune objects refer to other objects by ID, for example a policy that references a scope tag or an assignment filter, or an app that references an app category. Those IDs do not exist in the target tenant.

TenuVault handles this in two ways:

* **Copy the dependencies in the same restore.** TenuVault restores referenced objects first (scope tags, assignment filters, Intune roles, app categories, device categories, notification templates and reusable settings) and rewrites references in later items to the new IDs it just created. Select the dependencies together with the items that use them.
* **Map to objects that already exist in the target tenant.** For apps and app categories you can supply reviewed mappings, described below.

Service-wide identifiers that are the same in every tenant, such as setting definition IDs, template IDs and administrative template definitions, need no mapping.

If an item still refers to an ID TenuVault cannot resolve in the target tenant, it is not created. It fails with "Unresolved target dependencies (*paths*). Copy the dependencies first or reconcile this object in the target tenant." Nothing is written for that item.

## Map dependencies

When you copy to exactly **one** target tenant, step 2 (**Items**) shows **Reviewed target dependencies (one target tenant)**. Enter a JSON array that maps each source object ID to the ID of the matching object in the target tenant:

```json
[
  {
    "folder": "Apps",
    "sourceId": "11111111-1111-1111-1111-111111111111",
    "targetId": "22222222-2222-2222-2222-222222222222"
  },
  {
    "folder": "AppCategories",
    "sourceId": "33333333-3333-3333-3333-333333333333",
    "targetId": "44444444-4444-4444-4444-444444444444"
  }
]
```

<figure class="docs-screenshot" data-focus="24.31 63.6 25.28 3.2">
  <a href="/images/screenshots/restore-dependencies.webp" aria-label="Open full-size screenshot. The Items step shows the reviewed target dependencies field with a sample app ID mapping and an unchecked confirmation.">
    <img src="/images/screenshots/restore-dependencies.webp" alt="The Items step shows the reviewed target dependencies field with a sample app ID mapping and an unchecked confirmation." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>With one destination selected, return to Items and enter the mappings here. Verify both IDs in each pair before checking the box.</figcaption>
</figure>

Rules for mappings:

* `folder` is `Apps` or `AppCategories`. Other dependency types cannot be mapped; recover those objects manually and reconcile their references in Intune.
* `sourceId` and `targetId` are GUIDs. Each source ID can appear only once.
* You can enter up to 100 mappings.
* Tick "I reviewed these IDs in the selected target tenant. Target objects will be checked before any restore writes."

Before any restore write, TenuVault reads every mapped target object in the target tenant. If one is missing or unreadable, the restore stops with "A mapped dependency is missing or unreadable in the target tenant" and nothing is written.

Mappings only rewrite references to dependencies. They never change configuration text, and they do not upload installers. If the source app needs an installer, upload it in the target tenant through Intune first, then map the resulting app.

:::caution
Never copy source tenant IDs into a mapping blindly. Look up each target object in the target tenant's Intune admin center and confirm it is the object you mean.
:::

Mapping errors you may see:

| Message | Fix |
| --- | --- |
| Dependency mappings must be valid JSON | Correct the JSON syntax. The default value is `[]`. |
| Mappings require a unique source GUID, target GUID and supported folder (Apps or AppCategories) | Check every entry has `folder`, `sourceId` and `targetId`, uses a supported folder, and that no source ID repeats. |
| Supply at most 100 dependency mappings | Split the restore into smaller selections. |
| Confirm the reviewed mappings and select exactly one target tenant | Tick the review checkbox and select a single target tenant. |

## After the copy

* Open each target tenant in the Intune admin center and review the copied items.
* Recreate assignments, exclusions and filters for the target tenant's own groups.
* Adjust scope tags if the target tenant uses more than **Default**.
* Review Intune roles and their memberships separately, so a copy does not grant access you did not intend.

## Scope tags and secrets

For Dev to Prod promotion, select the production tenant and open **Changes** > **Dev to Prod**. These rules apply to promotion:

* **Update an existing policy:** the policy keeps its current destination scope tags. Source tags and their mappings do not replace them. When the tags differ, the preview names both sets where their display names are available.
* **Create a new policy:** confirmed, usable scope tag mappings are copied. Each source tag without a usable mapping uses the destination's **Default** tag (`0`) instead, with a warning naming that source tag. The built-in Default tag is portable between tenants.
* **Redacted secrets:** a source policy or existing destination policy with masked secrets blocks promotion until you tick **I understand that secrets in this policy are not promoted and must be set again in the destination** and plan again. The preview identifies the blocked policy and the reason. Acknowledged promotion omits settings containing secrets; set those secrets again in the destination after applying. Automatic rollback cannot recover masked destination secrets.

## Related pages

* [Intune tenant-to-tenant migration](https://www.tenuvault.com/guides/intune-tenant-to-tenant-migration): the migration guide, on the product site
* [TenuVault for MSPs](https://www.tenuvault.com/solutions/msps)
* [Restore Intune policies](/restore/)
* [Copy to Tenants](/copy-to-tenants/): copy live policies from one tenant to others, reviewed per target
* [Disaster recovery](/restore/disaster-recovery/)
* [What cannot be restored](/restore/limitations/)
* [Plans and features](/licensing/)

### Destination history

Policy copies and [App Backup restores](/apps/app-backup/) record a separate [audit event](/audit-log/) for each destination, with that tenant’s executing identity when available. If a destination has backup storage configured, look for its event in that tenant’s Audit trail. If only the source tenant has backup storage, open its Audit trail and check **Job details** for the destination tenant ID. Use the shared operation ID to relate the events.

Before copying policies to multiple tenants, TenuVault checks sign-in for every destination. If any sign-in fails, the whole operation stops before creating any policies. The audit events record a preparation failure, and you can retry after restoring access to the destination.
