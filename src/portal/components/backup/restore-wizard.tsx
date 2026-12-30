"use client"

import { workloadsForFolder } from "../../../shared/managed-access"
import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, UiText, uiKnown, uiLanguage, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import {
  extractAssignmentGroupIds, MISSING_MEMBER_REASON_TEXT, type GroupPreviewStatus, type MissingGroupMember,
  type GroupResolutionDecision, type GroupResolutionOutcome, type GroupRestorePreview,
} from "../../../shared/intune/assigned-groups"
import { NoticeCard } from "@desktop/components/NoticeCard"
import { GroupSearch, type GroupDirectory } from "@desktop/components/GroupSearch"
import { oibRequest } from "@desktop/components/oib/common"
import type { GroupCounts, GroupSearchResult, TenantGroup } from "../../../shared/group-access"
import { matchesBackupService, type BackupServiceFilter } from "@desktop/lib/backup-service"
import { DIRECTORY_REVIEW_FOLDERS } from "../../../shared/intune/directory-review-folders"
import { backupOnlyRestoreMessage } from "../../../shared/intune/restore-availability"
import { DirectoryRestore } from "./directory-restore"
import { IdentityRecoveryOverview } from "./identity-recovery-overview"
import { enrollmentPolicy, expandedEntraScope } from "../../../shared/intune/entra-scope"
import { RECOVERY_FOLDERS } from "../../../shared/intune/identity-recovery"
import { ConfigurationRestore } from "./configuration-restore"
import { INTUNE_TYPES, restoreCapability } from "../../../shared/intune/registry"
import { isLargeBackup } from "../../../shared/backup-storage"
import { readObjects } from "./large-inventory"
import { RestoreApprovals } from "./restore-approvals"
import { reviewedDependencyMappings, type RecoveryReadiness } from "../../../shared/intune/recovery"
import { settingDefinitionIds, type DeprecatedSettingHit } from "../../../shared/intune/settings-catalog"
import { typeForFolder, type Item, type ReviewChange } from "../../../shared/intune/registry"
import { restoreAdminCenter } from "../../../shared/services/presentation"
import { compareBackupServices } from "../../../shared/services/presentation"
import { inTenant, type AdminLink } from "../../../shared/intune/admin-links"
import { copyPrefixProblem, MAX_COPY_PREFIX_LENGTH, passwordResetWarning, RESTORED_COPY_PREFIX } from "../../../shared/intune/restore-plan"
import type { DriftRestoreReview } from "../../../shared/intune/drift"
import { CONNECTION_WRITE_REFUSED } from "../../../shared/tenant-connection"
import { ACKNOWLEDGEMENT_REQUIRED } from "../../../shared/disclaimer"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Ban,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SkipForward,
  Upload,
  XCircle,
} from "lucide-react"
import { Button } from "~/components/ui/button"
import { Checkbox } from "~/components/ui/checkbox"
import { cn } from "~/lib/utils"
import { mergeOutcomes, retryBatches } from "~/lib/policies/restore-retry"
import { FeatureApiError } from "@desktop/lib/feature-api"
import { showFeaturePlanError } from "@desktop/lib/plan-dialog"
import { PlanBadge, UpgradeNote } from "@desktop/components/UpgradeNote"
import { RestoreAccess, RestoreTargetAccess, useRestoreAccess } from "@desktop/components/RestoreAccess"
import { GatedButton } from "@desktop/components/PlanGate"
import { OTHER_TENANT_RESTORE_NOTE, type Plan as LicensePlan } from "../../../shared/plans"
import { backupSizeText } from "@desktop/lib/duration"
import { backupDate } from "~/lib/backup-job-display"
import { formatDate, statusKind, statusLabel, type BackupSummary, type BackupTenant } from "./types"
import { LinkedMessage } from "~/components/linked-message"


/** "1 item completed.", or with what failed and what was skipped when there is any. */
export function restoreSummary(handled: number, failed: number, skipped: number): string {
  const parts = [uiText("restoreWizard.countItemsCompleted", { count: handled }), ...(failed ? [uiText("common.countFailed", { count: failed })] : []), ...(skipped ? [uiText("common.countSkipped", { count: skipped })] : [])]
  return `${parts.join("; ")}.`
}

interface CopyTarget {
  tenantId: string
  appId: string
  name: string
  domain?: string
}

interface RestoreWizardProps {
  service?: BackupServiceFilter
  /** False while the wizard is mounted on a hidden tab. */
  active?: boolean
  onRunningChange?: (running: boolean) => void
  tenant: BackupTenant
  backups: BackupSummary[]
  /** Preselected backup, for example from "Restore" in the backup history. */
  initialBackupId: string | null
  /** From Drift, review only the selected baseline policy in its own tenant. */
  driftItem?: { path: string; id: string; onRestored?: () => void }
  plan?: LicensePlan | null
  community: boolean
  canCopyToTenants: boolean
  copyCandidates: CopyTarget[]
  /**
   * Pro: the other tenant of this license, the only tenant Pro restores into (null when it is not
   * connected). Undefined on other plans. The main process enforces the same rule.
   */
  otherTenant?: CopyTarget | null
}

type Step = "backup" | "items" | "options" | "review" | "run"
const STEPS: Array<{ id: Step; label: UiKey }> = [
  { id: "backup", label: uiSource("common.backup") },
  { id: "items", label: uiSource("common.items") },
  { id: "options", label: uiSource("common.options") },
  { id: "review", label: uiSource("common.review") },
  { id: "run", label: uiSource("common.restore") },
]

/** The last inventory page the backup contents route serves. */
const LAST_INVENTORY_PAGE = 500
/** How long a page of the linked large backup may take before it counts as unreadable. */
export const COMPANION_DEADLINE_MS = 120_000
const COMPANION_UNREADABLE = uiSource("restoreWizard.theLinkedLargeBackupWith")

interface BackupItem {
  path: string
  folder: string
  label: string
  area: string
  name: string
  blocker?: string
  replaceBlocker?: string
  readiness?: RecoveryReadiness
  live?: LiveState["live"]
  snapshot?: unknown
  driftReview?: DriftRestoreReview
  /** The backup the item was read from: the chosen backup or its verified large companion. */
  source: string
}

/** The deprecated-settings check for the chosen backup, against the Settings Catalog as read now. */
interface CatalogCheckState {
  state: "checking" | "checked" | "unavailable"
  checkedAt: string | null
  total: number | null
  reason: string | null
  settings: Record<string, { displayName: string | null; state: DeprecatedSettingHit["state"] }>
}

interface LiveState {
  driftReview?: DriftRestoreReview
  live?: "missing" | "same" | "changed" | "error"
  assignmentsOnly?: boolean
  liveName?: string
  liveId?: string
  /** What overwriting changes, setting by setting, for types that describe it. */
  changes?: ReviewChange[]
  error?: string
  blocker?: string
  replaceBlocker?: string
  readiness?: RecoveryReadiness
  snapshot?: unknown
}

interface ValidationCheck {
  id: string
  label: string
  ok: boolean
  detail?: string
}

interface ItemValidation {
  path: string
  folder: string
  label: string
  name: string
  ok: boolean
  checks: ValidationCheck[]
}

interface BackupValidation {
  backupId: string
  ok: boolean
  manifest: { ok: boolean; detail: string }
  total: number
  passed: number
  failed: number
  byType: Array<{ folder: string; label: string; total: number; passed: number; failed: number }>
  items: ItemValidation[]
}

type Plan = "create" | "copy" | "recreate" | "overwrite" | "skip" | "cannot" | "unchecked"

interface Outcome {
  auditUncertain?: boolean
  approvalId?: string
  approvalState?: "required" | "submitted"
  approval?: unknown
  path: string
  success: boolean
  action?: "created" | "updated" | "skipped" | "unchanged"
  error?: string
  warnings?: string[]
  targetTenantId?: string
  retryable?: boolean
  retryJobId?: string
  /** The prefix this run gave its copies, which the admin can change for a later run. */
  copyPrefix?: string
  partial?: boolean
  policyId?: string
  repairToken?: string
  guardedRunId?: string
  replacedReferences?: import("../../../shared/intune/restore-references").ReplacedReference[]
  adminLink?: AdminLink
}

const PLAN_TEXT: Record<Plan, UiKey> = {
  create: uiSource("restoreWizard.createACopy"),
  copy: uiSource("restoreWizard.copyToTheChosenTenants"),
  recreate: uiSource("restoreWizard.recreateDeletedFromTheTenant"),
  overwrite: uiSource("restoreWizard.overwriteTheCurrentVersion"),
  skip: uiSource("restoreWizard.skipAlreadyMatchesTheBackup"),
  cannot: uiSource("restoreWizard.cannotBeRestored"),
  unchecked: uiSource("restoreWizard.restoreTheCurrentVersionCould"),
}
/** The same plans as counts for the summary. */
const PLAN_COUNT: Record<Plan, UiKey> = {
  create: uiSource("restoreWizard.countNewCopies"),
  copy: uiSource("restoreWizard.countCopies"),
  recreate: uiSource("restoreWizard.countToRecreate"),
  overwrite: uiSource("restoreWizard.countToOverwrite"),
  skip: uiSource("restoreWizard.countAlreadyMatch"),
  cannot: uiSource("restoreWizard.countCannotBeRestored"),
  unchecked: uiSource("restoreWizard.countNotChecked"),
}
const PLAN_ORDER: Plan[] = ["overwrite", "recreate", "create", "copy", "unchecked", "skip", "cannot"]
const PLAN_TONE: Record<Plan, string> = {
  create: "text-gray-700",
  copy: "text-gray-700",
  recreate: "text-amber-800",
  overwrite: "text-amber-800",
  skip: "text-gray-500",
  cannot: "text-red-700",
  unchecked: "text-amber-800",
}

/** The scope descriptions of a backup as they continue a line. */
const SCOPE_LABELS: Record<string, UiKey> = {
  "everything": uiSource("restoreWizard.everything"),
  "everything except apps": uiSource("restoreWizard.everythingExceptApps"),
  "failed items only": uiSource("restoreWizard.failedItemsOnly"),
}

/** One readable line naming an item's deprecated settings, naming at most three. */
function deprecatedLabel(hits: DeprecatedSettingHit[]): string {
  const names = hits.map((hit) => hit.displayName ?? hit.definitionId)
  const first = names.slice(0, 3).join(", ")
  const shown = names.length > 3 ? uiText("common.settingsAndMoreMore", { settings: first, more: names.length - 3 }) : first
  if (hits.every((hit) => hit.state === "not in catalog")) return uiText("restoreWizard.noLongerInTheSettings", { shown })
  if (hits.every((hit) => hit.state === "to be deprecated")) return uiText("restoreWizard.toBeDeprecatedShown", { shown })
  return uiText("restoreWizard.deprecatedSettingsShown", { shown })
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** The preview route reads at most this many items per request. */
const PREVIEW_CHUNK = 2000
/** Items shown at once in a list, so a type with thousands of items (such as Autopilot devices) stays responsive. */
const LIST_PAGE = 200

const joinClauses = (clauses: string[]) => new Intl.ListFormat(uiLanguage(), { style: "long", type: "conjunction" }).format(clauses)

/** The changes the admin must confirm before a restore can affect devices. */
function confirmText(plans: Array<{ plan: Plan }>, tenantName: string, assignments: boolean): string {
  const overwrite = plans.filter((entry) => entry.plan === "overwrite" || entry.plan === "unchecked").length
  const recreate = plans.filter((entry) => entry.plan === "recreate").length
  return joinClauses([
    ...(assignments && plans.some(entry => entry.plan === "create") ? [uiText("restoreWizard.confirmAssignedCopies", { tenantName })] : []),
    ...(overwrite ? [assignments
      ? uiText("restoreWizard.countItemsInTenantNameWill", { count: overwrite, tenantName })
      : uiText("restoreWizard.countItemsInTenantName", { count: overwrite, tenantName })] : []),
    ...(recreate ? [uiText("restoreWizard.countItemsDeletedFromTenant", { count: recreate, tenantName })] : []),
  ])
}

/** The admin cancelled the disclaimer: the request was refused before anything was written. */
class NotAccepted extends Error {}
class ConnectionWriteRefused extends Error {}
class DriftReviewChanged extends Error {}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal })
  const data = await response.json().catch(() => ({}))
  if (response.status === ACKNOWLEDGEMENT_REQUIRED) throw new NotAccepted(data.error ?? uiText("restoreWizard.noChangesWereMade"))
  if (response.status === 403 && data.code === CONNECTION_WRITE_REFUSED) throw new ConnectionWriteRefused(data.error ?? uiText("restoreWizard.theConnectionRefusedTheRestore"))
  if (response.status === 409 && data.code === "DRIFT_REVIEW_CHANGED") throw new DriftReviewChanged(uiText("drift.reviewChanged"))
  if (!response.ok) throw new FeatureApiError(data.error ?? uiText("common.requestFailedStatus", { status: response.status }), response.status, data.upgrade)
  return data as T
}

/**
 * Restores items from a backup in five steps: choose the backup, the items and how to restore them,
 * review what will happen to each item in the tenant as it is now, then watch the restore run.
 */
