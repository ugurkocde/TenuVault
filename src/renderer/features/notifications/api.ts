import { type UiKey, uiKnown, uiLanguage, uiLocale, uiSource, uiText } from "@desktop/lib/i18n"
import type { Tenant } from "~/contexts/TenantContext"
import { toast } from "../../lib/toast"
import { featureCall } from "../../lib/feature-api"
import type { NotificationEnvelope, NotificationEventType, NotificationSeverity } from "../../../shared/notifications/envelope"
import type { CardLayout } from "../../../shared/notifications/layout"
import type { ChannelKind } from "../../../shared/notifications/actors"
import type { WebhookFormat } from "../../../shared/notifications/formats"
import type { WebhookPreset } from "../../../shared/notifications/webhook-presets"
import type { MassChangeThresholds } from "../../../shared/notifications/mass-change"
import type { AlertConditions, AlertDelivery, WatcherAlerts } from "../../../shared/notifications/alerts"
import type { WatcherDeployAck, WatcherDeployPlanInput, WatcherDeployView, WatcherPreflight } from "../../../shared/notifications/watcher-deploy"
import type { PublicSyslogSettings, SyslogFormat } from "../../../shared/notifications/syslog"

export type { WatcherDeployAck, WatcherDeployPlanInput, WatcherDeployView, WatcherPreflight }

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
}

/** A channel as the renderer may see it: host only, never the URL path or a secret value. */
export interface PublicChannel {
  id: string
  kind: ChannelKind
  /** Effective visibility, including any inherited tenant preference. */
  includeActor?: boolean
  title: string
  enabled: boolean
  urlHost: string | null
  headerName: string | null
  hasSecret: boolean
  signRequests: boolean
  /** Webhooks only: body format and preset. Missing reads as Standard JSON, generic. */
  format?: WebhookFormat
  preset?: WebhookPreset
  recipients: EmailRecipient[]
  /** Syslog over TLS settings; the CA certificates show as subjects only, never as PEM. */
  syslog?: PublicSyslogSettings | null
  lastDelivery: DeliveryResult | null
}

/** A webhook delivery as built: the exact body, secrets and the address path hidden. */
export interface WebhookRequestView {
  method: string
  url: string | null
  format: WebhookFormat
  preset: WebhookPreset
  contentType: string
  headers: Array<{ name: string; value: string }>
  body: string
  /** True for a delivery from before formats were recorded: built with the channel's settings now. */
  rebuilt?: boolean
  /** True when no attempt was made yet: this is what the channel would send now. */
  queued?: boolean
  /** True when the names that were sent are left out, because the channel may not show them any more. */
  redacted?: boolean
}

export interface NotificationRule {
  id: string
  title: string
  enabled: boolean
  eventTypes: NotificationEventType[]
  minSeverity: NotificationSeverity
  channelIds: string[]
  mode: "immediate" | "digest"
  conditions: AlertConditions | null
  massChange?: MassChangeThresholds | null
  delivery: AlertDelivery
  summary?: string
}

export interface ConditionalAccessWatchView {
  enabled: boolean
  watermark: string | null
  lastPollAt: string | null
  lastError: string | null
}

export interface AuditWatch {
  conditionalAccess: ConditionalAccessWatchView
  watcherCheck?: { checkedAt: string; lastRunAt: string | null; stale: boolean; error: string | null; alertsHash?: string | null; runbookVersion?: string | null; alertsSource?: string | null; alertsState?: "active" | "paused" | null }
  enabled: boolean
  intervalMinutes: number
  categories: string[]
  ignoreOwnChanges: boolean
  includeActor: boolean
  externalWatcher: boolean
  lastPollAt: string | null
  lastError: string | null
  watermark: string | null
}

export interface DeliveryView {
  id: string
  eventType: string
  title: string
  channelTitle: string
  state: "pending" | "sent" | "failed"
  attempts: number
  lastError: string | null
  at: string
}

