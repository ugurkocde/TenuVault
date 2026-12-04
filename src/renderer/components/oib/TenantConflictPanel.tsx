import { useEffect, useRef, useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { CONFLICT_RISKS, type ConflictAssignments, type ConflictPolicy, type ConflictRisk, type TenantConflictScan } from "../../../shared/oib/tenant-conflicts"
import { FilterChips, SearchInput } from "../FilterControls"
import { button, errorText, oibRequest, type OibTenant } from "./common"

const PAGE_SIZE = 50
const RISKS = Object.keys(CONFLICT_RISKS) as ConflictRisk[]

export function TenantConflictPanel({ tenant, refreshKey = 0 }: { tenant: OibTenant; refreshKey?: number }) {
  const [scan, setScan] = useState<TenantConflictScan | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [open, setOpen] = useState(false)
  const [risk, setRisk] = useState<ConflictRisk | "all">("all")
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
      const result = await oibRequest<TenantConflictScan>({ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId })
      if (request === generation.current) { setScan(result); setPage(0) }
    } catch (reason) {
      if (request === generation.current) setError(`${errorText(reason, "The tenant scan failed.")} Any previous saved scan remains unchanged.`)
    } finally {
      scanning.current = false
      if (request === generation.current) setBusy(false)
    }
  }
  const findings = scan?.findings ?? []
  const policies = new Map(scan?.policies.map(policy => [policy.key, policy]))
  const conflicts = findings.filter(finding => finding.kind === "conflict").length
  const duplicates = findings.length - conflicts
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const filtered = findings.filter(finding => finding.kind === kind && (risk === "all" || finding.risk === risk) && words.every(word => [
    finding.label, finding.settingId, finding.category, finding.oibValue, finding.otherValue,
    policies.get(finding.oibKey)?.name, policies.get(finding.otherKey)?.name,
  ].join(" ").toLowerCase().includes(word)))
  const shown = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const incomplete = scan?.coverage.filter(entry => entry.status === "partial" || entry.status === "unreadable") ?? []
  const unsupported = scan?.coverage.filter(entry => entry.status === "unsupported") ?? []
  const review = (selectedRisk: ConflictRisk | "all") => { setRisk(selectedRisk); setPage(0); setQuery(""); setOpen(true) }

  return <div className="mt-5 border-t border-gray-100 pt-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h4 className="font-medium text-gray-900">Non-OIB setting overlaps</h4>
      <button type="button" className={button} onClick={() => void rescan()} disabled={busy} aria-busy={busy}>{busy ? "Scanning tenant policies..." : scan ? "Rescan tenant" : "Scan tenant"}</button>
    </div>
    <p className="mt-1 text-sm text-gray-600">Compare non-OIB policies with actual settings in deployed OIB policies. Scanning reads Microsoft Graph; opening this page or Refresh only loads the saved result. Nothing is changed in the tenant.</p>
    {busy && <p role="status" className="mt-2 text-sm text-blue-700">Reading policies and assignments. Large tenants can take several minutes.{scan ? " Previous results remain below until the scan finishes." : ""}</p>}
    {error && <p role="alert" className="mt-3 rounded-2xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    {loading && <p role="status" className="mt-2 text-sm text-gray-500">Loading saved setting overlaps...</p>}
    {!scan && !loading && !error && <p className="mt-2 text-sm text-gray-500">Not scanned yet. Run a scan to check for potential conflicts and duplicate settings.</p>}
    {scan && <>
      <p className="mt-3 text-xs text-gray-500">Saved scan: <time dateTime={scan.scannedAt}>{new Date(scan.scannedAt).toLocaleString()}</time>. {scan.policies.filter(policy => policy.origin === "oib").length} OIB policies and {scan.policies.filter(policy => policy.origin === "other").length} non-OIB policies read. Counts are setting/policy pairs, not affected devices.</p>
      {!scan.policies.some(policy => policy.origin === "oib") && <p role="status" className="mt-2 text-sm text-amber-800">No deployed OIB policies were identified among the policies read. This is not a clean conflict assessment. Older policies without OIBIDs can be identified by comparing them in Manage first.</p>}
      {incomplete.length > 0 && <p role="status" className="mt-2 text-sm text-amber-800">Partial coverage: {incomplete.length} policy types have unreadable data or settings that were not compared. Review coverage below.</p>}
      {scan.omittedFindings > 0 && <p role="status" className="mt-2 text-sm text-amber-800">{scan.omittedFindings} additional setting/policy pairs are not retained. Counts and review cover only the {findings.length} retained pairs.</p>}
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {RISKS.map(entry => <button key={entry} type="button" className="rounded-2xl border border-gray-200 p-3 text-left hover:bg-gray-50" onClick={() => review(entry)}>
          <span className="block text-sm font-medium text-gray-900">{CONFLICT_RISKS[entry]}</span>
          <span className="block text-xs text-gray-600">{findings.filter(finding => finding.risk === entry && finding.kind === "conflict").length} potential conflicts · {findings.filter(finding => finding.risk === entry && finding.kind === "duplicate").length} duplicates</span>
        </button>)}
      </div>
      <button type="button" className={`${button} mt-3`} onClick={() => review("all")}>Review setting overlaps ({findings.length})</button>
      {!findings.length && scan.policies.some(policy => policy.origin === "oib") && <p className="mt-2 text-sm text-gray-600">No overlaps found within the settings successfully compared. Unsupported and unreadable coverage is not assessed.</p>}
      <details className="mt-4 text-sm text-gray-600">
        <summary className="cursor-pointer font-medium">Coverage and limitations ({incomplete.length} incomplete, {unsupported.length} unsupported types)</summary>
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
          <DialogTitle>Tenant setting overlaps</DialogTitle>
          <DialogDescription>Potential conflicts use different values; duplicates use identical values. Assignment evidence does not establish effective device overlap. These findings do not block deployment.</DialogDescription>
        </DialogHeader>
        <FilterChips label="Overlap kind" value={kind} onChange={value => { setKind(value); setPage(0) }} options={[{ value: "conflict", label: "Potential conflicts", count: conflicts }, { value: "duplicate", label: "Duplicates", count: duplicates }]} />
        <label className="text-sm text-gray-600">Assignment category
          <select className="ml-2 max-w-full rounded-full border border-gray-200 bg-white px-3 py-2" value={risk} onChange={event => { setRisk(event.target.value as ConflictRisk | "all"); setPage(0) }}>
            <option value="all">All categories</option>
            {RISKS.map(entry => <option key={entry} value={entry}>{CONFLICT_RISKS[entry]}</option>)}
          </select>
        </label>
        <SearchInput label="Search setting overlaps" value={query} onChange={value => { setQuery(value); setPage(0) }} placeholder="Policy, setting, ID or value" />
        <p role="status" className="text-xs text-gray-500">{filtered.length} matching setting/policy pairs{filtered.length > PAGE_SIZE ? `; showing ${page * PAGE_SIZE + 1}-${Math.min((page + 1) * PAGE_SIZE, filtered.length)}` : ""}.</p>
        <ul className="space-y-4">{shown.map((finding, index) => <li key={`${page}:${index}`} className="rounded-2xl border border-gray-200 p-4 text-sm">
          <h4 className="font-medium text-gray-900">{finding.label}</h4>
          {finding.category && <p className="text-xs text-gray-500">{finding.category}</p>}
          <p className="break-all font-mono text-xs text-gray-500">{finding.settingId}</p>
          <p className="mt-2 font-medium text-gray-700">{CONFLICT_RISKS[finding.risk]}</p>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <PolicyEvidence policy={policies.get(finding.oibKey)} label="Deployed OIB" value={finding.oibValue} />
            <PolicyEvidence policy={policies.get(finding.otherKey)} label="Non-OIB" value={finding.otherValue} />
          </div>
          <ul className="mt-3 list-disc pl-5 text-xs text-gray-600">{finding.evidence.map(note => <li key={note}>{note}</li>)}</ul>
        </li>)}</ul>
        {!shown.length && <p className="text-sm text-gray-500">No setting overlaps match these filters.</p>}
        {filtered.length > PAGE_SIZE && <div className="flex gap-2">
          <button type="button" className={button} disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <button type="button" className={button} disabled={(page + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(page + 1)}>Next</button>
        </div>}
      </DialogContent>
    </Dialog>
  </div>
}

function AssignmentEvidence({ assignments }: { assignments: ConflictAssignments }) {
  return <div className="mt-2 text-xs text-gray-600">
    <p>Assignments: {assignments.state}{assignments.error ? ` - ${assignments.error}` : ""}</p>
    <ul>{assignments.targets.map((target, index) => <li key={index} className="break-words">
      {target.kind === "all-devices" ? "All devices" : target.kind === "all-users" ? "All users" : target.kind === "exclude" ? "Excluded group" : target.kind === "group" ? "Group" : "Unsupported target"}{target.id ? `: ${target.id}` : ""}
      {target.filterId ? `; ${target.filterMode} filter: ${target.filterId}` : ""}{target.inherited ? "; policy set" : ""}
    </li>)}</ul>
  </div>
}

function PolicyEvidence({ policy, label, value }: { policy: ConflictPolicy | undefined; label: string; value: string }) {
  return <div className="min-w-0 rounded-xl bg-gray-50 p-3">
    <p className="text-xs text-gray-500">{label}</p>
    <p className="break-words font-medium text-gray-900">{policy?.name ?? "Policy details unavailable"}</p>
    <p className="break-all text-xs text-gray-500">{policy?.folder} · {policy?.id}</p>
    <p className="mt-2 whitespace-pre-wrap break-words text-gray-900">Value: {value}</p>
    {policy && <><p className="mt-2 text-xs text-gray-500">{policy.identity}</p><AssignmentEvidence assignments={policy.assignments} /></>}
  </div>
}
