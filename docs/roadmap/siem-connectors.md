# SIEM and vendor connectors: decision and plan

Research and decision record, 2026-11-30. Customers asked for outbound connectors to SIEM and other vendors. This page records what TenuVault already sends, what the vendors need, what was decided and how the work is split.

## Decision

* Go, kept small. One event model, delivered through the existing webhook channel and a native syslog channel. No per-vendor native connectors.
* Tier: Pro, the same gate as alerts (`notifications`). MSP already has "Copy to other tenants".
* Microsoft Sentinel: out of the build. A recipe with the existing webhook and a Logic App was drafted (PR #384) but not published, so there is no supported path today. A lab spike answers whether a direct desktop path is possible (result below). Nothing is built for it.
* "HP" in the request is read as HPE ArcSight, now OpenText, which is a SIEM. HP Connect and HP Sure Admin are Intune content to back up, not connector targets.

## Phases

| Phase | Scope | Branch |
| --- | --- | --- |
| 0 | Recipes for Splunk HEC (raw), Sumo Logic and Elastic Agent on today's webhook, tests that pin the exact request, this page and the Sentinel lab spike | `docs/siem-webhook-recipes` |
| 1 | SIEM presets on the webhook channel: flat JSON and CEF body formats, header presets | `feat/siem-webhook-presets` |
| 2 | Native syslog over TLS (RFC 5424 with RFC 5425 framing), CEF and LEEF, for ArcSight and QRadar. Desktop only | `feat/syslog-tls-channel` |

Every phase is one pull request. Phase 2 reuses the Phase 1 formatter and adds LEEF.

## What TenuVault already sends

* Webhook channel with the `tenuvault.notification/v1` event, optional static header, optional HMAC signing, up to five attempts per alert and a stable `eventId` to remove duplicates. Code: `src/shared/notifications/envelope.ts`, `src/main/features/notifications/service.ts`.
* The same event format from the Azure watcher while the computer is off, for Intune and Conditional Access changes, cloud backup results and missed backups.
* Audit log (TenuVault's own history), drift results, JSON and CSV exports, Teams cards and email.

Limits that stay: webhook addresses must be public https, the desktop app only sends while it runs, and the event never carries policy content or setting values. The Azure watcher signs requests with HMAC but cannot send a fixed secret header, so header-based recipes (Splunk, Elastic Agent) work from the desktop only.

## What the vendors need

Effort sizes are estimates.

| Target | Effort | Auth | Direct from the desktop |
| --- | --- | --- | --- |
| Splunk HEC | S | `Authorization: Splunk <token>` | Yes for a public HEC address |
| Sumo Logic HTTP source | S | The URL is the secret | Yes |
| Datadog logs intake | S | `DD-API-KEY` header, body is an array of log items | Yes, needs a body format (Phase 1) |
| Elastic Agent HTTP endpoint | S | Static secret header | Yes for a public address |
| Elastic `_bulk` | S to M | API key, ndjson body | Needs a body format, not planned |
| QRadar | M | Syslog with LEEF | Typically on the LAN or VPN |
| ArcSight | M | CEF over syslog to a Syslog SmartConnector | Typically on the LAN or VPN |
| Sentinel | M | Entra token with a role on the data collection rule | No: use the webhook with a Logic App relay |

Notes that drive the design:

* QRadar enforces a maximum payload length per log source protocol (the HTTP Receiver default is 8,192 bytes, and a review of the IBM documentation puts the syslog default at 4,096 bytes). Formatted events stay under 4,096 bytes.
* No documented ArcSight HTTP push receiver fits this channel, so CEF over syslog is the path.
* Microsoft no longer supports the legacy Azure HTTP Data Collector API since September 14, 2026, although it still takes data. Anything for Sentinel uses a data collection rule.
* Microsoft's own diagnostic settings already cover raw Intune audit logs. The gap TenuVault fills is its own events: backup, restore, drift and alerts.

## Sentinel lab spike (read only, nothing built)

Question: can a public client with no secret, which is what the desktop app is, send to the Azure Monitor Logs Ingestion API with the signed-in admin's token?

What the lab tenant shows (Microsoft Graph, read only):

* The audience `https://monitor.azure.com` belongs to the "Azure Monitor Control Service" enterprise application.
* It publishes exactly one delegated permission, `AMA.Ingest`, described as letting Azure Monitor Agents reach Azure Monitor on behalf of the client device. It publishes no application roles and no `user_impersonation` style scope.
* Authorization for ingestion is an Azure role (Monitoring Metrics Publisher) on the data collection rule, as Microsoft documents. The documented credentials are a managed identity, workload identity federation or an app registration credential. No delegated user sign-in flow is documented for this API.

What this means: a token for the audience with the `AMA.Ingest` scope is the only delegated option an app registration can ask for. Its description points at agents, not at third party apps. Whether the ingestion endpoint accepts it for a signed-in admin who holds the role is not documented.

Not done: the end to end token test. It needs a data collection rule and a role assignment in a lab subscription and an interactive admin sign-in through a public client, which cannot run unattended. The lab has a Log Analytics workspace but no data collection rule. Until that test passes, treat direct desktop delivery to Sentinel as unproven. A relay such as a Logic App is the likely path.

## Open items

* Real ArcSight and QRadar interoperability is unverified until a customer or a stand-in collector tests it.
* CEF escaping rules are to be checked against the CEF Implementation Standard in Phase 1, because the spec PDF was not reachable during research.
* Datadog's log fields (`message`, `ddsource`, `ddtags`) do not map onto the TenuVault event as sent today, so a useful Datadog preset belongs to Phase 1. Whether the intake takes a single object or needs an array was not settled in research.
