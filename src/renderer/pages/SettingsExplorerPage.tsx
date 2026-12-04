import { useEffect, useState } from "react"
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
import { BookOpen, Copy } from "lucide-react"
import { Button } from "~/components/ui/button"
import { SettingValue } from "~/components/settings/setting-display"
import { EXPLORER_PAGE_SIZE, type ExplorerCatalogPage, type ExplorerSetting, type ExplorerTenantSettings } from "../../shared/intune/settings-explorer"
import type { TenantConflictScanResult } from "../../shared/oib/tenant-conflicts"
import { FilterSelect, SearchInput } from "../components/FilterControls"
import { errorText, oibRequest, useOibTenant, type OibTenant } from "../components/oib/common"

const panel = "rounded-3xl bg-card p-5 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const assignmentText = { assigned: "Assigned", unassigned: "Unassigned", unknown: "Assignment unknown" }

export default function SettingsExplorerPage() {
  const { tenant } = useOibTenant()
  return <SettingsExplorer tenant={tenant} />
}

export function SettingsExplorer({ tenant }: { tenant: OibTenant | null }) {
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState("")
  const [category, setCategory] = useState("")
  const [page, setPage] = useState(0)
  const [selection, setSelection] = useState<ExplorerSetting>()
  useEffect(() => {
    const nextSearch = query.trim()
    if (nextSearch === search) return
    const timer = setTimeout(() => { setSearch(nextSearch); setPage(0) }, 200)
    return () => clearTimeout(timer)
  }, [query, search])

  const results = useQuery({
    queryKey: ["settings-explorer-search", search, category, page],
    queryFn: () => oibRequest<ExplorerCatalogPage>({ action: "settings-explorer-search", query: search, category, page }),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  })
  const data = results.data
  const pages = Math.ceil((data?.total ?? 0) / EXPLORER_PAGE_SIZE)

  return <main className="mx-auto max-w-7xl space-y-5 p-6 lg:p-8">
    <header>
      <h1 className="flex items-center gap-2 text-2xl font-medium text-balance tracking-tight leading-tight"><BookOpen className="h-6 w-6" aria-hidden="true" />Settings Explorer</h1>
      <p className="mt-1 text-sm text-muted-foreground text-pretty">Browse Intune settings and see which policies configure them.</p>
    </header>
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <section className={panel} aria-label="Catalog search">
        <div className="flex flex-wrap gap-2">
          <SearchInput className="min-w-0 flex-1 basis-52 sm:w-auto" label="Search settings" value={query} onChange={value => setQuery(value.slice(0, 200))} placeholder="Search settings" />
          {data?.categories.length ? <div className="min-w-0 max-w-full sm:max-w-[45%] [&>select]:max-w-full"><FilterSelect label="Category" value={category} onChange={value => { setCategory(value); setPage(0) }} options={[{ value: "", label: "All categories" }, ...data.categories.map(path => ({ value: path, label: path }))]} /></div> : null}
        </div>
        {results.isPending && <p className="mt-4 text-[13px] text-muted-foreground text-pretty" role="status">Loading the catalog...</p>}
        {results.isError && <p className="mt-4 text-[13px] text-red-700 text-pretty" role="alert">The catalog could not be loaded. <button className="underline" onClick={() => void results.refetch()}>Try again</button></p>}
        {data && !data.available && <p className="mt-4 text-[13px] text-muted-foreground text-pretty">The bundled catalog could not be opened.</p>}
        {data?.available && <>
          <p role="status" className="mt-3 text-xs text-muted-foreground text-pretty">{data.total ? `${data.total.toLocaleString()} ${data.total === 1 ? "setting" : "settings"}` : "No settings match your search."}</p>
          <ul className="mt-1 max-h-[34rem] divide-y divide-border overflow-y-auto" aria-busy={results.isFetching}>
            {data.entries.map(setting => <li key={setting.id}>
              <button type="button" aria-pressed={selection?.id === setting.id} className="block w-full rounded-lg px-2 py-2 text-left hover:bg-accent aria-pressed:bg-accent focus-visible:outline focus-visible:outline-2" onClick={() => setSelection(setting)}>
                <span className="block break-words text-[13px] font-medium">{setting.name}</span>
                {setting.category && <span className="block text-xs text-muted-foreground">{setting.category}</span>}
                {setting.description && <span className="block line-clamp-2 text-pretty text-xs text-muted-foreground">{setting.description}</span>}
              </button>
            </li>)}
          </ul>
          {pages > 1 && <div className="mt-3 flex items-center justify-between gap-2 text-xs">
            <Button type="button" size="sm" variant="outline" disabled={!data.page || results.isFetching} onClick={() => setPage(data.page - 1)}>Previous</Button>
            <span>Page {data.page + 1} of {pages}</span>
            <Button type="button" size="sm" variant="outline" disabled={data.page + 1 >= pages || results.isFetching} onClick={() => setPage(data.page + 1)}>Next</Button>
          </div>}
        </>}
      </section>
      {selection ? <SettingExplorerDetail key={selection.id} setting={selection} tenant={tenant} /> : <section className={panel}><p className="text-[13px] text-muted-foreground text-pretty">Choose a setting to see its details.</p></section>}
    </div>
  </main>
}

