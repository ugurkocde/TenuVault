---
title: Restore Intune configuration
description: Recreate Intune policies, replace them in place or restore unassigned copies.
---

## Coverage

The restore wizard supports eligible policies, settings and scripts from [Intune backups](/backups/intune/). Review [restore limitations](/restore/limitations/) for dependencies, masked values and types that require manual steps.

## Before you restore

Select a backup that includes the affected policies. Check that your admin role and delegated permissions allow the restore. Decide whether to restore assignments. A copy without assignments is useful for reviewing a policy before it applies to devices.

## Recover from a backup

Open **Backup & Restore**, select **Intune** in the **Service** filter and follow the [restore wizard](/restore/#open-the-wizard). Choose **Create copies** or **Replace in place** as supported for your selection. Review the destination, each action and any assignment changes before confirming. Follow the [Multi Admin Approval workflow](/restore/multi-admin-approval/) for protected policies.

## Apple automated device enrollment

Select the token in the original tenant and choose **Replace in place**. TenuVault never writes the token. If it is missing, upload it in Intune first. A replacement token must be the only one with the same Apple ID and token name.

Review the iOS/iPadOS and macOS profiles to create or update. Restore matches profiles by ID. On a replacement token it uses a unique exact name and platform match and creates a profile if there is no unique match. It leaves extra profiles alone. Check enrollment groups and the Company Portal VPP token before restoring. An unverifiable reference blocks the write.

Restore can set an existing profile as the default. For a newly created default, select it in Intune. Set local administrator passwords again in Intune because backups cannot recover them.

## Verify the result

Review the results and open the restored policies in Intune. Check settings and assignments, then run a new backup to capture the verified configuration.
