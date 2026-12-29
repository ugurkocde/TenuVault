import { resolveIncludeActor } from "../../../shared/notifications/actors"
import { backupTypeUse } from "../../../shared/services/backup-use"
import type { RouteModule } from "../../api/host"
import { allows } from "../../../shared/plans"
import { typeForFolder } from "../../../shared/intune/registry"
import { NOTIFICATION_EVENT_TYPES, testEvent } from "../../../shared/notifications/envelope"
import { changeEvent } from "../../../shared/notifications/audit"
import { MASS_CHANGE_EVENT, MASS_CHANGE_RUNBOOK_VERSION, massChangeEnvelope, parseMassChange } from "../../../shared/notifications/mass-change"
import { describeConditions, hasConditions, isChangeEventType, parseConditions, parseDelivery, watcherAlertsHash } from "../../../shared/notifications/alerts"
import { DEFAULT_CARD_LAYOUT, isDefaultLayout, parseCardLayout, styleIssues } from "../../../shared/notifications/layout"
import { isWebhookFormat, WEBHOOK_FORMATS, webhookBody } from "../../../shared/notifications/formats"
import { channelFormat, fitsHeader, isReservedHeader, isWebhookPreset, WEBHOOK_FORMAT_INFO, WEBHOOK_PRESET_INFO } from "../../../shared/notifications/webhook-presets"
import { canRead, type FeatureDeps } from "../deps"
import { normalizeBackupStatus } from "../../../portal/lib/backup-health"
import type { BackupSummary } from "../../../portal/components/backup/types"
import { DOMAINS } from "../domains"
import { MAX_RECORDS, type Stored } from "../records"
import { featureRoute, FeatureError, optionalText, text, type ActionHandler, type Body } from "../route"
import { validateHeader, validateWebhookUrl } from "../health-review/rules"
import {
  isChannelKind,
  isEventType,
  isSeverity,
  MAX_CHANNELS,
  MAX_RULES,
  WATCHER_ALERTS_FILE_RUNBOOK,
  parseRecipients,
  urlHost,
  type AuditWatchRecord,
  type CardLayoutRecord,
  type ChannelRecord,
  type RuleRecord,
} from "./model"
import { watcherPreflight } from "./watcher-deploy/preflight"
import { validateSyslogSettings, type SyslogSettingsInput } from "./syslog"
import { publicSyslogSettings, SYSLOG_FORMAT_LABELS, type SyslogSettings } from "../../../shared/notifications/syslog"
import { cancelWatcherDeploy, confirmWatcherDeploy, markInterruptedWatcherDeploys, publicWatcherDeploy, resumePendingWatcherHandovers, resumeWatcherDeploy, startWatcherDeploy, watcherDeployOf, WatcherDeployError } from "./watcher-deploy/engine"
import { EMPTY_WATCHER_DEPLOY_ACK, versionAtLeast, type WatcherDeployAck, type WatcherDeployPlanInput } from "../../../shared/notifications/watcher-deploy"
import {
  alertMatcher,
  auditWatchOf,
  cardLayoutOf,
  channelsOf,
  layoutOf,
  checkWatcher,
  syslogMessageOf,
  channelLogEntry,
  copyRulesToTenants,
  defaultAuditWatch,
  envelopeForChannel,
  previewChangeAlert,
  retryDelivery,
  defaultConditionalAccessWatch,
  deliverToChannel,
  describeWebhookRequest,
  emit,
  outboxOf,
  visibleOutbox,
  pollAuditWatch,
  rulesOf,
  saveAuditWatch,
  pushWatcherAlerts,
  saveWatcherSync,
  sentAsFor,
  syncWatcherAlerts,
  tick,
  uncoveredWatcherEvents,
  watcherAlertsDocument,
  writeWatcherAlerts,
  type AuditWatchChange,
} from "./service"

const TICK_MS = 60_000

/** Intune audit categories as returned by getAuditCategories (checked 2026-11-05), for when Graph cannot be asked. */
export const KNOWN_AUDIT_CATEGORIES = [
  "AdminTask", "Application", "AssignmentFilter", "Autopilot", "Compliance", "ConditionalAccess", "Deployment", "Device",
  "DeviceConfiguration", "DeviceIntent", "DeviceIntentSetting", "DeviceInventory", "DeviceSecurity", "DeviceSetupConfiguration",
  "EBookManagement", "Enrollment", "EndpointPrivilegeMgmt", "GroupPolicyAnalytics", "OnPremiseAccess", "Other", "RemoteHelp",
  "Role", "SoftwareUpdates",
] as const

/** Shown with every syslog channel: it never runs anywhere but here. */
export const SYSLOG_RUNTIME_NOTE =
  "Syslog channels send only while TenuVault runs on this computer, and only to a collector this computer can reach. The Azure watcher does not send to them."

export const RUNTIME_NOTE =
  "Desktop alerts and change watching run only while TenuVault is running on this computer and you are signed in to the tenant. For alerts while this computer is off, set up the Azure watcher runbook and copy your alerts to it. Undelivered notifications stay queued and retry on the next launch."

function deliveryStatus(deps: FeatureDeps, tenantId: string) {
  const outbox = outboxOf(deps, tenantId)
  return {
    // Sent and failed entries can be reclaimed. Only pending work can block new alerts.
    deliveryQueueFull: outbox.filter(entry => entry.state === "pending").length >= MAX_RECORDS,
    deliveries: visibleOutbox(deps, tenantId, outbox).slice(-50).reverse().map((entry) => ({
      id: entry.id,
      eventId: entry.eventId,
      eventType: entry.envelope.type,
      title: entry.envelope.title,
      channelTitle: entry.channelTitle,
      state: entry.state,
      attempts: entry.attempts,
      lastError: entry.lastError,
      at: entry.sentAt ?? entry.createdAt,
    })),
  }
}

