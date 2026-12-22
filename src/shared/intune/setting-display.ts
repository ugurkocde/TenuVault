import type { SettingNames } from "./drift"
import { definitionLabel, formatValue, humanize } from "./drift-format"

export function parseSettingValue(value: string | null | undefined): unknown {
  if (value == null || value === "(not set)" || value === "absent") return undefined
  const structured = value.startsWith("{") || value.startsWith("[")
  if (structured || value.startsWith('"') || value === "true" || value === "false" || value === "null") {
    try { return JSON.parse(value) } catch { return structured ? { unavailable: true } : value }
  }
  return value
}

/** `own` translates the words this function writes itself. What an admin or Microsoft wrote never passes through it. */
export function settingValueText(value: unknown, id?: string, names?: SettingNames, property?: string, own: (text: string) => string = (text) => text, depth = 0): string {
  if (typeof value === "boolean") return own(value ? "Enabled" : "Disabled")
  if (depth > 4) return own("See technical details")
  if (Array.isArray(value)) {
    const items = value.slice(0, 4).map(item => settingValueText(item, id, names, undefined, own, depth + 1))
    if (value.length > 4) items.push(own(`+${value.length - 4} more`))
    return items.join(", ") || own("Empty list")
  }
  if (value && typeof value === "object") {
    const entry = value as Record<string, unknown>
    const definition = typeof entry.settingDefinitionId === "string" ? entry.settingDefinitionId : id
    for (const key of ["settingInstance", "choiceSettingValue", "simpleSettingValue", "choiceSettingCollectionValue", "simpleSettingCollectionValue", "groupSettingCollectionValue", "groupSettingValue"]) {
      if (Object.hasOwn(entry, key)) {
        const text = settingValueText(entry[key], definition, names, undefined, own, depth + 1)
        return depth && typeof entry.settingDefinitionId === "string" ? `${definitionLabel(entry.settingDefinitionId, names)}: ${text}` : text
      }
    }
    if (Object.hasOwn(entry, "value")) {
      const text = settingValueText(entry.value, definition, names, undefined, own, depth + 1)
      return Array.isArray(entry.children) && entry.children.length ? `${text} · ${settingValueText(entry.children, definition, names, undefined, own, depth + 1)}` : text
    }
    if (Array.isArray(entry.children)) return settingValueText(entry.children, definition, names, undefined, own, depth + 1)
    if (entry.unavailable === true) return own("See technical details")
    return Object.entries(entry).filter(([key]) => !key.startsWith("@") && key !== "settingDefinitionId").slice(0, 4)
      .map(([key, item]) => `${humanize(key)}: ${settingValueText(item, definition, names, undefined, own, depth + 1)}`).join(", ") || own("Configured")
  }
  const { kind, text } = formatValue(value, id, names, property)
  return kind === "empty" || typeof value !== "string" ? own(text) : text
}
