import { ACCESS_ERRORS } from "../../../shared/managed-access"
import { executionMetadata, historyViewFor } from "../../api/execution-metadata"
import { createHmac } from "node:crypto"
import { redactAuditActor, resolveIncludeActor } from "../../../shared/notifications/actors"
import { canonicalJson, SEVERITY_RANK, watcherStaleEvent, type NotificationEnvelope } from "../../../shared/notifications/envelope"
import { emailHtml, emailSubject, localText, teamsWorkflowsPayload } from "../../../shared/notifications/render"
import { AUDIT_EVENT_SELECT, filterAuditChanges, mapAuditEvent, type AuditChange, type AuditEventRaw, type ChangeService } from "../../../shared/notifications/audit"
import { backupMassChangeEnvelope, MASS_CHANGE_EVENT, MASS_CHANGE_RUNBOOK_VERSION, parseMassChange, type BackupMassChange } from "../../../shared/notifications/mass-change"
import { versionAtLeast } from "../../../shared/notifications/watcher-deploy"
import { hasConditions, isChangeEventType, parseConditions, parseDelivery, planChangeAlerts, WATCHER_ALERTS_SCHEMA, watcherAlertsHash, type AlertMatcher, type WatcherAlert, type WatcherAlerts, type WatcherBindings, type WatcherDestination } from "../../../shared/notifications/alerts"
import { DEFAULT_CARD_LAYOUT, parseCardLayout, styleFor, type CardLayout } from "../../../shared/notifications/layout"
import { ENTRA_AUDIT_FILTER, ENTRA_AUDIT_SELECT, mapEntraAuditEvent, type EntraAuditRaw } from "../../../shared/notifications/entra"
import { webhookBody } from "../../../shared/notifications/formats"
import { channelFormat, secretHeaderValue } from "../../../shared/notifications/webhook-presets"
import { allows } from "../../../shared/plans"
import { canRead, withTenantConnection, type FeatureDeps } from "../deps"
import { DOMAINS } from "../domains"
import { MAX_RECORDS, type Stored } from "../records"
import { auditEvents, nextAuditPath, resumeAuditPath } from "./audit-page"
import { retryable } from "../health-review/rules"
import { buildSyslogMessage } from "../../../shared/notifications/syslog"
import { sendSyslog, syslogHostname } from "./syslog"
import {
  MAX_DELIVERY_LOG,
  MAX_RULES,
  MAX_OUTBOX_KEPT,
  MAX_RECENT_AUDIT_IDS,
  MAX_RECIPIENTS,
  MAX_WATCHER_ALERTS_LENGTH,
  WATCHER_CHECK_MINUTES,
  WATCHER_STALE_HOURS,
  type AuditWatchRecord,
  type CardLayoutRecord,
  type ChannelRecord,
  type ConditionalAccessWatch,
  type DeliveryResult,
  type OutboxRecord,
  type RuleRecord,
  type SentAs,
  type WatcherAlertsSync,
  type WatcherDeployRecord,
} from "./model"

const DELIVERY_TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 5
const MAX_COOLDOWN_MS = 3_600_000
/** Half of the outbox, shared by the syslog channels of a tenant. */
const MAX_SYSLOG_WAITING = MAX_RECORDS / 2
const RETRY_WAIT_MS = 30_000
const RETRY_BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000]
const MAX_AUDIT_EVENTS_PER_POLL = 500
const AUDIT_OVERLAP_MS = 30 * 60_000
const AUDIT_GAP_NOTICE_MS = 48 * 3_600_000

export interface NotificationOptions {
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}

export function brief(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 200)
}

export function channelsOf(deps: FeatureDeps, tenantId: string): Stored<ChannelRecord>[] {
  return deps.records.list<ChannelRecord>(DOMAINS.notificationChannels, tenantId)
}

export function rulesOf(deps: FeatureDeps, tenantId: string): Stored<RuleRecord>[] {
  return deps.records.list<RuleRecord>(DOMAINS.notificationRules, tenantId)
}

function usesHistory(entry: OutboxRecord) {
  if (entry.origin) return entry.origin === "history"
  // Older mass-change alerts could come from either source. Keep the old
  // restriction when the origin is unknown, even if no view was recorded.
  return entry.historyView !== undefined || entry.envelope.type === MASS_CHANGE_EVENT || entry.envelope.type === "drift.detected"
}

export function visibleOutbox(deps: FeatureDeps, tenantId: string, entries = outboxOf(deps, tenantId)) {
  const view = historyViewFor(tenantId)
  return entries.filter(entry => !usesHistory(entry) || entry.historyView === view)
}

export function outboxOf(deps: FeatureDeps, tenantId: string): Stored<OutboxRecord>[] {
  return deps.records.list<OutboxRecord>(DOMAINS.notificationOutbox, tenantId)
}

export function cardLayoutOf(deps: FeatureDeps, tenantId: string): Stored<CardLayoutRecord> | null {
  return deps.records.list<CardLayoutRecord>(DOMAINS.notificationCardLayout, tenantId.toLowerCase())[0] ?? null
}

/** The saved layout, validated again on read so a damaged record still sends the default card. */
export function layoutOf(deps: FeatureDeps, tenantId: string): CardLayout {
  const stored = cardLayoutOf(deps, tenantId)
  return stored ? parseCardLayout(stored.layout) : DEFAULT_CARD_LAYOUT
}

export function auditWatchOf(deps: FeatureDeps, tenantId: string): Stored<AuditWatchRecord> | null {
  const watch = deps.records.list<AuditWatchRecord>(DOMAINS.notificationAuditWatch, tenantId)[0] ?? null
  if (!watch) return null
  // Records written by early branch builds carried recentIds strings and no continuation.
  const legacy = watch as Stored<AuditWatchRecord> & { recentIds?: string[] }
  if (!Array.isArray(watch.recent)) legacy.recent = (legacy.recentIds ?? []).map((id) => ({ id, at: watch.watermark ?? new Date(0).toISOString() }))
  if (legacy.continuation === undefined) legacy.continuation = null
  if (!watch.conditionalAccess) watch.conditionalAccess = defaultConditionalAccessWatch()
  return watch
}

function defaultSourceState(): SourceState {
  return { generation: 0, watermark: null, recent: [], continuation: null, lastPollAt: null, lastError: null }
}

export function defaultConditionalAccessWatch(): ConditionalAccessWatch {
  return { enabled: false, ...defaultSourceState() }
}

export function defaultAuditWatch(): AuditWatchRecord {
  return {
    title: "Intune change watching",
    status: "disabled",
    summary: "Watching Intune audit events is off.",
    enabled: false,
    intervalMinutes: 15,
    categories: [],
    ignoreOwnChanges: true,
    externalWatcher: false,
    watermark: null,
    recent: [],
    continuation: null,
    lastPollAt: null,
    lastError: null,
    conditionalAccess: defaultConditionalAccessWatch(),
  }
}

/** A change to the watch record; conditionalAccess merges field by field into the stored one. */
export type AuditWatchChange = Partial<Omit<AuditWatchRecord, "conditionalAccess">> & { conditionalAccess?: Partial<ConditionalAccessWatch> }

/**
 * Saves a change. Merges happen inside the record update against the stored value, so a poll
 * that finishes after the admin changed a setting only writes the fields it owns.
 */
export function saveAuditWatch(deps: FeatureDeps, tenantId: string, change: AuditWatchChange, meta: { actor: string | null; reason: string }): Stored<AuditWatchRecord> {
  const current = auditWatchOf(deps, tenantId)
  const describe = (value: AuditWatchRecord): AuditWatchRecord => ({
    ...value,
    status: value.enabled ? "enabled" : "disabled",
    summary: enabledServices(value).length ? `Polling ${enabledServices(value).map((service) => (service === "intune" ? "Intune" : "Conditional Access")).join(" and ")} audit events every ${value.intervalMinutes} minutes while signed in.` : "Watching audit events is off.",
  })
  const merge = (value: AuditWatchRecord): AuditWatchRecord => {
    const { conditionalAccess, ...rest } = change
    return { ...value, ...rest, conditionalAccess: { ...defaultConditionalAccessWatch(), ...value.conditionalAccess, ...conditionalAccess } }
  }
  if (!current) return deps.records.create<AuditWatchRecord>(DOMAINS.notificationAuditWatch, tenantId, describe(merge(defaultAuditWatch())), meta)
  return deps.records.update<AuditWatchRecord>(DOMAINS.notificationAuditWatch, tenantId, current.id, (value) => describe(merge(value)), meta)!
}

/** A stored alert as the shared matcher reads it, with its conditions validated again on read. */
export function alertMatcher(rule: Stored<RuleRecord> | (RuleRecord & { id: string })): AlertMatcher {
  return { id: rule.id, enabled: rule.enabled, eventTypes: rule.eventTypes, minSeverity: rule.minSeverity, conditions: parseConditions(rule.conditions), delivery: parseDelivery(rule.delivery), massChange: parseMassChange(rule.massChange) }
}

/**
 * Rules that select an event for a channel: enabled rule and channel, type listed, severity at
 * or above the minimum. A change event built outside planChangeAlerts (a full digest) skips
 * alerts that narrow changes or send each change on its own: those were planned per change.
 */
export function matchingChannelIds(rules: Array<RuleRecord & { id?: string }>, channels: Array<ChannelRecord & { id: string }>, envelope: NotificationEnvelope): string[] {
  const enabledChannels = new Set(channels.filter((channel) => channel.enabled).map((channel) => channel.id))
  const selected = new Set<string>()
  if (envelope.type === MASS_CHANGE_EVENT) return []
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (!rule.eventTypes.includes(envelope.type)) continue
    if (SEVERITY_RANK[envelope.severity] < SEVERITY_RANK[rule.minSeverity]) continue
    if (isChangeEventType(envelope.type) && (hasConditions(parseConditions(rule.conditions)) || parseDelivery(rule.delivery) === "each")) continue
    for (const channelId of rule.channelIds) if (enabledChannels.has(channelId)) selected.add(channelId)
  }
  return [...selected]
}

/** The enabled channels of the given alerts, in alert order, each once. */
export function channelsOfAlerts(rules: Array<Stored<RuleRecord>>, channels: Array<ChannelRecord & { id: string }>, alertIds: string[]): string[] {
  const enabledChannels = new Set(channels.filter((channel) => channel.enabled).map((channel) => channel.id))
  const selected: string[] = []
  for (const id of alertIds) {
    const rule = rules.find((entry) => entry.id === id)
    for (const channelId of rule?.channelIds ?? []) if (enabledChannels.has(channelId) && !selected.includes(channelId)) selected.push(channelId)
  }
  return selected
}

