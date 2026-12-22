import { UiText, uiKnown, uiLocale, uiText, useUiText } from "@desktop/lib/i18n"
import { SettingName } from "~/components/settings/setting-display"
import { parseSettingValue, settingValueText } from "../../../shared/intune/setting-display"
import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { type ConflictPolicy, type TenantConflictScan, type TenantConflictScanResult, type TenantSettingConflict } from "../../../shared/oib/tenant-conflicts"
import { FilterChips, SearchInput } from "../FilterControls"
import { button, errorText, listJoin, oibRequest, type OibTenant } from "./common"

const PAGE_SIZE = 50
const assigned = (policy?: ConflictPolicy) => policy?.assignments.state === "assigned"

export function conflictSentence(finding: TenantSettingConflict, stock?: ConflictPolicy, other?: ConflictPolicy): string {
  const name = other?.name ?? uiText("oib.anotherPolicy")
  const stockName = stock?.name ? `'${stock.name}'` : "OIB"
  const value = (text: string) => settingValueText(parseSettingValue(text), finding.settingId, undefined, undefined, uiKnown)
  const sharedTargets = ["All devices", "All users"].filter(target => finding.evidence.includes(`Both include ${target}.`)) // i18n-ignore: compared with the scan's evidence
  const assignment = sharedTargets.length ? uiText("oib.bothIncludeTargets", { targets: listJoin(sharedTargets.map(target => uiKnown(target))) })
    : finding.risk === "overlapping" ? uiText("oib.bothIncludeTheSameGroup")
      : finding.risk === "unconfirmed" ? uiText("oib.bothAreAssignedAndTheir")
        : finding.risk === "inactive" ? uiText("oib.atLeastOneIsUnassigned") : uiText("oib.assignmentStatusIsUnknown")
  return finding.kind === "duplicate"
    ? uiText("oib.alsoSetToTheSame", { oibValue: value(finding.oibValue), name, stockName, assignment })
    : uiText("oib.stockNameSetsOibValue", { stockName, oibValue: value(finding.oibValue), name, otherValue: value(finding.otherValue), assignment })
}

