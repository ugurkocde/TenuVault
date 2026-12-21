import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { Info } from "lucide-react"
import { useId, useRef, type ReactNode } from "react"
import type { SettingNames } from "../../../shared/intune/drift"
import { definitionLabel, settingNameOf } from "../../../shared/intune/drift-format"
import { parseSettingValue, settingValueText } from "../../../shared/intune/setting-display"

function SettingHelp({ description }: { description: string }) {
  const ui = useUiText()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const tooltip = useRef<HTMLSpanElement>(null)

  function show() {
    if (!trigger.current || !tooltip.current) return
    const bounds = trigger.current.getBoundingClientRect()
    const above = window.innerHeight - bounds.bottom < bounds.top
    tooltip.current.style.left = `${Math.max(12, Math.min(bounds.left, window.innerWidth - 268))}px`
    tooltip.current.style.top = above ? "auto" : `${bounds.bottom + 5}px`
    tooltip.current.style.bottom = above ? `${window.innerHeight - bounds.top + 5}px` : "auto"
    tooltip.current.showPopover?.()
  }
  const hide = () => tooltip.current?.hidePopover?.()

  return <span className="inline-flex shrink-0 self-center">
    <button ref={trigger} type="button" className="rounded-full text-gray-500 focus-visible:outline focus-visible:outline-2"
      aria-label={ui("settingDisplay.aboutThisSetting")} aria-describedby={id} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
      onClick={show} onKeyDown={event => { if (event.key === "Escape") hide() }}>
      <Info className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
    <span ref={tooltip} id={id} role="tooltip" popover="manual" className="pointer-events-none fixed right-auto m-0 max-h-[45vh] w-64 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-lg bg-gray-900 p-2 text-left text-xs leading-snug text-pretty font-normal text-white">{description}</span>
  </span>
}

export function SettingDetails({ children }: { children: ReactNode }) {
  const ui = useUiText()
  return <details className="mt-1 text-[11px] font-normal text-gray-500 dark:text-gray-400">
    <summary className="cursor-pointer">{ui("settingDisplay.showTechnicalDetails")}</summary>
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
  const id = settingKey.replace(/#\d+$/, "")
  const caption = category ?? names?.categories?.[id]
  const help = description ?? names?.descriptions?.[id]
  return <div>
    <span className="inline-flex max-w-full items-baseline gap-1">
      <span className="break-words text-balance font-medium">{settingNameOf(id, names) ?? label ?? definitionLabel(id)}</span>
      {help && <SettingHelp description={help} />}
    </span>
    {caption && <span className="block text-[11px] font-normal text-gray-500 dark:text-gray-400">{caption}</span>}
    <SettingDetails>{settingKey}{technical != null && <div>{technical}</div>}</SettingDetails>
  </div>
}

// i18n-ignore: what settingValueText writes for a value it does not show
const OWN_TEXTS = new Set(["Empty list", "Configured", "See technical details"])
/** Texts, lists and objects hold what an admin or Microsoft wrote. */
const isContent = (value: unknown) => typeof value === "string" || (typeof value === "object" && value !== null)

export function SettingValue({ value, serialized, settingKey, names, property }: {
  value: unknown
  serialized?: boolean
  settingKey?: string
  names?: SettingNames
  property?: string
}) {
  useUiText()
  const id = settingKey?.replace(/#\d+$/, "")
  const text = settingValueText(serialized && typeof value === "string" ? parseSettingValue(value) : value, id, names, property)
  return <span className="whitespace-pre-wrap break-words text-pretty">{isContent(value) && !OWN_TEXTS.has(text) ? text : uiKnown(text)}</span>
}
