import { parseSettingValue, settingValueText } from "../../../shared/intune/setting-display"
export { parseSettingValue, settingValueText } from "../../../shared/intune/setting-display"
import { Info } from "lucide-react"
import { useId, type ReactNode } from "react"
import type { SettingNames } from "../../../shared/intune/drift"
import { definitionLabel, settingNameOf } from "../../../shared/intune/drift-format"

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
