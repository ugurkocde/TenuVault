import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, UiText, uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { resolveIncludeActor } from "../../../shared/notifications/actors"
import { DEFAULT_MASS_CHANGE, MASS_CHANGE_EVENT, MASS_CHANGE_CLOUD_RUNBOOK_VERSION, MASS_CHANGE_RUNBOOK_VERSION, MASS_CHANGE_TYPES, MAX_MASS_CHANGE_THRESHOLD, parseMassChange, type MassChangeThresholds, type MassChangeType } from "../../../shared/notifications/mass-change"
import { cloudRunbookNeedsUpgrade } from "../../../shared/cloud-backup"
import { PausedOnCommunity } from "../../components/PausedOnCommunity"
import { useEffect, useState, type ReactNode } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, Bell, Building2, Cloud, Copy, ExternalLink, Eye, History, Pause, Pencil, Plus, RotateCw, Search, Shield, Siren, Trash2, X } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import type { Plan } from "../../../shared/plans"
import { emailHtml, cardOf, teamsWorkflowsPayload } from "../../../shared/notifications/render"
import { DEFAULT_CARD_LAYOUT, styleFor } from "../../../shared/notifications/layout"
import type { WebhookFormat } from "../../../shared/notifications/formats"
import { channelFormat, WEBHOOK_FORMAT_INFO, WEBHOOK_PRESET_INFO, WEBHOOK_PRESETS, type WebhookPreset } from "../../../shared/notifications/webhook-presets"
import { canUse } from "../../components/PlanGate"
import { PlanBadge, UpgradeNote } from "../../components/UpgradeNote"
import { settingsHref } from "../../lib/settings-section"
import { useCloudBackup } from "../../lib/cloud-backup"
import { CardPreview } from "./CardPreview"
import type { Tenant } from "~/contexts/TenantContext"
import { Chip, Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Input } from "~/components/ui/input"
import { NOTIFICATION_EVENT_TYPES, type NotificationEventType, type NotificationSeverity } from "../../../shared/notifications/envelope"
import { CHANGE_TYPES, hasConditions, MAX_EACH_PER_CHECK, WATCHER_STALE_HOURS, type AlertConditions, type AlertDelivery } from "../../../shared/notifications/alerts"
import type { AuditChangeType } from "../../../shared/notifications/audit"
import { toast } from "../../lib/toast"
import { bridge } from "../../lib/bridge"
import type { FeatureTabProps } from "../types"
import { TeamsCardTile } from "./CardLayoutEditor"
import { SetupStatusCard, SetupWizardButton } from "./AlertsSetupWizard"
import { useOptionalPermission } from "./optional-permissions"
import { privateAddressConfirmation, SyslogChannelFields } from "./SyslogChannelFields"
import { syslogNoteFor, useSyslogForm } from "./syslog-form"
import { useConfirm } from "~/components/ConfirmDialog"
import type { OptionalPermissionStatus } from "../../../shared/services/optional-permissions"
import {
  categoryLabel,
  CHANNEL_KIND_LABELS,
  EVENT_TYPE_LABELS,
  formatTime,
  notificationsApi,
  serviceList,
  type AuditWatch,
  type ChannelKind,
  type EmailRecipient,
  type NotificationRule,
  type NotificationsStatus,
  type AlertPreview,
  type DeliveryDetail,
  type PublicChannel,
  type UpdateChannelBody,
  type WatchedService,
} from "./api"

const SEVERITIES: NotificationSeverity[] = ["info", "warning", "critical"]
const SEVERITY_TEXT: Record<NotificationSeverity, { label: UiKey; name: UiKey; andAbove: UiKey }> = {
  info: { label: uiSource("notifications.info"), name: uiSource("notifications.infoInline"), andAbove: uiSource("notifications.infoAndAbove") },
  warning: { label: uiSource("common.warning"), name: uiSource("common.warningInline"), andAbove: uiSource("notifications.warningAndAbove") },
  critical: { label: uiSource("common.critical"), name: uiSource("common.criticalInline"), andAbove: uiSource("notifications.criticalAndAbove") },
}
const INTERVALS = [5, 15, 30, 60, 240, 1440]
const failed = (error: unknown) => toast(error instanceof Error ? uiKnown(error.message) : uiText("common.theRequestFailed"), "error")
const selectClass = "h-8 rounded-full border border-gray-200 bg-white px-3 text-sm dark:bg-input/30"

/** The notification state of one tenant, shared by the Alerts page tabs through the query cache. */
function useNotificationsStatus(tenant: Tenant) {
  const tenantId = tenant.credentials?.tenantId
  const client = useQueryClient()
  const status = useQuery({
    queryKey: ["notifications-status", tenantId],
    queryFn: () => notificationsApi.status(tenant),
    enabled: !!tenantId,
    refetchInterval: (query) => query.state.data?.watcherDeploy?.state === "running" ? 5000 : false,
  })
  const refresh = () => void client.invalidateQueries({ queryKey: ["notifications-status", tenantId] })
  return { status, refresh }
}

/** Loading and error states of a tab; renders the tab once the status is there. */
function WithStatus({ tenant, plan, children }: { tenant: Tenant; plan: FeatureTabProps["plan"]; children: (data: NotificationsStatus, refresh: () => void) => ReactNode }) {
  const ui = useUiText()
  const { status, refresh } = useNotificationsStatus(tenant)
  if (status.isLoading) return <p className="text-sm text-gray-600" role="status">{ui("notifications.loadingAlertSettings")}</p>
  if (status.error) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-red-700" role="alert">{status.error instanceof Error ? uiKnown(status.error.message) : ui("notifications.alertSettingsCouldNotBe")}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void status.refetch()}>{ui("common.tryAgain")}</Button>
      </div>
    )
  }
  if (!status.data) return null
  return (
    <div className="space-y-4">
      {plan === "community" && (status.data.channels.some((channel) => channel.enabled) || status.data.rules.some((rule) => rule.enabled) || status.data.auditWatch?.enabled || status.data.auditWatch?.conditionalAccess?.enabled) && <PausedOnCommunity />}
      {status.data.deliveryQueueFull && (
        <div role="alert" className="flex items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="flex-1">{ui("notifications.theNotificationQueueIsFull")}</p>
          <Button type="button" size="sm" variant="outline" onClick={refresh}>{ui("common.checkAgain")}</Button>
        </div>
      )}
      {children(status.data, refresh)}
    </div>
  )
}

/** Whether a tenant ever set anything up, so a tab below a locked preview can show it or stay empty. */
const hasStored = (data: NotificationsStatus) => data.channels.length > 0 || data.rules.length > 0 || Boolean(data.auditWatch?.enabled || data.auditWatch?.conditionalAccess?.enabled)

/**
 * The tabs of the Alerts page, for the tenant selected in the sidebar. Without the plan the
 * page shows its locked preview above; a tab then shows only what was stored on an earlier
 * plan, where turning things off and removing them stays free, and nothing otherwise.
 */
/**
 * Whether the Azure watcher counts as not running: the saved check said so, or its last run is
 * older than the threshold now (checks stop while signed out, so a saved "fresh" can go out of date).
 */
function watcherStale(check: { stale: boolean; lastRunAt: string | null; alertsState?: "active" | "paused" | null } | undefined, now = Date.now()): boolean {
  if (!check || check.alertsState === "paused") return false
  return check.stale || Boolean(check.lastRunAt && now - Date.parse(check.lastRunAt) > WATCHER_STALE_HOURS * 3_600_000)
}

/** The Alerts guide on the docs site; each link opens the section about what it sits next to. */
export const ALERTS_DOCS_URL = "https://docs.tenuvault.com/notifications/"

export type AlertsDocsSection = "alerts" | "mass-intune-policy-change" | "which-changes-an-alert-sends" | "channels" | "change-watching" | "alerts-while-this-computer-is-off-the-azure-watcher" | "alerts-in-the-watcher" | "troubleshooting"

function DocsLink({ section, children }: { section: AlertsDocsSection; children: ReactNode }) {
  const url = `${ALERTS_DOCS_URL}#${section}`
  return (
    <a href={url} className="inline-flex items-center gap-1 font-medium text-blue-700 underline dark:text-blue-300" onClick={(event) => { event.preventDefault(); void bridge.app.openExternal(url) }}>
      {children}
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
  )
}

export function AlertsTab({ tenant, plan, allowed }: FeatureTabProps) {
  const ui = useUiText()
  // "Alert me about this policy" elsewhere in the app opens this tab with a prefilled alert.
  const [params, setParams] = useSearchParams()
  const alertFor = params.get("alertFor")
  const prefill: AlertDraft | null = alertFor
    ? {
        title: `Changes to ${alertFor}`.slice(0, 120), // i18n-ignore: stored alert name
        eventTypes: [params.get("service") === "conditionalAccess" ? "entra.change" : "intune.change"],
        minSeverity: "info",
        delivery: "each",
        // The name of one policy picked elsewhere in the app: only that policy, not others containing it.
        conditions: { policyNames: [alertFor.slice(0, 200)], policyNameMatch: "exact" },
      }
    : null
  return (
    <WithStatus tenant={tenant} plan={plan}>
      {(data, refresh) => !allowed && !hasStored(data) ? null : (
        <div className="space-y-4">
          <SetupStatusCard tenant={tenant} data={data} onChanged={refresh} />
          <p className="text-sm text-gray-700" role="note">{uiKnown(data.runtimeNote)} <DocsLink section="alerts-while-this-computer-is-off-the-azure-watcher">{ui("notifications.setUpTheAzureWatcher")}</DocsLink></p>
          <WatcherSyncCard tenant={tenant} data={data} onChanged={refresh} />
          <RulesTile tenant={tenant} data={data} plan={plan} prefill={prefill} onPrefillUsed={() => setParams({}, { replace: true })} onChanged={refresh} />
        </div>
      )}
    </WithStatus>
  )
}

export function ChannelsTab({ tenant, plan, allowed }: FeatureTabProps) {
  return (
    <WithStatus tenant={tenant} plan={plan}>
      {(data, refresh) => !allowed && !hasStored(data) ? null : (
        <div className="space-y-4">
          <ChannelsTile tenant={tenant} channels={data.channels} rules={data.rules} licensed={data.licensed} active onChanged={refresh} />
          <TeamsCardTile tenant={tenant} channels={data.channels} licensed={data.licensed} active />
        </div>
      )}
    </WithStatus>
  )
}

export function WatchingTab({ tenant, plan, allowed }: FeatureTabProps) {
  return (
    <WithStatus tenant={tenant} plan={plan}>
      {(data, refresh) => !allowed && !hasStored(data) ? null : <AuditWatchTile tenant={tenant} auditWatch={data.auditWatch} licensed={data.licensed} onChanged={refresh} syslogChangeAlerts={syslogChangeAlertTitles(data)} />}
    </WithStatus>
  )
}

export function DeliveriesTab({ tenant, plan, allowed }: FeatureTabProps) {
  return (
    <WithStatus tenant={tenant} plan={plan}>
      {(data, refresh) => !allowed && data.deliveries.length === 0 ? null : <DeliveriesTile tenant={tenant} data={data} onChanged={refresh} />}
    </WithStatus>
  )
}

const DELIVERY_FILTERS = [
  { id: "all", label: uiSource("common.all") },
  { id: "failed", label: uiSource("common.failed") },
  { id: "pending", label: uiSource("common.waiting") },
  { id: "sent", label: uiSource("notifications.sent") },
] as const

const DELIVERY_STATES: Record<NotificationsStatus["deliveries"][number]["state"], { label: UiKey; afterAttempts: UiKey }> = {
  pending: { label: uiSource("notifications.waiting"), afterAttempts: uiSource("notifications.waitingAfterAttemptsAttempts") },
  sent: { label: uiSource("notifications.sentInline"), afterAttempts: uiSource("notifications.sentAfterAttemptsAttempts") },
  failed: { label: uiSource("common.failedInline"), afterAttempts: uiSource("notifications.failedAfterAttemptsAttempts") },
}

function DeliveriesTile({ tenant, data, onChanged }: { tenant: Tenant; data: NotificationsStatus; onChanged: () => void }) {
  const ui = useUiText()
  const [filter, setFilter] = useState<(typeof DELIVERY_FILTERS)[number]["id"]>("all")
  const [viewing, setViewing] = useState<string | null>(null)
  const retry = useMutation({
    mutationFn: (deliveryId: string) => notificationsApi.retryDelivery(tenant, deliveryId),
    onSuccess: (result) => { toast(result.state === "sent" ? ui("notifications.delivered") : result.lastError ? ui("notifications.stillFailingLastError", { lastError: uiKnown(result.lastError) }) : ui("notifications.queuedAgain"), result.state === "sent" ? "success" : "error"); onChanged() },
    onError: failed,
  })
  const shown = data.deliveries.filter((delivery) => filter === "all" || delivery.state === filter)
  const count = (state: string) => data.deliveries.filter((delivery) => delivery.state === state).length
  return (
    <Tile aria-labelledby="notifications-deliveries-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="notifications-deliveries-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <History className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("notifications.recentDeliveries")}
          </h3>
          <p className="text-sm text-gray-600">{ui("notifications.whatWasSentWhatFailed")} <DocsLink section="troubleshooting">{ui("notifications.troubleshooting")}</DocsLink></p>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={ui("notifications.showDeliveries")}>
          {DELIVERY_FILTERS.map((entry) => (
            <button key={entry.id} type="button" className={pillClass(filter === entry.id)} aria-pressed={filter === entry.id} onClick={() => setFilter(entry.id)}>
              {ui(entry.label)}{entry.id !== "all" && ` (${count(entry.id)})`}
            </button>
          ))}
        </div>
      </div>
      {data.deliveries.length === 0 && <p className="text-sm text-gray-500">{ui("notifications.nothingHasBeenDeliveredYet")}</p>}
      {data.deliveries.length > 0 && shown.length === 0 && <p className="text-sm text-gray-500">{ui("notifications.noDeliveryMatchesThisFilter")}</p>}
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {shown.map((delivery) => (
          <li key={delivery.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
            <Chip tone={delivery.state === "sent" ? "success" : delivery.state === "failed" ? "danger" : "warning"}>{ui(DELIVERY_STATES[delivery.state].label)}</Chip>
            <span className="font-medium text-gray-900">{delivery.title}</span>
            <span className="text-gray-500">{ui("notifications.toChannelTitleEventType", { channelTitle: delivery.channelTitle, eventType: delivery.eventType, deliveryAt: formatTime(delivery.at) })}</span>
            {delivery.attempts > 1 && <span className="text-gray-500">{ui("notifications.attemptsAttempts", { attempts: delivery.attempts })}</span>}
            {delivery.lastError && <span className="text-red-700" role="status">{uiKnown(delivery.lastError)}</span>}
            <span className="ml-auto flex gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setViewing(delivery.id)}><Eye className="h-4 w-4" aria-hidden="true" />{ui("common.view")}</Button>
              {delivery.state === "failed" && <Button type="button" size="sm" variant="outline" disabled={!data.licensed || retry.isPending} onClick={() => retry.mutate(delivery.id)}><RotateCw className="h-4 w-4" aria-hidden="true" />{retry.isPending && retry.variables === delivery.id ? ui("notifications.retrying") : ui("common.retry")}</Button>}
            </span>
          </li>
        ))}
      </ul>
      {viewing && <DeliveryDialog tenant={tenant} deliveryId={viewing} onClose={() => setViewing(null)} />}
    </Tile>
  )
}

