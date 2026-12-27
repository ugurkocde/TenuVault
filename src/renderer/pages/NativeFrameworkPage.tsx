import { UiText, uiKnown, uiLocale, uiText, useUiText } from "@desktop/lib/i18n"
import { elapsedText } from '../lib/duration'
import { assignmentStateText, assignmentTargetText, collectionErrorText, complianceText, controlTitleText, expectedText, observedText } from '../lib/compliance-text'
import { TenantPrompt } from "../components/TenantPrompt"
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Download, ExternalLink, FileJson, FileSpreadsheet, History, Info, LoaderCircle, X } from 'lucide-react'
import { cn } from '~/lib/utils'
import { useSelectedTenant } from '~/contexts/TenantContext'
import { frameworkFeature, type Framework } from '../../shared/frameworks/catalog'
import { FRAMEWORK_USAGE_NOTICE, capabilityComparison, comparisonCounts, compareNativeAssessments, type NativeAssessment } from '../../shared/compliance/native'
import { collectionReadGaps } from '../../shared/compliance/counted'
import { allows } from '../../shared/plans'
import type { AssessmentScope, CapabilityResult, CapabilityStatus, CompliancePlatform, FrameworkAssessment, TechnicalCheck } from '../../shared/compliance/types'
import { CAPABILITY_STATUS_LABELS, CHECK_RESULT_LABELS, COLLECTION_FAMILY_LABELS, COLLECTION_STATUS_LABELS, CONTROL_STATUS_LABELS, PLATFORM_LABELS } from '../../shared/compliance/presentation'
import { ComplianceScoringNotice } from '../components/ComplianceScoringNotice'
import { RunOverlay } from '../components/RunOverlay'
import { nativeRunHeading, nativeRunSteps } from '../../shared/compliance/native-run'
import { useConfirm } from "~/components/ConfirmDialog"
import { cancelFrameworkJob, startFrameworkJob, useFrameworkJob } from '../lib/framework-jobs'
import { startBackgroundTask, useBackgroundTasks } from '../lib/background-tasks'
import { useTenantPlan } from '../lib/license'
import { formatScore, freshData, loadDetail } from '../features/scores/api'
import { invalidateScores } from '../features/scores/invalidate'

const button = 'inline-flex h-10 items-center justify-center gap-2 rounded-full border border-gray-200 bg-white px-5 text-sm font-medium text-gray-800 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50'
const small = cn(button, 'h-8 px-3 text-xs')
const primary = cn(button, 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90')
const card = 'rounded-3xl bg-white p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)] lg:p-7'
const disclosure = cn(card, 'group [&[open]_.chevron]:rotate-180')
const summaryRow = 'flex cursor-pointer list-none items-center justify-between gap-4 [&::-webkit-details-marker]:hidden'

const platforms: CompliancePlatform[] = ['windows', 'macos', 'ios', 'android', 'tenant']
const platformLabels = PLATFORM_LABELS as Record<CompliancePlatform, string>
type ResultKey = keyof typeof CHECK_RESULT_LABELS
const labels = CHECK_RESULT_LABELS
type Tone = 'good' | 'warn' | 'bad' | 'neutral'
const resultTone: Record<ResultKey, Tone> = { matches: 'good', different: 'warn', missing: 'bad', unableToCheck: 'neutral', outsideScope: 'neutral' }
const toneText: Record<Tone, string> = { good: 'text-green-700', warn: 'text-amber-800', bad: 'text-red-700', neutral: 'text-gray-600' }
const tonePill: Record<Tone, string> = { good: 'bg-green-50 text-green-800', warn: 'bg-amber-50 text-amber-800', bad: 'bg-red-50 text-red-800', neutral: 'bg-gray-100 text-gray-700' }
const capabilityTone: Record<CapabilityStatus, Tone> = {
  enforced: 'good', requirementAssigned: 'good', configuredNotAssigned: 'warn', disabledByPolicy: 'warn', noEvidence: 'bad', assignmentUnknown: 'warn',
  conflictingEvidence: 'warn', partialConfiguration: 'warn', collectionIncomplete: 'warn', notApplicable: 'neutral',
}

async function request<T>(body: object): Promise<T> {
  const response = await fetch('/api/frameworks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const value = await response.json().catch(() => ({})) as T & { error?: string }
  if (!response.ok) throw new Error(value.error ?? uiText("frameworks.frameworkRequestFailedStatus", { status: response.status }))
  return value
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a'); link.href = url; link.download = name; link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function checkKey(check: TechnicalCheck): ResultKey {
  return check.assessmentStatus === 'checked' ? check.result ?? 'unableToCheck' : check.assessmentStatus
}
function elapsed(since: string, now: number) {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000))
  return elapsedText(seconds)
}
function coverageText({ framework, controls, summary }: FrameworkAssessment): string | undefined {
  const total = framework.totalRequirements
  if (framework.id === 'essential-eight') return uiText("frameworks.totalPublishedRequirementEntriesShowing", { total, mapped: controls.filter(row => row.capabilityIds.length || row.excludedCapabilityIds.length).length })
  if (total === undefined) return undefined
  return uiText("frameworks.mappedOfTotalPublishedRequirements", { mapped: summary.totalControls, total })
}
function runDetail(detail: string): string {
  const match = /^Reading (.+) \((\d+) of (\d+)\)(?:: (\d+) of (\d+) policies)?$/.exec(detail)
  if (!match) return uiKnown(detail)
  const family = Object.values(COLLECTION_FAMILY_LABELS).find(label => label.toLowerCase() === match[1])
  const translated = family && uiKnown(family)
  const values = { policyType: translated && translated !== family ? translated : match[1], index: match[2], total: match[3] }
  return match[5] ? uiText("frameworks.readingPolicyTypeIndexOfTotal", { ...values, read: match[4], policies: match[5] }) : uiText("frameworks.readingPolicyTypeIndexOf", values)
}
const dismissedJobs = new Set<string>()

