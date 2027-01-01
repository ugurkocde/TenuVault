---
title: "Audit trail"
description: See what TenuVault did for a tenant, who did it and whether it worked, and export the history.
---

Open **Audit trail** to review operations TenuVault recorded for the selected tenant. The **Intune audit archive** in Backup Details contains a separate set of events from Microsoft. For changes made outside TenuVault, consult the Microsoft Entra and Intune audit logs.

Every plan records operations. Without trail access, **Recent activity** opens up to five recent runs from backup history. Select a run to open the backup. This list does not read audit storage.

An operation started through the [Local MCP](/mcp/) uses the same audit trail. The MCP client receives an action ID for correlation. Client names and AI-provided reasons are unverified and stay out of the tenant audit entry. Read requests, denials and expired requests appear in **Local MCP → Recent activity** for this app session.

## What is recorded

| Action | Event type | Recorded when |
| --- | --- | --- |
| Complete backup | BACKUP_COMPLETED, BACKUP_FAILED or BACKUP_CANCELLED | A manual, scheduled, tray, Backup Reader or cloud backup run ends |
| Start backup | BACKUP_STARTED | The shared Windows service starts a backup, or an older desktop version recorded a start request |
| Export audit trail or Intune audit archive | CONFIG_EXPORTED | The export starts and ends. For the trail, success means the file was generated. For the archive, the save dialog reports the result. |
| Clean up audit trail | CONFIG_UPDATED | The cleanup starts and ends, including the cutoff and number of entries removed when available |
| Change a license | CONFIG_UPDATED | Activation, replacement, removal, tenant release, trial start or a sharing change |
| Change backup settings | CONFIG_UPDATED | Personal or shared schedule changes, retention, or storage changes |
| Change access | CONFIG_UPDATED | Sign-in method, app sign-in, Backup Reader removal, service access or MCP settings change |
| Failed write | CONFIG_UPDATED | A protected desktop write fails validation or encounters a technical error |
| Delete recovery drill copies | DRILL_COPIES_DELETED | A cleanup attempt finishes, including copies kept |
| Send change report | REPORT_SENT | A manual or automatic change report is sent successfully |
| Refused operation | SECURITY_PERMISSION_DENIED | A protected write or export reaches the desktop request guard and is denied |
| Download backup | BACKUP DOWNLOADED | You download a backup as a ZIP file |
| Restore backup as policy copies | RESTORE COMPLETED or RESTORE FAILED | A restore with **Create copies** ends |
| Restore app backup | RESTORE_COMPLETED or RESTORE_FAILED | An [App Backup restore](/apps/app-backup/) records the app metadata and installer publication result |
| Restore backup in place | RESTORE COMPLETED or RESTORE FAILED | A restore with **Replace in place** ends |
| Revert policy to the backed-up version in place | POLICY REVERTED | **Revert** or **Recreate** on the Drift Detection page |
| Restore policy as an unassigned copy | POLICY RESTORED | **Restore as copy** or **Restore previous version as copy** on the Drift Detection page |
| Create unassigned baseline policy | POLICY CREATED | A policy is created from [Framework coverage](/baselines/frameworks/), one entry per policy |
| Deploy OpenIntuneBaseline policies | POLICY CREATED | An [OpenIntuneBaseline](/baselines/quick-start/) deployment ends, with the counts of created, updated, skipped and failed policies |
| Reset OpenIntuneBaseline policy drift | POLICY RESTORED | **Fix drift** ends after a run to create an unassigned policy or replace an existing policy |
| Undo OpenIntuneBaseline run | POLICY REVERTED | An OpenIntuneBaseline deployment or drift fix is undone |
| Apply change set | CHANGE_SET_APPLIED | An apply of a reviewed change set ends in promotion, a baseline upgrade, a custom baseline deployment or standard adoption, with the counts of verified, failed, uncertain and not attempted operations |
| Roll back change set | CHANGE_SET_ROLLED_BACK | An apply of a rollback change set ends, with the same operation counts |
| Approve change set | CHANGE_SET_APPROVED | A reviewer approves a change set's reviewed content and target state, with the recorded actor and decision. Nothing is written to the tenant |
| Reject change set | CHANGE_SET_REJECTED | A reviewer rejects a change set that was not applied, with the recorded actor and decision |
| Review hygiene finding | GOVERNANCE_FINDING_REVIEWED | A finding in Conflicts and hygiene is acknowledged, marked false positive, or reopened, with the decision |
| Document or revise customization | GOVERNANCE_CUSTOMIZATION_RECORDED | An organization customization is documented or revised in Governance, with its record reference |
| Retire customization | GOVERNANCE_CUSTOMIZATION_RETIRED | An organization customization is retired, with its record reference |
| Start standard adoption | GOVERNANCE_STANDARD_ADOPTED | An adoption of a golden standard is started for this customer tenant. Applying it later is recorded as a change set apply |