/** /api/notifications. Channels, rules, audit watching, test sends and delivery state per tenant. */
export function routes(deps: FeatureDeps): Record<string, RouteModule> {
  const handlers: Record<string, ActionHandler> = {
    "get-status": ({ tenantId, deps, plan }) => ({
      licensed: allows(plan, "notifications"),
      runtimeNote: RUNTIME_NOTE,
      syslogNote: SYSLOG_RUNTIME_NOTE,
      channels: channelsOf(deps, tenantId).map((channel) => publicChannel(channel, auditWatchOf(deps, tenantId)?.includeActor)),
      rules: rulesOf(deps, tenantId).map(publicRule),
      auditWatch: publicAuditWatch(auditWatchOf(deps, tenantId)),
      // Whether the Azure watcher runs these alerts: the hash its heartbeat reported, against now.
      watcherAlerts: watcherAlertsStatus(deps, tenantId),
      watcherDeploy: (() => { const deploy = watcherDeployOf(deps, tenantId); return deploy ? publicWatcherDeploy(deploy, tenantId) : null })(),
      signedIn: canRead(deps, tenantId),
      ...deliveryStatus(deps, tenantId),
    }),

    "add-channel": async ({ tenantId, body, deps, actor }) => {
      const channels = channelsOf(deps, tenantId)
      const requireRoom = () => { if (channelsOf(deps, tenantId).length >= MAX_CHANNELS) throw new FeatureError("Remove a channel before adding another.") }
      requireRoom()
      if (!isChannelKind(body.kind)) throw new FeatureError("kind must be local, webhook, teams, email or syslog")
      const kind = body.kind
      if (kind === "local" && channels.some((channel) => channel.kind === "local")) throw new FeatureError("Local notifications are already set up for this tenant.", 409)
      let url: string | null = null
      let headerName: string | null = null
      let headerValue: string | null = null
      let signRequests = false
      let format: ChannelRecord["format"]
      let preset: ChannelRecord["preset"]
      if (kind === "webhook" || kind === "teams") {
        const checked = validateWebhookUrl(text(body, "url", 2000))
        if (!checked.ok) throw new FeatureError(checked.error)
        url = checked.url
      }
      if (kind === "webhook") {
        const settings = webhookSettings({ headerName: optionalText(body, "headerName", 64), headerValue: typedSecret(body), signRequests: bool(body, "signRequests") ?? false }, body, true)
        checkWebhookHeader(settings, null)
        ;({ headerName, headerValue, signRequests, format, preset } = settings)
      }
      let recipients: ChannelRecord["recipients"] = []
      if (kind === "email") {
        const parsed = parseRecipients(body.recipients)
        if (!parsed.ok) throw new FeatureError(parsed.error)
        recipients = parsed.recipients
      }
      let syslog: SyslogSettings | null = null
      if (kind === "syslog") syslog = await syslogSettings(deps, body, null)
      const fallbackTitle = kind === "local" ? "This computer" : kind === "email" ? "Email" : kind === "teams" ? "Teams channel" : kind === "syslog" ? syslog!.host.slice(0, 120) : new URL(url!).hostname
      const value: ChannelRecord = {
        kind,
        includeActor: resolveIncludeActor({ kind, includeActor: bool(body, "includeActor") }),
        title: optionalText(body, "title", 120) ?? fallbackTitle,
        status: "enabled",
        summary: kind === "syslog" ? summaryFor(kind, url, undefined, syslog) : summaryFor(kind, url, { format, preset }),
        enabled: true,
        url,
        headerName,
        headerValue,
        signRequests,
        ...(kind === "webhook" ? { format, preset } : {}),
        recipients,
        ...(syslog ? { syslog } : {}),
        lastDelivery: null,
        deliveries: [],
      }
      // Another channel can have been added during the address lookup.
      requireRoom()
      const created = deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, tenantId, value, { actor, reason: `Notification channel added (${kind})` })
      return { channel: publicChannel(created) }
    },

    "update-channel": async ({ tenantId, body, deps, actor }) => {
      const channel = requireChannel(deps, tenantId, body)
      const changes: Partial<ChannelRecord> = {}
      const notes: string[] = []
      const includeActor = bool(body, "includeActor")
      if (includeActor !== undefined) {
        changes.includeActor = includeActor
        if (includeActor !== resolveIncludeActor(channel, auditWatchOf(deps, tenantId)?.includeActor)) notes.push(includeActor ? "actor names on" : "actor names off")
      }
      const enabled = bool(body, "enabled")
      if (enabled !== undefined) { changes.enabled = enabled; changes.status = enabled ? "enabled" : "disabled"; notes.push(enabled ? "enabled" : "disabled") }
      // Another platform never gets the stored secret: webhookSettings drops it.
      const newPreset = isWebhookPreset(body.preset) && body.preset !== channelFormat(channel).preset
      const title = optionalText(body, "title", 120)
      if (title) { changes.title = title; notes.push("renamed") }
      // URLs and secrets are write only: an omitted or empty value keeps the stored one, so an
      // edit dialog never has to show them. clearSecret removes the secret explicitly.
      if ((channel.kind === "webhook" || channel.kind === "teams") && typeof body.url === "string" && body.url.trim()) {
        const checked = validateWebhookUrl(text(body, "url", 2000))
        if (!checked.ok) throw new FeatureError(checked.error)
        // A stored secret was entered for the stored address and never follows to another one.
        if (channel.kind === "webhook" && channel.headerValue && checked.url !== channel.url && bool(body, "clearSecret") !== true && !typedSecret(body) && !newPreset) {
          throw new FeatureError("The address changed, so enter the secret again or remove it. TenuVault never sends a stored secret to a new address.")
        }
        changes.url = checked.url
        changes.summary = summaryFor(channel.kind, checked.url, channel)
        notes.push("URL replaced")
      }
      const clearSecret = bool(body, "clearSecret") === true
      if (channel.kind === "webhook" && (body.headerName !== undefined || typedSecret(body) !== null || clearSecret)) {
        // Removing the secret also removes its header name: a name without a value is no header.
        const headerName = clearSecret ? null : body.headerName !== undefined ? optionalText(body, "headerName", 64) : channel.headerName
        const replaced = typedSecret(body)
        const headerValue = clearSecret ? null : replaced ?? channel.headerValue
        // Checked below against the preset the channel ends up with, which may fix the header name.
        changes.headerName = headerValue ? headerName : null
        changes.headerValue = headerValue
        if (clearSecret) changes.signRequests = false
        notes.push(clearSecret ? "secret removed" : replaced ? "secret replaced" : "header renamed")
      }
      const signRequests = clearSecret ? undefined : bool(body, "signRequests")
      if (signRequests !== undefined && channel.kind === "webhook") {
        const secret = changes.headerValue !== undefined ? changes.headerValue : channel.headerValue
        if (signRequests && !secret) throw new FeatureError("Request signing needs a secret value.")
        // A signing key never left this computer, so it does not become a header value.
        if (!signRequests && channel.signRequests && channel.headerValue && !newPreset && !typedSecret(body)) throw new FeatureError("The stored secret is a signing key and is never sent. To turn signing off, enter a new secret for the header or remove the stored one.")
        changes.signRequests = signRequests
        notes.push(signRequests ? "signing on" : "signing off")
      }
      // A preset fixes or defaults the header and allows some formats; every webhook change is
      // checked against the preset it ends up with.
      if (channel.kind === "webhook" && (body.preset !== undefined || body.format !== undefined || body.headerName !== undefined || body.headerValue !== undefined || body.signRequests !== undefined || clearSecret)) {
        const before = channelFormat(channel)
        if (isWebhookPreset(body.preset) && body.preset !== before.preset && !changes.url) throw new FeatureError(`Enter the address of ${WEBHOOK_PRESET_INFO[body.preset].label} too. The stored address belongs to the previous destination.`)
        const settings = webhookSettings({ ...channel, ...changes }, body, false)
        checkWebhookHeader(settings, channel)
        if (channel.headerValue && !settings.headerValue && !clearSecret) notes.push("secret removed")
        Object.assign(changes, settings)
        if (settings.preset !== before.preset) notes.push(`preset ${WEBHOOK_PRESET_INFO[settings.preset].label}`)
        if (settings.format !== before.format) notes.push(`format ${WEBHOOK_FORMAT_INFO[settings.format].label}`)
        changes.summary = summaryFor(channel.kind, changes.url ?? channel.url, settings)
      }
      if (channel.kind === "syslog" && SYSLOG_FIELDS.some((key) => body[key] !== undefined)) {
        const syslog = await syslogSettings(deps, body, channel.syslog ?? null)
        // The address lookup takes time. Settings saved meanwhile are newer than the ones merged here.
        const current = channelsOf(deps, tenantId).find((entry) => entry.id === channel.id)
        const settings = (value: ChannelRecord | undefined) => JSON.stringify([value?.syslog, value?.title, value?.enabled, value?.includeActor])
        if (settings(current) !== settings(channel)) throw new FeatureError("The channel changed while these settings were being checked. Open the channel again and repeat the change.", 412)
        changes.syslog = syslog
        changes.summary = summaryFor("syslog", null, undefined, syslog)
        notes.push("collector settings changed")
      }
      if (channel.kind === "email" && body.recipients !== undefined) {
        const parsed = parseRecipients(body.recipients)
        if (!parsed.ok) throw new FeatureError(parsed.error)
        changes.recipients = parsed.recipients
        notes.push("recipients changed")
      }
      const updated = deps.records.update<ChannelRecord>(DOMAINS.notificationChannels, tenantId, channel.id, (value) => ({ ...value, ...changes }), { actor, reason: notes.length ? `Channel ${notes.join(", ")}` : "Channel saved" })
      return { channel: publicChannel(updated!, auditWatchOf(deps, tenantId)?.includeActor) }
    },

    // Turning a channel off stays free on every plan, like revoking it.
    "revoke-disable-channel": ({ tenantId, body, deps, actor }) => {
      const channel = requireChannel(deps, tenantId, body)
      const updated = deps.records.update<ChannelRecord>(DOMAINS.notificationChannels, tenantId, channel.id, (value) => ({ ...value, enabled: false, status: "disabled" as const }), { actor, reason: "Channel turned off" })
      return { channel: publicChannel(updated!, auditWatchOf(deps, tenantId)?.includeActor) }
    },

    // Free like every revoke: removing a channel may also take it out of the rules that use it.
    // A rule left without channels is turned off, never deleted, so its choices are kept.
    "revoke-channel": ({ tenantId, body, deps, actor }) => {
      const channel = requireChannel(deps, tenantId, body)
      deps.records.remove(DOMAINS.notificationChannels, tenantId, channel.id)
      let rulesUpdated = 0
      if (bool(body, "removeFromRules") === true) {
        // Ids of channels removed earlier are dropped too, so "no channel left" means no live one.
        const live = new Set(channelsOf(deps, tenantId).map((entry) => entry.id))
        for (const rule of rulesOf(deps, tenantId).filter((candidate) => candidate.channelIds.includes(channel.id))) {
          deps.records.update<RuleRecord>(DOMAINS.notificationRules, tenantId, rule.id, (value) => {
            const channelIds = value.channelIds.filter((id) => live.has(id))
            const next: RuleRecord = { ...value, channelIds, ...(channelIds.length === 0 ? { enabled: false, status: "disabled" as const } : {}) }
            next.summary = ruleSummary(next)
            return next
          }, { actor, reason: `Channel ${channel.title} removed from the rule` })
          rulesUpdated++
        }
      }
      return { removed: channel.id, rulesUpdated }
    },

    "test-channel": async ({ tenantId, body, deps, actor }) => {
      const channel = requireChannel(deps, tenantId, body)
      const envelope = testEvent({ tenantId, tenantName: deps.tenant(tenantId)?.name ?? null, occurredAt: deps.now().toISOString(), channelTitle: channel.title, source: "desktop" })
      // The layout editor sends a test with the layout being edited, before it is saved.
      const layout = body.layout !== undefined ? parseCardLayout(body.layout) : undefined
      if (layout && styleIssues(layout.base).length) throw new FeatureError(styleIssues(layout.base)[0]!.message)
      const delivery = channelLogEntry(await deliverToChannel(deps, tenantId, channel, envelope, layout))
      const updated = deps.records.update<ChannelRecord>(DOMAINS.notificationChannels, tenantId, channel.id, (value) => ({ ...value, lastDelivery: delivery, deliveries: [...value.deliveries, delivery].slice(-20) }), { actor, reason: delivery.ok ? "Test delivery succeeded" : `Test delivery failed: ${delivery.error ?? "unknown error"}` })
      // A collector can take its time, and the channel can be removed meanwhile.
      if (!updated) throw new FeatureError("Channel not found", 404)
      return { delivery, channel: publicChannel(updated, auditWatchOf(deps, tenantId)?.includeActor) }
    },

    "preview-event": ({ tenantId, body, deps }) => {
      const channel = typeof body.channelId === "string" ? requireChannel(deps, tenantId, body) : null
      const envelope = testEvent({ tenantId, tenantName: deps.tenant(tenantId)?.name ?? null, occurredAt: deps.now().toISOString(), channelTitle: channel?.title ?? "Preview", source: "desktop" })
      if (channel?.kind === "webhook") {
        const sentAs = sentAsFor(deps, tenantId, channel)
        const built = webhookBody(envelope, { format: sentAs.format, datadog: sentAs.preset === "datadog", deviceVersion: sentAs.deviceVersion })
        return { body: built.contentType === "application/json" ? JSON.stringify(JSON.parse(built.body), null, 2) : built.body, envelope, format: sentAs.format }
      }
      // A syslog channel shows the exact message it sends (without the octet count in front).
      const syslog = channel?.kind === "syslog" ? syslogMessageOf(deps, channel, envelope) : null
      return { body: JSON.stringify(envelope, null, 2), envelope, ...(syslog ? { syslogLine: syslog.message, syslogBytes: syslog.bytes } : {}) }
    },

    "add-rule": ({ tenantId, body, deps, actor }) => {
      if (rulesOf(deps, tenantId).length >= MAX_RULES) throw new FeatureError("Remove an alert before adding another.")
      const value: RuleRecord = {
        title: optionalText(body, "title", 120) ?? "Alert",
        status: "enabled",
        summary: "",
        enabled: bool(body, "enabled") ?? true,
        eventTypes: eventTypes(body.eventTypes),
        minSeverity: severity(body.minSeverity),
        channelIds: channelIds(deps, tenantId, body.channelIds),
        mode: body.mode === "digest" ? "digest" : "immediate",
        conditions: conditions(body.conditions),
        delivery: delivery(body.delivery),
        ...(body.massChange !== undefined ? { massChange: massChange(body.massChange) } : {}),
      }
      requireMassChangeThresholds(value)
      value.summary = ruleSummary(value)
      value.status = value.enabled ? "enabled" : "disabled"
      const created = deps.records.create<RuleRecord>(DOMAINS.notificationRules, tenantId, value, { actor, reason: "Alert added" })
      return { rule: publicRule(created) }
    },

    "update-rule": ({ tenantId, body, deps, actor }) => {
      const rule = requireRule(deps, tenantId, body)
      const changes: Partial<RuleRecord> = {}
      const enabled = bool(body, "enabled")
      if (enabled !== undefined) { changes.enabled = enabled; changes.status = enabled ? "enabled" : "disabled" }
      const title = optionalText(body, "title", 120)
      if (title) changes.title = title
      if (body.eventTypes !== undefined) changes.eventTypes = eventTypes(body.eventTypes)
      if (body.minSeverity !== undefined) changes.minSeverity = severity(body.minSeverity)
      if (body.channelIds !== undefined) changes.channelIds = channelIds(deps, tenantId, body.channelIds)
      if (body.mode !== undefined) changes.mode = body.mode === "digest" ? "digest" : "immediate"
      if (body.conditions !== undefined) changes.conditions = conditions(body.conditions)
      if (body.delivery !== undefined) changes.delivery = delivery(body.delivery)
      if (body.massChange !== undefined) changes.massChange = massChange(body.massChange)
      requireMassChangeThresholds({ ...rule, ...changes })
      const updated = deps.records.update<RuleRecord>(DOMAINS.notificationRules, tenantId, rule.id, (value) => {
        const next = { ...value, ...changes }
        next.summary = ruleSummary(next)
        return next
      }, { actor, reason: "Alert changed" })
      return { rule: publicRule(updated!) }
    },

    // A sample change sent to the alert's channels now, outside the outbox, marked as a test.
    "test-rule": async ({ tenantId, body, deps, actor }) => {
      const rule = requireRule(deps, tenantId, body)
      const channels = channelsOf(deps, tenantId).filter((channel) => rule.channelIds.includes(channel.id))
      if (channels.length === 0) throw new FeatureError("This alert sends to no channel. Edit it and pick one.")
      const envelope = sampleAlertEnvelope(deps, tenantId, rule)
      const results = []
      // A collector can take seconds, so its test starts right away and holds up no other channel.
      const syslogTests = new Map(channels.filter((channel) => channel.kind === "syslog").map((channel) => [channel.id, deliverToChannel(deps, tenantId, channel, envelope)]))
      const others = new Map<string, Awaited<ReturnType<typeof deliverToChannel>>>()
      for (const channel of channels) if (!syslogTests.has(channel.id)) others.set(channel.id, await deliverToChannel(deps, tenantId, channel, envelope))
      for (const channel of channels) {
        const delivery = channelLogEntry(others.get(channel.id) ?? await syslogTests.get(channel.id)!)
        deps.records.update<ChannelRecord>(DOMAINS.notificationChannels, tenantId, channel.id, (value) => ({ ...value, lastDelivery: delivery, deliveries: [...value.deliveries, delivery].slice(-20) }), { actor, reason: delivery.ok ? `Alert test for ${rule.title} delivered` : `Alert test for ${rule.title} failed: ${delivery.error ?? "unknown error"}` })
        results.push({ channelId: channel.id, channelTitle: channel.title, ok: delivery.ok, error: delivery.error })
      }
      return { results, envelope }
    },

    // Writes the alerts to the watcher's alerts.json, which it reads on its next run, so the
    // setup script does not run again. Also turns updating on every change on or off.
    "push-watcher-alerts": async ({ tenantId, body, deps, actor }) => {
      const auto = bool(body, "auto")
      if (auto !== undefined) saveWatcherSync(deps, tenantId, { auto }, actor, auto ? "Watcher alerts update on every change" : "Watcher alerts update only on request")
      if (bool(body, "write") === false) return { watcherAlerts: watcherAlertsStatus(deps, tenantId) }
      const result = await pushWatcherAlerts(deps, tenantId, actor)
      if (!result.ok) throw new FeatureError(result.error, result.status)
      return { ...result, watcherAlerts: watcherAlertsStatus(deps, tenantId) }
    },

    "revoke-pause-watcher": async ({ tenantId, deps, actor }) => {
      const result = await writeWatcherAlerts(deps, tenantId, actor, { paused: true })
      if (!result.ok) throw new FeatureError(result.error, result.status)
      return { ...result, watcherAlerts: watcherAlertsStatus(deps, tenantId) }
    },

    // Read-only Azure check for the in-app watcher setup: what exists, what this sign-in may
    // do, and the exact plan a later start must still match.
    "watcher-preflight": async ({ tenantId, body, deps }) => watcherPreflight(deps, tenantId, watcherPlanInput(body)),

    "watcher-deploy-start": async ({ tenantId, body, deps, actor }) => {
      try {
        const job = await startWatcherDeploy(deps, tenantId, actor, watcherPlanInput(body), watcherAck(body), optionalText(body, "planHash", 100))
        return { job }
      } catch (error) {
        if (error instanceof WatcherDeployError) throw new FeatureError(error.message, error.status)
        throw error
      }
    },

    "get-watcher-deploy": ({ tenantId, body, deps }) => {
      const deploy = watcherDeployOf(deps, tenantId, optionalText(body, "jobId", 100))
      return { job: deploy ? publicWatcherDeploy(deploy, tenantId) : null }
    },

    "watcher-deploy-resume": async ({ tenantId, body, deps, actor }) => {
      try {
        return { job: await resumeWatcherDeploy(deps, tenantId, actor, optionalText(body, "jobId", 100)) }
      } catch (error) {
        if (error instanceof WatcherDeployError) throw new FeatureError(error.message, error.status)
        throw error
      }
    },

    "watcher-deploy-confirm": async ({ tenantId, body, deps, actor }) => {
      const confirmation = body.confirmation
      if (confirmation !== "roles" && confirmation !== "destination" && confirmation !== "grant") throw new FeatureError("confirmation must be roles, destination or grant")
      try {
        return { job: await confirmWatcherDeploy(deps, tenantId, actor, optionalText(body, "jobId", 100), confirmation) }
      } catch (error) {
        if (error instanceof WatcherDeployError) throw new FeatureError(error.message, error.status)
        throw error
      }
    },

    // Cancelling never deletes Azure resources and never flips ownership: it only stops here.
    "revoke-watcher-deploy": async ({ tenantId, body, deps, actor }) => {
      try {
        return { job: await cancelWatcherDeploy(deps, tenantId, actor, optionalText(body, "jobId", 100)) }
      } catch (error) {
        if (error instanceof WatcherDeployError) throw new FeatureError(error.message, error.status)
        throw error
      }
    },

    // The alerts and channel bindings as the Azure watcher reads them (setup -AlertRulesPath).
    "export-watcher-alerts": ({ tenantId, deps }) => {
      // For a run of the setup script, which brings the current runbook.
      const { document, skipped, desktopOnlySyslog } = watcherAlertsDocument(deps, tenantId, { requireOwnership: false })
      // Events the watcher produces that no copied alert takes stop reaching any destination.
      const uncovered = uncoveredWatcherEvents(document)
      return { document, json: JSON.stringify(document, null, 2), skipped, uncovered, desktopOnlySyslog }
    },

    // Policy names from the newest backup and setting names seen in recent alerts, for the
    // pickers of the alert dialog. A failure to read backups leaves the list empty.
    "list-alert-suggestions": async ({ tenantId, deps }) => {
      const settings = new Set<string>()
      for (const entry of visibleOutbox(deps, tenantId)) for (const item of entry.envelope.items) for (const name of item.change?.settings ?? []) settings.add(name)
      for (const rule of rulesOf(deps, tenantId)) for (const name of parseConditions(rule.conditions)?.settingNames ?? []) settings.add(name)
      let policies: Array<{ name: string; type: string; service: "intune" | "conditionalAccess" }> = []
      let backup: { id: string; at: string | null } | null = null
      let error: string | null = null
      try {
        const listed = await deps.api("/api/list-backups", tenantId)
        if (!listed.ok) throw new Error(`The backup list answered HTTP ${listed.status}.`)
        const listing = (await listed.json().catch(() => ({}))) as { backups?: Array<BackupSummary & { timestamp?: string; createdAt?: string }> }
        // The newest complete backup, else the newest partial one; unavailable or running ones list nothing.
        const backups = (listing.backups ?? []).filter((entry) => typeof entry.id === "string")
        const chosen = backups.find((entry) => normalizeBackupStatus(entry) === "success") ?? backups.find((entry) => normalizeBackupStatus(entry) === "partial")
        if (chosen?.id) {
          backup = { id: chosen.id, at: chosen.timestamp ?? chosen.createdAt ?? null }
          const read = await deps.api("/api/list-backup-contents", tenantId, { backupId: chosen.id })
          if (!read.ok) throw new Error(`The backup contents answered HTTP ${read.status}.`)
          const contents = (await read.json().catch(() => ({}))) as { content?: { groups?: Array<{ folder?: string; label?: string; policies?: Array<{ displayName?: string }> }> } }
          const seen = new Set<string>()
          for (const group of contents.content?.groups ?? []) {
            // Inventory such as Autopilot devices names devices, not policies.
            const type = typeForFolder(group.folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : group.folder ?? "")
            const service = type && backupTypeUse(type).auditService
            if (!service) continue
            for (const policy of group.policies ?? []) {
              const name = (policy.displayName ?? "").trim()
              const key = `${service}|${name.toLowerCase()}`
              if (!name || seen.has(key)) continue
              seen.add(key)
              policies.push({ name: name.slice(0, 200), type: (group.label ?? group.folder ?? "").slice(0, 120), service })
            }
          }
          policies = policies.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 3000)
        }
      } catch (failure) {
        error = failure instanceof Error ? failure.message.slice(0, 200) : "The backups could not be read."
      }
      return { policies, settings: [...settings].sort((a, b) => a.localeCompare(b)).slice(0, 500), backup, error }
    },

    // What an alert, saved or still being edited, would have sent for the last days. Reads the
    // audit logs; nothing is queued, sent or remembered.
    "preview-rule": async ({ tenantId, body, deps }) => {
      const types = eventTypes(body.eventTypes)
      if (!types.some((type) => type === MASS_CHANGE_EVENT || isChangeEventType(type))) throw new FeatureError("A preview reads the audit logs, so the alert needs Intune change or Conditional Access change.")
      if (!canRead(deps, tenantId)) throw new FeatureError("Sign in to this tenant to read its audit logs.")
      const days = Math.min(30, Math.max(1, Math.round(Number(body.days ?? 7)) || 7))
      return previewChangeAlert(deps, tenantId, { id: "preview", enabled: true, eventTypes: types, minSeverity: severity(body.minSeverity), conditions: conditions(body.conditions), delivery: delivery(body.delivery), massChange: massChange(body.massChange) }, days)
    },

    // One delivery with the event it carried, for the delivery view. Stored data only.
    "get-delivery": ({ tenantId, body, deps }) => {
      const entry = visibleOutbox(deps, tenantId).find((candidate) => candidate.id === text(body, "deliveryId", 100))
      if (!entry) throw new FeatureError("Delivery not found", 404)
      const channel = channelsOf(deps, tenantId).find((candidate) => candidate.id === entry.channelId)
      const envelope = envelopeForChannel(entry.envelope, channel ?? null, auditWatchOf(deps, tenantId)?.includeActor)
      // A webhook delivery shows the request as it was built, with secrets and the address path hidden.
      const sentAs = entry.sentAs ?? (channel?.kind === "webhook" ? sentAsFor(deps, tenantId, channel) : null)
      const actorAllowed = Boolean(channel && resolveIncludeActor(channel, auditWatchOf(deps, tenantId)?.includeActor))
      const queued = !entry.sentAs && entry.attempts === 0 && entry.lastStatus === null
      const request = sentAs ? { ...describeWebhookRequest(entry.envelope, sentAs, actorAllowed, !entry.sentAs && !queued), queued } : null
      // The message of the last attempt as sent, unless it names who made a change and the channel no longer does.
      const sent = entry.syslogSent && (envelope === entry.envelope || !entry.syslogSent.actor) ? entry.syslogSent : null
      const syslog = sent ?? (channel?.kind === "syslog" ? syslogMessageOf(deps, channel, envelope) : null)
      return { id: entry.id, state: entry.state, attempts: entry.attempts, lastError: entry.lastError, sentAt: entry.sentAt, channelTitle: entry.channelTitle, channelKind: channel?.kind ?? null, envelope, request, ...(syslog ? { syslogLine: syslog.message, syslogBytes: syslog.bytes, syslogRebuilt: !sent } : {}) }
    },

    "retry-delivery": async ({ tenantId, body, deps, actor }) => {
      const retried = await retryDelivery(deps, tenantId, text(body, "deliveryId", 100), actor)
      if (!retried) throw new FeatureError("Only a failed delivery can be retried.", 409)
      return { state: retried.state, lastError: retried.lastError, attempts: retried.attempts }
    },

    // Copies alerts to other connected tenants of the license (MSP portfolio).
    "portfolio-copy-rules": ({ tenantId, body, deps, actor, targetTenants }) => {
      if (!Array.isArray(body.ruleIds) || body.ruleIds.length === 0 || body.ruleIds.some((id) => typeof id !== "string")) throw new FeatureError("Pick at least one alert to copy.")
      if (targetTenants.length === 0) throw new FeatureError("Pick at least one tenant to copy to.")
      const known = new Set(rulesOf(deps, tenantId).map((rule) => rule.id))
      const ruleIds = (body.ruleIds as string[]).filter((id) => known.has(id))
      if (ruleIds.length === 0) throw new FeatureError("The picked alerts no longer exist.")
      return { results: copyRulesToTenants(deps, tenantId, ruleIds, targetTenants, actor, ruleSummary).map((result) => ({ ...result, tenantName: deps.tenant(result.tenantId)?.name ?? result.tenantId })) }
    },


    "revoke-rule": ({ tenantId, body, deps }) => {
      const rule = requireRule(deps, tenantId, body)
      deps.records.remove(DOMAINS.notificationRules, tenantId, rule.id)
      return { removed: rule.id }
    },

    "update-audit-watch": async ({ tenantId, body, deps, actor }) => {
      const change: AuditWatchChange = {}
      const enabled = bool(body, "enabled")
      if (enabled !== undefined) change.enabled = enabled
      if (body.intervalMinutes !== undefined) {
        const minutes = Number(body.intervalMinutes)
        if (!Number.isFinite(minutes)) throw new FeatureError("intervalMinutes is invalid")
        change.intervalMinutes = Math.min(24 * 60, Math.max(5, Math.round(minutes)))
      }
      if (body.categories !== undefined) {
        if (!Array.isArray(body.categories) || body.categories.length > 50 || body.categories.some((entry) => typeof entry !== "string" || entry.length > 120)) throw new FeatureError("categories is invalid")
        change.categories = (body.categories as string[]).map((entry) => entry.trim()).filter(Boolean)
      }
      const ignoreOwnChanges = bool(body, "ignoreOwnChanges")
      if (ignoreOwnChanges !== undefined) change.ignoreOwnChanges = ignoreOwnChanges
      const includeActor = bool(body, "includeActor")
      if (includeActor !== undefined) change.includeActor = includeActor
      const externalWatcher = bool(body, "externalWatcher")
      if (externalWatcher !== undefined) change.externalWatcher = externalWatcher
      // This computer stops polling for the mass change alert, so the watcher has to know it. Asked now: the last check can be of an older runbook.
      if (externalWatcher && !auditWatchOf(deps, tenantId)?.externalWatcher && rulesOf(deps, tenantId).some((rule) => rule.enabled && rule.eventTypes.includes(MASS_CHANGE_EVENT))) {
        const heartbeat = await deps.watcherHeartbeat?.(tenantId).catch(() => null)
        if (heartbeat?.status !== "ok" || !heartbeat.runbookVersion || !versionAtLeast(heartbeat.runbookVersion, MASS_CHANGE_RUNBOOK_VERSION)) {
          throw new FeatureError("The mass change alert needs a watcher with runbook 1.9.0 or later, and that could not be confirmed. Run the watcher setup again and start it once, or turn the alert off first.", 409)
        }
      }
      const current = auditWatchOf(deps, tenantId)
      // Conditional Access keeps its own position in the Entra audit log, and like Intune
      // starts from now when it is turned on (keeping its dedupe ids for the overlap).
      const conditionalAccess = bool(body, "conditionalAccessEnabled")
      if (conditionalAccess !== undefined) {
        const previous = current?.conditionalAccess ?? defaultConditionalAccessWatch()
        change.conditionalAccess = conditionalAccess && !previous.enabled
          ? { ...previous, enabled: true, watermark: deps.now().toISOString(), continuation: null, lastPollAt: null, generation: (previous.generation ?? 0) + 1 }
          : { ...previous, enabled: conditionalAccess }
      }
      // Turning watching on starts from now. Catching up from an old watermark would replay
      // every change made while it was off, which is history, not news. A closed app with
      // watching left on still catches up in the poller, because enabled never flipped.
      // The dedupe ids stay: the first poll reads 30 minutes back, and changes delivered just
      // before watching was turned off must not be sent again. They age out on their own.
      if (enabled === true && !current?.enabled) {
        change.watermark = deps.now().toISOString()
        change.continuation = null
        change.lastPollAt = null
        change.generation = (current?.generation ?? 0) + 1
      }
      // A change of ownership between this computer and the Azure watcher overtakes any poll
      // still waiting on Graph, also when it is switched on and off again during that poll.
      // Positions are kept: only the generations move.
      if (externalWatcher !== undefined && externalWatcher !== Boolean(current?.externalWatcher)) {
        // A service turned on in this same save already got a new generation above.
        const intuneGeneration = current?.generation ?? 0
        if (change.generation === undefined) change.generation = intuneGeneration + 1
        const caBefore = current?.conditionalAccess?.generation ?? 0
        const ca = change.conditionalAccess ?? current?.conditionalAccess ?? defaultConditionalAccessWatch()
        if ((ca.generation ?? 0) === caBefore) change.conditionalAccess = { ...ca, generation: caBefore + 1 }
      }
      const reasons = [
        enabled === true && !current?.enabled ? "Intune change watching turned on" : enabled === false && current?.enabled ? "Intune change watching turned off" : null,
        conditionalAccess === true && !current?.conditionalAccess?.enabled ? "Conditional Access change watching turned on" : conditionalAccess === false && current?.conditionalAccess?.enabled ? "Conditional Access change watching turned off" : null,
      ].filter(Boolean)
      const saved = saveAuditWatch(deps, tenantId, change, { actor, reason: reasons.length ? reasons.join(", ") : "Change watching changed" })
      return { auditWatch: publicAuditWatch(saved) }
    },

    // Turning change watching off stays free on every plan.
    "revoke-audit-watch": ({ tenantId, deps, actor }) => {
      const current = auditWatchOf(deps, tenantId)
      const saved = saveAuditWatch(deps, tenantId, { enabled: false, conditionalAccess: { ...(current?.conditionalAccess ?? defaultConditionalAccessWatch()), enabled: false } }, { actor, reason: "Change watching turned off" })
      return { auditWatch: publicAuditWatch(saved) }
    },

    "run-watcher-check": async ({ tenantId, deps }) => {
      const result = await checkWatcher(deps, tenantId)
      return { auditWatch: publicAuditWatch(auditWatchOf(deps, tenantId)), ...result }
    },

    "run-audit-watch": async ({ tenantId, deps }) => {
      const result = await pollAuditWatch(deps, tenantId)
      return { auditWatch: publicAuditWatch(auditWatchOf(deps, tenantId)), enqueued: result.enqueued, changes: result.changes, error: result.error, skipped: result.skipped ?? null }
    },

    // The categories Intune itself reports, so the filter can only hold names that match.
    "list-audit-categories": async ({ tenantId, deps }) => {
      try {
        const graph = await deps.graph(tenantId)
        const response = await graph("GET", "deviceManagement/auditEvents/getAuditCategories")
        const values = (response.body as Record<string, unknown>)?.value
        if (response.status === 200 && Array.isArray(values)) {
          const names = values.filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 120)
          if (names.length) return { categories: [...new Set(names)].sort((a, b) => a.localeCompare(b)), source: "graph" }
        }
      } catch {
        // Signed out or offline: the known list below still lets the filter be edited.
      }
      return { categories: [...KNOWN_AUDIT_CATEGORIES], source: "known" }
    },

    "get-card-layout": ({ tenantId, deps }) => {
      const stored = cardLayoutOf(deps, tenantId)
      return { layout: layoutOf(deps, tenantId), updatedAt: stored?.updatedAt ?? null, history: (stored?.history ?? []).slice(-10).map(({ at, actor, reason }) => ({ at, actor, reason })) }
    },

    "save-card-layout": ({ tenantId, body, deps, actor }) => {
      const layout = parseCardLayout(body.layout)
      for (const style of [layout.base, ...Object.values(layout.overrides)]) {
        const issues = styleIssues(style)
        if (issues.length) throw new FeatureError(issues[0]!.message)
      }
      const value: CardLayoutRecord = { title: "Teams card layout", status: "enabled", summary: isDefaultLayout(layout) ? "Default layout" : "Custom layout", layout }
      const current = cardLayoutOf(deps, tenantId)
      const saved = current
        ? deps.records.update<CardLayoutRecord>(DOMAINS.notificationCardLayout, tenantId, current.id, () => value, { actor, reason: "Teams card layout changed" })!
        : deps.records.create<CardLayoutRecord>(DOMAINS.notificationCardLayout, tenantId, value, { actor, reason: "Teams card layout saved" })
      return { layout: parseCardLayout(saved.layout), updatedAt: saved.updatedAt }
    },

    // Free like every revoke: going back to the default card needs no plan.
    "revoke-card-layout": ({ tenantId, deps }) => {
      const current = cardLayoutOf(deps, tenantId)
      if (current) deps.records.remove(DOMAINS.notificationCardLayout, tenantId, current.id)
      return { layout: DEFAULT_CARD_LAYOUT, updatedAt: null }
    },

    "list-groups": async ({ tenantId, body, deps }) => {
      const search = text(body, "search", 100).replace(/'/g, "''")
      const graph = await deps.graph(tenantId)
      const response = await graph("GET", `groups?$filter=${encodeURIComponent(`startswith(displayName,'${search}')`)}&$select=id,displayName,mail&$top=20`)
      if (response.status !== 200) throw new FeatureError("Groups could not be searched. Paste the group object ID instead.", 502)
      const values = Array.isArray((response.body as Record<string, unknown>).value) ? ((response.body as Record<string, unknown>).value as Array<Record<string, unknown>>) : []
      return { groups: values.map((group) => ({ id: group.id, displayName: group.displayName ?? null, mail: group.mail ?? null })) }
    },
  }
  // Changes to alerts or channels change what the watcher should run; with automatic updates on,
  // the new alerts go to it right after the change is saved.
  for (const action of WATCHER_SYNC_ACTIONS) handlers[action] = withWatcherSync(handlers[action]!, action.startsWith("revoke-"))
  // Copied alerts change the target tenants, each checked for the same plan by the portfolio guard.
  const copyRules = handlers["portfolio-copy-rules"]!
  handlers["portfolio-copy-rules"] = async (context) => {
    const result = await copyRules(context)
    for (const target of context.targetTenants) await syncWatcherAlerts(context.deps, target, context.actor, true)
    return result
  }
  return featureRoute("/api/notifications", deps, handlers)
}

