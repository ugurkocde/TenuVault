import { useEffect, useState } from "react"
import { AlertTriangle, ChevronDown, Fingerprint, MonitorSmartphone, Search, X } from "lucide-react"
import { Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import type { LivePreview } from "../../../shared/documentation"
import { bridge } from "../../lib/bridge"
import { uiKnown, useUiText } from "../../lib/i18n"

export const services = ["intune", "entra"] as const
export const productName = { intune: "documentation.intune", entra: "documentation.entra" } as const
type Section = LivePreview["sections"][number]
type Item = Section["items"][number]
type Picker = { selected: Set<number>; onChange: (selection: Set<number>) => void }
const checkbox = "size-4 shrink-0 cursor-pointer accent-primary"
const link = "text-sm font-medium underline-offset-4 hover:underline disabled:opacity-50"

function GroupCheck({ items, label, selected, onChange }: Picker & { items: Item[]; label: string }) {
  const count = items.filter(item => selected.has(item.index)).length
  return <input type="checkbox" className={checkbox} aria-label={label} checked={count === items.length}
    ref={element => { if (element) element.indeterminate = count > 0 && count < items.length }}
    onChange={event => {
      const next = new Set(selected)
      for (const item of items) {
        if (event.target.checked) next.add(item.index)
        else next.delete(item.index)
      }
      onChange(next)
    }} />
}

function SectionRow({ section, selected, onChange, matching, settings }: Picker & {
  section: Section; matching: boolean; settings?: Set<number> | null
}) {
  const ui = useUiText()
  const [open, setOpen] = useState<boolean>()
  const [limit, setLimit] = useState(50)
  const expanded = open ?? matching
  const label = uiKnown(section.label)
  return <div className="border-t">
    <div className="flex items-center gap-3">
      <GroupCheck items={section.items} label={label} selected={selected} onChange={onChange} />
      <button className="flex min-w-0 flex-1 items-center gap-3 py-4 text-left hover:text-muted-foreground" aria-expanded={expanded}
        onClick={() => setOpen(!expanded)}>
        <span className="min-w-0 flex-1">{label}
          {section.selectedFieldsOnly && <span className="mt-0.5 block text-xs text-muted-foreground">{uiKnown("Selected fields only")}</span>}
        </span>
        {section.status !== "complete" && <AlertTriangle className="size-4 shrink-0 text-amber-600" aria-label={ui("documentation.limitations")} />}
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{section.items.filter(item => selected.has(item.index)).length} / {section.items.length}</span>
        <ChevronDown className={"size-4 shrink-0 transition-transform " + (expanded ? "rotate-180" : "")} />
      </button>
    </div>
    {expanded && <div className="mb-3 rounded-2xl bg-secondary/60 px-3 py-1">
      {section.warnings.map(warning => <p key={warning} className="py-2 text-xs leading-relaxed text-muted-foreground">{uiKnown(warning)}</p>)}
      {section.items.slice(0, limit).map(item =>
        <label key={item.index} className="flex cursor-pointer items-start gap-3 py-2.5">
          <input type="checkbox" className={checkbox + " mt-0.5"} checked={selected.has(item.index)} onChange={event => {
            const next = new Set(selected)
            if (event.target.checked) next.add(item.index)
            else next.delete(item.index)
            onChange(next)
          }} />
          <span className="min-w-0 flex-1">
            <span className="block wrap-anywhere">{item.name}</span>
            {settings?.has(item.index) && <span className="text-xs font-medium text-primary">{ui("documentation.settingMatch")}</span>}
            <span className="mt-1 block text-xs text-muted-foreground">{ui("documentation.details", { fields: item.settings, assignments: item.assignments })}</span>
            {!!item.omitted && <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{uiKnown("Top-level properties omitted")} · {item.omitted}</span>}
          </span>
        </label>)}
      {limit < section.items.length && <Button variant="ghost" size="sm" onClick={() => setLimit(limit + 50)}>{ui("documentation.showMore")}</Button>}
    </div>}
  </div>
}

export function useConfigurationSearch(preview: LivePreview | undefined, selected: Set<number>) {
  const ui = useUiText()
  const [input, setInput] = useState<{ handle: string; query: string; hits?: Set<number> | null }>()
  const handle = preview?.handle
  const query = input && input.handle === handle ? input.query : ""
  const search = query.trim().toLowerCase()
  useEffect(() => {
    if (!input) return
    if (input.handle !== handle) { setInput(undefined); return }
    if (input.hits !== undefined || !input.query.trim()) return
    const timer = setTimeout(async () => {
      const hits = await bridge.documentation.searchSettings(input.handle, input.query)
        .then(indexes => new Set(indexes), () => null)
      // Even identical queries can be from different requests or collections.
      setInput(current => current === input ? { ...input, hits } : current)
    }, 150)
    return () => clearTimeout(timer)
  }, [input, handle])
  const settings = search ? input?.hits : undefined
  const pending = !!search && settings === undefined
  const failed = !!search && settings === null
  const sections = (pending || failed ? [] : preview?.sections ?? []).map(section => {
    const matches = [uiKnown(section.label), ui(productName[section.workload])].some(value => value.toLowerCase().includes(search))
    return matches ? section : { ...section, items: section.items.filter(item => item.name.toLowerCase().includes(search) || settings?.has(item.index)) }
  }).filter(s => s.items.length)
  const indexes = sections.flatMap(s => s.items.map(item => item.index))
  const count = indexes.filter(i => selected.has(i)).length
  return {
    query, search, settings, pending, failed, sections, indexes, count,
    setQuery: (query: string) => { if (handle) setInput({ handle, query }) },
    hidden: search && !pending && !failed ? selected.size - count : 0,
    blocked: pending || failed || count === 0,
  }
}

export function ConfigurationPicker({ preview, disabled, selected, onChange, filter }: Picker & {
  preview: LivePreview; disabled: boolean; filter: ReturnType<typeof useConfigurationSearch>
}) {
  const ui = useUiText()
  const { query, search, settings, pending, failed, sections, indexes, setQuery, count } = filter
  const warnings = preview.sections.filter(s => s.warnings.length || s.status !== "complete")
  const empty = preview.sections.filter(s => !s.items.length && s.status === "complete")
  return <fieldset disabled={disabled} className="min-w-0 space-y-4">
    <Tile className="gap-3 p-5">
      <h2 className="font-medium">{ui("documentation.chooseItems")}</h2>
      <div className="flex min-w-0 items-center gap-2 rounded-xl border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input type="search" maxLength={200} className="h-10 min-w-0 flex-1 bg-transparent outline-none [&::-webkit-search-cancel-button]:hidden" value={query} aria-label={ui("documentation.find")}
          placeholder={ui("documentation.find")} onChange={event => setQuery(event.target.value)} />
        {!!query && <button aria-label={ui("common.clearSearch")} onClick={() => setQuery("")}><X className="size-4" /></button>}
      </div>
      {pending && <p role="status">{ui("groupSearch.searching")}</p>}
      {failed && <p role="alert" className="text-red-700">{ui("documentation.searchFailed")}</p>}
      {!!search && !!indexes.length && <p role="status" className="tabular-nums">
        {ui("largeInventory.countMatches", { count: indexes.length, total: indexes.length })} · {ui("common.countSelected", { count })}
      </p>}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        {search ? <>
          <Button size="sm" className="h-auto min-h-9 max-w-full whitespace-normal" disabled={!indexes.length}
            onClick={() => onChange(new Set(indexes))}>{ui("documentation.onlyResults")}</Button>
          <button className={link} disabled={count === indexes.length}
            onClick={() => onChange(new Set([...selected, ...indexes]))}>{ui("documentation.addResults")}</button>
        </> : <button className={link} disabled={!indexes.length} onClick={() => onChange(new Set(indexes))}>{ui("common.selectAll")}</button>}
        <button className={link} disabled={!selected.size} onClick={() => onChange(new Set())}>{ui(search ? "oib.clearSelection" : "common.clear")}</button>
      </div>
      {!!warnings.length && <details className="rounded-xl bg-amber-500/10 p-3">
        <summary className="cursor-pointer font-medium">{ui("documentation.limitations")} ({warnings.length})</summary>
        <ul className="mt-3 space-y-3">
          {warnings.map((section, index) => <li key={index}>
            <p className="font-medium">{ui(productName[section.workload])} · {uiKnown(section.label)}</p>
            <p className="mt-1 text-xs leading-relaxed">{section.warnings.map(w => uiKnown(w)).join(" ") || ui("common.unavailable")}</p>
          </li>)}
        </ul>
      </details>}
      {!pending && !failed && !indexes.length && <p role="status">{ui(search ? "documentation.noMatches" : "documentation.noneFound")}</p>}
    </Tile>
    {services.map(workload => {
      const groups = sections.filter(s => s.workload === workload)
      if (!groups.length) return null
      const Icon = workload === "intune" ? MonitorSmartphone : Fingerprint
      return <Tile key={workload} className="px-5 pt-5 pb-1">
        <h2 className="mb-3 flex items-center gap-3 text-lg font-medium">
          <GroupCheck items={groups.flatMap(s => s.items)} label={ui(productName[workload])} selected={selected} onChange={onChange} />
          <Icon className="size-5 shrink-0" />{ui(productName[workload])}
        </h2>
        {groups.map((section, index) => <SectionRow key={section.label + index + search} section={section} selected={selected} onChange={onChange} matching={!!search} settings={settings} />)}
      </Tile>
    })}
    {!!empty.length && <details className="rounded-2xl bg-card p-5 text-muted-foreground">
      <summary className="cursor-pointer">{ui("documentation.emptySections")} ({empty.length})</summary>
      <ul className="mt-3 space-y-1">
        {empty.map((section, i) => <li key={i}>{ui(productName[section.workload])} · {uiKnown(section.label)}</li>)}
      </ul>
    </details>}
  </fieldset>
}
