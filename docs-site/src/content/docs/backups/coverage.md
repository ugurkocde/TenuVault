---
title: "What gets backed up"
description: Backup coverage and exclusions for Entra ID and Intune.
faq:
  - question: "Which Intune objects does TenuVault back up?"
    answer: "Of the 65 Intune types in TenuVault 0.7, 41 are fully restorable, 11 are partly covered and 13 are record only. Coverage spans eleven areas. To opt in to the four Windows 365 types or Cloud PKI authority records, you need TenuVault 0.7 or later. The other areas are device configuration, compliance, endpoint security, scripts and remediations, Windows updates, apps, app protection and configuration, enrollment, and tenant administration. Each object is saved as it is in Microsoft Graph (beta for Intune, v1.0 or beta as declared for Entra), with its settings and, where Intune has them, its assignments. Directory snapshots retain only the documented property allowlists."
  - question: "Does TenuVault back up app installer files?"
    answer: "Configuration backups save app details, assignments, categories, and dependency and supersedence links, not installers. The separate, free App Backup Windows preview retrieves supported Win32 installer content on an enrolled Windows PC. A captured installer can be restored as a new, unassigned app in the same tenant on every plan, or in another connected tenant with Pro or Enterprise for that tenant."
  - question: "Are the groups that assignments target backed up?"
    answer: "Assignments are saved as references to groups. With group read access, the backup also saves a snapshot of each group that an assignment targets, so restore can remap or recreate a deleted group. The full group inventory, with settings and members as IDs, is backed up only when the opt-in Groups area of Entra ID is turned on."
  - question: "Are Windows update rings included?"
    answer: "Yes. Update rings are device configuration profiles, so they are backed up with Device configuration."
  - question: "Why are some types missing from a backup?"
    answer: "TenuVault skips types it is denied access to, for example when the app registration lacks a permission or its admin consent, or when your Intune role excludes the type. A scheduled backup made by the optional Backup Reader also leaves out device categories and device clean-up rules unless the reader has the optional device inventory permission. The backup log and Backup Details say which types were skipped."
---

With all services and opt-in areas enabled, TenuVault 0.7 covers 78 types. Of these, 43 are fully restorable, 15 are partly covered and 20 are record only.

| Service | Total | Backed up and restorable | Partly | Record only |
| --- | ---: | ---: | ---: | ---: |
| [Intune](/backups/intune/) | 65 | 41 | 11 | 13 |
| [Entra ID](/backups/entra/) | 13 | 2 | 4 | 7 |
| Total | 78 | 43 | 15 | 20 |

* **Backed up and restorable** means TenuVault saves settings and any supported assignments, compares them for drift and can restore them.
* **Partly** means TenuVault backs up and compares the type but cannot read or restore every part.
* **Record only** means TenuVault saves a record for drift comparison and never writes it back.

The 11 partly covered Intune types are device configuration profiles, settings catalog and endpoint security policies, Windows feature update profiles, apps, Windows Information Protection (MDM), Windows 365 alert rules, Autopilot devices, Apple automated device enrollment, Remote Help settings, built-in role assignments and derived credential settings.

