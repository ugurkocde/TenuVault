import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { SettingName, SettingValue } from "~/components/settings/setting-display"
import { showFeaturePlanError } from "../../lib/plan-dialog"
import { useState } from "react"
import { ChevronDown, ChevronRight, Trash2, Undo2 } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { toast } from "../../lib/toast"
import { saveVersion, type Baseline, type EditInput, type SettingView, type VersionView } from "./api"

const card = "space-y-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const inputClass = "h-9 w-full rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
const cellInput = "h-8 w-full min-w-40 rounded-full border border-gray-200 bg-white px-3 font-mono text-xs text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

type Leaf = SettingView["leaves"][number]
const editKey = (policyKey: string, settingKey: string, path: string) => `${policyKey}\u0000${settingKey}\u0000${path}`

/** Everything a search matches in a setting: names, IDs, descriptions, category and values. */
const searchText = (setting: SettingView) => [setting.label, setting.definitionId, setting.description, setting.category, ...setting.leaves.flatMap((leaf) => [leaf.label, leaf.definitionId, leaf.description, leaf.valueLabel, leaf.value === null ? undefined : String(leaf.value)])].filter(Boolean).join("\n").toLowerCase()

/**
 * The settings of one version with Intune's names, descriptions and option labels from the
 * Settings Catalog (names derived from the setting ID when it lists none; the full ID is shown
 * too). On the current version choice, text and whole-number values can be edited and settings
 * or policies removed; saving creates a new version with a change note. Secret and
 * tenant-specific values are never editable.
 */
