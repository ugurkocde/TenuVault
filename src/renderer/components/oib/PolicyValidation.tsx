import { type UiKey, UiText, uiEnglish, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { SettingName, SettingValue } from "~/components/settings/setting-display"
import type { SettingNames } from "../../../shared/intune/drift"
import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { ChevronDown, ChevronRight, Download, FileText, History, LoaderCircle, RotateCcw, ShieldCheck, Trash2 } from "lucide-react"
import { cn } from "~/lib/utils"
import { queryClient } from "~/lib/query-client"
import { invalidateScores } from "../../features/scores/invalidate"
import { VALIDATED_FOLDERS } from "../../../shared/oib/compare"
import { deployedConflictPairs } from "../../../shared/oib/conflicts"
import { formatReportDate } from "../../../shared/compliance/presentation"
import { policyTypeName } from "../../../shared/oib/licensing"
import { validationDeviations, validationJson } from "../../../shared/oib/validation-export"
import { localizedUtcDate, toCsv, type ReportPayload, type StatusTone } from "../../../shared/oib/report"
import { isFullValidation, OIB_PLATFORMS, type OibCatalog, type OibPlatform, type PolicyValidation as Validation, type SettingDiff, type ValidationRun } from "../../../shared/oib/types"
import { NO_VALIDATION_FILTER, validationFilterView, type ValidationFilter, type ValidationFilterItem, type ValidationResultFilter } from "../../../shared/oib/validation-filter"
import { FilterChips, FilterSelect, SearchInput } from "../FilterControls"
import { settingsHref } from "../../lib/settings-section"
import type { Plan } from "../../../shared/plans"
import { GatedButton } from "../PlanGate"
import { RunsList } from "./DeployPanel"
import { joinRows, MatchNotes, StatusBadge } from "./ExistingDeployment"
import { button, card, errorText, GUID, oibRequest, PlatformPicker, platformsLabel, primary, StatCard, useOibTenant, versionsLabel, type OibTenant, type Selections } from "./common"
import { batchFor } from "./deploy-sequence"
import { ActionBar, FlowShell } from "./FlowShell"
import { clearJob, jobProgress, startJob, useJobFinished, useOibJob } from "./jobs"
import { LoadProgress, usePlatformLoader } from "./LoadProgress"
import { Notice, savePdf, saveText, useSaveNotice } from "./notices"
import { ReviewDeploy, type DeployOutcome } from "./ReviewDeploy"
import { ChangeVersions } from "./Versions"
import { AcceptanceDialog } from "./AcceptanceDialog"
import { ConflictNotice } from "./ConflictNotice"

type Row = ReturnType<typeof joinRows>[number]
/** nameUnread: tenantPolicyName is the note that the policy could not be read, not a name. */
type Shown = Validation & { platform: OibPlatform; nameUnread?: boolean }
type Step = "platforms" | "results" | "fix" | "saved"
/** What a Validate all job keeps, so its results can be shown again after leaving the page. */
interface ValidateAll { platforms: OibPlatform[]; runs: ValidationRun[] }

const key = (platform: OibPlatform, source: string) => `${platform}\n${source}`
const STATUS: Record<Validation["status"], { label: UiKey; inSentence: UiKey; tone: string }> = {
  compliant: { label: uiSource("oib.matchesTheBaseline"), inSentence: uiSource("oib.matchesTheBaselineInline"), tone: "bg-green-100 text-green-800" },
  accepted: { label: uiSource("oib.accepted"), inSentence: uiSource("oib.acceptedInline"), tone: "bg-green-100 text-green-800" },
  drifted: { label: uiSource("common.driftDetected"), inSentence: uiSource("oib.driftDetected"), tone: "bg-amber-100 text-amber-900" },
  unsupported: { label: uiSource("oib.notValidated"), inSentence: uiSource("oib.notValidatedInline"), tone: "bg-gray-100 text-gray-700" },
  error: { label: uiSource("oib.validationError"), inSentence: uiSource("oib.validationErrorInline"), tone: "bg-red-100 text-red-800" },
}
const STEPS = [{ id: "platforms", label: uiSource("oib.platforms") }, { id: "results", label: uiSource("common.results") }]
const today = () => new Date().toISOString().slice(0, 10)
const count = (results: Validation[], status: Validation["status"]) => results.filter(r => r.status === status).length
const greenCount = (results: Validation[]) => count(results, "compliant") + count(results, "accepted")
const acceptedDetail = (results: Validation[]) => count(results, "accepted") ? uiText("oib.countAccepted", { count: count(results, "accepted") }) : undefined
const errorCount = (results: Validation[]) => uiText("oib.countErrors", { count: count(results, "error") })

/** "Validated 13 policies: 6 match, 5 drift, 2 errors." */
const validatedText = (results: Validation[]) => {
  const accepted = count(results, "accepted"), matching = greenCount(results)
  const outcome = [
    accepted ? uiText("oib.countMatchAcceptedAccepted", { count: matching, accepted }) : uiText("oib.countMatch", { count: matching }),
    uiText("oib.countDrift", { count: count(results, "drifted") }), errorCount(results),
  ].join(", ")
  return uiText("oib.validatedCountPoliciesOutcome", { count: results.length, outcome })
}

/** The tenant policy's name; the service stores the object ID when it could not read the policy. */
const unreadName = () => uiEnglish("oib.nameNotReadThePolicy")
const withTenantName = <T extends Validation>(r: T, names?: Map<string, string>): T & { nameUnread?: boolean } => {
  const name = r.tenantPolicyName && !GUID.test(r.tenantPolicyName) && r.tenantPolicyName !== r.tenantPolicyId ? r.tenantPolicyName : names?.get(r.tenantPolicyId)
  return name === undefined ? { ...r, tenantPolicyName: unreadName(), nameUnread: true } : { ...r, tenantPolicyName: name }
}
/** Exports keep the English placeholder; the lists show it in the interface language. */
const shownName = (r: Shown) => r.nameUnread ? uiText("oib.nameNotReadThePolicy") : r.tenantPolicyName

function csvOf(results: Shown[]): string {
  const rows = [["Platform", "OIB policy", "Tenant policy", "Status", "Deviation", "Setting", "OIB value", "Tenant value", "Acceptance"]] // i18n-ignore: CSV export
  for (const r of results) {
    const found = validationDeviations(r)
    if (!found.length) rows.push([OIB_PLATFORMS[r.platform].label, r.name, r.tenantPolicyName, uiEnglish(STATUS[r.status].label), "", "", "", "", ""])
    for (const d of found) rows.push([OIB_PLATFORMS[r.platform].label, r.name, r.tenantPolicyName, uiEnglish(STATUS[r.status].label), ...d])
  }
  return toCsv(rows)
}

const REPORT_TONES: Record<Validation["status"], StatusTone> = { compliant: "good", accepted: "good", drifted: "different", unsupported: "neutral", error: "conflict" }

/** The rows of validationDeviations in the language of the interface, each with its tone. */
function reportDeviations({ status, error, result }: Validation): Array<{ tone: StatusTone; row: string[] }> {
  if (status === "error") return [{ tone: "conflict", row: [uiText("oib.reportError"), "", "", uiKnown(error) ?? "", ""] }]
  if (!result) return []
  const configured = uiText("oib.reportConfigured"), notSet = uiText("oib.reportNotSet")
  const acceptance = ({ accepted, changedSinceAcceptedAt }: SettingDiff) => accepted
    ? [accepted.reason, localizedUtcDate(accepted.acceptedAt) ?? accepted.acceptedAt].filter(Boolean).join(" · ")
    : changedSinceAcceptedAt ? uiText("oib.changedSinceAcceptedOnChanged", { changedSinceAcceptedAt: localizedUtcDate(changedSinceAcceptedAt, false) ?? changedSinceAcceptedAt.slice(0, 10) }) : ""
  const deviation = (diff: SettingDiff, tone: StatusTone, label: string, setting: string, oibValue: string, tenantValue: string) =>
    ({ tone: diff.accepted ? "good" as const : tone, row: [diff.accepted ? uiText("oib.accepted") : label, setting, oibValue, tenantValue, acceptance(diff)] })
  return [
    ...result.mismatches.map(d => deviation(d, "different", uiText("oib.reportValueMismatch"), `${d.label}${d.path ? ` (${d.path})` : ""}`, d.oibValue ?? "", d.tenantValue ?? "")),
    ...result.oibOnly.map(d => deviation(d, "missing", uiText("oib.missingInTenant"), d.label, d.oibValue ?? configured, notSet)),
    ...result.tenantOnly.map(d => deviation(d, "neutral", uiText("oib.onlyInTenant"), d.label, notSet, d.tenantValue ?? configured)),
  ]
}

/** The PDF of a validation, in the language of the interface. */
export function validationReport(results: Shown[], tenantId: string, tenantName: string, reference: string, validatedAt: string): ReportPayload {
  const summary: Array<[label: string, value: number, tone: StatusTone]> = [
    [uiText("oib.matchTheBaseline"), greenCount(results), "good"], [uiText("oib.accepted"), count(results, "accepted"), "good"], [uiText("common.driftDetected"), count(results, "drifted"), "different"],
    [uiText("oib.notValidated"), count(results, "unsupported"), "neutral"], [uiText("oib.errors"), count(results, "error"), "conflict"],
  ]
  return {
    tenantId,
    tenantName,
    title: uiText("oib.reportPolicyValidation"),
    eyebrow: uiText("oib.reportValidation"),
    subtitle: reference,
    meta: [[uiText("oib.validated"), localizedUtcDate(validatedAt) ?? formatReportDate(validatedAt)], [uiText("common.policies"), String(results.length)], [uiText("recoveryDrill.scope"), uiText("oib.reportValidationScope")]],
    summary: summary.map(([label, value]) => [label, String(value)]),
    summaryTones: summary.map(([, , tone]) => tone),
    sections: [
      { heading: uiText("common.summary"), columns: [uiText("common.platform"), uiText("oib.reportOibPolicy"), uiText("oib.reportTenantPolicy"), uiText("common.status"), uiText("oib.reportSettingsMatched")],
        rows: results.map(r => [OIB_PLATFORMS[r.platform].label, r.name, shownName(r), uiText(STATUS[r.status].label), r.result ? uiText("oib.reportMatchedOfTotal", { matched: r.result.matched, total: r.result.totalOib }) : ""]),
        status: { column: 3, tones: results.map(r => REPORT_TONES[r.status]) } },
      ...results.filter(r => r.status === "drifted" || r.status === "accepted" || r.status === "error").map(r => {
        const deviations = reportDeviations(r)
        return { heading: r.name, note: uiText("oib.tenantPolicyTenantPolicyName", { tenantPolicyName: shownName(r) }), columns: [uiText("standards.deviation"), uiText("common.setting"), uiText("oib.oibValue"), uiText("oib.tenantValue"), uiText("oib.reportAcceptance")],
          rows: deviations.map(d => d.row), status: { column: 0, tones: deviations.map(d => d.tone) } }
      }),
    ],
    attribution: "OpenIntuneBaseline content: SkipToTheEndpoint and contributors, GPL-3.0.", // i18n-ignore: license and attribution
  }
}

/**
 * Validates matched policies of one pack; `save` asks to keep the run under Saved validations.
 * Only a validation of every matched policy ("all") sets the OIB baseline score; a single-policy
 * check is kept in history only. `saved` says whether the run was actually kept.
 */
const validateRequest = async (tenant: OibTenant, catalog: OibCatalog, rows: Row[], save: boolean, selection: "all" | "single"): Promise<{ run: ValidationRun; saved: boolean }> => {
  const { saved, ...run } = await requestValidation(tenant, catalog, rows, save, selection)
  return { run, saved: saved !== false }
}

/** The notice after a single-policy check, accurate about whether Saved validations kept it. */
export function singleCheckNotice(policyName: string, status: string, saved: boolean): string {
  return saved
    ? uiText("oib.policyNameStatusSavedUnder", { policyName, status })
    : uiText("oib.policyNameStatusThisResult", { policyName, status })
}

const requestValidation = (tenant: OibTenant, catalog: OibCatalog, rows: Row[], save: boolean, selection: "all" | "single") => oibRequest<ValidationRun & { saved?: boolean }>({
  action: "oib-validate", tenantId: tenant.tenantId, appId: tenant.appId, platform: catalog.platform, commit: catalog.commit, ...(catalog.tag ? { tag: catalog.tag } : {}),
  items: rows.map(r => ({ source: r.policy.source, targetId: r.match.tenant!.id })), save, selection,
})

interface AcceptanceActions {
  accept: (items: SettingDiff[]) => void
  undo: (id: string) => void
  fix?: (setting: SettingDiff) => void
  plan?: Plan | null
  busy: boolean
}

function DiffTable({ title, items, kind, actions, names }: { title: string; items: SettingDiff[]; kind: "mismatch" | "oib" | "tenant"; actions?: AcceptanceActions; names?: SettingNames }) {
  const ui = useUiText()
  const [open, setOpen] = useState(kind === "mismatch" || !!actions)
  if (!items.length) return null
  return <div className="mt-3">
    <button type="button" className="flex items-center gap-1 text-xs font-medium text-gray-700" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}{title} ({items.length})</button>
    {open && <div className="mt-2 overflow-x-auto"><table className="w-full table-fixed text-left text-xs">
      <thead><tr className="text-gray-500"><th className="w-2/5 py-1 pr-2 font-medium">{ui("common.setting")}</th>{kind !== "tenant" && <th className="py-1 pr-2 font-medium">{ui("oib.oibValue")}</th>}{kind !== "oib" && <th className="py-1 font-medium">{ui("oib.tenantValue")}</th>}</tr></thead>
      <tbody>{items.map((item, i) => <tr key={i} className="border-t border-gray-100 align-top">
        <td className="break-words py-1 pr-2"><SettingName settingKey={item.displayDefinitionId ?? item.settingDefinitionId} names={names} label={item.displayDefinitionId ? undefined : item.label} technical={[item.path, item.oibValue, item.tenantValue].filter(Boolean).join("\n")} />
          {item.accepted && <div className="mt-1">
            <span className="rounded-full bg-green-100 px-2 py-0.5 text-green-800">{ui("oib.accepted")}</span>
            <span className="block text-gray-600">{new Date(item.accepted.acceptedAt).toLocaleDateString(uiLocale())}{item.accepted.reason && ` · ${item.accepted.reason}`}</span>
          </div>}
          {item.changedSinceAcceptedAt && <span className="block text-amber-900">{ui("oib.changedSinceAcceptedOnChanged", { changedSinceAcceptedAt: new Date(item.changedSinceAcceptedAt).toLocaleDateString(uiLocale()) })}</span>}
          {item.accepted && actions && <button type="button" className="mt-1 text-blue-700 underline" disabled={actions.busy} onClick={() => actions.undo(item.accepted!.id)}>{ui("oib.undo")}</button>}
          {!item.accepted && item.tenantValueHash && actions && <button type="button" className="mt-1 text-blue-700 underline" disabled={actions.busy} onClick={() => actions.accept([item])}>{ui("oib.accept")}</button>}
          {actions?.fix && <GatedButton feature="driftRevert" plan={actions.plan ?? null} variant="ghost" size="sm" className="ml-1 text-xs" disabled={actions.busy} onClick={() => actions.fix?.(item)}>{ui("oib.fixDrift")}</GatedButton>}
        </td>
        {kind !== "tenant" && <td className="break-words py-1 pr-2"><SettingValue value={item.oibValue} settingKey={item.displayDefinitionId ?? item.settingDefinitionId} names={names} serialized /></td>}
        {kind !== "oib" && <td className="break-words py-1"><SettingValue value={item.tenantValue} settingKey={item.displayDefinitionId ?? item.settingDefinitionId} names={names} serialized /></td>}
      </tr>)}</tbody>
    </table></div>}
  </div>
}

