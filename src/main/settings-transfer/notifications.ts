import { parseConditions, parseDelivery } from "../../shared/notifications/alerts"
import { MASS_CHANGE_EVENT, parseMassChange } from "../../shared/notifications/mass-change"
import { canonicalJson, type NotificationSeverity } from "../../shared/notifications/envelope"
import { DEFAULT_CARD_LAYOUT, isDefaultLayout, parseCardLayout, styleIssues } from "../../shared/notifications/layout"
import type { FeatureDeps } from "../features/deps"
import { DOMAINS } from "../features/domains"
import { ruleSummary } from "../features/notifications"
import { isEventType, MAX_RULES, type CardLayoutRecord, type ChannelKind, type RuleRecord } from "../features/notifications/model"
import { auditWatchOf, cardLayoutOf, channelsOf, defaultAuditWatch, layoutOf, rulesOf, saveAuditWatch } from "../features/notifications/service"

const KINDS: readonly ChannelKind[] = ["local", "webhook", "teams", "email", "syslog"]
const SEVERITIES: readonly NotificationSeverity[] = ["info", "warning", "critical"]

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function ruleFields(rule: RuleRecord) {
  const massChange = rule.eventTypes.includes(MASS_CHANGE_EVENT) ? parseMassChange(rule.massChange) : null
  return {
    ...(massChange && { massChange }),
    title: rule.title, enabled: rule.enabled, eventTypes: rule.eventTypes, minSeverity: rule.minSeverity,
    mode: rule.mode, conditions: parseConditions(rule.conditions), delivery: parseDelivery(rule.delivery),
  }
}

function watchFields(watch: ReturnType<typeof defaultAuditWatch>) {
  return {
    enabled: watch.enabled, intervalMinutes: watch.intervalMinutes, categories: watch.categories,
    ignoreOwnChanges: watch.ignoreOwnChanges, ...(watch.includeActor !== undefined && { includeActor: watch.includeActor }),
    conditionalAccessEnabled: watch.conditionalAccess?.enabled ?? false,
  }
}

export function exportNotifications(deps: FeatureDeps, tenantId: string) {
  const channels = new Map(channelsOf(deps, tenantId).map(({ id, kind, title }) => [id, { kind, title }]))
  const rules = rulesOf(deps, tenantId).map((rule) => ({
    ...ruleFields(rule),
    channels: rule.channelIds.flatMap((id) => {
      const channel = channels.get(id)
      return channel ? [channel] : []
    }),
  }))
  const watch = auditWatchOf(deps, tenantId)
  const layout = cardLayoutOf(deps, tenantId)
  if (!rules.length && !watch && !layout) return undefined
  return { rules, ...(watch && { watch: watchFields(watch) }), ...(layout && { teamsCardLayout: layoutOf(deps, tenantId) }) }
}

/** Hosted documents describe the whole notification configuration, using local destinations by name. */
export function exportHostedNotifications(deps: FeatureDeps, tenantId: string) {
  const saved = exportNotifications(deps, tenantId)
  return {
    rules: saved?.rules ?? [],
    watch: saved?.watch ?? watchFields(defaultAuditWatch()),
    teamsCardLayout: saved?.teamsCardLayout ?? DEFAULT_CARD_LAYOUT,
  }
}

interface NotificationImportItem {
  id: string
  label: string
  current: string
  next: string
  same: boolean
  state?: unknown
  note?: string
  apply?: () => void
}

