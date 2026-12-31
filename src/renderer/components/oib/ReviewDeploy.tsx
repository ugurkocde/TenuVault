import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, uiText, useUiText } from "@desktop/lib/i18n"
import { SettingName, SettingValue } from "~/components/settings/setting-display"
import { useQueries } from "@tanstack/react-query"
import { groupAccessMissing } from "../GroupAccess"
import { RestoreAccess, RestoreTargetAccess, useRestoreAccess } from "../RestoreAccess"
import { servicesStatusOptions } from "../../features/notifications/optional-permissions"
import { useCallback, useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { AlertTriangle, CheckCircle2, Rocket, RotateCcw, XCircle } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { settingsHref } from "../../lib/settings-section"
import { cn } from "~/lib/utils"
import { queryClient } from "~/lib/query-client"
import { assignsAnything, specGroupIds } from "../../../shared/oib/assignments"
import { OIB_BACKUP_REUSE_MINUTES, OIB_PLATFORMS, type ExistingPolicyAction, type OibBackupOptions, type OibMergeReview, type OibUpdateReview, type OibSettingChoice, type OibRecentBackup, type OibRun } from "../../../shared/oib/types"
import { ExistingPolicyActionSelect } from "./ExistingPolicyActionSelect"
import { AssignmentEditor, assignmentReady, assignmentSummary, assignmentTargets, newAssignment, specFor, type AssignmentData } from "./AssignmentEditor"
import { PlanBadge } from "../UpgradeNote"
import { button, errorText, listJoin, minutesAgo, oibRequest, primary, Toggle, useOibTenant, versionsLabel, type OibTenant } from "./common"
import { batchFolders, deployItem, deployToTenant, type BackupRequest, type BatchOutcome, type DeployBatch } from "./deploy-sequence"
import { ActionBar, useFocusOnChange } from "./FlowShell"
import { approvalText, JustificationField, useMultiAdminApprovalIn } from "./approvals"
import { clearJob, jobProgress, startJob, useBlockingJob, useJobFinished, useOibJob, type OibFlow, type OibJob } from "./jobs"

export interface DeployOutcome extends BatchOutcome {
  tenantId: string
  tenantName: string
}
export type DeployJob = OibJob<DeployOutcome[]>

export interface NextAction {
  label: string
  onClick: () => void
  primary?: boolean
}

export function runSummary(run: OibRun): string {
  const parts = [
    run.created.length && uiText("common.countCreated", { count: run.created.length }),
    run.updated.length && uiText("common.countUpdated", { count: run.updated.length }),
    run.reassigned?.filter(r => !r.pending).length && uiText("oib.countReassigned", { count: run.reassigned.filter(r => !r.pending).length }),
    run.reassigned?.filter(r => r.pending).length && uiText("oib.countWithAnUnknownOutcome", { count: run.reassigned.filter(r => r.pending).length }),
    run.skipped?.length && uiText("oib.countLeftUnchanged", { count: run.skipped.length }),
    run.failed.length && uiText("common.countFailed", { count: run.failed.length }),
    run.approvals?.length && uiText("oib.countWaitingForApproval", { count: run.approvals.length }),
  ].filter(Boolean)
  return parts.length ? parts.join(", ") : uiText("oib.nothingChanged")
}

/** Warnings of a result, appended to its line. */
export const warningText = (warnings?: string[]) => warnings ? `. ${warnings.map(warning => uiKnown(warning)).join(" ")}` : ""

/** The tenant's newest backup and whether it can stand in for a new one (complete, at most 24 hours old). */
export function useRecentBackup(tenant: OibTenant | null, folders: string[]) {
  const [state, setState] = useState<{ loading: boolean; recent: OibRecentBackup | null }>({ loading: true, recent: null })
  const key = folders.join("|")
  useEffect(() => {
    if (!tenant?.storageAccountName || !folders.length) { setState({ loading: false, recent: null }); return }
    let live = true
    setState({ loading: true, recent: null })
    oibRequest<OibBackupOptions>({ action: "oib-backup-options", tenantId: tenant.tenantId, appId: tenant.appId, storageAccountName: tenant.storageAccountName, folders })
      .then(r => live && setState({ loading: false, recent: r.recent }), () => live && setState({ loading: false, recent: null }))
    return () => { live = false }
  }, [tenant?.tenantId, tenant?.storageAccountName, key])
  const usable = !!state.recent && state.recent.complete && state.recent.ageMinutes <= OIB_BACKUP_REUSE_MINUTES
  const reason = state.recent && !usable ? state.recent.ageMinutes > OIB_BACKUP_REUSE_MINUTES ? uiText("oib.itIsOlderThan24") : uiKnown(state.recent.reason) ?? (state.recent.missing.length ? uiText("oib.itDoesNotCoverPolicy", { policyTypes: listJoin(state.recent.missing.map(type => uiKnown(type))) }) : uiText("oib.itDidNotCompleteWithout")) : ""
  return { ...state, usable, reason }
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_1fr]"><dt className="text-gray-500">{label}</dt><dd className="min-w-0 text-gray-900">{children}</dd></div>
}

function Names({ summary, names }: { summary: string; names: string[] }) {
  const ui = useUiText()
  return <details className="group"><summary className="cursor-pointer select-none">{summary}<span className="ml-2 text-xs text-blue-700 group-open:hidden">{ui("oib.show")}</span><span className="ml-2 hidden text-xs text-blue-700 group-open:inline">{ui("oib.hide")}</span></summary>
    <ul className="mt-2 max-h-56 list-disc space-y-0.5 overflow-auto pl-5 text-xs text-gray-700">{names.map((name, i) => <li key={i}>{name}</li>)}</ul>
  </details>
}

const undoText = (kind: "deploy" | "fix") => kind === "fix" ? uiText("oib.undoPutsBackThePreviousVersion") : uiText("oib.undoDeletesThePoliciesThis")
// Without a backup the saved previous versions are the only copy, and they live on this device.
const skipText = (kind: "deploy" | "fix") => `${undoText(kind)} ${uiText("oib.thoseSavedVersionsAreKept")}`

