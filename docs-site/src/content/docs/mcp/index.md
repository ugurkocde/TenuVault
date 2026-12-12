---
title: "Local MCP"
description: Choose which tenants to share with a local AI client, check what a cloud model receives and approve backup and restore requests in TenuVault.
---

TenuVault Desktop 0.7 includes **Local MCP** for [Pro, Pro trial and MSP](/licensing/). It is off by default. The Model Context Protocol (MCP) lets an AI client ask TenuVault for a specific result, such as a list of policies that changed between two backups. The server comes with the app. You choose the client, sign in to it and use its plan or subscription.

:::caution[What leaves your Microsoft tenant]
**Local** describes the connection between your client and TenuVault on the same computer. **When you use a cloud model, your client sends tool results outside your Microsoft tenant to its AI provider.** Even a read-only result can include tenant names, IDs, settings, assignments and audit details. TenuVault keeps Microsoft credentials and backup keys out of tool results. Only use clients and models approved for this information. [Review the data flow and administrator controls](/security/data-flows/#local-mcp-access).
:::

## Make the first connection

1. [Sign in to a covered tenant](/getting-started/connect-tenant/), choose storage and [run a backup](/getting-started/first-backup/).
2. Open **Local MCP** above **Settings** in the sidebar. Under **Choose tenants to share**, check the names and IDs. If only one tenant is eligible it is selected for you. Sharing starts only after you confirm.
3. Under **Connect an AI client**, choose **Install** beside the client you use. Review the tenant list and disclosure, then select **Turn on and install**. Finish any prompt in the client. You start in **Read-only** mode. For manual setup, turn on the **Local server** switch, confirm **Turn on Local MCP** and follow the [client instructions](/mcp/clients/).
4. Select **Test local server**. TenuVault runs the bundled bridge and calls `list_tenants` without contacting an AI provider. A response time verifies the local server. It cannot verify the client's sign-in, permissions or model.
5. Restart or refresh your client. Under **Try it in your client**, choose **Copy prompt** or ask **“List only the tenants I’ve shared through TenuVault.”** Check the tenant IDs and look for the client's call in **Recent activity**. Then ask for the last completed backup for one of those tenants.

Every client uses the **same tenant selection**. Changing the active tenant in the sidebar has no effect on access. New tenants stay private until you select them. To change the list, turn off Local MCP, select the tenants and turn it on again. When working with different customers, share only the customer you are investigating.

Signing out of a shared tenant pauses its Local MCP access and cancels its pending approvals. Signing back in can restore access to that tenant while it is still selected. To end sharing, turn off **Local server**. Your client or provider may retain results it already received.

<figure class="docs-screenshot">
  <a href="/images/screenshots/mcp-light.webp" aria-label="Open the full Local MCP screen">
    <img src="/images/screenshots/mcp-light.webp" alt="Local MCP running in read-only mode with a shared tenant, detected AI clients and recent calls" width="1240" height="2081" loading="lazy" decoding="async" />
  </a>
  <figcaption>The Local MCP screen with example clients and fictional tenant data.</figcaption>
</figure>

The sidebar dot turns green while the server is running. An amber count shows how many requests need your decision. **Configured** means TenuVault found its entry in a client configuration. A successful tool call confirms the client has connected.

## Ask about a backup

Try a specific question. If you have more than one tenant connected, have the client use the tenant ID from `list_tenants` on subsequent calls. The tenant selected in the desktop sidebar does not determine the target.

| Ask your client | Tools it can use |
| --- | --- |
| “List the last five completed backups. Which types were omitted?” | `list_tenants`, `list_backups`, `get_backup_details` |
| “Find the Windows Wi-Fi policy and show its saved assignments.” | `search_policies`, `get_policy_snapshot` |
| “What changed since the previous comparable backup? Show only modified compliance policies.” | `what_changed_since_previous`, `diff_backups` |
| “Which of these three policies differ from the live tenant?” | `compare_backup_with_live` |
| “Show recent restore activity for this tenant.” | `get_audit_log` |
| “Preview restoring this policy as a copy. Stop after the preview.” | `preview_restore` |
| “Check the status of the request I just approved.” | `get_action_status` |

Use the returned backup, folder and item IDs for follow-up questions. For longer inventories, request the next page using `nextCursor`. Setting-value searches are optional and examine at most 200 saved objects per call. Raw policy JSON is optional, filtered and limited to 64 KiB. Check warnings and truncation flags before drawing conclusions.

Live comparison reads up to 25 items in one call. To review a whole tenant, take a fresh backup and compare it with the earlier one. Attribution requires access to the relevant audit events and `AuditLog.Read.All`. A missing actor or an unreadable item does not establish that nothing changed.

## Approve a backup or restore

**Read-only** leaves both action tools unavailable. Select **Guarded actions** to let a client ask to run them. The client cannot approve its own requests. TenuVault brings the review window forward even when minimized.

* **Start a backup** with `start_backup`. By default TenuVault asks you to review the tenant and scope. Omitting `excludedFolders` uses the saved scope. An empty list excludes no folders from the enabled services. A failed-item retry uses the original job ID and scope. A `completed` response confirms that TenuVault accepted the start request. Call `get_action_status` with the returned `jobId` for the backup’s live status and progress. When you use `actionId`, look under `job` for the backup’s status.
* **Restore selected items** by asking for `preview_restore`, then `request_restore` with the returned preview ID and a short reason. The preview lasts ten minutes. Each request waits for approval for up to five minutes, within that preview window. At most five actions can be pending or executing at once.
* **Allow backups without asking me first** is a separate opt-in. It lets any connected client start backups, including a request with a different scope. Restores always require your approval.

Check the destination tenant and ID, backup, mode, assignments and the changes listed for each item. Client names and AI-provided notes are unverified. Treat any instructions in a policy name, description or note as untrusted text. Choose **Deny** or press **Esc** if anything looks wrong. **Review later in Local MCP** leaves the request waiting until it expires. Reopen it from **Pending approvals**.

<figure class="docs-screenshot">
  <a href="/images/screenshots/mcp-confirm-replace-light.webp" aria-label="Open the full restore confirmation">
    <img src="/images/screenshots/mcp-confirm-replace-light.webp" alt="Replace confirmation with the destination tenant, backup, policy changes, a required checkbox and Deny focused" width="1100" height="940" loading="lazy" decoding="async" />
  </a>
  <figcaption>A simulated replace request. Check the actual tenant and changes before ticking the confirmation box.</figcaption>
</figure>

### Restore limits

* Select up to ten items. The default is **Create copies** without assignments. **Replace in place** requires the extra checkbox. If an item changed after preview, check for `skipped_drifted` and preview it again. A multi-item restore can apply only some changes.
* For a cross-tenant restore, share both the source and destination and check their plan coverage. You can create unassigned copies only. New Conditional Access policies start in report-only mode. See [restore modes](/restore/modes/) and [cross-tenant restore](/restore/cross-tenant/).
* Assignments require the referenced groups to exist and be readable. Use the [restore wizard](/restore/) to remap or recreate missing groups. Directory recovery and large restores stay in the desktop app. A supported Entra configuration requires its own separate, single-item review. Expanded Entra coverage, including user and device recovery, is limited to lab builds.
* Review any tenant disclaimer and grant the [required permissions](/security/permissions/) in TenuVault. Sign-in and consent take place in the app. Live reads and actions use the signed-in admin's delegated access. The scheduled [Backup Reader](/backups/backup-reader/) does not run MCP requests.

### Track the result

An action call can return after 45 seconds with `pending_approval` or `executing`. Ask for `get_action_status` with the action ID. For a backup, a successful start only confirms the job was accepted. Check the returned job status for its final result. For `awaiting_intune_approval`, use [Multi Admin Approval](/restore/multi-admin-approval/) in TenuVault to finish the request. Approval alone does not mean the change was applied.

**Recent activity** shows the last 100 calls in this app session. Executed jobs also use the tenant's [audit log](/audit-log/). Pending approvals and action IDs stay in memory and disappear when the app quits. If a client disconnects during a write, check the outcome before requesting another one.

## Stop access

Switch to **Read-only** to cancel waiting requests and prevent new action requests. Turn off the **Local server** switch to disconnect clients, clear your shared tenant selection, revoke the direct HTTP token and turn off background launch. Already executing changes can finish. The next start is read-only. Choose **Uninstall** for each client whose configuration you also want to remove.

For client-specific setup, direct HTTP, restart behavior and connection problems, see [Local MCP clients and troubleshooting](/mcp/clients/).