/** Whether the Azure watcher runs the alerts on the page, and what this computer last wrote to it. */
export interface WatcherAlertsStatus {
  current: string
  /** The alerts hash in the watcher's last heartbeat; null before it reported one. */
  reported: string | null
  /** Where the watcher read its alerts: "storage" (alerts.json), "setup" (the older variable) or "none". */
  source: string | null
  runbookVersion: string | null
  /** Whether the watcher's runbook reads alerts.json; null while unknown. */
  readsAlertsFile: boolean | null
  supportsAlertsV2?: boolean | null
  paused?: boolean
  reportedState?: "active" | "paused" | null
  lastError?: string | null
  supportsMassChange?: boolean | null
  auto: boolean
  pushedAt: string | null
  pushedHash: string | null
  error: string | null
  errorAt: string | null
}

export interface NotificationsStatus {
  channels: PublicChannel[]
  rules: NotificationRule[]
  auditWatch: AuditWatch | null
  deliveries: DeliveryView[]
  /** Applies to the entire queue, even though only recent deliveries are listed. */
  deliveryQueueFull?: boolean
  licensed: boolean
  runtimeNote: string
  /** Why syslog channels only send while this computer runs TenuVault. */
  syslogNote?: string
  /** The hash of the alerts the Azure watcher would get now, and the one its heartbeat reported (null: unknown). */
  watcherAlerts?: WatcherAlertsStatus
  /** The newest in-app Azure watcher setup, so an interrupted one can be continued. */
  watcherDeploy?: WatcherDeployView | null
  /** Whether this computer is signed in to the tenant, which desktop change watching needs. */
  signedIn?: boolean
}

export interface AlertSuggestions {
  policies: Array<{ name: string; type: string; service: "intune" | "conditionalAccess" }>
  settings: string[]
  backup: { id: string; at: string | null } | null
  error: string | null
}

export interface AlertPreview {
  days: number
  services: Array<{ service: "intune" | "conditionalAccess"; read: number; changes: number; capped: boolean; error: string | null }>
  messages: Array<{ title: string; severity: NotificationSeverity; occurredAt: string; changes: number }>
  total: number
}

export interface DeliveryDetail {
  id: string
  state: "pending" | "sent" | "failed"
  attempts: number
  lastError: string | null
  sentAt: string | null
  channelTitle: string
  channelKind: ChannelKind | null
  envelope: NotificationEnvelope
  request?: WebhookRequestView | null
  /** Syslog channels: the RFC 5424 message as sent, built again from the stored event. */
  syslogLine?: string
  syslogBytes?: number
  /** True when no attempt was made yet, so the message is built from the channel as it is now. */
  syslogRebuilt?: boolean
}

export interface CopyRulesResult {
  tenantId: string
  tenantName: string
  created: string[]
  skipped: string[]
  withoutChannels: string[]
  full: string[]
}

export interface GroupResult {
  id: string
  displayName: string | null
  mail: string | null
}

export interface AddChannelBody extends Omit<SyslogChannelBody, "format"> {
  kind: ChannelKind
  includeActor?: boolean
  title?: string
  url?: string
  headerName?: string
  headerValue?: string
  signRequests?: boolean
  /** A webhook body format, or a syslog message format for a syslog channel. */
  format?: WebhookFormat | SyslogFormat
  preset?: WebhookPreset
  recipients?: EmailRecipient[]
}

/** The syslog fields of an add or edit. Omitted fields keep what is stored. */
export interface SyslogChannelBody {
  host?: string
  port?: number
  format?: SyslogFormat
  facility?: number
  appName?: string
  allowPrivate?: boolean
  /** New CA certificates (PEM); omit to keep the stored ones. */
  caPem?: string
  clearCa?: boolean
}

export interface UpdateChannelBody extends Omit<SyslogChannelBody, "format"> {
  includeActor?: boolean
  enabled?: boolean
  title?: string
  /** Replaces the stored URL; omit to keep it. */
  url?: string
  /** Removes the stored secret and turns signing off. */
  clearSecret?: boolean
  headerName?: string
  headerValue?: string
  signRequests?: boolean
  /** A webhook body format, or a syslog message format for a syslog channel. */
  format?: WebhookFormat | SyslogFormat
  preset?: WebhookPreset
  recipients?: EmailRecipient[]
}

