---
title: "Run your first backup"
description: Take your first backup, read its results and confirm it worked.
---

On **Connect**, choose **TenuVault app** when available or **Your own app registration**, then [sign in to your tenant](/getting-started/connect-tenant/). On **Check**, review access to Intune and any Entra ID areas you choose. Your first backup covers the areas your sign-in can read.

## Run it from the guided setup

On **Storage**, [choose where backups go](/getting-started/choose-storage/) and select **Start first backup**. On **First backup**, the progress bar shows what TenuVault is saving. Select **Cancel backup** to stop it.

When **Your first backup is done** appears, you can review the counts and duration, expand **See backup details**, or set up the options below. On a new installation, TenuVault may ask whether you want to share [setup diagnostics](/security/data-flows/#setup-diagnostics) below the result. Select **Go to dashboard** when you are ready to leave setup. On the Dashboard, **Turn on daily backups** (or **Set up automatic backups** on Community) opens Schedule, and **View backup** opens the saved backup. The first-backup card stays until you dismiss it or a second backup succeeds.

<figure class="docs-screenshot" data-focus="49.7 59.8 16.8 4.5">
  <a href="/images/screenshots/setup-first-backup.webp" aria-label="Open full-size screenshot of the first backup result for Contoso with a link to save the recovery key">
    <img src="/images/screenshots/setup-first-backup.webp" alt="The first backup result for Contoso with a link to save the recovery key" width="2048" height="1536" loading="lazy" decoding="async" />
  </a>
  <figcaption>For a local backup, select Save your recovery key before leaving this step. Keep the key away from your backups.</figcaption>
</figure>

The first backup uses the default scope, **Everything except apps**: policies, scripts, updates, enrollment and tenant settings. To include apps, run a manual backup with **Everything** from **Backup & Restore**, described below. See [What gets backed up](/backups/coverage/).

If you see **Run first backup** and want to do it later, select **Skip for now**. TenuVault opens the dashboard, and you can run the backup from **Backup & Restore** at any time.

If the first backup fails or you cancel it, select **Try again** to run it again, or **Go to Backup & Restore** to continue there. Under a first backup that failed or could not start, **Stuck here? Book a free setup call** opens the [free setup call](/getting-started/#free-setup-call) page in your browser. A backup you cancelled does not show it.

### Next steps

After a successful first backup, the step offers two things:

* **Turn on weekly backups** schedules backups on Sundays at 02:00 on Community. **Turn on daily backups** schedules backups at 02:00 on Pro and Enterprise. On Windows and macOS, scheduled backups can run after you quit TenuVault, while you are signed in to your computer. If you turn off **Run scheduled backups when TenuVault is closed** in **Settings > Background backups**, keep TenuVault running for schedules to run. Change the day and time later in **Backup & Restore**, **Schedule**. See [Schedule backups](/backups/schedules/).
* **Save your recovery key**, for backups on this device, if you have not saved it yet. Keep the file somewhere safe, such as your password manager. Without the recovery key, backups on this device cannot be read after a reinstall or on another computer. See [Save your recovery key](/getting-started/choose-storage/#save-your-recovery-key). For a tenant with Azure storage this step is left out, because Azure backups do not need the key.

When a schedule is already on or the key is already saved, the step says so instead.

Starting TenuVault when you sign in to your computer is off by default. To enable it, open **Settings > Background backups**.

## Run it from Backup & Restore

1. Open **Backup & Restore** and select the tenant.
2. Select **Run Backup**.
3. In **Back up &lt;tenant&gt;**, choose what to back up:
   * **Everything except apps**
   * **Everything**: also app details and assignments. Installer files are never included.
   * **Custom**: choose areas and individual types.
4. Optional: select **Also use this for automatic backups of &lt;tenant&gt;** to save this choice for scheduled backups.
5. Select **Start backup**.

For more on manual backups, see [Run a backup](/backups/).

<figure class="docs-screenshot" data-focus="76.3 73 18.5 15">
  <a href="/images/screenshots/backup-scope.webp" aria-label="Open full-size screenshot of the backup scope picker with Everything except apps selected for Contoso">
    <img src="/images/screenshots/backup-scope.webp" alt="The backup scope picker with Everything except apps selected for Contoso" width="1632" height="709" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the estimated item count below the scope options, then select Start backup.</figcaption>
</figure>

## Read the result

| Result | Meaning |
| --- | --- |
| **Backup completed successfully** | Every object in scope was saved. |
| **Backup completed with &lt;n&gt; warnings** | Most objects were saved, but some could not be read. **Details** lists the affected types and reasons. Older backups are kept because this backup is incomplete. |
| **Backup failed: no policies could be saved** | Nothing was saved. Open **Details** on the result or check the raw log for the first error. |
| **Backup failed: nothing could be read** | Every selected type was left out, for example for a missing permission or a product the tenant has no license for. The error names the main cause, and **Details** lists the reason per type. |

Below the result, TenuVault shows:

* **Policies saved**, **Types backed up** and **Duration**. Inventory such as groups and Autopilot devices is counted separately. If the run saved only groups, the first number shows **Groups saved**.
* Separate counts for missing access, read failures and save failures. **Details** groups affected types by service.
* every type that was backed up, with the number of objects saved
* **&lt;n&gt; types had nothing to back up**, which you can expand to see the types your tenant has none of
* **Show raw log**, the full technical log with **Copy log**, for support

The raw log ends with a summary such as **Backup completed: 214 policies in 1m 12s.** and shows times in your local time zone.

After a successful manual backup on Community, a line beside the completion result appears once per machine and describes backups in your own Azure storage account, which every admin with access sees, and longer retention, included in TenuVault Pro and Enterprise.

## Common problems on the first backup

| Message | Fix |
| --- | --- |
| **Skipped &lt;type&gt;: access was denied. The app registration may lack the permission or admin consent, or your Intune role may not allow it.** | Your app registration is missing a permission TenuVault uses or its admin consent, or your Intune role does not cover this type. Open the app registration in Microsoft Entra, go to **API permissions** and select **Grant admin consent for &lt;your tenant&gt;**, or run the setup script again. Then sign out of the tenant in TenuVault and sign in again. If every permission already shows **Granted**, check that your Intune role covers these items. See [Create the app registration manually](/getting-started/app-registration/#3-add-the-delegated-permissions). |
| **Could not read &lt;type&gt;** | **Details** shows the error Microsoft Graph returned. If it is an access error, check that your Intune role includes this type. |
| A banner asks you to sign in again | Your Microsoft session ended. Select **Sign in** in the banner, then run the backup again. |
| **You do not have write access to storage account &lt;name&gt; ...** | See [Storage errors](/getting-started/choose-storage/#storage-errors). |

## You are done

TenuVault is set up. Next:

* [Schedule backups](/backups/schedules/), if you did not turn on automatic backups in **Next steps**. Community tenants can back up weekly; Pro and Enterprise can also back up daily.
* On Windows and macOS, leave backups when TenuVault is closed enabled in [**Settings > Background backups**](/settings/#background-backups) to run schedules after quitting, while you are signed in to your computer.
* Learn how to [restore supported configuration](/restore/) and [detect drift](/drift/).

Once you have a successful backup, practice a restore before you need one in an incident: [run a recovery drill](/restore/recovery-drill/) (Pro and Enterprise), or restore an item as a copy.

## Related pages

* [Set up and schedule Microsoft Intune backups](https://www.tenuvault.com/guides/intune-backup-setup): the setup guide, on the product site