/**
 * Queues the alerts for one poll worth of changes: planChangeAlerts decides the envelopes
 * per alert, and each envelope goes to the channels of the alerts that picked it.
 */
export async function emitChangeAlerts(deps: FeatureDeps, tenantId: string, service: ChangeService, changes: AuditChange[], context: { gapNotice?: string | null }, options: NotificationOptions & { deferFlush?: boolean } = {}): Promise<number> {
  const tenant = tenantId.toLowerCase()
  const rules = rulesOf(deps, tenant)
  const channels = channelsOf(deps, tenant)
  const plan = planChangeAlerts(service, changes, rules.map(alertMatcher), { tenantId: tenant, tenantName: deps.tenant(tenant)?.name ?? null, includeActor: true, source: "desktop", gapNotice: context.gapNotice })
  return emitAlertPlan(deps, tenant, rules, channels, plan, options)
}

export function backupMassChangeRules(deps: FeatureDeps, tenant: string) {
  if (auditWatchOf(deps, tenant)?.externalWatcher) return []
  return rulesOf(deps, tenant).filter((rule) => rule.enabled && rule.eventTypes.includes(MASS_CHANGE_EVENT) && parseMassChange(rule.massChange))
}

export async function emitBackupMassChange(deps: FeatureDeps, tenant: string, comparison: BackupMassChange, backup: string, occurredAt: string): Promise<void> {
  const rules = backupMassChangeRules(deps, tenant)
  const plan = rules.flatMap((rule) => {
    const thresholds = parseMassChange(rule.massChange)!
    const envelope = backupMassChangeEnvelope(comparison, thresholds, {
      tenantId: tenant, tenantName: deps.tenant(tenant)?.name ?? null, occurredAt, source: "desktop",
    }, backup)
    return envelope ? [{ envelope, alertIds: [rule.id] }] : []
  })
  await emitAlertPlan(deps, tenant, rules, channelsOf(deps, tenant), plan, { origin: "history" })
}

type EmitOptions = NotificationOptions & { origin?: OutboxRecord["origin"]; channelIds?: string[]; deferFlush?: boolean }

async function emitAlertPlan(
  deps: FeatureDeps, tenant: string, rules: Stored<RuleRecord>[], channels: Array<Stored<ChannelRecord>>,
  plan: ReturnType<typeof planChangeAlerts>, options: EmitOptions,
): Promise<number> {
  let enqueued = 0
  for (const { envelope, alertIds } of plan) {
    const channelIds = channelsOfAlerts(rules, channels, alertIds)
    if (channelIds.length) enqueued += await emit(deps, tenant, envelope, { ...options, deferFlush: true, channelIds })
  }
  if (enqueued > 0 && !options.deferFlush) await flushOutbox(deps, tenant, { ...options, background: true })
  return enqueued
}


/**
 * Emits one event: matches rules, persists one outbox intent per selected channel
 * (skipping channels that already hold this event), then flushes due deliveries.
 * Returns how many intents were created.
 */
export interface EmitResult {
  created: number
  channelIds: string[]
  /** Channels that hold this event after the call: created now, or already pending or sent. */
  coveredChannelIds: string[]
}

export async function emit(deps: FeatureDeps, tenantId: string, envelope: NotificationEnvelope, options: EmitOptions = {}): Promise<number> {
  return (await emitDetailed(deps, tenantId, envelope, options)).created
}

export async function emitDetailed(deps: FeatureDeps, tenantId: string, envelope: NotificationEnvelope, options: EmitOptions = {}): Promise<EmitResult> {
  const tenant = tenantId.toLowerCase()
  const channels = channelsOf(deps, tenant)
  const selected = options.channelIds ?? matchingChannelIds(rulesOf(deps, tenant), channels, envelope)
  const existing = outboxOf(deps, tenant)
  const legacyPreference = auditWatchOf(deps, tenant)?.includeActor
  const toQueue: Stored<ChannelRecord>[] = []
  const coveredChannelIds: string[] = []
  for (const channelId of new Set(selected)) {
    const channel = channels.find((entry) => entry.id === channelId)
    if (!channel || !channel.enabled) continue
    coveredChannelIds.push(channelId)
    // Deduplicate before pruning sent history, including when the queue is at capacity.
    if (!existing.some((entry) => entry.channelId === channelId && entry.eventId === envelope.eventId && entry.state !== "failed")) {
      toQueue.push(channel)
    }
  }
  if (toQueue.length) {
    deps.records.batch(() => {
      const given = makeSyslogRoom(deps, tenant, existing, toQueue.filter((channel) => channel.kind === "syslog").length)
      if (existing.filter((entry) => entry.state === "pending").length - given + toQueue.length > MAX_RECORDS) {
        throw new Error("The notification queue is full. Check pending deliveries and retry after they clear.")
      }
      pruneOutbox(deps, tenant, existing, given, toQueue)
      for (const channel of toQueue) {
        deps.records.create<OutboxRecord>(DOMAINS.notificationOutbox, tenant, {
          origin: options.origin ?? "personal",
          historyView: options.origin === "history" ? historyViewFor(tenant) : undefined,
          channelId: channel.id,
          channelTitle: channel.title,
          eventId: envelope.eventId,
          envelope: envelopeForChannel(envelope, channel, legacyPreference),
          state: "pending",
          attempts: 0,
          nextAttemptAt: deps.now().toISOString(),
          lastError: null,
          lastStatus: null,
          sentAt: null,
          ...(channel.kind === "syslog" && { syslog: true as const }),
        }, { actor: null, reason: `Queued ${envelope.type} for ${channel.title}` })
      }
    })
  }
  if (!options.deferFlush) await flushOutbox(deps, tenant, { ...options, background: true })
  return { created: toQueue.length, channelIds: toQueue.map((channel) => channel.id), coveredChannelIds }
}

/**
 * Gives up the oldest waiting syslog events when `incoming` more would pass the limit of the tenant.
 * Events for a collector that cannot be reached, such as from outside the network, may wait long, but
 * all syslog channels together never take the room of the others. The event being sent now is left alone.
 */
function makeSyslogRoom(deps: FeatureDeps, tenant: string, existing: Stored<OutboxRecord>[], incoming: number): number {
  const waiting = existing.filter((entry) => entry.syslog && entry.state === "pending")
  const excess = incoming ? waiting.length + incoming - MAX_SYSLOG_WAITING : 0
  if (excess <= 0) return 0
  const oldest = waiting.filter((entry) => !sending.get(deps)?.has(entry.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, excess)
  for (const entry of oldest) deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, state: "failed", lastError: "Too many events are waiting for syslog collectors, so the oldest were given up." }), { actor: null, reason: `Delivery to ${entry.channelTitle} gave up: too many events wait for syslog collectors` })
  return oldest.length
}

/**
 * Frees completed deliveries before new ones are added, never pending ones. Syslog has a history of its
 * own: many events for a collector, waiting, sent or given up, must not push out what other channels
 * sent, which also keeps their alerts from repeating.
 */
function pruneOutbox(deps: FeatureDeps, tenant: string, existing: Stored<OutboxRecord>[], given: number, toQueue: Stored<ChannelRecord>[]): void {
  const prune = (keep: number, removable: (entry: Stored<OutboxRecord>) => boolean) =>
    deps.records.prune<OutboxRecord>(DOMAINS.notificationOutbox, tenant, Math.max(0, keep), (entry) => entry.state !== "pending" && removable(entry), "createdAt")
  const syslog = existing.filter((entry) => entry.syslog)
  const others = existing.length - syslog.length
  const waiting = syslog.filter((entry) => entry.state === "pending").length - given
  const removed = syslog.length ? prune(others + waiting + MAX_OUTBOX_KEPT, (entry) => Boolean(entry.syslog)) : 0
  prune(syslog.length - removed + Math.max(0, MAX_OUTBOX_KEPT - toQueue.filter((channel) => channel.kind !== "syslog").length), (entry) => !entry.syslog)
  prune(MAX_RECORDS - toQueue.length, () => true)
}

type FlushResult = { sent: number; failed: number }
/** The queues being sent now: one per tenant for all channels but syslog, and one per syslog channel. */
const flushing = new WeakMap<FeatureDeps, Map<string, Promise<FlushResult>>>()
/** The outbox entries whose request is under way. */
const sending = new WeakMap<FeatureDeps, Set<string>>()
const cooldowns = new WeakMap<FeatureDeps, Map<string, number>>()

function cooldownMs(header: string | null | undefined, now: number): number {
  const value = header?.trim()
  const delay = value && /^\d+$/.test(value) ? Number(value) * 1000 : value && /[A-Za-z]{3}/.test(value) ? Date.parse(value) - now : NaN
  return Number.isNaN(delay) ? RETRY_BACKOFF_MS[0]! : Math.min(MAX_COOLDOWN_MS, Math.max(0, delay))
}

export async function flushNotificationOutboxes(deps: FeatureDeps, signal: AbortSignal): Promise<void> {
  for (const tenantId of deps.tenants()) {
    if (signal.aborted) return
    if (await licensed(deps, tenantId)) await flushOutbox(deps, tenantId, { signal, background: true })
  }
  // Every tenant's other channels had their turn. What is left of the time goes to the syslog queues.
  const running = [...flushing.get(deps) ?? []].filter(([queue]) => !queue.endsWith(":")).map(([, run]) => run)
  await untilAborted(Promise.allSettled(running), signal)
}

// Start with an empty context so a flush triggered by a governed request
// cannot inherit its old view if the service has since left roles mode.
async function deliveryView(deps: FeatureDeps, tenant: string) {
  const background = deps.background
  if (!background) return { view: historyViewFor(tenant) }
  try {
    return await executionMetadata.run({}, () => background(tenant, "history.read", async () => ({ view: historyViewFor(tenant) })))
  } catch (error) {
    return error instanceof Error && error.message === ACCESS_ERRORS.denied ? "denied" : "unavailable"
  }
}

/**
 * Attempts every due pending intent of a tenant, oldest first. Failures reschedule with backoff.
 * A syslog collector can take seconds per event or not answer at all, so each syslog channel has
 * its own queue. In the background nobody waits for those; otherwise this also waits for the ones
 * already running, until the signal ends the wait.
 */