export interface RuleBody {
  title?: string
  enabled?: boolean
  eventTypes?: NotificationEventType[]
  minSeverity?: NotificationSeverity
  channelIds?: string[]
  mode?: "immediate" | "digest"
  /** Null clears the conditions: the alert sends every change. */
  conditions?: AlertConditions | null
  massChange?: MassChangeThresholds | null
  delivery?: AlertDelivery
}

export interface AuditWatchBody {
  conditionalAccessEnabled?: boolean
  enabled?: boolean
  intervalMinutes?: number
  categories?: string[]
  ignoreOwnChanges?: boolean
  includeActor?: boolean
  externalWatcher?: boolean
}

const PATH = "/api/notifications" as const

function showWatcherNotice<T>(result: T): T {
  const { watcherSync } = result as { watcherSync?: { needsAdministrator?: boolean; accessUnverified?: boolean; error: string } }
  if (watcherSync?.needsAdministrator || watcherSync?.accessUnverified) toast(uiKnown(watcherSync.error), "info")
  return result
}

export const notificationsApi = {
  status: (tenant: Tenant) => featureCall<NotificationsStatus>(PATH, tenant, "get-status"),
  addChannel: (tenant: Tenant, body: AddChannelBody) => featureCall<{ channel: PublicChannel }>(PATH, tenant, "add-channel", { ...body }),
  updateChannel: (tenant: Tenant, channelId: string, body: UpdateChannelBody) => featureCall<{ channel: PublicChannel }>(PATH, tenant, "update-channel", { channelId, ...body }).then(showWatcherNotice),
  revokeChannel: (tenant: Tenant, channelId: string, options: { removeFromRules?: boolean } = {}) => featureCall<{ removed: string; rulesUpdated: number }>(PATH, tenant, "revoke-channel", { channelId, ...options }).then(showWatcherNotice),
  /** Turning a channel off stays free on every plan; sets enabled false only. */
  revokeDisableChannel: (tenant: Tenant, channelId: string) => featureCall<{ channel: PublicChannel }>(PATH, tenant, "revoke-disable-channel", { channelId }).then(showWatcherNotice),
  /** With a layout, the test card uses it instead of the saved one; nothing is saved. */
  testChannel: (tenant: Tenant, channelId: string, layout?: CardLayout) => featureCall<{ delivery: DeliveryResult; channel: PublicChannel }>(PATH, tenant, "test-channel", layout ? { channelId, layout } : { channelId }),
  getCardLayout: (tenant: Tenant) => featureCall<{ layout: CardLayout; updatedAt: string | null }>(PATH, tenant, "get-card-layout"),
  saveCardLayout: (tenant: Tenant, layout: CardLayout) => featureCall<{ layout: CardLayout; updatedAt: string | null }>(PATH, tenant, "save-card-layout", { layout }).then(showWatcherNotice),
  /** Back to the standard card; free on every plan. */
  resetCardLayout: (tenant: Tenant) => featureCall<{ layout: CardLayout; updatedAt: null }>(PATH, tenant, "revoke-card-layout").then(showWatcherNotice),
  previewEvent: (tenant: Tenant, channelId?: string) => featureCall<{ body: string; envelope: NotificationEnvelope; format?: WebhookFormat; syslogLine?: string; syslogBytes?: number }>(PATH, tenant, "preview-event", channelId ? { channelId } : {}),
  addRule: (tenant: Tenant, body: RuleBody) => featureCall<{ rule: NotificationRule }>(PATH, tenant, "add-rule", { ...body }).then(showWatcherNotice),
  updateRule: (tenant: Tenant, ruleId: string, body: RuleBody) => featureCall<{ rule: NotificationRule }>(PATH, tenant, "update-rule", { ruleId, ...body }).then(showWatcherNotice),
  revokeRule: (tenant: Tenant, ruleId: string) => featureCall<{ removed: string }>(PATH, tenant, "revoke-rule", { ruleId }).then(showWatcherNotice),
  /** Sends a made up change that passes the alert's conditions to its channels, marked as a test. */
  testRule: (tenant: Tenant, ruleId: string) => featureCall<{ results: Array<{ channelId: string; channelTitle: string; ok: boolean; error: string | null }>; envelope: NotificationEnvelope }>(PATH, tenant, "test-rule", { ruleId }),
  /** The alerts as the Azure watcher reads them, for setup -AlertRulesPath. */
  exportWatcherAlerts: (tenant: Tenant) => featureCall<{ document: WatcherAlerts; json: string; skipped: string[]; uncovered: NotificationEventType[]; desktopOnlySyslog?: string[] }>(PATH, tenant, "export-watcher-alerts"),
  updateAuditWatch: (tenant: Tenant, body: AuditWatchBody) => featureCall<{ auditWatch: AuditWatch }>(PATH, tenant, "update-audit-watch", { ...body }).then(showWatcherNotice),
  /** Turning change watching off stays free on every plan. */
  revokeAuditWatch: (tenant: Tenant) => featureCall<{ auditWatch: AuditWatch }>(PATH, tenant, "revoke-audit-watch").then(showWatcherNotice),
  /** Writes the alerts to the watcher's alerts.json; auto turns updating on every change on or off. */
  pushWatcherAlerts: (tenant: Tenant, body: { auto?: boolean; write?: boolean } = {}) => featureCall<{ watcherAlerts: WatcherAlertsStatus; alerts?: number; skipped?: string[]; uncovered?: NotificationEventType[]; desktopOnlySyslog?: string[]; needsNewerRunbook?: string[] }>(PATH, tenant, "push-watcher-alerts", body),
  pauseWatcher: (tenant: Tenant) => featureCall<{ watcherAlerts: WatcherAlertsStatus }>(PATH, tenant, "revoke-pause-watcher"),
  /** Read-only Azure check before an in-app watcher setup. */
  watcherPreflight: (tenant: Tenant, body: WatcherDeployPlanInput) => featureCall<WatcherPreflight>(PATH, tenant, "watcher-preflight", { ...body }),
  watcherDeployStart: (tenant: Tenant, body: WatcherDeployPlanInput & { planHash?: string; ack: WatcherDeployAck }) => featureCall<{ job: WatcherDeployView }>(PATH, tenant, "watcher-deploy-start", { ...body }),
  getWatcherDeploy: (tenant: Tenant, jobId?: string) => featureCall<{ job: WatcherDeployView | null }>(PATH, tenant, "get-watcher-deploy", jobId ? { jobId } : {}),
  watcherDeployResume: (tenant: Tenant, jobId: string) => featureCall<{ job: WatcherDeployView }>(PATH, tenant, "watcher-deploy-resume", { jobId }),
  watcherDeployConfirm: (tenant: Tenant, jobId: string, confirmation: "roles" | "destination" | "grant") => featureCall<{ job: WatcherDeployView }>(PATH, tenant, "watcher-deploy-confirm", { jobId, confirmation }),
  revokeWatcherDeploy: (tenant: Tenant, jobId: string) => featureCall<{ job: WatcherDeployView }>(PATH, tenant, "revoke-watcher-deploy", { jobId }),
  runWatcherCheck: (tenant: Tenant) => featureCall<{ auditWatch: AuditWatch; stale: boolean; enqueued: number; error: string | null }>(PATH, tenant, "run-watcher-check"),
  runAuditWatch: (tenant: Tenant) => featureCall<{ auditWatch: AuditWatch | null; enqueued: number; changes: number; error: string | null; skipped: "off" | "external" | "busy" | null }>(PATH, tenant, "run-audit-watch"),
  listAuditCategories: (tenant: Tenant) => featureCall<{ categories: string[]; source: "graph" | "known" }>(PATH, tenant, "list-audit-categories"),
  listAlertSuggestions: (tenant: Tenant) => featureCall<AlertSuggestions>(PATH, tenant, "list-alert-suggestions"),
  /** What an alert, saved or not, would have sent for the last days; nothing is sent. */
  previewRule: (tenant: Tenant, body: RuleBody & { days?: number }) => featureCall<AlertPreview>(PATH, tenant, "preview-rule", { ...body }),
  getDelivery: (tenant: Tenant, deliveryId: string) => featureCall<DeliveryDetail>(PATH, tenant, "get-delivery", { deliveryId }),
  retryDelivery: (tenant: Tenant, deliveryId: string) => featureCall<{ state: string; lastError: string | null; attempts: number }>(PATH, tenant, "retry-delivery", { deliveryId }),
  /** MSP: copies alerts to other connected tenants, mapping channels by kind. */
  copyRules: (tenant: Tenant, ruleIds: string[], targetTenantIds: string[]) => featureCall<{ results: CopyRulesResult[] }>(PATH, tenant, "portfolio-copy-rules", { ruleIds, targetTenants: targetTenantIds.map((tenantId) => ({ tenantId })) }),
  listGroups: (tenant: Tenant, search: string) => featureCall<{ groups: GroupResult[] }>(PATH, tenant, "list-groups", { search }).then((result) => result.groups),
}

