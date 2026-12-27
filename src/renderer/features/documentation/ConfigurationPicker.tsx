import { useState } from "react"
import { AlertTriangle, ChevronDown, Fingerprint, MonitorSmartphone, Search } from "lucide-react"
import { Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import type { LivePreview } from "../../../shared/documentation"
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

function SectionRow({ section, selected, onChange, matching }: Picker & { section: Section; matching: boolean }) {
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
            <span className="block">{item.name}</span>
            <span className="mt-1 block text-xs text-muted-foreground">{ui("documentation.details", { fields: item.settings, assignments: item.assignments })}</span>
            {!!item.omitted && <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{uiKnown("Top-level properties omitted")} · {item.omitted}</span>}
          </span>
        </label>)}
      {limit < section.items.length && <Button variant="ghost" size="sm" onClick={() => setLimit(limit + 50)}>{ui("documentation.showMore")}</Button>}
    </div>}
  </div>
}

export function ConfigurationPicker({ preview, disabled, selected, onChange }: Picker & { preview: LivePreview; disabled: boolean }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const search = query.trim().toLowerCase()
  const warnings = preview.sections.filter(s => s.warnings.length || s.status !== "complete")
  const empty = preview.sections.filter(s => !s.items.length && s.status === "complete")
  const sections = preview.sections.map(section => {
    const matches = [uiKnown(section.label), ui(productName[section.workload])].some(value => value.toLowerCase().includes(search))
    return matches ? section : { ...section, items: section.items.filter(item => item.name.toLowerCase().includes(search)) }
  }).filter(s => s.items.length)
  const visible = sections.flatMap(s => s.items)
  return <fieldset disabled={disabled} className="min-w-0 space-y-4">
    <Tile className="gap-3 p-5">
      <h2 className="font-medium">{ui("documentation.chooseItems")}</h2>
      <label className="flex min-w-0 items-center gap-2 rounded-xl border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input type="search" className="h-10 min-w-0 flex-1 bg-transparent outline-none" value={query} aria-label={ui("documentation.find")}
          placeholder={ui("documentation.find")} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        <button className={link} disabled={!visible.length} onClick={() => onChange(new Set([...selected, ...visible.map(i => i.index)]))}>
          {search ? ui("common.selectAllShown") : ui("common.selectAll")}
        </button>
        <button className={link} disabled={!selected.size} onClick={() => onChange(new Set())}>{ui("common.clear")}</button>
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
      {!visible.length && <p role="status">{ui(search ? "documentation.noMatches" : "documentation.noneFound")}</p>}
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
        {groups.map((section, index) => <SectionRow key={section.label + index + search} section={section} selected={selected} onChange={onChange} matching={!!search} />)}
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