The desktop groups repeated refused or failed writes for the same tenant, actor, route and outcome within one minute. The count shows how many attempts occurred. The first-use disclaimer and sign-in prompt do not count as denials.

The result field can contain **SUCCESS**, **FAILURE**, or **PARTIAL** for a cancelled backup or when a restore, deployment or change set apply worked for some items and not for others, or left an operation uncertain. Severity is separate from the result. For example, a failed validation can have **INFO** severity, a partial restore can have **WARNING**, and a denied write can have **ERROR**. A **BACKUP_CANCELLED** event records **PARTIAL** with **INFO**.

Restore events can show changed top-level policy fields and verified Settings Catalog definition IDs. For in-place restores, the setting list shows the IDs that differ from the live policy. When Microsoft Graph cannot verify a definition ID, the event shows the parent settings field. Audit records field names and setting IDs, without their values.

The **Actor** column shows the signed-in administrator, Backup Reader service principal or cloud managed identity that ran the job. Read-only drift scans, including opening Drift Detection and **Check all**, no longer add audit events. Earlier drift check events remain readable.

:::note
Automatic backups that TenuVault refused to run because of the license are not in the audit trail, because the tenant's storage is not opened without a license. They are listed on the **Schedule** tab. See [Schedule backups](/backups/schedules/#license-and-plan-checks).

Backup Reader and cloud backups record the same run ID in backup metadata and the audit event. Their Microsoft Entra sign-in histories can group several runs that reused a token. If Azure Automation restarts a cloud job, the restarted job runs a new backup. An earlier attempt with a start checkpoint and no terminal audit event appears as **Uncertain** once audit storage can be checked.
:::

## Where the log is stored

The audit trail lives in the tenant's backup storage, in a container named `audit-logs`, with one file per event grouped by UTC day:

* **This device:** encrypted like the backups.
* **Your Azure storage account:** stored as plain JSON. Anyone with read access to the container can read it.