export function VersionEditor({ tenant, baseline, version, draft, allowed, onViewVersion, onSaved }: { tenant: Tenant; baseline: Baseline; version: VersionView; draft?: boolean; allowed: boolean; onViewVersion: (version: number | null) => void; onSaved: () => void }) {
  const ui = useUiText()
  const [open, setOpen] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  // While searching every policy with a match is open, unless it is closed here.
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [values, setValues] = useState<Record<string, string>>({})
  const [removedSettings, setRemovedSettings] = useState<Set<string>>(new Set())
  const [removedPolicies, setRemovedPolicies] = useState<Set<string>>(new Set())
  const [name, setName] = useState(version.name)
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const current = version.version === baseline.currentVersion

  const edits: EditInput[] = [
    ...Object.entries(values).map(([key, value]) => {
      const [policyKey, settingKey, path] = key.split("\u0000") as [string, string, string]
      return { type: "set" as const, policyKey, settingKey, path, value }
    }).filter((edit) => !removedPolicies.has(edit.policyKey) && !removedSettings.has(`${edit.policyKey}\u0000${edit.settingKey}`)),
    ...[...removedSettings].map((key) => { const [policyKey, settingKey] = key.split("\u0000") as [string, string]; return { type: "remove-setting" as const, policyKey, settingKey } }).filter((edit) => !removedPolicies.has(edit.policyKey)),
    ...[...removedPolicies].map((policyKey) => ({ type: "remove-policy" as const, policyKey })),
  ]
  const renamed = name.trim() && name.trim() !== version.name
  const dirty = edits.length > 0 || !!renamed
  const term = query.trim().toLowerCase()
  const words = term.split(/\s+/).filter(Boolean)
  const matches = (text: string) => words.every((word) => text.includes(word))
  const shown = version.policies
    .map((policy) => ({ policy, settings: term && !matches(policy.name.toLowerCase()) ? policy.settings.filter((setting) => matches(searchText(setting))) : policy.settings }))
    .filter((entry) => !term || entry.settings.length > 0)

  const save = async () => {
    setBusy(true)
    try {
      await saveVersion(tenant, baseline.id, { fromVersion: version.version, ...(renamed ? { name: name.trim() } : {}), note: note.trim(), edits })
      toast(ui("customBaselines.savedAsVersionVersion", { version: baseline.currentVersion + 1 }), "success")
      setValues({})
      setRemovedSettings(new Set())
      setRemovedPolicies(new Set())
      setNote("")
      onSaved()
    } catch (error) {
      showFeaturePlanError(error)
      toast(error instanceof Error ? uiKnown(error.message) : ui("customBaselines.theVersionCouldNotBe"), "error")
    } finally {
      setBusy(false)
    }
  }

  const editor = (policyKey: string, setting: SettingView, leaf: Leaf) => {
    const key = editKey(policyKey, setting.key, leaf.path)
    const pending = values[key]
    const label = leaf.label
    if (!allowed || !current || removedSettings.has(`${policyKey}\u0000${setting.key}`)) {
      if (leaf.valueLabel) return <span className="text-gray-700 dark:text-gray-300">{leaf.valueLabel}</span>
      return <span className="font-mono text-gray-700 dark:text-gray-300">{leaf.kind === "secret" ? ui("customBaselines.secretNotStored") : <SettingValue value={leaf.value} />}</span>
    }
    if (leaf.choices && (leaf.kind === "boolean-choice" || leaf.kind === "choice")) {
      return (
        <select aria-label={label} className={`${cellInput} font-sans`} value={pending ?? leaf.raw ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}>
          {leaf.choices.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )
    }
    if (leaf.kind === "boolean-choice") {
      return (
        <select aria-label={label} className={cellInput} value={pending ?? leaf.raw ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}>
          {leaf.options!.map((option) => <option key={option} value={option}>{option.slice(leaf.definitionId.length + 1)}</option>)}
        </select>
      )
    }
    if (leaf.kind === "choice" || leaf.kind === "string" || leaf.kind === "integer") {
      return <input aria-label={label} className={cellInput} inputMode={leaf.kind === "integer" ? "numeric" : undefined} value={pending ?? String(leaf.value ?? "")} maxLength={4096} onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
    }
    return <span className="font-mono text-gray-500">{leaf.kind === "secret" ? ui("customBaselines.secretNotStored") : leaf.kind === "reference" ? ui("customBaselines.valueTenantSpecific", { value: String(leaf.value ?? "") }) : ui("customBaselines.notEditableHere")}</span>
  }

  return (
    <section aria-label={ui("common.settings")} className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 text-balance tracking-tight leading-tight">{draft
            ? current ? ui("customBaselines.versionVersionDraftCurrent", { version: version.version }) : ui("customBaselines.versionVersionDraftReadOnly", { version: version.version })
            : current ? ui("customBaselines.versionVersionCurrent", { version: version.version }) : ui("customBaselines.versionVersionReadOnly", { version: version.version })}</h3>
          <p className="text-sm text-gray-500 text-pretty">{version.note}</p>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-gray-600 dark:text-gray-400">{ui("common.version")}
          <select className="h-9 rounded-full border border-gray-200 bg-white px-3 dark:border-gray-700 dark:bg-gray-900" value={version.version} onChange={(event) => onViewVersion(Number(event.target.value) === baseline.currentVersion ? null : Number(event.target.value))}>
            {[...baseline.versions].reverse().map((entry) => <option key={entry.version} value={entry.version}>v{entry.version}</option>)}
          </select>
        </label>
      </div>

      {version.namesMissing && <p className="text-xs text-gray-500 text-pretty">{ui("customBaselines.theSettingsCatalogNamesCould")}</p>}
      <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("common.searchSettings")}
        <input type="search" className={inputClass} value={query} maxLength={200} onChange={(event) => { setQuery(event.target.value); setClosed(new Set()) }} placeholder={ui("customBaselines.nameSettingIdDescriptionCategory")} />
      </label>

      <ul className="space-y-2" aria-label={ui("common.policies")}>
        {shown.map(({ policy, settings }) => {
          const expanded = term ? !closed.has(policy.key) : open === policy.key
          const toggle = () => {
            if (!term) return setOpen(expanded ? null : policy.key)
            const next = new Set(closed)
            expanded ? next.add(policy.key) : next.delete(policy.key)
            setClosed(next)
          }
          const removed = removedPolicies.has(policy.key)
          return (
            <li key={policy.key} className="rounded-2xl border border-gray-100 p-3 text-sm dark:border-gray-800">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" aria-expanded={expanded} onClick={toggle} className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline focus-visible:outline-2">
                  {expanded ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />}
                  <span className={`min-w-0 flex-1 truncate ${removed ? "text-gray-400 line-through" : "text-gray-900 dark:text-gray-100"}`}>{policy.name}</span>
                </button>
                <span className="text-xs text-gray-500">{term && settings.length !== policy.settings.length ? ui("customBaselines.shownOfTotalSettings", { shown: settings.length, total: policy.settings.length }) : ui("customBaselines.countSettings", { count: policy.settings.length })} · {policy.platforms}</span>
                {policy.nonPortable.length > 0 && <Chip tone="warning" title={policy.nonPortable.map((entry) => uiKnown(entry.note)).join(" ")}>{ui("customBaselines.nonPortableCountNotPortable", { nonPortableCount: policy.nonPortable.length })}</Chip>}
                {allowed && current && (
                  <Button type="button" size="sm" variant="outline" onClick={() => { const next = new Set(removedPolicies); removed ? next.delete(policy.key) : next.add(policy.key); setRemovedPolicies(next) }}>
                    {removed ? <><Undo2 className="h-4 w-4" />{ui("customBaselines.keepPolicy")}</> : <><Trash2 className="h-4 w-4" />{ui("customBaselines.removePolicy")}</>}
                  </Button>
                )}
              </div>
              {expanded && (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-gray-500"><tr><th className="py-1 pr-2 font-medium">{ui("common.setting")}</th><th className="py-1 pr-2 font-medium">{ui("common.value")}</th><th className="py-1 font-medium"><span className="sr-only">{ui("common.actions")}</span></th></tr></thead>
                    <tbody>
                      {settings.map((setting) => {
                        const removedSetting = removedSettings.has(`${policy.key}\u0000${setting.key}`)
                        return setting.leaves.map((leaf, index) => (
                          <tr key={`${setting.key}:${leaf.path}`} className="border-t border-gray-100 align-top dark:border-gray-800">
                            <td className={`py-1.5 pr-2 ${index ? "pl-4" : ""}`}>
                              <div className={removedSetting ? "text-gray-400 line-through" : "text-gray-900 dark:text-gray-100"}>
                                <SettingName settingKey={leaf.definitionId} label={leaf.label} category={index === 0 ? setting.category : undefined} description={leaf.description} technical={leaf.raw} />
                              </div>
                              {index === 0 && setting.nonPortable && <span className="block text-amber-800 dark:text-amber-300">{uiKnown(setting.nonPortable.note)}</span>}
                            </td>
                            <td className="py-1.5 pr-2">{editor(policy.key, setting, leaf)}</td>
                            <td className="py-1.5">
                              {index === 0 && allowed && current && !removed && (
                                <button type="button" className="text-blue-700 hover:underline dark:text-blue-400" aria-label={removedSetting ? ui("customBaselines.keepSetting", { setting: setting.label }) : ui("customBaselines.removeSetting", { setting: setting.label })} onClick={() => { const next = new Set(removedSettings); const key = `${policy.key}\u0000${setting.key}`; removedSetting ? next.delete(key) : next.add(key); setRemovedSettings(next) }}>{removedSetting ? ui("customBaselines.keep") : ui("common.remove")}</button>
                              )}
                            </td>
                          </tr>
                        ))
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {term && !shown.length && <p className="text-[13px] text-gray-600 dark:text-gray-400 text-pretty">{ui("customBaselines.noSettingsInThisVersion")}</p>}

      {allowed && current && (
        <div className="grid gap-3 rounded-2xl bg-gray-50 p-4 sm:grid-cols-2 dark:bg-gray-900">
          <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("customBaselines.baselineName")}<input className={inputClass} value={name} maxLength={200} onChange={(event) => setName(event.target.value)} /></label>
          <label className="flex flex-col gap-1 text-xs text-gray-500">{ui("customBaselines.changeNoteRequired")}<input className={inputClass} value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} placeholder={ui("customBaselines.whatChangedAndWhy")} /></label>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <Button type="button" disabled={busy || !dirty || !note.trim()} onClick={() => void save()}>{busy ? ui("common.saving") : ui("customBaselines.saveAsVersionVersion", { version: baseline.currentVersion + 1 })}</Button>
            <span className="text-xs text-gray-500">{renamed ? ui("customBaselines.countChangesAndANew", { count: edits.length }) : ui("customBaselines.countChanges", { count: edits.length })} {ui("customBaselines.valuesAreCheckedByType")}</span>
          </div>
        </div>
      )}
    </section>
  )
}