/** One delivery as it was sent: the mail, the Teams card and the webhook JSON, built from the stored event. */
function DeliveryDialog({ tenant, deliveryId, onClose }: { tenant: Tenant; deliveryId: string; onClose: () => void }) {
  const ui = useUiText()
  // Not kept after closing: the main process leaves names out as soon as the channel's setting says so.
  const detail = useQuery({ queryKey: ["notifications-delivery", tenant.credentials?.tenantId, deliveryId], queryFn: () => notificationsApi.getDelivery(tenant, deliveryId), staleTime: 0, gcTime: 0 })
  const layout = useQuery({ queryKey: ["notifications-card-layout", tenant.credentials?.tenantId], queryFn: () => notificationsApi.getCardLayout(tenant), staleTime: 60_000 })
  const [view, setView] = useState<"message" | "teams" | "json" | "syslog">("message")
  const envelope = detail.data?.envelope
  const status = ({ state, attempts }: { state: keyof typeof DELIVERY_STATES; attempts: number }) => (attempts > 1 ? ui(DELIVERY_STATES[state].afterAttempts, { attempts }) : ui(DELIVERY_STATES[state].label))
  useEffect(() => {
    if (detail.data?.channelKind === "teams") setView("teams")
    else if (detail.data?.channelKind === "webhook") setView("json")
    else if (detail.data?.syslogLine) setView("syslog")
  }, [detail.data?.channelKind, detail.data?.syslogLine])
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{envelope?.title ?? ui("notifications.delivery")}</DialogTitle>
          <DialogDescription>
            {!detail.data
              ? ui("notifications.loadingTheDelivery")
              : detail.data.sentAt
                ? ui("notifications.toChannelTitleStatusSent", { channelTitle: detail.data.channelTitle, status: status(detail.data), sentAt: formatTime(detail.data.sentAt) })
                : ui("notifications.toChannelTitleStatus", { channelTitle: detail.data.channelTitle, status: status(detail.data) })}
          </DialogDescription>
        </DialogHeader>
        {detail.error && <p className="text-sm text-red-700" role="alert">{detail.error instanceof Error ? uiKnown(detail.error.message) : ui("notifications.theDeliveryCouldNotBe")}</p>}
        {detail.data?.lastError && <p className="text-sm text-red-700" role="status">{ui("notifications.lastErrorLastError", { lastError: uiKnown(detail.data.lastError) })}</p>}
        {envelope && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label={ui("notifications.showAs")}>
              {([...(detail.data?.syslogLine ? ["syslog"] as const : []), "message", "teams", "json"] as const).map((entry) => (
                <button key={entry} type="button" className={pillClass(view === entry)} aria-pressed={view === entry} onClick={() => setView(entry)}>{entry === "syslog" ? ui("notifications.syslogMessage") : entry === "message" ? ui("notifications.email") : entry === "teams" ? ui("notifications.teamsCard") : detail.data?.request ? ui("notifications.webhookRequest") : ui("notifications.webhookJson")}</button>
              ))}
            </div>
            {view === "message" && <iframe title={ui("notifications.emailAsSent")} sandbox="" className="h-[520px] w-full rounded-2xl border border-gray-200 bg-white" srcDoc={`<!doctype html><meta charset="utf-8">${emailHtml(envelope)}`} />}
            {view === "teams" && <div className="rounded-2xl bg-gray-50 p-4 dark:bg-gray-900"><CardPreview card={cardOf(teamsWorkflowsPayload(envelope, styleFor(layout.data?.layout ?? DEFAULT_CARD_LAYOUT, envelope.type)))} theme="light" /></div>}
            {view === "syslog" && detail.data?.syslogLine && (
              <div className="space-y-1">
                <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap break-all rounded-2xl bg-gray-50 p-4 text-xs text-gray-800 dark:bg-gray-900 dark:text-gray-100" tabIndex={0}>{detail.data.syslogLine}</pre>
                <p className="text-xs text-gray-500">{ui(detail.data.syslogRebuilt ? "notifications.notSentYetBuiltFrom" : detail.data.sentAt ? "notifications.asSentOnTheLast" : "notifications.messageOfTheFailedAttempt", { bytes: detail.data.syslogBytes ?? 0 })}</p>
              </div>
            )}
            {view === "json" && detail.data?.request && <WebhookRequestPanel request={detail.data.request} />}
            {view === "json" && !detail.data?.request && <pre className="max-h-[520px] overflow-auto rounded-2xl bg-gray-50 p-4 text-xs text-gray-800 dark:bg-gray-900 dark:text-gray-100" tabIndex={0}>{JSON.stringify(envelope, null, 2)}</pre>}
            {view !== "syslog" && !(view === "json" && detail.data?.request) && <p className="text-xs text-gray-500">{ui("notifications.builtAgainFromTheStored")}</p>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** A webhook delivery as built: the body byte for byte, the headers with every secret hidden. */
function WebhookRequestPanel({ request }: { request: NonNullable<DeliveryDetail["request"]> }) {
  const ui = useUiText()
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-700">
        <span className="font-mono text-xs">{request.method} {request.url ?? ""}</span>
        <span className="ml-2 inline-flex gap-1 align-middle">
          <Chip tone="neutral">{uiKnown(WEBHOOK_FORMAT_INFO[request.format].label)}</Chip>
          {request.preset !== "generic" && <Chip tone="neutral">{uiKnown(WEBHOOK_PRESET_INFO[request.preset].label)}</Chip>}
        </span>
      </p>
      <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-2xl bg-gray-50 p-3 font-mono text-xs text-gray-800 dark:bg-gray-900 dark:text-gray-100" aria-label={ui("notifications.requestHeaders")}>
        {request.headers.map((header) => (
          <div key={header.name} className="contents">
            <dt className="text-gray-500">{header.name}</dt>
            <dd className="break-all">{header.value}</dd>
          </div>
        ))}
      </dl>
      <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-all rounded-2xl bg-gray-50 p-4 text-xs text-gray-800 dark:bg-gray-900 dark:text-gray-100" tabIndex={0} aria-label={ui("notifications.requestBodyAsSent")}>{request.body}</pre>
      <p className="text-xs text-gray-500">{request.queued ? ui("notifications.notSentYetBuiltWith") : request.rebuilt ? ui("notifications.builtWithThisChannelsSettings") : request.redacted ? ui("notifications.theBodyAsSentWithoutNames") : ui("notifications.theBodyAsItWasSent")}</p>
    </div>
  )
}

/** Links between the tabs of the Alerts page. */
export const ALERTS_TAB_HREF = { alerts: "/portal/alerts/alerts", channels: "/portal/alerts/channels", watching: "/portal/alerts/watching", deliveries: "/portal/alerts/deliveries" } as const

function ChannelsTile({ tenant, channels, rules, licensed, active, onChanged }: { tenant: Tenant; channels: PublicChannel[]; rules: NotificationRule[]; licensed: boolean; active: boolean; onChanged: () => void }) {
  const ui = useUiText()
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<PublicChannel | null>(null)
  const [removing, setRemoving] = useState<PublicChannel | null>(null)
  const [preview, setPreview] = useState<{ body: string; syslogLine?: string; syslogBytes?: number } | null>(null)
  const hasLocal = channels.some((channel) => channel.kind === "local")
  const addLocal = useMutation({ mutationFn: () => notificationsApi.addChannel(tenant, { kind: "local" }), onSuccess: () => { toast(ui("notifications.localNotificationsOn"), "success"); onChanged() }, onError: failed })
  const showPreview = useMutation({ mutationFn: (channelId: string) => notificationsApi.previewEvent(tenant, channelId), onSuccess: (result) => setPreview(result), onError: failed })
  const rulesUsing = (channel: PublicChannel) => rules.filter((rule) => rule.channelIds.includes(channel.id))

  return (
    <Tile aria-labelledby="notifications-channels-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="notifications-channels-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <Bell className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("common.channels")}
          </h3>
          <p className="max-w-3xl text-sm text-gray-700">{ui("notifications.whereNotificationsGoAChannel")} <DocsLink section="channels">{ui("notifications.channelsGuide")}</DocsLink></p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!hasLocal && <Button type="button" variant="outline" size="sm" disabled={!licensed || addLocal.isPending} onClick={() => addLocal.mutate()}>{ui("common.notifyOnThisComputer")}</Button>}
          <Button type="button" variant="outline" size="sm" disabled={!licensed} onClick={() => setAdding(true)}><Plus className="h-4 w-4" aria-hidden="true" />{ui("notifications.addChannel")}</Button>
        </div>
      </div>
      {channels.length === 0 && <p className="text-sm text-gray-500">{ui("notifications.noChannelsYetEventsAre")}</p>}
      {channels.length > 0 && rules.length === 0 && <p className="text-sm text-gray-500"><UiText id="notifications.noAlertSendsToThese" components={{ a: <Link className="font-medium text-gray-900 underline underline-offset-2" to={ALERTS_TAB_HREF.alerts} /> }} /></p>}
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {channels.map((channel) => (
          <ChannelRow
            key={channel.id}
            tenant={tenant}
            channel={channel}
            licensed={licensed}
            ruleCount={rulesUsing(channel).length}
            onChanged={onChanged}
            onEdit={() => setEditing(channel)}
            onRemove={() => setRemoving(channel)}
            onPreview={() => showPreview.mutate(channel.id)}
          />
        ))}
      </ul>
      {adding && <ChannelDialog tenant={tenant} open={active} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); onChanged() }} />}
      {editing && <ChannelDialog tenant={tenant} channel={editing} open={active} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged() }} />}
      {removing && <RemoveChannelDialog tenant={tenant} channel={removing} rules={rulesUsing(removing)} liveChannelIds={new Set(channels.map((channel) => channel.id))} open={active} onClose={() => setRemoving(null)} onRemoved={() => { setRemoving(null); onChanged() }} />}
      <Dialog open={active && preview !== null} onOpenChange={(open) => !open && setPreview(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{ui("notifications.eventPreview")}</DialogTitle>
            <DialogDescription>{preview?.syslogLine ? ui("notifications.theSyslogMessageThisChannel", { bytes: preview.syslogBytes ?? 0 }) : ui("notifications.thisIsTheTestEvent")}</DialogDescription>
          </DialogHeader>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-2xl bg-gray-50 p-4 text-xs text-gray-800 dark:bg-gray-900 dark:text-gray-100" tabIndex={0}>{preview?.syslogLine ?? preview?.body}</pre>
        </DialogContent>
      </Dialog>
    </Tile>
  )
}

function channelTarget(channel: PublicChannel): string {
  if (channel.kind === "local") return uiText("notifications.systemNotificationOnThisComputer")
  if (channel.kind === "syslog" && channel.syslog) return `${channel.syslog.host.includes(":") ? `[${channel.syslog.host}]` : channel.syslog.host}:${channel.syslog.port}, ${channel.syslog.format.toUpperCase()}`
  if (channel.kind === "email") return channel.recipients.map((recipient) => (recipient.type === "address" ? recipient.address : recipient.displayName ?? uiText("notifications.groupGroupId", { groupId: recipient.groupId }))).join(", ")
  return channel.urlHost ?? uiText(CHANNEL_KIND_LABELS[channel.kind])
}

/** The preset and body format of a webhook channel; nothing for a generic Standard JSON one. */
function WebhookFormatChip({ channel }: { channel: PublicChannel }) {
  const { format, preset } = channelFormat(channel)
  if (preset === "generic" && format === "envelope-v1") return null
  return <Chip tone="neutral">{preset === "generic" ? uiKnown(WEBHOOK_FORMAT_INFO[format].label) : `${uiKnown(WEBHOOK_PRESET_INFO[preset].label)}, ${uiKnown(WEBHOOK_FORMAT_INFO[format].label)}`}</Chip>
}

function ChannelRow({ tenant, channel, licensed, ruleCount, onChanged, onEdit, onRemove, onPreview }: { tenant: Tenant; channel: PublicChannel; licensed: boolean; ruleCount: number; onChanged: () => void; onEdit: () => void; onRemove: () => void; onPreview: () => void }) {
  const ui = useUiText()
  const update = useMutation({
    // Turning off after a downgrade uses the free revoke action; turning on stays licensed.
    mutationFn: (enabled: boolean) => (!enabled && !licensed ? notificationsApi.revokeDisableChannel(tenant, channel.id) : notificationsApi.updateChannel(tenant, channel.id, { enabled })),
    onSuccess: onChanged,
    onError: failed,
  })
  const revoke = useMutation({ mutationFn: () => notificationsApi.revokeChannel(tenant, channel.id), onSuccess: () => { toast(ui("notifications.channelRemoved"), "success"); onChanged() }, onError: failed })
  const test = useMutation({
    mutationFn: () => notificationsApi.testChannel(tenant, channel.id),
    onSuccess: (result) => { toast(result.delivery.ok ? ui("common.testDelivered") : ui("common.testFailedError", { error: uiKnown(result.delivery.error) ?? ui("common.unknownError") }), result.delivery.ok ? "success" : "error"); onChanged() },
    onError: failed,
  })
  // Called for every row (hooks cannot be conditional); only email rows use the answer.
  const mailPermission = useOptionalPermission(tenant, "notificationEmail")
  const groupWarning = useGroupRecipientPermissionWarning(tenant)
  const mailWarning = channel.kind !== "email"
    ? null
    : mailPermission?.granted === false
      ? ui("notifications.yourSignInDoesNot", { missing: mailPermission.missing.join(", ") })
      : channel.recipients.some((recipient) => recipient.type === "group")
        ? groupWarning
        : null
  const last = channel.lastDelivery
  const lastDeliveryText = (delivery: NonNullable<typeof last>) => {
    const values = { at: formatTime(delivery.at), attempts: delivery.attempts, error: uiKnown(delivery.error) ?? ui("common.unknownError") }
    if (delivery.ok) return delivery.test ? ui("notifications.lastDeliverySucceededAtTest", values) : ui("notifications.lastDeliverySucceededAt", values)
    return delivery.test ? ui("notifications.lastDeliveryFailedAfterAttemptsAttempts", values) : ui("notifications.lastDeliveryFailedAfterAttempts", values)
  }
  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={channel.enabled ? "success" : "neutral"}>{channel.enabled ? ui("common.on") : ui("common.off")}</Chip>
        <span className="font-medium text-gray-900">{channel.title}</span>
        <Chip tone="neutral">{ui(CHANNEL_KIND_LABELS[channel.kind])}</Chip>
        <span className="text-sm text-gray-500">{channelTarget(channel)}</span>
        {channel.kind === "webhook" && <WebhookFormatChip channel={channel} />}
        {channel.hasSecret && <Chip tone="neutral">{channel.signRequests ? ui("notifications.signingSecretSet") : ui("common.secretHeaderHeaderNameSet", { headerName: channel.headerName ?? "" })}</Chip>}
        <span className="text-sm text-gray-500">{ruleCount === 0 ? ui("notifications.usedByNoAlert") : ui("notifications.usedByCountAlerts", { count: ruleCount })}</span>
      </div>
      <p className={last && !last.ok ? "text-sm text-red-700" : "text-sm text-gray-600"} role={last && !last.ok ? "status" : undefined}>
        {last ? lastDeliveryText(last) : ui("common.nothingDeliveredYet")}
      </p>
      {mailWarning && <p className="text-xs text-amber-700" role="status">{mailWarning}</p>}
      {channel.kind === "syslog" && <p className="text-xs text-gray-500">{ui("notifications.sendsOnlyWhileTenuvaultRuns")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => update.mutate(!channel.enabled)} disabled={update.isPending || (!licensed && !channel.enabled)}>{channel.enabled ? ui("common.turnOff") : ui("common.turnOn")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onEdit} disabled={!licensed}><Pencil className="h-4 w-4" aria-hidden="true" />{ui("common.edit")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => test.mutate()} disabled={!licensed || test.isPending}>{test.isPending ? ui("common.sending") : ui("common.sendTest")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onPreview}><Eye className="h-4 w-4" aria-hidden="true" />{ui("notifications.previewEvent")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => (ruleCount > 0 ? onRemove() : revoke.mutate())} disabled={revoke.isPending}><Trash2 className="h-4 w-4" aria-hidden="true" />{ui("common.remove")}</Button>
      </div>
    </li>
  )
}

