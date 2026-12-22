import { uiLocale, uiText, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowRight, RefreshCw } from "lucide-react"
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
  if (!Number.isFinite(elapsed)) return uiText("common.atAnUnknownTime")
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return uiText("common.justNowInline")
  if (minutes < 60) return uiText("common.countMinutesAgo", { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return uiText("common.countHoursAgo", { count: hours })
  return uiText("common.countDaysAgo", { count: Math.floor(hours / 24) })
}

export function OibOverview({ tenant, versions, checkingVersions, onRefreshVersions }: {
  tenant: OibTenant
  versions: OibVersions | null
  checkingVersions: boolean
  onRefreshVersions: () => void
}) {
  const ui = useUiText()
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
        : Promise.reject(new Error(ui("oib.selectATenantToLoad"))),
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
      ? [[keys[index]!, errorText(result.reason, ui("oib.savedStatusCouldNotBe"))]]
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
        <h2 className="text-2xl font-medium tracking-tight text-gray-900 text-balance leading-tight">{ui("common.overview")}</h2>
        <p className="mt-1 text-sm text-gray-600 text-pretty">{ui("oib.savedLocalResultsAndThe")}</p>
      </div>
      <button type="button" className={button} data-testid="oib-overview-refresh" disabled={refreshing || checkingVersions} aria-busy={refreshing || checkingVersions} onClick={refreshAll}>
        <RefreshCw className={`h-4 w-4 ${refreshing || checkingVersions ? "animate-spin" : ""}`} aria-hidden="true" />
        {refreshing || checkingVersions ? ui("oib.refreshing") : ui("common.refresh")}
      </button>
    </div>

    {jobs.length > 0 && <section className="grid gap-2 sm:grid-cols-2" aria-label={ui("oib.openintunebaselineJobsForThisTenant")}>
      {jobs.map(job => <OibJobCard key={job.id} job={job} onDismiss={job.finishedAt ? () => markSeen(job.id) : undefined} />)}
    </section>}

    {(stockUpdates.length > 0 || baselineUpdates.length > 0) && <section className={card} aria-labelledby="oib-update-title">
      <h3 id="oib-update-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("common.updateAvailable")}</h3>
      <ul className="mt-2 divide-y divide-gray-100 text-[13px]">
        {stockUpdates.map(({ platform, release }) => <li key={platform} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span>{ui("oib.labelDeployedPolicies", { label: OIB_PLATFORMS[platform].label })}</span>
          <Link className="text-xs font-medium text-blue-700 hover:underline" to={`${OIB_ROUTES.existing}?update=${platform}`} aria-label={ui("oib.reviewLabelUpdateToTag", { label: OIB_PLATFORMS[platform].label, tag: release.tag })}>{ui("oib.reviewUpdate")} <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </li>)}
        {baselineUpdates.map(({ baseline, release }) => <li key={baseline.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <span>{baseline.name}</span>
          <Link className="text-xs font-medium text-blue-700 hover:underline" to={`/portal/baselines/${baseline.id}?section=updates&release=${release.commit}`} aria-label={ui("oib.reviewOibUpdatesForBaseline", { baselineName: baseline.name })}>{ui("oib.reviewOibUpdates")} <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
        </li>)}
      </ul>
    </section>}

    <section className={card} aria-labelledby="oib-platforms-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="oib-platforms-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("oib.platforms")}</h3>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <Link to={OIB_ROUTES.existing} className="text-blue-700 hover:underline">{ui("oib.compareInManage")}</Link>
          <Link to={OIB_ROUTES.validate} className="text-blue-700 hover:underline">{ui("common.validate")}</Link>
          <Link to={OIB_ROUTES.assign} className="text-blue-700 hover:underline">{ui("oib.manageAssignments")}</Link>
        </div>
      </div>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">{ui("oib.theLatestSavedComparisonValidate")}</p>
      {(["comparisons", "validations", "assignments"] as const).map(key => errors[key] && <SourceError key={key} message={errors[key]!} />)}
      {data.comparisons === null && !errors.comparisons
        ? <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">{ui("oib.loadingSavedStatus")}</p>
        : platforms.length
          ? <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[13px]">
              <thead className="text-xs text-gray-500">
                <tr className="border-b border-gray-200">
                  <th scope="col" className="py-2 pr-4 font-normal">{ui("common.platform")}</th>
                  <th scope="col" className="py-2 pr-4 font-normal">{ui("oib.compared")}</th>
                  <th scope="col" className="py-2 pr-4 font-normal">{ui("oib.validated")}</th>
                  <th scope="col" className="py-2 pr-4 font-normal">{ui("common.assigned")}</th>
                  <th scope="col" className="py-2 pr-4 font-normal">{ui("oib.conflicts")}</th>
                  <th scope="col" className="py-2 font-normal"><span className="sr-only">{ui("oib.nextAction")}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 align-top">
                {platforms.map(platform => {
                  const comparison = comparisonByPlatform.get(platform)
                  const counts = comparison ? comparison.matches.reduce((total, match) => {
                    if (match.status === "outdated" && match.accepted) total.accepted++
                    else total[match.status]++
                    return total
                  }, { current: 0, outdated: 0, missing: 0, accepted: 0, newer: 0, duplicate: 0 }) : null
                  const validation = latestValidation.get(platform)
                  const compliant = validation?.results.filter(result => result.status === "compliant").length ?? 0
                  const drifted = validation?.results.filter(result => result.status === "drifted").length ?? 0
                  const accepted = validation?.results.filter(result => result.status === "accepted").length ?? 0
                  const review = validation ? validation.results.length - compliant - drifted - accepted : 0
                  const snapshot = data.assignments?.find(entry => entry.platform === platform)
                  const platformConflicts = (comparison?.conflicts ?? []).filter(conflict => conflict.deployed).length
                  const unavailable = data.comparisons === null ? ui("oib.comparisonUnavailable")
                    : data.validations === null ? ui("oib.validationUnavailable")
                      : data.assignments === null ? ui("oib.assignmentsUnavailable") : null
                  const next = unavailable ? null
                    : !comparison ? { to: OIB_ROUTES.existing, label: ui("common.compare") }
                    : counts!.outdated || counts!.missing || counts!.duplicate || platformConflicts ? { to: OIB_ROUTES.existing, label: ui("oib.reviewInManage") }
                      : !validation || drifted || review ? { to: OIB_ROUTES.validate, label: ui("common.validate") }
                        : !snapshot || snapshot.unassigned || snapshot.unreadable ? { to: OIB_ROUTES.assign, label: ui("oib.checkAssignments") }
                          : null
                  const label = OIB_PLATFORMS[platform].label
                  return <tr key={platform}>
                    <th scope="row" className="py-3 pr-4 font-medium text-gray-900">{label}</th>
                    <td className="py-3 pr-4 text-gray-600">{comparison && counts
                      ? <>{[ui("oib.countCurrent", { count: counts.current }), ui("oib.countOutdated", { count: counts.outdated }), ui("common.countMissing", { count: counts.missing }),
                        counts.accepted ? ui("oib.countAccepted", { count: counts.accepted }) : "", counts.newer ? ui("oib.countNewerInTenant", { count: counts.newer }) : "", counts.duplicate ? ui("oib.countAmbiguous", { count: counts.duplicate }) : ""].filter(Boolean).join(" · ")}
                        <Age at={comparison.comparedAt}>{ui("oib.comparedAge", { age: relativeAge(comparison.comparedAt) })}</Age></>
                      : <span className="text-gray-500">{data.comparisons === null ? ui("common.unknown") : ui("oib.notComparedYet")}</span>}</td>
                    <td className="py-3 pr-4 text-gray-600">{validation
                      ? <>{[ui("oib.countCompliant", { count: compliant }), ui("oib.countDrifted", { count: drifted }), accepted ? ui("oib.countAccepted", { count: accepted }) : "", review ? ui("oib.countNeedReview", { count: review }) : ""].filter(Boolean).join(" · ")}
                        <Age at={validation.validatedAt}>{ui("oib.validatedAge", { age: relativeAge(validation.validatedAt) })}</Age></>
                      : <span className="text-gray-500">{data.validations === null ? ui("common.unknown") : ui("oib.notValidatedYet")}</span>}</td>
                    <td className="py-3 pr-4 text-gray-600">{snapshot
                      ? <>{[ui("oib.assignedOfDeployedAssigned", { assigned: snapshot.assigned, deployed: snapshot.deployed }), snapshot.unreadable ? ui("oib.countUnreadable", { count: snapshot.unreadable }) : ""].filter(Boolean).join(" · ")}
                        <Age at={snapshot.readAt}>{ui("oib.readAge", { age: relativeAge(snapshot.readAt) })}</Age></>
                      : <span className="text-gray-500">{data.assignments === null ? ui("common.unknown") : ui("oib.notReadYet")}</span>}</td>
                    <td className={`py-3 pr-4 ${platformConflicts ? "text-amber-800" : "text-gray-600"}`}>{comparison ? platformConflicts || ui("common.none") : <span className="text-gray-500">{ui("common.unknown")}</span>}</td>
                    <td className="py-3 text-right">{unavailable
                      ? <span className="text-xs text-amber-800">{unavailable} <button type="button" disabled={refreshing} className="font-medium underline" onClick={() => void refresh()}>{ui("common.retry")}</button></span>
                      : next ? <Link to={next.to} className="text-xs font-medium text-blue-700 hover:underline" aria-label={`${next.label}: ${label}`}>{next.label} <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
                      : <span className="text-xs text-gray-500">{ui("common.upToDate")}</span>}</td>
                  </tr>
                })}
              </tbody>
            </table>
          </div>
          : <p className="mt-3 text-[13px] text-gray-500 text-pretty">{ui("oib.noPlatformBaselinesAreCurrently")}</p>}
    </section>

    <section className={card} aria-labelledby="oib-conflicts-title">
      <h3 id="oib-conflicts-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("oib.policyConflicts")}</h3>
      {conflicts.size > 0 && <div className="mt-3"><ConflictNotice entries={[...conflicts.values()].map(conflict => ({ conflict }))} title={ui("oib.oibPoliciesThatConflict")} level={4} /></div>}
      <TenantConflictPanel key={tenant.tenantId} tenant={tenant} refreshKey={runsRefreshKey} />
    </section>

    <section className={card} aria-labelledby="oib-custom-baselines-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="oib-custom-baselines-title" className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("oib.customBaselines")}</h3>
        <Link to="/portal/baselines" className="text-xs text-blue-700 hover:underline">{ui("oib.openMyBaselines")} <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
      </div>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">{ui("oib.savedBaselineVersionsAndAny")}</p>
      {errors.baselines && <SourceError message={errors.baselines} />}
      {data.baselines === null && !errors.baselines && <p role="status" className="mt-3 text-[13px] text-gray-500 text-pretty">{ui("oib.loadingSavedBaselines")}</p>}
      {data.baselines !== null && (baselines.length
        ? <ul className="mt-3 divide-y divide-gray-100">{baselines.slice(0, 5).map(baseline => (
          <li key={baseline.id} className="flex flex-wrap items-center gap-3 py-3 text-[13px]">
            <span className="min-w-0 flex-1"><strong className="font-medium text-gray-900">{baseline.name}</strong><span className="ml-2 text-xs text-gray-500">v{baseline.currentVersion} · {baseline.origin === "oib" ? ui("common.customizedOib") : ui("oib.fromBackup")}</span></span>
            <Link to={`/portal/baselines/${baseline.id}`} className="text-xs font-medium text-blue-700 hover:underline">{ui("oib.openBaseline")}</Link>
          </li>
        ))}</ul>
        : <p className="mt-3 text-[13px] text-gray-500 text-pretty">{ui("oib.noActiveCustomBaselinesHave")}</p>)}
      {baselines.length > 5 && <p className="mt-2 text-xs text-gray-500 text-pretty">{ui("oib.showing5OfBaselinesCount", { baselinesCount: baselines.length })}</p>}
    </section>

    <section className={card} aria-label={ui("oib.deploymentRuns")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg font-medium text-gray-900 text-balance tracking-tight leading-tight">{ui("oib.deploymentHistory")}</h3>
        <Link to={OIB_ROUTES.new} className="text-xs text-blue-700 hover:underline">{ui("oib.openDeploy")} <ArrowRight className="inline h-4 w-4" aria-hidden="true" /></Link>
      </div>
      <p className="mt-1 text-[13px] text-gray-600 text-pretty">{ui("oib.eachDeploymentDriftResetOr")}</p>
      <RunsList tenant={tenant} empty={ui("oib.noDeploymentsThatCanBe")} refreshKey={runsRefreshKey} onLoaded={onRunsLoaded} />
    </section>
    {selectedTenant && <EarlierComparisons tenant={tenant} />}
    <p className="max-w-3xl text-[13px] text-pretty text-gray-500">{ui("oib.validateCompareDeployNewPolicies")}</p>
  </div>
}

function Age({ at, children }: { at: string; children: string }) {
  return <time className="block text-xs text-gray-500" dateTime={at} title={new Date(at).toLocaleString(uiLocale())}>{children}</time>
}

function SourceError({ message }: { message: string }) {
  return <p role="alert" className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-[13px] text-red-800 text-pretty">{message}</p>
}
