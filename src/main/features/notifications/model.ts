import type { ChannelKind } from "../../../shared/notifications/actors"
import type { CardLayout } from "../../../shared/notifications/layout"
import type { AlertConditions, AlertDelivery, WatcherAlertsState, WatcherBindings } from "../../../shared/notifications/alerts"
import type { MassChangeThresholds } from "../../../shared/notifications/mass-change"
import type { ExistingWatcher, WatcherDeployAck, WatcherDeployCapabilities, WatcherDeployMode, WatcherDeployPlan, WatcherDeployState, WatcherDeployStep, WatcherDeployStepId, WatcherFinding, WatcherGraphRoleStatus } from "../../../shared/notifications/watcher-deploy"
import { NOTIFICATION_EVENT_TYPES, type NotificationEnvelope, type NotificationEventType, type NotificationSeverity } from "../../../shared/notifications/envelope"
import type { WebhookFormat } from "../../../shared/notifications/formats"
import type { WebhookPreset } from "../../../shared/notifications/webhook-presets"
import type { SyslogSettings } from "../../../shared/notifications/syslog"

/** Stored notification records. Secret values live only in these records and never reach the renderer. */

export type { ChannelKind } from "../../../shared/notifications/actors"

export type EmailRecipient =
  | { type: "address"; address: string }
  | { type: "group"; groupId: string; displayName?: string | null }

export interface DeliveryResult {
  at: string
  ok: boolean
  attempts: number
  status: number | null
  error: string | null
  test: boolean
  /** The failure will not go away by itself (a certificate or address problem), so the outbox does not retry it. */
  permanent?: boolean
  /** Syslog only: the message of this attempt, kept on the outbox record and never in the channel's delivery log. */
  syslogSent?: SyslogSent
}

/** The syslog message as it went on the wire (without the octet count), so the Deliveries view shows what was sent. */
export interface SyslogSent {
  message: string
  bytes: number
  /** Whether the message names who made a change. */
  actor?: boolean
}

export interface ChannelRecord {
  kind: ChannelKind
  /** Missing on channels created before per-channel preferences. */
  includeActor?: boolean
  title: string
  status: "enabled" | "disabled"
  summary: string
  enabled: boolean
  /** Webhook or Teams Workflows URL. Write only from the renderer; views expose the host only. */
  url: string | null
  /** Optional static secret header name for generic webhooks. */
  headerName: string | null
  /** HMAC key when signing is on, otherwise the static header value. */
  headerValue: string | null
  signRequests: boolean
  /**
   * Webhook body format. Missing on channels saved before formats existed, which read as
   * envelope-v1 and send the same bytes as before (see channelFormat).
   */
  format?: WebhookFormat
  /** Webhook preset that filled in the header and format. Missing reads as generic. */
  preset?: WebhookPreset
  recipients: EmailRecipient[]
  /** Syslog over TLS collector settings; null or missing for other kinds. */
  syslog?: SyslogSettings | null
  lastDelivery: DeliveryResult | null
  deliveries: DeliveryResult[]
}

/**
 * How a webhook delivery was built and where it went, kept so the Deliveries view shows that
 * request even after the channel changed. Never holds a secret or the path of the address.
 */
export interface SentAs {
  format: WebhookFormat
  preset: WebhookPreset
  deviceVersion: string
  /** Host and port. */
  host: string | null
  /** The header that carried the secret, or null when none did. */
  headerName: string | null
  signed: boolean
  /** Whether the names of the people behind changes were sent. */
  actor: boolean
}

export interface RuleRecord {
  title: string
  status: "enabled" | "disabled"
  summary: string
  enabled: boolean
  eventTypes: NotificationEventType[]
  minSeverity: NotificationSeverity
  channelIds: string[]
  /** Kept for records written before alerts had delivery; delivery below decides. */
  mode: "immediate" | "digest"
  /**
   * For change events only: which changes the alert sends. Missing or null sends every change,
   * like rules did before conditions existed.
   */
  conditions?: AlertConditions | null
  massChange?: MassChangeThresholds | null
  /** For change events only: one summary per check (the default) or one alert per change. */
  delivery?: AlertDelivery
}

export type OutboxState = "pending" | "sent" | "failed"

/**
 * One delivery intent per channel and event. Persisted before the send is attempted and
 * marked sent only after the destination acknowledged, so delivery is at least once:
 * a crash between send and mark can repeat one delivery, and receivers can dedupe on
 * the envelope eventId, also sent as a header on webhooks.
 */