/** Actions after which the watcher's alerts can differ. */
const WATCHER_SYNC_ACTIONS = ["add-rule", "update-rule", "revoke-rule", "update-channel", "revoke-disable-channel", "revoke-channel", "update-audit-watch", "revoke-audit-watch", "save-card-layout", "revoke-card-layout"] as const

function withWatcherSync(handler: ActionHandler, revoke: boolean): ActionHandler {
  return async (context) => {
    const wasActive = auditWatchOf(context.deps, context.tenantId)?.externalWatcher &&
      watcherAlertsDocument(context.deps, context.tenantId).document.state === "active"
    const result = await handler(context)
    const licensed = allows(context.plan, "notifications")
    const sync = await syncWatcherAlerts(context.deps, context.tenantId, context.actor, licensed, Boolean(wasActive && (revoke || licensed)))
    return sync && result && typeof result === "object" ? { ...result, watcherSync: sync } : result
  }
}

export type { WatcherPushResult } from "./service"
export { pushWatcherAlerts, syncWatcherAlerts, watcherAlertsDocument }





/** Whether the Azure watcher runs these alerts: what its heartbeat reported, what was written to it, and now. */
function watcherAlertsStatus(deps: FeatureDeps, tenantId: string) {
  const watch = auditWatchOf(deps, tenantId)
  const sync = watch?.watcherAlertsSync
  const runbookVersion = watch?.watcherCheck?.runbookVersion ?? null
  return {
    current: watcherAlertsHash(watcherAlertsDocument(deps, tenantId).document),
    reported: watch?.watcherCheck?.alertsHash ?? null,
    source: watch?.watcherCheck?.alertsSource ?? null,
    runbookVersion,
    // Null while the heartbeat has not said which runbook runs.
    supportsMassChange: runbookVersion === null ? null : versionAtLeast(runbookVersion, MASS_CHANGE_RUNBOOK_VERSION),
    readsAlertsFile: runbookVersion === null ? null : versionAtLeast(runbookVersion, WATCHER_ALERTS_FILE_RUNBOOK),
    auto: sync?.auto ?? false,
    paused: sync?.paused ?? false,
    supportsAlertsV2: watch?.watcherCheck?.supportsAlertsV2 ?? null,
    reportedState: watch?.watcherCheck?.alertsState ?? null,
    lastError: watch?.watcherCheck?.lastError ?? null,
    pushedAt: sync?.pushedAt ?? null,
    pushedHash: sync?.pushedHash ?? null,
    error: sync?.error ?? null,
    errorAt: sync?.errorAt ?? null,
  }
}

