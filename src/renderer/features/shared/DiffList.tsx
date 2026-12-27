import { UiText, useUiText } from "@desktop/lib/i18n"
import { SettingName, SettingValue } from "~/components/settings/setting-display"
import { humanize } from "../../../shared/intune/drift-format"
import type { DiffEntry } from "./change-set"
import type { SettingNames } from "../../../shared/intune/drift"
import { INLINE_SETTING_VALUES, omittedSettingValues, readableDiffEntry, type ReadableSettingValues } from "../../../shared/frameworks/cis-display"

/**
 * The setting values of one side of a difference: the first ones inline, every recorded one
 * behind an expand, and a plain statement when the side holds more than was recorded, so a
 * partial list never reads as the whole change.
 */
function SettingValues({ values, side }: { values: ReadableSettingValues; side: "before" | "after" }) {
  const ui = useUiText()
  const inline = values.shown.slice(0, INLINE_SETTING_VALUES)
  const missing = values.total - values.shown.length
  return <span className="block text-gray-700 dark:text-gray-300">
    {side === "before" && <span className="text-gray-500">{ui("common.before2")} </span>}{inline.join("; ")}
    {values.total > inline.length && <span className="block text-gray-600">{ui("shared.showingInlineCountOfTotal", { inlineCount: inline.length, total: values.total })}</span>}
    {values.shown.length > inline.length && <details className="mt-1"><summary className="cursor-pointer font-medium text-gray-700">{ui("shared.showAllShownCountListed", { shownCount: values.shown.length })}</summary><ul className="mt-1 space-y-0.5">{values.shown.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
    {missing > 0 && <span className="block font-medium text-amber-800 dark:text-amber-300">{ui("shared.countMoreSettingsAreNot", { count: missing })}</span>}
  </span>
}

/**
 * A bounded list of configuration differences; values are shortened, never secrets. With
 * `names`, Settings Catalog differences read by setting and option name, with the raw path below.
 */
export function DiffList({ entries, truncated, names, friendly = false, undo }: { undo?: "delete" | "update"; entries: DiffEntry[]; truncated?: boolean; names?: SettingNames; friendly?: boolean }) {
  const ui = useUiText()
  const value = (text: string) => (friendly ? <SettingValue value={text} serialized /> : text)
  if (!entries.length) return <p className="text-sm text-gray-500">{ui("shared.noConfigurationDifferences")}</p>
  return (
    <div className="space-y-1">
      <ul className={`max-h-72 space-y-1 overflow-y-auto rounded-2xl bg-gray-50 p-3 text-xs dark:bg-gray-900 ${friendly || names ? "" : "font-mono"}`}>
        {entries.map((entry, index) => {
          const shown = friendly || names || undo ? readableDiffEntry(entry, names) : { label: entry.path, before: entry.before, after: entry.after }
          if (undo) return <li key={index} className="space-y-1 break-words py-2">
            <strong>{shown.label === entry.path ? humanize(entry.path.split(".").at(-1) ?? entry.path) : shown.label}</strong>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><p className="font-medium">{ui(undo === "delete" ? "frameworks.hubAtCreation" : "frameworks.hubCurrentValue")}</p>
                {shown.beforeValues ? <SettingValues values={shown.beforeValues} side="after" /> : shown.before ?? ui("common.missing")}</div>
              <div><p className="font-medium">{ui(undo === "delete" ? "frameworks.hubCurrentValue" : "frameworks.hubAfterUndo")}</p>
                {shown.afterValues ? <SettingValues values={shown.afterValues} side="after" /> : shown.after ?? ui("common.missing")}</div>
            </div>
          </li>
          return (
            <li key={index} className="break-all">
              <span className={entry.change === "added" ? "text-green-700 dark:text-green-400" : entry.change === "removed" ? "text-red-700 dark:text-red-400" : "text-amber-800 dark:text-amber-300"}>
                {entry.change === "added" ? ui("shared.added") : entry.change === "removed" ? ui("shared.removed") : ui("common.changedInline")}
              </span>{" "}
              {friendly ? <SettingName settingKey={entry.definitionId ?? entry.path} names={names} label={shown.label === entry.path ? humanize(entry.path.split(".").at(-1) ?? entry.path) : shown.label} technical={[entry.definitionId ? entry.path : undefined, entry.before, entry.after].filter(value => value !== undefined).join("\n")} /> : <span className="text-gray-800 dark:text-gray-200">{shown.label}</span>}
              {"beforeValues" in shown && shown.beforeValues && <SettingValues values={shown.beforeValues} side="before" />}
              {"afterValues" in shown && shown.afterValues && <SettingValues values={shown.afterValues} side="after" />}
              {shown.before !== undefined && shown.after !== undefined ? (
                <UiText
                  id="shared.beforeToAfter"
                  values={{ before: value(shown.before), after: value(shown.after) }}
                  components={{ from: <span className="whitespace-pre-wrap text-gray-500" />, to: <span className="whitespace-pre-wrap text-gray-700 dark:text-gray-300" /> }}
                />
              ) : <>
                {shown.before !== undefined && <span className="whitespace-pre-wrap text-gray-500">: {value(shown.before)}</span>}
                {shown.after !== undefined && <span className="whitespace-pre-wrap text-gray-700 dark:text-gray-300">: {value(shown.after)}</span>}
              </>}
              {names && !friendly && <span className="block font-mono text-[11px] text-gray-400">{entry.path}</span>}
            </li>
          )
        })}
      </ul>
      {truncated && <p className="text-xs text-gray-500">{ui("shared.moreDifferencesExistThanAre")}</p>}
      {(names || friendly) && omittedSettingValues(entries) > 0 && <p className="text-xs font-medium text-amber-800 dark:text-amber-300">{ui("shared.countSettingValuesOfThis", { count: omittedSettingValues(entries) })}</p>}
    </div>
  )
}
