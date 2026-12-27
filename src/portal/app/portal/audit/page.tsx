"use client"

import { type UiKey, uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { ErrorPanel } from "@desktop/components/ErrorBoundary"
import { TenantPrompt } from "@desktop/components/TenantPrompt"
import { useState, useLayoutEffect, useEffect, useRef, Suspense } from "react"
import { Link, useSearchParams } from "react-router-dom"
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
import { GatedButton, LockedPreview } from "@desktop/components/PlanGate"
import { tenantLicense, tenantPlan, useLicense } from "@desktop/lib/license"
import { toast } from "@desktop/lib/toast"
import { OWN_OPERATION_NOTICE } from "~/lib/audit/export"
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
        <p>{uiKnown(stageLabels[job.stage] ?? job.stage.replaceAll("-", " "))} · {ui(auditStatus[job.status])}{job.trigger ? ` · ${uiKnown(triggerLabels[job.trigger] ?? job.trigger)}` : ""}</p>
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
  const allowed = allowsAuditLog(plan, license?.auditLog)
  const [cleaning, setCleaning] = useState(false)
  const [pendingCount, setPendingCount] = useState<number | null>(0)
  const [pendingDurable, setPendingDurable] = useState(false)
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
  const [lastRefresh, setLastRefresh] = useState(new Date())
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
  const queryKey = JSON.stringify([tenantKey, dateRange, filters, appliedSearch])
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
          filter: {
            ...dateFilter,
            searchQuery: appliedSearch || undefined,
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
        setPendingDurable(error.pendingDurable === true)
        throw new Error(error.error || ui("audit.failedToFetchAuditLogs"))
      }

      const data = await response.json()
      if (request.signal.aborted) return
      const entries: AuditLogEntry[] = data.data || []
      setLogs(entries.slice(0, pagination.pageSize))
      setHasMore(entries.length > pagination.pageSize)
      setPendingCount(data.pendingCount ?? 0)
      setPendingDurable(data.pendingDurable === true)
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
    setLastRefresh(new Date())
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
              searchQuery: appliedSearch || undefined,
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
      const description = ui("audit.cleanupPreview", { total: preview.count, date: new Date(preview.cutoff).toISOString() })
      if (!preview.count) { toast(description, "success"); return }
      const ready = await confirm({ title: ui("audit.removeOldOperationHistory"), description, confirmLabel: ui("audit.removeEntries"), destructive: true })
      if (!ready || request.signal.aborted) return
      const result = await run(false, preview.cutoff)
      if (!request.signal.aborted) toast(ui("audit.cleanupDone", { total: result.count }), "success")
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

  // Get severity color
  const getSeverityColor = (severity: AuditSeverity) => {
    switch (severity) {
      case AuditSeverity.CRITICAL:
        return 'text-primary-foreground bg-primary'
      case AuditSeverity.ERROR:
        return 'text-red-700 bg-red-50'
      case AuditSeverity.WARNING:
        return 'text-amber-800 bg-amber-50'
      default:
        return 'text-blue-700 bg-blue-50'
    }
  }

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

  if (!status) {
    return (
      <div className="flex-1 space-y-8 p-8">
        <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.auditLog")}</h1>
        {licenseError !== null ? (
          <ErrorPanel title={ui("shell.couldNotLoadLicenseStatus")} message={uiKnown(licenseError)}>
            <Button type="button" onClick={() => void retryLicense().catch(() => {})}>{ui("common.retry")}</Button>
          </ErrorPanel>
        ) : <Loader2 className="h-5 w-5 animate-spin" />}
      </div>
    )
  }
  if (!allowed) {
    return (
      <div className="flex-1 p-8">
        <div className="mx-auto max-w-7xl space-y-8">
          <div>
            <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.auditLog")}</h1>
            <p className="mt-2 max-w-3xl text-base text-gray-500">{uiKnown(OWN_OPERATION_NOTICE)}</p>
          </div>
          <LockedPreview
            feature="auditLog"
            summary={ui("audit.aSearchableHistoryOfThe")}
            points={[
              ui("audit.backupsRestoresPolicyChangesAnd"),
              ui("audit.filtersByDateEventType"),
              ui("audit.csvAndJsonExportsWith"),
            ]}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 p-8">
      <div className="mx-auto max-w-7xl space-y-8">
        {pendingCount === null && <div role="alert" className="rounded-xl bg-amber-50 p-4 text-amber-900">{ui("audit.pendingAuditEventsCouldNot")}</div>}
        {pendingCount !== null && pendingCount > 0 && <div role="alert" className="rounded-xl bg-amber-50 p-4 text-amber-900">{ui("audit.pendingCountAuditEventS", { pendingCount })}{" "}{pendingDurable ? ui("audit.theyAreKeptEncryptedOn") : ui("audit.theyAreHeldInMemory")}{" "}{ui("audit.refreshThisHistoryToRetry")}</div>}
        {stats?.unassignedCount > 0 && <p role="status">{ui("audit.unassigned", { total: stats.unassignedCount })}</p>}
        {statsError && <div role="alert" className="rounded-xl bg-amber-50 p-4 text-amber-900">{uiKnown(statsError)}</div>}
        {/* Header */}
        <div>
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.auditLog")}</h1>
              <p className="mt-2 max-w-3xl text-base text-gray-500">{uiKnown(OWN_OPERATION_NOTICE)}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {confirmDialog}
              <CleanupButton plan={plan} auditLog={license?.auditLog} cleaning={cleaning} loading={loading} onCleanup={() => void handleCleanup()} />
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
                {autoRefresh && (
                  <span className="text-xs text-gray-500">
                    {ui("audit.lastLastRefresh", { lastRefresh: lastRefresh.toLocaleTimeString(uiLocale()) })}
                  </span>
                )}
              </div>
              <Button
                variant="outline"
                size="lg"
                onClick={() => {
                  fetchLogs()
                  fetchStats()
                  setLastRefresh(new Date())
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
                    {ui("common.export")}
                    <ChevronDown className="w-3 h-3 ml-1" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onSelect={() => void handleExport('json')}>{ui("audit.exportAsJson")}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void handleExport('csv')}>{ui("audit.exportAsCsv")}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {/* Stats Summary */}
          {stats && (
            <div className="grid grid-cols-2 gap-4 mt-8">
              <div className="rounded-3xl bg-white p-6">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-sm text-gray-500">{ui("audit.totalEvents")}</p>
                    <p className="mt-3 text-3xl font-medium tracking-tight text-gray-900">{stats.summary.totalEvents}</p>
                  </div>
                  <span className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-100">
                    <Activity className="w-4 h-4 text-gray-600" />
                  </span>
                </div>
              </div>
              <div className="rounded-3xl bg-white p-6">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-sm text-gray-500">{ui("audit.successRate")}</p>
                    <p className="mt-3 text-3xl font-medium tracking-tight text-green-700">{auditRateText(stats.summary.successRate)}</p>
                  </div>
                  <span className="flex h-10 w-10 items-center justify-center rounded-full bg-green-50">
                    <CheckCircle2 className="w-4 h-4 text-green-700" />
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Search and Filters */}
        <div>
          <div className="space-y-4">
            {/* Search Bar */}
            <form onSubmit={handleSearch} className="flex gap-2">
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
                <label htmlFor="audit-from" className="text-xs text-gray-500">{ui("audit.from")}</label>
                <input
                  id="audit-from" type="date"
                  value={dateRange.startDate}
                  onChange={(e) => setDateRange(prev => ({ ...prev, startDate: e.target.value }))}
                  className="border-0 bg-transparent px-1 text-sm text-gray-900 focus:outline-none"
                />
              </div>
              <div className="flex h-9 items-center gap-2 rounded-full border border-gray-200 bg-white pl-4 pr-2">
                <label htmlFor="audit-to" className="text-xs text-gray-500">{ui("audit.to")}</label>
                <input
                  id="audit-to" type="date"
                  value={dateRange.endDate}
                  onChange={(e) => setDateRange(prev => ({ ...prev, endDate: e.target.value }))}
                  className="border-0 bg-transparent px-1 text-sm text-gray-900 focus:outline-none"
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
              {/* Desktop Table View */}
              <div className="hidden lg:block overflow-x-auto">
                <table className="w-full">
                <thead className="border-b border-gray-100">
                  <tr>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("audit.timestamp")}
                    </th>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("audit.event")}
                    </th>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("common.user")}
                    </th>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("audit.action")}
                    </th>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("audit.resource")}
                    </th>
                    <th className="text-left px-6 py-4 text-xs font-medium text-gray-500">
                      {ui("audit.result")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {logs.map((log) => (
                    <tr key={log.id} className="hover:bg-gray-50">
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
                        <div>
                          <div>{new Date(log.timestamp).toLocaleDateString(uiLocale())}</div>
                          <div className="text-xs text-gray-500">
                            {new Date(log.timestamp).toLocaleTimeString(uiLocale())}
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {getEventIcon(log.eventType)}
                          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize ${getSeverityColor(log.severity)}`}>
                            {auditSeverityText(log.severity)}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm">
                        <div>
                          <div className="font-medium text-gray-900">{auditActorText(log)}</div>
                          <div className="text-xs text-gray-500">{log.user.email}</div>
                        </div>
                      </td>
                      <td className="px-6 py-4 text-sm text-gray-900">
                        {uiKnown(log.action)}
                        {log.job ? <AuditJobDetails entry={log} /> : log.eventType.startsWith("RESTORE_") ? <p className="mt-1 text-xs text-gray-500">{ui("audit.changeDetailsUnavailable")}</p> : null}
                      </td>
                      <td className="px-6 py-4 text-sm text-gray-900">
                        <div>
                          <div className="font-medium">{auditResourceName(log)}</div>
                          <div className="text-xs text-gray-500">{auditResourceText(log.resource.type)}</div>
                          {typeof log.details?.link === "string" && log.details.link.startsWith("/portal/") && (
                            <Link to={log.details.link} className="text-xs font-medium text-gray-900 underline underline-offset-2">{ui("audit.openDecidingScreen")}</Link>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {getResultIcon(log.result)}
                          <span className="text-sm">{log.job ? ui(auditStatus[log.job.status]) : auditResultText(log.result)}</span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </div>

              {/* Mobile Card View */}
              <div className="block lg:hidden">
                <div className="divide-y divide-gray-100">
                  {logs.map((log) => (
                    <div key={log.id} className="p-4 hover:bg-gray-50">
                      <div className="flex items-start justify-between mb-2">
                        <div className="flex items-center gap-2">
                          {getEventIcon(log.eventType)}
                          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium capitalize ${getSeverityColor(log.severity)}`}>
                            {auditSeverityText(log.severity)}
                          </span>
                        </div>
                        <div className="text-xs text-gray-500">
                          {new Date(log.timestamp).toLocaleTimeString(uiLocale())}
                        </div>
                      </div>
                      
                      <div className="space-y-2">
                        <div>
                          <p className="font-medium text-sm text-gray-900">{uiKnown(log.action)}</p>
                          {log.job ? <AuditJobDetails entry={log} /> : log.eventType.startsWith("RESTORE_") ? <p className="text-xs text-gray-500">{ui("audit.changeDetailsUnavailable")}</p> : null}
                          <p className="text-xs text-gray-600 mt-0.5">
                            {auditResourceText(log.resource.type)}: {auditResourceName(log)}
                            {typeof log.details?.link === "string" && log.details.link.startsWith("/portal/") && (
                              <> <Link to={log.details.link} className="font-medium text-gray-900 underline underline-offset-2">{ui("audit.openDecidingScreen")}</Link></>
                            )}
                          </p>
                        </div>
                        
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-xs font-medium text-gray-700">{auditActorText(log)}</p>
                            <p className="text-xs text-gray-500">{log.user.email}</p>
                          </div>
                          <div className="flex items-center gap-1">
                            {getResultIcon(log.result)}
                            <span className="text-xs text-gray-600">{log.job ? ui(auditStatus[log.job.status]) : auditResultText(log.result)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              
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