function SettingExplorerDetail({ setting, tenant }: { setting: ExplorerSetting; tenant: OibTenant | null }) {
  const [copyStatus, setCopyStatus] = useState("")
  async function copyId() {
    try {
      await navigator.clipboard.writeText(setting.id)
      setCopyStatus("Setting ID copied.")
    } catch { setCopyStatus("Could not copy the setting ID.") }
  }
  return <section className={`${panel} space-y-4`} aria-label="Setting details">
    <div>
      <h2 className="break-words text-lg font-medium text-balance tracking-tight leading-tight">{setting.name}</h2>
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
      ? <TenantSettingUsage key={tenant.tenantId} tenant={tenant} settingId={setting.id} />
      : <section className="border-t pt-4"><h3 className="text-sm font-medium text-balance">Where this is configured in your tenant</h3><p className="mt-2 text-[13px] text-muted-foreground text-pretty">Connect or select a tenant to see its policies.</p></section>}
  </section>
}

function TenantSettingUsage({ tenant, settingId }: { tenant: OibTenant; settingId: string }) {
  const queryClient = useQueryClient()
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState("")
  const usage = useQuery({
    queryKey: ["settings-explorer-usage", tenant.tenantId, settingId],
    queryFn: () => oibRequest<ExplorerTenantSettings>({ action: "settings-explorer-usage", tenantId: tenant.tenantId, id: settingId }),
    retry: false,
  })
  async function scan() {
    setScanning(true)
    setError("")
    try {
      const result = await oibRequest<TenantConflictScanResult>({ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId })
      if (result.saved) await queryClient.invalidateQueries({ queryKey: ["settings-explorer-usage", tenant.tenantId] })
      else setError(result.warning)
    } catch (reason) { setError(errorText(reason, "The tenant could not be scanned.")) }
    finally { setScanning(false) }
  }
  const data = usage.data
  return <section className="border-t pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-medium text-balance">Where this is configured in your tenant</h3>
      <Button type="button" size="sm" variant="outline" disabled={scanning} onClick={() => void scan()}>{scanning ? "Scanning tenant..." : "Scan tenant"}</Button>
    </div>
    <p className="mt-1 text-xs text-muted-foreground text-pretty">Settings Catalog and modern Endpoint Security policies</p>
    {usage.isPending && <p role="status" className="mt-2 text-[13px] text-muted-foreground text-pretty">Loading saved policies...</p>}
    {(error || usage.isError) && <p role="alert" className="mt-2 text-[13px] text-red-700 text-pretty">{error || errorText(usage.error)}</p>}
    {data && !data.scannedAt && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">Scan the tenant to see where this setting is configured.</p>}
    {data?.scannedAt && <>
      <p className="mt-2 text-xs text-muted-foreground text-pretty">Saved scan: <time dateTime={data.scannedAt}>{new Date(data.scannedAt).toLocaleString()}</time></p>
      {data.partial && <p className="mt-1 text-xs text-amber-800 text-pretty">Some policies could not be read or shown.</p>}
      {!!data.policies.length && <ul className="mt-2 max-h-80 divide-y divide-border overflow-y-auto">
        {data.policies.map((policy, index) => <li key={index} className="py-2 text-[13px]">
          <div className="flex flex-wrap justify-between gap-2">
            <span className="text-[13px] font-medium text-balance">{policy.name}</span>
            <span className="text-xs text-muted-foreground">{assignmentText[policy.assignment]}</span>
          </div>
          <ul className="text-[13px] text-muted-foreground">{policy.values.map(value => <li key={value}><SettingValue value={value} /></li>)}</ul>
        </li>)}
      </ul>}
      {!data.policies.length && <p className="mt-2 text-[13px] text-muted-foreground text-pretty">No policies in the saved scan configure this setting.</p>}
    </>}
  </section>
}