const RESULT_FILTERS: Array<{ value: ValidationResultFilter; label: UiKey }> = [
  { value: "all", label: uiSource("common.all") }, { value: "compliant", label: uiSource("oib.matches") }, { value: "accepted", label: uiSource("oib.accepted") }, { value: "drifted", label: uiSource("common.drift") }, { value: "error", label: uiSource("oib.errors") }, { value: "other", label: uiSource("oib.notValidated") },
]
const describeShown = (r: Shown): ValidationFilterItem => ({ text: [r.name, shownName(r), OIB_PLATFORMS[r.platform].label], platform: r.platform, status: r.status })

/** Search, result and platform for a validation list; the list renders `view.shown`. */
function ValidationFilterBar({ view, total, filter, onChange }: { view: ReturnType<typeof validationFilterView<unknown>>; total: number; filter: ValidationFilter; onChange: (filter: ValidationFilter) => void }) {
  const ui = useUiText()
  return <div className="mt-4 flex flex-wrap items-center gap-3">
    <SearchInput label={ui("oib.searchPolicies")} value={filter.query} onChange={query => onChange({ ...filter, query })} placeholder={ui("oib.searchOibOrTenantPolicy")} />
    <FilterChips label={ui("oib.filterByResult")} value={view.effective.result} onChange={result => onChange({ ...filter, result })} options={RESULT_FILTERS.map(option => ({ ...option, label: ui(option.label), count: view.count(option.value) }))} />
    {view.platforms.length > 1 && <FilterSelect label={ui("oib.filterByPlatform")} value={view.effective.platform} onChange={platform => onChange({ ...filter, platform })}
      options={[{ value: "" as const, label: ui("common.allPlatforms") }, ...view.platforms.map(platform => ({ value: platform, label: OIB_PLATFORMS[platform].label }))]} />}
    <span className="text-sm text-gray-500 lg:ml-auto">
      <span aria-live="polite">{view.active ? ui("oib.shownOfCountPoliciesShown", { shown: view.shown.length, count: total }) : ""}</span>
      {view.active && <>{" "}<button type="button" className="font-medium text-gray-700 underline" onClick={() => onChange(NO_VALIDATION_FILTER)}>{ui("common.clearFilters")}</button></>}
    </span>
  </div>
}

