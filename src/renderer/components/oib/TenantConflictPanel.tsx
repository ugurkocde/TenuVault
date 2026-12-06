import { SettingName } from "~/components/settings/setting-display"
import { parseSettingValue, settingValueText } from "../../../shared/intune/setting-display"
import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { type ConflictPolicy, type TenantConflictScan, type TenantConflictScanResult, type TenantSettingConflict } from "../../../shared/oib/tenant-conflicts"
import { FilterChips, SearchInput } from "../FilterControls"
import { button, errorText, oibRequest, type OibTenant } from "./common"

const PAGE_SIZE = 50
const assigned = (policy?: ConflictPolicy) => policy?.assignments.state === "assigned"

export function conflictSentence(finding: TenantSettingConflict, stock?: ConflictPolicy, other?: ConflictPolicy): string {
  const name = other?.name ?? "another policy"
  const stockName = stock?.name ? `'${stock.name}'` : "OIB"
  const value = (text: string) => settingValueText(parseSettingValue(text), finding.settingId)
  const sharedTargets = ["All devices", "All users"].filter(target => finding.evidence.includes(`Both include ${target}.`))
  const assignment = sharedTargets.length ? `both include ${sharedTargets.join(" and ")}`
    : finding.risk === "overlapping" ? "both include the same group"
      : finding.risk === "unconfirmed" ? "both are assigned and their targets may overlap"
        : finding.risk === "inactive" ? "at least one is unassigned" : "assignment status is unknown"
  return finding.kind === "duplicate"
    ? `Also set to the same value (${value(finding.oibValue)}) in '${name}' as in ${stockName} (${assignment}).`
    : `${stockName} sets ${value(finding.oibValue)} and '${name}' sets ${value(finding.otherValue)} (${assignment}).`
}

export function TenantConflictPanel({ tenant, refreshKey = 0 }: { tenant: OibTenant; refreshKey?: number }) {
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
      .catch(reason => { if (request === generation.current) setError(errorText(reason, "The saved conflict scan could not be loaded.")) })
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
        else setError(result.warning)
      }
    } catch (reason) {
      if (request === generation.current) setError(`${errorText(reason, "The tenant scan failed.")} Any previous saved scan remains unchanged.`)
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
      <h4 className="font-medium text-gray-900 text-balance">Tenant conflict scan</h4>
      <button type="button" className={button} onClick={() => void rescan()} disabled={busy} aria-busy={busy}>{busy ? "Scanning tenant policies..." : scan ? "Rescan tenant" : "Scan tenant"}</button>
    </div>
    <p className="mt-1 text-sm text-gray-600 text-pretty">Check whether other policies set the same settings as your deployed OIB policies. The scan is read-only.</p>
    {busy && <p role="status" className="mt-2 text-sm text-blue-700 text-pretty">Reading policies and assignments. Large tenants can take several minutes.{scan ? " Previous results remain below until the scan finishes." : ""}</p>}
    {error && <p role="alert" className="mt-3 rounded-2xl bg-red-50 p-3 text-sm text-red-800 text-pretty">{error}</p>}
    {loading && <p role="status" className="mt-2 text-sm text-gray-500 text-pretty">Loading saved setting overlaps...</p>}
    {!scan && !loading && !error && <p className="mt-2 text-sm text-gray-500 text-pretty">Not scanned yet. Run a scan to check for potential conflicts and duplicate settings.</p>}
    {scan && <>
      <p className="mt-3 text-sm text-pretty">{conflicts} {conflicts === 1 ? "setting conflicts" : "settings conflict"} with other policies, {duplicates} {duplicates === 1 ? "is a duplicate" : "are duplicates"}.</p>
      <p className="mt-1 text-xs text-gray-500 text-pretty">Saved scan: <time dateTime={scan.scannedAt}>{new Date(scan.scannedAt).toLocaleString()}</time></p>
      {!scan.policies.some(policy => policy.origin === "oib") && <p role="status" className="mt-2 text-sm text-amber-800 text-pretty">The scan found no deployed OIB policies to compare. For older deployments, compare policies in Manage and scan again.</p>}
      {findings.length > 0 && <button type="button" className={`${button} mt-3`} onClick={review}>Review settings</button>}
      <details className="mt-4 text-sm text-gray-600">
        <summary className="cursor-pointer font-medium">What this scan covers</summary>
        {scan.omittedFindings > 0 && <p className="mt-2 text-amber-800 text-pretty">{scan.omittedFindings.toLocaleString()} additional findings could not be shown.</p>}
        <ul className="mt-2 list-disc space-y-1 pl-5">{scan.limitations.map(note => <li key={note}>{note}</li>)}</ul>
        <ul className="mt-3 space-y-2">{scan.coverage.map(entry => <li key={entry.folder}>
          <strong className="font-medium">{entry.label}</strong>: {entry.status}{entry.status !== "unsupported" && ` (${entry.read} of ${entry.listed} policies read, ${entry.settings} comparable settings)`}
          {!!entry.notes.length && <ul className="list-disc pl-5 text-xs">{entry.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
        </li>)}</ul>
      </details>
    </>}

    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-balance font-medium tracking-tight">Tenant conflicts and duplicates</DialogTitle>
          <DialogDescription className="text-pretty">Conflicts use different values. Duplicates use the same value. Check the assignments to see which devices or users may be affected.</DialogDescription>
        </DialogHeader>
        <FilterChips label="Finding type" value={kind} onChange={value => { setKind(value); setPage(0) }} options={[{ value: "conflict", label: "Conflicts", count: conflicts }, { value: "duplicate", label: "Duplicates", count: duplicates }]} />
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input type="checkbox" className="h-4 min-h-0 w-4" checked={assignedOnly} onChange={event => { setAssignedOnly(event.target.checked); setPage(0) }} />
          Assigned only
        </label>
        <SearchInput label="Search findings" value={query} onChange={value => { setQuery(value); setPage(0) }} placeholder="Policy, setting or value" />
        <p role="status" className="text-xs text-gray-500 text-pretty">{groups.size} matching {groups.size === 1 ? "setting" : "settings"}.</p>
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
            {first.category && <Link className="inline-block text-xs font-medium text-blue-700 hover:underline" to={`/portal/settings-explorer?setting=${encodeURIComponent(first.settingId)}`}>Open in Settings Explorer</Link>}
          </li>
        })}</ul>
        {!shown.length && <p className="text-sm text-gray-500 text-pretty">No settings match these filters.</p>}
        {groups.size > PAGE_SIZE && <div className="flex gap-2">
          <button type="button" className={button} disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <button type="button" className={button} disabled={(page + 1) * PAGE_SIZE >= groups.size} onClick={() => setPage(page + 1)}>Next</button>
        </div>}
      </DialogContent>
    </Dialog>
  </div>
}