/** Confirms removing a channel that rules still send to, and takes it out of those rules. */
function RemoveChannelDialog({ tenant, channel, rules, liveChannelIds, open, onClose, onRemoved }: { tenant: Tenant; channel: PublicChannel; rules: NotificationRule[]; liveChannelIds: Set<string>; open: boolean; onClose: () => void; onRemoved: () => void }) {
  const ui = useUiText()
  const remove = useMutation({
    mutationFn: () => notificationsApi.revokeChannel(tenant, channel.id, { removeFromRules: true }),
    onSuccess: () => { toast(ui("notifications.channelRemoved"), "success"); onRemoved() },
    onError: failed,
  })
  // The server turns off rules left without a live channel; say so before it happens.
  const emptied = rules.filter((rule) => !rule.channelIds.some((id) => id !== channel.id && liveChannelIds.has(id)))
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{ui("notifications.removeChannelTitle", { channelTitle: channel.title })}</DialogTitle>
          <DialogDescription>
            {ui("notifications.countAlertsSendToThis", { count: rules.length })}
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-1.5 text-sm">
          {rules.map((rule) => (
            <li key={rule.id} className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-gray-900">{rule.title}</span>
              {emptied.includes(rule) && <Chip tone="warning">{ui("notifications.turnedOffNoChannelLeft")}</Chip>}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onClose}>{ui("common.cancel")}</Button>
          <Button type="button" variant="destructive" onClick={() => remove.mutate()} disabled={remove.isPending}>{remove.isPending ? ui("common.removing") : ui("notifications.removeChannel")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

interface RecipientRow {
  type: "address" | "group"
  value: string
  displayName?: string | null
}

function buildRecipients(rows: RecipientRow[]): EmailRecipient[] {
  return rows
    .map((row) => ({ ...row, value: row.value.trim() }))
    .filter((row) => row.value)
    .map((row) => (row.type === "address" ? { type: "address" as const, address: row.value } : { type: "group" as const, groupId: row.value, displayName: row.displayName ?? null }))
}

function RecipientRows({ tenant, rows, onChange }: { tenant: Tenant; rows: RecipientRow[]; onChange: (rows: RecipientRow[]) => void }) {
  const ui = useUiText()
  const [search, setSearch] = useState("")
  const lookup = useMutation({ mutationFn: () => notificationsApi.listGroups(tenant, search.trim()), onError: failed })
  const setRow = (index: number, patch: Partial<RecipientRow>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)))
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm text-gray-700">{ui("common.recipients")}</legend>
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <select className={selectClass} value={row.type} onChange={(event) => setRow(index, { type: event.target.value as RecipientRow["type"], displayName: null })} aria-label={ui("notifications.recipientIndexKind", { index: index + 1 })}>
            <option value="address">{ui("notifications.emailAddress")}</option>
            <option value="group">{ui("common.group")}</option>
          </select>
          <Input
            className="min-w-48 flex-1"
            value={row.value}
            maxLength={320}
            placeholder={row.type === "address" ? "name@contoso.com" : ui("notifications.entraGroupObjectIdGuid")}
            onChange={(event) => setRow(index, { value: event.target.value, displayName: null })}
            aria-label={ui("notifications.recipientIndex", { index: index + 1 })}
          />
          {row.displayName && <span className="text-sm text-gray-500">{row.displayName}</span>}
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange(rows.filter((_, at) => at !== index))} disabled={rows.length === 1} aria-label={ui("notifications.removeRecipientIndex", { index: index + 1 })}>
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      ))}
      <Button type="button" size="sm" variant="outline" onClick={() => onChange([...rows, { type: "address", value: "" }])}><Plus className="h-4 w-4" aria-hidden="true" />{ui("notifications.addRecipient")}</Button>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Input className="min-w-48 flex-1" value={search} maxLength={100} placeholder={ui("notifications.searchGroupsByName")} onChange={(event) => setSearch(event.target.value)} aria-label={ui("notifications.searchGroupsByName")} />
        <Button type="button" size="sm" variant="outline" disabled={!search.trim() || lookup.isPending} onClick={() => lookup.mutate()}><Search className="h-4 w-4" aria-hidden="true" />{lookup.isPending ? ui("notifications.searching") : ui("notifications.searchGroups")}</Button>
      </div>
      {lookup.data && (
        <ul className="space-y-1">
          {lookup.data.length === 0 && <li className="text-sm text-gray-500">{ui("notifications.noGroupsFoundPasteThe")}</li>}
          {lookup.data.map((group) => (
            <li key={group.id}>
              <Button type="button" size="sm" variant="ghost" onClick={() => onChange([...rows.filter((row) => row.value.trim()), { type: "group", value: group.id, displayName: group.displayName }])}>
                {ui("notifications.addGroup", { group: `${group.displayName ?? group.id}${group.mail ? ` (${group.mail})` : ""}` })}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-gray-500">{ui("notifications.aGroupRecipientMailsIts")}</p>
    </fieldset>
  )
}

function useGroupRecipientPermissionWarning(tenant: Tenant): string | null {
  const ui = useUiText()
  const userRead = useOptionalPermission(tenant, "groupRecipients")
  const groupRead = useOptionalPermission(tenant, "groupRead")
  const missing = [userRead, groupRead].flatMap((permission) => permission?.granted === false ? permission.missing : [])
  return missing.length ? ui("notifications.groupRecipientsNeedMissingTo", { missing: missing.join(", ") }) : null
}

/** Where a webhook posts: a generic endpoint or a log platform preset, one line each. */
function WebhookPresetPicker({ value, onChange }: { value: WebhookPreset; onChange: (preset: WebhookPreset) => void }) {
  const ui = useUiText()
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm text-gray-700">{ui("notifications.sendTo")}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {WEBHOOK_PRESETS.map((id) => {
          const info = WEBHOOK_PRESET_INFO[id]
          const selected = value === id
          return (
            <label
              key={id}
              data-webhook-preset={id}
              className={`flex cursor-pointer items-start gap-2 rounded-2xl border p-3 text-sm transition-colors focus-within:ring-2 focus-within:ring-coral-500 ${selected ? "border-coral-500 bg-coral-50 dark:bg-coral-900/30" : "border-gray-200 hover:bg-gray-50 dark:hover:bg-gray-900"}`}
            >
              <input type="radio" name="webhook-preset" value={id} checked={selected} onChange={() => onChange(id)} className="mt-0.5 size-4 accent-coral-600" aria-describedby={`webhook-preset-${id}`} />
              <span className="min-w-0">
                <span className="block font-medium text-gray-900">{uiKnown(info.label)}</span>
                <span id={`webhook-preset-${id}`} className="block text-xs text-gray-500">{uiKnown(info.description)}</span>
              </span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

function ChannelDialog({ tenant, channel, open, onClose, onSaved }: { tenant: Tenant; channel?: PublicChannel; open: boolean; onClose: () => void; onSaved: (channel?: PublicChannel) => void }) {
  const ui = useUiText()
  const mailPermission = useOptionalPermission(tenant, "notificationEmail")
  const groupWarning = useGroupRecipientPermissionWarning(tenant)
  const editing = Boolean(channel)
  const [kind, setKind] = useState<ChannelKind>(channel?.kind ?? "teams")
  const [actorChoices, setActorChoices] = useState<Partial<Record<ChannelKind, boolean>>>({})
  const includeActor = actorChoices[kind] ?? resolveIncludeActor(channel ?? { kind })
  const syslog = useSyslogForm(channel)
  const { confirm, confirmDialog } = useConfirm()
  const [title, setTitle] = useState(channel?.title ?? "")
  const [url, setUrl] = useState("")
  const [headerName, setHeaderName] = useState(channel?.headerName ?? "")
  const [headerValue, setHeaderValue] = useState("")
  const [clearSecret, setClearSecret] = useState(false)
  const [signRequests, setSignRequests] = useState(channel?.signRequests ?? false)
  const stored = channelFormat(channel ?? {})
  const [preset, setPreset] = useState<WebhookPreset>(stored.preset)
  const [format, setFormat] = useState<WebhookFormat>(stored.format)
  // The format picked per preset in this dialog, so switching away and back keeps it.
  const [picked, setPicked] = useState<Partial<Record<WebhookPreset, WebhookFormat>>>({ [stored.preset]: stored.format })
  const pickFormat = (next: WebhookFormat) => { setFormat(next); setPicked((current) => ({ ...current, [preset]: next })) }
  const presetInfo = WEBHOOK_PRESET_INFO[preset]
  const fixedHeader = Boolean(presetInfo.headerName) && !presetInfo.headerEditable
  const usesSecret = kind !== "webhook" || presetInfo.usesSecret
  // Log platforms check their own header, so only a generic webhook can be signed.
  const signs = kind === "webhook" && signRequests && preset === "generic"
  const clearDrafts = () => { setUrl(""); setHeaderValue("") }
  // Taking back "Remove the stored secret" also restores how the stored secret is used.
  const keepStoredSecret = () => { setClearSecret(false); setSignRequests(channel?.signRequests ?? false) }
  // A preset brings its own header name and default format; the stored secret is never shown.
  const choosePreset = (next: WebhookPreset) => {
    const info = WEBHOOK_PRESET_INFO[next]
    setPreset(next)
    setFormat(picked[next] ?? (next === "generic" ? "envelope-v1" : info.formats[0]!))
    setHeaderName((next === stored.preset && channel?.headerName) || info.headerName || "")
    // An address and a secret typed for one platform are never saved for another.
    clearDrafts()
    if (clearSecret) keepStoredSecret()
    // Signing is left as it is: a preset without a secret hides it and the save leaves it out.
  }
  const [rows, setRows] = useState<RecipientRow[]>(
    channel?.recipients.length
      ? channel.recipients.map((recipient) => (recipient.type === "address" ? { type: "address", value: recipient.address } : { type: "group", value: recipient.groupId, displayName: recipient.displayName ?? null }))
      : [{ type: "address", value: "" }],
  )
  const recipients = buildRecipients(rows)
  // On edit, a stored secret counts unless it is being removed; the value itself is never shown.
  // It belongs to the stored address, so a new address or platform needs it again.
  const keptSecret = Boolean(channel?.hasSecret) && !clearSecret && preset === stored.preset && !url.trim()
  const hasSecretValue = Boolean(headerValue) || keptSecret
  // A stored signing key was never sent, so it does not become a header value.
  const signingKeyAsHeader = keptSecret && Boolean(channel?.signRequests) && !signs && !headerValue
  const needsPresetSecret = kind === "webhook" && fixedHeader && !hasSecretValue
  const headerPairIncomplete = kind === "webhook" && usesSecret && !clearSecret && !signs && Boolean(headerName.trim()) !== hasSecretValue
  const secretHint =
    kind !== "webhook" || !usesSecret
      ? null
      : needsPresetSecret
        ? ui("notifications.labelNeedsTheSecret", { label: uiKnown(presetInfo.label), secret: uiKnown(presetInfo.secret.label) })
        : clearSecret
          ? null
          : signingKeyAsHeader
            ? ui("notifications.theStoredSecretIsASigningKey")
          : signs && !hasSecretValue
        ? ui("notifications.requestSigningNeedsASecret")
        : !signs && hasSecretValue && !headerName.trim()
          ? ui("notifications.addAHeaderNameFor")
          : !signs && headerName.trim() && !hasSecretValue
            ? ui("notifications.addTheSecretValueFor")
            : null
  const needsUrl = (kind === "webhook" || kind === "teams") && (!editing || preset !== stored.preset)
  const valid = kind === "syslog" ? syslog.valid : kind === "email" ? recipients.length > 0 : kind === "local" ? true : (!needsUrl || Boolean(url.trim())) && (!signs || hasSecretValue) && !headerPairIncomplete && !needsPresetSecret && !(kind === "webhook" && signingKeyAsHeader)
  const save = useMutation({
    mutationFn: () => {
      if (!channel) {
        return notificationsApi.addChannel(tenant, {
          kind,
          includeActor,
          title: title.trim() || undefined,
          ...(kind === "syslog" ? syslog.request() : kind === "email"
            ? { recipients }
            : {
                url: url.trim(),
                ...(kind === "webhook"
                  ? usesSecret
                    ? { preset, format, headerName: headerName.trim() || undefined, headerValue: headerValue || undefined, signRequests: signs }
                    : { preset, format }
                  : {}),
              }),
        })
      }
      const body: UpdateChannelBody = actorChoices[kind] === undefined ? {} : { includeActor }
      if (title.trim() && title.trim() !== channel.title) body.title = title.trim()
      if (url.trim()) body.url = url.trim()
      if (kind === "webhook") {
        if (preset !== stored.preset) body.preset = preset
        // A new preset would otherwise start with its own default format.
        if (format !== stored.format || preset !== stored.preset) body.format = format
        if (!usesSecret) {
          // Sumo Logic takes no secret; the server removes a stored one.
        } else if (clearSecret) body.clearSecret = true
        else {
          if (!fixedHeader && headerName.trim() !== (channel.headerName ?? "")) body.headerName = headerName.trim()
          if (headerValue) body.headerValue = headerValue
          if (signs !== channel.signRequests) body.signRequests = signs
        }
      }
      if (kind === "email") body.recipients = recipients
      if (kind === "syslog") Object.assign(body, syslog.request())
      return notificationsApi.updateChannel(tenant, channel.id, body)
    },
    onSuccess: (result) => { toast(editing ? ui("notifications.channelSaved") : ui("notifications.channelAdded"), "success"); onSaved(result.channel) },
    // Syslog errors belong next to the field they are about; the others keep the toast.
    onError: (error) => (kind === "syslog" ? syslog.fail(error) : failed(error)),
  })
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? ui("notifications.editChannelTitle", { channelTitle: channel!.title }) : ui("notifications.addAChannel")}</DialogTitle>
          <DialogDescription>
            {editing
              ? kind === "syslog" ? ui("notifications.changesApplyToQueuedDeliveries") : ui("notifications.urlsAndSecretsAreNever")
              : ui("notifications.notificationsCarryNamesCountsStatuses")}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (valid) save.mutate() }}>
          {editing ? (
            <p className="text-sm text-gray-700">{ui("common.kind")} <Chip tone="neutral">{ui(CHANNEL_KIND_LABELS[kind])}</Chip></p>
          ) : (
            <label className="flex items-center gap-2 text-sm text-gray-700">
              {ui("common.kind")}
              <select className={selectClass} value={kind} onChange={(event) => { setKind(event.target.value as ChannelKind); clearDrafts() }}>
                <option value="teams">{ui("notifications.teamsChannelWorkflows")}</option>
                <option value="email">{ui("notifications.email")}</option>
                <option value="webhook">{ui("notifications.webhookHttpsPost")}</option>
                <option value="syslog">{ui("notifications.syslogOverTlsCollector")}</option>
              </select>
            </label>
          )}
          <label className="block text-sm text-gray-700">{editing ? ui("common.name") : ui("notifications.nameOptional")}<Input className="mt-1" maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
          {kind === "teams" && !editing && (
            <div className="space-y-1 rounded-2xl bg-gray-50 p-4 text-sm text-gray-700 dark:bg-gray-900">
              <p className="font-medium">{ui("notifications.getATeamsWorkflowsUrl")}</p>
              <ol className="list-decimal space-y-1 pl-5">
                <li>{ui("notifications.inTeamsOpenTheChannel")}</li>
                <li>{ui("notifications.chooseTheTemplatePostTo")}</li>
                <li>{ui("notifications.nameTheFlowPickThe")}</li>
                <li>{ui("notifications.copyTheUrlItShowsAnd")}</li>
              </ol>
            </div>
          )}
          {kind === "webhook" && <WebhookPresetPicker value={preset} onChange={choosePreset} />}
          {(kind === "webhook" || kind === "teams") && (
            <label className="block text-sm text-gray-700">
              {kind === "teams" ? ui("notifications.workflowsUrl") : ui("common.httpsUrl")}
              {/* Sumo Logic's address is its credential, so it is hidden like a secret. */}
              <Input className="mt-1" type={kind === "webhook" && preset === "sumo" ? "password" : "url"} autoComplete="off" required={needsUrl} maxLength={2000} placeholder={!needsUrl ? ui("notifications.leaveEmptyToKeepThe", { host: channel?.urlHost ?? ui("notifications.stored") }) : kind === "webhook" ? presetInfo.urlPlaceholder : "https://"} value={url} aria-describedby={kind === "webhook" ? "webhook-url-hint" : undefined} onChange={(event) => setUrl(event.target.value)} />
              {editing && kind === "teams" && <span className="mt-1 block text-xs text-gray-500">{ui("notifications.pasteANewWorkflowsUrl")}</span>}
              {kind === "webhook" && <span id="webhook-url-hint" className="mt-1 block text-xs text-gray-500">{uiKnown(presetInfo.hint)}</span>}
            </label>
          )}
          {kind === "webhook" && (
            <label className="block text-sm text-gray-700">
              {ui("notifications.bodyFormat")}
              <select name="format" className={`${selectClass} mt-1 block w-full`} value={format} aria-describedby="webhook-format-hint" onChange={(event) => pickFormat(event.target.value as WebhookFormat)}>
                {presetInfo.formats.map((entry) => <option key={entry} value={entry}>{uiKnown(WEBHOOK_FORMAT_INFO[entry].label)}</option>)}
              </select>
              <span id="webhook-format-hint" className="mt-1 block text-xs text-gray-500">{uiKnown(WEBHOOK_FORMAT_INFO[format].description)}</span>
            </label>
          )}
          {kind === "webhook" && !usesSecret && (
            <p className="rounded-2xl bg-gray-50 p-3 text-sm text-gray-700 dark:bg-gray-900">
              {ui("notifications.labelNeedsNoSecret", { label: uiKnown(presetInfo.label) })}
              </p>
          )}
          {kind === "webhook" && channel?.hasSecret && preset !== stored.preset && <p className="text-xs text-gray-500">{ui("notifications.savingRemovesTheSecret")}</p>}
          {kind === "webhook" && channel?.hasSecret && preset === stored.preset && Boolean(url.trim()) && !clearSecret && <p className="text-xs text-gray-500">{ui("notifications.aNewAddressNeedsTheSecret")}</p>}
          {kind === "webhook" && usesSecret && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm text-gray-700">
                  {fixedHeader ? ui("notifications.secretHeader") : preset === "generic" ? ui("common.secretHeaderNameOptional") : ui("notifications.secretHeaderName")}
                  <Input className="mt-1" maxLength={64} value={fixedHeader ? presetInfo.headerName ?? "" : headerName} readOnly={fixedHeader} aria-readonly={fixedHeader || undefined} disabled={clearSecret || signs} onChange={(event) => setHeaderName(event.target.value)} />
                </label>
                <label className="block text-sm text-gray-700">{uiKnown(presetInfo.secret.label)}<Input className="mt-1" type="password" autoComplete="off" maxLength={2000} value={headerValue} disabled={clearSecret} placeholder={keptSecret ? ui("notifications.leaveEmptyToKeepTheCurrent") : undefined} onChange={(event) => setHeaderValue(event.target.value)} /></label>
              </div>
              {presetInfo.secret.help && <p className="text-xs text-gray-500">{uiKnown(presetInfo.secret.help)}</p>}
              {/* Splunk and Datadog cannot do without one. */}
              {channel?.hasSecret && preset === stored.preset && !fixedHeader && (
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="size-4 accent-coral-600" checked={clearSecret} onChange={(event) => { if (!event.target.checked) return keepStoredSecret(); setClearSecret(true); setSignRequests(false); setHeaderValue("") }} />
                  {ui("notifications.removeTheStoredSecretAlso")}
                </label>
              )}
              {preset === "generic" && (
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="size-4 accent-coral-600" checked={signs} disabled={clearSecret} onChange={(event) => { setSignRequests(event.target.checked); if (!event.target.checked) setHeaderValue("") }} />
                  {ui("notifications.signRequestsWithTheSecret")}
                </label>
              )}
              {secretHint && <p className="text-xs text-amber-700" role="status">{secretHint}</p>}
              <p className="text-xs text-gray-500">{signs ? ui("notifications.theSecretIsOnlyUsed") : ui("notifications.theSecretValueIsStored")}</p>
            </>
          )}
          {kind === "syslog" && <SyslogChannelFields form={syslog} channel={channel} confirmPrivate={() => confirm(privateAddressConfirmation())} />}
          {kind === "syslog" && syslog.formError && <p className="text-sm text-red-700" role="alert">{uiKnown(syslog.formError)}</p>}
          {kind === "email" && (
            <>
              <RecipientRows tenant={tenant} rows={rows} onChange={setRows} />
              <p className="text-xs text-gray-500">{ui("notifications.mailIsSentThroughMicrosoft")}</p>
              {mailPermission?.granted === false && <p className="text-xs text-amber-700" role="status">{ui("notifications.yourSignInDoesNotCarry", { missing: mailPermission.missing.join(", "), setupSwitch: mailPermission.setupSwitch })}</p>}
              {groupWarning && rows.some((row) => row.type === "group") && <p className="text-xs text-amber-700" role="status">{groupWarning}</p>}
            </>
          )}
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" className="size-4 accent-coral-600" checked={includeActor} onChange={(event) => setActorChoices({ ...actorChoices, [kind]: event.target.checked })} />
            {ui("notifications.includeWhoMadeEachChange")}
          </label>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>{ui("common.cancel")}</Button>
            <Button type="submit" disabled={save.isPending || !valid}>{save.isPending ? ui("common.saving") : editing ? ui("notifications.saveChannel") : ui("notifications.addChannel")}</Button>
          </div>
        </form>
        {confirmDialog}
      </DialogContent>
    </Dialog>
  )
}

