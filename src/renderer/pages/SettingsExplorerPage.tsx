import { type UiKey, UiText, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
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
const assignmentText = { assigned: uiSource("common.assigned"), unassigned: uiSource("common.unassigned"), unknown: uiSource("settingsExplorer.assignmentUnknown") }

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
  return scope && <span className="shrink-0 rounded-full border border-border bg-card px-1.5 text-[11px] text-foreground/80">{uiKnown(scope)}</span>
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
const SCOPE_LABELS: Record<SettingScope, string | UiKey> = { Device: uiSource("settingsExplorer.windowsDevice"), User: uiSource("settingsExplorer.windowsUser"), Apple: "Apple", Linux: "Linux" }

/** A search box over the category paths, which are too many for a plain list. */
function CategoryPicker({ categories, value, onChange }: { categories: string[]; value: string; onChange: (value: string) => void }) {
  const ui = useUiText()
  const [draft, setDraft] = useState(value)
  const known = useMemo(() => new Set(categories), [categories])
  useEffect(() => setDraft(value), [value])
  return <div className="min-w-0 flex-1 basis-52">
    <input type="search" list="settings-explorer-categories" aria-label={ui("settingsExplorer.category")} placeholder={ui("settingsExplorer.allCategories")} value={draft}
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
  if (!Number.isFinite(minutes)) return uiText("common.atAnUnknownTime")
  if (minutes < 1) return uiText("common.justNowInline")
  if (minutes < 60) return uiText("common.countMinutesAgo", { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return uiText("common.countHoursAgo", { count: hours })
  const days = Math.floor(hours / 24)
  return uiText("common.countDaysAgo", { count: days })
}

export default function SettingsExplorerPage() {
  const { tenant } = useOibTenant()
  return <SettingsExplorer tenant={tenant} />
}

export function SettingsExplorer({ tenant }: { tenant: OibTenant | null }) {
  const ui = useUiText()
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
      const input = searchArea.current?.querySelector<HTMLInputElement>('input[type="search"]')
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
      update({ running: false, result: scanState?.result, error: errorText(reason, ui("settingsExplorer.theTenantCouldNotBe")) })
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
      <h1 className="flex items-center gap-2 text-2xl font-medium text-balance tracking-tight leading-tight"><BookOpen className="h-6 w-6" aria-hidden="true" />{ui("common.settingsExplorer")}</h1>
      <p className="mt-1 text-sm text-muted-foreground text-pretty">{ui("settingsExplorer.browseIntuneSettingsAndSee")}</p>
    </header>
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <section className={panel} aria-label={ui("settingsExplorer.catalogSearch")} ref={searchArea}>
        <div className="flex flex-wrap gap-2" ref={resultsTop}>
          <SearchInput className="min-w-0 flex-1 basis-52 sm:w-auto" label={ui("common.searchSettings")} value={query} onChange={value => setQuery(value.slice(0, 200))} placeholder={ui("common.searchSettings")} />
          {categories.length > 0 && <CategoryPicker categories={categories} value={category} onChange={value => setParam("category", value)} />}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <FilterSelect label={ui("common.platform")} value={scope ?? ""} onChange={value => setParam("scope", value)} options={[{ value: "", label: ui("common.allPlatforms") }, ...SETTING_SCOPES.map(value => ({ value, label: ui(SCOPE_LABELS[value]) }))]} />
          <label className={`flex items-center gap-2 text-sm ${tenant ? "" : "text-muted-foreground"}`} title={tenant ? undefined : ui("settingsExplorer.selectATenantToUse")}>
            <input type="checkbox" className="h-4 min-h-0 w-4" disabled={!tenant} checked={configured} onChange={event => setParam("configured", event.target.checked ? "1" : "")} />
            {ui("settingsExplorer.configuredInTenant")}
          </label>
        </div>
        {results.isPending && <p className="mt-4 text-[13px] text-muted-foreground text-pretty" role="status">{ui("settingsExplorer.loadingTheCatalog")}</p>}
        {(results.isError || categoryQuery.isError) && <p className="mt-4 text-[13px] text-red-700 dark:text-red-400 text-pretty" role="alert">
          {results.isError ? ui("settingsExplorer.theCatalogCouldNotBe") : ui("settingsExplorer.theCategoriesCouldNotBe")}{" "}
          <button type="button" className="text-xs underline" onClick={() => {
            if (results.isError) void results.refetch()
            if (categoryQuery.isError) void categoryQuery.refetch()
          }}>{ui("common.tryAgain")}</button>
        </p>}
        {data && !data.available && <p className="mt-4 text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.theBundledCatalogCouldNotBe")}</p>}
        {data?.available && <>
          <p role="status" className="mt-3 text-xs text-muted-foreground text-pretty">{data.total ? ui("settingsExplorer.totalSettings", { count: data.total, total: data.total.toLocaleString(uiLocale()) })
            : data.scanned === false ? ui("settingsExplorer.noSavedScanOfThis") : ui("settingsExplorer.noSettingsMatchYourSearch")}</p>
          <ul ref={list} className="mt-1 divide-y divide-border" aria-busy={results.isFetching} aria-label={ui("common.settings")} aria-describedby="settings-explorer-keys" onKeyDown={onListKeyDown}>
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
          <p id="settings-explorer-keys" className="sr-only">{ui("settingsExplorer.useTheUpAndDown")}</p>
          {pages > 1 && <div className="mt-3 flex items-center justify-between gap-2 text-xs">
            <Button type="button" size="sm" variant="outline" disabled={!data.page || results.isFetching} onClick={() => turnPage(data.page - 1)}>{ui("common.previous")}</Button>
            <span>{ui("common.pagePageOfPages", { page: data.page + 1, pages })}</span>
            <Button type="button" size="sm" variant="outline" disabled={data.page + 1 >= pages || results.isFetching} onClick={() => turnPage(data.page + 1)}>{ui("common.next")}</Button>
          </div>}
        </>}
      </section>
      {selection.data
        ? <SettingExplorerDetail key={selection.data.id} setting={selection.data} tenant={tenant} scanState={scanState} scan={scan} />
        : <section className={detailPanel} aria-label={ui("settingsExplorer.settingDetails")}>
          {!selectedId
            ? <p className="text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.chooseASettingToSee")}</p>
            : data?.available === false || results.isError
              ? <p role="alert" className="text-[13px] text-red-700 dark:text-red-400 text-pretty"><UiText id="settingsExplorer.theBundledCatalogCouldNot" components={{ button: <button type="button" className="text-xs underline" onClick={() => {
                  void results.refetch()
                  if (selectedId.length <= 1000) void selection.refetch()
                }} /> }} />
              </p>
              : selection.isError
                ? <p role="alert" className="text-[13px] text-red-700 dark:text-red-400 text-pretty"><UiText id="settingsExplorer.theSettingDetailsCouldNot" components={{ button: <button type="button" className="text-xs underline" onClick={() => void selection.refetch()} /> }} /></p>
                : data?.available && (selection.data === null || selectedId.length > 1000)
                  ? <p className="text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.thisSettingIsNotIn")}</p>
                  : <p role="status" className="text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.loadingSettingDetails")}</p>}
        </section>}
    </div>
  </div>
}

