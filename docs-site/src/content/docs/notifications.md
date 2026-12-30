---
title: "Alerts"
description: Get backup, restore, drift, Intune and Conditional Access change alerts in Teams, by email or webhook, for the policies you pick, with the names of the settings that changed, on this computer or from Azure while it is off.
---

Notifications tell you when a backup fails or misses its time, when a restore only partly succeeds, when drift is found between backups, when something changed in Intune or Conditional Access, and when the Backup Reader certificate, the Apple MDM push certificate, an Apple VPP token, an iOS app provisioning profile or the Azure watcher needs attention. You set them up on the **Alerts** page in the sidebar, for the tenant selected there. It has four tabs: **Alerts** (what is sent where), **Channels** (Teams, email, webhooks, syslog over TLS and this computer, with the Teams card layout), **Change watching** (the Intune and Conditional Access audit logs) and **Deliveries** (what was sent, failed or is waiting to retry). **Settings** > **Notifications** links there. Notifications are a Pro feature. Turning a channel off or removing it always works, on every plan.

Nothing is sent until you add a channel and an alert. A **channel** is a destination. An **alert** picks which events go to which channels, and for Intune and Conditional Access changes, which changes: for example only updates to one compliance policy, each in its own message with the names of the settings that changed.

**Fastest start: Set up alerts.** While a tenant cannot send yet, the **Alerts** tab starts with a setup card that says what is missing. **Set up alerts** walks through four short steps: where alerts go (this computer, a Teams channel, email, or a destination you already have), what should alert you (the recommended set is ticked: backup and restore problems, policies deleted or unassigned, and Conditional Access changes, but not successful backups), whether alerts should also run from Azure while this computer is off, and a review. **Turn on alerts** then creates the destination and the alerts, turns on the change watching they need (every 15 minutes, TenuVault's own changes ignored) and sends one test message. The destination step lets you choose whether the channel includes who made each change. Everything it creates is an ordinary channel, alert and change watching setting, editable in the same tabs at any time. Webhooks, group recipients, several destinations, one policy or one setting, and the Teams card layout stay one click deeper in those tabs, as described below. If a step fails halfway, the setup says what was already saved and trying again continues without duplicates: alerts it recognizes by their name are kept. A test that cannot be delivered, for example because `Mail.Send` is still missing, does not undo the setup.

<figure class="docs-screenshot" data-focus="8.1 30.7 34 4.3">
  <a href="/images/screenshots/alerts-setup.webp" aria-label="Open full-size screenshot of the recommended alerts">
    <img src="/images/screenshots/alerts-setup.webp" alt="The What alerts you step has backup and restore problems, deleted or unassigned policies and Conditional Access changes selected" width="1440" height="1437" loading="lazy" decoding="async" />
  </a>
  <figcaption>Review the recommended events before continuing. The first option covers missed backups and partial restores.</figcaption>
</figure>

For the recovery options behind restore alerts, see the overview of how to [restore Intune policies](https://www.tenuvault.com/intune-restore).

## Shared Windows service notifications

<!-- nightly-roles -->

**Alerts** and change watching belong to your Windows profile. An Administrator sets up [service notifications](/getting-started/service-roles/#set-service-notifications) separately under **Shared administration > Notifications**. The service can send backup results, copy failures and certificate warnings to webhooks or Teams workflows while everyone is signed out.

An Administrator must update or pause the Azure watcher for a tenant with roles. Until they update it, the watcher keeps sending the previous alerts. Deploying it from TenuVault also requires Restore Operator for both workloads and the usual Azure permissions.

## Events

| Event | When it fires | Default severity |
| --- | --- | --- |
| Backup failed | A backup saved nothing, or could not be read | Critical |
| Backup completed with warnings | A backup saved policies but some items could not be read | Warning |
| Backup succeeded | A backup finished cleanly (opt in per alert) | Info |
| No recent backup | The Azure watcher finds no backup newer than your threshold (backups a cloud run reported as failed do not count) | Critical |
| Cloud backup failed, completed with warnings or succeeded | A [cloud backup](/backups/cloud/) run in Azure ends; the Azure watcher sends it on its next run | Critical, warning or info |
| Scheduled backup missed its time | TenuVault starts more than an hour after a scheduled backup was due (it was closed or the computer was off) and runs it now; once per slot | Warning |
| Restore completed, partial or failed | A restore finishes | Info, warning or critical |
| Drift detected | A drift scan finds changes between two backups | Warning when something was deleted, else info |
| Intune changes | Change watching sees new Intune audit events | Warning when something was deleted or unassigned, else info |
| [Mass Intune policy change](#mass-intune-policy-change) | A single audit check or backup comparison meets a policy count threshold | Critical |
| Conditional Access changes | Change watching sees new Conditional Access policy, named location or authentication strength changes | Warning when something was deleted, else info |
| Certificate, token or profile expiring | A scheduled backup checks the Backup Reader certificate. Any desktop backup, manual or scheduled, checks the Apple MDM push certificate, Apple VPP tokens, iOS app provisioning profiles and active or expired Cloud PKI certification authorities it records. For each item and expiry date, alerts are sent once at the 30-day threshold, once at the 7-day threshold and once when the item has expired. Each alert includes the item name and expiry date and omits the Apple ID. Cloud backups do not send this alert. | Warning within 30 days, critical within 7 days or after expiry |
| Watcher stale | An Azure watcher owns change alerts and its heartbeat is older than 3 hours, or missing; once per stale period | Critical |

Health review findings keep their own endpoints on the Health review screen and are unchanged.

## Channels

### This computer

A system notification on this computer. It only appears while TenuVault runs, including in the tray.

### Webhook

TenuVault posts a JSON event to an https address you control, for example a ticketing system, Slack incoming webhook or your own automation. The body is one event object with the schema name `tenuvault.notification/v1`. It carries names, object ids, counts, statuses, timestamps and the names of changed settings. It never carries policy content, setting values, credentials or audit request bodies. The fields of change events are listed under [Webhook fields for changes](#webhook-fields-for-changes).

Choose one optional protection:

* A static secret header, sent with every request.
* Request signing: every request gets an `X-TenuVault-Timestamp` header (unix seconds) and an `X-TenuVault-Signature` header with the hex HMAC-SHA256 of `timestamp + "." + raw body`, keyed with your secret. Signing uses the secret only as the HMAC key and never sends it in a header. Every request also carries `X-TenuVault-Event-Id`, the same `eventId` as in the body, so your receiver can drop duplicates.

Webhook and Teams Workflows URLs must use public HTTPS addresses in the desktop app and Azure watcher. Both refuse embedded credentials, localhost and private network addresses. The check uses the literal hostname and does not resolve DNS.

#### Send to a log platform

**Send to** picks where the webhook posts. For the steps on both sides, see [Send alerts to a SIEM](/siem-webhooks/). A preset fills in the secret header and the body format for you. It never holds a secret: you paste the token or key yourself, and it stays on this computer like any webhook secret.

| Send to | Address | Secret | Body formats |
| --- | --- | --- | --- |
| Generic webhook | Any public https address | Optional header of your choice, or signing | Standard JSON (default), Flat JSON, CEF |
| Splunk HEC (raw) | `https://<host>:8088/services/collector/raw`, on Splunk Cloud `https://http-inputs-<stack>.splunkcloud.com/services/collector/raw` | HEC token in `Authorization`. Paste the token alone; TenuVault sends `Splunk <token>` | Flat JSON (default), CEF, Standard JSON |
| Datadog | `https://http-intake.logs.<site>/api/v2/logs`, for example `datadoghq.com` or `datadoghq.eu` | API key in `DD-API-KEY` | Flat JSON |
| Sumo Logic | The address of an HTTP Logs and Metrics Source | None: the address is the credential, so keep it private | Flat JSON (default), CEF, Standard JSON |
| Elastic Agent | The address of the Custom HTTP Endpoint Logs integration | A secret header, `X-Elastic-Secret` by default. Set the same name and value in the integration | Flat JSON (default), Standard JSON |

A secret needs a header name that nothing else uses. TenuVault refuses `X-Splunk-Request-Channel`, every name that starts with `X-TenuVault-`, and standard names such as `Host`, `Range` or `Date`.

Datadog gets each event as a log with `ddsource` and `service` set to `tenuvault`, `ddtags` with the tenant id and event type, the title as `message`, and `source` renamed to `eventSource`, because Datadog reserves `source`.

**Body format** decides what the request body is:

* **Standard JSON**: the full event, schema `tenuvault.notification/v1`, as described above. Channels set up before body formats existed keep sending exactly this.
* **Flat JSON**: one flat object per event with no nested lists, easy to index. See [Flat JSON fields](#flat-json-fields).
* **CEF**: one ArcSight Common Event Format line, sent as `text/plain`. See [CEF fields](#cef-fields).

Request signing is offered for a generic webhook, works with every format and covers the exact body that is sent. Log platforms check their own header instead. When you change **Send to** or the address, TenuVault asks for the secret again and never sends the stored one to another platform or address. **Send test** and **Preview event** use the channel's format, and **View** on the **Deliveries** tab shows a webhook delivery as it was sent, even after you changed the channel: the body byte for byte and the headers, with secrets and the path of the address hidden. When the channel no longer includes who made each change, the names are left out and the view says so.

#### Flat JSON fields

| Field | Value |
| --- | --- |
| `schema` | `tenuvault.notification.flat/v1` |
| `eventId` | The event id, the same on every retry and in the `X-TenuVault-Event-Id` header |
| `eventType` | The event type, for example `backup.failed` or `intune.change` |
| `severity` | `info`, `warning` or `critical` |
| `tenantId` | The tenant id |
| `tenantName` | The tenant name, or `null` when unknown |
| `occurredAt` | When it happened, ISO 8601 in UTC with milliseconds |
| `title`, `summary` | The title and summary of the event |
| `source` | `desktop` or `azure-watcher` |
| `test` | `true` for a test send, else `false` |
| `itemCount` | How many lines the event lists |
| `moreCount` | How many further lines were left out |
| `items` | The listed lines as one text, separated by `; `, at most 2,000 characters (UTF-16 code units), ending in `(+N more)` when lines were left out |
| `detail_<name>` | One field per detail line of the event, named after its label in lower case with other characters as `_`, for example `detail_policies_saved`. A repeated name gets `_2`, `_3` |

#### CEF fields

The header is `CEF:0|UgurLabs|TenuVault|<version>|<event type>|<title>|<severity>`, where the version is the app version, or the runbook version when the Azure watcher sends it. Severity maps `info` to 3 (Low), `warning` to 6 (Medium) and `critical` to 9 (Very-High).

| Key | Value |
| --- | --- |
| `rt` | When it happened, in milliseconds since 1970 |
| `externalId` | The event id |
| `cat` | The event family, for example `backup`, `restore`, `drift` or `intune` |
| `msg` | The summary |
| `cnt` | Lines listed plus lines left out, when the event has lines |
| `cs1` (`cs1Label=Tenant ID`) | The tenant id |
| `cs2` (`cs2Label=Tenant name`) | The tenant name, when known |
| `cs3` (`cs3Label=Source`) | `desktop` or `azure-watcher` |
| `cs4` (`cs4Label=Details`) | The detail lines as `Label: value` pairs separated by `; ` |
| `cs5` (`cs5Label=Items`) | The listed lines, as in flat JSON |
| `cs6` (`cs6Label=Flags`) | `test` for a test send, `truncated` when the line was shortened, or `test,truncated` |

In header fields, `\` is sent as `\\` and `|` as `\|`. In extension values, `\` is sent as `\\`, `=` as `\=` and a line break as `\n`. One line is at most 4,096 bytes in UTF-8, the default payload limit of QRadar. When an event is longer, TenuVault leaves out lines from the end first, then detail lines, then shortens the summary and finally the title, and sets `cs6` to `truncated`.

### Teams channel (Workflows)

Teams notifications use a Workflows incoming webhook, the supported replacement for the retired Office 365 connectors:

1. In Teams, open the channel that should receive alerts, open its **Workflows** and choose the template that posts to the channel when a webhook request is received.
2. Name the workflow and copy its URL.
3. In TenuVault, add a **Teams** channel and paste the URL.

Messages arrive as an Adaptive Card posted by Workflows: a header tinted by severity (red for critical, amber for warning) with a **Critical**, **Warning** or **Info** label, then the event title, summary, details and changed items, with readable UTC times. Intune change digests end with an **Open the Intune admin center** button, a fixed Microsoft address like the one in email. Good to know: the workflow belongs to the person who created it and stops when that account is disabled, and tenant policies for the Workflows app can block it. If a test message fails, the channel shows the answer it got.

<figure class="docs-screenshot" data-focus="5.1 22.4 21.1 3">
  <a href="/images/notifications/notifications-teams.png" aria-label="Open full-size screenshot of the Teams change digest">
    <img src="/images/notifications/notifications-teams.png" alt="Teams Workflows card for Contoso showing twelve Intune changes across eleven lines" width="950" height="1657" loading="lazy" decoding="async" />
  </a>
  <figcaption>The Changes count includes repeated edits. Two updates to the same BitLocker policy share a line in this example.</figcaption>
</figure>

<figure class="docs-screenshot" data-focus="4.4 59.9 28.8 13.6">
  <a href="/images/notifications/notifications-teams-backup.png" aria-label="Open full-size screenshot of the failed backup notification">
    <img src="/images/notifications/notifications-teams-backup.png" alt="Critical Teams card listing zero policies saved and four item failures in a scheduled backup" width="950" height="730" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check Policies saved and Item failures together. This scheduled backup saved no policies.</figcaption>
</figure>

### Teams card layout

**Teams card** on the **Channels** tab changes how alerts look in every Teams channel of the tenant. **Customize card** opens an editor with three columns: the parts of the card, the settings of the selected part, and a live preview drawn from the exact card Teams receives, with sample data (never your tenant's policies) in light and dark.

* **Parts:** the header (severity and title) is always first and the button always last. Summary, details, the changes list, a note and the footer can be dragged into any order, or moved with the arrow buttons or the keyboard (space, arrow keys, space), and each can be hidden with its eye.
* **Whole card:** header color (by severity, accent, neutral or green), comfortable or compact spacing, and readable or ISO times.
* **Header:** show severity as color and label, color only or label only, and an optional title prefix such as `[Production]`.
* **Title prefix, summary, note and button label** take your own text with placeholders: `{tenant}`, `{title}`, `{severity}`, `{eventType}`, `{count}` and `{occurredAt}`. An unknown placeholder blocks **Save card** and **Send test** until it is fixed. Line breaks and repeated spaces become one space, in the preview as in Teams. The note can show for every event, warnings and up, or critical only.
* **Details:** pick the rows to show. **Changes list:** 3, 5, 10 or 20 lines (the rest becomes "And N more"), one line each or the name with details below, and whether to show the type, who made the change and the time. Turning off **Who made the change** also hides actor names in the summary and the **By** row.
* **Button:** the matching admin center (Intune or Conditional Access changes), or always the Intune admin center or Conditional Access in Entra, with an optional label.
* **Per event type:** the tabs Backups, Restores, Drift, Changes and Alerts can each get their own layout; until then they use the default one.
* **Send test** sends a test card with the layout of the open tab as edited, before saving. **Reset to standard** goes back to the built-in card.
* Designing a layout is part of Pro. On the Community plan the editor opens read only, to view the saved layout, and **Reset to standard** stays available.

Teams refuses messages over 28 KB. A card that would be larger, for example a digest of twenty changes with very long policy names, is shortened instead of refused: change lines first (they become "And N more"), then detail rows from the end, then the summary. The size is judged both as UTF-8 and as UTF-16, because Microsoft does not say how it counts. The editor shows the size of the preview card and says when it was shortened, and the Azure watcher shortens the same way.

What a layout can never do: tenant text (policy names, tenant name, actor) is always plain text, so it cannot become a link or formatting; buttons only open the fixed Microsoft addresses above; and the card stays at Adaptive Card 1.4. A damaged or unknown setting falls back to the standard value instead of stopping a delivery.

The Azure watcher uses this layout after **Update watcher** on the **Alerts** tab. For setup without an alerts file, **Copy for Azure watcher** on the Teams card editor copies the layout for `-TeamsCardLayoutPath`.

### Email

Email is sent through Microsoft Graph as the signed-in admin. It needs the optional delegated `Mail.Send` permission, and Entra group recipients also need `GroupMember.Read.All` and `User.Read.All`. New app registrations include `GroupMember.Read.All` by default. The `-IncludeNotifications` switch adds `Mail.Send` and `User.Read.All`. For an existing registration, add any missing delegated permissions in Entra, grant admin consent and select **Check again** in **Settings > Services and permissions**. See [Permissions](/security/permissions/). Without `Mail.Send`, email deliveries fail with a Graph permission error while other channels keep working.

In **Services and permissions**, **Entra group recipients of notification email** checks `User.Read.All` or `User.ReadWrite.All`. Check the **Group read** row for group membership access.

Recipients can be:

* Email addresses, including distribution lists and Microsoft 365 group addresses. Exchange expands them. Note that a Microsoft 365 group only delivers to members who subscribed to group mail.
* An Entra group you pick or paste by object ID. Its members are resolved when the mail is sent, guests excluded, up to 200 people. Larger groups should use a distribution list address instead.

Mail arrives as HTML with a severity badge, one row per change with a colored verb marker (created, updated, deleted, assigned, unassigned), readable UTC times, and, for Intune change digests, a button into the Intune admin center. The same design is used by the desktop app and the Azure watcher. Links in mail are fixed Microsoft addresses chosen by TenuVault; links from tenant data are never rendered.

<figure class="docs-screenshot" data-focus="10.3 44.8 23.8 4.5">
  <a href="/images/notifications/notifications-email.png" aria-label="Open full-size screenshot of the email digest">
    <img src="/images/notifications/notifications-email.png" alt="An emailed Intune digest with Assigned, Unassigned and Created rows and UTC times" width="760" height="640" loading="lazy" decoding="async" />
  </a>
  <figcaption>Read the action beside each policy. The example shows WiFi Corp assigned and then unassigned a minute later.</figcaption>
</figure>

### Syslog over TLS

A syslog over TLS channel sends each event as one syslog message to a SIEM collector, such as an ArcSight SmartConnector or a QRadar event collector. Use it when your SIEM takes syslog rather than an https webhook.

It only works from this computer. TenuVault sends while it runs here, and only to a collector this computer can reach, on your network or through VPN. The Azure watcher cannot reach a collector inside your network, so it never sends to syslog channels. An alert that sends to a syslog channel says so on its row, and an alert that sends only to channels on this computer stops while the computer is off. Once an Azure watcher has taken over your change alerts, it alone watches Intune and Conditional Access changes, so syslog channels get none of them. Backup, restore and drift events of this computer still go there.

To add one, open **Channels**, choose **Add channel** and pick **Syslog over TLS (SIEM collector)**:

* **Host** and **Port**: the collector's DNS name or IP address, and its TLS syslog port, 6514 by default. Use the name in the collector's certificate. If the name has several addresses, TenuVault connects to the first one it gets, IPv4 before IPv6, and does not try the others.
* **Format**: CEF (ArcSight and most SIEMs), LEEF 1.0 or LEEF 2.0 (QRadar).
* **Facility**: local0 (16) by default. The syslog severity follows the event: info is 6, warning is 4, critical is 2.
* **App name**: `TenuVault` by default, sent as the APP-NAME of every message so the collector can filter on it.
* **CA certificate** (optional): paste the PEM of the CA that issued the collector's certificate, or load the `.pem` or `.crt` file. TenuVault trusts this computer's certificate store and its built-in list of public certificate authorities, plus these certificates. The app shows their subject, expiry and fingerprint, never the PEM. Paste the CA, not the collector's own certificate: the form refuses a certificate that is not a CA, or that has expired or is not valid yet. Never paste a private key; the form refuses one.
* **Allow a private network address**: collectors usually sit inside your network. Webhooks refuse private addresses, so a syslog channel asks you to confirm once that its host may be private, loopback or internal. Without that, a host that is or resolves to such an address is refused. Link-local addresses (`169.254.0.0/16` with the cloud metadata service, `fe80::/10`), unspecified, multicast and broadcast addresses stay refused either way.

TenuVault resolves the host for every delivery, checks every address it gets against these rules and connects to the address it checked, so a name cannot switch to a refused address between the check and the connection. IPv6 tunnel and special purpose ranges (Teredo, NAT64 for local use, ORCHID, benchmarking, discard and site-local) are refused too, and a 6to4 address is judged by the IPv4 address it carries.

What is sent:

* One TLS connection per delivery, TLS 1.2 or later, with the certificate and host name always checked. There is no plain TCP, no UDP and no way to turn certificate checks off. Client certificates (mutual TLS) are not supported.
* One RFC 5424 message per event, framed with its length in bytes as RFC 5425 describes: `<PRI>1 TIMESTAMP HOSTNAME TenuVault - MSGID - MSG`. TIMESTAMP is when the event happened, in UTC. HOSTNAME is this computer's name. MSGID is the event type, such as `backup.failed`. MSG is the event in CEF or LEEF, with the same content a webhook gets: names, ids, counts, statuses, timestamps and the names of changed settings, never setting values or secrets.
* At most 4,096 bytes per message. A larger event is shortened, changed items first, and marked as truncated (`truncated` in the CEF `cs6` flags, `truncated=true` in LEEF). The left out items are counted, and TenuVault keeps the whole event.

**Send test** sends a made up event marked as a test. **Preview event** shows the exact message. On the **Deliveries** tab, **View** shows it as **Syslog message**: the message of the last attempt, or, before the first attempt, as the channel would send it now.

Syslog has no receipt. **Delivered** means the TLS write finished and the collector did not refuse it, not that it parsed the event. If the connection breaks right after the write, TenuVault sends the event again, so the collector can get it twice with the same event id. Check on the collector that events arrive. TenuVault sends one event per connection and waits up to 5 seconds for a collector that keeps the connection open, so such a collector gets about 12 events a minute. The rest stay queued. Network problems (connection refused, timeouts, a host that does not resolve here) retry like other channels, and the events behind the first one wait without holding up your other channels. Up to 1,000 events can wait, shared by the syslog channels of a tenant; beyond that the oldest are given up. Certificate problems, a refused address and a port that does not speak TLS fail at once with a message that names the fix, because they only change when you change the channel or the collector. Use **Retry** on the delivery after fixing it.

**ArcSight.** Use a Syslog NG Daemon SmartConnector with a TLS listener (RFC 5425), and give it a certificate whose name matches the host you enter in TenuVault. Pick **CEF**. The CEF header names vendor `UgurLabs`, product `TenuVault`, the app version and the event type as the event class.

**QRadar.** Add a **Universal LEEF** log source with the **TLS Syslog** protocol on the event collector, with a certificate whose name matches the host you enter in TenuVault. Pick **LEEF 1.0** or **LEEF 2.0**. LEEF events use vendor `UgurLabs`, product `TenuVault` and the event type as the event ID, with `devTime`, `sev`, `cat` and, when every change in an event has the same opted in actor, `usrName`. QRadar's TCP syslog log sources accept 4,096 bytes per event by default, and TenuVault keeps every message within that. You can raise a log source's maximum payload length in QRadar for other sources that send more; TenuVault messages stay at 4,096 bytes or less either way.

**A relay in between.** If an rsyslog relay forwards the events, it turns the tabs between LEEF 1.0 attributes into `#011` by default. Pick **LEEF 2.0**, which uses `^` between attributes, or turn off `EscapeControlCharactersOnReceive` on the relay.

Not yet checked against a live ArcSight or QRadar: the messages were tested against a local TLS test server and against rsyslog over TLS, and the formats follow the CEF and LEEF guides. Tell us if your collector parses a field differently.

## Alerts

An alert has event types, a minimum severity and one or more channels. **Add alert** starts from a template, which fills in the dialog; everything stays editable:

* **Backup problems**: failed, partial and missed backups, and failed or partial restores.
* **Every Intune change, one by one**, **Compliance policy changes** and **Conditional Access changes**: change alerts that send each change on its own.
* **Deletions and removed assignments**: deleted policies and removed assignments in Intune and Conditional Access.
* **Everything critical**: every event type, at critical only.

You can add a channel from the dialog with **Add a channel**; it is saved right away and picked for the alert, so a first alert needs no trip to the **Channels** tab. Success events are best left out unless you really want them. Most tenants find them noise within a week.

An alert that cannot send changes says so on its row with **Not sending changes** and the reason: change watching is off for a service it listens to, the sign-in lacks `AuditLog.Read.All` for Conditional Access, the last check failed, or this computer is signed out of the tenant. A button fixes what can be fixed there, such as **Turn on Intune watching**. Saving a change alert while its watching is off offers to turn watching on with it.

**Alert me about changes to this policy** in [Drift detection](/drift/), and the bell next to a changed item in a backup's changes, open a new alert for that one policy, sending each of its changes on its own.

**Copy to other tenants** (Enterprise) copies alerts to other connected tenants. Each copy sends to that tenant's channels of the same kind: Teams to its Teams channels, email to its email channels. A tenant that already has an alert with the same name keeps its own, and a copy is turned off when the tenant has no matching channel yet.

**Check the last 7 days** in the alert dialog reads the Intune and Conditional Access audit logs and lists what the alert, as it is in the dialog, would have sent for the changes of the last week, planned per check interval as change watching would. Nothing is sent and the change watching positions do not move. It uses the change watching filters (audit categories and changes made by TenuVault itself) and needs a sign-in to the tenant.

**Send test** on an alert's row sends a made up change that passes the alert's filters to its channels, marked as a test, so you can see what the alert will look like. It is not queued and does not count as a real event.

Delivery is at least once. An undelivered notification stays queued, retries with backoff, and survives restarting the app. In the rare case a destination accepted a message but the confirmation was lost, the same event can arrive twice; the `eventId` is identical so receivers can dedupe. Recent deliveries, including failures and retries, are listed on the **Deliveries** tab, with a filter for failed, waiting and sent ones. **View** renders the email and Teams card from the stored event, using the current layout, and shows a webhook request as it was sent. For a delivery from before body formats existed, or one that was not sent yet, it shows the request with the channel's settings now. **Retry** sends a failed delivery again. A scheduled backup slot that fails on every retry sends one alert, not one per attempt, and backup alerts list the policies saved and the types that could not be read.

When a destination returns HTTP 429, the app or Azure watcher pauses deliveries to it for the time in the response’s `Retry-After` header, up to one hour. If the header is missing or invalid, the pause is 30 seconds. Other destinations continue. A throttled attempt does not count toward the retry limit. Permanent client errors stop retries for the affected delivery. In the Azure watcher, a destination that ends in a permanent error (HTTP 400, 401, 403, 404, 410, 413 or 422, including a webhook address the watcher rejects) also fails that watcher job once, after the state and heartbeat are saved, so the Azure Monitor alert for failed jobs fires. The other destinations keep delivering.

Channels and alerts can be edited with **Edit** on their row. A channel's URL and secret are never shown again: leave those fields empty to keep what is stored, or paste a new URL, for example after a Teams workflow was recreated. Channel history records when a URL or secret changes and omits the values. Alerts keep sending to the edited channel, and deliveries still queued go to the new address. Removing a channel that alerts use asks first and takes it out of those alerts; an alert left without any channel is turned off, not deleted.

### Mass Intune policy change

In **Alerts**, select **Add alert** and choose the **Mass Intune policy change** template. Set the deleted and changed policy thresholds and choose a channel. The default sends a critical alert when at least 5 policies are deleted or at least 20 policies change in one check. Leave a threshold blank to turn off that count. Use **Count as changed** to choose which operations contribute to the changed threshold.

Each Intune change check counts distinct policies within each group. Repeated edits to one policy count once, and change watching filters still apply. A check reads at most 500 events, so only a backup comparison can reach a higher threshold. A completed backup is also compared with the previous complete backup of the same tenant. The backup comparison counts deletions and net changes, so assignment edits count as updates and creations count when selected. The first backup and backups with warnings are skipped. A change may appear in both an audit alert and a later backup comparison.

Webhook, Teams and email use the usual notification layout. Each message shows the counts and a sample of affected policies. Webhook receivers can filter on `type: "intune.massChange"`.

Each channel shows who made a change only when it is set to, and only when the audit log names someone.

For Azure, run the watcher setup again to get runbook 1.9.0 or later, then update the watcher's alerts. An older watcher does not send this alert: TenuVault leaves it out of the alerts it writes for that watcher, says so on the alert's row and keeps the others working. For alerts from cloud backup comparisons, run the cloud backup setup again to get runbook 1.13.0 or later and turn on [change reports](/backups/cloud/#change-reports-by-email) with `-ChangeReport names` or `-ChangeReport full`. The watcher then compares the counts whether or not the report is emailed. A backup run that takes longer than two hours sends no counts, so it raises no alert from a comparison. The names in these alerts also depend on the actor setting of the change report.

### Which changes an alert sends

An alert that includes **Intune change** or **Conditional Access change** gets a **Which changes** section. Leave it empty and the alert sends every change, as before. **Policy names** and **Changed settings contain** each have a search box: the first lists the policies of the newest backup, the second the changed settings seen in recent alerts. Picking one adds it to the list. Each filter you fill in narrows the alert further, and a change has to pass all of them:

| Filter | A change passes when |
| --- | --- |
| Change types | It is one of the types you pick: created, updated, deleted, assigned, unassigned, or other changes |
| Intune categories | Its Intune audit category is one you pick, for example Compliance or Device configuration. Conditional Access changes have no category and always pass |
| Policy names | With **Contains** (the default), its policy or object name contains one of the entries, ignoring case, so a full name also picks any other policy whose name contains it. With **Exact name**, its name is one of the entries, ignoring case and spaces at either end, so only that policy passes. Renaming a policy stops exact alerts for it until you change the name in the alert. **Alert me about changes to this policy** in Drift detection and the backup changes view sets up an exact alert |
| Changed settings contain | One of the settings it changed contains one of the entries, ignoring case. Only updates name changed settings, so creates, deletes and assignments never pass |
| Never alert for changes by | It was not made by one of these user principal names or app names (exact, ignoring case), for example an automation account |

The filters apply to change events only. Other event types in the same alert, such as backup failed, are sent as usual.

Filters work on what change watching reads. The **Audit categories** in the change watching card decide what is read at all, so an alert cannot send a category that watching leaves out.

### One summary or one alert per change

**How to send** decides the shape of change alerts:

* **One summary per check** (the default): all matching changes of one poll in one message, with one line per change.
* **One alert per change**: each matching change in its own message, titled for example "Intune change: Windows compliance updated", with its type and category as details and the names of the settings that changed. Up to 20 per check; any more arrive together in one summary, so a bulk edit does not flood a channel.

Two alerts that pick the same changes send the same event, so a channel both use gets it once.

### Changed settings

For updates, alerts name the settings that changed, for example "Changed: PasswordRequired, BitLockerEnabled, OsMinimumVersion" for a compliance policy, or "Changed: conditions.users.excludeGroups, state" for a Conditional Access policy.

The audit log records each changed property of an update with its old and new value. TenuVault compares the two in memory and keeps only the names of the settings whose value differs. The values themselves are never stored, shown or sent, in the desktop app and in the Azure watcher alike. Bookkeeping fields such as the modified time and the version are left out.

What to expect:

* Creates, deletes and assignments list no settings: the audit log records every property for them, which says nothing about what changed.
* Settings catalog policies do not record their old values in the audit log, so their updates name no settings. The change itself is still sent.
* Conditional Access policies and named locations are named down to three levels, for example `conditions.users.excludeGroups`. A changed list counts as one setting.
* A message shows up to 15 setting names and counts the rest. **Changed settings contain** still matches every changed setting, not only the ones shown.

### Webhook fields for changes

Every line of a change event carries the same change as fields, in `items[].change`, so a receiver does not have to read the text:

```json
{
  "schema": "tenuvault.notification/v1",
  "type": "intune.change",
  "title": "Intune change: Windows compliance updated",
  "items": [
    {
      "title": "Updated: Windows compliance",
      "detail": "Windows10CompliancePolicy",
      "at": "2026-11-06T09:32:33.125Z",
      "change": {
        "auditId": "8c1f2d3e-0000-4000-8000-000000000001",
        "changeType": "updated",
        "category": "Compliance",
        "resourceId": "5b7e9a10-0000-4000-8000-000000000002",
        "resourceName": "Windows compliance",
        "resourceType": "Windows10CompliancePolicy",
        "settings": ["PasswordRequired", "BitLockerEnabled", "OsMinimumVersion"]
      }
    }
  ]
}
```

`resourceId` is the object id of the policy when the audit event carries one (authentication strength events do not name their strength, so they have none), `count` appears when repeated edits were collapsed into one line, and `settingsMore` counts changed settings beyond the names listed. A single change alert uses `change:<auditId>` as its natural key, so its `eventId` is the same whichever alert or watcher sends it.

## Change watching

Change watching reads audit logs through Microsoft Graph and hands new changes to your [alerts](#alerts), which send them as one summary per service and poll or one message per change. Pick the services on the **Change watching** tab: **Intune** (`intune.change` events) and **Conditional Access** (`entra.change` events). Both share the interval and the options below; each keeps its own position in its log.

For Intune, a digest lists what was created, updated, deleted, assigned or unassigned, the policy name when the audit event carries it, and who did it. Read-only audit events (views and searches) are not changes and never appear in a digest. A digest that contains a deletion or a removed assignment is sent with warning severity.

* On the desktop, watching runs while TenuVault is running and you are signed in. Default polling is every 15 minutes. After the app was closed with watching on, it catches up from where it left off; after a long gap the digest says older changes may be missing. Turning watching off and on again starts from that moment, so changes made while it was off are not sent as news.
* **Audit categories** limit what is watched at all to the categories you pick, from the list Intune itself reports (for example Device configuration, Compliance, Application, Role). Picking none watches every category. A category saved by an earlier version that Intune does not report is shown in amber so you can remove it: it would match no change.
* **Poll now** reads the audit log at once with the saved settings. It is unavailable while watching is off or while an Azure watcher owns change alerts for the tenant.
* Categories apply to Intune only.
* Changes made through TenuVault itself are ignored by default, so your own restores do not alert you.
* Repeated edits of the same policy by the same admin collapse into one line with a count, and a digest shows at most 20 lines plus a remainder count, so a bulk edit does not flood a channel.
* The watcher reads a fixed list of audit fields (ids, times, category, operation type, actor, resource names and ids, and for updates the changed properties). Changed property values are only compared to [name the settings that changed](#changed-settings) and are never kept or sent. Audit request bodies are never read.
* Actor names are personal data. New Teams, email and local channels include them by default. New webhooks leave them off. Edit each channel to change its setting. Older channels keep the saved tenant preference until you give them their own setting. An Azure watcher that runs the alerts from the app follows the setting of each destination. A watcher without alerts from the app uses one setting for all destinations, `-IncludeActor` in the setup script or `includeActor` in the template.
* When the [Azure watcher](#alerts-while-this-computer-is-off-the-azure-watcher) sends change alerts for a tenant, turn on **An Azure watcher owns change alerts for this tenant**. Desktop polling then stands down for that tenant, for Intune and Conditional Access alike, so each change is reported once instead of by both. If you watch Conditional Access on the desktop, set the watcher up with `-IncludeConditionalAccess` first; otherwise handing over stops Conditional Access alerts while the watcher's heartbeat still looks healthy. While it is on, TenuVault reads the watcher's `heartbeat.json` from the backup storage account every 30 minutes (with your sign-in) and sends a **Watcher stale** alert when the last run is more than 3 hours old or no heartbeat exists. The card shows when the watcher last ran, with **Check now**. A watcher whose runs fail still writes a heartbeat; those failures reach you through the Azure Monitor alert described below.

### Conditional Access changes

Conditional Access watching reads the Entra audit log (`auditLogs/directoryAudits`) for changes to Conditional Access policies and named locations, and to authentication strengths. Each line names the policy or location and what happened: created, updated or deleted. Authentication strength events in the Entra audit log do not name the strength, so those lines say "Authentication strength". A digest with a deletion is sent as a warning, and it ends with an **Open Conditional Access in Entra** button.

* It needs the delegated `AuditLog.Read.All` permission on the app registration: `-IncludeAuditLog` on a new one, or add it in Entra and grant admin consent. The signed-in admin also needs a role that can read audit logs, such as Security Reader, Global Reader or Reports Reader. Without them, the card shows the permission error and Intune watching keeps working. See [Permissions](/security/permissions/).
* Microsoft Graph includes the full policy before and after each change, and the admin's IP address, in every audit event. The IP address is never read. For updates, the two versions of the policy are compared in memory to [name the settings that changed](#changed-settings); the policy and its values are never kept or sent. Otherwise only ids, times, the activity, target names and, when the destination includes it, the actor are used.
* Failed attempts are not changes and are left out.

## Alerts while this computer is off: the Azure watcher

Desktop notifications stop when the computer is off, asleep or signed out. The Azure watcher closes that gap. It is a PowerShell runbook in an Azure Automation account in the customer tenant, running on a schedule with a managed identity and no stored secret. It watches the same Intune audit events (and, if you choose, Conditional Access changes) and checks the age of the newest backup folder in the backup storage account, then delivers to the same kinds of channels: webhook, Teams Workflows and email. The event content and the mail design are identical to the desktop app.

What it can and cannot see, plainly:

* It reads Intune audit events with the application permission `DeviceManagementApps.Read.All`.
* With `-IncludeConditionalAccess` it also reads Conditional Access changes from the Entra audit log with the application permission `AuditLog.Read.All` (granted by `-GrantGraphRoles`), keeping its own position in that log. IP addresses in those events are never read, and policy content is only compared to name the settings that changed, as on the desktop.
* It sends your [alerts](#alerts) when you copy them to it (see [Alerts in the watcher](#alerts-in-the-watcher)); without them every event goes to every destination it has.
* It alerts on the results of [cloud backups](/backups/cloud/): **Backup failed**, **Backup completed with warnings** and **Backup succeeded**, the same alerts the desktop app sends. Each cloud backup run leaves a small result note in the `tenuvault-backup-results` container (see [The result note](/backups/cloud/#the-result-note)): status, backup folder name, policy and failure counts, the names of failed types, the run id and the time. Never policy content or error messages. With change reports on, the note of a complete backup also has the number of deleted, updated and created policies and up to five names of each, with who changed them, for the [mass change alert](#mass-intune-policy-change). The watcher turns the note into the alert and deletes it once the alert is queued. These alerts are not a complete run history: writing the note is best effort, so a run that cannot write it (for example after its storage role was removed) sends no result alert, and notes older than 7 days are deleted without an alert. A run that never finishes is still caught by **No recent backup**, and the runbook job history in the Automation account lists every run.
* It reads backup folder names to detect a missed backup, and leaves out folders a cloud backup reported as failed, so a cloud backup that fails every day still raises **No recent backup**. A failed backup made by the desktop app cannot be told apart by folder name; the desktop app alerts on those itself while it runs.
* It sends the [change reports](/backups/cloud/#change-reports-by-email) cloud backups leave in `tenuvault-backup-results` when they were set up with `-ChangeReport`, by email only, from the verified sender to `-ReportRecipients` (or `-MailRecipients`), and deletes each one once it is sent. A report waits while mail is not verified and is deleted unsent after 7 days. When a sent report cannot be deleted, the watcher notes it in its state so it is never sent twice, retries the delete on later runs and shows the failure in its heartbeat.
* It writes only to its own state container (`tenuvault-notification-state`), where it claims a lease on its state before sending so overlapping runs cannot send twice, and deletes the cloud backup result notes and change reports it has handled in `tenuvault-backup-results`. Its storage roles are **Storage Blob Data Reader** on `intune-backups` and **Storage Blob Data Contributor** on those two containers, each scoped to one container.
* Email from the watcher sends app-only from a mailbox you choose. Setup asks you to restrict that permission in Exchange to the one mailbox before the email channel is used.

The easiest setup is **Also from Azure, set up from TenuVault** in the third step of **Set up alerts** on the **Alerts** tab (it needs backups in your Azure storage account). Confirm the subscription, resource group, Automation account, region and failure-alert address, then choose **Check Azure**. The check is read-only: it confirms the subscription belongs to this tenant, finds the backup storage account and any watcher already pointing at it, and says what this sign-in may do. **Turn on alerts** then does the rest from the app. It finds the existing watcher or creates a new one with the template in the repository under `resources/notifications/azuredeploy.json`, writes your alerts to it, starts one run, and hands change alerts over only when a fresh heartbeat from that job and the selected watcher identity proves it read Graph and storage with exactly those alerts and no error. If a new Graph role assignment has not reached the identity yet, the setup leaves this computer in charge and checks later scheduled runs again while TenuVault runs. An existing watcher needs a heartbeat from the current runbook before in-app hand-over. If the runbook needs an upgrade, rerun the current setup script and let the watcher run once. Until hand-over this computer keeps watching, so one change can arrive twice during the short overlap. A Teams or webhook destination picked in the wizard can be copied into a newly created watcher as an encrypted Automation variable, with your tick. An existing watcher is never redeployed from the app, and its destination is never overwritten. If the Graph roles are missing and this sign-in cannot assign them, the setup stops with one short command block for a Global Administrator and a confirm button. You can close the dialog at any point: the card on the Alerts tab continues the same setup. Creating from the app needs the watcher in the storage account's resource group, and watcher email still starts with the script. Both stay under **Advanced: portal or script** in the same step, together with the **Deploy to Azure** portal button for a disconnected setup or another Azure owner. The template is for the first deployment only, whichever way it is submitted: redeploying it fails on the schedule link ids, which Azure refuses to reuse even unchanged, so make later changes with the setup script (it reconciles schedules and links), or delete the watcher schedules and their links in the Automation account before deploying again. The script path fills in everything it already knows: tenant, storage account, resource group, region and subscription, the failure-alert address you give it, `-GrantGraphRoles`, and `-IncludeConditionalAccess` when your alerts watch Conditional Access. It copies that command and both scripts for whoever can create Azure resources; no secret is ever on the command. For a webhook, PowerShell asks for the address and the secret when you run it and hides what you type. A Teams Workflows URL or the mail sender and recipients are quoted placeholders: replace the text between the quotes before running it. A watcher without a destination runs but delivers nothing. This-computer alerts have no watcher equivalent and never hand over. The setup prints a block marked "paste into TenuVault" at the end. Paste it under Advanced and choose **Use these details and verify from TenuVault**: the block only names the watcher, and a paste on its own never hands alerts over. The in-app setup then checks it, sends the alerts, runs it once and hands over only after the clean run, keeping it updated whenever its settings change. If a run did not grant the Graph roles (`graphRolesGranted=false`), the setup stops at that step with the commands for a Global Administrator. The watcher's own destinations (its Teams URL, webhook or mail sender) are still set with the setup parameters below, Teams and mail also as Automation variables, and watcher email still needs the Exchange restriction and one-time verification described further down. Those two, creating the Teams Workflows URL in Teams, and granting the Graph roles are the parts no setup can click away.

Setup is two copy and paste scripts in the TenuVault repository under `resources/`: `New-TenuVaultNotificationWatcher.ps1` creates the Automation account, imports `runbooks/Invoke-TenuVaultNotificationCheck.ps1`, sets the schedule and storage roles, and with `-GrantGraphRoles` (Global Administrator) assigns the Graph application roles and prints a consent receipt, plus the block to paste back into TenuVault. Re-running the script upgrades the runbook in place. `-Remove` tears the schedule, runbook and variables down again and lists the app roles to revoke.

Costs are the Automation job minutes of short read-only runs in the customer subscription. The setup script prints the cadence it configured; start hourly and tighten only if the latency matters.

The watcher runs hourly by default; `-ScheduleIntervalHours` runs it less often. For changes that should arrive sooner, `-ScheduleIntervalMinutes 15`, `20` or `30` runs it every 15, 20 or 30 minutes. Azure Automation schedules run at most once an hour, so the script creates one hourly schedule per run in the hour, spread evenly: `TenuVaultNotificationCheck` plus `TenuVaultNotificationCheck-2` up to `-4`, all linked to the runbook. A rerun without `-ScheduleIntervalMinutes` goes back to one schedule and removes the extra ones, and `-Remove` deletes them all. Every 15 minutes means about 2,900 jobs a month, so compare the job minutes in the Automation account with the free monthly allowance of Azure Automation before you choose it. A run that starts while the previous one still holds the state lease exits without sending, so runs never overlap.

One full setup run looks like this. The storage account is the one from the backup setup, the resource group is created when it is missing (that is what `-Location` is for), and the script is safe to run again for upgrades:

```powershell
./New-TenuVaultNotificationWatcher.ps1 `
  -TenantId <tenant-guid> -StorageAccountName <backup-storage-account> `
  -ResourceGroupName rg-tenuvault-watchers -Location northeurope `
  -TeamsWebhookUrl <workflows-url> -AlertEmail you@example.com `
  -TeamsCardLayoutPath ./teams-card.json `
  -GrantGraphRoles `
  -MailSender notifications@contoso.com `
  -MailProbeMailbox probe@contoso.com `
  -MailRecipients team@contoso.com
```

### Late backup profiles

The watcher checks the tenant's newest backup and each [backup profile](/backups/cloud/#scoped-backup-profiles) separately. It reads a profile's expected hours from its status blob. If the profile goes beyond its expected gap plus the larger of six hours or 25% of that gap, the watcher sends **No recent backup** with the profile name. Repeated failures do not reset the clock, and the watcher sends one missed alert for the same lapse. A daily profile is late after 30 hours. A weekly profile is late after 210 hours.

When you [remove a backup profile](/backups/cloud/#scoped-backup-profiles), the setup script deletes its status blob so the watcher stops checking its schedule. If the script warns that deletion failed, delete the named blob from the `intune-backups` container or ask a storage administrator to do so.

For a storage account with private access, use a Windows Hybrid Runbook Worker group. Set it with `-HybridWorkerGroup` in the watcher setup script or `hybridWorkerGroup` in the template. The Azure check in the Alerts setup can verify the worker group on a linked schedule. The worker needs access to the Blob endpoint.

The watcher webhook sends the same body formats as the desktop app (runbook 1.7.0 and later). `-WebhookFormat` picks `envelope-v1` (Standard JSON), `flat-json` or `cef` (without it, a generic webhook sends Standard JSON and every other preset Flat JSON), `-WebhookPreset` names the preset (`splunk-raw`, `datadog`, `sumo` or `elastic-agent`), and `-WebhookSecret` is the token or key. Splunk, Datadog and Elastic Agent get it in their own header. For a generic webhook, `-WebhookHeaderName` names the header; without it, `-WebhookSecret` stays the signing key, as before. A request with a secret header is not signed. A watcher created from the app copies all of this from the webhook channel you pick. To change an existing watcher, run the setup script again with these parameters: **Update watcher** sends alerts, not destinations. `-WebhookUrl` replaces the whole webhook: pass `-WebhookSecret` with it (`''` for none, not for Sumo Logic, whose address is the credential), and the preset, format and header name you need, because what you leave out is cleared. The script stores all of it as one encrypted Automation variable, `TenuVaultWebhook`, and retires the separate variables of earlier setups. Leave out all webhook parameters to keep the webhook as it is. Do not edit the webhook variables in the portal: the runbook reads `TenuVaultWebhook` first. To remove the webhook, delete `TenuVaultWebhook` and `TenuVaultWebhookUrl` there.

### Alerts in the watcher

The watcher uses one webhook, one Teams Workflows URL and one list of mail recipients configured in Azure. To send your desktop alerts through those destinations:

* Click **Update watcher** on the **Azure watcher** card of the **Alerts** tab. TenuVault writes `alerts.json` in the `tenuvault-notification-state` container using your sign-in. Your account needs Storage Blob Data Contributor there. Turn on **Update the watcher whenever its settings change** to keep it current as you edit alerts, channels, change watching or the Teams layout. The watcher reads updates on its next run.
* You can also click **Copy for Azure watcher**, save the text as a JSON file and run the watcher setup with `-AlertRulesPath ./alerts.json`. The script first checks that `runbooks/Invoke-TenuVaultNotificationCheck.ps1` sits next to it and says where to put it when it does not, then validates the file before writing it to Azure.

To upgrade an existing Azure watcher to runbook 1.7.0, rerun the current setup script with your existing settings and let the watcher run once. The runbook reads older alert files. If both `alerts.json` and its last validated copy are absent, it checks the legacy Automation variable `TenuVaultAlertRules`. With no rules, it sends every watcher event to the configured Azure destinations.

The file contains the alert rules, destination channel IDs, actor visibility, change filters and Teams card layout. Destination credentials stay in Azure. Each destination is associated with one desktop channel. The app lists alerts it left out in whole or in part if they have no bound Azure channel or use additional unbound remote channels.

Removing or turning off the last alert that uses an Azure destination pauses sends. You can also select **Pause watcher** on any plan. The watcher still writes a heartbeat while paused. Select **Resume watcher** on Pro or Enterprise to send alerts again.

If the file is missing, unreadable, empty or invalid, the watcher can use its last validated copy. The heartbeat shows the configuration warning alongside any delivery failure that exhausts retries or an error that stops the job. If the file is unreadable or invalid and there is no usable copy, the watcher suspends sends. Use **Check now** to refresh the Azure watcher card after a run.

A setup rerun without `-AlertRulesPath` keeps the saved rules. Passing `-AlertRulesPath ''` removes `alerts.json`, `alerts-last-good.json` and the legacy rules. This sends every watcher event to every configured destination. Use **Pause watcher** to stop sends. Setup and the watcher use the same lease on `state.json` when changing the rules. If a job holds the lease, wait for it to finish and retry setup.

### If the watcher itself breaks

A watcher that fails silently would defeat its purpose, so setup refuses to guess about failure reporting. Pass `-AlertEmail` and the script creates an Azure Monitor action group and a metric alert on failed Automation jobs in the watcher resource group, so a broken watcher emails you through Azure Monitor, independent of the runbook itself. Passing `-NoFailureAlert` is the explicit opt-out. Successful runs also write `heartbeat.json` (last run time, watermark, last error, and which alerts it runs) into the state container. A fresh heartbeat is the quickest health check. A stale one only means there is no recent health evidence: a watcher that lost storage access keeps failing without updating it, so check the Automation account's job history to see whether runs happen and how they fail.

Two setup errors worth knowing before you meet them:

* `Conflict` while creating the Automation account usually means the regional Automation account quota (as low as 2 accounts per region on many subscription types) or the account name being taken in that region. Run again with another `-Location` or `-AutomationAccountName`.
* A run that reports a missed backup check failure after listing the storage account is a real storage or role problem. The message includes the storage answer; check that the identity still has its three container-scoped roles (reader on `intune-backups`, contributor on `tenuvault-notification-state` and `tenuvault-backup-results`) and that they are permanently active, not PIM-eligible.
* A run that fails with "Cloud backup results could not be read" means the watcher cannot reach `tenuvault-backup-results`, usually because it was set up before cloud backup alerts existed. Run the watcher setup again; it creates the container and grants the role.

### Watcher email and the one-time verification

Use Exchange Online Application RBAC to grant the watcher identity app-only permission to send from a dedicated mailbox. Normal runs skip mail until the one-time verification succeeds.

1. Find the watcher managed identity's application (client) ID and service principal (object) ID in **Enterprise applications** in the Entra admin center. Register that service principal in Exchange Online and assign the `Application Mail.Send` role with a resource scope containing only the sender mailbox. Follow [Microsoft's Application RBAC setup](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac).
2. Remove any tenant-wide Microsoft Entra `Mail.Send` application grant for the watcher identity. Exchange and Entra grants are additive. When setting up mail with Application RBAC, omit `-IncludeMailSend` when granting Graph roles.
3. Set `-MailSender` to the scoped mailbox and `-MailProbeMailbox` to a second mailbox outside the scope.
4. Start the runbook once with `VerifyMailOnly` set. Sending as the configured sender must succeed, and sending as the probe mailbox must return HTTP 403. The runbook then records verification in `state.json` and starts delivering mail on subsequent runs. Verification expires after 90 days or when you change the sender.

If verification fails after you change the scope, use `Test-ServicePrincipalAuthorization` to check the Exchange role and scope for both mailboxes. Allow time for the changes to propagate, then run verification again.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Test message fails with a Graph permission error on email | The app registration lacks `Mail.Send`. Add the delegated `Mail.Send` permission (and `GroupMember.Read.All` and `User.Read.All` for group recipients) to the existing app registration, grant admin consent and select **Check again** in **Settings > Services and permissions**. |
| Teams test returns an error from the workflow | The workflow was deleted, its owner left, or a tenant policy blocks Workflows webhooks. Recreate the workflow, then **Edit** the channel and paste the new URL. |
| No Intune change digests | Watching is off, you are signed out, an Azure watcher owns change alerts for the tenant, the picked audit categories do not include the change, or the change was made through TenuVault and is ignored. The watch card shows the last poll and its error. |
| An alert sends no changes | Its filters exclude them. Check the alert's **Which changes** section: with **Changed settings contain** filled in, only updates pass, and settings catalog updates name no settings. Use **Send test** to see the alert's shape. |
| A change alert lists no changed settings | The change is a create, delete or assignment, or a settings catalog policy, whose audit events do not record old values. |
| The Azure watcher ignores my alerts | Click **Update watcher** on the **Azure watcher** card, then **Check now** after its next run. If the card says **Needs a setup rerun**, run the current watcher setup once to upgrade the runbook. The job output says how many alerts it read and from where, or that they could not be read. |
| **Update watcher** says the account cannot write | Your account needs Storage Blob Data Contributor on the backup storage account, which `New-TenuVaultStorage.ps1` grants to the admin group. Or copy the alerts and rerun the setup with `-AlertRulesPath`. |
| Every change arrives twice | Both the desktop and the Azure watcher report changes. Turn on **An Azure watcher owns change alerts for this tenant** on the desktop. |
| The same alert arrived twice | A delivery succeeded but its confirmation was lost and the queue retried. The `eventId` is the same; this is expected at-least-once behaviour. |
| Webhook URL refused | Only public https addresses are allowed, without credentials in the URL. |
| Syslog channel says the certificate is not trusted | The collector's certificate comes from a CA this computer does not trust. **Edit** the channel and add that CA certificate (with any intermediate), then **Retry** the delivery. |
| Syslog channel says the certificate does not name the host | Enter the host name that the collector's certificate lists, or reissue the certificate for the name you use. |
| Syslog channel says the port did not answer with TLS | The port is a plain TCP or UDP syslog port. Use the collector's TLS port, usually 6514. |
| Syslog channel asks to allow a private network address | The host is, or resolves to, a private or internal address. Turn on **Allow a private network address** if it is your collector. |
| Syslog deliveries succeed but nothing shows in the SIEM | Syslog has no receipt. Check the collector's TLS listener, its parser (CEF or LEEF, matching the channel) and any filter on the app name `TenuVault`. |
| Watcher mail verification fails with `ErrorAccessDenied ... [RAOP]` | Check whether the sender mailbox is in the Exchange scope and allow time for Exchange permission changes to propagate. Then re-run verification. |
| Conditional Access watching fails with a 403 | The app registration lacks the delegated `AuditLog.Read.All` permission, or your account has no role that can read audit logs. Add the permission in Entra, grant admin consent, use a role such as Security Reader and sign in again. |
| A **Watcher stale** alert arrived | The Azure watcher has not written a heartbeat for 3 hours: its schedule stopped, the Automation account was removed, or it lost access to storage. Open the Automation account's job history. |
| Watcher output says mail delivery is skipped | Mail was never verified for this sender, the sender changed, or the verification is older than 90 days. Run the runbook once with `VerifyMailOnly`. |
| Automation account creation fails with `Conflict` | Regional Automation account quota or name taken. Retry setup with another `-Location` or `-AutomationAccountName`. |
| Azure Monitor reports failed watcher jobs | Open the newest job in the Automation account. The exception names the step; `heartbeat.json` in the state container shows the last error and watermark. A job also fails when a destination gives a permanent error, such as a Teams or webhook address that no longer exists. Edit that channel in TenuVault and update the watcher. |
