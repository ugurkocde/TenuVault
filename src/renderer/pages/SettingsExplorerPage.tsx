import { TenantPrompt } from "../components/TenantPrompt"
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
import { BookOpen, Copy, ExternalLink } from "lucide-react"
import { Link, useLocation, useSearchParams } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { SettingValue } from "~/components/settings/setting-display"
import { adminCenterLink, inTenant } from "../../shared/intune/admin-links"
import { EXPLORER_PAGE_SIZE, SETTING_SCOPES, settingScope, type ExplorerCatalogCategories, type ExplorerCatalogPage, type ExplorerSetting, type ExplorerTenantSettings, type ExplorerUsage, type SettingScope } from "../../shared/intune/settings-explorer"
import type { TenantConflictScanResult } from "../../shared/oib/tenant-conflicts"
import { FilterSelect, SearchInput } from "../components/FilterControls"
import { errorText, oibRequest, useOibTenant, type OibTenant } from "../components/oib/common"
import { OibMark } from "../components/oib/OibMark"

const panel = "rounded-3xl bg-card p-5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const detailPanel = `${panel} lg:sticky lg:top-[max(1.5rem,var(--tv-window-band-height,0px))] lg:max-h-[calc(100vh-max(1.5rem,var(--tv-window-band-height,0px))-1.5rem)] lg:overflow-y-auto`
const assignmentText = { assigned: "Assigned", unassigned: "Unassigned", unknown: "Assignment unknown" }

type ScanResult = Pick<TenantConflictScanResult, "scannedAt"> & (
  { saved: true } | { saved: false; warning: string }
)
interface ScanState {
  running: boolean
  result?: ScanResult
  error?: string
}

function ScopeChip({ id }: { id: string }) {
  const scope = settingScope(id)
  return scope && <span className="shrink-0 rounded-full border border-border bg-card px-1.5 text-[11px] text-foreground/80">{scope}</span>
}

function shortPath(path: string) {
  const parts = path.split(" › ")
  return parts.length > 2 ? `… › ${parts.slice(-2).join(" › ")}` : path
}

/** The value most policies set; rows that set anything else are highlighted. */
function commonValue(policies: ExplorerUsage[]) {
  const counts = new Map<string, number>()
  for (const policy of policies) for (const value of new Set(policy.values)) counts.set(value, (counts.get(value) ?? 0) + 1)
  const preferred = policies.find(policy => policy.oib)?.values[0]
  return [...counts].reduce<[string, number] | undefined>((best, entry) =>
    !best || entry[1] > best[1] || (entry[1] === best[1] && entry[0] === preferred) ? entry : best, undefined)?.[0]
}

const PLATFORM_BY_SCOPE = { Device: "windows10", User: "windows10", Apple: "macOS", Linux: "linux" } as const
const SCOPE_LABELS: Record<SettingScope, string> = { Device: "Windows device", User: "Windows user", Apple: "Apple", Linux: "Linux" }

