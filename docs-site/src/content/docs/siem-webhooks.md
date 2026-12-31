---
title: Send alerts to a SIEM
description: Send TenuVault alerts to Splunk, Datadog, Sumo Logic or an Elastic Agent with the webhook channel, with the exact settings and the limits.
---

The [webhook channel](/notifications/#webhook) can post alerts straight to Splunk, Datadog, Sumo Logic and an Elastic Agent. You choose the platform under **Send to**, and TenuVault sets the right header and body format. This page lists the steps on both sides.

TenuVault never sends policy content, setting values or credentials in these events. See the field list under [Webhook fields for changes](/notifications/#webhook-fields-for-changes).

:::note
These recipes were checked against each product's documentation and against the request TenuVault sends. They have not been run against a live Splunk, Datadog, Sumo Logic or Elastic deployment. Send a test from the channel and look for the event on the SIEM side before you rely on it.
:::

## Before you start

* Webhooks are part of [Alerts](/notifications/), which is a Pro feature.
* The address must start with `https://`. TenuVault refuses localhost and private network addresses such as `10.0.0.5`. It checks the address as you write it and does not look up host names. The sender must be able to reach it: the computer TenuVault runs on, or Azure Automation for the watcher.
* The desktop app sends alerts only while TenuVault runs. The [Azure watcher](/notifications/#alerts-while-this-computer-is-off-the-azure-watcher) sends Intune and Conditional Access changes, cloud backup results and missed backups while the computer is off, not restore or drift alerts. It has one webhook of its own, set up in Azure: a test from the desktop app says nothing about it. From runbook 1.7.0 it sends the same requests; see [Alerts while this computer is off](/notifications/#alerts-while-this-computer-is-off-the-azure-watcher) for its parameters.
* In TenuVault, open **Alerts** > **Channels** > **Add channel** and choose **Webhook (https POST)**. Pick the platform under **Send to**. **Body format** starts with the one that fits best. Select **Send test**, then choose the channel on the alerts you want to route.

## Splunk HTTP Event Collector

Use the raw endpoint, which takes the whole body as one event. The default JSON endpoint expects a different wrapper and does not fit this body.

1. In Splunk, create a source type for these events, for example `tenuvault`, with these settings. On Splunk Enterprise, put them into `props.conf`. On Splunk Cloud, add them under **Settings** > **Source types** in Splunk Web.

   ```ini
   [tenuvault]
   KV_MODE = json
   SHOULD_LINEMERGE = false
   TRUNCATE = 1000000
   ```

   `KV_MODE = json` makes the fields searchable. Without `TRUNCATE`, Splunk cuts events after 10,000 bytes by default, and an alert with twenty changes can be longer. The value covers every event TenuVault can send.
2. Create an HTTP Event Collector token and note the URL Splunk shows for your deployment. Leave indexer acknowledgment off: TenuVault does not ask Splunk later whether an event was indexed.
3. In TenuVault, choose **Splunk HEC (raw)**. Set **https URL** to the collector URL with the path `/services/collector/raw` and the source type, for example `https://splunk.example.com:8088/services/collector/raw?sourcetype=tenuvault`.
4. Paste the token alone into **HEC token**. TenuVault sends it as `Authorization: Splunk <token>`, together with the channel Splunk asks for on raw requests (`X-Splunk-Request-Channel`, your tenant ID).

<figure class="docs-screenshot" data-focus="51.5 29.3 21.4 2.2">
  <a href="/images/screenshots/siem-splunk.webp" aria-label="Open full-size screenshot of the Splunk webhook preset">
    <img src="/images/screenshots/siem-splunk.webp" alt="Add a channel with Webhook selected and Splunk HEC (raw) chosen under Send to" width="1440" height="2117" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose Splunk HEC (raw) to preselect Flat JSON and the Authorization header. Paste only the token into HEC token.</figcaption>
</figure>

With the body format **CEF**, use a source type that reads CEF instead.

Splunk does not remove duplicates by itself. TenuVault can send an alert again when it did not get the answer, so search on `eventId` (`externalId` with CEF) and keep one row per value.

## Datadog

1. In Datadog, create an API key. Note your site, for example `datadoghq.com` or `datadoghq.eu`.
2. In TenuVault, choose **Datadog**. Set **https URL** to `https://http-intake.logs.<site>/api/v2/logs` and paste the key into **API key**.

Each alert arrives as one log with `ddsource` and `service` set to `tenuvault`, tags with the tenant ID and the event type, and the title as message. Remove duplicates by `eventId`.

## Sumo Logic HTTP source

1. In Sumo Logic, add an HTTP Logs and Metrics source to a hosted collector and save it. In the **HTTP Source Address** dialog, choose **Presigned URL** and copy the URL. With **Auth Header**, Sumo Logic refuses requests without the header.
2. In TenuVault, choose **Sumo Logic** and paste that URL into **https URL**. There is no secret to enter.

The URL is the credential. Anyone who has it can write to the source, so keep it out of tickets and chat. TenuVault never shows the URL again after you save the channel. Edit the channel and paste a new URL to replace it.

Remove duplicates by `eventId` in your searches. Unless you have a field extraction rule, read the field first: `| json "eventId" as eventId`. With CEF, the same value is in `externalId`.

This sends the events to Sumo Logic as logs. For records in Cloud SIEM, Sumo Logic also needs forwarding on the source and an [ingest mapping](https://www.sumologic.com/help/docs/cse/ingestion/sumo-logic-ingest-mapping/), which this page does not cover.

## Elastic Agent

The Elastic Agent **Custom HTTP Endpoint Logs** integration accepts a JSON post and stores it as a document.

1. Add the integration to an agent policy. By default it listens on `localhost`, port `8080` and path `/` without TLS. Choose a listen address and port that the computer with TenuVault can reach, and set the **URL** field to the path you want, for example `/tenuvault`. Under the advanced options, turn on TLS with a certificate that this computer trusts.
2. Under the advanced options, set the integration's secret header and secret value, for example `X-Elastic-Secret` and a long random value.
3. In TenuVault, choose **Elastic Agent**. Set **https URL** to the integration's address with port and path, for example `https://elastic-agent.example.com:8080/tenuvault`. Enter the same secret header name and value as in step 2. TenuVault suggests `X-Elastic-Secret`.

Do not turn on the integration's own HMAC option.

Remove duplicates by `eventId` in your queries. With the default settings, Elastic stores the event under `json`, so the field is `json.eventId`.

## What each event contains

With **Flat JSON**, the default for these platforms, every post is one JSON object without nested lists. Datadog gets that object inside a list, as its intake expects. See [Flat JSON fields](/notifications/#flat-json-fields). **CEF** sends one line, see [CEF fields](/notifications/#cef-fields). With **Standard JSON**, every post is this object on a single line:

| Field | Value |
| --- | --- |
| `schema` | `tenuvault.notification/v1` |
| `eventId` | Stable ID of the event, the same on every retry. Also sent in the `X-TenuVault-Event-Id` header. |
| `type` | Event type such as `backup.failed`, `drift.detected` or `intune.change` |
| `severity` | `info`, `warning` or `critical` |
| `tenant` | Object with `id` and optional `name` |
| `occurredAt` | ISO 8601 time of the event |
| `title`, `summary` | Short text |
| `details` | List of `{ label, value }` pairs |
| `items` | List of changed items with `title` and optional `detail`, `actor`, `at` and `change`. `actor` is only there if the channel includes who made a change, which is off for new webhooks |
| `moreCount` | How many more items there were than the list holds |
| `source` | `desktop` or `azure-watcher` |
| `test` | `true` only on a test delivery |

An event holds at most 20 items and 20 details, with limited text lengths. Twenty changes with a few settings each come to about 10 KB in Standard JSON, and no event is larger than 1 MB. A CEF line has at most 4,096 bytes.

## If a delivery fails

A failed **Send test** shows its result on the channel under **Channels**. It is tried once. Fix the channel and select **Send test** again.

Alerts from the desktop app are listed under **Deliveries** with their attempts and the last error, which names the HTTP status. TenuVault tries an alert up to five times with growing pauses when the destination does not answer, times out, or returns `408` or a server error. A `429` answer only delays it and does not count. Any other client error ends it at once. Select **Retry** after you fix the channel.

Alerts from the Azure watcher are not listed there. Its status on the **Alerts** page and the job output in Azure Automation show failed deliveries.

* `400` from Splunk: the token is disabled or invalid, or it may not write to the index. TenuVault shows only the status. Splunk's [error codes](https://help.splunk.com/en/splunk-enterprise/get-data-in/get-started-with-getting-data-in/10.0/get-data-with-http-event-collector/troubleshoot-http-event-collector#ariaid-title4) and the log of the collector name the exact cause.
* `401` or `403`: the token or key is wrong or disabled.
* `404` from Splunk: the path is wrong. It must end in `/services/collector/raw`.
* A certificate error: the receiver's certificate must be valid for the host name you entered and issued by an authority the sender trusts. The desktop app uses the certificates of the operating system. The Azure watcher needs a publicly trusted certificate.

## Other SIEMs

For a SIEM that accepts an HTTPS post with a static header, the same fields apply: address, header name and value. Use **Generic webhook** and pick the body format. For syslog, such as ArcSight and QRadar, use a [Syslog over TLS](/notifications/#syslog-over-tls) channel. If your SIEM expects something else, put a receiver in front that maps the event and keeps `eventId` and `occurredAt`. Return a success status only after the event was accepted.
