import { Verification } from "./Verification"
import { useEffect, useRef, useState } from "react"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Button } from "~/components/ui/button"
import type { Tenant } from "~/contexts/TenantContext"
import type { Assessment, BaselinePolicy, Finding } from "../../../shared/frameworks/policies"
import type { SettingNames } from "../../../shared/intune/drift"
import { omittedSettingValues, settingDisplayName } from "../../../shared/frameworks/cis-display"
import { RestoreAccess, useRestoreAccess } from "../../components/RestoreAccess"
import { FeatureApiError, featureCall } from "../../lib/feature-api"
import { assignmentText } from "../../lib/assignment-text"
import { DiffList } from "../shared/DiffList"
import { RESULT_LABELS, type ChangeSet, type ChangeSetPreview, type RollbackPreview } from "../shared/change-set"
import { getDeployment, PATH, type Deployment } from "../cis-remediation/api"
import { AssignmentPicker, assignmentInput, initialChoice } from "./AssignmentPicker"
import { remediationTitle } from "../cis-remediation/CisRemediationHistory"

interface Props {
  tenant: Tenant
  assessment: Assessment
  policies: BaselinePolicy[]
  findings: Finding[]
  names: SettingNames
  onClose: (id?: string, checkedRun?: string, rollback?: RollbackPreview) => void
  onApplied: (at: string) => void
}

