---
title: Intune configuration backups
description: Back up Intune settings, policies, apps, scripts, enrollment and tenant administration.
---

## Enable backups

Intune is preselected in setup. For an existing connection, open **Settings > Services and permissions**, choose the tenant and check the **Intune** switch under **Backup services**.

<figure class="docs-screenshot" data-focus="78.26 60.63 17.29 4.67">
  <a href="/images/screenshots/backup-intune.webp" aria-label="Open full-size screenshot of the Intune row under Backup services">
    <img src="/images/screenshots/backup-intune.webp" alt="Intune is on for Contoso Ltd, below the Entra ID and Conditional Access rows." width="2880" height="1712" loading="lazy" decoding="async" />
  </a>
  <figcaption>Expand Areas and access on the Intune row to review the permissions for each area. The results here are examples.</figcaption>
</figure>

## Coverage

Of the 65 Intune types in TenuVault 0.7, 41 are fully restorable, 11 are partly covered and 13 are record only. The current stable version, 0.6.6, covers 56 Intune types.

The [eleven Intune areas](/backups/coverage/#intune) include device configuration, compliance, endpoint security, scripts, Windows updates, apps and app protection, enrollment and tenant administration. The optional Windows 365 and Cloud PKI areas require TenuVault 0.7 or later. Supported assignment references are stored with the policies. Desktop and Azure Automation backups accept documented response wrappers for supported Intune policies and check the enclosed policy ID before saving.

### App details and installers

The default scope leaves out app details. Choose **Everything** or include **Apps** in **Custom** to save the settings and supported assignment references that Graph returns for each app. Check the backup result for any failed reads. Configuration backups do not download installer binaries.

Use [App Backup](/apps/app-backup/) for supported Win32, macOS PKG and DMG installer captures. Review the platform requirements and app settings before restoring. A macOS PKG can include pre-install and post-install scripts. A Win32 app can reference separate Intune-hosted install or uninstall scripts. App Backup can display readable scripts, but cannot restore those Win32 script references. A supported installer restore creates a new, unassigned app.

## Permissions and verification

Check [the Intune setup permissions](/security/permissions/#microsoft-graph) and the coverage status on the Intune row. Use a tenant role that can read the types you back up and write any types you restore. Backups can run manually, on a desktop schedule, or in [Azure Automation](/backups/cloud/).

## Restore

See [Restore Intune configuration](/restore/intune/) for recovery methods and assignment choices.
