"use client"

import { NoticeCard } from "@desktop/components/NoticeCard"

import { RestoreAccess, useRestoreAccess } from "@desktop/components/RestoreAccess"

import { UnknownComparisonTypes } from "~/components/backup/unknown-comparison-types"

import { LargeComparison } from "~/components/backup/large-inventory"
import { useState, useEffect, useMemo, useRef } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useTenants, useSelectedTenant } from "~/contexts/TenantContext"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "~/components/ui/dialog"
import {
  GitCompare,
  AlertTriangle,
  Info,
  Download,
  Settings,
  FileText,
  Shield,
  Smartphone,
  Package,
  RefreshCw,
  Check,
  X,
  Plus,
  Pencil,
  Minus,
  Loader2,
  FileJson,
  FileSpreadsheet,
  ChevronDown,
  Database,
  Search,
  BellPlus,
} from "lucide-react"
import { cn } from "~/lib/utils"
import { useTenantPlan } from "@desktop/lib/license"
import { bridge } from "@desktop/lib/bridge"
import { FeatureApiError } from "@desktop/lib/feature-api"
import { showFeaturePlanError } from "@desktop/lib/plan-dialog"
import { revertibleDriftCount, shouldShowDriftNote } from "@desktop/lib/plan-notes"
import { GatedButton } from "@desktop/components/PlanGate"
import { alertForPolicyHref } from "@desktop/lib/alert-links"
import { FilterChips, FilterSelect, SearchInput } from "@desktop/components/FilterControls"
import { cancelDriftScan, loadDriftResult, onDriftScanFinished, startDriftScan, useDriftJob, useDriftResult, useDriftResultFailure } from "@desktop/lib/drift-jobs"
import { useDriftAttribution } from "@desktop/lib/drift-attribution"
import { RunOverlay } from "@desktop/components/RunOverlay"
import { driftRunHeading, driftRunSteps } from "../../../../shared/intune/drift-run"
import { refreshBackupList, useBackupList } from "@desktop/lib/backup-list"
import { backupTarget, trackBackup, whenBackupEnds } from "@desktop/lib/backups"
import { toast } from "@desktop/lib/toast"
import { RunBackupDialog } from "@desktop/components/RunBackupDialog"
import { useBackupProgress } from "~/contexts/BackupProgressContext"
import { Button } from "~/components/ui/button"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { RevertProgressModal } from "~/components/drift/revert-progress-modal"
import { ChangeList } from "~/components/drift/change-list"
import { BackupPairPicker } from "~/components/drift/backup-pair-picker"
import { formatDate, TRIGGER_LABEL, type BackupSummary } from "~/components/backup/types"
import { backupCompleteness, driftActionBlockers, type Drift, type DriftBackupRef, type SettingNames } from "../../../../shared/intune/drift"
import { settingLabel } from "../../../../shared/intune/drift-format"
import { driftCsv, driftExportName, driftJson } from "../../../../shared/intune/drift-export"
import { driftFilterActive, driftFilterText, driftSearchText, driftTypes, filterDrifts, NO_DRIFT_FILTER, type DriftFilter } from "../../../../shared/intune/drift-filter"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu"

/** "Oct 6, 2026, 02:00 (scheduled)", or only the date when the trigger was not recorded. */
function backupLabel(backup: DriftBackupRef): string {
  const trigger = backup.trigger && backup.trigger in TRIGGER_LABEL ? ` (${TRIGGER_LABEL[backup.trigger as keyof typeof TRIGGER_LABEL].toLowerCase()})` : ""
  return `${formatDate(backup.timestamp)}${trigger}`
}

const NO_BACKUPS: BackupSummary[] = []

/** Added green, modified amber, deleted red: the same on every badge, icon and count. */
const CHANGE_STYLE: Record<Drift["changeType"], { label: string; tone: string; dot: string; Icon: typeof Plus }> = {
  added: { label: "Added", tone: "bg-green-50 text-green-700", dot: "bg-green-600", Icon: Plus },
  modified: { label: "Modified", tone: "bg-amber-50 text-amber-800", dot: "bg-amber-500", Icon: Pencil },
  deleted: { label: "Deleted", tone: "bg-red-50 text-red-700", dot: "bg-red-600", Icon: Minus },
}

/** The first changed settings by name, such as "Allow Cloud Protection, Password minimum length and 3 more". */
function changedSettings(drift: Drift, names?: SettingNames): string {
  const labels = [...new Set((drift.changes ?? []).map(change => settingLabel(change, names).label))]
  if (labels.length <= 3) return labels.join(", ")
  return `${labels.slice(0, 3).join(", ")} and ${labels.length - 3} more`
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/** Tenants whose page already started its first scan in this session. */
const autoStarted = new Set<string>()

/** Drifts by policy type, types in alphabetical order. */
function byType(drifts: Drift[]): Array<{ type: string; drifts: Drift[] }> {
  const groups = new Map<string, Drift[]>()
  for (const drift of drifts) groups.set(drift.type, [...(groups.get(drift.type) ?? []), drift])
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([type, entries]) => ({ type, drifts: entries }))
}

function EmptyState({ icon, title, children }: { icon: React.ReactNode; title: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-3xl bg-white px-6 py-14 text-center">
      <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-gray-100 text-gray-500">{icon}</div>
      <h3 className="text-lg font-medium tracking-tight text-gray-900">{title}</h3>
      {children && <div className="mx-auto mt-2 max-w-lg text-sm text-gray-500">{children}</div>}
    </div>
  )
}

