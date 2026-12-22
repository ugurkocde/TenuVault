import { UiText, uiText, useUiText } from "@desktop/lib/i18n"
import { SettingName } from "~/components/settings/setting-display"
import { useState, type ReactNode } from "react"
import { ChevronDown, ChevronRight, ExternalLink, LoaderCircle } from "lucide-react"
import type { OibPolicyChanges, OibPolicySettings, OibSettingRow } from "../../../shared/oib/policy-settings"
import type { OibCatalog, OibPlatform } from "../../../shared/oib/types"
import { SearchInput } from "../FilterControls"
import { errorText, oibRequest, versionLabel, type OibTenant } from "./common"

/**
 * "Show settings" for an OIB policy before it is deployed, and "Show what changes" for a tenant
 * policy an OIB update would replace in place. Both only read: the pack from this device, setting
 * names from the Settings Catalog TenuVault downloads (or the tenant, for settings it does not
 * list), and the tenant for the current policy.
 */

/** The OIB docs page of each platform, which explains why the baseline sets what it sets. */
const DOCS: Partial<Record<OibPlatform, string>> = { windows: "windows", macos: "macos", win365: "windows365", byod: "byod", ios: "ios" }
const docsUrl = (platform: OibPlatform) => `https://docs.openintunebaseline.com/${DOCS[platform] ? `platforms/${DOCS[platform]}/` : ""}`

/** Loaded settings by tenant, commit and policy; the pack content of a commit never changes. */
const settingsCache = new Map<string, OibPolicySettings>()
const CACHE_SIZE = 50

const request = (tenant: OibTenant, catalog: OibCatalog, extra: object) => ({
  tenantId: tenant.tenantId, appId: tenant.appId, platform: catalog.platform, commit: catalog.commit, ...(catalog.tag ? { tag: catalog.tag } : {}), ...extra,
})

/**
 * A toggle that loads its content when it opens: the first time, or every time with `reload`
 * (for content read from the tenant, which can change between opens).
 */
function useOnDemand<T>(load: () => Promise<T>, initial?: T, reload = false) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<T | undefined>(initial)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  async function fetchData() {
    setLoading(true); setError("")
    try { setData(await load()) } catch (e) { setError(errorText(e, uiText("oib.theSettingsCouldNotBe"))) } finally { setLoading(false) }
  }
  function toggle() {
    const next = !open
    setOpen(next)
    if (!next || loading) return
    if (reload) { setData(undefined); void fetchData() } else if (data === undefined) void fetchData()
  }
  return { open, data, error, loading, toggle, retry: fetchData }
}

function Toggle({ open, onClick, children }: { open: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" aria-expanded={open} onClick={onClick} className="inline-flex items-center gap-1 rounded-full text-xs font-medium text-blue-700 hover:underline">
    {open ? <ChevronDown className="h-3 w-3" aria-hidden="true" /> : <ChevronRight className="h-3 w-3" aria-hidden="true" />}{children}
  </button>
}

function Loading({ text }: { text: string }) {
  return <p role="status" className="mt-2 flex items-center gap-2 text-xs text-gray-600 text-pretty"><LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />{text}</p>
}

function Failure({ error, onRetry }: { error: string; onRetry: () => void }) {
  const ui = useUiText()
  return <p role="alert" className="mt-2 text-xs text-red-700 text-pretty">{error} <button type="button" className="font-medium underline" onClick={onRetry}>{ui("common.retry")}</button></p>
}

const NamesNote = ({ onRetry }: { onRetry: () => void }) => {
  return <p className="mt-2 text-xs text-gray-600 text-pretty"><UiText id="oib.someSettingsAreNotIn" components={{ button: <button type="button" className="font-medium underline" onClick={onRetry} /> }} /></p>
}

const Lines = ({ lines }: { lines: string[] }) => <span className="block whitespace-pre-wrap break-words">{lines.join("\n")}</span>

const SettingCaption = ({ row }: { row: { id: string; label: string; category?: string; description?: string; technical?: string } }) =>
  <SettingName settingKey={row.id} label={row.label} category={row.category} description={row.description} technical={row.technical} />

/** Rows of settings matching every word of the query in the name, ID, category, description or value. */
function filterRows<T extends { id: string; label: string; category?: string; description?: string }>(rows: T[], query: string, text: (row: T) => string[]): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return rows
  return rows.filter(row => { const haystack = [row.label, row.id, row.category ?? "", row.description ?? "", ...text(row)].join("\n").toLowerCase(); return words.every(word => haystack.includes(word)) })
}

