import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowRight, Clock3, RefreshCw } from "lucide-react"
import { Link } from "react-router-dom"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { installedRunObjects, isFullValidation, OIB_PLATFORMS, type OibAssignmentSnapshot, type OibComparison, type OibPlatform, type OibRun, type OibVersions, type ValidationRun } from "../../../shared/oib/types"
import { platformStatus } from "../../../shared/oib/versions"
import { listCustomBaselines, type Baseline } from "../../features/custom-baselines/api"
import { EarlierComparisons } from "./EarlierComparisons"
import { ConflictNotice } from "./ConflictNotice"
import { TenantConflictPanel } from "./TenantConflictPanel"
import { RunsList } from "./DeployPanel"
import { OibJobCard } from "./JobIndicator"
import { markSeen, useOibJobs } from "./jobs"
import { button, card, errorText, oibRequest, type OibTenant } from "./common"
import { OIB_ROUTES } from "./routes"
import { availableBaselineUpdate, availablePolicyUpdate } from "./update-availability"

interface OverviewData {
  comparisons: OibComparison[] | null
  runs: OibRun[] | null
  validations: ValidationRun[] | null
  assignments: OibAssignmentSnapshot[] | null
  baselines: Baseline[] | null
}

type DataKey = keyof OverviewData
type OverviewErrors = Partial<Record<DataKey, string>>

const EMPTY: OverviewData = { comparisons: null, runs: null, validations: null, assignments: null, baselines: null }
const ALL_PLATFORMS = Object.keys(OIB_PLATFORMS) as OibPlatform[]