function SettingExplorerDetail({ setting, tenant, scanState, scan }: { setting: ExplorerSetting; tenant: OibTenant | null; scanState?: ScanState; scan: () => Promise<void> }) {
  const ui = useUiText()
  const [copyStatus, setCopyStatus] = useState("")
  async function copyId() {
    try {
      await navigator.clipboard.writeText(setting.id)
      setCopyStatus(ui("settingsExplorer.settingIdCopied"))
    } catch { setCopyStatus(ui("settingsExplorer.couldNotCopyTheSetting")) }
  }
  return <section className={`${detailPanel} space-y-4`} aria-label={ui("settingsExplorer.settingDetails")}>
    <div>
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 break-words text-lg font-medium text-balance tracking-tight leading-tight">{setting.name}</h2>
        <ScopeChip id={setting.id} />
      </div>
      {setting.category && <p className="text-xs text-muted-foreground text-pretty">{setting.category}</p>}
      {setting.description && <p className="mt-2 whitespace-pre-wrap text-[13px] text-pretty">{setting.description}</p>}
    </div>
    {!!setting.options.length && <div>
      <h3 className="text-sm font-medium text-balance">{ui("common.options")}</h3>
      <ul className="mt-1 list-disc pl-5 text-[13px]">{setting.options.map((option, index) => <li key={index}>{option}</li>)}</ul>
    </div>}
    <div>
      <h3 className="text-sm font-medium text-balance">{ui("settingsExplorer.settingId")}</h3>
      <div className="mt-1 flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-muted p-2 text-xs">{setting.id}</code>
        <Button type="button" variant="outline" size="sm" onClick={() => void copyId()} aria-label={ui("settingsExplorer.copySettingId")}><Copy className="h-4 w-4" aria-hidden="true" />{ui("common.copy")}</Button>
      </div>
      {copyStatus && <p role="status" className="mt-1 text-xs text-muted-foreground text-pretty">{copyStatus}</p>}
    </div>
    {tenant
      ? <TenantSettingUsage tenant={tenant} settingId={setting.id} scanState={scanState} scan={scan} />
      : <section className="border-t pt-4"><h3 className="text-sm font-medium text-balance">{ui("settingsExplorer.whereThisIsConfiguredIn")}</h3><TenantPrompt description={ui("settingsExplorer.seeWhichPoliciesConfigureThis")} /></section>}
  </section>
}