/** Why an alert cannot send right now, with a fix where there is one. */
interface AlertBlocker {
  message: string
  fix?: { label: string; run: () => Promise<unknown> }
  href?: { label: string; to: string }
}

/**
 * The reasons an enabled alert sends nothing today: change watching off for a service it
 * listens to, a missing audit log permission, a failed last check, or a signed out tenant.
 * Desktop watching does not apply while an Azure watcher owns the tenant.
 */
function useAlertBlockers(tenant: Tenant, data: NotificationsStatus, onChanged: () => void): (rule: Pick<NotificationRule, "enabled" | "eventTypes">) => AlertBlocker[] {
  const ui = useUiText()
  const auditLog = useOptionalPermission(tenant, "conditionalAccessWatching")
  const watch = data.auditWatch
  const turnOn = (body: { enabled?: boolean; conditionalAccessEnabled?: boolean }, success: string) => async () => {
    try {
      await notificationsApi.updateAuditWatch(tenant, body)
      toast(success, "success")
      onChanged()
    } catch (error) {
      failed(error)
    }
  }
  return (rule) => {
    if (!rule.enabled) return []
    if (watch?.externalWatcher) {
      if (rule.eventTypes.includes(MASS_CHANGE_EVENT) && data.watcherAlerts?.supportsMassChange === false) {
        return [{ message: ui("notifications.updateTheAzureWatcherForMass", { minimum: MASS_CHANGE_RUNBOOK_VERSION }) }]
      }
      return []
    }
    const blockers: AlertBlocker[] = []
    const intune = rule.eventTypes.includes("intune.change") || rule.eventTypes.includes(MASS_CHANGE_EVENT)
    const ca = rule.eventTypes.includes("entra.change")
    if (intune && !watch?.enabled) blockers.push({ message: ui("notifications.intuneChangeWatchingIsOffSo"), fix: { label: ui("notifications.turnOnIntuneWatching"), run: turnOn({ enabled: true }, ui("notifications.intuneChangeWatchingIsOn")) } })
    else if (intune && watch?.lastError) blockers.push({ message: ui("notifications.theLastIntuneCheckFailed", { lastError: uiKnown(watch.lastError) }), href: { label: ui("notifications.openChangeWatching"), to: ALERTS_TAB_HREF.watching } })
    if (ca && !watch?.conditionalAccess?.enabled) blockers.push({ message: ui("notifications.conditionalAccessChangeWatchingIsOff"), fix: { label: ui("notifications.turnOnConditionalAccessWatching"), run: turnOn({ conditionalAccessEnabled: true }, ui("notifications.conditionalAccessChangeWatchingIsOn")) } })
    else if (ca && auditLog?.granted === false) blockers.push({ message: ui("notifications.yourSignInDoesNotCarryMissingWhich", { missing: auditLog.missing.join(", ") }) })
    else if (ca && watch?.conditionalAccess?.lastError) blockers.push({ message: ui("notifications.theLastConditionalAccessCheck", { lastError: uiKnown(watch.conditionalAccess.lastError) }), href: { label: ui("notifications.openChangeWatching"), to: ALERTS_TAB_HREF.watching } })
    if ((intune || ca) && data.signedIn === false) blockers.push({ message: ui("notifications.thisComputerIsSignedOut"), href: { label: ui("notifications.openSignIn"), to: settingsHref("signin") } })
    return blockers
  }
}

function BlockerList({ blockers }: { blockers: AlertBlocker[] }) {
  const ui = useUiText()
  const [running, setRunning] = useState<string | null>(null)
  if (!blockers.length) return null
  return (
    <ul className="space-y-1.5 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100" role="status">
      {blockers.map((blocker) => (
        <li key={blocker.message} className="flex flex-wrap items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="flex-1">{blocker.message}</span>
          {blocker.fix && (
            <Button type="button" size="sm" variant="outline" disabled={running !== null} onClick={() => { setRunning(blocker.message); void blocker.fix!.run().finally(() => setRunning(null)) }}>
              {running === blocker.message ? ui("notifications.turningOn") : blocker.fix.label}
            </Button>
          )}
          {blocker.href && <Link className="font-medium underline underline-offset-2" to={blocker.href.to}>{blocker.href.label}</Link>}
        </li>
      ))}
    </ul>
  )
}

/** What the Azure watcher will not send, as whole sentences after the success message. */
function watcherNotes({ skipped = [], uncovered = [], desktopOnlySyslog = [], needsNewerRunbook = [] }: { skipped?: string[]; uncovered?: NotificationEventType[]; desktopOnlySyslog?: string[]; needsNewerRunbook?: string[] }): string[] {
  return [
    ...(desktopOnlySyslog.length ? [uiText("notifications.syslogChannelsStayOnThis")] : []),
    ...(needsNewerRunbook.length ? [uiText("notifications.leftOutUntilTheWatcher", { alerts: needsNewerRunbook.join(", "), minimum: MASS_CHANGE_RUNBOOK_VERSION })] : []),
    ...(skipped.length ? [uiText("notifications.leftOutInWholeOr", { skipped: skipped.join(", ") })] : []),
    ...(uncovered.length ? [uiText("notifications.theWatcherWillNotSend", { uncovered: uncovered.map((type) => uiText(EVENT_TYPE_LABELS[type] ?? type)).join(", ") })] : []),
  ]
}

/** Copies the alerts for the Azure watcher and says what the watcher will and will not send. */
function useCopyForWatcher(tenant: Tenant) {
  const ui = useUiText()
  return useMutation({
    mutationFn: () => notificationsApi.exportWatcherAlerts(tenant),
    onSuccess: async (result) => {
      if (result.document.alerts.length === 0) {
        toast([ui("notifications.noAlertSendsToA"), ...(result.desktopOnlySyslog?.length ? [ui("notifications.syslogChannelsStayOnThis")] : [])].join(" "), "error")
        return
      }
      try {
        await navigator.clipboard.writeText(result.json)
        toast([ui("notifications.alertsCopiedSaveThemAs"), ...watcherNotes(result)].join(" "), "success")
      } catch {
        toast(ui("notifications.theAlertsCouldNotBe"), "error")
      }
    },
    onError: failed,
  })
}

/**
 * While an Azure watcher owns the tenant: whether it runs the alerts on this page, from the
 * alerts hash in its last heartbeat. "Update watcher" writes them to the watcher's alerts.json,
 * which runbook 1.2.0 and later read on every run; older runbooks need one setup rerun first.
 */
function WatcherSyncCard({ tenant, data, onChanged }: { tenant: Tenant; data: NotificationsStatus; onChanged: () => void }) {
  const ui = useUiText()
  // Renders again every minute, so the card turns to "Not running" while it stays open without new data.
  const [, setMinute] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setMinute((minute) => minute + 1), 60_000)
    return () => clearInterval(timer)
  }, [])
  const copy = useCopyForWatcher(tenant)
  const check = useMutation({
    mutationFn: () => notificationsApi.runWatcherCheck(tenant),
    onSuccess: (result) => { if (result.error) toast(ui("notifications.theWatcherHeartbeatCouldNot", { error: uiKnown(result.error) }), "error"); onChanged() },
    onError: failed,
  })
  const push = useMutation({
    mutationFn: () => notificationsApi.pushWatcherAlerts(tenant),
    onSuccess: (result) => {
      toast([ui("notifications.alertsSentToTheAzure"), ...watcherNotes(result)].join(" "), "success")
      onChanged()
    },
    onError: (error) => { failed(error); onChanged() },
  })
  const pause = useMutation({
    mutationFn: () => notificationsApi.pauseWatcher(tenant),
    onSuccess: () => { toast(ui("notifications.pauseSentToTheAzure"), "success"); onChanged() },
    onError: (error) => { failed(error); onChanged() },
  })
  const auto = useMutation({
    mutationFn: (on: boolean) => notificationsApi.pushWatcherAlerts(tenant, { auto: on, write: on }),
    onSuccess: (_result, on) => { toast(on ? ui("notifications.theWatcherNowGetsYour") : ui("notifications.theWatcherGetsYourAlerts"), "success"); onChanged() },
    onError: (error) => { failed(error); onChanged() },
  })
  const denied = useTenantAccess(tenant.credentials?.tenantId).reason("config.edit")
  if (!data.auditWatch?.externalWatcher) return null
  const sync = data.watcherAlerts
  const current = sync?.current ?? "none"
  const reported = sync?.reported ?? null
  const checkedAt = data.auditWatch.watcherCheck?.checkedAt
  const oldRunbook = sync?.readsAlertsFile === false || sync?.supportsAlertsV2 === false
  const lastRunAt = data.auditWatch.watcherCheck?.lastRunAt ?? null
  const sentAndWaiting = Boolean(sync?.pushedHash && sync.pushedHash === current && reported !== current)
  // A run after the update that still reports other alerts did not take them: say so instead of waiting forever.
  const ranWithout = sentAndWaiting && Boolean(lastRunAt && sync?.pushedAt && Date.parse(lastRunAt) > Date.parse(sync.pushedAt))
  const sentNotRun = sentAndWaiting && !ranWithout
  const failedAfterPush = Boolean(sync?.error && (!sync.pushedAt || (sync.errorAt ?? "") > sync.pushedAt))
  const stale = watcherStale(data.auditWatch.watcherCheck)
  // A stale heartbeat says nothing about what the watcher runs now, so it comes first.
  const state: { tone: "success" | "warning" | "neutral"; chip: string; text: string } =
    sync?.reportedState === "paused" && (sync.paused || reported === current)
      ? { tone: "neutral", chip: ui("common.paused"), text: ui("notifications.theWatcherStillChecksIn") }
    : stale
      ? { tone: "warning", chip: ui("notifications.notRunning"), text: lastRunAt ? ui("notifications.theWatcherLastRanLast", { lastRunAt: formatTime(lastRunAt) }) : ui("notifications.theWatcherHasNotWritten") }
    : oldRunbook
      ? { tone: "warning", chip: ui("notifications.needsASetupRerun"), text: ui("notifications.theWatcherRunsRunbookRunbook", { runbookVersion: sync?.runbookVersion }) }
      : ranWithout
        ? { tone: "warning", chip: ui("notifications.notUsingTheUpdate"), text: `${sync?.source === "setup"
            ? ui("notifications.theWatcherRanLastRunAtAfter", { lastRunAt: formatTime(lastRunAt!) })
            : reported === "none"
              ? ui("notifications.theWatcherRanLastRun", { lastRunAt: formatTime(lastRunAt!) })
              : ui("notifications.theWatcherRanLastRunAt", { lastRunAt: formatTime(lastRunAt!) })} ${ui("notifications.itMayNotBeAble")}` }
      : sentNotRun
        ? { tone: "neutral", chip: ui("notifications.waitingForItsNextRun"), text: ui("notifications.theseAlertsWereSentTo", { pushedAt: formatTime(sync!.pushedAt!) }) }
        : !checkedAt || reported === null
          ? { tone: "neutral", chip: ui("common.unknown"), text: checkedAt ? ui("notifications.theAzureWatcherHasNotSaid") : ui("notifications.theAzureWatcherHasNot") }
          : reported === "unreadable"
            ? { tone: "warning", chip: ui("notifications.needsAnUpdate"), text: ui("notifications.theAzureWatcherCannotRead") }
            : reported === current
              ? { tone: "success", chip: ui("common.upToDate"), text: ui("notifications.theAzureWatcherRunsThe") }
              : { tone: "warning", chip: ui("notifications.needsAnUpdate"), text: reported === "none" ? ui("notifications.theAzureWatcherHasNo") : ui("notifications.theAzureWatcherRunsOlder") }
  return (
    <Tile aria-labelledby="notifications-watcher-sync-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="notifications-watcher-sync-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
          <Cloud className="h-4 w-4 text-gray-500" aria-hidden="true" />
          {ui("notifications.azureWatcher")}
        </h3>
        <Chip tone={state.tone}>{state.chip}</Chip>
      </div>
      <p className="text-sm text-gray-600">{ui("notifications.anAzureWatcherOwnsChangeAlerts")} {state.text} <DocsLink section="alerts-in-the-watcher">{ui("notifications.alertsInTheWatcher")}</DocsLink></p>
      {sync?.lastError && <p className="text-sm text-red-700" role="alert">{uiKnown(sync.lastError)}</p>}
      {failedAfterPush && <p className="text-sm text-red-700" role="alert">{ui("notifications.theLastUpdateDidNot", { error: uiKnown(sync!.error) })}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" title={denied} disabled={!!denied || push.isPending || pause.isPending || !data.licensed} onClick={() => push.mutate()}><RotateCw className="h-4 w-4" aria-hidden="true" />{push.isPending ? ui("notifications.updating") : sync?.paused ? ui("notifications.resumeWatcher") : ui("notifications.updateWatcher")}</Button>
        <Button type="button" size="sm" variant="outline" title={denied} disabled={!!denied || pause.isPending || push.isPending || sync?.paused} onClick={() => pause.mutate()}><Pause className="h-4 w-4" aria-hidden="true" />{pause.isPending ? ui("notifications.pausing") : ui("notifications.pauseWatcher")}</Button>
        <Button type="button" size="sm" variant="outline" title={denied} disabled={!!denied || copy.isPending || !data.licensed} onClick={() => copy.mutate()}><Copy className="h-4 w-4" aria-hidden="true" />{ui("notifications.copyForAzureWatcher")}</Button>
        <Button type="button" size="sm" variant="ghost" disabled={check.isPending || !data.licensed} onClick={() => check.mutate()}>{check.isPending ? ui("common.checking") : ui("common.checkNow")}</Button>
        {checkedAt && <span className="text-xs text-gray-500">{ui("common.checkedCheckedAt", { checkedAt: formatTime(checkedAt) })}</span>}
      </div>
      <label className="flex items-start gap-2 text-sm text-gray-700">
        <input type="checkbox" className="mt-0.5 size-4 accent-coral-600" checked={sync?.auto ?? false} title={denied} disabled={!!denied || auto.isPending || pause.isPending || sync?.paused || !data.licensed} onChange={(event) => auto.mutate(event.target.checked)} />
        <span>{ui("notifications.updateTheWatcherWheneverIts")}<span className="block text-xs text-gray-500">{ui("notifications.writesTheAlertsToAlerts")}</span></span>
      </label>
    </Tile>
  )
}