export default function NativeFrameworkPage({ framework }: { framework: Framework }) {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const { selectedTenant } = useSelectedTenant()
  const credentials = selectedTenant?.credentials
  const [scope, setScope] = useState<AssessmentScope>({ platforms, essentialEightMaturityLevel: 1, defStanRiskLevel: 1 })
  const [history, setHistory] = useState<NativeAssessment[]>([])
  const [loaded, setLoaded] = useState(false)
  const [run, setRun] = useState<NativeAssessment | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [persistent, setPersistent] = useState(false)
  const [scoringChanged, setScoringChanged] = useState(false)
  const [currentRunIds, setCurrentRunIds] = useState<string[] | null>(null)
  const [provider, setProvider] = useState<{ edition: string; sourceContentLicense: string; contentMode: string; strategies: string[] } | null>(null)
  const [changes, setChanges] = useState<{ base: NativeAssessment; rows: ReturnType<typeof compareNativeAssessments> } | null>(null)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<'all' | ResultKey>('all')
  const [, setDismissed] = useState(0)
  const job = useFrameworkJob(credentials?.tenantId, framework.id)
  const running = job?.status === 'running'
  // The running comparison shows as a full-page overlay (RunOverlay), like a CIS assessment.
  // It stays up until the finished comparison's result is loaded, then the results are revealed.
  const sawRunningJob = useRef<string | null>(null)
  const sawForKey = useRef<string | undefined>(undefined)
  const [loadSettledJobId, setLoadSettledJobId] = useState<string | null>(null)
  const plan = useTenantPlan(credentials?.tenantId)
  const feature = frameworkFeature(framework.id)
  const locked = feature && (!plan || !allows(plan, feature))
  const [cancelError, setCancelError] = useState<{ jobId: string; message: string } | null>(null)
  const [revealedRunId, setRevealedRunId] = useState<string | null>(null)
  // Tracked during render, reset before record in the same pass, and finishing derived from
  // the completed job and the run on screen: state set in the completion effect would let
  // one render without the overlay through, remounting it and capturing focus a second time.
  const sawKey = `${credentials?.tenantId ?? ''}:${framework.id}`
  if (sawForKey.current !== sawKey) {
    sawForKey.current = sawKey
    sawRunningJob.current = null
  }
  if (running && job) sawRunningJob.current = job.jobId
  const finishing = !!job && job.status === 'completed' && sawRunningJob.current === job.jobId && !!job.runId && run?.runId !== job.runId && loadSettledJobId !== job.jobId
  const showOverlay = !!job && (running || finishing)
  const shownRun = useRef<string | undefined>(undefined)
  const body = { tenantId: credentials?.tenantId, appId: credentials?.appId, frameworkId: framework.id }
  // The main process builds every export from the saved run, redacted, without reading the tenant again.
  // Building runs as a background task, so a slow export finishes and downloads even after
  // navigating away; the activity panel shows it meanwhile.
  const exportKey = (format: 'pdf' | 'csv' | 'json', runId: string) => `export:${framework.id}:${runId}:${format}`
  const exportRun = (format: 'pdf' | 'csv' | 'json', runId: string) => {
    const requestBody = { ...body, tenantName: selectedTenant?.name, action: `native-${format}`, runId }
    if (locked) return
    startBackgroundTask(exportKey(format, runId), { title: () => ui("frameworks.frameworkFormatExport", { framework: framework.name, format: format.toUpperCase() }), detail: () => ui("frameworks.buildingTheFormatExport", { format: format.toUpperCase() }), href: `/portal/frameworks/${framework.id}`, tenantId: credentials?.tenantId }, async () => {
      const response = await fetch('/api/frameworks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody) })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? ui("frameworks.exportFailed"))
      download(await response.blob(), `${framework.id}-${runId}.${format}`)
      return () => ui("frameworks.frameworkFormatExportDownloaded", { framework: framework.name, format: format.toUpperCase() })
    })
  }
  const backgroundTasks = useBackgroundTasks()
  const exportingFormat = (format: 'pdf' | 'csv' | 'json', runId: string) =>
    backgroundTasks.some(task => task.id === exportKey(format, runId) && task.status === 'running')

  useEffect(() => {
    let active = true
    void request<{ rights: NonNullable<typeof provider> }>({ action: 'native-info', frameworkId: framework.id }).then(value => { if (active) setProvider(value.rights) }).catch(() => {})
    return () => { active = false }
  }, [framework.id])

  async function loadHistory(select?: string) {
    const value = await request<{ history: NativeAssessment[]; persistent: boolean; notice?: string; scoringChanged?: boolean; currentRunIds?: string[] }>({ ...body, action: 'native-history' })
    setScoringChanged(value.scoringChanged === true)
    setCurrentRunIds(Array.isArray(value.currentRunIds) ? value.currentRunIds : null)
    setHistory(value.history); setPersistent(value.persistent); setLoaded(true)
    if (value.notice) setError(uiKnown(value.notice))
    setRun(current => value.history.find(item => item.runId === (select ?? current?.runId)) ?? value.history[0] ?? null)
    if (!select && value.history[0]) applyScopeOf(value.history[0])
  }
  // The scope controls follow the comparison on screen, so Compare again repeats it.
  function applyScopeOf(item: NativeAssessment) {
    const saved = item.assessment.scope
    if (saved.platforms?.length) setScope({ platforms: [...saved.platforms], essentialEightMaturityLevel: saved.essentialEightMaturityLevel ?? 1, defStanRiskLevel: saved.defStanRiskLevel ?? 1 })
  }
  useEffect(() => {
    if (!credentials?.tenantId) return
    setLoadSettledJobId(null)
    setRevealedRunId(null)
    shownRun.current = job?.runId
    void loadHistory().catch(e => setError(e instanceof Error ? uiKnown(e.message) : ui("frameworks.historyUnavailable")))
  }, [credentials?.tenantId, framework.id])

  // A comparison that finishes while this page is open (or while the admin was elsewhere) shows its result.
  // One this page saw running keeps the overlay up until its result is loaded, then reveals it.
  useEffect(() => {
    if (job?.status !== 'completed' || !job.runId || shownRun.current === job.runId) return
    shownRun.current = job.runId
    setChanges(null)
    const wasRunning = sawRunningJob.current === job.jobId
    void loadHistory(job.runId)
      .then(() => { if (wasRunning) setRevealedRunId(job.runId!) })
      .catch(e => setError(e instanceof Error ? uiKnown(e.message) : ui("frameworks.historyUnavailable")))
      .finally(() => setLoadSettledJobId(job.jobId))
  }, [job?.status, job?.runId])

  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!showOverlay) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [showOverlay])

  async function perform(label: string, work: () => Promise<void>) {
    setBusy(label); setError('')
    try { await work() } catch (e) { setError(e instanceof Error ? uiKnown(e.message) : ui("common.theRequestFailed")) } finally { setBusy('') }
  }
  const start = () => void perform('Starting comparison', async () => { // i18n-ignore: compared busy key, not shown
    if (!credentials || locked) return
    setRevealedRunId(null)
    const started = await startFrameworkJob({ tenantId: credentials.tenantId, appId: credentials.appId, frameworkId: framework.id, scope })
    dismissedJobs.add(job?.jobId ?? '')
    shownRun.current = started.runId
  })
  // A failed cancel is reported in the overlay, where the admin pressed it, not under it.
  const cancel = () => {
    if (!job) return
    const target = job
    setCancelError(null)
    void perform('Cancelling', async () => {
      try { await cancelFrameworkJob(target, credentials?.appId) }
      catch (e) { setCancelError({ jobId: target.jobId, message: e instanceof Error ? uiKnown(e.message) : ui("frameworks.theComparisonCouldNotBe") }) }
    })
  }
  const togglePlatform = (platform: CompliancePlatform) => setScope(s => ({ ...s, platforms: s.platforms?.includes(platform) ? s.platforms.filter(x => x !== platform) : [...(s.platforms ?? []), platform] }))

  const result = run?.assessment.frameworks[0]
  const counts = run ? comparisonCounts(run) : null
  // The baseline score of the comparison on screen, read from /api/scores like the Governance card, on plans that include scores.
  const client = useQueryClient()
  const scoring = plan !== null && allows(plan, 'baselineScores')
  const score = useQuery({ queryKey: ['scores-detail', credentials?.tenantId, framework.id, run?.runId], queryFn: () => loadDetail(selectedTenant!, framework.id, run!.runId), enabled: scoring && !!run && !!selectedTenant, retry: false })
  const scoreData = freshData(score)
  const readGaps = run ? collectionReadGaps(run.assessment.collectionCoverage) : []
  const olderRules = (item: NativeAssessment) => currentRunIds !== null && !currentRunIds.includes(item.runId)
  const term = query.trim().toLowerCase()
  const matches = run?.assessment.capabilities.filter(cap =>
    (!term || `${cap.capability.name} ${cap.capability.id} ${cap.checks.map(c => `${c.settingId} ${c.policyName ?? ''}`).join(' ')}`.toLowerCase().includes(term)) &&
    (status === 'all' || capabilityComparison(cap) === status)) ?? []
  const failedJob = job && (job.status === 'failed' || job.status === 'cancelled') && !dismissedJobs.has(job.jobId) ? job : null
  const disabledReason = !credentials ? ui("frameworks.selectASignedInTenant") : locked ? ui("frameworks.regulatoryPlan") : !scope.platforms?.length ? ui("frameworks.selectAtLeastOnePlatform") : ''

  return <div className="mx-auto max-w-6xl p-6 lg:p-8">
    {confirmDialog}
    {showOverlay && job && <RunOverlay
      ariaLabel={ui("frameworks.comparisonInProgress")}
      title={uiKnown(nativeRunHeading(job.step, finishing))}
      subtitle={run ? ui("frameworks.yourPreviousResultsAreKept") : ui("frameworks.tenuvaultOnlyReadsFromYour")}
      percent={finishing ? 100 : job.percent}
      progressLabel={ui("frameworks.comparisonProgress")}
      detail={finishing ? ui("common.loadingTheResult") : runDetail(job.detail)}
      subDetail={ui("frameworks.durationElapsed", { duration: elapsed(job.startedAt, now) })}
      steps={nativeRunSteps(job.step, finishing).map(step => ({ ...step, label: uiKnown(step.label) }))}
      focusFallbackSelector="#native-summary"
      error={cancelError?.jobId === job.jobId ? cancelError.message : ''}
      actions={running ? <button type="button" className={button} disabled={!!busy} onClick={cancel}>{ui("frameworks.cancelComparison")}</button> : undefined}
    />}
    {/* The page under a running comparison is inert, so covered controls leave the tab order. */}
    <div inert={showOverlay} className="space-y-5">
    <nav aria-label={ui("frameworks.breadcrumb")} className="text-sm text-gray-500"><Link className="text-blue-700 hover:underline" to="/portal/frameworks">{ui("common.frameworks")}</Link><span className="mx-2" aria-hidden="true">/</span><span aria-current="page">{framework.name}</span></nav>
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 max-w-3xl">
        <p className="text-xs font-medium text-gray-500">{feature ? ui("frameworks.regulatoryPlan") : ui("frameworks.publisherIndependentMappingCommunity", { publisher: framework.publisher })}</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-gray-950">{framework.name}</h1>
        <p className="mt-2 text-gray-600">{uiKnown(framework.description)}</p>
      </div>
      <a href={framework.source} target="_blank" rel="noreferrer" className={button}>{ui("frameworks.publisherReference")} <ExternalLink className="size-4" aria-hidden="true" /></a>
    </header>

    {locked && !run && <p className="rounded-2xl bg-blue-50 p-4 text-sm text-blue-900">{ui("frameworks.regulatoryExample")}</p>}
    <details className={cn(disclosure, 'bg-blue-50/60 py-4 lg:py-4')}>
      <summary className={summaryRow}>
        <span className="flex items-center gap-3 text-sm"><Info className="size-4 shrink-0 text-blue-700" aria-hidden="true" /><span><strong className="font-medium text-gray-900">{ui("frameworks.aboutThisComparison")}</strong><span className="text-gray-600"> {ui("frameworks.whatIsComparedContentSourcesAnd")}</span></span></span>
        <ChevronDown className="chevron size-4 shrink-0 text-gray-500 transition-transform" aria-hidden="true" />
      </summary>
      <div className="mt-4 space-y-2 border-t border-blue-100 pt-4 text-sm leading-6 text-gray-700">
        <p>{uiKnown(FRAMEWORK_USAGE_NOTICE)}</p>
        {framework.licenseNotice && <p>{uiKnown(framework.licenseNotice)}</p>}
        {provider && <p>{provider.contentMode === 'independent-reference' ? ui("frameworks.editionEditionContentOriginalDescriptions", { edition: provider.edition }) : ui("frameworks.editionEditionContentAttributedOpen", { edition: provider.edition })} {uiKnown(provider.sourceContentLicense)}.</p>}
        {!!provider?.strategies.length && <p>{ui("frameworks.strategiesStrategiesOnlyStrategiesWith", { strategies: provider.strategies.join(', ') })}</p>}
        <p>{ui("frameworks.selectedIntuneConfigurationAndOptional")}</p>
      </div>
    </details>

    <ComplianceScoringNotice key={credentials?.tenantId} changed={scoringChanged} />

    {error && <p role="alert" className="flex items-start justify-between gap-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800"><span>{error}</span><button type="button" aria-label={ui("frameworks.dismissError")} onClick={() => setError('')} className="-mr-1 -mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full"><X className="size-4" aria-hidden="true" /></button></p>}

    <section className={card} aria-labelledby="native-scope">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="native-scope" className="text-xl font-medium tracking-tight">{ui("frameworks.compareYourTenant")}</h2>
          {selectedTenant ? <p className="mt-1 text-sm text-gray-600"><UiText id="frameworks.readOnlyComparisonOfSelected" values={{ selectedTenantName: selectedTenant.name }} components={{ strong: <strong className="font-medium text-gray-800" /> }} /></p> : <TenantPrompt description={ui("frameworks.compareTenantSettingsAgainstThe")} />}
        </div>
        {running
          ? <button type="button" className={button} disabled={!!busy} onClick={cancel}>{ui("frameworks.cancelComparison")}</button>
          : <button type="button" className={primary} disabled={!!busy || !!disabledReason} title={disabledReason || undefined} onClick={start}>{busy === 'Starting comparison' && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}{run ? ui("common.compareAgain") : ui("frameworks.compareSettings")}</button>}
      </div>
      <fieldset disabled={running || !!busy} className="mt-5">
        <legend className="mb-2 text-sm font-medium text-gray-800">{ui("frameworks.platformsInScope")}</legend>
        <div className="flex flex-wrap gap-2">{platforms.map(p => {
          const on = scope.platforms?.includes(p) ?? false
          return <button type="button" key={p} aria-pressed={on} onClick={() => togglePlatform(p)} className={cn('inline-flex h-9 items-center gap-1.5 rounded-full border px-4 text-sm transition-colors disabled:opacity-50', on ? 'border-gray-800 bg-white font-medium text-gray-900' : 'border-gray-200 text-gray-500 hover:bg-gray-50')}>{on && <Check className="size-3.5" aria-hidden="true" />}{uiKnown(platformLabels[p])}</button>
        })}</div>
      </fieldset>
      {(framework.nativeId === 'essential-eight' || framework.nativeId === 'def-stan-05-138-i4') && <div className="mt-4 flex flex-wrap gap-5 text-sm">
        {framework.nativeId === 'essential-eight' && <label className="flex items-center gap-3 font-medium text-gray-800">{ui("frameworks.targetMaturityLevel")}<select className="h-9 rounded-full border border-gray-200 bg-white px-3 font-normal" disabled={running || !!busy} value={scope.essentialEightMaturityLevel} onChange={e => setScope(s => ({ ...s, essentialEightMaturityLevel: Number(e.target.value) as 1 | 2 | 3 }))}>{[1, 2, 3].map(level => <option key={level} value={level}>{ui("frameworks.maturityLevelLevel", { level })}</option>)}</select></label>}
        {framework.nativeId === 'def-stan-05-138-i4' && <label className="flex items-center gap-3 font-medium text-gray-800">{ui("frameworks.targetCyberRiskLevel")}<select className="h-9 rounded-full border border-gray-200 bg-white px-3 font-normal" disabled={running || !!busy} value={scope.defStanRiskLevel} onChange={e => setScope(s => ({ ...s, defStanRiskLevel: Number(e.target.value) as 0 | 1 | 2 | 3 }))}>{[0, 1, 2, 3].map(level => <option key={level} value={level}>{ui("frameworks.riskLevelLevel", { level })}</option>)}</select></label>}
      </div>}
      {credentials && disabledReason && !running && <p className="mt-4 text-sm text-gray-500">{disabledReason}</p>}
      {failedJob && !running && <div role="alert" className={cn('mt-5 flex items-start justify-between gap-3 rounded-2xl px-4 py-3 text-sm', failedJob.status === 'failed' ? 'bg-red-50 text-red-800' : 'bg-gray-50 text-gray-700')}>
        <span>{failedJob.status === 'failed' ? `${ui("frameworks.theLastComparisonFailed")} ${uiKnown(failedJob.error) ?? ''}` : ui("frameworks.theLastComparisonWasCancelled")}</span>
        <button type="button" aria-label={ui("common.dismiss")} onClick={() => { dismissedJobs.add(failedJob.jobId); setDismissed(n => n + 1) }} className="-mr-1 -mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full"><X className="size-4" aria-hidden="true" /></button>
      </div>}
    </section>

    {credentials && !loaded && !error && <p role="status" className="flex items-center gap-2 px-2 text-sm text-gray-500"><LoaderCircle className="size-4 animate-spin" aria-hidden="true" />{ui("frameworks.loadingSavedComparisons")}</p>}
    {credentials && loaded && !run && !running && <section className={cn(card, 'py-10 text-center')}>
      <p className="font-medium text-gray-900">{ui("common.noComparisonYet")}</p>
      <p className="mx-auto mt-2 max-w-md text-sm text-gray-600">{ui("frameworks.chooseThePlatformsInScope")}</p>
    </section>}

    {run && result && counts && <>
      <section className={cn(card, run.runId === revealedRunId && 'run-results-reveal')} aria-labelledby="native-summary">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 id="native-summary" tabIndex={-1} className="text-xl font-medium tracking-tight outline-none">{ui("common.results")}</h2>
            <p className="mt-1 text-sm text-gray-600">{new Date(run.assessment.generatedAt).toLocaleString(uiLocale())} · {result.framework.version} · {ui("frameworks.mappingVersion", { version: run.assessment.provenance.rulesetVersion })} · {(run.assessment.scope.platforms ?? platforms).map(p => uiKnown(platformLabels[p])).join(', ')}{framework.nativeId === 'essential-eight' && ` · ${ui("frameworks.maturityLevelLevel", { level: run.assessment.scope.essentialEightMaturityLevel ?? 1 })}`}{framework.nativeId === 'def-stan-05-138-i4' && ` · ${ui("frameworks.riskLevelLevel", { level: run.assessment.scope.defStanRiskLevel ?? 1 })}`}{history[0]?.runId !== run.runId && <span className="ml-2 inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 align-middle text-xs leading-4 text-amber-800">{ui("frameworks.savedComparison")}</span>}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {([['pdf', ui("common.pdfReport"), Download], ['csv', 'CSV', FileSpreadsheet], ['json', 'JSON', FileJson]] as const).map(([format, label, Icon]) =>
              <button type="button" key={format} className={button} disabled={!!locked || exportingFormat(format, run.runId)} onClick={() => exportRun(format, run.runId)}>
                {exportingFormat(format, run.runId) ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Icon className="size-4" aria-hidden="true" />}{label}
              </button>)}
          </div>
        </div>
        <div className="mt-5 grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-3" role="group" aria-label={ui("frameworks.filterEvidenceByResult")}>
          {(Object.keys(labels) as ResultKey[]).map(key => <button type="button" key={key} aria-pressed={status === key} disabled={!counts[key] && status !== key} onClick={() => setStatus(status === key ? 'all' : key)}
            className={cn('rounded-2xl border p-4 text-left transition-colors disabled:cursor-default', status === key ? 'border-gray-800 bg-white' : 'border-transparent bg-gray-50 hover:border-gray-200 disabled:border-transparent')}>
            <span className={cn('block text-2xl font-semibold tabular-nums', counts[key] ? toneText[resultTone[key]] : 'text-gray-400')}>{counts[key]}</span>
            <span className="mt-1 block text-sm text-gray-600">{uiKnown(labels[key])}</span>
          </button>)}
        </div>
        {scoring && <p className="mt-5 flex flex-wrap items-center gap-2 text-sm text-gray-800">
          <span>{ui("frameworks.baselineScore")}{" "}<strong className="font-medium tabular-nums">{scoreData ? formatScore(scoreData.detail.score) : score.error ? (score.error instanceof Error ? uiKnown(score.error.message) : ui("frameworks.notAvailable")) : ui("common.loading")}</strong></span>
          {!scoreData && score.error && <button type="button" className="text-blue-700 hover:underline disabled:cursor-not-allowed disabled:opacity-50" disabled={score.isFetching} onClick={() => void score.refetch()}>{ui("common.retry")}</button>}
          {readGaps.length > 0 && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-800">{ui("common.partialCollection")}</span>}
          <Link className="text-blue-700 hover:underline" to="/portal/governance/scores">{ui("frameworks.howTheScoreIsCounted")}</Link>
        </p>}
        <p className="mt-5 text-sm leading-6 text-gray-600">{coverageText(result) ?? ui("frameworks.controlsCountSelectedTechnicalReferences", { controlsCount: result.controls.length })} {complianceText(result.framework.note)}</p>
        <p className="mt-2 text-xs text-gray-500">{feature ? ui("frameworks.regulatoryCounts") : ui("frameworks.countsCoverCapabilitiesOnceUsing")}</p>
      </section>


      <section className={card} aria-labelledby="native-checks">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="native-checks" className="text-xl font-medium tracking-tight">{ui("frameworks.settingBySettingEvidence")}</h2>
          <span className="text-sm text-gray-500">{ui("frameworks.matchesCountOfCapabilitiesCount", { matchesCount: matches.length, capabilitiesCount: run.assessment.capabilities.length })}</span>
        </div>
        <div className="my-4 flex flex-wrap gap-3">
          <input aria-label={ui("frameworks.searchNativeSettingsAndPolicies")} placeholder={ui("frameworks.searchSettingPolicyOrCapability")} value={query} onChange={e => setQuery(e.target.value)} className="h-10 min-w-56 flex-1 rounded-full border border-gray-200 bg-white px-4 text-sm" />
          <select aria-label={ui("frameworks.filterComparisonStatus")} value={status} onChange={e => setStatus(e.target.value as typeof status)} className="h-10 rounded-full border border-gray-200 bg-white px-3 text-sm"><option value="all">{ui("frameworks.allResults")}</option>{(Object.keys(labels) as ResultKey[]).map(key => <option key={key} value={key}>{uiKnown(labels[key])}</option>)}</select>
        </div>
        <div className="divide-y divide-gray-100">{matches.map(cap => <CapabilityEvidence key={`${cap.capability.id}:${status}:${!!term}`} result={cap} open={status !== 'all' || !!term} />)}</div>
        {(status === 'unableToCheck' || status === 'outsideScope') && result.controls.filter(c => c.unavailableCheck && (c.unavailableCheck.assessmentStatus === 'outsideScope') === (status === 'outsideScope')).map(c => <div key={c.control.id} className="mt-3 rounded-2xl bg-gray-50 p-4 text-sm"><p className="font-medium text-gray-900">{c.control.id} · {controlTitleText(c.control.title)}</p><p className="mt-1 text-gray-600">{(c.unassessedAspects.map(complianceText).join(' ') || complianceText(c.unavailableCheck?.reason)) ?? ui("frameworks.noSupportedDetector")}</p></div>)}
        {!matches.length && !(status === 'unableToCheck' || status === 'outsideScope') && <p role="status" className="p-4 text-sm text-gray-500">{ui("frameworks.noChecksMatchThisFilter")}</p>}
      </section>

      <Disclosure title={ui("frameworks.collectionCoverageAndLimitations")} hint={readGaps.length ? ui("frameworks.partialCollectionCountPolicyTypes", { count: readGaps.length }) : ui("frameworks.allPolicyTypesThisComparison")}>
        {run.assessment.collectionCoverage.map(f => <div key={f.family} className="border-t pt-3 text-sm"><strong className="font-medium">{uiKnown(COLLECTION_FAMILY_LABELS[f.family] ?? f.family)}: {uiKnown(COLLECTION_STATUS_LABELS[f.status] ?? f.status)}</strong><p className="text-gray-600">{ui("frameworks.collectedPoliciesPoliciesCollectedRecognized", { collectedPolicies: f.collectedPolicies, recognizedPolicies: f.recognizedPolicies, unsupportedPolicies: f.unsupportedPolicies })}</p>{f.status === 'notCollected' && !f.errors.length && <p className="mt-1 text-gray-600">{ui("frameworks.notReadForThisComparison")}</p>}{f.errors.map((e, i) => <p className="mt-1 text-amber-800" key={i}>{collectionErrorText(e)}</p>)}</div>)}
      </Disclosure>
      <Disclosure title={ui("frameworks.frameworkReferences")} hint={ui("frameworks.countReferences", { count: result.controls.length })}>
        {result.controls.map(c => <div key={c.control.id} className="border-t pt-3 text-sm"><strong className="font-medium">{c.control.id} · {controlTitleText(c.control.title)}</strong><p className="mt-1">{uiKnown(CONTROL_STATUS_LABELS[c.status])}</p><p className="mt-1 text-gray-600">{complianceText(c.control.summary)}</p>{c.unavailableCheck && <p className="mt-1 text-amber-800">{complianceText(c.unavailableCheck.reason)}</p>}{c.unassessedAspects.map((a, i) => <p key={i} className="mt-1 text-gray-600">{complianceText(a)}</p>)}</div>)}
      </Disclosure>
      <Disclosure title={ui("frameworks.snapshotAndRulesetProvenance")} hint={ui("frameworks.hashesAndSourceCommit")}>
        <dl className="grid gap-x-4 gap-y-1 break-all text-xs sm:grid-cols-[200px_1fr]"><dt className="text-gray-500">{ui("frameworks.snapshotSha256")}</dt><dd className="font-mono">{run.snapshotSha256}</dd><dt className="text-gray-500">{ui("frameworks.rulesetSha256")}</dt><dd className="font-mono">{run.rulesetSha256}</dd><dt className="text-gray-500">{ui("frameworks.intunedocumentationSourceCommit")}</dt><dd className="font-mono">{run.sourceCommit}</dd></dl>
        <p className="mt-3 text-sm text-gray-600">{ui("frameworks.hashesIdentifyTheInputAnd")}</p>
      </Disclosure>
    </>}

    {!!history.length && <section className={card} aria-labelledby="native-history">
      <div className="flex items-center gap-3"><History className="size-5 text-gray-500" aria-hidden="true" /><h2 id="native-history" className="text-xl font-medium tracking-tight">{ui("frameworks.comparisonHistory")}</h2></div>
      <p className="mt-1 text-sm text-gray-600">{persistent ? ui("frameworks.storedInProtectedLocalStorage") : ui("frameworks.sessionHistoryOnlyProtectedStorage")}{" "}{ui("frameworks.upTo20ComparisonsAre")}</p>
      <ul className="mt-4 divide-y divide-gray-100">{history.map(item => {
        const viewing = run?.runId === item.runId
        const itemCounts = comparisonCounts(item)
        const when = new Date(item.assessment.generatedAt).toLocaleString(uiLocale())
        return <li key={item.runId} aria-current={viewing || undefined} className="flex flex-wrap items-center gap-3 py-3 text-sm">
          <span className="min-w-0 flex-1"><span className="font-medium text-gray-900">{when}</span>{viewing && <span className="ml-2 rounded-full bg-secondary px-2 py-0.5 text-xs text-foreground">{ui("frameworks.viewing")}</span>}{olderRules(item) && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-800" title={ui("frameworks.anAppUpdateChangedThe")}>{ui("frameworks.scoredUnderOlderRules")}</span>}<span className="block text-xs text-gray-500">{ui("frameworks.countMatches", { count: itemCounts.matches })} · {ui("common.countDifferent", { count: itemCounts.different })} · {ui("common.countMissing", { count: itemCounts.missing })} · {(item.assessment.scope.platforms ?? []).map(p => uiKnown(platformLabels[p])).join(', ')}</span></span>
          {!viewing && <button type="button" className={small} disabled={!!busy || running} aria-label={ui("frameworks.viewComparisonFromWhen", { when })} onClick={() => { setRun(item); applyScopeOf(item); setChanges(null); window.scrollTo({ top: 0, behavior: 'smooth' }) }}>{ui("common.view")}</button>}
          {run && !viewing && <button type="button" className={small} disabled={!!busy} aria-label={ui("frameworks.showChangesSinceWhen", { when })} onClick={() => { setError(''); try { setChanges({ base: item, rows: compareNativeAssessments(item, run) }); requestAnimationFrame(() => document.getElementById('native-changes')?.scrollIntoView({ behavior: 'smooth', block: 'start' })) } catch (e) { setChanges(null); setError(e instanceof Error ? uiKnown(e.message) : ui("frameworks.cannotCompareTheseRuns")); window.scrollTo({ top: 0, behavior: 'smooth' }) } }}>{ui("frameworks.showChangesSince")}</button>}
          <button type="button" className={cn(small, 'text-red-700')} disabled={!!busy} aria-label={ui("frameworks.deleteComparisonFromWhen", { when })} onClick={async () => { if (await confirm({ title: ui("frameworks.deleteComparison"), description: ui("frameworks.deleteTheComparisonFromWhen", { when }), confirmLabel: ui("common.delete"), destructive: true })) void perform('Deleting comparison' /* i18n-ignore: busy key, not shown */, async () => { await request({ ...body, action: 'native-delete', runId: item.runId }); invalidateScores(client); const rest = history.filter(x => x.runId !== item.runId); setHistory(rest); if (run?.runId === item.runId) setRun(rest[0] ?? null); if (changes?.base.runId === item.runId || run?.runId === item.runId) setChanges(null) }) }}>{ui("common.delete")}</button>
        </li>
      })}</ul>
    </section>}
    {run && changes && <section className={card} aria-labelledby="native-changes">
        <div className="flex items-start justify-between gap-3"><div><h2 id="native-changes" className="text-xl font-medium tracking-tight">{ui("frameworks.countChangedSettingObservations", { count: changes.rows.length })}</h2><p className="mt-1 text-sm text-gray-600">{ui("frameworks.fromFromToToSame", { from: new Date(changes.base.assessment.generatedAt).toLocaleString(uiLocale()), to: new Date(run.assessment.generatedAt).toLocaleString(uiLocale()) })}</p></div><button type="button" className={small} onClick={() => setChanges(null)}>{ui("common.close")}</button></div>
        {changes.rows.map(c => <ChangeRow key={c.setting} change={c} run={run} />)}
      </section>}
    </div>
  </div>
}

/** One changed observation: which capability, setting and policy, and its result before and after. */
function ChangeRow({ change, run }: { change: ReturnType<typeof compareNativeAssessments>[number]; run: NativeAssessment }) {
  const ui = useUiText()
  const [capabilityId = '', ...rest] = change.setting.split(':')
  const policyId = rest.pop() ?? ''
  const settingId = rest.join(':')
  const capability = run.assessment.capabilities.find(c => c.capability.id === capabilityId)
  const policyName = capability?.checks.find(c => c.policyId === policyId)?.policyName
  const describe = (value: string) => {
    if (value === 'Not observed') return [ui("frameworks.notObserved")]
    try {
      return (JSON.parse(value) as string[]).map(item => {
        const o = JSON.parse(item) as { status: string; result?: ResultKey; observed?: string | null }
        const key = (o.status === 'checked' ? o.result ?? 'unableToCheck' : o.status) as ResultKey
        return `${uiKnown(labels[key] ?? key)}${o.observed == null ? '' : `: ${observedText(o.observed)}`}`
      })
    } catch { return [value] }
  }
  return <details className="mt-3 border-t pt-3 text-sm">
    <summary className="cursor-pointer"><span className="font-medium text-gray-900">{uiKnown(capability?.capability.name) ?? capabilityId}</span>{policyName && <span className="text-gray-500"> · {policyName}</span>}<span className="mt-1 block break-all font-mono text-xs text-gray-500">{settingId}</span></summary>
    <dl className="mt-3 grid gap-2 rounded-xl bg-gray-50 p-3 text-sm sm:grid-cols-[90px_1fr]"><dt className="text-gray-500">{ui("common.before")}</dt><dd className="break-all">{describe(change.previous).join('; ')}</dd><dt className="text-gray-500">{ui("common.after")}</dt><dd className="break-all">{describe(change.current).join('; ')}</dd></dl>
  </details>
}

function Disclosure({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return <details className={disclosure}>
    <summary className={summaryRow}><span className="text-lg font-medium tracking-tight">{title}<span className="ml-3 text-sm font-normal text-gray-500">{hint}</span></span><ChevronDown className="chevron size-4 shrink-0 text-gray-500 transition-transform" aria-hidden="true" /></summary>
    <div className="mt-4 space-y-3">{children}</div>
  </details>
}

function CapabilityEvidence({ result, open }: { result: CapabilityResult; open: boolean }) {
  const ui = useUiText()
  const checks = result.checks
  const tone = capabilityTone[result.status]
  return <details className="group py-3" open={open || undefined}>
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-2 py-1.5 text-sm hover:bg-gray-50 [&::-webkit-details-marker]:hidden">
      <span className="min-w-0 font-medium text-gray-900">{uiKnown(result.capability.name)}</span>
      <span className="flex shrink-0 items-center gap-2"><span className={cn('rounded-full px-2.5 py-0.5 text-xs', tonePill[tone])}>{uiKnown(CAPABILITY_STATUS_LABELS[result.status])}</span><ChevronDown className="size-4 text-gray-500 transition-transform group-open:rotate-180" aria-hidden="true" /></span>
    </summary>
    <div className="px-2">
      <p className="my-3 text-sm text-gray-600">{uiKnown(result.capability.description)}</p>
      <div className="space-y-3">{checks.map((check, i) => {
        const key = checkKey(check)
        return <div key={i} className="rounded-2xl bg-gray-50 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2"><span className={cn('rounded-full px-2.5 py-0.5 text-xs font-medium', tonePill[resultTone[key]])}>{uiKnown(labels[key])}</span>{check.policyName && <span className="text-xs text-gray-500">{check.policyName}</span>}</div>
          <p className="mt-2 break-all font-mono text-xs text-gray-700">{check.settingId}</p>
          <dl className="mt-3 grid gap-2 sm:grid-cols-[110px_1fr]"><dt className="text-gray-500">{ui("frameworks.expected")}</dt><dd className="break-all">{expectedText(check.expectedValue)}</dd><dt className="text-gray-500">{ui("frameworks.observed")}</dt><dd className="break-all">{check.actualValue == null ? ui("common.notAvailable") : observedText(check.actualValue)}</dd>{check.policyId && <><dt className="text-gray-500">{ui("common.sourcePolicy")}</dt><dd className="break-all">{check.policyName} <span className="text-gray-500">({check.policyId})</span></dd></>}</dl>
          {check.reason && <p className="mt-3 text-amber-800">{complianceText(check.reason)}</p>}
          {check.assignment && <details className="mt-3"><summary className="cursor-pointer text-gray-700">{ui("frameworks.assignmentState", { state: assignmentStateText(check.assignment.state) })}</summary><p className="mt-2 break-all">{ui("frameworks.targets")}{" "}{check.assignment.targets.map(assignmentTargetText).join('; ') || ui("common.none")}<br />{ui("frameworks.exclusions")}{" "}{check.assignment.exclusions.map(assignmentTargetText).join('; ') || ui("common.none")}<br />{ui("frameworks.filtersFilters", { filters: JSON.stringify(check.assignment.filters) })}</p><p className="mt-2 text-gray-600">{ui("frameworks.groupMembershipFilterEvaluationAnd")}</p></details>}
        </div>
      })}</div>
      {result.limitations.map((l, i) => <p className="mt-3 text-sm text-gray-600" key={i}>{complianceText(l)}</p>)}
    </div>
  </details>
}