/** What the latest deployment of a tenant, kind and flow was started with: lets a failed backup be retried and a returning flow know its platforms. */
interface Attempt { batches: DeployBatch[]; choice: BackupRequest["mode"]; assignment: AssignmentData; extraAssignments: Record<string, AssignmentData>; alsoDeploy: string[]; existingPolicyAction: ExistingPolicyAction }
const attempts = new Map<string, Attempt>()
const attemptKey = (tenantId: string, kind: "deploy" | "fix", flow: OibFlow) => `${tenantId}\n${kind}\n${flow}`

/** The batches the tenant's latest deployment (or fix) of the flow was started with; empty when none was started in this session. */
export const startedBatches = (tenantId: string, kind: "deploy" | "fix", flow: OibFlow): DeployBatch[] => attempts.get(attemptKey(tenantId, kind, flow))?.batches ?? []

/**
 * Review, confirm, progress and result of a deployment (or of a drift fix, kind "fix") for the
 * selected tenant. The work runs in the job store, so it survives leaving the page; while a job of
 * this kind and flow exists for the tenant, its progress or result is shown instead of the review.
 * Renders its own ActionBar; place it as the content of a FlowShell step.
 */
export function ReviewDeploy({ batches: given, flow, kind = "deploy", onBack, backLabel, next, onFinished, notes, keepMine = false }: {
  batches: DeployBatch[]
  flow: OibFlow
  kind?: "deploy" | "fix"
  /** Back from the review, to the selection. */
  onBack?: () => void
  backLabel?: string
  /** Actions on the result screen; the job is cleared after one runs. */
  next: (job: DeployJob) => NextAction[]
  /** Called when the job finishes while this is mounted, for example to refresh the comparison. */
  onFinished?: (job: DeployJob) => void
  /** Extra warnings for the review and confirmation, for example about copies left alongside. */
  notes?: ReactNode
  keepMine?: boolean
}) {
  const ui = useUiText()
  const { tenant, can, plan } = useOibTenant()
  const tenants = useTenants()
  const job = useOibJob<DeployOutcome[]>(tenant?.tenantId, { kind, flow })
  const blocking = useBlockingJob(tenant?.tenantId, kind)
  const [existingPolicyAction, setExistingPolicyAction] = useState<ExistingPolicyAction>("new-unassigned")
  const [phase, setPhase] = useState<"review" | "confirm">("review")
  const [assignment, setAssignment] = useState<AssignmentData>(() => newAssignment())
  // Groups exist per tenant, so each tenant of Also deploy to gets its own choices.
  const [extraAssignments, setExtraAssignments] = useState<Record<string, AssignmentData>>({})
  const [alsoDeploy, setAlsoDeploy] = useState<string[]>([])
  // Other tenants of Also deploy to that still lack restore access or are still being checked.
  const [blockedExtras, setBlockedExtras] = useState<Record<string, boolean>>({})
  const reportExtraBlocked = useCallback((tenantId: string) => (blocked: boolean) =>
    setBlockedExtras(prev => (prev[tenantId] ?? false) === blocked ? prev : { ...prev, [tenantId]: blocked }), [])
  const [choice, setChoice] = useState<BackupRequest["mode"] | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [error, setError] = useState("")
  // Try again after a failed backup: the batches of that attempt, since the flow may have cleared or lost its selection.
  const [retry, setRetry] = useState<DeployBatch[] | null>(null)
  const batches = retry ?? given
  const folders = batchFolders(batches)
  const backup = useRecentBackup(tenant, folders)
  const view = job ? job.finishedAt ? "result" : "running" : phase
  const headingRef = useFocusOnChange<HTMLHeadingElement>(view)
  useJobFinished(job, onFinished)
  // A deployment writes policies like a restore, so missing restore access is added here, as at the first restore.
  const credentials = tenant ? { tenantId: tenant.tenantId, appId: tenant.appId } : undefined
  const access = useRestoreAccess(credentials, !job && folders.length > 0)
  const denied = useTenantAccess(tenant?.tenantId).reason("restore", ["intune"])
  const accessIssues = access.issuesFor(folders)
  const accessPending = folders.length > 0 && access.checking
  const [justification, setJustification] = useState("")

  const items = batches.flatMap(b => b.items)
  const creates = items.filter(i => i.mode === "create"), updates = items.filter(i => i.mode === "update")
  const createUnassigned = updates.length > 0 && existingPolicyAction === "new-unassigned"
  const updateSummary = createUnassigned ? ui("oib.countUnassignedCopies", { count: updates.length }) : ui("oib.countUpdatesInPlace", { count: updates.length })
  const undoDescription = createUnassigned ? ui("oib.undoDeletesThePoliciesCreated") : undoText(kind)
  const storage = !!tenant?.storageAccountName
  const bulk = can("bulkActions")
  // Updates point at policies of this tenant, so only new policies can go to other tenants.
  const others = kind === "fix" || updates.length ? [] : tenants.filter(t => t.credentials?.tenantId && t.credentials.appId && t.credentials.tenantId !== tenant?.tenantId)
  const extras: OibTenant[] = bulk ? others.filter(t => alsoDeploy.includes(t.credentials!.tenantId)).map(t => ({ tenantId: t.credentials!.tenantId, appId: t.credentials!.appId, name: t.name, storageAccountName: t.resources?.storageAccountName })) : []
  const extrasBlocked = extras.some(t => blockedExtras[t.tenantId])
  // Multi Admin Approval: protected changes go to Intune with this justification, in every tenant the run writes to.
  const approval = useMultiAdminApprovalIn(tenant ? [tenant.tenantId, ...extras.map(t => t.tenantId)] : [], !job)
  const targets = assignmentTargets(batches.flatMap(b => b.items.filter(i => i.mode === "create").map(i => ({ platform: b.platform, folder: i.folder, scope: i.scope }))))
  const extraAssignment = (tenantId: string) => extraAssignments[tenantId] ?? newAssignment()
  const updateExtra = (tenantId: string) => (change: (data: AssignmentData) => AssignmentData) => setExtraAssignments(current => ({ ...current, [tenantId]: change(current[tenantId] ?? newAssignment()) }))
  const assigning = kind === "deploy" && creates.length > 0
  const permissionStatuses = useQueries({ queries: [tenant, ...extras].map(target => servicesStatusOptions(assigning ? target : null)) })
  const reviewBatches = batches.filter(batch => batch.items.some(item => item.mode === "update"))
  const reviews = useQueries({ queries: reviewBatches.map(batch => {
    const items = batch.items.filter(item => item.mode === "update").map(({ source, mode, targetId }) => ({ source, mode, targetId }))
    return {
      queryKey: ["oib-review-update", tenant?.tenantId, batch.platform, batch.commit, batch.tag, kind, existingPolicyAction, items],
      queryFn: () => oibRequest<OibUpdateReview>({ action: "oib-review-update", tenantId: tenant!.tenantId,
        appId: tenant!.appId, platform: batch.platform, commit: batch.commit, tag: batch.tag, kind, existingPolicyAction, items }),
      enabled: !!tenant && (kind === "deploy" || createUnassigned) && !job,
      retry: false,
      refetchOnWindowFocus: false,
    }
  }) })
  const mergeReviews = kind === "deploy" ? reviewBatches.flatMap((batch, index) =>
    (reviews[index]?.data?.reviews ?? []).map(review => ({ ...review, platform: batch.platform }))) : []
  const [choices, setChoices] = useState<Record<string, Record<string, OibSettingChoice>>>({})
  const choiceKey = (review: OibMergeReview) => `${review.source}:${review.fingerprint}`
  const choicesFor = (review: OibMergeReview) => ({
    ...Object.fromEntries(keepMine ? review.conflicts.map(conflict => [conflict.key, "local" as const]) : []),
    ...choices[choiceKey(review)],
  })
  const skippedCopies = reviews.flatMap(review => review.data?.skipped ?? [])
  const checking = reviews.some(review => review.isFetching)
  const reviewError = reviews.find(review => review.error)?.error
  const mergeReady = (!createUnassigned && kind === "fix") || (!checking && !reviewError &&
    (kind === "fix" || (mergeReviews.length + skippedCopies.length === updates.length && mergeReviews.every(review => !review.blockers.length))))
  if (!tenant) return null
  // A successful group lookup is stronger evidence than the optional permission status.
  const accessMissing = (data: AssignmentData, index: number) => data.readable !== true &&
    groupAccessMissing(data.readable, permissionStatuses[index]?.data?.optional?.find(entry => entry.id === "groupRead")?.granted)
  const primaryMissing = accessMissing(assignment, 0)
  const extraMissing = new Map(extras.map((target, index) => [target.tenantId, accessMissing(extraAssignment(target.tenantId), index + 1)]))
  const assignmentsReady = !assigning || (assignmentReady(assignment, targets) &&
    extras.every(t => assignmentReady(extraAssignment(t.tenantId), targets)))
  const hasGroups = (data: AssignmentData) => assignsAnything(specFor(data, targets))
  const groupCheckNotice = ui("oib.deploymentRequiresTenuvaultToVerify")
  const specOf = (target: OibTenant, index: number, batch: DeployBatch) => {
    // Keep the requested groups even after a refused lookup. The main process checks them before writing.
    if (!assigning) return undefined
    const data = index === 0 ? assignment : extraAssignment(target.tenantId)
    const spec = specFor(data, assignmentTargets(batch.items.filter(i => i.mode === "create").map(i => ({ platform: batch.platform, folder: i.folder, scope: i.scope }))))
    return specGroupIds(spec).length || spec.allDevices || spec.allUsers || Object.values(spec.filters).some(Boolean) ? spec : undefined
  }
  const fallback: BackupRequest["mode"] = !storage ? "none" : backup.usable ? "reuse" : "new"
  const mode = !storage ? "none" : choice === "reuse" && !backup.usable ? fallback : choice ?? fallback
  const request: BackupRequest = mode === "reuse" ? { mode, folder: backup.recent!.folder } : { mode }
  const backupLabel = mode === "reuse" ? ui("oib.useTheBackupFromAge", { age: minutesAgo(backup.recent!.ageMinutes) }) : mode === "new" ? ui("oib.backUpTheAffectedPolicy") : ui("oib.noBackup")
  const updateNames = updates.map(u => !createUnassigned && u.targetName && u.targetName !== u.name ? ui("oib.currentPolicyUpdatingToNew", { currentPolicy: u.targetName, newPolicy: u.name ?? u.source }) : u.name ?? u.source)

  function deploy() {
    setError("")
    const targets = [tenant!, ...extras]
    const reviewedBatches = batches.map(batch => ({ ...batch, items: batch.items.map(item => {
      const review = mergeReviews.find(review => review.platform === batch.platform && review.source === item.source)
      return review ? { ...item, mergeReview: { fingerprint: review.fingerprint, choices: choicesFor(review) } } : item
    }) }))
    try {
      void startJob<DeployOutcome[]>({ tenantId: tenant!.tenantId, tenantName: tenant!.name, kind, flow, label: kind === "fix" ? ui("oib.fixingDriftInTenantName", { tenantName: tenant!.name }) : targets.length > 1 ? ui("oib.deployingToCountTenants", { count: targets.length }) : ui("oib.deployingToTenant", { tenant: tenant!.name }) }, async context => {
        const outcomes: DeployOutcome[] = []
        for (const [index, target] of targets.entries()) {
          context.poll(target.tenantId)
          const live: DeployOutcome[] = []
          // The recent backup belongs to the first tenant; other tenants back up their own affected folders.
          const results = await deployToTenant(reviewedBatches, { backup: index === 0 || request.mode === "none" ? request : { mode: "new" }, storage: !!target.storageAccountName }, async (batch, backupRequest) => {
            context.update({ detail: targets.length > 1 || batches.length > 1 ? `${target.name}, ${OIB_PLATFORMS[batch.platform].label}` : undefined })
            const spec = specOf(target, index, batch)
            const run = await oibRequest<OibRun>({ action: kind === "fix" ? "oib-fix" : "oib-deploy", tenantId: target.tenantId, appId: target.appId, storageAccountName: target.storageAccountName,
              ...(justification.trim() ? { justification: justification.trim() } : {}), platform: batch.platform, commit: batch.commit, ...(batch.tag ? { tag: batch.tag } : {}), items: batch.items.map(deployItem), backup: backupRequest, existingPolicyAction,
              ...(spec && batch.items.some(i => i.mode === "create") ? { assignments: spec } : {}), ...(index > 0 ? { bulk: true } : {}) })
            live.push({ tenantId: target.tenantId, tenantName: target.name, platform: batch.platform, run, backup: backupRequest })
            context.setResult([...outcomes, ...live])
            return run
          })
          if (live.some(outcome => outcome.run?.created.length || outcome.run?.updated.length)) {
            void queryClient.invalidateQueries({ queryKey: ["baseline-upgrades", target.tenantId] })
            void queryClient.invalidateQueries({ queryKey: ["customizations", target.tenantId] })
          }
          outcomes.push(...results.map(r => ({ ...r, tenantId: target.tenantId, tenantName: target.name })))
          context.setResult([...outcomes])
        }
        return outcomes
      })
      attempts.set(attemptKey(tenant!.tenantId, kind, flow), { batches: reviewedBatches, choice: mode, assignment, extraAssignments, alsoDeploy, existingPolicyAction })
      setPhase("review"); setAcknowledged(false); setRetry(null)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const outcomes = job?.result ?? []
  const notDeployed = outcomes.filter(o => !o.run)
  const nothingDeployed = outcomes.length > 0 && notDeployed.length === outcomes.length
  // A backup that failed (or could not be used) stops a tenant's run before any policy changes.
  const backupFailed = view === "result" && !job!.error && notDeployed.some(o => o.backupFailed)
  const heading = view === "running" ? job!.label
    : view === "result" ? backupFailed ? nothingDeployed ? ui("oib.theBackupFailedBeforeAny") : ui("oib.somePlatformsWereNotDeployed")
      : job!.error ? kind === "fix" ? ui("oib.driftFixStopped") : ui("oib.deploymentStopped")
      : job!.result?.some(o => o.error || o.run?.failed.length) ? kind === "fix" ? ui("oib.driftFixFinishedWithProblems") : ui("oib.deploymentFinishedWithProblems")
      : kind === "fix" ? ui("oib.driftFixFinished") : ui("oib.deploymentFinished")
    : view === "confirm" ? kind === "fix" ? ui("oib.confirmTheDriftFix") : ui("oib.confirmTheDeployment")
    : kind === "fix" ? ui("oib.reviewTheDriftFix") : ui("oib.reviewTheDeployment")
  const title = <h3 ref={headingRef} tabIndex={-1} className="scroll-mt-6 text-lg font-medium text-gray-900 outline-none text-balance tracking-tight leading-tight">{heading}</h3>

  if (view === "running" || view === "result") {
    // Try again repeats what was not deployed with the same backup choice: all of it, or this tenant's skipped platforms.
    const attempt = backupFailed ? attempts.get(attemptKey(tenant.tenantId, kind, flow)) : undefined
    const skipped = notDeployed.filter(o => o.tenantId === tenant.tenantId).map(o => o.platform)
    const again = attempt ? nothingDeployed ? attempt.batches : attempt.batches.filter(b => skipped.includes(b.platform)) : []
    const retryWith = (to: "review" | "confirm") => () => {
      setRetry(again); setExistingPolicyAction(attempt!.existingPolicyAction); setChoice(attempt!.choice); setAssignment(attempt!.assignment); setExtraAssignments(attempt!.extraAssignments); setAlsoDeploy(nothingDeployed ? attempt!.alsoDeploy : []); setAcknowledged(false); setPhase(to)
    }
    const actions: NextAction[] = view !== "result" ? [] : again.length
      ? [{ label: ui("common.tryAgain"), onClick: retryWith("confirm"), primary: true }, { label: ui("oib.chooseADifferentBackupOption"), onClick: retryWith("review") }, ...next(job!).filter(a => !a.primary)]
      : next(job!)
    return <div>
      {title}
      {view === "running" && <p className="mt-2 text-sm text-gray-600 text-pretty">{kind === "fix" ? ui("oib.youCanLeaveThisPageTheDrift") : ui("oib.youCanLeaveThisPageThe")}</p>}
      {backupFailed && <p className="mt-2 text-sm text-gray-700 text-pretty">{nothingDeployed ? ui("oib.nothingInTheTenantWas") : ui("oib.thePlatformsBelowThatWere")} {again.length ? ui("oib.theReasonIsShownBelowFix") : ui("oib.theReasonIsShownBelow")}</p>}
      <DeployResult outcomes={outcomes} kind={kind} />
      {view === "running" && !outcomes.length && kind !== "fix" && <p className="mt-4 text-sm text-gray-500 text-pretty">{ui("oib.resultsAppearHereAsEach")}</p>}
      <ActionBar status={jobProgress(job)} error={job!.error} summary={view === "result" ? resultSummary(outcomes) : undefined}>
        {actions.map(action => <button key={action.label} type="button" className={action.primary ? primary : button} onClick={() => { action.onClick(); clearJob(job!.id) }}>{action.label}</button>)}
      </ActionBar>
    </div>
  }

  if (view === "confirm") {
    // Where the new policies go, per tenant: groups by scope, or unassigned.
    const assignedIn = (name: string, data: AssignmentData, missing: boolean) => hasGroups(data)
      ? `${ui("oib.inNameAssignments", { name, assignments: assignmentSummary(data, targets).join("; ") })}${missing ? ` ${groupCheckNotice}` : ""}`
      : ui("oib.inNameTheyStayUnassigned", { name })
    const sentences = [
      kind === "fix" && !createUnassigned ? ui("oib.resetPoliciesInTenantUsing", { tenant: tenant.name, versions: versionsLabel(batches) })
        : extras.length ? ui("oib.deployToTenantAndCount", { tenant: tenant.name, count: extras.length, others: listJoin(extras.map(t => t.name)), versions: versionsLabel(batches) })
        : ui("oib.deployToTenantUsingOpenintunebaseline", { tenant: tenant.name, versions: versionsLabel(batches) }),
      creates.length ? [
        extras.length ? ui("oib.createCountPoliciesInEach", { count: creates.length }) : ui("oib.createCountPolicies", { count: creates.length }),
        assignedIn(tenant.name, assignment, primaryMissing), ...extras.map(t => assignedIn(t.name, extraAssignment(t.tenantId), !!extraMissing.get(t.tenantId))),
      ].join(" ") : "",
      updates.length && (createUnassigned
        ? ui("oib.createCountUnassignedCopiesWith", { count: updates.length })
        : kind === "fix" ? ui("oib.applyTheOibSettingsTo")
        : ui("oib.applyTheReviewedUpdateTo", { count: updates.length })),
      mode === "reuse" ? ui("oib.noNewBackupTheComplete", { age: minutesAgo(backup.recent!.ageMinutes), folder: backup.recent!.folder })
        : mode === "none" ? `${ui("oib.noBackupIsTaken")} ${undoDescription}`
        : kind === "fix" ? ui("oib.firstBackUpThePolicyTypesThisDrift")
        : extras.length ? ui("oib.firstBackUpThePolicyTypes")
        : ui("oib.firstBackUpThePolicyTypesThis"),
    ].filter(Boolean)
    return <div>
      {title}
      <ul className="mt-4 space-y-2 rounded-2xl bg-gray-50 p-5 text-sm text-gray-800">{sentences.map(s => <li key={s}>{s}</li>)}</ul>
      {notes && <div className="mt-4">{notes}</div>}
      {approval && <div className="mt-5"><JustificationField value={justification} onChange={setJustification} /></div>}
      {updates.length > 0 && <div className="mt-5"><Toggle checked={acknowledged} onChange={setAcknowledged} label={createUnassigned ? ui("oib.createUnassignedPoliciesWithThe") : kind === "fix" ? ui("oib.resetTheSelectedSettingsTo") : ui("oib.applyTheReviewedSettingsTo")}>
        {!createUnassigned && (kind === "fix"
          ? ui("oib.affectedAcceptancesAreRetiredAfter")
          : mergeReviews.some(review => review.removed.length > 0) && ui("oib.acceptedCustomizationsListedAsNo"))}
      </Toggle></div>}
      <ActionBar summary={blocking ? ui("oib.jobIsStillRunningWait", { job: blocking.label }) : undefined} error={error} back={{ label: ui("oib.backToTheReview"), onClick: () => setPhase("review") }}>
        <button type="button" className={primary} title={denied} disabled={!!denied || !!blocking || !mergeReady || !assignmentsReady || accessIssues.length > 0 || accessPending || extrasBlocked || (updates.length > 0 && !acknowledged) || (approval && !justification.trim())} onClick={deploy}>
          {kind === "fix" ? <RotateCcw className="h-4 w-4" aria-hidden="true" /> : <Rocket className="h-4 w-4" aria-hidden="true" />}
          {mode === "new"
            ? createUnassigned ? ui("oib.backUpAndCreateUnassigned") : kind === "fix" ? ui("oib.backUpAndReset") : extras.length ? ui("oib.backUpAndDeployTo", { count: extras.length + 1 }) : ui("oib.backUpAndDeploy")
            : createUnassigned ? ui("oib.createUnassigned") : kind === "fix" ? ui("oib.resetThePolicy") : extras.length ? ui("oib.deployToCountTenants", { count: extras.length + 1 }) : ui("common.deploy")}
        </button>
      </ActionBar>
    </div>
  }

  return <div>
    {title}
    <dl className="mt-4 divide-y divide-gray-100 rounded-2xl bg-gray-50 text-sm">
      <Row label={ui("common.tenant")}>{extras.length > 0 ? <UiText id="oib.tenantThenOthers" values={{ tenant: tenant.name, others: listJoin(extras.map(t => t.name)) }} components={{ span: <span className="text-gray-600" /> }} /> : tenant.name}</Row>
      <Row label={ui("common.version")}>{versionsLabel(batches)}</Row>
      {creates.length > 0 && <Row label={ui("oib.newPolicies")}><Names summary={ui("oib.countPoliciesAreCreated", { count: creates.length })} names={creates.map(c => c.name ?? c.source)} /></Row>}
      {updates.length > 0 && <Row label={createUnassigned ? ui("oib.unassignedCopies") : ui("oib.updatedInPlace")}><Names summary={updateSummary} names={updateNames} /></Row>}
      <Row label={ui("common.backup")}>{backup.loading ? ui("oib.checkingTheLatestBackup") : backupLabel}</Row>
    </dl>
    {updates.length > 0 && <div className="mt-4"><ExistingPolicyActionSelect value={existingPolicyAction} onChange={setExistingPolicyAction} feature={kind === "fix" ? "driftRevert" : "replaceRestore"} plan={plan} /></div>}
    {checking && <p role="status" className="mt-4 text-sm text-gray-600 text-pretty">{kind === "fix" ? ui("oib.checkingForExistingCopies") : ui("oib.comparingCustomizationsWithTheNew")}</p>}
    {reviewError && <p role="alert" className="mt-4 text-sm text-red-800 text-pretty">{errorText(reviewError)} <button type="button" className="underline" onClick={() => { for (const review of reviews) if (review.isError) void review.refetch() }}>{ui("common.retry")}</button></p>}
    {skippedCopies.map(copy => <p key={copy.source} role="status" className="mt-2 text-sm text-amber-900 text-pretty">{uiKnown(copy.reason)}</p>)}
    {kind === "deploy" && updates.length > 0 && <section className="mt-4 space-y-3" aria-label={ui("oib.reviewCustomizations")}>
      {mergeReviews.map(review => {
        const key = choiceKey(review)
        const selected = choicesFor(review)
        const adjustment = review.conflicts.reduce((total, conflict) => selected[conflict.key] && selected[conflict.key] !== conflict.defaultChoice ? total + (selected[conflict.key] === "local" ? 1 : -1) : total, 0)
        return <details key={key} className="rounded-2xl bg-gray-50 p-4 text-sm" open={review.conflicts.length > 0 || review.removed.length > 0 || review.warnings.length > 0 || review.blockers.length > 0}>
          <summary className="cursor-pointer font-medium">{review.name}<span className="ml-2 font-normal text-gray-600">{ui("oib.keptCustomizationsKeptUpdatedUpdated", { kept: review.kept + adjustment, updated: review.updated - adjustment, undecided: review.conflicts.length })}</span></summary>
          {!review.baseKnown && !review.warnings.length && <p className="mt-2 text-gray-600 text-pretty">{ui("oib.theInstalledReleaseCouldNot")}{" "}{keepMine ? ui("oib.differencesDefaultToKeepMine") : ui("oib.acceptedCustomizationsDefaultToKeep")}</p>}
          {review.blockers.map(blocker => <p role="alert" key={blocker} className="mt-2 text-red-800 text-pretty">{uiKnown(blocker)}</p>)}
          {review.warnings.map(warning => <p key={warning} className="mt-2 text-amber-900 text-pretty">{uiKnown(warning)}</p>)}
          {review.removed.length > 0 && <p className="mt-2 text-amber-900 text-pretty">{ui("oib.noLongerInTheBaseline")}{!createUnassigned && <> {ui("oib.acceptancesAreRetiredAfterA")}</>}</p>}
          {review.removed.length > 0 && <ul className="list-disc pl-5">{review.removed.map(setting => <li key={setting.key}><SettingName settingKey={setting.key} label={setting.label} names={review.settingNames} /></li>)}</ul>}
          {review.conflicts.map(conflict => <div key={conflict.key} className="mt-2 grid gap-2 rounded-xl bg-white p-3 sm:grid-cols-[1fr_auto]">
            <div className="min-w-0">
              <SettingName settingKey={conflict.key} label={conflict.label} names={review.settingNames} technical={[conflict.mine, conflict.upstream].filter(value => value != null).join("\n")} />
              <p className="text-xs text-gray-600 text-pretty">{uiKnown(conflict.note)}</p>
              <p className="break-all text-xs text-gray-700 text-pretty"><UiText id="oib.mineMineNewNew" values={{
                mine: <SettingValue value={conflict.mine} settingKey={conflict.key} names={review.settingNames} serialized />,
                new: <SettingValue value={conflict.upstream} settingKey={conflict.key} names={review.settingNames} serialized />,
              }} /></p>
            </div>
            <select className="self-start rounded border bg-white p-2" aria-label={ui("oib.choiceForConflictLabel", { conflictLabel: conflict.label })}
              value={selected[conflict.key] ?? conflict.defaultChoice}
              onChange={event => {
                const value = event.target.value as OibSettingChoice
                setChoices(current => ({ ...current, [key]: { ...current[key], [conflict.key]: value } }))
              }}>
              <option value="local">{ui("common.keepMine")}</option><option value="upstream">{ui("common.takeNew")}</option>
            </select>
          </div>)}
        </details>
      })}
    </section>}
    {notes && <div className="mt-4">{notes}</div>}
    {denied && <p role="status">{denied}</p>}
    {credentials && accessIssues.length > 0 && <div className="mt-4"><RestoreAccess credentials={credentials} issues={accessIssues} checking={access.checking} error={access.error} onCheck={() => access.refresh(true)} /></div>}
    <div className="mt-5 space-y-5">
      <BackupChoice storage={storage} backup={backup} mode={mode} onChoose={setChoice} kind={kind} skip={createUnassigned ? undoDescription : skipText(kind)} />
      {assigning && <section className="rounded-2xl border border-gray-200 p-4" aria-labelledby="oib-assignments-heading">
        <h4 id="oib-assignments-heading" className="text-sm font-medium text-gray-800 text-balance">{extras.length ? ui("oib.assignmentsForNewPoliciesIn", { tenant: tenant.name }) : ui("oib.assignmentsForNewPolicies")}</h4>
        <p className="mb-4 mt-1 text-xs leading-5 text-gray-500 text-pretty">{ui("oib.openintunebaselineMarksEachPolicyAs")}</p>
        <AssignmentEditor state={{ tenant, data: assignment, update: setAssignment }} targets={targets} accessMissing={primaryMissing} accessContext={hasGroups(assignment) ? groupCheckNotice : ui("oib.youCanStillDeployThe")} />
      </section>}
      {kind === "deploy" && !updates.length && <div className={cn("rounded-2xl border border-gray-200 p-4", !bulk && "opacity-60")}>
        <p className="flex items-center gap-2 text-sm font-medium text-gray-800 text-pretty">{ui("oib.alsoDeployTo")}{plan && !bulk && <PlanBadge feature="bulkActions" />}</p>
        <p className="mt-1 text-xs leading-5 text-gray-500 text-pretty">{ui("oib.createTheSamePoliciesIn", { tenantName: tenant.name })}{mode !== "none" && <> {ui("oib.eachTenantBacksUpIts")}</>}</p>
        {bulk && (others.length
          ? <div className="mt-3 max-h-48 space-y-2 overflow-auto" role="group" aria-label={ui("oib.alsoDeployTo")}>{others.map(t => <label key={t.id} className="flex items-center gap-3 text-sm text-gray-800">
            <input type="checkbox" checked={alsoDeploy.includes(t.credentials!.tenantId)} onChange={e => { const id = t.credentials!.tenantId; setAlsoDeploy(current => e.target.checked ? [...current, id] : current.filter(value => value !== id)) }} className="h-4 min-h-0 w-4 shrink-0" />
            <span>{t.name}{mode !== "none" && !t.resources?.storageAccountName && <span className="ml-2 text-xs text-amber-800">{ui("oib.noBackupStorageSkippedUnless")}</span>}</span>
          </label>)}</div>
          : <p className="mt-3 text-xs text-gray-500 text-pretty">{ui("oib.connectAnotherTenantToDeploy")}</p>)}
        {extras.map(t => {
          const data = extraAssignment(t.tenantId)
          const missing = !!extraMissing.get(t.tenantId)
          const assigned = hasGroups(data)
          return <details key={t.tenantId} className="group mt-4 rounded-2xl bg-gray-50 p-4" open={missing || !assignmentReady(data, targets) || undefined}
            onToggle={event => { if (missing && !event.currentTarget.open) event.currentTarget.open = true }}>
            <summary className="cursor-pointer select-none text-sm font-medium text-gray-800">{ui("oib.assignmentsInTenant", { tenant: t.name })}<span className="ml-2 text-xs font-normal text-gray-500">{missing && assigned ? ui("oib.groupVerificationRequired") : assigned ? assignmentSummary(data, targets).join("; ") : ui("common.unassignedInline")}</span></summary>
            <div className="mt-4"><AssignmentEditor state={{ tenant: t, data, update: updateExtra(t.tenantId) }} targets={targets} accessMissing={missing} accessContext={assigned ? groupCheckNotice : ui("oib.newPoliciesInTenantWill", { tenant: t.name })} /></div>
          </details>
        })}
        {extras.map(t => <div key={`access-${t.tenantId}`} className="mt-4"><RestoreTargetAccess credentials={{ tenantId: t.tenantId, appId: t.appId }} folders={folders} name={t.name} onBlockedChange={reportExtraBlocked(t.tenantId)} /></div>)}
      </div>}
    </div>
    <ActionBar summary={accessIssues.length || extrasBlocked ? ui("oib.addRestoreAccessFirst") : [creates.length && ui("common.countNewPolicies", { count: creates.length }), updates.length && updateSummary].filter(Boolean).join(", ")} status={backup.loading ? ui("oib.checkingTheLatestBackup") : null} error={error}
      back={onBack ? { label: backLabel ?? ui("oib.changeSelection"), onClick: () => { setRetry(null); onBack() } } : undefined}>
      <button type="button" className={primary} disabled={!!denied || !items.length || !mergeReady || !assignmentsReady || backup.loading || accessIssues.length > 0 || accessPending || extrasBlocked} onClick={() => {
        setAcknowledged(false); setPhase("confirm")
        // The justification goes to Intune, so it stays English.
        const n = updates.length, updated = createUnassigned ? `${n} unassigned ${n === 1 ? "copy" : "copies"}` : `${n} ${n === 1 ? "update" : "updates"} in place`
        const changes = [creates.length && `${creates.length} new ${creates.length === 1 ? "policy" : "policies"}`, n && updated].filter(Boolean).join(", ")
        if (approval && !justification.trim()) setJustification(`OpenIntuneBaseline ${versionsLabel(batches, "en-GB")}: ${changes}`.slice(0, 700)) // i18n-ignore: justification sent to Intune
      }}>{ui("common.continue")}</button>
    </ActionBar>
  </div>
}

/** Back up now, reuse the latest complete backup, or skip; for any OIB run that writes to the tenant. */
export function BackupChoice({ storage, backup, mode, onChoose, kind, skip }: { storage: boolean; backup: ReturnType<typeof useRecentBackup>; mode: BackupRequest["mode"]; onChoose: (mode: BackupRequest["mode"]) => void; kind: "deploy" | "fix" | "assign"; skip: string }) {
  const ui = useUiText()
  const completed = { completedAt: backup.recent ? new Date(backup.recent.completedAt).toLocaleString(uiLocale()) : "" }
  const option = (value: BackupRequest["mode"], label: string, description: ReactNode) => <label className={cn("flex cursor-pointer items-start gap-3 rounded-2xl border p-4 text-sm", mode === value ? "border-primary bg-blue-50/60" : "border-gray-200")}>
    <input type="radio" name="oib-backup" value={value} checked={mode === value} onChange={() => onChoose(value)} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
    <span><span className="font-medium text-gray-900">{label}</span><span className="mt-1 block text-xs leading-5 text-gray-600">{description}</span></span>
  </label>
  return <fieldset>
    <legend className="text-sm font-medium text-gray-800">{ui("common.backupBeforeChanges")}</legend>
    <div className="mt-2 grid gap-2" aria-busy={backup.loading}>
      {!storage ? <>
        {option("none", ui("common.skipTheBackup"), <><UiText id="oib.thisTenantHasNoBackupStorage" values={{ skip }} components={{ a: <Link to={settingsHref("signin")} className="text-blue-700 underline" /> }} /></>)}
      </> : <>
        {backup.usable && option("reuse", ui("oib.useTheBackupFromAge", { age: minutesAgo(backup.recent!.ageMinutes) }), kind === "assign" ? ui("oib.completedCompletedAtWithoutErrorsAndCovers", completed)
          : kind === "fix" ? ui("oib.completedCompletedAtWithoutErrorsAnd", completed)
          : ui("oib.completedCompletedAtWithoutErrors", completed))}
        {option("new", ui("oib.backUpTheAffectedPolicyTypes"), kind === "assign" ? ui("oib.backsUpOnlyThePolicyTypesThis")
          : kind === "fix" ? ui("oib.backsUpOnlyThePolicyTypes")
          : ui("oib.backsUpOnlyThePolicy"))}
        {option("none", ui("common.skipTheBackup"), skip)}
        {backup.reason && <p className="text-xs text-gray-500 text-pretty">{ui("oib.theLatestBackupAgeCannot", { age: minutesAgo(backup.recent!.ageMinutes), reason: backup.reason })}</p>}
      </>}
    </div>
  </fieldset>
}

const resultSummary = (outcomes: DeployOutcome[]) => {
  const runs = outcomes.flatMap(o => o.run ? [o.run] : [])
  const count = (pick: (run: OibRun) => number) => runs.reduce((n, run) => n + pick(run), 0)
  const errors = outcomes.filter(o => o.error).length
  const created = count(r => r.created.length), updated = count(r => r.updated.length), failed = count(r => r.failed.length), waiting = count(r => r.approvals?.length ?? 0)
  return [
    created && uiText("common.countCreated", { count: created }), updated && uiText("common.countUpdated", { count: updated }), failed && uiText("common.countFailed", { count: failed }),
    waiting && uiText("oib.countWaitingForApproval", { count: waiting }), errors && uiText("oib.countPlatformsNotDeployed", { count: errors }),
  ].filter(Boolean).join(", ") || uiText("oib.nothingChanged")
}

/** What the new policies of a run were assigned to, in a sentence. */
function createdAssignments(run: OibRun): string {
  if (!run.created.length) return ""
  if (run.pilotGroupId && !run.assignments) return ` ${uiText("oib.newPoliciesAreAssignedTo")}`
  const assigned = run.created.filter(c => c.assignment).length
  const unknown = run.created.filter(c => c.assignmentUnknown).length
  const unassigned = run.created.length - assigned - unknown
  return [
    assigned ? ` ${uiText("oib.countNewPoliciesWereAssigned", { count: assigned })}` : "",
    unknown ? ` ${uiText("oib.countNewPoliciesMayOr", { count: unknown })}` : "",
    unassigned ? ` ${uiText("oib.countNewPoliciesAreUnassigned", { count: unassigned })}` : "",
  ].join("")
}

function backupUsed(outcome: DeployOutcome, kind: "deploy" | "fix"): string {
  const run = outcome.run
  const mode = run?.backupMode ?? outcome.backup?.mode
  if (mode === "reuse") return uiText("oib.backupUsedBackupFolderTaken", { backupFolder: run?.backupFolder ?? (outcome.backup as { folder: string }).folder })
  if (mode === "new" && run?.backupFolder) return uiText("oib.backedUpFirstBackupFolder", { backupFolder: run.backupFolder })
  return `${uiText("oib.noBackupWasTaken")} ${kind === "fix" && run?.created.length ? uiText("oib.undoDeletesThePolicyCreated") : undoText(kind)}`
}

function createdText({ name, partial, unassignedCopyOf }: OibRun["created"][number]): string {
  if (!unassignedCopyOf) return partial ? uiText("oib.nameCreatedIncompleteKeptSo", { name }) : uiText("oib.nameCreated", { name })
  if (unassignedCopyOf === true) return partial ? uiText("oib.nameCreatedIncompleteKeptSoUndo", { name }) : uiText("oib.nameCreatedAsAnUnassigned", { name })
  const source = unassignedCopyOf.name
  return partial ? uiText("oib.nameCreatedIncompleteKeptSoUndoCan", { name, source }) : uiText("oib.nameCreatedAsAnUnassignedCopy", { name, source })
}

/** Per tenant and platform: what was created, updated, skipped or failed, and the backup used. */
export function DeployResult({ outcomes, kind = "deploy" }: { outcomes: DeployOutcome[]; kind?: "deploy" | "fix" }) {
  const ui = useUiText()
  return <div className="mt-4 space-y-3">{outcomes.map((outcome, index) => {
    const { run, error } = outcome
    const name = `${outcome.tenantName}, ${OIB_PLATFORMS[outcome.platform].label}`
    if (error || !run) return <div key={index} role="alert" className="flex items-start gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-800"><XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><p><strong className="font-medium">{name}:</strong> {uiKnown(error) ?? ui("oib.noResult")}</p></div>
    const list = [
      ...run.created.map(c => ({ text: `${createdText(c)}${c.assignmentUnknown ? `. ${ui("oib.itsAssignmentsMayOrMay")}` : ""}${warningText(c.warnings)}`, tone: c.assignmentUnknown ? "text-amber-900" : "" })),
      ...run.updated.map(u => ({ text: `${u.partial ? ui("oib.previousNamePartlyUpdatedTo", { previousName: u.previousName, name: u.name }) : ui("oib.previousNameUpdatedInPlace", { previousName: u.previousName, name: u.name })}${warningText(u.warnings)}`, tone: "" })),
      ...(run.skipped ?? []).map(s => ({ text: `${s.name}: ${uiKnown(s.reason)}`, tone: "text-gray-600" })),
      ...(run.approvals ?? []).map(a => ({ text: approvalText(a), tone: "text-amber-900" })),
      ...run.failed.map(f => ({ text: `${f.name}: ${uiKnown(f.error)}`, tone: "text-red-800" })),
    ]
    const attention = run.failed.length || run.approvals?.length
    return <div key={index} className={cn("rounded-2xl p-4 text-sm", attention ? "bg-amber-50 text-amber-950" : "bg-green-50 text-green-950")}>
      <p className="flex items-center gap-2 font-medium text-pretty">{attention ? <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />}{name}: {runSummary(run)}</p>
      <p className="mt-1 text-xs leading-5 opacity-90 text-pretty">{run.reference}. {backupUsed(outcome, kind)}{createdAssignments(run)}</p>
      {list.length > 0 && <ul className="mt-2 max-h-56 space-y-0.5 overflow-auto text-xs">{list.map((item, i) => <li key={i} className={item.tone}>{item.text}</li>)}</ul>}
    </div>
  })}</div>
}