export async function flushOutbox(deps: FeatureDeps, tenantId: string, options: NotificationOptions & { background?: boolean; onlyQueue?: string } = {}): Promise<FlushResult> {
  const tenant = tenantId.toLowerCase()
  const active = flushing.get(deps) ?? new Map<string, Promise<FlushResult>>()
  flushing.set(deps, active)
  const cooldown = cooldowns.get(deps) ?? new Map<string, number>()
  cooldowns.set(deps, cooldown)
  const inFlight = sending.get(deps) ?? new Set<string>()
  sending.set(deps, inFlight)
  const throttled = new Set<string>()
  const now = deps.now()
  // Check all pending comparisons together, including deliveries in backoff.
  // A service outage leaves them queued but must not stop personal alerts.
  let entries = outboxOf(deps, tenant)
  const pendingHistory = (entry: Stored<OutboxRecord>) => entry.state === "pending" && usesHistory(entry) && !inFlight.has(entry.id)
  const checkHistory = entries.some(pendingHistory)
  const access = checkHistory ? await deliveryView(deps, tenant) : "unavailable"
  if (checkHistory) entries = outboxOf(deps, tenant)
  const allowed = (entry: OutboxRecord) => !usesHistory(entry) ||
    (typeof access === "object" && entry.historyView === access.view)
  const refused = access === "unavailable" ? [] : entries.filter(entry => pendingHistory(entry) && !allowed(entry))
  if (refused.length) deps.records.batch(() => {
    for (const entry of refused) deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id,
      value => ({ ...value, state: "failed", lastError: ACCESS_ERRORS.denied }), { actor: null, reason: ACCESS_ERRORS.denied })
  })
  const dueNow = (records = outboxOf(deps, tenant)) => records.filter(entry => entry.state === "pending" && allowed(entry) && Date.parse(entry.nextAttemptAt) <= deps.now().getTime())
  const due = dueNow(entries)
  for (const [channelKey, until] of cooldown) {
    if (until <= now.getTime()) cooldown.delete(channelKey)
  }
  // One write for all of them, so a long backlog holds up nobody.
  // The event being sent is left to its sender, and one that was given up before keeps its reason.
  const failRemoved = (entries: typeof due): number => {
    const pending = new Set(entries.length ? outboxOf(deps, tenant).filter((entry) => entry.state === "pending" && !inFlight.has(entry.id)).map((entry) => entry.id) : [])
    const waiting = entries.filter((entry) => pending.has(entry.id))
    if (waiting.length) deps.records.batch(() => {
      for (const entry of waiting) deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, state: "failed", lastError: "The channel was removed." }), { actor: null, reason: "Channel removed before delivery" })
    })
    return waiting.length
  }
  const deliver = async (entries: typeof due): Promise<FlushResult & { held: boolean }> => {
    const gone = new Set<string>()
    let sent = 0
    let failed = 0
    let held = false
    for (const entry of entries) {
      if (options.signal?.aborted) break
      const channelKey = `${tenant}:${entry.channelId}`
      if (throttled.has(channelKey) || (cooldown.get(channelKey) ?? 0) > now.getTime()) continue
      const channel = channelsOf(deps, tenant).find((candidate) => candidate.id === entry.channelId)
      if (!channel) {
        // Removed while this queue was busy: all its events go in one write, and are skipped below.
        if (gone.has(entry.channelId)) continue
        gone.add(entry.channelId)
        failed += failRemoved(entries.slice(entries.indexOf(entry)).filter((other) => other.channelId === entry.channelId))
        continue
      }
      if (!channel.enabled) continue
      // Graph backed channels pause while signed out instead of burning their attempts.
      if (channel.kind === "email" && !deps.actor(tenant)) continue
      // Another event may have taken the place of this one while the queue was busy.
      if ((channel.kind === "syslog" || usesHistory(entry)) && outboxOf(deps, tenant).find((candidate) => candidate.id === entry.id)?.state !== "pending") continue
      // The request of this attempt, so the Deliveries view shows what went out even if settings change meanwhile.
      const webhookSentAs = channel.kind === "webhook" ? { sentAs: sentAsFor(deps, tenant, channel) } : {}
      inFlight.add(entry.id)
      const { retryAfter, permanent, ...result } = await attemptChannelDelivery(deps, tenant, channel, entry.envelope, undefined, options.signal)
      inFlight.delete(entry.id)
      if (options.signal?.aborted) break
      recordChannelDelivery(deps, tenant, channel.id, result)
      const sentAs = result.syslogSent ? { syslogSent: result.syslogSent } : webhookSentAs
      if (result.status === 429) {
        const responseAt = deps.now().getTime()
        const until = responseAt + cooldownMs(retryAfter, responseAt)
        cooldown.set(channelKey, until)
        throttled.add(channelKey)
        deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, ...sentAs, lastError: result.error, lastStatus: result.status, nextAttemptAt: new Date(until).toISOString() }), { actor: null, reason: `Delivery to ${channel.title} was throttled` })
        continue
      }
      const attempts = entry.attempts + Math.max(1, result.attempts)
      if (result.ok) {
        deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, ...sentAs, state: "sent", attempts, lastError: null, lastStatus: result.status, sentAt: deps.now().toISOString() }), { actor: null, reason: `Delivered to ${channel.title}` })
        sent++
      } else if (attempts >= MAX_ATTEMPTS || permanent || !retryable(result.status)) {
        deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, ...sentAs, state: "failed", attempts, lastError: result.error, lastStatus: result.status }), { actor: null, reason: `Delivery to ${channel.title} gave up: ${result.error ?? "unknown error"}` })
        failed++
      } else {
        const backoff = RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)]!
        deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, ...sentAs, attempts, lastError: result.error, lastStatus: result.status, nextAttemptAt: new Date(deps.now().getTime() + backoff).toISOString() }), { actor: null, reason: `Delivery to ${channel.title} will retry: ${result.error ?? "unknown error"}` })
        failed++
      }
      // A collector that cannot be reached now holds the rest of its queue until the next pass.
      if (channel.kind === "syslog" && !result.ok && !permanent) {
        held = true
        break
      }
    }
    return { sent, failed, held }
  }
  // Nobody starts a syslog queue again while it runs, so it also takes what was queued meanwhile.
  const drainSyslog = async (queue: string, channelId: string, entries: typeof due): Promise<FlushResult> => {
    const total = { sent: 0, failed: 0 }
    const tried = new Set<string>()
    try {
      for (let next = entries; next.length > 0; next = dueNow().filter((entry) => entry.channelId === channelId && !tried.has(entry.id))) {
        for (const entry of next) tried.add(entry.id)
        const { sent, failed, held } = await deliver(next)
        total.sent += sent
        total.failed += failed
        if (held || options.signal?.aborted) break
      }
      return total
    } finally {
      // Together with the last look at the outbox, so no event can slip in between.
      active.delete(queue)
    }
  }
  const kinds = new Map(channelsOf(deps, tenant).map((channel) => [channel.id, channel.kind]))
  const orphaned = failRemoved(due.filter((entry) => !kinds.has(entry.channelId)))
  const queues = new Map<string, typeof due>()
  for (const entry of due) {
    if (!kinds.has(entry.channelId)) continue
    const queue = `${tenant}:${kinds.get(entry.channelId) === "syslog" ? entry.channelId : ""}`
    queues.set(queue, [...queues.get(queue) ?? [], entry])
  }
  const started: Array<Promise<FlushResult>> = []
  for (const [queue, entries] of queues) {
    if (active.has(queue) || (options.onlyQueue && queue !== options.onlyQueue)) continue
    const run: Promise<FlushResult> = queue === `${tenant}:` ? deliver(entries).finally(() => active.delete(queue)) : drainSyslog(queue, entries[0]!.channelId, entries)
    active.set(queue, run)
    if (queue === `${tenant}:` || !options.background) started.push(run)
    else run.catch(() => undefined)
  }
  if (!options.background) {
    const running = [...active].filter(([queue, run]) => queue.startsWith(`${tenant}:`) && queue !== `${tenant}:` && !started.includes(run)).map(([, run]) => run)
    await untilAborted(Promise.allSettled(running), options.signal)
  }
  const results = await Promise.allSettled(started)
  const failure = results.find((result) => result.status === "rejected")
  if (failure) throw failure.reason
  return results.reduce((total, result) => result.status === "fulfilled" ? { sent: total.sent + result.value.sent, failed: total.failed + result.value.failed } : total, { sent: 0, failed: orphaned + refused.length })
}

async function untilAborted(work: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return void await work
  if (signal.aborted) return
  let stop: () => void = () => undefined
  const aborted = new Promise<void>((resolve) => { stop = resolve })
  signal.addEventListener("abort", stop, { once: true })
  await Promise.race([work, aborted])
  signal.removeEventListener("abort", stop)
}

/** A delivery as the channel's log keeps it: without the syslog message, which belongs to the outbox record. */
export function channelLogEntry(delivery: DeliveryResult): DeliveryResult {
  const { syslogSent: _syslogSent, ...entry } = delivery
  return entry
}

function recordChannelDelivery(deps: FeatureDeps, tenantId: string, channelId: string, result: DeliveryResult): void {
  const delivery = channelLogEntry(result)
  deps.records.update<ChannelRecord>(DOMAINS.notificationChannels, tenantId, channelId, (value) => ({
    ...value,
    lastDelivery: delivery,
    deliveries: [...value.deliveries, delivery].slice(-MAX_DELIVERY_LOG),
  }), { actor: null, reason: delivery.ok ? "Delivery succeeded" : `Delivery failed: ${delivery.error ?? "unknown error"}` })
}

/** HMAC signature for a webhook body: hex SHA-256 over the unix timestamp, a dot, and the raw body. */
export function signBody(secret: string, timestampSeconds: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex")
}

/** A removed channel has no current permission to show attribution in delivery details. */
export function envelopeForChannel(envelope: NotificationEnvelope, channel: ChannelRecord | null, legacyPreference?: boolean): NotificationEnvelope {
  return channel && resolveIncludeActor(channel, legacyPreference) ? envelope : redactAuditActor(envelope)
}

type ChannelDelivery = DeliveryResult & { retryAfter?: string | null; permanent?: boolean }

/** How a webhook channel sends now: its stored choices and the app version for CEF. */
export function sentAsFor(deps: FeatureDeps, tenantId: string, channel: ChannelRecord): SentAs {
  const signed = Boolean(channel.signRequests && channel.headerValue)
  return {
    ...channelFormat(channel),
    deviceVersion: deps.appVersion?.() || "0.0.0",
    host: urlAuthority(channel.url),
    headerName: !signed && channel.headerValue ? channel.headerName : null,
    signed,
    actor: resolveIncludeActor(channel, auditWatchOf(deps, tenantId)?.includeActor),
  }
}

const SPLUNK_CHANNEL_HEADER = "x-splunk-request-channel"

export interface WebhookRequest {
  body: string
  headers: Record<string, string>
}

/**
 * The body and headers of one webhook post. A channel saved before formats existed sends the
 * canonical envelope with exactly the headers it always had. The HMAC signature is computed
 * over the final body bytes, whatever the format.
 */