Windows 365 restore has [additional limits](/restore/limitations/#windows-365).

The four partly covered Entra ID types are [Conditional Access policies](/backups/conditional-access/), groups, MDM enrollment policies and MAM enrollment policies. Microsoft-managed policies are saved only for drift comparison. Only eligible cloud security groups can be restored. For both enrollment policies, TenuVault restores only the user scope in place. Service URLs and the device registration setting stay unchanged.

Stable version 0.6.6 covers 69 types. Of the 56 Intune types, 37 are fully restorable, 8 are partly covered and 11 are record only. Of the 13 Entra ID types, 2 are fully restorable, 2 are partly covered and 9 are record only.

Version 0.7 adds four Windows 365 types, Cloud PKI authorities, two Microsoft Tunnel types, Remote Help settings and Windows data processor settings. It also adds in-place restore of Apple automated device enrollment profiles and the MDM and MAM user scopes.

To look up an Intune admin center feature by its own name, such as antivirus, Windows LAPS or the Enrollment Status Page, see [Intune admin center coverage](/backups/admin-center-coverage/). The same table is in the app under **Backup & Restore** > **What's covered**. That table rates individual features, so its status can differ from the type counts here. Open **Settings > Services and permissions** to see which types your tenant can read. In **Backup & Restore**, use **Custom** to choose types within the enabled services.

<figure class="docs-screenshot" data-focus="10.3 52 22 2.9">
  <a href="/images/screenshots/backup-custom-types.webp" aria-label="Open full-size screenshot of the custom backup picker">
    <img src="/images/screenshots/backup-custom-types.webp" alt="Compliance scripts is the only selected type in the expanded Intune compliance area. The last backup held five scripts." width="1632" height="2313" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose Custom and expand an area to select individual types. In this example the backup will include only compliance scripts.</figcaption>
</figure>

## Read the coverage count

**Sign-in results** and **Tenants** show how many of the selected types your sign-in can back up, for each service. The sign-in count uses verified permissions and, on **Tenants**, recent backup outcomes for your current sign-in. A backup may still find a role refusal or a service that needs a license. Types that require a Backup Reader are tracked separately in **Settings > Services and permissions**.

**Backup Details** counts the selected types that were read in full in that backup, including permission skips in the total selected. **Run status** shows **Finished** when the run ended with incomplete coverage and **Complete** when full coverage is recorded. An empty list or an unset configuration counts as read. A partial read can still show how many policies were saved. **Not included** means the backup scope left the type out. **Unknown** means the read or coverage could not be confirmed. Expand **Coverage details** to see the affected types and any known reason.

## Intune audit events

With [audit trail access](/audit-log/#plan-requirements), each desktop or cloud configuration backup that includes Intune also saves an [Intune audit archive](/audit-log/#archived-intune-audit-events) when Microsoft Graph returns the events. For cloud backups, [turn archiving on in the setup](/backups/cloud/#archive-the-intune-audit-log) first. Backups made by the [shared Windows service](/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer) do not include it. The configured backup scope applies to policies and inventory. The audit archive covers tenant-wide events within its recorded window and can be exported from **Backup Details**. The Backup Reader and cloud managed identity already use the application permission required to read these events, `DeviceManagementApps.Read.All`.

## How to read the tables

* **Assignments**: whether the backup holds the object's assignments (the groups and filters it targets). Restoring assignments is a separate choice. See [Restore modes and assignments](/restore/modes/).
* **Everything except apps**: every type is included in this choice except **Apps**. **Everything** includes every supported type of the services and opt-in areas that are on.
* Built-in objects that Intune creates itself are skipped. The backup log reports how many were skipped.

## Entra ID

The two automatic enrollment policy types support [in-place restore of MDM and MAM user scopes](/restore/identity/#automatic-enrollment). A signed-in admin needs an extra delegated permission. See [Entra ID coverage](/backups/entra/#coverage) for configuration and [opt-in directory inventories](/backups/entra/#opt-in-directory-inventories).

### Conditional Access

Off by default. In **Settings** > **Services and permissions**, choose the tenant and turn on **Conditional Access** in the row below **Entra ID**. **Everything** does not include these types while Conditional Access is off. See [Conditional Access backups](/backups/conditional-access/).

| Type | Assignments | Notes |
| --- | --- | --- |
| Conditional Access policies | No | Who a policy covers is part of its settings. Microsoft-managed policies are backed up for drift detection only. |
| Named locations | No | |
| Authentication strengths | No | Built-in authentication strengths are skipped |

## Intune

### Cloud PKI

In TenuVault 0.7 or later, turn on **Include Cloud PKI in backups** under **Settings > Services and permissions > Intune**. This area is off by default. It requires `DeviceManagementCloudCA.Read.All` or its write equivalent.

| Type | Assignments | Notes |
| --- | --- | --- |
| Cloud PKI certification authorities | No | A record of authority settings, status and validity dates for comparison. Backups exclude signing requests, leaf certificates and versions. Desktop backups [warn about expiry](/notifications/) only for authorities with an active or expired status. |

### Windows 365

Turn on **Include Windows 365 in backups** under **Settings > Services and permissions > Intune**. Windows 365 is off by default and requires TenuVault 0.7 or later. Backups need the optional `CloudPC.Read.All` permission or its write equivalent. If the area cannot be read, **Backup Details** explains whether the backup encountered an access problem or Windows 365 appears unavailable. Alert rule notification channels can contain recipient email addresses.

| Type | Assignments | Notes |
| --- | --- | --- |
| Provisioning policies | Yes | Tenant-bound references must exist in the target tenant. |
| User settings | Yes | Disaster recovery can reference a tenant-specific network connection. |
| Alert rules | No | Backed up with a signed-in admin. System and custom rules are restored only in place. Deleted custom rules cannot be recreated from a backup or copied to another tenant. |
| Azure network connections | No | Inventory for reference. The domain join password is write-only. |

### Device configuration

| Type | Assignments | Notes |
| --- | --- | --- |
| Device configuration profiles | Yes | Including custom profiles with OMA-URI settings. Windows update rings are device configuration profiles, so they are included here. Encrypted OMA-URI values are read in plain text and stored in the backup file: encrypted in backups on this device, and readable JSON in Azure backups to everyone with read access to the storage account (see [Secret OMA-URI values](/security/encryption/#secret-oma-uri-values)). The read-only [Backup Reader](/backups/backup-reader/) and [cloud backups](/backups/cloud/) read them too, because Microsoft documents `DeviceManagementConfiguration.Read.All` as enough. If Microsoft refuses such a read, the value stays masked (`****`) and the profile cannot be restored from that backup. |
| Settings catalog and endpoint security policies | Yes | With all settings, including settings catalog based endpoint security policies |
| Administrative templates | Yes | With every configured setting and its values |
| Imported ADMX files | No | File name, namespace, revision, languages and status of every imported ADMX file, for reference. Microsoft Graph does not return the file content, so the files cannot be restored. |
| Reusable settings | No | The reusable setting itself |
| BIOS configurations | Yes | |

### Compliance

| Type | Assignments | Notes |
| --- | --- | --- |
| Compliance policies | Yes | With their actions for noncompliance |
| Settings catalog compliance policies | Yes | With settings and actions for noncompliance |
| Compliance scripts | Yes | |
| Compliance policy settings | No | The tenant-wide settings under **Endpoint security** > **Device compliance** > **Compliance policy settings**: **Mark devices with no compliance policy assigned as** and **Compliance status validity period (days)**, plus the switches for scheduled actions for noncompliance and enhanced jailbreak detection. One per tenant. Restore replaces them in place; they cannot be copied. See [Compliance policy settings](/restore/modes/#compliance-policy-settings). |

Microsoft Graph returns the compliance policy settings together with unrelated tenant features, such as log collection, Autopilot diagnostics, Android device administrator enrollment and derived credentials. Those other features are not part of the backup.

### Endpoint security

| Type | Assignments | Notes |
| --- | --- | --- |
| Security baselines and template profiles | Yes | Template-based profiles with their settings. Settings catalog based endpoint security policies are under **Device configuration**. |

### Scripts and remediations

| Type | Assignments | Notes |
| --- | --- | --- |
| Windows PowerShell scripts | Yes | |
| macOS shell scripts | Yes | |
| macOS custom attributes | Yes | |
| Remediations | Yes | Remediations provided by Microsoft are skipped |

### Windows updates

| Type | Assignments | Notes |
| --- | --- | --- |
| Feature update profiles | Yes | |
| Expedited quality update profiles | Yes | |
| Hotpatch quality update policies | Yes | |
| Driver update profiles | Yes | |

Update rings are device configuration profiles and are backed up with **Device configuration**.

### Apps

| Type | Assignments | Notes |
| --- | --- | --- |
| App categories | No | Built-in categories are skipped |
| Apps | Yes | App details, assignments, categories, and dependency and supersedence links. Installer files are never downloaded. Left out of **Everything except apps**. |
| iOS app provisioning profiles | Yes | The uploaded provisioning profile file and its expiration date. A provisioning profile holds no private key. Restore review and desktop backup alerts warn when the profile has expired or expires within 30 days. |
| Windows S mode supplemental policies | Yes | Backed up and compared; restore is not available. The specific Intune Forbidden response is recorded as not set up unless the token is known to lack the read permission. |
| Policy sets | Yes | Includes the policies and apps in each set and the set's assignments. Signed-in backups need `DeviceManagementConfiguration.Read.All` or `DeviceManagementConfiguration.ReadWrite.All`. If neither is granted, **Backup Details** shows **Not read** and names the required permission. With the app-only [Backup Reader](/backups/backup-reader/#permissions), missing the `DeviceManagementConfiguration.Read.All` role fails the scheduled backup's credential check before any policies are read. The failure reports “The Backup Reader is missing permissions or their admin consent” and names the role. |

Apps are the slowest type to include in a configuration backup. This backup does not download installer files, so its metadata alone cannot recreate Win32 and line-of-business apps; store, web and Microsoft 365 apps can be recreated. Use [App Backup](/apps/app-backup/) separately to capture and restore supported Win32 installers. See [What cannot be restored](/restore/limitations/).

### App protection and configuration

| Type | Assignments | Notes |
| --- | --- | --- |
| App configuration policies for managed devices | Yes | |
| App configuration policies for managed apps | Yes | With the apps they target |
| iOS app protection policies | Yes | With the apps they target |
| Android app protection policies | Yes | With the apps they target |
| Windows app protection policies | Yes | With the apps they target |
| Windows Information Protection policies for enrolled devices | Yes | Microsoft is retiring Windows Information Protection. Policies that use AppLocker files are backed up for reference only, because Microsoft Graph returns the names and hashes of those files but not their content. |

### Enrollment

| Type | Assignments | Notes |
| --- | --- | --- |
| Enrollment configurations | Yes | Including the tenant defaults, with their priority order |
| Windows Autopilot deployment profiles | Yes | |
| Windows Autopilot devices | No | Serial number, manufacturer, model, group tag, purchase order, assigned user and device name of every registered device. Hardware hashes are not included: Microsoft Graph does not return them. See [Windows Autopilot devices](#windows-autopilot-devices). |
| Corporate device identifiers | No | IMEI, serial number, and manufacturer, model and serial number identifiers with their description. A deleted identifier is imported again on restore. Counted as items, not policies. |
| Apple user enrollment profiles | Yes | |
| Apple automated device enrollment profiles (iOS/iPadOS and macOS) | No | [Restore profiles in place](/restore/intune/#apple-automated-device-enrollment) under an existing token in the same tenant. |
| Apple automated device enrollment tokens | No | Token details are kept for reference. Upload the token in Intune if it is missing. |
| Android Enterprise enrollment profiles | No | The profile settings. A restored profile gets a new enrollment token that is valid for 90 days. |
| Device categories | No | In a scheduled backup made by the [Backup Reader](/backups/backup-reader/), only with its optional device inventory permission; otherwise left out |
| Terms and conditions | Yes | |

#### Windows Autopilot devices

A backup records each device registered in Windows Autopilot, one file per device, named by its serial number. It keeps what identifies the device and what admins set on it: serial number, manufacturer, model, group tag, purchase order, assigned user and its friendly name, and device name. It leaves out what changes on its own, such as the last contact time, the enrollment state, the profile status and the Intune and Entra device IDs, so a device shows as changed only when someone changes it. The product key and the Surface Hub device account password are never stored.

The backup does not include the hardware hash. Microsoft Graph returns a device's hash only while it is being imported, never once the device is registered, so no backup tool can read it. Keep the files you imported devices with, or get the hashes again from the device or from your OEM or reseller.

What you can do with the device records:

* **See what changed.** A changed group tag or user shows in **View Changes** and in drift detection, per device.
* **Restore group tags and users.** On a device that is still registered, restore puts the group tag, the assigned user and its friendly name, and the device name back. A device that was deleted and imported again is found by its serial number. Restore never registers a device and never copies one to another tenant. See [Restore limitations](/restore/limitations/).
* **Export them as CSV.** In **Backup Details**, open **Enrollment** and select **Export CSV** next to **Windows Autopilot devices**. The file lists serial number, manufacturer, model, group tag, purchase order, assigned user, user friendly name and device name, so you can match group tags to your hash files by serial number before you import devices again.

Devices are counted as items of the backup, not as policies, and hygiene checks and alert suggestions leave them out. Large tenants are supported: a backup reads the device list page by page, without one request per device.

### Tenant administration

| Type | Assignments | Notes |
| --- | --- | --- |
| Microsoft Tunnel configurations | No | Replacing a configuration changes live VPN connections. |
| Microsoft Tunnel sites | No | Restore the configuration first. Servers register through their own agents and are excluded. Install or register them again after recreating a site. |
| Remote Help settings | No | In-place restore follows Microsoft’s documentation and has not been confirmed in a tenant. |
| Windows data processor settings | No | A record only. An administrator must personally confirm the Windows license and consent to data processing. |
| Assignment filters | No | |
| Scope tags | Yes | Built-in scope tags are skipped |
| Intune roles | Yes | Custom roles with their role assignments, including members and scopes. Desktop and cloud backups read each assignment separately. If an assignment cannot be read, the role is left out and coverage for Intune roles is incomplete. Built-in roles are under **Built-in Intune roles**. |
| Built-in Intune roles | Yes | The assignments of every built-in role (members, scope groups and scope tags), without the role's permissions, which Microsoft maintains. Restore recreates missing assignments. Assignments added since the backup are kept. Restoring an existing assignment puts its backed-up members, scope groups and scope tags back, which can remove members added to that assignment since the backup. An assignment created since the backup with the same name as a backed-up one is left as it is. |
| Compliance notification templates | No | With their messages in every language |
| Company Portal branding | Yes | With the logos and images |
| Device clean-up rules | No | In a scheduled backup made by the [Backup Reader](/backups/backup-reader/), only with its optional device inventory permission; otherwise left out |
| Derived credential settings | No | The derived credential issuer, help URL and notification type. Intune allows one per tenant and does not let it be changed, so it can only be restored into a tenant that has none. |
| Apple MDM push certificate | No | A record only: the Apple ID (the email address of the Apple account that created it, which renewing it needs), topic, serial number and expiry date. The certificate is not stored. Restore never writes it; renew or upload it in Intune with the same Apple ID. An alert warns 30 days and 7 days before it expires and when it has expired (see [Notifications](/notifications/)). |
| Apple VPP tokens | No | A record only: name, organization, Apple ID (an email address), account type, location and expiry date. The token is not stored. Alerts warn before each token expires. |
| Certificate connectors | No | A record only: name, server and enrollment date. |
| Mobile Threat Defense connectors | No | A record only: the platforms and compliance settings of each connector, including Microsoft Defender for Endpoint. Heartbeat and partner state are left out because they change on their own. |
| Device management partners | No | A record only, for partners that were set up. |
| Compliance partners | No | A record only, for partners that were set up. |
| Remote assistance partners | No | A record only, for partners that were onboarded, such as TeamViewer. |
| Managed Google Play | No | A record only, when the tenant is connected: binding status, the account owner (the user principal name of the admin who connected it, and the organization) and enrollment settings. Enrollment company codes are not stored, because they hold enrollment tokens. |
| Multi admin approval policies | No | Restoring them always needs a second administrator's approval. In a tenant that has no access policy yet, the restore marks them **Approval required**; send them from **Waiting for approval** with a justification. See [Multi Admin Approval and TenuVault](/restore/multi-admin-approval/). |

Entra ID configuration stores people by ID, excluding subject descriptions and returned personal profiles. Configured notification recipient email addresses remain stored as policy settings. Runtime state, including workflow next-run times, is excluded so it does not appear as configuration drift. See the [per-type Entra ID table](/backups/entra/) for stored data and exclusions.

## What is not backed up

* **App installer files in configuration backups.** These backups save app details only. Capture supported Win32 installers separately with [App Backup](/apps/app-backup/).
* **Built-in objects Intune recreates itself:** remediations provided by Microsoft, built-in app categories, built-in scope tags and the permissions of built-in Intune roles. The assignments of built-in roles are backed up.
* **The content of imported ADMX files.** File details are kept for reference.
* **The Apple automated device enrollment token.** Restore leaves the token untouched. Upload it in Intune before restoring its profiles.
* **Android Enterprise enrollment tokens.** A restored profile gets a new token.
* **The full inventory of groups that assignments target**, unless the opt-in Groups area of Entra ID is on. Assignments are saved as references to groups, plus a snapshot of each referenced group when group read access is available. See [Entra ID backups](/backups/entra/#groups-assigned-in-intune).
* **Other tenant-wide Intune settings** that Microsoft Graph returns with the compliance policy settings, such as log collection, Autopilot diagnostics, Android device administrator enrollment and derived credentials.
* **Windows Autopilot hardware hashes.** Microsoft Graph does not return them once a device is registered.
* **Intune enrolled-device inventory.** The Entra ID **Devices** area can back up a separate Entra directory device inventory.
* **Types you leave out** with **Everything except apps** or **Custom**.
* **Types TenuVault is denied access to.** The app registration may lack the permission, for example when it was created with an older version of the setup script, or the permission may not have admin consent. Your role for that service can also exclude a type. The backup skips those types and says so in the log and in **Backup Details**. Open the app registration in Microsoft Entra, go to **API permissions** and select **Grant admin consent for &lt;your tenant&gt;**, or run the setup script again. Then sign out of the tenant in TenuVault and sign in again. If every permission already shows **Granted**, check that your role for that service covers these policies. See [Create the app registration](/getting-started/app-registration/#3-add-the-delegated-permissions).

Some backed-up items cannot be restored in full, for example apps that need an installer. See [What cannot be restored](/restore/limitations/).

## Related pages

* [Intune backup](https://www.tenuvault.com/intune-backup): coverage and plans, on the product site
* [Your own Intune export script or a backup app](https://www.tenuvault.com/compare/intune-export-script-vs-backup-app): what a Graph script has to read and restore, on the product site

## Directory inventories

The opt-in Entra ID Groups and Devices areas include group and device inventory. These objects are counted separately from policies.