function RulesTile({ tenant, data, plan, prefill, onPrefillUsed, onChanged }: { tenant: Tenant; data: NotificationsStatus; plan: Plan | null; prefill: AlertDraft | null; onPrefillUsed: () => void; onChanged: () => void }) {
  const ui = useUiText()
  const { rules, channels, licensed } = data
  const [adding, setAdding] = useState<AlertDraft | null>(null)
  const [editing, setEditing] = useState<NotificationRule | null>(null)
  const [copying, setCopying] = useState(false)
  const otherTenants = useTenants().filter((candidate) => candidate.credentials?.tenantId && candidate.credentials.tenantId !== tenant.credentials?.tenantId)
  const blockersOf = useAlertBlockers(tenant, data, onChanged)
  const known = new Set(channels.map((channel) => channel.id))
  const channelTitle = (id: string) => channels.find((channel) => channel.id === id)?.title ?? ui("notifications.removedChannel")
  const denied = useTenantAccess(tenant.credentials?.tenantId).reason("config.edit")
  const copyForWatcher = useCopyForWatcher(tenant)
  useEffect(() => {
    if (prefill && licensed) {
      setAdding(prefill)
      onPrefillUsed()
    }
  }, [prefill, licensed])
  return (
    <Tile aria-labelledby="notifications-rules-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="notifications-rules-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <Siren className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("common.alerts")}
          </h3>
          <p className="max-w-3xl text-sm text-gray-700">{ui("notifications.whichEventsGoWhereNarrowed")} <DocsLink section="alerts">{ui("notifications.howAlertsWork")}</DocsLink></p>
        </div>
        <div className="flex flex-wrap gap-2">
          <SetupWizardButton tenant={tenant} data={data} onChanged={onChanged} />
          <Button type="button" variant="ghost" size="sm" title={denied} disabled={!!denied || !licensed || rules.length === 0 || copyForWatcher.isPending} onClick={() => copyForWatcher.mutate()}><Copy className="h-4 w-4" aria-hidden="true" />{ui("notifications.copyForAzureWatcher")}</Button>
          {otherTenants.length > 0 && (
            <Button type="button" variant="ghost" size="sm" title={denied} disabled={!!denied || !licensed || rules.length === 0} onClick={() => setCopying(true)}>
              <Building2 className="h-4 w-4" aria-hidden="true" />{ui("notifications.copyToOtherTenants")}
              {!canUse(plan, "portfolio") && plan !== null && <PlanBadge feature="portfolio" />}
            </Button>
          )}
          <Button type="button" size="sm" disabled={!licensed} onClick={() => setAdding({})}><Plus className="h-4 w-4" aria-hidden="true" />{ui("notifications.addAlert")}</Button>
        </div>
      </div>
      {rules.length === 0 && (
        <p className="text-sm text-gray-600">
          {ui("notifications.noAlertsYetTheSetup")}
        </p>
      )}
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {rules.map((rule) => (
          <RuleRow key={rule.id} tenant={tenant} rule={rule} licensed={licensed} blockers={blockersOf(rule)} onChanged={onChanged} onEdit={() => setEditing(rule)} channelTitle={channelTitle} removedChannels={rule.channelIds.filter((id) => !known.has(id)).length} syslogNote={syslogNoteFor(rule, channels, Boolean(data.auditWatch?.externalWatcher))} />
        ))}
      </ul>
      {adding && <RuleDialog tenant={tenant} data={data} draft={adding} open onClose={() => setAdding(null)} onSaved={() => { setAdding(null); onChanged() }} onChannelAdded={onChanged} />}
      {editing && <RuleDialog tenant={tenant} data={data} rule={editing} open onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged() }} onChannelAdded={onChanged} />}
      {copying && <CopyAlertsDialog tenant={tenant} rules={rules} tenants={otherTenants} plan={plan} onClose={() => setCopying(false)} />}
    </Tile>
  )
}

/** describeConditions in the interface language: the alert's conditions as independent clauses, or null when it has none. */
function conditionsText(conditions: AlertConditions | null | undefined): string | null {
  if (!conditions || !hasConditions(conditions)) return null
  const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(` ${uiText("notifications.or")} `)
  const { changeTypes, categories, policyNames, policyNameMatch, settingNames, excludeActors } = conditions
  return [
    ...(changeTypes.length ? [uiText("notifications.changeTypesOnly", { changeTypes: changeTypes.map((type) => uiText(CHANGE_TYPE_TEXT[type].name)).join(", ") })] : []),
    ...(categories.length ? [uiText("notifications.categoriesCategories", { categories: categories.join(", ") })] : []),
    ...(policyNames.length ? [policyNameMatch === "exact" ? uiText("notifications.policiesNamedNames", { names: quoted(policyNames) }) : uiText("notifications.policyNamesContainingNames", { names: quoted(policyNames) })] : []),
    ...(settingNames.length ? [uiText("notifications.changedSettingsContainingNames", { names: quoted(settingNames) })] : []),
    ...(excludeActors.length ? [uiText("notifications.notByActors", { actors: excludeActors.join(", ") })] : []),
  ].join("; ")
}

const watchesChanges = (types: NotificationEventType[]) => types.some((type) => type === "intune.change" || type === "entra.change")

function RuleRow({ tenant, rule, licensed, blockers, onChanged, onEdit, channelTitle, removedChannels, syslogNote }: { tenant: Tenant; rule: NotificationRule; licensed: boolean; blockers: AlertBlocker[]; onChanged: () => void; onEdit: () => void; channelTitle: (id: string) => string; removedChannels: number; syslogNote?: string | null }) {
  const ui = useUiText()
  const update = useMutation({ mutationFn: (enabled: boolean) => notificationsApi.updateRule(tenant, rule.id, { enabled }), onSuccess: onChanged, onError: failed })
  const revoke = useMutation({ mutationFn: () => notificationsApi.revokeRule(tenant, rule.id), onSuccess: () => { toast(ui("notifications.alertRemoved"), "success"); onChanged() }, onError: failed })
  const test = useMutation({
    mutationFn: () => notificationsApi.testRule(tenant, rule.id),
    onSuccess: (result) => {
      const failures = result.results.filter((entry) => !entry.ok)
      toast(failures.length ? ui("notifications.testFailedForFailures", { failures: failures.map((entry) => `${entry.channelTitle}: ${uiKnown(entry.error) ?? ui("common.unknownError")}`).join("; ") }) : ui("notifications.testAlertSentToResults", { results: result.results.map((entry) => entry.channelTitle).join(", ") }), failures.length ? "error" : "success")
      onChanged()
    },
    onError: failed,
  })
  const liveChannels = rule.channelIds.length - removedChannels
  const changes = watchesChanges(rule.eventTypes)
  const narrowed = changes ? conditionsText(rule.conditions) : null
  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={rule.enabled ? "success" : "neutral"}>{rule.enabled ? ui("common.on") : ui("common.off")}</Chip>
        <span className="font-medium text-gray-900">{rule.title}</span>
        <Chip tone={rule.minSeverity === "critical" ? "danger" : rule.minSeverity === "warning" ? "warning" : "neutral"}>{ui(SEVERITY_TEXT[rule.minSeverity].andAbove)}</Chip>
        {changes && rule.delivery === "each" && <Chip tone="neutral">{ui("notifications.oneAlertPerChange")}</Chip>}
        {blockers.length > 0 && <Chip tone="warning">{ui("notifications.notSendingChanges")}</Chip>}
        {removedChannels > 0 && <Chip tone="warning">{ui("notifications.countRemovedChannels", { count: removedChannels })}</Chip>}
        {liveChannels === 0 && <Chip tone="danger">{ui("notifications.sendsNowhere")}</Chip>}
      </div>
      <p className="text-sm text-gray-600">{rule.eventTypes.map((type) => ui(EVENT_TYPE_LABELS[type] ?? type)).join(", ")}</p>
      {rule.eventTypes.includes(MASS_CHANGE_EVENT) && rule.massChange && (
        <p className="text-xs text-gray-600">
          {rule.massChange.deleted && rule.massChange.changed ? ui("notifications.massDeletedOrChanged", { deleted: rule.massChange.deleted, changed: rule.massChange.changed })
            : rule.massChange.deleted ? ui("notifications.massDeleted", { deleted: rule.massChange.deleted })
              : ui("notifications.massChanged", { changed: rule.massChange.changed ?? 0 })}
        </p>
      )}
      {narrowed && <p className="text-sm text-gray-600">{ui("notifications.changesNarrowed", { narrowed })}</p>}
      <p className="text-sm text-gray-500">{rule.channelIds.length ? ui("notifications.toChannels", { channels: rule.channelIds.map(channelTitle).join(", ") }) : ui("notifications.toNoChannels")}</p>
      {syslogNote && <p className="text-xs text-gray-600">{syslogNote}</p>}
      <BlockerList blockers={blockers} />
      {(removedChannels > 0 || liveChannels === 0) && <p className="text-xs text-amber-700" role="status">{ui("notifications.editTheAlertToPick")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => update.mutate(!rule.enabled)} disabled={!licensed || update.isPending}>{rule.enabled ? ui("common.turnOff") : ui("common.turnOn")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onEdit} disabled={!licensed}><Pencil className="h-4 w-4" aria-hidden="true" />{ui("common.edit")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => test.mutate()} disabled={!licensed || test.isPending || liveChannels === 0}>{test.isPending ? ui("common.sending") : ui("common.sendTest")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => revoke.mutate()} disabled={revoke.isPending}><Trash2 className="h-4 w-4" aria-hidden="true" />{ui("common.remove")}</Button>
      </div>
    </li>
  )
}

/** Event types a new rule cannot pick: shown disabled so they never look functional. Stored rules that already contain them still render in RuleRow. */
const INERT_EVENT_TYPES: ReadonlySet<NotificationEventType> = new Set(["test", "health.finding"])

/** Event types grouped the way admins think about them, so the picker scans instead of sprawling. */
const EVENT_TYPE_GROUPS: Array<{ label: UiKey; types: NotificationEventType[] }> = [
  { label: uiSource("common.backups"), types: ["backup.failed", "backup.warning", "backup.succeeded", "backup.missed"] },
  { label: uiSource("notifications.restoresAndDrift"), types: ["restore.completed", "restore.partial", "restore.failed", "drift.detected"] },
  { label: uiSource("notifications.policyChanges"), types: ["intune.change", MASS_CHANGE_EVENT, "entra.change"] },
  { label: uiSource("notifications.expiringAndWatcher"), types: ["credential.expiring", "watcher.stale", "health.finding", "test"] },
]

const EVENT_TYPE_NOTES: Partial<Record<NotificationEventType, UiKey>> = {
  test: uiSource("notifications.sentFromAChannelSend"),
  "watcher.stale": uiSource("notifications.whileAnAzureWatcherOwns"),
  "backup.missed": uiSource("notifications.aSlotMissedWhileTenuvault"),
  "health.finding": uiSource("notifications.configuredOnTheHealthReview"),
}

/** The label of a change type, its name in a condition, and the label inside a sentence. */
const CHANGE_TYPE_TEXT: Record<AuditChangeType, { label: UiKey; name: UiKey; phrase: UiKey }> = {
  created: { label: uiSource("common.created"), name: uiSource("common.createdInline"), phrase: uiSource("common.createdInline") },
  updated: { label: uiSource("common.updated"), name: uiSource("common.updatedInline"), phrase: uiSource("common.updatedInline") },
  deleted: { label: uiSource("common.deleted"), name: uiSource("common.deletedInline"), phrase: uiSource("common.deletedInline") },
  assigned: { label: uiSource("common.assigned"), name: uiSource("notifications.assigned"), phrase: uiSource("notifications.assigned") },
  unassigned: { label: uiSource("common.unassigned"), name: uiSource("common.unassignedInline"), phrase: uiSource("common.unassignedInline") },
  changed: { label: uiSource("notifications.otherChanges"), name: uiSource("common.changedInline"), phrase: uiSource("notifications.otherChangesInline") },
}

const pillClass = (on: boolean) =>
  `inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition-colors focus-visible:outline focus-visible:outline-2 disabled:cursor-not-allowed disabled:opacity-50 ${on ? "border-transparent bg-primary text-primary-foreground" : "border-gray-200 text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-900"}`

/** One entry per line, trimmed, empty lines dropped. */
const lines = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)

/** Adds a line to a one-per-line list unless it is already there (ignoring case). */
const addLine = (value: string, entry: string) => (lines(value).some((line) => line.toLowerCase() === entry.toLowerCase()) ? value : [...lines(value), entry].join("\n"))

/** A new alert's starting values: from a template, or from "Alert me about this policy" elsewhere in the app. */
export interface AlertDraft {
  title?: string
  eventTypes?: NotificationEventType[]
  minSeverity?: NotificationSeverity
  delivery?: AlertDelivery
  conditions?: Partial<AlertConditions> | null
  massChange?: MassChangeThresholds | null
}

const PICKABLE_TYPES = NOTIFICATION_EVENT_TYPES.filter((type) => !INERT_EVENT_TYPES.has(type) && type !== MASS_CHANGE_EVENT)

