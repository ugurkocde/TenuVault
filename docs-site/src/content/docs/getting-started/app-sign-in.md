---
title: "App sign-in: work without an administrator session"
description: Let TenuVault read a tenant with a certificate or managed identity, and sign in as an administrator only to restore or change something.
---

By default TenuVault works as you, the signed-in administrator. With **app sign-in**, it reads a tenant with a separate, read-only app identity instead. An administrator signs in only to restore or change something, and that sign-in ends by itself.

App sign-in is optional and set per tenant. It needs **Pro or Enterprise** and the installed Windows or macOS app.

## What changes

| Work | Who does it with app sign-in on |
| --- | --- |
| Manual, tray and scheduled backups | The app |
| Backup history, comparison, drift detection, reports | The app |
| Alerts on Intune changes | The app |
| Restore, revert, baselines and every other change to the tenant | An administrator |
| The backup TenuVault makes before a change | The administrator who makes the change |
| Setting up the Azure watcher, changing or turning off what is watched, choosing Azure storage | An administrator |

When you start something that needs an administrator, TenuVault asks you to sign in. Your MFA and Conditional Access policies apply as usual. You are signed out again **15 minutes after the last change**, never while a change is running. **Sign out now** in Settings ends it sooner, once no change is running. An Azure watcher setup counts as a running change until it finishes or you cancel it. If you close TenuVault while an administrator is signed in, that sign-in ends at the next start.

## Why use it

* No administrator session stays on the computer for everyday work.
* The app identity cannot change the tenant. TenuVault refuses one with any write permission, and stops every write it would make.
* Sign-in frequency and other session controls do not interrupt reading.

Know the trade-off too: an app identity has no MFA, and it reads the whole Intune configuration of the tenant, including script contents. Intune scope tags do not limit it. Everyone who can open TenuVault on this computer can read what it reads.

## Choose a credential

App sign-in uses the tenant's [Backup Reader](/backups/backup-reader/). It proves itself in one of three ways:

| Credential | Works on | Where the key is | Renewal |
| --- | --- | --- | --- |
| Certificate from TenuVault | Windows and macOS | TenuVault's encrypted store on this computer | Yearly |
| [Certificate from this PC](/backups/backup-reader/#use-your-own-windows-certificate) | Windows | Windows or the TPM | When your certificate expires |
| [Managed identity](/backups/backup-reader/#use-a-managed-identity) | Azure virtual machines and Azure Arc servers with Windows | Azure | None |

## Turn it on

1. Set up and verify the [Backup Reader](/backups/backup-reader/#set-it-up) in **Settings** > **Background backups**. A tenant that already has one needs no new setup.
2. Select **Use app sign-in** above the verified Backup Reader. The same button is in **Settings** > **Sign-in** under the tenant.
3. Confirm. TenuVault tests the identity, then signs you out.

A new tenant is connected with an administrator's sign-in as usual. Turn app sign-in on afterwards, whenever you want it.

**Turn off** returns the tenant to your own sign-in. The Backup Reader stays and keeps running scheduled backups.

<figure class="docs-screenshot" data-focus="81.2 62.5 13.1 7.3">
  <a href="/images/screenshots/app-sign-in.webp" aria-label="Open full-size screenshot of the Use app sign-in button in the Sign-in settings for Contoso">
    <img src="/images/screenshots/app-sign-in.webp" alt="The Use app sign-in button in the Sign-in settings for Contoso" width="1716" height="912" loading="lazy" decoding="async" />
  </a>
  <figcaption>After you verify the Backup Reader, select Use app sign-in for the tenant you want it to read.</figcaption>
</figure>

## What to know

* **Permissions decide what is read.** Types the Backup Reader has no permission for are left out of every backup, not only scheduled ones. Add the permission and verify the reader again to include them.
* **Old backups in Azure.** The Backup Reader cannot delete backups. Older ones in Azure Storage are removed by the next backup made with an administrator's sign-in. Backups on this device follow your retention setting as before.
* **Shared licenses and trials.** A license key on this computer renews itself. A trial, or a license your organization shares with the tenant, is renewed with an administrator's sign-in. TenuVault asks for one when it is due.
* **Email alerts** need a signed-in administrator, so they pause while nobody is signed in. Teams, webhook and local alerts continue.
* **Conditional Access change alerts** need a permission the Backup Reader does not hold. Use the [Azure watcher](/notifications/) for them.
* **If the identity stops working**, for example because its certificate expired, TenuVault asks for an administrator's sign-in instead. It never keeps reading with an identity it could not verify.
* **Audit trail.** Work without an administrator is recorded as **App sign-in (read-only)** or the Backup Reader. A change is recorded with the administrator's name.