/** Background work while the app runs: outbox retries and due audit polls every minute. */
export function start(deps: FeatureDeps): () => void {
  markInterruptedWatcherDeploys(deps)
  const timer = setInterval(() => {
    void tick(deps).catch(() => undefined)
    void resumePendingWatcherHandovers(deps).catch(() => undefined)
  }, TICK_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** The request fields of a syslog channel. */
const SYSLOG_FIELDS = ["host", "port", "format", "facility", "appName", "allowPrivate", "caPem", "clearCa"] as const

/** Syslog settings from a request, merged into the current ones on edit, with the address rule applied. */
async function syslogSettings(deps: FeatureDeps, body: Body, current: SyslogSettings | null): Promise<SyslogSettings> {
  const input: SyslogSettingsInput = {
    host: body.host === undefined ? undefined : text(body, "host", 300),
    port: body.port,
    format: body.format,
    facility: body.facility,
    appName: body.appName === undefined ? undefined : optionalText(body, "appName", 100),
    allowPrivate: bool(body, "allowPrivate"),
    caPem: body.caPem === undefined || body.caPem === null ? undefined : typeof body.caPem === "string" ? body.caPem : (() => { throw new FeatureError("caPem must be text") })(),
    clearCa: bool(body, "clearCa"),
  }
  const checked = await validateSyslogSettings(input, current, { now: deps.now(), lookup: deps.syslog?.lookup })
  if (!checked.ok) throw new FeatureError(checked.error, checked.status)
  return checked.settings
}

function summaryFor(kind: ChannelRecord["kind"], url: string | null, webhook?: Pick<ChannelRecord, "format" | "preset">, syslog: SyslogSettings | null = null): string {
  if (kind === "local") return "System notifications on this computer."
  if (kind === "syslog") return syslog ? `${SYSLOG_FORMAT_LABELS[syslog.format].split(" (")[0]} over TLS to ${syslog.host.includes(":") ? `[${syslog.host}]` : syslog.host}:${syslog.port}.` : "Syslog over TLS."
  if (kind === "email") return "Email through Microsoft Graph."
  if (kind === "teams") return "Adaptive Card to a Teams Workflows webhook."
  const { format, preset } = channelFormat(webhook ?? {})
  if (format === "envelope-v1" && preset === "generic") return `POST to ${urlHost(url) ?? "a webhook"}.`
  return `POST to ${urlHost(url) ?? "a webhook"} as ${WEBHOOK_FORMAT_INFO[format].label}${preset === "generic" ? "" : ` (${WEBHOOK_PRESET_INFO[preset].label})`}.`
}

/** The webhook secret typed in the dialog. One of only spaces would count as none and remove the stored secret. */
function typedSecret(body: Body): string | null {
  const secret = optionalText(body, "headerValue", 2000)
  if (secret === "") throw new FeatureError("The secret has only spaces. Enter it again.")
  return secret
}

type WebhookSettings = Pick<ChannelRecord, "headerName" | "headerValue" | "signRequests"> & { format: NonNullable<ChannelRecord["format"]>; preset: NonNullable<ChannelRecord["preset"]> }

/**
 * Applies the preset and format of a request to a webhook's header fields. A preset with a
 * fixed header (Splunk, Datadog) always uses its header name and needs a secret; Sumo Logic
 * takes none, because its address is the credential; Elastic Agent suggests a header name.
 * Without a format, a new preset brings its default and an unchanged one keeps the stored one.
 */
function webhookSettings(current: Pick<ChannelRecord, "headerName" | "headerValue" | "signRequests" | "format" | "preset">, body: Body, creating: boolean): WebhookSettings {
  if (body.preset !== undefined && !isWebhookPreset(body.preset)) throw new FeatureError(`preset must be one of: ${Object.keys(WEBHOOK_PRESET_INFO).join(", ")}`)
  if (body.format !== undefined && !isWebhookFormat(body.format)) throw new FeatureError(`format must be one of: ${WEBHOOK_FORMATS.join(", ")}`)
  const stored = channelFormat(current)
  const preset = isWebhookPreset(body.preset) ? body.preset : creating ? "generic" : stored.preset
  const info = WEBHOOK_PRESET_INFO[preset]
  let format: WebhookSettings["format"]
  if (isWebhookFormat(body.format)) {
    if (!info.formats.includes(body.format)) throw new FeatureError(`${info.label} takes ${info.formats.map((entry) => WEBHOOK_FORMAT_INFO[entry].label).join(" or ")}.`)
    format = body.format
  } else {
    format = !creating && preset === stored.preset ? stored.format : preset === "generic" ? "envelope-v1" : info.formats[0]!
  }
  let { headerName, headerValue, signRequests } = current
  // A stored secret belongs to the platform it was entered for and never goes to another one.
  if (!creating && preset !== stored.preset && !typedSecret(body)) {
    headerName = optionalText(body, "headerName", 64)
    headerValue = null
  }
  // A log platform checks its own header, never a TenuVault signature, and signing keeps the secret out of the request.
  if (preset !== "generic") signRequests = false
  if (!info.usesSecret) {
    headerName = null
    headerValue = null
  } else if (info.headerName && !info.headerEditable) {
    headerName = info.headerName
    if (!headerValue) throw new FeatureError(`${info.label} needs the ${info.secret.label}.`)
  } else if (info.headerName && !headerName && headerValue) {
    headerName = info.headerName
  }
  return { headerName, headerValue, signRequests, format, preset }
}

function checkWebhookHeader(settings: WebhookSettings, before: Pick<ChannelRecord, "headerName" | "headerValue" | "signRequests"> | null): void {
  // TenuVault sends these itself. A channel saved with one of them before keeps it.
  if (settings.headerName !== (before?.headerName ?? null) && isReservedHeader(settings.headerName)) throw new FeatureError("This header name cannot carry a secret: TenuVault or HTTP itself uses it. Pick another header name.")
  if (!settings.signRequests && settings.headerName && settings.headerValue && (settings.headerValue !== before?.headerValue || before?.signRequests) && !fitsHeader(settings.headerValue)) throw new FeatureError("A secret that is sent in a header can only have letters without accents, digits and common symbols. Check that it was copied completely.")
  if (settings.signRequests && !settings.headerValue) throw new FeatureError("Request signing needs a secret value.")
  const header = validateHeader(settings.headerName, settings.headerValue)
  if (!header.ok && !(settings.signRequests && !settings.headerName && settings.headerValue)) throw new FeatureError(header.error)
}

export function ruleSummary(rule: RuleRecord): string {
  const narrowed = describeConditions(parseConditions(rule.conditions))
  const each = parseDelivery(rule.delivery) === "each" && rule.eventTypes.some(isChangeEventType) ? " One alert per change." : ""
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
  return `${plural(rule.eventTypes.length, "event type")} at ${rule.minSeverity} or above to ${plural(rule.channelIds.length, "channel")}.${narrowed ? ` Changes: ${narrowed}.` : ""}${each}`
}


function conditions(value: unknown): RuleRecord["conditions"] {
  if (value === undefined || value === null) return null
  if (typeof value !== "object" || Array.isArray(value)) throw new FeatureError("conditions is invalid")
  const raw = value as Record<string, unknown>
  for (const key of ["changeTypes", "categories", "policyNames", "settingNames", "excludeActors"]) {
    const list = raw[key]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.length > 50 || list.some((entry) => typeof entry !== "string" || entry.length > 200)) throw new FeatureError(`conditions.${key} is invalid`)
  }
  if (raw.policyNameMatch !== undefined && raw.policyNameMatch !== null && raw.policyNameMatch !== "contains" && raw.policyNameMatch !== "exact") throw new FeatureError("conditions.policyNameMatch must be contains or exact")
  const parsed = parseConditions(value)
  return hasConditions(parsed) ? parsed : null
}

function massChange(value: unknown) {
  if (value === undefined || value === null) return null
  const parsed = parseMassChange(value)
  if (!parsed) throw new FeatureError("Set at least one positive whole-number threshold. A changed policy threshold needs a change type.")
  return parsed
}

function requireMassChangeThresholds(rule: RuleRecord) {
  if (rule.eventTypes.includes(MASS_CHANGE_EVENT) && !parseMassChange(rule.massChange)) {
    throw new FeatureError("Set a threshold for the mass Intune policy change alert.")
  }
}

function delivery(value: unknown): RuleRecord["delivery"] {
  if (value === undefined || value === null) return "digest"
  if (value !== "digest" && value !== "each") throw new FeatureError("delivery must be digest or each")
  return value
}

/** A made up change that passes the alert's conditions, so a test shows what the alert sends. */
function sampleAlertEnvelope(deps: FeatureDeps, tenantId: string, rule: Stored<RuleRecord>) {
  const matcher = alertMatcher(rule)
  if (rule.eventTypes.includes(MASS_CHANGE_EVENT) && matcher.massChange) {
    const occurredAt = deps.now().toISOString()
    const deleted = matcher.massChange.deleted ?? 0
    const changed = matcher.massChange.changed ?? 0
    const sample = massChangeEnvelope({ tenantId, tenantName: deps.tenant(tenantId)?.name, occurredAt, source: "desktop" },
      `test:${occurredAt}:${rule.id}`, "audit",
      { count: deleted, items: deleted ? [{ title: "Contoso Windows compliance", detail: "deleted" }] : [] },
      { count: changed, items: changed ? [{ title: "Contoso device encryption", detail: matcher.massChange.changeTypes[0] }] : [] })
    return { ...sample, title: `Test: ${sample.title}`, summary: `This is a test of the alert "${rule.title}". ${sample.summary}`, test: true as const }
  }
  const service = rule.eventTypes.includes("entra.change") && !rule.eventTypes.includes("intune.change") ? "conditionalAccess" : "intune"
  const c = matcher.conditions
  const settingHint = c?.settingNames[0]
  const envelope = changeEvent(service, {
    tenantId,
    tenantName: deps.tenant(tenantId)?.name ?? null,
    includeActor: true,
    source: "desktop",
    change: {
      auditId: `test-${deps.now().toISOString()}`,
      at: deps.now().toISOString(),
      category: c?.categories[0] ?? (service === "intune" ? "Compliance" : "ConditionalAccess"),
      changeType: c?.changeTypes[0] ?? "updated",
      resourceName: c?.policyNames[0] ? (c.policyNameMatch === "exact" ? c.policyNames[0] : `${c.policyNames[0]} (sample)`) : service === "intune" ? "Sample compliance policy" : "Sample Conditional Access policy",
      resourceType: service === "intune" ? "Windows10CompliancePolicy" : "Conditional Access policy",
      resourceId: "00000000-0000-0000-0000-000000000000",
      actorUpn: "admin@contoso.example",
      actorAppId: null,
      actorAppName: null,
      activity: "Sample change",
      settings: settingHint ? [settingHint] : service === "intune" ? ["PasswordRequired", "OsMinimumVersion"] : ["conditions.users.excludeGroups"],
      settingsMore: 0,
    },
  })
  return { ...envelope, title: `Test: ${envelope.title}`, summary: `This is a test of the alert "${rule.title}" with a made up change. ${envelope.summary}`, test: true as const }
}

function eventTypes(value: unknown): RuleRecord["eventTypes"] {
  if (!Array.isArray(value) || value.length === 0) throw new FeatureError("Pick at least one event type.")
  const types = value.filter(isEventType)
  if (types.length !== value.length) throw new FeatureError(`eventTypes must be among: ${NOTIFICATION_EVENT_TYPES.join(", ")}`)
  return [...new Set(types)]
}

function severity(value: unknown): RuleRecord["minSeverity"] {
  if (value === undefined) return "info"
  if (!isSeverity(value)) throw new FeatureError("minSeverity must be info, warning or critical")
  return value
}

function channelIds(deps: FeatureDeps, tenantId: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new FeatureError("Pick at least one channel.")
  const known = new Set(channelsOf(deps, tenantId).map((channel) => channel.id))
  const ids = value.map((entry) => (typeof entry === "string" ? entry : ""))
  if (ids.some((id) => !known.has(id))) throw new FeatureError("A selected channel no longer exists.")
  return [...new Set(ids)]
}

function destinationKinds(value: unknown): WatcherDeployPlanInput["destinationKinds"] {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 3 || value.some((entry) => entry !== "webhook" && entry !== "teams" && entry !== "mail")) throw new FeatureError("destinationKinds is invalid")
  return [...new Set(value)] as WatcherDeployPlanInput["destinationKinds"]
}

