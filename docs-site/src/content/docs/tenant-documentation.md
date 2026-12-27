---
title: Tenant documentation
description: Save a redacted PDF or Word document from a backup, compare two captures, schedule local reports or verify a period evidence ZIP.
---

In the sidebar under **Oversight**, open **Documentation**. The **Export** tab opens by default and shows **Tenant documentation** for a single backup. Community includes on-demand PDF and editable Word (.docx) exports for one covered tenant. The report shows the backup ID, capture time and generation time separately.

## Document a backup

From **Backup Details**, select **Generate documentation** to open **Documentation → Export** with the tenant and backup already selected.

1. Select the tenant and a completed backup. You can review a backup that finished with warnings. If none is available, choose **Create backup**.
2. Choose PDF or Word. Leave **All** selected or use **Custom** to choose sections.
3. Select **Preview**. Check the tenant, capture time, item counts and warnings. Acknowledge any gaps before saving to a secure location.

Choose Word if the PDF font cannot display characters in a name or setting. Desktop identifies the affected section and stops the PDF export to avoid losing text.

Coverage depends on [what the backup captured](/backups/coverage/). The report can show Settings Catalog settings, assignments, Conditional Access rules and selected details from other supported Intune and Entra collections. Some entries show only counts or IDs. Desktop omits secrets and script contents and withholds unsupported values. It never looks up today's configuration to fill historical gaps.

For administrative templates (ADMX), the report shows the definition ID and whether the setting is enabled. When a backup contains presentation values such as text or numeric inputs, the report flags them as **Not documented**. Desktop omits those inputs from exports and comparisons.

**Complete** applies only to the documented scope. **Partial** means some details are missing, for example after a failed read or a size limit. **Excluded** means the backup omitted that collection by choice. **Unavailable** means Desktop cannot confirm a usable capture. An **Inventory only** entry lists an object without its settings. The report flags omitted properties and marks unsupported Conditional Access conditions as partial. A zero count in an incomplete section cannot establish that the tenant had no such objects.

## Compare two captures

On Pro or Enterprise, open **Documentation → Compare** and select the newer backup first, then choose an earlier backup from the same tenant under **Compare with baseline**. Both PDF and Word use your [branding settings](/settings/#pdf-branding).

The report compares documented fields and assignments only in complete sections with unique object IDs in both backups. You need at least one such section. Desktop matches Settings Catalog entries by definition and group, so reordering alone does not count as a change.

Compare and period evidence ignore differences in coverage notes and omitted property counts. For optional inventory fields, a missing property, an explicit null, a blank string and an empty collection are equivalent. Setting or clearing a value still counts as a change. For example, clearing the minimum OS version changes the reported value from the previous version to **Unset**.

Redacted changes and changes undone between captures can be invisible. For matching audit events, use [Change reports](/reports/). Community still includes [backup comparison](/backups/compare/) and [drift detection](/drift/).

## Schedule local reports

On Pro or Enterprise, open **Documentation → Schedule**. Under **After scheduled backup**, select **Set up scheduled reports**. Choose the format, sections and frequency. Set **Reports to keep** to a number from 1 to 365, or enter 0 to keep all reports. Select **Choose folder and enable** and use the system folder picker to choose a private local folder outside backup storage.

The folder must support hard links so scheduled reports cannot overwrite an existing file. Desktop checks this when you select the folder.

Desktop uses successful scheduled backups captured after setup. Choose every scheduled backup, or limit output to one report per week or month. The Desktop background scheduler can write reports with the app window closed. For backups run by a provider, Desktop processes eligible backups on the next app sync. Keep the source backups available until then.

Check the last result in **After scheduled backup**. Desktop skips backups that finish with warnings. For those backups or incomplete coverage, review and export manually. For a failed save, check storage access and the destination, then select **Retry**. After a successful save, Desktop removes older scheduled reports beyond the limit. Desktop retries failed removals on the next sync. A separate history warning can appear alongside a saved report. Backup retention is separate.

## Period evidence

On Enterprise, open **Documentation → Period evidence**. Choose up to 366 days including both dates in UTC, the frameworks and up to 20 covered tenants. Include actor names only if you can share personal data. Select **Preview**, review each tenant's coverage and authorize each ZIP separately. Save each customer's files in a separate location. Evidence summaries use the TenuVault design so a shared branding setting cannot put the wrong logo in a customer archive.

For a period that includes today, the preview time is the cutoff for new events. The pending delivery count is also taken at preview. If a retained observation changes before you save, preview again. In `coverage.json`, `endExclusive` is the requested boundary and `observedEndExclusive` is the cutoff used for the evidence.

Start with `summary.pdf` and `coverage.json`. If the font cannot display the tenant name, the summary identifies the tenant by ID and points to the exact name in `coverage.json`. Check the first and last observations, warnings and distance of each backup from the period boundary. A backup from before the period provides context only. If both boundaries use the same backup, there is no comparison.

Legacy snapshots without an inventory, imported snapshots and snapshots with unavailable item files cannot serve as comparison boundaries. Check `excludedBoundaries` in `coverage.json` for their IDs and capture times. Other evidence remains available. A tenant mismatch or failed integrity check blocks the export.

Check `coverage.json` for known gaps in the TenuVault audit trail. A gap with source `device` means Desktop could not identify the affected tenant. It can appear in several tenants' archives and does not prove that a particular tenant lost events. Each archive preserves that tenant's acknowledgements. Desktop reads older recording failures without migrating them and warns if it cannot read some gap records.

Desktop checks later backups for Intune audit windows that overlap the selected period. It reads each backup's metadata and ownership marker separately, with a 32 MiB limit per file. If Desktop cannot verify ownership for an archive, it excludes the archive and reports the gap.

Only overlapping audit archives count toward the 64 MiB total archive read limit. Each archive can be up to 16 MiB. If the total exceeds the limit, split the period so that each export covers fewer archive windows.

The ZIP draws on retained records such as saved assessments, change decisions, recovery drills and audit archives. Use `control-to-source.json` to trace the selected controls. Match the source and capability to `technical-checks.json` for the recorded check, assignment state and tenant-specific policy reference. Numeric and Boolean observations may be included. Free text and unknown settings are withheld. Every package is partial. Expired records, disabled collection and unreadable sources leave gaps. Missing records cannot establish that no activity occurred.

### Verify a saved ZIP

1. Record the SHA-256 shown after saving separately from the ZIP. It covers the original bytes of `manifest.json`.
2. Extract the ZIP. In the extracted folder, run `Get-FileHash ./manifest.json -Algorithm SHA256` in PowerShell or `shasum -a 256 manifest.json` on macOS. Compare the result with your saved value.
3. Check each listed file's byte count and SHA-256 against the manifest using the same hash command with that file's name. Investigate missing, extra or mismatched files before relying on the package.

Matching hashes confirm file integrity against the recorded digest. They cannot establish origin, completeness or compliance.

## Preserve history when switching desktop apps

Keep the original documentation app installed alongside TenuVault. Reading its history requires an active legacy license, the original operating system profile and the signed-in owner. An installer alone cannot recover it.

Export the records you need while you have access and verify that the exports open independently. Create a fresh TenuVault backup and compare coverage and reporting frequency before switching. Keep legacy access active if any required history or output is missing. Legacy snapshots and exported reports cannot be restored as TenuVault backups.
