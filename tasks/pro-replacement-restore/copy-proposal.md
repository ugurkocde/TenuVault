# Copy proposal: Pro replacement-tenant restore

**Proposal, needs Ugur's approval.** Nothing below is published. The docs-site pages and the website pricing data are unchanged in this PR. Publish only after the feature ships (app release and licensing service deploy), together with the DR plan follow-ups (pillar scenario table, FAQ 7, cross-tenant guides).

## 1. Licensing overview (`docs-site/src/content/docs/licensing/index.md`)

### Features by plan, new row (after the App Backup rows)

Before: no row; restoring a backup into another tenant is covered only by the cross-tenant page (MSP).

After:

| Feature | Community | Pro | MSP |
| --- | --- | --- | --- |
| [Restore to another tenant](/restore/cross-tenant/): copy items from a backup into another tenant | | One replacement tenant | Yes |

### Pro paragraph (the one that starts "Pro covers two tenants and includes ...")

Before: "... restoring several items at once, replacing items in place, restoring assignments, directory restore for Entra ID groups, ..."

After: "... restoring several items at once, replacing items in place, restoring assignments, copying a backup into one replacement tenant (for example to rebuild a tenant you lost), directory restore for Entra ID groups, ..."

## 2. Restore to another tenant (`docs-site/src/content/docs/restore/cross-tenant.md`)

### Front matter description

Before: "Copy items from one tenant's backup into other connected tenants (MSP)."

After: "Copy items from one tenant's backup into a replacement tenant (Pro) or into other connected tenants (MSP)."

### Intro paragraph

Before: "With TenuVault MSP you can copy items from a backup of one tenant into one or more other tenants you have connected. Use it to roll a known good configuration out to customer tenants, or to rebuild configuration in a replacement tenant."

After: "You can copy items from a backup of one tenant into another tenant you have connected. TenuVault Pro copies backups into one replacement tenant per license, for example to rebuild configuration after you lost a tenant. TenuVault MSP copies into any number of connected tenants, for example to roll a known good configuration out to customer tenants."

### Requirements, first bullet

Before: "**MSP plan on every tenant involved.** Copying to other tenants is an MSP feature. TenuVault checks the plan of the source tenant and of every target tenant before anything is written, and stops with an upgrade message if one of them is not covered."

After:

* **Pro: one replacement tenant.** With Pro, both tenants must be licensed by the same Pro license key. The first copy asks you to confirm the target as the license's replacement tenant. After that, backups of the source tenant can be copied into the replacement tenant as often as you need, one target per run. The pair is recorded by the TenuVault licensing service for the license key, so it stays the same after a reinstall or on another computer. It cannot be changed in the app; email [support@tenuvault.com](mailto:support@tenuvault.com) to change it. The **License** page shows the pair under **Tenants**.
* **MSP: any connected tenant.** MSP copies into one or more connected tenants. TenuVault checks the plan of the source tenant and of every target tenant before anything is written, and stops with an upgrade message if one of them is not covered.
* **The source tenant must still be connected and signed in.** Restoring a backup without signing in to its source tenant is not available yet.

### Plan note under Requirements

Before: "If the source tenant's plan does not include MSP features, **Copy to other tenants instead** is greyed out with a plan badge."

After: "On Pro, **Where** shows **Copy to your replacement tenant** with the other tenant of your license. On Community, copying to another tenant is greyed out with a plan badge."

### Step 3 of "Copy items step by step"

Before: "On **How to restore**, under **Where**, tick each target tenant under **Copy to other tenants instead**."

After: "On **How to restore**, under **Where**, tick each target tenant under **Copy to other tenants instead** (MSP), or the replacement tenant under **Copy to your replacement tenant** (Pro). On Pro, the first copy asks you to confirm the replacement tenant: **Set replacement tenant and copy**."

### New troubleshooting rows

| Message | Fix |
| --- | --- |
| This Pro license already has a replacement tenant, so backups can only be copied into that tenant. | The license already holds another pair. Copy into the recorded replacement tenant, or email support@tenuvault.com to change it. |
| The license key holder must set the replacement tenant of this Pro license from their computer first. | The tenant is licensed through an organization license. The admin who holds the license key confirms the first copy on their computer. |

## 3. Disaster recovery (`docs-site/src/content/docs/restore/disaster-recovery.md`)

### FAQ "Can I rebuild Intune configuration in another tenant?"

Before: "Yes, with the MSP plan. You can copy items from a backup of one connected tenant into another connected tenant. Copies keep their original names, get the Default scope tag and are never assigned, so you recreate groups, exclusions and filters and then assign the copies."

After: "Yes. Pro copies backups into one replacement tenant per license, and MSP into any connected tenant. Both tenants must be connected, including the source tenant. Copies keep their original names, get the Default scope tag and are never assigned, so you recreate groups, exclusions and filters and then assign the copies."

### Scenario table row

Before: "| Configuration must be rebuilt in another tenant | [Restore to another tenant](/restore/cross-tenant/) (MSP) |"

After: "| Configuration must be rebuilt in another tenant | [Restore to another tenant](/restore/cross-tenant/) (one replacement tenant on Pro, any tenant on MSP) |"

### "Rebuild in another tenant" section, first sentence

Before: "With MSP you can copy items from a backup of one connected tenant into another connected tenant."

After: "With Pro you can copy items from a backup of one connected tenant into one replacement tenant; with MSP into any connected tenant."

## 4. Website pricing (`src/lib/desktop-app.ts`, Pro `features`, tenuvault-website)

Before (Pro list): "Full backup restore and replace in place", "Restore App Backups into another tenant"

After (Pro list, one new line after "Full backup restore and replace in place"): "Restore a backup into one replacement tenant"

MSP list stays: "Bulk restore and baseline rollout across tenants".

## 5. Not in this proposal

- The DR pillar, FAQ 7 and the cross-tenant guides on the website (DR plan section 10, decision 3) follow the release and are written in the website thread.
- llms.txt key facts: add "Pro restores a backup into one replacement tenant" only after release.