/** Starting points for a first alert. Each fills the dialog; everything stays editable. */
export const ALERT_TEMPLATES: Array<{ id: string; label: UiKey; draft: AlertDraft }> = [
  { id: "backups", label: uiSource("notifications.backupProblems"), draft: { title: "Backup problems", eventTypes: ["backup.failed", "backup.warning", "backup.missed", "restore.failed", "restore.partial"], minSeverity: "info", delivery: "digest", conditions: null } }, // i18n-ignore: the draft title is stored
  { id: "intune", label: uiSource("notifications.everyIntuneChangeOneBy"), draft: { title: "Intune changes", eventTypes: ["intune.change"], minSeverity: "info", delivery: "each", conditions: null } }, // i18n-ignore: the draft title is stored
  { id: "mass-change", label: uiSource("notifications.massIntunePolicyChange"), draft: { title: "Mass Intune policy change", eventTypes: [MASS_CHANGE_EVENT], minSeverity: "critical", massChange: DEFAULT_MASS_CHANGE } }, // i18n-ignore: the draft title is stored
  { id: "compliance", label: uiSource("notifications.compliancePolicyChanges"), draft: { title: "Compliance policy changes", eventTypes: ["intune.change"], minSeverity: "info", delivery: "each", conditions: { categories: ["Compliance"], changeTypes: ["updated", "deleted", "unassigned"] } } }, // i18n-ignore: the draft title is stored
  { id: "ca", label: uiSource("notifications.conditionalAccessChanges"), draft: { title: "Conditional Access changes", eventTypes: ["entra.change"], minSeverity: "info", delivery: "each", conditions: null } }, // i18n-ignore: the draft title is stored
  { id: "deletions", label: uiSource("notifications.deletionsAndRemovedAssignments"), draft: { title: "Deletions and removed assignments", eventTypes: ["intune.change", "entra.change"], minSeverity: "info", delivery: "each", conditions: { changeTypes: ["deleted", "unassigned"] } } }, // i18n-ignore: the draft title is stored
  { id: "critical", label: uiSource("notifications.everythingCritical"), draft: { title: "Critical events", eventTypes: [...PICKABLE_TYPES], minSeverity: "critical", delivery: "digest", conditions: null } }, // i18n-ignore: the draft title is stored
]