export function notificationImportItems(deps: FeatureDeps, tenantId: string, value: unknown, hosted = false): NotificationImportItem[] {
  const config = object(value)
  const invalid = (id: string, label: string) => ({ id, label, current: "", next: "Not valid", same: false })
  if (!config) return [invalid("notifications", "Alerts and change watching")]
  const result: NotificationImportItem[] = []
  const actor = deps.actor(tenantId)?.name ?? null
  const meta = { actor, reason: hosted ? "Applied shared tenant settings" : "Imported from a settings file" }
  if (config.rules !== undefined) {
    const channels = channelsOf(deps, tenantId)
    const rules = rulesOf(deps, tenantId)
    if (!Array.isArray(config.rules) || config.rules.length > MAX_RULES) result.push(invalid("notification-rules", "Alert rules"))
    else {
      const first = result.length
      const nextRules: RuleRecord[] = []
      const identity = (entry: RuleRecord) => canonicalJson({ ...ruleFields(entry), channelIds: [...entry.channelIds].sort() })
      config.rules.forEach((value: unknown, index: number) => {
        const id = `notification-rule:${index}`
        const rule = object(value)
        const title = typeof rule?.title === "string" ? rule.title.trim() : ""
        if (!rule || !title || title.length > 120 || typeof rule.enabled !== "boolean" ||
            !Array.isArray(rule.eventTypes) || !rule.eventTypes.length || !rule.eventTypes.every(isEventType) ||
            !SEVERITIES.includes(rule.minSeverity as NotificationSeverity) ||
            // Without its thresholds this alert would never fire.
            (rule.eventTypes.includes(MASS_CHANGE_EVENT) && !parseMassChange(rule.massChange)) ||
            !Array.isArray(rule.channels) || rule.channels.length > 100) {
          result.push(invalid(id, "Alert rule"))
          return
        }
        const channelIds: string[] = []
        const missing: string[] = []
        for (const reference of rule.channels) {
          const channel = object(reference)
          if (!channel || !KINDS.includes(channel.kind as ChannelKind) || typeof channel.title !== "string" || !channel.title.trim() || channel.title.length > 120) {
            result.push(invalid(id, title))
            return
          }
          const matches = channels.filter((entry) => entry.kind === channel.kind && entry.title === channel.title)
          if (matches.length === 1) channelIds.push(matches[0]!.id)
          else missing.push(`${channel.title} (${channel.kind})`)
        }
        const enabled = rule.enabled && channelIds.length > 0
        const massChange = rule.eventTypes.includes(MASS_CHANGE_EVENT) ? parseMassChange(rule.massChange) : null
        const next: RuleRecord = {
          ...(massChange && { massChange }),
          title, enabled, eventTypes: [...new Set(rule.eventTypes)], minSeverity: rule.minSeverity as NotificationSeverity,
          channelIds: [...new Set(channelIds)], mode: rule.mode === "digest" ? "digest" : "immediate",
          conditions: parseConditions(rule.conditions), delivery: parseDelivery(rule.delivery), status: enabled ? "enabled" : "disabled", summary: "",
        }
        next.summary = ruleSummary(next)
        if (hosted) {
          nextRules.push(next)
          return
        }
        const same = rules.some((entry) => identity(entry) === identity(next))
        const note = [
          missing.length ? `Dropped channel references without a unique match: ${missing.join(", ")}.` : "",
          channelIds.length === 0 ? "Imported disabled because it has no matching channel." : "",
        ].filter(Boolean).join(" ")
        result.push({
          id, label: `Alert: ${title}`, current: same ? "Already saved" : "New alert", next: enabled ? "Enabled" : "Disabled",
          same, state: [next, missing], ...(note && { note }),
          apply: () => {
            const saved = rulesOf(deps, tenantId)
            if (saved.some((entry) => identity(entry) === identity(next))) return
            if (saved.length >= MAX_RULES) throw new Error("Remove an alert before importing another.")
            deps.records.create<RuleRecord>(DOMAINS.notificationRules, tenantId, next, meta)
          },
        })
      })
      if (hosted && result.length === first) {
        const used = new Set<string>()
        const changes = nextRules.map((next) => {
          const unused = rules.filter((rule) => !used.has(rule.id))
          const exact = unused.find((rule) => identity(rule) === identity(next))
          const titles = unused.filter((rule) => rule.title === next.title)
          const match = exact ?? (titles.length === 1 ? titles[0] : undefined)
          if (match) used.add(match.id)
          return { next, match, same: !!exact }
        })
        const removed = rules.filter((rule) => !used.has(rule.id))
        result.push({
          id: "notification-rules", label: "Alert rules", current: String(rules.length), next: String(nextRules.length),
          same: removed.length === 0 && changes.every((change) => change.same),
          apply: () => deps.records.batch(() => {
            for (const rule of removed) deps.records.remove(DOMAINS.notificationRules, tenantId, rule.id)
            for (const { next, match, same } of changes) {
              if (same) continue
              if (match) deps.records.update<RuleRecord>(DOMAINS.notificationRules, tenantId, match.id, () => next, meta)
              else deps.records.create<RuleRecord>(DOMAINS.notificationRules, tenantId, next, meta)
            }
          }),
        })
      }
    }
  }
  if (config.watch !== undefined) {
    const id = "notification-watch"
    const label = "Change watching"
    const watch = object(config.watch)
    if (!watch || typeof watch.enabled !== "boolean" || typeof watch.ignoreOwnChanges !== "boolean" ||
        typeof watch.conditionalAccessEnabled !== "boolean" || (watch.includeActor !== undefined && typeof watch.includeActor !== "boolean") ||
        typeof watch.intervalMinutes !== "number" || !Number.isInteger(watch.intervalMinutes) || watch.intervalMinutes < 5 || watch.intervalMinutes > 1440 ||
        !Array.isArray(watch.categories) || watch.categories.length > 50 || !watch.categories.every((entry) => typeof entry === "string" && entry.length <= 120)) {
      result.push(invalid(id, label))
    } else {
      const current = auditWatchOf(deps, tenantId) ?? defaultAuditWatch()
      const next = {
        enabled: watch.enabled, intervalMinutes: watch.intervalMinutes, categories: (watch.categories as string[]).map((entry) => entry.trim()).filter(Boolean),
        ignoreOwnChanges: watch.ignoreOwnChanges, includeActor: watch.includeActor as boolean | undefined, conditionalAccessEnabled: watch.conditionalAccessEnabled,
      }
      const describe = (entry: typeof next) => `Intune ${entry.enabled ? "on" : "off"}, Conditional Access ${entry.conditionalAccessEnabled ? "on" : "off"}, every ${entry.intervalMinutes} min`
      const before = { ...watchFields(current), includeActor: current.includeActor }
      result.push({
        id, label, current: describe(before), next: describe(next), same: canonicalJson(before) === canonicalJson(next), state: before,
        apply: () => {
          const { conditionalAccessEnabled, ...settings } = next
          const startedAt = deps.now().toISOString()
          const ca = current.conditionalAccess
          saveAuditWatch(deps, tenantId, {
            ...settings,
            ...(settings.enabled && !current.enabled && { watermark: startedAt, continuation: null, lastPollAt: null, generation: (current.generation ?? 0) + 1 }),
            conditionalAccess: {
              enabled: conditionalAccessEnabled,
              ...(conditionalAccessEnabled && !ca?.enabled && { watermark: startedAt, continuation: null, lastPollAt: null, generation: (ca?.generation ?? 0) + 1 }),
            },
          }, meta)
        },
      })
    }
  }
  if (config.teamsCardLayout !== undefined) {
    const id = "notification-card-layout"
    const label = "Teams card layout"
    const raw = object(config.teamsCardLayout)
    const layout = parseCardLayout(raw)
    if (raw?.version !== 1 || !object(raw.base) || !object(raw.overrides) ||
        [layout.base, ...Object.values(layout.overrides)].some((style) => styleIssues(style).length)) {
      result.push(invalid(id, label))
    } else {
      const current = layoutOf(deps, tenantId)
      const describe = (value: typeof layout) => isDefaultLayout(value) ? "Default" : "Custom layout"
      result.push({
        id, label, current: describe(current), next: describe(layout), same: canonicalJson(current) === canonicalJson(layout), state: current,
        apply: () => {
          const entry = cardLayoutOf(deps, tenantId)
          const value: CardLayoutRecord = { title: label, layout, status: "enabled", summary: describe(layout) }
          if (entry) deps.records.update<CardLayoutRecord>(DOMAINS.notificationCardLayout, tenantId, entry.id, () => value, meta)
          else deps.records.create<CardLayoutRecord>(DOMAINS.notificationCardLayout, tenantId, value, meta)
        },
      })
    }
  }
  return result
}
