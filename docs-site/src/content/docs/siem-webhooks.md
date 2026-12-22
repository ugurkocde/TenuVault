---
title: Send alerts to a SIEM
description: Send TenuVault alerts to Splunk, Sumo Logic or an Elastic Agent with the webhook channel, with the exact settings, the event fields and the limits.
---

The [webhook channel](/notifications/#webhook) posts one JSON event for every alert. A SIEM that accepts HTTPS posts can take it directly. This page lists the settings for three of them. Each recipe uses only what the webhook already has: a public https address, an optional secret header and the event body.

TenuVault never sends policy content, setting values or credentials in these events. See the field list under [Webhook fields for changes](/notifications/#webhook-fields-for-changes).

:::note
These recipes were checked against each product's documentation and against the request TenuVault sends. They have not been run against a live Splunk, Sumo Logic or Elastic deployment. Send a test from the channel and look for the event on the SIEM side before you rely on it.
:::

## Before you start

* Webhooks are part of [Alerts](/notifications/), which is a Pro feature.
* The address must start with `https://`. TenuVault refuses localhost and private network addresses such as `10.0.0.5`. It checks the address as you write it and does not look up host names. The sender must be able to reach it: the computer TenuVault runs on, or Azure Automation for the watcher.
* The desktop app sends alerts only while TenuVault runs. The [Azure watcher](/notifications/#alerts-while-this-computer-is-off-the-azure-watcher) sends Intune and Conditional Access changes, cloud backup results and missed backups while the computer is off, not restore or drift alerts. It has one webhook of its own, set up in Azure: a test from the desktop app says nothing about it. It cannot send a fixed secret header, because `-WebhookSecret` only signs requests (HMAC). So only the Sumo Logic recipe, which needs no header, works from the watcher.
* In TenuVault, open **Alerts** > **Channels** > **Add channel** and choose **Webhook (https POST)**. The three fields used below are **https URL**, **Secret header name (optional)** and **Secret value**. Select **Send test**, then choose the channel on the alerts you want to route.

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
3. In TenuVault, set **https URL** to the collector URL with the path `/services/collector/raw`, a channel and the source type, for example `https://splunk.example.com:8088/services/collector/raw?channel=<GUID>&sourcetype=tenuvault`. Splunk asks for a channel on raw requests: use any GUID you generate once and keep.
4. Set **Secret header name** to `Authorization` and **Secret value** to `Splunk ` followed by the token, for example `Splunk 12345678-1234-1234-1234-123456789012`.
5. Leave **Sign requests with the secret value (HMAC)** off. Splunk checks the token, not a signature.

Splunk does not remove duplicates by itself. TenuVault can send an alert again when it did not get the answer, so search on `eventId` and keep one row per value.

## Sumo Logic HTTP source

1. In Sumo Logic, add an HTTP Logs and Metrics source to a hosted collector and save it. In the **HTTP Source Address** dialog, choose **Presigned URL** and copy the URL. With **Auth Header**, Sumo Logic refuses requests without the header.
2. In TenuVault, paste that URL into **https URL**. Leave **Secret header name** and **Secret value** empty.

The URL is the credential. Anyone who has it can write to the source, so keep it out of tickets and chat. TenuVault never shows the URL again after you save the channel. Edit the channel and paste a new URL to replace it.

Remove duplicates by `eventId` in your searches. Unless you have a field extraction rule, read the field first: `| json "eventId" as eventId`.

This sends the events to Sumo Logic as logs. For records in Cloud SIEM, Sumo Logic also needs forwarding on the source and an [ingest mapping](https://www.sumologic.com/help/docs/cse/ingestion/sumo-logic-ingest-mapping/), which this page does not cover.

## Elastic Agent

The Elastic Agent **Custom HTTP Endpoint Logs** integration accepts a JSON post and stores it as a document.

1. Add the integration to an agent policy. By default it listens on `localhost`, port `8080` and path `/` without TLS. Choose a listen address and port that the computer with TenuVault can reach, and set the **URL** field to the path you want, for example `/tenuvault`. Under the advanced options, turn on TLS with a certificate that this computer trusts.
2. Under the advanced options, set the integration's secret header and secret value, for example `X-Elastic-Secret` and a long random value.
3. In TenuVault, set **https URL** to the integration's address with port and path, for example `https://elastic-agent.example.com:8080/tenuvault`. Set **Secret header name** and **Secret value** to the same two values.

Do not turn on the integration's own HMAC option. TenuVault signs the timestamp and the body together into fixed header names, so the signature does not match what the integration checks.

Remove duplicates by `eventId` in your queries. With the default settings, Elastic stores the event under `json`, so the field is `json.eventId`.

## What each event contains

Every post is one JSON object on a single line.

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

An event holds at most 20 items and 20 details, with limited text lengths. Twenty changes with a few settings each come to about 10 KB, and no event is larger than 1 MB.

## If a delivery fails

A failed **Send test** shows its result on the channel under **Channels**. It is tried once. Fix the channel and select **Send test** again.

Alerts from the desktop app are listed under **Deliveries** with their attempts and the last error, which names the HTTP status. TenuVault tries an alert up to five times with growing pauses when the destination does not answer, times out, or returns `408` or a server error. A `429` answer only delays it and does not count. Any other client error ends it at once. Select **Retry** after you fix the channel.

Alerts from the Azure watcher are not listed there. Its status on the **Alerts** page and the job output in Azure Automation show failed deliveries.

* `400` from Splunk: the channel is missing from the URL or not a GUID, the token is disabled or invalid, or it may not write to the index. TenuVault shows only the status. Splunk's [error codes](https://help.splunk.com/en/splunk-enterprise/get-data-in/get-started-with-getting-data-in/10.0/get-data-with-http-event-collector/troubleshoot-http-event-collector#possible-error-codes) and the log of the collector name the exact cause.
* `401` or `403` from Splunk: the token is wrong, disabled, or the **Secret value** is missing the `Splunk ` prefix.
* `404` from Splunk: the path is wrong. It must end in `/services/collector/raw`.
* A certificate error: the receiver's certificate must be valid for the host name you entered and issued by an authority the sender trusts. The desktop app uses the certificates of the operating system. The Azure watcher needs a publicly trusted certificate.

## Other SIEMs

For a SIEM that accepts an HTTPS post with a static header, the same fields apply: address, header name and value. If it expects another body format, such as CEF or LEEF over syslog, put a receiver in front that maps the event and keeps `eventId` and `occurredAt`. Return a success status only after the event was accepted.
