import { useTenantAccess } from "@desktop/lib/tenant-access"
import { CIS_ASSIGNMENT_NOTICE } from "../../../shared/frameworks/cis-assignments"
import { getDeployment } from "../cis-remediation/api"
import { useScopeNames } from "./useScopeNames"
import { AssignmentDialog, type AssignmentTarget } from "./AssignmentPicker"
import { FixDialog } from "./FixDialog"
import { FindingWork } from "./FindingWork"
import { workKey, type CisWork } from "../../../shared/frameworks/cis-work"
import { CisFindingRow, openFinding, targetingText } from "./CisFindingRow"
import { CisHome, TrendSparkline } from "./CisHome"
import { type UiKey, UiText, uiKnown, uiLanguage, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../../components/TenantPrompt"
import { packCoverage, UNSUPPORTED } from "../../../shared/frameworks/coverage"
import type { FrameworkWorkspace, WorkspaceView } from "../../../main/frameworks/workspaces"
import { isHistoryFullError, isWorkspaceUnreadableError, removableRuns, type WaitingCheck, KEEP_NEWEST_ASSESSMENTS } from "../../../shared/frameworks/workspace-history"
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { Check, ChevronDown, Download, ExternalLink, FileJson, FileSpreadsheet, FileText, Info } from "lucide-react"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { cn } from "~/lib/utils"
import { NCSC_COMMIT, NCSC_REPOSITORY, type Framework } from "../../../shared/frameworks/catalog"
import { CIS_BENCHMARKS_ID } from "../../../shared/frameworks/cis-internal"
import { CIS_NOTICE, certifiedScopeLines, cisDisclosures, manualRemediation, recommendationRemediation, type RemediationIndication, CIS_CERTIFICATION_HEADLINE, CIS_CERTIFICATION_SCOPE_INTRO, CIS_CERTIFIED_LABEL, CIS_NOT_CERTIFIED_LABEL, CIS_NOT_CERTIFIED_NOTE, CIS_TENANT_NOT_CERTIFIED_NOTE, isCisCertified } from "../../../shared/frameworks/cis-certification"
import { convertKit, readKitZip, suggestedKitBenchmark, type KitConversion, type KitFile, type KitLevel } from "../../../shared/frameworks/cis-kit"
import { parseDenominatorList, type DenominatorEntry } from "../../../shared/frameworks/cis-coverage"
import { distinctExclusions, excludedFindingKeys, exceptionsByHeadline, headlineBasisNote, headlineLabel, levelHeadline, listedExceptions, readinessFor } from "../../../shared/frameworks/cis-readiness"
import { recommendationsForFinding, recommendationTotals, type RecommendationResult } from "../../../shared/frameworks/cis-recommendations"
import { filterManualItems, recommendationResultView, type RecommendationResultFilter } from "../../../shared/frameworks/recommendation-filter"
import { exceptionKey, isActive, localDate } from "../../../shared/frameworks/cis-exceptions"
import { benchmarkTitle, cisExportFileName, deviatingFindingKeys, isCertifiedAssessment, isSelectableFinding, knownSettingName, packBenchmarkName, referenceDisplayName, groupFindingsByPolicy, policyDisplayName, settingDisplayName } from "../../../shared/frameworks/cis-display"
import { cisFlowSteps, cisStage, isKitPackReference, kitLevelForPolicy, packSettingCount } from "../../../shared/frameworks/cis-flow"
import { cisDriftSignals, cisReadinessTrend, exclusionUse, trendChangeText, trendGroups, trendRate } from "../../../shared/frameworks/cis-trend"
import { cisPortfolioRows, portfolioBenchmarks, portfolioMembers, portfolioRate, type CisPortfolioEntry } from "../../../shared/frameworks/cis-portfolio"
import { parseRecommendationList, type ManualItemView, type RecommendationList } from "../../../shared/frameworks/cis-manual"
import { cisReadinessCsv, cisReadinessJson } from "../shared/governance-export"
import { Notice, saveFile, useSaveNotice } from "../../components/oib/notices"
import { cachedCisSettingNames, loadCisSettingNames, settingDefinitionIdsIn } from "../../lib/cis-setting-names"
import type { SettingNames } from "../../../shared/intune/drift"
import { accumulateCisFindings, CIS_OPEN_PARAMS, cisOpenRequest, requestedAssessment, cisRunDisplayPhase, cisRunProgress, cisRunSteps, cisRunTallies, currentSavedAssessment, emptyCisRunAccumulation, pollCisStatus, resolveCisRunCompletion, type CisRunPack } from "../../../shared/frameworks/cis-run"
import { refreshInternalCisBenchmarks } from "../../lib/internal-cis"
import { bridge } from "../../lib/bridge"
import { coverageLabel, exclusionNote, exclusionsLabel, levelCheckLabel, rateText, runHeadingText, settingLine, statusMixLabel, trendExclusionsLabel, trendSummaryLabel, unassignedLabel } from "../scores/cis-text"
import { startBackgroundTask, useBackgroundTask } from "../../lib/background-tasks"
import { noteCisJobStarted, refreshCisJobs } from "../../lib/cis-jobs"
import { cachedCisCatalog, rememberCisCatalog } from "../../lib/cis-catalog-cache"
import { parsePolicies, remediationPayload, rootMatches, type Assessment, type BaselinePolicy, type Finding } from "../../../shared/frameworks/policies"
import { summarizeSetting } from "../../../shared/frameworks/setting-summary"
import { allowsCisRemediation, CIS_FRAMEWORKS, upgradeMessage, type Plan } from "../../../shared/plans"
import type { AssessJobSnapshot, ExportFile } from "../../../main/frameworks/service"
import type { NcscPack } from "../../../main/frameworks/ncsc"
import { tenantLicense, tenantPlan, useLicense, useTenantPlan } from "../../lib/license"
import { useSelectedTenantPlan } from "../../lib/selected-plan"
import { RunOverlay } from "../../components/RunOverlay"
import { CisRemediationPanel } from "../cis-remediation/CisRemediationPanel"
import { CisRemediationLimits } from "../cis-remediation/CisRemediationLimits"
import type { RollbackPreview } from "../shared/change-set"
import { CisRemediationHistory } from "../cis-remediation/CisRemediationHistory"
import { canUse, GatedButton, UpgradeDialog } from "../../components/PlanGate"
import { PlanBadge } from "../../components/UpgradeNote"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu"
import { CisBenchmarksPreview } from "../cis-preview/CisBenchmarksPreview"
import { FilterChips, FilterSelect, SearchInput } from "../../components/FilterControls"
import { filterFindings, findingLevels, findingSearchText, hiddenSelectedKeys, NO_FINDING_FILTER, type FindingFilter } from "../../../shared/frameworks/finding-filter"
import { useConfirm } from "~/components/ConfirmDialog"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import type { CisBenchmark, CisCatalog } from "../../../shared/frameworks/cis-content"

const button = "inline-flex h-10 items-center justify-center gap-2 rounded-full border border-gray-200 bg-white px-5 text-sm font-medium text-gray-800 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
const primary = cn(button, "border-transparent bg-primary text-primary-foreground hover:bg-primary/90")
/** The part of the CIS page an action belongs to: loading a benchmark, comparing, or exporting results. */
/**
 * The run a background pack comparison produced, kept per tenant and framework for this window
 * session. The activity panel entry is temporary, so the page reads this marker on open to show
 * that exact result even when the admin returns long after the panel entry is gone.
 */
const compareMarkerKey = (tenantId: string, frameworkId: string) => `bg-compare:${tenantId.toLowerCase()}:${frameworkId}`
function rememberBackgroundCompare(tenantId: string, frameworkId: string, runId: string): void {
  try { sessionStorage.setItem(compareMarkerKey(tenantId, frameworkId), runId) } catch { /* storage unavailable */ }
}
function peekBackgroundCompare(tenantId: string | undefined, frameworkId: string): string | null {
  if (!tenantId) return null
  try { return sessionStorage.getItem(compareMarkerKey(tenantId, frameworkId)) } catch { return null }
}
/** Clears the marker once its run is on screen; a newer run's marker is left alone. */
function clearBackgroundCompare(tenantId: string | undefined, frameworkId: string, runId: string): void {
  if (!tenantId) return
  try {
    const key = compareMarkerKey(tenantId, frameworkId)
    if (sessionStorage.getItem(key) === runId) sessionStorage.removeItem(key)
  } catch { /* storage unavailable */ }
}

type ActionArea = "cleanup" | "load" | "compare" | "export"
const KIT_IMPORT_ONLY = uiSource("frameworks.buildKitImportIsAvailable")
/** What a read-only saved CIS assessment allows, shown once wherever Run again is offered for it. */
const CIS_SAVED_VIEW_NOTICE = uiSource("frameworks.showingASavedAssessmentRun")
/** An informational CIS note inside a card: neutral, so it never reads as an error or a warning. */
const CIS_NOTE = "rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700"
/** Where a CIS export was started: the results header, the saved assessments block, the full history alert or the pack coverage button. */
type ExportOrigin = "header" | "saved" | "alert" | "coverage"

async function request<T>(body: unknown): Promise<T> {
  const response = await fetch("/api/frameworks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const result = await response.json() as T & { error?: string }
  if (!response.ok) throw Object.assign(new Error(result.error || uiText("common.requestFailedStatus2", { status: response.status })), { status: response.status })
  return result
}
/** The saved workspace and the assessment still running for it, as main reads them together. */
type OpenedWorkspace = { workspace: WorkspaceView; activeJob: { jobId: string; reference: string; policies: BaselinePolicy[] } | null }
/** A status poll is retried unless the service answered that it will not change its mind, such as a job that no longer exists. */
function retryableStatusPoll(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429
}

function save(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url; link.download = filename; link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function exportJson(value: unknown, filename: string) {
  save(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }), filename)
}
/** The message of a failed request, without an "Error: " prefix such as String(error) adds. */
function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, "")
}
function formatLocaleDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(uiLocale(), { dateStyle: "medium" })
}
function formatExpiryDate(value: string): string {
  const date = new Date(`${value}T00:00:00`)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(uiLocale(), { dateStyle: "medium" })
}
function formatLocaleDateTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(uiLocale(), { dateStyle: "medium", timeStyle: "short" })
}
/** An export button: ordinary for every framework, gated for licensed CIS content. */
function ExportButton({ framework, plan, disabled, onClick, children }: { framework: Framework; plan: Plan | null; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return CIS_FRAMEWORKS.has(framework.id)
    ? <GatedButton feature="baselineAllPlatforms" plan={plan} variant="outline" disabled={disabled} onClick={onClick}>{children}</GatedButton>
    : <button type="button" className={button} disabled={disabled} onClick={onClick}>{children}</button>
}

/** Saves a framework export built by the main process from a saved assessment. */
function saveExport(file: ExportFile) {
  const data = file.encoding === "base64" ? Uint8Array.from(atob(file.data), c => c.charCodeAt(0)) : file.data
  save(new Blob([data], { type: file.type }), file.name)
}

function CisPortfolio({ plan, selectedTenantId }: { plan: Plan | null; selectedTenantId?: string }) {
  const ui = useUiText()
  const tenants = useTenants()
  const { status } = useLicense()
  const [entries, setEntries] = useState<CisPortfolioEntry[] | null>(null)
  const [benchmarkChoice, setBenchmarkChoice] = useState("")
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState("")
  const generation = useRef(0)
  const seenTenantIds = new Set<string>()
  const signedIn = tenants.filter(candidate => {
    const tenantId = candidate.credentials?.tenantId
    if (!tenantId) return false
    const key = tenantId.toLowerCase()
    if (seenTenantIds.has(key)) return false
    seenTenantIds.add(key)
    return true
  })
  const notSignedIn = tenants.filter(candidate => !candidate.credentials?.tenantId)
  // Customer tenants on MSP, and the selected tenant itself whenever its own plan includes CIS.
  const members = portfolioMembers(signedIn.map(candidate => candidate.credentials!.tenantId!), tenantId => tenantPlan(tenantLicense(status, tenantId)), selectedTenantId)
  const included = signedIn.filter(candidate => members.included.includes(candidate.credentials!.tenantId!))
  const notIncluded = signedIn.filter(candidate => !members.included.includes(candidate.credentials!.tenantId!))
  const portfolioPlan = members.plan ?? plan
  const benchmarks = useMemo(() => entries ? portfolioBenchmarks(entries) : [], [entries])
  const chosen = benchmarks.find(item => JSON.stringify([item.benchmark, item.version]) === benchmarkChoice) ?? benchmarks[0] ?? null
  const rows = useMemo(() => entries ? cisPortfolioRows(entries, chosen) : null, [entries, chosen])
  const tenantSignature = tenants.map(candidate => `${candidate.credentials?.tenantId?.toLowerCase() ?? ""}:${candidate.name}`).join("|")
  useEffect(() => {
    generation.current += 1
    setEntries(null)
    setLoadError("")
    setBusy(false)
  }, [tenantSignature])
  async function load() {
    const current = ++generation.current
    setBusy(true)
    setLoadError("")
    try {
      const entries: CisPortfolioEntry[] = []
      for (const candidate of included) {
        const tenantId = candidate.credentials!.tenantId!
        try {
          const workspace = await request<FrameworkWorkspace>({ action: "workspace-load", tenantId, frameworkId: CIS_BENCHMARKS_ID })
          entries.push({ tenantId, tenantName: candidate.name, workspace })
        } catch (e) {
          entries.push({ tenantId, tenantName: candidate.name, error: e instanceof Error ? uiKnown(e.message) : ui("frameworks.theSavedWorkspaceCouldNot") })
        }
      }
      if (generation.current !== current) return
      setEntries(entries)
    } catch (e) {
      if (generation.current !== current) return
      setLoadError(e instanceof Error ? uiKnown(e.message) : ui("common.thePortfolioCouldNotBe"))
    } finally {
      if (generation.current === current) setBusy(false)
    }
  }
  // The Portfolio card around it carries the heading.
  return <section aria-label={ui("frameworks.cisPortfolio")}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-sm text-gray-500">{ui("frameworks.tenantsComparedOnOneBenchmark")}</p>
      <GatedButton feature="portfolio" plan={portfolioPlan} variant="outline" size="sm" disabled={busy || !included.length} onClick={() => void load()}>{busy ? ui("common.loading") : rows ? ui("common.refreshPortfolio") : ui("common.loadPortfolio")}</GatedButton>
    </div>
    {benchmarks.length > 1 && <div className="mt-3"><FilterSelect label={ui("frameworks.compareTenantsOnBenchmark")} value={chosen ? JSON.stringify([chosen.benchmark, chosen.version]) : ""} onChange={setBenchmarkChoice} options={benchmarks.map(item => ({ value: JSON.stringify([item.benchmark, item.version]), label: `${benchmarkTitle(item.benchmark, item.benchmarkName)} ${item.version}` }))} /></div>}
    {benchmarks.length === 1 && chosen && <p className="mt-3 text-sm text-gray-700">{ui("frameworks.benchmarkBenchmarkVersion", { benchmark: benchmarkTitle(chosen.benchmark, chosen.benchmarkName), version: chosen.version })}</p>}
    {notIncluded.length > 0 && <p className="mt-3 text-xs text-gray-500">{ui("frameworks.notIncludedNoMspLicense", { tenants: notIncluded.map(candidate => candidate.name).join(", ") })}</p>}
    {notSignedIn.length > 0 && <p className="mt-3 text-xs text-gray-500">{ui("frameworks.notSignedInTenantsThese", { tenants: notSignedIn.map(candidate => candidate.name).join(", ") })}</p>}
    {!signedIn.length && <p className="mt-3 text-sm text-gray-500">{ui("frameworks.noConnectedTenantIsSigned")}</p>}
    {loadError && <p role="alert" className="mt-3 text-sm text-red-700">{loadError}</p>}
    {rows && <div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm">
      <thead className="text-xs text-gray-500"><tr><th scope="col" className="py-2 pr-4 font-medium">{ui("common.tenant")}</th><th scope="col" className="py-2 pr-4 font-medium">{ui("frameworks.benchmark")}</th><th scope="col" className="py-2 pr-4 font-medium">{ui("common.assessed")}</th><th scope="col" className="py-2 pr-4 font-medium">{ui("frameworks.level1")}</th><th scope="col" className="py-2 pr-4 font-medium">{ui("frameworks.level2")}</th><th scope="col" className="py-2 pr-4 font-medium">{ui("frameworks.assessedSettingsLevel1Level")}</th><th scope="col" className="py-2 font-medium">{ui("common.excluded")}</th></tr></thead>
      <tbody className="divide-y divide-gray-100">{rows.map(row => {
        const level1 = row.levels.find(level => level.level === 1)
        const level2 = row.levels.find(level => level.level === 2)
        const rate = (level: typeof level1) => level ? <>{rateText(portfolioRate(level))}<span className="block text-xs font-normal text-gray-500">{uiKnown(level.headline.label)}</span>{exclusionsLabel(level.headline) && <span className="block text-xs font-normal text-gray-700">{exclusionsLabel(level.headline)}</span>}{formatLocaleDateTime(level.assessedAt) !== formatLocaleDateTime(row.assessedAt!) && <span className="block text-xs font-normal text-gray-500">{ui("frameworks.assessedAssessedAt", { assessedAt: formatLocaleDateTime(level.assessedAt) })}</span>}</> : ui("common.notAvailable")
        const excepted = distinctExclusions(row.levels.map(level => level.headline))
        return <tr key={row.tenantId}>
          <td className="py-2 pr-4 text-gray-800">{row.tenantName ?? row.tenantId}</td>
          {row.error ? <td colSpan={6} className="py-2 text-gray-500">{uiKnown(row.error)}</td> : row.assessedAt === null ? <td colSpan={6} className="py-2 text-gray-500">{row.otherBenchmark ? ui("frameworks.notAssessedOnThisBenchmark") : ui("common.notAssessed")}</td> : <>
            <td className="py-2 pr-4 text-gray-700">{row.benchmarkName ?? row.benchmark}{row.version ? <span className="block text-xs text-gray-500">{row.version}</span> : null}</td>
            <td className="py-2 pr-4 text-gray-700">{formatLocaleDateTime(row.assessedAt)}</td>
            <td className="py-2 pr-4 tabular-nums text-gray-900">{rate(level1)}</td>
            <td className="py-2 pr-4 tabular-nums text-gray-900">{rate(level2)}</td>
            <td className="py-2 pr-4 tabular-nums text-gray-700">{level1?.assessedSettings ?? 0} / {level2?.assessedSettings ?? 0}</td>
            <td className="py-2 tabular-nums text-gray-700">{excepted}</td>
          </>}
        </tr>
      })}</tbody>
    </table></div>}
  </section>
}

/** Dot colors of the partial tallies, matching the legend of the finished results. */
const CIS_TALLY_DOTS = { Present: "bg-green-500", Different: "bg-red-500", Missing: "bg-amber-500", Review: "bg-gray-300" } as const

/**
 * The running assessment in the shared run overlay. This wrapper only maps the CIS run
 * onto the overlay: its phases, tallies and partial findings are the CIS parts.
 */
function CisRunView({ run, rerun = false, error = "", policies, reference, names }: { run: AssessJobSnapshot; rerun?: boolean; error?: string; policies: BaselinePolicy[]; reference: string; names: SettingNames }) {
  const ui = useUiText()
  const phase = cisRunDisplayPhase(run)
  const steps = cisRunSteps(phase).map(step => ({ ...step, label: uiKnown(step.label) }))
  const tallies = cisRunTallies(run.findings)
  const progress = cisRunProgress(run)
  const heading = runHeadingText(phase, rerun)
  const detail = phase === "reading" ? ui("frameworks.readOfTotalPoliciesRead", { read: run.read, total: run.total })
    : phase === "comparing" ? ui("frameworks.comparedOfTotalPackPolicies", { compared: run.comparedPolicies, total: run.packPolicies })
    : phase === "saving" ? ui("frameworks.savingTheAssessmentToThis")
    : phase === "done" ? ui("frameworks.readOfTotalPoliciesRead", { read: run.read, total: run.total })
    : ui("frameworks.signingInAndPreparingThe")
  const currentName = phase === "reading" ? run.currentPolicy : phase === "comparing" ? run.currentPackPolicy : ""
  return <RunOverlay
    ariaLabel={ui("frameworks.assessmentInProgress")}
    title={heading}
    subtitle={rerun ? ui("frameworks.yourPreviousResultsAreKeptIf") : ui("frameworks.tenuvaultOnlyReadsFromYour")}
    percent={progress}
    progressLabel={ui("frameworks.assessmentProgress")}
    detail={detail}
    subDetail={currentName ? ui("frameworks.currentName", { name: currentName }) : ""}
    steps={steps}
    error={uiKnown(error)}
    focusFallbackSelector="#cis-results-header"
    summary={<>
      <div className="mt-7 flex flex-wrap items-center justify-center gap-2">
        <span className="text-xs font-medium text-gray-500">{ui("frameworks.partialTallies")}</span>
        {(["Present", "Different", "Missing", "Review"] as const).map(status => <span key={status} className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-medium tabular-nums text-gray-700 shadow-[0_1px_2px_rgba(22,21,20,0.06)]"><span aria-hidden="true" className={cn("size-2 rounded-full", CIS_TALLY_DOTS[status])} />{uiKnown(status)} {tallies[status]}</span>)}
      </div>
      <p className="mt-3 text-xs text-gray-500">{ui("frameworks.countFindingsReceivedSoFar", { count: run.findings.length })}</p>
    </>}
  >
    {/* Partial results read like the final ones: grouped by pack policy, by setting name, nothing to select yet. */}
    {!rerun && run.findings.length > 0 && <div aria-label={ui("frameworks.partialResults")} className="mt-8 max-h-[36vh] overflow-y-auto overscroll-contain rounded-3xl bg-white px-5 py-1 text-left shadow-[0_1px_2px_rgba(22,21,20,0.04)]">{groupFindingsByPolicy(run.findings).map(group => <section key={group.policyIndex} aria-label={group.policyName} className="border-t border-gray-100 py-3 first:border-t-0">
      <h3 title={group.policyName} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm"><span className="min-w-0 truncate font-medium text-gray-900">{policyDisplayName(group.policyName, reference)}</span><span className="text-xs text-gray-500">{statusMixLabel(group.counts)}</span></h3>
      <div className="mt-1 divide-y divide-gray-100">{group.findings.map(finding => <CisFindingRow key={finding.key} finding={finding} recommendations={recommendationsForFinding(policies, finding)} names={names} selectable={false} checked={false} disabled onChange={() => undefined} />)}</div>
    </section>)}</div>}
  </RunOverlay>
}

function CisExportMenu({ plan, disabled, readinessDisabled, onPdf, onFindingsCsv, onFindingsJson, onReadinessCsv, onReadinessJson }: {
  plan: Plan | null
  disabled: boolean
  readinessDisabled: boolean
  onPdf: () => void
  onFindingsCsv: () => void
  onFindingsJson: () => void
  onReadinessCsv: () => void
  onReadinessJson: () => void
}) {
  const ui = useUiText()
  const [explaining, setExplaining] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const allowed = canUse(plan, "baselineAllPlatforms")
  // The menu renders in a portal, so no card on the page can paint over it. A plan without
  // CIS exports keeps every item visible with its badge; choosing one explains the plan.
  const item = (icon: ReactNode, label: string, run: () => void, unavailable = false) => <DropdownMenuItem
    disabled={plan === null || disabled || unavailable}
    className="gap-2"
    title={allowed ? undefined : uiKnown(upgradeMessage("baselineAllPlatforms"))}
    onSelect={() => { if (allowed) run(); else setExplaining(true) }}
  >{icon}{label}{!allowed && <PlanBadge feature="baselineAllPlatforms" className="ml-auto" />}</DropdownMenuItem>
  return <>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild><button ref={trigger} type="button" className={button}>{ui("common.export")} <ChevronDown className="h-4 w-4" aria-hidden="true" /></button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {item(<FileText className="h-4 w-4" aria-hidden="true" />, ui("common.pdfReport"), onPdf)}
        {item(<FileSpreadsheet className="h-4 w-4" aria-hidden="true" />, ui("frameworks.findingsCsv"), onFindingsCsv)}
        {item(<FileJson className="h-4 w-4" aria-hidden="true" />, ui("frameworks.findingsJson"), onFindingsJson)}
        {item(<FileSpreadsheet className="h-4 w-4" aria-hidden="true" />, ui("frameworks.readinessCsv"), onReadinessCsv, readinessDisabled)}
        {item(<FileJson className="h-4 w-4" aria-hidden="true" />, ui("frameworks.readinessJson"), onReadinessJson, readinessDisabled)}
      </DropdownMenuContent>
    </DropdownMenu>
    {/* The dialog has no trigger of its own; focus returns to Export when it closes. */}
    <UpgradeDialog feature="baselineAllPlatforms" open={explaining} onOpenChange={setExplaining} onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }} />
  </>
}

/** The certification marker of a benchmark Level or an assessment, as the benchmark picker shows it. */
function CertificationChip({ certified, prefix = "" }: { certified: boolean; prefix?: string }) {
  return certified
    ? <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-green-50 px-2.5 py-0.5 text-xs font-medium text-green-800"><Check className="h-3 w-3" aria-hidden="true" />{prefix}{CIS_CERTIFIED_LABEL}</span>
    : <span className="inline-flex shrink-0 items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs text-gray-600">{prefix}{uiKnown(CIS_NOT_CERTIFIED_LABEL)}</span>
}

/** The certification and its exact scope, from the shared statement so the page and every export agree. */

function CisCertificationNote({ home, framework }: { home: boolean; framework: Framework }) {
  const ui = useUiText()
  return <footer aria-label={ui("common.cisCertification")} className="space-y-2 px-2 text-xs leading-5 text-gray-600">
    <p className="font-medium text-gray-900">{CIS_CERTIFICATION_HEADLINE}</p>
    <p>{CIS_TENANT_NOT_CERTIFIED_NOTE}</p>
    <details key={String(home)} open={home}><summary className="cursor-pointer font-medium text-blue-700">{ui("frameworks.hubLimits")}</summary>
      <p>{CIS_CERTIFICATION_SCOPE_INTRO}</p>
      <ul className={home ? "my-2 grid list-disc gap-x-6 pl-5 lg:grid-cols-2" : "list-disc pl-5"}>{certifiedScopeLines().map(line => <li key={line}>{line}</li>)}</ul>
      <p>{CIS_NOT_CERTIFIED_NOTE}</p>
      <CisRemediationLimits />
      {framework.source && <p className="mt-2">{uiKnown(framework.publisher)} · {uiKnown(framework.kind)} · <a href={framework.source} target="_blank" rel="noreferrer" className="text-blue-700 underline">{ui("common.source")}</a></p>}
    </details>
    <p className="border-t pt-2">{CIS_NOTICE.text} <a className="font-medium text-blue-700 underline" href={CIS_NOTICE.url} onClick={event => { event.preventDefault(); void bridge.app.openExternal(CIS_NOTICE.url) }}>{CIS_NOTICE.url}</a></p>
  </footer>
}

export function FrameworkDetail({ framework, standalone = false, kitImport = false }: { framework: Framework; standalone?: boolean; kitImport?: boolean }) {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  // A link can name the benchmark, version and Level to open on, such as a Governance CIS card.
  const [searchParams, setSearchParams] = useSearchParams()
  // A request for another tenant waits until that tenant is selected and its page mounts.
  const [openRequest] = useState(() => {
    const forTenant = searchParams.get("tenant")?.toLowerCase()
    return framework.id === CIS_BENCHMARKS_ID && (!forTenant || forTenant === selectedTenant?.credentials?.tenantId?.toLowerCase()) ? cisOpenRequest(searchParams) : null
  })
  const [openNote, setOpenNote] = useState("")
  // An assessment that was running when a requested saved run opened: shown as a notice, followed only on request.
  const [pendingJob, setPendingJob] = useState<OpenedWorkspace["activeJob"]>(null)
  const [policies, setPolicies] = useState<BaselinePolicy[]>([])
  const [reference, setReference] = useState("")
  const [assessment, setAssessment] = useState<Assessment | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [statusFilter, setStatusFilter] = useState("All")
  const [grouped, setGrouped] = useState(false)
  const [filter, setFilter] = useState("All")
  const [findingFilter, setFindingFilter] = useState<FindingFilter>(NO_FINDING_FILTER)
  const [page, setPage] = useState(0)
  const [preview, setPreview] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [creation, setCreation] = useState<{ success: boolean; results: { name: string; id?: string; error?: string }[]; warning?: string } | null>(null)
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null)
  const [unreadable, setUnreadable] = useState(false)
  const [historyRefused, setHistoryRefused] = useState(false)
  const [historyNotice, setHistoryNotice] = useState("")
  const [activeLookupFailed, setActiveLookupFailed] = useState(false)
  // Until the saved workspace has loaded, the CIS page does not know whether it has results to show.
  const [workspaceLoading, setWorkspaceLoading] = useState(() => !!selectedTenant?.credentials?.tenantId)
  const [historical, setHistorical] = useState(false)
  const [kitBenchmark, setKitBenchmark] = useState("")
  const [kitVersion, setKitVersion] = useState("")
  const [kitDetected, setKitDetected] = useState<{ id: string; version?: string }>({ id: "" })
  const [kitFiles, setKitFiles] = useState<KitFile[]>([])
  const [kitConversion, setKitConversion] = useState<KitConversion | null>(null)
  const [loadedKitLevel, setLoadedKitLevel] = useState<KitLevel | null>(null)
  const [denominator, setDenominator] = useState<DenominatorEntry[] | undefined>(undefined)
  const [recommendationList, setRecommendationList] = useState<RecommendationList | undefined>(undefined)
  const [exclusion, setExclusion] = useState<{ owner: string; reason: string; expiresOn: string; findings: Finding[]; runId: string; error: string } | null>(null)
  const excludeButton = useRef<HTMLButtonElement>(null)
  const [cisScopeOpen, setCisScopeOpen] = useState(false)
  const [cisExceptionsOpen, setCisExceptionsOpen] = useState(false)
  const [cisRun, setCisRun] = useState<AssessJobSnapshot | null>(null)
  // The assessment a just-finished run produced: its results are revealed with a short animation.
  const [revealedRunId, setRevealedRunId] = useState<string | null>(null)
  const [cisCatalog, setCisCatalog] = useState<CisBenchmark[] | null>(() => framework.id === CIS_BENCHMARKS_ID ? cachedCisCatalog(selectedTenant?.credentials?.tenantId) : null)
  const [cisCatalogMessage, setCisCatalogMessage] = useState("")
  const [cisCatalogLoading, setCisCatalogLoading] = useState(false)
  const catalogGeneration = useRef(0)
  // Where the running action and its error show: next to the step that started them.
  const [busyAt, setBusyAt] = useState<ActionArea>("compare")
  const [errorAt, setErrorAt] = useState<ActionArea>("compare")
  const [packRetry, setPackRetry] = useState<{ benchmark: CisBenchmark; level: 1 | 2 } | null>(null)

  const view = searchParams.get("view") ?? (openRequest ? "results" : "home")
  const setupRequested = view === "setup"
  const savedRun = searchParams.get("savedRun")
  const navigateHub = (next: string, run = next === "results" ? assessment?.runId : undefined) => setSearchParams({ view: next, ...(run ? { savedRun: run } : {}) })
  const setSetupRequested = (value: boolean) => navigateHub(value ? "setup" : "results")
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (standalone && view !== "results") headingRef.current?.focus()
  }, [view])
  const [assignmentTarget, setAssignmentTarget] = useState<AssignmentTarget>()
  const [fix, setFix] = useState<{ assessment: Assessment; policies: BaselinePolicy[]; findings: Finding[] } | null>(null)
  const [verification, watch] = useState<{ id: string; run: string; rollback: boolean }>()
  const watchCheck = (id: string, run: string, rollback = false) => watch({ id, run, rollback })
  const [remediationFocus, setRemediationFocus] = useState<{ id: string; at: number; rollback?: RollbackPreview } | null>(null)
  // When a remediation or rollback was last applied: results assessed before it are out of date.
  const [appliedAt, setAppliedAt] = useState<string | null>(null)
  const [settingNames, setSettingNames] = useState<SettingNames>(() => cachedCisSettingNames())
  const [savedOpen, setSavedOpen] = useState(false)
  const [scrollTarget, setScrollTarget] = useState<{ target: "results" | "exclusions" | "saved"; at: number } | null>(null)
  const resultsHeader = useRef<HTMLDivElement>(null)
  const exclusionsPanel = useRef<HTMLDetailsElement>(null)
  const savedPanel = useRef<HTMLDetailsElement>(null)
  const exportNotice = useSaveNotice()
  const cisRunGeneration = useRef(0)
  const isCis = framework.id === CIS_BENCHMARKS_ID
  const outOfDate = !!appliedAt && !!assessment && Date.parse(assessment.assessedAt) < Date.parse(appliedAt)
  const stage = isCis ? (workspaceLoading ? "loading" : cisStage({ hasRun: !!cisRun, hasAssessment: !!assessment, setupRequested })) : null
  // While a run overlays the page, the content underneath keeps the stage it had when the run
  // started (setup for a first run), so nothing unmounts, the document keeps its height and the
  // scroll position survives a failed run. The overlay covers it and its wrapper is inert.

  const contentStage = !isCis || stage === "loading" ? stage : view === "results" && assessment ? "results"
    : view === "home" && !workspaceLoading ? "home" : view === "history" || view === "saved" ? view : "setup"
  const fromKit = isCis && isKitPackReference(reference, (kitConversion?.packs ?? []).map(pack => pack.reference), policies)
  const credentials = selectedTenant?.credentials
  // A pack comparison outside CIS reads the tenant in one request; it runs as a background
  // task so it finishes, and is saved to the workspace, even after navigating away.
  const compareKey = credentials?.tenantId ? `assess:${credentials.tenantId.toLowerCase()}:${framework.id}` : undefined
  const compareTask = useBackgroundTask(isCis ? undefined : compareKey)
  const comparing = compareTask?.status === "running"
  // Reports of licensed CIS content are Pro and MSP; the main process checks the same plan.
  const plan = useTenantPlan(credentials?.tenantId)
  const { status: licenseStatus } = useLicense()
  const tenants = useTenants()
  const hasPortfolio = plan === "msp" || tenants.some(tenant => tenant.credentials?.tenantId && tenantPlan(tenantLicense(licenseStatus, tenant.credentials.tenantId)) === "msp")
  const denied = useTenantAccess(credentials?.tenantId).reason("restore", ["intune"])
  const canRemediate = !denied && allowsCisRemediation(plan, tenantLicense(licenseStatus, credentials?.tenantId)?.cisRemediation)
  // The plan the page explains, shared with the sidebar entry: the signed-in tenant's own plan, or the
  // machine plan when no signed-in tenant is selected; undefined while it is not known yet.
  const selectedPlan = useSelectedTenantPlan()
  // CIS work (catalog, pack loads, runs) starts only once the signed-in tenant's plan is known to include
  // CIS Benchmarks, so an unresolved plan sends nothing the main process would refuse, and a later plan
  // change is followed.
  const cisAllowed = isCis && canUse(plan, "baselineAllPlatforms")
  // Until the plan is known, neither the picker nor the preview shows, so a Pro tenant never sees the preview flash.
  const cisPlanPending = isCis && !cisAllowed && selectedPlan === undefined
  // CIS Benchmarks is Pro and MSP. A plan without it (Community, no license, or a tenant whose plan
  // cannot be used) shows no benchmark picker; saved assessments from an earlier plan stay readable.
  const cisLocked = isCis && !cisAllowed && selectedPlan !== undefined && !canUse(selectedPlan, "baselineAllPlatforms")
  // A machine plan with CIS Benchmarks but no signed-in tenant: the page asks for a sign-in, not a plan.
  const cisNeedsSignIn = isCis && !cisAllowed && !cisPlanPending && !cisLocked
  // Where a new assessment would start, such a page shows the preview of what Pro and MSP add; saved
  // results keep their read-only view, and nothing replaces the note while saved results load.

  const { confirm, confirmDialog } = useConfirm()
  // CIS exports open the Save dialog like the Governance exports; the notice shows next to the button used.
  const [exportOrigin, setExportOrigin] = useState<ExportOrigin>("header")
  const saveCisFile = (data: string, name: string, encoding: "utf8" | "base64" = "utf8") => exportNotice.save(() => saveFile(data, name, encoding))
  /** A CIS export the main process builds and saves through the Save dialog itself, whatever its size; a failure shows as the page error. */
  const saveInMain = async (body: Record<string, unknown>) => {
    const outcome = await request<{ name: string; saved: boolean; path?: string }>({ ...body, save: "dialog" })
    await exportNotice.save(() => outcome.saved ? { saved: true, fileName: outcome.path?.split(/[\\/]/).pop() ?? outcome.name, ...(outcome.path ? { path: outcome.path } : {}) } : { saved: false, fileName: outcome.name })
  }
  /** The status, error and saved file of a CIS export, shown next to the buttons that started it. */
  const exportStatus = (origin: ExportOrigin) => isCis && exportOrigin === origin && <>
    {busy && busyAt === "export" && <p role="status" className="w-full text-sm text-gray-600">{busy}</p>}
    {error && errorAt === "export" && <p role="alert" className="w-full rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800">{uiKnown(error)}</p>}
    <Notice result={exportNotice.result} onDismiss={exportNotice.clear} className="w-full" />
  </>
  const exportSaved = (format: "pdf" | "csv" | "json", runId?: string, origin: ExportOrigin = "header") => {
    if (isCis) setExportOrigin(origin)
    void perform(ui("frameworks.exportingFormat", { format: format.toUpperCase() }), async () => {
      const body = { action: `workspace-${format}`, tenantId: credentials?.tenantId, tenantName: selectedTenant?.name, frameworkId: framework.id, ...(runId ? { runId } : {}) }
      if (isCis) await saveInMain(body)
      else saveExport((await request<{ file: ExportFile }>(body)).file)
    }, isCis ? "export" : "compare")
  }
  const workspaceQueue = useRef<Promise<unknown>>(Promise.resolve())
  const suppressedDraft = useRef<string | null>(null)
  const workspaceRequest = <T = WorkspaceView,>(action: string, extra: object = {}) => {
    const task = workspaceQueue.current.catch(() => undefined).then(() => request<T>({ action, tenantId: credentials?.tenantId, frameworkId: framework.id, ...extra }))
    workspaceQueue.current = task
    return task
  }
  const shownAssessment = useRef<Assessment | null>(null)
  useEffect(() => { shownAssessment.current = assessment }, [assessment])
  const appliedCompareFinish = useRef<number | undefined>(undefined)
  useEffect(() => {
    const finishedAt = compareTask?.finishedAt
    if (isCis || compareTask?.status !== "completed" || !finishedAt) return
    if (appliedCompareFinish.current === finishedAt) return
    // A comparison started before this mount finished into setters that no longer exist, so
    // show its saved run from the workspace it was recorded in. The marker and the applied
    // stamp are only settled once that run is on screen, so leaving mid-load or a failed
    // read keeps the result restorable on the next open.
    let active = true
    // Captured before the read, so only this marker can be settled by its answer. A marker a
    // newer run writes while the read is in flight stays for that run's own restoration.
    const markerRunId = peekBackgroundCompare(credentials?.tenantId, framework.id)
    void workspaceRequest("workspace-load").then((saved) => {
      if (!active) return
      setWorkspace(saved)
      const marked = markerRunId ? saved.history.find((entry) => entry.assessment.runId === markerRunId) : undefined
      const latest = currentSavedAssessment(saved)
      const target = marked ? { assessment: marked.assessment, policies: marked.policies } : latest
      if (!target) return
      if (shownAssessment.current?.runId !== target.assessment.runId) showSavedResults(target.assessment, { policies: target.policies, reference: target.assessment.reference })
      appliedCompareFinish.current = finishedAt
      if (markerRunId) clearBackgroundCompare(credentials?.tenantId, framework.id, markerRunId)
    }).catch(() => undefined)
    return () => { active = false }
  }, [isCis, compareTask?.status, compareTask?.finishedAt, credentials?.tenantId, framework.id])
  /**
   * Shows a saved assessment as read-only results with its pack, and clears any selection made on
   * other results. It never replaces newer results already on screen, such as a fresh run.
   */
  function showSavedResults(saved: Assessment, pack: CisRunPack) {
    const shown = shownAssessment.current
    if (shown && (shown.runId === saved.runId || Date.parse(shown.assessedAt) >= Date.parse(saved.assessedAt))) return
    setPolicies(pack.policies); setReference(pack.reference)
    if (isCis) setFilter(saved.findings.some(openFinding) ? "Open" : "All")
    setAssessment(saved); setHistorical(true); setSelected(new Set()); setPreview(false); setConfirmed(false); setCreation(null); setPage(0)
  }
  /**
   * Opens the saved workspace. On the CIS page main answers with the workspace and the assessment
   * still running for it in one consistent call, retried like a status poll. The newest saved
   * assessment shows as read-only results, so nothing is selected, excluded or remediated from
   * older evidence, and a running assessment is followed with its own pack. When the call still
   * fails, the workspace is loaded on its own and a notice offers to check again.
   */
  async function openWorkspace(mounted: () => boolean, first: boolean) {
    // A run started or followed after this request was sent makes the whole answer stale: its
    // workspace and running job must not replace that run's progress or newer results. A tenant
    // change mounts a new page, which `mounted` covers.
    const runGeneration = cisRunGeneration.current
    const current = () => mounted() && cisRunGeneration.current === runGeneration
    // Captured before the read: only this marker may be settled by the answer, never one a
    // comparison finishing during the read has just written.
    const backgroundRunId = first && !isCis ? peekBackgroundCompare(credentials?.tenantId, framework.id) : null
    let opened: OpenedWorkspace
    let lookupFailed = false
    if (isCis) {
      try { opened = await pollCisStatus(() => workspaceRequest<OpenedWorkspace>("workspace-open"), { retryable: retryableStatusPoll, current }) }
      catch (e) {
        if (!current()) return
        if (isWorkspaceUnreadableError(e instanceof Error ? e.message : String(e))) throw e
        lookupFailed = true
        // A failure of this fallback read is just as stale once a newer run started.
        try { opened = { workspace: await workspaceRequest("workspace-load"), activeJob: null } }
        catch (fallback) { if (!current()) return; throw fallback }
      }
    } else opened = { workspace: await workspaceRequest("workspace-load"), activeJob: null }
    if (!current()) return
    const saved = opened.workspace
    setWorkspace(saved)
    if (first) { setPolicies(saved.policies); setReference(saved.reference); setRecommendationList(saved.recommendationList) }
    if (!isCis) {
      // A comparison that finished in the background while this page was closed opens on its result.
      const backgroundRun = backgroundRunId ? saved.history.find((entry) => entry.assessment.runId === backgroundRunId) : undefined
      if (backgroundRun) {
        showSavedResults(backgroundRun.assessment, { policies: backgroundRun.policies, reference: backgroundRun.assessment.reference })
        clearBackgroundCompare(credentials?.tenantId, framework.id, backgroundRunId!)
      } else if (backgroundRunId) clearBackgroundCompare(credentials?.tenantId, framework.id, backgroundRunId)
      return
    }
    setActiveLookupFailed(lookupFailed)
    const latest = currentSavedAssessment(saved)
    // A requested saved run opens read-only, the exact run the link named; when it is gone the page
    // opens as it otherwise would and says so. A later check for a running assessment keeps it.
    const requested = openRequest && credentials ? requestedAssessment(saved.history, credentials.tenantId, openRequest) : null
    if (first && openRequest) {
      if (!requested && (openRequest.runId || openRequest.benchmark || openRequest.signal)) {
        const benchmark = openRequest.benchmark ? [benchmarkTitle(openRequest.benchmark), openRequest.version, openRequest.level && ui("frameworks.levelLevel", { level: openRequest.level })].filter(Boolean).join(" ") : ""
        setOpenNote(benchmark
          ? latest ? ui("frameworks.theSavedAssessmentOfBenchmark", { benchmark }) : ui("frameworks.theSavedAssessmentOfBenchmarkWas", { benchmark })
          : latest ? ui("frameworks.theSavedAssessmentWasNot") : ui("frameworks.theSavedAssessmentWasNotFound"))
      }
      setSearchParams(old => { const next = new URLSearchParams(old); for (const key of CIS_OPEN_PARAMS) next.delete(key); next.set("view", "results"); if (requested) next.set("savedRun", requested.assessment.runId); return next }, { replace: true })
    }
    if (requested) showSavedResults(requested.assessment, { policies: requested.policies, reference: requested.assessment.reference })
    else if (latest) showSavedResults(latest.assessment, { policies: saved.policies, reference: saved.reference })
    const job = opened.activeJob
    // A running assessment replaces the shown results when it finishes, so it is only followed
    // at once when no saved run was requested; otherwise a notice offers to view its progress.
    if (job && requested && openRequest?.runId) setPendingJob(job)
    else if (job) void trackCisJob({ policies: job.policies, reference: job.reference }, async () => job.jobId)
  }
  function showOpenError(e: unknown) {
    const message = errorText(e)
    if (isWorkspaceUnreadableError(message)) setUnreadable(true)
    else { setError(message); setErrorAt("compare") }
  }
  useEffect(() => {
    if (!credentials?.tenantId) return
    let active = true
    void openWorkspace(() => active, true).catch(e => { if (active) showOpenError(e) }).finally(() => { if (active) setWorkspaceLoading(false) })
    return () => { active = false }
  }, [credentials?.tenantId, framework.id])
  function retryActiveLookup() {
    if (!credentials?.tenantId || cisRun) return
    setActiveLookupFailed(false)
    void openWorkspace(() => true, false).catch(showOpenError)
  }
  useEffect(() => {
    if ((isCis && !cisAllowed && !kitImport) || !workspace || historical || JSON.stringify({ policies, reference }) === suppressedDraft.current) return
    suppressedDraft.current = null
    let active = true
    void workspaceRequest("workspace-save", { policies, reference }).then(saved => { if (active) setWorkspace(saved) }).catch(e => { if (active) { setError(ui("frameworks.workspaceWasNotSavedError", { error: uiKnown(errorText(e)) })); setErrorAt("compare") } })
    return () => { active = false }
  }, [policies, reference, !!workspace, historical, cisAllowed, kitImport])
  const chosen = isCis ? [] : assessment?.findings.filter(f => selected.has(f.key)) ?? []
  const payloads = [...new Set(chosen.map(f => f.policyIndex))].map(index => remediationPayload(policies[index]!, chosen.filter(f => f.policyIndex === index).map(f => policies[index]!.settings[f.settingIndex]!), reference))
  function reset() { setExclusion(null); setOpenNote(""); setHistorical(false); setAssessment(null); setSelected(new Set()); setPreview(false); setConfirmed(false); setCreation(null); setPage(0) }
  /** Runs one page action; its status and any error show in `area`, next to the control that started it. */
  async function perform(label: string, action: () => Promise<void>, area: ActionArea = "compare") {
    setBusy(label); setBusyAt(area); setError(""); setErrorAt(area)
    try { await action() } catch (e) { const message = (e instanceof Error && errorText(e)) || ui("common.theRequestFailed"); setError(message); if (isWorkspaceUnreadableError(message)) setUnreadable(true); refreshFullHistory(message) } finally { setBusy("") }
  }
  /** After a save was refused for a full history, reload the workspace so the alert shows the current count. */
  function refreshFullHistory(message: string, current: () => boolean = () => true) {
    if (!isHistoryFullError(message)) return
    if (isCis) setHistoryRefused(true)
    void workspaceRequest("workspace-load").then(saved => { if (current()) setWorkspace(saved) }).catch(() => undefined)
  }
  useEffect(() => () => { cisRunGeneration.current += 1 }, [])
  // A full history blocks new assessments: the main process reports it on load and refuses to save more.
  const historyAlertId = useId()
  const historyCount = workspace?.history.length ?? 0
  const historyFull = !!workspace?.capacity?.full || historyRefused || isHistoryFullError(error)
  const removableHistory = removableRuns(workspace?.history ?? [], workspace?.waitingChecks).length
  const protectedHistory = historyCount - KEEP_NEWEST_ASSESSMENTS > removableHistory ? ui("frameworks.hubProtectedRuns") : ""
  const historyBlocked = historyFull ? { title: ui("frameworks.savedAssessmentHistoryIsFullRemove"), "aria-describedby": historyAlertId } : undefined
  async function removeOlderAssessments() {
    if (!workspace || removableHistory <= 0 || busy) return
    const removing = removableHistory
    if (!(await confirm({ title: ui("frameworks.removeOlderAssessments2"), description: [ui("frameworks.thisKeepsTheNewestKept", { count: removing, kept: KEEP_NEWEST_ASSESSMENTS }), protectedHistory].filter(Boolean).join(" "), confirmLabel: ui("frameworks.removeCountAssessments", { count: removing }), destructive: true }))) return
    void perform(ui("frameworks.removingOlderAssessments"), async () => {
      const saved = await workspaceRequest("workspace-prune-history", { keep: KEEP_NEWEST_ASSESSMENTS })
      setWorkspace(saved)
      setHistoryRefused(false)
      if (assessment && !saved.history.some(entry => entry.assessment.runId === assessment.runId)) { setPolicies(saved.policies); setReference(saved.reference); reset() }
    }, "cleanup")
  }
  function deletionWarning(description: string, checks: WaitingCheck[]) {
    if (!checks.length) return description
    return description + " " + ui("frameworks.hubDeleteCheck", { checks: checks.map(check => check.title + " (" + check.id + ")").join(", ") })
  }
  async function deleteHistory(checks: WaitingCheck[], runId?: string) {
    try {
      return await workspaceRequest(runId !== undefined ? "workspace-delete-assessment" : "workspace-delete", {
        ...(runId !== undefined ? { runId } : {}), ...(checks.length ? { checkIds: checks.map(check => check.id) } : {}),
      })
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 409 && !unreadable) setWorkspace(await workspaceRequest("workspace-load"))
      throw error
    }
  }
  async function deleteAssessment(runId: string) {
    const checks = workspace?.waitingChecks?.filter(check => check.runId === runId) ?? []
    if (!await confirm({ title: ui("frameworks.deleteSavedAssessment"), description: deletionWarning(ui("frameworks.deleteThisSavedAssessment"), checks), confirmLabel: ui("common.delete"), destructive: true })) return
    void perform(ui("frameworks.deletingAssessment"), async () => {
      const saved = await deleteHistory(checks, runId)
      setWorkspace(saved)
      setHistoryRefused(false)
      setPolicies(saved.policies)
      setReference(saved.reference)
      reset()
    })
  }
  function startCisAssessment() { runPack({ policies, reference }) }
  function runPack(capturedPack: CisRunPack) {
    if (!isCis || cisRun || !credentials) return
    void trackCisJob(capturedPack, () => startJob(capturedPack))
  }
  async function startJob(pack: CisRunPack) {
    requireCurrentCisAccess()
    return (await request<{ jobId: string }>({ action: "assess-start", tenantId: credentials?.tenantId, appId: credentials?.appId, frameworkId: framework.id, reference: pack.reference, policies: pack.policies })).jobId
  }
  /**
   * Follows one assessment job until it finishes. A re-run leaves the shown results in place
   * until the new ones arrive, and a failed run leaves them unchanged.
   */
  async function trackCisJob(capturedPack: CisRunPack, jobFor: () => Promise<string>) {
    if (!isCis || !credentials) return
    const generation = ++cisRunGeneration.current
    const current = () => cisRunGeneration.current === generation
    const tenantId = credentials.tenantId
    // Starting or following a run answers the question a failed running-assessment check left open.
    setError(""); setErrorAt("compare"); setHistoryNotice(""); setActiveLookupFailed(false); setOpenNote(""); setPendingJob(null); setRevealedRunId(null)
    setBusy(ui("frameworks.readingTenantPoliciesAndComparingSettings2")); setBusyAt("compare")
    setCisRun({ jobId: "", phase: "connecting", status: "running", state: "running", tenantId, frameworkId: framework.id, read: 0, total: 0, currentPolicy: "", comparedPolicies: 0, packPolicies: capturedPack.policies.length, currentPackPolicy: "", findings: [], nextSince: 0, error: null, assessment: null })
    try {
      const jobId = await jobFor()
      // Record the run in the shared store first, so its finish is announced (and scores are
      // invalidated) even if the refresh below fails. The refresh then fills in live progress.
      noteCisJobStarted({ jobId, tenantId, frameworkId: framework.id, reference: capturedPack.reference, phase: "connecting", status: "running", read: 0, total: 0, currentPolicy: "", comparedPolicies: 0, packPolicies: capturedPack.policies.length, currentPackPolicy: "", findingsCount: 0, error: null, runId: null, startedAt: new Date().toISOString(), finishedAt: null })
      void refreshCisJobs()
      if (!current()) return
      let accumulation = emptyCisRunAccumulation()
      for (;;) {
        if (!current()) return
        const since = accumulation.since
        const snapshot = await pollCisStatus(() => request<AssessJobSnapshot>({ action: "assess-status", jobId, tenantId, frameworkId: framework.id, since }), { retryable: retryableStatusPoll, current })
        if (!current()) return
        accumulation = accumulateCisFindings(accumulation, snapshot.findings, snapshot.nextSince)
        if (snapshot.phase === "failed") {
          setError(snapshot.error || ui("frameworks.assessmentFailed"))
          refreshFullHistory(snapshot.error ?? "", current)
          setCisRun(null)
          return
        }
        if (snapshot.phase === "done") {
          const completed = snapshot.assessment
          if (!completed) {
            setError(ui("frameworks.assessmentFinishedWithoutResults"))
            setCisRun(null)
            return
          }
          const installPack = resolveCisRunCompletion(capturedPack, { reference: completed.reference, packPolicies: snapshot.packPolicies })
          if (!installPack) {
            setError(ui("frameworks.assessmentFinishedForADifferent"))
            setCisRun(null)
            return
          }
          setPolicies(installPack.policies); setReference(installPack.reference)
          // A re-run over shown results keeps the finding filters; a first run prioritizes outstanding work.
          if (!shownAssessment.current) { setFilter(completed.findings.some(openFinding) ? "Open" : "All"); setFindingFilter(NO_FINDING_FILTER); setStatusFilter("All") }
          setHistorical(false); setSelected(new Set()); setPreview(false); setConfirmed(false); setCreation(null); setPage(0)
          navigateHub("results", completed.runId)
          setOpenNote("")
          setRevealedRunId(completed.runId)
          setAssessment(completed)
          setCisRun(null)
          // The results show at once; the saved history and trend follow in the background.
          void workspaceRequest("workspace-load").then(saved => { if (current()) setWorkspace(saved) }).catch(() => { if (current()) setHistoryNotice(ui("frameworks.theNewResultsAreSaved")) })
          return
        }
        setCisRun({ ...snapshot, findings: accumulation.findings })
        await new Promise(resolve => setTimeout(resolve, 600))
      }
    } catch (e) {
      if (!current()) return
      const message = e instanceof Error ? e.message : ui("common.theRequestFailed")
      setError(message)
      if (isWorkspaceUnreadableError(message)) setUnreadable(true)
      refreshFullHistory(message, current)
      setCisRun(null)
    } finally {
      if (current()) setBusy("")
    }
  }
  /**
   * Loads the benchmark catalog, on open and on Refresh or Retry. Cached entries stay on screen
   * while it loads and when it fails. The answer, entries and error alike, is dropped when the
   * page closed, a newer catalog load was sent or a run started after it was sent.
   */
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  async function loadCisCatalog() {
    const tenantId = credentials?.tenantId
    if (!tenantId) return
    const runGeneration = cisRunGeneration.current
    const mine = ++catalogGeneration.current
    const current = () => mountedRef.current && cisRunGeneration.current === runGeneration && catalogGeneration.current === mine
    setCisCatalogLoading(true); setCisCatalogMessage("")
    try {
      const catalog = await request<CisCatalog>({ action: "cis-catalog", tenantId, frameworkId: framework.id })
      if (!current()) return
      setCisCatalog(catalog.benchmarks)
      rememberCisCatalog(tenantId, catalog.benchmarks)
      if (!catalog.benchmarks.length) setCisCatalogMessage(ui("frameworks.noBenchmarksAreAvailableFrom"))
    } catch (e) {
      if (!current()) return
      setCisCatalogMessage((e instanceof Error && errorText(e)) || ui("frameworks.theAvailableBenchmarksCouldNot"))
    } finally { if (catalogGeneration.current === mine && mountedRef.current) setCisCatalogLoading(false) }
  }
  // The catalog loads when the page opens, so a benchmark can be chosen without a click first,
  // and again on the way back to setup when a run made the first answer stale.
  useEffect(() => {
    if (cisAllowed && credentials?.tenantId) void loadCisCatalog()
    return () => { catalogGeneration.current++ }
  }, [plan, credentials?.tenantId])
  useEffect(() => { if ((stage === "setup" || contentStage === "home") && cisAllowed && !cisCatalog && !cisCatalogLoading && !cisCatalogMessage) void loadCisCatalog() }, [stage, contentStage, cisAllowed])
  // Display names of the settings and choices on screen, read once per definition; the same
  // stale-response rule as a run applies, and without names the raw values stay.
  const shownFindings = cisRun?.findings.length ? cisRun.findings : assessment?.findings
  useEffect(() => {
    if (!isCis || !credentials?.tenantId || !credentials.appId || !shownFindings?.length) return
    const runGeneration = cisRunGeneration.current
    const ids = settingDefinitionIdsIn(shownFindings.flatMap(finding => [finding.recommended, ...finding.observed.map(observation => observation.value)]))
    void loadCisSettingNames({ tenantId: credentials.tenantId, appId: credentials.appId }, ids)
      .then(read => { if (mountedRef.current && cisRunGeneration.current === runGeneration) setSettingNames(read) })
      .catch(() => undefined)
  }, [isCis, credentials?.tenantId, assessment?.runId, cisRun?.findings.length])
  // Actions that open something further down the page bring it into view.
  useEffect(() => {
    if (!scrollTarget) return
    const element = scrollTarget.target === "results" ? resultsHeader.current : scrollTarget.target === "exclusions" ? exclusionsPanel.current : savedPanel.current
    element?.scrollIntoView?.({ behavior: "smooth", block: "start" })
  }, [scrollTarget, contentStage])
  const scrollTo = (target: "results" | "exclusions" | "saved") => setScrollTarget({ target, at: Date.now() })
  async function loadDeliveredPack(benchmark: CisBenchmark, level: 1 | 2, start = false) {
    if (!cisAllowed) return
    setPackRetry({ benchmark, level })
    await perform(ui("frameworks.loadingBenchmarkPack"), async () => {
      const result = await request<{ benchmark: string; version: string; level: number; reference: string; policyCount: number; settingCount: number }>({ action: "cis-fetch-pack", tenantId: credentials?.tenantId, frameworkId: framework.id, benchmark: benchmark.id, version: benchmark.version, level })
      reset()
      setLoadedKitLevel(null)
      const saved = await workspaceRequest("workspace-load")
      setWorkspace(saved); setPolicies(saved.policies); setReference(saved.reference || result.reference)
      setPackRetry(null)
      if (start && mountedRef.current && saved.reference === result.reference && !saved.capacity.full) {
        await trackCisJob({ policies: saved.policies, reference: saved.reference }, () => startJob(saved))
      }
    }, "load")
  }
  /** New assessments and exports follow the same plan rule as the main process. */
  function requireCurrentCisAccess(): void {
    if (!canUse(plan, "baselineAllPlatforms")) throw new Error(upgradeMessage("baselineAllPlatforms"))
  }
  /** Build Kit import needs the internal CIS claim, read again from the main process before acting. */
  async function requireCurrentKitImport(): Promise<void> {
    if (!kitImport || !(await refreshInternalCisBenchmarks())) throw new Error(ui(KIT_IMPORT_ONLY))
  }
  function clearKit() { setKitConversion(null); setKitDetected({ id: "" }); setKitFiles([]); setKitBenchmark(""); setKitVersion(""); setLoadedKitLevel(null); setPolicies([]); setReference(""); reset() }
  function applyKitConversion(files: KitFile[], id: string, version?: string) {
    const conversion = convertKit(files, { id, ...(version ? { version } : {}) })
    setLoadedKitLevel(null)
    setKitConversion(conversion); setKitDetected({ id: conversion.summary.benchmark, version: conversion.summary.version }); setKitBenchmark(conversion.summary.benchmark); setKitVersion(conversion.summary.version)
  }
  // Search and level narrow the findings first; the status chips count and filter within them.
  const findingText = useMemo(() => {
    const cache = new WeakMap<Finding, string>()
    return (finding: Finding) => {
      let text = cache.get(finding)
      if (text === undefined) cache.set(finding, text = findingSearchText(finding, policies, reference))
      return text
    }
  }, [policies, reference])
  const levels = isCis && assessment ? findingLevels(assessment.findings, policies) : []
  const shownFindingFilter: FindingFilter = { ...findingFilter, level: levels.includes(findingFilter.level as KitLevel) ? findingFilter.level : 0 }
  const searching = statusFilter !== "All" || shownFindingFilter.query.trim() !== "" || shownFindingFilter.level !== 0
  const searched = assessment ? filterFindings(assessment.findings, policies, shownFindingFilter, findingText).filter(f => statusFilter === "All" || f.status === statusFilter) : []

  const owned = (finding: Finding) => !!workspace?.work?.entries[workKey(policies, finding) ?? ""]?.owner
  const scopeNames = useScopeNames(isCis && !historical && contentStage === "results" ? assessment : null, credentials?.tenantId, credentials?.appId)
  const selectedFinding = isCis && contentStage === "results" && savedRun && savedRun === assessment?.runId ? assessment?.findings.find(f => f.key === searchParams.get("finding")) : undefined
  function visitFinding(key?: string, manual = false) {
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (assessment) next.set("savedRun", assessment.runId)
      if (key) next.set("finding", key)
      else next.delete("finding")
      if (manual) next.set("manual", "1")
      else next.delete("manual")
      return next
    })
  }
  const lastFinding = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (selectedFinding) {
      document.getElementById(searchParams.has("manual") ? "hub-manual" : "hub-detail")?.focus()
    } else if (lastFinding.current) {
      document.getElementById("finding-" + lastFinding.current)?.focus()
    }
    lastFinding.current = selectedFinding?.key
  }, [selectedFinding, searchParams])
  const findings = selectedFinding ? [selectedFinding] : searched.filter(f => filter === "All" || (filter === "Open" ? openFinding(f) : filter === "Owned" ? owned(f) : f.status === filter))
  const deviatingKeys = deviatingFindingKeys(findings)
  // Keep hidden selections for when the filter clears, outside the visible action lists.
  const hiddenSelected = new Set(hiddenSelectedKeys(selected, findings))
  const hiddenSelectedText = hiddenSelected.size ? ui("frameworks.countHiddenByTheFilters", { count: hiddenSelected.size }) : ""
  function showAllFindings() {
    setFilter("All")
    setFindingFilter(NO_FINDING_FILTER)
    setStatusFilter("All")
    setPage(0)
    if (selectedFinding) visitFinding()
  }
  const allDeviatingSelected = deviatingKeys.every(key => selected.has(key))
  function selectAllDeviating() { setSelected(old => new Set([...old, ...deviatingKeys])); setPreview(false); setConfirmed(false) }
  function findingWork(finding: Finding, run: Assessment) {
    const key = workKey(policies, finding)
    if (!key) return null
    const saved = workspace?.work?.entries[key]
    const save = (work: CisWork) => void perform(ui("common.save"), async () => {
      setWorkspace(await workspaceRequest("workspace-cis-work", { runId: run.runId, findingKey: finding.key, work }))
    })
    return <FindingWork key={JSON.stringify([run.runId, key, saved])} saved={saved} busy={!!busy} save={canUse(plan, "baselineAllPlatforms") && !historical ? save : undefined} />
  }
  const exceptions = workspace?.exceptions
  const recommendationLists = workspace?.recommendationLists
  // Exception dates are local dates; today is read once per render.
  const today = localDate()
  // readinessFor holds the one exclusion rule that the trend, portfolio, Governance card, exports and PDF also use.
  const readiness = useMemo(() => assessment && isCis ? readinessFor({ assessment, policies }, { history: workspace?.history ?? [], ...(recommendationList ? { recommendationList } : {}), ...(recommendationLists ? { recommendationLists } : {}), ...(exceptions ? { exceptions } : {}) }, today, denominator) : null, [assessment, isCis, policies, denominator, recommendationList, recommendationLists, exceptions, workspace?.history, today])
  const excludedKeys = useMemo(() => readiness && assessment ? excludedFindingKeys(readiness, assessment, policies) : new Set<string>(), [readiness, assessment, policies])
  // Identifier coverage stays for Build Kit imports and for packs without a recommendation list.
  const coverageShown = (level: { recommendations: unknown[] }) => !!kitConversion || !level.recommendations.length
  const history = workspace?.history
  const trend = useMemo(() => isCis && history ? cisReadinessTrend(history, recommendationList, exceptions, today, recommendationLists) : [], [isCis, history, recommendationList, exceptions, today, recommendationLists])
  const drift = cisDriftSignals(trend)
  const currentDrop = (entry: typeof drift[number]) => entry.assessedAt === assessment?.assessedAt && entry.benchmark === readiness?.benchmark && entry.version === readiness?.version
  const dropNotice = (entry: typeof drift[number]) => <p key={`drift-${entry.level}-${entry.benchmark}-${entry.version}`} role="alert" className="mt-2 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">{ui("frameworks.levelLevelReadinessDroppedPoints", { level: entry.level, points: ((entry.previousRate - entry.currentRate) * 100).toFixed(1), currentRate: rateText(entry.currentRate), benchmark: benchmarkTitle(entry.benchmark, entry.benchmarkName), version: entry.version })}</p>
  const groups = trendGroups(trend)
  // The trend summary follows the benchmark and version of the results on screen.
  const shownGroup = groups.find(group => readiness && group.benchmark === readiness.benchmark && group.version === readiness.version) ?? groups[0]
  const trendByRun = new Map(trend.map(point => [point.runId, point]))
  // Display names of the benchmarks saved in this workspace, for exceptions of other benchmarks.
  const benchmarkNames = new Map(trend.map(point => [point.benchmark, point.benchmarkName ?? null]))
  // The current headlines of every saved benchmark that count each exclusion, named in the panel and before removal.
  const usedElsewhere = useMemo(() => new Map([...exclusionUse(trend)].map(([id, uses]) => [id, [...new Set(uses.map(use => ui("frameworks.benchmarkVersionLevelLevel", { benchmark: benchmarkTitle(use.benchmark, use.benchmarkName), version: use.version, level: use.level })))]])), [trend, uiLanguage()])
  const listed = useMemo(() => readiness && assessment ? listedExceptions(readiness, assessment, policies, exceptions, today, usedElsewhere) : [], [readiness, assessment, policies, exceptions, today, usedElsewhere])
  /** Removes a stored exclusion; when a headline counts it, the admin confirms the effect first. */
  async function removeException(item: (typeof listed)[number]["levels"][number]["items"][number]) {
    if (historical || !readiness) return
    const here = item.usedHere.map(level => ui("frameworks.benchmarkVersionLevelLevel", { benchmark: benchmarkTitle(readiness.benchmark, readiness.benchmarkName), version: readiness.version, level }))
    const uses = [...new Set([...here, ...item.usedElsewhere])]
    if (uses.length && !(await confirm({ title: ui("frameworks.removeExclusion2"), description: ui("frameworks.thisExclusionCountsTowardUses", { uses: uses.join(", ") }), confirmLabel: ui("frameworks.removeExclusion"), destructive: true }))) return
    void perform(ui("frameworks.removingException"), async () => { const saved = await workspaceRequest("workspace-cis-exception-remove", { exceptionId: item.exception.id }); setWorkspace(saved) })
  }
  // Fix keeps distinct finding keys. Exclusions instead apply to every occurrence
  // of a policy name and setting within the same benchmark, version and level.
  const activeIdentities = new Set((exceptions ?? []).filter(exception => isActive(exception, today)).map(exception => exceptionKey(exception.benchmark, exception.version, exception.level, exception.policyName, exception.settingId)))
  const identityOf = (finding: Finding) => exceptionKey(readiness!.benchmark, readiness!.version, kitLevelForPolicy(policies[finding.policyIndex]), finding.policyName, finding.settingId)
  const protectedFinding = (f: Finding) => excludedKeys.has(f.key) || (!!readiness && activeIdentities.size > 0 && activeIdentities.has(identityOf(f)))
  const actionable = findings.filter(f => isSelectableFinding(f) && !protectedFinding(f))
  const selectedActions = actionable.filter(f => selected.has(f.key))
  const selectedKeys = new Set(selectedActions.map(f => f.key))
  const visibleKeys = new Set(findings.map(f => f.key))
  const selectedPolicies = new Set(selectedActions.map(f => f.policyIndex))
  // Deploying a complete policy must never bring back hidden or excluded settings.
  const policyFindings = assessment?.findings.filter(f => selectedPolicies.has(f.policyIndex)) ?? []
  const policyHasExclusion = policyFindings.some(f => protectedFinding(f)) || (!selectedKeys.size && findings.some(f => selected.has(f.key) && protectedFinding(f)))
  const policyHasHidden = policyFindings.some(f => !visibleKeys.has(f.key))
  const hiddenIdentities = new Set(readiness && selectedActions.length ? assessment?.findings.filter(f => !visibleKeys.has(f.key) && f.status !== "Present").map(identityOf) : [])
  const candidates = readiness ? new Map(selectedActions.map(f => [identityOf(f), f] as const)) : new Map<string, Finding>()
  const sharedExclusion = [...candidates.keys()].some(key => hiddenIdentities.has(key) && !activeIdentities.has(key))
  const excludable = [...candidates].filter(([key]) => !activeIdentities.has(key) && !hiddenIdentities.has(key)).map(([, finding]) => finding)
  // The request carries one item per identity. Its effect includes every matching
  // occurrence in this run, even if the admin checked only one of them.
  const reviewedIdentities = new Set(readiness && exclusion ? exclusion.findings.map(identityOf) : [])
  const coveredFindings = reviewedIdentities.size ? assessment?.findings.filter(f => f.status !== "Present" && reviewedIdentities.has(identityOf(f))) ?? [] : []
  const excludeSelected = async ({ owner, reason, expiresOn }: { owner: string; reason: string; expiresOn: string }) => {
    if (!readiness || busy || !exclusion || exclusion.runId !== assessment?.runId) return
    const targets = exclusion.findings
    const form = { owner, reason, expiresOn }
    setBusy(ui("frameworks.excludingFindingsFromTheScore")); setBusyAt("compare")
    setExclusion(old => old && { ...old, error: "" })
    // One request and one encrypted save for every selected finding; each finding reports its own result.
    const items = targets.map(finding => ({ benchmark: readiness.benchmark, version: readiness.version, level: kitLevelForPolicy(policies[finding.policyIndex]), policyName: finding.policyName, settingId: finding.settingId }))
    let answer: { workspace: WorkspaceView; results: ({ ok: true; exceptionId: string } | { ok: false; error: string })[] }
    try {
      answer = await workspaceRequest<typeof answer>("workspace-cis-exception-add-batch", { items, ...form })
    } catch (error) {
      setExclusion(old => old && { ...old, error: error instanceof Error ? uiKnown(error.message) : ui("common.theRequestFailed") })
      return
    } finally {
      setBusy("")
    }
    setWorkspace(answer.workspace)
    const failed = targets.flatMap((finding, index) => { const result = answer.results[index]; return result && !result.ok ? [{ finding, error: result.error }] : [] })
    if (failed.length) {
      // The excluded findings leave the selection; the refused ones stay selected with their reasons.
      setSelected(new Set([...hiddenSelected, ...failed.map(item => item.finding.key)]))
      setExclusion(old => old && { ...old, findings: failed.map(item => item.finding), error: ui("frameworks.excludedExcludedOfTotalFindings", { excluded: targets.length - failed.length, total: targets.length, failures: failed.map(item => ui("frameworks.settingInPolicyError", { setting: settingDisplayName(item.finding.settingId, settingNames), policy: item.finding.policyName, error: uiKnown(item.error) })).join("; ") }) })
      return
    }
    setExclusion(null); setSelected(hiddenSelected); setPreview(false); setConfirmed(false)
    setCisScopeOpen(true); setCisExceptionsOpen(true); scrollTo("exclusions")
  }
  const reviewLoadedPolicies = <details className="mt-4 text-sm"><summary className="cursor-pointer text-gray-700">{ui("frameworks.reviewPoliciesCountLoadedPolicies", { policiesCount: policies.length })}</summary><ul className="mt-3 max-h-64 divide-y divide-gray-100 overflow-auto rounded-2xl bg-gray-50">{policies.map((p, i) => <li key={`${p.name}:${i}`} className="flex items-center justify-between gap-3 p-3"><span>{p.name}<span className="ml-2 text-xs text-gray-500">{ui("frameworks.settingsCountRootSettings", { settingsCount: p.settings.length })}</span></span><button disabled={!!busy} className="text-blue-700 hover:underline disabled:opacity-50" aria-label={ui("frameworks.removePName", { pName: p.name })} onClick={() => { setLoadedKitLevel(null); setPolicies(policies.filter((_, index) => index !== i)); reset() }}>{ui("common.remove")}</button></li>)}</ul></details>
  /** Deletes the saved workspace, or resets one that cannot be read, and starts again with an empty one. */
  const deleteSavedWorkspace = (resetUnreadable: boolean) => perform(resetUnreadable ? ui("frameworks.resettingWorkspace") : ui("frameworks.deletingWorkspace"), async () => {
    const checks = resetUnreadable && isCis ? await workspaceRequest<WaitingCheck[]>("workspace-waiting-checks") : workspace?.waitingChecks ?? []
    if (!await confirm({
      title: resetUnreadable ? ui("frameworks.resetWorkspace2") : ui("frameworks.deleteSavedWorkspace"),
      description: deletionWarning(resetUnreadable ? ui("frameworks.thisDeletesTheUnreadableSaved") : ui("frameworks.deleteThisSavedWorkspaceAnd"), checks),
      confirmLabel: resetUnreadable ? ui("frameworks.resetWorkspace") : ui("frameworks.deleteWorkspace"),
      destructive: true,
    })) return
    const saved = await deleteHistory(checks)
    suppressedDraft.current = JSON.stringify({ policies: [], reference: "" })
    setWorkspace(saved); setHistoryRefused(false); setUnreadable(false); setError("")
    setKitConversion(null); setKitFiles([]); setKitDetected({ id: "" }); setKitBenchmark(""); setKitVersion(""); setLoadedKitLevel(null)
    setPolicies([]); setReference(""); setRecommendationList(undefined); reset()
  })
  const savedWorkspaceActions = <div className="mt-3 flex flex-wrap gap-3">
    <ExportButton framework={framework} plan={plan} disabled={!!busy || !workspace?.history.length} onClick={() => exportSaved("json", undefined, "saved")}>{isCis ? ui("frameworks.exportSavedAssessmentsJson") : ui("frameworks.exportSavedAssessments")}</ExportButton>
    <button className={button} disabled={!!busy} onClick={() => void deleteSavedWorkspace(false)}>{ui("frameworks.deleteWorkspace")}</button>
    {exportStatus("saved")}
  </div>
  const unreadableNotice = unreadable && <div role="alert" aria-label={ui("frameworks.savedWorkspaceCannotBeRead")} className="mt-6 rounded-3xl bg-amber-50 px-6 py-5 text-sm text-amber-950">
    <p className="font-medium">{ui("frameworks.theSavedWorkspaceCannotBe")}</p>
    <p className="mt-1">{ui("frameworks.thePackAndSavedAssessments")}</p>
    <button type="button" className={cn(button, "mt-3")} disabled={!!busy} onClick={() => void deleteSavedWorkspace(true)}>{ui("frameworks.resetWorkspace")}</button>
  </div>
  const isCurrentRun = (id: string) => assessment?.runId === id && assessment.tenantId.toLowerCase() === credentials?.tenantId.toLowerCase()
  function showOpenFindings() {
    setOpenNote("")
    setFilter("Open"); setFindingFilter(NO_FINDING_FILTER); setStatusFilter("All"); setPage(0)
    scrollTo("results")
  }
  function openSaved(entry: WorkspaceView["history"][number]) {
    reset()
    setLoadedKitLevel(null)
    setPolicies(entry.policies)
    setReference(entry.assessment.reference)
    setAssessment(entry.assessment)
    setCreation(entry.creation ?? null)
    setHistorical(true)
    if (isCis) showOpenFindings()
  }
  // Router updates may commit after the new assessment. Consume each address
  // once so an older URL cannot reinstall the prior run during that transition.
  const resolvedAddress = useRef<string | null>(null)
  useEffect(() => {
    if (!isCis || view !== "results" || !workspace || workspaceLoading) {
      resolvedAddress.current = null
      return
    }
    if (savedRun && resolvedAddress.current === savedRun) return
    resolvedAddress.current = savedRun
    if (!savedRun && assessment) {
      // A positional finding without its original run is ambiguous.
      setSearchParams({ view: "results", savedRun: assessment.runId }, { replace: true })
      return
    }
    if (!savedRun || isCurrentRun(savedRun)) return
    const entry = workspace.history.find(row => row.assessment.runId === savedRun && row.assessment.tenantId.toLowerCase() === credentials?.tenantId.toLowerCase())
    if (entry) openSaved(entry)
    else setOpenNote(note => note || ui(assessment ? "frameworks.theSavedAssessmentWasNot" : "frameworks.theSavedAssessmentWasNotFound"))
  }, [view, savedRun, workspace, workspaceLoading, assessment?.runId])

  const pendingCheck = useRef<string | null>(null)
  const editingExclusion = exclusion !== null
  // Keep following a submitted change after the dialog closes. Never move a
  // different assessment or an unrelated benchmark to the completed run.
  useEffect(() => {
    if (!verification || !selectedTenant || !credentials) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const detail = await getDeployment(selectedTenant, verification.id)
        const check = (verification.rollback ? detail.rollbackChangeSet : detail.changeSet)?.cisCheck
        if (!active) return
        if (check?.state === "pending" && pendingCheck.current !== check.runId) {
          const saved = await workspaceRequest("workspace-load")
          if (!active) return
          pendingCheck.current = check.runId
          setWorkspace(saved)
        }
        if (check?.state === "unavailable" && check.historyLimit) {
          const saved = await workspaceRequest("workspace-load")
          if (!active) return
          setWorkspace(saved)
          // A larger than estimated result can exceed the byte limit even
          // when the next run estimate says the workspace still has room.
          if (check.historyUpdatedAt && check.historyUpdatedAt === saved.updatedAt) setHistoryRefused(true)
        }
        if (!check || check.state === "unavailable") return watch(undefined)
        if (check.state === "checked") {
          // Closing the form restarts this effect and reads the latest workspace,
          // including any exclusion just saved against the original assessment.
          if (editingExclusion) return
          const saved = await workspaceRequest("workspace-load")
          if (!active) return
          const checked = saved.history.find(item => item.assessment.runId === check.runId && item.assessment.tenantId.toLowerCase() === credentials.tenantId.toLowerCase())
          if (checked) {
            setHistoryRefused(false)
            setWorkspace(saved)
            watch(undefined)
            const shown = shownAssessment.current
            if (shown?.runId !== verification.run || shown.reference !== checked.assessment.reference || Date.parse(shown.assessedAt) > Date.parse(checked.assessment.assessedAt)) return
            reset()
            setPolicies(checked.policies)
            setReference(checked.assessment.reference)
            setAssessment(checked.assessment)
            setAppliedAt(null)
            if (view === "results") setSearchParams({ view, savedRun: check.runId }, { replace: true })
            return
          }
        }
      } catch { /* Retry temporary local service failures. */ }
      if (active) timer = setTimeout(poll, 2500)
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [verification, credentials?.tenantId, view, savedRun, editingExclusion])
  // Only a unique match disables View read-only in the saved history.
  const isShownEntry = (entry: { assessment: Assessment }) => !!assessment && entry.assessment.runId === assessment.runId && entry.assessment.assessedAt === assessment.assessedAt && entry.assessment.reference === assessment.reference
  const shownEntries = isCis && contentStage === "results" && workspace ? workspace.history.filter(isShownEntry) : []
  const savedHistoryRows = workspace?.history.map((entry, index) => { const shown = shownEntries.length === 1 && shownEntries[0] === entry; return <div key={`${entry.assessment.runId}:${index}`} className="mt-3 flex flex-wrap items-center gap-3 border-t pt-3 text-sm">
    {isCis && <CertificationChip certified={isCertifiedAssessment(entry.assessment.reference, entry.policies)} />}
    {shown && <span className="inline-flex shrink-0 items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700">{ui("frameworks.shown")}</span>}
    <span className="min-w-0 flex-1">{isCis ? formatLocaleDateTime(entry.assessment.assessedAt) : entry.assessment.assessedAt} · {isCis ? referenceDisplayName(entry.assessment.reference, packBenchmarkName(entry.policies)) : entry.assessment.reference}{isCis && trendByRun.get(entry.assessment.runId)?.levels.length ? ` · ${(levels => levels.map(level => levels.length > 1 ? ui("common.levelLevelRate", { level: level.level, rate: rateText(trendRate(level)) }) : rateText(trendRate(level))).join(", "))(trendByRun.get(entry.assessment.runId)!.levels)}` : ""} · {ui("frameworks.countFindings2", { count: entry.assessment.findings.length })}{entry.creation ? ` · ${ui("frameworks.countCreationOutcomes", { count: entry.creation.results.length })}` : ""}</span>
    <span className="ml-auto flex shrink-0 flex-wrap justify-end gap-3">
      <button className={button} disabled={!!busy || shown} {...(shown ? { title: ui("frameworks.alreadyShown"), "aria-label": ui("frameworks.viewReadOnlyAlreadyShown") } : {})} onClick={() => { openSaved(entry); if (isCis) navigateHub("results", entry.assessment.runId) }}>{ui("frameworks.viewReadOnly")}</button>
      {!isCis && <ExportButton framework={framework} plan={plan} disabled={!!busy} onClick={() => exportSaved("json", entry.assessment.runId)}>{ui("common.exportJson")}</ExportButton>}
      <button className={button} disabled={!!busy} onClick={() => void deleteAssessment(entry.assessment.runId)}>{ui("common.delete")}</button>
    </span>
  </div> })
  const exportCisPdf = () => {
    if (!assessment) return
    setExportOrigin("header")
    void perform(ui("frameworks.exportingFormat", { format: "PDF" }), async () => {
      await saveInMain({ action: "workspace-cis-pdf", tenantId: credentials?.tenantId, tenantName: selectedTenant?.name, frameworkId: framework.id, runId: assessment.runId, ...(denominator ? { denominator } : {}) })
    }, "export")
  }
  /** Readiness CSV or JSON, built from the readiness on screen and saved through the Save dialog. */
  const exportReadiness = (format: "csv" | "json") => {
    if (!readiness || !assessment) return
    const current = readiness
    const shown = assessment
    setExportOrigin("header")
    void perform(ui("frameworks.exportingReadinessFormat", { format: format.toUpperCase() }), async () => {
      requireCurrentCisAccess()
      const exportedAt = new Date().toISOString()
      const name = cisExportFileName({ reference: shown.reference, benchmarkName: current.benchmarkName, part: "readiness", tenantName: selectedTenant?.name ?? null, date: localDate(), extension: format })
      await saveCisFile(format === "csv" ? `\uFEFF${cisReadinessCsv(current)}` : cisReadinessJson(current, selectedTenant?.name ?? null, exportedAt, { reference: shown.reference, policies }), name)
    }, "export")
  }
  const exportCoverage = () => {
    if (!isCis) {
      exportJson({ reference, ...packCoverage(policies) }, `${framework.id}-coverage.json`)
      return
    }
    setExportOrigin("coverage")
    void perform(ui("frameworks.exportingCoverage"), async () => {
      requireCurrentCisAccess()
      // Every CIS export carries the certified scope, the limits of remediation and the CIS notice.
      await saveCisFile(JSON.stringify({ reference, ...packCoverage(policies), ...cisDisclosures() }, null, 2), cisExportFileName({ reference, benchmarkName: packBenchmarkName(policies), part: "coverage", tenantName: selectedTenant?.name ?? null, date: localDate(), extension: "json" }))
    }, "export")
  }
  // Run again assesses the pack of the saved assessment on screen and, like every run, makes it the
  // loaded pack of the workspace, so a saved run of another pack names the pack it replaces.
  const replacedPack = isCis && historical && workspace?.reference && (workspace.reference !== reference || JSON.stringify(workspace.policies) !== JSON.stringify(policies)) ? referenceDisplayName(workspace.reference, packBenchmarkName(workspace.policies)) : null
  const savedViewNotice = `${ui(CIS_SAVED_VIEW_NOTICE)}${replacedPack ? ` ${ui("frameworks.runAgainAssessesThePack", { replacedPack })}` : ""}`
  const savedBlock = workspace ? (isCis ? <details ref={savedPanel} open={savedOpen} onToggle={e => setSavedOpen((e.target as HTMLDetailsElement).open)} className="mb-5 scroll-mt-6 rounded-3xl bg-white p-6" aria-label={ui("frameworks.savedAssessmentHistory")}>
    <summary className="cursor-pointer text-lg font-medium">{ui("frameworks.savedAssessments")}</summary>
    <p className="mt-2 text-sm text-gray-600">{ui("frameworks.packsSourceVersionsAndResults")}</p>
    {savedHistoryRows}
    {historical && contentStage === "setup" && <p role="status" className="mt-3 text-sm text-amber-800">{savedViewNotice}</p>}
    {savedWorkspaceActions}
  </details> : <section className="mb-5 rounded-3xl bg-white p-6" aria-label={ui("frameworks.savedAssessmentHistory")}>
    <h2 className="text-lg font-medium">{ui("frameworks.savedWorkspaceAndHistory")}</h2>
    <p className="mt-2 text-sm text-gray-600">{ui("frameworks.packsSourceVersionsAndResults")}</p>
    {savedWorkspaceActions}
    {savedHistoryRows}
    {historical && <p role="status" className="mt-3 text-sm text-amber-800">{ui("frameworks.viewingASavedAssessmentCompare")}</p>}
  </section>) : null
  const portfolioCard = <details aria-label={ui("common.portfolio")} className="group mb-5 rounded-3xl bg-white px-6 py-4 shadow-[0_1px_2px_rgba(22,21,20,0.04)] [&[open]_.chevron]:rotate-180">
    <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 [&::-webkit-details-marker]:hidden">
      <h2 className="text-lg font-medium text-gray-900">{ui("common.portfolio")}</h2>
      <ChevronDown className="chevron row-span-2 size-4 text-gray-500 motion-safe:transition-transform" aria-hidden="true" />
      <span className="mt-1 text-sm text-gray-600">{ui("frameworks.cisReadinessOfYourSigned")}</span>
    </summary>
    <div className="mt-4 border-t border-gray-100 pt-4"><CisPortfolio plan={plan} selectedTenantId={credentials?.tenantId} /></div>
  </details>

  const manualCount = readiness?.levels.reduce((sum, level) => sum + level.manual.filter(item => item.state === "Manual").length, 0) ?? 0
  const openCount = assessment?.findings.filter(openFinding).length ?? 0
  const fixable = !historical && canRemediate ? actionable : []
  const firstGap = findings.find(openFinding)
  const historyAlert = historyFull && <div id={historyAlertId} role="alert" aria-label={ui("frameworks.savedAssessmentHistoryIsFull")} className="mt-4 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
    <p className="font-medium">{ui("frameworks.savedAssessmentHistoryIsFull")}</p>
    <p className="mt-1">{workspace?.capacity?.reason === "count" || historyCount >= (workspace?.capacity?.limit ?? Infinity)
      ? ui("frameworks.thisWorkspaceHoldsHistoryCount", { historyCount })
      : <>{ui("frameworks.theCountSavedAssessmentsIn", { count: historyCount })} ({ui("frameworks.hubHistoryBytes")})</>}{" "}{ui("frameworks.newAssessmentsCannotBeRun")}</p>
    <p className="mt-1">{removableHistory > 0
      ? ui("frameworks.removeOlderAssessmentsKeepsThe", { kept: KEEP_NEWEST_ASSESSMENTS, removableHistory })
      : isCis ? ui("frameworks.deleteSavedAssessmentsUnderSaved")
      : ui("frameworks.deleteSavedAssessmentsUnderSavedWorkspace")}</p>
    <div className="mt-3 flex flex-wrap gap-2">
      <ExportButton framework={framework} plan={plan} disabled={!!busy || !historyCount} onClick={() => exportSaved("json", undefined, "alert")}>{isCis ? ui("frameworks.exportSavedAssessmentsJson") : ui("frameworks.exportSavedAssessments")}</ExportButton>
      {isCis && !removableHistory && contentStage !== "saved" && <button type="button" className={button} disabled={!!busy} onClick={() => { setFix(null); navigateHub("saved") }}>{ui("frameworks.savedAssessments")}</button>}
      {removableHistory > 0 && <button type="button" className={button} disabled={!!busy} onClick={() => void removeOlderAssessments()}>{ui("frameworks.removeOlderAssessments")}</button>}
      {protectedHistory && <p className="w-full">{protectedHistory}</p>}
      {error && errorAt === "cleanup" && !isHistoryFullError(error) && <p className="w-full text-red-800">{uiKnown(error)}</p>}
      {exportStatus("alert")}
    </div>
  </div>
  const goHistory = (id: string, rollback?: RollbackPreview) => {
    setRemediationFocus({ id, at: Date.now(), rollback })
    navigateHub("history")
  }
  return <div className="mx-auto max-w-6xl p-6 lg:p-8">
    {confirmDialog}
    {isCis && cisRun && <CisRunView run={cisRun} rerun={stage === "results"} error={errorAt === "compare" ? error : ""} policies={policies} reference={reference} names={settingNames} />}
    {/* The page under a running assessment is inert, so covered controls leave the tab order. */}
    <div inert={isCis && !!cisRun} className="space-y-5">
    {!standalone && <Link to="/portal/frameworks" className="text-sm text-blue-700 hover:underline">{ui("common.frameworks")}</Link>}

    {isCis ? <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        {contentStage !== "home" && <button className="mb-2 text-sm text-gray-600 hover:underline" onClick={() => navigateHub("home")}>{uiKnown(framework.name)} ›</button>}
        {contentStage === "home" && <p className="mb-2 text-xs font-medium uppercase tracking-wider text-gray-600">{selectedTenant?.name}</p>}
        <h1 ref={headingRef} tabIndex={-1} className="text-3xl font-medium tracking-tight outline-none">{contentStage === "history" ? ui("cisRemediation.remediationHistory") : contentStage === "saved" ? ui("frameworks.savedAssessments") : contentStage === "setup" ? ui("frameworks.newAssessment") : contentStage === "results" && assessment ? referenceDisplayName(assessment.reference, packBenchmarkName(policies)) : uiKnown(framework.name)}</h1>
      </div>
      {contentStage === "home" && <div className="flex flex-wrap gap-2">
        {credentials && <button className={button} onClick={() => navigateHub("history")}>{ui("common.history")}</button>}
        {!!historyCount && <button className={button} onClick={() => navigateHub("saved")}>{ui("frameworks.savedAssessments")}</button>}
        {(cisAllowed || kitImport) && <button className={button} disabled={historyFull} {...historyBlocked} onClick={() => setSetupRequested(true)}>+ {ui("frameworks.newAssessment")}</button>}
      </div>}
    </header> : <>
    <div className={`${standalone ? "" : "mt-4 "}flex flex-wrap items-start justify-between gap-4`}>
      <div><p className="text-xs uppercase tracking-widest text-gray-500">{uiKnown(framework.publisher)} · {uiKnown(framework.kind)}</p><h1 className={standalone ? "mt-2 text-4xl font-light tracking-tight text-gray-900" : "mt-2 text-3xl font-semibold tracking-tight text-gray-950"}>{uiKnown(framework.name)}</h1><p className="mt-2 text-gray-600">{uiKnown(framework.description)}</p></div>
      {framework.source && <a href={framework.source} target="_blank" rel="noreferrer" className={button}>{ui("common.source")} <ExternalLink className="h-4 w-4" aria-hidden="true" /></a>}
    </div>
    </>}
    {error && errorAt === "load" && <p role="alert" className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800"><span>{uiKnown(error)}</span>{cisAllowed && packRetry && <button type="button" className="font-medium text-blue-700 hover:underline disabled:opacity-50" disabled={!!busy || !credentials} onClick={() => void loadDeliveredPack(packRetry.benchmark, packRetry.level)}>{ui("common.retry")}</button>}</p>}
    {historyNotice && <p role="status" className="mt-4 text-sm text-amber-800">{historyNotice}</p>}
    {error && (errorAt === "compare" || (errorAt === "cleanup" && !historyFull)) && !isHistoryFullError(error) && !(unreadable && isWorkspaceUnreadableError(error)) && <p role="alert" className="mt-4 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800">{uiKnown(error)}</p>}
    {isCis && !fix && contentStage !== "results" && historyAlert}
    {cisLocked && (contentStage === "home" || contentStage === "setup") && <CisBenchmarksPreview className="mt-5" />}
    {contentStage === "home" && <>
      {cisPlanPending && <p role="status">{ui("frameworks.checkingThePlanOfThe")}</p>}
      {cisNeedsSignIn && (selectedTenant ? <p role="status">{ui("frameworks.signInToSelectedTenant", { selectedTenantName: selectedTenant.name })}</p> : <TenantPrompt />)}
      {cisAllowed && !cisCatalog?.length && <button className={button} disabled={historyFull} {...historyBlocked} onClick={() => setSetupRequested(true)}>{cisCatalogMessage || ui("frameworks.availableBenchmarks")}</button>}
      {cisAllowed && !!cisCatalog?.length && workspace &&
      <CisHome setup={() => setSetupRequested(true)} history={workspace.history} catalog={cisCatalog} trend={trend.filter(point => workspace.history.some(item => item.assessment.runId === point.runId && item.assessment.tenantId.toLowerCase() === credentials?.tenantId.toLowerCase()))} historyBlocked={historyBlocked} disabled={!!busy || !!cisRun || !!pendingJob}
        open={id => {
          const entry = workspace.history.find(item => item.assessment.runId === id && item.assessment.tenantId.toLowerCase() === credentials?.tenantId.toLowerCase())
          if (!entry) return
          // Hub counts cover all open findings. Keep the current run's live or read-only state.
          if (isCurrentRun(id)) showOpenFindings()
          else openSaved(entry)
          navigateHub("results", id)
        }} assess={(benchmark, level) => { setSetupRequested(true); void loadDeliveredPack(benchmark, level, true) }} />}

      {hasPortfolio ? portfolioCard : <GatedButton feature="portfolio" plan={plan} variant="ghost" size="sm" onClick={() => undefined}>{ui("common.portfolio")}</GatedButton>}
    </>}
    {contentStage === "saved" && <section className="rounded-3xl bg-white p-6">{savedHistoryRows}{savedWorkspaceActions}</section>}
    {contentStage === "history" && assessment && <button className={button} onClick={() => navigateHub("results")}>{ui("frameworks.backToResults")}</button>}
    {contentStage === "history" && selectedTenant && credentials && <>
      <CisRemediationHistory canRemediate={canRemediate} tenant={selectedTenant} focus={remediationFocus} onApplied={setAppliedAt} onCheck={watchCheck} />
      <section className="rounded-3xl bg-white p-6"><h2 className="text-xl font-medium">{ui("frameworks.savedAssessments")}</h2>{savedHistoryRows}</section>
    </>}
    {unreadableNotice}
    {isCis && activeLookupFailed && !cisRun && <p role="alert" className="mt-6 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950"><UiText id="frameworks.couldNotCheckForA" components={{ button: <button type="button" className="font-medium text-blue-700 hover:underline disabled:opacity-50" disabled={!!busy} onClick={retryActiveLookup} /> }} /></p>}
    {isCis && openNote && <p role="status" className="mt-6 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950">{openNote}</p>}
    {isCis && pendingJob && !cisRun && <p role="status" aria-label={ui("frameworks.assessmentRunning")} className={cn("mt-6 flex flex-wrap items-center gap-3", CIS_NOTE, "bg-white")}><span>{ui("frameworks.anAssessmentOfReferenceIs", { reference: referenceDisplayName(pendingJob.reference, packBenchmarkName(pendingJob.policies)) })}</span><button type="button" className="font-medium text-blue-700 hover:underline" onClick={() => { const job = pendingJob; void trackCisJob({ policies: job.policies, reference: job.reference }, async () => job.jobId) }}>{ui("frameworks.viewProgress")}</button></p>}
    {contentStage === "loading" && <p role="status" className="mt-6 text-sm text-gray-500">{ui("frameworks.loadingSavedAssessments")}</p>}
    {isCis && contentStage === "results" && assessment && <div ref={resultsHeader} id="cis-results-header" tabIndex={-1} aria-label={ui("frameworks.resultsHeader")} className={cn("mt-6 flex scroll-mt-6 flex-wrap items-center justify-between gap-3  outline-none", assessment.runId === revealedRunId && "run-results-reveal")}>
      <div className="min-w-0">
        <span className="sr-only">{referenceDisplayName(assessment.reference, packBenchmarkName(policies))}</span>
        <CertificationChip certified={isCertifiedAssessment(assessment.reference, policies)} />
        <p className="mt-0.5 text-sm text-gray-500">{selectedTenant?.name ? `${selectedTenant.name} · ` : ""}{ui("frameworks.policyCountTenantPoliciesRead", { policyCount: assessment.policyCount, assessedAt: new Date(assessment.assessedAt).toLocaleString(uiLocale()) })}</p>
        {historical && <p role="status" className="mt-1 text-sm text-amber-800">{savedViewNotice}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={historical ? primary : button} disabled={!!busy || !!cisRun || !cisAllowed || !credentials || !policies.length || !reference.trim() || historyFull} {...historyBlocked} onClick={startCisAssessment}>{cisRun ? ui("frameworks.reRunning") : ui("frameworks.runAgain")}</button>
        <button className={button} disabled={historyFull} {...historyBlocked} onClick={() => setSetupRequested(true)}>{ui("frameworks.newAssessment")}</button>
        {credentials && <button className={button} onClick={() => navigateHub("history")}>{ui("common.history")}</button>}
        {(cisAllowed || historical) && <CisExportMenu plan={plan} disabled={!!busy} readinessDisabled={!readiness} onPdf={exportCisPdf} onFindingsCsv={() => exportSaved("csv", assessment.runId)} onFindingsJson={() => exportSaved("json", assessment.runId)} onReadinessCsv={() => exportReadiness("csv")} onReadinessJson={() => exportReadiness("json")} />}
      </div>
      {/* Why Run again is unavailable, in words, not only in a hover title. */}
      {!cisRun && credentials && cisLocked && <p className="w-full text-sm text-amber-800">{uiKnown(upgradeMessage("baselineAllPlatforms"))}{" "}{ui("frameworks.savedResultsStayReadable")}</p>}
      {!cisRun && !credentials && <p className="w-full text-sm text-amber-800">{selectedTenant?.name ? ui("frameworks.runAgainNeedsASignedIn", { tenant: selectedTenant.name }) : ui("frameworks.runAgainNeedsASigned")}</p>}
      {outOfDate && <div role="status" aria-label={ui("frameworks.resultsOutOfDate")} className="flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950">
        <span>{ui("frameworks.outOfDateChangesWere", { appliedAt: formatLocaleDateTime(appliedAt!) })}</span>
        <button type="button" className={button} disabled={!!busy || !!cisRun || !cisAllowed || !credentials || !policies.length || !reference.trim() || historyFull} {...historyBlocked} onClick={startCisAssessment}>{ui("frameworks.runAgain")}</button>
      </div>}
      {exportStatus("header")}
    </div>}
    {isCis && !fix && contentStage === "results" && historyAlert}
    {isCis && (contentStage === "results" || contentStage === "setup") && <nav aria-label={ui("frameworks.cisBenchmarksProgress")} className="mt-6">
      <ol className="flex max-w-3xl justify-between gap-2">
        {cisFlowSteps(cisRun || contentStage !== "results" ? "assess" : outOfDate ? "verify" : selected.size ? "remediate" : "understand").map(item => {
          const content = <>
            {item.state === "complete" ? <Check className="h-4 w-4" aria-hidden="true" /> : <span aria-hidden="true" className="flex h-5 w-5 items-center justify-center rounded-full bg-white/20 text-xs font-semibold">{item.step}</span>}
            <span><span className="sr-only">{ui("frameworks.stepStep", { step: item.step })}{" "}</span>{ui(({ assess: "frameworks.hubAssess", understand: "frameworks.hubUnderstand", remediate: "frameworks.hubRemediate", verify: "settings.verify" } as const)[item.name])}</span>
          </>
          // Review results opens the results whenever there are results to review.
          return <li key={item.step} {...(item.state === "current" ? { "aria-current": "step" as const } : {})} className={cn("inline-flex items-center gap-2 text-xs font-medium", item.state === "complete" ? " text-green-800" : item.state === "current" ? "text-gray-950 font-semibold" : "text-gray-500")}>
            {item.name === "understand" && assessment ? <button type="button" className="inline-flex items-center gap-2" onClick={() => setSetupRequested(false)}>{content}</button> : content}
          </li>
        })}
      </ol>
    </nav>}

    {contentStage === "results" && canUse(plan, "baselineAllPlatforms") && drift.filter(currentDrop).map(dropNotice)}
    {contentStage === "results" && readiness && !selectedFinding && <section className="flex flex-wrap items-center gap-6 rounded-3xl bg-white px-7 py-5">
      {readiness.levels.filter(level => level.assessedSettings).map(level => {
        const head = levelHeadline(level)
        return <div key={level.level}><p className="text-4xl font-medium tabular-nums tracking-tight">{rateText(head.rate)}</p><p className="text-xs text-gray-600">{uiKnown(head.label)}</p>{head.exclusions > 0 && <p className="text-xs text-gray-600">{exclusionsLabel(head)}</p>}</div>
      })}
      <div className="border-l pl-5 text-sm"><strong>{openCount === 1 ? ui("frameworks.hubOneReview") : ui("frameworks.hubReviewCount", { count: openCount })}</strong><p className="text-gray-600">{ui("frameworks.hubManualChecks")} · {manualCount}</p></div>
      {assessment && firstGap && <button className={cn(primary, "ml-auto")} title={denied} disabled={!!denied || !!busy} onClick={() => fixable.length ? setFix({ assessment, policies, findings: fixable }) : visitFinding(firstGap.key, true)}>
        {fixable.length && (searching || filter === "Owned") ? ui("frameworks.hubFixShown", { count: fixable.length }) : fixable.length === 1 ? ui("frameworks.hubFix") : fixable.length ? ui("frameworks.hubFixAll", { count: fixable.length }) : ui("frameworks.hubViewManual")}
      </button>}
      <p className="w-full text-xs text-gray-600">{uiKnown(CIS_ASSIGNMENT_NOTICE)}</p>
    </section>}
    {isCis && contentStage === "setup" && assessment && <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-3xl bg-white p-5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div>
        <p className="text-base font-medium text-gray-900">{referenceDisplayName(assessment.reference, packBenchmarkName(policies))}</p>
        <p className="mt-1 text-sm text-gray-500">{ui("frameworks.policyCountTenantPoliciesRead", { policyCount: assessment.policyCount, assessedAt: new Date(assessment.assessedAt).toLocaleString(uiLocale()) })}</p>
      </div>
      <button type="button" className={button} onClick={() => setSetupRequested(false)}>{ui("frameworks.backToResults")}</button>
    </div>}
    {(!isCis || contentStage === "setup") && <details className={cn("group my-6 rounded-3xl px-6 py-4 shadow-[0_1px_2px_rgba(22,21,20,0.04)] lg:px-7 [&[open]_.chevron]:rotate-180", isCis ? "bg-white" : "bg-blue-50/60")}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-3 text-sm"><Info className={cn("size-4 shrink-0", isCis ? "text-gray-500" : "text-blue-700")} aria-hidden="true" /><span><strong className="font-medium text-gray-900">{ui("frameworks.assessmentCoverage")}</strong><span className="text-gray-600"> {ui("frameworks.whatIsComparedContentSources")}</span></span></span>
        <ChevronDown className="chevron size-4 shrink-0 text-gray-500 motion-safe:transition-transform" aria-hidden="true" />
      </summary>
      <div className={cn("mt-4 space-y-2 border-t pt-4 text-sm leading-6 text-gray-700", isCis ? "border-gray-100" : "border-blue-100")}><p>{isCis ? <>{ui("frameworks.benchmarkPacksComeFromThe")} {CIS_TENANT_NOT_CERTIFIED_NOTE}</> : ui("frameworks.mappingFormatV1AutomaticContent")}</p><p>{uiKnown(framework.coverage)}</p>{framework.licenseNotice && <p>{uiKnown(framework.licenseNotice)}</p>}<p>{ui("frameworks.comparisonCoversSettingsCatalogRoot")}</p></div>
    </details>}
    {(!isCis || contentStage === "setup") && savedBlock}
    {isCis && contentStage === "setup" && <section aria-labelledby="cis-delivered-title" className="mb-5 rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 id="cis-delivered-title" className="text-xl font-medium tracking-tight">{ui("frameworks.1LoadBenchmark")}</h2><span className="text-sm text-gray-500">{cisAllowed && cisCatalog ? ui("frameworks.cisCatalogCountBenchmarksAvailable", { cisCatalogCount: cisCatalog.length }) : ui("frameworks.deliveryService")}</span></div>
      <p className="mt-2 text-sm text-gray-600">{ui("frameworks.loadABenchmarkPackFrom")}</p>
      {cisAllowed && policies.length > 0 && reference && <p className="mt-2 text-sm text-gray-800">{ui("frameworks.loadedReferenceCountPoliciesCompare", { count: policies.length, reference: referenceDisplayName(reference, packBenchmarkName(policies)) })}</p>}
      {cisLocked && <p className="mt-3 text-sm text-gray-600">{ui("frameworks.benchmarkPacksAreDeliveredTo")}</p>}
      {cisPlanPending && <p role="status" className="mt-3 text-sm text-gray-500">{ui("frameworks.checkingThePlanOfThe")}</p>}
      {cisNeedsSignIn && selectedTenant && <p className="mt-3 text-sm text-amber-800">{ui("frameworks.signInToSelectedTenant", { selectedTenantName: selectedTenant.name })}</p>}
      {cisAllowed && <>
      <div className="mt-4 flex flex-wrap items-center gap-3"><button type="button" className={button} disabled={!!busy || cisCatalogLoading || !cisAllowed || !credentials} onClick={() => void loadCisCatalog()}>{cisCatalogLoading ? ui("frameworks.loadingAvailableBenchmarks") : ui("frameworks.refreshAvailableBenchmarks")}</button>
        {cisCatalogLoading && <span role="status" className="text-sm text-gray-600">{cisCatalog ? ui("frameworks.checkingForUpdatedBenchmarks") : ui("frameworks.loadingAvailableBenchmarks")}</span>}</div>
      {cisCatalogMessage && <p role="alert" className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900"><span>{uiKnown(cisCatalogMessage)}{cisCatalog?.length ? ` ${ui("frameworks.theBenchmarksListedBelowWere")}` : ""}</span><button type="button" className="font-medium text-blue-700 hover:underline disabled:opacity-50" disabled={cisCatalogLoading || !credentials} onClick={() => void loadCisCatalog()}>{ui("common.retry")}</button></p>}
      {busy && busyAt === "load" && <p role="status" className="mt-4 text-sm text-gray-600">{busy}</p>}
      {busy && busyAt === "load" && <div role="progressbar" aria-label={busy} className="mt-2 h-2 overflow-hidden rounded-full bg-gray-100"><div className="h-full w-1/3 animate-pulse rounded-full bg-primary" /></div>}
      {cisCatalog && cisCatalog.length > 0 && <div className="mt-4 grid gap-3 sm:grid-cols-2" role="group" aria-label={ui("frameworks.availableBenchmarks")}>{cisCatalog.map(benchmark => <div key={`${benchmark.id}-${benchmark.version}`} className="rounded-2xl border border-gray-200 bg-white p-4">
        <p className="text-sm font-medium text-gray-900">{benchmark.name}</p>
        <p className="mt-1 text-sm text-gray-600"><UiText id="frameworks.versionVersionBenchmarkId" values={{ version: benchmark.version, benchmarkId: benchmark.id }} components={{ span: <span className="ml-2 font-mono text-[11px] text-gray-400" /> }} /></p>
        <div className="mt-3 flex flex-wrap gap-2">{benchmark.levels.map(level => { const loaded = reference === `${benchmark.id} ${benchmark.version} Level ${level}`; return <button key={level} type="button" aria-pressed={loaded} className={loaded ? primary : button} disabled={!!busy || !credentials} onClick={() => void loadDeliveredPack(benchmark, level)}>{loaded && <Check className="h-4 w-4" aria-hidden="true" />}{ui("frameworks.levelLevel", { level })}</button> })}</div>
        <ul aria-label={ui("frameworks.certificationOfBenchmarkName", { benchmarkName: benchmark.name })} className="mt-2 flex flex-wrap gap-1.5">{benchmark.levels.map(level => <li key={level} className="flex"><CertificationChip certified={isCisCertified(benchmark.id, benchmark.version, level)} prefix={`${ui("frameworks.levelLevel2", { level })} `} /></li>)}</ul>
      </div>)}</div>}
      </>}
    </section>}
    {(!isCis || (contentStage === "setup" && (kitImport || (cisAllowed && policies.length > 0 && !fromKit)))) && <section {...(isCis ? { "aria-label": ui("frameworks.otherBenchmarkSources") } : { "aria-labelledby": "pack-title" })} className="rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      {!isCis && <div className="flex flex-wrap items-center justify-between gap-3"><h2 id="pack-title" className="text-xl font-medium tracking-tight">{ui("frameworks.1ChooseYourPolicyPack")}</h2><span className="text-sm text-gray-500">{policies.length ? ui("frameworks.policiesCountPoliciesLoaded", { policiesCount: policies.length }) : ui("frameworks.noPackLoaded")}</span></div>}
      {!isCis && <p className="mt-2 text-sm text-gray-600">{ui("frameworks.importOneOrMoreSettings")}</p>}
      {!isCis && <div className="mt-4 flex flex-wrap items-center gap-3">
        {framework.id === "ncsc-dsg" && <button className={button} disabled={!!busy} onClick={() => void perform(ui("frameworks.loadingNcscPack"), async () => {
          const pack = await request<NcscPack>({ action: "load-ncsc" }); reset(); setPolicies(pack.policies); setReference(pack.reference)
        })}>{ui("frameworks.loadNcscWindows2025")}</button>}
        {!isCis && <label className="text-sm font-medium text-gray-700">{ui("frameworks.importPolicyJson")}<input type="file" multiple accept=".json,application/json" disabled={!!busy} className="ml-3 max-w-full text-sm" onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = ""
          if (!files.length) return
          void perform(ui("frameworks.readingPolicyPack"), async () => {
            if (files.reduce((sum, f) => sum + f.size, 0) > 8_000_000) throw new Error(ui("frameworks.thePolicyPackExceeds8"))
            const values: unknown[] = []
            for (const file of files) { const json: unknown = JSON.parse(await file.text()); values.push(...(Array.isArray(json) ? json : [json])) }
            const parsed = parsePolicies(values); reset(); setPolicies(parsed); setReference("")
          })
        }} /></label>}
      </div>}
      {framework.id === "ncsc-dsg" && <p className="mt-3 text-xs text-gray-500"><UiText id="frameworks.sourceContentUkNationalCyber" values={{ commit: NCSC_COMMIT.slice(0, 7) }} components={{ a: <a href={`${NCSC_REPOSITORY}/blob/${NCSC_COMMIT}/LICENSE`} target="_blank" rel="noreferrer" className="underline" /> }} /></p>}
      {framework.id === "cis-benchmarks" && kitImport && <details><summary className="cursor-pointer text-sm font-medium text-gray-700">{ui("frameworks.buildKitImportInternalUse")}</summary><div className="mt-4">
        <p className="text-sm text-gray-600">{ui("frameworks.forInternalTestingOfBenchmark")}</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <label className={cn(primary, "focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2")}>{ui("frameworks.selectBuildKitZip")}<input type="file" accept=".zip,application/zip" disabled={!!busy} className="sr-only" onChange={e => {
            const file = e.target.files?.[0]; e.target.value = ""
            if (!file) return
            void perform(ui("frameworks.convertingBuildKit"), async () => {
              await requireCurrentKitImport()
              clearKit()
              const files = await readKitZip(await file.arrayBuffer())
              setKitFiles(files)
              const suggested = suggestedKitBenchmark(files.map(item => item.path), file.name)
              setKitDetected(suggested); setKitBenchmark(suggested.id); setKitVersion(suggested.version ?? "")
              if (suggested.id) applyKitConversion(files, suggested.id, suggested.version)
            })
          }} /></label>
          <label className={cn(button, "focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2")}>{ui("frameworks.selectExtractedKitFolder")}<input type="file" disabled={!!busy} className="sr-only" {...{ webkitdirectory: "" }} onChange={e => {
            const files = Array.from(e.target.files ?? []); e.target.value = ""
            if (!files.length) return
            void perform(ui("frameworks.convertingBuildKit"), async () => {
              await requireCurrentKitImport()
              clearKit()
              if (files.length > 2000) throw new Error(ui("frameworks.theKitContainsTooMany"))
              const kitFiles: KitFile[] = []
              let total = 0
              for (const file of files) {
                const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
                if (!/\.json$/i.test(path)) { kitFiles.push({ path, content: "" }); continue }
                if (file.size > 8 * 1024 * 1024) throw new Error(ui("frameworks.aFileInTheKit"))
                total += file.size
                if (total > 32 * 1024 * 1024) throw new Error(ui("frameworks.theKitFilesTotalMore"))
                kitFiles.push({ path, content: await file.text() })
              }
              setKitFiles(kitFiles)
              const suggested = suggestedKitBenchmark(kitFiles.map(item => item.path))
              setKitDetected(suggested); setKitBenchmark(suggested.id); setKitVersion(suggested.version ?? "")
              if (suggested.id) applyKitConversion(kitFiles, suggested.id, suggested.version)
            })
          }} /></label>
        </div>
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-medium text-gray-700">{ui("frameworks.optionalCoverageAndManualFiles")}</summary>
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap items-center gap-3"><label className={cn(button, "focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2")}>{ui("frameworks.selectDenominatorJson")}<input type="file" accept=".json,application/json" disabled={!!busy} className="sr-only" onChange={e => {
              const file = e.target.files?.[0]; e.target.value = ""
              if (!file) return
              void perform(ui("frameworks.readingDenominatorList"), async () => { await requireCurrentKitImport(); setDenominator(parseDenominatorList(await file.text())) })
            }} /></label><p className="text-sm text-gray-600">{ui("frameworks.addsTheFullCountOf")}</p></div>
            <div className="flex flex-wrap items-center gap-3"><label className={cn(button, "focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2")}>{ui("frameworks.selectRecommendationListJson")}<input type="file" accept=".json,application/json" disabled={!!busy} className="sr-only" onChange={e => {
              const file = e.target.files?.[0]; e.target.value = ""
              if (!file) return
              // Saved here, when it is imported: restoring a saved list or opening history never saves.
              void perform(ui("frameworks.readingRecommendationList"), async () => {
                await requireCurrentKitImport()
                // A read-only saved assessment shows older policies; saving them would replace the current pack.
                if (historical) throw new Error(ui("frameworks.openTheCurrentAssessmentBefore"))
                const list = parseRecommendationList(await file.text())
                const saved = await workspaceRequest("workspace-save", { policies, reference, recommendationList: list })
                setWorkspace(saved); setRecommendationList(list)
              })
            }} /></label><p className="text-sm text-gray-600">{ui("frameworks.addsManualRecommendationsThatAppear")}</p></div>
            {recommendationList && <p className="text-sm text-gray-600">{ui("frameworks.benchmarkVersionItemsCountRecommendations", { benchmark: recommendationList.benchmark, version: recommendationList.version, itemsCount: recommendationList.items.length, manualCount: recommendationList.items.filter(item => !item.automated).length })}</p>}
            {denominator && <p className="text-sm text-gray-600">{ui("frameworks.denominatorCountDenominatorEntriesLoaded", { denominatorCount: denominator.length })}</p>}
          </div>
        </details>
        {kitFiles.length > 0 && !kitConversion && <div className="mt-4 text-sm text-gray-700">
          <p>{ui("frameworks.enterABenchmarkIdTo")}</p>
          {kitDetected.id && <p className="mt-2 text-gray-600">{kitDetected.version ? ui("frameworks.detectedBenchmarkBenchmarkVersionVersion", { benchmark: kitDetected.id, version: kitDetected.version }) : ui("frameworks.detectedBenchmarkBenchmark", { benchmark: kitDetected.id })}</p>}
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="block text-sm font-medium text-gray-700">{ui("frameworks.benchmarkId")}<input value={kitBenchmark} disabled={!!busy} onChange={e => setKitBenchmark(e.target.value)} placeholder={ui("frameworks.forExampleSyntheticOs")} className="mt-2 w-56 rounded-full border border-gray-300 px-4 py-2 font-normal" /></label>
            <label className="block text-sm font-medium text-gray-700">{ui("common.version")}<input value={kitVersion} disabled={!!busy} onChange={e => setKitVersion(e.target.value)} placeholder={ui("frameworks.forExample100")} className="mt-2 w-48 rounded-full border border-gray-300 px-4 py-2 font-normal" /></label>
            <button type="button" className={button} disabled={!!busy || !kitBenchmark.trim()} onClick={() => void perform(ui("frameworks.convertingBuildKit"), async () => { await requireCurrentKitImport(); setKitConversion(null); applyKitConversion(kitFiles, kitBenchmark.trim(), kitVersion.trim() || undefined) })}>{ui("frameworks.reconvert")}</button>
          </div>
        </div>}
        {kitConversion && <div className="mt-4 text-sm text-gray-700">
          <p>{kitConversion.summary.benchmark} {kitConversion.summary.version}: {kitConversion.summary.levels.map(level => ui("frameworks.levelLevelPoliciesPoliciesSettings", { level: level.level, policies: level.policies, settings: level.settings })).join("; ") || ui("frameworks.noConvertedPolicies")}</p>
          <p className="mt-2 text-gray-600">{ui("frameworks.detectedBenchmarkBenchmarkVersionVersion", { benchmark: kitConversion.summary.benchmark, version: kitConversion.summary.version })}</p>
          {kitConversion.skipped.length > 0 && <p className="mt-2 text-gray-600">{ui("frameworks.skippedForCoverageOnly")}{" "}{kitConversion.skipped.map(item => item.path).join("; ")}</p>}
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="block text-sm font-medium text-gray-700">{ui("frameworks.benchmarkId")}<input value={kitBenchmark} disabled={!!busy} onChange={e => setKitBenchmark(e.target.value)} className="mt-2 w-56 rounded-full border border-gray-300 px-4 py-2 font-normal" /></label>
            <label className="block text-sm font-medium text-gray-700">{ui("common.version")}<input value={kitVersion} disabled={!!busy} onChange={e => setKitVersion(e.target.value)} placeholder={ui("frameworks.forExample100")} className="mt-2 w-48 rounded-full border border-gray-300 px-4 py-2 font-normal" /></label>
            <button type="button" className={button} disabled={!!busy || !kitBenchmark.trim() || !kitFiles.length} onClick={() => void perform(ui("frameworks.convertingBuildKit"), async () => { await requireCurrentKitImport(); setKitConversion(null); applyKitConversion(kitFiles, kitBenchmark.trim(), kitVersion.trim() || undefined) })}>{ui("frameworks.reconvert")}</button>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2" role="group" aria-label={ui("frameworks.chooseALevel")}>
            {kitConversion.packs.map(pack => {
              const selectedPack = loadedKitLevel === pack.level
              return <button key={pack.level} type="button" aria-pressed={selectedPack} disabled={!!busy} onClick={() => void perform(ui("frameworks.checkingCisAccess"), async () => { await requireCurrentKitImport(); reset(); setLoadedKitLevel(pack.level); setPolicies(pack.policies); setReference(pack.reference) })} className={cn("rounded-2xl border p-4 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50", selectedPack ? "border-primary bg-blue-50 ring-1 ring-primary" : "border-gray-200 bg-white hover:bg-gray-50")}>
                <span className="flex items-center justify-between gap-3"><span className="text-sm font-medium text-gray-900">{ui("frameworks.levelLevel", { level: pack.level })}</span>{selectedPack && <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-700"><Check className="h-4 w-4" aria-hidden="true" />{ui("common.selected")}</span>}</span>
                <span className="mt-2 block text-sm text-gray-600">{ui("common.countPolicies", { count: pack.policies.length })}</span>
                <span className="block text-sm text-gray-600">{ui("common.countSettings", { count: packSettingCount(pack) })}</span>
                <span className="mt-2 block text-xs text-gray-500">{selectedPack ? ui("frameworks.loadedCompareItWithThe") : ui("frameworks.loadThisLevel")}</span>
              </button>
            })}
          </div>
          <p className="mt-2 text-xs text-gray-500">{ui("frameworks.loadingAPackSavesIt")}</p>
        </div>}
        {policies.length > 0 && reviewLoadedPolicies}
      </div></details>}
      {policies.length > 0 && <>
        {!fromKit && <>
          <button className={cn(button, isCis && kitImport && "mt-4")} onClick={exportCoverage}>{ui("frameworks.exportCoverageAndSourceMappings")}</button>
          {exportStatus("coverage")}
          <p className="mt-3 text-xs text-gray-600">{ui("frameworks.unsupportedUnsupportedRetainedSourceDeclarations", { unsupported: UNSUPPORTED.map(item => uiKnown(item)).join("; ") })}</p>
          <label className="mt-5 block text-sm font-medium text-gray-700">{ui("frameworks.sourceVersionProfile")}<input value={reference} maxLength={200} disabled={!!busy} onChange={e => { setReference(e.target.value); reset() }} placeholder={ui("frameworks.forExampleApprovedWorkstationBaseline")} className="mt-2 w-full rounded-full border border-gray-300 px-4 py-2 font-normal" /></label>
        </>}
        {(!isCis || (!fromKit && !kitImport)) && reviewLoadedPolicies}
      </>}
    </section>}
    {(!isCis || contentStage === "setup" || contentStage === "results") && <section {...(isCis && contentStage === "results" ? { "aria-label": ui("frameworks.assessmentResults") } : { "aria-labelledby": "compare-title" })} className={cn("mt-5 rounded-3xl bg-white p-7 shadow-[0_1px_2px_rgba(22,21,20,0.04)]", isCis && contentStage === "results" && assessment?.runId === revealedRunId && "run-results-reveal")}>
      {(!isCis || contentStage !== "results") && <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 id="compare-title" className="text-xl font-medium tracking-tight">{ui("frameworks.2CompareWithYourTenant")}</h2>{selectedTenant ? <p className="mt-1 text-sm text-gray-600">{ui("frameworks.selectedTenantSelectedTenantName", { selectedTenantName: selectedTenant.name })}</p> : <TenantPrompt description={ui("frameworks.compareTheSelectedPoliciesWith")} />}{isCis && selectedTenant && !credentials && <p className="mt-1 text-sm text-amber-800">{ui("frameworks.theAssessmentNeedsASigned", { selectedTenantName: selectedTenant.name })}</p>}</div>
        {isCis ? <button className={primary} disabled={!!busy || !!cisRun || !cisAllowed || !credentials || !policies.length || !reference.trim() || historyFull} {...historyBlocked} onClick={startCisAssessment}>{cisRun ? ui("frameworks.assessmentRunning") : assessment ? ui("frameworks.runAgain") : ui("frameworks.startAssessment")}</button> : <button className={primary} disabled={!!busy || comparing || !credentials || !policies.length || !reference.trim() || historyFull} {...historyBlocked} onClick={() => {
          if (!compareKey) return
          reset(); setError(""); setErrorAt("compare")
          const chosenReference = reference
          const chosenPolicies = policies
          startBackgroundTask(compareKey, { title: () => ui("frameworks.frameworkComparison", { framework: uiKnown(framework.name) }), detail: () => ui("frameworks.readingTenantPoliciesAndComparing"), href: `/portal/frameworks/${framework.id}`, tenantId: credentials!.tenantId }, async () => {
            try {
              const result = await request<Assessment>({ action: "assess", tenantId: credentials!.tenantId, appId: credentials!.appId, frameworkId: framework.id, reference: chosenReference, policies: chosenPolicies })
              // The result belongs to the captured pack: install both together, so a pack
              // changed while the comparison ran cannot pair its policies with these findings.
              rememberBackgroundCompare(credentials!.tenantId, framework.id, result.runId)
              setPolicies(chosenPolicies); setReference(chosenReference); setAssessment(result); setWorkspace(await workspaceRequest("workspace-load"))
              return ui("frameworks.frameworkComparisonIsReady", { framework: uiKnown(framework.name) })
            } catch (e) {
              // The page error still shows for an admin who stayed here; the panel carries it elsewhere.
              const message = (e instanceof Error && errorText(e)) || ui("common.theRequestFailed")
              setError(message); setErrorAt("compare")
              if (isWorkspaceUnreadableError(message)) setUnreadable(true)
              refreshFullHistory(message)
              throw e
            }
          })
        }}>{comparing ? ui("frameworks.comparingInBackground") : assessment ? ui("common.compareAgain") : ui("frameworks.runComparison")}</button>}</div>}
      {comparing && <p role="status" className="mt-4 text-sm text-blue-700">{ui("frameworks.readingTenantPoliciesAndComparingSettings")}</p>}
      {busy && busyAt === "compare" && !(isCis && cisRun) && <p role="status" className={cn("mt-4 text-sm", isCis ? "text-gray-600" : "text-blue-700")}>{busy}</p>}
      {busy && busyAt === "compare" && isCis && !cisRun && <div role="progressbar" aria-label={busy} className="mt-2 h-2 overflow-hidden rounded-full bg-gray-100"><div className="h-full w-1/3 animate-pulse rounded-full bg-primary" /></div>}
      {!isCis && historyAlert}

      {assessment && (!isCis || contentStage === "results") && <>
        {!isCis && <div className="mt-5 flex flex-wrap items-center justify-between gap-3 text-xs text-gray-500"><p>{ui("frameworks.policyCountTenantPoliciesRead", { policyCount: assessment.policyCount, assessedAt: new Date(assessment.assessedAt).toLocaleString(uiLocale()) })}</p><div className="flex flex-wrap gap-2">{(["pdf", "csv", "json"] as ("pdf" | "csv" | "json")[]).map(format => <ExportButton key={format} framework={framework} plan={plan} disabled={!!busy} onClick={() => exportSaved(format, assessment.runId)}><Download className="h-4 w-4" aria-hidden="true" />{format === "pdf" ? ui("common.pdfReport") : format.toUpperCase()}</ExportButton>)}</div></div>}

        {selectedFinding && <div className="mb-4 flex items-center justify-between gap-3">
          <h2 tabIndex={-1} id="hub-detail" className="text-2xl font-medium">{settingDisplayName(selectedFinding.settingId, settingNames)}</h2>
          <button className={button} onClick={() => visitFinding()}>{ui("frameworks.backToResults")}</button>
        </div>}
        {isCis && !selectedFinding && <>
          {!historical && !!deviatingKeys.length && !selected.size && cisAllowed && <button className="float-right text-sm font-medium text-blue-700" disabled={!!busy || !!creation} onClick={selectAllDeviating}>{ui("frameworks.selectAllDeviatingDeviatingKeys", { deviatingKeysCount: deviatingKeys.length })}</button>}
          <h2 id="hub-findings" tabIndex={-1} className="mb-3 text-xl font-medium">{ui("common.findings")}</h2>
          {!canRemediate && <p className="mb-3 text-sm text-gray-600">{denied ?? ui("frameworks.hubEnterprise")}</p>}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <FilterChips label={ui("frameworks.filterAssessmentFindings")} value={filter} onChange={setFilter} options={[
              { value: "Open", label: ui("common.open"), count: searched.filter(openFinding).length },
              { value: "All", label: ui("frameworks.hubAllSettings"), count: searched.length },
              { value: "Manual", label: ui("frameworks.hubManualChecks"), count: manualCount },
              ...(cisAllowed || Object.keys(workspace?.work?.entries ?? {}).length ? [{ value: "Owned" as const, label: ui("frameworks.hubOwned"), count: searched.filter(owned).length }] : []),
            ]} />
          </div>
          {filter !== "Manual" && <>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <SearchInput label={ui("common.searchFindings")} value={findingFilter.query} onChange={query => setFindingFilter(old => ({ ...old, query }))} placeholder={ui("frameworks.searchSettingPolicyOrRecommendation")} />
              <FilterSelect label={ui("audit.result")} value={statusFilter} onChange={setStatusFilter} options={["All", "Present", "Missing", "Different", "Review"].map(value => ({ value, label: value === "All" ? ui("frameworks.allResults") : uiKnown(value) }))} />
              {levels.length > 1 && <FilterSelect label={ui("frameworks.filterByLevel")} value={String(shownFindingFilter.level)} onChange={level => { setFindingFilter(old => ({ ...old, level: Number(level) as FindingFilter["level"] })); setPage(0) }} options={[{ value: "0", label: ui("frameworks.allLevels") }, ...levels.map(level => ({ value: String(level), label: ui("frameworks.levelLevel", { level }) }))]} />}
              {searching && <button className="text-sm underline" onClick={() => { setFindingFilter(NO_FINDING_FILTER); setStatusFilter("All") }}>{ui("common.clearSearch")}</button>}
              <button type="button" className={cn(button, "ml-auto", grouped && "bg-secondary ring-1 ring-current")} aria-pressed={grouped} onClick={() => setGrouped(!grouped)}>{grouped && <Check className="size-4" aria-hidden="true" />}{ui("frameworks.hubGroupPolicy")}</button>
            </div>
            <div className="mb-3 flex items-start gap-4 text-xs text-gray-600">
              <span aria-live="polite" className="shrink-0">{ui("frameworks.shownOfTotalFindings", { shown: findings.length, total: assessment.findings.length })}</span>
              <details><summary className="cursor-pointer underline">{ui("frameworks.hubStatusHelp")}</summary>{ui("frameworks.hubStatuses")}</details>
            </div>
          </>}
          {filter === "Manual" && readiness && <>
          {readiness.levels.flatMap(level => MANUAL_SECTIONS.filter(s => s.state === "Manual").map(section => {
            const items = level.manual.filter(item => item.state === section.state)
            return items.length > 0 && <div key={`${section.state}-${level.level}`} className="mt-4">
              <h4 className="font-medium text-gray-900">{ui("frameworks.headingLevelLevel", { heading: ui(section.heading), level: level.level })}</h4>
              <p className="mt-1 text-xs text-gray-500">{ui("frameworks.benchmarkVersionLevelLevelNote", { benchmark: benchmarkTitle(readiness.benchmark, readiness.benchmarkName), version: readiness.version, level: level.level, note: ui(section.note) })}</p>
              <ManualList level={level.level} state={section.state} items={items} fallback={readiness.manualFallback} fallbackUrl={readiness.manualFallbackUrl} />
            </div>
          }))}

            {!manualCount && <p>{readiness.manualFallback}</p>}
          </>}
        </>}
        {!isCis && <>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput label={ui("common.searchFindings")} className="sm:w-96" value={findingFilter.query} onChange={query => { setFindingFilter(old => ({ ...old, query })); setPage(0) }} placeholder={isCis ? ui("frameworks.searchSettingPolicyOrRecommendation") : ui("frameworks.searchSettingOrPolicy")} />
          {levels.length > 1 && <FilterSelect label={ui("frameworks.filterByLevel")} value={String(shownFindingFilter.level)} onChange={level => { setFindingFilter(old => ({ ...old, level: Number(level) as FindingFilter["level"] })); setPage(0) }} options={[{ value: "0", label: ui("frameworks.allLevels") }, ...levels.map(level => ({ value: String(level), label: ui("frameworks.levelLevel", { level }) }))]} />}
          {searching && <button type="button" className="text-sm font-medium text-gray-700 underline" onClick={() => { setFindingFilter(NO_FINDING_FILTER); setStatusFilter("All"); setPage(0) }}>{ui("common.clearSearch")}</button>}
        </div>
        <div className="mb-2 flex flex-wrap items-center gap-2"><FilterChips label={ui("frameworks.filterAssessmentFindings")} value={filter} onChange={status => { setFilter(status); setPage(0) }} options={[...(isCis ? ["Open"] : []), "All", "Present", "Missing", "Different", "Review"].map(status => ({ value: status, label: uiKnown(status), count: searched.filter(f => status === "All" || (status === "Open" ? openFinding(f) : f.status === status)).length }))} />
          <span aria-live="polite" className="ml-auto text-sm text-gray-500">{isCis || searching ? ui("frameworks.shownOfTotalFindings", { shown: findings.length, total: assessment.findings.length }) : ""}</span>
        </div>
        <p className="mb-4 text-xs leading-5 text-gray-500">{ui("frameworks.differentAtLeastOneExisting")}</p>

        </>}
        {isCis ? <div className="divide-y divide-gray-100">
          {!selectedFinding && filter !== "Manual" && <div className="grid grid-cols-[2fr_1fr_1.5fr_1.6fr] rounded-xl bg-gray-50 px-3 py-2 text-xs text-gray-600">
            <span>{ui("common.setting")}</span><span>{ui("audit.result")}</span><span>{ui("frameworks.hubScope")}</span><span className="text-right">{ui("frameworks.hubAction")}</span>
          </div>}
          {(grouped && !selectedFinding ? groupFindingsByPolicy(findings) : [{ policyIndex: -1, policyName: "", findings }]).map(group => <Fragment key={group.policyIndex}>
            {"counts" in group && <h3 title={group.policyName} className="flex flex-wrap items-center gap-3 bg-gray-50 px-3 py-2 text-sm font-medium">
              {policyDisplayName(group.policyName, reference)}
              <span className="text-xs font-normal text-gray-600">{ui("frameworks.countFindings", { count: group.total })} · {statusMixLabel(group.counts)}</span>
            </h3>}
            {group.findings.map(f => <CisFindingRow key={f.key} finding={f} work={findingWork(f, assessment)} scopeNames={scopeNames} expanded={!!selectedFinding} manualOpen={!!selectedFinding} visit={visitFinding}
            selectable={!historical && cisAllowed} names={settingNames} onAssign={canRemediate && !historical ? policyId => setAssignmentTarget({ runId: assessment.runId, findingKey: f.key, platform: policies[f.policyIndex]!.platforms, policyId }) : undefined} onFix={canRemediate && !historical && !protectedFinding(f) ? () => setFix({ assessment, policies, findings: [f] }) : undefined} excluded={excludedKeys.has(f.key)} recommendations={recommendationsForFinding(policies, f)} disabled={!!busy || !!creation || historical} checked={selected.has(f.key)} onChange={() => { setSelected(old => { const next = new Set(old); next.has(f.key) ? next.delete(f.key) : next.add(f.key); return next }); setPreview(false); setConfirmed(false) }} />)}
          </Fragment>)}
        </div> : <>
        <div className="space-y-2">{findings.slice(page * 50, (page + 1) * 50).map(f => <FindingRow key={f.key} finding={f} disabled={!!busy || !!creation || historical || (!!framework.comparisonOnly && framework.id !== "cis-benchmarks")} remediable={framework.id === "cis-benchmarks"} checked={selected.has(f.key)} onChange={() => { setSelected(old => { const next = new Set(old); next.has(f.key) ? next.delete(f.key) : next.add(f.key); return next }); setPreview(false); setConfirmed(false) }} />)}</div>
        {findings.length > 50 && <div className="mt-4 flex items-center justify-between gap-3"><button className={button} disabled={page === 0} onClick={() => setPage(page - 1)}>{ui("common.previous")}</button><span className="text-sm text-gray-500">{ui("common.pagePageOfPages", { page: page + 1, pages: Math.ceil(findings.length / 50) })}</span><button className={button} disabled={(page + 1) * 50 >= findings.length} onClick={() => setPage(page + 1)}>{ui("common.next")}</button></div>}
        </>}
        {filter !== "Manual" && !findings.length && <p role="status" className="py-6 text-center text-sm text-gray-500">{searching ? ui("frameworks.noFindingsMatchTheSearch") : ui("common.noFindingsInThisCategory")}</p>}
        {readiness && !selectedFinding && selected.size > 0 && <div role="region" aria-label={ui("frameworks.selectedFindings")} className="sticky bottom-4 z-10 mt-4 flex flex-wrap items-center gap-3 rounded-3xl border border-gray-200 bg-white px-5 py-3 shadow-lg">
          <span className="text-sm font-medium text-gray-800">{ui("common.countSelected", { count: selected.size })}{hiddenSelectedText && <span className="font-normal text-amber-800">, {hiddenSelectedText} <button type="button" className="font-medium underline" onClick={showAllFindings}>{ui("frameworks.showAllFindings")}</button></span>}</span>
          {filter !== "Manual" && canRemediate && !historical && <button type="button" className={primary} disabled={!!busy || !selectedActions.length} onClick={() => setFix({ assessment, policies, findings: selectedActions })}>{ui("frameworks.hubSelected", { count: selectedActions.length })}</button>}
          <span className="ml-auto flex gap-2">
            {!allDeviatingSelected && <button type="button" className={button} disabled={!!busy || historical} onClick={selectAllDeviating}>{ui("frameworks.selectAllDeviatingDeviatingKeys", { deviatingKeysCount: deviatingKeys.length })}</button>}
            <button type="button" className={button} disabled={!!busy || historical} onClick={() => { setSelected(new Set()); setPreview(false); setConfirmed(false) }}>{ui("common.clear")}</button>
            <button ref={excludeButton} type="button" className={button} disabled={!!busy || historical || !canUse(plan, "baselineAllPlatforms") || !excludable.length} title={excludable.length || sharedExclusion || hiddenSelected.size === selected.size ? undefined : ui("frameworks.theSelectedFindingsAreAlready")} onClick={() => setExclusion({ owner: "", reason: "", expiresOn: "", findings: excludable, runId: assessment.runId, error: "" })}>{ui("frameworks.excludeFromScoreExcludableCount", { excludableCount: excludable.length })}</button>
          </span>
          {sharedExclusion && <span className="w-full text-xs text-amber-800">{ui("frameworks.hubSharedExclusion")}</span>}
          {!historical && !sharedExclusion && hiddenSelected.size < selected.size && !excludable.length && <span className="w-full text-xs text-amber-800">{ui("frameworks.excludeFromScoreIsUnavailable")}</span>}
        </div>}
        <Dialog open={exclusion !== null} onOpenChange={open => { if (!open && !busy) setExclusion(null) }}>
          <DialogContent onCloseAutoFocus={e => { e.preventDefault(); (excludeButton.current?.isConnected ? excludeButton.current : document.getElementById("cis-exclusions"))?.focus() }}>
            <DialogHeader>
              <DialogTitle>{ui("frameworks.excludeCountFindingsFromThe", { count: coveredFindings.length })}</DialogTitle>
              <DialogDescription>{ui("frameworks.useThisForSettingsYou")}</DialogDescription>
            </DialogHeader>
            {exclusion && <ul className="max-h-32 overflow-auto text-sm">{coveredFindings.map(f =>
              <li key={f.key}>{settingDisplayName(f.settingId, settingNames)} · {f.policyName} (#{f.policyIndex + 1}) · {uiKnown(f.status)}</li>
            )}</ul>}
            {exclusion && <form id="cis-exclusion" className="grid gap-3 sm:grid-cols-2" onSubmit={e => { e.preventDefault(); void excludeSelected(exclusion) }}>
              <label className="block text-xs font-medium text-gray-700">{ui("common.owner")}<input required value={exclusion.owner} disabled={!!busy} onChange={e => setExclusion({ ...exclusion, owner: e.target.value })} className="mt-1 w-full rounded-full border border-gray-300 px-3 py-1.5 text-sm font-normal" /></label>
              <label className="block text-xs font-medium text-gray-700">{ui("frameworks.expiryDate")}<input required type="date" min={today} value={exclusion.expiresOn} disabled={!!busy} onChange={e => setExclusion({ ...exclusion, expiresOn: e.target.value })} className="mt-1 w-full rounded-full border border-gray-300 px-3 py-1.5 text-sm font-normal" /></label>
              <label className="block text-xs font-medium text-gray-700 sm:col-span-2">{ui("common.reason")}<input required value={exclusion.reason} disabled={!!busy} onChange={e => setExclusion({ ...exclusion, reason: e.target.value })} className="mt-1 w-full rounded-full border border-gray-300 px-3 py-1.5 text-sm font-normal" /></label>
              {exclusion.error && <p role="alert" className="text-sm text-red-700 sm:col-span-2">{exclusion.error}</p>}
            </form>}
            <DialogFooter>
              <button type="button" className={button} disabled={!!busy} onClick={() => setExclusion(null)}>{ui("common.cancel")}</button>
              <button type="submit" form="cis-exclusion" className={primary} disabled={!!busy || !exclusion?.findings.length || exclusion.runId !== assessment.runId}>{busy ? busy : ui("frameworks.excludeFromScore")}</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {readiness && <details className="mt-5 border-t pt-4" open={cisScopeOpen} onToggle={e => setCisScopeOpen(e.currentTarget.open)}>
          <summary className="cursor-pointer text-sm font-medium">{ui("frameworks.hubLimits")} · {ui("frameworks.cisReadiness")}</summary>
        {readiness && <section aria-label={ui("frameworks.cisReadiness")} className="mb-6 border-b border-gray-100 pb-6 text-sm text-gray-700">
          {/* The Level sentences and the CIS notice below say which recommendations need a manual check. */}
          <h3 className="text-base font-medium text-gray-900">{ui("frameworks.cisReadiness")}</h3>
          {readiness.levels.length > 0 && <div className="mt-3 space-y-1 text-sm text-gray-700">{readiness.levels.map(level => <p key={level.level}>{levelCheckLabel(level)}</p>)}</div>}
          <p role="note" aria-label={ui("frameworks.manualRecommendations")} className={cn("mt-3 flex items-start gap-2", CIS_NOTE)}><Info className="mt-0.5 size-4 shrink-0 text-gray-500" aria-hidden="true" /><span>{readiness.manualFallback} <a href={readiness.manualFallbackUrl} className="font-medium text-blue-700 underline underline-offset-2" onClick={event => { event.preventDefault(); void bridge.app.openExternal(readiness.manualFallbackUrl) }}>{readiness.manualFallbackUrl}</a></span></p>
          <div className="mt-4 divide-y divide-gray-100">
            {readiness.levels.map(level => {
              const total = level.assessedSettings
              const segments = [
                { label: ui("frameworks.present"), count: level.present, className: "bg-green-500", dot: "bg-green-500", text: "text-green-700" },
                { label: ui("common.different"), count: level.different, className: "bg-red-500", dot: "bg-red-500", text: "text-red-700" },
                { label: ui("common.missing"), count: level.missing, className: "bg-amber-400", dot: "bg-amber-400", text: "text-amber-800" },
                { label: ui("common.review"), count: level.review, className: "bg-gray-300", dot: "bg-gray-300", text: "text-gray-600" },
              ]
              const visible = segments.filter(segment => segment.count > 0)
              const head = levelHeadline(level)
              const withExclusions = exclusionsLabel(head)
              const unassigned = unassignedLabel(level)
              // A delivered pack that lists recommendations reports them instead of coverage of the full benchmark.
              const stats: [string, string][] = [
                [ui("frameworks.assessedSettings"), String(level.assessedSettings)],
                ...(coverageShown(level) ? [
                  [ui("frameworks.coverageOfTheFullBenchmark"), level.coverage !== null ? ui("frameworks.rateAssessedOfTotal", { rate: rateText(level.coverage), assessed: level.assessedAutomated, total: level.denominator }) : ui("common.notAvailable")],
                  ...(level.denominator !== null ? [[ui("frameworks.automatedRecommendationsNotChecked"), level.notAssessed.length ? level.notAssessed.join(", ") : ui("common.none")]] : []),
                ] as [string, string][] : []),
                [ui("frameworks.excludedFromScore"), String(head.exclusions)],
              ]
              if (level.recommendations.length) {
                const totals = recommendationTotals(level.recommendations)
                stats.unshift([ui("frameworks.recommendationsPassed"), String(totals.passed)], [ui("frameworks.recommendationsFailed"), String(totals.failed)], ...(totals.review ? [[ui("frameworks.recommendationsToReview"), String(totals.review)] as [string, string]] : []), [ui("frameworks.recommendationsNotAssessed"), String(totals.notAssessed)])
              }
              return <article key={`card-${level.level}`} aria-label={ui("frameworks.levelLevelSummary", { level: level.level })} className="py-5 first:pt-1">
                {/* The benchmark name has its own full width line, so it never wraps in the narrow score column. */}
                <p className="text-xs font-medium text-gray-500">{benchmarkTitle(level.benchmark, readiness.benchmarkName)} · {ui("frameworks.levelLevel", { level: level.level })}{level.version ? ` · ${level.version}` : ""}</p>
                <div className="mt-1 grid gap-5 sm:grid-cols-[11rem_minmax(0,1fr)] lg:grid-cols-[11rem_minmax(0,1fr)_16rem]">
                <div>
                  <p className={`font-light tabular-nums tracking-tight text-gray-900 ${head.rate === null ? "text-2xl" : "text-5xl"}`}>{head.rate === null ? ui("common.notAvailable") : rateText(head.rate)}</p>
                  <p className="mt-1 text-xs text-gray-500">{uiKnown(head.label)}</p>
                  {headlineBasisNote(head) && <p className="mt-1 text-xs text-gray-600">{uiKnown(headlineBasisNote(head))}</p>}
                  {head.basis === "recommendations" && head.rate === null && <p className="mt-1 text-xs text-gray-600">{ui("frameworks.noRecommendationOfThisLevel")}</p>}
                  {withExclusions && <p className="mt-1 text-xs font-medium text-gray-700">{withExclusions}<span className="block font-normal text-gray-500">{ui("common.exclusionsAsOfExclusionsAs", { exclusionsAsOf: formatExpiryDate(head.exclusionsAsOf) })}</span></p>}
                  {head.basis === "recommendations" && <p className="mt-1 text-xs text-gray-600">{ui("frameworks.settingsPresentOfAssessedSettings", { present: level.present, assessedSettings: level.assessedSettings })}</p>}
                </div>
                <div className="min-w-0 self-center">
                  <div role="img" aria-label={ui("frameworks.levelLevelStatusProportions", { level: level.level })} className="flex h-2.5 w-full overflow-hidden rounded-full bg-gray-100">{visible.map(segment => <span key={segment.label} className={segment.className} style={{ width: total ? `${(segment.count / total) * 100}%` : "0%" }} />)}</div>
                  <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                    {segments.map(segment => <div key={`legend-${segment.label}`}>
                      <dt className="flex items-center gap-1.5 text-xs text-gray-500"><span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${segment.dot}`} />{segment.label}</dt>
                      <dd className={`mt-0.5 text-lg font-medium tabular-nums ${segment.count ? segment.text : "text-gray-400"}`}>{segment.count}</dd>
                    </div>)}
                  </dl>
                  {!visible.length && <p className="mt-2 text-xs text-gray-500">{ui("frameworks.noAssessedSettings")}</p>}
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 self-center lg:grid-cols-1 lg:gap-y-2">
                  {stats.map(([label, value]) => <div key={label} className="flex items-baseline justify-between gap-3 lg:border-b lg:border-gray-100 lg:pb-1.5">
                    <dt className="text-xs text-gray-500">{label}</dt>
                    <dd className="text-right text-xs font-medium tabular-nums text-gray-800">{value}</dd>
                  </div>)}
                </dl>
                </div>
                {unassigned && <p role="note" aria-label={ui("frameworks.levelLevelUnassignedPolicies", { level: level.level })} className={cn("mt-4", CIS_NOTE)}>{unassigned}</p>}
              </article>
            })}
          </div>
          {/* Coverage of the full benchmark in plain words; pass rates do not depend on it. */}
          {readiness.levels.filter(coverageShown).map(level => <p key={`coverage-${level.level}`} className="mt-1 text-xs text-gray-500">{readiness.levels.length > 1 ? `${ui("frameworks.levelLevel2", { level: level.level })} ` : ""}{coverageLabel(level)} {ui("frameworks.passRatesDoNotDepend")}</p>)}
          {readiness.levels.map(level => level.recommendations.length > 0 && <details key={`recommendations-${level.level}`} className="mt-2 border-t border-gray-100">
            <summary className="cursor-pointer py-3 text-sm font-medium text-gray-800">{ui("frameworks.recommendationResultsLevelLevel", { level: level.level })}{" "}{(({ passed, failed, review, notAssessed }) => [ui("frameworks.countPassed", { count: passed }), ui("common.countFailed", { count: failed }), ...(review ? [ui("frameworks.countToReview", { count: review })] : []), ui("frameworks.countNotAssessed", { count: notAssessed })].join(", "))(recommendationTotals(level.recommendations))}</summary>
            <p className="text-xs text-gray-500">{ui("frameworks.eachMappedSettingIsJudged")}</p>
            <RecommendationResultList level={level.level} items={level.recommendations} names={settingNames} />
          </details>)}
          {readiness.levels.flatMap(level => MANUAL_SECTIONS.filter(s => s.state !== "Manual").map(section => {
            const items = level.manual.filter(item => item.state === section.state)
            return items.length > 0 && <div key={`${section.state}-${level.level}`} className="mt-4">
              <h4 className="font-medium text-gray-900">{ui("frameworks.headingLevelLevel", { heading: ui(section.heading), level: level.level })}</h4>
              <p className="mt-1 text-xs text-gray-500">{ui("frameworks.benchmarkVersionLevelLevelNote", { benchmark: benchmarkTitle(readiness.benchmark, readiness.benchmarkName), version: readiness.version, level: level.level, note: ui(section.note) })}</p>
              <ManualList level={level.level} state={section.state} items={items} fallback={readiness.manualFallback} fallbackUrl={readiness.manualFallbackUrl} />
            </div>
          }))}
          <CisRemediationLimits className="mt-4 border-t border-gray-100 pt-3" />
          <details ref={exclusionsPanel} open={cisExceptionsOpen} onToggle={e => setCisExceptionsOpen(e.currentTarget.open)} className="mt-2 scroll-mt-6 border-t border-gray-100">
            <summary id="cis-exclusions" className="cursor-pointer py-3 text-sm font-medium text-gray-800">{(() => {
              // One exclusion can count toward two Levels; the total counts it once.
              const inUse = distinctExclusions(readiness.levels.map(levelHeadline))
              const notInUse = listed.reduce((sum, group) => sum + group.levels.reduce((count, level) => count + level.items.filter(item => item.state !== "in-use").length, 0), 0)
              return notInUse ? ui("frameworks.excludedFromScoreInUseNot", { inUse, notInUse }) : ui("frameworks.excludedFromScoreInUse", { inUse })
            })()}</summary>
            <div className="border-t border-gray-100 pb-4">
          {listed.map(benchmarkGroup => <div key={`exceptions-${benchmarkGroup.benchmark}`}>
            {!benchmarkGroup.current && <h4 className="mt-5 font-medium text-gray-900">{ui("frameworks.otherBenchmarkBenchmark", { benchmark: benchmarkTitle(benchmarkGroup.benchmark, benchmarkNames.get(benchmarkGroup.benchmark)) })}</h4>}
            {/* The assessed benchmark lists each exclusion under the headline it affects, as the counts do. */}
            {(benchmarkGroup.current ? exceptionsByHeadline(benchmarkGroup) : benchmarkGroup.levels).map(group => {
            const level = benchmarkGroup.current ? readiness.levels.find(item => item.level === group.level) : undefined
            const head = level ? levelHeadline(level) : null
            const withExclusions = head ? exclusionsLabel(head) : null
            return <div key={`exceptions-${benchmarkGroup.benchmark}-${group.level}`} className="mt-4">
              <h4 className={benchmarkGroup.current ? "font-medium text-gray-900" : "text-sm text-gray-700"}>{benchmarkGroup.current ? ui("frameworks.levelLevelExclusionsExcludedFrom", { level: group.level, exclusions: head?.exclusions ?? 0 }) : ui("frameworks.levelLevel", { level: group.level })}</h4>
              {head && <p className="mt-1 text-xs text-gray-500">{uiKnown(head.label)} {rateText(head.rate)}{withExclusions ? `, ${withExclusions}` : ""}. {ui("frameworks.exclusionsAsOfDateRaw", { date: formatExpiryDate(head.exclusionsAsOf) })}</p>}
              {group.items.length ? <ul className="mt-2 space-y-2">{group.items.map(listedItem => { const { exception } = listedItem; const note = exclusionNote(listedItem); return <li key={`${group.level}-${exception.id}`} className="flex flex-wrap items-start justify-between gap-3 rounded-2xl bg-gray-50 p-3">
                <span><span className="font-medium text-gray-800">{exception.policyName}</span>{exception.level !== group.level && <span className="ml-2 inline-block rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700">{ui("frameworks.policyLevelLevel", { level: exception.level })}</span>}{note && <span className="ml-2 inline-block rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-medium text-gray-700">{note}</span>}{knownSettingName(exception.settingId, settingNames) && <span className="block text-xs text-gray-700">{knownSettingName(exception.settingId, settingNames)}</span>}<span className="block break-all font-mono text-xs text-gray-500">{exception.version} · {exception.settingId}</span><span className="block text-xs text-gray-600">{ui("frameworks.ownerOwnerExpiresExpiresOn", { owner: exception.owner, expiresOn: formatExpiryDate(exception.expiresOn) })}</span><span className="block text-xs text-gray-600">{exception.reason}</span></span>
                <button type="button" className={button} disabled={!!busy || historical || !canUse(plan, "baselineAllPlatforms")} onClick={() => void removeException(listedItem)}>{ui("common.remove")}</button>
              </li> })}</ul> : <p className="mt-2 text-xs text-gray-500">{ui("frameworks.nothingIsExcludedForThis")}</p>}
            </div>
          })}
          </div>)}
            </div>
          </details>
          {canUse(plan, "baselineAllPlatforms") && <details className="border-t border-gray-100">
            <summary className="cursor-pointer py-3 text-sm font-medium text-gray-800">{trendSummaryLabel(shownGroup?.points[0], shownGroup?.points.length ?? 0, formatLocaleDate)}</summary>
            <div className="border-t border-gray-100 pb-4 pt-2">
            {drift.filter(entry => !currentDrop(entry)).map(dropNotice)}
            <p className="mt-1 text-xs text-gray-500">{ui("frameworks.rawHeadlineRateOfEach")}</p>
            {groups.map(group => {
              const groupLevels = [...new Set(group.points.flatMap(point => point.levels.map(level => level.level)))].sort((a, b) => a - b)
              const oldestFirst = [...group.points].reverse()
              // When runs of one Level differ in basis, each cell names its own basis.
              const mixedBasis = (level: KitLevel) => new Set(group.points.flatMap(point => point.levels.filter(entry => entry.level === level).map(entry => entry.basis ?? "settings"))).size > 1
              return <section key={group.key} aria-label={ui("frameworks.trendForBenchmarkVersion", { benchmark: benchmarkTitle(group.benchmark, group.benchmarkName), version: group.version })} className="mt-4">
                <h4 className="text-sm font-medium text-gray-900">{benchmarkTitle(group.benchmark, group.benchmarkName)} {group.version}<span className="ml-2 text-xs font-normal text-gray-500">{ui("frameworks.countAssessments", { count: group.points.length })}</span></h4>
                <div className="mt-2 overflow-auto"><table className="w-full text-left text-sm"><thead><tr className="text-gray-500"><th className="py-1 pr-3 font-medium">{ui("common.assessed")}</th>{groupLevels.map(level => <th key={`trend-head-${level}`} className="py-1 pr-3 font-medium">{mixedBasis(level) ? ui("frameworks.levelLevelPassRate", { level }) : group.points.find(point => point.levels.some(entry => entry.level === level))?.levels.find(entry => entry.level === level)?.basis === "recommendations" ? ui("common.levelLevelRecommendationPassRate", { level }) : ui("common.levelLevelSettingsPassRate", { level })}</th>)}{groupLevels.map(level => <th key={`trend-change-head-${level}`} className="py-1 pr-3 font-medium">{ui("frameworks.levelLevelChange", { level })}</th>)}</tr></thead><tbody>{group.points.map(point => <tr key={point.runId} className="border-t border-gray-200"><td className="py-2 pr-3">{formatLocaleDateTime(point.assessedAt)}</td>{groupLevels.map(level => { const item = point.levels.find(entry => entry.level === level); const withExclusions = item ? trendExclusionsLabel(item) : null; return <td key={`trend-rate-${point.runId}-${level}`} className="py-2 pr-3">{item ? rateText(trendRate(item)) : ui("common.notAssessed")}{item && mixedBasis(level) && <span className="block text-xs text-gray-500">{uiKnown(headlineLabel(item.basis ?? "settings"))}</span>}{withExclusions && <span className="block text-xs text-gray-600">{withExclusions}</span>}</td> })}{groupLevels.map(level => { const item = point.levels.find(entry => entry.level === level); return <td key={`trend-change-${point.runId}-${level}`} className="py-2 pr-3">{item ? uiKnown(trendChangeText(item)) : ""}</td> })}</tr>)}</tbody></table></div>
                <div className="mt-2 flex flex-wrap gap-4">{groupLevels.map(level => <div key={`trend-spark-${level}`} className="flex items-center gap-2 text-gray-700"><span className="text-xs font-medium text-gray-500">{ui("frameworks.levelLevel", { level })}</span><TrendSparkline points={oldestFirst.filter(point => point.levels.some(entry => entry.level === level))} level={level} /></div>)}</div>
              </section>
            })}
            {!trend.length && <p className="mt-2 text-xs text-gray-500">{ui("frameworks.noSavedAssessmentsYetFor")}</p>}
            </div>
          </details>}
        </section>}
        </details>}
        {isCis ? canRemediate && !historical && !outOfDate && (selectedKeys.size > 0 || policyHasExclusion) && (
          policyHasExclusion ? <p role="status" className="mt-4 border-t pt-4 text-sm">{ui("frameworks.hubPolicyExcluded")}</p>
          : policyHasHidden ? <p role="status" className="mt-4 flex flex-wrap items-center gap-2 border-t pt-4 text-sm">
            {ui("frameworks.hubPolicyHidden")}
            <button type="button" className="font-medium underline" onClick={showAllFindings}>{ui("frameworks.showAllFindings")}</button>
          </p>
          : <CisRemediationPanel tenant={selectedTenant ?? undefined} assessment={assessment} policies={policies} reference={reference} selectedKeys={selectedKeys} readOnly={historical || !!denied} onPlanned={goHistory} />
        ) : framework.comparisonOnly ? <p className="mt-5 border-t pt-4 text-sm text-gray-600">{ui("frameworks.thisPackIsAvailableFor")}</p>
        : <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t pt-4"><p className="text-sm text-gray-600">{ui("frameworks.countMissingRootSettingsSelected", { count: chosen.length })} · {ui("common.countNewPolicies", { count: payloads.length })}{hiddenSelectedText && ` · ${hiddenSelectedText}`}</p><button className={primary} title={denied} disabled={!!denied || !chosen.length || !!busy || !!creation || historical} onClick={() => { setPreview(true); setConfirmed(false) }}>{ui("frameworks.previewRecommendedPolicies")}</button></div>}
      </>}
    </section>}
    {canRemediate && selectedTenant && assignmentTarget && assessment?.runId === assignmentTarget.runId && !historical &&
      <AssignmentDialog tenant={selectedTenant} target={assignmentTarget} close={id => { setAssignmentTarget(undefined); if (id) goHistory(id) }} />}
    {canRemediate && selectedTenant && fix && fix.assessment.tenantId.toLowerCase() === credentials?.tenantId.toLowerCase() &&
      <FixDialog scopeNames={scopeNames} historyAlert={historyAlert} tenant={selectedTenant} assessment={fix.assessment} policies={fix.policies} findings={fix.findings} names={settingNames}
        onApplied={setAppliedAt} onCheck={watchCheck} onClose={(id, _checkedRun, rollback) => {
          setFix(null)
          if (id) goHistory(id, rollback)
        }} />}
    {contentStage === "results" && savedBlock}
    {isCis && !(cisLocked && (contentStage === "home" || contentStage === "setup")) && <CisCertificationNote framework={framework} home={contentStage === "home"} />}
    {preview && !denied && !framework.comparisonOnly && <section aria-labelledby="preview-title" className="mt-5 rounded-3xl border-2 border-blue-200 bg-white p-7"><h2 id="preview-title" className="text-xl font-medium tracking-tight">{ui("frameworks.3ReviewUnassignedPolicies")}</h2><p className="mt-2 text-sm text-gray-600"><UiText id="frameworks.createCountNewPoliciesIn" values={{ count: payloads.length, selectedTenantName: selectedTenant?.name }} components={{ strong: <strong /> }} /></p><details className="mt-4"><summary className="cursor-pointer text-sm font-medium">{ui("frameworks.inspectTheExactPolicyPayloads")}</summary><pre className="mt-3 max-h-96 overflow-auto rounded-lg bg-gray-950 p-4 text-xs text-gray-100">{JSON.stringify(payloads, null, 2)}</pre></details><label className="mt-5 flex items-start gap-3 text-sm"><input type="checkbox" checked={confirmed} disabled={!!busy || !!creation} onChange={e => setConfirmed(e.target.checked)} className="mt-1 h-4 min-h-0 w-4 shrink-0" /><span>{ui("frameworks.iReviewedTheseRecommendationsAnd", { selectedTenantName: selectedTenant?.name })}</span></label><button className={`${primary} mt-4`} disabled={!confirmed || !!busy || !!creation} onClick={() => void perform(ui("frameworks.recheckingTenantPoliciesAndCreating"), async () => {
      const result = await request<NonNullable<typeof creation>>({ action: "create", tenantId: credentials!.tenantId, appId: credentials!.appId, storageAccountName: selectedTenant?.resources?.storageAccountName, runId: assessment!.runId, keys: [...selected], confirmUnassigned: true }); setCreation(result); setWorkspace(await workspaceRequest("workspace-load"))
    })}>{ui("frameworks.createCountUnassignedPolicies", { count: payloads.length })}</button>
    {creation && <div role="status" className={`mt-4 rounded-3xl p-5 text-sm ${creation.success ? "bg-green-50 text-green-900" : "bg-amber-50 text-amber-950"}`}><strong>{creation.success ? ui("frameworks.unassignedPoliciesCreatedAssignmentAnd") : ui("frameworks.somePoliciesCouldNotBe")}</strong><ul className="mt-3 space-y-2">{creation.results.map((r, i) => <li key={i}>{r.name}: {uiKnown(r.error) || ui("frameworks.createdRId", { rId: r.id })}</li>)}</ul>{creation.warning && <p className="mt-3">{uiKnown(creation.warning)}</p>}</div>}</section>}
    </div>
  </div>
}


/** One Level's recommendation results with search over ID, title, setting IDs and setting names, and result chips. */
function RecommendationResultList({ level, items, names }: { level: number; items: RecommendationResult[]; names: SettingNames }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const [result, setResult] = useState<RecommendationResultFilter>("All")
  const view = recommendationResultView(items, query, result, names)
  return <>
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <SearchInput label={ui("frameworks.searchLevelLevelRecommendations", { level })} value={query} onChange={setQuery} placeholder={ui("frameworks.searchIdTitleOrSetting")} />
      <FilterChips label={ui("frameworks.filterLevelLevelRecommendationsBy", { level })} value={view.result} onChange={setResult} options={view.options.map(option => ({ ...option, label: uiKnown(option.label) }))} />
      <span aria-live="polite" className="ml-auto text-xs text-gray-500">{view.filtering ? ui("frameworks.shownCountOfItemsCount", { shownCount: view.shown.length, itemsCount: items.length }) : ""}</span>
    </div>
    <ul className="mt-2 max-h-80 divide-y divide-gray-100 overflow-auto border-y border-gray-100">{view.shown.map(item => <li key={item.id} className="flex items-start gap-3 py-2">
      <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${item.result === "Pass" ? "bg-green-50 text-green-800" : item.result === "Fail" ? "bg-red-50 text-red-800" : "bg-gray-100 text-gray-700"}`}>{uiKnown(item.result)}</span>
      <span className="min-w-0 flex-1 text-sm text-gray-800"><span className="font-medium">{item.id}</span> {item.title}<span className="block text-xs leading-5 text-gray-600">{item.settings.map(setting => `${settingDisplayName(setting.id, names)}: ${uiKnown(setting.status)}`).join("; ")}</span><span className="block break-all font-mono text-[11px] leading-4 text-gray-400">{item.settings.map(setting => setting.id).join("; ")}</span><RemediationNote indication={recommendationRemediation(item)} /></span>
    </li>)}
      {!view.shown.length && <li className="py-3 text-center text-sm text-gray-500">{ui("frameworks.noRecommendationsMatchTheFilters")}</li>}</ul>
  </>
}

/** Whether TenuVault can remediate a recommendation, with the reason, from the shared wording (cis-certification.ts). */
function RemediationNote({ indication }: { indication: RemediationIndication }) {
  return <span className="block text-xs leading-5 text-gray-600"><span className="font-medium text-gray-800">{uiKnown(indication.label)}.</span> {uiKnown(indication.reason)}</span>
}

/** The readiness sections for recommendations TenuVault does not check, in display order. */
const MANUAL_SECTIONS: { state: ManualItemView["state"]; heading: UiKey; note: UiKey }[] = [
  { state: "Manual", heading: uiSource("frameworks.manual"), note: uiSource("frameworks.cisClassifiesTheseRecommendationsAsManual") },
  { state: "Not assessed", heading: uiSource("frameworks.notAssessedInTheBenchmark"), note: uiSource("frameworks.theseRecommendationsAreInThe") }, // i18n-ignore: state is a compared value, the texts are marked
  { state: "Not covered", heading: uiSource("frameworks.notCoveredByTheBenchmark"), note: uiSource("frameworks.cisClassifiesTheseRecommendationsAs") },
]

/** One Level's items of one section with search over identifier, title and benchmark text. */
function ManualList({ level, state, items, fallback, fallbackUrl }: { level: number; state: ManualItemView["state"]; items: ManualItemView[]; fallback: string; fallbackUrl: string }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const shown = filterManualItems(items, query)
  const manual = state === "Manual"
  const searchLabel = manual ? ui("frameworks.searchLevelLevelManualItems", { level })
    : state === "Not assessed" ? ui("frameworks.searchLevelLevelItemsNot", { level })
    : ui("frameworks.searchLevelLevelItemsNotCovered", { level })
  const counts = { shown: shown.length, total: items.length }
  return <>
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <SearchInput label={searchLabel} value={query} onChange={setQuery} placeholder={ui("frameworks.searchIdTitleOrText")} />
      <span aria-live="polite" className="ml-auto text-xs text-gray-500">{shown !== items
        ? manual ? ui("frameworks.shownOfTotalManualItems", counts) : ui("frameworks.shownOfTotalItems", counts)
        : manual ? ui("frameworks.totalManualItems", counts) : ui("frameworks.totalItems", counts)}</span>
    </div>
    <div className="mt-2 divide-y divide-gray-100 border-y border-gray-100">{shown.map(item => <details key={item.identifier} className="py-3">
      <summary className="cursor-pointer text-sm"><span className="font-medium text-gray-800">{item.identifier}</span>{item.title && <span className="ml-2 text-gray-700">{item.title}</span>}<span className="ml-2 inline-block rounded-full bg-gray-100 px-2.5 py-0.5 text-xs text-gray-700">{uiKnown(item.state)}</span><RemediationNote indication={manualRemediation(item)} /></summary>
      <div className="mt-3 space-y-2 whitespace-pre-wrap text-sm text-gray-700">
        {item.hasText ? <>
          {item.description && <p><strong className="font-medium text-gray-900">{ui("frameworks.description")}</strong> {item.description}</p>}
          {item.impact && <p><strong className="font-medium text-gray-900">{ui("frameworks.impact")}</strong> {item.impact}</p>}
          {item.audit && <p><strong className="font-medium text-gray-900">{ui("frameworks.audit")}</strong> {item.audit}</p>}
          {item.remediation && <p><strong className="font-medium text-gray-900">{ui("frameworks.remediation")}</strong> {item.remediation}</p>}
        </> : <p><a href={fallbackUrl} className="text-blue-700 hover:underline" onClick={event => { event.preventDefault(); void bridge.app.openExternal(fallbackUrl) }}>{fallback}</a></p>}
      </div>
    </details>)}
      {!shown.length && <p className="py-3 text-center text-sm text-gray-500">{manual ? ui("frameworks.noManualItemsMatchThe") : ui("frameworks.noItemsMatchTheSearch")}</p>}</div>
  </>
}

function FindingRow({ finding, checked, disabled, onChange, remediable = false }: { finding: Finding; checked: boolean; disabled: boolean; onChange: () => void; remediable?: boolean }) {
  const ui = useUiText()
  const colors = { Present: "bg-green-50 text-green-800", Missing: "bg-amber-50 text-amber-900", Different: "bg-red-50 text-red-800", Review: "bg-gray-100 text-gray-700" }
  const recommendedLines = summarizeSetting(finding.recommended)
  return <div className="flex items-start gap-3 rounded-2xl bg-gray-50 p-4">
    <input type="checkbox" aria-label={ui("frameworks.selectMissingSettingSettingId", { settingId: finding.settingId, policyName: finding.policyName })} checked={checked} disabled={disabled || (finding.status !== "Missing" && !(remediable && finding.status === "Different"))} onChange={onChange} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
    <details className="min-w-0 flex-1"><summary className="cursor-pointer text-sm"><span className="font-medium text-gray-800">{finding.policyName}</span><span className={`ml-2 inline-block rounded-full px-2.5 py-0.5 text-xs ${colors[finding.status]}`}>{ui("frameworks.configurationStatus", { status: uiKnown(finding.status) })}</span><span className="mt-1 block break-all font-mono text-xs leading-5 text-gray-500">{finding.settingId}</span></summary><div className="mt-3 grid gap-3 xl:grid-cols-2"><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><ul className="space-y-1 rounded-2xl bg-white p-3 text-xs leading-5 text-gray-700">{recommendedLines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul></div><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p>{finding.observed.length ? <div className="space-y-3">{finding.observed.map((observation, observationIndex) => { const matches = rootMatches(finding.recommended, observation.value); return <div key={`${observation.policyId}:${observationIndex}`} className="rounded-2xl bg-white p-3 text-xs"><div className="flex flex-wrap items-center gap-2"><span className="font-medium text-gray-800">{observation.policyName}</span><span className={`inline-block rounded-full px-2.5 py-0.5 text-xs ${matches ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>{matches ? ui("frameworks.matchesRecommended") : ui("frameworks.differs")}</span></div><ul className="mt-2 space-y-1 leading-5 text-gray-700">{summarizeSetting(observation.value).map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul><p className="mt-2 text-gray-500">{targetingText(observation)}</p></div> })}</div> : <p className="rounded-2xl bg-white p-3 text-xs text-gray-700">{ui("frameworks.noMatchingRootSettingFound")}</p>}</div></div><details className="mt-3"><summary className="cursor-pointer text-xs font-medium text-gray-600">{ui("frameworks.rawGraphValues")}</summary><div className="mt-3 grid gap-3 xl:grid-cols-2"><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-white p-3 text-xs">{JSON.stringify(finding.recommended, null, 2)}</pre></div><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-white p-3 text-xs">{finding.observed.length ? JSON.stringify(finding.observed, null, 2) : ui("frameworks.noMatchingRootSettingFound")}</pre></div></div></details></details>
  </div>
}
