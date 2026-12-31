---
title: "OpenIntuneBaseline"
description: Deploy, compare, validate and assign OpenIntuneBaseline policies from the latest published release or a version you choose, with a backup first and undo per run.
---

The **OpenIntuneBaseline** section deploys, compares, validates and assigns [OpenIntuneBaseline](https://github.com/SkipToTheEndpoint/OpenIntuneBaseline) (OIB) policies in a tenant. It opens on an **Overview** and has four screens: **Deploy** (the New Deployment workflow), **Manage** (Existing Deployment and Assignments), **Validate** (Policy Validation) and **Customise** (your own baseline). Each run records changes you can undo.

OpenIntuneBaseline is published by SkipToTheEndpoint and contributors under the GPL-3.0 license. TenuVault downloads the policy files from the upstream GitHub repository when you use them; they are not bundled with the app.

For an overview of the workflows before you choose one, see [OpenIntuneBaseline](https://www.tenuvault.com/openintunebaseline) on the product site.

## Where to find it

Select **OpenIntuneBaseline** in the sidebar to open the overview. Its drop-down lists **Deploy**, **Manage**, **Validate** and **Customise**; the overview cards open the same screens. **Manage** has two tabs, **Existing deployment** and **Assignments**. Links and bookmarks to the earlier `/portal/oib/new`, `/portal/oib/existing` and `/portal/oib/assign` screens still work. The section works on the tenant selected in the sidebar. OpenIntuneBaseline is not part of the [Frameworks](/baselines/frameworks/) catalog.

The header lists the version each platform uses, for example **Versions: Windows v4.0 · macOS v1.0 · Windows 365 v1.0 · BYOD v2.0**. If GitHub cannot be reached and no versions are known yet, the header shows the error with **Retry**.

<figure class="docs-screenshot" data-focus="1.11 70.67 17.5 21.33">
  <a href="/images/screenshots/oib-home-light.webp" aria-label="Open full-size screenshot. OpenIntuneBaseline is expanded in the sidebar with Deploy, Manage, Validate and Customise.">
    <img src="/images/screenshots/oib-home-light.webp" alt="OpenIntuneBaseline is expanded in the sidebar with Deploy, Manage, Validate and Customise." width="2880" height="1800" loading="lazy" decoding="async" />
  </a>
  <figcaption>Expand OpenIntuneBaseline to choose a workflow. This example tenant has no saved comparisons or validation results.</figcaption>
</figure>

## Which OIB version is used

OIB publishes a release per platform, tagged for example `windows-v4.0` or `macos-v1.0`. By default each platform uses its latest published release. A platform without a published release uses the `main` branch and shows **main @ *commit*** instead of a version.

To use another version, click **Change versions** in the header on the OpenIntuneBaseline overview. Each platform offers its published releases, newest first, and `main`, which can hold changes that are not released yet. When a platform uses `main` ahead of its latest release, the header warns you to test in a pilot tenant first. A workflow keeps the versions it started with; change them on the overview.

TenuVault resolves every release tag and `main` to an exact commit and only loads commits it resolved itself, so a comparison and the deployment that follows see the same files. The release and commit are recorded on every deployment run, every validation run, and in the provenance of [custom baselines](/baselines/custom-baselines/) and installed baselines, so you can always see which version was used.

### Downloads and offline use

A platform's policy files are downloaded the first time a version is used, with the progress shown as files are downloaded. They are kept on this device by commit, so later sessions load them without contacting GitHub. When GitHub cannot be reached, TenuVault offers the versions it knew from the last successful check, and versions already downloaded keep working.

## Platforms

| Platform | Content |
| --- | --- |
| **Windows** | Windows 11 devices deployed by Autopilot |
| **macOS** | Apple macOS devices deployed by Apple Business Manager |
| **Windows 365** | Cloud PCs |
| **iOS** | Fully managed iOS devices |
| **Android** | Android Enterprise devices |
| **BYOD** | App protection policies for iOS and Android |

The platforms, their versions and development status come from the upstream `releases.json` manifest. New platforms the manifest marks as **in development** appear but cannot be scanned yet; platforms TenuVault already supports stay available. Beta releases are offered as a platform's latest version when you enable prereleases, and for platforms that only have a beta release (currently iOS) the beta is used by default with a warning. Published releases on the unstable channel are regular releases and are labelled in the version picker.

## What your plan includes

**Free:** validate, compare, deploy new policies and accept drift. **Pro:** update or replace deployed policies, fix drift, change assignments and custom baselines. **Enterprise:** multi-tenant runs.

| | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| New Deployment, Existing Deployment comparison and Policy Validation, every platform | Yes | Yes | Yes |
| Accept intentional drift or keep a policy version | Yes | Yes | Yes |
| Deploy new policies, with undo | Yes | Yes | Yes |
| Assign new policies to device and user groups when you deploy them | Yes | Yes | Yes |
| Review and apply updates to deployed policies | | Yes | Yes |
| **Assignments**: change the assignments of deployed policies | | Yes | Yes |
| **Fix drift** in Policy Validation | | Yes | Yes |
| **Customize**: your own baseline under My baselines | | Yes | Yes |
| **Also deploy to** other connected tenants in one run, with groups per tenant | | | Yes |

Community works in its one licensed tenant. Features that need a higher plan carry a plan badge, and the app refuses them in the main process as well. **Also deploy to** needs Enterprise on every tenant it reaches. Deployments, drift fixes and undo are written to the [audit trail](/audit-log/); viewing it requires [audit trail access](/audit-log/#plan-requirements).

## Requirements

* The tenant is signed in and licensed.
* Choose backup storage for the tenant to take or reuse a backup before a deployment or drift fix. See [Choose where backups are stored](/getting-started/choose-storage/).
* Your account has an Intune role that can read and create the policy types you deploy.
* The device can reach `github.com`, `codeload.github.com` and `raw.githubusercontent.com`. See [Network connections and data flows](/security/data-flows/).

## New Deployment

Use New Deployment the first time you deploy OIB to a tenant.

1. Select the operating systems to deploy and click **Continue**.
2. Answer the licensing questions: the tenant's primary licensing (**Microsoft 365 Business Premium** or **Microsoft 365 E3, E5 or E7**), whether Defender for Endpoint is the primary antivirus, and whether Windows updates are managed by Autopatch. Policies and policy types that do not suit the tenant are filtered out.
3. Choose the policy types, then review and select the policies. Policies already in the tenant are left out; use Existing Deployment to update them.
4. Set the deployment options and deploy. See [Deploy and undo](#deploy-and-undo).

<figure class="docs-screenshot" data-focus="23.47 42.44 24.17 14.89">
  <a href="/images/screenshots/oib-new-platforms.webp" aria-label="Open full-size screenshot. The Platforms step of New Deployment has Windows selected.">
    <img src="/images/screenshots/oib-new-platforms.webp" alt="The Platforms step of New Deployment has Windows selected." width="2880" height="1800" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select the platforms you want to deploy. This example uses the Windows release from the public catalog.</figcaption>
</figure>

### Read a policy's settings before you deploy it

Every policy in the list has **Show settings**. It lists each setting the policy configures in the selected OIB version, with its value, so you can read the baseline without importing it into a tenant first. Child settings are listed under the setting they belong to, and each item of a group setting (such as a list of rules) under its own **Item** line. When a policy has ten settings or more, **Filter settings** narrows the list by setting name, setting ID, value, description or category.

* Settings Catalog settings show their names, choices, descriptions and categories as Intune does, for example **Notify Malicious** under **Smart Screen › Enhanced Phishing Protection** for `device_vendor_msft_policy_config_webthreatdefense_notifymalicious`. Open the info icon for the description or **Show technical details** for the ID and raw value. They come from the [Settings Catalog names](/security/data-flows/#settings-catalog-names) bundled with TenuVault. Settings newer than that copy are read from the setting definitions in Microsoft Graph. If some names cannot be read, the list says so and shows names derived from the setting IDs for those settings.
* Compliance policies, update rings, driver updates, device configuration and app protection policies list their configured properties. Administrative templates list each setting as **Enabled** or **Disabled** with its values.
* `%OrganizationId%` is shown as the tenant ID, as it is deployed.
* **Why OIB sets them** opens the platform's page in the [OpenIntuneBaseline documentation](https://docs.openintunebaseline.com), which explains the reasoning behind the settings.

Show settings only reads. Nothing is created or changed in the tenant.

<figure class="docs-screenshot" data-focus="25.56 66.44 13.06 7.11">
  <a href="/images/screenshots/oib-new-select.webp" aria-label="Open full-size screenshot. The policy list marks existing policies as Already in tenant and offers Show settings.">
    <img src="/images/screenshots/oib-new-select.webp" alt="The policy list marks existing policies as Already in tenant and offers Show settings." width="2880" height="1800" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Show settings to inspect a policy before deployment. The tenant data in this example is simulated.</figcaption>
</figure>

## Existing Deployment

Existing Deployment compares the OIB policies in your tenant with the selected OIB version, then deploys missing or outdated policies.

Tenant policies are matched on the `OIBID` in the policy description first, then on the policy name without its version, for policies deployed before OIB added the OIBID. The comparison does not compare settings; use Policy Validation for that, or open **Show what changes** on a policy as described below, or **Show settings** as described under [New Deployment](#read-a-policys-settings-before-you-deploy-it).

| Status | Meaning |
| --- | --- |
| **Up to date** | The tenant has the current OIB version of the policy. |
| **Update available** | The tenant has an older OIB version. |
| **Accepted** | An admin chose to keep the current tenant version and settings. |
| **New** | The OIB policy is not in the tenant. |
| **Newer than OIB** | The tenant policy has a newer version than the selected OIB version. |
| **Ambiguous** | More than one tenant policy matches. Review it manually. |

The comparison counts ambiguous matches, extra copies and deprecated OIB policies still deployed. Open **Details** on each notice to see policy names and IDs, and any replacements. Review extra copies and deprecated policies in Intune before removing them.

<figure class="docs-screenshot" data-focus="35.14 51.33 24.03 9.33">
  <a href="/images/screenshots/oib-existing.webp" aria-label="Open full-size screenshot. Existing deployment shows eight updates available and seven new policies.">
    <img src="/images/screenshots/oib-existing.webp" alt="Existing deployment shows eight updates available and seven new policies." width="2880" height="1800" loading="lazy" decoding="async" />
  </a>
  <figcaption>Use the Update available and New policy filters to find older or missing policies. The comparison is simulated.</figcaption>
</figure>

To keep an outdated policy, choose **Keep this version** and optionally enter a reason. The policy appears under **Accepted** and counts in the green total. If the tenant version or settings change, compare again to see the update. You can undo the acceptance or select the policy for an upgrade at any time.

Select missing and outdated policies to deploy them. For an outdated policy, choose:

* **Create the new version alongside:** the new version is created as a new policy. The old one stays unchanged.
* **Update the existing policy in place** (Pro and Enterprise): review which settings to keep and which to take from the new version. Assignments, assignment filters and scope tags stay.

**Show what changes** on a policy marked **Update available** reads the tenant policy as it is now and compares it with the selected OIB version, setting by setting:

* **Changed** lists each setting with its value in the tenant now and in the OIB version.
* **Added by OIB** lists settings the OIB version has and the tenant policy does not.
* **Only in** the tenant policy lists settings the selected OIB version does not have.

**Review and deploy** shows which settings to keep or change. You can apply them to a new unassigned policy or replace the existing one. Each time you open Show what changes, the tenant policy is read again. Show what changes covers the policy types Policy Validation checks setting by setting. For other policy types, and for every other policy in the list, **Show settings** lists the OIB settings instead. Both only read the tenant.

**Export CSV** saves the policy rows and their statuses. **Export PDF** saves the comparison as a PDF report with a cover with the counts at a glance, a contents page with bookmarks, a summary, one table per status with the platform, type, OIB policy, tenant policy, versions and match method, and the OpenIntuneBaseline attribution. Pro and Enterprise can brand it with their own name, logo and colors in [Settings](/settings/#pdf-branding).

## Policy conflicts on Overview

In **Policy conflicts**, select **Scan tenant** to check whether other policies configure the same settings as your deployed OIB policies. The scan reads your current policies and assignments. It saves the result on this device for the selected tenant. Opening Overview or selecting **Refresh** loads the saved result. Use **Rescan tenant** after policy changes.

The summary counts settings. Open **Review settings** and choose **Conflicts** for different values or **Duplicates** for the same value. Use **Assigned only** to show findings where both policies are assigned. A shared target can still be affected by filters, exclusions or group membership.

Open **What this scan covers** to see unsupported policy types, including legacy Endpoint Security intents, and any policies that could not be read. The scan compares settings it can identify reliably. Some grouped rules, secrets and values stored in formats the scan does not understand are outside its comparison. **Show technical details** exposes the recorded IDs and assignment evidence for a finding.

The card also warns when two OIB policies are published as incompatible and both are present in the last comparison. Review those policies before deploying them together.

## Policy Validation

Policy Validation checks deployed OIB policies setting by setting against the baseline. It only reads the tenant.

It covers matched Settings Catalog and Endpoint security policies, compliance policies, update rings, driver updates, Endpoint Analytics and administrative templates. Other policy types show "This policy type is not validated setting by setting." Each policy shows whether it matches the baseline or has drift, with value mismatches, settings missing in the tenant and settings only in the tenant. Settings Catalog settings are named as Intune names them when the [Settings Catalog names](/security/data-flows/#settings-catalog-names) are available, and otherwise by a name derived from the setting ID. The category appears below the name. Hover or focus the info icon for its description, or open **Show technical details** for the ID and raw values. Use [Settings Explorer](/baselines/settings-explorer/) to look up other settings.

Open **Details** for a validated policy and choose **Accept** beside a setting, or **Accept all differences in this policy**. Add a reason if you want to record why. Accepted settings count as matching, and policies with every difference accepted appear as **Accepted**. A setting that changes again shows as drift after validation. Choose **Undo** to retire the acceptance. These choices do not change Intune.

* Narrow the list with **Search OIB or tenant policy** (every word you type must match the OIB policy name, the tenant policy name or the platform, in any order), the result buttons **All**, **Matches**, **Accepted**, **Drift**, **Errors** and **Not validated** (policies not validated yet and policy types that are not validated setting by setting), and **All platforms** when more than one platform is loaded. The result counts follow the search and platform, and **Clear filters** shows every policy again. A saved validation has the same filters.
* **Export CSV** and **Export PDF** save the results. The PDF report has the same layout as the comparison report, with a summary of validated policies and tables of their differences, including accepted settings and their reasons. Both always hold every validated policy, whatever the filters show.
* **Saved validations** keeps the latest 50 validations per tenant, encrypted on this device. Only **Validate all** sets the OpenIntuneBaseline score in [Governance](/governance/#openintunebaseline-scores); a single policy check is saved and marked as not part of the score. When the history is full, the oldest single policy checks are removed first, and a full validation is never removed to make room for a single policy check. If every saved validation is a full validation, a new single policy check is not saved and the notice says so; export the results to keep it, or delete older saved validations to make room.
* **Fix drift** (Pro and Enterprise) creates a new, unassigned policy with the OIB values for the selected setting or the whole policy. If you choose **Replace the existing policy**, it keeps its assignments and retires the affected acceptances after the replacement succeeds. Review the change and choose a backup option before applying. You can undo either run.

<figure class="docs-screenshot" data-focus="41.25 58.22 17.92 8.89">
  <a href="/images/screenshots/oib-validate.webp" aria-label="Open full-size screenshot. The example validation shows 65 matches and five policies with drift.">
    <img src="/images/screenshots/oib-validate.webp" alt="The example validation shows 65 matches and five policies with drift." width="2880" height="1800" loading="lazy" decoding="async" />
  </a>
  <figcaption>Drift detected counts the policies that differ from the baseline. This example uses the public catalog and simulated tenant data.</figcaption>
</figure>

## Assignments

OpenIntuneBaseline marks most policies as a device policy or a user policy: in its policy manifest, or with `D` or `U` in the policy name, as in `Win - OIB - SC - Device Security - D - BitLocker (OS Disk)`. TenuVault uses that mark to assign policies, both when you deploy them and later in the **Assignments** workflow.

You choose:

* **Device groups**: assigned to device policies. Select **Add All devices** to also assign Intune's built-in All devices target.
* **User groups**: assigned to user policies. Select **Add All users** to also assign Intune's built-in All users target.
* **Excluded device groups**: excluded from the policies that get device groups.
* **Excluded user groups**: excluded from the policies that get user groups.
* **Policies without a device or user marker**: shown only when the selection has policies OIB does not mark. Assign them to device and user groups, device groups only, user groups only, or no groups.
* **Assignment filters** (optional): one filter per platform the selected policies use, for example Windows or macOS, and whether it includes or excludes matching devices. The filter applies to each device and user group of the policies on that platform. Only filters of that platform are offered; app protection policies (BYOD) use app filters. Windows driver, feature and quality update profiles take no filter: when the selection has some, the editor and the confirmation say that they go to the whole group.

Intune only applies an exclusion of the same kind as the include: a user group excluded from a policy assigned to device groups has no effect. That is why device and user exclusions are separate lists, and each goes only with its own kind of include. In Intune an exclusion wins over an include of the same kind.

All devices and All users are Intune targets, not Entra groups, so they have no object ID and do not appear in group search. They work with exclusions and assignment filters like a group of the same kind. Intune does not take them for app protection policies or for Windows driver, feature and quality update profiles: those policies get only the chosen groups, and the editor and the confirmation say so.

Each list takes up to 25 groups. A group cannot be both included and excluded.

### Find groups

Type at least two characters to search by the start of a group name. Pasting a group's object ID searches for the matching group in the tenant. Select the named result to add it. Distribution lists appear in the results with selection disabled. Results and selected groups show available counts for devices, users and nested groups.

Group search requires delegated `GroupMember.Read.All` or an equivalent permission. If group access is missing, follow the [group read setup steps](/security/permissions/#group-read-groupmemberreadall) and select **Check again**. You can deploy new policies unassigned while access is missing. Changing the assignments of deployed policies requires group access.

Before any deployment backup or write, TenuVault verifies that every selected group exists in the tenant and each filter matches the platform it was chosen for. If a chosen group is marked "not found in this tenant", remove it to continue.

### Assign when you deploy

In New Deployment and Existing Deployment, **Assignments for new policies** on the review step assigns the policies the run creates. Without groups, new policies stay unassigned and nothing reaches devices until you assign them; start with a pilot group. Policies updated in place keep their assignments.

The confirmation lists where the policies go, for example "40 device policies: Pilot devices; 31 user policies: Pilot users; Excluded device groups: Kiosk devices". The result says how many new policies were assigned and how many stay unassigned.

### The Assignments workflow

Pro and Enterprise. **Assignments** changes the assignments of OIB policies that are already deployed:

1. **Platforms**: choose the platforms, as in Existing Deployment.
2. **Policies**: TenuVault finds the deployed OIB policies the same way Existing Deployment matches them. Policies the tenant does not have, and policies that match more than one tenant policy, are not listed. Each policy shows whether it is a device or user policy. Search the list by policy name, and filter it with the **All**, **Device** and **User** chips (an **Unmarked** chip appears when some policies carry no scope marker). **Select all** selects only the policies currently shown, and the action bar says how many selected policies a filter hides.
3. **Review and assign**: choose **Add to the current assignments** or **Replace the current assignments**, then the groups and filters. The review reads the current assignments of each policy and shows them next to the assignments after the change. Policies already assigned that way are left alone.

* **Add** keeps what each policy is assigned to and adds the groups. A group already assigned gets the filter you chose for its platform, or keeps its own filter when you chose none. If you include a group the policy excludes, both stay and the exclusion wins; the result says so.
* **Replace** makes the direct assignments exactly the groups you chose. With no groups, every direct assignment of the selected policies is removed. You confirm that the current assignments are replaced.
* Assignments that come from a policy set are never changed. iOS and Android app protection policies (BYOD) can only be added to, not replaced: Intune reports their policy set assignments as direct ones, so a replace could remove them. For the same reason Add only adds groups they are not assigned to yet, leaves existing entries and their filters as they are, and does not add excluded groups to an app protection policy that is already assigned.
* A policy whose current assignments cannot be read is not changed.
* Only what the review showed is changed: if a policy's assignments change in Intune after the review, or the tenant policy is no longer the matched copy of the OIB policy, it is not changed and the result asks you to review it again.
* If Microsoft Graph does not confirm a change (a timeout or server error), the run keeps the previous assignments so Undo can still put them back; check the policy in Intune. Undo right after such a run may say the outcome is not known yet; try again a few minutes later.
* If Microsoft Graph throttles a change, it is not sent again later, because the assignments may have changed by then. The policy is reported as failed; run the change again.

The backup choice is the same as for deployments. Each change is recorded as a run that can be undone.

## Deploy and undo

### How OIB content is deployed

* `%OrganizationId%` in OIB content is replaced with the tenant ID.
* Assignments stored in the source files are never deployed. Scope tags are set to Default.
* New policies are created unassigned, or assigned to the groups you choose. See [Assign when you deploy](#assign-when-you-deploy).

### Review a policy update

For Settings Catalog, Endpoint security, compliance, device configuration and driver update policies, TenuVault compares the installed release, the tenant policy and the new release. Each policy shows how many customizations are kept, how many settings take the new value and which differences need a choice. For a setting that changed on both sides, choose **Keep mine** or **Take new**. When you start from **Update available** on Overview, choices default to **Keep mine**. When you start from Existing deployment, accepted values default to **Keep mine** and other conflicts default to **Take new**.

In the update review and **Fix drift**, **Create a new, unassigned policy** is selected by default. It creates a policy under the release name and keeps the original policy and its assignments intact. Choose **Replace the existing policy** to apply the reviewed settings in place.

If TenuVault cannot find the installed release, accepted customizations guide the default choices. Review those choices before continuing. The review lists accepted settings removed from the baseline. Their records are retired after a confirmed update succeeds. Administrative templates take the new version in full, and the review lists documented customizations that will be replaced.

### Backup first

Before you apply a deployment or drift fix, choose whether to use a recent complete backup, back up the affected policy types now, or skip the backup. If the selected backup cannot be used or completed, the run stops before any policies change.

Only one OpenIntuneBaseline deployment or undo can run per tenant at a time.

### Deploy to several tenants (Enterprise)

**Also deploy to** deploys the same policies to other connected tenants after the selected tenant, one tenant at a time:

* Groups and filters exist per tenant, so each tenant you add gets its own **Assignments in *tenant*** editor. Leave it empty and that tenant's new policies stay unassigned.
* With the backup on, a tenant without backup storage shows "No backup storage, will be skipped" and is reported as "Skipped: no backup storage is chosen for this tenant in Settings."
* Each tenant's own plan is checked.

### Undo

For deployments, drift fixes and assignment changes, TenuVault records the IDs of the objects it created, the previous versions of the policies it updated and the previous direct assignments of the policies it reassigned. **Deployment history** on the section's start page lists the runs that can be undone on this device for the selected tenant.

If the run list cannot load, it shows the error with a **Retry** button. Retry reloads the history. A load failure does not mean there are no runs to undo.

Undo deletes the objects the run created (with their assignments), puts the previous versions of updated policies back and puts the previous assignments of reassigned policies back. It does not touch anything else. If a reassigned policy's assignments were changed again after the run, Undo leaves it alone and says so, so a newer change is never overwritten. To go back further, restore from the backup taken before the run. See [Restore Intune policies](/restore/).

Failed writes follow the same safety rules as restores. A write with an unknown outcome is not repeated automatically; resolve it in **Settings** > **Storage and recovery** > **Restore write history**. See [Restore write history](/restore/limitations/#restore-write-history). Assignment changes from the **Assignments** workflow are the exception: their record is the run in **Deployment history**, which keeps the previous assignments even when the outcome is unknown, so check the policy in Intune and use **Undo** there.

### Multi Admin Approval

Deployments, drift fixes, assignment changes and undo send protected changes to Intune for approval. Enter a justification on the confirm step. After a second admin approves the request in Intune, select **Complete** under **Waiting for approval** on the OpenIntuneBaseline page. TenuVault records changes you complete there for undo. See [Multi Admin Approval](/restore/multi-admin-approval/).

## Your own baseline

Pro and Enterprise: **Customize** on the **Customise** screen under **Your own baseline** asks you to name the baseline, then stores a platform at the version selected in the header as your organization's own editable baseline under **My baselines**. There you edit settings in versions, compare them with and rebase them onto the latest OIB release, and deploy them through a reviewed change set. Customize does not change the tenant. A baseline you never deploy can be deleted; a deployed one can be archived. See [My baselines](/baselines/custom-baselines/).

## Baseline upgrades

Deployments from the OpenIntuneBaseline page are recorded automatically as installed baselines. After an in-place update, kept customizations follow the new baseline. In **Changes** > **Baseline upgrades**, Pro and Enterprise can compare an installed baseline with the tenant and a newer OIB release. Older deployments can still be recorded from their saved runs.

## Runs from Quick Start

Earlier versions of TenuVault deployed OIB through Quick Start on the OpenIntuneBaseline framework page. On first start after the update:

* Quick Start runs stored on the device are moved into the OpenIntuneBaseline deployment history with the same run IDs, so they stay undoable there and can still be recorded as installed baselines. The original records are kept under a separate key; nothing is deleted.
* Runs that used the previously pinned release keep their exact commit. Runs of other releases have no known commit, so baseline upgrades compare them manually.
* Saved OIB framework workspaces from the old framework page stay on the device. See [Earlier comparisons](#earlier-comparisons).

## Earlier comparisons

If the old OpenIntuneBaseline framework page saved policy pack comparisons for the selected tenant, **Earlier comparisons** on the section's start page lists them with their date, pack reference and Present, Missing, Different and Review counts. **View findings** shows each saved finding, and **PDF**, **CSV** and **JSON** export a comparison on every plan. They are read-only: they cannot be compared again, edited, deleted or used to create policies. New comparisons use Existing Deployment and Policy Validation. The card is hidden when the tenant has no saved comparisons.

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| GitHub could not be reached. | TenuVault could not read the OIB releases and has no earlier list on this device. Check the connection to `github.com` and click **Retry**. |
| GitHub request failed (403) ... GitHub limits requests per network; retry later. | GitHub rate limits unauthenticated requests per network. Wait and retry, or use another network. |
| The OpenIntuneBaseline source changed or expired. Reload it and try again. | The session commit is no longer the one loaded. Reload the section and start the workflow again. |
| The backup could not start, so nothing was changed. | Check the tenant's sign-in, license and backup storage, then retry. |
| The backup failed, so nothing was changed. | Open **Backup & Restore** and check the backup log. Fix the cause and retry. |
| The backup did not finish within an hour, so nothing was changed. | Retry at a quieter time, or check the backup log for slow types. |
| Tenant *type* could not be read (*status*). | Check your Intune role and the app registration permissions. |
| Another change is being applied to this tenant: *label*. Try again when it finishes. | Another deployment, undo, change set or framework creation is running for this tenant. Wait for it to finish. See [Troubleshooting](/troubleshooting/). |
| This run was already undone or is not recorded on this device. | Runs are stored per device. Delete leftover policies in Intune. |
| TenuVault cannot read groups in this tenant, so the groups could not be checked. Add the delegated GroupMember.Read.All permission to the app registration and grant admin consent. Nothing was changed. | Follow the [group read setup steps](/security/permissions/#group-read-groupmemberreadall), then select **Check again** and retry. |
| This group does not exist in the tenant: *ID*. Nothing was changed. | The group was deleted or belongs to another tenant. Remove it and choose another group. |
| The assignment filter *name* is not a *platform* filter. Nothing was changed. | Choose a filter of the platform shown next to it. |
| A group cannot be both included and excluded. | Remove the group from one of the lists. |
| The current assignments could not be read, so nothing was changed. | Check your Intune role and retry. The policy keeps its assignments. |

## License and attribution

OpenIntuneBaseline content is by SkipToTheEndpoint and contributors and licensed under [GPL-3.0](https://github.com/SkipToTheEndpoint/OpenIntuneBaseline/blob/main/LICENSE). Keep that attribution and license when you share policy content from OIB.

## Related pages

* [OpenIntuneBaseline](https://www.tenuvault.com/openintunebaseline): deploy, compare and validate OIB, on the product site
* [OpenIntuneBaseline by hand or with TenuVault](https://www.tenuvault.com/compare/openintunebaseline-by-hand-vs-automated): when importing by hand is enough, on the product site
* [My baselines](/baselines/custom-baselines/)