export default function DriftDetectionPage() {
  const tenants = useTenants()
  const { selectedTenant, setSelectedTenantId } = useSelectedTenant()
  const plan = useTenantPlan(selectedTenant?.credentials?.tenantId)
  const tenantId = selectedTenant?.credentials?.tenantId?.toLowerCase()
  const storageAccountName = selectedTenant?.resources?.storageAccountName
  const job = useDriftJob(tenantId)
  const { result, loaded } = useDriftResult(tenantId)
  const attribution = useDriftAttribution(result?.drifts.length ? tenantId : undefined, result?.jobId)
  const attributionById = useMemo(() => new Map(attribution.items?.map(item => [item.id, item])), [attribution.items])
  const running = job?.status === "running"
  // The running scan shows as a full-page overlay (RunOverlay), like a CIS assessment. It stays
  // up until the finished scan's saved result is the one on screen, then the results summary is
  // revealed. A scan this page started (Compare, or the re-scan after a revert) captures focus;
  // the auto-started first scan and a scan joined on arrival do not.
  const startedHere = useRef(false)
  const sawRunningJob = useRef<string | null>(null)
  const sawForTenant = useRef<string | undefined>(undefined)
  const [revealedJobId, setRevealedJobId] = useState<string | null>(null)
  const [resultReadyJobId, setResultReadyJobId] = useState<string | null>(null)
  // Kept in the store per tenant, so one tenant's unresolved failure survives switching away.
  const resultLoadFailedJobId = useDriftResultFailure(tenantId)
  const [cancelError, setCancelError] = useState<{ jobId: string; message: string } | null>(null)
  const currentJob = useRef(job)
  currentJob.current = job
  // Tracked during render, reset before record in the same pass: an effect would run after
  // the tenant-change reset below and lose the job this page mounted into, so its completion
  // would lift the overlay onto the previous result without a reveal.
  if (sawForTenant.current !== tenantId) {
    sawForTenant.current = tenantId
    sawRunningJob.current = null
  }
  if (running && job) sawRunningJob.current = job.jobId
  // The store re-reads the saved result before it announces a completed scan, so this also
  // lifts the overlay when that read could not produce the new result. A failed read keeps
  // the cached result in the store, so it must be named as the earlier one, with a retry.
  // Only the current job's announcement lifts the overlay: a superseded scan announced late
  // (its read was held, then discarded) must not touch the newer scan's readiness.
  useEffect(() => onDriftScanFinished((finished, load) => {
    if (finished.status !== "completed" || finished.tenantId !== tenantId) return
    if (finished.jobId !== currentJob.current?.jobId || load === "superseded") return
    setResultReadyJobId(finished.jobId)
  }), [tenantId])
  useEffect(() => {
    if (result && sawRunningJob.current === result.jobId) {
      sawRunningJob.current = null
      setRevealedJobId(result.jobId)
    }
  }, [result?.jobId])
  const finishing = !!job && job.status === "completed" && sawRunningJob.current === job.jobId && result?.jobId !== job.jobId && resultReadyJobId !== job.jobId
  const showOverlay = !!selectedTenant && !!job && (running || finishing)

  const [selectedDrift, setSelectedDrift] = useState<Drift | null>(null)
  const [filter, setFilter] = useState<DriftFilter>(NO_DRIFT_FILTER)
  const [error, setError] = useState("")
  // Kept between visits and refreshed in the background, so the picker does not wait for the list again.
  const backupList = useBackupList(selectedTenant)
  const backups = backupList.backups ?? NO_BACKUPS
  const backupsLoaded = backupList.backups !== null
  const backupsLoading = backupList.loading && !backupsLoaded
  // A backup started here is watched until it ends, then the tenant's list is read again so it can be
  // picked. The watch outlives this page and is read from the job itself, not the progress panel.
  const { addJob } = useBackupProgress()
  const [backingUp, setBackingUp] = useState(false)
  const canBackUp = !!selectedTenant?.credentials && !!storageAccountName
  const [latestMode, setLatestMode] = useState(true)
  const [pair, setPair] = useState<{ baseline: string | null; comparison: string | null }>({ baseline: null, comparison: null })
  // Set once the admin picks a backup, so loading the list or a result does not override the choice.
  const pairTouched = useRef(false)
  const [revertingDrift, setRevertingDrift] = useState<Drift | null>(null)
  const [pending, setConfirmDialog] = useState<{
    drift: Drift
    tenantId?: string
    storageAccountName?: string
    jobId?: string
    action: "revert" | "restore"
    /** A Revert of a deleted policy, which creates it again. */
    recreate: boolean
    title: string
    message: string
  } | null>(null)
  const [progressModal, setProgressModal] = useState<{
    isOpen: boolean
    action: "revert" | "restore"
    policyName: string
    currentStep: number
    error: string | null
    isComplete: boolean
    isSuccess: boolean
    newPolicyId?: string
    folder?: string
  }>({
    isOpen: false,
    action: "revert",
    policyName: "",
    currentStep: 0,
    error: null,
    isComplete: false,
    isSuccess: false
  })

  // Links from scan notifications name the tenant the scan ran for.
  const [params, setParams] = useSearchParams()
  const requestedTenant = params.get("tenant")?.toLowerCase()
  useEffect(() => {
    if (!requestedTenant || !tenants.length) return
    const match = tenants.find(t => t.credentials?.tenantId.toLowerCase() === requestedTenant)
    if (match && match.id !== selectedTenant?.id) setSelectedTenantId(match.id)
    setParams({}, { replace: true })
  }, [requestedTenant, tenants])

  // Another tenant starts with its own default pair.
  useEffect(() => {
    startedHere.current = false
    setRevealedJobId(null)
    pairTouched.current = false
    setLatestMode(true)
    setPair({ baseline: null, comparison: null })
    setError("")
    setSelectedDrift(null)
    setFilter(NO_DRIFT_FILTER)
  }, [selectedTenant?.id, selectedTenant?.credentials, storageAccountName])

  const completeBackups = backups.filter(backup => backupCompleteness(backup.status) === "complete")
  const shownError = error || backupList.error

  // The picker shows the pair of the shown result, or the default pair: the two newest complete backups.
  useEffect(() => {
    if (pairTouched.current) return
    if (result) {
      setLatestMode(Boolean(result.baselineByFolder))
      setPair({ baseline: result.baseline.id, comparison: result.comparison.id })
    }
    else if (completeBackups.length >= 2) setPair({ baseline: completeBackups[1]!.id, comparison: completeBackups[0]!.id })
  }, [result?.baseline.id, result?.comparison.id, result?.baselineByFolder, backups])

  // A tenant without a saved result is compared once in the background when the page opens.
  useEffect(() => {
    if (!tenantId || !storageAccountName || !loaded || result || job || autoStarted.has(tenantId)) return
    autoStarted.add(tenantId)
    startDriftScan(tenantId).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "The drift scan could not start."))
  }, [tenantId, storageAccountName, loaded, result, job])

  const startScan = async (chosen?: { baseline: string; comparison: string }) => {
    if (!tenantId) return
    startedHere.current = true
    setError("")
    setConfirmDialog(null)
    try {
      await startDriftScan(tenantId, chosen)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The drift scan could not start.")
    }
  }

  const latestPair = completeBackups.length >= 2 ? { baseline: completeBackups[1]!.id, comparison: completeBackups[0]!.id } : null

  const drifts: Drift[] = useMemo(
    () => (result?.drifts ?? []).map(drift => ({ ...drift, tenant: selectedTenant?.name ?? drift.tenant })),
    [result, selectedTenant?.name],
  )
  // The dialog, permission check and request must all refer to the exact row clicked.
  const confirmDialog = pending && !running && pending.tenantId === tenantId &&
    pending.storageAccountName === storageAccountName && pending.jobId === result?.jobId &&
    drifts.includes(pending.drift) ? pending : null
  useEffect(() => {
    if (pending && !confirmDialog) setConfirmDialog(null)
  }, [pending, confirmDialog])
  const revertibleCount = revertibleDriftCount(drifts)
  // A failed or refused scan newer than the shown result.
  const failedJob = job && job.status === "failed" && (!result || (job.finishedAt ?? "") > result.lastScan) ? job : null
  // The loaded list decides, so a backup made after a scan found too few lifts the notice.
  const insufficient = !running && !result && (backupsLoaded ? completeBackups.length < 2 : failedJob?.code === "INSUFFICIENT_BACKUPS")
  const showResult = !!result && !!selectedTenant
  const hasCoverageNotice = Boolean(result?.unknownTypes?.length || result?.legacyReadFailure || result?.largeFolders?.length)
  const multipleBaselines = new Set(Object.values(result?.baselineByFolder ?? {})).size > 1
  const noDriftText = result?.largeFolders?.length ? "No policy drift. Compare inventory in pages below." : hasCoverageNotice || multipleBaselines ? "No drift found in the types compared." : result ? `No drift between ${formatDate(result.baseline.timestamp)} and ${formatDate(result.comparison.timestamp)}` : ""
  const counts = {
    added: drifts.filter(d => d.changeType === "added").length,
    modified: drifts.filter(d => d.changeType === "modified").length,
    deleted: drifts.filter(d => d.changeType === "deleted").length,
  }

  // The filter narrows the list and the export. A type that a newer scan no longer has counts as every type.
  const searchText = useMemo(() => {
    const cache = new WeakMap<Drift, string>()
    return (drift: Drift) => {
      let text = cache.get(drift)
      if (text === undefined) cache.set(drift, text = driftSearchText(drift, result?.settingNames))
      return text
    }
  }, [result?.settingNames])
  const types = driftTypes(drifts)
  const shownFilter: DriftFilter = { ...filter, type: types.includes(filter.type) ? filter.type : "" }
  const filtering = driftFilterActive(shownFilter)
  const shownDrifts = filterDrifts(drifts, shownFilter, searchText)
  // Change type counts follow the search and type, so each chip says what choosing it shows.
  const unfilteredByChange = filterDrifts(drifts, { ...shownFilter, change: "all" }, searchText)
  const changeOptions = [
    { value: "all" as const, label: "All", count: unfilteredByChange.length },
    ...(["added", "modified", "deleted"] as const).map(change => ({ value: change, label: CHANGE_STYLE[change].label, dot: CHANGE_STYLE[change].dot, count: unfilteredByChange.filter(d => d.changeType === change).length })),
  ]


  // Puts the policy back to the backed-up version in place, or recreates a deleted policy under its original name.
  const handleRevertAction = (drift: Drift) => {
    setConfirmDialog({
      drift, tenantId, storageAccountName, jobId: result?.jobId,
      action: "revert",
      recreate: drift.changeType === "deleted",
      title: drift.changeType === "deleted" ? "Recreate Deleted Policy" : "Revert to Previous Version",
      message: drift.changeType === "deleted"
        ? `Recreate "${drift.configName}" from the backup under its original name? Assignments are not restored.`
        : `Put "${drift.configName}" back to the backed-up version? The current settings are overwritten and reach devices at their next check-in. Assignments stay as they are.`
    })
  }

  const handleRestoreAction = (drift: Drift) => {
    setConfirmDialog({
      drift, tenantId, storageAccountName, jobId: result?.jobId,
      action: "restore",
      recreate: false,
      title: drift.changeType === "deleted" ? "Restore Deleted Policy" : "Restore Previous Version",
      message: drift.changeType === "deleted"
        ? `Are you sure you want to restore "${drift.configName}"? This will create a new policy with the prefix "[Restored]".`
        : `Are you sure you want to restore the previous version of "${drift.configName}"? This will create a new policy with the prefix "[Restored]" without modifying the current policy.`
    })
  }

  const restoreAccess = useRestoreAccess(selectedTenant?.credentials, Boolean(confirmDialog))
  const restoreFolder = confirmDialog?.drift.backupFile?.split("/")[0]
  const restoreIssues = restoreFolder ? restoreAccess.issuesFor([restoreFolder]) : []

  const executeRevert = async () => {
    if (!confirmDialog || !selectedTenant?.credentials || !selectedTenant?.resources?.storageAccountName) return

    const { drift, action } = confirmDialog
    setRevertingDrift(drift)
    setConfirmDialog(null)

    // Open progress modal
    setProgressModal({
      isOpen: true,
      action,
      policyName: drift.configName,
      currentStep: 0,
      error: null,
      isComplete: false,
      isSuccess: false,
      folder: drift.backupFile?.split("/")[0]
    })

    try {
      // Step 1: Fetching policy from backup
      setProgressModal(prev => ({ ...prev, currentStep: 0 }))
      // drift.fromBackup now contains the actual backup folder name (e.g., "backup-2025-08-08-072123")
      const backupFolderName = drift.fromBackup
      // Drift results name the item's file; older results only had its display name.
      const fullBackupPath = drift.backupFile
        ? `${backupFolderName}/${drift.backupFile}`
        : `${backupFolderName}/${getPolicyTypePath(drift.type)}/${drift.configName}.json`

      // Step 2: Preparing policy data
      setProgressModal(prev => ({ ...prev, currentStep: 1 }))
      await new Promise(resolve => setTimeout(resolve, 500)) // Small delay for visual feedback

      // Step 3: Applying changes to the tenant
      setProgressModal(prev => ({ ...prev, currentStep: 2 }))

      const response = await fetch("/api/revert-policy", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...selectedTenant.credentials,
          storageAccountName: selectedTenant.resources.storageAccountName,
          action,
          policyId: drift.configId,
          policyType: drift.type,
          backupPath: fullBackupPath,
          originalName: drift.configName,
          fromBackup: drift.fromBackup,
          toBackup: drift.toBackup,
          changes: drift.changes
        }),
      })

      if (!response.ok) {
        const error = await response.json()
        throw new FeatureApiError(error.error || "Failed to revert policy", response.status, error.upgrade)
      }

      const result = await response.json()

      // Step 4: Updating metadata
      setProgressModal(prev => ({ ...prev, currentStep: 3, newPolicyId: result.policyId ?? drift.configId }))
      await new Promise(resolve => setTimeout(resolve, 500))

      // Step 5: Refreshing drift detection
      setProgressModal(prev => ({ ...prev, currentStep: 4, newPolicyId: result.policyId ?? drift.configId }))

      // Clear any existing errors
      setError("")

      // The same pair is compared again in the background, so the item shows as reverted.
      await startScan({ baseline: drift.fromBackup, comparison: drift.toBackup })

      // Show success
      setProgressModal(prev => ({
        ...prev,
        currentStep: 5,
        isComplete: true,
        isSuccess: true
      }))

    } catch (err) {
      showFeaturePlanError(err)
      console.error("Revert error:", err)
      const errorMessage = err instanceof Error ? err.message : "Failed to revert policy"

      // Show error in modal
      setProgressModal(prev => ({
        ...prev,
        error: errorMessage,
        isComplete: true,
        isSuccess: false
      }))

      setError(errorMessage)
    } finally {
      setRevertingDrift(null)
    }
  }

  const getPolicyTypePath = (type: string): string => {
    switch (type) {
      case "Device Configuration": return "DeviceConfigurations"
      case "Compliance Policy": return "CompliancePolicies"
      case "Configuration Policy": return "ConfigurationPolicies"
      case "App Protection": return "AppProtectionPolicies"
      case "Conditional Access": return "ConditionalAccessPolicies"
      default: return "Unknown"
    }
  }



  const getConfigTypeIcon = (type: string) => {
    switch (type) {
      case "Compliance Policy":
        return <Shield className="h-5 w-5" />
      case "Device Configuration":
        return <Smartphone className="h-5 w-5" />
      case "App Protection":
      case "App Deployment":
        return <Package className="h-5 w-5" />
      case "Conditional Access":
        return <FileText className="h-5 w-5" />
      default:
        return <Settings className="h-5 w-5" />
    }
  }

  const backupTime = (timestamp: string | undefined, folder: string) => timestamp ? new Date(timestamp).toLocaleString() : folder

  const getRelativeTime = (dateString: string) => {
    const date = new Date(dateString)
    const now = new Date()
    const diffInHours = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60))

    if (diffInHours < 1) return "Just now"
    if (diffInHours < 24) return `${diffInHours}h ago`
    return `${Math.floor(diffInHours / 24)}d ago`
  }

  const handleExport = (format: "csv" | "json") => {
    if (!result) return
    const shown = { ...result, drifts: shownDrifts }
    const name = `${driftExportName(result, selectedTenant?.name)}${filtering ? "-filtered" : ""}`
    if (format === "csv") download(`${name}.csv`, `\ufeff${driftCsv(shown)}`, "text/csv;charset=utf-8")
    else download(`${name}.json`, driftJson(shown, selectedTenant?.name, undefined, filtering ? driftFilterText(shownFilter) : undefined), "application/json")
  }

  /** What an added or deleted item is, and where its backed-up copy is. */
  const itemDetails = (drift: Drift) => (
    <div className="rounded-2xl bg-gray-50 p-4 text-sm">
      <h4 className="mb-2 font-medium text-gray-900">{drift.changeType === "added" ? "Added item" : "Deleted item"}</h4>
      <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 text-gray-700">
        <dt className="text-gray-500">Type</dt><dd>{drift.type}</dd>
        <dt className="text-gray-500">Name</dt><dd>{drift.configName}</dd>
        {drift.configId && <><dt className="text-gray-500">ID</dt><dd className="break-all font-mono text-xs">{drift.configId}</dd></>}
        <dt className="text-gray-500">Backed up in</dt><dd>{drift.changeType === "added" ? backupTime(drift.toBackupTimestamp, drift.toBackup) : backupTime(drift.fromBackupTimestamp, drift.fromBackup)}</dd>
        {drift.backupFile && <><dt className="text-gray-500">File</dt><dd className="break-all font-mono text-xs">{drift.changeType === "added" ? drift.toBackup : drift.fromBackup}/{drift.backupFile}</dd></>}
      </dl>
    </div>
  )

  const insufficientState = (
    <EmptyState icon={<Database className="h-6 w-6" />} title="Drift detection starts after your second complete backup">
      <p>Then you can compare backups to see what changed in this tenant.</p>
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        {canBackUp && <Button className="h-10 rounded-full bg-coral-600 px-5 text-white hover:bg-coral-700" onClick={() => setBackingUp(true)}>Back up now</Button>}
        <Link to="/portal/backup" className="inline-flex h-10 items-center rounded-full px-5 text-sm font-medium text-gray-700 hover:bg-gray-100">Open Backup & Restore</Link>
      </div>
    </EmptyState>
  )

  return (
    <>
      {/* The running scan as a full-page overlay: real progress from the main process; it keeps
          running when you leave the page, and the activity panel mirrors it there. */}
      {showOverlay && job && (
        <RunOverlay
          ariaLabel="Drift scan in progress"
          title={driftRunHeading(job.phase, finishing)}
          subtitle={result
            ? "Your previous result is kept if this scan does not finish. The scan keeps running if you open another page."
            : "TenuVault only reads your saved backups. Nothing in the tenant is changed. The scan keeps running if you open another page."}
          percent={finishing ? 100 : job.percent}
          progressLabel="Drift scan progress"
          detail={finishing ? "Loading the result" : job.detail}
          steps={driftRunSteps(job.phase, finishing)}
          captureFocus={startedHere.current}
          focusFallbackSelector="#drift-results-summary"
          error={cancelError?.jobId === job.jobId ? cancelError.message : ""}
          actions={running ? (
            <Button variant="outline" onClick={() => { const target = job; setCancelError(null); void cancelDriftScan(target).catch((failure: unknown) => setCancelError({ jobId: target.jobId, message: failure instanceof Error ? failure.message : "The scan could not be cancelled." })) }}>
              <X className="mr-2 h-4 w-4" />
              Cancel scan
            </Button>
          ) : undefined}
        />
      )}
      {/* Confirmation Dialog */}
      <Dialog open={!!confirmDialog} onOpenChange={(open) => { if (!open) setConfirmDialog(null) }}>
        {confirmDialog && (
          <DialogContent className="max-w-md p-8">
            {/* Icon */}
            <div className="flex justify-center mb-6">
              <div className={cn(
                "h-16 w-16 rounded-full flex items-center justify-center",
                confirmDialog.action === "revert" 
                  ? "bg-red-50 text-red-600" 
                  : "bg-blue-50 text-blue-600"
              )}>
                {confirmDialog.action === "revert" ? (
                  <RefreshCw className="h-8 w-8" />
                ) : (
                  <Plus className="h-8 w-8" />
                )}
              </div>
            </div>
            
            {/* Content */}
            <div className="text-center mb-8">
              <DialogTitle className="text-2xl font-medium tracking-tight text-gray-900 mb-3">{confirmDialog.title}</DialogTitle>
              <DialogDescription className="text-gray-600 leading-relaxed">{confirmDialog.message}</DialogDescription>
            </div>
            
            {/* Policy Info */}
            <div className="bg-gray-50 rounded-2xl p-4 mb-6">
              <div className="flex items-center gap-3">
                <FileText className="h-5 w-5 text-gray-400" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-gray-900">Policy Name</p>
                  <p className="text-sm text-gray-600">{confirmDialog.drift.configName}</p>
                </div>
              </div>
            </div>
            
            {selectedTenant?.credentials && <RestoreAccess credentials={selectedTenant.credentials} issues={restoreIssues}
              checking={restoreAccess.checking} error={restoreAccess.error} onCheck={() => restoreAccess.refresh(true)} />}
            {/* Actions */}
            <div className="flex items-center gap-3">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => setConfirmDialog(null)}
              >
                Cancel
              </Button>
              {restoreIssues.length === 0 && (confirmDialog.action === "revert" ? (
                <Button variant="destructive" className="flex-1 font-medium" onClick={executeRevert}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  {confirmDialog.recreate ? "Recreate policy" : "Revert policy"}
                </Button>
              ) : (
                <Button className="flex-1 text-white font-medium bg-coral-600 hover:bg-coral-700" onClick={executeRevert}>
                  <Plus className="h-4 w-4 mr-2" />
                  Create copy
                </Button>
              ))}
            </div>
          </DialogContent>
        )}
      </Dialog>
      
      {/* Revert Progress Modal */}
      <RevertProgressModal
        isOpen={progressModal.isOpen}
        onClose={() => setProgressModal(prev => ({ ...prev, isOpen: false }))}
        action={progressModal.action}
        policyName={progressModal.policyName}
        currentStep={progressModal.currentStep}
        error={progressModal.error}
        isComplete={progressModal.isComplete}
        isSuccess={progressModal.isSuccess}
        newPolicyId={progressModal.newPolicyId}
        folder={progressModal.folder}
        onComplete={() => {
          setProgressModal(prev => ({ ...prev, isOpen: false }))
          // Reset the progress modal state
          setTimeout(() => {
            setProgressModal({
              isOpen: false,
              action: "revert",
              policyName: "",
              currentStep: 0,
              error: null,
              isComplete: false,
              isSuccess: false
            })
          }, 300)
        }}
      />

      <RunBackupDialog
        open={backingUp && canBackUp}
        onOpenChange={setBackingUp}
        tenant={backingUp && canBackUp && selectedTenant ? backupTarget(selectedTenant) : null}
        onStarted={(jobId, status) => {
          if (!selectedTenant) return
          trackBackup(selectedTenant, jobId, addJob, { status })
          const tenant = selectedTenant
          whenBackupEnds(jobId, () => void refreshBackupList(tenant, { force: true }))
          toast(`Backup of ${selectedTenant.name} started. When it completes, it can be chosen here.`, "success")
        }}
      />
      {/* The page under a running scan is inert, so covered controls leave the tab order. */}
      <div inert={showOverlay} className="p-8 space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-4xl font-medium tracking-tight text-gray-900">Drift Detection</h1>
          <p className="mt-2 text-base text-gray-500">See what changed between two backups</p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="lg" disabled={!result || (shownDrifts.length === 0 && !hasCoverageNotice)}>
              <Download className="h-4 w-4 mr-2" />
              Export
              <ChevronDown className="h-4 w-4 ml-1" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {filtering && <p className="px-2 py-1.5 text-xs text-gray-500">Exports the {shownDrifts.length} {shownDrifts.length === 1 ? "change" : "changes"} shown</p>}
            <DropdownMenuItem onClick={() => handleExport("csv")}>
              <FileSpreadsheet className="h-4 w-4 mr-2" />
              CSV, one row per changed setting
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => handleExport("json")}>
              <FileJson className="h-4 w-4 mr-2" />
              JSON
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* No Tenant Alert */}
      {!selectedTenant && (
        <Alert className="rounded-3xl border-transparent bg-white p-5 [&>svg]:left-5 [&>svg]:top-5">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            Please select a tenant to view drift detection data.
          </AlertDescription>
        </Alert>
      )}

      {selectedTenant && !storageAccountName && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>Connect this tenant and choose its backup storage in Settings before comparing drift.</AlertDescription>
        </Alert>
      )}

      {/* Backup pair: the page's one action */}
      {selectedTenant && storageAccountName && (
        <BackupPairPicker
          backups={backups}
          loading={backupsLoading}
          loaded={backupsLoaded}
          baseline={pair.baseline}
          comparison={pair.comparison}
          busy={running}
          latest={latestMode ? null : latestPair}
          onLatest={() => {
            if (!latestPair) return
            pairTouched.current = true
            setLatestMode(true)
            setPair(latestPair)
          }}
          onChange={(next) => { pairTouched.current = true; setLatestMode(false); setPair(next) }}
          onCompare={() => {
            if (latestMode) void startScan()
            else if (pair.baseline && pair.comparison) void startScan({ baseline: pair.baseline, comparison: pair.comparison })
          }}
          onBackUp={canBackUp ? () => setBackingUp(true) : undefined}
        />
      )}

      {/* Error State */}
      {shownError && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>{shownError}</AlertDescription>
        </Alert>
      )}
      {resultLoadFailedJobId && job?.jobId === resultLoadFailedJobId && result?.jobId !== resultLoadFailedJobId && !showOverlay && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            The last drift scan finished, but its result could not be loaded.{result ? " The result below is from an earlier scan." : ""}{" "}
            <button type="button" className="font-medium underline" onClick={() => { if (tenantId) void loadDriftResult(tenantId, true) }}>Retry</button>
          </AlertDescription>
        </Alert>
      )}
      {failedJob && failedJob.code !== "INSUFFICIENT_BACKUPS" && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>The last drift scan failed. {failedJob.error}{result ? " The result below is from an earlier scan." : ""}</AlertDescription>
        </Alert>
      )}

      {/* Fewer than two complete backups */}
      {selectedTenant && storageAccountName && insufficient && insufficientState}

      {/* Nothing compared yet */}
      {selectedTenant && storageAccountName && loaded && !result && !running && !insufficient && (!failedJob || failedJob.code === "INSUFFICIENT_BACKUPS") && (
        <EmptyState icon={<GitCompare className="h-6 w-6" />} title="No comparison yet">
          <p>Choose two backups above and click Compare.</p>
        </EmptyState>
      )}

      {showResult && result && (
        <>
          {/* The compared pair and what changed */}
          <div id="drift-results-summary" tabIndex={-1} className={cn("space-y-3 rounded-3xl bg-white px-6 py-5 text-sm text-gray-700 outline-none", result.jobId === revealedJobId && "run-results-reveal")}>
            <p>
              <span className="text-gray-500">{multipleBaselines ? "Newest baseline:" : "Baseline:"}</span> <span className="font-medium text-gray-900">{backupLabel(result.baseline)}</span>
              <span className="mx-2 text-gray-400" aria-label="compared with">→</span>
              <span className="text-gray-500">Comparison:</span> <span className="font-medium text-gray-900">{backupLabel(result.comparison)}</span>
            </p>
            {multipleBaselines && <p>Each category uses the newest earlier backup that covered it.</p>}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <span className="font-medium text-gray-900">{drifts.length} {drifts.length === 1 ? "change" : "changes"}</span>
              {(["added", "modified", "deleted"] as const).map(change => (
                <span key={change} className="inline-flex items-center gap-1.5">
                  <span className={cn("h-2 w-2 rounded-full", CHANGE_STYLE[change].dot)} aria-hidden="true" />
                  {counts[change]} {CHANGE_STYLE[change].label.toLowerCase()}
                </span>
              ))}
              <span className="text-xs text-gray-500 sm:ml-auto">
                {result.stats.compared + result.stats.unchanged} items checked. {running ? "Previous result, shown while the new scan runs." : `Scanned ${new Date(result.lastScan).toLocaleString()}.`}
              </span>
            </div>
          </div>

          {!running && shouldShowDriftNote(plan, revertibleCount) && (
            <p className="text-sm text-gray-500">
              Pro reverts these {revertibleCount} changed or deleted policies with one click and records the change in the audit log.{" "}
              <button type="button" className="font-medium underline" onClick={() => void bridge.license.open("buy", { source: "note-drift" })}>See plans</button>
            </p>
          )}

          {!!result.largeFolders?.length && selectedTenant && <LargeComparison key={`${tenantId}/${storageAccountName}/${result.baseline.id}/${result.comparison.id}`} credentials={{ ...selectedTenant.credentials, storageAccountName }} baseline={result.baseline.id} backupId={result.comparison.id} baselineByFolder={result.baselineByFolder} folders={result.largeFolders} />}
          <UnknownComparisonTypes folders={result.unknownTypes} legacyReadFailure={result.legacyReadFailure} warnings={result.warnings} />
          {counts.added > 50 && <NoticeCard summary="This comparison found many new policies."
            details="Older backups may not provide a full baseline. Compare two consecutive backups for a more accurate picture." />}

          {drifts.length === 0 && (
            <EmptyState icon={<Check className="h-6 w-6" />} title={noDriftText}>
              <p>Choose other backups above to compare a different period.</p>
            </EmptyState>
          )}

          {drifts.length > 0 && (
            <div className="space-y-1 px-1">
              <label className="flex items-start gap-2 text-sm text-gray-800">
                <input type="checkbox" className="mt-0.5 size-4 accent-coral-600"
                  checked={attribution.includeActors} disabled={attribution.disabled}
                  onChange={event => void attribution.setIncludeActors(event.target.checked)} />
                <span>
                  Show who made each change
                  <span className="block text-xs text-gray-500">From the audit logs. Names are personal data.</span>
                </span>
              </label>
              {attribution.note && <p className="text-xs text-gray-500">{attribution.note}</p>}
            </div>
          )}

          {/* Search, change type and policy type */}
          {drifts.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <SearchInput value={filter.query} onChange={query => setFilter(old => ({ ...old, query }))} label="Search changes" placeholder="Search policy or setting" />
              <FilterChips label="Filter by change type" options={changeOptions} value={shownFilter.change} onChange={change => setFilter(old => ({ ...old, change }))} />
              {types.length > 1 && (
                <FilterSelect label="Filter by policy type" value={shownFilter.type} onChange={type => setFilter(old => ({ ...old, type }))}
                  options={[{ value: "", label: "All policy types" }, ...types.map(type => ({ value: type, label: type }))]} />
              )}
              <span className="text-sm text-gray-500 lg:ml-auto">
                <span aria-live="polite">{filtering ? `${shownDrifts.length} of ${drifts.length} changes shown.` : ""}</span>
                {filtering && <>{" "}<button type="button" className="font-medium text-gray-700 underline" onClick={() => setFilter(NO_DRIFT_FILTER)}>Clear filters</button></>}
              </span>
            </div>
          )}

          {drifts.length > 0 && shownDrifts.length === 0 && (
            <EmptyState icon={<Search className="h-6 w-6" />} title="No changes match the filters">
              <Button variant="outline" className="mt-2" onClick={() => setFilter(NO_DRIFT_FILTER)}>Clear filters</Button>
            </EmptyState>
          )}

          {/* Changes, grouped by policy type */}
          {shownDrifts.length > 0 && (
            <div className="space-y-8">
              {byType(shownDrifts).map((group) => (
                <section key={group.type} aria-label={group.type} className="space-y-3">
                  <h2 className="flex items-center gap-2 px-1 text-lg font-medium tracking-tight text-gray-900">
                    {group.type}
                    <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-medium text-gray-600">{group.drifts.length}</span>
                  </h2>
                  {group.drifts.map((drift) => {
                    const style = CHANGE_STYLE[drift.changeType]
                    const open = selectedDrift === drift
                    const settings = changedSettings(drift, result.settingNames)
                    const activity = attributionById.get(drift.id)
                    // Actions Intune cannot run (such as recreating an app whose installer a backup cannot hold) are greyed out with their reason, as in the restore wizard.
                    const blockers = driftActionBlockers(drift)
                    const revertLabel = drift.changeType === "deleted" ? "Recreate" : "Revert"
                    const blockerNote = blockers.revert && blockers.copy
                      ? blockers.revert === blockers.copy ? blockers.revert : `${revertLabel} is not available: ${blockers.revert} Restore as copy is not available: ${blockers.copy}`
                      : blockers.revert
                        ? `${revertLabel} is not available: ${blockers.revert}`
                        : blockers.copy
                          ? `Restore as copy is not available: ${blockers.copy}`
                          : undefined
                    return (
                      <div
                        key={`${drift.id}-${drift.configId}`}
                        className={cn(
                          "rounded-3xl border bg-white transition-colors",
                          drift.isRevertDrift && "opacity-60",
                          open ? "border-gray-200" : "border-transparent hover:border-gray-200"
                        )}
                      >
                        <button
                          type="button"
                          className="flex w-full items-start gap-4 rounded-3xl p-6 text-left"
                          aria-expanded={open}
                          aria-controls={open ? `drift-${drift.id}` : undefined}
                          onClick={() => setSelectedDrift(open ? null : drift)}
                        >
                          <span className={cn("flex h-12 w-12 shrink-0 items-center justify-center rounded-full", style.tone)} aria-hidden="true">
                            {getConfigTypeIcon(drift.type)}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="mb-1 flex flex-wrap items-center gap-2">
                              <span className="font-medium text-gray-900">{drift.configName}</span>
                              {drift.lastRevertedAt && !drift.isRevertDrift && (
                                <span className="flex items-center gap-1 rounded-full bg-green-50 px-2.5 py-0.5 text-xs font-medium text-green-700">
                                  <Check className="h-3 w-3" />
                                  Reverted {getRelativeTime(drift.lastRevertedAt)}
                                </span>
                              )}
                              {drift.isRevertDrift && (
                                <span className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-gray-600">
                                  <Info className="h-3 w-3" />
                                  Result of Revert
                                </span>
                              )}
                              {drift.likelyRestoredCopy && (
                                <span className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-gray-600">
                                  <Info className="h-3 w-3" />
                                  Likely restored copy
                                </span>
                              )}
                            </span>
                            {drift.previousName && <span className="mb-1 block text-xs text-gray-500">Renamed from "{drift.previousName}"</span>}
                            {drift.changeType === "modified" && drift.changes && drift.changes.length > 0 && (
                              <span className="block text-sm text-gray-600">
                                <span className="font-medium text-gray-700">{drift.changes.length} changed setting{drift.changes.length === 1 ? "" : "s"}:</span> {settings}
                              </span>
                            )}
                            {activity && (
                              <span className="mt-1 block break-words text-xs text-gray-500">
                                {activity.who ? `Changed by ${activity.who} on ` : "Changed "}
                                <time dateTime={activity.at}>{new Date(activity.at).toLocaleString()}</time>
                              </span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-3">
                            <span className={cn("inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium", style.tone)}>
                              <style.Icon className="h-3 w-3" aria-hidden="true" />
                              {style.label}
                            </span>
                            <ChevronDown className={cn("h-4 w-4 text-gray-500 transition-transform", open && "rotate-180")} aria-hidden="true" />
                          </span>
                        </button>

                        {open && (
                          <div id={`drift-${drift.id}`} className="mx-6 space-y-3 border-t border-gray-100 pb-6 pt-5">
                            {drift.isRevertDrift && (
                              <div className="bg-gray-50 rounded-2xl p-4">
                                <h4 className="font-medium text-gray-900 mb-1">Revert Drift Information</h4>
                                <p className="text-sm text-gray-700">
                                  This change was detected because you reverted the policy on {new Date(drift.revertTimestamp!).toLocaleString()}.
                                  This is expected behavior and no action is needed.
                                </p>
                              </div>
                            )}

                            {drift.changes && drift.changes.length > 0 && (
                              <div className="bg-gray-50 rounded-2xl p-4">
                                <h4 className="font-medium text-gray-900 mb-3">Changed settings</h4>
                                <ChangeList changes={drift.changes} names={result.settingNames} />
                              </div>
                            )}

                            {drift.changeType !== "modified" && itemDetails(drift)}

                            {drift.changeType !== "deleted" && !drift.isRevertDrift && (
                              <Link
                                to={alertForPolicyHref(drift.configName, drift.type)}
                                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-gray-200 px-3 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50"
                              >
                                <BellPlus className="h-4 w-4" aria-hidden="true" />
                                Alert me about changes to this policy
                              </Link>
                            )}

                            {drift.revertHistory && drift.revertHistory.length > 0 && (
                              <div className="bg-green-50 rounded-2xl px-4 py-3">
                                <h4 className="font-medium text-green-900 text-sm mb-2">Revert History</h4>
                                <div className="space-y-1">
                                  {drift.revertHistory.map((revert, idx) => (
                                    <div key={idx} className="flex items-center justify-between text-xs text-green-700">
                                      <span className="flex items-center gap-2">
                                        <RefreshCw className="h-3 w-3" />
                                        {revert.action === "revert" ? "Reverted" : "Restored as new policy"}
                                      </span>
                                      <span>{new Date(revert.timestamp).toLocaleString()}</span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}

                            {!drift.lastRevertedAt && !drift.isRevertDrift && (drift.changeType === "deleted" || drift.changeType === "modified") && (
                              <div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <GatedButton
                                    feature="driftRevert"
                                    plan={plan}
                                    size="sm"
                                    variant="outline"
                                    onClick={() => handleRevertAction(drift)}
                                    disabled={revertingDrift === drift || !!blockers.revert}
                                    title={blockers.revert}
                                  >
                                    <RefreshCw className="h-4 w-4 mr-1" />
                                    {drift.changeType === "deleted" ? "Recreate" : "Revert"}
                                  </GatedButton>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    onClick={() => handleRestoreAction(drift)}
                                    disabled={revertingDrift === drift || !!blockers.copy}
                                    title={blockers.copy}
                                  >
                                    {revertingDrift === drift ? (
                                      <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                                    ) : (
                                      <Plus className="h-4 w-4 mr-1" />
                                    )}
                                    {drift.changeType === "deleted" ? "Restore as copy" : "Restore previous version as copy"}
                                  </Button>
                                </div>
                                {blockerNote && <p className="mt-2 text-xs text-gray-500">{blockerNote}</p>}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </section>
              ))}
              <p className="px-1 text-xs text-gray-500">Added items named "[Restored] ..." are marked as likely restored copies, because a policy created outside TenuVault can carry the same prefix.</p>
            </div>
          )}
        </>
      )}

      </div>
    </>
  )
}
