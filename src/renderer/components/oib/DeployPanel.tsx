import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, uiText, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { useParams } from "react-router-dom"
import { Undo2 } from "lucide-react"
import { cn } from "~/lib/utils"
import type { OibRun, UndoResult } from "../../../shared/oib/types"
import type { DeployBatch } from "./deploy-sequence"
import { button, card, errorText, listJoin, oibRequest, primary, useOibTenant, type OibTenant } from "./common"
import { progressText } from "./FlowShell"
import { clearJob, jobProgress, startJob, useJobFinished, useOibJob, useOibJobs, useRunningJob, type OibFlow } from "./jobs"
import { ReviewDeploy, runSummary } from "./ReviewDeploy"
import { APPROVALS_CHANGED, JustificationField, useMultiAdminApproval } from "./approvals"

export type { DeployBatch }
export { runSummary }

/** The deploy review, confirmation, progress and result in a card, for flows not yet on FlowShell. */
export function DeployPanel({ batches, onDeployed }: { batches: DeployBatch[]; onDeployed?: () => void }) {
  const ui = useUiText()
  const { tenant } = useOibTenant()
  const { flow } = useParams()
  if (!tenant) return null
  return <>
    <section className={cn(card, "mt-5")} aria-label={ui("common.deploy")}>
      <ReviewDeploy batches={batches} flow={(flow ?? "new") as OibFlow} onFinished={() => onDeployed?.()} next={() => [{ label: ui("common.done"), onClick: () => undefined, primary: true }]} />
    </section>
    <section className={cn(card, "mt-5")} aria-label={ui("oib.deploymentRuns")}><RunsList tenant={tenant} flow={flow as OibFlow | undefined} onChanged={onDeployed} empty={ui("oib.noRunsThatCanBeUndone")} /></section>
  </>
}

/** What undoing a run does. A run creates and updates policies, or it changes assignments. */
function undoChanges(run: OibRun): string {
  const created = run.created.length, updated = run.updated.length, reassigned = run.reassigned?.length ?? 0
  const policies = created && updated ? updated === 1
      ? uiText("oib.itDeletesTheCountPoliciesIt", { count: created })
      : uiText("oib.itDeletesTheCountPoliciesItCreated", { count: created, updated })
    : created ? uiText("oib.itDeletesTheCountPolicies", { count: created })
    : updated ? uiText("oib.itPutsBackThePreviousVersion", { count: updated }) : ""
  const assignments = reassigned ? uiText("oib.itPutsBackThePrevious", { count: reassigned }) : ""
  return listJoin([policies, assignments].filter(Boolean)) || uiText("oib.itChangesNothing")
}

/**
 * Earlier runs in this tenant that can still be undone. Undo asks for confirmation in place, runs
 * in the job store (so it survives leaving the page) and is disabled while any job runs for the tenant.
 * The list refreshes when a job of the tenant finishes; `onChanged` runs after an undo.
 */