function relativeAge(value: string): string {
  const elapsed = Math.max(0, Date.now() - Date.parse(value))
  if (!Number.isFinite(elapsed)) return "at an unknown time"
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`
  const days = Math.floor(hours / 24)
  return `${days} ${days === 1 ? "day" : "days"} ago`
}

export function OibOverview({ tenant, versions, checkingVersions, onRefreshVersions }: {
  tenant: OibTenant
  versions: OibVersions | null
  checkingVersions: boolean
  onRefreshVersions: () => void
}) {
  const { selectedTenant } = useSelectedTenant()
  const [data, setData] = useState<OverviewData>(EMPTY)
  const [errors, setErrors] = useState<OverviewErrors>({})
  const [refreshing, setRefreshing] = useState(false)
  const [runsRefreshKey, setRunsRefreshKey] = useState(0)
  const generation = useRef(0)
  const jobs = useOibJobs().filter(job => job.tenantId === tenant.tenantId && (!job.finishedAt || !job.seen))

  const onRunsLoaded = useCallback((runs: OibRun[] | null, error?: string) => {
    setData(current => ({ ...current, runs }))
    setErrors(current => {
      const next = { ...current }
      if (error) next.runs = error
      else delete next.runs
      return next
    })
  }, [])

  const refresh = useCallback(async () => {
    const request = ++generation.current
    setRefreshing(true)
    const results = await Promise.allSettled([
      oibRequest<{ comparisons: OibComparison[] }>({ action: "oib-comparisons", tenantId: tenant.tenantId }),
      oibRequest<{ runs: ValidationRun[] }>({ action: "oib-validations", tenantId: tenant.tenantId }),
      oibRequest<{ snapshots: OibAssignmentSnapshot[] }>({ action: "oib-assignment-snapshots", tenantId: tenant.tenantId }),
      selectedTenant
        ? listCustomBaselines(selectedTenant).then(result => result.baselines)
        : Promise.reject(new Error("Select a tenant to load custom baseline status.")),
    ] as const)
    if (request !== generation.current) return
    const next: Omit<OverviewData, "runs"> = {
      comparisons: results[0].status === "fulfilled" ? results[0].value.comparisons : null,
      validations: results[1].status === "fulfilled" ? results[1].value.runs : null,
      assignments: results[2].status === "fulfilled" ? results[2].value.snapshots : null,
      baselines: results[3].status === "fulfilled" ? results[3].value : null,
    }
    const keys: DataKey[] = ["comparisons", "validations", "assignments", "baselines"]
    const failures = Object.fromEntries(results.flatMap((result, index) => result.status === "rejected"
      ? [[keys[index]!, errorText(result.reason, "Saved status could not be loaded.")]]
      : [])) as OverviewErrors
    setData(current => ({ ...next, runs: current.runs }))
    setErrors(current => ({ ...failures, ...(current.runs ? { runs: current.runs } : {}) }))
    setRefreshing(false)
  }, [selectedTenant, tenant.tenantId])

  useEffect(() => {
    setData(EMPTY)
    setErrors({})
    void refresh()
    return () => { generation.current++ }
  }, [refresh])

  const refreshAll = () => {
    void refresh()
    setRunsRefreshKey(key => key + 1)
    onRefreshVersions()
  }
  const platforms = ALL_PLATFORMS.filter(platform => !versions || platformStatus(versions, platform) === "available")
  const comparisons = data.comparisons ?? []
  const comparisonByPlatform = new Map(comparisons.map(comparison => [comparison.platform, comparison]))
  const validations = data.validations ?? []
  const latestValidation = new Map<OibPlatform, ValidationRun>()
  for (const run of validations.filter(isFullValidation).sort((a, b) => a.validatedAt.localeCompare(b.validatedAt))) latestValidation.set(run.platform, run)
  const conflicts = new Map((data.comparisons ?? []).flatMap(comparison => (comparison.conflicts ?? [])
    .filter(conflict => conflict.deployed)
    .map(conflict => [`${conflict.first.oibId.toUpperCase()}|${conflict.second.oibId.toUpperCase()}`, conflict] as const)))
  const baselines = (data.baselines ?? []).filter(baseline => baseline.status !== "archived")
  const recentRuns = (data.runs ?? []).slice(0, 5)

  const stockUpdates = versions ? platforms.flatMap(platform => {
    const run = data.runs?.find(run => run.platform === platform && run.kind === "deploy" && installedRunObjects(run).some(policy => !policy.partial))
    const release = availablePolicyUpdate(versions, platform, comparisonByPlatform.get(platform), run)
    return release ? [{ platform, release }] : []
  }) : []
  const baselineUpdates = baselines.flatMap(baseline => {
    if (baseline.origin !== "oib") return []
    const candidate = baseline.latestKnownRelease ?? availableBaselineUpdate(versions, baseline.provenance)
    return candidate && candidate.commit !== baseline.provenance.commit ? [{ baseline, release: candidate }] : []
  })

  return <div className="mt-6 space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-2xl font-medium tracking-tight text-gray-900 text-balance leading-tight">Overview</h2>
        <p className="mt-1 text-sm text-gray-600 text-pretty">Saved local results and the last assignment status read in Manage. Your tenant is read only when you explicitly run a conflict scan.</p>
      </div>
      <button type="button" className={button} data-testid="oib-overview-refresh" disabled={refreshing || checkingVersions} aria-busy={refreshing || checkingVersions} onClick={refreshAll}>
        <RefreshCw className={`h-4 w-4 ${refreshing || checkingVersions ? "animate-spin" : ""}`} aria-hidden="true" />
        {refreshing || checkingVersions ? "Refreshing…" : "Refresh"}
      </button>
    </div>

    <p className="max-w-3xl text-sm text-pretty text-gray-600">Validate, compare, deploy new policies and accept drift on any plan. Pro adds updates, drift fixes, assignment changes and custom baselines. MSP adds multi-tenant runs.</p>

    {jobs.length > 0 && <section className="grid gap-2 sm:grid-cols-2" aria-label="OpenIntuneBaseline jobs for this tenant">
      {jobs.map(job => <OibJobCard key={job.id} job={job} onDismiss={job.finishedAt ? () => markSeen(job.id) : undefined} />)}
    </section>}

    {(stockUpdates.length > 0 || baselineUpdates.length > 0) && <section className={card} aria-labelledby="oib-update-title">
      <h3 id="oib-update-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Update available</h3>
      <ul className="mt-2 divide-y divide-gray-100 text-[13px]">
        {stockUpdates.map(({ platform, release }) => <li key={platform} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span>{OIB_PLATFORMS[platform].label} deployed policies</span>
          <Link className="text-xs font-medium text-blue-700 hover:underline" to={`${OIB_ROUTES.existing}?update=${platform}`} aria-label={`Review ${OIB_PLATFORMS[platform].label} update to ${release.tag}`}>Review update <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </li>)}
        {baselineUpdates.map(({ baseline, release }) => <li key={baseline.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span>{baseline.name}</span>
          <Link className="text-xs font-medium text-blue-700 hover:underline" to={`/portal/baselines/${baseline.id}?section=updates&release=${release.commit}`} aria-label={`Review OIB updates for ${baseline.name}`}>Review OIB updates <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </li>)}
      </ul>
    </section>}

    <section className={card} aria-labelledby="oib-deployment-status">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="oib-deployment-status" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Deployment status</h3>
        <Link to={OIB_ROUTES.existing} className="text-xs text-blue-700 hover:underline">Compare in Manage <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
      </div>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">Status from the latest saved comparison for each platform; counts are against that comparison's selected OIB version.</p>
      {errors.comparisons && <SourceError message={errors.comparisons} />}
      {data.comparisons === null && !errors.comparisons && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Loading saved comparisons…</p>}
      {data.comparisons !== null && <ul className="mt-3 divide-y divide-gray-100">
        {platforms.map(platform => {
          const comparison = comparisonByPlatform.get(platform)
          const counts = comparison ? comparison.matches.reduce((total, match) => {
            total[match.status]++
            return total
          }, { current: 0, outdated: 0, missing: 0, newer: 0, duplicate: 0 }) : null
          return <li key={platform} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-[13px]">
            <span className="w-28 font-medium text-gray-900">{OIB_PLATFORMS[platform].label}</span>
            <span className="min-w-0 flex-1 text-gray-600">
              {comparison && counts
                ? `${counts.current} current · ${counts.outdated} outdated · ${counts.missing} missing${counts.newer ? ` · ${counts.newer} newer in tenant` : ""}${counts.duplicate ? ` · ${counts.duplicate} ambiguous` : ""}`
                : "Not compared yet"}
              {comparison && <> · <time dateTime={comparison.comparedAt} title={new Date(comparison.comparedAt).toLocaleString()}>Compared {relativeAge(comparison.comparedAt)}</time></>}
            </span>
          </li>
        })}
        {!platforms.length && <li className="py-3 text-[13px] text-gray-500">No platform baselines are currently available.</li>}
      </ul>}
      {data.comparisons?.length === 0 && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">No OIB comparisons have been saved for this tenant yet.</p>}
    </section>

    <div className="grid gap-6 xl:grid-cols-2">
      <section className={card} aria-labelledby="oib-assignment-status">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id="oib-assignment-status" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Assignments</h3>
          <Link to={OIB_ROUTES.assign} className="text-xs text-blue-700 hover:underline">Manage assignments <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </div>
        <p className="mt-1 text-[13px] text-gray-600 text-pretty">Last saved assignment read. Refresh this status from Manage → Assignments.</p>
        {errors.assignments && <SourceError message={errors.assignments} />}
        {data.assignments === null && !errors.assignments && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Loading saved assignment status…</p>}
        {data.assignments !== null && (data.assignments.length
          ? <ul className="mt-3 divide-y divide-gray-100">{data.assignments.map(snapshot => <li key={snapshot.platform} className="py-3 text-[13px]">
            <div className="flex flex-wrap justify-between gap-2"><strong className="font-medium text-gray-900">{OIB_PLATFORMS[snapshot.platform].label}</strong><time className="text-xs text-gray-500" dateTime={snapshot.readAt} title={new Date(snapshot.readAt).toLocaleString()}>Read {relativeAge(snapshot.readAt)}</time></div>
            <p className="mt-1 text-gray-600 text-pretty">{snapshot.assigned} assigned · {snapshot.unassigned} unassigned · {snapshot.deployed} deployed{snapshot.unreadable ? ` · ${snapshot.unreadable} unreadable` : ""}</p>
            <p className="mt-1 text-xs text-gray-500 text-pretty">{snapshot.reference}</p>
          </li>)}</ul>
          : <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Not yet read. Open Manage → Assignments and find deployed policies to save a snapshot.</p>)}
      </section>

      <section className={card} aria-labelledby="oib-validation-status">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id="oib-validation-status" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Validation and drift</h3>
          <Link to={OIB_ROUTES.validate} className="text-xs text-blue-700 hover:underline">Validate <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </div>
        <p className="mt-1 text-[13px] text-gray-600 text-pretty">Latest saved Validate all result per platform.</p>
        {errors.validations && <SourceError message={errors.validations} />}
        {data.validations === null && !errors.validations && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Loading saved validations…</p>}
        {data.validations !== null && (latestValidation.size
          ? <ul className="mt-3 divide-y divide-gray-100">{[...latestValidation].map(([platform, run]) => {
            const compliant = run.results.filter(result => result.status === "compliant").length
            const drifted = run.results.filter(result => result.status === "drifted").length
            const review = run.results.length - compliant - drifted
            return <li key={platform} className="py-3 text-[13px]">
              <div className="flex flex-wrap justify-between gap-2"><strong className="font-medium text-gray-900">{OIB_PLATFORMS[platform].label}</strong><time className="text-xs text-gray-500" dateTime={run.validatedAt} title={new Date(run.validatedAt).toLocaleString()}>Validated {relativeAge(run.validatedAt)}</time></div>
              <p className="mt-1 text-gray-600 text-pretty">{compliant} compliant · {drifted} drifted{review ? ` · ${review} need review` : ""}</p>
            </li>
          })}</ul>
          : <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">No full validation has been saved yet.</p>)}
      </section>
    </div>

    <section className={card} aria-labelledby="oib-conflicts-title">
      <h3 id="oib-conflicts-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Policy conflicts</h3>
      {errors.comparisons && <SourceError message={errors.comparisons} />}
      {conflicts.size > 0 && <div className="mt-3"><ConflictNotice entries={[...conflicts.values()].map(conflict => ({ conflict }))} title="OIB policies that conflict" /></div>}
      <TenantConflictPanel key={tenant.tenantId} tenant={tenant} refreshKey={runsRefreshKey} />
    </section>

    <section className={card} aria-labelledby="oib-custom-baselines-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="oib-custom-baselines-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Custom baselines</h3>
        <Link to="/portal/baselines" className="text-xs text-blue-700 hover:underline">Open My baselines <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
      </div>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">Saved baseline versions and any newer OIB release already checked for them.</p>
      {errors.baselines && <SourceError message={errors.baselines} />}
      {data.baselines === null && !errors.baselines && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Loading saved baselines…</p>}
      {data.baselines !== null && (baselines.length
        ? <ul className="mt-3 divide-y divide-gray-100">{baselines.slice(0, 5).map(baseline => (
          <li key={baseline.id} className="flex flex-wrap items-center gap-3 py-3 text-[13px]">
            <span className="min-w-0 flex-1"><strong className="font-medium text-gray-900">{baseline.name}</strong><span className="ml-2 text-xs text-gray-500">v{baseline.currentVersion} · {baseline.origin === "oib" ? "customized OIB" : "from backup"}</span></span>
            <Link to={`/portal/baselines/${baseline.id}`} className="text-xs font-medium text-blue-700 hover:underline">Open baseline</Link>
          </li>
        ))}</ul>
        : <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">No active custom baselines have been saved for this tenant.</p>)}
      {baselines.length > 5 && <p className="mt-2 text-xs text-gray-500 text-pretty">Showing 5 of {baselines.length} baselines.</p>}
    </section>

    <section className={card} aria-labelledby="oib-recent-runs-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="oib-recent-runs-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Recent runs</h3>
        <Link to={OIB_ROUTES.new} className="text-xs text-blue-700 hover:underline">Open Deploy <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
      </div>
      {errors.runs && <SourceError message={errors.runs} />}
      {data.runs === null && !errors.runs && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">Loading recent runs…</p>}
      {data.runs !== null && (recentRuns.length
        ? <ul className="mt-3 divide-y divide-gray-100">{recentRuns.map(run => <li key={run.runId} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-[13px]">
          <span className="flex min-w-0 flex-1 items-center gap-2"><Clock3 className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" /><strong className="truncate font-medium text-gray-900">{run.kind === "assign" ? "Assignment change" : run.kind === "fix" ? "Drift fix" : "Deployment"} · {OIB_PLATFORMS[run.platform].label}</strong></span>
          <span className="text-xs text-gray-500">{new Date(run.createdAt).toLocaleString()}</span>
          <span className={run.failed.length ? "text-xs text-amber-800" : "text-xs text-gray-600"}>{run.failed.length ? `${run.failed.length} failed` : `${run.created.length + run.updated.length + (run.reassigned?.length ?? 0)} changes recorded`}</span>
        </li>)}</ul>
        : <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">No deployment, assignment or drift-fix runs are saved yet.</p>)}
    </section>

    <section className={card} aria-label="Deployment runs">
      <h3 className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">Deployment history</h3>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">Each deployment, drift reset or assignment change is recorded on this device so it can be undone.</p>
      <RunsList tenant={tenant} empty="No deployments that can be undone are recorded for this tenant." refreshKey={runsRefreshKey} onLoaded={onRunsLoaded} />
    </section>
    {selectedTenant && <EarlierComparisons tenant={tenant} />}
  </div>
}

function SourceError({ message }: { message: string }) {
  return <p role="alert" className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-[13px] text-red-800 text-pretty">{message}</p>
}
