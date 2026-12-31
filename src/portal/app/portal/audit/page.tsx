"use client"

import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { ErrorPanel } from "@desktop/components/ErrorBoundary"
import { TenantPrompt } from "@desktop/components/TenantPrompt"
import { useState, useLayoutEffect, useEffect, useRef, Suspense } from "react"
import { auditActions, type AuditCoverage, type KnownGap } from "../../../../shared/audit-coverage"
import { Link, useSearchParams } from "react-router-dom"
import { useBackupList } from "@desktop/lib/backup-list"
import { statusKind, statusLabel } from "~/components/backup/types"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import {
  Shield,
  Download,
  RefreshCw,
  Search,
  Calendar,
  Filter,
  ChevronDown,
  Activity,
  AlertCircle,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Info,
  Database,
  GitCompare,
  Loader2
} from "lucide-react"
import { AuditLogEntry, AuditEventType, AuditSeverity, AuditResult, DESKTOP_AUDIT_EVENT_TYPES, DESKTOP_AUDIT_SEVERITIES } from "~/lib/audit/types"
import { allowsAuditLog, type Plan } from "../../../../shared/plans"
import { GatedButton } from "@desktop/components/PlanGate"
import { tenantLicense, tenantPlan, useLicense } from "@desktop/lib/license"
import { toast } from "@desktop/lib/toast"
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "~/components/ui/dialog"
import { useConfirm } from "~/components/ConfirmDialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu"
import { auditActorText, auditEventText, auditRateText, auditReasonText, auditResourceName, auditResourceText, auditResultText, auditSeverityText } from "~/lib/audit-text"
import { auditDateFilter, defaultAuditDateRange, wideAuditDateRange } from "~/lib/audit/date-range"

