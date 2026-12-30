---
title: "Requirements"
description: Operating systems, admin roles and network access TenuVault needs.
---

Check these before you install. TenuVault runs on your own computer and signs in as you, so most requirements are about your computer, your admin roles and your network.

## Computer

| | Windows | macOS |
| --- | --- | --- |
| Architecture | x64 or Arm64 | Apple silicon (arm64) or Intel (x64) |
| Installer | Setup program (`.exe`) or MSI for managed deployment | DMG or ZIP |
| Credential store | Windows data protection (DPAPI) for your user account | macOS Keychain |

TenuVault encrypts its saved data (sign-ins, license and backup key) with the operating system's credential store. If the credential store is not available or refuses access, TenuVault shows **TenuVault cannot unlock its saved data.** and closes without changing anything.

### Optional shared Windows service

<!-- nightly-roles -->

[Individual roles](/getting-started/service-roles/) require Pro or Enterprise, an all-users installation under Program Files and a compatible service for each tenant. A Windows administrator enables roles. Each colleague uses their own Windows and Microsoft accounts. Service roles grant no Microsoft permissions. See the [host prerequisites](/getting-started/multiple-admins/#1-check-prerequisites).

## Tenant setup, once per tenant

Someone must create the app registration TenuVault signs in with. TenuVault does this with one Microsoft sign-in, and a setup script does the same from PowerShell. The person who signs in needs one of these Microsoft Entra roles:

* Global Administrator
* Cloud Application Administrator
* Application Administrator

The setup creates the app registration and grants tenant-wide admin consent, so the account must be allowed to do both. A Privileged Role Administrator can grant the consent, but can create the app registration only when users in the tenant may register applications, so the setup does not count on that role.

The setup and the setup script sign in through **Microsoft Graph Command Line Tools**, Microsoft's own sign-in app. If your tenant blocks it, [create the app registration manually](/getting-started/app-registration/#create-the-app-registration-manually) in the Entra admin center instead. See [Create the app registration](/getting-started/app-registration/).

If you do not have one of these roles yourself, choose **Your own app registration** on the **Connect** step, open **Can’t sign in as an admin here?** and select **Copy instructions for my admin**. It copies a ready-to-send message for your Entra administrator with the script link, the command, the permissions and the two values to send back. TenuVault keeps your setup progress while you wait.

<figure class="docs-screenshot" data-focus="30.8 70 25 5.3">
  <a href="/images/screenshots/setup-handoff.webp" aria-label="Open full-size screenshot of the expanded admin help section with Copy instructions for my admin">
    <img src="/images/screenshots/setup-handoff.webp" alt="The expanded admin help section with Copy instructions for my admin" width="2200" height="1760" loading="lazy" decoding="async" />
  </a>
  <figcaption>Copy the request here and send it to the person who can grant consent in your tenant.</figcaption>
</figure>

## Admins who use TenuVault

Interactive backups and restores use delegated permissions and run within the signed-in admin’s roles. Scheduled backups can use the optional read-only [Backup Reader](/backups/backup-reader/).

| You want to | You need |
| --- | --- |
| Back up or restore supported Entra ID configuration | The Entra role required for the area, including [Conditional Access roles](/backups/conditional-access/#permissions) where applicable. Review [Entra ID restore](/restore/identity/) before adding write access. |
| Back up, compare and restore Intune configuration | An Intune role, for example **Intune Administrator**. Read access is enough for backups; restores write to Intune and need write access to the objects you restore. |
| Store backups in your own Azure storage account | **Storage Blob Data Contributor** on the storage account, and a role that can read the storage account in Azure (for example **Reader**) so it appears in the storage picker. |
| Store backups on your computer | Nothing extra. |

:::note
Azure storage is available on the Pro and Enterprise plans. Community keeps backups on the device. See [Plans and features](/licensing/).
:::

### Conditional Access

MFA and Conditional Access apply to TenuVault to the Microsoft sign-in used by the app.

TenuVault signs in through your default browser on Windows and macOS, so you can use a separate admin account. Device-based Conditional Access, such as requiring a compliant or Entra-joined device, is checked in the browser. On Windows it works in Microsoft Edge when you are signed in to the browser profile, in Chrome with the Microsoft Single Sign On extension or the `CloudAPAuthEnabled` policy, and in Firefox with Windows single sign-on turned on. On macOS it needs the Microsoft Enterprise SSO extension on the device, and Chrome there also needs the Microsoft Single Sign On extension, unless it is Chrome 135 or later on a Mac that stores the device key in the Secure Enclave.

## Network

TenuVault connects to the global Microsoft cloud endpoints below over HTTPS (TCP 443). Tenants in national clouds, such as GCC High, DoD or Microsoft Azure operated by 21Vianet, are not supported. Allow them through your proxy or firewall.

| Destination | Used for | Required |
| --- | --- | --- |
| `login.microsoftonline.com` | Microsoft sign-in and tokens | Yes |
| `graph.microsoft.com` | Reading configuration for Entra ID and Intune, and writing supported restores | Yes |
| `www.tenuvault.com` | License checks, and the capture check before an [App Backup](/apps/app-backup/) installer capture | Yes |
| `management.azure.com` | Listing your subscriptions and storage accounts in the storage picker | Only for Azure storage |
| `<account>.blob.core.windows.net` | Reading and writing backups in your storage account | Only for Azure storage |
| `manage.microsoft.com`, `*.manage.microsoft.com` | [App Backup](/apps/app-backup/): Intune's device content service and the installer download, at addresses the Intune agent on the PC and Intune supply | Only to capture an installer, on the enrolled Windows PC |
| `*.blob.core.windows.net` | [App Backup](/apps/app-backup/): upload of the installer to the storage address Intune returns. This is not your own storage account | Only for **Restore to tenant** |
| `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com` | Automatic updates | For updates |
| `github.com`, `codeload.github.com`, `raw.githubusercontent.com` | OpenIntuneBaseline content for the OpenIntuneBaseline section and My baselines | For OpenIntuneBaseline |
| `api.github.com` | Release notes for **What's new** | For What's new |

The Intune settings catalog ships with TenuVault and needs no download.

TenuVault uses the device's proxy settings, including a proxy auto-config (PAC) file, and the operating system's trusted certificates. Behind HTTPS inspection, it works when the inspection certificate is trusted by Windows or macOS, as it is for Microsoft Edge.

### Proxies that require authentication

When the proxy asks for a sign-in (HTTP 407), TenuVault asks once per proxy for a user name and password, then uses them for sign-in, license checks, backups and updates. Requests that meet the proxy while the dialog is open wait for that one answer. **Remember on this computer** is on by default and saves the credentials encrypted for your Windows or macOS account, so they survive a restart; without operating system encryption they are kept only until TenuVault quits. If the proxy refuses them, TenuVault forgets them and asks again, at most three times in a row. To remove them, open **Settings** > **Sign-in** and select **Forget proxy sign-in**.

A proxy that signs in with your Windows account (NTLM or Kerberos) usually needs no prompt. If the sign-in is cancelled or refused, errors name proxy authentication, for example `HTTP 407` or `ERR_PROXY_AUTH_REQUESTED`. Allowing the destinations above without proxy authentication avoids the prompt, which also keeps scheduled backups from waiting for an answer while nobody is at the computer.

Installer capture in App Backup is partly an exception to the paragraphs above. Its capture helper sends its own requests to `graph.microsoft.com` and to Intune's device content service. The helper does not receive a proxy sign-in saved in TenuVault and shows no prompt for one, and whether it signs in to a proxy with your Windows account depends on the .NET configuration of the PC. Its request to Intune presents the PC's enrollment certificate. On the PC that captures, allow `graph.microsoft.com`, `manage.microsoft.com` and `*.manage.microsoft.com` without proxy authentication, so that a capture does not stop at the proxy, and exclude `manage.microsoft.com` and `*.manage.microsoft.com` from HTTPS inspection. The installer download itself is made by TenuVault and uses the saved proxy sign-in. See [Installer capture](/security/data-flows/#installer-capture).

If GitHub is blocked, updates and baseline packs fail, but backup and restore keep working. For what is sent to each destination, see [Network connections and data flows](/security/data-flows/). The App Backup connections are described under [App Backup](/security/data-flows/#app-backup).

If your storage account uses firewall rules, the computer running TenuVault must be allowed through them. Otherwise TenuVault reports that the storage account rejected the request from this network.

## Next step

[Install TenuVault](/getting-started/install/).
