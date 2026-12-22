import { uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { ASSIGNMENT_ACCESS_CONTEXT, GroupAccessCard, useGroupAccessMissing } from "../GroupAccess"
import { RestoreAccess, useRestoreAccess } from "../RestoreAccess"
import { useEffect, useRef, useState } from "react"
import { AlertTriangle, ArrowRight, CheckCircle2, RefreshCw, Search, Users, XCircle } from "lucide-react"
import { cn } from "~/lib/utils"
import { typeForFolder, type Item } from "../../../shared/intune/registry"
import { assignmentsFor, assignsAnything, excludesFor, mergeAssignments, REPORTS_SET_AS_DIRECT, sameAssignments, targetOfAssignment } from "../../../shared/oib/assignments"
import { deployedConflictPairs, overlappingConflictAssignments } from "../../../shared/oib/conflicts"
import { policyTypeName } from "../../../shared/oib/licensing"
import { OIB_PLATFORMS, type OibAssignMode, type OibAssignmentSnapshot, type OibPlatform, type OibPolicyAssignments, type OibRun } from "../../../shared/oib/types"
import { PlanBadge } from "../UpgradeNote"
import { AssignmentEditor, assignmentReady, assignmentSummary, assignmentTargets, groupNames, newAssignment, specFor, unknownGroups, type AssignmentData } from "./AssignmentEditor"
import { button, card, errorText, listJoin, minutesAgo, oibRequest, PlatformPicker, platformsLabel, primary, Toggle, useOibTenant, versionsLabel, type Selections } from "./common"
import { RunsList } from "./DeployPanel"
import { batchFolders, batchFor, deployToTenant, type BackupRequest, type DeployBatch } from "./deploy-sequence"
import { ActionBar, FlowShell, useFocusOnChange } from "./FlowShell"
import { clearJob, jobProgress, startJob, useBlockingJob, useJobFinished, useOibJob } from "./jobs"
import { LoadProgress, usePlatformLoader } from "./LoadProgress"
import { joinRows, rowKey, StatusBadge, type MatchRow } from "./match-ui"
import { BackupChoice, runSummary, useRecentBackup, warningText, type DeployOutcome } from "./ReviewDeploy"
import { ChangeVersions } from "./Versions"
import { approvalText, JustificationField, useMultiAdminApproval } from "./approvals"
import { ConflictNotice } from "./ConflictNotice"
import { addShownRows, availableScopeFilters, hiddenSelectedCount, policyDisplayName, rowScope, scopeFilterCounts, shownAssignmentRows, type ScopeFilter } from "./ManageAssignmentsRows"

/**
 * Manage assignments: assign deployed OpenIntuneBaseline policies to device and user groups, add
 * groups to what they have or replace their direct assignments. Pro and MSP, like updating
 * policies in place. Every run keeps the previous assignments, so it can be undone.
 */

type Step = "platforms" | "select" | "review"
const STEPS = [{ id: "platforms", label: uiSource("oib.platforms") }, { id: "select", label: uiSource("common.policies") }, { id: "review", label: uiSource("oib.reviewAndAssign") }]
const SCOPE_LABEL = { device: uiSource("oib.devicePolicy"), user: uiSource("oib.userPolicy") } as const
const FILTER_LABEL = { all: uiSource("common.all"), device: uiSource("oib.device"), user: uiSource("common.user"), unmarked: uiSource("oib.unmarked") } as const

/** Deployed OIB policies whose assignments can be managed: matched to one tenant policy of the same type. */
const assignable = (r: MatchRow) => !!r.match.tenant && r.match.tenant.folder === r.policy.folder && (r.match.status === "current" || r.match.status === "outdated" || r.match.status === "newer")

const chosenPlatforms = new Map<string, OibPlatform[]>()

/** One assignment in words, like describeAssignment but in the interface language. */
function assignmentText(assignment: Item, names: Record<string, string>, filters: Record<string, string>): string {
  const target = (assignment.target ?? {}) as Item
  const type = String(target["@odata.type"] ?? "").replace("#microsoft.graph.", "")
  const id = targetOfAssignment(assignment)
  const name = id === "all-devices" ? uiText("common.allDevices") : id === "all-users" ? uiText("common.allUsers") : id ? names[id] ?? id : type || uiText("oib.unknownTarget")
  const filterId = typeof target.deviceAndAppManagementAssignmentFilterId === "string" ? target.deviceAndAppManagementAssignmentFilterId.toLowerCase() : ""
  const filter = filters[filterId] ?? filterId
  const mode = filterId && target.deviceAndAppManagementAssignmentFilterType
  return [
    type === "exclusionGroupAssignmentTarget" ? uiText("oib.excludedGroup", { group: name }) : name,
    mode === "include" ? uiText("oib.filterFilterInclude", { filter }) : mode === "exclude" ? uiText("oib.filterFilterExclude", { filter }) : "",
  ].filter(Boolean).join(", ") + (assignment.intent === "remove" ? ` ${uiText("oib.removeIntent")}` : "")
}

interface Current { policies: OibPolicyAssignments[]; groupNames: Record<string, string>; filterNames: Record<string, string>; groupsReadable: boolean }

export function ManageAssignments({ selections }: { selections: Selections }) {
  const ui = useUiText()
  const { tenant, can, plan } = useOibTenant()
  const job = useOibJob<DeployOutcome[]>(tenant?.tenantId, { kind: "assign", flow: "assign" })
  const [step, setStep] = useState<Step>(job ? "review" : "platforms")
  const [platforms, setPlatformsState] = useState<OibPlatform[]>(() => (tenant && chosenPlatforms.get(tenant.tenantId)) ?? [])
  const loader = usePlatformLoader(tenant, selections, platforms)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState("")
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all")
  const [snapshotRead, setSnapshotRead] = useState<{ key: string; busy: boolean; snapshots: OibAssignmentSnapshot[]; error: string }>({ key: "", busy: false, snapshots: [], error: "" })
  const stale = useRef(false)
  const rows = joinRows(loader.loaded).filter(assignable)
  const snapshotTargets = loader.loaded.map(({ catalog, comparison }) => ({
    catalog,
    items: catalog.policies.flatMap(policy => {
      const match = comparison.matches.find(item => item.source === policy.source)
      return match?.tenant && match.tenant.folder === policy.folder && ["current", "outdated", "newer"].includes(match.status)
        ? [{ source: policy.source, targetId: match.tenant.id }]
        : []
    }),
  }))
  const snapshotKey = JSON.stringify(snapshotTargets.map(({ catalog, items }) => [catalog.platform, catalog.commit, catalog.tag, items]))
  const allPolicies = loader.loaded.flatMap(({ catalog }) => catalog.policies)
  const deployedOibIds = new Set(loader.loaded.flatMap(({ catalog, comparison }) => {
    const deployedSources = new Set(comparison.matches.filter(match => match.status !== "missing").map(match => match.source))
    return catalog.policies.filter(policy => policy.oibId && deployedSources.has(policy.source)).map(policy => policy.oibId!)
  }))
  const currentConflicts = deployedConflictPairs(allPolicies, deployedOibIds)
  const conflictTargets = loader.loaded.flatMap(({ catalog, comparison }) => catalog.policies.flatMap(policy => {
    const match = comparison.matches.find(item => item.source === policy.source)
    return policy.oibId && match?.tenant && match.status !== "missing"
      ? [{ oibId: policy.oibId, source: policy.source, targetId: match.tenant.id, platform: catalog.platform, commit: catalog.commit, tag: catalog.tag }]
      : []
  })).filter((target, index, targets) => currentConflicts.some(pair => pair.first.oibId === target.oibId || pair.second.oibId === target.oibId)
    && targets.findIndex(other => other.oibId === target.oibId) === index)
  const resolvedConflictIds = new Set(conflictTargets.map(target => target.oibId.toUpperCase()))
  const unresolvedConflictIds = [...new Set(currentConflicts.flatMap(pair => [pair.first.oibId, pair.second.oibId])
    .filter(id => !resolvedConflictIds.has(id.toUpperCase())))]
  const conflictTargetKey = JSON.stringify([conflictTargets.map(({ oibId, source, targetId, platform, commit, tag }) => [oibId, source, targetId, platform, commit, tag]), unresolvedConflictIds])
  const conflictTargetsRef = useRef({ targets: conflictTargets, unresolved: unresolvedConflictIds })
  conflictTargetsRef.current = { targets: conflictTargets, unresolved: unresolvedConflictIds }
  const [conflictRead, setConflictRead] = useState<{ key: string; busy: boolean; assignments: Map<string, Item[]>; groupNames: Record<string, string>; error: string }>({
    key: "", busy: false, assignments: new Map(), groupNames: {}, error: "",
  })
  const allowed = can("replaceRestore")
  const accessMissing = useGroupAccessMissing(tenant, null)

  useEffect(() => {
    const { targets, unresolved } = conflictTargetsRef.current
    if (!tenant || !targets.length) {
      setConflictRead({ key: conflictTargetKey, busy: false, assignments: new Map(), groupNames: {},
        error: unresolved.length ? ui("oib.couldNotIdentifyASingleDeployed", { count: unresolved.length, unresolved: unresolved.join(", ") }) : "" })
      return
    }
    let active = true
    setConflictRead({ key: conflictTargetKey, busy: true, assignments: new Map(), groupNames: {}, error: "" })
    const batches = new Map<OibPlatform, typeof targets>()
    for (const target of targets) batches.set(target.platform, [...(batches.get(target.platform) ?? []), target])
    void Promise.all([...batches].map(async ([platform, items]) => {
      const { commit, tag } = items[0]!
      const result = await oibRequest<{ policies: OibPolicyAssignments[]; groupNames: Record<string, string> }>({
        action: "oib-assignments-read", tenantId: tenant.tenantId, appId: tenant.appId, platform, commit, ...(tag ? { tag } : {}),
        items: items.map(({ source, targetId }) => ({ source, targetId })),
      })
      return { result, items }
    })).then(parts => {
      if (!active) return
      const assignments = new Map<string, Item[]>()
      const groupNames = Object.assign({}, ...parts.map(part => part.result.groupNames))
      const errors = [...unresolved.map(id => ui("oib.couldNotIdentifyASingle", { id })), ...parts.flatMap(part => part.items.flatMap(target => {
        const policy = part.result.policies.find(item => item.source === target.source && item.targetId === target.targetId)
        if (policy?.error) return [`${policy.name}: ${uiKnown(policy.error)}`]
        if (!policy?.assignments) return [ui("oib.idAssignmentsWereNotReturned", { id: target.oibId })]
        assignments.set(target.oibId, policy.assignments)
        return []
      }))]
      setConflictRead({ key: conflictTargetKey, busy: false, assignments, groupNames, error: errors.join(" ") })
    }).catch(error => {
      if (active) setConflictRead({ key: conflictTargetKey, busy: false, assignments: new Map(), groupNames: {}, error: errorText(error, ui("oib.thePolicyConflictAssignmentsCould")) })
    })
    return () => { active = false }
  }, [tenant?.tenantId, tenant?.appId, conflictTargetKey])

  useEffect(() => {
    if (!loader.settled || !tenant || !snapshotTargets.length) return
    let active = true
    setSnapshotRead({ key: snapshotKey, busy: true, snapshots: [], error: "" })
    void Promise.all(snapshotTargets.map(({ catalog, items }) => oibRequest<OibAssignmentSnapshot>({
      action: "oib-assignment-snapshot",
      tenantId: tenant.tenantId,
      appId: tenant.appId,
      platform: catalog.platform,
      commit: catalog.commit,
      ...(catalog.tag ? { tag: catalog.tag } : {}),
      items,
    }))).then(snapshots => {
      if (active) setSnapshotRead({ key: snapshotKey, busy: false, snapshots, error: "" })
    }).catch(error => {
      if (active) setSnapshotRead({ key: snapshotKey, busy: false, snapshots: [], error: errorText(error, ui("oib.assignmentStatusCouldNotBe")) })
    })
    return () => { active = false }
  }, [tenant?.tenantId, tenant?.appId, loader.settled, snapshotKey])

  // After a reload, drop selections that are no longer deployed.
  useEffect(() => {
    if (loader.busy || !loader.settled) return
    const open = new Set(rows.map(rowKey))
    setSelected(s => { const next = new Set([...s].filter(k => open.has(k))); return next.size === s.size ? s : next })
  }, [loader.status])

  if (!tenant) return null
  const setPlatforms = (value: OibPlatform[]) => {
    chosenPlatforms.set(tenant.tenantId, value); setPlatformsState(value)
    setSelected(s => new Set([...s].filter(k => value.includes(k.split("\n")[0] as OibPlatform))))
  }
  const running = !!job && !job.finishedAt
  const refresh = () => { stale.current = false; loader.start() }
  const compare = () => { if (!accessMissing) { setStep("select"); refresh() } }
  const toSelect = () => !platforms.length ? setStep("platforms") : stale.current || (!loader.busy && !loader.loaded.length && !loader.failed.length) ? compare() : setStep("select")
  const goTo = (next: string) => {
    if (step === "review" && job?.finishedAt) clearJob(job.id)
    if (next === "select") toSelect()
    else setStep(next as Step)
  }
  const chosen = rows.filter(r => selected.has(rowKey(r)))
  const scopeFilters = availableScopeFilters(rows)
  const activeScopeFilter = scopeFilters.includes(scopeFilter) ? scopeFilter : "all"
  const counts = scopeFilterCounts(rows)
  const shownRows = shownAssignmentRows(rows, activeScopeFilter, search)
  const hidden = hiddenSelectedCount(selected, rows, shownRows)
  const batches = loader.loaded.map(({ catalog }) => batchFor(catalog, chosen.filter(r => r.platform === catalog.platform).map(r => ({ source: r.policy.source, mode: "update" as const, targetId: r.match.tenant!.id, targetName: r.match.tenant!.name })))).filter(b => b.items.length)
  const loading = loader.busy || (loader.failed.length > 0 && !loader.loaded.length)
  const toggle = (r: MatchRow) => setSelected(s => { const next = new Set(s); next.has(rowKey(r)) ? next.delete(rowKey(r)) : next.add(rowKey(r)); return next })

  const description = step === "platforms" ? ui("oib.assignDeployedOpenintunebaselinePoliciesTo")
    : step === "select" && loader.loaded.length ? ui("oib.deployedPoliciesMatchedToOpenintunebaseline", { versions: versionsLabel(loader.loaded.map(l => l.catalog)) }) : undefined

  return <>
    <FlowShell title={ui("common.assignments")} steps={STEPS} step={step} onStep={goTo} locked={loader.busy || running} description={description}>
      {step === "platforms" && <>
        <PlatformPicker value={platforms} onChange={setPlatforms} />
        <ChangeVersions platforms={platforms} />
        {accessMissing && <GroupAccessCard key={tenant.tenantId} tenant={tenant} context={uiKnown(ASSIGNMENT_ACCESS_CONTEXT)} />}
        <ActionBar summary={accessMissing ? ui("oib.groupAccessIsNeededFirst") : platforms.length ? ui("oib.platformsSelected", { platforms: platformsLabel(platforms) }) : ui("oib.selectAtLeastOnePlatform")}>
          <button type="button" className={primary} disabled={!platforms.length || accessMissing} onClick={compare}>{ui("oib.findDeployedPolicies")}<ArrowRight className="h-4 w-4" aria-hidden="true" /></button>
        </ActionBar>
      </>}

      {step === "select" && (loading ? <>
        <LoadProgress loader={loader} platforms={platforms} selections={selections} />
        <ActionBar status={loader.line} back={{ onClick: () => goTo("platforms") }} />
      </> : <>
        {loader.failed.length > 0 && <div className="mb-5"><LoadProgress loader={loader} platforms={loader.failed} selections={selections} /></div>}
        {currentConflicts.length > 0 && <div className="mb-4 space-y-3">
          {conflictRead.key === conflictTargetKey && conflictRead.busy && <p role="status" className="text-sm text-gray-600 text-pretty">{ui("oib.checkingAssignmentsForConflictingPolicies")}</p>}
          {conflictRead.key === conflictTargetKey && !conflictRead.busy && conflictRead.error && <p role="alert" className="rounded-2xl bg-red-50 p-4 text-sm text-red-800 text-pretty">{ui("oib.couldNotFullyCheckAssignment", { error: conflictRead.error })}</p>}
          {conflictRead.key === conflictTargetKey && <ConflictNotice entries={overlappingConflictAssignments(currentConflicts, conflictRead.assignments).map(({ conflict, targets }) => ({
            conflict,
            detail: ui("oib.bothTargetTargets", { targets: targets.map(target => target === "all-users" ? ui("common.allUsers") : target === "all-devices" ? ui("common.allDevices") : conflictRead.groupNames[target.slice("group:".length)] ?? ui("oib.theSameGroup")).join(", ") }),
          }))} title={ui("oib.conflictingPoliciesShareAssignedTargets")} />}
        </div>}
        {snapshotRead.key === snapshotKey && snapshotRead.busy && <p role="status" className="mb-3 text-sm text-gray-600 text-pretty">{ui("oib.savingTheAssignmentStatusFor")}</p>}
        {snapshotRead.key === snapshotKey && snapshotRead.error && <p role="alert" className="mb-3 rounded-2xl bg-red-50 p-4 text-sm text-red-800 text-pretty">{ui("oib.errorTheOverviewWillKeep", { error: snapshotRead.error })}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <p className="flex-1 text-sm text-gray-600 text-pretty">{ui("oib.countDeployedOibPoliciesFound", { count: rows.length })}</p>
          <button type="button" className={button} onClick={compare}><RefreshCw className="h-4 w-4" aria-hidden="true" />{ui("common.compareAgain")}</button>
        </div>
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-80"><Search className="absolute left-4 top-3 h-4 w-4 text-gray-400" aria-hidden="true" /><input aria-label={ui("oib.searchPolicies")} value={search} onChange={e => setSearch(e.target.value)} placeholder={ui("oib.searchPolicies2")} className="h-10 w-full rounded-full border border-gray-200 bg-white pl-10 pr-4 text-sm" /></div>
          <div className="flex flex-wrap gap-2" role="group" aria-label={ui("oib.filterPolicies")}>
            {scopeFilters.map(f => <button key={f} type="button" aria-pressed={activeScopeFilter === f} onClick={() => setScopeFilter(f)} className={cn("rounded-full border px-4 py-2 text-sm transition-colors", activeScopeFilter === f ? "border-transparent bg-primary text-primary-foreground" : "border-gray-200 text-gray-600 hover:bg-gray-50")}>{ui(FILTER_LABEL[f])} ({counts[f]})</button>)}
          </div>
        </div>
        <ul className="mt-4 divide-y divide-gray-100 overflow-hidden rounded-2xl bg-gray-50">{shownRows.map(r => {
          const scope = rowScope(r)
          const name = policyDisplayName(r)
          return <li key={rowKey(r)} className="flex items-start gap-3 p-3 text-sm">
            <input type="checkbox" aria-label={ui("oib.selectName", { name })} checked={selected.has(rowKey(r))} onChange={() => toggle(r)} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-gray-900 text-pretty">{name}<span className="ml-2 text-xs text-gray-500">{OIB_PLATFORMS[r.platform].label} · {uiKnown(policyTypeName(r.policy.policyType))}</span></p>
              <div className="mt-1 flex flex-wrap items-center gap-2"><StatusBadge match={r.match} /><span className="rounded-full bg-white px-2 py-0.5 text-xs text-gray-600">{scope ? ui(SCOPE_LABEL[scope]) : ui("oib.notMarkedAsDeviceOr")}</span></div>
            </div>
          </li>
        })}{!shownRows.length && <li className="p-6 text-center text-sm text-gray-500">{rows.length ? ui("oib.noPoliciesMatchYourFilters") : ui("oib.noDeployedOpenintunebaselinePoliciesWere")}</li>}</ul>
        <ActionBar summary={chosen.length ? hidden ? ui("oib.countSelectedHiddenHiddenBy", { count: chosen.length, hidden }) : ui("common.countSelected", { count: chosen.length }) : ui("oib.selectThePoliciesToAssign")}
          status={loader.line} back={{ onClick: () => goTo("platforms") }}>
          <button type="button" className={button} disabled={!selected.size} onClick={() => setSelected(new Set())}>{ui("oib.clearSelection")}</button>
          <button type="button" className={button} disabled={!shownRows.length || shownRows.every(r => selected.has(rowKey(r)))} onClick={() => setSelected(s => addShownRows(s, shownRows))}>{ui("oib.selectAllCount", { count: shownRows.length })}</button>
          <button type="button" className={primary} disabled={!batches.length || !allowed} onClick={() => setStep("review")}>{ui("oib.reviewAssignmentChangesCount", { count: chosen.length })}{plan && !allowed && <PlanBadge feature="replaceRestore" />}<ArrowRight className="h-4 w-4" aria-hidden="true" /></button>
        </ActionBar>
      </>)}

      {step === "review" && <ReviewAssign batches={batches} onBack={toSelect} onFinished={() => platforms.length && refresh()}
        next={[{ label: ui("oib.backToThePolicies"), onClick: toSelect, primary: true }, { label: ui("common.done"), onClick: () => { setSelected(new Set()); setStep("platforms") } }]} />}
    </FlowShell>
    {step !== "platforms" && <section className={cn(card, "mt-5")} aria-label={ui("oib.assignmentRuns")}><RunsList tenant={tenant} flow="assign" onChanged={() => { if (step === "select" || job) refresh(); else stale.current = true }} empty={ui("oib.noAssignmentChangesInThis")} /></section>}
  </>
}

/** What the last assignment change of a tenant was started with, so a failed backup can be retried. */
const attempts = new Map<string, { batches: DeployBatch[]; choice: BackupRequest["mode"]; assignment: AssignmentData; mode: OibAssignMode }>()

/** The review and run of an assignment change; exported for its tests. */
export function ReviewAssign({ batches: given, onBack, onFinished, next }: { batches: DeployBatch[]; onBack: () => void; onFinished: () => void; next: Array<{ label: string; onClick: () => void; primary?: boolean }> }) {
  const ui = useUiText()
  const { tenant } = useOibTenant()
  const job = useOibJob<DeployOutcome[]>(tenant?.tenantId, { kind: "assign", flow: "assign" })
  const blocking = useBlockingJob(tenant?.tenantId, "assign")
  const [retry, setRetry] = useState<DeployBatch[] | null>(null)
  const batches = retry ?? given
  const [phase, setPhase] = useState<"review" | "confirm">("review")
  const [assignment, setAssignment] = useState<AssignmentData>(() => newAssignment())
  const [groupReadAttempt, setGroupReadAttempt] = useState(0)
  const accessMissing = useGroupAccessMissing(tenant, assignment.readable)
  const [mode, setMode] = useState<OibAssignMode>("add")
  const [choice, setChoice] = useState<BackupRequest["mode"] | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const approval = useMultiAdminApproval(tenant?.tenantId, !job)
  const [justification, setJustification] = useState("")
  const [error, setError] = useState("")
  const [current, setCurrent] = useState<{ key: string; loading: boolean; value: Current | null; error: string }>({ key: "", loading: true, value: null, error: "" })
  const folders = batchFolders(batches)
  const backup = useRecentBackup(tenant, folders)
  const view = job ? job.finishedAt ? "result" : "running" : phase
  const headingRef = useFocusOnChange<HTMLHeadingElement>(view)
  useJobFinished(job, onFinished)
  // Changing assignments writes policies like a restore, so missing restore access is added here, as at the first restore.
  const credentials = tenant ? { tenantId: tenant.tenantId, appId: tenant.appId } : undefined
  const access = useRestoreAccess(credentials, !job && folders.length > 0)
  const accessIssues = access.issuesFor(folders)
  const selectionKey = batches.map(b => `${b.platform}:${b.items.map(i => i.targetId).join(",")}`).join("|")

  // The current assignments of the selection, read once per selection; a newer selection drops an older answer.
  useEffect(() => {
    if (!tenant || !batches.length || job) return
    let live = true
    setCurrent({ key: selectionKey, loading: true, value: null, error: "" })
    Promise.all(batches.map(b => oibRequest<Current>({ action: "oib-assignments-read", tenantId: tenant.tenantId, appId: tenant.appId, platform: b.platform, commit: b.commit, ...(b.tag ? { tag: b.tag } : {}), items: b.items.map(i => ({ source: i.source, targetId: i.targetId })) })))
      .then(parts => {
        if (!live) return
        const groupsReadable = parts.every(p => p.groupsReadable)
        if (!groupsReadable) setAssignment(data => ({ ...data, readable: false }))
        setCurrent({ key: selectionKey, loading: false, error: "", value: {
          policies: parts.flatMap(p => p.policies),
          groupNames: Object.assign({}, ...parts.map(p => p.groupNames)), filterNames: Object.assign({}, ...parts.map(p => p.filterNames)),
          groupsReadable,
        } })
      })
      .catch(e => live && setCurrent({ key: selectionKey, loading: false, value: null, error: errorText(e, ui("oib.theCurrentAssignmentsCouldNot")) }))
    return () => { live = false }
  }, [tenant?.tenantId, tenant?.appId, selectionKey, !!job, groupReadAttempt])

  if (!tenant) return null
  const items = batches.flatMap(b => b.items.map(i => ({ ...i, platform: b.platform })))
  const targets = assignmentTargets(items)
  const spec = specFor(assignment, targets)
  const storage = !!tenant.storageAccountName
  const fallback: BackupRequest["mode"] = !storage ? "none" : backup.usable ? "reuse" : "new"
  const backupMode = !storage ? "none" : choice === "reuse" && !backup.usable ? fallback : choice ?? fallback
  const request: BackupRequest = backupMode === "reuse" ? { mode: backupMode, folder: backup.recent!.folder } : { mode: backupMode }
  const known = current.key === selectionKey ? current.value : null
  const names = { ...known?.groupNames, ...assignment.names }
  const filterNames = { ...known?.filterNames, ...Object.fromEntries(Object.values(spec.filters).flatMap(f => f?.name ? [[f.id, f.name]] : [])) }
  const removeAll = mode === "replace" && !assignsAnything(spec)
  const blockedReason = accessIssues.length ? ui("oib.addRestoreAccessFirst")
    : accessMissing ? ui("oib.groupAccessIsNeededFirst")
    : assignment.checking ? ui("oib.checkingGroupsInTenantName", { tenantName: tenant.name })
    : unknownGroups(assignment, targets).length ? ui("oib.removeTheGroupsThatWere")
    : mode === "add" && !assignsAnything(spec) ? ui("oib.addAtLeastOneDevice") : ""
  // The state decides, the reason above only explains it.
  const blocked = accessIssues.length > 0 || !!accessMissing || assignment.checking || unknownGroups(assignment, targets).length > 0 || (mode === "add" && !assignsAnything(spec))
  const ready = !blocked && assignmentReady(assignment, targets) && !current.loading && !!known
  const unreadable = known?.policies.filter(p => p.error) ?? []
  const title = (text: string) => <h3 ref={headingRef} tabIndex={-1} className="scroll-mt-6 text-lg font-medium text-gray-900 outline-none text-balance tracking-tight leading-tight">{text}</h3>

  /** Each selected policy now and after the change, computed here the way the main process will. */
  const preview = items.map(item => {
    const live = known?.policies.find(p => p.targetId === item.targetId)
    // Intune reports policy set assignments of app protection as direct, so replacing them is refused (see the main process).
    const appProtection = REPORTS_SET_AS_DIRECT.has(item.folder ?? "")
    const blocked = appProtection && (mode === "replace" || ((!!live?.assignments?.length || !!live?.inherited) && excludesFor(item.scope, spec, item.folder).length > 0))
    const plan = assignmentsFor({ folder: item.folder ?? "", scope: item.scope, exclusionsUnsupported: typeForFolder(item.folder ?? "")?.exclusionsUnsupported }, item.platform, spec)
    const planned = plan.assignments
    // As in the main process: a replace leaves a policy alone when it would lose its assignments only because its type takes no All users or All devices.
    const builtInOnly = mode === "replace" && !!plan.builtInOnlyUnsupported
    // As in the main process: app protection never adds a group a policy set already targets.
    const additions = appProtection ? planned.filter(entry => !live?.inheritedGroups?.includes(String((entry.target as Item | undefined)?.groupId ?? "").toLowerCase())) : planned
    const after = live?.assignments && !blocked && !builtInOnly ? mode === "replace" ? planned : mergeAssignments(live.assignments, additions, { keepExisting: appProtection }) : undefined
    return { item, live, after, blocked, builtInOnly, unchanged: !!live?.assignments && !!after && sameAssignments(live.assignments, after) }
  })
  const changing = preview.filter(p => p.after && !p.unchanged).length
  const describe = (list: Item[]) => list.length ? list.map(a => assignmentText(a, names, filterNames)).join("; ") : ui("oib.notAssigned")

  function start() {
    setError("")
    // Only policies the review read and that change are sent, each with the assignments it showed.
    const reviewed = new Map(preview.filter(p => p.live?.assignments && p.after && !p.unchanged).map(p => [p.item.targetId!, { expected: p.live!.assignments!, after: p.after! }]))
    const sending = batches.map(b => ({ ...b, items: b.items.filter(i => reviewed.has(i.targetId!)) })).filter(b => b.items.length)
    try {
      void startJob<DeployOutcome[]>({ tenantId: tenant!.tenantId, tenantName: tenant!.name, kind: "assign", flow: "assign", label: ui("oib.changingAssignmentsInTenantName", { tenantName: tenant!.name }) }, async context => {
        const outcomes: DeployOutcome[] = []
        const results = await deployToTenant(sending, { backup: request, storage }, async (batch, backupRequest) => {
          context.update({ detail: batches.length > 1 ? `${tenant!.name}, ${OIB_PLATFORMS[batch.platform].label}` : undefined })
          const run = await oibRequest<OibRun>({ action: "oib-assign", tenantId: tenant!.tenantId, appId: tenant!.appId, storageAccountName: tenant!.storageAccountName,
            ...(justification.trim() ? { justification: justification.trim() } : {}),
            platform: batch.platform, commit: batch.commit, ...(batch.tag ? { tag: batch.tag } : {}), items: batch.items.map(i => ({ source: i.source, targetId: i.targetId, ...reviewed.get(i.targetId!) })), mode,
            // Only the filters this platform's policies use, so a stale filter of another platform cannot stop it.
            assignments: specFor(assignment, assignmentTargets(batch.items.map(i => ({ ...i, platform: batch.platform })))), backup: backupRequest })
          outcomes.push({ tenantId: tenant!.tenantId, tenantName: tenant!.name, platform: batch.platform, run, backup: backupRequest })
          context.setResult([...outcomes])
          return run
        })
        return results.map(r => ({ ...r, tenantId: tenant!.tenantId, tenantName: tenant!.name }))
      })
      attempts.set(tenant!.tenantId, { batches, choice: backupMode, assignment, mode })
      setPhase("review"); setAcknowledged(false); setRetry(null)
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (view === "running" || view === "result") {
    const outcomes = job!.result ?? []
    const notDone = outcomes.filter(o => !o.run)
    const backupFailed = view === "result" && !job!.error && notDone.some(o => o.backupFailed)
    const attempt = backupFailed ? attempts.get(tenant.tenantId) : undefined
    const again = attempt ? attempt.batches.filter(b => notDone.some(o => o.platform === b.platform)) : []
    const heading = view === "running" ? job!.label : backupFailed && notDone.length === outcomes.length ? ui("oib.nothingWasChangedTheBackup") : job!.error ? ui("oib.assignmentChangeStopped") : outcomes.some(o => o.error || o.run?.failed.length) ? ui("oib.assignmentChangeFinishedWithProblems") : ui("oib.assignmentChangeFinished")
    return <div>
      {title(heading)}
      {view === "running" && <p className="mt-2 text-sm text-gray-600 text-pretty">{ui("oib.youCanLeaveThisPage")}</p>}
      <AssignResult outcomes={outcomes} />
      <ActionBar status={jobProgress(job)} error={job!.error}>
        {view === "result" && again.length > 0 && <button type="button" className={primary} onClick={() => { setRetry(again); setChoice(attempt!.choice); setAssignment(attempt!.assignment); setMode(attempt!.mode); setAcknowledged(false); setPhase("review"); clearJob(job!.id) }}>{ui("common.tryAgain")}</button>}
        {view === "result" && next.map(action => <button key={action.label} type="button" className={action.primary && !again.length ? primary : button} onClick={() => { action.onClick(); clearJob(job!.id) }}>{action.label}</button>)}
      </ActionBar>
    </div>
  }

  if (view === "confirm") {
    const change = { count: changing, tenant: tenant.name, assignments: assignmentSummary(assignment, targets).join("; ") }
    const unchanged = preview.length - changing
    const sentences = [
      removeAll ? ui("oib.removeEveryDirectAssignmentOf", change)
        : mode === "add" ? ui("oib.addGroupsToTheAssignments", change)
        : ui("oib.replaceTheDirectAssignmentsOf", change),
      unchanged ? ui("oib.countPoliciesAreAlreadyAssigned", { count: unchanged }) : "",
      ui("oib.assignmentsThatComeFromA"),
      backupMode === "reuse" ? ui("oib.noNewBackupTheComplete", { age: minutesAgo(backup.recent!.ageMinutes), folder: backup.recent!.folder })
        : backupMode === "new" ? ui("oib.firstBackUpThePolicy")
        : ui("oib.noBackupIsTakenUndo"),
    ].filter(Boolean)
    return <div>
      {title(ui("oib.confirmTheAssignmentChange"))}
      <ul className="mt-4 space-y-2 rounded-2xl bg-gray-50 p-5 text-sm text-gray-800">{sentences.map(s => <li key={s}>{s}</li>)}</ul>
      {mode === "replace" && <div className="mt-5"><Toggle checked={acknowledged} onChange={setAcknowledged} label={removeAll ? ui("oib.iUnderstandThesePoliciesStop") : ui("oib.iUnderstandTheCurrentDirect")}>
        {ui("oib.devicesAndUsersThatLose")}
      </Toggle></div>}
      {approval && <div className="mt-5"><JustificationField value={justification} onChange={setJustification} /></div>}
      <ActionBar summary={blocking ? ui("oib.jobIsStillRunningWait", { job: blocking.label }) : undefined} error={error} back={{ label: ui("oib.backToTheReview"), onClick: () => setPhase("review") }}>
        <button type="button" className={primary} disabled={!!blocking || !ready || !changing || (mode === "replace" && !acknowledged) || (approval && !justification.trim())} onClick={start}><Users className="h-4 w-4" aria-hidden="true" />{backupMode === "new" ? ui("oib.backUpAndAssign") : removeAll ? ui("oib.removeAssignments") : ui("oib.assign")}</button>
      </ActionBar>
    </div>
  }

  return <div>
    {title(ui("oib.reviewTheAssignments"))}
    <fieldset className="mt-4">
      <legend className="text-sm font-medium text-gray-800">{ui("oib.whatToDo")}</legend>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">{([["add", ui("oib.addToTheCurrentAssignments"), ui("oib.keepsWhatThePoliciesAre")], ["replace", ui("oib.replaceTheCurrentAssignments"), ui("oib.theDirectAssignmentsOfThe")]] as const).map(([value, label, text]) =>
        <label key={value} className={cn("flex cursor-pointer items-start gap-3 rounded-2xl border p-4 text-sm", mode === value ? "border-primary bg-blue-50/60" : "border-gray-200")}>
          <input type="radio" name="oib-assign-mode" checked={mode === value} onChange={() => setMode(value)} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
          <span><span className="font-medium text-gray-900">{label}</span><span className="mt-1 block text-xs leading-5 text-gray-600">{text}</span></span>
        </label>)}</div>
    </fieldset>
    <section className="mt-5 rounded-2xl border border-gray-200 p-4" aria-label={ui("oib.groups")}>
      <AssignmentEditor state={{ tenant, data: assignment, update: setAssignment }} targets={targets} accessMissing={accessMissing}
        accessContext={uiKnown(ASSIGNMENT_ACCESS_CONTEXT)} onRecheck={() => setGroupReadAttempt(attempt => attempt + 1)} />
    </section>
    <section className="mt-5" aria-labelledby="oib-assign-preview">
      <h4 id="oib-assign-preview" className="text-sm font-medium text-gray-800 text-balance">{ui("oib.currentAndNewAssignments")}</h4>
      {current.loading ? <p role="status" className="mt-2 text-sm text-gray-500 text-pretty">{ui("oib.readingTheCurrentAssignments")}</p>
        : current.error ? <p role="alert" className="mt-2 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800 text-pretty">{current.error}</p>
        : <ul className="mt-2 max-h-96 divide-y divide-gray-100 overflow-auto rounded-2xl bg-gray-50 text-sm">{preview.map(({ item, live, after, unchanged, blocked, builtInOnly }) => <li key={item.targetId} className="p-3">
          <p className="text-gray-900 text-pretty">{live?.name ?? item.targetName ?? item.name}<span className="ml-2 text-xs text-gray-500">{item.scope ? ui(SCOPE_LABEL[item.scope]) : ui("oib.notMarked")}</span></p>
          {live?.error ? <p className="mt-1 text-xs text-red-800 text-pretty">{ui("oib.errorItIsLeftUnchanged", { error: uiKnown(live.error) })}</p> : builtInOnly ? <p className="mt-1 text-xs text-amber-800 text-pretty">{ui("oib.thisPolicyTypeTakesNo")}</p> : blocked ? <p className="mt-1 text-xs text-amber-800 text-pretty">{mode === "replace" ? ui("oib.replaceIsNotAvailableFor") : ui("oib.excludedGroupsCannotBeAdded")}</p> : <>
            <p className="mt-1 text-xs text-gray-600 text-pretty">{live?.inherited
              ? ui("oib.nowAssignmentsAndCountAssignments", { assignments: describe(live.assignments ?? []), count: live.inherited })
              : ui("oib.nowAssignments", { assignments: describe(live?.assignments ?? []) })}</p>
            <p className={cn("mt-0.5 text-xs", unchanged ? "text-gray-500" : "text-gray-900")}>{unchanged ? ui("common.noChange") : ui("oib.afterAssignments", { assignments: describe(after ?? []) })}</p>
          </>}
        </li>)}</ul>}
      {known && !known.groupsReadable && <p className="mt-2 text-xs text-gray-500 text-pretty">{ui("oib.groupNamesCannotBeRead")}</p>}
      {unreadable.length > 0 && <p className="mt-2 text-xs text-amber-800 text-pretty">{ui("oib.countPoliciesCouldNotBe", { count: unreadable.length })}</p>}
    </section>
    {credentials && accessIssues.length > 0 && <div className="mt-5"><RestoreAccess credentials={credentials} issues={accessIssues} checking={access.checking} error={access.error} onCheck={() => access.refresh(true)} /></div>}
    <div className="mt-5"><BackupChoice storage={storage} backup={backup} mode={backupMode} onChoose={setChoice} kind="assign" skip={ui("oib.undoPutsBackThePrevious")} /></div>
    <ActionBar summary={blocked ? blockedReason : [ui("common.countPolicies", { count: items.length }), known ? ui("oib.countWouldChange", { count: changing }) : "", removeAll ? ui("oib.everyDirectAssignmentRemoved") : ""].filter(Boolean).join(", ")} status={backup.loading ? ui("oib.checkingTheLatestBackup") : null} error={error}
      back={{ label: ui("oib.changeSelection"), onClick: () => { setRetry(null); onBack() } }}>
      <button type="button" className={primary} disabled={!ready || !changing || backup.loading} onClick={() => {
        setAcknowledged(false); setPhase("confirm")
        if (approval && !justification.trim()) setJustification(`OpenIntuneBaseline assignment change: ${changing} ${changing === 1 ? "policy" : "policies"}`) // i18n-ignore: justification sent to Intune
      }}>{ui("common.continue")}</button>
    </ActionBar>
  </div>
}

/** Per platform: the policies whose assignments changed, were left alone or failed. */
function AssignResult({ outcomes }: { outcomes: DeployOutcome[] }) {
  const ui = useUiText()
  return <div className="mt-4 space-y-3">{outcomes.map((outcome, index) => {
    const { run, error } = outcome
    const name = `${outcome.tenantName}, ${OIB_PLATFORMS[outcome.platform].label}`
    if (error || !run) return <div key={index} role="alert" className="flex items-start gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-800"><XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><p><strong className="font-medium">{name}:</strong> {uiKnown(error) ?? ui("oib.noResult")}</p></div>
    const list = [
      ...(run.reassigned ?? []).filter(r => r.pending).map(r => ({ text: `${ui("oib.nameOutcomeUnknownCheckThe", { name: r.name })}${warningText(r.warnings)}`, tone: "text-amber-900" })),
      ...(run.reassigned ?? []).filter(r => !r.pending).map(r => ({ text: `${!r.assignment ? ui("oib.nameAssignmentsRemoved", { name: r.name })
        : r.assignment.exclude ? ui("oib.nameAssignedCountTargetsExcluded", { name: r.name, count: r.assignment.include, excluded: r.assignment.exclude })
        : ui("oib.nameAssignedCountTargets", { name: r.name, count: r.assignment.include })}${warningText(r.warnings)}`, tone: "" })),
      ...(run.skipped ?? []).map(s => ({ text: `${s.name}: ${uiKnown(s.reason)}`, tone: "text-gray-600" })),
      ...(run.approvals ?? []).map(a => ({ text: approvalText(a), tone: "text-amber-900" })),
      ...run.failed.map(f => ({ text: `${f.name}: ${uiKnown(f.error)}`, tone: "text-red-800" })),
    ]
    const attention = run.failed.length || run.approvals?.length
    return <div key={index} className={cn("rounded-2xl p-4 text-sm", attention ? "bg-amber-50 text-amber-950" : "bg-green-50 text-green-950")}>
      <p className="flex items-center gap-2 font-medium text-pretty">{attention ? <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4 shrink-0 text-green-700" aria-hidden="true" />}{name}: {runSummary(run)}</p>
      <p className="mt-1 text-xs leading-5 opacity-90 text-pretty">{run.backupFolder ? run.backupMode === "reuse" ? ui("oib.backupUsedBackupFolder", { backupFolder: run.backupFolder }) : ui("oib.backedUpFirstBackupFolder", { backupFolder: run.backupFolder }) : ui("oib.noBackupWasTaken")}{" "}{ui("oib.undoPutsBackThePreviousAssignments")}{run.assignments && groupNamesLine(run)}</p>
      {list.length > 0 && <ul className="mt-2 max-h-56 space-y-0.5 overflow-auto text-xs">{list.map((item, i) => <li key={i} className={item.tone}>{item.text}</li>)}</ul>}
    </div>
  })}</div>
}

function groupNamesLine(run: OibRun): string {
  const spec = run.assignments!
  const data = newAssignment(spec)
  const names = (groups: typeof spec.deviceGroups) => groupNames(data, groups).join(", ")
  const parts = [
    spec.allDevices ? uiText("common.allDevices") : "",
    spec.allUsers ? uiText("common.allUsers") : "",
    spec.deviceGroups.length ? uiText("oib.deviceGroupsGroups", { groups: names(spec.deviceGroups) }) : "",
    spec.userGroups.length ? uiText("oib.userGroupsGroups", { groups: names(spec.userGroups) }) : "",
    spec.excludeDeviceGroups.length ? uiText("oib.excludedDeviceGroupsGroupsInline", { groups: names(spec.excludeDeviceGroups) }) : "",
    spec.excludeUserGroups.length ? uiText("oib.excludedUserGroupsGroupsInline", { groups: names(spec.excludeUserGroups) }) : "",
  ].filter(Boolean)
  return parts.length ? ` ${uiText("oib.chosenChoices", { choices: listJoin(parts) })}` : ""
}
