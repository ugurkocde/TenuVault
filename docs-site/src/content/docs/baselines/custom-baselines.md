---
title: "My baselines"
description: Keep your own Settings Catalog baseline, customized from OpenIntuneBaseline or taken from a tenant backup, with versions, reviewed deployment and framework comparisons.
---

**My baselines** keeps your organization's own Settings Catalog baseline in TenuVault. Start from the current [OpenIntuneBaseline](https://github.com/SkipToTheEndpoint/OpenIntuneBaseline) version or from a complete backup of your tenant, edit it in versions, deploy it through a reviewed change set and compare it with frameworks without touching the tenant.

## Where to find it

Open **Frameworks** in the sidebar and select **My baselines** at the top of the framework list. To start from OpenIntuneBaseline, expand **OpenIntuneBaseline** in the sidebar, select **Customise**, choose a platform under **Your own baseline**, select **Customize**, name the baseline and select **Create baseline**. See [OpenIntuneBaseline](/baselines/quick-start/#your-own-baseline).

<figure class="docs-screenshot" data-focus="60.69 35 12.78 5.8">
  <a href="/images/screenshots/custom-baselines.webp" aria-label="Open full-size screenshot. My baselines offers two starting points, OpenIntuneBaseline and a company backup.">
    <img src="/images/screenshots/custom-baselines.webp" alt="My baselines offers two starting points, OpenIntuneBaseline and a company backup." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose a backup to start from your tenant’s Settings Catalog policies. The other option starts from OpenIntuneBaseline.</figcaption>
</figure>

## What your plan includes

| | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| Create, edit, deploy, rebase, compare, delete and archive baselines | No | Yes | Yes |
| Read baselines, versions, deployments and comparisons stored earlier | Yes | Yes | Yes |
| Deploy into another tenant | No | Any connected tenant on Pro, a Pro trial or Enterprise | Any connected tenant on Pro, a Pro trial or Enterprise |

On a plan without custom baselines, **My baselines** in the sidebar and on the OpenIntuneBaseline page shows a **Pro** badge. It still opens the list, which shows what Pro and Enterprise add and any baselines stored earlier.

The free **Custom Baselines** framework (import policy JSON on the Frameworks page and compare it with your tenant) is separate and stays free.

## Create a baseline

- **Customize** in the OpenIntuneBaseline section asks for a name, suggested from the platform and version, and stores the chosen platform of the current OIB version as your baseline, version 1, only when you select **Create baseline**. **Cancel** stores nothing. TenuVault records the platform and the exact `main` commit the section resolved, so later OIB versions can be compared three ways. Only Settings Catalog policies are part of a baseline; other policy types of the pack are listed as not included.
- **Company baseline from a backup** uses the Settings Catalog policies of a complete backup (status Success, every Settings Catalog file readable). IDs, assignments and scope tags are removed.

## Edit settings in versions

Each policy lists its settings with its Intune name and category. Use the info icon for the description and **Show technical details** for the setting ID. **Search settings** finds settings by name, ID, value, description, category or policy name; every word you type must match. The names come from the [Settings Catalog names](/security/data-flows/#settings-catalog-names) bundled with TenuVault, so opening a baseline needs no sign-in to Microsoft Graph. Settings missing from the bundled catalog show derived names.

You can change choice values, text and whole numbers, remove settings or whole policies and rename the baseline. A choice offers the options Intune lists for the setting, by name and in catalog order. For example, **Cloud Block Level** offers Default State, High, High Plus and Zero Tolerance, even when its current value is Default State (`0`). The selected option is checked against the locally available catalog when saved. Without catalog options, boolean-like choices keep their two-option control and other choices are typed by option name. Changing a choice does not add or remove the child settings that belong to an option. Saving needs a change note and creates a new version; earlier versions never change and stay in **History**.

Change set reviews, tenant comparisons and OIB updates show the same names and readable values.

Secret values are never stored. A setting with a secret value, or one that references a tenant-specific reusable setting, is marked **not portable** and cannot be deployed until you remove it from the baseline.

You can save draft versions before any deployment. Earlier saved versions stay available in version history.

## Deploy

**Deploy** plans the change against the target tenant. By default, **Create a new, unassigned policy** creates the version's policy with the Default scope tag. Existing policies keep their settings and assignments. **Replace the existing policy** matches by name without the version suffix and keeps the existing assignments and scope tags.

TenuVault shows a change set to review, approve and apply. A backup runs before writes, every write is read back, and a rollback is available as a new reviewed change set. A change set holds up to 25 policies.

OIB placeholders such as `%OrganizationId%` use the target tenant ID for deployment and tenant comparisons; saved sources and baseline versions keep the placeholder.

## Newer OpenIntuneBaseline versions

Open **OIB updates** on a customized baseline, or use **Update available** on the OpenIntuneBaseline Overview.

1. **Review changes.** Choose a newer OIB release to compare with your baseline. Use **Check for updates** to refresh the list.
2. **Choose what to keep.** Your edits carry forward. For a setting that changed on both sides, choose **Keep mine** or **Take new**. Save your choices, then select **Save updated version** to create a draft.
3. **Deploy.** Choose **Review deployment** when you are ready. **Create a new, unassigned policy** is selected by default. Review the change set before applying it.

## Compare

- **With the tenant**: deviations between the version and the tenant's Settings Catalog policies, from the latest complete backup or a live read.
- **With a framework**: OpenIntuneBaseline (the latest `main` commit), UK NCSC, your saved Microsoft, STIG or Custom packs, and the native framework comparisons (NIST, ISO 27001, Essential Eight, Cyber Essentials and others). These comparisons use the baseline instead of the tenant and are labelled "compared with baseline <name> v<n>, not with the live tenant". A baseline holds no assignments and no other policy types, so anything that depends on them is shown as unknown, never as matching or missing.

## Delete or archive

Open a baseline to remove it from your list. Neither action reads or changes the tenant.

- **Delete** appears while the baseline was never deployed. It removes the baseline with all its versions, OIB updates and comparisons after you confirm, and cannot be undone.
- **Archive** replaces Delete once a deployment of the baseline was planned, even one you rejected, so the deployment history keeps its baseline. An archived baseline is read-only: it cannot be edited, deployed or rebased, but its change sets can still be reviewed, applied and rolled back, and it can still be compared. It moves to **Archived** at the bottom of the list and is left out of the OpenIntuneBaseline Overview. **Restore** makes it active again.
