import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { RestoreAccess, useRestoreAccess } from "../../components/RestoreAccess"
import { TENANT_ADMIN, inTenant } from "../../../shared/intune/admin-links"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { useState, type ReactNode } from "react"
import { useTenantById } from "~/contexts/TenantContext"
import { AuditLogLink } from "./AuditLogLink"
import { CheckCircle2, ChevronDown, ChevronRight, Eye, History, RotateCcw, ShieldCheck, XCircle } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { assignmentText } from "../../lib/assignment-text"
import type { Item } from "../../../shared/intune/registry"
import { toast } from "../../lib/toast"
import { ConfirmWriteDialog } from "./ConfirmWriteDialog"
import { DiffList } from "./DiffList"
import { ACTION_LABELS, formatDate, REVIEWED_IN_FULL, RESULT_LABELS, RESULT_TONE, STATUS_TONE, statusLabel, type ChangeSet, type ChangeSetActions, type ChangeSetPreview, type RollbackPreview } from "./change-set"
import type { SettingNames } from "../../../shared/intune/drift"
import { omittedSettingValues } from "../../../shared/frameworks/cis-display"
import { changeSetTitle, copyMessage } from "../../../shared/sync-wording"

const STEPS = [uiSource("shared.reviewDiff"), uiSource("common.approve"), uiSource("shared.apply"), uiSource("common.results"), uiSource("shared.rollbackPreview")] as const

function stepOf(changeSet: ChangeSet, preview: ChangeSetPreview | null): number {
  if (["applied", "partial", "failed", "uncertain", "applying"].includes(changeSet.status)) return 3
  if (changeSet.status === "approved") return 2
  return preview ? 1 : 0
}

/**
 * The admin who created a change set, from its creation revision. Older revisions are dropped
 * once a record holds its revision limit, so when the first kept revision is not the creation the
 * attribution is left out rather than naming a later operator.
 */
export function changeSetCreator(changeSet: Pick<ChangeSet, "createdAt" | "history">): string | null {
  const first = changeSet.history?.[0]
  return first && first.at === changeSet.createdAt && first.actor ? first.actor : null
}

const inputClass = "h-9 w-full rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

/**
 * One change set, step by step: review the diff against the live tenant, approve (bound to
 * the content hash and the target state just read), apply behind an explicit confirmation,
 * read the per-operation results, and preview a rollback. Without `actions` it is read-only.
 * `embedded` leaves out the title and status a surrounding list row already shows; `intro`
 * explains what the change does before the operations; `settingNames` shows Settings Catalog
 * differences by display name; `sourceLabel` names the source version for people; `onApplied`
 * runs after an apply or retry wrote to the tenant; `decisionFields` false leaves out the reviewer
 * and decision note, for workflows that record neither; `backupSkipped` words the apply for a
 * change set whose stored choice is to apply without a backup.
 */