/** A search box over suggestions; picking one hands it to `onPick`. */
function SuggestionPicker({ items, placeholder, empty, onPick }: { items: Array<{ value: string; hint?: string }>; placeholder: string; empty: string; onPick: (value: string) => void }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const needle = query.trim().toLowerCase()
  const matches = needle ? items.filter((item) => item.value.toLowerCase().includes(needle)).slice(0, 8) : []
  if (items.length === 0) return <p className="text-xs text-gray-500">{empty}</p>
  return (
    <div className="space-y-1.5">
      <Input value={query} maxLength={200} placeholder={placeholder} onChange={(event) => setQuery(event.target.value)} aria-label={placeholder} />
      {matches.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {matches.map((item) => (
            <li key={`${item.value}|${item.hint ?? ""}`}>
              <button type="button" className={pillClass(false)} onClick={() => { onPick(item.value); setQuery("") }} title={item.hint}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />{item.value}{item.hint && <span className="text-xs text-gray-500">{item.hint}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {needle && matches.length === 0 && <p className="text-xs text-gray-500">{ui("notifications.noMatchTypeTheName")}</p>}
    </div>
  )
}

function RuleDialog({ tenant, data, rule, draft, open, onClose, onSaved, onChannelAdded }: { tenant: Tenant; data: NotificationsStatus; rule?: NotificationRule; draft?: AlertDraft; open: boolean; onClose: () => void; onSaved: () => void; onChannelAdded: () => void }) {
  const ui = useUiText()
  const channels = data.channels
  const editing = Boolean(rule)
  const known = new Set(channels.map((channel) => channel.id))
  // Types a rule can no longer pick stay on the rule untouched when it is edited.
  const keptInert = (rule?.eventTypes ?? []).filter((type) => INERT_EVENT_TYPES.has(type))
  const start: AlertDraft = rule ? { title: rule.title, eventTypes: rule.eventTypes, minSeverity: rule.minSeverity, delivery: rule.delivery, conditions: rule.conditions, massChange: rule.massChange } : draft ?? {}
  const [title, setTitle] = useState(start.title ?? "")
  const [eventTypes, setEventTypes] = useState<NotificationEventType[]>((start.eventTypes ?? ["backup.failed"]).filter((type) => !INERT_EVENT_TYPES.has(type)))
  const [minSeverity, setMinSeverity] = useState<NotificationSeverity>(start.minSeverity ?? "info")
  const [channelIds, setChannelIds] = useState<string[]>(rule ? rule.channelIds.filter((id) => known.has(id)) : channels.filter((channel) => channel.enabled).map((channel) => channel.id).slice(0, 1))
  const [changeTypes, setChangeTypes] = useState<AuditChangeType[]>(start.conditions?.changeTypes ?? [])
  const [categories, setCategories] = useState<string[]>(start.conditions?.categories ?? [])
  const [policyNames, setPolicyNames] = useState((start.conditions?.policyNames ?? []).join("\n"))
  const [policyExact, setPolicyExact] = useState(start.conditions?.policyNameMatch === "exact")
  const [settingNames, setSettingNames] = useState((start.conditions?.settingNames ?? []).join("\n"))
  const [excludeActors, setExcludeActors] = useState((start.conditions?.excludeActors ?? []).join("\n"))
  const [delivery, setDelivery] = useState<AlertDelivery>(start.delivery ?? "digest")
  const [deletedThreshold, setDeletedThreshold] = useState((start.massChange ?? DEFAULT_MASS_CHANGE).deleted?.toString() ?? "")
  const [changedThreshold, setChangedThreshold] = useState((start.massChange ?? DEFAULT_MASS_CHANGE).changed?.toString() ?? "")
  const [massChangeTypes, setMassChangeTypes] = useState<MassChangeType[]>((start.massChange ?? DEFAULT_MASS_CHANGE).changeTypes)
  const [addingChannel, setAddingChannel] = useState(false)
  const [preview, setPreview] = useState<AlertPreview | null>(null)
  const applyTemplate = (template: AlertDraft) => {
    setTitle(template.title ?? "")
    const thresholds = template.massChange ?? DEFAULT_MASS_CHANGE
    setDeletedThreshold(thresholds.deleted?.toString() ?? "")
    setChangedThreshold(thresholds.changed?.toString() ?? "")
    setMassChangeTypes(thresholds.changeTypes)
    setEventTypes(template.eventTypes ?? [])
    setMinSeverity(template.minSeverity ?? "info")
    setDelivery(template.delivery ?? "digest")
    setChangeTypes(template.conditions?.changeTypes ?? [])
    setCategories(template.conditions?.categories ?? [])
    setPolicyNames((template.conditions?.policyNames ?? []).join("\n"))
    setPolicyExact(template.conditions?.policyNameMatch === "exact")
    setSettingNames((template.conditions?.settingNames ?? []).join("\n"))
    setExcludeActors((template.conditions?.excludeActors ?? []).join("\n"))
    setPreview(null)
  }
  const changes = watchesChanges(eventTypes)
  const mass = eventTypes.includes(MASS_CHANGE_EVENT)
  const { status: cloudBackupStatus } = useCloudBackup(mass ? tenant : null)
  const thresholds = mass ? parseMassChange({ deleted: Number(deletedThreshold), changed: Number(changedThreshold), changeTypes: massChangeTypes }) : null
  const intune = eventTypes.includes("intune.change")
  const ca = eventTypes.includes("entra.change")
  const watch = data.auditWatch
  // Saving a change alert while its watching is off offers to switch watching on with it.
  const watchingOff: WatchedService[] = [...((intune || mass) && !watch?.externalWatcher && !watch?.enabled ? ["intune" as const] : []), ...(ca && !watch?.externalWatcher && !watch?.conditionalAccess?.enabled ? ["conditionalAccess" as const] : [])]
  const [turnOnWatching, setTurnOnWatching] = useState(true)
  const categoryList = useQuery({ queryKey: ["notifications-audit-categories", tenant.credentials?.tenantId], queryFn: () => notificationsApi.listAuditCategories(tenant), staleTime: 60 * 60_000, enabled: open && intune && !!tenant.credentials?.tenantId })
  const suggestions = useQuery({ queryKey: ["notifications-alert-suggestions", tenant.credentials?.tenantId], queryFn: () => notificationsApi.listAlertSuggestions(tenant), staleTime: 10 * 60_000, enabled: open && changes && !!tenant.credentials?.tenantId })
  const valid = eventTypes.length + keptInert.length > 0 && channelIds.length > 0 && (!mass || Boolean(thresholds))
  const conditions = (): AlertConditions | null => {
    if (!changes) return null
    const value: AlertConditions = { changeTypes, categories: intune ? categories : [], policyNames: lines(policyNames), settingNames: lines(settingNames), excludeActors: lines(excludeActors) }
    if (policyExact && value.policyNames.length) value.policyNameMatch = "exact"
    return value.changeTypes.length + value.categories.length + value.policyNames.length + value.settingNames.length + value.excludeActors.length ? value : null
  }
  const save = useMutation({
    mutationFn: async () => {
      const body = { title: title.trim() || undefined, eventTypes: [...eventTypes, ...keptInert], minSeverity, channelIds, conditions: conditions(), delivery: changes ? delivery : "digest" as const, ...(mass || rule?.massChange ? { massChange: thresholds } : {}) }
      if (rule) await notificationsApi.updateRule(tenant, rule.id, body)
      else await notificationsApi.addRule(tenant, { ...body, mode: "immediate" })
      // The alert is saved now. Turning watching on is a second step: its failure must not
      // leave the dialog open, where saving again would add the alert twice.
      if (!turnOnWatching || !watchingOff.length) return { watching: null as string | null }
      try {
        await notificationsApi.updateAuditWatch(tenant, { ...(watchingOff.includes("intune") ? { enabled: true } : {}), ...(watchingOff.includes("conditionalAccess") ? { conditionalAccessEnabled: true } : {}) })
        return { watching: null }
      } catch (error) {
        return { watching: error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed") }
      }
    },
    onSuccess: ({ watching }) => {
      if (watching) {
        toast(editing
          ? ui("notifications.alertSavedButChangeWatching", { error: watching })
          : ui("notifications.alertAddedButChangeWatching", { error: watching }), "error")
      } else if (turnOnWatching && watchingOff.length) {
        const services = serviceList(watchingOff)
        toast(editing ? ui("notifications.alertSavedAndServicesChange", { services }) : ui("notifications.alertAddedAndServicesChange", { services }), "success")
      } else toast(editing ? ui("notifications.alertSaved") : ui("notifications.alertAdded"), "success")
      onSaved()
    },
    onError: failed,
  })
  const check = useMutation({
    mutationFn: () => notificationsApi.previewRule(tenant, { eventTypes, minSeverity, conditions: conditions(), delivery, massChange: thresholds }),
    onSuccess: setPreview,
    onError: failed,
  })
  const toggleEvent = (type: NotificationEventType, checked: boolean) => { setPreview(null); setEventTypes((current) => (checked ? [...current, type] : current.filter((entry) => entry !== type))) }
  const toggleChannel = (id: string, checked: boolean) => setChannelIds((current) => (checked ? [...current, id] : current.filter((entry) => entry !== id)))
  const toggleChangeType = (type: AuditChangeType) => { setPreview(null); setChangeTypes((current) => (current.includes(type) ? current.filter((entry) => entry !== type) : [...current, type])) }
  const toggleCategory = (name: string) => { setPreview(null); setCategories((current) => (current.some((entry) => entry.toLowerCase() === name.toLowerCase()) ? current.filter((entry) => entry.toLowerCase() !== name.toLowerCase()) : [...current, name])) }
  const availableCategories = [...new Set([...(categoryList.data?.categories ?? []), ...categories])]
  const policyItems = (suggestions.data?.policies ?? []).filter((policy) => (policy.service === "intune" ? intune : ca)).map((policy) => ({ value: policy.name, hint: uiKnown(policy.type) }))
  const settingItems = (suggestions.data?.settings ?? []).map((value) => ({ value }))
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? ui("notifications.editRuleTitle", { ruleTitle: rule!.title }) : ui("notifications.addAnAlert")}</DialogTitle>
          <DialogDescription>{ui("notifications.pickTheEventsTheLowest")}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (valid) save.mutate() }}>
          {!editing && (
            <div className="space-y-1.5">
              <p className="text-sm text-gray-700" id="alert-templates">{ui("notifications.startFrom")}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="alert-templates">
                {ALERT_TEMPLATES.map((template) => (
                  <button key={template.id} type="button" className={pillClass(title === template.draft.title)} aria-pressed={title === template.draft.title} onClick={() => applyTemplate(template.draft)}>{ui(template.label)}</button>
                ))}
              </div>
            </div>
          )}
          <label className="block text-sm text-gray-700">{editing ? ui("common.name") : ui("notifications.nameOptional")}<Input className="mt-1" maxLength={120} value={title} placeholder={ui("notifications.forExampleCompliancePolicyChanges")} onChange={(event) => setTitle(event.target.value)} /></label>
          <fieldset className="space-y-3">
            <legend className="text-sm text-gray-700">{ui("notifications.eventTypes")}</legend>
            {EVENT_TYPE_GROUPS.map((group, index) => (
              <div key={index} className="space-y-1.5">
                <p className="text-xs font-medium text-gray-600" id={`event-group-${index}`}>{ui(group.label)}</p>
                <div className="grid gap-1.5 sm:grid-cols-2" role="group" aria-labelledby={`event-group-${index}`}>
                  {group.types.map((type) => {
                    const inert = INERT_EVENT_TYPES.has(type)
                    const note = EVENT_TYPE_NOTES[type]
                    const kept = keptInert.includes(type)
                    return (
                      <label key={type} className={inert ? "flex items-center gap-2 text-sm text-gray-400" : "flex items-center gap-2 text-sm text-gray-700"}>
                        <input type="checkbox" className="size-4 accent-coral-600" disabled={inert} checked={kept || (!inert && eventTypes.includes(type))} onChange={(event) => toggleEvent(type, event.target.checked)} />
                        <span>
                          {ui(EVENT_TYPE_LABELS[type])}
                          {note && <span className="text-gray-500"> ({ui(note)})</span>}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
            <p className="text-xs text-gray-500">{ui("notifications.greyedOutTypesCannotBe")}</p>
          </fieldset>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <label className="flex items-center gap-2 text-gray-700">
              {ui("common.minimumSeverity")}
              <select className={selectClass} value={minSeverity} onChange={(event) => { setPreview(null); setMinSeverity(event.target.value as NotificationSeverity) }}>
                {SEVERITIES.map((severity) => <option key={severity} value={severity}>{ui(SEVERITY_TEXT[severity].label)}</option>)}
              </select>
            </label>
          </div>
          {mass && (
            <fieldset className="space-y-3 rounded-2xl border border-gray-200 p-4 dark:border-gray-800">
              <legend className="px-1 text-sm font-medium text-gray-900">{ui("notifications.massChangeThresholds")}</legend>
              <p className="text-sm text-gray-600">{ui("notifications.sendACriticalAlertWhen")}</p>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-sm text-gray-700">{ui("notifications.deletedPolicies")}
                  <Input className="mt-1" type="number" min={1} max={MAX_MASS_CHANGE_THRESHOLD} step={1} value={deletedThreshold} onChange={(event) => { setPreview(null); setDeletedThreshold(event.target.value) }} />
                </label>
                <label className="text-sm text-gray-700">{ui("notifications.changedPolicies")}
                  <Input className="mt-1" type="number" min={1} max={MAX_MASS_CHANGE_THRESHOLD} step={1} value={changedThreshold} onChange={(event) => { setPreview(null); setChangedThreshold(event.target.value) }} />
                </label>
              </div>
              <p className="text-sm text-gray-700" id="mass-change-types">{ui("notifications.countAsChanged")}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="mass-change-types">
                {MASS_CHANGE_TYPES.map((type) => (
                  <button key={type} type="button" className={pillClass(massChangeTypes.includes(type))} aria-pressed={massChangeTypes.includes(type)} disabled={!changedThreshold} onClick={() => {
                    setPreview(null)
                    setMassChangeTypes((current) => current.includes(type) ? current.filter((entry) => entry !== type) : [...current, type])
                  }}>{ui(CHANGE_TYPE_TEXT[type].label)}</button>
                ))}
              </div>
              <p className="text-xs text-gray-600">{ui("notifications.backupComparisonsCountCreations")} <DocsLink section="mass-intune-policy-change">{ui("notifications.massChangeAlertGuide")}</DocsLink></p>
              <p className="text-xs text-gray-600">{ui("notifications.eachAuditCheckReadsUpTo")}</p>
              {cloudBackupStatus && cloudRunbookNeedsUpgrade(cloudBackupStatus.runbookVersion, MASS_CHANGE_CLOUD_RUNBOOK_VERSION) && (
                <p className="text-sm text-amber-800 dark:text-amber-300">{ui("notifications.cloudBackupRunbookNeedsUpgrade", { version: cloudBackupStatus.runbookVersion, minimum: MASS_CHANGE_CLOUD_RUNBOOK_VERSION })}</p>
              )}
            </fieldset>
          )}
          {mass && !changes && (
            <div className="space-y-2">
              <Button type="button" variant="outline" size="sm" disabled={check.isPending || !thresholds || data.signedIn === false} onClick={() => check.mutate()}><Search className="h-4 w-4" aria-hidden="true" />{check.isPending ? ui("notifications.readingTheAuditLogs") : ui("notifications.checkTheLast7Days")}</Button>
              {preview && <PreviewResult preview={preview} />}
            </div>
          )}
          {changes && (
            <fieldset className="space-y-3 rounded-2xl border border-gray-200 p-4 dark:border-gray-800">
              <legend className="px-1 text-sm font-medium text-gray-900">{ui("notifications.whichChanges")}</legend>
              <p className="text-xs text-gray-500">{ui("notifications.leaveEverythingEmptyToSend")} <DocsLink section="which-changes-an-alert-sends">{ui("notifications.aboutTheseFilters")}</DocsLink></p>
              <div className="space-y-1.5">
                <p className="text-sm text-gray-700" id="alert-change-types">{ui("notifications.changeTypes")}</p>
                <div className="flex flex-wrap gap-2" role="group" aria-labelledby="alert-change-types">
                  {CHANGE_TYPES.map((type) => (
                    <button key={type} type="button" className={pillClass(changeTypes.includes(type))} aria-pressed={changeTypes.includes(type)} onClick={() => toggleChangeType(type)}>{ui(CHANGE_TYPE_TEXT[type].label)}</button>
                  ))}
                </div>
                <p className="text-xs text-gray-500">{changeTypes.length === 0 ? ui("notifications.allChangeTypesAreSent") : ui("notifications.onlyChangeTypes", { changeTypes: changeTypes.map((type) => ui(CHANGE_TYPE_TEXT[type].phrase)).join(", ") })}</p>
              </div>
              {intune && (
                <div className="space-y-1.5">
                  <p className="text-sm text-gray-700" id="alert-categories">{ui("notifications.intuneCategories")}</p>
                  {categoryList.isLoading && <p className="text-sm text-gray-500">{ui("notifications.loadingTheCategoriesIntuneReports")}</p>}
                  <div className="flex flex-wrap gap-2" role="group" aria-labelledby="alert-categories">
                    {availableCategories.map((name) => {
                      const on = categories.some((entry) => entry.toLowerCase() === name.toLowerCase())
                      return <button key={name} type="button" className={pillClass(on)} aria-pressed={on} title={name} onClick={() => toggleCategory(name)}>{categoryLabel(name)}</button>
                    })}
                  </div>
                  <p className="text-xs text-gray-500">{categories.length === 0 ? ui("notifications.allCategoriesAreSent") : ui("notifications.onlyCategories", { categories: categories.map(categoryLabel).join(", ") })}{" "}{ui("notifications.conditionalAccessChangesHaveNo")}</p>
                </div>
              )}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span id="alert-policy-names-label" className="text-sm text-gray-700">{policyExact ? ui("notifications.policyNamesAreExactly") : ui("notifications.policyNamesContain")}</span>
                  <div role="radiogroup" aria-label={ui("notifications.howPolicyNamesMatch")} className="flex gap-1">
                    {([[false, ui("notifications.contains")], [true, ui("notifications.exactName")]] as const).map(([exact, label]) => (
                      <button key={label} type="button" role="radio" aria-checked={policyExact === exact} className={pillClass(policyExact === exact)} onClick={() => { setPreview(null); setPolicyExact(exact) }}>{label}</button>
                    ))}
                  </div>
                </div>
                <label className="block text-sm text-gray-700">
                  <textarea aria-labelledby="alert-policy-names-label" className="mt-1 block w-full rounded-2xl border border-gray-200 bg-white px-3 py-2 text-sm dark:bg-input/30" rows={3} maxLength={4000} value={policyNames} placeholder={ui("notifications.onePerLineForExampleWindows")} onChange={(event) => { setPreview(null); setPolicyNames(event.target.value) }} />
                </label>
                <SuggestionPicker
                  items={policyItems}
                  placeholder={ui("notifications.searchThePoliciesOfThe")}
                  empty={suggestions.isLoading ? ui("notifications.loadingThePoliciesOfThe") : ui("notifications.noBackupToPickPolicies")}
                  onPick={(name) => { setPreview(null); setPolicyNames((current) => addLine(current, name)) }}
                />
                <span className="block text-xs text-gray-500">{policyExact
                  ? ui("notifications.aChangeCountsOnlyWhen")
                  : ui("notifications.aChangeCountsWhenIts")}</span>
              </div>
              <div className="space-y-1.5">
                <label className="block text-sm text-gray-700">
                  {ui("notifications.changedSettingsContain")}
                  <textarea className="mt-1 block w-full rounded-2xl border border-gray-200 bg-white px-3 py-2 text-sm dark:bg-input/30" rows={3} maxLength={4000} value={settingNames} placeholder={ui("notifications.onePerLineForExample")} onChange={(event) => { setPreview(null); setSettingNames(event.target.value) }} />
                </label>
                <SuggestionPicker
                  items={settingItems}
                  placeholder={ui("notifications.searchSettingsSeenInRecent")}
                  empty={ui("notifications.noChangedSettingsSeenIn")}
                  onPick={(name) => { setPreview(null); setSettingNames((current) => addLine(current, name)) }}
                />
                <span className="block text-xs text-gray-500">{ui("notifications.onlyUpdatesNameTheSettings")}</span>
              </div>
              <label className="block text-sm text-gray-700">
                {ui("notifications.neverAlertForChangesBy")}
                <textarea className="mt-1 block w-full rounded-2xl border border-gray-200 bg-white px-3 py-2 text-sm dark:bg-input/30" rows={2} maxLength={4000} value={excludeActors} placeholder={ui("notifications.onePerLineAUser")} onChange={(event) => { setPreview(null); setExcludeActors(event.target.value) }} />
                <span className="mt-1 block text-xs text-gray-500">{ui("notifications.exactMatchesIgnoringCaseUseful")}</span>
              </label>
              <div className="space-y-1.5">
                <p className="text-sm text-gray-700" id="alert-delivery">{ui("notifications.howToSend")}</p>
                <div className="space-y-1.5" role="radiogroup" aria-labelledby="alert-delivery">
                  <label className="flex items-start gap-2 text-sm text-gray-700">
                    <input type="radio" name="alert-delivery" className="mt-0.5 size-4 accent-coral-600" checked={delivery === "digest"} onChange={() => { setPreview(null); setDelivery("digest") }} />
                    <span>{ui("notifications.oneSummaryPerCheck")}<span className="block text-xs text-gray-500">{ui("notifications.allMatchingChangesFromOne")}</span></span>
                  </label>
                  <label className="flex items-start gap-2 text-sm text-gray-700">
                    <input type="radio" name="alert-delivery" className="mt-0.5 size-4 accent-coral-600" checked={delivery === "each"} onChange={() => { setPreview(null); setDelivery("each") }} />
                    <span>{ui("notifications.oneAlertPerChange")}<span className="block text-xs text-gray-500">{ui("notifications.eachChangeInItsOwn", { max: MAX_EACH_PER_CHECK })}</span></span>
                  </label>
                </div>
              </div>
              <div className="space-y-2 rounded-2xl bg-gray-50 p-3 dark:bg-gray-900">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={check.isPending || data.signedIn === false} onClick={() => check.mutate()}><Search className="h-4 w-4" aria-hidden="true" />{check.isPending ? ui("notifications.readingTheAuditLogs") : ui("notifications.checkTheLast7Days")}</Button>
                  <span className="text-xs text-gray-500">{data.signedIn === false ? ui("notifications.signInToThisTenant") : ui("notifications.readsTheAuditLogsAnd")}</span>
                </div>
                {preview && <PreviewResult preview={preview} />}
              </div>
            </fieldset>
          )}
          <fieldset className="space-y-1.5">
            <legend className="text-sm text-gray-700">{ui("notifications.sendTo")}</legend>
            {channels.map((channel) => (
              <label key={channel.id} className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" className="size-4 accent-coral-600" checked={channelIds.includes(channel.id)} onChange={(event) => toggleChannel(channel.id, event.target.checked)} />
                {channel.title} <span className="text-gray-500">{channel.enabled ? `(${ui(CHANNEL_KIND_LABELS[channel.kind])})` : ui("notifications.kindOff", { kind: ui(CHANNEL_KIND_LABELS[channel.kind]) })}</span>
              </label>
            ))}
            {channels.length === 0 && <p className="text-sm text-gray-500">{ui("notifications.noChannelYetAddOne")}</p>}
            <Button type="button" size="sm" variant="ghost" onClick={() => setAddingChannel(true)}><Plus className="h-4 w-4" aria-hidden="true" />{ui("notifications.addAChannel")}</Button>
            {rule && rule.channelIds.some((id) => !known.has(id)) && <p className="text-xs text-amber-700">{ui("notifications.removedChannelsAreDroppedFrom")}</p>}
          </fieldset>
          {watchingOff.length > 0 && (
            <label className="flex items-start gap-2 rounded-2xl bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
              <input type="checkbox" className="mt-0.5 size-4 accent-coral-600" checked={turnOnWatching} onChange={(event) => setTurnOnWatching(event.target.checked)} />
              <span>{ui("notifications.alsoTurnOnServicesChange", { services: serviceList(watchingOff), missingServices: serviceList(watchingOff, "disjunction") })}</span>
            </label>
          )}
          {!valid && <p className="text-sm text-gray-500">{ui("notifications.pickAtLeastOneEvent")}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>{ui("common.cancel")}</Button>
            <Button type="submit" disabled={save.isPending || !valid}>{save.isPending ? ui("common.saving") : editing ? ui("notifications.saveAlert") : ui("notifications.addAlert")}</Button>
          </div>
        </form>
        {addingChannel && (
          <ChannelDialog
            tenant={tenant}
            open
            onClose={() => setAddingChannel(false)}
            onSaved={(channel) => {
              setAddingChannel(false)
              if (channel) setChannelIds((current) => (current.includes(channel.id) ? current : [...current, channel.id]))
              onChannelAdded()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function PreviewResult({ preview }: { preview: AlertPreview }) {
  const ui = useUiText()
  const read = preview.services.reduce((sum, entry) => sum + entry.changes, 0)
  const label = (service: WatchedService) => serviceList([service])
  return (
    <div className="space-y-2 text-sm" role="status">
      <p className="text-gray-700">
        {ui("notifications.countChangesInTheLast", { count: read, days: preview.days })}{" "}
        {preview.total === 0 ? ui("notifications.thisAlertWouldHaveSent") : ui("notifications.thisAlertWouldHaveSentCount", { count: preview.total })}
      </p>
      {preview.services.filter((entry) => entry.error || entry.capped).map((entry) => (
        <p key={entry.service} className="text-xs text-amber-700">{entry.error ? `${label(entry.service)}: ${uiKnown(entry.error)}` : ui("notifications.serviceOnlyTheFirstRead", { service: label(entry.service), read: entry.read })}</p>
      ))}
      {preview.messages.length > 0 && (
        <ul className="space-y-1">
          {preview.messages.map((message, index) => (
            <li key={`${message.occurredAt}-${index}`} className="flex flex-wrap items-center gap-2">
              <Chip tone={message.severity === "critical" ? "danger" : message.severity === "warning" ? "warning" : "neutral"}>{ui(SEVERITY_TEXT[message.severity].name)}</Chip>
              <span className="text-gray-900">{message.title}</span>
              <span className="text-xs text-gray-500">{formatTime(message.occurredAt)}{message.changes > 1 ? ` · ${ui("notifications.countChanges", { count: message.changes })}` : ""}</span>
            </li>
          ))}
        </ul>
      )}
      {preview.total > preview.messages.length && <p className="text-xs text-gray-500">{ui("notifications.andCountMore", { count: preview.total - preview.messages.length })}</p>}
    </div>
  )
}

/** MSP: copies alerts to other connected tenants; channels are matched there by kind. */
function CopyAlertsDialog({ tenant, rules, tenants, plan, onClose }: { tenant: Tenant; rules: NotificationRule[]; tenants: Tenant[]; plan: Plan | null; onClose: () => void }) {
  const ui = useUiText()
  const [ruleIds, setRuleIds] = useState<string[]>(rules.map((rule) => rule.id))
  const [targetIds, setTargetIds] = useState<string[]>([])
  const { forTenant } = useTenantAccess(tenants.map(candidate => candidate.credentials!.tenantId))
  const allowed = canUse(plan, "portfolio")
  const copy = useMutation({ mutationFn: () => notificationsApi.copyRules(tenant, ruleIds, targetIds), onError: failed })
  const toggle = (list: string[], set: (next: string[]) => void, id: string, on: boolean) => set(on ? [...list, id] : list.filter((entry) => entry !== id))
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{ui("notifications.copyAlertsToOtherTenants")}</DialogTitle>
          <DialogDescription>{ui("notifications.eachCopySendsToThe")}</DialogDescription>
        </DialogHeader>
        {!allowed && plan !== null && <UpgradeNote feature="portfolio" />}
        {copy.data ? (
          <div className="space-y-3 text-sm">
            {copy.data.results.map((result) => (
              <div key={result.tenantId} className="rounded-2xl bg-gray-50 p-3 dark:bg-gray-900">
                <p className="font-medium text-gray-900">{result.tenantName}</p>
                <p className="text-gray-600">{result.created.length ? ui("notifications.copiedCreated", { created: result.created.join(", ") }) : ui("notifications.nothingCopied")}{result.skipped.length ? ` ${ui("notifications.alreadyThereSkipped", { skipped: result.skipped.join(", ") })}` : ""}</p>
                {result.withoutChannels.length > 0 && <p className="text-amber-700">{ui("notifications.turnedOffUntilThatTenant", { withoutChannels: result.withoutChannels.join(", ") })}</p>}
                {result.full.length > 0 && <p className="text-amber-700">{ui("notifications.notCopiedTheTenantAlready", { full: result.full.join(", ") })}</p>}
              </div>
            ))}
            <div className="flex justify-end"><Button type="button" onClick={onClose}>{ui("common.done")}</Button></div>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); copy.mutate() }}>
            <fieldset className="space-y-1.5">
              <legend className="text-sm text-gray-700">{ui("common.alerts")}</legend>
              {rules.map((rule) => (
                <label key={rule.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="size-4 accent-coral-600" checked={ruleIds.includes(rule.id)} onChange={(event) => toggle(ruleIds, setRuleIds, rule.id, event.target.checked)} />
                  {rule.title}
                </label>
              ))}
            </fieldset>
            <fieldset className="space-y-1.5">
              <legend className="text-sm text-gray-700">{ui("notifications.copyTo")}</legend>
              {tenants.map((candidate) => (
                <label key={candidate.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="size-4 accent-coral-600" disabled={!!forTenant(candidate.credentials!.tenantId, "config.edit")} checked={targetIds.includes(candidate.credentials!.tenantId)} onChange={(event) => toggle(targetIds, setTargetIds, candidate.credentials!.tenantId, event.target.checked)} />
                  {candidate.name}
                </label>
              ))}
            </fieldset>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" onClick={onClose}>{ui("common.cancel")}</Button>
              <Button type="submit" disabled={!allowed || targetIds.some(id => forTenant(id, "config.edit")) || copy.isPending || ruleIds.length === 0 || targetIds.length === 0}>{copy.isPending ? ui("common.copying") : ui("notifications.copyAlerts")}</Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

const SKIPPED_POLL = {
  off: uiSource("notifications.changeWatchingIsOffTurn"),
  external: uiSource("notifications.anAzureWatcherOwnsChangeAlertsFor"),
  busy: uiSource("notifications.aPollIsAlreadyRunning"),
} as const

/** Change alerts that send to a syslog collector, which only this computer can reach. */
function syslogChangeAlertTitles(data: NotificationsStatus): string[] {
  const syslog = new Set(data.channels.filter((channel) => channel.kind === "syslog" && channel.enabled).map((channel) => channel.id))
  return data.rules.filter((rule) => rule.enabled && rule.eventTypes.some((type) => type === "intune.change" || type === MASS_CHANGE_EVENT || type === "entra.change") && rule.channelIds.some((id) => syslog.has(id))).map((rule) => rule.title)
}

function AuditWatchTile({ tenant, auditWatch, licensed, onChanged, syslogChangeAlerts }: { tenant: Tenant; auditWatch: AuditWatch | null; licensed: boolean; onChanged: () => void; syslogChangeAlerts: string[] }) {
  const ui = useUiText()
  const [enabled, setEnabled] = useState(false)
  const [caEnabled, setCaEnabled] = useState(false)
  const [intervalMinutes, setIntervalMinutes] = useState(15)
  const [categories, setCategories] = useState<string[]>([])
  const [ignoreOwnChanges, setIgnoreOwnChanges] = useState(true)
  const [includeActor, setIncludeActor] = useState(false)
  const [externalWatcher, setExternalWatcher] = useState(false)

  // Reset the form only when the stored settings change. A poll refreshes lastPollAt and
  // the watermark, which must not discard unsaved edits.
  const stored = JSON.stringify({
    enabled: auditWatch?.enabled ?? false,
    caEnabled: auditWatch?.conditionalAccess?.enabled ?? false,
    intervalMinutes: auditWatch?.intervalMinutes ?? 15,
    categories: auditWatch?.categories ?? [],
    ignoreOwnChanges: auditWatch?.ignoreOwnChanges ?? true,
    includeActor: auditWatch?.includeActor ?? false,
    externalWatcher: auditWatch?.externalWatcher ?? false,
  })
  useEffect(() => {
    const next = JSON.parse(stored) as { enabled: boolean; caEnabled: boolean; intervalMinutes: number; categories: string[]; ignoreOwnChanges: boolean; includeActor: boolean; externalWatcher: boolean }
    setEnabled(next.enabled)
    setCaEnabled(next.caEnabled)
    setIntervalMinutes(next.intervalMinutes)
    setCategories(next.categories)
    setIgnoreOwnChanges(next.ignoreOwnChanges)
    setIncludeActor(next.includeActor)
    setExternalWatcher(next.externalWatcher)
  }, [stored])

  const auditLogPermission = useOptionalPermission(tenant, "conditionalAccessWatching")
  const savedOn = Boolean(auditWatch?.enabled || auditWatch?.conditionalAccess?.enabled)
  // Without entitlement the only save allowed is turning watching off, through the free revoke action.
  const turningOff = !licensed && savedOn && !enabled && !caEnabled
  const save = useMutation({
    mutationFn: () =>
      !licensed
        ? notificationsApi.revokeAuditWatch(tenant)
        : notificationsApi.updateAuditWatch(tenant, { enabled, conditionalAccessEnabled: caEnabled, intervalMinutes, categories, ignoreOwnChanges, ...(includeActor !== (auditWatch?.includeActor ?? false) ? { includeActor } : {}), externalWatcher }),
    onSuccess: () => { toast(ui("notifications.changeWatchingSaved"), "success"); onChanged() },
    onError: failed,
  })
  // Poll now reads the saved settings, so it waits for watching to be saved on and owned by this computer.
  const pollBlocked = !savedOn ? SKIPPED_POLL.off : auditWatch?.externalWatcher ? SKIPPED_POLL.external : null
  const poll = useMutation({
    mutationFn: () => notificationsApi.runAuditWatch(tenant),
    onSuccess: (result) => {
      if (result.skipped) toast(ui(SKIPPED_POLL[result.skipped]), "info")
      else if (result.error) toast(ui("notifications.pollFailedError", { error: uiKnown(result.error) }), "error")
      else toast(result.changes > 0 ? ui("notifications.countChangesFoundQueuedQueued", { count: result.changes, queued: result.enqueued }) : ui("notifications.noNewChangesFound"), "success")
      onChanged()
    },
    onError: failed,
  })
  const checkWatcher = useMutation({
    mutationFn: () => notificationsApi.runWatcherCheck(tenant),
    onSuccess: (result) => {
      if (result.error) toast(ui("notifications.theWatcherHeartbeatCouldNot", { error: uiKnown(result.error) }), "error")
      else toast(result.stale ? ui("notifications.theAzureWatcherHasNotRun") : ui("notifications.theAzureWatcherRanRecently"), result.stale ? "error" : "success")
      onChanged()
    },
    onError: failed,
  })
  const watching: WatchedService[] = [...(auditWatch?.enabled ? ["intune" as const] : []), ...(auditWatch?.conditionalAccess?.enabled ? ["conditionalAccess" as const] : [])]
  const check = auditWatch?.watcherCheck

  return (
    <Tile aria-labelledby="notifications-audit-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="notifications-audit-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
            <Shield className="h-4 w-4 text-gray-500" aria-hidden="true" />
            {ui("common.changeWatching")}
          </h3>
          <p className="max-w-3xl text-sm text-gray-700">{ui("notifications.readsTheAuditLogsYou")} <DocsLink section="change-watching">{ui("notifications.changeWatchingGuide")}</DocsLink></p>
        </div>
        <Chip tone={watching.length ? "success" : "neutral"}>{watching.length ? ui("notifications.watchingServices", { services: serviceList(watching) }) : ui("common.off")}</Chip>
      </div>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (licensed || turningOff) save.mutate() }}>
        <fieldset className="space-y-2">
          <legend className="text-sm text-gray-700">{ui("notifications.servicesWhileTenuvaultIsRunning")}</legend>
          <div className="grid gap-3 md:grid-cols-2">
            <ServiceCard
              title={ui("common.intune")}
              description={ui("notifications.theIntuneAuditLogConfiguration")}
              requirement={ui("notifications.usesThePermissionsTenuvaultAlready")}
              checked={enabled}
              disabled={!licensed && !auditWatch?.enabled}
              onChange={setEnabled}
              lastPollAt={auditWatch?.enabled ? auditWatch.lastPollAt : null}
              lastError={auditWatch?.enabled ? auditWatch.lastError : null}
            />
            <ServiceCard
              title={ui("common.conditionalAccess")}
              description={ui("notifications.policiesNamedLocationsAndAuthentication")}
              requirement={ui("notifications.needsTheDelegatedAuditlogRead")}
              permission={auditLogPermission}
              checked={caEnabled}
              disabled={!licensed && !auditWatch?.conditionalAccess?.enabled}
              onChange={setCaEnabled}
              lastPollAt={auditWatch?.conditionalAccess?.enabled ? auditWatch.conditionalAccess.lastPollAt : null}
              lastError={auditWatch?.conditionalAccess?.enabled ? auditWatch.conditionalAccess.lastError : null}
            />
          </div>
        </fieldset>
        {!licensed && savedOn && <p className="text-xs text-gray-500" role="note">{ui("notifications.thisTenantNoLongerIncludes")}</p>}
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm text-gray-800">
            <input type="checkbox" className="size-4 accent-coral-600" checked={externalWatcher} disabled={!licensed} onChange={(event) => setExternalWatcher(event.target.checked)} />
            {ui("notifications.anAzureWatcherOwnsChange")}
          </label>
          <p className="text-xs text-gray-500">{ui("notifications.withThisOnDesktopPolling", { hours: WATCHER_STALE_HOURS })}</p>
          {externalWatcher && syslogChangeAlerts.length > 0 && (
            <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-200" role="status">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{ui("notifications.syslogGetsNoChangesFromAzure", { alerts: syslogChangeAlerts.join(", ") })}</span>
            </p>
          )}
          {auditWatch?.externalWatcher && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-sm">
              {!check && <span className="text-gray-500">{ui("notifications.theWatcherHeartbeatHasNot")}</span>}
              {check && !check.error && (
                <Chip tone={watcherStale(check) ? "danger" : "success"}>{check.lastRunAt ? ui("notifications.azureWatcherLastRanLast", { lastRunAt: formatTime(check.lastRunAt) }) : ui("notifications.noWatcherHeartbeatFound")}</Chip>
              )}
              {check?.error && <span className="text-red-700" role="status">{ui("notifications.heartbeatCouldNotBeRead", { error: uiKnown(check.error) })}</span>}
              {check && <span className="text-xs text-gray-500">{ui("common.checkedCheckedAt", { checkedAt: formatTime(check.checkedAt) })}</span>}
              <Button type="button" size="sm" variant="ghost" disabled={!licensed || checkWatcher.isPending} onClick={() => checkWatcher.mutate()}>{checkWatcher.isPending ? ui("common.checking") : ui("common.checkNow")}</Button>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2 text-gray-700">
            {ui("notifications.checkEvery")}
            <select className={selectClass} value={intervalMinutes} disabled={!licensed} onChange={(event) => setIntervalMinutes(Number(event.target.value))}>
              {INTERVALS.map((minutes) => (
                <option key={minutes} value={minutes}>{minutes >= 60 ? ui("common.countHours", { count: minutes / 60 }) : ui("notifications.countMinutes", { count: minutes })}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-gray-700">
            <input type="checkbox" className="size-4 accent-coral-600" checked={ignoreOwnChanges} disabled={!licensed} onChange={(event) => setIgnoreOwnChanges(event.target.checked)} />
            {ui("notifications.ignoreChangesMadeByTenuvault")}
          </label>
          <label className="flex items-center gap-2 text-gray-700">
            <input type="checkbox" className="size-4 accent-coral-600" checked={includeActor} disabled={!licensed} onChange={(event) => setIncludeActor(event.target.checked)} />
            {ui("notifications.includeWhoMadeEachChangeFor")}
          </label>
        </div>
        <p className="text-xs text-gray-500">{ui("notifications.setActorVisibilityForEach")}</p>
        {enabled && <CategoryPicker tenant={tenant} selected={categories} disabled={!licensed} onChange={setCategories} />}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={save.isPending || (!licensed && !turningOff)}>{save.isPending ? ui("common.saving") : ui("notifications.saveChangeWatching")}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => poll.mutate()} disabled={!licensed || poll.isPending || !savedOn || !!auditWatch?.externalWatcher} aria-describedby={pollBlocked ? "notifications-poll-blocked" : undefined}>{poll.isPending ? ui("notifications.polling") : ui("notifications.pollNow")}</Button>
        </div>
        {pollBlocked && <p id="notifications-poll-blocked" className="text-xs text-gray-500">{ui(pollBlocked)}</p>}
      </form>
    </Tile>
  )
}

/** One watched service: its switch, what it reads, what it needs, and its last poll. */
function ServiceCard({ title, description, requirement, checked, disabled, onChange, lastPollAt, lastError, permission }: { title: string; description: string; requirement: string; checked: boolean; disabled: boolean; onChange: (next: boolean) => void; lastPollAt: string | null; lastError: string | null; permission?: OptionalPermissionStatus | null }) {
  const ui = useUiText()
  return (
    <label className={`flex gap-3 rounded-2xl border p-4 transition-colors ${checked ? "border-gray-900 bg-gray-50 dark:border-gray-200 dark:bg-gray-900" : "border-gray-200 dark:border-gray-800"} ${disabled ? "opacity-60" : "cursor-pointer"}`}>
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-coral-600" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="space-y-1">
        <span className="block text-sm font-medium text-gray-900">{title}</span>
        <span className="block text-sm text-gray-600">{description}</span>
        <span className="block text-xs text-gray-500">{requirement}</span>
        {permission?.granted === true && <span className="block text-xs text-green-700">{ui("notifications.permissionsIsGrantedInYour", { permissions: permission.permissions.join(", ") })}</span>}
        {permission?.granted === false && <span className="block text-xs text-amber-700" role="status">{ui("notifications.notGrantedInYourSign", { missing: permission.missing.join(", ") })}</span>}
        {lastPollAt && !lastError && <span className="block text-xs text-gray-500">{ui("notifications.lastPollLastPollAt", { lastPollAt: formatTime(lastPollAt) })}</span>}
        {lastError && <span className="block text-xs text-red-700" role="status">{ui("notifications.lastPollFailedLastError", { lastError: uiKnown(lastError) })}</span>}
      </span>
    </label>
  )
}

/**
 * The audit categories to watch, picked from the names Intune reports. Nothing picked means
 * every category. A saved name Intune does not report (typed by hand in an earlier version)
 * stays visible so it can be removed: it would otherwise silently match nothing.
 */
function CategoryPicker({ tenant, selected, disabled, onChange }: { tenant: Tenant; selected: string[]; disabled: boolean; onChange: (next: string[]) => void }) {
  const ui = useUiText()
  const known = useQuery({ queryKey: ["notifications-audit-categories", tenant.credentials?.tenantId], queryFn: () => notificationsApi.listAuditCategories(tenant), staleTime: 60 * 60_000, enabled: !!tenant.credentials?.tenantId })
  const available = known.data?.categories ?? []
  const lower = new Set(available.map((name) => name.toLowerCase()))
  // Judged only against the list Intune reported: while it loads, or with the built-in list, a name could look unknown wrongly.
  const unknown = known.data?.source === "graph" ? selected.filter((name) => !lower.has(name.toLowerCase())) : []
  // With only the built-in list, a saved name it lacks may still be a newer Intune category: keep it selectable, unflagged.
  const unconfirmed = known.data?.source === "known" ? selected.filter((name) => !lower.has(name.toLowerCase())) : []
  const isOn = (name: string) => selected.some((entry) => entry.toLowerCase() === name.toLowerCase())
  const toggle = (name: string) => onChange(isOn(name) ? selected.filter((entry) => entry.toLowerCase() !== name.toLowerCase()) : [...selected, name])
  const pill = (on: boolean) =>
    `inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition-colors focus-visible:outline focus-visible:outline-2 disabled:cursor-not-allowed disabled:opacity-50 ${on ? "border-transparent bg-primary text-primary-foreground" : "border-gray-200 text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-900"}`
  return (
    <fieldset className="space-y-2">
      <legend className="flex flex-wrap items-baseline gap-2 text-sm text-gray-700">
        {ui("notifications.auditCategories")}
        <span className="text-xs text-gray-500">{selected.length === 0 ? ui("notifications.allCategoriesAreWatched") : ui("notifications.selectedCountPickedOnlyThese", { selectedCount: selected.length })}</span>
      </legend>
      {known.isLoading && <p className="text-sm text-gray-500">{ui("notifications.loadingTheCategoriesIntuneReports")}</p>}
      <div className="flex flex-wrap gap-2">
        {available.map((name) => (
          <button key={name} type="button" className={pill(isOn(name))} aria-pressed={isOn(name)} disabled={disabled} onClick={() => toggle(name)} title={name}>
            {categoryLabel(name)}
          </button>
        ))}
        {unconfirmed.map((name) => (
          <button key={`saved-${name}`} type="button" className={pill(true)} aria-pressed={true} disabled={disabled} onClick={() => toggle(name)} title={name}>
            {categoryLabel(name)}
          </button>
        ))}
        {unknown.map((name) => (
          <button key={`unknown-${name}`} type="button" className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" disabled={disabled} onClick={() => toggle(name)} aria-label={ui("notifications.removeNameNotAnIntune", { name })}>
            {name} <span className="text-xs">{ui("notifications.notAnIntuneCategory")}</span> <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ))}
      </div>
      {selected.length > 0 && (
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => onChange([])}>{ui("notifications.watchAllCategories")}</Button>
      )}
      {known.data?.source === "known" && <p className="text-xs text-gray-500">{ui("notifications.intuneCouldNotBeAsked")}</p>}
      {unknown.length > 0 && <p className="text-xs text-amber-700" role="status">{ui("notifications.aSavedCategoryIsNot")}</p>}
    </fieldset>
  )
}
