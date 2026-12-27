import { featureCall } from "../../lib/feature-api"
import { PATH } from "./api"
import { Verification } from "../cis-hub/Verification"
import { type UiKey, uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Chip } from "~/components/dashboard/tiles"
import { ChangeSetFlow } from "../shared/ChangeSetFlow"
import { type RollbackPreview, formatDate, STATUS_TONE, statusLabel } from "../shared/change-set"
import { cachedCisCatalog } from "../../lib/cis-catalog-cache"
import { cachedCisSettingNames, loadCisSettingNames } from "../../lib/cis-setting-names"
import { benchmarkTitle, diffDefinitionIds, knownBenchmarkName, referenceDisplayName } from "../../../shared/frameworks/cis-display"
import type { SettingNames } from "../../../shared/intune/drift"
import { deploymentActions, getDeployment, listDeployments, rollbackActions, type Deployment, type DeploymentDetail } from "./api"

const tone = (status: Deployment["status"]) => (status === "blocked" ? "danger" : STATUS_TONE[status])
/**
 * The chips of a deployment: rolled back once its rollback is applied, otherwise its own
 * status plus the state of an existing rollback (rejected, failed, or pending review or apply).
 */
export function deploymentState(deployment: Pick<Deployment, "status" | "rollbackChangeSetId" | "rollbackStatus">): { label: string | UiKey; tone: ReturnType<typeof tone>; rollback: { label: UiKey; tone: ReturnType<typeof tone> } | null } {
  if (deployment.rollbackChangeSetId && deployment.rollbackStatus === "applied") return { label: uiSource("cisRemediation.rolledBack"), tone: "neutral", rollback: null }
  const status = deployment.rollbackStatus
  const rollback = !deployment.rollbackChangeSetId ? null
    : status === "rejected" ? { label: uiSource("cisRemediation.rollbackRejected"), tone: "neutral" as const }
      : status === "partial" ? { label: uiSource("cisRemediation.partlyUndone"), tone: "warning" as const }
        : status === "failed" ? { label: uiSource("cisRemediation.rollbackFailed"), tone: "danger" as const }
          : { label: uiSource("cisRemediation.rollbackPending"), tone: "warning" as const }
  return { label: statusLabel(deployment.status), tone: tone(deployment.status), rollback }
}

/**
 * A deployment reference such as "id 1.0.0 Level 1" with the id replaced by the benchmark name:
 * the name stamped on the pack when known, else the known name of a delivered benchmark, else the
 * name in the loaded catalog, else the prettified id. Known benchmarks therefore read the same
 * before and after the catalog loads.
 */
export function deploymentReferenceLabel(reference: string, tenantId: string | undefined, packName?: string | null): string {
  const id = reference.trim().split(/\s+/)[0] ?? ""
  if (!id) return reference
  return referenceDisplayName(reference.trim(), packName?.trim() || knownBenchmarkName(id) || benchmarkTitle(id, cachedCisCatalog(tenantId)?.find(benchmark => benchmark.id === id)?.name))
}

/** The deployment title, naming the benchmark by its display name and kept within the 200 character limit. */
export function remediationTitle(whole: boolean, benchmark: string): string {
  const [verb, noun] = whole ? ["Deploy", "policies"] : ["Remediate", "findings"]
  const name = benchmark.trim().slice(0, 200 - verb.length - noun.length - 2).trim()
  return name ? `${verb} ${name} ${noun}` : `${verb} benchmark ${noun}`
}

/** The titles earlier versions generated before titles named the benchmark. */
const LEGACY_TITLES = new Set(["Deploy benchmark policies", "Remediate benchmark findings"]) // i18n-ignore: stored titles, compared

/**
 * The title a deployment is listed with. Only a title TenuVault generated is built again from the
 * deployment's reference: the legacy defaults, or the exact title the planner makes from this
 * record's reference. A deployment saved before titles named the benchmark then reads like a new
 * one. Any other title, such as one set through the planning route, is shown as stored, and stored
 * records are not changed.
 */
export function deploymentTitle(deployment: Pick<Deployment, "title" | "reference" | "benchmarkName">, tenantId: string | undefined): string {
  const title = deployment.title.trim()
  const reference = deployment.reference.trim()
  if (!reference) return deployment.title
  const whole = title.startsWith("Deploy ")
  const label = deploymentReferenceLabel(reference, tenantId, deployment.benchmarkName)
  // The labels the planner can have used: the one it makes now, the one before catalog names, and the
  // prettified id it falls back to while no name is known.
  const id = reference.split(/\s+/)[0] ?? ""
  const candidates = [label, referenceDisplayName(reference, deployment.benchmarkName?.trim() || null), referenceDisplayName(reference, benchmarkTitle(id))]
  const generated = LEGACY_TITLES.has(title) || candidates.some(candidate => remediationTitle(whole, candidate) === title)
  if (!generated) return deployment.title
  const benchmark = label.trim().slice(0, 200 - remediationTitle(whole, "x").length + 1).trim()
  return whole ? uiText("cisRemediation.deployBenchmarkPolicies", { benchmark }) : uiText("cisRemediation.remediateBenchmarkFindings", { benchmark })
}

