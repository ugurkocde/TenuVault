import { Info } from "lucide-react"
import { useId, type ReactNode } from "react"
import type { SettingNames } from "../../../shared/intune/drift"
import { definitionLabel, formatValue, humanize, settingNameOf } from "../../../shared/intune/drift-format"

export function SettingDetails({ children }: { children: ReactNode }) {
  return <details className="mt-1 text-[11px] font-normal text-gray-500 dark:text-gray-400">
    <summary className="cursor-pointer">Show technical details</summary>
    <div className="mt-1 whitespace-pre-wrap break-all font-mono">{children}</div>
  </details>
}

export function SettingName({ settingKey, names, label, category, description, technical }: {
  settingKey: string
  names?: SettingNames
  label?: string
  category?: string
  description?: string
  technical?: ReactNode
}) {
  const tooltipId = useId()
  const id = settingKey.replace(/#\d+$/, "")
  const caption = category ?? names?.categories?.[id]
  const help = description ?? names?.descriptions?.[id]
  return <div>
    <span className="inline-flex max-w-full items-baseline gap-1">
      <span className="break-words font-medium">{settingNameOf(id, names) ?? label ?? definitionLabel(id)}</span>
      {help && <span className="group relative inline-flex shrink-0 self-center">
        <button type="button" className="rounded-full text-gray-500 focus-visible:outline focus-visible:outline-2" aria-label="About this setting" aria-describedby={tooltipId}>
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <span id={tooltipId} role="tooltip" className="invisible absolute left-0 top-full z-20 max-h-52 w-64 max-w-[70vw] overflow-auto rounded-lg bg-gray-900 p-2 text-left text-xs font-normal text-white group-hover:visible group-focus-within:visible">{help}</span>
      </span>}
    </span>
    {caption && <span className="block text-[11px] font-normal text-gray-500 dark:text-gray-400">{caption}</span>}
    <SettingDetails>{settingKey}{technical != null && <div>{technical}</div>}</SettingDetails>
  </div>
}

export function parseSettingValue(value: string | null | undefined): unknown {
  if (value == null || value === "(not set)" || value === "absent") return undefined
  if (/^[{["]|^(?:true|false|null)$/.test(value)) {
    try { return JSON.parse(value) } catch { return /^[{[]/.test(value) ? { unavailable: true } : value }
  }
  return value
}

export function settingValueText(value: unknown, id?: string, names?: SettingNames, property?: string, depth = 0): string {
  if (typeof value === "boolean") return value ? "Enabled" : "Disabled"
  if (depth > 4) return "See technical details"
  if (Array.isArray(value)) {
    const items = value.slice(0, 4).map(item => settingValueText(item, id, names, undefined, depth + 1))
    if (value.length > 4) items.push(`+${value.length - 4} more`)
    return items.join(", ") || "Empty list"
  }
  if (value && typeof value === "object") {
    const entry = value as Record<string, unknown>
    const definition = typeof entry.settingDefinitionId === "string" ? entry.settingDefinitionId : id
    for (const key of ["settingInstance", "choiceSettingValue", "simpleSettingValue", "choiceSettingCollectionValue", "simpleSettingCollectionValue", "groupSettingCollectionValue"]) {
      if (Object.hasOwn(entry, key)) {
        const text = settingValueText(entry[key], definition, names, undefined, depth + 1)
        return depth && typeof entry.settingDefinitionId === "string" ? `${definitionLabel(entry.settingDefinitionId, names)}: ${text}` : text
      }
    }
    if (Object.hasOwn(entry, "value")) {
      const text = settingValueText(entry.value, definition, names, undefined, depth + 1)
      return Array.isArray(entry.children) && entry.children.length ? `${text} · ${settingValueText(entry.children, definition, names, undefined, depth + 1)}` : text
    }
    if (Array.isArray(entry.children)) return settingValueText(entry.children, definition, names, undefined, depth + 1)
    if (entry.unavailable === true) return "See technical details"
    return Object.entries(entry).filter(([key]) => !key.startsWith("@") && key !== "settingDefinitionId").slice(0, 4)
      .map(([key, item]) => `${humanize(key)}: ${settingValueText(item, definition, names, undefined, depth + 1)}`).join(", ") || "Configured"
  }
  return formatValue(value, id, names, property).text
}

export function SettingValue({ value, serialized, settingKey, names, property }: {
  value: unknown
  serialized?: boolean
  settingKey?: string
  names?: SettingNames
  property?: string
}) {
  const id = settingKey?.replace(/#\d+$/, "")
  const text = settingValueText(serialized && typeof value === "string" ? parseSettingValue(value) : value, id, names, property)
  return <span className="whitespace-pre-wrap break-words">{text}</span>
}