function TenantSettingUsage({ tenant, settingId, scanState, scan }: { tenant: OibTenant; settingId: string; scanState?: ScanState; scan: () => Promise<void> }) {
  const ui = useUiText()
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
      <h3 className="text-sm font-medium text-balance">{ui("settingsExplorer.whereThisIsConfiguredIn")}</h3>
      <Button type="button" size="sm" variant="outline" disabled={scanning} aria-busy={scanning} onClick={() => void scan()}>{scanning ? ui("settingsExplorer.scanningTenant") : scannedAt ? ui("settingsExplorer.rescan") : ui("common.scanTenant")}</Button>
    </div>
    <p className="mt-1 text-xs text-muted-foreground text-pretty">{ui("settingsExplorer.readOnlyReadsSettingsCatalog")}</p>
    {scanning && <p role="status" className="mt-2 text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.readingPoliciesFromTheTenant")}</p>}
    {usage.isPending && <p role="status" className="mt-2 text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.loadingSavedPolicies")}</p>}
    {(scanState?.error || usage.isError) && <p role="alert" className="mt-2 text-[13px] text-red-700 dark:text-red-400 text-pretty">{scanState?.error || errorText(usage.error)}</p>}
    {!scanning && !scanState?.error && result?.saved === false && <p role="status" className="mt-2 rounded-lg bg-amber-500/10 p-2 text-[13px] text-amber-800 text-pretty dark:text-amber-300">{uiKnown(result.warning)}</p>}
    {data && !data.scannedAt && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.scanTheTenantToSee")}</p>}
    {scannedAt && <p className="mt-2 text-xs text-muted-foreground text-pretty"><UiText id="common.savedScanScannedAt" values={{ scannedAt: relativeAge(scannedAt) }} components={{ time: <time dateTime={scannedAt} title={new Date(scannedAt).toLocaleString(uiLocale())} /> }} /></p>}
    {data?.scannedAt && <>
      <p className="mt-1 text-xs text-pretty">
        {oibPolicies.length
          ? <UiText id="settingsExplorer.openintunebaselineSetToValuesBy" values={{ count: oibPolicies.length, values: oibValues.map((value, index) => <Fragment key={value}>
              {index > 0 && ", "}<SettingValue value={value} />
            </Fragment>) }} />
          : ui("settingsExplorer.openintunebaselineNoDeployedOibPolicy")}
      </p>
      <p className="mt-1 text-xs text-muted-foreground text-pretty">{ui("settingsExplorer.coverageShownHereIsLimited")}</p>
      {data.partial && <p className="mt-1 text-xs text-amber-800 text-pretty">{ui("settingsExplorer.somePoliciesCouldNotBe")}</p>}
      {!!data.policies.length && <PolicyRows policies={data.policies} settingId={settingId} tenantId={tenant.tenantId} />}
      {!data.policies.length && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">{ui("settingsExplorer.noPoliciesInTheSaved")}</p>}
    </>}
  </section>
}

function PolicyRows({ policies, settingId, tenantId }: { policies: ExplorerUsage[]; settingId: string; tenantId: string }) {
  const ui = useUiText()
  const common = commonValue(policies)
  const differs = (policy: ExplorerUsage) => policy.values.some(value => value !== common)
  const mixed = policies.some(differs)
  const scope = settingScope(settingId)
  const platforms = scope ? PLATFORM_BY_SCOPE[scope] : "windows10"
  return <>
    {mixed && <p className="mt-2 text-xs text-amber-800 text-pretty dark:text-amber-300">{ui("settingsExplorer.thesePoliciesSetDifferentValues")}</p>}
    {policies.some(policy => policy.oib) && policies.some(policy => !policy.oib) && <p className="mt-1 text-xs text-pretty"><UiText id="settingsExplorer.seeOibPolicyConflictsFor" components={{ a: <Link className="text-blue-700 hover:underline dark:text-blue-400" to="/portal/oib" />, span: <span className="text-muted-foreground" /> }} /></p>}
    <ul className="mt-2 max-h-80 divide-y divide-border overflow-y-auto">
      {policies.map((policy, index) => {
        const link = policy.id ? adminCenterLink(policy.folder, policy.id, { platforms }) : undefined
        const different = mixed && differs(policy)
        return <li key={`${policy.id}:${index}`} className={`py-2 pr-1 text-[13px] ${different ? "border-l-2 border-amber-500 pl-2" : ""}`}>
          <div className="flex flex-wrap justify-between gap-2">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-medium text-balance">{policy.name}</span>
              {policy.oib && <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-1.5 text-[11px] text-foreground/80" title={ui("settingsExplorer.deployedFromOpenintunebaseline")}><OibMark className="h-3 w-3" />{ui("settingsExplorer.oib")}</span>}
            </span>
            <span className="text-xs text-muted-foreground">{ui(assignmentText[policy.assignment])}</span>
          </div>
          <ul className="text-[13px] text-muted-foreground">{policy.values.map(value => <li key={value} className={different && value !== common ? "text-amber-800 dark:text-amber-300" : undefined}>
            <SettingValue value={value} />{different && value !== common && <span className="ml-2 text-xs">{ui("settingsExplorer.differentValue")}</span>}
          </li>)}</ul>
          {policy.id && <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 break-all"><UiText id="settingsExplorer.policyIdPolicyId" values={{ policyId: policy.id }} components={{ code: <code /> }} /></span>
            {link && <a className="inline-flex items-center gap-1 text-blue-700 hover:underline dark:text-blue-400" href={inTenant(link.url, tenantId)} target="_blank" rel="noreferrer">{ui("settingsExplorer.openInIntune")}<ExternalLink className="h-3 w-3" aria-hidden="true" /></a>}
          </div>}
        </li>
      })}
    </ul>
  </>
}
