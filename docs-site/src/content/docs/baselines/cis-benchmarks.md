---
title: "CIS Benchmarks"
description: Assess and remediate Intune against delivered CIS Benchmark packs, with the certified scope, readiness per Level, reviewed remediation and PDF, CSV and JSON exports.
---

**CIS Benchmarks** compares your tenant's Intune Settings Catalog policies with a CIS Benchmark pack, Level by Level, shows how ready the tenant is, and remediates deviating settings through a reviewed change set. It has its own entry in the sidebar.

## Certification and scope

TenuVault is CIS Benchmarks Certified for Assessment and Remediation. CIS awarded the "CIS Benchmark Assessment Certified" and "CIS Benchmark Remediation Certified" status on 2 November 2026. The certification covers only these benchmarks and Levels:

| Benchmark | Version | Certified Levels |
| --- | --- | --- |
| CIS Microsoft Intune for Windows 11 Benchmark | v5.0.0 | Level 1 |
| CIS Microsoft Intune for Microsoft Defender Antivirus Benchmark | v1.0.0 | Level 1 and Level 2 |
| CIS Apple macOS 26 Tahoe Intune Benchmark | v1.0.0 | Level 1 and Level 2 |

Other CIS Benchmarks, versions and Levels are not certified. The CIS Benchmarks page and the benchmark picker state this scope, and every CIS export (PDF, CSV and JSON) carries it together with the limits of remediation and the CIS notice with its link.

The certification belongs to TenuVault, not to your tenant. Assessment results compare the recorded Intune configuration with the benchmark pack. They do not certify your tenant's compliance with a CIS Benchmark.

## Plans

<!-- nightly-0.7 -->

| Plan | What you can do |
| --- | --- |
| Community | Preview the certified scope and open a sample report with fictional data. Benchmark downloads and assessments require Pro or Enterprise. |
| Pro | Assess all available Levels, inspect evidence, follow manual steps, re-check settings, compare results over time, export reports, track work and record exceptions. |
| Enterprise | Fix one or more findings, manage assignments, automatically check changes and compare tenants in Portfolio. |