/** What a planned deployment does to the tenant, from its planned items: new policies stay unassigned, updates keep the assignments of the policy they change. */
export function deploymentImpactText(items: Deployment["items"]): string {
  const creates = items.filter(item => item.action === "create").length
  const updates = items.filter(item => item.action === "update")
  const assigned = updates.filter(item => item.assignedExposure)
  const parts: string[] = []
  if (creates) parts.push(uiText("cisRemediation.createsCountNewPoliciesWith", { count: creates }))
  if (updates.length) {
    parts.push(uiText("cisRemediation.updatesCountExistingTenantPolicies", { count: updates.length }))
    parts.push(assigned.length
      ? uiText("cisRemediation.countOfThemAreAssigned", { count: assigned.length })
      : uiText("cisRemediation.theyHaveNoAssignmentsRecorded", { count: updates.length }))
  }
  parts.push(uiText("cisRemediation.assignmentsAreNeverCopiedOr"))
  return parts.join(" ")
}

/**
 * Every benchmark deployment of the selected tenant, newest first, read from the
 * main process. A deployment stays reachable after a new assessment, a re-run or
 * navigation, so an applied remediation can still be reviewed and rolled back.
 * `focus` opens a deployment that was just planned and reloads the list.
 */
export function CisRemediationHistory({ tenant, focus, onApplied, onCheck, canRemediate = true }: { onCheck?: (id: string, run: string, rollback: boolean) => void; canRemediate?: boolean; tenant: Tenant; focus: { id: string; at: number; rollback?: RollbackPreview } | null; onApplied?: (at: string) => void }) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  const [deployments, setDeployments] = useState<Deployment[] | null>(null)
  const [error, setError] = useState("")
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<DeploymentDetail | null>(null)
  const [detailError, setDetailError] = useState("")
  const generation = useRef(0)
  const opened = useRef<string | null>(null)
  opened.current = open
  const [names, setNames] = useState<SettingNames>(() => cachedCisSettingNames())
  const rows = useRef(new Map<string, HTMLLIElement>())
  const scrolledFor = useRef<number | null>(null)

  const loadList = useCallback(async () => {
    const current = ++generation.current
    try {
      const result = await listDeployments(tenant)
      if (generation.current === current) { setDeployments(result.deployments); setError("") }
    } catch (e) {
      if (generation.current === current) setError(e instanceof Error ? uiKnown(e.message) : ui("cisRemediation.theRemediationHistoryCouldNot"))
    }
  }, [tenantId])
  const loadDetail = useCallback(async (id: string) => {
    try {
      const result = await getDeployment(tenant, id)
      if (opened.current === id) { setDetail(result); setDetailError("") }
    } catch (e) {
      if (opened.current === id) setDetailError(e instanceof Error ? uiKnown(e.message) : ui("cisRemediation.theDeploymentCouldNotBe"))
    }
  }, [tenantId])

  useEffect(() => { void loadList() }, [loadList, focus?.at])
  useEffect(() => { if (focus) setOpen(focus.id) }, [focus?.at])
  useEffect(() => {
    setDetail(null); setDetailError("")
    if (open) void loadDetail(open)
  }, [open, tenantId])

  // A just planned deployment is scrolled into view once its row is listed.
  useEffect(() => {
    if (!focus || scrolledFor.current === focus.at || !deployments?.some(deployment => deployment.id === focus.id)) return
    scrolledFor.current = focus.at
    rows.current.get(focus.id)?.scrollIntoView?.({ behavior: "smooth", block: "start" })
  }, [focus?.at, deployments])
  const comparison = detail?.rollbackChangeSet?.cisCheck ?? detail?.changeSet?.cisCheck
  useEffect(() => {
    if (comparison && detail?.deployment.runId) onCheck?.(detail.deployment.id, detail.deployment.runId, !!detail.rollbackChangeSet?.cisCheck)
  }, [comparison?.runId, comparison?.state])
  const waiting = (detail?.rollbackChangeSet?.cisCheck ?? detail?.changeSet?.cisCheck)?.state === "pending"
  useEffect(() => {
    if (!open || !waiting) return
    const timer = setInterval(() => void loadDetail(open), 2500)
    return () => clearInterval(timer)
  }, [waiting, open, loadDetail])
  // Settings Catalog differences read by setting and option name once the names are read.
  const credentials = tenant.credentials
  useEffect(() => {
    const operations = [...(detail?.changeSet?.operations ?? []), ...(detail?.rollbackChangeSet?.operations ?? [])]
    const ids = [...new Set(operations.flatMap(operation => operation.diff.flatMap(diffDefinitionIds)))]
    if (!ids.length || !credentials?.tenantId || !credentials.appId) return
    let active = true
    void loadCisSettingNames({ tenantId: credentials.tenantId, appId: credentials.appId }, ids).then(read => { if (active) setNames(read) }).catch(() => undefined)
    return () => { active = false }
  }, [detail, credentials?.tenantId])
  const applied = () => onApplied?.(new Date().toISOString())

  const refresh = () => {
    void loadList()
    if (open) void loadDetail(open)
  }

  return <section aria-labelledby="cis-remediation-history-title" className="mt-5 rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
    <h2 id="cis-remediation-history-title" className="text-xl font-medium tracking-tight">{ui("cisRemediation.remediationHistory")}</h2>
    <p className="mt-2 text-sm text-gray-600">{ui("cisRemediation.benchmarkDeploymentsPlannedForThis")}</p>
    {error && <p role="alert" className="mt-4 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}
    {!deployments && !error && <div className="mt-4 h-12 animate-pulse rounded-2xl bg-gray-100" />}
    {deployments && !deployments.length && <p className="mt-4 text-sm text-gray-500">{ui("cisRemediation.noBenchmarkDeploymentsYetFor")}</p>}
    {deployments && deployments.length > 0 && <ul className="mt-4 divide-y divide-gray-100 rounded-2xl border border-gray-100">
      {deployments.map(deployment => {
        const expanded = open === deployment.id
        const state = deploymentState(deployment)
        const shown = expanded && detail?.deployment.id === deployment.id ? detail : null
        return <li key={deployment.id} ref={element => { if (element) rows.current.set(deployment.id, element); else rows.current.delete(deployment.id) }} className="scroll-mt-6 p-3">
          <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : deployment.id)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-left focus-visible:outline focus-visible:outline-2">
            {expanded ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-gray-900">{deploymentTitle(deployment, tenantId)}</span>
              <span className="block text-xs text-gray-500">{ui("cisRemediation.referenceCreatedAtCountOperations", { count: deployment.items.length, reference: deploymentReferenceLabel(deployment.reference, tenantId, deployment.benchmarkName), createdAt: formatDate(deployment.createdAt) })}</span>
            </span>
            {state.rollback && <Chip tone={state.rollback.tone}>{uiKnown(state.rollback.label)}</Chip>}
            <Chip tone={state.tone}>{uiKnown(state.label)}</Chip>
          </button>
          {expanded && <div className="mt-4 space-y-5 pl-6">
            {deployment.status === "blocked" && <p className="text-sm text-gray-600">{uiKnown(deployment.summary)}</p>}
            {detailError && <p role="alert" className="text-sm text-red-700">{detailError}</p>}
            {!shown && !detailError && deployment.changeSetId && <div className="h-12 animate-pulse rounded-2xl bg-gray-100" />}
            {shown?.deployment.pendingAssignment && <p role="status" className="text-sm">
              {uiKnown("Assignments were not applied. Review them after retrying.")}{" "}
              {canRemediate && shown.changeSet?.status === "applied" && <button className="underline" onClick={async () => {
                try {
                  const { deployment: child } = await featureCall<{ deployment: Deployment }>(PATH, tenant, "assignment-continue", { id: deployment.id, assignmentTitle: ui("oib.manageAssignments") })
                  await loadList()
                  setOpen(child.id)
                } catch (e) { setDetailError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed")) }
              }}>{ui("oib.manageAssignments")}</button>}
            </p>}
            <Verification check={shown?.rollbackChangeSet?.cisCheck ?? shown?.changeSet?.cisCheck} tenant={tenant} id={deployment.id} names={names} rollback={!!shown?.rollbackChangeSet?.cisCheck} refresh={refresh} />
            {shown?.changeSet && <ChangeSetFlow initialRollback={focus?.id === deployment.id ? focus.rollback : undefined} changeSet={shown.changeSet} actions={deploymentActions(tenant, shown.deployment, canRemediate)} tenantName={tenant.name} onChanged={refresh} onApplied={applied} embedded settingNames={names} sourceLabel={deploymentReferenceLabel(shown.deployment.reference, tenantId, shown.deployment.benchmarkName)} intro={<p className="rounded-2xl bg-blue-50 px-4 py-3 text-sm text-gray-800">{shown.changeSet.operations.some(item => item.assignmentBase) ? ui("oib.manageAssignments") : deploymentImpactText(shown.deployment.items)}</p>} rollbackHint={ui("cisRemediation.rollbackChangeSetCreatedReview")} />}
            {shown?.rollbackChangeSet && <div className="space-y-2 border-t border-gray-100 pt-5">
              <p className="text-sm font-medium text-gray-900">{ui("common.rollback")}</p>
              <ChangeSetFlow changeSet={shown.rollbackChangeSet} actions={rollbackActions(tenant, shown.deployment)} tenantName={tenant.name} onChanged={refresh} onApplied={applied} settingNames={names} sourceLabel={deploymentReferenceLabel(shown.deployment.reference, tenantId, shown.deployment.benchmarkName)} />
            </div>}
          </div>}
        </li>
      })}
    </ul>}
  </section>
}