export function webhookRequest(channel: ChannelRecord, envelope: NotificationEnvelope, sentAs: SentAs, timestampSeconds: number): WebhookRequest {
  const { body, contentType } = webhookBody(envelope, { format: sentAs.format, datadog: sentAs.preset === "datadog", deviceVersion: sentAs.deviceVersion })
  const headers: Record<string, string> = { "content-type": contentType, "x-tenuvault-event-id": envelope.eventId }
  // Splunk asks for a channel on raw requests, any fixed GUID. The tenant id is one.
  if (sentAs.preset === "splunk-raw") headers[SPLUNK_CHANNEL_HEADER] = envelope.tenant.id
  if (sentAs.headerName && channel.headerValue) headers[sentAs.headerName] = secretHeaderValue(sentAs.preset, channel.headerValue)
  if (sentAs.signed && channel.headerValue) {
    headers["x-tenuvault-timestamp"] = String(timestampSeconds)
    headers["x-tenuvault-signature"] = signBody(channel.headerValue, timestampSeconds, body)
  }
  return { body, headers }
}

/**
 * A webhook delivery as the Deliveries view shows it: the exact body, and the headers with
 * every secret hidden. The address shows its host only, because paths and query strings
 * carry credentials (a Sumo Logic source address is the credential itself).
 */
export function describeWebhookRequest(stored: NotificationEnvelope, sentAs: SentAs, actorAllowed: boolean, rebuilt = false) {
  const envelope = sentAs.actor && actorAllowed ? stored : redactAuditActor(stored)
  // Names that were sent, but that the channel may not show any more.
  const redacted = sentAs.actor && !actorAllowed && canonicalJson(envelope) !== canonicalJson(stored)
  const { body, contentType } = webhookBody(envelope, { format: sentAs.format, datadog: sentAs.preset === "datadog", deviceVersion: sentAs.deviceVersion })
  const headers: Array<{ name: string; value: string }> = [
    { name: "content-type", value: contentType },
    { name: "x-tenuvault-event-id", value: envelope.eventId },
  ]
  if (sentAs.preset === "splunk-raw") headers.push({ name: SPLUNK_CHANNEL_HEADER, value: envelope.tenant.id })
  if (sentAs.headerName) {
    headers.push({ name: sentAs.headerName, value: secretHeaderValue(sentAs.preset, "[hidden]") })
  }
  if (sentAs.signed) {
    headers.push({ name: "x-tenuvault-timestamp", value: "[set when sent]" }, { name: "x-tenuvault-signature", value: "[HMAC-SHA256 of timestamp.body, set when sent]" })
  }
  // rebuilt: a delivery from before formats were recorded, shown with the channel's settings now.
  return { method: "POST", url: sentAs.host ? `https://${sentAs.host}/[hidden]` : null, format: sentAs.format, preset: sentAs.preset, contentType, headers, body, rebuilt, redacted }
}