export function FixDialog({ tenant, assessment, policies, findings, names, onClose, onApplied }: Props) {
  const ui = useUiText()
  const [create, setCreate] = useState(() => new Set(findings.filter(f => f.status === "Missing").map(f => f.key)))
  const [review, setReview] = useState<{ id: string; preview: ChangeSetPreview }>()
  const [error, setError] = useState("")
  const [applying, setApplying] = useState(false)
  const [assign, setAssign] = useState(false)
  const [choice, change] = useState(initialChoice)
  const [assignmentResult, setAssignmentResult] = useState<string>()
  const platform = policies[findings.find(f => create.has(f.key))?.policyIndex ?? 0]?.platforms ?? ""
  const input = assignmentInput(choice, platform)
  const [result, setResult] = useState<ChangeSet>()
  const [revision, setRevision] = useState(0)
  const confirmed = useRef(false)
  const [submitted, setSubmitted] = useState(false)
  const access = useRestoreAccess(tenant.credentials, true)
  const issues = access.issuesFor(["ConfigurationPolicies"])
  // The dialog owns one fixed selection. Each choice gets a distinct frozen
  // review. Never display or confirm a response to an earlier choice.
  useEffect(() => {
    let current = true
    const load = async () => {
      try {
        const { deployment } = await featureCall<{ deployment: Deployment }>(PATH, tenant, "plan", {
          title: remediationTitle(false, assessment.reference), reference: assessment.reference, runId: assessment.runId,
          policies, findings: assessment.findings, selectedFindingKeys: findings.map(f => f.key), createFindingKeys: [...create],
        })
        const id = deployment.id
        if (!current) return
        const { changeSet } = await featureCall<{ changeSet: ChangeSetPreview }>(PATH, tenant, "preview", { id })
        if (current) setReview({ id, preview: changeSet })
      } catch (e) {
        if (current) setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
      }
    }
    const timer = setTimeout(() => void load(), 180)
    return () => { current = false; clearTimeout(timer) }
  }, [assessment, policies, tenant, findings, create, revision])
  const preview = review?.preview
  const incomplete = preview?.operations.some(op => op.diffTruncated || omittedSettingValues(op.diff) > 0 || op.retainedAssignments === null)
  const confirm = async () => {
    if ((assign && !input.valid) || !review || !preview || confirmed.current || incomplete || preview.blockers.length || issues.length) return
    confirmed.current = true
    setSubmitted(true)
    setApplying(true)
    try {
      const { changeSet, assignment, assignmentError } = await featureCall<{ changeSet: ChangeSet; assignment?: { changeSet: ChangeSet }; assignmentError?: string }>(PATH, tenant, "fix", {
        ...(assign && input.active && create.size ? { assignment: input.spec, confirmBroad: choice.acknowledged, assignmentTitle: ui("oib.manageAssignments") } : {}),
        id: review.id, contentHash: preview.contentHash, targetFingerprint: preview.targetFingerprint, confirm: true,
      })
      if (assignmentError) setAssignmentResult(uiKnown(assignmentError))
      else if (assignment) setAssignmentResult(uiKnown(assignment.changeSet.summary))
      const saved = await getDeployment(tenant, review.id).catch(() => null)
      setResult(saved?.changeSet ?? changeSet)
      onApplied(new Date().toISOString())
    } catch (e) {
      // A lost response is not evidence that no write happened. Recovery and
      // reconciliation stay on this deployment, never an automatic second plan.
      setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
      const saved = await getDeployment(tenant, review.id).catch(() => null)
      if (e instanceof FeatureApiError && e.status === 409 && saved?.changeSet?.status === "in-review") {
        // Approval refused before any write. Replace the stale diff and require
        // a new explicit confirmation rather than approving the new target.
        const refreshed = await featureCall<{ changeSet: ChangeSetPreview }>(PATH, tenant, "preview", { id: review.id }).catch(() => null)
        if (refreshed) {
          setReview({ id: review.id, preview: refreshed.changeSet })
          confirmed.current = false
          setSubmitted(false)
        }
      } else {
        if (saved?.changeSet) setResult(saved.changeSet)
        if (!saved || saved.changeSet?.attempts) onApplied(new Date().toISOString())
      }
    } finally {
      setApplying(false)
    }
  }
  const showRollback = async () => {
    if (!review || applying) return
    setApplying(true)
    try {
      const rollback = await featureCall<RollbackPreview>(PATH, tenant, "rollback-preview", { id: review.id })
      onClose(review.id, result?.cisCheck?.runId, rollback)
    } catch (e) {
      setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed"))
    } finally { setApplying(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !applying) onClose(confirmed.current ? review?.id : undefined, result?.cisCheck?.runId) }}>
    <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{ui("frameworks.hubFix")} · {tenant.name}</DialogTitle>
        <DialogDescription>{assessment.reference} · {tenant.credentials?.tenantId}</DialogDescription>
      </DialogHeader>
      {!submitted && findings.map(f => <fieldset key={f.key} className="space-y-2 border-b pb-3 text-sm">
        <legend className="mb-1 break-all font-medium">{settingDisplayName(f.settingId, names)} · {uiKnown(f.status)}</legend>
        {[true, false].map(newPolicy => <label key={String(newPolicy)} className="flex items-start gap-2">
          <input type="radio" name={f.key} className="mt-1" checked={create.has(f.key) === newPolicy} disabled={!newPolicy && !f.observed.length}
            onChange={() => {
              setAssign(false)
              change(initialChoice())
              setReview(undefined)
              setError("")
              const next = new Set(create)
              if (newPolicy) next.add(f.key)
              else next.delete(f.key)
              setCreate(next)
            }} />
          {newPolicy ? ui("frameworks.hubNew") : f.observed.length ? ui("frameworks.hubReplace") : ui("frameworks.hubNoPolicy")}
        </label>)}
        {create.has(f.key) && f.observed.length > 0 && <p className="text-amber-800">{ui("frameworks.hubConflict", { policies: f.observed.map(o => o.policyName).join(", ") })}</p>}
      </fieldset>)}
      {!preview && !error && <p role="status">{ui("common.loading")}</p>}
      {preview?.operations.map(op => {
        const labels = preview.assignmentNames ?? {}
        const outcome = result?.results[op.key]
        return <section key={op.key} className="space-y-2 text-sm">
          <h3 className="break-all font-medium">{op.name} {op.targetId}</h3>
          {!result && <p>{ui("common.assignments")} · {op.retainedAssignments === null ? ui("frameworks.targetingUnavailable") :
            op.retainedAssignments?.length ? op.retainedAssignments.map(item => assignmentText(item, labels, labels)).join(", ") : ui("common.unassigned")}</p>}
          <DiffList entries={op.diff} truncated={op.diffTruncated} names={names} />
          {[...op.warnings, ...op.irreversible].map((line, i) => <p key={i} className="text-amber-800">{uiKnown(line)}</p>)}
          {outcome && <p role="status">{ui(RESULT_LABELS[outcome.status])} {outcome.message && uiKnown(outcome.message)}</p>}
        </section>
      })}
      {create.size > 0 && !submitted && <>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={assign} onChange={event => { setAssign(event.target.checked); change(initialChoice()) }} />{ui("frameworks.hubAssignCreated")}</label>
        {assign && <AssignmentPicker tenant={tenant} platform={platform} value={choice} change={change} />}
      </>}
      <Verification check={result?.cisCheck} />
      {assignmentResult && <p role="status">{ui("common.assignments")} · {assignmentResult}</p>}
      {preview?.blockers.map(line => <p key={line} role="alert">{uiKnown(line)}</p>)}
      {incomplete && <p role="alert">{ui("frameworks.hubIncomplete")}</p>}
      {tenant.credentials && <RestoreAccess credentials={tenant.credentials} issues={issues} checking={access.checking} error={access.error} onCheck={access.refresh} />}
      {error && <p role="alert">{error}</p>}
      {applying && <p role="status">{ui("shared.applying")}</p>}
      {submitted && !applying && <p role="status">{result ? uiKnown(result.summary) : ui("frameworks.hubUnknown")}</p>}
      <DialogFooter className="flex-wrap gap-2">
        <Button variant="outline" disabled={applying} onClick={() => onClose(confirmed.current ? review?.id : undefined, result?.cisCheck?.runId)}>{ui("common.close")}</Button>
        {review && <Button variant="outline" disabled={applying} onClick={() => result?.status === "applied" ? void showRollback() : onClose(review.id, result?.cisCheck?.runId)}>{result?.status === "applied" ? ui("shared.rollbackPreview") : ui("cisRemediation.remediationHistory")}</Button>}
        {!submitted && (error && !review ? <Button onClick={() => { setError(""); setRevision(n => n + 1) }}>{ui("common.retry")}</Button> :
          <Button disabled={(assign && !input.valid) || !preview || !!preview.blockers.length || incomplete || access.checking || !!issues.length} onClick={() => void confirm()}>{ui("shared.backUpAndApply")}</Button>)}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
