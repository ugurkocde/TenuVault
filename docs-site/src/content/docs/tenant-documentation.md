---
title: Tenant documentation
description: Create a PDF or editable Word document from live Microsoft Intune and Microsoft Entra ID configurations in TenuVault Desktop.
---

Use **Oversight → Documentation** in the Desktop sidebar to document the current configuration of a connected tenant. Desktop reads Microsoft Graph without changing the tenant. You can start before your first backup. This page neither reads nor creates backups.

Community, Pro and Enterprise include PDF and Word exports for every tenant covered by your plan. Community covers one tenant. On Pro and Enterprise, both formats use your [branding settings](/settings/#pdf-branding).

## Create a PDF or Word document

1. Select the tenant in the tenant switcher and open **Oversight → Documentation**.
2. Choose **Microsoft Intune**, **Microsoft Entra ID** or both. Select **Load configurations**. The progress screen shows the active section and the number of sections read for each product. During longer Intune reads, it also counts configurations in the current section. Select **Cancel** to stop. If a refresh or export has already finished, Desktop shows the new list or saved file.
3. Review the collection time and warnings. All configurations start selected. Select or clear whole sections or individual configurations. To export a subset, search for a name, section or setting and choose **Select only results**.
4. Check the counts under **Your document**, including any selections outside the search results. Select **Create PDF** or **Create Word document** (.docx) and choose a destination in the system save dialog.
5. Follow the configuration count, elapsed time and current step as Desktop prepares, renders and saves the document. **Cancel** stops an export before publication and keeps your selection. If the file has already been saved, Desktop shows the saved file actions.
6. Select **Open document** to launch your default PDF or Word app. Desktop checks the saved file before handing it to the app. You can cancel during that check. If the viewer takes a while to start or fails to open, choose **Show in folder** to find the file and open it with another app.

<figure class="docs-screenshot" data-focus="75.3 38.4 21.8 11.8">
  <a href="/images/screenshots/documentation-picker.webp" aria-label="Open full-size screenshot of the document export options">
    <img src="/images/screenshots/documentation-picker.webp" alt="The Documentation picker with two Intune settings expanded and a summary of four Intune and three Entra ID configurations" width="2800" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the counts under Your document before choosing Create PDF or Create Word document. All seven example configurations are selected.</figcaption>
</figure>

## Export only matching configurations

Search checks the loaded collection on this device. It matches product and section names, configuration names, and supported setting labels and values. For example, search for `Allow Archive Scanning` to find policies that configure that setting even when the policy name says nothing about scanning. Setting labels may be in English. **Matches a setting** identifies these results without displaying setting values. The search skips withheld settings, script contents and assignment targets.

Searching preserves your selection. **Select only results** replaces it with every match, including rows beyond **Show more**. **Add results to selection** keeps earlier choices so you can combine searches. Clearing the search shows the full list and keeps your choices. Desktop disables export while a search is pending or when none of the current results are selected.

Each selected configuration includes all its supported settings and assignments, even if only one setting matched. Large PDFs use a compact list of settings and values. Word documents remain editable.

Desktop uses your selection from the loaded collection. It does not read the settings again when you save. The document shows separate collection and generation times.

**Refresh configurations** reads the tenant again and selects everything in the new list. **Change scope** clears the collection and returns to the product choices. If the list expires or the connection changes, load the configurations again and review your selection.

## Open or share the saved file

**Open document**, **Show in folder** and **Send document** apply to the latest file you saved from the current selection. Changing the selection or leaving the page clears these actions. If you move or edit the file, open it from its folder or create a fresh copy.

**Send document** opens the macOS share menu or a draft with the file attached in classic Outlook on Windows. Outlook may sync the draft to its default mailbox. Check the account and recipients before sending. If Desktop times out waiting for Outlook, check for a draft before trying again. If no draft appears, attach the file manually. If sharing is unavailable, Desktop selects the file in its folder so you can attach it yourself.

## Coverage and warnings

* **Microsoft Intune** includes Settings Catalog and endpoint security policies, device configuration, compliance, Windows updates, apps and app protection, enrollment, script settings, roles and assignments.
* **Microsoft Entra ID** includes Conditional Access, named locations, authentication strengths, authentication methods, guest invitation and default user permissions, directory roles, app registrations, enterprise applications, access reviews, privileged role schedules, domains and cross-tenant access settings. The enterprise application list omits default Microsoft services.

Conditional Access uses the Microsoft Graph beta endpoint to include controls such as token protection and continuous access evaluation. If role definitions are available, role targets include their names and IDs. Authentication strengths show allowed method combinations and the number of combination restrictions returned by Graph. The document omits individual restriction values, such as security key model identifiers.

Intune app protection policies include conditional launch actions, device compliance requirements, encryption and access limits where configured. Time limits use the durations returned by Graph. For example, `PT12H` means 12 hours and `P30D` means 30 days. Autopilot profiles show language, locale and setup options. Device name templates stay hidden.

The authentication methods policy shows the state of each method and counts of included and excluded targets. Reading that policy requires `Policy.Read.AuthenticationMethod` or another permission that grants access. Cross-tenant access includes inbound and outbound consent, collaboration and direct connect access, tenant restrictions and target counts. Counts refer to entries in the policy. For example, **1 · All users** means one entry covers every user. Individual target identifiers stay hidden in these summaries.

Coverage depends on the connection's [Microsoft Graph permissions](/security/permissions/) and the signed-in administrator's access. Some configurations show counts or IDs. **Complete** refers to the supported fields in a section. **Selected fields only** marks a summary, such as an app inventory or script settings. **Partial** means details are missing or unsupported. **Unavailable** means Desktop could not read the section. An empty result after a failed read does not establish that the tenant has no configurations in that section.

Expand a partial Intune section to see which configurations have omitted properties. The count beside a configuration and in its exported details covers top-level properties returned by Graph that contain settings Desktop could not show. This includes withheld OMA values in custom profiles and presentation values in administrative templates. It excludes metadata, empty values and fields the query did not request. Sensitive values stay hidden.

You can export available configurations despite gaps. Check access for any missing sections and refresh after correcting permissions. If the list is too large, load one product at a time. If the document is too large, export smaller selections separately.

## Protect the document

Desktop keeps only redacted configuration details in memory for export, for up to 30 minutes or until you leave the page. It omits script contents and withholds sensitive values. The saved file is unencrypted and can still contain tenant and group names, object IDs, policy settings and assignments. Choose a private destination and review the file before sharing it.

For historical changes, backup comparisons, scheduled reports or period evidence, open [Oversight → Reports](/reports/).