function CleanupButton({ plan, auditLog, cleaning, loading, onCleanup }: { plan: Plan | null; auditLog?: false; cleaning: boolean; loading: boolean; onCleanup: () => void }) {
  const ui = useUiText()
  return (
    <>
      <GatedButton feature="auditLog" plan={plan} auditLog={auditLog} variant="outline" size="lg" disabled={cleaning || loading} onClick={onCleanup}>
        {cleaning ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
        {ui("audit.removeEntriesOlderThan90")}
      </GatedButton>
    </>
  )
}

const utcTime = (value: string) => new Date(value).toLocaleString(uiLocale(), { timeZone: "UTC", dateStyle: "medium", timeStyle: "medium" }) + " UTC"
const routeLabels: Record<string, UiKey> = {
  "/api/restore-backup": uiSource("known.api.restoreBackup"),
  "/api/restore-directory": uiSource("directoryRestore.directoryRestore"),
  "/api/restore-configuration": uiSource("common.restore"),
  "/api/revert-policy": uiSource("drift.revertPolicy"),
  "/api/oib": uiSource("common.openintunebaseline"),
  "/api/frameworks": uiSource("common.frameworks"),
  "/api/promotion": uiSource("common.changes"),
  "/api/baseline-upgrades": uiSource("common.baselines"),
  "/api/custom-baselines": uiSource("oib.customBaselines"),
  "/api/standards": uiSource("governance.standards"),
  "/api/cis-remediation": uiSource("common.cisBenchmarks"),
  "/api/recovery-drill": uiSource("common.recoveryDrill"),
  "/api/identity-recovery": uiSource("directoryRestore.directoryRestore"),
  "/api/notifications": uiSource("common.notifications"),
  "/api/audit/cleanup": uiSource("audit.cleanupAction"),
  "/api/audit/logs": uiSource("audit.acceptGap"),
}
const actionLabels: Record<string, UiKey> = {
  "Export audit trail": uiSource("audit.trailExport"), // i18n-ignore: stored action
  "Export Intune audit archive": uiSource("audit.archiveExport"), // i18n-ignore: stored action
  "Export tenant documentation": uiSource("audit.tenantDocumentationExport"), // i18n-ignore: stored action
  "Export period evidence": uiSource("audit.periodEvidenceExport"), // i18n-ignore: stored action
  "Export scheduled documentation": uiSource("audit.scheduledDocumentationExport"), // i18n-ignore: stored action
  "Clean up audit trail": uiSource("audit.cleanupAction"), // i18n-ignore: stored action
  "Remove Backup Reader": uiSource("audit.readerRemoved"), // i18n-ignore: stored action
  "Sync Azure backup settings": uiSource("azureSync.title"), // i18n-ignore: stored action
  "Change service access": uiSource("audit.serviceAccess"), // i18n-ignore: stored action
  "Change MCP settings": uiSource("audit.mcpSettings"), // i18n-ignore: stored action
  "Start tenant trial": uiSource("audit.trialStart"), // i18n-ignore: stored action
  "Accept audit gap": uiSource("audit.acceptGap"), // i18n-ignore: stored action
  "Release license": uiSource("audit.release"), // i18n-ignore: stored action
  "Change shared schedule and retention": uiSource("audit.sharedPolicy"), // i18n-ignore: stored action
  "Write failed": uiSource("audit.writeFailed"), // i18n-ignore: stored action
  "Write refused": uiSource("audit.writeRefused"), // i18n-ignore: stored action
  "Activate license": uiSource("audit.activateLicense"), // i18n-ignore: stored action
  "Replace license": uiSource("audit.replaceLicense"), // i18n-ignore: stored action
  "Remove license": uiSource("audit.removeLicense"), // i18n-ignore: stored action
  "Change license sharing": uiSource("audit.licenseSharing"), // i18n-ignore: stored action
  "Change retention": uiSource("audit.retentionAction"), // i18n-ignore: stored action
  "Change storage": uiSource("audit.storageAction"), // i18n-ignore: stored action
  "Change schedule": uiSource("audit.scheduleAction"), // i18n-ignore: stored action
  "Change sign-in method": uiSource("audit.signInAction"), // i18n-ignore: stored action
  "Change app sign-in": uiSource("audit.appAction"), // i18n-ignore: stored action
}
const utc = "UTC" // i18n-ignore: time zone
const auditStatus = { completed: uiSource("common.completed"), warnings: uiSource("common.completedWithWarnings"), failed: uiSource("common.failed"), cancelled: uiSource("common.cancelled"), pending: uiSource("audit.pendingApproval"), uncertain: uiSource("audit.uncertain") }
const itemOutcomes = { created: uiSource("common.created"), updated: uiSource("common.updated"), unchanged: uiSource("audit.unchanged"), skipped: uiSource("audit.skipped"), failed: uiSource("common.failed"), partial: uiSource("common.partial"), pending: uiSource("audit.pendingApproval"), unattempted: uiSource("audit.unattempted"), uncertain: uiSource("audit.uncertain") }
const stageLabels = { terminal: uiSource("audit.terminal"), "approval-submit": uiSource("audit.approvalSubmit"), "approval-attempt": uiSource("audit.approvalAttempt"), "approval-complete": uiSource("audit.approvalComplete"), "approval-withdraw": uiSource("audit.approvalWithdraw"), policy: uiSource("common.policyInline") }
const triggerLabels = { manual: uiSource("audit.manual"), scheduled: uiSource("audit.scheduled"), tray: uiSource("audit.tray"), unknown: uiSource("common.unknownInline") }
const countLabels: Record<string, UiKey> = { created: uiSource("common.createdInline"), updated: uiSource("common.updatedInline"), unchanged: uiSource("common.unchanged"), skipped: uiSource("common.skipped"), failed: uiSource("common.failedInline"), partial: uiSource("common.partialInline"), pending: uiSource("common.pending"), unattempted: uiSource("audit.unattemptedInline"), uncertain: uiSource("common.uncertain"), saved: uiSource("common.saved"), failures: uiSource("audit.failures"), applied: uiSource("common.applied") }
const phaseLabels = { planned: uiSource("audit.planned"), applied: uiSource("common.applied"), verified: uiSource("common.verified") }
const operationLabels: Record<string, UiKey> = { create: uiSource("common.createInline"), update: uiSource("common.updateInline"), assign: uiSource("audit.assign"), publish: uiSource("audit.publish") }

function AuditJobDetails({ entry }: { entry: AuditLogEntry }) {
  const ui = useUiText()
  const [page, setPage] = useState(0)
  const job = entry.job
  if (!job) return null
  const destination = job.destinationTenantId ?? entry.user.tenantId
  const items = job.items ?? []
  const pageSize = 25
  return (
    <details className="mt-2 whitespace-normal" data-audit-operation={job.operationId}>
      <summary className="cursor-pointer font-medium underline underline-offset-2">{ui("audit.jobDetails")}</summary>
      <div className="mt-2 space-y-2 break-all text-xs text-gray-700">
        <p>{ui("audit.operationIdOperationId", { operationId: job.operationId })}</p>
        <p>{ui("audit.runIdRunId", { runId: job.runId })}</p>
        {job.sourceBackupId && <p>{ui("audit.sourceBackupSourceBackupId", { sourceBackupId: job.sourceBackupId })}</p>}
        {destination && <p>{ui("audit.destinationTenantDestination", { destination })}</p>}
        {job.registrationId && <p>{ui("audit.producerRegistrationRegistrationId", { registrationId: job.registrationId })}</p>}
        {job.producerPrincipalId && <p>{ui("audit.originalProducerIdentityProducerPrincipal", { producerPrincipalId: job.producerPrincipalId })}</p>}
        {job.detailsIncomplete && <p role="status">{ui("audit.someAuditItemDetailsAre")}</p>}
        <p>{uiKnown(stageLabels[job.stage] ?? job.stage.replaceAll("-", " "))} · {entry.details?.outcome === "started" ? ui("backup.started") : ui(auditStatus[job.status])}{job.trigger ? ` · ${uiKnown(triggerLabels[job.trigger] ?? job.trigger)}` : ""}</p>
        {job.reason && <p>{auditReasonText(job.reason)}</p>}
        <p>{Object.entries(job.counts).map(([name, count]) => `${uiKnown(countLabels[name] ?? name)}: ${count}`).join(" · ")}</p>
        {items.slice(page * pageSize, (page + 1) * pageSize).map((item, index) => (
          <div className="border-t border-gray-200 pt-2" key={index}>
            <p className="font-medium">{item.folder} · {ui(itemOutcomes[item.outcome])}</p>
            {item.sourceId && <p>{ui("audit.sourceItemSourceId", { sourceId: item.sourceId })}</p>}
            {item.targetId && <p>{ui("audit.destinationItemTargetId", { targetId: item.targetId })}</p>}
            {item.reason && <p>{auditReasonText(item.reason)}</p>}
            {item.approval && <p>{[
              item.approval.system === "intune" ? ui("audit.intuneApprovalRequestId", { requestId: item.approval.requestId }) : ui("audit.tenuvaultApprovalRequestId", { requestId: item.approval.requestId }),
              item.approval.displayName || item.approval.upn || item.approval.principalId || item.approval.applicationId || ui("audit.approverUnavailable"),
              item.approval.decisionAt ? new Date(item.approval.decisionAt).toLocaleString(uiLocale()) : ui("audit.decisionTimeUnavailable"),
              ...(item.approval.justificationPresent ? [ui("audit.justificationRecorded")] : []),
            ].join(" · ")}</p>}
            {item.steps?.map((step, index) => <p key={index}>{step.kind === "assignments" ? ui("audit.assignmentsStepNumber", { number: index + 1 }) : ui("audit.contentStepNumber", { number: index + 1 })} · {uiKnown(countLabels[step.outcome] ?? step.outcome)}</p>)}
            {(["planned", "applied", "verified"] as const).map(phase => item[phase]?.length ? (
              <p key={phase}><span className="capitalize">{ui(phaseLabels[phase])}</span> {item[phase].map(change => [uiKnown(operationLabels[change.operation] ?? change.operation), change.field ?? change.settingDefinitionId].filter(Boolean).join(" ")).join(", ")}</p>
            ) : null)}
            {![...item.planned ?? [], ...item.applied ?? [], ...item.verified ?? []].some(change => change.field || change.settingDefinitionId) && <p>{ui("audit.changeDetailsUnavailable")}</p>}
          </div>
        ))}
        {items.length > pageSize && <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>{ui("audit.previousItems")}</Button>
          <span>{ui("audit.pageOfTotal", { page: page + 1, total: Math.ceil(items.length / pageSize) })}</span>
          <Button size="sm" variant="outline" disabled={(page + 1) * pageSize >= items.length} onClick={() => setPage(page + 1)}>{ui("audit.nextItems")}</Button>
        </div>}
      </div>
    </details>
  )
}

function RecentActivity() {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  const { backups, retryBackups, loading, error, refresh } = useBackupList(selectedTenant)
  const runs = [...(backups ?? []), ...(retryBackups ?? [])].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 5)
  return <div className="mx-auto w-full max-w-7xl space-y-6 p-8">
    <h1 className="text-4xl font-medium tracking-tight">{ui("mcp.recentActivity")}</h1>
    <p className="text-muted-foreground">{ui("audit.five", { tenant: selectedTenant?.name ?? "" })}</p>
    {runs[0] && <section className="flex items-center justify-between gap-4 rounded-3xl bg-card p-6">
      <div className="flex items-center gap-4">
        {statusKind(runs[0].status) === "failed" ? <XCircle className="size-6 text-destructive" /> : <Database className="size-6 text-muted-foreground" />}
        <div><h2 className="font-medium">{ui("audit.latest")} · {uiKnown(statusLabel(runs[0].status, runs[0].coverage))}</h2>
          <time className="text-sm text-muted-foreground">{utcTime(runs[0].timestamp)}</time>
        </div>
      </div>
      <Link className="rounded-full bg-primary px-4 py-2 text-sm text-primary-foreground" to={"/portal/backup?backup=" + encodeURIComponent(runs[0].id)}>{ui("audit.openLatest")}</Link>
    </section>}
    <section className="rounded-3xl bg-card p-6">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-xl font-medium">{ui("backup.backupHistory")}</h2>

      </div>
      {error && <ErrorPanel title={ui("backupList.backupsAreUnavailableCheckThis")} message={uiKnown(error)}>
        <Button onClick={() => void refresh({ force: true })}>{ui("common.retry")}</Button>
      </ErrorPanel>}
      {!runs.length && !error && <p role="status">{loading ? ui("common.loadingBackups") : ui("common.noBackupsYet")}</p>}
      {runs.length > 0 && <div className="grid grid-cols-[1fr_1.7fr_1fr_1fr] gap-4 border-b pb-3 text-xs text-muted-foreground">
        <span>{ui("audit.timestamp")} {utc}</span><span>{ui("common.backup")}</span><span>{ui("common.source")}</span><span>{ui("audit.result")}</span>
      </div>}
      <div className="divide-y">{runs.map(run => <Link key={run.id} to={"/portal/backup?backup=" + encodeURIComponent(run.id)}
        className="grid grid-cols-[1fr_1.7fr_1fr_1fr] items-center gap-4 py-4 text-sm hover:bg-muted/50">
        <time title={new Date(run.timestamp).toLocaleString(uiLocale())}>{new Date(run.timestamp).toLocaleString(uiLocale(), { timeZone: "UTC" })} {utc}</time>
        <span className="break-all font-medium">{run.id}</span>
        <span>{run.type ? ui(triggerLabels[run.type]) : ui("backup.notRecorded")}</span>
        <span className={`inline-flex w-fit items-center gap-1 rounded-full px-3 py-1 text-xs ${statusKind(run.status) === "failed" ? "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200" : "bg-muted"}`}>
          {statusKind(run.status) === "failed" && <XCircle className="size-4" />}{uiKnown(statusLabel(run.status, run.coverage))}</span>
      </Link>)}</div>
    </section>
    <p className="text-sm text-muted-foreground">{ui("audit.enterpriseNote")}</p>
  </div>
}