export interface OutboxRecord {
  origin?: "personal" | "history"
  historyView?: string
  channelId: string
  channelTitle: string
  eventId: string
  envelope: NotificationEnvelope
  state: OutboxState
  attempts: number
  nextAttemptAt: string
  lastError: string | null
  lastStatus: number | null
  sentAt: string | null
  /** Webhooks only: the request of the last attempt. */
  sentAs?: SentAs
  /** Set for a syslog channel, also after the channel is gone: these have a limit and a history of their own. */
  syslog?: true
  /** Syslog only: the message of the last attempt. */
  syslogSent?: SyslogSent
}

/** Conditional Access change watching: its own position in the Entra audit log. */
export interface ConditionalAccessWatch {
  enabled: boolean
  /** Raised each time watching is turned on; a poll that started earlier discards its result. */
  generation?: number
  watermark: string | null
  recent: Array<{ id: string; at: string }>
  continuation: string | null
  lastPollAt: string | null
  lastError: string | null
}

/** The tenant's Teams card layout, one record per tenant. */
export interface CardLayoutRecord {
  title: string
  status: "enabled" | "disabled"
  summary: string
  layout: CardLayout
}

export interface AuditWatchRecord {
  title: string
  status: "enabled" | "disabled"
  summary: string
  enabled: boolean
  intervalMinutes: number
  categories: string[]
  ignoreOwnChanges: boolean
  /** Stored tenant preference for legacy channels and Azure watcher setup. */
  includeActor?: boolean
  /** Set when an Azure watcher owns change alerts for this tenant; desktop polling then stands down. */
  externalWatcher: boolean
  watermark: string | null
  /**
   * Audit events already ingested, with their timestamps. Pruned relative to the
   * watermark minus the overlap window, so dedupe always covers the full overlap
   * instead of evicting by count and resurrecting old events as new.
   */
  recent: Array<{ id: string; at: string }>
  /** Next page to resume when a poll stopped on its page or volume cap mid-window. */
  continuation: string | null
  lastPollAt: string | null
  lastError: string | null
  /** Raised each time Intune watching is turned on; a poll that started earlier discards its result. */
  generation?: number
  /** Settings above (interval, own changes, actor, external watcher) apply to both services. */
  conditionalAccess?: ConditionalAccessWatch
  /** Last heartbeat check of the Azure watcher, made while externalWatcher is on. */
  watcherCheck?: { checkedAt: string; lastRunAt: string | null; stale: boolean; error: string | null; alertsHash?: string | null; runbookVersion?: string | null; alertsSource?: string | null; alertsState?: WatcherAlertsState | null; supportsAlertsV2?: boolean; lastError?: string | null }
  /** The alerts this computer last wrote to the Azure watcher's alerts.json, and whether it does so on every change. */
  watcherAlertsSync?: WatcherAlertsSync
}

export interface WatcherAlertsSync {
  /** Keep a manual pause in effect across automatic saves. */
  paused?: boolean
  /** Channel IDs associated with the single Azure destination of each kind. */
  bindings?: WatcherBindings
  /** Write the alerts again whenever an alert or channel changes. */
  auto: boolean
  pushedAt: string | null
  /** watcherAlertsHash of what was written; the heartbeat reports the same value once the watcher runs them. */
  pushedHash: string | null
  /** Why the last write failed, until one succeeds. */
  error: string | null
  errorAt: string | null
}

/**
 * One in-app watcher deployment or hand-over. The plan and step state are kept so a setup
 * interrupted by a restart, a sign-in or a Global Administrator boundary resumes where it
 * stopped. No secret is ever stored here: a copied destination is read from its channel
 * record at the moment of the ARM call, and only its id and a non-secret fingerprint remain.
 */
