import { useUiText } from "@desktop/lib/i18n"
export function Switch({ checked, disabled, label, onChange, showLabel = false }: { checked: boolean; disabled: boolean; label: string; onChange: (enabled: boolean) => void; showLabel?: boolean }) {
  const ui = useUiText()
  return <label data-no-select className="inline-flex shrink-0 items-center gap-2 text-sm text-gray-700">
    <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} className="peer sr-only" />
    <span aria-hidden="true" className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-disabled:opacity-50 ${checked ? "bg-blue-600" : "bg-gray-300 dark:bg-gray-600"}`}>
      <span className={`absolute left-0.5 size-4 rounded-full bg-white shadow ${checked ? "translate-x-4" : ""}`} />
    </span>
    {showLabel ? label : checked ? ui("common.on") : ui("common.off")}
  </label>
}