/** Long lists get a filter. */
const FILTER_FROM = 10

function SettingList({ rows, total, label }: { rows: OibSettingRow[]; total: number; label: string }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const shown = filterRows(rows, query, row => row.lines)
  return <div className="mt-2">
    {rows.length >= FILTER_FROM && <div className="mb-2 flex flex-wrap items-center gap-3">
      <SearchInput label={ui("oib.filterTheSettingsOfLabel", { label })} value={query} onChange={setQuery} placeholder={ui("oib.filterSettings")} />
      {query.trim() && <span role="status" className="text-xs text-gray-500">{ui("oib.shownOfCountSettings", { shown: shown.length, count: rows.length })}</span>}
    </div>}
    {shown.length ? <dl className="divide-y divide-gray-100 rounded-2xl bg-white px-4 text-xs">
      {shown.map(row => <div key={row.id} className="grid gap-1 py-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-4">
        <dt className="break-words text-gray-800"><SettingCaption row={row} /></dt>
        <dd className="text-gray-700"><Lines lines={row.lines} /></dd>
      </div>)}
    </dl> : <p className="py-3 text-xs text-gray-500 text-pretty">{ui("oib.noSettingsMatchTheFilter")}</p>}
    {total > rows.length && <p className="mt-2 text-xs text-gray-600 text-pretty">{ui("oib.showingTheFirstRowsCount", { rowsCount: rows.length, total })}</p>}
  </div>
}

