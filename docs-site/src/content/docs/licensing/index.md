---
title: "Plans and features"
description: Compare the Community, Pro and Enterprise plans and see which features each includes.
---

TenuVault has three plans: Community, which is free, and the paid Pro and Enterprise plans. Every tenant you connect is licensed on its own, and the plan decides how many tenants you can use and which features are available for them.

[App Backup](/apps/app-backup/) is free on every plan, including tenants outside paid coverage. Existing archives remain exportable while signed out and do not use the Community tenant allowance. Restoring a captured installer into a tenant other than the one it was captured from needs Pro, Enterprise or an active trial on record for that destination tenant. The limits below describe the other backup, restore and automation workflows.

## Plans at a glance

| | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| Price | EUR 0 | EUR 49/month or EUR 490/year | EUR 2,490/year, yearly only |
| Tenants | 1 | 2 | Up to 3, plus EUR 500 per extra tenant per year |
| Installations per tenant | | 5 | 5 |
| Free trial | | Up to 14 days per tenant, no card or email | [Included when issued for Enterprise](#free-trial-no-card-needed) |

Community stores backups locally and requires no TenuVault account or license key. Pro adds daily backups to your own Azure storage and in-place restore. Enterprise includes Pro and lets you manage customer tenants, run bulk actions and maintain golden standards across tenants. Enterprise covers unlimited managed devices. The five-installation limit counts computers running TenuVault for each tenant.

<!-- nightly-0.7 -->

[Windows service roles](/getting-started/multiple-admins/#give-each-admin-a-role) stay in force after Pro or Enterprise expires. Existing permissions still govern history, status, activity and access removal. Renew to grant access, change shared settings or run service backups.

## Existing Pro and MSP subscriptions

Starting with 0.7.0, the app displays **Enterprise** for MSP licenses. Older versions still show **MSP**.

Only the displayed name changes. Existing annual subscriptions to Pro or MSP keep the same key, features, tenant count and agreed terms until the end of the current 12-month term. Annual MSP keys retain five tenants or their existing quantity. Annual Pro subscriptions retain two tenants, including subscriptions bought by invoice. The usual [offline license checks](/licensing/manage/#how-license-checks-work) apply.

Starting with 0.7.0, new Pro subscriptions include CIS Benchmarks assessments and reports. The audit trail, Intune audit archive and CIS fixes require Enterprise. Pro subscriptions bought before the [plan change](https://www.tenuvault.com/pricing) keep audit access and CIS fixes until the current term ends. Earlier one-time and manually issued Pro licenses keep both features for 12 months from the issue date.

Monthly and yearly subscriptions bought online by card renew automatically unless you cancel or automatic renewal is already off. Check your [customer portal](/licensing/manage/#manage-your-subscription) for your renewal status. Yearly subscriptions paid by invoice do not renew automatically. We send a renewal quote before the term ends.

## Support and SLA

Pro includes best-effort email support without an SLA, custom security questionnaires or vendor onboarding.

Enterprise includes priority telephone, Teams and email support, a dedicated technical escalation contact, security questionnaires and vendor onboarding. It also includes assisted emergency recovery, an annual guided disaster recovery exercise and executive recovery readiness reports.

The **written Enterprise SLA** covers response times. Support hours are Monday to Friday, 09:00 to 17:00 CET. We respond within 8 business hours for P1 issues that block a restore and within 2 business days for standard requests. Enterprise includes the [audit trail](/audit-log/) and the Intune audit archive.

## Free trial, no card needed

Connecting an eligible tenant starts a 14-day trial automatically. No card or email is needed. A **Pro trial** includes daily backups, full restore, drift revert and the other Pro features. The License page shows the end date and days remaining from the server. An existing Community tenant can start the same trial itself: its dashboard shows a card, **Try Pro free for up to 14 days on this tenant**, once per tenant, and **Try Pro free** stays on the License page. Each tenant can use one trial within the service's retention period. Another installation joins the running trial at its existing end date. An installation has a limited number of trials. You can start trials for up to two tenants per installation. The app explains: "This installation has already started its available tenant trials."

<figure class="docs-screenshot" data-focus="33 37 22 7.4">
  <a href="/images/screenshots/license-trial.webp" aria-label="Open full-size screenshot of the License page showing a Pro trial for Contoso and its end date">
    <img src="/images/screenshots/license-trial.webp" alt="The License page showing a Pro trial for Contoso and its end date" width="2200" height="1760" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the tenant name and end date on the trial card. Contoso has nine days left in this example.</figcaption>
</figure>

<!-- nightly-0.7 -->

Starting with 0.7.0, the app also accepts trials that include Enterprise features when the licensing service issues them. Look for **Trial** on the License page. You can use all Pro features plus the cross-tenant dashboard, the audit trail, bulk actions, portfolio views and golden standards on up to two eligible tenants per installation. Each tenant needs its own coverage. Choose Enterprise to keep those features after the trial. Older versions continue to receive Pro trials.

The dashboard card appears only on an installation without a saved license key, even one that covers other tenants, and only for a signed-in Community tenant that no license covers, that never had a trial on this installation, while tenant trials are available, the installation has trials left and no choice of the Community tenant is pending. While it shows, the Community notice above the dashboard is hidden. **Start free trial** starts the trial for that tenant right away, with no card and no email, and the card is replaced by a **Pro trial** or **Trial** line with the days remaining. The trial lasts up to 14 days: when the tenant's trial already runs on another installation, it joins that trial with its existing end date. **Not now** hides the card for that tenant for good, also after a restart; you can still start the trial on the License page. When the trial service refuses the trial, the card shows the reason once and does not come back for that tenant. When the start fails for another reason, such as no connection to the trial service, the error stays on the dashboard until you close it, and you can try again later. Once the service says the installation has used its trials, no card is offered on it again, also after removing tenants or deactivating the license. Nothing in Community changes whether you start the trial or not. When the trial ends, this tenant continues on Community Free unless another tenant uses Community by then, in which case it needs a license; backups and settings are kept.

During setup, open **Plan details** on **Storage** to see the newly started trial's end date and optional email form. On the Dashboard, the **Pro trial** or **Trial** line shows the days remaining. **What's included** opens the trial features and explains what happens at the end. **Get trial reminders** opens the optional email form. The address is sent only when you select **Email me setup tips, trial reminders and how to keep Pro** or its Enterprise equivalent. Close the line with **Dismiss Pro trial message** or **Dismiss trial message** to hide it for this tenant.

When eligible, select **Extend trial** on the License page. The usual window is the last five days of the trial and up to fourteen days after expiry. The licensing service determines eligibility and the extension length. You can extend once per tenant. After expiry, the extension starts from the time you request it.

Check the confirmed end date and local time on the tenant’s trial card. If you are waiting for purchase approval, contact [support@tenuvault.com](mailto:support@tenuvault.com) for help with the trial or an Enterprise quote or invoice. An email request leaves the trial end date unchanged.

After you dismiss the trial line, the app can show separate reminders starting five days and one day before the end, with the changes that apply to your setup. Afterwards, one tenant continues on Community Free. Backups and settings are kept, and Community keeps thirty days of backup history. Saved daily schedules run weekly, Azure backups pause, and paid automation pauses. With several trial tenants, you choose which continues on Community and can defer that choice. See [When paid coverage ends](#when-paid-coverage-ends).

You can optionally submit an email address on the trial card or License page by pressing **Email me setup tips, trial reminders and how to keep Pro** or its Enterprise equivalent. You get up to 5 emails, from when you press the button until a week after the trial ends, each with a link to buy a plan. Your address is sent only when you press the button. Change it in the app during the trial, or choose **Remove the saved email address for this trial** on the License page of any installation that joined it, or use the unsubscribe link in each email at any time. See the [privacy policy](https://www.tenuvault.com/privacy).

Trial keys that were emailed before tenant trials started keep their original end dates and reminders.

## Buy a plan

Click **Buy now** on [tenuvault.com/pricing](https://tenuvault.com/pricing) or on the **License** page. Choose monthly or yearly billing for Pro. Enterprise is billed yearly only. When you pay online, you receive your license key by email. Payments are not refundable, so start with the free trial if you want to evaluate first.

Use an email address at checkout that should own billing and keep the key, such as a shared IT or finance mailbox. The key, billing records and the customer portal belong to that address, and the customer portal is where you see the full key again if it is lost (the app shows only its last four characters). Who enters the key does not matter: it is tied to the Microsoft tenant signed in to TenuVault, so a different admin can activate it.

For yearly plans, get a PDF quote for [Pro](https://www.tenuvault.com/quote?plan=pro) or [Enterprise](https://www.tenuvault.com/quote?plan=enterprise). Send your purchase order or invoice request to [support@tenuvault.com](mailto:support@tenuvault.com). Ugurlabs UG sends an invoice payable by bank transfer.

Eligible nonprofits can use Pro at no cost. [Apply for nonprofit Pro](https://www.tenuvault.com/nonprofits) or email [support@tenuvault.com](mailto:support@tenuvault.com).

## Features by plan

<!-- nightly-0.7 -->

This table describes TenuVault 0.7.0. In 0.6.6, Pro includes both audit log access and CIS fixes.

| Feature | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| [App Backup](/apps/app-backup/): app inventory, installer backups, export and restore into the source tenant | Yes | Yes | Yes |
| [App Backup](/apps/app-backup/#restore-to-the-same-or-another-tenant): restore an installer into another tenant | | Yes | Yes |
| Manual backups | Yes | Yes | Yes |
| Weekly scheduled backups | Yes | Yes | Yes |
| Daily scheduled backups | | Yes | Yes |
| [Backup Reader](/backups/backup-reader/): scheduled backups that keep running when sign-in frequency ends your session | | Yes | Yes |
| [Cloud backups](/backups/cloud/): scheduled backups that run in your own Azure Automation account | | Yes | Yes |
| Backups encrypted on this device | Yes | Yes | Yes |
| Backups in your own Azure storage account | | Yes | Yes |
| [Azure settings sync](/getting-started/multiple-admins/#sync-backup-choices-between-computers) across desktop profiles | | Yes | Yes |
| [Shared Windows service](/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer) with a trusted operator group or [individual roles](/getting-started/service-roles/) | | Yes | Yes |
| Send or retry [secondary copies](/settings/#secondary-copies) from desktop backups | | Yes | Yes |
| Recover existing secondary copies | Yes | Yes | Yes |
| Backup history | Up to 30 days | 7 days to 365 days, or forever | 7 days to 365 days, or forever |
| Compare backups and detect drift | Yes | Yes | Yes |
| [Local MCP](/mcp/) | | Yes | Yes |
| Restore one item as a copy | Yes | Yes | Yes |
| Restore several items at once | | Yes | Yes |
| Replace items in place | | Yes | Yes |
| Restore assignments | | Yes | Yes |
| [Directory restore](/restore/identity/#groups) (Entra ID groups) | | Yes | Yes |
| One click revert of drifted policies | | Yes | Yes |
| [Recovery drill](/restore/recovery-drill/): timed restore of unassigned copies, a check against the backup and a PDF log | | Yes, in the same tenant | Yes, in the same or another tenant |
| Record operations and open recent backups | Yes | Yes | Yes |
| [Audit trail](/audit-log/) with search, evidence exports and manual cleanup | No | Existing grants | Yes |
| [Intune audit archive](/audit-log/#archived-intune-audit-events) | No | Existing grants | Yes |
| OpenIntuneBaseline: New Deployment, Existing Deployment comparison and Policy Validation for Windows, macOS, Windows 365 and BYOD | Yes | Yes | Yes |
| OpenIntuneBaseline: deploy new policies, with undo | Yes | Yes | Yes |
| OpenIntuneBaseline: review and apply policy updates and **Fix drift** | | Yes | Yes |
| OpenIntuneBaseline: **Customize** your own baseline under My baselines | | Yes | Yes |
| Existing free framework comparisons and PDF, CSV and JSON exports, including ISO 27001 and SOC 2 | Yes | Yes | Yes |
| Individual [NIS2 and DORA technical assessments](/governance/#nis2-and-dora) and exports | No | Yes | Yes |
| Administrator-imported Microsoft, STIG and Custom comparisons | Yes | Yes | Yes |
| [CIS Benchmarks](/baselines/cis-benchmarks/) assessment at all available Levels, evidence, manual steps and re-check | | Yes | Yes |
| CIS reports, exports, history, trends, follow-up and exceptions | | Yes | Yes |
| CIS fixes, bulk fixes, assignments and automatic re-checks | | Existing terms only | Yes |
| CIS portfolio | | | Yes |
| Read saved CIS results and roll back applied changes | Yes | Yes | Yes |
| Dashboard baseline scores | | Yes | Yes |
| Policy conflict and hygiene explorer | | Yes | Yes |
| Baseline upgrades that keep your customizations | | Yes | Yes |
| Dev to Prod settings promotion | | Yes | Yes |
| [Copy to Tenants](/copy-to-tenants/): copy settings to other tenants | | Yes, one target per run | Yes |
| [Restore a backup into another tenant](/restore/cross-tenant/) as unassigned copies | | Into the other tenant of your Pro license | Into any number of tenants |
| Scheduled health review and notifications | | Yes | Yes |
| [Live Intune and Entra ID documentation](/tenant-documentation/) as PDF or Word | Yes | Yes | Yes |
| Document branding, [backup comparison reports](/reports/#compare-two-captures) and [scheduled local reports](/reports/#schedule-local-reports) | No | Yes | Yes |
| [Reports → Period evidence](/reports/#period-evidence) with a separate ZIP per tenant | No | No | Yes |
| [Change reports](/reports/): what changed and who changed it, as PDF, Markdown or JSON, and by email after every scheduled backup | | Yes | Yes |
| Organization baseline customizations | | Yes | Yes |
| Custom baselines from OpenIntuneBaseline or a tenant snapshot | | Yes | Yes |
| Full white-label PDF reports | | Yes | Yes |
| Reusable golden standards for customers | | | Yes |
| Portfolio views across customer tenants | | | Yes |
| [Settings import and export](/settings/#import-and-export), and setting up another admin from a file | Yes | Yes | Yes |
| Share the license with other admins in your tenant | | Yes, on by default | Yes, off by default |
| **Check all** for drift across tenants (the [All tenants overview](/tenants/#the-all-tenants-overview) itself appears on any plan once two tenants are connected) | | | Yes |
| Actions across several tenants: **Backup Selected**, **Copy to other tenants instead** when restoring, **Also deploy to** in OpenIntuneBaseline | | | Yes |

:::note
Community includes New Deployment, Existing Deployment comparison, Policy Validation and deployment of new policies for every OpenIntuneBaseline platform, and the existing free framework comparisons and exports, including NIST CSF, ISO 27001 and SOC 2. See [existing Pro terms](#existing-pro-and-msp-subscriptions) for audit access and CIS fixes. Without audit trail access, **Recent activity** shows up to five recent backups. Community shows a CIS Benchmarks preview and a sample report. Benchmark content and assessments require Pro or Enterprise. CIS Controls is not available yet on any plan.
:::

TenuVault enforces these limits in the app itself, not just in the interface. When you try a feature your plan does not include, the app shows which plan includes it, for example: "Replacing items in place: included in TenuVault Pro and Enterprise. Upgrade on the License page." Features that need a higher plan are marked with a plan badge in the app. The badges in the sidebar follow the plan of the selected tenant once you are signed in to it. With no tenant selected, or a selected tenant you are not signed in to, they follow the license key on this computer, or Community without one. While a plan is still being checked, for example right after you sign in, no badge shows.

Actions across several tenants need the Enterprise plan on every tenant they touch.

## What Pro adds

Pro covers two tenants and includes daily scheduled backups, the optional [Backup Reader](/backups/backup-reader/) for scheduled backups under strict Conditional Access, custom backup history, your own Azure storage, restoring several items at once, replacing items in place, restoring assignments, directory restore for Entra ID groups, reverting drifted policies and [recovery drills](/restore/recovery-drill/) in the same tenant. It also includes dashboard baseline scores, the policy conflict and hygiene explorer, baseline upgrades that keep your customizations, Dev to Prod settings promotion, [Copy to Tenants](/copy-to-tenants/) for one target per run, scheduled health reviews, organization customizations, custom baselines and full white-label PDF reports with your logo and colors. For Dev to Prod and single-target Copy to Tenants, both tenants in the run need Pro, a Pro trial or Enterprise. Pro also restores a backup into the other tenant of the same license, as unassigned copies: both tenants are licensed by the same key, or both run a Pro trial on this computer. See [Restore to another tenant](/restore/cross-tenant/). It includes [CIS Benchmarks](/baselines/cis-benchmarks/): all available Levels, reports, trends, follow-up and exceptions. Community keeps its existing backup, restore, drift, OpenIntuneBaseline and free framework features.

## How tenants are counted

* **Community** covers the first tenant you use on a machine without a license. If you remove that tenant from TenuVault, the free plan is available for another tenant.
* **Pro and Enterprise** count tenants across every machine that uses the same license key. A tenant counts from the first time it is activated, and removing it from TenuVault frees its place on the license.
* **Installations:** each tenant can be active on up to 5 installations of TenuVault at the same time. Deactivate an installation you no longer use to free its place.
* **More than two tenants:** Pro covers exactly two tenants, and you cannot add tenants to it. From the third tenant you need Enterprise. A new Enterprise subscription covers up to three tenants. You can add tenants for EUR 500 each per year. See [More than two tenants](/licensing/manage/#more-than-two-tenants).

If you lower the number of tenants on an Enterprise subscription, the tenants that were activated first stay licensed.

## If a license ends

When a subscription ends or a license is revoked, the licensing service refuses the next check. An affected tenant can continue on Community if the free plan is available on that machine. When several connected tenants lack coverage and no Community tenant has been chosen, backups pause until the admin chooses which tenant continues on the free plan. You can decide later or add a license instead. Your backups are kept.

On Community, automatic cleanup keeps at most 30 days of backups, plus the [monthly and yearly copies](/backups/storage/#monthly-and-yearly-copies) you already set. The next complete backup can remove older ones. Before a plan ends, [download](/backups/storage/#export-a-backup-as-a-zip-file) any older backup you need.

### Read backups without a license

A connected tenant whose license ended and that Community does not cover becomes read-only. In **Backup & Restore** you can still browse its existing backups, compare them and download them. This works for backups on this computer and, when you are signed in with access to the storage account, for backups in Azure. New backups, restores, recovery drills and exporting Autopilot devices as CSV need a license.

Keep the tenant connected in TenuVault. A tenant you remove cannot be added again without a license while Community covers another tenant.

If the licensing service is only unreachable, nothing changes: active tenants keep their plan offline for up to 14 days after their last successful check.

## Organization licenses

A license key holder can share the license with the other admins of a tenant. Those admins then need no key: when they sign in to the tenant through the same app registration, TenuVault licenses them automatically and the **License** page shows **Active through your organization**. The key never reaches their machines.

See [Activate and manage your license](/licensing/manage/) for how to turn sharing on or off.

## Related pages

* [Activate and manage your license](/licensing/manage/)
* [Start TenuVault for the first time](/getting-started/first-launch/)
* [Network connections and data flows](/security/data-flows/)

## When paid coverage ends

A saved daily schedule runs weekly on Community at its saved time. The weekday comes from the first slot after coverage ended. The daily schedule stays saved and resumes daily when Pro returns. You can pause and resume the saved schedule on Community. Editing the time on Community saves a weekly schedule, which stays weekly when Pro returns. Creating a daily schedule or changing a weekly schedule to daily needs Pro. TenuVault checks for renewed coverage in the background, including while the app is in the tray.

Azure storage schedules pause with **Paused: Azure storage needs Pro**. Choose **Switch to weekly local backups** and confirm to save future backups on this computer. Your saved schedule stays unchanged. If backups were missed while paused, the most recent due slot is caught up under the normal retry rules. Missed weeks are not queued as separate backups. The Azure account settings are kept on this computer across restarts. Choose **Switch back to saved Azure storage**, or select the saved account in **Change storage**, to list or restore existing Azure backups. On Community, new backups pause again while Azure is selected. With Pro, Azure backups resume. Community cannot set up a new Azure account. Tenant profile edits stay on this computer while Azure storage needs Pro.

An operating system notification announces the weekly fallback or a paused Azure schedule once. A pending Community choice also sends a notification asking you to open TenuVault and choose a tenant to resume backups.

Desktop alerts, scheduled health reviews and automatic change reports pause on Community. Their pages say **Paused on Community** and link to License. Their configuration stays saved. An existing watcher keeps running in your Azure account until you pause it. Choose **Pause watcher** on the Azure watcher card in Alerts to stop its sends for free. Resuming or updating the watcher requires Pro or Enterprise.

After coverage is known to have ended, if more than one connected tenant lacks coverage and Community has no tenant yet, choose which tenant continues on Community. Backups pause while the choice is pending. Tenants whose coverage cannot be checked are shown but cannot be chosen yet. Use **Retry** in the picker to check them again.

The Community choice is final. Backups of the other tenants are kept and stay [readable](#read-backups-without-a-license). Add a license to use those tenants again. Fresh installations without coverage history still assign Community to the first tenant used.

You can close the picker with **Decide later** without choosing. A notice and **Choose tenant** buttons let you return during the same session. The picker opens again after restarting the app. **Add a license instead** opens License so you can buy Pro or enter a key.

### More time and purchasing help

Trial notices offer Buy Pro, a self-service extension when available, and a way to contact us.
Use **Extend trial** in a notice or on the License page. The button shows the extension length
reported by the licensing service. Before the extension window, the notice shows when it opens
when the service supplies that date. You can extend once; after extending, the new end date appears.

See [Buy a plan](#buy-a-plan) for yearly Pro and Enterprise quotes. For help or an invoice, write to [support@tenuvault.com](mailto:support@tenuvault.com). The link does not send tenant or account details.

While TenuVault runs in the tray, a system notification reminds you when a tenant trial has
one day left and when it ends. Clicking opens the License page. Each notice appears at most once
per trial end date, including across restarts. Extending re-arms the reminder for the new date.
Paid tenants and tenants covered by an organization license do not receive these notices.