/** A search box over the category paths, which are too many for a plain list. */
function CategoryPicker({ categories, value, onChange }: { categories: string[]; value: string; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const known = useMemo(() => new Set(categories), [categories])
  useEffect(() => setDraft(value), [value])
  return <div className="min-w-0 flex-1 basis-52">
    <input type="search" list="settings-explorer-categories" aria-label="Category" placeholder="All categories" value={draft}
      className="h-10 w-full rounded-full border border-gray-200 bg-white px-4 text-sm"
      onChange={event => {
        const next = event.target.value
        setDraft(next)
        if (!next) onChange("")
        else if (known.has(next)) onChange(next)
      }} />
    <datalist id="settings-explorer-categories">{categories.map(path => <option key={path} value={path} />)}</datalist>
  </div>
}

function relativeAge(value: string) {
  const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(value)) / 60_000)
  if (!Number.isFinite(minutes)) return "at an unknown time"
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`
  const days = Math.floor(hours / 24)
  return `${days} ${days === 1 ? "day" : "days"} ago`
}

export default function SettingsExplorerPage() {
  const { tenant } = useOibTenant()
  return <SettingsExplorer tenant={tenant} />
}

export function SettingsExplorer({ tenant }: { tenant: OibTenant | null }) {
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const urlQuery = (params.get("q") ?? "").slice(0, 200)
  const category = params.get("category") ?? ""
  const selectedId = params.get("setting") ?? ""
  const scope = SETTING_SCOPES.find(entry => entry === params.get("scope"))
  const configured = params.get("configured") === "1" && !!tenant
  const [query, setQuery] = useState(urlQuery)
  const pendingParams = useRef<{ base: URLSearchParams; next: URLSearchParams } | null>(null)
  const search = urlQuery.trim()
  const pageKey = `${search}\u0000${category}\u0000${scope ?? ""}\u0000${configured ? tenant?.tenantId : ""}`
  const [pagination, setPagination] = useState({ key: pageKey, page: 0 })
  const page = pagination.key === pageKey ? pagination.page : 0
  if (pagination.key !== pageKey) setPagination({ key: pageKey, page: 0 })
  const resultsTop = useRef<HTMLDivElement>(null)
  const queryClient = useQueryClient()
  const [tenantScans, setTenantScans] = useState<Record<string, ScanState>>({})

  const setParam = useCallback((name: "q" | "category" | "setting" | "scope" | "configured", value: string) => {
    setParams(previous => {
      // React Router uses the same params for writes made before the location updates.
      const pending = pendingParams.current
      const next = new URLSearchParams(pending?.base === params ? pending.next : previous)
      if (value) next.set(name, value)
      else next.delete(name)
      pendingParams.current = { base: params, next }
      return next
    }, { replace: true })
  }, [params, setParams])

  useLayoutEffect(() => {
    const pending = pendingParams.current
    pendingParams.current = null
    if (pending?.next.toString() !== params.toString()) setQuery(urlQuery)
  }, [location, params, urlQuery])

  useEffect(() => {
    const nextQuery = query.trim()
    if (nextQuery === urlQuery) return
    const timer = setTimeout(() => setParam("q", nextQuery), 200)
    return () => clearTimeout(timer)
  }, [query, urlQuery, setParam])

  const searchArea = useRef<HTMLElement>(null)
  const list = useRef<HTMLUListElement>(null)
  // After a page turn, focus moves into the new page so keyboard users stay in the list.
  const pendingFocus = useRef<{ at: "first" | "last"; open: boolean } | null>(null)

  function turnPage(next: number, focus: { at: "first" | "last"; open: boolean } = { at: "first", open: false }) {
    pendingFocus.current = focus
    setPagination({ key: pageKey, page: next })
    resultsTop.current?.scrollIntoView?.({ block: "nearest" })
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog']")) return
      const input = searchArea.current?.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')
      if (!input) return
      event.preventDefault()
      input.focus()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [])

  const scanState = tenant ? tenantScans[tenant.tenantId] : undefined
  async function scan() {
    if (!tenant || scanState?.running) return
    const { tenantId, appId } = tenant
    function update(state: ScanState) {
      setTenantScans(previous => ({ ...previous, [tenantId]: state }))
    }
    update({ running: true, result: scanState?.result })
    try {
      const result = await oibRequest<ScanResult>({ action: "oib-conflict-scan", tenantId, appId })
      if (result.saved) {
        const usageFilter = { queryKey: ["settings-explorer-usage", tenantId] }
        await queryClient.cancelQueries(usageFilter)
        await queryClient.invalidateQueries(usageFilter)
        await queryClient.invalidateQueries({ queryKey: ["settings-explorer-search"] })
      }
      update({ running: false, result })
    } catch (reason) {
      update({ running: false, result: scanState?.result, error: errorText(reason, "The tenant could not be scanned.") })
    }
  }

  const categoryQuery = useQuery({
    queryKey: ["settings-explorer-categories"],
    queryFn: () => oibRequest<ExplorerCatalogCategories>({ action: "settings-explorer-categories" }),
    staleTime: Infinity,
    retry: false,
  })
  const categories = categoryQuery.data?.categories ?? []
  useEffect(() => {
    if (category && categoryQuery.data?.available && !categoryQuery.data.categories.includes(category)) {
      setParam("category", "")
    }
  }, [category, categoryQuery.data, setParam])
  const selection = useQuery({
    queryKey: ["settings-explorer-get", selectedId],
    queryFn: () => oibRequest<ExplorerSetting | null>({ action: "settings-explorer-get", id: selectedId }),
    enabled: !!selectedId && selectedId.length <= 1000,
    staleTime: Infinity,
    retry: false,
  })
  const results = useQuery({
    queryKey: ["settings-explorer-search", search, category, page, scope ?? "", configured ? tenant?.tenantId : ""],
    queryFn: () => oibRequest<ExplorerCatalogPage>({
      action: "settings-explorer-search", query: search, category, page,
      ...(scope ? { scope } : {}),
      ...(configured && tenant ? { configured: true, tenantId: tenant.tenantId } : {}),
    }),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  })
  const data = results.data
  const pages = Math.ceil((data?.total ?? 0) / EXPLORER_PAGE_SIZE)
  const rows = () => [...list.current?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? []]

  useEffect(() => {
    const focus = pendingFocus.current
    if (!focus || !data || results.isPlaceholderData) return
    pendingFocus.current = null
    const all = rows()
    const row = focus.at === "first" ? all[0] : all.at(-1)
    row?.focus()
    if (focus.open) row?.click()
  }, [data, results.isPlaceholderData])

  function onListKeyDown(event: ReactKeyboardEvent<HTMLUListElement>) {
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || !data) return
    const all = rows()
    const index = all.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    event.preventDefault()
    const next = index + (event.key === "ArrowDown" ? 1 : -1)
    if (all[next]) {
      all[next].focus()
      all[next].click()
    } else if (next < 0 && data.page > 0 && !results.isFetching) turnPage(data.page - 1, { at: "last", open: true })
    else if (next >= all.length && data.page + 1 < pages && !results.isFetching) turnPage(data.page + 1, { at: "first", open: true })
  }

  return <div className="mx-auto max-w-7xl space-y-5 p-6 lg:p-8">
    <header>
      <h1 className="flex items-center gap-2 text-2xl font-medium text-balance tracking-tight leading-tight"><BookOpen className="h-6 w-6" aria-hidden="true" />Settings Explorer</h1>
      <p className="mt-1 text-sm text-muted-foreground text-pretty">Browse Intune settings and see which policies configure them.</p>
    </header>
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <section className={panel} aria-label="Catalog search" ref={searchArea}>
        <div className="flex flex-wrap gap-2" ref={resultsTop}>
          <SearchInput className="min-w-0 flex-1 basis-52 sm:w-auto" label="Search settings" value={query} onChange={value => setQuery(value.slice(0, 200))} placeholder="Search settings" />
          {categories.length > 0 && <CategoryPicker categories={categories} value={category} onChange={value => setParam("category", value)} />}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <FilterSelect label="Platform" value={scope ?? ""} onChange={value => setParam("scope", value)} options={[{ value: "", label: "All platforms" }, ...SETTING_SCOPES.map(value => ({ value, label: SCOPE_LABELS[value] }))]} />
          <label className={`flex items-center gap-2 text-sm ${tenant ? "" : "text-muted-foreground"}`} title={tenant ? undefined : "Select a tenant to use this filter."}>
            <input type="checkbox" className="h-4 min-h-0 w-4" disabled={!tenant} checked={configured} onChange={event => setParam("configured", event.target.checked ? "1" : "")} />
            Configured in tenant
          </label>
        </div>
        {results.isPending && <p className="mt-4 text-[13px] text-muted-foreground text-pretty" role="status">Loading the catalog...</p>}
        {(results.isError || categoryQuery.isError) && <p className="mt-4 text-[13px] text-red-700 dark:text-red-400 text-pretty" role="alert">
          {results.isError ? "The catalog could not be loaded." : "The categories could not be loaded."}{" "}
          <button type="button" className="text-xs underline" onClick={() => {
            if (results.isError) void results.refetch()
            if (categoryQuery.isError) void categoryQuery.refetch()
          }}>Try again</button>
        </p>}
        {data && !data.available && <p className="mt-4 text-[13px] text-muted-foreground text-pretty">The bundled catalog could not be opened.</p>}
        {data?.available && <>
          <p role="status" className="mt-3 text-xs text-muted-foreground text-pretty">{data.total ? `${data.total.toLocaleString()} ${data.total === 1 ? "setting" : "settings"}`
            : data.scanned === false ? "No saved scan of this tenant yet. Clear Configured in tenant, choose a setting, then select Scan tenant." : "No settings match your search."}</p>
          <ul ref={list} className="mt-1 divide-y divide-border" aria-busy={results.isFetching} aria-label="Settings" aria-describedby="settings-explorer-keys" onKeyDown={onListKeyDown}>
            {data.entries.map(setting => <li key={setting.id}>
              <button type="button" aria-pressed={selectedId === setting.id} className="block w-full rounded-lg px-2 py-2 text-left hover:bg-accent aria-pressed:bg-accent aria-pressed:shadow-[inset_2px_0_0_var(--primary)] focus-visible:outline focus-visible:outline-2" onClick={() => {
                queryClient.setQueryData(["settings-explorer-get", setting.id], setting)
                setParam("setting", setting.id)
              }}>
                <span className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] font-medium" title={setting.name}>{setting.name}</span>
                  <ScopeChip id={setting.id} />
                </span>
                <span className="block min-h-4 min-w-0 truncate text-xs text-muted-foreground" aria-hidden="true" title={setting.category}>{shortPath(setting.category)}</span>
                <span className="sr-only">{setting.category}</span>
              </button>
            </li>)}
          </ul>
          <p id="settings-explorer-keys" className="sr-only">Use the up and down arrow keys to move through settings. Press slash to search.</p>
          {pages > 1 && <div className="mt-3 flex items-center justify-between gap-2 text-xs">
            <Button type="button" size="sm" variant="outline" disabled={!data.page || results.isFetching} onClick={() => turnPage(data.page - 1)}>Previous</Button>
            <span>Page {data.page + 1} of {pages}</span>
            <Button type="button" size="sm" variant="outline" disabled={data.page + 1 >= pages || results.isFetching} onClick={() => turnPage(data.page + 1)}>Next</Button>
          </div>}
        </>}
      </section>
      {selection.data
        ? <SettingExplorerDetail key={selection.data.id} setting={selection.data} tenant={tenant} scanState={scanState} scan={scan} />
        : <section className={detailPanel} aria-label="Setting details">
          {!selectedId
            ? <p className="text-[13px] text-muted-foreground text-pretty">Choose a setting to see its details.</p>
            : data?.available === false || results.isError
              ? <p role="alert" className="text-[13px] text-red-700 dark:text-red-400 text-pretty">The bundled catalog could not be opened, so this setting cannot be shown.{" "}
                <button type="button" className="text-xs underline" onClick={() => {
                  void results.refetch()
                  if (selectedId.length <= 1000) void selection.refetch()
                }}>Try again</button>
              </p>
              : selection.isError
                ? <p role="alert" className="text-[13px] text-red-700 dark:text-red-400 text-pretty">The setting details could not be loaded. <button type="button" className="text-xs underline" onClick={() => void selection.refetch()}>Try again</button></p>
                : data?.available && (selection.data === null || selectedId.length > 1000)
                  ? <p className="text-[13px] text-muted-foreground text-pretty">This setting is not in the bundled catalog.</p>
                  : <p role="status" className="text-[13px] text-muted-foreground text-pretty">Loading setting details…</p>}
        </section>}
    </div>
  </div>
}

function SettingExplorerDetail({ setting, tenant, scanState, scan }: { setting: ExplorerSetting; tenant: OibTenant | null; scanState?: ScanState; scan: () => Promise<void> }) {
  const [copyStatus, setCopyStatus] = useState("")
  async function copyId() {
    try {
      await navigator.clipboard.writeText(setting.id)
      setCopyStatus("Setting ID copied.")
    } catch { setCopyStatus("Could not copy the setting ID.") }
  }
  return <section className={`${detailPanel} space-y-4`} aria-label="Setting details">
    <div>
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 break-words text-lg font-medium text-balance tracking-tight leading-tight">{setting.name}</h2>
        <ScopeChip id={setting.id} />
      </div>
      {setting.category && <p className="text-xs text-muted-foreground text-pretty">{setting.category}</p>}
      {setting.description && <p className="mt-2 whitespace-pre-wrap text-[13px] text-pretty">{setting.description}</p>}
    </div>
    {!!setting.options.length && <div>
      <h3 className="text-sm font-medium text-balance">Options</h3>
      <ul className="mt-1 list-disc pl-5 text-[13px]">{setting.options.map((option, index) => <li key={index}>{option}</li>)}</ul>
    </div>}
    <div>
      <h3 className="text-sm font-medium text-balance">Setting ID</h3>
      <div className="mt-1 flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-muted p-2 text-xs">{setting.id}</code>
        <Button type="button" variant="outline" size="sm" onClick={() => void copyId()} aria-label="Copy setting ID"><Copy className="h-4 w-4" aria-hidden="true" />Copy</Button>
      </div>
      {copyStatus && <p role="status" className="mt-1 text-xs text-muted-foreground text-pretty">{copyStatus}</p>}
    </div>
    {tenant
      ? <TenantSettingUsage tenant={tenant} settingId={setting.id} scanState={scanState} scan={scan} />
      : <section className="border-t pt-4"><h3 className="text-sm font-medium text-balance">Where this is configured in your tenant</h3><TenantPrompt description="See which policies configure this setting." /></section>}
  </section>
}

function TenantSettingUsage({ tenant, settingId, scanState, scan }: { tenant: OibTenant; settingId: string; scanState?: ScanState; scan: () => Promise<void> }) {
  const usage = useQuery({
    queryKey: ["settings-explorer-usage", tenant.tenantId, settingId],
    queryFn: () => oibRequest<ExplorerTenantSettings>({ action: "settings-explorer-usage", tenantId: tenant.tenantId, id: settingId }),
    retry: false,
  })
  const data = usage.data
  const scanning = scanState?.running ?? false
  const result = scanState?.result
  const scannedAt = data ? data.scannedAt : result?.saved ? result.scannedAt : null
  const oibPolicies = data?.policies.filter(policy => policy.oib) ?? []
  const oibValues = [...new Set(oibPolicies.flatMap(policy => policy.values))]
  return <section className="border-t pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-medium text-balance">Where this is configured in your tenant</h3>
      <Button type="button" size="sm" variant="outline" disabled={scanning} aria-busy={scanning} onClick={() => void scan()}>{scanning ? "Scanning tenant…" : scannedAt ? "Rescan" : "Scan tenant"}</Button>
    </div>
    <p className="mt-1 text-xs text-muted-foreground text-pretty">Read-only. Reads Settings Catalog and modern Endpoint Security policies from the tenant and saves the result on this device. Nothing in the tenant is changed.</p>
    {scanning && <p role="status" className="mt-2 text-[13px] text-muted-foreground text-pretty">Reading policies from the tenant. This can take a few minutes. You can keep browsing settings.</p>}
    {usage.isPending && <p role="status" className="mt-2 text-[13px] text-muted-foreground text-pretty">Loading saved policies...</p>}
    {(scanState?.error || usage.isError) && <p role="alert" className="mt-2 text-[13px] text-red-700 dark:text-red-400 text-pretty">{scanState?.error || errorText(usage.error)}</p>}
    {!scanning && !scanState?.error && result?.saved === false && <p role="status" className="mt-2 rounded-lg bg-amber-500/10 p-2 text-[13px] text-amber-800 text-pretty dark:text-amber-300">{result.warning}</p>}
    {data && !data.scannedAt && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">Scan the tenant to see where this setting is configured.</p>}
    {scannedAt && <p className="mt-2 text-xs text-muted-foreground text-pretty">Saved scan: <time dateTime={scannedAt} title={new Date(scannedAt).toLocaleString()}>{relativeAge(scannedAt)}</time></p>}
    {data?.scannedAt && <>
      <p className="mt-1 text-xs text-pretty">
        OpenIntuneBaseline: {oibPolicies.length ? <>
          set to {oibValues.map((value, index) => <Fragment key={value}>
            {index > 0 && ", "}<SettingValue value={value} />
          </Fragment>)} by {oibPolicies.length} deployed OIB {oibPolicies.length === 1 ? "policy" : "policies"}.
        </> : "no deployed OIB policy in the saved scan sets this setting."}
      </p>
      <p className="mt-1 text-xs text-muted-foreground text-pretty">Coverage shown here is limited to OIB policies deployed in this tenant when the scan ran.</p>
      {data.partial && <p className="mt-1 text-xs text-amber-800 text-pretty">Some policies could not be read or shown.</p>}
      {!!data.policies.length && <PolicyRows policies={data.policies} settingId={settingId} tenantId={tenant.tenantId} />}
      {!data.policies.length && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">No policies in the saved scan configure this setting.</p>}
    </>}
  </section>
}

function PolicyRows({ policies, settingId, tenantId }: { policies: ExplorerUsage[]; settingId: string; tenantId: string }) {
  const common = commonValue(policies)
  const differs = (policy: ExplorerUsage) => policy.values.some(value => value !== common)
  const mixed = policies.some(differs)
  const scope = settingScope(settingId)
  const platforms = scope ? PLATFORM_BY_SCOPE[scope] : "windows10"
  return <>
    {mixed && <p className="mt-2 text-xs text-amber-800 text-pretty dark:text-amber-300">These policies set different values. Rows marked Different value set something other than the most common value.</p>}
    {policies.some(policy => policy.oib) && policies.some(policy => !policy.oib) && <p className="mt-1 text-xs text-pretty"><Link className="text-blue-700 hover:underline dark:text-blue-400" to="/portal/oib">See OIB policy conflicts</Link> <span className="text-muted-foreground">for this tenant.</span></p>}
    <ul className="mt-2 max-h-80 divide-y divide-border overflow-y-auto">
      {policies.map((policy, index) => {
        const link = policy.id ? adminCenterLink(policy.folder, policy.id, { platforms }) : undefined
        const different = mixed && differs(policy)
        return <li key={`${policy.id}:${index}`} className={`py-2 pr-1 text-[13px] ${different ? "border-l-2 border-amber-500 pl-2" : ""}`}>
          <div className="flex flex-wrap justify-between gap-2">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-medium text-balance">{policy.name}</span>
              {policy.oib && <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-1.5 text-[11px] text-foreground/80" title="Deployed from OpenIntuneBaseline"><OibMark className="h-3 w-3" />OIB</span>}
            </span>
            <span className="text-xs text-muted-foreground">{assignmentText[policy.assignment]}</span>
          </div>
          <ul className="text-[13px] text-muted-foreground">{policy.values.map(value => <li key={value} className={different && value !== common ? "text-amber-800 dark:text-amber-300" : undefined}>
            <SettingValue value={value} />{different && value !== common && <span className="ml-2 text-xs">Different value</span>}
          </li>)}</ul>
          {policy.id && <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 break-all">Policy ID <code>{policy.id}</code></span>
            {link && <a className="inline-flex items-center gap-1 text-blue-700 hover:underline dark:text-blue-400" href={inTenant(link.url, tenantId)} target="_blank" rel="noreferrer">Open in Intune<ExternalLink className="h-3 w-3" aria-hidden="true" /></a>}
          </div>}
        </li>
      })}
    </ul>
  </>
}
