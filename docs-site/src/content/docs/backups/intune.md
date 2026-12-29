---
title: Intune configuration backups
description: Back up Intune settings, policies, apps, scripts, enrollment and tenant administration.
---

## Enable backups

Intune is preselected in setup. For a connected tenant, open **Settings > Services and permissions** to check or change its Intune switch.

<figure class="docs-screenshot" data-focus="42.2 93.4 13 3.8">
  <a href="/images/screenshots/backup-intune.webp" aria-label="Open full-size screenshot of the Intune card in Services and permissions">
    <img src="/images/screenshots/backup-intune.webp" alt="Intune is on for Contoso Ltd, with separate backup and restore permission results and an Areas and access control." width="2880" height="1808" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the Intune switch for the selected tenant. Expand Areas and access to review each area’s permissions. The results here are examples.</figcaption>
</figure>

## Coverage

Of the 65 Intune types in TenuVault 0.7, 41 are fully restorable, 11 are partly covered and 13 are record only. The current stable version, 0.6.6, covers 56 Intune types.

The [eleven Intune areas](/backups/coverage/#intune) include device configuration, compliance, endpoint security, scripts, Windows updates, apps and app protection, enrollment and tenant administration. The optional Windows 365 and Cloud PKI areas require TenuVault 0.7 or later. Supported assignment references are stored with the policies. Desktop and Azure Automation backups accept documented response wrappers for supported Intune policies and check the enclosed policy ID before saving.

The default scope leaves out app details. Choose **Everything** to include them, or use **Custom** to choose types. Use [App Backup](/apps/app-backup/) to capture supported Win32 installers separately.

## Permissions and verification

Check [the Intune setup permissions](/security/permissions/#microsoft-graph) and the coverage status on the Intune card. Use a tenant role that can read the types you back up and write any types you restore. Backups can run manually, on a desktop schedule, or in [Azure Automation](/backups/cloud/).

## Restore

See [Restore Intune configuration](/restore/intune/) for recovery methods and assignment choices.
