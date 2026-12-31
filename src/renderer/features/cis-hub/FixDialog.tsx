import { CIS_SELECT_REPLACEMENTS, CIS_ASSIGNMENT_NOTES, cisAssignmentReview, replacementCandidates } from "../../../shared/frameworks/cis-assignments"
import { scopeText } from "./CisFindingRow"
import { UsersRound } from "lucide-react"
import { targetOfAssignment } from "../../../shared/oib/assignments"
import { Verification } from "./Verification"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Button } from "~/components/ui/button"
import type { Tenant } from "~/contexts/TenantContext"
import type { Assessment, BaselinePolicy, Finding } from "../../../shared/frameworks/policies"
import type { SettingNames } from "../../../shared/intune/drift"
import { packBenchmarkName, referenceDisplayName, readableDiffEntry, omittedSettingValues, settingDisplayName } from "../../../shared/frameworks/cis-display"
import { RestoreAccess, useRestoreAccess } from "../../components/RestoreAccess"
import { FeatureApiError, featureCall } from "../../lib/feature-api"
import { assignmentText } from "../../lib/assignment-text"
import { DiffList } from "../shared/DiffList"
import { RESULT_LABELS, type ChangeSet, type ChangeSetPreview, type RollbackPreview } from "../shared/change-set"
import { getDeployment, PATH, type Deployment } from "../cis-remediation/api"
import { AssignmentPicker, assignmentInput, initialChoice } from "./AssignmentPicker"
import { remediationTitle } from "../cis-remediation/CisRemediationHistory"

interface Props {
  historyAlert?: ReactNode
  tenant: Tenant
  assessment: Assessment
  policies: BaselinePolicy[]
  findings: Finding[]
  names: SettingNames
  scopeNames?: Record<string, string>
  onClose: (id?: string, checkedRun?: string, rollback?: RollbackPreview) => void
  onCheck?: (id: string, run: string) => void
  onApplied: (at: string) => void
}