/** Host and port of an address, never its path or query. */
function urlAuthority(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

/** Delivers one envelope to one channel, single attempt. Retries live in the outbox, not here. */
export async function deliverToChannel(deps: FeatureDeps, tenantId: string, channel: ChannelRecord, envelope: NotificationEnvelope, layout?: CardLayout): Promise<DeliveryResult> {
  const { retryAfter: _retryAfter, permanent: _permanent, ...result } = await attemptChannelDelivery(deps, tenantId, channel, envelope, layout)
  return result
}

async function attemptChannelDelivery(deps: FeatureDeps, tenantId: string, channel: ChannelRecord, event: NotificationEnvelope, layout?: CardLayout, signal?: AbortSignal): Promise<ChannelDelivery> {
  const at = deps.now().toISOString()
  const envelope = envelopeForChannel(event, channel, auditWatchOf(deps, tenantId)?.includeActor)
  const base = { at, test: envelope.test === true }
  try {
    if (channel.kind === "local") {
      const text = localText(envelope)
      deps.notify(text.title, text.body)
      return { ...base, ok: true, attempts: 1, status: null, error: null }
    }
    if (channel.kind === "email") return await deliverEmail(deps, tenantId, channel, envelope, base, signal)
    if (channel.kind === "syslog") return await deliverSyslog(deps, channel, envelope, base, signal)
    if (!channel.url || !channel.url.startsWith("https://")) return { ...base, ok: false, attempts: 0, status: null, error: "The channel has no valid https URL." }
    let body: string
    let headers: Record<string, string>
    if (channel.kind === "teams") {
      // Teams cards follow the tenant's card layout; a test send can pass an unsaved one.
      body = JSON.stringify(teamsWorkflowsPayload(envelope, styleFor(layout ?? layoutOf(deps, tenantId), envelope.type)))
      headers = { "content-type": "application/json", "x-tenuvault-event-id": envelope.eventId }
    } else {
      ;({ body, headers } = webhookRequest(channel, envelope, sentAsFor(deps, tenantId, channel), Math.floor(deps.now().getTime() / 1000)))
    }
    const timeout = AbortSignal.timeout(DELIVERY_TIMEOUT_MS)
    const response = await deps.externalFetch(channel.url, { method: "POST", headers, body, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (response.ok) return { ...base, ok: true, attempts: 1, status: response.status, error: null }
    return { ...base, ok: false, attempts: 1, status: response.status, error: `The destination answered HTTP ${response.status}.`, ...(response.status === 429 ? { retryAfter: response.headers.get("retry-after") } : {}) }
  } catch (error) {
    return { ...base, ok: false, attempts: 1, status: null, error: brief(error instanceof Error ? error.message : String(error)) || "The destination could not be reached." }
  }
}

/** The syslog message a channel sends for an event, as the Deliveries view and the preview show it. */
export function syslogMessageOf(deps: FeatureDeps, channel: ChannelRecord, envelope: NotificationEnvelope) {
  if (!channel.syslog) return null
  return buildSyslogMessage(envelope, channel.syslog, { hostname: (deps.syslog?.hostname ?? syslogHostname)(), deviceVersion: deps.appVersion?.() ?? "0" })
}

/**
 * One syslog frame over TLS. There is no HTTP status: a failure the transport calls permanent
 * (certificate, address rule, no TLS) fails the delivery at once instead of using up retries.
 */
async function deliverSyslog(deps: FeatureDeps, channel: ChannelRecord, envelope: NotificationEnvelope, base: { at: string; test: boolean }, signal?: AbortSignal): Promise<DeliveryResult> {
  const built = syslogMessageOf(deps, channel, envelope)
  if (!built || !channel.syslog) return { ...base, ok: false, attempts: 0, status: null, error: "The channel has no collector settings. Edit it and enter the collector.", permanent: true }
  const send = deps.syslog?.send ?? ((target, frame, stop) => sendSyslog(target, frame, { lookup: deps.syslog?.lookup, signal: stop }))
  const result = await send(channel.syslog, built.frame, signal)
  const actor = envelope.items.some((item) => item.actor) || envelope.details.some(({ label }) => label === "By")
  const syslogSent = { message: built.message, bytes: built.bytes, ...(actor && { actor }) }
  if (result.ok) return { ...base, ok: true, attempts: 1, status: null, error: null, syslogSent }
  return { ...base, ok: false, attempts: 1, status: null, error: result.error.replace(/\s+/g, " ").trim().slice(0, 400), syslogSent, ...(result.retryable ? {} : { permanent: true }) }
}

type GraphItem = Record<string, unknown>

async function deliverEmail(deps: FeatureDeps, tenantId: string, channel: ChannelRecord, envelope: NotificationEnvelope, base: { at: string; test: boolean }, signal?: AbortSignal): Promise<ChannelDelivery> {
  const graph = await deps.graph(tenantId, { person: true })
  signal?.throwIfAborted()
  const recipients = await resolveRecipients(graph, channel, signal)
  signal?.throwIfAborted()
  if ("error" in recipients) return { ...base, ok: false, attempts: 1, status: recipients.status ?? null, error: recipients.error, retryAfter: recipients.retryAfter, permanent: recipients.status === undefined }
  const message = {
    subject: emailSubject(envelope),
    body: { contentType: "HTML", content: emailHtml(envelope) },
    toRecipients: recipients.addresses.map((address) => ({ emailAddress: { address } })),
  }
  const response = await graph("POST", "me/sendMail", { message, saveToSentItems: false } as unknown as Parameters<typeof graph>[2], { noRetry: true })
  if (response.status >= 200 && response.status < 300) return { ...base, ok: true, attempts: 1, status: response.status, error: null }
  return { ...base, ok: false, attempts: 1, status: response.status, error: brief(graphError(response.body as GraphItem, response.status)), retryAfter: response.retryAfter }
}

export function graphError(body: GraphItem, status: number): string {
  const error = body?.error as GraphItem | undefined
  const message = typeof error?.message === "string" ? error.message : ""
  return message ? `Microsoft Graph returned ${status}: ${message}` : `Microsoft Graph returned ${status}`
}

type RecipientResolution = { addresses: string[] } | { error: string; status?: number; retryAfter?: string | null }

/**
 * Resolves channel recipients to addresses. Explicit and list addresses pass through;
 * picked groups expand through transitive members, guests excluded, capped.
 */
export async function resolveRecipients(graph: Awaited<ReturnType<FeatureDeps["graph"]>>, channel: Pick<ChannelRecord, "recipients">, signal?: AbortSignal): Promise<RecipientResolution> {
  const addresses = new Set<string>()
  for (const recipient of channel.recipients) {
    if (recipient.type === "address") {
      addresses.add(recipient.address)
      continue
    }
    const members = await listGroupMembers(graph, recipient.groupId, signal)
    if ("error" in members) return members
    for (const address of members.addresses) addresses.add(address)
    if (addresses.size > MAX_RECIPIENTS) return { error: `The recipient groups resolve to more than ${MAX_RECIPIENTS} people. Send to a distribution list address instead.` }
  }
  if (addresses.size === 0) return { error: "No recipient addresses could be resolved." }
  return { addresses: [...addresses] }
}

async function listGroupMembers(graph: Awaited<ReturnType<FeatureDeps["graph"]>>, groupId: string, signal?: AbortSignal): Promise<RecipientResolution> {
  const addresses: string[] = []
  let path: string | null = `groups/${groupId}/transitiveMembers?$select=mail,userPrincipalName,userType&$top=200`
  let pages = 0
  let inaccessibleUsers = 0
  while (path && pages < 20) {
    signal?.throwIfAborted()
    pages++
    const response = await graph("GET", path, undefined, { noRetry: true })
    if (response.status !== 200) return { error: brief(graphError(response.body, response.status)), status: response.status, retryAfter: response.retryAfter }
    const values = Array.isArray(response.body.value) ? (response.body.value as GraphItem[]) : []
    for (const member of values) {
      const hasIdentity = typeof member.mail === "string" || typeof member.userPrincipalName === "string" || typeof member.userType === "string"
      if ((member["@odata.type"] === "#microsoft.graph.user" || typeof member.userType === "string") && !hasIdentity) inaccessibleUsers++
      // Transitive members include nested groups; only user objects are mailboxes we may add.
      const kind = member["@odata.type"]
      const isUser = kind === "#microsoft.graph.user" || (kind === undefined && typeof member.userType === "string")
      if (!isUser) continue
      if (typeof member.userType === "string" && member.userType.toLowerCase() === "guest") continue
      const mail = typeof member.mail === "string" ? member.mail : typeof member.userPrincipalName === "string" && member.userPrincipalName.includes("@") ? member.userPrincipalName : null
      if (mail) addresses.push(mail)
      if (addresses.length > MAX_RECIPIENTS) return { error: `A recipient group has more than ${MAX_RECIPIENTS} mailboxes. Send to a distribution list address instead.` }
    }
    path = nextPath(response.body)
  }
  if (path) return { error: "This group is too large to resolve completely. Send to a distribution list address instead." }
  if (inaccessibleUsers > 0) {
    return { error: "Some group members came back without mail properties, so the recipient list would be incomplete. Group recipients need the delegated User.Read.All permission: add it to the app registration in Entra, grant admin consent and sign in again." }
  }
  return { addresses }
}

export function nextPath(body: GraphItem): string | null {
  const next = body["@odata.nextLink"]
  if (typeof next !== "string") return null
  return next.replace(/^https:\/\/graph\.microsoft\.com\/(beta|v1\.0)\//, "")
}

/**
 * One audit watch poll: reads audit events page by page since the watermark minus the
 * overlap, dedupes by audit event id, and emits one digest for the new changes.
 * Ingestion (watermark) advances independently of delivery, which the outbox owns.
 */
const polling = new WeakMap<FeatureDeps, Set<string>>()

/** Why a poll read nothing: watching is off, an Azure watcher owns the tenant, or a poll is already running. */
export type PollSkipped = "off" | "external" | "busy"

export interface PollResult {
  enqueued: number
  changes: number
  error: string | null
  skipped?: PollSkipped
}

export async function pollAuditWatch(deps: FeatureDeps, tenantId: string, options: NotificationOptions = {}): Promise<PollResult> {
  const tenant = tenantId.toLowerCase()
  const active = polling.get(deps) ?? new Set<string>()
  polling.set(deps, active)
  if (active.has(tenant)) return { enqueued: 0, changes: 0, error: null, skipped: "busy" }
  active.add(tenant)
  try {
    return await pollAuditWatchOnce(deps, tenant, options)
  } finally {
    active.delete(tenant)
  }
}

/** Where one watched service keeps its position in its audit log. */
interface SourceState {
  generation: number
  watermark: string | null
  recent: Array<{ id: string; at: string }>
  continuation: string | null
  lastPollAt: string | null
  lastError: string | null
}

/** The watched services that are on, in a fixed order. */
export function enabledServices(watch: AuditWatchRecord): ChangeService[] {
  const services: ChangeService[] = []
  if (watch.enabled) services.push("intune")
  if (watch.conditionalAccess?.enabled) services.push("conditionalAccess")
  return services
}

function sourceStateOf(watch: AuditWatchRecord, service: ChangeService): SourceState {
  if (service === "intune") return { generation: watch.generation ?? 0, watermark: watch.watermark, recent: watch.recent, continuation: watch.continuation, lastPollAt: watch.lastPollAt, lastError: watch.lastError }
  const ca = watch.conditionalAccess
  return { ...defaultSourceState(), ...ca, generation: ca?.generation ?? 0 }
}

/** The fields a poll owns for its service. Never enabled or the generation: those are the admin's. */
function sourcePatch(service: ChangeService, change: Partial<Omit<SourceState, "generation">>): AuditWatchChange {
  return service === "intune" ? change : { conditionalAccess: change }
}

/** Whether a poll's result still applies: the service is on and was not turned on again since it started. */
function stillCurrent(deps: FeatureDeps, tenant: string, service: ChangeService, generation: number): boolean {
  const watch = auditWatchOf(deps, tenant)
  // Handing the tenant to the Azure watcher also overtakes a running poll: its digest would duplicate the watcher's.
  return Boolean(watch && !watch.externalWatcher && enabledServices(watch).includes(service) && sourceStateOf(watch, service).generation === generation)
}

const SOURCES: Record<ChangeService, {
  freshPath: (since: string) => string
  map: (raw: Record<string, unknown>) => AuditChange | null
  /** A friendlier reason for the answers that mean a missing permission or role. */
  denied: string
}> = {
  intune: {
    // No $orderby: with it, Graph scans the tenant's whole audit history from the oldest event and
    // answers with empty pages until it reaches the window. Alerts are sorted after reading.
    freshPath: (since) => `deviceManagement/auditEvents?$select=${AUDIT_EVENT_SELECT}&$filter=${encodeURIComponent(`activityDateTime gt ${since} and activityOperationType ne 'Get' and activityOperationType ne 'Search'`)}&$top=200`,
    map: (raw) => mapAuditEvent(raw as AuditEventRaw),
    denied: "Microsoft Graph returned 403 for the Intune audit log. The app needs DeviceManagementApps.Read.All and your account an Intune role that can read it.",
  },
  conditionalAccess: {
    freshPath: (since) => `auditLogs/directoryAudits?$select=${ENTRA_AUDIT_SELECT}&$filter=${encodeURIComponent(`${ENTRA_AUDIT_FILTER} and activityDateTime gt ${since}`)}&$orderby=${encodeURIComponent("activityDateTime asc")}&$top=200`,
    map: (raw) => mapEntraAuditEvent(raw as EntraAuditRaw),
    denied: "Microsoft Graph returned 403 for the Entra audit log. Add delegated AuditLog.Read.All, use a role such as Security Reader, then sign in again.",
  },
}

async function pollAuditWatchOnce(deps: FeatureDeps, tenantId: string, options: NotificationOptions = {}): Promise<PollResult> {
  const tenant = tenantId.toLowerCase()
  const watch = auditWatchOf(deps, tenant)
  const services = watch ? enabledServices(watch) : []
  if (!watch || services.length === 0) return { enqueued: 0, changes: 0, error: null, skipped: "off" }
  if (watch.externalWatcher) return { enqueued: 0, changes: 0, error: null, skipped: "external" }
  let enqueued = 0
  let changes = 0
  const errors: string[] = []
  for (const service of services) {
    const result = await pollSource(deps, tenant, service, options)
    enqueued += result.enqueued
    changes += result.changes
    if (result.error) errors.push(services.length > 1 ? `${service === "intune" ? "Intune" : "Conditional Access"}: ${result.error}` : result.error)
  }
  if (enqueued > 0) await flushOutbox(deps, tenant, { ...options, background: true })
  return { enqueued, changes, error: errors.length ? errors.join(" ") : null }
}

/**
 * One poll of one service: reads audit events page by page since its watermark minus the
 * overlap, dedupes by audit event id, and queues one digest for the new changes. Ingestion
 * (watermark) advances independently of delivery, which the outbox owns.
 */
async function pollSource(deps: FeatureDeps, tenant: string, service: ChangeService, options: NotificationOptions): Promise<{ enqueued: number; changes: number; error: string | null }> {
  const watch = auditWatchOf(deps, tenant)!
  const state = sourceStateOf(watch, service)
  const source = SOURCES[service]
  const now = deps.now()
  const since = state.watermark ? new Date(Date.parse(state.watermark) - AUDIT_OVERLAP_MS) : new Date(now.getTime() - 24 * 3_600_000)
  try {
    const graph = await deps.graph(tenant)
    const seen = new Set(state.recent.map((entry) => entry.id))
    const collected: AuditChange[] = []
    const seenNow: Array<{ id: string; at: string }> = []
    let newestSeenAt: string | null = null
    const freshPath = source.freshPath(since.toISOString())
    let first = resumeAuditPath(freshPath, state.continuation, state.watermark ? source.freshPath(state.watermark) : undefined)
    let path: string | null = first
    let resumed = first !== freshPath
    const pagesSeen = new Set<string>()
    let pages = 0
    // Events read on the page the poll stopped inside. That page is stored as the
    // continuation and read again from the top, so its events stay deduped whatever their age.
    let pageSeen: string[] = []
    let stoppedInPage = false
    // The cap counts newly collected events, never duplicates inside the overlap, so a
    // busy tenant cannot stall the poller re-reading the same first page forever.
    while (path && pages < 50 && collected.length < MAX_AUDIT_EVENTS_PER_POLL) {
      pages++
      const response: { status: number; body: GraphItem } = await graph("GET", path)
      if (response.status !== 200) {
        // A stored continuation can expire; restart once from the overlap query.
        if (resumed && response.status === 400) {
          resumed = false
          first = path = freshPath
          continue
        }
        if (response.status === 403) throw new Error(source.denied)
        throw new Error(graphError(response.body, response.status))
      }
      resumed = false
      pageSeen = []
      for (const raw of auditEvents(response.body)) {
        const change = source.map(raw)
        if (!change) continue
        seenNow.push({ id: change.auditId, at: change.at })
        pageSeen.push(change.auditId)
        if (!newestSeenAt || change.at > newestSeenAt) newestSeenAt = change.at
        if (!seen.has(change.auditId)) {
          seen.add(change.auditId)
          collected.push(change)
        }
        if (collected.length >= MAX_AUDIT_EVENTS_PER_POLL) break
      }
      const next = nextAuditPath(response.body, first, pagesSeen)
      if (collected.length >= MAX_AUDIT_EVENTS_PER_POLL) {
        stoppedInPage = true
        break
      }
      path = next
    }
    // The admin may have turned the service off, or off and on again (a fresh start), while
    // Graph was answering. Then this result is history: send nothing and keep nothing.
    if (!stillCurrent(deps, tenant, service, state.generation)) return { enqueued: 0, changes: 0, error: null }
    const profile = deps.tenant(tenant)
    // Categories are Intune audit categories; Conditional Access has none to pick.
    const filtered = filterAuditChanges(collected, { categories: service === "intune" ? watch.categories : [], ownAppId: profile?.clientId ?? null, ignoreOwnChanges: watch.ignoreOwnChanges })
    filtered.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    const gap = state.lastPollAt && now.getTime() - Date.parse(state.lastPollAt) > AUDIT_GAP_NOTICE_MS
    let enqueued = 0
    if (filtered.length) {
      // Intents first, dedupe state second, delivery last: a crash between them rebuilds
      // the same alerts with the same eventIds, which the outbox then dedupes.
      enqueued = await emitChangeAlerts(deps, tenant, service, filtered, {
        gapNotice: gap ? "Change watching was off for a while; older changes may be missing from this digest." : null,
      }, { ...options, deferFlush: true })
    }
    // Pages are not in time order, so the watermark only moves once paging ran to the end. While a
    // continuation is pending, unread pages can hold older events; if the continuation expires,
    // the overlap query then starts from the old watermark and the recent ids skip what was read.
    const newWatermark = path
      ? state.watermark ?? since.toISOString()
      : newestSeenAt && (!state.watermark || newestSeenAt > state.watermark) ? newestSeenAt : state.watermark ?? now.toISOString()
    const pruneBefore = Date.parse(newWatermark) - AUDIT_OVERLAP_MS
    const keep = new Set(stoppedInPage ? pageSeen : [])
    const byId = new Map<string, { id: string; at: string }>()
    for (const entry of [...state.recent, ...seenNow]) if (Date.parse(entry.at) > pruneBefore || keep.has(entry.id)) byId.set(entry.id, entry)
    const recent = [...byId.values()].sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-MAX_RECENT_AUDIT_IDS)
    saveAuditWatch(deps, tenant, sourcePatch(service, {
      watermark: newWatermark,
      recent,
      continuation: path,
      lastPollAt: now.toISOString(),
      lastError: null,
    }), { actor: null, reason: `${service === "intune" ? "Intune" : "Conditional Access"} audit poll read ${seenNow.length} events, ${filtered.length} new changes` })
    return { enqueued, changes: filtered.length, error: null }
  } catch (error) {
    const message = brief(error instanceof Error ? error.message : String(error))
    // A failure of a poll that was overtaken by a restart is history too: keep nothing.
    if (!stillCurrent(deps, tenant, service, state.generation)) return { enqueued: 0, changes: 0, error: null }
    saveAuditWatch(deps, tenant, sourcePatch(service, { lastPollAt: now.toISOString(), lastError: message }), { actor: null, reason: `${service === "intune" ? "Intune" : "Conditional Access"} audit poll failed: ${message}` })
    return { enqueued: 0, changes: 0, error: message }
  }
}

async function licensed(deps: FeatureDeps, tenantId: string): Promise<boolean> {
  try {
    return allows(await deps.plan(tenantId), "notifications")
  } catch {
    return false
  }
}

/**
 * While an Azure watcher owns change alerts, reads its heartbeat and emits watcher.stale
 * when the last run is older than the threshold, or no heartbeat exists. One alert per
 * stale period: the key is the last run time. A read failure is recorded, never alerted,
 * because it says nothing about the watcher.
 */
export async function checkWatcher(deps: FeatureDeps, tenantId: string, options: NotificationOptions = {}): Promise<{ stale: boolean; enqueued: number; error: string | null }> {
  const tenant = tenantId.toLowerCase()
  const watch = auditWatchOf(deps, tenant)
  if (!watch?.externalWatcher || !deps.watcherHeartbeat) return { stale: false, enqueued: 0, error: null }
  const now = deps.now()
  let read: Awaited<ReturnType<NonNullable<FeatureDeps["watcherHeartbeat"]>>>
  try {
    read = await deps.watcherHeartbeat(tenant)
  } catch (error) {
    read = { status: "error", message: brief(error instanceof Error ? error.message : String(error)) }
  }
  if (read.status === "error") {
    saveAuditWatch(deps, tenant, { watcherCheck: { checkedAt: now.toISOString(), lastRunAt: watch.watcherCheck?.lastRunAt ?? null, stale: watch.watcherCheck?.stale ?? false, error: read.message, alertsHash: watch.watcherCheck?.alertsHash ?? null, runbookVersion: watch.watcherCheck?.runbookVersion ?? null, alertsSource: watch.watcherCheck?.alertsSource ?? null, alertsState: watch.watcherCheck?.alertsState ?? null, supportsAlertsV2: watch.watcherCheck?.supportsAlertsV2, lastError: watch.watcherCheck?.lastError ?? null } }, { actor: null, reason: `Azure watcher heartbeat could not be read: ${read.message}` })
    return { stale: false, enqueued: 0, error: read.message }
  }
  const lastRunAt = read.status === "ok" ? read.runAt : null
  const stale = read.status !== "ok" || (read.alertsState !== "paused" && (!lastRunAt || now.getTime() - Date.parse(lastRunAt) > WATCHER_STALE_HOURS * 3_600_000))
  let enqueued = 0
  if (stale) {
    const envelope = watcherStaleEvent({ tenantId: tenant, tenantName: deps.tenant(tenant)?.name ?? null, occurredAt: now.toISOString(), lastRunAt, thresholdHours: WATCHER_STALE_HOURS, lastError: read.status === "ok" ? read.lastError : null, source: "desktop" })
    enqueued = await emit(deps, tenant, envelope, options)
  }
  saveAuditWatch(deps, tenant, { watcherCheck: { checkedAt: now.toISOString(), lastRunAt, stale, error: null, alertsHash: read.status === "ok" ? read.alertsHash ?? null : null, runbookVersion: read.status === "ok" ? read.runbookVersion ?? null : null, alertsSource: read.status === "ok" ? read.alertsSource ?? null : null, alertsState: read.status === "ok" ? read.alertsState ?? null : null, supportsAlertsV2: read.status === "ok" ? read.supportsAlertsV2 : undefined, lastError: read.status === "ok" ? read.lastError : null } }, { actor: null, reason: stale ? "Azure watcher heartbeat is stale" : "Azure watcher heartbeat is fresh" })
  // Another runbook can take other alerts: the mass change alert reaches the watcher after its upgrade.
  if (read.status === "ok" && (read.runbookVersion ?? null) !== (watch.watcherCheck?.runbookVersion ?? null)) await syncWatcherAlerts(deps, tenant, null, await licensed(deps, tenant)).catch(() => undefined)
  return { stale, enqueued, error: null }
}

export type WatcherPushResult =
  | { ok: true; hash: string; pushedAt: string; alerts: number; skipped: string[]; uncovered: string[]; desktopOnlySyslog: string[]; needsNewerRunbook: string[] }
  | { ok: false; error: string; status: number; needsAdministrator?: boolean; accessUnverified?: boolean }

const WATCHER_DESTINATIONS: WatcherDestination[] = ["webhook", "teams", "mail"]

/** The event types the Azure watcher produces. */
const WATCHER_EVENT_TYPES = ["intune.change", "entra.change", "backup.failed", "backup.warning", "backup.succeeded", "backup.missed"] as const

/** This computer and a syslog collector inside the network cannot be reached from Azure, so they have no watcher destination. */
const watcherKind = (kind: ChannelRecord["kind"]): WatcherDestination | null => kind === "email" ? "mail" : kind === "local" || kind === "syslog" ? null : kind

/** A watcher before the mass change alert, or one not heard from yet, may refuse the whole alerts file when it names that event. */
function watcherLacksMassChange(deps: FeatureDeps, tenantId: string): boolean {
  const watch = auditWatchOf(deps, tenantId)
  return Boolean(watch?.externalWatcher) && !versionAtLeast(watch?.watcherCheck?.runbookVersion ?? "0", MASS_CHANGE_RUNBOOK_VERSION)
}

/** Use copied IDs when available. Legacy and manually configured destinations can be
 * associated only when exactly one enabled channel of that kind is used by alerts.
 * Persist that decision so removing a channel never transfers its Azure destination. */
export function watcherBindings(deps: FeatureDeps, tenantId: string, options: { deployment?: WatcherDeployRecord; requireOwnership?: boolean } = {}): WatcherBindings {
  const { deployment } = options
  const watch = auditWatchOf(deps, tenantId)
  const stored = deployment ? undefined : watch?.watcherAlertsSync?.bindings
  const completed = deployment ?? deps.records.list<WatcherDeployRecord>(DOMAINS.notificationWatcherDeploy, tenantId)
    .filter((record) => record.state === "complete").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  const rules = rulesOf(deps, tenantId).filter((rule) => rule.enabled)
  const channelsUsedBy = (selected: typeof rules) => {
    const used = new Set(selected.flatMap((rule) => rule.channelIds))
    return channelsOf(deps, tenantId).filter((channel) => channel.enabled && used.has(channel.id))
  }
  // The other alerts decide first: a mass change alert on a second channel must not leave them without a destination.
  const channels = channelsUsedBy(rules.filter((rule) => rule.eventTypes.some((type) => type !== "test" && type !== MASS_CHANGE_EVENT)))
  // A new setup or an upgrade brings a runbook that knows it.
  const massChannels = deployment || options.requireOwnership === false || !watcherLacksMassChange(deps, tenantId) ? channelsUsedBy(rules) : []
  const bindings: WatcherBindings = { ...stored }
  for (const kind of completed?.plan.destinationKinds ?? WATCHER_DESTINATIONS) {
    const copied = completed?.copiedChannels.find((channel) => channel.kind === kind)
    const ofKind = (list: typeof channels) => list.filter((channel) => watcherKind(channel.kind) === kind)
    const matching = ofKind(channels).length ? ofKind(channels) : ofKind(massChannels)
    if (bindings[kind]) continue
    if (stored) {
      // Stored while the watcher did not know the mass change alert. Only a kind no other alert uses is still open.
      const [only, ...others] = ofKind(channels).length ? [] : ofKind(massChannels)
      if (only && !others.length) bindings[kind] = only.id
    } else if (copied) bindings[kind] = copied.channelId
    else if (matching.length === 1) bindings[kind] = matching[0]!.id
  }
  return bindings
}

export function watcherAlertsDocument(deps: FeatureDeps, tenantId: string, options: { paused?: boolean; bindings?: WatcherBindings; conditionalAccessEnabled?: boolean; requireOwnership?: boolean } = {}): { document: WatcherAlerts; skipped: string[]; desktopOnlySyslog: string[]; needsNewerRunbook: string[] } {
  const channels = channelsOf(deps, tenantId)
  const watch = auditWatchOf(deps, tenantId)
  const bindings = options.bindings ?? watcherBindings(deps, tenantId, { requireOwnership: options.requireOwnership })
  const destinations: WatcherAlerts["destinations"] = {}
  const alerts: WatcherAlert[] = []
  const skipped: string[] = []
  /** Alerts that also send to a syslog collector, which only this computer can reach. */
  const desktopOnlySyslog: string[] = []
  /** Mass change alerts the watcher's runbook does not know yet. */
  const needsNewerRunbook: string[] = []
  const paused = options.paused ?? watch?.watcherAlertsSync?.paused ?? false
  // A new setup requires the newer runbook instead.
  const olderRunbook = options.requireOwnership !== false && watcherLacksMassChange(deps, tenantId)
  for (const rule of rulesOf(deps, tenantId)) {
    if (!rule.enabled || paused) continue
    const eventTypes = rule.eventTypes.filter((type) => type !== "test" && !(type === MASS_CHANGE_EVENT && olderRunbook))
    if (olderRunbook && rule.eventTypes.includes(MASS_CHANGE_EVENT)) needsNewerRunbook.push(rule.title)
    if (!eventTypes.length) continue
    const selected = channels.filter((channel) => channel.enabled && rule.channelIds.includes(channel.id))
    if (selected.some((channel) => channel.kind === "syslog")) desktopOnlySyslog.push(rule.title)
    const ids: string[] = []
    for (const channel of selected) {
      const kind = watcherKind(channel.kind)
      if (!kind || bindings[kind] !== channel.id) continue
      destinations[channel.id] = { kind, includeActor: resolveIncludeActor(channel, watch?.includeActor) }
      ids.push(channel.id)
    }
    if (!ids.length || selected.some((channel) => watcherKind(channel.kind) && !ids.includes(channel.id))) skipped.push(rule.title)
    if (!ids.length) continue
    const massChange = eventTypes.includes(MASS_CHANGE_EVENT) ? parseMassChange(rule.massChange) : null
    alerts.push({ ...(massChange ? { massChange } : {}), id: rule.id, title: rule.title, eventTypes, minSeverity: rule.minSeverity, destinations: ids, delivery: parseDelivery(rule.delivery), conditions: parseConditions(rule.conditions) })
  }
  const clientId = deps.tenant(tenantId)?.clientId
  return { document: {
    schema: WATCHER_ALERTS_SCHEMA,
    state: alerts.length ? "active" : "paused",
    destinations,
    teamsCardLayout: layoutOf(deps, tenantId),
    watch: {
      categories: watch?.categories ?? [],
      ignoreOwnChanges: watch?.ignoreOwnChanges ?? true,
      ownAppIds: clientId ? [clientId.toLowerCase()] : [],
      conditionalAccessEnabled: options.conditionalAccessEnabled ?? (Boolean(watch?.conditionalAccess?.enabled) || alerts.some((alert) => alert.eventTypes.includes("entra.change"))),
    },
    alerts,
  }, skipped, desktopOnlySyslog, needsNewerRunbook }
}

export function uncoveredWatcherEvents(document: WatcherAlerts): string[] {
  return WATCHER_EVENT_TYPES.filter((type) => !document.alerts.some((alert) => alert.eventTypes.includes(type)))
}

export function saveWatcherSync(deps: FeatureDeps, tenantId: string, change: Partial<WatcherAlertsSync>, actor: string | null, reason: string) {
  const current = auditWatchOf(deps, tenantId)?.watcherAlertsSync
  const next: WatcherAlertsSync = { auto: false, pushedAt: null, pushedHash: null, error: null, errorAt: null, ...current, ...change }
  saveAuditWatch(deps, tenantId, { watcherAlertsSync: next }, { actor, reason })
}

/** Writes per tenant run one after another, so an older document never lands after a newer one. */
const pushQueues = new Map<string, Promise<unknown>>()

interface WatcherWriteOptions {
  automatic?: boolean
  requireOwnership?: boolean
  paused?: boolean
  bindings?: WatcherBindings
  conditionalAccessEnabled?: boolean
}

/** Writes the effective configuration in tenant order. Deployment writes before handover. */
export function writeWatcherAlerts(deps: FeatureDeps, tenantId: string, actor: string | null, options: WatcherWriteOptions = {}): Promise<WatcherPushResult> {
  const key = tenantId.toLowerCase()
  const run = withTenantConnection(deps, tenantId, () => (pushQueues.get(key) ?? Promise.resolve())
    .catch(() => undefined).then(() => writeWatcherAlertsNow(deps, tenantId, actor, options)))
  pushQueues.set(key, run)
  run.finally(() => { if (pushQueues.get(key) === run) pushQueues.delete(key) }).catch(() => undefined)
  return run
}

export function pushWatcherAlerts(deps: FeatureDeps, tenantId: string, actor: string | null): Promise<WatcherPushResult> {
  return writeWatcherAlerts(deps, tenantId, actor, { paused: false })
}

async function writeWatcherAlertsNow(deps: FeatureDeps, tenantId: string, actor: string | null, options: WatcherWriteOptions): Promise<WatcherPushResult> {
  // Keep the connection captured at enqueue time, but check rights when this write reaches the front.
  if (options.automatic) {
    try {
      if (!await deps.canEditConfig(tenantId)) return { ok: false, status: 403, needsAdministrator: true,
        error: "An Administrator must update the Azure watcher. Until then, it will keep sending the previous alerts." }
    } catch {
      return { ok: false, status: 503, accessUnverified: true,
        error: "TenuVault could not verify your access. The Azure watcher is still sending the previous alerts. Save again or update the watcher later to apply your changes." }
    }
  }
  const fail = (error: string, status = 400): WatcherPushResult => {
    saveWatcherSync(deps, tenantId, { error, errorAt: deps.now().toISOString() }, actor, `Watcher alerts not updated: ${error}`)
    return { ok: false, error, status }
  }
  if (options.requireOwnership !== false && !auditWatchOf(deps, tenantId)?.externalWatcher) return { ok: false, error: "No Azure watcher owns change alerts for this tenant. Turn on \"An Azure watcher owns change alerts for this tenant\" under Change watching first.", status: 409 }
  if (!deps.watcherAlertsWrite) return fail("This version of TenuVault cannot write to the watcher's storage.", 501)
  if (options.requireOwnership !== false && deps.watcherHeartbeat) {
    const heartbeat = await deps.watcherHeartbeat(tenantId).catch((error: unknown) => ({
      status: "error" as const, message: brief(error instanceof Error ? error.message : String(error)),
    }))
    if (heartbeat.status === "error") return fail(heartbeat.message, 502)
    if (heartbeat.status !== "ok" || !heartbeat.supportsAlertsV2) {
      return fail("Run the current watcher setup script to update the Azure runbook, then run it once before updating or pausing alerts.", 409)
    }
    // The alerts are written for the runbook that runs now, not for the one of the last check.
    const check = auditWatchOf(deps, tenantId)?.watcherCheck
    if ((heartbeat.runbookVersion ?? null) !== (check?.runbookVersion ?? null)) {
      saveAuditWatch(deps, tenantId, { watcherCheck: { ...(check ?? { checkedAt: deps.now().toISOString(), lastRunAt: heartbeat.runAt, stale: false, error: null }), runbookVersion: heartbeat.runbookVersion ?? null, supportsAlertsV2: heartbeat.supportsAlertsV2 } }, { actor: null, reason: "Azure watcher runbook version read" })
    }
  }
  const bindings = options.bindings ?? watcherBindings(deps, tenantId, { requireOwnership: options.requireOwnership })
  const { document, skipped, desktopOnlySyslog, needsNewerRunbook } = watcherAlertsDocument(deps, tenantId, { ...options, bindings })
  const json = JSON.stringify(document, null, 2)
  if (json.length > MAX_WATCHER_ALERTS_LENGTH) return fail("The alerts are larger than 500 KB. Shorten their conditions.")
  let written: Awaited<ReturnType<NonNullable<FeatureDeps["watcherAlertsWrite"]>>>
  try {
    written = await deps.watcherAlertsWrite(tenantId, json)
  } catch (error) {
    written = { status: "error", message: brief(error instanceof Error ? error.message : String(error)) }
  }
  if (written.status !== "ok") return fail(written.message, 502)
  const hash = watcherAlertsHash(document)
  const pushedAt = deps.now().toISOString()
  saveWatcherSync(deps, tenantId, { pushedAt, pushedHash: hash, error: null, errorAt: null, bindings, ...(options.paused !== undefined && { paused: options.paused }) }, actor, `Watcher alerts updated: ${document.alerts.length} alert${document.alerts.length === 1 ? "" : "s"}`)
  return { ok: true, hash, pushedAt, alerts: document.alerts.length, skipped, uncovered: uncoveredWatcherEvents(document), desktopOnlySyslog, needsNewerRunbook }
}

/**
 * With automatic updates on, writes the alerts when they differ from what was written last.
 * Skipped while signed out of the tenant: a storage token would prompt for a sign-in in the
 * middle of a save. The next save, or Update watcher, catches up.
 */
export async function syncWatcherAlerts(deps: FeatureDeps, tenantId: string, actor: string | null, licensed: boolean, pauseWhenEmpty = false): Promise<WatcherPushResult | null> {
  const watch = auditWatchOf(deps, tenantId)
  if (!watch?.externalWatcher || watch.watcherAlertsSync?.paused || !deps.actor(tenantId)) return null
  const { document } = watcherAlertsDocument(deps, tenantId)
  const mustPause = pauseWhenEmpty && document.state === "paused"
  if (!mustPause && (!licensed || !watch.watcherAlertsSync?.auto)) return null
  if (watcherAlertsHash(document) === watch.watcherAlertsSync?.pushedHash) return null
  return writeWatcherAlerts(deps, tenantId, actor, { automatic: true })
}

/**
 * The one place change alerts move to the watcher, after the deployment gate has passed.
 * Ownership flips here, in main, together with keeping the watcher updated; a poll still
 * waiting on Graph is overtaken by raising both generations, as a manual flip does.
 */
export function handOverToWatcher(deps: FeatureDeps, tenantId: string, actor: string | null, heartbeat?: { runAt: string | null; alertsHash?: string | null; runbookVersion?: string | null; alertsSource?: string | null; supportsAlertsV2?: boolean }, conditionalAccessEnabled?: boolean): Stored<AuditWatchRecord> {
  const current = auditWatchOf(deps, tenantId)
  const change: AuditWatchChange = {
    externalWatcher: true,
    watcherAlertsSync: { pushedAt: null, pushedHash: null, ...current?.watcherAlertsSync, auto: true, error: null, errorAt: null },
  }
  if (!current?.externalWatcher) {
    change.generation = (current?.generation ?? 0) + 1
    const ca = current?.conditionalAccess ?? defaultConditionalAccessWatch()
    change.conditionalAccess = { ...ca, enabled: conditionalAccessEnabled ?? ca.enabled, generation: (ca.generation ?? 0) + 1 }
  }
  if (current?.externalWatcher && conditionalAccessEnabled !== undefined) change.conditionalAccess = { enabled: conditionalAccessEnabled }
  if (heartbeat) {
    change.watcherCheck = { checkedAt: deps.now().toISOString(), lastRunAt: heartbeat.runAt, stale: false, error: null, alertsHash: heartbeat.alertsHash, runbookVersion: heartbeat.runbookVersion, alertsSource: heartbeat.alertsSource, supportsAlertsV2: heartbeat.supportsAlertsV2 }
  }
  return saveAuditWatch(deps, tenantId, change, { actor, reason: "Verified Azure watcher took over change alerts" })
}

const ticking = new WeakSet<FeatureDeps>()

/** One background pass: retry due outbox entries and poll due audit watches per tenant. */
export async function tick(deps: FeatureDeps, options: NotificationOptions = {}): Promise<void> {
  if (ticking.has(deps)) return
  ticking.add(deps)
  try {
    for (const tenantId of deps.tenants()) {
      if (!(await licensed(deps, tenantId))) continue
      await flushOutbox(deps, tenantId, { ...options, background: true }).catch(() => undefined)
      const watch = auditWatchOf(deps, tenantId)
      if (!watch) continue
      if (watch.externalWatcher) {
        const checkedAt = watch.watcherCheck?.checkedAt
        const due = !checkedAt || deps.now().getTime() - Date.parse(checkedAt) >= WATCHER_CHECK_MINUTES * 60_000
        if (due && deps.actor(tenantId)) await checkWatcher(deps, tenantId, options).catch(() => undefined)
        continue
      }
      const services = enabledServices(watch)
      if (services.length === 0) continue
      if (!canRead(deps, tenantId)) continue
      const interval = Math.max(5, watch.intervalMinutes) * 60_000
      const due = services.some((service) => {
        const lastPollAt = sourceStateOf(watch, service).lastPollAt
        return !lastPollAt || deps.now().getTime() - Date.parse(lastPollAt) >= interval
      })
      if (due) await pollAuditWatch(deps, tenantId, options).catch(() => undefined)
    }
  } finally {
    ticking.delete(deps)
  }
}

const PREVIEW_MAX_PAGES = 10
const PREVIEW_MAX_EVENTS = 2000

export interface AlertPreview {
  days: number
  services: Array<{ service: ChangeService; read: number; changes: number; capped: boolean; error: string | null }>
  /** What the alert would have sent, newest first, at most 25. */
  messages: Array<{ title: string; severity: NotificationEnvelope["severity"]; occurredAt: string; changes: number }>
  total: number
}

/**
 * What one alert would have sent for the changes of the last days: reads the audit logs it
 * listens to, applies the change watching filters and plans the alert, without queueing or
 * sending anything and without moving the watch positions.
 */
export async function previewChangeAlert(deps: FeatureDeps, tenantId: string, alert: AlertMatcher, days = 7): Promise<AlertPreview> {
  const tenant = tenantId.toLowerCase()
  const watch = auditWatchOf(deps, tenant) ?? { ...defaultAuditWatch(), id: "", tenantId: tenant, createdAt: "", updatedAt: "", history: [] }
  const profile = deps.tenant(tenant)
  const since = new Date(deps.now().getTime() - days * 24 * 3_600_000).toISOString()
  const services = (["intune", "conditionalAccess"] as ChangeService[]).filter((service) => (service === "intune" ? alert.eventTypes.includes("intune.change") || alert.eventTypes.includes(MASS_CHANGE_EVENT) : alert.eventTypes.includes("entra.change")))
  const result: AlertPreview = { days, services: [], messages: [], total: 0 }
  const envelopes: NotificationEnvelope[] = []
  const graph = services.length ? await deps.graph(tenant) : null
  for (const service of services) {
    const source = SOURCES[service]
    const collected: AuditChange[] = []
    // Watching plans each check on its own, so the week is planned in check sized batches: one summary per
    // batch, or each change on its own up to the limit of one check. A check takes a limited number of
    // changes, counted as watching counts them: each audit event once, only if it is a change, before any filter.
    const windowMs = Math.max(5, watch.intervalMinutes) * 60_000
    const inWindow = new Map<number, number>()
    const batchOf = new Map<AuditChange, string>()
    const seen = new Set<string>()
    let read = 0
    let pages = 0
    let path: string | null = source.freshPath(since)
    let error: string | null = null
    try {
      while (path && pages < PREVIEW_MAX_PAGES && read < PREVIEW_MAX_EVENTS) {
        pages++
        const response: { status: number; body: GraphItem } = await graph!("GET", path)
        if (response.status === 403) throw new Error(source.denied)
        if (response.status !== 200) throw new Error(graphError(response.body, response.status))
        for (const raw of Array.isArray(response.body.value) ? (response.body.value as Array<Record<string, unknown>>) : []) {
          read++
          const change = source.map(raw)
          if (!change || seen.has(change.auditId)) continue
          seen.add(change.auditId)
          const window = Math.floor(Date.parse(change.at) / windowMs)
          const before = inWindow.get(window) ?? 0
          inWindow.set(window, before + 1)
          collected.push(change)
          batchOf.set(change, `${window}:${Math.floor(before / MAX_AUDIT_EVENTS_PER_POLL)}`)
        }
        path = nextPath(response.body)
      }
    } catch (failure) {
      error = brief(failure instanceof Error ? failure.message : String(failure))
    }
    const filtered = filterAuditChanges(collected, { categories: service === "intune" ? watch.categories : [], ownAppId: profile?.clientId ?? null, ignoreOwnChanges: watch.ignoreOwnChanges })
    filtered.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    result.services.push({ service, read, changes: filtered.length, capped: Boolean(path), error })
    const batches = new Map<string, AuditChange[]>()
    for (const change of filtered) {
      const key = batchOf.get(change)!
      const batch = batches.get(key)
      if (batch) batch.push(change)
      else batches.set(key, [change])
    }
    for (const changes of batches.values()) {
      for (const planned of planChangeAlerts(service, changes, [{ ...alert, enabled: true }], { tenantId: tenant, tenantName: profile?.name ?? null, includeActor: false, source: "desktop" })) envelopes.push(planned.envelope)
    }
  }
  envelopes.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0))
  result.total = envelopes.length
  result.messages = envelopes.slice(0, 25).map((envelope) => ({ title: envelope.title, severity: envelope.severity, occurredAt: envelope.occurredAt, changes: envelope.items.length + envelope.moreCount }))
  return result
}

/** Sends a failed delivery again: back to pending with fresh attempts, then flushed. */
export async function retryDelivery(deps: FeatureDeps, tenantId: string, outboxId: string, actor: string | null): Promise<Stored<OutboxRecord> | null> {
  const tenant = tenantId.toLowerCase()
  const entry = visibleOutbox(deps, tenant).find((candidate) => candidate.id === outboxId)
  if (!entry || entry.state !== "failed") return null
  const syslog = channelsOf(deps, tenant).find((channel) => channel.id === entry.channelId)?.kind === "syslog"
  deps.records.batch(() => {
    makeSyslogRoom(deps, tenant, outboxOf(deps, tenant), syslog ? 1 : 0)
    deps.records.update<OutboxRecord>(DOMAINS.notificationOutbox, tenant, entry.id, (value) => ({ ...value, state: "pending", attempts: 0, nextAttemptAt: deps.now().toISOString(), lastError: null }), { actor, reason: `Retry of ${entry.envelope.type} to ${entry.channelTitle}` })
  })
  // Only this delivery's own queue is waited for. One that was already running did not know this entry yet.
  // A long backlog goes on without the person who pressed Retry; the delivery then still says it is queued.
  const queue = `${tenant}:${syslog ? entry.channelId : ""}`
  const deadline = AbortSignal.timeout(RETRY_WAIT_MS)
  for (let pass = 0; pass < 2; pass++) {
    const busy = flushing.get(deps)?.has(queue)
    await flushOutbox(deps, tenant, { background: true, onlyQueue: queue })
    const run = flushing.get(deps)?.get(queue)
    if (run) await untilAborted(run.catch(() => undefined), deadline)
    if (!busy || deadline.aborted) break
  }
  return outboxOf(deps, tenant).find((candidate) => candidate.id === outboxId) ?? null
}

export interface CopyRulesResult {
  tenantId: string
  created: string[]
  /** Alerts the target already has under the same name; left as they are. */
  skipped: string[]
  /** Created turned off: the target has no enabled channel of the kinds the alert sends to. */
  withoutChannels: string[]
  /** Not copied: the target already has the most alerts a tenant can have. */
  full: string[]
}

/**
 * Copies alerts to other tenants. Each copy sends to the target's enabled channels of the
 * kinds the original sends to (Teams to Teams, email to email), since channels are per tenant.
 * An alert the target already has by name is skipped; one without a matching channel is
 * created turned off, so its choices are kept for when a channel is added.
 */
export function copyRulesToTenants(deps: FeatureDeps, sourceTenantId: string, ruleIds: string[], targetTenantIds: string[], actor: string | null, summarize: (rule: RuleRecord) => string): CopyRulesResult[] {
  const source = sourceTenantId.toLowerCase()
  const sourceChannels = channelsOf(deps, source)
  const rules = rulesOf(deps, source).filter((rule) => ruleIds.includes(rule.id))
  return targetTenantIds.map((target) => {
    const result: CopyRulesResult = { tenantId: target, created: [], skipped: [], withoutChannels: [], full: [] }
    const targetChannels = channelsOf(deps, target).filter((channel) => channel.enabled)
    const existing = new Set(rulesOf(deps, target).map((rule) => rule.title.toLowerCase()))
    let count = existing.size
    for (const rule of rules) {
      if (existing.has(rule.title.toLowerCase())) { result.skipped.push(rule.title); continue }
      if (count >= MAX_RULES) { result.full.push(rule.title); continue }
      const kinds = new Set(sourceChannels.filter((channel) => rule.channelIds.includes(channel.id)).map((channel) => channel.kind))
      const channelIds = targetChannels.filter((channel) => kinds.has(channel.kind)).map((channel) => channel.id)
      const enabled = rule.enabled && channelIds.length > 0
      const { id: _id, tenantId: _tenant, createdAt: _created, updatedAt: _updated, history: _history, ...value } = rule
      const copy: RuleRecord = { ...value, channelIds, enabled, status: enabled ? "enabled" : "disabled" }
      copy.summary = summarize(copy)
      deps.records.create<RuleRecord>(DOMAINS.notificationRules, target, copy, { actor, reason: `Alert copied from ${deps.tenant(source)?.name ?? "another tenant"}` })
      existing.add(rule.title.toLowerCase())
      count++
      result.created.push(rule.title)
      if (channelIds.length === 0) result.withoutChannels.push(rule.title)
    }
    return result
  })
}
