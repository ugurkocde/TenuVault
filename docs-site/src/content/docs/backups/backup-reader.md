---
title: "Backup Reader for scheduled backups"
description: An optional read-only identity that keeps scheduled backups running when Conditional Access session controls end your sign-in.
---

TenuVault normally works only as you, the signed-in admin. When a Conditional Access policy ends your session at night, for example with sign-in frequency, scheduled backups stop until you sign in again. The **Backup Reader** is an optional, read-only identity that scheduled backups use instead, so they keep running. With [app sign-in](/getting-started/app-sign-in/), everything else that only reads uses it too.

Before you add it, check whether a policy change is simpler: see [Conditional Access and TenuVault](/security/conditional-access/). When the real problem is that no computer is reliably on at backup time, [cloud backups](/backups/cloud/) move the schedule into your own Azure Automation account instead: same read-only roles, no certificate to renew per computer, but Azure resources of its own to run.

## What it is

* A **separate app registration** in your tenant, "TenuVault Backup Reader", created by a setup script. Your existing TenuVault app registration does not change.
* A **certificate credential**. TenuVault creates the key pair on your computer. The private key stays in TenuVault's encrypted store (Windows DPAPI or the macOS Keychain) and is never shown or exported. Only the public certificate is uploaded. On Windows you can use [your own certificate](#use-your-own-windows-certificate) or a [managed identity](#use-a-managed-identity) instead.
* **Read-only application permissions** for Microsoft Graph, and for Azure Storage a role that can write backups but not delete them.
* Used **by scheduled backups**. Backups you start yourself and backups from the tray use your own sign-in, unless [app sign-in](/getting-started/app-sign-in/) is on. The backup before a change, restores, reverts and every other change always use your own sign-in, MFA and Conditional Access.

## What it can and cannot do