export interface WatcherDeployRecord {
  title: string
  status: WatcherDeployState
  summary: string
  mode: WatcherDeployMode
  state: WatcherDeployState
  phase: WatcherDeployStepId
  /** Incremented on every engine save, so concurrent continuations can tell their writes apart. */
  revision: number
  plan: WatcherDeployPlan
  planHash: string
  ack: WatcherDeployAck
  findings: WatcherFinding[]
  capabilities: WatcherDeployCapabilities
  existing: ExistingWatcher
  steps: WatcherDeployStep[]
  graphRoles: string[]
  graphRoleStatus: WatcherGraphRoleStatus
  missingGraphRoles: string[]
  rolesVerifiedAt: string | null
  grantAttemptedAt: string | null
  deploymentName: string | null
  deploymentState: string | null
  deploymentSubmittedAt: string | null
  cancelRequestedAt: string | null
  copiedChannels: Array<{ channelId: string; kind: "teams" | "webhook"; fingerprint?: string; updatedAt?: string }>
  principalId: string | null
  alertsHash: string | null
  alertsWrittenAt: string | null
  automationJobId: string | null
  jobSubmittedAt: string | null
  jobStatus: string | null
  heartbeatRunAt: string | null
  blockedReason: string | null
  error: string | null
  nextAttemptAt: string | null
  pendingHandover: boolean
  startedAt: string
}

/** The first runbook version that reads alerts.json, so alerts update without a setup rerun. */
export const WATCHER_ALERTS_FILE_RUNBOOK = "1.2.0"
/** The largest alerts.json written, as the setup script allows for its alerts file. */
export const MAX_WATCHER_ALERTS_LENGTH = 500_000

/** The Azure watcher counts as stale when its heartbeat is older than this. Setup schedules it hourly by default, or every 15 to 30 minutes. */
export { WATCHER_STALE_HOURS } from "../../../shared/notifications/alerts"
/** How often the desktop reads the watcher heartbeat. */
export const WATCHER_CHECK_MINUTES = 30

export const MAX_CHANNELS = 10
export const MAX_RULES = 25
export const MAX_DELIVERY_LOG = 20
export const MAX_OUTBOX_KEPT = 300
export const MAX_RECENT_AUDIT_IDS = 25000
export const MAX_RECIPIENTS = 200

export const SEVERITIES: NotificationSeverity[] = ["info", "warning", "critical"]

export function isSeverity(value: unknown): value is NotificationSeverity {
  return typeof value === "string" && (SEVERITIES as string[]).includes(value)
}

export function isEventType(value: unknown): value is NotificationEventType {
  return typeof value === "string" && (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(value)
}

export function isChannelKind(value: unknown): value is ChannelKind {
  return value === "local" || value === "webhook" || value === "teams" || value === "email" || value === "syslog"
}

const EMAIL_LOCAL = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/
const EMAIL_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

/** Practical address check: dotted local parts and multi label domains are normal mail. */
export function isValidEmailAddress(address: string): boolean {
  if (address.length === 0 || address.length > 320) return false
  const at = address.split("@")
  if (at.length !== 2) return false
  const [local, domain] = at as [string, string]
  if (local.length === 0 || local.length > 64 || !EMAIL_LOCAL.test(local)) return false
  const labels = domain.split(".")
  if (labels.length < 2 || labels.some((label) => !EMAIL_DOMAIN_LABEL.test(label))) return false
  return /^[A-Za-z]{2,}$/.test(labels[labels.length - 1]!)
}
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Parses and bounds the recipient list of an email channel. Returns an error message or the list. */
export function parseRecipients(value: unknown): { ok: true; recipients: EmailRecipient[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, error: "Add at least one email recipient." }
  if (value.length > 50) return { ok: false, error: "Too many recipient entries. Use a distribution list address instead." }
  const recipients: EmailRecipient[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return { ok: false, error: "A recipient entry is invalid." }
    const record = entry as Record<string, unknown>
    if (record.type === "address") {
      const address = typeof record.address === "string" ? record.address.trim() : ""
      if (!isValidEmailAddress(address)) return { ok: false, error: `"${address.slice(0, 60)}" is not a valid email address.` }
      recipients.push({ type: "address", address })
    } else if (record.type === "group") {
      const groupId = typeof record.groupId === "string" ? record.groupId.trim() : ""
      if (!GUID.test(groupId)) return { ok: false, error: "A group recipient needs the Entra group object ID (a GUID)." }
      const displayName = typeof record.displayName === "string" && record.displayName.trim() ? record.displayName.trim().slice(0, 200) : null
      recipients.push({ type: "group", groupId: groupId.toLowerCase(), displayName })
    } else {
      return { ok: false, error: "A recipient entry is invalid." }
    }
  }
  return { ok: true, recipients }
}

export function urlHost(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname
  } catch {
    return null
  }
}
