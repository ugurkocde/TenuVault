import { useState } from "react"
import { Button } from "~/components/ui/button"
import type { BackupSummary } from "~/components/backup/types"
import { INTUNE_TYPES } from "../../../shared/intune/registry"
import { BACKUP_SERVICES, backupServiceForFolder } from "../../../shared/services/presentation"
import { uiKnown, useUiText } from "../../lib/i18n"
import { check, field, toggle } from "./DocumentReview"

const groups = BACKUP_SERVICES.map(service => ({
  ...service, types: INTUNE_TYPES.filter(type => backupServiceForFolder(type.folder) === service.id),
}))

export function ScopePicker({ folders, onChange, backup }: {
  folders?: string[]; onChange: (folders?: string[]) => void; backup?: BackupSummary
}) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const search = query.trim().toLowerCase()
  const availability = (folder: string) => {
    if (!backup) return
    if (backup.scope?.excluded.includes(folder)) return ui("common.excluded")
    if (backup.notRead?.includes(folder) || backup.failedTypes?.includes(folder)) return ui("common.unavailable")
    return backup.counts?.[folder] ?? (backup.emptyTypes?.includes(folder) ? 0 : "—")
  }
  return <fieldset className="@container min-w-0 space-y-3">
    <legend className="font-medium">{ui("recoveryDrill.scope")}</legend>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant={!folders ? "default" : "outline"} aria-pressed={!folders} onClick={() => { setQuery(""); onChange() }}>{ui("common.all")}</Button>
      <Button size="sm" variant={folders ? "default" : "outline"} aria-pressed={!!folders} onClick={() => onChange(folders ?? [])}>{ui("settings.custom")}</Button>
    </div>
    {folders && <div className="flex flex-wrap items-center gap-3">
      <input type="search" className={field + " max-w-sm"} placeholder={ui("common.search")} aria-label={ui("common.search")}
        value={query} onChange={event => setQuery(event.target.value)} />
      <span role="status">{ui("common.countSelected", { count: folders.length })}</span>
    </div>}
    {folders && <div className="grid gap-3 @2xl:grid-cols-2">
      {groups.map(({ id, label, types }) => {
        const filtered = types.filter(type => [type.folder, uiKnown(type.label), label].some(text => text.toLowerCase().includes(search)))
        const ids = filtered.map(type => type.folder)
        const all = ids.length > 0 && ids.every(folder => folders.includes(folder))
        return <div key={id} className="min-w-0 rounded-2xl bg-gray-50 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{label} · {ids.filter(folder => folders.includes(folder)).length}/{ids.length}</span>
            <button type="button" disabled={!ids.length} className="text-sm underline disabled:opacity-50" onClick={() => onChange(all ? folders.filter(folder => !ids.includes(folder)) : [...new Set([...folders, ...ids])])}>
              {all ? ui("common.clear") : search ? ui("common.selectAllShown") : ui("common.selectAll")}
            </button>
          </div>
          <div className="max-h-56 space-y-2 overflow-auto p-1">
            {filtered.map(type => <label key={type.folder} className="flex items-start gap-2">
              <input type="checkbox" className={check} checked={folders.includes(type.folder)} onChange={() => onChange(toggle(folders, type.folder))} />
              <span className="flex-1">{uiKnown(type.label)}</span>
              {backup && <span className="text-xs tabular-nums text-gray-600">{availability(type.folder)}</span>}
            </label>)}
          </div>
        </div>
      })}
    </div>}
  </fieldset>
}