In 0.7.0, new subscriptions need Enterprise to apply fixes. See [existing Pro terms](/licensing/#existing-pro-and-msp-subscriptions) for earlier licenses. Saved assessments, local follow-up notes and rollback stay available after a downgrade.

CIS Controls is not available yet and stays marked **Coming soon**.

<figure class="docs-screenshot" data-focus="44.58 82.73 14.44 6.18">
  <a href="/images/screenshots/cis-community.webp" aria-label="Open full-size screenshot. The Community preview shows the certified benchmarks and a View sample report button.">
    <img src="/images/screenshots/cis-community.webp" alt="The Community preview shows the certified benchmarks and a View sample report button." width="2880" height="2200" loading="lazy" decoding="async" />
  </a>
  <figcaption>On Community, select View sample report to save a PDF with fictional results. No assessment is required.</figcaption>
</figure>

## How benchmark content is delivered

Benchmark packs and their recommendation lists are not part of the TenuVault installer. TenuVault downloads them at runtime from its delivery service, using the selected tenant’s entitlement. Only Pro and Enterprise tenants can download this content. A loaded pack is stored in encrypted storage on this device for that tenant. You may use CIS content only within TenuVault and in the reports and exports it produces, and share those reports and exports within your organization, with your auditors and advisers and, on Enterprise, with the customer whose tenant a report covers. Publishing or redistributing CIS content is not allowed (EULA section 5.3).

On paid plans, if the delivery service refuses the license, the page shows "CIS Benchmarks content is not available for this license yet." If delivery is switched off or temporarily unavailable, it shows "CIS Benchmarks content delivery is unavailable right now. Try again later." If the service cannot be reached at all, for example because a firewall or proxy blocks `https://www.tenuvault.com/cis/v1/` or the request times out, it shows "The CIS content delivery service could not be reached." (see [Network connections and data flows](/security/data-flows/#cis-benchmarks-content)). Click **Retry** to try again.

## 1. Load a benchmark

Select the tenant in the sidebar and open **CIS Benchmarks**. The readiness table groups results by benchmark, version and Level. Open a saved result to inspect it or start an assessment for a Level you have yet to measure. Under **1. Load benchmark**, TenuVault lists the benchmarks available to your license, each with its version and Levels. Every Level is marked **CIS Certified** or **Not certified**.

1. Click the Level you want to assess, for example **Level 1**. TenuVault loads the pack and saves it for the selected tenant.
2. Click **Refresh available benchmarks** to check for updated benchmarks later.

Loading a pack does not change your tenant.

## 2. Compare with your tenant

Click **Start assessment** (**Run again** for later runs). TenuVault reads every Settings Catalog policy of the tenant, its settings and its assignments, and compares them with the pack. The assessment is read-only. Its progress shows the current step and partial tallies; the assessment keeps running in the background if you leave the page.

Each pack setting gets one result:

| Result | Meaning |
| --- | --- |
| **Present** | Every occurrence of the setting in your tenant has the recommended value. |
| **Different** | At least one policy has another value, even if it is unassigned or targets an exception group. |
| **Missing** | No Settings Catalog policy configures the setting. |
| **Review** | The pack holds alternative values for the setting. Choose the profile that applies to you. |

## 3. Read the results

The results header names the assessed benchmark, version and Level and marks it **CIS Certified** or **Not certified**, as the benchmark picker does. A Build Kit import is always **Not certified**.

The readiness view shows each Level of the benchmark:

* **Pass rate.** Each Level starts with the benchmark name, version and Level on its own line, then the pass rate. When the pack lists its recommendations, the headline is the recommendation pass rate: a recommendation passes only when every setting it names is in the pack and **Present**, and fails when any of them is **Different** or **Missing**. Otherwise the headline is the settings pass rate. When present settings are in unassigned policies, a note under the Level says how many: CIS checks configuration, while Governance scores count assigned policies only.
* **Coverage.** A line in plain words says how much of the full benchmark the pack covers, when the list of all its automated recommendations is available, and that pass rates do not depend on it.
* **Recommendation results** list each recommendation with its settings and result, and whether TenuVault can remediate it (see [Remediation per recommendation](#remediation-per-recommendation)). A recommendation is **Not assessed** when the pack does not hold every setting it names; **Recommendations not assessed** counts them.
* **Manual recommendations**, **Not assessed, in the benchmark pack** and **Not covered by the benchmark pack** list the recommendations TenuVault does not check. Manual recommendations need a manual check by design. Recommendations marked **Not assessed** are automated in CIS terms and in the pack, but the pack does not hold every setting they name. Recommendations marked **Not covered** are automated in CIS terms but not covered by the pack. All of them show their CIS description, impact, audit and remediation text when the delivered list includes it, for you to check them yourself. Each is marked **Remediation: manual action** with the reason.
* The **Findings** list starts on **Open** when there are gaps. Choose **All settings** to include matches. Search by setting or policy, filter by result or Level, or select **Group by policy**. The Level filter appears when both Levels are present. Only **Different** and **Missing** findings have a checkbox; **Present** and **Review** findings cannot be selected. Saved assessments are read-only. Run the assessment again to select findings.
* **Follow-up.** On Pro and Enterprise, expand a finding to save an owner, due date and local note. These follow the same setting across runs of this benchmark, version and Level in this tenant. They leave the score unchanged. Clear all three fields and save to remove them.
* **Exclusions.** On Pro and Enterprise, select findings and click **Exclude from score** to record an accepted exception with an owner, a reason and an expiry date. The pass rate with exclusions appears alongside the unchanged raw rate. An active exception also blocks fixes and whole-policy deployments of the protected setting. TenuVault checks again before applying a saved plan or retrying it.

Every readiness view and report carries the CIS notice: "Not all recommendations from the CIS Benchmarks are included in this tool. Please refer to the CIS website to access the free CIS Benchmarks PDFs for manual assessment instructions." with a link to [https://www.cisecurity.org/cis-benchmarks](https://www.cisecurity.org/cis-benchmarks).

### Review conflicting assignments

Suppose one policy blocks notifications for **All users** except a group of five people. A second policy allows notifications for that group. The result is **Different** because both values exist. Expand the finding to see the policies and their targets. **Check targeting** highlights that one policy explicitly excludes the group targeted by the other. Verify the exception in Intune before making a change.

TenuVault also flags policies that share a target or leave a conflicting value unassigned. Different group IDs can include the same people. Filters, unsupported targets and unavailable assignments can leave the overlap unknown. The assessment does not measure how many devices received or enforced a value.

An Intune group exclusion changes targeting. It never grants a CIS score exception automatically. Use **Exclude from score** only if you accept the finding for the entire benchmark setting in that policy and Level. The exception changes the adjusted score without editing Intune assignments.

When storage fills up, **Remove older assessments** keeps the newest ten runs and any older ones needed for waiting re-checks. To free more space, open **Saved assessments** and delete individual runs. The confirmation names any re-check that would lose its source.

**Saved assessments** lists earlier runs of the tenant, newest first, each with its certification label. The run the results show is marked **Shown** and its **View read-only** button is unavailable; **View read-only** opens any other run. **Portfolio** compares the CIS readiness of your signed-in tenants side by side, from each tenant's newest saved assessment of each Level of one benchmark.

## 4. Remediate

Expand a finding to see the recommended value beside the observed values. **Manual steps** explains what to check or change in Intune. After making a manual change, click **Run again**. Resolve a **Review** result by choosing the intended profile before making a change.

### Fix one or more settings

**Fix** requires Enterprise. Existing Pro subscriptions that include remediation keep it through the current term.

On a current assessment, click **Fix** beside a finding or select several findings and click **Fix**. Check the tenant, policy names, values and assignment scope in the dialog.

* **Create a new policy** is the default for **Missing**. A new policy starts unassigned. If another policy still sets a different value, assigning both to the same devices can cause a conflict. Check the policies named in the warning.
* **Replace the setting** is the default for **Different**. If several policies hold the setting, select each differing policy you intend to change. Policies that already match are omitted from the choices. Unselected policies keep their values and each updated policy keeps its assignments. Check every affected group before proceeding.

The conflict check covers Settings Catalog policies. It does not report the same setting in an older template or an endpoint security intent. Check those separately in Intune before assigning a new policy.

Choose groups only if you intend to assign the new policies. The selection applies to every new policy in the dialog. Review included and excluded groups and any filters. **All devices** and **All users** each require explicit acknowledgement. To change scope later, expand the finding and select **Manage assignments** for the relevant policy. Review the merged scope, including any targets you explicitly removed.

Confirm once with **Back up and fix**. The app checks the reviewed change against the live tenant, backs up before writing, records the writes and reads back the result. A changed target requires fresh review. For separate approval, choose **Review step by step** in the dialog to open the plan in **Remediation history**.

Assignments requested with a new policy run as a separate linked change after the app verifies the new policy ID. If access is missing, check the permission named in the result and review assignments separately. A verified policy can still be unassigned.

### Deploy whole benchmark policies

Select findings and expand **Deploy whole benchmark policies**. If a filter hides any settings in the selected policies, click **Show all findings** first. A policy with an excluded setting cannot be deployed as a whole. This creates a new, unassigned copy of each selected benchmark policy, including settings you did not select. Review the additional settings, then open the plan in **Remediation history** for approval and deployment.

### Check the outcome

Check each write and its read-back, the comparison with the same pack and the assignment scope separately. An unassigned match still needs targeting. The app saves the comparison after a fix, retry or rollback when access and history space permit. If verification is unavailable, check your access and saved history, then run the same benchmark version and Level again. For a partial or uncertain result, open the recorded change and reconcile it before trying another write.

### Roll back

A rollback is a new change set built from the state TenuVault captured before the apply. It deletes the policies the deployment created and writes back the previous settings of the policies it updated, through the same review, approval, backup and read-back as the deployment. Rollback stays available after your plan ends, including for deployments made under an earlier Pro subscription. Review the live assignments before deleting a created policy. To undo only an assignment change, open its separate record in **Remediation history**.

A rollback does not always restore everything automatically:

* **Masked values.** A policy that held values Intune masks was captured without them, so TenuVault cannot write it back. The rollback preview names it; restore it by hand.
* **Created policy without an ID.** If Intune did not return the ID of a policy the deployment created, TenuVault cannot remove it. The preview asks you to check Intune for a policy with that name and delete it yourself.
* **Partial results.** An apply or a rollback writes one policy after another and is not a single transaction. Some operations can succeed while others fail or stay uncertain; each result is shown per operation, and **Reconcile and retry** checks the live state before writing again.
* **Devices.** A rollback changes Intune configuration only. It does not guarantee the previous state on devices.

See [How change sets work](/changes/#how-change-sets-work) for the review, apply, retry and rollback steps every change set shares.

### Limits of remediation

* TenuVault remediates only recommendations it assesses automatically: the settings in the delivered benchmark pack, written to Intune Settings Catalog policies.
* Manual recommendations and recommendations marked **Not covered by the benchmark pack** cannot be remediated by TenuVault. For recommendations marked **Not assessed**, TenuVault remediates only their settings that are in the delivered benchmark pack. All of them are listed for manual action, with their CIS text when the delivered list includes it.
* **Review** findings hold alternative values in the pack. They cannot be selected for remediation until the profile is chosen.
* **Missing** settings are created in new policies with no assignments. You can choose assignments during the fix or later.
* **Different** settings default to an in-place update. Those policies keep their assignments.
* Remediation changes Intune configuration only. It does not confirm that devices apply the settings.

### Remediation per recommendation

Every recommendation says whether TenuVault can remediate it, in the **Recommendation results**, the **Manual**, **Not assessed** and **Not covered** lists, and in the PDF, CSV and JSON exports:

| Indication | Meaning |
| --- | --- |
| **Remediation: by TenuVault** | Every setting of the recommendation is in the delivered pack. TenuVault remediates its **Different** and **Missing** settings with a reviewed deployment. |
| **Remediation: by TenuVault after a profile choice** | A setting of the recommendation is a **Review** finding. Choose the profile before it can be remediated. |
| **Remediation: partly by TenuVault, partly manual action** | Some of its settings are in the pack and some are not. TenuVault remediates the ones in the pack; the others need manual action. |
| **Remediation: manual action** | None of its settings are in the pack, or it is a Manual or Not covered recommendation. TenuVault does not remediate it. A **Not assessed** recommendation in the manual list shows this indication for the settings outside the pack; TenuVault still remediates its settings that are in the pack, as its recommendation result shows. |

Findings exports state the same per setting: **Different** and **Missing** findings can be remediated by TenuVault, **Review** findings after a profile choice.

## Export results

Open **Export** in the results header:

| Export | Content |
| --- | --- |
| **PDF report** | Readiness per Level, recommendation results, Manual, Not assessed and Not covered recommendations, assignment reviews, exceptions, and the remediation indication of each recommendation. |
| **Findings CSV** and **Findings JSON** | One row per pack setting with its raw result, observed tenant policies, assignment evidence and targets, assignment review, score exclusion status and remediation indication. The CSV starts with the disclosure rows, then an empty row, then the table. |
| **Readiness CSV** and **Readiness JSON** | The readiness figures per Level, assignment reviews with the observed policies and targets, the recommendation results and the Manual, Not assessed and Not covered recommendations, each with its remediation indication. The Readiness CSV names the automated recommendations TenuVault does not check in its **Not assessed or not covered** column. |

Every CIS export, including the saved assessments JSON and the coverage export, carries the certified scope, the limits of remediation and the CIS notice with its link.

Exports are built on this device from the saved assessment, without reading the tenant again, and saved where you choose. Pro and Enterprise can brand the PDF in [Settings](/settings/#pdf-branding). Under **Saved assessments** each earlier assessment is marked **CIS Certified** or **Not certified**, and you can view it read-only or delete it. The assessment the results show is marked **Shown**, and its **View read-only** is unavailable because it is already on screen. **Export saved assessments JSON** exports them all. **Run again** on a saved assessment assesses the pack of that assessment and makes it the loaded pack; when another pack is loaded, the page names the pack it replaces before you run. On Enterprise, the **Portfolio** card compares the readiness of your customer tenants on one benchmark, from the newest saved assessment of each tenant. It is collapsed until you open it; click **Load portfolio** to read the saved assessments of the tenants.

## Related pages

* [Framework coverage](/baselines/frameworks/)
* [Plans and features](/licensing/)
* [Changes](/changes/)
* [Checking CIS Benchmarks in a spreadsheet or automatically](https://www.tenuvault.com/compare/cis-benchmark-spreadsheet-vs-automated-assessment): when a spreadsheet is enough, on the product site

CIS, CIS Benchmarks and CIS Controls are trademarks of the Center for Internet Security, Inc.