/** "Show settings": every setting of the OIB policy as the selected version sets it. */
export function PolicySettings({ tenant, catalog, source, name }: { tenant: OibTenant; catalog: OibCatalog; source: string; name: string }) {
  const ui = useUiText()
  const key = `${tenant.tenantId}\n${catalog.commit}\n${source}`
  const view = useOnDemand(async () => {
    const result = await oibRequest<OibPolicySettings>(request(tenant, catalog, { action: "oib-policy-settings", source }))
    settingsCache.delete(key)
    // Without every name the result is not kept, so the next open asks Graph again.
    if (!result.namesMissing) settingsCache.set(key, result)
    while (settingsCache.size > CACHE_SIZE) settingsCache.delete(settingsCache.keys().next().value!)
    return result
  }, settingsCache.get(key))
  const data = view.data
  return <div className="mt-2">
    <Toggle open={view.open} onClick={view.toggle}>{view.open ? ui("oib.hideSettings") : ui("oib.showSettings")}</Toggle>
    {view.open && <div className="mt-1 rounded-2xl bg-gray-100 p-3">
      {view.loading && <Loading text={ui("oib.readingThePolicySettings")} />}
      {view.error && <Failure error={view.error} onRetry={() => void view.retry()} />}
      {data && <>
        <p className="text-xs text-gray-600 text-pretty">{data.total ? ui("oib.countSettingsInOpenintunebaselineVersion", { count: data.total, version: versionLabel(catalog) }) : ui("oib.thisPolicySetsNoSettings")}{" "}
          <a href={docsUrl(catalog.platform)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-blue-700 underline">{ui("oib.whyOibSetsThem")}<ExternalLink className="h-3 w-3" aria-hidden="true" /></a></p>
        {data.namesMissing && !view.loading && <NamesNote onRetry={() => void view.retry()} />}
        {data.total > 0 && <SettingList rows={data.settings} total={data.total} label={name} />}
      </>}
    </div>}
  </div>
}

function ChangeGroup({ title, count, shown, children }: { title: string; count: number; shown: number; children: ReactNode }) {
  const ui = useUiText()
  if (!count) return null
  return <div className="mt-3">
    <h4 className="text-xs font-medium text-gray-800 text-balance">{title} ({count})</h4>
    {children}
    {count > shown && <p className="mt-1 text-xs text-gray-600 text-pretty">{ui("oib.showingTheFirstShown", { shown })}</p>}
  </div>
}

/** "Show what changes": the tenant policy's settings now, next to the selected OIB version, for the settings that differ. */
export function PolicyChanges({ tenant, catalog, source, targetId, targetName }: { tenant: OibTenant; catalog: OibCatalog; source: string; targetId: string; targetName: string }) {
  const ui = useUiText()
  const view = useOnDemand(() => oibRequest<OibPolicyChanges>(request(tenant, catalog, { action: "oib-policy-changes", source, targetId })), undefined, true)
  const [query, setQuery] = useState("")
  const data = view.data
  const changed = filterRows(data?.changed ?? [], query, row => [...row.before, ...row.after])
  const version = `OIB ${versionLabel(catalog)}`
  const none = data?.supported && !data.counts.changed && !data.counts.added && !data.counts.removed
  return <div className="mt-2">
    <Toggle open={view.open} onClick={view.toggle}>{view.open ? ui("oib.hideWhatChanges") : ui("oib.showWhatChanges")}</Toggle>
    {view.open && <div className="mt-1 rounded-2xl bg-gray-100 p-3">
      {view.loading && <Loading text={ui("oib.readingTargetNameFromThe", { targetName })} />}
      {view.error && <Failure error={view.error} onRetry={() => void view.retry()} />}
      {data && !data.supported && <p className="text-xs text-gray-600 text-pretty">{ui("oib.thisPolicyTypeIsNot")}</p>}
      {data?.supported && <>
        <p className="text-xs text-gray-600 text-pretty">{none
          ? ui("oib.theSettingsOfTenantPolicy", { tenantPolicyName: data.tenantPolicyName, version })
          : <>{ui("oib.tenantPolicyNameAsIt", { tenantPolicyName: data.tenantPolicyName, version })} {ui("oib.countSettingsStayTheSame", { count: data.unchanged })}</>}
          {" "}{ui("oib.reviewAndDeployShowsWhichSettings")}</p>
        {data.namesMissing && !view.loading && <NamesNote onRetry={() => void view.retry()} />}
        <ChangeGroup title={ui("common.changed")} count={data.counts.changed} shown={data.changed.length}>
          {(data.changed.length >= FILTER_FROM || query) && <div className="my-2 flex flex-wrap items-center gap-3">
            <SearchInput label={ui("oib.filterChangedSettingsOfTarget", { targetName })} value={query} onChange={setQuery} placeholder={ui("oib.filterSettings")} />
            {query.trim() && <span role="status" className="text-xs text-gray-500">{ui("oib.shownOfCountSettings", { shown: changed.length, count: data.changed.length })}</span>}
          </div>}
          {changed.length ? <div className="mt-1 overflow-x-auto rounded-2xl bg-white px-4"><table className="w-full table-fixed text-left text-xs">
            <thead><tr className="text-gray-500"><th className="w-2/5 py-2 pr-3 font-medium">{ui("common.setting")}</th><th className="py-2 pr-3 font-medium">{ui("oib.inTheTenantNow")}</th><th className="py-2 font-medium">{version}</th></tr></thead>
            <tbody>{changed.map(change => <tr key={change.id} className="border-t border-gray-100 align-top">
              <td className="break-words py-2 pr-3 text-gray-800"><SettingCaption row={change} /></td>
              <td className="py-2 pr-3 text-gray-700"><Lines lines={change.before} /></td>
              <td className="py-2 text-gray-900"><Lines lines={change.after} /></td>
            </tr>)}</tbody>
          </table></div> : <p className="py-3 text-xs text-gray-500 text-pretty">{ui("oib.noSettingsMatchTheFilter")}</p>}
        </ChangeGroup>
        <ChangeGroup title={ui("oib.addedByVersion", { version })} count={data.counts.added} shown={data.added.length}><SettingList rows={data.added} total={data.added.length} label={ui("oib.settingsAddedByVersion", { version })} /></ChangeGroup>
        <ChangeGroup title={ui("oib.onlyInTenantPolicyName", { tenantPolicyName: data.tenantPolicyName, version })} count={data.counts.removed} shown={data.removed.length}>
          <p className="mt-1 text-xs text-gray-600 text-pretty">{ui("oib.reviewAndDeployShowsWhich")}</p>
          <SettingList rows={data.removed} total={data.removed.length} label={ui("oib.settingsOnlyInTenantPolicy", { tenantPolicyName: data.tenantPolicyName })} /></ChangeGroup>
      </>}
    </div>}
  </div>
}
