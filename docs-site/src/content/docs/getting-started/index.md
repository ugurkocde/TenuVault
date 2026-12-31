---
title: "Get started with TenuVault"
description: Install TenuVault and run your first configuration backup, on Windows or macOS.
---

Install TenuVault, connect your Microsoft tenant and run a backup for the services you choose. TenuVault backs up Entra ID and Intune configuration and restores supported policies.

See [What gets backed up](/backups/coverage/) to check coverage before setting up.

## Before you begin

Check the [Requirements](/getting-started/requirements/) first. In short, you need:

* A Windows or macOS computer.
* An admin account with [roles for the services you choose](/getting-started/requirements/#admins-who-use-tenuvault).
* An admin who can approve access in Microsoft Entra ID. If you want to create your own app registration, you also need permission to register an app.
* Outbound HTTPS access to Microsoft and to `www.tenuvault.com`.

<figure class="docs-screenshot" data-focus="24 42 22.6 6.7">
  <a href="/images/screenshots/dashboard.webp" aria-label="Open full-size screenshot of the Contoso dashboard with Run Backup and Restore policies below the latest backup">
    <img src="/images/screenshots/dashboard.webp" alt="The Contoso dashboard with Run Backup and Restore policies below the latest backup" width="2720" height="1920" loading="lazy" decoding="async" />
  </a>
  <figcaption>After setup, check when the last backup finished. Start a backup or restore a policy from the same card.</figcaption>
</figure>

## Setup checklist

[Install TenuVault](/getting-started/install/), then select **Connect your tenant** on the [welcome screen](/getting-started/first-launch/). Guided setup saves your progress if you need to close the app and continue later.

| Step | What you do |
| --- | --- |
| 1. **Connect** | On **How do you want to connect?**, choose **TenuVault app** when available and select **Sign in with Microsoft**. Or choose **Your own app registration** and [create one](/getting-started/app-registration/) with **Set up with Microsoft sign-in** or [use an existing one](/getting-started/connect-tenant/). |
| 2. **Check** | Confirm the tenant and review what TenuVault can read. Choose any additional Entra ID areas you want to back up, then select **Continue**. |
| 3. **Storage** | [Choose this device or your Azure storage account](/getting-started/choose-storage/) and select **Start first backup**. |
| 4. **First backup** | [Review the result](/getting-started/first-backup/), save your recovery key for local backups and decide whether to turn on automatic backups. Select **Go to dashboard** to finish. |

An eligible new tenant starts a [Pro trial of up to 14 days](/licensing/) automatically, with no card and no email needed. The licensing page explains the limit per installation.

## Free setup call

Rather do it together? Book a [free setup call](https://www.tenuvault.com/setup-call?src=docs). It takes 30 minutes and is free on every plan, Community included. You share your screen and do every click, and we guide you through connecting your tenant and taking the first backup. We never sign in to your tenant, never ask for a password or a key, and do not record the call.

The same page opens from the app, in your default browser:

* **Book a free setup call** on the welcome screen.
* **Free setup call** at the top of the guided setup, while no tenant is connected.
* **Book a free setup call** in **Still waiting for Microsoft?**, next to the error of a setup or sign-in attempt, when chosen permissions are missing or their check fails before storage, and under a first backup that failed.
* **More** > **Support** > **Book a free setup call** in the sidebar, once a tenant is connected. During the guided setup, **Support** is at the top of the window.

The app only opens the link. See [Links that open in your browser](/security/data-flows/#links-that-open-in-your-browser).

## After your first backup

* [Back up Win32 installer content from Intune with free App Backup](/apps/app-backup/), separately from configuration backups.
* [Schedule backups](/backups/schedules/) so they run without you.
* [Save your recovery key](/security/encryption/) somewhere safe, if backups stay on this device.
* Add the other admins of the tenant with [Work with other admins in one tenant](/getting-started/multiple-admins/).
* Read [Security and privacy](/security/) to understand what TenuVault can access.
* Roll TenuVault out to other admins with [Deploy TenuVault in your organization](/deploy/).