| | Backup Reader |
| --- | --- |
| Read Intune configuration | Yes, all of it in the tenant, including script contents. Intune role scope tags do not limit it. |
| Change Intune | No. TenuVault refuses a reader with any permission beyond the read lists below. When optional permissions change, the Backup Reader card names the change, lists the affected policies and asks you to verify again. |
| Write backups to Azure Storage | Yes, into the backup containers only. |
| Delete backups | No, provided it has only the **TenuVault Backup Writer** role (see [Permissions](#permissions)). That role has no delete permission, and if the reader overwrites a blob, blob versioning keeps the previous version for 30 days (`-VersionRetentionDays`), long enough to notice and recover it. A broader storage role assigned to the reader by hand would override this; the storage script warns about such roles and step 3 below includes the IAM check. |
| Read encrypted OMA-URI values in plain text | Yes. Microsoft documents `DeviceManagementConfiguration.Read.All` as enough to read them, so the certificate gives access to those secret values too. If Microsoft refuses the read, the scheduled backup stores the value masked (`****`) and marks the profile as not restorable from that backup. A manual backup with your sign-in captures it when Microsoft returns the value; if Microsoft refuses that read too, the manual backup fails for that profile. |
| Read device categories and device clean-up rules | Only with the optional device inventory permission (see below). Otherwise scheduled backups leave them out and manual backups include them. |
| Bypass licensing | No. Scheduled backups still need a license that covers the tenant. |

The **Backup Reader** card shows the services configured for the selected tenant.

After granting a new permission, verify the reader again. For a shared Windows schedule, open **Shared administration** and select **Verify with Microsoft** again. The service uses the new permission only after verification.

### Permissions

Microsoft Graph application permissions, read-only:

| Permission | Used for |
| --- | --- |
| `DeviceManagementConfiguration.Read.All` | Configuration profiles, Settings Catalog, endpoint security, compliance and update policies, assignment filters, policy sets. |
| `DeviceManagementApps.Read.All` | Apps, app configuration and app protection policies. |
| `DeviceManagementServiceConfig.Read.All` | Enrollment configurations, Autopilot and Apple enrollment profiles, Autopilot devices (serial numbers, group tags and assigned users), terms and conditions, branding. |
| `DeviceManagementScripts.Read.All` | PowerShell and shell scripts, custom attributes, remediations, compliance scripts. |
| `DeviceManagementRBAC.Read.All` | Intune roles, role assignments, scope tags, multi admin approval policies. |
| `DeviceManagementManagedDevices.Read.All` (optional) | Device categories and device clean-up rules. Off by default, because it also exposes the managed device inventory (device names, serial numbers, primary users). Add it with `-IncludeDeviceCategories`. |
| `CloudPC.Read.All` (optional) | Windows 365 provisioning policies, user settings and Azure network connections. Enable the Windows 365 area in **Services and permissions** and set up the reader with `-Areas Windows365`. |
| `DeviceManagementCloudCA.Read.All` (optional) | Cloud PKI authority records. Enable Cloud PKI in **Services and permissions** and set up the reader with `-Areas CloudPki`. |
| `Policy.Read.All` (optional) | Entra Conditional Access policies, named locations and authentication strengths, when the [Conditional Access service](/backups/conditional-access/) is on for the tenant. Off by default, because it reads every policy of the organization. Add it with `-IncludeConditionalAccess`. The reader never gets permission to change Conditional Access. |

Windows 365 backups require TenuVault 0.7 or later. Windows 365 alert rules require a signed-in admin and are included in manual backups when the Windows 365 area is enabled.

The script grants the required Intune permissions when you name no service. The reader needs them as long as the tenant backs up Intune. If the `DeviceManagementConfiguration.Read.All` role is missing, verification fails. A scheduled backup also fails its credential check before reading any policies if the role was removed after verification. When this is the only missing role, TenuVault reports “The Backup Reader is missing permissions or their admin consent: DeviceManagementConfiguration.Read.All. Run the setup script again or grant admin consent.”

#### Entra ID

For a tenant that backs up Entra ID, name the services with `-Services` when you run the setup script, for example `-Services Entra,Intune`. The reader then gets the read permissions of each service you name and no others. For a tenant without Intune, leave Intune out: its five permissions are then neither granted nor needed. The command on the **Backup Reader** card already names the services the tenant backs up.

**Entra ID**

<!-- permissions:entra:begin -->
| Area | Application permissions |
| --- | --- |
| Device settings | `Policy.Read.DeviceConfiguration` |
| Authentication | `Policy.Read.All`, `AuthenticationContext.Read.All` |
| Terms of use | `Agreement.Read.All` |
| Groups (only with `-Areas`) | `Group.Read.All`, `Directory.Read.All` |
| Devices (only with `-Areas`) | `Device.Read.All` |
<!-- permissions:entra:end -->

* Groups and Entra devices are read only when you add the area with `-Areas`, for example `-Areas Groups,UsersAndDevices`. Both hold personal data.
* The script refuses a list that is passed empty, such as `-Services @()`, before it signs in. Leave `-Services` out to get the Intune permissions, and leave `-Areas` out to read none of those areas.
* `-Permissions` names the reader's permissions one by one, in place of `-Services` and `-Areas`, for example `-Permissions Policy.Read.All,Domain.Read.All`. It is for an existing reader whose permissions are not exactly those of whole services and areas, for example after an Entra administrator removed one. The script accepts only the read permissions listed on this page and refuses anything else before it signs in, so the reader stays read-only. `-Permissions None` is for a reader that holds no permission. You rarely type it yourself: the renewal command on the **Backup Reader** card uses it when it is needed.
* A permission the reader lacks for Entra ID only leaves the policies out that need it. Scheduled backups list them as not readable by the Backup Reader, and manual backups include them.
* Mobile device management and mobile application management enrollment policies, the on-premises synchronization settings and the ownerless group policy are left out of every scheduled backup: Microsoft Graph lets only a signed-in admin read them.
* A reader with permissions for Entra ID is refused by TenuVault versions before 0.6, which know only the permissions for Intune and Conditional Access. Update TenuVault on every computer that uses the reader before you add a service to it.

For Azure Storage, the custom role **TenuVault Backup Writer** allows reading and writing blobs, assigned on the `intune-backups` and `intune-backups-large` containers only. It has no delete permission and cannot create containers.

## Use your own Windows certificate

On Windows, select **Certificate from this PC** when you set up the Backup Reader or renew its certificate. TenuVault lists the certificates of your account and of the computer that:

* have an RSA key of at least 2048 bits,
* are valid now, and
* have a private key your Windows account may use.

TenuVault never reads or exports the private key. Windows signs with it, or the TPM when the key is held there (the list shows **TPM**). This works with keys that cannot be exported. The rest of the setup is the same: save the public certificate and send it to your Entra administrator.

For a certificate in the computer store, an administrator of the PC gives your account read access to its private key in **certlm.msc** under **All Tasks** > **Manage Private Keys**. Renew the certificate the way your organization does, then select **Renew certificate** and choose the new one.

Choose a certificate without a Windows password prompt for its key. Scheduled backups cannot answer one.

## Use a managed identity

On an Azure virtual machine or an Azure Arc server with Windows, the Backup Reader can use the computer's managed identity. There is no certificate and nothing to renew. The identity must belong to the tenant you back up.

1. Turn on the identity: **Identity** on the virtual machine in the Azure portal. Azure Arc servers have one already. On Azure Arc, add the Windows account that runs TenuVault to the local group **Hybrid agent extension applications** and sign in to Windows again.
2. In TenuVault, select **Managed identity** and **Set up the Backup Reader**. Enter a client ID only for a user-assigned identity.
3. Send the command TenuVault shows to your Entra administrator. The script assigns the read permissions to the identity. It creates no app registration and removes nothing.
4. For backups in Azure Storage, your Azure administrator also runs the storage script with the application ID TenuVault shows.
5. Select **Verify**.

* Azure keeps a managed identity's tokens for up to a day. After permissions change, verification can fail until the next day.
* Every program that can use the computer's identity gets the same read permissions. Use a dedicated computer, or a user-assigned identity that only this computer has.
* The script refuses an identity that already holds another Microsoft Graph permission, and TenuVault refuses it too.
* Conditional Access for workload identities does not apply to managed identities.

## Connection health in Settings

Open **Settings > Services and permissions**, choose the tenant, then expand **Connection health** below **Backup services**. It opens automatically when a connection needs attention. The **Backup Reader** card names a certificate that expires within 30 days or has already expired, pending verification, changed permissions, a refusal, throttling or an unanswered check. **Open Backup Reader settings** takes you to the setup, verification and renewal controls in Background backups.

<figure class="docs-screenshot" data-focus="60.14 77.7 16.46 6.6">
  <a href="/images/screenshots/backup-reader-expiring.webp" aria-label="Open full-size screenshot of a Backup Reader certificate warning">
    <img src="/images/screenshots/backup-reader-expiring.webp" alt="The Backup Reader card shows ten days until certificate expiry and a link to its settings." width="2880" height="2000" loading="lazy" decoding="async" />
  </a>
  <figcaption>In this example the certificate expires in ten days. Open Backup Reader settings to renew it.</figcaption>
</figure>

An expired certificate makes the reader unavailable, so scheduled backups fall back to your sign-in. That sign-in must still work. A permission change keeps only what the verified reader permissions still cover until you confirm the intended change with your administrator and verify again.

Expand a service's **Areas and access** to see the date and sign-in of its last backup verification. When the reader lost access but your manual backup still reads the policies, both are shown. Fixing your own permissions does not fix the reader's application permissions. A type left out by the reader by design needs no repair; a type that needs a signed-in admin requires a manual backup.

<figure class="docs-screenshot" data-focus="43.82 52.08 18.89 2.98">
  <a href="/images/screenshots/backup-reader-access.webp" aria-label="Open full-size screenshot of the expanded Backup Reader access warning">
    <img src="/images/screenshots/backup-reader-access.webp" alt="Details lists ConfigurationPolicies and CompliancePolicies as unreadable by the Backup Reader." width="2880" height="2016" loading="lazy" decoding="async" />
  </a>
  <figcaption>In this example the admin can still read both policy types. Expand Details to see which types the Backup Reader could no longer read and why.</figcaption>
</figure>

A successful read keeps **Verified by the last backup on [date] with your sign-in** or **with the Backup Reader**. When selected types could not be read, the card names the date, sign-in and unread types, without saying that the entire backup failed. Opening Services refreshes the current connection's report, and changing the signed-in account clears the previous account's verification. Storage has a separate token check; only a backup proves that files can be written to the selected folder or storage account.

## Requirements

* **Pro or Enterprise** for the tenant.
* The **installed Windows or macOS app**, where scheduled backups run.
* An **Entra administrator** for the setup script (see [Who has to do what](#who-has-to-do-what)). In most companies this is not the Intune administrator who uses TenuVault, so plan for a handoff.
* For backups in Azure: an **Azure administrator** for the storage script.

## Terms on this page, in plain language

You do not need to know Entra ID app registrations to follow the setup. These are the words the other administrators will use:

| Term | What it means here |
| --- | --- |
| App registration | A definition in Entra ID that says "this app exists, here is how it proves who it is, and here is what it may ask for". TenuVault uses two: the one you sign in with (existing, unchanged) and the new Backup Reader. |
| Enterprise application (service principal) | The live copy of an app registration inside your tenant. Permissions you grant, role assignments and sign-in logs belong to this copy. The setup script creates it automatically. |
| Delegated permission | The app may act only as a signed-in person, and never beyond that person's own roles. Everything TenuVault normally does works this way. |
| Application permission | The app may act on its own, with no person signed in. The Backup Reader has only this kind, and only read permissions. |
| Admin consent | An Entra administrator approves the permissions for the whole tenant. Without it, the permissions exist on paper but Microsoft issues no token. The setup script grants it, which is why it needs a highly privileged role. |
| Certificate credential | A key pair instead of a password. The private half proves identity and never leaves the TenuVault computer. The public half (the `.cer` file) is uploaded to the app registration and is safe to send to your Entra administrator. There is no client secret. |
| Azure role assignment | A separate Azure decision: "this identity may read and write blobs in these backup containers". Graph permissions do not cover storage, and storage roles do not cover Intune. Azure backups need both halves. |
| Application (client) ID | The public ID of the Backup Reader app registration. The scripts print it, you type it into TenuVault once, and your Azure administrator needs it. It is not a secret. |

## Who has to do what

Setup involves up to four people. One person can hold several of these roles, but in many companies they are different people, so send each of them this page before you start.

| Person | What they do | Role they need |
| --- | --- | --- |
| **You**, the Intune administrator who uses TenuVault | Start setup in TenuVault, save the public certificate, hand it to the Entra administrator, enter the application ID they send back, select **Verify**, and confirm the first scheduled backup. | Your normal TenuVault and Intune roles. No Entra or Azure admin role. |
| **Entra administrator** | Review and run `New-TenuVaultBackupReader.ps1`. It creates the app registration and its enterprise application, sets exactly the read permissions, uploads your certificate and grants admin consent. They send you the printed tenant ID, application (client) ID and certificate thumbprint. | **Global Administrator** or **Privileged Role Administrator**. A Cloud Application Administrator can maintain app registrations, but granting these application permissions needs one of the two privileged roles, so have one of them run the script. |
| **Azure administrator** (only for backups in Azure Storage) | Run `New-TenuVaultStorage.ps1` with `-BackupReaderAppId`. It creates both backup containers, the custom **TenuVault Backup Writer** role, its assignment to the Backup Reader on each backup container only, blob versioning, and the lifecycle rule for previous versions. | **Owner**, or **Contributor** plus **User Access Administrator**, on the storage account's resource group. User Access Administrator alone is not enough: creating the custom role and assigning it needs the role write access, and creating the container, versioning and lifecycle rule needs Contributor's storage management access. |
| **Conditional Access or security administrator** (recommended, not required) | Approve the exception in the first place, review the permission list below, and optionally restrict the Backup Reader with a Conditional Access policy for workload identities (needs Microsoft Entra Workload ID Premium). They also own the "something looks wrong" review of its sign-ins. | Whoever owns Conditional Access and app reviews in your company. |

Agree before you start:

* **The decision itself.** The Backup Reader is a standing, tenant-wide read credential for Intune configuration, including script contents. Intune scope tags do not limit it. Whoever approves app registrations at your company should approve this, ideally in a ticket or change record that links to this page and to [App registration and delegated permissions](/security/permissions/#optional-the-backup-reader).
* **Whether to add the device inventory permission.** Without `DeviceManagementManagedDevices.Read.All`, scheduled backups leave out device categories and clean-up rules. With it, the reader can also see device names, serial numbers and primary users. This is a privacy and security decision, and it changes the script command (`-IncludeDeviceCategories`) every time it runs.
* **Who owns it afterwards.** One named owner (usually you) for certificate renewals, the yearly Entra administrator appointment, and removing certificates of retired computers. Put a renewal reminder in a shared calendar or ticket system; TenuVault also warns from 30 days before expiry, but only on the computer that runs it.

## Before you start: collect this

Having these values ready saves a round of messages with each administrator:

* The tenant: its name or ID, and confirmation that the tenant is on Pro or Enterprise and connected in the installed app.
* Your decision on `-IncludeDeviceCategories` (see above).
* For Azure backups: the subscription ID, resource group name and storage account name of the tenant's backup storage, plus the object ID of your Intune admin security group (the storage script always needs `-AdminGroupId`, even on a rerun). Your Azure administrator can look each of these up, but the storage account name must be the one the tenant actually uses in TenuVault.
* A time when your Entra administrator (and Azure administrator) can activate their privileged role if they use PIM. An eligible role that is not activated cannot run the scripts.
* PowerShell on the administrator's computer. The scripts install their modules (`Microsoft.Graph.Applications`, or the `Az` modules) for the current user when missing. A first `Connect-MgGraph` sign-in can itself ask for consent to the Microsoft Graph PowerShell app; that is expected, and it is their admin account signing in, not TenuVault.

## Set it up

### Step 1, you: create the certificate in TenuVault

1. Open **Settings** > **Background backups**, find the **Backup Reader** card, choose the tenant and select **Set up the Backup Reader**.
2. Select **Save certificate**. This saves the public certificate as a `.cer` file. The private key stays encrypted on this computer and TenuVault cannot show or export it, so nobody needs to ask you for it.

<figure class="docs-screenshot" data-focus="42.6 83.3 16 3.8">
  <a href="/images/screenshots/settings-background.webp" aria-label="Open full-size screenshot of Backup Reader setup in Background backups">
    <img src="/images/screenshots/settings-background.webp" alt="Certificate from TenuVault is selected above the Set up the Backup Reader button for Contoso Ltd." width="2880" height="3280" loading="lazy" decoding="async" />
  </a>
  <figcaption>To create a new certificate, leave Certificate from TenuVault selected and choose Set up the Backup Reader. The other credential options appear on Windows.</figcaption>
</figure>

### Step 2, your Entra administrator: create the app registration

Send them the saved `.cer` file, the script (**Copy setup script** on the card, or the [download](/downloads/New-TenuVaultBackupReader.ps1)), and whether you agreed on `-IncludeDeviceCategories`. You can copy and adjust this request:

> Please create the "TenuVault Backup Reader" app registration for scheduled backups. The attached `.cer` file is a public certificate only; the private key stays on my computer. Run: `./New-TenuVaultBackupReader.ps1 -CertificatePath <file> -TenantId <our tenant>` (add `-IncludeDeviceCategories` only if we agreed on it). The script creates a single-tenant app registration with read-only Microsoft Graph application permissions only (five for Intune; the page below lists them for every service), uploads the certificate, removes any other permission on that app, and grants admin consent. Details and the permission list: https://docs.tenuvault.com/backups/backup-reader/ Please send me the application (client) ID and certificate thumbprint it prints.

They run:

```powershell
./New-TenuVaultBackupReader.ps1 -CertificatePath "./TenuVault Backup Reader 1A2B3C4D.cer" -TenantId contoso.onmicrosoft.com
```

What they can check afterwards in Entra ID > **App registrations** > **TenuVault Backup Reader**:

* **API permissions:** exactly the five (or six) read permissions from the [permissions table](#permissions) for Intune, or the read permissions of the services you named, type **Application**, status **Granted**. Nothing else.
* **Certificates & secrets:** your certificate with its thumbprint and expiry date, and no client secret. The script never creates one; if a secret appears there, someone added it by hand.
* **Owners:** add the agreed owner here, so the registration is not tied to one person's account.
* Under **Enterprise applications**, an entry of the same name exists. Its token requests later appear in **Sign-in logs** > **Service principal sign-ins** (grouped by Microsoft; a cached token can serve several backups, so there is not one entry per backup).

Running the script again with the same values changes nothing that already matches, so a failed or interrupted run is safe to repeat. It also removes permissions that were added to the reader by hand.

### Step 3, your Azure administrator: storage write access (Azure backups only)

A reader set up by 0.5.x may have access only to `intune-backups`. Ordinary backups continue to work unchanged with that access. When large types are selected, TenuVault saves ordinary snapshots first in their usual folder, then attempts a separate large companion folder. A 403, 404 or other large-storage failure reports only the large types as not read, with **Storage not provisioned for large backups** and the step below. History keeps all ordinary backups and warns when large history is omitted. A mixed run stays listed under its ordinary folder with incomplete coverage and a per-type cause until its reciprocal companion is verified and complete. Its ordinary snapshots remain restorable; **Download ordinary only** exports a labeled independent copy. Ask your Azure administrator to rerun `New-TenuVaultStorage.ps1 -BackupReaderAppId <application ID>` with the usual storage arguments to create the large container and its container-scoped **TenuVault Backup Writer** assignment. Do not grant the Backup Reader a broader Contributor role to resolve this. If the container exists, check access for the identity used by the failing operation.


Skip this step when backups stay on the TenuVault computer. Otherwise send your Azure administrator the application (client) ID from step 2, the storage values you collected, and this request:

> Please let the TenuVault Backup Reader (application ID `<id>`) write backups to our backup storage, without delete access. Run: `./New-TenuVaultStorage.ps1 -AdminGroupId <Intune admin group object ID> -SubscriptionId <subscription> -ResourceGroupName <resource group> -StorageAccountName <storage account> -BackupReaderAppId <id>`. It creates the `intune-backups` and `intune-backups-large` containers, a custom "TenuVault Backup Writer" role (read and write blobs, no delete) assigned to the reader on each backup container only, turns on blob versioning, and adds a lifecycle rule that removes only previous blob versions. Details: https://docs.tenuvault.com/backups/backup-reader/

They run the command from the request. The role assignment to the Backup Reader is direct and permanent; a PIM eligible assignment would never be active at night. What they can check afterwards in the Azure portal:

* The `intune-backups` and `intune-backups-large` containers exist.
* On each backup container's **Access Control (IAM)**, the Backup Reader has only **TenuVault Backup Writer**. Broader roles for it on the storage account defeat the no-delete design; the script warns about them but does not remove them.
* **Data protection:** blob versioning is on. **Lifecycle management:** one rule that removes previous versions after 30 days (`-VersionRetentionDays`); it never removes current backups. The script leaves a rule alone that someone disabled or customized. Azure does not apply such rules to [immutable containers](/backups/storage/#immutable-storage), so there previous versions stay until someone deletes them.
* **Networking:** if the storage firewall restricts access, the network the TenuVault computer uses must be allowed. The reader connects from that same computer, so an allowed admin computer is also an allowed reader.

### Step 4, you: verify and confirm the first backup

1. Back in TenuVault, enter the application ID and select **Verify**. TenuVault asks Microsoft for a token with the certificate, checks the tenant, the app and its permissions, and records them. It then runs the confidence test: one real read of a service the tenant backs up with the reader's token (an Intune read while the tenant backs up Intune, and never one for a tenant that does not), and for backups in Azure Storage a check that the backup container exists and the reader may use it, with a warning if step 3 has not run yet. The card keeps the result as a checklist (certificate and permissions, read test, storage, last run), and **Test now** reruns it at any time, so tonight's backup does not have to be the first proof. The card also shows the certificate thumbprint exactly as Entra ID and the script print it, with a copy button. New certificates and permissions can take a few minutes to apply, so a refusal right after the scripts usually means "wait and verify again", not a re-run.
2. Wait for the next scheduled backup, or check the backup log of that run: it shows "Reading as the tenant's Backup Reader (app-only, read-only)." Your Entra administrator can usually confirm a successful token request around that time under **Service principal sign-ins**; entries are grouped and a cached token may cover several runs, so a missing new entry alone does not mean the backup did not run app-only. The backup log line above is the reliable sign.
3. Record in your ticket or inventory: tenant, application (client) ID, each computer's certificate thumbprint (shown on the card, same value as in Entra ID) and expiry date, the agreed `-IncludeDeviceCategories` choice, the storage account (if any), and the owner. This list is what a colleague needs for a renewal or an emergency removal when you are away.

## How Backup Reader backups differ

* **Masked values.** If Microsoft refuses to return an encrypted OMA-URI value in plain text, the profile is saved with `****` and listed in the backup's metadata. They count as a warning. Restoring such a profile from that backup is blocked, because it would send `****` to devices. Run a manual backup with your sign-in to capture the values when Microsoft returns them; retention keeps the newest backup that has them in plain text.
* **Left-out types.** Without the device inventory permission, device categories and device clean-up rules are left out and listed as "not readable by the Backup Reader". A change that writes those types needs a backup that has them, which TenuVault makes with your sign-in before the change anyway.
* **Retention in Azure Storage.** The Backup Reader cannot delete, so expired backups stay until the next backup made with your sign-in, which applies retention to all backups of the tenant with the usual protections. Backups on this device follow retention as usual.
* **Audit trail.** Each physical run records a terminal event as the Backup Reader service principal, including when you are signed out. The backup and audit event share a run ID. A device backup writes audit to encrypted local storage. For Azure backups, run `New-TenuVaultStorage.ps1` again with the same storage account and `-BackupReaderAppId`, wait for Azure role propagation and select **Test again**. Each test creates and reads a fresh canary in `audit-logs` to verify that the Reader still has create access. It checks that Azure denies overwriting the audit blob and deleting either test blob. The backup probe reuses `producer-tests/<tenant ID>/backup-reader.json`. The storage owner can expire the audit canaries under `producer-tests/<tenant ID>/`. The Backup Writer can overwrite current backup blobs. The storage owner chooses versioning or immutability. A warning about excessive permissions means a broader or inherited grant needs review. Existing backups keep their original history.
* **License.** A license key keeps working with the Backup Reader alone. A license your organization shared with the tenant is confirmed with your Microsoft sign-in, so sign in to TenuVault at least once every 14 days.

## Renew the certificate

The certificate is valid for one year. From 30 days before it expires, TenuVault shows a reminder on the **Backup Reader** card and, after scheduled backups, a desktop notification once a week. After it expires, scheduled backups use your own sign-in again.

Renewal needs your Entra administrator again, for each computer separately. Start as soon as the reminder appears, so their availability (and a PIM activation) does not become the reason a certificate lapses. The request is the same as in step 2 of the setup, with the renewal file and the reader's application ID.

1. Select **Renew certificate** and save the new certificate.
2. Run the setup script with the new file and the reader's application ID. Copy the command from the **Backup Reader** card. For a reader with the five Intune permissions it is:

   ```powershell
   ./New-TenuVaultBackupReader.ps1 -CertificatePath ./renewal.cer -AppId <application ID>
   ```

   The script sets exactly the permissions it is given and removes every other one, so the card's command asks for exactly the permissions the reader has, and a renewal never changes them:

   * A reader for Intune gets `-IncludeDeviceCategories`, `-IncludeConditionalAccess` and `-Areas Windows365` again when it has the corresponding permissions.
   * A reader for whole services gets them named with `-Services`, and its areas with `-Areas`.
   * A reader that holds only part of a service, or a permission next to its services, gets every permission named with `-Permissions`.

   If you type the command yourself and leave these out, the script puts the reader back to the five Intune permissions, and every computer using it reads something else until it is verified again.

3. Select **Verify**. TenuVault switches to the new certificate once Microsoft accepts it; until then it keeps using the old one, and the expiry reminder stays on. **Verify again** keeps checking the certificate in use, and **Cancel renewal** discards a renewal certificate you did not upload.

Remove the old certificate from the app registration afterwards, in Entra ID > **App registrations** > **TenuVault Backup Reader** > **Certificates & secrets**.

## More than one computer

Each computer that runs scheduled backups has its own certificate. Set up the Backup Reader on each computer, and run the setup script with `-AppId` so all certificates go onto the same app registration, with the same permission parameters as the reader has (`-IncludeDeviceCategories`, `-Services` and `-Areas`, or `-Permissions`). The command on the **Backup Reader** card of a computer where the reader is verified names them. The certificate name shows the computer it belongs to.

Your Entra administrator is involved for every additional computer: each one means a saved `.cer` file from that computer and one script run with `-AppId`. Bundle several computers into one request when you can. The Azure half does not change: the storage role belongs to the app registration, not to a computer, so step 3 runs once per tenant and storage account.

## Later changes: who to ask

Keep this list with your setup record. Most later work is small, but almost none of it can be done from TenuVault alone:

| Situation | You | Colleague you need |
| --- | --- | --- |
| Certificate expires within 30 days | **Renew certificate**, save the file, verify after upload | Entra administrator: rerun the reader script with the renewal file and `-AppId`, then remove the old certificate under **Certificates & secrets** |
| New or replacement TenuVault computer | Set up the reader on it, save its certificate | Entra administrator: one script run with `-AppId` for its certificate |
| Computer retired, lost or stolen | Tell your Entra administrator immediately; select **Remove** on the computer if you still have it | Entra administrator: delete that computer's certificate from the app registration. This blocks the lost computer at once and does not affect the others. |
| You now want device categories in scheduled backups (or want them gone) | Agree the change, then **Verify again** on every computer | Entra administrator: rerun the script with (or without) `-IncludeDeviceCategories`. Security approver for adding it, because it exposes the device inventory. |
| TenuVault reports changed or extra permissions | Read the message; do not verify blindly | Entra administrator: check **API permissions** on the app registration, find who changed them, rerun the script to reset them to the read-only list. Then you verify again. |
| The tenant now also backs up Entra ID (or no longer does) | Update TenuVault on every computer that uses the reader, agree the change, then **Verify again** on each | Entra administrator: rerun the script with `-AppId` and the services in `-Services`. Until you verify, scheduled backups keep running with the permissions you verified before. |
| Scheduled backups fail with a storage access error | Note the message and time | Azure administrator: check the **TenuVault Backup Writer** assignment on the container, the storage firewall, and whether broader roles were removed or the account was replaced |
| Microsoft refuses the reader with AADSTS53003 | Note the time and the network the computer used | Conditional Access administrator: check the workload identity policy that applies to the Backup Reader |
| Suspicious reader activity | Note backup times that look wrong | Entra or security administrator: review **Service principal sign-ins**, and in an emergency delete the computer's certificate or disable the enterprise application to stop the reader tenant-wide |
| Tenant's backups move to another storage account | Change storage in TenuVault as usual | Azure administrator: run step 3 again against the new account; the reader has no access there until they do |
| Periodic review (for example with your other app registrations) | Confirm which computers still run scheduled backups | Entra administrator: compare the certificates on the registration with that list and remove certificates of computers that no longer exist |

## Remove it

Removal is two halves again: your half in TenuVault, and your colleagues' half in Entra ID and Azure. Doing only your half leaves a working certificate and permissions behind; doing only theirs leaves TenuVault trying a dead reader.

* **On one computer:** you select **Remove** on the **Backup Reader** card. The private key is deleted and scheduled backups use your sign-in again. Signing out of the tenant or removing it from TenuVault deletes the key too. Then ask your Entra administrator to remove that computer's certificate from the app registration (**Certificates & secrets**), identified by the thumbprint in your setup record.
* **Everywhere:** ask your Entra administrator to delete the **TenuVault Backup Reader** app registration in Entra ID, and your Azure administrator to remove the **TenuVault Backup Writer** assignment (and, if you no longer want it, the custom role definition) on the storage account. Then select **Remove** on each computer: until you do, its scheduled backups keep trying the reader and fail with a refusal instead of using your sign-in. Blob versioning and its lifecycle rule can stay; they do not affect other use.
* **Emergency stop:** your Entra administrator can disable the enterprise application or delete a certificate at any time. That stops the reader immediately, tenant-wide or for one computer, without waiting for anyone to open TenuVault. Scheduled backups then fail with a refusal until you select **Remove** or the reader is restored and verified again.

When a computer is retired or lost, remove its certificate from the app registration right away.

## Troubleshooting

If TenuVault cannot verify the Backup Reader's Microsoft Graph roles, it stops the scheduled backup. Use **Test now** in **Settings > Backup Reader** to check the connection again. The reader must be able to prove that its current Graph permissions are read-only.

| Message | Cause | Fix | Who |
| --- | --- | --- | --- |
| Microsoft refused the Backup Reader (AADSTS700027) | Microsoft does not know the certificate: it was not uploaded, or not yet applied. | Run the setup script with the saved certificate, wait a few minutes and verify again. | Entra administrator runs the script; you verify |
| Microsoft refused the Backup Reader (AADSTS7000222) | The certificate expired. | Renew the certificate. | You renew; Entra administrator uploads it |
| Microsoft refused the Backup Reader (AADSTS53003) | A Conditional Access policy for workload identities blocked it, for example from this network. | Check the policy and the network the computer uses. | Conditional Access administrator |
| The Backup Reader has permissions beyond read-only backup | Someone added a permission, for example a write permission. | Run the setup script again; it removes other permissions. Then verify again. | Entra administrator; you verify |
| The Backup Reader is missing permissions or their admin consent | A permission was removed or consent is missing. | Run the setup script again, then verify again. | Entra administrator; you verify |
| The Backup Reader's Microsoft Graph permissions changed since they were verified | A notice on the card: the permissions differ from the last verification. Scheduled backups keep running. They use no permission that was added since, and leave out the policies a removed permission was needed for; the card lists those. | Check the change, then select **Verify again**. | Entra administrator confirms the change was intended; you verify |
| The Backup Reader has no permission to read a service, which is all this tenant backs up | The reader was set up for other services than the tenant backs up, for example for Intune in a tenant that backs up Entra ID only. Scheduled backups stop with this message; they do not use your sign-in instead. | Run the setup script with the services the message names, then verify again. | Entra administrator runs the script; you verify |
| Container not found or access denied when writing to Azure Storage | The storage script has not run with `-BackupReaderAppId`, or the role assignment has not applied yet. | Run the storage script with `-BackupReaderAppId` and wait a few minutes. | Azure administrator |

A refusal that retrying cannot fix (an unknown or expired certificate, a missing or disabled app registration, or a workload identity policy) stops that night's backup without retries, notifies you once and tries again at the next scheduled time. Network failures and transient refusals from Microsoft are retried like any other failed scheduled backup.

## Connection health history

Connection health keeps the public SHA-256 thumbprint of the certificate used for requests alongside the reader's application ID, permission names, check times and backup outcomes in the encrypted app state. It never copies the certificate or private key into health history. The thumbprint identifies which credential produced the evidence and changes when a replacement certificate becomes active. Preparing a renewal alone keeps the current credential's history.

Replacing the active certificate or removing the reader discards its earlier health evidence. Setting up the reader again starts fresh, including after restarting TenuVault. A successful verification supplies the latest permission evidence and check time; a backup must still read a previously refused policy type before that type is verified again.

## Related pages

* [Conditional Access and TenuVault](/security/conditional-access/)
* [Schedule backups](/backups/schedules/)
* [Create a storage account for TenuVault](/getting-started/create-storage-account/#optional-let-the-backup-reader-write-backups): the Azure administrator's half of step 3
* [App registration and delegated permissions](/security/permissions/)
* [Settings](/settings/#backup-reader): where the card and its controls are described


Directory.Read.All is a backup read permission in the opt-in Groups area, covering group lifecycle policies. Existing readers holding it pass the read-only allowlist. Certificate renewal preserves it, including when it is held alongside a partial service permission set. It is never a restore permission.

The Backup Reader card shows audit deliveries waiting to be saved. TenuVault retries with the original Reader identity, including after restart. If that registration is replaced or removed, select **Deliver audit events as administrator** to deliver the stuck events with your sign-in. The original run ID and Backup Reader actor stay in the audit entry. When your sign-in saves an event, the export records your principal ID separately in the job details. After an interruption, the app checks the saved manifest under the original run ID. If storage is temporarily unreachable, the checkpoint stays pending until the app can retry. If the manifest is missing or belongs to another run, the app records an uncertain result. If the audit container is missing, the card prompts you to rerun Azure storage setup. For shared Azure storage, each producer with the audit writer role is trusted with the contents of the audit container. Check broader or inherited grants on the Reader if its existing assignments extend beyond the scoped setup roles.