export function FixDialog({ historyAlert, tenant, assessment, policies, findings, names, scopeNames, onClose, onCheck, onApplied }: Props) {
  const ui = useUiText()
  const [create, setCreate] = useState(() => new Set(findings.filter(f => f.status === "Missing").map(f => f.key)))
  const [replaceTargets, setReplaceTargets] = useState<Record<string, string[]>>({})
  const needsSelection = findings.some(f => !create.has(f.key) && f.observed.length > 1 && !replaceTargets[f.key]?.length)
  const [review, setReview] = useState<{ id: string; preview: ChangeSetPreview }>()
  const [error, setError] = useState("")
  const [applying, setApplying] = useState(false)
  const [assign, setAssign] = useState(false)
  const [choice, change] = useState(initialChoice)
  const [assigned, setAssigned] = useState(false)
  const [assignmentResult, setAssignmentResult] = useState<string>()
  const platform = policies[findings.find(f => create.has(f.key))?.policyIndex ?? 0]?.platforms ?? ""
  const input = assignmentInput(choice, platform)
  const [opener] = useState(() => document.activeElement)
  const [progress, setProgress] = useState<ChangeSet>()
  const [result, setResult] = useState<ChangeSet>()
  const [revision, setRevision] = useState(0)
  const confirmed = useRef(false)
  const submittedId = useRef<string | undefined>(undefined)
  const retained = useRef<string | undefined>(undefined)
  const tenantId = tenant.credentials?.tenantId
  const [submitted, setSubmitted] = useState(false)
  const access = useRestoreAccess(tenant.credentials, true)
  const issues = access.issuesFor(["ConfigurationPolicies"])
  // The dialog owns one fixed selection. Each choice gets a distinct frozen
  // review. Never display or confirm a response to an earlier choice.
  useEffect(() => {
    if (submitted || needsSelection) return
    let current = true
    let planned: string | undefined
    const discard = (id: string) => {
      if (retained.current !== id && submittedId.current !== id) void featureCall(PATH, tenant, "discard", { id }).catch(() => undefined)
    }
    const load = async () => {
      try {
        const { deployment } = await featureCall<{ deployment: Deployment }>(PATH, tenant, "plan", {
          dialog: true, title: remediationTitle(false, assessment.reference), reference: assessment.reference, runId: assessment.runId,
          policies, findings: assessment.findings, selectedFindingKeys: findings.map(f => f.key), createFindingKeys: [...create], replaceTargets,
        })
        const id = deployment.id
        planned = id
        if (!current) return discard(id)
        const { changeSet } = await featureCall<{ changeSet: ChangeSetPreview }>(PATH, tenant, "preview", { id })
        if (current) setReview({ id, preview: changeSet })
      } catch (e) {
        if (current) setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
      }
    }
    const timer = setTimeout(() => void load(), 180)
    return () => { current = false; clearTimeout(timer); if (planned) discard(planned) }
  }, [assessment.runId, tenantId, create, replaceTargets, needsSelection, revision, submitted])
  useEffect(() => {
    const id = submittedId.current
    if (!id || result?.cisCheck?.state !== "pending") return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const current = await getDeployment(tenant, id).catch(() => null)
      if (!active) return
      if (current?.changeSet) setResult(current.changeSet)
      if (!current?.changeSet || current.changeSet.cisCheck?.state === "pending") timer = setTimeout(poll, 1800)
    }
    timer = setTimeout(poll, 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [tenantId, result?.cisCheck?.state])
  useEffect(() => {
    const id = submittedId.current
    if (!applying || !id || result) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const current = await getDeployment(tenant, id).catch(() => null)
      if (!active) return
      if (current?.changeSet) setProgress(current.changeSet)
      timer = setTimeout(poll, 1200)
    }
    timer = setTimeout(poll, 650)
    return () => { active = false; clearTimeout(timer) }
  }, [applying, tenantId, result])
  useEffect(() => {
    if (submittedId.current && result?.cisCheck) onCheck?.(submittedId.current, assessment.runId)
  }, [result?.cisCheck?.runId, result?.cisCheck?.state])
  const preview = review?.preview
  const incomplete = preview?.operations.some(op => op.diffTruncated || omittedSettingValues(op.diff) > 0 || op.retainedAssignments === null)
  const discardSubmitted = async (id: string) => {
    try {
      await featureCall(PATH, tenant, "discard", { id })
    } catch (error) {
      // A submitted change may already have an approval or an attempt that must stay in history.
      if (error instanceof FeatureApiError && error.status === 409) await featureCall(PATH, tenant, "reject", { id }).catch(() => undefined)
    }
  }
  const confirm = async () => {
    if (needsSelection || (assign && (!input.valid || !input.active)) || !review || !preview || confirmed.current || incomplete || preview.blockers.length || issues.length) return
    setProgress(undefined)
    submittedId.current = review.id
    confirmed.current = true
    setSubmitted(true)
    setApplying(true)
    try {
      const { changeSet, assignment, assignmentError } = await featureCall<{ changeSet: ChangeSet; assignment?: { changeSet: ChangeSet }; assignmentError?: string }>(PATH, tenant, "fix", {
        ...(assign && input.active && create.size ? { assignment: input.spec, confirmBroad: choice.acknowledged, assignmentTitle: ui("oib.manageAssignments") } : {}),
        id: review.id, contentHash: preview.contentHash, targetFingerprint: preview.targetFingerprint, confirm: true,
      })
      setAssigned(assignment?.changeSet.status === "applied")
      if (assignmentError) setAssignmentResult(uiKnown(assignmentError))
      else if (assignment && assignment.changeSet.status !== "applied") setAssignmentResult(uiKnown(assignment.changeSet.summary))
      const saved = await getDeployment(tenant, review.id).catch(() => null)
      setResult(saved?.changeSet ?? changeSet)
      if (changeSet.cisCheck) onApplied(new Date().toISOString())
    } catch (e) {
      // A lost response is not evidence that no write happened. Recovery and
      // reconciliation stay on this deployment, never an automatic second plan.
      setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
      const saved = await getDeployment(tenant, review.id).catch(() => null)
      if (e instanceof FeatureApiError && [402, 403, 428].includes(e.status) && !saved?.changeSet?.preChange && !saved?.changeSet?.attempts) {
        setError(uiKnown(e.message) + " " + ui("frameworks.hubUnchanged"))
        await discardSubmitted(review.id)
        setReview(undefined)
        submittedId.current = undefined
        return
      }
      if (e instanceof FeatureApiError && e.status === 409 && saved?.changeSet && ["in-review", "approved", "stale"].includes(saved.changeSet.status) && !saved.changeSet.preChange) {
        // A frozen policy includes settings that were never selected. Never
        // approve it against a different base, even after a second preview.
        await discardSubmitted(review.id)
        setReview(undefined)
        submittedId.current = undefined
        confirmed.current = false
        setSubmitted(false)
        setRevision(n => n + 1)
      } else {
        if (saved?.changeSet) setResult(saved.changeSet)
        if (!saved || saved.changeSet?.cisCheck) onApplied(new Date().toISOString())
      }
    } finally {
      setApplying(false)
    }
  }
  const undoable = result?.status === "applied" || result?.status === "partial" || result?.status === "uncertain"
  const showRollback = async () => {
    const id = submittedId.current
    if (!id || applying) return
    setApplying(true)
    try {
      const rollback = await featureCall<RollbackPreview>(PATH, tenant, "rollback-preview", { id })
      onClose(id, result?.cisCheck?.runId, rollback)
    } catch (e) {
      setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
    } finally { setApplying(false) }
  }
  const stepReview = async () => {
    if (!review) return
    try {
      if (!submitted) await featureCall(PATH, tenant, "retain", { id: review.id })
      retained.current = review.id
      onClose(review.id)
    } catch (e) { setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed")) }
  }
  const title = findings.length === 1 ? settingDisplayName(findings[0]!.settingId, names) : ui("frameworks.hubSelected", { count: findings.length })
  const progressText = () => {
    if (progress?.status === "applied") return ui(assign ? "frameworks.hubCheckingAssignments" : "frameworks.hubRecheckStep")
    if (!progress?.preChange) return ui("frameworks.hubBackupCheck")
    const results = Object.values(progress.results)
    if (create.size && results.some(r => r.status === "pending") && !results.some(r => r.status === "writing")) return ui("frameworks.hubScan")
    return ui("frameworks.hubApplying")
  }
  const checked = result?.cisCheck?.state === "checked"
  const fixed = checked && result?.status === "applied" ? result.cisCheck?.findings?.filter(f =>
    f.status === "Present" && f.scope.some(s => s.targeting?.state === "configured" && s.targeting.targets.some(t => t.kind !== "exclusion"))).length ?? 0 : 0
  const headline = checked && result?.status === "applied" ? findings.length === 1 && fixed === 1 ? ui("frameworks.hubFixed", { setting: title }) :
    ui("frameworks.hubFixedCount", { count: fixed, total: findings.length }) : title
  return <Dialog open onOpenChange={open => { if (!open && !applying) onClose(undefined, result?.cisCheck?.runId) }}>
    <DialogContent onCloseAutoFocus={event => { if (opener instanceof HTMLElement && opener.isConnected) { event.preventDefault(); opener.focus() } }} className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{headline}</DialogTitle>
        <DialogDescription>{tenant.name} · {referenceDisplayName(assessment.reference, packBenchmarkName(policies))}</DialogDescription>
      </DialogHeader>
      {submitted && (result || applying) && <ol aria-live="polite" className="flex flex-wrap gap-3 text-xs">
        {[
          [ui("common.backup"), !!(result ?? progress)?.preChange?.backupFolder],
          [ui("shared.apply"), (result ?? progress)?.status === "applied"],
          [ui("settings.verify"), (result ?? progress)?.status === "applied"],
          ...(assign ? [[ui("oib.assign"), assigned]] : []),
          [ui("frameworks.hubRecheckStep"), result?.cisCheck?.state === "checked"],
        ].map(([label, done], index) => <li key={index} className={done ? "text-green-800" : "text-gray-600"}>{done ? "✓" : index + 1} {label}</li>)}
      </ol>}
      {applying && <p role="status">{progressText()} {ui("frameworks.hubLargeTenant")}</p>}
      {!submitted && findings.map(f => {
        const scopeReview = cisAssignmentReview(f)
        const candidates = replacementCandidates(f)
        return <fieldset key={f.key} className="grid gap-2 text-sm sm:grid-cols-2">
        <legend className="mb-1 break-all font-medium">{settingDisplayName(f.settingId, names)} · {uiKnown(f.status)}</legend>
        {[true, false].map(newPolicy => <label key={String(newPolicy)} className="flex cursor-pointer items-start gap-2 rounded-2xl border p-3 has-[:checked]:border-primary has-[:checked]:bg-gray-50 has-[:disabled]:cursor-default">
          <input type="radio" name={f.key} className="mt-1" checked={create.has(f.key) === newPolicy} disabled={!newPolicy && !f.observed.length}
            onChange={() => {
              setAssign(false)
              change(initialChoice())
              setReview(undefined)
              setError("")
              setReplaceTargets(old => {
                const next = { ...old }
                delete next[f.key]
                return next
              })
              const next = new Set(create)
              if (newPolicy) next.add(f.key)
              else next.delete(f.key)
              setCreate(next)
            }} />
          <span><strong className="block font-medium">{ui(newPolicy ? "frameworks.hubCreateTitle" : "frameworks.hubReplaceTitle")}</strong>
            <span className="text-xs text-gray-600">{newPolicy ? ui("frameworks.hubNew") : f.observed.length ? ui("frameworks.hubReplace") : ui("frameworks.hubNoPolicy")}</span>
          </span>
        </label>)}
        {scopeReview && <p className="rounded-xl bg-amber-50 p-3 text-xs text-amber-900 sm:col-span-2">{uiKnown(CIS_ASSIGNMENT_NOTES[scopeReview.state])}</p>}
        {!create.has(f.key) && candidates.length > 0 && <div className="space-y-2 sm:col-span-2">
          <p className="text-xs font-medium">{uiKnown(CIS_SELECT_REPLACEMENTS)}</p>
          {candidates.map(item => <label key={item.policyId} className="flex items-start gap-2 rounded-xl border p-3 has-[:checked]:border-primary">
            <input type="checkbox" className="mt-1" checked={!!replaceTargets[f.key]?.includes(item.policyId)}
              onChange={event => {
                const checked = event.target.checked
                setReview(undefined)
                setError("")
                setReplaceTargets(old => {
                  const ids = old[f.key] ?? []
                  return { ...old, [f.key]: checked ? [...ids, item.policyId] : ids.filter(id => id !== item.policyId) }
                })
              }} />
            <span className="min-w-0 break-words">{item.policyName}<span className="block text-xs text-gray-600">{scopeText(item, scopeNames)} · {item.policyId}</span></span>
          </label>)}
        </div>}
        {!preview && create.has(f.key) && f.observed.length > 0 && <p className="text-amber-800">{ui("frameworks.hubConflict", { policies: f.observed.map(o => o.policyName).join(", ") })}</p>}
      </fieldset>})}
      {!needsSelection && !preview && !error && <p role="status">{create.size ? ui("frameworks.hubScan") + " " + ui("frameworks.hubLargeTenant") : ui("common.loading")}</p>}
      {preview?.operations.map(op => {
        const labels = preview.assignmentNames ?? {}
        const outcome = result?.results[op.key]
        const broad = op.retainedAssignments?.some(item => ["all-devices", "all-users"].includes(targetOfAssignment(item)))
        return <section key={op.key} className="space-y-2 text-sm">
          <h3 className="break-words font-medium">{op.name}</h3>
          {!submitted && op.diff.map((entry, index) => {
            const diff = readableDiffEntry(entry, names)
            return <div key={index} className="grid grid-cols-2 gap-3 break-words">
              <p className="col-span-2 text-xs text-gray-600">{names.settings[diff.label] ?? uiKnown(diff.label)}</p>
              <div className="rounded-2xl bg-gray-100 p-3"><span className="block text-xs text-gray-600">{ui("common.before")}</span>{diff.beforeValues?.shown.join(", ") ?? diff.before ?? ui("common.missing")}</div>
              <div className="rounded-2xl bg-green-50 p-3 text-green-900"><span className="block text-xs">{ui("common.after")}</span>{diff.afterValues?.shown.join(", ") ?? diff.after ?? ui("common.missing")}</div>
            </div>
          })}
          {!result && <p className={broad ? "rounded-xl bg-amber-50 p-3 font-medium text-amber-900" : ""}>{broad && <UsersRound className="mr-2 inline size-4" aria-hidden />}{ui("frameworks.hubAffected")} · {op.retainedAssignments === null ? ui("frameworks.targetingUnavailable") :
            op.retainedAssignments?.length ? op.retainedAssignments.map(item => assignmentText(item, labels, labels)).join(", ") : ui("common.unassigned")}</p>}
          {!!op.conflicts?.length && <p role="alert" className="text-amber-800 dark:text-amber-300">{ui("frameworks.hubConflict", { policies: op.conflicts.join(", ") })}</p>}
          <details className="text-xs text-gray-600"><summary className="cursor-pointer">{ui("common.details")}</summary>
            <p>{tenant.credentials?.tenantId} · {op.targetId}</p>
            <DiffList entries={op.diff} truncated={op.diffTruncated} names={names} />
          </details>
          {[...op.warnings, ...op.irreversible].map((line, i) => <p key={i} className="text-amber-800">{uiKnown(line)}</p>)}
          {outcome && <p role="status">{outcome.status === "verified" ? ui("frameworks.hubWritten") : <>{ui(RESULT_LABELS[outcome.status])} {outcome.message && uiKnown(outcome.message)}</>}</p>}
        </section>
      })}
      {create.size > 0 && !submitted && <>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={assign} onChange={event => { setAssign(event.target.checked); change(initialChoice()) }} />{ui(preview?.operations.filter(op => op.action === "create").length === 1 ? "frameworks.hubAssignOne" : "frameworks.hubAssignCreated")}</label>
        {assign && <AssignmentPicker tenant={tenant} platform={platform} value={choice} change={change} />}
      </>}
      {review && <Verification check={result?.cisCheck} tenant={tenant} id={review.id} names={names} groups={{ ...preview?.assignmentNames, ...choice.data.names }}
        refresh={() => void getDeployment(tenant, review.id).then(d => setResult(d.changeSet ?? undefined)).catch(() => setError(ui("common.theRequestFailed")))} />}
      {result?.cisCheck?.reason === "history" && historyAlert}
      {assignmentResult && <p role="status">{ui("common.assignments")} · {assignmentResult}</p>}
      {preview?.blockers.map(line => <p key={line} role="alert">{uiKnown(line)}</p>)}
      {incomplete && <p role="alert">{ui("frameworks.hubIncomplete")}</p>}
      {tenant.credentials && <RestoreAccess credentials={tenant.credentials} issues={issues} checking={access.checking} error={access.error} onCheck={access.refresh} />}
      {error && <p role="alert">{error}</p>}
      {submitted && !applying && review && result?.status !== "applied" && <p role="status">{result ? uiKnown(result.summary) : ui("frameworks.hubUnknown")}</p>}
      <DialogFooter className="flex-wrap gap-2">
        <Button variant="outline" disabled={applying} onClick={() => onClose(undefined, result?.cisCheck?.runId)}>{ui("common.close")}</Button>
        {review && <Button variant="outline" disabled={applying} onClick={() => { if (undoable) void showRollback(); else void stepReview() }}>{undoable ? ui("frameworks.hubUndo") : ui("frameworks.hubStepReview")}</Button>}
        {!submitted && (error && !review ? <Button onClick={() => { setError(""); setRevision(n => n + 1) }}>{ui("common.retry")}</Button> :
          <Button disabled={needsSelection || (assign && (!input.valid || !input.active)) || !preview || !!preview.blockers.length || incomplete || access.checking || !!issues.length} onClick={() => void confirm()}>{ui("frameworks.hubBackupFix")}</Button>)}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