export function TenantConflictPanel({ tenant, refreshKey = 0 }: { tenant: OibTenant; refreshKey?: number }) {
  const ui = useUiText()
  const [scan, setScan] = useState<TenantConflictScan | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [open, setOpen] = useState(false)
  const [assignedOnly, setAssignedOnly] = useState(false)
  const [kind, setKind] = useState<"conflict" | "duplicate">("conflict")
  const [query, setQuery] = useState("")
  const [page, setPage] = useState(0)
  const generation = useRef(0)
  const scanning = useRef(false)

  useEffect(() => {
    if (scanning.current) return
    const request = ++generation.current
    setLoading(true)
    void oibRequest<{ scan: TenantConflictScan | null }>({ action: "oib-conflict-scan-saved", tenantId: tenant.tenantId })
      .then(result => { if (request === generation.current) { setScan(result.scan); setError("") } })
      .catch(reason => { if (request === generation.current) setError(errorText(reason, ui("oib.theSavedConflictScanCould"))) })
      .finally(() => { if (request === generation.current) setLoading(false) })
  }, [tenant.tenantId, refreshKey])

  useEffect(() => () => { generation.current++ }, [])

  const rescan = async () => {
    const request = ++generation.current
    scanning.current = true
    setBusy(true); setLoading(false); setError("")
    try {
      const result = await oibRequest<TenantConflictScanResult>({ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId })
      if (request === generation.current) {
        if (result.saved) { setScan(result); setPage(0) }
        else setError(uiKnown(result.warning))
      }
    } catch (reason) {
      if (request === generation.current) setError(ui("oib.errorAnyPreviousSavedScan", { error: errorText(reason, ui("oib.theTenantScanFailed")) }))
    } finally {
      scanning.current = false
      if (request === generation.current) setBusy(false)
    }
  }
  const findings = scan?.findings ?? []
  const policies = new Map(scan?.policies.map(policy => [policy.key, policy]))
  const conflicts = new Set(findings.filter(finding => finding.kind === "conflict").map(finding => finding.settingId)).size
  const duplicates = new Set(findings.filter(finding => finding.kind === "duplicate").map(finding => finding.settingId)).size
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const groups = new Map<string, TenantSettingConflict[]>()
  for (const finding of findings) {
    if (finding.kind !== kind || (assignedOnly && !(assigned(policies.get(finding.oibKey)) && assigned(policies.get(finding.otherKey))))) continue
    const text = [finding.label, finding.settingId, finding.category, finding.oibValue, finding.otherValue, policies.get(finding.oibKey)?.name, policies.get(finding.otherKey)?.name].join(" ").toLowerCase()
    if (!words.every(word => text.includes(word))) continue
    const group = groups.get(finding.settingId) ?? []
    group.push(finding)
    groups.set(finding.settingId, group)
  }
  const shown = [...groups.values()].slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const review = () => { setKind(conflicts ? "conflict" : "duplicate"); setAssignedOnly(false); setPage(0); setQuery(""); setOpen(true) }

  return <div className="mt-5 border-t border-gray-100 pt-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h4 className="font-medium text-gray-900 text-balance">{ui("oib.tenantConflictScan")}</h4>
      <button type="button" className={button} onClick={() => void rescan()} disabled={busy} aria-busy={busy}>{busy ? ui("oib.scanningTenantPolicies") : scan ? ui("oib.rescanTenant") : ui("common.scanTenant")}</button>
    </div>
    <p className="mt-1 text-sm text-gray-600 text-pretty">{ui("oib.checkWhetherOtherPoliciesSet")}</p>
    {busy && <p role="status" className="mt-2 text-sm text-blue-700 text-pretty">{ui("oib.readingPoliciesAndAssignmentsLarge")}{scan && <> {ui("oib.previousResultsRemainBelowUntil")}</>}</p>}
    {error && <p role="alert" className="mt-3 rounded-2xl bg-red-50 p-3 text-sm text-red-800 text-pretty">{error}</p>}
    {loading && <p role="status" className="mt-2 text-sm text-gray-500 text-pretty">{ui("oib.loadingSavedSettingOverlaps")}</p>}
    {!scan && !loading && !error && <p className="mt-2 text-sm text-gray-500 text-pretty">{ui("oib.notScannedYetRunA")}</p>}
    {scan && <>
      <p className="mt-3 text-sm text-pretty">{ui("oib.countSettingsConflictWithOther", { count: conflicts })}, {ui("oib.countAreDuplicates", { count: duplicates })}.</p>
      <p className="mt-1 text-xs text-gray-500 text-pretty"><UiText id="common.savedScanScannedAt" values={{ scannedAt: new Date(scan.scannedAt).toLocaleString(uiLocale()) }} components={{ time: <time dateTime={scan.scannedAt} /> }} /></p>
      {!scan.policies.some(policy => policy.origin === "oib") && <p role="status" className="mt-2 text-sm text-amber-800 text-pretty">{ui("oib.theScanFoundNoDeployed")}</p>}
      {findings.length > 0 && <button type="button" className={`${button} mt-3`} onClick={review}>{ui("oib.reviewSettings")}</button>}
      <details className="mt-4 text-sm text-gray-600">
        <summary className="cursor-pointer font-medium">{ui("oib.whatThisScanCovers")}</summary>
        {scan.omittedFindings > 0 && <p className="mt-2 text-amber-800 text-pretty">{ui("oib.omittedFindingsAdditionalFindingsCould", { omittedFindings: scan.omittedFindings.toLocaleString(uiLocale()) })}</p>}
        <ul className="mt-2 list-disc space-y-1 pl-5">{scan.limitations.map(note => <li key={note}>{uiKnown(note)}</li>)}</ul>
        <ul className="mt-3 space-y-2">{scan.coverage.map(entry => <li key={entry.folder}>
          <strong className="font-medium">{uiKnown(entry.label)}</strong>: {uiKnown(entry.status)}{entry.status !== "unsupported" && <> ({ui("oib.readOfListedPoliciesRead", { read: entry.read, listed: entry.listed, settings: entry.settings })})</>}
          {!!entry.notes.length && <ul className="list-disc pl-5 text-xs">{entry.notes.map((note, index) => <li key={index}>{uiKnown(note)}</li>)}</ul>}
        </li>)}</ul>
      </details>
    </>}

    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-balance font-medium tracking-tight">{ui("oib.tenantConflictsAndDuplicates")}</DialogTitle>
          <DialogDescription className="text-pretty">{ui("oib.conflictsUseDifferentValuesDuplicates")}</DialogDescription>
        </DialogHeader>
        <FilterChips label={ui("oib.findingType")} value={kind} onChange={value => { setKind(value); setPage(0) }} options={[{ value: "conflict", label: ui("oib.conflicts"), count: conflicts }, { value: "duplicate", label: ui("oib.duplicates"), count: duplicates }]} />
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input type="checkbox" className="h-4 min-h-0 w-4" checked={assignedOnly} onChange={event => { setAssignedOnly(event.target.checked); setPage(0) }} />
          {ui("oib.assignedOnly")}
        </label>
        <SearchInput label={ui("common.searchFindings")} value={query} onChange={value => { setQuery(value); setPage(0) }} placeholder={ui("oib.policySettingOrValue")} />
        <p role="status" className="text-xs text-gray-500 text-pretty">{ui("oib.countMatchingSettings", { count: groups.size })}</p>
        <ul className="space-y-4">{shown.map(group => {
          const first = group[0]!
          return <li key={first.settingId} className="space-y-2 rounded-2xl border border-gray-200 p-4 text-[13px]">
            <SettingName settingKey={first.settingId} label={first.label} category={first.category} description={first.description} technical={
              group.map(finding => {
                const stock = policies.get(finding.oibKey)
                const other = policies.get(finding.otherKey)
                return <div key={`${finding.oibKey}:${finding.otherKey}`} className="mb-2">
                  {JSON.stringify({ oib: stock, other, values: { oib: finding.oibValue, other: finding.otherValue }, evidence: finding.evidence }, null, 2)}
                </div>
              })
            } />
            <ul className="space-y-1 text-pretty">{group.map((finding, index) => <li key={index}>{conflictSentence(finding, policies.get(finding.oibKey), policies.get(finding.otherKey))}</li>)}</ul>
            {first.category && <Link className="inline-block text-xs font-medium text-blue-700 hover:underline" to={`/portal/settings-explorer?setting=${encodeURIComponent(first.settingId)}`}>{ui("oib.openInSettingsExplorer")}</Link>}
          </li>
        })}</ul>
        {!shown.length && <p className="text-sm text-gray-500 text-pretty">{ui("oib.noSettingsMatchTheseFilters")}</p>}
        {groups.size > PAGE_SIZE && <div className="flex gap-2">
          <button type="button" className={button} disabled={page === 0} onClick={() => setPage(page - 1)}>{ui("common.previous")}</button>
          <button type="button" className={button} disabled={(page + 1) * PAGE_SIZE >= groups.size} onClick={() => setPage(page + 1)}>{ui("common.next")}</button>
        </div>}
      </DialogContent>
    </Dialog>
  </div>
}