export function ChangeSetFlow({ changeSet, initialRollback, actions: supplied, tenantName, onChanged, rollbackHint, embedded = false, intro, settingNames, sourceLabel, onApplied, decisionFields = true, backupSkipped = false }: { changeSet: ChangeSet; initialRollback?: RollbackPreview; actions: ChangeSetActions | Pick<ChangeSetActions, "rollbackPreview" | "rollbackCreate"> | null; tenantName: string; onChanged: () => void; rollbackHint?: string; embedded?: boolean; intro?: ReactNode; settingNames?: SettingNames; sourceLabel?: string; onApplied?: () => void; decisionFields?: boolean; backupSkipped?: boolean }) {
  const ui = useUiText()
  const { access: tenantAccess, reason } = useTenantAccess(changeSet.tenantId)
  const denied = reason("restore", ["intune"])
  // Keep the live review, rejection and rollback available for a copy started before roles were enabled.
  const skipBlocked = backupSkipped && tenantAccess?.governed !== false && changeSet.status !== "applied"
  const actions: typeof supplied = denied ? null : supplied
  const cis = changeSet.origin?.workflow === "cis-remediation"
  const [acknowledged, setAcknowledged] = useState<string>()
  const [preview, setPreview] = useState<ChangeSetPreview | null>(null)
  const [rollback, setRollback] = useState<RollbackPreview | null>(initialRollback?.changeSetId === changeSet.id ? initialRollback : null)
  const [busy, setBusy] = useState<string | null>(null)
  const [reviewer, setReviewer] = useState("")
  const [note, setNote] = useState("")
  const [confirm, setConfirm] = useState<"apply" | "retry" | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)

  const run = async (label: string, action: () => Promise<unknown>, success?: string, done?: () => void) => {
    setBusy(label)
    try {
      await action()
      done?.()
      if (success) toast(success, "success")
      onChanged()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed"), "error")
      onChanged()
    } finally {
      setBusy(null)
    }
  }

  const reviewActions = !denied && supplied && "preview" in supplied ? supplied : null
  const loadPreview = (mode: typeof confirm = null) => run("preview", async () => {
    setPreview(await reviewActions!.preview())
    setConfirm(mode)
  })
  // After an approval the shown review is read again, so it states the approval just stored
  // instead of the one read before it. A failed read only hides the review.
  const refreshPreview = async () => {
    try { setPreview(await reviewActions!.preview()) } catch { setPreview(null) }
  }
  const step = stepOf(changeSet, preview)
  const inWords = (list: Item[], names = preview?.assignmentNames ?? {}) => list.map((assignment) => assignmentText(assignment, names, names)).join("; ") || ui("common.noneInline")
  const creator = changeSetCreator(changeSet)
  const sourceVersion = sourceLabel ?? changeSet.sourceVersion
  // A stale change set is finished; only a new preview of the change creates a reviewable one.
  const reviewText = (review: NonNullable<ChangeSet["review"]>) => {
    const values = { reviewer: review.reviewer ?? review.actor ?? ui("common.unknownInline"), decidedAt: formatDate(review.decidedAt), note: review.note }
    if (review.decision === "approved") return review.note ? ui("shared.approvedByReviewerOnDecidedAt", values) : ui("shared.approvedByReviewerOnDecided", values)
    return review.note ? ui("shared.rejectedByReviewerOnDecidedAt", values) : ui("shared.rejectedByReviewerOnDecided", values)
  }
  const canReview = !!reviewActions && ["in-review", "approved"].includes(changeSet.status)
  // A rollback that went stale stays open until it is rejected, and only then can a new one be created.
  const staleRollback = !!reviewActions && changeSet.kind === "rollback" && changeSet.status === "stale"
  const rejectButton = <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void run("reject", () => reviewActions!.reject({ reviewer, note }), ui("shared.rejected"))}>
    <XCircle className="h-4 w-4" />
    {ui("shared.reject")}
  </Button>
  const credentials = useTenantById(changeSet.tenantId)?.credentials
  const access = useRestoreAccess(credentials, Boolean(actions))
  const issues = actions ? access.issuesFor(changeSet.operations.map(operation => operation.folder)) : []
  const canApply = !!reviewActions && changeSet.status === "approved" && issues.length === 0
  const canRetry = !!reviewActions && issues.length === 0 && Object.values(changeSet.results).some(result => !(result.status === "approval" && result.partial) && result.status !== "verified") && ["partial", "failed", "uncertain", "applying"].includes(changeSet.status)
  const eligible = rollback?.operations.filter(op => !op.blocked).length ?? 0
  const canRollback = !!actions && changeSet.kind === "change" && !!changeSet.preChange

  return (
    <div className="space-y-5">
      {denied && <p role="status">{denied}</p>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {!embedded && <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{changeSetTitle(changeSet)}</h3>}
          <p className="text-sm text-gray-500 text-pretty">
            {changeSet.kind === "rollback" ? `${ui("shared.rollbackChangeSet")} ` : ""}
            {/* The admin who created it, as recorded; the workflow that created it is an internal name. */}
            {changeSet.ticket ? `${ui("shared.ticketTicket", { ticket: changeSet.ticket })} ` : ""}
            {creator ? ui("shared.createdCreatedAtByCreator", { createdAt: formatDate(changeSet.createdAt), creator }) : ui("shared.createdCreatedAt", { createdAt: formatDate(changeSet.createdAt) })}{" "}
            {sourceVersion != null ? ui("shared.sourceVersionVersion", { version: sourceVersion }) : ui("shared.sourceVersionNotRecorded")}
          </p>
        </div>
        {!embedded && <Chip tone={STATUS_TONE[changeSet.status]}>{ui(statusLabel(changeSet.status))}</Chip>}
      </div>
      {skipBlocked ? <p role="status">{tenantAccess ? ui("sync.restartWithBackup") : ui("common.checking")}</p> : intro}
      {credentials && <RestoreAccess credentials={credentials} issues={issues} checking={access.checking}
        error={access.error} onCheck={() => access.refresh(true)} />}

      <ol className="flex flex-wrap gap-2" aria-label={ui("common.steps")}>
        {STEPS.map((label, index) => (
          <li key={index} aria-current={index === step ? "step" : undefined} className={`rounded-full px-3 py-1 text-xs font-medium ${index === step ? "bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900" : index < step ? "bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-300" : "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300"}`}>
            {index + 1}. {cis && index === 4 ? ui("frameworks.hubUndo") : ui(label)}
          </li>
        ))}
      </ol>

      {changeSet.status === "stale" && <p className="rounded-2xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 text-pretty">{staleRollback ? ui("shared.thisRollbackIsStale") : ui("shared.thisChangeSetIsStale")}</p>}
      {staleRollback && rejectButton}
      {changeSet.lastError && <p className="rounded-2xl bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-300 text-pretty">{uiKnown(copyMessage(changeSet.lastError))}</p>}

      <section aria-label={ui("common.operations")} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100 text-pretty">{ui("shared.operationsOperationsCount", { operationsCount: changeSet.operations.length })}</p>
          {canReview && (
            <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void loadPreview()}>
              <Eye className="h-4 w-4" />
              {busy === "preview" ? ui("shared.readingTheTenant") : ui("shared.reviewAgainstTheLiveTenant")}
            </Button>
          )}
        </div>
        <ul className="divide-y divide-gray-100 rounded-2xl border border-gray-100 dark:divide-gray-800 dark:border-gray-800">
          {changeSet.operations.map((operation) => {
            const result = changeSet.results[operation.key]
            const live = preview?.operations.find((entry) => entry.key === operation.key)
            const expanded = open === operation.key
            return (
              <li key={operation.key} className="p-3">
                <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : operation.key)}>
                  {expanded ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                  <Chip tone={operation.action === "delete" ? "danger" : operation.action === "create" ? "coral" : "warning"}>{ui(ACTION_LABELS[operation.action] ?? operation.action)}</Chip>
                  <span className="min-w-0 flex-1 truncate text-sm text-gray-900 dark:text-gray-100">{operation.name}</span>
                  {operation.setsAssignments && <Chip tone="warning">{ui("shared.setsAssignments")}</Chip>}
                  {result && <Chip tone={RESULT_TONE[result.status]}>{ui(RESULT_LABELS[result.status] ?? result.status)}</Chip>}
                </button>
                {expanded && (
                  <div className="mt-3 space-y-2 pl-6 text-sm">
                    <p className="text-gray-500 text-pretty">{(operation.targetId ?? result?.objectId)
                      ? <UiText id="shared.targetObjectNameObjectId" values={{ name: operation.name, objectId: operation.targetId ?? result?.objectId }} components={{ id: <span className="break-all text-xs text-gray-400" /> }} />
                      : ui("shared.targetObjectNewObject")}{" "}{operation.source?.label != null ? ui("shared.sourceSource", { source: operation.source.label }) : ui("shared.sourceNotRecorded")}</p>
                    {result?.status === "approval" && <a className="text-sm underline" href={inTenant(TENANT_ADMIN("multiAdminApproval").url, changeSet.tenantId)} target="_blank" rel="noreferrer">{ui("common.openMultiAdminApprovalIn")}</a>}
                    {result?.message && <p className="text-gray-700 dark:text-gray-300 text-pretty">{uiKnown(result.message)}</p>}
                    {live?.blockers.map((line, index) => <p key={`b${index}`} className="text-red-700 dark:text-red-400 text-pretty">{uiKnown(line)}</p>)}
                    {!!live?.conflicts?.length && <p role="alert">{ui("frameworks.hubConflict", { policies: live.conflicts.join(", ") })}</p>}
                    {live?.warnings.map((line, index) => <p key={`w${index}`} className="text-amber-800 dark:text-amber-300 text-pretty">{uiKnown(line)}</p>)}
                    {live?.retainedAssignments && !operation.assignmentBase && <p>{ui("sync.assignmentsNowTargets", { targets: inWords(live.retainedAssignments) })}</p>}
                    {(operation.assignmentBase || REVIEWED_IN_FULL.has(operation.folder)) && live?.assignments && <>
                      {operation.action === "update" && <p className="text-pretty text-gray-700 dark:text-gray-300">{live.assignments.current ? ui("sync.assignmentsNowTargets", { targets: inWords(live.assignments.current) }) : ui("sync.assignmentsNowUnread")}</p>}
                      <p className="text-pretty text-gray-700 dark:text-gray-300">{ui("sync.assignmentsAfterTargets", { targets: inWords(live.assignments.proposed) })}</p>
                      {operation.action === "update" && !live.assignments.proposed.length && live.assignments.current?.length !== 0 && <p className="text-pretty text-amber-800 dark:text-amber-300">{ui("shared.removesAllAssignments")}</p>}
                    </>}
                    <p className="text-xs text-gray-500 text-pretty">{live ? ui("shared.differenceAgainstTheLiveTenant") : ui("shared.differenceRecordedWhenTheChange")}</p>
                    <DiffList friendly={changeSet.origin?.workflow === "custom-baseline" || changeSet.origin?.workflow === "baseline-upgrade"} entries={live?.diff ?? operation.diff} truncated={live?.diffTruncated ?? operation.diffTruncated} {...(settingNames ? { names: settingNames } : {})} />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {preview && (
        <section aria-label={ui("common.review")} className="space-y-3 rounded-2xl bg-gray-50 p-4 text-sm dark:bg-gray-900">
          <p className="text-gray-700 dark:text-gray-300 text-pretty">{ui("shared.readObservedAt", { observedAt: formatDate(preview.observedAt) })} {uiKnown(preview.notice)}</p>
          {preview.blockers.length > 0 && <ul className="list-disc pl-5 text-red-700 dark:text-red-400">{preview.blockers.map((line, index) => <li key={index}>{uiKnown(line)}</li>)}</ul>}
          {preview.irreversible.length > 0 && (
            <div>
              <p className="font-medium text-gray-900 dark:text-gray-100 text-pretty">{ui("shared.irreversibleSteps")}</p>
              <ul className="list-disc pl-5 text-gray-700 dark:text-gray-300">{preview.irreversible.map((line, index) => <li key={index}>{uiKnown(line)}</li>)}</ul>
            </div>
          )}
          <p className="text-gray-600 dark:text-gray-400 text-pretty">{preview.approval.valid ? ui("shared.storedApprovalValidForThis") : ui("shared.storedApprovalReason", { reason: uiKnown(preview.approval.reason) })}</p>
          {/* An approval covers the whole content, including setting values a listed difference had to leave out. */}
          {settingNames && (() => {
            const omitted = changeSet.operations.reduce((sum, operation) => sum + omittedSettingValues(preview.operations.find(entry => entry.key === operation.key)?.diff ?? operation.diff), 0)
            return omitted > 0 && <p role="alert" className="font-medium text-amber-800 dark:text-amber-300 text-pretty">{ui("shared.countSettingValuesAreNot", { count: omitted })}</p>
          })()}
          {canReview && (
            <div className="grid gap-2 sm:grid-cols-2">
              {decisionFields && <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("shared.reviewer")}<input className={inputClass} value={reviewer} maxLength={200} onChange={(event) => setReviewer(event.target.value)} placeholder={ui("shared.nameOfTheReviewer")} /></label>}
              {decisionFields && <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("shared.decisionNote")}<input className={inputClass} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} placeholder={ui("shared.whyThisChangeIsApproved")} /></label>}
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                {!skipBlocked && !preview.approval.valid && preview.blockers.length === 0 && (
                  <Button type="button" size="sm" disabled={!!busy} onClick={() => void run("approve", async () => { await reviewActions!.approve({ contentHash: preview.contentHash, targetFingerprint: preview.targetFingerprint, reviewer, note }); await refreshPreview() }, ui("shared.approvedTheApprovalIsBound"))}>
                    <ShieldCheck className="h-4 w-4" />
                    {ui("shared.approveThisContentAndTarget")}
                  </Button>
                )}
                {rejectButton}
              </div>
            </div>
          )}
        </section>
      )}

      {changeSet.review && (
        <p className="text-sm text-gray-600 dark:text-gray-400 text-pretty">
          {reviewText(changeSet.review)}{" "}
          <AuditLogLink tenantId={changeSet.tenantId} decisionId={changeSet.id} className="font-medium text-gray-900 underline underline-offset-2 dark:text-gray-100">{ui("shared.viewInAuditLog")}</AuditLogLink>
        </p>
      )}

      {!skipBlocked && (canApply || canRetry) && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant={canApply ? "default" : "outline"} disabled={!!busy} onClick={() => {
            const mode = canApply ? "apply" : "retry"
            if (preview) setConfirm(mode)
            else void loadPreview(mode)
          }}>
            <CheckCircle2 className="h-4 w-4" />
            {canApply ? ui("shared.applyToTenant") : ui("shared.reconcileAndRetry")}
          </Button>
          <p className="max-w-xl text-xs text-gray-500 text-pretty">{canApply ? ui("shared.theTargetIsReadAgain") : ui("shared.verifiedOperationsAreNeverWritten")}</p>
        </div>
      )}

      {changeSet.preChange && (
        <section aria-label={ui("shared.preChangeEvidence")} className="space-y-1 text-sm text-gray-600 dark:text-gray-400">
          <p className="font-medium text-gray-900 dark:text-gray-100 text-pretty">{ui("shared.preChangeEvidence")}</p>
          <p>{changeSet.preChange.backupFolder === null
            ? ui("shared.backupSkippedLiveStateOf", { count: changeSet.preChange.objects.length, capturedAt: formatDate(changeSet.preChange.capturedAt) })
            : ui("shared.backupBackupFolderLiveState", { backupFolder: changeSet.preChange.backupFolder, count: changeSet.preChange.objects.length, capturedAt: formatDate(changeSet.preChange.capturedAt) })}</p>
          {changeSet.preChange.objects.filter((object) => object.redacted).map((object) => <p key={object.key}>{ui("shared.objectNameMaskedValuesWere", { objectName: object.name })}</p>)}
        </section>
      )}

      {canRollback && (
        <section aria-label={ui("common.rollback")} className="space-y-3">
          <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void run("rollback", async () => { setAcknowledged(undefined); setRollback(await actions!.rollbackPreview()) })}>
            <RotateCcw className="h-4 w-4" />
            {ui(cis ? "frameworks.hubUndo" : "shared.previewRollback")}
          </Button>
          {rollback && (
            <div className="space-y-2 rounded-2xl bg-gray-50 p-4 text-sm dark:bg-gray-900">
              <p className="text-gray-700 dark:text-gray-300 text-pretty">{uiKnown(rollback.notice)}</p>
              <ul className="space-y-1">
                {rollback.operations.map((operation) => (
                  <li key={operation.key} className="text-gray-800 dark:text-gray-200">
                    <Chip tone={operation.blocked ? "danger" : "neutral"}>{operation.blocked ? ui("common.blockedInline") : ui(ACTION_LABELS[operation.action] ?? operation.action)}</Chip> {operation.name}
                    {operation.changedSinceCreate && <p className="font-medium text-amber-800 dark:text-amber-300">{ui("frameworks.hubChangedPolicy")}</p>}
                    {!!operation.diff?.length && <DiffList entries={operation.diff} truncated={operation.diffTruncated} names={settingNames} undo={cis ? operation.changedSinceCreate ? "delete" : "update" : undefined} />}
                    {operation.currentAssignments && <span className="block">{ui("sync.assignmentsNowTargets", { targets: inWords(operation.currentAssignments, rollback.assignmentNames) })}</span>}
                    {operation.blocked && <span className="text-red-700 dark:text-red-400">: {uiKnown(operation.blocked)}</span>}
                    {operation.warnings.map((line, index) => <span key={index} className="block text-xs text-amber-800 dark:text-amber-300">{uiKnown(line)}</span>)}
                  </li>
                ))}
              </ul>
              {rollback.completed?.map((line, index) => <p key={index}>{uiKnown(line)}</p>)}
              {rollback.manual.length > 0 && <ul className="list-disc pl-5 text-gray-700 dark:text-gray-300">{rollback.manual.map((line, index) => <li key={index}>{uiKnown(line)}</li>)}</ul>}
              {rollback.acknowledgement && <label className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-amber-950">
                <input type="checkbox" className="mt-1" checked={acknowledged === rollback.acknowledgement} onChange={event => setAcknowledged(event.target.checked ? rollback.acknowledgement : undefined)} />
                {ui("frameworks.hubDeleteAck")}
              </label>}
              <Button type="button" size="sm" disabled={!!busy || (!!rollback.acknowledgement && acknowledged !== rollback.acknowledgement) || !eligible} onClick={() => void run("rollback-create", () => rollback.acknowledgement ? actions!.rollbackCreate(acknowledged) : actions!.rollbackCreate(), rollbackHint ?? ui("shared.rollbackChangeSetCreatedReview"))}>
                {cis && !rollback.operations.length ? ui("frameworks.hubNothingToUndo")
                  : cis && eligible < rollback.operations.length ? ui("frameworks.hubUndoSubset", { eligible, total: rollback.operations.length })
                    : ui(cis ? "frameworks.hubUndoReview" : "shared.createRollbackChangeSetFor")}
              </Button>
            </div>
          )}
        </section>
      )}

      {changeSet.history && changeSet.history.length > 0 && (
        <section aria-label={ui("common.history")}>
          <button type="button" className="flex items-center gap-1 text-sm text-gray-600 dark:text-gray-400" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>
            <History className="h-4 w-4" /> {ui("common.historyHistoryCount", { historyCount: changeSet.history.length })}
          </button>
          {showHistory && (
            <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto text-xs text-gray-600 dark:text-gray-400">
              {changeSet.history.map((entry, index) => <li key={index}>{formatDate(entry.at)}: {uiKnown(entry.reason)}{entry.actor ? ` (${entry.actor})` : ""}</li>)}
            </ul>
          )}
        </section>
      )}

      <ConfirmWriteDialog
        open={!skipBlocked && !!reviewActions && confirm !== null && !!preview}
        onOpenChange={(next) => { if (!next) setConfirm(null) }}
        title={confirm === "retry" ? ui("shared.reconcileAndRetryThisChange") : ui("shared.applyThisChangeSet")}
        tenantName={tenantName}
        irreversible={preview?.irreversible ?? []}
        unsupported={preview?.unsupportedRecovery ?? []}
        confirmLabel={confirm === "retry" ? ui("shared.reconcileAndRetry") : backupSkipped ? ui("shared.applyWithoutABackup") : ui("shared.backUpAndApply")}
        backupSkipped={backupSkipped}
        busy={busy === "apply"}
        onConfirm={() => {
          const hash = changeSet.contentHash
          // The review read before the write is out of date once anything was written, also after a failure.
          void run("apply", () => (confirm === "retry" ? reviewActions!.retry(hash) : reviewActions!.apply(hash)), ui("shared.finishedCheckTheResultOf"), onApplied).then(() => { setConfirm(null); setPreview(null) })
        }}
      />
    </div>
  )
}
