"use client"

import { useTenantAccess } from "@desktop/lib/tenant-access"
import { workloadsForFolder } from "../../../../shared/managed-access"
import { toast } from "@desktop/lib/toast"
import { uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "@desktop/components/TenantPrompt"
import { LEGACY_COMPARISON_NOTICE } from "../../../../shared/intune/backup-read-coverage"
import { stoppedEarly } from "../../../../shared/intune/backup-status"

import { BackupCoverage, BackupTypeDetails } from "@desktop/components/BackupCoverage"
import { COVERAGE_ISSUE_TEXT, groupBackupCoverage } from "../../../../shared/services/backup-coverage"
import { SavedItemsDialog } from "~/components/backup/saved-items-dialog"
import { InventoryDialog } from "~/components/backup/large-inventory"
import { ServiceBackupNotice } from "../../../../renderer/components/ServiceBackupNotice"

import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { AlertCircle, AlertTriangle, Calendar, CheckCircle, Download, GitBranch, ListChecks, Loader2, Play, RefreshCw, Timer, Upload } from "lucide-react"
import { useSelectedTenant, useTenantOperations, useTenants, type Tenant } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { Button } from "~/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { BackupProgressModal } from "~/components/tenants/backup-progress-modal"
import { BackupChangesDialog } from "~/components/backup/backup-changes-dialog"
import { CoverageDialog } from "~/components/backup/coverage-dialog"
import { BackupGuide } from "~/components/backup/backup-guide"
import { NO_CHANGES_IN_COMPARED_TYPES, typesNotCompared } from "~/components/backup/unknown-comparison-types"
import { PendingDirectoryRestores } from "~/components/backup/directory-restore"
import { RestoreWizard } from "~/components/backup/restore-wizard"
import { RecoveryDrill } from "~/components/backup/recovery-drill"
import { backupSizeText, sizeText } from "@desktop/lib/duration"
import { backupDate, backupDuration } from "~/lib/backup-job-display"
import { statusKind, statusLabel, TRIGGER_LABEL, type BackupSummary, type BackupTenant, type StatusKind } from "~/components/backup/types"
import { BackupSchedulePanel } from "@desktop/components/BackupSchedulePanel"
import { RunBackupDialog } from "@desktop/components/RunBackupDialog"
import { tenantLicense, useLicense, useTenantPlan } from "@desktop/lib/license"
import { otherTenantOfLicense } from "../../../../shared/other-tenant-restore"
import { useBackupList } from "@desktop/lib/backup-list"
import { bridge } from "@desktop/lib/bridge"
import { backupTypeTrends } from "~/lib/backup-trends"
import { retentionNote } from "@desktop/lib/plan-notes"
import { FirstBackupNote } from "@desktop/components/FirstBackupNote"
import { LegacySealedBackupsNotice } from "@desktop/components/LegacySealedBackupsNotice"
import { DamagedBackupFilesNotice } from "@desktop/components/DamagedBackupFilesNotice"
import type { BackupRetention } from "../../../../shared/ipc"
import { retentionBackupTime, selectRetentionTiers } from "../../../../shared/backup-retention"
import { allows, allowsAuditLog } from "../../../../shared/plans"
import { compareBackupServices } from "../../../../shared/services/presentation"
import { typeForFolder, type Item } from "../../../../shared/intune/registry"
import { autopilotDevicesCsv } from "../../../../shared/intune/autopilot-devices"
import { storageLabel } from "~/lib/storage-label"
import { changeTenantStorage, type StorageChoice } from "@desktop/lib/storage"
import { LinkedMessage } from "~/components/linked-message"
import { NoticeCard, noticeActionClass } from "@desktop/components/NoticeCard"
import { settingsHref } from "@desktop/lib/settings-section"

import { BACKUP_SERVICES, BACKUP_SERVICE_AREAS, matchesBackupService, parseBackupService, type BackupServiceFilter } from "@desktop/lib/backup-service"
import { LEGACY_FOLDERS } from "../../../../shared/intune/scope"
import { AUDIT_ARCHIVE_WARNING } from "../../../../shared/intune/audit-archive"
import { Notice, useSaveNotice } from "@desktop/components/oib/notices"

import { TENUVAULT_CLIENT_ID } from "../../../../shared/tenant-connection"
import { LOCAL_STORAGE_PREFIX } from "../../../../shared/constants"
import { servicePack } from "../../../../shared/services/permission-packs"
import { TenuVaultConsent } from "@desktop/components/TenuVaultConsent"

const intuneRestorePack = servicePack("intune", "restore")

type Tab = "backup" | "restore" | "drill" | "schedule"

const NO_BACKUPS: BackupSummary[] = []

const STATUS_STYLE: Record<StatusKind, { icon: typeof CheckCircle; iconBg: string; iconColor: string; badge: string }> = {
  success: { icon: CheckCircle, iconBg: "bg-green-50", iconColor: "text-green-700", badge: "bg-green-50 text-green-700" },
  warning: { icon: AlertTriangle, iconBg: "bg-amber-50", iconColor: "text-amber-700", badge: "bg-amber-50 text-amber-800" },
  failed: { icon: AlertCircle, iconBg: "bg-red-50", iconColor: "text-red-600", badge: "bg-red-50 text-red-700" },
  cancelled: { icon: AlertCircle, iconBg: "bg-gray-100", iconColor: "text-gray-500", badge: "bg-gray-100 text-gray-700" },
  running: { icon: Loader2, iconBg: "bg-blue-50", iconColor: "text-blue-600", badge: "bg-blue-50 text-blue-700" },
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** Changes since the previous backup; `first` when no older backup exists. */
function ChangesText({ backup, first }: { backup: BackupSummary; first: boolean }) {
  const ui = useUiText()
  if (backup.redacted) return <span className="text-gray-500">{ui("roles.hidden")}</span>
  if (backup.failedItemsOnly) return <span className="text-gray-500">{ui("common.notCompared")}</span>
  const unknown = backup.unknownTypes?.length ?? 0
  const gap = unknown || backup.legacyReadFailure
  const { added, modified, removed } = backup.changes ?? { added: 0, modified: 0, removed: 0 }
  const hasChanges = added + modified + removed > 0
  const qualification = unknown ? typesNotCompared(unknown) : ui("backup.comparisonCoverageUncertain")
  if (backup.largeInventory) return (
    <span className="block text-sm leading-5 text-gray-600" title={ui("backup.compareLargeInventoryOnThe")}>
      {backup.changes ? (gap && !hasChanges ? ui(NO_CHANGES_IN_COMPARED_TYPES) : ui("backup.policiesAddedAddedModifiedModified", { added, modified, removed })) : ui("backup.policiesNotCompared")}
      {gap && <span className="block">{qualification}</span>}
      <br />{ui("backup.inventoryOnDemand")}
    </span>
  )
  if (!backup.changes) return <span className="text-gray-500" title={first ? undefined : ui("backup.madeByAnOlderVersion")}>{first ? ui("common.firstBackup") : ui("common.notCompared")}</span>
  if (!hasChanges && !gap) return <span>{ui("common.none")}</span>
  return (
    <>
      {hasChanges ? (
        <span className="flex flex-wrap gap-x-2">
          {added > 0 && <span className="text-green-700">{ui("common.addedAdded", { added })}</span>}
          {modified > 0 && <span className="text-amber-800">{ui("backup.modifiedModified", { modified })}</span>}
          {removed > 0 && <span className="text-red-700">{ui("backup.removedRemoved", { removed })}</span>}
        </span>
      ) : <span>{ui(NO_CHANGES_IN_COMPARED_TYPES)}</span>}
      {gap && <span className="block text-xs font-normal text-gray-600">{qualification}</span>}
    </>
  )
}

export default function BackupRestorePage() {
  const ui = useUiText()
  const [searchParams, setSearchParams] = useSearchParams()
  const requested = searchParams.get("tab")
  const activeTab: Tab = requested === "restore" || requested === "drill" || requested === "schedule" ? requested : "backup"
  const service = parseBackupService(searchParams.get("service"))
  const [restoreRunning, setRestoreRunning] = useState(false)
  const setActiveTab = (tab: Tab) => setSearchParams(current => { const next = new URLSearchParams(current); next.set("tab", tab); return next })
  const setService = (value: string) => {
    if (restoreRunning) return
    setSearchParams(current => {
      const next = new URLSearchParams(current)
      if (value === "all") next.delete("service")
      else next.set("service", value)
      return next
    })
  }

  const tenants = useTenants()
  const { selectedTenantId, selectedTenant, setSelectedTenantId } = useSelectedTenant()
  const { updateTenant } = useTenantOperations()
  const changeStorage = (tenant: Tenant, choice: StorageChoice) => {
    updateTenant(tenant.id, changeTenantStorage(tenant, choice))
  }
  const requestedBackup = searchParams.get("backup")
  const requestedTenant = searchParams.get("tenant")?.toLowerCase()
  const [reviewTenant, setReviewTenant] = useState<string>()
  const timelineRef = useRef<HTMLDivElement>(null)
  // Notification links select the affected tenant and keep the requested tab.
  useEffect(() => {
    if (!requestedTenant || !tenants.length) return
    const match = tenants.find(t => t.credentials?.tenantId.toLowerCase() === requestedTenant)
    if (match && match.id !== selectedTenantId) setSelectedTenantId(match.id)
    if (match && searchParams.get("review") === "cleanup") setReviewTenant(requestedTenant)
    const next = new URLSearchParams(searchParams)
    next.delete("tenant")
    next.delete("review")
    setSearchParams(next, { replace: true })
  }, [requestedTenant, tenants, selectedTenantId, setSelectedTenantId, searchParams, setSearchParams])
  const sharedTenant = selectedTenant?.credentials?.tenantId
  const { reason } = useTenantAccess(sharedTenant)
  const restoreDenied = reason("restore")
  const plan = useTenantPlan(sharedTenant)
  const community = plan === "community"
  // Copying to other tenants is an MSP action; the main process also checks every target.
  const canCopyToTenants = plan !== null && allows(plan, "bulkActions")

  // Shared with the drift page and kept between visits: shown at once, refreshed in the background.
  const backupList = useBackupList(selectedTenant)
  const captures = backupList.backups ?? NO_BACKUPS
  const backups = useMemo(() => backupList.retryBackups?.length
    ? [...captures, ...backupList.retryBackups].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    : captures, [captures, backupList.retryBackups])
  const unavailableBackups = backups.filter(backup => backup.status.toLowerCase() === "unavailable")
  const [retention, setRetention] = useState<{ storage: string; rule: BackupRetention } | null>(null)
  // A tenant can move to another account, whose Windows service may keep backups for longer.
  const storage = `${sharedTenant}/${selectedTenant?.resources?.storageAccountName ?? ""}`
  useEffect(() => {
    if (activeTab !== "backup" || !sharedTenant) return
    let active = true
    void bridge.backups.retention(sharedTenant).then((rule) => { if (active) setRetention({ storage, rule }) }).catch(() => {})
    return () => { active = false }
  }, [activeTab, sharedTenant, storage, plan, backupList.loading])
  const rule = retention?.storage === storage ? retention.rule : undefined
  const keepsCopies = !!(rule?.retentionMonths || rule?.retentionYears)
  const tiers = useMemo(() => {
    if (!rule || !keepsCopies || rule.days === 0) return null
    const unread = (backupList.unread ?? []).map((id) => ({ id, retentionQuality: "unknown" as const }))
    const candidates = [...captures, ...unread].flatMap(({ id, retentionQuality }) => {
      const time = retentionBackupTime(id)
      return time === null || !retentionQuality ? [] : [{ id, time, quality: retentionQuality }]
    })
    return selectRetentionTiers(candidates, new Date(), rule.days, rule).tiers
  }, [backupList.unread, captures, keepsCopies, rule])
  const retentionMessage = keepsCopies ? null : retentionNote(plan, captures, new Date())
  const isLoading = backupList.loading && backupList.backups === null
  // The tenant and storage the list is for. Notices are keyed by it, so their state, such as a check
  // after a key import, never carries over to another tenant's list.
  const listIdentity = `${selectedTenant?.credentials?.tenantId?.toLowerCase() ?? ""}/${selectedTenant?.resources?.storageAccountName?.toLowerCase() ?? ""}`
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [restoreFrom, setRestoreFrom] = useState<string | null>(null)
  const [setupError, setSetupError] = useState("")
  const error = setupError || backupList.error
  // A failed refresh leaves the kept list (and its Refresh button) shown below the error.
  const blockingError = setupError || (backupList.backups === null ? backupList.error : "")
  const [runOpen, setRunOpen] = useState(false)
  const [coverageOpen, setCoverageOpen] = useState(false)
  // The running job keeps the tenant it started on, so switching tenants never moves its progress or completion.
  const [job, setJob] = useState<{ id: string; tenant: Tenant } | null>(null)
  const [showProgress, setShowProgress] = useState(false)
  const [completedBackup, setCompletedBackup] = useState<{ jobId: string; tenantId: string } | null>(null)
  const [changesOpen, setChangesOpen] = useState(false)
  const [isDownloading, setIsDownloading] = useState(false)
  // An ordinary-only option offered by the download route belongs to the list and scope the download started from.
  const [ordinaryOnly, setOrdinaryOnly] = useState<{ list: unknown; id: string; scope: string } | null>(null)
  // The tenant and storage on screen, and how often they changed, so an answer that arrives after a
  // switch, even one back to the same tenant, never applies.
  const scopeRef = useRef({ scope: "", generation: 0 })
  const [exportingDevices, setExportingDevices] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)

  const tenant: BackupTenant | null = useMemo(
    () =>
      selectedTenant?.credentials && selectedTenant.resources?.storageAccountName
        ? { name: selectedTenant.name, credentials: selectedTenant.credentials, storageAccountName: selectedTenant.resources.storageAccountName }
        : null,
    [selectedTenant?.name, selectedTenant?.credentials, selectedTenant?.resources?.storageAccountName],
  )
  const copyCandidates = tenants
    .filter((entry) => entry.id !== selectedTenantId && entry.credentials?.tenantId && entry.credentials.appId)
    .map((entry) => ({ tenantId: entry.credentials!.tenantId, appId: entry.credentials!.appId, name: entry.name, domain: entry.domain }))
  // Pro restores into the other tenant of its license, by the rule the main process enforces.
  const licenseStatus = useLicense().status
  // Coverage ended and Community covers another tenant: backups can be read and downloaded, nothing else.
  const readOnly = Boolean(sharedTenant && licenseStatus?.backupsReadOnlyTenantIds?.includes(sharedTenant.toLowerCase()))
  const readOnlyReason = readOnly ? ui("backup.readOnlyNeedsLicense") : undefined
  const auditLog = licenseStatus ? tenantLicense(licenseStatus, sharedTenant)?.auditLog : undefined
  const sourceTenantId = selectedTenant?.credentials?.tenantId
  const otherTenant = plan !== "pro" ? undefined : sourceTenantId && licenseStatus
    ? copyCandidates.find((candidate) => otherTenantOfLicense(licenseStatus.tenants, sourceTenantId, candidate.tenantId)) ?? null
    : null
  const trends = useMemo(() => backupTypeTrends(captures).filter(type => matchesBackupService(type.folder, service)).sort((a, b) => compareBackupServices(a.folder, b.folder)), [captures, service])
  const listed = backups.find((backup) => backup.id === selectedId) ?? null
  const scope = tenant ? `${tenant.credentials.tenantId}:${tenant.storageAccountName}` : ""
  if (scopeRef.current.scope !== scope) scopeRef.current = { scope, generation: scopeRef.current.generation + 1 }
  // Leaving a tenant ends its fallback, so coming back offers only the full download again.
  useEffect(() => { setOrdinaryOnly(null) }, [scope])
  const selected = listed
  const offerOrdinary = Boolean(listed && !listed.ordinaryOnlyExport && (listed.ordinaryOnlyAvailable || (ordinaryOnly?.list === backups && ordinaryOnly.id === listed.id && ordinaryOnly.scope === scope)))
  const latest = captures.find((backup) => backup.counts && statusKind(backup.status) === "success")

  useEffect(() => {
    if (!requestedTenant && !selectedTenantId && tenants[0]) setSelectedTenantId(tenants[0].id)
  }, [tenants, selectedTenantId, setSelectedTenantId, requestedTenant])

  // A refresh keeps the selected backup while it is still listed.
  useEffect(() => {
    setSelectedId((current) => (current && backups.some((backup) => backup.id === current) ? current : captures[0]?.id ?? backups[0]?.id ?? null))
  }, [backups, captures])

  // A Dashboard link selects its exact backup once the tenant's list has loaded.
  useEffect(() => {
    if (!requestedBackup || requestedTenant || backupList.backups === null) return
    if (backups.some(backup => backup.id === requestedBackup)) {
      setSelectedId(requestedBackup)
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: "start" }))
    }
    setSearchParams(current => {
      const next = new URLSearchParams(current)
      next.delete("backup")
      return next
    }, { replace: true })
  }, [requestedBackup, requestedTenant, backupList.backups, backups, setSearchParams])

  const fetchBackups = () => backupList.refresh({ force: true })

  const reviewingFiles = Boolean(reviewTenant && reviewTenant === selectedTenant?.credentials?.tenantId.toLowerCase())
  useEffect(() => {
    // A cached list can predate the backup that opened this link. Wait for its fresh
    // file counts before consuming the request to expand the notice.
    if (!reviewTenant || requestedTenant || backupList.loading || (reviewingFiles && backupList.backups === null && !blockingError)) return
    if (reviewingFiles) {
      timelineRef.current?.focus({ preventScroll: true })
      timelineRef.current?.scrollIntoView({ block: "start" })
    }
    setReviewTenant(undefined)
  }, [reviewTenant, requestedTenant, backupList.loading, backupList.backups, blockingError, reviewingFiles])

  useEffect(() => {
    setRestoreFrom(null)
    setSetupError("")
    if (!selectedTenant) return
    if (!selectedTenant.credentials || !selectedTenant.resources?.storageAccountName) {
      setSetupError(!selectedTenant.credentials ? ui("backup.tenantCredentialsAreMissingPlease") : ui("backup.backupStorageIsNotConfigured"))
    }
  }, [selectedTenant?.id, !!selectedTenant?.credentials, selectedTenant?.resources?.storageAccountName])

  const backupStarted = (id: string) => {
    if (!selectedTenant) return
    setCompletedBackup(null)
    setJob({ id, tenant: selectedTenant })
    setShowProgress(true)
  }

  const backupFinished = (success: boolean, needsAttention = false) => {
    // Keep unread types and other problems visible until the admin closes the result.
    if (success && !needsAttention) {
      setShowProgress(false)
      setJob(null)
    }
    // The backup progress provider records lastBackup on the tenant the job ran for.
    if (success && job) {
      if (job.tenant.credentials) setCompletedBackup({ jobId: job.id, tenantId: job.tenant.credentials.tenantId.toLowerCase() })
      // Show the new backup, the newest in the list.
      setSelectedId(null)
    }
  }

  const download = async (backup: BackupSummary, chooseOrdinary = false) => {
    if (!tenant) return
    const startedFrom = backups, startedIn = `${tenant.credentials.tenantId}:${tenant.storageAccountName}`, generation = scopeRef.current.generation
    const ordinaryOnlyCopy = backup.ordinaryOnlyExport === true || chooseOrdinary
    setIsDownloading(true)
    try {
      const response = await fetch("/api/download-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId: backup.id, largeInventory: backup.largeInventory === true || Boolean(backup.companionId) || backup.ordinaryOnlyAvailable === true || ordinaryOnlyCopy, ordinaryOnly: ordinaryOnlyCopy }),
      })
      if (!response.ok) {
        const problem = await response.json().catch(() => ({}))
        if (problem.ordinaryOnlyAvailable && response.status === 503) { if (scopeRef.current.generation === generation) setOrdinaryOnly({ list: startedFrom, id: backup.id, scope: startedIn }) }
        else if (problem.ordinaryOnlyAvailable) void fetchBackups()
        throw new Error(problem.error || ui("backup.failedToDownloadBackup"))
      }
      if (response.headers.get("content-type")?.includes("application/json")) return
      if (response.headers.get("content-type")?.includes("application/json")) { await response.json(); return }
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = `${backup.id}${ordinaryOnlyCopy ? "-ordinary-only" : ""}.${response.headers.get("content-type") === "application/x-tar" ? "tar" : "zip"}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (failure) {
      toast(ui("backup.failedToDownloadBackupError", { error: failure instanceof Error ? uiKnown(failure.message) : ui("backup.unknownError") }), "error")
    } finally {
      setIsDownloading(false)
    }
  }

  // The backed-up Autopilot devices as CSV, read through the same routes the restore wizard uses.
  const exportDevices = async (backup: BackupSummary) => {
    if (!tenant) return
    setExportingDevices(true)
    try {
      const credentials = { ...tenant.credentials, storageAccountName: tenant.storageAccountName, subscriptionId: "local", resourceGroupName: "local", backupId: backup.id }
      const call = async <T,>(path: string, body: unknown): Promise<T> => {
        const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        const json = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error((json as { error?: string }).error || ui("backup.theBackupCouldNotBe"))
        return json as T
      }
      const contents = await call<{ content?: { groups?: Array<{ folder: string; policies: Array<{ path: string }> }> } }>("/api/list-backup-contents", credentials)
      const paths = (contents.content?.groups ?? []).filter((group) => group.folder === "AutopilotDevices").flatMap((group) => group.policies.map((policy) => policy.path))
      const devices: Item[] = []
      for (let start = 0; start < paths.length; start += 2000) {
        const preview = await call<{ items: Array<{ snapshot?: Item; error?: string }> }>("/api/restore-preview", { ...credentials, paths: paths.slice(start, start + 2000) })
        for (const item of preview.items) if (item.snapshot && !item.error) devices.push(item.snapshot)
      }
      if (devices.length < paths.length) throw new Error(ui("backup.missingOfTotalDeviceFiles", { missing: paths.length - devices.length, total: paths.length }))
      const url = URL.createObjectURL(new Blob([autopilotDevicesCsv(devices)], { type: "text/csv;charset=utf-8" }))
      const link = document.createElement("a")
      link.href = url
      link.download = `${backup.id}-autopilot-devices.csv`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (failure) {
      toast(ui("backup.failedToExportTheAutopilot", { error: failure instanceof Error ? uiKnown(failure.message) : ui("backup.unknownError") }), "error")
    } finally {
      setExportingDevices(false)
    }
  }

  const restore = (backup: BackupSummary) => {
    if (!restoreRunning) setRestoreFrom(backup.id)
    setActiveTab("restore")
  }

  return (
    <div className="space-y-8 p-8">
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("common.backupRestore")}</h1>
          <p className="mt-2 text-base text-gray-500">
            {ui("backup.backUpYourServicesSee")}{" "}
            <button type="button" className="inline-flex items-center gap-1 text-blue-800 underline underline-offset-2 hover:text-blue-900" onClick={() => setCoverageOpen(true)}>
              <ListChecks className="h-4 w-4" aria-hidden="true" />
              {ui("backup.whatsCovered")}
            </button>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {tenants.length > 0 && (
            <Select value={selectedTenantId?.toString()} onValueChange={(value) => setSelectedTenantId(Number(value))}>
              <SelectTrigger aria-label={ui("common.selectTenant")} className="h-11 w-[240px]">
                <SelectValue placeholder={ui("backup.selectATenant")} />
              </SelectTrigger>
              <SelectContent>
                {tenants.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id.toString()}>
                    <div className="flex items-center gap-2">
                      <div className={cn("h-2 w-2 rounded-full", entry.status === "healthy" ? "bg-green-500" : entry.status === "warning" ? "bg-amber-500" : "bg-red-500")} />
                      {entry.name}
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button size="lg" className="cursor-pointer bg-coral-600 text-white hover:bg-coral-700" title={reason("backup.run") ?? readOnlyReason} disabled={!tenant || readOnly || !!reason("backup.run")} onClick={() => setRunOpen(true)}>
            <Play className="h-4 w-4" />
            {ui("common.runBackup")}
          </Button>
        </div>
      </div>

      <nav className="inline-flex flex-wrap gap-1 rounded-full bg-white p-1.5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        {[
          { id: "backup" as const, label: ui("backup.backupHistory"), icon: Download },
          { id: "restore" as const, label: ui("common.restore"), icon: Upload },
          { id: "drill" as const, label: ui("common.recoveryDrill"), icon: Timer },
          { id: "schedule" as const, label: ui("common.schedule"), icon: Calendar },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              if (tab.id === "restore" && !restoreRunning) setRestoreFrom(null)
              setActiveTab(tab.id)
            }}
            className={cn(
              "flex h-10 items-center gap-2 rounded-full px-5 text-sm font-medium transition-colors",
              activeTab === tab.id ? "bg-primary text-primary-foreground" : "text-gray-500 hover:bg-gray-100 hover:text-gray-900",
            )}
          >
            <tab.icon className="h-4 w-4" />
            {tab.label}
          </button>
        ))}
      </nav>

      {activeTab !== "schedule" && <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="backup-service" className="text-sm font-medium text-gray-700">{ui("backup.service")}</label>
        <select id="backup-service" value={service} disabled={restoreRunning} aria-describedby={restoreRunning ? "backup-service-locked" : undefined} onChange={event => setService(event.target.value)} className="h-10 rounded-full border border-border bg-card px-4 text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
          <option value="all">{ui("common.all")}</option>
          {BACKUP_SERVICES.map(entry => <option key={entry.id} value={entry.id}>{uiKnown(entry.label)}</option>)}
        </select>
        {restoreRunning && <p id="backup-service-locked" className="text-sm text-gray-500">{ui("backup.serviceCannotBeChangedWhile")}</p>}
        <p className="text-sm text-gray-500">{ui("backup.filtersContentsAndTypeLists")}</p>
      </div>}

      {activeTab !== "schedule" && selectedTenant?.credentials && <ServiceBackupNotice tenantId={selectedTenant.credentials.tenantId} />}

      {tenants.length === 0 && <TenantPrompt />}

      {readOnly && <NoticeCard tone="warning" summary={ui("backup.readOnlySummary")}
        details={<p>{ui("backup.readOnlyDetails")}</p>}
        action={<Link className={noticeActionClass} to="/license">{ui("backup.readOnlyAddLicense")}</Link>} />}

      {activeTab === "backup" && tenant && !readOnly && <BackupGuide key={listIdentity} tenantId={tenant.credentials.tenantId}
        captures={blockingError ? null : backupList.backups} run={() => setRunOpen(true)} />}

      {activeTab !== "schedule" && selectedTenant && isLoading && (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
          <span className="ml-2 text-gray-600">{ui("common.loadingBackups")}</span>
        </div>
      )}
      {activeTab !== "schedule" && selectedTenant && error && !isLoading && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{uiKnown(error)}</AlertDescription>
        </Alert>
      )}

      {activeTab === "backup" && selectedTenant && !isLoading && !blockingError && (
        <div className="space-y-6">
          <div ref={timelineRef} tabIndex={-1} aria-label={ui("backup.backupTimeline")} role="region" className="scroll-mt-4 rounded-3xl bg-white p-6 sm:p-8">
            <div className="mb-6 flex items-center justify-between">
              <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("backup.backupTimeline")}</h2>
              <Button variant="outline" size="sm" onClick={() => void fetchBackups()} disabled={backupList.loading}>
                <RefreshCw className={cn("mr-2 h-4 w-4", backupList.loading && "animate-spin")} />
                {ui("common.refresh")}
              </Button>
            </div>

            {completedBackup && completedBackup.tenantId === selectedTenant?.credentials?.tenantId.toLowerCase() && (
              <div className="mb-4"><FirstBackupNote key={completedBackup.jobId} plan={plan} /></div>
            )}
            <DamagedBackupFilesNotice
              key={`damaged:${listIdentity}`}
              revealDetails={reviewingFiles}
              count={backupList.damagedFiles}
              kinds={backupList.damagedKinds}
              names={backupList.damagedFileNames}
              unavailable={unavailableBackups.length}
              tenantId={selectedTenant.credentials?.tenantId}
              onImported={() => backupList.refresh({ force: true })}
              listLoading={backupList.loading}
              listError={backupList.error}
            />
            {/* A missing file can block cleanup even when every file still on disk opens. */}
            {backupList.damagedFiles === 0 && unavailableBackups.length > 0 && tenant?.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && (
              <NoticeCard key={`unavailable:${listIdentity}`} className="mb-4" tone="warning" revealDetails={reviewingFiles}
                summary={ui("backup.countBackupsAreUnavailableNew", { count: unavailableBackups.length })}
                details={<>
                  <p>{ui("backup.missingFilesCanKeepAutomatic")}</p>
                  <ul className="space-y-2">{unavailableBackups.map(backup => (
                    <li key={backup.id}><span className="font-medium">{backupDate(backup.timestamp)}</span> {uiKnown(backup.error) || ui("backup.thisBackupCouldNotBe")}</li>
                  ))}</ul>
                </>} />
            )}
            {(backupList.unresolved > 0 || Boolean(backupList.warnings?.length)) && <NoticeCard className="mb-4"
              tone={backupList.unresolved > 0 ? "error" : "warning"}
              summary={backupList.unresolved > 0 ? ui("common.countBackupsCouldNotBe", { count: backupList.unresolved })
                : ui("backup.countBackupListWarnings", { count: new Set(backupList.warnings).size })}
              details={backupList.warnings?.length ? <ul className="list-disc pl-4">
                {[...new Set(backupList.warnings)].map(warning => <li key={warning}>{uiKnown(warning)}</li>)}
              </ul> : undefined} />}
            <LegacySealedBackupsNotice key={`sealed:${listIdentity}`} count={backupList.sealed} onImported={async () => { await backupList.refresh({ force: true }) }} />
            {retentionMessage && selectedTenant.credentials && <NoticeCard className="mb-4"
              summary={ui("backup.backupHistoryIsLimitedBy")}
              details={retentionMessage}
              dismiss={{ kind: "tip", tenantId: selectedTenant.credentials.tenantId, id: "backup-retention" }}
              action={<button type="button" className={noticeActionClass} onClick={() => void bridge.license.open("buy", { source: "note-retention" })}>{ui("common.seePlans")}</button>} />}

            {backups.length === 0 ? (
              <div className="flex flex-col items-center py-12 text-center">
                <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-gray-100">
                  <Download className="h-6 w-6 text-gray-500" />
                </div>
                <p className="font-medium text-gray-900">{backupList.damagedFiles > 0 ? ui("backup.noReadableBackupsFoundFor") : ui("backup.noBackupsFoundForThis")}</p>
                <p className="mt-1 text-sm text-gray-500">{backupList.damagedFiles > 0 ? ui("backup.someBackupsMayBeMissing") : ui("backup.restoresNeedABackupFrom")}</p>
              </div>
            ) : (
              <div className="-mx-2 space-y-1">
                {backups.map((backup) => {
                  const kind = statusKind(backup.status)
                  const style = STATUS_STYLE[kind]
                  const tier = tiers?.get(backup.id)
                  return (
                    <div key={backup.id} className="flex gap-4">
                      <div className={cn("ml-2 mt-4 flex h-11 w-11 shrink-0 items-center justify-center rounded-full", style.iconBg)}>
                        <style.icon className={cn("h-5 w-5", style.iconColor, kind === "running" && "animate-spin")} />
                      </div>
                      <button
                        type="button"
                        className={cn("flex-1 rounded-2xl border p-4 text-left transition-colors", selectedId === backup.id ? "border-primary" : "border-transparent hover:bg-gray-50")}
                        onClick={() => {
                          setSelectedId(backup.id)
                          requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }))
                        }}
                      >
                        <div className="mb-2 flex items-start justify-between gap-2">
                          <div>
                            <h3 className="font-medium text-gray-900">{backupDate(backup.timestamp)}</h3>
                            <p className="text-sm text-gray-500">{backup.scope ? uiKnown(backup.scope.description) : ui("backup.everythingMadeBeforeBackupChoices")}</p>
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            {tier && <span title={ui("backup.keptByTheMonthlyOr")} className="rounded-full bg-secondary px-2.5 py-1 text-xs font-medium text-gray-700">{tier === "Monthly" ? ui("backup.monthlyCopy") : tier === "Yearly" ? ui("backup.yearlyCopy") : ui("backup.monthlyAndYearlyCopy")}</span>}
                            {backup.profile && <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-gray-700">{backup.profile}</span>}
                            {backup.shared && <span className="text-xs font-medium">{ui("roles.shared")}</span>}
                            {backup.type && <span className={cn("rounded-full px-2.5 py-1 text-xs font-medium", backup.type === "scheduled" ? "bg-blue-50 text-blue-700" : "bg-muted text-gray-700")}>{uiKnown(TRIGGER_LABEL[backup.type])}</span>}
                            <span className={cn("rounded-full px-2.5 py-1 text-xs font-medium", style.badge)}>{uiKnown(statusLabel(backup.status, backup.coverage))}</span>
                            {kind === "success" && !backup.coverage && <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-gray-700">{ui("backup.coverageUnknown")}</span>}
                            {backup.untrustedDate && <span className={cn("rounded-full px-2.5 py-1 text-xs font-medium", STATUS_STYLE.warning.badge)} title={ui("backup.thisBackupHasAFuture")}>{ui("backup.untrustedDate")}</span>}
                            {backup.coverage === "incomplete" && <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-gray-700">{ui("common.coverageIncomplete")}</span>}
                          </div>
                        </div>
                        <div className="mt-3 grid grid-cols-2 gap-4 text-sm xl:grid-cols-[1fr_1fr_1fr_2fr]">
                          <div>
                            <span className="text-xs text-gray-500">{ui("common.items")}</span>
                            <p className="mt-0.5 font-medium text-gray-900">{backup.totalPolicies}</p>
                          </div>
                          <div>
                            <span className="text-xs text-gray-500">{ui("backup.size")}</span>
                            <p className="mt-0.5 font-medium text-gray-900">{backupSizeText(backup)}</p>
                          </div>
                          <div>
                            <span className="text-xs text-gray-500">{ui("common.duration")}</span>
                            <p className="mt-0.5 font-medium text-gray-900">{backupDuration(backup.duration)}</p>
                          </div>
                          <div>
                            <span className="text-xs text-gray-500">{ui("common.changes")}</span>
                            <div className="mt-0.5 font-medium text-gray-900">
                              <ChangesText backup={backup} first={backup.id === captures[captures.length - 1]?.id} />
                            </div>
                          </div>
                        </div>
                        <span className="mt-3 inline-block text-sm font-medium text-blue-800 underline underline-offset-4">
                          {ui("backup.viewDetails")}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {captures.length > 0 && <BackupTrends trends={trends} backupCount={captures.length} />}

          {selected && tenant && (
            <BackupDetails
              ref={detailRef}
              backup={selected}
              service={service}
              credentials={{ ...tenant.credentials, storageAccountName: tenant.storageAccountName }}
              first={selected.id === captures[captures.length - 1]?.id}
              storageAccountName={tenant.storageAccountName}
              downloading={isDownloading}
              exportingDevices={exportingDevices}
              onChanges={() => setChangesOpen(true)}
              onDownload={() => void download(selected)}
              onDownloadOrdinary={offerOrdinary ? () => void download(selected, true) : undefined}
              onExportDevices={() => void exportDevices(selected)}
              onRestore={() => restore(selected)}
              readOnlyReason={readOnlyReason}
              auditTenant={allowsAuditLog(plan, auditLog) ? tenant : null}
            />
          )}
        </div>
      )}

      {/* Sidebar filters can also change the tab. Keep restore progress and results mounted. */}
      {tenant && (
        <div hidden={activeTab !== "restore"} className="space-y-6">
          {restoreDenied && !restoreRunning ? <p role="status">{restoreDenied}</p> : <>
          {!reason("restore", ["entra"]) && <PendingDirectoryRestores key={`${tenant.credentials.tenantId}:${tenant.credentials.appId}`} tenant={tenant} active={activeTab === "restore"} />}
          {readOnly && !restoreRunning ? <p role="status">{readOnlyReason}</p> : !isLoading && !blockingError && <RestoreWizard
            key={`${selectedTenant?.id}:${restoreFrom ?? ""}`}
            service={service}
            active={activeTab === "restore"}
            onRunningChange={setRestoreRunning}
            tenant={tenant}
            backups={backups}
            initialBackupId={restoreFrom}
            plan={plan}
            community={community}
            canCopyToTenants={canCopyToTenants}
            copyCandidates={copyCandidates}
            otherTenant={otherTenant}
          />}
          </>}
        </div>
      )}

      {tenant && !isLoading && !blockingError && activeTab === "drill" && (
        readOnly ? <p role="status">{readOnlyReason}</p> : reason("restore", ["intune"]) ? <p>{reason("restore", ["intune"])}</p> : <RecoveryDrill key={tenant.credentials.tenantId} tenant={tenant} backups={backups} plan={plan} active={activeTab === "drill"} copyTargets={copyCandidates.map(({ tenantId, appId, name }) => ({ tenantId, appId, name }))} />
      )}

      {activeTab === "schedule" && selectedTenant?.credentials && <BackupSchedulePanel tenantId={selectedTenant.credentials.tenantId} tenantName={selectedTenant.name} tenant={selectedTenant} onStorageChange={changeStorage} openCloudSetup={searchParams.get("runner") === "azure"} />}

      <CoverageDialog open={coverageOpen} onOpenChange={setCoverageOpen} />
      <RunBackupDialog open={runOpen} onOpenChange={setRunOpen} tenant={tenant} counts={latest?.counts} uncounted={latest ? [...(latest.scope?.excluded ?? []), ...(latest.skippedTypes ?? []), ...(latest.failedTypes ?? []), ...(latest.notRead ?? []), ...(latest.signedInOnly ?? [])] : undefined} onStarted={backupStarted} />

      {job && (
        <BackupProgressModal
          open={showProgress}
          onOpenChange={setShowProgress}
          tenantName={job.tenant.name}
          credentials={job.tenant.credentials ? { tenantId: job.tenant.credentials.tenantId, appId: job.tenant.credentials.appId, clientSecret: job.tenant.credentials.clientSecret } : null}
          resources={
            job.tenant.resources
              ? { subscriptionId: job.tenant.resources.subscriptionId, resourceGroupName: job.tenant.resources.resourceGroupName, automationAccountName: job.tenant.resources.automationAccountName, storageAccountName: job.tenant.resources.storageAccountName }
              : null
          }
          jobId={job.id}
          onComplete={backupFinished}
        />
      )}

      {selected && tenant && (
        <BackupChangesDialog
          open={changesOpen}
          onOpenChange={setChangesOpen}
          tenant={tenant}
          backup={selected}
          previous={backups.find((backup) => backup.id === selected.comparedWith)}
        />
      )}
    </div>
  )
}

/** Duration and size per policy type, from the listed backups. No extra reads happen for this. */
function BackupTrends({ trends, backupCount }: { trends: ReturnType<typeof backupTypeTrends>; backupCount: number }) {
  const ui = useUiText()
  const sizeChange = (value: number | null, points: number) => (value === null ? (points < 2 ? ui("backup.onlyOneBackup") : ui("backup.notRecorded")) : `${value > 0 ? "+" : value < 0 ? "-" : ""}${sizeText(Math.abs(value))}`)
  const durationChange = (value: number | null, points: number) => (value === null ? (points < 2 ? ui("backup.onlyOneBackup") : ui("backup.notRecorded")) : `${value > 0 ? "+" : value < 0 ? "-" : ""}${backupDuration(Math.abs(value))}`)
  return (
    <div className="rounded-3xl bg-white p-6 sm:p-8">
      <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("backup.trendsByPolicyType")}</h2>
      <p className="mt-1 text-sm text-gray-500">
        {ui("backup.sizeIsTheStoredSize")}
      </p>
      {backupCount < 2 && <p className="mt-3 text-sm text-gray-500">{ui("backup.onlyOneBackupIsRecorded")}</p>}
      {trends.length === 0 ? (
        <p className="mt-4 text-sm text-gray-500">{ui("backup.noPolicyCountsWereRecorded")}</p>
      ) : (
        <div className="mt-5 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-xs text-gray-500">
                <th className="py-2 pr-4 font-medium">{ui("common.type")}</th>
                <th className="py-2 pr-4 font-medium">{ui("common.backups")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.itemsLatest")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.sizeLatest")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.sizeAverage")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.sizeChange")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.backupDurationLatest")}</th>
                <th className="py-2 pr-4 font-medium">{ui("backup.backupDurationAverage")}</th>
                <th className="py-2 font-medium">{ui("backup.durationChange")}</th>
              </tr>
            </thead>
            <tbody>
              {trends.map((trend) => (
                <tr key={trend.folder} className="border-b border-gray-50">
                  <td className="py-2.5 pr-4 text-gray-900">{capitalize(uiKnown(typeForFolder(trend.folder)?.label ?? trend.folder))}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{trend.points.length}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{trend.latestCount}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{trend.latestSizeBytes === null ? ui("backup.notRecorded") : sizeText(trend.latestSizeBytes)}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{trend.averageSizeBytes === null ? ui("backup.notRecorded") : sizeText(Math.round(trend.averageSizeBytes))}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{sizeChange(trend.sizeChangeBytes, trend.points.length)}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{backupDuration(trend.latestDurationSeconds)}</td>
                  <td className="py-2.5 pr-4 text-gray-600">{trend.averageDurationSeconds === null ? ui("backup.notRecorded") : backupDuration(Math.round(trend.averageDurationSeconds))}</td>
                  <td className="py-2.5 text-gray-600">{durationChange(trend.durationChangeSeconds, trend.points.length)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

interface BackupDetailsProps {
  credentials: Record<string, unknown>
  service: BackupServiceFilter
  backup: BackupSummary
  first: boolean
  storageAccountName: string
  downloading: boolean
  exportingDevices: boolean
  onChanges: () => void
  onDownload: () => void
  /** Offered after the full download was refused while the ordinary items can still be exported. */
  onDownloadOrdinary?: () => void
  onExportDevices: () => void
  onRestore: () => void
  /** Why this tenant's backups can only be read and downloaded. */
  readOnlyReason?: string
  auditTenant: BackupTenant | null
  ref: React.Ref<HTMLDivElement>
}

/** Everything known about one backup, from its metadata and file listing. */
function BackupDetails({ credentials, service, backup, first, storageAccountName, downloading, exportingDevices, onChanges, onDownload, onDownloadOrdinary, onExportDevices, onRestore, readOnlyReason, auditTenant, ref }: BackupDetailsProps) {
  const ui = useUiText()
  const [browsing, setBrowsing] = useState<string | null>(null)
  const kind = statusKind(backup.status)
  // Damaged or unreadable files of this backup on this device: nothing can be read from it.
  const unavailable = backup.status === "unavailable"
  const counts = backup.counts ?? {}
  const excluded = new Set(backup.scope?.excluded ?? [])
  const included = new Set(backup.scope?.included ?? [...LEGACY_FOLDERS, ...Object.keys(counts)])
  const empty = new Set(backup.emptyTypes ?? [])
  const unread = new Set([...(backup.notRead ?? []), ...(backup.skippedTypes ?? []), ...(backup.failedTypes ?? []), ...Object.keys(backup.notReadCauses ?? {}), ...(backup.largeProblems ?? []).map(problem => problem.folder)])
  const largeReasons = new Map(backup.largeProblems?.map(problem => [problem.folder, problem.reason]))
  const readable = backup.readableTypes && new Set(backup.readableTypes)
  const selectedAreas = new Set([...included, ...unread, ...Object.keys(counts)].map(folder => typeForFolder(folder)?.area))
  const optionalArea = (area?: string) => area === "Windows 365" || area === "Cloud PKI"
  const isReadable = (folder: string) => !unavailable && !largeReasons.has(folder) && !unread.has(folder)
    && (!optionalArea(typeForFolder(folder)?.area) || backup.scope?.included?.includes(folder))
    && (readable?.has(folder) ?? (empty.has(folder) || backup.coverage === "complete" || (backup.scope != null && !backup.scope.included && kind === "success" && backup.coverage == null)))
  const signedInOnly = new Set(backup.signedInOnly ?? [])
  const selected = [...included].filter(folder => !excluded.has(folder) && !signedInOnly.has(folder))
  const optionalRefusal = (folder: string) => {
    const cause = backup.notReadCauses?.[folder]
    return typeForFolder(folder)?.optionalAvailabilityReason && (cause === "license" || cause === "permission") && backup.notReadReasons?.[folder]
  }
  const optionalNotices = [...new Set(selected.filter(folder => service === "all" || matchesBackupService(folder, service)).flatMap(folder => optionalRefusal(folder) || []))]
  const coverage = groupBackupCoverage([...included].filter(folder => !excluded.has(folder)), folder => isReadable(folder) ? "readable" : backup.notReadCauses?.[folder] ?? "unknown")
  const leftOut = (folder: string) => excluded.has(folder) || Boolean(backup.scope && !included.has(folder))
  const statusFor = (folder: string, count: number) => {
    // What only a signed-in admin can read is left out with its reason; no permission changes that.
    if (signedInOnly.has(folder)) return uiKnown(backup.notReadReasons?.[folder]) ?? ui("backup.notIncludedInThisBackup")
    if (leftOut(folder)) return ui("backup.notIncludedInThisBackup")
    if (isReadable(folder)) return count > 0 ? null : ui("backup.noneInTheTenant")
    const reason = largeReasons.get(folder) ?? backup.notReadReasons?.[folder]
    const cause = backup.notReadCauses?.[folder] ?? "unknown"
    return reason || unread.has(folder) ? ui("backup.issueNotReadReason", { issue: uiKnown(COVERAGE_ISSUE_TEXT[cause]), reason: uiKnown(reason) ?? ui("backup.seeTheBackupLogFor") }) : ui("backup.coverageUnknown")
  }
  const groups = BACKUP_SERVICE_AREAS.filter(group => service === "all" || service === group.id).map(group => ({
    ...group,
    areas: group.areas.filter(({ area }) => !optionalArea(area) || selectedAreas.has(area)).map(({ area, types }) => {
      const rows = types.map(type => {
        const count = counts[type.folder] ?? 0
        return { ...type, count, status: statusFor(type.folder, count) }
      })
      return {
        area,
        count: rows.reduce((sum, row) => sum + row.count, 0),
        excluded: rows.every(row => leftOut(row.folder)),
        rows,
      }
    }),
  }))
  const canBrowseBackup = !unavailable && !(backup.shared && stoppedEarly(backup.status))
  const canBrowseOrdinary = canBrowseBackup && !(backup.shared && backup.ordinaryStoppedEarly) && kind !== "running"
  // Directory objects are saved in their own index instead of the manifest, and only a complete index can be listed.
  const canBrowseInventory = (type: { folder: string; volume?: "large"; count: number }) => type.volume === "large" && type.count > 0 && canBrowseBackup
    && Boolean(backup.largeInventory || backup.companionId) && !unread.has(type.folder) && !leftOut(type.folder)
  const { reason } = useTenantAccess(String(credentials.tenantId))
  const canBrowse = (type: { folder: string; volume?: "large"; count: number }) => !reason("history.read", workloadsForFolder(type.folder))
    && (type.volume === "large" ? canBrowseInventory(type) : type.count > 0 && canBrowseOrdinary)
  const browsable = groups.flatMap(group => group.areas.flatMap(area => area.rows.filter(canBrowse)))
  const savedType = browsable.find(type => type.folder === browsing && type.volume !== "large")
  const failed = new Set(backup.failedTypes ?? [])
  const skipped = new Set(backup.skippedTypes ?? [])
  const recordedCoverage = !unavailable && backup.scope?.included !== undefined && backup.readableTypes !== undefined
  const omitted = [...new Set([...unread, ...(recordedCoverage ? selected.filter(folder => !isReadable(folder)) : [])])]
    .filter(folder => !excluded.has(folder) && !optionalRefusal(folder) && !signedInOnly.has(folder) && (service === "all" || matchesBackupService(folder, service)))
    .map(folder => {
      const cause = backup.notReadCauses?.[folder]
      const category = cause && cause !== "unknown" ? "access"
        : failed.has(folder) || largeReasons.has(folder) ? "failure"
        : skipped.has(folder) ? "access" : "unknown"
      const reason = cause && cause !== "unknown" ? uiKnown(COVERAGE_ISSUE_TEXT[cause])
        : category === "failure" ? ui("backup.couldNotBeRead")
        : category === "access" ? ui("common.needsAccess") : ui("backup.causeUnknown")
      const recorded = largeReasons.get(folder) ?? backup.notReadReasons?.[folder]
      return { folder, category, detail: recorded ? `${reason}. ${uiKnown(recorded)}` : reason }
    })
  const raw = reason("raw.export")
  const maskedItems = (backup.maskedItems ?? []).filter(item => service === "all" || matchesBackupService(item.Folder, service))
  const access = omitted.filter(entry => entry.category === "access").length
  const unknown = omitted.filter(entry => entry.category === "unknown").length
  const failedTypes = omitted.filter(entry => entry.category === "failure").length
  const failures = service === "all" ? backup.failures ?? 0 : 0
  // A real failure leads, so the warning tone never reads as if missing access were the error.
  const coverageSummary = [
    failures > 0 ? ui("backup.countItemsOrTypesCould", { count: failures })
      : failedTypes > 0 && ui("common.countTypesCouldNotBe", { count: failedTypes }),
    access > 0 && ui("common.needsAccessForCountBackup", { count: access }),
    unknown > 0 && ui("backup.coverageUnknownForCountTypes", { count: unknown }),
  ].filter(Boolean).join(" ")
  const statusSummary = unavailable ? ui("backup.thisBackupCouldNotBe")
    : backup.status === "incomplete" && !backup.ordinaryOnlyAvailable ? ui("backup.thisBackupStoppedBeforeIt")
    : kind === "failed" && backup.status !== "incomplete" ? ui("backup.thisBackupFailed")
    : kind === "cancelled" ? ui("backup.thisBackupWasCancelled")
    : backup.status === "unknown" ? ui("backup.theStatusOfThisBackup")
    : backup.warning || kind === "warning" && (!coverageSummary || failures > 0 || failedTypes > 0) ? ui("backup.thisBackupCompletedWithWarnings") : ""
  const statusDetail = unavailable ? ui("backup.thisBackupCannotBeDownloaded")
    : kind === "cancelled" || kind === "failed" && backup.totalPolicies > 0 && !backup.ordinaryOnlyAvailable
      ? ui("backup.onlyThePoliciesSavedBefore")
      : backup.status === "unknown" ? ui("backup.driftDetectionDoesNotOffer") : ""

  return (
    <div ref={ref} className="rounded-3xl bg-white p-6 sm:p-8">
      <div className="mb-5 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("backup.backupDetails")}</h2>
          <p className="text-sm text-gray-500">{backupDate(backup.timestamp)}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={onChanges} disabled={!!reason("history.read") || (!backup.changes && !backup.redacted) || unavailable} title={reason("history.read") || (backup.changes || backup.redacted ? undefined : ui("backup.thereIsNoEarlierBackup"))}>
            <GitBranch className="mr-1 h-4 w-4" />
            {ui("backup.viewChanges")}
          </Button>
          <Button variant="outline" size="sm" onClick={onDownload} title={raw} disabled={!!raw || downloading || unavailable}>
            {downloading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Download className="mr-1 h-4 w-4" />}
            {backup.ordinaryOnlyExport ? ui("backup.downloadOrdinaryOnly") : ui("common.download")}
          </Button>
          {onDownloadOrdinary && (
            <Button variant="outline" size="sm" onClick={onDownloadOrdinary} title={raw} disabled={!!raw || downloading || unavailable}>
              <Download className="mr-1 h-4 w-4" />
              {ui("backup.downloadOrdinaryOnly")}
            </Button>
          )}
          <Button size="sm" className="bg-coral-600 text-white hover:bg-coral-700" onClick={onRestore} title={reason("restore") ?? readOnlyReason} disabled={!!reason("restore") || !!readOnlyReason || kind === "running" || backup.totalPolicies === 0 || unavailable}>
            <RefreshCw className="mr-1 h-4 w-4" />
            {ui("backup.restoreFromThisBackup")}
          </Button>
        </div>
      </div>

      <div className="mb-6 space-y-2">
        {maskedItems.length > 0 && <NoticeCard
          summary={ui("backup.encryptedValueNotSavedNeeds")}
          action={String(credentials.appId).toLowerCase() === TENUVAULT_CLIENT_ID
            ? <TenuVaultConsent tenantId={String(credentials.tenantId)} plan={{ packs: [intuneRestorePack] }}
                active label={ui("common.addAccess")} restore={{ id: "intune", label: "Intune" }} />
            : <Link className={noticeActionClass} to={`${settingsHref("services")}&tenant=${encodeURIComponent(String(credentials.tenantId))}#service-intune`}>{ui("common.addAccess")}</Link>}
          details={<ul>{maskedItems.map(item => <li key={`${item.Folder}/${item.Id}`}>{item.Name}</li>)}</ul>}
        />}

        {(statusSummary || backup.legacyReadFailure) && <NoticeCard
          summary={statusSummary || ui("common.someOlderBackupFilesCould")}
          tone={kind === "failed" ? "error" : kind === "warning" ? "warning" : "neutral"}
          details={statusDetail || backup.error || backup.warning || backup.legacyReadFailure ? <>
            {statusDetail && <p>{statusDetail}</p>}
            {backup.error && <p>{uiKnown(backup.error)}</p>}
            {backup.warning && <p><LinkedMessage text={backup.warning} /></p>}
            {backup.legacyReadFailure && <p>{uiKnown(LEGACY_COMPARISON_NOTICE)}</p>}
          </> : undefined}
        />}
        {optionalNotices.map(reason => <NoticeCard key={reason} summary={uiKnown(reason)} />)}
        {(coverageSummary || (service === "all" && backup.coverage === "incomplete" && optionalNotices.length === 0)) && <NoticeCard
          summary={coverageSummary || ui("backup.backupCoverageIsIncomplete")}
          tone={failures || failedTypes ? "error" : "neutral"}
          action={access > 0 && <Link className={noticeActionClass} to={`${settingsHref("services")}&tenant=${encodeURIComponent(String(credentials.tenantId))}`}>{ui("common.addAccess")}</Link>}
          details={omitted.length > 0 || failures > 0 ? <>
            <BackupTypeDetails entries={omitted} />
            {failures > 0 && <p>{ui("backup.seeTheBackupLogForIndividual")}</p>}
          </> : undefined}
        />}
      </div>

      <div className="mb-6 grid grid-cols-2 gap-4 text-sm lg:grid-cols-4">
        {[
          [ui("common.items"), String(backup.totalPolicies)],
          [ui("backup.size"), backupSizeText(backup)],
          [ui("common.duration"), backupDuration(backup.duration)],
        ].map(([label, value]) => (
          <div key={label} className="flex flex-col rounded-2xl bg-gray-50 p-4">
            <span className="text-xs text-gray-500">{label}</span>
            <p className="mt-auto pt-1 text-2xl font-medium tracking-tight text-gray-900">{value}</p>
          </div>
        ))}
        <div className="flex flex-col rounded-2xl bg-gray-50 p-4">
          <span className="text-xs text-gray-500">{ui("backup.changesSinceThePreviousBackup")}</span>
          <div className="mt-auto pt-1 text-2xl font-medium tracking-tight text-gray-900">
            <ChangesText backup={backup} first={first} />
          </div>
        </div>
      </div>

      {backup.scope && <div className="mb-6">
        <BackupCoverage coverage={coverage.filter(row => service === "all" || service === row.service)} emptyLabel={ui("backup.notIncluded")} countsOnly />
      </div>}

      {savedType && <SavedItemsDialog key={`${credentials.tenantId}/${storageAccountName}/${backup.id}/${savedType.folder}`}
        credentials={credentials} backupId={backup.id} timestamp={backup.timestamp} type={savedType} onClose={() => setBrowsing(null)} />}
      <InventoryDialog credentials={credentials} backupId={backup.companionId ?? backup.id} timestamp={backup.timestamp} types={browsable.filter(canBrowseInventory)} folder={browsing} onFolderChange={setBrowsing} onClose={() => setBrowsing(null)} />
      <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
        <div>
          <h3 className="mb-3 text-xs font-medium text-gray-500">{ui("backup.contents")}</h3>
          {browsable.length > 0 && <p className="mb-3 text-sm text-gray-500">{ui("backup.browseHint")}</p>}
          <div className="space-y-4">
            {!reason("audit.read") && auditTenant && backup.auditArchive && <AuditArchiveDetails key={`${auditTenant.credentials.tenantId}/${backup.id}`} backup={backup} tenant={auditTenant} />}
            {!reason("audit.read") && auditTenant && backup.auditArchive && backup.auditArchivePartial && (
              <p className="rounded-xl bg-gray-50 px-3 py-2.5 text-sm text-gray-700">{ui("backup.auditLogArchivedUpTo", { to: backupDate(backup.auditArchive.to) })}</p>
            )}
            {!reason("audit.read") && auditTenant && backup.auditArchiveWarning && <p className="rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">{uiKnown(AUDIT_ARCHIVE_WARNING)}</p>}
            {groups.map(group => (
              <section key={group.id} aria-label={uiKnown(group.label)}>
                <h4 className="mb-2 text-sm font-medium text-gray-900">{uiKnown(group.label)}</h4>
              <div className="space-y-2">
                {group.areas
                  .filter((entry) => !entry.excluded)
                  .map((entry) => (
                    <details key={entry.area} open={entry.rows.some(canBrowseInventory) || undefined} className="group rounded-xl bg-gray-50 px-3 py-2.5 text-sm">
                      <summary className="flex cursor-pointer list-none items-center justify-between">
                        <span className="text-gray-700">{uiKnown(entry.area)}</span>
                        {entry.count > 0 && <span className="font-medium text-gray-900">{entry.count.toLocaleString(uiLocale())}</span>}
                      </summary>
                      <ul className="mt-2 space-y-1 border-t border-gray-100 pt-2 text-xs">
                        {[...entry.rows].sort((a, b) => Number(canBrowse(b)) - Number(canBrowse(a))).map((type) => (
                          <li key={type.folder} className="flex items-start justify-between gap-2 text-gray-600">
                            <span>{capitalize(uiKnown(type.label))}</span>
                            <span className="min-w-0 text-right">
                              {type.folder === "AutopilotDevices" && type.count > 0 && !unavailable && (
                                <button type="button" className="font-medium text-coral-700 underline disabled:text-gray-400" title={raw ?? readOnlyReason} disabled={!!raw || !!readOnlyReason || exportingDevices} onClick={onExportDevices}>
                                  {exportingDevices ? ui("backup.exporting") : ui("common.exportCsv")}
                                </button>
                              )}
                              {canBrowse(type) && (
                                <button type="button" className="font-medium text-blue-700 underline" aria-label={ui("largeInventory.browseType", { type: uiKnown(type.label) })} onClick={() => setBrowsing(type.folder)}>
                                  {ui("largeInventory.browse")}
                                </button>
                              )}
                              {type.count > 0 && <span className="ml-2">{type.count.toLocaleString(uiLocale())}</span>}
                              {type.status && <span className="block break-words text-gray-500">{type.status}</span>}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ))}
                {group.areas
                  .filter((entry) => entry.excluded)
                  .map((entry) => (
                    <div key={entry.area} className="flex justify-between gap-2 rounded-xl px-3 py-2 text-sm text-gray-500">
                      <span>{uiKnown(entry.area)}</span>
                      <span className="text-right">{ui("backup.notIncludedInThisBackup")}</span>
                    </div>
                  ))}
              </div>
              </section>
            ))}
          </div>
        </div>
        <div>
          <h3 className="mb-3 text-xs font-medium text-gray-500">{ui("backup.aboutThisBackup")}</h3>
          <dl className="divide-y divide-gray-100 text-sm">
            {[
              [ui("backup.runStatus"), uiKnown(statusLabel(backup.status, backup.coverage))],
              [ui("backup.started"), backup.type ? uiKnown(TRIGGER_LABEL[backup.type]) : ui("backup.notRecorded")],
              [ui("common.included"), backup.scope?.included ? ui("backup.totalTypes", { total: backup.scope.included.length }) : uiKnown(backup.scope?.description) ?? ui("backup.notRecorded")],
              [ui("backup.stored"), storageLabel(storageAccountName)],
              [ui("backup.backupId"), backup.id],
            ].map(([label, value]) => (
              <div key={label} className="flex items-baseline justify-between gap-4 py-2.5 first:pt-0">
                <dt className="text-gray-500">{label}</dt>
                <dd className={cn("text-right font-medium text-gray-900", value === backup.id && "font-mono text-xs")}>{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </div>
  )
}

function AuditArchiveDetails({ backup, tenant }: { backup: BackupSummary; tenant: BackupTenant }) {
  const ui = useUiText()
  const notice = useSaveNotice()
  const raw = useTenantAccess(tenant.credentials.tenantId).reason("raw.export")
  const window = backup.auditArchive!
  const exportAudit = (format: "csv" | "json") => void notice.save(async () => {
    const response = await fetch("/api/download-backup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId: backup.id, auditArchiveFormat: format }),
    })
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || ui("backup.archivedAuditLogNotRead"))
    const result = await response.json() as { saved: boolean; fileName: string; path?: string }
    return { ...result, fileName: result.path?.split(/[\\/]/).pop() ?? result.fileName }
  })

  return (
    <div className="rounded-xl bg-gray-50 px-3 py-2.5 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-gray-900">{ui("backup.intuneAuditLog")}</span>
        <span className="text-gray-700">{ui("backup.countAuditEvents", { count: window.count })}</span>
      </div>
      <p className="mt-1 text-xs text-gray-600">{ui("backup.auditLogWindow", { from: backupDate(window.from), to: backupDate(window.to) })}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" title={raw} disabled={!!raw || notice.saving} onClick={() => exportAudit("json")}>{ui("backup.exportAuditLogJson")}</Button>
        <Button variant="outline" size="sm" title={raw} disabled={!!raw || notice.saving} onClick={() => exportAudit("csv")}>{ui("common.exportCsv")}</Button>
      </div>
      <Notice result={notice.result} onDismiss={notice.clear} className="mt-2" />
    </div>
  )
}