function AuditPageContent() {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  // Links from Governance and Changes land here with what to look for: `q` seeds the
  // applied search (for example a change set title) and `event` one event type filter.
  const [linkParams] = useSearchParams()
  const linkQuery = linkParams.get("q") ?? ""
  const linkEvent = linkParams.get("event")
  const { status, error: licenseError, refresh: retryLicense } = useLicense()
  const license = tenantLicense(status, selectedTenant?.credentials?.tenantId)
  const plan = tenantPlan(license)
  const { reason } = useTenantAccess(selectedTenant?.credentials?.tenantId)
  const allowed = !reason("audit.read") && allowsAuditLog(plan, license?.auditLog)
  const [cleaning, setCleaning] = useState(false)
  const [pendingCount, setPendingCount] = useState<number | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [logs, setLogs] = useState<AuditLogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState(linkQuery)
  const [dateRange, setDateRange] = useState(() => (linkQuery || linkEvent ? wideAuditDateRange() : defaultAuditDateRange()))
  const dateFilter = auditDateFilter(dateRange)
  const [filters, setFilters] = useState({
    eventTypes: (linkEvent && (Object.values(AuditEventType) as string[]).includes(linkEvent) ? [linkEvent as AuditEventType] : []) as AuditEventType[],
    severities: [] as AuditSeverity[],
    results: [] as AuditResult[],
  })
  const [showFilters, setShowFilters] = useState(false)
  const [stats, setStats] = useState<any>(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)
  const [needsReview, setNeedsReview] = useState(false)
  const [detail, setDetail] = useState<AuditLogEntry | null>(null)
  const [pendingDurable, setPendingDurable] = useState(false)
  const [coverage, setCoverage] = useState<AuditCoverage>()
  const [copying, setCopying] = useState(false)
  const [canReadUnassigned, setCanReadUnassigned] = useState(false)
  const [unassignedPage, setUnassignedPage] = useState<number | null>(null)
  const [unassigned, setUnassigned] = useState<AuditLogEntry[] | null>(null)
  const [inventory, setInventory] = useState<{ total: number; unreadable: number }>()
  const [inventoryError, setInventoryError] = useState(false)
  useEffect(() => {
    if (unassignedPage === null || !allowed) return
    const request = new AbortController()
    setUnassigned(null)
    setInventoryError(false)
    void fetch("/api/audit/logs", {
      signal: request.signal, method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...selectedTenant?.credentials, storageAccountName: selectedTenant?.resources?.storageAccountName,
        unassigned: true, filter: { offset: unassignedPage * 50, limit: 51 } }),
    }).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (!request.signal.aborted) {
        setUnassigned(data.data)
        setInventory({ total: data.total, unreadable: data.unreadable })
      }
    }).catch(() => { if (!request.signal.aborted) setInventoryError(true) })
    return () => request.abort()
  }, [unassignedPage, allowed])
  const [related, setRelated] = useState<AuditLogEntry[]>([])
  const [relatedError, setRelatedError] = useState(false)
  const operation = detail?.job?.operationId ?? detail?.context?.correlationId
  useEffect(() => {
    setRelated([])
    setRelatedError(false)
    if (!operation || operation === "unknown" || !allowed) return
    const request = new AbortController()
    void fetch("/api/audit/logs", {
      signal: request.signal, method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...selectedTenant?.credentials, storageAccountName: selectedTenant?.resources?.storageAccountName,
        filter: { ...dateFilter, operationId: operation, limit: 100 } }),
    }).then(async response => {
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (!request.signal.aborted) setRelated(result.data)
    }).catch(() => { if (!request.signal.aborted) setRelatedError(true) })
    return () => request.abort()
  }, [operation, dateRange, allowed])
  // The page belongs to one query: any change to the tenant, dates, filters or applied
  // search starts again at page 1 without a separate reset that could race the fetch.
  const tenantKey = selectedTenant ? `${selectedTenant.id}:${selectedTenant.credentials?.tenantId ?? ""}:${selectedTenant.resources?.storageAccountName ?? ""}` : ""
  const [appliedSearch, setAppliedSearch] = useState(linkQuery)
  // A later decision link (or a plain sidebar visit) re-seeds the query without a remount.
  const seededLink = useRef(`${linkQuery}|${linkEvent ?? ""}`)
  useEffect(() => {
    const key = `${linkQuery}|${linkEvent ?? ""}`
    if (seededLink.current === key) return
    seededLink.current = key
    setSearchQuery(linkQuery)
    setAppliedSearch(linkQuery)
    setFilters((current) => ({ ...current, eventTypes: linkEvent && (Object.values(AuditEventType) as string[]).includes(linkEvent) ? [linkEvent as AuditEventType] : [] }))
    if (linkQuery || linkEvent) setDateRange(wideAuditDateRange())
  }, [linkQuery, linkEvent])
  const queryKey = JSON.stringify([tenantKey, dateRange, filters, appliedSearch, needsReview])
  const [pageState, setPageState] = useState({ key: queryKey, page: 1 })
  const pagination = { page: pageState.key === queryKey ? pageState.page : 1, pageSize: 50 }
  const firstShown = (pagination.page - 1) * pagination.pageSize + 1
  const lastShown = (pagination.page - 1) * pagination.pageSize + logs.length
  const setPage = (page: number) => setPageState({ key: queryKey, page })
  // The logs route reads only as far as a page needs, so there is no total. One extra
  // entry per request tells whether a next page exists.
  const [hasMore, setHasMore] = useState(false)

  // Each fetch abandons the previous one of its kind, so a slow response for an earlier
  // tenant or query never overwrites a newer one.
  const logsRequest = useRef<AbortController | null>(null)
  const statsRequest = useRef<AbortController | null>(null)
  const startRequest = (slot: { current: AbortController | null }) => {
    slot.current?.abort()
    slot.current = new AbortController()
    return slot.current
  }
  const exportRequest = useRef<AbortController | null>(null)
  const cleanupRequest = useRef<AbortController | null>(null)
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
      exportRequest.current?.abort()
      cleanupRequest.current?.abort()
      logsRequest.current?.abort()
      statsRequest.current?.abort()
    }
  }, [])

  // Fetch audit logs
  const fetchLogs = async () => {
    const request = startRequest(logsRequest)
    if (!allowed) {
      setLoading(false)
      return
    }
    if (!selectedTenant) {
      setLoading(false)
      setError(ui("audit.noTenantSelected"))
      return
    }

    const storageName = selectedTenant.resources?.storageAccountName
    const localStorage = Boolean(storageName?.startsWith("tvlocal-"))
    if (!selectedTenant.credentials?.tenantId || (!localStorage && (!selectedTenant.credentials?.appId || !selectedTenant.credentials?.clientSecret)) || !storageName) {
      setLoading(false)
      setError(ui("audit.selectedTenantIsMissingRequired"))
      return
    }

    setLoading(true)
    setError(null)

    try {
      const response = await fetch("/api/audit/logs", {
        signal: request.signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenantId: selectedTenant.credentials?.tenantId,
          appId: selectedTenant.credentials?.appId,
          clientSecret: selectedTenant.credentials?.clientSecret,
          storageAccountName: selectedTenant.resources?.storageAccountName,
          pageSize: pagination.pageSize,
          filter: {
            ...dateFilter,
            searchQuery: appliedSearch || undefined, needsReview,
            eventTypes: filters.eventTypes.length > 0 ? filters.eventTypes : undefined,
            severities: filters.severities.length > 0 ? filters.severities : undefined,
            results: filters.results.length > 0 ? filters.results : undefined,
            limit: pagination.pageSize + 1,
            offset: (pagination.page - 1) * pagination.pageSize,
            sortBy: 'timestamp',
            sortOrder: 'desc'
          }
        }),
      })

      if (!response.ok) {
        const error = await response.json()
        if (request.signal.aborted) return
        setPendingCount(typeof error.pendingCount === "number" ? error.pendingCount : null)
        setCoverage(undefined)
        throw new Error(error.error || ui("audit.failedToFetchAuditLogs"))
      }

      const data = await response.json()
      if (request.signal.aborted) return
      const entries: AuditLogEntry[] = data.data || []
      setLastRefresh(new Date())
      setLogs(entries.slice(0, pagination.pageSize))
      setHasMore(data.moreEntries ?? entries.length > pagination.pageSize)
      setCoverage(data.Coverage)
      setPendingDurable(data.pendingDurable === true)
      setCanReadUnassigned(!!data.canReadUnassigned)
      setPendingCount(data.Coverage?.desktopWaiting ?? data.pendingCount ?? null)
    } catch (err) {
      if (request.signal.aborted) return
      setError(err instanceof Error ? err.message : ui("audit.anErrorOccurred"))
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }

  // Fetch stats
  const fetchStats = async () => {
    const request = startRequest(statsRequest)
    if (!selectedTenant || !allowed) return

    const storageName = selectedTenant.resources?.storageAccountName
    const localStorage = Boolean(storageName?.startsWith("tvlocal-"))
    if (!selectedTenant.credentials?.tenantId || (!localStorage && (!selectedTenant.credentials?.appId || !selectedTenant.credentials?.clientSecret)) || !storageName) {
      return
    }

    try {
      const response = await fetch("/api/audit/stats", {
        signal: request.signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenantId: selectedTenant.credentials?.tenantId,
          appId: selectedTenant.credentials?.appId,
          clientSecret: selectedTenant.credentials?.clientSecret,
          storageAccountName: selectedTenant.resources?.storageAccountName,
          filter: {
            ...dateFilter,
          }
        }),
      })

      if (!response.ok) throw new Error(ui("audit.auditStatisticsAreUnavailableRetry"))
      const data = await response.json()
      if (request.signal.aborted) return
      setStats(data.data)
      setStatsError(null)
    } catch (err) {
      if (request.signal.aborted) return
      setStats(null)
      setStatsError(err instanceof Error ? err.message : ui("audit.auditStatisticsAreUnavailable"))
    }
  }

  // Load logs for the current query and page. Keyed by the tenant's identity, not the
  // tenant object, so a background update (such as a finished backup) keeps the page.
  useEffect(() => {
    fetchLogs()
  }, [queryKey, pagination.page, allowed])

  useEffect(() => {
    fetchStats()
  }, [tenantKey, allowed, dateRange])

  // Auto-refresh every 30 seconds with the query and page shown at that moment.
  const refresh = useRef(() => {})
  refresh.current = () => {
    fetchLogs()
    fetchStats()

  }
  useEffect(() => {
    if (!autoRefresh || !tenantKey || !allowed) return

    const interval = setInterval(() => refresh.current(), 30000) // 30 seconds

    return () => clearInterval(interval)
  }, [autoRefresh, tenantKey, allowed])

  // Handle search: a new search starts at page 1; the same search again reloads.
  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    if (searchQuery !== appliedSearch) setAppliedSearch(searchQuery)
    else if (pagination.page !== 1) setPage(1)
    else fetchLogs()
  }

  // Export logs
  const handleExport = async (format: 'json' | 'csv') => {
    if (!selectedTenant || !allowed) return

    const request = startRequest(exportRequest)
    try {
      const response = await fetch("/api/audit/export", {
        signal: request.signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenantId: selectedTenant.credentials?.tenantId,
          appId: selectedTenant.credentials?.appId,
          clientSecret: selectedTenant.credentials?.clientSecret,
          storageAccountName: selectedTenant.resources?.storageAccountName,
          exportOptions: {
            format,
            filter: {
              ...dateFilter,
              // The export must match the list on screen, which was fetched with the submitted
              // search, not text typed into the box since then.
              searchQuery: appliedSearch || undefined, needsReview,
              eventTypes: filters.eventTypes.length > 0 ? filters.eventTypes : undefined,
              severities: filters.severities.length > 0 ? filters.severities : undefined,
              results: filters.results.length > 0 ? filters.results : undefined,
            },
            includeDetails: true
          }
        }),
      })

      if (!response.ok) {
        const failure = await response.json().catch(() => ({}))
        throw new Error(failure.error || ui("audit.exportFailed"))
      }

      // Download the file
      const blob = await response.blob()
      if (request.signal.aborted) return
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = response.headers.get('content-disposition')?.split('filename=')[1]?.replace(/"/g, '') || `audit-logs.${format}`
      document.body.appendChild(a)
      a.click()
      window.URL.revokeObjectURL(url)
      document.body.removeChild(a)
    } catch (err) {
      if (request.signal.aborted) return
      toast(err instanceof Error ? err.message : ui("audit.exportFailed"), "error")
    }
  }

  const { confirm, confirmDialog } = useConfirm()
  const handleCleanup = async () => {
    if (!active.current || !allowed || !selectedTenant?.credentials || !selectedTenant.resources?.storageAccountName) return
    const request = startRequest(cleanupRequest)
    setCleaning(true)
    const run = async (preview: boolean, cutoff?: string) => {
      const response = await fetch("/api/audit/cleanup", {
        signal: request.signal, method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenantId: selectedTenant.credentials?.tenantId, appId: selectedTenant.credentials?.appId,
          clientSecret: selectedTenant.credentials?.clientSecret, storageAccountName: selectedTenant.resources?.storageAccountName,
          retentionDays: 90, preview, cutoff,
        }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.partial ? ui("audit.cleanupPartial", { total: data.count }) : ui("audit.cleanupFailed"))
      return data
    }
    try {
      const preview = await run(true)
      if (request.signal.aborted) return
      if (!Number.isSafeInteger(preview.count) || !Number.isFinite(Date.parse(preview.cutoff))) throw new Error(ui("audit.cleanupFailed"))
      const description = [
        preview.oldest && utcTime(preview.oldest) + " → " + utcTime(preview.cutoff),
        ui("audit.cleanupPreview", { total: preview.count, date: utcTime(preview.cutoff) }),
        preview.unreadable && ui("audit.unreadableFiles", { total: preview.unreadable }),
        preview.probes && ui("audit.probes", { total: preview.probes }),
      ].filter(Boolean).join(" ")
      if (!preview.count && !preview.probes) { toast(description, preview.unreadable ? "error" : "success"); return }
      const ready = await confirm({ title: ui("audit.removeOldOperationHistory"), description, confirmLabel: ui("audit.removeEntries"), destructive: true })
      if (!ready || request.signal.aborted) return
      const result = await run(false, preview.cutoff)
      if (!request.signal.aborted) {
        if (result.unreadable) toast(ui("audit.cleanupPartial", { total: result.count }) + " " + ui("audit.unreadableFiles", { total: result.unreadable }), "error")
        else toast(ui("audit.cleanupDone", { total: result.count }), "success")
      }
    } catch (err) {
      if (!request.signal.aborted) toast(err instanceof Error ? err.message : ui("audit.cleanupFailed"), "error")
    } finally {
      if (!request.signal.aborted) {
        setCleaning(false)
        fetchLogs()
        fetchStats()
      }
    }
  }

  // Get icon for event type
  const getEventIcon = (eventType: AuditEventType) => {
    if (eventType.includes('AUTH')) return <Shield className="w-4 h-4" />
    if (eventType.includes('BACKUP')) return <Database className="w-4 h-4" />
    if (eventType.includes('SCHEDULE')) return <Calendar className="w-4 h-4" />
    if (eventType.includes('POLICY')) return <GitCompare className="w-4 h-4" />
    if (eventType.includes('SECURITY')) return <AlertCircle className="w-4 h-4" />
    return <Activity className="w-4 h-4" />
  }

  const actionText = (action: string) => Object.hasOwn(actionLabels, action) ? ui(actionLabels[action]!) : uiKnown(action)
  const entryAction = (entry: AuditLogEntry) => {
    const route = entry.details?.route
    const action = route && Object.hasOwn(routeLabels, route) ? ui(routeLabels[route]!) + " · " + actionText(entry.action) : actionText(entry.action)
    return entry.details?.permission === "restore+config.edit" ? action + " · " + ui("audit.restoreAndEditConfiguration") : action
  }
  const receipt = (entry: AuditLogEntry) => entry.windowsSid && entry.desktopReceivedAt &&
    <span className="block break-all text-xs">{ui("roles.desktopReceipt", { sid: entry.windowsSid, time: utcTime(entry.desktopReceivedAt) })}</span>
  const actor = (entry: AuditLogEntry) => /^(user|unknown|unknown user|system)$/i.test(entry.user.name)
    ? entry.user.email || ui("backup.notRecorded") : auditActorText(entry)
  const source = (entry: AuditLogEntry) => entry.details?.source === "windows-service" ? ui("audit.windows")
    : entry.job?.producer === "backup-reader" ? "Backup Reader" : entry.job?.producer === "cloud-runbook" ? "Azure Automation" // i18n-ignore: product names
    : entry.context?.userAgent?.includes("MCP") || entry.details?.trigger === "mcp" ? "MCP" : "TenuVault"
  const trigger = (entry: AuditLogEntry) => entry.job?.trigger ? ui(triggerLabels[entry.job.trigger] ?? "common.unknown")
    : entry.details?.trigger === "scheduled" ? ui("audit.scheduled")
    : entry.details?.trigger === "manual" ? ui("audit.manual") : entry.details?.trigger === "mcp" ? "MCP" : ui("backup.notRecorded")
  const result = (entry: AuditLogEntry) => entry.details?.outcome === "started" ? ui("backup.started")
    : entry.details?.outcome === "refused" ? ui("audit.refused") : entry.details?.outcome === "cancelled" ? ui("common.cancelled")
    : entry.job ? ui(auditStatus[entry.job.status])
    : entry.action === "Export audit trail" && entry.result === AuditResult.SUCCESS ? ui("known.reports.generated") // i18n-ignore: stored action
    : entry.result === AuditResult.SUCCESS ? ui("common.completed") : entry.result === AuditResult.FAILURE ? ui("common.failed") : auditResultText(entry.result)

  // Get result icon
  const getResultIcon = (result: AuditResult) => {
    switch (result) {
      case AuditResult.SUCCESS:
        return <CheckCircle2 className="w-4 h-4 text-green-600" />
      case AuditResult.FAILURE:
        return <XCircle className="w-4 h-4 text-red-600" />
      case AuditResult.PARTIAL:
        return <AlertTriangle className="w-4 h-4 text-amber-600" />
      default:
        return <Info className="w-4 h-4 text-gray-600" />
    }
  }

  if (!selectedTenant) {
    return (
      <div className="flex-1 p-8">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-col items-center rounded-3xl bg-white px-6 py-16 text-center">
            <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-gray-100">
              <Shield className="w-7 h-7 text-gray-500" />
            </div>
            <h3 className="text-xl font-medium tracking-tight text-gray-900 mb-2">{ui("common.auditLog")}</h3>
            <p className="text-gray-500">{ui("audit.reviewWhoRanBackupsRestored")}</p>
            <TenantPrompt />
          </div>
        </div>
      </div>
    )
  }

  if (!status || !license) {
    return (
      <div className="flex-1 space-y-8 p-8">
        <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.auditLog")}</h1>
        {licenseError !== null || status ? (
          <ErrorPanel title={ui("shell.couldNotLoadLicenseStatus")} message={licenseError ? uiKnown(licenseError) : ui("shell.couldNotLoadLicenseStatus")}>
            <Button type="button" onClick={() => void retryLicense().catch(() => {})}>{ui("common.retry")}</Button>
          </ErrorPanel>
        ) : <Loader2 className="h-5 w-5 animate-spin" />}
      </div>
    )
  }
  if (reason("audit.read")) return <p className="p-8" role="status">{reason("audit.read")}</p>
  if (!allowed) return <RecentActivity />

  const notices = coverage ? auditActions(coverage) : []
  const service = coverage?.service
  const cloud = coverage?.cloud
  const gaps = coverage?.knownGaps ?? []
  const copyLabel = service?.lastCopy ? ui("audit.copyUntil", { time: utcTime(service.lastCopy) }) : ui("audit.neverCopied")
  const gapLabel = (gap: KnownGap) => [
    { desktop: ui("audit.recordingFailed"), "windows-service": ui("audit.windows"), service: ui("audit.windows"),
      cloud: ui("audit.cloudSource"), device: ui("audit.deviceDamage"), queue: ui("audit.queueDamage") }[gap.source],
    gap.source === "cloud" && gap.count ? ui("audit.atLeast", { total: gap.count }) : ui("audit.count") + " " + (gap.count ?? ui("common.unknown")),
    gap.range ? utcTime(gap.range.first) + " → " + utcTime(gap.range.last) : ui("audit.timeUnknown"),
    ui("audit.noticed", { time: utcTime(gap.noticed) }),
    gap.accepted && ui("audit.acceptedBy", { actor: gap.accepted.by, time: utcTime(gap.accepted.at) }),
  ].filter(Boolean).join(" · ")
  const manage = async (action: string, gap?: KnownGap) => {
    const tenant = selectedTenant.credentials?.tenantId
    if (!tenant || !active.current) return
    setCopying(true)
    try {
      if (action === "accept") {
        const response = await fetch("/api/audit/logs", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...selectedTenant.credentials, storageAccountName: selectedTenant.resources?.storageAccountName, acceptGaps: [{ id: gap?.id, count: gap?.count }] }) })
        if (!response.ok) throw new Error()
      } else if (action === "copy" || action === "recover") {
        if (action === "recover" && !await confirm({ title: ui("audit.recoverService"), confirmLabel: ui("audit.recoverService"), description: ui("audit.recoverExplain") })) return
        const { bridge } = await import("@desktop/lib/bridge")
        if (active.current) await bridge.backups.managed(tenant, action === "copy" ? { action: "history" } : { action: "recoverAudit" })
      }
    } catch {
      if (active.current) toast(action === "accept" ? ui("audit.acknowledgeFailed") : action === "copy" ? ui("audit.serviceIncomplete") : ui("audit.failedToFetchAuditLogs"), "error")
    } finally {
      if (active.current) { await Promise.all([fetchLogs(), fetchStats()]); if (active.current) setCopying(false) }
    }
  }

  return (
    <div className="flex-1 p-8">
      <div className="mx-auto max-w-7xl space-y-5">
        {/* Header */}
        <div>
          <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.auditLog")}</h1>
              <p className="mt-2 break-all text-sm text-muted-foreground">{selectedTenant.name} · {selectedTenant.resources?.storageAccountName?.startsWith("tvlocal-") ? ui("onboarding.thisDeviceEncrypted") : selectedTenant.resources?.storageAccountName}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="lg"
                onClick={() => {
                  fetchLogs()
                  fetchStats()
                }}
                disabled={loading}
              >
                <RefreshCw className={`w-4 h-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
                {ui("common.refresh")}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="lg" disabled={loading || !!error || logs.length === 0}>
                    <Download className="w-4 h-4 mr-2" />
                    {ui("audit.exportEvidence")}
                    <ChevronDown className="w-3 h-3 ml-1" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  <div className="space-y-2 break-words p-3 text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">{dateFilter.startDate}<br />{dateFilter.endDate} {utc}</p>
                    <p>{ui("audit.exportNote")}</p>
                    <p>{[needsReview ? ui("appBackup.needsReview") : ui("common.all"), appliedSearch, ...filters.eventTypes.map(auditEventText), ...filters.severities.map(auditSeverityText), ...filters.results.map(auditResultText)].filter(Boolean).join(" · ")}</p>
                  </div>
                  <DropdownMenuItem onSelect={() => void handleExport('json')}>{ui("audit.exportAsJson")}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void handleExport('csv')}>{ui("audit.exportAsCsv")}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {statsError && <p role="alert">{uiKnown(statsError)}</p>}
          {notices.length > 0 && <section data-audit-notice role="alert" className="mt-4 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-5 py-3 text-sm">
            {notices.map(action => action === "accept" ? gaps.filter(gap => !gap.accepted).map(gap => (
              <div key={gap.id} className="flex items-center justify-between gap-3 py-1">
                <p>{ui("audit.knownGap")} · {gapLabel(gap)}</p>
                <Button variant="outline" size="sm" disabled={copying} onClick={() => void manage(action, gap)}>{ui("audit.accept")}</Button>
              </div>
            )) : (
              <div key={action} className="flex flex-wrap items-center justify-between gap-2 py-1">
                <p>{action === "cloud" ? ui("audit.cloudQueue", { total: cloud!.waiting! }) : action === "recover" ?
                  ui("audit.serviceWaiting", { total: service!.waiting! }) : copyLabel}</p>
                {action === "cloud" ? <Link className="underline underline-offset-4" to="/portal/backup?tab=schedule&runner=azure">{ui("audit.openCloud")}</Link> :
                  <Button variant="outline" size="sm" disabled={copying} onClick={() => void manage(action)}>
                    {action === "recover" ? ui("audit.recoverService") : ui("settings.copyServiceHistory")}
                  </Button>}
              </div>
            ))}
          </section>}
          <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-2xl bg-card px-5 py-3 text-sm text-muted-foreground">
            <span className="flex items-center gap-2" title={pendingCount ? [pendingDurable ? ui("audit.theyAreKeptEncryptedOn") : ui("audit.theyAreHeldInMemory"), ui("audit.refreshThisHistoryToRetry")].join(" ") : undefined}><RefreshCw className="size-4" />{ui("audit.waiting", { total: pendingCount ?? ui("common.unknown") })}</span>
            <span className="flex items-center gap-2"><Shield className="size-4" />{ui("audit.integrity")}</span>
            <span className="flex items-center gap-2"><Calendar className="size-4" />{ui("audit.retention")}</span>
            <details className="ml-auto open:w-full">
              <summary className="cursor-pointer font-medium text-foreground">{ui("audit.storageRetention")}</summary>
              <p className="mt-4 break-all">{ui("common.storage")} · {selectedTenant.resources?.storageAccountName}</p>
              {[service, cloud].map((source, i) => source && <p key={i} className="mt-2">
                {i ? ui("audit.cloudSource") : ui("audit.windows")} · {("connected" in source ? source.connected : source.linked)
                  ? source.readable ? ui("audit.linked") : ui("audit.statusUnavailable") : ui("audit.disconnected")}
                {" · "}{i && source.waiting !== null ? ui("audit.atLeast", { total: source.waiting }) : ui("audit.lastServicePending", { total: source.waiting ?? ui("common.unknown") })}
                {source.confirmed && <> · {utcTime(source.confirmed)}</>}
                {"connected" in source && <>
                  {source.storage && <> · {source.storage}</>}
                  {source.storageDiffers && <> · {ui("audit.differentStorage")}</>}
                  {source.firstSeen && <> · {source.inUseBefore ? ui("audit.inUseBefore", { time: utcTime(source.firstSeen) }) : ui("audit.firstSeen", { time: utcTime(source.firstSeen) })}</>}
                  {source.lastDelivered && <> · {ui("audit.lastDelivered", { time: utcTime(source.lastDelivered) })}</>}
                  {source.lastCopy !== undefined && <> · {copyLabel}</>}
                </>}
                {"linked" in source && source.scanPartial && <> · {ui("audit.partialScan")}</>}
                {"linked" in source && source.olderUnchecked && <> · {ui("audit.olderUnchecked")}</>}
              </p>)}
              {!!coverage?.unassignedExcluded && <p>{ui("audit.missingTenant", { total: coverage.unassignedExcluded })}</p>}
              {!!coverage?.incompleteDetails && <p>{ui("audit.someAuditItemDetailsAre")} ({coverage.incompleteDetails})</p>}
              {!!coverage?.unreadableFiles && <p>{ui("audit.unreadableFiles", { total: coverage.unreadableFiles })}</p>}
              {gaps.map(gap => <p key={gap.id} className="mt-2">{ui("audit.knownGap")} · {gapLabel(gap)}</p>)}
              <p className="mt-2">{ui("audit.limits")}</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                {stats && <span>{ui("audit.totalEvents")} {stats.summary.totalEvents} · {ui("audit.successRate")} {auditRateText(stats.summary.successRate)}</span>}
              {/* Auto-refresh toggle */}
              <div className="flex h-11 items-center gap-2 rounded-full border border-gray-200 bg-white px-4">
                <input
                  type="checkbox"
                  id="auto-refresh"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300"
                />
                <label htmlFor="auto-refresh" className="text-sm text-gray-600">
                  {ui("audit.autoRefresh")}
                </label>
              </div>
                {reason("config.edit") ? <p>{reason("config.edit")}</p> : <CleanupButton plan={plan} auditLog={license?.auditLog} cleaning={cleaning} loading={loading} onCleanup={() => void handleCleanup()} />}
              </div>
            </details>
            {confirmDialog}
          </div>
        </div>
        <section className="rounded-3xl bg-card p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-medium">{ui("audit.recorded")}</h2>
            {lastRefresh && <span className="text-xs text-muted-foreground">{ui("audit.lastRead", { time: lastRefresh.toLocaleTimeString(uiLocale(), { timeZone: "UTC" }) + " UTC" })}</span>}
          </div>
          <div className="space-y-3">
            {/* Search Bar */}
            <form onSubmit={handleSearch} className="flex items-center gap-2">
              <div className="flex rounded-full bg-muted p-1">
                {[false, true].map(review => <button key={String(review)} type="button" aria-pressed={review === needsReview}
                  className="rounded-full px-3 py-2 text-sm aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  onClick={() => setNeedsReview(review)}>{review ? ui("appBackup.needsReview") : ui("common.all")}</button>)}
              </div>
              <div className="relative flex-1">
                <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <input
                  type="search"
                  aria-label={ui("audit.searchByUserActionOr")}
                  placeholder={ui("audit.searchByUserActionOrResource")}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-11 w-full rounded-full border border-gray-200 bg-white pl-11 pr-4 text-sm placeholder:text-gray-400 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <Button type="submit" size="lg" disabled={loading}>
                {ui("common.search")}
              </Button>
            </form>
            {appliedSearch && appliedSearch !== searchQuery && (
              <p className="text-xs text-gray-500">{ui("audit.showingResultsForAppliedSearch", { appliedSearch })}</p>
            )}

            {/* Date Range and Filter Toggle */}
            <div className="flex flex-wrap gap-2 items-center">
              <div className="flex h-9 items-center gap-2 rounded-full border border-gray-200 bg-white pl-4 pr-2">
                <label htmlFor="audit-from" className="text-xs text-gray-500">{ui("audit.from")} {utc}</label>
                <input
                  id="audit-from" type="date"
                  value={dateRange.startDate}
                  onChange={(e) => setDateRange(prev => ({ ...prev, startDate: e.target.value }))}
                  className="border-0 bg-transparent px-1 text-sm text-gray-900 focus-visible:ring-2"
                />
              </div>
              <div className="flex h-9 items-center gap-2 rounded-full border border-gray-200 bg-white pl-4 pr-2">
                <label htmlFor="audit-to" className="text-xs text-gray-500">{ui("audit.to")} {utc}</label>
                <input
                  id="audit-to" type="date"
                  value={dateRange.endDate}
                  onChange={(e) => setDateRange(prev => ({ ...prev, endDate: e.target.value }))}
                  className="border-0 bg-transparent px-1 text-sm text-gray-900 focus-visible:ring-2"
                />
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowFilters(!showFilters)}
              >
                <Filter className="w-4 h-4 mr-2" />
                {ui("audit.filters")}
                <ChevronDown className={`w-3 h-3 ml-1 transition-transform ${showFilters ? 'rotate-180' : ''}`} />
              </Button>
            </div>

            {/* Advanced Filters */}
            {showFilters && (
              <div className="rounded-3xl bg-white p-6 grid grid-cols-1 md:grid-cols-3 gap-6">
                <div>
                  <label className="text-xs font-medium text-gray-500 mb-2 block">{ui("audit.eventType")}</label>
                  <select
                    multiple
                    value={filters.eventTypes}
                    className="w-full rounded-2xl border border-gray-200 p-2 text-sm"
                    onChange={(e) => {
                      const selected = Array.from(e.target.selectedOptions).map(o => o.value).filter(value => value !== "").map(value => value as AuditEventType)
                      setFilters(prev => ({ ...prev, eventTypes: selected }))
                    }}
                  >
                    <option value="">{ui("audit.allTypes")}</option>
                    {DESKTOP_AUDIT_EVENT_TYPES.map(type => (
                      <option key={type} value={type}>{auditEventText(type)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-500 mb-2 block">{ui("audit.severity")}</label>
                  <select
                    multiple
                    value={filters.severities}
                    className="w-full rounded-2xl border border-gray-200 p-2 text-sm"
                    onChange={(e) => {
                      const selected = Array.from(e.target.selectedOptions).map(o => o.value).filter(value => value !== "").map(value => value as AuditSeverity)
                      setFilters(prev => ({ ...prev, severities: selected }))
                    }}
                  >
                    <option value="">{ui("audit.allSeverities")}</option>
                    {DESKTOP_AUDIT_SEVERITIES.map(severity => (
                      <option key={severity} value={severity}>{auditSeverityText(severity)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-gray-500 mb-2 block">{ui("audit.result")}</label>
                  <select
                    multiple
                    value={filters.results}
                    className="w-full rounded-2xl border border-gray-200 p-2 text-sm"
                    onChange={(e) => {
                      const selected = Array.from(e.target.selectedOptions).map(o => o.value).filter(value => value !== "").map(value => value as AuditResult)
                      setFilters(prev => ({ ...prev, results: selected }))
                    }}
                  >
                    <option value="">{ui("audit.allResults")}</option>
                    {Object.values(AuditResult).map(result => (
                      <option key={result} value={result}>{auditResultText(result)}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
        {/* Logs Table/Cards */}
        <div className="rounded-3xl bg-white overflow-hidden">
          {loading ? (
            <div className="flex flex-col items-center p-12 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-gray-100">
                <RefreshCw className="w-6 h-6 text-gray-500 animate-spin" />
              </div>
              <p className="text-gray-500">{ui("audit.loadingAuditLogs")}</p>
            </div>
          ) : error ? (
            <div className="flex flex-col items-center p-12 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-red-50">
                <AlertCircle className="w-6 h-6 text-red-600" />
              </div>
              <p className="text-red-600">{uiKnown(error)}</p>
            </div>
          ) : logs.length === 0 ? (
            <div className="flex flex-col items-center p-12 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-gray-100">
                <Shield className="w-6 h-6 text-gray-500" />
              </div>
              <p className="font-medium text-gray-900">{ui("audit.noAuditLogsFound")}</p>
              <p className="text-sm text-gray-400 mt-2">{ui("audit.adjustYourFiltersOrTry")}</p>
            </div>
          ) : (
            <>
              <table className="mt-4 w-full table-fixed text-left text-sm">
                <thead className="border-b text-xs text-muted-foreground"><tr>
                  <th className="w-[16%] py-3">{ui("audit.timestamp")} {utc}</th>
                  <th className="w-[28%]">{ui("audit.action")}</th>
                  <th className="w-[22%]">{ui("audit.actor")}</th>
                  <th className="w-[18%]">{ui("audit.sourceTrigger")}</th>
                  <th>{ui("audit.result")}</th>
                </tr></thead>
                <tbody className="divide-y">
                  {logs.map(log => <tr key={log.id} className="cursor-pointer hover:bg-muted/50 focus-within:bg-muted/50" onClick={() => setDetail(log)}>
                    <td className="py-3 tabular-nums"><time dateTime={log.timestamp} title={new Date(log.timestamp).toLocaleString(uiLocale())}>
                      {log.timestamp.slice(11, 19)}<span className="block text-xs text-muted-foreground">{log.timestamp.slice(0, 10)}</span>
                    </time></td>
                    <td className="pr-3"><button className="flex items-center gap-2 text-left font-medium" type="button" onClick={() => setDetail(log)}>
                      <span className="rounded-lg bg-muted p-2">{getEventIcon(log.eventType)}</span>
                      <span className="break-words">{entryAction(log)}<span className="block text-xs font-normal text-muted-foreground">{auditEventText(log.eventType)}</span></span>
                    </button></td>
                    <td className="break-words pr-3">{actor(log)}{log.user.email !== actor(log) && <span className="block text-xs text-muted-foreground">{log.user.email}</span>}{receipt(log)}</td>
                    <td className="break-words pr-2">{source(log)}<span className="block text-xs text-muted-foreground">{trigger(log)}</span></td>
                    <td><span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium ${log.details?.outcome === "started" ? "bg-muted text-foreground" : log.result === AuditResult.SUCCESS ? "bg-green-50 text-green-800 dark:bg-green-950 dark:text-green-200" : log.result === AuditResult.FAILURE ? "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200" : "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200"}`}>{log.details?.outcome === "started" ? <Activity className="size-4" /> : getResultIcon(log.result)}{result(log)}</span></td>
                  </tr>)}
                </tbody>
              </table>
              {/* Pagination */}
              {logs.length > 0 && (
                <div className="flex flex-col sm:flex-row items-center justify-between px-4 sm:px-6 py-4 border-t border-gray-100 gap-4">
                  <div className="text-xs sm:text-sm text-gray-700 text-center sm:text-left">
                    {hasMore
                      ? ui("audit.showingFirstToLastMore", { first: firstShown, last: lastShown })
                      : ui("audit.showingFirstToLastOf", { first: firstShown, last: lastShown, total: lastShown })}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setPage(Math.max(1, pagination.page - 1))}
                      disabled={pagination.page === 1 || loading}
                      className="text-xs sm:text-sm"
                    >
                      <span className="hidden sm:inline">{ui("common.previous")}</span>
                      <span className="sm:hidden">{ui("audit.prev")}</span>
                    </Button>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min="1"
                        value={pagination.page}
                        onChange={(e) => {
                          const page = parseInt(e.target.value) || 1
                          setPage(Math.max(1, page))
                        }}
                        className="h-8 w-12 sm:w-16 px-1 sm:px-2 text-center border border-gray-200 rounded-full text-xs sm:text-sm"
                      />
                      {!hasMore && (
                        <span className="text-xs sm:text-sm text-gray-600">
                          {ui("audit.ofPage", { page: pagination.page })}
                        </span>
                      )}
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setPage(pagination.page + 1)}
                      disabled={!hasMore || loading}
                      className="text-xs sm:text-sm"
                    >
                      {ui("common.next")}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        </section>
        {canReadUnassigned && <details className="rounded-3xl bg-card p-6 text-sm" onToggle={event => {
          if (event.currentTarget.open) setUnassignedPage(current => current ?? 0)
          else setUnassignedPage(null)
        }}>
          <summary className="cursor-pointer font-medium">{ui("audit.unassignedHistory")}{inventory && <> ({inventory.total})</>}</summary>
          {!!inventory?.unreadable && <p role="alert" className="mt-3">{ui("audit.unreadableFiles", { total: inventory.unreadable })}</p>}
          {inventoryError ? <p role="alert">{ui("audit.failedToFetchAuditLogs")}</p> : !unassigned ? <p role="status">{ui("common.loading")}</p> : <>
            <table className="mt-4 w-full table-fixed text-left">
              <thead className="border-b text-xs text-muted-foreground"><tr>
                <th className="py-3">{ui("audit.timestamp")} {utc}</th><th>{ui("audit.action")}</th><th>{ui("audit.actor")}</th>
                <th>{ui("audit.sourceTrigger")}</th><th>{ui("audit.result")}</th>
              </tr></thead>
              <tbody className="divide-y">{unassigned.slice(0, 50).map(row => <tr key={row.id} className="break-words">
                <td className="py-3"><time title={new Date(row.timestamp).toLocaleString(uiLocale())}>{utcTime(row.timestamp)}</time></td>
                <td>{entryAction(row)}</td><td>{actor(row)}{receipt(row)}</td><td>{source(row)} · {trigger(row)}</td><td>{result(row)}</td>
              </tr>)}</tbody>
            </table>
            {(!!unassignedPage || unassigned.length > 50) && <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" disabled={!unassignedPage} onClick={() => setUnassignedPage((unassignedPage ?? 0) - 1)}>{ui("common.previous")}</Button>
              <Button variant="outline" disabled={unassigned.length <= 50} onClick={() => setUnassignedPage((unassignedPage ?? 0) + 1)}>{ui("common.next")}</Button>
            </div>}
          </>}
        </details>}
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">{ui("audit.about")}</summary>
          <div className="mt-4 grid grid-cols-2 gap-6 rounded-xl border bg-card p-5">
            <section><h3 className="font-medium text-foreground">{ui("audit.recordedList")}</h3>
              <ul className="mt-2 list-disc space-y-2 pl-5"><li>{ui("audit.runsCovered")}</li><li>{ui("audit.settingsCovered")}</li><li>{ui("audit.exportsCovered")}</li></ul>
            </section>
            <section><h3 className="font-medium text-foreground">{ui("audit.missingList")}</h3>
              <ul className="mt-2 list-disc space-y-2 pl-5"><li>{ui("audit.outside")}</li><li>{ui("audit.values")}</li><li>{ui("audit.skippedRuns")}</li></ul>
            </section>
          </div>
        </details>
        <Dialog open={!!detail} onOpenChange={open => { if (!open) setDetail(null) }}>
          {detail && <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
            <DialogTitle>{entryAction(detail)}</DialogTitle>
            <DialogDescription>{utcTime(detail.timestamp)} · {result(detail)} · {auditSeverityText(detail.severity)}</DialogDescription>
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 break-all text-sm">
              <dt>{ui("audit.actor")}</dt><dd>{actor(detail)} {detail.user.email !== actor(detail) && detail.user.email}{receipt(detail)}</dd>
              <dt>{ui("common.source")}</dt><dd>{source(detail)} · {trigger(detail)}</dd>
              <dt>{ui("audit.resource")}</dt><dd>{auditResourceText(detail.resource.type)} · {auditResourceName(detail)}</dd>
              <dt>{ui("audit.event")}</dt><dd>{auditEventText(detail.eventType)}</dd>
              {detail.details?.count != null && <><dt>{ui("audit.count")}</dt><dd>{detail.details.count}</dd></>}
              {detail.details?.cutoff && <><dt>{ui("audit.to")} {utc}</dt><dd>{utcTime(detail.details.cutoff)}</dd></>}
            </dl>
            {detail.job ? <AuditJobDetails key={detail.id} entry={detail} /> : detail.eventType.startsWith("RESTORE_") && <p>{ui("audit.changeDetailsUnavailable")}</p>}
            {typeof detail.details?.link === "string" && detail.details.link.startsWith("/portal/") && <Link className="underline" to={detail.details.link}>{ui("audit.openDecidingScreen")}</Link>}
            {operation && <div className="space-y-2 border-t pt-4 text-sm">
              <h3 className="font-medium">{ui("audit.related")}</h3>
              {relatedError && <p role="alert">{ui("audit.failedToFetchAuditLogs")}</p>}
              {related.filter(row => row.id !== detail.id).map(row => <button type="button" className="block text-left underline" key={row.id} onClick={() => setDetail(row)}>{utcTime(row.timestamp)} · {entryAction(row)} · {result(row)}</button>)}
            </div>}
            <details className="border-t pt-4 text-sm">
              <summary className="cursor-pointer font-medium">{ui("common.details")}</summary>
              <Button variant="outline" size="sm" className="my-2" onClick={async () => {
                try { await navigator.clipboard.writeText(JSON.stringify(detail, null, 2)); toast(ui("common.copied"), "success") }
                catch { toast(ui("settings.couldNotCopyTheRequest"), "error") }
              }}>{ui("common.copy")}</Button>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">{JSON.stringify(detail, null, 2)}</pre>
            </details>
          </DialogContent>}
        </Dialog>
      </div>
    </div>
  )
}

export default function AuditPage() {
  const { selectedTenant: tenant } = useSelectedTenant()
  const { status } = useLicense()
  const license = tenantLicense(status, tenant?.credentials?.tenantId)
  const key = JSON.stringify([tenant?.id, tenant?.credentials?.tenantId, tenant?.resources?.storageAccountName,
    !!status, !!license, allowsAuditLog(tenantPlan(license), license?.auditLog)])
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin text-purple-600" />
      </div>
    }>
      <AuditPageContent key={key} />
    </Suspense>
  )
}