function ResultDetails({ result, actions }: { result: Validation; actions?: AcceptanceActions }) {
  const ui = useUiText()
  if (result.status === "error" || result.status === "unsupported") return <p className="mt-2 text-xs text-gray-600 text-pretty">{uiKnown(result.error)}</p>
  if (!result.result) return null
  if (result.result.compliant) return <p className="mt-2 text-xs text-green-800 text-pretty">{ui("oib.allTotalOibSettingsMatch", { totalOib: result.result.totalOib })}</p>
  const pending = [...result.result.mismatches, ...result.result.oibOnly, ...result.result.tenantOnly].filter(diff => !diff.accepted && diff.tenantValueHash)
  return <div>
    {!!pending.length && actions && <button type="button" className={cn(button, "mt-3")} disabled={actions.busy} onClick={() => actions.accept(pending)}>{ui("oib.acceptAllDifferencesInThis")}</button>}
    <DiffTable title={ui("oib.valueMismatches")} items={result.result.mismatches} kind="mismatch" actions={actions} names={result.result.settingNames} />
    <DiffTable title={ui("oib.missingInTenant")} items={result.result.oibOnly} kind="oib" actions={actions} names={result.result.settingNames} />
    <DiffTable title={ui("oib.onlyInTenant")} items={result.result.tenantOnly} kind="tenant" actions={actions} names={result.result.settingNames} />
  </div>
}