function watcherPlanInput(body: Body): WatcherDeployPlanInput {
  return {
    subscriptionId: optionalText(body, "subscriptionId", 100) ?? undefined,
    resourceGroupName: optionalText(body, "resourceGroupName", 120) ?? undefined,
    automationAccountName: optionalText(body, "automationAccountName", 120) ?? undefined,
    hybridWorkerGroup: optionalText(body, "hybridWorkerGroup", 120) ?? undefined,
    location: optionalText(body, "location", 80) ?? undefined,
    alertEmail: optionalText(body, "alertEmail", 320) ?? undefined,
    noFailureAlert: bool(body, "noFailureAlert"),
    destinationKinds: destinationKinds(body.destinationKinds),
    needsConditionalAccess: bool(body, "needsConditionalAccess"),
    createIfMissing: bool(body, "createIfMissing"),
  }
}

function watcherAck(body: Body): WatcherDeployAck {
  const raw = body.ack
  if (raw === undefined) return { ...EMPTY_WATCHER_DEPLOY_ACK }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FeatureError("ack is invalid")
  const ack = raw as Body
  return {
    destinationConfirmed: bool(ack, "destinationConfirmed") ?? false,
    copyDestinationKinds: destinationKinds(ack.copyDestinationKinds) ?? [],
    grantRoles: bool(ack, "grantRoles") ?? false,
    rolesConfirmed: bool(ack, "rolesConfirmed") ?? false,
  }
}