/** Category names whose split form reads badly. */
const CATEGORY_LABELS: Record<string, UiKey> = {
  EBookManagement: uiSource("notifications.ebookManagement"),
  EndpointPrivilegeMgmt: uiSource("notifications.endpointPrivilegeManagement"),
  OnPremiseAccess: uiSource("notifications.onPremisesAccess"),
}

/** "DeviceConfiguration" as "Device configuration" for display; the stored value stays the Graph name. */
export function categoryLabel(category: string): string {
  const special = CATEGORY_LABELS[category]
  if (special) return uiText(special)
  const words = category.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ")
  return uiKnown(words.map((word, index) => (index === 0 || /^[A-Z]{2,}$/.test(word) ? word : word.toLowerCase())).join(" "))
}

export function formatTime(value: string | null | undefined, fallback = uiText("common.never")): string {
  if (!value) return fallback
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString(uiLocale()) : fallback
}

/** Plain labels for the event types a rule can match. */
export const EVENT_TYPE_LABELS: Record<NotificationEventType, UiKey> = {
  "backup.failed": uiSource("common.backupFailed"),
  "backup.warning": uiSource("notifications.backupCompletedWithWarnings"),
  "backup.succeeded": uiSource("notifications.backupSucceeded"),
  "backup.missed": uiSource("notifications.backupMissed"),
  "restore.completed": uiSource("notifications.restoreCompleted"),
  "restore.partial": uiSource("notifications.restorePartiallyCompleted"),
  "restore.failed": uiSource("notifications.restoreFailed"),
  "drift.detected": uiSource("common.driftDetected"),
  "health.finding": uiSource("notifications.healthReviewFinding"),
  "intune.change": uiSource("notifications.intuneChangeAuditWatch"),
  "intune.massChange": uiSource("notifications.massIntunePolicyChange"),
  "entra.change": uiSource("notifications.conditionalAccessChangeAuditWatch"),
  "credential.expiring": uiSource("notifications.certificateTokenOrProfileExpiring"),
  "watcher.stale": uiSource("notifications.watcherStale"),
  test: uiSource("notifications.testNotification"),
}

export const CHANNEL_KIND_LABELS: Record<ChannelKind, UiKey> = {
  local: uiSource("common.thisComputer"),
  webhook: uiSource("notifications.webhook"),
  teams: uiSource("notifications.teams"),
  email: uiSource("notifications.email"),
  syslog: uiSource("notifications.syslogOverTls"),
}

const SERVICE_NAMES = { intune: "Intune", conditionalAccess: uiSource("common.conditionalAccess") } as const
export type WatchedService = keyof typeof SERVICE_NAMES

/** "Intune and Conditional Access", in the interface language. */
export function serviceList(services: WatchedService[], type: "conjunction" | "disjunction" = "conjunction"): string {
  return new Intl.ListFormat(uiLanguage(), { type }).format(services.map((service) => uiText(SERVICE_NAMES[service])))
}