export function RestoreWizard({ tenant, backups, initialBackupId, driftItem, plan, community, canCopyToTenants, copyCandidates, otherTenant, service = "all", onRunningChange, active = true }: RestoreWizardProps) {
  const ui = useUiText()
  const effectivePlan: LicensePlan | null = plan !== undefined ? plan : community ? "community" : "pro"
  const showPlanError = (error: unknown) => showFeaturePlanError(error, community
    ? ["fullRestore", "replaceRestore", "restoreAssignments", "directoryRestore", "bulkActions", "otherTenantRestore"]
    : !canCopyToTenants ? ["bulkActions"] : [])
  // Pro restores into the other tenant of its license only; MSP into any connected tenant.
  const proCopy = !canCopyToTenants && !community && otherTenant !== undefined
  const mspOnlyTenants = proCopy ? copyCandidates.filter((target) => target.tenantId.toLowerCase() !== otherTenant?.tenantId.toLowerCase()) : []
  // A backup that stopped early still holds complete snapshots of the items it saved.
  const restorable = backups.filter((backup) => statusKind(backup.status) !== "running" && backup.totalPolicies > 0)
  const newestByFolder = useMemo(() => {
    const result = new Map<string, BackupSummary>()
    const byDate = [...backups].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    for (const entry of byDate) {
      if (entry.failedItemsOnly || ["running", "failed", "cancelled"].includes(statusKind(entry.status))) continue
      for (const folder of entry.readableTypes ?? []) {
        if (!result.has(folder)) result.set(folder, entry)
      }
    }
    return result
  }, [backups])
  const [step, setStep] = useState<Step>(initialBackupId ? "items" : "backup")
  const [backupId, setBackupId] = useState<string | null>(initialBackupId)
  const backup = backups.find((entry) => entry.id === backupId) ?? null
  const companionId = driftItem ? undefined : backup?.companionId
  const driftPath = driftItem?.path, driftId = driftItem?.id
  const access = useRestoreAccess(tenant.credentials, active && (step === "items" || step === "review"))
  const [accessRevision, setAccessRevision] = useState(0)
  const checkAccess = async () => {
    await access.refresh(true)
    if (step === "items") setAccessRevision(revision => revision + 1)
  }

  const [items, setItems] = useState<BackupItem[] | null>(null)
  const [itemsError, setItemsError] = useState("")
  const [catalogCheck, setCatalogCheck] = useState<CatalogCheckState | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState("")
  const [largePage, setLargePage] = useState(0)
  const [companionError, setCompanionError] = useState<string | UiKey>("")
  // Total is null when the first page of a linked large backup could not be read, so it is not known yet.
  const [largePaging, setLargePaging] = useState<{ hasMore: boolean; total: number | null } | null>(null)
  // The page whose items are loading; page buttons wait for it, so no page is skipped.
  const [pageLoading, setPageLoading] = useState(false)
  // Directory objects matching the search on any page. They are reviewed one at a time and never selected.
  const [found, setFound] = useState<{ term: string; items: BackupItem[]; searching: boolean; limited: boolean; error: string } | null>(null)
  const [openTypes, setOpenTypes] = useState<Set<string>>(new Set())
  /** How many items each type's list and the readiness list show, beyond LIST_PAGE. */
  const [shown, setShown] = useState<Record<string, number>>({})

  const [mode, setMode] = useState<"copy" | "replace">(driftItem && !community ? "replace" : "copy")
  // Copies in this tenant are named "<prefix> <original name>".
  const [copyPrefix, setCopyPrefix] = useState(RESTORED_COPY_PREFIX)
  const [assignments, setAssignments] = useState(Boolean(driftItem && !community))
  const chooseMode = (next: "copy" | "replace") => {
    if (next === "copy") setAssignments(false)
    setMode(next)
  }
  const [copyTargets, setCopyTargets] = useState<string[]>([])
  const copying = copyTargets.length > 0
  const { reason } = useTenantAccess([tenant.credentials.tenantId, ...copyTargets])
  const canDetect = !reason("restore", ["intune"])
  const prefixProblem = mode === "copy" && !copying ? copyPrefixProblem(copyPrefix) : null
  const [mappingJson, setMappingJson] = useState("[]")
  const [mappingsConfirmed, setMappingsConfirmed] = useState(false)

  const [groupPreview, setGroupPreview] = useState<GroupRestorePreview | null>(null)
  const [savedChoices, setGroupChoices] = useState<Record<string, GroupResolutionDecision>>({})
  const groupBlocked = !!reason("restore", ["entra"])
  const groupChoices: Record<string, GroupResolutionDecision> = groupBlocked
    ? Object.fromEntries(Object.keys(savedChoices).map(sourceGroupId => [sourceGroupId, { sourceGroupId, action: "skip" }]))
    : savedChoices
  const [groupResults, setGroupResults] = useState<GroupResolutionOutcome[]>([])
  const [groupWarnings, setGroupWarnings] = useState<string[]>([])
  const [confirmed, setConfirmed] = useState(false)
  const [review, setReview] = useState<Record<string, LiveState> | null>(null)
  /** Counts review loads, so a load that a newer one or a reset replaced never writes its result. */
  const reviewLoad = useRef(0)
  const clearReview = () => {
    reviewLoad.current++
    setReview(null)
    setGroupPreview(null)
    setGroupChoices({})
    setConfirmed(false)
  }
  useEffect(clearReview, [mode, assignments, copyTargets])
  const [reviewError, setReviewError] = useState("")
  const [approvalRevision, setApprovalRevision] = useState(0)
  const [approvalOpenRevision, setApprovalOpenRevision] = useState(0)
  const [usesApproval, setUsesApproval] = useState(false)
  const [justification, setJustification] = useState("")
  useEffect(() => {
    setUsesApproval(false)
    if (step !== "review" || copying || !canDetect) return
    const controller = new AbortController()
    void post<{ enabled: boolean }>("/api/restore-backup", { ...tenant.credentials, approvalAction: "detect" }, controller.signal).then(data => {
      if (!controller.signal.aborted) {
        setUsesApproval(data.enabled)
        // i18n-ignore: justification sent to Intune
        if (data.enabled) setJustification(current => current || `TenuVault restore of ${selected.size} item(s) from the backup of ${backup?.timestamp ? formatDate(backup.timestamp) : backupId}`.slice(0, 700))
      }
    }).catch(() => {})
    return () => controller.abort()
  }, [step, copying, canDetect, tenant.credentials.tenantId])

  const [validating, setValidating] = useState(false)
  const [validation, setValidation] = useState<BackupValidation | null>(null)
  const [validationError, setValidationError] = useState("")

  const [running, setRunning] = useState(false)
  // Keep the original items and retry context until the admin starts a new selection.
  const [runService, setRunService] = useState<BackupServiceFilter | null>(null)
  const contentsService = runService ?? service
  useEffect(() => { setLargePage(0); setLargePaging(null) }, [backupId, tenant, contentsService])
  const previousService = useRef(contentsService)
  const [serviceNotice, setServiceNotice] = useState("")
  useEffect(() => {
    onRunningChange?.(running)
    return () => onRunningChange?.(false)
  }, [running, onRunningChange])
  const [progress, setProgress] = useState<{ total: number; done: number; current: string | null; results: Outcome[] } | null>(null)
  const [result, setResult] = useState<{ outcome: "success" | "partial" | "failed"; message: string; results: Outcome[] } | null>(null)
  const [runPaths, setRunPaths] = useState<string[]>([])

  // The plan's limits: Community restores one item at a time, as an unassigned copy.
  useEffect(() => {
    if (!community) return
    setMode("copy")
    setAssignments(false)
  }, [community])
  // Copies to other tenants are always unassigned copies under the original names.
  useEffect(() => {
    if (!copying) return
    setMode("copy")
    setAssignments(false)
    setMappingsConfirmed(false)
  }, [copying, copyTargets.join(",")])

  useEffect(() => {
    if (initialBackupId) {
      setBackupId(initialBackupId)
      setStep("items")
    }
  }, [initialBackupId])

  // Items of the chosen backup, with names and restore blockers read from the snapshots.
  useEffect(() => {
    if (!backupId) return
    if (previousService.current !== contentsService) {
      setServiceNotice(ui("restoreWizard.serviceChangedRestoreSelectionsWere"))
      setStep("items")
    }
    previousService.current = contentsService
    setItems(null)
    setItemsError("")
    setCompanionError("")
    setCatalogCheck(null)
    setSelected(new Set())
    setShown({})
    clearReview()
    setValidation(null)
    setValidationError("")
    const controller = new AbortController()
    const credentials = { ...tenant.credentials, storageAccountName: tenant.storageAccountName, subscriptionId: "local", resourceGroupName: "local", backupId }
    // A drift has an exact path and ID. Do not list or preview the rest of the tenant's policies.
    if (driftPath) {
      void post<{ items: Array<LiveState & { path: string; name?: string; folder: string }> }>(
        "/api/restore-preview", { ...credentials, paths: [driftPath], driftReview: true }, controller.signal,
      ).then(({ items }) => {
        if (controller.signal.aborted) return
        const [item] = items
        const type = item && typeForFolder(item.folder)
        const snapshot = item?.snapshot as Item | undefined
        if (!type?.assign || items.length !== 1 || item?.path !== driftPath || !driftId || snapshot?.id !== driftId || !Array.isArray(snapshot.assignments) ||
            item.driftReview?.path !== driftPath || item.driftReview.sourceId !== driftId || !item.driftReview.sourceHash) {
          throw new Error(item?.error ?? ui("drift.reviewUnavailable"))
        }
        setItems([{ ...item, name: item.name ?? item.path, area: type.area, label: type.label, source: backupId }])
        setOpenTypes(new Set([item.folder]))
        if (!item.replaceBlocker && !community) setSelected(new Set([driftPath]))
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return
        showPlanError(error)
        setItemsError(error instanceof Error ? error.message : String(error))
      })
      return () => controller.abort()
    }
    // One backup's items for the selected service, with names and restore blockers from its snapshots.
    const load = async (source: string, signal: AbortSignal = controller.signal) => {
      const contents = await post<{ largePage?: number; hasMore?: boolean; content: { groups: Array<{ folder: string; label: string; area: string; limitation?: string; count?: number; policies: Array<{ path: string; displayName?: string }> }> } }>(
        "/api/list-backup-contents",
        { ...credentials, backupId: source, largePage },
        signal,
      )
      const groups = contents.content.groups.filter(group => matchesBackupService(group.folder, contentsService))
      const listed: BackupItem[] = groups.flatMap((group) =>
        group.policies.map((policy) => ({ path: policy.path, folder: group.folder, label: group.label, area: group.area, name: policy.displayName ?? policy.path, blocker: group.limitation, source })))
      type ItemPreview = Pick<BackupItem, "path" | "blocker" | "replaceBlocker" | "snapshot" | "readiness" | "live"> & { name?: string }
      const details: Record<string, ItemPreview> = {}
      for (let start = 0; start < listed.length; start += PREVIEW_CHUNK) {
        const preview = await post<{ items: ItemPreview[] }>(
          "/api/restore-preview",
          { ...credentials, backupId: source, paths: listed.slice(start, start + PREVIEW_CHUNK).map((item) => item.path) },
          signal,
        )
        for (const item of preview.items) details[item.path] = item
      }
      const items = listed.map((item) => ({ ...item, name: details[item.path]?.name ?? item.name, blocker: details[item.path]?.blocker ?? item.blocker, replaceBlocker: details[item.path]?.replaceBlocker, snapshot: details[item.path]?.snapshot, readiness: details[item.path]?.readiness, live: details[item.path]?.live }))
      // Inventory paging belongs to a backup whose items are shown in the selected service.
      const paging = contents.largePage !== undefined && items.length ? { hasMore: contents.hasMore === true, total: groups.filter(group => typeForFolder(group.folder)?.volume === "large").reduce((sum, group) => sum + (group.count ?? group.policies.length), 0) } : null
      return { items, paging }
    }
    // A page of a large backup that does not answer in time counts as unreadable, so its pages stay reachable.
    const chosenLoad = new AbortController()
    const stopChosen = () => chosenLoad.abort()
    controller.signal.addEventListener("abort", stopChosen)
    const chosenDeadline = isLargeBackup(backupId) ? setTimeout(stopChosen, COMPANION_DEADLINE_MS) : undefined
    void (async () => {
      // The chosen backup is shown as soon as it loads. Its failure is the error.
      const chosen = await load(backupId, chosenLoad.signal).finally(() => { clearTimeout(chosenDeadline); controller.signal.removeEventListener("abort", stopChosen) })
      if (controller.signal.aborted) return
      setItems(chosen.items)
      // A companion's later page keeps the paging it was opened with until the companion answers. An empty
      // later page of a large backup is past its last one: Previous stays and Next turns off.
      if (chosen.paging) setLargePaging(chosen.paging)
      else if (largePage > 0 && isLargeBackup(backupId)) setLargePaging(previous => previous && { ...previous, hasMore: false })
      else if (!companionId || largePage === 0) setLargePaging(null)
      // A mixed run keeps its large types, such as directory objects, in a verified companion backup.
      // It is added on its own and never holds back or removes the chosen backup's items.
      if (!companionId) return
      // A later companion page keeps its paging, so the admin moves on without a reload that would clear
      // the chosen backup's items and selections: an empty page is the last one, and one that cannot be
      // read keeps Next page so a readable later page stays reachable.
      setPageLoading(true)
      // A companion page that does not answer in time counts as unreadable, so paging never stays locked.
      const companionLoad = new AbortController()
      const stopCompanion = () => companionLoad.abort()
      controller.signal.addEventListener("abort", stopCompanion)
      const deadline = setTimeout(stopCompanion, COMPANION_DEADLINE_MS)
      try {
        const companion = await load(companionId, companionLoad.signal)
        if (controller.signal.aborted) return
        setItems(previous => [...(previous ?? []), ...companion.items])
        if (companion.paging) setLargePaging(companion.paging)
        else if (!chosen.paging && largePage > 0) setLargePaging(previous => previous && { ...previous, hasMore: false })
      } catch {
        if (controller.signal.aborted) return
        setCompanionError(COMPANION_UNREADABLE)
        // Any unreadable page may be the only one, so the pages around it stay reachable, up to the last
        // page the route serves; an empty page still ends paging. Route statuses do not say reliably whether
        // the whole backup was refused, so none is read here.
        // A service view that hides every large type has no companion page to reach.
        const shown = INTUNE_TYPES.some(type => type.volume === "large" && matchesBackupService(type.folder, contentsService))
        if (!chosen.paging && shown) setLargePaging(previous => ({ hasMore: true, total: previous?.total ?? null }))
      } finally {
        clearTimeout(deadline)
        controller.signal.removeEventListener("abort", stopCompanion)
        if (!controller.signal.aborted) setPageLoading(false)
      }
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return
      // A deadline ends the request as an abort; it is reported like any page that could not be read.
      if (chosenLoad.signal.aborted) error = new Error(ui("restoreWizard.thisInventoryPageDidNot"))
      // An ordinary backup has no pages of its own, so a failure on a later page of its companion returns
      // once to page 1, where the chosen backup's items show again.
      if (largePage > 0 && !isLargeBackup(backupId)) { setLargePage(0); return }
      showPlanError(error)
      setItemsError(error instanceof Error ? error.message : String(error))
      // A large backup's unreadable page may be the only one, so the pages around it stay reachable, up to
      // the last page the route serves; an empty page still ends paging. A service view that hides every
      // large type has no page to reach.
      if (isLargeBackup(backupId) && INTUNE_TYPES.some(type => type.volume === "large" && matchesBackupService(type.folder, contentsService))) {
        setItems([])
        setLargePaging(previous => ({ hasMore: true, total: previous?.total ?? null }))
      }
    })
    return () => { controller.abort(); setPageLoading(false) }
  }, [backupId, companionId, tenant, largePage, contentsService, accessRevision, driftPath, driftId])

  const largeSource = backupId && isLargeBackup(backupId) ? backupId : companionId
  const paged = largePaging !== null && (largePage > 0 || largePaging.hasMore)
  // Compared as text: a refreshed backup list has new count objects, which must not restart a search or close a review.
  const largeFolders = INTUNE_TYPES.filter(type => type.volume === "large" && matchesBackupService(type.folder, contentsService) && (backup?.counts?.[type.folder] ?? 0) > 0).map(type => type.folder).join()
  // The loaded items hold one page of a large inventory, so a search also asks for matches on the others.
  useEffect(() => {
    const term = query.trim().slice(0, 200)
    setFound(null)
    if (!term || !paged || !largeSource) return
    const controller = new AbortController()
    const credentials = { ...tenant.credentials, storageAccountName: tenant.storageAccountName }
    const types = INTUNE_TYPES.filter(type => largeFolders.split(",").includes(type.folder))
    const timer = setTimeout(() => {
      setFound({ term, items: [], searching: true, limited: false, error: "" })
      void Promise.allSettled(types.map(async type => {
        const read = await readObjects({ credentials, backupId: largeSource, folder: type.folder, page: 0, term }, controller.signal, ui("largeInventory.inventoryCouldNotBeRead"))
        const blocker = backupOnlyRestoreMessage(type.folder) ?? type.limitation ?? "This inventory cannot be restored." // i18n-ignore: shown through uiKnown
        const items = read.items.map((item): BackupItem => ({ path: `${largeSource}/${type.folder}/${item.id}.json`, folder: type.folder, label: type.label, area: type.area, name: item.name ?? item.id, blocker, replaceBlocker: blocker, source: largeSource }))
        setFound(current => current && { ...current, items: [...current.items, ...items], limited: current.limited || read.next !== null })
      })).then(results => {
        if (controller.signal.aborted) return
        const failed = results.find(result => result.status === "rejected")
        setFound(current => current && { ...current, searching: false, error: failed ? failed.reason instanceof Error ? failed.reason.message : String(failed.reason) : "" })
      })
    }, 300)
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, paged, largeSource, tenant, largeFolders])

  const accessIssues = access.issuesFor((items ?? []).filter(item => !backupOnlyRestoreMessage(item.folder)).map(item => item.folder))
  // Backup access in the source is enough when the selected policies will be copied elsewhere.
  const needsRestoreAccess = (item: BackupItem) => Boolean(access.issueFor(item.folder)) && (!canCopyToTenants || !copyCandidates.length)
  const itemBlocker = (item: BackupItem) => mode === "replace" && !community && !copying ? item.replaceBlocker : item.blocker
  // What can be selected is decided here, never by the text that explains it.
  const denied = (item: BackupItem) => reason("restore", workloadsForFolder(item.folder))
  const isBlocked = (item: BackupItem) => !!denied(item) || Boolean(backupOnlyRestoreMessage(item.folder)) || needsRestoreAccess(item) || Boolean(itemBlocker(item))
  const selectionBlocker = (item: BackupItem) =>
    denied(item) || backupOnlyRestoreMessage(item.folder) || (needsRestoreAccess(item) ? ui("restoreWizard.restoreAccessIsRequired") : itemBlocker(item))

  const nothingSelectable = items !== null && !itemsError && !pageLoading && !items.some(item => !isBlocked(item) || (!copying && enrollmentPolicy(item.folder)))

  const itemByPath = useMemo(() => new Map((items ?? []).map((item) => [item.path, item])), [items])
  // The backups that hold users, groups or devices: the chosen one or its large companion.
  const recoverySources = useMemo(() => expandedEntraScope ? [...new Set((items ?? []).filter(item => Object.values(RECOVERY_FOLDERS).includes(item.folder)).map(item => item.source))] : [], [items])

  useEffect(() => {
    setSelected((current) => new Set([...current].filter((path) => {
      const item = itemByPath.get(path)
      return item && !backupOnlyRestoreMessage(item.folder) && !(mode === "replace" && !community && !copying ? item.replaceBlocker : item.blocker)
    })))
  }, [itemByPath, mode, community, copying])

  // Deprecated settings in this backup, checked once against the Settings Catalog as it is now.
  // The IDs come from the snapshots already loaded above; a failed check never blocks a restore.
  useEffect(() => {
    if (!items || !backupId) return
    const definitionIds = [...new Set(items.filter((item) => item.folder === "ConfigurationPolicies").flatMap((item) => settingDefinitionIds(item.snapshot)))]
    if (!definitionIds.length) return
    setCatalogCheck({ state: "checking", checkedAt: null, total: null, reason: null, settings: {} })
    const controller = new AbortController()
    void post<{ catalog: Omit<CatalogCheckState, "settings">; settings: CatalogCheckState["settings"] }>(
      "/api/settings-catalog-check",
      { ...tenant.credentials, storageAccountName: tenant.storageAccountName, definitionIds },
      controller.signal,
    )
      .then((result) => setCatalogCheck({ ...result.catalog, settings: result.settings }))
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return
        setCatalogCheck({ state: "unavailable", checkedAt: null, total: null, reason: ui("restoreWizard.theSettingsCatalogCouldNot", { error: error instanceof Error ? uiKnown(error.message) : String(error) }), settings: {} })
      })
    return () => controller.abort()
  }, [items, backupId, tenant])

  const deprecatedByPath = useMemo(() => {
    const byPath = new Map<string, DeprecatedSettingHit[]>()
    if (catalogCheck?.state !== "checked" || !items) return byPath
    for (const item of items) {
      if (item.folder !== "ConfigurationPolicies") continue
      const hits = settingDefinitionIds(item.snapshot).flatMap((definitionId) => {
        const known = catalogCheck.settings[definitionId]
        return known ? [{ definitionId, displayName: known.displayName, state: known.state }] : []
      })
      if (hits.length) byPath.set(item.path, hits)
    }
    return byPath
  }, [items, catalogCheck])
  const catalogPolicyCount = (items ?? []).filter((item) => item.folder === "ConfigurationPolicies").length
  const visible = useMemo(() => {
    const text = query.trim().toLowerCase()
    const onPage = (items ?? []).filter((item) => !text || item.name.toLowerCase().includes(text) || item.label.toLowerCase().includes(text) || uiKnown(item.label).toLowerCase().includes(text)
      || isLargeBackup(item.source) && item.path.slice(item.path.lastIndexOf("/") + 1, -".json".length).toLowerCase().includes(text))
    if (!found?.items.length) return onPage
    const listed = new Set(onPage.map(item => item.path))
    return [...onPage, ...found.items.filter(item => !listed.has(item.path))]
  }, [items, query, found])
  const tree = useMemo(() => {
    const areas = new Map<string, Map<string, BackupItem[]>>()
    for (const item of visible) {
      const types = areas.get(item.area) ?? new Map<string, BackupItem[]>()
      // Appended in place: copying the folder's list for every item is quadratic with thousands of devices.
      const entries = types.get(item.folder)
      if (entries) entries.push(item)
      else types.set(item.folder, [item])
      areas.set(item.area, types)
    }
    return new Map([...areas].sort(([, left], [, right]) => compareBackupServices(left.keys().next().value!, right.keys().next().value!)))
  }, [visible])

  const maxSelection = community ? 1 : undefined
  const toggleItems = (paths: string[], on: boolean) =>
    setSelected((current) => {
      if (maxSelection === 1) return on ? new Set(paths.slice(0, 1)) : new Set([...current].filter((path) => !paths.includes(path)))
      const next = new Set(current)
      for (const path of paths) { if (on) next.add(path); else next.delete(path) }
      return next
    })

  // What restoring each selected item will do, from the options and the tenant as it is now.
  const planFor = (path: string): Plan => {
    const item = itemByPath.get(path)
    const state = review?.[path]
    const blocker = state?.blocker ?? item?.blocker
    if (item && !copying && access.issueFor(item.folder)) return "cannot"
    if (copying) return blocker ? "cannot" : "copy"
    if (mode === "copy") return blocker ? "cannot" : "create"
    if (state?.replaceBlocker ?? item?.replaceBlocker) return "cannot"
    if (!state?.live || state.live === "error") return "unchecked"
    if (state.live === "missing") return blocker ? "cannot" : "recreate"
    if (state.live === "same" && assignments && extractAssignmentGroupIds(state.snapshot).some(id => {
      const action = groupChoices[id]?.action
      return action === "remap" || action === "recreate"
    })) return "overwrite"
    if (state.live === "same" || (state.assignmentsOnly && !assignments)) return "skip"
    return "overwrite"
  }
  const selectedPaths = [...selected].filter(path => {
    const item = itemByPath.get(path)
    return item && !backupOnlyRestoreMessage(item.folder)
  })
  const deprecatedSelected = selectedPaths.filter((path) => deprecatedByPath.has(path))
  const plans = review ? selectedPaths.map((path) => ({ path, plan: planFor(path) })) : []
  const actionable = plans.filter((entry) => !["skip", "cannot"].includes(entry.plan)).map((entry) => entry.path)
  const changesTenant = plans.some((entry) => entry.plan === "overwrite" || entry.plan === "recreate" || entry.plan === "unchecked" || (entry.plan === "create" && assignments))

  const assignedToPaths = (paths: string[]) => new Set(paths.flatMap(path =>
    extractAssignmentGroupIds(review?.[path]?.snapshot ?? itemByPath.get(path)?.snapshot),
  ))
  const actionableGroups = assignedToPaths(actionable)
  const selectedGroupResolutions = Object.values(groupChoices).filter(choice => actionableGroups.has(choice.sourceGroupId))
  const remapCount = selectedGroupResolutions.filter(choice => choice.action === "remap").length
  const recreateCount = selectedGroupResolutions.filter(choice => choice.action === "recreate").length
  const needsGroupApproval = selectedGroupResolutions.some(choice => {
    const target = groupPreview?.groups.find(group => group.sourceGroupId === choice.sourceGroupId)?.caReferencedGroupId
    return target && choice.action === "recreate" && choice.approval?.targetGroupId !== target
  })
  const hasGroupChanges = remapCount + recreateCount > 0
  const groupChangesText = joinClauses([
    ...(recreateCount > 0 ? [ui("restoreWizard.countMissingEntraGroupsWill", { count: recreateCount })] : []),
    ...(remapCount > 0 ? [ui("restoreWizard.assignmentsForCountMissingEntra", { count: remapCount })] : []),
  ])

  const loadReview = async (message = "") => {
    clearReview()
    const load = reviewLoad.current
    const current = () => load === reviewLoad.current
    setReviewError(message)
    if (copying || (!driftItem && mode !== "replace" && !assignments)) {
      setReview(Object.fromEntries(selectedPaths.map((path) => [path, { blocker: itemByPath.get(path)?.blocker, snapshot: itemByPath.get(path)?.snapshot }])))
      return
    }
    try {
      // The route reads at most PREVIEW_CHUNK items per request, so a large selection is read in parts.
      const live: Array<{ path: string } & LiveState> = []
      const groups: GroupRestorePreview[] = []
      for (let start = 0; start < selectedPaths.length; start += PREVIEW_CHUNK) {
        const preview = await post<{ items: Array<{ path: string } & LiveState>; groupPreview?: GroupRestorePreview }>("/api/restore-preview", {
          ...tenant.credentials,
          storageAccountName: tenant.storageAccountName,
          backupId,
          paths: selectedPaths.slice(start, start + PREVIEW_CHUNK),
          live: mode === "replace",
          assignments,
          ...(driftItem && { driftReview: true }),
        })
        if (!current()) return
        if (driftItem) {
          const [item] = preview.items
          const checked = item?.driftReview
          if (preview.items.length !== 1 || item?.path !== driftItem.path || (item.snapshot as Item | undefined)?.id !== driftItem.id ||
            checked?.path !== driftItem.path || checked.sourceId !== driftItem.id || !checked.sourceHash ||
            checked.sourceHash !== itemByPath.get(driftItem.path)?.driftReview?.sourceHash ||
            (mode === "replace" && (!item.live || item.live === "error" ||
              (item.live === "missing" ? checked.liveHash !== null : !item.liveId || !checked.liveHash)))) throw new Error(item?.error ?? ui("drift.reviewUnavailable"))
        }
        live.push(...preview.items)
        if (preview.groupPreview) groups.push(preview.groupPreview)
      }
      if (groups.length) {
        const denied = groups.find(preview => !preview.canReadGroups)
        const unique = new Map(groups.flatMap(preview => preview.groups.map(group => [group.sourceGroupId, group] as const)))
        const merged: GroupRestorePreview = {
          groups: denied ? [] : [...unique.values()],
          canReadGroups: !denied,
          canWriteGroups: groups.every(preview => preview.canWriteGroups),
          hasBackupSnapshots: groups.some(preview => preview.hasBackupSnapshots),
          readPermissionWarning: denied?.readPermissionWarning ?? groups.find(preview => preview.readPermissionWarning)?.readPermissionWarning,
          writePermissionWarning: groups.find(preview => preview.writePermissionWarning)?.writePermissionWarning,
          identityWarning: groups.find(preview => preview.identityWarning)?.identityWarning,
        }
        const choices: Record<string, GroupResolutionDecision> = {}
        for (const entry of merged.groups) {
          const sourceGroupId = entry.sourceGroupId
          const match = entry.matches?.[0]
          if (entry.status === "remap" && match) choices[sourceGroupId] = { sourceGroupId, action: "remap", targetGroupId: match.id }
          if (entry.status === "recreate") choices[sourceGroupId] = { sourceGroupId, action: merged.canWriteGroups ? "recreate" : "skip" }
        }
        setGroupPreview(merged)
        setGroupChoices(choices)
      }
      setReview(Object.fromEntries(live.map((item) => [item.path, item])))
    } catch (error) {
      if (!current()) return
      showPlanError(error)
      setReviewError(error instanceof Error ? error.message : String(error))
    }
  }

  // A dry run reads the whole backup back and checks every item. It writes nothing:
  // no tenant change, no Microsoft Graph write and no change set.
  const runValidation = async () => {
    if (!backupId) return
    setValidating(true)
    setValidation(null)
    setValidationError("")
    try {
      const report = await post<BackupValidation>("/api/restore-validate", {
        ...tenant.credentials,
        storageAccountName: tenant.storageAccountName,
        backupId,
      })
      setValidation(report)
    } catch (error) {
      showPlanError(error)
      setValidationError(error instanceof Error ? error.message : String(error))
    } finally {
      setValidating(false)
    }
  }

  const goTo = (next: Step) => {
    setStep(next)
    if (next === "review") void loadReview()
    // Leaving the review (for example to change the selection) stops a load that is still running.
    else reviewLoad.current++
  }

  const reportDriftRestore = (outcome: Outcome) => {
    if (!driftItem || outcome.path !== driftItem.path || !outcome.success || outcome.partial || outcome.approval || outcome.approvalId) return
    if (outcome.action === "created" || outcome.action === "updated") driftItem.onRestored?.()
  }
  const progressId = useRef("")
  const run = async (paths: string[], retry = false) => {
    if (!backupId || !paths.length || needsGroupApproval || (!retry && (changesTenant || hasGroupChanges) && !confirmed)) return
    const driftReview = driftItem && review?.[driftItem.path]?.driftReview
    if (driftItem && (!driftReview || copying || paths.length !== 1 || paths[0] !== driftItem.path)) return
    let dependencyMappings
    try { dependencyMappings = copying ? reviewedDependencyMappings(mappingJson, mappingsConfirmed, copyTargets.length) : undefined }
    catch (error) { setReviewError(error instanceof Error ? error.message : String(error)); setStep("review"); return }
    const previous = retry ? result?.results ?? [] : []
    const batches: ReturnType<typeof retryBatches> = retry ? retryBatches(previous) : [{ paths }]
    if (!batches.length) return
    const completed: Outcome[] = []
    const resolvedGroups = new Map((retry ? groupResults : []).map(group => [group.sourceGroupId, group]))
    const resolutionWarnings = new Set(retry ? groupWarnings : [])
    if (!retry) {
      setGroupResults([])
      setGroupWarnings([])
    }
    const attempted: typeof batches = []
    setStep("run")
    setRunService(contentsService)
    setServiceNotice("")
    setRunning(true)
    setResult(null)
    setRunPaths(paths)
    const total = batches.reduce((count, batch) => count + batch.paths.length * (batch.targetTenantId ? 1 : Math.max(copyTargets.length, 1)), 0)
    setProgress({ total, done: 0, current: null, results: previous })
    let id = ""
    const poll = setInterval(() => {
      const polledId = id
      if (!polledId) return
      void post<{ total: number; done: number; current: string | null; results: Outcome[] }>("/api/restore-backup/progress", { progressId: polledId })
        .then((state) => progressId.current === polledId && setProgress({ ...state, total, done: completed.length + state.done, results: mergeOutcomes(previous, [...completed, ...state.results]) }))
        .catch(() => undefined)
    }, 700)
    try {
      for (const batch of batches) {
        id = crypto.randomUUID()
        progressId.current = id
        const targets = copying
          ? copyCandidates.filter((target) => batch.targetTenantId
            ? target.tenantId.toLowerCase() === batch.targetTenantId
            : copyTargets.includes(target.tenantId))
          : []
        if (copying && !targets.length) throw new Error(ui("restoreWizard.theOriginalTargetTenantIs"))
        attempted.push(batch)
        const referencedGroups = assignedToPaths(batch.paths)
        // A disclaimer refusal has no group results. Keep the original confirmed
        // choices for this batch, and reuse successful creations as verified remaps.
        const resolutions = selectedGroupResolutions.filter(choice => referencedGroups.has(choice.sourceGroupId)).map((choice): GroupResolutionDecision => {
          const prior = retry && resolvedGroups.get(choice.sourceGroupId)
          if (prior && prior.action !== "failed" && prior.targetGroupId && prior.targetGroupId !== choice.sourceGroupId) {
            return { sourceGroupId: choice.sourceGroupId, action: "remap", targetGroupId: prior.targetGroupId }
          }
          return choice
        })
        const data = await post<{ success: boolean; jobId?: string; message: string; details?: { restoredCount: number; unchangedCount?: number; results: Outcome[]; groupResults?: GroupResolutionOutcome[]; groupWarnings?: string[] } }>("/api/restore-backup", {
          ...tenant.credentials,
          storageAccountName: tenant.storageAccountName,
          backupId,
          restoreType: "selective",
          ...(driftReview && { driftReview }),
          ...(!copying && mode === "copy" && assignments && { confirmAssignedCopy: confirmed }),
          selectedPolicies: batch.paths.map((path) => ({ path,
            reviewedTarget: !copying && mode === "replace" ? (review?.[path]?.live === "missing" ? null : review?.[path]?.liveId) : undefined,
            repairToken: previous.find((item) => item.path === path && item.targetTenantId?.toLowerCase() === batch.targetTenantId)?.repairToken })),
          dependencyMappings,
          confirmMappings: mappingsConfirmed,
          justification: copying ? undefined : justification.trim() || undefined,
          mode: copying ? "copy" : mode,
          ...(!copying && mode === "copy" ? { prefix: copyPrefix } : {}),
          assignments: copying ? false : assignments,
          progressId: id,
          retryOf: batch.retryOf,
          ...(assignments && !copying && resolutions.length ? { groupResolutions: resolutions, confirmGroupChanges: confirmed } : {}),
          ...(copying
            ? { targetTenants: targets.map((target) => ({ tenantId: target.tenantId, appId: target.appId })) }
            : {}),
        })
        completed.push(...(data.details?.results ?? []).map(outcome => ({ ...outcome, retryJobId: data.jobId, ...(!copying && mode === "copy" ? { copyPrefix } : {}) })))
        for (const group of data.details?.groupResults ?? []) {
          if (!retry || group.action === "failed" || resolvedGroups.get(group.sourceGroupId)?.action === "failed" || !resolvedGroups.has(group.sourceGroupId)) resolvedGroups.set(group.sourceGroupId, group)
        }
        for (const warning of data.details?.groupWarnings ?? []) resolutionWarnings.add(warning)
        setGroupResults([...resolvedGroups.values()])
        setGroupWarnings([...resolutionWarnings])
      }
      const outcomes = mergeOutcomes(previous, completed)
      if (driftItem) completed.forEach(reportDriftRestore)
      const handled = outcomes.filter((outcome) => outcome.success).length
      const failed = outcomes.filter((outcome) => !outcome.success && !outcome.approval && outcome.action !== "skipped").length
      const skipped = outcomes.filter((outcome) => !outcome.success && outcome.action === "skipped").length
      setProgress((current) => (current ? { ...current, done: current.total, current: null } : current))
      const groupIssues = [...resolvedGroups.values()].some(group => group.action === "failed" || group.missingMembers?.length || group.warnings?.length)
      setResult({ outcome: !groupIssues && failed === 0 && handled > 0 && !outcomes.some(item => item.approval) ? "success" : handled > 0 || outcomes.some((item) => item.partial || item.approval) ? "partial" : "failed",
        message: `${restoreSummary(handled, failed, skipped)}${outcomes.some(item => item.approval) ? ` ${ui("restoreWizard.countAwaitingApproval", { count: outcomes.filter(item => item.approval).length })}` : ""}`, results: outcomes })
    } catch (error) {
      if (error instanceof DriftReviewChanged) {
        setStep("review")
        void loadReview(error.message)
        return
      }
      showPlanError(error)
      const missing = (batch: (typeof batches)[number], outcome: Omit<Outcome, "path" | "targetTenantId">): Outcome[] => {
        const targets = copying ? (batch.targetTenantId ? [batch.targetTenantId] : copyTargets) : [undefined]
        return targets.flatMap((targetTenantId) => batch.paths.filter((path) => !completed.some((item) => item.path === path && item.targetTenantId?.toLowerCase() === targetTenantId?.toLowerCase()))
          .map((path) => ({ ...outcome, path, targetTenantId })))
      }
      // The connection guard and disclaimer can refuse a batch before a route runs.
      const readOnly = error instanceof ConnectionWriteRefused
      const refused = readOnly || error instanceof NotAccepted ? attempted.pop() : undefined
      const notStarted = refused ? missing(refused, readOnly
        ? { success: false, action: "skipped", retryable: false, error: error.message }
        : { success: false, retryable: true, error: ui("restoreWizard.notStartedTheDisclaimerWas") }) : []
      // A lost response leaves the write outcome unknown. Keep completed results and
      // block blind repetition of every attempted item whose result is missing.
      const known = mergeOutcomes(previous, completed)
      const unknown = attempted.flatMap((batch) => missing(batch, { success: false, retryable: false, error: ui("restoreWizard.outcomeUnknown") }))
      setResult({ outcome: known.some((item) => item.success) ? "partial" : "failed",
        message: ui("restoreWizard.restoreInterruptedError", { error: error instanceof Error ? uiKnown(error.message) : String(error) }), results: mergeOutcomes(known, [...notStarted, ...unknown]) })
    } finally {
      clearInterval(poll)
      progressId.current = ""
      setRunning(false)
      setApprovalRevision(value => value + 1)
    }
  }

  const startOver = () => {
    setRunService(null)
    setResult(null)
    setProgress(null)
    setSelected(new Set())
    clearReview()
    setStep("items")
  }

  const tenantName = (id?: string) => (id ? copyCandidates.find((target) => target.tenantId.toLowerCase() === id.toLowerCase())?.name ?? id : tenant.name)
  const steps = driftItem ? STEPS.filter(entry => entry.id !== "backup") : STEPS
  const stepIndex = steps.findIndex((entry) => entry.id === step)
  const canOpen = (target: Step) => {
    if (running || step === "run") return target === "run"
    if (target === "backup") return !driftItem
    if (target === "items") return backupId !== null
    if (target === "options") return selected.size > 0
    if (target === "review") return selected.size > 0 && !prefixProblem
    return false
  }

  const card = "rounded-3xl bg-white p-6 sm:p-8"
  const pageItems = { count: items?.length ?? 0, total: (items?.length ?? 0).toLocaleString(uiLocale()) }

  return (
    <div className="space-y-6">
      {(runService !== null && runService !== service) ? <p role="status" className="text-sm text-gray-500">{ui("restoreWizard.thisRestoreKeepsTheService")}</p> : serviceNotice && <p role="status" className="text-sm text-gray-500">{serviceNotice}</p>}
      <RestoreApprovals key={tenant.credentials.tenantId} tenant={tenant} enabled={usesApproval || !!result?.results.some(outcome => outcome.approval)} revision={approvalRevision} openRevision={approvalOpenRevision} onOutcome={outcome => {
        reportDriftRestore(outcome)
        setApprovalRevision(value => value + 1)
        setResult(current => {
          const results = mergeOutcomes(current?.results ?? [], [outcome])
          return { results, outcome: results.every(item => item.success) ? "success" : "partial", message: outcome.error ?? ui("restoreWizard.approvalCompletedCheckTheResult") }
        })
      }} />
      <ol className="flex flex-wrap items-center gap-2" aria-label={ui("restoreWizard.restoreSteps")}>
        {steps.map((entry, index) => (
          <li key={entry.id} className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canOpen(entry.id) || entry.id === step}
              onClick={() => goTo(entry.id)}
              aria-current={entry.id === step ? "step" : undefined}
              className={cn(
                "flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium transition-colors",
                entry.id === step ? "bg-primary text-primary-foreground" : index < stepIndex ? "bg-white text-gray-900 hover:bg-gray-100" : "bg-white text-gray-400",
              )}
            >
              <span className="text-xs">{index + 1}</span>
              {ui(entry.label)}
            </button>
            {index < steps.length - 1 && <ChevronRight className="h-4 w-4 text-gray-400" aria-hidden="true" />}
          </li>
        ))}
      </ol>

      {step === "backup" && (
        <div className={card}>
          <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("common.chooseABackup")}</h2>
          <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.restoreBringsBackItemsAs")}</p>
          {newestByFolder.size > 0 && (
            <details className="mt-4 rounded-2xl border px-4 py-3 text-sm">
              <summary className="cursor-pointer font-medium text-gray-900">{ui("restoreWizard.newestBackupPerCategory")}</summary>
              <dl className="mt-2 max-h-56 divide-y overflow-y-auto">
                {INTUNE_TYPES.filter(type => newestByFolder.has(type.folder)).map(type => {
                  const entry = newestByFolder.get(type.folder)!
                  return (
                    <div className="flex items-center justify-between gap-3 py-2" key={type.folder}>
                      <dt>{capitalize(uiKnown(type.label))}</dt>
                      <dd className="text-right text-gray-600">
                        {entry.totalPolicies > 0 ? <button type="button" className="underline" onClick={() => { setBackupId(entry.id); setStep("items") }}>{backupDate(entry.timestamp)}</button> : backupDate(entry.timestamp)}
                        {entry.profile && <span className="block text-xs">{entry.profile}</span>}
                      </dd>
                    </div>
                  )
                })}
              </dl>
            </details>
          )}
          {restorable.length === 0 ? (
            <div className="flex flex-col items-center py-10 text-center">
              <Upload className="mb-3 h-6 w-6 text-gray-500" />
              <p className="font-medium text-gray-900">{ui("restoreWizard.noBackupsToRestoreFrom")}</p>
              <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.runABackupFirst")}</p>
            </div>
          ) : (
            <div className="mt-5 max-h-[28rem] space-y-1 overflow-y-auto" role="listbox" aria-label={ui("common.backups")}>
              {restorable.map((entry) => {
                const kind = statusKind(entry.status)
                return (
                  <button
                    key={entry.id}
                    type="button"
                    role="option"
                    aria-selected={backupId === entry.id}
                    onClick={() => {
                      setBackupId(entry.id)
                      setStep("items")
                    }}
                    className={cn("flex w-full items-center justify-between gap-4 rounded-2xl border px-4 py-3 text-left transition-colors", backupId === entry.id ? "border-blue-200 bg-blue-50" : "border-transparent hover:bg-gray-50")}
                  >
                    <span>
                      <span className="block text-sm font-medium text-gray-900">{backupDate(entry.timestamp)}</span>
                      <span className="mt-0.5 block text-xs text-gray-500">
                        {entry.profile && `${ui("restoreWizard.profileProfile", { profile: entry.profile })}, `}
                        {ui("restoreWizard.itemsItemsSize", { items: entry.totalPolicies, size: backupSizeText(entry) })}
                        {entry.scope && (entry.failedItemsOnly || entry.scope.excluded.length > 0) && `, ${ui(SCOPE_LABELS[entry.scope.description.toLowerCase()] ?? entry.scope.description.toLowerCase())}`}
                      </span>
                    </span>
                    <span className={cn("text-xs", kind === "success" || kind === "cancelled" ? "text-gray-500" : kind === "warning" ? "text-amber-800" : "text-red-700")}>{uiKnown(statusLabel(entry.status, entry.coverage))}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {step === "items" && backup && (
        <div className={card}>
          <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div>
              <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("restoreWizard.chooseWhatToRestore")}</h2>
              <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.fromTheBackupOfTimestamp", { timestamp: backupDate(backup.timestamp) })}{community && ` ${ui("restoreWizard.communityRestoresOneItemAtA")}`}</p>
            </div>
            {!driftItem && <label className="relative block md:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={ui("restoreWizard.searchByNameOrType")}
                aria-label={ui("restoreWizard.searchItems")}
                className="h-10 w-full rounded-full border border-gray-300 bg-white pl-9 pr-4 text-sm placeholder:text-gray-400"
              />
            </label>}
          </div>

          {accessIssues.length > 0 && <div className="mt-4"><RestoreAccess credentials={tenant.credentials} issues={accessIssues} checking={access.checking} error={access.error} onCheck={checkAccess} /></div>}

          {!community && (
            <label className="mt-4 block text-sm text-gray-700">
              {ui("restoreWizard.restoreMethod")}
              <select aria-label={ui("restoreWizard.restoreMethod")} className="ml-3 rounded-lg border border-gray-300 p-2" value={mode} onChange={(event) => { setCopyTargets([]); chooseMode(event.target.value as "copy" | "replace") }}>
                <option value="copy">{ui("common.createCopies")}</option>
                <option value="replace">{ui("common.replaceInPlace")}</option>
              </select>
              <span className="mt-1 block text-xs text-gray-500">{ui("restoreWizard.chooseReplacementToSelectTenant")}</span>
            </label>
          )}

          {statusKind(backup.status) !== "success" && <NoticeCard className="mt-4"
            tone={statusKind(backup.status) === "failed" ? "error" : "neutral"}
            summary={statusKind(backup.status) === "cancelled" ? ui("restoreWizard.theBackupWasCancelledSome")
              : backup.status === "unknown" ? ui("restoreWizard.backupStatusIsUnknownSome")
              : statusKind(backup.status) === "warning" ? ui("restoreWizard.theBackupCompletedWithWarnings")
              : ui("restoreWizard.theBackupDidNotFinish")}
            details={uiKnown(backup.error)} />}
          {itemsError && <NoticeCard className="mt-4" tone="error" summary={ui("restoreWizard.backupItemsCouldNotBe")} details={uiKnown(itemsError)} />}
          {companionError && <NoticeCard className="mt-4" tone="error" summary={ui("restoreWizard.linkedBackupItemsCouldNot")} details={uiKnown(companionError)} />}
          {catalogCheck?.state === "checking" && (
            <p className="mt-4 flex items-center gap-2 text-sm text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin" />{" "}{ui("restoreWizard.checkingTheCurrentSettingsCatalog")}
            </p>
          )}
          {catalogCheck?.state === "unavailable" && <NoticeCard className="mt-4"
            summary={ui("restoreWizard.deprecatedSettingsCouldNotBe")} details={uiKnown(catalogCheck.reason)} />}
          {catalogCheck?.state === "checked" && deprecatedByPath.size > 0 && <NoticeCard className="mt-4" tone="warning"
            summary={`${ui("restoreWizard.policiesPoliciesContainDeprecatedSettings", { policies: deprecatedByPath.size })}${deprecatedSelected.length ? ` ${ui("restoreWizard.selectedSelected", { selected: deprecatedSelected.length })}` : ""}`}
            details={<p>{ui("restoreWizard.checkedPoliciesPoliciesAndDefinitions", { policies: catalogPolicyCount, definitions: catalogCheck.total, checkedAt: backupDate(catalogCheck.checkedAt ?? "") })}</p>} />}
          {!items && !itemsError && (
            <div className="flex items-center gap-2 py-10 text-sm text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin" />{" "}{ui("restoreWizard.readingTheBackup")}
            </div>
          )}

          {items && (
            <>
              {paged && <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-gray-50 p-4 text-sm text-gray-700">
                <span className="min-w-0 flex-1 basis-80">{ui("restoreWizard.inventoryPageLargePage", { largePage: (largePage + 1).toLocaleString(uiLocale()) })}{largePaging.total !== null && ` ${ui("restoreWizard.directoryInventoryInThisBackup", { total: largePaging.total.toLocaleString(uiLocale()) })}`}{" "}{ui("restoreWizard.searchAndSelectionApplyTo", pageItems)}</span>
                <Button variant="outline" size="sm" disabled={largePage === 0 || pageLoading} onClick={() => setLargePage(page => page - 1)}>{ui("common.previousPage")}</Button>
                <Button variant="outline" size="sm" disabled={!largePaging.hasMore || pageLoading || largePage >= LAST_INVENTORY_PAGE} onClick={() => setLargePage(page => page + 1)}>{ui("common.nextPage")}</Button>
              </div>}
              <details className="mt-4 rounded-xl border p-4 text-sm"><summary className="cursor-pointer font-medium">{paged ? ui("restoreWizard.recoveryReadinessForTotalItems", pageItems) : ui("restoreWizard.recoveryReadinessForTotalObjects", { total: items.length })}</summary>
                <p className="my-2 text-gray-600">{ui("restoreWizard.readinessIsConservativeForCross")}</p>
                <ul className="max-h-64 overflow-auto">{items.slice(0, shown[READINESS] ?? LIST_PAGE).map(item => {
                  const backupOnly = backupOnlyRestoreMessage(item.folder)
                  return <li key={item.path} className="border-t py-2"><strong>{item.name}</strong>{item.live === "error" ? <p>{ui("restoreWizard.readinessUnavailableRetryLoadingThe")}</p> : backupOnly ? <p>{ui("restoreWizard.backupOnlyReason", { reason: uiKnown(backupOnly) })}</p> : item.readiness ? <><p>{item.readiness.automatic ? ui("restoreWizard.automaticConfigurationRestoreAvailable") : ui("restoreWizard.reviewRequired")}</p><p>{ui("restoreWizard.externalArtifacts")}{" "}{item.readiness.externalArtifacts.map(text => uiKnown(text)).join(" ") || ui("restoreWizard.noneIdentified")}</p><p>{ui("restoreWizard.missingMappings")}{" "}{item.readiness.missingMappings.map(text => uiKnown(text)).join(", ") || ui("restoreWizard.noneIdentified")}</p><p>{ui("restoreWizard.manualActions")}{" "}{item.readiness.manualActions.map(text => uiKnown(text)).join(" ") || ui("restoreWizard.noneIdentified")}</p></> : item.blocker && <p>{uiKnown(item.blocker)}</p>}</li>
                })}</ul>
                <ShowMore total={items.length} shown={shown[READINESS] ?? LIST_PAGE} onMore={() => setShown((current) => ({ ...current, [READINESS]: (current[READINESS] ?? LIST_PAGE) + LIST_PAGE * 5 }))} />
              </details>
              {copying && <div className="mt-4 space-y-2 rounded-xl border p-4 text-sm"><label>{ui("restoreWizard.reviewedTargetDependenciesOneTarget")}<textarea className="block w-full rounded border p-2 font-mono text-xs" value={mappingJson} onChange={event => { setMappingJson(event.target.value); setMappingsConfirmed(false); clearReview() }} /></label><p>{ui("restoreWizard.useAnArrayOfFolder")}</p><label><input type="checkbox" checked={mappingsConfirmed} onChange={event => setMappingsConfirmed(event.target.checked)} />{" "}{ui("restoreWizard.iReviewedTheseIdsIn")}</label></div>}
              {!driftItem && <div className="mt-5 flex flex-wrap items-center justify-between gap-3 text-sm">
                <span className="text-gray-600">
                  {paged
                    ? ui("restoreWizard.selectedOfTotalItemsOn", { ...pageItems, selected: selected.size.toLocaleString(uiLocale()) })
                    : ui("restoreWizard.selectedOfTotalSelected", { selected: selected.size, total: items.length })}
                </span>
                {community ? (
                  // Community picks one item; selecting several stays visible and explains its plan.
                  <GatedButton feature="fullRestore" plan="community" variant="outline" size="sm">
                    {query ? ui("common.selectAllShown") : ui("common.selectAll")}
                  </GatedButton>
                ) : (
                  <span className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={() => toggleItems(visible.filter((item) => !isBlocked(item)).map((item) => item.path), true)}>
                      {query ? ui("common.selectAllShown") : ui("common.selectAll")}
                    </Button>
                    <Button variant="outline" size="sm" disabled={selected.size === 0} onClick={() => setSelected(new Set())}>
                      {ui("common.clear")}
                    </Button>
                  </span>
                )}
              </div>}
              {expandedEntraScope && !copying && recoverySources.length > 0 && <IdentityRecoveryOverview tenant={tenant} backupIds={recoverySources} active={active} plan={effectivePlan} />}
              {found?.error && <NoticeCard className="mt-3" tone="error" summary={ui("restoreWizard.otherPagesNotSearched")} details={uiKnown(found.error)} />}
              <p aria-live="polite" className={cn("text-sm text-gray-500", (found?.searching || found?.limited) && "mt-3")}>
                {found?.searching ? ui("restoreWizard.searchingAllPages") : found?.limited ? ui("restoreWizard.firstMatchesShown") : ""}
              </p>
              <div className="mt-3 max-h-[32rem] overflow-y-auto rounded-2xl border border-gray-200">
                {tree.size === 0 && !found?.searching && <p className="p-6 text-sm text-gray-500">{ui("restoreWizard.noItemsMatchQuery", { query })}</p>}
                {[...tree].map(([area, types]) => (
                  <div key={area} className="border-b border-gray-100 last:border-b-0">
                    <p className="bg-gray-50 px-4 py-2 text-xs font-medium text-gray-500">{uiKnown(area)}</p>
                    {[...types].map(([folder, entries]) => {
                      const choosable = entries.filter((item) => !isBlocked(item))
                      const chosen = choosable.filter((item) => selected.has(item.path)).length
                      const expanded = openTypes.has(folder) || query.trim() !== ""
                      return (
                        <div key={folder}>
                          <div className="flex items-center gap-3 px-4 py-2.5">
                            {!community && !driftItem && (
                              <Checkbox
                                aria-label={ui("restoreWizard.selectAllLabel", { label: uiKnown(entries[0]!.label) })}
                                disabled={choosable.length === 0}
                                checked={chosen > 0 && chosen === choosable.length ? true : chosen > 0 ? "indeterminate" : false}
                                indeterminate={chosen > 0 && chosen < choosable.length}
                                className="data-[state=indeterminate]:border-coral-600 data-[state=indeterminate]:bg-coral-600 data-[state=indeterminate]:text-white"
                                onCheckedChange={() => toggleItems(choosable.map((item) => item.path), chosen < choosable.length)}
                              />
                            )}
                            <button
                              type="button"
                              className="flex flex-1 items-center justify-between gap-3 text-left"
                              aria-expanded={expanded}
                              onClick={() =>
                                setOpenTypes((current) => {
                                  const next = new Set(current)
                                  if (next.has(folder)) next.delete(folder)
                                  else next.add(folder)
                                  return next
                                })
                              }
                            >
                              <span className="text-sm font-medium text-gray-900">{capitalize(uiKnown(entries[0]!.label))}</span>
                              <span className="flex items-center gap-2 text-xs text-gray-500">
                                {chosen > 0 ? ui("restoreWizard.chosenOfTotal", { chosen, total: entries.length }) : entries.length}
                                {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </span>
                            </button>
                          </div>
                          {expanded && (
                            <ul className="pb-2">
                              {entries.slice(0, shown[folder] ?? LIST_PAGE).map((item) => (
                                <li key={item.path}>
                                  <label className={cn("flex items-start gap-3 px-4 py-1.5 pl-11 text-sm", isBlocked(item) ? "cursor-not-allowed" : "cursor-pointer hover:bg-gray-50")}>
                                    <Checkbox
                                      className="mt-0.5"
                                      checked={selected.has(item.path)}
                                      disabled={isBlocked(item)}
                                      onCheckedChange={(checked) => toggleItems([item.path], checked === true)}
                                    />
                                    <span className="min-w-0">
                                      <span className={cn("block break-words", isBlocked(item) ? "text-gray-500" : "text-gray-900")}>{item.name}</span>
                                      {(isBlocked(item) || item.blocker) && <span className="block text-xs text-gray-500"><LinkedMessage text={selectionBlocker(item) || ui("restoreWizard.replaceOnlyThisObjectCannot")} /></span>}
                                      {deprecatedByPath.get(item.path) && (
                                        <span className="mt-0.5 flex items-start gap-1 text-xs text-amber-800">
                                          <AlertTriangle className="mt-px h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                                          <span>{ui("restoreWizard.settingsSettingsCatalogCheckedChecked", { settings: deprecatedLabel(deprecatedByPath.get(item.path)!), checkedAt: backupDate(catalogCheck?.checkedAt ?? "") })}</span>
                                        </span>
                                      )}
                                    </span>
                                  </label>
                                  {!copying && !denied(item) && !access.issueFor(item.folder) && DIRECTORY_REVIEW_FOLDERS.includes(item.folder) && <DirectoryRestore key={`${tenant.credentials.tenantId}:${tenant.credentials.appId}:${tenant.storageAccountName}:${backupId}:${item.path}`} tenant={tenant} backupId={item.source} path={item.path} active={active} plan={effectivePlan} />}
                                  {!copying && !denied(item) && !backupOnlyRestoreMessage(item.folder) && !access.issueFor(item.folder) && (!DIRECTORY_REVIEW_FOLDERS.includes(item.folder) || item.folder === "AdministrativeUnits") && typeForFolder(item.folder)?.restoreSafety === "identity" && !["none", "metadata"].includes(restoreCapability(typeForFolder(item.folder)!)) && <ConfigurationRestore key={`${tenant.credentials.tenantId}:${tenant.credentials.appId}:${tenant.storageAccountName}:${backupId}:${item.path}`} tenant={tenant} backupId={backupId!} path={item.path} singleton={restoreCapability(typeForFolder(item.folder)!) === "singleton"} />}
                                </li>
                              ))}
                              <li className="pl-11">
                                <ShowMore total={entries.length} shown={shown[folder] ?? LIST_PAGE} onMore={() => setShown((current) => ({ ...current, [folder]: (current[folder] ?? LIST_PAGE) + LIST_PAGE * 5 }))} />
                              </li>
                            </ul>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ))}
              </div>
            </>
          )}

          {nothingSelectable && <p className="mt-6 text-sm text-gray-600">{ui("restoreWizard.nothingInThisBackupCan")}{items?.some(item => backupOnlyRestoreMessage(item.folder)) && ` ${ui("restoreWizard.itemsMarkedBackupOnlyAre")}`}</p>}
          <div className="mt-6 flex justify-between gap-3">
            {!driftItem && <Button variant="outline" onClick={() => setStep("backup")}>
              <ArrowLeft className="h-4 w-4" />{" "}{ui("restoreWizard.otherBackup")}
            </Button>}
            <Button className="bg-coral-600 text-white hover:bg-coral-700" disabled={selected.size === 0 || ![...selected].some(path => { const item = itemByPath.get(path); return item && !isBlocked(item) })} onClick={() => setStep("options")}>
              {ui("common.next")}{" "}<ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {step === "options" && (
        <div className={card}>
          <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("restoreWizard.howToRestore")}</h2>
          <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.countItemsSelected", { count: selected.size })}</p>

          <div className="mt-5 space-y-3">
            {(
              [
                ["copy", ui("common.createCopies"), ui("restoreWizard.eachItemIsCreatedNext"), Copy],
                ["replace", ui("common.replaceInPlace"), ui("restoreWizard.itemsThatStillExistAre"), RotateCcw],
              ] as const
            ).map(([value, title, text, Icon]) => {
              const locked = (community || copying) && value === "replace"
              return (
                <label key={value} className={cn("flex items-start gap-3 rounded-2xl border p-5 transition-colors", mode === value ? "border-blue-200 bg-blue-50" : "border-gray-200", locked ? "cursor-not-allowed opacity-60" : "cursor-pointer")}>
                  <input type="radio" name="restore-mode" className="mt-1" checked={mode === value} disabled={locked} onChange={() => chooseMode(value)} />
                  <Icon className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-500" />
                  <span>
                    <span className="flex items-center gap-2 font-medium text-gray-900">
                      {title}
                      {community && value === "replace" && <PlanBadge feature="replaceRestore" />}
                    </span>
                    <span className="mt-1 block text-sm text-gray-500">{text}</span>
                  </span>
                </label>
              )
            })}
            {mode === "copy" && !copying && (
              <div className="rounded-2xl border border-gray-200 p-5">
                <label htmlFor="restore-copy-prefix" className="font-medium text-gray-900">{ui("restoreWizard.copyNamePrefix")}</label>
                <input
                  id="restore-copy-prefix"
                  type="text"
                  className="mt-2 block w-full rounded-lg border border-gray-300 p-2 text-sm"
                  value={copyPrefix}
                  maxLength={MAX_COPY_PREFIX_LENGTH}
                  aria-invalid={Boolean(prefixProblem)}
                  aria-describedby="restore-copy-prefix-hint"
                  onChange={(event) => setCopyPrefix(event.target.value)}
                />
                <span id="restore-copy-prefix-hint" className={cn("mt-1 block text-sm", prefixProblem ? "text-red-700" : "text-gray-500")}>
                  {prefixProblem ? uiKnown(prefixProblem) : ui("restoreWizard.copiesGetThePrefix", { copyPrefix, itemName: itemByPath.get([...selected][0] ?? "")?.name ?? "..." })}
                </span>
              </div>
            )}
            {mode === "replace" && (
              <p className="text-sm text-amber-800">{ui("restoreWizard.restoreAssignmentsAppliesToEvery")}</p>
            )}
            <label className={cn("flex items-start gap-3 rounded-2xl border border-gray-200 p-5", community || copying ? "cursor-not-allowed opacity-60" : "cursor-pointer")}>
              <input type="checkbox" className="mt-1" checked={assignments} disabled={community || copying} onChange={(event) => setAssignments(event.target.checked)} />
              <span>
                <span className="flex items-center gap-2 font-medium text-gray-900">
                  {ui("restoreWizard.restoreAssignments")}{community && <PlanBadge feature="restoreAssignments" />}
                </span>
                <span className="mt-1 block text-sm text-gray-500">
                  {mode === "copy"
                    ? ui("restoreWizard.assignRestoredItemsToThe")
                    : ui("restoreWizard.assignRestoredItemsToTheSame")}
                </span>
              </span>
            </label>
          </div>

          {!driftItem && <>
          <h3 className="mb-3 mt-6 text-sm font-medium text-gray-900">{ui("restoreWizard.where")}</h3>
          {proCopy ? (
            <div className="divide-y divide-gray-200 overflow-hidden rounded-2xl border border-gray-200" data-testid="restore-destinations">
              {otherTenant ? (
                <label className={cn("flex cursor-pointer items-start gap-3 p-5 transition-colors", copying && "bg-blue-50")}>
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={copyTargets.includes(otherTenant.tenantId)}
                    onChange={(event) => setCopyTargets(event.target.checked ? [otherTenant.tenantId] : [])}
                  />
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-baseline gap-x-2 font-medium text-gray-900">
                      {ui("restoreWizard.copyToTenantName", { tenantName: otherTenant.name })}
                      {otherTenant.domain && <span className="truncate text-xs font-normal text-gray-500">{otherTenant.domain}</span>}
                    </span>
                    <span className="mt-1 block text-sm text-gray-500">{ui("restoreWizard.theCopiesAreCreatedUnassigned", { tenantName: tenant.name })}</span>
                  </span>
                </label>
              ) : (
                <p className="p-5 text-sm text-gray-500">{ui("restoreWizard.connectTheOtherTenantOf")}</p>
              )}
              {mspOnlyTenants.length > 0 && (
                <div className="p-5" data-testid="msp-destinations">
                  <p className="flex items-center gap-2 font-medium text-gray-500">{ui("restoreWizard.otherTenants")}<PlanBadge feature="bulkActions" /></p>
                  <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.restoringIntoAnyNumberOf")}</p>
                  <ul className="mt-3 max-h-40 space-y-1 overflow-auto text-sm text-gray-400" aria-label={ui("restoreWizard.tenantsIncludedInMsp")}>
                    {mspOnlyTenants.map((target) => (
                      <li key={target.tenantId} className="truncate">
                        {target.name}
                        {target.domain && <span className="ml-2 text-xs">{target.domain}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
          <div className={cn("rounded-2xl border p-5", copying ? "border-blue-200 bg-blue-50" : "border-gray-200", !canCopyToTenants && "opacity-60")}>
            <p className="flex items-center gap-2 font-medium text-gray-900">
              {ui("restoreWizard.copyToOtherTenantsInstead")}{!canCopyToTenants && <PlanBadge feature="bulkActions" />}
            </p>
            <p className="mt-1 text-sm text-gray-500">{ui("restoreWizard.leaveAllUncheckedToRestore", { tenantName: tenant.name })}</p>
            {canCopyToTenants &&
              (copyCandidates.length ? (
                <div className="mt-4 max-h-56 space-y-2 overflow-auto" role="group" aria-label={ui("restoreWizard.tenantsToCopyTo")}>
                  {copyCandidates.map((target) => (
                    <label key={target.tenantId} className="flex cursor-pointer items-center gap-3 text-sm text-gray-800">
                      <input
                        type="checkbox"
                        checked={copyTargets.includes(target.tenantId)}
                        onChange={(event) => setCopyTargets((current) => (event.target.checked ? [...current, target.tenantId] : current.filter((value) => value !== target.tenantId)))}
                      />
                      <span>
                        {target.name}
                        {target.domain && <span className="ml-2 text-xs text-gray-500">{target.domain}</span>}
                      </span>
                    </label>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-sm text-gray-500">{ui("restoreWizard.connectAnotherTenantToCopy")}</p>
              ))}
          </div>
          )}

          {/* One note per screen explains every badged option above (see PlanGate.tsx). */}
          {community ? (
            <UpgradeNote
              feature="fullRestore"
              message={ui("restoreWizard.communityRestoresOneItemAt")}
              className="mt-6"
            />
          ) : !canCopyToTenants && (
            <UpgradeNote feature="bulkActions" message={proCopy ? OTHER_TENANT_RESTORE_NOTE : ui("restoreWizard.copyingToOtherTenantsIs")} className="mt-6" />
          )}
          </>}

          <div className="mt-6 flex justify-between gap-3">
            <Button variant="outline" onClick={() => setStep("items")}>
              <ArrowLeft className="h-4 w-4" />{" "}{ui("common.items")}
            </Button>
            <Button className="bg-coral-600 text-white hover:bg-coral-700" disabled={selected.size === 0 || Boolean(prefixProblem)} onClick={() => goTo("review")}>
              {ui("common.review")}{" "}<ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {step === "review" && (
        <div className={card}>
          <h2 className="text-xl font-medium tracking-tight text-gray-900">{ui("common.review")}</h2>
          <p className="mt-1 text-sm text-gray-500">
            {copying
              ? ui("restoreWizard.copiesGoToCountTenants", { count: copyTargets.length, tenantName: tenant.name })
              : mode === "copy"
                ? assignments
                  ? ui("restoreWizard.copiesAreCreatedInTenantName", { copyPrefix, tenantName: tenant.name })
                  : ui("restoreWizard.copiesAreCreatedInTenant", { copyPrefix, tenantName: tenant.name })
                : ui("restoreWizard.checkedAgainstTenantNameAs", { tenantName: tenant.name })}
          </p>

          {reviewError && <p className="mt-4 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">{uiKnown(reviewError)}</p>}
          {!review && !reviewError && (
            <div className="flex items-center gap-2 py-10 text-sm text-gray-500">
              <Loader2 className="h-4 w-4 animate-spin" /> {mode === "replace" && !copying ? ui("restoreWizard.comparingWithTenantName", { tenantName: tenant.name }) : ui("restoreWizard.checkingTheSelectedItems")}
            </div>
          )}

          {review && (
            <>
              {deprecatedSelected.length > 0 && (
                <p className="mt-5 flex gap-2 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <span>
                    {ui("restoreWizard.countOfTheSelectedItems", { count: deprecatedSelected.length, checkedAt: backupDate(catalogCheck?.checkedAt ?? "") })}
                  </span>
                </p>
              )}
              <div className="mt-5 flex flex-wrap gap-2">
                {PLAN_ORDER.map((plan) => {
                  const count = plans.filter((entry) => entry.plan === plan).length
                  return count ? (
                    <span key={plan} className={cn("rounded-full bg-gray-100 px-3 py-1 text-xs font-medium", PLAN_TONE[plan])}>
                      {ui(PLAN_COUNT[plan], { count })}
                    </span>
                  ) : null
                })}
              </div>
              <ul className="mt-4 max-h-[26rem] divide-y divide-gray-100 overflow-y-auto rounded-2xl border border-gray-200">
                {[...plans]
                  .sort((a, b) => PLAN_ORDER.indexOf(a.plan) - PLAN_ORDER.indexOf(b.plan))
                  .slice(0, shown[REVIEW] ?? LIST_PAGE)
                  .map(({ path, plan }) => {
                    const item = itemByPath.get(path)
                    const state = review[path]
                    const reason = plan === "cannot" ? (copying || mode === "copy" || state?.live === "missing" ? state?.blocker ?? item?.blocker : state?.replaceBlocker ?? item?.replaceBlocker) : plan === "unchecked" ? state?.error : undefined
                    const assignmentWarning = assignments && (plan === "create" || plan === "recreate") && item ? typeForFolder(item.folder)?.assignmentWarning : undefined
                    // Overwrites keep or replace live assignments; copies and recreated items reach devices only with assignments.
                    const reachesDevices = plan === "overwrite" || plan === "unchecked" || (assignments && (plan === "create" || plan === "recreate"))
                    const passwordWarning = reachesDevices ? passwordResetWarning(state?.snapshot ?? item?.snapshot) : undefined
                    const reviewed = state?.snapshot ?? item?.snapshot
                    const appleEnrollment = item?.folder === "AppleAutomatedEnrollment"
                    const typeWarning = plan !== "cannot" && (plan !== "skip" || appleEnrollment) && item && reviewed && typeof reviewed === "object" && !Array.isArray(reviewed) ? typeForFolder(item.folder)?.previewWarning?.(reviewed as Item) : undefined
                    return (
                      <li key={path} className="flex items-start justify-between gap-4 px-4 py-3 text-sm">
                        <span className="min-w-0">
                          <span className="block break-words text-gray-900">{item?.name ?? path}</span>
                          <span className="block text-xs text-gray-500">
                            {item ? capitalize(uiKnown(item.label)) : ""}
                            {state?.liveId && state.liveId !== (state.snapshot as { id?: string } | undefined)?.id && `, ${ui("restoreWizard.replacementIdId", { id: state.liveId })}`}
                            {state?.liveName && state.liveName !== item?.name && `, ${ui("restoreWizard.nowNamedName", { name: state.liveName })}`}
                          </span>
                          {state?.snapshot !== undefined && <SnapshotDetails snapshot={state.snapshot} />}
                          {reason && <span className="block text-xs text-gray-500"><LinkedMessage text={reason} /></span>}
                          {deprecatedByPath.get(path) && <span className="block text-xs text-amber-800">{deprecatedLabel(deprecatedByPath.get(path)!)}</span>}
                          {assignmentWarning && <span className="block text-xs text-amber-800">{uiKnown(assignmentWarning)}</span>}
                          {passwordWarning && <span className="block text-xs text-amber-800">{uiKnown(passwordWarning)}</span>}
                          {typeWarning && <span className="block text-xs text-amber-800">{uiKnown(typeWarning)}</span>}
                          {plan === "overwrite" && !!state?.changes?.length && (
                            <ul className="mt-2 space-y-1.5 text-xs">
                              {state.changes.map((change, index) => (
                                <li key={`${change.label}-${index}`}>
                                  <span className="text-gray-900">{appleEnrollment ? change.label : uiKnown(change.label)}: </span>
                                  {change.restored
                                    ? <span className="text-gray-700">{ui("restoreWizard.fromInTenantNameNow", { from: appleEnrollment ? uiKnown(change.from) : change.from, tenantName: tenant.name, to: appleEnrollment ? uiKnown(change.to) : change.to })}</span>
                                    : <span className="text-gray-500">{item?.folder !== "BuiltInRoleAssignments" || !change.warning ? ui("restoreWizard.staysValueBecauseTheBackup", { value: change.from }) : ui("restoreWizard.staysValue", { value: change.from })}</span>}
                                  {change.warning && <span className="block text-amber-800">{uiKnown(change.warning)}</span>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </span>
                        <span className={cn("flex-shrink-0 text-right text-xs font-medium", PLAN_TONE[plan])}>{ui(PLAN_TEXT[plan])}</span>
                      </li>
                    )
                  })}
              </ul>
              <ShowMore total={plans.length} shown={shown[REVIEW] ?? LIST_PAGE} onMore={() => setShown((current) => ({ ...current, [REVIEW]: (current[REVIEW] ?? LIST_PAGE) + LIST_PAGE * 5 }))} />

              {assignments && !copying && groupPreview && <AssignedGroupReview tenant={tenant.credentials} preview={groupPreview} choices={groupChoices} blocked={groupBlocked} onChoice={choice => {
                setGroupChoices(current => ({ ...current, [choice.sourceGroupId]: choice }))
                setConfirmed(false)
              }} />}
              {(changesTenant || hasGroupChanges) && (
                <label className="mt-5 flex cursor-pointer items-start gap-3 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                  <span>
                    {ui("restoreWizard.iUnderstandThatChangesChanges", { changes: joinClauses([confirmText(plans, tenant.name, assignments), groupChangesText].filter(Boolean)) })}{" "}{changesTenant && ui("restoreWizard.runABackupFirstIf")}
                  </span>
                </label>
              )}
              {actionable.length === 0 && <p className="mt-5 text-sm text-gray-600">{ui("restoreWizard.nothingToRestoreEverySelected")}</p>}
            </>
          )}

          {usesApproval && <label className="mt-5 block rounded-xl border bg-white p-4 text-sm">{ui("common.justification")}
            <textarea className="mt-2 block w-full rounded border p-2" name="justification" autoComplete="off" maxLength={700} required value={justification} onChange={event => setJustification(event.target.value)} aria-describedby="approval-help" />
            <span id="approval-help" className="mt-2 block text-gray-500">{ui("restoreWizard.protectedItemsAreSentTo")}</span>
          </label>}
          <div className="mt-5 rounded-2xl border border-gray-200 p-4">
            <p className="flex items-center gap-2 text-sm font-medium text-gray-900">
              <ShieldCheck className="h-4 w-4 text-gray-500" /> {ui("restoreWizard.validateThisBackupNoChanges")}
              {community && <PlanBadge feature="fullRestore" />}
            </p>
            <p className="mt-1 text-sm text-gray-500">
              {ui("restoreWizard.readsTheWholeBackupBack", { tenantName: tenant.name })}
              {companionId && ` ${ui("restoreWizard.thisRunAlsoHasA")}`}
            </p>
            {community && (
              <UpgradeNote feature="fullRestore" message={ui("restoreWizard.validatingAWholeBackupIs")} className="mt-3" />
            )}
            {validationError && <p className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">{uiKnown(validationError)}</p>}
            {validation && (
              <div className="mt-3 text-sm">
                <p className={cn("flex items-center gap-2 font-medium", validation.ok ? "text-green-900" : "text-red-800")}>
                  {validation.ok ? <CheckCircle className="h-4 w-4 flex-shrink-0" /> : <AlertCircle className="h-4 w-4 flex-shrink-0" />}
                  {ui("restoreWizard.passedOfTotalItemsPassed", { passed: validation.passed, total: validation.total })}
                </p>
                <p className="mt-1 text-gray-600">{uiKnown(validation.manifest.detail)}</p>
                <ul className="mt-3 divide-y divide-gray-100 rounded-2xl border border-gray-200">
                  {validation.byType.map((entry) => (
                    <li key={entry.folder} className="flex items-center justify-between gap-4 px-4 py-2">
                      <span className="text-gray-900">{capitalize(uiKnown(entry.label))}</span>
                      <span className={entry.failed ? "text-red-700" : "text-gray-500"}>
                        {ui("restoreWizard.passedOfTotalPassed", { passed: entry.passed, total: entry.total })}{entry.failed ? `, ${ui("common.countFailed", { count: entry.failed })}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
                {validation.items.some(item => !item.ok) && <NoticeCard className="mt-3" tone="error"
                  summary={ui("restoreWizard.totalItemsFailedRestoreValidation", { total: validation.items.filter(item => !item.ok).length })}
                  details={<ul className="space-y-2">{validation.items.filter(item => !item.ok).map(item => (
                    <li key={item.path}>
                      <p className="font-medium">{item.name}</p>
                      <p>{item.path}</p>
                      {item.checks.filter(entry => !entry.ok).map(entry => <p key={entry.id}>{uiKnown(entry.label)}: {uiKnown(entry.detail)}</p>)}
                    </li>
                  ))}</ul>} />}

              </div>
            )}
          </div>

          {copying ? copyCandidates.filter(target => copyTargets.includes(target.tenantId)).map(target =>
            <RestoreTargetAccess key={target.tenantId} credentials={target} name={target.name}
              folders={selectedPaths.flatMap(path => itemByPath.get(path)?.folder ?? [])} />)
            : <RestoreAccess credentials={tenant.credentials} issues={access.issuesFor(selectedPaths.flatMap(path => itemByPath.get(path)?.folder ?? []))}
                checking={access.checking} error={access.error} onCheck={checkAccess} />}
          <div className="mt-6 flex justify-between gap-3">
            <Button variant="outline" onClick={() => setStep("options")}>
              <ArrowLeft className="h-4 w-4" />{" "}{ui("common.options")}
            </Button>
            <span className="flex gap-2">
              <Button variant="outline" disabled={validating || running || community} onClick={() => void runValidation()}>
                {validating ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}{" "}{ui("restoreWizard.validateBackupNoChanges")}
              </Button>
              <Button
                className="bg-coral-600 text-white hover:bg-coral-700"
                disabled={!review || Boolean(prefixProblem) || needsGroupApproval || actionable.length === 0 || ((changesTenant || hasGroupChanges) && !confirmed) || (usesApproval && !justification.trim())}
                onClick={() => void run(actionable)}
              >
                <RefreshCw className="h-4 w-4" />{" "}{ui("restoreWizard.restoreCountItems", { count: actionable.length })}
              </Button>
            </span>
          </div>
        </div>
      )}

      {step === "run" && (
        <div className={card}>
          <h2 className="text-xl font-medium tracking-tight text-gray-900">{running ? ui("restoreWizard.restoring") : ui("restoreWizard.restoreFinished")}</h2>
          {progress && (
            <div className="mt-4">
              <div className="flex justify-between text-sm text-gray-600">
                <span className="truncate">{running ? (progress.current ? ui("restoreWizard.restoringName", { name: itemByPath.get(progress.current)?.name ?? progress.current.split("/").pop() }) : ui("restoreWizard.starting")) : ui("restoreWizard.doneOfTotalDone", { done: progress.done, total: progress.total })}</span>
                <span>
                  {progress.done} / {progress.total}
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-gray-100">
                <div className="h-full rounded-full bg-coral-500 transition-all" style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }} />
              </div>
            </div>
          )}

          {result && (
            <p
              role={result.outcome === "success" ? "status" : "alert"}
              className={cn(
                "mt-5 flex items-center gap-2 rounded-2xl px-4 py-3 text-sm font-medium",
                result.outcome === "success" && "bg-green-50 text-green-900",
                result.outcome === "partial" && "bg-amber-50 text-amber-900",
                result.outcome === "failed" && "bg-red-50 text-red-800",
              )}
            >
              {result.outcome === "success" ? <CheckCircle className="h-4 w-4 flex-shrink-0" /> : <AlertCircle className="h-4 w-4 flex-shrink-0" />}
              {uiKnown(result.message)}
            </p>
          )}

          {groupResults.length > 0 && <AssignedGroupResults groups={groupResults} warnings={groupWarnings} />}

          <ul className="mt-4 max-h-[26rem] divide-y divide-gray-100 overflow-y-auto">
            {(result?.results ?? progress?.results ?? []).slice(0, shown[RESULTS] ?? LIST_PAGE).map((outcome, index) => {
              const Icon = outcome.approval ? ShieldCheck : outcome.success ? (outcome.action === "unchanged" ? SkipForward : CheckCircle) : outcome.action === "skipped" ? Ban : XCircle
              const center = uiKnown(restoreAdminCenter(itemByPath.get(outcome.path)?.folder ?? outcome.path))
              const text = outcome.success
                ? outcome.action === "unchanged"
                  ? ui("restoreWizard.alreadyMatchedTheBackup")
                  : outcome.action === "updated"
                    ? ui("restoreWizard.putBackToTheBacked")
                    : outcome.targetTenantId
                      ? ui("common.copied")
                      : mode === "copy"
                        ? outcome.copyPrefix ? ui("restoreWizard.createdACopyPrefixCopy", { copyPrefix: outcome.copyPrefix }) : ui("restoreWizard.createdACopy")
                        : ui("restoreWizard.recreated")
                : outcome.error ?? ui("common.failed")
              return (
                <li key={`${outcome.targetTenantId ?? ""}:${outcome.path}:${index}`} className="flex items-start gap-3 py-2.5 text-sm">
                  <Icon className={cn("mt-0.5 h-4 w-4 flex-shrink-0", outcome.approval ? "text-amber-700" : outcome.success ? "text-green-600" : outcome.action === "skipped" ? "text-gray-500" : "text-red-600")} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-gray-900">
                      {outcome.targetTenantId && `${tenantName(outcome.targetTenantId)}: `}
                      {itemByPath.get(outcome.path)?.name ?? outcome.path.split("/").pop()}
                    </span>
                    <span className="block text-xs text-gray-500"><LinkedMessage text={text} /></span>
                    {outcome.approvalState === "required" && <Button variant="outline" className="mt-2" aria-controls="restore-approval-list" onClick={() => setApprovalOpenRevision(value => value + 1)}>{ui("common.submitForApproval")}</Button>}
                    {outcome.partial && !outcome.approvalId && outcome.policyId && <span className="block text-xs text-amber-800">{ui("restoreWizard.incompleteObjectPolicyId", { policyId: outcome.policyId })}{" "}{outcome.repairToken ? ui("restoreWizard.retryRepairsTheRemainingSteps") : ui("restoreWizard.checkAndRepairItIn", { center })}</span>}
                    {/* A skipped item was refused before any write, so there is nothing to check. */}
                    {outcome.retryable === false && outcome.auditUncertain !== false && !outcome.success && !outcome.approvalId && (!outcome.approval || outcome.partial) && outcome.action !== "skipped" && <span className="block text-xs text-amber-800">{ui("restoreWizard.checkThisItemInCenter", { center })}</span>}
                    {outcome.guardedRunId && <span className="block break-all text-xs text-gray-500">{ui("restoreWizard.savedRestoreGuardedRunId", { guardedRunId: outcome.guardedRunId })}</span>}
                    {outcome.replacedReferences?.map((reference, index) => <span key={`reference-${index}`} className="block break-all text-xs text-amber-800">{ui("common.reviewPathPropertyKindSource", { path: reference.path, property: reference.property, kind: reference.mapping.kind, source: reference.mapping.source, target: reference.mapping.target })}</span>)}
                    {outcome.warnings?.map((warning) => (
                      <span key={warning} className="block text-xs text-amber-800">
                        <LinkedMessage text={warning} />
                      </span>
                    ))}
                  </span>
                  {outcome.adminLink && (
                    <a
                      href={inTenant(outcome.adminLink.url, outcome.targetTenantId ?? tenant.credentials.tenantId)}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={outcome.adminLink.exact
                        ? ui("restoreWizard.openNameInTheCenter", { name: itemByPath.get(outcome.path)?.name ?? ui("restoreWizard.thisItem"), center: outcome.adminLink.center })
                        : ui("restoreWizard.openTheListWithName", { name: itemByPath.get(outcome.path)?.name ?? ui("restoreWizard.thisItem"), center: outcome.adminLink.center })}
                      title={outcome.adminLink.exact ? undefined : ui("restoreWizard.opensTheListThisItem")}
                      className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-full border border-gray-200 px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                    >
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                      {outcome.adminLink.exact ? ui("restoreWizard.openInCenter", { center: outcome.adminLink.center }) : ui("restoreWizard.openListInCenter", { center: outcome.adminLink.center })}
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
          <ShowMore total={(result?.results ?? progress?.results ?? []).length} shown={shown[RESULTS] ?? LIST_PAGE} onMore={() => setShown((current) => ({ ...current, [RESULTS]: (current[RESULTS] ?? LIST_PAGE) + LIST_PAGE * 5 }))} />

          {!running && result && (
            <div className="mt-6 flex flex-wrap justify-end gap-3">
              {retryBatches(result.results).length > 0 && !(driftItem && result.results.some(item => item.repairToken)) && (
                <Button
                  variant="outline"
                  onClick={() => void run(runPaths, true)}
                >
                  <RotateCcw className="h-4 w-4" />{" "}{ui("restoreWizard.retryFailedItems")}
                </Button>
              )}
              {!driftItem && <Button className="bg-coral-600 text-white hover:bg-coral-700" onClick={startOver}>
                {ui("restoreWizard.restoreMoreItems")}
              </Button>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** The keys under which the readiness, review and result lists keep their page size, next to the type folders. */
const READINESS = "#readiness"
const REVIEW = "#review"
const RESULTS = "#results"

/** A snapshot's content, serialized only once it is opened, so reviewing thousands of items stays fast. */
function SnapshotDetails({ snapshot }: { snapshot: unknown }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  return (
    <details className="mt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-blue-700">{ui("restoreWizard.reviewSnapshotContentMayContain")}</summary>
      {open && <pre className="max-h-64 max-w-xl overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(snapshot, null, 2)}</pre>}
    </details>
  )
}

/** Shows how many items a long list leaves out, with a button that shows more of them. */
function ShowMore({ total, shown, onMore }: { total: number; shown: number; onMore: () => void }) {
  if (total <= shown) return null
  return (
    <p className="flex items-center gap-3 py-2 text-xs text-gray-500">
      <UiText id="restoreWizard.showingShownOfTotalSearch" values={{ shown, total }} components={{ button: <Button variant="outline" size="sm" onClick={onMore} /> }} />
    </p>
  )
}

const GROUP_STATUS_LABELS: Record<GroupPreviewStatus, { label: UiKey; count: UiKey }> = {
  exists: { label: uiSource("restoreWizard.exists"), count: uiSource("restoreWizard.countExists") },
  remap: { label: uiSource("restoreWizard.toRemap"), count: uiSource("restoreWizard.countToRemap") },
  recreate: { label: uiSource("restoreWizard.toRecreate"), count: uiSource("restoreWizard.countToRecreate") },
  "cannot-recreate": { label: uiSource("restoreWizard.cannotRecreate"), count: uiSource("restoreWizard.countCannotRecreate") },
  "missing-no-snapshot": { label: uiSource("restoreWizard.missingWithoutSnapshot"), count: uiSource("restoreWizard.countMissingWithoutSnapshot") },
}

function MissingGroupMembers({ members }: { members: MissingGroupMember[] }) {
  const ui = useUiText()
  return (
    <details className="text-sm text-amber-900 dark:text-amber-200">
      <summary className="cursor-pointer">{ui("restoreWizard.countMissingMembers", { count: members.length })}</summary>
      <ul className="mt-1 max-h-40 list-disc overflow-auto pl-5">
        {members.map(member => <li key={member.id}>{uiKnown(member.type)} <code>{member.id}</code>{member.reason && <> · {uiKnown(MISSING_MEMBER_REASON_TEXT[member.reason])}</>}</li>)}
      </ul>
    </details>
  )
}

/** Lab only: the preview carries reasons and the warning only when expanded Entra scope is on. */
function IdentityFirstCallout({ preview }: { preview: GroupRestorePreview }) {
  const missing = preview.groups.flatMap(group => group.missingMembers ?? [])
  const unique = (reason: MissingGroupMember["reason"]) => new Set(missing.filter(member => member.reason === reason).map(member => member.id)).size
  const [recycle, recreate, device] = [unique("recycle"), unique("recreate"), unique("device")]
  if (!recycle && !recreate && !device && !preview.identityWarning) return null
  // i18n-ignore: lab builds only
  const counts = [recycle && `${recycle} ${recycle === 1 ? "user" : "users"} to restore from the recycle bin`,
    recreate && `${recreate} ${recreate === 1 ? "user" : "users"} to recreate`,
    device && `${device} ${device === 1 ? "device" : "devices"} to match`,
  ].filter(Boolean)
  return (
    <div role="note" className="space-y-1 rounded-xl bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
      <p className="font-medium">{/* i18n-ignore: lab builds only */}Recover identities first</p>
      {counts.length > 0 && <>
        <p>{counts.join(" · ")}</p>
        <p>{/* i18n-ignore: lab builds only */}Group members are added under the IDs their users and devices have after they are restored.</p>
      </>}
      {preview.identityWarning && <p>{preview.identityWarning}</p>}
    </div>
  )
}

function AssignedGroupReview({ tenant, preview, choices, blocked, onChoice }: {
  blocked: boolean
  tenant: { tenantId: string; appId: string }
  preview: GroupRestorePreview
  choices: Record<string, GroupResolutionDecision>
  onChoice: (choice: GroupResolutionDecision) => void
}) {
  const ui = useUiText()
  const [picked, setPicked] = useState<Record<string, TenantGroup>>({})
  const [searchRefused, setSearchRefused] = useState(false)
  const credentials = { tenantId: tenant.tenantId, appId: tenant.appId }
  const directory: GroupDirectory = {
    tenantKey: `${tenant.tenantId}:${tenant.appId}`,
    enabled: !blocked && !searchRefused && preview.canReadGroups,
    search: query => oibRequest<GroupSearchResult>({ ...credentials, action: "oib-groups", query }),
    counts: ids => oibRequest<{ counts: Record<string, GroupCounts> }>({ ...credentials, action: "oib-group-counts", ids }),
    onRefused: () => setSearchRefused(true),
  }
  if (!preview.groups.length && !preview.readPermissionWarning && !preview.writePermissionWarning) return null
  return (
    <section className="mt-5 space-y-3 rounded-2xl border border-border p-4 text-sm">
      <h3 className="font-medium text-foreground">{ui("restoreWizard.assignedEntraGroups")}</h3>
      {blocked && preview.groups.some(entry => entry.status !== "exists") && <NoticeCard tone="warning" summary={ui("restoreWizard.groupRestoreRole")} />}
      <IdentityFirstCallout preview={preview} />
      {preview.readPermissionWarning && <NoticeCard tone="warning" summary={uiKnown(preview.readPermissionWarning)} className="dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" />}
      {preview.writePermissionWarning && <NoticeCard tone="warning" summary={uiKnown(preview.writePermissionWarning)} className="dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" />}
      {preview.groups.length > 0 && <ul className="flex flex-wrap gap-2">
        {Object.entries(GROUP_STATUS_LABELS).map(([status, text]) => {
          if (blocked && (status === "remap" || status === "recreate")) return null
          const count = preview.groups.filter(group => group.status === status).length
          return count > 0 ? <li key={status} className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">{ui(text.count, { count })}</li> : null
        })}
      </ul>}
      <ul className="divide-y divide-border">
        {preview.groups.map(entry => {
          const { sourceGroupId, snapshot, status } = entry
          const choice = choices[sourceGroupId]
          const name = entry.displayName || sourceGroupId
          const other = choice?.action === "remap" && !entry.matches?.some(match => match.id === choice.targetGroupId) ? picked[sourceGroupId] : undefined
          return (
            <li key={sourceGroupId} className="space-y-2 py-3 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-all font-medium text-foreground">{name}</span>
                <span className={cn("rounded-full px-2.5 py-1 text-xs", status === "exists"
                  ? "bg-muted text-muted-foreground"
                  : "bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200")}>{blocked && (status === "remap" || status === "recreate") ? ui("restoreWizard.leaveOriginalIdAsIs") : ui(GROUP_STATUS_LABELS[status].label)}</span>
              </div>
              {entry.isDynamic && <p className="break-words text-muted-foreground">
                {ui("restoreWizard.dynamicMembership")}{snapshot?.membershipRule && <> · <code>{snapshot.membershipRule}</code>{snapshot.membershipRuleProcessingState && ` (${snapshot.membershipRuleProcessingState})`}</>}
              </p>}
              {snapshot && !entry.isDynamic && <p className="text-muted-foreground">
                {entry.memberCheckStatus === "checked" ? `${ui("restoreWizard.existingOfTotalMembersExist", { existing: entry.existingMemberCount, total: snapshot.members?.length ?? 0 })}${entry.remappedMembers?.length ? ` · ${ui("restoreWizard.countBackUnderANew", { count: entry.remappedMembers.length })}` : ""}`
                  : entry.memberCheckStatus === "unverified" ? ui("restoreWizard.membersCouldNotBePre")
                  : ui("restoreWizard.totalStaticMembersCaptured", { total: snapshot.members?.length ?? 0 })}
                {snapshot.membersIncomplete && ` · ${ui("restoreWizard.membershipSnapshotIsIncomplete")}`}
              </p>}
              {entry.caReferencedGroupId && choice?.action === "recreate" && (
                <label className="flex items-start gap-2">
                  <input type="checkbox" checked={choice.approval?.targetGroupId === entry.caReferencedGroupId}
                    onChange={event => onChoice({ sourceGroupId, action: "recreate", approval: event.target.checked
                      ? { kind: "ca-referenced-group", targetGroupId: entry.caReferencedGroupId! } : undefined })} />
                  {ui("restoreWizard.approveAddingMembersToGroup", { caReferencedGroupId: entry.caReferencedGroupId })}
                </label>
              )}
              {!!entry.missingMembers?.length && <MissingGroupMembers members={entry.missingMembers} />}
              {entry.blocker && <p className="text-amber-900 dark:text-amber-200">{uiKnown(entry.blocker)}</p>}
              {status === "missing-no-snapshot" && <p className="text-amber-900 dark:text-amber-200">{ui("restoreWizard.thisGroupIsMissingAnd")}{choice?.action !== "remap" && ` ${ui("restoreWizard.theAssignmentKeepsItsOriginal")}`}</p>}
              {(status === "remap" || status === "recreate" || other) && (
                <select disabled={blocked} aria-label={ui("restoreWizard.resolutionForName", { name })} className="max-w-full rounded-lg border border-border bg-background px-2 py-1.5 text-foreground"
                  value={choice?.action === "remap" ? choice.targetGroupId : choice?.action ?? "skip"}
                  onChange={event => {
                    const value = event.target.value
                    const match = entry.matches?.find(candidate => candidate.id === value)
                    if (match) onChoice({ sourceGroupId, action: "remap", targetGroupId: match.id })
                    else if (value === other?.id) return
                    else if (value === "recreate" && entry.canRecreate && preview.canWriteGroups) onChoice({ sourceGroupId, action: "recreate" })
                    else onChoice({ sourceGroupId, action: "skip" })
                  }}>
                  {entry.matches?.map(match => <option key={match.id} value={match.id}>{ui("restoreWizard.remapToMatchDisplayName", { matchDisplayName: match.displayName, matchId: match.id.slice(0, 8) })}</option>)}
                  {other && <option value={other.id}>{ui("restoreWizard.remapToMatchDisplayName", { matchDisplayName: other.displayName, matchId: other.id.slice(0, 8) })}</option>}
                  <option value="recreate" disabled={!entry.canRecreate || !preview.canWriteGroups}>{ui("restoreWizard.recreateFromBackupSnapshot")}</option>
                  <option value="skip">{ui("restoreWizard.leaveOriginalIdAsIs")}</option>
                </select>
              )}
              {status !== "exists" && directory.enabled && <GroupSearch directory={directory} label={ui("restoreWizard.anotherGroupForName", { name })} onPick={group => {
                setPicked(current => ({ ...current, [sourceGroupId]: group }))
                onChoice({ sourceGroupId, action: "remap", targetGroupId: group.id })
              }} />}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function AssignedGroupResults({ groups, warnings }: { groups: GroupResolutionOutcome[]; warnings: string[] }) {
  const ui = useUiText()
  return (
    <section className="mt-5 rounded-2xl border border-border p-4 text-sm text-foreground">
      <h3 className="font-medium">{ui("restoreWizard.assignedEntraGroups")}</h3>
      <ul className="mt-2 divide-y divide-border">
        {groups.map(group => <li key={group.sourceGroupId} className="space-y-1 py-2">
          <p><span className="font-medium">{group.displayName || group.sourceGroupId}</span> <span className="capitalize text-muted-foreground">· {uiKnown(group.action)}</span></p>
          {group.targetGroupId && <p className="break-all text-muted-foreground"><UiText id="restoreWizard.groupIdTargetGroupId" values={{ targetGroupId: group.targetGroupId }} components={{ code: <code /> }} /></p>}
          {group.addedMembers !== undefined && <p className="text-muted-foreground">{group.remappedMembers
            ? ui("restoreWizard.countMembersAddedRemappedUnder", { count: group.addedMembers, remapped: group.remappedMembers })
            : ui("restoreWizard.countMembersAdded", { count: group.addedMembers })}</p>}
          {!!group.missingMembers?.length && <MissingGroupMembers members={group.missingMembers} />}
          {group.error && <p className="text-red-700 dark:text-red-300">{uiKnown(group.error)}</p>}
          {group.warnings?.map(warning => <p key={warning} className="text-amber-900 dark:text-amber-200">{uiKnown(warning)}</p>)}
        </li>)}
      </ul>
      {warnings.filter(warning => !groups.some(group => group.error === warning || group.warnings?.includes(warning))).map(warning =>
        <NoticeCard key={warning} tone="warning" summary={uiKnown(warning)} className="mt-2 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200" />,
      )}
    </section>
  )
}