function bool(body: Body, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new FeatureError(`${key} must be true or false`)
  return value
}

function requireChannel(deps: FeatureDeps, tenantId: string, body: Body): Stored<ChannelRecord> {
  const channel = deps.records.get<ChannelRecord>(DOMAINS.notificationChannels, tenantId, text(body, "channelId", 100))
  if (!channel) throw new FeatureError("Channel not found", 404)
  return channel
}

function requireRule(deps: FeatureDeps, tenantId: string, body: Body): Stored<RuleRecord> {
  const rule = deps.records.get<RuleRecord>(DOMAINS.notificationRules, tenantId, text(body, "ruleId", 100))
  if (!rule) throw new FeatureError("Alert not found", 404)
  return rule
}

/** A channel as the renderer may see it: an explicit field list, so stored fields stay private by default. */
export function publicChannel(channel: Stored<ChannelRecord>, legacyPreference?: boolean) {
  return {
    id: channel.id,
    tenantId: channel.tenantId,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    kind: channel.kind,
    includeActor: resolveIncludeActor(channel, legacyPreference),
    title: channel.title,
    status: channel.status,
    summary: channel.summary,
    enabled: channel.enabled,
    urlHost: urlHost(channel.url),
    headerName: channel.headerName,
    hasSecret: Boolean(channel.headerValue),
    signRequests: channel.signRequests,
    ...(channel.kind === "webhook" ? channelFormat(channel) : {}),
    recipients: channel.recipients,
    syslog: channel.syslog ? publicSyslogSettings(channel.syslog) : null,
    lastDelivery: channel.lastDelivery,
    deliveries: channel.deliveries,
    history: channel.history.map(({ at, actor, reason }) => ({ at, actor, reason })),
  }
}

export function publicRule(rule: Stored<RuleRecord>) {
  const { history, ...rest } = rule
  return { ...rest, conditions: parseConditions(rule.conditions), delivery: parseDelivery(rule.delivery), massChange: parseMassChange(rule.massChange), history: history.map(({ at, actor, reason }) => ({ at, actor, reason })) }
}

export function publicAuditWatch(watch: Stored<AuditWatchRecord> | null) {
  const value = watch ?? { ...defaultAuditWatch(), id: null, createdAt: null, updatedAt: null, history: [] }
  const { history, recent: _recent, conditionalAccess, ...rest } = value as Stored<AuditWatchRecord>
  const { recent: _caRecent, continuation: _caContinuation, ...ca } = conditionalAccess ?? defaultConditionalAccessWatch()
  return { ...rest, includeActor: value.includeActor ?? false, conditionalAccess: ca, history: (history ?? []).map(({ at, actor, reason }) => ({ at, actor, reason })) }
}

// The emit export is part of the module surface for producers in the main process.
export { emit }