export function RunsList({ tenant, empty, flow, onChanged, refreshKey = 0, onLoaded }: { tenant: OibTenant; empty?: string; flow?: OibFlow; onChanged?: () => void; refreshKey?: number; onLoaded?: (runs: OibRun[] | null, error?: string) => void }) {
  const ui = useUiText()
  const [runs, setRuns] = useState<OibRun[]>([])
  const [confirming, setConfirming] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [loadError, setLoadError] = useState("")
  const [loading, setLoading] = useState(true)
  const denied = useTenantAccess(tenant.tenantId).reason("restore", ["intune"])
  const running = useRunningJob(tenant.tenantId)
  const undo = useOibJob<UndoResult>(tenant.tenantId, { kind: "undo" })
  // Any finished job of the tenant (deploy, fix or undo) can change the list.
  const finished = useOibJobs().filter(j => j.tenantId === tenant.tenantId && j.finishedAt).map(j => j.finishedAt).sort().pop()
  const approval = useMultiAdminApproval(tenant.tenantId, confirming !== null)
  const [justification, setJustification] = useState("")
  // Completing an approval request records the change in its run.
  const [approvalRevision, setApprovalRevision] = useState(0)
  useEffect(() => {
    const reload = () => setApprovalRevision(value => value + 1)
    window.addEventListener(APPROVALS_CHANGED, reload)
    return () => window.removeEventListener(APPROVALS_CHANGED, reload)
  }, [])
  const shownTenant = useRef(tenant.tenantId)
  const loadedTenant = useRef(tenant.tenantId)
  shownTenant.current = tenant.tenantId
  const refresh = useCallback(async () => {
    const id = tenant.tenantId
    setLoading(true)
    try {
      const response = await oibRequest<{ runs: OibRun[] }>({ action: "oib-runs", tenantId: id })
      if (shownTenant.current === id) {
        setRuns(response.runs)
        setLoadError("")
        onLoaded?.(response.runs)
      }
    } catch (error) {
      if (shownTenant.current === id) {
        const message = errorText(error)
        setLoadError(message)
        onLoaded?.(null, message)
      }
    } finally {
      if (shownTenant.current === id) setLoading(false)
    }
  }, [onLoaded, tenant.tenantId])
  useEffect(() => {
    if (loadedTenant.current !== tenant.tenantId) {
      loadedTenant.current = tenant.tenantId
      setRuns([])
      setLoadError("")
    }
    void refresh()
  }, [tenant.tenantId, finished, approvalRevision, refreshKey, refresh])
  useJobFinished(undo, () => onChanged?.())

  function start(run: OibRun) {
    setError(""); setConfirming(null)
    try {
      void startJob<UndoResult>({ tenantId: tenant.tenantId, tenantName: tenant.name, kind: "undo", flow, label: ui("oib.undoingARunInTenant", { tenantName: tenant.name }) },
        () => oibRequest<UndoResult>({ action: "oib-undo", tenantId: tenant.tenantId, appId: tenant.appId, storageAccountName: tenant.storageAccountName, runId: run.runId, ...(approval && justification.trim() ? { justification: justification.trim() } : {}) }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  const result = undo?.finishedAt ? undo : undefined
  // Its own card or below a card heading: no divider, no top margin when it comes first.
  if (!runs.length && !undo && !loadError && !loading && !error) return empty ? <p className="mt-4 text-sm text-gray-500 first:mt-0">{empty}</p> : null
  return <div className="mt-4 first:mt-0">
    <h3 className="text-sm font-medium text-gray-800">{ui("oib.runsThatCanBeUndone")}</h3>
    {loading && <p role="status" className="mt-2 text-sm text-gray-500">{ui("oib.loadingRuns")}</p>}
    {loadError && <div role="alert" className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800">
      <p>{loadError}</p>
      <button type="button" className={cn(button, "mt-2")} disabled={loading} onClick={() => void refresh()}>{ui("common.retry")}</button>
    </div>}
    <ul className="mt-2 divide-y divide-gray-100">{runs.map(run => {
      return <li key={run.runId} className="py-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{run.kind === "fix" ? <>{ui("oib.driftReset")} · </> : run.kind === "assign" ? <>{ui("common.assignments")} · </> : ""}{run.reference}<span className="ml-2 text-xs text-gray-500">{new Date(run.createdAt).toLocaleString(uiLocale())} · {runSummary(run)}</span></span>
          <button type="button" className={button} disabled={!!denied || !!running || confirming === run.runId} title={denied || (running ? ui("oib.jobIsStillRunning", { job: running.label }) : undefined)} aria-expanded={confirming === run.runId} onClick={() => { setConfirming(run.runId); setJustification(`Undo OpenIntuneBaseline run of ${new Date(run.createdAt).toLocaleString()}`) /* i18n-ignore: justification sent to Intune */ }}><Undo2 className="h-4 w-4" aria-hidden="true" />{ui("oib.undo")}</button>
        </div>
        {run.created.filter(policy => policy.unassignedCopyOf).map(policy => <p key={policy.id} className="mt-1 text-gray-600">
          {policy.unassignedCopyOf && policy.unassignedCopyOf !== true ? ui("oib.nameUnassignedCopyOfSource", { name: policy.name, source: policy.unassignedCopyOf.name }) : ui("oib.nameUnassignedCopy", { name: policy.name })}
        </p>)}
        {confirming === run.runId && <div role="group" aria-label={ui("oib.confirmUndo")} className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl bg-amber-50 p-4 text-amber-950">
          <p className="min-w-0 flex-1"><UiText id="oib.undoThisRunInTenant" values={{ tenant: tenant.name, changes: undoChanges(run) }} components={{ strong: <strong className="font-medium" /> }} />{run.approvals?.length ? <> {ui("oib.countChangesStillWaitFor", { count: run.approvals.length })}</> : ""}</p>
          {approval && <div className="basis-full bg-white/60"><JustificationField value={justification} onChange={setJustification} /></div>}
          <button type="button" className={button} onClick={() => setConfirming(null)}>{ui("common.cancel")}</button>
          <button type="button" className={primary} disabled={!!denied || !!running || (approval && !justification.trim())} onClick={() => start(run)}><Undo2 className="h-4 w-4" aria-hidden="true" />{ui("oib.undoTheRun")}</button>
        </div>}
      </li>
    })}</ul>
    <div role="status" aria-live="polite">{undo && !undo.finishedAt && <p className="mt-3 text-sm text-blue-700">{progressText(jobProgress(undo)!)}</p>}</div>
    {(error || result?.error) && <p role="alert" className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800">{error || result?.error}</p>}
    {result?.result && <div className="mt-3 rounded-2xl bg-gray-50 p-4 text-sm text-gray-800">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <strong className="font-medium">{result.result.results.some(r => r.approval)
          ? ui("oib.doneOfTotalChangesUndone", { done: result.result.results.filter(r => r.done).length, total: result.result.results.length, waiting: result.result.results.filter(r => r.approval).length })
          : ui("oib.doneOfTotalChangesUndone2", { done: result.result.results.filter(r => r.done).length, total: result.result.results.length })}</strong>
        <button type="button" className="text-xs text-blue-700 underline" onClick={() => clearJob(result.id)}>{ui("common.dismiss")}</button>
      </div>
      {result.result.run && <p className="mt-1 text-xs">{ui("oib.whatCouldNotBeUndone")}</p>}
      <ul className="mt-2 max-h-48 space-y-0.5 overflow-auto text-xs">{result.result.results.map(r => <li key={`${r.action}${r.id}`} className={r.done ? "" : r.approval ? "text-amber-900" : "text-red-800"}>
        {r.name}: {r.done ? (uiKnown(r.note) ?? (r.action === "removed" ? ui("common.deletedInline") : r.action === "reassigned" ? ui("oib.previousAssignmentsPutBack") : ui("oib.previousVersionRestored"))) : uiKnown(r.error)}
        {r.warning && <span className="block text-amber-800">{uiKnown(r.warning)}</span>}
      </li>)}</ul>
    </div>}
  </div>
}