/** OIBDeployer's Policy Validation: setting-level drift of matched policies, read-only, with history and Fix drift (Pro). */
export function PolicyValidation({ selections }: { selections: Selections }) {
  const ui = useUiText()
  const { tenant, can, plan } = useOibTenant()
  const job = useOibJob<ValidateAll>(tenant?.tenantId, { kind: "validate", flow: "validate" })
  const fixJob = useOibJob<DeployOutcome[]>(tenant?.tenantId, { kind: "fix", flow: "validate" })
  // Returning to the page: a fix job opens its progress or result, a validation its results.
  const [initial] = useState(() => {
    const platforms = job?.result?.platforms.length ? job.result.platforms : [...new Set(fixJob?.result?.map(o => o.platform) ?? [])]
    return { platforms, step: (fixJob ? "fix" : job && platforms.length ? "results" : "platforms") as Step }
  })
  const [step, setStep] = useState<Step>(initial.step)
  const [platforms, setPlatforms] = useState<OibPlatform[]>(initial.platforms)
  const loader = usePlatformLoader(tenant, selections, platforms)
  const [singles, setSingles] = useState<ValidationRun[]>([])
  const [checking, setChecking] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [history, setHistory] = useState<ValidationRun[]>([])
  const [viewing, setViewing] = useState<{ run: ValidationRun; from: Step } | null>(null)
  const [deleting, setDeleting] = useState<{ runId: string; busy?: boolean } | null>(null)
  const [historyError, setHistoryError] = useState("")
  const [fixing, setFixing] = useState<{ row: Row; catalog: OibCatalog; changes: number; setting?: SettingDiff } | null>(null)
  const [accepting, setAccepting] = useState<{ row: Row; items: SettingDiff[] } | null>(null)
  const [reason, setReason] = useState("")
  const [changingAcceptance, setChangingAcceptance] = useState(false)
  const [notice, setNotice] = useState("")
  const [filter, setFilter] = useState<ValidationFilter>(NO_VALIDATION_FILTER)
  const [error, setError] = useState("")
  const exports = useSaveNotice()
  const refreshHistory = () => tenant ? oibRequest<{ runs: ValidationRun[] }>({ action: "oib-validations", tenantId: tenant.tenantId }).then(r => setHistory(r.runs)).catch(() => setHistory([])) : Promise.resolve()
  useEffect(() => { void refreshHistory() }, [tenant?.tenantId])
  useEffect(() => { if (initial.platforms.length) loader.start() }, [])
  useJobFinished(job, () => void refreshHistory())
  if (!tenant) return null

  const validating = !!job && !job.finishedAt
  const matched = joinRows(loader.loaded).filter(r => r.match.tenant && ["current", "outdated", "newer"].includes(r.match.status))
  const supported = matched.filter(r => VALIDATED_FOLDERS.includes(r.policy.folder))
  const deployedOibIds = new Set(loader.loaded.flatMap(({ catalog, comparison }) => {
    const deployedSources = new Set(comparison.matches.filter(match => match.status !== "missing").map(match => match.source))
    return catalog.policies.filter(policy => policy.oibId && deployedSources.has(policy.source)).map(policy => policy.oibId!)
  }))
  const currentConflicts = deployedConflictPairs(loader.loaded.flatMap(({ catalog }) => catalog.policies), deployedOibIds)
  const names = new Map(matched.map(r => [r.match.tenant!.id, r.match.tenant!.name]))
  // Validate all and single checks of this session, oldest first, so the newest result of a policy wins.
  const runs = [...(job?.result?.runs ?? []), ...singles].sort((a, b) => a.validatedAt.localeCompare(b.validatedAt))
  const results = new Map<string, Validation>()
  for (const run of runs) for (const r of run.results) results.set(key(run.platform, r.source), r)
  const current: Shown[] = [...results.entries()].map(([k, r]) => withTenantName({ ...r, platform: k.split("\n")[0] as OibPlatform }, names))
  const validatedAt = runs.at(-1)?.validatedAt ?? ""
  const reference = loader.loaded.map(l => l.catalog.reference).join("; ")
  const canFix = can("driftRevert")
  const storage = !!tenant.storageAccountName
  const busy = validating || !!checking
  const summary = notice || (job?.finishedAt && job.result?.runs.length ? validatedText(job.result.runs.flatMap(r => r.results)) : "")

  function goto(next: Step) {
    if (next === "platforms") {
      // Going back starts over; the results stay under Saved validations.
      if (job?.finishedAt) clearJob(job.id)
      setSingles([]); setNotice(""); setError(""); setFilter(NO_VALIDATION_FILTER); exports.clear()
    }
    if (next === "results" && !loader.loaded.length && !loader.busy) {
      if (!platforms.length) { setStep("platforms"); return }
      loader.start()
    }
    setStep(next)
  }

  function validateAll() {
    setError(""); setNotice(""); exports.clear()
    const t = tenant!, chosen = platforms
    const groups = loader.loaded.map(({ catalog }) => ({ catalog, rows: supported.filter(r => r.platform === catalog.platform) })).filter(g => g.rows.length)
    try {
      void startJob<ValidateAll>({ tenantId: t.tenantId, tenantName: t.name, kind: "validate", flow: "validate", label: ui("oib.validatingTenant", { tenant: t.name }), stage: uiSource("oib.validatingSettings") }, async ctx => {
        const done: ValidationRun[] = [], failures: string[] = []
        ctx.setResult({ platforms: chosen, runs: [] })
        for (const { catalog, rows } of groups) {
          if (groups.length > 1) ctx.update({ detail: OIB_PLATFORMS[catalog.platform].label })
          // One platform failing does not stop the others.
          try { done.push((await validateRequest(t, catalog, rows, true, "all")).run); invalidateScores(queryClient) } catch (e) { failures.push(`${OIB_PLATFORMS[catalog.platform].label}: ${errorText(e)}`) }
          ctx.setResult({ platforms: chosen, runs: [...done] })
        }
        if (failures.length) throw new Error(ui("oib.somePlatformsWereNotValidated", { failures: failures.join(" ") }))
        return { platforms: chosen, runs: done }
      })
    } catch (e) {
      setError(errorText(e))
    }
  }

  async function validateOne(row: Row, catalog?: OibCatalog) {
    const pack = catalog ?? loader.loaded.find(l => l.catalog.platform === row.platform)?.catalog
    if (!pack) return
    setChecking(key(row.platform, row.policy.source)); setError(""); setNotice(""); exports.clear()
    try {
      const { run, saved } = await validateRequest(tenant!, pack, [row], true, "single")
      invalidateScores(queryClient)
      setSingles(s => [...s, run])
      const status = run.results[0]?.status
      setNotice(singleCheckNotice(row.policy.name, status ? ui(STATUS[status].inSentence) : ui("oib.validatedInline"), saved))
      void refreshHistory()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setChecking(null)
    }
  }

  async function changeAcceptance(row: Row, items: SettingDiff[], id?: string) {
    const catalog = loader.loaded.find(l => l.catalog.platform === row.platform)?.catalog
    if (!catalog || !tenant) return
    setChangingAcceptance(true)
    setError("")
    try {
      if (id) {
        await oibRequest({ action: "oib-unaccept", tenantId: tenant.tenantId, id })
        invalidateScores(queryClient)
        void refreshHistory()
        await validateOne(row, catalog)
      } else {
        const result = await oibRequest<Validation>({
          action: "oib-accept", tenantId: tenant.tenantId, appId: tenant.appId, platform: row.platform,
          commit: catalog.commit, tag: catalog.tag, source: row.policy.source, targetId: row.match.tenant!.id,
          settings: items.map(item => ({ key: item.settingDefinitionId, hash: item.tenantValueHash })), reason,
        })
        setSingles(current => [...current, {
          runId: crypto.randomUUID(), tenantId: tenant.tenantId, platform: row.platform, commit: catalog.commit,
          reference: catalog.reference, validatedAt: new Date().toISOString(), selection: "single", results: [result],
        }])
        setAccepting(null)
        invalidateScores(queryClient)
        void refreshHistory()
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["customizations", tenant.tenantId] })
      setChangingAcceptance(false)
    }
  }

  const fixResult = fixing && current.find(result => result.platform === fixing.catalog.platform && result.source === fixing.row.policy.source)?.result

  function openFix(row: Row, setting?: SettingDiff) {
    const catalog = loader.loaded.find(l => l.catalog.platform === row.platform)?.catalog
    const result = results.get(key(row.platform, row.policy.source))?.result
    if (!catalog) return
    setFixing({ row, catalog, setting, changes: setting ? 1 : result ? result.mismatches.length + result.oibOnly.length + result.tenantOnly.length : 0 })
    setStep("fix")
  }

  async function deleteSaved(runId: string) {
    setDeleting({ runId, busy: true }); setHistoryError("")
    try {
      setHistory((await oibRequest<{ runs: ValidationRun[] }>({ action: "oib-validation-delete", tenantId: tenant!.tenantId, runId })).runs)
      invalidateScores(queryClient)
      if (viewing?.run.runId === runId) { setStep(viewing.from); setViewing(null); setFilter(NO_VALIDATION_FILTER) }
      setDeleting(null)
    } catch (e) {
      setHistoryError(errorText(e, ui("oib.theSavedValidationCouldNot"))); setDeleting(null)
    }
  }

  // `label` keeps the file names apart: "session 2026-10-01", "saved 2026-09-30", "history 2026-10-01".
  const exportJson = (list: ValidationRun[], label: string) => void exports.save(() => saveText(validationJson(list, tenant.tenantId, tenant.name, new Date().toISOString()), `OIB validation ${tenant.name} ${label}.json`)) // i18n-ignore: file name
  const exportCsv = (list: Shown[], label: string) => void exports.save(() => saveText(csvOf(list), `OIB validation ${tenant.name} ${label}.csv`)) // i18n-ignore: file name
  const exportPdf = (list: Shown[], label: string, ref: string, at: string) => void exports.save(() => savePdf(validationReport(list, tenant.tenantId, tenant.name, ref, at), `OIB validation ${tenant.name} ${label}`)) // i18n-ignore: file name
  const barSummary = (text?: string) => (text || exports.result || exports.saving) ? <div className="space-y-2">
    {text && <p>{text}</p>}
    {exports.saving && <p className="flex items-center gap-2 text-blue-700 text-pretty"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("oib.preparingTheExport")}</p>}
    <Notice result={exports.result} onDismiss={exports.clear} />
  </div> : undefined

  const steps = step === "fix" ? [...STEPS, { id: "fix", label: uiSource("oib.fixDrift") }] : step === "saved" ? [{ id: "saved", label: uiSource("oib.savedValidation") }] : STEPS
  // A running Validate all (or its results) shows at once on return, while the packs load again behind it.
  const jobShown = validating || !!job?.result?.runs.length
  const loading = loader.busy && !loader.loaded.length && !jobShown
  const failedOnly = !loader.busy && !loader.loaded.length && loader.failed.length > 0 && !jobShown
  const saved = viewing?.run
  const savedResults: Shown[] = saved ? saved.results.map(r => withTenantName({ ...r, platform: saved.platform }, names)) : []
  // The list narrows by search, result and platform; exports and the counts above it keep every policy.
  const rowView = validationFilterView(matched, filter, row => ({ text: [row.policy.name, row.match.tenant!.name, OIB_PLATFORMS[row.platform].label], platform: row.platform, status: results.get(key(row.platform, row.policy.source))?.status }))
  const currentView = validationFilterView(current, filter, describeShown)
  const savedView = validationFilterView(savedResults, filter, describeShown)
  const listView = matched.length ? rowView : currentView
  const listTotal = matched.length || current.length
  const noMatch = <li className="p-6 text-center text-sm text-gray-500"><UiText id="oib.noPoliciesMatchTheFilters" components={{ button: <button type="button" className="font-medium underline" onClick={() => setFilter(NO_VALIDATION_FILTER)} /> }} /></li>

  return <>
    <FlowShell title={ui("oib.policyValidation")} steps={steps} step={step} focusKey={step === "saved" ? `saved:${saved?.runId}` : step} focusOnMount={initial.step !== "platforms"} onStep={id => goto(id as Step)} locked={loader.busy || busy || !!(fixJob && !fixJob.finishedAt)}
      heading={step === "platforms" ? ui("oib.chooseThePlatformsToValidate") : step === "results" ? ui("oib.validationResults") : step === "saved" && saved ? ui("oib.savedValidationOfValidatedAt", { validatedAt: new Date(saved.validatedAt).toLocaleString(uiLocale()) }) : undefined}>
      {step === "platforms" && <>
        <p className="text-sm text-gray-600 text-pretty">{ui("oib.checkDeployedOpenintunebaselinePoliciesFor")}</p>
        <div className="mt-5"><PlatformPicker value={platforms} onChange={setPlatforms} /></div>
        <ChangeVersions platforms={platforms} />
        <ActionBar summary={platforms.length ? ui("oib.platformsSelected", { platforms: platformsLabel(platforms) }) : ui("oib.selectAtLeastOnePlatform")}>
          <button type="button" className={primary} disabled={!platforms.length} onClick={() => { setStep("results"); loader.start() }}>{ui("common.continue")}</button>
        </ActionBar>
      </>}

      {step === "results" && (loading || failedOnly ? <>
        <LoadProgress loader={loader} platforms={platforms} selections={selections} />
        <ActionBar status={loader.line} error={failedOnly ? ui("oib.nothingCouldBeLoadedRetry") : undefined} back={{ onClick: () => goto("platforms") }} />
      </> : <>
        {loader.loaded.length > 0 && <p className="text-sm text-gray-600 text-pretty">{ui("oib.validatingAgainstOpenintunebaselineVersionsSettings", { versions: versionsLabel(loader.loaded.map(l => l.catalog)) })}</p>}
        {loader.failed.length > 0 && <div className="mt-5"><LoadProgress loader={loader} platforms={loader.failed} selections={selections} /></div>}
        <MatchNotes loaded={loader.loaded} />
        <div className="mt-4"><ConflictNotice entries={currentConflicts.map(conflict => ({ conflict }))} title={ui("oib.conflictingPoliciesInTheTenant")} /></div>
        {current.length > 0 ? <div className="mt-5 grid gap-3 sm:grid-cols-4">
          <StatCard label={ui("oib.matchTheBaseline")} value={greenCount(current)} detail={acceptedDetail(current)} tone="green" />
          <StatCard label={ui("common.driftDetected")} value={count(current, "drifted")} tone="amber" />
          <StatCard label={ui("oib.errors")} value={count(current, "error")} tone="red" />
          <StatCard label={ui("oib.validated")} value={loader.loaded.length ? `${greenCount(current) + count(current, "drifted")}/${supported.length}` : greenCount(current) + count(current, "drifted")} />
        </div> : !validating && supported.length > 0 && <div className="mt-5 flex flex-wrap items-center gap-4 rounded-2xl bg-blue-50 p-5">
          <ShieldCheck className="h-6 w-6 shrink-0 text-blue-700" aria-hidden="true" />
          <p className="min-w-0 flex-1 text-sm text-gray-800 text-pretty"><UiText id="oib.nextSelectValidateAllTo" values={{ count: supported.length }} components={{ strong: <strong className="font-medium" /> }} /></p>
        </div>}
        {current.length > 0 && <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy || exports.saving || !runs.length} onClick={() => exportJson(runs, `session ${today()}`)}><Download className="h-4 w-4" aria-hidden="true" />{ui("oib.exportSessionJson")}</button>
          <button type="button" className={button} disabled={busy || exports.saving} onClick={() => exportCsv(current, `session ${today()}`)}><Download className="h-4 w-4" aria-hidden="true" />{ui("common.exportCsv")}</button>
          <button type="button" className={button} disabled={busy || exports.saving} onClick={() => exportPdf(current, `session ${today()}`, reference, validatedAt)}><FileText className="h-4 w-4" aria-hidden="true" />{ui("oib.exportPdf")}</button>
        </div>}
        <div className={cn("mt-4 rounded-2xl border border-gray-200 p-4", !canFix && "opacity-70")}>
          <p className="flex items-center gap-2 text-sm font-medium text-gray-800 text-pretty">{ui("oib.fixDrift")}</p>
          <p className="mt-1 text-xs leading-5 text-gray-500 text-pretty">{ui("oib.fixDriftCreatesANew")}</p>
          {canFix && !storage && <p className="mt-2 text-xs leading-5 text-amber-900 text-pretty"><UiText id="oib.thisTenantHasNoBackup" components={{ a: <Link to={settingsHref("signin")} className="text-blue-700 underline" /> }} /></p>}
        </div>
        {listTotal > 0 && <ValidationFilterBar view={listView} total={listTotal} filter={filter} onChange={setFilter} />}
        <ul className="mt-4 divide-y divide-gray-100 overflow-hidden rounded-2xl bg-gray-50">{rowView.shown.map(row => {
          const k = key(row.platform, row.policy.source)
          const result = results.get(k)
          const isSupported = VALIDATED_FOLDERS.includes(row.policy.folder)
          return <li key={k} className="p-3 text-sm">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-gray-900 text-pretty">{row.policy.name}<span className="ml-2 text-xs text-gray-500">{OIB_PLATFORMS[row.platform].label}, {uiKnown(policyTypeName(row.policy.policyType))}</span></p>
                <p className="mt-1 text-xs text-gray-600 text-pretty">{ui("oib.tenantPolicyTenantName", { tenantName: row.match.tenant!.name })}</p>
                <div className="mt-1 flex flex-wrap gap-2"><StatusBadge match={row.match} />{result && <span className={cn("rounded-full px-2 py-0.5 text-xs", STATUS[result.status].tone)}>{result.result && result.status === "drifted" ? ui("oib.statusMatchedOfTotalSettings", { status: ui(STATUS[result.status].label), matched: result.result.matched, total: result.result.totalOib }) : ui(STATUS[result.status].label)}</span>}</div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button} disabled={busy || !isSupported} title={isSupported ? ui("oib.validatesThisPolicyNowAnd") : undefined} onClick={() => void validateOne(row)}>
                  {checking === k ? <><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("oib.validating")}</> : result ? ui("oib.reValidate") : ui("common.validate")}
                </button>
                {result && result.status !== "unsupported" && <button type="button" className={button} aria-expanded={expanded.has(k)} onClick={() => setExpanded(s => { const next = new Set(s); next.has(k) ? next.delete(k) : next.add(k); return next })}>{expanded.has(k) ? ui("oib.hide") : ui("common.details")}</button>}
                {result?.status === "drifted" && <GatedButton feature="driftRevert" plan={plan} variant="outline" className="h-10 rounded-full" disabled={busy} onClick={() => openFix(row)}><RotateCcw className="h-4 w-4" aria-hidden="true" />{ui("oib.fixDrift")}</GatedButton>}
              </div>
            </div>
            {!isSupported && <p className="mt-2 text-xs text-gray-500 text-pretty">{ui("oib.thisPolicyTypeIsNotValidated")}</p>}
            {result && expanded.has(k) && <ResultDetails result={result} actions={{
              accept: items => { setReason(""); setError(""); setAccepting({ row, items }) },
              undo: id => void changeAcceptance(row, [], id),
              fix: setting => openFix(row, setting), plan,
              busy: busy || changingAcceptance,
            }} />}
          </li>
        })}{!matched.length && currentView.shown.map(r => {
          // The packs are still loading after a return: the results so far, without the row actions.
          const k = key(r.platform, r.source)
          return <li key={k} className="p-3 text-sm">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-gray-900 text-pretty">{r.name}<span className="ml-2 text-xs text-gray-500">{OIB_PLATFORMS[r.platform].label}</span></p>
                <p className="mt-1 text-xs text-gray-600 text-pretty">{ui("oib.tenantPolicyTenantPolicyName", { tenantPolicyName: shownName(r) })}</p>
                <span className={cn("mt-1 inline-block rounded-full px-2 py-0.5 text-xs", STATUS[r.status].tone)}>{ui(STATUS[r.status].label)}</span>
              </div>
              {r.status !== "unsupported" && <button type="button" className={button} aria-expanded={expanded.has(k)} onClick={() => setExpanded(s => { const next = new Set(s); next.has(k) ? next.delete(k) : next.add(k); return next })}>{expanded.has(k) ? ui("oib.hide") : ui("common.details")}</button>}
            </div>
            {expanded.has(k) && <ResultDetails result={r} />}
          </li>
        })}{listTotal > 0 && !listView.shown.length && noMatch}{!matched.length && !current.length && <li className="p-6 text-center text-sm text-gray-500">{validating ? ui("oib.resultsAppearHereAsEach") : loader.busy ? ui("oib.readingYourTenantsPolicies") : ui("oib.noDeployedOpenintunebaselinePoliciesWereFound")}</li>}</ul>
        <ActionBar summary={barSummary(summary)} status={jobProgress(job) ?? (checking ? ui("oib.validatingThePolicy") : loader.line)} error={error || job?.error} back={{ onClick: () => goto("platforms"), disabled: busy }}>
          <button type="button" className={primary} disabled={busy || loader.busy || !supported.length} onClick={validateAll}><ShieldCheck className="h-4 w-4" aria-hidden="true" />{current.length ? ui("oib.validateAllAgainCount", { count: supported.length }) : ui("oib.validateAllCount", { count: supported.length })}</button>
        </ActionBar>
      </>)}

      {step === "fix" && <ReviewDeploy kind="fix" flow="validate" backLabel={ui("oib.backToTheResults")} onBack={() => { setFixing(null); goto("results") }}
        batches={fixing ? [batchFor(fixing.catalog, [{ source: fixing.row.policy.source, mode: "update", targetId: fixing.row.match.tenant!.id, targetName: fixing.row.match.tenant!.name, fixSetting: fixing.setting?.settingDefinitionId }])] : []}
        notes={fixing && <><p className="text-sm text-gray-700 text-pretty">{fixing.setting ? ui("oib.useTheBaselineValueFor", { settingLabel: fixing.setting.label }) : ui("oib.useTheFullOibConfiguration", { policyName: fixing.row.policy.name, count: fixing.changes })}</p>
          {fixResult && <>
            <DiffTable title={ui("oib.valueMismatches")} items={fixResult.mismatches.filter(item => !fixing.setting || fixing.setting.settingDefinitionId === item.settingDefinitionId)} kind="mismatch" names={fixResult.settingNames} />
            <DiffTable title={ui("oib.missingInTenant")} items={fixResult.oibOnly.filter(item => !fixing.setting || fixing.setting.settingDefinitionId === item.settingDefinitionId)} kind="oib" names={fixResult.settingNames} />
            <DiffTable title={ui("oib.onlyInTenant")} items={fixResult.tenantOnly.filter(item => !fixing.setting || fixing.setting.settingDefinitionId === item.settingDefinitionId)} kind="tenant" names={fixResult.settingNames} />
          </>}
        </>}
        onFinished={done => {
          // Re-read the fixed platforms so the row labels are current, then check the policy again.
          for (const platform of new Set((done.result ?? []).map(o => o.platform))) if (loader.status[platform]) loader.retry(platform)
          if (fixing && !done.error) void validateOne(fixing.row, fixing.catalog)
        }}
        next={() => [{ label: ui("oib.backToTheResults"), primary: true, onClick: () => { setFixing(null); goto("results") } }]} />}

      {step === "saved" && saved && <>
        <p role="status" className="rounded-2xl bg-blue-50 px-4 py-3 text-sm text-gray-800 text-pretty">{ui("oib.aSavedResultOfLabel", { label: OIB_PLATFORMS[saved.platform].label, reference: saved.reference })}</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <StatCard label={ui("oib.matchTheBaseline")} value={greenCount(saved.results)} detail={acceptedDetail(saved.results)} tone="green" />
          <StatCard label={ui("common.driftDetected")} value={count(saved.results, "drifted")} tone="amber" />
          <StatCard label={ui("oib.errors")} value={count(saved.results, "error")} tone="red" />
        </div>
        {savedResults.length > 0 && <ValidationFilterBar view={savedView} total={savedResults.length} filter={filter} onChange={setFilter} />}
        <ul className="mt-4 divide-y divide-gray-100 overflow-hidden rounded-2xl bg-gray-50">{savedResults.length > 0 && !savedView.shown.length && noMatch}{savedView.shown.map(r => <li key={r.source} className="p-3 text-sm">
          <p className="text-gray-900 text-pretty">{r.name}</p><p className="mt-1 text-xs text-gray-600 text-pretty">{ui("oib.tenantPolicyTenantPolicyName", { tenantPolicyName: shownName(r) })}</p>
          <span className={cn("mt-1 inline-block rounded-full px-2 py-0.5 text-xs", STATUS[r.status].tone)}>{ui(STATUS[r.status].label)}</span>
          <ResultDetails result={r} />
        </li>)}</ul>
        <ActionBar summary={barSummary()} back={{ label: viewing.from === "platforms" ? ui("common.back") : ui("oib.backToTheResults"), onClick: () => { setStep(viewing.from); setViewing(null); setFilter(NO_VALIDATION_FILTER) } }}>
          <button type="button" className={button} disabled={exports.saving} onClick={() => exportJson([saved], `saved ${saved.validatedAt.slice(0, 10)}`)}><Download className="h-4 w-4" aria-hidden="true" />{ui("common.json")}</button>
          <button type="button" className={button} disabled={exports.saving} onClick={() => exportCsv(savedResults, `saved ${saved.validatedAt.slice(0, 10)}`)}><Download className="h-4 w-4" aria-hidden="true" />{ui("oib.csv")}</button>
          <button type="button" className={button} disabled={exports.saving} onClick={() => exportPdf(savedResults, `saved ${saved.validatedAt.slice(0, 10)}`, saved.reference, saved.validatedAt)}><FileText className="h-4 w-4" aria-hidden="true" />{ui("common.pdf")}</button>
        </ActionBar>
      </>}
    </FlowShell>

    <AcceptanceDialog open={!!accepting} label={ui("oib.acceptDrift")} description={ui("oib.acceptedSettingsCountAsMatching")}
      reason={reason} onReason={setReason} busy={changingAcceptance} error={error} onCancel={() => setAccepting(null)}
      onConfirm={() => { if (accepting) void changeAcceptance(accepting.row, accepting.items) }} />

    {history.length > 0 && <section className={cn(card, "mt-6")} aria-labelledby="saved-validations">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="saved-validations" className="flex items-center gap-2 text-lg font-medium text-balance tracking-tight leading-tight"><History className="h-4 w-4" aria-hidden="true" />{ui("oib.savedValidations")}</h2>
        <button type="button" className={button} disabled={exports.saving} onClick={() => exportJson(history, `history ${today()}`)}><Download className="h-4 w-4" aria-hidden="true" />{ui("oib.exportAllJson")}</button>
      </div>
      <p className="mt-1 text-xs text-gray-500 text-pretty">{ui("oib.keptInEncryptedStorageOn")}</p>
      {historyError && <p role="alert" className="mt-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800 text-pretty">{historyError}</p>}
      <ul className="mt-2 divide-y divide-gray-100">{history.map(run => <li key={run.runId} className="py-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{new Date(run.validatedAt).toLocaleString(uiLocale())}, {run.reference}<span className="text-xs text-gray-500">{". "}{ui("oib.countPoliciesOutcome", { count: run.results.length, outcome: [ui("oib.countMatch", { count: count(run.results, "compliant") }), ui("oib.countDrift", { count: count(run.results, "drifted") }), errorCount(run.results)].join(", ") })}{!isFullValidation(run) && <>. {ui("oib.singlePolicyCheckNotPart")}</>}</span></span>
          <span className="flex gap-2">
            <button type="button" className={button} disabled={busy || step === "fix"} onClick={() => { exports.clear(); setFilter(NO_VALIDATION_FILTER); setViewing({ run, from: step === "saved" ? viewing?.from ?? "platforms" : step }); setStep("saved") }}>{ui("common.view")}</button>
            <button type="button" className={button} aria-label={ui("oib.deleteSavedValidation")} aria-expanded={deleting?.runId === run.runId} disabled={!!deleting} onClick={() => setDeleting({ runId: run.runId })}><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
          </span>
        </div>
        {deleting?.runId === run.runId && <div role="group" aria-label={ui("oib.confirmDelete")} className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl bg-gray-50 p-4">
          <p className="min-w-0 flex-1 text-gray-800 text-pretty">{ui("oib.deleteTheSavedValidationOf", { validatedAt: new Date(run.validatedAt).toLocaleString(uiLocale()) })}</p>
          <button type="button" className={button} disabled={deleting.busy} onClick={() => setDeleting(null)}>{ui("common.cancel")}</button>
          <button type="button" className={primary} disabled={deleting.busy} onClick={() => void deleteSaved(run.runId)}>{deleting.busy ? <><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("oib.deleting")}</> : <><Trash2 className="h-4 w-4" aria-hidden="true" />{ui("common.delete")}</>}</button>
        </div>}
      </li>)}</ul>
    </section>}

    <section className={cn(card, "mt-6")} aria-label={ui("oib.deploymentRuns")}><h2 className="text-lg font-medium text-balance tracking-tight leading-tight">{ui("oib.driftFixesAndDeployments")}</h2>
      <RunsList tenant={tenant} flow="validate" empty={ui("oib.noRunsThatCanBe")} onChanged={() => { for (const p of platforms) if (loader.status[p]) loader.retry(p) }} />
    </section>
  </>
}