Audit events are recorded for every plan. Viewing, exporting and cleaning them up requires [audit trail access](#plan-requirements). In Azure, the app only displays and exports entries stamped with the selected tenant ID. Open **Not assigned to a tenant** to review unstamped entries across all dates. They stay out of tenant exports. If any files cannot be read, the list reports how many and shows the total from readable files. In a tenant’s own local storage, older entries without a tenant ID remain readable. After a downgrade or when a license ends, the recorded history stays in the tenant's storage.

Backup retention does not delete audit events. If you change where a tenant's backups go, the audit trail shown is the one in the newly selected storage.

Framework coverage policy creation records are written to the tenant’s configured storage. When Azure storage is shared, every producer with the audit writer role can read and add entries in that container. The app filters the selected tenant’s history by tenant ID.

### Events that could not be saved yet

TenuVault attempts to queue events before delivery. A failed recording does not stop the operation. A full, damaged or unavailable queue can leave gaps. TenuVault isolates damaged queue items and retries saving failure notices. It can group recording failures from the same source within an hour. A gap survives a restart only if the local store accepts the record. An administrator can select **Accept** to dismiss the notice. TenuVault records who accepted it and when. The gap stays in **Storage and retention** and in every export. The Windows service has its own encrypted retry queue and checkpoints, separate from the desktop waiting count. Before the first storage selection, operations wait in the tenant’s queue. Releasing a tenant that was never saved creates no event. The desktop retries in the background, including after restart. Refreshing **Audit trail** can retry pending desktop entries in the selected tenant. When writing directly to storage, Backup Reader retries use the Reader registration that ran the backup. The page shows the number of events waiting for delivery:

* If they "are kept encrypted on this device", keep this installation until they are saved.
* If they "are held in memory for this session", keep TenuVault open until they are saved.

<!-- nightly-0.7 -->

With [Windows service roles](/getting-started/multiple-admins/#give-each-admin-a-role), Auditors and Administrators can open **Shared administration > Activity**. Check the Windows SID, action, result and assignment changes, including sensitive permissions. Activity groups repeated refusals, failures and desktop reports by Windows account, action, result and minute. They have separate storage from successful service changes. Service operations use the source `windows-service`.

For a desktop submission, check the verified Windows SID and the time the service received the entry in **Actor**, the entry details or an export. The event time and Microsoft identity come from the desktop. An offline desktop can deliver an earlier event later. The service verifies the submitting Windows account only. Backup Reader jobs submitted by a desktop show **Desktop Backup Reader** and the source `desktop`. The service’s own jobs use **Backup Reader service principal**. If the service permanently rejects an invalid entry, the desktop keeps it in encrypted quarantine and reports a queue gap. Other entries continue to be delivered. Temporary failures stay in the retry queue. Open shared history directly. **Copy service history** is unavailable.

For local shared backups in operators mode, import the recovery key and copy service history into each operator profile. Each profile tracks its own last copy. Use **Copy service history** when the service and this profile use the same local storage and the profile has never copied the history or the service has delivered newer entries. A local copy cannot add entries to an Azure trail. Check **Storage and retention** for storage differences. A future copy time is ignored. Waiting entries must be recovered first. An unknown queue or skipped audit files prevent the copy time from advancing. Skipped backup folders are counted separately. Existing entries are verified and kept. In shared administration, **Recover waiting entries** retries delivery to the original account before moving remaining events to current storage. Moved events retain the original account name. Recovery remains available after the license lapses. An interrupted run may stay **Uncertain** if its final outcome cannot be read. A failed delivery stays queued and does not stop recovery of other entries.

Replaying an event keeps its original ID and date. The table, totals and exports count it once. The backup outcome remains available while audit delivery is pending. For cloud jobs, check [cloud backup status and replay](/backups/cloud/#audit-events-and-replay).

## View the audit trail

Select a tenant and open **Audit trail**. Check the tenant and storage account above the list. The last successful read tells you when the app received the list. The notice offers actions for confirmed waiting entries in the service or cloud, local service history that needs copying and known gaps awaiting acceptance. Check **Storage and retention** for unavailable sources, the last confirmed counts, unstamped entries, incomplete details and unreadable files. A linked cloud backup may have no status before its first run.

**Integrity not verified** means that the app cannot establish that the stored history is complete or unchanged. People with sufficient storage permissions can change or delete files. A shared account identifies the account used, which may not identify an individual.

## Find events

The list opens on the last seven UTC days. Both date pickers use UTC. Choose a range of up to 90 days per query. Timestamps are in UTC. Hover over one for local time. Use **Needs review** for unsuccessful results and warnings or errors. Search by actor, action, resource or event ID, or filter by event type, severity and result. Search checks the event summary before loading separate detail pages.

<figure class="docs-screenshot" data-focus="23.2 25.8 12.5 6.1">
  <a href="/images/screenshots/audit-log.webp" aria-label="Open full-size screenshot of the Audit trail filters">
    <img src="/images/screenshots/audit-log.webp" alt="Recorded activity for Contoso with All and Needs review above three example operations" width="2800" height="1880" loading="lazy" decoding="async" />
  </a>
  <figcaption>Select Needs review to narrow the list to unsuccessful results, warnings and errors. The example shows all recorded operations in the selected period.</figcaption>
</figure>

Select an action to inspect the actor, source, trigger, result and event ID. Related entries share an operation ID and fall within the selected period. Older records can lack these fields. A missing detail page leaves the summary visible with a warning.

## Export the audit trail

Every export and the MCP audit response contain **Coverage**. This describes what this profile knows. It does not certify completeness.

* The desktop count is the number waiting now, even when you select past dates. For the shared service, check when this profile first saw it, its storage, the last delivery time and, for local service storage, the last history copy in this profile. A null copy time means this profile has no valid copy time.
* Service and cloud facts show connection or link status, whether the queue could be read, the last confirmation and the count then. An unavailable count is unknown. A previous confirmation can predate disconnection. After an upgrade, “in use before” gives an upper bound on when this profile first used the service. Cloud counts are lower bounds and already include older pending receipts. A partial scan and unchecked older receipts are reported separately.
* The read counts describe excluded unstamped entries, incomplete details and unreadable files. MCP reports additional pages separately.
* Known gaps include recording failures, damaged queues and a source disconnected or replaced with entries waiting or an unknown count. Loss of group access leaves an unknown count. Damage without a known owner is reported for each tenant on the device without identifying other tenants. Gaps include the source, count and time range when known, discovery time and any acceptance. Changing dates or accepting a gap never removes it.

CSV begins with notice, tenant, export time, Coverage (one multiline cell with English text and UTC dates) and filter rows. A blank line separates them from the original nine columns (Timestamp, Operation, Event type, Actor, Affected scope, Outcome, Severity, Correlation ID, Details). Event ID is appended. Outcomes use sentence case, including Succeeded for completed jobs and Partial for jobs with warnings. Both CSV and JSON count unstamped entries excluded in the period and exported entries with incomplete details.

Choose **Export evidence** and select JSON or CSV. Both formats include all matching entries across pages, the tenant ID, export time, filter summary and pending delivery information. Free-text searches are represented by a fingerprint to avoid including sensitive search text. Exports omit credentials and policy payloads. Treat the files as sensitive because they can identify people and resources.

## Cleanup

Under **Storage and retention**, choose **Remove entries older than 90 days**. Check the count and cutoff before confirming. Cleanup checks file modification time. Copied service entries must also have an old event date. For a future event timestamp, the source file date determines eligibility. Older copies without a source date use the local file date.

Preview and cleanup check the entry file and its detail pages before counting or removing the entries. If any of these files contains invalid JSON or TenuVault cannot decrypt its contents on this device, cleanup keeps the entry file and all its pages, counts the file once as unreadable and continues. A damaged local file header can prevent TenuVault from listing the files at all. Cleanup skips missing files and counts other unreadable recent local entry files as skipped. Other read errors stop cleanup.

Cleanup keeps entry files with missing or mixed tenant IDs. It removes only detail pages for the selected tenant, then removes the entry file. For copied service entries, it first saves an encrypted receipt in this profile so another copy cannot restore the removed entries. If it stops partway through, review the result and retry. The cleanup itself is recorded separately. It does not remove archived Microsoft events inside backups.

## Plan requirements

<!-- nightly-0.7 -->

| Feature | Community | Pro | Enterprise |
| --- | --- | --- | --- |
| Record TenuVault operations and open recent backups | Yes | Yes | Yes |
| View, search, export and clean up the audit trail | No | Existing grants | Yes |
| Capture and export the Intune audit archive | No | Existing grants | Yes |

In 0.7.0, new subscriptions need Enterprise for audit access. See [existing Pro terms](/licensing/#existing-pro-and-msp-subscriptions) for subscriptions, one-time purchases and manually issued licenses. Paid access can continue offline for up to 14 days after the last successful license check.

## Archived Intune audit events

With [audit trail access](#plan-requirements), configuration backups also save the tenant's Microsoft Intune audit events. In [cloud backups](/backups/cloud/#archive-the-intune-audit-log) this is off until you turn it on in the setup. Open **Backup & Restore**, select a backup in the timeline, and look under **Backup Details > Contents > Intune audit archive**. The entry shows the time window queried and the number of events saved in that backup. Use **Export archive (JSON)** for the complete archived records or **Export CSV** for a spreadsheet with the time, activity, result, actor and affected resources.

The first backup with an archive asks Intune for up to 365 days of available history. Later backups start 30 minutes before the last saved archive ended to pick up late arrivals. Events already stored in overlapping backups are skipped, so keep the backups covering the dates you want to retain. When two backups that both archive run at the same time, usually only one of them saves the events: the one that started first, or the later one when it finished earlier. If both look for the last archive at the same moment, both can save the same events. One backup saves up to 16 MB of events; when there are more, the next backup continues where it stopped. If Intune stops answering partway, the events read so far are saved and the next backup continues from there. Microsoft also limits how often the audit log can be read in a short time, so a tenant with many changes can need several backups to save its first year. Back up such a tenant daily or weekly, because a monthly schedule may not keep up. If nothing new could be read, the backup reports **Intune audit log not archived** and the next run picks up from the last saved window. Microsoft can only return the events it still retains.

Each backup stores the archive as `AuditEvents/auditEvents.json`. On-device backups encrypt it with the other files. Azure backups store it as JSON in the backup container. It can include actor identities and the values Microsoft recorded as changed, so access follows the backup's storage permissions. Backup retention applies to these archive files. The cleanup option on the **Audit trail** page manages TenuVault's operation history in the separate `audit-logs` container.

## Related pages

* [Intune audit logs or a backup](https://www.tenuvault.com/compare/intune-audit-logs-vs-intune-backup): what Microsoft's audit logs record and what they cannot restore, on the product site
* [Drift detection](/drift/)
